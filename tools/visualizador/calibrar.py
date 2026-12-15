"""Calibra la cámara de un ambiente con las juntas del piso que ya tiene la foto.

Las fotos generadas traen un piso de placas. Si la cámara del visualizador coincide con la de la
foto, una placa del mismo tamaño cae sobre esas juntas: misma orientación, mismo tamaño y misma
posición. Hace falta cuando la habitación está vista en diagonal (el living): con la cámara
"de frente" las placas salen con otra orientación y otro tamaño que las de la foto.

  1. Dirección: busca giro, foco y horizonte para que las juntas (líneas finas más oscuras que
     la placa, dentro del piso del mapa.png ya generado) apunten a los dos puntos de fuga.
  2. Juntas: detecta segmentos rectos largos que van hacia esos puntos de fuga y que son más
     oscuros que la placa de los dos lados (el borde de una mancha de sol no lo es).
  3. Centro y tamaño: con placas cuadradas, las dos familias de juntas tienen que repetirse cada
     --lado cm con la misma altura de cámara. Las fotos generadas no siempre tienen el centro
     óptico en el medio: se busca el centro (sobre la recta de los puntos de fuga) y la altura
     con las que las dos familias quedan alineadas a la vez.
  4. Ajuste fino de todo junto, con mínimos cuadrados robustos sobre los segmentos.

Imprime la "camara" para pegar en ambientes-fuente.json y, con --control, deja una imagen con la
grilla sobre la foto para revisarla a ojo.

Uso (desde la raíz del repo):
  python -I tools/visualizador/calibrar.py living [--lado 60] [--altura 85] [--control DIR]
(el living se calibró con --altura 85: sin eso, con tan pocas juntas a la vista, ganaba una grilla
más densa que las placas de la foto)
"""
import argparse
import json
import os
import sys

import cv2
import numpy as np
from PIL import Image
from scipy.optimize import least_squares, minimize

AQUI = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, AQUI)
import camara  # noqa: E402

RAIZ = os.path.abspath(os.path.join(AQUI, '..', '..'))
F_MIN, F_MAX = 0.5, 3.0   # foco, en anchos de foto (de gran angular a tele)


def cam_de(q):
    cx, yh, f, giro, h, U0, D0 = q
    return {'cx': cx, 'yh': yh, 'f': f, 'h': h, 'giro': giro, 'origen': [U0, D0]}


def puntos_de_fuga(cam):
    """Puntos de fuga (homogéneos) de las juntas a U constante (van al fondo) y a D constante."""
    K = np.array([[cam['f'], 0, cam['cx']], [0, cam['f'], cam['yh']], [0, 0, 1.0]])
    g = np.radians(cam.get('giro', 0.0))
    c, s = np.cos(g), np.sin(g)
    return K @ np.array([-s, 0, -c]), K @ np.array([c, 0, -s])


def direccion_hacia(v, x, y):
    """Ángulo de la recta que pasa por (x, y) y el punto de fuga homogéneo v."""
    a = y * v[2] - v[1]
    b = v[0] - x * v[2]
    return np.arctan2(-a, b)


def dif_angulo(a, b):
    return np.abs(np.angle(np.exp(2j * (a - b)))) / 2


# ------------------------------------------------------------------ 1. dirección

def orientaciones(img, piso):
    """Píxeles de junta del piso con la dirección local de la línea."""
    L = cv2.cvtColor(img, cv2.COLOR_RGB2GRAY).astype(np.float32) / 255
    bh = cv2.morphologyEx(L, cv2.MORPH_BLACKHAT, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (17, 17)))
    bh = bh / (cv2.GaussianBlur(L, (0, 0), 12) + 0.05)
    m = cv2.erode((piso > 0.5).astype(np.uint8), cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (15, 15))) > 0
    umbral = np.percentile(bh[m], 88)
    gx = cv2.Sobel(bh, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(bh, cv2.CV_32F, 0, 1, ksize=3)
    jxx = cv2.GaussianBlur(gx * gx, (0, 0), 3)
    jyy = cv2.GaussianBlur(gy * gy, (0, 0), 3)
    jxy = cv2.GaussianBlur(gx * gy, (0, 0), 3)
    coh = np.sqrt((jxx - jyy) ** 2 + 4 * jxy ** 2) / (jxx + jyy + 1e-9)
    ang = 0.5 * np.arctan2(2 * jxy, jxx - jyy) + np.pi / 2
    ys, xs = np.nonzero(m & (bh > umbral) & (coh > 0.6))
    sel = np.random.default_rng(7).choice(len(xs), min(len(xs), 2500), replace=False)
    ys, xs = ys[sel], xs[sel]
    return xs.astype(np.float64), ys.astype(np.float64), (bh[ys, xs] - umbral).astype(np.float64), ang[ys, xs]


def puntaje_direccion(cam, xs, ys, w, ang):
    mejor = 0
    for v in puntos_de_fuga(cam):
        mejor = np.maximum(mejor, np.cos(dif_angulo(ang, direccion_hacia(v, xs, ys))) ** 2)
    return float(np.sum(w * mejor ** 8) / np.sum(w))


def buscar_direccion(img, piso, cx, yh0):
    xs, ys, w, ang = orientaciones(img, piso)
    mejor = (-1, None)
    for g in np.arange(-40, 40.5, 2.0):
        for f in np.arange(900, 4001, 200):
            for yh in np.arange(yh0 - 240, yh0 + 241, 20):
                s = puntaje_direccion({'cx': cx, 'yh': yh, 'f': f, 'giro': g}, xs, ys, w, ang)
                if s > mejor[0]:
                    mejor = (s, (yh, f, g))
    res = minimize(lambda q: -puntaje_direccion({'cx': cx, 'yh': q[0], 'f': q[1], 'giro': q[2]}, xs, ys, w, ang),
                   mejor[1], method='Nelder-Mead', options={'xatol': 0.01, 'fatol': 1e-6, 'maxiter': 3000})
    yh, f, g = res.x
    print(f'  dirección: giro {g:.2f}°, foco {f:.0f}, horizonte {yh:.0f} (puntaje {-res.fun:.3f})')
    return yh, f, g


# ------------------------------------------------------------------ 2. juntas

def segmentos_de_junta(img, piso, cam):
    """Segmentos rectos del piso que van a un punto de fuga y son más oscuros que los dos lados.
    Devuelve (segmentos Nx4, familia: 1 = U constante, 2 = D constante)."""
    H, W = piso.shape
    L = cv2.cvtColor(img, cv2.COLOR_RGB2GRAY)
    segs = cv2.createLineSegmentDetector().detect(L)[0].reshape(-1, 4).astype(np.float64)
    x1, y1, x2, y2 = segs.T
    mx, my = (x1 + x2) / 2, (y1 + y2) / 2
    largo = np.hypot(x2 - x1, y2 - y1)
    dentro = cv2.erode((piso > 0.5).astype(np.uint8), np.ones((9, 9), np.uint8)) > 0
    ok = (largo > 40) & dentro[np.clip(my, 0, H - 1).astype(int), np.clip(mx, 0, W - 1).astype(int)]
    ang = np.arctan2(y2 - y1, x2 - x1)
    fam = np.zeros(len(segs), int)
    for k, v in enumerate(puntos_de_fuga(cam), start=1):
        fam[(fam == 0) & ok & (dif_angulo(ang, direccion_hacia(v, mx, my)) < np.radians(1.5))] = k
    # más oscuro que la placa de los dos lados (a 7 px de cada lado, en 9 puntos del segmento)
    Lf = cv2.GaussianBlur(L.astype(np.float32), (0, 0), 1.2)
    nx, ny = -(y2 - y1) / np.maximum(largo, 1e-9), (x2 - x1) / np.maximum(largo, 1e-9)
    t = np.linspace(0.1, 0.9, 9)[None, :]
    px, py = x1[:, None] + (x2 - x1)[:, None] * t, y1[:, None] + (y2 - y1)[:, None] * t

    def lum(dx, dy):
        xx = np.clip(px + dx, 0, W - 1).astype(int)
        yy = np.clip(py + dy, 0, H - 1).astype(int)
        return np.median(Lf[yy, xx], axis=1)
    centro = lum(0, 0)
    a = lum(7 * nx[:, None], 7 * ny[:, None])
    b = lum(-7 * nx[:, None], -7 * ny[:, None])
    junta = (np.minimum(a, b) - centro) > 1
    fam[~junta] = 0
    print(f'  segmentos de junta: {np.sum(fam == 1)} hacia el fondo, {np.sum(fam == 2)} de lado')
    return segs[fam > 0], fam[fam > 0]


# ------------------------------------------------------------------ 3 y 4. centro, tamaño, ajuste

def muestras(segs, fam, n=7):
    t = np.linspace(0, 1, n)
    px = (segs[:, 0:1] + (segs[:, 2:3] - segs[:, 0:1]) * t).ravel()
    py = (segs[:, 1:2] + (segs[:, 3:4] - segs[:, 1:2]) * t).ravel()
    peso = np.repeat(np.hypot(segs[:, 2] - segs[:, 0], segs[:, 3] - segs[:, 1]), n)
    return px, py, np.repeat(fam, n), peso


def coordenadas(cam, px, py):
    """U, D de cada punto y cuántos cm cambian por px (para pasar distancias a px)."""
    M = np.linalg.inv(camara.piso(cam))
    den = M[2, 0] * px + M[2, 1] * py + M[2, 2]
    U = (M[0, 0] * px + M[0, 1] * py + M[0, 2]) / den
    D = (M[1, 0] * px + M[1, 1] * py + M[1, 2]) / den
    gu = np.hypot((M[0, 0] - U * M[2, 0]) / den, (M[0, 1] - U * M[2, 1]) / den)
    gd = np.hypot((M[1, 0] - D * M[2, 0]) / den, (M[1, 1] - D * M[2, 1]) / den)
    return U, D, gu, gd


def centro_y_tamano(segs, fam, yh, f, g, cx0, W, lado, altura=None):
    """Con los mismos puntos de fuga, el centro óptico se mueve sobre el horizonte (el foco y el
    giro lo acompañan). Para cada centro, la altura con la que cada familia se repite cada `lado`
    cm; gana el centro con el que las dos familias se alinean con la misma altura.
    Con pocas juntas a la vista puede haber dos alturas casi igual de buenas: `altura` (cm,
    aproximada) dice cerca de cuál buscar; se elige mirando la imagen de control."""
    xB = cx0 + f * np.tan(np.radians(g))          # fuga de las juntas que van al fondo
    xA = cx0 - f / np.tan(np.radians(g)) if abs(g) > 0.5 else None
    x1, y1, x2, y2 = segs.T
    mx, my = (x1 + x2) / 2, (y1 + y2) / 2
    w = np.hypot(x2 - x1, y2 - y1)
    alturas = np.geomspace(30, 300, 3000)

    def concentracion(vals, ww):
        z = np.exp(2j * np.pi * np.outer(alturas, vals) / lado)
        return np.abs(z @ ww) / ww.sum()
    mejor = (-1, None)
    centros = np.linspace(W * 0.2, W * 0.8, 121) if xA is not None else [cx0]
    for cx in centros:
        if xA is not None:
            if not (min(xA, xB) < cx < max(xA, xB)):
                continue
            fc = np.sqrt((xB - cx) * (cx - xA))
            if not (F_MIN * W <= fc <= F_MAX * W):   # lentes razonables, nada de soluciones raras
                continue
            gc = np.degrees(np.arctan2(xB - cx, fc))
        else:
            fc, gc = f, g
        M1 = np.linalg.inv(camara.piso(cam_de([cx, yh, fc, gc, 1.0, 0, 0])))
        U1, D1 = camara.proyectar(M1, mx, my)
        rU = concentracion(U1[fam == 1], w[fam == 1])
        rD = concentracion(D1[fam == 2], w[fam == 2])
        r = rU * rD
        if altura:
            r = r * (np.abs(np.log(alturas / altura)) < np.log(1.15))
            k = int(np.argmax(r))
        else:
            # la placa más grande que explica las juntas (una grilla el doble de densa también
            # pasa por todas, pero deja juntas de más)
            k = int(np.flatnonzero(r >= 0.9 * r.max())[0])
            k = k + int(np.argmax(r[k:k + 40]))
        if r[k] > mejor[0]:
            mejor = (r[k], (cx, fc, gc, alturas[k], rU[k], rD[k]))
    cx, fc, gc, h, rU, rD = mejor[1]
    print(f'  centro {cx:.0f} (foto: {W / 2:.0f}), foco {fc:.0f}, giro {gc:.2f}°, altura {h:.1f} cm '
          f'(alineación de juntas: al fondo {rU:.2f}, de lado {rD:.2f})')
    return cx, fc, gc, h


def ajustar(segs, fam, q, lado, W):
    px, py, pf, peso = muestras(segs, fam)
    # el horizonte ya lo fijaron las direcciones de todas las juntas: acá solo se retoca
    lim = ([0.2 * W, q[1] - 30, F_MIN * W, -45, 20, -1e4, -1e4],
           [0.8 * W, q[1] + 30, F_MAX * W, 45, 400, 1e4, 1e4])
    U, D, _, _ = coordenadas(cam_de(q), px, py)

    def fase(v, ww):
        return (np.angle(np.sum(ww * np.exp(2j * np.pi * v / lado))) / (2 * np.pi) * lado) % lado
    q = np.array(q, np.float64)
    q[5] = fase(U[pf == 1], peso[pf == 1])
    q[6] = fase(D[pf == 2], peso[pf == 2])
    raiz = np.sqrt(peso / peso.mean())
    for escala in (3.0, 1.5):
        U, D, _, _ = coordenadas(cam_de(q), px, py)
        kU, kD = np.round(U / lado), np.round(D / lado)   # a qué junta va cada punto

        def residuos(q):
            U, D, gu, gd = coordenadas(cam_de(q), px, py)
            return raiz * np.where(pf == 1, (U - kU * lado) / gu, (D - kD * lado) / gd)
        q = least_squares(residuos, np.clip(q, *lim), bounds=lim, loss='soft_l1', f_scale=escala,
                          x_scale=[100, 10, 100, 1, 5, 5, 5]).x
    U, D, gu, gd = coordenadas(cam_de(q), px, py)
    r = np.abs(np.where(pf == 1, (U - lado * np.round(U / lado)) / gu, (D - lado * np.round(D / lado)) / gd))
    print(f'  distancia de las juntas a la grilla: mediana {np.median(r):.1f} px, '
          f'el 80% a menos de {np.percentile(r, 80):.1f} px')
    return cam_de(q)


def calibrar(img, piso, cam0, lado, altura=None):
    H, W = piso.shape
    cx0 = W / 2
    yh, f, g = buscar_direccion(img, piso, cx0, cam0['yh'])
    segs, fam = segmentos_de_junta(img, piso, {'cx': cx0, 'yh': yh, 'f': f, 'giro': g})
    cx, fc, gc, h = centro_y_tamano(segs, fam, yh, f, g, cx0, W, lado, altura)
    return ajustar(segs, fam, [cx, yh, fc, gc, h, 0, 0], lado, W), segs, fam


# ------------------------------------------------------------------ control

def dibujar_grilla(img, cam, piso, lado, segs=None, fam=None):
    vis = np.ascontiguousarray(img.copy())
    if segs is not None:
        for s, k in zip(segs.astype(int), fam):
            cv2.line(vis, (s[0], s[1]), (s[2], s[3]), (0, 200, 255) if k == 1 else (0, 255, 120), 5)
    Hm = camara.piso(cam)
    H, W = piso.shape
    ys, xs = np.nonzero(piso > 0.5)
    sel = np.random.default_rng(1).choice(len(xs), min(len(xs), 20000), replace=False)
    U, D = camara.proyectar(np.linalg.inv(Hm), xs[sel], ys[sel])
    for familia in ('U', 'D'):
        vals, otros = (U, D) if familia == 'U' else (D, U)
        ks = range(int(np.floor(vals.min() / lado)), int(np.ceil(vals.max() / lado)) + 1)
        if len(ks) > 300:
            continue
        t = np.linspace(otros.min(), otros.max(), 800)
        for k in ks:
            a, b = (np.full_like(t, k * lado), t) if familia == 'U' else (t, np.full_like(t, k * lado))
            x, y = camara.proyectar(Hm, a, b)
            ok = (x >= 0) & (x < W) & (y >= 0) & (y < H)
            ok &= piso[np.clip(y, 0, H - 1).astype(int), np.clip(x, 0, W - 1).astype(int)] > 0.5
            cortes = np.flatnonzero(np.diff(np.r_[0, ok.astype(int), 0]))
            for i0, i1 in zip(cortes[::2], cortes[1::2]):
                if i1 - i0 > 1:
                    tramo = np.stack([x[i0:i1], y[i0:i1]], -1).round().astype(np.int32)
                    cv2.polylines(vis, [tramo], False, (255, 0, 0), 2, cv2.LINE_AA)
    return vis


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('ambiente')
    ap.add_argument('--lado', type=float, default=60.0, help='lado de las placas de la foto, en cm')
    ap.add_argument('--altura', type=float, help='altura aproximada de la cámara (cm), si hay dudas')
    ap.add_argument('--control', help='carpeta para la imagen de control')
    a = ap.parse_args()
    fuente = json.load(open(os.path.join(AQUI, 'ambientes-fuente.json'), encoding='utf-8'))
    amb = next(x for x in fuente['ambientes'] if x['id'] == a.ambiente)
    img = np.asarray(Image.open(os.path.join(AQUI, 'fuentes', amb['archivo'])).convert('RGB'))
    H, W = img.shape[:2]
    mapa = np.asarray(Image.open(os.path.join(RAIZ, 'assets', 'visualizador', 'ambientes', amb['id'], 'mapa.png')))
    piso = cv2.resize(mapa[..., 0].astype(np.float32) / 255, (W, H), interpolation=cv2.INTER_LINEAR)
    cam, segs, fam = calibrar(img, piso, amb['camara'], a.lado, a.altura)
    salida = {'cx': round(cam['cx'], 1), 'yh': round(cam['yh'], 1), 'f': round(cam['f'], 1),
              'h': round(cam['h'], 2), 'giro': round(cam['giro'], 3),
              'origen': [round(cam['origen'][0], 2), round(cam['origen'][1], 2)]}
    print('"camara":', json.dumps(salida))
    if a.control:
        os.makedirs(a.control, exist_ok=True)
        ruta = os.path.join(a.control, f'{amb["id"]}_calibrado.jpg')
        Image.fromarray(dibujar_grilla(img, cam, piso, a.lado, segs, fam)).save(ruta, quality=90)
        print('control:', ruta)


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8', line_buffering=True)
    main()
