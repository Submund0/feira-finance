/**
 * Cliente do programa nora_spot (NoraDefi/Spot.lean): balcão de swap USDC ⇄ ativo tokenizado
 * (ações e moedas de teste) pelo preço do oráculo, lido da conta de mercado do long/short.
 */
import { Keypair, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { findPda, asBuf } from "./pda";

export const DESK_SIZE = 296;
const u8 = (v: number) => Buffer.from([v]);
const u16 = (v: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(v); return b; };
const u64 = (v: bigint | number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const w = (pubkey: PublicKey, isSigner = false) => ({ pubkey, isSigner, isWritable: true });
const r = (pubkey: PublicKey, isSigner = false) => ({ pubkey, isSigner, isWritable: false });
const key = (d: Buffer, o: number) => new PublicKey(d.subarray(o, o + 32));
type Rent = (n: number) => Promise<number> | number;

export function spotPda(programId: PublicKey, desk: PublicKey): [PublicKey, number] {
  return findPda([Buffer.from("spot"), desk.toBytes()], programId);
}

export interface DeskKeys {
  programId: PublicKey; desk: PublicKey; pdaAuth: PublicKey; usdcMint: PublicKey; assetMint: PublicKey;
  usdcVault: PublicKey; assetVault: PublicKey; market: PublicKey; tokenProgram: PublicKey;
}

export interface DeskState {
  bump: number; assetDecimals: number; paused: boolean; feeBps: number; admin: PublicKey;
  usdcMint: PublicKey; assetMint: PublicKey; usdcVault: PublicKey; assetVault: PublicKey; pdaAuth: PublicKey;
  market: PublicKey; maxPriceAge: bigint; scale: bigint; volume: bigint; trades: bigint;
}
export function decodeDesk(raw: Uint8Array): DeskState {
  const d = asBuf(raw);
  if (d.length !== DESK_SIZE || d[0] !== 1) throw new Error("não é um balcão de swap");
  return {
    bump: d[1], assetDecimals: d[2], paused: d[3] === 1, feeBps: d.readUInt16LE(4), admin: key(d, 8),
    usdcMint: key(d, 40), assetMint: key(d, 72), usdcVault: key(d, 104), assetVault: key(d, 136), pdaAuth: key(d, 168),
    market: key(d, 200), maxPriceAge: d.readBigUInt64LE(264), scale: d.readBigUInt64LE(272), volume: d.readBigUInt64LE(280), trades: d.readBigUInt64LE(288),
  };
}

/* ---------- Mesma aritmética do programa ---------- */
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** Compra: quanto do ativo sai por `usdcIn` (micro-USDC) ao preço `price` (micro-USD por 1 ativo). */
export function quoteBuy(feeBps: number, scale: bigint, price: bigint, usdcIn: bigint) {
  const fee = ceilDiv(usdcIn * BigInt(feeBps), 10000n);
  const out = ((usdcIn - fee) * scale) / price;
  return { fee, out };
}
/** Venda: quanto de USDC sai por `assetIn` (unidades do ativo). */
export function quoteSell(feeBps: number, scale: bigint, price: bigint, assetIn: bigint) {
  const gross = (assetIn * price) / scale;
  const fee = ceilDiv(gross * BigInt(feeBps), 10000n);
  return { fee, out: gross - fee, gross };
}
export const withSlip = (x: bigint, bps: number) => (x * BigInt(10000 - bps)) / 10000n;

/* ---------- Instruções ---------- */

export async function buildInitDesk(p: {
  programId: PublicKey; admin: PublicKey; usdcMint: PublicKey; assetMint: PublicKey; market: PublicKey; tokenProgram: PublicKey;
  rent: Rent; feeBps?: number; maxPriceAge?: number;
}) {
  const desk = await Keypair.generate(), usdcVault = await Keypair.generate(), assetVault = await Keypair.generate();
  const [pdaAuth, bump] = spotPda(p.programId, desk.publicKey);
  const { createInitializeAccount3Instruction } = await import("./token");
  const tokRent = await p.rent(165);
  const tokAcc = (kp: Keypair, mint: PublicKey) => [
    SystemProgram.createAccount({ fromPubkey: p.admin, newAccountPubkey: kp.publicKey, lamports: tokRent, space: 165, programId: p.tokenProgram }),
    createInitializeAccount3Instruction(kp.publicKey, mint, pdaAuth, p.tokenProgram),
  ];
  const ixs = [
    SystemProgram.createAccount({ fromPubkey: p.admin, newAccountPubkey: desk.publicKey, lamports: await p.rent(DESK_SIZE), space: DESK_SIZE, programId: p.programId }),
    ...tokAcc(usdcVault, p.usdcMint), ...tokAcc(assetVault, p.assetMint),
    new TransactionInstruction({
      programId: p.programId,
      keys: [w(p.admin, true), w(desk.publicKey, true), r(pdaAuth), r(p.usdcMint), r(p.assetMint), w(usdcVault.publicKey), w(assetVault.publicKey), r(p.market), r(p.tokenProgram)],
      data: Buffer.concat([u8(0), u8(bump), u16(p.feeBps ?? 30), u64(p.maxPriceAge ?? 30)]),
    }),
  ];
  return {
    signers: [desk, usdcVault, assetVault],
    keys: { programId: p.programId, desk: desk.publicKey, pdaAuth, usdcMint: p.usdcMint, assetMint: p.assetMint, usdcVault: usdcVault.publicKey, assetVault: assetVault.publicKey, market: p.market, tokenProgram: p.tokenProgram } as DeskKeys,
    instructions: ixs,
  };
}

export const BUY = 1, SELL = 2;
export const tradeIx = (k: DeskKeys, user: PublicKey, userUsdc: PublicKey, userAsset: PublicKey, op: number, amountIn: bigint, minOut: bigint) =>
  new TransactionInstruction({
    programId: k.programId,
    keys: [r(user, true), w(k.desk), r(k.pdaAuth), r(k.market), r(k.usdcMint), r(k.assetMint), w(userUsdc), w(userAsset), w(k.usdcVault), w(k.assetVault), r(k.tokenProgram)],
    data: Buffer.concat([u8(op), u64(amountIn), u64(minOut)]),
  });

export const withdrawIx = (k: DeskKeys, admin: PublicKey, which: 0 | 1, dst: PublicKey, amount: bigint) =>
  new TransactionInstruction({
    programId: k.programId,
    keys: [r(admin, true), r(k.desk), r(k.pdaAuth), r(which === 0 ? k.usdcMint : k.assetMint), w(which === 0 ? k.usdcVault : k.assetVault), w(dst), r(k.tokenProgram)],
    data: Buffer.concat([u8(3), u8(which), u64(amount)]),
  });

export const setDeskIx = (k: DeskKeys, admin: PublicKey, feeBps: number, paused: boolean, maxAge: number) =>
  new TransactionInstruction({ programId: k.programId, keys: [r(admin, true), w(k.desk)], data: Buffer.concat([u8(4), u16(feeBps), u8(paused ? 1 : 0), u64(maxAge)]) });
