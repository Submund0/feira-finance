// Vercel: /api/kofre  (saque do Kofre sem abrir a carteira: o servidor paga a taxa e envia o saque já assinado)
// Variáveis: FAUCET_SECRET_KEY (base64), RPC_URL.
import { load } from "./_load.js";
export default async function handler(req, res) {
  const m = await load(() => import("../server/kofre.mjs"), res);
  if (m) return m.kofreHandler(req, res, process.env);
}
