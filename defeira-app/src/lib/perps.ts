/**
 * Cliente do programa nora_perps (NoraDefi/Perps.lean): long/short com alavancagem em ações tokenizadas.
 * Layouts e instruções espelham o .lean. Preços em micro-USD (6 casas), valores em unidades do USDC.
 */
import { Keypair, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { findPda, asBuf } from "./pda";

export const VAULT_SIZE = 224;
export const MARKET_SIZE = 96;
export const POSITION_SIZE = 120;
export const LONG = 1, SHORT = 2;
export const STATUS = ["", "Aberta", "Fechada", "Liquidada", "Fechada (emergência)"] as const;

/** Ações brasileiras (preço: brapi em reais, convertido para dólar pelo oráculo; só no horário do pregão). */
export const B3_STOCKS = [
  { symbol: "PETR4", name: "Petrobras PN", b3: "PETR4", kind: "b3", lev: 5 },
  { symbol: "VALE3", name: "Vale", b3: "VALE3", kind: "b3", lev: 5 },
  { symbol: "ITUB4", name: "Itaú Unibanco", b3: "ITUB4", kind: "b3", lev: 5 },
  { symbol: "AXIA3", name: "Axia Energia", b3: "AXIA3", kind: "b3", lev: 5 },
  { symbol: "B3SA3", name: "B3", b3: "B3SA3", kind: "b3", lev: 5 },
  { symbol: "ABEV3", name: "Ambev", b3: "ABEV3", kind: "b3", lev: 5 },
  { symbol: "PRIO3", name: "PRIO", b3: "PRIO3", kind: "b3", lev: 5 },
  { symbol: "PETR3", name: "Petrobras ON", b3: "PETR3", kind: "b3", lev: 5 },
  { symbol: "WEGE3", name: "WEG", b3: "WEGE3", kind: "b3", lev: 5 },
  { symbol: "BBAS3", name: "Banco do Brasil", b3: "BBAS3", kind: "b3", lev: 5 },
  { symbol: "MOTV3", name: "Motiva", b3: "MOTV3", kind: "b3", lev: 5 },
  { symbol: "EMBJ3", name: "Embraer", b3: "EMBJ3", kind: "b3", lev: 5 },
  { symbol: "SUZB3", name: "Suzano", b3: "SUZB3", kind: "b3", lev: 5 },
] as const;

export const PRICE_DEC = 6;

/** Mercados (preço de referência: CoinGecko). `lev` = alavancagem máxima ao criar o mercado; `dec` = casas do token de teste no swap. */
export const STOCKS = [
  { symbol: "BTC", name: "Bitcoin", cg: "bitcoin", kind: "crypto", lev: 20, dec: 8 },
  { symbol: "ETH", name: "Ethereum", cg: "ethereum", kind: "crypto", lev: 20, dec: 8 },
  { symbol: "SOL", name: "Solana", cg: "solana", kind: "crypto", lev: 20, dec: 9 },
  { symbol: "TSLAx", name: "Tesla", cg: "tesla-xstock", kind: "stock", lev: 10, dec: 6 },
  { symbol: "NVDAx", name: "Nvidia", cg: "nvidia-xstock", kind: "stock", lev: 10, dec: 6 },
  { symbol: "AAPLx", name: "Apple", cg: "apple-xstock", kind: "stock", lev: 10, dec: 6 },
  { symbol: "SPYx", name: "S&P 500", cg: "sp500-xstock", kind: "stock", lev: 10, dec: 6 },
  { symbol: "QQQx", name: "Nasdaq 100", cg: "nasdaq-xstock", kind: "stock", lev: 10, dec: 6 },
  { symbol: "SPCXx", name: "SpaceX", cg: "spacex-xstocks", kind: "stock", lev: 5, dec: 6 },
  { symbol: "ANTx", name: "Anthropic", cg: "anthropic-xstock", kind: "stock", lev: 5, dec: 6 },
] as const;
export type AssetMeta = (typeof STOCKS)[number];
export const assetMeta = (symbol: string): { symbol: string; name: string; kind: string; lev: number } | undefined =>
  STOCKS.find((s) => s.symbol === symbol) ?? B3_STOCKS.find((s) => s.symbol === symbol);

const u8 = (v: number) => Buffer.from([v]);
const u16 = (v: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(v); return b; };
const u64 = (v: bigint | number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const w = (pubkey: PublicKey, isSigner = false) => ({ pubkey, isSigner, isWritable: true });
const r = (pubkey: PublicKey, isSigner = false) => ({ pubkey, isSigner, isWritable: false });
const key = (d: Buffer, o: number) => new PublicKey(d.subarray(o, o + 32));
type Rent = (n: number) => Promise<number> | number;

export const symbolBytes = (s: string) => { const b = Buffer.alloc(8); b.write(s.slice(0, 8), "ascii"); return b; };
export const toMicro = (usd: number) => BigInt(Math.round(usd * 1e6));
export const fromMicro = (x: bigint) => Number(x) / 1e6;

export function perpPda(programId: PublicKey, vault: PublicKey): [PublicKey, number] {
  return findPda([Buffer.from("perp"), vault.toBytes()], programId);
}

export interface VaultState {
  bump: number; decimals: number; openBps: number; closeBps: number;
  admin: PublicKey; oracle: PublicKey; vaultToken: PublicKey; pdaAuth: PublicKey; mint: PublicKey;
  pool: bigint; collTotal: bigint; reserved: bigint; maxPriceAge: bigint;
  borrowBpd: number; liqBps: number; liqRewardBps: number; maxMoveBps: number; minCollateral: bigint; emergencyAge: bigint;
}
export function decodeVault(raw: Uint8Array): VaultState {
  const d = asBuf(raw);
  if (d.length !== VAULT_SIZE || d[0] !== 1) throw new Error("não é um cofre de perps");
  return {
    bump: d[1], decimals: d[2], openBps: d.readUInt16LE(4), closeBps: d.readUInt16LE(6),
    admin: key(d, 8), oracle: key(d, 40), vaultToken: key(d, 72), pdaAuth: key(d, 104), mint: key(d, 136),
    pool: d.readBigUInt64LE(168), collTotal: d.readBigUInt64LE(176), reserved: d.readBigUInt64LE(184), maxPriceAge: d.readBigUInt64LE(192),
    borrowBpd: d.readUInt16LE(200), liqBps: d.readUInt16LE(202), liqRewardBps: d.readUInt16LE(204), maxMoveBps: d.readUInt16LE(206),
    minCollateral: d.readBigUInt64LE(208), emergencyAge: d.readBigUInt64LE(216),
  };
}

export interface MarketState {
  maxLeverage: number; paused: boolean; vault: PublicKey; symbol: string;
  price: bigint; priceTime: bigint; longOI: bigint; shortOI: bigint; maxOI: bigint; opened: bigint;
}
export function decodeMarket(raw: Uint8Array): MarketState {
  const d = asBuf(raw);
  if (d.length !== MARKET_SIZE || d[0] !== 1) throw new Error("não é um mercado de perps");
  return {
    maxLeverage: d[1], paused: d[2] === 1, vault: key(d, 8), symbol: d.subarray(40, 48).toString("ascii").replace(/\0+$/, ""),
    price: d.readBigUInt64LE(48), priceTime: d.readBigUInt64LE(56), longOI: d.readBigUInt64LE(64), shortOI: d.readBigUInt64LE(72),
    maxOI: d.readBigUInt64LE(80), opened: d.readBigUInt64LE(88),
  };
}

export interface PositionState {
  status: number; side: number; leverage: number; owner: PublicKey; market: PublicKey;
  collateral: bigint; size: bigint; entry: bigint; openTime: bigint; exit: bigint; payout: bigint;
}
export function decodePosition(raw: Uint8Array): PositionState {
  const d = asBuf(raw);
  if (d.length !== POSITION_SIZE || d[0] === 0) throw new Error("não é uma posição");
  return {
    status: d[0], side: d[1], leverage: d[2], owner: key(d, 8), market: key(d, 40),
    collateral: d.readBigUInt64LE(72), size: d.readBigUInt64LE(80), entry: d.readBigUInt64LE(88),
    openTime: d.readBigUInt64LE(96), exit: d.readBigUInt64LE(104), payout: d.readBigUInt64LE(112),
  };
}

/* ---------- Mesma aritmética do programa (para prévias no app) ---------- */

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

export function pnl(side: number, size: bigint, entry: bigint, price: bigint) {
  if (side === LONG) {
    if (price > entry) { const d = price - entry; return d >= entry ? { gain: size, loss: 0n } : { gain: (size * d) / entry, loss: 0n }; }
    return { gain: 0n, loss: ceilDiv(size * (entry - price), entry) };
  }
  if (price < entry) return { gain: (size * (entry - price)) / entry, loss: 0n };
  const d = price - entry;
  return d >= entry ? { gain: 0n, loss: size } : { gain: 0n, loss: ceilDiv(size * d, entry) };
}

export function exitFees(v: VaultState, size: bigint, openTime: bigint, now: bigint) {
  const dt = now > openTime ? now - openTime : 0n;
  return (size * BigInt(v.borrowBpd) * dt) / 864000000n + (size * BigInt(v.closeBps)) / 10000n;
}

/** Valor de saída de uma posição agora: quanto o dono recebe se fechar (e se ela já é liquidável). */
export function quoteExit(v: VaultState, p: PositionState, price: bigint, now: bigint) {
  const raw = pnl(p.side, p.size, p.entry, price);
  const gain = raw.gain < p.size ? raw.gain : p.size;
  const fees = exitFees(v, p.size, p.openTime, now);
  let payout: bigint;
  if (gain > 0n) { const eq = p.collateral + gain; payout = eq - (fees < eq ? fees : eq); }
  else { const lc = raw.loss < p.collateral ? raw.loss : p.collateral; const rem = p.collateral - lc; payout = rem - (fees < rem ? fees : rem); }
  const maint = (p.size * BigInt(v.liqBps)) / 10000n;
  const liquidatable = p.collateral + gain < raw.loss + fees + maint;
  return { gain, loss: raw.loss, fees, payout, pnl: Number(payout) - Number(p.collateral), liquidatable };
}

/** Prévia de abertura: tamanho, taxa, colateral, preço de liquidação aproximado e lucro máximo. */
export function quoteOpen(v: VaultState, side: number, lev: number, amount: bigint, price: bigint) {
  const size = amount * BigInt(lev);
  const fee = (size * BigInt(v.openBps)) / 10000n;
  const coll = amount - fee;
  const closeFee = (size * BigInt(v.closeBps)) / 10000n;
  const maint = (size * BigInt(v.liqBps)) / 10000n;
  const room = coll - closeFee - maint; // quanto de prejuízo cabe antes de liquidar
  const move = Number(room) / Number(size); // fração do preço
  const liqPrice = side === LONG ? Number(price) * (1 - move) : Number(price) * (1 + move);
  return { size, fee, coll, liqPrice: liqPrice / 1e6, liqMovePct: move * 100, maxProfit: size };
}

/** Preço estimado de liquidação de uma posição aberta (considera as taxas acumuladas até `now`). */
export function liqPriceOf(v: VaultState, p: PositionState, now: bigint) {
  const fees = exitFees(v, p.size, p.openTime, now);
  const maint = (p.size * BigInt(v.liqBps)) / 10000n;
  const room = Number(p.collateral) - Number(fees) - Number(maint);
  const move = Math.max(0, room) / Number(p.size);
  return (p.side === LONG ? Number(p.entry) * (1 - move) : Number(p.entry) * (1 + move)) / 1e6;
}

/* ---------- Instruções ---------- */

export interface PerpsKeys { programId: PublicKey; vault: PublicKey; pdaAuth: PublicKey; mint: PublicKey; vaultToken: PublicKey; tokenProgram: PublicKey }

export async function buildInitVault(p: {
  programId: PublicKey; admin: PublicKey; mint: PublicKey; tokenProgram: PublicKey; oracle: PublicKey; rent: Rent;
  openBps?: number; closeBps?: number; liqBps?: number; liqRewardBps?: number; maxMoveBps?: number; borrowBpd?: number;
  maxPriceAge?: number; minCollateral?: bigint; emergencyAge?: number;
}) {
  const vault = await Keypair.generate(), vaultToken = await Keypair.generate();
  const [pdaAuth, bump] = perpPda(p.programId, vault.publicKey);
  const { createInitializeAccount3Instruction } = await import("./token");
  const data = Buffer.concat([
    u8(0), u8(bump), u16(p.openBps ?? 10), u16(p.closeBps ?? 10), u16(p.liqBps ?? 250), u16(p.liqRewardBps ?? 10),
    u16(p.maxMoveBps ?? 2000), u16(p.borrowBpd ?? 2), u64(p.maxPriceAge ?? 30), u64(p.minCollateral ?? 1_000_000n), u64(p.emergencyAge ?? 259200),
  ]);
  return {
    signers: [vault, vaultToken],
    keys: { programId: p.programId, vault: vault.publicKey, pdaAuth, mint: p.mint, vaultToken: vaultToken.publicKey, tokenProgram: p.tokenProgram } as PerpsKeys,
    instructions: [
      SystemProgram.createAccount({ fromPubkey: p.admin, newAccountPubkey: vault.publicKey, lamports: await p.rent(VAULT_SIZE), space: VAULT_SIZE, programId: p.programId }),
      SystemProgram.createAccount({ fromPubkey: p.admin, newAccountPubkey: vaultToken.publicKey, lamports: await p.rent(165), space: 165, programId: p.tokenProgram }),
      createInitializeAccount3Instruction(vaultToken.publicKey, p.mint, pdaAuth, p.tokenProgram),
      new TransactionInstruction({
        programId: p.programId,
        keys: [w(p.admin, true), w(vault.publicKey, true), r(pdaAuth), r(p.mint), w(vaultToken.publicKey), r(p.oracle), r(p.tokenProgram)],
        data,
      }),
    ],
  };
}

export async function buildInitMarket(k: PerpsKeys, admin: PublicKey, symbol: string, maxLev: number, maxOI: bigint, price: bigint, rent: Rent) {
  const market = await Keypair.generate();
  return {
    market,
    instructions: [
      SystemProgram.createAccount({ fromPubkey: admin, newAccountPubkey: market.publicKey, lamports: await rent(MARKET_SIZE), space: MARKET_SIZE, programId: k.programId }),
      new TransactionInstruction({
        programId: k.programId, keys: [r(admin, true), r(k.vault), w(market.publicKey, true)],
        data: Buffer.concat([u8(1), u8(maxLev), symbolBytes(symbol), u64(maxOI), u64(price)]),
      }),
    ],
  };
}

export const fundIx = (k: PerpsKeys, admin: PublicKey, src: PublicKey, amount: bigint) =>
  new TransactionInstruction({ programId: k.programId, keys: [r(admin, true), w(k.vault), r(k.mint), w(src), w(k.vaultToken), r(k.tokenProgram)], data: Buffer.concat([u8(2), u64(amount)]) });

export const defundIx = (k: PerpsKeys, admin: PublicKey, dst: PublicKey, amount: bigint) =>
  new TransactionInstruction({ programId: k.programId, keys: [r(admin, true), w(k.vault), r(k.pdaAuth), r(k.mint), w(k.vaultToken), w(dst), r(k.tokenProgram)], data: Buffer.concat([u8(3), u64(amount)]) });

export const setPriceIx = (k: PerpsKeys, oracle: PublicKey, market: PublicKey, price: bigint) =>
  new TransactionInstruction({ programId: k.programId, keys: [r(oracle, true), r(k.vault), w(market)], data: Buffer.concat([u8(4), u64(price)]) });

export async function buildOpen(k: PerpsKeys, owner: PublicKey, market: PublicKey, src: PublicKey, side: number, lev: number, amount: bigint, limitPrice: bigint, rent: Rent) {
  const position = await Keypair.generate();
  return {
    position,
    instructions: [
      SystemProgram.createAccount({ fromPubkey: owner, newAccountPubkey: position.publicKey, lamports: await rent(POSITION_SIZE), space: POSITION_SIZE, programId: k.programId }),
      new TransactionInstruction({
        programId: k.programId,
        keys: [r(owner, true), w(k.vault), w(market), w(position.publicKey, true), r(k.mint), w(src), w(k.vaultToken), r(k.tokenProgram)],
        data: Buffer.concat([u8(5), u8(side), u8(lev), u64(amount), u64(limitPrice)]),
      }),
    ],
  };
}

const exitKeys = (k: PerpsKeys, actor: PublicKey, market: PublicKey, position: PublicKey, dst: PublicKey) =>
  [r(actor, true), w(k.vault), w(market), w(position), r(k.pdaAuth), r(k.mint), w(k.vaultToken), w(dst), r(k.tokenProgram)];

export const closeIx = (k: PerpsKeys, owner: PublicKey, market: PublicKey, position: PublicKey, dst: PublicKey, limitPrice = 0n) =>
  new TransactionInstruction({ programId: k.programId, keys: exitKeys(k, owner, market, position, dst), data: Buffer.concat([u8(6), u64(limitPrice)]) });

export const liquidateIx = (k: PerpsKeys, liquidator: PublicKey, market: PublicKey, position: PublicKey, dst: PublicKey) =>
  new TransactionInstruction({ programId: k.programId, keys: exitKeys(k, liquidator, market, position, dst), data: u8(7) });

export const emergencyIx = (k: PerpsKeys, owner: PublicKey, market: PublicKey, position: PublicKey, dst: PublicKey) =>
  new TransactionInstruction({ programId: k.programId, keys: exitKeys(k, owner, market, position, dst), data: u8(8) });

/** Troca a chave do oráculo (só o admin), por exemplo se a antiga vazar. */
export const setOracleIx = (k: PerpsKeys, admin: PublicKey, newOracle: PublicKey) =>
  new TransactionInstruction({ programId: k.programId, keys: [r(admin, true), w(k.vault), r(newOracle)], data: u8(10) });

export const setMarketIx = (k: PerpsKeys, admin: PublicKey, market: PublicKey, maxLev: number, paused: boolean, maxOI: bigint) =>
  new TransactionInstruction({ programId: k.programId, keys: [r(admin, true), r(k.vault), w(market)], data: Buffer.concat([u8(9), u8(maxLev), u8(paused ? 1 : 0), u64(maxOI)]) });
