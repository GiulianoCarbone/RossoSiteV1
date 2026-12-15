# Visualizador de pisos y revestimientos

La página es `visualizador.html` y el motor está en `js/visualizador/motor.js` (WebGL2). Dibuja el producto
sobre fotos de ambientes ya preparadas, así que es instantáneo y no cuesta nada por uso. El servicio
"con tu foto" en 48 hs sigue siendo `visualizador-ia.html`; las dos páginas se linkean entre sí.

Todo lo que usa la página está en `assets/visualizador/` y se genera con los dos scripts de esta carpeta.
Hay que correrlos desde la raíz del repo, con Python, numpy, Pillow y OpenCV (5.x).

## Productos: `texturas.py`

```bash
python -I tools/visualizador/texturas.py [--hoja control.jpg]
```

- Lee el snapshot público del catálogo y toma de "Pisos y Revestimientos" la foto de cada producto.
- Recorta el fondo blanco y controla que la proporción coincida con la medida del nombre ("Alicura 36x36").
- Empareja la luz despareja de la foto (si no, al repetir la placa se arman franjas).
- Guarda `texturas/<sku>.webp` (hasta 1024 px), `texturas/mini/<sku>.webp` (200 px, para la grilla) y
  `productos.json`.
- Con `--hoja` arma una hoja de control con cada placa repetida 2×2 con junta. Sirve para ver recortes
  malos y costuras.

Los originales bajados quedan en `_cache/` (no se versiona).

**Cuando se agregan productos al catálogo** hay que volver a correrlo y revisar la hoja. Los casos raros se
resuelven en `seleccion.json`; la clave `_ayuda` explica cada opción:

- `excluir`: productos sin una foto útil (varias placas, ambientación, reflejos), con el motivo anotado.
- `imagen`: qué foto del producto usar, si no es la primera.
- `recorte`: recorte a mano, en fracciones de la foto, cuando el automático falla (placas blancas sobre
  fondo blanco).
- `ajustes`: lo que no se deduce del nombre, como medida, superficies (piso/pared), junta, pastina,
  patrón, variación entre placas, `completar` y `corregirLuz`.

### Datos de la lista de materiales

`texturas.py` también guarda, por producto, lo que usa la lista de materiales del visualizador:

- `m2Caja`: los m² por caja, sacados de la descripción con los mismos patrones que la calculadora de
  `producto.html` ("caja de 1,65 m²", "rinde 2,27 m²"), o de "2 piezas por caja" con la medida.
  Sin ese dato, la lista da los m² y aclara que las cajas las confirma el vendedor.
- `unidadVenta` (`m2`, `caja` o `unidad`), `espesorMm` (para la pastina) y `m2Unidad` (la medida real de
  lo que se vende por unidad, como las placas UV de 1,22 × 2,44 m).
- `complementos`: los pegamentos Weber (estándar, flex y piso sobre piso) y la Pastina Prestige, buscados
  por nombre en el catálogo para linkearlos con su SKU. Si alguno cambia de nombre, el script avisa y la
  lista lo nombra sin link.

Para refrescar solo esos datos (por ejemplo, después de corregir descripciones en el panel), sin rehacer
las texturas:

```bash
python -I tools/visualizador/texturas.py --solo-datos
```

### Pastina: la misma fórmula en tres páginas

La pastina se calcula igual en `visualizador.html`, `calculadora.html` y la calculadora de `producto.html`:
kg por m² = (A + B) / (A × B) × espesor × junta × 1,6, con los lados A y B, el espesor y la junta en mm, más un
15% por pérdidas, sobre la superficie real (sin el 10% de cortes). Si cambia, hay que cambiarla en las tres.

`producto.html` además repite las reglas de este script para la junta y el espesor por defecto (`FORMATOS_PARED`,
`PALABRAS_PARED`, rectificado 1,5 mm, porcelanato o pared 2 mm, el resto 3 mm; espesor de la descripción, o 9 mm
en porcelanatos y 8 mm en el resto). Si cambian acá, actualizalas allá. Las placas UV y los paneles WPC no llevan
pastina ni pegamento de 25 kg: la ficha muestra "Adhesivo de montaje". Como se venden por unidad, la ficha
calcula placas con la medida de cada una (de la descripción o del nombre), igual que `m2Unidad` acá. `calculadora.html` no conoce el producto: pide la medida de la placa y la junta, y supone 8 mm de espesor.

## Ambientes: `ambientes.py`

```bash
python -I tools/visualizador/ambientes.py --modelo RUTA/segformer.onnx [--solo cocina] [--control DIR]
```

El modelo es `Xenova/segformer-b2-finetuned-ade-512-512` (`onnx/model.onnx`) de Hugging Face, unos 110 MB.
No se versiona.

Para cada ambiente de `ambientes-fuente.json`, con la foto en `fuentes/`:

- Segmenta piso y paredes y les afina los bordes con la foto.
- Arma el mapa de luz de cada superficie (sombras, sol y reflejos, sin las juntas viejas).
- Calcula la perspectiva de cada plano a partir de la cámara.

Salida en `assets/visualizador/ambientes/<id>/`:

- `foto.webp`
- `mini.webp`
- `mapa.png`: R piso, G pared del fondo, B paredes de los costados.
- `luz.webp`

Además actualiza `ambientes.json`. Con `--control` deja, para cada ambiente, la foto con las máscaras y
una grilla de 60 cm encima, y el mapa de luz. **Siempre hay que mirar la grilla**: si las líneas no siguen
las juntas de la foto, la cámara está mal medida.

### Agregar un ambiente

1. **Generar la foto** (Magnific, Seedream 5.5 en 2k, unos 40 créditos):
   - Vista frontal, cámara derecha y nivelada.
   - Paredes lisas y claras, piso de placas lisas con juntas visibles.
   - Pocos muebles y nada pegado a la pared que se va a revestir.
   - Guardarla en `fuentes/`.
2. **Medir la cámara**, en px de la foto original:
   - `cx`, `yh`: el punto de fuga de las juntas que van hacia el fondo (`yh` es el horizonte).
   - `f`: el foco. Sale del espaciado de las juntas horizontales del piso, sabiendo que las placas son
     cuadradas.
   - `h`: la altura de la cámara en cm. Se mide con un objeto de alto conocido: mesada 90, mesa 76,
     asiento del inodoro 42, mochila 80.
   - `rincones`: la x donde la pared del fondo se encuentra con cada costado.

   Si la habitación está vista en diagonal (las juntas del piso no son horizontales, como en el
   living), la cámara tiene además `giro` (grados) y `origen` (dónde arranca la grilla). Eso no se mide a
   mano: se calibra con las juntas de la foto. Hace falta un primer `ambientes.py --solo <id>` para tener
   el mapa del piso:

   ```bash
   python -I tools/visualizador/calibrar.py living --altura 85 --control DIR
   ```

   El script imprime la `camara` para pegar en `ambientes-fuente.json`. Después hay que correr
   `ambientes.py` de nuevo. En la imagen de control, cada celda de la grilla roja tiene que coincidir
   con una placa de la foto. Si la grilla queda más densa, hay que pasarle `--altura` con la altura
   aproximada de la cámara: el living ganaba con una grilla más fina sin ese dato.
3. **Ajustar lo que la segmentación no resuelve**:
   - `objetos`: cajas alrededor de lo que está apoyado contra la pared (botellas, parrilla). Se recorta su
     silueta con GrabCut. Para un mueble de color parado sobre el piso (la mesa y los bancos de madera
     de la galería) va `{"caja": [x0, y0, x1, y1], "color": true}`: GrabCut solo toma como mueble el
     piso en sombra que se ve entre las patas, y así se separa por color (madera saturada contra piso
     gris y pared blanca).
   - `excluir`: polígonos que no se cubren nunca. Se miden sobre el borde real, sin margen: el piso llega
     entero hasta el polígono. También sirven para una pieza que se confunde con el piso por color
     (el travesaño del banco de la galería).
   - `forzar` / `forzarPiso`: zonas que son pared o piso aunque la segmentación diga otra cosa.
   - `marcas`: dónde van las marcas "Piso" y "Pared" que se tocan sobre la foto, en fracciones `[x, y]`
     (ej. `{"pared": [0.4, 0.415]}` en la cocina). Si no se indica, se calcula sola: un rincón de cada
     superficie, lejos del centro y de los botones de abajo a la derecha. Para recalcularlas sin volver
     a segmentar: `python -I tools/visualizador/ambientes.py --marcas`.
   - `soloPared`: limita la pared del fondo a una franja, como la de entre mesada y alacenas.
   - `zocaloCm`: la altura del zócalo, para que no oscurezca la placa.
4. Correr con `--solo <id> --control DIR` y revisar la grilla y las máscaras.

## Probar en la computadora

WebGL no acepta imágenes abiertas como `file://`, así que hay que levantar un servidor:

```bash
python -I -m http.server 8765 --bind 127.0.0.1
```

Después abrir `http://127.0.0.1:8765/visualizador.html`. El link guarda el estado; por ejemplo
`?ambiente=cocina&piso=38061&pared=37241` o `?producto=SKU`. Desde la ficha de un producto se puede
linkear con `visualizador.html?producto=SKU`.

## Antes de subir cambios

El navegador guarda los archivos del visualizador. Para que nadie mezcle versiones:

- Si cambia `js/visualizador/motor.js`, hay que subir el `?v=` del `import` en `visualizador.html`.
- Si se regeneran los datos (`texturas.py` o `ambientes.py`), hay que subir `DATOS_V` en
  `visualizador.html` y el `?v=` de los dos `preload` del `<head>`. El botón "Verlo en un ambiente" de
  `producto.html` lee la misma `productos.json`: subí también su `?v=` para que tome los productos nuevos.
