/**
 * Cliente do Guardião (NoraDefi/Guardiao.lean): a chave-mestra pós-quântica dos contratos.
 *
 * A autoridade de atualização de um contrato vira o PDA ["gard", estado]. Para trocar o código, trocar o
 * dono ou girar a chave, o Guardião exige uma assinatura Winternitz (a mesma do Kofre) da chave nº seq,
 * gerada pela semente do Guardião (separada pelo endereço do estado). Cada ordem já leva a raiz da
 * próxima chave e o número da ordem sobe 1.
 */
import { PublicKey, SystemProgram, SYSVAR_CLOCK_PUBKEY, SYSVAR_RENT_PUBKEY, TransactionInstruction } from "@solana/web3.js";
import { sha256 } from "@noble/hashes/sha2.js";
import * as K from "./kofre";

export const LOADER_V3 = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
export const GUARD = { STATE_SIZE: 96, IX_SIZE: 666, CU: 700_000 } as const;
export const BUFFER_HEADER = 37;      // UpgradeableLoaderState::Buffer
export const PROGRAMDATA_HEADER = 45; // UpgradeableLoaderState::ProgramData
/** A rede só aumenta o espaço de um programa em blocos de pelo menos 10 KiB (ExtendProgram). */
export const MIN_EXTEND = 10_240;

/** Quantos bytes faltam na ProgramData (`programDataLen`, com o cabeçalho) para caber `codeLen`: 0 se já cabe. */
export const extendBytes = (programDataLen: number, codeLen: number) => {
  const missing = codeLen - (programDataLen - PROGRAMDATA_HEADER);
  return missing > 0 ? Math.max(missing, MIN_EXTEND) : 0;
};

const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const u64le = (n: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, n, true); return b; };
const u32le = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };

export const guardPda = (programId: PublicKey, state: PublicKey) =>
  PublicKey.findProgramAddressSync([Buffer.from("gard"), state.toBuffer()], programId);
export const programDataOf = (program: PublicKey) => PublicKey.findProgramAddressSync([program.toBuffer()], LOADER_V3)[0];
/** Raiz da chave nº `seq` do Guardião `state`. */
export const guardRoot = (seed: Uint8Array, state: PublicKey, seq: number) => K.rootOf(seed, state, seq);

/** Estado: [0] 'G' · [8..40] raiz · [40..48] seq · [48..80] hash da última ordem. */
export function decodeGuard(data: Uint8Array) {
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return { init: data[0] === 0x47, root: data.slice(8, 40), seq: Number(dv.getBigUint64(40, true)), last: data.slice(48, 80) };
}
/** ProgramData: [0..4] tag 3 · [4..12] slot · [12] tem dono? · [13..45] dono · [45..] código. */
export function decodeProgramData(data: Uint8Array) {
  return { tag: data[0], authority: data[12] === 1 ? new PublicKey(data.slice(13, 45)) : null, code: data.slice(PROGRAMDATA_HEADER) };
}

type Op = 1 | 2 | 3;
/** `keyIndex` só existe para os testes de ataque (assinar a ordem atual com uma chave de outro número). */
interface Base { programId: PublicKey; state: PublicKey; seed: Uint8Array; seq: number; nextSeed?: Uint8Array; salt?: bigint; maxIters?: number; keyIndex?: number }

/** Assina a ordem: sorteia o sal até caber no teto e devolve [op, bump, sal, nextRoot, assinatura]. */
function signOrder(op: Op, b: Base, digestFor: (nextRoot: Uint8Array, salt: bigint) => Uint8Array) {
  const [, bump] = guardPda(b.programId, b.state);
  const nextRoot = guardRoot(b.nextSeed ?? b.seed, b.state, b.seq + 1);
  const rnd = new Uint32Array(2);
  crypto.getRandomValues(rnd);
  let salt = b.salt ?? ((BigInt(rnd[0]) << 16n) ^ BigInt(rnd[1]));
  let digest = digestFor(nextRoot, salt);
  let digits = K.digitsOf(digest);
  if (b.salt === undefined) while (K.itersOf(digits) > (b.maxIters ?? K.KOFRE.MAX_ITERS)) { salt += 1n; digest = digestFor(nextRoot, salt); digits = K.digitsOf(digest); }
  const sig = K.signDigits(b.seed, b.state, b.keyIndex ?? b.seq, digits);
  const data = Buffer.from(cat(new Uint8Array([op, bump]), u64le(salt), nextRoot, sig));
  return { data, salt, nextRoot, digest, iters: K.itersOf(digits) };
}
const head = (b: { programId: PublicKey; state: PublicKey; seq: number }, op: Op) => [b.programId.toBytes(), b.state.toBytes(), u64le(BigInt(b.seq)), new Uint8Array([op])];

/** Mensagem da ordem 1 (atualizar), igual à que o contrato monta. */
export const upgradeDigest = (b: { programId: PublicKey; state: PublicKey; seq: number }, program: PublicKey, buffer: PublicKey, spill: PublicKey,
  codeHash: Uint8Array, nextRoot: Uint8Array, salt: bigint) =>
  sha256(cat(...head(b, 1), program.toBytes(), buffer.toBytes(), spill.toBytes(), codeHash, nextRoot, u64le(salt)));

/** Ordem 1: trocar o código de `program` pelo que está em `buffer` (cujo dono já tem de ser o PDA). */
export function upgradeIx(b: Base & { program: PublicKey; buffer: PublicKey; spill: PublicKey; code: Uint8Array }) {
  const codeHash = sha256(b.code);
  const o = signOrder(1, b, (next, salt) => upgradeDigest(b, b.program, b.buffer, b.spill, codeHash, next, salt));
  const ix = new TransactionInstruction({
    programId: b.programId, data: o.data,
    keys: [
      { pubkey: b.state, isSigner: false, isWritable: true },
      { pubkey: guardPda(b.programId, b.state)[0], isSigner: false, isWritable: false },
      { pubkey: programDataOf(b.program), isSigner: false, isWritable: true },
      { pubkey: b.program, isSigner: false, isWritable: true },
      { pubkey: b.buffer, isSigner: false, isWritable: true },
      { pubkey: b.spill, isSigner: false, isWritable: true },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: LOADER_V3, isSigner: false, isWritable: false },
    ],
  });
  return { ix, ...o, codeHash };
}

/** Ordem 2: passar a autoridade de `program` para `newAuthority`, ou travar para sempre (`null`). */
export function setAuthorityIx(b: Base & { program: PublicKey; newAuthority: PublicKey | null }) {
  const pd = programDataOf(b.program);
  const o = signOrder(2, b, (next, salt) => sha256(cat(...head(b, 2), pd.toBytes(), b.newAuthority ? b.newAuthority.toBytes() : new Uint8Array(32), next, u64le(salt))));
  const keys = [
    { pubkey: b.state, isSigner: false, isWritable: true },
    { pubkey: guardPda(b.programId, b.state)[0], isSigner: false, isWritable: false },
    { pubkey: pd, isSigner: false, isWritable: true },
    ...(b.newAuthority ? [{ pubkey: b.newAuthority, isSigner: false, isWritable: false }] : []),
    { pubkey: LOADER_V3, isSigner: false, isWritable: false },
  ];
  return { ix: new TransactionInstruction({ programId: b.programId, keys, data: o.data }), ...o };
}

/** Ordem 3: só trocar a chave (por exemplo, para uma semente nova, `nextSeed`). */
export function rotateIx(b: Base) {
  const o = signOrder(3, b, (next, salt) => sha256(cat(...head(b, 3), next, u64le(salt))));
  return { ix: new TransactionInstruction({ programId: b.programId, keys: [{ pubkey: b.state, isSigner: false, isWritable: true }], data: o.data }), ...o };
}

/** Criar e iniciar o estado do Guardião com a raiz da chave nº 0 (o estado assina a criação). */
export function initIxs(p: { programId: PublicKey; payer: PublicKey; state: PublicKey; seed: Uint8Array; lamports: number }) {
  return [
    SystemProgram.createAccount({ fromPubkey: p.payer, newAccountPubkey: p.state, lamports: p.lamports, space: GUARD.STATE_SIZE, programId: p.programId }),
    new TransactionInstruction({ programId: p.programId, keys: [{ pubkey: p.state, isSigner: true, isWritable: true }], data: Buffer.from(cat(new Uint8Array([0]), guardRoot(p.seed, p.state, 0))) }),
  ];
}

/** Instruções do instalador de programas (BPF Upgradeable Loader), em bincode. */
export const loader = {
  initializeBuffer: (buffer: PublicKey, authority: PublicKey) => new TransactionInstruction({ programId: LOADER_V3, data: Buffer.from(u32le(0)),
    keys: [{ pubkey: buffer, isSigner: false, isWritable: true }, { pubkey: authority, isSigner: false, isWritable: false }] }),
  write: (buffer: PublicKey, authority: PublicKey, offset: number, bytes: Uint8Array) => new TransactionInstruction({ programId: LOADER_V3,
    data: Buffer.from(cat(u32le(1), u32le(offset), u64le(BigInt(bytes.length)), bytes)),
    keys: [{ pubkey: buffer, isSigner: false, isWritable: true }, { pubkey: authority, isSigner: true, isWritable: false }] }),
  deploy: (payer: PublicKey, program: PublicKey, buffer: PublicKey, authority: PublicKey, maxLen: number) => new TransactionInstruction({ programId: LOADER_V3,
    data: Buffer.from(cat(u32le(2), u64le(BigInt(maxLen)))),
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true }, { pubkey: programDataOf(program), isSigner: false, isWritable: true },
      { pubkey: program, isSigner: false, isWritable: true }, { pubkey: buffer, isSigner: false, isWritable: true },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false }, { pubkey: SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false }, { pubkey: authority, isSigner: true, isWritable: false },
    ] }),
  upgrade: (program: PublicKey, buffer: PublicKey, spill: PublicKey, authority: PublicKey) => new TransactionInstruction({ programId: LOADER_V3, data: Buffer.from(u32le(3)),
    keys: [
      { pubkey: programDataOf(program), isSigner: false, isWritable: true }, { pubkey: program, isSigner: false, isWritable: true },
      { pubkey: buffer, isSigner: false, isWritable: true }, { pubkey: spill, isSigner: false, isWritable: true },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false }, { pubkey: SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: authority, isSigner: true, isWritable: false },
    ] }),
  /** Aumenta o espaço reservado de um programa. Não precisa da chave-mestra: qualquer um pode, pagando o aluguel
   *  (instrução 6, ExtendProgram). Só acrescenta espaço vazio; o código continua o mesmo. */
  extend: (program: PublicKey, payer: PublicKey, additionalBytes: number) => new TransactionInstruction({ programId: LOADER_V3,
    data: Buffer.from(cat(u32le(6), u32le(additionalBytes))),
    keys: [
      { pubkey: programDataOf(program), isSigner: false, isWritable: true }, { pubkey: program, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false }, { pubkey: payer, isSigner: true, isWritable: true },
    ] }),
  /** Trocar o dono de um programa (sua ProgramData) ou de um buffer. */
  setAuthority: (account: PublicKey, current: PublicKey, next: PublicKey | null) => new TransactionInstruction({ programId: LOADER_V3, data: Buffer.from(u32le(4)),
    keys: [
      { pubkey: account, isSigner: false, isWritable: true }, { pubkey: current, isSigner: true, isWritable: false },
      ...(next ? [{ pubkey: next, isSigner: false, isWritable: false }] : []),
    ] }),
};
