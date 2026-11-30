// ════════════════════════════════════════════════════════════════════════════
// Vendas por dia já fechadas, guardadas no Firebase (o ML só é consultado uma vez por dia fechado).
//   /ml_dia_agg/{user_id}/{AAAA-MM-DD}  { revenue, orders, units, products:{...}, em }   (completo, por produto)
//   /ml_dia_tot/{user_id}/{AAAA-MM-DD}  { r, o, u }                                       (leve: o OPS lê direto)
// Preenchido de madrugada (cron) e também quando alguém pede um período (ml-vendas).
// ════════════════════════════════════════════════════════════════════════════
import { esperar, emParalelo } from "./ofertas-ml-core.js";

export const diaBRT = ms => new Date(ms - 3 * 3600e3).toISOString().slice(0, 10);
export const proxDia = d => { const x = new Date(d + "T12:00:00Z"); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10); };

async function pedirPagina(token, uid, de, ate, offset) {
  for (let t = 0; t < 4; t++) {
    try {
      const r = await fetch(`https://api.mercadolibre.com/orders/search?seller=${uid}&order.date_created.from=${encodeURIComponent(de)}&order.date_created.to=${encodeURIComponent(ate)}&limit=50&offset=${offset}&sort=date_asc`,
        { headers: { Authorization: `Bearer ${token}` } });
      if (r.status === 429 || r.status >= 500) { await esperar(600 * (t + 1)); continue; }
      return await r.json();
    } catch (e) { await esperar(400); }
  }
  return null;
}

// Todos os pedidos de uma janela (null se alguma página falhar)
export async function pedidosDaJanela(token, uid, de, ate) {
  const p0 = await pedirPagina(token, uid, de, ate, 0);
  if (!p0) return null;
  const total = Math.min(p0.paging?.total || 0, 10000);
  const offs = []; for (let o = 50; o < total; o += 50) offs.push(o);
  const out = [...(p0.results || [])]; let falhou = false;
  await emParalelo(offs, 5, async o => { const d = await pedirPagina(token, uid, de, ate, o); if (!d) falhou = true; else out.push(...(d.results || [])); });
  return falhou ? null : out;
}

export function agregar(pedidos) {
  const a = { revenue: 0, orders: 0, units: 0, products: {} };
  for (const order of pedidos) {
    if (order.status === "cancelled") continue;
    a.orders++; a.revenue += order.total_amount || 0;
    for (const item of order.order_items || []) {
      const key = String(item.item?.id || item.item?.title || "unknown").replace(/[.#$/\[\]]/g, "_");
      const pr = a.products[key] = a.products[key] || { id: item.item?.id || null, title: item.item?.title || "—", sku: item.item?.seller_sku || "—", qty: 0, revenue: 0, unitPrice: item.unit_price || 0 };
      const qty = item.quantity || 0;
      pr.qty += qty; pr.revenue += (item.unit_price || 0) * qty; a.units += qty;
    }
  }
  a.revenue = Math.round(a.revenue * 100) / 100;
  return a;
}

export async function salvarDia(db, uid, d, a) {
  await db.ref().update({
    [`ml_dia_agg/${uid}/${d}`]: { ...a, em: Date.now() },
    [`ml_dia_tot/${uid}/${d}`]: { r: a.revenue, o: a.orders, u: a.units },
  });
}

// Preenche os dias fechados (antes de hoje) que faltam, do mais recente pro mais antigo, até o prazo.
// Dias que já têm o completo (ml_dia_agg) mas não o leve (ml_dia_tot) são copiados sem ir ao ML.
export async function preencherDias(db, token, uid, desde, prazoMs) {
  const inicio = Date.now(), hoje = diaBRT(Date.now());
  const dias = []; for (let d = desde; d < hoje && dias.length < 400; d = proxDia(d)) dias.push(d);
  const tot = (await db.ref(`ml_dia_tot/${uid}`).once("value")).val() || {};
  const r = { copiados: 0, buscados: 0, falhas: 0, faltam: 0 };
  const faltam = dias.filter(d => !tot[d]).reverse();
  await emParalelo(faltam, 3, async d => {
    if (Date.now() - inicio > prazoMs) { r.faltam++; return; }
    // já tem o completo (de um pedido de período anterior): só copia o leve, sem ir ao ML
    const a0 = (await db.ref(`ml_dia_agg/${uid}/${d}`).once("value")).val();
    if (a0) { await db.ref(`ml_dia_tot/${uid}/${d}`).set({ r: a0.revenue || 0, o: a0.orders || 0, u: a0.units || 0 }); r.copiados++; return; }
    const peds = await pedidosDaJanela(token, uid, `${d}T00:00:00.000-03:00`, `${d}T23:59:59.000-03:00`);
    if (!peds) { r.falhas++; return; }
    await salvarDia(db, uid, d, agregar(peds)); r.buscados++;
  });
  return r;
}
