import { useState } from "react";
import { useConnection } from "@solana/wallet-adapter-react";
import { useWalletModal } from "@solana/wallet-adapter-react-ui";
import * as nora from "../lib/nora";
import type { FeiraConfig, Sym } from "../lib/config";
import type { useFeira, TxResult } from "../lib/useFeira";
import { buildClaim, buildRestake, buildStake, buildUnstake, SOL_RESERVE } from "../lib/actions";
import { fmt, parseAmount, pct, fmtInput, zero } from "../lib/format";
import { loc, tr } from "../lib/i18n";

interface Props {
  cfg: FeiraConfig;
  feira: ReturnType<typeof useFeira>;
  label: Sym;
  onTx: (label: string, r: TxResult) => void;
}

export function StakeCard({ cfg, feira, label, onTx }: Props) {
  const { data, owner, send } = feira;
  const { connection } = useConnection();
  const { setVisible } = useWalletModal();
  const [mode, setMode] = useState<"none" | "stake" | "unstake">("none");
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const view = data.stake[label];
  const s = view?.state;
  const dec = s?.decimals ?? data.decimals[label] ?? 6;
  const native = !!cfg.tokens[label]?.native;
  const raw = data.bal[label] ?? 0n;
  const balance = native ? (raw > SOL_RESERVE ? raw - SOL_RESERVE : 0n) : raw;
  const staked = view?.position?.state.amount ?? 0n;
  const active = s ? data.now < s.periodEnd : false;
  const apr = s ? nora.currentApr(s, data.now) : 0;
  const perDay = s ? (s.rewardRate * 86400n) / nora.SCALE : 0n;
  const amount = parseAmount(input, dec);
  const limit = mode === "stake" ? balance : staked;
  const err = !amount ? null : amount > limit ? (mode === "stake" ? tr(`Saldo de ${label} insuficiente`, `Not enough ${label}`) : tr("Mais do que você tem em stake", "More than you have staked")) : null;
  const show = (v: bigint, d = native ? 4 : 2) => fmt(v, dec, d);
  // Re-stake: 0,1% de folga abaixo do pendente estimado (o relógio da rede pode estar um pouco atrás);
  // a folga não se perde, fica na carteira.
  const pending = view?.pending ?? 0n;
  const restakeAmt = pending - pending / 1000n;

  async function run(kind: "stake" | "unstake" | "claim" | "restake") {
    if (!owner) return setVisible(true);
    setBusy(true);
    let r: TxResult | null = null;
    let title = "";
    if (kind === "stake" && amount) {
      const st = await buildStake(cfg, label, owner, view?.position?.address ?? null, amount, (n) => connection.getMinimumBalanceForRentExemption(n));
      r = await send(st.ixs, st.signers);
      title = tr(`Stake de ${fmt(amount, dec)} ${label}`, `Staked ${fmt(amount, dec)} ${label}`);
    } else if (kind === "unstake" && amount && view?.position) {
      r = await send(buildUnstake(cfg, label, owner, view.position.address, amount));
      title = tr(`Retirada de ${fmt(amount, dec)} ${label} do stake`, `Unstaked ${fmt(amount, dec)} ${label}`);
    } else if (kind === "claim" && view?.position) {
      r = await send(buildClaim(cfg, label, owner, view.position.address));
      title = tr(`Resgate de ${fmt(view.pending, dec)} ${label}`, `Claimed ${fmt(view.pending, dec)} ${label}`);
    } else if (kind === "restake" && view?.position && restakeAmt > 0n) {
      r = await send(buildRestake(cfg, label, owner, view.position.address, restakeAmt));
      title = tr(`Re-stake de ${fmt(restakeAmt, dec)} ${label}`, `Restaked ${fmt(restakeAmt, dec)} ${label}`);
    }
    setBusy(false);
    if (!r) return;
    onTx(title, r);
    if (r.ok) { setInput(""); setMode("none"); }
  }

  return (
    <article className="card stake" aria-labelledby={`stake-${label}`}>
      <div className="row between">
        <h3 id={`stake-${label}`} className="h-token">{label}</h3>
        <span className="apr">{active && s && s.totalStaked > 0n ? pct(apr, apr > 100 ? 0 : 2) : "—"}<span className="muted small"> APR</span></span>
      </div>
      <dl className="kv">
        <dt>{tr("Total em stake", "Total staked")}</dt><dd>{s ? `${show(s.totalStaked)} ${label}` : "—"}</dd>
        <dt title={tr("Recompensa da pool inteira, dividida entre todos que estão em stake, na proporção de cada um.", "Reward for the whole pool, split among everyone staking, in proportion to each stake.")}>{tr("Recompensa total da pool", "Total pool rewards")}</dt><dd>{s ? (active ? `${show(perDay, 4)} ${label}/${tr("dia até", "day until")} ${new Date(Number(s.periodEnd) * 1000).toLocaleDateString(loc())}` : tr("Período encerrado", "Period ended")) : "—"}</dd>
        <dt>{tr("Seu stake", "Your stake")}</dt><dd>{owner ? `${show(staked)} ${label}` : "—"}</dd>
        <dt>{tr("Para resgatar", "To claim")}</dt><dd className="accent">{owner ? `${fmt(view?.pending ?? 0n, dec, 6)} ${label}` : "—"}</dd>
      </dl>

      {mode === "none" ? (
        <div className="row flexwrap gap">
          <button type="button" className="btn primary grow" onClick={() => (owner ? setMode("stake") : setVisible(true))}>{tr("Colocar", "Stake")}</button>
          <button type="button" className="btn ghost grow" disabled={!owner || staked === 0n} onClick={() => setMode("unstake")}>{tr("Retirar", "Unstake")}</button>
          <button type="button" className="btn secondary grow" disabled={!owner || !view?.pending || busy} onClick={() => run("claim")}>{busy ? "…" : tr("Resgatar", "Claim")}</button>
          <button type="button" className="btn secondary grow" disabled={!owner || restakeAmt <= 0n || busy} onClick={() => run("restake")}
            title={tr("Resgata as recompensas e coloca de volta no stake, numa transação só", "Claims your rewards and stakes them again, in one transaction")}>{busy ? "…" : "Re-stake"}</button>
        </div>
      ) : (
        <div className="panel">
          <div className="row between muted small">
            <label htmlFor={`in-${label}`}>{mode === "stake" ? tr("Quanto colocar em stake?", "How much to stake?") : tr("Quanto retirar?", "How much to unstake?")}</label>
            <button type="button" className="link-btn" onClick={() => setInput(fmtInput(limit, dec, dec))}>{tr("Máx", "Max")}: {show(limit)}</button>
          </div>
          <div className="row">
            <input id={`in-${label}`} className="amount sm" inputMode="decimal" placeholder={zero()} value={input} onChange={(e) => setInput(e.target.value)} autoComplete="off" />
            <span className="muted">{label}</span>
          </div>
          <div className="row gap">
            <button type="button" className="btn ghost" onClick={() => { setMode("none"); setInput(""); }}>{tr("Cancelar", "Cancel")}</button>
            <button type="button" className="btn primary grow" disabled={!amount || !!err || busy} onClick={() => run(mode)}>
              {busy ? tr("Confirmando…", "Confirming…") : err ?? (mode === "stake" ? tr("Colocar em stake", "Stake") : tr("Retirar do stake", "Unstake"))}
            </button>
          </div>
          {mode === "stake" && !view?.position && <p className="note">{tr("Primeiro stake: cria sua conta de posição (custa ~0,0016 SOL de aluguel, que não volta).", "First stake: creates your position account (costs ~0.0016 SOL in rent, not refunded).")}</p>}
          {mode === "unstake" && <p className="note">{tr("Sem prazo nem multa. Retirar não resgata as recompensas: elas continuam em Para resgatar.", "No lock-up or penalty. Unstaking doesn't claim your rewards: they stay in To claim.")}</p>}
        </div>
      )}
    </article>
  );
}
