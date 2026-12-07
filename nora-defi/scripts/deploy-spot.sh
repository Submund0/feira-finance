#!/usr/bin/env bash
# Deploy do swap de ações e moedas (nora_spot) na devnet + um balcão por ativo com estoque.
# Antes: o long/short precisa ter os mercados (npx tsx scripts/perps.ts upgrade-markets).
#   ./scripts/deploy-spot.sh --url "$(cat ~/.defeira-rpc)"
set -euo pipefail
cd "$(dirname "$0")/.."
CLUSTER="${CLUSTER:-devnet}"
KEYPAIR="${KEYPAIR:-$HOME/.config/solana/id.json}"
[[ "$CLUSTER" == *mainnet* ]] && { echo "Sem mainnet antes da auditoria." >&2; exit 1; }
[ -f build/nora_spot.so ] || { echo "falta build/nora_spot.so"; exit 1; }
[ -f "$CLUSTER.json" ] || { echo "falta $CLUSTER.json: rode scripts/deploy.sh antes"; exit 1; }
mkdir -p keys
[ -f keys/nora_spot-keypair.json ] || solana-keygen new --no-bip39-passphrase -s -o keys/nora_spot-keypair.json
SPOT_ID=$(solana-keygen pubkey keys/nora_spot-keypair.json)
echo "== deploy swap de ações → $SPOT_ID"
solana program deploy -u "${RPC:-$CLUSTER}" -k "$KEYPAIR" --program-id keys/nora_spot-keypair.json build/nora_spot.so
cd client
[ -d node_modules ] || npm install
npx tsx scripts/spot.ts init --config "../$CLUSTER.json" --spot-program "$SPOT_ID" "$@"
