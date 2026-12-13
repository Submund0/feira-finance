/**
 * Cliente TypeScript dos programas nora-defi (pool USDC/BRS + stake).
 *
 * Funciona com @solana/web3.js v3 (instruções de token em ./token). Ele não depende de Connection:
 * os builders devolvem instruções e signers, e quem chama envia pela rede (devnet/mainnet)
 * ou por LiteSVM (testes). Cópia de nora-defi/client/src/nora.ts. O layout de contas e dados espelha NoraDefi/Pool.lean e
 * NoraDefi/Stake.lean.
 */
import { PublicKey, SystemProgram, TransactionInstruction, Keypair } from "@solana/web3.js";
import type { AccountInfo } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  MINT_SIZE,
  createInitializeMint2Instruction,
  createInitializeAccount3Instruction,
  tokenAccountLenForMint,
} from "./token";
import { findPda, asBuf } from "./pda";

// ───────────────────────────── constantes ─────────────────────────────

export const POOL_SIZE = 160;
export const STAKE_POOL_SIZE = 208;
export const POSITION_SIZE = 96;
export const MIN_LIQ = 1000n;
export const SCALE = 1_000_000_000n;

/** Função de aluguel (rent): `connection.getMinimumBalanceForRentExemption` ou a do LiteSVM. */
export type RentFn = (space: number) => Promise<number> | number;

// ───────────────────────────── utilidades ─────────────────────────────

const u8 = (v: number) => Buffer.from([v]);
const u16 = (v: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(v); return b; };
const u64 = (v: bigint | number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const rdU64 = (d: Buffer, off: number) => d.readBigUInt64LE(off);
const rdKey = (d: Buffer, off: number) => new PublicKey(d.subarray(off, off + 32));

const w = (pubkey: PublicKey, isSigner = false) => ({ pubkey, isSigner, isWritable: true });
const r = (pubkey: PublicKey, isSigner = false) => ({ pubkey, isSigner, isWritable: false });

/** Dono (programa de token) de um mint, a partir do AccountInfo dele. */
export function tokenProgramOf(mintInfo: AccountInfo<Uint8Array>): PublicKey {
  if (mintInfo.owner.equals(TOKEN_PROGRAM_ID)) return TOKEN_PROGRAM_ID;
  if (mintInfo.owner.equals(TOKEN_2022_PROGRAM_ID)) return TOKEN_2022_PROGRAM_ID;
  throw new Error(`conta ${mintInfo.owner.toBase58()} não é um mint SPL`);
}

/** Tamanho correto de uma token account para este mint (Token-2022 com extensões precisa de mais espaço). */
export function tokenAccountSpace(mint: PublicKey, mintInfo: AccountInfo<Uint8Array>): number {
  const prog = tokenProgramOf(mintInfo);
  void mint; void prog;
  return tokenAccountLenForMint(mintInfo);
}

// ═══════════════════════════════ POOL ═══════════════════════════════

export function poolPda(programId: PublicKey, pool: PublicKey): [PublicKey, number] {
  return findPda([Buffer.from("pool"), pool.toBytes()], programId);
}

export interface PoolState {
  initialized: boolean;
  bump: number;
  decimalsA: number;
  decimalsB: number;
  feeBps: number;
  vaultA: PublicKey;
  vaultB: PublicKey;
  lpMint: PublicKey;
  reserveA: bigint;
  reserveB: bigint;
  lpSupply: bigint;
  pdaAuth: PublicKey;
}

export function decodePool(raw: Uint8Array): PoolState {
  const data = asBuf(raw);
  if (data.length !== POOL_SIZE) throw new Error("conta não é uma pool nora");
  return {
    initialized: data[0] === 1,
    bump: data[1],
    decimalsA: data[2],
    decimalsB: data[3],
    feeBps: data.readUInt16LE(4),
    vaultA: rdKey(data, 8),
    vaultB: rdKey(data, 40),
    lpMint: rdKey(data, 72),
    reserveA: rdU64(data, 104),
    reserveB: rdU64(data, 112),
    lpSupply: rdU64(data, 120),
    pdaAuth: rdKey(data, 128),
  };
}

/** Endereços de uma pool já criada (o suficiente para montar qualquer instrução). */
export interface PoolKeys {
  programId: PublicKey;
  pool: PublicKey;
  pdaAuth: PublicKey;
  mintA: PublicKey;
  mintB: PublicKey;
  vaultA: PublicKey;
  vaultB: PublicKey;
  lpMint: PublicKey;
  tokenProgramA: PublicKey;
  tokenProgramB: PublicKey;
}

/**
 * Monta TODAS as instruções para criar uma pool nova: conta da pool, 2 vaults do PDA,
 * mint de LP (autoridade = PDA, sem freeze) e o InitPool.
 * Cabe em uma transação. Signers: payer + `signers` devolvidos.
 */
export async function buildCreatePool(params: {
  programId: PublicKey;
  payer: PublicKey;
  mintA: PublicKey; mintAInfo: AccountInfo<Uint8Array>;
  mintB: PublicKey; mintBInfo: AccountInfo<Uint8Array>;
  feeBps: number;
  lpDecimals?: number;
  rent: RentFn;
}): Promise<{ instructions: TransactionInstruction[]; signers: Keypair[]; keys: PoolKeys }> {
  const { programId, payer, mintA, mintB, feeBps, rent } = params;
  const poolKp = await Keypair.generate();
  const vaultAKp = await Keypair.generate();
  const vaultBKp = await Keypair.generate();
  const lpKp = await Keypair.generate();
  const [pdaAuth, bump] = poolPda(programId, poolKp.publicKey);
  const tokA = tokenProgramOf(params.mintAInfo);
  const tokB = tokenProgramOf(params.mintBInfo);
  const spaceA = tokenAccountSpace(mintA, params.mintAInfo);
  const spaceB = tokenAccountSpace(mintB, params.mintBInfo);

  const ixs: TransactionInstruction[] = [
    SystemProgram.createAccount({
      fromPubkey: payer, newAccountPubkey: poolKp.publicKey,
      lamports: await rent(POOL_SIZE), space: POOL_SIZE, programId,
    }),
    SystemProgram.createAccount({
      fromPubkey: payer, newAccountPubkey: vaultAKp.publicKey,
      lamports: await rent(spaceA), space: spaceA, programId: tokA,
    }),
    createInitializeAccount3Instruction(vaultAKp.publicKey, mintA, pdaAuth, tokA),
    SystemProgram.createAccount({
      fromPubkey: payer, newAccountPubkey: vaultBKp.publicKey,
      lamports: await rent(spaceB), space: spaceB, programId: tokB,
    }),
    createInitializeAccount3Instruction(vaultBKp.publicKey, mintB, pdaAuth, tokB),
    SystemProgram.createAccount({
      fromPubkey: payer, newAccountPubkey: lpKp.publicKey,
      lamports: await rent(MINT_SIZE), space: MINT_SIZE, programId: TOKEN_PROGRAM_ID,
    }),
    createInitializeMint2Instruction(lpKp.publicKey, params.lpDecimals ?? 6, pdaAuth, null, TOKEN_PROGRAM_ID),
  ];
  const keys: PoolKeys = {
    programId, pool: poolKp.publicKey, pdaAuth, mintA, mintB,
    vaultA: vaultAKp.publicKey, vaultB: vaultBKp.publicKey, lpMint: lpKp.publicKey,
    tokenProgramA: tokA, tokenProgramB: tokB,
  };
  ixs.push(initPoolIx(keys, payer, bump, feeBps));
  return { instructions: ixs, signers: [poolKp, vaultAKp, vaultBKp, lpKp], keys };
}

export function initPoolIx(k: PoolKeys, payer: PublicKey, bump: number, feeBps: number): TransactionInstruction {
  if (feeBps < 0 || feeBps > 1000) throw new Error("feeBps deve estar entre 0 e 1000");
  return new TransactionInstruction({
    programId: k.programId,
    keys: [
      w(payer, true), w(k.pool, true), r(k.pdaAuth), r(k.mintA), r(k.mintB),
      w(k.vaultA), w(k.vaultB), r(k.lpMint), r(k.tokenProgramA), r(k.tokenProgramB),
    ],
    data: Buffer.concat([u8(0), u8(bump), u16(feeBps)]),
  });
}

function liqKeys(k: PoolKeys, user: PublicKey, userA: PublicKey, userB: PublicKey, userLp: PublicKey) {
  return [
    r(user, true), w(k.pool), r(k.pdaAuth), r(k.mintA), r(k.mintB),
    w(k.vaultA), w(k.vaultB), w(userA), w(userB), w(k.lpMint), w(userLp),
    r(k.tokenProgramA), r(k.tokenProgramB), r(TOKEN_PROGRAM_ID),
  ];
}

export function addLiquidityIx(k: PoolKeys, a: {
  user: PublicKey; userA: PublicKey; userB: PublicKey; userLp: PublicKey;
  maxA: bigint; maxB: bigint; minLp: bigint;
}): TransactionInstruction {
  return new TransactionInstruction({
    programId: k.programId,
    keys: liqKeys(k, a.user, a.userA, a.userB, a.userLp),
    data: Buffer.concat([u8(1), u64(a.maxA), u64(a.maxB), u64(a.minLp)]),
  });
}

export function removeLiquidityIx(k: PoolKeys, a: {
  user: PublicKey; userA: PublicKey; userB: PublicKey; userLp: PublicKey;
  lpBurn: bigint; minA: bigint; minB: bigint;
}): TransactionInstruction {
  return new TransactionInstruction({
    programId: k.programId,
    keys: liqKeys(k, a.user, a.userA, a.userB, a.userLp),
    data: Buffer.concat([u8(3), u64(a.lpBurn), u64(a.minA), u64(a.minB)]),
  });
}

/** `aToB = true`: vende token A (ex.: USDC) e recebe B (ex.: BRS). */
export function swapIx(k: PoolKeys, a: {
  user: PublicKey; userA: PublicKey; userB: PublicKey;
  aToB: boolean; amountIn: bigint; minOut: bigint;
}): TransactionInstruction {
  const [mi, mo, vi, vo, ui, uo, ti, to] = a.aToB
    ? [k.mintA, k.mintB, k.vaultA, k.vaultB, a.userA, a.userB, k.tokenProgramA, k.tokenProgramB]
    : [k.mintB, k.mintA, k.vaultB, k.vaultA, a.userB, a.userA, k.tokenProgramB, k.tokenProgramA];
  return new TransactionInstruction({
    programId: k.programId,
    keys: [r(a.user, true), w(k.pool), r(k.pdaAuth), r(mi), r(mo), w(vi), w(vo), w(ui), w(uo), r(ti), r(to)],
    data: Buffer.concat([u8(2), u8(a.aToB ? 0 : 1), u64(a.amountIn), u64(a.minOut)]),
  });
}

// ── cotações (mesma aritmética inteira do programa on-chain) ──

/** Saída exata de um swap (sem taxa de transferência do token). */
export function quoteSwap(s: PoolState, aToB: boolean, amountIn: bigint): bigint {
  const [rin, rout] = aToB ? [s.reserveA, s.reserveB] : [s.reserveB, s.reserveA];
  if (rin === 0n || rout === 0n) return 0n;
  const afterFee = (amountIn * BigInt(10000 - s.feeBps)) / 10000n;
  return (afterFee * rout) / (rin + afterFee);
}

/** Aplica a tolerância de slippage (bps) para usar como `minOut`. */
export const withSlippage = (amount: bigint, bps: number) => (amount * BigInt(10000 - bps)) / 10000n;

/** Quanto um depósito vai cobrar de fato e quantas cotas de LP vai emitir. */
export function quoteAdd(s: PoolState, maxA: bigint, maxB: bigint): { lp: bigint; amtA: bigint; amtB: bigint } {
  if (s.lpSupply === 0n) return { lp: maxA - MIN_LIQ, amtA: maxA, amtB: maxB };
  const lpA = (maxA * s.lpSupply) / s.reserveA;
  const lpB = (maxB * s.lpSupply) / s.reserveB;
  const lp = lpA < lpB ? lpA : lpB;
  const ceil = (x: bigint, y: bigint) => (x + y - 1n) / y;
  return { lp, amtA: ceil(lp * s.reserveA, s.lpSupply), amtB: ceil(lp * s.reserveB, s.lpSupply) };
}

export function quoteRemove(s: PoolState, lpBurn: bigint): { outA: bigint; outB: bigint } {
  return { outA: (lpBurn * s.reserveA) / s.lpSupply, outB: (lpBurn * s.reserveB) / s.lpSupply };
}

/** Preço de 1 A em B, já ajustado pelos decimais. */
export function spotPrice(s: PoolState): number {
  return (Number(s.reserveB) / 10 ** s.decimalsB) / (Number(s.reserveA) / 10 ** s.decimalsA);
}

// ═══════════════════════════════ STAKE ═══════════════════════════════

export function stakePda(programId: PublicKey, pool: PublicKey): [PublicKey, number] {
  return findPda([Buffer.from("stak"), pool.toBytes()], programId);
}

export interface StakePoolState {
  initialized: boolean;
  bump: number;
  decimals: number;
  admin: PublicKey;
  stakeVault: PublicKey;
  rewardVault: PublicKey;
  pdaAuth: PublicKey;
  totalStaked: bigint;
  accPerShare: bigint;
  /** unidades × 1e9 por segundo */
  rewardRate: bigint;
  lastUpdate: bigint;
  periodEnd: bigint;
  accrued: bigint;
  funded: bigint;
  recovered: bigint;
  minStake: bigint;
}

export function decodeStakePool(raw: Uint8Array): StakePoolState {
  const d = asBuf(raw);
  if (d.length !== STAKE_POOL_SIZE) throw new Error("conta não é uma stake pool nora");
  return {
    initialized: d[0] === 1, bump: d[1], decimals: d[2],
    admin: rdKey(d, 8), stakeVault: rdKey(d, 40), rewardVault: rdKey(d, 72), pdaAuth: rdKey(d, 104),
    totalStaked: rdU64(d, 136), accPerShare: rdU64(d, 144), rewardRate: rdU64(d, 152),
    lastUpdate: rdU64(d, 160), periodEnd: rdU64(d, 168), accrued: rdU64(d, 176),
    funded: rdU64(d, 184), recovered: rdU64(d, 192), minStake: rdU64(d, 200),
  };
}

export interface PositionState { initialized: boolean; owner: PublicKey; pool: PublicKey; amount: bigint; rewardDebt: bigint; pending: bigint }

export function decodePosition(raw: Uint8Array): PositionState {
  const d = asBuf(raw);
  if (d.length !== POSITION_SIZE) throw new Error("conta não é uma posição nora");
  return {
    initialized: d[0] === 1, owner: rdKey(d, 8), pool: rdKey(d, 40),
    amount: rdU64(d, 72), rewardDebt: rdU64(d, 80), pending: rdU64(d, 88),
  };
}

/** Recompensa que a posição pode resgatar AGORA (simula o `updatePool` + `settle` on-chain). */
export function pendingRewards(p: StakePoolState, pos: PositionState, nowUnix: bigint): bigint {
  let acc = p.accPerShare;
  const t = nowUnix < p.periodEnd ? nowUnix : p.periodEnd;
  if (t > p.lastUpdate && p.totalStaked >= p.minStake && p.totalStaked > 0n) {
    const reward = (p.rewardRate * (t - p.lastUpdate)) / SCALE;
    acc += (reward * SCALE) / p.totalStaked;
  }
  return pos.pending + (pos.amount * (acc - pos.rewardDebt)) / SCALE;
}

/** APR anualizado (fração, ex.: 0.12 = 12%) com a taxa e o total atuais. */
export function currentApr(p: StakePoolState, nowUnix: bigint): number {
  if (p.totalStaked === 0n || nowUnix >= p.periodEnd) return 0;
  return (Number(p.rewardRate) / 1e9 * 31_536_000) / Number(p.totalStaked);
}

export interface StakeKeys {
  programId: PublicKey;
  pool: PublicKey;
  pdaAuth: PublicKey;
  mint: PublicKey;
  stakeVault: PublicKey;
  rewardVault: PublicKey;
  tokenProgram: PublicKey;
}

/** Cria a stake pool de UM token: conta da pool, vault de stake, vault de recompensa e InitPool. */
export async function buildCreateStakePool(params: {
  programId: PublicKey;
  admin: PublicKey;
  mint: PublicKey; mintInfo: AccountInfo<Uint8Array>;
  minStake: bigint;
  rent: RentFn;
}): Promise<{ instructions: TransactionInstruction[]; signers: Keypair[]; keys: StakeKeys }> {
  const { programId, admin, mint, rent } = params;
  const poolKp = await Keypair.generate();
  const sv = await Keypair.generate();
  const rv = await Keypair.generate();
  const [pdaAuth, bump] = stakePda(programId, poolKp.publicKey);
  const tok = tokenProgramOf(params.mintInfo);
  const space = tokenAccountSpace(mint, params.mintInfo);
  const keys: StakeKeys = {
    programId, pool: poolKp.publicKey, pdaAuth, mint,
    stakeVault: sv.publicKey, rewardVault: rv.publicKey, tokenProgram: tok,
  };
  const ixs = [
    SystemProgram.createAccount({ fromPubkey: admin, newAccountPubkey: poolKp.publicKey, lamports: await rent(STAKE_POOL_SIZE), space: STAKE_POOL_SIZE, programId }),
    SystemProgram.createAccount({ fromPubkey: admin, newAccountPubkey: sv.publicKey, lamports: await rent(space), space, programId: tok }),
    createInitializeAccount3Instruction(sv.publicKey, mint, pdaAuth, tok),
    SystemProgram.createAccount({ fromPubkey: admin, newAccountPubkey: rv.publicKey, lamports: await rent(space), space, programId: tok }),
    createInitializeAccount3Instruction(rv.publicKey, mint, pdaAuth, tok),
    new TransactionInstruction({
      programId,
      keys: [w(admin, true), w(poolKp.publicKey, true), r(pdaAuth), r(mint), w(sv.publicKey), w(rv.publicKey), r(tok)],
      data: Buffer.concat([u8(0), u8(bump), u64(params.minStake)]),
    }),
  ];
  return { instructions: ixs, signers: [poolKp, sv, rv], keys };
}

export function fundIx(k: StakeKeys, admin: PublicKey, adminSrc: PublicKey, amount: bigint, durationSecs: bigint): TransactionInstruction {
  return new TransactionInstruction({
    programId: k.programId,
    keys: [r(admin, true), w(k.pool), r(k.mint), w(adminSrc), w(k.rewardVault), r(k.tokenProgram)],
    data: Buffer.concat([u8(1), u64(amount), u64(durationSecs)]),
  });
}

/** Cria e inicializa a conta de posição de um usuário. Signers: owner + position devolvido. */
export async function buildCreatePosition(k: StakeKeys, owner: PublicKey, rent: RentFn): Promise<{ instructions: TransactionInstruction[]; position: Keypair }> {
  const pos = await Keypair.generate();
  return {
    position: pos,
    instructions: [
      SystemProgram.createAccount({ fromPubkey: owner, newAccountPubkey: pos.publicKey, lamports: await rent(POSITION_SIZE), space: POSITION_SIZE, programId: k.programId }),
      new TransactionInstruction({ programId: k.programId, keys: [r(owner, true), w(pos.publicKey, true), r(k.pool)], data: u8(2) }),
    ],
  };
}

export function stakeIx(k: StakeKeys, owner: PublicKey, position: PublicKey, ownerSrc: PublicKey, amount: bigint) {
  return new TransactionInstruction({
    programId: k.programId,
    keys: [r(owner, true), w(k.pool), w(position), r(k.mint), w(ownerSrc), w(k.stakeVault), r(k.tokenProgram)],
    data: Buffer.concat([u8(3), u64(amount)]),
  });
}

export function unstakeIx(k: StakeKeys, owner: PublicKey, position: PublicKey, ownerDst: PublicKey, amount: bigint) {
  return new TransactionInstruction({
    programId: k.programId,
    keys: [r(owner, true), w(k.pool), w(position), r(k.pdaAuth), r(k.mint), w(k.stakeVault), w(ownerDst), r(k.tokenProgram)],
    data: Buffer.concat([u8(4), u64(amount)]),
  });
}

export function claimIx(k: StakeKeys, owner: PublicKey, position: PublicKey, ownerDst: PublicKey) {
  return new TransactionInstruction({
    programId: k.programId,
    keys: [r(owner, true), w(k.pool), w(position), r(k.pdaAuth), r(k.mint), w(k.rewardVault), w(ownerDst), r(k.tokenProgram)],
    data: u8(5),
  });
}

export function recoverIx(k: StakeKeys, admin: PublicKey, adminDst: PublicKey) {
  return new TransactionInstruction({
    programId: k.programId,
    keys: [r(admin, true), w(k.pool), r(k.pdaAuth), r(k.mint), w(k.rewardVault), w(adminDst), r(k.tokenProgram)],
    data: u8(6),
  });
}

// ── reconstruir chaves a partir de uma conta on-chain ──

export function poolKeysFromState(programId: PublicKey, pool: PublicKey, s: PoolState,
  mintA: PublicKey, mintB: PublicKey, tokenProgramA: PublicKey, tokenProgramB: PublicKey): PoolKeys {
  return { programId, pool, pdaAuth: s.pdaAuth, mintA, mintB, vaultA: s.vaultA, vaultB: s.vaultB, lpMint: s.lpMint, tokenProgramA, tokenProgramB };
}

export function stakeKeysFromState(programId: PublicKey, pool: PublicKey, s: StakePoolState, mint: PublicKey, tokenProgram: PublicKey): StakeKeys {
  return { programId, pool, pdaAuth: s.pdaAuth, mint, stakeVault: s.stakeVault, rewardVault: s.rewardVault, tokenProgram };
}
