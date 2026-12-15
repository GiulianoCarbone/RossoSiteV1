"""Texturas del visualizador a partir de las fotos del catálogo.

Lee el snapshot público del catálogo (config/catalogoSnapshot), toma de cada producto de
"Pisos y Revestimientos" la foto indicada en seleccion.json, le recorta el fondo blanco,
controla que la proporción coincida con la medida del nombre ("Alicura 36x36") y guarda:

  assets/visualizador/texturas/<sku>.webp   la cara de una placa, de frente
  assets/visualizador/productos.json        lo que el visualizador necesita de cada producto

Uso (desde la raíz del repo):
  python -I tools/visualizador/texturas.py            procesa todo
  python -I tools/visualizador/texturas.py --hoja X   además arma una hoja de control en X.jpg

Los originales bajados quedan en tools/visualizador/_cache/ (no se versiona).
"""
import argparse
import io
import json
import os
import re
import sys
import unicodedata
import urllib.request

import numpy as np
from PIL import Image, ImageDraw, ImageFont

RAIZ = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
AQUI = os.path.dirname(os.path.abspath(__file__))
CACHE = os.path.join(AQUI, '_cache')
SALIDA_TEX = os.path.join(RAIZ, 'assets', 'visualizador', 'texturas')
SALIDA_JSON = os.path.join(RAIZ, 'assets', 'visualizador', 'productos.json')

SNAPSHOT_URL = ('https://firestore.googleapis.com/v1/projects/backend-panel-vendedores/databases/'
                '(default)/documents/config/catalogoSnapshot?key=AIzaSyD9p16QACzSifXaTl1TojcuUKDijuE77S0')
CLOUDINARY = 'https://res.cloudinary.com/dbntmfmdv/image/upload/c_limit,w_2000,h_2000,f_jpg,q_95/'

LADO_MAX = 1024          # px del lado más largo de la textura
LADO_MINI = 200          # px de la miniatura de la grilla
SALIDA_MINI = os.path.join(SALIDA_TEX, 'mini')
RECORTE_BORDE = 0.02     # se come un 2 % por lado: biseles, bordes redondeados, sombras
TOLERANCIA_PROPORCION = 0.16

# Pastinas que se ofrecen en el visualizador. La de cada producto por defecto es la más
# parecida al color medio de la placa.
PASTINAS = {
    'blanca':      (242, 240, 234),
    'marfil':      (228, 218, 196),
    'gris-claro':  (200, 198, 193),
    'gris':        (150, 148, 144),
    'gris-oscuro': (92, 90, 87),
    'negra':       (42, 41, 40),
    'beige':       (196, 178, 152),
    'marron':      (120, 90, 67),
}

# Formatos que en el catálogo son de pared (revestimiento cerámico).
FORMATOS_PARED = {(25, 35), (32, 47), (34, 51), (45, 120), (7, 25), (30, 45), (31, 53), (35, 60)}
PALABRAS_PARED = ('murete', 'muro piedra', 'listel', 'lambri', 'placa uv', 'placas uv')

MEDIDA = re.compile(r'(\d+(?:[.,]\d+)?)\s*[xX×]\s*(\d+(?:[.,]\d+)?)')


def norm(s):
    return unicodedata.normalize('NFD', str(s or '').lower()).encode('ascii', 'ignore').decode()


def valor(v):
    """Un valor de la API REST de Firestore a Python."""
    if 'stringValue' in v: return v['stringValue']
    if 'integerValue' in v: return int(v['integerValue'])
    if 'doubleValue' in v: return v['doubleValue']
    if 'booleanValue' in v: return v['booleanValue']
    if 'nullValue' in v: return None
    if 'timestampValue' in v: return v['timestampValue']
    if 'arrayValue' in v: return [valor(x) for x in v['arrayValue'].get('values', [])]
    if 'mapValue' in v: return {k: valor(x) for k, x in v['mapValue'].get('fields', {}).items()}
    return None


def bajar(url):
    req = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0 (texturas-visualizador)'})
    return urllib.request.urlopen(req, timeout=60).read()


def catalogo():
    """Todos los productos disponibles del snapshot público del catálogo."""
    crudo = json.loads(bajar(SNAPSHOT_URL))
    doc = {k: valor(v) for k, v in crudo['fields'].items()}
    return [p for p in doc['productos'] if p.get('disponible') is not False]


def revestimientos(todos=None):
    return [p for p in (todos if todos is not None else catalogo())
            if 'revestimiento' in norm(p.get('categoria'))]


# ------------------------------------------------------------------ datos para la lista de materiales
_DEC = r'(\d{1,2}[.,]\d{1,2})'
# Mismos patrones que extraerRendimiento() de producto.html, de mayor a menor confianza.
# m(?!m) evita confundir con "mm" (juntas, espesor).
_RENDIMIENTO = [re.compile(x, re.I) for x in (
    r'rendimiento[^.]{0,30}?' + _DEC + r'\s*m(?!m)',
    r'rinde[^.]{0,30}?' + _DEC + r'\s*m(?!m)',
    _DEC + r'\s*m2?\s*(?:por|x|/)\s*caja',
    r'caja[^.]{0,40}?' + _DEC + r'\s*m(?!m)',
)]
_PIEZAS = re.compile(r'(\d{1,2})\s*piezas?\s*(?:por|x|en cada)\s*caja|caja[^.]{0,25}?\b(\d{1,2})\s*piezas?', re.I)
_ESPESOR = re.compile(r'espesor(?:\s+de)?\s*(\d{1,2}(?:[.,]\d)?)\s*mm|(\d{1,2}(?:[.,]\d)?)\s*mm\s+de\s+espesor', re.I)


def m2_por_caja(descripcion, tam_cm):
    txt = str(descripcion or '').replace('²', '2')
    for rx in _RENDIMIENTO:
        m = rx.search(txt)
        if m:
            v = float(m.group(1).replace(',', '.'))
            if 0.8 <= v <= 4.0:
                return v
    m = _PIEZAS.search(txt)                       # "2 piezas por caja": se calcula con la medida
    if m and tam_cm:
        v = int(m.group(1) or m.group(2)) * tam_cm[0] * tam_cm[1] / 10000
        if 0.5 <= v <= 4.0:
            return round(v, 4)
    return None


def espesor_mm(descripcion):
    m = _ESPESOR.search(str(descripcion or ''))
    if m:
        v = float((m.group(1) or m.group(2)).replace(',', '.'))
        if 4 <= v <= 20:
            return v
    return None


_PIEZA_MM = re.compile(r'(\d{3,4})\s*mm(?:\s+de\s+\w+)?\s*(?:por|x)\s*(\d{3,4})\s*mm', re.I)


def datos_de_venta(p, tam_cm):
    unidad = norm(p.get('unidad')).replace('²', '2')
    unidad = 'm2' if unidad.startswith('m') else ('caja' if 'caja' in unidad else 'unidad')
    datos = {'unidadVenta': unidad,
             'm2Caja': m2_por_caja(p.get('descripcion'), tam_cm),
             'espesorMm': espesor_mm(p.get('descripcion'))}
    # Lo que se vende por unidad (placas UV) puede medir más que lo que se dibuja: va la medida real.
    m = _PIEZA_MM.search(str(p.get('descripcion') or ''))
    if unidad == 'unidad' and m:
        datos['m2Unidad'] = round(int(m.group(1)) * int(m.group(2)) / 1e6, 4)
    return datos


# Pegamentos y pastina que sugiere la lista de materiales; se buscan por nombre en el catálogo.
COMPLEMENTOS = {
    'pegamentoEstandar': r'pegamento estandar ceramica',
    'pegamentoFlex': r'pegamento flex porcelanato',
    'pegamentoSobrePiso': r'pegamento piso (s/|sobre )piso',
    'pastina': r'pastina prestige',
}


def complementos(todos, avisos):
    salida = {}
    for clave, patron in COMPLEMENTOS.items():
        p = next((x for x in todos if re.search(patron, norm(x.get('nombre')))), None)
        if not p:
            avisos.append(f'complemento "{clave}": no está en el catálogo (la lista lo nombra sin link)')
            continue
        kg = re.search(r'x\s*(\d+(?:[.,]\d+)?)\s*kg', norm(p['nombre']))
        dato = {'sku': str(p['sku']), 'nombre': re.sub(r'\s*\(.*?\)', '', p['nombre']).strip(),
                'kg': float(kg.group(1).replace(',', '.')) if kg else None}
        colores = re.search(r'\((.*?)\)', p['nombre'])
        if colores:
            dato['colores'] = [c.strip() for c in re.split(r',|\by\b', colores.group(1)) if c.strip()]
        salida[clave] = dato
    return salida


def original(public_id):
    os.makedirs(CACHE, exist_ok=True)
    archivo = os.path.join(CACHE, public_id.replace('/', '_') + '.jpg')
    if not os.path.exists(archivo):
        with open(archivo, 'wb') as f:
            f.write(bajar(CLOUDINARY + public_id))
    return Image.open(archivo).convert('RGB')


def caja_de_la_placa(img):
    """Caja (x0, y0, x1, y1) de la placa dentro de la foto, y si se recortó fondo.

    Cada lado se mira por separado, porque muchas fotos tienen la placa tocando el borde de
    arriba y el de abajo y fondo solo a los costados. Un margen es fondo si sus columnas (o
    filas) son blanco puro y parejo: un mármol claro que llena la foto no llega a eso. Después
    el borde se corre al escalón más marcado que haya cerca, para dejar afuera las sombras
    proyectadas, que son difusas."""
    a = np.asarray(img, dtype=np.int16)
    h, w, _ = a.shape
    blanco = (a.min(axis=2) >= 247) & ((a.max(axis=2) - a.min(axis=2)) <= 5)
    col_fondo, fila_fondo = blanco.mean(axis=0), blanco.mean(axis=1)

    def margen(perfil):
        n = 0
        while n < len(perfil) and perfil[n] >= 0.985:
            n += 1
        return n

    x0, x1 = margen(col_fondo), w - margen(col_fondo[::-1])
    y0, y1 = margen(fila_fondo), h - margen(fila_fondo[::-1])
    if x1 - x0 < 8 or y1 - y0 < 8:
        return (0, 0, w, h), False          # todo parece fondo: una placa blanca sobre blanco

    lum = a.mean(axis=2)
    gx = np.abs(np.diff(lum, axis=1))[y0:y1].mean(axis=0)     # escalones verticales
    gy = np.abs(np.diff(lum, axis=0))[:, x0:x1].mean(axis=1)  # escalones horizontales
    banda_x, banda_y = max(3, int(w * 0.08)), max(3, int(h * 0.08))

    def al_escalon(perfil, desde, hasta):
        desde, hasta = max(0, desde), min(len(perfil), hasta)
        return desde + int(np.argmax(perfil[desde:hasta])) if hasta > desde else None

    if x0 > 0:
        x0 = (al_escalon(gx, x0 - 2, x0 + banda_x) or x0) + 1
    if x1 < w:
        x1 = (al_escalon(gx, x1 - banda_x, x1 + 1) or x1)
    if y0 > 0:
        y0 = (al_escalon(gy, y0 - 2, y0 + banda_y) or y0) + 1
    if y1 < h:
        y1 = (al_escalon(gy, y1 - banda_y, y1 + 1) or y1)
    recortada = x0 > 0 or y0 > 0 or x1 < w or y1 < h
    return (x0, y0, x1, y1), recortada


def completar_con_espejo(placa, proporcion):
    """La foto muestra un pedazo de una placa más larga (un cuadrado de una de 61x122): se la
    alarga con copias espejadas por el lado largo, como se hace con el mármol en la obra."""
    w, h = placa.size
    vertical = proporcion < 1                     # proporción = ancho / alto buscada
    largo = round(w / proporcion) if vertical else round(h * proporcion)
    tiras, total, espejo = [], 0, False
    while total < largo:
        t = placa
        if espejo:
            t = t.transpose(Image.FLIP_TOP_BOTTOM if vertical else Image.FLIP_LEFT_RIGHT)
        tiras.append(t)
        total += h if vertical else w
        espejo = not espejo
    lienzo = Image.new('RGB', (w, total) if vertical else (total, h))
    pos = 0
    for t in tiras:
        lienzo.paste(t, (0, pos) if vertical else (pos, 0))
        pos += h if vertical else w
    return lienzo.crop((0, 0, w, largo) if vertical else (0, 0, largo, h))


def recortar_a_proporcion(placa, proporcion):
    """Recorte centrado a la proporción de la placa: solo para placas lisas, donde cualquier
    pedazo representa a la pieza entera."""
    w, h = placa.size
    if w / h > proporcion:
        nw = round(h * proporcion)
        return placa.crop(((w - nw) // 2, 0, (w - nw) // 2 + nw, h))
    nh = round(w / proporcion)
    return placa.crop((0, (h - nh) // 2, w, (h - nh) // 2 + nh))


def _a_lineal(x):
    return np.where(x <= 0.04045, x / 12.92, ((x + 0.055) / 1.055) ** 2.4)


def _a_srgb(x):
    x = np.clip(x, 0, 1)
    return np.where(x <= 0.0031308, x * 12.92, 1.055 * x ** (1 / 2.4) - 0.055)


def quitar_degrade(placa, limite=(0.72, 1.38)):
    """Saca la luz despareja de la foto del producto (un lado más claro, centro iluminado),
    que al repetir la placa en el ambiente arma franjas. Ajusta una superficie suave
    (cuadrática) al logaritmo de la luminancia, ignorando lo que se aparta mucho (vetas,
    dibujo), y la divide. El dibujo queda; la corrección tiene tope para no inventar."""
    a = np.asarray(placa.convert('RGB')).astype(np.float32) / 255
    lin = _a_lineal(a)
    L = (lin @ np.array([0.2126, 0.7152, 0.0722], np.float32)).astype(np.float32)
    h, w = L.shape
    n = 48
    chica = np.asarray(Image.fromarray(L, mode='F').resize((n, n), Image.BOX), np.float64)
    yy, xx = np.mgrid[0:n, 0:n].astype(np.float64)
    xx, yy = xx / (n - 1) - 0.5, yy / (n - 1) - 0.5
    A = np.stack([np.ones_like(xx), xx, yy, xx * xx, yy * yy, xx * yy], -1).reshape(-1, 6)
    b = np.log(np.maximum(chica, 1e-3)).reshape(-1)
    c, *_ = np.linalg.lstsq(A, b, rcond=None)
    r = np.abs(b - A @ c)
    ok = r < np.percentile(r, 80)
    c, *_ = np.linalg.lstsq(A[ok], b[ok], rcond=None)
    Y, X = np.mgrid[0:h, 0:w].astype(np.float32)
    X, Y = X / max(1, w - 1) - 0.5, Y / max(1, h - 1) - 0.5
    sup = c[1] * X + c[2] * Y + c[3] * X * X + c[4] * Y * Y + c[5] * X * Y
    f = np.clip(np.exp(-(sup - sup.mean())), *limite).astype(np.float32)
    out = _a_srgb(lin * f[..., None])
    return Image.fromarray((out * 255 + 0.5).astype(np.uint8))


def medida_del_nombre(nombre):
    m = MEDIDA.search(nombre)
    if not m:
        return None
    return float(m.group(1).replace(',', '.')), float(m.group(2).replace(',', '.'))


def titulo_del_nombre(nombre):
    """'Alicura 36x36 - Cerámica Alberdi' -> 'Alicura'."""
    m = MEDIDA.search(nombre)
    t = nombre[:m.start()] if m else nombre.split(' - ')[0]
    return re.sub(r'[\s\-–]+$', '', t).strip() or nombre


def pastina_para(color):
    return min(PASTINAS, key=lambda k: sum((c - p) ** 2 for c, p in zip(color, PASTINAS[k])))


def procesar(p, sel, avisos):
    sku = str(p['sku'])
    ajuste = sel['ajustes'].get(sku, {})
    imagenes = p.get('imagenes') or []
    i = sel['imagen'].get(sku, 0)
    if i >= len(imagenes):
        avisos.append(f'{sku} {p["nombre"]}: no tiene la foto {i}')
        return None
    img = original(imagenes[i])
    w, h = img.size

    if sku in sel['recorte']:
        x0, y0, x1, y1 = sel['recorte'][sku]
        caja, recortada = (int(x0 * w), int(y0 * h), int(x1 * w), int(y1 * h)), True
    else:
        caja, recortada = caja_de_la_placa(img)
    x0, y0, x1, y1 = caja
    dx, dy = int((x1 - x0) * RECORTE_BORDE), int((y1 - y0) * RECORTE_BORDE)
    placa = img.crop((x0 + dx, y0 + dy, x1 - dx, y1 - dy))
    pw, ph = placa.size

    medida = ajuste.get('tamanoCm') or medida_del_nombre(p['nombre'])
    if not medida:
        avisos.append(f'{sku} {p["nombre"]}: el nombre no trae la medida')
        return None
    corto, largo = sorted(medida)
    # La medida va en el mismo sentido que la foto: ancho x alto.
    tam = [largo, corto] if pw >= ph else [corto, largo]
    error = abs((pw / ph) / (tam[0] / tam[1]) - 1)
    completar = ajuste.get('completar')
    if error > TOLERANCIA_PROPORCION and completar == 'espejo':
        placa = completar_con_espejo(placa, tam[0] / tam[1])
    elif error > TOLERANCIA_PROPORCION and completar == 'recortar':
        placa = recortar_a_proporcion(placa, tam[0] / tam[1])
    elif error > TOLERANCIA_PROPORCION and 'tamanoCm' not in ajuste:
        avisos.append(f'{sku} {p["nombre"]}: la foto es {pw}x{ph} y la placa {tam[0]:g}x{tam[1]:g} '
                      f'(difiere {error:.0%}); queda afuera')
        return None
    elif error > 0.02:
        # Diferencias chicas (la foto no es exacta): se recorta al centro para no deformar.
        placa = recortar_a_proporcion(placa, tam[0] / tam[1])
    pw, ph = placa.size

    escala = min(1.0, LADO_MAX / max(pw, ph))
    tex = placa.resize((max(1, round(pw * escala)), max(1, round(ph * escala))), Image.LANCZOS)
    if ajuste.get('corregirLuz', True):
        tex = quitar_degrade(tex)
    os.makedirs(SALIDA_TEX, exist_ok=True)
    tex.save(os.path.join(SALIDA_TEX, f'{sku}.webp'), 'WEBP', quality=84, method=6)
    # Miniatura cuadrada (el centro de la placa) para la grilla de productos.
    lado = min(tex.size)
    x0, y0 = (tex.size[0] - lado) // 2, (tex.size[1] - lado) // 2
    os.makedirs(SALIDA_MINI, exist_ok=True)
    tex.crop((x0, y0, x0 + lado, y0 + lado)).resize((LADO_MINI, LADO_MINI), Image.LANCZOS).save(
        os.path.join(SALIDA_MINI, f'{sku}.webp'), 'WEBP', quality=80, method=6)

    color = tuple(int(c) for c in np.asarray(tex, dtype=np.float32).reshape(-1, 3).mean(axis=0))
    nombre_n = norm(p['nombre'])
    porcelanato = 'porcelanato' in norm(p.get('subcategoria'))
    pared = (tuple(int(round(x)) for x in sorted(medida)) in FORMATOS_PARED
             or any(k in nombre_n for k in PALABRAS_PARED))
    if 'rectificado' in nombre_n:
        junta = 1.5
    elif porcelanato or pared:
        junta = 2
    else:
        junta = 3
    proporcion = largo / corto

    return {
        'sku': sku,
        'nombre': p['nombre'],
        'titulo': titulo_del_nombre(p['nombre']),
        'marca': p.get('marca') or '',
        'subcategoria': p.get('subcategoria') or '',
        'formato': f'{corto:g}x{largo:g}'.replace('.', ','),
        'tamanoCm': ajuste.get('tamanoCm') or tam,
        'textura': f'assets/visualizador/texturas/{sku}.webp',
        'mini': f'assets/visualizador/texturas/mini/{sku}.webp',
        'texturaPx': list(tex.size),
        'superficies': ajuste.get('superficies') or (['pared'] if pared else ['piso', 'pared']),
        'juntaMm': ajuste.get('juntaMm', junta),
        'pastina': ajuste.get('pastina') or pastina_para(color),
        'patron': ajuste.get('patron') or ('trabado-1/3' if proporcion >= 3 else 'recto'),
        'variacion': ajuste.get('variacion') or ('rotar-90' if proporcion < 1.05 else 'rotar-180'),
        'color': '#%02x%02x%02x' % color,
        **datos_de_venta(p, ajuste.get('tamanoCm') or tam),
        'fuente': {'imagen': imagenes[i], 'caja': list(caja), 'fondoRecortado': recortada},
    }


def hoja_de_control(productos, destino):
    """Cada textura repetida 2x2 con junta: muestra recortes malos y costuras feas."""
    celda, cols = 220, 8
    filas = (len(productos) + cols - 1) // cols
    hoja = Image.new('RGB', (cols * celda, filas * (celda + 24)), 'white')
    d = ImageDraw.Draw(hoja)
    try:
        fuente = ImageFont.truetype('arial.ttf', 15)
    except OSError:
        fuente = ImageFont.load_default()
    for k, p in enumerate(productos):
        x, y = (k % cols) * celda, (k // cols) * (celda + 24)
        tex = Image.open(os.path.join(RAIZ, p['textura'])).convert('RGB')
        tw, th = p['tamanoCm']
        lado = (celda - 14) / 2
        esc = lado / max(tw, th)
        cw, ch = max(1, int(tw * esc)), max(1, int(th * esc))
        t = tex.resize((cw, ch))
        for i in range(2):
            for j in range(2):
                hoja.paste(t, (x + 4 + i * (cw + 3), y + 4 + j * (ch + 3)))
        d.text((x + 4, y + celda + 2), f'{p["sku"]} {p["titulo"][:16]}', fill='black', font=fuente)
    hoja.save(destino, quality=82)


def actualizar_datos(todos):
    """Refresca los datos de venta de productos.json desde el catálogo, sin rehacer texturas."""
    datos = json.load(open(SALIDA_JSON, encoding='utf-8'))
    por_sku = {str(p['sku']): p for p in todos}
    avisos = []
    for prod in datos['productos']:
        p = por_sku.get(prod['sku'])
        if not p:
            avisos.append(f"{prod['sku']} {prod['nombre']}: ya no está en el catálogo (se deja como estaba)")
            continue
        prod.update(datos_de_venta(p, prod['tamanoCm']))
    datos['complementos'] = complementos(todos, avisos)
    # Los datos de venta van antes de 'fuente', como en un armado completo.
    orden = lambda d: {**{k: v for k, v in d.items() if k != 'fuente'}, 'fuente': d['fuente']}
    datos['productos'] = [orden(p) for p in datos['productos']]
    with open(SALIDA_JSON, 'w', encoding='utf-8') as f:
        json.dump(datos, f, ensure_ascii=False, indent=1)
    con = sum(1 for p in datos['productos'] if p.get('m2Caja'))
    print(f"{len(datos['productos'])} productos; {con} con m2 por caja; complementos: {', '.join(datos['complementos'])}")
    for a in avisos:
        print('  -', a)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--hoja', help='arma una hoja de control en esta ruta (.jpg)')
    ap.add_argument('--solo-datos', action='store_true',
                    help='actualiza m2 por caja, espesor, unidad y complementos sin tocar las texturas')
    args = ap.parse_args()

    todos = catalogo()
    if args.solo_datos:
        actualizar_datos(todos)
        return

    sel = json.load(open(os.path.join(AQUI, 'seleccion.json'), encoding='utf-8'))
    productos, avisos, excluidos = [], [], 0
    extras = complementos(todos, avisos)
    for p in sorted(revestimientos(todos), key=lambda p: p['nombre']):
        if str(p['sku']) in sel['excluir']:
            excluidos += 1
            continue
        r = procesar(p, sel, avisos)
        if r:
            productos.append(r)

    os.makedirs(os.path.dirname(SALIDA_JSON), exist_ok=True)
    with open(SALIDA_JSON, 'w', encoding='utf-8') as f:
        json.dump({'version': 1, 'productos': productos, 'complementos': extras}, f, ensure_ascii=False, indent=1)
    # Las texturas de productos que ya no van (excluidos, sin foto útil) no se suben al sitio.
    vigentes = {f"{p['sku']}.webp" for p in productos}
    for carpeta in (SALIDA_TEX, SALIDA_MINI):
        for nombre in os.listdir(carpeta):
            if nombre.endswith('.webp') and nombre[:-5].isdigit() and nombre not in vigentes:
                os.remove(os.path.join(carpeta, nombre))
                print('  borrada textura vieja:', os.path.relpath(os.path.join(carpeta, nombre), RAIZ))
    print(f'{len(productos)} texturas; {excluidos} excluidos a mano; {len(avisos)} avisos')
    for a in avisos:
        print('  -', a)
    if args.hoja:
        hoja_de_control(productos, args.hoja)
        print('hoja de control:', args.hoja)


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    main()
