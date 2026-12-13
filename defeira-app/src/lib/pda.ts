// Endereços derivados (PDA e conta de token associada), calculados de forma síncrona.
//
// Na web3.js 3 o cálculo oficial ficou assíncrono (PublicKey.findProgramAddress, findAssociatedTokenPda).
// Aqui é o mesmo algoritmo que a web3.js 1 e o runtime da Solana usam: sha256(sementes || programa ||
// "ProgramDerivedAddress"), e o resultado só vale se NÃO for um ponto da curva ed25519. Assim os
// montadores de instrução continuam síncronos. test/pda.test.ts confere tudo contra a função da Kit.
import { PublicKey } from "@solana/web3.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { ed25519 } from "@noble/curves/ed25519.js";

import { TOKEN_PROGRAM_ADDRESS, ASSOCIATED_TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { TOKEN_2022_PROGRAM_ADDRESS } from "@solana-program/token-2022";

// Endereços dos programas vindos dos pacotes oficiais (nada digitado à mão)
export const TOKEN_PROGRAM = new PublicKey(TOKEN_PROGRAM_ADDRESS);
export const TOKEN_2022_PROGRAM = new PublicKey(TOKEN_2022_PROGRAM_ADDRESS);
export const ASSOCIATED_TOKEN_PROGRAM = new PublicKey(ASSOCIATED_TOKEN_PROGRAM_ADDRESS);
export const NATIVE_MINT = new PublicKey("So11111111111111111111111111111111111111112");

const MARKER = new TextEncoder().encode("ProgramDerivedAddress");
const MAX_SEED = 32;
const MAX_SEEDS = 16;

export type Seed = Uint8Array | string;
const bytes = (s: Seed) => (typeof s === "string" ? new TextEncoder().encode(s) : s);

function onCurve(b: Uint8Array): boolean {
  try { ed25519.Point.fromBytes(b, true); return true; } catch { return false; }
}

/** Igual a PublicKey.createProgramAddressSync da web3.js 1: erro se cair na curva. */
export function createPda(seeds: Seed[], programId: PublicKey): PublicKey {
  if (seeds.length > MAX_SEEDS) throw new Error("PDA: sementes demais");
  const parts = seeds.map(bytes);
  for (const p of parts) if (p.length > MAX_SEED) throw new Error("PDA: semente maior que 32 bytes");
  const prog = programId.toBytes();
  const buf = new Uint8Array(parts.reduce((n, p) => n + p.length, 0) + prog.length + MARKER.length);
  let o = 0;
  for (const p of [...parts, prog, MARKER]) { buf.set(p, o); o += p.length; }
  const h = sha256(buf);
  if (onCurve(h)) throw new Error("PDA: o endereço caiu na curva");
  return new PublicKey(h);
}

/** Igual a PublicKey.findProgramAddressSync da web3.js 1: [endereço, bump], bump de 255 para baixo. */
export function findPda(seeds: Seed[], programId: PublicKey): [PublicKey, number] {
  for (let bump = 255; bump >= 0; bump--) {
    try { return [createPda([...seeds, Uint8Array.of(bump)], programId), bump]; } catch (e) {
      if (!String((e as Error).message).includes("curva")) throw e;
    }
  }
  throw new Error("PDA: nenhum bump válido");
}

/** Conta de token associada (ATA) de `owner` para `mint`, igual a getAssociatedTokenAddressSync(mint, owner, true, programa). */
export function ataOf(mint: PublicKey, owner: PublicKey, tokenProgram: PublicKey = TOKEN_PROGRAM): PublicKey {
  return findPda([owner.toBytes(), tokenProgram.toBytes(), mint.toBytes()], ASSOCIATED_TOKEN_PROGRAM)[0];
}

/** Dados de conta chegam como Uint8Array na web3.js 3; os decodificadores do app leem com métodos de Buffer.
 *  Isto cria um Buffer que enxerga os MESMOS bytes (sem copiar). */
export const asBuf = (d: Uint8Array): Buffer => (Buffer.isBuffer(d) ? d : Buffer.from(d.buffer, d.byteOffset, d.byteLength));
