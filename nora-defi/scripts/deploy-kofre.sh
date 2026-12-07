#!/usr/bin/env bash
# Deploy do Kofre (cofre pós-quântico, nora_kofre) na devnet: publica o programa, grava no config
# e roda um teste de fumaça com 1 tUSDC (guarda, simula uma assinatura falsa, tira de volta).
#   ./scripts/deploy-kofre.sh --url "$(cat ~/.defeira-rpc)"
set -euo pipefail
cd "$(dirname "$0")/.."
CLUSTER="${CLUSTER:-devnet}"
KEYPAIR="${KEYPAIR:-$HOME/.config/solana/id.json}"
[[ "$CLUSTER" == *mainnet* ]] && { echo "Sem mainnet antes da auditoria." >&2; exit 1; }
[ -f build/nora_kofre.so ] || { echo "falta build/nora_kofre.so"; exit 1; }
[ -f "$CLUSTER.json" ] || { echo "falta $CLUSTER.json: rode scripts/deploy.sh antes"; exit 1; }
mkdir -p keys
[ -f keys/nora_kofre-keypair.json ] || solana-keygen new --no-bip39-passphrase -s -o keys/nora_kofre-keypair.json
KOFRE_ID=$(solana-keygen pubkey keys/nora_kofre-keypair.json)
echo "== deploy do Kofre → $KOFRE_ID"
solana program deploy -u "${RPC:-$CLUSTER}" -k "$KEYPAIR" --program-id keys/nora_kofre-keypair.json build/nora_kofre.so
cd client
[ -d node_modules ] || npm install
npx tsx scripts/kofre.ts register --config "../$CLUSTER.json" --kofre-program "$KOFRE_ID" "$@"
npx tsx scripts/kofre.ts smoke --config "../$CLUSTER.json" "$@"
echo "Pronto. Agora: cd ../../defeira-app && npm run sync-config && npx vercel deploy --prod --yes"
