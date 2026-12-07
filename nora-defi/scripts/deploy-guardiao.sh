#!/usr/bin/env bash
# Guardião (chave-mestra pós-quântica) na devnet. Pode rodar de novo se algo falhar no meio:
#  1. publica o nora_guardiao.so (pula se já estiver publicado);
#  2. cria o estado e a semente (mostra as 24 palavras: ANOTE NUM PAPEL);
#  3. entrega ao Guardião a chave-mestra do Kofre e faz uma atualização de teste com o MESMO código;
#  4. entrega ao Guardião a chave-mestra dele mesmo (a partir daí ele se governa sozinho);
#  5. mostra quem pode mudar cada contrato.
#   ./scripts/deploy-guardiao.sh --url "$(cat ~/.defeira-rpc)"
set -euo pipefail
cd "$(dirname "$0")/.."
CLUSTER="${CLUSTER:-devnet}"
KEYPAIR="${KEYPAIR:-$HOME/.config/solana/id.json}"
[[ "$CLUSTER" == *mainnet* ]] && { echo "Sem mainnet antes da auditoria." >&2; exit 1; }
for f in build/nora_guardiao.so build/nora_kofre.so "$CLUSTER.json"; do [ -f "$f" ] || { echo "falta $f"; exit 1; }; done
mkdir -p keys
[ -f keys/nora_guardiao-keypair.json ] || solana-keygen new --no-bip39-passphrase -s -o keys/nora_guardiao-keypair.json
GID=$(solana-keygen pubkey keys/nora_guardiao-keypair.json)
if solana program show -u "${RPC:-$CLUSTER}" "$GID" >/dev/null 2>&1; then
  echo "== Guardião já publicado: $GID"
else
  echo "== deploy do Guardião → $GID"
  solana program deploy -u "${RPC:-$CLUSTER}" -k "$KEYPAIR" --program-id keys/nora_guardiao-keypair.json build/nora_guardiao.so
fi
cd client
npm install --no-audit --no-fund >/dev/null
G="npx tsx scripts/guardiao.ts"
$G init    --config "../$CLUSTER.json" --guardiao-program "$GID" "$@"
$G adopt   --config "../$CLUSTER.json" --program kofre --yes "$@"
if [ ! -f ../keys/guardiao-teste-ok ]; then
  $G upgrade --config "../$CLUSTER.json" --program kofre --so ../build/nora_kofre.so "$@"
  date > ../keys/guardiao-teste-ok
fi
$G adopt   --config "../$CLUSTER.json" --program guardiao --yes "$@"
$G status  --config "../$CLUSTER.json" "$@"
echo
echo "Pronto. Agora publique o site: cd ../../defeira-app && npm run sync-config && npx vercel deploy --prod --yes"
