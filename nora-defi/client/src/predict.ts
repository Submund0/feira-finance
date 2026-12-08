/**
 * Brasil Markets: mercados SIM/NÃO no pm-AMM da PREDICT (programa Anchor na devnet).
 * Layout e instruções conferidos contra o programa implantado (8V872c…): mesmos
 * discriminadores, tamanhos de dados e contas das transações reais da devnet.
 *
 * Comprar SIM com X USDC  = mint_pair(X) [X SIM + X NÃO] + swap NÃO→SIM (X NÃO)  → só SIM na carteira
 * Vender  SIM             = swap SIM→NÃO (parte) + redeem_pair (pares SIM+NÃO → USDC)
 * Depois do resultado     = claim_winnings: cada token vencedor vale 1 USDC.
 */
import { ComputeBudgetProgram, PublicKey, SystemProgram, SYSVAR_RENT_PUBKEY, TransactionInstruction } from "@solana/web3.js";
import type { AccountInfo } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction,
} from "@solana/spl-token";

export const PM_AMM_PROGRAM = new PublicKey("8V872cTKfH1gC5zBvQhrQN2DXSmRNokPPjPsBE46MZNj");
export const TOKEN_METADATA_PROGRAM = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
export const MARKET_SIZE = 507;

const D = {
  initialize_market: "2323bdc19b30aacb", deposit_liquidity: "f5633b199747e9f9", mint_pair: "13955e6eb5ba216b",
  redeem_pair: "9d667dc01f30a572", swap_yes_no: "a96a78c3a90bfc34", resolve_market: "9b1750ad2e4a17ef",
  claim_winnings: "a1d7183b0eecf2dd", claim_lp_residuals: "f589c5e6cc5db71c", withdraw_liquidity: "959e21b92ff3fd1f",
  accrue: "174c8095e5f748e4",
} as const;
export const MARKET_DISC = "dbbed53700e3c69a";

const disc = (k: keyof typeof D) => Buffer.from(D[k], "hex");
const u64 = (v: bigint | number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const i64 = (v: bigint | number) => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(v)); return b; };
const u16 = (v: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(v); return b; };
const str = (s: string) => { const b = Buffer.from(s, "utf8"); return Buffer.concat([Buffer.from(Uint32Array.of(b.length).buffer), b]); };
const w = (pubkey: PublicKey, isSigner = false) => ({ pubkey, isSigner, isWritable: true });
const r = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false });
const pda = (seeds: Buffer[], prog = PM_AMM_PROGRAM) => PublicKey.findProgramAddressSync(seeds, prog)[0];

export function marketPda(marketId: bigint, prog = PM_AMM_PROGRAM) { return pda([Buffer.from("market"), u64(marketId)], prog); }

export interface PmKeys {
  program: PublicKey; market: PublicKey; collateral: PublicKey;
  yesMint: PublicKey; noMint: PublicKey; vault: PublicKey; poolYes: PublicKey; poolNo: PublicKey;
}
export function deriveKeys(marketId: bigint, collateral: PublicKey, prog = PM_AMM_PROGRAM): PmKeys {
  const market = marketPda(marketId, prog);
  const s = (n: string) => pda([Buffer.from(n), market.toBuffer()], prog);
  return { program: prog, market, collateral, yesMint: s("yes_mint"), noMint: s("no_mint"), vault: s("vault"), poolYes: s("pool_yes"), poolNo: s("pool_no") };
}
const metadataPda = (mint: PublicKey) => pda([Buffer.from("metadata"), TOKEN_METADATA_PROGRAM.toBuffer(), mint.toBuffer()], TOKEN_METADATA_PROGRAM);
export const lpPda = (k: PmKeys, owner: PublicKey) => pda([Buffer.from("lp"), k.market.toBuffer(), owner.toBuffer()], k.program);

/** Números de ponto fixo I80F48 (48 bits fracionários), como o programa grava. */
const fx = (d: Buffer, o: number) => Number(d.readBigUInt64LE(o) + (d.readBigUInt64LE(o + 8) << 64n)) / 2 ** 48;

export interface MarketState {
  authority: PublicKey; marketId: bigint; collateral: PublicKey; yesMint: PublicKey; noMint: PublicKey;
  vault: PublicKey; poolYes: PublicKey; poolNo: PublicKey; startTs: number; endTs: number;
  lZero: number; reserveYes: number; reserveNo: number; totalLpShares: number;
  resolved: boolean; winningSide: 0 | 1 | 2; name: string; initialPrice: number;
}
export function decodeMarket(d: Buffer): MarketState {
  if (d.length !== MARKET_SIZE || d.subarray(0, 8).toString("hex") !== MARKET_DISC) throw new Error("não é um mercado pm-AMM (layout atual)");
  const key = (o: number) => new PublicKey(d.subarray(o, o + 32));
  return {
    authority: key(8), marketId: d.readBigUInt64LE(40), collateral: key(48), yesMint: key(80), noMint: key(112),
    vault: key(144), poolYes: key(176), poolNo: key(208), startTs: Number(d.readBigInt64LE(240)), endTs: Number(d.readBigInt64LE(248)),
    lZero: fx(d, 256), reserveYes: fx(d, 272), reserveNo: fx(d, 288), totalLpShares: fx(d, 360),
    resolved: d[376] === 1, winningSide: d[377] as 0 | 1 | 2,
    name: d.subarray(379, 443).toString("utf8").replace(/\0+$/, ""), initialPrice: fx(d, 443),
  };
}

/** Φ (normal padrão acumulada), precisão ~1e-7 — só para exibir o preço. */
function normCdf(z: number) {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const p = 0.3989422804014327 * Math.exp(-z * z / 2) * t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return z >= 0 ? 1 - p : p;
}
/** Preço do SIM (probabilidade implícita, 0–1) pelo pm-AMM: P = Φ((y − x) / L_eff), L_eff = L₀·√(T − t). */
export function yesPrice(m: MarketState, now: number): number {
  if (m.resolved) return m.winningSide === 1 ? 1 : 0;
  if (m.lZero === 0) return m.initialPrice;
  const leff = m.lZero * Math.sqrt(Math.max(1, m.endTs - now));
  return normCdf((m.reserveNo - m.reserveYes) / leff);
}

const ata = (mint: PublicKey, owner: PublicKey) => getAssociatedTokenAddressSync(mint, owner, true, TOKEN_PROGRAM_ID);
export const userAtas = (k: PmKeys, owner: PublicKey) => ({ usdc: ata(k.collateral, owner), yes: ata(k.yesMint, owner), no: ata(k.noMint, owner) });
export function ensureAtasIxs(k: PmKeys, owner: PublicKey, payer = owner) {
  const a = userAtas(k, owner);
  return [
    createAssociatedTokenAccountIdempotentInstruction(payer, a.yes, owner, k.yesMint, TOKEN_PROGRAM_ID),
    createAssociatedTokenAccountIdempotentInstruction(payer, a.no, owner, k.noMint, TOKEN_PROGRAM_ID),
  ];
}

export function initializeMarketIx(k: PmKeys, authority: PublicKey, marketId: bigint, endTs: number, name: string, initialPriceBps: number) {
  if (Buffer.byteLength(name) < 1 || Buffer.byteLength(name) > 64) throw new Error("nome do mercado: 1 a 64 bytes");
  if (initialPriceBps < 100 || initialPriceBps > 9900) throw new Error("preço inicial entre 1% e 99%");
  return new TransactionInstruction({
    programId: k.program,
    keys: [w(authority, true), w(k.market), r(k.collateral), w(k.yesMint), w(k.noMint), w(k.vault), w(k.poolYes), w(k.poolNo),
      w(metadataPda(k.yesMint)), w(metadataPda(k.noMint)), r(TOKEN_METADATA_PROGRAM), r(SystemProgram.programId), r(TOKEN_PROGRAM_ID), r(SYSVAR_RENT_PUBKEY)],
    data: Buffer.concat([disc("initialize_market"), u64(marketId), i64(endTs), str(name), u16(initialPriceBps)]),
  });
}

/** Liquidez: `amount` USDC entram no cofre; `budget` dimensiona a curva (com preço 50%, amount = budget). */
export function depositLiquidityIx(k: PmKeys, owner: PublicKey, amount: bigint, budget: bigint) {
  const a = userAtas(k, owner);
  return new TransactionInstruction({
    programId: k.program,
    keys: [w(owner, true), w(k.market), r(k.collateral), w(k.yesMint), w(k.noMint), w(k.vault), w(k.poolYes), w(k.poolNo),
      w(a.usdc), w(a.yes), w(a.no), w(lpPda(k, owner)), r(SystemProgram.programId), r(TOKEN_PROGRAM_ID)],
    data: Buffer.concat([disc("deposit_liquidity"), u64(amount), u64(budget)]),
  });
}

/** Liquidez inicial com preço 50%: as reservas saem ≈ budget (+ arredondamento), então o depósito
 *  leva 0,01 USDC a mais (o pm-AMM exige amount ≥ max(x*, y*)); a sobra volta como pares SIM+NÃO.
 *  O depósito gasta ~470 mil CUs: precisa do limite de compute aumentado. */
export function seedLiquidityIxs(k: PmKeys, owner: PublicKey, budget: bigint) {
  return [cuLimit(800_000), ...ensureAtasIxs(k, owner), depositLiquidityIx(k, owner, budget + 10_000n, budget)];
}
export const cuLimit = (units: number) => ComputeBudgetProgram.setComputeUnitLimit({ units });

export function mintPairIx(k: PmKeys, owner: PublicKey, amount: bigint) {
  const a = userAtas(k, owner);
  return new TransactionInstruction({
    programId: k.program,
    keys: [w(owner, true), r(k.market), r(k.collateral), w(k.yesMint), w(k.noMint), w(k.vault), w(a.usdc), w(a.yes), w(a.no), r(TOKEN_PROGRAM_ID)],
    data: Buffer.concat([disc("mint_pair"), u64(amount)]),
  });
}

export function redeemPairIx(k: PmKeys, owner: PublicKey, amount: bigint) {
  const a = userAtas(k, owner);
  return new TransactionInstruction({
    programId: k.program,
    keys: [w(owner, true), r(k.market), r(k.collateral), w(k.yesMint), w(k.noMint), w(k.vault), w(a.yes), w(a.no), w(a.usdc), r(TOKEN_PROGRAM_ID)],
    data: Buffer.concat([disc("redeem_pair"), u64(amount)]),
  });
}

export const YES_TO_NO = 0, NO_TO_YES = 1;
export function swapIx(k: PmKeys, owner: PublicKey, direction: 0 | 1, amountIn: bigint, minOut: bigint) {
  const a = userAtas(k, owner);
  return new TransactionInstruction({
    programId: k.program,
    keys: [w(owner, true), w(k.market), r(k.yesMint), r(k.noMint), w(k.poolYes), w(k.poolNo), w(a.yes), w(a.no), r(TOKEN_PROGRAM_ID)],
    data: Buffer.concat([disc("swap_yes_no"), Buffer.from([direction]), u64(amountIn), u64(minOut)]),
  });
}

/** Só a autoridade do mercado, e só depois de end_ts. 'yes' = SIM venceu. */
export function resolveIx(k: PmKeys, authority: PublicKey, winner: "yes" | "no") {
  return new TransactionInstruction({
    programId: k.program, keys: [{ pubkey: authority, isSigner: true, isWritable: false }, w(k.market)],
    data: Buffer.concat([disc("resolve_market"), Buffer.from([winner === "yes" ? 0 : 1])]),
  });
}

/** Mercados da Defeira: pergunta, regra de resolução e fonte (vão no devnet.json). */
export interface BrasilMarket { slug: string; marketId: string; question: string; rules: string; source: string; endTs: number; keys: Record<string, string> }
export const BRASIL_MARKETS = [
  {
    slug: "copa-palmeiras",
    question: "Palmeiras é campeão da Copa do Brasil 2026?",
    rules: "Final em jogo único contra o Grêmio, 06/12/2026, no Mané Garrincha (Brasília). Vale o campeão oficial, contando prorrogação e pênaltis. As negociações fecham às 16h de Brasília, no horário do início do jogo.",
    source: "Resultado oficial da CBF (cbf.com.br)",
    end: "2026-12-06T16:00:00-03:00",
  },
  {
    slug: "dolar-6",
    question: "Dólar acima de R$ 6,00 no fim de 2026?",
    rules: "SIM se a última PTAX de venda do dólar publicada pelo Banco Central em 2026 for maior que R$ 6,0000. Igual ou menor dá NÃO. As negociações fecham em 31/12/2026, às 23h59 de Brasília.",
    source: "PTAX do Banco Central do Brasil (bcb.gov.br)",
    end: "2026-12-31T23:59:59-03:00",
  },
  // PGL Major Singapore 2026 (CS2): quartas de final, melhor de 3. Negociação fecha no início da série.
  {
    slug: "cs-major-g2-nip",
    question: "G2 vence a NIP nas quartas do Major de Singapura?",
    rules: "Quartas de final do PGL Major Singapore 2026 (CS2), melhor de 3, em 10/12/2026. SIM se a G2 vencer a série contra a Ninjas in Pyjamas; NÃO se a NIP vencer. Se a série não acontecer até 13/12/2026, dá NÃO. As negociações fecham às 6h de Brasília (9h UTC), no início da série.",
    source: "Resultado oficial da PGL (pglesports.com) e HLTV (hltv.org)",
    end: "2026-12-10T06:00:00-03:00",
    auto: { kind: "series", yes: "G2", no: "NIP" },
  },
  {
    slug: "cs-major-navi-fut",
    question: "NAVI vence a FUT nas quartas do Major de Singapura?",
    rules: "Quartas de final do PGL Major Singapore 2026 (CS2), melhor de 3, em 10/12/2026. SIM se a Natus Vincere vencer a série contra a FUT Esports; NÃO se a FUT vencer. Se a série não acontecer até 13/12/2026, dá NÃO. As negociações fecham às 9h de Brasília (12h UTC), no início da série.",
    source: "Resultado oficial da PGL (pglesports.com) e HLTV (hltv.org)",
    end: "2026-12-10T09:00:00-03:00",
    auto: { kind: "series", yes: "NAVI", no: "FUT" },
  },
  {
    slug: "cs-major-vitality-theone",
    question: "Vitality vence a The One nas quartas do Major de Singapura?",
    rules: "Quartas de final do PGL Major Singapore 2026 (CS2), melhor de 3, em 11/12/2026. SIM se a Team Vitality vencer a série contra a The One (1win); NÃO se a The One vencer. Se a série não acontecer até 13/12/2026, dá NÃO. As negociações fecham às 6h de Brasília (9h UTC), no início da série.",
    source: "Resultado oficial da PGL (pglesports.com) e HLTV (hltv.org)",
    end: "2026-12-11T06:00:00-03:00",
    auto: { kind: "series", yes: "VITALITY", no: "THEONE" },
  },
  {
    slug: "cs-major-furia-spirit",
    question: "FURIA vence a Spirit nas quartas do Major de Singapura?",
    rules: "Quartas de final do PGL Major Singapore 2026 (CS2), melhor de 3, em 11/12/2026. SIM se a FURIA vencer a série contra a Team Spirit; NÃO se a Spirit vencer. Se a série não acontecer até 13/12/2026, dá NÃO. As negociações fecham às 9h de Brasília (12h UTC), no início da série.",
    source: "Resultado oficial da PGL (pglesports.com) e HLTV (hltv.org)",
    end: "2026-12-11T09:00:00-03:00",
    auto: { kind: "series", yes: "FURIA", no: "SPIRIT" },
  },
  {
    slug: "cs-major-furia-campea",
    question: "FURIA campeã do Major de Singapura?",
    rules: "SIM se a FURIA for a campeã oficial do PGL Major Singapore 2026 (CS2); a grande final, melhor de 5, é em 13/12/2026. Qualquer outro campeão dá NÃO. As negociações fecham em 12/12/2026, às 23h59 de Brasília, antes da final.",
    source: "Resultado oficial da PGL (pglesports.com) e HLTV (hltv.org)",
    end: "2026-12-12T23:59:00-03:00",
    auto: { kind: "champion", team: "FURIA", since: "2026-12-10T00:00:00Z" },
  },
] as const;

export function claimWinningsIx(k: PmKeys, owner: PublicKey, amount: bigint) {
  const a = userAtas(k, owner);
  return new TransactionInstruction({
    programId: k.program,
    keys: [w(owner, true), r(k.market), r(k.collateral), w(k.yesMint), w(k.noMint), w(k.vault), w(a.yes), w(a.no), w(a.usdc), r(TOKEN_PROGRAM_ID)],
    data: Buffer.concat([disc("claim_winnings"), u64(amount)]),
  });
}

export function claimLpResidualsIx(k: PmKeys, owner: PublicKey) {
  const a = userAtas(k, owner);
  return new TransactionInstruction({
    programId: k.program,
    keys: [{ pubkey: owner, isSigner: true, isWritable: false }, w(k.market), r(k.yesMint), r(k.noMint), w(k.poolYes), w(k.poolNo),
      w(lpPda(k, owner)), w(a.yes), w(a.no), r(TOKEN_PROGRAM_ID)],
    data: disc("claim_lp_residuals"),
  });
}

/** Compra: USDC → SIM (ou NÃO) numa transação só. `minOut` = mínimo de tokens extras do swap. */
export function buyIxs(k: PmKeys, owner: PublicKey, side: "yes" | "no", usdc: bigint, minSwapOut: bigint, cu = 900_000) {
  // Compras reais na devnet gastaram até ~575 mil CUs (o swap do pm-AMM varia com o preço): folga grande
  return [cuLimit(cu), ...ensureAtasIxs(k, owner), mintPairIx(k, owner, usdc), swapIx(k, owner, side === "yes" ? NO_TO_YES : YES_TO_NO, usdc, minSwapOut)];
}

/** Venda: troca a metade certa e resgata os pares. `sell` = tokens do lado a vender; `swapIn` vem da cotação. */
export function sellIxs(k: PmKeys, owner: PublicKey, side: "yes" | "no", swapIn: bigint, minSwapOut: bigint, redeem: bigint) {
  return [cuLimit(800_000), swapIx(k, owner, side === "yes" ? YES_TO_NO : NO_TO_YES, swapIn, minSwapOut), redeemPairIx(k, owner, redeem)];
}

export const tokenAmount = (info: AccountInfo<Buffer> | null | undefined) => (info && info.data.length >= 72 ? info.data.readBigUInt64LE(64) : 0n);
