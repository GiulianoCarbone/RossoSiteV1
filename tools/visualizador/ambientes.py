"""Ambientes del visualizador: de una foto (generada) a lo que necesita el motor.

Para cada ambiente de ambientes-fuente.json:
  - segmenta la foto con SegFormer (ADE20K) por ventanas y le afina los bordes con la foto
    (filtro guiado): piso, pared del fondo y paredes de los costados;
  - arma el mapa de luz de esas superficies: la luminancia de la foto sin las juntas viejas,
    relativa a la mediana de cada superficie (sombras, sol y reflejos quedan; el dibujo no);
  - calcula la perspectiva de cada plano a partir de la cámara (horizonte, foco, altura) y
    guarda la matriz que lleva un píxel de la foto a centímetros sobre ese plano.

Salida en assets/visualizador/ambientes/<id>/: foto.webp, mini.webp, mapa.png (R piso,
G pared del fondo, B paredes de los costados) y luz.webp; y assets/visualizador/ambientes.json.

Modelo de cámara (camara.py): sin cabeceo ni inclinación (las verticales de la foto son
verticales), con un giro horizontal opcional para habitaciones vistas en diagonal. Los planos se
miden en los ejes de la habitación: U a lo largo de la pared del fondo, D hacia la cámara, Y altura.
La cámara de una foto con piso de placas se saca con calibrar.py.

Uso (desde la raíz del repo):
  python -I tools/visualizador/ambientes.py --modelo RUTA/segformer.onnx [--solo living] [--control DIR]
El modelo es Xenova/segformer-b2-finetuned-ade-512-512 (onnx/model.onnx) de Hugging Face.
"""
import argparse
import json
import os
import sys

import cv2
import numpy as np
from PIL import Image

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import camara  # noqa: E402

RAIZ = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
AQUI = os.path.dirname(os.path.abspath(__file__))
FUENTE = os.path.join(AQUI, 'ambientes-fuente.json')
SALIDA = os.path.join(RAIZ, 'assets', 'visualizador', 'ambientes')
SALIDA_JSON = os.path.join(RAIZ, 'assets', 'visualizador', 'ambientes.json')

ANCHO_WEB = 1600
MEDIA = np.array([0.485, 0.456, 0.406], np.float32)
DESVIO = np.array([0.229, 0.224, 0.225], np.float32)


# ---------------------------------------------------------------------------- segmentación

def segmentar(red, img):
    """Probabilidades por clase (150 x h x w, a la mitad de la foto) con ventanas de 512 sobre
    la foto a 1024 de ancho, más la misma pasada espejada. Mucho más detalle que una sola
    pasada a 512."""
    H, W = img.shape[:2]
    escala = 1024 / W
    w2, h2 = 1024, int(round(H * escala))
    base = cv2.resize(img, (w2, h2), interpolation=cv2.INTER_AREA).astype(np.float32) / 255
    base = (base - MEDIA) / DESVIO
    acum = np.zeros((150, h2, w2), np.float32)
    peso = np.zeros((h2, w2), np.float32)
    paso = 256
    ys = sorted(set(list(range(0, max(1, h2 - 512) + 1, paso)) + [max(0, h2 - 512)]))
    xs = sorted(set(list(range(0, max(1, w2 - 512) + 1, paso)) + [max(0, w2 - 512)]))
    for espejo in (False, True):
        src = base[:, ::-1] if espejo else base
        for y in ys:
            for x in xs:
                v = src[y:y + 512, x:x + 512]
                pad = np.zeros((512, 512, 3), np.float32)
                pad[:v.shape[0], :v.shape[1]] = v
                red.setInput(pad.transpose(2, 0, 1)[None].copy())
                lg = red.forward()[0]                                  # 150 x 128 x 128
                lg = np.stack([cv2.resize(c, (512, 512), interpolation=cv2.INTER_LINEAR) for c in lg])
                lg = lg[:, :v.shape[0], :v.shape[1]]
                if espejo:
                    xx = w2 - x - v.shape[1]
                    acum[:, y:y + v.shape[0], xx:xx + v.shape[1]] += lg[:, :, ::-1]
                    peso[y:y + v.shape[0], xx:xx + v.shape[1]] += 1
                else:
                    acum[:, y:y + v.shape[0], x:x + v.shape[1]] += lg
                    peso[y:y + v.shape[0], x:x + v.shape[1]] += 1
    lg = acum / np.maximum(peso, 1)
    lg -= lg.max(0, keepdims=True)
    p = np.exp(lg)
    p /= p.sum(0, keepdims=True)
    return p                                                          # 150 x h2 x w2


def filtro_guiado(guia, entrada, r, eps):
    """Filtro guiado de He et al.: la máscara toma los bordes de la foto."""
    caja = lambda a: cv2.boxFilter(a, -1, (2 * r + 1, 2 * r + 1))
    mg, me = caja(guia), caja(entrada)
    cov = caja(guia * entrada) - mg * me
    var = caja(guia * guia) - mg * mg
    a = cov / (var + eps)
    b = me - a * mg
    return caja(a) * guia + caja(b)


def mascara(prob, clases, guia, forma):
    """Probabilidad de las clases pedidas -> máscara suave a tamaño completo, con bordes de la
    foto. `forma` es una máscara (0/1) de dónde puede estar el plano según la geometría."""
    m = sum(prob[c] for c in clases)
    m = cv2.resize(m, (guia.shape[1], guia.shape[0]), interpolation=cv2.INTER_LINEAR)
    m = np.clip((m - 0.5) * 3 + 0.5, 0, 1).astype(np.float32)
    m = filtro_guiado(guia, m, 6, 2e-3)
    m = np.clip((m - 0.5) * 2.2 + 0.5, 0, 1)
    return (m * forma).astype(np.float32)


def recortar_objeto(img, caja, margen=40, vueltas=6):
    """Silueta de un objeto apoyado contra una superficie (botellas en la mesada, la parrilla)
    dentro de una caja [x0, y0, x1, y1]: GrabCut, que separa el objeto del fondo liso que lo
    rodea. La segmentación lo toma como pared porque es chico o del mismo material."""
    H, W = img.shape[:2]
    x0, y0, x1, y1 = caja
    X0, Y0 = max(0, x0 - margen), max(0, y0 - margen)
    X1, Y1 = min(W, x1 + margen), min(H, y1 + margen)
    sub = np.ascontiguousarray(img[Y0:Y1, X0:X1, ::-1])
    m = np.zeros(sub.shape[:2], np.uint8)
    fondo, frente = np.zeros((1, 65), np.float64), np.zeros((1, 65), np.float64)
    cv2.grabCut(sub, m, (x0 - X0, y0 - Y0, x1 - x0, y1 - y0), fondo, frente, vueltas,
                cv2.GC_INIT_WITH_RECT)
    out = np.zeros((H, W), np.float32)
    out[Y0:Y1, X0:X1] = ((m == cv2.GC_FGD) | (m == cv2.GC_PR_FGD)).astype(np.float32)
    return out


def recortar_mueble(img, caja, en_pared):
    """Silueta de un mueble de color (la mesa y los bancos de madera de la galería): GrabCut
    solo no alcanza, porque toma como mueble el piso en sombra que queda entre las patas.
    Dentro de la caja se descarta lo que tiene el color de la superficie de atrás (piso gris,
    aunque esté en sombra; pared blanca) y se suma lo saturado (la madera). `en_pared` dice qué
    píxeles caen sobre una pared y cuáles sobre el piso."""
    H, W = img.shape[:2]
    x0, y0, x1, y1 = caja
    hsv = cv2.cvtColor(img, cv2.COLOR_RGB2HSV)
    S = cv2.medianBlur(hsv[..., 1], 5).astype(np.int16)
    V = cv2.medianBlur(hsv[..., 2], 5).astype(np.int16)
    en_caja = np.zeros((H, W), bool)
    en_caja[y0:y1, x0:x1] = True
    # el piso es gris; en sombra toma algo del color de la madera (hasta S 100) pero es oscuro.
    # El canto iluminado de una pata tiene esa saturación con más luz.
    como_piso = ~en_pared & ((S < 50) | ((S < 100) & (V < 95)))
    como_pared = en_pared & (S < 35) & (V > 150)
    # madera: lo bien saturado y lo que crece desde ahí (sobre el piso, lo que no es piso)
    debil = (((S > 70) & en_pared | (S > 60) & ~como_piso) & en_caja).astype(np.uint8)
    n, lab = cv2.connectedComponents(debil)
    semilla = np.zeros(n, bool)
    semilla[np.unique(lab[(S > 120) & en_caja])] = True
    semilla[0] = False
    m = ((recortar_objeto(img, caja) > 0) & ~como_piso & ~como_pared) | semilla[lab]
    m = cv2.morphologyEx(m.astype(np.uint8), cv2.MORPH_CLOSE,
                         cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5)))
    # sin pelusas sueltas
    n, lab, st, _ = cv2.connectedComponentsWithStats(m)
    grandes = np.zeros(n, bool)
    grandes[1:] = st[1:, cv2.CC_STAT_AREA] >= 300
    return grandes[lab].astype(np.float32)


# ---------------------------------------------------------------------------- luz

def mapa_de_luz(lum, m, quitar_juntas):
    """Luz relativa de una superficie: la luminancia sin el dibujo (juntas, manchas finas)
    sobre la mediana de la superficie. Fuera de la máscara se completa con valores cercanos
    para que el borde no se contamine al suavizar."""
    L = lum.copy()
    if quitar_juntas:
        # Las juntas son líneas oscuras finas: un cierre las tapa con el gris de las placas.
        # Algunas fotos dibujan además un brillo fino al lado de la junta: una apertura lo saca.
        L = cv2.morphologyEx(L, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (15, 15)))
        L = cv2.morphologyEx(L, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (11, 11)))
    dentro = m > 0.5
    if dentro.sum() < 100:
        return np.ones_like(lum)
    ref = np.median(L[dentro])
    # Afuera de la superficie se completa con el promedio de lo cercano que sí es superficie
    # (convolución normalizada a escalas crecientes), para que el suavizado final no meta el
    # color de un mueble en el borde.
    hecho = dentro.copy()
    for s in (8, 24, 64, 160):
        num = cv2.GaussianBlur(np.where(hecho, L, 0).astype(np.float32), (0, 0), s)
        den = cv2.GaussianBlur(hecho.astype(np.float32), (0, 0), s)
        nuevo = ~hecho & (den > 1e-3)
        L = np.where(nuevo, num / np.maximum(den, 1e-6), L)
        hecho |= nuevo
    L = np.where(hecho, L, ref)
    L = cv2.GaussianBlur(L, (0, 0), 2.5)
    return (L / ref).astype(np.float32)


def a_srgb_lineal(img):
    x = img.astype(np.float32) / 255
    return np.where(x <= 0.04045, x / 12.92, ((x + 0.055) / 1.055) ** 2.4)


# ---------------------------------------------------------------------------- perspectiva

def matrices(cam, planos):
    """Matrices 3x3 (píxel de la foto completa -> cm sobre el plano). En el piso, u corre a lo
    largo de la pared del fondo y v hacia la cámara; en la pared del fondo, u como en el piso y v
    sube desde el piso; en las de los costados, u es la v del piso y v sube. Así las juntas de las
    paredes siguen a las del piso."""
    M = {'piso': np.linalg.inv(camara.piso(cam))}
    Df = planos.get('Dfondo')
    if Df is None:
        return M
    M['fondo'] = np.linalg.inv(camara.fondo(cam, Df))
    for lado, clave in (('izquierda', 'Uizquierda'), ('derecha', 'Uderecha')):
        if planos.get(clave) is not None:
            M[lado] = np.linalg.inv(camara.costado(cam, planos[clave]))
    return M


def a_web(Mf, escala):
    """La misma matriz para píxeles de la foto achicada (x_completa = x_web / escala)."""
    S = np.diag([1 / escala, 1 / escala, 1.0])
    M = np.array(Mf, np.float64) @ S
    return (M / np.abs(M).max()).tolist()


def coordenada_v(M, xx, yy):
    """La coordenada v (cm) del plano en cada píxel: en las paredes, la altura sobre el piso."""
    M = np.array(M, np.float64)
    num = M[1, 0] * xx + M[1, 1] * yy + M[1, 2]
    den = M[2, 0] * xx + M[2, 1] * yy + M[2, 2]
    return (num / np.where(np.abs(den) < 1e-9, 1e-9, den)).astype(np.float32)


def aplicar(M, x, y):
    p = np.array(M) @ np.array([x, y, 1.0])
    return p[:2] / p[2]


def estimar_planos(cam, prob, H, W, cfg):
    """Dónde están la pared del fondo y las de los costados, a partir de dónde la pared toca el
    piso en la segmentación (salvo que la fuente las fije). Devuelve la cámara con su origen y los
    planos en los ejes de la grilla: {'Dfondo', 'Uizquierda', 'Uderecha'}.

    En la fuente, 'planos' acepta Zfondo (distancia del pie de la cámara a la pared del fondo) y
    Xizquierda / Xderecha (posición de las paredes de los costados respecto del pie de la cámara).
    Sin 'origen' en la cámara, las placas arrancan en la pared del fondo y en el rincón izquierdo."""
    cx, yh = cam['cx'], cam['yh']
    cam0 = {k: v for k, v in cam.items() if k != 'origen'}   # ejes con origen al pie de la cámara
    H0 = camara.piso(cam0)
    fuente = cfg.get('planos', {})
    p0 = {}
    if 'Zfondo' in fuente:
        p0['D'] = -float(fuente['Zfondo'])
    if 'Xizquierda' in fuente:
        p0['Ui'] = float(fuente['Xizquierda'])
    if 'Xderecha' in fuente:
        p0['Ud'] = float(fuente['Xderecha'])
    escala = prob.shape[2] / W
    piso = sum(prob[c] for c in cfg['clasesPiso']) > 0.5
    pared = sum(prob[c] for c in cfg['clasesPared']) > 0.5
    # bordes pared(arriba) -> piso(abajo)
    toque = pared[:-3] & piso[3:]
    ys, xs = np.nonzero(toque)
    xs_f, ys_f = xs / escala, (ys + 2) / escala
    ok = ys_f > yh + 10
    xs_f, ys_f = xs_f[ok], ys_f[ok]
    U, D = camara.proyectar(np.linalg.inv(H0), xs_f, ys_f)
    rincones = cfg.get('rincones')
    if 'D' not in p0:
        # la base de la pared del fondo, en el medio de la foto; con la cámara girada el medio de
        # la foto no es el de la pared: se busca entre los dos rincones
        if cam.get('giro') and rincones:
            centro = (xs_f > rincones[0] + 30) & (xs_f < rincones[1] - 30)
        else:
            centro = np.abs(xs_f - cx) < W * 0.25
        if centro.sum() > 20:
            p0['D'] = float(np.median(D[centro]))
    if rincones and 'D' in p0:
        # rincones = x (px) donde la pared del fondo se encuentra con cada pared del costado
        p0.setdefault('Ui', float(camara.u_en_linea(H0, rincones[0], p0['D'])))
        p0.setdefault('Ud', float(camara.u_en_linea(H0, rincones[1], p0['D'])))
    for clave, signo in (('Ui', -1), ('Ud', 1)):
        if clave in p0:
            continue
        sel = (np.sign(xs_f - cx) == signo) & (np.abs(xs_f - cx) > W * 0.2)
        if sel.sum() > 20:
            p0[clave] = float(np.median(U[sel]))
    cam = dict(cam)
    if 'origen' not in cam:
        cam['origen'] = [p0.get('Ui', 0.0), p0.get('D', 0.0)]
    U0, D0 = cam['origen']
    planos = {}
    if 'D' in p0:
        planos['Dfondo'] = p0['D'] - D0
    if 'Ui' in p0:
        planos['Uizquierda'] = p0['Ui'] - U0
    if 'Ud' in p0:
        planos['Uderecha'] = p0['Ud'] - U0
    return cam, planos


# ---------------------------------------------------------------------------- principal

# ---------------------------------------------------------------------------- marcas

def marcas(mapa, fijas=None):
    """Dónde van las marcas "Piso" y "Pared" sobre la foto, en fracciones (x, y) de su ancho y
    alto. Van en un rincón de cada superficie y no en el medio, para no tapar el resultado: el
    piso lo más abajo posible y la pared lo más arriba, las dos hacia la izquierda (abajo a la
    derecha están los botones). La marca tiene que entrar entera en la superficie.
    `mapa` es el mapa web (RGB uint8); `fijas` pisa el cálculo de una superficie."""
    H, W = mapa.shape[:2]
    n = 480                                   # se calcula en chico
    h = int(round(H * n / W))
    chico = cv2.resize(mapa, (n, h), interpolation=cv2.INTER_AREA)
    yy, xx = np.mgrid[0:h, 0:n].astype(np.float32)
    fx, fy = xx / n, yy / h
    # dentro del lienzo con margen, y lejos de los botones de abajo a la derecha
    libre = (fx > 0.09) & (fx < 0.91) & (fy > 0.07) & (fy < 0.93) & ~((fx > 0.5) & (fy > 0.78))
    salida = {}
    for sup, canales, arriba in (('piso', (0,), False), ('pared', (1, 2), True)):
        if fijas and sup in fijas:
            salida[sup] = [round(float(v), 3) for v in fijas[sup]]
            continue
        sup_m = (chico[..., list(canales)].max(-1) > 230).astype(np.uint8)
        if sup_m.sum() < 200:
            continue
        # La marca (mitad del ancho y del alto, en px del mapa chico) con aire alrededor. En una
        # superficie angosta (la franja entre mesada y alacenas) se achica el aire de arriba y
        # abajo hasta que entre; si ni así, el punto más adentro.
        entra = None
        for alto in (0.035, 0.026, 0.019, 0.013):
            kern = cv2.getStructuringElement(cv2.MORPH_RECT, (2 * int(0.075 * n) + 1, 2 * int(alto * n) + 1))
            e = cv2.erode(sup_m, kern).astype(bool) & libre
            if e.any():
                entra = e
                break
        if entra is None:
            d = cv2.distanceTransform(sup_m, cv2.DIST_L2, 5) * libre
            iy, ix = np.unravel_index(int(np.argmax(d)), d.shape)
        else:
            puntaje = (fy if not arriba else 1 - fy) + 0.35 * (1 - fx)
            puntaje = np.where(entra, puntaje, -1)
            iy, ix = np.unravel_index(int(np.argmax(puntaje)), puntaje.shape)
        salida[sup] = [round(float(ix + 0.5) / n, 3), round(float(iy + 0.5) / h, 3)]
    return salida


def procesar(red, amb, control):
    ruta = os.path.join(AQUI, 'fuentes', amb['archivo'])
    img = np.asarray(Image.open(ruta).convert('RGB'))
    H, W = img.shape[:2]
    prob = segmentar(red, img)
    cam, planos = estimar_planos(amb['camara'], prob, H, W, amb)
    print(f"  planos: { {k: round(v) for k, v in planos.items()} }, origen {np.round(cam['origen'], 1).tolist()}")
    M = matrices(cam, planos)

    gris = cv2.cvtColor(img, cv2.COLOR_RGB2GRAY).astype(np.float32) / 255
    cx, yh, f, h = cam['cx'], cam['yh'], cam['f'], cam['h']
    yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
    # Dónde puede estar cada plano según la geometría.
    debajo = (yy > yh + 4).astype(np.float32)
    # Los rincones son verticales en la foto: columna donde la pared del fondo toca cada costado.
    Df = planos.get('Dfondo')
    Ui, Ud = planos.get('Uizquierda'), planos.get('Uderecha')
    x_ri = float(camara.proyectar(camara.piso(cam), Ui, Df)[0]) if (Ui is not None and Df is not None) else -1e9
    x_rd = float(camara.proyectar(camara.piso(cam), Ud, Df)[0]) if (Ud is not None and Df is not None) else 1e9
    # columna que separa la pared izquierda de la derecha (cualquiera entre los dos rincones)
    x_centro = (x_ri + x_rd) / 2 if (x_ri > -1e8 and x_rd < 1e8) else cx
    usar = amb.get('superficies', ['piso', 'fondo', 'costados'])
    hay_fondo = 'fondo' in usar and 'fondo' in M
    hay_cost = 'costados' in usar

    def sobre_la_base(tolerancia):
        """Píxeles por encima de la línea donde una pared toca el piso (más `tolerancia` px):
        los que, bajados `tolerancia` px, siguen sobre la pared a más de 0 cm del piso."""
        s = np.zeros((H, W), bool)
        yt = yy - tolerancia
        if hay_fondo:
            s |= (xx >= x_ri) & (xx <= x_rd) & (coordenada_v(M['fondo'], xx, yt) > 0)
        if hay_cost and 'izquierda' in M:
            s |= (xx < x_ri) & (coordenada_v(M['izquierda'], xx, yt) > 0)
        if hay_cost and 'derecha' in M:
            s |= (xx > x_rd) & (coordenada_v(M['derecha'], xx, yt) > 0)
        return s

    excluir = np.zeros((H, W), np.float32)
    en_pared = None
    for obj in amb.get('objetos', []):
        # [x0, y0, x1, y1] = GrabCut; {"caja": [...], "color": true} = mueble de color (madera)
        if isinstance(obj, dict) and obj.get('color'):
            if en_pared is None:
                en_pared = sobre_la_base(0)
            excluir = np.maximum(excluir, recortar_mueble(img, obj['caja'], en_pared))
        else:
            excluir = np.maximum(excluir, recortar_objeto(img, obj['caja'] if isinstance(obj, dict) else obj))
    if amb.get('objetos'):
        # un poco más grande y con borde suave, para que la placa no asome por el contorno
        excluir = cv2.dilate(excluir, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5)))
        excluir = cv2.GaussianBlur(excluir, (0, 0), 1.2)
    # los polígonos van tal cual: son medidos a mano sobre el borde (una columna, un nicho)
    poligonos = np.zeros((H, W), np.float32)
    for poli in amb.get('excluir', []):
        cv2.fillPoly(poligonos, [np.array(poli, np.int32)], 1)
    excluir = np.maximum(excluir, poligonos)
    solo_pared = np.ones((H, W), np.float32)
    if amb.get('soloPared'):
        solo_pared[:] = 0
        for poli in amb['soloPared']:
            cv2.fillPoly(solo_pared, [np.array(poli, np.int32)], 1)

    # Altura sobre el piso de cada píxel de pared (cm), según la perspectiva.
    alto_fondo = coordenada_v(M['fondo'], xx, yy) if 'fondo' in M else None
    lados = [coordenada_v(M[k], xx, yy) if k in M else np.full((H, W), 1e9, np.float32)
             for k in ('izquierda', 'derecha')]
    alto_cost = np.where(xx < x_centro, lados[0], lados[1])

    # El piso no sube más allá de donde lo corta una pared: así el encuentro es una línea recta
    # y no la ondulación que deja la segmentación sobre el zócalo.
    forma_piso = debajo * (1 - excluir) * ~sobre_la_base(-1)
    m_piso = mascara(prob, amb['clasesPiso'], gris, forma_piso)
    # 'forzarPiso': zonas que son piso aunque la segmentación diga otra cosa (lo que se ve entre
    # las patas de una mesa). Lo excluido y los objetos siguen afuera.
    forzar_piso = np.zeros((H, W), np.float32)
    for poli in amb.get('forzarPiso', []):
        cv2.fillPoly(forzar_piso, [np.array(poli, np.int32)], 1)
    m_piso = np.maximum(m_piso, forzar_piso * forma_piso)
    # Junto a un polígono medido a mano (la columna) la segmentación deja el borde del piso
    # difuso y asoma un filo del piso original: ahí el piso llega entero hasta el polígono.
    if amb.get('excluir'):
        anillo = cv2.dilate(poligonos, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (15, 15))) - poligonos
        # (alcanza con que haya piso a pocos px: la segmentación a veces corta un filo contra el borde)
        cerca = cv2.dilate(m_piso, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9)))
        m_piso = np.where((anillo > 0) & (cerca > 0.5), forma_piso, m_piso).astype(np.float32)
    hasta_base = sobre_la_base(1)
    en_fondo = ((xx >= x_ri) & (xx <= x_rd) & hasta_base).astype(np.float32)
    costados = (((xx < x_ri) & ('izquierda' in M)) | ((xx > x_rd) & ('derecha' in M))) & hasta_base
    costados = costados.astype(np.float32)
    zocalo = amb.get('zocaloCm', 0)
    # En la franja de abajo de la pared vale lo que la segmentación tomó como pared o como piso
    # (el zócalo suele salir como piso); lo que sea mueble o artefacto sigue afuera.
    franja = max(zocalo, 4) + 3
    ambas = amb['clasesPared'] + amb['clasesPiso']

    # 'forzar': zonas que son pared aunque la segmentación diga otra cosa (la pared que se ve a
    # través del vidrio de la ducha). Lo excluido y los objetos siguen afuera.
    forzar = np.zeros((H, W), np.float32)
    for poli in amb.get('forzar', []):
        cv2.fillPoly(forzar, [np.array(poli, np.int32)], 1)

    def pared(forma, alto):
        m = mascara(prob, amb['clasesPared'], gris, forma)
        if alto is not None:
            banda = ((alto < franja) & (alto > -2)).astype(np.float32)
            m = np.maximum(m, mascara(prob, ambas, gris, forma * banda))
        return np.maximum(m, forzar * forma)

    m_fondo = pared(en_fondo * (1 - excluir) * solo_pared, alto_fondo) if hay_fondo \
        else np.zeros((H, W), np.float32)
    m_cost = pared(costados * (1 - excluir), alto_cost) if hay_cost else np.zeros((H, W), np.float32)
    # Un píxel es de un solo plano: el piso manda sobre las paredes en el borde.
    m_fondo *= (1 - m_piso)
    m_cost *= (1 - m_piso)

    lum = a_srgb_lineal(img) @ np.array([0.2126, 0.7152, 0.0722], np.float32)
    # El zócalo es oscuro por su color, no por la luz: para medir la luz de la pared se lo
    # saca y esa franja toma la luz de lo que tiene arriba.
    if not zocalo:
        alto_fondo = alto_cost = None
    luz = np.ones((H, W), np.float32)
    for m, juntas, alto in ((m_piso, True, None), (m_fondo, False, alto_fondo), (m_cost, False, alto_cost)):
        if m.max() > 0:
            m_luz = m * (alto >= zocalo) if alto is not None else m
            l = mapa_de_luz(lum, m_luz, juntas)
            luz = np.where(m > 0.02, l, luz)
    # codificación: v = s / (1 + s), así entra de 0 a ~4 veces la luz media
    luz_cod = np.clip(luz / (1 + luz), 0, 1)

    escala = ANCHO_WEB / W
    hw = int(round(H * escala))
    d = os.path.join(SALIDA, amb['id'])
    os.makedirs(d, exist_ok=True)
    Image.fromarray(img).resize((ANCHO_WEB, hw), Image.LANCZOS).save(os.path.join(d, 'foto.webp'), 'WEBP', quality=86, method=6)
    Image.fromarray(img).resize((360, int(round(360 * H / W))), Image.LANCZOS).save(os.path.join(d, 'mini.webp'), 'WEBP', quality=80, method=6)
    mapa = np.stack([m_piso, m_fondo, m_cost], -1)
    mapa = cv2.resize(mapa, (ANCHO_WEB, hw), interpolation=cv2.INTER_AREA)
    Image.fromarray((mapa * 255 + 0.5).astype(np.uint8)).save(os.path.join(d, 'mapa.png'), optimize=True)
    luz_web = cv2.resize(luz_cod, (ANCHO_WEB, hw), interpolation=cv2.INTER_AREA)
    luz8 = (luz_web * 255 + 0.5).astype(np.uint8)
    Image.fromarray(np.stack([luz8] * 3, -1)).save(os.path.join(d, 'luz.webp'), 'WEBP', quality=90, method=6)

    # Luminancia lineal típica de cada superficie en la foto: el motor la usa para que el
    # producto quede con la exposición del ambiente (el mapa de luz es relativo a esta).
    lado_izq = xx < x_centro
    zonas = {'piso': m_piso, 'fondo': m_fondo,
             'izquierda': m_cost * lado_izq, 'derecha': m_cost * ~lado_izq}

    planos_json = []
    for clave, sup, canal in (('piso', 'piso', 'r'), ('fondo', 'pared', 'g'),
                              ('izquierda', 'pared', 'b'), ('derecha', 'pared', 'b')):
        if clave not in M:
            continue
        if clave == 'fondo' and 'fondo' not in usar:
            continue
        if clave in ('izquierda', 'derecha') and 'costados' not in usar:
            continue
        dentro = zonas[clave] > 0.5
        media = float(np.median(lum[dentro])) if dentro.sum() > 100 else None
        planos_json.append({'id': clave, 'superficie': sup, 'canal': canal,
                            'luzMedia': round(media, 4) if media else None,
                            'matriz': a_web(M[clave], escala)})
    salida = {
        'id': amb['id'], 'nombre': amb['nombre'],
        'foto': f'assets/visualizador/ambientes/{amb["id"]}/foto.webp',
        'mini': f'assets/visualizador/ambientes/{amb["id"]}/mini.webp',
        'mapa': f'assets/visualizador/ambientes/{amb["id"]}/mapa.png',
        'luz': f'assets/visualizador/ambientes/{amb["id"]}/luz.webp',
        'px': [ANCHO_WEB, hw],
        # columna que separa la pared izquierda de la derecha (en px de la foto web)
        'xCentro': x_centro * escala,
        'planos': planos_json,
        'productoInicial': amb.get('productoInicial', {}),
        'marcas': marcas((mapa * 255 + 0.5).astype(np.uint8), amb.get('marcas')),
    }

    if control:
        os.makedirs(control, exist_ok=True)
        vis = img.astype(np.float32)
        col = {'r': (255, 0, 160), 'g': (0, 180, 255), 'b': (255, 200, 0)}
        for m, c in ((m_piso, col['r']), (m_fondo, col['g']), (m_cost, col['b'])):
            vis = vis * (1 - 0.45 * m[..., None]) + np.array(c, np.float32) * 0.45 * m[..., None]
        vis = vis.astype(np.uint8)
        # grilla de 60 cm sobre cada plano, para controlar la perspectiva
        for p in planos_json:
            Mi = np.linalg.inv(np.array(M[p['id']], np.float64))
            for k in range(-30, 31):
                for eje in (0, 1):
                    pts = []
                    for t in np.linspace(-1200, 1200, 241):
                        uv = (k * 60.0, t) if eje == 0 else (t, k * 60.0)
                        q = Mi @ np.array([uv[0], uv[1], 1.0])
                        if q[2] == 0:
                            continue
                        x, y = q[:2] / q[2]
                        canal = {'r': m_piso, 'g': m_fondo, 'b': m_cost}[p['canal']]
                        if 0 <= x < W and 0 <= y < H and canal[int(y), int(x)] > 0.5:
                            pts.append((int(x), int(y)))
                        elif len(pts) > 1:
                            cv2.polylines(vis, [np.array(pts)], False, (255, 0, 0), 2)
                            pts = []
                        else:
                            pts = []
                    if len(pts) > 1:
                        cv2.polylines(vis, [np.array(pts)], False, (255, 0, 0), 2)
        Image.fromarray(vis).resize((1200, int(1200 * H / W))).save(os.path.join(control, f'{amb["id"]}.jpg'), quality=85)
        Image.fromarray(np.clip(luz_web / (1 - np.minimum(luz_web, 0.99)) * 120, 0, 255).astype(np.uint8)).save(
            os.path.join(control, f'{amb["id"]}_luz.jpg'), quality=85)
    return salida


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--modelo')
    ap.add_argument('--solo')
    ap.add_argument('--control')
    ap.add_argument('--marcas', action='store_true',
                    help='solo recalcula las marcas Piso/Pared con los mapas ya generados')
    a = ap.parse_args()
    fuente = json.load(open(FUENTE, encoding='utf-8'))
    if a.marcas:
        datos = json.load(open(SALIDA_JSON, encoding='utf-8'))
        por_id = {x['id']: x for x in fuente['ambientes']}
        for amb in datos['ambientes']:
            mapa = np.asarray(Image.open(os.path.join(RAIZ, amb['mapa'])).convert('RGB'))
            amb['marcas'] = marcas(mapa, por_id.get(amb['id'], {}).get('marcas'))
            print('-', amb['id'], amb['marcas'])
        with open(SALIDA_JSON, 'w', encoding='utf-8') as fh:
            json.dump(datos, fh, ensure_ascii=False, indent=1)
        return
    if not a.modelo:
        ap.error('falta --modelo')
    red = cv2.dnn.readNetFromONNX(a.modelo)
    previos = {}
    if os.path.exists(SALIDA_JSON):
        previos = {x['id']: x for x in json.load(open(SALIDA_JSON, encoding='utf-8'))['ambientes']}
    lista = []
    for amb in fuente['ambientes']:
        if a.solo and amb['id'] != a.solo:
            if amb['id'] in previos:
                lista.append(previos[amb['id']])
            continue
        print('-', amb['id'])
        lista.append(procesar(red, amb, a.control))
    with open(SALIDA_JSON, 'w', encoding='utf-8') as fh:
        json.dump({'version': 1, 'ambientes': lista}, fh, ensure_ascii=False, indent=1)
    print('listo:', len(lista), 'ambientes')


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    main()
