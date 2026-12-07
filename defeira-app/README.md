# Feira Finance — front-end

DEX na Solana: **Swap** entre SOL, USDC e BRS, **Pools** SOL/USDC, SOL/BRS e USDC/BRS (add/remove liquidity) e **Stake** de SOL, USDC e BRS.
SOL entra e sai como SOL nativo: o app embrulha em wSOL e desembrulha sozinho na mesma transação.
Conecta nos programas `nora_pool` e `nora_stake` (escritos em Lean 4, com provas formais) que estão na devnet.

Stack: Vite + React + TypeScript, `@solana/web3.js` v1, wallet-adapter (Phantom, Solflare, Backpack e
qualquer carteira compatível com o padrão Wallet Standard são detectadas sozinhas).

## Rodar no seu PC

Estrutura esperada (a mesma do tutorial):

```
~/nora/
├── nora-defi/        ← programas, cliente e o devnet.json gerado pelo deploy
└── defeira-app/      ← este app
```

```bash
cd ~/nora/defeira-app
npm install
npm run sync-config     # copia ../nora-defi/devnet.json para public/devnet.json
npm run dev             # abre em http://localhost:5173
```

No WSL, abra `http://localhost:5173` no navegador do Windows (Chrome com a Phantom instalada).
Na Phantom: Configurações → Configurações de desenvolvedor → **Modo testnet** ligado → **Solana Devnet**.

## Adicionar as pools de SOL (uma vez)

Usa os mesmos programas em Lean, sem novo deploy. Precisa de ~4,6 SOL de devnet na carteira do deploy.

```bash
cd ~/nora/nora-defi/client
npx tsx scripts/add-sol.ts --url devnet --config ../devnet.json \
  --pool-program $(solana-keygen pubkey ../keys/nora_pool-keypair.json) \
  --stake-program $(solana-keygen pubkey ../keys/nora_stake-keypair.json) \
  --sol-price 68.69
```

Cria SOL/USDC (1 SOL = 68,69 USDC), SOL/BRS (no preço coerente com a pool USDC/BRS) e o stake de SOL
(0,5 SOL em 30 dias), e atualiza o `devnet.json` (o anterior fica em `devnet.json.bak`). Depois: `npm run sync-config` aqui no app.
Opções: `--sol-per-pool 2 --sol-reward 0.5 --days 30 --brs-price <BRS por SOL>`.

## Brasil Markets (hackathon)

Depois de rodar `brasil-markets.ts create` no `nora-defi` (veja o README de lá), rode `npm run sync-config`. A seção **Mercados** aparece sozinha quando o `devnet.json` tem `markets`.

- Compra SIM ou NÃO pagando com USDC, SOL ou BRS. SOL e BRS são trocados na pool da Feira na mesma transação.
- A cotação é exata: o app simula a transação na devnet antes.
- Vende a posição inteira.
- Depois do resultado, resgata 1 USDC por ficha vencedora.

O jogo "sobe ou desce em 5 minutos" (Pulse.lean) está desligado nesta versão: veja `SHOW_PULSE` em `src/App.tsx`. Quando voltar, as rodadas andam sozinhas pelo servidor (`server/pulse.mjs`, rota `/api/pulse`), sem robô ligado.

**Menu:** Trade, Swap, Stake, Pools, Trending (pares e pools em alta, o antigo Radar, em `#/radar`), Prediction Markets (Brasil Markets) e Portfolio.

Testes (sem rede):

```bash
SO_DIR=../nora-defi/build npm run test:pulse     # 43 verificações, Pulse.lean compilado + keeper do servidor
PM_DIR=<pasta com pm_amm.so e mpl_token_metadata.so> npm run test:markets   # 20 verificações, binário real do pm-AMM
```
Para baixar os binários: `solana program dump -u devnet 8V872cTKfH1gC5zBvQhrQN2DXSmRNokPPjPsBE46MZNj pm_amm.so` e `solana program dump -u devnet metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s mpl_token_metadata.so`.

## Dados de mercado (CoinGecko API) e RPC

Crie o arquivo `.env` na pasta do app, a partir do `.env.example`. Ele **nunca** vai para o git.

- `RPC_URL`: RPC da devnet, por exemplo da Helius. Fica só no servidor: o site fala com ele por `/api/rpc`, que só repassa os métodos que o app usa. Não use `VITE_RPC_URL`: ela vai para o código do site, à vista de qualquer um.
- `COINGECKO_API_KEY`: a chave da CoinGecko. Fica só no servidor: o navegador chama `/api/cg`, servido pelo Vite em desenvolvimento e por `api/cg.js` na Vercel.
- `COINGECKO_PLAN=demo`: só se a sua chave for do plano Demo. A chave Analyst do hackathon é Pro, então deixe em branco.

Sem chave, as cotações (SOL, dólar e BTC) e o gráfico usam a API pública. A página Trending (pools em alta) precisa da chave.

Na Vercel, cadastre `COINGECKO_API_KEY` e `RPC_URL` em Settings → Environment Variables (o `scripts/deploy-vercel.sh` faz isso).

## Trade (long/short), swap de ações e Perfil

- **Trade (`#/acoes`)**: tela estilo terminal de corretora. Long ou short em BTC, ETH e SOL (até 20x) e em 7 ações tokenizadas (até 10x; SpaceX e Anthropic até 5x), pagando com USDC, SOL ou BRS. Tem fita de mercados com a variação de 24 h, candles da CoinGecko (30m, 1h, 4h, 1D) com as linhas do preço na rede, da sua entrada e da liquidação, painel do cofre (liquidez livre e exposição long/short) com a lista de negócios, slider de margem e de alavancagem, e abas de posições e histórico.
- **Swap de ações e moedas (`#/swap`)**: o seletor tem tBTC, tETH e as ações (tTSLA, tNVDA…). Qualquer par funciona numa transação só, passando por USDC: pool da Feira quando um lado é SOL ou BRS, e o balcão `nora_spot` (preço do oráculo, 0,3%) quando um lado é ação ou moeda tokenizada.
- **Preço do oráculo:** antes de abrir ou fechar, o app chama `/api/price?symbols=…`. O servidor (`server/oracle.mjs`) publica na rede o preço atual dos xStocks na CoinGecko, só se o da rede estiver velho. A cada 90 s, `/api/price?liquidate=1` liquida quem perdeu a margem. Para funcionar, o servidor precisa de `ORACLE_SECRET_KEY`, gravado no `.env` pelo `nora-defi/client/scripts/perps.ts init`, e de `RPC_URL`.
- **Perfil (`#/perfil`)**: mostra o patrimônio estimado em US$ e onde ele está, ou seja:
  - na carteira;
  - na liquidez das pools (sua parte de cada uma);
  - no stake, com as recompensas a resgatar;
  - nas apostas SIM/NÃO, valendo pelo preço atual;
  - nas posições de long/short, com o histórico.

Testes contra os programas compilados: `SO_DIR=../nora-defi/build npm run test:perps` (56 verificações) e `npx tsx test/spot.test.ts` (32 verificações).

## Kofre: cofre pós-quântico (`#/kofre`)

Guarda USDC ou BRS num cofre que só abre com uma **assinatura Winternitz sobre SHA-256**, conferida na rede pelo programa `nora_kofre` (Lean 4). A chave do cofre fica com o usuário (24 palavras), não com a Feira.

- **Criar:** um clique. As **24 palavras em português** (lista BIP39) só são pedidas no primeiro "Guardar", quando passam a valer dinheiro. Ficam salvas neste navegador.
- **Guardar:** um envio comum de token para a conta do cofre (`["kofr", raiz]`). A carteira pede uma aprovação.
- **Tirar:** o app monta e assina o saque (`src/lib/kofre.ts`), **salva o plano antes de enviar** e manda para `/api/kofre` (`server/kofre.mjs`). O servidor paga a taxa com a carteira do faucet, então não precisa abrir a carteira. Se o servidor estiver fora, a carteira paga. Se tudo falhar, o saque fica guardado e o app reenvia os mesmos bytes sozinho ao voltar à página: uma chave nunca assina duas mensagens diferentes. Para a própria carteira não há tela de revisão; para outra carteira, há.
- **Outro aparelho:** "Já tenho as 24 palavras". O app acha a chave ativa pelas contas na rede e lê o histórico para descobrir um saque já assinado. Aceita também a frase de 64 caracteres da primeira versão.
- Cada token tem a própria sequência de chaves, então um saque de USDC não gasta a chave do cofre de BRS.
- **"Quem pode mudar as regras?"** (`src/components/Rules.tsx`): lê na rede, ao vivo, a chave-mestra de cada contrato. Mostra se ela é o **Guardião** (só troca o código com assinatura pós-quântica), uma chave comum ou se o contrato está travado.

Arquivos: `src/lib/kofre.ts` (chaves, assinatura, palavras, instruções), `src/lib/useKofre.ts` (estado, envio, descoberta), `src/components/Kofre.tsx` (tela), `server/kofre.mjs` + `api/kofre.js` (saque pago pelo servidor) e `src/lib/guardiao.ts` (Guardião).

Testes contra os binários (`SO_DIR=../nora-defi/build`):
- `test/kofre.test.ts`: 27 verificações, com 12 ataques.
- `test/kofre-relay.test.ts`: 15, o servidor.
- `test/guardiao.test.ts`: 27, com o instalador de programas real (inclui código novo maior que o espaço reservado).
- `test/guardiao-cli.test.ts`: 11, o script de operação do Guardião (`nora-defi/client/scripts/guardiao.ts`) de ponta a ponta, contra um RPC falso sobre o LiteSVM (`CLIENT_DIR=../nora-defi/client`).

O teste de ponta a ponta, `test/e2e-kofre.ts` (22 verificações), clica na tela de verdade com uma carteira de teste que assina. A "rede" é o LiteSVM com o contrato compilado, e `/api/kofre` é o mesmo código do servidor. Ele precisa do Playwright (`PW=<caminho do playwright> npx tsx test/e2e-kofre.ts`, com o `npx vite` rodando).

Para a aba aparecer, o `devnet.json` precisa de `"kofre": { "program": "…" }`, que o `nora-defi/scripts/deploy-kofre.sh` grava. Depois disso: `npm run sync-config` e publicar de novo.

## Faucet self-service ("Pegar tokens de teste")

Quem conecta uma carteira sem tokens vê o botão **Pegar tokens de teste**. Ele pede ao servidor (`/api/faucet`) 100 tUSDC, 500 tBRS e 0,02 SOL de devnet, se a carteira tiver pouco de cada um.

- **A carteira do faucet é separada da carteira de deploy.** Ela não tem autoridade sobre os programas nem sobre os mints, só guarda um estoque de tokens de teste.
- **Para criar e abastecer o faucet**, rode na pasta `nora-defi/client`: `npx tsx scripts/faucet-wallet.ts --config ../devnet.json`. Esse comando grava `FAUCET_SECRET_KEY` no `.env` deste app, sem mostrar a chave na tela.
- **Para ver o saldo do faucet**, rode o mesmo comando com `--status` no final.
- **Na Vercel**, cadastre `FAUCET_SECRET_KEY` e `RPC_URL`. O arquivo `vercel.json` já inclui o `public/devnet.json` na função.
- **Contra abuso:** o faucet só manda um token se a carteira tiver pouco dele, e cada IP espera 1 minuto entre pedidos.

## Dar tokens de teste pra alguém (faucet)

Só quem rodou o setup (a sua carteira) pode emitir tUSDC/tBRS:

```bash
cd ~/nora/nora-defi/client
npx tsx scripts/faucet.ts --url devnet --config ../devnet.json --to <ENDEREÇO_DA_CARTEIRA>
```

Manda 1.000 tUSDC + 5.000 tBRS, e 0,05 SOL se a carteira não tiver nada pra pagar taxas.
Opções: `--usdc 500 --brs 2000 --sol 0.1`. O próprio app mostra esse comando pronto (com o endereço)
quando alguém conecta uma carteira vazia.

## Publicar na Vercel

Do PC onde está o `.env` (as chaves ficam só nele):

```bash
cd ~/nora/defeira-app && bash scripts/deploy-vercel.sh
```

O script roda `sync-config`, faz login e cria o projeto na primeira vez, cadastra na Vercel as variáveis do `.env` (`VITE_RPC_URL`, `RPC_URL`, `COINGECKO_API_KEY`, `COINGECKO_PLAN`, `FAUCET_SECRET_KEY`, `ORACLE_SECRET_KEY`) sem mostrar os valores e publica em produção. O `.vercelignore` impede que o `.env` suba junto. As funções `api/*.js` servem `/api/cg`, `/api/faucet`, `/api/price` e `/api/pulse` (este último só responde com `PULSE_KEEPER=1`).

O RPC público da devnet tem limite de requisições: use o da Helius (o hackathon dá 1 mês do plano Developer). Se o RPC não estiver no `.env`, o script usa o de `~/.defeira-rpc`.

Diagnóstico: `/api/health` mostra a versão do Node, quais variáveis existem (só sim/não) e se cada módulo do servidor carrega. O `package.json` fixa o `uuid` do `rpc-websockets` na versão 11 (`overrides`): a 14 só existe como ES Module, e o Node da Vercel não aceita `require()` de ES Module.

## Estrutura

| Arquivo | O que faz |
| --- | --- |
| `src/lib/nora.ts` | Cópia do cliente testado (`nora-defi/client/src/nora.ts`): instruções, decoders e cotações |
| `src/lib/actions.ts` | Monta as instruções de cada ação, incluindo embrulhar/desembrulhar SOL |
| `src/lib/useFeira.ts` | Lê pool, stake, saldos e posições a cada 10 s; envia transações pela carteira |
| `src/lib/config.ts` | Carrega `public/devnet.json` |
| `src/components/Swap.tsx` | Swap com cotação exata, impacto no preço e slippage |
| `src/components/Pool.tsx` | Add/Remove Liquidity com prévia exata do LP |
| `src/components/Stake.tsx` | Stake/Unstake/Claim; no 1º stake cria a posição na mesma transação |

`src/lib/actions.ts` monta TODAS as transações do app (swap, liquidez, stake, com e sem SOL nativo).
O mesmo arquivo é testado contra os `.so` reais:

```bash
npm run test:chain      # 12 verificações; usa ../nora-defi/build/*.so
```

⚠️ Protótipo em devnet. Contratos sem auditoria: não use com dinheiro de verdade.
