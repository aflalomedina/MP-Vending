// ===== Chat de perguntas sobre as vendas (página /admin/analise.html) =====
// O Claude recebe a pergunta, escreve consultas SELECT sobre a base D1 (vendas, leituras), o servidor executa-as só em leitura
// e o Claude responde em português com os números. Precisa do segredo ANTHROPIC_API_KEY no Cloudflare (Settings → Variables and Secrets).
import { dadosAtivos, executarSelect } from "./dados.js";

const MODELO_PADRAO = "claude-sonnet-5-5";
const MAX_VOLTAS = 6;

const FERRAMENTA = {
  name: "consultar_sql",
  description: "Executa uma consulta SQL (SQLite) só de leitura sobre a base de dados de vendas e devolve as linhas (máx. 200 mostradas). Usar agregações (SUM, COUNT, GROUP BY) em vez de pedir linhas soltas.",
  input_schema: { type: "object", properties: { sql: { type: "string", description: "Uma única instrução SELECT (ou WITH … SELECT), sem ponto e vírgula." } }, required: ["sql"] },
};

function sistema(hoje) {
  return `És o analista de vendas da MP Vending (máquinas de vending em Portugal: bebidas quentes e snacks). Hoje é ${hoje}. Respondes em português de Portugal, de forma curta e direta, a quem gere o negócio.

Tens a ferramenta consultar_sql sobre uma base SQLite com:
• vendas(data TEXT 'AAAA-MM-DD' em hora de Lisboa, hora INTEGER 0-23, sale_at TEXT, maquina TEXT, produto TEXT, produto_canon TEXT, valor REAL em euros, qtd INTEGER unidades, pagamento TEXT) — uma linha por venda.
• leituras(ts TEXT, data TEXT, maquina TEXT, tipo TEXT 'online'|'copos'|'cofre', valor REAL) — estado das máquinas de hora a hora (online: 1/0; copos: saldo de copos; cofre: valor em € no cofre). Só existe desde que a base foi ligada.
Regras do negócio: matrícula "NNN" = máquina de bebidas quentes; "NNN-S" = máquina de snacks. A máquina 005 não conta (exclui sempre maquina = '005'). Para agrupar produtos usa produto_canon (ignora vazios). Semana = segunda a domingo; dia da semana com strftime('%w', data) (0=domingo). O histórico tem limites: consulta MIN(data) e MAX(data) quando a pergunta depender do intervalo disponível, e diz se o período pedido não está coberto. O dia de hoje pode estar incompleto.

Método: pensa que consultas precisas, executa-as (podes fazer várias, mas poucas), confere os números e só depois responde. Nunca inventes dados nem estimes sem dizer; se a base não tem a resposta, diz porquê. Responde com os valores concretos (euros com 2 casas, unidades), no máximo ~8 linhas, usa listas curtas com "-" se ajudar, sem tabelas, e termina com uma observação útil só se for realmente relevante (ex.: tendência, outlier, limitação dos dados).`;
}

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

export async function handlePergunta(request, env, { fetchFn = fetch } = {}) {
  if (request.method !== "POST") return json({ erro: "Método não suportado" }, 405);
  if (!env.ANTHROPIC_API_KEY) return json({ erro: "Chat ainda não ativo: falta o segredo ANTHROPIC_API_KEY no Cloudflare." }, 503);
  if (!dadosAtivos(env)) return json({ erro: "Base de dados D1 não ligada." }, 503);
  let p; try { p = await request.json(); } catch { return json({ erro: "JSON inválido" }, 400); }
  const pergunta = String((p && p.pergunta) || "").trim().slice(0, 600);
  if (!pergunta) return json({ erro: "Falta a pergunta" }, 400);
  const hoje = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Lisbon" }).format(new Date());
  const messages = [];
  for (const h of Array.isArray(p.historico) ? p.historico.slice(-6) : []) {
    if (h && (h.role === "user" || h.role === "assistant") && h.texto) messages.push({ role: h.role, content: String(h.texto).slice(0, 2000) });
  }
  while (messages.length && messages[0].role !== "user") messages.shift();
  if (messages.length && messages[messages.length - 1].role === "user") messages.pop();
  messages.push({ role: "user", content: pergunta });

  const consultas = [];
  for (let volta = 0; volta < MAX_VOLTAS; volta++) {
    const res = await fetchFn("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: env.ANTHROPIC_MODEL || MODELO_PADRAO, max_tokens: 1500, system: sistema(hoje), tools: [FERRAMENTA], messages }),
    });
    if (!res.ok) { const t = await res.text().catch(() => ""); return json({ erro: `Falha ao falar com o Claude (${res.status}). ${t.slice(0, 200)}` }, 502); }
    const r = await res.json();
    messages.push({ role: "assistant", content: r.content });
    const usos = (r.content || []).filter((b) => b.type === "tool_use");
    if (r.stop_reason !== "tool_use" || !usos.length) {
      const texto = (r.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
      return json({ resposta: texto || "Não consegui responder a esta pergunta.", consultas });
    }
    const resultados = [];
    for (const u of usos) {
      const sql = String((u.input && u.input.sql) || "");
      try {
        const linhas = await executarSelect(env, sql, 200);
        consultas.push({ sql, linhas: linhas.length });
        resultados.push({ type: "tool_result", tool_use_id: u.id, content: JSON.stringify(linhas).slice(0, 12000) });
      } catch (err) {
        consultas.push({ sql, erro: String(err.message || err) });
        resultados.push({ type: "tool_result", tool_use_id: u.id, is_error: true, content: String(err.message || err).slice(0, 500) });
      }
    }
    messages.push({ role: "user", content: resultados });
  }
  return json({ resposta: "A pergunta exigiu demasiadas consultas. Tente reformulá-la de forma mais específica.", consultas });
}
