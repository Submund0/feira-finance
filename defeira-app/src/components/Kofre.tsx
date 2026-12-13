import { useMemo, useState } from "react";
import { PublicKey } from "@solana/web3.js";
import { useWalletModal } from "@solana/wallet-adapter";
import type { FeiraConfig } from "../lib/config";
import type { useFeira, TxResult } from "../lib/useFeira";
import { useKofre, KOFRE_SYMS } from "../lib/useKofre";
import type { KSym, KofreView } from "../lib/useKofre";
import * as K from "../lib/kofre";
import { fmt, parseAmount, short, fmtInput, zero } from "../lib/format";
import { TokenPill, Term } from "./ui";
import { G } from "../lib/glossary";
import { RulesCard } from "./Rules";
import { loc, tr } from "../lib/i18n";

interface Props { cfg: FeiraConfig; feira: ReturnType<typeof useFeira>; onTx: (label: string, r: TxResult) => void }
type Kofre = ReturnType<typeof useKofre>;

const explorer = (cfg: FeiraConfig, addr: string) =>
  `https://explorer.solana.com/address/${addr}?cluster=${cfg.cluster === "custom" ? "devnet" : cfg.cluster}`;

export function KofrePage({ cfg, feira, onTx }: Props) {
  const k = useKofre(cfg, feira);
  const { setVisible } = useWalletModal();
  const [restoring, setRestoring] = useState(false);

  let main;
  if (!k.enabled) {
    main = (
      <article className="card">
        <h2 className="h-card">{tr("O Cofre ainda não foi publicado nesta rede", "The Cofre is not deployed on this network yet")}</h2>
        <p className="note">{tr("O contrato está pronto e testado. Assim que ele for publicado na devnet, esta página passa a funcionar.", "The program is ready and tested. Once it is deployed on devnet, this page will work.")}</p>
      </article>
    );
  } else if (!feira.owner) {
    main = (
      <article className="card">
        <h2 className="h-card">{tr("Seu cofre pós-quântico", "Your post-quantum vault")}</h2>
        <p className="note">{tr("Guarde USDC ou BRS num cofre resistente a computador quântico. Conecte a carteira para começar.", "Keep USDC or BRS in a quantum-resistant vault. Connect your wallet to get started.")}</p>
        <button type="button" className="btn primary big" onClick={() => setVisible(true)}>{tr("Conectar carteira", "Connect wallet")}</button>
      </article>
    );
  } else if (!k.seed) {
    main = restoring
      ? <Restore onCancel={() => setRestoring(false)} onRestore={(s) => { k.activate(s); setRestoring(false); }} />
      : (
        <article className="card">
          <h2 className="h-card">{tr("Crie seu cofre", "Create your vault")}</h2>
          <p className="note">{tr("É de graça e leva um segundo. Para tirar dinheiro, o cofre usa uma chave própria, guardada neste navegador, e não a da sua carteira. Em outro navegador ou aparelho, você vai precisar das 24 palavras.", "It's free and takes a second. To withdraw, the vault uses its own key, stored in this browser, not your wallet's key. In another browser or device, you'll need the 24 words.")}</p>
          <button type="button" className="btn primary big" onClick={k.create}>{tr("Criar meu cofre", "Create my vault")}</button>
          <button type="button" className="link-btn" onClick={() => setRestoring(true)}>{tr("Já tenho as 24 palavras de um cofre", "I already have the 24 words of a vault")}</button>
        </article>
      );
  } else {
    main = <Vault cfg={cfg} feira={feira} k={k} onTx={onTx} />;
  }

  return (
    <div className="kofre-grid">
      <div className="kofre-main">{main}</div>
      <div className="k-side">
        <HowItWorks />
        <RulesCard cfg={cfg} />
      </div>
    </div>
  );
}

/** As 24 palavras: pedidas uma vez, antes do primeiro depósito (é quando passam a valer dinheiro). */
function Backup({ seed, onDone, onCancel }: { seed: Uint8Array; onDone: () => void; onCancel: () => void }) {
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const words = useMemo(() => K.seedToWords(seed), [seed]);
  const text = words.map((w, i) => `${i + 1}. ${w}`).join("\n");
  const copy = async () => { try { await navigator.clipboard.writeText(words.join(" ")); setCopied(true); } catch { setCopied(false); } };
  const download = () => {
    const body = tr(`Cofre da Feira Finance (devnet): suas 24 palavras\n\n${text}\n\nQuem tiver estas palavras tira o dinheiro do cofre. Sem elas, ninguém recupera, nem a Feira.\nCriado em: ${new Date().toLocaleString(loc())}\n`, `Feira Finance Cofre (devnet): your 24 words\n\n${text}\n\nWhoever has these words can withdraw the vault's money. Without them, nobody can recover it, not even Feira.\nCreated: ${new Date().toLocaleString(loc())}\n`);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([body], { type: "text/plain" }));
    a.download = "cofre-24-palavras.txt";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  return (
    <div className="panel">
      <h3 className="h-token k-backup-h">{tr("Antes de guardar: anote suas 24 palavras", "Before saving: write down your 24 words")}</h3>
      <p className="note k-warn" role="note">{tr("Elas são a chave do cofre. Se você trocar de aparelho ou limpar o navegador, é com elas que o dinheiro volta. Ninguém mais tem uma cópia, nem a Feira. Sem elas, o dinheiro fica preso para sempre. Anote no papel; não tire print nem guarde em nuvem ou mensagem. Elas não são a frase da sua Phantom.", "They are the vault's key. If you switch devices or clear your browser, they are how your money comes back. Nobody else has a copy, not even Feira. Without them, the money is locked forever. Write them on paper; no screenshots, cloud or messages. They are not your Phantom phrase.")}</p>
      <ol className="words" aria-label={tr("As 24 palavras do cofre", "The vault's 24 words")}>{words.map((w, i) => <li key={i}>{w}</li>)}</ol>
      <div className="row gap flexwrap">
        <button type="button" className="btn secondary" onClick={copy}>{copied ? tr("Copiadas", "Copied") : tr("Copiar", "Copy")}</button>
        <button type="button" className="btn secondary" onClick={download}>{tr("Baixar arquivo", "Download file")}</button>
      </div>
      <label className="check">
        <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
        <span>{tr("Anotei as 24 palavras num lugar seguro", "I wrote the 24 words down somewhere safe")}</span>
      </label>
      <div className="row gap">
        <button type="button" className="btn ghost" onClick={onCancel}>{tr("Voltar", "Back")}</button>
        <button type="button" className="btn primary grow" disabled={!saved} onClick={onDone}>{tr("Continuar", "Continue")}</button>
      </div>
    </div>
  );
}

function Restore({ onRestore, onCancel }: { onRestore: (s: Uint8Array) => void; onCancel: () => void }) {
  const [text, setText] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const go = () => { try { onRestore(K.seedFromInput(text)); } catch (e) { setErr(e instanceof Error ? e.message : String(e)); } };
  return (
    <article className="card">
      <h2 className="h-card">{tr("Abrir um cofre que já existe", "Open an existing vault")}</h2>
      <label htmlFor="k-restore" className="muted small">{tr("Suas 24 palavras, na ordem", "Your 24 words, in order")}</label>
      <textarea id="k-restore" className="input" rows={4} value={text} spellCheck={false} autoComplete="off" autoCapitalize="none"
        placeholder={tr("palavra1 palavra2 palavra3 …", "word1 word2 word3 …")} onChange={(e) => { setText(e.target.value); setErr(null); }} />
      <p className="note k-warn" role="note">{tr("Digite as palavras só aqui, no site oficial da Feira. Ninguém da Feira vai pedir estas palavras. Não use a frase da Phantom.", "Type the words only here, on Feira's official site. Nobody from Feira will ask for these words. Don't use your Phantom phrase.")}</p>
      {err && <p className="note warn" role="alert">{err}</p>}
      <div className="row gap">
        <button type="button" className="btn ghost" onClick={onCancel}>{tr("Voltar", "Back")}</button>
        <button type="button" className="btn primary grow" disabled={!text.trim()} onClick={go}>{tr("Abrir cofre", "Open vault")}</button>
      </div>
    </article>
  );
}

function Vault({ cfg, feira, k, onTx }: { cfg: FeiraConfig; feira: ReturnType<typeof useFeira>; k: Kofre; onTx: Props["onTx"] }) {
  const [sym, setSym] = useState<KSym>("USDC");
  const v = k.views.find((x) => x.sym === sym) ?? null;

  return (
    <article className="card kofre-card" aria-labelledby="k-title">
      <div className="row between">
        <h2 id="k-title" className="h-card">{tr("Seu cofre", "Your vault")}</h2>
        <span className="pq-badge" title={tr("Só abre com uma assinatura de hash (Winternitz sobre SHA-256)", "Only opens with a hash-based signature (Winternitz over SHA-256)")}>{tr("Resistente a quântico", "Quantum-resistant")}</span>
      </div>
      <div className="tabs" role="tablist" aria-label={tr("Token do cofre", "Vault token")}>
        {KOFRE_SYMS.filter((s) => cfg.tokens[s]).map((s) => (
          <button key={s} type="button" role="tab" aria-selected={sym === s} className={`tab${sym === s ? " on" : ""}`} onClick={() => setSym(s)}>{s}</button>
        ))}
      </div>

      {!v || v.balance === null || k.discovering ? (
        <p className="note" role="status">{k.discovering ? tr("Procurando seu cofre na rede…", "Looking for your vault on the network…") : tr("Carregando…", "Loading…")}</p>
      ) : (
        <>
          <div className="k-balance">
            <span className="muted small">{tr("No cofre", "In the vault")}</span>
            <strong>{fmt(v.balance, v.decimals, 2)} <span className="muted">{v.sym}</span></strong>
          </div>
          {v.pending
            ? <Pending v={v} busy={k.busy === v.sym} onSend={async () => onTx(`${tr("Saque do cofre", "Vault withdrawal")}: ${fmt(BigInt(v.pending!.amount), v.decimals)} ${v.sym}`, await k.sendPending(v.sym))} />
            : <Actions key={v.sym} feira={feira} k={k} v={v} onTx={onTx} />}
        </>
      )}
      <More cfg={cfg} k={k} v={v} />
    </article>
  );
}

function Pending({ v, busy, onSend }: { v: KofreView; busy: boolean; onSend: () => void }) {
  const p = v.pending!;
  return (
    <div className="banner k-pending" role="status">
      <p><strong>{tr(`Seu saque de ${fmt(BigInt(p.amount), v.decimals)} ${v.sym} está a caminho.`, `Your withdrawal of ${fmt(BigInt(p.amount), v.decimals)} ${v.sym} is on its way.`)}</strong> {tr("O app tenta de novo sozinho; se demorar, toque abaixo. Até ele confirmar, guardar e tirar deste token ficam pausados.", "The app retries on its own; if it takes a while, tap below. Until it confirms, saving and withdrawing this token are paused.")}</p>
      <button type="button" className="btn primary" disabled={busy} onClick={onSend}>{busy ? tr("Enviando…", "Sending…") : tr("Tentar de novo", "Try again")}</button>
    </div>
  );
}

function Actions({ feira, k, v, onTx }: { feira: ReturnType<typeof useFeira>; k: Kofre; v: KofreView; onTx: Props["onTx"] }) {
  const [mode, setMode] = useState<"in" | "out">("in");
  const [input, setInput] = useState("");
  const [other, setOther] = useState(false);
  const [dstText, setDstText] = useState("");
  const [step, setStep] = useState<"form" | "backup" | "review">("form");
  const busy = k.busy === v.sym;
  const wallet = feira.data.bal[v.sym] ?? 0n;
  const limit = mode === "in" ? wallet : v.balance ?? 0n;
  const amount = parseAmount(input, v.decimals);
  const dstOwner = useMemo(() => {
    if (!other) return feira.owner;
    try { return new PublicKey(dstText.trim()); } catch { return null; }
  }, [other, dstText, feira.owner]);
  const err = !amount ? null
    : amount > limit ? (mode === "in" ? tr(`Saldo de ${v.sym} insuficiente na carteira`, `Not enough ${v.sym} in your wallet`) : tr("Mais do que tem no cofre", "More than you have in the vault"))
    : mode === "out" && !dstOwner ? tr("Endereço de destino inválido", "Invalid destination address") : null;

  async function deposit() {
    if (!amount) return;
    const r = await k.deposit(v.sym, amount);
    onTx(`${tr("Guardado no cofre", "Saved in vault")}: ${fmt(amount, v.decimals)} ${v.sym}`, r);
    if (r.ok) setInput("");
  }
  async function withdraw() {
    if (!amount || !dstOwner) return;
    const r = await k.withdraw(v.sym, amount, dstOwner);
    onTx(`${other ? tr("Enviado do cofre", "Sent from vault") : tr("Tirado do cofre", "Withdrawn from vault")}: ${fmt(amount, v.decimals)} ${v.sym}`, r);
    if (r.ok) { setInput(""); setStep("form"); setOther(false); setDstText(""); }
  }
  function primary() {
    if (mode === "in") return k.backedUp ? deposit() : setStep("backup");
    return other ? setStep("review") : withdraw();
  }

  if (step === "backup" && k.seed) {
    return <Backup seed={k.seed} onCancel={() => setStep("form")} onDone={() => { k.confirmBackup(); setStep("form"); deposit(); }} />;
  }
  if (step === "review" && amount && dstOwner) {
    return (
      <div className="panel">
        <h3 className="h-token">{tr("Enviar para outra carteira?", "Send to another wallet?")}</h3>
        <dl className="kv">
          <dt>{tr("Valor", "Amount")}</dt><dd><strong>{fmt(amount, v.decimals)} {v.sym}</strong></dd>
          <dt>{tr("Para", "To")}</dt><dd>{short(dstOwner.toBase58())}</dd>
        </dl>
        <p className="note">{tr("Confira o endereço: depois de enviado, não dá para desfazer.", "Double-check the address: once sent, it can't be undone.")}</p>
        <div className="row gap">
          <button type="button" className="btn ghost" disabled={busy} onClick={() => setStep("form")}>{tr("Voltar", "Back")}</button>
          <button type="button" className="btn primary grow" disabled={busy} onClick={withdraw}>{busy ? tr("Enviando…", "Sending…") : tr("Enviar", "Send")}</button>
        </div>
      </div>
    );
  }

  const label = mode === "in" ? tr("Guardar no cofre", "Save in vault") : amount ? tr(`Tirar ${fmt(amount, v.decimals)} ${v.sym}`, `Withdraw ${fmt(amount, v.decimals)} ${v.sym}`) : tr("Tirar do cofre", "Withdraw from vault");
  return (
    <div className="panel">
      <div className="seg k-seg" role="tablist" aria-label={tr("Guardar ou tirar", "Save or withdraw")}>
        <button type="button" role="tab" aria-selected={mode === "in"} className={mode === "in" ? "on" : ""} onClick={() => { setMode("in"); setInput(""); }}>{tr("Guardar", "Save")}</button>
        <button type="button" role="tab" aria-selected={mode === "out"} className={mode === "out" ? "on" : ""} onClick={() => { setMode("out"); setInput(""); }} disabled={!v.balance}>{tr("Tirar", "Withdraw")}</button>
      </div>
      <div className="field">
        <div className="row between muted small">
          <label htmlFor="k-amount">{mode === "in" ? tr("Quanto guardar?", "How much to save?") : tr("Quanto tirar?", "How much to withdraw?")}</label>
          <button type="button" className="link-btn" onClick={() => setInput(fmtInput(limit, v.decimals, v.decimals))}>
            {mode === "in" ? tr("Na carteira", "In wallet") : tr("No cofre", "In vault")}: {fmt(limit, v.decimals, 2)}
          </button>
        </div>
        <div className="row">
          <input id="k-amount" className="amount sm" inputMode="decimal" placeholder={zero()} value={input} autoComplete="off" onChange={(e) => setInput(e.target.value)} />
          <TokenPill symbol={v.sym} />
        </div>
      </div>
      {mode === "out" && (
        <div className="k-dst">
          {!other
            ? <p className="note">{tr("Volta para a sua carteira.", "Goes back to your wallet.")} <button type="button" className="link-btn" onClick={() => setOther(true)}>{tr("Enviar para outra", "Send to another")}</button></p>
            : <>
                <label htmlFor="k-dst" className="muted small">{tr("Carteira de destino", "Destination wallet")}</label>
                <input id="k-dst" className="input mono" value={dstText} spellCheck={false} autoComplete="off" placeholder={tr("Endereço Solana", "Solana address")} onChange={(e) => setDstText(e.target.value)} />
                <button type="button" className="link-btn" onClick={() => { setOther(false); setDstText(""); }}>{tr("Voltar para a minha carteira", "Back to my wallet")}</button>
              </>}
        </div>
      )}
      <button type="button" className="btn primary big" disabled={!amount || !!err || busy} onClick={primary}>
        {busy ? (mode === "in" ? tr("Confirmando…", "Confirming…") : tr("Tirando…", "Withdrawing…")) : err ?? label}
      </button>
      <p className="note">{mode === "in" ? tr("A carteira pede uma aprovação, como num envio comum.", "Your wallet asks for one approval, like a normal transfer.") : tr("Normalmente sem taxa e sem abrir a carteira: a Feira paga o envio. Se o servidor estiver fora, a carteira pede aprovação.", "Usually no fee and no wallet popup: Feira pays for the transaction. If the server is down, your wallet asks for approval.")}</p>
    </div>
  );
}

/** Opções que quase ninguém precisa no dia a dia. */
function More({ cfg, k, v }: { cfg: FeiraConfig; k: Kofre; v: KofreView | null }) {
  const [showWords, setShowWords] = useState(false);
  const [confirmForget, setConfirmForget] = useState(false);
  return (
    <details className="k-details">
      <summary>{tr("Mais opções", "More options")}</summary>
      <div className="row gap flexwrap">
        <button type="button" className="btn ghost sm" onClick={() => setShowWords((x) => !x)} title={tr("Confira se ninguém está vendo e se a tela não está sendo compartilhada.", "Make sure nobody is watching and your screen isn't being shared.")}>{showWords ? tr("Esconder as 24 palavras", "Hide the 24 words") : tr("Ver as 24 palavras", "Show the 24 words")}</button>
        {!confirmForget
          ? <button type="button" className="btn ghost sm" onClick={() => setConfirmForget(true)}>{tr("Tirar o cofre deste navegador", "Remove the vault from this browser")}</button>
          : <>
              <span className="note k-warn">{tr("Sem as 24 palavras anotadas, o dinheiro do cofre fica preso para sempre.", "Without the 24 words written down, the money in the vault is locked forever.")}</span>
              <button type="button" className="btn down sm" onClick={() => { k.forget(); setConfirmForget(false); }}>{tr("Tirar mesmo assim", "Remove anyway")}</button>
              <button type="button" className="btn ghost sm" onClick={() => setConfirmForget(false)}>{tr("Cancelar", "Cancel")}</button>
            </>}
      </div>
      {showWords && k.seed && <p className="note k-warn" role="note">{tr("Confira se ninguém está vendo e se a tela não está sendo compartilhada.", "Make sure nobody is watching and your screen isn't being shared.")}</p>}
      {showWords && k.seed && <ol className="words">{K.seedToWords(k.seed).map((w, i) => <li key={i}>{w}</li>)}</ol>}
      <dl className="kv small">
        {v && <><dt>{tr("Conta do cofre", "Vault account")}</dt><dd><a href={explorer(cfg, v.vaultAta.toBase58())} target="_blank" rel="noreferrer">{short(v.vaultAta.toBase58())}</a> · nº {v.head}</dd></>}
        <dt>{tr("Programa", "Program")}</dt><dd><a href={explorer(cfg, k.programId!.toBase58())} target="_blank" rel="noreferrer">{short(k.programId!.toBase58())}</a></dd>
        <dt>{tr("Impressão da chave", "Key fingerprint")}</dt><dd><code>{k.tag}</code></dd>
      </dl>
      <p className="note">{tr("A cada saque o dinheiro que sobra passa sozinho para um cofre novo, com chave nova: é assim que a assinatura de uso único continua segura.", "After each withdrawal the remaining money moves on its own to a new vault with a new key: that's how the one-time signature stays safe.")}</p>
    </details>
  );
}

function HowItWorks() {
  return (
    <aside className="card k-how" aria-labelledby="k-how">
      <h2 id="k-how" className="h-card">{tr("Por que resiste a computador quântico", "Why it resists quantum computers")}</h2>
      <ol className="k-steps">
        <li>{tr("As carteiras de hoje usam um tipo de assinatura que ", "Today's wallets use a type of signature that ")}<strong>{tr("um computador quântico grande consegue quebrar", "a large quantum computer can break")}</strong>.</li>
        <li>{tr("O Cofre só abre com uma ", "The Cofre only opens with a ")}<strong><Term tip={G.winternitz()}>{tr("assinatura feita de hashes", "hash-based signature")}</Term></strong>{tr(", que continua segura contra ele. A sua carteira só aprova o depósito.", ", which stays safe against it. Your wallet only approves the deposit.")}</li>
        <li>{tr("O ", "The ")}<strong>{tr("contrato confere a assinatura na própria rede", "program verifies the signature on-chain")}</strong> {tr("antes de liberar qualquer centavo.", "before releasing a single cent.")}</li>
      </ol>
      <details className="k-details">
        <summary>{tr("Detalhes técnicos", "Technical details")}</summary>
        <dl className="kv small">
          <dt>{tr("Assinatura", "Signature")}</dt><dd><Term tip={G.winternitz()}>Winternitz</Term> {tr("(w = 256) sobre SHA-256, 624 bytes", "(w = 256) over SHA-256, 624 bytes")}</dd>
          <dt>{tr("Contrato", "Program")}</dt><dd>{tr("Lean 4, 5,8 KB, ~310 mil CU por saque", "Lean 4, 5.8 KB, ~310k CU per withdrawal")}</dd>
          <dt>{tr("Provado em Lean", "Proved in Lean")}</dt><dd>{tr("no modelo matemático (não no código compilado): falsificar andando para a frente nas correntes exigiria inverter o SHA-256, o trabalho tem teto e valor + troco = saldo", "in the mathematical model (not the compiled code): forging by walking the chains forward would require inverting SHA-256, work is capped and amount + change = balance")}</dd>
          <dt>{tr("Segurança", "Security")}</dt><dd>{tr("192 bits; ~96 contra quântico (Grover). A quebra do Ed25519 (Shor) não afeta", "192 bits; ~96 against quantum (Grover). Breaking Ed25519 (Shor) doesn't affect it")}</dd>
        </dl>
        <p className="note">{tr("Protótipo na devnet, sem auditoria externa. Protege o que está dentro do cofre; o resto da carteira continua Ed25519.", "Devnet prototype, no external audit. It protects what's inside the vault; the rest of your wallet is still Ed25519.")}</p>
      </details>
    </aside>
  );
}
