// Vercel: /api/cg?path=simple/price&ids=... (a chave fica na variável COINGECKO_API_KEY do projeto)
import { cgHandler } from "../server/cg.mjs";
export default function handler(req, res) { return cgHandler(req, res, process.env); }
