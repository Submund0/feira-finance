// RPC da Solana pelo servidor: o navegador chama /api/rpc e o servidor repassa para o RPC_URL (Helius).
// Assim a chave do RPC nunca vai para o navegador, e o site não depende do RPC público da devnet (que dá 429).
// Só repassa métodos que o app usa (leitura, simulação e envio de transação já assinada pela carteira).

const PUBLIC_DEVNET = "https://api.devnet.solana.com";
const MAX_BATCH = 25;
const MAX_BODY = 256 * 1024;

const ALLOWED = new Set([
  "getAccountInfo", "getMultipleAccounts", "getBalance", "getTokenAccountBalance", "getTokenAccountsByOwner",
  "getTokenSupply", "getTokenLargestAccounts", "getProgramAccounts", "getParsedAccountInfo",
  "getLatestBlockhash", "getBlockHeight", "getSlot", "getEpochInfo", "getBlockTime", "getGenesisHash", "getVersion", "getHealth",
  "getMinimumBalanceForRentExemption", "getFeeForMessage", "getRecentPrioritizationFees",
  "getSignatureStatuses", "getSignaturesForAddress", "getTransaction",
  "simulateTransaction", "sendTransaction", "isBlockhashValid",
]);

const hide = (msg) => String(msg ?? "").replace(/https?:\/\/\S+/g, "[rpc]").replace(/api[-_]?key=\S+/gi, "api-key=[oculto]").slice(0, 200);

function readBody(req) {
  if (req.body !== undefined) return Promise.resolve(typeof req.body === "string" ? req.body : JSON.stringify(req.body));
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", (c) => { size += c.length; if (size > MAX_BODY) { reject(new Error("pedido grande demais")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

export async function rpcHandler(req, res, env) {
  if (req.method === "OPTIONS") { res.statusCode = 204; return res.end(); }
  if (req.method !== "POST") return send(res, 405, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Use POST." } });

  const upstream = env.RPC_URL || env.VITE_RPC_URL || PUBLIC_DEVNET;
  if (/mainnet/i.test(upstream)) return send(res, 500, { jsonrpc: "2.0", id: null, error: { code: -32000, message: "Este servidor só fala com a devnet." } });

  let payload;
  try {
    const text = await readBody(req);
    if (text.length > MAX_BODY) throw new Error("pedido grande demais");
    payload = JSON.parse(text);
  } catch (e) {
    return send(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: hide(e?.message ?? "JSON inválido") } });
  }

  const list = Array.isArray(payload) ? payload : [payload];
  if (!list.length || list.length > MAX_BATCH) return send(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: `De 1 a ${MAX_BATCH} pedidos por vez.` } });
  const bad = list.find((x) => !x || typeof x.method !== "string" || !ALLOWED.has(x.method));
  if (bad) return send(res, 403, { jsonrpc: "2.0", id: bad?.id ?? null, error: { code: -32601, message: `Método não liberado: ${String(bad?.method).slice(0, 40)}` } });

  try {
    const r = await fetch(upstream, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
    const text = await r.text();
    res.statusCode = r.status;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    return res.end(text);
  } catch (e) {
    return send(res, 502, { jsonrpc: "2.0", id: null, error: { code: -32000, message: hide(e?.message ?? e) } });
  }
}
