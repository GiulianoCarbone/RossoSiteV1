/* Motor del visualizador de pisos y revestimientos (WebGL2).
 *
 * Dibuja un producto sobre la foto de un ambiente ya preparado (tools/visualizador/ambientes.py):
 *   - mapa.png dice qué píxel es piso (R), pared del fondo (G) o pared de un costado (B);
 *   - luz.webp es la luz de cada superficie relativa a su valor típico (sombras, sol, reflejos);
 *   - cada plano trae la matriz que lleva un píxel de la foto a centímetros sobre ese plano.
 * Con eso, en cada píxel se calcula qué placa cae ahí y en qué punto de la placa, se lee la
 * textura del producto y se multiplica por la luz. Todo en luz lineal; la salida va a sRGB.
 *
 * Uso:
 *   const motor = new Motor(canvas);
 *   await motor.cargarAmbiente(ambiente);               // de ambientes.json
 *   await motor.ponerProducto('piso', producto);        // de productos.json (null = original)
 *   motor.ajustar('piso', { pastina: 'gris', juntaMm: 2, girar: true, trabado: 0.5 });
 *   motor.comparar(0.5);                                // a la derecha de la mitad, la foto original
 *   motor.zoom(2.5);                                    // el lienzo se muestra ampliado: más resolución
 *   const lienzo = motor.capturar();                    // canvas 2D a tamaño completo
 */

const VERTICES = `#version 300 es
in vec2 aPos;
uniform vec2 uFotoPx;
out vec2 vPx;
void main() {
  vPx = aPos * uFotoPx;
  gl_Position = vec4(aPos.x * 2.0 - 1.0, 1.0 - aPos.y * 2.0, 0.0, 1.0);
}`;

const FRAGMENTOS = `#version 300 es
precision highp float;
precision highp int;
in vec2 vPx;
out vec4 salida;

uniform sampler2D uFoto;
uniform sampler2D uMapa;
uniform sampler2D uLuz;
uniform sampler2D uTex0;          // producto del piso
uniform sampler2D uTex1;          // producto de las paredes
uniform vec2 uFotoPx;
uniform float uXCentro;           // a la izquierda, la pared del costado es la izquierda
uniform float uCorte;             // 0..1: a la derecha se ve la foto original (comparar)
uniform mat3 uM0, uM1, uM2, uM3;  // píxel -> cm: piso, fondo, izquierda, derecha
uniform vec4 uTiene;              // qué planos existen
uniform vec4 uExpo;               // exposición de cada plano
uniform vec2 uActivo;             // x: piso con producto, y: paredes con producto

uniform vec2 uTam[2];             // cm de la placa (ancho, alto de la textura)
uniform float uJunta[2];          // cm
uniform vec3 uPastina[2];         // color lineal
uniform float uTraba[2];          // corrimiento de cada fila (0, 1/3, 1/2)
uniform int uVariacion[2];        // 0 ninguna, 1 girar de a 90, 2 girar 180
uniform int uGirar[2];            // colocación girada 90
uniform int uVoltearV[2];         // en las paredes la textura va con su arriba hacia arriba

float azar(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}

// Integral de un pulso periódico (1 en [a, a+L) de cada período P): el promedio de la placa
// sobre el ancho del píxel, así las juntas finas o lejanas no hacen serrucho ni moiré.
float integral(float x, float P, float a, float L) {
  float y = x - a;
  float k = floor(y / P);
  return k * L + clamp(y - k * P, 0.0, L);
}
float cubre(float x, float w, float P, float a, float L) {
  w = max(w, 1e-4);
  return (integral(x + 0.5 * w, P, a, L) - integral(x - 0.5 * w, P, a, L)) / w;
}

vec2 cuartos(vec2 v, int r) {
  if (r == 1) return vec2(-v.y, v.x);
  if (r == 2) return -v;
  if (r == 3) return vec2(v.y, -v.x);
  return v;
}

vec3 placa(sampler2D tex, int k, vec2 uv, vec2 dx, vec2 dy) {
  if (uGirar[k] == 1) {
    uv = vec2(uv.y, -uv.x); dx = vec2(dx.y, -dx.x); dy = vec2(dy.y, -dy.x);
  }
  vec2 T = uTam[k];
  float j = uJunta[k];
  vec2 P = T + j;
  float fila = floor(uv.y / P.y);
  float u = uv.x + fila * uTraba[k] * P.x;
  float col = floor(u / P.x);
  vec2 l = vec2(u - col * P.x, uv.y - fila * P.y);
  vec2 w = vec2(abs(dx.x) + abs(dy.x), abs(dx.y) + abs(dy.y));
  float c = cubre(u, w.x, P.x, 0.5 * j, T.x) * cubre(uv.y, w.y, P.y, 0.5 * j, T.y);

  vec2 st = (l - 0.5 * j) / T;
  vec2 gx = dx / T, gy = dy / T;
  if (uVoltearV[k] == 1) { st.y = 1.0 - st.y; gx.y = -gx.y; gy.y = -gy.y; }
  float h = azar(vec2(col, fila) + float(k) * 17.0);
  int r = 0;
  if (uVariacion[k] == 1) r = int(floor(h * 4.0));
  else if (uVariacion[k] == 2) r = h < 0.5 ? 0 : 2;
  st = clamp(cuartos(st - 0.5, r) + 0.5, 0.0, 1.0);
  gx = cuartos(gx, r); gy = cuartos(gy, r);

  vec3 t = textureGrad(tex, st, gx, gy).rgb;
  t *= 1.0 + (azar(vec2(fila, col) + 91.7) - 0.5) * 0.05;   // ninguna placa sale igual a otra
  return mix(uPastina[k] * 0.8, t, c);
}

vec2 proyectar(mat3 M, vec2 p) {
  vec3 q = M * vec3(p, 1.0);
  return q.xy / q.z;
}

vec3 aSRGB(vec3 c) {
  c = clamp(c, 0.0, 1.0);
  return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}

void main() {
  vec2 t = vPx / uFotoPx;
  vec3 col = texture(uFoto, t).rgb;
  vec4 mapa = texture(uMapa, t);
  float v = texture(uLuz, t).r;
  float luz = v / max(1.0 - v, 0.004);

  // Las derivadas, fuera de los if: en las juntas el valor salta pero la derivada no.
  vec2 uv0 = proyectar(uM0, vPx), uv1 = proyectar(uM1, vPx);
  vec2 uv2 = proyectar(uM2, vPx), uv3 = proyectar(uM3, vPx);
  vec2 dx0 = dFdx(uv0), dy0 = dFdy(uv0), dx1 = dFdx(uv1), dy1 = dFdy(uv1);
  vec2 dx2 = dFdx(uv2), dy2 = dFdy(uv2), dx3 = dFdx(uv3), dy3 = dFdy(uv3);

  if (t.x <= uCorte) {
    if (uActivo.x > 0.5 && mapa.r > 0.0)
      col = mix(col, placa(uTex0, 0, uv0, dx0, dy0) * uExpo.x * luz, mapa.r);
    if (uActivo.y > 0.5) {
      if (uTiene.y > 0.5 && mapa.g > 0.0)
        col = mix(col, placa(uTex1, 1, uv1, dx1, dy1) * uExpo.y * luz, mapa.g);
      if (mapa.b > 0.0) {
        if (vPx.x < uXCentro) {
          if (uTiene.z > 0.5) col = mix(col, placa(uTex1, 1, uv2, dx2, dy2) * uExpo.z * luz, mapa.b);
        } else if (uTiene.w > 0.5) {
          col = mix(col, placa(uTex1, 1, uv3, dx3, dy3) * uExpo.w * luz, mapa.b);
        }
      }
    }
  }
  salida = vec4(aSRGB(col), 1.0);
}`;

// Pastinas (sRGB) que se ofrecen; el nombre coincide con productos.json.
export const PASTINAS = {
  'blanca': { nombre: 'Blanca', hex: '#f1efea' },
  'marfil': { nombre: 'Marfil', hex: '#e6dccb' },
  'beige': { nombre: 'Beige', hex: '#d3c2a5' },
  'gris-claro': { nombre: 'Gris claro', hex: '#c4c2bd' },
  'gris': { nombre: 'Gris', hex: '#95938e' },
  'gris-oscuro': { nombre: 'Gris oscuro', hex: '#5c5b58' },
  'marron': { nombre: 'Marrón', hex: '#75593f' },
  'negra': { nombre: 'Negra', hex: '#2a2a2a' },
};

// Reflectancia que se supone para la superficie original de las fotos: lo que mide la foto
// sobre esto es la luz que recibe. Las paredes generadas son blancas; los pisos, claros.
const ALBEDO = { piso: 0.5, pared: 0.78 };
const PLANOS = ['piso', 'fondo', 'izquierda', 'derecha'];
const MAX_TEXTURAS = 14;
const ANCHO_MAX = 1600;
const ANCHO_MAX_ZOOM = 2400;   // con zoom se dibuja más grande que la foto: las placas y juntas salen nítidas

function aLineal(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((c) => {
    const x = c / 255;
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  });
}

function cargarImagen(url) {
  return new Promise((resolver, rechazar) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => resolver(img);
    img.onerror = () => rechazar(new Error(`No se pudo cargar ${url}`));
    img.src = url;
  });
}

// Fila a fila (JSON) -> columna a columna (GLSL).
function aColumnas(m) {
  return new Float32Array([m[0][0], m[1][0], m[2][0], m[0][1], m[1][1], m[2][1], m[0][2], m[1][2], m[2][2]]);
}
const IDENTIDAD = aColumnas([[1, 0, 0], [0, 1, 0], [0, 0, 1]]);

export function opcionesIniciales(producto, superficie) {
  const [w, h] = producto.tamanoCm;
  const largo = Math.max(w, h) / Math.min(w, h);
  const traba = { 'trabado-1/3': 1 / 3, 'trabado-1/2': 0.5 }[producto.patron] || 0;
  return {
    pastina: PASTINAS[producto.pastina] ? producto.pastina : 'gris-claro',
    juntaMm: producto.juntaMm || 2,
    // En el piso las tablas largas van hacia el fondo; en la pared, acostadas.
    girar: superficie === 'piso' ? (largo >= 2.5 && w > h) : (largo >= 2.5 && h > w),
    trabado: traba,
  };
}

export class Motor {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', {
      alpha: false, antialias: false, depth: false, stencil: false,
      premultipliedAlpha: false, preserveDrawingBuffer: false,
    });
    if (!gl) throw new Error('sin-webgl2');
    this.gl = gl;
    this.texturas = new Map();          // url -> { tex, uso, lista }
    this.ambiente = null;
    this.tex = { foto: null, mapa: null, luz: null };
    this.sup = { piso: null, pared: null };      // lo que se está dibujando
    this.pedidos = { piso: null, pared: null };  // lo último que se pidió (para restaurar)
    this.corte = 1;
    this.escala = 1;                    // zoom con que se muestra el lienzo (lo maneja la página)
    this.pendiente = 0;
    this.turnos = {};
    this._preparar();
    // El navegador puede tirar el contexto (celular con poca memoria, pestaña dormida):
    // al volver, se arma todo de nuevo con lo que estaba elegido.
    canvas.addEventListener('webglcontextlost', (ev) => {
      ev.preventDefault();
      cancelAnimationFrame(this.pendiente);
      this.pendiente = 0;
    });
    canvas.addEventListener('webglcontextrestored', () => {
      this._restaurar().catch((e) => console.error(e));
    });
  }

  _preparar() {
    const gl = this.gl;
    this.aniso = gl.getExtension('EXT_texture_filter_anisotropic');
    const compilar = (tipo, src) => {
      const s = gl.createShader(tipo);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const p = gl.createProgram();
    gl.attachShader(p, compilar(gl.VERTEX_SHADER, VERTICES));
    gl.attachShader(p, compilar(gl.FRAGMENT_SHADER, FRAGMENTOS));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    this.prog = p;
    this.u = {};
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) {
      const nombre = gl.getActiveUniform(p, i).name.replace(/\[0\]$/, '');
      this.u[nombre] = gl.getUniformLocation(p, nombre);
    }
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    const b = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, b);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(p, 'aPos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    this.blanco = this._crearTextura(null, { srgb: false });
  }

  _crearTextura(img, { srgb, aniso = false }) {
    const gl = this.gl;
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    if (img) {
      gl.texImage2D(gl.TEXTURE_2D, 0, srgb ? gl.SRGB8_ALPHA8 : gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, img);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    }
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (aniso && this.aniso) {
      const max = gl.getParameter(this.aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT);
      gl.texParameterf(gl.TEXTURE_2D, this.aniso.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, max));
    }
    return t;
  }

  async cargarAmbiente(amb) {
    const turno = (this.turnos.ambiente = (this.turnos.ambiente || 0) + 1);
    const [foto, mapa, luz] = await Promise.all([amb.foto, amb.mapa, amb.luz].map(cargarImagen));
    if (turno !== this.turnos.ambiente) return false;
    const gl = this.gl;
    for (const k of ['foto', 'mapa', 'luz']) if (this.tex[k]) gl.deleteTexture(this.tex[k]);
    this.tex.foto = this._crearTextura(foto, { srgb: true });
    this.tex.mapa = this._crearTextura(mapa, { srgb: false });
    this.tex.luz = this._crearTextura(luz, { srgb: false });
    this.ambiente = amb;
    this.planos = {};
    for (const p of amb.planos) this.planos[p.id] = p;
    this.redimensionar();
    return true;
  }

  // Una entrada por url. Mientras la imagen carga se guarda la promesa, así dos pedidos
  // seguidos del mismo producto comparten la misma textura en vez de subirla dos veces.
  _textura(url) {
    let e = this.texturas.get(url);
    if (!e) {
      e = { tex: null, uso: 0, lista: null };
      const cache = this.texturas;
      e.lista = cargarImagen(url).then(
        (img) => {
          if (this.texturas !== cache) return null;   // el contexto se perdió mientras cargaba
          e.tex = this._crearTextura(img, { srgb: true, aniso: true });
          return e.tex;
        },
        (err) => {
          if (cache.get(url) === e) cache.delete(url);  // que se pueda reintentar
          throw err;
        },
      );
      cache.set(url, e);
    }
    e.uso = performance.now();
    return e.lista;
  }

  // Se llama después de asignar la superficie, así la textura recién puesta cuenta como en uso.
  // Nunca borra una que está en pantalla ni una que todavía está cargando.
  _podar() {
    if (this.texturas.size <= MAX_TEXTURAS) return;
    const enUso = new Set(Object.values(this.sup).filter(Boolean).map((s) => s.tex));
    const viejas = [...this.texturas.entries()]
      .filter(([, e]) => e.tex && !enUso.has(e.tex))
      .sort((a, b) => a[1].uso - b[1].uso);
    while (this.texturas.size > MAX_TEXTURAS && viejas.length) {
      const [url, e] = viejas.shift();
      this.gl.deleteTexture(e.tex);
      this.texturas.delete(url);
    }
  }

  async _restaurar() {
    const amb = this.ambiente;
    const pedidos = { ...this.pedidos };
    this.texturas = new Map();          // todo lo del contexto anterior ya no existe
    this.tex = { foto: null, mapa: null, luz: null };
    this.sup = { piso: null, pared: null };
    this.ambiente = null;
    this._preparar();
    if (amb && !(await this.cargarAmbiente(amb))) return;
    // Lo último que se pidió en cada superficie (aunque su textura no hubiera llegado).
    await Promise.all(['piso', 'pared'].map((k) =>
      pedidos[k] ? this.ponerProducto(k, pedidos[k].producto, pedidos[k].opciones) : null));
  }

  /** superficie: 'piso' | 'pared'. producto null deja la superficie original. */
  async ponerProducto(superficie, producto, opciones) {
    // Si llegan dos pedidos seguidos, gana el último aunque su textura tarde más.
    const turno = (this.turnos[superficie] = (this.turnos[superficie] || 0) + 1);
    this.pedidos[superficie] = producto ? { producto, opciones: { ...(opciones || {}) } } : null;
    if (!producto) {
      this.sup[superficie] = null;
      this.dibujar();
      return;
    }
    const tex = await this._textura(producto.textura);
    if (turno !== this.turnos[superficie]) return;
    this.sup[superficie] = { producto, tex, ...opcionesIniciales(producto, superficie), ...(opciones || {}) };
    this._podar();
    this.dibujar();
  }

  ajustar(superficie, cambios) {
    if (this.pedidos[superficie]) Object.assign(this.pedidos[superficie].opciones, cambios);
    if (!this.sup[superficie]) return;
    Object.assign(this.sup[superficie], cambios);
    this.dibujar();
  }

  comparar(x) {
    this.corte = Math.max(0, Math.min(1, x));
    this.dibujar();
  }

  /** La página amplía el lienzo con CSS: se dibuja con más píxeles para que no se vea borroso. */
  zoom(escala) {
    this.escala = Math.max(1, escala || 1);
    this.redimensionar();
  }

  redimensionar() {
    if (!this.ambiente) return;
    const [W, H] = this.ambiente.px;
    const css = this.canvas.clientWidth || W;
    const tope = this.escala > 1 ? Math.min(ANCHO_MAX_ZOOM, W * 1.5) : Math.min(ANCHO_MAX, W);
    const ancho = Math.round(Math.min(tope, css * (window.devicePixelRatio || 1) * this.escala));
    const alto = Math.round(ancho * H / W);
    if (this.canvas.width !== ancho || this.canvas.height !== alto) {
      this.canvas.width = ancho;
      this.canvas.height = alto;
    }
    this.dibujar();
  }

  dibujar() {
    if (this.pendiente) return;
    this.pendiente = requestAnimationFrame(() => {
      this.pendiente = 0;
      this._dibujar();
    });
  }

  _dibujar() {
    const gl = this.gl;
    const amb = this.ambiente;
    if (!amb || gl.isContextLost()) return;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.useProgram(this.prog);
    gl.bindVertexArray(this.vao);
    const u = this.u;

    // Una superficie sin textura (contexto perdido a mitad de carga) se ve como la original.
    const activa = (k) => Boolean(this.sup[k] && this.sup[k].tex);
    const unidades = [
      ['uFoto', this.tex.foto], ['uMapa', this.tex.mapa], ['uLuz', this.tex.luz],
      ['uTex0', activa('piso') ? this.sup.piso.tex : this.blanco],
      ['uTex1', activa('pared') ? this.sup.pared.tex : this.blanco],
    ];
    unidades.forEach(([nombre, tex], i) => {
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(u[nombre], i);
    });

    gl.uniform2f(u.uFotoPx, amb.px[0], amb.px[1]);
    gl.uniform1f(u.uXCentro, amb.xCentro);
    gl.uniform1f(u.uCorte, this.corte);
    const tiene = [], expo = [];
    PLANOS.forEach((id, i) => {
      const p = this.planos[id];
      gl.uniformMatrix3fv(u[`uM${i}`], false, p ? aColumnas(p.matriz) : IDENTIDAD);
      tiene.push(p ? 1 : 0);
      const albedo = id === 'piso' ? ALBEDO.piso : ALBEDO.pared;
      expo.push(p && p.luzMedia ? p.luzMedia / albedo : 1);
    });
    gl.uniform4fv(u.uTiene, tiene);
    gl.uniform4fv(u.uExpo, expo);
    gl.uniform2f(u.uActivo, activa('piso') ? 1 : 0, activa('pared') ? 1 : 0);

    const tam = [], junta = [], pastina = [], traba = [], variacion = [], girar = [];
    for (const k of ['piso', 'pared']) {
      const s = this.sup[k];
      if (!s) {
        tam.push(60, 60); junta.push(0.2); pastina.push(0.5, 0.5, 0.5); traba.push(0); variacion.push(0); girar.push(0);
        continue;
      }
      const v = s.producto.variacion;
      tam.push(...s.producto.tamanoCm);
      junta.push(s.juntaMm / 10);
      pastina.push(...aLineal((PASTINAS[s.pastina] || PASTINAS['gris-claro']).hex));
      traba.push(s.trabado || 0);
      variacion.push(v === 'rotar-90' ? 1 : v === 'rotar-180' ? 2 : 0);
      girar.push(s.girar ? 1 : 0);
    }
    gl.uniform2fv(u.uTam, tam);
    gl.uniform1fv(u.uJunta, junta);
    gl.uniform3fv(u.uPastina, pastina);
    gl.uniform1fv(u.uTraba, traba);
    gl.uniform1iv(u.uVariacion, variacion);
    gl.uniform1iv(u.uGirar, girar);
    gl.uniform1iv(u.uVoltearV, [0, 1]);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  /** Copia a tamaño completo (sin la comparación), para descargar o compartir. */
  capturar() {
    const [W, H] = this.ambiente.px;
    const { width, height } = this.canvas;
    const corte = this.corte;
    this.canvas.width = W;
    this.canvas.height = H;
    this.corte = 1;
    this._dibujar();
    const copia = document.createElement('canvas');
    copia.width = W;
    copia.height = H;
    copia.getContext('2d').drawImage(this.canvas, 0, 0);
    this.canvas.width = width;
    this.canvas.height = height;
    this.corte = corte;
    this._dibujar();
    return copia;
  }
}
