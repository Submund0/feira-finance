// Vercel: /api/b3?symbols=PETR4,VALE3 (cotações da B3 para a tela). Variáveis: BRAPI_TOKEN (opcional), COINGECKO_API_KEY.
import { load } from "./_load.js";
export default async function handler(req, res) {
  const m = await load(() => import("../server/b3.mjs"), res);
  if (m) return m.b3Handler(req, res, process.env);
}
