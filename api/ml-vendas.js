import { fetch } from "../lib/fb-fetch.js";
import { getDb } from "../lib/firebase-admin.js";

// Ofertas do ML: núcleo em lib/ofertas-ml-core.js (o mesmo arquivo roda na VPS)
import { salvarDia, preencherDias, diaBRT } from "../lib/ml-dia-agg.js";
import { esperar, mlFetch, emParalelo, dadosDoItem, ofertasDoItem, montarOfertasML, gravarOfertas } from "../lib/ofertas-ml-core.js";
import { montarDiaVendas, hojeSP, resumirNota } from "../lib/vendas-painel-core.js";
import { lerRelatorioLiberacoes, COLUNAS_RELATORIO } from "../lib/saldo-mp-core.js";

// Dados de vários anúncios: lotes de 20, um por vez, tentando de novo quando o ML recusa;
// no fim busca um a um os que ainda faltarem. Retorna { item_id: item }.
async function buscarItensML(ids, token, attrs) {
  const out = {}, H = { Authorization: `Bearer ${token}` };
  ids = [...new Set(ids.filter(Boolean))];
  for (let i = 0; i < ids.length; i += 20) {
    const lote = ids.slice(i, i + 20);
    for (let t = 0; t < 4; t++) {
      try {
        const r = await fetch(`https://api.mercadolibre.com/items?ids=${lote.join(",")}&attributes=${attrs}`, { headers: H });
        if (r.status === 429 || r.status >= 500) { await esperar(700 * (t + 1)); continue; }
        const arr = await r.json();
        (Array.isArray(arr) ? arr : []).forEach(e => { const it = e?.body; if (e?.code === 200 && it?.id && it.title) out[it.id] = it; });
        break;
      } catch (e) { await esperar(500); }
    }
  }
  const faltam = ids.filter(id => !out[id]);
  if (faltam.length) await emParalelo(faltam, 3, async id => {
    for (let t = 0; t < 3; t++) {
      try {
        const r = await fetch(`https://api.mercadolibre.com/items/${id}?attributes=${attrs}`, { headers: H });
        if (r.status === 429 || r.status >= 500) { await esperar(800 * (t + 1)); continue; }
        if (r.ok) { const it = await r.json(); if (it?.id && it.title) out[it.id] = it; }
        return;
      } catch (e) { return; }
    }
  });
  if (faltam.length) console.warn(`[itens ML] multiget falhou para ${faltam.length}; individual recuperou ${faltam.filter(id => out[id]).length}`);
  return out;
}

// Token do ML salvo no Firebase, renovado se estiver perto de vencer
async function tokenMLDaConta(conta) {
  const path = conta === "filial" ? "ml_token_filial" : "ml_token";
  const db = getDb();
  const tk = (await db.ref(path).once("value")).val();
  if (!tk?.access_token) throw new Error(`Token ML da ${conta} não encontrado`);
  if (tk.expires_at && Date.now() < tk.expires_at - 10 * 60 * 1000) return tk.access_token;
  if (!tk.refresh_token) return tk.access_token;
  const r = await fetch("https://api.mercadolibre.com/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({ grant_type: "refresh_token", client_id: process.env.ML_CLIENT_ID, client_secret: process.env.ML_CLIENT_SECRET, refresh_token: tk.refresh_token }),
  });
  const d = await r.json();
  if (d.error || !d.access_token) throw new Error(`Falha ao renovar token ML (${conta}): ${d.error || r.status}`);
  await db.ref(path).set({ access_token: d.access_token, refresh_token: d.refresh_token || tk.refresh_token, expires_at: Date.now() + d.expires_in * 1000, user_id: d.user_id || tk.user_id || null, nickname: tk.nickname || null });
  return d.access_token;
}

async function atualizarCatalogoBackground(token, uid, fbUrl) {
  const ids = [];
  // Buscar ativos e pausados
  // search_type=scan: percorre TODOS os anúncios (a busca comum para em 300/1000 e deixava produtos de fora)
  for (const status of ["active", "paused"]) {
    let scroll = null;
    for (let volta = 0; volta < 100; volta++) {
      const url = `https://api.mercadolibre.com/users/${uid}/items/search?status=${status}&search_type=scan&limit=100` + (scroll ? `&scroll_id=${encodeURIComponent(scroll)}` : "");
      const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
      const d = await r.json();
      const batch = d.results || [];
      ids.push(...batch);
      scroll = d.scroll_id;
      if (!batch.length || !scroll) break;
    }
  }
  // Deduplicar IDs
  const idsUnicos = [...new Set(ids)];
  const lotes = [];
  for (let i = 0; i < idsUnicos.length; i += 20) lotes.push(idsUnicos.slice(i, i + 20));
  const resultados = await Promise.all(lotes.map(lote =>
    fetch(`https://api.mercadolibre.com/items?ids=${lote.join(",")}&attributes=id,title,permalink,seller_sku,seller_custom_field,attributes,price,thumbnail,available_quantity,status,catalog_listing`, {
      headers: { Authorization: `Bearer ${token}` },
    }).then(r => r.json()).catch(() => [])
  ));
  const itens = [];
  resultados.flat().forEach(entry => {
    if (entry.code === 200 && entry.body) {
      const b = entry.body;
      // SKU: campo do vendedor ou atributo SELLER_SKU (o seller_sku costuma vir vazio)
      const skuAttr = (b.attributes || []).find(a => a.id === "SELLER_SKU");
      itens.push({ id: b.id, titulo: b.title, sku: b.seller_custom_field || skuAttr?.value_name || b.seller_sku || "", link: b.permalink,
        preco: b.price ?? null, foto: (b.thumbnail || "").replace(/^http:/, "https:"), catalogo: b.catalog_listing === true,
        estoque: b.available_quantity || 0, status: b.status || "active", seller_id: uid });
    }
  });
  await fetch(`${fbUrl}/catalogo_ml/${uid}.json`, {
    method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ itens, atualizado_em: Date.now(), total: itens.length, versao: 3 }),
  });
}

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(200).end();

  // ── Criar anúncio no ML ─────────────────────────────────────────────────
  // ── Teste de sugestão com pergunta manual ──────────────────────────────
  if (req.query.action === 'testar-sugestao' && req.method === 'POST') {
    try {
      const { pergunta, token: tokenP, token_outro: tokenOutro } = { ...req.query, ...req.body };
      if (!pergunta || !tokenP) return res.status(400).json({ erro: 'pergunta e token obrigatorios' });

      async function buscarCatalogoTeste(token) {
        // Buscar ID do usuário primeiro
        const meRes = await fetch('https://api.mercadolibre.com/users/me', { headers: { Authorization: `Bearer ${token}` } });
        const me = await meRes.json();
        if (!me.id) return [];
        const ids = [];
        for (let offset = 0; offset < 200; offset += 50) {
          const r = await fetch(`https://api.mercadolibre.com/users/${me.id}/items/search?status=active&limit=50&offset=${offset}`, { headers: { Authorization: `Bearer ${token}` } });
          const d = await r.json();
          const batch = d.results || [];
          ids.push(...batch);
          if (batch.length < 50) break;
        }
        const itens = [];
        for (let i = 0; i < ids.length; i += 20) {
          const lote = ids.slice(i, i + 20);
          const r = await fetch(`https://api.mercadolibre.com/items?ids=${lote.join(',')}&attributes=id,title,permalink,seller_sku`, { headers: { Authorization: `Bearer ${token}` } });
          const arr = await r.json();
          arr.forEach(entry => { if (entry.code === 200 && entry.body) itens.push({ id: entry.body.id, titulo: entry.body.title, sku: entry.body.seller_sku || '', link: entry.body.permalink }); });
        }
        return itens;
      }

      const promessas = [buscarCatalogoTeste(tokenP)];
      if (tokenOutro) promessas.push(buscarCatalogoTeste(tokenOutro));
      const seen = new Set();
      const catalogo = [];
      (await Promise.all(promessas)).flat().forEach(item => { if (!seen.has(item.id)) { seen.add(item.id); catalogo.push(item); } });

      const claudeRes = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', "x-ops-funcao": "perguntas-teste" },
        body: JSON.stringify({
          model: 'claude-sonnet-4-6', max_tokens: 500,
          system: 'Você é assistente de atendimento da Digoo Brasil. Recebe uma pergunta e o catálogo ativo. Identifique o produto mais adequado e responda com link se encontrar. Retorne APENAS JSON: {"suggested_answer": "resposta", "produto_identificado": {"titulo": "...", "sku": "...", "link": "..."} ou null}',
          messages: [{ role: 'user', content: JSON.stringify({ pergunta, catalogo_anuncios_ativos: catalogo }) }]
        })
      });
      const cd = await claudeRes.json();
      const raw = ((cd.content || []).find(b => b.type === 'text')?.text || '{}').trim().replace(/```json\s*|\s*```/g, '');
      const result = JSON.parse(raw);
      return res.json({ ok: true, pergunta, total_anuncios: catalogo.length, suggested_answer: result.suggested_answer || '', produto_identificado: result.produto_identificado || null });
    } catch (e) {
      return res.status(500).json({ erro: e.message });
    }
  }

  // ── Faturamento YTD: soma pedidos pagos do ano nas duas contas ML ──
  // Exclui pedidos cancelados/devolvidos (order.status !== "paid" já filtra isso,
  // mas também exclui via status "cancelled"). Soma total_amount de cada pedido.
  if (req.query.action === "faturamento-ytd" && req.method === "GET") {
    try {
      const { token: tokenMatriz, token_filial: tokenFilial } = req.query;
      if (!tokenMatriz) return res.status(400).json({ ok: false, error: "token obrigatório" });

      const anoAtual = new Date().getFullYear();
      const dataInicio = `${anoAtual}-01-01T00:00:00.000-00:00`;
      const mesAtual = new Date().getMonth() + 1; // 1-12
      const diaAtual = new Date().getDate();

      async function buscarFaturamentoConta(token, nomeConta) {
        const meRes = await fetch("https://api.mercadolibre.com/users/me", { headers: { Authorization: `Bearer ${token}` } });
        const me = await meRes.json();
        if (!me.id) return { conta: nomeConta, erro: "Token inválido", total: 0, pedidos: 0, porMes: {} };

        let totalGeral = 0;
        let totalPedidos = 0;
        const porMes = {};

        // Busca pedidos num range de datas (from/to no formato ISO-03:00).
        // Retorna { total, pedidos, porMes, saturou } onde saturou=true se bateu em 1000.
        async function buscarRange(from, to) {
          let rangeTotal = 0, rangePedidos = 0;
          const rangeMes = {};
          let saturou = false;
          for (let offset = 0; offset < 1000; offset += 50) {
            const url = `https://api.mercadolibre.com/orders/search?seller=${me.id}&order.status=paid`
              + `&order.date_created.from=${encodeURIComponent(from)}`
              + `&order.date_created.to=${encodeURIComponent(to)}`
              + `&sort=date_asc&limit=50&offset=${offset}`;
            const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
            if (!r.ok) break;
            const d = await r.json();
            const pagina = d.results || [];
            for (const order of pagina) {
              const valor = Number(order.total_amount || 0);
              rangeTotal += valor;
              rangePedidos++;
              const mk = (order.date_created || "").slice(0, 7);
              rangeMes[mk] = (rangeMes[mk] || 0) + valor;
            }
            if (pagina.length < 50) break;
            if (offset + 50 >= 1000) { saturou = true; break; }
          }
          return { total: rangeTotal, pedidos: rangePedidos, porMes: rangeMes, saturou };
        }

        // Pagina mês a mês; se um mês saturar, subdivide em semanas.
        for (let mes = 1; mes <= mesAtual; mes++) {
          const mm = String(mes).padStart(2, "0");
          const ultimoDiaMes = mes === mesAtual ? diaAtual : new Date(anoAtual, mes, 0).getDate();
          const fromMes = `${anoAtual}-${mm}-01T00:00:00.000-03:00`;
          const toMes   = `${anoAtual}-${mm}-${String(ultimoDiaMes).padStart(2,"0")}T23:59:59.999-03:00`;

          const resMes = await buscarRange(fromMes, toMes);

          if (!resMes.saturou) {
            // Mês inteiro coube — soma direto
            totalGeral   += resMes.total;
            totalPedidos += resMes.pedidos;
            for (const [k,v] of Object.entries(resMes.porMes)) porMes[k] = (porMes[k]||0) + v;
          } else {
            // Mês saturou → subdivide em semanas (7 dias cada)
            let dia = 1;
            while (dia <= ultimoDiaMes) {
              const diaFim = Math.min(dia + 6, ultimoDiaMes);
              const fromSem = `${anoAtual}-${mm}-${String(dia).padStart(2,"0")}T00:00:00.000-03:00`;
              const toSem   = `${anoAtual}-${mm}-${String(diaFim).padStart(2,"0")}T23:59:59.999-03:00`;
              const resSem = await buscarRange(fromSem, toSem);

              if (!resSem.saturou) {
                totalGeral   += resSem.total;
                totalPedidos += resSem.pedidos;
                for (const [k,v] of Object.entries(resSem.porMes)) porMes[k] = (porMes[k]||0) + v;
              } else {
                // Semana também saturou → subdivide em dias individuais
                for (let d2 = dia; d2 <= diaFim; d2++) {
                  const dd = String(d2).padStart(2,"0");
                  const fromDia = `${anoAtual}-${mm}-${dd}T00:00:00.000-03:00`;
                  const toDia   = `${anoAtual}-${mm}-${dd}T23:59:59.999-03:00`;
                  const resDia = await buscarRange(fromDia, toDia);
                  totalGeral   += resDia.total;
                  totalPedidos += resDia.pedidos;
                  for (const [k,v] of Object.entries(resDia.porMes)) porMes[k] = (porMes[k]||0) + v;
                }
              }
              dia = diaFim + 1;
            }
          }
        }

        return { conta: nomeConta, seller_id: me.id, total: totalGeral, pedidos: totalPedidos, porMes };
      }

      // Busca Matriz (obrigatório) e Filial (opcional) em paralelo
      const promessas = [buscarFaturamentoConta(tokenMatriz, "Matriz")];
      if (tokenFilial) promessas.push(buscarFaturamentoConta(tokenFilial, "Filial"));

      const resultados = await Promise.all(promessas);
      const matriz = resultados[0];
      const filial = resultados[1] || { conta: "Filial", total: 0, pedidos: 0, porMes: {} };

      const totalCombinado = matriz.total + filial.total;
      const META_ANUAL = 6500000;

      // Projeção: ritmo médio mensal até agora → extrapola para 12 meses
      // Meses completos = mesAtual - 1; mês atual = parcial (dia/diasNoMes)
      const diasNoMesAtual = new Date(anoAtual, mesAtual, 0).getDate();
      const fracaoMesAtual = diaAtual / diasNoMesAtual;
      const mesesEquivalentes = (mesAtual - 1) + fracaoMesAtual; // ex: 9.43 em meados de outubro
      const mediaMensal = mesesEquivalentes > 0 ? totalCombinado / mesesEquivalentes : 0;
      const projecaoAnual = mediaMensal * 12;

      // Meses combinados (Matriz + Filial)
      const todosMeses = new Set([...Object.keys(matriz.porMes || {}), ...Object.keys(filial.porMes || {})]);
      const porMesCombinado = {};
      todosMeses.forEach(m => {
        porMesCombinado[m] = (matriz.porMes?.[m] || 0) + (filial.porMes?.[m] || 0);
      });

      return res.json({
        ok: true,
        ano: anoAtual,
        meta: META_ANUAL,
        total: totalCombinado,
        pct_meta: META_ANUAL > 0 ? Math.round((totalCombinado / META_ANUAL) * 1000) / 10 : 0,
        projecao_anual: Math.round(projecaoAnual),
        media_mensal: Math.round(mediaMensal),
        meses_equivalentes: Math.round(mesesEquivalentes * 10) / 10,
        contas: { matriz, filial },
        por_mes: porMesCombinado,
      });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // ── Picking: fila de pedidos pendentes de envio (paga, pronto pra separar, sem ser Full) ──
  if (req.query.action === "picking-fila" && req.method === "GET") {
    try {
      const { token: tokenPk } = req.query;
      if (!tokenPk) return res.status(400).json({ ok: false, error: "token obrigatório" });

      const meRes = await fetch("https://api.mercadolibre.com/users/me", { headers: { Authorization: `Bearer ${tokenPk}` } });
      const me = await meRes.json();
      if (!me.id) return res.status(400).json({ ok: false, error: "Não foi possível identificar o vendedor" });

      // Busca pedidos criados nos últimos 60 dias com status paid.
      // Usa date_created (não last_update) para não perder pedidos antigos que
      // nunca foram atualizados. Remove sort inválido (ML não aceita last_update_desc).
      const dataDe = new Date(Date.now() - 60 * 86400000).toISOString();
      // ML limita a 50 por página — busca até 3 páginas (150 pedidos, mais que suficiente)
      let pedidos = [];
      for (let offset = 0; offset < 150; offset += 50) {
        const mlUrl = `https://api.mercadolibre.com/orders/search?seller=${me.id}&order.status=paid&order.date_created.from=${encodeURIComponent(dataDe)}&sort=date_desc&limit=50&offset=${offset}`;
        const ordersRes = await fetch(mlUrl, { headers: { Authorization: `Bearer ${tokenPk}` } });
        const ordersData = await ordersRes.json();
        const pagina = ordersData.results || [];
        pedidos.push(...pagina);
        if (pagina.length < 50) break; // última página
      }

      // Pra cada pedido, busca o envio (status/substatus/tipo logístico) — em
      // paralelo, em lotes de 10 (dobrado — antes eram 5, deixava mais lento)
      const comEnvio = [];
      for (let i = 0; i < pedidos.length; i += 10) {
        const lote = pedidos.slice(i, i + 10);
        const resultados = await Promise.all(lote.map(async (o) => {
          try {
            const shipRes = await fetch(`https://api.mercadolibre.com/orders/${o.id}/shipments`, { headers: { Authorization: `Bearer ${tokenPk}` } });
            if (!shipRes.ok) return null;
            const ship = await shipRes.json();
            return { order: o, shipment: ship };
          } catch (e) {
            return null;
          }
        }));
        comEnvio.push(...resultados.filter(Boolean));
      }

      // Filtra: só o que está REALMENTE pendente de separar/despachar —
      // "ready_to_ship" + substatuses que indicam pendente físico de separar.
      // "dropped_off" (já despachado) fica de fora; "invoice_pending" entra —
      // pedido pago aguardando NF já deve aparecer pra o operacional separar.
      // Full (fulfillment) excluído — o ML resolve sozinho.
      const SUBSTATUS_PENDENTES = ["ready_to_print", "printed", "waiting_for_carrier", "invoice_pending", null, undefined];
      const filaFinal = comEnvio.filter(({ shipment }) =>
        shipment.status === "ready_to_ship" &&
        (SUBSTATUS_PENDENTES.includes(shipment.substatus) || !shipment.substatus) &&
        shipment.logistic_type !== "fulfillment"
      );

      // Agrupa pedidos com o mesmo pack_id (ML "2 pacotes" = mesmo envio, 2 order_ids)
      // Sem pack_id: cada order_id vira um item independente (chave = order_id)
      // Com pack_id: todos os order_ids do mesmo pack viram 1 item (chave = pack_id)
      //   order_id = o menor do grupo (mais antigo), order_ids = todos do grupo
      const grupos = {};
      for (const { order, shipment } of filaFinal) {
        const chave = order.pack_id ? `pack_${order.pack_id}` : `order_${order.id}`;
        if (!grupos[chave]) {
          grupos[chave] = { order, shipment, ordens: [order] };
        } else {
          grupos[chave].ordens.push(order);
        }
      }

      const resultado = Object.values(grupos).map(({ order, shipment, ordens }) => {
        // Junta todos os itens de todos os pedidos do grupo
        const todosItens = ordens.flatMap(o => (o.order_items || []).map(it => ({
          item_id: it.item?.id || "",
          titulo: it.item?.title || "",
          sku: it.item?.seller_sku || "",
          quantidade: it.quantity || 1,
          thumbnail: it.item?.thumbnail || "",
        })));
        return {
          order_id: order.id,
          order_ids: ordens.map(o => o.id),
          pack_id: order.pack_id || null,
          shipment_id: shipment.id,
          comprador: order.buyer?.nickname || order.buyer?.first_name || "",
          itens: todosItens,
          logistic_type: shipment.logistic_type || "",
          substatus: shipment.substatus || "",
          data: order.date_created,
        };
      });

      // Fotos dos anúncios: a API de pedidos não traz imagem, só o ID do item.
      // Busca em lote (20 por chamada) e preenche o thumbnail de cada item.
      try {
        const ids = [...new Set(resultado.flatMap(p => p.itens.map(it => it.item_id)).filter(Boolean))];
        const fotos = {};
        for (let i = 0; i < ids.length; i += 20) {
          const r = await fetch(`https://api.mercadolibre.com/items?ids=${ids.slice(i, i + 20).join(",")}&attributes=id,thumbnail,pictures`, {
            headers: { Authorization: `Bearer ${tokenPk}` },
          });
          if (!r.ok) continue;
          for (const x of (await r.json()) || []) {
            const b = x?.body; if (!b?.id) continue;
            const pic = (b.pictures || [])[0];
            fotos[b.id] = (pic?.secure_url || pic?.url || b.thumbnail || "").replace(/^http:/, "https:");
          }
        }
        resultado.forEach(p => p.itens.forEach(it => { if (!it.thumbnail && fotos[it.item_id]) it.thumbnail = fotos[it.item_id]; }));
      } catch (e) { console.warn("[picking-fila] fotos:", e.message); }

      return res.json({
        ok: true,
        fila: resultado,
        ...(req.query.debug ? {
          debug: {
            sellerId: me.id,
            dataDe,
            totalPedidosEncontrados: pedidos.length,
            totalComEnvioConsultado: comEnvio.length,
            // Mostra TODOS os pedidos com envio consultado — status, substatus, logistic_type
            // Útil pra diagnosticar por que um pedido não aparece na fila
            todosPedidosComEnvio: comEnvio.map(({ order, shipment }) => ({
              order_id: order.id,
              order_status: order.status,
              shipment_status: shipment.status,
              shipment_substatus: shipment.substatus,
              logistic_type: shipment.logistic_type,
              mode: shipment.mode,
              na_fila: filaFinal.some(f => f.order.id === order.id),
              data: order.date_created,
            })),
          },
        } : {}),
      });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // ── Picking: inspecionar pedido específico por order_id (diagnóstico) ──
  if (req.query.action === "picking-inspecionar" && req.method === "GET") {
    try {
      const { token: tokenPk, order_id, shipment_id: shipmentIdDireto } = req.query;
      if (!tokenPk || (!order_id && !shipmentIdDireto)) return res.status(400).json({ ok: false, error: "token e (order_id ou shipment_id) obrigatórios" });

      let order = {}, shipment = {};

      if (shipmentIdDireto) {
        // Busca direto pelo shipment_id
        const shipRes = await fetch(`https://api.mercadolibre.com/shipments/${shipmentIdDireto}`, { headers: { Authorization: `Bearer ${tokenPk}` } });
        shipment = await shipRes.json();
        // Tenta buscar o pedido pelo order_id que vem dentro do shipment
        if (shipment.order_id) {
          const orderRes = await fetch(`https://api.mercadolibre.com/orders/${shipment.order_id}`, { headers: { Authorization: `Bearer ${tokenPk}` } });
          order = await orderRes.json();
        }
      } else {
        const [orderRes, shipRes] = await Promise.all([
          fetch(`https://api.mercadolibre.com/orders/${order_id}`, { headers: { Authorization: `Bearer ${tokenPk}` } }),
          fetch(`https://api.mercadolibre.com/orders/${order_id}/shipments`, { headers: { Authorization: `Bearer ${tokenPk}` } }),
        ]);
        order = await orderRes.json();
        shipment = await shipRes.json();
      }

      const SUBSTATUS_PENDENTES = ["ready_to_print", "printed", "waiting_for_carrier", "invoice_pending", null, undefined];
      const entrariaNaFila =
        order.status === "paid" &&
        shipment.status === "ready_to_ship" &&
        (SUBSTATUS_PENDENTES.includes(shipment.substatus) || !shipment.substatus) &&
        shipment.logistic_type !== "fulfillment";

      return res.json({
        ok: true,
        order_id: order.id || order_id,
        shipment_id: shipment.id || shipmentIdDireto,
        diagnostico: {
          entraria_na_fila: entrariaNaFila,
          motivo_exclusao: !entrariaNaFila ? [
            order.status !== "paid" ? `order.status="${order.status}" (precisa ser "paid")` : null,
            shipment.status !== "ready_to_ship" ? `shipment.status="${shipment.status}" (precisa ser "ready_to_ship")` : null,
            shipment.status === "ready_to_ship" && !SUBSTATUS_PENDENTES.includes(shipment.substatus) ? `shipment.substatus="${shipment.substatus}" não está na lista de aceitos` : null,
            shipment.logistic_type === "fulfillment" ? `logistic_type="fulfillment" — Full é excluído` : null,
          ].filter(Boolean) : [],
        },
        order: {
          status: order.status,
          date_created: order.date_created,
          buyer: order.buyer?.nickname || order.buyer?.first_name,
          itens: (order.order_items || []).map(it => ({ titulo: it.item?.title, sku: it.item?.seller_sku, qty: it.quantity })),
        },
        shipment: {
          id: shipment.id,
          status: shipment.status,
          substatus: shipment.substatus,
          logistic_type: shipment.logistic_type,
          mode: shipment.mode,
          date_created: shipment.date_created,
          last_updated: shipment.last_updated,
        },
      });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // ── Picking: gerar/baixar etiqueta de um ou mais envios ──
  if (req.query.action === "picking-etiqueta" && req.method === "GET") {
    try {
      const { token: tokenEt, shipment_ids } = req.query;
      if (!tokenEt || !shipment_ids) return res.status(400).json({ ok: false, error: "token e shipment_ids obrigatórios" });

      const labelRes = await fetch(
        `https://api.mercadolibre.com/shipment_labels?shipment_ids=${shipment_ids}&response_type=pdf`,
        { headers: { Authorization: `Bearer ${tokenEt}` } }
      );
      if (!labelRes.ok) {
        const txt = await labelRes.text();
        return res.status(labelRes.status).json({ ok: false, error: `Erro ao gerar etiqueta: ${txt.slice(0, 300)}` });
      }
      const buf = await labelRes.arrayBuffer();
      const base64pdf = Buffer.from(buf).toString("base64");
      return res.json({ ok: true, pdf_base64: base64pdf });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // ── Perguntas: contagem rápida para o resumo do dashboard (sem IA) ──
  if (req.query.action === "contar-perguntas" && req.method === "GET") {
    try {
      const { token: tokenC } = req.query;
      if (!tokenC) return res.status(400).json({ ok: false, error: "token obrigatório" });
      const meRes = await fetch("https://api.mercadolibre.com/users/me", {
        headers: { Authorization: `Bearer ${tokenC}` },
      });
      const me = await meRes.json();
      if (!me.id) return res.status(400).json({ ok: false, error: "Não foi possível identificar o vendedor" });
      const qRes = await fetch(
        `https://api.mercadolibre.com/questions/search?seller_id=${me.id}&status=UNANSWERED&limit=1`,
        { headers: { Authorization: `Bearer ${tokenC}` } }
      );
      const qData = await qRes.json();
      return res.json({ ok: true, total: qData.total ?? qData.paging?.total ?? 0 });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // ── Perguntas: buscar pendentes + gerar sugestão de resposta via Claude ──
  if (req.query.action === "buscar-perguntas" && req.method === "GET") {
    try {
      const { token: tokenP, token_outro: tokenOutro } = req.query;
      if (!tokenP) return res.status(400).json({ ok: false, error: "token obrigatório" });

      const meRes = await fetch("https://api.mercadolibre.com/users/me", {
        headers: { Authorization: `Bearer ${tokenP}` },
      });
      const me = await meRes.json();
      if (!me.id) return res.status(400).json({ ok: false, error: "Não foi possível identificar o vendedor" });

      const t0 = Date.now();
      const tPerf = {};
      const offset = parseInt(req.query.offset || "0");
      const qRes = await fetch(
        `https://api.mercadolibre.com/questions/search?seller_id=${me.id}&status=UNANSWERED&sort_fields=date_created&sort_types=DESC&limit=10&offset=${offset}`,
        { headers: { Authorization: `Bearer ${tokenP}` } }
      );
      const qData = await qRes.json();
      tPerf.perguntas_ml = Date.now() - t0;
      console.log(`[perf] perguntas ML: ${tPerf.perguntas_ml}ms`);
      const perguntas = (qData.questions || []).slice(0, 10);

      if (perguntas.length === 0) {
        return res.json({ ok: true, perguntas: [] });
      }

      // Buscar título, fotos, atributos e descrição dos anúncios
      const itemIds = [...new Set(perguntas.map(p => p.item_id))];
      const itemsInfo = await buscarItensML(itemIds, tokenP, "id,title,thumbnail,pictures,attributes,category_id");

      tPerf.itens_ml = Date.now() - t0;
      console.log(`[perf] itens ML: ${tPerf.itens_ml}ms`);
      // Descrições removidas do fluxo principal para reduzir latência
      // O Claude usa ficha técnica, título e catálogo que já são suficientes

      // Saudação por horário (fuso Brasil)
      const horaBR = new Date().toLocaleString("en-US", { timeZone: "America/Sao_Paulo", hour: "numeric", hour12: false });
      const h = parseInt(horaBR, 10);
      const saudacao = h < 12 ? "Bom dia" : h < 18 ? "Boa tarde" : "Boa noite";

      // Buscar buyerNames + conhecimentoPorItem em paralelo
      const buyerIds = [...new Set(perguntas.map(p => (p.from?.id || p.buyer_id)).filter(Boolean))];
      const itemIdsUnicos = [...new Set(perguntas.map(p => p.item_id))];
      const buyerNames = {};
      const buyerNicks = {}; // apelido do comprador no ML, mostrado no card da pergunta
      const conhecimentoPorItem = {};

      await Promise.all([
        // Nomes dos compradores
        ...buyerIds.map(async (bid) => {
          try {
            const ac = new AbortController();
            const tid = setTimeout(() => ac.abort(), 3000);
            const r = await fetch(`https://api.mercadolibre.com/users/${bid}`, { headers: { Authorization: `Bearer ${tokenP}` }, signal: ac.signal });
            clearTimeout(tid);
            const u = await r.json();
            const nick = (u.nickname || "").trim();
            if (nick) buyerNicks[bid] = nick;
            const pareceNome = /^[A-Za-zÀ-ÿ]+$/.test(nick) && nick.length >= 3 && nick.length <= 20;
            if (pareceNome) buyerNames[bid] = nick.charAt(0).toUpperCase() + nick.slice(1).toLowerCase();
          } catch (e) {}
        }),
        // Histórico de respostas por produto
        ...(process.env.FIREBASE_URL ? itemIdsUnicos.map(async (iid) => {
          try {
            const ac = new AbortController();
            const tid = setTimeout(() => ac.abort(), 3000);
            const exR = await fetch(`${process.env.FIREBASE_URL}/perguntas_treinamento/${iid}.json`, { signal: ac.signal });
            clearTimeout(tid);
            const exData = await exR.json();
            if (exData && typeof exData === "object") {
              conhecimentoPorItem[iid] = Object.values(exData)
                .filter(e => e && e.pergunta && e.resposta)
                .map(e => ({ pergunta: e.pergunta, resposta: e.resposta }));
            }
          } catch (e) {}
        }) : []),
      ]);

      tPerf.buyer_conhecimento = Date.now() - t0;
      console.log(`[perf] buyerNames+conhecimento: ${tPerf.buyer_conhecimento}ms`);

      // Buscar catálogo do Firebase (cache) e encontrar itens relevantes por anúncio
      // Termos de modelo — sempre preservados mesmo sendo curtos
      const MODELOS = new Set(["wind","zoloe","gale","aurora","reverse","forward","normal","misto","dupla"]);
      const STOP = new Set(["fan","fans","kit","com","para","de","do","da","das","dos","e","a","o","c/","mm","argb","rgb","led","preto","branco","preta","branca","unidade","un","digoo","120","140","infinito","controladora","controle","ventoinha","cooler","argb","pwm","pinos","face"]);

      function extrairKeywords(texto) {
        return texto.toLowerCase()
          .replace(/[^a-z0-9àáâãéêíóôõúç ]/g, " ")
          .split(/\s+/)
          .filter(w => MODELOS.has(w) || (w.length > 2 && !STOP.has(w)));
      }

      // Buscar catálogo do Firebase e encontrar itens relevantes por pergunta
      const itensRelevantesporItem = {};
      try {
        const fbUrl = process.env.FIREBASE_URL;
        const uids = [me.id];
        if (tokenOutro) {
          try {
            const meOutroRes = await fetch("https://api.mercadolibre.com/users/me", { headers: { Authorization: `Bearer ${tokenOutro}` } });
            const meOutro = await meOutroRes.json();
            if (meOutro.id && meOutro.id !== me.id) uids.push(meOutro.id);
          } catch(e) {}
        }
        const cacheResults = await Promise.all(uids.map(async uid => {
          try {
            const ac = new AbortController();
            const tid = setTimeout(() => ac.abort(), 3000);
            const r = await fetch(`${fbUrl}/catalogo_ml/${uid}.json`, { signal: ac.signal });
            clearTimeout(tid);
            const cache = await r.json();
            return (cache && cache.itens) ? cache.itens : [];
          } catch(e) { return []; }
        }));
        const todosItens = cacheResults.flat();
        // Deduplicar por título — priorizar Filial (Full SP) se tiver estoque > 0, senão maior estoque
        const filialUid = String(me.id);
        const porTitulo = {};
        todosItens.forEach(item => {
          const key = (item.sku && item.sku.trim())
            ? item.sku.trim().toLowerCase()
            : (item.titulo || "").toLowerCase().trim().slice(0, 60);
          if (!porTitulo[key]) {
            porTitulo[key] = item;
          } else {
            const atual = porTitulo[key];
            const itemEstoque = item.estoque || 0;
            const atualEstoque = atual.estoque || 0;
            const itemEFilial = String(item.seller_id) === filialUid;
            const atualEFilial = String(atual.seller_id) === filialUid;
            // Filial com estoque > 0 sempre vence
            if (itemEFilial && itemEstoque > 0 && !atualEFilial) { porTitulo[key] = item; }
            // Se nenhum é Filial ou ambos são, pega maior estoque
            else if (!itemEFilial && !atualEFilial && itemEstoque > atualEstoque) { porTitulo[key] = item; }
            else if (itemEFilial && atualEFilial && itemEstoque > atualEstoque) { porTitulo[key] = item; }
          }
        });
        const todosItensDeduplic = Object.values(porTitulo);

        if (todosItensDeduplic.length > 0) {
          perguntas.forEach((p, i) => {
            const tituloAnuncio = itemsInfo[p.item_id]?.title || "";
            const textoPergunta = p.text || "";
            const kwAnuncio = extrairKeywords(tituloAnuncio);
            const kwPergunta = extrairKeywords(textoPergunta);
            const modeloAnuncio = kwAnuncio.filter(w => MODELOS.has(w));
            const todasKw = [...new Set([...kwAnuncio, ...kwPergunta])];
            if (todasKw.length === 0) return;
            const pontuados = todosItensDeduplic
              .filter(item => item.id !== p.item_id)
              .map(item => {
                const tituloItem = (item.titulo || "").toLowerCase();
                // Pontos base: keywords em comum
                let pontos = todasKw.filter(kw => tituloItem.includes(kw)).length;
                // Bônus: se item tem o mesmo modelo do anúncio (wind, zoloe, etc.)
                const modeloMatch = modeloAnuncio.filter(m => tituloItem.includes(m)).length;
                pontos += modeloMatch * 2;
                return { ...item, pontos };
              })
              .filter(item => item.pontos >= 2)
              .sort((a, b) => b.pontos - a.pontos)
              .slice(0, 6);

            if (pontuados.length > 0) {
              itensRelevantesporItem[i] = pontuados.map(item => ({
                titulo: item.titulo,
                sku: item.sku,
                link: item.link,
                estoque: item.estoque ?? 0,
              }));
            }
          });
        }
      } catch(e) { console.error("Erro ao buscar catálogo Firebase:", e.message); }

      // Atualizar cache em background (não bloqueia)
      try {
        const fbUrl = process.env.FIREBASE_URL;
        if (fbUrl) {
          // Atualizar catálogo de ambas as contas em background
          atualizarCatalogoBackground(tokenP, me.id, fbUrl).catch(() => {});
          if (tokenOutro) {
            fetch("https://api.mercadolibre.com/users/me", { headers: { Authorization: `Bearer ${tokenOutro}` } })
              .then(r => r.json())
              .then(meOut => { if (meOut.id) atualizarCatalogoBackground(tokenOutro, meOut.id, fbUrl).catch(() => {}); })
              .catch(() => {});
          }
        }
      } catch(e) {}

      tPerf.catalogo_relevante = Date.now() - t0;
      console.log(`[perf] catálogo relevante: ${tPerf.catalogo_relevante}ms`);

      // Contexto enxuto (economia de API): ficha sem atributos de cadastro, só as respostas mais recentes, até 5 relacionados
      const ATRIB_FORA = /^(c[oó]digo universal|gtin|ean|sku|condi[cç][aã]o do item|tipo de an[uú]ncio|[eé] kit|origem|garantia do vendedor|tempo de garantia|tipo de garantia|n[uú]mero de pe[cç]a|mpn|cat[aá]logo)/i;
      const listaParaClaude = perguntas.map((p, i) => {
        const item = itemsInfo[p.item_id] || {};
        let fichaAtributos = (item.attributes || [])
          .filter(a => a.value_name && a.name && !ATRIB_FORA.test(a.name))
          .map(a => `${a.name}: ${a.value_name}`)
          .join(", ");
        if (fichaAtributos.length > 1200) fichaAtributos = fichaAtributos.slice(0, 1200) + "…";
        return {
          idx: i,
          produto: item.title || "Produto",
          ficha_tecnica: fichaAtributos || "",
          pergunta: p.text,
          nome_comprador: buyerNames[(p.from?.id || p.buyer_id)] || null,
          respostas_anteriores_deste_produto: (conhecimentoPorItem[p.item_id] || []).slice(-6).map(e => ({ pergunta: String(e.pergunta).slice(0, 300), resposta: String(e.resposta).slice(0, 500) })),
          itens_relacionados: (itensRelevantesporItem[i] || []).slice(0, 5),
        };
      });

      const systemPrompt = `Você é atendente da Digoo Brasil no Mercado Livre.

Cada item da lista tem:
- "produto": anúncio onde o cliente perguntou
- "pergunta": o que o cliente quer saber
- "nome_comprador": nome do comprador (ou null)
- "ficha_tecnica": specs do anúncio
- "respostas_anteriores_deste_produto": respostas já verificadas pelo vendedor — nunca contradiga
- "itens_relacionados": outros produtos da loja, cada um com titulo, link e estoque (número)

LÓGICA DE RESPOSTA:

1. Pergunta sobre o próprio anúncio (dúvida técnica, compatibilidade, NF, prazo):
   → Responda direto com base na ficha_tecnica e respostas_anteriores_deste_produto.

2. Pergunta sobre preço, desconto ou promoção anterior:
   → Nunca prometa desconto ou iguale preço de promoção anterior.
   → Responda de forma simpática explicando que os preços variam conforme disponibilidade e promoções do momento.
   → Exemplo: "Boa tarde! Os preços variam conforme nossas promoções — acompanhe o anúncio para aproveitar quando houver desconto."
   → SEMPRE retorne suggested_answer preenchido para esse caso.

3. Cliente quer um produto diferente do anúncio (ex: outra versão, outro modelo, outra cor):
   → Procure em itens_relacionados o produto EXATO que o cliente pediu (mesma versão, mesmo modelo).
   → Se achou com estoque > 0: "Boa [hora]! Temos sim: [link]"
   → Se achou com estoque = 0: "Boa [hora]! Temos esse kit no catálogo, mas está indisponível no momento por falta de estoque — você pode acompanhar aqui: [link]"
   → Se NÃO achou o produto exato em itens_relacionados: retorne suggested_answer vazio ("") e preencha criar_rascunho.
   → NUNCA sugira um produto diferente do que o cliente pediu como "alternativa". Se pediu Forward e só tem Reverse, NÃO indique a Reverse — crie rascunho de anúncio Forward.
   → NUNCA invente que "a linha é somente X" — você não sabe o catálogo completo, só o que está em itens_relacionados.

4. Cliente pede uma composição/montagem customizada de kit (ex: "5 reversas e 5 noramis", "6 forward e 4 reverse", quantidades específicas de modelos misturados):
   → Os kits já vêm montados e embalados no centro de distribuição do Mercado Livre — NÃO é possível montar combinações personalizadas.
   → Verifique se existe em itens_relacionados um kit com essa combinação exata. Se sim, siga a regra 3.
   → Se NÃO existe: retorne SEMPRE um suggested_answer explicando isso, NÃO crie rascunho.
   → Resposta padrão: "Boa [hora]! Infelizmente não conseguimos alterar a composição dos kits, pois já se encontram prontos no centro de distribuição do Mercado Livre."
   → Adapte se houver item_relacionado com combinação próxima (mencione como alternativa).

3. Ao criar rascunhos (criar_rascunho), analise o produto original do anúncio:
   → Se o produto original já inclui controladora/hub/controle, NÃO inclua controladora nos rascunhos complementares.
   → Pense no que o cliente realmente precisa: se ele já tem o produto original, o complementar deve ser só o que falta.
   → Quando fizer sentido, sugira o BUNDLE COMPLETO como primeira opção (ex: Kit com as duas versões juntas), e o complementar avulso como segunda opção.
   → Exemplo: cliente comprou "Kit 6 Zoloe Reverse + Controladora" e quer 4 Forward → sugestão 1: "Kit 10 Zoloe 6 Reverse + 4 Forward" (bundle completo, sem controladora separada), sugestão 2: "Kit 4 Zoloe Forward" (avulso, sem controladora pois o original já tem).
   → Máximo 3 sugestões por pergunta, priorizando o que o cliente mais precisa.

EXEMPLO REAL — siga este raciocínio:
Produto: "Kit 10 Fan Digoo Wind X Reverse Argb 120mm + Controladora Preto"
Pergunta: "não tem nenhum kit com 6 reverse e 4 normais?"
itens_relacionados inclui: {"titulo": "Kit 10 Fans Digoo Wind X 6 Reverse + 4 Forward Argb 120mm Preto", "estoque": 0, "link": "https://..."}
→ Cliente quer kit misto → item encontrado em itens_relacionados com estoque 0
→ Resposta correta: "Boa tarde! Temos esse kit no catálogo, mas está indisponível no momento por falta de estoque — você pode acompanhar aqui: https://..."
→ ERRADO: "não temos um kit misto" ou "no momento não temos kits Forward"

REGRAS:
- Comece com "Boa [hora]!" + nome se nome_comprador não for null (ex: "Boa noite, Felipe!"). Se null, só "Boa [hora]!".
- ${saudacao} = hora atual já calculada — use diretamente.
- Frases curtas. Máximo 2 frases depois da saudação.
- NUNCA prometa reposição ou prazo de chegada.
- NUNCA diga "vou passar pro time" para dúvidas simples.
- NF: Filial SP emite por São Paulo, Matriz RS por Porto Alegre.

Responda APENAS com JSON válido, sem texto antes ou depois:
[{"idx": 0, "requires_attention": false, "suggested_answer": "texto", "criar_rascunho": null}, {"idx": 1, "requires_attention": false, "suggested_answer": "", "criar_rascunho": [{"titulo_sugerido": "...", "descricao_sugerida": "...", "preco_sugerido": null, "motivo": "..."}]}]`

      // Sugestões já geradas ficam guardadas por pergunta: abrir/atualizar a aba não paga a IA de novo
      const cacheSug = {};
      try {
        const dbS = getDb();
        await Promise.all(perguntas.map(async p => { const v = (await dbS.ref(`/perguntas_sugestoes/${p.id}`).once("value")).val(); if (v && v.com_anuncio) cacheSug[p.id] = v; }));   // sugestões antigas sem dados do anúncio são refeitas
      } catch (e) { console.warn("[perguntas] cache de sugestões:", e.message); }
      // Sem os dados do anúncio a IA não sugere nada (nunca responder compatibilidade no escuro)
      const paraIA = listaParaClaude.filter(p => !cacheSug[perguntas[p.idx].id] && itemsInfo[perguntas[p.idx].item_id]);
      tPerf.sugestoes_do_cache = perguntas.length - paraIA.length;
      const claudeRes = !paraIA.length ? { json: async () => ({ content: [{ type: "text", text: "[]" }] }) } : await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": process.env.ANTHROPIC_API_KEY,
          "anthropic-version": "2023-06-01", "x-ops-funcao": "perguntas-sugestoes",
        },
        body: JSON.stringify({
          model: "claude-sonnet-4-6",
          max_tokens: 4096,
          // instruções fixas guardadas no cache da Anthropic (as chamadas seguintes, em até 5 min, pagam 10% por elas)
          system: [{ type: "text", text: systemPrompt, cache_control: { type: "ephemeral" } }],
          messages: [{
            role: "user",
            content: JSON.stringify(
              paraIA.map(p => ({
                idx: p.idx,
                produto: p.produto,
                ficha_tecnica: p.ficha_tecnica,
                pergunta: p.pergunta,
                nome_comprador: p.nome_comprador,
                respostas_anteriores_deste_produto: p.respostas_anteriores_deste_produto,
                itens_relacionados: p.itens_relacionados,
              }))
            )
          }],
        }),
      });
      const claudeData = await claudeRes.json();
      tPerf.claude = Date.now() - t0;
      console.log(`[perf] claude: ${tPerf.claude}ms`);
      let sugestoes = [];
      let debugRaw = "";
      try {
        const textBlock = (claudeData.content || []).find(b => b.type === "text");
        const raw = textBlock?.text?.trim() || "[]";
        debugRaw = raw.slice(0, 500);
        const jsonStr = raw.replace(/^```json\s*|\s*```$/g, "").replace(/^```\s*|\s*```$/g, "");
        try {
          sugestoes = JSON.parse(jsonStr);
        } catch (parseErr) {
          // JSON cortado (max_tokens atingido) — extrair objetos completos via regex
          console.warn("JSON cortado, tentando extração parcial:", parseErr.message);
          const matches = jsonStr.match(/\{[^{}]*"idx"\s*:\s*\d+[^{}]*\}/g) || [];
          sugestoes = matches.map(m => { try { return JSON.parse(m); } catch(e) { return null; } }).filter(Boolean);
          console.log(`Extração parcial: ${sugestoes.length} sugestões recuperadas`);
        }
      } catch (e) {
        console.error("Erro ao parsear resposta do Claude:", e.message, "Raw:", debugRaw);
        sugestoes = [];
      }

      // Guarda as sugestões novas (só as que vieram com conteúdo) e junta com as do cache
      try {
        const dbS = getDb(), agora = Date.now(), novas = {};
        for (const sg of sugestoes) {
          const p = perguntas[sg.idx]; if (!p || cacheSug[p.id] || !itemsInfo[p.item_id]) continue;
          if (!sg.suggested_answer && !sg.criar_rascunho) continue;
          novas[p.id] = { suggested_answer: sg.suggested_answer || "", criar_rascunho: sg.criar_rascunho || null, requires_attention: !!sg.requires_attention, em: agora, com_anuncio: true };
        }
        if (Object.keys(novas).length) await dbS.ref("/perguntas_sugestoes").update(novas);
      } catch (e) { console.warn("[perguntas] salvar sugestões:", e.message); }
      const resultado = perguntas.map((p, i) => {
        const semAnuncio = !itemsInfo[p.item_id];
        const sug = semAnuncio ? {} : (cacheSug[p.id] || sugestoes.find(s => s.idx === i) || {});
        return {
          question_id: p.id,
          item_id: p.item_id,
          from_user: (p.from?.id || p.buyer_id) || null,
          comprador_nick: buyerNicks[(p.from?.id || p.buyer_id)] || null,
          produto: itemsInfo[p.item_id]?.title || "Produto",
          thumbnail: itemsInfo[p.item_id]?.thumbnail || "",
          pergunta: p.text,
          data: p.date_created,
          requires_attention: semAnuncio,
          sem_anuncio: semAnuncio,
          suggested_answer: sug.suggested_answer || "",
          suggested_answer_fallback: !semAnuncio && !sug.suggested_answer && !sug.requires_attention,
          criar_rascunho: Array.isArray(sug.criar_rascunho) ? sug.criar_rascunho : (sug.criar_rascunho ? [sug.criar_rascunho] : null),
          has_knowledge: (conhecimentoPorItem[p.item_id] || []).length > 0,
        };
      });

      tPerf.total = Date.now() - t0;
      return res.json({ ok: true, perguntas: resultado, _perf: tPerf });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // ── Perguntas: enviar resposta ──
  if (req.query.action === "responder-pergunta" && req.method === "POST") {
    try {
      const { question_id, token: tokenR } = req.body || {};
      const texto = req.body?.text || req.body?.texto; // aceita ambos os campos
      if (!question_id || !texto || !tokenR) return res.status(400).json({ ok: false, error: "question_id, texto/text e token obrigatórios" });

      const r = await fetch("https://api.mercadolibre.com/answers", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokenR}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ question_id: Number(question_id), text: texto }),
      });
      const data = await r.json();
      if (!r.ok || data.error || data.cause) {
        const msg = data.message || data.error || "Erro ao enviar resposta";
        // Traduz erros comuns do ML para português
        const msgTrad = msg.includes("is not unanswered")
          ? "Essa pergunta já foi respondida (no app do ML ou no painel). Recarregue as perguntas."
          : msg.includes("not found")
          ? "Pergunta não encontrada no ML."
          : msg;
        return res.status(400).json({ ok: false, error: msgTrad, status: r.status, raw: data });
      }

      // Salvar como conhecimento fixo DESSE produto — com limite de tempo, pra nunca segurar a resposta ao usuário
      if (process.env.FIREBASE_URL) {
        try {
          const { pergunta_texto, produto, item_id: itemIdSalvar } = req.body || {};
          if (itemIdSalvar) {
            const salvarPromise = fetch(`${process.env.FIREBASE_URL}/perguntas_treinamento/${itemIdSalvar}/${question_id}.json`, {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                pergunta: pergunta_texto || "",
                produto: produto || "",
                resposta: texto,
                data: new Date().toISOString(),
              }),
            });
            const timeoutPromise = new Promise((resolve) => setTimeout(resolve, 1200));
            await Promise.race([salvarPromise, timeoutPromise]);
          }
        } catch (e) {}
      }

      return res.json({ ok: true, raw: data });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // ── Treinamento: salvar exemplo manualmente ──
  if (req.query.action === "salvar-treinamento") {
    if (req.method === "OPTIONS") return res.status(200).end();
    try {
      let body = req.body || {};
      if (typeof body === "string") { try { body = JSON.parse(body); } catch(e) { body = {}; } }
      const { item_id, question_id: qidTreino, pergunta, resposta, produto } = body;
      if (!item_id || !pergunta || !resposta) {
        return res.status(400).json({ ok: false, error: "item_id, pergunta e resposta são obrigatórios" });
      }
      const fbUrl = process.env.FIREBASE_URL;
      if (!fbUrl) return res.status(500).json({ ok: false, error: "Firebase não configurado" });
      const chave = qidTreino || `manual_${Date.now()}`;
      await fetch(`${fbUrl}/perguntas_treinamento/${item_id}/${chave}.json`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pergunta, resposta, produto: produto || "", data: new Date().toISOString(), manual: true }),
      });
      return res.json({ ok: true, salvo: { item_id, chave } });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // ── Auto-resposta: busca perguntas e responde quando tem certeza ──
  // Chamado pelo cron da VPS: node -e "require('node-fetch')('https://digoo-backend.vercel.app/api/ml-vendas?action=auto-responder', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({secret: process.env.CRON_SECRET})})"
  if (req.query.action === "auto-responder") {
    if (req.method === "OPTIONS") return res.status(200).end();
    try {
      const body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {});

      const fbUrl = process.env.FIREBASE_URL;
      if (!fbUrl) return res.status(500).json({ ok: false, error: "Firebase não configurado" });

      // Ler config de auto-resposta do Firebase
      const cfgR = await fetch(`${fbUrl}/config_auto_resposta.json`);
      const cfg = await cfgR.json() || {};
      // cfg = { matriz: true/false, filial: true/false }
      if (!cfg.matriz && !cfg.filial) return res.json({ ok: true, msg: "Auto-resposta desligada", respondidas: 0 });

      // Pegar tokens do Firebase
      const [tkMatrizR, tkFilialR] = await Promise.all([
        fetch(`${fbUrl}/ml_token.json`),
        fetch(`${fbUrl}/ml_token_filial.json`),
      ]);
      const tkMatriz = cfg.matriz ? await tkMatrizR.json() : null;
      const tkFilial = cfg.filial ? await tkFilialR.json() : null;

      const contas = [];
      if (tkMatriz?.access_token) contas.push({ token: tkMatriz.access_token, label: "Matriz RS", ativo: cfg.matriz });
      if (tkFilial?.access_token) contas.push({ token: tkFilial.access_token, label: "Filial SP", ativo: cfg.filial });

      let totalRespondidas = 0;
      const log = [];

      for (const conta of contas) {
        if (!conta.ativo) continue;
        try {
          // Buscar perguntas diretamente via ML (sem auto-chamada HTTP)
          const meRes = await fetch("https://api.mercadolibre.com/users/me", {
            headers: { Authorization: `Bearer ${conta.token}` },
          });
          const me = await meRes.json();
          if (!me.id) { log.push({ conta: conta.label, erro: "Não identificou seller_id" }); continue; }

          const qRes = await fetch(
            `https://api.mercadolibre.com/questions/search?seller_id=${me.id}&status=UNANSWERED&sort_fields=date_created&sort_types=DESC&limit=10`,
            { headers: { Authorization: `Bearer ${conta.token}` } }
          );
          const qData = await qRes.json();
          const perguntas = (qData.questions || []).slice(0, 10);
          if (!perguntas.length) continue;

          // Buscar títulos dos anúncios
          const itemIds = [...new Set(perguntas.map(p => p.item_id))];
          const itemsInfo = await buscarItensML(itemIds, conta.token, "id,title,thumbnail");

          // Buscar treinamento existente por item
          const conhecimentoPorItem = {};
          if (fbUrl) {
            await Promise.all(itemIds.map(async iid => {
              try {
                const r = await fetch(`${fbUrl}/perguntas_treinamento/${iid}.json`);
                const d = await r.json();
                if (d && typeof d === "object") {
                  conhecimentoPorItem[iid] = Object.values(d).filter(e => e && e.pergunta && e.resposta);
                }
              } catch(e) {}
            }));
          }

          // Montar prompt para o Claude gerar sugestões
          const horaBR = new Date().toLocaleString("en-US", { timeZone: "America/Sao_Paulo", hour: "numeric", hour12: false });
          const h = parseInt(horaBR, 10);
          const saudacao = h < 12 ? "Bom dia" : h < 18 ? "Boa tarde" : "Boa noite";

          const itensList = perguntas.map((p, i) => {
            const titulo = itemsInfo[p.item_id]?.title || "Produto";
            const treino = (conhecimentoPorItem[p.item_id] || []).slice(0, 3);
            return `[${i}] Produto: ${titulo}\nPergunta: ${p.text}\n${treino.length ? "Respostas anteriores:\n" + treino.map(t => `  P: ${t.pergunta}\n  R: ${t.resposta}`).join("\n") : ""}`;
          }).join("\n\n");

          const claudePrompt = `Você é um especialista em atendimento ao cliente para loja de periféricos gamer no Mercado Livre.
Responda cada pergunta abaixo de forma clara, profissional e concisa. Use a saudação "${saudacao}" quando adequado.
Se a pergunta não puder ser respondida com certeza (ex: prazo de entrega específico por CEP, disponibilidade futura), marque requires_attention=true.
Para perguntas simples (compatibilidade, voltagem, cor, medidas, etc.) que podem ser respondidas com base no produto, responda diretamente.

Perguntas:
${itensList}

Responda APENAS com JSON array:
[{"idx":0,"suggested_answer":"...","requires_attention":false},...]`;

          const claudeRes = await fetch("https://api.anthropic.com/v1/messages", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-api-key": process.env.ANTHROPIC_API_KEY,
              "anthropic-version": "2023-06-01", "x-ops-funcao": "perguntas-auto-resposta",
            },
            body: JSON.stringify({
              model: "claude-haiku-4-5",
              max_tokens: 1500,
              messages: [{ role: "user", content: claudePrompt }],
            }),
          });
          const claudeData = await claudeRes.json();
          const rawText = claudeData.content?.[0]?.text || "[]";
          let sugestoes = [];
          try {
            const match = rawText.match(/\[[\s\S]*\]/);
            sugestoes = match ? JSON.parse(match[0]) : [];
          } catch(e) {}

          const lista = perguntas.map((p, i) => {
            const sug = sugestoes.find(s => s.idx === i) || {};
            return {
              question_id: p.id,
              item_id: p.item_id,
              produto: itemsInfo[p.item_id]?.title || "Produto",
              pergunta: p.text,
              requires_attention: !!sug.requires_attention,
              suggested_answer: sug.suggested_answer || "",
            };
          });

          for (const p of lista) {
            const sugestao = (p.suggested_answer || "").trim();
            if (!sugestao) continue;
            if (p.requires_attention) continue;
            if (!itemsInfo[p.item_id]) continue;   // sem os dados do anúncio: nunca responde automático
            // suggested_answer presente + requires_attention=false já é o critério de confiança do Claude

            // Enviar resposta no ML
            const rResp = await fetch(`https://api.mercadolibre.com/answers`, {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${conta.token}` },
              body: JSON.stringify({ question_id: Number(p.question_id), text: sugestao }),
            });
            const dResp = await rResp.json();
            const ok = rResp.ok || rResp.status === 201;

            if (ok) {
              totalRespondidas++;
              const reg = {
                question_id: String(p.question_id),
                item_id: p.item_id,
                produto: p.produto || "",
                pergunta: p.pergunta || p.text || "",
                resposta: sugestao,
                conta: conta.label,
                data: new Date().toISOString(),
                ts: Date.now(),
              };
              log.push(reg);
              // Salvar no histórico do Firebase
              await fetch(`${fbUrl}/historico_auto_resposta/${p.question_id}.json`, {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(reg),
              });
              // Também salvar como treinamento
              await fetch(`${fbUrl}/perguntas_treinamento/${p.item_id}/${p.question_id}.json`, {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ pergunta: reg.pergunta, resposta: sugestao, produto: reg.produto, data: reg.data, auto: true }),
              });
            } else {
              const errMsg = dResp?.message || dResp?.error || JSON.stringify(dResp);
              if (!errMsg.includes("is not unanswered")) {
                log.push({ question_id: String(p.question_id), erro: errMsg, conta: conta.label, data: new Date().toISOString() });
              }
            }
          }
        } catch (e) {
          log.push({ conta: conta.label, erro: e.message, data: new Date().toISOString() });
        }
      }

      return res.json({ ok: true, respondidas: totalRespondidas, log });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // ── Auto-resposta: config (ligar/desligar por conta) ──
  if (req.query.action === "config-auto-resposta") {
    if (req.method === "OPTIONS") return res.status(200).end();
    const fbUrl = process.env.FIREBASE_URL;
    if (!fbUrl) return res.status(500).json({ ok: false, error: "Firebase não configurado" });

    if (req.method === "GET") {
      const r = await fetch(`${fbUrl}/config_auto_resposta.json`);
      const cfg = await r.json();
      return res.json({ ok: true, config: cfg || { matriz: false, filial: false } });
    }
    if (req.method === "POST") {
      const body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {});
      const { matriz, filial } = body;
      await fetch(`${fbUrl}/config_auto_resposta.json`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ matriz: !!matriz, filial: !!filial }),
      });
      return res.json({ ok: true, config: { matriz: !!matriz, filial: !!filial } });
    }
    return res.status(405).end();
  }

  // ── Auto-resposta: histórico ──
  if (req.query.action === "historico-auto" && req.method === "GET") {
    try {
      const fbUrl = process.env.FIREBASE_URL;
      if (!fbUrl) return res.status(500).json({ ok: false, error: "Firebase não configurado" });
      const r = await fetch(`${fbUrl}/historico_auto_resposta.json`);
      const raw = await r.json();
      const lista = raw && typeof raw === "object"
        ? Object.values(raw).sort((a, b) => (b.ts || 0) - (a.ts || 0))
        : [];
      return res.json({ ok: true, lista });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // ── Perguntas: excluir pergunta ──
  if (req.query.action === "excluir-pergunta" && req.method === "GET" && req.query.debug === "1") {
    return res.json({ ok: true, msg: "endpoint excluir-pergunta ativo", v: "2026-10-12" });
  }
  if (req.query.action === "excluir-pergunta") {
    if (req.method === "OPTIONS") return res.status(200).end();
    try {
      let body = req.body || {};
      // fallback: parsear manualmente se body vier como string
      if (typeof body === "string") { try { body = JSON.parse(body); } catch(e) { body = {}; } }
      const question_id = body.question_id || req.query.question_id;
      const tokenR = body.token || req.query.token;
      console.log("[excluir-pergunta] qid:", question_id, "token:", tokenR ? "ok" : "ausente", "body keys:", Object.keys(body));
      if (!question_id || !tokenR) return res.status(400).json({ ok: false, error: "question_id e token obrigatórios", debug: { qid: question_id, hasToken: !!tokenR, bodyKeys: Object.keys(body) } });
      const r = await fetch(`https://api.mercadolibre.com/questions/${question_id}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${tokenR}` },
      });
      const raw = r.status === 204 ? {} : await r.json().catch(() => ({}));
      if (r.ok || r.status === 204) return res.json({ ok: true });
      return res.json({ ok: false, error: raw?.message || "Erro ao excluir", raw });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // ── Perguntas: bloquear comprador ──
  if (req.query.action === "bloquear-comprador") {
    if (req.method === "OPTIONS") return res.status(200).end();
    try {
      let body = req.body || {};
      if (typeof body === "string") { try { body = JSON.parse(body); } catch(e) { body = {}; } }
      const from_user = body.from_user || req.query.from_user;
      const tokenR = body.token || req.query.token;
      console.log("[bloquear-comprador] from_user:", from_user, "token:", tokenR ? "ok" : "ausente");
      if (!from_user || !tokenR) return res.status(400).json({ ok: false, error: "from_user e token obrigatórios" });
      // Pegar seller_id via /users/me
      const meRes = await fetch("https://api.mercadolibre.com/users/me", { headers: { Authorization: `Bearer ${tokenR}` } });
      const me = await meRes.json();
      if (!me.id) return res.status(401).json({ ok: false, error: "Token inválido" });
      // Bloqueio de perguntas (documentado) + bloqueio de compras, nas listas negras do ML
      const bloquear = async lista => {
        const r = await fetch(`https://api.mercadolibre.com/users/${me.id}/${lista}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${tokenR}`, "Content-Type": "application/json" },
          body: JSON.stringify({ user_id: Number(from_user) }),
        });
        const raw = await r.json().catch(() => ({}));
        // já estar na lista conta como bloqueado
        const ok = r.ok || /already|exist/i.test(JSON.stringify(raw));
        return { ok, status: r.status, erro: ok ? null : (raw?.message || raw?.error || `HTTP ${r.status}`) };
      };
      const perguntas = await bloquear("questions_blacklist");
      const compras = await bloquear("order_blacklist");
      console.log("[bloquear-comprador]", from_user, "perguntas:", perguntas, "compras:", compras);
      if (perguntas.ok || compras.ok) return res.json({ ok: true, perguntas: perguntas.ok, compras: compras.ok, erros: { perguntas: perguntas.erro, compras: compras.erro } });
      return res.json({ ok: false, error: `perguntas: ${perguntas.erro} · compras: ${compras.erro}` });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // ── Catálogo: retorna todos os anúncios ativos com título, SKU, preço ──
  if (req.query.action === "buscar-catalogo" && req.method === "GET") {
    try {
      const tokenC = req.query.token;
      if (!tokenC) return res.status(400).json({ ok: false, error: "token obrigatório" });
      const fbUrl = process.env.FIREBASE_URL;
      // Buscar seller_id via ML
      const meRes = await fetch("https://api.mercadolibre.com/users/me", { headers: { Authorization: `Bearer ${tokenC}` } });
      const me = await meRes.json();
      if (!me.id) return res.status(401).json({ ok: false, error: "Token inválido" });
      // Tentar do Firebase primeiro (cache)
      const fbSnap = await fetch(`${fbUrl}/catalogo_ml/${me.id}.json`);
      const fbData = await fbSnap.json();
      // usa o cache se tiver menos de 6h e já estiver no formato novo (com foto e preço)
      const cacheBom = fbData && fbData.itens && fbData.itens.length && fbData.atualizado_em && (Date.now() - fbData.atualizado_em) < 6 * 3600e3 && fbData.versao === 3;
      if (cacheBom) {
        return res.json({ ok: true, itens: fbData.itens, total: fbData.total, seller_id: me.id, source: "cache" });
      }
      // Fallback: buscar do ML e salvar no Firebase
      await atualizarCatalogoBackground(tokenC, me.id, fbUrl);
      const fbSnap2 = await fetch(`${fbUrl}/catalogo_ml/${me.id}.json`);
      const fbData2 = await fbSnap2.json();
      return res.json({ ok: true, itens: fbData2?.itens || [], total: fbData2?.total || 0, seller_id: me.id, source: "ml" });
    } catch(e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // ── Promoções: listar itens com desconto ativo ──
  if (req.query.action === "buscar-promocoes" && req.method === "GET") {
    try {
      const tokenP = req.query.token;
      if (!tokenP) return res.status(400).json({ ok: false, error: "token obrigatório" });

      const meRes = await fetch("https://api.mercadolibre.com/users/me", { headers: { Authorization: `Bearer ${tokenP}` } });
      const me = await meRes.json();
      const uid = me.id;
      if (!uid) return res.status(400).json({ ok: false, error: "Token inválido ou expirado" });

      // Buscar todos os IDs de itens ativos e pausados
      const ids = [];
      for (const status of ["active", "paused"]) {
        for (let off = 0; off < 400; off += 50) {
          try {
            const r = await fetch(`https://api.mercadolibre.com/users/${uid}/items/search?status=${status}&limit=50&offset=${off}`, { headers: { Authorization: `Bearer ${tokenP}` } });
            const d = await r.json();
            const batch = Array.isArray(d.results) ? d.results : [];
            ids.push(...batch);
            if (batch.length < 50) break;
          } catch(e) { break; }
        }
      }

      // Buscar promoções ativas por item em chunks de 10 paralelos
      const itensPorPromo = [];
      for (let i = 0; i < ids.length; i += 10) {
        const chunk = ids.slice(i, i + 10);
        const results = await Promise.all(chunk.map(async itemId => {
          try {
            let r;
            for (let t = 0; t < 3; t++) {
              r = await fetch(`https://api.mercadolibre.com/seller-promotions/items/${itemId}?app_version=v2`, { headers: { Authorization: `Bearer ${tokenP}` } });
              if (r.status !== 429) break;
              await esperar(800 * (t + 1));
            }
            if (!r.ok) return [];
            const d = await r.json();
            const promos = Array.isArray(d) ? d : [];
            return promos
              .filter(p => p.status === "started")
              .map(p => ({
                item_id: itemId,
                promotion_id: p.id || null,
                preco_original: p.original_price || 0,
                preco_desconto: p.price || 0,
                start_date: p.start_date || null,
                finish_date: p.finish_date || null,
                tipo_promo: p.type || p.promotion_type || "",
                nome_promo: p.name || p.type || "",
                offer_id: p.offer_id || p.ref_id || null,
              }));
          } catch(e) { return []; }
        }));
        itensPorPromo.push(...results.flat());
      }

      if (itensPorPromo.length === 0) {
        return res.json({ ok: true, promocoes: [], seller_id: uid, total: 0 });
      }

      // Deduplicar — se item tem múltiplas promoções, pega a com menor finish_date
      const itemMap = {};
      itensPorPromo.forEach(p => {
        if (!itemMap[p.item_id] || (p.finish_date && (!itemMap[p.item_id].finish_date || p.finish_date < itemMap[p.item_id].finish_date))) {
          itemMap[p.item_id] = p;
        }
      });
      const itemIds = Object.keys(itemMap);
      const HP = { Authorization: `Bearer ${tokenP}` };

      // Promoções sem data no item (automáticas do ML, campanhas...): busca a promoção (uma vez por promoção)
      const semData = [...new Map(Object.values(itemMap).filter(p => (!p.start_date || !p.finish_date) && p.promotion_id && p.tipo_promo).map(p => [`${p.promotion_id}|${p.tipo_promo}`, p])).values()];
      const datasPromo = {};
      await emParalelo(semData, 3, async p => {
        for (let t = 0; t < 3; t++) {
          try {
            const r = await fetch(`https://api.mercadolibre.com/seller-promotions/promotions/${p.promotion_id}?promotion_type=${encodeURIComponent(p.tipo_promo)}&app_version=v2`, { headers: HP });
            if (r.status === 429) { await esperar(800 * (t + 1)); continue; }
            if (!r.ok) return;
            const d = await r.json();
            datasPromo[`${p.promotion_id}|${p.tipo_promo}`] = { start_date: d.start_date || null, finish_date: d.finish_date || d.deadline_date || null, nome: d.name || null };
            return;
          } catch (e) { return; }
        }
      });
      for (const p of Object.values(itemMap)) {
        const x = datasPromo[`${p.promotion_id}|${p.tipo_promo}`];
        if (!x) continue;
        p.start_date = p.start_date || x.start_date; p.finish_date = p.finish_date || x.finish_date;
        if (x.nome && (!p.nome_promo || p.nome_promo === p.tipo_promo)) p.nome_promo = x.nome;
      }

      // Buscar detalhes dos itens em lotes de 20 — um lote por vez, tentando de novo quando o ML recusa
      const itemsData = {};
      const buscarLote = async lote => {
        for (let t = 0; t < 4; t++) {
          try {
            const r = await fetch(`https://api.mercadolibre.com/items?ids=${lote.join(",")}&attributes=id,title,price,original_price,seller_custom_field,attributes,thumbnail,permalink,catalog_listing,available_quantity`, { headers: HP });
            if (r.status === 429 || r.status >= 500) { await esperar(700 * (t + 1)); continue; }
            const d = await r.json();
            (Array.isArray(d) ? d : []).forEach(entry => {
              const item = entry?.body || entry;
              if (item?.id && item.title) itemsData[item.id] = item;
            });
            return;
          } catch (e) { await esperar(500); }
        }
      };
      for (let i = 0; i < itemIds.length; i += 20) await buscarLote(itemIds.slice(i, i + 20));
      // repescagem: os que ficaram sem nome, um a um
      const faltam = itemIds.filter(id => !itemsData[id]);
      if (faltam.length) await emParalelo(faltam, 3, async id => {
        for (let t = 0; t < 3; t++) {
          try {
            const r = await fetch(`https://api.mercadolibre.com/items/${id}?attributes=id,title,price,original_price,seller_custom_field,attributes,thumbnail,permalink,catalog_listing,available_quantity`, { headers: HP });
            if (r.status === 429) { await esperar(800 * (t + 1)); continue; }
            if (r.ok) { const it = await r.json(); if (it?.id) itemsData[it.id] = it; }
            return;
          } catch (e) { return; }
        }
      });

      // Montar resultado final
      const resultadoBruto = itemIds.map(itemId => {
        const p = itemMap[itemId];
        const item = itemsData[itemId] || {};
        // SKU: mesmo caminho da action ofertas-ml (seller_custom_field ou atributo SELLER_SKU)
        const skuItem = item.seller_custom_field || (item.attributes || []).find(a => a.id === "SELLER_SKU")?.value_name || "";
        const precoOriginal = p.preco_original || item.original_price || item.price || 0;
        const precoDesconto = p.preco_desconto || item.price || 0;
        const desconto = precoOriginal > 0 ? Math.round((1 - precoDesconto / precoOriginal) * 100) : 0;
        const diasRestantes = p.finish_date ? Math.ceil((new Date(p.finish_date) - new Date()) / (1000*60*60*24)) : null;
        return {
          item_id: itemId,
          titulo: item.title || itemId,
          sku: skuItem,
          thumbnail: item.thumbnail || "",
          preco_original: precoOriginal,
          preco_desconto: precoDesconto,
          desconto_pct: desconto,
          permalink: item.permalink || "",
          start_date: p.start_date,
          finish_date: p.finish_date,
          dias_restantes: diasRestantes,
          tipo_promo: p.tipo_promo,
          nome_promo: p.nome_promo,
          promotion_id: p.promotion_id,
          offer_id: p.offer_id,
          estoque: typeof item.available_quantity === "number" ? item.available_quantity : null,
          preco_ml: typeof item.price === "number" ? item.price : null,   // o que o comprador vê agora (vale a promo ativa, não a programada)
          is_catalogo: item.catalog_listing === true,
        };
      });

      // Deduplicar por SKU — manter catálogo se existir, senão qualquer um
      const porSku = {};
      resultadoBruto.forEach(item => {
        const key = item.sku || item.item_id;
        if (!porSku[key]) {
          porSku[key] = item;
        } else {
          // Preferir catálogo (item_id com catalog_listing=true) ou o com maior desconto
          if (item.is_catalogo && !porSku[key].is_catalogo) {
            porSku[key] = item;
          } else if (item.desconto_pct > porSku[key].desconto_pct && !porSku[key].is_catalogo) {
            porSku[key] = item;
          }
        }
      });

      const resultado = Object.values(porSku);

      resultado.sort((a, b) => (a.dias_restantes ?? 9999) - (b.dias_restantes ?? 9999));
      return res.json({ ok: true, promocoes: resultado, seller_id: uid, total: resultado.length });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }


  // ── Ofertas do ML: todas as promoções de cada anúncio (ativas, programadas e propostas) ──
  // Inclui campanhas com co-participação (MARKETPLACE_CAMPAIGN, SMART, PRICE_MATCHING),
  // onde o ML banca parte do desconto (meli_percentage).
  if (req.query.action === "ofertas-ml" && req.method === "GET") {
    try {
      const tk = req.query.token;
      if (!tk) return res.status(400).json({ ok: false, error: "token obrigatório" });
      return res.json(await montarOfertasML(tk));
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // ── Ofertas do ML: varredura completa gravada no Firebase ──
  // Quem mantém /ofertas_ml_cache/{conta} atualizado é o sincronizador da VPS (a cada ~1-2 min).
  // Esta action é o plano B: o OPS chama quando os dados passam de 10 min (VPS parada).
  // GET ?action=ofertas-ml-cache&conta=filial|matriz
  if (req.query.action === "ofertas-ml-cache" && req.method === "GET") {
    const conta = req.query.conta === "matriz" ? "matriz" : "filial";
    const ref = getDb().ref(`/ofertas_ml_cache/${conta}`);
    try {
      const anterior = (await ref.child("itens").once("value")).val() || {};
      const dados = await montarOfertasML(await tokenMLDaConta(conta));
      const mudaram = await gravarOfertas(ref, dados, anterior, "backend");
      return res.json({ ok: true, meta: dados.meta, mudaram });
    } catch (e) {
      try { await ref.child("ultimo_erro").set({ msg: e.message, em: Date.now() }); } catch (_) {}
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // ── Promoções de UM anúncio, direto do ML (o OPS confere antes de Participar) ──
  // GET ?action=oferta-item-atual&conta=filial|matriz&item_id=MLB...
  if (req.query.action === "oferta-item-atual" && req.method === "GET") {
    try {
      const conta = req.query.conta === "matriz" ? "matriz" : "filial";
      const itemId = String(req.query.item_id || "").trim();
      if (!/^MLB\d+$/.test(itemId)) return res.status(400).json({ ok: false, error: "item_id inválido" });
      const ofertas = await ofertasDoItem(itemId, await tokenMLDaConta(conta));
      // já atualiza o Firebase pra todo mundo ver o valor novo
      const ref = getDb().ref(`/ofertas_ml_cache/${conta}/itens/${itemId}/ofertas`);
      if ((await ref.parent.child("item_id").once("value")).exists()) await ref.set(JSON.parse(JSON.stringify(ofertas)));
      return res.json({ ok: true, item_id: itemId, ofertas, em: Date.now() });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // ── Registro de promoções ──
  // /promo_registro/{conta}/{item_id}/{AAAA-MM-DD} = { promo: { nome, tipo, promotion_id, preco, meli_pct, original } | null, preco_lista }
  // Guarda o que estava VALENDO no anúncio naquele dia (a iniciada de menor preço, como na aba Ofertas). As vendas do dia
  // vêm do resumo diário (/vendas_dia/.../por_item), lido na hora da análise. Gravado pela rotina diária (23h50) e a cada
  // análise aberta no OPS (o dia de hoje).
  const _regValendo = (it) => {
    const lista = it ? (Array.isArray(it.ofertas) ? it.ofertas : Object.values(it.ofertas || {})) : [];
    const ini = lista.filter(o => o && o.status === "started" && (o.preco || o.preco_sugerido) > 0);
    const o = ini.length ? ini.reduce((a, b) => (b.preco || b.preco_sugerido) < (a.preco || a.preco_sugerido) ? b : a) : null;
    return JSON.parse(JSON.stringify({
      promo: o ? { nome: o.nome || null, tipo: o.tipo || null, promotion_id: o.promotion_id || null, preco: o.preco || o.preco_sugerido, meli_pct: o.meli_pct || 0, original: o.preco_original || it?.preco || null } : null,
      preco_lista: it?.preco ?? null,
    }));
  };
  const _regDiaSP = (ts) => new Date(ts - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
  async function registrarPromocoes(conta, soItem) {
    const db = getDb(), data = _regDiaSP(Date.now() - 60 * 60 * 1000);   // 1 h de folga: o cron da Vercel às vezes atrasa
    const base = soItem ? { [soItem]: (await db.ref(`/ofertas_ml_cache/${conta}/itens/${soItem}`).once("value")).val() }
                        : ((await db.ref(`/ofertas_ml_cache/${conta}/itens`).once("value")).val() || {});
    const upd = {};
    for (const [id, it] of Object.entries(base)) if (/^MLB\d+$/.test(id) && it) upd[`${id}/${data}`] = _regValendo(it);
    if (Object.keys(upd).length) await db.ref(`/promo_registro/${conta}`).update(upd);
    return Object.keys(upd).length;
  }
  // ── Vendas por dia fechadas → Firebase (/ml_dia_tot, /ml_dia_agg). Roda de madrugada (puxado pelo cron das 00h30)
  // e quando o OPS vê dias faltando. Preenche desde o 1º dia de 6 meses atrás, do mais recente pro mais antigo.
  if (req.query.cron === "dia-agg" || req.query.action === "dia-agg") {
    try {
      const db = getDb(), out = {}, t0 = Date.now();
      const d0 = new Date(); d0.setUTCMonth(d0.getUTCMonth() - 6); d0.setUTCDate(1);
      const jan1 = `${new Date().getUTCFullYear()}-01-01`;   // cobre o ano todo (meta anual) ou 6 meses, o que vier antes
      const desde = d0.toISOString().slice(0, 10) < jan1 ? d0.toISOString().slice(0, 10) : jan1;
      for (const conta of ["filial", "matriz"]) {
        try {
          const tok = await tokenMLDaConta(conta);
          const uid = ((await db.ref(conta === "filial" ? "ml_token_filial" : "ml_token").once("value")).val() || {}).user_id;
          if (!uid) { out[conta] = { erro: "sem user_id" }; continue; }
          out[conta] = await preencherDias(db, tok, uid, desde, conta === "filial" ? 25e3 : Math.max(5e3, 52e3 - (Date.now() - t0)));
        } catch (e) { out[conta] = { erro: e.message }; }
      }
      // Painel Fiscal: o dia que fechou já amanhece com as notas e os impostos prontos
      if (req.query.cron === "dia-agg") {
        const host = req.headers.host || "digoo-backend.vercel.app";
        for (const n of [1, 2]) {
          const dia = new Date(Date.now() - 3 * 3600e3 - n * 864e5).toISOString().slice(0, 10);
          for (const conta of ["filial", "matriz"]) fetch(`https://${host}/api/ml-vendas?action=impostos-dia&conta=${conta}&data=${dia}&montar=1&cadeia=1`).catch(() => {});
        }
        await new Promise(ok => setTimeout(ok, 2000));
      }
      return res.json({ ok: true, ...out });
    } catch (e) { return res.status(500).json({ ok: false, error: e.message }); }
  }

  if (req.query.cron === "promo-registro") {
    try {
      const n = { filial: await registrarPromocoes("filial"), matriz: await registrarPromocoes("matriz") };
      return res.json({ ok: true, registrados: n });
    } catch (e) { return res.status(500).json({ ok: false, error: e.message }); }
  }

  // ── Histórico de promoções de um anúncio ──
  // POST { conta, item_id, dias (até 120) } → períodos (mais recente primeiro): promoção que valia, dias, vendas, bruto e
  // líquido. Dias sem registro (antes do registro existir) viram "reconstruído": agrupados pelo preço médio do dia.
  if (req.query.action === "historico-promocoes" && req.method === "POST") {
    try {
      const conta = req.body?.conta === "matriz" ? "matriz" : "filial";
      const itemId = String(req.body?.item_id || "");
      if (!/^MLB\d+$/.test(itemId)) return res.status(400).json({ ok: false, error: "item_id inválido" });
      const N = Math.min(120, Math.max(7, Number(req.body?.dias) || 90));
      const db = getDb();
      try { await registrarPromocoes(conta, itemId); } catch (e) {}
      const reg = (await db.ref(`/promo_registro/${conta}/${itemId}`).once("value")).val() || {};
      const DIA = 864e5, hoje = Date.now();
      const datas = Array.from({ length: N }, (_, i) => _regDiaSP(hoje - (N - 1 - i) * DIA));
      const dias = await Promise.all(datas.map(async d => {
        let x = null;
        try { x = (await db.ref(`/vendas_dia/${conta}/${d}/por_item/${itemId}`).once("value")).val(); } catch (e) {}
        return { d, u: x?.u || 0, bruto: x?.bruto || 0, liquido: x?.liquido ?? null, sem_liquido: x?.sem_liquido || 0, reg: reg[d] || null };
      }));
      // chave do período: o que valia (registrado) ou a faixa de preço médio de 1% (reconstruído)
      const chave = (x) => x.reg ? (x.reg.promo ? `P|${x.reg.promo.promotion_id || x.reg.promo.tipo}|${Math.round(x.reg.promo.preco * 100)}` : `S|${Math.round((x.reg.preco_lista || 0) * 100)}`)
        : (x.u > 0 ? `?|${Math.round(Math.log(x.bruto / x.u) / Math.log(1.01))}` : null);
      const periodos = [];
      let atual = null;
      for (const x of dias) {
        const k = chave(x);
        if (atual && (k === null || k === atual.k)) { atual.ate = x.d; atual.dias++; atual.vendas += x.u; atual.bruto += x.bruto; if (x.liquido != null && !x.sem_liquido) { atual.liquido += x.liquido; atual.u_liq += x.u; } continue; }
        if (k === null) continue;   // dias sem venda e sem registro antes do primeiro período
        atual = { k, de: x.d, ate: x.d, dias: 1, vendas: x.u, bruto: x.bruto, liquido: x.liquido != null && !x.sem_liquido ? x.liquido : 0, u_liq: x.liquido != null && !x.sem_liquido ? x.u : 0,
          identificado: !!x.reg, promo: x.reg?.promo || null, preco_lista: x.reg?.preco_lista ?? null };
        periodos.push(atual);
      }
      const r2 = (n) => Math.round(n * 100) / 100;
      const out = periodos.reverse().map(({ k, ...p }) => ({ ...p, bruto: r2(p.bruto), liquido: r2(p.liquido),
        preco: p.promo?.preco || (p.vendas > 0 ? r2(p.bruto / p.vendas) : p.preco_lista), compartilhada: (p.promo?.meli_pct || 0) > 0 }));
      return res.json({ ok: true, item_id: itemId, periodos: out });
    } catch (e) { return res.status(500).json({ ok: false, error: e.message }); }
  }

  // ── Custos por anúncio pra margem das ofertas (aba Ofertas do ML) ──
  // Lê as vendas já resumidas dos últimos 14 dias (/vendas_dia/{conta}/{data}/vendas) e devolve, por anúncio:
  // tarifa_pct = a maior % de tarifa vista (a normal; campanhas "com redução" só baixam) e o frete médio por
  // faixa de preço (R$ 0–18,99, 19–48,99, 49–78,99, 79...), só de pedidos com 1 unidade. Guarda 12 h.
  if (req.query.action === "custos-ofertas") {
    try {
      const conta = req.query.conta === "matriz" ? "matriz" : "filial";
      const db = getDb(), alvo = db.ref(`/ofertas_ml_custos/${conta}`);
      const salvo = (await alvo.once("value")).val();
      const salvoNovo = salvo && Object.values(salvo.itens || {}).some(x => x && x.un14 != null);   // cache antigo, sem vendas/dia: recalcula
      if (salvo && salvoNovo && req.query.refresh !== "1" && Date.now() - (salvo.ts || 0) < 12 * 60 * 60 * 1000) return res.json({ ok: true, ...salvo });
      const DIA = 864e5, diaSP = (ts) => new Date(ts - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
      const dias = Array.from({ length: 14 }, (_, i) => diaSP(Date.now() - i * DIA));
      const FAIXAS = [0, 19, 49, 79, 100, 120, 150, 200];
      const faixaDe = (preco) => FAIXAS.reduce((f, x) => preco >= x ? x : f, 0);
      const acc = {};   // item_id → { tarifas: [], fretes: { faixa: [] } }
      await emParalelo(dias, 4, async (d) => {
        const vendas = (await db.ref(`/vendas_dia/${conta}/${d}/vendas`).once("value")).val();
        for (const v of Object.values(vendas || {})) {
          const its = v?.itens || [];
          // unidades vendidas nos 14 dias (todas as vendas, inclusive com mais de um item) → ritmo de vendas do anúncio
          if (v?.status !== "cancelada") for (const x of its) if (x?.item_id) { const ax = acc[x.item_id] = acc[x.item_id] || { tarifas: [], fretes: {}, un: 0 }; ax.un = (ax.un || 0) + (Number(x.qtd) || 1); }
          if (its.length !== 1 || !(v.bruto > 0)) continue;
          const i = its[0], id = i.item_id;
          if (!id) continue;
          const a = acc[id] = acc[id] || { tarifas: [], fretes: {}, un: 0 };
          if (v.tarifa != null) a.tarifas.push(v.tarifa / v.bruto);
          if (v.frete != null && (i.qtd || 1) === 1) (a.fretes[faixaDe(i.preco_unit || v.bruto)] = a.fretes[faixaDe(i.preco_unit || v.bruto)] || []).push(v.frete);
        }
      });
      const itens = {};
      for (const [id, a] of Object.entries(acc)) {
        const t = a.tarifas.filter(x => x > 0 && x < 0.3);
        itens[id] = {
          tarifa_pct: t.length ? Math.round(Math.max(...t) * 10000) / 10000 : null,
          un14: a.un || 0,
          fretes: Object.fromEntries(Object.entries(a.fretes).map(([f, xs]) => [f, { media: Math.round(xs.reduce((s, x) => s + x, 0) / xs.length * 100) / 100, n: xs.length }])),
        };
      }
      const out = { ts: Date.now(), itens };
      await alvo.set(out);
      return res.json({ ok: true, ...out });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // ── Datas das campanhas do ML (início, fim e prazo pra aderir) ──
  // A lista de ofertas por anúncio quase nunca traz as datas; o cadastro da campanha traz.
  // Guarda em /ofertas_ml_campanhas/{promotion_id} (separado do cache que a VPS reescreve) e
  // só rebusca depois de 6 h. POST { conta, campanhas: [{ id, tipo }] } — até 60 por chamada.
  if (req.query.action === "datas-campanhas" && req.method === "POST") {
    try {
      const conta = req.body?.conta === "matriz" ? "matriz" : "filial";
      const lista = (Array.isArray(req.body?.campanhas) ? req.body.campanhas : [])
        .filter(c => c && /^[\w-]+$/.test(String(c.id || "")) && /^[A-Z_]+$/.test(String(c.tipo || ""))).slice(0, 60);
      if (!lista.length) return res.json({ ok: true, datas: {} });
      const db = getDb(), raiz = db.ref("/ofertas_ml_campanhas");
      const token = await tokenMLDaConta(conta);
      const datas = {};
      await emParalelo(lista, 4, async ({ id, tipo }) => {
        const atual = (await raiz.child(id).once("value")).val();
        if (atual && Date.now() - (atual.ts || 0) < 6 * 60 * 60 * 1000) { datas[id] = atual; return; }
        try {
          const r = await mlFetch(`https://api.mercadolibre.com/seller-promotions/promotions/${id}?promotion_type=${encodeURIComponent(tipo)}&app_version=v2`, token);
          if (!r.ok) return;
          const d = await r.json();
          const v = JSON.parse(JSON.stringify({ ts: Date.now(), inicio: d.start_date || null, fim: d.finish_date || d.end_date || null, prazo: d.deadline_date || null }));
          await raiz.child(id).set(v);
          datas[id] = v;
        } catch (e) {}
      });
      return res.json({ ok: true, datas });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // ── Renova o token do ML de uma conta (usado pelo sincronizador da VPS) ──
  // Não devolve o token: só renova e grava no Firebase. GET ?action=renovar-token-ml&conta=filial|matriz
  if (req.query.action === "renovar-token-ml" && req.method === "GET") {
    try {
      const conta = req.query.conta === "matriz" ? "matriz" : "filial";
      await tokenMLDaConta(conta);
      const tk = (await getDb().ref(conta === "filial" ? "ml_token_filial" : "ml_token").once("value")).val();
      return res.json({ ok: true, expires_at: tk?.expires_at || null });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // ── Teste de conciliação (só leitura, não grava nada) ──
  // GET ?action=diag-conciliacao&conta=filial|matriz&n=20
  // Para as últimas N vendas pagas: o que o ML diz que deveria sobrar x o que o Mercado Pago diz que ficou.
  if (req.query.action === "diag-conciliacao" && req.method === "GET") {
    try {
      const conta = req.query.conta === "matriz" ? "matriz" : "filial";
      const n = Math.min(Math.max(Number(req.query.n) || 20, 1), 30);
      const tk = await tokenMLDaConta(conta);
      const tkInfo = (await getDb().ref(conta === "filial" ? "ml_token_filial" : "ml_token").once("value")).val() || {};
      let uid = tkInfo.user_id;
      if (!uid) { const me = await (await mlFetch("https://api.mercadolibre.com/users/me", tk)).json(); uid = me.id; }
      const ler = async url => { try { const r = await mlFetch(url, tk); const t = await r.text(); let b; try { b = JSON.parse(t); } catch { b = t.slice(0, 200); } return { status: r.status, body: b }; } catch (e) { return { status: 0, body: e.message }; } };
      const r2 = v => Math.round((Number(v) || 0) * 100) / 100;
      // Vendas mais recentes (pagas há pelo menos 1 dia, pra ter dados de pagamento)
      // vendas de pelo menos 2 dias atrás (as de hoje ainda não têm o pagamento/frete fechados)
      const ate = new Date(Date.now() - 2 * 864e5 - 3 * 3600e3).toISOString().slice(0, 19) + ".000-03:00";
      const busca = await ler(`https://api.mercadolibre.com/orders/search?seller=${uid}&order.status=paid&order.date_created.to=${encodeURIComponent(ate)}&sort=date_desc&limit=${Math.min(n, 50)}`);
      const pedidos = (busca.body?.results || []).slice(0, n);
      if (!pedidos.length) return res.json({ ok: false, conta, motivo: "nenhuma venda retornada pela busca do ML", busca_status: busca.status, busca_resposta: typeof busca.body === "string" ? busca.body : { total: busca.body?.paging?.total, erro: busca.body?.message || busca.body?.error || null }, seller: uid });
      const vendas = [];
      for (const o of pedidos) {
        const itens = (o.order_items || []).map(it => ({ titulo: it.item?.title, sku: it.item?.seller_sku || null, qtd: it.quantity, preco_unit: it.unit_price, tarifa_unit: it.sale_fee, preco_cheio_unit: it.full_unit_price }));
        const bruto = r2(itens.reduce((s, i) => s + i.preco_unit * i.qtd, 0));
        const tarifaML = r2(itens.reduce((s, i) => s + (Number(i.tarifa_unit) || 0) * i.qtd, 0));
        // Frete pago pelo vendedor
        let frete = null, freteBruto = null;
        if (o.shipping?.id) {
          const c = await ler(`https://api.mercadolibre.com/shipments/${o.shipping.id}/costs`);
          freteBruto = c.status === 200 ? { senders: c.body?.senders, gross_amount: c.body?.gross_amount } : { erro: c.status };
          if (c.status === 200) frete = r2((c.body?.senders || []).reduce((s, x) => s + (Number(x.cost) || 0), 0));
        }
        // Pagamentos no Mercado Pago
        const pags = [];
        for (const p of o.payments || []) {
          const mp = await ler(`https://api.mercadopago.com/v1/payments/${p.id}`);
          const b = mp.body || {};
          pags.push(mp.status !== 200 ? { id: p.id, erro: mp.status, msg: typeof b === "string" ? b : b.message } : {
            id: p.id, status: b.status, status_detail: b.status_detail,
            valor: b.transaction_amount, liquido: b.transaction_details?.net_received_amount,
            total_pago: b.transaction_details?.total_paid_amount, cupom: b.coupon_amount,
            tarifas: (b.fee_details || []).map(f => ({ tipo: f.type, valor: f.amount, quem: f.fee_payer })),
            liberacao: b.money_release_date, liberado: b.money_release_status,
            reembolsado: b.transaction_amount_refunded,
          });
        }
        const liquidoMP = pags.every(x => x.liquido != null) ? r2(pags.reduce((s, x) => s + x.liquido, 0)) : null;
        const esperado = frete != null ? r2(bruto - tarifaML - frete) : null;
        vendas.push({
          venda: o.id, data: o.date_created, itens, bruto, tarifa_ml: tarifaML, frete_vendedor: frete,
          esperado_pelo_ml: esperado, liquido_mp: liquidoMP,
          diferenca: esperado != null && liquidoMP != null ? r2(liquidoMP - esperado) : null,
          pagamentos: pags, frete_detalhe: freteBruto,
        });
      }
      const comDif = vendas.filter(v => v.diferenca != null);
      return res.json({
        ok: true, conta, vendas_testadas: vendas.length,
        resumo: {
          batem_ate_10_centavos: comDif.filter(v => Math.abs(v.diferenca) <= 0.10).length,
          diferentes: comDif.filter(v => Math.abs(v.diferenca) > 0.10).length,
          sem_dado_para_comparar: vendas.length - comDif.length,
          pagamentos_sem_acesso_mp: vendas.reduce((s, v) => s + v.pagamentos.filter(p => p.erro).length, 0),
        },
        vendas,
      });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // ── Painel de Vendas (aba Mercado Livre → Vendas) ──
  // GET ?action=painel-vendas&conta=filial|matriz&data=AAAA-MM-DD
  // Monta as vendas do dia (núcleo em lib/vendas-painel-core.js, o mesmo da VPS) e grava o resumo em
  // /vendas_dia/{conta}/{data}, que o OPS lê direto. Dias grandes voltam com parcial:true — o OPS chama de novo.
  if (req.query.action === "painel-vendas" && req.method === "GET") {
    try {
      const conta = req.query.conta === "matriz" ? "matriz" : "filial";
      const data = /^\d{4}-\d{2}-\d{2}$/.test(req.query.data || "") ? req.query.data : hojeSP();
      const tk = await tokenMLDaConta(conta);
      const tkInfo = (await getDb().ref(conta === "filial" ? "ml_token_filial" : "ml_token").once("value")).val() || {};
      let uid = tkInfo.user_id;
      if (!uid) { const me = await (await mlFetch("https://api.mercadolibre.com/users/me", tk)).json(); uid = me.id; }
      const resumo = await montarDiaVendas({ db: getDb(), token: tk, uid, conta, data, mlFetch, emParalelo, limiteMs: 40e3, origem: "backend" });
      return res.json(resumo);
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // ── Impostos das notas de um dia, por pedido (margem líquida na aba Vendas) ──
  // GET ?action=impostos-dia&conta=filial|matriz&data=AAAA-MM-DD
  // Lê o detalhe que o painel de vendas já guardou de cada nota (/vendas_painel/{conta}/{data}/pedidos/{id}/nf)
  // e grava um resumo pequeno em /vendas_impostos/{conta}/{data}: { pedidos: {id: {icms, difal, fcp, st, ipi, pis, cofins}}, atualizado_em }.
  // Só entra pedido com nota emitida (número > 0). CBS/IBS de 2026 ficam de fora: são só teste, não se pagam.
  if (req.query.action === "impostos-dia" && req.method === "GET") {
    try {
      const conta = req.query.conta === "matriz" ? "matriz" : "filial";
      const data = /^\d{4}-\d{2}-\d{2}$/.test(req.query.data || "") ? req.query.data : hojeSP();
      let ped = (await getDb().ref(`/vendas_painel/${conta}/${data}/pedidos`).once("value")).val() || {};
      // Dia ainda não montado (ninguém abriu em Vendas): monta agora, igual ao painel-vendas.
      // Dia grande pode voltar parcial: o OPS chama de novo.
      let parcial = false;
      const t0 = Date.now();
      // o resumo (/vendas_dia) só é gravado com o dia completo: sem ele, o cache pode estar pela metade
      const resumoExiste = (await getDb().ref(`/vendas_dia/${conta}/${data}`).once("value")).exists();
      let tk = null, uid = null;
      const credenciais = async () => {
        if (tk) return;
        tk = await tokenMLDaConta(conta);
        const tkInfo = (await getDb().ref(conta === "filial" ? "ml_token_filial" : "ml_token").once("value")).val() || {};
        uid = tkInfo.user_id;
        if (!uid) { const me = await (await mlFetch("https://api.mercadolibre.com/users/me", tk)).json(); uid = me.id; }
      };
      if (!resumoExiste) {   // dia completo já montado não é refeito (só busca as notas que faltam, abaixo)
        await credenciais();
        const resumo = await montarDiaVendas({ db: getDb(), token: tk, uid, conta, data, mlFetch, emParalelo, limiteMs: 30e3, origem: "backend" });
        parcial = !!resumo?.parcial;
        ped = (await getDb().ref(`/vendas_painel/${conta}/${data}/pedidos`).once("value")).val() || {};
      }
      // Pedido sem nota guardada: o painel de vendas só procura a nota por 5 dias, então dia antigo
      // montado antes de a nota sair fica sem ela. Busca aqui (sem limite de idade) e guarda no cache.
      // Pedido que o ML diz não ter nota fica marcado (nf_sem) para não procurar de novo.
      const semNota = Object.entries(ped).filter(([, p]) => p && p.status !== "cancelled" && !Number(p.nf?.numero) && !p.nf_sem);
      if (semNota.length && !parcial) {
        await credenciais();
        const achadas = {};
        await emParalelo(semNota, 6, async ([id]) => {
          if (Date.now() - t0 > 40e3) { parcial = true; return; }
          try {
            const r = await mlFetch(`https://api.mercadolibre.com/users/${uid}/invoices/orders/${id}`, tk);
            if (r.status === 404) { achadas[id] = { nf_sem: true }; return; }
            if (!r.ok) return;
            const nf = resumirNota(await r.json());
            if (Number(nf?.numero)) achadas[id] = { nf, nf_tentou_em: Date.now() };
          } catch (_) {}
        });
        const upd = {};
        for (const [id, v] of Object.entries(achadas)) { for (const [f, x] of Object.entries(v)) upd[`${id}/${f}`] = x; ped[id] = { ...ped[id], ...v }; }
        if (Object.keys(upd).length) await getDb().ref(`/vendas_painel/${conta}/${data}/pedidos`).update(JSON.parse(JSON.stringify(upd)));
      }
      const pedidos = {};
      for (const [id, p] of Object.entries(ped)) {
        const nf = p?.nf, im = nf?.impostos;
        if (!nf || !Number(nf.numero)) continue;
        if (/cancel/i.test(String(nf.status || ""))) continue;   // nota cancelada não entra
        // nota emitida mas sem o detalhe dos impostos: entra no faturamento, não nos impostos
        if (!im) { pedidos[id] = { nf: String(nf.id || nf.numero), valor: Math.round((Number(nf.valor) || 0) * 100) / 100, semImp: true }; continue; }
        const r = v => Math.round((Number(v) || 0) * 100) / 100;
        pedidos[id] = { nf: String(nf.id || nf.numero), valor: r(nf.valor), icms: r(im.icms), difal: r(im.difal), fcp: r(im.fcp), st: r(im.st), ipi: r(im.ipi), pis: r(im.pis), cofins: r(im.cofins) };
      }
      const out = { v: 4, pedidos, atualizado_em: Date.now(), ...(parcial ? { parcial: true } : {}) };
      await getDb().ref(`/vendas_impostos/${conta}/${data}`).set(out);
      // modo cadeia (cron da madrugada): dia grande continua sozinho até completar
      const elo = Number(req.query.cadeia || 0);
      if (parcial && elo > 0 && elo < 10) {
        fetch(`https://${req.headers.host || "digoo-backend.vercel.app"}/api/ml-vendas?action=impostos-dia&conta=${conta}&data=${data}&montar=1&cadeia=${elo + 1}`).catch(() => {});
        await new Promise(ok => setTimeout(ok, 1500));
      }
      return res.json({ ok: true, ...out });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // ── Saldo MP (aba Mercado Livre → Saldo MP) ──
  // GET ?action=saldo-mp&conta=filial|matriz&de=AAAA-MM-DD&ate=AAAA-MM-DD[&novo=1]
  // Pede ao Mercado Pago o relatório de liberações do período (extrato oficial do saldo disponível),
  // acompanha até ficar pronto, baixa e agrupa. Estado em /saldo_mp/{conta}/{de}_{ate}.
  // Respostas: { status: "gerando" } (o OPS chama de novo em ~15s) | { status: "pronto", resultado } | { status: "erro" }
  // ── Custo de publicidade (Mercado Ads · Product Ads) de um período ──
  // ?action=ads-custo&conta=filial&de=AAAA-MM-DD&ate=AAAA-MM-DD → { ok, custo, campanhas }
  // Soma metrics.cost de todas as campanhas do anunciante. Período fechado fica em /ads_custo/{conta}/{de}_{ate}.
  if (req.query.action === "ads-custo" && req.method === "GET") {
    const t0 = Date.now();
    const esperar = ms => new Promise(ok => setTimeout(ok, ms));
    try {
      const conta = req.query.conta === "matriz" ? "matriz" : "filial";
      const dataOk = d => /^\d{4}-\d{2}-\d{2}$/.test(d || "");
      const de = req.query.de, ate = req.query.ate;
      if (!dataOk(de) || !dataOk(ate) || ate < de) return res.status(400).json({ ok: false, erro: "passe de= e ate= (AAAA-MM-DD)" });
      const hojeBr = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
      const cacheRef = getDb().ref(`/ads_custo/${conta}/${de}_${ate}`);
      const cache = (await cacheRef.once("value")).val();
      if (cache?.ok && (ate < hojeBr) && req.query.novo !== "1") return res.json(cache);
      const tk = await tokenMLDaConta(conta);
      const tkInfo = (await getDb().ref(conta === "filial" ? "ml_token_filial" : "ml_token").once("value")).val() || {};
      const H = v => ({ Authorization: `Bearer ${tk}`, "Api-Version": String(v) });
      const ra = await fetch(`https://api.mercadolibre.com/advertising/advertisers?product_id=PADS${tkInfo.user_id ? `&user_id=${tkInfo.user_id}` : ""}`, { headers: H(1) });
      const ja = await ra.json().catch(() => ({}));
      if (ra.status === 404) { const out = { ok: true, custo: 0, campanhas: 0, sem_ads: true, atualizado_em: Date.now() }; if (ate < hojeBr) await cacheRef.set(out); return res.json(out); }
      if (!ra.ok) return res.json({ ok: false, erro: `anunciante: HTTP ${ra.status}`, detalhe: String(ja.message || ja.error || JSON.stringify(ja)).slice(0, 160) });
      const advs = (ja.advertisers || []).filter(a => !a.site_id || a.site_id === "MLB");
      if (!advs.length) { const out = { ok: true, custo: 0, campanhas: 0, sem_ads: true, atualizado_em: Date.now() }; if (ate < hojeBr) await cacheRef.set(out); return res.json(out); }
      let custo = 0, campanhas = 0;
      // a API aceita no máximo 90 dias por consulta
      const janelas = [];
      for (let ini = de; ini <= ate;) {
        const f = new Date(`${ini}T12:00:00Z`); f.setUTCDate(f.getUTCDate() + 89);
        const fim = f.toISOString().slice(0, 10) < ate ? f.toISOString().slice(0, 10) : ate;
        janelas.push([ini, fim]);
        const p = new Date(`${fim}T12:00:00Z`); p.setUTCDate(p.getUTCDate() + 1); ini = p.toISOString().slice(0, 10);
      }
      // Caminho atual da doc (Product Ads para Catálogo e User Products): /advertising/{SITE}/advertisers/{id}/product_ads/campaigns/search
      // com metrics_summary=true; os antigos ficam de reserva. Janela de no máximo 90 dias.
      const caminhos = adv => [
        `https://api.mercadolibre.com/advertising/${adv.site_id || "MLB"}/advertisers/${adv.advertiser_id}/product_ads/campaigns/search`,
        `https://api.mercadolibre.com/marketplace/advertising/${adv.site_id || "MLB"}/advertisers/${adv.advertiser_id}/product_ads/campaigns/search`,
        `https://api.mercadolibre.com/advertising/advertisers/${adv.advertiser_id}/product_ads/campaigns`,
      ];
      const tentativas = [];
      for (const adv of advs) {
        for (const [d1, d2] of janelas) {
          let lido = false;
          for (const base of caminhos(adv)) {
            let soma = 0, ok = true;
            const vistos = new Set();
            for (let offset = 0; offset < 5000; offset += 50) {
              if (Date.now() - t0 > 45000) { ok = false; tentativas.push("demorou demais lendo as campanhas"); break; }
              const url = `${base}?limit=50&offset=${offset}&date_from=${d1}&date_to=${d2}&metrics=cost&metrics_summary=true`;
              let r = await fetch(url, { headers: H(2) });
              if (r.status === 429) { await esperar(1500); r = await fetch(url, { headers: H(2) }); }
              const j = await r.json().catch(() => ({}));
              if (!r.ok) { ok = false; tentativas.push(`${base.replace("https://api.mercadolibre.com", "")} → HTTP ${r.status} ${String(j.message || j.error || "").slice(0, 80)}`); break; }
              if (offset === 0 && j.metrics_summary && j.metrics_summary.cost != null) { soma = Number(j.metrics_summary.cost) || 0; campanhas += j.paging?.total || 0; break; }
              const lista = (j.results || []).filter(c => { const id = c.id ?? c.campaign_id; if (id == null) return true; if (vistos.has(id)) return false; vistos.add(id); return true; });
              for (const c of lista) { soma += Number(c.metrics?.cost) || 0; if (Number(c.metrics?.cost) > 0) campanhas++; }
              const total = Number(j.paging?.total);
              if (lista.length < 50 || (total > 0 && offset + 50 >= total)) break;   // fim (ou a API repetiu a página)
            }
            if (ok) { custo += soma; lido = true; break; }
          }
          if (!lido) return res.json({ ok: false, erro: "o ML recusou a leitura do Ads", detalhe: tentativas.slice(-3).join(" | ") });
        }
      }
      const out = { ok: true, custo: Math.round(custo * 100) / 100, campanhas, atualizado_em: Date.now() };
      if (ate < hojeBr) await cacheRef.set(out);
      return res.json(out);
    } catch (e) {
      return res.status(500).json({ ok: false, erro: e.message });
    }
  }

  if (req.query.action === "saldo-mp" && req.method === "GET") {
    try {
      const conta = req.query.conta === "matriz" ? "matriz" : "filial";
      const dataOk = d => /^\d{4}-\d{2}-\d{2}$/.test(d || "");
      if (!dataOk(req.query.de) || !dataOk(req.query.ate)) return res.status(400).json({ ok: false, error: "passe de= e ate= (AAAA-MM-DD)" });
      const de = req.query.de, ate = req.query.ate;
      const ref = getDb().ref(`/saldo_mp/${conta}/${de}_${ate}`);
      let atual = (await ref.once("value")).val();
      const forcar = req.query.novo === "1";
      if (atual?.status === "pronto" && !forcar) return res.json({ ok: true, ...atual });
      const tk = await tokenMLDaConta(conta);
      const tkInfo = (await getDb().ref(conta === "filial" ? "ml_token_filial" : "ml_token").once("value")).val() || {};
      const uid = tkInfo.user_id;
      const MP = "https://api.mercadopago.com/v1/account/release_report";
      // chamada ao MP que devolve a resposta mesmo em erro (para mostrar o passo e o motivo)
      const mp = async (passo, url, opts = {}) => {
        let ultimo;
        for (let t = 0; t < 2; t++) {
          const r = await fetch(url, { ...opts, headers: { Authorization: `Bearer ${tk}`, ...(opts.headers || {}) } });
          if (r.status < 500) return r;
          ultimo = `${passo}: Mercado Pago respondeu HTTP ${r.status} — ${(await r.text()).slice(0, 200)}`;
          await esperar(1500);
        }
        throw new Error(ultimo);
      };
      const begin = new Date(`${de}T00:00:00-03:00`).toISOString().replace(/\.\d+Z$/, "Z");
      const fimDia = new Date(`${ate}T23:59:59-03:00`).getTime();
      const end = new Date(Math.min(fimDia, Date.now() - 5 * 60e3)).toISOString().replace(/\.\d+Z$/, "Z");

      // configuração do relatório (a Filial nunca tinha configurado)
      let colunas = COLUNAS_RELATORIO;
      const cfgR = await mp("ler configuração do relatório", `${MP}/config`);
      if (cfgR.status === 404) {
        // copia a configuração que já funciona na outra conta (a Matriz tem); senão, usa uma mínima
        const outra = conta === "filial" ? "matriz" : "filial";
        let corpos = [];
        try {
          const tkOutra = await tokenMLDaConta(outra);
          const ro = await fetch(`${MP}/config`, { headers: { Authorization: `Bearer ${tkOutra}` } });
          if (ro.ok) {
            const base = await ro.json();
            for (const k of ["id", "user_id", "date_created", "last_modified"]) delete base[k];
            base.file_name_prefix = `release-${uid}`;
            if (base.execute_after_withdrawal === undefined) base.execute_after_withdrawal = false;
            corpos.push(base);
          }
        } catch (_) {}
        corpos.push({ file_name_prefix: `release-${uid}`, display_timezone: "GMT-03", report_language: "pt", separator: ";", scheduled: false,
          execute_after_withdrawal: false, frequency: { hour: 0, type: "daily", value: "" }, columns: COLUNAS_RELATORIO.map(key => ({ key })) });
        let okCfg = false, ultimoErro = "";
        for (const corpo of corpos) {
          const novo = await fetch(`${MP}/config`, { method: "POST", headers: { Authorization: `Bearer ${tk}`, "Content-Type": "application/json" }, body: JSON.stringify(corpo) });
          if (novo.ok) { okCfg = true; break; }
          ultimoErro = `HTTP ${novo.status} — ${(await novo.text()).slice(0, 200)}`;
        }
        if (!okCfg) return res.json({ ok: false, status: "erro", error: `configurar relatório: ${ultimoErro}. Se continuar, gere uma vez o relatório "Liberações" no site do Mercado Pago da ${conta === "filial" ? "Filial" : "Matriz"} — isso cria a configuração.` });
      } else if (cfgR.ok) {
        const cfg = await cfgR.json().catch(() => null);
        if (Array.isArray(cfg?.columns) && cfg.columns.length) colunas = cfg.columns.map(c => String(c.key || "").toUpperCase());
      }

      // pede o relatório do período
      if (!atual?.pedido_em || forcar || atual.status === "erro") {
        const pr = await mp("pedir relatório", MP, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ begin_date: begin, end_date: end }) });
        if (!pr.ok && pr.status !== 202) return res.json({ ok: false, status: "erro", error: `o Mercado Pago recusou gerar o relatório (HTTP ${pr.status}): ${(await pr.text()).slice(0, 200)}` });
        atual = { status: "gerando", pedido_em: Date.now(), begin, end };
        await ref.set(atual);
        return res.json({ ok: true, status: "gerando" });
      }

      // procura o relatório pronto na lista
      const lr = await mp("listar relatórios", `${MP}/list`);
      const lista = lr.ok ? await lr.json().catch(() => []) : [];
      const mesmoInstante = (a, b) => Math.abs(new Date(a).getTime() - new Date(b).getTime()) < 2000;
      const arr = Array.isArray(lista) ? lista : (Array.isArray(lista?.results) ? lista.results : []);
      // o relatório pedido: mesmas datas, ou o mais novo criado depois do pedido (o MP às vezes ajusta as datas)
      const novos = arr.filter(x => x.file_name && new Date(x.date_created).getTime() >= atual.pedido_em - 2 * 60e3)
        .sort((a, b) => String(b.date_created).localeCompare(String(a.date_created)));
      const cand = novos.find(x => mesmoInstante(x.begin_date, atual.begin) && mesmoInstante(x.end_date, atual.end)) || novos[0];
      const pronto = cand && !/pending|processing|waiting|generat|queued|progress/i.test(String(cand.status || ""));
      if (!pronto) {
        const ultimos = arr.slice(0, 3).map(x => ({ criado: x.date_created, de: x.begin_date, ate: x.end_date, status: x.status, arquivo: x.file_name }));
        if (Date.now() - atual.pedido_em > 30 * 60e3) { await ref.update({ status: "erro" }); return res.json({ ok: false, status: "erro", error: `o Mercado Pago não entregou o relatório em 30 min. Últimos na lista: ${JSON.stringify(ultimos)}` }); }
        return res.json({ ok: true, status: "gerando", desde: atual.pedido_em, lista: ultimos, total_lista: arr.length });
      }
      const dr = await mp("baixar relatório", `${MP}/${encodeURIComponent(cand.file_name)}`);
      if (!dr.ok) return res.json({ ok: false, status: "erro", error: `não consegui baixar o relatório (HTTP ${dr.status})` });
      const resultado = lerRelatorioLiberacoes(await dr.text(), colunas);
      if (!resultado) return res.json({ ok: false, status: "erro", error: "relatório veio vazio" });
      const salvo = { status: "pronto", pedido_em: atual.pedido_em, begin: atual.begin, end: atual.end, arquivo: cand.file_name, gerado_em: Date.now(), resultado };
      await ref.set(JSON.parse(JSON.stringify(salvo)));
      return res.json({ ok: true, ...salvo });
    } catch (e) {
      return res.json({ ok: false, status: "erro", error: e.message });
    }
  }

  // GET ?action=cert-info → só os dados públicos (titular, validade, uso) + se a VPS já publicou a chave
  if (req.query.action === "cert-info" && req.method === "GET") {
    try {
      const [info, criada] = await Promise.all([
        getDb().ref("/certificados_info").once("value").then(s => s.val() || {}),
        getDb().ref("/certificados_chave/criada_em").once("value").then(s => s.val()),
      ]);
      return res.json({ ok: true, info, vps: !!criada });
    } catch (e) { return res.status(500).json({ ok: false, error: e.message }); }
  }

  // ── Certificado digital (Configurações → Certificado digital) ──
  // POST ?action=cert-enviar { conta, pfx (base64), senha }
  // Confere senha, CNPJ e validade; guarda chave+certificado CRIPTOGRAFADOS com a chave pública da VPS
  // (/certificados_chave/publica). Só a VPS (capturadores) consegue abrir. Nada sai em claro.
  if (req.query.action === "cert-enviar" && req.method === "POST") {
    try {
      const forge = (await import("node-forge")).default;
      const { conta, pfx, senha } = req.body || {};
      const CNPJ = { matriz: "40981026000182", filial: "40981026000344" }[conta];
      if (!CNPJ) return res.status(400).json({ ok: false, error: "Conta inválida." });
      if (!pfx || typeof senha !== "string" || !senha) return res.status(400).json({ ok: false, error: "Anexe o arquivo e digite a senha." });
      let p12;
      try { p12 = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(forge.util.decode64(pfx)), false, senha); }
      catch (e) { return res.status(400).json({ ok: false, error: /MAC|password|senha/i.test(e.message) ? "A senha não abre esse certificado." : "Esse arquivo não parece um certificado .pfx válido." }); }
      const sacos = t => Object.values(p12.getBags({ bagType: t }))[0] || [];
      const chave = [...sacos(forge.pki.oids.pkcs8ShroudedKeyBag), ...sacos(forge.pki.oids.keyBag)].map(b => b.key).find(Boolean);
      const certs = sacos(forge.pki.oids.certBag).map(b => b.cert).filter(Boolean);
      if (!chave || !certs.length) return res.status(400).json({ ok: false, error: "O arquivo não tem a chave e o certificado juntos." });
      const folha = certs.find(c => c.publicKey?.n && chave.n && c.publicKey.n.equals(chave.n)) || certs[0];
      const der = forge.asn1.toDer(forge.pki.certificateToAsn1(folha)).getBytes();
      if (!der.includes(CNPJ)) return res.status(400).json({ ok: false, error: `Esse certificado não é do CNPJ da ${conta === "matriz" ? "Matriz" : "Filial"}.` });
      const validade = folha.validity.notAfter;
      if (validade.getTime() < Date.now()) return res.status(400).json({ ok: false, error: `Esse certificado venceu em ${validade.toLocaleDateString("pt-BR")}.` });
      const pub = (await getDb().ref("/certificados_chave/publica").once("value")).val();
      if (!pub) return res.status(409).json({ ok: false, error: "A VPS ainda não foi configurada para receber certificados." });
      // PEM em vez do .pfx: os capturadores não dependem do algoritmo do arquivo (OpenSSL 3 recusa .pfx antigos)
      const pacote = JSON.stringify({
        key: forge.pki.privateKeyToPem(chave),
        cert: [folha, ...certs.filter(c => c !== folha)].map(c => forge.pki.certificateToPem(c)).join(""),
      });
      const crypto = await import("node:crypto");
      const k = crypto.randomBytes(32), iv = crypto.randomBytes(12);
      const cif = crypto.createCipheriv("aes-256-gcm", k, iv);
      const dados = Buffer.concat([cif.update(pacote, "utf8"), cif.final()]);
      const cripto = {
        k: crypto.publicEncrypt({ key: pub, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, k).toString("base64"),
        iv: iv.toString("base64"), tag: cif.getAuthTag().toString("base64"), dados: dados.toString("base64"),
      };
      const attr = (nome, campo) => (nome.getField(campo) || {}).value || null;
      const info = {
        titular: attr(folha.subject, "CN"), emissor: attr(folha.issuer, "CN"), cnpj: CNPJ,
        validade: validade.toISOString(), inicio: folha.validity.notBefore.toISOString(),
        serie: folha.serialNumber, enviado_em: Date.now(), usado_em: null, erro: null,
      };
      await getDb().ref(`/certificados_cripto/${conta}`).set(cripto);
      await getDb().ref(`/certificados_info/${conta}`).set(info);
      return res.json({ ok: true, info });
    } catch (e) { return res.status(500).json({ ok: false, error: e.message }); }
  }

  // ── TEMPORÁRIO: conferência de alíquota de ICMS por SKU (subaba "ICMS (temp)") ──
  // GET ?action=conf-icms&dias=30 → lê as notas já salvas em /vendas_painel (duas contas), calcula ICMS ÷ valor
  // de cada nota, agrupa por SKU e abre 1 nota completa por SKU+alíquota para pegar NCM, UF e CFOP. Só leitura.
  if (req.query.action === "conf-icms" && req.method === "GET") {
    try {
      const inicio = Date.now();
      const dias = Math.min(Math.max(parseInt(req.query.dias) || 30, 1), 60);
      const hoje = hojeSP();
      const datas = Array.from({ length: dias }, (_, i) => new Date(new Date(hoje + "T12:00:00Z").getTime() - i * 864e5).toISOString().slice(0, 10));
      const FAIXAS = [0, 4, 7, 12, 18];
      const faixaDe = pct => { const f = FAIXAS.reduce((a, b) => Math.abs(b - pct) < Math.abs(a - pct) ? b : a); return Math.abs(f - pct) <= 1.5 ? `${f}%` : "outra"; };
      const grupos = {}, amostras = [];
      let notas = 0, varios = 0, semImposto = 0, diasComNota = new Set();
      for (const conta of ["filial", "matriz"]) {
        const snaps = await Promise.all(datas.map(d => getDb().ref(`/vendas_painel/${conta}/${d}/pedidos`).once("value").then(s => [d, s.val() || {}])));
        for (const [d, peds] of snaps) for (const p of Object.values(peds)) {
          if (!p?.nf || p.status === "cancelled") continue;
          const imp = p.nf.impostos, valor = Number(p.nf.valor) || 0;
          if (!imp || !valor) { semImposto++; continue; }
          const skus = [...new Set((p.itens || []).map(i => i.sku || "?"))];
          if (skus.length !== 1) { varios++; continue; }
          notas++; diasComNota.add(d);
          const pct = Math.round((Number(imp.icms) || 0) / valor * 10000) / 100;
          const fx = faixaDe(pct);
          const g = grupos[`${conta}|${skus[0]}`] = grupos[`${conta}|${skus[0]}`] || { conta, sku: skus[0], titulo: p.itens?.[0]?.titulo || null, faixas: {} };
          const f = g.faixas[fx] = g.faixas[fx] || { n: 0, difal: 0, pcts: [], exemplo: null };
          f.n++; if (Number(imp.difal) > 0) f.difal++;
          if (f.pcts.length < 6 && !f.pcts.includes(pct)) f.pcts.push(pct);
          if (!f.exemplo) { f.exemplo = { pedido: p.id, data: d, nf: p.nf.numero || null }; amostras.push({ conta, f }); }
        }
      }
      // 1 nota completa por SKU+alíquota: NCM, UF de destino, CFOP e o que vier de alíquota no item
      const tokens = {}, uids = {};
      for (const c of ["filial", "matriz"]) {
        tokens[c] = await tokenMLDaConta(c).catch(() => null);
        uids[c] = ((await getDb().ref(c === "filial" ? "ml_token_filial" : "ml_token").once("value")).val() || {}).user_id;
      }
      const achaAliq = (o, prof = 0) => {
        if (!o || typeof o !== "object" || prof > 5) return null;
        for (const [k, v] of Object.entries(o)) {
          if (/^(p_?icms|picms|aliquota_?icms|icms_?rate|icms_?aliquota)$/i.test(k) && v != null && v !== "") return Number(v);
          if (typeof v === "object") { const r = achaAliq(v, prof + 1); if (r != null) return r; }
        }
        return null;
      };
      let camposItem = null, abertas = 0;
      await emParalelo(amostras, 4, async ({ conta, f }) => {
        if (Date.now() - inicio > 45e3 || !tokens[conta]) return;
        try {
          const r = await mlFetch(`https://api.mercadolibre.com/users/${uids[conta]}/invoices/orders/${f.exemplo.pedido}`, tokens[conta]);
          if (!r.ok) return;
          const inv = await r.json(); abertas++;
          const it = (inv.items || [])[0] || {};
          if (!camposItem) camposItem = { item: Object.keys(it), fiscal: it.fiscal_data ? JSON.parse(JSON.stringify(it.fiscal_data)) : null };
          f.exemplo.ncm = it.fiscal_data?.attributes?.ncm || null;
          f.exemplo.cfop = it.fiscal_data?.attributes?.cfop || null;
          f.exemplo.origem = it.fiscal_data?.attributes?.origin ?? it.fiscal_data?.attributes?.origem ?? null;
          f.exemplo.uf_destino = inv.recipient?.address?.state || null;
          f.exemplo.uf_emitente = inv.issuer?.address?.state || null;
          f.exemplo.aliq_item = achaAliq(it);
        } catch (_) {}
      });
      return res.json({
        ok: true, dias, notas, varios_skus: varios, sem_imposto: semImposto, dias_com_nota: diasComNota.size,
        notas_abertas: abertas, de_amostras: amostras.length, campos_item: camposItem,
        grupos: Object.values(grupos).sort((a, b) => a.conta.localeCompare(b.conta) || String(a.sku).localeCompare(String(b.sku))),
      });
    } catch (e) { return res.status(500).json({ ok: false, error: e.message }); }
  }

  // ── Nota fiscal da venda (janela da etiqueta NF na aba Vendas) ──
  // GET ?action=nf-venda&conta=filial|matriz&pedido=ID  → dados da nota (sem documento do comprador)
  if (req.query.action === "nf-venda" && req.method === "GET") {
    try {
      const conta = req.query.conta === "matriz" ? "matriz" : "filial";
      if (!/^\d+$/.test(req.query.pedido || "")) return res.status(400).json({ ok: false, error: "pedido inválido" });
      const tk = await tokenMLDaConta(conta);
      const uid = ((await getDb().ref(conta === "filial" ? "ml_token_filial" : "ml_token").once("value")).val() || {}).user_id;
      const r = await mlFetch(`https://api.mercadolibre.com/users/${uid}/invoices/orders/${req.query.pedido}`, tk);
      if (r.status === 404) return res.json({ ok: false, error: "Essa venda ainda não tem nota no Mercado Livre." });
      if (!r.ok) return res.json({ ok: false, error: `Mercado Livre respondeu HTTP ${r.status}` });
      const inv = await r.json();
      const nf = resumirNota(inv);
      const at = inv.attributes || {};
      return res.json({ ok: true, conta, nf: {
        ...nf,
        situacao: at.status_description || inv.status, protocolo: at.protocol || null, autorizada: at.authorization_date || null,
        cancelada: at.cancellation_date || null, motivo_cancelamento: at.cancellation_reason || null,
        natureza: inv.fiscal_data?.transaction_type_description || null,
        emitente: inv.issuer ? { nome: inv.issuer.name, uf: inv.issuer.address?.state, cnpj: inv.issuer.identifications?.cnpj } : null,
        destinatario: inv.recipient ? { nome: inv.recipient.name || null, uf: inv.recipient.address?.state || null, cidade: inv.recipient.address?.city || null, tipo: inv.recipient.identifications?.cnpj ? "PJ" : "PF" } : null,
        itens: (inv.items || []).map(i => ({ nome: i.product_name, sku: i.attributes?.sku || null, qtd: i.quantity, valor: i.total_amount, ncm: i.fiscal_data?.attributes?.ncm || null, cfop: i.fiscal_data?.attributes?.cfop || null })),
        mensagens: (inv.fiscal_data?.messages || []).map(m => m.content).filter(Boolean),
        tem_danfe: !!at.danfe_location, tem_xml: !!at.xml_location,
      } });
    } catch (e) { return res.status(500).json({ ok: false, error: e.message }); }
  }

  // GET ?action=nf-doc&conta=filial|matriz&id=INVOICE_ID&tipo=pdf|xml  → DANFE (PDF) ou XML da nota, pelo acesso da conta
  if (req.query.action === "nf-doc" && req.method === "GET") {
    try {
      const conta = req.query.conta === "matriz" ? "matriz" : "filial";
      if (!/^\d+$/.test(req.query.id || "")) return res.status(400).send("id inválido");
      const tipo = req.query.tipo === "xml" ? "xml" : "pdf";
      const tk = await tokenMLDaConta(conta);
      const uid = ((await getDb().ref(conta === "filial" ? "ml_token_filial" : "ml_token").once("value")).val() || {}).user_id;
      const url = tipo === "pdf"
        ? `https://api.mercadolibre.com/users/${uid}/invoices/sites/MLB/documents/danfe/${req.query.id}`
        : `https://api.mercadolibre.com/users/${uid}/invoices/documents/xml/${req.query.id}/authorized`;
      const r = await fetch(url, { headers: { Authorization: `Bearer ${tk}`, Accept: tipo === "pdf" ? "application/pdf,*/*" : "application/xml,*/*" } });
      if (!r.ok) return res.status(r.status).send(`Não consegui baixar o ${tipo.toUpperCase()} no Mercado Livre (HTTP ${r.status}): ${(await r.text()).slice(0, 200)}`);
      const buf = Buffer.from(await r.arrayBuffer());
      res.setHeader("Content-Type", tipo === "pdf" ? "application/pdf" : "application/xml; charset=utf-8");
      res.setHeader("Content-Disposition", `${tipo === "pdf" ? "inline" : "attachment"}; filename="nf-${req.query.id}.${tipo}"`);
      return res.status(200).send(buf);
    } catch (e) { return res.status(500).send(e.message); }
  }

  // ── Diagnóstico (só leitura): de onde puxar a nota fiscal de cada venda ──
  // GET ?action=diag-nf  → Filial: serviços de nota do ML · Matriz: Bling (pedido pelo nº do ML → nota)
  if (req.query.action === "diag-nf" && req.method === "GET" && req.query.pedido) {
    // modo 2: nota completa de UM pedido (sem dados do comprador) + endereços de XML/PDF
    try {
      const conta = req.query.conta === "matriz" ? "matriz" : "filial";
      const tk = await tokenMLDaConta(conta);
      const uid = ((await getDb().ref(conta === "filial" ? "ml_token_filial" : "ml_token").once("value")).val() || {}).user_id;
      const H = { Authorization: `Bearer ${tk}` };
      const r = await fetch(`https://api.mercadolibre.com/users/${uid}/invoices/orders/${req.query.pedido}`, { headers: H });
      const inv = await r.json().catch(() => null);
      if (inv?.recipient) inv.recipient = { state: inv.recipient.address?.state, tipo: inv.recipient.identifications?.cnpj ? "cnpj" : "cpf" };
      const testes = {};
      if (inv?.id) {
        for (const [nome, url] of Object.entries({
          xml_a: `https://api.mercadolibre.com/users/${uid}/invoices/documents/xml/${inv.id}`,
          pdf_a: `https://api.mercadolibre.com/users/${uid}/invoices/documents/pdf/${inv.id}`,
          xml_b: `https://api.mercadolibre.com/users/${uid}/invoices/${inv.id}/xml`,
          pdf_b: `https://api.mercadolibre.com/users/${uid}/invoices/${inv.id}/pdf`,
          por_id: `https://api.mercadolibre.com/users/${uid}/invoices/${inv.id}`,
        })) {
          try { const x = await fetch(url, { headers: H }); const t = await x.text(); testes[nome] = { http: x.status, tipo: x.headers.get("content-type"), inicio: t.slice(0, 300) }; }
          catch (e) { testes[nome] = { erro: e.message }; }
        }
      }
      return res.json({ ok: true, conta, http: r.status, nota: inv, testes });
    } catch (e) { return res.status(500).json({ ok: false, error: e.message }); }
  }
  if (req.query.action === "diag-nf" && req.method === "GET") {
    try {
      const amostra = async (url, headers) => {
        try { const r = await fetch(url, { headers }); const t = await r.text(); return { http: r.status, amostra: t.slice(0, 1200) }; }
        catch (e) { return { http: 0, erro: e.message }; }
      };
      const saida = {};
      for (const conta of ["filial", "matriz"]) {
        const tk = await tokenMLDaConta(conta);
        const tkInfo = (await getDb().ref(conta === "filial" ? "ml_token_filial" : "ml_token").once("value")).val() || {};
        const uid = tkInfo.user_id;
        const H = { Authorization: `Bearer ${tk}` };
        // 3 vendas pagas de 1 a 3 dias atrás (nota já deve ter saído)
        const ate = new Date(Date.now() - 864e5).toISOString().replace(/\.\d+Z$/, ".000-00:00");
        const sr = await fetch(`https://api.mercadolibre.com/orders/search?seller=${uid}&order.status=paid&sort=date_desc&limit=3&order.date_created.to=${encodeURIComponent(ate)}`, { headers: H });
        const ords = sr.ok ? ((await sr.json()).results || []) : [];
        const vendas = [];
        for (const o of ords) {
          const v = { pedido: o.id, pack: o.pack_id || null, envio: o.shipping?.id || null, criado: o.date_created };
          v.ml_invoice_pedido = await amostra(`https://api.mercadolibre.com/users/${uid}/invoices/orders/${o.id}`, H);
          v.ml_fiscal_docs_pacote = await amostra(`https://api.mercadolibre.com/packs/${o.pack_id || o.id}/fiscal_documents`, H);
          if (o.shipping?.id) v.ml_invoice_envio = await amostra(`https://api.mercadolibre.com/shipments/${o.shipping.id}/invoice_data/?siteId=MLB`, H);
          vendas.push(v);
        }
        saida[conta] = { user_id: uid, vendas };
      }
      // Bling (Matriz): pedido pelo número do ML → nota ligada
      const bt = (await getDb().ref("/bling_token").once("value")).val() || {};
      const BH = { Authorization: `Bearer ${bt.access_token}`, Accept: "application/json" };
      for (const v of saida.matriz.vendas) {
        const busca = await amostra(`https://api.bling.com.br/Api/v3/pedidos/vendas?numerosLojas[]=${v.pedido}`, BH);
        v.bling_busca_pedido = busca;
        try {
          const id = JSON.parse(busca.amostra || "{}")?.data?.[0]?.id;
          if (id) {
            const det = await amostra(`https://api.bling.com.br/Api/v3/pedidos/vendas/${id}`, BH);
            v.bling_pedido = det;
            const nfId = (det.amostra.match(/"notaFiscal"\s*:\s*\{\s*"id"\s*:\s*(\d+)/) || [])[1];
            if (nfId && nfId !== "0") v.bling_nfe = await amostra(`https://api.bling.com.br/Api/v3/nfe/${nfId}`, BH);
          }
        } catch (_) {}
      }
      saida.bling_token_expira = bt.expires_at || null;
      return res.json({ ok: true, resultado: saida });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // ── Diagnóstico (só leitura): o que a API do Mercado Pago libera sobre saldo e extrato ──
  // GET ?action=diag-saldo  → testa as duas contas em vários endpoints (só GET, nada é criado)
  if (req.query.action === "diag-saldo" && req.method === "GET") {
    try {
      const saida = {};
      for (const conta of ["filial", "matriz"]) {
        let tk;
        try { tk = await tokenMLDaConta(conta); } catch (e) { saida[conta] = { erro: "sem token: " + e.message }; continue; }
        const tkInfo = (await getDb().ref(conta === "filial" ? "ml_token_filial" : "ml_token").once("value")).val() || {};
        const uid = tkInfo.user_id;
        const hoje = new Date(), ini = new Date(Date.now() - 7 * 864e5);
        const iso = d => d.toISOString().replace(/\.\d+Z$/, ".000-00:00");
        const urls = {
          saldo_users: `https://api.mercadopago.com/users/${uid}/mercadopago_account/balance`,
          saldo_me: `https://api.mercadopago.com/users/me/mercadopago_account/balance`,
          movimentos: `https://api.mercadopago.com/mercadopago_account/movements/search?user_id=${uid}&limit=5`,
          movimentos_v1: `https://api.mercadopago.com/v1/account/movements/search?limit=5`,
          relatorio_liberacoes_lista: `https://api.mercadopago.com/v1/account/release_report/list`,
          relatorio_liberacoes_config: `https://api.mercadopago.com/v1/account/release_report/config`,
          relatorio_conciliacao_lista: `https://api.mercadopago.com/v1/account/settlement_report/list`,
          pagamentos_busca: `https://api.mercadopago.com/v1/payments/search?sort=date_created&criteria=desc&limit=3&range=date_created&begin_date=${encodeURIComponent(iso(ini))}&end_date=${encodeURIComponent(iso(hoje))}`,
        };
        const r = { user_id: uid };
        for (const [nome, url] of Object.entries(urls)) {
          try {
            const resp = await fetch(url, { headers: { Authorization: `Bearer ${tk}` } });
            const txt = await resp.text();
            r[nome] = { http: resp.status, amostra: txt.slice(0, 1500) };
          } catch (e) { r[nome] = { http: 0, erro: e.message }; }
        }
        saida[conta] = r;
      }
      return res.json({ ok: true, resultado: saida });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // ── Diagnóstico (só leitura): como o ML liga pedidos da mesma venda ──
  // GET ?action=diag-pedido&conta=filial&ids=200001...,200001...
  // Devolve o pedido cru, o envio (sem endereços), o pack (se houver) e o que o OPS tem guardado.
  if (req.query.action === "diag-pedido" && req.method === "GET") {
    try {
      const conta = req.query.conta === "matriz" ? "matriz" : "filial";
      const tk = await tokenMLDaConta(conta);
      let ids = String(req.query.ids || "").split(",").map(s => s.trim()).filter(s => /^\d+$/.test(s)).slice(0, 5);
      const packs = [];
      // número da "Venda" que aparece no ML pode ser o pacote: tenta /packs e pega os pedidos de dentro
      const idsPedido = [];
      for (const id of ids) {
        const pk = await mlFetch(`https://api.mercadolibre.com/packs/${id}`, tk).then(async r => ({ http: r.status, body: await r.json().catch(() => null) })).catch(e => ({ http: 0, erro: e.message }));
        packs.push({ id, ...pk });
        const ordens = (pk.body?.orders || []).map(o => String(o.id || o));
        if (ordens.length) idsPedido.push(...ordens); else idsPedido.push(id);
      }
      // procura no que o OPS guardou: ?dia=AAAA-MM-DD&sku=XYZ
      const achadosNoOps = [];
      if (req.query.dia && req.query.sku) {
        const ped = (await getDb().ref(`/vendas_painel/${conta}/${req.query.dia}/pedidos`).once("value")).val() || {};
        for (const c of Object.values(ped)) if ((c.itens || []).some(i => String(i.sku || "").toUpperCase() === String(req.query.sku).toUpperCase())) { achadosNoOps.push({ id: c.id, criado: c.criado, pack_id: c.pack_id, shipping_id: c.shipping_id, frete_envio: c.frete_envio }); idsPedido.push(String(c.id)); }
      }
      ids = [...new Set(idsPedido)].slice(0, 6);
      if (!ids.length) return res.status(400).json({ ok: false, error: "passe ids=... ou dia=AAAA-MM-DD&sku=SKU" });
      const ler = async url => { try { const r = await mlFetch(url, tk); const t = await r.text(); let b; try { b = JSON.parse(t); } catch { b = t.slice(0, 300); } return { http: r.status, body: b }; } catch (e) { return { http: 0, erro: e.message }; } };
      const semEndereco = o => { if (!o || typeof o !== "object") return o; const c = { ...o }; delete c.receiver_address; delete c.sender_address; delete c.destination; delete c.origin; return c; };
      const saida = [];
      for (const id of ids) {
        const ped = await ler(`https://api.mercadolibre.com/orders/${id}`);
        const o = ped.body || {};
        const item = { pedido_id: id, pedido_http: ped.http, pedido: o };
        if (o.shipping?.id) { const sh = await ler(`https://api.mercadolibre.com/shipments/${o.shipping.id}`); item.envio = { http: sh.http, body: semEndereco(sh.body) }; }
        if (o.pack_id) item.pack = await ler(`https://api.mercadolibre.com/packs/${o.pack_id}`);
        // onde o OPS guardou esse pedido
        const dia = o.date_created ? new Date(new Date(o.date_created).getTime() - 3 * 3600e3).toISOString().slice(0, 10) : null;
        if (dia) item.guardado_no_ops = (await getDb().ref(`/vendas_painel/${conta}/${dia}/pedidos/${id}`).once("value")).val();
        saida.push(item);
      }
      return res.json({ ok: true, conta, packs, achados_no_ops: achadosNoOps, resultado: saida });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // ── Diagnóstico (só leitura): resposta bruta do ML sobre as promoções de um anúncio ──
  // GET ?action=diag-oferta-item&item_id=MLB...&conta=filial|matriz
  if (req.query.action === "diag-oferta-item" && req.method === "GET") {
    try {
      const conta = req.query.conta === "matriz" ? "matriz" : "filial";
      const itemId = String(req.query.item_id || "").trim();
      if (!/^MLB\d+$/.test(itemId)) return res.status(400).json({ ok: false, error: "item_id inválido (ex.: MLB4435381053)" });
      const tk = await tokenMLDaConta(conta);
      const ler = async url => { const r = await mlFetch(url, tk); const t = await r.text(); try { return { status: r.status, body: JSON.parse(t) }; } catch (e) { return { status: r.status, body: t.slice(0, 500) }; } };
      const promos = await ler(`https://api.mercadolibre.com/seller-promotions/items/${itemId}?app_version=v2`);
      const item = await ler(`https://api.mercadolibre.com/items/${itemId}?attributes=id,title,price,original_price,listing_type_id,catalog_listing,status`);
      const detalhes = {};
      for (const p of (Array.isArray(promos.body) ? promos.body : [])) {
        if (!p.id || detalhes[p.id]) continue;
        detalhes[p.id] = await ler(`https://api.mercadolibre.com/seller-promotions/promotions/${p.id}?promotion_type=${encodeURIComponent(p.type || "")}&app_version=v2`);
      }
      // Itens de cada campanha (onde a doc diz que vêm boosted_offer / discount_meli_boost_amount / total_price_for_boosted_offer)
      const nasCampanhas = {};
      for (const p of (Array.isArray(promos.body) ? promos.body : [])) {
        if (!p.id || !p.type || nasCampanhas[p.id]) continue;
        const achado = { paginas_lidas: 0, total: null, item: null, erro: null };
        for (const st of [p.status === "candidate" ? "candidate" : null, null]) {
          for (let off = 0; off < 2000 && !achado.item; off += 50) {
            const qs = new URLSearchParams({ promotion_type: p.type, app_version: "v2", limit: "50", offset: String(off) });
            if (st) qs.set("status", st);
            const r = await ler(`https://api.mercadolibre.com/seller-promotions/promotions/${p.id}/items?${qs}`);
            achado.paginas_lidas++;
            if (r.status !== 200) { achado.erro = r; break; }
            const lista = r.body?.results || [];
            achado.total = r.body?.paging?.total ?? achado.total;
            achado.item = lista.find(x => x.id === itemId) || null;
            if (lista.length < 50) break;
          }
          if (achado.item) break;
        }
        nasCampanhas[p.id] = achado;
      }
      return res.json({ ok: true, conta, item, promocoes_do_item: promos, itens_nas_campanhas: nasCampanhas, detalhes_das_campanhas: detalhes });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // ── Participar de uma oferta do ML ──
  if (req.query.action === "participar-oferta" && req.method === "POST") {
    try {
      const { token: tk, item_id, promotion_id, tipo, offer_id, preco, estoque } = req.body || {};
      if (!tk || !item_id || !tipo) return res.status(400).json({ ok: false, error: "token, item_id e tipo são obrigatórios" });
      const body = { promotion_type: tipo };
      if (promotion_id) body.promotion_id = promotion_id;
      if (offer_id) body.offer_id = offer_id;
      if (["DEAL", "SELLER_CAMPAIGN", "LIGHTNING", "DOD"].includes(tipo) && preco) body.deal_price = Number(preco);
      // Relâmpago (comum e com redução de tarifa) exige o estoque reservado pra oferta
      if (["LIGHTNING", "SMART_LIGHTNING"].includes(tipo) && estoque) body.stock = Number(estoque);
      const r = await fetch(`https://api.mercadolibre.com/seller-promotions/items/${item_id}?app_version=v2`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tk}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const txt = await r.text();
      let d = {}; try { d = JSON.parse(txt); } catch (e) {}
      if (!r.ok) {
        const causa = Array.isArray(d.cause) ? d.cause.map(c => c.message || c.code || c).join("; ") : "";
        return res.status(r.status).json({ ok: false, error: d.message || d.error || txt.slice(0, 300), causa, enviado: body });
      }
      return res.json({ ok: true, resultado: d });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // ── Sair de uma oferta do ML ──
  if (req.query.action === "sair-oferta" && req.method === "POST") {
    try {
      const { token: tk, item_id, promotion_id, tipo, offer_id } = req.body || {};
      if (!tk || !item_id || !tipo) return res.status(400).json({ ok: false, error: "token, item_id e tipo são obrigatórios" });
      const qs = new URLSearchParams({ promotion_type: tipo, app_version: "v2" });
      if (promotion_id) qs.set("promotion_id", promotion_id);
      if (offer_id) qs.set("offer_id", offer_id);
      const r = await fetch(`https://api.mercadolibre.com/seller-promotions/items/${item_id}?${qs}`, { method: "DELETE", headers: { Authorization: `Bearer ${tk}` } });
      const txt = await r.text();
      if (!r.ok) {
        let d = {}; try { d = JSON.parse(txt); } catch (e) {}
        return res.status(r.status).json({ ok: false, error: d.message || d.error || txt.slice(0, 300) });
      }
      return res.json({ ok: true });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // ── Debug: ver raw do seller-promotions/items ──
  if (req.query.action === "debug-promo-item" && req.method === "GET") {
    try {
      const { item_id, token: tokenD } = req.query;
      const r = await fetch(`https://api.mercadolibre.com/seller-promotions/items/${item_id}?app_version=v2`, { headers: { Authorization: `Bearer ${tokenD}` } });
      const raw = await r.text();
      return res.json({ ok: true, status: r.status, raw: JSON.parse(raw) });
    } catch(e) { return res.status(500).json({ ok: false, error: e.message }); }
  }

  // ── Promoções: buscar métricas por promotion_id ──
  if (req.query.action === "buscar-metricas-promocao" && req.method === "GET") {
    try {
      const { promotion_id, token: tokenM } = req.query;
      if (!promotion_id || !tokenM) return res.status(400).json({ ok: false, error: "promotion_id e token obrigatórios" });

      const r = await fetch(
        `https://api.mercadolibre.com/seller-promotions/promotions/${promotion_id}/metrics?app_version=v2`,
        { headers: { Authorization: `Bearer ${tokenM}` } }
      );
      const rawText = await r.text();
      console.log(`[metricas] ${promotion_id} HTTP ${r.status}:`, rawText.slice(0, 300));
      if (!r.ok) return res.status(r.status).json({ ok: false, error: rawText.slice(0, 200) });
      let d;
      try { d = JSON.parse(rawText); } catch(e) { return res.json({ ok: false, error: "parse error", raw: rawText.slice(0, 200) }); }
      return res.json({ ok: true, metrics: d });
    } catch(e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // ── Promoções: buscar vendas desde o início da promoção por item ──
  if (req.query.action === "buscar-vendas-promocao" && req.method === "POST") {
    // Vendas da promoção atual x período anterior (promo anterior ou preço cheio).
    // O período anterior é reconstruído pelos pedidos: a sequência de vendas logo antes do início
    // da promo atual com o mesmo preço unitário (tolerância de 1%) = o preço que valia antes.
    try {
      const { itens, token: tokenV, conta: contaV } = req.body || {};
      if (!tokenV || !Array.isArray(itens) || !itens.length) return res.status(400).json({ ok: false, error: "token e itens obrigatórios" });
      const H = { Authorization: `Bearer ${tokenV}` };
      const DIA = 24 * 60 * 60 * 1000;
      const agora = Date.now();
      const LOOKBACK_DIAS = 60; // quanto voltar antes do início pra achar o período anterior

      const meRes = await fetch("https://api.mercadolibre.com/users/me", { headers: H });
      const me = await meRes.json();
      const uid = me.id;
      if (!uid) return res.status(401).json({ ok: false, error: "token inválido" });

      const inicioTs = (i) => { const t = i.start_date ? new Date(i.start_date).getTime() : NaN; return isNaN(t) ? null : t; };
      const inicios = itens.map(inicioTs).filter(t => t !== null);
      const maisAntigo = inicios.length ? Math.min(...inicios) : agora - 30 * DIA;
      const dataFrom = new Date(maisAntigo - LOOKBACK_DIAS * DIA).toISOString();

      // Pedidos pagos da janela inteira, em lotes paralelos de páginas (até 4000 pedidos)
      const urlPag = (off) => `https://api.mercadolibre.com/orders/search?seller=${uid}&order.status=paid&order.date_created.from=${encodeURIComponent(dataFrom)}&sort=date_desc&limit=50&offset=${off}`;
      const pedidosMap = new Map();
      const addPag = (d) => (d?.results || []).forEach(o => { if (o?.id) pedidosMap.set(o.id, o); });
      const primeira = await fetch(urlPag(0), { headers: H }).then(r => r.json()).catch(() => null);
      addPag(primeira);
      const total = Math.min(primeira?.paging?.total || 0, 4000);
      const offsets = [];
      for (let off = 50; off < total; off += 50) offsets.push(off);
      for (let i = 0; i < offsets.length; i += 10) {
        const lote = await Promise.all(offsets.slice(i, i + 10).map(off =>
          fetch(urlPag(off), { headers: H }).then(r => r.json()).catch(() => null)));
        lote.forEach(addPag);
      }
      const truncado = (primeira?.paging?.total || 0) > 4000;

      // Indexa as vendas por anúncio: [{ ts, qty, preco }]
      const vendasPorItem = {};
      for (const o of pedidosMap.values()) {
        const ts = new Date(o.date_created).getTime();
        if (isNaN(ts)) continue;
        (o.order_items || []).forEach(oi => {
          const id = oi.item?.id; if (!id) return;
          (vendasPorItem[id] = vendasPorItem[id] || []).push({ ts, qty: oi.quantity || 1, preco: Number(oi.unit_price) || 0,
            ship: o.shipping?.id || null, sozinho: (o.order_items || []).length === 1 && !o.pack_id });
        });
      }

      const r1 = (n) => Math.round(n * 10) / 10;
      const rTaxa = (n) => n < 1 ? Math.round(n * 100) / 100 : r1(n); // giro baixo precisa de 2 casas
      const mesmoPreco = (a, b) => a > 0 && b > 0 && Math.abs(a - b) / b <= 0.01;
      // Black Friday = 4ª sexta de novembro; a semana antes e 3 dias depois vendem fora do normal.
      // Devolve a fração do período que caiu nessa janela (0 a 1), pra pesar menos na estimativa.
      const tocaBF = (de, ate) => {
        if (!(ate > de)) return 0;
        let dentro = 0;
        for (const ano of new Set([new Date(de).getUTCFullYear(), new Date(ate).getUTCFullYear()])) {
          const nov1 = Date.UTC(ano, 10, 1, 12);
          const bf = nov1 + ((5 - new Date(nov1).getUTCDay() + 7) % 7) * DIA + 21 * DIA;
          dentro += Math.max(0, Math.min(ate, bf + 3 * DIA) - Math.max(de, bf - 7 * DIA));
        }
        return Math.round(Math.min(1, dentro / (ate - de)) * 100) / 100;
      };
      const fbUrl = process.env.FIREBASE_URL;
      const resultado = {};

      for (const item of itens) {
        const itemId = item.item_id;
        const ini = inicioTs(item);
        const vendas = (vendasPorItem[itemId] || []).sort((a, b) => b.ts - a.ts); // mais recente primeiro
        const precoOriginal = Number(item.preco_original) || 0;

        if (ini === null) {
          resultado[itemId] = { sem_inicio: true, atualizado: new Date().toISOString() };
          continue;
        }

        // Promo atual
        const durante = vendas.filter(v => v.ts >= ini);
        const qtdDurante = durante.reduce((s, v) => s + v.qty, 0);
        const receita = durante.reduce((s, v) => s + v.qty * v.preco, 0);
        const diasAtivoDec = Math.max(0, (agora - ini) / DIA);
        const diasAtivo = Math.max(1, diasAtivoDec);
        const mediaDia = rTaxa(qtdDurante / diasAtivo);

        // Período anterior: agrupa as vendas antes do início em sequências de mesmo preço (mais recente
        // primeiro). Sequências com menos de 3 dias (ex.: Black Friday, oferta relâmpago) são puladas e
        // devolvidas em "ignorados"; vale a primeira que durou 3 dias ou mais.
        const MIN_DIAS_ANT = 3;
        const antes = vendas.filter(v => v.ts < ini && v.ts >= ini - LOOKBACK_DIAS * DIA);
        const seqs = [];
        for (const v of antes) {
          const ult = seqs[seqs.length - 1];
          if (ult && mesmoPreco(v.preco, ult.preco)) ult.vendas.push(v);
          else seqs.push({ preco: v.preco, vendas: [v] });
        }
        // Cada sequência começa logo depois da última venda no preço anterior (não na sua 1ª venda,
        // senão produto de giro baixo fica com período curto demais); a mais antiga começa no limite da janela.
        let fimTs = ini;
        seqs.forEach((sq, i) => {
          const maisVelha = seqs[i + 1];
          sq.de = maisVelha ? maisVelha.vendas[0].ts + 1 : ini - LOOKBACK_DIAS * DIA;
          sq.ate = fimTs;
          sq.dias = (sq.ate - sq.de) / DIA;
          sq.qtd = sq.vendas.reduce((s, v) => s + v.qty, 0);
          fimTs = sq.de;
        });
        let idxEsc = seqs.findIndex(sq => sq.dias >= MIN_DIAS_ANT);
        if (idxEsc < 0 && seqs.length) idxEsc = 0; // nenhuma longa: usa a mais recente mesmo
        let anterior = null;
        if (idxEsc >= 0) {
          const sq = seqs[idxEsc];
          const diasAnt = Math.max(1, sq.dias);
          anterior = {
            vendas: sq.qtd,
            media_dia: rTaxa(sq.qtd / diasAnt),
            dias: Math.round(diasAnt),
            de: new Date(sq.de).toISOString(),
            ate: new Date(sq.ate - 1).toISOString(),
            preco: Math.round(sq.preco * 100) / 100,
            // Se o preço anterior era menor que o cheio, era outra promoção
            era_promo: precoOriginal > 0 ? sq.preco < precoOriginal * 0.99 : null,
            curto: sq.dias < MIN_DIAS_ANT,
            // É a última sequência da janela: o período pode ter começado antes de 60 dias
            limite_janela: idxEsc === seqs.length - 1,
            ignorados: seqs.slice(0, idxEsc).map(x => ({
              preco: Math.round(x.preco * 100) / 100, vendas: x.qtd, dias: r1(x.dias),
              de: new Date(x.de).toISOString(), ate: new Date(x.ate - 1).toISOString(),
            })),
            _taxa: sq.qtd / diasAnt,
          };
        }

        const tendencia = anterior && anterior._taxa > 0
          ? Math.round(((qtdDurante / diasAtivo) / anterior._taxa - 1) * 100)
          : null;
        if (anterior) delete anterior._taxa;

        const dados = {
          vendas_na_promo: qtdDurante,
          receita_na_promo: Math.round(receita),
          media_dia: mediaDia,
          dias_ativo: r1(diasAtivoDec),
          aguardando: diasAtivoDec < 3,
          start_date: new Date(ini).toISOString(),
          anterior,
          // Todas as faixas de preço da janela (mais recente primeiro), para a sugestão de preço:
          // a promo atual + cada sequência de vendas com o mesmo preço. `bf` = encostou na Black Friday.
          historico: [
            ...(qtdDurante > 0 ? [{ preco: Math.round(receita / qtdDurante * 100) / 100, vendas: qtdDurante, dias: r1(diasAtivo),
              de: new Date(ini).toISOString(), ate: new Date(agora).toISOString(), atual: true, bf: tocaBF(ini, agora) }] : []),
            ...seqs.map(sq => ({ preco: Math.round(sq.preco * 100) / 100, vendas: sq.qtd, dias: r1(Math.max(0, sq.dias)),
              de: new Date(sq.de).toISOString(), ate: new Date(sq.ate - 1).toISOString(), bf: tocaBF(sq.de, sq.ate) })),
          ],
          tendencia,
          truncado,
          atualizado: new Date().toISOString(),
        };
        resultado[itemId] = dados;

        if (fbUrl) {
          try {
            await fetch(`${fbUrl}/promocoes_vendas/${itemId}.json`, {
              method: "PUT", headers: { "Content-Type": "application/json" },
              body: JSON.stringify(dados)
            });
          } catch(e) {}
        }
      }

      // Marca cada faixa do histórico com o que o registro de promoções diz que valia nesses dias:
      // `campanha` = a maioria dos dias registrados era campanha do ML (não um desconto seu), com o nome e se era compartilhada.
      if (fbUrl && (contaV === "filial" || contaV === "matriz")) {
        const diaSP = (ts) => new Date(ts - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
        await Promise.all(Object.keys(resultado).map(async (itemId) => {
          const hist = resultado[itemId].historico;
          if (!Array.isArray(hist) || !hist.length) return;
          let reg = null;
          try { reg = await fetch(`${fbUrl}/promo_registro/${contaV}/${itemId}.json`).then(r => r.json()); } catch (e) {}
          if (!reg) return;
          for (const h of hist) {
            const d0 = diaSP(new Date(h.de).getTime()), d1 = diaSP(new Date(h.ate).getTime());
            const regs = Object.entries(reg).filter(([d]) => d >= d0 && d <= d1).map(([, r]) => r);
            if (!regs.length) continue;
            const camp = regs.filter(r => r?.promo && r.promo.tipo && r.promo.tipo !== "PRICE_DISCOUNT");
            h.registrado = true;
            if (camp.length * 2 > regs.length) {
              h.campanha = true;
              h.promo_nome = camp.at(-1).promo.nome || camp.at(-1).promo.tipo;
              h.compartilhada = (camp.at(-1).promo.meli_pct || 0) > 0;
            }
          }
        }));
      }

      // Frete por faixa de preço. Abaixo de R$ 79 (Full/Coleta/Agência) o ML cobra o envio por peso e faixa
      // de preço (R$ 0–18,99, 19–48,99, 49–78,99); acima, por faixas maiores. Mede o custo real do vendedor
      // em até 4 vendas recentes de 1 unidade (sem pacote) por faixa e guarda 7 dias em /frete_faixas/{item}.
      const FAIXAS = [0, 19, 49, 79, 100, 120, 150, 200];
      const faixaDe = (preco) => FAIXAS.reduce((f, x) => preco >= x ? x : f, 0);
      await Promise.all(Object.keys(resultado).map(async (itemId) => {
        let cache = {};
        if (fbUrl) { try { cache = (await fetch(`${fbUrl}/frete_faixas/${itemId}.json`).then(r => r.json())) || {}; } catch (e) {} }
        const porFaixa = {};
        for (const v of (vendasPorItem[itemId] || [])) {   // já em ordem do mais recente
          if (!v.ship || !v.sozinho || v.qty !== 1) continue;
          const f = faixaDe(v.preco);
          (porFaixa[f] = porFaixa[f] || []).length < 4 && porFaixa[f].push(v.ship);
        }
        const fretes = {};
        for (const [f, ships] of Object.entries(porFaixa)) {
          const c = cache[f];
          if (c && c.n >= 2 && Date.now() - (c.ts || 0) < 7 * DIA) { fretes[f] = c; continue; }
          const custos = (await Promise.all(ships.map(sid => fetch(`https://api.mercadolibre.com/shipments/${sid}/costs`, { headers: H })
            .then(r => r.ok ? r.json() : null).catch(() => null))))
            .filter(Boolean).map(b => (b.senders || []).reduce((s, x) => s + (Number(x.cost) || 0), 0));
          if (!custos.length) continue;
          fretes[f] = { media: Math.round(custos.reduce((a, b) => a + b, 0) / custos.length * 100) / 100, n: custos.length, ts: Date.now() };
          if (fbUrl) { try { await fetch(`${fbUrl}/frete_faixas/${itemId}/${f}.json`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(fretes[f]) }); } catch (e) {} }
        }
        for (const [f, c] of Object.entries(cache)) if (!fretes[f] && c?.media != null) fretes[f] = c;   // faixas antigas que não venderam agora
        resultado[itemId].fretes = Object.fromEntries(Object.entries(fretes).map(([f, c]) => [f, { media: c.media, n: c.n }]));
      }));

      // Líquido (já sem tarifa e frete do ML) por período, a partir do resumo diário /vendas_dia/{conta}/{data}.
      // O custo do Bling é aplicado no OPS. Dias sem resumo (ou com venda sem líquido) ficam de fora e são contados.
      if (fbUrl && (contaV === "filial" || contaV === "matriz")) {
        const diaSP = (ts) => new Date(ts - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
        const periodos = []; // { itemId, chave, de, ate }
        for (const [itemId, d] of Object.entries(resultado)) {
          if (!d.start_date) continue;
          const iniTs = new Date(d.start_date).getTime();
          periodos.push({ itemId, chave: "atual", de: diaSP(iniTs), ate: diaSP(agora) });
          if (d.anterior) periodos.push({ itemId, chave: "anterior", de: diaSP(new Date(d.anterior.de).getTime()), ate: diaSP(new Date(d.anterior.ate).getTime()) });
        }
        if (periodos.length) {
          const dias = [];
          const minDe = periodos.map(p => p.de).sort()[0];
          const hojeSP = diaSP(agora);
          for (let t = Date.parse(minDe + "T12:00:00Z"); ; t += DIA) { const dd = new Date(t).toISOString().slice(0, 10); if (dd > hojeSP) break; dias.push(dd); }
          const porDia = {};
          for (let i = 0; i < dias.length; i += 10) {
            await Promise.all(dias.slice(i, i + 10).map(async dd => {
              try { porDia[dd] = await fetch(`${fbUrl}/vendas_dia/${contaV}/${dd}/por_item.json`).then(r => r.json()); } catch (e) { porDia[dd] = null; }
            }));
          }
          for (const p of periodos) {
            const m = { u: 0, liquido: 0, bruto: 0, dias_ok: 0, dias_total: 0 };
            for (const dd of dias) {
              if (dd < p.de || dd > p.ate) continue;
              m.dias_total++;
              const pi = porDia[dd];
              if (!pi) continue;                        // dia sem resumo
              const x = pi[p.itemId];
              if (x && x.sem_liquido) continue;         // venda sem líquido nesse dia: não dá pra confiar
              m.dias_ok++;
              if (x) { m.u += x.u || 0; m.liquido += x.liquido || 0; m.bruto += x.bruto || 0; }
            }
            m.liquido = Math.round(m.liquido * 100) / 100;
            m.bruto = Math.round(m.bruto * 100) / 100;
            const alvo = resultado[p.itemId];
            alvo.margem = alvo.margem || {};
            alvo.margem[p.chave] = m;
          }
          if (fbUrl) for (const [itemId, d] of Object.entries(resultado)) if (d.margem) {
            try { await fetch(`${fbUrl}/promocoes_vendas/${itemId}/margem.json`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(d.margem) }); } catch (e) {}
          }
        }
      }

      return res.json({ ok: true, vendas: resultado });
    } catch(e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // ── Promoções: encerrar promoção ativa ──
  if (req.query.action === "encerrar-promocao" && req.method === "POST") {
    try {
      const { item_id, token: tokenR } = req.body || {};
      if (!item_id || !tokenR) return res.status(400).json({ ok: false, error: "item_id e token obrigatórios" });
      const headers = { Authorization: `Bearer ${tokenR}`, "Content-Type": "application/json" };
      const delRes = await fetch(`https://api.mercadolibre.com/seller-promotions/items/${item_id}?app_version=v2&promotion_type=PRICE_DISCOUNT`, { method: "DELETE", headers });
      const delJson = delRes.status === 204 ? {} : await delRes.json().catch(() => ({}));
      console.log("[encerrar-promocao] DELETE:", delRes.status, JSON.stringify(delJson).slice(0,200));
      if (delRes.ok || delRes.status === 204) {
        return res.json({ ok: true, message: "Promoção encerrada. Aguarde alguns minutos antes de aplicar nova promoção." });
      }
      return res.status(400).json({ ok: false, error: delJson.message || "Erro ao encerrar promoção" });
    } catch(e) { return res.status(500).json({ ok: false, error: e.message }); }
  }

  // ── Promoções: checar status do item ──
  if (req.query.action === "status-promocao" && req.method === "GET") {
    try {
      const { item_id, token: tokenR } = req.query;
      if (!item_id || !tokenR) return res.status(400).json({ ok: false, error: "item_id e token obrigatórios" });
      const headers = { Authorization: `Bearer ${tokenR}` };
      const r = await fetch(`https://api.mercadolibre.com/seller-promotions/items/${item_id}?app_version=v2`, { headers });
      const d = await r.json();
      const promos = Array.isArray(d) ? d : [];
      const ativa = promos.find(p => p.status === "started");
      const pendente = promos.find(p => ["restore_requested","pending"].includes(p.status));
      const candidato = !ativa && !pendente;
      return res.json({ ok: true, candidato, ativa: !!ativa, pendente: !!pendente, promos });
    } catch(e) { return res.status(500).json({ ok: false, error: e.message }); }
  }

  // ── Promoções: renovar/alterar desconto ──
  if (req.query.action === "renovar-promocao" && req.method === "POST") {
    try {
      const { item_id, deal_price, finish_date, token: tokenR } = req.body || {};
      if (!item_id || !deal_price || !finish_date || !tokenR) return res.status(400).json({ ok: false, error: "item_id, deal_price, finish_date e token obrigatórios" });

      const headers = { Authorization: `Bearer ${tokenR}`, "Content-Type": "application/json" };
      const baseUrl = `https://api.mercadolibre.com/seller-promotions/items/${item_id}?app_version=v2`;

      // 1) Verificar se já tem promoção ativa
      const getRes = await fetch(baseUrl, { headers });
      const getJson = await getRes.json();
      const promoAtiva = Array.isArray(getJson)
        ? getJson.find(p => p.status === "started" && p.type === "PRICE_DISCOUNT")
        : null;

      // 2) Se tem promoção PRICE_DISCOUNT ativa, excluir antes
      if (promoAtiva) {
        const delRes = await fetch(`${baseUrl}&promotion_type=PRICE_DISCOUNT`, { method: "DELETE", headers });
        console.log("[renovar-promocao] DELETE:", delRes.status);

        // Aguardar item voltar ao status candidate (até 15s)
        let candidato = false;
        for (let tentativa = 0; tentativa < 6; tentativa++) {
          await new Promise(r => setTimeout(r, 2500));
          try {
            const checkRes = await fetch(baseUrl, { headers });
            const checkJson = await checkRes.json();
            console.log("[renovar-promocao] check status:", JSON.stringify(checkJson).slice(0, 200));
            const ainda_ativo = Array.isArray(checkJson)
              ? checkJson.find(p => ["started","restore_requested","pending"].includes(p.status))
              : null;
            if (!ainda_ativo) { candidato = true; break; }
          } catch(e) {}
        }
        if (!candidato) console.log("[renovar-promocao] aviso: item pode ainda não ser candidato");
      }

      // 3) Criar nova promoção
      const start_date = new Date().toISOString().slice(0, 19);
      const postRes = await fetch(baseUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ deal_price: Number(deal_price), start_date, finish_date, promotion_type: "PRICE_DISCOUNT" })
      });
      const postJson = await postRes.json();
      console.log("[renovar-promocao] POST:", postRes.status, JSON.stringify(postJson).slice(0, 200));

      if (postRes.ok) {
        return res.json({ ok: true, price: postJson.price, original_price: postJson.original_price });
      }
      return res.status(400).json({ ok: false, error: postJson.message || postJson.error || "Erro ao aplicar promoção", causa: postJson.cause || postJson.causes || null });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // ── Promoções: análise Claude ──
  if (req.query.action === "analisar-promocao" && req.method === "POST") {
    try {
      const { titulo, sku, historico } = req.body || {};
      if (!historico || !historico.length) return res.status(400).json({ ok: false, analise: "Sem histórico suficiente para análise." });

      const claudeRes = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "x-ops-funcao": "promocao-analise" },
        body: JSON.stringify({
          model: "claude-sonnet-4-6",
          max_tokens: 300,
          system: "Você é um analista de e-commerce. Analise o histórico de promoções de um produto no Mercado Livre e dê uma recomendação curta e direta (máximo 2 frases) sobre o desconto ideal para a próxima renovação, baseado na média de vendas por dia em cada período. Responda em português, sem formatação markdown.",
          messages: [{ role: "user", content: `Produto: ${titulo} (SKU: ${sku})\nHistórico de períodos:\n${historico.map(h => `- ${h.periodo}: desconto ${h.desconto_pct}%, preço R$${h.preco_desconto}, ${h.vendas} vendas, média ${h.media_dia} un/dia`).join("\n")}` }]
        })
      });
      const cd = await claudeRes.json();
      const analise = cd.content?.[0]?.text?.trim() || "Sem dados suficientes para análise.";
      return res.json({ ok: true, analise });
    } catch (e) {
      return res.status(500).json({ ok: false, analise: "Erro ao gerar análise." });
    }
  }

  // ── Clonar anúncio: buscar dados completos do item de origem ──
  if (req.query.action === "buscar-clone" && req.method === "GET") {
    try {
      const { item_id, token: tokenOrigem } = req.query;
      if (!item_id || !tokenOrigem) return res.status(400).json({ ok: false, error: "item_id e token obrigatórios" });

      const itemRes = await fetch(`https://api.mercadolibre.com/items/${item_id}`, {
        headers: { Authorization: `Bearer ${tokenOrigem}` },
      });
      const item = await itemRes.json();
      if (item.error) return res.status(400).json({ ok: false, error: item.message || "Anúncio não encontrado" });

      let descricao = "";
      try {
        const descRes = await fetch(`https://api.mercadolibre.com/items/${item_id}/description`, {
          headers: { Authorization: `Bearer ${tokenOrigem}` },
        });
        const descData = await descRes.json();
        descricao = descData.plain_text || "";
      } catch (e) {}

      return res.json({
        ok: true,
        item: {
          id: item.id,
          title: item.title,
          category_id: item.category_id,
          price: item.price,
          currency_id: item.currency_id,
          available_quantity: item.available_quantity,
          condition: item.condition,
          listing_type_id: item.listing_type_id,
          buying_mode: item.buying_mode,
          seller_custom_field: item.seller_custom_field,
          sku: item.seller_custom_field || (item.attributes || []).find(a => a.id === "SELLER_SKU")?.value_name || "",
          pictures: (item.pictures || []).map(p => ({ source: p.secure_url || p.url })),
          attributes: (item.attributes || [])
            .map(a => ({
              id: a.id,
              value_id: a.value_id || (Array.isArray(a.values) && a.values[0]?.id) || undefined,
              value_name: a.value_name || (Array.isArray(a.values) && a.values[0]?.name) || undefined,
            }))
            .filter(a => a.id && (a.value_id || a.value_name) && !["PACKAGE_HEIGHT","PACKAGE_LENGTH","PACKAGE_WIDTH","PACKAGE_WEIGHT","PRODUCT_FEATURES","SHIPMENT_PACKING","LED_COLOR","PACKAGE_DATA_SOURCE"].includes(a.id)),
          variations: item.variations || [],
          descricao,
          has_variations: (item.variations || []).length > 0,
        },
      });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // ── Clonar anúncio: publicar na conta de destino ──
  if (req.query.action === "clonar" && req.method === "POST") {
    try {
      const { item, tokenDestino, novoSku, novaQuantidade } = req.body || {};
      if (!item || !tokenDestino) return res.status(400).json({ ok: false, error: "item e tokenDestino obrigatórios" });

      if (item.has_variations) {
        return res.status(400).json({ ok: false, error: "Anúncios com variações ainda não são suportados na clonagem." });
      }

      // Atributos não-modificáveis que o ML rejeita se enviados na criação
      const ATTRS_IGNORAR = new Set(["SYI_PYMES_ID", "ITEM_CONDITION", "SELLER_SKU"]);
      let atributosLimpos = (item.attributes || []).filter(a => !ATTRS_IGNORAR.has(a.id));

      // Se não há GTIN nos atributos, tenta buscar EAN no Bling pelo SKU
      const jaTemGtin = atributosLimpos.some(a => a.id === "GTIN");
      const debugGtin = { jaTemGtin, skuUsado: null, blingAchou: false, eanEncontrado: null, erro: null };
      if (!jaTemGtin) {
        const skuParaBusca = novoSku || item.seller_custom_field || item.sku;
        debugGtin.skuUsado = skuParaBusca || null;
        if (skuParaBusca) {
          try {
            const blingTokenSnap = await fetch(`${process.env.FIREBASE_URL}/bling_token.json`);
            const blingToken = await blingTokenSnap.json();
            const blingH = { Authorization: `Bearer ${blingToken?.access_token}`, Accept: "application/json" };

            const buscaResp = await fetch(
              `https://www.bling.com.br/Api/v3/produtos?codigo=${encodeURIComponent(skuParaBusca)}&limite=5`,
              { headers: blingH }
            );
            if (buscaResp.ok) {
              const buscaData = await buscaResp.json();
              const prod = (buscaData.data || []).find(p =>
                String(p.codigo || "").trim().toLowerCase() === skuParaBusca.trim().toLowerCase()
              ) || (buscaData.data || [])[0];

              debugGtin.blingResultados = (buscaData.data || []).map(p => p.codigo);
              debugGtin.blingAchou = !!prod?.id;

              if (prod?.id) {
                const detResp = await fetch(`https://www.bling.com.br/Api/v3/produtos/${prod.id}`, { headers: blingH });
                if (detResp.ok) {
                  const detData = (await detResp.json()).data || {};
                  // Bling API v3: código de barras/GTIN fica em gtin na raiz
                  const ean = detData.gtin || detData.tributacao?.gtin || detData.ean || detData.codigoBarras;
                  debugGtin.eanEncontrado = ean || null;
                  debugGtin.camposDisponiveis = Object.keys(detData).filter(k => ["gtin","ean","codigoBarras","tributacao","codigo"].includes(k))
                    .reduce((acc, k) => { acc[k] = typeof detData[k] === "object" ? JSON.stringify(detData[k]).slice(0,100) : detData[k]; return acc; }, {});
                  if (ean && String(ean).trim() && String(ean).trim() !== "0") {
                    atributosLimpos = [
                      ...atributosLimpos.filter(a => a.id !== "GTIN"),
                      { id: "GTIN", value_name: String(ean).trim() },
                    ];
                  }
                }
              }
            }
          } catch (e) {
            debugGtin.erro = e.message;
            // Se falhar, continua sem GTIN — o ML pode aceitar dependendo da categoria
          }
        }
      }

      const buildBody = (attrs) => ({
        family_name: (item.title || "").slice(0, 60),
        category_id: item.category_id,
        price: item.price,
        currency_id: item.currency_id || "BRL",
        available_quantity: novaQuantidade != null ? novaQuantidade : item.available_quantity,
        buying_mode: item.buying_mode || "buy_it_now",
        condition: item.condition || "new",
        listing_type_id: item.listing_type_id || "gold_special",
        seller_custom_field: novoSku || item.seller_custom_field || item.sku || undefined,
        pictures: item.pictures,
        attributes: attrs,
      });

      // Tenta criar com os atributos limpos
      let createRes = await fetch("https://api.mercadolibre.com/items", {
        method: "POST",
        headers: { Authorization: `Bearer ${tokenDestino}`, "Content-Type": "application/json" },
        body: JSON.stringify(buildBody(atributosLimpos)),
      });
      let created = await createRes.json();

      // Se falhar por atributos condicionais obrigatórios ausentes (ex: GTIN não encontrado no Bling),
      // remove somente os atributos com esse problema e tenta novamente sem eles
      if ((created.error || created.cause) && (created.cause || []).some(c => c.code === "item.attribute.missing_conditional_required")) {
        const attrsProblema = new Set();
        for (const c of (created.cause || []).filter(c => c.code === "item.attribute.missing_conditional_required")) {
          // attribute_id pode não vir — extrai da mensagem ex: "The attributes [GTIN] are required..."
          if (c.attribute_id) attrsProblema.add(c.attribute_id);
          // Pega só o primeiro [GRUPO] da mensagem (atributos, não categoria tipo MLB2676)
          const matches = [...(c.message || "").matchAll(/\[([A-Z_][A-Z0-9_,\s]*)\]/g)];
          if (matches.length > 0) {
            matches[0][1].split(",").map(s => s.trim()).filter(Boolean).forEach(id => attrsProblema.add(id));
          }
        }

        const attrsSemProblema = atributosLimpos.filter(a => !attrsProblema.has(a.id));

        // Só tenta se removeu algum atributo (para não repetir o mesmo body)
        if (attrsSemProblema.length < atributosLimpos.length) {
          createRes = await fetch("https://api.mercadolibre.com/items", {
            method: "POST",
            headers: { Authorization: `Bearer ${tokenDestino}`, "Content-Type": "application/json" },
            body: JSON.stringify(buildBody(attrsSemProblema)),
          });
          created = await createRes.json();
        }
      }

      if (created.error || created.cause?.some(c => c.type === "error")) {
        const erros = (created.cause || []).filter(c => c.type === "error");
        return res.status(400).json({ ok: false, error: created.message || "Erro ao criar anúncio", detalhes: erros.length ? erros : created.cause, raw: created, _debugGtin: debugGtin });
      }

      if (item.descricao) {
        try {
          await fetch(`https://api.mercadolibre.com/items/${created.id}/description`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${tokenDestino}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ plain_text: item.descricao }),
          });
        } catch (e) {}
      }

      return res.json({ ok: true, item_id: created.id, permalink: created.permalink });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  let token = req.query.token;

  // Busca token da Filial automaticamente do Firebase se não vier na URL
  // (usado pelos modos estoque e custos que operam na conta da Filial)

  // ── Frete médio por componente (para base de cálculo do IPI) ─────────────
  // Busca vendas dos últimos 60 dias, pega frete pago por anúncio (list_cost),
  // cruza com composição dos kits no Bling, rateia por valor de cada componente
  if (req.query.action === "frete-medio-componentes") {
    try {
      if (!token) return res.status(400).json({ ok: false, erro: "Token ML ausente" });

      const diasAtras = parseInt(req.query.dias || "60");
      const dataDe = new Date(Date.now() - diasAtras * 86400000).toISOString();

      // Resolve seller_id
      const meResFrete = await fetch("https://api.mercadolibre.com/users/me", {
        headers: { Authorization: `Bearer ${token}` },
      });
      const meFrete = await meResFrete.json();
      if (!meFrete.id) return res.status(401).json({ ok: false, erro: "Token ML inválido" });

      // Busca token Bling para pegar composição dos kits
      const blingTokenSnap = await fetch(`${process.env.FIREBASE_URL}/bling_token.json`);
      const blingToken = await blingTokenSnap.json();
      const blingHeaders = {
        Authorization: `Bearer ${blingToken?.access_token}`,
        Accept: "application/json",
      };

      // Pedidos pagos dos últimos X dias. Padrão: os 50 mais recentes.
      // todos=1: pagina o período inteiro; skus=A,B: só pedidos com esses SKUs (filtra antes de buscar o frete)
      const tInicio = Date.now();
      const todos = req.query.todos === "1";
      const filtroSkus = req.query.skus ? new Set(String(req.query.skus).split(",").map(x => x.trim().toUpperCase()).filter(Boolean)) : null;
      let orders = [], offset = 0, parcial = false;
      while (true) {
        const ordersResp = await fetch(
          `https://api.mercadolibre.com/orders/search?seller=${meFrete.id}&order.status=paid&order.date_created.from=${encodeURIComponent(dataDe)}&sort=date_desc&limit=50&offset=${offset}`,
          { headers: { Authorization: `Bearer ${token}` } }
        );
        if (!ordersResp.ok) { if (!orders.length) return res.status(ordersResp.status).json({ erro: "Erro ao buscar pedidos ML" }); parcial = true; break; }
        const ordersData = await ordersResp.json();
        const pag = ordersData.results || [];
        orders.push(...pag);
        offset += 50;
        if (!todos || pag.length < 50 || offset >= (ordersData.paging?.total || 0)) break;
        if (Date.now() - tInicio > 20000) { parcial = true; break; }
      }
      if (filtroSkus) orders = orders.filter(o => (o.order_items || []).some(i => filtroSkus.has(String(i.item?.seller_sku || "").trim().toUpperCase())));

      // Para cada pedido, busca o envio e pega o list_cost (frete pago pelo vendedor)
      // Agrupa por SKU do item vendido
      const fretePorSku = {}; // sku -> { totalFrete, totalQtd, pedidos }

      const sleep = ms => new Promise(r => setTimeout(r, ms));

      for (const order of orders) {
        // Pega SKU e quantidade de cada item do pedido
        const itens = order.order_items || [];
        if (!itens.length) continue;

        // Pega shipment_id direto do pedido (sem chamada extra)
        const shipmentId = order.shipping?.id;
        if (!shipmentId) continue;
        if (todos && Date.now() - tInicio > 45000) { parcial = true; break; }

        // Busca fees do shipment — campo que contém o custo real pago pelo vendedor
        await sleep(100);
        let listCost = 0;
        try {
          const feesResp = await fetch(
            `https://api.mercadolibre.com/shipments/${shipmentId}/fees`,
            { headers: { Authorization: `Bearer ${token}` } }
          );
          if (feesResp.ok) {
            const feesData = await feesResp.json();
            // seller_shipping_cost = custo líquido cobrado do vendedor
            listCost = Number(
              feesData?.seller_shipping_cost ??
              feesData?.cost?.seller_shipping_cost ??
              feesData?.shipping_cost ??
              0
            );
            // Fallback: tenta shipping_option dentro do shipment
            if (listCost <= 0) {
              const shipResp2 = await fetch(
                `https://api.mercadolibre.com/shipments/${shipmentId}`,
                { headers: { Authorization: `Bearer ${token}` } }
              );
              if (shipResp2.ok) {
                const ship = await shipResp2.json();
                listCost = Number(
                  ship?.shipping_option?.cost ??
                  ship?.base_cost ??
                  ship?.cost ??
                  0
                );
              }
            }
          }
        } catch(e) {}

        if (listCost <= 0) continue;

        // Distribui frete entre itens do pedido proporcionalmente ao preço
        const totalValorPedido = itens.reduce((s, it) => s + (Number(it.unit_price || 0) * Number(it.quantity || 1)), 0);

        for (const item of itens) {
          // Busca SKU do anúncio no Bling (pode estar no título ou precisar buscar)
          const itemId = item.item?.id;
          const qty = Number(item.quantity || 1);
          const valorItem = Number(item.unit_price || 0) * qty;
          const freteItem = totalValorPedido > 0 ? listCost * (valorItem / totalValorPedido) : listCost / itens.length;

          // SKU: o pedido já traz seller_sku; só busca o anúncio se não vier
          let sku = item.item?.seller_sku ? String(item.item.seller_sku).trim() : null;
          if (filtroSkus && sku && !filtroSkus.has(sku.toUpperCase())) continue;
          if (!sku) try {
            await sleep(80);
            const itemResp = await fetch(
              `https://api.mercadolibre.com/items/${itemId}?attributes=id,seller_sku`,
              { headers: { Authorization: `Bearer ${token}` } }
            );
            if (itemResp.ok) {
              const itemData = await itemResp.json();
              sku = itemData.seller_sku || null;
            }
          } catch(e) {}

          if (!sku) continue;

          if (!fretePorSku[sku]) fretePorSku[sku] = { totalFrete: 0, totalQtd: 0 };
          fretePorSku[sku].totalFrete += freteItem;
          fretePorSku[sku].totalQtd += qty;
        }
      }

      // Agora para cada SKU, verifica se é kit no Bling e desmembra
      // freteMedioComponente -> { componente_sku: freteUnitMedio }
      const freteComponente = {}; // sku_componente -> { totalFreteAtribuido, totalQtd }
      const skusKit = {}; // sku_kit -> [{ sku_comp, qtdPorKit, custoComp }]

      for (const [sku, dados] of Object.entries(fretePorSku)) {
        const freteUnitKit = dados.totalFrete / dados.totalQtd; // frete por unidade de kit

        // Busca produto no Bling para ver se é kit
        await sleep(150);
        let componentes = null;
        let custoTotalKit = 0;
        try {
          const buscaResp = await fetch(
            `https://www.bling.com.br/Api/v3/produtos?codigo=${encodeURIComponent(sku)}&limite=3`,
            { headers: blingHeaders }
          );
          if (buscaResp.ok) {
            const buscaData = await buscaResp.json();
            const prod = (buscaData.data || []).find(p => String(p.codigo||'').trim() === sku.trim()) || (buscaData.data||[])[0];
            if (prod) {
              await sleep(150);
              const detResp = await fetch(`https://www.bling.com.br/Api/v3/produtos/${prod.id}`, { headers: blingHeaders });
              if (detResp.ok) {
                const detData = (await detResp.json()).data || {};
                const estrutura = detData.estrutura?.componentes || [];
                if (estrutura.length > 0) {
                  // É kit — busca cada componente para saber o custo
                  const comps = [];
                  for (const comp of estrutura) {
                    const compId = comp.produto?.id;
                    const compQtd = Number(comp.quantidade || 1);
                    if (!compId) continue;
                    await sleep(100);
                    const compResp = await fetch(`https://www.bling.com.br/Api/v3/produtos/${compId}`, { headers: blingHeaders });
                    if (compResp.ok) {
                      const compData = (await compResp.json()).data || {};
                      const compSku = compData.codigo || '';
                      const compCusto = Number(compData.fornecedor?.precoCusto || compData.preco || 0);
                      comps.push({ sku: compSku, qtdPorKit: compQtd, custo: compCusto });
                      custoTotalKit += compCusto * compQtd;
                    }
                  }
                  componentes = comps;
                }
              }
            }
          }
        } catch(e) {}

        if (componentes && componentes.length > 0 && custoTotalKit > 0) {
          // Rateia frete do kit proporcionalmente pelo custo de cada componente
          for (const comp of componentes) {
            const proporcao = (comp.custo * comp.qtdPorKit) / custoTotalKit;
            const freteAtribuidoComp = freteUnitKit * proporcao; // frete por unidade de componente
            const qtdTotalComp = dados.totalQtd * comp.qtdPorKit;

            if (!freteComponente[comp.sku]) freteComponente[comp.sku] = { totalFreteAtribuido: 0, totalQtd: 0 };
            freteComponente[comp.sku].totalFreteAtribuido += freteAtribuidoComp * qtdTotalComp;
            freteComponente[comp.sku].totalQtd += qtdTotalComp;
          }
        } else {
          // Produto simples — frete é direto por unidade
          if (!freteComponente[sku]) freteComponente[sku] = { totalFreteAtribuido: 0, totalQtd: 0 };
          freteComponente[sku].totalFreteAtribuido += dados.totalFrete;
          freteComponente[sku].totalQtd += dados.totalQtd;
        }
      }

      // Calcula média final por componente
      const resultado = {};
      for (const [sku, dados] of Object.entries(freteComponente)) {
        if (dados.totalQtd > 0) {
          resultado[sku] = Number((dados.totalFreteAtribuido / dados.totalQtd).toFixed(4));
        }
      }

      // Salva no Firebase para uso na calculadora IPI
      // Com filtro de SKUs, só atualiza essas peças (PATCH) sem apagar o frete das outras
      if (filtroSkus) {
        await fetch(`${process.env.FIREBASE_URL}/frete_medio_componentes/dados.json`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(resultado) });
        await fetch(`${process.env.FIREBASE_URL}/frete_medio_componentes.json`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ atualizadoEm: Date.now() }) });
      } else {
        await fetch(`${process.env.FIREBASE_URL}/frete_medio_componentes.json`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ dados: resultado, atualizadoEm: Date.now(), diasBase: diasAtras, pedidosAnalisados: orders.length })
        });
      }

      return res.json({ ok: true, resultado, pedidosAnalisados: orders.length, diasBase: diasAtras, parcial });
    } catch(e) {
      return res.status(500).json({ erro: e.message });
    }
  }

    if ((req.query.estoque || req.query.custos || req.query.action === "testads" || req.query.action === "testpacking" || req.query.action === "testinbound" || req.query.cron === "prices") && !token && process.env.FIREBASE_URL) {
    try {
      const tR = await fetch(`${process.env.FIREBASE_URL}/ml_token_filial.json`);
      const tData = await tR.json();
      token = tData?.access_token;
    } catch (e) { /* segue sem token, cai no erro padrão abaixo */ }
  }

  // ── Catálogo de anúncios ativos (para modal de promoção) ──────────────────
  if (req.query.action === "buscar-catalogo" && req.method === "GET") {
    try {
      const { token: tokenC } = req.query;
      const forceRefresh = req.query.refresh === "1";
      if (!tokenC) return res.status(400).json({ ok: false, error: "token obrigatório" });
      const meRes = await fetch("https://api.mercadolibre.com/users/me", { headers: { Authorization: `Bearer ${tokenC}` } });
      const me = await meRes.json();
      if (!me.id) return res.status(401).json({ ok: false, error: "Token inválido" });
      const sellerId = me.id;
      const fbUrl = process.env.FIREBASE_URL;

      // Tentar Firebase primeiro (só se não for refresh forçado)
      if (!forceRefresh) {
        try {
          const fbSnap = await fetch(`${fbUrl}/catalogo_ml/${sellerId}.json`);
          const fbData = await fbSnap.json();
          if (fbData && fbData.itens && fbData.itens.length > 0) {
            return res.json({ ok: true, itens: fbData.itens, seller_id: sellerId, source: "cache" });
          }
        } catch(e) {}
      }

      // Buscar do ML
      const ids = [];
      for (const status of ["active", "paused"]) {
        for (let offset = 0; offset < 300; offset += 50) {
          const r = await fetch(`https://api.mercadolibre.com/users/${sellerId}/items/search?status=${status}&limit=50&offset=${offset}`, { headers: { Authorization: `Bearer ${tokenC}` } });
          const d = await r.json();
          const batch = d.results || [];
          ids.push(...batch);
          if (batch.length < 50) break;
        }
      }
      const itens = [];
      for (let i = 0; i < ids.length; i += 20) {
        const lote = ids.slice(i, i + 20);
        const r = await fetch(`https://api.mercadolibre.com/items?ids=${lote.join(",")}&attributes=id,title,seller_sku,available_quantity,price,status,thumbnail`, { headers: { Authorization: `Bearer ${tokenC}` } });
        const arr = await r.json();
        arr.forEach(e => {
          if (e.code === 200 && e.body) {
            itens.push({ id: e.body.id, titulo: e.body.title, sku: e.body.seller_sku || "", estoque: e.body.available_quantity || 0, preco: e.body.price || 0, status: e.body.status || "active", thumbnail: (e.body.thumbnail||"").replace("http://","https://") });
          }
        });
      }

      // Salvar no Firebase para uso futuro
      if (fbUrl && itens.length > 0) {
        fetch(`${fbUrl}/catalogo_ml/${sellerId}.json`, {
          method: "PUT", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ itens, atualizado_em: Date.now(), total: itens.length })
        }).catch(() => {});
      }

      return res.json({ ok: true, itens, seller_id: sellerId, source: "ml" });
    } catch(e) { return res.status(500).json({ ok: false, error: e.message }); }
  }

  // ── Parsear JSON da DUIMP ──────────────────────────────────────────────────
  if (req.query.action === 'parsear-duimp' && req.method === 'POST') {
    try {
      const duimp = req.body || {};
      const eg = duimp.extratoGeral || {};
      const ei = duimp.extratoItens || [];

      const getTrib = (tributos, codigo) => {
        const t = (tributos || []).find(x => String(x.tributo?.codigo || x.codigo || '') === String(codigo));
        if (!t) return { valor: 0, aliquota: 0, base: 0 };
        return {
          valor:    Number(t.valorDevido ?? t.valorARecolher ?? 0),
          aliquota: Number(t.valorAliquota ?? t.aliquota ?? 0),
          base:     Number(t.valorBaseCalculo ?? t.baseCalculo ?? 0),
        };
      };

      // SISCOMEX nos tributos gerais
      let siscomex = 0;
      (eg.listaTributos || []).forEach(t => {
        const cod  = String(t.tributo?.codigo || t.codigo || '');
        const desc = (t.tributo?.descricao || t.descricao || '').toUpperCase();
        if (cod === 'I' || desc.includes('SISCOMEX') || desc.includes('UTILIZA')) {
          siscomex = Number(t.valorDevido ?? t.valorARecolher ?? 0);
        }
      });

      const exportadorNome = ei[0]?.exportadorNome || ei[0]?.fabricanteCodigo || '';
      const frete = Number(eg.cargaValorFreteTotalReal ?? eg.carga?.totalFreteReal ?? eg.cargaValorFreteTotal ?? 0);

      const resultado = {
        numero:      eg.numeroDuimp || '',
        dataRegistro: eg.dataRegistro ? new Date(eg.dataRegistro).toISOString().split('T')[0] : new Date().toISOString().split('T')[0],
        importador:  { cnpj: eg.identificacao?.cpfCnpj?.codigo || '', nome: eg.identificacao?.cpfCnpj?.descricao || '' },
        paisProcedencia: eg.paisProcedencia?.descricao || '',
        vmleTotal:   Number(eg.vmleReal || 0),
        frete,
        seguro:      Number(eg.seguroValorMoedaReal || 0),
        siscomex,
        exportador:  { nome: exportadorNome, pais: eg.paisProcedencia?.descricao || 'China, República Popular', codigoPais: '1058' },
        itens: ei.map(item => {
          const tributos = item.tributosCalculados || [];
          const ii     = getTrib(tributos, '1');
          const ipi    = getTrib(tributos, '2');
          const pis    = getTrib(tributos, '6');
          const cofins = getTrib(tributos, '7');
          const vmle   = Number(item.vmle || 0);
          const qtd    = Number(item.quantidadeComercial || 1);
          const descricao = (item.produto?.denominacao || item.produto?.descricao || item.descricaoMercadoria || '').trim();
          return {
            numeroItem:       item.numeroItem || '',
            ncm:              (item.ncm?.codigo || '').replace(/\D/g, ''),
            descricao:        descricao.slice(0, 120),
            descricaoCompleta: descricao.slice(0, 500),
            quantidade:       qtd,
            unidade:          item.unidadeComercial?.codigo || 'UN',
            vmle,
            valorUnitario:    qtd > 0 ? Math.round((vmle / qtd) * 10000) / 10000 : 0,
            exportador:       item.exportadorNome || exportadorNome,
            valorII:    ii.valor,     aliqII:    ii.aliquota,    baseII:    ii.base,
            valorIPI:   ipi.valor,    aliqIPI:   ipi.aliquota,   baseIPI:   ipi.base,
            valorPIS:   pis.valor,    aliqPIS:   pis.aliquota,   basePIS:   pis.base || vmle,
            valorCOFINS: cofins.valor, aliqCOFINS: cofins.aliquota, baseCOFINS: cofins.base || vmle,
            icmsAliquota: 17.5,
            baseIcms: 0,
            sku: '',
          };
        }),
      };
      return res.json({ ok: true, resultado });
    } catch(e) { return res.status(500).json({ ok: false, erro: e.message }); }
  }

  // ── Email Hostinger: webhook (recebe notificação de email novo) ──
  if (req.query.action === "email-webhook" && req.method === "POST") {
    try {
      const fbUrl = process.env.FIREBASE_URL;
      // Validar secret
      const secret = req.headers["x-webhook-secret"] || req.headers["x-hostinger-signature"] || req.query.secret || "";
      let webhookSecret = "";
      try { const sr = await fetch(`${fbUrl}/config/hostinger_webhook_secret.json`); webhookSecret = (await sr.json()) || ""; } catch(e) {}
      if (webhookSecret && secret !== webhookSecret) {
        console.log("[email-webhook] secret inválido:", secret?.slice(0,10));
        return res.status(401).json({ ok: false, error: "Unauthorized" });
      }
      const payload = req.body || {};
      const rawBody = JSON.stringify(payload).slice(0, 500);
      console.log("[email-webhook] headers:", JSON.stringify({
        'content-type': req.headers['content-type'],
        'x-webhook-secret': req.headers['x-webhook-secret']?.slice(0,10),
        'x-hostinger-signature': req.headers['x-hostinger-signature']?.slice(0,10),
      }));
      console.log("[email-webhook] body completo:", rawBody);

      // Tentar extrair de múltiplos formatos possíveis da Hostinger
      const from = payload.from || payload.sender || payload.message?.from || payload.email?.from || payload.data?.from || "";
      const subject = payload.subject || payload.message?.subject || payload.email?.subject || payload.data?.subject || "";
      const uid = payload.uid || payload.message?.uid || payload.message_id || payload.id || "";
      const recebido_em = Date.now();

      const notif = { recebido_em, from, subject, uid, _raw: rawBody };

      // Salvar em email_notificacoes (todos)
      await fetch(`${fbUrl}/email_notificacoes.json`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(notif)
      });

      const fromStr = (typeof from === "object" ? (from.address || from.name || "") : from).toLowerCase();
      const subjectStr = subject.toLowerCase();

      // ── Classificar: Vencimento no dia (eContador) ──
      if (subjectStr.includes("vencimento no dia") || subjectStr.includes("guia com vencimento")) {
        try {
          // Buscar corpo do email para extrair dados
          let emailToken = "";
          try { const tr = await fetch(`${fbUrl}/config/hostinger_mail_token.json`); emailToken = (await tr.json()) || ""; } catch(e) {}

          let titulo = "", valor = "", vencimento = "", corpo = "";
          if (emailToken && uid) {
            // Buscar mailbox_id
            const meRes = await fetch("https://api.mail.hostinger.com/api/v1/me", { headers: { Authorization: `Bearer ${emailToken}` } });
            const meData = await meRes.json();
            const mailboxes = meData?.data?.mailboxes || meData?.mailboxes || [];
            const mailbox = mailboxes[0];
            const mbId = mailbox?.id || mailbox?.resourceId;
            if (mbId) {
              // Buscar conteúdo texto do email
              const textRes = await fetch(`https://api.mail.hostinger.com/api/v1/mailboxes/${mbId}/folders/INBOX/messages/${uid}/text`, {
                headers: { Authorization: `Bearer ${emailToken}` }
              });
              if (textRes.ok) {
                const textData = await textRes.json();
                corpo = (textData.data?.plain || textData.data?.text || textData.plain || textData.text || "");
              }
            }
          }

          // Extrair campos via regex do corpo
          const rTitulo = corpo.match(/T[ií]tulo do documento[:\s]+([^\n\r]+)/i);
          const rVenc   = corpo.match(/Data de Vencimento[:\s]+([0-9\/\-]+)/i);
          const rValor  = corpo.match(/Valor[:\s]+R\$\s*([\d.,]+)/i);

          titulo     = rTitulo ? rTitulo[1].trim() : subject;
          vencimento = rVenc   ? rVenc[1].trim()   : new Date().toLocaleDateString("pt-BR");
          valor      = rValor  ? rValor[1].trim()   : "";

          await fetch(`${fbUrl}/email_vencimentos.json`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ recebido_em, from: fromStr, subject, titulo, valor, vencimento, uid, lido: false })
          });
          console.log("[email-webhook] vencimento detectado:", titulo, valor, vencimento);
        } catch(e) { console.error("[email-webhook] erro ao processar vencimento:", e.message); }
      }

      // ── Classificar: Formulário do site (Formspree) ──
      if (fromStr.includes("formspree")) {
        try {
          await fetch(`${fbUrl}/email_formularios.json`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ recebido_em, from: fromStr, subject, uid, lido: false })
          });
          console.log("[email-webhook] formulário detectado:", subject);
        } catch(e) { console.error("[email-webhook] erro ao salvar formulário:", e.message); }
      }

      return res.status(200).json({ ok: true });
    } catch(e) { return res.status(500).json({ ok: false, error: e.message }); }
  }

  // ── Email Hostinger: marcar como lido ──
  if (req.query.action === "email-marcar-lido" && req.method === "POST") {
    try {
      const fbUrl = process.env.FIREBASE_URL;
      let emailToken = "";
      try { const tr = await fetch(`${fbUrl}/config/hostinger_mail_token.json`); emailToken = (await tr.json()) || ""; } catch(e) {}
      if (!emailToken) return res.status(400).json({ ok: false, error: "Token não configurado" });
      const headers = { Authorization: `Bearer ${emailToken}`, "Content-Type": "application/json" };
      const { mailbox_id, uid } = req.body || {};
      if (!mailbox_id || !uid) return res.status(400).json({ ok: false, error: "mailbox_id e uid obrigatórios" });
      const r = await fetch(`https://api.mail.hostinger.com/api/v1/mailboxes/${mailbox_id}/folders/INBOX/messages/flags`, {
        method: "POST", headers,
        body: JSON.stringify({ uids: [Number(uid)], flags: ["\\Seen"], action: "add" })
      });
      const d = await r.json();
      return res.json({ ok: r.ok, ...d });
    } catch(e) { return res.status(500).json({ ok: false, error: e.message }); }
  }

  // ── Email Hostinger: listar ──
  if (req.query.action === "email-listar" && req.method === "GET") {
    try {
      const fbUrl = process.env.FIREBASE_URL;
      let emailToken = "";
      try { const tr = await fetch(`${fbUrl}/config/hostinger_mail_token.json`); emailToken = (await tr.json()) || ""; } catch(e) {}
      if (!emailToken) return res.status(400).json({ ok: false, error: "Token Hostinger não configurado" });
      const headers = { Authorization: `Bearer ${emailToken}`, "Content-Type": "application/json" };

      // Buscar mailbox ID via /api/v1/me
      const meRes = await fetch(`https://api.mail.hostinger.com/api/v1/me`, { headers });
      const meData = await meRes.json();
      console.log("[email-listar] me:", JSON.stringify(meData).slice(0, 300));
      // meData.data.mailboxes[] ou meData.mailboxes[] ou meData diretamente
      const mailboxes = meData?.data?.mailboxes || meData?.mailboxes || (Array.isArray(meData) ? meData : [meData]);
      const mailbox = mailboxes.find(m => m.address === "diogo@digoo.com.br" || m.email === "diogo@digoo.com.br") || mailboxes[0];
      if (!mailbox) return res.status(400).json({ ok: false, error: "Mailbox não encontrado", raw: meData });
      const mbId = mailbox.id || mailbox.resourceId || mailbox.resource_id || mailbox.mailbox_id;
      console.log("[email-listar] mbId:", mbId);

      // Listar mensagens da INBOX
      const limit = req.query.limit || 30;
      const msgRes = await fetch(`https://api.mail.hostinger.com/api/v1/mailboxes/${mbId}/folders/INBOX/messages?limit=${limit}`, { headers });
      const msgData = await msgRes.json();
      console.log("[email-listar] msgs:", msgRes.status, JSON.stringify(msgData).slice(0, 300));
      // A API retorna { data: { messages: [...] } } ou { data: [...] }
      const msgs = msgData.data?.messages || msgData.data || msgData.messages || msgData.items || [];
      const msgsArr = Array.isArray(msgs) ? msgs : [];
      if (msgsArr[0]) console.log("[email-listar] email[0] keys:", Object.keys(msgsArr[0]), "uid:", msgsArr[0].uid, "id:", msgsArr[0].id, "from:", JSON.stringify(msgsArr[0].from)?.slice(0,60), "seen:", msgsArr[0].seen, "flags:", msgsArr[0].flags);
      return res.json({ ok: true, mailbox_id: mbId, messages: msgsArr });
    } catch(e) { return res.status(500).json({ ok: false, error: e.message }); }
  }

  // ── Email Hostinger: excluir mensagens ──
  if (req.query.action === "email-excluir" && req.method === "POST") {
    try {
      const fbUrl = process.env.FIREBASE_URL;
      let emailToken = "";
      try { const tr = await fetch(`${fbUrl}/config/hostinger_mail_token.json`); emailToken = (await tr.json()) || ""; } catch(e) {}
      if (!emailToken) return res.status(400).json({ ok: false, error: "Token Hostinger não configurado" });
      const headers = { Authorization: `Bearer ${emailToken}`, "Content-Type": "application/json" };
      const { mailbox_id, uids } = req.body || {};
      if (!mailbox_id || !uids?.length) return res.status(400).json({ ok: false, error: "mailbox_id e uids obrigatórios" });
      const r = await fetch(`https://api.mail.hostinger.com/api/v1/mailboxes/${mailbox_id}/folders/INBOX/messages/delete`, {
        method: "POST", headers,
        body: JSON.stringify({ uids })
      });
      const d = await r.json();
      return res.json({ ok: r.ok, ...d });
    } catch(e) { return res.status(500).json({ ok: false, error: e.message }); }
  }

  // ── Email Hostinger: ler mensagem ──
  if (req.query.action === "email-ler" && req.method === "GET") {
    try {
      const fbUrl = process.env.FIREBASE_URL;
      let emailToken = "";
      try { const tr = await fetch(`${fbUrl}/config/hostinger_mail_token.json`); emailToken = (await tr.json()) || ""; } catch(e) {}
      if (!emailToken) return res.status(400).json({ ok: false, error: "Token Hostinger não configurado" });
      const headers = { Authorization: `Bearer ${emailToken}` };
      const { id, mailbox_id } = req.query;
      if (!id || !mailbox_id) return res.status(400).json({ ok: false, error: "id e mailbox_id obrigatórios" });

      // Buscar metadados do email
      const r = await fetch(`https://api.mail.hostinger.com/api/v1/mailboxes/${mailbox_id}/folders/INBOX/messages/${id}`, { headers });
      const d = await r.json();
      const msg = d.data || d;

      // Tentar buscar conteúdo via diferentes endpoints
      let textContent = "", htmlContent = "";
      const endpointsTentativa = [
        `https://api.mail.hostinger.com/api/v1/mailboxes/${mailbox_id}/folders/INBOX/messages/${id}/text`,
        `https://api.mail.hostinger.com/api/v1/mailboxes/${mailbox_id}/folders/INBOX/messages/${id}/body`,
        `https://api.mail.hostinger.com/api/v1/mailboxes/${mailbox_id}/folders/INBOX/messages/${id}/content`,
      ];
      for (const url of endpointsTentativa) {
        try {
          const textRes = await fetch(url, { headers });
          const textData = await textRes.json();
          const td = textData.data || textData;
          console.log("[email-ler] tentativa", url.split("/").pop(), "status:", textRes.status, "keys:", Object.keys(td));
          if (textRes.ok && (td.plain || td.text || td.html || td.body)) {
            textContent = td.plain || td.text || td.body || "";
            htmlContent = td.html || "";
            break;
          }
        } catch(e) {}
      }

      console.log("[email-ler] msg keys:", Object.keys(msg), "from:", JSON.stringify(msg.from)?.slice(0,60), "subject:", msg.subject);
      return res.json({ ok: true, message: { ...msg, text: textContent, html: htmlContent } });
    } catch(e) { return res.status(500).json({ ok: false, error: e.message }); }
  }

  // ── Email Hostinger: responder ──
  if (req.query.action === "email-responder" && req.method === "POST") {
    try {
      const fbUrl = process.env.FIREBASE_URL;
      let emailToken = "";
      try { const tr = await fetch(`${fbUrl}/config/hostinger_mail_token.json`); emailToken = (await tr.json()) || ""; } catch(e) {}
      if (!emailToken) return res.status(400).json({ ok: false, error: "Token Hostinger não configurado" });
      const headers = { Authorization: `Bearer ${emailToken}`, "Content-Type": "application/json" };
      const { mailbox_id, id, para, assunto, texto } = req.body || {};
      if (!texto || !para || !mailbox_id) return res.status(400).json({ ok: false, error: "para, texto e mailbox_id obrigatórios" });

      const body = {
        to: [para],
        subject: assunto || "Re:",
        text: texto,
        ...(id ? { inReplyTo: { uid: Number(id), folder: "INBOX" } } : {})
      };
      console.log("[email-responder] para:", para, "assunto:", assunto, "mbId:", mailbox_id, "body:", JSON.stringify(body).slice(0,200));

      const r = await fetch(`https://api.mail.hostinger.com/api/v1/mailboxes/${mailbox_id}/send`, {
        method: "POST", headers, body: JSON.stringify(body)
      });
      const rawText = await r.text();
      console.log("[email-responder] status:", r.status, "raw:", rawText.slice(0, 300));
      let d;
      try { d = JSON.parse(rawText); } catch(e) { d = { raw: rawText }; }
      return res.json({ ok: r.ok, status: r.status, ...d });
    } catch(e) { return res.status(500).json({ ok: false, error: e.message }); }
  }
  // ── Buscar detalhes de item para modal de confirmação ──────────────────
  if (req.query.action === 'buscar-item-detalhes' && req.method === 'GET') {
    try {
      const { item_id, token: tokenD } = req.query;
      if (!item_id || !tokenD) return res.status(400).json({ ok: false, error: "item_id e token obrigatórios" });
      const itemRes = await fetch(`https://api.mercadolibre.com/items/${item_id}`, {
        headers: { Authorization: `Bearer ${tokenD}` }
      });
      const item = await itemRes.json();
      console.log("[buscar-item-detalhes]", item_id, "category:", item.category_id, "attrs:", item.attributes?.length, "thumb:", !!item.thumbnail, "error:", item.error);
      let categoriaNome = item.category_id || "—";
      try {
        const catRes = await fetch(`https://api.mercadolibre.com/categories/${item.category_id}`);
        const catData = await catRes.json();
        categoriaNome = catData.name || item.category_id;
      } catch(e) {}
      const atributos = (item.attributes || [])
        .filter(a => a.value_name && !['SELLER_SKU','ITEM_CONDITION'].includes(a.id))
        .slice(0, 10)
        .map(a => ({ name: a.name, value_name: a.value_name }));
      const sku = item.seller_custom_field || (item.attributes||[]).find(a => a.id === 'SELLER_SKU')?.value_name || '';
      const thumbnail = (item.pictures?.[0]?.url || item.thumbnail || "").replace('http://', 'https://');
      const pictures_count = (item.pictures || []).length;
      return res.json({ ok: true, categoria: categoriaNome, thumbnail, listing_type: item.listing_type_id || "", atributos, pictures_count, sku, price: item.price || 0, available_quantity: item.available_quantity || 0 });
    } catch(e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // ── Criar anúncio no ML ─────────────────────────────────────────────────
  if (req.query.action === 'criar-anuncio' && req.method === 'POST') {
    try {
      const { token: tokenBody, titulo, descricao, preco, estoque, item_id_origem } = req.body;
      if (!tokenBody || !titulo || !preco) return res.status(400).json({ ok: false, error: "token, titulo e preco obrigatórios" });
      if (!item_id_origem) return res.status(400).json({ ok: false, error: "item_id_origem obrigatório" });

      // Buscar item original completo para clonar atributos
      const itemOrigRes = await fetch(`https://api.mercadolibre.com/items/${item_id_origem}`, {
        headers: { Authorization: `Bearer ${tokenBody}` }
      });
      const itemOrig = await itemOrigRes.json();
      if (!itemOrig.id) return res.status(400).json({ ok: false, error: "Item original não encontrado" });

      const pictures = (itemOrig.pictures || []).slice(0, 5)
        .map(p => ({ source: (p.url || p.secure_url || "").replace('http://', 'https://') }))
        .filter(p => p.source);

      const body = {
        family_name: titulo,
        category_id: itemOrig.category_id,
        price: Number(preco),
        currency_id: "BRL",
        available_quantity: Number(estoque) || 1,
        buying_mode: itemOrig.buying_mode || "buy_it_now",
        condition: itemOrig.condition || "new",
        listing_type_id: itemOrig.listing_type_id || "gold_special",
        ...(itemOrig.sale_terms?.length ? { sale_terms: itemOrig.sale_terms } : {}),
        ...(itemOrig.attributes?.length ? { attributes: itemOrig.attributes.filter(a => a.value_name && a.id !== 'SELLER_SKU') } : {}),
        ...(pictures.length > 0 ? { pictures } : {}),
      };

      console.log("[criar-anuncio] category:", body.category_id, "attrs:", body.attributes?.length, "pics:", pictures.length);

      const crRes = await fetch('https://api.mercadolibre.com/items', {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenBody}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      const crData = await crRes.json();
      console.log("[criar-anuncio] ML response:", JSON.stringify(crData).slice(0, 500));

      if (crData.id) {
        if (descricao) {
          try {
            await fetch(`https://api.mercadolibre.com/items/${crData.id}/description`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${tokenBody}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ plain_text: descricao })
            });
          } catch(e) {}
        }
        return res.json({ ok: true, item_id: crData.id, permalink: crData.permalink });
      } else {
        console.log("[criar-anuncio] erro:", JSON.stringify(crData));
        return res.status(400).json({ ok: false, error: crData.message || JSON.stringify(crData.cause || crData), cause: crData.cause });
      }
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }


  // ── Reclamações: sincronizar claims abertas do ML → Firebase ──
  if (req.query.action === "sincronizar-reclamacoes" && req.method === "POST") {
    try {
      const fbUrl = process.env.FIREBASE_URL;
      if (!fbUrl) return res.status(500).json({ ok: false, error: "Firebase não configurado" });

      // Buscar tokens das duas contas
      const [tkMR, tkFR] = await Promise.all([
        fetch(`${fbUrl}/ml_token.json`),
        fetch(`${fbUrl}/ml_token_filial.json`),
      ]);
      const tkM = await tkMR.json().catch(() => null);
      const tkF = await tkFR.json().catch(() => null);
      const contas = [];
      if (tkM?.access_token) contas.push({ token: tkM.access_token, label: "Matriz RS" });
      if (tkF?.access_token) contas.push({ token: tkF.access_token, label: "Filial SP" });
      if (!contas.length) return res.status(400).json({ ok: false, error: "Nenhum token disponível" });

      const anthropicKey = process.env.ANTHROPIC_API_KEY;
      let totalSalvas = 0;
      const erros = [];

      for (const conta of contas) {
        try {
          // Buscar user_id desta conta
          const meR = await fetch("https://api.mercadolibre.com/users/me", {
            headers: { Authorization: `Bearer ${conta.token}` }
          });
          const me = await meR.json();
          const sellerId = me.id;
          if (!sellerId) continue;

          // Buscar claims abertas desta conta
          const claimsR = await fetch(
            `https://api.mercadolibre.com/post-purchase/v1/claims/search?seller_id=${sellerId}&status=opened&limit=50`,
            { headers: { Authorization: `Bearer ${conta.token}` } }
          );
          if (!claimsR.ok) {
            // Tenta endpoint alternativo
            const claimsR2 = await fetch(
              `https://api.mercadolibre.com/post-purchase/v1/claims?role=seller&status=opened&limit=50`,
              { headers: { Authorization: `Bearer ${conta.token}` } }
            );
            if (!claimsR2.ok) { erros.push(`${conta.label}: HTTP ${claimsR.status}`); continue; }
            var claimsData = await claimsR2.json();
          } else {
            var claimsData = await claimsR.json();
          }

          const claims = claimsData?.data || claimsData?.results || claimsData || [];
          if (!Array.isArray(claims)) { erros.push(`${conta.label}: resposta inesperada`); continue; }

          for (const claim of claims) {
            const claimId = String(claim.id || claim.claim_id || "");
            if (!claimId) continue;

            // Verificar se já existe no Firebase
            const existeR = await fetch(`${fbUrl}/reclamacoes_pendentes/${claimId}.json`);
            const existe = await existeR.json();
            if (existe && !existe.respondida) continue; // já processada e não respondida, pula

            // Buscar detalhes completos se só temos o summary
            let claimDetail = claim;
            if (!claim.order_id) {
              const detR = await fetch(
                `https://api.mercadolibre.com/post-purchase/v1/claims/${claimId}`,
                { headers: { Authorization: `Bearer ${conta.token}` } }
              );
              if (detR.ok) claimDetail = await detR.json();
            }

            // Buscar mensagens
            let mensagens = [];
            try {
              const msgR = await fetch(
                `https://api.mercadolibre.com/post-purchase/v1/claims/${claimId}/messages`,
                { headers: { Authorization: `Bearer ${conta.token}` } }
              );
              if (msgR.ok) {
                const md = await msgR.json();
                mensagens = (md.messages || md || []).slice(0, 10);
              }
            } catch(e) {}

            // Buscar info do pedido/produto
            let infoItem = {};
            try {
              const orderId = claimDetail.order_id;
              if (orderId) {
                const orderR = await fetch(`https://api.mercadolibre.com/orders/${orderId}`, {
                  headers: { Authorization: `Bearer ${conta.token}` }
                });
                if (orderR.ok) {
                  const order = await orderR.json();
                  const firstItem = (order.order_items || [])[0];
                  if (firstItem?.item) {
                    infoItem = {
                      titulo: firstItem.item.title || "",
                      item_id: firstItem.item.id || "",
                      sku: firstItem.item.seller_sku || "",
                      quantidade: firstItem.quantity || 1,
                    };
                  }
                }
              }
            } catch(e) {}

            // Buscar treinamento por tipo
            const tipoClaim = claimDetail.reason_id || claimDetail.type || "geral";
            let treinamento = [];
            try {
              const trR = await fetch(`${fbUrl}/reclamacoes_treinamento/${tipoClaim}.json`);
              const trData = await trR.json();
              if (trData && typeof trData === "object") {
                treinamento = Object.values(trData).filter(e => e?.situacao && e?.resposta).slice(0, 5);
              }
            } catch(e) {}

            // Hora BR para saudação
            const horaBR = new Date().toLocaleString("en-US", { timeZone: "America/Sao_Paulo", hour: "numeric", hour12: false });
            const h = parseInt(horaBR, 10);
            const saudacao = h < 12 ? "Bom dia" : h < 18 ? "Boa tarde" : "Boa noite";

            // Chamar Claude para analisar — DESLIGADO por enquanto (economia de API); ligar com IA_RECLAMACOES=1 na Vercel
            let sugestao = { tipo_reclamacao: "outro", resumo: "", requires_attention: true, suggested_answer: "", acao_sugerida: "outro" };
            if (anthropicKey && process.env.IA_RECLAMACOES === "1") {
              try {
                const sistemaClaude = `Você é atendente especializado em pós-venda da Digoo Brasil no Mercado Livre.
Analise a reclamação e retorne APENAS JSON válido:
{"tipo_reclamacao":"item_nao_recebido|item_diferente|item_defeituoso|item_incompleto|arrependimento|outro","resumo":"Uma frase resumindo o problema","requires_attention":true/false,"suggested_answer":"Resposta sugerida (vazia se requires_attention=true)","acao_sugerida":"reembolso|reenvio|troca|explicacao|aguardar_transportadora|outro"}
REGRAS: Comece com "${saudacao}!". Seja empático e objetivo.
Respostas de treinamento anteriores: ${JSON.stringify(treinamento)}`;
                const contexto = {
                  claim_id: claimId,
                  tipo_claim: tipoClaim,
                  status: claimDetail.status,
                  produto: infoItem,
                  descricao: claimDetail.reason?.description || claimDetail.player_role_details?.description || "",
                  mensagens: mensagens.map(m => ({ de: m.from?.role || m.sender_role || "cliente", texto: (m.message || m.text || "").slice(0, 300) })),
                };
                const claudeR = await fetch("https://api.anthropic.com/v1/messages", {
                  method: "POST",
                  headers: { "Content-Type": "application/json", "x-api-key": anthropicKey, "anthropic-version": "2023-06-01", "x-ops-funcao": "reclamacoes-sync" },
                  body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 600, system: sistemaClaude, messages: [{ role: "user", content: JSON.stringify(contexto) }] }),
                });
                const cd = await claudeR.json();
                const raw = ((cd.content || []).find(b => b.type === "text")?.text || "{}").trim().replace(/```json\s*|\s*```/g, "");
                sugestao = JSON.parse(raw);
              } catch(e) {}
            }

            // Salvar no Firebase
            const registro = {
              claim_id: claimId,
              order_id: claimDetail.order_id || "",
              status: claimDetail.status || "opened",
              tipo_reclamacao: sugestao.tipo_reclamacao || "outro",
              resumo: sugestao.resumo || "",
              acao_sugerida: sugestao.acao_sugerida || "outro",
              requires_attention: !!sugestao.requires_attention,
              suggested_answer: sugestao.suggested_answer || "",
              produto: infoItem,
              conta: conta.label,
              receivedAt: Date.now(),
              data: new Date().toISOString(),
              respondida: false,
              mensagens_count: mensagens.length,
            };
            await fetch(`${fbUrl}/reclamacoes_pendentes/${claimId}.json`, {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(registro),
            });
            totalSalvas++;
          }
        } catch(e) {
          erros.push(`${conta.label}: ${e.message}`);
        }
      }

      return res.json({ ok: true, sincronizadas: totalSalvas, erros });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // ── Reclamações: endpoints que NÃO precisam de token ML (usam Firebase diretamente) ──
  if (req.query.action === "buscar-reclamacoes" && req.method === "GET") {
    try {
      const fbUrl = process.env.FIREBASE_URL;
      if (!fbUrl) return res.status(500).json({ ok: false, error: "Firebase não configurado" });
      const r = await fetch(`${fbUrl}/reclamacoes_pendentes.json`);
      const raw = await r.json();
      const lista = raw && typeof raw === "object"
        ? Object.values(raw)
            .filter(c => !c.respondida)
            .sort((a, b) => (b.receivedAt || 0) - (a.receivedAt || 0))
        : [];
      return res.json({ ok: true, lista });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  if (req.query.action === "salvar-treinamento-reclamacao" && req.method === "POST") {
    try {
      let body = req.body || {};
      if (typeof body === "string") { try { body = JSON.parse(body); } catch(e) { body = {}; } }
      const { claim_id, tipo, situacao, resposta, produto } = body;
      if (!tipo || !situacao || !resposta) return res.status(400).json({ ok: false, error: "tipo, situacao e resposta obrigatórios" });
      const fbUrl = process.env.FIREBASE_URL;
      if (!fbUrl) return res.status(500).json({ ok: false, error: "Firebase não configurado" });
      const chave = claim_id || `manual_${Date.now()}`;
      await fetch(`${fbUrl}/reclamacoes_treinamento/${tipo}/${chave}.json`, {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ situacao, resposta, tipo, produto: produto || "", data: new Date().toISOString(), manual: true }),
      });
      return res.json({ ok: true, salvo: { tipo, chave } });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  if (req.query.action === "config-auto-reclamacao") {
    if (req.method === "OPTIONS") return res.status(200).end();
    const fbUrl = process.env.FIREBASE_URL;
    if (!fbUrl) return res.status(500).json({ ok: false, error: "Firebase não configurado" });
    if (req.method === "GET") {
      const r = await fetch(`${fbUrl}/config_auto_reclamacao.json`);
      const cfg = await r.json();
      return res.json({ ok: true, config: cfg || { ativo: false } });
    }
    if (req.method === "POST") {
      const body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {});
      await fetch(`${fbUrl}/config_auto_reclamacao.json`, {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ativo: !!body.ativo }),
      });
      return res.json({ ok: true, config: { ativo: !!body.ativo } });
    }
    return res.status(405).end();
  }

  if (req.query.action === "historico-auto-reclamacao" && req.method === "GET") {
    try {
      const fbUrl = process.env.FIREBASE_URL;
      if (!fbUrl) return res.status(500).json({ ok: false, error: "Firebase não configurado" });
      const r = await fetch(`${fbUrl}/historico_auto_reclamacao.json?orderBy="ts"&limitToLast=100`);
      const raw = await r.json();
      const lista = raw && typeof raw === "object" ? Object.values(raw).sort((a, b) => (b.ts || 0) - (a.ts || 0)) : [];
      return res.json({ ok: true, lista });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  if (req.query.action === "responder-reclamacao" && req.method === "POST") {
    try {
      let body = req.body || {};
      if (typeof body === "string") { try { body = JSON.parse(body); } catch(e) { body = {}; } }
      const { claim_id, texto, token: tokenR } = body;
      if (!claim_id || !texto || !tokenR) {
        return res.status(400).json({ ok: false, error: "claim_id, texto e token obrigatórios" });
      }
      const r = await fetch(`https://api.mercadolibre.com/post-purchase/v1/claims/${claim_id}/messages`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tokenR}`, "Content-Type": "application/json" },
        body: JSON.stringify({ message: texto }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok && r.status !== 201) {
        return res.status(r.status).json({ ok: false, error: data?.message || data?.error || "Erro ao enviar mensagem", raw: data });
      }
      const fbUrl = process.env.FIREBASE_URL;
      if (fbUrl) {
        await fetch(`${fbUrl}/reclamacoes_pendentes/${claim_id}.json`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ respondida: true, data_resposta: new Date().toISOString(), resposta_enviada: texto }),
        });
        if (body.salvar_treinamento) {
          const tipo = body.tipo_reclamacao || "geral";
          await fetch(`${fbUrl}/reclamacoes_treinamento/${tipo}/${claim_id}.json`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ situacao: body.resumo || "", resposta: texto, tipo, produto: body.produto || "", data: new Date().toISOString(), manual: true }),
          });
        }
      }
      return res.json({ ok: true });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  if (req.query.action === "auto-responder-reclamacoes") {
    if (req.method === "OPTIONS") return res.status(200).end();
    try {
      const fbUrl = process.env.FIREBASE_URL;
      if (!fbUrl) return res.status(500).json({ ok: false, error: "Firebase não configurado" });
      const cfgR = await fetch(`${fbUrl}/config_auto_reclamacao.json`);
      const cfg = await cfgR.json() || {};
      if (!cfg.ativo) return res.json({ ok: true, msg: "Auto-resposta de reclamações desligada", respondidas: 0 });
      const recR = await fetch(`${fbUrl}/reclamacoes_pendentes.json`);
      const recRaw = await recR.json() || {};
      const pendentes = Object.values(recRaw).filter(c => !c.respondida && !c.requires_attention && c.suggested_answer);
      const [tkMR, tkFR] = await Promise.all([
        fetch(`${fbUrl}/ml_token.json`),
        fetch(`${fbUrl}/ml_token_filial.json`),
      ]);
      const tkM = await tkMR.json().catch(() => null);
      const tkF = await tkFR.json().catch(() => null);
      const tokensMap = { "Matriz RS": tkM?.access_token, "Filial SP": tkF?.access_token };
      let totalRespondidas = 0;
      const log = [];
      for (const rec of pendentes) {
        const tk = tokensMap[rec.conta];
        if (!tk) continue;
        const sugestao = (rec.suggested_answer || "").trim();
        if (!sugestao) continue;
        try {
          const rResp = await fetch(`https://api.mercadolibre.com/post-purchase/v1/claims/${rec.claim_id}/messages`, {
            method: "POST",
            headers: { Authorization: `Bearer ${tk}`, "Content-Type": "application/json" },
            body: JSON.stringify({ message: sugestao }),
          });
          const ok = rResp.ok || rResp.status === 201;
          if (ok) {
            totalRespondidas++;
            const reg = { claim_id: rec.claim_id, order_id: rec.order_id || "", tipo: rec.tipo_reclamacao || "", produto: rec.produto?.titulo || "", resposta: sugestao, conta: rec.conta, data: new Date().toISOString(), ts: Date.now() };
            log.push(reg);
            await fetch(`${fbUrl}/reclamacoes_pendentes/${rec.claim_id}.json`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ respondida: true, data_resposta: reg.data, resposta_enviada: sugestao }) });
            await fetch(`${fbUrl}/historico_auto_reclamacao/${rec.claim_id}.json`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(reg) });
            await fetch(`${fbUrl}/reclamacoes_treinamento/${rec.tipo_reclamacao || "geral"}/${rec.claim_id}.json`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ situacao: rec.resumo || "", resposta: sugestao, tipo: rec.tipo_reclamacao || "geral", produto: rec.produto?.titulo || "", data: reg.data, auto: true }) });
          } else {
            const errData = await rResp.json().catch(() => ({}));
            log.push({ claim_id: rec.claim_id, erro: errData?.message || "Erro", conta: rec.conta, data: new Date().toISOString() });
          }
        } catch (e) {
          log.push({ claim_id: rec.claim_id, erro: e.message, conta: rec.conta, data: new Date().toISOString() });
        }
      }
      return res.json({ ok: true, respondidas: totalRespondidas, log });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  if (!token) return res.status(400).json({ error: "Token ausente" });

  // Modo "testinbound": busca entrada pendente OZKO53026
  if (req.query.action === "testinbound") {
    const safeJson = async (r) => {
      const text = await r.text();
      try { return { status: r.status, data: JSON.parse(text) }; }
      catch(e) { return { status: r.status, data: null, raw: text.slice(0, 400) }; }
    };
    try {
      const tR = await fetch(`${process.env.FIREBASE_URL}/ml_token_filial.json`);
      const tData = await tR.json();
      const tk = tData?.access_token;
      if (!tk) return res.json({ ok: false, msg: "Token filial não encontrado" });

      const meRes = await fetch("https://api.mercadolibre.com/users/me", { headers: { Authorization: `Bearer ${tk}` } });
      const me = await meRes.json();
      const uid = me.id;
      const invId = "OZKO53026";

      // Janela correta: máximo 59 dias, sem data futura
      const dateFrom = new Date(Date.now() - 59*24*60*60*1000).toISOString().slice(0,10);
      const dateTo   = new Date().toISOString().slice(0,10);

      // a) operations sem tipo — janela correta
      const ra = await safeJson(await fetch(
        `https://api.mercadolibre.com/stock/fulfillment/operations/search?seller_id=${uid}&inventory_id=${invId}&date_from=${dateFrom}&date_to=${dateTo}&limit=50`,
        { headers: { Authorization: `Bearer ${tk}` } }
      ));
      const types = [...new Set((ra.data?.results||[]).map(x => x.type))];

      // b) inventories/{id}/stock/fulfillment — campos completos
      const rb = await safeJson(await fetch(
        `https://api.mercadolibre.com/inventories/${invId}/stock/fulfillment`,
        { headers: { Authorization: `Bearer ${tk}` } }
      ));

      // c) inventories/{id}/inbounds — entradas pendentes
      const rc = await safeJson(await fetch(
        `https://api.mercadolibre.com/inventories/${invId}/inbounds?seller_id=${uid}&limit=10`,
        { headers: { Authorization: `Bearer ${tk}` } }
      ));

      // d) seller inbounds pelo seller_id
      const rd = await safeJson(await fetch(
        `https://api.mercadolibre.com/users/${uid}/inbounds?status=pending&limit=10`,
        { headers: { Authorization: `Bearer ${tk}` } }
      ));

      // e) inbound por seller — outro padrão
      const re = await safeJson(await fetch(
        `https://api.mercadolibre.com/inbound/plans?seller_id=${uid}&limit=5`,
        { headers: { Authorization: `Bearer ${tk}` } }
      ));

      return res.json({ ok: true, uid, invId, dateFrom, dateTo,
        operations:        { status: ra.status, error: ra.data?.message, total: ra.data?.paging?.total, types_found: types, sample: (ra.data?.results||[]).slice(0,3) },
        inv_fulfillment:   { status: rb.status, data: rb.data },
        inv_inbounds:      { status: rc.status, data: rc.data },
        user_inbounds:     { status: rd.status, data: rd.data },
        inbound_plans:     { status: re.status, data: re.data },
      });
    } catch(e) { return res.status(500).json({ ok: false, error: e.message }); }
  }

  // Modo "testpacking": diagnóstico de endpoints packing/fulfillment do ML
  if (req.query.action === "testpacking") {
    try {
      const tR = await fetch(`${process.env.FIREBASE_URL}/ml_token_filial.json`);
      const tData = await tR.json();
      const tk = tData?.access_token;
      if (!tk) return res.json({ ok: false, msg: "Token filial não encontrado" });
      const meRes = await fetch("https://api.mercadolibre.com/users/me", { headers: { Authorization: `Bearer ${tk}` } });
      const me = await meRes.json();
      if (!me.id) return res.status(401).json({ error: "Token inválido", detail: me });
      const uid = me.id;
      const endpoints = [
        { label: "packing_requests v1",      url: `https://api.mercadolibre.com/packing_requests?seller_id=${uid}&status=open&limit=5` },
        { label: "packing_requests v2",      url: `https://api.mercadolibre.com/v2/packing_requests?seller_id=${uid}&status=open&limit=5` },
        { label: "fulfillment/inbound",      url: `https://api.mercadolibre.com/fulfillment/inbound/orders?seller_id=${uid}&limit=5` },
        { label: "logistics/shipments",      url: `https://api.mercadolibre.com/logistics/shipments?seller_id=${uid}&type=fulfillment&limit=5` },
        { label: "stock/seller_product",     url: `https://api.mercadolibre.com/fulfillment/stock/seller_product_stock_details?seller_id=${uid}&limit=5` },
      ];
      const results = await Promise.all(endpoints.map(async ({ label, url }) => {
        try {
          const r = await fetch(url, { headers: { Authorization: `Bearer ${tk}` } });
          const data = await r.json();
          return { label, path: url.replace("https://api.mercadolibre.com",""), status: r.status, data };
        } catch(e) { return { label, status: "fetch_error", error: e.message }; }
      }));
      return res.json({ ok: true, userId: uid, nickname: me.nickname, results });
    } catch(e) { return res.status(500).json({ ok: false, error: e.message }); }
  }

  // Modo "testads": testa acesso à API de ADS do ML
  if (req.query.action === "testads") {
    try {
      const tokenRes = await fetch(`${process.env.FIREBASE_URL}/ml_token_filial.json`);
      const token = await tokenRes.json();
      if (!token?.access_token) return res.json({ ok: false, msg: "Token não encontrado" });

      const meRes = await fetch("https://api.mercadolibre.com/users/me", {
        headers: { Authorization: `Bearer ${token.access_token}` }
      });
      const me = await meRes.json();
      const userId = me.id;

      // Testar múltiplos endpoints de ADS
      const endpoints = [
        `https://api.mercadolibre.com/advertising/product_ads/sellers/${userId}/campaigns?limit=3`,
        `https://api.mercadolibre.com/advertising/advertisers?seller_id=${userId}`,
        `https://api.mercadolibre.com/advertising/product_ads/sellers/${userId}/ad_groups?limit=3`,
      ];

      const results = await Promise.all(endpoints.map(async url => {
        const r = await fetch(url, { headers: { Authorization: `Bearer ${token.access_token}` } });
        const data = await r.json();
        return { url: url.replace(`https://api.mercadolibre.com`, ""), status: r.status, data };
      }));

      return res.json({ ok: true, userId, results });
    } catch(e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // Modo "experiencia": busca experiência de compra de todos os itens ativos
  if (req.query.action === "experiencia") {
    try {
      const meRes2 = await fetch("https://api.mercadolibre.com/users/me", { headers: { Authorization: `Bearer ${token}` } });
      const meData2 = await meRes2.json();
      const uid = meData2.id;

      // Buscar todos os itens ativos (até 200)
      let allItems = [];
      for(let offset = 0; offset < 200; offset += 50) {
        const r = await fetch(
          `https://api.mercadolibre.com/users/${uid}/items/search?status=active&limit=50&offset=${offset}`,
          { headers: { Authorization: `Bearer ${token}` } }
        );
        const d = await r.json();
        if(!d.results?.length) break;
        allItems = allItems.concat(d.results);
        if(d.results.length < 50) break;
      }

      // Buscar experiência de compra em paralelo (lotes de 20)
      const results = [];
      for(let i = 0; i < allItems.length; i += 20) {
        const batch = allItems.slice(i, i + 20);
        const batchResults = await Promise.all(batch.map(async itemId => {
          try {
            const r = await fetch(
              `https://api.mercadolibre.com/reputation/items/${itemId}/purchase_experience/integrators?locale=pt_BR`,
              { headers: { Authorization: `Bearer ${token}` } }
            );
            const d = await r.json();
            if(d.reputation) {
              // Problemas reais com causa raiz e solução (metrics_details.problems)
              const problemasDetalhados = (d.metrics_details?.problems || []).map(p => ({
                categoria: p.level_two?.title?.text || "",
                problema: p.level_three?.title?.text || "",
                solucao: p.level_three?.remedy?.text || "",
                quantidade: p.quantity || "",
                cancelamentos: p.cancellations || 0,
                reclamacoes: p.claims || 0,
                principal: p.tag === "PROBLEMA PRINCIPAL",
              }));
              // Recomendações reais (não os botões de ação da UI)
              const recomendacoes = (d.recommendations?.subtitles || []).map(s => s.text).filter(Boolean);
              return {
                itemId,
                title: d.title?.text,
                color: d.reputation.color,
                level: d.reputation.text,
                value: d.reputation.value,
                actions: recomendacoes.length ? recomendacoes : (d.actions?.map(a => a.text) || []),
                subtitles: (d.subtitles || []).map(s => s.text).filter(Boolean),
                problemasDetalhados,
                principalAcao: d.principal_actionable?.text || "",
                freeze: d.freeze?.text || "",
                status: d.status?.id || "active",
                sku: d.up_id,
              };
            }
            return null;
          } catch(e) { return null; }
        }));
        results.push(...batchResults.filter(Boolean));
      }

      // Filtrar só os com problema — qualquer cor que não seja "green" (ok), com valor válido
      const problemasBrutos = results
        .filter(r => r.color && r.color !== "green" && typeof r.value === "number" && r.value >= 0)
        .sort((a,b) => a.value - b.value);

      // Buscar título e SKU real dos itens problemáticos
      const itemIds = problemasBrutos.map(p => p.itemId).join(",");
      let itemDetails = {};
      if(itemIds) {
        const detRes = await fetch(
          `https://api.mercadolibre.com/items?ids=${itemIds}&attributes=id,title,seller_custom_field`,
          { headers: { Authorization: `Bearer ${token}` } }
        );
        const detData = await detRes.json();
        detData.forEach(d => {
          if(d.code === 200) {
            itemDetails[d.body.id] = {
              title: d.body.title,
              sku: d.body.seller_custom_field || d.body.id,
            };
          }
        });
      }

      // Detalhes reais vêm de metrics_details.problems (causa raiz + solução)
      const problemasComDetalhes = problemasBrutos.map(p => ({
        ...p,
        detalhes: (p.problemasDetalhados || []).map(pd => ({
          tipo: pd.categoria,
          descricao: pd.problema + (pd.reclamacoes ? ` (${pd.reclamacoes} reclamação${pd.reclamacoes>1?"ões":""})` : "") + (pd.cancelamentos ? ` (${pd.cancelamentos} cancelamento${pd.cancelamentos>1?"s":""})` : ""),
          comoMelhorar: pd.solucao,
          quantidade: pd.reclamacoes + pd.cancelamentos,
        })),
      }));

      // Montar lista com detalhes e deduplicar por up_id (catálogo + tradicional)
      const vistos = new Set();
      const problemas = [];
      for(const p of problemasComDetalhes) {
        const chave = p.sku;
        if(vistos.has(chave)) continue;
        vistos.add(chave);
        problemas.push({
          ...p,
          title: itemDetails[p.itemId]?.title || p.title,
          sku: itemDetails[p.itemId]?.sku || p.itemId,
          link: `https://www.mercadolivre.com.br/anuncio/${p.itemId}`,
        });
      }

      return res.json({ ok: true, total: allItems.length, problemas, todos: results.length });
    } catch(e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // Modo "testquality": testa endpoints de experiência de compra e performance
  if (req.query.action === "testquality") {
    try {
      const meRes2 = await fetch("https://api.mercadolibre.com/users/me", { headers: { Authorization: `Bearer ${token}` } });
      const meData2 = await meRes2.json();
      const uid = meData2.id;

      const itemsRes = await fetch(
        `https://api.mercadolibre.com/users/${uid}/items/search?limit=1`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      const itemsData = await itemsRes.json();
      const itemId = itemsData?.results?.[0];
      if (!itemId) return res.json({ ok: false, msg: "Nenhum item encontrado" });

      const [expRes, perfRes] = await Promise.all([
        fetch(`https://api.mercadolibre.com/reputation/items/${itemId}/purchase_experience/integrators?locale=pt_BR`, { headers: { Authorization: `Bearer ${token}` } }),
        fetch(`https://api.mercadolibre.com/user-product/${itemId}/performance?locale=pt_BR`, { headers: { Authorization: `Bearer ${token}` } }),
      ]);

      return res.json({
        ok: true, itemId,
        experiencia: { status: expRes.status, data: await expRes.json() },
        performance: { status: perfRes.status, data: await perfRes.json() },
      });
    } catch(e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // Modo "checkPrices": cron diário que detecta mudanças de preço e registra no Firebase
  if (req.query.action === "checkPrices" || req.query.cron === "prices") {
    const FIREBASE_URL = process.env.FIREBASE_URL;
    // O cron das 00h30 também dispara o fechamento das vendas do dia anterior (roda em outra chamada, com o próprio limite de tempo)
    if (req.query.cron === "prices") { fetch(`https://${req.headers.host || "digoo-backend.vercel.app"}/api/ml-vendas?cron=dia-agg`).catch(() => {}); await esperar(1500); }
    try {
      const tokenRes = await fetch(`${FIREBASE_URL}/ml_token_filial.json`);
      const token = await tokenRes.json();
      if (!token?.access_token) return res.json({ ok: false, msg: "Token Filial não encontrado" });

      // Buscar preços atuais via prices=1
      const pricesRes = await fetch(
        `https://api.mercadolibre.com/users/me`,
        { headers: { Authorization: `Bearer ${token.access_token}` } }
      );
      const me = await pricesRes.json();
      if (!me.id) return res.json({ ok: false, msg: "Token inválido" });

      // Buscar anúncios ativos e preços
      let itemIds = [];
      for (let page = 0; page < 3; page++) {
        const r = await fetch(
          `https://api.mercadolibre.com/users/${me.id}/items/search?status=active&limit=100&offset=${page*100}`,
          { headers: { Authorization: `Bearer ${token.access_token}` } }
        );
        const d = await r.json();
        itemIds.push(...(d.results || []));
        if ((d.results || []).length < 100) break;
      }

      const prices = [];
      for (let i = 0; i < itemIds.length; i += 20) {
        const chunk = itemIds.slice(i, i + 20);
        const r = await fetch(
          `https://api.mercadolibre.com/items?ids=${chunk.join(",")}&attributes=id,price,seller_sku,status`,
          { headers: { Authorization: `Bearer ${token.access_token}` } }
        );
        const items = await r.json();
        for (const { body } of items) {
          if (body?.seller_sku) prices.push({ sku: body.seller_sku, price: body.price });
        }
      }

      // Buscar last_known_prices do Firebase
      const knownRes = await fetch(`${FIREBASE_URL}/last_known_prices.json`);
      const known = (await knownRes.json()) || {};

      const detected = [];
      const updates = {};

      for (const item of prices) {
        const sku = item.sku;
        const precoAtual = Number(item.price);
        const precoConhecido = known[sku];
        if (precoConhecido === undefined || precoConhecido === null) {
          updates[`last_known_prices/${sku}`] = precoAtual;
        } else if (Math.abs(Number(precoConhecido) - precoAtual) > 0.009) {
          updates[`price_changes/${sku}`] = {
            changedAt: Date.now(),
            changedBy: "cron-automático",
            priceBefore: Number(precoConhecido),
            priceAfter: precoAtual,
            vendas30AtChange: 0,
          };
          updates[`last_known_prices/${sku}`] = precoAtual;
          detected.push({ sku, before: precoConhecido, after: precoAtual });
        }
      }

      if (Object.keys(updates).length > 0) {
        await fetch(`${FIREBASE_URL}/.json`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(updates),
        });
      }

      return res.json({ ok: true, skusVerificados: prices.length, mudancasDetectadas: detected.length, mudancas: detected });
    } catch (e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  // Modo "prices": lista preço atual de todos os anúncios ativos (sku, id, price).
  // Fica no mesmo arquivo/rota do ml-vendas pra não gastar mais uma Serverless
  // Function (limite de 12 no plano Hobby da Vercel). Usado pro acompanhamento
  // automático de mudança de preço, sem precisar marcar nada manualmente.
  if (req.query.prices) {
    try {
      const headers = { Authorization: `Bearer ${token}` };
      const meRes = await fetch("https://api.mercadolibre.com/users/me", { headers });
      const me = await meRes.json();
      if (!me.id) return res.status(401).json({ error: "Token inválido" });

      let itemIds = [];
      let offset = 0;
      for (let page = 0; page < 3; page++) {
        const r = await fetch(
          `https://api.mercadolibre.com/users/${me.id}/items/search?status=active&limit=100&offset=${offset}`,
          { headers }
        );
        const d = await r.json();
        const results = d.results || [];
        itemIds.push(...results);
        if (results.length < 100) break;
        offset += 100;
      }

      const prices = [];
      for (let i = 0; i < itemIds.length; i += 20) {
        const chunk = itemIds.slice(i, i + 20);
        const detailRes = await fetch(
          `https://api.mercadolibre.com/items?ids=${chunk.join(",")}&attributes=id,price,seller_sku,status`,
          { headers }
        );
        const detailData = await detailRes.json();
        (detailData || [])
          .filter(r => r.code === 200)
          .forEach(r => {
            const body = r.body;
            if (body.seller_sku) prices.push({ sku: body.seller_sku, id: body.id, price: body.price });
          });
      }

      return res.json({ ok: true, prices, updated_at: new Date().toISOString() });
    } catch (e) {
      console.error("ml-vendas prices error:", e.message);
      return res.status(500).json({ error: e.message });
    }
  }

  function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

  // Modo "custos": busca custo unitário por SKU nos dados fiscais dos anúncios
  // Usado pelo cálculo de CMP — busca token da Filial automaticamente
  if (req.query.custos) {
    try {
      const headers = { Authorization: `Bearer ${token}` };
      const meRes = await fetch("https://api.mercadolibre.com/users/me", { headers });
      const me = await meRes.json();
      if (!me.id) return res.status(401).json({ error: "Token inválido" });

      const skusFiltro = (req.query.skus || "").split(",").map(s => s.trim().toLowerCase()).filter(Boolean);

      // Lista anúncios ativos + pausados
      let itemIds = [];
      for (const status of ["active", "paused"]) {
        let offset = 0;
        for (let page = 0; page < 5; page++) {
          const r = await fetch(`https://api.mercadolibre.com/users/${me.id}/items/search?status=${status}&limit=100&offset=${offset}`, { headers });
          const d = await r.json();
          const results = d.results || [];
          itemIds.push(...results);
          if (results.length < 100) break;
          offset += 100;
        }
      }
      itemIds = [...new Set(itemIds)];

      // Busca detalhe de cada item (inclui cost nos fiscal_data)
      const custoPorSku = {};
      for (let i = 0; i < Math.min(itemIds.length, 200); i += 10) {
        const lote = itemIds.slice(i, i + 10);
        const resultados = await Promise.all(lote.map(async id => {
          try {
            const r = await fetch(`https://api.mercadolibre.com/items/${id}`, { headers });
            return await r.json();
          } catch(e) { return null; }
        }));
        for (const d of resultados) {
          if (!d?.id) continue;
          const sku = d.seller_sku || (d.attributes||[]).find(a=>a.id==="SELLER_SKU")?.value_name;
          if (!sku) continue;
          const skuKey = String(sku).trim().toLowerCase();
          // Só processa SKUs que estamos buscando (se filtro informado)
          if (skusFiltro.length > 0 && !skusFiltro.includes(skuKey)) continue;
          // Custo vem em sale_terms como "COST_PRICE" ou em cost diretamente
          const costTerm = (d.sale_terms||[]).find(t => t.id === "COST_PRICE");
          const cost = costTerm?.value_struct?.amount ?? costTerm?.value_name ?? d.cost ?? null;
          if (!custoPorSku[skuKey] && cost != null) {
            custoPorSku[skuKey] = { sku, cost: parseFloat(cost) || 0, item_id: d.id };
          }
          // Debug: mostra campos disponíveis nos primeiros 3 itens com SKU filtrado
          if (req.query.debug && skusFiltro.includes(skuKey)) {
            custoPorSku[`_debug_${skuKey}`] = {
              sale_terms: d.sale_terms,
              cost: d.cost,
              costTerm,
            };
          }
        }
      }

      return res.json({ ok: true, custos: custoPorSku });
    } catch(e) {
      return res.status(500).json({ error: e.message });
    }
  }

  // Modo "estoque": puxa o saldo do Full automaticamente, sem precisar da
  // planilha manual. Fica no mesmo arquivo/rota do ml-vendas pra não gastar
  // mais uma Serverless Function (limite de 12 no plano Hobby da Vercel).
  if (req.query.estoque) {
    try {
      const headers = { Authorization: `Bearer ${token}` };
      const meRes = await fetch("https://api.mercadolibre.com/users/me", { headers });
      const me = await meRes.json();
      if (!me.id) return res.status(401).json({ error: "Token inválido" });

      // 1) Lista de anúncios ativos E pausados (um anúncio pausado ainda pode
      // ter estoque parado no Full, e não pode ficar de fora da conta)
      let itemIds = [];
      for (const status of ["active", "paused"]) {
        let offset = 0;
        for (let page = 0; page < 5; page++) {
          const r = await fetch(
            `https://api.mercadolibre.com/users/${me.id}/items/search?status=${status}&limit=100&offset=${offset}`,
            { headers }
          );
          const d = await r.json();
          const results = d.results || [];
          itemIds.push(...results);
          if (results.length < 100) break;
          offset += 100;
        }
      }
      itemIds = [...new Set(itemIds)]; // remove duplicatas se algum item aparecer nas duas buscas

      // 2) Detalhe COMPLETO item por item — o "inventory_id" não vem no
      // formato resumido em lote (attributes=...), só no detalhe completo
      // de cada anúncio individualmente.
      function extrairSku(item) {
        if (item.seller_sku) return item.seller_sku;
        const attr = (item.attributes || []).find(a => a.id === "SELLER_SKU");
        return attr ? attr.value_name : null;
      }
      const capBuscaDetalhe = Math.min(itemIds.length, 200);
      const idsParaBuscar = itemIds.slice(0, capBuscaDetalhe);
      let itensDetalhe = [];
      const debugItensAmostra = [];
      for (let i = 0; i < idsParaBuscar.length; i += 10) {
        const lote = idsParaBuscar.slice(i, i + 10);
        const resultados = await Promise.all(lote.map(async id => {
          try {
            const r = await fetch(`https://api.mercadolibre.com/items/${id}`, { headers });
            const d = await r.json();
            return d && d.id ? d : null;
          } catch (e) { return null; }
        }));
        resultados.forEach(d => {
          if (!d) return;
          const sku = extrairSku(d);
          if (req.query.debug && debugItensAmostra.length < 3) {
            debugItensAmostra.push({ id: d.id, sku, tem_inventory_id: !!d.inventory_id, inventory_id: d.inventory_id || null, logistic_type: d.shipping?.logistic_type || null });
          }
          if (sku) itensDetalhe.push({ id: d.id, seller_sku: sku, title: d.title, inventory_id: d.inventory_id || null });
        });
        if (i + 10 < idsParaBuscar.length) await sleep(300);
      }

      const itensFull = itensDetalhe.filter(it => it.inventory_id);
      const capItens = Math.min(parseInt(req.query.limite || "150"), 200);
      const itensLimitados = itensFull.slice(0, capItens);

      // 3) Saldo do Full por item, em lotes de 5 em paralelo
      const debug = [];
      const rowsPorSku = {}; // agrega por SKU — um mesmo SKU pode ter mais de um anúncio
      const inventoryJaContado = new Set(); // evita contar 2x anúncios sincronizados/catálogo que dividem o MESMO inventory_id
      for (let i = 0; i < itensLimitados.length; i += 5) {
        const lote = itensLimitados.slice(i, i + 5);
        await Promise.all(lote.map(async it => {
          try {
            const r = await fetch(`https://api.mercadolibre.com/inventories/${it.inventory_id}/stock/fulfillment`, { headers });
            const d = await r.json();
            // Nome exato do campo de saldo ainda não confirmado contra a API real —
            // tenta as variações mais prováveis e guarda a resposta crua no debug
            const aptas = d.available_quantity ?? d.total ?? d.quantity ?? 0;
            const chave = String(it.seller_sku).trim();
            const transf = (d.not_available_detail || []).filter(x => x.status === "transfer").reduce((s, x) => s + (x.quantity || 0), 0);

            if (req.query.debug) debug.push({ sku: it.seller_sku, item_id: it.id, inventory_id: it.inventory_id, jaContado: inventoryJaContado.has(it.inventory_id), transf, respostaCrua: d });

            if (!rowsPorSku[chave]) rowsPorSku[chave] = { sku: chave, produto: it.title || "", aptas: 0, transf: 0, pendente: 0, vendas30: 0 };

            // Dois anúncios (catálogo/sincronizados) que compartilham o MESMO inventory_id
            // são o mesmo estoque físico — conta só uma vez, não importa quantos anúncios apontem pra ele.
            if (inventoryJaContado.has(it.inventory_id)) return;
            inventoryJaContado.add(it.inventory_id);
            rowsPorSku[chave].aptas += aptas;
            rowsPorSku[chave].transf += transf;
          } catch (e) {
            if (req.query.debug) debug.push({ sku: it.seller_sku, erro: e.message });
          }
        }));
        if (i + 5 < itensLimitados.length) await sleep(300);
      }

      const rows = Object.values(rowsPorSku);

      return res.json({
        ok: true,
        rows,
        totalAnunciosAtivos: itemIds.length,
        totalNoFull: itensFull.length,
        totalProcessadosAgora: itensLimitados.length,
        ...(req.query.debug ? { debug, debugItensAmostra, todosOsSkusEncontrados: rows.map(r => r.sku) } : {}),
        updated_at: new Date().toISOString(),
      });
    } catch (e) {
      console.error("ml-vendas estoque error:", e.message);
      return res.status(500).json({ error: e.message });
    }
  }

  const skuFiltro = req.query.sku ? String(req.query.sku).trim().toLowerCase() : null;

  try {
    const headers = { Authorization: `Bearer ${token}` };

    const meRes = await fetch("https://api.mercadolibre.com/users/me", { headers });
    const me = await meRes.json();
    if (!me.id) return res.status(401).json({ error: "Token inválido" });
    const userId = me.id;

    // Suporta dois modos:
    // 1) ?days=N (padrão, usado pela aba Vendas) -> últimos N dias até agora
    // 2) ?from=ISO&to=ISO (usado pelo acompanhamento de mudança de preço) -> período exato
    let dateFromStr, dateToStr, days;
    if (req.query.from) {
      const fromD = new Date(req.query.from);
      const toD = req.query.to ? new Date(req.query.to) : new Date();
      // já veio com o fuso de Brasília: usa como está (antes convertia para UTC e deslocava 3h)
      const comFuso = v => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?-03:00$/.test(String(v || ""));
      dateFromStr = comFuso(req.query.from) ? String(req.query.from).replace(/(:\d{2})(-03:00)$/, "$1.000$2").replace(/\.\d+\.000/, ".000") : fromD.toISOString().split(".")[0] + ".000-03:00";
      dateToStr = req.query.to && comFuso(req.query.to) ? String(req.query.to).replace(/(:\d{2})(-03:00)$/, "$1.000$2").replace(/\.\d+\.000/, ".000") : toD.toISOString().split(".")[0] + ".000-03:00";
      days = Math.max(1, Math.ceil((toD - fromD) / 86400000));
    } else if (req.query.today === "1") {
      // Só o dia atual em BRT (UTC-3) — 00:00 até agora
      days = 1;
      const agora = new Date();
      // Converter para BRT subtraindo 3h
      const agoraBRT = new Date(agora.getTime() - 3 * 60 * 60 * 1000);
      const dataBRT = agoraBRT.toISOString().split("T")[0];
      const horaBRT = agoraBRT.toISOString().split("T")[1].slice(0,8);
      dateFromStr = `${dataBRT}T00:00:00.000-03:00`;
      dateToStr = `${dataBRT}T${horaBRT}.000-03:00`;
    } else {
      days = parseInt(req.query.days || "7");
      const dateTo = new Date();
      const dateFrom = new Date();
      dateFrom.setDate(dateFrom.getDate() - days);
      dateFromStr = dateFrom.toISOString().split("T")[0] + "T00:00:00.000-03:00";
      dateToStr = dateTo.toISOString().split("T")[0] + "T23:59:59.000-03:00";
    }

    // Busca TODOS os pedidos do período, dia a dia (antes parava em 2.000 pedidos e os dias mais antigos
    // ficavam faltando). Dias fechados (até anteontem) ficam guardados em /ml_dia_agg/{user}/{data}.
    const inicioReq = Date.now();
    const brt = ms => new Date(ms - 3 * 3600e3).toISOString().slice(0, 10);
    const hojeBRT = brt(Date.now());
    const fromMs = new Date(dateFromStr).getTime(), toMs = new Date(dateToStr).getTime();
    const diaInteiro = !req.query.from || (/T00:00:00/.test(dateFromStr) && /T23:59:59/.test(dateToStr));
    const pedirPagina = async (de, ate, offset) => {
      for (let t = 0; t < 4; t++) {
        try {
          const r = await fetch(`https://api.mercadolibre.com/orders/search?seller=${userId}&order.date_created.from=${encodeURIComponent(de)}&order.date_created.to=${encodeURIComponent(ate)}&limit=50&offset=${offset}&sort=date_asc`, { headers });
          if (r.status === 429 || r.status >= 500) { await esperar(600 * (t + 1)); continue; }
          return await r.json();
        } catch (e) { await esperar(400); }
      }
      return null;
    };
    // todos os pedidos de uma janela (máx. 10.000 por janela — um dia nunca chega perto)
    const pedidosDaJanela = async (de, ate) => {
      const p0 = await pedirPagina(de, ate, 0);
      if (!p0) return null;
      const total = Math.min(p0.paging?.total || 0, 10000);
      const offs = []; for (let o = 50; o < total; o += 50) offs.push(o);
      const out = [...(p0.results || [])]; let falhou = false;
      await emParalelo(offs, 5, async o => { const d = await pedirPagina(de, ate, o); if (!d) falhou = true; else out.push(...(d.results || [])); });
      return falhou ? null : out;
    };
    const agregar = pedidos => {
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
    };

    const productMap = {};
    const dailyMap = {};
    let totalRevenue = 0, totalUnits = 0, totalPedidos = 0, totalOrders = 0, parcial = false;
    let skuQty = 0, skuRevenue = 0, skuTitle = null;
    const skuVendasDetalhe = [];
    const somarAgg = (data, a) => {
      dailyMap[data] = (dailyMap[data] || 0) + a.revenue;
      totalRevenue += a.revenue; totalUnits += a.units; totalPedidos += a.orders;
      for (const [k, pr] of Object.entries(a.products || {})) {
        const m = productMap[k] = productMap[k] || { ...pr, qty: 0, revenue: 0 };
        m.qty += pr.qty; m.revenue += pr.revenue;
      }
    };
    const somarSku = pedidos => {
      for (const order of pedidos) {
        if (order.status === "cancelled") continue;
        for (const item of order.order_items || []) {
          const itemSku = String(item.item?.seller_sku || "").trim().toLowerCase();
          const itemId = String(item.item?.id || "").trim().toLowerCase();
          if (itemSku !== skuFiltro && itemId !== skuFiltro) continue;
          const qty = item.quantity || 0;
          skuQty += qty; skuRevenue += (item.unit_price || 0) * qty; skuTitle = item.item?.title || skuTitle;
          skuVendasDetalhe.push({ date: order.date_created, qty, unitPrice: item.unit_price || 0, total: (item.unit_price || 0) * qty, orderId: order.id });
        }
      }
    };

    if (diaInteiro) {
      const dias = [];
      for (let d = brt(fromMs + 3 * 3600e3); d <= brt(toMs) && dias.length < 400; ) {
        dias.push(d); const x = new Date(d + "T12:00:00Z"); x.setUTCDate(x.getUTCDate() + 1); d = x.toISOString().slice(0, 10);
      }
      const fechado = d => d < hojeBRT;            // dia que já acabou não muda mais (fora cancelamentos raros)
      const cacheRef = getDb().ref(`/ml_dia_agg/${userId}`);
      const cache = {};
      if (!skuFiltro) await Promise.all(dias.filter(fechado).map(async d => { const v = (await cacheRef.child(d).once("value")).val(); if (v) cache[d] = v; }));
      await emParalelo(dias, 3, async d => {
        if (!skuFiltro && cache[d]) { somarAgg(d, cache[d]); return; }
        if (Date.now() - inicioReq > 48e3) { parcial = true; return; }
        const de = d === dias[0] && !diaInteiro ? dateFromStr : `${d}T00:00:00.000-03:00`;
        const ate = d === hojeBRT ? dateToStr : `${d}T23:59:59.000-03:00`;
        const peds = await pedidosDaJanela(de, ate);
        if (!peds) { parcial = true; return; }
        const a = agregar(peds);
        somarAgg(d, a);
        if (skuFiltro) somarSku(peds);
        else if (fechado(d)) salvarDia(getDb(), userId, d, a).catch(() => {});
      });
      totalOrders = totalPedidos;
    } else {
      // período com horário exato (acompanhamento de preço): janela única, todas as páginas
      const peds = await pedidosDaJanela(dateFromStr, dateToStr) || [];
      const a = agregar(peds);
      for (const order of peds) if (order.status !== "cancelled") { const dt = order.date_created?.slice(0, 10); if (dt) dailyMap[dt] = (dailyMap[dt] || 0) + (order.total_amount || 0); }
      totalRevenue = a.revenue; totalUnits = a.units; totalPedidos = a.orders; totalOrders = peds.length;
      for (const [k, pr] of Object.entries(a.products)) productMap[k] = pr;
      if (skuFiltro) somarSku(peds);
    }

    const products = Object.values(productMap).sort((a, b) => b.qty - a.qty);
    const topSellers = products.slice(0, 10);
    const lowSellers = products.filter(p => p.qty <= 2).slice(0, 10);

    // Anúncios parados
    let stoppedItems = [];
    try {
      const itemsRes = await fetch(
        `https://api.mercadolibre.com/users/${userId}/items/search?status=active&limit=20&sort=sold_quantity_asc`,
        { headers }
      );
      const itemsData = await itemsRes.json();
      const itemIds = (itemsData.results || []).slice(0, 20);
      if (itemIds.length > 0) {
        const detailRes = await fetch(
          `https://api.mercadolibre.com/items?ids=${itemIds.join(",")}&attributes=id,title,price,sold_quantity,available_quantity,seller_sku`,
          { headers }
        );
        const detailData = await detailRes.json();
        stoppedItems = detailData
          .filter(r => r.code === 200)
          .map(r => r.body)
          .filter(item => !(productMap[item.id]?.qty > 0))
          .slice(0, 10);
      }
    } catch {}

    // Evolução diária (só quando o período for baseado em "days", pra não gerar listas gigantes com from/to longos)
    const dailyEvolution = [];
    if (!req.query.from) {
      for (let i = days - 1; i >= 0; i--) {
        const d = new Date(Date.now() - 3 * 3600e3 - i * 864e5);   // data em BRT (antes usava UTC)
        const dateStr = d.toISOString().slice(0, 10);
        dailyEvolution.push({
          date: dateStr,
          label: d.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" }),
          revenue: Math.round((dailyMap[dateStr] || 0) * 100) / 100,
        });
      }
    }

    return res.json({
      ok: true,
      period: { days, from: dateFromStr, to: dateToStr },
      summary: {
        totalRevenue: Math.round(totalRevenue * 100) / 100,
        totalOrders: totalPedidos,
        totalOrdersML: totalOrders,
        totalUnits,
        avgTicket: totalPedidos > 0 ? Math.round((totalRevenue / totalPedidos) * 100) / 100 : 0,
        note: parcial ? "Parte dos dias ainda está carregando — atualize em instantes" : null,
        parcial,
      },
      skuMatch: skuFiltro ? { sku: skuFiltro, title: skuTitle, qty: skuQty, revenue: Math.round(skuRevenue * 100) / 100 } : null,
      skuVendasDetalhe: skuFiltro ? skuVendasDetalhe.sort((a, b) => new Date(b.date) - new Date(a.date)).slice(0, 100) : undefined,
      skusVendidosNoPeriodo: skuFiltro ? [...new Set(products.map(p => p.sku).filter(s => s && s !== "—"))].slice(0, 60) : undefined,
      allProducts: products.slice(0, 300).map(p => ({ sku: p.sku, qty: p.qty })), // usado pra montar o vendas30 do estoque automático
      dailyEvolution,
      topSellers,
      lowSellers,
      stoppedItems,
      updated_at: new Date().toISOString(),
    });
  // ── Lista de Compras ──────────────────────────────────────────────────────
  if (req.query.action === "lista-compras") {
    try {
      const dias = parseInt(req.query.dias || "90");
      const transitoDias = parseInt(req.query.transito || "70");
      const segurancaDias = parseInt(req.query.seguranca || "30");
      const tokenML = req.query.token || "";

      const meRes = await fetch("https://api.mercadolibre.com/users/me", { headers: { Authorization: `Bearer ${tokenML}` } });
      const me = await meRes.json();
      if (!me.id) return res.status(401).json({ ok: false, erro: "Token ML inválido" });

      const blingSnap = await fetch(`${process.env.FIREBASE_URL}/bling_token.json`);
      const blingToken = await blingSnap.json();
      const blingH = { Authorization: `Bearer ${blingToken?.access_token}`, Accept: "application/json",
};

      // Busca vendas ML paginado
      const dataDe = new Date(Date.now() - dias * 86400000).toISOString();
      let pedidos = [];
      for (let offset = 0; offset < 1000; offset += 50) {
        const r = await fetch(
          `https://api.mercadolibre.com/orders/search?seller=${me.id}&order.status=paid&order.date_created.from=${encodeURIComponent(dataDe)}&sort=date_desc&limit=50&offset=${offset}`,
          { headers: { Authorization: `Bearer ${tokenML}` } }
        );
        const d = await r.json();
        const pg = d.results || [];
        pedidos.push(...pg);
        if (pg.length < 50) break;
      }

      // Agrega vendas por SKU
      const vendasBruto = {};
      for (const pedido of pedidos) {
        for (const item of (pedido.order_items || [])) {
          const sku = item.item?.seller_sku || "";
          if (!sku) continue;
          vendasBruto[sku] = (vendasBruto[sku] || 0) + (item.quantity || 1);
        }
      }

      // Desmembra kits via Bling
      const vendasUnit = {};
      const cache = {};
      const getComps = async (sku) => {
        if (cache[sku] !== undefined) return cache[sku];
        try {
          const r1 = await fetch(`https://www.bling.com.br/Api/v3/produtos?codigo=${encodeURIComponent(sku)}&limite=1`, { headers: blingH });
          const d1 = await r1.json();
          const prod = d1.data?.[0];
          if (!prod) { cache[sku] = null; return null; }
          const r2 = await fetch(`https://www.bling.com.br/Api/v3/produtos/${prod.id}`, { headers: blingH });
          const d2 = await r2.json();
          const comps = d2.data?.estrutura?.componentes || [];
          cache[sku] = comps.length > 0 ? comps : null;
          return cache[sku];
        } catch(e) { cache[sku] = null; return null; }
      };

      const skus = Object.keys(vendasBruto);
      for (let i = 0; i < skus.length; i += 5) {
        await Promise.all(skus.slice(i, i+5).map(async (sku) => {
          const comps = await getComps(sku);
          if (comps) {
            for (const comp of comps) {
              const cSku = comp.produto?.codigo || comp.codigo || "";
              const cQtd = Number(comp.quantidade || 1);
              if (!cSku) continue;
              vendasUnit[cSku] = (vendasUnit[cSku] || 0) + (vendasBruto[sku] * cQtd);
            }
          } else {
            vendasUnit[sku] = (vendasUnit[sku] || 0) + vendasBruto[sku];
          }
        }));
      }

      // Busca estoque Bling
      const estoqueMap = {};
      const skusUnit = Object.keys(vendasUnit);
      for (let i = 0; i < skusUnit.length; i += 5) {
        await Promise.all(skusUnit.slice(i, i+5).map(async (sku) => {
          try {
            const r = await fetch(`https://www.bling.com.br/Api/v3/produtos?codigo=${encodeURIComponent(sku)}&limite=1`, { headers: blingH });
            const d = await r.json();
            estoqueMap[sku] = Number(d.data?.[0]?.estoque?.saldoVirtualTotal || 0);
          } catch(e) { estoqueMap[sku] = 0; }
        }));
      }

      // Calcula sugestão
      const resultado = skusUnit.map(sku => {
        const totalVendido = vendasUnit[sku];
        const mediaDiaria = totalVendido / dias;
        const cobertura = Math.ceil(mediaDiaria * (transitoDias + segurancaDias));
        const estoque = estoqueMap[sku] || 0;
        const sugestao = Math.max(0, cobertura - estoque);
        return { sku, totalVendido: Math.round(totalVendido), mediaMensal: Math.round(mediaDiaria * 30), estoque, coberturaNecessaria: cobertura, sugestao };
      }).filter(r => r.totalVendido > 0).sort((a, b) => b.sugestao - a.sugestao);

      return res.json({ ok: true, resultado, diasBase: dias, totalPedidos: pedidos.length });
    } catch(e) {
      return res.status(500).json({ ok: false, erro: e.message });
    }
  }

  // ── Saídas NF Filial — desmembra vendas do período para ajuste de estoque ──
  if (req.query.action === "saidas-nf-filial") {
    try {
      const tokenML = req.query.token || "";
      const dataInicio = req.query.de || "2026-10-23"; // data da NF 021011
      const dataFim = req.query.ate || new Date().toISOString().slice(0, 10);

      const meRes = await fetch("https://api.mercadolibre.com/users/me", { headers: { Authorization: `Bearer ${tokenML}` } });
      const me = await meRes.json();
      if (!me.id) return res.status(401).json({ ok: false, erro: "Token ML inválido" });

      const blingSnap = await fetch(`${process.env.FIREBASE_URL}/bling_token.json`);
      const blingToken = await blingSnap.json();
      const blingH = { Authorization: `Bearer ${blingToken?.access_token}`, Accept: "application/json" };

      // Busca todos os pedidos pagos a partir da data de início
      // Usa só date_from (igual lista-compras que funciona) — ML rejeita date_to com timezone
      const dateFrom = encodeURIComponent(new Date(`${dataInicio}T00:00:00-03:00`).toISOString());
      let pedidos = [];
      for (let offset = 0; offset < 5000; offset += 50) {
        const r = await fetch(
          `https://api.mercadolibre.com/orders/search?seller=${me.id}&order.status=paid&order.date_created.from=${dateFrom}&sort=date_desc&limit=50&offset=${offset}`,
          { headers: { Authorization: `Bearer ${tokenML}` } }
        );
        const d = await r.json();
        const pg = d.results || [];
        pedidos.push(...pg);
        if (pg.length < 50) break;
      }

      // Agrega vendas por SKU (kits ainda não desmembrados)
      const vendasBruto = {};
      for (const pedido of pedidos) {
        for (const item of (pedido.order_items || [])) {
          const sku = item.item?.seller_sku || "";
          if (!sku) continue;
          vendasBruto[sku] = (vendasBruto[sku] || 0) + (item.quantity || 1);
        }
      }

      // Desmembra kits via Bling estrutura
      const vendasUnit = {};
      const cache = {};
      const getComps = async (sku) => {
        if (cache[sku] !== undefined) return cache[sku];
        try {
          const r1 = await fetch(`https://www.bling.com.br/Api/v3/produtos?codigo=${encodeURIComponent(sku)}&limite=1`, { headers: blingH });
          const d1 = await r1.json();
          const prod = d1.data?.[0];
          if (!prod) { cache[sku] = null; return null; }
          await new Promise(r => setTimeout(r, 200));
          const r2 = await fetch(`https://www.bling.com.br/Api/v3/produtos/${prod.id}`, { headers: blingH });
          const d2 = await r2.json();
          const comps = d2.data?.estrutura?.componentes || [];
          cache[sku] = comps.length > 0 ? comps : null;
          return cache[sku];
        } catch(e) { cache[sku] = null; return null; }
      };

      const skus = Object.keys(vendasBruto);
      for (let i = 0; i < skus.length; i += 3) {
        await Promise.all(skus.slice(i, i + 3).map(async (sku) => {
          const comps = await getComps(sku);
          if (comps) {
            for (const comp of comps) {
              const cSku = comp.produto?.codigo || comp.codigo || "";
              const cQtd = Number(comp.quantidade || 1);
              if (!cSku) continue;
              vendasUnit[cSku] = (vendasUnit[cSku] || 0) + (vendasBruto[sku] * cQtd);
            }
          } else {
            vendasUnit[sku] = (vendasUnit[sku] || 0) + vendasBruto[sku];
          }
        }));
        await new Promise(r => setTimeout(r, 150));
      }

      const resultado = Object.entries(vendasUnit)
        .map(([sku, qtd]) => ({ sku, saida: Math.round(qtd) }))
        .sort((a, b) => b.saida - a.saida);

      return res.json({
        ok: true,
        resultado,
        totalPedidos: pedidos.length,
        totalSkusKit: skus.length,
        periodo: { de: dataInicio, ate: dataFim },
      });
    } catch(e) {
      return res.status(500).json({ ok: false, erro: e.message });
    }
  }

  // ── Teste de sugestão com pergunta manual ──────────────────────────────
  if (req.query.action === 'testar-sugestao' && req.method === 'POST') {
    try {
      const { pergunta, token: tokenP, token_outro: tokenOutro } = { ...req.query, ...req.body };
      if (!pergunta || !tokenP) return res.status(400).json({ erro: 'pergunta e token obrigatorios' });

      async function buscarCatalogoTeste(token) {
        // Buscar ID do usuário primeiro
        const meRes = await fetch('https://api.mercadolibre.com/users/me', { headers: { Authorization: `Bearer ${token}` } });
        const me = await meRes.json();
        if (!me.id) return [];
        const ids = [];
        for (let offset = 0; offset < 200; offset += 50) {
          const r = await fetch(`https://api.mercadolibre.com/users/${me.id}/items/search?status=active&limit=50&offset=${offset}`, { headers: { Authorization: `Bearer ${token}` } });
          const d = await r.json();
          const batch = d.results || [];
          ids.push(...batch);
          if (batch.length < 50) break;
        }
        const itens = [];
        for (let i = 0; i < ids.length; i += 20) {
          const lote = ids.slice(i, i + 20);
          const r = await fetch(`https://api.mercadolibre.com/items?ids=${lote.join(',')}&attributes=id,title,permalink,seller_sku`, { headers: { Authorization: `Bearer ${token}` } });
          const arr = await r.json();
          arr.forEach(entry => { if (entry.code === 200 && entry.body) itens.push({ id: entry.body.id, titulo: entry.body.title, sku: entry.body.seller_sku || '', link: entry.body.permalink }); });
        }
        return itens;
      }

      const promessas = [buscarCatalogoTeste(tokenP)];
      if (tokenOutro) promessas.push(buscarCatalogoTeste(tokenOutro));
      const seen = new Set();
      const catalogo = [];
      (await Promise.all(promessas)).flat().forEach(item => { if (!seen.has(item.id)) { seen.add(item.id); catalogo.push(item); } });

      const claudeRes = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', "x-ops-funcao": "perguntas-teste" },
        body: JSON.stringify({
          model: 'claude-sonnet-4-6', max_tokens: 500,
          system: 'Você é assistente de atendimento da Digoo Brasil. Recebe uma pergunta e o catálogo ativo. Identifique o produto mais adequado e responda com link se encontrar. Retorne APENAS JSON: {"suggested_answer": "resposta", "produto_identificado": {"titulo": "...", "sku": "...", "link": "..."} ou null}',
          messages: [{ role: 'user', content: JSON.stringify({ pergunta, catalogo_anuncios_ativos: catalogo }) }]
        })
      });
      const cd = await claudeRes.json();
      const raw = ((cd.content || []).find(b => b.type === 'text')?.text || '{}').trim().replace(/^```json\s*|\s*```$/g, '');
      const result = JSON.parse(raw);
      return res.json({ ok: true, pergunta, total_anuncios: catalogo.length, suggested_answer: result.suggested_answer || '', produto_identificado: result.produto_identificado || null });
    } catch (e) {
      return res.status(500).json({ erro: e.message });
    }
  }

  } catch (e) {
    console.error("ml-vendas error:", e.message);
    return res.status(500).json({ error: e.message });
  }
};

module.exports.config = {
  maxDuration: 60,
};




