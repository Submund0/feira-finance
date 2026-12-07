#!/usr/bin/env bash
# Publica a Defeira Finance no GitHub sem nenhum segredo.
#
#   cd ~/nora/nora-defi
#   bash scripts/publicar-github.sh              # ENSAIO: monta a cópia limpa e procura segredos. Não publica nada.
#   bash scripts/publicar-github.sh --publicar   # cria o repositório PÚBLICO e envia (só passa se o ensaio estiver limpo)
#
# Espera o app ao lado: ~/nora/defeira-app. A cópia vai para ~/nora/_publicar/defeira-finance, só com o código.
# Fica de fora: keys/ (chaves dos programas, do faucet, do oráculo e a semente do Guardião), .env, node_modules,
# .lake, dist, .vercel, target, pm-bin (binários de terceiros), local.json, logs, zips e o histórico do git.
# Se achar qualquer coisa com cara de segredo, para sem publicar e mostra só o arquivo e a linha, nunca o valor.
# Repositório: Submund0/defeira-finance (para outro nome: REPO=dono/nome bash scripts/publicar-github.sh).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
root="$(dirname "$here")"
REPO="${REPO:-Submund0/defeira-finance}"
out="$root/_publicar/defeira-finance"
publicar=0; [ "${1:-}" = "--publicar" ] && publicar=1

[ "$(basename "$here")" = "nora-defi" ] || { echo "ERRO: rode de dentro de nora-defi (achei $here)"; exit 1; }
[ -d "$root/defeira-app" ] || { echo "ERRO: não achei $root/defeira-app (o app precisa estar ao lado de nora-defi)"; exit 1; }
[ -f "$here/publicar/README.md" ] || { echo "ERRO: falta $here/publicar/README.md (o README em inglês)"; exit 1; }

echo "== Montando a cópia limpa em $out"
rm -rf "$out"; mkdir -p "$out"
tar -C "$root" -cf - \
  --exclude='.git' --exclude='node_modules' --exclude='.lake' --exclude='keys' --exclude='.env' --exclude='.env.*' \
  --exclude='dist' --exclude='dist-ssr' --exclude='.vercel' --exclude='target' --exclude='pm-bin' --exclude='publicar' \
  --exclude='local.json' --exclude='*.bak' --exclude='*.log' --exclude='*.zip' --exclude='*.pem' --exclude='*.key' \
  --exclude='id.json' --exclude='*keypair*.json' --exclude='*seed*.json' --exclude='*pendente*.json' --exclude='.DS_Store' \
  nora-defi defeira-app | tar -C "$out" -xf -
[ -f "$root/defeira-app/.env.example" ] && cp "$root/defeira-app/.env.example" "$out/defeira-app/.env.example"
cp "$here/publicar/README.md" "$out/README.md"
cat > "$out/.gitignore" <<'EOF'
# Nunca vão para o git: chaves, segredos e coisas geradas
keys/
.env
.env.*
!.env.example
node_modules/
.lake/
dist/
.vercel/
target/
pm-bin/
local.json
*.log
EOF

echo "== Procurando segredos"
fail=0
# mostra "arquivo:linha:" inteiro e esconde o conteúdo suspeito (listas de números e textos longos)
mask() { perl -CSD -pe 'if (/^([^:]+:\d+:)(.*)$/) { my ($p, $c) = ($1, $2); $c =~ s/(\d{1,3}\s*,\s*){4,}\d{0,3}/.../g; $c =~ s/([A-Za-z0-9_-]{4})[A-Za-z0-9_+\/=-]{8,}/$1.../g; $_ = "$p " . substr($c, 0, 110) . "\n"; }'; }
hit() { # $1 = o que é; $2 = regex PCRE; $3 = arquivos a ignorar (glob, opcional)
  local found
  found="$(grep -rInP --binary-files=without-match ${3:+--exclude="$3"} "$2" "$out" 2>/dev/null || true)"
  if [ -n "$found" ]; then
    echo "  [!] $1:"; printf '%s\n' "$found" | sed "s#^$out/##" | mask | head -20; fail=1
  fi
}
hit "chave Solana em lista de 64 números" '\[\s*\d{1,3}(\s*,\s*\d{1,3}){63}\s*\]'
hit "chave Solana em base58 (64 bytes)" '(?<!/tx/)(?<![A-Za-z0-9])[1-9A-HJ-NP-Za-km-z]{86,90}(?![A-Za-z0-9])'
hit "URL ou texto com api-key" '(?i)api[-_]?key=[A-Za-z0-9-]{8,}'
hit "chave da CoinGecko" 'CG-[A-Za-z0-9]{16,}'
hit "variável de segredo com valor" '(FAUCET_SECRET_KEY|ORACLE_SECRET_KEY|COINGECKO_API_KEY|VITE_RPC_URL|RPC_URL)\s*=\s*["'"'"']?[A-Za-z0-9\[]{8,}'
hit "chave parecida com a da Helius (UUID)" '\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b' 'package-lock.json'
hit "chave privada PEM" '-----BEGIN [A-Z ]*PRIVATE KEY-----'
hit "semente em hex (Guardião ou Kofre)" '"seed"\s*:\s*"[0-9a-fA-F]{64}"'
names="$(cd "$out" && find . -type f \( -iname '*secret*' -o -iname '*.key' -o -iname 'id.json' -o -iname '*keypair*' -o -iname '.env' -o -iname '*seed*.json' \) | head -20)"
[ -n "$names" ] && { echo "  [!] arquivos com nome de segredo:"; printf '%s\n' "$names"; fail=1; }

if [ "$fail" = 1 ]; then
  echo
  echo "PAREI: nada foi publicado. Tire o segredo do arquivo indicado (ou me mande só o nome do arquivo, nunca o conteúdo) e rode de novo."
  exit 1
fi
files=$(cd "$out" && find . -type f | wc -l)
size=$(du -sh "$out" | cut -f1)
(cd "$out" && find . -type f | sed 's#^\./##' | sort) > "$root/_publicar/arquivos.txt"
echo "  nenhum segredo encontrado"
echo
echo "== Cópia limpa: $files arquivos, $size. Lista completa em $root/_publicar/arquivos.txt"
(cd "$out" && ls -1)

if [ "$publicar" = 0 ]; then
  echo
  echo "Isto foi só o ensaio. Confira a lista e, se estiver tudo certo, publique em github.com/$REPO com:"
  echo "  bash scripts/publicar-github.sh --publicar"
  exit 0
fi

echo
echo "== Publicando em github.com/$REPO (público)"
command -v gh >/dev/null || { echo "Falta o GitHub CLI: sudo apt install gh  e depois  gh auth login"; exit 1; }
gh auth status >/dev/null 2>&1 || { echo "Entre no GitHub primeiro: gh auth login"; exit 1; }
if gh repo view "$REPO" >/dev/null 2>&1; then
  echo "O repositório $REPO já existe. Para não apagar nada lá, não vou sobrescrever."
  echo "Mude o nome (REPO=Submund0/outro-nome) ou envie à mão de $out."
  exit 1
fi
cd "$out"
git init -q -b main
git add -A
git -c user.name="$(git config --global user.name || echo Submund0)" \
    -c user.email="$(git config --global user.email || echo Submund0@users.noreply.github.com)" \
    commit -qm "Defeira Finance: código do hackathon (Solana Foundation, PREDICT, Long Tail)"
gh repo create "$REPO" --public --source . --remote origin --push \
  --description "Brazilian DEX on Solana: perps, Brasil Markets on PREDICT's pm-AMM and a post-quantum vault, with programs written in Lean 4"
echo
echo "Publicado: https://github.com/$REPO"
