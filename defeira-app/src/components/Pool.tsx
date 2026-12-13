import { useEffect, useMemo, useState } from "react";
import { useConnection } from "@solana/wallet-adapter";
import { useWalletModal } from "@solana/wallet-adapter";
import * as nora from "../lib/nora";
import type { FeiraConfig } from "../lib/config";
import type { useFeira, TxResult } from "../lib/useFeira";
import { buildAddLiquidity, buildRemoveLiquidity, SOL_RESERVE } from "../lib/actions";
import { fmt, num, parseAmount, pct, zero } from "../lib/format";
import { tr } from "../lib/i18n";
import { entryGrowth, feesEarned, lpHistory } from "../lib/poolFees";

interface Props {
  cfg: FeiraConfig;
  feira: ReturnType<typeof useFeira>;
  slippageBps: number;
  onTx: (label: string, r: TxResult) => void;
}

const LP_DEC = 6;

export function Pool({ cfg, feira, slippageBps, onTx }: Props) {
  const { data, owner, send } = feira;
  const { setVisible } = useWalletModal();
  const [poolId, setPoolId] = useState(cfg.pools[0].id);
  const [mode, setMode] = useState<"none" | "add" | "remove">("none");
  const [input, setInput] = useState("");
  const [removePct, setRemovePct] = useState(50);
  const [busy, setBusy] = useState(false);

  const def = cfg.pools.find((p) => p.id === poolId)!;
  const pool = data.pools[poolId] ?? null;
  const { a, b } = def;
  const decA = data.decimals[a] ?? 6;
  const decB = data.decimals[b] ?? 6;
  const lpBal = data.lp[poolId] ?? 0n;
  const spend = (s: typeof a) => {
    const v = data.bal[s] ?? 0n;
    return cfg.tokens[s]?.native ? (v > SOL_RESERVE ? v - SOL_RESERVE : 0n) : v;
  };
  const show = (v: bigint, dec: number) => fmt(v, dec, dec > 6 ? 4 : 2);

  // Taxas ganhas: lê o histórico da sua conta de LP uma vez por pool (e de novo quando a posição muda)
  const { connection } = useConnection();
  const [entry, setEntry] = useState<Record<string, { g: number; lp: bigint } | "loading" | "error">>({});
  const hasPool = !!pool;
  useEffect(() => {
    if (!owner || !hasPool || lpBal === 0n) return;
    let dead = false;
    setEntry((e) => ({ ...e, [poolId]: e[poolId] && e[poolId] !== "error" ? e[poolId] : "loading" }));
    lpHistory(connection, data.pools[poolId]!, owner)
      .then((ev) => { if (!dead) setEntry((e) => ({ ...e, [poolId]: entryGrowth(ev) })); })
      .catch((err) => { console.warn("histórico de LP", err); if (!dead) setEntry((e) => ({ ...e, [poolId]: "error" })); });
    return () => { dead = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [owner, poolId, lpBal, hasPool, connection]);
  const ent = entry[poolId];
  const fees = pool && typeof ent === "object" ? feesEarned(pool, lpBal, ent.g) : null;
  // Se parte das cotas chegou por transferência (sem depósito no histórico), o valor é aproximado
  const approx = typeof ent === "object" && ent.lp * 100n < lpBal * 99n;

  const share = pool && pool.lpSupply > 0n ? Number(lpBal) / Number(pool.lpSupply) : 0;
  const mine = pool && lpBal > 0n ? nora.quoteRemove(pool, lpBal) : null;

  // Depósito: o usuário digita o token A; o token B sai da proporção atual da pool.
  const add = useMemo(() => {
    const amtA = parseAmount(input, decA);
    if (!pool || !amtA || amtA <= 0n || pool.lpSupply === 0n) return null;
    const needB = (amtA * pool.reserveB + pool.reserveA - 1n) / pool.reserveA;
    const maxB = needB + (needB * BigInt(slippageBps)) / 10000n;
    const q = nora.quoteAdd(pool, amtA, maxB);
    return { maxA: amtA, maxB, ...q, minLp: nora.withSlippage(q.lp, slippageBps) };
  }, [input, pool, decA, slippageBps]);

  const rem = useMemo(() => {
    if (!pool || lpBal === 0n) return null;
    const burn = removePct === 100 ? lpBal : (lpBal * BigInt(removePct)) / 100n;
    if (burn === 0n) return null;
    const q = nora.quoteRemove(pool, burn);
    return { burn, ...q, minA: nora.withSlippage(q.outA, slippageBps), minB: nora.withSlippage(q.outB, slippageBps) };
  }, [pool, lpBal, removePct, slippageBps]);

  async function doAdd() {
    if (!owner) return setVisible(true);
    if (!add) return;
    setBusy(true);
    const r = await send(buildAddLiquidity(cfg, def, owner, add.maxA, add.maxB, add.minLp));
    setBusy(false);
    onTx(`${tr("Liquidez em", "Liquidity in")} ${a}/${b}: ${show(add.amtA, decA)} ${a} + ${show(add.amtB, decB)} ${b}`, r);
    if (r.ok) { setInput(""); setMode("none"); }
  }

  async function doRemove() {
    if (!owner || !rem) return;
    setBusy(true);
    const r = await send(buildRemoveLiquidity(cfg, def, owner, rem.burn, rem.minA, rem.minB));
    setBusy(false);
    onTx(`${tr("Liquidez removida", "Liquidity removed")}: ${show(rem.outA, decA)} ${a} + ${show(rem.outB, decB)} ${b}`, r);
    if (r.ok) setMode("none");
  }

  const addErr = add && (add.amtA > spend(a) ? tr(`Saldo de ${a} insuficiente`, `Not enough ${a}`) : add.amtB > spend(b) ? tr(`Saldo de ${b} insuficiente`, `Not enough ${b}`) : add.lp === 0n ? tr("Valor pequeno demais", "Amount too small") : null);

  return (
    <section id="pools" className="pool-feira" aria-labelledby="pool-h">
      {cfg.pools.length > 1 && (
        <div className="pf-bancas" role="tablist" aria-label={tr("Escolha a pool", "Choose a pool")}>
          {cfg.pools.map((p) => {
            const st = data.pools[p.id];
            return (
              <button key={p.id} type="button" role="tab" aria-selected={p.id === poolId} className={`pf-banca ${p.id === poolId ? "on" : ""}`}
                onClick={() => { setPoolId(p.id); setMode("none"); setInput(""); }}>
                <span className="pf-mini-toldo" aria-hidden="true" />
                <span className="pf-pair">
                  <span className="pf-dots" aria-hidden="true"><span className={`dot ${p.a.toLowerCase()}`} /><span className={`dot ${p.b.toLowerCase()}`} /></span>
                  <span className="pf-pair-name">{p.a} / {p.b}</span>
                </span>
                {st && <span className="pf-fee">{tr("Taxa", "Fee")} {pct(st.feeBps / 10000)}</span>}
              </button>
            );
          })}
        </div>
      )}
      {/* a barraca da pool escolhida: sanefa, toldo com borda em ondas, estacas e balcão (só desenho) */}
      <div className="pf-stall">
        <div className="pf-valance" aria-hidden="true" />
        <div className="pf-awning" aria-hidden="true" />
        <div className="pf-body">
          <div className="card pool">
            <div className="pf-col pf-stock">
              <div className="row between flexwrap">
                <h2 id="pool-h" className="h-card">Pools</h2>
                <span className="muted small">{tr("Taxa", "Fee")} {pool ? pct(pool.feeBps / 10000) : "—"}</span>
              </div>
              <div className="pf-crates">
                <div className="stat pf-crate caixote"><div className="small">{tr("Reserva", "Reserve")} {a}</div><div className="stat-v">{pool ? show(pool.reserveA, decA) : "—"}</div></div>
                <div className="stat pf-crate caixote"><div className="small">{tr("Reserva", "Reserve")} {b}</div><div className="stat-v">{pool ? show(pool.reserveB, decB) : "—"}</div></div>
              </div>
              <dl className="kv">
                <dt>{tr("Preço", "Price")}</dt><dd>{pool ? `1 ${a} = ${num(nora.spotPrice(pool))} ${b}` : "—"}</dd>
                <dt title={tr("LP é o comprovante da sua parte na pool. Ao retirar, ele é queimado e você recebe os dois tokens.", "LP is the receipt for your share of the pool. When you withdraw, it's burned and you get both tokens back.")}>{tr("Sua posição", "Your position")}</dt><dd>{owner ? `${fmt(lpBal, LP_DEC, 3)} LP · ${pct(share, share > 0 && share < 0.0001 ? 4 : 2)}` : "—"}</dd>
                <dt>{tr("Seu valor", "Your value")}</dt><dd>{mine ? `${show(mine.outA, decA)} ${a} + ${show(mine.outB, decB)} ${b}` : "—"}</dd>
                {owner && lpBal > 0n && (
                  <>
                    <dt title={tr("Sua parte da taxa de cada troca desde que você entrou. Já está somada no Seu valor e sai junto quando você retira.", "Your share of the fee on every swap since you joined. It's already included in Your value and comes out when you withdraw.")}>
                      {tr("Taxas ganhas", "Fees earned")}
                    </dt>
                    <dd className="accent">
                      {ent === "loading" || ent === undefined ? "…" : ent === "error" ? "—"
                        : fees ? `${approx ? "≈ " : ""}+${fmt(fees.a, decA, decA > 6 ? 6 : 4)} ${a} + ${fmt(fees.b, decB, decB > 6 ? 6 : 4)} ${b}` : "—"}
                    </dd>
                  </>
                )}
              </dl>
              {owner && lpBal > 0n && fees && <p className="note small">{tr("As taxas já estão no Seu valor: a pool reinveste sozinha e você recebe tudo ao retirar.", "Fees are already in Your value: the pool reinvests them automatically and you get everything when you withdraw.")}</p>}

            </div>
            <div className="pf-col pf-act">
              {mode === "none" && (
                <div className="pf-actions">
                  <button type="button" className="btn primary big" onClick={() => (owner ? setMode("add") : setVisible(true))}>{tr("Adicionar", "Add")}</button>
                  <button type="button" className="btn ghost" disabled={!owner || lpBal === 0n} onClick={() => setMode("remove")}>{tr("Retirar", "Withdraw")}</button>
                </div>
              )}

              {mode === "add" && (
                <div className="panel pf-panel">
                  <label htmlFor="add-a" className="muted small">{tr(`Quanto ${a} você quer depositar?`, `How much ${a} do you want to deposit?`)}</label>
                  <div className="pf-tag">
                    <input id="add-a" className="amount sm" inputMode="decimal" placeholder={zero()} value={input} onChange={(e) => setInput(e.target.value)} autoComplete="off" />
                    <span className="pf-unit">{a}</span>
                  </div>
                  <dl className="kv small">
                    <dt>{b} {tr("necessário", "needed")}</dt><dd>{add ? `${show(add.amtB, decB)} ${b}` : "—"}</dd>
                    <dt>{tr("Você recebe", "You receive")}</dt><dd>{add ? `${fmt(add.lp, LP_DEC, 3)} LP` : "—"}</dd>
                    <dt>{tr("Seus saldos", "Your balances")}</dt><dd>{show(spend(a), decA)} {a} · {show(spend(b), decB)} {b}</dd>
                  </dl>
                  <div className="row gap">
                    <button type="button" className="btn ghost" onClick={() => setMode("none")}>{tr("Cancelar", "Cancel")}</button>
                    <button type="button" className="btn primary grow" disabled={!add || !!addErr || busy} onClick={doAdd}>
                      {busy ? tr("Confirmando…", "Confirming…") : addErr ?? tr("Depositar", "Deposit")}
                    </button>
                  </div>
                </div>
              )}

              {mode === "remove" && (
                <div className="panel pf-panel">
                  <span className="muted small">{tr("Quanto da sua posição remover?", "How much of your position to remove?")}</span>
                  <div className="row gap" role="group" aria-label={tr("Percentual", "Percentage")}>
                    {[25, 50, 75, 100].map((p) => (
                      <button key={p} type="button" className={`chip grow ${removePct === p ? "on" : ""}`} aria-pressed={removePct === p} onClick={() => setRemovePct(p)}>{p}%</button>
                    ))}
                  </div>
                  <dl className="kv small">
                    <dt>{tr("Você recebe", "You receive")}</dt><dd>{rem ? `${show(rem.outA, decA)} ${a} + ${show(rem.outB, decB)} ${b}` : "—"}</dd>
                    <dt>{tr("LP queimado", "LP burned")}</dt><dd>{rem ? fmt(rem.burn, LP_DEC, 3) : "—"}</dd>
                  </dl>
                  <div className="row gap">
                    <button type="button" className="btn ghost" onClick={() => setMode("none")}>{tr("Cancelar", "Cancel")}</button>
                    <button type="button" className="btn primary grow" disabled={!rem || busy} onClick={doRemove}>{busy ? tr("Confirmando…", "Confirming…") : tr("Retirar", "Withdraw")}</button>
                  </div>
                </div>
              )}

              <p className="note">{tr("Contrato com provas formais em Lean: numa troca, o produto das duas reservas nunca diminui, e um depósito novo nunca diminui o valor de cada cota de quem já está na pool. O valor da sua parte ainda muda com o preço entre os dois tokens.", "Program with formal proofs in Lean: a swap never lowers the product of the two reserves, and a new deposit never lowers the value of each share held by those already in the pool. Your share's value still moves with the price between the two tokens.")}</p>
            </div>
          </div>
        </div>
        <div className="pf-counter caixote" aria-hidden="true" />
      </div>
    </section>
  );
}
