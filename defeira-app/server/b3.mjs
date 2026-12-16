// Preços da B3 para o long/short de ações brasileiras (mercados com `b3` no devnet.json).
//
// Fonte: brapi.dev (cotação em reais, com atraso de 15 a 30 min no plano grátis), convertida para dólar
// pelo USDC/BRL da CoinGecko, porque o contrato trabalha em micro-USD.
//  - Cache por ação (B3_CACHE_S, padrão 900 s): a cota da brapi é pequena e o dado já vem atrasado.
//  - Fora do pregão o oráculo NÃO publica: sem preço novo, o contrato não deixa abrir nem fechar,
//    como a B3 fechada. Se ficar parado além do `emergencyAge`, o dono ainda fecha em emergência.
//  - Só para a devnet: com dado atrasado, quem vê o preço real teria vantagem contra o cofre.
import { cgProxy } from "./cg.mjs";

const BRAPI = "https://brapi.dev/api/quote/";
const cache = new Map(); // ticker -> { t, q }
const failed = new Map(); // ticker -> quando falhou (espera 5 min antes de tentar de novo: poupa a cota)
let fx = null; // { t, brl }

// Feriados da B3 (sem pregão). Acrescente outros em B3_FERIADOS=AAAA-MM-DD,AAAA-MM-DD
const FERIADOS = ["2026-12-24", "2026-12-25", "2026-12-31", "2027-01-01", "2027-02-08", "2027-02-09", "2027-03-26", "2027-04-21"];

/** Data e minuto do dia em Brasília (sem horário de verão desde 2019: UTC−3). */
function brasilia(ms) {
  const d = new Date(ms - 3 * 3600_000);
  return { dia: d.toISOString().slice(0, 10), semana: d.getUTCDay(), min: d.getUTCHours() * 60 + d.getUTCMinutes() };
}
const hm = (s) => { const [h, m] = s.split(":").map(Number); return h * 60 + (m || 0); };

/** Pregão aberto agora? Horário em B3_HORARIO (padrão 10:00-17:00, horário de Brasília). */
export function pregaoAberto(env = process.env, ms = Date.now()) {
  const [ini, fim] = (env.B3_HORARIO || "10:00-17:00").split("-").map(hm);
  const { dia, semana, min } = brasilia(ms);
  const extras = (env.B3_FERIADOS || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (semana === 0 || semana === 6 || FERIADOS.includes(dia) || extras.includes(dia)) return false;
  return min >= ini && min < fim;
}

/** Reais por dólar (USDC/BRL da CoinGecko), guardado por 60 s. */
export async function usdBrl(env = process.env) {
  if (fx && Date.now() - fx.t < 60_000) return fx.brl;
  const r = await cgProxy("simple/price", "ids=usd-coin&vs_currencies=brl", env);
  const brl = JSON.parse(r.body)?.["usd-coin"]?.brl;
  if (!(brl > 0)) { if (fx) return fx.brl; throw new Error("sem cotação do dólar"); }
  fx = { t: Date.now(), brl };
  return brl;
}

/** Cotação de uma ação na brapi: { brl, change, time (s) }. Um ativo por pedido (limite do plano grátis). */
async function fetchQuote(ticker, env) {
  const headers = { accept: "application/json" };
  if (env.BRAPI_TOKEN) headers.authorization = `Bearer ${env.BRAPI_TOKEN}`;
  const res = await fetch(BRAPI + encodeURIComponent(ticker), { headers, signal: AbortSignal.timeout(8_000) });
  if (!res.ok) throw new Error(`brapi respondeu ${res.status} para ${ticker}`);
  const x = (await res.json())?.results?.[0];
  const brl = Number(x?.regularMarketPrice);
  if (!(brl > 0)) throw new Error(`brapi sem preço para ${ticker}`);
  const time = Math.floor(Date.parse(x.regularMarketTime) / 1000) || Math.floor(Date.now() / 1000);
  return { brl, change: Number(x.regularMarketChangePercent ?? 0), time };
}

/** Cotações (com cache) de vários tickers. Se a brapi falhar, devolve a última boa (ou nada para aquele ticker). */
export async function b3Quotes(tickers, env = process.env) {
  const ttl = Number(env.B3_CACHE_S || 900) * 1000;
  const out = {};
  for (const t of [...new Set(tickers)]) {
    const hit = cache.get(t);
    if (hit && Date.now() - hit.t < ttl) { out[t] = hit.q; continue; }
    if (Date.now() - (failed.get(t) ?? 0) < 300_000) { if (hit) out[t] = hit.q; continue; }
    try {
      const q = await fetchQuote(t, env);
      cache.set(t, { t: Date.now(), q });
      failed.delete(t);
      out[t] = q;
    } catch (e) {
      failed.set(t, Date.now());
      if (hit) out[t] = hit.q;
      else console.error("b3", String(e?.message ?? e));
    }
  }
  return out;
}

/** Preço-alvo em US$ para cada ticker, pronto para o oráculo. Vazio fora do pregão. */
export async function b3TargetsUsd(tickers, env = process.env) {
  if (!tickers.length || !pregaoAberto(env)) return {};
  const [brl, quotes] = await Promise.all([usdBrl(env), b3Quotes(tickers, env)]);
  const maxAge = Number(env.B3_MAX_AGE_S || 3600);
  const now = Math.floor(Date.now() / 1000);
  const out = {};
  for (const [t, q] of Object.entries(quotes)) if (now - q.time <= maxAge) out[t] = { usd: q.brl / brl, time: q.time };
  return out;
}

const histCache = new Map(); // ticker -> { t, c }
/** Candles diários dos últimos 3 meses (limite do plano grátis), em reais: [ms, abertura, máxima, mínima, fechamento]. */
export async function b3History(ticker, env = process.env) {
  const hit = histCache.get(ticker);
  if (hit && Date.now() - hit.t < 3600_000) return hit.c;
  const headers = { accept: "application/json" };
  if (env.BRAPI_TOKEN) headers.authorization = `Bearer ${env.BRAPI_TOKEN}`;
  try {
    const res = await fetch(`${BRAPI}${encodeURIComponent(ticker)}?range=3mo&interval=1d`, { headers, signal: AbortSignal.timeout(8_000) });
    if (!res.ok) throw new Error(`brapi respondeu ${res.status}`);
    const rows = (await res.json())?.results?.[0]?.historicalDataPrice ?? [];
    const c = rows.filter((r) => r.open > 0 && r.close > 0).map((r) => [r.date * 1000, r.open, r.high, r.low, r.close]).sort((a, b) => a[0] - b[0]);
    histCache.set(ticker, { t: Date.now(), c });
    return c;
  } catch (e) {
    if (hit) return hit.c;
    throw e;
  }
}

function reply(res, status, body) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(body));
}

const TICKER = /^[A-Z]{4}[0-9]{1,2}$/;

/** /api/b3?symbols=PETR4,VALE3 → { open, usdbrl, quotes: { PETR4: { brl, usd, change, time } } } (para a tela)
 *  /api/b3?history=PETR4     → { usdbrl, candles } (diários, em US$ pelo dólar de hoje) */
export async function b3Handler(req, res, env = process.env) {
  try {
    const u = new URL(req.url, "http://localhost");
    const h = (u.searchParams.get("history") || "").toUpperCase();
    if (h) {
      if (!TICKER.test(h)) return reply(res, 400, { error: "ticker inválido" });
      const [brl, c] = await Promise.all([usdBrl(env).catch(() => null), b3History(h, env)]);
      return reply(res, 200, { usdbrl: brl, candles: brl ? c.map(([t, o, hi, lo, cl]) => [t, o / brl, hi / brl, lo / brl, cl / brl]) : [] });
    }
    const tickers = (u.searchParams.get("symbols") || "").split(",").map((s) => s.trim().toUpperCase()).filter((s) => TICKER.test(s)).slice(0, 20);
    const [brl, quotes] = await Promise.all([usdBrl(env).catch(() => null), b3Quotes(tickers, env)]);
    const out = {};
    for (const [t, q] of Object.entries(quotes)) out[t] = { ...q, usd: brl ? q.brl / brl : null };
    return reply(res, 200, { open: pregaoAberto(env), usdbrl: brl, quotes: out });
  } catch (e) {
    return reply(res, 502, { error: String(e?.message ?? e).slice(0, 200) });
  }
}
