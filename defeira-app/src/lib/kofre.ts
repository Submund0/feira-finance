/**
 * Cliente do Kofre, o cofre pós-quântico (NoraDefi/Kofre.lean): chaves Winternitz (WOTS, w = 256)
 * sobre SHA-256, elos de 24 bytes. Mesmas contas do programa, byte a byte.
 *
 * Uma "semente" de 32 bytes gera, para cada token, uma sequência de chaves de uso único: o cofre nº n
 * fica no PDA ["kofr", raiz_n]. Cada saque do cofre n manda o valor ao destino e o resto ao cofre n+1.
 * A semente é independente da carteira de propósito: se viesse de uma assinatura Ed25519 da carteira,
 * quem quebrasse a carteira com um computador quântico também abriria o cofre.
 *
 * Regra de ouro: uma chave assina UMA mensagem só. Duas assinaturas diferentes com a mesma chave
 * permitem que alguém monte uma terceira. Por isso o app guarda o plano do saque ANTES de enviar e,
 * se precisar repetir, reenvia exatamente o mesmo plano (mesmos bytes).
 */
import { ComputeBudgetProgram, PublicKey, TransactionInstruction } from "@solana/web3.js";
import {
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction,
} from "@solana/spl-token";
import { sha256 } from "@noble/hashes/sha2.js";
import { entropyToMnemonic, mnemonicToEntropy, validateMnemonic } from "@scure/bip39";
import { wordlist as pt } from "@scure/bip39/wordlists/portuguese.js";
import { tr } from "./i18n";

export const KOFRE = { N: 24, MSG: 24, L: 26, MAX_ITERS: 3000, IX_SIZE: 674, CU: 600_000 } as const;
const enc = new TextEncoder();

const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const u32le = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };
const u64le = (n: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, n, true); return b; };
const rdU64 = (d: Uint8Array, o: number) => new DataView(d.buffer, d.byteOffset, d.byteLength).getBigUint64(o, true);
export const bytesEq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Elo secreto da corrente `chain` da chave nº `index` do token `mint`. */
export function secretElem(seed: Uint8Array, mint: PublicKey, index: number, chain: number): Uint8Array {
  return sha256(cat(enc.encode("defeira-kofre-sk"), seed, mint.toBytes(), u32le(index), new Uint8Array([chain]))).slice(0, KOFRE.N);
}

/** Anda `steps` passos da corrente `chain` a partir do passo `from`: x ← SHA256(chain ‖ j ‖ x)[0..24]. */
export function chainWalk(x: Uint8Array, chain: number, from: number, steps: number): Uint8Array {
  let cur = x;
  const buf = new Uint8Array(2 + KOFRE.N);
  for (let j = from; j < from + steps; j++) {
    buf[0] = chain; buf[1] = j; buf.set(cur, 2);
    cur = sha256(buf).slice(0, KOFRE.N);
  }
  return cur;
}

const rootCache = new Map<string, Uint8Array>();
/** Raiz pública da chave nº `index` do token `mint` (26 correntes andadas até o passo 255). */
export function rootOf(seed: Uint8Array, mint: PublicKey, index: number): Uint8Array {
  const k = Buffer.from(seed).toString("hex") + ":" + mint.toBase58() + ":" + index;
  const hit = rootCache.get(k);
  if (hit) return hit;
  const ends: Uint8Array[] = [];
  for (let i = 0; i < KOFRE.L; i++) ends.push(chainWalk(secretElem(seed, mint, index, i), i, 0, 255));
  const root = sha256(cat(...ends));
  rootCache.set(k, root);
  return root;
}

export function vaultPda(programId: PublicKey, root: Uint8Array): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([Buffer.from("kofr"), Buffer.from(root)], programId);
}

/** Endereços do cofre nº `index` de um token: raiz, PDA e conta de token (ATA do PDA). */
export function vaultOf(programId: PublicKey, seed: Uint8Array, mint: PublicKey, index: number, tokenProgram: PublicKey) {
  const root = rootOf(seed, mint, index);
  const [pda, bump] = vaultPda(programId, root);
  return { index, root, pda, bump, ata: getAssociatedTokenAddressSync(mint, pda, true, tokenProgram) };
}

/** Mensagem assinada: programa ‖ raiz ‖ mint ‖ cofre ‖ destino ‖ troco ‖ valor ‖ sal. */
export function messageDigest(programId: PublicKey, root: Uint8Array, mint: PublicKey, vaultTok: PublicKey,
  dst: PublicKey, change: PublicKey, amount: bigint, salt: bigint): Uint8Array {
  return sha256(cat(programId.toBytes(), root, mint.toBytes(), vaultTok.toBytes(), dst.toBytes(), change.toBytes(), u64le(amount), u64le(salt)));
}

/** 24 dígitos da mensagem + 2 do checksum Σ(255 − dígito). */
export function digitsOf(digest: Uint8Array): number[] {
  const d = Array.from(digest.slice(0, KOFRE.MSG));
  const c = d.reduce((a, x) => a + (255 - x), 0);
  return [...d, c >> 8, c & 0xff];
}
export const itersOf = (digits: number[]) => digits.reduce((a, x) => a + (255 - x), 0);

/** Assinatura WOTS: em cada corrente, o elo na posição do dígito. */
export function signDigits(seed: Uint8Array, mint: PublicKey, index: number, digits: number[]): Uint8Array {
  return cat(...digits.map((d, i) => chainWalk(secretElem(seed, mint, index, i), i, 0, d)));
}

/** Confere uma assinatura como o programa faz: anda cada corrente até o fim e compara a raiz. */
export function verifySig(root: Uint8Array, digits: number[], sig: Uint8Array): boolean {
  if (sig.length !== KOFRE.L * KOFRE.N) return false;
  const ends = digits.map((d, i) => chainWalk(sig.slice(i * KOFRE.N, (i + 1) * KOFRE.N), i, d, 255 - d));
  return bytesEq(sha256(cat(...ends)), root);
}

export interface WithdrawPlan {
  ix: TransactionInstruction; index: number; mint: PublicKey; dst: PublicKey; amount: bigint;
  salt: bigint; iters: number; tries: number;
  vaultTok: PublicKey; change: PublicKey; pda: PublicKey; nextPda: PublicKey; root: Uint8Array; nextRoot: Uint8Array;
}

/**
 * Saque do cofre nº `index`: `amount` vai para `dst` (conta de token) e o resto para o cofre nº index+1.
 * Sorteia o sal até o trabalho de verificação caber no teto do programa (não muda a segurança:
 * o sal só escolhe QUAL mensagem é assinada, e cada chave assina uma só).
 */
export function planWithdraw(p: {
  programId: PublicKey; seed: Uint8Array; index: number; mint: PublicKey; tokenProgram: PublicKey;
  dst: PublicKey; amount: bigint; salt?: bigint; maxIters?: number;
}): WithdrawPlan {
  const cur = vaultOf(p.programId, p.seed, p.mint, p.index, p.tokenProgram);
  const next = vaultOf(p.programId, p.seed, p.mint, p.index + 1, p.tokenProgram);
  const limit = p.maxIters ?? KOFRE.MAX_ITERS;
  const rnd = new Uint32Array(2);
  crypto.getRandomValues(rnd);
  let salt = p.salt ?? ((BigInt(rnd[0]) << 16n) ^ BigInt(rnd[1]));
  const digitsFor = (s: bigint) => digitsOf(messageDigest(p.programId, cur.root, p.mint, cur.ata, p.dst, next.ata, p.amount, s));
  let digits = digitsFor(salt), tries = 1;
  if (p.salt === undefined) {
    while (itersOf(digits) > limit) { salt += 1n; tries++; digits = digitsFor(salt); }
  }
  const sig = signDigits(p.seed, p.mint, p.index, digits);
  const data = Buffer.from(cat(new Uint8Array([1, cur.bump]), cur.root, u64le(p.amount), u64le(salt), sig));
  const ix = new TransactionInstruction({
    programId: p.programId,
    keys: [
      { pubkey: cur.pda, isSigner: false, isWritable: false },
      { pubkey: p.mint, isSigner: false, isWritable: false },
      { pubkey: cur.ata, isSigner: false, isWritable: true },
      { pubkey: p.dst, isSigner: false, isWritable: true },
      { pubkey: next.ata, isSigner: false, isWritable: true },
      { pubkey: p.tokenProgram, isSigner: false, isWritable: false },
    ],
    data,
  });
  return {
    ix, index: p.index, mint: p.mint, dst: p.dst, amount: p.amount, salt, iters: itersOf(digits), tries,
    vaultTok: cur.ata, change: next.ata, pda: cur.pda, nextPda: next.pda, root: cur.root, nextRoot: next.root,
  };
}

/**
 * Transação do saque: limite de CU, cria (se faltar) a conta do troco e a do destino, e o saque.
 * Criar a conta do troco sempre impede um truque: alguém deposita 1 centavo no cofre para o saque
 * "tudo" virar "tudo menos 1 centavo" e falhar por falta da conta do troco.
 * Só quem paga a taxa assina com a carteira; essa assinatura não autoriza mexer no cofre.
 */
export function withdrawIxs(plan: WithdrawPlan, payer: PublicKey, tokenProgram: PublicKey, dstOwner?: PublicKey): TransactionInstruction[] {
  const ixs = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: KOFRE.CU }),
    createAssociatedTokenAccountIdempotentInstruction(payer, plan.change, plan.nextPda, plan.mint, tokenProgram),
  ];
  if (dstOwner) ixs.push(createAssociatedTokenAccountIdempotentInstruction(payer, plan.dst, dstOwner, plan.mint, tokenProgram));
  ixs.push(plan.ix);
  return ixs;
}

/** Depósito: um envio comum de token para a conta do cofre nº `index` (cria a conta se faltar). */
export function depositIxs(p: {
  programId: PublicKey; seed: Uint8Array; mint: PublicKey; index: number; tokenProgram: PublicKey;
  from: PublicKey; owner: PublicKey; amount: bigint; decimals: number;
}): TransactionInstruction[] {
  const v = vaultOf(p.programId, p.seed, p.mint, p.index, p.tokenProgram);
  return [
    createAssociatedTokenAccountIdempotentInstruction(p.owner, v.ata, v.pda, p.mint, p.tokenProgram),
    createTransferCheckedInstruction(p.from, p.mint, v.ata, p.owner, p.amount, p.decimals, [], p.tokenProgram),
  ];
}

/** Plano guardado (localStorage): só bytes e endereços, para reenviar EXATAMENTE a mesma mensagem. */
export interface SavedPlan {
  v: 1; programId: string; index: number; mint: string; dst: string; amount: string; salt: string; iters: number;
  data: string; keys: string[]; nextPda: string; at: number;
  /** Dono da conta de destino (para criá-la se faltar) e a assinatura da última transação enviada. */
  dstOwner?: string; sig?: string;
}
export function savePlan(plan: WithdrawPlan, dstOwner?: PublicKey): SavedPlan {
  return {
    dstOwner: dstOwner?.toBase58(),
    v: 1, programId: plan.ix.programId.toBase58(), index: plan.index, mint: plan.mint.toBase58(), dst: plan.dst.toBase58(),
    amount: plan.amount.toString(), salt: plan.salt.toString(), iters: plan.iters,
    data: Buffer.from(plan.ix.data).toString("base64"), keys: plan.ix.keys.map((k) => k.pubkey.toBase58()),
    nextPda: plan.nextPda.toBase58(), at: Date.now(),
  };
}
export function loadPlan(s: SavedPlan): WithdrawPlan {
  const data = Buffer.from(s.data, "base64");
  const keys = s.keys.map((k) => new PublicKey(k));
  const ix = new TransactionInstruction({
    programId: new PublicKey(s.programId),
    keys: keys.map((pubkey, i) => ({ pubkey, isSigner: false, isWritable: i >= 2 && i <= 4 })),
    data,
  });
  return {
    ix, index: s.index, mint: new PublicKey(s.mint), dst: new PublicKey(s.dst), amount: BigInt(s.amount), salt: BigInt(s.salt),
    iters: s.iters, tries: 0, vaultTok: keys[2], change: keys[4], pda: keys[0], nextPda: new PublicKey(s.nextPda),
    root: Uint8Array.from(data.subarray(2, 34)), nextRoot: new Uint8Array(32),
  };
}

/**
 * Lê um saque já enviado (dados + contas da instrução, por exemplo do histórico da rede) e diz se a
 * assinatura é desta semente. Serve para, ao restaurar a semente em outro aparelho, descobrir que
 * uma chave já foi usada e qual mensagem ela assinou (a única que pode ser reenviada).
 */
export function recoverPlan(p: {
  programId: PublicKey; seed: Uint8Array; mint: PublicKey; index: number; data: Uint8Array; keys: PublicKey[];
}): { amount: bigint; salt: bigint; dst: PublicKey; change: PublicKey; vaultTok: PublicKey; genuine: boolean } | null {
  const d = p.data;
  if (d.length !== KOFRE.IX_SIZE || d[0] !== 1 || p.keys.length < 6) return null;
  const root = rootOf(p.seed, p.mint, p.index);
  if (!bytesEq(d.subarray(2, 34), root)) return null;
  const [, mintK, vaultK, dstK, changeK] = p.keys;
  if (!mintK.equals(p.mint)) return null;
  const amount = rdU64(d, 34), salt = rdU64(d, 42);
  const digits = digitsOf(messageDigest(p.programId, root, mintK, vaultK, dstK, changeK, amount, salt));
  const genuine = bytesEq(signDigits(p.seed, p.mint, p.index, digits), d.subarray(50));
  return { amount, salt, dst: dstK, change: changeK, vaultTok: vaultK, genuine };
}

/** Semente nova (32 bytes aleatórios) e como mostrá-la/lê-la de volta. */
export function newSeed(): Uint8Array { return crypto.getRandomValues(new Uint8Array(32)); }
export const seedToHex = (s: Uint8Array) => Buffer.from(s).toString("hex");
export function seedFromHex(h: string): Uint8Array {
  const clean = h.replace(/[^0-9a-f]/gi, "");
  if (clean.length !== 64) throw new Error(tr("A frase do cofre tem 64 letras e números (0-9, a-f).", "The vault phrase has 64 letters and digits (0-9, a-f)."));
  return Uint8Array.from(Buffer.from(clean, "hex"));
}
/** A semente de 32 bytes como 24 palavras em português (lista BIP39, a mesma das carteiras). */
export const seedToWords = (s: Uint8Array): string[] => entropyToMnemonic(s, pt).split(" ");

/**
 * Lê a frase do cofre digitada ou colada: 24 palavras (com ou sem números, acentos ou maiúsculas)
 * ou os 64 caracteres da versão anterior.
 */
export function seedFromInput(text: string): Uint8Array {
  const clean = text.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const words = clean.match(/[a-z]+/g) ?? [];
  if (words.length === 24) {
    const m = words.join(" ");
    if (!validateMnemonic(m, pt)) throw new Error(tr("Alguma palavra está errada ou fora de ordem. Confira as 24 palavras.", "A word is wrong or out of order. Check the 24 words."));
    return mnemonicToEntropy(m, pt);
  }
  const hex = clean.replace(/[^0-9a-f]/g, "");
  if (hex.length === 64 && /^[0-9a-f\s]+$/.test(clean.trim())) return Uint8Array.from(Buffer.from(hex, "hex"));
  throw new Error(tr(`Faltam palavras: a frase do cofre tem 24 (você colou ${words.length}).`, `Missing words: the vault phrase has 24 (you pasted ${words.length}).`));
}

/** Impressão digital curta da semente (para o usuário conferir qual frase está carregada). */
export const seedTag = (s: Uint8Array) => Buffer.from(sha256(cat(enc.encode("defeira-kofre-tag"), s)).subarray(0, 4)).toString("hex");
