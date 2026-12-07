/-
  NoraDefi.Stake — Stake de um token (USDC ou BRS) com fundo de recompensas distribuído
  no tempo (modelo "reward per share", estilo Synthetix StakingRewards).

  Você implanta UM programa e cria DUAS pools: uma de USDC e outra de BRS. Cada pool
  paga recompensa no mesmo token que recebe em stake.

  Garantias de desenho:
    * O principal fica num vault separado do fundo de recompensas. A matemática de
      recompensa nunca encosta no dinheiro em stake.
    * As recompensas acumuladas nunca passam do que foi depositado (`accrued ≤ funded`,
      ver teoremas). O admin só recupera, depois do fim do período, o que NÃO foi acumulado.
    * Enquanto o total em stake for menor que `minStake`, nada é acumulado. Isso evita
      overflow em `reward·SCALE/total` com totais minúsculos, e o valor fica recuperável.
    * Os vaults são verificados on-chain com uma transferência assinada de 0, como na pool.

  Layout da StakePool (208 bytes):
    [0] init u8 | [1] bump u8 | [2] decimals u8
    [8..40]    admin       : Pubkey
    [40..72]   stakeVault  : Pubkey
    [72..104]  rewardVault : Pubkey
    [104..136] pdaAuth     : Pubkey  (seeds ["stak", pool, bump])
    [136] totalStaked  [144] accPerShare (×1e9)  [152] rewardRate (unid.×1e9 por segundo)
    [160] lastUpdate (unix)  [168] periodEnd (unix)
    [176] accrued (acumulado p/ stakers)  [184] funded  [192] recovered  [200] minStake

  Layout da Position (96 bytes):
    [0] init | [8..40] owner | [40..72] pool | [72] amount | [80] rewardDebt | [88] pending

  Instruções:
    0 InitPool     [0, bump:u8, minStake:u64]
       [admin(S), pool(S,W), pdaAuth, mint, stakeVault(W), rewardVault(W), tokProg]
    1 Fund         [1, amount:u64, duration:u64]
       [admin(S), pool(W), mint, adminSrc(W), rewardVault(W), tokProg]
    2 InitPosition [2]
       [owner(S), position(S,W), pool]
    3 Stake        [3, amount:u64]
       [owner(S), pool(W), position(W), mint, ownerSrc(W), stakeVault(W), tokProg]
    4 Unstake      [4, amount:u64]
       [owner(S), pool(W), position(W), pdaAuth, mint, stakeVault(W), ownerDst(W), tokProg]
    5 Claim        [5]
       [owner(S), pool(W), position(W), pdaAuth, mint, rewardVault(W), ownerDst(W), tokProg]
    6 Recover      [6]   (só admin, só depois de periodEnd)
       [admin(S), pool(W), pdaAuth, mint, rewardVault(W), adminDst(W), tokProg]
-/
import LeanSVM

open LeanSVM
open LeanSVM.Math
open LeanSVM.CPI

namespace NoraDefi.Stake

private abbrev tagStake : UInt32 := 0x6b617473 -- "stak" little-endian
abbrev SCALE : UInt64 := 1000000000

private abbrev pInit : UInt64 := 0
private abbrev pBump : UInt64 := 1
private abbrev pDec  : UInt64 := 2
private abbrev pAdmin : UInt64 := 8
private abbrev pStakeVault : UInt64 := 40
private abbrev pRewardVault : UInt64 := 72
private abbrev pPda : UInt64 := 104
private abbrev pTotal : UInt64 := 136
private abbrev pAcc : UInt64 := 144
private abbrev pRate : UInt64 := 152
private abbrev pLast : UInt64 := 160
private abbrev pEnd : UInt64 := 168
private abbrev pAccrued : UInt64 := 176
private abbrev pFunded : UInt64 := 184
private abbrev pRecovered : UInt64 := 192
private abbrev pMinStake : UInt64 := 200
private abbrev poolSize : UInt64 := 208

private abbrev qInit : UInt64 := 0
private abbrev qOwner : UInt64 := 8
private abbrev qPool : UInt64 := 40
private abbrev qAmount : UInt64 := 72
private abbrev qDebt : UInt64 := 80
private abbrev qPending : UInt64 := 88
private abbrev posSize : UInt64 := 96

/-! ### Modelo matemático puro -/

/-- Incremento do acumulador por cota quando `reward` é distribuído entre `total` cotas. -/
def accInc (reward total : Nat) : Nat := reward * 1000000000 / total

/-- Quanto um staker com `s` cotas ganha de um incremento `inc` do acumulador. -/
def earned (s inc : Nat) : Nat := s * inc / 1000000000

/-- Soma dos ganhos de uma lista de stakers. -/
def totalEarned (stakes : List Nat) (inc : Nat) : Nat :=
  (stakes.map (fun s => earned s inc)).sum

/-! ### Contas duplicadas: toda conta precisa ser única (ver NoraDefi.Pool). -/

@[noinline] def requireNonDup (acc : AccountView) : SolanaM Unit := do
  let d ← rawLoadU8 acc
  SolanaM.require (d == ABI.nonDupMarker) Err.invalidArgument

@[noinline] def requireNonDup4 (a b c d : AccountView) : SolanaM Unit := do
  requireNonDup a
  requireNonDup b
  requireNonDup c
  requireNonDup d

/-! ### Helpers de runtime -/

@[inline] private def readUnixTs : SolanaM UInt64 := do
  let buf ← stackAlloc 40
  let rc ← getClock buf
  SolanaM.require (rc == 0) Err.unsupportedSysvar
  loadU64 buf 32

@[noinline] private def checkPool (pool : AccountView) (progId : Ptr) : SolanaM Unit := do
  SolanaM.require (← AccountView.isWritable pool) Err.invalidAccountData
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr pool) progId) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen pool) == poolSize) Err.invalidAccountData
  SolanaM.require ((← AccountView.readDataU8 pool pInit) == 1) Err.uninitializedAccount

@[noinline] private def requireStored (acc0 acc : AccountView) (off : UInt64) : SolanaM Unit := do
  SolanaM.require (← pubkeyEq (AccountView.dataPtr acc0 + off) (AccountView.keyPtr acc)) Err.invalidAccountData

/-- Posição válida: deste programa, inicializada, do `owner` e desta `pool`. -/
@[noinline] private def checkPosition (pos owner pool : AccountView) (progId : Ptr) : SolanaM Unit := do
  SolanaM.require (← AccountView.isWritable pos) Err.invalidAccountData
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr pos) progId) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen pos) == posSize) Err.invalidAccountData
  SolanaM.require ((← AccountView.readDataU8 pos qInit) == 1) Err.uninitializedAccount
  requireStored pos owner qOwner
  requireStored pos pool qPool

@[noinline] private def transferIn (tokProg src mint vault user : AccountView) (amt : UInt64) (dec : UInt8) :
    SolanaM UInt64 := do
  let before ← AccountView.readDataU64 vault 64
  tokenTransferChecked tokProg src mint vault user amt dec
  let after ← AccountView.readDataU64 vault 64
  checkedSub64 after before

@[noinline] private def signedOut (tokProg vault mint dst pdaAuth pool : AccountView) (amt : UInt64) (dec bump : UInt8) :
    SolanaM Unit := do
  tokenTransferCheckedSigned tokProg vault mint dst pdaAuth amt dec tagStake (AccountView.keyPtr pool) bump

/-- Acumula as recompensas de `lastUpdate` até `min(now, periodEnd)`. -/
@[noinline] private def updatePool (pool : AccountView) (now : UInt64) : SolanaM Unit := do
  let last  ← AccountView.readDataU64 pool pLast
  let pend  ← AccountView.readDataU64 pool pEnd
  let t := if now < pend then now else pend
  if t > last then
    let total ← AccountView.readDataU64 pool pTotal
    let minS  ← AccountView.readDataU64 pool pMinStake
    if total >= minS then
      let rate    ← AccountView.readDataU64 pool pRate
      let reward  ← mulDiv64 rate (t - last) SCALE
      let inc     ← mulDiv64 reward SCALE total
      let acc     ← AccountView.readDataU64 pool pAcc
      let accrued ← AccountView.readDataU64 pool pAccrued
      AccountView.writeDataU64 pool pAcc (← checkedAdd64 acc inc)
      AccountView.writeDataU64 pool pAccrued (← checkedAdd64 accrued reward)
    AccountView.writeDataU64 pool pLast t

/-- Move o ganho desde o último acerto para `pending` e zera a dívida. -/
@[noinline] private def settle (pool pos : AccountView) : SolanaM Unit := do
  let acc  ← AccountView.readDataU64 pool pAcc
  let amt  ← AccountView.readDataU64 pos qAmount
  let debt ← AccountView.readDataU64 pos qDebt
  let pen  ← AccountView.readDataU64 pos qPending
  let delta ← checkedSub64 acc debt
  let gain ← mulDiv64 amt delta SCALE
  AccountView.writeDataU64 pos qPending (← checkedAdd64 pen gain)
  AccountView.writeDataU64 pos qDebt acc

/-! ### Handlers -/

@[noinline] private def handleInitPool (a0 : AccountView) (progId ixPtr : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  SolanaM.require (ixLen >= 10) Err.invalidInstructionData
  let admin       := a0
  let pool        ← AccountView.nextCursor admin
  let pdaAuth     ← AccountView.nextCursor pool
  let mint        ← AccountView.nextCursor pdaAuth
  let stakeVault  ← AccountView.nextCursor mint
  let rewardVault ← AccountView.nextCursor stakeVault
  let tokProg     ← AccountView.nextCursor rewardVault
  requireNonDup4 admin pool pdaAuth mint
  requireNonDup4 stakeVault rewardVault tokProg tokProg

  SolanaM.require (← AccountView.isSigner admin) Err.missingRequiredSignature
  SolanaM.require (← AccountView.isSigner pool) Err.missingRequiredSignature
  SolanaM.require (← AccountView.isWritable pool) Err.invalidAccountData
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr pool) progId) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen pool) == poolSize) Err.invalidAccountData
  SolanaM.require ((← AccountView.readDataU8 pool pInit) == 0) Err.accountAlreadyInitialized
  checkTokenOr2022Prog tokProg
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr mint) (AccountView.keyPtr tokProg)) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen mint) >= 82) Err.invalidAccountData
  SolanaM.require (!(← pubkeyEq (AccountView.keyPtr stakeVault) (AccountView.keyPtr rewardVault))) Err.invalidArgument

  let bump     ← loadU8  ixPtr 1
  let minStake ← loadU64 ixPtr 2
  SolanaM.require (minStake > 0) Err.invalidArgument
  let dec ← AccountView.readDataU8 mint 44

  -- Prova de posse dos dois vaults pelo PDA ["stak", pool, bump]
  signedOut tokProg stakeVault mint stakeVault pdaAuth pool 0 dec bump
  signedOut tokProg rewardVault mint rewardVault pdaAuth pool 0 dec bump

  let now ← readUnixTs
  zeroWords (AccountView.dataPtr pool) 0 (poolSize >>> 3)
  AccountView.writeDataU8 pool pInit 1
  AccountView.writeDataU8 pool pBump bump
  AccountView.writeDataU8 pool pDec dec
  pubkeyCopy (AccountView.dataPtr pool + pAdmin) (AccountView.keyPtr admin)
  pubkeyCopy (AccountView.dataPtr pool + pStakeVault) (AccountView.keyPtr stakeVault)
  pubkeyCopy (AccountView.dataPtr pool + pRewardVault) (AccountView.keyPtr rewardVault)
  pubkeyCopy (AccountView.dataPtr pool + pPda) (AccountView.keyPtr pdaAuth)
  AccountView.writeDataU64 pool pLast now
  AccountView.writeDataU64 pool pEnd now
  AccountView.writeDataU64 pool pMinStake minStake

@[noinline] private def handleFund (a0 : AccountView) (progId ixPtr : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  SolanaM.require (ixLen >= 17) Err.invalidInstructionData
  let admin       := a0
  let pool        ← AccountView.nextCursor admin
  let mint        ← AccountView.nextCursor pool
  let adminSrc    ← AccountView.nextCursor mint
  let rewardVault ← AccountView.nextCursor adminSrc
  let tokProg     ← AccountView.nextCursor rewardVault
  requireNonDup4 admin pool mint adminSrc
  requireNonDup4 rewardVault tokProg tokProg tokProg
  SolanaM.require (← AccountView.isSigner admin) Err.missingRequiredSignature
  checkPool pool progId
  checkTokenOr2022Prog tokProg
  requireStored pool admin pAdmin
  requireStored pool rewardVault pRewardVault

  let amount   ← loadU64 ixPtr 1
  let duration ← loadU64 ixPtr 9
  SolanaM.require (amount > 0 && duration > 0) Err.invalidArgument

  let now ← readUnixTs
  updatePool pool now
  let pend ← AccountView.readDataU64 pool pEnd
  let rate ← AccountView.readDataU64 pool pRate
  -- O que ainda não foi acumulado do período atual é reaproveitado no novo período
  let leftover ← if now < pend then mulDiv64 rate (pend - now) SCALE else pure 0
  let dec ← AccountView.readDataU8 pool pDec
  let got ← transferIn tokProg adminSrc mint rewardVault admin amount dec
  SolanaM.require (got > 0) Err.invalidArgument
  let budget ← checkedAdd64 got leftover
  -- Taxa com 9 casas de precisão (unid.·1e9 por segundo): a perda por arredondamento é desprezível
  let newRate ← mulDiv64 budget SCALE duration
  SolanaM.require (newRate > 0) Err.invalidArgument
  AccountView.writeDataU64 pool pRate newRate
  AccountView.writeDataU64 pool pLast now
  AccountView.writeDataU64 pool pEnd (← checkedAdd64 now duration)
  let funded ← AccountView.readDataU64 pool pFunded
  AccountView.writeDataU64 pool pFunded (← checkedAdd64 funded got)

@[noinline] private def handleInitPosition (a0 : AccountView) (progId ixPtr : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  let owner := a0
  let pos   ← AccountView.nextCursor owner
  let pool  ← AccountView.nextCursor pos
  requireNonDup4 owner pos pool pool
  SolanaM.require (ixLen >= 1) Err.invalidInstructionData
  SolanaM.require (← AccountView.isSigner owner) Err.missingRequiredSignature
  SolanaM.require (← AccountView.isSigner pos) Err.missingRequiredSignature
  SolanaM.require (← AccountView.isWritable pos) Err.invalidAccountData
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr pos) progId) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen pos) == posSize) Err.invalidAccountData
  SolanaM.require ((← AccountView.readDataU8 pos qInit) == 0) Err.accountAlreadyInitialized
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr pool) progId) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen pool) == poolSize) Err.invalidAccountData
  SolanaM.require ((← AccountView.readDataU8 pool pInit) == 1) Err.uninitializedAccount
  zeroWords (AccountView.dataPtr pos) 0 (posSize >>> 3)
  AccountView.writeDataU8 pos qInit 1
  pubkeyCopy (AccountView.dataPtr pos + qOwner) (AccountView.keyPtr owner)
  pubkeyCopy (AccountView.dataPtr pos + qPool) (AccountView.keyPtr pool)
  -- Começa com a dívida no acumulador atual: não ganha recompensa retroativa
  AccountView.writeDataU64 pos qDebt (← AccountView.readDataU64 pool pAcc)

@[noinline] private def handleStake (a0 : AccountView) (progId ixPtr : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  SolanaM.require (ixLen >= 9) Err.invalidInstructionData
  let owner      := a0
  let pool       ← AccountView.nextCursor owner
  let pos        ← AccountView.nextCursor pool
  let mint       ← AccountView.nextCursor pos
  let ownerSrc   ← AccountView.nextCursor mint
  let stakeVault ← AccountView.nextCursor ownerSrc
  let tokProg    ← AccountView.nextCursor stakeVault
  requireNonDup4 owner pool pos mint
  requireNonDup4 ownerSrc stakeVault tokProg tokProg
  SolanaM.require (← AccountView.isSigner owner) Err.missingRequiredSignature
  checkPool pool progId
  checkPosition pos owner pool progId
  checkTokenOr2022Prog tokProg
  requireStored pool stakeVault pStakeVault
  let amount ← loadU64 ixPtr 1
  SolanaM.require (amount > 0) Err.invalidArgument

  updatePool pool (← readUnixTs)
  settle pool pos
  let dec ← AccountView.readDataU8 pool pDec
  let got ← transferIn tokProg ownerSrc mint stakeVault owner amount dec
  SolanaM.require (got == amount) Err.invalidArgument
  AccountView.writeDataU64 pos qAmount (← checkedAdd64 (← AccountView.readDataU64 pos qAmount) amount)
  AccountView.writeDataU64 pool pTotal (← checkedAdd64 (← AccountView.readDataU64 pool pTotal) amount)

@[noinline] private def handleUnstake (a0 : AccountView) (progId ixPtr : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  SolanaM.require (ixLen >= 9) Err.invalidInstructionData
  let owner      := a0
  let pool       ← AccountView.nextCursor owner
  let pos        ← AccountView.nextCursor pool
  let pdaAuth    ← AccountView.nextCursor pos
  let mint       ← AccountView.nextCursor pdaAuth
  let stakeVault ← AccountView.nextCursor mint
  let ownerDst   ← AccountView.nextCursor stakeVault
  let tokProg    ← AccountView.nextCursor ownerDst
  requireNonDup4 owner pool pos pdaAuth
  requireNonDup4 mint stakeVault ownerDst tokProg
  SolanaM.require (← AccountView.isSigner owner) Err.missingRequiredSignature
  checkPool pool progId
  checkPosition pos owner pool progId
  checkTokenOr2022Prog tokProg
  requireStored pool stakeVault pStakeVault
  requireStored pool pdaAuth pPda
  let amount ← loadU64 ixPtr 1
  SolanaM.require (amount > 0) Err.invalidArgument

  updatePool pool (← readUnixTs)
  settle pool pos
  -- Nunca saca mais do que a própria posição tem
  let newAmt ← checkedSub64 (← AccountView.readDataU64 pos qAmount) amount Err.insufficientFunds
  let newTot ← checkedSub64 (← AccountView.readDataU64 pool pTotal) amount Err.insufficientFunds
  AccountView.writeDataU64 pos qAmount newAmt
  AccountView.writeDataU64 pool pTotal newTot
  let dec  ← AccountView.readDataU8 pool pDec
  let bump ← AccountView.readDataU8 pool pBump
  signedOut tokProg stakeVault mint ownerDst pdaAuth pool amount dec bump

@[noinline] private def handleClaim (a0 : AccountView) (progId ixPtr : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  let owner       := a0
  let pool        ← AccountView.nextCursor owner
  let pos         ← AccountView.nextCursor pool
  let pdaAuth     ← AccountView.nextCursor pos
  let mint        ← AccountView.nextCursor pdaAuth
  let rewardVault ← AccountView.nextCursor mint
  let ownerDst    ← AccountView.nextCursor rewardVault
  let tokProg     ← AccountView.nextCursor ownerDst
  requireNonDup4 owner pool pos pdaAuth
  requireNonDup4 mint rewardVault ownerDst tokProg
  SolanaM.require (ixLen >= 1) Err.invalidInstructionData
  SolanaM.require (← AccountView.isSigner owner) Err.missingRequiredSignature
  checkPool pool progId
  checkPosition pos owner pool progId
  checkTokenOr2022Prog tokProg
  requireStored pool rewardVault pRewardVault
  requireStored pool pdaAuth pPda

  updatePool pool (← readUnixTs)
  settle pool pos
  let pay ← AccountView.readDataU64 pos qPending
  SolanaM.require (pay > 0) Err.insufficientFunds
  AccountView.writeDataU64 pos qPending 0
  let dec  ← AccountView.readDataU8 pool pDec
  let bump ← AccountView.readDataU8 pool pBump
  signedOut tokProg rewardVault mint ownerDst pdaAuth pool pay dec bump

@[noinline] private def handleRecover (a0 : AccountView) (progId ixPtr : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  let admin       := a0
  let pool        ← AccountView.nextCursor admin
  let pdaAuth     ← AccountView.nextCursor pool
  let mint        ← AccountView.nextCursor pdaAuth
  let rewardVault ← AccountView.nextCursor mint
  let adminDst    ← AccountView.nextCursor rewardVault
  let tokProg     ← AccountView.nextCursor adminDst
  requireNonDup4 admin pool pdaAuth mint
  requireNonDup4 rewardVault adminDst tokProg tokProg
  SolanaM.require (ixLen >= 1) Err.invalidInstructionData
  SolanaM.require (← AccountView.isSigner admin) Err.missingRequiredSignature
  checkPool pool progId
  checkTokenOr2022Prog tokProg
  requireStored pool admin pAdmin
  requireStored pool rewardVault pRewardVault
  requireStored pool pdaAuth pPda

  let now ← readUnixTs
  SolanaM.require (now >= (← AccountView.readDataU64 pool pEnd)) Err.invalidArgument
  updatePool pool now
  let funded    ← AccountView.readDataU64 pool pFunded
  let accrued   ← AccountView.readDataU64 pool pAccrued
  let recovered ← AccountView.readDataU64 pool pRecovered
  -- Só o que NUNCA foi prometido aos stakers
  let free ← checkedSub64 (← checkedSub64 funded accrued) recovered
  SolanaM.require (free > 0) Err.insufficientFunds
  AccountView.writeDataU64 pool pRecovered (← checkedAdd64 recovered free)
  let dec  ← AccountView.readDataU8 pool pDec
  let bump ← AccountView.readDataU8 pool pBump
  signedOut tokProg rewardVault mint adminDst pdaAuth pool free dec bump

def entrypoint (input : Ptr) : SolanaM Unit := do
  let (n, a0, ix, progId) ← Input.parseIxOnly input
  SolanaM.require (ix.len >= 1) Err.invalidInstructionData
  let op ← loadU8 ix.ptr 0
  if op == 0 then
    SolanaM.require (n >= 7) Err.notEnoughAccountKeys
    handleInitPool a0 progId ix.ptr ix.len
  else if op == 1 then
    SolanaM.require (n >= 6) Err.notEnoughAccountKeys
    handleFund a0 progId ix.ptr ix.len
  else if op == 2 then
    SolanaM.require (n >= 3) Err.notEnoughAccountKeys
    handleInitPosition a0 progId ix.ptr ix.len
  else if op == 3 then
    SolanaM.require (n >= 7) Err.notEnoughAccountKeys
    handleStake a0 progId ix.ptr ix.len
  else if op == 4 then
    SolanaM.require (n >= 8) Err.notEnoughAccountKeys
    handleUnstake a0 progId ix.ptr ix.len
  else if op == 5 then
    SolanaM.require (n >= 8) Err.notEnoughAccountKeys
    handleClaim a0 progId ix.ptr ix.len
  else if op == 6 then
    SolanaM.require (n >= 7) Err.notEnoughAccountKeys
    handleRecover a0 progId ix.ptr ix.len
  else
    SolanaM.fail Err.invalidInstructionData

/-! ### Teoremas (checados pelo kernel do Lean) -/

private theorem add_div_le (a b c : Nat) (hc : 0 < c) : a / c + b / c ≤ (a + b) / c := by
  apply (Nat.le_div_iff_mul_le hc).mpr
  rw [Nat.add_mul]
  have := Nat.div_mul_le_self a c
  have := Nat.div_mul_le_self b c
  omega

private theorem totalEarned_le (stakes : List Nat) (inc : Nat) :
    totalEarned stakes inc ≤ stakes.sum * inc / 1000000000 := by
  induction stakes with
  | nil => simp [totalEarned]
  | cons s rest ih =>
    simp only [totalEarned, earned, List.map_cons, List.sum_cons] at ih ⊢
    have h := add_div_le (s * inc) (rest.sum * inc) 1000000000 (by decide)
    rw [Nat.add_mul]
    omega

/-- **Distribuição nunca paga a mais**: para QUALQUER conjunto de stakers cujas cotas
    somam `total > 0`, a soma do que todos ganham com um acúmulo de `reward` é ≤ `reward`.
    Ou seja: os arredondamentos nunca criam recompensa do nada. -/
theorem accrual_never_overpays (stakes : List Nat) (reward : Nat) (htot : stakes.sum > 0) :
    totalEarned stakes (accInc reward stakes.sum) ≤ reward := by
  have h1 := totalEarned_le stakes (accInc reward stakes.sum)
  unfold accInc at h1 ⊢
  have h2 : stakes.sum * (reward * 1000000000 / stakes.sum) ≤ reward * 1000000000 := by
    rw [Nat.mul_comm]; exact Nat.div_mul_le_self _ _
  have h3 : stakes.sum * (reward * 1000000000 / stakes.sum) / 1000000000 ≤ reward := by
    apply Nat.div_le_of_le_mul
    rw [Nat.mul_comm 1000000000 reward]; exact h2
  omega

/-- **Fundo solvente**: a taxa nova `rate = ⌊budget·1e9/duration⌋`, aplicada ao período inteiro
    (`⌊rate·duration/1e9⌋`), nunca promete mais que o orçamento (o depósito somado ao que
    sobrou do período anterior). -/
theorem fund_rate_solvent (budget duration : Nat) :
    (budget * 1000000000 / duration) * duration / 1000000000 ≤ budget := by
  apply Nat.div_le_of_le_mul
  have := Nat.div_mul_le_self (budget * 1000000000) duration
  rw [Nat.mul_comm 1000000000 budget]; exact this

/-- **Acúmulo limitado pelo tempo**: com `t = min(now, end)`, o tempo acumulado nunca
    passa do fim do período. Então `rate·Σdt ≤ rate·duration ≤ budget`. -/
theorem accrual_bounded_by_period (last now pend : Nat) (hl : last ≤ pend) :
    (if now < pend then now else pend) - last ≤ pend - last := by
  split <;> omega

/-- **Recuperação do admin é segura**: se `accrued + recovered ≤ funded`, o admin leva
    `free = funded - accrued - recovered` e o invariante continua valendo. Ele nunca
    toca no que já foi prometido aos stakers. -/
theorem recover_preserves_invariant (funded accrued recovered : Nat)
    (h : accrued + recovered ≤ funded) :
    accrued + (recovered + (funded - accrued - recovered)) ≤ funded := by
  omega

end NoraDefi.Stake
