// ===== Monitor automático de máquinas (cron de 30 em 30 min) =====
// Deteta máquinas que deixaram de vender (ou vendem muito abaixo do normal) e abre um ticket "alerta automático"
// (com email, se o Resend estiver configurado). O "normal" de cada máquina vem do histórico diário guardado na KV
// (snapshot:<data>): mediana dos últimos dias da mesma semana e distribuição média das vendas ao longo do dia.
//   Regra 1 — silêncio: nº de vendas esperado desde a última venda (ou desde o início do dia) >= LIMITE_SILENCIO
//             (≈ 3 % de probabilidade de ser acaso) e pelo menos MIN_SILENCIO_MIN minutos sem vender.
//   Regra 2 — faturação baixa: depois das 14h, menos de 35 % do esperado até agora (esperado >= 6 €).
// Salvaguardas: só entre as 10h e as 20h30 de Lisboa; no máximo 1 alerta por máquina por dia; se muitas máquinas
// disparam ao mesmo tempo (falha de dados/Spotside, feriado) abre um único alerta geral em vez de dezenas.
import { criarTicketAutomatico } from "./tickets.js";
import { garantirTarefasCofre } from "./equipa.js";

const CFG = {
  horaIni: 10 * 60, horaFim: 20 * 60 + 30,
  limiteSilencio: 3.5, minSilencioMin: 90,
  baixaDepoisDe: 14 * 60, baixaRacio: 0.35, baixaEsperadoMin: 6,
  minVendasDia: 6,        // máquinas que vendem menos que isto por dia (típico) não são monitorizadas
  minAmostras: 3,         // dias comparáveis precisos para haver "normal"
  fracGeral: 0.6, minGeral: 4,
};
const EXCLUIDAS = new Set(["005", "022"]);

export function lisboaAgora(d = new Date()) {
  const p = {};
  new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Lisbon", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23" })
    .formatToParts(d).forEach((x) => { p[x.type] = x.value; });
  return { data: `${p.year}-${p.month}-${p.day}`, min: Number(p.hour) * 60 + Number(p.minute), dow: p.weekday };
}
function diaSemana(data) { return new Date(data + "T12:00:00Z").getUTCDay(); }
function mediana(a) { const s = [...a].sort((x, y) => x - y), n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : 0; }

// minutos desde a meia-noite (Lisboa) de uma venda; sale_at sem fuso já é hora de Portugal
export function minutoDaVenda(saleAt, data) {
  const str = String(saleAt == null ? "" : saleAt).trim();
  const m = str.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::\d{2})?(?:\.\d+)?\s*(Z|[+-]\d{2}:?\d{2})?$/i);
  if (m && !m[4]) return m[1] === data ? Number(m[2]) * 60 + Number(m[3]) : null;
  const d = new Date(str);
  if (isNaN(d)) return null;
  const l = lisboaAgora(d);
  return l.data === data ? l.min : null;
}

// "normal" de cada máquina e perfil horário, a partir dos snapshots (objeto data -> resumo do dia)
export function calcularBase(snapshots, hoje) {
  const datas = Object.keys(snapshots).filter((d) => d < hoje).sort();
  const dow = diaSemana(hoje);
  const iguais = datas.filter((d) => diaSemana(d) === dow).slice(-8);
  const maquinas = {};
  const todas = new Set();
  for (const d of iguais) for (const m of Object.keys(snapshots[d].porMaquina || {})) todas.add(m);
  for (const m of todas) {
    if (EXCLUIDAS.has(m)) continue;
    const R = [], Q = [];
    for (const d of iguais) {
      const s = snapshots[d];
      if (!s.porMaquinaProduto) continue; // sem detalhe por produto não há nº de vendas fiável
      R.push(Number((s.porMaquina || {})[m]) || 0);
      Q.push(Object.values(s.porMaquinaProduto[m] || {}).reduce((a, b) => a + (Number(b) || 0), 0));
    }
    const ativos = Q.filter((q) => q > 0).length;
    if (Q.length >= CFG.minAmostras && ativos >= CFG.minAmostras) maquinas[m] = { receita: mediana(R), qtd: mediana(Q), amostras: Q.length };
  }
  const perfil = new Array(24).fill(0);
  let n = 0;
  for (const d of datas.slice(-30)) {
    const ph = snapshots[d].porHora; if (!ph) continue;
    const tot = Object.values(ph).reduce((a, b) => a + (Number(b) || 0), 0); if (tot <= 0) continue;
    for (let h = 0; h < 24; h++) perfil[h] += (Number(ph[h]) || 0) / tot;
    n++;
  }
  if (!n) return null;
  for (let h = 0; h < 24; h++) perfil[h] /= n;
  return { maquinas, perfil };
}

// fração do dia de vendas (0–1) já decorrida às `min` minutos
export function fracaoDia(perfil, min) {
  let f = 0; const h = Math.floor(min / 60);
  for (let i = 0; i < h && i < 24; i++) f += perfil[i];
  if (h < 24) f += perfil[h] * ((min % 60) / 60);
  return f;
}

// linhas = linhas do card vendas-diarias (já em objetos); online = { matricula: true/false } ou null
export function analisar({ linhas, online, base, agora }) {
  const F = (m) => fracaoDia(base.perfil, m);
  const ult = {}, receita = {};
  for (const r of linhas) {
    const mat = r.MATRICULA_MAQUINA; if (!mat) continue;
    const v = Number(r.value) || 0;
    const min = minutoDaVenda(r.sale_at, agora.data); if (min == null) continue;
    if (v > 0 && (ult[mat] == null || min > ult[mat])) ult[mat] = min;
    receita[mat] = (receita[mat] || 0) + v;
  }
  const monitorizadas = Object.entries(base.maquinas).filter(([, b]) => b.qtd >= CFG.minVendasDia);
  const alertas = [];
  for (const [mat, b] of monitorizadas) {
    const estado = online ? online[mat] : undefined;
    const fAgora = F(agora.min);
    const desde = ult[mat] != null ? ult[mat] : 0;
    const esperadoVendas = b.qtd * Math.max(0, fAgora - F(desde));
    const parado = agora.min - (ult[mat] != null ? ult[mat] : 0);
    const fmt = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
    if (esperadoVendas >= CFG.limiteSilencio && (ult[mat] == null || parado >= CFG.minSilencioMin)) {
      alertas.push({ maquina: mat, regra: "silencio", online: estado,
        texto: `Máquina ${mat}${estado === false ? " (offline)" : estado === true ? " (online)" : ""} sem vendas ${ult[mat] != null ? `desde as ${fmt(ult[mat])} (há ${Math.floor(parado / 60)}h${String(parado % 60).padStart(2, "0")})` : "hoje"}; era de esperar cerca de ${Math.round(esperadoVendas)} vendas neste período. Confirmar o estado da máquina (leitor de cartões, moedas, ligação, avaria).` });
      continue;
    }
    const esperadoRec = b.receita * fAgora;
    if (agora.min >= CFG.baixaDepoisDe && esperadoRec >= CFG.baixaEsperadoMin && (receita[mat] || 0) < CFG.baixaRacio * esperadoRec) {
      alertas.push({ maquina: mat, regra: "baixa", online: estado,
        texto: `Máquina ${mat}: faturação de hoje ${(receita[mat] || 0).toFixed(2)} € contra cerca de ${esperadoRec.toFixed(2)} € esperados a esta hora (${Math.round(((receita[mat] || 0) / esperadoRec) * 100)} %). Confirmar se a máquina está a vender normalmente.` });
    }
  }
  // sinal de falha geral (dados parados, feriado…): muitas máquinas disparam ao mesmo tempo
  const geral = alertas.length >= Math.max(CFG.minGeral, Math.ceil(CFG.fracGeral * monitorizadas.length));
  return { monitorizadas: monitorizadas.length, alertas, geral };
}

function lerOnline(payload) {
  try {
    const cols = payload.data.cols.map((c) => c.name);
    const rows = payload.data.rows.map((r) => Object.fromEntries(cols.map((c, i) => [c, r[i]])));
    const bool = (v) => { if (typeof v === "boolean") return v; const t = String(v == null ? "" : v).trim().toLowerCase(); if (["true", "1", "online", "sim", "yes", "t"].includes(t)) return true; if (["false", "0", "offline", "não", "nao", "no", "f"].includes(t)) return false; return null; };
    const colMaq = cols.find((c) => /matric/i.test(c)) || cols.find((c) => /maquina|machine/i.test(c)) || cols[0];
    const colEst = cols.find((c) => c !== colMaq && /online|estado|status|ligad|connect/i.test(c) && rows.some((r) => bool(r[c]) !== null));
    if (!colEst) return null;
    const mapa = {};
    for (const r of rows) { const m = String(r[colMaq] || "").trim().match(/(\d{3})(-?S)?\s*$/i); if (m) mapa[m[1] + (m[2] ? "-S" : "")] = bool(r[colEst]); }
    return mapa;
  } catch { return null; }
}

async function carregarSnapshots(env) {
  const out = {}; let cursor;
  const chaves = [];
  do { const l = await env.HISTORY_KV.list({ prefix: "snapshot:", cursor }); chaves.push(...l.keys.map((k) => k.name)); cursor = l.list_complete ? undefined : l.cursor; } while (cursor);
  chaves.sort();
  const ultimas = chaves.slice(-70);
  const vals = await Promise.all(ultimas.map((k) => env.HISTORY_KV.get(k)));
  ultimas.forEach((k, i) => { if (!vals[i]) return; try { out[k.replace("snapshot:", "")] = JSON.parse(vals[i]); } catch {} });
  return out;
}

// queryCard e CARDS vêm do worker (evita dependência circular)
export async function verificarMaquinas(env, queryCard, CARDS, { dry = false, forcar = false } = {}) {
  const agora = lisboaAgora();
  if (!forcar && (agora.min < CFG.horaIni || agora.min > CFG.horaFim)) return { ok: false, motivo: `fora do horário (${agora.data} ${agora.min} min)` };
  let base;
  const chaveBase = `monitor:base:${agora.data}`;
  try { const raw = await env.HISTORY_KV.get(chaveBase); if (raw) base = JSON.parse(raw); } catch {}
  if (!base) {
    base = calcularBase(await carregarSnapshots(env), agora.data);
    if (!base) return { ok: false, motivo: "sem histórico suficiente" };
    if (!dry) await env.HISTORY_KV.put(chaveBase, JSON.stringify(base), { expirationTtl: 172800 });
  }
  const vendas = await queryCard(env, CARDS["vendas-diarias"]);
  const cols = vendas.data.cols.map((c) => c.name);
  const linhas = vendas.data.rows.map((r) => Object.fromEntries(cols.map((c, i) => [c, r[i]])));
  let online = null;
  try { online = lerOnline(await queryCard(env, CARDS["maquinas-online"])); } catch {}
  const res = analisar({ linhas, online, base, agora });
  if (dry) return { ok: true, dry: true, agora, ...res };

  const criados = [];
  const jaAvisada = async (k) => !!(await env.HISTORY_KV.get(k));
  const marcar = (k) => env.HISTORY_KV.put(k, "1", { expirationTtl: 172800 });
  if (res.geral) {
    const k = `alerta:${agora.data}:geral`;
    if (!(await jaAvisada(k))) {
      const lista = res.alertas.map((a) => a.maquina).join(", ");
      criados.push(await criarTicketAutomatico(env, { maquinaId: "", descricao: `${res.alertas.length} de ${res.monitorizadas} máquinas sem vendas ou abaixo do normal ao mesmo tempo (${lista}). Pode ser falha geral de dados/Spotside, feriado ou problema de rede — confirmar antes de ver máquina a máquina.` }));
      await marcar(k);
    }
    return { ok: true, ...res, criados };
  }
  for (const a of res.alertas) {
    const k = `alerta:${agora.data}:${a.maquina}`;
    if (await jaAvisada(k)) continue;
    criados.push(await criarTicketAutomatico(env, { maquinaId: a.maquina, descricao: a.texto }));
    await marcar(k);
  }
  return { ok: true, ...res, criados };
}

// Cofre cheio → tarefa "Levantar moedas" (card valor-cofre: MATRICULA_MAQUINA + sum)
export async function verificarCofres(env, queryCard, CARDS, { dry = false } = {}) {
  const r = await queryCard(env, CARDS["valor-cofre"]);
  const cols = r.data.cols.map((c) => c.name);
  const linhas = r.data.rows.map((row) => Object.fromEntries(cols.map((c, i) => [c, row[i]])))
    .filter((x) => x.MATRICULA_MAQUINA && x.sum !== null && x.sum !== undefined && !EXCLUIDAS.has(x.MATRICULA_MAQUINA))
    .map((x) => ({ maquina: x.MATRICULA_MAQUINA, valor: Number(x.sum) || 0 }));
  return { linhas: dry ? linhas : undefined, ...(await garantirTarefasCofre(env, linhas, { dry })) };
}
