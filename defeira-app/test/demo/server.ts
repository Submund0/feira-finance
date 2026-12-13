/**
 * Modo demonstração local da Feira Finance: dados de verdade (LiteSVM com os .so reais), sem rede.
 *
 *   npx vite build                    (o site buildado em dist/)
 *   npx tsx test/demo/server.ts       (sobe em http://127.0.0.1:4180)
 *
 * Serve dist/, /devnet.json (config da demo), POST /api/rpc (JSON-RPC na LiteSVM), /api/cg (respostas fixas
 * de cg-fixture.json), /api/price (publica o preço no oráculo da LiteSVM), /api/faucet, /api/kofre e
 * /api/pulse (respostas simples). Cabeçalhos (CSP incluída) iguais aos de vercel.json.
 * Variáveis: PORT (4180), HOST (127.0.0.1), DIST (dist/), SO_DIR (../nora-defi/build).
 */
import * as http from "http";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import { PublicKey, Transaction, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, createMintToInstruction, getAssociatedTokenAddressSync } from "../../src/lib/token";
import { buildDemo } from "./state";
import { makeRpc } from "./rpc";
import { FailedTransactionMetadata } from "../svm";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP = path.join(__dirname, "..", "..");
const DIST = process.env.DIST ?? path.join(APP, "dist");
const PORT = Number(process.env.PORT ?? 4180);
const HOST = process.env.HOST ?? "127.0.0.1";

// Cabeçalhos da Vercel (vercel.json), incluindo a Content-Security-Policy
const vercel = JSON.parse(fs.readFileSync(path.join(APP, "vercel.json"), "utf8"));
const HEADERS: [string, string][] = (vercel.headers ?? []).filter((h: any) => h.source === "/(.*)").flatMap((h: any) => h.headers.map((x: any) => [x.key, x.value]));

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".webp": "image/webp",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".txt": "text/plain; charset=utf-8", ".webmanifest": "application/manifest+json",
};

const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, "cg-fixture.json"), "utf8"));

console.log("[demo] montando o estado na LiteSVM…");
const t0 = Date.now();
const demo = await buildDemo((s) => console.log("[demo] " + s));
const rpc = makeRpc(demo);
console.log(`[demo] estado pronto em ${Date.now() - t0} ms · carteira demo ${demo.wallet.publicKey.toBase58()}`);

// O oráculo publica preço novo a cada 20 s (como o servidor de produção faz sob demanda)
setInterval(() => { demo.syncClock(); demo.postPrices().catch((e) => console.error("[demo] oráculo", e)); }, 20_000).unref();

/** Resposta da CoinGecko a partir da fixture, com os horários deslocados para terminar agora. */
function cg(u: URL): { status: number; body: unknown } {
  const p = (u.searchParams.get("path") ?? "").replace(/^\/+/, "");
  const shift = Math.floor((Date.now() - fixture.generatedAt) / 1_800_000) * 1_800_000; // em passos de 30 min
  if (p === "simple/price") {
    const ids = (u.searchParams.get("ids") ?? "").split(",").filter(Boolean);
    const all = fixture["simple/price"];
    return { status: 200, body: ids.length ? Object.fromEntries(ids.filter((i) => all[i]).map((i) => [i, all[i]])) : all };
  }
  if (p === "coins/markets") {
    const ids = (u.searchParams.get("ids") ?? "").split(",").filter(Boolean);
    return { status: 200, body: fixture["coins/markets"].filter((c: any) => !ids.length || ids.includes(c.id)) };
  }
  let m = p.match(/^coins\/([a-z0-9-]+)\/ohlc$/);
  if (m) {
    const s = fixture.ohlc[m[1]];
    if (!s) return { status: 404, body: { error: "coin not found" } };
    const days = u.searchParams.get("days") ?? "1";
    const rows = s[days] ?? s["1"];
    return { status: 200, body: rows.map((r: number[]) => [r[0] + shift, ...r.slice(1)]) };
  }
  m = p.match(/^coins\/([a-z0-9-]+)\/market_chart$/);
  if (m) {
    const s = fixture.market_chart[m[1]]?.["1"];
    if (!s) return { status: 404, body: { error: "coin not found" } };
    return { status: 200, body: { prices: s.prices.map((r: number[]) => [r[0] + shift, r[1]]) } };
  }
  if (p === "onchain/networks/solana/trending_pools") {
    const t = structuredClone(fixture["onchain/networks/solana/trending_pools"]);
    for (const d of t.data) d.attributes.pool_created_at = new Date(Date.parse(d.attributes.pool_created_at) + shift).toISOString();
    return { status: 200, body: t };
  }
  return { status: 400, body: { error: "endpoint não permitido" } };
}

/** Faucet da demo: 100 tUSDC + 500 tBRS (+ 1 SOL) para quem não tem. */
async function faucet(addr: string) {
  const owner = new PublicKey(addr);
  const cfg = demo.cfg, admin = demo.admin;
  const gave: string[] = [];
  const ixs = [];
  for (const [sym, amt] of [["USDC", 100_000_000n], ["BRS", 500_000_000n]] as const) {
    const t = cfg.tokens[sym]!;
    const ata = getAssociatedTokenAddressSync(t.mint, owner, true, t.program);
    const cur = demo.svm.getAccount(ata);
    if (cur && Buffer.from(cur.data).readBigUInt64LE(64) > 0n) continue;
    ixs.push(createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, ata, owner, t.mint, t.program), createMintToInstruction(t.mint, ata, admin.publicKey, amt, [], t.program));
    gave.push(sym === "USDC" ? "100 tUSDC" : "500 tBRS");
  }
  if ((demo.svm.getAccount(owner)?.lamports ?? 0n) < 10_000_000n) { demo.svm.airdrop(owner, BigInt(LAMPORTS_PER_SOL)); gave.push("1 SOL"); }
  if (!ixs.length) return { ok: true, gave, note: "Você já tem tokens de teste." };
  demo.svm.expireBlockhash();
  const tx = new Transaction({ feePayer: admin.publicKey, recentBlockhash: demo.svm.latestBlockhash() }).add(...ixs);
  await tx.sign(admin);
  const r = await demo.svm.sendTransaction(tx);
  if (r instanceof FailedTransactionMetadata) return { ok: false, error: "faucet falhou" };
  return { ok: true, gave, sig: Buffer.from(r.signature()).toString("hex").slice(0, 16) };
}

const readBody = (req: http.IncomingMessage) => new Promise<string>((res, rej) => {
  let s = ""; req.setEncoding("utf8"); req.on("data", (c) => { s += c; if (s.length > 5_000_000) req.destroy(); }); req.on("end", () => res(s)); req.on("error", rej);
});

function send(res: http.ServerResponse, status: number, body: string | Buffer, type: string, extra: Record<string, string> = {}) {
  for (const [k, v] of HEADERS) res.setHeader(k, v);
  res.setHeader("content-type", type);
  res.setHeader("cache-control", "no-store");
  for (const [k, v] of Object.entries(extra)) res.setHeader(k, v);
  res.statusCode = status;
  res.end(body);
}
const json = (res: http.ServerResponse, status: number, obj: unknown) => send(res, status, typeof obj === "string" ? obj : JSON.stringify(obj), "application/json; charset=utf-8");

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const p = u.pathname;
    if (p === "/api/rpc") {
      if (req.method !== "POST") return json(res, 405, { error: "use POST" });
      return json(res, 200, rpc(await readBody(req)));
    }
    if (p === "/devnet.json") return json(res, 200, demo.raw);
    if (p === "/demo.json") return json(res, 200, demo.info);
    if (p === "/api/cg") { const r = cg(u); return json(res, r.status, r.body); }
    if (p === "/api/price") {
      if (u.searchParams.get("liquidate")) return json(res, 200, { ok: true, checked: 0, liquidated: [] });
      const symbols = (u.searchParams.get("symbols") ?? "").split(",").filter(Boolean);
      demo.syncClock();
      await demo.postPrices(symbols);
      return json(res, 200, { ok: true, updated: symbols.length, markets: symbols });
    }
    if (p === "/api/faucet") {
      if (req.method !== "POST") return json(res, 405, { error: "use POST" });
      const body = JSON.parse((await readBody(req)) || "{}");
      return json(res, 200, await faucet(String(body.address ?? "")));
    }
    if (p === "/api/kofre") return json(res, 503, { ok: false, error: "Na demonstração o saque vai pela carteira.", kind: "server" });
    if (p === "/api/pulse") return json(res, 200, { ok: true, note: "Up/Down fora desta versão." });
    if (p === "/api/health") return json(res, 200, { ok: true, demo: true, slot: Number(demo.slot()) });
    if (p.startsWith("/api/")) return json(res, 404, { error: "não existe na demo" });

    // Arquivos do site buildado (SPA: o resto cai no index.html)
    let file = path.normalize(path.join(DIST, decodeURIComponent(p)));
    if (!file.startsWith(DIST)) return send(res, 403, "proibido", "text/plain");
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(DIST, "index.html");
    if (!fs.existsSync(file)) return send(res, 500, "dist/ não existe: rode `npx vite build` antes.", "text/plain; charset=utf-8");
    return send(res, 200, fs.readFileSync(file), MIME[path.extname(file)] ?? "application/octet-stream");
  } catch (e: any) {
    console.error("[demo]", req.url, e);
    json(res, 500, { error: String(e?.message ?? e) });
  }
});
server.listen(PORT, HOST, () => console.log(`[demo] http://${HOST}:${PORT}  (Ctrl+C para parar)`));
