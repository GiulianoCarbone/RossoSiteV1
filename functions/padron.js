/**
 * Padrón de alícuotas de Ingresos Brutos — piezas puras de `consultarPadron`.
 * ─────────────────────────────────────────────────────────────────────────
 * Cómo está guardado (lo escribe el panel admin, sección "Padrón de alícuotas"):
 *
 *   padron/{AAAA-MM}                     meta del mes: { periodo, inicio, fin,
 *                                        filas, estado, version, ... }
 *   padron/{AAAA-MM}/baldes/{000..999}   { d: "cuit\ttipo\talicuota\tcontribuyente\n..." }
 *
 * Cada contribuyente va al balde de los ÚLTIMOS 3 DÍGITOS de su CUIT: unos 92
 * por documento (~4 KB). Una consulta lee UN documento chico, nunca el padrón
 * entero. Si alguna fila trae una vigencia distinta a la del mes, la línea
 * suma dos campos más: "\tinicio\tfin" (AAAAMMDD).
 *
 * `inicio` y `fin` son números AAAAMMDD, igual que en el Excel de la DGR.
 * ─────────────────────────────────────────────────────────────────────────
 */

const soloDigitos = (v) => String(v == null ? '' : v).replace(/\D/g, '');

// Balde de un CUIT: sus últimos 3 dígitos ("000" a "999").
const balde = (cuit) => cuit.slice(-3);

// Dígito verificador de CUIT/CUIL (módulo 11, pesos 5432765432).
function cuitValido(cuit) {
  if (!/^\d{11}$/.test(cuit)) return false;
  const pesos = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
  let suma = 0;
  for (let i = 0; i < 10; i++) suma += Number(cuit[i]) * pesos[i];
  let dv = 11 - (suma % 11);
  if (dv === 11) dv = 0;
  else if (dv === 10) dv = 9;
  return dv === Number(cuit[10]);
}

// Fecha de hoy en Argentina como AAAAMMDD. El servidor corre en UTC: sin la
// zona horaria, de 21 a 24 h el padrón del mes nuevo arrancaría un día antes.
function hoyAR(ahora = new Date()) {
  const s = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Argentina/Buenos_Aires',
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(ahora);                        // "2026-12-11"
  return Number(s.replace(/-/g, ''));
}

// Padrón que rige hoy: el último publicado completo cuya vigencia ya empezó.
// Uno subido por adelantado (el del mes que viene) espera su fecha; si el día
// 1 todavía no se subió el nuevo, sigue el anterior (el front avisa "vencido").
function elegirPeriodo(metas, hoy) {
  return metas
    .filter((m) => m && m.estado === 'listo' && Number(m.inicio) <= hoy)
    .sort((a, b) => Number(b.inicio) - Number(a.inicio))[0] || null;
}

// Texto de un balde → Map(cuit → contribuyente).
function parsearBalde(texto) {
  const mapa = new Map();
  if (!texto) return mapa;
  for (const linea of String(texto).split('\n')) {
    if (!linea) continue;
    const [cuit, tipo, alicuota, contribuyente, inicio, fin] = linea.split('\t');
    const fila = { cuit, tipo, alicuota: Number(alicuota), contribuyente };
    if (inicio && fin) { fila.inicio = Number(inicio); fila.fin = Number(fin); }
    mapa.set(cuit, fila);
  }
  return mapa;
}

module.exports = { soloDigitos, balde, cuitValido, hoyAR, elegirPeriodo, parsearBalde };
