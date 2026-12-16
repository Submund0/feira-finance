import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'
import type { Plugin } from 'vite'
// @ts-expect-error módulo JS do servidor (sem tipos)
import { cgHandler } from './server/cg.mjs'
// @ts-expect-error módulo JS do servidor (sem tipos)
import { faucetHandler } from './server/faucet.mjs'
// @ts-expect-error módulo JS do servidor (sem tipos)
import { oracleHandler } from './server/oracle.mjs'
// @ts-expect-error módulo JS do servidor (sem tipos)
import { b3Handler } from './server/b3.mjs'
// @ts-expect-error módulo JS do servidor (sem tipos)
import { pulseHandler } from './server/pulse.mjs'
// @ts-expect-error módulo JS do servidor (sem tipos)
import { kofreHandler } from './server/kofre.mjs'
// @ts-expect-error módulo JS do servidor (sem tipos)
import { rpcHandler } from './server/rpc.mjs'

/** Em desenvolvimento, /api/cg, /api/faucet e /api/price são servidos aqui mesmo (as chaves ficam só no servidor). */
function coingeckoProxy(env: Record<string, string>): Plugin {
  return {
    name: 'coingecko-proxy',
    configureServer(server) {
      server.middlewares.use('/api/cg', (req, res) => {
        req.url = '/api/cg' + (req.url ?? '')
        cgHandler(req, res, env)
      })
      // Faucet de teste (FAUCET_SECRET_KEY e RPC_URL/VITE_RPC_URL no .env, só no servidor)
      server.middlewares.use('/api/faucet', (req, res) => { faucetHandler(req, res, env) })
      // Oráculo do long/short (ORACLE_SECRET_KEY no .env, só no servidor)
      server.middlewares.use('/api/price', (req, res) => {
        req.url = '/api/price' + (req.url ?? '')
        oracleHandler(req, res, env)
      })
      // Cotações da B3 (brapi) para os mercados de ações brasileiras
      server.middlewares.use('/api/b3', (req, res) => {
        req.url = '/api/b3' + (req.url ?? '')
        b3Handler(req, res, env)
      })
      // Keeper sob demanda do Pulse (mesma carteira do oráculo)
      server.middlewares.use('/api/pulse', (req, res) => { pulseHandler(req, res, env) })
      // Saque do Kofre pago pelo servidor (mesma carteira do faucet)
      server.middlewares.use('/api/kofre', (req, res) => { kofreHandler(req, res, env) })
      // RPC da Solana pelo servidor (a chave do RPC_URL não vai para o navegador)
      server.middlewares.use('/api/rpc', (req, res) => { rpcHandler(req, res, env) })
    },
  }
}

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  // Sem prefixo VITE_: COINGECKO_API_KEY NÃO vai para o navegador
  const env = loadEnv(mode, process.cwd(), '')
  return { plugins: [react(), coingeckoProxy(env)] }
})
