#!/usr/bin/env bash
# Deploy dos dois programas + setup completo na devnet.
#   ./scripts/deploy.sh            (devnet, carteira padrão do Solana CLI)
#   CLUSTER=devnet KEYPAIR=~/minha.json ./scripts/deploy.sh
# Requisitos: Solana CLI (solana --version), Node 20+, ~1 SOL de devnet (solana airdrop 2).
set -euo pipefail
cd "$(dirname "$0")/.."

CLUSTER="${CLUSTER:-devnet}"
KEYPAIR="${KEYPAIR:-$HOME/.config/solana/id.json}"
if [[ "$CLUSTER" == *mainnet* ]]; then
  echo "Este script não faz deploy em mainnet. Use-o só depois da auditoria, de forma manual." >&2; exit 1
fi

[ -f build/nora_pool.so ] && [ -f build/nora_stake.so ] || { echo "faltam os .so em build/ (veja o README)"; exit 1; }

# IDs fixos dos programas: as keypairs ficam em keys/ (NÃO publique isso; é a chave de upgrade)
mkdir -p keys
[ -f keys/nora_pool-keypair.json ]  || solana-keygen new --no-bip39-passphrase -s -o keys/nora_pool-keypair.json
[ -f keys/nora_stake-keypair.json ] || solana-keygen new --no-bip39-passphrase -s -o keys/nora_stake-keypair.json
POOL_ID=$(solana-keygen pubkey keys/nora_pool-keypair.json)
STAKE_ID=$(solana-keygen pubkey keys/nora_stake-keypair.json)

echo "== cluster $CLUSTER | carteira $(solana-keygen pubkey "$KEYPAIR") | saldo $(solana balance -u "$CLUSTER" -k "$KEYPAIR")"
echo "== deploy pool  → $POOL_ID"
solana program deploy -u "$CLUSTER" -k "$KEYPAIR" --program-id keys/nora_pool-keypair.json build/nora_pool.so
echo "== deploy stake → $STAKE_ID"
solana program deploy -u "$CLUSTER" -k "$KEYPAIR" --program-id keys/nora_stake-keypair.json build/nora_stake.so

echo "== setup (mints de teste, pool com liquidez, stake pools financiadas)"
cd client
[ -d node_modules ] || npm install
npx tsx scripts/setup.ts --url "$CLUSTER" --keypair "$KEYPAIR" \
  --pool-program "$POOL_ID" --stake-program "$STAKE_ID" --out "../$CLUSTER.json" "$@"
echo
echo "Pronto. Para testar: cd client && npx tsx scripts/demo.ts --url $CLUSTER --keypair $KEYPAIR --pool-program $POOL_ID --stake-program $STAKE_ID --config ../$CLUSTER.json"
