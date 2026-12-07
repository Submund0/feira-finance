// Vercel: /api/health  diagnóstico sem segredos: quais variáveis EXISTEM (só sim/não)
// e se cada módulo do servidor carrega.
import fs from "node:fs";
import path from "node:path";
export default async function handler(req, res) {
  const out = { devnetJson: fs.existsSync(path.join(process.cwd(), "public", "devnet.json")), env: {}, modules: {} };
  for (const n of ["VITE_RPC_URL", "RPC_URL", "COINGECKO_API_KEY", "COINGECKO_PLAN", "FAUCET_SECRET_KEY", "ORACLE_SECRET_KEY", "PULSE_KEEPER"]) out.env[n] = !!process.env[n];
  const mods = { cg: () => import("../server/cg.mjs"), oracle: () => import("../server/oracle.mjs"), faucet: () => import("../server/faucet.mjs"), pulse: () => import("../server/pulse.mjs"), kofre: () => import("../server/kofre.mjs"), rpc: () => import("../server/rpc.mjs"), web3: () => import("@solana/web3.js"), splToken: () => import("@solana/spl-token") };
  for (const [k, f] of Object.entries(mods)) {
    try { await f(); out.modules[k] = "ok"; } catch (e) { out.modules[k] = String(e?.message ?? e).replace(/https?:\/\/\S+/g, "[url]").slice(0, 300); }
  }
  res.statusCode = 200;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(out, null, 2));
}
