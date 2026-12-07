// Taxas ganhas por quem coloca liquidez: simula uma pool x·y=k com a mesma matemática do contrato
// (nora.quoteAdd / quoteSwap) e compara com a soma das taxas pagas nas trocas.
import * as nora from "../src/lib/nora";
import { entryGrowth, feesEarned, type LpEvent } from "../src/lib/poolFees";

let fails = 0;
const ok = (c: boolean, m: string) => { if (!c) fails++; console.log(c ? "✓" : "✗", m); };
const U = 1_000_000n;
const st = { reserveA: 1000n * U, reserveB: 6700n * U, lpSupply: 1000n * U, feeBps: 30 } as nora.PoolState;
const ev: LpEvent[] = [];

function deposit(a: bigint) {
  const q = nora.quoteAdd(st, a, a * 100n);
  st.reserveA += q.amtA; st.reserveB += q.amtB; st.lpSupply += q.lp;
  ev.push({ lp: q.lp, a: q.amtA, b: q.amtB });
  return q.lp;
}
function swap(aToB: boolean, amt: bigint) {
  const out = nora.quoteSwap(st, aToB, amt);
  if (aToB) { st.reserveA += amt; st.reserveB -= out; } else { st.reserveB += amt; st.reserveA -= out; }
  return (amt * 30n) / 10000n; // taxa paga nessa troca
}

let mine = deposit(200n * U);
const share0 = Number(mine) / Number(st.lpSupply);
ok(feesEarned(st, mine, entryGrowth(ev).g)!.a === 0n, "sem trocas, taxa ganha é zero");

let feeA = 0n, feeB = 0n;
for (let i = 0; i < 40; i++) { feeA += swap(true, 50n * U); feeB += swap(false, 330n * U); }
const f = feesEarned(st, mine, entryGrowth(ev).g)!;
const price = Number(st.reserveB) / Number(st.reserveA);
const got = Number(f.a) + Number(f.b) / price;                 // em USDC
const expected = share0 * (Number(feeA) + Number(feeB) / price);
ok(Math.abs(got / expected - 1) < 0.03, `40 idas e voltas: ganhou ${(got / 1e6).toFixed(4)} USDC, esperado ~${(expected / 1e6).toFixed(4)} (${((got / expected - 1) * 100).toFixed(2)}%)`);

// Segundo depósito depois das taxas: a média de entrada sobe, e as taxas antigas não somem nem duplicam
const before = got;
mine += deposit(100n * U);
const f2 = feesEarned(st, mine, entryGrowth(ev).g)!;
const got2 = Number(f2.a) + Number(f2.b) / price;
ok(Math.abs(got2 / before - 1) < 0.02, `depositar mais não muda as taxas já ganhas (${(got2 / 1e6).toFixed(4)} USDC)`);

// Retirada de metade: as taxas caem pela metade (saíram junto)
const half = mine / 2n;
const out = nora.quoteRemove(st, half);
st.reserveA -= out.outA; st.reserveB -= out.outB; st.lpSupply -= half; mine -= half;
ev.push({ lp: -half, a: -out.outA, b: -out.outB });
const f3 = feesEarned(st, mine, entryGrowth(ev).g)!;
const got3 = Number(f3.a) + Number(f3.b) / price;
ok(Math.abs(got3 / (got2 / 2) - 1) < 0.02, `retirar metade leva metade das taxas (${(got3 / 1e6).toFixed(4)} USDC ficam)`);
ok(entryGrowth(ev).lp === mine, "o histórico explica todas as cotas");

if (fails) { console.log(`${fails} falha(s)`); process.exit(1); }
console.log("taxas das pools ok");
