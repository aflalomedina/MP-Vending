// ===== Base de dados histórica (Cloudflare D1, binding "DB") =====
// Guarda o detalhe que a KV não consegue guardar/consultar: cada venda (linha a linha) e leituras periódicas
// do estado das máquinas (online, copos, cofre). Tudo é idempotente (INSERT OR IGNORE com chave natural),
// por isso pode correr várias vezes sobre o mesmo dia ou voltar a importar o mesmo ficheiro sem duplicar.
// Se o binding "DB" não existir (D1 ainda não criada) todas as funções ficam inativas e o resto do site continua igual.

const ESQUEMA = [
  `CREATE TABLE IF NOT EXISTS vendas (
    chave TEXT PRIMARY KEY, data TEXT NOT NULL, hora INTEGER, sale_at TEXT, maquina TEXT, produto TEXT, produto_canon TEXT,
    valor REAL, qtd INTEGER, pagamento TEXT, origem TEXT, criado_em TEXT)`,
  `CREATE INDEX IF NOT EXISTS idx_vendas_data ON vendas(data)`,
  `CREATE INDEX IF NOT EXISTS idx_vendas_maquina ON vendas(maquina, data)`,
  `CREATE INDEX IF NOT EXISTS idx_vendas_produto ON vendas(produto_canon, data)`,
  `CREATE TABLE IF NOT EXISTS leituras (
    ts TEXT NOT NULL, data TEXT NOT NULL, maquina TEXT NOT NULL, tipo TEXT NOT NULL, valor REAL,
    PRIMARY KEY (ts, maquina, tipo))`,
  `CREATE INDEX IF NOT EXISTS idx_leituras_maq ON leituras(maquina, tipo, data)`,
];
let esquemaPronto = false;

export const dadosAtivos = (env) => !!(env && env.DB);

async function garantirEsquema(env) {
  if (esquemaPronto) return;
  await env.DB.batch(ESQUEMA.map((s) => env.DB.prepare(s)));
  esquemaPronto = true;
}

function parteLisboa(d) {
  const p = {};
  new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Lisbon", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(d).forEach((x) => { p[x.type] = x.value; });
  return { data: `${p.year}-${p.month}-${p.day}`, hora: Number(p.hour) };
}
// "sale_at" sem fuso já é hora de Portugal; com fuso converte-se para Lisboa
export function dataHoraVenda(saleAt) {
  const str = String(saleAt == null ? "" : saleAt).trim();
  const m = str.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::\d{2})?(?:\.\d+)?\s*(Z|[+-]\d{2}:?\d{2})?$/i);
  if (m && !m[4]) return { data: m[1], hora: Number(m[2]) };
  const d = new Date(str);
  if (!isNaN(d)) return parteLisboa(d);
  const so = str.match(/^(\d{4}-\d{2}-\d{2})/);
  return so ? { data: so[1], hora: null } : null;
}

// instante normalizado (UTC) para a chave: o mesmo momento escrito com +01:00 ou Z gera a mesma chave
function instante(saleAt) {
  const str = String(saleAt == null ? "" : saleAt).trim();
  if (/(Z|[+-]\d{2}:?\d{2})$/i.test(str)) { const d = new Date(str); if (!isNaN(d)) return d.toISOString().slice(0, 16); }
  return str.replace("T", " ").slice(0, 16);
}

// linhas: objetos { sale_at, maquina, produto, valor, qtd, pagamento } (já normalizados)
// 8 linhas por instrução (limite de 100 parâmetros do D1) e poucas chamadas por pedido
export async function gravarVendas(env, linhas, { origem = "metabase", canon = (x) => x } = {}) {
  if (!dadosAtivos(env) || !linhas.length) return { gravadas: 0 };
  await garantirEsquema(env);
  const vistos = {}, agora = new Date().toISOString(), regs = [];
  for (const l of linhas) {
    const dh = dataHoraVenda(l.sale_at || l.data);
    if (!dh) continue;
    const base = [l.maquina || "", instante(l.sale_at || l.data), l.produto || "", (Number(l.valor) || 0).toFixed(2), l.pagamento || "", Number(l.qtd) || 1].join("|");
    const n = Number(l.seq) > 0 ? Number(l.seq) : (vistos[base] = (vistos[base] || 0) + 1); // seq: ordem da repetição no ficheiro inteiro (importação em lotes)
    regs.push([`${base}|${n}`, dh.data, dh.hora, String(l.sale_at || l.data || ""), l.maquina || "", l.produto || "", l.produto ? canon(l.produto) : "", Number(l.valor) || 0, Number(l.qtd) || 1, String(l.pagamento || ""), origem, agora]);
  }
  const COLS = "chave,data,hora,sale_at,maquina,produto,produto_canon,valor,qtd,pagamento,origem,criado_em";
  const stmts = [];
  for (let i = 0; i < regs.length; i += 8) {
    const g = regs.slice(i, i + 8);
    stmts.push(env.DB.prepare(`INSERT OR IGNORE INTO vendas (${COLS}) VALUES ${g.map(() => "(?,?,?,?,?,?,?,?,?,?,?,?)").join(",")}`).bind(...g.flat()));
  }
  let gravadas = 0;
  for (let i = 0; i < stmts.length; i += 50) {
    const r = await env.DB.batch(stmts.slice(i, i + 50));
    for (const x of r) gravadas += (x.meta && x.meta.changes) || 0;
  }
  return { gravadas, recebidas: regs.length };
}

// linhas do card vendas-diarias (objetos) → formato da tabela
export function linhasDeMetabase(rows) {
  return rows.filter((r) => r.MATRICULA_MAQUINA).map((r) => ({
    sale_at: r.sale_at, maquina: r.MATRICULA_MAQUINA, produto: r.NOME_PRODUTO || "", valor: r.value, qtd: r.count, pagamento: r.id == null ? "" : String(r.id),
  }));
}

// leituras: [{ maquina, tipo: "online"|"copos"|"cofre", valor }]
export async function gravarLeituras(env, leituras) {
  if (!dadosAtivos(env) || !leituras.length) return { gravadas: 0 };
  await garantirEsquema(env);
  const ts = new Date().toISOString().slice(0, 16) + ":00Z";
  const data = parteLisboa(new Date()).data;
  const stmts = leituras.map((l) => env.DB.prepare(`INSERT OR IGNORE INTO leituras (ts,data,maquina,tipo,valor) VALUES (?,?,?,?,?)`).bind(ts, data, l.maquina, l.tipo, Number(l.valor)));
  let gravadas = 0;
  for (let i = 0; i < stmts.length; i += 80) for (const x of await env.DB.batch(stmts.slice(i, i + 80))) gravadas += (x.meta && x.meta.changes) || 0;
  return { gravadas };
}

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const csvCel = (v) => { const s = v == null ? "" : String(v); return /[",;\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
export async function executarSelect(env, q, limite = 5000) {
  q = String(q || "").trim().replace(/;+\s*$/, "");
  if (!/^(select|with)\b/i.test(q) || PROIBIDO.test(q) || q.includes(";")) throw new Error("Só são aceites consultas SELECT.");
  await garantirEsquema(env);
  return (await env.DB.prepare(`SELECT * FROM (${q}) LIMIT ${limite}`).all()).results;
}
const PROIBIDO = /\b(insert|update|delete|drop|alter|create|replace|pragma|attach|detach|vacuum|reindex)\b/i;

// /api/dados/…  (protegido pela password do admin)
//   GET  estado                       → { ativo, vendas:{n,de,ate}, leituras:{n} }
//   GET  vendas?de=&ate=&maquina=&formato=csv|json   → vendas (máx. 50 000)
//   GET  consulta?q=SELECT…&formato=csv|json         → consulta só de leitura (máx. 5 000 linhas)
//   POST importar { origem, canon?, linhas:[{sale_at,maquina,produto,valor,qtd,pagamento}] } → grava (idempotente)
export async function handleDados(request, env, { canon } = {}) {
  const url = new URL(request.url);
  const caminho = url.pathname.replace(/^\/api\/dados\/?/, "");
  if (!dadosAtivos(env)) return json({ ativo: false, erro: "Base de dados D1 ainda não ligada (binding DB em falta)." }, caminho === "estado" ? 200 : 503);
  await garantirEsquema(env);
  if (caminho === "estado" && request.method === "GET") {
    const v = await env.DB.prepare(`SELECT COUNT(*) n, MIN(data) de, MAX(data) ate FROM vendas`).first();
    const l = await env.DB.prepare(`SELECT COUNT(*) n, MIN(data) de, MAX(data) ate FROM leituras`).first();
    return json({ ativo: true, vendas: v, leituras: l });
  }
  let rows, formato = url.searchParams.get("formato") || "json";
  if (caminho === "vendas" && request.method === "GET") {
    const w = [], b = [];
    const de = url.searchParams.get("de"), ate = url.searchParams.get("ate"), maq = url.searchParams.get("maquina");
    if (de) { w.push("data >= ?"); b.push(de); }
    if (ate) { w.push("data <= ?"); b.push(ate); }
    if (maq) { w.push("maquina = ?"); b.push(maq); }
    rows = (await env.DB.prepare(`SELECT data,hora,sale_at,maquina,produto,produto_canon,valor,qtd,pagamento,origem FROM vendas ${w.length ? "WHERE " + w.join(" AND ") : ""} ORDER BY sale_at LIMIT 50000`).bind(...b).all()).results;
  } else if (caminho === "consulta" && request.method === "GET") {
    const q = String(url.searchParams.get("q") || "").trim().replace(/;+\s*$/, "");
    if (!/^(select|with)\b/i.test(q) || PROIBIDO.test(q) || q.includes(";")) return json({ erro: "Só são aceites consultas SELECT." }, 400);
    try { rows = (await env.DB.prepare(`SELECT * FROM (${q}) LIMIT 5000`).all()).results; }
    catch (err) { return json({ erro: String(err.message || err) }, 400); }
  } else if (caminho === "importar" && request.method === "POST") {
    let p; try { p = await request.json(); } catch { return json({ erro: "JSON inválido" }, 400); }
    if (!p || !Array.isArray(p.linhas) || p.linhas.length > 600) return json({ erro: "Esperado { linhas: [...] } com até 600 linhas" }, 400);
    return json({ ok: true, ...(await gravarVendas(env, p.linhas, { origem: String(p.origem || "importação").slice(0, 40), canon: canon || ((x) => x) })) });
  } else return json({ erro: "Rota desconhecida" }, 404);
  if (formato === "csv") {
    const cols = rows.length ? Object.keys(rows[0]) : [];
    const corpo = "﻿" + [cols.join(";"), ...rows.map((r) => cols.map((c) => csvCel(r[c])).join(";"))].join("\r\n");
    return new Response(corpo, { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="mp-vending-${caminho}.csv"`, "Cache-Control": "no-store" } });
  }
  return json({ linhas: rows.length, dados: rows });
}
