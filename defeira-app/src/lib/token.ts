// Instruções de token (SPL Token e Token-2022) para o resto do app, no lugar do antigo @solana/spl-token
// (que só funciona com a web3.js 1). Mesmos nomes e argumentos de antes, para cada arquivo só trocar o
// import; por dentro usa os clientes oficiais @solana-program/token e @solana-program/token-2022.
//
// As instruções voltam como TransactionInstruction da web3.js 3 (as do Kit têm outro formato),
// porque o app inteiro monta, simula e assina com essa classe.
import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import type { AccountInfo } from "@solana/web3.js";
import { createNoopSigner, isSignerRole, isWritableRole } from "@solana/kit";
import type { Address, Instruction } from "@solana/kit";
import {
  getCreateAssociatedTokenIdempotentInstruction, getMintToInstruction, getInitializeMint2Instruction,
  getInitializeAccount3Instruction, getTransferInstruction, getTransferCheckedInstruction,
  getSyncNativeInstruction, getCloseAccountInstruction,
} from "@solana-program/token";
import { getMintDecoder as getMint2022Decoder, getTokenSize } from "@solana-program/token-2022";
import type { ExtensionArgs } from "@solana-program/token-2022";
import { ataOf, TOKEN_PROGRAM, TOKEN_2022_PROGRAM, NATIVE_MINT as NATIVE } from "./pda";

export const TOKEN_PROGRAM_ID = TOKEN_PROGRAM;
export const TOKEN_2022_PROGRAM_ID = TOKEN_2022_PROGRAM;
export const NATIVE_MINT = NATIVE;
export const MINT_SIZE = 82;
export const ACCOUNT_SIZE = 165;

type Amount = number | bigint;
const addr = (k: PublicKey) => k.toBase58() as Address;
const signer = (k: PublicKey) => createNoopSigner(addr(k));
const prog = (p: PublicKey) => ({ programAddress: addr(p) });

/** Instrução no formato do Kit → TransactionInstruction da web3.js. */
export function legacy(ix: Instruction): TransactionInstruction {
  return new TransactionInstruction({
    programId: new PublicKey(ix.programAddress),
    keys: (ix.accounts ?? []).map((a) => ({ pubkey: new PublicKey(a.address), isSigner: isSignerRole(a.role), isWritable: isWritableRole(a.role) })),
    data: new Uint8Array(ix.data ?? []),
  });
}

/** Igual a getAssociatedTokenAddressSync(mint, owner, allowOwnerOffCurve, programId) do spl-token. */
export function getAssociatedTokenAddressSync(mint: PublicKey, owner: PublicKey, allowOwnerOffCurve = false, programId = TOKEN_PROGRAM_ID): PublicKey {
  if (!allowOwnerOffCurve && !PublicKey.isOnCurve(owner.toBytes())) throw new Error("dono fora da curva: use allowOwnerOffCurve");
  return ataOf(mint, owner, programId);
}

export function createAssociatedTokenAccountIdempotentInstruction(payer: PublicKey, ata: PublicKey, owner: PublicKey, mint: PublicKey, programId = TOKEN_PROGRAM_ID) {
  return legacy(getCreateAssociatedTokenIdempotentInstruction({ payer: signer(payer), ata: addr(ata), owner: addr(owner), mint: addr(mint), tokenProgram: addr(programId) }));
}

export function createMintToInstruction(mint: PublicKey, destination: PublicKey, authority: PublicKey, amount: Amount, _multi: unknown[] = [], programId = TOKEN_PROGRAM_ID) {
  return legacy(getMintToInstruction({ mint: addr(mint), token: addr(destination), mintAuthority: signer(authority), amount: BigInt(amount) }, prog(programId)));
}

export function createInitializeMint2Instruction(mint: PublicKey, decimals: number, mintAuthority: PublicKey, freezeAuthority: PublicKey | null, programId = TOKEN_PROGRAM_ID) {
  return legacy(getInitializeMint2Instruction({ mint: addr(mint), decimals, mintAuthority: addr(mintAuthority), freezeAuthority: freezeAuthority ? addr(freezeAuthority) : null }, prog(programId)));
}

export function createInitializeAccount3Instruction(account: PublicKey, mint: PublicKey, owner: PublicKey, programId = TOKEN_PROGRAM_ID) {
  return legacy(getInitializeAccount3Instruction({ account: addr(account), mint: addr(mint), owner: addr(owner) }, prog(programId)));
}

export function createTransferInstruction(source: PublicKey, destination: PublicKey, owner: PublicKey, amount: Amount, _multi: unknown[] = [], programId = TOKEN_PROGRAM_ID) {
  return legacy(getTransferInstruction({ source: addr(source), destination: addr(destination), authority: signer(owner), amount: BigInt(amount) }, prog(programId)));
}

export function createTransferCheckedInstruction(source: PublicKey, mint: PublicKey, destination: PublicKey, owner: PublicKey, amount: Amount, decimals: number, _multi: unknown[] = [], programId = TOKEN_PROGRAM_ID) {
  return legacy(getTransferCheckedInstruction({ source: addr(source), mint: addr(mint), destination: addr(destination), authority: signer(owner), amount: BigInt(amount), decimals }, prog(programId)));
}

export function createSyncNativeInstruction(account: PublicKey, programId = TOKEN_PROGRAM_ID) {
  return legacy(getSyncNativeInstruction({ account: addr(account) }, prog(programId)));
}

export function createCloseAccountInstruction(account: PublicKey, destination: PublicKey, authority: PublicKey, _multi: unknown[] = [], programId = TOKEN_PROGRAM_ID) {
  return legacy(getCloseAccountInstruction({ account: addr(account), destination: addr(destination), owner: signer(authority) }, prog(programId)));
}

/** Tamanho de um mint Token-2022 sem extensões (o app só cria mints assim). */
export function getMintLen(extensions: unknown[] = []): number {
  if (extensions.length) throw new Error("getMintLen: extensões não são usadas neste app");
  return MINT_SIZE;
}

/** Extensões que a conta de token precisa ter por causa das extensões do mint (igual ao spl-token). */
const ACCOUNT_EXT_FOR: Record<string, ExtensionArgs | null> = {
  TransferFeeConfig: { __kind: "TransferFeeAmount", withheldAmount: 0n },
  NonTransferable: { __kind: "NonTransferableAccount" },
  TransferHook: { __kind: "TransferHookAccount", transferring: false },
  PausableConfig: { __kind: "PausableAccount" },
};

/** Tamanho certo de uma conta de token para este mint (substitui getAccountLenForMint(unpackMint(...))). */
export function tokenAccountLenForMint(mintInfo: AccountInfo<Uint8Array>): number {
  if (mintInfo.owner.equals(TOKEN_PROGRAM_ID)) return ACCOUNT_SIZE;
  if (!mintInfo.owner.equals(TOKEN_2022_PROGRAM_ID)) throw new Error(`conta ${mintInfo.owner.toBase58()} não é um mint SPL`);
  const mint = getMint2022Decoder().decode(mintInfo.data);
  const exts = mint.extensions.__option === "Some" ? mint.extensions.value : [];
  const need: ExtensionArgs[] = [];
  for (const e of exts) {
    if (e.__kind === "ConfidentialTransferFee") throw new Error("mint com taxa confidencial: tamanho da conta não suportado aqui");
    const x = ACCOUNT_EXT_FOR[e.__kind];
    if (x) need.push(x);
  }
  return need.length ? getTokenSize(need) : ACCOUNT_SIZE;
}
