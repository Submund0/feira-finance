// pda.ts (síncrono) tem de dar exatamente o mesmo endereço e bump que a função oficial da Kit.
import { PublicKey } from "@solana/web3.js";
import { getProgramDerivedAddress, address } from "@solana/kit";
import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { TOKEN_2022_PROGRAM_ADDRESS } from "@solana-program/token-2022";
import { findPda, ataOf, TOKEN_PROGRAM, TOKEN_2022_PROGRAM } from "../src/lib/pda";

let fails = 0;
const rnd = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const key = () => new PublicKey(rnd(32));

let pdaOk = 0;
for (let i = 0; i < 3000; i++) {
  const prog = key();
  const seeds = Array.from({ length: 1 + (i % 4) }, (_, j) => rnd((i * 7 + j * 13) % 33));
  const [mine, bump] = findPda(seeds, prog);
  const [kit, kitBump] = await getProgramDerivedAddress({ programAddress: address(prog.toBase58()), seeds });
  if (mine.toBase58() === kit && bump === kitBump) pdaOk++; else if (fails++ < 3) console.log("✗ PDA diferente", i, mine.toBase58(), kit, bump, kitBump);
}
console.log(`${pdaOk === 3000 ? "✓" : "✗"} 3000 PDAs aleatórios iguais aos da Kit (endereço e bump)`);

let ataOk = 0;
for (let i = 0; i < 1000; i++) {
  const mint = key(), owner = key(), t22 = i % 2 === 1;
  const mine = ataOf(mint, owner, t22 ? TOKEN_2022_PROGRAM : TOKEN_PROGRAM);
  const [kit] = await findAssociatedTokenPda({ mint: address(mint.toBase58()), owner: address(owner.toBase58()), tokenProgram: t22 ? TOKEN_2022_PROGRAM_ADDRESS : TOKEN_PROGRAM_ADDRESS });
  if (mine.toBase58() === kit) ataOk++; else if (fails++ < 6) console.log("✗ ATA diferente", i);
}
console.log(`${ataOk === 1000 ? "✓" : "✗"} 1000 contas de token (token e token-2022) iguais às da Kit`);


if (fails || pdaOk !== 3000 || ataOk !== 1000) { console.log("pda FALHOU"); process.exit(1); }
console.log("pda ok");
