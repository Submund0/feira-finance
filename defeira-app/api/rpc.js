// Vercel: /api/rpc repassa para o RPC_URL do projeto (a chave do RPC fica só no servidor)
import { rpcHandler } from "../server/rpc.mjs";
export default function handler(req, res) { return rpcHandler(req, res, process.env); }
