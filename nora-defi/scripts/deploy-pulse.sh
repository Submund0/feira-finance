#!/usr/bin/env bash
# Deploy do Pulse na devnet e criação do mercado SOL/USD (usa o USDC do devnet.json).
#   ./scripts/deploy-pulse.sh
set -euo pipefail
cd "$(dirname "$0")/.."
CLUSTER="${CLUSTER:-devnet}"
KEYPAIR="${KEYPAIR:-$HOME/.config/solana/id.json}"
[[ "$CLUSTER" == *mainnet* ]] && { echo "Sem mainnet antes da auditoria." >&2; exit 1; }
[ -f build/nora_pulse.so ] || { echo "falta build/nora_pulse.so (veja o README)"; exit 1; }
[ -f "$CLUSTER.json" ] || { echo "falta $CLUSTER.json: rode scripts/deploy.sh antes"; exit 1; }
mkdir -p keys
[ -f keys/nora_pulse-keypair.json ] || solana-keygen new --no-bip39-passphrase -s -o keys/nora_pulse-keypair.json
PULSE_ID=$(solana-keygen pubkey keys/nora_pulse-keypair.json)
echo "== deploy pulse → $PULSE_ID (saldo $(solana balance -u "$CLUSTER" -k "$KEYPAIR"))"
solana program deploy -u "$CLUSTER" -k "$KEYPAIR" --program-id keys/nora_pulse-keypair.json build/nora_pulse.so
cd client
[ -d node_modules ] || npm install
npx tsx scripts/pulse.ts init --url "$CLUSTER" --keypair "$KEYPAIR" --config "../$CLUSTER.json" --pulse-program "$PULSE_ID" "$@"
echo
echo "Agora deixe o keeper rodando num terminal:  cd client && npx tsx scripts/pulse.ts keeper --config ../$CLUSTER.json"
