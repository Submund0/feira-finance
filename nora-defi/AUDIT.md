# Auditoria interna da Defeira Finance (04/12/2026)

> **English summary.** This is an internal security review, not a substitute for a professional audit. It covers
> the Lean programs (Pool, Stake, Perps and Pulse), the app servers (faucet, oracle and the CoinGecko proxy), the
> PREDICT pm-AMM integration and key management.
>
> No critical issue is open. Two **high** design issues in the new perps program were **fixed before deploy**:
> - the emergency exit was a free option for losing traders;
> - there was no way to rotate the oracle key.
>
> **Addendum (Dec 6): Kofre**, a post-quantum vault (Winternitz one-time signatures over SHA-256, verified
> on-chain), was reviewed with the same method: findings K-1 to K-7, none critical, 26 tests against the compiled
> program plus 20 end-to-end checks driving the real UI.
>
> **Addendum (Dec 6, night): Guardião**, a post-quantum upgrade authority (the programs' upgrade authority is a PDA
> that only signs a BPF Upgradeable Loader CPI when the order carries a Winternitz signature; it also governs
> itself), plus a fee-paying relayer for Kofre withdrawals. Findings G-1 to G-8, none critical; 27 tests against
> the real loader, 11 end-to-end tests of the operator script and 15 relayer tests. On devnet (Dec 6) the Guardião
> holds the upgrade authority of every Defeira program (Kofre, pools, staking, perps, spot) and of itself; only Pulse,
> which is not part of the submission, still uses the deploy key.
>
> Medium and low findings were either fixed or documented with their mitigation. Every fix has a test (LiteSVM,
> against the compiled `.so`). The remaining trust assumptions, listed at the end, must be removed before mainnet:
> a trusted oracle, a single admin key, upgradeable programs and an experimental compiler.

**Escopo.** Os programas `NoraDefi/Pool.lean`, `Stake.lean`, `Perps.lean` e `Pulse.lean`; os servidores do app
(`defeira-app/server/faucet.mjs`, `oracle.mjs` e `cg.mjs`); a montagem de transações no app (`src/lib/*`); a
integração com o pm-AMM da PREDICT; os scripts de deploy e a guarda das chaves.

**Método.** Revisão adversarial de cada instrução, com as mesmas perguntas para todas:
- quem assina;
- de quem é cada conta;
- se a conta pode vir duplicada ou trocada;
- se a conta tem overflow ou o arredondamento favorece alguém;
- se a instrução pode ser chamada duas vezes;
- se o dinheiro se conserva.

Para cada achado, um teste no LiteSVM contra o binário compilado.

**Resultado.** 0 críticos abertos · 2 altos corrigidos · 4 médios (1 corrigido, 3 aceitos com mitigação) ·
7 baixos (6 corrigidos, 1 aceito) · 5 informativos.

| ID | Sev. | Onde | Achado | Status |
|---|---|---|---|---|
| H-1 | Alta | Perps | Saída de emergência devolvia o colateral inteiro: o trader no prejuízo esperava o oráculo parar e apagava a perda | **Corrigido** |
| H-2 | Alta | Perps | Não havia como trocar a chave do oráculo se ela vazasse | **Corrigido** |
| M-1 | Média | Perps / oráculo | Arbitragem de latência entre o preço da CoinGecko e o preço na rede dentro da validade (90 s) | **Corrigido em parte** |
| M-2 | Média | App | A chave da Helius vai no JavaScript do site (`VITE_RPC_URL`) | Aceito, com mitigação |
| M-3 | Média | Operação | Uma chave só (a de deploy) controla upgrades, emissão dos tokens de teste, resolução dos mercados e o admin do cofre | Aceito na devnet |
| M-4 | Média | Oráculo | xStocks com pouca liquidez (SPCXx, ANTx) têm preço mais fácil de manipular na fonte | Mitigado |
| L-1 | Baixa | Faucet | Contas falsas em massa esvaziavam o SOL do faucet | **Corrigido** |
| L-2 | Baixa | Proxy CoinGecko | Variando os parâmetros, dava para queimar os créditos da API | **Corrigido** |
| L-3 | Baixa | Servidores | Mensagens de erro podiam conter a URL do RPC com a chave | **Corrigido** |
| L-4 | Baixa | Oráculo | Dois pedidos simultâneos: o segundo podia ficar sem o mercado que pediu | **Corrigido** |
| L-5 | Baixa | Oráculo | Diferença de relógio no limite de 1 h podia fazer um salto de preço falhar | **Corrigido** |
| L-6 | Baixa | Perps | As contas de posição nunca são fechadas (~0,0018 SOL de aluguel cada) | Aceito |
| L-7 | Baixa | Pulse | O programa continua publicado e aceita rodadas novas sem keeper | **Corrigido** (comando `pause`) |
| I-1 | Info | Lean | As provas valem para o modelo matemático, não para o bytecode; o lean-svm é experimental | Declarado |
| I-2 | Info | Brasil Markets | O resultado é informado pelo admin (o pm-AMM não tem oráculo) | Declarado |
| I-3 | Info | Perps | Sem taxa de financiamento entre longs e shorts: o cofre fica com risco direcional | Declarado |
| I-4 | Info | Perps | A liquidez é só da casa (sem LP público) | Declarado |
| I-5 | Info | Pool / Stake | Revisados de novo: nenhum achado novo | — |

---

## Altas

### H-1 · A saída de emergência era uma opção grátis contra o cofre

**Antes:** se o preço ficasse mais de 6 h sem atualização, o dono podia fechar recebendo o colateral **inteiro**,
sem lucro e sem prejuízo. Como o oráculo publica preço só quando alguém usa o app, ficar 6 h parado é comum à
noite. Um trader com prejuízo de 30% podia esperar e sair sem perder nada.

**Correção** (`Perps.lean`, op 8):
- a emergência **fecha pelo último preço publicado**, com a mesma conta e as mesmas taxas do fechamento normal;
- o prazo padrão passou para **3 dias**.

O dinheiro continua nunca ficando preso, mas o prejuízo já registrado vale. Testes: "Emergência não é opção
grátis" (quem esperou recebe 69,59, não os 99,80 de colateral) e a conservação logo depois.

### H-2 · Sem como revogar a chave do oráculo

**Risco:** quem tem a chave do oráculo publica preços. Mesmo com o limite de 20% por atualização, chamadas
seguidas movem o preço rápido. Se a chave vazasse, o único remédio seria migrar o cofre.

**Correção:**
- instrução nova **SetOracle** (op 10), só para o admin;
- comando `perps.ts rotate-oracle`, que cria a chave nova, revoga a antiga e atualiza o `.env`.

Teste: depois da troca, a chave antiga não publica mais e a nova publica.

## Médias

### M-1 · Arbitragem de latência

O preço na rede pode estar até `maxPriceAge` segundos atrás da CoinGecko. Quem vê o preço novo antes da
atualização pode abrir pelo preço antigo e fechar logo depois.

**Correção:**
- a validade do preço caiu de 90 s para **30 s**;
- o servidor republica sempre que o preço tem **10 s** ou mais (antes era 20 s);
- o app atualiza o preço **antes** de toda abertura e todo fechamento.

As taxas de entrada e saída (0,1% cada, ou seja 0,2% do tamanho por ida e volta) comem as diferenças pequenas.

**Fica para depois:** execução em duas etapas (pedido, depois execução no preço seguinte, como no GMX v2) ou
oráculo pull assinado na mesma transação (Pyth Pro).

### M-2 · A chave da Helius fica pública no site

Tudo o que começa com `VITE_` vai para o navegador. A chave da CoinGecko, a do faucet e a do oráculo **não**
começam com `VITE_` e ficam só no servidor.

**Mitigação:**
- no painel da Helius, restringir a chave ao domínio do site;
- se aparecer abuso, trocar a chave;
- um proxy de RPC no servidor foi descartado, porque a confirmação de transações do web3.js usa websocket.

### M-3 · Uma chave só controla tudo

A carteira de deploy é, ao mesmo tempo:
- autoridade de upgrade dos 4 programas;
- autoridade de emissão do tUSDC e do tBRS;
- autoridade de resolução dos mercados do pm-AMM;
- admin do cofre do long/short e do stake.

Isso é aceitável na devnet. **Antes da mainnet:** multisig (Squads), papéis separados, timelock para upgrades e
programas imutáveis depois da auditoria profissional.

As carteiras do **faucet** e do **oráculo** já são separadas da de deploy: nenhuma tem autoridade sobre programas
nem sobre mints.

### M-4 · Manipulação na fonte do preço

O preço vem dos xStocks agregados pela CoinGecko. SpaceX e Anthropic têm menos liquidez nos DEXs.

**Mitigação:**
- teto de exposição desses dois mercados em **3.000 USDC por lado** (os outros têm 10.000);
- variação máxima de 20% por atualização;
- preço da CoinGecko com mais de 10 min é ignorado.

**Mainnet:** mais de uma fonte, TWAP e intervalo de confiança.

## Baixas (resumo)

- **L-1:** teto global de 40 pedidos por hora no faucet, além do intervalo de 1 minuto por IP e da regra "só
  manda se você tiver pouco".
- **L-2:** 60 pedidos por minuto por IP e no máximo 600 caracteres por pedido no `/api/cg` (testado: o 61º pedido
  recebe 429 e o pedido gigante recebe 414).
- **L-3:** `sanitize()` troca URLs por `[rpc]` e esconde `api-key=` nas respostas de erro (testado).
- **L-4:** os pedidos ao oráculo entram numa fila, em vez de um aproveitar o pedido do outro, e um erro não trava
  a fila (testado).
- **L-5:** o servidor só considera o preço "parado" depois de 3.700 s (o contrato usa 3.600), uma margem para
  diferença de relógio.
- **L-6:** o aluguel das contas de posição fica preso. Uma instrução para fechar a conta fica para uma versão
  futura.
- **L-7:** `pulse.ts pause` impede rodadas novas do Pulse. Os resgates continuam sempre liberados.

## O que foi conferido e está ok

**Long/short:**
- toda conta é conferida: dono = programa, tamanho exato, assinatura, cofre e mercado corretos;
- contas duplicadas são recusadas (`requireNonDup`);
- a posição nova precisa assinar (não dá para trocar por outra conta);
- o PDA do cofre é provado na criação;
- o depósito é creditado pelo que realmente chegou;
- o lucro é limitado à reserva, o prejuízo ao colateral, e o arredondamento favorece o cofre;
- ganhos e perdas de 100% ou mais saturam, então não há overflow que trave uma posição;
- `reserved ≤ pool` vale em todas as instruções;
- o saldo do cofre é igual a pool + colateral, conferido depois de **cada** operação nos testes;
- o admin não tira a reserva dos traders;
- a pausa bloqueia só posições novas.

**Pool e Stake:**
- o bug de drenagem do exemplo original continua corrigido (o teste demonstra o bug no original);
- a primeira cota de liquidez fica travada (MIN_LIQ);
- o preço vem das reservas internas, então doar tokens para a pool não muda o preço;
- só quem tem LP saca;
- o `Recover` do stake só devolve o que nunca foi prometido, e só depois do fim do período.

**Brasil Markets:** compra e venda com proteção de preço; a cotação vem de simulação na rede; o pagamento em
SOL/BRS só compra com o USDC garantido.

**Segredos:** `keys/` e `.env` estão no `.gitignore`; os scripts gravam as chaves com permissão 600 e não mostram
nada na tela.

## Testes depois das correções

| Suíte | Verificações |
|---|---|
| Rust (pool e stake, com ataques) | 54 |
| App (pools e stake pelo cliente TS) | 12 |
| Long/short (`.so` compilado) | 56 |
| Brasil Markets (binário real do pm-AMM) | 20 |
| Faucet | 8 |
| Pulse | 36 |

As provas do Lean (pool, stake, Pulse e long/short) dependem só dos axiomas padrão (`propext`, `Quot.sound`) e
não têm nenhum `sorry`.

## Antes de qualquer mainnet

1. Auditoria profissional dos programas **e** do compilador lean-svm, ou verificação do bytecode gerado.
2. Oráculo sem confiança na Defeira (Pyth Pro ou índices 24/7) e execução em duas etapas no long/short.
3. Multisig e papéis separados; programas imutáveis ou com timelock.
4. LP público com cota do cofre e taxa de financiamento entre longs e shorts.
5. Revisão jurídica: mercados de previsão e long/short de ações podem ser regulados (Lei 14.790/2023 no Brasil;
   valores mobiliários em vários países).

---

## Adendo (04/12, tarde): swap de ações e moedas (`NoraDefi/Spot.lean`)

Programa novo, revisado com o mesmo método.

- **Preço:** o balcão só aceita a conta de mercado cujo endereço **e** dono (programa do long/short) foram gravados na criação, com preço de no máximo 30 s. Testado: mercado de outro ativo, conta falsa com preço de US$ 1 e preço velho são recusados.
- **Contas:** os dois cofres do balcão são provados como do PDA `["spot", desk]` na criação (transferência assinada de zero); cofres, mints e PDA são conferidos a cada troca; contas duplicadas são recusadas.
- **Dinheiro:** a entrada é creditada pelo que realmente chegou; arredondamento e taxa (0,3%, teto de 5%) ficam com o balcão; comprar e vender na hora custa ~0,6% (sem lucro grátis). Conservação de USDC e do ativo conferida depois de cada passo.
- **Admin:** só o admin retira estoque, muda a taxa ou pausa.

| ID | Sev. | Achado | Status |
|---|---|---|---|
| S-1 | Média | O balcão herda a confiança no oráculo da Defeira (mesmo risco do H-2/M-1/M-4); com 1x e taxa de 0,3%, a arbitragem de latência precisa de movimentos maiores que 0,6% em 30 s | Aceito na devnet |
| S-2 | Baixa | O estoque é finito: compra maior que o estoque falha inteira (não entrega menos) | Aceito; `spot.ts refill` repõe |
| S-3 | Info | Os tokens tTSLA, tBTC… são de teste e não representam o ativo; a autoridade de emissão é a carteira de deploy | Declarado no app |

Testes: 32 verificações em `defeira-app/test/spot.test.ts` (binários reais do long/short e do balcão) e 7 rotas completas do app em `test/actions.test.ts` (SOL → tTSLA, USDC → tBTC, tTSLA → BRS, tBTC → tTSLA, tTSLA → SOL, preço velho, preço novo).

**Atualização do L-7 (04/12, tarde):** o jogo Pulse continua fora do app. Foi preparado um keeper sob demanda (`defeira-app/server/pulse.mjs`) para quando ele voltar: as rodadas abrem, travam, liquidam e cancelam só enquanto alguém olha a página, com no máximo uma passada a cada 6 s e limite por IP. Ele usa a carteira do oráculo, mas só abre rodada nova se sobrar 0,05 SOL, para nunca deixar o long/short sem preço. O comando `pulse.ts pause` continua disponível. Testes: 7 verificações novas em `test/pulse.test.ts`.

**Correção operacional (04/12, 10:55):** o servidor de preços ficou preso esperando uma confirmação por websocket que nunca chegou, e os pedidos seguintes ficaram na fila. Agora toda chamada do servidor tem tempo máximo, e o app só envia a transação depois de conferir na rede que o preço está novo.

---

## Adendo (06/12): Kofre, cofre pós-quântico (`NoraDefi/Kofre.lean`)

Programa novo e isolado (não toca nos outros), revisado com o mesmo método.

- **Quem autoriza:** nenhuma assinatura Ed25519. O saque só passa com uma assinatura Winternitz (w = 256, 26 correntes de SHA-256 truncado em 24 bytes) cuja raiz é a semente do PDA `["kofr", raiz]`. A carteira só paga a taxa e qualquer um pode enviar o saque. Testado: um terceiro envia e o dinheiro vai para onde o dono assinou.
- **Mensagem assinada:** programa ‖ raiz ‖ mint ‖ conta do cofre ‖ destino ‖ troco ‖ valor ‖ sal. Testado: trocar o destino, o troco, o valor, o sal ou usar a assinatura no cofre de outro token é recusado (erro `0x3`, a raiz não bate).
- **Outras chaves:** a assinatura certa da mensagem feita por outra chave da mesma frase é recusada; uma assinatura válida do cofre de outra pessoa apontando para esta conta passa no hash, mas o token recusa (a conta é de outro PDA); bump trocado é recusado.
- **Dinheiro:** o valor vai ao destino e **todo** o resto ao troco (o cofre da chave seguinte), então o cofre fica zerado depois de cada saque e a réplica falha por falta de saldo. Provado: valor + troco = saldo.
- **Trabalho limitado:** assinatura com mais de 3000 passos é recusada antes de calcular as correntes (~14,5 mil CU). Provado que o trabalho é 255·⌊c/256⌋ + 510; o pior caso aceito, 2805 passos, custa ~337 mil CU no programa.
- **Contas:** contas duplicadas recusadas (erro `0x1`); programa de token conferido; mint e conta do cofre pertencem ao programa de token.
- **Hash da rede:** o laço alterna entre dois buffers e nunca pede à syscall para ler e escrever na mesma memória.

| ID | Sev. | Achado | Status |
|---|---|---|---|
| K-1 | Média | Uso único: duas assinaturas de mensagens diferentes com a mesma chave deixam montar uma terceira. O contrato não consegue impedir que o dono assine duas vezes | Mitigado no app: o plano do saque é salvo antes de ir para a carteira; até confirmar, só existe "Enviar de novo" (mesmos bytes); ao restaurar a frase, o app procura no histórico da rede um saque já assinado por aquela chave |
| K-2 | Baixa | Alguém deposita 1 centavo no cofre para um saque "tudo" virar "tudo menos 1 centavo"; sem a conta do troco, o saque falharia | **Corrigido** no app: a conta do troco é criada no mesmo envio (testado) |
| K-3 | Baixa | A frase fica no localStorage do navegador: uma extensão maliciosa ou um XSS poderia lê-la | Aceito na devnet; antes de mainnet, cifrar com senha ou usar uma carteira de hardware |
| K-4 | Baixa | Restaurar a frase em outro aparelho enquanto um saque que nunca chegou à rede está pendente no primeiro | Declarado; o histórico da rede cobre os saques que chegaram a ela, mesmo os que falharam |
| K-5 | Info | Elos de 24 bytes (192 bits; ~96 contra Grover) e sem semente pública por chave como no SPHINCS+: quem ataca muitos cofres ao mesmo tempo ganha um fator igual ao número de alvos | Declarado; elos de 32 bytes não cabem numa transação de 1232 bytes |
| K-6 | Info | Só protege o que está dentro do cofre; a taxa e o resto da carteira continuam Ed25519 | Declarado no app |
| K-7 | Info | Com Token-2022, quem controla o mint (delegado permanente, congelamento) mexe em qualquer conta, inclusive a do cofre | Declarado; o app usa só tUSDC e tBRS (SPL clássico) |

Testes: 26 verificações em `defeira-app/test/kofre.test.ts` contra o binário real, mostrando o motivo de cada recusa, e 20 de ponta a ponta em `test/e2e-kofre.ts`, com a tela de verdade, uma carteira que assina e o binário no LiteSVM. O de ponta a ponta inclui o BRS em Token-2022 (~341 mil CU), a recusa na carteira seguida de "Enviar de novo" (a instrução que entra na rede é idêntica ao plano salvo) e a restauração da frase noutro navegador. Na devnet, `client/scripts/kofre.ts smoke` guarda 1 tUSDC num cofre descartável, simula uma assinatura falsa (tem de dar `0x3`) e tira o dinheiro de volta.

---

## Adendo (06/12, madrugada): Guardião e saque do Kofre pago pelo servidor

### Guardião (`NoraDefi/Guardiao.lean`)

A chave-mestra (autoridade de atualização) dos contratos passa a ser o PDA `["gard", estado]`. O Guardião só assina a chamada ao instalador de programas (Upgrade, SetAuthority) com uma assinatura Winternitz válida da chave atual.

- **Testes com o instalador de verdade** (LiteSVM, `test/guardiao.test.ts`, 27 verificações):
  - publica um contrato pelo caminho comum e entrega a chave-mestra ao Guardião;
  - a carteira de deploy perde o poder;
  - a atualização passa só com a ordem assinada;
  - a semente é trocada e a velha para de valer;
  - a chave-mestra passa para outro dono e o contrato é travado para sempre;
  - o próprio Guardião atualiza o próprio código (ele se governa);
  - código novo maior que o espaço reservado: o instalador recusa, qualquer carteira aumenta o espaço (ExtendProgram, sem chave-mestra) e a **mesma** ordem, reenviada, passa.
- **Script de operação de ponta a ponta** (`test/guardiao-cli.test.ts`, 11 verificações, RPC falso sobre o LiteSVM): `status`, `adopt`, `upgrade` aumentando o espaço sozinho, palavras erradas (nada é assinado), `conferir`, as 24 palavras digitadas num terminal de verdade sem aparecer na tela, e `release`.
- **Ataques recusados:**
  - buffer do ladrão no lugar do assinado;
  - SOL do buffer desviado;
  - próxima chave trocada;
  - chave já usada (como se tivesse vazado);
  - chave de outro número;
  - assinatura acima do teto;
  - conta falsa no lugar do instalador;
  - o ladrão com o próprio Guardião (o instalador recusa: o dono é outro);
  - iniciar de novo;
  - iniciar o estado de outra pessoa.
- **Código amarrado à assinatura:** o contrato calcula o SHA-256 do código no buffer e o coloca na mensagem. Nem trocando o buffer alguém instala outro código com a mesma ordem.

| ID | Sev. | Achado | Status |
|---|---|---|---|
| G-1 | Alta | Se a semente do Guardião se perder, ninguém mais atualiza os contratos entregues a ele (nem ele mesmo). Se ela vazar, quem a tiver manda nos contratos | Declarado: a semente fica em `keys/` (fora do git) e o `init` mostra as 24 palavras para anotar em papel. Sem o arquivo, o script pede as palavras na hora e confere com a rede antes de assinar; `conferir` testa o papel, e aí o arquivo pode ser apagado. Antes da mainnet: dividir a semente (várias pessoas) e usar aviso prévio (timelock) |
| G-2 | Média | Uso único: duas ordens diferentes assinadas com a mesma chave deixam montar uma terceira | Mitigado no script: a ordem fica em `keys/guardiao-pendente.json` antes do envio e é reenviada igual se algo falhar |
| G-3 | Média | Sem aviso prévio: uma ordem válida troca o código na hora | Roadmap (timelock) |
| G-4 | Baixa | O Guardião se governa: um bug nele que impeça ordens deixaria os contratos dele travados | Aceito (falha para o lado seguro: ninguém consegue mudar nada); testado com auto-atualização |
| G-5 | Info | Na devnet (06/12), o Guardião tem a chave-mestra de todos os contratos da Defeira (Kofre, pools, stake, long/short e swap) e dele mesmo. Só o Pulse, fora da submissão, continua com a carteira de deploy | Declarado no site ("Quem pode mudar as regras?", lido ao vivo da rede) |
| G-6 | Info | As provas em Lean cobrem o modelo (número da ordem, rotação da chave e a verificação do Kofre), não o bytecode | Declarado (igual ao I-1) |
| G-7 | Baixa | O deploy comum não deixa folga: um código novo maior que o espaço reservado faria a ordem falhar | Corrigido no script: `upgrade` aumenta o espaço antes de assinar (ExtendProgram, mínimo de 10 KiB, qualquer carteira paga; simulado na devnet em 06/12). Se a rede passar a exigir a chave-mestra para isso (ExtendProgramChecked), a saída é `release` → `solana program extend` → `adopt`, ou uma ordem nova no Guardião |
| G-8 | Info | O Guardião protege o código dos contratos, não as chaves de operação dentro deles: o oráculo e o admin do long/short (troca a chave do oráculo, pausa mercados e mexe na liquidez livre do cofre, nunca na reserva dos traders), o admin dos balcões do swap e quem financia o stake continuam com chaves comuns | Declarado. Antes da mainnet: admin em multisig e preço da Pyth |

### Saque do Kofre pago pelo servidor (`defeira-app/server/kofre.mjs`)

O app manda o saque já assinado para `/api/kofre`. O servidor paga a taxa com a carteira do faucet e envia. Ele não ganha poder: o saque não tem assinante e a assinatura pós-quântica cobre tudo.

- **Antes de gastar qualquer taxa, o servidor confere o formato do app:**
  - só tUSDC e tBRS;
  - PDA derivado da raiz e do bump;
  - cofre e troco como ATAs dos PDAs;
  - destino igual à ATA da carteira informada;
  - programa de token conhecido.

  Depois simula o envio. Limite por IP e por hora.
- **Testes:** 15 verificações em `test/kofre-relay.test.ts` com o binário real, e o e2e (`test/e2e-kofre.ts`, 22 verificações). O e2e cobre:
  - o saque sem abrir a carteira;
  - o servidor fora (a carteira paga);
  - o servidor fora com a carteira recusada (o app guarda e reenvia sozinho ao voltar);
  - a restauração por 24 palavras.

| ID | Sev. | Achado | Status |
|---|---|---|---|
| R-1 | Baixa | Um abusador pode criar muitos cofres e sacar 1 centavo para gastar o SOL do faucet (taxa + conta do troco ~0,002 SOL) | Mitigado: limite por IP e por hora, só tokens de teste; na mainnet, cobrar a taxa no próprio saque |
| R-2 | Info | O servidor vê o saque antes da rede (como qualquer RPC) | Sem risco: o saque já está assinado e o contrato recusa qualquer mudança |
