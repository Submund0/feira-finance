import { useCallback, useEffect, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter";
import { PublicKey, Transaction, TransactionInstruction, Keypair } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from "./token";
import * as nora from "./nora";
import type { FeiraConfig, Sym } from "./config";
import { tokenAccount } from "./actions";
import { asBuf } from "./pda";
import { toJson } from "./json";
import { tr } from "./i18n";

export interface StakeView {
  state: nora.StakePoolState;
  position: { address: PublicKey; state: nora.PositionState } | null;
  pending: bigint;
}

export interface FeiraState {
  pools: Record<string, nora.PoolState | null>;
  stake: Partial<Record<Sym, StakeView | null>>;
  /** Saldo por token. SOL = lamports da carteira (SOL nativo). */
  bal: Partial<Record<Sym, bigint>>;
  lp: Record<string, bigint>;
  decimals: Partial<Record<Sym, number>>;
  now: bigint;
}

const EMPTY: FeiraState = { pools: {}, stake: {}, bal: {}, lp: {}, decimals: { SOL: 9 }, now: BigInt(Math.floor(Date.now() / 1000)) };

export interface TxResult { ok: boolean; sig?: string; error?: string }

/** Estado on-chain da Feira + envio de transações pela carteira conectada. */
export function useFeira(cfg: FeiraConfig) {
  const { connection } = useConnection();
  const wallet = useWallet();
  const [data, setData] = useState<FeiraState>(EMPTY);
  const [loading, setLoading] = useState(true);
  const [rpcError, setRpcError] = useState(false);
  const owner = wallet.publicKey;

  const refresh = useCallback(async () => {
    try {
      const splSyms = cfg.symbols.filter((s) => !cfg.tokens[s]!.native);
      const stakeSyms = Object.keys(cfg.stake) as Sym[];
      const keys: PublicKey[] = [
        ...cfg.pools.map((p) => p.keys.pool),
        ...stakeSyms.map((s) => cfg.stake[s]!.pool),
        ...cfg.symbols.map((s) => cfg.tokens[s]!.mint),
      ];
      const userKeys = owner
        ? [...splSyms.map((s) => tokenAccount(cfg, s, owner)), ...cfg.pools.map((p) => getAssociatedTokenAddressSync(p.keys.lpMint, owner, true, TOKEN_PROGRAM_ID))]
        : [];
      const infos = await connection.getMultipleAccountsInfo([...keys, ...userKeys], "confirmed");
      let i = 0;
      const pools: FeiraState["pools"] = {};
      for (const p of cfg.pools) { const a = infos[i++]; pools[p.id] = a ? nora.decodePool(a.data) : null; }
      const stakeStates: Partial<Record<Sym, nora.StakePoolState>> = {};
      for (const s of stakeSyms) { const a = infos[i++]; if (a) stakeStates[s] = nora.decodeStakePool(a.data); }
      const decimals: FeiraState["decimals"] = { SOL: 9 };
      for (const s of cfg.symbols) { const a = infos[i++]; if (a) decimals[s] = a.data[44]; }
      const amount = (a: (typeof infos)[number]) => (a && a.data.length >= 72 ? asBuf(a.data).readBigUInt64LE(64) : 0n);
      const bal: FeiraState["bal"] = {};
      const lp: FeiraState["lp"] = {};
      if (owner) {
        for (const s of splSyms) bal[s] = amount(infos[i++]);
        for (const p of cfg.pools) lp[p.id] = amount(infos[i++]);
        bal.SOL = BigInt(await connection.getBalance(owner, "confirmed")); // sempre: paga as taxas
      }

      const slot = await connection.getSlot("confirmed");
      const now = BigInt((await connection.getBlockTime(slot)) ?? Math.floor(Date.now() / 1000));

      const stake: FeiraState["stake"] = {};
      for (const s of stakeSyms) {
        const state = stakeStates[s];
        if (!state) { stake[s] = null; continue; }
        let position: StakeView["position"] = null;
        if (owner) {
          const found = await connection.getProgramAccounts(cfg.stake[s]!.programId, {
            commitment: "confirmed",
            filters: [
              { dataSize: nora.POSITION_SIZE },
              { memcmp: { offset: 8, bytes: owner.toBase58() } },
              { memcmp: { offset: 40, bytes: cfg.stake[s]!.pool.toBase58() } },
            ],
          });
          if (found.length) {
            position = found
              .map((f) => ({ address: f.pubkey, state: nora.decodePosition(f.account.data) }))
              .sort((a, b) => (b.state.amount > a.state.amount ? 1 : -1))[0];
          }
        }
        stake[s] = { state, position, pending: position ? nora.pendingRewards(state, position.state, now) : 0n };
      }
      setData({ pools, stake, bal, lp, decimals, now });
      setRpcError(false);
    } catch (e) {
      console.error("refresh", e);
      setRpcError(true);
    } finally {
      setLoading(false);
    }
  }, [cfg, connection, owner]);

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 20_000);
    return () => clearInterval(t);
  }, [refresh]);

  const send = useCallback(
    async (ixs: TransactionInstruction[], signers: Keypair[] = []): Promise<TxResult> => {
      if (!owner || !wallet.sendTransaction) return { ok: false, error: tr("Conecte a carteira primeiro.", "Connect your wallet first.") };
      try {
        const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
        const tx = new Transaction({ feePayer: owner, blockhash, lastValidBlockHeight }).add(...ixs);
        const sig = await wallet.sendTransaction(tx, connection, { signers, preflightCommitment: "confirmed" });
        const conf = await connection.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
        if (conf.value.err) return { ok: false, sig, error: explain(toJson(conf.value.err)) };
        await refresh();
        return { ok: true, sig };
      } catch (e: unknown) {
        return { ok: false, error: explain(e instanceof Error ? e.message : String(e)) };
      }
    },
    [owner, wallet, connection, refresh],
  );

  return { data, loading, rpcError, refresh, send, owner };
}

/** Traduz os erros mais comuns para algo que o usuário entende. */
function explain(msg: string): string {
  if (/User rejected|rejected the request/i.test(msg))
    return tr("Transação cancelada na carteira. Se a Phantom avisou que ia falhar, confira se ela está no Modo Testnet, na rede Solana Devnet.", "Transaction cancelled in the wallet. If Phantom warned it would fail, check that it is in Testnet Mode on Solana Devnet.");
  if (/^Unexpected error$|Unexpected error/i.test(msg)) return tr("A carteira falhou ao enviar (erro interno da Phantom). Tente de novo.", "The wallet failed to send (internal Phantom error). Try again.");
  if (/insufficient (funds|lamports)|0x1\b/i.test(msg)) return tr("Saldo insuficiente (lembre de deixar um pouco de SOL para as taxas).", "Insufficient balance (remember to keep a little SOL for fees).");
  if (/InvalidArgument|invalid program argument/i.test(msg))
    return tr("O preço mudou além do slippage ou o valor é inválido. Atualize e tente de novo.", "The price moved beyond your slippage or the amount is invalid. Refresh and try again.");
  // carteira em outra rede: a Phantom simula e envia na rede escolhida nela, não na do app
  if (/Blockhash not found/i.test(msg)) return tr("A carteira está em outra rede. Na Phantom, ligue o Modo Testnet, escolha Solana Devnet e tente de novo.", "Your wallet is on another network. In Phantom, turn on Testnet Mode, pick Solana Devnet and try again.");
  if (/blockhash|expired/i.test(msg)) return tr("A rede demorou para confirmar. Tente de novo.", "The network took too long to confirm. Try again.");
  if (/no record of a prior credit|AccountNotFound/i.test(msg))
    return tr("A carteira não achou SOL para a taxa. Se você já pegou tokens de teste, a Phantom está fora da devnet: ligue o Modo Testnet e escolha Solana Devnet.", "The wallet found no SOL for the fee. If you already got test tokens, Phantom is off devnet: turn on Testnet Mode and pick Solana Devnet.");
  if (/too large|exceeds/i.test(msg)) return tr("Transação grande demais para a rede. Tente em duas etapas.", "Transaction too large for the network. Try it in two steps.");
  return msg.length > 180 ? msg.slice(0, 180) + "…" : msg;
}
