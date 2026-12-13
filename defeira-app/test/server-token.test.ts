// server/token.mjs (JavaScript, roda na Vercel) tem de ser idêntico a src/lib/pda.ts + src/lib/token.ts.
import { PublicKey } from "@solana/web3.js";
// @ts-expect-error módulo JS do servidor (sem tipos)
import * as S from "../server/token.mjs";
import * as T from "../src/lib/token";
import { createPda } from "../src/lib/pda";

let fails = 0;
const key = () => new PublicKey(crypto.getRandomValues(new Uint8Array(32)));
const same = (a: { programId: PublicKey; keys: { pubkey: PublicKey; isSigner: boolean; isWritable: boolean }[]; data: Uint8Array }, b: typeof a) =>
  a.programId.equals(b.programId) && Buffer.from(a.data).equals(Buffer.from(b.data)) && a.keys.length === b.keys.length &&
  a.keys.every((k, i) => k.pubkey.equals(b.keys[i].pubkey) && k.isSigner === b.keys[i].isSigner && k.isWritable === b.keys[i].isWritable);

let n = 0;
for (let i = 0; i < 300; i++) {
  const prog = i % 2 ? T.TOKEN_2022_PROGRAM_ID : T.TOKEN_PROGRAM_ID;
  const [mint, owner, payer, a, b] = [key(), key(), key(), key(), key()];
  const ok =
    S.getAssociatedTokenAddressSync(mint, owner, true, prog).equals(T.getAssociatedTokenAddressSync(mint, owner, true, prog)) &&
    same(S.createAssociatedTokenAccountIdempotentInstruction(payer, a, owner, mint, prog), T.createAssociatedTokenAccountIdempotentInstruction(payer, a, owner, mint, prog)) &&
    same(S.createTransferCheckedInstruction(a, mint, b, owner, 123456789n, 6, [], prog), T.createTransferCheckedInstruction(a, mint, b, owner, 123456789n, 6, [], prog));
  let pdaOk = true;
  const seeds = [Buffer.from("kofr"), crypto.getRandomValues(new Uint8Array(32)), Uint8Array.of(i % 256)];
  let s1: string | null = null, s2: string | null = null;
  try { s1 = S.createPda(seeds, prog).toBase58(); } catch { s1 = "curva"; }
  try { s2 = createPda(seeds, prog).toBase58(); } catch { s2 = "curva"; }
  pdaOk = s1 === s2;
  if (ok && pdaOk) n++; else if (fails++ < 3) console.log("✗ diferença no caso", i);
}
console.log(`${n === 300 ? "✓" : "✗"} 300 casos: ATA, criar ATA, transferência e PDA iguais no servidor e no site`);
// e o formato das instruções confere com o do token-program (dados da transferência: [12, valor u64, decimais])
const tc = T.createTransferCheckedInstruction(key(), key(), key(), key(), 1n, 6);
console.log(`${tc.data.length === 10 && tc.data[0] === 12 && tc.data[9] === 6 ? "✓" : "✗"} transferChecked: discriminador 12, valor e decimais nos bytes certos`);
if (fails || n !== 300 || !(tc.data.length === 10 && tc.data[0] === 12)) { console.log("server-token FALHOU"); process.exit(1); }
console.log("server-token ok");
