#!/usr/bin/env bash
# Publica o app na Vercel (produção) com as variáveis do servidor, sem mostrar nenhum valor na tela.
#   cd ~/nora/defeira-app && bash scripts/deploy-vercel.sh
# Na primeira vez a Vercel pede login (abre um link no navegador) e cria o projeto.
# As variáveis vêm de .env, .env.local ou .env.production (nessa ordem). O RPC, se não estiver em
# nenhum deles, vem de ~/.defeira-rpc (o arquivo criado na configuração da Helius).
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .env ] || [ -f .env.local ] || { echo "falta o .env (as chaves do servidor)"; exit 1; }
V="npx --yes vercel@latest"

get() {
  local name="$1" f v
  for f in .env .env.local .env.production .env.production.local; do
    [ -f "$f" ] || continue
    v=$(grep -E "^${name}=" "$f" | tail -1 | cut -d= -f2- || true)
    v="${v%\"}"; v="${v#\"}"; v="${v%\'}"; v="${v#\'}"
    [ -n "$v" ] && { printf '%s' "$v"; return 0; }
  done
  return 0
}
RPC=$(get VITE_RPC_URL); [ -z "$RPC" ] && RPC=$(get RPC_URL)
[ -z "$RPC" ] && [ -f "$HOME/.defeira-rpc" ] && RPC=$(tr -d '\r\n' < "$HOME/.defeira-rpc")
case "$RPC" in *mainnet*) echo "o RPC configurado é de mainnet: o app de teste só roda na devnet"; exit 1;; esac

npm run sync-config >/dev/null
$V whoami >/dev/null 2>&1 || $V login
[ -d .vercel ] || $V link --yes
echo "== variáveis do servidor (valores não aparecem)"
# O navegador fala com o RPC por /api/rpc: a chave fica só no servidor (RPC_URL). VITE_RPC_URL iria para o
# código do site, à vista de todos, então é removida.
$V env rm VITE_RPC_URL production --yes >/dev/null 2>&1 || true
for NAME in RPC_URL COINGECKO_API_KEY COINGECKO_PLAN FAUCET_SECRET_KEY ORACLE_SECRET_KEY; do
  if [ "$NAME" = RPC_URL ]; then VAL="$RPC"; else VAL=$(get "$NAME"); fi
  [ -z "$VAL" ] && { echo "  $NAME: não encontrado, pulando"; continue; }
  $V env rm "$NAME" production --yes >/dev/null 2>&1 || true
  printf '%s' "$VAL" | $V env add "$NAME" production >/dev/null
  echo "  $NAME ok"
done
echo "== publicando (leva 1 a 2 minutos)"
$V deploy --prod --yes
echo "Pronto. Confira em https://feirafinance-app.vercel.app/api/health: RPC_URL precisa dar true (VITE_RPC_URL fica false, de propósito)."
