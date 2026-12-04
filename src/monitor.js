// ===== Monitor automático de máquinas (cron de 30 em 30 min) =====
// Abre um ticket "alerta automático" (com email, se o Resend estiver configurado) quando uma máquina tem um problema provável.
// Regras (tudo configurável em CFG):
//   • Só funciona de segunda a sexta, das 8h às 18h (Lisboa), exceto feriados nacionais. Fora disto não há alertas.
//   • Só conta tempo útil: as horas fora do horário (noites, fins de semana, feriados) não entram nas contagens.
//   • Offline: alerta se a máquina estiver offline há mais de OFFLINE_UTIL_MIN minutos úteis seguidos (2 h).
//   • Online sem vendas: alerta se estiver SEM_VENDAS_MIN minutos úteis sem vender (4 h) e se, pelo histórico, fossem de
//     esperar pelo menos ESPERADO_MIN vendas nesse período (evita falsos alertas em máquinas lentas).
//   • Faturação baixa: NÃO abre ticket; fica só como aviso no separador Máquinas (a partir das 15h, < 25 % do esperado).
//   • Anti-repetição: 1 alerta por máquina por dia, nada se já houver um ticket aberto dessa máquina, e o alerta
//     automático fica "Resolvido" sozinho quando a máquina volta a vender / a ficar online.
//   • Se muitas máquinas disparam ao mesmo tempo (falha de dados/Spotside, feriado) abre-se um único alerta geral.
// O "normal" de cada máquina vem do histórico diário guardado na KV (snapshot:<data>).
import { criarTicketAutomatico, listarTickets, atualizarTicketPorEquipa } from "./tickets.js";
import { garantirTarefasCofre, marcarMudanca } from "./equipa.js";

const CFG = {
  horaIni: 8 * 60, horaFim: 18 * 60,       // janela de funcionamento (Lisboa)
  offlineUtilMin: 120,                      // offline há mais de 2 h úteis
  semVendasMin: 240,                        // online sem vendas há 4 h úteis
  esperadoMin: 3,                           // nº mínimo de vendas esperadas nesse período
  avisoBaixaDepoisDe: 15 * 60, baixaRacio: 0.25, baixaEsperadoMin: 10,   // só aviso, sem ticket
  minVendasDia: 6,        // máquinas que vendem menos que isto por dia (típico) não são monitorizadas
  minAmostras: 3,         // dias comparáveis precisos para haver "normal"
  fracGeral: 0.6, minGeral: 4,
  coposMin: 50,           // alerta quando o saldo de copos chega a 50 ou menos
};
const EXCLUIDAS = new Set(["005", "022"]);

export function lisboaAgora(d = new Date()) {
  const p = {};
  new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Lisbon", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23" })
    .formatToParts(d).forEach((x) => { p[x.type] = x.value; });
  return { data: `${p.year}-${p.month}-${p.day}`, min: Number(p.hour) * 60 + Number(p.minute), dow: p.weekday };
}
function diaSemana(data) { return new Date(data + "T12:00:00Z").getUTCDay(); }

// ----- calendário: dias úteis (seg–sex, sem feriados nacionais) e tempo útil -----
function pascoa(ano) {
  const a = ano % 19, b = Math.floor(ano / 100), c = ano % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const mes = Math.floor((h + l - 7 * m + 114) / 31), dia = ((h + l - 7 * m + 114) % 31) + 1;
  return Date.UTC(ano, mes - 1, dia, 12);
}
const somaDias = (data, n) => new Date(new Date(data + "T12:00:00Z").getTime() + n * 86400000).toISOString().slice(0, 10);
export function eFeriado(data) {
  const ano = Number(data.slice(0, 4)), md = data.slice(5);
  if (["01-01", "04-25", "05-01", "06-10", "08-15", "10-05", "11-01", "12-01", "12-08", "12-25"].includes(md)) return true;
  const p = new Date(pascoa(ano)).toISOString().slice(0, 10);
  return data === somaDias(p, -2) || data === p || data === somaDias(p, 60); // Sexta-feira Santa, Páscoa, Corpo de Deus
}
export function eDiaUtil(data) { const d = diaSemana(data); return d >= 1 && d <= 5 && !eFeriado(data); }
// minutos de funcionamento (dias úteis, 8h–18h) entre dois instantes
export function minutosUteis(de, ate, cfg = CFG) {
  const a = lisboaAgora(new Date(de)), b = lisboaAgora(new Date(ate));
  let tot = 0;
  for (let dia = a.data, n = 0; dia <= b.data && n < 400; dia = somaDias(dia, 1), n++) {
    if (!eDiaUtil(dia)) continue;
    const ini = dia === a.data ? a.min : 0, fim = dia === b.data ? b.min : 1440;
    tot += Math.max(0, Math.min(fim, cfg.horaFim) - Math.max(ini, cfg.horaIni));
  }
  return tot;
}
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

// linhas = linhas do card vendas-diarias (já em objetos); online = { matricula: true/false } ou null;
// offlineUteis = { matricula: minutos úteis offline seguidos }
export function analisar({ linhas, online, base, agora, offlineUteis = {} }) {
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
  const alertas = [], avisos = [];
  const fmt = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  const dur = (m) => `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}`;
  for (const [mat, b] of monitorizadas) {
    const estado = online ? online[mat] : undefined;
    if (estado === false) {
      const off = offlineUteis[mat] || 0;
      if (off > CFG.offlineUtilMin) alertas.push({ maquina: mat, regra: "offline", online: false,
        texto: `Máquina ${mat} offline há ${dur(off)} de horário de funcionamento (limite ${dur(CFG.offlineUtilMin)}). Confirmar ligação/alimentação e estado da máquina.` });
      continue;
    }
    const fAgora = F(agora.min);
    const desde = Math.max(ult[mat] != null ? ult[mat] : 0, CFG.horaIni);
    const parado = agora.min - desde;
    const esperadoVendas = b.qtd * Math.max(0, fAgora - F(desde));
    if (parado >= CFG.semVendasMin && esperadoVendas >= CFG.esperadoMin) {
      alertas.push({ maquina: mat, regra: "silencio", online: estado,
        texto: `Máquina ${mat}${estado === true ? " (online)" : ""} sem vendas ${ult[mat] != null ? `desde as ${fmt(ult[mat])}` : "hoje"} (${dur(parado)} de horário de funcionamento); era de esperar cerca de ${Math.round(esperadoVendas)} vendas neste período. Confirmar o estado da máquina (leitor de cartões, moedas, ligação, avaria).` });
      continue;
    }
    const esperadoRec = b.receita * fAgora;
    if (agora.min >= CFG.avisoBaixaDepoisDe && esperadoRec >= CFG.baixaEsperadoMin && (receita[mat] || 0) < CFG.baixaRacio * esperadoRec) {
      avisos.push({ maquina: mat, regra: "baixa", pct: Math.round(((receita[mat] || 0) / esperadoRec) * 100),
        texto: `Faturação de hoje ${(receita[mat] || 0).toFixed(2)} € contra cerca de ${esperadoRec.toFixed(2)} € esperados (${Math.round(((receita[mat] || 0) / esperadoRec) * 100)} %)` });
    }
  }
  // sinal de falha geral (dados parados, feriado…): muitas máquinas disparam ao mesmo tempo
  const geral = alertas.length >= Math.max(CFG.minGeral, Math.ceil(CFG.fracGeral * monitorizadas.length));
  return { monitorizadas: monitorizadas.length, alertas, avisos, geral, ultimaVenda: ult };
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

const NOTA_LIMPEZA = "Limpo automaticamente: não cumpre as novas regras (seg–sex 8h–18h, offline > 2 h, sem vendas > 4 h).";
const CHAVE_LIMPEZA = "monitor:limpeza:regras-v2";

// Fecha ("Resolvido") os tickets automáticos abertos que já não se justificam. `validos` = matrículas (ou "") que continuam a justificar alerta.
export async function limparAlertasAutomaticos(env, validos = new Set(), nota = NOTA_LIMPEZA) {
  const fechados = [];
  for (const t of await listarTickets(env)) {
    if (!t.automatico || t.estado === "Resolvido") continue;
    if (validos.has(t.maquinaId || "")) continue;
    if (await atualizarTicketPorEquipa(env, t.id, { estado: "Resolvido", nota }, "Monitor")) fechados.push(t.numero);
  }
  if (fechados.length) await marcarMudanca(env);
  return fechados;
}

// queryCard e CARDS vêm do worker (evita dependência circular)
export async function verificarMaquinas(env, queryCard, CARDS, { dry = false, forcar = false } = {}) {
  const agora = lisboaAgora();
  const dentro = eDiaUtil(agora.data) && agora.min >= CFG.horaIni && agora.min <= CFG.horaFim;
  if (!forcar && !dentro) {
    // 1.ª execução depois da mudança de regras: fora do horário nenhum alerta se justifica → limpa os existentes
    if (!dry && !(await env.HISTORY_KV.get(CHAVE_LIMPEZA))) {
      const fechados = await limparAlertasAutomaticos(env);
      await env.HISTORY_KV.put(CHAVE_LIMPEZA, new Date().toISOString());
      return { ok: false, motivo: `fora do horário (${agora.data} ${agora.min} min)`, limpeza: fechados };
    }
    return { ok: false, motivo: `fora do horário (${agora.data} ${agora.min} min)` };
  }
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

  // há quanto tempo (útil) está cada máquina offline — estado guardado na KV entre execuções
  const agoraISO = new Date().toISOString();
  let offDesde = {};
  try { offDesde = JSON.parse((await env.HISTORY_KV.get("monitor:offline")) || "{}"); } catch {}
  const novoOff = {}, offlineUteis = {};
  if (online) for (const [m, est] of Object.entries(online)) {
    if (est !== false) continue;
    novoOff[m] = offDesde[m] || agoraISO;
    offlineUteis[m] = minutosUteis(novoOff[m], agoraISO);
  }
  const res = analisar({ linhas, online, base, agora, offlineUteis });
  if (dry) return { ok: true, dry: true, agora, offlineUteis, ...res, ultimaVenda: undefined };

  if (online) await env.HISTORY_KV.put("monitor:offline", JSON.stringify(novoOff), { expirationTtl: 172800 });
  await env.HISTORY_KV.put("monitor:avisos", JSON.stringify({ data: agora.data, em: agoraISO, avisos: res.avisos }), { expirationTtl: 172800 });

  const tickets = await listarTickets(env);
  const matDe = (t) => t.maquinaId || ((/(\d{3}(?:-S)?)/.exec(t.maquina || "") || [])[1]) || "";
  const criados = [], resolvidos = [];

  // 1) fecha sozinho os alertas automáticos de hoje (ou de dias anteriores) cuja máquina já recuperou
  for (const t of tickets) {
    if (!t.automatico || t.estado !== "Novo" || !t.maquinaId) continue;
    const voltouVender = res.ultimaVenda[t.maquinaId] != null && (t.criadoEm.slice(0, 10) < agora.data || res.ultimaVenda[t.maquinaId] > lisboaAgora(new Date(t.criadoEm)).min);
    const voltouOnline = online && online[t.maquinaId] === true;
    const recuperou = t.regra === "offline" ? voltouOnline : (t.regra === "silencio" ? voltouVender : false);
    if (recuperou && await atualizarTicketPorEquipa(env, t.id, { estado: "Resolvido", nota: t.regra === "offline" ? "Voltou a ficar online (automático)." : "Voltou a vender (automático)." }, "Monitor")) { resolvidos.push(t.numero); t.estado = "Resolvido"; }
  }
  if (resolvidos.length) await marcarMudanca(env);

  // 2) limpeza única dos alertas antigos que não cumprem as regras novas
  if (!(await env.HISTORY_KV.get(CHAVE_LIMPEZA))) {
    const validos = new Set(res.geral ? [""] : res.alertas.map((a) => a.maquina));
    res.limpeza = await limparAlertasAutomaticos(env, validos);
    await env.HISTORY_KV.put(CHAVE_LIMPEZA, agoraISO);
    for (const t of tickets) if (t.automatico && !validos.has(t.maquinaId || "")) t.estado = "Resolvido";
  }

  const abertas = new Set(tickets.filter((t) => t.estado !== "Resolvido").map(matDe).filter(Boolean));
  const jaAvisada = async (k) => !!(await env.HISTORY_KV.get(k));
  const marcar = (k) => env.HISTORY_KV.put(k, "1", { expirationTtl: 172800 });
  if (res.geral) {
    const k = `alerta:${agora.data}:geral`;
    const geralAberto = tickets.some((t) => t.automatico && t.estado !== "Resolvido" && !t.maquinaId);
    if (!(await jaAvisada(k)) && !geralAberto) {
      const lista = res.alertas.map((a) => a.maquina).join(", ");
      criados.push(await criarTicketAutomatico(env, { maquinaId: "", regra: "geral", descricao: `${res.alertas.length} de ${res.monitorizadas} máquinas offline ou sem vendas ao mesmo tempo (${lista}). Pode ser falha geral de dados/Spotside ou problema de rede — confirmar antes de ver máquina a máquina.` }));
      await marcar(k);
    }
    return { ok: true, ...res, ultimaVenda: undefined, criados, resolvidos };
  }
  for (const a of res.alertas) {
    const k = `alerta:${agora.data}:${a.maquina}`;
    if (await jaAvisada(k) || abertas.has(a.maquina)) continue;
    criados.push(await criarTicketAutomatico(env, { maquinaId: a.maquina, regra: a.regra, descricao: a.texto }));
    await marcar(k);
  }
  return { ok: true, ...res, ultimaVenda: undefined, criados, resolvidos };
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

// Copos: alerta (ticket automático) quando uma máquina de bebidas quentes chega a COPOS_MIN copos ou menos.
// Fecha-se sozinho quando o saldo volta a subir (reposição). Só dentro do horário de funcionamento.
export async function verificarCopos(env, queryCard, CARDS, { dry = false, forcar = false } = {}) {
  const agora = lisboaAgora();
  if (!forcar && !(eDiaUtil(agora.data) && agora.min >= CFG.horaIni && agora.min <= CFG.horaFim)) return { ok: false, motivo: "fora do horário" };
  const r = await queryCard(env, CARDS["copos-maquinas"]);
  const cols = r.data.cols.map((c) => c.name);
  const linhas = r.data.rows.map((row) => Object.fromEntries(cols.map((c, i) => [c, row[i]])))
    .filter((x) => x.MATRICULA_MAQUINA && Number(x.CAPACIDADE_DR) > 0 && !EXCLUIDAS.has(x.MATRICULA_MAQUINA))
    .map((x) => ({ maquina: x.MATRICULA_MAQUINA, saldo: Number(x.SALDO_ATUAL) || 0, cap: Number(x.CAPACIDADE_DR) }));
  const baixos = linhas.filter((l) => l.saldo <= CFG.coposMin);
  if (dry) return { ok: true, dry: true, baixos, total: linhas.length };
  const tickets = await listarTickets(env);
  const criados = [], resolvidos = [];
  for (const t of tickets) { // reposição feita → fecha
    if (!t.automatico || t.regra !== "copos" || t.estado === "Resolvido") continue;
    const l = linhas.find((x) => x.maquina === t.maquinaId);
    if (l && l.saldo > CFG.coposMin && await atualizarTicketPorEquipa(env, t.id, { estado: "Resolvido", nota: `Copos repostos (${l.saldo}) — fechado automaticamente.` }, "Monitor")) resolvidos.push(t.numero);
  }
  if (resolvidos.length) await marcarMudanca(env);
  const abertos = new Set(tickets.filter((t) => t.automatico && t.regra === "copos" && t.estado !== "Resolvido").map((t) => t.maquinaId));
  for (const l of baixos) {
    if (abertos.has(l.maquina)) continue;
    criados.push(await criarTicketAutomatico(env, { maquinaId: l.maquina, regra: "copos", descricao: `Máquina ${l.maquina} com apenas ${l.saldo} copos (de ${l.cap}). Repor copos na próxima visita.` }));
  }
  return { ok: true, baixos, criados, resolvidos };
}
