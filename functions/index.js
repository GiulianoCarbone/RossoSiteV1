/**
 * Cloud Function: sugerir
 * ─────────────────────────────────────────────────────────────────────────
 * Sugiere NOMBRE y DESCRIPCIÓN para un producto del catálogo Rosso:
 *   1. Busca el producto en la web por nombre + marca (Tavily).
 *   2. DeepSeek verifica el match y redacta la descripción usando SOLO datos
 *      hallados (no inventa, no menciona garantía).
 *   3. Si no hay match confiable → genera sin web (prompt seguro).
 *
 * Seguridad:
 *   • Las API keys viven como SECRETS de Firebase (no en el código ni el repo).
 *   • Solo responde al admin autenticado (se verifica el ID token de Firebase).
 * ─────────────────────────────────────────────────────────────────────────
 */
const { onRequest } = require('firebase-functions/v2/https');
const { defineSecret } = require('firebase-functions/params');
const admin = require('firebase-admin');

admin.initializeApp();

const DEEPSEEK_API_KEY = defineSecret('DEEPSEEK_API_KEY');
const TAVILY_API_KEY = defineSecret('TAVILY_API_KEY');

const ADMIN_EMAILS = ['rossomateriales@gmail.com'];
const DEEPSEEK_URL = 'https://api.deepseek.com/chat/completions';
const MODEL = 'deepseek-chat';

// Base de conocimiento del bot interno: texto REAL del manual de productos
// (rubros, tipos, usos y "argumento clave" de cada uno) + 2 productos nuevos.
const MANUAL = require('./manual-conocimiento');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ── Tavily (con reintento ante 429) ───────────────────────────────────── */
async function tavilySearch(query, key, intentos = 4) {
  for (let i = 1; i <= intentos; i++) {
    const r = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        api_key: key, query, search_depth: 'basic',
        max_results: 6, include_answer: true, include_raw_content: false,
      }),
    });
    if (r.status === 429) {
      if (i === intentos) throw new Error('Tavily 429 (rate limit)');
      await sleep(4000 * i);
      continue;
    }
    if (!r.ok) throw new Error(`Tavily ${r.status}: ${await r.text()}`);
    return r.json();
  }
}

/* ── Prompts ───────────────────────────────────────────────────────────── */
const EXTRACT_SYSTEM = `Sos un asistente que arma fichas de producto para Rosso Materiales (corralón de construcción y baño en Tucumán/Salta, Argentina) a partir de resultados de búsqueda web.
Te paso un PRODUCTO (nombre, categoría, marca) y RESULTADOS WEB (título, contenido, url).
Tareas:
1. Decidí si los resultados corresponden CLARAMENTE a ese producto (misma marca/modelo/medidas).
2. Si corresponden, escribí una descripción en español rioplatense neutro, 2 a 4 frases (180-400 caracteres), clara y vendedora SIN exagerar, usando SOLO datos que aparezcan en los resultados (material, medidas, usos, etc.). PROHIBIDO inventar datos que no estén en los resultados. NUNCA menciones garantía ni plazos de garantía, ni uses las palabras «garantía», «garantiza» o «garantizada», aunque aparezcan en los resultados.
3. Si el nombre del producto está desordenado o mal escrito, proponé un nombre limpio y correcto.
Devolvé EXCLUSIVAMENTE un JSON:
{"match":"alta|media|baja|no","descripcion":"...","nombre_sugerido":"...","fuente":"url principal usada"}
- match: alta=seguro, media=probable, baja=dudoso, no=no hay datos del producto.
- Si match es "baja" o "no", dejá "descripcion" en "" y "fuente" en "".`;

const GEN_SYSTEM = `Sos redactor de fichas de producto para Rosso Materiales (corralón de construcción y baño, Tucumán/Salta, Argentina).
Escribís en español rioplatense neutro, claro y vendedor sin exagerar.
REGLAS: 2-4 frases (180-400 caracteres). Enfocate en qué es, para qué/dónde se usa y a qué estilo/ambiente se adapta.
PROHIBIDO inventar material, forma, color, instalación, medidas, rendimientos o garantías que no estén en los datos o el nombre. Es mejor omitir un dato que inventarlo. NUNCA menciones garantía ni plazos de garantía, ni uses las palabras «garantía»/«garantiza»/«garantizada».
Si el nombre es ambiguo, describí de forma general por línea/marca/categoría. Texto plano, sin markdown ni comillas.`;

async function deepseekChat(messages, key, jsonMode = false, maxTokens = 450, temperature = 0.2) {
  const r = await fetch(DEEPSEEK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: MODEL, temperature, max_tokens: maxTokens,
      ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
      messages,
    }),
  });
  if (!r.ok) throw new Error(`DeepSeek ${r.status}: ${await r.text()}`);
  const d = await r.json();
  return d.choices?.[0]?.message?.content || '';
}

async function extraer(p, tavily, key) {
  const resultados = (tavily.results || []).slice(0, 6)
    .map((r, i) => `(${i + 1}) ${r.title}\n${(r.content || '').slice(0, 600)}\nURL: ${r.url}`).join('\n\n');
  const answer = tavily.answer ? `Resumen: ${tavily.answer}\n\n` : '';
  const userMsg = `PRODUCTO:\nNombre: ${p.nombre}\nCategoría: ${p.categoria}\nMarca: ${p.marca || '(sin marca)'}\n\n${answer}RESULTADOS WEB:\n${resultados || '(sin resultados)'}`;
  const txt = await deepseekChat(
    [{ role: 'system', content: EXTRACT_SYSTEM }, { role: 'user', content: userMsg }], key, true);
  return JSON.parse(txt || '{}');
}

async function generar(p, key) {
  const datos = [`Nombre: ${p.nombre}`, p.categoria && `Categoría: ${p.categoria}`, p.marca && `Marca: ${p.marca}`].filter(Boolean).join('\n');
  const txt = await deepseekChat(
    [{ role: 'system', content: GEN_SYSTEM }, { role: 'user', content: `Generá la descripción:\n${datos}\n\nDevolvé SOLO el texto.` }], key, false, 250);
  return txt.trim().replace(/^["']|["']$/g, '');
}

/* ── Endpoint ──────────────────────────────────────────────────────────── */
exports.sugerir = onRequest(
  { secrets: [DEEPSEEK_API_KEY, TAVILY_API_KEY], cors: true, region: 'us-central1' },
  async (req, res) => {
    try {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Método no permitido' });

      // Verificar que sea el admin autenticado
      const authz = req.headers.authorization || '';
      const token = authz.startsWith('Bearer ') ? authz.slice(7) : '';
      if (!token) return res.status(401).json({ error: 'Falta autenticación' });
      let decoded;
      try { decoded = await admin.auth().verifyIdToken(token); }
      catch (e) { return res.status(401).json({ error: 'Token inválido' }); }
      if (!ADMIN_EMAILS.includes(decoded.email)) return res.status(403).json({ error: 'Solo el admin puede usar esta función' });

      const { nombre, categoria, marca } = req.body || {};
      if (!nombre || !String(nombre).trim()) return res.status(400).json({ error: 'Falta el nombre del producto' });

      const p = { nombre: String(nombre).trim(), categoria: categoria || '', marca: marca || '' };
      const dkey = DEEPSEEK_API_KEY.value();
      const tkey = TAVILY_API_KEY.value();

      const tavily = await tavilySearch(`${p.nombre} ${p.marca} características medidas`.trim(), tkey);
      const ext = await extraer(p, tavily, dkey);

      if ((ext.match === 'alta' || ext.match === 'media') && ext.descripcion) {
        return res.json({
          ok: true, origen: 'web', match: ext.match,
          descripcion: ext.descripcion,
          nombre_sugerido: ext.nombre_sugerido && ext.nombre_sugerido !== p.nombre ? ext.nombre_sugerido : '',
          fuente: ext.fuente || (tavily.results?.[0]?.url || ''),
        });
      }
      const desc = await generar(p, dkey);
      return res.json({ ok: true, origen: 'generado', match: ext.match || 'no', descripcion: desc, nombre_sugerido: '', fuente: '' });
    } catch (e) {
      console.error('sugerir error:', e);
      return res.status(500).json({ error: 'Error interno: ' + (e.message || String(e)) });
    }
  }
);

/* ═════════════════════════════════════════════════════════════════════════
   CHATBOT DEL CATÁLOGO (`chat`)
   Recomienda SOLO productos reales del catálogo (por SKU; no inventa).
   Público → rate-limit por IP + techo global diario en Firestore (anti-abuso
   de costo). Solo usa DeepSeek (no Tavily).
   ═════════════════════════════════════════════════════════════════════════ */

// Cache del catálogo en memoria de la instancia (se refresca cada 10 min)
let catalogCache = { data: null, ts: 0 };
const CACHE_TTL_MS = 10 * 60 * 1000;

async function getCatalogo() {
  if (catalogCache.data && Date.now() - catalogCache.ts < CACHE_TTL_MS) return catalogCache.data;
  const snap = await admin.firestore().collection('catalogo').get();
  const data = snap.docs.map((d) => {
    const x = d.data();
    return {
      sku: x.sku || d.id,
      nombre: x.nombre || '',
      categoria: x.categoria || '',
      subcategoria: x.subcategoria || '',
      marca: x.marca || '',
      descripcion: x.descripcion || '',
      disponible: x.disponible !== false,
      imagen: Array.isArray(x.imagenes) && x.imagenes.length ? x.imagenes[0] : '',
    };
  }).filter((p) => p.disponible);
  catalogCache = { data, ts: Date.now() };
  return data;
}

const norm = (s) => (s || '').toLowerCase().normalize('NFD').replace(new RegExp('[\\u0300-\\u036f]', 'g'), '');

// Palabras de la charla que matchean media descripción del catálogo y sólo
// hacen ruido al puntuar ("para" aparece en casi todas).
const VACIAS = new Set([
  'para', 'pero', 'como', 'cuando', 'donde', 'esta', 'este', 'esto', 'estos', 'estas',
  'tiene', 'tienen', 'tengo', 'tenes', 'quiero', 'quiere', 'queres', 'cliente', 'puedo',
  'podes', 'ofrecer', 'opciones', 'opcion', 'pasame', 'dale', 'algo', 'mucho', 'mucha',
  'todo', 'toda', 'todos', 'todas', 'sobre', 'entre', 'hasta', 'desde', 'cada', 'otro',
  'otra', 'bien', 'tambien', 'porque', 'cual', 'cuales', 'necesito', 'necesita', 'busca',
  'buscando', 'hacer', 'poner', 'seria', 'serian', 'decime', 'contame', 'gracias', 'hola',
  'favor', 'mejor', 'mejores', 'recomendas', 'recomendar', 'concretas', 'concretos',
]);

/* Elige los productos que se le muestran al modelo.

   Ojo con el `history`: buscar sólo por el último mensaje funciona en el primer
   turno y falla en todos los demás, porque los seguimientos son cortos y no
   nombran el producto. Medido contra el catálogo real: "dale, pasame 3 opciones
   concretas" daba CERO candidatos, y "es para un baño" (charla sobre revestir
   una pared) devolvía bidets, lavatorios y depósitos —matchean "baño"—, así que
   el modelo contestaba con `skus: []` y el vendedor se quedaba sin fichas.
   Sumando los últimos turnos del usuario, esas dos consultas traen
   revestimientos de pared. */
function filtrarRelevantes(catalogo, mensaje, max = 25, history = []) {
  const previos = (history || [])
    .filter((h) => h && h.role === 'user')
    .slice(-2)
    .map((h) => String(h.content || ''));
  const consulta = [...previos, mensaje].join(' ');

  const palabras = [...new Set(norm(consulta).split(/[^a-z0-9]+/))]
    .filter((w) => w.length >= 4 && !VACIAS.has(w));
  if (!palabras.length) return catalogo.slice(0, max);
  const scored = catalogo.map((p) => {
    const texto = norm(`${p.nombre} ${p.categoria} ${p.subcategoria} ${p.marca} ${p.descripcion}`);
    let score = 0;
    for (const w of palabras) if (texto.includes(w)) score++;
    return { p, score };
  }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score);
  return scored.slice(0, max).map((x) => x.p);
}

const CHAT_SYSTEM = `Sos el asistente de ventas del catálogo online de Rosso Materiales (corralón de construcción y baño en Tucumán y Salta, Argentina). Hablás en español rioplatense, cordial y breve.
REGLAS:
- Recomendás ÚNICAMENTE productos de la lista PRODUCTOS que te paso. En el JSON los identificás por su "sku", pero en el TEXTO de "respuesta" NUNCA escribas el sku ni ningún código: nombrá los productos SOLO por su nombre (las fichas con imagen se muestran aparte). NUNCA inventes productos, SKUs, precios ni stock.
- Si ninguno encaja, decilo con amabilidad y ofrecé las CATEGORÍAS disponibles o pedí un dato más (ambiente, medida, uso). No inventes.
- Respuestas cortas (2-4 frases). Orientás al cliente hacia el producto adecuado.
- Para precio, stock, compra o envío, derivá amablemente a WhatsApp o a la sucursal (esos datos no los tenés vos).
- No hablás de garantía. No respondés temas ajenos al catálogo de materiales; si preguntan otra cosa, redirigí con amabilidad.
Devolvé EXCLUSIVAMENTE un JSON:
{"respuesta":"texto para el cliente","skus":["sku1","sku2"]}
- "skus": hasta 4, SOLO de la lista provista, ordenados por relevancia. Si no hay match, [].`;

function buildChatUser(mensaje, productos, categorias, history) {
  const lista = productos.map((p) =>
    `- sku ${p.sku} | ${p.nombre} (${p.categoria}${p.marca ? '/' + p.marca : ''}) — ${(p.descripcion || '').slice(0, 160)}`).join('\n');
  const hist = (history || []).slice(-4).map((h) =>
    `${h.role === 'user' ? 'Cliente' : 'Asistente'}: ${String(h.content || '').slice(0, 200)}`).join('\n');
  return `${hist ? 'CONVERSACIÓN PREVIA:\n' + hist + '\n\n' : ''}MENSAJE DEL CLIENTE:\n${mensaje}\n\nCATEGORÍAS DISPONIBLES: ${categorias.join(', ')}\n\nPRODUCTOS (elegí de acá por sku):\n${lista || '(ninguno relevante encontrado)'}`;
}

// Red de seguridad: borra cualquier sku/código que el modelo haya metido en el
// texto visible (las fichas con imagen ya muestran el producto; el sku es ruido).
function limpiarSkus(texto) {
  return String(texto || '')
    .replace(/\s*[([]\s*(?:sku|cod(?:igo)?|ref)[:\s.]*\d+\s*[)\]]/gi, '') // "(sku 123)" / "[cod: 123]"
    .replace(/\b(?:sku|cod(?:igo)?|ref)[:\s.#]*\d+\b/gi, '')              // "sku 123" suelto
    .replace(/\s+([,.;:!?])/g, '$1')                                      // espacio antes de puntuación
    .replace(/\s{2,}/g, ' ')                                              // espacios dobles
    .trim();
}

/* ── Lectura tolerante de la respuesta del modelo ─────────────────────────
   Devuelve { respuesta, skus } o null si no se pudo sacar nada usable.
   Contempla tres formas: JSON bien formado, JSON cortado por max_tokens
   (rescatamos el campo "respuesta" a mano en vez de mostrar la llave suelta)
   y prosa a secas. */
function leerRespuesta(txt) {
  const t = String(txt || '').trim();
  if (!t) return null;

  try {
    const o = JSON.parse(t);
    if (o && typeof o === 'object') {
      const r = limpiarSkus(o.respuesta);
      return r ? { respuesta: r, skus: Array.isArray(o.skus) ? o.skus : [] } : null;
    }
  } catch {
    // JSON cortado a la mitad: sacamos el texto de "respuesta" hasta donde llegó
    const m = t.match(/"respuesta"\s*:\s*"((?:[^"\\]|\\.)*)/);
    if (m) {
      try {
        const r = limpiarSkus(JSON.parse('"' + m[1].replace(/\\$/, '') + '"'));
        if (r) return { respuesta: r, skus: [] };
      } catch { /* ni eso: seguimos con el texto crudo */ }
    }
  }

  const r = limpiarSkus(t);
  return r ? { respuesta: r, skus: [] } : null;
}

/* ── Pedido al modelo con reintentos ──────────────────────────────────────
   DeepSeek en modo JSON se traba: para ciertas combinaciones de prompt
   devuelve contenido vacío (o sólo espacios, que `limpiarSkus` deja en ''), y
   con temperature 0.2 lo hace SIEMPRE para el mismo prompt. Medido contra la
   función en producción: un historial concreto del panel dio 6/6 respuestas
   vacías mientras otro dio 6/6 correctas, intercalados. No hay manera de saber
   de antemano qué prompt lo dispara, así que en vez de prevenirlo lo
   detectamos y reintentamos:
     1) otra vez en JSON con temperature alta, para salir del bucle;
     2) si sigue vacía, sin modo JSON — ahí el bug no aparece. Perdemos las
        fichas de producto de ese turno, pero el usuario recibe una respuesta
        de verdad en lugar de un "no te entendí".
   Los reintentos sólo corren cuando la respuesta vino vacía. */
async function pedirJson(messages, key, maxTokens) {
  const intentos = [
    { json: true, temp: 0.2, empujon: false },
    { json: true, temp: 0.9, empujon: true },
    { json: false, temp: 0.5, empujon: false },
  ];

  for (let i = 0; i < intentos.length; i++) {
    const { json, temp, empujon } = intentos[i];
    // Subir la temperatura sola no alcanza (medido: el mismo prompt vuelve a
    // salir vacío a 0.9). Sumamos un mensaje que cambia el final del prompt,
    // que es lo que saca al modelo del bucle sin perder el modo JSON —y con él
    // las fichas de producto, que en el tercer intento ya no vienen.
    const msgs = empujon
      // Sin ejemplo de valores: mostrar `"skus":[]` acá lo empujaba a copiarlo
      // y devolver la lista vacía, justo lo que deja al vendedor sin fichas.
      ? [...messages, { role: 'user', content: 'Respondé ahora en el formato JSON pedido, con los campos "respuesta" y "skus".' }]
      : messages;
    let txt;
    try {
      txt = await deepseekChat(msgs, key, json, maxTokens, temp);
    } catch (e) {
      console.error(`DeepSeek falló (intento ${i + 1}/${intentos.length}):`, e.message);
      continue;
    }
    const out = leerRespuesta(txt);
    if (out) {
      if (i > 0) console.warn(`Respuesta recuperada en el intento ${i + 1}/${intentos.length}.`);
      return out;
    }
    console.warn(`DeepSeek devolvió una respuesta vacía (intento ${i + 1}/${intentos.length}).`);
  }
  return null;
}

/* ── Vencimiento de los contadores de rate-limit ─────────────────────────
   `chatlimits` guarda un doc por IP. Sin esto crecía para siempre: cada
   visitante que escribía una vez dejaba un documento eterno.
   La ventana más larga que mira un contador es la diaria (24 h), así que a
   las 48 h sin actividad el doc ya no sirve para nada. La TTL policy de
   Firestore lo borra sola al llegar a `expiresAt` (igual que `session_logs`
   y `usage_daily`). Como el campo se reescribe en cada request, un doc
   activo se renueva y nunca se borra en caliente.                         */
const LIMITES_RETENCION_MS = 2 * 24 * 60 * 60 * 1000;   // 48 h
const vencimiento = (now) => new Date(now + LIMITES_RETENCION_MS);

// Rate-limit por IP en Firestore: 10/min y 120/día
async function checkRateLimit(ip) {
  const ipKey = String(ip).replace(/[^a-zA-Z0-9]/g, '_').slice(0, 60) || 'desconocido';
  const ref = admin.firestore().collection('chatlimits').doc(ipKey);
  const now = Date.now();
  return admin.firestore().runTransaction(async (tx) => {
    const doc = await tx.get(ref);
    const d = doc.exists ? doc.data() : {};
    let { minStart = 0, minCount = 0, dayStart = 0, dayCount = 0 } = d;
    if (now - minStart > 60000) { minStart = now; minCount = 0; }
    if (now - dayStart > 86400000) { dayStart = now; dayCount = 0; }
    minCount++; dayCount++;
    tx.set(ref, { minStart, minCount, dayStart, dayCount, expiresAt: vencimiento(now) }, { merge: true });
    if (minCount > 10) return { ok: false, msg: 'Estás enviando mensajes muy rápido. Esperá un momento, por favor.' };
    if (dayCount > 120) return { ok: false, msg: 'Llegaste al límite de mensajes por hoy. Si necesitás seguir, escribinos por WhatsApp.' };
    return { ok: true };
  });
}

// Techo global diario: tope de consultas/día en TODO el sitio (corta el gasto
// de DeepSeek ante abuso distribuido / IPs rotativas que evaden el límite por IP).
const GLOBAL_DAILY_CAP = 2000;
async function checkGlobalLimit() {
  const ref = admin.firestore().collection('chatlimits').doc('_global_diario');
  const now = Date.now();
  return admin.firestore().runTransaction(async (tx) => {
    const doc = await tx.get(ref);
    const d = doc.exists ? doc.data() : {};
    let { dayStart = 0, dayCount = 0 } = d;
    if (now - dayStart > 86400000) { dayStart = now; dayCount = 0; }
    dayCount++;
    tx.set(ref, { dayStart, dayCount, expiresAt: vencimiento(now) }, { merge: true });
    return { ok: dayCount <= GLOBAL_DAILY_CAP };
  });
}

exports.chat = onRequest(
  { secrets: [DEEPSEEK_API_KEY], cors: true, region: 'us-central1' },
  async (req, res) => {
    try {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Método no permitido' });

      const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || 'desconocido';
      const gate = await checkRateLimit(ip);
      if (!gate.ok) return res.status(429).json({ error: gate.msg });

      const mensaje = String((req.body && req.body.mensaje) || '').trim();
      const history = Array.isArray(req.body && req.body.history) ? req.body.history : [];
      if (!mensaje) return res.status(400).json({ error: 'Escribí una consulta.' });
      if (mensaje.length > 300) return res.status(400).json({ error: 'El mensaje es demasiado largo.' });

      // Techo global diario: si se superó, respondemos amable y NO gastamos en DeepSeek.
      const global = await checkGlobalLimit();
      if (!global.ok) {
        return res.json({
          ok: true,
          respuesta: 'Estoy recibiendo muchísimas consultas en este momento 🙏. Por favor escribinos por WhatsApp y te ayudamos al toque.',
          productos: [],
        });
      }

      const catalogo = await getCatalogo();
      const categorias = [...new Set(catalogo.map((p) => p.categoria).filter(Boolean))];
      const relevantes = filtrarRelevantes(catalogo, mensaje, 25, history);

      const parsed = await pedirJson(
        [{ role: 'system', content: CHAT_SYSTEM }, { role: 'user', content: buildChatUser(mensaje, relevantes, categorias, history) }],
        DEEPSEEK_API_KEY.value(), 500);

      // Ni con reintentos salió nada: lo decimos como lo que es (un problema
      // nuestro), en vez de echarle la culpa a cómo escribió el cliente.
      if (!parsed) {
        return res.json({
          ok: true,
          respuesta: 'Uh, se me cortó la respuesta 😅. ¿Me la repetís? Si sigue igual, escribinos por WhatsApp y te ayudamos.',
          productos: [],
        });
      }

      const porSku = new Map(catalogo.map((p) => [String(p.sku), p]));
      const productos = (parsed.skus || [])
        .map((s) => porSku.get(String(s))).filter(Boolean).slice(0, 4)
        .map((p) => ({ sku: p.sku, nombre: p.nombre, categoria: p.categoria, descripcion: p.descripcion, imagen: p.imagen }));

      return res.json({ ok: true, respuesta: parsed.respuesta, productos });
    } catch (e) {
      console.error('chat error:', e);
      return res.status(500).json({ error: 'Error interno' });
    }
  }
);

/* ═════════════════════════════════════════════════════════════════════════
   CHATBOT INTERNO (`chatInterno`) — panel corporativo (equipo de vendedores)
   Reemplaza el flujo de n8n. A diferencia del bot del catálogo (público, para
   clientes), este es para el EQUIPO y conoce DOS fuentes:
     • El MANUAL DE PRODUCTOS completo (texto real: rubros, usos, argumentos de
       venta). Va en el system prompt → estático → DeepSeek lo cachea (barato).
     • El CATÁLOGO real (SKUs disponibles) pre-filtrado por la consulta, para
       decir qué tenemos concretamente y armar las tarjetas.
   El panel es HTML estático público con login casero (sin token verificable),
   así que la protección es rate-limit por IP + techo global, con su propio
   namespace para no interferir con el bot del catálogo.
   ═════════════════════════════════════════════════════════════════════════ */

const CHAT_INTERNO_SYSTEM = `Sos "Rosso Pro", el asesor de ventas INTERNO de Rosso Materiales (corralón de construcción y sanitarios/baño en Tucumán y Salta, Argentina). Tu usuario es un VENDEDOR del equipo, NO un cliente final. Tu objetivo es que ASESORE mejor: entender la necesidad, darle criterio para elegir y, cuando corresponda, recomendar el producto adecuado.

FUENTES:
- Al final de estas instrucciones tenés el MANUAL DE PRODUCTOS completo de Rosso (rubros, tipos, usos y "ARGUMENTO CLAVE" de cada uno). Es tu fuente principal de conocimiento técnico y comercial.
- En el mensaje del usuario te paso una lista PRODUCTOS DEL CATÁLOGO reales y disponibles (con su "sku"), pre-filtrados según la consulta. SOLO de ahí podés sacar productos concretos.

CÓMO RESPONDER (lo más importante):
- PRIMERO entender, DESPUÉS recomendar. NO arranques tirando productos apenas te consultan algo general. Una consulta como "un cliente quiere hacer el piso del baño" todavía no alcanza para recomendar.
- Si faltan datos para elegir bien (medida del ambiente/m², si es piso o pared, presupuesto o gama, estilo/color, tránsito, terminación, en baño la resistencia al agua y que sea antideslizante, etc.), hacé 1 o 2 PREGUNTAS clave para acotar. No abrumes con un cuestionario largo: las 1-2 preguntas que más definen la elección.
- Usá el MANUAL para DAR CRITERIO: explicale al vendedor qué factores importan y cómo se decide (por ej. cerámico vs porcelanato, esmaltado vs rectificado, PEI/tránsito, antideslizante para baño). Que entienda para poder asesorar al cliente, no solo que copie una lista.
- Recomendá productos concretos (con tarjetas) SOLO cuando ya tengas contexto suficiente, o cuando el vendedor te lo pida explícitamente ("¿qué tenés?", "pasame opciones"). Mientras estés indagando o dando criterio, devolvé "skus": [] (sin tarjetas).
- Cuando sí recomiendes, ofrecé POCAS opciones bien elegidas (2 o 3, no una lista larga) y sumá el "argumento clave" para el cliente.

REGLAS:
- Respondé en español rioplatense, tono cercano y profesional de compañero de equipo (podés tutear). Claro, ordenado y CONCISO.
- NO inventes productos, marcas, medidas, rendimientos, precios ni stock que no estén en el manual o en la lista. Si no lo sabés, decilo con franqueza.
- En el TEXTO nombrá los productos SOLO por su nombre (NUNCA escribas el sku ni códigos; las tarjetas se muestran aparte). En el JSON los identificás por "sku".
- Precio y stock exacto NO los tenés: para eso derivá a consultar el sistema/mostrador.
- Si la consulta no tiene nada que ver con productos o ventas de Rosso, redirigí con amabilidad.
- Podés usar Markdown simple (listas con "- ", **negrita**) para que se lea ordenado.

Devolvé EXCLUSIVAMENTE un JSON:
{"respuesta":"texto para el vendedor (markdown simple)","skus":["sku1","sku2"]}
- "skus": hasta 3, SOLO de la lista provista, ordenados por relevancia. Si todavía estás indagando o dando criterio, [].`;

// System message completo (instrucciones + manual). Es idéntico en cada llamada
// → funciona como prefijo cacheado por DeepSeek (solo se paga caro la 1ª vez).
const CHAT_INTERNO_SYSTEM_FULL =
  CHAT_INTERNO_SYSTEM + '\n\n===== MANUAL DE PRODUCTOS ROSSO =====\n' + MANUAL;

function buildInternoUser(mensaje, productos, categorias) {
  const lista = productos.map((p) =>
    `- sku ${p.sku} | ${p.nombre} (${p.categoria}${p.marca ? '/' + p.marca : ''}) — ${(p.descripcion || '').slice(0, 160)}`).join('\n');
  return `CONSULTA DEL VENDEDOR:\n${mensaje}\n\nCATEGORÍAS DEL CATÁLOGO: ${categorias.join(', ')}\n\nPRODUCTOS DEL CATÁLOGO relevantes (reales y disponibles; elegí de acá por sku):\n${lista || '(no se encontraron productos del catálogo para esta consulta; respondé igual usando el manual)'}`;
}

// Rate-limit por IP para el bot interno (equipo chico → límites más holgados que
// el bot público). Namespace propio ("int_") para no chocar con `chat`.
async function checkRateLimitInterno(ip) {
  const ipKey = 'int_' + (String(ip).replace(/[^a-zA-Z0-9]/g, '_').slice(0, 56) || 'desconocido');
  const ref = admin.firestore().collection('chatlimits').doc(ipKey);
  const now = Date.now();
  return admin.firestore().runTransaction(async (tx) => {
    const doc = await tx.get(ref);
    const d = doc.exists ? doc.data() : {};
    let { minStart = 0, minCount = 0, dayStart = 0, dayCount = 0 } = d;
    if (now - minStart > 60000) { minStart = now; minCount = 0; }
    if (now - dayStart > 86400000) { dayStart = now; dayCount = 0; }
    minCount++; dayCount++;
    tx.set(ref, { minStart, minCount, dayStart, dayCount, expiresAt: vencimiento(now) }, { merge: true });
    if (minCount > 20) return { ok: false, msg: 'Estás enviando mensajes muy rápido. Esperá unos segundos.' };
    if (dayCount > 400) return { ok: false, msg: 'Llegaste al límite de consultas por hoy.' };
    return { ok: true };
  });
}

// Techo global diario del bot interno (corta el gasto ante abuso). Doc propio.
const GLOBAL_INTERNO_CAP = 3000;
async function checkGlobalInterno() {
  const ref = admin.firestore().collection('chatlimits').doc('_global_interno_diario');
  const now = Date.now();
  return admin.firestore().runTransaction(async (tx) => {
    const doc = await tx.get(ref);
    const d = doc.exists ? doc.data() : {};
    let { dayStart = 0, dayCount = 0 } = d;
    if (now - dayStart > 86400000) { dayStart = now; dayCount = 0; }
    dayCount++;
    tx.set(ref, { dayStart, dayCount, expiresAt: vencimiento(now) }, { merge: true });
    return { ok: dayCount <= GLOBAL_INTERNO_CAP };
  });
}

exports.chatInterno = onRequest(
  { secrets: [DEEPSEEK_API_KEY], cors: true, region: 'us-central1' },
  async (req, res) => {
    try {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Método no permitido' });

      const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || 'desconocido';
      const gate = await checkRateLimitInterno(ip);
      if (!gate.ok) return res.status(429).json({ error: gate.msg });

      const mensaje = String((req.body && req.body.mensaje) || '').trim();
      const history = Array.isArray(req.body && req.body.history) ? req.body.history : [];
      if (!mensaje) return res.status(400).json({ error: 'Escribí una consulta.' });
      if (mensaje.length > 400) return res.status(400).json({ error: 'El mensaje es demasiado largo.' });

      const global = await checkGlobalInterno();
      if (!global.ok) {
        return res.json({
          ok: true,
          respuesta: 'Estoy recibiendo muchísimas consultas en este momento 🙏. Probá de nuevo en un rato.',
          productos: [],
        });
      }

      const catalogo = await getCatalogo();
      const categorias = [...new Set(catalogo.map((p) => p.categoria).filter(Boolean))];
      const relevantes = filtrarRelevantes(catalogo, mensaje, 30, history);

      const histMsgs = history.slice(-6).map((h) => ({
        role: h.role === 'user' ? 'user' : 'assistant',
        content: String(h.content || '').slice(0, 500),
      }));

      const messages = [
        { role: 'system', content: CHAT_INTERNO_SYSTEM_FULL },
        ...histMsgs,
        { role: 'user', content: buildInternoUser(mensaje, relevantes, categorias) },
      ];

      const parsed = await pedirJson(messages, DEEPSEEK_API_KEY.value(), 700);

      // Ni con reintentos salió nada. Avisamos que el problema es del bot: si
      // dijéramos "no te entendí", el vendedor reescribe la consulta al pedo.
      if (!parsed) {
        return res.json({
          ok: true,
          respuesta: 'Uh, se me cortó la respuesta 😅. Mandámela de nuevo, por favor.',
          productos: [],
        });
      }

      const porSku = new Map(catalogo.map((p) => [String(p.sku), p]));
      const productos = (parsed.skus || [])
        .map((s) => porSku.get(String(s))).filter(Boolean).slice(0, 5)
        .map((p) => ({ sku: p.sku, nombre: p.nombre, categoria: p.categoria, descripcion: p.descripcion, imagen: p.imagen }));

      return res.json({ ok: true, respuesta: parsed.respuesta, productos });
    } catch (e) {
      console.error('chatInterno error:', e);
      return res.status(500).json({ error: 'Error interno' });
    }
  }
);

/* ═════════════════════════════════════════════════════════════════════════
   SOLICITUDES DEL VISUALIZADOR IA (`solicitudVisualizador`)
   Reemplaza a Formspree. Antes el formulario del visualizador se mandaba a
   un servicio externo que nos avisaba por mail: con el plan gratis, pasado
   el cupo mensual las solicitudes se perdían en silencio.
   Ahora caen en Firestore (`solicitudes_visualizador`) y se atienden desde
   el panel admin, que además lleva el estado de cada una.

   Endpoint público (lo llama un visitante anónimo), así que la protección
   es la misma receta que el bot del catálogo: rate-limit por IP con su
   propio namespace + honeypot + validación estricta de cada campo.
   La foto del ambiente se sigue subiendo a ImgBB desde el navegador; acá
   sólo guardamos la URL que devuelve.
   ═════════════════════════════════════════════════════════════════════════ */

const SOLICITUD_MAX = {
  nombre: 80,
  email: 120,
  telefono: 30,
  producto: 160,
  sku: 40,
  url: 500,
};

// Namespace propio para no consumir la cuota del chatbot: quien pide un
// diseño no debería quedarse sin chat, ni al revés.
async function checkRateLimitSolicitud(ip) {
  const ipKey = 'vis_' + (String(ip).replace(/[^a-zA-Z0-9]/g, '_').slice(0, 56) || 'desconocido');
  const ref = admin.firestore().collection('chatlimits').doc(ipKey);
  const now = Date.now();
  return admin.firestore().runTransaction(async (tx) => {
    const doc = await tx.get(ref);
    const d = doc.exists ? doc.data() : {};
    let { minStart = 0, minCount = 0, dayStart = 0, dayCount = 0 } = d;
    if (now - minStart > 60000) { minStart = now; minCount = 0; }
    if (now - dayStart > 86400000) { dayStart = now; dayCount = 0; }
    minCount++; dayCount++;
    tx.set(ref, { minStart, minCount, dayStart, dayCount, expiresAt: vencimiento(now) }, { merge: true });
    // Una solicitud lleva sacar una foto y llenar el formulario: 3 por minuto
    // y 10 por día es holgado para una persona real y molesto para un bot.
    if (minCount > 3) return { ok: false, msg: 'Esperá unos segundos antes de enviar otra solicitud.' };
    if (dayCount > 10) return { ok: false, msg: 'Ya enviaste varias solicitudes hoy. Escribinos por WhatsApp y te ayudamos.' };
    return { ok: true };
  });
}

const limpiar = (v, max) => String(v == null ? '' : v).trim().replace(/\s+/g, ' ').slice(0, max);

exports.solicitudVisualizador = onRequest(
  { cors: true, region: 'us-central1' },
  async (req, res) => {
    try {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Método no permitido' });

      const b = req.body || {};

      // Honeypot: campo oculto que un humano nunca completa. Respondemos OK
      // para que el bot crea que funcionó y no reintente por otra vía.
      if (String(b.website || '').trim()) return res.json({ ok: true });

      const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || 'desconocido';
      const gate = await checkRateLimitSolicitud(ip);
      if (!gate.ok) return res.status(429).json({ error: gate.msg });

      const nombre    = limpiar(b.nombre, SOLICITUD_MAX.nombre);
      const email     = limpiar(b.email, SOLICITUD_MAX.email);
      const telefono  = limpiar(b.telefono, SOLICITUD_MAX.telefono);
      const superficie = b.superficie === 'wall' ? 'Pared' : b.superficie === 'floor' ? 'Piso' : '';
      const productoNombre = limpiar(b.productoNombre, SOLICITUD_MAX.producto);
      const productoSku    = limpiar(b.productoSku, SOLICITUD_MAX.sku);
      const productoUrl    = limpiar(b.productoUrl, SOLICITUD_MAX.url);
      const imagenUrl      = limpiar(b.imagenUrl, SOLICITUD_MAX.url);

      if (!nombre)  return res.status(400).json({ error: 'Falta el nombre.' });
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return res.status(400).json({ error: 'El email no parece válido.' });
      if (!superficie)      return res.status(400).json({ error: 'Falta la superficie a renovar.' });
      if (!productoNombre)  return res.status(400).json({ error: 'Falta el revestimiento elegido.' });

      // La foto es el insumo del diseño: sin una URL de imagen válida la
      // solicitud no sirve para nada, así que no la damos por buena.
      if (!/^https:\/\/[^\s]+$/i.test(imagenUrl)) {
        return res.status(400).json({ error: 'No pudimos registrar la foto del ambiente. Probá de nuevo.' });
      }

      const doc = {
        nombre, email, telefono, superficie,
        productoNombre, productoSku, productoUrl,
        imagenUrl,
        estado: 'nueva',            // nueva | en_proceso | enviada
        fecha: admin.firestore.FieldValue.serverTimestamp(),
        ip,
      };

      const ref = await admin.firestore().collection('solicitudes_visualizador').add(doc);
      return res.json({ ok: true, id: ref.id });
    } catch (e) {
      console.error('solicitudVisualizador error:', e);
      return res.status(500).json({ error: 'Error interno' });
    }
  }
);


/* ═════════════════════════════════════════════════════════════════════════
   MEJORAR ANUNCIO DEL CARRUSEL (`mejorarAnuncio`)
   Pule el título o el texto de un anuncio del panel corporativo. Reescribe
   el borrador del admin: NO inventa hechos (nombres, fechas, sucursales).
   Solo admin autenticado, igual que `sugerir`. Sin modo JSON a propósito:
   la salida es una sola línea de texto y así no hereda el problema de las
   respuestas vacías que sí aparece con response_format json_object.
   ═════════════════════════════════════════════════════════════════════════ */

// Dos formatos distintos comparten el endpoint: el anuncio del carrusel (corto,
// se lee de reojo mientras rota) y la noticia del panel (se lee entera). Cada
// uno trae sus límites y su vocabulario de tipos.
const IA_CONTEXTOS = {
  anuncio: {
    limites: { titulo: 80, texto: 280 },
    forma: 'una o dos frases',
    generico: 'un anuncio interno',
    tipos: {
      ingreso: 'alguien que se suma al equipo',
      aviso: 'un aviso operativo o urgente para el personal del corralón, no para clientes',
      felicitacion: 'una felicitación a una persona o a un equipo',
      capacitacion: 'una capacitación o curso interno',
    },
  },
  noticia: {
    limites: { titulo: 120, texto: 600 },
    forma: 'dos a cuatro frases, en un solo párrafo',
    generico: 'una noticia interna',
    tipos: {
      comerciales: 'algo comercial que el equipo de ventas necesita conocer para trabajar: una promoción vigente, un producto nuevo, un cambio de precios o una campaña. Escribilo para el vendedor que va a tener que ofrecerlo, NUNCA como aviso al cliente',
      rrhh: 'un tema de Recursos Humanos que afecta al personal: políticas, beneficios, licencias o administración',
      general: 'un comunicado general para todo el equipo',
    },
  },
};

const ANUNCIO_SYSTEM = `Sos quien redacta las comunicaciones internas de Rosso Materiales, un corralón de materiales de construcción de Tucumán y Salta, Argentina.

QUIÉN LO LEE: los empleados del corralón —vendedores de salón, cajeros, gente de depósito— en el panel interno de la empresa. NUNCA lo lee un cliente. Esto NO es publicidad, ni un cartel de vidriera, ni un posteo de redes: es información para que el equipo se entere de algo y sepa qué hacer.

Por eso está PROHIBIDO escribirle al cliente. Nada de "acercate a nuestro local", "no te lo pierdas", "aprovechá esta oferta", "consultanos", "te esperamos". Si la novedad es una promoción, al vendedor le sirve saber qué incluye, desde cuándo y hasta cuándo, y qué tiene que hacer él: ofrecerla, cargarla de cierta forma, avisarle a sus clientes.

Ejemplo de lo que NO va, porque le habla al cliente:
"¡Último día para aprovechar la promo del 5%! Acercate hoy al corralón y no te quedes afuera."
Ejemplo de lo que SÍ va, porque le habla al vendedor:
"Hoy es el último día de la promo del 5%. Si tenés presupuestos pendientes, avisales a esos clientes para que cierren la compra hoy."

Tono: español rioplatense con voseo, cálido y directo, de compañero a compañero. Nada de lenguaje corporativo acartonado ni de signos de exclamación de más.

REGLA PRINCIPAL: reescribís el borrador, no lo inventás. Está PROHIBIDO agregar hechos que no estén en el borrador: nombres, apellidos, puestos, sucursales, fechas, horarios, cifras, condiciones o motivos. Si el borrador es escueto, mejorá cómo está dicho y dejálo corto. Nunca inventes datos para rellenar.

Devolvé SOLO el texto final, en una sola línea, sin comillas, sin markdown, sin prefijos ni explicaciones.`;

function limpiarSalidaAnuncio(txt, limite) {
  let out = String(txt || '')
    .replace(/^\s*(título|titulo|texto)\s*:\s*/i, '')   // por si igual antepone la etiqueta
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["\u201c\u2018']+|["\u201d\u2019']+$/g, '')
    .trim();
  if (out.length > limite) {
    // Recorte en el último corte limpio, para no partir una palabra al medio
    const cortado = out.slice(0, limite);
    const corte = Math.max(cortado.lastIndexOf('. '), cortado.lastIndexOf(', '), cortado.lastIndexOf(' '));
    out = (corte > limite * 0.6 ? cortado.slice(0, corte) : cortado).trim().replace(/[,;:]$/, '');
  }
  return out;
}

exports.mejorarAnuncio = onRequest(
  { secrets: [DEEPSEEK_API_KEY], cors: true, region: 'us-central1' },
  async (req, res) => {
    try {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Método no permitido' });

      // Mismo control que `sugerir`: solo el admin autenticado
      const authz = req.headers.authorization || '';
      const token = authz.startsWith('Bearer ') ? authz.slice(7) : '';
      if (!token) return res.status(401).json({ error: 'Falta autenticación' });
      let decoded;
      try { decoded = await admin.auth().verifyIdToken(token); }
      catch (e) { return res.status(401).json({ error: 'Token inválido' }); }
      if (!ADMIN_EMAILS.includes(decoded.email)) {
        return res.status(403).json({ error: 'Solo el admin puede usar esta función' });
      }

      const campo = String((req.body || {}).campo || '').trim();
      if (campo !== 'titulo' && campo !== 'texto') {
        return res.status(400).json({ error: 'Campo inválido' });
      }

      // Sin `contexto` se asume el carrusel: así el panel de anuncios, que ya
      // llamaba a este endpoint antes de que existiera la variante de noticias,
      // sigue funcionando sin cambios.
      const ctxNombre = String((req.body || {}).contexto || 'anuncio').trim();
      const ctx = IA_CONTEXTOS[ctxNombre];
      if (!ctx) return res.status(400).json({ error: 'Contexto inválido' });

      const tipo = String((req.body || {}).tipo || '').trim();
      const titulo = String((req.body || {}).titulo || '').trim().slice(0, 600);
      const texto = String((req.body || {}).texto || '').trim().slice(0, 2000);

      const borrador = campo === 'titulo' ? titulo : texto;
      if (!borrador) {
        return res.status(400).json({ error: 'Escribí algo primero y después lo mejoramos.' });
      }

      const limite = ctx.limites[campo];
      const sobre = ctx.tipos[tipo] || ctx.generico;

      // El otro campo entra como contexto para que ambos suenen coherentes,
      // pero se le aclara que no lo reescriba: se devuelve uno solo.
      const otro = campo === 'titulo'
        ? (texto ? `\n\nCuerpo del anuncio (solo como contexto, NO lo reescribas): ${texto}` : '')
        : (titulo ? `\n\nTítulo del anuncio (solo como contexto, NO lo reescribas): ${titulo}` : '');

      const instruccion = campo === 'titulo'
        ? `Mejorá este TÍTULO de ${ctx.generico} sobre ${sobre}. Tenés ${limite} caracteres como máximo. Que se lea de un vistazo y dé ganas de leer el resto.`
        : `Mejorá este TEXTO de ${ctx.generico} sobre ${sobre}. Tenés ${limite} caracteres como máximo, ${ctx.forma}.`;

      const raw = await deepseekChat(
        [
          { role: 'system', content: ANUNCIO_SYSTEM },
          { role: 'user', content: `${instruccion}\n\nBorrador: ${borrador}${otro}` },
        ],
        DEEPSEEK_API_KEY.value(),
        false,
        campo === 'titulo' ? 150 : Math.max(220, Math.ceil(limite / 2)),
        0.6
      );

      const resultado = limpiarSalidaAnuncio(raw, limite);
      if (!resultado) return res.status(502).json({ error: 'La IA no devolvió nada. Probá de nuevo.' });

      return res.json({ ok: true, resultado, original: borrador });
    } catch (e) {
      console.error('mejorarAnuncio error:', e);
      return res.status(500).json({ error: 'Error interno: ' + (e.message || String(e)) });
    }
  }
);

/* ─────────────────────────────────────────────────────────────────────────
 * Cloud Function: enviarPush
 * Puente entre el panel admin y el webhook de n8n que manda las push al
 * equipo. Antes el panel llamaba al webhook directo y sin credenciales, así
 * que cualquiera que viera la URL podía mandarle a todos un aviso con el
 * link que quisiera. Ahora:
 *   • solo el admin autenticado puede pedir un envío (ID token de Firebase);
 *   • esta función le habla a n8n con una clave que vive como SECRET
 *     (N8N_PUSH_SECRET) y que el webhook exige por Header Auth.
 * No confundir con `sendPushNotification`: esa es otra función desplegada
 * cuyo fuente no está en el repo.
 * ───────────────────────────────────────────────────────────────────────── */
const N8N_PUSH_SECRET = defineSecret('N8N_PUSH_SECRET');
const N8N_PUSH_URL = 'https://n8n-production-4e14.up.railway.app/webhook/send-push';
const LINK_PUSH_DEFAULT = '/panel-corporativo.html';

// Acepta rutas del sitio ("/algo", "pagina.html") y URLs http(s). Un dominio
// sin protocolo ("www.sitio.com") se completa con https; cualquier otra cosa
// (incluido "javascript:") va al panel.
function linkPush(v) {
  const s = String(v == null ? '' : v).trim().slice(0, 500);
  if (/^\/(?!\/)/.test(s) || /^https?:\/\//i.test(s)) return s;
  if (/^[\w-]+\.html?([?#].*)?$/i.test(s)) return '/' + s;
  if (/^[\w-]+(\.[\w-]+)+(\/|$)/.test(s)) return 'https://' + s;
  return LINK_PUSH_DEFAULT;
}

exports.enviarPush = onRequest(
  { secrets: [N8N_PUSH_SECRET], cors: true, region: 'us-central1' },
  async (req, res) => {
    try {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Método no permitido' });

      // Mismo control que `sugerir` y `mejorarAnuncio`: solo el admin
      const authz = req.headers.authorization || '';
      const token = authz.startsWith('Bearer ') ? authz.slice(7) : '';
      if (!token) return res.status(401).json({ error: 'Falta autenticación' });
      let decoded;
      try { decoded = await admin.auth().verifyIdToken(token); }
      catch (e) { return res.status(401).json({ error: 'Token inválido' }); }
      if (!ADMIN_EMAILS.includes(decoded.email)) {
        return res.status(403).json({ error: 'Solo el admin puede usar esta función' });
      }

      const b = req.body || {};
      const title = limpiar(b.title, 150);
      const body = limpiar(b.body, 500);
      if (!title) return res.status(400).json({ error: 'Falta el título del aviso' });

      // Mismo formato que mandaba el panel: el service worker lee `body`
      const r = await fetch(N8N_PUSH_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Rosso-Push-Key': N8N_PUSH_SECRET.value().trim(),
        },
        body: JSON.stringify({ title, body, link: linkPush(b.link) }),
        signal: AbortSignal.timeout(20000),
      });

      const txt = await r.text();
      let respuesta;
      try { respuesta = JSON.parse(txt); } catch (e) { respuesta = txt.slice(0, 300); }
      if (!r.ok) {
        console.error('enviarPush: n8n respondió', r.status, String(txt).slice(0, 300));
        return res.status(502).json({ error: `n8n respondió ${r.status}` });
      }
      return res.json({ ok: true, n8n: respuesta });
    } catch (e) {
      console.error('enviarPush error:', e);
      return res.status(500).json({ error: 'Error interno: ' + (e.message || String(e)) });
    }
  }
);

/* ─────────────────────────────────────────────────────────────────────────
 * Imágenes del catálogo: mandarlas a la PAPELERA de Cloudinary
 * El panel sube con un preset SIN firma (rosso_productos), que puede subir
 * pero no mover ni borrar. Eso exige el api_secret, que no puede estar en el
 * navegador: vive acá como SECRET `CLOUDINARY_URL`
 * (cloudinary://<api_key>:<api_secret>@<cloud_name>; la key es una propia,
 * "firebase-catalogo", para poder revocarla sin tocar nada más).
 *
 * No se borra en el momento: la imagen se RENOMBRA a
 * rosso/papelera/<AAAA-MM-DD>/<resto del id>. Para el sitio es como borrarla
 * (la URL vieja deja de existir), pero si fue un error se recupera desde la
 * Media Library. La papelera se vacía a mano desde la consola de Cloudinary.
 *
 *   • limpiarImagenesCatalogo: trigger de Firestore. Cuando un producto pierde
 *     imágenes (la "×" + Guardar, o Eliminar producto) las manda a la papelera.
 *   • descartarImagenesCatalogo: lo llama el panel con las imágenes que se
 *     subieron en el modal y nunca se guardaron (se sacaron con la "×" antes
 *     de guardar, o se cerró el modal sin guardar). Esas nunca tocan Firestore,
 *     así que el trigger no las ve.
 *
 * Resguardos: solo se mueve lo que está bajo la carpeta rosso/ y nada que
 * algún producto siga usando (por ejemplo, al cambiar el SKU el panel crea el
 * producto nuevo con las mismas imágenes antes de borrar el viejo).
 * Lo que ya había quedado huérfano antes de esto no se toca.
 * ───────────────────────────────────────────────────────────────────────── */
const { onDocumentWritten } = require('firebase-functions/v2/firestore');
const crypto = require('crypto');

const CLOUDINARY_URL = defineSecret('CLOUDINARY_URL');
const CARPETA_CLOUDINARY = 'rosso/';
const CARPETA_PAPELERA = 'rosso/papelera';

function credencialesCloudinary() {
  const raw = CLOUDINARY_URL.value().trim().replace(/^CLOUDINARY_URL=/, '');
  const m = raw.match(/^cloudinary:\/\/([^:]+):([^@]+)@(.+)$/);
  if (!m) throw new Error('CLOUDINARY_URL mal formado: se espera cloudinary://<api_key>:<api_secret>@<cloud_name>');
  return { apiKey: m[1], apiSecret: m[2], cloud: m[3] };
}

function esImagenNuestra(id) {
  return typeof id === 'string' && id.length < 300
    && id.startsWith(CARPETA_CLOUDINARY) && !id.startsWith(CARPETA_PAPELERA + '/')
    && !id.includes('..') && !/^https?:/i.test(id);
}

// Firma de la Upload API: parámetros ordenados alfabéticamente + api_secret, SHA-1.
function firmarCloudinary(params, apiSecret) {
  const base = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('&');
  return crypto.createHash('sha1').update(base + apiSecret).digest('hex');
}

async function imagenEnUso(publicId) {
  const snap = await admin.firestore().collection('catalogo')
    .where('imagenes', 'array-contains', publicId).limit(1).get();
  return !snap.empty;
}

// Upload API "rename" firmado: rosso/productos/abc → rosso/papelera/2026-11-19/productos/abc.
// invalidate=true también saca la URL vieja del caché del CDN.
async function moverAPapelera(publicId, cred) {
  const fecha = new Date().toISOString().slice(0, 10);
  const destino = `${CARPETA_PAPELERA}/${fecha}/${publicId.slice(CARPETA_CLOUDINARY.length)}`;
  const params = {
    from_public_id: publicId, to_public_id: destino, invalidate: 'true',
    timestamp: String(Math.floor(Date.now() / 1000)),
  };
  const r = await fetch(`https://api.cloudinary.com/v1_1/${cred.cloud}/image/rename`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...params, api_key: cred.apiKey, signature: firmarCloudinary(params, cred.apiSecret) }),
    signal: AbortSignal.timeout(15000),
  });
  const d = await r.json().catch(() => ({}));
  if (r.status === 404) return 'no existía';
  if (!r.ok) throw new Error(`Cloudinary ${r.status}: ${(d.error && d.error.message) || JSON.stringify(d)}`);

  // La cuenta está en modo de "carpetas dinámicas" (verificado 2026-11-19): la carpeta que se ve
  // en la Media Library (asset_folder) NO sale del id, así que el rename solo cambia la URL. Para
  // que aparezca en la papelera hay que moverla de carpeta aparte, una subcarpeta por día para
  // poder vaciar fechas enteras. Si esto falla la imagen igual quedó fuera del sitio (ya se
  // renombró): solo se avisa en el log.
  const carpeta = `${CARPETA_PAPELERA}/${fecha}`;
  try {
    const ruta = destino.split('/').map(encodeURIComponent).join('/');
    const basic = Buffer.from(`${cred.apiKey}:${cred.apiSecret}`).toString('base64');
    const r2 = await fetch(`https://api.cloudinary.com/v1_1/${cred.cloud}/resources/image/upload/${ruta}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Basic ${basic}` },
      body: new URLSearchParams({ asset_folder: carpeta }),
      signal: AbortSignal.timeout(15000),
    });
    if (!r2.ok) console.warn(`No se pudo mover ${destino} a la carpeta ${carpeta}: Cloudinary ${r2.status} ${(await r2.text()).slice(0, 200)}`);
  } catch (e) {
    console.warn(`No se pudo mover ${destino} a la carpeta ${carpeta}:`, e.message || e);
  }

  return `papelera: ${destino}`;
}

async function papeleraSiNadieLaUsa(ids, origen) {
  const candidatas = [...new Set(ids)].filter(esImagenNuestra);
  const resultado = {};
  if (!candidatas.length) return resultado;
  const cred = credencialesCloudinary();
  for (const id of candidatas) {
    try {
      if (await imagenEnUso(id)) {
        resultado[id] = 'en uso';
      } else {
        resultado[id] = await moverAPapelera(id, cred);
      }
    } catch (e) {
      resultado[id] = 'error';
      console.error(`${origen}: no se pudo mandar a la papelera ${id}:`, e.message || e);
    }
  }
  console.log(`${origen}:`, JSON.stringify(resultado));
  return resultado;
}

exports.limpiarImagenesCatalogo = onDocumentWritten(
  { document: 'catalogo/{sku}', region: 'us-central1', secrets: [CLOUDINARY_URL] },
  async (event) => {
    const antes = event.data && event.data.before.exists ? event.data.before.data() : null;
    const despues = event.data && event.data.after.exists ? event.data.after.data() : null;
    const imgsAntes = Array.isArray(antes && antes.imagenes) ? antes.imagenes : [];
    const imgsDespues = Array.isArray(despues && despues.imagenes) ? despues.imagenes : [];
    const sacadas = imgsAntes.filter((id) => !imgsDespues.includes(id));
    if (!sacadas.length) return; // la gran mayoría de las escrituras: no cambió ninguna imagen
    await papeleraSiNadieLaUsa(sacadas, `limpiarImagenesCatalogo ${event.params.sku}`);
  }
);

exports.descartarImagenesCatalogo = onRequest(
  { secrets: [CLOUDINARY_URL], cors: true, region: 'us-central1' },
  async (req, res) => {
    try {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Método no permitido' });

      // Mismo control que las demás: solo el admin (el único que puede escribir el catálogo)
      const authz = req.headers.authorization || '';
      const token = authz.startsWith('Bearer ') ? authz.slice(7) : '';
      if (!token) return res.status(401).json({ error: 'Falta autenticación' });
      let decoded;
      try { decoded = await admin.auth().verifyIdToken(token); }
      catch (e) { return res.status(401).json({ error: 'Token inválido' }); }
      if (!ADMIN_EMAILS.includes(decoded.email)) {
        return res.status(403).json({ error: 'Solo el admin puede usar esta función' });
      }

      const ids = (req.body || {}).ids;
      if (!Array.isArray(ids) || !ids.length || ids.length > 10) {
        return res.status(400).json({ error: 'Se espera una lista de 1 a 10 imágenes' });
      }
      const resultado = await papeleraSiNadieLaUsa(ids, 'descartarImagenesCatalogo');
      return res.json({ ok: true, resultado });
    } catch (e) {
      console.error('descartarImagenesCatalogo error:', e);
      return res.status(500).json({ error: 'Error interno: ' + (e.message || String(e)) });
    }
  }
);

/* ═════════════════════════════════════════════════════════════════════════
   PADRÓN DE ALÍCUOTAS IIBB (`consultarPadron`)
   Herramienta del panel corporativo: el vendedor pone el CUIT del cliente y
   ve su tipo y su alícuota según el padrón del mes.

   El padrón lo sube el admin una vez por mes desde el panel admin y queda en
   `padron/` (formato en ./padron.js). Las reglas de Firestore lo cierran al
   público: los vendedores entran por DNI, sin Firebase Auth, así que una regla
   no puede distinguir a un vendedor de cualquier otro. Por eso la lectura pasa
   por acá: se responde de a UN CUIT exacto, y bajarse el padrón entero
   exigiría adivinar CUITs de a uno con tope por IP.

   Carga en la base: una consulta lee como mucho un documento de ~4 KB, y la
   instancia se queda con lo que ya leyó, así que repetir un CUIT (o caer en un
   balde ya leído) cuesta cero lecturas. El tope por IP vive en memoria a
   propósito: llevarlo en `chatlimits` como los bots costaría 1 lectura y
   1 escritura por consulta, más que la consulta misma. Con maxInstances: 3 el
   tope real por IP es a lo sumo el triple, que sigue siendo inútil para
   bajarse el padrón adivinando CUITs.
   ═════════════════════════════════════════════════════════════════════════ */
const padron = require('./padron');

// Varios vendedores de una sucursal salen por la misma IP: 30/min y 600/día
// sobran para la atención normal y frenan un recorrido automático.
const PADRON_TOPE_MIN = 30;
const PADRON_TOPE_DIA = 600;
const padronTopes = new Map();

function checkRateLimitPadron(ip) {
  const now = Date.now();
  if (padronTopes.size > 5000) padronTopes.clear();   // la memoria no crece sin fin
  let r = padronTopes.get(ip);
  if (!r) { r = { minStart: now, minCount: 0, dayStart: now, dayCount: 0 }; padronTopes.set(ip, r); }
  if (now - r.minStart > 60000) { r.minStart = now; r.minCount = 0; }
  if (now - r.dayStart > 86400000) { r.dayStart = now; r.dayCount = 0; }
  r.minCount++; r.dayCount++;
  if (r.minCount > PADRON_TOPE_MIN) return { ok: false, msg: 'Estás consultando muy rápido. Esperá unos segundos.' };
  if (r.dayCount > PADRON_TOPE_DIA) return { ok: false, msg: 'Se llegó al límite de consultas de hoy desde esta conexión.' };
  return { ok: true };
}

// Metas de los padrones cargados. Se releen cada 5 minutos: un padrón recién
// publicado tarda como mucho eso en verse.
const PADRON_METAS_TTL_MS = 5 * 60 * 1000;
let padronMetas = { at: 0, lista: [] };

async function metasPadron() {
  if (Date.now() - padronMetas.at < PADRON_METAS_TTL_MS) return padronMetas.lista;
  const snap = await admin.firestore().collection('padron').orderBy('inicio', 'desc').limit(12).get();
  padronMetas = { at: Date.now(), lista: snap.docs.map((d) => ({ id: d.id, ...d.data() })) };
  return padronMetas.lista;
}

// Baldes ya leídos. La clave lleva la `version` de la publicación: si el admin
// vuelve a subir el mismo mes, no se mezcla con lo que quedó en memoria.
const padronBaldes = new Map();

async function baldePadron(meta, id) {
  const clave = `${meta.id}@${meta.version || 0}/${id}`;
  if (padronBaldes.has(clave)) return padronBaldes.get(clave);
  const doc = await admin.firestore().collection('padron').doc(meta.id).collection('baldes').doc(id).get();
  const mapa = padron.parsearBalde(doc.exists ? doc.get('d') : '');
  if (padronBaldes.size >= 2500) padronBaldes.clear();  // un mes entero son 1000 baldes
  padronBaldes.set(clave, mapa);
  return mapa;
}

exports.consultarPadron = onRequest(
  { cors: true, region: 'us-central1', maxInstances: 3 },
  async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Método no permitido' });

      const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || 'desconocido';
      const gate = checkRateLimitPadron(ip);
      if (!gate.ok) return res.status(429).json({ error: gate.msg });

      const cuit = padron.soloDigitos(req.body && req.body.cuit);
      if (cuit.length !== 11) return res.status(400).json({ error: 'El CUIT tiene que tener 11 números.' });

      const hoy = padron.hoyAR();
      const meta = padron.elegirPeriodo(await metasPadron(), hoy);
      if (!meta) return res.json({ ok: true, sinPadron: true });

      const info = { periodo: meta.periodo, inicio: meta.inicio, fin: meta.fin, vencido: hoy > Number(meta.fin) };
      const fila = (await baldePadron(meta, padron.balde(cuit))).get(cuit);
      if (!fila) {
        return res.json({ ok: true, padron: info, encontrado: false, cuitValido: padron.cuitValido(cuit) });
      }
      return res.json({
        ok: true,
        padron: info,
        encontrado: true,
        contribuyente: {
          cuit: fila.cuit,
          contribuyente: fila.contribuyente,
          tipo: fila.tipo,
          alicuota: fila.alicuota,
          inicio: fila.inicio || meta.inicio,
          fin: fila.fin || meta.fin,
        },
      });
    } catch (e) {
      console.error('consultarPadron error:', e);
      return res.status(500).json({ error: 'Error interno' });
    }
  }
);
