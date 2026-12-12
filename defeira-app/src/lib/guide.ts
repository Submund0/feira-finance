/** Conteúdo da página Guia: o que cada função faz e o passo a passo, em PT e EN.
 *  Cada afirmação foi conferida no código (front e contratos em Lean). Números que ficam gravados
 *  na rede e podem mudar (taxas do Trade, taxa de cada pool, recompensas do stake) não aparecem aqui:
 *  o guia manda a pessoa olhar a linha certa da tela, que lê o valor atual. */
import type { Page } from "./route";

/** [português, inglês] */
export type T = readonly [string, string];

export type GuideSection = {
  id: string;
  title: T;
  /** Página do app que a seção explica (botão "Abrir…"). */
  page?: Page;
  open?: T;
  what: T[];
  steps: { title?: T; items: T[] }[];
  careful: T[];
};

export const GUIDE: GuideSection[] = [
  {
    id: "inicio",
    title: ["Primeiros passos", "Getting started"],
    page: "swap",
    open: ["Ir para o Swap", "Go to Swap"],
    what: [
      ["A Feira Finance roda na devnet, a rede de teste da Solana. Os tokens não valem nada: servem só para experimentar.",
        "Feira Finance runs on devnet, Solana's test network. The tokens have no value: they're only for trying things out."],
      ["Para usar, você precisa de uma carteira (por exemplo, a Phantom) ligada na rede de teste, de tokens de teste e de um pouco de SOL de teste para pagar as taxas da rede. O botão Pegar tokens de teste entrega os tokens e o SOL de teste.",
        "To use it you need a wallet (for example, Phantom) set to the test network, some test tokens and a little test SOL to pay network fees. The Get test tokens button gives you the test tokens and test SOL."],
    ],
    steps: [{
      items: [
        ["Instale a Phantom no navegador ou no celular, se ainda não tiver.", "Install Phantom in your browser or on your phone if you don't have it yet."],
        ["Na Phantom, ligue a rede de teste: toque na sua foto → Configurações → Configurações do desenvolvedor → ligue o Modo Testnet → escolha Solana Devnet. Se os menus da sua Phantom estiverem diferentes, procure \"Testnet\" nas configurações.",
          "In Phantom, turn on the test network: tap your avatar → Settings → Developer Settings → turn on Testnet Mode → pick Solana Devnet. If your Phantom's menus look different, look for \"Testnet\" in the settings."],
        ["Na Feira, confira o selo Devnet no topo da página.", "On Feira, check for the Devnet badge at the top of the page."],
        ["Toque em Conectar e escolha a Phantom. Aprove na Phantom.", "Tap Connect and pick Phantom. Approve in Phantom."],
        ["Toque em Pegar tokens de teste (no quadro de boas-vindas, na faixa de aviso acima da página ou no rodapé) e espere o aviso Recebido.",
          "Tap Get test tokens (in the welcome box, the notice bar above the page or the footer) and wait for the Received notice."],
        ["Você recebe até 100 tUSDC, 500 tBRS e 0,02 SOL. Só vem o que estiver faltando: cada um só chega se você tiver menos de 25 tUSDC, 125 tBRS ou 0,01 SOL. Na Feira, o tUSDC e o tBRS aparecem como USDC e BRS.",
          "You get up to 100 tUSDC, 500 tBRS and 0.02 SOL. You only get what you're missing: each one only arrives if you have less than 25 tUSDC, 125 tBRS or 0.01 SOL. On Feira, tUSDC and tBRS show up as USDC and BRS."],
        ["Para trocar o idioma, toque em EN ou PT no topo. Para trocar entre claro e escuro, toque no ícone de lua ou de sol.",
          "To switch language, tap EN or PT at the top. To switch between light and dark, tap the moon or sun icon."],
        ["Cada transação mostra um aviso no canto da tela. Toque em Ver no explorer para ver a transação na rede.",
          "Each transaction shows a notice in the corner of the screen. Tap View on explorer to see it on the network."],
      ],
    }],
    careful: [
      ["A Phantom avisa que a transação vai falhar, ou aparece \"A carteira está em outra rede\"? Ela não está na devnet. Ligue o Modo Testnet e escolha Solana Devnet.",
        "Phantom warns the transaction will fail, or you see \"Your wallet is on another network\"? It's not on devnet. Turn on Testnet Mode and pick Solana Devnet."],
      ["Deixe sempre um pouco de SOL para as taxas. As telas guardam 0,02 SOL e não deixam gastar. Por isso, o SOL que vem no botão de tokens de teste serve só para as taxas e aparece como saldo 0 no Swap, nas Pools e no Stake: use USDC ou BRS.",
        "Always keep a little SOL for fees. The screens hold back 0.02 SOL so you can't spend it. That's why the SOL from the test tokens button is only for fees and shows as a 0 balance in Swap, Pools and Stake: use USDC or BRS."],
      ["O botão de tokens aceita um pedido por minuto por conexão de internet. Se o limite da hora acabar, tente mais tarde.",
        "The tokens button takes one request per minute per internet connection. If the hourly limit runs out, try again later."],
      ["Avisos de erro não somem sozinhos: leia e feche no ×.", "Error notices don't close on their own: read them and close with ×."],
    ],
  },
  {
    id: "swap",
    title: ["Swap: trocar tokens", "Swap: trade tokens"],
    page: "swap",
    open: ["Abrir o Swap", "Open Swap"],
    what: [
      ["O Swap troca um token por outro na hora. Entre SOL, USDC e BRS, a troca passa por uma pool de liquidez: o preço muda conforme o tamanho da troca, e a taxa da pool fica para quem colocou dinheiro nela.",
        "Swap trades one token for another instantly. Between SOL, USDC and BRS, the trade goes through a liquidity pool: the price moves with the size of your trade, and the pool fee goes to the people who put money in it."],
      ["tBTC, tETH e as ações tokenizadas (tTSLA, tNVDA e outras) são tokens de teste trocados num balcão, pelo preço que o oráculo da Feira publica na rede na hora da troca, tirado da CoinGecko. Depois de um salto grande, esse preço pode levar algumas atualizações para alcançar o mercado. Eles seguem o preço, mas não são o ativo de verdade.",
        "tBTC, tETH and the tokenized stocks (tTSLA, tNVDA and others) are test tokens traded at a desk, at the price the Feira oracle posts on-chain at swap time, taken from CoinGecko. After a big jump, that price may take a few updates to catch up with the market. They follow the price but are not the real asset."],
    ],
    steps: [{
      items: [
        ["Conecte a carteira e abra Swap.", "Connect your wallet and open Swap."],
        ["Em Você paga, digite o valor e escolha o token. Tocar em Saldo preenche tudo o que você pode usar.", "Under You pay, type the amount and pick the token. Tapping Balance fills in everything you can use."],
        ["Em Você recebe, escolha o token que você quer. A seta entre os dois campos inverte os lados.", "Under You receive, pick the token you want. The arrow between the two fields flips the sides."],
        ["Confira as linhas de baixo: preço, taxa e Mínimo recebido. Entre SOL, USDC e BRS, compare com a linha Mercado (CoinGecko), porque a pool não segue o mercado sozinha.",
          "Check the lines below: price, fee and Minimum received. Between SOL, USDC and BRS, compare with the Market (CoinGecko) line, because the pool doesn't follow the market by itself."],
        ["Se quiser, toque no chip Slippage para mudar a tolerância: 0,1%, 0,5% (padrão), 1% ou 3%.", "If you want, tap the Slippage chip to change the tolerance: 0.1%, 0.5% (default), 1% or 3%."],
        ["Toque em Swap, aprove na Phantom e espere o aviso de confirmado.", "Tap Swap, approve in Phantom and wait for the confirmed notice."],
      ],
    }],
    careful: [
      ["Slippage é o quanto o preço pode piorar entre a cotação e a confirmação. Se piorar mais que isso, a troca é cancelada e seus tokens não saem da carteira (no máximo, você paga a pequena taxa da rede em SOL). Tente de novo ou aumente o slippage.",
        "Slippage is how much worse the price can get between the quote and the confirmation. If it gets worse than that, the swap is cancelled and your tokens stay in your wallet (at most you pay the small network fee in SOL). Try again or raise the slippage."],
      ["Impacto no preço alto quer dizer que a pool é pequena para esse valor: troque um valor menor. O número já inclui a taxa da pool. A tela destaca o impacto acima de 3% e avisa acima de 5%.",
        "High price impact means the pool is small for this amount: swap a smaller amount. The number already includes the pool fee. The screen highlights impact above 3% and warns above 5%."],
      ["O slippage volta a 0,5% quando você recarrega a página. Ele também vale para as Pools.", "Slippage goes back to 0.5% when you reload the page. It also applies to Pools."],
      ["Comprando ação, tBTC ou tETH com SOL ou BRS, a troca passa antes pela pool e paga também a taxa da pool. O balcão compra só com o USDC mínimo garantido, e o USDC que sobrar fica na sua carteira.",
        "Buying a stock, tBTC or tETH with SOL or BRS, the trade goes through the pool first and also pays the pool fee. The desk only buys with the guaranteed minimum USDC, and any leftover USDC stays in your wallet."],
    ],
  },
  {
    id: "pools",
    title: ["Pools: ganhar com as trocas", "Pools: earn from swaps"],
    page: "pools",
    open: ["Abrir as Pools", "Open Pools"],
    what: [
      ["Uma pool de liquidez guarda dois tokens (por exemplo, USDC e BRS) para que outras pessoas troquem um pelo outro. Você coloca os dois tokens na proporção atual e recebe LP, o comprovante da sua parte da pool.",
        "A liquidity pool holds two tokens (for example USDC and BRS) so other people can swap one for the other. You add both tokens at the current ratio and get LP, the receipt for your share of the pool."],
      ["Cada troca paga uma taxa que fica dentro da pool. Quando você retira, recebe sua parte das reservas, já com as taxas.",
        "Every swap pays a fee that stays in the pool. When you withdraw, you get your share of the reserves, fees included."],
    ],
    steps: [
      {
        title: ["Adicionar", "Add"],
        items: [
          ["Abra Pools e escolha o par: USDC / BRS, SOL / USDC ou SOL / BRS.", "Open Pools and pick the pair: USDC / BRS, SOL / USDC or SOL / BRS."],
          ["Toque em Adicionar e digite quanto do primeiro token você quer depositar. A tela calcula quanto precisa do segundo.", "Tap Add and type how much of the first token you want to deposit. The screen works out how much of the second one you need."],
          ["Confira Você recebe (as cotas de LP) e toque em Depositar. Aprove na Phantom.", "Check You receive (your LP shares) and tap Deposit. Approve in Phantom."],
        ],
      },
      {
        title: ["Acompanhar e retirar", "Track and withdraw"],
        items: [
          ["Em Sua posição você vê seu LP e a sua % da pool. Seu valor é quanto você receberia hoje. Taxas ganhas é uma estimativa feita com o histórico da sua carteira.",
            "Your position shows your LP and your % of the pool. Your value is what you'd get today. Fees earned is an estimate built from your wallet history."],
          ["Para sair, toque em Retirar, escolha 25%, 50%, 75% ou 100%, confira e confirme. Não há prazo nem multa.",
            "To leave, tap Withdraw, pick 25%, 50%, 75% or 100%, check and confirm. There's no lock-up and no penalty."],
        ],
      },
    ],
    careful: [
      ["Você precisa ter os dois tokens do par.", "You need both tokens of the pair."],
      ["O valor muda com o preço. Se o preço entre os dois tokens mudar, você pode sair com mais de um e menos do outro do que colocou. As taxas não garantem lucro.",
        "Your value moves with the price. If the price between the two tokens changes, you may leave with more of one and less of the other than you put in. Fees don't guarantee a profit."],
      ["As taxas não são pagas à parte: elas saem junto quando você retira.", "Fees aren't paid out separately: they come with your withdrawal."],
    ],
  },
  {
    id: "stake",
    title: ["Stake: receber recompensas", "Stake: earn rewards"],
    page: "stake",
    open: ["Abrir o Stake", "Open Stake"],
    what: [
      ["No Stake você deixa SOL, USDC ou BRS num contrato e recebe recompensas no mesmo token, segundo a segundo, enquanto houver um período de recompensas ativo.",
        "With Stake you leave SOL, USDC or BRS in a contract and earn rewards in the same token, second by second, while a reward period is active."],
      ["As recompensas vêm de um fundo colocado pela Feira e são divididas entre todos que estão em stake, na proporção de quanto cada um colocou. Não há prazo: você retira quando quiser.",
        "Rewards come from a fund added by Feira and are split among everyone staking, in proportion to how much each person put in. There's no lock-up: withdraw whenever you want."],
    ],
    steps: [{
      items: [
        ["Abra Stake e escolha o cartão do token.", "Open Stake and pick the token card."],
        ["Toque em Colocar, digite o valor (ou Máx) e confirme. No primeiro stake de cada token, a carteira paga um pouco de SOL para criar a sua conta de posição.",
          "Tap Stake, type the amount (or Max) and confirm. On your first stake of each token, the wallet pays a little SOL to create your position account."],
        ["Acompanhe Seu stake e Para resgatar.", "Watch Your stake and To claim."],
        ["Resgatar manda as recompensas para a sua carteira. Re-stake resgata e coloca de volta no stake, numa transação só.",
          "Claim sends your rewards to your wallet. Re-stake claims and stakes them again, in a single transaction."],
        ["Para sair, toque em Retirar, digite o valor e confirme. Depois, toque em Resgatar para receber as recompensas.",
          "To leave, tap Unstake, type the amount and confirm. Then tap Claim to get your rewards."],
      ],
    }],
    careful: [
      ["O APR não é garantido. Ele cai quando entra mais gente, sobe quando sai e acaba no fim do período.",
        "The APR isn't guaranteed. It drops when more people join, rises when people leave and ends when the period ends."],
      ["Retirar não resgata: as recompensas continuam em Para resgatar até você tocar em Resgatar.", "Unstaking doesn't claim: rewards stay in To claim until you tap Claim."],
      ["O SOL pago para criar a conta de posição não volta.", "The SOL paid to create the position account doesn't come back."],
      ["Se o total em stake de um token estiver abaixo do mínimo da pool, ninguém acumula recompensa até ele ser atingido.", "If the total staked for a token is below the pool's minimum, nobody earns rewards until it's reached."],
      ["No Re-stake, uma pequena parte da recompensa (0,1%) fica na carteira, de propósito, como margem para o relógio da rede.",
        "With Re-stake, a small part of the reward (0.1%) stays in your wallet on purpose, as a margin for the network clock."],
    ],
  },
  {
    id: "trade",
    title: ["Trade: long e short", "Trade: long and short"],
    page: "acoes",
    open: ["Abrir o Trade", "Open Trade"],
    what: [
      ["No Trade você aposta se o preço de um ativo vai subir (long) ou cair (short), com alavancagem. Você coloca uma margem e a alavancagem multiplica o tamanho da posição: ganhos e perdas crescem na mesma proporção.",
        "On Trade you bet that an asset's price will go up (long) or down (short), with leverage. You put in a margin and leverage multiplies your position size: gains and losses grow by the same factor."],
      ["A outra ponta é um cofre da casa (não é o Cofre do menu). O preço vem do oráculo da Feira, que publica na rede o preço da CoinGecko. A perda nunca passa da margem, e o lucro nunca passa do tamanho da posição.",
        "The other side is a house vault (not the Cofre in the menu). The price comes from the Feira oracle, which posts the CoinGecko price on-chain. A loss never exceeds your margin, and profit never exceeds the position size."],
    ],
    steps: [{
      items: [
        ["Abra Trade e escolha o mercado. O selo ao lado do nome (por exemplo, 20x) é a alavancagem máxima daquele mercado.", "Open Trade and pick the market. The badge next to the name (for example, 20x) is that market's max leverage."],
        ["Confira o preço na rede: é por ele que a posição abre e fecha. O preço da CoinGecko ao lado é só referência.", "Check the on-chain price: positions open and close at this price. The CoinGecko price next to it is only a reference."],
        ["Escolha Long (acha que sobe) ou Short (acha que cai).", "Pick Long (you think it goes up) or Short (you think it goes down)."],
        ["Digite a margem e escolha com o que pagar (USDC, SOL ou BRS). Depois ajuste a alavancagem.", "Type the margin and pick what to pay with (USDC, SOL or BRS). Then set the leverage."],
        ["Leia o resumo antes de confirmar: tamanho da posição, liquidação estimada, margem depois da taxa e taxas.",
          "Read the summary before confirming: position size, estimated liquidation, margin after fee and fees."],
        ["Toque no botão Long ou Short e aprove na Phantom. A posição aparece embaixo, em Posições.", "Tap the Long or Short button and approve in Phantom. The position shows up below, in Positions."],
        ["Para sair, toque em Fechar. O valor no botão é quanto você recebe em USDC se fechar agora, já sem as taxas.",
          "To exit, tap Close. The amount on the button is how much USDC you get if you close now, after fees."],
      ],
    }],
    careful: [
      ["Você pode perder toda a margem. Se o preço chegar na liquidação, a posição pode ser encerrada por qualquer pessoa e você não recebe nada de volta.",
        "You can lose your whole margin. If the price reaches liquidation, anyone can close the position and you get nothing back."],
      ["Quanto maior a alavancagem, mais perto do preço atual fica a liquidação.", "The higher the leverage, the closer liquidation is to the current price."],
      ["As taxas são calculadas sobre o tamanho da posição, não sobre a margem. Há também uma taxa por dia enquanto a posição fica aberta, então a liquidação chega mais perto com o tempo.",
        "Fees are charged on the position size, not the margin. There's also a daily fee while the position is open, so liquidation gets closer over time."],
      ["Se o preço andar mais de 0,5% contra você até a confirmação, a operação é recusada. Tente de novo.", "If the price moves more than 0.5% against you before confirmation, the trade is refused. Try again."],
      ["Cada posição nova prende um pouco de SOL numa conta que não é devolvida.", "Each new position locks a little SOL in an account that isn't refunded."],
    ],
  },
  {
    id: "mercados",
    title: ["Prediction Markets: SIM ou NÃO", "Prediction Markets: YES or NO"],
    page: "mercados",
    open: ["Abrir os Prediction Markets", "Open Prediction Markets"],
    what: [
      ["Nos Prediction Markets você aposta SIM ou NÃO numa pergunta com data para acabar, como um jogo ou a cotação do dólar. O preço de cada lado vai de 0% a 100% e mostra a chance que o mercado dá para aquele resultado.",
        "In Prediction Markets you bet YES or NO on a question with an end date, like a match or the dollar rate. Each side's price goes from 0% to 100% and shows the chance the market gives that outcome."],
      ["Se você acertar, cada ficha vale 1 USDC. Se errar, vale zero. Os mercados rodam no pm-AMM da PREDICT, e o resultado é registrado por uma carteira da Feira a partir da fonte oficial de cada mercado.",
        "If you're right, each share is worth 1 USDC. If you're wrong, it's worth zero. The markets run on PREDICT's pm-AMM, and a Feira wallet records the result from each market's official source."],
    ],
    steps: [
      {
        title: ["Comprar", "Buy"],
        items: [
          ["Abra Prediction Markets e escolha um mercado aberto. Leia a pergunta, a hora em que ele fecha e as Regras, com a fonte oficial.",
            "Open Prediction Markets and pick an open market. Read the question, the closing time and the Rules, with the official source."],
          ["Escolha SIM ou NÃO, escolha com o que pagar e digite o valor.", "Pick YES or NO, pick what to pay with and type the amount."],
          ["Espere a cotação Você recebe: ela mostra quantas fichas você leva e o preço médio.", "Wait for the You get quote: it shows how many shares you get and the average price."],
          ["Toque em Comprar e aprove na Phantom. Suas fichas aparecem no próprio mercado.", "Tap Buy and approve in Phantom. Your shares show up in the market itself."],
        ],
      },
      {
        title: ["Vender ou resgatar", "Sell or claim"],
        items: [
          ["Antes do fechamento, você pode vender: Vender todo o SIM (ou Vender todo o NÃO) vende todas as fichas daquele lado por USDC.", "Before closing, you can sell: Sell all YES (or Sell all NO) sells all your shares on that side for USDC."],
          ["Depois do fechamento, o mercado vai para Mercados fechados e espera o resultado.", "After closing, the market moves to Closed markets and waits for the result."],
          ["Se você acertou, aparece o botão Resgatar em Mercados fechados. O prêmio não é resgatado sozinho: toque nele e aprove.",
            "If you were right, the Claim button shows up under Closed markets. Winnings aren't claimed automatically: tap it and approve."],
        ],
      },
    ],
    careful: [
      ["Se errar, você perde o que pagou.", "If you're wrong, you lose what you paid."],
      ["O preço mostrado no card é estimado. O que vale é a cotação Você recebe. Compras grandes pagam um preço médio pior.",
        "The price on the card is an estimate. What counts is the You get quote. Large buys get a worse average price."],
      ["Depois do fechamento não dá para comprar nem vender pela tela.", "After closing you can't buy or sell from the screen."],
      ["A tela não tem opção de anular um mercado: o resultado registrado é SIM ou NÃO. Leia as Regras: algumas dizem o que acontece se o evento não ocorrer.", "The app has no option to void a market: the recorded result is YES or NO. Read the Rules: some of them say what happens if the event doesn't take place."],
    ],
  },
  {
    id: "perfil",
    title: ["Portfolio: tudo o que é seu", "Portfolio: everything you hold"],
    page: "perfil",
    open: ["Abrir o Portfolio", "Open Portfolio"],
    what: [
      ["O Portfolio junta o que é seu na Feira: saldos, liquidez nas pools, stake, apostas e posições de long/short. No topo aparece um total estimado em dólar.",
        "Portfolio gathers what you hold on Feira: balances, pool liquidity, stake, bets and long/short positions. At the top you see an estimated total in dollars."],
      ["Os números são lidos da rede. Os preços vêm da CoinGecko e do oráculo da Feira. O saldo do Cofre não entra aqui: ele aparece na página Cofre.",
        "The numbers are read from the network. Prices come from CoinGecko and the Feira oracle. The Cofre balance isn't included here: it shows on the Cofre page."],
    ],
    steps: [{
      items: [
        ["Abra Portfolio e conecte a carteira.", "Open Portfolio and connect your wallet."],
        ["Veja o total e a divisão: carteira, pools, stake, Prediction Markets e Trade.", "See the total and the split: wallet, pools, stake, Prediction Markets and Trade."],
        ["Os blocos de pools, stake, apostas e Trade têm um atalho para a página deles, onde você retira, resgata ou fecha.", "The pools, stake, bets and Trade blocks have a shortcut to their page, where you withdraw, claim or close."],
      ],
    }],
    careful: [
      ["O total é uma estimativa: apostas abertas e posições usam o preço de agora, e vender pode render menos.",
        "The total is an estimate: open bets and positions use current prices, and selling may give less."],
      ["Se aparecer \"—\" no lugar de um valor, a CoinGecko não respondeu. Os saldos continuam certos.", "If you see \"—\" instead of a value, CoinGecko didn't respond. Balances are still correct."],
    ],
  },
  {
    id: "trending",
    title: ["Trending: pools em alta", "Trending: hot pools"],
    page: "radar",
    open: ["Abrir o Trending", "Open Trending"],
    what: [
      ["O Trending mostra as pools em alta agora na rede principal da Solana, segundo a CoinGecko: preço, variação, volume, liquidez, idade e alertas de risco.",
        "Trending shows the hot pools right now on Solana mainnet, according to CoinGecko: price, price change, volume, liquidity, age and risk alerts."],
      ["É só para consulta. Esses tokens são de dinheiro de verdade e não são negociados na Feira. Nada ali é recomendação.",
        "It's for reference only. These are real-money tokens and they're not traded on Feira. Nothing there is a recommendation."],
    ],
    steps: [{
      items: [
        ["Abra Trending. Não precisa conectar a carteira.", "Open Trending. No wallet needed."],
        ["Escolha a ordem: Em alta, Volume 24h ou Alta 1h.", "Pick the order: Trending, 24h volume or 1h gain."],
        ["Olhe os alertas: liquidez baixa, pool nova, giro extremo e volátil. Muitos alertas juntos indicam risco alto.",
          "Check the alerts: low liquidity, new pool, extreme turnover and volatile. Many alerts together mean high risk."],
        ["Toque no nome do token para abrir a pool no GeckoTerminal, outro site.", "Tap a token name to open its pool on GeckoTerminal, another site."],
      ],
    }],
    careful: [
      ["Tokens pequenos e novos podem perder quase todo o valor em minutos.", "Small, new tokens can lose almost all their value in minutes."],
    ],
  },
  {
    id: "cofre",
    title: ["Cofre: guardar com proteção quântica", "Cofre: quantum-safe savings"],
    page: "kofre",
    open: ["Abrir o Cofre", "Open the Cofre"],
    what: [
      ["O Cofre guarda USDC ou BRS e só abre com uma assinatura feita só de hashes, que continua segura mesmo contra um computador quântico grande.",
        "The Cofre keeps USDC or BRS and only opens with a signature made only of hashes, which stays safe even against a large quantum computer."],
      ["A chave do cofre é uma frase de 24 palavras, separada da sua carteira e guardada neste navegador. Ela não é a frase de recuperação da Phantom.",
        "The vault's key is a 24-word phrase, separate from your wallet and stored in this browser. It is not your Phantom recovery phrase."],
    ],
    steps: [
      {
        title: ["Criar e guardar", "Create and save"],
        items: [
          ["Abra Cofre, conecte a carteira e toque em Criar meu cofre. Nada é cobrado nessa etapa.", "Open Cofre, connect your wallet and tap Create my vault. Nothing is charged at this step."],
          ["Escolha USDC ou BRS, digite quanto guardar e toque em Guardar no cofre.", "Pick USDC or BRS, type how much to save and tap Save in vault."],
          ["Na primeira vez aparecem as 24 palavras. Escreva à mão, num papel, na ordem, sem ninguém olhando e sem compartilhar a tela. Confira palavra por palavra.",
            "The first time, the 24 words appear. Write them by hand, on paper, in order, with nobody watching and no screen sharing. Check them word by word."],
          ["Marque que anotou, toque em Continuar e aprove na Phantom.", "Tick that you wrote them down, tap Continue and approve in Phantom."],
        ],
      },
      {
        title: ["Tirar", "Withdraw"],
        items: [
          ["Toque em Tirar e digite o valor. Por padrão o dinheiro volta para a sua carteira; para mandar a outra pessoa, use Enviar para outra e confira o endereço.",
            "Tap Withdraw and type the amount. By default the money goes back to your wallet; to send it to someone else, use Send to another and check the address."],
          ["Normalmente a Feira paga a taxa e a Phantom nem abre. Se o servidor da Feira estiver fora, a Phantom pede aprovação e a sua carteira paga.",
            "Usually Feira pays the fee and Phantom doesn't even open. If Feira's server is down, Phantom asks for approval and your wallet pays."],
          ["O que sobrar passa sozinho para um cofre novo, com chave nova. O saldo continua aparecendo no Cofre.", "Whatever is left moves on its own to a new vault with a new key. The balance still shows in the Cofre."],
        ],
      },
      {
        title: ["Abrir em outro navegador", "Open in another browser"],
        items: [
          ["Abra a Feira pelo endereço oficial, vá em Cofre e toque em Já tenho as 24 palavras de um cofre.", "Open Feira at the official address, go to Cofre and tap I already have the 24 words of a vault."],
          ["Digite as palavras na ordem e toque em Abrir cofre. Use um aparelho de cada vez.", "Type the words in order and tap Open vault. Use one device at a time."],
        ],
      },
    ],
    careful: [
      ["Se você perder as 24 palavras e o navegador for limpo, trocado ou perdido, o dinheiro fica preso para sempre. Ninguém recupera, nem a Feira.",
        "If you lose the 24 words and the browser is cleared, replaced or lost, the money is locked forever. Nobody can recover it, not even Feira."],
      ["Quem tiver as 24 palavras tira todo o dinheiro do cofre. Nunca mostre nem mande as palavras a ninguém. Ninguém da Feira vai pedir.",
        "Whoever has the 24 words can take all the money in the vault. Never show or send the words to anyone. Nobody from Feira will ask for them."],
      ["Prefira papel: nada de print, mensagem, e-mail ou nuvem.", "Prefer paper: no screenshots, messages, email or cloud."],
      ["O cofre segue o navegador, não a carteira. Em outro navegador, a mesma Phantom não mostra o seu cofre: use as 24 palavras.",
        "The vault follows the browser, not the wallet. In another browser, the same Phantom won't show your vault: use the 24 words."],
      ["A frase fica salva no navegador sem senha. Use um navegador limpo, sem extensões estranhas.", "The phrase is stored in the browser without a password. Use a clean browser, without unknown extensions."],
      ["Deposite só pelo botão Guardar no cofre: o endereço do cofre muda depois de cada saque.", "Deposit only with the Save in vault button: the vault address changes after every withdrawal."],
    ],
  },
  {
    id: "seguranca",
    title: ["Segurança: quem pode mudar as regras", "Security: who can change the rules"],
    page: "kofre",
    open: ["Ver na página do Cofre", "See it on the Cofre page"],
    what: [
      ["Um contrato na Solana pode ter uma chave-mestra (a autoridade de atualização) que troca o código dele. Nos contratos da Feira listados no cartão, essa chave é o Guardião, um contrato que só aceita uma troca se ela vier com uma assinatura pós-quântica.",
        "A Solana program can have a master key (the upgrade authority) that replaces its code. For the Feira programs listed in the card, that key is the Guardião, a program that only accepts a change if it comes with a post-quantum signature."],
      ["Na página Cofre, o cartão Quem pode mudar as regras? lê da rede, na hora, quem controla cada contrato. Toque no nome de um contrato para conferir no explorer.",
        "On the Cofre page, the Who can change the rules? card reads live from the network who controls each program. Tap a program's name to check it on the explorer."],
    ],
    steps: [],
    careful: [
      ["O Guardião não quer dizer que ninguém pode mudar o código. Quem guarda a semente dele (a equipe da Feira) ainda pode trocar o código, sem aviso prévio. O que muda é que a troca exige uma assinatura pós-quântica.",
        "The Guardião doesn't mean nobody can change the code. Whoever holds its seed (the Feira team) can still replace the code, with no advance notice. What changes is that the change requires a post-quantum signature."],
      ["O oráculo de preços, o admin do Trade, o admin dos balcões de ações do Swap e o admin do Stake usam chaves comuns. A sua Phantom também.",
        "The price oracle, the Trade admin, the admin of the Swap stock desks and the Stake admin use regular keys. So does your Phantom."],
      ["Os Prediction Markets usam o programa da PREDICT, que não é da Feira e não aparece no cartão.", "Prediction Markets use PREDICT's program, which isn't Feira's and isn't shown in the card."],
      ["Os contratos são escritos em Lean 4, e algumas regras têm prova matemática, por exemplo: no Trade, a perda nunca passa da margem. As provas valem para o modelo matemático dessas regras, não para todo o código que roda na rede.",
        "The programs are written in Lean 4, and some rules have mathematical proofs, for example: on Trade, a loss never exceeds the margin. The proofs cover the mathematical model of those rules, not all the code running on-chain."],
      ["Tudo está na devnet, com tokens de teste, e não houve auditoria externa.", "Everything is on devnet with test tokens, and there has been no external audit."],
    ],
  },
];
