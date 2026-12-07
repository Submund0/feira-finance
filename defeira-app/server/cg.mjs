// Proxy da CoinGecko API: a chave fica no servidor (variável COINGECKO_API_KEY), nunca no navegador.
// Usado pelo Vite em desenvolvimento (vite.config.ts) e pela Vercel em produção (api/cg.js).
// Só repassa os endpoints que o app usa e guarda as respostas por um tempo curto (economiza créditos).

const ALLOW = [
  /^simple\/price$/,
  /^coins\/[a-z0-9-]+\/market_chart$/,
  /^coins\/[a-z0-9-]+\/ohlc$/,
  /^coins\/markets$/,
  /^onchain\/networks\/solana\/trending_pools$/,
  /^onchain\/networks\/solana\/pools\/[1-9A-HJ-NP-Za-km-z]{32,44}$/,
];
const TTL = { "simple/price": 30_000, market_chart: 120_000, ohlc: 60_000, "coins/markets": 600_000, trending_pools: 60_000 };
const cache = new Map();
const hits = new Map(); // ip -> [início da janela, pedidos]
const PER_MIN = 60;

export async function cgProxy(path, search, env = process.env) {
  path = String(path || "").replace(/^\/+/, "");
  if (!ALLOW.some((r) => r.test(path))) return { status: 400, body: JSON.stringify({ error: "endpoint não permitido" }) };
  const key = env.COINGECKO_API_KEY || "";
  const demo = (env.COINGECKO_PLAN || "").toLowerCase() === "demo";
  const base = !key ? "https://api.coingecko.com/api/v3" : demo ? "https://api.coingecko.com/api/v3" : "https://pro-api.coingecko.com/api/v3";
  const headers = { accept: "application/json" };
  if (key) headers[demo ? "x-cg-demo-api-key" : "x-cg-pro-api-key"] = key;
  const url = `${base}/${path}${search ? (search.startsWith("?") ? search : "?" + search) : ""}`;
  const ttl = Object.entries(TTL).find(([k]) => path.includes(k))?.[1] ?? 60_000;
  const hit = cache.get(url);
  if (hit && Date.now() - hit.t < ttl) return hit.r;
  for (let i = 0; i < 3; i++) {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(8_000) });
    if (res.status === 429 && i < 2) { await new Promise((z) => setTimeout(z, 1000 * (i + 1))); continue; }
    const r = { status: res.status, body: await res.text() };
    if (res.ok) cache.set(url, { t: Date.now(), r });
    else if (hit) return hit.r; // falhou: serve a última resposta boa
    return r;
  }
}

/** Middleware no formato (req, res) do Node — serve /api/cg?path=simple/price&ids=... */
export async function cgHandler(req, res, env) {
  try {
    // Limite por IP e tamanho máximo do pedido: ninguém queima os créditos da API variando parâmetros
    const ip = String(req.headers?.["x-forwarded-for"] || req.socket?.remoteAddress || "?").split(",")[0].trim();
    const h = hits.get(ip) ?? [0, 0];
    if (Date.now() - h[0] > 60_000) { h[0] = Date.now(); h[1] = 0; }
    h[1]++; hits.set(ip, h);
    if (h[1] > PER_MIN) { res.statusCode = 429; res.setHeader("content-type", "application/json"); return res.end(JSON.stringify({ error: "muitos pedidos" })); }
    if (String(req.url ?? "").length > 600) { res.statusCode = 414; res.setHeader("content-type", "application/json"); return res.end(JSON.stringify({ error: "pedido grande demais" })); }
    const u = new URL(req.url, "http://localhost");
    const path = u.searchParams.get("path");
    u.searchParams.delete("path");
    const r = await cgProxy(path, u.searchParams.toString(), env);
    res.statusCode = r.status;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.setHeader("cache-control", "public, max-age=20");
    res.end(r.body);
  } catch (e) {
    res.statusCode = 502;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ error: "CoinGecko indisponível" }));
  }
}
