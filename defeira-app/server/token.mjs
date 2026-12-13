// Instruções de token e endereços derivados para o servidor (JavaScript puro, roda direto na Vercel).
// É a versão .mjs de src/lib/pda.ts + src/lib/token.ts, só com o que o servidor usa;
// test/server-token.test.ts confere que as duas dão exatamente os mesmos endereços e instruções.
import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { createNoopSigner, isSignerRole, isWritableRole } from "@solana/kit";
import {
  TOKEN_PROGRAM_ADDRESS, ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
  getCreateAssociatedTokenIdempotentInstruction, getTransferCheckedInstruction,
} from "@solana-program/token";
import { TOKEN_2022_PROGRAM_ADDRESS } from "@solana-program/token-2022";
import { sha256 } from "@noble/hashes/sha2.js";
import { ed25519 } from "@noble/curves/ed25519.js";

export const TOKEN_PROGRAM_ID = new PublicKey(TOKEN_PROGRAM_ADDRESS);
export const TOKEN_2022_PROGRAM_ID = new PublicKey(TOKEN_2022_PROGRAM_ADDRESS);
const ATA_PROGRAM = new PublicKey(ASSOCIATED_TOKEN_PROGRAM_ADDRESS);
const MARKER = new TextEncoder().encode("ProgramDerivedAddress");

const onCurve = (b) => { try { ed25519.Point.fromBytes(b, true); return true; } catch { return false; } };

/** Igual a PublicKey.createProgramAddressSync da web3.js 1: erro se cair na curva. */
export function createPda(seeds, programId) {
  if (seeds.length > 16) throw new Error("PDA: sementes demais");
  for (const s of seeds) if (s.length > 32) throw new Error("PDA: semente maior que 32 bytes");
  const parts = [...seeds, programId.toBytes(), MARKER];
  const buf = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { buf.set(p, o); o += p.length; }
  const h = sha256(buf);
  if (onCurve(h)) throw new Error("PDA: o endereço caiu na curva");
  return new PublicKey(h);
}

export function findPda(seeds, programId) {
  for (let bump = 255; bump >= 0; bump--) {
    try { return [createPda([...seeds, Uint8Array.of(bump)], programId), bump]; } catch (e) { if (!String(e.message).includes("curva")) throw e; }
  }
  throw new Error("PDA: nenhum bump válido");
}

/** Igual a getAssociatedTokenAddressSync(mint, owner, allowOwnerOffCurve, programa) do spl-token. */
export function getAssociatedTokenAddressSync(mint, owner, allowOwnerOffCurve = false, programId = TOKEN_PROGRAM_ID) {
  if (!allowOwnerOffCurve && !PublicKey.isOnCurve(owner.toBytes())) throw new Error("dono fora da curva: use allowOwnerOffCurve");
  return findPda([owner.toBytes(), programId.toBytes(), mint.toBytes()], ATA_PROGRAM)[0];
}

function legacy(ix) {
  return new TransactionInstruction({
    programId: new PublicKey(ix.programAddress),
    keys: (ix.accounts ?? []).map((a) => ({ pubkey: new PublicKey(a.address), isSigner: isSignerRole(a.role), isWritable: isWritableRole(a.role) })),
    data: new Uint8Array(ix.data ?? []),
  });
}
const addr = (k) => k.toBase58();

export function createAssociatedTokenAccountIdempotentInstruction(payer, ata, owner, mint, programId = TOKEN_PROGRAM_ID) {
  return legacy(getCreateAssociatedTokenIdempotentInstruction({ payer: createNoopSigner(addr(payer)), ata: addr(ata), owner: addr(owner), mint: addr(mint), tokenProgram: addr(programId) }));
}

export function createTransferCheckedInstruction(source, mint, destination, owner, amount, decimals, _multi = [], programId = TOKEN_PROGRAM_ID) {
  return legacy(getTransferCheckedInstruction({ source: addr(source), mint: addr(mint), destination: addr(destination), authority: createNoopSigner(addr(owner)), amount: BigInt(amount), decimals }, { programAddress: addr(programId) }));
}

/** Dados de conta chegam como Uint8Array na web3.js 3; isto cria um Buffer sobre os mesmos bytes (sem copiar). */
export const asBuf = (d) => (Buffer.isBuffer(d) ? d : Buffer.from(d.buffer, d.byteOffset, d.byteLength));
