/* ════════════════════════════════════════════════════════════════════════
   Promo Pegadora — Rosso Materiales
   Cada N m² de cerámica o porcelanato, una bolsa de pegamento de 25 kg de
   regalo. Se repite unas 3 veces al año: se administra desde el panel del
   catálogo (Configuración → Promo Pegadora) y vive en config/promoPegadora.

   Uso: <script src="promo.js"></script>  (catalogo.html, producto.html y
   admin/panel-catalogo.html; síncrono, antes del script de la página)

   Solo se muestra si el interruptor está prendido Y hoy cae entre las fechas
   de inicio y fin. Las fechas son obligatorias: la Ley 24.240 (art. 7) pide
   que una oferta al público diga cuándo empieza y cuándo termina, y la
   oferta obliga mientras se difunde. Por eso, al vencer, se apaga sola.

   API:
     RossoPromo.cargar(db)        -> Promise<cfg|null>  (1 lectura de Firestore)
     RossoPromo.vigente()         -> bool
     RossoPromo.aplica(p)         -> bool  (p de catálogo, o ítem de la lista con .cat)
     RossoPromo.regalos(m2)       -> bolsas de regalo para esos m²
     RossoPromo.badgeHTML(mods)   -> pill para tarjetas / ficha
     RossoPromo.franjaHTML()      -> recuadro con condiciones y vigencia
     RossoPromo.lineaWhatsApp()   -> "Quiero aprovechar la Promo Pegadora 🎁"
   ════════════════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  const DOC = 'promoPegadora';
  const CACHE_KEY = 'rosso_promo_pegadora';

  const DEFAULTS = {
    activo: false,
    nombre: 'Promo Pegadora',
    badge: 'Pegamento de regalo',
    condiciones: 'Por cada 8 m² de cerámica o porcelanato te regalamos una bolsa de pegamento de 25 kg. En todas las sucursales y en pedidos por WhatsApp.',
    m2PorBolsa: 8,
    desde: '',   // 'YYYY-MM-DD', desde las 00:00
    hasta: '',   // 'YYYY-MM-DD', hasta las 23:59
    // "Categoría › Subcategoría" (o solo "Categoría" para toda la categoría)
    alcance: ['Pisos y Revestimientos › Cerámicos', 'Pisos y Revestimientos › Porcelanatos'],
    excluidos: []  // SKUs puntuales que no entran
  };

  const SEP = ' › ';
  const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio',
    'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

  let cfg = null;

  /* ── Datos ─────────────────────────────────────────────────── */
  function texto(v, def) {
    const s = typeof v === 'string' ? v.trim() : '';
    return s || def;
  }

  function normalizar(d) {
    d = d || {};
    const m2 = Number(d.m2PorBolsa);
    return {
      activo: d.activo === true,
      nombre: texto(d.nombre, DEFAULTS.nombre),
      badge: texto(d.badge, DEFAULTS.badge),
      condiciones: texto(d.condiciones, DEFAULTS.condiciones),
      m2PorBolsa: m2 > 0 ? m2 : DEFAULTS.m2PorBolsa,
      desde: typeof d.desde === 'string' ? d.desde : '',
      hasta: typeof d.hasta === 'string' ? d.hasta : '',
      alcance: Array.isArray(d.alcance) ? d.alcance.filter(x => typeof x === 'string' && x) : DEFAULTS.alcance.slice(),
      excluidos: Array.isArray(d.excluidos) ? d.excluidos.map(String).filter(Boolean) : []
    };
  }

  // 'YYYY-MM-DD' en hora local (los clientes están en Argentina)
  function fecha(s, finDelDia) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s || '')) return null;
    const [y, m, d] = s.split('-').map(Number);
    return finDelDia ? new Date(y, m - 1, d, 23, 59, 59, 999) : new Date(y, m - 1, d, 0, 0, 0, 0);
  }

  function vigenteCon(c, ahora = new Date()) {
    if (!c || !c.activo) return false;
    const ini = fecha(c.desde, false);
    const fin = fecha(c.hasta, true);
    if (!ini || !fin) return false;   // sin fechas no se publica
    return ahora >= ini && ahora <= fin;
  }

  // Estado legible para el panel
  function estadoCon(c, ahora = new Date()) {
    if (!c || !c.activo) return { codigo: 'apagada', texto: 'Apagada: no se muestra en el catálogo.' };
    const ini = fecha(c.desde, false);
    const fin = fecha(c.hasta, true);
    if (!ini || !fin) return { codigo: 'sin-fechas', texto: 'Faltan las fechas: sin fechas no se muestra.' };
    if (fin < ini) return { codigo: 'sin-fechas', texto: 'La fecha de fin es anterior a la de inicio.' };
    if (ahora < ini) return { codigo: 'programada', texto: `Programada: arranca el ${fechaLarga(c.desde)}.` };
    if (ahora > fin) return { codigo: 'vencida', texto: `Vencida el ${fechaLarga(c.hasta)}: ya no se muestra.` };
    return { codigo: 'en-curso', texto: `En curso hasta el ${fechaLarga(c.hasta)}.` };
  }

  // Acepta productos del catálogo ({categoria, subcategoria, sku}) y los
  // ítems de la lista de pedido, que guardan "Categoría › Subcategoría" en .cat
  function aplicaCon(c, p) {
    if (!c || !p) return false;
    let cat = p.categoria;
    let sub = p.subcategoria;
    if (cat == null && typeof p.cat === 'string') {
      const partes = p.cat.split(SEP);
      cat = partes[0];
      sub = partes[1];
    }
    if (!cat) return false;
    if (p.sku != null && c.excluidos.includes(String(p.sku))) return false;
    return c.alcance.includes(cat) || (!!sub && c.alcance.includes(cat + SEP + sub));
  }

  function regalosCon(c, m2) {
    const n = Number(c && c.m2PorBolsa) || DEFAULTS.m2PorBolsa;
    if (!(m2 > 0)) return 0;
    return Math.floor((m2 + 1e-9) / n);
  }

  /* ── Textos ────────────────────────────────────────────────── */
  function fechaLarga(s) {
    const d = fecha(s, false);
    if (!d) return '';
    return `${d.getDate()} de ${MESES[d.getMonth()]}`;
  }

  function vigenciaCon(c) {
    const a = fecha(c && c.desde, false);
    const b = fecha(c && c.hasta, false);
    if (!a || !b) return '';
    if (a.getFullYear() !== b.getFullYear()) {
      return `Válida del ${fechaLarga(c.desde)} de ${a.getFullYear()} al ${fechaLarga(c.hasta)} de ${b.getFullYear()}.`;
    }
    if (a.getMonth() === b.getMonth()) {
      return `Válida del ${a.getDate()} al ${b.getDate()} de ${MESES[b.getMonth()]} de ${b.getFullYear()}.`;
    }
    return `Válida del ${fechaLarga(c.desde)} al ${fechaLarga(c.hasta)} de ${b.getFullYear()}.`;
  }

  // "Termina en 28 días" / "Termina mañana" / "¡Último día!" (días de calendario)
  function quedanCon(c, ahora = new Date()) {
    const fin = fecha(c && c.hasta, false);
    if (!fin) return '';
    const hoy = new Date(ahora.getFullYear(), ahora.getMonth(), ahora.getDate());
    const dias = Math.round((fin - hoy) / 86400000);
    if (dias < 0) return '';
    if (dias === 0) return '¡Último día!';
    if (dias === 1) return 'Termina mañana';
    return `Termina en ${dias} días`;
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function fmtM2(n) {
    return (Math.round(n * 10) / 10).toLocaleString('es-AR');
  }

  // mods: '' | 'bajo' (debajo de otro badge) | 'inline' (en la ficha)
  function badgeHTML(mods, c = cfg) {
    if (!c) return '';
    const cls = String(mods || '').split(/\s+/).filter(Boolean).map(m => ' promo-badge--' + m).join('');
    return `<span class="promo-badge${cls}" title="${esc(c.nombre)}"><i class="fa-solid fa-gift"></i><span>${esc(c.badge)}</span></span>`;
  }

  function franjaHTML(c = cfg) {
    if (!c) return '';
    const vig = vigenciaCon(c);
    return `
      <div class="promo-strip" role="note">
        <div class="promo-strip-ico"><i class="fa-solid fa-gift"></i></div>
        <div class="promo-strip-txt">
          <strong>${esc(c.nombre)}</strong>
          <span>${esc(c.condiciones)}</span>
          ${vig ? `<small>${esc(vig)}</small>` : ''}
        </div>
      </div>`;
  }

  /* ── Estilos (compartidos por catálogo, ficha y vista previa del panel) ── */
  function inyectarEstilos() {
    if (document.getElementById('rosso-promo-css')) return;
    const css = `
      .promo-badge{position:absolute;top:8px;left:8px;z-index:3;display:inline-flex;align-items:center;gap:5px;
        max-width:calc(100% - 16px);background:#272e68;color:#fff;font-size:.62rem;font-weight:800;
        letter-spacing:.04em;text-transform:uppercase;padding:4px 9px;border-radius:999px;
        box-shadow:0 2px 8px rgba(39,46,104,.35);white-space:nowrap;line-height:1.3;pointer-events:none}
      .promo-badge i{color:#ffa37f;font-size:.7rem;flex-shrink:0}
      .promo-badge>span{overflow:hidden;text-overflow:ellipsis}
      .promo-badge--bajo{top:38px}
      .promo-badge--inline{position:static;max-width:none;font-size:.68rem;padding:4px 12px;box-shadow:none}
      @media (max-width:600px){
        /* Tarjetas de a dos: letra más chica y, si igual no entra, dos renglones en vez de cortar */
        .promo-badge{top:6px;left:6px;max-width:calc(100% - 12px);font-size:.56rem;letter-spacing:.01em;
          padding:3px 7px;gap:4px;white-space:normal;border-radius:9px}
        .promo-badge>span{overflow:visible;text-overflow:clip}
        .promo-badge--bajo{top:34px}
        .promo-badge--inline{font-size:.66rem;padding:4px 10px;border-radius:999px}
      }
      .promo-strip{display:flex;gap:12px;align-items:flex-start;background:#fff7ed;border:1px solid #fed7aa;
        border-radius:12px;padding:12px 14px;margin:0 0 16px;text-align:left}
      .promo-strip-ico{flex-shrink:0;width:34px;height:34px;border-radius:50%;background:#ec6434;color:#fff;
        display:flex;align-items:center;justify-content:center;font-size:.9rem}
      .promo-strip-txt{display:flex;flex-direction:column;gap:3px;min-width:0}
      .promo-strip-txt strong{color:#272e68;font-size:.9rem;font-weight:800}
      .promo-strip-txt span{color:#374151;font-size:.84rem;line-height:1.45}
      .promo-strip-txt small{color:#9a3412;font-size:.76rem;font-weight:600}
    `;
    const st = document.createElement('style');
    st.id = 'rosso-promo-css';
    st.textContent = css;
    (document.head || document.documentElement).appendChild(st);
  }

  /* ── Carga ─────────────────────────────────────────────────── */
  // Caché local: pinta la promo al instante en la próxima visita. Como la
  // vigencia se calcula con la fecha de hoy, una caché vieja nunca muestra
  // una promo vencida.
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (raw) cfg = normalizar(JSON.parse(raw));
  } catch (e) { /* modo privado o caché corrupta */ }

  async function cargar(db) {
    try {
      const doc = await db.collection('config').doc(DOC).get();
      cfg = doc.exists ? normalizar(doc.data()) : null;
      try {
        if (cfg) localStorage.setItem(CACHE_KEY, JSON.stringify(cfg));
        else localStorage.removeItem(CACHE_KEY);
      } catch (e) { /* no crítico */ }
    } catch (e) {
      console.warn('Promo: no se pudo leer la configuración; uso la caché.', e);
    }
    return cfg;
  }

  inyectarEstilos();

  window.RossoPromo = {
    DOC, DEFAULTS,
    cargar,
    get cfg() { return cfg; },
    vigente: () => vigenteCon(cfg),
    aplica: p => vigenteCon(cfg) && aplicaCon(cfg, p),
    regalos: m2 => vigenteCon(cfg) ? regalosCon(cfg, m2) : 0,
    m2PorBolsa: () => (cfg && cfg.m2PorBolsa) || DEFAULTS.m2PorBolsa,
    lineaWhatsApp: () => vigenteCon(cfg) ? `Quiero aprovechar la ${cfg.nombre} 🎁` : '',
    lineaTexto: () => vigenteCon(cfg) ? `${cfg.nombre}: ${cfg.condiciones} ${vigenciaCon(cfg)}`.trim() : '',
    quedanTexto: () => vigenteCon(cfg) ? quedanCon(cfg) : '',
    badgeHTML, franjaHTML, fmtM2,
    // Funciones puras para el panel (trabajan sobre un borrador, sin mirar la fecha)
    normalizar, aplicaCon, vigenteCon, estadoCon, vigenciaCon, regalosCon, quedanCon
  };
})();
