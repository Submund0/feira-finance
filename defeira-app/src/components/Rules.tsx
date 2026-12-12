import { useEffect, useMemo, useState } from "react";
import { useConnection } from "@solana/wallet-adapter-react";
import { PublicKey } from "@solana/web3.js";
import type { FeiraConfig } from "../lib/config";
import { LOADER_V3 } from "../lib/guardiao";
import { tr } from "../lib/i18n";

type Kind = "guardiao" | "chave" | "travado" | "?";
const LABEL = (): Record<Kind, string> => ({ guardiao: tr("Guardião · pós-quântico", "Guardião · post-quantum"), chave: tr("Chave comum", "Regular key"), travado: tr("Travado para sempre", "Locked forever"), "?": "—" });

/**
 * "Quem pode mudar as regras?": lê na rede, ao vivo, a chave-mestra (autoridade de atualização) de cada
 * contrato da Feira. Guardião = só troca o código com assinatura pós-quântica; chave comum = Ed25519.
 */
export function RulesCard({ cfg }: { cfg: FeiraConfig }) {
  const { connection } = useConnection();
  const list = useMemo(() => {
    const out: [string, PublicKey][] = [];
    if (cfg.kofre) out.push(["Cofre", cfg.kofre.programId]);
    if (cfg.guardiao) out.push(["Guardião", cfg.guardiao.programId]);
    if (cfg.pools[0]) out.push(["Pools", cfg.pools[0].keys.programId]);
    const st = Object.values(cfg.stake)[0];
    if (st) out.push(["Stake", st.programId]);
    if (cfg.perps) out.push(["Trade (long/short)", cfg.perps.keys.programId]);
    if (cfg.spot?.assets[0]) out.push([tr("Swap de ações", "Stock swap"), cfg.spot.assets[0].keys.programId]);
    return out;
  }, [cfg]);
  const [kinds, setKinds] = useState<Kind[] | null>(null);

  useEffect(() => {
    let stop = false;
    (async () => {
      const progs = await connection.getMultipleAccountsInfo(list.map(([, p]) => p), "confirmed");
      // conta do programa (instalador v3): tag 2 + endereço da ProgramData
      const pds = progs.map((a) => (a && a.owner.equals(LOADER_V3) && a.data.length >= 36 && a.data[0] === 2 ? new PublicKey(a.data.subarray(4, 36)) : null));
      const want = pds.filter((x): x is PublicKey => !!x);
      const infos = want.length ? await connection.getMultipleAccountsInfo(want, { commitment: "confirmed", dataSlice: { offset: 0, length: 45 } }) : [];
      const byPd = new Map(want.map((k, i) => [k.toBase58(), infos[i]]));
      const out = pds.map((pd): Kind => {
        const info = pd && byPd.get(pd.toBase58());
        if (!info || info.data.length < 13) return "?";
        if (info.data[12] !== 1) return "travado";
        const who = new PublicKey(info.data.subarray(13, 45));
        return cfg.guardiao && who.equals(cfg.guardiao.authority) ? "guardiao" : "chave";
      });
      if (!stop) setKinds(out);
    })().catch(() => { if (!stop) setKinds(list.map(() => "?")); });
    return () => { stop = true; };
  }, [connection, list, cfg.guardiao]);

  const cluster = cfg.cluster === "custom" ? "devnet" : cfg.cluster;
  return (
    <aside className="card k-rules" aria-labelledby="k-rules">
      <h2 id="k-rules" className="h-card">{tr("Quem pode mudar as regras?", "Who can change the rules?")}</h2>
      <p className="note">{tr("Cada contrato tem uma chave-mestra que pode trocar o código dele. Isto é lido agora, na rede.", "Each program has a master key that can replace its code. This is read live from the network.")}</p>
      <ul className="rules">
        {list.map(([name, p], i) => {
          const k = kinds?.[i] ?? "?";
          return (
            <li key={name}>
              <a href={`https://explorer.solana.com/address/${p.toBase58()}?cluster=${cluster}`} target="_blank" rel="noreferrer">{name}</a>
              <span className={`st ${k}`}>{kinds ? LABEL()[k] : "…"}</span>
            </li>
          );
        })}
      </ul>
      <p className="note">
        <strong>Guardião:</strong> {tr("o código só muda com uma assinatura pós-quântica, e o Guardião governa a si mesmo. Quem guarda a semente do Guardião (a equipe da Feira) ainda pode trocar o código, sem aviso prévio.", "code only changes with a post-quantum signature, and the Guardião governs itself. Whoever holds the Guardião's seed (the Feira team) can still replace the code, with no advance notice.")}{" "}
        {kinds?.includes("chave")
          ? <><strong>{tr("Chave comum", "Regular key")}:</strong> {tr("a carteira de deploy (Ed25519), como na maioria dos protocolos. Na devnet ela fica nos contratos que ainda podem receber correções; antes da mainnet, todos passam para o Guardião.", "the deploy wallet (Ed25519), as in most protocols. On devnet it stays on programs that may still get fixes; before mainnet, all move to the Guardião.")}</>
          : kinds && kinds.every((k) => k === "guardiao")
            ? <>{tr("Nem a carteira de deploy consegue trocar o código de nenhum contrato. As chaves de operação (o oráculo, o admin do long/short, o admin dos balcões de ações e o admin do stake) continuam comuns.", "Not even the deploy wallet can replace the code of any program. Operating keys (the oracle, the long/short admin, the stock desks' admin and the staking admin) are still regular keys.")}</>
            : null}
      </p>
      <p className="note">{tr("Os Prediction Markets usam o programa da PREDICT, que não é da Feira e não aparece nesta lista.", "Prediction Markets use PREDICT's program, which isn't Feira's and isn't in this list.")}</p>
    </aside>
  );
}
