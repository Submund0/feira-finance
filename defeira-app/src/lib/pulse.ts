/**
 * Cliente do programa nora_pulse (NoraDefi/Pulse.lean): "Sobe ou desce?" com preço da Pyth.
 * Layouts e instruções espelham o .lean; sem rede (quem chama envia).
 */
import { PublicKey, SystemProgram, TransactionInstruction, Keypair } from "@solana/web3.js";
import { findPda, asBuf } from "./pda";

export const MARKET_SIZE = 216;
export const ROUND_SIZE = 128;
export const TICKET_SIZE = 80;
export const UP = 1, DOWN = 2, VOID = 3;
export const STATUS = ["Aberta", "Travada", "Liquidada", "Cancelada"] as const;

/** Feed SOL/USD da Pyth e a conta patrocinada (shard 0) do Pyth Core: mesma na devnet e mainnet. */
export const PYTH_SOL_USD_FEED = "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
export const PYTH_SOL_USD_ACCOUNT = new PublicKey("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");
export const PYTH_RECEIVER = new PublicKey("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");

const u8 = (v: number) => Buffer.from([v]);
const u16 = (v: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(v); return b; };
const u64 = (v: bigint | number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const w = (pubkey: PublicKey, isSigner = false) => ({ pubkey, isSigner, isWritable: true });
const r = (pubkey: PublicKey, isSigner = false) => ({ pubkey, isSigner, isWritable: false });
const key = (d: Buffer, o: number) => new PublicKey(d.subarray(o, o + 32));

export function pulsePda(programId: PublicKey, market: PublicKey): [PublicKey, number] {
  return findPda([Buffer.from("puls"), market.toBytes()], programId);
}

export interface MarketState {
  bump: number; decimals: number; feeBps: number;
  admin: PublicKey; vault: PublicKey; treasury: PublicKey; pdaAuth: PublicKey; feedId: string;
  duration: bigint; maxDelay: bigint; minBet: bigint; nextOpen: bigint; roundCount: bigint; paused: boolean;
}
export function decodeMarket(raw: Uint8Array): MarketState {
  const d = asBuf(raw);
  if (d.length !== MARKET_SIZE || d[0] !== 1) throw new Error("não é um mercado Pulse");
  return {
    bump: d[1], decimals: d[2], feeBps: d.readUInt16LE(4),
    admin: key(d, 8), vault: key(d, 40), treasury: key(d, 72), pdaAuth: key(d, 104),
    feedId: d.subarray(136, 168).toString("hex"),
    duration: d.readBigUInt64LE(168), maxDelay: d.readBigUInt64LE(176), minBet: d.readBigUInt64LE(184),
    nextOpen: d.readBigUInt64LE(192), roundCount: d.readBigUInt64LE(200), paused: d[208] === 1,
  };
}

export interface RoundState {
  status: number; result: number; market: PublicKey; id: bigint;
  openTime: bigint; lockTime: bigint; closeTime: bigint;
  lockPrice: bigint; closePrice: bigint; expo: number;
  up: bigint; down: bigint; fee: bigint; pool: bigint;
}
export function decodeRound(raw: Uint8Array): RoundState {
  const d = asBuf(raw);
  if (d.length !== ROUND_SIZE || d[0] !== 1) throw new Error("não é uma rodada Pulse");
  return {
    status: d[1], result: d[2], market: key(d, 8), id: d.readBigUInt64LE(40),
    openTime: d.readBigUInt64LE(48), lockTime: d.readBigUInt64LE(56), closeTime: d.readBigUInt64LE(64),
    lockPrice: d.readBigInt64LE(72), closePrice: d.readBigInt64LE(80), expo: d.readInt32LE(88),
    up: d.readBigUInt64LE(96), down: d.readBigUInt64LE(104), fee: d.readBigUInt64LE(112), pool: d.readBigUInt64LE(120),
  };
}

export interface TicketState { side: number; claimed: boolean; owner: PublicKey; round: PublicKey; amount: bigint }
export function decodeTicket(raw: Uint8Array): TicketState {
  const d = asBuf(raw);
  if (d.length !== TICKET_SIZE || d[0] !== 1) throw new Error("não é um bilhete Pulse");
  return { side: d[1], claimed: d[2] === 1, owner: key(d, 8), round: key(d, 40), amount: d.readBigUInt64LE(72) };
}

/** Prêmio previsto de um bilhete (mesma aritmética do programa). */
export function quoteClaim(round: RoundState, t: TicketState): bigint {
  if (t.claimed) return 0n;
  if (round.status === 3) return t.amount;
  if (round.status !== 2 || t.side !== round.result) return 0n;
  const w = t.side === UP ? round.up : round.down;
  return (t.amount * round.pool) / w;
}

/** Multiplicador estimado se a rodada terminasse agora com o lado `side` vencendo. */
export function payoutMultiplier(round: RoundState, side: number, feeBps: number, extra = 0n): number {
  const up = round.up + (side === UP ? extra : 0n), down = round.down + (side === DOWN ? extra : 0n);
  const wins = side === UP ? up : down, losers = side === UP ? down : up;
  if (wins === 0n) return 0;
  if (losers === 0n) return 1;
  const fee = (losers * BigInt(feeBps)) / 10000n;
  return Number(wins + losers - fee) / Number(wins);
}

/** Preço da Pyth (PriceUpdateV2) para exibição. */
export function readPythPrice(info: { data: Uint8Array }) {
  const d = asBuf(info.data);
  return { price: d.readBigInt64LE(73), expo: d.readInt32LE(89), publishTime: d.readBigInt64LE(93) };
}
export const priceToNumber = (p: bigint, expo: number) => Number(p) * 10 ** expo;

export interface PulseKeys { programId: PublicKey; market: PublicKey; pdaAuth: PublicKey; mint: PublicKey; vault: PublicKey; treasury: PublicKey; tokenProgram: PublicKey; price: PublicKey }

export async function buildCreateMarket(p: {
  programId: PublicKey; admin: PublicKey; mint: PublicKey; tokenProgram: PublicKey; treasury: PublicKey;
  feedIdHex: string; priceAccount: PublicKey; feeBps: number; durationSecs: number; maxDelaySecs: number; minBet: bigint;
  rent: (n: number) => Promise<number> | number;
}) {
  const market = await Keypair.generate(), vault = await Keypair.generate();
  const [pdaAuth, bump] = pulsePda(p.programId, market.publicKey);
  const { createInitializeAccount3Instruction } = await import("./token");
  const feed = Buffer.from(p.feedIdHex.replace(/^0x/, ""), "hex");
  if (feed.length !== 32) throw new Error("feedId precisa ter 32 bytes");
  const ixs = [
    SystemProgram.createAccount({ fromPubkey: p.admin, newAccountPubkey: market.publicKey, lamports: await p.rent(MARKET_SIZE), space: MARKET_SIZE, programId: p.programId }),
    SystemProgram.createAccount({ fromPubkey: p.admin, newAccountPubkey: vault.publicKey, lamports: await p.rent(165), space: 165, programId: p.tokenProgram }),
    createInitializeAccount3Instruction(vault.publicKey, p.mint, pdaAuth, p.tokenProgram),
    new TransactionInstruction({
      programId: p.programId,
      keys: [w(p.admin, true), w(market.publicKey, true), r(pdaAuth), r(p.mint), w(vault.publicKey), r(p.treasury), r(p.tokenProgram)],
      data: Buffer.concat([u8(0), u8(bump), u16(p.feeBps), u64(p.durationSecs), u64(p.maxDelaySecs), u64(p.minBet), feed]),
    }),
  ];
  const keys: PulseKeys = { programId: p.programId, market: market.publicKey, pdaAuth, mint: p.mint, vault: vault.publicKey, treasury: p.treasury, tokenProgram: p.tokenProgram, price: p.priceAccount };
  return { instructions: ixs, signers: [market, vault], keys };
}

export async function buildStartRound(k: PulseKeys, payer: PublicKey, rent: (n: number) => Promise<number> | number) {
  const round = await Keypair.generate();
  return {
    round,
    instructions: [
      SystemProgram.createAccount({ fromPubkey: payer, newAccountPubkey: round.publicKey, lamports: await rent(ROUND_SIZE), space: ROUND_SIZE, programId: k.programId }),
      new TransactionInstruction({ programId: k.programId, keys: [r(payer, true), w(k.market), w(round.publicKey, true)], data: u8(1) }),
    ],
  };
}

export async function buildBet(k: PulseKeys, owner: PublicKey, round: PublicKey, ownerSrc: PublicKey, side: number, amount: bigint, rent: (n: number) => Promise<number> | number) {
  const ticket = await Keypair.generate();
  return {
    ticket,
    instructions: [
      SystemProgram.createAccount({ fromPubkey: owner, newAccountPubkey: ticket.publicKey, lamports: await rent(TICKET_SIZE), space: TICKET_SIZE, programId: k.programId }),
      new TransactionInstruction({
        programId: k.programId,
        keys: [r(owner, true), r(k.market), w(round), w(ticket.publicKey, true), r(k.mint), w(ownerSrc), w(k.vault), r(k.tokenProgram)],
        data: Buffer.concat([u8(2), u8(side), u64(amount)]),
      }),
    ],
  };
}

export const lockIx = (k: PulseKeys, round: PublicKey, price = k.price) =>
  new TransactionInstruction({ programId: k.programId, keys: [r(k.market), w(round), r(price)], data: u8(3) });

export const settleIx = (k: PulseKeys, round: PublicKey, price = k.price) =>
  new TransactionInstruction({
    programId: k.programId,
    keys: [r(k.market), w(round), r(price), r(k.pdaAuth), r(k.mint), w(k.vault), w(k.treasury), r(k.tokenProgram)],
    data: u8(4),
  });

export const cancelIx = (k: PulseKeys, round: PublicKey) =>
  new TransactionInstruction({ programId: k.programId, keys: [r(k.market), w(round)], data: u8(5) });

export const claimIx = (k: PulseKeys, owner: PublicKey, round: PublicKey, ticket: PublicKey, ownerDst: PublicKey) =>
  new TransactionInstruction({
    programId: k.programId,
    keys: [r(owner, true), r(k.market), r(round), w(ticket), r(k.pdaAuth), r(k.mint), w(k.vault), w(ownerDst), r(k.tokenProgram)],
    data: u8(6),
  });

export const pauseIx = (k: PulseKeys, admin: PublicKey, paused: boolean) =>
  new TransactionInstruction({ programId: k.programId, keys: [r(admin, true), w(k.market)], data: Buffer.from([7, paused ? 1 : 0]) });
