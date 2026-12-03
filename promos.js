/* ════════════════════════════════════════════════════════════════════════
   Promociones del catálogo — Rosso Materiales
   Pueden convivir varias, cada una con sus fechas, sus días y sus productos.

   Tipos:
     pegadora  1 bolsa de pegamento de 25 kg de regalo cada N m² (la "Promo
               Pegadora", unas 3 veces al año). Nunca se nombra el modelo.
     cuotas    N cuotas sin interés con ciertos bancos o tarjetas
     otra      cualquier otra ("15% OFF", "envío sin cargo"...)

   Se administran desde el panel del catálogo (Configuración → Promociones)
   y viven en config/promos = { lista: [...] }: 1 lectura por visita.
   Mientras no se guarde nada en ese formato, se lee la Promo Pegadora del
   formato anterior (config/promoPegadora).

   Uso: <script src="promos.js"></script>  (catalogo.html, producto.html y
   admin/panel-catalogo.html; síncrono, antes del script de la página)

   Fechas obligatorias: la Ley 24.240 (art. 7) pide que una oferta diga
   cuándo empieza y cuándo termina, y la oferta obliga mientras se difunde.
   Por eso, al vencer, cada promo se apaga sola.

   Dos niveles:
     vigente  aplica hoy: prendida, entre sus fechas y, si tiene días, hoy es
              uno de ellos. Badges, líneas de WhatsApp/PDF, regalo en la calculadora.
     visible  vigente, o una de días puntuales con "avisar los otros días":
              banner, franja y filtro, aclarando cuándo vale (sin badges).
   ════════════════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  const DOC = 'promos';
  const DOC_LEGADO = 'promoPegadora';
  const CACHE_KEY = 'rosso_promos';
  const SEP = ' › ';

  const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio',
    'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
  const DIAS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
  const DIAS_PL = ['domingos', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábados'];

  const TIPOS = {
    pegadora: { nombre: 'Pegamento de regalo', icono: 'fa-gift', emoji: '🎁' },
    cuotas: { nombre: 'Cuotas sin interés', icono: 'fa-credit-card', emoji: '💳' },
    otra: { nombre: 'Otra promoción', icono: 'fa-tag', emoji: '🏷️' }
  };

  const ALCANCE_PEGADORA = ['Pisos y Revestimientos › Cerámicos', 'Pisos y Revestimientos › Porcelanatos'];
  const reglaPegadora = n =>
    `Por cada ${fmtM2(n)} m² de cerámica o porcelanato te regalamos una bolsa de pegamento de 25 kg.`;

  let lista = [];

  /* ── Datos ─────────────────────────────────────────────────── */
  function texto(v, def) {
    const s = typeof v === 'string' ? v.trim() : '';
    return s || def;
  }

  function fechaISO(s) {
    return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '';
  }

  function normalizar(d) {
    d = d || {};
    // El formato anterior no tenía tipo: era la Pegadora
    const tipo = TIPOS[d.tipo] ? d.tipo : 'pegadora';
    let dias = Array.isArray(d.dias)
      ? [...new Set(d.dias.map(Number).filter(n => Number.isInteger(n) && n >= 0 && n <= 6))].sort((a, b) => a - b)
      : [];
    if (dias.length === 7) dias = [];   // todos los días = sin restricción

    const c = {
      id: texto(d.id, tipo),
      tipo,
      activo: d.activo === true,
      nombre: texto(d.nombre, tipo === 'pegadora' ? 'Promo Pegadora' : tipo === 'cuotas' ? 'Cuotas sin interés' : 'Promoción'),
      badge: texto(d.badge, ''),        // vacío = automático (badgeTexto)
      titulo: texto(d.titulo, ''),      // vacío = automático (tituloTexto)
      condiciones: texto(d.condiciones, ''),
      desde: fechaISO(d.desde),         // desde las 00:00
      hasta: fechaISO(d.hasta),         // hasta las 23:59
      dias,                             // 0 = domingo … 6 = sábado; [] = todos
      avisarDias: d.avisarDias === true,
      todo: d.todo === true,            // todo el catálogo
      // "Categoría › Subcategoría" (o solo "Categoría" para toda la categoría)
      alcance: Array.isArray(d.alcance) ? d.alcance.filter(x => typeof x === 'string' && x) : [],
      excluidos: Array.isArray(d.excluidos) ? [...new Set(d.excluidos.map(String).filter(Boolean))] : []
    };
    if (tipo === 'pegadora') {
      const m2 = Number(d.m2PorBolsa);
      c.m2PorBolsa = m2 > 0 ? m2 : 8;
    } else if (tipo === 'cuotas') {
      const n = parseInt(d.cuotas, 10);
      c.cuotas = n >= 2 ? n : 6;
      c.medios = texto(d.medios, '').replace(/^con\s+/i, '');
    } else {
      c.destacado = texto(d.destacado, '');   // talón: "15% OFF"
      c.detalle = texto(d.detalle, '');       // talón: "pagando en efectivo"
    }
    return c;
  }

  function normalizarLista(arr) {
    const vistos = new Set();
    return (Array.isArray(arr) ? arr : []).map(normalizar).map(c => {
      let id = c.id, i = 2;
      while (vistos.has(id)) id = `${c.id}-${i++}`;
      vistos.add(id);
      return id === c.id ? c : { ...c, id };
    });
  }

  // Promo nueva con textos de arranque (el panel la abre apagada)
  function nueva(tipo) {
    if (tipo === 'pegadora') {
      return normalizar({
        tipo, nombre: 'Promo Pegadora', m2PorBolsa: 8, badge: 'Pegamento de regalo',
        condiciones: `${reglaPegadora(8)} En todas las sucursales y en pedidos por WhatsApp.`,
        alcance: ALCANCE_PEGADORA.slice()
      });
    }
    if (tipo === 'cuotas') {
      return normalizar({
        tipo, nombre: 'Cuotas sin interés', cuotas: 6, todo: true,
        condiciones: 'En todas las sucursales. CFT: 0% · TNA: 0% · TEA: 0%.'
      });
    }
    return normalizar({ tipo: 'otra', nombre: 'Promoción' });
  }

  /* ── Fechas ────────────────────────────────────────────────── */
  // 'YYYY-MM-DD' en hora local (los clientes están en Argentina)
  function fecha(s, finDelDia) {
    if (!fechaISO(s)) return null;
    const [y, m, d] = s.split('-').map(Number);
    return finDelDia ? new Date(y, m - 1, d, 23, 59, 59, 999) : new Date(y, m - 1, d, 0, 0, 0, 0);
  }

  function enFechas(c, ahora) {
    const ini = fecha(c.desde, false);
    const fin = fecha(c.hasta, true);
    return !!(ini && fin) && ahora >= ini && ahora <= fin;
  }

  const tocaDia = (c, d) => !c.dias.length || c.dias.includes(d.getDay());

  function vigenteCon(c, ahora = new Date()) {
    return !!c && c.activo && enFechas(c, ahora) && tocaDia(c, ahora);
  }

  // Próximo día (después de hoy) en que vale, sin pasarse de la fecha de fin
  function proximoDiaCon(c, ahora = new Date()) {
    const ini = fecha(c && c.desde, false);
    const fin = fecha(c && c.hasta, true);
    if (!ini || !fin) return null;
    for (let i = 1; i <= 7; i++) {
      const d = new Date(ahora.getFullYear(), ahora.getMonth(), ahora.getDate() + i);
      if (d > fin) return null;
      if (d >= ini && tocaDia(c, d)) return d;
    }
    return null;
  }

  function visibleCon(c, ahora = new Date()) {
    if (vigenteCon(c, ahora)) return true;
    return !!c && c.activo && c.avisarDias && c.dias.length > 0 &&
      enFechas(c, ahora) && !!proximoDiaCon(c, ahora);
  }

  // Estado legible para el panel
  function estadoCon(c, ahora = new Date()) {
    if (!c || !c.activo) return { codigo: 'apagada', corto: 'Apagada', texto: 'Apagada: no se muestra en el catálogo.' };
    const ini = fecha(c.desde, false);
    const fin = fecha(c.hasta, true);
    if (!ini || !fin) return { codigo: 'sin-fechas', corto: 'Sin fechas', texto: 'Faltan las fechas: sin fechas no se muestra.' };
    if (fin < ini) return { codigo: 'sin-fechas', corto: 'Fechas al revés', texto: 'La fecha de fin es anterior a la de inicio.' };
    if (ahora < ini) return { codigo: 'programada', corto: 'Programada', texto: `Programada: arranca el ${fechaLarga(c.desde)}.` };
    if (ahora > fin) return { codigo: 'vencida', corto: 'Vencida', texto: `Vencida el ${fechaLarga(c.hasta)}: ya no se muestra.` };
    if (!tocaDia(c, ahora)) {
      const prox = proximoDiaCon(c, ahora);
      if (!prox) return { codigo: 'vencida', corto: 'Terminada', texto: `Ya no quedan ${diasPlural(c)} antes del ${fechaLarga(c.hasta)}: no se muestra.` };
      return {
        codigo: 'hoy-no', corto: 'Hoy no aplica',
        texto: `En curso, pero hoy no aplica: vale ${diasTexto(c)}. ` +
          (c.avisarDias ? `Hoy se muestra avisando que vale el ${diaLargo(prox)}.` : `Vuelve a mostrarse el ${diaLargo(prox)}.`)
      };
    }
    const dias = c.dias.length ? `, ${diasTexto(c)}` : '';
    return { codigo: 'en-curso', corto: 'En curso', texto: `En curso hasta el ${fechaLarga(c.hasta)}${dias}.` };
  }

  // Acepta productos del catálogo ({categoria, subcategoria, sku}) y los
  // ítems de la lista de pedido, que guardan "Categoría › Subcategoría" en .cat
  function aplicaCon(c, p) {
    if (!c || !p) return false;
    if (p.sku != null && c.excluidos.includes(String(p.sku))) return false;
    if (c.todo) return true;
    let cat = p.categoria;
    let sub = p.subcategoria;
    if (cat == null && typeof p.cat === 'string') {
      const partes = p.cat.split(SEP);
      cat = partes[0];
      sub = partes[1];
    }
    if (!cat) return false;
    return c.alcance.includes(cat) || (!!sub && c.alcance.includes(cat + SEP + sub));
  }

  function regalosCon(c, m2) {
    const n = Number(c && c.m2PorBolsa) || 8;
    if (!(m2 > 0)) return 0;
    return Math.floor((m2 + 1e-9) / n);
  }

  /* ── Textos ────────────────────────────────────────────────── */
  function fmtM2(n) {
    return (Math.round(n * 10) / 10).toLocaleString('es-AR');
  }

  function fechaLarga(s) {
    const d = fecha(s, false);
    return d ? `${d.getDate()} de ${MESES[d.getMonth()]}` : '';
  }

  const diaLargo = d => `${DIAS[d.getDay()]} ${d.getDate()} de ${MESES[d.getMonth()]}`;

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

  // Lunes primero: "lunes, miércoles y viernes", "sábados y domingos"
  function diasPlural(c) {
    const ds = (c && c.dias || []).slice().sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7)).map(d => DIAS_PL[d]);
    if (!ds.length) return '';
    return ds.length === 1 ? ds[0] : `${ds.slice(0, -1).join(', ')} y ${ds[ds.length - 1]}`;
  }

  const diasTexto = c => (c && c.dias && c.dias.length ? `los ${diasPlural(c)}` : '');
  const diasFrase = c => (c.dias.length ? `Solo ${diasTexto(c)}.` : '');
  const punto = s => (s && !/[.!?…]$/.test(s) ? `${s}.` : s);
  const unir = partes => partes.filter(Boolean).join(' ');

  function badgeTexto(c) {
    if (c.badge) return c.badge;
    if (c.tipo === 'pegadora') return 'Pegamento de regalo';
    if (c.tipo === 'cuotas') return `${c.cuotas} cuotas sin interés`;
    return c.destacado || c.nombre;
  }

  function tituloTexto(c) {
    if (c.titulo) return c.titulo;
    if (c.tipo === 'pegadora') return `Cada ${fmtM2(c.m2PorBolsa)} m² de cerámica o porcelanato, tu pegamento va de regalo`;
    if (c.tipo === 'cuotas') {
      return c.todo && !c.excluidos.length
        ? `${c.cuotas} cuotas sin interés en todo el catálogo`
        : `Pagá en ${c.cuotas} cuotas sin interés`;
    }
    return unir([c.destacado, c.detalle]) || c.nombre;
  }

  // Lo que se lleva el cliente, en una frase (franja, PDF, mail)
  function resumenCon(c) {
    if (c.tipo === 'pegadora') return unir([c.condiciones || reglaPegadora(c.m2PorBolsa), diasFrase(c)]);
    if (c.tipo === 'cuotas') {
      return unir([`${c.cuotas} cuotas sin interés${c.medios ? ` con ${c.medios}` : ''}.`, diasFrase(c), c.condiciones]);
    }
    return unir([punto(tituloTexto(c)), diasFrase(c), c.condiciones]);
  }

  // Letra chica del banner: lo que no dicen ya el talón y el titular
  function letraChicaCon(c) {
    let cond = c.condiciones;
    if (c.tipo === 'pegadora') {
      // Si arrancan con la frase de fábrica, no la repetimos
      const regla = reglaPegadora(c.m2PorBolsa);
      if (cond.startsWith(regla)) cond = cond.slice(regla.length).trim();
    }
    const medios = c.tipo === 'cuotas' && c.medios ? `Con ${c.medios}.` : '';
    return unir([medios, diasFrase(c), cond, vigenciaCon(c)]);
  }

  // Chip del banner: cuánto falta, o cuándo vale si hoy no aplica
  function chipCon(c, ahora = new Date()) {
    if (!vigenteCon(c, ahora)) {
      const prox = visibleCon(c, ahora) ? proximoDiaCon(c, ahora) : null;
      return prox ? { icono: 'fa-regular fa-calendar', texto: `Vale el ${diaLargo(prox)}` } : null;
    }
    if (c.dias.length) {
      return proximoDiaCon(c, ahora)
        ? { icono: 'fa-regular fa-clock', texto: `¡Hoy ${DIAS[ahora.getDay()]}, aprovechala!` }
        : { icono: 'fa-regular fa-clock', texto: '¡Último día!' };
    }
    const q = quedanCon(c, ahora);
    return q ? { icono: 'fa-regular fa-clock', texto: q } : null;
  }

  // Para el mensaje de WhatsApp / mail. Acepta una promo o varias.
  function lineaWhatsApp(cs) {
    cs = (Array.isArray(cs) ? cs : [cs]).filter(Boolean);
    if (!cs.length) return '';
    const partes = cs.map(c => {
      const nombre = /^promo/i.test(c.nombre) ? c.nombre : `promo ${c.nombre}`;
      const extra = c.tipo === 'cuotas' && !/cuota/i.test(c.nombre) ? ` (${c.cuotas} cuotas sin interés)` : '';
      return `la ${nombre}${extra} ${TIPOS[c.tipo].emoji}`;
    });
    const todas = partes.length === 1 ? partes[0] : `${partes.slice(0, -1).join(', ')} y ${partes[partes.length - 1]}`;
    return `Quiero aprovechar ${todas}`;
  }

  // Sin emoji: va al PDF (helvetica no los tiene)
  const lineaTexto = c => `${c.nombre}: ${unir([resumenCon(c), vigenciaCon(c)])}`;

  /* ── HTML ──────────────────────────────────────────────────── */
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  const clases = (base, mods) =>
    String(mods || '').split(/\s+/).filter(Boolean).map(m => ` ${base}--${m}`).join('');

  function badgeHTML(c) {
    return `<span class="promo-badge" title="${esc(c.nombre)}"><i class="fa-solid ${TIPOS[c.tipo].icono}"></i><span>${esc(badgeTexto(c))}</span></span>`;
  }

  // Pila de badges de un producto: promos vigentes hoy, con productos puntuales
  // (las de todo el catálogo no marcan tarjetas: estarían en todas).
  // mods: '' | 'bajo' (debajo de otro badge) | 'inline' (en la ficha)
  function badgesHTML(p, mods) {
    const cs = lista.filter(c => !c.todo && vigenteCon(c) && aplicaCon(c, p));
    if (!cs.length) return '';
    return `<div class="promo-badges${clases('promo-badges', mods)}">${cs.map(badgeHTML).join('')}</div>`;
  }

  function franjaHTML(c, ahora = new Date()) {
    const vig = vigenciaCon(c);
    let aviso = '';
    if (c.dias.length && !tocaDia(c, ahora)) {
      const prox = proximoDiaCon(c, ahora);
      if (prox) aviso = `Hoy no aplica: vale el ${diaLargo(prox)}.`;
    }
    return `
      <div class="promo-strip promo-strip--${c.tipo}" role="note">
        <div class="promo-strip-ico"><i class="fa-solid ${TIPOS[c.tipo].icono}"></i></div>
        <div class="promo-strip-txt">
          <strong>${esc(c.nombre)}</strong>
          <span>${esc(resumenCon(c))}</span>
          ${vig ? `<small>${esc(vig)}</small>` : ''}
          ${aviso ? `<small class="promo-strip-aviso">${esc(aviso)}</small>` : ''}
        </div>
      </div>`;
  }

  function talonCon(c) {
    if (c.tipo === 'pegadora') return { grande: 'GRATIS', chico: '1 bolsa de pegamento <br>de 25 kg' };
    if (c.tipo === 'cuotas') return { grande: String(c.cuotas), chico: 'cuotas <br>sin interés', num: true };
    return { grande: c.destacado || 'PROMO', chico: esc(c.detalle) };
  }

  // Cupón del banner. cta: HTML del botón (lo pone la página que lo usa)
  function cuponHTML(c, cta = '', ahora = new Date()) {
    const t = talonCon(c);
    const mod = t.num ? ' pb-grande--num' : t.grande.length > 7 ? ' pb-grande--largo' : '';
    const letra = letraChicaCon(c);
    const chip = chipCon(c, ahora);
    return `
      <div class="pb-cupon pb-cupon--${c.tipo}">
        <div class="pb-talon">
          <i class="fa-solid ${TIPOS[c.tipo].icono}"></i>
          <div>
            <div class="pb-grande${mod}">${esc(t.grande)}</div>
            ${t.chico ? `<span>${t.chico}</span>` : ''}
          </div>
        </div>
        <div class="pb-cuerpo">
          <div class="pb-txt">
            <div class="pb-eyebrow">${esc(c.nombre)}</div>
            <div class="pb-titulo">${esc(tituloTexto(c))}</div>
            ${letra ? `<p class="pb-cond">${esc(letra)}</p>` : ''}
            ${chip ? `<span class="pb-quedan"><i class="${chip.icono}"></i> ${esc(chip.texto)}</span>` : ''}
          </div>
          ${cta}
        </div>
      </div>`;
  }

  /* ── Estilos (catálogo, ficha y vista previa del panel) ─────── */
  function inyectarEstilos() {
    if (document.getElementById('rosso-promos-css')) return;
    const css = `
      /* Badges: una pila, una pastilla por promo */
      .promo-badges{position:absolute;top:8px;left:8px;z-index:3;display:flex;flex-direction:column;align-items:flex-start;
        gap:4px;max-width:calc(100% - 16px);pointer-events:none}
      .promo-badges--bajo{top:38px}
      .promo-badges--inline{position:static;flex-direction:row;flex-wrap:wrap;max-width:none;gap:8px}
      .promo-badge{display:inline-flex;align-items:center;gap:5px;max-width:100%;background:#272e68;color:#fff;
        font-size:.62rem;font-weight:800;letter-spacing:.04em;text-transform:uppercase;padding:4px 9px;border-radius:999px;
        box-shadow:0 2px 8px rgba(39,46,104,.35);white-space:nowrap;line-height:1.3}
      .promo-badge i{color:#ffa37f;font-size:.7rem;flex-shrink:0}
      .promo-badge>span{overflow:hidden;text-overflow:ellipsis}
      .promo-badges--inline .promo-badge{font-size:.68rem;padding:4px 12px;box-shadow:none}
      @media (max-width:600px){
        /* Tarjetas de a dos: letra más chica y, si igual no entra, dos renglones en vez de cortar */
        .promo-badges{top:6px;left:6px;max-width:calc(100% - 12px);gap:3px}
        .promo-badges--bajo{top:34px}
        .promo-badges--inline{max-width:none;gap:6px}
        .promo-badge{font-size:.56rem;letter-spacing:.01em;padding:3px 7px;gap:4px;white-space:normal;border-radius:9px}
        .promo-badge>span{overflow:visible;text-overflow:clip}
        .promo-badges--inline .promo-badge{font-size:.66rem;padding:4px 10px;border-radius:999px}
      }

      /* Franja de condiciones (modal y ficha) */
      .promo-strip{display:flex;gap:12px;align-items:flex-start;background:#fff7ed;border:1px solid #fed7aa;
        border-radius:12px;padding:12px 14px;margin:0 0 16px;text-align:left}
      .promo-strip+.promo-strip{margin-top:-6px}
      .promo-strip-ico{flex-shrink:0;width:34px;height:34px;border-radius:50%;background:#ec6434;color:#fff;
        display:flex;align-items:center;justify-content:center;font-size:.9rem}
      .promo-strip--cuotas .promo-strip-ico{background:#272e68}
      .promo-strip-txt{display:flex;flex-direction:column;gap:3px;min-width:0}
      .promo-strip-txt strong{color:#272e68;font-size:.9rem;font-weight:800}
      .promo-strip-txt span{color:#374151;font-size:.84rem;line-height:1.45}
      .promo-strip-txt small{color:#9a3412;font-size:.76rem;font-weight:600}
      .promo-strip-txt small.promo-strip-aviso{color:#1d4ed8}

      /* Banner tipo cupón. Es un contenedor: el cupón se acomoda al ancho que
         tiene (no al de la pantalla), así anda igual con o sin sidebar. */
      .promo-banner{container:promo / inline-size;margin-bottom:18px}
      .pb-rot{display:grid}
      .pb-slide{grid-area:1/1;display:flex;flex-direction:column;transition:opacity .5s ease,visibility .5s}
      .pb-slide:not(.on){opacity:0;visibility:hidden}
      .pb-slide>.pb-cupon{flex:1}
      .pb-cupon{position:relative;display:flex;border-radius:16px;overflow:hidden;color:#fff;
        background:linear-gradient(120deg,#e4572a 0%,#ec6434 45%,#ff8a5c 100%);box-shadow:0 12px 28px rgba(236,100,52,.3)}
      .pb-cupon--cuotas{background:linear-gradient(120deg,#1f244f 0%,#272e68 50%,#3a4592 100%);box-shadow:0 12px 28px rgba(39,46,104,.3)}
      /* Talón troquelado */
      .pb-talon{position:relative;flex-shrink:0;width:190px;padding:20px 18px;display:flex;flex-direction:column;
        align-items:center;justify-content:center;gap:2px;text-align:center;background:rgba(255,255,255,.12);
        border-right:2px dashed rgba(255,255,255,.55)}
      /* Muescas: círculos del color del fondo de la página */
      .pb-talon::before,.pb-talon::after{content:'';position:absolute;right:-13px;width:24px;height:24px;border-radius:50%;
        background:var(--pb-muesca,var(--bg,#f9fafb))}
      .pb-talon::before{top:-12px}
      .pb-talon::after{bottom:-12px}
      .pb-talon i{font-size:1.5rem;margin-bottom:6px;animation:pb-wiggle 3s ease-in-out infinite;transform-origin:50% 70%}
      .pb-grande{font-size:2.1rem;font-weight:900;letter-spacing:.02em;line-height:1;text-shadow:0 2px 0 rgba(0,0,0,.08)}
      .pb-grande--num{font-size:3.2rem}
      .pb-grande--largo{font-size:1.45rem}
      .pb-cupon--cuotas .pb-talon i,.pb-cupon--cuotas .pb-grande{color:#ffa37f}
      .pb-talon span{display:block;font-size:.78rem;font-weight:700;line-height:1.25}
      @keyframes pb-wiggle{0%,80%,100%{transform:rotate(0)}84%{transform:rotate(-14deg)}88%{transform:rotate(12deg)}
        92%{transform:rotate(-8deg)}96%{transform:rotate(4deg)}}
      .pb-cuerpo{flex:1;min-width:0;padding:20px 24px;display:flex;align-items:center;gap:20px}
      .pb-txt{flex:1;min-width:0}
      .pb-eyebrow{font-size:.7rem;font-weight:800;letter-spacing:.1em;text-transform:uppercase;opacity:.9;margin-bottom:4px}
      .pb-titulo{font-size:1.5rem;font-weight:900;line-height:1.15;margin-bottom:6px}
      .pb-cond{font-size:.82rem;line-height:1.45;color:rgba(255,255,255,.92);margin:0}
      .pb-quedan{display:inline-flex;align-items:center;gap:6px;margin-top:8px;font-size:.74rem;font-weight:700;
        background:rgba(0,0,0,.14);padding:4px 10px;border-radius:999px}
      .pb-cta{flex-shrink:0;display:inline-flex;align-items:center;justify-content:center;gap:8px;background:#fff;color:#ec6434;
        border:1.5px solid #fff;border-radius:999px;padding:11px 20px;font-family:inherit;font-size:.86rem;font-weight:800;
        white-space:nowrap;cursor:pointer;box-shadow:0 6px 14px rgba(0,0,0,.12);transition:transform .15s,box-shadow .15s,background .15s}
      .pb-cupon--cuotas .pb-cta{color:#272e68}
      .pb-cta:hover{transform:translateY(-1px);box-shadow:0 10px 20px rgba(0,0,0,.16)}
      .pb-cta:active{transform:scale(.97)}
      /* Con el filtro de la promo activo: botón secundario para volver a todo */
      .pb-cta.ghost,.pb-cupon--cuotas .pb-cta.ghost{background:rgba(255,255,255,.16);color:#fff;border-color:rgba(255,255,255,.7);box-shadow:none}
      .pb-cta.ghost:hover{background:rgba(255,255,255,.26)}
      /* Puntos para pasar de una promo a otra */
      .pb-dots{display:flex;justify-content:center;gap:2px;margin-top:6px}
      .pb-dot{width:28px;height:20px;padding:0;border:0;background:none;cursor:pointer;display:flex;align-items:center;justify-content:center}
      .pb-dot::before{content:'';width:8px;height:8px;border-radius:999px;background:#d1d5db;transition:width .25s,background .25s}
      .pb-dot.on::before{width:22px;background:#ec6434}
      .pb-dot:focus-visible{outline:2px solid #272e68;outline-offset:1px;border-radius:6px}
      /* Mediano (tablet, notebook chica): el botón baja debajo del texto */
      @container promo (max-width:820px){
        .pb-cuerpo{flex-direction:column;align-items:flex-start;justify-content:center;gap:14px}
        .pb-titulo{font-size:1.3rem}
      }
      /* Angosto (celular): el talón pasa arriba y el troquel queda horizontal */
      @container promo (max-width:540px){
        .pb-cupon{flex-direction:column}
        .pb-talon{width:auto;flex-direction:row;gap:12px;padding:14px 16px;text-align:left;border-right:none;
          border-bottom:2px dashed rgba(255,255,255,.55)}
        .pb-cupon--cuotas .pb-talon>div{display:flex;align-items:center;gap:10px}
        .pb-talon i{margin:0}
        .pb-talon br{display:none}
        .pb-talon::before,.pb-talon::after{top:auto;right:auto;bottom:-12px}
        .pb-talon::before{left:-12px}
        .pb-talon::after{right:-12px}
        .pb-grande{font-size:1.6rem}
        .pb-grande--num{font-size:2.2rem}
        .pb-grande--largo{font-size:1.3rem}
        .pb-cuerpo{align-items:stretch;padding:16px 18px 18px}
        .pb-titulo{font-size:1.22rem}
        .pb-quedan{align-self:flex-start}
      }
      @media (prefers-reduced-motion:reduce){
        .pb-talon i{animation:none}
        .pb-slide{transition:none}
      }
    `;
    const st = document.createElement('style');
    st.id = 'rosso-promos-css';
    st.textContent = css;
    (document.head || document.documentElement).appendChild(st);
  }

  /* ── Carga ─────────────────────────────────────────────────── */
  // Caché local: pinta las promos al instante en la próxima visita. Como la
  // vigencia se calcula con la fecha de hoy, una caché vieja nunca muestra
  // una promo vencida.
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (raw) lista = normalizarLista(JSON.parse(raw));
    localStorage.removeItem('rosso_promo_pegadora');   // caché del formato anterior
  } catch (e) { /* modo privado o caché corrupta */ }

  // { lista, formato: 'nuevo' | 'legado' | 'vacio' }
  async function leer(db) {
    const doc = await db.collection('config').doc(DOC).get();
    if (doc.exists) return { lista: normalizarLista((doc.data() || {}).lista), formato: 'nuevo' };
    // Todavía no se guardó nada en el formato nuevo: la Pegadora del anterior
    const viejo = await db.collection('config').doc(DOC_LEGADO).get();
    if (!viejo.exists) return { lista: [], formato: 'vacio' };
    return { lista: [normalizar({ ...viejo.data(), id: 'pegadora', tipo: 'pegadora' })], formato: 'legado' };
  }

  async function cargar(db) {
    try {
      lista = (await leer(db)).lista;
      try {
        if (lista.length) localStorage.setItem(CACHE_KEY, JSON.stringify(lista));
        else localStorage.removeItem(CACHE_KEY);
      } catch (e) { /* no crítico */ }
    } catch (e) {
      console.warn('Promos: no se pudo leer la configuración; uso la caché.', e);
    }
    return lista;
  }

  inyectarEstilos();

  const vigentes = (ahora) => lista.filter(c => vigenteCon(c, ahora));
  const visibles = (ahora) => lista.filter(c => visibleCon(c, ahora));

  window.RossoPromos = {
    DOC, TIPOS,
    cargar, leer,
    get lista() { return lista; },
    vigentes, visibles,
    porId: id => lista.find(c => c.id === id) || null,
    // De un producto (o ítem de la lista con .cat)
    vigentesPara: p => vigentes().filter(c => aplicaCon(c, p)),
    visiblesPara: p => visibles().filter(c => aplicaCon(c, p)),
    pegadoraPara: p => vigentes().find(c => c.tipo === 'pegadora' && aplicaCon(c, p)) || null,
    badgesHTML, badgeHTML, franjaHTML, cuponHTML,
    lineaWhatsApp, lineaTexto,
    // Funciones puras para el panel (trabajan sobre un borrador)
    nueva, normalizar, normalizarLista, aplicaCon, vigenteCon, visibleCon, estadoCon, proximoDiaCon,
    vigenciaCon, diasTexto, regalosCon, badgeTexto, tituloTexto, resumenCon, reglaPegadora,
    esc, fmtM2
  };
})();
