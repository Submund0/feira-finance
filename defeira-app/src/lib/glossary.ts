/** Explicações curtas dos termos difíceis (aparecem ao tocar no termo sublinhado). */
import { tr } from "./i18n";

export const G = {
  xstock: () => tr(
    "Token que acompanha o preço de uma ação dos EUA (ex.: TSLAx = Tesla). Aqui são tokens de teste: seguem o preço pela CoinGecko, mas não são a ação de verdade.",
    "A token that tracks the price of a US stock (e.g. TSLAx = Tesla). Here they are test tokens: they follow the CoinGecko price but are not the real stock."),
  pmamm: () => tr(
    "O sistema da PREDICT que faz o preço do SIM e do NÃO: quanto mais gente compra um lado, mais caro ele fica. O preço é a chance que o mercado dá para aquele resultado.",
    "PREDICT's system that prices YES and NO: the more people buy one side, the pricier it gets. The price is the chance the market gives that outcome."),
  winternitz: () => tr(
    "Um tipo de assinatura feito só de hashes (SHA-256 é o hash). Computadores quânticos conseguem quebrar as assinaturas comuns das carteiras, mas não esta.",
    "A signature made only of hashes (SHA-256 is the hash). Quantum computers can break the usual wallet signatures, but not this one."),
  margem: () => tr(
    "O dinheiro que você coloca para abrir a posição. A taxa de entrada sai dela. É o máximo que você pode perder: se o preço for muito contra você, a posição pode ser liquidada e você perde a margem.",
    "The money you put in to open the position. The opening fee comes out of it. It's the most you can lose: if the price moves too far against you, the position can be liquidated and you lose the margin."),
  alavancagem: () => tr(
    "Multiplica o tamanho da posição. Com 5x e 10 USDC de margem, você opera 50 USDC: ganha e perde 5 vezes mais rápido.",
    "Multiplies the position size. With 5x and 10 USDC margin you trade 50 USDC: you gain and lose 5 times faster."),
  liquidacao: () => tr(
    "O preço em que qualquer pessoa pode encerrar a sua posição, porque a perda chegou perto da margem. Se isso acontecer, você perde a margem. Quanto maior a alavancagem, mais perto ele fica do preço atual.",
    "The price at which anyone can close your position because the loss got close to your margin. If that happens, you lose the margin. The higher the leverage, the closer it is to the current price."),
};
