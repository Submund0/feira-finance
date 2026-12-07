#!/usr/bin/env bash
# Deploy do long/short (nora_perps) na devnet + cofre, 7 mercados de ações tokenizadas e oráculo.
#   ./scripts/deploy-perps.sh --url "$(cat ~/.defeira-rpc)"
set -euo pipefail
cd "$(dirname "$0")/.."
CLUSTER="${CLUSTER:-devnet}"
KEYPAIR="${KEYPAIR:-$HOME/.config/solana/id.json}"
[[ "$CLUSTER" == *mainnet* ]] && { echo "Sem mainnet antes da auditoria." >&2; exit 1; }
[ -f build/nora_perps.so ] || { echo "falta build/nora_perps.so"; exit 1; }
[ -f "$CLUSTER.json" ] || { echo "falta $CLUSTER.json: rode scripts/deploy.sh antes"; exit 1; }
mkdir -p keys
[ -f keys/nora_perps-keypair.json ] || solana-keygen new --no-bip39-passphrase -s -o keys/nora_perps-keypair.json
PERPS_ID=$(solana-keygen pubkey keys/nora_perps-keypair.json)
echo "== deploy perps → $PERPS_ID (saldo $(solana balance -u "$CLUSTER" -k "$KEYPAIR"))"
solana program deploy -u "${RPC:-$CLUSTER}" -k "$KEYPAIR" --program-id keys/nora_perps-keypair.json build/nora_perps.so
cd client
[ -d node_modules ] || npm install
npx tsx scripts/perps.ts init --config "../$CLUSTER.json" --perps-program "$PERPS_ID" "$@"
