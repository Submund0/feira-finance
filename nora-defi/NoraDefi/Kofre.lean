/-
  NoraDefi.Kofre — Cofre pós-quântico da Defeira.

  O dinheiro (qualquer token SPL) fica numa conta de token do PDA ["kofr", raiz]. Para tirar,
  NÃO vale a assinatura Ed25519 de carteira nenhuma: só uma assinatura Winternitz (WOTS) sobre
  SHA-256, que um computador quântico não falsifica (ninguém consegue "voltar" um hash).

  Esquema (w = 256, elos de 24 bytes = 192 bits):
    - chave secreta: 26 números de 24 bytes (sk_0..sk_25);
    - cada corrente: x ← SHA256(i ‖ j ‖ x)[0..24], com i = corrente e j = passo (0..254);
    - chave pública: as 26 pontas (passo 255); a "raiz" do cofre = SHA256(ponta_0 ‖ … ‖ ponta_25);
    - mensagem: SHA256(programa ‖ raiz ‖ mint ‖ cofre ‖ destino ‖ troco ‖ valor ‖ sal);
      os 24 primeiros bytes são 24 dígitos (base 256) e o checksum Σ(255 − dígito) vira mais 2;
    - assinar = revelar, em cada corrente, o elo da posição do dígito;
    - verificar = andar cada corrente até o fim e conferir que a raiz bate.
  Cada chave só pode assinar UMA vez: o saque manda o valor ao destino e TODO o resto ao "troco",
  que é o cofre da próxima chave. Tudo isso (destino, troco, valor) está dentro da mensagem
  assinada, então ninguém troca as contas no caminho (nem quem envia a transação).

  Instrução 1 — Saque  [1, bump u8, raiz 32, valor u64, sal u64, assinatura 26×24]  (674 bytes)
    contas: [pdaAuth, mint, cofre(W), destino(W), troco(W), tokenProgram]
    Não precisa de assinante: quem paga a taxa pode ser qualquer um (a autorização é o WOTS).
-/
import LeanSVM

open LeanSVM
open LeanSVM.Math
open LeanSVM.CPI

namespace NoraDefi.Kofre

private abbrev tagKofre : UInt32 := 0x72666f6b -- "kofr" little-endian

abbrev msgDigits : UInt64 := 24   -- dígitos da mensagem (bytes do hash, base 256)
abbrev chains : UInt64 := 26      -- 24 da mensagem + 2 do checksum
abbrev elem : UInt64 := 24        -- bytes de cada elo
abbrev maxIters : UInt64 := 3000  -- teto de passos de hash por saque (o app sorteia o sal até caber)
abbrev ixSize : UInt64 := 674     -- 1 + 1 + 32 + 8 + 8 + 26·24
abbrev offBump : UInt64 := 1
abbrev offRoot : UInt64 := 2
abbrev offAmount : UInt64 := 34
abbrev offSig : UInt64 := 50

/-! Erros próprios (aparecem no log como "custom program error: 0x1" … "0x4"). -/
abbrev errDup  : UInt64 := Err.custom 1  -- contas repetidas
abbrev errWork : UInt64 := Err.custom 2  -- assinatura pede mais passos de hash que o teto
abbrev errRoot : UInt64 := Err.custom 3  -- as correntes não chegam à raiz do cofre (assinatura falsa)
abbrev errHash : UInt64 := Err.custom 4  -- a chamada de SHA-256 da rede falhou

/-! ### Modelo matemático puro (o porquê de ninguém falsificar sem inverter o hash) -/

/-- Checksum do Winternitz: quanto falta para cada dígito chegar ao fim da corrente. -/
def cs : List Nat → Nat
  | [] => 0
  | d :: ds => (255 - d) + cs ds

/-- `dominates m m'`: cada dígito de `m'` é ≥ o de `m` (dá para chegar andando só para a frente). -/
def dominates : List Nat → List Nat → Prop
  | [], [] => True
  | a :: as, b :: bs => a ≤ b ∧ dominates as bs
  | _, _ => False

/-- Todos os dígitos cabem em um byte. -/
def allLe : List Nat → Prop
  | [] => True
  | d :: ds => d ≤ 255 ∧ allLe ds

theorem cs_le : ∀ (m m' : List Nat), dominates m m' → allLe m' → cs m' ≤ cs m
  | [], [], _, _ => Nat.le_refl _
  | a :: as, b :: bs, hd, hl => by
      have hab : a ≤ b := hd.1
      have hb : b ≤ 255 := hl.1
      have ih := cs_le as bs hd.2 hl.2
      simp only [cs]; omega
  | [], _ :: _, hd, _ => by simp [dominates] at hd
  | _ :: _, [], hd, _ => by simp [dominates] at hd

/-- Se a mensagem forjada `m'` domina a assinada `m` e é diferente, o checksum dela é MENOR. -/
theorem cs_lt : ∀ (m m' : List Nat), dominates m m' → allLe m' → m ≠ m' → cs m' < cs m
  | [], [], _, _, hne => absurd rfl hne
  | a :: as, b :: bs, hd, hl, hne => by
      have hab : a ≤ b := hd.1
      have hb : b ≤ 255 := hl.1
      simp only [cs]
      by_cases h : a = b
      · subst h
        have hne' : as ≠ bs := fun e => hne (by rw [e])
        have ih := cs_lt as bs hd.2 hl.2 hne'
        omega
      · have hle := cs_le as bs hd.2 hl.2
        omega
  | [], _ :: _, hd, _, _ => by simp [dominates] at hd
  | _ :: _, [], hd, _, _ => by simp [dominates] at hd

/-- Checksum menor ⇒ algum dos 2 dígitos do checksum (alto, baixo) fica menor. -/
theorem checksum_digit_drops (s s' : Nat) (hlt : s' < s) :
    s' / 256 < s / 256 ∨ (s' / 256 = s / 256 ∧ s' % 256 < s % 256) := by
  omega

/-- **Nenhuma falsificação andando só para a frente**: se uma mensagem diferente `m'` tivesse todos
    os 24 dígitos ≥ os da mensagem assinada `m`, então os dígitos do checksum dela NÃO podem ser
    ambos ≥ os de `m`. Ou seja, para forjar, alguém teria de voltar pelo menos uma corrente, o
    que exige inverter o SHA-256 (o que nem computador quântico faz de forma eficiente). -/
theorem wots_no_domination (m m' : List Nat) (hd : dominates m m') (h255 : allLe m') (hne : m ≠ m') :
    ¬ (cs m / 256 ≤ cs m' / 256 ∧ cs m % 256 ≤ cs m' % 256) := by
  have := checksum_digit_drops _ _ (cs_lt m m' hd h255 hne)
  omega

/-- O checksum de 24 dígitos cabe em 2 dígitos (≤ 24·255 = 6120 < 65536). -/
theorem cs_bounded : ∀ (m : List Nat), cs m ≤ 255 * m.length
  | [] => Nat.le_refl _
  | d :: ds => by
      have ih := cs_bounded ds
      simp only [cs, List.length_cons]; omega

/-- O trabalho total de verificação (passos de hash nas 26 correntes) só depende do dígito alto do
    checksum: c + (255 − ⌊c/256⌋) + (255 − c mod 256) = 255·⌊c/256⌋ + 510. -/
theorem work_eq (c : Nat) (h : c / 256 ≤ 255) :
    c + (255 - c / 256) + (255 - c % 256) = 255 * (c / 256) + 510 := by
  omega

/-- Com o teto de 3000 passos, o pior caso aceito é exatamente 2805 passos (⌊c/256⌋ ≤ 9). -/
theorem work_cap (c : Nat) (h : c / 256 ≤ 255) (hcap : c + (255 - c / 256) + (255 - c % 256) ≤ 3000) :
    c + (255 - c / 256) + (255 - c % 256) ≤ 2805 := by
  omega

/-- **O saque conserva o dinheiro**: valor + troco = saldo do cofre. -/
theorem split_conserves (bal amt : Nat) (h : amt ≤ bal) : amt + (bal - amt) = bal := by omega

/-! ### Runtime -/

@[noinline] def requireNonDup (acc : AccountView) : SolanaM Unit := do
  let d ← rawLoadU8 acc
  SolanaM.require (d == ABI.nonDupMarker) errDup

@[noinline] def requireNonDup4 (a b c d : AccountView) : SolanaM Unit := do
  requireNonDup a
  requireNonDup b
  requireNonDup c
  requireNonDup d

/-- Anda `n` passos de uma corrente, começando no passo `j`: x ← SHA256(i ‖ j ‖ x)[0..24].
    Alterna entre dois buffers [i, j, x(24) …] (nunca escreve por cima do que está lendo) e
    devolve o buffer que ficou com o último elo. `dCur`/`dOth` descrevem (buffer, 26 bytes). -/
@[noinline] def chainSteps (dCur dOth cur oth : Ptr) (j n : UInt64) : SolanaM Ptr := do
  if h : n == 0 then return cur
  else
    storeU8 cur 1 j.toUInt8
    let rc ← sha256 dCur 1 (oth + 2)
    SolanaM.require (rc == 0) errHash
    chainSteps dOth dCur oth cur (j + 1) (n - 1)
termination_by n.toNat
decreasing_by
  have hne : n.toNat ≠ 0 := by
    intro hz
    have h0 : n = 0 := UInt64.toNat_inj.mp (by rw [hz]; rfl)
    exact h (by rw [h0]; rfl)
  have h1 : (1 : UInt64).toNat = 1 := rfl
  change (n - 1).toNat < n.toNat
  rw [UInt64.toNat_sub_of_le _ _ (UInt64.le_iff_toNat_le.mpr (by omega)), h1]
  omega

/-- Completa as correntes `i … i+n−1`: parte do elo revelado na assinatura, anda até o passo 255
    e guarda a ponta em `pk`. -/
@[noinline] def chainsLoop (dA dB bufA bufB digits pk sig : Ptr) (i n : UInt64) : SolanaM Unit := do
  if h : n == 0 then return ()
  else
    let d ← loadU8 digits i
    memcpy (bufA + 2) (sig + i * elem) elem
    storeU8 bufA 0 i.toUInt8
    storeU8 bufB 0 i.toUInt8
    let last ← chainSteps dA dB bufA bufB d.toUInt64 (255 - d.toUInt64)
    memcpy (pk + i * elem) (last + 2) elem
    chainsLoop dA dB bufA bufB digits pk sig (i + 1) (n - 1)
termination_by n.toNat
decreasing_by
  have hne : n.toNat ≠ 0 := by
    intro hz
    have h0 : n = 0 := UInt64.toNat_inj.mp (by rw [hz]; rfl)
    exact h (by rw [h0]; rfl)
  have h1 : (1 : UInt64).toNat = 1 := rfl
  change (n - 1).toNat < n.toNat
  rw [UInt64.toNat_sub_of_le _ _ (UInt64.le_iff_toNat_le.mpr (by omega)), h1]
  omega

/-- Checksum Σ(255 − dígito) dos dígitos `k … k+n−1`. -/
@[noinline] def checksumLoop (digits : Ptr) (k n acc : UInt64) : SolanaM UInt64 := do
  if h : n == 0 then return acc
  else
    let d ← loadU8 digits k
    checksumLoop digits (k + 1) (n - 1) (acc + (255 - d.toUInt64))
termination_by n.toNat
decreasing_by
  have hne : n.toNat ≠ 0 := by
    intro hz
    have h0 : n = 0 := UInt64.toNat_inj.mp (by rw [hz]; rfl)
    exact h (by rw [h0]; rfl)
  have h1 : (1 : UInt64).toNat = 1 := rfl
  change (n - 1).toNat < n.toNat
  rw [UInt64.toNat_sub_of_le _ _ (UInt64.le_iff_toNat_le.mpr (by omega)), h1]
  omega

@[noinline] private def handleWithdraw (a0 : AccountView) (progId ixPtr : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  SolanaM.require (ixLen == ixSize) Err.invalidInstructionData
  let pdaAuth  := a0
  let mint     ← AccountView.nextCursor pdaAuth
  let vaultTok ← AccountView.nextCursor mint
  let dst      ← AccountView.nextCursor vaultTok
  let change   ← AccountView.nextCursor dst
  let tokProg  ← AccountView.nextCursor change
  requireNonDup4 pdaAuth mint vaultTok dst
  requireNonDup4 change tokProg tokProg tokProg
  checkTokenOr2022Prog tokProg
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr mint) (AccountView.keyPtr tokProg)) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen mint) >= 82) Err.invalidAccountData
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr vaultTok) (AccountView.keyPtr tokProg)) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen vaultTok) >= 165) Err.invalidAccountData

  -- 1) Hash da mensagem: programa ‖ raiz ‖ mint ‖ cofre ‖ destino ‖ troco ‖ valor+sal
  let desc ← stackAlloc 112
  storeU64 desc 0 progId
  storeU64 desc 8 32
  storeU64 desc 16 (ixPtr + offRoot)
  storeU64 desc 24 32
  storeU64 desc 32 (AccountView.keyPtr mint)
  storeU64 desc 40 32
  storeU64 desc 48 (AccountView.keyPtr vaultTok)
  storeU64 desc 56 32
  storeU64 desc 64 (AccountView.keyPtr dst)
  storeU64 desc 72 32
  storeU64 desc 80 (AccountView.keyPtr change)
  storeU64 desc 88 32
  storeU64 desc 96 (ixPtr + offAmount)
  storeU64 desc 104 16
  let digits ← stackAlloc 32
  let rc ← sha256 desc 7 digits
  SolanaM.require (rc == 0) errHash

  -- 2) Checksum nos dígitos 24 e 25, e teto de trabalho (passos de hash)
  let c ← checksumLoop digits 0 msgDigits 0
  let cHi := c >>> 8
  let cLo := c &&& 0xff
  storeU8 digits 24 cHi.toUInt8
  storeU8 digits 25 cLo.toUInt8
  SolanaM.require (c + (255 - cHi) + (255 - cLo) <= maxIters) errWork

  -- 3) Completa as 26 correntes a partir dos elos revelados
  let bufA ← stackAlloc 40
  let bufB ← stackAlloc 40
  let dA ← stackAlloc 16
  let dB ← stackAlloc 16
  storeU64 dA 0 bufA
  storeU64 dA 8 26
  storeU64 dB 0 bufB
  storeU64 dB 8 26
  let pk ← stackAlloc 624
  chainsLoop dA dB bufA bufB digits pk (ixPtr + offSig) 0 chains

  -- 4) A raiz das 26 pontas tem que ser a raiz do cofre
  let pdesc ← stackAlloc 16
  storeU64 pdesc 0 pk
  storeU64 pdesc 8 624
  let rootCalc ← stackAlloc 32
  let rc2 ← sha256 pdesc 1 rootCalc
  SolanaM.require (rc2 == 0) errHash
  SolanaM.require (← pubkeyEq rootCalc (ixPtr + offRoot)) errRoot

  -- 5) Divide: o valor vai ao destino e TODO o resto ao troco (o cofre da próxima chave)
  let amount ← loadU64 ixPtr offAmount
  let bal ← AccountView.readDataU64 vaultTok 64
  let rest ← checkedSub64 bal amount
  let dec ← AccountView.readDataU8 mint 44
  let bump ← loadU8 ixPtr offBump
  if amount > 0 then
    tokenTransferCheckedSigned tokProg vaultTok mint dst pdaAuth amount dec tagKofre (ixPtr + offRoot) bump
  if rest > 0 then
    tokenTransferCheckedSigned tokProg vaultTok mint change pdaAuth rest dec tagKofre (ixPtr + offRoot) bump

def entrypoint (input : Ptr) : SolanaM Unit := do
  let (n, a0, ix, progId) ← Input.parseIxOnly input
  SolanaM.require (ix.len >= 1) Err.invalidInstructionData
  let op ← loadU8 ix.ptr 0
  if op == 1 then
    SolanaM.require (n >= 6) Err.notEnoughAccountKeys
    handleWithdraw a0 progId ix.ptr ix.len
  else
    SolanaM.fail Err.invalidInstructionData

end NoraDefi.Kofre
