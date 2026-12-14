# Feira Finance

**A DEX on Solana with every program written in Lean 4.** Trade crypto and tokenized stocks with up to 20x leverage, bet YES or NO on Brazilian events through PREDICT's pm-AMM, swap into a BRL stablecoin, and keep savings in a vault that only opens with a post-quantum signature. The upgrade key of every one of its programs is post-quantum too.

- **App (Solana devnet):** https://feirafinance-app.vercel.app
- **Demo video:** https://youtu.be/5i91zG2N5vA
- **Status:** devnet only, test tokens, no external audit yet. Internal audit: [`nora-defi/AUDIT.md`](nora-defi/AUDIT.md).

## Try it in two minutes

1. Open the app and connect Phantom (or any Wallet Standard wallet) set to **devnet**.
2. Press **"Pegar tokens de teste"** (get test tokens). You receive 100 tUSDC, 500 tBRS and a little devnet SOL for fees.
3. **Trade** (`#/acoes`): open a long or short on SOL, BTC, ETH or a tokenized stock. You can pay with tBRS or SOL: the app swaps it in our pool inside the same transaction.
4. **Prediction Markets** (`#/mercados`): buy YES or NO on "Will USD/BRL end 2026 above R$ 6.00?" in one transaction.
5. **Cofre** (`#/kofre`): create a vault, put in 10 tUSDC and take out 5. The withdrawal is authorized by a Winternitz signature checked on-chain, and our server pays the fee.
6. On the Cofre page, **"Quem pode mudar as regras?"** ("who can change the rules?") reads from chain who holds the upgrade key of each program.

The interface is in Portuguese. A short glossary: *Trocar* = swap · *Guardar / Tirar* = deposit / withdraw · *Cofre* = vault · *Chave-mestra* = upgrade authority · *SIM / NÃO* = YES / NO · *Pools de liquidez* = liquidity pools.

## What's inside

| Part | Code | What it does |
|---|---|---|
| Perps ("Trade") | `nora-defi/NoraDefi/Perps.lean` | Long/short on BTC, ETH and SOL up to 20x and on 7 tokenized stocks (Tesla, Nvidia, Apple, S&P 500 and Nasdaq 100 up to 10x; SpaceX and Anthropic up to 5x), against a USDC vault. Fees: 0.1% to open, 0.1% to close, 0.02% a day. Below 2.5% equity anyone can liquidate and earn 0.1% of the size |
| Price oracle | `defeira-app/server/oracle.mjs` and `Perps.lean` | A pull oracle: the server publishes the CoinGecko price when a trade needs it. On-chain, only the oracle key can post, each update moves at most 20%, and open, close and liquidate require a price at most 30 s old |
| Stock and coin swap | `nora-defi/NoraDefi/Spot.lean` | Nine desks swap USDC for tBTC, tETH, tTSLA and other test tokens at the perps market price, with a 0.3% fee |
| Brasil Markets | PREDICT's deployed pm-AMM, `defeira-app/src/lib/predict.ts` | YES/NO markets on Brazilian events. Buying is MintPair + SwapYesNo in one transaction, and paying with SOL or BRS adds a swap in our pool to that same transaction |
| AMM pools | `nora-defi/NoraDefi/Pool.lean` | x·y=k pools for USDC/BRS, SOL/USDC and SOL/BRS, with SPL LP tokens |
| Staking | `nora-defi/NoraDefi/Stake.lean` | Stake SOL, USDC or BRS and earn rewards streamed per second |
| Cofre | `nora-defi/NoraDefi/Kofre.lean` | Post-quantum vault: funds only move with a Winternitz signature over SHA-256 |
| Guardião | `nora-defi/NoraDefi/Guardiao.lean` | Post-quantum upgrade authority for the programs, including itself |
| Trending | `defeira-app/src/components/Radar.tsx` | Trending Solana pools from CoinGecko's on-chain API, with risk alerts computed from that data |
| Faucet and relayer | `defeira-app/server/faucet.mjs`, `defeira-app/server/kofre.mjs` | Test tokens on request, and a fee-paying relay for Cofre withdrawals |

## Built during the hackathon (December 1–8, 2026)

- **New:** the perps program with its oracle, liquidations and internal audit; the stock and coin swap program; Cofre; Guardião; Brasil Markets on PREDICT's pm-AMM; the SOL pools and staking (new instances of the existing programs); paying with any token; the faucet; the CoinGecko integration; and the whole web app (`defeira-app`).
- **Existed before (November 26, 2026) and unchanged since:** the AMM pool and staking programs (`Pool.lean`, `Stake.lean`) with their proofs, 54 Rust tests and the basic TypeScript client (`nora-defi/client/src/nora.ts`).

## Post-quantum security

Solana wallets and program upgrade authorities sign with Ed25519, which a large quantum computer would break with Shor's algorithm. An upgrade authority is also a single key: whoever holds it can replace a program and drain it.

**Cofre, the vault.** Funds sit in a token account owned by the PDA `["kofr", root]`. The program only releases them with a Winternitz one-time signature over SHA-256 (w = 256, 26 chains of 24-byte elements, 624-byte signature). No quantum shortcut is known for this: Grover only halves the security level.

- The signed message binds the program, the key root, the mint, the vault, the destination, the change account, the amount and a salt.
- The instruction has no signer, so anyone can submit it. Our relayer pays the fee and cannot change anything.
- Each key signs once: a withdrawal sends the amount out and everything else to the vault of the next key.
- Cost: about 337k compute units and 1,190 of 1,232 transaction bytes.

**Guardião, the upgrade authority.** A program's upgrade authority moves to the PDA `["gard", state]`. Guardião only calls the BPF Upgradeable Loader (Upgrade or SetAuthority, via CPI) when the order carries a valid Winternitz signature from the current key.

- The signed message includes the order number, the accounts, the SHA-256 of the new code (computed on-chain from the buffer) and the root of the next key.
- Guardião governs itself: not even our deploy key can upgrade it.
- The operator script (`nora-defi/client/scripts/guardiao.ts`) can take the 24 words from the keyboard instead of a file, and checks them against the key in force on-chain before signing anything.

**Who can upgrade each program on devnet (checked December 6, 2026):**

| Program | Upgrade authority |
|---|---|
| Cofre, AMM pools, staking, perps, stock and coin swap, Guardião | Guardião PDA `CYMTGax2w8QuwkryfKBHXyYAYrYzkAWV7EGSu46ZxhnY` (post-quantum) |

Perps and the swap were handed over on December 6 ([perps](https://explorer.solana.com/tx/Q7McQftQWSCWRcQt5Bbm9GFQzNSufCpwhjXk1jpH421zPoBrCCf4kUFCG635mm9nNJXVeep67dmpVDh5NbJbFhg?cluster=devnet), [swap](https://explorer.solana.com/tx/4guRmRuSYZuKUKJzoeSkzPUqZt9SihoVy94mH516CC419b1CDAfwkLCoKtr3j9dkJQEYfNJ2hx6r7g9TSVP1xg8S?cluster=devnet)). Only `NoraDefi/Pulse.lean`, which is not part of this submission, still uses the deploy wallet. The panel in the app always shows the current state, read live from chain.

**Proof on devnet:**

- [A user's first Cofre withdrawal](https://explorer.solana.com/tx/5quzaY9DLJ1BpKFgduEwquLy3foqyjdSt3cc5YDRDTeo3zMdVw8xTw5T9EotgJFj2SjfnYNmQLTvoNpEhhFwWroP?cluster=devnet): 10 tUSDC in the vault, 5 back to the user and 5 to the next key's vault.
- [Guardião upgrades the Cofre program](https://explorer.solana.com/tx/34RCKENJYaDxDywFzyNN9PBj5saGStoDu9p5yNW3vbuGJrvj4vpKxSHKiWUDKogvquByKoAoKf48Aai7fXCRdGeA?cluster=devnet) with a post-quantum signature (341,254 compute units).

**Scope and credit.** Guardião protects the code of the programs, not every key around them. User wallets such as Phantom still sign with Ed25519, and so do the operational keys inside the programs: the perps oracle, the perps admin (it can replace the oracle key, pause markets and move the vault's free liquidity, never the traders' reserve), the swap desks' admin and the staking reward funder. Cofre uses the same signature family as the Solana Winternitz Vault by Dean Little. To our knowledge, Feira is the first DEX that protects both user funds and the upgrade key of its own programs with post-quantum signatures.

## Machine-checked proofs

54 theorems, checked by the Lean kernel with no `sorry` and no custom axioms: 33 about the programs' math, and 21 about the pool's state after **any sequence of instructions from anyone**. Every program is compiled to sBPF with [lean-svm](https://github.com/aeyakovenko/lean-svm), the Lean 4 compiler by Anatoly Yakovenko that also builds his formally verified perps DEX, [percolator-lean](https://github.com/aeyakovenko/percolator-lean).

| Program | Theorems | What they guarantee |
|---|---|---|
| Pool | `swap_preserves_k`, `swap_never_drains`, `deposit_no_dilution`, `deposit_within_max`, `withdraw_no_dilution`, `withdraw_keeps_reserve` | x·y never decreases after a swap; deposits and withdrawals never dilute other LPs; a deposit never takes more than the user's maximum |
| Pool, whole state (`PoolModel.lean`) | `reachable_inv`, `reachable_never_drained`, `swapAB_k`, `swapBA_k`, `add_no_dilution`, `remove_no_dilution`, `fee_fixed`, `init_once` | From genesis, through any mix of init, deposits, swaps in both directions, withdrawals and direct donations to the vaults: recorded reserves never exceed the real vault balances; LP supply = minted LP + the locked `MIN_LIQ`; the fee can never change; `minOut`/`minA`/`minB` always hold; and even if every LP holder withdraws everything at once, both reserves stay positive |
| Stake | `accrual_never_overpays`, `fund_rate_solvent`, `accrual_bounded_by_period`, `recover_preserves_invariant`, plus 2 helper lemmas | For any set of stakers, the total paid never exceeds the rewards accrued; the admin only recovers what was never promised |
| Perps | `settle_conserves`, `settle_out_le_gain`, `capGain_le_size`, `loss_bounded_by_collateral`, `vault_solvent`, `liquidation_conserves`, `open_keeps_reserve` | Closing and liquidating conserve money; a trader never loses more than the collateral; paying a profit never leaves the vault negative |
| Spot | `buy_value_le_paid`, `sell_value_le_worth`, `fee_le_amount`, `round_trip_no_profit` | Rounding always favors the desk; buying and selling back never makes a profit |
| Cofre | `wots_no_domination`, `cs_lt`, `cs_le`, `checksum_digit_drops`, `cs_bounded`, `work_eq`, `work_cap`, `split_conserves` | Forging a signature by walking hash chains forward would require inverting SHA-256; verification costs at most 2,805 hash steps; amount + change = vault balance |
| Guardião | `seq_after_orders`, `root_after_order` | An accepted order can never be replayed; after an order, the key in force is the one that order signed |

**Limit:** the proofs cover the mathematical model. The runtime computes the same functions with `mulDiv64`, whose 128-bit correctness is proven in lean-svm, but there is no end-to-end proof yet that links each on-chain handler to its model. `PoolModel.lean` narrows that gap for the pool: it follows the handlers' `require` checks and writes one by one, and `PoolModelLink.lean` checks by `rfl` that it uses the exact same formulas as `Pool.lean`. Account checks (signers, owners, PDAs) are covered by tests, not proofs.

## Sponsor technology

**PREDICT pm-AMM.** Brasil Markets uses PREDICT's pm-AMM program as deployed on devnet (`8V872cTKfH1gC5zBvQhrQN2DXSmRNokPPjPsBE46MZNj`), with no fork. Our client was checked against the real devnet binary (downloaded and verified by SHA-256), and the tests run that binary in LiteSVM. The market "Will Palmeiras win the 2026 Copa do Brasil?" went through the whole lifecycle on devnet: created, traded, [resolved YES](https://explorer.solana.com/tx/2HzFQ8cubiUMBDmpCcHqQ4TLkM4vqoSk4j1oLd4kCjbVuEk6553XnqLGMdwrNJphtPvaRevqKyM9vuDUkNMmC5pP?cluster=devnet) on December 6 after Palmeiras won the final, and [redeemed](https://explorer.solana.com/tx/2DzpWqKC6ggpkcUA6e17oZ7sekNQaQYN6PoqnWh4QaePoDi1iwEDkVQ7Eyu6H2Mq2hM4zHzLPjuf8g6a7Fw3gJd8?cluster=devnet) by a winner in the app.

**CoinGecko API.** Six endpoints, all through our own server so the API key never reaches the browser:

- `simple/price` feeds the on-chain price oracle and the live prices across the app;
- `coins/{id}/ohlc` draws the candles on the trade screen;
- `coins/{id}/market_chart` draws the price charts;
- `coins/markets` supplies the asset icons;
- `onchain/networks/solana/trending_pools` and `onchain/networks/solana/pools/{address}` power Trending.

The proxy only allows these endpoints, caches each one for 30 seconds to 10 minutes, limits requests per IP, retries on rate limits and serves the last good answer when CoinGecko returns an error.

**Helius** provides the devnet RPC.

## Repository layout

```
nora-defi/
  NoraDefi/*.lean   programs and proofs
  build/*.so        compiled programs (sBPF v3)
  tests-svm/        Rust LiteSVM tests for pool and stake, with attacks
  client/           TypeScript client and operator scripts (deploy, oracle, Brasil Markets, Kofre, Guardião)
  scripts/          deploy scripts (devnet only; they refuse mainnet)
  AUDIT.md          internal audit
defeira-app/
  src/              React + Vite app
  api/, server/     Vercel functions: CoinGecko proxy, oracle publisher, faucet, Kofre relayer
  test/             LiteSVM tests against the compiled programs, and a Playwright end-to-end test
```

The detailed documentation is in Portuguese: [`nora-defi/README.md`](nora-defi/README.md) and [`defeira-app/README.md`](defeira-app/README.md).

## Build and test

```bash
# Lean 4 v4.36.0 (via elan) and lean-svm at the tested commit, next to nora-defi
git clone https://github.com/aeyakovenko/lean-svm ext/lean-svm
git -C ext/lean-svm checkout 1294084
cd nora-defi
lake build    # compiles every program and checks every proof
lake exe lean-svm build NoraDefi.Kofre NoraDefi.Kofre.entrypoint -o build/nora_kofre.so
# same for Pool, Stake, Perps, Spot and Guardiao

# Tests against the compiled programs
cd ../defeira-app && npm ci
npx tsx test/perps.test.ts
```

| Suite | Checks | What it covers |
|---|---|---|
| `defeira-app/test/perps.test.ts` | 56 | Perps, checking after every operation that the vault balance equals the pool plus traders' collateral |
| `defeira-app/test/spot.test.ts` | 32 | Stock and coin swap |
| `defeira-app/test/kofre.test.ts` | 27 | Cofre, including 12 attacks |
| `defeira-app/test/guardiao.test.ts` | 27 | Guardião with the real BPF Upgradeable Loader, including attacks and self-upgrade |
| `defeira-app/test/actions.test.ts` | 20 | App transaction routes (pay with any token) |
| `defeira-app/test/predict.test.ts` | 20 | Brasil Markets against PREDICT's real pm-AMM binary (dump it first, see below) |
| `defeira-app/test/kofre-relay.test.ts` | 15 | The fee-paying relayer |
| `defeira-app/test/guardiao-cli.test.ts` | 11 | The Guardião operator script end to end, against a fake RPC on LiteSVM |
| `defeira-app/test/faucet.test.ts` | 8 | Faucet |
| `nora-defi/client/test/ops-cli.test.ts` | 5 | The pool-price operator script end to end, against a fake RPC on LiteSVM |
| `defeira-app/test/e2e-kofre.ts` | 22 | Clicks through the real UI with a test wallet (needs Playwright and `npx vite`) |
| `nora-defi/tests-svm` (Rust) | 54 | Pool and stake, with attacks (`cargo run --release`) |

The Brasil Markets tests need PREDICT's devnet binaries:

```bash
mkdir -p nora-defi/pm-bin
solana program dump 8V872cTKfH1gC5zBvQhrQN2DXSmRNokPPjPsBE46MZNj nora-defi/pm-bin/pm_amm.so --url devnet
solana program dump metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s nora-defi/pm-bin/mpl_token_metadata.so --url devnet
```

## Known limitations

- **Devnet only.** Test tokens with no value, and no external audit yet.
- **Perps oracle.** A Feira key posts prices. The program limits each update to 20% and requires prices at most 30 s old, but whoever holds the oracle key could move the price within those limits. For mainnet the plan is Pyth.
- **Perps liquidity.** The vault is funded by the house only, and there is no funding rate between longs and shorts yet.
- **Brasil Markets.** Our admin key resolves each market, because pm-AMM has no oracle. Each market names its official source.
- **Devnet only.** Everything runs on devnet with test tokens that have no value. Nothing goes to mainnet without an audit and a legal review.
- **Not part of this submission.** `NoraDefi/Pulse.lean` (5-minute SOL up/down rounds) is in the repository and deployed on devnet, but it is switched off in the app.

## Hackathon entries

- Solana Foundation: Perps & Prediction Markets
- PREDICT: Best use of the pm-AMM
- CoinGecko × Superteam Long Tail: Trading & Financial Markets

## Third-party components

[lean-svm](https://github.com/aeyakovenko/lean-svm) (Lean 4 to sBPF compiler), PREDICT's [pm-AMM](https://github.com/Mattdgn/pm-amm) (used as deployed), SPL Token, Token-2022, Metaplex Token Metadata, the CoinGecko API, Helius RPC and TradingView Lightweight Charts.
