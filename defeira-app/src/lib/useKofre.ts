/**
 * Estado do Kofre no navegador: a frase (semente) do cofre, qual chave está ativa em cada token e o
 * saque assinado que ainda não confirmou. A regra de ouro (uma chave assina uma vez só) mora aqui:
 *   1. o plano do saque é salvo no localStorage ANTES de ir para o servidor, a carteira ou a rede;
 *   2. enquanto ele não confirmar, só se reenvia o mesmo plano (mesmos bytes), e o app tenta sozinho;
 *   3. só depois de confirmado a chave avança para a próxima.
 * O saque vai primeiro pelo servidor (/api/kofre), que paga a taxa: nada de abrir a carteira. Se o
 * servidor estiver fora, a carteira paga. Ao restaurar a frase em outro aparelho, o histórico da rede
 * mostra se a chave atual já assinou algo.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter";
import { ComputeBudgetProgram, PublicKey, Transaction } from "@solana/web3.js";
import { toJson } from "./json";
import type { Blockhash, TransactionInstruction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction } from "./token";
import * as K from "./kofre";
import type { FeiraConfig, Sym } from "./config";
import type { useFeira, TxResult } from "./useFeira";
import { tr } from "./i18n";

export type KSym = Extract<Sym, "USDC" | "BRS">;
export const KOFRE_SYMS: KSym[] = ["USDC", "BRS"];

interface TokenState { head: number; pending?: K.SavedPlan; lastIters?: number }
/** backedUp: a pessoa confirmou que anotou as 24 palavras (pedido só antes do primeiro depósito). */
interface Stored { seed: string; tokens: Record<string, TokenState>; backedUp?: boolean }

export interface KofreView {
  sym: KSym; mint: PublicKey; program: PublicKey; decimals: number;
  head: number; vaultAta: PublicKey; balance: bigint | null; pending: K.SavedPlan | null; lastIters?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function readStore(key: string): Stored | null {
  try { const s = localStorage.getItem(key); return s ? (JSON.parse(s) as Stored) : null; } catch { return null; }
}
function writeStore(key: string, v: Stored | null) {
  try { if (v) localStorage.setItem(key, toJson(v)); else localStorage.removeItem(key); } catch { /* sem armazenamento: segue só na memória */ }
}

/** Erros do Kofre e da rede em português. */
export function explainKofre(msg: string): string {
  if (/User rejected|rejected the request/i.test(msg)) return tr("Você cancelou na carteira. O saque continua guardado: use \"Tentar de novo\" quando quiser.", "You cancelled in the wallet. The withdrawal is still saved: use \"Try again\" whenever you want.");
  if (/Unexpected error/i.test(msg)) return tr("A carteira falhou ao enviar (erro interno da Phantom). Tente de novo.", "The wallet failed to send (internal Phantom error). Try again.");
  if (/custom program error: 0x1\b/i.test(msg)) return tr("Contas repetidas no saque.", "Repeated accounts in the withdrawal.");
  if (/custom program error: 0x2\b/i.test(msg)) return tr("A assinatura passou do teto de trabalho do contrato.", "The signature exceeded the program's work limit.");
  if (/custom program error: 0x3\b/i.test(msg)) return tr("A assinatura não confere com este cofre (frase diferente?).", "The signature doesn't match this vault (different phrase?).");
  if (/custom program error: 0x4\b/i.test(msg)) return tr("A rede recusou o cálculo de hash. Tente de novo.", "The network rejected the hash computation. Try again.");
  if (/arithmetic overflow|ArithmeticOverflow/i.test(msg)) return tr("O cofre não tem saldo para esse valor (o saque talvez já tenha sido feito).", "The vault doesn't have enough for this amount (the withdrawal may already be done).");
  if (/insufficient (funds|lamports)|0x1\b/i.test(msg)) return tr("Saldo insuficiente (deixe um pouco de SOL para as taxas).", "Insufficient balance (keep a little SOL for fees).");
  if (/blockhash|expired|expirou/i.test(msg)) return tr("A rede demorou para confirmar. Tente de novo: é o mesmo saque, sem risco.", "The network took too long to confirm. Try again: it's the same withdrawal, no risk.");
  if (/too large/i.test(msg)) return tr("Transação grande demais para a rede.", "Transaction too large for the network.");
  return msg.length > 180 ? msg.slice(0, 180) + "…" : msg;
}

export function useKofre(cfg: FeiraConfig, feira: ReturnType<typeof useFeira>) {
  const { connection } = useConnection();
  const wallet = useWallet();
  const programId = cfg.kofre?.programId ?? null;
  const storeKey = programId ? `defeira-kofre:${programId.toBase58()}` : "";
  const [stored, setStored] = useState<Stored | null>(() => (storeKey ? readStore(storeKey) : null));
  const storedRef = useRef(stored);
  storedRef.current = stored;
  const [balances, setBalances] = useState<Record<string, bigint | null>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const autoTried = useRef(new Set<string>());
  const sendPendingRef = useRef<((sym: KSym, opts?: { auto?: boolean }) => Promise<TxResult>) | null>(null);
  const [discovering, setDiscovering] = useState(false);

  // a identidade da semente só muda quando a frase muda (não a cada atualização do estado salvo)
  const seedHex = stored?.seed ?? null;
  const seed = useMemo(() => (seedHex ? K.seedFromHex(seedHex) : null), [seedHex]);
  const decKey = KOFRE_SYMS.map((s) => feira.data.decimals[s] ?? 6).join(",");
  const tokens = useMemo(() => {
    const decs = decKey.split(",").map(Number);
    return KOFRE_SYMS.flatMap((sym, i) => {
      const t = cfg.tokens[sym];
      return t ? [{ sym, mint: t.mint, program: t.program, decimals: decs[i] }] : [];
    });
  }, [cfg, decKey]);
  const [retry, setRetry] = useState(0);

  const save = useCallback((next: Stored | null) => {
    storedRef.current = next;
    setStored(next);
    if (storeKey) writeStore(storeKey, next);
  }, [storeKey]);
  const patchToken = useCallback((mint: PublicKey, f: (t: TokenState) => TokenState) => {
    const cur = storedRef.current;
    if (!cur) return;
    const k = mint.toBase58();
    save({ ...cur, tokens: { ...cur.tokens, [k]: f(cur.tokens[k] ?? { head: 0 }) } });
  }, [save]);

  /** Avança a chave só uma vez por saque: só se o plano pendente é da chave atual (o envio e a checagem
   *  periódica podem perceber a confirmação ao mesmo tempo). */
  const markLanded = useCallback((mint: PublicKey, index: number) => {
    patchToken(mint, (x) => (x.pending && x.pending.index === index && x.head === index ? { head: index + 1, lastIters: x.pending.iters } : x));
  }, [patchToken]);

  const vault = useCallback((mint: PublicKey, program: PublicKey, index: number) =>
    K.vaultOf(programId!, seed!, mint, index, program), [programId, seed]);

  /**
   * Procura no histórico da conta do cofre nº `index` um saque desta frase (assinado por esta chave).
   * Devolve o plano (para reenviar os mesmos bytes) e se ele já confirmou.
   */
  const findSigned = useCallback(async (mint: PublicKey, program: PublicKey, index: number) => {
    const v = vault(mint, program, index);
    const sigs = await connection.getSignaturesForAddress(v.ata, { limit: 25 }, "confirmed");
    if (!sigs.length) return null;
    const txs = await connection.getTransactions(sigs.map((s) => s.signature), { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
    let found: { plan: K.SavedPlan; landed: boolean } | null = null;
    for (let i = 0; i < txs.length; i++) {
      const tx = txs[i];
      if (!tx) continue;
      const msg = tx.transaction.message;
      const keys = msg.staticAccountKeys;
      for (const ix of msg.compiledInstructions) {
        if (!keys[ix.programIdIndex]?.equals(programId!)) continue;
        const data = Uint8Array.from(ix.data);
        const ixKeys = ix.accountKeyIndexes.map((j) => keys[j]).filter(Boolean);
        const rec = K.recoverPlan({ programId: programId!, seed: seed!, mint, index, data, keys: ixKeys });
        if (!rec?.genuine) continue;
        const landed = !tx.meta?.err;
        if (found && found.landed && !landed) continue;
        const next = vault(mint, program, index + 1);
        found = {
          landed,
          plan: {
            v: 1, programId: programId!.toBase58(), index, mint: mint.toBase58(), dst: rec.dst.toBase58(),
            amount: rec.amount.toString(), salt: rec.salt.toString(),
            iters: K.itersOf(K.digitsOf(K.messageDigest(programId!, v.root, mint, rec.vaultTok, rec.dst, rec.change, rec.amount, rec.salt))),
            data: Buffer.from(data).toString("base64"), keys: ixKeys.map((k) => k.toBase58()), nextPda: next.pda.toBase58(),
            at: Number(tx.blockTime ?? 0) * 1000, sig: sigs[i].signature,
          },
        };
      }
    }
    return found;
  }, [connection, programId, seed, vault]);

  /** Acha a chave ativa de um token a partir da rede (usado ao restaurar a frase). */
  const discover = useCallback(async (mint: PublicKey, program: PublicKey): Promise<TokenState> => {
    let last = -1;
    for (let base = 0; base < 96; base += 6) {
      const vs = Array.from({ length: 6 }, (_, i) => vault(mint, program, base + i));
      const infos = await connection.getMultipleAccountsInfo(vs.map((v) => v.ata), "confirmed");
      let any = false;
      infos.forEach((inf, i) => { if (inf) { last = base + i; any = true; } });
      if (!any) break;
    }
    let head = Math.max(0, last);
    let pending: K.SavedPlan | undefined;
    // a conta do troco é criada junto com cada saque: a última conta que existe é a chave ativa,
    // a menos que ela mesma já tenha assinado (saque que falhou ou foi feito por outro app)
    for (let guard = 0; guard < 4 && last >= 0; guard++) {
      const f = await findSigned(mint, program, head);
      if (!f) break;
      if (f.landed) { head += 1; continue; }
      pending = f.plan;
      break;
    }
    return { head, pending };
  }, [connection, findSigned, vault]);

  /** Lê os saldos dos cofres ativos e confere se algum saque pendente já confirmou. */
  const refresh = useCallback(async () => {
    const cur = storedRef.current;
    if (!programId || !seed || !cur) return;
    for (const t of tokens) {
      const k = t.mint.toBase58();
      const st = cur.tokens[k];
      if (!st) continue;
      if (st.pending) {
        let landed = false;
        if (st.pending.sig) {
          const s = (await connection.getSignatureStatuses([st.pending.sig], { searchTransactionHistory: true })).value[0];
          landed = !!s && !s.err && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized");
        }
        if (!landed) landed = !!(await findSigned(t.mint, t.program, st.head).catch(() => null))?.landed;
        if (landed) markLanded(t.mint, st.pending.index);
        else if (!autoTried.current.has(st.pending.data)) {
          // saque que ficou pelo caminho: o app reenvia sozinho pelo servidor, uma vez por visita
          autoTried.current.add(st.pending.data);
          setTimeout(() => { sendPendingRef.current?.(t.sym, { auto: true }); }, 0);
        }
      }
    }
    const now = storedRef.current!;
    const atas = tokens.map((t) => vault(t.mint, t.program, now.tokens[t.mint.toBase58()]?.head ?? 0).ata);
    const infos = await connection.getMultipleAccountsInfo(atas, "confirmed");
    const next: Record<string, bigint | null> = {};
    tokens.forEach((t, i) => {
      const inf = infos[i];
      next[t.sym] = inf ? Buffer.from(inf.data).readBigUInt64LE(64) : 0n;
    });
    setBalances(next);
  }, [programId, seed, tokens, connection, findSigned, markLanded, vault]);

  // Primeira vez com esta frase neste navegador: descobre a chave ativa de cada token na rede
  useEffect(() => {
    const cur = storedRef.current;
    if (!programId || !seed || !cur) return;
    const missing = tokens.filter((t) => !cur.tokens[t.mint.toBase58()]);
    if (!missing.length) { setDiscovering(false); refresh().catch(() => {}); return; }
    let stop = false;
    setDiscovering(true);
    (async () => {
      for (const t of missing) {
        const st = await discover(t.mint, t.program);
        if (stop) return;
        patchToken(t.mint, () => st);
      }
      await refresh();
    })().catch(() => { if (!stop) setTimeout(() => setRetry((x) => x + 1), 5000); }).finally(() => { if (!stop) setDiscovering(false); });
    return () => { stop = true; };
  }, [programId, seed, tokens, discover, refresh, patchToken, retry]);

  useEffect(() => {
    if (!seed) return;
    const t = setInterval(() => refresh().catch(() => {}), 20_000);
    return () => clearInterval(t);
  }, [seed, refresh]);

  /** Envia, guarda a assinatura da transação no plano pendente e confirma consultando a rede. */
  const sendTracked = useCallback(async (ixs: TransactionInstruction[], onSig?: (sig: string) => void): Promise<TxResult> => {
    const owner = wallet.publicKey;
    if (!owner || !wallet.sendTransaction) return { ok: false, error: tr("Conecte a carteira primeiro.", "Connect your wallet first.") };
    let sig: string | undefined;
    try {
      const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
      const tx = new Transaction({ feePayer: owner, blockhash, lastValidBlockHeight }).add(...ixs);
      sig = await wallet.sendTransaction(tx, connection, { preflightCommitment: "confirmed" });
      onSig?.(sig);
      const t0 = Date.now();
      while (Date.now() - t0 < 90_000) {
        const s = (await connection.getSignatureStatuses([sig])).value[0];
        if (s?.err) return { ok: false, sig, error: explainKofre(toJson(s.err)) };
        if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) return { ok: true, sig };
        if ((await connection.getBlockHeight("confirmed")) > lastValidBlockHeight) return { ok: false, sig, error: explainKofre("expirou") };
        await sleep(1200);
      }
      return { ok: false, sig, error: explainKofre("expirou") };
    } catch (e: unknown) {
      const m = e instanceof Error ? e.message + " " + String((e as { logs?: string[] }).logs ?? "") : String(e);
      return { ok: false, sig, error: explainKofre(m) };
    }
  }, [connection, wallet]);

  /** Cofre novo: ativa na hora; as 24 palavras só são pedidas antes do primeiro depósito. */
  const create = useCallback(() => save({ seed: K.seedToHex(K.newSeed()), tokens: {}, backedUp: false }), [save]);
  /** Frase restaurada (já anotada por definição). */
  const activate = useCallback((s: Uint8Array) => save({ seed: K.seedToHex(s), tokens: {}, backedUp: true }), [save]);
  const confirmBackup = useCallback(() => { const cur = storedRef.current; if (cur) save({ ...cur, backedUp: true }); }, [save]);
  const forget = useCallback(() => { save(null); setBalances({}); }, [save]);

  const deposit = useCallback(async (sym: KSym, amount: bigint): Promise<TxResult> => {
    const t = tokens.find((x) => x.sym === sym);
    const owner = feira.owner;
    if (!t || !owner || !seed || !programId) return { ok: false, error: tr("Conecte a carteira e ative o cofre.", "Connect your wallet and activate the vault.") };
    const head = storedRef.current?.tokens[t.mint.toBase58()]?.head ?? 0;
    setBusy(sym);
    const r = await feira.send(K.depositIxs({
      programId, seed, mint: t.mint, index: head, tokenProgram: t.program,
      from: getAssociatedTokenAddressSync(t.mint, owner, true, t.program), owner, amount, decimals: t.decimals,
    }));
    setBusy(null);
    await refresh().catch(() => {});
    return r;
  }, [tokens, feira, seed, programId, refresh]);

  /** Manda o plano pelo servidor, que paga a taxa (sem abrir a carteira). */
  const relay = useCallback(async (pend: K.SavedPlan): Promise<{ ok: boolean; sig?: string; error?: string; kind?: string }> => {
    try {
      const r = await fetch(`${import.meta.env.BASE_URL}api/kofre`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ data: pend.data, keys: pend.keys, nextPda: pend.nextPda, dstOwner: pend.dstOwner }),
      });
      const j = await r.json().catch(() => ({} as Record<string, unknown>));
      if (r.ok && j.ok) return { ok: true, sig: String(j.sig) };
      return { ok: false, error: String(j.error ?? `Erro ${r.status}`), kind: String(j.kind ?? "server"), sig: j.sig ? String(j.sig) : undefined };
    } catch {
      return { ok: false, error: tr("Sem conexão com o servidor.", "No connection to the server."), kind: "server" };
    }
  }, []);

  /** O plano pendente já entrou na rede? (pela assinatura da transação ou pelo histórico do cofre) */
  const landedNow = useCallback(async (t: { mint: PublicKey; program: PublicKey }, pend: K.SavedPlan) => {
    if (pend.sig) {
      const s = (await connection.getSignatureStatuses([pend.sig], { searchTransactionHistory: true }).catch(() => null))?.value[0];
      if (s && !s.err && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) return true;
    }
    return !!(await findSigned(t.mint, t.program, pend.index).catch(() => null))?.landed;
  }, [connection, findSigned]);

  /**
   * Envia (ou reenvia) o plano pendente de um token, exatamente com os mesmos bytes: primeiro pelo
   * servidor; se ele estiver fora, pela carteira. Com `auto`, só tenta o servidor (nunca abre a carteira sozinho).
   */
  const sendPending = useCallback(async (sym: KSym, opts: { auto?: boolean } = {}): Promise<TxResult> => {
    const t = tokens.find((x) => x.sym === sym);
    const owner = feira.owner;
    const pend = t && storedRef.current?.tokens[t.mint.toBase58()]?.pending;
    if (!t || !pend) return { ok: false, error: tr("Nada para enviar.", "Nothing to send.") };
    const setSig = (sig: string) => patchToken(t.mint, (x) => (x.pending ? { ...x, pending: { ...x.pending, sig } } : x));
    setBusy(sym);
    try {
      const rv = await relay(pend);
      if (rv.sig) setSig(rv.sig);
      if (rv.ok) { markLanded(t.mint, pend.index); return { ok: true, sig: rv.sig }; }
      if (rv.kind === "tx") return { ok: false, error: rv.error };
      if (await landedNow(t, { ...pend, sig: rv.sig ?? pend.sig })) { markLanded(t.mint, pend.index); return { ok: true, sig: rv.sig ?? pend.sig }; }
      if (opts.auto || !owner) return { ok: false, error: rv.error };

      // servidor fora: a carteira paga a taxa (mesmos bytes)
      const plan = K.loadPlan(pend);
      const [chg, dst] = await connection.getMultipleAccountsInfo([plan.change, plan.dst], "confirmed");
      const creates: TransactionInstruction[] = [];
      if (!chg) creates.push(createAssociatedTokenAccountIdempotentInstruction(owner, plan.change, plan.nextPda, t.mint, t.program));
      if (!dst && pend.dstOwner) creates.push(createAssociatedTokenAccountIdempotentInstruction(owner, plan.dst, new PublicKey(pend.dstOwner), t.mint, t.program));
      const cu = ComputeBudgetProgram.setComputeUnitLimit({ units: K.KOFRE.CU });
      let ixs = [cu, ...creates, plan.ix];
      // web3.js 3: serialize() é assíncrono e recusa (rejeita) transação acima de 1232 bytes
      const fits = await (async () => {
        try { await new Transaction({ feePayer: owner, recentBlockhash: "11111111111111111111111111111111" as Blockhash }).add(...ixs).serialize({ requireAllSignatures: false, verifySignatures: false }); return true; }
        catch { return false; }
      })();
      if (!fits) {
        // contas novas primeiro (não revelam nada), o saque depois
        const pre = await feira.send(creates);
        if (!pre.ok) return pre;
        ixs = [cu, plan.ix];
      }
      const r = await sendTracked(ixs, setSig);
      if (r.ok) markLanded(t.mint, pend.index);
      return r;
    } finally {
      setBusy(null);
      await refresh().catch(() => {});
      await feira.refresh().catch(() => {});
    }
  }, [tokens, feira, connection, relay, landedNow, sendTracked, patchToken, markLanded, refresh]);
  sendPendingRef.current = sendPending;

  /** Novo saque: monta e assina o plano, GUARDA, e só então manda para a carteira e para a rede. */
  const withdraw = useCallback(async (sym: KSym, amount: bigint, dstOwner: PublicKey): Promise<TxResult> => {
    const t = tokens.find((x) => x.sym === sym);
    if (!t || !seed || !programId) return { ok: false, error: tr("Ative o cofre primeiro.", "Activate the vault first.") };
    const st = storedRef.current?.tokens[t.mint.toBase58()];
    if (!st) return { ok: false, error: tr("O cofre ainda está carregando.", "The vault is still loading.") };
    if (st.pending) return { ok: false, error: tr("Já existe um saque assinado esperando confirmação. Envie esse primeiro.", "A signed withdrawal is already waiting for confirmation. Send that one first.") };
    const dst = getAssociatedTokenAddressSync(t.mint, dstOwner, true, t.program);
    const plan = K.planWithdraw({ programId, seed, index: st.head, mint: t.mint, tokenProgram: t.program, dst, amount });
    patchToken(t.mint, (x) => ({ ...x, pending: K.savePlan(plan, dstOwner) }));
    return sendPending(sym);
  }, [tokens, seed, programId, patchToken, sendPending]);

  const views: KofreView[] = useMemo(() => {
    if (!programId || !seed || !stored) return [];
    return tokens.map((t) => {
      const st = stored.tokens[t.mint.toBase58()];
      const head = st?.head ?? 0;
      return {
        ...t, head, vaultAta: vault(t.mint, t.program, head).ata,
        balance: st ? balances[t.sym] ?? null : null, pending: st?.pending ?? null, lastIters: st?.lastIters,
      };
    });
  }, [programId, seed, stored, tokens, balances, vault]);

  return {
    enabled: !!programId, programId, seed, tag: seed ? K.seedTag(seed) : null, views, busy, discovering,
    backedUp: stored?.backedUp !== false,
    create, activate, confirmBackup, forget, deposit, withdraw, sendPending, refresh,
  };
}
