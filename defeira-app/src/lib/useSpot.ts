import { useCallback, useEffect, useRef, useState } from "react";
import { useConnection } from "@solana/wallet-adapter";
import type { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction } from "./token";
import * as S from "./spot";
import * as nora from "./nora";
import type { FeiraConfig, SpotAsset, Sym } from "./config";
import { poolFor } from "./config";
import { buildSwap, payWithUsdc, tokenAccount } from "./actions";
import { loc, tr } from "./i18n";
import { asBuf } from "./pda";

export const assetAta = (a: SpotAsset, owner: PublicKey) => getAssociatedTokenAddressSync(a.keys.assetMint, owner, true, a.keys.tokenProgram);
export const scaleOf = (a: SpotAsset) => 10n ** BigInt(a.decimals);
export const isBase = (cfg: FeiraConfig, s: string): s is Sym => (cfg.symbols as string[]).includes(s);
export const findAsset = (cfg: FeiraConfig, token: string) => cfg.spot?.assets.find((a) => a.token === token);

export interface DeskLive { inventory: bigint; usdc: bigint; paused: boolean; feeBps: number }

/** Saldos da carteira nos tokens de ações/moedas e o estoque de cada balcão. */
export function useSpot(cfg: FeiraConfig, owner: PublicKey | null, everyMs = 15_000) {
  const { connection } = useConnection();
  const [bal, setBal] = useState<Record<string, bigint>>({});
  const [desks, setDesks] = useState<Record<string, DeskLive>>({});
  const alive = useRef(true);
  const refresh = useCallback(async () => {
    const assets = cfg.spot?.assets ?? [];
    if (!assets.length) return;
    try {
      const keys = assets.flatMap((a) => [a.keys.desk, a.keys.assetVault, a.keys.usdcVault, ...(owner ? [assetAta(a, owner)] : [])]);
      const infos = await connection.getMultipleAccountsInfo(keys, "confirmed");
      if (!alive.current) return;
      const step = owner ? 4 : 3;
      const b: Record<string, bigint> = {}, d: Record<string, DeskLive> = {};
      const amt = (x: { data: Uint8Array } | null) => (x && x.data.length >= 72 ? asBuf(x.data).readBigUInt64LE(64) : 0n);
      assets.forEach((a, i) => {
        const desk = infos[i * step];
        const st = desk ? S.decodeDesk(desk.data) : null;
        d[a.token] = { inventory: amt(infos[i * step + 1]), usdc: amt(infos[i * step + 2]), paused: st?.paused ?? false, feeBps: st?.feeBps ?? cfg.spot!.feeBps };
        if (owner) b[a.token] = amt(infos[i * step + 3]);
      });
      setBal(b); setDesks(d);
    } catch (e) { console.error("spot", e); }
  }, [connection, cfg, owner]);
  useEffect(() => {
    alive.current = true;
    refresh();
    const t = setInterval(refresh, everyMs);
    return () => { alive.current = false; clearInterval(t); };
  }, [refresh, everyMs]);
  return { bal, desks, refresh };
}

const buyIxs = (cfg: FeiraConfig, a: SpotAsset, owner: PublicKey, usdcIn: bigint, minOut: bigint): TransactionInstruction[] => [
  createAssociatedTokenAccountIdempotentInstruction(owner, assetAta(a, owner), owner, a.keys.assetMint, a.keys.tokenProgram),
  S.tradeIx(a.keys, owner, tokenAccount(cfg, "USDC", owner), assetAta(a, owner), S.BUY, usdcIn, minOut),
];
const sellIxs = (cfg: FeiraConfig, a: SpotAsset, owner: PublicKey, assetIn: bigint, minUsdc: bigint): TransactionInstruction[] => {
  const t = cfg.tokens.USDC!;
  return [
    createAssociatedTokenAccountIdempotentInstruction(owner, tokenAccount(cfg, "USDC", owner), owner, t.mint, t.program),
    S.tradeIx(a.keys, owner, tokenAccount(cfg, "USDC", owner), assetAta(a, owner), S.SELL, assetIn, minUsdc),
  ];
};

export interface Route { ixs: TransactionInstruction[]; out: bigint; minOut: bigint; fee: string; oracle: string[]; steps: string[] }

/**
 * Rota de swap que passa por um balcão (ação/moeda tokenizada). Qualquer lado pode ser SOL, USDC, BRS
 * ou um token de ação: o caminho é sempre via USDC, numa transação só (se um passo entregar menos que o
 * mínimo, tudo é desfeito).
 * `prices`: preço do oráculo (micro-USD) por símbolo do mercado.
 */
export function spotRoute(
  cfg: FeiraConfig, pools: Record<string, nora.PoolState | null>, owner: PublicKey,
  from: string, to: string, amountIn: bigint, prices: Record<string, bigint>, slipBps: number,
): Route {
  const fa = findAsset(cfg, from), ta = findAsset(cfg, to);
  const feeBps = cfg.spot?.feeBps ?? 30;
  const pctTxt = (bps: number) => `${(bps / 100).toLocaleString(loc())}%`;
  const ixs: TransactionInstruction[] = [];
  const oracle: string[] = [];
  const steps: string[] = [];
  let usdc: bigint, usdcMin: bigint;
  // 1) até USDC
  if (fa) {
    const p = prices[fa.symbol];
    if (!p) throw new Error(tr(`Sem preço para ${fa.symbol}`, `No price for ${fa.symbol}`));
    const q = S.quoteSell(feeBps, scaleOf(fa), p, amountIn);
    // O balcão vende pelo preço do oráculo, sem impacto: o valor é exato. Se o oráculo publicar outro preço
    // antes da transação entrar, ela falha inteira (o usuário tenta de novo) e nunca usa USDC de fora da rota.
    usdc = q.out; usdcMin = q.out;
    ixs.push(...sellIxs(cfg, fa, owner, amountIn, usdcMin));
    oracle.push(fa.symbol); steps.push(tr(`vende ${fa.token} no balcão`, `sell ${fa.token} at the desk`));
  } else if (isBase(cfg, from)) {
    const pw = payWithUsdc(cfg, pools, owner, from, amountIn, slipBps);
    usdc = pw.usdcQuote; usdcMin = pw.usdcMin;
    ixs.push(...pw.ixs);
    if (from !== "USDC") steps.push(tr(`troca ${from} → USDC na pool`, `swap ${from} → USDC in the pool`));
  } else throw new Error(tr("Token desconhecido", "Unknown token"));
  // 2) de USDC até o destino (o valor de entrada é o MÍNIMO garantido do passo anterior)
  if (ta) {
    const p = prices[ta.symbol];
    if (!p) throw new Error(tr(`Sem preço para ${ta.symbol}`, `No price for ${ta.symbol}`));
    // O balcão compra só com o USDC mínimo garantido do passo 1: é isso que a pessoa recebe (sobra USDC na carteira).
    const safe = S.quoteBuy(feeBps, scaleOf(ta), p, usdcMin).out;
    ixs.push(...buyIxs(cfg, ta, owner, usdcMin, S.withSlip(safe, slipBps)));
    oracle.push(ta.symbol); steps.push(tr(`compra ${ta.token} no balcão`, `buy ${ta.token} at the desk`));
    // Vindo de SOL/BRS, a taxa da pool também entra na conta.
    const fromPool = from !== "USDC" && isBase(cfg, from) ? poolFor(cfg, from, "USDC") : null;
    const fromSt = fromPool ? pools[fromPool.id] : null;
    const fee = `${fromSt ? `${pctTxt(fromSt.feeBps)} ${tr("na pool", "in the pool")} + ` : ""}${pctTxt(feeBps)} ${tr("no balcão", "at the desk")}`;
    return { ixs, out: safe, minOut: S.withSlip(safe, slipBps), fee, oracle, steps };
  }
  if (!isBase(cfg, to)) throw new Error(tr("Token desconhecido", "Unknown token"));
  if (to === "USDC") return { ixs, out: usdc, minOut: usdcMin, fee: `${pctTxt(feeBps)} ${tr("no balcão", "at the desk")}`, oracle, steps };
  const pool = poolFor(cfg, "USDC", to);
  const st = pool ? pools[pool.id] : null;
  if (!pool || !st) throw new Error(tr(`Sem pool USDC/${to}`, `No USDC/${to} pool`));
  // A pool recebe só o USDC mínimo garantido da venda no balcão; o resto do USDC fica na carteira.
  const shown = nora.quoteSwap(st, pool.a === "USDC", usdcMin);
  const minOut = nora.withSlippage(shown, slipBps);
  ixs.push(...buildSwap(cfg, pool, owner, "USDC", usdcMin, minOut));
  steps.push(tr(`troca USDC → ${to} na pool`, `swap USDC → ${to} in the pool`));
  return { ixs, out: shown, minOut, fee: `${pctTxt(feeBps)} ${tr("no balcão", "at the desk")} + ${pctTxt(st.feeBps)} ${tr("na pool", "in the pool")}`, oracle, steps };
}
