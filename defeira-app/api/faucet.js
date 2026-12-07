// Vercel: /api/faucet  (tokens de teste para quem conecta uma carteira vazia)
// Variáveis: FAUCET_SECRET_KEY (base64), RPC_URL.
import { load } from "./_load.js";
export default async function handler(req, res) {
  const m = await load(() => import("../server/faucet.mjs"), res);
  if (m) return m.faucetHandler(req, res, process.env);
}
