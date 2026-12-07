// Vercel: /api/pulse  (keeper do jogo Pulse; só responde com PULSE_KEEPER=1)
// Variáveis: ORACLE_SECRET_KEY (base64), RPC_URL.
import { load } from "./_load.js";
export default async function handler(req, res) {
  const m = await load(() => import("../server/pulse.mjs"), res);
  if (m) return m.pulseHandler(req, res, process.env);
}
