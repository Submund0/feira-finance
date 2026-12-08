# Feira Finance (nora-defi): DEX na Solana, com contratos em Lean 4 e provas formais

Programas Solana escritos em **Lean 4** e compilados para sBPF com o
[lean-svm](https://github.com/aeyakovenko/lean-svm):

| Programa | Arquivo | `.so` | O que faz |
|---|---|---|---|
| **Pool** | `NoraDefi/Pool.lean` | `build/nora_pool.so` (~16,1 KB, sBPF v3) | AMM x·y=k entre USDC e BRS, com taxa, LP token e slippage |
| **Stake** | `NoraDefi/Stake.lean` | `build/nora_stake.so` (~13,0 KB, sBPF v3) | Stake de um token com recompensas distribuídas no tempo. Um programa, três pools: SOL, USDC e BRS |
| **Perps** | `NoraDefi/Perps.lean` | `build/nora_perps.so` (~20,7 KB, sBPF v3) | Long/short com até 20x em BTC, ETH, SOL e 7 ações tokenizadas (xStocks), contra um cofre em USDC |
| **Spot** | `NoraDefi/Spot.lean` | `build/nora_spot.so` (~11 KB, sBPF v3) | Swap USDC ⇄ tokens de teste de ações e moedas (tBTC, tETH, tTSLA…) pelo preço do oráculo |
| **Cofre** | `NoraDefi/Kofre.lean` | `build/nora_kofre.so` (~5,8 KB, sBPF v3) | Cofre pós-quântico: o dinheiro só sai com uma assinatura Winternitz sobre SHA-256, conferida na rede |
| **Guardião** | `NoraDefi/Guardiao.lean` | `build/nora_guardiao.so` (~9 KB, sBPF v3) | Chave-mestra pós-quântica: a atualização dos contratos (e dele mesmo) só acontece com assinatura Winternitz |

Além disso, o **Brasil Markets** usa o pm-AMM da PREDICT (programa já implantado na devnet) para mercados SIM/NÃO sobre o Brasil.

## Hackathon Solana Foundation: Perps & Prediction Markets

**O que é novo e o que já existia.** Os juízes avaliam só o que foi construído durante o hackathon, então separamos:

- **Já existia antes do hackathon (26/11/2026):** os programas de pool AMM e de stake em Lean (`NoraDefi/Pool.lean` e `NoraDefi/Stake.lean`), com as provas, os 54 testes em Rust e o cliente TypeScript básico (`client/src/nora.ts`). Esses dois programas não mudaram durante o hackathon.
- **Construído durante o hackathon (dezembro de 2026):**
  - o **long/short** (`NoraDefi/Perps.lean`), com o oráculo, a liquidação e a auditoria interna;
  - o **swap de ações e moedas** (`NoraDefi/Spot.lean`);
  - o **Cofre**, cofre pós-quântico (`NoraDefi/Kofre.lean`);
  - o **Guardião**, chave-mestra pós-quântica dos contratos (`NoraDefi/Guardiao.lean`);
  - o **Brasil Markets** no pm-AMM da PREDICT;
  - as pools e o stake de SOL (novas instâncias dos programas antigos) e o pagamento com qualquer token;
  - o faucet e a integração com a CoinGecko API (candles, preços do oráculo e pools em alta);
  - todo o app (`defeira-app`).

Os componentes de terceiros, todos open source, são:

- [lean-svm](https://github.com/aeyakovenko/lean-svm), o compilador de Lean 4 para sBPF;
- o [pm-AMM da PREDICT](https://github.com/Mattdgn/pm-amm), usado já implantado na devnet;
- SPL Token e Metaplex.

**O que cada parte faz:**

0. **Long/short (página Trade)** (`NoraDefi/Perps.lean`): a parte "perps" do hackathon, 100% em Lean.
   - **Mercados:** BTC, ETH e SOL (até 20x) e 7 ações tokenizadas (xStocks): Tesla, Nvidia, Apple, S&P 500 e Nasdaq 100 (até 10x), SpaceX e Anthropic (até 5x, pouca liquidez na fonte do preço).
   - **Tela:** estilo terminal de corretora: fita de mercados, candles da CoinGecko (TradingView Lightweight Charts), painel do cofre no lugar do livro de ofertas, lista de negócios, slider de alavancagem e abas de posições e histórico.
   - **Como funciona:** o trader abre long ou short usando USDC (ou SOL e BRS, trocados na pool da Feira na mesma transação). A contraparte é um cofre em USDC.
   - **Reserva de lucro:** toda posição reserva no cofre o seu lucro máximo (= o tamanho dela), e só abre se houver liquidez livre para isso. O admin nunca consegue retirar a reserva dos traders.
   - **Prejuízo e lucro:** o prejuízo é limitado ao colateral, e o lucro é limitado à reserva. Na conta, o arredondamento sempre favorece o cofre.
   - **Taxas:** 0,1% na entrada, 0,1% na saída e 0,02% ao dia de empréstimo.
   - **Liquidação:** quando o patrimônio cai abaixo de 2,5% do tamanho, qualquer pessoa pode liquidar e ganha 0,1% do tamanho.
   - **Teto por mercado:** cada mercado tem um teto de exposição por lado e pode ser pausado. A pausa bloqueia só posições novas: fechar continua sempre liberado.
   - **Preço:** vem do **oráculo da Feira**, que usa os preços dos xStocks na CoinGecko API, disponíveis 24/7. O contrato confere três coisas:
     - só a carteira do oráculo publica preço;
     - cada atualização anda no máximo 20%;
     - abrir, fechar e liquidar exigem um preço com no máximo 30 s.
   - **Troca da chave do oráculo:** o admin troca a chave do oráculo com `SetOracle` (`perps.ts rotate-oracle`), se ela vazar.
   - **Oráculo "pull":** o servidor do app (`defeira-app/server/oracle.mjs`) publica o preço **na hora do uso**, então não precisa de um robô ligado o tempo todo. Ele ignora dado da CoinGecko com mais de 10 minutos.
   - **Emergência:** se o oráculo parar por mais de 3 dias, o dono fecha pelo último preço publicado, com a mesma conta do fechamento normal. O dinheiro nunca fica preso, e esperar o oráculo parar não apaga o prejuízo.
   - **Testes:** 56 verificações no LiteSVM, contra o `.so` compilado (`defeira-app/test/perps.test.ts`). Depois de **cada** operação, elas conferem que o saldo do cofre é igual ao pool mais o colateral dos traders.
   - **Auditoria interna:** veja o [AUDIT.md](AUDIT.md). Os achados altos foram corrigidos antes do deploy.
0b. **Swap de ações e moedas** (`NoraDefi/Spot.lean`): um "balcão" por ativo troca USDC pelo token de teste (tBTC, tETH, tTSLA, tNVDA, tAAPL, tSPY, tQQQ, tSPCX, tANT) pelo preço do **mesmo mercado do long/short** (o contrato guarda o endereço e o dono da conta de mercado e exige preço com até 30 s). Taxa de 0,3%, arredondamento a favor do balcão. No app, qualquer par funciona numa transação só (ex.: SOL → tTSLA passa pela pool SOL/USDC e depois pelo balcão). Teoremas: `buy_value_le_paid`, `sell_value_le_worth`, `fee_le_amount`, `round_trip_no_profit`. Testes: 32 verificações (`defeira-app/test/spot.test.ts`) + 7 rotas do app (`test/actions.test.ts`).
1. **Brasil Markets**: mercados SIM/NÃO no **pm-AMM da PREDICT** (`8V872c…`, bounty PREDICT Spark).
   - "Palmeiras é campeão da Copa do Brasil 2026?" A negociação fecha no início da final (06/12, 16h de Brasília). Vale o resultado oficial da CBF, com prorrogação e pênaltis.
   - "Dólar acima de R$ 6,00 no fim de 2026?" Vale a última PTAX de venda do Banco Central publicada em 2026.
   - Comprar SIM = `mint_pair` + `swap_yes_no` numa transação. Vender = swap + `redeem_pair`. A cotação é exata, porque o app simula a transação na rede antes de mostrar o valor.
   - O cliente (`client/src/predict.ts`) foi conferido contra o **binário real da devnet**, baixado e verificado por SHA-256. Os testes rodam esse binário no LiteSVM (`defeira-app/test/predict.test.ts`, 20 verificações).
2. **Pagar com qualquer token da Feira:** no Brasil Markets dá para comprar SIM/NÃO com SOL ou BRS. A transação troca na pool da Feira (exact-in, com slippage) e usa o USDC **garantido** na compra, tudo atômico, com uma assinatura só.
3. **Dados de mercado da CoinGecko API** (hackathon Long Tail, trilha Trading & Financial Markets):
   - faixa com SOL, dólar e BTC;
   - no Swap, "seu preço vs mercado", que mostra se a pool paga mais ou menos que o preço global;
   - no mercado do dólar, a cotação de agora e a distância até R$ 6,00;
   - **Trending** (o antigo Radar): pares e pools em alta na Solana (endpoint onchain da CoinGecko), com volume, variação, liquidez e alertas de liquidez baixa, pool nova, giro extremo e volatilidade.

   A chave fica no servidor (`defeira-app/server/cg.mjs`), que só repassa os endpoints usados e guarda as respostas em cache. Os dados da CoinGecko são só referência: nenhum contrato depende deles para mover dinheiro.

**Provas novas (long/short)**, checadas pelo kernel do Lean, sem `sorry`:

| Teorema | Em português |
|---|---|
| `settle_conserves` | Fechar uma posição conserva o dinheiro: o que o trader recebe + o que entra no cofre = o colateral + o que sai do cofre |
| `settle_out_le_gain`, `capGain_le_size` | O cofre nunca paga mais que o lucro, e o lucro nunca passa do tamanho (a reserva) |
| `loss_bounded_by_collateral` | O trader nunca perde mais do que colocou |
| `vault_solvent` | Com a reserva contida no total reservado (≤ pool), pagar o lucro nunca deixa o pool negativo |
| `liquidation_conserves` | Liquidação: recompensa + parte do cofre = colateral |
| `open_keeps_reserve` | Abrir uma posição mantém o total reservado coberto pelo pool |

**Fora desta versão:** `NoraDefi/Pulse.lean` (rodadas Up/Down de SOL em 5 minutos, com oráculo Pyth) continua no repositório e implantado na devnet, mas está desligado no app e **não faz parte desta submissão**. O keeper sob demanda dele (`defeira-app/server/pulse.mjs`) fica pronto para quando ele voltar.

**Limitações conhecidas (declaradas):**

- **Long/short, oráculo confiável:** o preço é publicado por uma carteira da Feira. O contrato limita a variação por atualização e a idade do preço, mas quem tem a chave do oráculo poderia mover o preço dentro desses limites. Na mainnet, a troca seria pela Pyth Pro ou pelos índices 24/7 da Pyth.
- **Long/short, cofre da casa:** a liquidez é só do admin; ainda não existe LP público com cota do cofre. Também não há taxa de financiamento entre longs e shorts, só a taxa de empréstimo.
- **Long/short, liquidação sob demanda:** a liquidação acontece quando alguém está usando o app (o servidor procura posições a liquidar de tempos em tempos). Isso não ameaça a solvência, porque o prejuízo é limitado ao colateral e o lucro à reserva.
- **Brasil Markets:** o resultado é informado pela carteira admin (o pm-AMM não tem oráculo). O script `brasil-markets.ts resolve` mostra a regra e pede para digitar a resposta duas vezes. O resultado é público e verificável na fonte oficial.
- **Devnet:** tudo aqui roda na devnet, com tokens de teste sem valor. Nada vai para mainnet sem auditoria e revisão jurídica.

**Infra:** o RPC da devnet usado no app é da **Helius**. O endereço público da devnet limita os pedidos.

### Rodar o hackathon na devnet (depois do `deploy.sh`)

```bash
RPC="$(cat ~/.defeira-rpc)" ./scripts/deploy-perps.sh --url "$(cat ~/.defeira-rpc)"   # long/short: deploy + cofre + mercados + oráculo
(cd client && npx tsx scripts/perps.ts upgrade-markets --config ../devnet.json --url "$(cat ~/.defeira-rpc)")  # cofre já existente: cria BTC/ETH/SOL e ajusta a alavancagem
RPC="$(cat ~/.defeira-rpc)" ./scripts/deploy-spot.sh --url "$(cat ~/.defeira-rpc)"    # swap de ações e moedas: deploy + 9 balcões com estoque
RPC="$(cat ~/.defeira-rpc)" ./scripts/deploy-kofre.sh --url "$(cat ~/.defeira-rpc)"   # Kofre: deploy + registro no config + teste de fumaça com 1 tUSDC
RPC="$(cat ~/.defeira-rpc)" ./scripts/deploy-guardiao.sh --url "$(cat ~/.defeira-rpc)" # Guardião: deploy + estado + Kofre e o próprio Guardião sob ele + atualização de teste
cd client
npx tsx scripts/perps.ts status --config ../devnet.json --url "$(cat ~/.defeira-rpc)"  # cofre, preços e exposição
npx tsx scripts/brasil-markets.ts create --config ../devnet.json   # cria os 2 mercados SIM/NÃO com liquidez
# depois da final de domingo (irreversível; o script pede confirmação):
npx tsx scripts/brasil-markets.ts resolve --config ../devnet.json --market copa-palmeiras --winner sim|nao
# leva as pools USDC/BRS, SOL/USDC e SOL/BRS ao preço da CoinGecko (sem --yes é só um ensaio)
npx tsx scripts/rebalance-pools.ts --config ../devnet.json --url "$(cat ~/.defeira-rpc)" --yes
```

Status: **pools, stake e Brasil Markets rodando na devnet. Testes no LiteSVM: 54 em Rust (com ataques) + 34 do cliente + 56 do long/short + 32 do swap de ações + 27 do Cofre (mais 15 do saque pago pelo servidor e 22 de ponta a ponta na tela) + 27 do Guardião (instalador de programas real) + 11 do script de operação do Guardião + 5 do script de preço das pools + 20 do Brasil Markets (binário real do pm-AMM) + 8 do faucet. Sem auditoria externa.**

### Cofre: cofre pós-quântico

As carteiras da Solana assinam com Ed25519, que um computador quântico grande quebraria (algoritmo de Shor). O Cofre guarda USDC ou BRS numa conta cujo dono é o PDA `["kofr", raiz]`, e o programa só libera o dinheiro com uma **assinatura Winternitz (WOTS)** sobre SHA-256, para a qual não se conhece atalho quântico (Grover só corta a segurança pela metade).

- **Chave:** 26 correntes de hash (24 dígitos da mensagem + 2 de checksum, w = 256), elos de 24 bytes. A raiz é o SHA-256 das 26 pontas. Assinatura: 624 bytes.
- **Mensagem assinada:** programa ‖ raiz ‖ mint ‖ conta do cofre ‖ destino ‖ troco ‖ valor ‖ sal. Ninguém troca destino, troco ou valor no caminho, nem quem envia a transação (o saque não precisa de assinante: a carteira só paga a taxa).
- **Uso único:** cada saque manda o valor ao destino e **todo o resto** para o cofre da chave seguinte. O app guarda o plano do saque antes de enviar e, se a rede falhar, reenvia os mesmos bytes.
- **Custo:** o contrato recusa assinaturas com mais de 3000 passos de hash; o app sorteia o sal (≈10 tentativas). Pior caso aceito: 2805 passos, ~337 mil CU no programa (~352 mil na transação). A transação do saque tem ~1190 de 1232 bytes.
- **Instrução 1 (saque):** `[1, bump, raiz(32), valor u64, sal u64, assinatura(624)]` = 674 bytes; contas `[pdaAuth, mint, cofre(W), destino(W), troco(W), tokenProgram]`. Depósito é um envio comum de token para a conta do cofre.
- **Erros:** `0x1` contas repetidas · `0x2` acima do teto de passos · `0x3` a assinatura não chega à raiz · `0x4` falha no hash da rede.

Como os outros programas, o Cofre foi feito durante o hackathon. Ele não toca no pool, no stake, no long/short nem no swap.

### Guardião: a chave-mestra pós-quântica

Na Solana, quem pode trocar o código de um contrato é a "autoridade de atualização" dele: uma chave Ed25519 comum. Quem a quebrar (hoje roubando o arquivo, amanhã com um computador quântico) troca o contrato e leva tudo. Proteger só o cofre de cada usuário não basta se a chave-mestra do protocolo for fraca.

O Guardião (`NoraDefi/Guardiao.lean`) assume essa chave: a autoridade de atualização passa a ser o PDA `["gard", estado]`, que só assina uma chamada ao instalador de programas da Solana (BPF Upgradeable Loader, via CPI) se a ordem vier com uma assinatura Winternitz da chave atual. É a mesma verificação do Cofre.

- **Ordens:** `1` trocar o código (do buffer cujo dono já é o PDA), `2` passar a chave-mestra adiante ou travar para sempre, `3` trocar a chave (por exemplo, para uma semente nova). `0` inicia o estado (o estado tem de assinar a própria criação).
- **Mensagem assinada:** programa ‖ estado ‖ nº da ordem ‖ op ‖ contas da ordem ‖ **hash do código novo, calculado pelo contrato no buffer** ‖ próxima raiz ‖ sal. Cada ordem já traz a raiz da chave seguinte, e o número da ordem sobe 1.
- **Ele se governa:** o próprio Guardião é colocado sob ele. Nem a carteira de deploy troca o Guardião; só uma ordem pós-quântica.
- **Custo:** ~314–344 mil CU por atualização (inclui o hash de ~10 KB de código), 1.141 de 1.232 bytes por transação.
- **Na devnet:** `deploy-guardiao.sh` coloca o **Cofre** e o próprio Guardião sob ele e faz uma atualização de teste com o mesmo código. Em 06/12, as **pools**, o **stake**, o **long/short** e o **swap** também foram entregues a ele: nenhum contrato da Feira muda de código sem a assinatura pós-quântica. Só o Pulse, fora desta submissão, continua com a carteira de deploy. O site mostra a chave-mestra de cada contrato ao vivo em "Quem pode mudar as regras?". As chaves de operação dentro dos contratos (oráculo e admin do long/short, admin dos balcões do swap e quem financia o stake) continuam comuns.
- **Operação:** `client/scripts/guardiao.ts`:
  - `init`, `adopt` (vários programas de uma vez), `upgrade`, `release` (devolve a chave-mestra a uma carteira comum, com uma ordem assinada), `conferir` e `status`;
  - a semente fica em `keys/guardiao-seed.json` (fora do git), e o `init` mostra as 24 palavras para anotar;
  - sem esse arquivo, `upgrade` e `release` pedem as 24 palavras na hora, sem mostrar na tela, e conferem com a rede antes de assinar. `conferir` testa o papel; depois disso dá para apagar o arquivo e deixar a chave-mestra só no papel;
  - se o código novo for maior que o espaço reservado do programa, `upgrade` aumenta o espaço antes (qualquer carteira pode, pagando o aluguel; a chave-mestra não entra);
  - uma ordem assinada fica em `keys/guardiao-pendente.json` até confirmar, e o script reenvia a mesma se algo falhar.

---

## O que está provado (kernel do Lean, 0 `sorry`, só os axiomas padrão `propext`/`Quot.sound`)

**Pool**
| Teorema | Em português |
|---|---|
| `swap_preserves_k` | Depois de qualquer swap, `x·y` nunca diminui |
| `swap_never_drains` | Um swap nunca zera a reserva |
| `deposit_no_dilution` | Um depósito nunca reduz o valor da cota de quem já está na pool |
| `deposit_within_max` | O depósito nunca cobra mais que o máximo que o usuário autorizou |
| `withdraw_no_dilution` | Um saque nunca reduz o valor da cota de quem fica |
| `withdraw_keeps_reserve` | Um saque nunca zera a reserva (graças ao MIN_LIQ travado) |

**Stake**
| Teorema | Em português |
|---|---|
| `accrual_never_overpays` | Para **qualquer** conjunto de stakers, a soma do que todos ganham ≤ a recompensa acumulada (o arredondamento nunca cria dinheiro) |
| `fund_rate_solvent` | A taxa de recompensa nunca promete mais que o fundo |
| `accrual_bounded_by_period` | O acúmulo nunca passa do fim do período |
| `recover_preserves_invariant` | O admin só recupera o que nunca foi prometido aos stakers |

**Guardião**
| Teorema | Em português |
|---|---|
| `seq_after_orders` | Depois de qualquer sequência de ordens, o número da ordem subiu exatamente uma vez por ordem: como ele está dentro da mensagem assinada, nenhuma ordem aceita vale de novo |
| `root_after_order` | Depois de uma ordem, a chave em vigor é a que veio assinada nela |
| (Cofre) | A verificação da assinatura é a mesma do Cofre, com os mesmos teoremas |

**Cofre**
| Teorema | Em português |
|---|---|
| `cs_lt` / `wots_no_domination` | Se uma mensagem diferente tivesse todos os dígitos ≥ os da assinada, algum dígito do checksum teria de diminuir. Ou seja, para falsificar andando só para a frente nas correntes, seria preciso inverter o SHA-256 |
| `checksum_digit_drops` | Checksum menor ⇒ o dígito alto ou o baixo do checksum fica menor |
| `cs_bounded` | O checksum de 24 dígitos cabe em 2 dígitos (≤ 6120) |
| `work_eq` / `work_cap` | O trabalho de verificação é 255·⌊c/256⌋ + 510 passos; com o teto de 3000, o pior caso é 2805 |
| `split_conserves` | Valor + troco = saldo do cofre |

> ⚠️ **Limite das provas:** elas valem para o **modelo matemático** (`calcSwapOut`, `depositCost`,
> `accInc`…). O runtime calcula a mesma coisa com `mulDiv64`, cuja corretude de 128 bits está
> provada no lean-svm (`mulDiv64_ok_spec`). Mas **não existe ainda uma prova de ponta a ponta**
> ligando o handler on-chain ao modelo. As checagens de conta (assinante, dono, PDA) são
> garantidas pelos testes, não por prova.

---

## Bugs do `Examples/Amm.lean` original corrigidos aqui

1. **Qualquer pessoa drenava a pool.** O exemplo não emite LP token, só incrementa um
   contador, e `RemoveLiquidity` aceita qualquer assinante. Reproduzido em
   `tests-svm` (`test_original_amm_bug`): um atacante sem nenhum LP levou 999.999 de cada token.
   → Aqui existe um LP token SPL real (autoridade = PDA). O saque **queima** o LP do usuário.
2. **InitPool sequestrável.** Os vaults não eram verificados.
   → Aqui a conta da pool precisa assinar, e uma transferência assinada de 0 (vault → ele mesmo)
   prova on-chain que `pdaAuth` é o PDA certo e que cada vault é dele, do mint e dos decimais corretos.
3. **Overflow no 1º depósito** (`amtA*amtB` em u64 estourava com 10k USDC × 54k BRS).
   → LP inicial = amtA, com 1000 unidades travadas (anti-inflação).
4. **Depósitos posteriores cobravam o valor cheio.** Agora o cálculo é `⌈lp·res/S⌉` e o excesso fica com o usuário.
5. **Contas duplicadas** (limitação do parser do lean-svm: uma conta repetida vira uma
   entrada "dup" e a leitura vira lixo). → Toda conta comum precisa ser única
   (fail-closed), e programas de token repetidos são resolvidos pelo índice.
6. **Tokens com taxa de transferência (Token-2022).** O crédito é medido pelo saldo real do
   vault: o swap credita o que chegou e a liquidez exige valor exato.

---

## Compilar e testar

```bash
# 1. Toolchain do Lean (v4.36.0) e lean-svm ao lado deste repo, no commit testado
#    (1294084: gera sBPF v3, o formato que a devnet aceita; versões antigas geravam v0, hoje recusado)
git clone https://github.com/aeyakovenko/lean-svm ../ext/lean-svm
git -C ../ext/lean-svm checkout 1294084
lake build                      # compila e checa TODAS as provas

# 2. Gera os .so
lake exe lean-svm build NoraDefi.Pool  NoraDefi.Pool.entrypoint  -o build/nora_pool.so
lake exe lean-svm build NoraDefi.Stake NoraDefi.Stake.entrypoint -o build/nora_stake.so

# 3. Testes end-to-end no LiteSVM (USDC = SPL Token, BRS = Token-2022)
cd tests-svm && cargo run --release      # LiteSVM 0.18 / Agave 4.3; precisa de rustc >= 1.97.1 (rustup update)
```

O teste do bug original precisa de `../ext/lean-svm/build/amm.so`
(`lake exe lean-svm build Examples.Amm Examples.Amm.entrypoint -o build/amm.so` dentro do lean-svm).

---

## Instruções

### Pool (`nora_pool.so`): conta da pool com 160 bytes, PDA `["pool", pool, bump]`

| op | Dados | Contas |
|---|---|---|
| 0 InitPool | `[0, bump:u8, feeBps:u16]` | payer(S), **pool(S,W)**, pdaAuth, mintA, mintB, vaultA(W), vaultB(W), lpMint, tokProgA, tokProgB |
| 1 AddLiquidity | `[1, maxA:u64, maxB:u64, minLp:u64]` | user(S), pool(W), pdaAuth, mintA, mintB, vaultA(W), vaultB(W), userA(W), userB(W), lpMint(W), userLp(W), tokProgA, tokProgB, tokProgLp |
| 2 SwapExactIn | `[2, dir:u8, amtIn:u64, minOut:u64]` | user(S), pool(W), pdaAuth, mintIn, mintOut, vaultIn(W), vaultOut(W), userIn(W), userOut(W), tokProgIn, tokProgOut |
| 3 RemoveLiquidity | `[3, lpBurn:u64, minA:u64, minB:u64]` | igual ao AddLiquidity |

Pré-requisitos do InitPool: vaults criados com dono = PDA. lpMint em **SPL Token clássico**, autoridade = PDA, supply 0, sem freeze authority.

### Stake (`nora_stake.so`): StakePool com 208 bytes, Position com 96 bytes, PDA `["stak", pool, bump]`

| op | Dados | Contas |
|---|---|---|
| 0 InitPool | `[0, bump:u8, minStake:u64]` | admin(S), **pool(S,W)**, pdaAuth, mint, stakeVault(W), rewardVault(W), tokProg |
| 1 Fund | `[1, amount:u64, duration_s:u64]` | admin(S), pool(W), mint, adminSrc(W), rewardVault(W), tokProg |
| 2 InitPosition | `[2]` | owner(S), **position(S,W)**, pool |
| 3 Stake | `[3, amount:u64]` | owner(S), pool(W), position(W), mint, ownerSrc(W), stakeVault(W), tokProg |
| 4 Unstake | `[4, amount:u64]` | owner(S), pool(W), position(W), pdaAuth, mint, stakeVault(W), ownerDst(W), tokProg |
| 5 Claim | `[5]` | owner(S), pool(W), position(W), pdaAuth, mint, rewardVault(W), ownerDst(W), tokProg |
| 6 Recover | `[6]` | admin(S), pool(W), pdaAuth, mint, rewardVault(W), adminDst(W), tokProg |

Modelo de rendimento: o admin deposita um fundo (`Fund`) que é distribuído linearmente durante
`duration` segundos, proporcional à fatia de cada staker. Enquanto o total em stake for menor
que `minStake`, nada é acumulado, e esse valor o admin recupera depois do fim (`Recover`).

---

## Cliente TypeScript (`client/`)

`client/src/nora.ts` tem builders de todas as instruções, decoders das contas e cotações que
usam **a mesma aritmética inteira do programa**. Os testes conferem que `quoteSwap`,
`quoteAdd`, `quoteRemove` e `pendingRewards` batem com o on-chain até a última unidade.

```ts
import * as nora from "./src/nora";
const s = nora.decodePool((await conn.getAccountInfo(poolKeys.pool))!.data);
const out = nora.quoteSwap(s, true, 100_000_000n);              // 100 USDC → BRS
const ix  = nora.swapIx(poolKeys, { user, userA, userB, aToB: true,
            amountIn: 100_000_000n, minOut: nora.withSlippage(out, 50) });
```

Também tem: `buildCreatePool` (pool + vaults + mint de LP + init numa transação),
`buildCreateStakePool`, `buildCreatePosition`, `spotPrice`, `currentApr`.

```bash
cd client && npm install
npm test           # cliente contra os .so reais no LiteSVM (27 verificações)
npm run local      # ensaio completo: setup + swap + stake + claim, sem rede
```

## Devnet

```bash
solana config set --url devnet && solana airdrop 2
./scripts/deploy.sh
```
O script faz o deploy dos dois `.so` (os IDs ficam em `keys/`, que **não vai pro git**: é a
chave de upgrade), cria tUSDC (SPL Token) e tBRS (Token-2022), monta a pool a 5,40 BRS/USDC
com 1.000 USDC de liquidez e cria as duas stake pools financiadas com 100 tokens por 30 dias.
Os endereços vão para `devnet.json`. Para usar o BRS real: `--usdc <mint> --brs <mint>`.
Os parâmetros (`--price`, `--liq-usdc`, `--reward`, `--days`, `--fee-bps`) estão em `client/scripts/setup.ts`.

## Antes da mainnet: checklist

- [ ] **Mint oficial do BRS** confirmado direto com a Nora Finance (há muitos tokens "Nora"/"BRS" falsos)
- [ ] Verificar as **extensões Token-2022** do BRS: *transfer hook* faz as transferências
      falharem (fail-safe); *permanent delegate* deixa o emissor mover fundos do vault;
      *pausable/freeze* pode travar a pool
- [ ] Rodar em devnet com mints de teste e depois com valores pequenos em mainnet
- [ ] **Auditoria externa.** O lean-svm tem 1 commit e o compilador em si não é verificado
- [ ] Decidir a *upgrade authority* (multisig, ou deixar o programa imutável)
- [ ] Fuzzing das instruções (contas aleatórias e duplicadas, valores extremos)
- [ ] Prova de ponta a ponta handler ↔ modelo (opcional, mas é o diferencial do projeto)

## Riscos que nenhuma prova cobre
Depeg do BRS ou do USDC, perda impermanente (o câmbio USD/BRL oscila), freeze ou blacklist do
emissor, e bugs no próprio compilador lean-svm.
