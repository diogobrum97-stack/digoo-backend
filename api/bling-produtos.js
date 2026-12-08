import { fetch } from "../lib/fb-fetch.js";
export const config = {
  maxDuration: 60,
};

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Mapa de categorias Bling (IDs fixos — plano de contas Digoo Brasil)
const CATEGORIAS_BLING = [
  { id: 14729399721, label: "COMPRAS → Antecipação de Importação", grupo: "COMPRAS" },
  { id: 14729394142, label: "DESPESAS OPERACIONAIS → Aluguel", grupo: "DESPESAS OPERACIONAIS" },
  { id: 14729402416, label: "DESPESAS OPERACIONAIS → Armazenagem", grupo: "DESPESAS OPERACIONAIS" },
  { id: 14632652910, label: "DESPESAS OPERACIONAIS → Fretes", grupo: "DESPESAS OPERACIONAIS" },
  { id: 14617756256, label: "DESPESAS OPERACIONAIS → Funcionários → Salário", grupo: "DESPESAS OPERACIONAIS" },
  { id: 14729594171, label: "DESPESAS OPERACIONAIS → Infraestrutura", grupo: "DESPESAS OPERACIONAIS" },
  { id: 14729584147, label: "DESPESAS OPERACIONAIS → Insumos", grupo: "DESPESAS OPERACIONAIS" },
  { id: 14729584900, label: "DESPESAS OPERACIONAIS → Prestador de Serviços", grupo: "DESPESAS OPERACIONAIS" },
  { id: 14617763097, label: "DESPESAS OPERACIONAIS → Prestadores de Serviços → Honorários", grupo: "DESPESAS OPERACIONAIS" },
  { id: 14729401229, label: "DESPESAS OPERACIONAIS → Sistemas", grupo: "DESPESAS OPERACIONAIS" },
  { id: 14729391948, label: "REMUNERAÇÃO E PESSOAL → Plano de Saúde", grupo: "REMUNERAÇÃO E PESSOAL" },
  { id: 14729397458, label: "REMUNERAÇÃO E PESSOAL → Retirada de Lucro", grupo: "REMUNERAÇÃO E PESSOAL" },
];

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-bling-token");
  if (req.method === "OPTIONS") return res.status(200).end();

  // ── Diagnóstico do capturador de NFS-e/NF-e (só leitura, só resumo) ──────
  // GET /api/bling-produtos?action=diag-fiscal
  if (req.query.action === "diag-fiscal") {
    try {
      const FB = process.env.FIREBASE_URL;
      const ler = async (path, shallow) => {
        const r = await fetch(`${FB}${path}.json${shallow ? "?shallow=true" : ""}`);
        return r.ok ? r.json() : { __erro: r.status };
      };
      const resumo = {};
      for (const base of ["nfse_tomadas", "nfe_tomadas", "cte_tomadas"]) {
        const anos = Object.keys((await ler(`/${base}`, true)) || {}).filter(k => /^\d{4}$/.test(k)).sort();
        const meses = [];
        for (const ano of anos.slice(-2)) {
          for (const mes of Object.keys((await ler(`/${base}/${ano}`, true)) || {}).sort()) meses.push(`${ano}/${mes}`);
        }
        const out = [];
        for (const m of meses.slice(-4)) {
          const dados = (await ler(`/${base}/${m}`)) || {};
          const notas = Object.values(dados).filter(n => n && typeof n === "object");
          const campoData = n => n.dataEmissao || n.emissao || "";
          const campoCaptura = n => n.capturadoEm || n.capturado_em || n.criadoEm || n.createdAt || n.ts || n.importadoEm || null;
          const ult = notas.slice().sort((a, b) => String(campoData(b)).localeCompare(String(campoData(a))))[0];
          const capt = notas.map(campoCaptura).filter(Boolean).map(v => typeof v === "number" ? v : Date.parse(v)).filter(Boolean);
          out.push({
            mes: m, qtd: notas.length,
            ultimaEmissao: ult ? String(campoData(ult)).slice(0, 19) : null,
            ultimaCaptura: capt.length ? new Date(Math.max(...capt)).toISOString() : null,
            campos: ult ? Object.keys(ult).slice(0, 25) : [],
          });
        }
        const meta = {};
        for (const k of Object.keys((await ler(`/${base}`, true)) || {}).filter(k => !/^\d{4}$/.test(k))) meta[k] = await ler(`/${base}/${k}`);
        resumo[base] = { anos, ultimosMeses: out, outrasChaves: meta };
      }
      return res.json({ ok: true, agora: new Date().toISOString(), resumo });
    } catch (e) {
      return res.status(500).json({ ok: false, erro: e.message });
    }
  }

  // ── Webhook Bling — pedidos de vendas e NF-e ─────────────────────────────
  // O Bling envia POST com header X-Bling-Signature-256: sha256=<hmac>
  // O payload tem: { eventId, date, event, companyId, data: { ... } }
  // Para pedidos de vendas: data.id, data.numero, data.numeroLoja (= order_id ML), data.situacao
  // Para NF-e: data.id, data.numero, data.chaveAcesso, data.situacao, data.idPedidoVenda
  if (req.query.action === "bling-webhook" && req.method === "POST") {
    try {
      const FIREBASE_URL = process.env.FIREBASE_URL;
      const CLIENT_SECRET = process.env.BLING_CLIENT_SECRET;

      // Validar assinatura HMAC
      const sig = req.headers["x-bling-signature-256"] || "";
      if (CLIENT_SECRET && sig) {
        const { createHmac } = await import("crypto");
        const rawBody = JSON.stringify(req.body);
        const expected = "sha256=" + createHmac("sha256", CLIENT_SECRET).update(rawBody, "utf8").digest("hex");
        if (sig !== expected) {
          return res.status(401).json({ ok: false, error: "Assinatura inválida" });
        }
      }

      const payload = req.body;
      const event = payload?.event || "";
      const data = payload?.data;

      if (!data) return res.json({ ok: true, ignorado: "sem data" });

      // ── Pedido de venda criado/atualizado ──────────────────────────────────
      if (event === "order.created" || event === "order.updated") {
        const numeroLoja = data.numeroLoja || data.numero_loja || "";
        const blingId = data.id;
        if (numeroLoja && blingId) {
          // Salva vínculo ML order_id → Bling pedido
          await fetch(`${FIREBASE_URL}/bling_pedidos/${numeroLoja}.json`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              bling_id: blingId,
              numero: data.numero || null,
              situacao: data.situacao?.id || data.situacao || null,
              atualizado_em: Date.now(),
            }),
          });
        }
        return res.json({ ok: true, event, numeroLoja, blingId });
      }

      // ── NF-e criada/atualizada ─────────────────────────────────────────────
      if (event === "nfe.created" || event === "nfe.updated" || event === "invoice.created" || event === "invoice.updated") {
        const blingPedidoId = data.idPedidoVenda || data.pedidoVenda?.id || null;
        const nfeId = data.id;

        // Precisamos do numeroLoja para achar o order_id do ML.
        // O webhook da NF traz idPedidoVenda — buscamos o vínculo já salvo.
        let orderIdML = null;
        if (blingPedidoId) {
          // Varre /bling_pedidos buscando pelo bling_id
          const snapR = await fetch(`${FIREBASE_URL}/bling_pedidos.json?orderBy="bling_id"&equalTo=${blingPedidoId}&limitToFirst=1`);
          const snap = await snapR.json();
          if (snap && typeof snap === "object") {
            const keys = Object.keys(snap);
            if (keys.length > 0) orderIdML = keys[0]; // a chave é o order_id do ML
          }
        }

        const nfeData = {
          nfe_id: nfeId,
          numero: data.numero || null,
          serie: data.serie || null,
          chave: data.chaveAcesso || null,
          situacao: data.situacao?.id || data.situacao || null,
          bling_pedido_id: blingPedidoId,
          atualizado_em: Date.now(),
          _raw: data, // debug temporário — ver o que o Bling envia
        };

        // Salva indexado pelo nfe_id sempre
        await fetch(`${FIREBASE_URL}/bling_nfe_by_id/${nfeId}.json`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...nfeData, order_id_ml: orderIdML }),
        });

        // Se achou o order_id do ML, salva também indexado por ele (acesso direto no picking)
        if (orderIdML) {
          await fetch(`${FIREBASE_URL}/bling_nfe/${orderIdML}.json`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(nfeData),
          });
        }

        return res.json({ ok: true, event, nfeId, orderIdML });
      }

      // Evento não tratado — salva no Firebase para debug e retorna 200
      if (FIREBASE_URL && event) {
        const logKey = Date.now();
        await fetch(`${FIREBASE_URL}/bling_webhook_log/${logKey}.json`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ event, data: data || null, ts: logKey }),
        }).catch(() => {});
      }
      return res.json({ ok: true, ignorado: event });
    } catch(e) {
      return res.status(500).json({ ok: false, error: e.message });
    }
  }

  try {
    const r = await fetch(`${process.env.FIREBASE_URL}/bling_token.json`);
    let token = await r.json();
    if (!token || !token.access_token) throw new Error("Bling não conectado");

    // Verificar se o token expirou (expires_in é em segundos, saved_at em ms)
    const savedAt = token.saved_at || 0;
    const expiresIn = (token.expires_in || 21600) * 1000;
    const expirou = Date.now() > savedAt + expiresIn - 60000; // 1 min de margem

    if (expirou) {
      // Tentar refresh automático com o refresh_token
      if (!token.refresh_token) {
        return res.status(401).json({ erro: "Token Bling expirado — reconecte em Config → APIs" });
      }
      try {
        const creds = Buffer.from(`${process.env.BLING_CLIENT_ID}:${process.env.BLING_CLIENT_SECRET}`).toString("base64");
        const refreshRes = await fetch("https://api.bling.com.br/Api/v3/oauth/token", {
          method: "POST",
          headers: {
            "Authorization": `Basic ${creds}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: token.refresh_token,
          }),
        });
        if (!refreshRes.ok) {
          const txt = await refreshRes.text();
          return res.status(401).json({ erro: "Refresh Bling falhou — reconecte em Config → APIs", detalhe: txt.slice(0, 200) });
        }
        const newToken = await refreshRes.json();
        newToken.saved_at = Date.now();
        // Preservar refresh_token se o novo não vier com um
        if (!newToken.refresh_token && token.refresh_token) newToken.refresh_token = token.refresh_token;
        await fetch(`${process.env.FIREBASE_URL}/bling_token.json`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(newToken),
        });
        token = newToken;
      } catch (refreshErr) {
        return res.status(401).json({ erro: "Erro no refresh do token Bling", detalhe: refreshErr.message });
      }
    }

    const headers = {
      Authorization: `Bearer ${token.access_token}`,
      Accept: "application/json",
    };

    // ── Status leve do Bling (usado pelo aviso "Bling desconectado" da VPS) ──
    if (req.query.action === "bling-status") {
      const t = await fetch("https://api.bling.com.br/Api/v3/produtos?limite=1&pagina=1", { headers });
      if (!t.ok) return res.status(t.status === 401 || t.status === 403 ? 401 : 502).json({ ok: false, erro: `Bling respondeu HTTP ${t.status}` });
      return res.json({ ok: true });
    }

    // ── Impostos das notas de transferência Matriz → Filial (e complementares de IPI) de um mês ──
    // ?action=transf-impostos&mes=2026-11 → { ok, parcial, notas: { id: { numero, tipo, data, valor, icms, ipi, cancelada } } }
    // Cada nota é lida uma vez (detalhe + XML) e fica em /impostos_transf/{mes}; as que não são
    // para a Filial ficam marcadas {x:1} para não serem abertas de novo.
    if (req.query.action === 'transf-impostos') {
      const mes = String(req.query.mes || '');
      if (!/^\d{4}-\d{2}$/.test(mes)) return res.status(400).json({ ok: false, erro: 'mes=AAAA-MM' });
      const FB = process.env.FIREBASE_URL;
      const t0 = Date.now();
      const CNPJ_FILIAL = '40981026000344', CONTATO_FILIAL = '16726789250';
      const NAT_TRANSF = '15109130797', NAT_COMPL = '15109513361';
      const ini = `${mes}-01`;
      const fim = new Date(Date.UTC(+mes.slice(0, 4), +mes.slice(5, 7), 0)).toISOString().slice(0, 10);
      let cache = {};
      try { cache = (await (await fetch(`${FB}/impostos_transf/${mes}.json`)).json()) || {}; } catch (_) {}
      const notas = [];
      for (let pagina = 1; pagina <= 20; pagina++) {
        const r = await fetch(`https://api.bling.com.br/Api/v3/nfe?pagina=${pagina}&limite=100&dataEmissaoInicial=${ini}&dataEmissaoFinal=${fim}&tipo=1`, { headers });
        if (r.status === 429) { await sleep(1200); pagina--; continue; }
        if (!r.ok) return res.status(502).json({ ok: false, erro: `Bling /nfe HTTP ${r.status}` });
        const items = (await r.json()).data || [];
        notas.push(...items);
        if (items.length < 100) break;
        await sleep(350);
      }
      const novos = {};
      // situação muda (cancelamento): atualiza a das já lidas pela própria lista
      for (const nf of notas) {
        const c = cache[nf.id];
        if (c && !c.x) {
          const canc = Number(nf.situacao) === 2;
          if (!!c.cancelada !== canc) { c.cancelada = canc; novos[nf.id] = c; }
        }
      }
      const pendentes = notas.filter(nf => !cache[nf.id]).filter(nf => {
        const doc = String(nf.contato?.numeroDocumento || '').replace(/\D/g, '');
        const cid = String(nf.contato?.id || '');
        const nat = String(nf.naturezaOperacao?.id || '');
        if (nat === NAT_TRANSF || nat === NAT_COMPL || doc === CNPJ_FILIAL || cid === CONTATO_FILIAL) return true;
        if (!doc && !cid && !nat) return true;   // lista sem esses campos: precisa abrir
        novos[nf.id] = { x: 1 };
        return false;
      });
      const num = (xml, tag) => { const m = xml.match(new RegExp(`<ICMSTot>[\\s\\S]*?<${tag}>([\\d.]+)</${tag}>`)); return m ? Number(m[1]) || 0 : 0; };
      let parcial = false;
      for (const nf of pendentes) {
        if (Date.now() - t0 > 42000) { parcial = true; break; }
        try {
          const d = await fetch(`https://api.bling.com.br/Api/v3/nfe/${nf.id}`, { headers });
          if (d.status === 429) { await sleep(1200); parcial = true; continue; }
          if (!d.ok) continue;
          const corpo = (await d.json()).data || {};
          const doc = String(corpo.contato?.numeroDocumento || '').replace(/\D/g, '');
          const itens = corpo.itens || [];
          const nat = String(corpo.naturezaOperacao?.id || '');
          const cfop6152 = itens.some(it => String(it.cfop || '').trim() === '6152');
          const paraFilial = doc === CNPJ_FILIAL || String(corpo.contato?.id || '') === CONTATO_FILIAL;
          if (!(paraFilial && (cfop6152 || nat === NAT_TRANSF || nat === NAT_COMPL))) { novos[nf.id] = { x: 1 }; await sleep(340); continue; }
          let icms = 0, ipi = 0, valor = Number(corpo.valorNota || nf.valorNota || 0) || 0;
          if (corpo.xml) {
            try {
              const xml = await (await fetch(corpo.xml)).text();
              icms = num(xml, 'vICMS'); ipi = num(xml, 'vIPI'); valor = num(xml, 'vNF') || valor;
            } catch (_) {}
          }
          const compl = nat === NAT_COMPL || String(corpo.finalidade ?? '') === '2' || String(corpo.finalidade ?? '') === '3';
          novos[nf.id] = {
            numero: String(nf.numero || corpo.numero || ''), tipo: compl ? 'compl' : 'transf',
            data: String(nf.dataEmissao || corpo.dataEmissao || '').slice(0, 10),
            valor: Math.round(valor * 100) / 100, icms: Math.round(icms * 100) / 100, ipi: Math.round(ipi * 100) / 100,
            cancelada: Number(nf.situacao) === 2, semXml: corpo.xml ? null : true,
          };
        } catch (_) { parcial = true; }
        await sleep(340);
      }
      const hojeBr = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
      if (!parcial && fim < hojeBr) novos._completo = Date.now();
      if (Object.keys(novos).length) {
        try { await fetch(`${FB}/impostos_transf/${mes}.json`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(novos) }); } catch (_) {}
      }
      const tudo = { ...cache, ...novos };
      const out = {};
      for (const [id, v] of Object.entries(tudo)) if (v && typeof v === 'object' && !v.x) out[id] = v;
      return res.json({ ok: true, parcial, notas: out, faltam: parcial ? pendentes.filter(nf => !novos[nf.id]).length : 0 });
    }

    // ── Despesas (contas a pagar do Bling) de um mês, por competência ──
    // ?action=despesas-mes&mes=2026-11 → { ok, parcial, faltam, contas: [{ id, valor, venc, comp, cat, hist, sit, contato }], categorias: [{ id, nome, pai, tipo }] }
    // A lista do Bling não traz categoria/competência: cada conta é aberta uma vez e fica em /despesas_bling/itens/{id}.
    if (req.query.action === 'despesas-mes') {
      const mes = String(req.query.mes || '');
      if (!/^\d{4}-\d{2}$/.test(mes)) return res.status(400).json({ ok: false, erro: 'mes=AAAA-MM' });
      const FB = process.env.FIREBASE_URL;
      const t0 = Date.now();
      const mesMais = n => { const d = new Date(Date.UTC(+mes.slice(0, 4), +mes.slice(5, 7) - 1 + n, 1)); return d.toISOString().slice(0, 10); };
      const ini = mesMais(-1);                                                    // competência costuma vencer até 1 mês antes/depois
      const fim = new Date(Date.UTC(+mes.slice(0, 4), +mes.slice(5, 7) + 1, 0)).toISOString().slice(0, 10);
      const lerFb = async p => { try { return (await (await fetch(`${FB}${p}.json`)).json()) || null; } catch (_) { return null; } };
      // categorias (1x por dia)
      let cats = await lerFb('/despesas_bling/categorias');
      if (!cats?.lista || Date.now() - (cats.em || 0) > 864e5) {
        const lista = [];
        for (let pagina = 1; pagina <= 10; pagina++) {
          const r = await fetch(`https://api.bling.com.br/Api/v3/categorias/receitas-despesas?pagina=${pagina}&limite=100`, { headers });
          if (r.status === 429) { await sleep(1200); pagina--; continue; }
          if (!r.ok) break;
          const items = (await r.json()).data || [];
          lista.push(...items.map(c => ({ id: String(c.id), nome: c.descricao || '', pai: c.idCategoriaPai ? String(c.idCategoriaPai) : null, tipo: c.tipo ?? null })));
          if (items.length < 100) break;
          await sleep(350);
        }
        if (lista.length) {
          cats = { em: Date.now(), lista };
          try { await fetch(`${FB}/despesas_bling/categorias.json`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cats) }); } catch (_) {}
        }
      }
      const cache = (await lerFb('/despesas_bling/itens')) || {};
      const contas = [];
      for (let pagina = 1; pagina <= 30; pagina++) {
        const r = await fetch(`https://api.bling.com.br/Api/v3/contas/pagar?pagina=${pagina}&limite=100&dataVencimentoInicial=${ini}&dataVencimentoFinal=${fim}`, { headers });
        if (r.status === 429) { await sleep(1200); pagina--; continue; }
        if (!r.ok) return res.status(502).json({ ok: false, erro: `Bling /contas/pagar HTTP ${r.status}` });
        const items = (await r.json()).data || [];
        contas.push(...items);
        if (items.length < 100) break;
        await sleep(350);
      }
      const novos = {};
      let parcial = false, faltam = 0;
      for (const c of contas) {
        const id = String(c.id), velho = cache[id];
        const valor = Number(c.valor) || 0, sit = Number(c.situacao) || null, venc = String(c.vencimento || '').slice(0, 10);
        if (velho && velho.valor === valor && velho.venc === venc) {
          if (velho.sit !== sit) novos[id] = { ...velho, sit };
          continue;
        }
        if (Date.now() - t0 > 40000) { parcial = true; faltam++; continue; }
        try {
          const d = await fetch(`https://api.bling.com.br/Api/v3/contas/pagar/${id}`, { headers });
          if (d.status === 429) { await sleep(1200); parcial = true; faltam++; continue; }
          if (!d.ok) { parcial = true; faltam++; continue; }
          const x = (await d.json()).data || {};
          novos[id] = {
            valor, venc, sit,
            comp: String(x.competencia || '').slice(0, 7) || null,
            cat: x.categoria?.id ? String(x.categoria.id) : null,
            hist: String(x.historico || '').slice(0, 140),
            contato: x.contato?.nome || null,
            doc: x.numeroDocumento || null,
          };
        } catch (_) { parcial = true; faltam++; }
        await sleep(340);
      }
      if (Object.keys(novos).length) {
        try { await fetch(`${FB}/despesas_bling/itens.json`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(novos) }); } catch (_) {}
      }
      const tudo = { ...cache, ...novos };
      const out = [];
      for (const c of contas) {
        const id = String(c.id), v = tudo[id];
        if (!v || v.sit === 5) continue;                                         // 5 = cancelada
        if ((v.comp || v.venc.slice(0, 7)) !== mes) continue;
        out.push({ id, ...v });
      }
      return res.json({ ok: true, parcial, faltam, contas: out, categorias: cats?.lista || [] });
    }

    // ── Debug: ver estrutura raw de um produto no Bling ──────────────────────
    // ── Extrair dados de NF para Contas a Pagar ──────────────────────────────
    if (req.query.action === 'extrair-nf-cp' && req.method === 'POST') {
      const { pdfBase64 } = req.body;
      if (!pdfBase64) return res.status(400).json({ erro: 'PDF obrigatório' });
      const claudeResp = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', "x-ops-funcao": "nf-extrair-pdf" },
        body: JSON.stringify({
          model: 'claude-sonnet-4-6',
          max_tokens: 1000,
          messages: [{
            role: 'user',
            content: [
              { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdfBase64 } },
              { type: 'text', text: 'Extraia os dados desta nota fiscal brasileira. Retorne APENAS JSON puro sem markdown nem explicações. Campos: fornecedor (string), cnpj (string, só números), numeroDoc (string), competencia (YYYY-MM - mês/ano de competência ou emissão do serviço, este campo define a escrituração contábil no Lucro Real), dataVencimento (YYYY-MM-DD - data de vencimento do pagamento, null se não houver), valor (number, valor total da nota), discriminacao (string, descrição do serviço ou produto), cnpjTomador (string, só números, CNPJ do tomador/contratante do serviço), categoria_sugerida (string, escolha UMA das opções: Antecipação de Importação, Aluguel, Armazenagem, Fretes, Salário, Infraestrutura, Insumos, Prestador de Serviços, Honorários, Sistemas, Plano de Saúde, Retirada de Lucro), tipo (string: servico ou produto).' }
            ]
          }]
        })
      });
      const claudeData = await claudeResp.json();
      const text = claudeData.content?.[0]?.text || '';
      try {
        const clean = text.replace(/```json|```/g, '').trim();
        const dados = JSON.parse(clean);
        return res.json({ ok: true, dados });
      } catch(e) {
        return res.status(500).json({ erro: 'Falha ao parsear resposta da IA', raw: text });
      }
    }

    // ── Categorias de despesa ─────────────────────────────────────────────
    if (req.query.action === 'categorias-despesas') {
      return res.json({ ok: true, categorias: CATEGORIAS_BLING });
    }

    // ── Listar contas a pagar ─────────────────────────────────────────────
    if (req.query.action === 'listar-contas-pagar') {
      const pagina = req.query.pagina || 1;
      const situacao = req.query.situacao || ''; // 1=aberto, 2=pago, 3=cancelado
      const dataInicio = req.query.dataInicio || '';
      const dataFim = req.query.dataFim || '';
      let url = `https://api.bling.com.br/Api/v3/contas/pagar?pagina=${pagina}&limite=100`;
      if (situacao) url += `&situacao=${situacao}`;
      if (dataInicio) url += `&dataVencimento[gte]=${dataInicio}`;
      if (dataFim) url += `&dataVencimento[lte]=${dataFim}`;
      const resp = await fetch(url, { headers });
      const data = await resp.json();
      return res.json({ ok: true, contas: data.data || [], total: data.data?.length || 0 });
    }

    // ── Criar conta a pagar ───────────────────────────────────────────────
    if (req.query.action === 'criar-conta-pagar' && req.method === 'POST') {
      const { fornecedor, cnpj, valor, vencimento, historico, categoriaId, numeroDoc, portador } = req.body;
      if (!valor || !vencimento) return res.status(400).json({ erro: 'valor e vencimento obrigatórios' });
      const payload = {
        vencimento,
        valor: Number(valor),
        historico: historico || '',
        numeroDocumento: numeroDoc || '',
        categoria: categoriaId ? { id: Number(categoriaId) } : undefined,
        portador: portador ? { id: Number(portador) } : undefined,
        contato: cnpj ? {
          nome: fornecedor || '',
          numeroDocumento: cnpj.replace(/\D/g,''),
        } : undefined,
        situacao: 1, // aberto
      };
      const resp = await fetch('https://api.bling.com.br/Api/v3/contas/pagar', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await resp.json();
      if (!resp.ok) return res.status(resp.status).json({ erro: data.error?.description || 'Erro Bling', detalhe: data });
      return res.json({ ok: true, id: data.data?.id });
    }

    // ── Baixar conta a pagar (marcar como pago) ────────────────────────────
    if (req.query.action === 'baixar-conta-pagar' && req.method === 'POST') {
      const { id, dataPagamento, valorPago, portador } = req.body;
      if (!id) return res.status(400).json({ erro: 'id obrigatório' });
      const payload = {
        data: dataPagamento || new Date().toISOString().split('T')[0],
        valor: Number(valorPago),
        portador: portador ? { id: Number(portador) } : undefined,
      };
      const resp = await fetch(`https://api.bling.com.br/Api/v3/contas/pagar/${id}/baixas`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await resp.json();
      if (!resp.ok) return res.status(resp.status).json({ erro: data.error?.description || 'Erro Bling', detalhe: data });
      return res.json({ ok: true });
    }

    if (req.query.action === 'debug-produto' && req.query.sku) {
      const sku = req.query.sku;
      const buscaResp = await fetch(`https://api.bling.com.br/Api/v3/produtos?codigo=${encodeURIComponent(sku)}&limite=5`, { headers });
      const buscaData = await buscaResp.json();
      const encontrado = (buscaData.data || []).find(p => String(p.codigo || '').trim() === sku.trim()) || (buscaData.data || [])[0];
      if (!encontrado) return res.json({ erro: 'nao encontrado', buscaData });
      const detResp = await fetch(`https://api.bling.com.br/Api/v3/produtos/${encontrado.id}`, { headers });
      const det = await detResp.json();
      return res.json({ ok: true, keys: Object.keys(det.data || {}), estrutura: det.data?.estrutura, composicao: det.data?.composicao, componentes: det.data?.componentes, raw: det.data });
    }

    // ── Desmembrar kits do Full — extrai componentes via Bling ───────────────
    if (req.query.action === 'desmembrar-kits-full' && req.method === 'POST') {
      const { itens } = req.body;
      if (!itens?.length) return res.status(400).json({ erro: 'Itens obrigatórios' });
      const resultado = [];
      for (const item of itens) {
        const { sku, descricao, quantidade } = item;
        await sleep(200);
        const buscaResp = await fetch(`https://api.bling.com.br/Api/v3/produtos?codigo=${encodeURIComponent(sku)}&limite=5`, { headers });
        if (!buscaResp.ok) { resultado.push({ sku, descricao, quantidade, tipo: 'erro', motivo: `Bling ${buscaResp.status}` }); continue; }
        const buscaData = await buscaResp.json();
        const encontrado = (buscaData.data || []).find(p => String(p.codigo || '').trim() === sku.trim()) || (buscaData.data || [])[0];
        if (!encontrado) { resultado.push({ sku, descricao, quantidade, tipo: 'nao_encontrado' }); continue; }
        await sleep(200);
        const detResp = await fetch(`https://api.bling.com.br/Api/v3/produtos/${encontrado.id}`, { headers });
        if (!detResp.ok) { resultado.push({ sku, descricao, quantidade, tipo: 'erro' }); continue; }
        const prod = (await detResp.json()).data || {};
        // Componentes vêm só com id — busca detalhe de cada um
        const componentes = prod.estrutura?.componentes || [];
        const custo = Number(prod.fornecedor?.precoCusto || prod.preco || 0);
        const ncm = String(prod.tributacao?.ncm || '').replace(/[^0-9]/g, '');
        if (componentes.length > 0) {
          for (const comp of componentes) {
            const compId = comp.produto?.id;
            const compQtd = Number(comp.quantidade || 1) * quantidade;
            if (!compId) continue;
            await sleep(200);
            const compResp = await fetch(`https://api.bling.com.br/Api/v3/produtos/${compId}`, { headers });
            if (!compResp.ok) continue;
            const compData = (await compResp.json()).data || {};
            const compSku = compData.codigo || '';
            const compDescricao = compData.nome || compData.descricao || compSku;
            const compCusto = Number(compData.fornecedor?.precoCusto || compData.preco || 0);
            const compNcm = String(compData.tributacao?.ncm || '').replace(/[^0-9]/g, '');
            resultado.push({ sku: compSku, descricao: compDescricao, quantidade: compQtd, custo: compCusto, ncm: compNcm, tipo: 'componente', kitOrigem: sku });
          }
        } else {
          resultado.push({ sku, descricao: prod.nome || prod.descricao || descricao, quantidade, custo, ncm, tipo: 'simples' });
        }
      }
      // Agrupa mesmo SKU de kits diferentes
      const map = {};
      for (const r of resultado) {
        if (!r.sku) continue;
        if (map[r.sku]) { map[r.sku].quantidade += r.quantidade; }
        else { map[r.sku] = { ...r }; }
      }
      return res.json({ ok: true, itens: Object.values(map) });
    }


    // ── Situação de NFs no Bling (para desfazer o CMP de transferência cancelada) ──
    // ?action=nf-situacao&numeros=021945,021946 → { ok, situacoes: { "021945": { situacao: 5, cancelada: false } } }
    if (req.query.action === 'nf-situacao') {
      const numeros = String(req.query.numeros || '').split(',').map(n => n.trim()).filter(Boolean).slice(0, 20);
      const situacoes = {};
      for (const numero of numeros) {
        try {
          const resp = await fetch(`https://api.bling.com.br/Api/v3/nfe?numero=${encodeURIComponent(numero)}&limite=5&tipo=1`, { headers });
          const data = await resp.json().catch(() => ({}));
          const nfs = (data.data || []).filter(n => String(n.numero).replace(/^0+/, '') === numero.replace(/^0+/, ''));
          if (nfs.length) {
            // 2 = cancelada no Bling v3; se houver mais de uma com o mesmo número, vale a mais recente
            const nf = nfs.sort((a, b) => String(b.dataEmissao || '').localeCompare(String(a.dataEmissao || '')))[0];
            situacoes[numero] = { situacao: nf.situacao, cancelada: Number(nf.situacao) === 2 };
          }
        } catch (_) {}
        await sleep(350);
      }
      return res.json({ ok: true, situacoes });
    }

    // ── Debug: ver estrutura de uma NF existente no Bling ──────────────────
    if (req.query.action === 'debug-nf' && req.query.numero) {
      const numero = req.query.numero;
      const resp = await fetch(`https://api.bling.com.br/Api/v3/nfe?numero=${numero}&limite=5`, { headers });
      const data = await resp.json();
      const nf = (data.data || [])[0];
      if (!nf) return res.json({ erro: 'NF não encontrada', data });
      // Busca detalhe completo
      const det = await fetch(`https://api.bling.com.br/Api/v3/nfe/${nf.id}`, { headers });
      const detData = await det.json();
      return res.json({ ok: true, keys: Object.keys(detData.data || {}), contato: detData.data?.contato, enderecoEntrega: detData.data?.enderecoEntrega, raw: detData.data });
    }

    // ── Emitir NF de Transferência Full ──────────────────────────────────────
    if (req.query.action === 'emitir-nf-transferencia' && req.method === 'POST') {
      const { itens, naturezaId, cnpjFilial, envios } = req.body;
      if (!itens?.length) return res.status(400).json({ erro: 'Itens obrigatórios' });
      // Números dos envios Full nas informações complementares da NF
      const enviosFull = (Array.isArray(envios) ? envios : []).map(e => String(e).replace(/[^0-9A-Za-z-]/g, '')).filter(Boolean);
      // Data de hoje no formato YYYY-MM-DD
      const hoje = new Date().toISOString().split('T')[0];

      const payload = {
        tipo: 1,
        finalidade: 1,
        dataOperacao: hoje,
        naturezaOperacao: { id: Number(naturezaId || 15109130797) },
        ...(enviosFull.length ? { observacoes: `Envio${enviosFull.length > 1 ? 's' : ''} Full: ${enviosFull.join(', ')}` } : {}),
        // Contato destinatário — Filial SP (CNPJ passado no body ou padrão)
        contato: {
          id: 16726789250,
          nome: "DIGOO BRASIL IMPORTACAO E DISTRIBUICAO LTDA",
          numeroDocumento: "40981026000344",
          tipoPessoa: "J",
          indicadorIe: 1,
          ie: "157133516113",
          endereco: {
            endereco: "Avenida Paulista",
            numero: "1471",
            complemento: "CONJ 1110 CXPST 9014",
            bairro: "Bela Vista",
            cep: "01311927",
            municipio: "Sao Paulo",
            uf: "SP",
            pais: "Brasil"
          }
        },
        itens: itens.map(it => ({
          codigo: it.sku,
          descricao: it.descricao,
          unidade: 'UN',
          quantidade: it.quantidade,
          valor: Number(it.custo || 0),
          cfop: '6152',
          ncm: String(it.ncm || '').replace(/[^0-9]/g, ''),
        })),
      };
      const resp = await fetch('https://api.bling.com.br/Api/v3/nfe', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      const respData = await resp.json();
      if (!resp.ok) return res.status(resp.status).json({ erro: respData.error?.description || 'Erro Bling', detalhe: respData });
      const nfeId = respData.data?.id;
      if (!nfeId) return res.status(500).json({ erro: 'NF criada sem ID', raw: respData });
      const envioResp = await fetch(`https://api.bling.com.br/Api/v3/nfe/${nfeId}/enviar`, { method: 'POST', headers });
      const envioData = await envioResp.json();

      // Busca detalhe da NF para pegar chaveAcesso (pode não vir no envio)
      let chaveAcesso = envioData.data?.chaveAcesso || null;
      let situacao = envioData.data?.situacao || null;
      if (!chaveAcesso) {
        await new Promise(r => setTimeout(r, 2000)); // aguarda 2s
        const detResp = await fetch(`https://api.bling.com.br/Api/v3/nfe/${nfeId}`, { headers });
        const detData = await detResp.json();
        chaveAcesso = detData.data?.chaveAcesso || null;
        situacao = detData.data?.situacao?.valor || situacao;
      }

      return res.json({ ok: true, nfeId, numero: respData.data?.numero || null, chaveAcesso, status: situacao });
    }

    // ── Emitir NF Complementar de IPI ────────────────────────────────────────
    if (req.query.action === 'emitir-complementar-ipi' && req.method === 'POST') {
      const { itens, chaveRefOriginal, numeroOriginal, naturezaId } = req.body;
      if (!itens?.length) return res.status(400).json({ erro: 'Itens obrigatórios' });
      const hoje = new Date().toISOString().split('T')[0];
      const payload = {
        tipo: 1, finalidade: 3,
        dataOperacao: hoje,
        naturezaOperacao: { id: Number(naturezaId || 15109513361) },
        contato: {
          id: 16726789250,
          nome: "DIGOO BRASIL IMPORTACAO E DISTRIBUICAO LTDA",
          numeroDocumento: "40981026000344",
          tipoPessoa: "J",
          indicadorIe: 1,
          ie: "157133516113",
          endereco: {
            endereco: "Avenida Paulista",
            numero: "1471",
            complemento: "CONJ 1110 CXPST 9014",
            bairro: "Bela Vista",
            cep: "01311927",
            municipio: "Sao Paulo",
            uf: "SP",
            pais: "Brasil"
          }
        },
        notasReferenciadas: chaveRefOriginal ? [{ chave: chaveRefOriginal }] : [],
        itens: itens.map(it => {
          const valorIpi = Number(it.valorIpi || 0);
          const aliquotaPct = Number(it.aliquota || 0);
          // aliquota vem como fração (0.065) — Bling espera percentual (6.5)
          const aliquotaBling = aliquotaPct < 1 ? aliquotaPct * 100 : aliquotaPct;
          return {
            codigo: it.sku,
            descricao: it.descricao || it.produto,
            unidade: 'UN',
            quantidade: it.quantidade,
            valor: 0, // NF complementar: valor do produto = 0, só IPI é destacado
            cfop: '6152',
            ncm: String(it.ncm || '').replace(/\D/g, ''),
            ipi: {
              situacaoTributaria: '50',
              aliquota: aliquotaBling,
              valor: valorIpi,
            },
          };
        }),
      };
      // Log do payload para debug
      console.log('[complementar-ipi] payload:', JSON.stringify(payload, null, 2));
      const resp = await fetch('https://api.bling.com.br/Api/v3/nfe', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      const respData = await resp.json();
      if (!resp.ok) return res.status(resp.status).json({ erro: respData.error?.description || 'Erro Bling', detalhe: respData });
      const nfeId = respData.data?.id;
      if (!nfeId) return res.status(500).json({ erro: 'NF criada sem ID', raw: respData });
      const envioResp = await fetch(`https://api.bling.com.br/Api/v3/nfe/${nfeId}/enviar`, { method: 'POST', headers });
      const envioData = await envioResp.json();
      return res.json({ ok: true, nfeId, numero: respData.data?.numero || null, chaveAcesso: envioData.data?.chaveAcesso || null, status: envioData.data?.situacao || null, rawEnvio: envioData });
    }

    // ── Extrair SKUs do PDF via Claude ────────────────────────────────────────
    if (req.query.action === 'extrair-pdf-full' && req.method === 'POST') {
      const { pdfBase64 } = req.body;
      if (!pdfBase64) return res.status(400).json({ erro: 'pdfBase64 obrigatório' });
      const claudeResp = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', "x-ops-funcao": "full-extrair-pdf" },
        body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 2000, messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdfBase64 } }, { type: 'text', text: 'Extrai todos os SKUs e quantidades desta lista de produtos do ML Full. Retorna APENAS JSON puro sem markdown: [{"sku":"SKU","descricao":"nome","quantidade":38}]. Não inclua nada além do JSON array.' }] }] })
      });
      if (!claudeResp.ok) return res.status(500).json({ erro: 'Erro Claude API' });
      const claudeData = await claudeResp.json();
      const itens = JSON.parse((claudeData.content?.[0]?.text || '[]').replace(/```json|```/g, '').trim());
      return res.json({ ok: true, itens });
    }



    // ── Modo "notaCompleta": devolve o JSON bruto e completo de UMA nota
    // específica (por número), sem cortar nada — usado só pra investigar
    // campos que ainda não mapeamos (tipo o total de IPI da nota).
    // ── Modo "picking": busca um produto por SKU e devolve EAN + componentes
    // (se for kit/composição). Usado na tela de Picking & Packing pra saber
    // o que precisa ser bipado fisicamente pra cada item do pedido.
    if (req.query.picking && req.query.sku) {
      const skuAlvo = String(req.query.sku).trim();

      // 1) Localiza o produto pelo código (SKU) — a listagem já filtra por código
      const buscaResp = await fetch(
        `https://api.bling.com.br/Api/v3/produtos?codigo=${encodeURIComponent(skuAlvo)}&limite=5`,
        { headers }
      );
      if (!buscaResp.ok) {
        const txt = await buscaResp.text();
        throw new Error(`Bling /produtos ${buscaResp.status}: ${txt.slice(0, 200)}`);
      }
      const buscaData = await buscaResp.json();
      const encontrado = (buscaData.data || []).find(p => String(p.codigo || "").trim() === skuAlvo) || (buscaData.data || [])[0];

      if (!encontrado) {
        return res.json({ ok: true, encontrado: false, sku: skuAlvo });
      }

      // 2) Busca o detalhe completo do produto (é lá que vem o GTIN/EAN e a estrutura de kit)
      const detResp = await fetch(`https://api.bling.com.br/Api/v3/produtos/${encontrado.id}`, { headers });
      if (!detResp.ok) {
        const txt = await detResp.text();
        throw new Error(`Bling /produtos/${encontrado.id} ${detResp.status}: ${txt.slice(0, 200)}`);
      }
      const detData = await detResp.json();
      const p = detData.data || {};

      // Tenta os nomes de campo mais prováveis pro EAN — a doc pública não deixa
      // 100% claro qual é o nome exato retornado, então testamos os candidatos.
      const ean = p.gtin || p.codigoBarras || p.gtinEmbalagem || p.ean || "";

      // Tenta localizar a lista de componentes (kit) nos formatos mais prováveis
      const listaComponentes =
        p.estrutura?.componentes ||
        p.composicao?.itens ||
        p.componentes ||
        [];

      const isKit = Array.isArray(listaComponentes) && listaComponentes.length > 0;

      // Pausa curta entre chamadas — evita estourar o limite de requisições do Bling
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

      // Busca o detalhe de um produto no Bling, com 1 nova tentativa se a primeira falhar
      // (o Bling às vezes derruba requisição por excesso de chamadas simultâneas, não
      // porque o produto realmente não existe)
      async function buscarDetalheComRetry(produtoId) {
        for (let tentativa = 0; tentativa < 2; tentativa++) {
          try {
            const r = await fetch(`https://api.bling.com.br/Api/v3/produtos/${produtoId}`, { headers });
            if (r.ok) return await r.json();
          } catch (e) {}
          if (tentativa === 0) await sleep(400); // espera um pouco antes de tentar de novo
        }
        return null;
      }

      let componentes = [];
      if (isKit) {
        // Busca cada componente UM POR VEZ (não em paralelo) — o Bling derruba
        // chamadas simultâneas demais, o que fazia componentes aparecerem como
        // "não encontrado" por engano, de forma aleatória a cada tentativa.
        for (const c of listaComponentes) {
          const compProdutoId = c.produto?.id || c.produtoId || c.id;
          const quantidade = Number(c.quantidade) || 1;
          if (!compProdutoId) {
            componentes.push({ sku: "", nome: c.descricao || "", ean: "", quantidade });
            continue;
          }
          const cData = await buscarDetalheComRetry(compProdutoId);
          const cp = cData?.data || {};
          componentes.push({
            sku: cp.codigo || "",
            nome: cp.nome || c.descricao || "",
            ean: cp.gtin || cp.codigoBarras || cp.gtinEmbalagem || cp.ean || "",
            quantidade,
          });
          await sleep(250); // respiro entre uma chamada e outra
        }
      }

      return res.json({
        ok: true,
        encontrado: true,
        sku: p.codigo || skuAlvo,
        nome: p.nome || "",
        ean,
        isKit,
        componentes,
        // Devolve o produto bruto também — útil pra debugar se algum campo
        // não bateu com o esperado (ean vazio, kit não detectado, etc.)
        _bruto: req.query.debug ? p : undefined,
      });
    }

    if (req.query.notaCompleta) {
      const numeroAlvo = String(req.query.notaCompleta).trim();
      let encontrada = null;
      let tentativas = [];

      // Tentativa 1: buscar direto pelo número, sem filtro de data nem tipo
      try {
        const diretoResp = await fetch(`https://api.bling.com.br/Api/v3/nfe?numero=${numeroAlvo}&limite=10`, { headers });
        const diretoData = await diretoResp.json();
        const itemsDireto = diretoData.data || [];
        tentativas.push({ metodo: "busca direta por numero=", encontrou: itemsDireto.length });
        encontrada = itemsDireto.find(nf => Number(nf.numero) === Number(numeroAlvo)) || itemsDireto[0];
      } catch (e) {
        tentativas.push({ metodo: "busca direta por numero=", erro: e.message });
      }

      // Tentativa 2 (fallback): varre por data, janela bem maior (180 dias), sem filtrar por tipo
      if (!encontrada) {
        const dataInicial = req.query.dataInicial || new Date(Date.now() - 180 * 86400000).toISOString().slice(0, 10);
        const dataFinal = req.query.dataFinal || new Date().toISOString().slice(0, 10);
        let totalVarrido = 0;
        let pagina = 1;
        while (pagina <= 10 && !encontrada) {
          const listResp = await fetch(
            `https://api.bling.com.br/Api/v3/nfe?pagina=${pagina}&limite=100&dataEmissaoInicial=${dataInicial}&dataEmissaoFinal=${dataFinal}`,
            { headers }
          );
          const listData = await listResp.json();
          const items = listData.data || [];
          totalVarrido += items.length;
          encontrada = items.find(nf => Number(nf.numero) === Number(numeroAlvo));
          if (items.length < 100) break;
          pagina++;
        }
        tentativas.push({ metodo: `varredura por data (${dataInicial} a ${dataFinal}, sem filtro de tipo)`, totalNotasVarridas: totalVarrido });
      }

      if (!encontrada) return res.status(404).json({ error: `Nota ${numeroAlvo} não encontrada`, tentativas });
      const detResp = await fetch(`https://api.bling.com.br/Api/v3/nfe/${encontrada.id}`, { headers });
      const detData = await detResp.json();
      const corpo = detData.data || {};

      // O Bling v3 não retorna IPI no JSON da NF — precisa buscar do XML
      // O link do XML vem em corpo.xml
      let ipiTotal = 0;
      const xmlUrl = corpo.xml || null;
      if (xmlUrl) {
        try {
          const xmlResp = await fetch(xmlUrl);
          const xmlText = await xmlResp.text();
          // Extrai vIPI do total da nota: <ICMSTot>...<vIPI>317.47</vIPI>...</ICMSTot>
          const matchTotal = xmlText.match(/<ICMSTot>[\s\S]*?<vIPI>([\d.]+)<\/vIPI>/);
          if (matchTotal) {
            ipiTotal = Number(matchTotal[1]) || 0;
          } else {
            // Fallback: soma todos os <vIPI> dos itens
            const matchesItens = [...xmlText.matchAll(/<IPI>[\s\S]*?<vIPI>([\d.]+)<\/vIPI>[\s\S]*?<\/IPI>/g)];
            ipiTotal = matchesItens.reduce((acc, m) => acc + (Number(m[1]) || 0), 0);
          }
        } catch (e) {
          // ignora erro de busca do XML — retorna ipiTotal=null
        }
      }

      return res.json({ ...detData, ipiTotal: ipiTotal || null });
    }

    // ── Modo "notas": detecta notas fiscais de transferência de mercadoria
    // pra filial (CFOP 6152 e/ou natureza contendo "transferência de
    // mercadoria"). Fica no mesmo arquivo/rota do bling-produtos pra não
    // gastar mais uma Serverless Function (limite de 12 no plano Hobby).
    if (req.query.notas) {
      const diasAtras = parseInt(req.query.dias || "5");
      const dataInicial = req.query.dataInicial || new Date(Date.now() - diasAtras * 86400000).toISOString().slice(0, 10);
      const dataFinal = req.query.dataFinal || new Date().toISOString().slice(0, 10);

      // Busca os nomes das naturezas de operação uma vez só, pra resolver o nome de
      // cada nota sem precisar de uma chamada extra por nota (só serve pra exibir o
      // nome certo — não dá pra confiar em filtrar a lista por ela: o Bling aceita
      // o parâmetro sem erro mas não filtra de verdade, então nem tentamos mais).
      const naturezasPorId = {};
      try {
        const natResp = await fetch(`https://api.bling.com.br/Api/v3/naturezas-operacoes?limite=100`, { headers });
        if (natResp.ok) {
          const natData = await natResp.json();
          (natData.data || []).forEach(n => {
            naturezasPorId[n.id] = n.descricao || n.nome || n.tipo || "";
          });
        }
      } catch (e) { /* segue sem os nomes, usa só CFOP nesse caso */ }

      // Busca TODAS as páginas de notas do período (não só a primeira)
      const notas = [];
      let pagina = 1;
      while (pagina <= 5) { // trava de segurança: até 500 notas
        const listResp = await fetch(
          `https://api.bling.com.br/Api/v3/nfe?pagina=${pagina}&limite=100&dataEmissaoInicial=${dataInicial}&dataEmissaoFinal=${dataFinal}&tipo=1`,
          { headers }
        );
        if (!listResp.ok) {
          const txt = await listResp.text();
          throw new Error(`Bling /nfe ${listResp.status}: ${txt.slice(0, 300)}`);
        }
        const listData = await listResp.json();
        const items = listData.data || [];
        notas.push(...items);
        if (items.length < 100) break;
        pagina++;
        await sleep(350);
      }

      // Lembra quais notas já foram verificadas em execuções anteriores — assim,
      // em vez de sempre checar as mesmas primeiras N notas (e nunca avançar num
      // acúmulo grande), cada execução avança no que ainda falta.
      let notasJaVerificadas = {};
      if (!req.query.ignorarVerificadas) {
        try {
          const vResp = await fetch(`${process.env.FIREBASE_URL}/nfes_verificadas.json`);
          notasJaVerificadas = (await vResp.json()) || {};
        } catch (e) { /* segue sem o histórico, verifica tudo de novo */ }
      }

      // Lembra também quais notas JÁ FORAM CONFIRMADAS como transferência antes —
      // separado da lista acima, pra não "esquecer" de mostrar uma transferência
      // que já tinha sido encontrada numa execução anterior só porque ela não
      // precisou ser verificada de novo dessa vez.
      let transferenciasConfirmadasAntes = {};
      try {
        const cResp = await fetch(`${process.env.FIREBASE_URL}/nfe_transferencias_confirmadas.json`);
        transferenciasConfirmadasAntes = (await cResp.json()) || {};
      } catch (e) { /* segue sem o histórico */ }

      // A complementar de IPI também sai com CFOP 6152: não é transferência
      const ehComplementarNat = (n) => /complement/i.test(String(n || ""));
      const transferencias = Object.values(transferenciasConfirmadasAntes)
        .filter(t => !ehComplementarNat(t.natureza))
        .filter(t => !dataInicial || !t.dataEmissao || (t.dataEmissao.slice(0, 10) >= dataInicial && t.dataEmissao.slice(0, 10) <= dataFinal));
      const debug = [];
      const notasPendentes = notas.filter(nf => !notasJaVerificadas[nf.id]);
      const capNotas = Math.min(parseInt(req.query.limite || "90"), 110); // 90 já testado com folga real (~44s); acima disso arrisca estourar os 60s da Vercel
      const notasLimitadas = notasPendentes.slice(0, capNotas);
      const novasVerificadas = {};
      const novasConfirmadas = {};

      const processarNota = async (nf) => {
        try {
          const detResp = await fetch(`https://api.bling.com.br/Api/v3/nfe/${nf.id}`, { headers });
          if (!detResp.ok) return;
          const det = await detResp.json();
          const corpo = det.data || {};
          const naturezaId = corpo.naturezaOperacao?.id || null;
          const naturezaNome = naturezasPorId[naturezaId] || corpo.naturezaOperacao?.nome || "";
          const naturezaNorm = String(naturezaNome).toLowerCase();
          const itens = corpo.itens || corpo.itensNota || [];
          const temCfop6152 = itens.some(it => String(it.cfop || it.classificacaoFiscal?.codigo || "").trim() === "6152");
          const naturezaBate = naturezaNorm.includes("transfer") && naturezaNorm.includes("mercadoria");

          if (req.query.debug) {
            debug.push({ id: nf.id, numero: nf.numero, naturezaId, naturezaNome, temCfop6152, naturezaBate, cfopsDaNota: itens.map(it => it.cfop) });
          }

          const ehComplementar = ehComplementarNat(naturezaNome) || String(corpo.finalidade ?? "") === "2";
          if ((temCfop6152 || naturezaBate) && !ehComplementar) {
            const registro = {
              id: nf.id,
              numero: nf.numero || corpo.numero,
              chaveAcesso: corpo.chaveAcesso || corpo.chaveLinkDanfe || null,
              dataEmissao: nf.dataEmissao || corpo.dataEmissao || null,
              natureza: naturezaNome || null,
              itens: itens.map(it => ({
                sku: it.codigo || null,
                produto: it.descricao || "",
                ncm: String(it.classificacaoFiscal || "").replace(/\D/g, ""),
                quantidade: Number(it.quantidade) || 0,
                valorUnit: Number(it.valor) || 0,
              })).filter(it => it.sku),
            };
            transferencias.push(registro);
            novasConfirmadas[nf.id] = registro;
          }
          novasVerificadas[nf.id] = true;
        } catch (e) {
          if (req.query.debug) debug.push({ id: nf.id, erro: e.message });
        }
      };

      // Processa em lotes de 3 (limite do Bling é 3 req/s) rodando em paralelo dentro do lote,
      // bem mais rápido que uma requisição de cada vez.
      for (let i = 0; i < notasLimitadas.length; i += 3) {
        const lote = notasLimitadas.slice(i, i + 3);
        await Promise.all(lote.map(processarNota));
        if (i + 3 < notasLimitadas.length) await sleep(1000);
      }

      // Salva as notas verificadas e as confirmadas agora, pra próxima execução
      // não repetir o trabalho E não esquecer das transferências já achadas.
      if (!req.query.ignorarVerificadas) {
        try {
          if (Object.keys(novasVerificadas).length) {
            await fetch(`${process.env.FIREBASE_URL}/nfes_verificadas.json`, {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(novasVerificadas),
            });
          }
          if (Object.keys(novasConfirmadas).length) {
            await fetch(`${process.env.FIREBASE_URL}/nfe_transferencias_confirmadas.json`, {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(novasConfirmadas),
            });
          }
        } catch (e) { /* não impede a resposta se essa gravação falhar */ }
      }

      return res.json({
        ok: true,
        transferencias,
        ...(req.query.debug ? {
          debug,
          naturezasEncontradas: naturezasPorId,
          totalNotasEncontradas: notas.length,
          totalNotasJaVerificadasAntes: notas.length - notasPendentes.length,
          totalNotasPendentes: notasPendentes.length,
          totalNotasVerificadasAgora: notasLimitadas.length,
          totalConfirmadasDeExecucoesAnteriores: Object.keys(transferenciasConfirmadasAntes).length,
        } : {}),
      });
    }

    // ── Busca pedido + NF-e pelo numeroLoja (order_id ML) ─────────────────────
    if (req.query.action === "pedido") {
      const { numeroLoja } = req.query;
      if (!numeroLoja) return res.status(400).json({ ok: false, error: "numeroLoja obrigatório" });
      try {
        const rPedido = await fetch(
          `https://api.bling.com.br/Api/v3/pedidos/vendas?numeroLoja=${numeroLoja}&limite=5`,
          { headers }
        );
        const dPedido = await rPedido.json();
        if (!rPedido.ok || !dPedido.data?.length) {
          return res.json({ ok: false, error: "Pedido não encontrado no Bling", raw: dPedido });
        }
        const pedido = dPedido.data[0];

        let nfe = null;
        const rNfe = await fetch(
          `https://api.bling.com.br/Api/v3/nfe?idPedidoVenda=${pedido.id}&limite=5`,
          { headers }
        );
        const dNfe = await rNfe.json();
        if (dNfe.data?.length) {
          const n = dNfe.data[0];
          nfe = { id: n.id, numero: n.numero, serie: n.serie, chave: n.chaveAcesso, situacao: n.situacao };
        }

        return res.json({
          ok: true,
          pedido: { id: pedido.id, numero: pedido.numero, numeroLoja, situacao: pedido.situacao },
          nfe,
        });
      } catch(e) { return res.status(500).json({ ok: false, error: e.message }); }
    }

    // ── Estoque por depósito (para conciliação Bling x ML) ──────────────────────
    if (req.query.action === 'estoques-filial') {
      try {
        const depResp = await fetch('https://api.bling.com.br/Api/v3/depositos?situacao=A&pagina=1&limite=50', { headers });
        const depData = await depResp.json();
        const depositos = depData.data || [];
        const filial = depositos.find(d => d.descricao && (d.descricao.toLowerCase().includes('filial') || d.descricao.toLowerCase().includes('sp')));
        const idDeposito = filial?.id || null;

        // GET /produtos/{id}/estoques — endpoint correto para saldo por depósito
        // Testar com produto conhecido: D-CUBE-PRETO-3X-2P-PRETO (id: 16660295418)
        const prodId = req.query.produtoId || '16660295418';
        const esResp = await fetch(`https://api.bling.com.br/Api/v3/produtos/${prodId}/estoques`, { headers });
        const esData = await esResp.json();

        return res.json({ ok: true, depositos, idDeposito, produtoId: prodId, estoquesProduto: esData });
      } catch (e) {
        return res.status(500).json({ erro: e.message });
      }
    }

    // ── Sincronizar composições de kits via API ──────────────────────────────
    if (req.query.action === 'kits-composicoes') {
      try {
        // Busca apenas kits ativos (tipo=K) — filtro suportado pela API v3 do Bling
        // Se não houver resultados, faz fallback sem filtro de tipo e filtra localmente
        const buscarPaginas = async (url) => {
          const lista = [];
          let pg = 1;
          while (pg <= 50) {
            const r = await fetch(`${url}&pagina=${pg}&limite=100`, { headers });
            if (!r.ok) break;
            const d = await r.json();
            const it = d.data || [];
            if (!it.length) break;
            lista.push(...it);
            if (it.length < 100) break;
            pg++;
            await sleep(350);
          }
          return lista;
        };

        let todos = await buscarPaginas(`https://api.bling.com.br/Api/v3/produtos?situacao=A&tipo=K`);

        // Para cada kit, busca o detalhe para pegar os componentes
        const composicoes = {};
        for (const prod of todos) {
          await sleep(200);
          const detResp = await fetch(`https://api.bling.com.br/Api/v3/produtos/${prod.id}`, { headers });
          if (!detResp.ok) continue;
          const det = (await detResp.json()).data || {};
          const componentes = det.estrutura?.componentes || [];
          if (!componentes.length) continue;

          // Para cada componente, resolve o SKU (pode vir só com id)
          const compsResolvidos = [];
          for (const c of componentes) {
            const compId = c.produto?.id || c.produtoId || c.id;
            const qtd = Number(c.quantidade) || 1;
            // Se o SKU já veio direto
            if (c.produto?.codigo || c.codigo) {
              compsResolvidos.push({ sku: c.produto?.codigo || c.codigo, qtd });
              continue;
            }
            // Busca detalhe do componente para pegar o SKU
            if (compId) {
              await sleep(150);
              const cResp = await fetch(`https://api.bling.com.br/Api/v3/produtos/${compId}`, { headers });
              if (cResp.ok) {
                const cDet = (await cResp.json()).data || {};
                if (cDet.codigo) compsResolvidos.push({ sku: cDet.codigo, qtd });
              }
            }
          }
          if (compsResolvidos.length > 0) {
            composicoes[prod.codigo || det.codigo] = compsResolvidos;
          }
        }

        const total = Object.keys(composicoes).length;
        return res.json({ ok: true, composicoes, total });
      } catch (e) {
        return res.status(500).json({ erro: e.message });
      }
    }

    // ── Kit Full Planner — kits possíveis com estoque atual da Matriz ──────────
    // Retorna: { kits: [{ sku, nome, maxKits, limitante, componentes: [{ sku, nome, qtdPorKit, estoque }] }] }
    if (req.query.action === 'kit-full-planner') {
      // Bling GET com retry em 429
      const blingGet = async (url) => {
        for (let t = 0; t < 4; t++) {
          const r = await fetch(url, { headers });
          if (r.status !== 429) return r;
          await sleep(700 * (t + 1));
        }
        return fetch(url, { headers });
      };
      const step = req.query.step || 'lista';
      try {
        // 1) Lista de kits ativos (tipo=K)
        if (step === 'lista') {
          const kits = [];
          for (let pg = 1; pg <= 20; pg++) {
            const r = await blingGet(`https://api.bling.com.br/Api/v3/produtos?situacao=A&tipo=K&pagina=${pg}&limite=100`);
            if (!r.ok) { if (pg === 1) return res.status(r.status).json({ erro: `Bling ${r.status}` }); break; }
            const it = (await r.json()).data || [];
            kits.push(...it.map(p => ({ id: p.id, sku: p.codigo || '', nome: p.nome || '' })));
            if (it.length < 100) break;
          }
          return res.json({ ok: true, kits });
        }

        // 2) Estrutura de alguns kits (POST { ids: [...] }, até ~6 por chamada)
        if (step === 'detalhes') {
          // aceita { ids: [...] } ou { skus: [...] } (busca o id pelo código)
          const skus = (req.body?.skus || []).slice(0, 10);
          let ids = (req.body?.ids || []).slice(0, 10);
          const naoEncontrados = [];
          if (skus.length) {
            ids = [];
            for (let i = 0; i < skus.length; i += 3) {
              const achados = await Promise.all(skus.slice(i, i + 3).map(async sku => {
                const r = await blingGet(`https://api.bling.com.br/Api/v3/produtos?codigo=${encodeURIComponent(sku)}&limite=5`);
                if (!r.ok) return null;
                const lista = (await r.json()).data || [];
                const p = lista.find(x => String(x.codigo || '').trim().toUpperCase() === sku.trim().toUpperCase());
                return p ? p.id : null;
              }));
              achados.forEach((id, j) => id ? ids.push(id) : naoEncontrados.push(skus[i + j]));
              await sleep(350);
            }
          }
          const out = [];
          for (let i = 0; i < ids.length; i += 3) {
            const parte = await Promise.all(ids.slice(i, i + 3).map(async id => {
              const r = await blingGet(`https://api.bling.com.br/Api/v3/produtos/${id}`);
              if (!r.ok) return { id, erro: `Bling ${r.status}`, componentes: [] };
              const det = (await r.json()).data || {};
              const comps = (det.estrutura?.componentes || []).map(c => ({
                compId: c.produto?.id || c.produtoId || c.id || null,
                sku: c.produto?.codigo || c.codigo || '',
                nome: c.produto?.nome || c.nome || c.descricao || '',
                qtdPorKit: Number(c.quantidade) || 1,
              }));
              return { id, sku: det.codigo || '', nome: det.nome || '', componentes: comps };
            }));
            out.push(...parte);
            if (i + 3 < ids.length) await sleep(350);
          }
          return res.json({ ok: true, kits: out, naoEncontrados });
        }

        // 3) Saldos de estoque + SKU/nome dos componentes (POST { ids: [...] })
        if (step === 'saldos') {
          const ids = [...new Set((req.body?.ids || []).filter(Boolean))];
          // Só o depósito Matriz RS
          const depR = await blingGet('https://api.bling.com.br/Api/v3/depositos?situacao=A&pagina=1&limite=50');
          if (!depR.ok) return res.status(depR.status).json({ erro: `Depósitos Bling ${depR.status}` });
          const depositos = (await depR.json()).data || [];
          const matriz = depositos.find(d => /matriz/i.test(d.descricao || ''));
          if (!matriz) return res.status(400).json({ erro: `Depósito Matriz não encontrado. Depósitos: ${depositos.map(d => d.descricao).join(', ')}` });
          const saldos = {};
          for (let i = 0; i < ids.length; i += 50) {
            const qs = ids.slice(i, i + 50).map(id => `idsProdutos[]=${id}`).join('&');
            const r = await blingGet(`https://api.bling.com.br/Api/v3/estoques/saldos?${qs}`);
            if (!r.ok) return res.status(r.status).json({ erro: `Saldos Bling ${r.status}` });
            for (const s of ((await r.json()).data || [])) {
              const pid = s.produto?.id;
              const dep = (s.depositos || []).find(d => String(d.id) === String(matriz.id));
              if (pid) saldos[pid] = {
                estoque: Number(dep ? (dep.saldoFisico ?? dep.saldoVirtual ?? 0) : 0),
                sku: s.produto?.codigo || '',
              };
            }
            if (i + 50 < ids.length) await sleep(350);
          }
          return res.json({ ok: true, saldos, deposito: matriz.descricao });
        }

        return res.status(400).json({ erro: 'step inválido' });
      } catch (e) {
        return res.status(500).json({ erro: e.message });
      }
    }

    // ── Modo padrão: lista de produtos com custo (comportamento original) ──
    const produtos = [];
    let pagina = 1;
    while (true) {
      let resp;
      for (let t = 0; t < 4; t++) {   // Bling limita ~3 req/s: espera e tenta de novo no 429
        resp = await fetch(`https://api.bling.com.br/Api/v3/produtos?pagina=${pagina}&limite=100&situacao=A`, { headers });
        if (resp.status !== 429) break;
        await sleep(800 * (t + 1));
      }
      if (!resp.ok) {
        const txt = await resp.text();
        return res.status(502).json({ erro: `Bling ${resp.status}`, detalhe: txt.slice(0, 500) });
      }
      const data = await resp.json();
      const items = data.data || [];
      if (!items.length) break;
      produtos.push(...items);
      pagina++;
      if (items.length < 100) break;
      await sleep(350);
    }
    const resultado = produtos
      .filter(p => p.codigo)
      .map(p => ({
        codigo: String(p.codigo).trim(),
        nome: p.nome || "",
        precoCusto: Number(p.precoCusto) || 0,
        id: p.id || null,
        formato: p.formato || null,
      }));
    return res.json({ ok: true, data: resultado, total: resultado.length });
  
  // ── Emitir NF-e complementar de IPI ──────────────────────────────────────
  if (req.query.action === 'emitir-complementar-ipi' && req.method === 'POST') {
    try {
      const body = req.body;
      const { itens, chaveRefOriginal, numeroOriginal, naturezaId } = body;

      if (!itens?.length) return res.status(400).json({ erro: 'Itens obrigatórios' });

      // Busca dados do emitente (Matriz RS) e destinatário (Filial SP) do Firebase
      const configResp = await fetch(`${process.env.FIREBASE_URL}/config_nfe.json`);
      const configNfe = await configResp.json() || {};

      // Monta o payload da NF complementar de IPI para o Bling
      const hoje = new Date().toISOString().split('T')[0];
      const payload = {
        tipo: 1, // NF-e
        finalidade: 3, // complementar
        dataOperacao: hoje,
        naturezaOperacao: { id: Number(naturezaId || 15109513361) },
        contato: {
          id: 16726789250,
          nome: "DIGOO BRASIL IMPORTACAO E DISTRIBUICAO LTDA",
          numeroDocumento: "40981026000344",
          tipoPessoa: "J",
          indicadorIe: 1,
          ie: "157133516113",
          endereco: {
            endereco: "Avenida Paulista",
            numero: "1471",
            complemento: "CONJ 1110 CXPST 9014",
            bairro: "Bela Vista",
            cep: "01311927",
            municipio: "Sao Paulo",
            uf: "SP",
            pais: "Brasil"
          }
        },
        notasReferenciadas: chaveRefOriginal ? [{ chave: chaveRefOriginal }] : [],
        itens: itens.map((it, idx) => ({
          codigo: it.sku,
          descricao: it.descricao || it.produto,
          unidade: 'UN',
          quantidade: it.quantidade,
          valor: 0, // complementar de IPI: valor do produto = 0
          cfop: '6152',
          ncm: String(it.ncm || '').replace(/\D/g, ''),
          ipi: {
            situacaoTributaria: '50', // saída tributada
            aliquota: it.aliquota,
            valor: it.valorIpi,
          },
        })),
        // Emitente e destinatário virão do cadastro do Bling (conta logada = Matriz RS)
      };

      const resp = await fetch('https://api.bling.com.br/Api/v3/nfe', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const respData = await resp.json();
      if (!resp.ok) return res.status(resp.status).json({ erro: respData.error?.description || 'Erro ao criar NF no Bling', detalhe: respData });

      const nfeId = respData.data?.id;
      if (!nfeId) return res.status(500).json({ erro: 'NF criada mas sem ID retornado', raw: respData });

      // Transmitir para SEFAZ
      const envioResp = await fetch(`https://api.bling.com.br/Api/v3/nfe/${nfeId}/enviar`, {
        method: 'POST',
        headers,
      });
      const envioData = await envioResp.json();

      return res.json({
        ok: true,
        nfeId,
        numero: respData.data?.numero || null,
        chaveAcesso: envioData.data?.chaveAcesso || null,
        status: envioData.data?.situacao || null,
        raw: envioData,
      });
    } catch (e) {
      return res.status(500).json({ erro: e.message });
    }
  }

  // ── Preview da NF complementar (só valida, não emite) ────────────────────
  if (req.query.action === 'preview-complementar-ipi') {
    try {
      const { nfId } = req.query;
      if (!nfId) return res.status(400).json({ erro: 'nfId obrigatório' });

      // Busca detalhes da NF original para preencher o preview
      const detResp = await fetch(`https://api.bling.com.br/Api/v3/nfe/${nfId}`, { headers });
      if (!detResp.ok) return res.status(detResp.status).json({ erro: 'NF não encontrada no Bling' });
      const det = await detResp.json();
      const corpo = det.data || {};

      return res.json({
        ok: true,
        numero: corpo.numero,
        chaveAcesso: corpo.chaveAcesso || null,
        dataEmissao: corpo.dataEmissao,
        naturezaOperacao: corpo.naturezaOperacao,
        itens: (corpo.itens || []).map(it => ({
          sku: it.codigo,
          descricao: it.descricao,
          ncm: String(it.classificacaoFiscal || '').replace(/\D/g, ''),
          quantidade: Number(it.quantidade) || 0,
          valorUnit: Number(it.valor) || 0,
        })),
      });
    } catch (e) {
      return res.status(500).json({ erro: e.message });
    }
  }


  // ── Desmembrar kits do Full — extrai componentes via Bling ───────────────
  if (req.query.action === 'desmembrar-kits-full' && req.method === 'POST') {
    try {
      const { itens } = req.body; // [{ sku, descricao, quantidade }]
      if (!itens?.length) return res.status(400).json({ erro: 'Itens obrigatórios' });

      // Processa em lotes de 4 para evitar rate limiting do Bling
      // Com 18 kits × ~2 req cada = ~36 req; em lotes de 4 = 5 lotes sequenciais
      const LOTE = 4;
      const resultadoLists = [];
      for (let i = 0; i < itens.length; i += LOTE) {
        const lote = itens.slice(i, i + LOTE);
        const loteResults = await Promise.all(lote.map(async ({ sku, descricao, quantidade }) => {
        const buscaResp = await fetch(
          `https://api.bling.com.br/Api/v3/produtos?codigo=${encodeURIComponent(sku)}&limite=5`,
          { headers }
        );
        if (!buscaResp.ok) return [{ sku, descricao, quantidade, tipo: 'erro', motivo: `Bling ${buscaResp.status}` }];
        const buscaData = await buscaResp.json();
        const encontrado = (buscaData.data || []).find(p => String(p.codigo || '').trim() === sku.trim()) || (buscaData.data || [])[0];
        if (!encontrado) return [{ sku, descricao, quantidade, tipo: 'nao_encontrado' }];

        const detResp = await fetch(`https://api.bling.com.br/Api/v3/produtos/${encontrado.id}`, { headers });
        if (!detResp.ok) return [{ sku, descricao, quantidade, tipo: 'erro', motivo: `Detalhe ${detResp.status}` }];
        const prod = (await detResp.json()).data || {};
        // estrutura pode ser objeto { componentes: [...] } ou array direto
        const estrutura = Array.isArray(prod.estrutura)
          ? prod.estrutura
          : (prod.estrutura?.componentes || prod.componentes || []);
        const custo = Number(prod.preco || prod.precoCusto || 0);
        const ncm = String(prod.classificacaoFiscal || '').replace(/\D/g, '');

        if (!estrutura.length) {
          return [{ sku, descricao: prod.nome || prod.descricao || descricao, quantidade, custo, ncm, tipo: 'simples', kitOrigem: sku }];
        }

        // Kit — desmembra componentes em paralelo
        const comps = await Promise.all(estrutura.map(async comp => {
          const compId   = comp.produto?.id;
          const compSku  = comp.produto?.codigo || comp.codigo || '';
          const compNome = comp.produto?.nome || comp.descricao || compSku;
          const compQtd  = Number(comp.quantidade || 1) * quantidade;
          // Se não tiver SKU, busca pelo ID
          if (!compSku && compId) {
            const r = await fetch(`https://api.bling.com.br/Api/v3/produtos/${compId}`, { headers });
            const d = r.ok ? ((await r.json()).data || {}) : {};
            return { sku: d.codigo || `id:${compId}`, descricao: d.nome || `id:${compId}`, quantidade: compQtd, custo: 0, ncm: '', tipo: 'componente', kitOrigem: sku, kitDescricao: descricao };
          }
          return { sku: compSku, descricao: compNome, quantidade: compQtd, custo: 0, ncm: '', tipo: 'componente', kitOrigem: sku, kitDescricao: descricao };
        }));
        return comps;
        })); // fim Promise.all do lote
        resultadoLists.push(...loteResults);
      } // fim for lotes

      const resultado = resultadoLists.flat();

      // Agrupa componentes iguais
      const agrupado = {};
      for (const r of resultado) {
        const key = r.sku;
        if (!key) continue;
        const orig = r.kitOrigem ? { kit: r.kitOrigem, qtd: r.quantidade } : null;
        if (agrupado[key]) {
          agrupado[key].quantidade += r.quantidade;
          if (r.kitOrigem) agrupado[key].kitsOrigem.push(r.kitOrigem);
          if (orig) agrupado[key].origens.push(orig);
        } else {
          agrupado[key] = { ...r, kitsOrigem: r.kitOrigem ? [r.kitOrigem] : [], origens: orig ? [orig] : [] };
        }
      }

      return res.json({ ok: true, itens: Object.values(agrupado) });
    } catch (e) {
      return res.status(500).json({ erro: e.message, stack: e.stack?.slice(0, 500) });
    }
  }

  // ── Ajuste Filial: busca estrutura de um kit no Bling (1 kit por chamada) ─
  // Frontend chama N vezes em paralelo, evitando timeout da Vercel
  if (req.query.action === 'estrutura-kit' && req.query.sku) {
    try {
      const sku = req.query.sku.trim();
      // Busca produto
      const buscaR = await fetch(`https://api.bling.com.br/Api/v3/produtos?codigo=${encodeURIComponent(sku)}&limite=5`, { headers });
      if (!buscaR.ok) return res.status(buscaR.status).json({ erro: `Bling ${buscaR.status}` });
      const buscaD = await buscaR.json();
      const enc = (buscaD.data || []).find(p => String(p.codigo || '').trim() === sku) || (buscaD.data || [])[0];
      if (!enc) return res.json({ ok: true, sku, tipo: 'nao_encontrado', componentes: [] });

      const detR = await fetch(`https://api.bling.com.br/Api/v3/produtos/${enc.id}`, { headers });
      if (!detR.ok) return res.status(detR.status).json({ erro: `Detalhe ${detR.status}` });
      const prodRaw = await detR.json();
      const prod = prodRaw.data || {};
      // A estrutura pode vir em prod.estrutura.componentes ou prod.componentes
      // Retorna raw para debug se query debug=1
      if (req.query.debug) return res.json({ ok: true, sku, keys: Object.keys(prod), estrutura: prod.estrutura, componentes: prod.componentes, raw: prod });

      const estruturaComps = prod.estrutura?.componentes || prod.componentes || [];

      if (estruturaComps.length === 0) {
        // Produto simples — retorna ele mesmo como componente
        return res.json({ ok: true, sku, tipo: 'simples', componentes: [{ sku: prod.codigo || sku, nome: prod.nome || sku, qtdPorKit: 1 }] });
      }

      // Busca SKU e nome de cada componente em paralelo
      // comp pode ter: comp.produto.id, comp.produto.codigo, comp.produto.nome, comp.quantidade
      const compsDetalhados = await Promise.all(
        estruturaComps.map(async comp => {
          const compId   = comp.produto?.id;
          const compSku  = comp.produto?.codigo || comp.codigo || '';
          const compNome = comp.produto?.nome || comp.nome || compSku;
          const compQtd  = Number(comp.quantidade || 1);
          // Se já veio o SKU no componente, não precisa buscar novamente
          if (compSku) {
            return { sku: compSku, nome: compNome, qtdPorKit: compQtd };
          }
          // Se só tem ID, busca detalhe
          if (compId) {
            const r = await fetch(`https://api.bling.com.br/Api/v3/produtos/${compId}`, { headers });
            const d = r.ok ? ((await r.json()).data || {}) : {};
            return { sku: d.codigo || `id:${compId}`, nome: d.nome || d.codigo || `id:${compId}`, qtdPorKit: compQtd };
          }
          return null;
        })
      );

      return res.json({ ok: true, sku, tipo: 'kit', componentes: compsDetalhados.filter(Boolean) });
    } catch (e) {
      return res.status(500).json({ erro: e.message });
    }
  }

  // ── Emitir NF de Transferência Full ──────────────────────────────────────
  if (req.query.action === 'emitir-nf-transferencia' && req.method === 'POST') {
    try {
      const { itens, naturezaId, cnpjFilial } = req.body;
      if (!itens?.length) return res.status(400).json({ erro: 'Itens obrigatórios' });

      const payload = {
        tipo: 1,
        finalidade: 1, // normal
        naturezaOperacao: { id: naturezaId || 15109130797 },
        itens: itens.map(it => ({
          codigo: it.sku,
          descricao: it.descricao,
          unidade: 'UN',
          quantidade: it.quantidade,
          valor: Number(it.custo || 0),
          cfop: '6152',
          ncm: String(it.ncm || '').replace(/\D/g, ''),
        })),
      };

      const resp = await fetch('https://api.bling.com.br/Api/v3/nfe', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const respData = await resp.json();
      if (!resp.ok) return res.status(resp.status).json({ erro: respData.error?.description || 'Erro ao criar NF', detalhe: respData });

      const nfeId = respData.data?.id;
      if (!nfeId) return res.status(500).json({ erro: 'NF criada sem ID', raw: respData });

      // Transmite para SEFAZ
      const envioResp = await fetch(`https://api.bling.com.br/Api/v3/nfe/${nfeId}/enviar`, { method: 'POST', headers });
      const envioData = await envioResp.json();

      return res.json({
        ok: true,
        nfeId,
        numero: respData.data?.numero || null,
        chaveAcesso: envioData.data?.chaveAcesso || null,
        status: envioData.data?.situacao || null,
      });
    } catch (e) {
      return res.status(500).json({ erro: e.message });
    }
  }


  // ── Extrai SKUs do PDF do ML Full via Claude API ────────────────────────
  if (req.query.action === 'extrair-pdf-full' && req.method === 'POST') {
    try {
      const { pdfBase64 } = req.body;
      if (!pdfBase64) return res.status(400).json({ erro: 'PDF base64 obrigatório' });

      const claudeResp = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': process.env.ANTHROPIC_API_KEY,
          'anthropic-version': '2023-06-01', "x-ops-funcao": "full-extrair-pdf",
        },
        body: JSON.stringify({
          model: 'claude-sonnet-4-6',
          max_tokens: 1000,
          messages: [{
            role: 'user',
            content: [
              { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdfBase64 } },
              { type: 'text', text: 'Extrai todos os SKUs e quantidades desta lista de produtos do ML Full. Retorna APENAS um JSON puro, sem markdown, no formato: [{"sku":"SKU-AQUI","descricao":"...","quantidade":38}]. Usa o campo SKU do documento. Não inclua nada além do JSON.' }
            ]
          }]
        })
      });

      const claudeData = await claudeResp.json();
      if (!claudeResp.ok) return res.status(500).json({ erro: 'Erro Claude API', detalhe: claudeData });

      const texto = claudeData.content?.[0]?.text || '[]';
      const clean = texto.replace(/```json|```/g, '').trim();
      const itens = JSON.parse(clean);

      return res.json({ ok: true, itens });
    } catch (e) {
      return res.status(500).json({ erro: e.message });
    }
  }

  
  // ── Extrair SKUs do PDF do ML Full via Claude API ─────────────────────────
  if (req.query.action === 'extrair-pdf-full' && req.method === 'POST') {
    try {
      const { pdfBase64 } = req.body;
      if (!pdfBase64) return res.status(400).json({ erro: 'pdfBase64 obrigatório' });

      const claudeResp = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': process.env.ANTHROPIC_API_KEY,
          'anthropic-version': '2023-06-01', "x-ops-funcao": "full-extrair-pdf",
        },
        body: JSON.stringify({
          model: 'claude-sonnet-4-6',
          max_tokens: 2000,
          messages: [{
            role: 'user',
            content: [
              {
                type: 'document',
                source: { type: 'base64', media_type: 'application/pdf', data: pdfBase64 }
              },
              {
                type: 'text',
                text: 'Extrai todos os SKUs e quantidades desta lista de produtos do ML Full (instruções de preparação de envio). Retorna APENAS um JSON puro sem markdown no formato: [{"sku":"SKU-AQUI","descricao":"nome do produto","quantidade":38}]. Usa o campo SKU do documento (ex: WC-HDC-PRETO, COSMIQ-REV-PRETO). Não inclua nada além do JSON array.'
              }
            ]
          }]
        })
      });

      if (!claudeResp.ok) {
        const err = await claudeResp.text();
        return res.status(claudeResp.status).json({ erro: 'Erro Claude API: ' + err.slice(0, 200) });
      }

      const claudeData = await claudeResp.json();
      const texto = claudeData.content?.[0]?.text || '[]';
      const clean = texto.replace(/```json|```/g, '').trim();
      const itens = JSON.parse(clean);

      return res.json({ ok: true, itens });
    } catch (e) {
      return res.status(500).json({ erro: e.message });
    }
  }

  // ── Próximo número disponível NF-e ────────────────────────────────────────
  if (req.query.action === 'proximo-numero-nfe') {
    try {
      const tokenResp = await fetch(`${process.env.FIREBASE_URL}/bling_token.json`);
      const tokenData = await tokenResp.json();
      const accessToken = tokenData?.access_token;
      if (!accessToken) return res.status(500).json({ erro: 'Token Bling não disponível' });
      const headers = { 'Authorization': `Bearer ${accessToken}`, 'Accept': 'application/json' };

      // Busca as últimas 100 NFs ordenadas por número decrescente
      let maiorNumero = 0;
      for (let pagina = 1; pagina <= 3; pagina++) {
        const resp = await fetch(`https://api.bling.com.br/Api/v3/nfe?pagina=${pagina}&limite=100`, { headers });
        if (!resp.ok) break;
        const data = await resp.json();
        const nfs = data?.data || [];
        if (!nfs.length) break;
        nfs.forEach(nf => {
          const num = parseInt(nf.numero || '0', 10);
          if (num > maiorNumero) maiorNumero = num;
        });
        // Se já achou notas com número alto o suficiente, para
        if (nfs.length < 100) break;
      }
      return res.json({ ok: true, proximoNumero: String(maiorNumero + 1).padStart(6, '0') });
    } catch (e) {
      return res.status(500).json({ erro: e.message });
    }
  }

  } catch (e) {
  // ── Emitir NF-e de Entrada de Importação via DUIMP ────────────────────────
  if (req.query.action === 'emitir-nf-importacao' && req.method === 'POST') {
    try {
      const { itens, duimp, exportador, dataEmissao, frete, seguro, siscomex, icmsAliquota, infComplementar } = req.body || {};
      if (!itens?.length) return res.status(400).json({ erro: 'Itens obrigatórios' });

      const dataOp = dataEmissao || new Date().toISOString().split('T')[0];

      const payload = {
        tipo: 1,
        finalidade: 1,
        dataOperacao: dataOp,
        naturezaOperacao: { id: 15109130797 },
        contato: {
          nome: exportador?.nome || 'EXPORTADOR EXTERIOR',
          numeroDocumento: exportador?.tin || '',
          tipoPessoa: 'J',
          indicadorIe: 9,
          endereco: {
            endereco: exportador?.endereco || 'EXTERIOR',
            numero: 'SN',
            bairro: 'NAO INFORMADO',
            cep: '00000000',
            municipio: exportador?.cidade || 'EXTERIOR',
            uf: 'EX',
            pais: exportador?.pais || 'China, República Popular',
            codigoPais: exportador?.codigoPais || '1058'
          }
        },
        frete: Number(frete || 0),
        seguro: Number(seguro || 0),
        outrasDespesas: Number(siscomex || 0),
        itens: itens.map((it, idx) => {
          const baseIcms = Number(it.baseIcms || it.vmle || 0);
          const aliqIcms = Number(icmsAliquota || it.icmsAliquota || 17.5);
          const valorIcms = Math.round(baseIcms * (aliqIcms / 100) * 100) / 100;
          return {
            codigo: it.sku || String(idx + 1),
            descricao: it.descricao || '',
            unidade: 'UN',
            ncm: String(it.ncm || '').replace(/\D/g, ''),
            quantidade: Number(it.quantidade),
            valor: Number(it.valorUnitario || 0),
            cfop: '3102',
            icms: {
              situacaoTributaria: '900',
              baseCalculo: baseIcms,
              aliquota: aliqIcms,
              valor: valorIcms,
              origemMercadoria: 8,
            },
            ...(it.valorII > 0 ? { ii: { baseCalculo: Number(it.vmle||0), despesasAduaneiras: 0, valor: Number(it.valorII), iof: 0 } } : {}),
            ipi: it.valorIPI > 0
              ? { situacaoTributaria: '50', aliquota: Number(it.aliqIPI||0), valor: Number(it.valorIPI||0) }
              : { situacaoTributaria: '53', aliquota: 0, valor: 0 },
            pis: { situacaoTributaria: '70', baseCalculo: Number(it.basePIS||it.vmle||0), aliquota: Number(it.aliqPIS||0), valor: Number(it.valorPIS||0) },
            cofins: { situacaoTributaria: '70', baseCalculo: Number(it.baseCOFINS||it.vmle||0), aliquota: Number(it.aliqCOFINS||0), valor: Number(it.valorCOFINS||0) },
          };
        }),
        informacoesAdicionais: infComplementar || `Conforme DUIMP Nr. ${duimp?.numero || ''} registrada em ${dataOp}, desembaracada em ${dataOp}. Os valores de PIS e COFINS na NF-e de entrada foram: PIS R$ ${itens.reduce((s,i) => s + Number(i.valorPIS||0), 0).toFixed(2)} COFINS R$ ${itens.reduce((s,i) => s + Number(i.valorCOFINS||0), 0).toFixed(2)}, a taxa SISCOMEX foi de R$ ${Number(siscomex||0).toFixed(2)}. Nao houve multas no curso do despacho aduaneiro.`,
      };

      console.log('[nf-importacao] payload:', JSON.stringify(payload).slice(0, 500));

      const resp = await fetch('https://api.bling.com.br/Api/v3/nfe', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const respData = await resp.json();
      if (!resp.ok) return res.status(resp.status).json({ erro: respData.error?.description || 'Erro ao criar NF no Bling', detalhe: respData });

      const nfeId = respData.data?.id;
      if (!nfeId) return res.status(500).json({ erro: 'NF criada mas sem ID retornado', raw: respData });

      const envioResp = await fetch(`https://api.bling.com.br/Api/v3/nfe/${nfeId}/enviar`, { method: 'POST', headers });
      const envioData = await envioResp.json();

      return res.json({ ok: true, nfeId, numero: respData.data?.numero || null, chaveAcesso: envioData.data?.chaveAcesso || null, status: envioData.data?.situacao || null, raw: envioData });
    } catch(e) { return res.status(500).json({ erro: e.message }); }
  }

  // ── Parsear JSON da DUIMP ──────────────────────────────────────────────────
  if (req.query.action === 'parsear-duimp' && req.method === 'POST') {
    try {
      const duimp = req.body || {};
      const eg = duimp.extratoGeral || {};
      const ei = duimp.extratoItens || [];

      // Formato real: tributo.tributo.codigo + tributo.valorDevido + tributo.valorBaseCalculo + tributo.valorAliquota
      const getTribFromList = (tributos, codigo) => {
        const t = (tributos || []).find(x => String(x.tributo?.codigo || x.codigo || '') === String(codigo));
        if (!t) return { valor: 0, aliquota: 0, base: 0 };
        return {
          valor:    Number(t.valorDevido || t.valorARecolher || 0),
          aliquota: Number(t.valorAliquota || t.aliquota || 0),
          base:     Number(t.valorBaseCalculo || t.baseCalculo || 0),
        };
      };

      // SISCOMEX nos tributos gerais (código 16 ou descrição)
      let siscomex = 0;
      (eg.listaTributos || []).forEach(t => {
        const cod = String(t.tributo?.codigo || t.codigo || '');
        const desc = (t.tributo?.descricao || t.descricao || '').toUpperCase();
        if (cod === '16' || desc.includes('SISCOMEX')) siscomex = Number(t.valorDevido || t.valorARecolher || 0);
      });

      // Exportador do primeiro item
      const primeiroItem = ei[0] || {};
      const exportadorNome = primeiroItem.exportadorNome || primeiroItem.fabricanteCodigo || '';

      const resultado = {
        numero: eg.numeroDuimp || '',
        dataRegistro: eg.dataRegistro ? new Date(eg.dataRegistro).toISOString().split('T')[0] : new Date().toISOString().split('T')[0],
        importador: {
          cnpj: eg.identificacao?.cpfCnpj?.codigo || eg.identificacao?.numero || '',
          nome: eg.identificacao?.cpfCnpj?.descricao || eg.identificacao?.nome || 'DIGOO BRASIL IMPORTACAO E DISTRIBUICAO LTDA'
        },
        paisProcedencia: eg.paisProcedencia?.descricao || '',
        vmleTotal: Number(eg.vmleReal || eg.totalVmle || 0),
        frete: Number(eg.cargaValorFreteTotalReal || eg.carga?.totalFreteReal || eg.valorFrete || 0),
        seguro: Number(eg.seguroValorMoedaReal || eg.valorSeguro || 0),
        siscomex,
        exportador: {
          nome: exportadorNome,
          pais: eg.paisProcedencia?.descricao || 'China, República Popular',
          codigoPais: '1058',
        },
        itens: ei.map(item => {
          const tributos = item.tributosCalculados || [];
          const ii     = getTribFromList(tributos, '1');
          const ipi    = getTribFromList(tributos, '2');
          const pis    = getTribFromList(tributos, '6');
          const cofins = getTribFromList(tributos, '7');
          const vmle = Number(item.vmle || item.valorVmle || 0);
          const qtd  = Number(item.quantidadeComercial || 1);
          const ncm  = (item.ncm?.codigo || item.codigoNcm || '').replace(/\D/g, '');
          const descricao = (item.produto?.denominacao || item.produto?.descricao || item.descricaoMercadoria || '').trim();
          return {
            numeroItem: item.numeroItem || '',
            ncm,
            descricao: descricao.slice(0, 120),
            descricaoCompleta: descricao.slice(0, 500),
            quantidade: qtd,
            unidade: item.unidadeComercial?.codigo || 'UN',
            vmle,
            valorUnitario: qtd > 0 ? Math.round((vmle/qtd)*10000)/10000 : 0,
            exportador: item.exportadorNome || exportadorNome,
            valorII: ii.valor,   aliqII: ii.aliquota,   baseII: ii.base,
            valorIPI: ipi.valor, aliqIPI: ipi.aliquota, baseIPI: ipi.base,
            valorPIS: pis.valor, aliqPIS: pis.aliquota, basePIS: pis.base || vmle,
            valorCOFINS: cofins.valor, aliqCOFINS: cofins.aliquota, baseCOFINS: cofins.base || vmle,
            icmsAliquota: 17.5,
            baseIcms: 0, // calculado no frontend
            sku: '',
          };
        }),
      };
      return res.json({ ok: true, resultado });
    } catch(e) { return res.status(500).json({ erro: e.message }); }
  }

    return res.status(500).json({ error: e.message });
  }
}


