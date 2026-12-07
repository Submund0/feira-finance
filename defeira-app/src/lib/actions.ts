/**
 * Monta as instruções de cada ação do app. Sem React e sem rede: as mesmas funções são
 * usadas pela interface e pelo teste nora-defi/client/test/app-actions.ts contra os .so reais.
 *
 * SOL nativo: os programas só falam SPL Token, então o SOL entra como wSOL.
 *  - entrando SOL: cria a conta wSOL, transfere os lamports e sincroniza (sync native)
 *  - saindo SOL: no fim fecha a conta wSOL, que devolve tudo como SOL normal
 */
import { PublicKey, SystemProgram, TransactionInstruction, Keypair } from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction,
  createSyncNativeInstruction, createCloseAccountInstruction,
} from "@solana/spl-token";
import * as nora from "./nora";
import type { FeiraConfig, PoolDef, Sym } from "./config";
import { poolFor } from "./config";

export const tokenAccount = (cfg: FeiraConfig, sym: Sym, owner: PublicKey) => {
  const t = cfg.tokens[sym]!;
  return getAssociatedTokenAddressSync(t.mint, owner, true, t.program);
};

const ensureAta = (cfg: FeiraConfig, sym: Sym, owner: PublicKey) => {
  const t = cfg.tokens[sym]!;
  return createAssociatedTokenAccountIdempotentInstruction(owner, tokenAccount(cfg, sym, owner), owner, t.mint, t.program);
};

/** Instruções para colocar `lamports` de SOL na conta wSOL do usuário. */
function wrap(cfg: FeiraConfig, owner: PublicKey, lamports: bigint): TransactionInstruction[] {
  const acc = tokenAccount(cfg, "SOL", owner);
  return [
    ensureAta(cfg, "SOL", owner),
    SystemProgram.transfer({ fromPubkey: owner, toPubkey: acc, lamports }),
    createSyncNativeInstruction(acc, TOKEN_PROGRAM_ID),
  ];
}
const unwrap = (cfg: FeiraConfig, owner: PublicKey) =>
  createCloseAccountInstruction(tokenAccount(cfg, "SOL", owner), owner, owner, [], TOKEN_PROGRAM_ID);

/** Prepara a conta do token: SOL entrando é embrulhado; outros só garantem que a conta existe. */
const prepare = (cfg: FeiraConfig, sym: Sym, owner: PublicKey, amountIn: bigint) =>
  cfg.tokens[sym]!.native ? (amountIn > 0n ? wrap(cfg, owner, amountIn) : [ensureAta(cfg, "SOL", owner)]) : [ensureAta(cfg, sym, owner)];

const touchesSol = (...syms: Sym[]) => syms.includes("SOL");

export function buildSwap(cfg: FeiraConfig, pool: PoolDef, owner: PublicKey, from: Sym, amountIn: bigint, minOut: bigint) {
  const to = pool.a === from ? pool.b : pool.a;
  const ixs = [
    ...prepare(cfg, from, owner, amountIn),
    ensureAta(cfg, to, owner), // conta de saída (para SOL, a conta wSOL que é fechada no fim)
    nora.swapIx(pool.keys, {
      user: owner, userA: tokenAccount(cfg, pool.a, owner), userB: tokenAccount(cfg, pool.b, owner),
      aToB: pool.a === from, amountIn, minOut,
    }),
  ];
  if (touchesSol(from, to)) ixs.push(unwrap(cfg, owner));
  return ixs;
}

export function buildAddLiquidity(cfg: FeiraConfig, pool: PoolDef, owner: PublicKey, maxA: bigint, maxB: bigint, minLp: bigint) {
  const userLp = getAssociatedTokenAddressSync(pool.keys.lpMint, owner, true, TOKEN_PROGRAM_ID);
  const ixs = [
    ...prepare(cfg, pool.a, owner, maxA),
    ...prepare(cfg, pool.b, owner, maxB),
    createAssociatedTokenAccountIdempotentInstruction(owner, userLp, owner, pool.keys.lpMint, TOKEN_PROGRAM_ID),
    nora.addLiquidityIx(pool.keys, {
      user: owner, userA: tokenAccount(cfg, pool.a, owner), userB: tokenAccount(cfg, pool.b, owner), userLp, maxA, maxB, minLp,
    }),
  ];
  if (touchesSol(pool.a, pool.b)) ixs.push(unwrap(cfg, owner)); // devolve o SOL embrulhado que não foi usado
  return ixs;
}

export function buildRemoveLiquidity(cfg: FeiraConfig, pool: PoolDef, owner: PublicKey, lpBurn: bigint, minA: bigint, minB: bigint) {
  const ixs = [
    ...prepare(cfg, pool.a, owner, 0n),
    ...prepare(cfg, pool.b, owner, 0n),
    nora.removeLiquidityIx(pool.keys, {
      user: owner, userA: tokenAccount(cfg, pool.a, owner), userB: tokenAccount(cfg, pool.b, owner),
      userLp: getAssociatedTokenAddressSync(pool.keys.lpMint, owner, true, TOKEN_PROGRAM_ID), lpBurn, minA, minB,
    }),
  ];
  if (touchesSol(pool.a, pool.b)) ixs.push(unwrap(cfg, owner));
  return ixs;
}

export async function buildStake(
  cfg: FeiraConfig, sym: Sym, owner: PublicKey, position: PublicKey | null, amount: bigint,
  rent: (n: number) => Promise<number> | number,
) {
  const k = cfg.stake[sym]!;
  const ixs: TransactionInstruction[] = [];
  const signers: Keypair[] = [];
  let pos = position;
  if (!pos) {
    const cp = await nora.buildCreatePosition(k, owner, rent);
    ixs.push(...cp.instructions);
    signers.push(cp.position);
    pos = cp.position.publicKey;
  }
  if (cfg.tokens[sym]!.native) ixs.push(...wrap(cfg, owner, amount));
  ixs.push(nora.stakeIx(k, owner, pos, tokenAccount(cfg, sym, owner), amount));
  if (cfg.tokens[sym]!.native) ixs.push(unwrap(cfg, owner));
  return { ixs, signers, position: pos };
}

export function buildUnstake(cfg: FeiraConfig, sym: Sym, owner: PublicKey, position: PublicKey, amount: bigint) {
  const ixs = [ensureAta(cfg, sym, owner), nora.unstakeIx(cfg.stake[sym]!, owner, position, tokenAccount(cfg, sym, owner), amount)];
  if (cfg.tokens[sym]!.native) ixs.push(unwrap(cfg, owner));
  return ixs;
}

export function buildClaim(cfg: FeiraConfig, sym: Sym, owner: PublicKey, position: PublicKey) {
  const ixs = [ensureAta(cfg, sym, owner), nora.claimIx(cfg.stake[sym]!, owner, position, tokenAccount(cfg, sym, owner))];
  if (cfg.tokens[sym]!.native) ixs.push(unwrap(cfg, owner));
  return ixs;
}

/** Re-stake: resgata as recompensas e coloca de volta no stake, numa transação só (juros compostos).
 *  `amount` deve ser um pouco menor que o pendente estimado, para o stake nunca pedir mais do que o claim entregou. */
export function buildRestake(cfg: FeiraConfig, sym: Sym, owner: PublicKey, position: PublicKey, amount: bigint) {
  const k = cfg.stake[sym]!;
  const src = tokenAccount(cfg, sym, owner);
  const ixs = [ensureAta(cfg, sym, owner), nora.claimIx(k, owner, position, src), nora.stakeIx(k, owner, position, src, amount)];
  if (cfg.tokens[sym]!.native) ixs.push(unwrap(cfg, owner));
  return ixs;
}

/** SOL que fica sempre na carteira para pagar taxas e aluguel de contas. */
export const SOL_RESERVE = 20_000_000n; // 0,02 SOL

/** Pagar em SOL ou BRS onde o contrato pede USDC: troca na pool da Feira (exact-in) e devolve
 *  as instruções + o mínimo de USDC garantido pela slippage. Quem chama usa `usdcMin` como valor
 *  da operação seguinte, na MESMA transação: se o swap entregar menos, tudo é revertido. */
export function payWithUsdc(cfg: FeiraConfig, pools: Record<string, nora.PoolState | null>, owner: PublicKey, sym: Sym, amountIn: bigint, slippageBps = 100) {
  if (sym === "USDC") return { ixs: [] as TransactionInstruction[], usdcMin: amountIn, usdcQuote: amountIn };
  const pool = poolFor(cfg, sym, "USDC");
  const st = pool ? pools[pool.id] : null;
  if (!pool || !st) throw new Error(`Sem pool ${sym}/USDC`);
  const usdcQuote = nora.quoteSwap(st, pool.a === sym, amountIn);
  const usdcMin = nora.withSlippage(usdcQuote, slippageBps);
  return { ixs: buildSwap(cfg, pool, owner, sym, amountIn, usdcMin), usdcMin, usdcQuote };
}
