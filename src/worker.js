import { handleDemo, handleDemoAcessos } from "./demo.js";
import { handleTicketPublico, handleTickets } from "./tickets.js";
import { verificarMaquinas, verificarCofres, verificarCopos, limparAlertasAutomaticos, lerOnline } from "./monitor.js";
import { handleFaturaPublica, handleFaturas } from "./faturas.js";
import { handleDados, gravarVendas, gravarLeituras, linhasDeMetabase, dadosAtivos } from "./dados.js";
import { handlePergunta } from "./pergunta.js";
import { verificarCanais } from "./canais.js";
import { handleEquipa, handleEquipaAdmin, marcarMudanca } from "./equipa.js";

// ===== Autenticação simples (HTTP Basic) para /admin e /api =====
function checkAuth(request, env) {
  const authHeader = request.headers.get("Authorization");
  if (!authHeader || !authHeader.startsWith("Basic ")) return false;
  const decoded = atob(authHeader.slice(6));
  const sep = decoded.indexOf(":");
  const user = decoded.slice(0, sep);
  const pass = decoded.slice(sep + 1);
  return user === env.ADMIN_USER && pass === env.ADMIN_PASSWORD;
}

function unauthorizedResponse() {
  return new Response("Autenticação necessária", {
    status: 401,
    headers: { "WWW-Authenticate": 'Basic realm="MP Vending Admin"' },
  });
}

// ===== Sessão do portal Metabase (em cache enquanto o Worker está "quente") =====
let cachedSession = null;
let cachedAt = 0;
const SESSION_TTL_MS = 1000 * 60 * 60 * 6; // reautentica no máximo a cada 6h

function extractCookies(res) {
  const cookies = {};
  for (const [key, value] of res.headers) {
    if (key.toLowerCase() === "set-cookie") {
      const match = value.match(/^([^=]+)=([^;]+)/);
      if (match) cookies[match[1]] = match[2];
    }
  }
  return cookies;
}

// A sessão é partilhada entre instâncias do Worker através da KV: antes, cada instância nova fazia login à parte
// e, ao abrir o admin, vários pedidos em paralelo faziam vários logins seguidos. O portal pode invalidar a sessão
// anterior a cada login novo, e os pedidos que estavam a usar essa sessão falhavam (502).
let loginEmCurso = null;

async function fazerLogin(env) {
  const loginUrl = `${env.PORTAL_URL}/app/index.php?r=user/login`;

  const getRes = await fetch(loginUrl, { redirect: "manual" });
  const initialCookies = extractCookies(getRes);
  const phpSessId = initialCookies["PHPSESSID"];

  const body = new URLSearchParams();
  body.set("UserLogin[username]", env.PORTAL_USER);
  body.set("UserLogin[password]", env.PORTAL_PASS);
  body.set("UserLogin[rememberMe]", "0");
  body.set("yt0", "LOGIN");

  const postRes = await fetch(loginUrl, {
    method: "POST",
    redirect: "manual",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "Cookie": phpSessId ? `PHPSESSID=${phpSessId}` : "",
      "Origin": env.PORTAL_URL,
      "Referer": loginUrl,
    },
    body: body.toString(),
  });

  const finalCookies = extractCookies(postRes);
  const metabaseSession = finalCookies["metabase.SESSION_ID"];

  if (!metabaseSession) {
    throw new Error("Login falhou: não recebi cookie metabase.SESSION_ID do portal");
  }
  const agora = Date.now();
  cachedSession = metabaseSession;
  cachedAt = agora;
  try { await env.HISTORY_KV.put("metabase:sessao", JSON.stringify({ sessao: metabaseSession, em: agora }), { expirationTtl: Math.floor(SESSION_TTL_MS / 1000) }); } catch {}
  return metabaseSession;
}

// sessaoRecusada: a sessão que acabou de dar 401/403 (para não a voltar a usar)
async function getSession(env, sessaoRecusada) {
  const now = Date.now();
  if (cachedSession && cachedSession !== sessaoRecusada && now - cachedAt < SESSION_TTL_MS) return cachedSession;
  // outra instância pode já ter feito login
  try {
    const raw = await env.HISTORY_KV.get("metabase:sessao");
    if (raw) {
      const { sessao, em } = JSON.parse(raw);
      if (sessao && sessao !== sessaoRecusada && now - em < SESSION_TTL_MS) { cachedSession = sessao; cachedAt = em; return sessao; }
    }
  } catch {}
  // um só login de cada vez nesta instância: os pedidos em paralelo esperam pelo mesmo login
  if (!loginEmCurso) loginEmCurso = fazerLogin(env).finally(() => { loginEmCurso = null; });
  return loginEmCurso;
}

const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

// ===== Cópia de segurança dos relatórios do Metabase (usada só se o Metabase falhar) =====
// Antes gravava-se a cada pedido (abrir o admin ≈ 7 escritas; separador Máquinas aberto ≈ 120/hora),
// o que esgotava as 1 000 escritas diárias da KV gratuita. Agora: no máximo 1 cópia a cada 6 h por
// relatório (≈ 2 escritas × 10 relatórios × 4 = 80/dia no pior caso). A hora da última cópia fica
// numa chave pequena "cardem:<relatório>" e em memória, para não ler a cópia grande só para ver a idade.
let cacheSnapshots = { em: 0, corpo: null };
const COPIA_CARD_MS = 6 * 60 * 60 * 1000;
const ultimaCopiaCard = new Map();
async function guardarCopiaCard(env, key, corpo) {
  const agora = Date.now();
  if (agora - (ultimaCopiaCard.get(key) || 0) < COPIA_CARD_MS) return;
  const guardada = Number(await env.HISTORY_KV.get(`cardem:${key}`)) || 0;
  if (agora - guardada < COPIA_CARD_MS) { ultimaCopiaCard.set(key, guardada); return; }
  ultimaCopiaCard.set(key, agora);
  await env.HISTORY_KV.put(`card:${key}`, JSON.stringify({ em: new Date(agora).toISOString(), corpo }));
  await env.HISTORY_KV.put(`cardem:${key}`, String(agora));
}

async function queryCard(env, cardId) {
  async function doQuery(sess) {
    return fetch(`${env.METABASE_URL}/api/card/${cardId}/query`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Cookie": `metabase.SESSION_ID=${sess}`,
      },
      body: JSON.stringify({ parameters: [] }),
    });
  }

  let ultimoErro = null;
  let recusada = null;
  for (let tentativa = 0; tentativa < 3; tentativa++) {
    if (tentativa > 0) await esperar(400 * tentativa);
    try {
      const session = await getSession(env, recusada);
      const res = await doQuery(session);
      if (res.status === 401 || res.status === 403) {
        recusada = session; // sessão expirada ou substituída: próxima tentativa usa outra
        if (cachedSession === session) cachedSession = null;
        ultimoErro = new Error(`Metabase respondeu ${res.status} (sessão)`);
        continue;
      }
      if (!res.ok) { ultimoErro = new Error(`Metabase respondeu ${res.status}`); continue; }
      const data = await res.json();
      // o Metabase às vezes responde 200/202 com a consulta falhada
      if (data && data.status === "failed") { ultimoErro = new Error("Consulta falhou no Metabase: " + String(data.error || "").slice(0, 120)); continue; }
      if (!data || !data.data || !Array.isArray(data.data.rows)) { ultimoErro = new Error("Resposta inesperada do Metabase"); continue; }
      return data;
    } catch (err) {
      ultimoErro = err;
    }
  }
  throw ultimoErro || new Error("Metabase indisponível");
}

// mapeia nomes amigáveis -> ID do card no Metabase
const CARDS = {
  "vendas-diarias": 54,
  "stock-armazens": 55,
  "layout-maquinas": 56,
  "metodos-pagamento": 52,
  "resumo-vendas-dia": 61,
  "maquinas-mudancas": 62,
  "valor-cofre": 60,
  "copos-maquinas": 64,
  "produtos-total": 65,
  "maquinas-online": 68,
};

// ===== Histórico diário (Cloudflare KV) =====
async function handleSnapshot(request, env) {
  const url = new URL(request.url);

  if (request.method === "POST") {
    let payload;
    try {
      payload = await request.json();
    } catch {
      return new Response(JSON.stringify({ error: "JSON inválido" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    const date = (payload && payload.date) || new Date().toISOString().slice(0, 10);
    await env.HISTORY_KV.put(`snapshot:${date}`, JSON.stringify(payload));
  cacheSnapshots = { em: 0, corpo: null };
    return new Response(JSON.stringify({ ok: true, date }), {
      headers: { "Content-Type": "application/json" },
    });
  }

  if (request.method === "GET") {
    const date = url.searchParams.get("date");

    if (!date) {
      // sem data específica: devolve TODOS os snapshots guardados, para uso no gráfico acumulado.
      // Carregado sempre que se abre o admin (~1 leitura por dia de histórico): fica em memória 15 min.
      if (!cacheSnapshots.corpo || Date.now() - cacheSnapshots.em > 15 * 60 * 1000) {
        const all = {};
        let cursor;
        do {
          const listed = await env.HISTORY_KV.list({ prefix: "snapshot:", cursor });
          const valores = await Promise.all(listed.keys.map((key) => env.HISTORY_KV.get(key.name)));
          listed.keys.forEach((key, i) => {
            if (!valores[i]) return;
            try { all[key.name.replace("snapshot:", "")] = JSON.parse(valores[i]); } catch { /* ignora entradas corrompidas */ }
          });
          cursor = listed.list_complete ? undefined : listed.cursor;
        } while (cursor);
        cacheSnapshots = { em: Date.now(), corpo: JSON.stringify(all) };
      }

      return new Response(cacheSnapshots.corpo, {
        headers: { "Content-Type": "application/json" },
      });
    }

    const stored = await env.HISTORY_KV.get(`snapshot:${date}`);
    if (!stored) {
      return new Response(JSON.stringify({ error: "Sem dados guardados para essa data" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(stored, { headers: { "Content-Type": "application/json" } });
  }

  return new Response("Método não suportado", { status: 405 });
}

// ===== Web Analytics (Cloudflare RUM via GraphQL) =====
async function handleSiteAnalytics(env) {
  const end = new Date();
  const start = new Date(end.getTime() - 30 * 24 * 60 * 60 * 1000); // últimos 30 dias

  const query = `
    query($acc: String!, $site: String!, $s: Date!, $e: Date!) {
      viewer {
        accounts(filter: { accountTag: $acc }) {
          rumPageloadEventsAdaptiveGroups(
            filter: { siteTag: $site, date_geq: $s, date_leq: $e }
            limit: 10000
            orderBy: [date_ASC]
          ) {
            count
            sum { visits }
            dimensions {
              date
              requestPath
              deviceType
              refererHost
              countryName
            }
          }
        }
      }
    }
  `;

  const variables = {
    acc: env.CF_ACCOUNT_TAG,
    site: env.CF_SITE_TAG,
    s: start.toISOString().slice(0, 10),
    e: end.toISOString().slice(0, 10),
  };

  const res = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${env.CF_API_TOKEN}`,
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!res.ok) {
    throw new Error(`Cloudflare GraphQL respondeu ${res.status}`);
  }

  const json = await res.json();
  if (json.errors) {
    throw new Error(json.errors.map((e) => e.message).join("; "));
  }

  const groups = json.data?.viewer?.accounts?.[0]?.rumPageloadEventsAdaptiveGroups || [];
  return {
    groups,
    debug: {
      dateRange: { s: variables.s, e: variables.e },
      accountTagSet: !!env.CF_ACCOUNT_TAG,
      siteTagSet: !!env.CF_SITE_TAG,
      rawGroupCount: groups.length,
    },
  };
}

// ===== Tarefas pendentes (Cloudflare KV) =====
const TAREFA_URGENCIAS = ["Baixa", "Média", "Alta", "Urgente"];

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function handleTarefas(request, env) {
  const url = new URL(request.url);

  if (request.method === "GET") {
    const tarefas = [];
    let cursor;
    do {
      const listed = await env.HISTORY_KV.list({ prefix: "tarefa:", cursor });
      for (const key of listed.keys) {
        const value = await env.HISTORY_KV.get(key.name);
        if (value) {
          try {
            tarefas.push(JSON.parse(value));
          } catch {
            // ignora entradas corrompidas
          }
        }
      }
      cursor = listed.list_complete ? undefined : listed.cursor;
    } while (cursor);
    return jsonResponse({ tarefas });
  }

  if (request.method === "POST") {
    let payload;
    try {
      payload = await request.json();
    } catch {
      return jsonResponse({ error: "JSON inválido" }, 400);
    }
    const titulo = ((payload && payload.titulo) || "").trim();
    if (!titulo) return jsonResponse({ error: "Falta o título da tarefa" }, 400);
    const urgencia = TAREFA_URGENCIAS.includes(payload.urgencia) ? payload.urgencia : "Média";
    const id = crypto.randomUUID();
    const registo = {
      id,
      titulo: titulo.slice(0, 200),
      categoria: String(payload.categoria || "").slice(0, 40),
      urgencia,
      dataConclusao: /^\d{4}-\d{2}-\d{2}$/.test(payload.dataConclusao || "") ? payload.dataConclusao : "",
      observacoes: String(payload.observacoes || "").slice(0, 2000),
      responsavel: String(payload.responsavel || "").slice(0, 60),
      concluida: false,
      criadaEm: new Date().toISOString(),
      concluidaEm: null,
    };
    await env.HISTORY_KV.put(`tarefa:${id}`, JSON.stringify(registo));
    return jsonResponse({ ok: true, tarefa: registo });
  }

  if (request.method === "PUT") {
    const id = url.searchParams.get("id");
    if (!id) return jsonResponse({ error: "Falta o parâmetro id" }, 400);
    const existente = await env.HISTORY_KV.get(`tarefa:${id}`);
    if (!existente) return jsonResponse({ error: "Tarefa não encontrada" }, 404);
    let atual;
    try {
      atual = JSON.parse(existente);
    } catch {
      return jsonResponse({ error: "Tarefa corrompida" }, 500);
    }
    let payload;
    try {
      payload = await request.json();
    } catch {
      return jsonResponse({ error: "JSON inválido" }, 400);
    }
    if (typeof payload.titulo === "string" && payload.titulo.trim()) atual.titulo = payload.titulo.trim().slice(0, 200);
    if (typeof payload.categoria === "string") atual.categoria = payload.categoria.slice(0, 40);
    if (TAREFA_URGENCIAS.includes(payload.urgencia)) atual.urgencia = payload.urgencia;
    if (typeof payload.dataConclusao === "string" && (payload.dataConclusao === "" || /^\d{4}-\d{2}-\d{2}$/.test(payload.dataConclusao))) {
      atual.dataConclusao = payload.dataConclusao;
    }
    if (typeof payload.observacoes === "string") atual.observacoes = payload.observacoes.slice(0, 2000);
    if (typeof payload.responsavel === "string") atual.responsavel = payload.responsavel.slice(0, 60);
    if (typeof payload.concluida === "boolean") {
      atual.concluida = payload.concluida;
      atual.concluidaEm = payload.concluida ? new Date().toISOString() : null;
    }
    await env.HISTORY_KV.put(`tarefa:${id}`, JSON.stringify(atual));
    return jsonResponse({ ok: true, tarefa: atual });
  }

  if (request.method === "DELETE") {
    const id = url.searchParams.get("id");
    if (!id) return jsonResponse({ error: "Falta o parâmetro id" }, 400);
    await env.HISTORY_KV.delete(`tarefa:${id}`);
    return jsonResponse({ ok: true });
  }

  return new Response("Método não suportado", { status: 405 });
}

// ===== Layouts planeados das máquinas de snacks (Cloudflare KV, chave "layout:<matrícula>") =====
// Um plano por máquina: canal -> produto planeado. Estados: planeado -> troca_feita -> concluido (quando a Luope já bate certo).
const LAYOUT_ESTADOS = ["planeado", "troca_feita", "concluido"];
function limparCanaisLayout(lista) {
  if (!Array.isArray(lista)) return null;
  return lista.slice(0, 120).map((c) => ({
    canal: String((c && c.canal) || "").slice(0, 12),
    seletor: String((c && c.seletor) || "").slice(0, 12),
    capacidade: Math.max(0, Math.min(99, Number(c && c.capacidade) || 0)),
    produto: String((c && c.produto) || "").slice(0, 120),
    teste: !!(c && c.teste),
    nota: String((c && c.nota) || "").slice(0, 200),
  })).filter((c) => c.canal);
}
async function handleLayouts(request, env) {
  const url = new URL(request.url);
  const maquina = (url.searchParams.get("maquina") || "").trim();
  const validaMaquina = (m) => /^[0-9A-Za-z-]{1,10}$/.test(m);

  if (request.method === "GET") {
    const layouts = [];
    let cursor;
    do {
      const listed = await env.HISTORY_KV.list({ prefix: "layout:", cursor });
      for (const key of listed.keys) {
        const value = await env.HISTORY_KV.get(key.name);
        if (value) {
          try { layouts.push(JSON.parse(value)); } catch { /* ignora entradas corrompidas */ }
        }
      }
      cursor = listed.list_complete ? undefined : listed.cursor;
    } while (cursor);
    return jsonResponse({ layouts });
  }

  if (request.method === "PUT") {
    if (!validaMaquina(maquina)) return jsonResponse({ error: "Falta ou é inválido o parâmetro maquina" }, 400);
    let payload;
    try { payload = await request.json(); } catch { return jsonResponse({ error: "JSON inválido" }, 400); }
    const existente = await env.HISTORY_KV.get(`layout:${maquina}`);
    let atual = null;
    if (existente) { try { atual = JSON.parse(existente); } catch { atual = null; } }
    const agora = new Date().toISOString();
    if (!atual) atual = { maquina, estado: "planeado", canais: [], notas: "", visitasSemana: 2, criadoEm: agora, trocaFeitaEm: null, concluidoEm: null };
    if (payload.canais !== undefined) {
      const canais = limparCanaisLayout(payload.canais);
      if (!canais) return jsonResponse({ error: "canais tem de ser uma lista" }, 400);
      atual.canais = canais;
    }
    if (typeof payload.notas === "string") atual.notas = payload.notas.slice(0, 2000);
    if (payload.visitasSemana !== undefined) atual.visitasSemana = Math.max(0.5, Math.min(7, Number(payload.visitasSemana) || 2));
    if (LAYOUT_ESTADOS.includes(payload.estado) && payload.estado !== atual.estado) {
      atual.estado = payload.estado;
      if (payload.estado === "planeado") { atual.trocaFeitaEm = null; atual.concluidoEm = null; }
      if (payload.estado === "troca_feita") { atual.trocaFeitaEm = /^\d{4}-\d{2}-\d{2}$/.test(payload.trocaFeitaEm || "") ? payload.trocaFeitaEm : agora.slice(0, 10); atual.concluidoEm = null; }
      if (payload.estado === "concluido") { atual.concluidoEm = agora; if (!atual.trocaFeitaEm) atual.trocaFeitaEm = agora.slice(0, 10); }
    }
    atual.atualizadoEm = agora;
    await env.HISTORY_KV.put(`layout:${maquina}`, JSON.stringify(atual));
    return jsonResponse({ ok: true, layout: atual });
  }

  if (request.method === "DELETE") {
    if (!validaMaquina(maquina)) return jsonResponse({ error: "Falta ou é inválido o parâmetro maquina" }, 400);
    await env.HISTORY_KV.delete(`layout:${maquina}`);
    return jsonResponse({ ok: true });
  }

  return new Response("Método não suportado", { status: 405 });
}

// ===== Notas rápidas (post-its partilhados, Cloudflare KV, chave "nota:<id>") =====
const NOTA_CORES = ["amarelo", "rosa", "verde", "azul", "laranja"];
async function handleNotas(request, env) {
  const url = new URL(request.url);

  if (request.method === "GET") {
    const notas = [];
    let cursor;
    do {
      const listed = await env.HISTORY_KV.list({ prefix: "nota:", cursor });
      for (const key of listed.keys) {
        const value = await env.HISTORY_KV.get(key.name);
        if (value) {
          try { notas.push(JSON.parse(value)); } catch { /* ignora entradas corrompidas */ }
        }
      }
      cursor = listed.list_complete ? undefined : listed.cursor;
    } while (cursor);
    return jsonResponse({ notas });
  }

  if (request.method === "POST") {
    let payload;
    try { payload = await request.json(); } catch { return jsonResponse({ error: "JSON inválido" }, 400); }
    const texto = String((payload && payload.texto) || "").trim();
    if (!texto) return jsonResponse({ error: "A nota está vazia" }, 400);
    const agora = new Date().toISOString();
    const id = crypto.randomUUID();
    const registo = {
      id,
      texto: texto.slice(0, 2000),
      cor: NOTA_CORES.includes(payload.cor) ? payload.cor : "amarelo",
      autor: String(payload.autor || "").slice(0, 60),
      fixada: !!payload.fixada,
      criadaEm: agora,
      atualizadaEm: agora,
    };
    await env.HISTORY_KV.put(`nota:${id}`, JSON.stringify(registo));
    return jsonResponse({ ok: true, nota: registo });
  }

  if (request.method === "PUT") {
    const id = url.searchParams.get("id");
    if (!id) return jsonResponse({ error: "Falta o parâmetro id" }, 400);
    const existente = await env.HISTORY_KV.get(`nota:${id}`);
    if (!existente) return jsonResponse({ error: "Nota não encontrada" }, 404);
    let atual;
    try { atual = JSON.parse(existente); } catch { return jsonResponse({ error: "Nota corrompida" }, 500); }
    let payload;
    try { payload = await request.json(); } catch { return jsonResponse({ error: "JSON inválido" }, 400); }
    if (typeof payload.texto === "string") {
      const texto = payload.texto.trim();
      if (!texto) return jsonResponse({ error: "A nota está vazia" }, 400);
      atual.texto = texto.slice(0, 2000);
    }
    if (NOTA_CORES.includes(payload.cor)) atual.cor = payload.cor;
    if (typeof payload.autor === "string") atual.autor = payload.autor.slice(0, 60);
    if (typeof payload.fixada === "boolean") atual.fixada = payload.fixada;
    atual.atualizadaEm = new Date().toISOString();
    await env.HISTORY_KV.put(`nota:${id}`, JSON.stringify(atual));
    return jsonResponse({ ok: true, nota: atual });
  }

  if (request.method === "DELETE") {
    const id = url.searchParams.get("id");
    if (!id) return jsonResponse({ error: "Falta o parâmetro id" }, 400);
    await env.HISTORY_KV.delete(`nota:${id}`);
    return jsonResponse({ ok: true });
  }

  return new Response("Método não suportado", { status: 405 });
}

// ===== Encomendas a fornecedores marcadas no admin (Cloudflare KV, chave única "encomendas") =====
// Mapa produto -> { qtd, data, autor }. Serve para a lista "Stock a comprar" não voltar a alarmar o que já foi encomendado.
async function handleEncomendas(request, env) {
  const url = new URL(request.url);
  const ler = async () => {
    const raw = await env.HISTORY_KV.get("encomendas");
    try { return raw ? JSON.parse(raw) : {}; } catch { return {}; }
  };
  if (request.method === "GET") return jsonResponse({ encomendas: await ler() });
  if (request.method === "PUT") {
    let payload;
    try { payload = await request.json(); } catch { return jsonResponse({ error: "JSON inválido" }, 400); }
    const produto = String((payload && payload.produto) || "").trim().slice(0, 120);
    if (!produto) return jsonResponse({ error: "Falta o produto" }, 400);
    const mapa = await ler();
    mapa[produto] = {
      qtd: Math.max(0, Math.min(100000, Math.round(Number(payload.qtd) || 0))),
      data: /^\d{4}-\d{2}-\d{2}$/.test(payload.data || "") ? payload.data : new Date().toISOString().slice(0, 10),
      autor: String(payload.autor || "").slice(0, 60),
    };
    await env.HISTORY_KV.put("encomendas", JSON.stringify(mapa));
    return jsonResponse({ ok: true, encomendas: mapa });
  }
  if (request.method === "DELETE") {
    const produto = (url.searchParams.get("produto") || "").trim();
    if (!produto) return jsonResponse({ error: "Falta o parâmetro produto" }, 400);
    const mapa = await ler();
    delete mapa[produto];
    await env.HISTORY_KV.put("encomendas", JSON.stringify(mapa));
    return jsonResponse({ ok: true, encomendas: mapa });
  }
  return new Response("Método não suportado", { status: 405 });
}

// ===== Resumo diário automático (cron às 23:55 de Lisboa) =====
// O admin guarda o resumo do dia quando alguém o abre; se ninguém o abrir ao fim do dia, o dia ficava incompleto.
// Este cron calcula o mesmo resumo a partir do card "vendas-diarias" e grava-o na KV (snapshot:<data>), por cima do que lá estiver.
// porPontoVenda e porCategoria dependem das tabelas de máquinas do admin: o admin deriva-os de porMaquina quando faltam.
// Manter canonicalProduto igual ao do admin (admin/index.html).
const GRUPOS_PRODUTO_WORKER = {
  "Guarana Antartica lata 33cl": "Guaraná Brasil 33cl",
  "Agua UP 0,5L": "Agua S. Martinho 50cl",
  "Agua Rioba 50cl": "Agua S. Martinho 50cl",
  "Bebida Energetica Hell Classic 25cl": "Bebida Energetica Hell Classic 250ml",
  "Bebida Energetica Hell Zero 25cl": "Bebida Energetica Hell Classic 250ml",
  "Coca Cola Original Lata Sleek": "Coca Cola Original Lata 33 Cl",
  "Croissant Recheado com Cacau 60 Gr - Belino": "Bitee - Croissant Recheio Cacau 60g",
  "7Up 33cl": "7Up Sleek 330ml",
  "REF S/G FRESKY LAR TET 20CL": "REF S/G FRESKY F TROP TET 20CL",
};
function canonicalProdutoWorker(nome) {
  const n = String(nome || "").replace(/\s*\(sdr\)\s*$/i, "").replace(/\s*-\s*sdr\s*$/i, "").trim();
  return GRUPOS_PRODUTO_WORKER[n] || n;
}
const MAQUINAS_EXCLUIDAS_WORKER = new Set(["005"]);
function horaLisboa(instante) {
  const p = {};
  new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Lisbon", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(instante).forEach((x) => { p[x.type] = x.value; });
  return { data: `${p.year}-${p.month}-${p.day}`, hora: Number(p.hour), minuto: Number(p.minute) };
}
function horaDaVenda(saleAt) {
  const str = String(saleAt == null ? "" : saleAt).trim();
  const m = str.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?\s*(Z|[+-]\d{2}:?\d{2})?$/i);
  if (m && !m[7]) return Number(m[4]); // sem fuso: já é hora de Portugal
  const d = new Date(str);
  return isNaN(d) ? null : horaLisboa(d).hora;
}
function calcularResumoDia(payload, data) {
  const cols = payload.data.cols.map((c) => c.name);
  const rows = payload.data.rows.map((row) => { const o = {}; cols.forEach((c, i) => { o[c] = row[i]; }); return o; });
  const soma = (lista, chave, valor) => { const o = {}; for (const r of lista) { const k = chave(r); o[k] = (o[k] || 0) + valor(r); } return o; };
  const receitaTotal = rows.reduce((s, r) => s + (Number(r.value) || 0), 0);
  const transacoes = rows.reduce((s, r) => s + (Number(r.count) || 1), 0);
  const validas = rows.filter((r) => r.MATRICULA_MAQUINA && !MAQUINAS_EXCLUIDAS_WORKER.has(r.MATRICULA_MAQUINA));
  const comProduto = rows.filter((r) => r.NOME_PRODUTO);
  const porProduto = {};
  for (const r of comProduto) {
    const p = canonicalProdutoWorker(r.NOME_PRODUTO);
    const e = (porProduto[p] = porProduto[p] || { qtd: 0, valor: 0 });
    e.qtd += Number(r.count) || 1; e.valor += Number(r.value) || 0;
  }
  const porMaquinaProduto = {}, porHoraProduto = {}, porHora = {};
  for (const r of validas) {
    if (!r.NOME_PRODUTO) continue;
    const p = canonicalProdutoWorker(r.NOME_PRODUTO);
    (porMaquinaProduto[r.MATRICULA_MAQUINA] = porMaquinaProduto[r.MATRICULA_MAQUINA] || {})[p] = ((porMaquinaProduto[r.MATRICULA_MAQUINA] || {})[p] || 0) + (Number(r.count) || 1);
  }
  for (const r of rows) {
    const h = horaDaVenda(r.sale_at);
    if (h == null) continue;
    porHora[h] = (porHora[h] || 0) + (Number(r.value) || 0);
    if (r.NOME_PRODUTO && !(r.MATRICULA_MAQUINA && MAQUINAS_EXCLUIDAS_WORKER.has(r.MATRICULA_MAQUINA))) {
      const p = canonicalProdutoWorker(r.NOME_PRODUTO);
      (porHoraProduto[p] = porHoraProduto[p] || {})[h] = ((porHoraProduto[p] || {})[h] || 0) + (Number(r.count) || 1);
    }
  }
  return {
    date: data,
    receitaTotal,
    transacoes,
    ticketMedio: transacoes ? receitaTotal / transacoes : 0,
    produtosDistintos: new Set(comProduto.map((r) => r.NOME_PRODUTO)).size,
    porMaquina: soma(validas, (r) => r.MATRICULA_MAQUINA, (r) => Number(r.value) || 0),
    porTipoPagamento: soma(rows.filter((r) => r.id !== undefined && r.id !== null && r.id !== "" && String(r.id) !== "4"), (r) => String(r.id), (r) => Number(r.value) || 0),
    porProduto,
    porMaquinaProduto,
    porHora,
    porHoraProduto,
    capturadoPor: "cron",
    capturadoEm: new Date().toISOString(),
  };
}
// D1: de hora a hora grava as vendas do dia (idempotente) e o estado das máquinas (online, copos, cofre)
async function guardarNaD1(env) {
  const obj = (p) => p.data.rows.map((row) => Object.fromEntries(p.data.cols.map((c, i) => [c.name, row[i]])));
  const vendas = obj(await queryCard(env, CARDS["vendas-diarias"]));
  await gravarVendas(env, linhasDeMetabase(vendas), { canon: canonicalProdutoWorker });
  const leituras = [];
  try { for (const r of obj(await queryCard(env, CARDS["copos-maquinas"]))) if (r.MATRICULA_MAQUINA && r.SALDO_ATUAL != null) leituras.push({ maquina: r.MATRICULA_MAQUINA, tipo: "copos", valor: r.SALDO_ATUAL }); } catch {}
  try { for (const r of obj(await queryCard(env, CARDS["valor-cofre"]))) if (r.MATRICULA_MAQUINA && r.sum != null) leituras.push({ maquina: r.MATRICULA_MAQUINA, tipo: "cofre", valor: r.sum }); } catch {}
  try { const on = lerOnline(await queryCard(env, CARDS["maquinas-online"])); if (on) for (const [m, est] of Object.entries(on)) if (typeof est === "boolean") leituras.push({ maquina: m, tipo: "online", valor: est ? 1 : 0 }); } catch {}
  await gravarLeituras(env, leituras);
}
async function guardarResumoDiario(env, forcar) {
  const agora = horaLisboa(new Date());
  // o cron corre às 22:55 e às 23:55 UTC (cobre hora de verão e de inverno); só grava quando em Lisboa são 23h
  if (!forcar && agora.hora !== 23) return { ok: false, motivo: `em Lisboa são ${agora.hora}h` };
  const vendas = await queryCard(env, CARDS["vendas-diarias"]);
  const resumo = calcularResumoDia(vendas, agora.data);
  const anterior = await env.HISTORY_KV.get(`snapshot:${agora.data}`);
  let base = {};
  try { base = anterior ? JSON.parse(anterior) : {}; } catch { base = {}; }
  // mantém campos que só o admin calcula (porPontoVenda, porCategoria…) e substitui os números pelos do fim do dia
  if (dadosAtivos(env)) await gravarVendas(env, linhasDeMetabase(vendas.data.rows.map((row) => Object.fromEntries(vendas.data.cols.map((c, i) => [c.name, row[i]])))), { canon: canonicalProdutoWorker }).catch((err) => console.error("D1 vendas falhou:", err.message));
  const final = { ...base, ...resumo };
  delete final.porPontoVenda; delete final.porCategoria; // recalculados no admin a partir de porMaquina
  await env.HISTORY_KV.put(`snapshot:${agora.data}`, JSON.stringify(final));
  cacheSnapshots = { em: 0, corpo: null };
  return { ok: true, date: agora.data, receitaTotal: resumo.receitaTotal, transacoes: resumo.transacoes };
}

// ===== Produtos que não se voltam a comprar (Cloudflare KV, chave única "descontinuados") =====
// Mapa produto -> { data, motivo }. Saem da lista "Stock a comprar" e dos avisos de falta de stock.
async function handleDescontinuados(request, env) {
  const url = new URL(request.url);
  const ler = async () => {
    const raw = await env.HISTORY_KV.get("descontinuados");
    try { return raw ? JSON.parse(raw) : {}; } catch { return {}; }
  };
  if (request.method === "GET") return jsonResponse({ descontinuados: await ler() });
  if (request.method === "PUT") {
    let payload;
    try { payload = await request.json(); } catch { return jsonResponse({ error: "JSON inválido" }, 400); }
    const produto = String((payload && payload.produto) || "").trim().slice(0, 120);
    if (!produto) return jsonResponse({ error: "Falta o produto" }, 400);
    const mapa = await ler();
    mapa[produto] = { data: new Date().toISOString().slice(0, 10), motivo: String(payload.motivo || "").slice(0, 200) };
    await env.HISTORY_KV.put("descontinuados", JSON.stringify(mapa));
    return jsonResponse({ ok: true, descontinuados: mapa });
  }
  if (request.method === "DELETE") {
    const produto = (url.searchParams.get("produto") || "").trim();
    if (!produto) return jsonResponse({ error: "Falta o parâmetro produto" }, 400);
    const mapa = await ler();
    delete mapa[produto];
    await env.HISTORY_KV.put("descontinuados", JSON.stringify(mapa));
    return jsonResponse({ ok: true, descontinuados: mapa });
  }
  return new Response("Método não suportado", { status: 405 });
}

// ===== Rota sugerida para a reposição =====
// POST /api/rota { pontos: [{ id, morada, lat, lon }] } (o primeiro é o início/fim, normalmente o armazém 7)
// 1) coordenadas: as que vierem no pedido; senão as guardadas na KV (geo:<id>); senão pede ao Nominatim (OpenStreetMap)
//    pela morada e guarda. 2) distâncias e tempos de condução entre todos os pontos pelo OSRM (servidor público).
// Se o OSRM falhar, estima pela distância em linha reta × 1,35 a 40 km/h. A ordem é calculada no admin.
const UA_ROTAS = "MPVending-Admin/1.0 (https://mpvending.pt)";
function distLinhaReta(a, b) {
  const R = 6371, rad = (x) => (x * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
// Zona onde estão todos os locais (Grande Porto, Gaia e Santa Maria da Feira): resultados fora desta caixa são ignorados.
// Antes, a procura pelo código postal de um dos locais devolvia um ponto a ~140 km.
const ZONA_ROTAS = { oeste: -8.85, este: -8.30, sul: 40.80, norte: 41.40 };
const GEO_VERSAO = 2; // localizações guardadas por versões anteriores (sem a caixa) são recalculadas
async function geocodificar(env, p) {
  if (Number.isFinite(p.lat) && Number.isFinite(p.lon)) return { lat: p.lat, lon: p.lon, fonte: "manual" };
  if (!p.morada) return null;
  const chave = `geo:${p.id}`;
  try {
    const raw = await env.HISTORY_KV.get(chave);
    // localização corrigida à mão no admin vale sempre; a obtida pela morada só enquanto a morada e a versão forem as mesmas
    if (raw) { const g = JSON.parse(raw); if (g.fonte === "manual" || (g.morada === p.morada && g.v === GEO_VERSAO)) return g; }
  } catch {}
  // morada completa → rua sem número + localidade → código postal → só a localidade (os dois últimos ficam "aproximados")
  const partes = String(p.morada).split(",").map((x) => x.trim());
  const semNumero = partes[0].replace(/\s+\d+[A-Za-z]?(-\d+)?$/, "");
  const localidade = partes.slice(1).map((x) => x.replace(/\d{4}-\d{3}\s*/, "")).filter((x) => x && x !== "Portugal").join(", ");
  const cp = (String(p.morada).match(/\d{4}-\d{3}/) || [])[0];
  const tentativas = [{ q: p.morada }];
  if (localidade) tentativas.push({ q: `${semNumero}, ${localidade}, Portugal` });
  if (cp) tentativas.push({ q: cp, aproximado: true, postal: true });
  if (localidade) tentativas.push({ q: `${localidade}, Portugal`, aproximado: true });
  const viewbox = `${ZONA_ROTAS.oeste},${ZONA_ROTAS.norte},${ZONA_ROTAS.este},${ZONA_ROTAS.sul}`;
  for (const t of tentativas) {
    const base = `https://nominatim.openstreetmap.org/search?format=json&limit=3&countrycodes=pt&viewbox=${viewbox}&bounded=1`;
    const url = t.postal ? `${base}&postalcode=${encodeURIComponent(t.q)}` : `${base}&q=${encodeURIComponent(t.q)}`;
    const r = await fetch(url, { headers: { "User-Agent": UA_ROTAS, "Accept-Language": "pt" } });
    if (r.ok) {
      const lista = (await r.json()) || [];
      const ok = lista.find((x) => { const lat = Number(x.lat), lon = Number(x.lon); return lat > ZONA_ROTAS.sul && lat < ZONA_ROTAS.norte && lon > ZONA_ROTAS.oeste && lon < ZONA_ROTAS.este; });
      if (ok) {
        const g = { lat: Number(ok.lat), lon: Number(ok.lon), morada: p.morada, encontrado: ok.display_name, procura: t.q, aproximado: !!t.aproximado, fonte: "osm", v: GEO_VERSAO };
        await env.HISTORY_KV.put(chave, JSON.stringify(g));
        return g;
      }
    }
    await esperar(1100); // regra do Nominatim: no máximo 1 pedido por segundo
  }
  return null;
}
// PUT /api/rota?local=<id> { lat, lon } → corrige a localização de um local (DELETE volta a usar a morada)
async function handleRotaLocal(request, env) {
  const url = new URL(request.url);
  const id = (url.searchParams.get("local") || "").trim();
  if (!/^[a-z0-9-]{1,40}$/.test(id)) return jsonResponse({ error: "Local inválido" }, 400);
  if (request.method === "DELETE") { await env.HISTORY_KV.delete(`geo:${id}`); return jsonResponse({ ok: true }); }
  let payload;
  try { payload = await request.json(); } catch { return jsonResponse({ error: "JSON inválido" }, 400); }
  const lat = Number(payload.lat), lon = Number(payload.lon);
  if (!(lat > 36 && lat < 43 && lon > -10 && lon < -6)) return jsonResponse({ error: "Coordenadas fora de Portugal continental" }, 400);
  const g = { lat, lon, fonte: "manual", em: new Date().toISOString() };
  await env.HISTORY_KV.put(`geo:${id}`, JSON.stringify(g));
  return jsonResponse({ ok: true, local: id, ...g });
}
async function handleRota(request, env) {
  if (request.method === "PUT" || request.method === "DELETE") return handleRotaLocal(request, env);
  if (request.method !== "POST") return new Response("Método não suportado", { status: 405 });
  let payload;
  try { payload = await request.json(); } catch { return jsonResponse({ error: "JSON inválido" }, 400); }
  const pontos = Array.isArray(payload && payload.pontos) ? payload.pontos.slice(0, 25) : [];
  if (pontos.length < 2) return jsonResponse({ error: "São precisos pelo menos 2 pontos" }, 400);
  const coords = [];
  const semCoordenadas = [];
  for (const p of pontos) {
    const g = await geocodificar(env, p);
    if (!g) semCoordenadas.push(p.id);
    coords.push(g);
  }
  const validos = coords.map((c, i) => (c ? i : -1)).filter((i) => i >= 0);
  const n = validos.length;
  let distancias = null, duracoes = null, fonte = "osrm";
  if (n >= 2) {
    try {
      const lista = validos.map((i) => `${coords[i].lon},${coords[i].lat}`).join(";");
      const r = await fetch(`https://router.project-osrm.org/table/v1/driving/${lista}?annotations=duration,distance`, { headers: { "User-Agent": UA_ROTAS } });
      const d = r.ok ? await r.json() : null;
      if (!d || d.code !== "Ok") throw new Error("OSRM " + (d && d.code || r.status));
      distancias = d.distances.map((l) => l.map((x) => x / 1000)); // km
      duracoes = d.durations.map((l) => l.map((x) => x / 60)); // minutos
    } catch {
      fonte = "estimativa";
      distancias = validos.map((i) => validos.map((j) => distLinhaReta(coords[i], coords[j]) * 1.35));
      duracoes = distancias.map((l) => l.map((km) => (km / 40) * 60));
    }
  }
  return jsonResponse({
    pontos: pontos.map((p, i) => ({ id: p.id, ...(coords[i] || {}), ok: !!coords[i] })),
    indices: validos, distancias, duracoes, fonte, semCoordenadas,
  });
}

// ===== Despesas mensais (Cloudflare KV) =====
// ===== Tracking próprio (visitas + leads do formulário) via KV =====
async function handleTrack(request, env) {
  let payload;
  try {
    payload = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: "JSON inválido" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  const evento = payload && payload.event;
  if (evento !== "pageview" && evento !== "lead" && evento !== "session_end") {
    return new Response(JSON.stringify({ error: "event inválido" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }
  const data = new Date().toISOString().slice(0, 10);
  const id = crypto.randomUUID();
  const registo = {
    event: evento,
    page: (payload.page || "").slice(0, 200),
    referrer: (payload.referrer || "").slice(0, 200),
    device: (payload.device || "").slice(0, 30),
    duracaoSeg: typeof payload.duracaoSeg === "number" ? Math.round(payload.duracaoSeg) : undefined,
    pais: (request.cf && request.cf.country) || "Desconhecido",
    ts: new Date().toISOString(),
  };
  const texto = JSON.stringify(registo);
  // os dados vão também nos metadados (até 1 KB): a estatística lê-os da listagem, sem 1 leitura por visita
  await env.HISTORY_KV.put(`track:${evento}:${data}:${id}`, texto, texto.length < 1000 ? { metadata: registo } : undefined);
  return new Response(JSON.stringify({ ok: true }), {
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
    },
  });
}

// estatísticas do site: guardadas em memória 10 min; registos novos trazem os dados nos metadados da
// listagem (0 leituras); só os antigos, sem metadados, são lidos um a um
let cacheTrack = { em: 0, promessa: null };
async function handleTrackStats(env) {
  if (cacheTrack.promessa && Date.now() - cacheTrack.em < 10 * 60 * 1000) return cacheTrack.promessa;
  cacheTrack = { em: Date.now(), promessa: (async () => {
    const eventos = [];
    let cursor;
    do {
      const listed = await env.HISTORY_KV.list({ prefix: "track:", cursor });
      const semMeta = listed.keys.filter((k) => !k.metadata);
      for (const k of listed.keys) if (k.metadata) eventos.push(k.metadata);
      const valores = await Promise.all(semMeta.map((k) => env.HISTORY_KV.get(k.name)));
      for (const value of valores) {
        if (!value) continue;
        try { eventos.push(JSON.parse(value)); } catch { /* ignora entradas corrompidas */ }
      }
      cursor = listed.list_complete ? undefined : listed.cursor;
    } while (cursor);
    return eventos;
  })() };
  cacheTrack.promessa.catch(() => { cacheTrack = { em: 0, promessa: null }; });
  return cacheTrack.promessa;
}

async function handleDespesas(request, env) {
  const url = new URL(request.url);

  if (request.method === "POST") {
    let payload;
    try {
      payload = await request.json();
    } catch {
      return new Response(JSON.stringify({ error: "JSON inválido" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    const { categoria, descricao, valor, data } = payload || {};
    if (!categoria || !data || typeof valor !== "number") {
      return new Response(JSON.stringify({ error: "Faltam campos (categoria, valor, data)" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    const id = crypto.randomUUID();
    const registo = { id, categoria, descricao: descricao || "", valor, data, criadoEm: new Date().toISOString() };
    await env.HISTORY_KV.put(`despesa:${id}`, JSON.stringify(registo));
    return new Response(JSON.stringify({ ok: true, id }), {
      headers: { "Content-Type": "application/json" },
    });
  }

  if (request.method === "GET") {
    const despesas = [];
    let cursor;
    do {
      const listed = await env.HISTORY_KV.list({ prefix: "despesa:", cursor });
      for (const key of listed.keys) {
        const value = await env.HISTORY_KV.get(key.name);
        if (value) {
          try {
            despesas.push(JSON.parse(value));
          } catch {
            // ignora entradas corrompidas
          }
        }
      }
      cursor = listed.list_complete ? undefined : listed.cursor;
    } while (cursor);

    return new Response(JSON.stringify({ despesas }), {
      headers: { "Content-Type": "application/json" },
    });
  }

  if (request.method === "DELETE") {
    const id = url.searchParams.get("id");
    if (!id) {
      return new Response(JSON.stringify({ error: "Falta o parâmetro id" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }
    await env.HISTORY_KV.delete(`despesa:${id}`);
    return new Response(JSON.stringify({ ok: true }), {
      headers: { "Content-Type": "application/json" },
    });
  }

  return new Response("Método não suportado", { status: 405 });
}

export default {

  // cron (wrangler.jsonc → triggers.crons): grava o resumo do dia às 23:55 de Lisboa
  async scheduled(event, env, ctx) {
    // "*/30 * * * *" (UTC) → monitor de máquinas; o outro cron grava o resumo do dia
    if (event.cron === "*/30 * * * *") {
      ctx.waitUntil(verificarMaquinas(env, queryCard, CARDS).catch((err) => console.error("Monitor de máquinas falhou:", err.message)));
      ctx.waitUntil(verificarCofres(env, queryCard, CARDS).catch((err) => console.error("Cofres falhou:", err.message)));
      ctx.waitUntil(verificarCopos(env, queryCard, CARDS).catch((err) => console.error("Copos falhou:", err.message)));
      if (dadosAtivos(env) && new Date().getUTCMinutes() < 30) ctx.waitUntil(guardarNaD1(env).catch((err) => console.error("D1 falhou:", err.message)));
      // de hora a hora: alerta de canal parado (produto que deixou de vender numa máquina que vende o resto)
      if (dadosAtivos(env) && new Date().getUTCMinutes() < 30) ctx.waitUntil(verificarCanais(env, queryCard, CARDS, { canon: canonicalProdutoWorker }).catch((err) => console.error("Canais parados falhou:", err.message)));
      return;
    }
    ctx.waitUntil(guardarResumoDiario(env, false).catch((err) => console.error("Resumo diário falhou:", err.message)));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Força sempre https://mpvending.pt (sem www e sem http) — evita o aviso "Não seguro" do browser
    // e garante que a password do admin nunca viaja sem encriptação.
    if (url.protocol === "http:" || url.hostname === "www.mpvending.pt") {
      url.protocol = "https:";
      if (url.hostname === "www.mpvending.pt") url.hostname = "mpvending.pt";
      return Response.redirect(url.toString(), 301);
    }

    const res = await tratarPedido(request, env, ctx, url);
    return comCabecalhosSeguranca(res);
  },
};

// Cabeçalhos de segurança aplicados a todas as respostas (site, admin, API, demo, reposição)
const CABECALHOS_SEGURANCA = {
  "Strict-Transport-Security": "max-age=31536000", // 1 ano: o browser passa a usar sempre HTTPS
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY", // o site não pode ser embutido noutras páginas (anti-clickjacking)
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "geolocation=(self), camera=(self), microphone=()",
};

function comCabecalhosSeguranca(res) {
  if (!res || res.status === 101) return res;
  const nova = new Response(res.body, res);
  for (const [k, v] of Object.entries(CABECALHOS_SEGURANCA)) {
    if (!nova.headers.has(k)) nova.headers.set(k, v);
  }
  return nova;
}

async function tratarPedido(request, env, ctx, url) {
  {
    // /api/track fica público (chamado por visitantes anónimos do site) — sem password
    if (url.pathname === "/api/track") {
      if (request.method === "OPTIONS") {
        return new Response(null, {
          headers: {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type",
          },
        });
      }
      // estatísticas de visitas desativadas (o separador Site foi retirado do admin): não grava nada,
      // para não gastar 1 escrita da KV por visita. As páginas antigas podem continuar a enviar.
      try {
        return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" } });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), {
          status: 500,
          headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
        });
      }
    }

    // /api/tickets/novo fica público: clientes reportam avarias em mpvending.pt/assistencia sem password
    if (url.pathname === "/api/tickets/novo") {
      try {
        const res = await handleTicketPublico(request, env, ctx);
        if (res.ok) ctx.waitUntil(marcarMudanca(env)); // tickets aparecem na página da reposição
        return res;
      } catch (err) {
        return jsonResponse({ error: "Não foi possível registar o pedido. Tente novamente ou ligue-nos." }, 500);
      }
    }

    // /api/faturas/novo também é público: clientes pedem fatura pelo QR da máquina (mpvending.pt/assistencia)
    if (url.pathname === "/api/faturas/novo") {
      try {
        return await handleFaturaPublica(request, env, ctx);
      } catch (err) {
        return jsonResponse({ error: "Não foi possível registar o pedido. Tente novamente." }, 500);
      }
    }

    // /reposicao tem o seu próprio login (equipa: repositores e preparação de caixas) — ver src/equipa.js
    const equipa = await handleEquipa(request, env);
    if (equipa) return equipa;

    // /demo tem o seu próprio login (acessos temporários criados no admin) — ver src/demo.js
    const demo = await handleDemo(request, env);
    if (demo) return demo;

    // Protege /admin e /api — ninguém vê dados sem password
    if (url.pathname.startsWith("/admin") || url.pathname.startsWith("/api/")) {
      if (!checkAuth(request, env)) {
        return unauthorizedResponse();
      }
    }

    // /api/monitor-maquinas → simula o monitor (não cria tickets) para ver o que seria assinalado; ?forcar=1 ignora o horário
    if (url.pathname === "/api/monitor-maquinas") {
      try {
        const maquinas = await verificarMaquinas(env, queryCard, CARDS, { dry: true, forcar: url.searchParams.get("forcar") === "1" });
        const cofres = await verificarCofres(env, queryCard, CARDS, { dry: true }).catch((err) => ({ erro: err.message }));
        const copos = await verificarCopos(env, queryCard, CARDS, { dry: true, forcar: true }).catch((err) => ({ erro: err.message }));
        return jsonResponse({ ...maquinas, cofres, copos });
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    // /api/canais-parados → simula o alerta de canal parado (não cria tickets nem grava estado)
    if (url.pathname === "/api/canais-parados") {
      try { return jsonResponse(await verificarCanais(env, queryCard, CARDS, { canon: canonicalProdutoWorker, dry: true })); }
      catch (err) { return jsonResponse({ error: err.message }, 500); }
    }

    // /api/monitor-avisos → avisos de faturação baixa de hoje (só aviso, sem ticket) para o separador Máquinas
    if (url.pathname === "/api/monitor-avisos") {
      try { return jsonResponse(JSON.parse((await env.HISTORY_KV.get("monitor:avisos")) || "{}")); }
      catch (err) { return jsonResponse({ error: err.message }, 500); }
    }
    // POST /api/monitor-limpar → fecha todos os alertas automáticos abertos (limpeza manual)
    if (url.pathname === "/api/monitor-limpar" && request.method === "POST") {
      try { return jsonResponse({ fechados: await limparAlertasAutomaticos(env, new Set(), "Limpo manualmente.") }); }
      catch (err) { return jsonResponse({ error: err.message }, 500); }
    }

    // /api/dados/* → base de dados histórica D1 (vendas linha a linha, leituras) — ver src/dados.js
    if (url.pathname === "/api/dados-pergunta") {
      try { return await handlePergunta(request, env); }
      catch (err) { return jsonResponse({ erro: err.message }, 500); }
    }
    if (url.pathname.startsWith("/api/dados/")) {
      try { return await handleDados(request, env, { canon: canonicalProdutoWorker }); }
      catch (err) { return jsonResponse({ error: err.message }, 500); }
    }

    if (url.pathname === "/api/track-stats") {
      try {
        const eventos = await handleTrackStats(env);
        return new Response(JSON.stringify({ eventos }), {
          headers: { "Content-Type": "application/json" },
        });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
    }

    if (url.pathname === "/api/snapshot-agora" && request.method === "POST") {
      try {
        return jsonResponse(await guardarResumoDiario(env, true));
      } catch (err) {
        return jsonResponse({ error: err.message }, 502);
      }
    }

    if (url.pathname === "/api/snapshot") {
      try {
        return await handleSnapshot(request, env);
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
    }

    if (url.pathname === "/api/site-analytics") {
      try {
        const resultado = await handleSiteAnalytics(env);
        return new Response(JSON.stringify(resultado), {
          headers: { "Content-Type": "application/json" },
        });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), {
          status: 502,
          headers: { "Content-Type": "application/json" },
        });
      }
    }

    if (url.pathname === "/api/rota") {
      try {
        return await handleRota(request, env);
      } catch (err) {
        return jsonResponse({ error: err.message }, 502);
      }
    }

    if (url.pathname === "/api/descontinuados") {
      try {
        return await handleDescontinuados(request, env);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    if (url.pathname === "/api/encomendas") {
      try {
        return await handleEncomendas(request, env);
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
    }

    if (url.pathname === "/api/notas") {
      try {
        return await handleNotas(request, env);
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
    }

    if (url.pathname === "/api/tarefas") {
      try {
        return await handleTarefas(request, env);
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
    }

    if (url.pathname === "/api/layouts") {
      try {
        return await handleLayouts(request, env);
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
    }

    if (url.pathname === "/api/faturas") {
      try {
        return await handleFaturas(request, env);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    if (url.pathname === "/api/tickets") {
      try {
        const res = await handleTickets(request, env);
        if (request.method !== "GET" && res.ok) ctx.waitUntil(marcarMudanca(env));
        return res;
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    if (url.pathname.startsWith("/api/equipa/")) {
      try {
        return await handleEquipaAdmin(request, env);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    if (url.pathname === "/api/demo-acessos") {
      try {
        return await handleDemoAcessos(request, env);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500);
      }
    }

    if (url.pathname === "/api/despesas") {
      try {
        return await handleDespesas(request, env);
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
    }

    if (url.pathname.startsWith("/api/")) {
      const key = url.pathname.replace("/api/", "");
      const cardId = CARDS[key];

      if (!cardId) {
        return new Response(JSON.stringify({ error: "Report desconhecido" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }

      try {
        const data = await queryCard(env, cardId);
        const corpo = JSON.stringify(data);
        // guarda a última resposta boa (até ~20 MB por chave na KV) para usar se o Metabase falhar —
        // no máximo de 6 em 6 horas por relatório: o plano gratuito só permite 1 000 escritas/dia
        if (corpo.length < 20_000_000) ctx.waitUntil(guardarCopiaCard(env, key, corpo).catch(() => {}));
        return new Response(corpo, { headers: { "Content-Type": "application/json" } });
      } catch (err) {
        // Metabase em baixo: devolve a última resposta boa, marcada como antiga
        try {
          const raw = await env.HISTORY_KV.get(`card:${key}`);
          if (raw) {
            const { em, corpo } = JSON.parse(raw);
            return new Response(corpo, { headers: { "Content-Type": "application/json", "X-Dados-De": em, "X-Erro-Metabase": String(err.message).slice(0, 200) } });
          }
        } catch {}
        return new Response(JSON.stringify({ error: err.message }), {
          status: 502,
          headers: { "Content-Type": "application/json" },
        });
      }
    }

    // tudo o resto continua a servir o site normal (index.html, /admin, imagens, etc.)
    return env.ASSETS.fetch(request);
  }
}
