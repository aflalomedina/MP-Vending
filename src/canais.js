// ===== Alerta de canal parado (cron de hora a hora) =====
// As vendas não dizem de que canal saíram, mas o layout da Luope (card layout-maquinas) tem o stock atual de cada canal.
// Ideia: se o stock de um produto numa máquina não mexe há muito tempo de funcionamento, quando pelo histórico já
// devia ter vendido várias unidades, e a máquina entretanto vendeu outras coisas, há um problema nesse produto/canal:
// espiral encravada/avariada, produto trocado fisicamente sem atualizar a Luope ("produto fantasma"), preço errado…
//
// Regras (configuráveis em CFG):
//   • O estado é por máquina + produto (soma de todos os canais desse produto). Assim, um produto com 2 canais em que a
//     máquina gasta um canal de cada vez não dá falso alerta.
//   • "Parado desde" = última vez que o stock (ou o conjunto de canais) mudou: venda, reposição ou retirada.
//   • Só conta tempo útil (seg–sex, 8h–18h, sem feriados), como o monitor de máquinas.
//   • Alerta se: parado ≥ minUtil minutos úteis E vendas esperadas nesse tempo ≥ minEsperado E a máquina vendeu
//     outra coisa depois de o produto parar (senão é a máquina toda parada → já é o alerta "sem vendas"/"offline").
//   • A velocidade esperada vem das vendas dos últimos `dias` dias na D1, só dias úteis.
//   • Fica de fora: máquinas de bebidas quentes (têm copos), máquinas excluídas, canais sem stock ou sem capacidade.
//   • 1 ticket automático por máquina (regra "canal") com todos os produtos parados; fecha-se sozinho quando todos
//     voltam a mexer. Os tickets só são criados no horário de funcionamento; o estado é atualizado sempre.
import { criarTicketAutomatico, listarTickets, atualizarTicketPorEquipa } from "./tickets.js";
import { marcarMudanca } from "./equipa.js";
import { lisboaAgora, eDiaUtil, minutosUteis } from "./monitor.js";

export const CFG_CANAIS = {
  minUtil: 600,       // pelo menos 1 dia útil inteiro (10 h de funcionamento) sem mexer
  minEsperado: 5,     // e era de esperar pelo menos 5 vendas nesse tempo
  dias: 28,           // janela para calcular a velocidade de venda
  minutosDia: 600,    // 8h–18h
};
const EXCLUIDAS = new Set(["005", "022"]);
const PRODUTOS_IGNORADOS = new Set(["Cafés"]);
const CHAVE_ESTADO = "canais:estado";

const somaDias = (data, n) => new Date(new Date(data + "T12:00:00Z").getTime() + n * 86400000).toISOString().slice(0, 10);
const canalNum = (c) => parseInt(String(c == null ? "" : c).replace(/\D/g, ""), 10) || 0;

// "YYYY-MM-DD HH:MM" em hora de Lisboa, para comparar com sale_at (que vem sem fuso, já em hora de Portugal)
export function lisboaTexto(iso) {
  const l = lisboaAgora(new Date(iso));
  return `${l.data} ${String(Math.floor(l.min / 60)).padStart(2, "0")}:${String(l.min % 60).padStart(2, "0")}`;
}
function vendaTexto(saleAt) {
  const s = String(saleAt == null ? "" : saleAt).trim();
  if (/(Z|[+-]\d{2}:?\d{2})$/i.test(s)) { const d = new Date(s); return isNaN(d) ? "" : lisboaTexto(d.toISOString()); }
  return s.replace("T", " ").slice(0, 16);
}

// linhas do card layout-maquinas → { "maq|produto": { maquina, produto, stock, capacidade, canais:[...] } }
export function agruparLayout(linhas, canon, excluir = new Set()) {
  const out = {};
  for (const r of linhas) {
    const maq = r.MATRICULA_MAQUINA, nome = r.NOME_PRODUTO;
    if (!maq || !nome || EXCLUIDAS.has(maq) || excluir.has(maq)) continue;
    const produto = canon(nome);
    if (PRODUTOS_IGNORADOS.has(produto) || PRODUTOS_IGNORADOS.has(nome)) continue;
    const cap = Number(r.CAPACIDADE_SELETOR) || 0;
    if (cap <= 0) continue;
    const k = `${maq}|${produto}`;
    const e = (out[k] = out[k] || { maquina: maq, produto, stock: 0, capacidade: 0, canais: [] });
    e.stock += Math.max(0, Number(r.sum) || 0);
    e.capacidade += cap;
    if (r.CANAL_CONF != null && r.CANAL_CONF !== "") e.canais.push(String(r.CANAL_CONF));
  }
  for (const e of Object.values(out)) e.canais.sort((a, b) => canalNum(a) - canalNum(b));
  return out;
}

// novo estado: mantém "desde" enquanto stock e canais não mudarem; qualquer mudança recomeça a contagem
export function atualizarEstado(anterior, atual, agoraISO) {
  const novo = {};
  for (const [k, e] of Object.entries(atual)) {
    const a = anterior[k];
    const igual = a && a.stock === e.stock && (a.canais || []).join(",") === e.canais.join(",");
    novo[k] = { stock: e.stock, canais: e.canais, desde: igual ? a.desde : agoraISO };
  }
  return novo;
}

// vendas por dia útil e por máquina+produto → unidades por minuto de funcionamento
export function calcularVelocidades(linhasD1, hoje, cfg = CFG_CANAIS) {
  let diasUteis = 0;
  for (let d = somaDias(hoje, -cfg.dias); d < hoje; d = somaDias(d, 1)) if (eDiaUtil(d)) diasUteis++;
  const tot = {};
  for (const r of linhasD1) {
    if (!eDiaUtil(r.data)) continue;
    const k = `${r.maquina}|${r.p}`;
    tot[k] = (tot[k] || 0) + (Number(r.q) || 0);
  }
  const v = {};
  if (!diasUteis) return v;
  for (const [k, q] of Object.entries(tot)) v[k] = q / (diasUteis * cfg.minutosDia);
  return v;
}

// estado + atual + velocidades + última venda de cada máquina → produtos parados
export function analisarCanais({ estado, atual, velocidades, ultimaVendaMaquina, agoraISO, cfg = CFG_CANAIS }) {
  const parados = [];
  for (const [k, e] of Object.entries(atual)) {
    const s = estado[k];
    if (!s || e.stock <= 0) continue;
    const util = minutosUteis(s.desde, agoraISO);
    if (util < cfg.minUtil) continue;
    const esperado = (velocidades[k] || 0) * util;
    if (esperado < cfg.minEsperado) continue;
    const ult = ultimaVendaMaquina[e.maquina];
    if (!ult || ult <= lisboaTexto(s.desde)) continue; // a máquina toda parou: não é um problema de canal
    parados.push({ chave: k, maquina: e.maquina, produto: e.produto, canais: e.canais, stock: e.stock, capacidade: e.capacidade,
      desde: s.desde, minutosUteis: util, esperado: Math.round(esperado * 10) / 10 });
  }
  parados.sort((a, b) => a.maquina.localeCompare(b.maquina) || b.esperado - a.esperado);
  return parados;
}

function textoTicket(maq, lista) {
  const quando = (iso) => new Intl.DateTimeFormat("pt-PT", { timeZone: "Europe/Lisbon", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }).format(new Date(iso));
  const linhas = lista.map((p) => `• ${p.canais.length > 1 ? "Canais" : "Canal"} ${p.canais.join(", ") || "?"} — ${p.produto}: stock ${p.stock} sem mexer desde ${quando(p.desde)} (eram de esperar ~${Math.round(p.esperado)} vendas).`);
  return `Máquina ${maq}: produto(s) sem vender enquanto a máquina vende o resto.\n${linhas.join("\n")}\nVerificar na próxima visita: espiral encravada/avariada, produto trocado sem atualizar a Luope, ou preço/seleção errada.`;
}

// canon = canonicalProdutoWorker (vem do worker, para os nomes baterem com a D1)
export async function verificarCanais(env, queryCard, CARDS, { canon = (x) => x, dry = false, forcar = false } = {}) {
  if (!env.DB) return { ok: false, motivo: "D1 não ligada" };
  const agoraISO = new Date().toISOString();
  const agora = lisboaAgora();
  const obj = (p) => p.data.rows.map((row) => Object.fromEntries(p.data.cols.map((c, i) => [c.name, row[i]])));

  // máquinas de bebidas quentes (têm copos) ficam de fora: o "stock" dos canais delas não é físico
  const quentes = new Set();
  try { for (const r of obj(await queryCard(env, CARDS["copos-maquinas"]))) if (r.MATRICULA_MAQUINA && Number(r.CAPACIDADE_DR) > 0) quentes.add(r.MATRICULA_MAQUINA); } catch {}
  const atual = agruparLayout(obj(await queryCard(env, CARDS["layout-maquinas"])), canon, quentes);

  let anterior = {};
  try { anterior = JSON.parse((await env.HISTORY_KV.get(CHAVE_ESTADO)) || "{}"); } catch {}
  const estado = atualizarEstado(anterior, atual, agoraISO);

  const de = somaDias(agora.data, -CFG_CANAIS.dias);
  const vendas = (await env.DB.prepare(`SELECT data, maquina, produto_canon p, SUM(qtd) q FROM vendas WHERE data >= ? AND data < ? GROUP BY data, maquina, produto_canon`).bind(de, agora.data).all()).results;
  const velocidades = calcularVelocidades(vendas, agora.data);
  const ultimaVendaMaquina = {};
  for (const r of (await env.DB.prepare(`SELECT maquina, sale_at FROM vendas WHERE data >= ? AND valor > 0`).bind(somaDias(agora.data, -7)).all()).results) {
    const t = vendaTexto(r.sale_at);
    if (t && (!ultimaVendaMaquina[r.maquina] || t > ultimaVendaMaquina[r.maquina])) ultimaVendaMaquina[r.maquina] = t;
  }
  const parados = analisarCanais({ estado, atual, velocidades, ultimaVendaMaquina, agoraISO });
  if (dry) return { ok: true, dry: true, seguidos: Object.keys(atual).length, parados };

  await env.HISTORY_KV.put(CHAVE_ESTADO, JSON.stringify(estado));

  const porMaq = {};
  for (const p of parados) (porMaq[p.maquina] = porMaq[p.maquina] || []).push(p);
  const tickets = (await listarTickets(env)).filter((t) => t.automatico && t.regra === "canal" && t.estado !== "Resolvido");
  const criados = [], resolvidos = [];
  for (const t of tickets) { // tudo voltou a mexer → fecha
    if (porMaq[t.maquinaId]) continue;
    if (await atualizarTicketPorEquipa(env, t.id, { estado: "Resolvido", nota: "O stock voltou a mexer (venda, reposição ou troca) — fechado automaticamente." }, "Monitor")) resolvidos.push(t.numero);
  }
  if (resolvidos.length) await marcarMudanca(env);
  const dentro = eDiaUtil(agora.data) && agora.min >= 8 * 60 && agora.min <= 18 * 60;
  if (dentro || forcar) {
    const abertos = new Set(tickets.map((t) => t.maquinaId));
    for (const [maq, lista] of Object.entries(porMaq)) {
      if (abertos.has(maq)) continue;
      criados.push(await criarTicketAutomatico(env, { maquinaId: maq, regra: "canal", descricao: textoTicket(maq, lista) }));
    }
  }
  return { ok: true, seguidos: Object.keys(atual).length, parados, criados, resolvidos };
}
