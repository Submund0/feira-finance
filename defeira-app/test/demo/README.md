# Modo demonstração (local, sem rede)

Sobe o site buildado com dados realistas numa LiteSVM com os programas reais (`nora-defi/build/*.so`),
para tirar screenshots de todas as páginas. Não fala com a devnet nem com a CoinGecko.

```bash
cd defeira-app
npx vite build                                   # site em dist/
npx tsx test/demo/server.ts                      # http://127.0.0.1:4180 (monta o estado em ~1 s)
python3 test/demo/shoot.py /tmp/feira-shots      # 9 páginas × desktop/celular × claro/escuro × desconectado/conectado
```

`shoot.py` salva `pagina-desktop|celular-claro|escuro-desconectado|conectado.png` e `report.txt` (erros JS e
violações de CSP por tela). Opções: `--pages swap,trade`, `--url`, `--wait 3`, `--boas-vindas` (mostra o banner
de boas-vindas, escondido por padrão).

## O que tem aqui
- `state.ts`: monta o estado com as funções de `src/lib` (pools USDC/BRS, SOL/USDC, SOL/BRS em preço de mercado;
  stake com período de recompensa ativo; long/short com 10 mercados e oráculo; balcões de ações tokenizadas; Cofre).
  A carteira demo recebe SOL, tUSDC, tBRS, LP, stake, 2 posições abertas, tBTC/tNVDA e saldo no Cofre.
  Prediction Markets são contas sintéticas (o programa da PREDICT não está no repositório).
- `rpc.ts`: JSON-RPC da Solana respondido pela LiteSVM (trocas feitas no navegador executam de verdade).
- `server.ts`: serve `dist/`, `/devnet.json` (config da demo), `/api/rpc`, `/api/cg` (de `cg-fixture.json`),
  `/api/price` (publica preço no oráculo), `/api/faucet`, `/api/kofre`, `/api/pulse`, com os cabeçalhos de `vercel.json`.
- `wallet.js`: "Carteira Demo" (Wallet Standard) com uma chave FIXA só de demonstração; o Playwright injeta.
- `cg-fixture.json`: respostas fixas da CoinGecko (valores plausíveis, não reais); `gen-cg-fixture.py` gera de novo.

Na página, conectar a carteira: em `shoot.py` isso é feito pelo `localStorage` (`kit-wallet`). O websocket de
confirmação (`wss://api.devnet.solana.com`) é simulado pelo Playwright (`route_web_socket`); sem ele a
confirmação cai na consulta `getSignatureStatuses`, que o servidor responde como confirmada.
