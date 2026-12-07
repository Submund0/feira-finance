// Vercel: /api/price?symbols=TSLAx  (atualiza preços velhos)  e  /api/price?liquidate=1 (liquida quem perdeu a margem)
// Variáveis: ORACLE_SECRET_KEY (base64), RPC_URL, COINGECKO_API_KEY.
import { load } from "./_load.js";
export default async function handler(req, res) {
  const m = await load(() => import("../server/oracle.mjs"), res);
  if (m) return m.oracleHandler(req, res, process.env);
}
