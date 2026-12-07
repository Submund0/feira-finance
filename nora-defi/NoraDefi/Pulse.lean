/-
  NoraDefi.Pulse — "Sobe ou desce?" em rodadas curtas, liquidado pelo preço da Pyth.

  Mercado de previsão parimutuel: quem apostou no lado certo divide o pote dos dois lados
  (menos uma taxa), proporcional ao que apostou. Preço: conta PriceUpdateV2 da Pyth
  (feed patrocinado ou atualização postada), com verificação Full e feed_id conferido.

  Ciclo de uma rodada (duração D, ex.: 300 s):
    StartRound (qualquer um, quando now ≥ nextOpen) → apostas abertas até lockTime = open + D
    Lock   (qualquer um, now ≥ lockTime)  → grava lockPrice  (publish_time ∈ [lockTime, lockTime + maxDelay])
    Settle (qualquer um, now ≥ closeTime) → grava closePrice (publish_time ∈ [closeTime, closeTime + maxDelay])
            sobe/desce com os dois lados apostados → cobra a taxa (sobre o lado perdedor) e libera os prêmios
            empate ou um lado vazio                → reembolso integral, sem taxa
    Cancel (qualquer um) se Lock/Settle não acontecerem dentro de maxDelay → reembolso integral
    Claim  (dono do bilhete) → prêmio (lado vencedor), reembolso (cancelada) ou nada (perdedor)

  Layout do Market (216 bytes):
    [0] init u8 | [1] bump u8 | [2] decimals u8 | [4..6] feeBps u16
    [8..40]   admin   | [40..72] vault | [72..104] treasury | [104..136] pdaAuth
    [136..168] feedId (32 bytes, feed da Pyth)
    [168] duration u64 | [176] maxDelay u64 | [184] minBet u64 | [192] nextOpen u64 | [200] roundCount u64
    [208] paused u8
  Layout da Round (128 bytes):
    [0] init | [1] status (0 aberta, 1 travada, 2 liquidada, 3 cancelada) | [2] result (1 sobe, 2 desce, 3 anulada)
    [8..40] market | [40] roundId | [48] openTime | [56] lockTime | [64] closeTime
    [72] lockPrice i64 | [80] closePrice i64 | [88] expo i32
    [96] upTotal | [104] downTotal | [112] fee | [120] payoutPool
  Layout do Ticket (80 bytes):
    [0] init | [1] side (1 sobe, 2 desce) | [2] claimed | [8..40] owner | [40..72] round | [72] amount

  Instruções:
    0 InitMarket [0, bump u8, feeBps u16, duration u64, maxDelay u64, minBet u64, feedId 32B]
       [admin(S), market(S,W), pdaAuth, mint, vault(W), treasury, tokProg]
    1 StartRound [1]                 [payer(S), market(W), round(S,W)]
    2 Bet        [2, side u8, amount u64]
       [owner(S), market, round(W), ticket(S,W), mint, ownerSrc(W), vault(W), tokProg]
    3 Lock       [3]                 [market, round(W), price]
    4 Settle     [4]                 [market, round(W), price, pdaAuth, mint, vault(W), treasury(W), tokProg]
    5 Cancel     [5]                 [market, round(W)]
    6 Claim      [6]  [owner(S), market, round, ticket(W), pdaAuth, mint, vault(W), ownerDst(W), tokProg]
    7 SetPaused  [7, paused u8]      [admin(S), market(W)]   (só impede rodadas NOVAS; nunca trava saques)
-/
import LeanSVM

open LeanSVM
open LeanSVM.Math
open LeanSVM.CPI

namespace NoraDefi.Pulse

private abbrev tagPulse : UInt32 := 0x736c7570 -- "puls" little-endian

-- Market
private abbrev mInit : UInt64 := 0
private abbrev mBump : UInt64 := 1
private abbrev mDec : UInt64 := 2
private abbrev mFee : UInt64 := 4
private abbrev mAdmin : UInt64 := 8
private abbrev mVault : UInt64 := 40
private abbrev mTreasury : UInt64 := 72
private abbrev mPda : UInt64 := 104
private abbrev mFeed : UInt64 := 136
private abbrev mDuration : UInt64 := 168
private abbrev mMaxDelay : UInt64 := 176
private abbrev mMinBet : UInt64 := 184
private abbrev mNextOpen : UInt64 := 192
private abbrev mCount : UInt64 := 200
private abbrev mPaused : UInt64 := 208
private abbrev marketSize : UInt64 := 216

-- Round
private abbrev rInit : UInt64 := 0
private abbrev rStatus : UInt64 := 1
private abbrev rResult : UInt64 := 2
private abbrev rMarket : UInt64 := 8
private abbrev rId : UInt64 := 40
private abbrev rOpen : UInt64 := 48
private abbrev rLock : UInt64 := 56
private abbrev rClose : UInt64 := 64
private abbrev rLockPrice : UInt64 := 72
private abbrev rClosePrice : UInt64 := 80
private abbrev rExpo : UInt64 := 88
private abbrev rUp : UInt64 := 96
private abbrev rDown : UInt64 := 104
private abbrev rFee : UInt64 := 112
private abbrev rPool : UInt64 := 120
private abbrev roundSize : UInt64 := 128

-- Ticket
private abbrev tInit : UInt64 := 0
private abbrev tSide : UInt64 := 1
private abbrev tClaimed : UInt64 := 2
private abbrev tOwner : UInt64 := 8
private abbrev tRound : UInt64 := 40
private abbrev tAmount : UInt64 := 72
private abbrev ticketSize : UInt64 := 80

abbrev OPEN : UInt8 := 0
abbrev LOCKED : UInt8 := 1
abbrev SETTLED : UInt8 := 2
abbrev CANCELLED : UInt8 := 3
abbrev UP : UInt8 := 1
abbrev DOWN : UInt8 := 2
abbrev VOID : UInt8 := 3

/-! ### Conta de preço da Pyth (PriceUpdateV2), conferida byte a byte na devnet:
  [0..8] discriminador sha256("account:PriceUpdateV2")[..8] = 22 f1 23 63 9d 7e f4 cd
  [8..40] write_authority | [40] verification_level (1 = Full, 1 byte)
  [41..73] feed_id | [73] price i64 | [81] conf u64 | [89] exponent i32 | [93] publish_time i64
  Dona: receiver do Pyth Core (rec5EK…) ou do Pyth Core Compatible (rec2HH…). -/

private abbrev PY_DISC : UInt64 := 0xcdf47e9d6323f122
private abbrev pyVerif : UInt64 := 40
private abbrev pyFeed : UInt64 := 41
private abbrev pyPrice : UInt64 := 73
private abbrev pyExpo : UInt64 := 89
private abbrev pyPublish : UInt64 := 93

/-- Dono é um dos dois receivers oficiais da Pyth (Core ou Core Compatible). -/
@[noinline] private def requirePythOwner (acc : AccountView) : SolanaM Unit := do
  let k := AccountView.ownerPtr acc
  let w0 ← loadU64 k 0
  let w1 ← loadU64 k 8
  let w2 ← loadU64 k 16
  let w3 ← loadU64 k 24
  let core := w0 == 0x48a6f752bbfab70c && w1 == 0x908b019a7d315bbb && w2 == 0x01fefa744702cb57 && w3 == 0x815838cc98dfc4e6
  let compat := w0 == 0xfb28a65d7afab70c && w1 == 0x3bbff799ea9aa9ac && w2 == 0x41bf2a60688936dc && w3 == 0xbfb0bb67a58b4e4d
  SolanaM.require (core || compat) Err.illegalOwner

/-- Preço validado: dono Pyth, discriminador, verificação Full, feed do mercado, preço > 0 e
    publish_time dentro de [from, from + maxDelay]. Devolve (preço, expoente). -/
@[noinline] private def readPrice (price market : AccountView) (from_ maxDelay : UInt64) : SolanaM (UInt64 × UInt32) := do
  requirePythOwner price
  SolanaM.require ((← AccountView.dataLen price) >= 133) Err.invalidAccountData
  SolanaM.require ((← AccountView.readDataU64 price 0) == PY_DISC) Err.invalidAccountData
  SolanaM.require ((← AccountView.readDataU8 price pyVerif) == 1) Err.invalidAccountData
  SolanaM.require (← pubkeyEq (AccountView.dataPtr price + pyFeed) (AccountView.dataPtr market + mFeed)) Err.invalidAccountData
  let p ← AccountView.readDataU64 price pyPrice
  SolanaM.require (p > 0 && p < 0x8000000000000000) Err.invalidAccountData
  let pub ← AccountView.readDataU64 price pyPublish
  SolanaM.require (pub < 0x8000000000000000) Err.invalidAccountData
  SolanaM.require (pub >= from_ && pub <= from_ + maxDelay) Err.invalidArgument
  let expo ← AccountView.readDataU32 price pyExpo
  return (p, expo)

/-! ### Modelo matemático puro -/

/-- Prêmio de um vencedor que apostou `a`, num lado vencedor com total `w`, sobre o pote `pool`. -/
def payout (a pool w : Nat) : Nat := a * pool / w

/-- Soma dos prêmios de uma lista de apostas vencedoras. -/
def totalPayout (bets : List Nat) (pool : Nat) : Nat := (bets.map (fun a => payout a pool bets.sum)).sum

/-- Taxa: uma fração do lado PERDEDOR. -/
def fee (losers feeBps : Nat) : Nat := losers * feeBps / 10000

/-- Pote distribuído aos vencedores: tudo o que foi apostado menos a taxa. -/
def pool (winners losers feeBps : Nat) : Nat := winners + losers - fee losers feeBps

/-- Resultado: sobe se fechou acima, desce se abaixo, anulada se igual. -/
def outcome (lockP closeP : Nat) : Nat := if closeP > lockP then 1 else if closeP < lockP then 2 else 3

/-! ### Helpers de runtime -/

@[noinline] def requireNonDup (acc : AccountView) : SolanaM Unit := do
  let d ← rawLoadU8 acc
  SolanaM.require (d == ABI.nonDupMarker) Err.invalidArgument

@[noinline] def requireNonDup4 (a b c d : AccountView) : SolanaM Unit := do
  requireNonDup a
  requireNonDup b
  requireNonDup c
  requireNonDup d

@[inline] private def readUnixTs : SolanaM UInt64 := do
  let buf ← stackAlloc 40
  let rc ← getClock buf
  SolanaM.require (rc == 0) Err.unsupportedSysvar
  loadU64 buf 32

@[noinline] private def requireStored (acc0 acc : AccountView) (off : UInt64) : SolanaM Unit := do
  SolanaM.require (← pubkeyEq (AccountView.dataPtr acc0 + off) (AccountView.keyPtr acc)) Err.invalidAccountData

@[noinline] private def checkMarket (m : AccountView) (progId : Ptr) : SolanaM Unit := do
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr m) progId) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen m) == marketSize) Err.invalidAccountData
  SolanaM.require ((← AccountView.readDataU8 m mInit) == 1) Err.uninitializedAccount

/-- Rodada deste programa, inicializada e deste mercado. -/
@[noinline] private def checkRound (r market : AccountView) (progId : Ptr) : SolanaM Unit := do
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr r) progId) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen r) == roundSize) Err.invalidAccountData
  SolanaM.require ((← AccountView.readDataU8 r rInit) == 1) Err.uninitializedAccount
  requireStored r market rMarket

@[noinline] private def transferIn (tokProg src mint vault user : AccountView) (amt : UInt64) (dec : UInt8) :
    SolanaM UInt64 := do
  let before ← AccountView.readDataU64 vault 64
  tokenTransferChecked tokProg src mint vault user amt dec
  let after ← AccountView.readDataU64 vault 64
  checkedSub64 after before

@[noinline] private def signedOut (tokProg vault mint dst pdaAuth market : AccountView) (amt : UInt64) (dec bump : UInt8) :
    SolanaM Unit := do
  tokenTransferCheckedSigned tokProg vault mint dst pdaAuth amt dec tagPulse (AccountView.keyPtr market) bump

/-! ### Handlers -/

@[noinline] private def handleInit (a0 : AccountView) (progId ixPtr : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  SolanaM.require (ixLen >= 60) Err.invalidInstructionData
  let admin    := a0
  let market   ← AccountView.nextCursor admin
  let pdaAuth  ← AccountView.nextCursor market
  let mint     ← AccountView.nextCursor pdaAuth
  let vault    ← AccountView.nextCursor mint
  let treasury ← AccountView.nextCursor vault
  let tokProg  ← AccountView.nextCursor treasury
  requireNonDup4 admin market pdaAuth mint
  requireNonDup4 vault treasury tokProg tokProg
  SolanaM.require (← AccountView.isSigner admin) Err.missingRequiredSignature
  SolanaM.require (← AccountView.isSigner market) Err.missingRequiredSignature
  SolanaM.require (← AccountView.isWritable market) Err.invalidAccountData
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr market) progId) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen market) == marketSize) Err.invalidAccountData
  SolanaM.require ((← AccountView.readDataU8 market mInit) == 0) Err.accountAlreadyInitialized
  checkTokenOr2022Prog tokProg
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr mint) (AccountView.keyPtr tokProg)) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen mint) >= 82) Err.invalidAccountData
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr treasury) (AccountView.keyPtr tokProg)) Err.illegalOwner
  SolanaM.require (!(← pubkeyEq (AccountView.keyPtr vault) (AccountView.keyPtr treasury))) Err.invalidArgument

  let bump     ← loadU8  ixPtr 1
  let feeBps   ← loadU16 ixPtr 2
  let duration ← loadU64 ixPtr 4
  let maxDelay ← loadU64 ixPtr 12
  let minBet   ← loadU64 ixPtr 20
  SolanaM.require (feeBps <= 1000) Err.invalidArgument
  SolanaM.require (duration >= 30 && duration <= 86400) Err.invalidArgument
  SolanaM.require (maxDelay >= 5 && maxDelay <= duration) Err.invalidArgument
  SolanaM.require (minBet > 0) Err.invalidArgument
  let dec ← AccountView.readDataU8 mint 44

  -- Prova on-chain: o vault é do PDA ["puls", market, bump] e do mint informado
  signedOut tokProg vault mint vault pdaAuth market 0 dec bump

  zeroWords (AccountView.dataPtr market) 0 (marketSize >>> 3)
  AccountView.writeDataU8 market mInit 1
  AccountView.writeDataU8 market mBump bump
  AccountView.writeDataU8 market mDec dec
  storeU16 (AccountView.dataPtr market) mFee feeBps
  pubkeyCopy (AccountView.dataPtr market + mAdmin) (AccountView.keyPtr admin)
  pubkeyCopy (AccountView.dataPtr market + mVault) (AccountView.keyPtr vault)
  pubkeyCopy (AccountView.dataPtr market + mTreasury) (AccountView.keyPtr treasury)
  pubkeyCopy (AccountView.dataPtr market + mPda) (AccountView.keyPtr pdaAuth)
  pubkeyCopy (AccountView.dataPtr market + mFeed) (ixPtr + 28)
  AccountView.writeDataU64 market mDuration duration
  AccountView.writeDataU64 market mMaxDelay maxDelay
  AccountView.writeDataU64 market mMinBet minBet

@[noinline] private def handleStart (a0 : AccountView) (progId : Ptr) : SolanaM Unit := do
  let payer  := a0
  let market ← AccountView.nextCursor payer
  let round  ← AccountView.nextCursor market
  requireNonDup4 payer market round round
  SolanaM.require (← AccountView.isSigner payer) Err.missingRequiredSignature
  SolanaM.require (← AccountView.isSigner round) Err.missingRequiredSignature
  SolanaM.require (← AccountView.isWritable market) Err.invalidAccountData
  SolanaM.require (← AccountView.isWritable round) Err.invalidAccountData
  checkMarket market progId
  SolanaM.require ((← AccountView.readDataU8 market mPaused) == 0) Err.invalidArgument
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr round) progId) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen round) == roundSize) Err.invalidAccountData
  SolanaM.require ((← AccountView.readDataU8 round rInit) == 0) Err.accountAlreadyInitialized

  let now ← readUnixTs
  let nextOpen ← AccountView.readDataU64 market mNextOpen
  SolanaM.require (now >= nextOpen) Err.invalidArgument
  let d ← AccountView.readDataU64 market mDuration
  let lockT ← checkedAdd64 now d
  let closeT ← checkedAdd64 lockT d
  let id ← AccountView.readDataU64 market mCount

  zeroWords (AccountView.dataPtr round) 0 (roundSize >>> 3)
  AccountView.writeDataU8 round rInit 1
  pubkeyCopy (AccountView.dataPtr round + rMarket) (AccountView.keyPtr market)
  AccountView.writeDataU64 round rId id
  AccountView.writeDataU64 round rOpen now
  AccountView.writeDataU64 round rLock lockT
  AccountView.writeDataU64 round rClose closeT
  -- Rodadas se sobrepõem: a próxima abre quando esta trava (como uma esteira)
  AccountView.writeDataU64 market mNextOpen lockT
  AccountView.writeDataU64 market mCount (← checkedAdd64 id 1)

@[noinline] private def handleBet (a0 : AccountView) (progId ixPtr : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  SolanaM.require (ixLen >= 10) Err.invalidInstructionData
  let owner    := a0
  let market   ← AccountView.nextCursor owner
  let round    ← AccountView.nextCursor market
  let ticket   ← AccountView.nextCursor round
  let mint     ← AccountView.nextCursor ticket
  let ownerSrc ← AccountView.nextCursor mint
  let vault    ← AccountView.nextCursor ownerSrc
  let tokProg  ← AccountView.nextCursor vault
  requireNonDup4 owner market round ticket
  requireNonDup4 mint ownerSrc vault tokProg
  SolanaM.require (← AccountView.isSigner owner) Err.missingRequiredSignature
  SolanaM.require (← AccountView.isSigner ticket) Err.missingRequiredSignature
  SolanaM.require (← AccountView.isWritable round) Err.invalidAccountData
  SolanaM.require (← AccountView.isWritable ticket) Err.invalidAccountData
  checkMarket market progId
  checkRound round market progId
  checkTokenOr2022Prog tokProg
  requireStored market vault mVault
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr ticket) progId) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen ticket) == ticketSize) Err.invalidAccountData
  SolanaM.require ((← AccountView.readDataU8 ticket tInit) == 0) Err.accountAlreadyInitialized

  let side   ← loadU8  ixPtr 1
  let amount ← loadU64 ixPtr 2
  SolanaM.require (side == UP || side == DOWN) Err.invalidArgument
  SolanaM.require (amount >= (← AccountView.readDataU64 market mMinBet)) Err.invalidArgument
  SolanaM.require ((← AccountView.readDataU8 round rStatus) == OPEN) Err.invalidArgument
  -- Apostas só ANTES do lockTime: ninguém aposta conhecendo o preço de abertura
  SolanaM.require ((← readUnixTs) < (← AccountView.readDataU64 round rLock)) Err.invalidArgument

  let dec ← AccountView.readDataU8 market mDec
  let got ← transferIn tokProg ownerSrc mint vault owner amount dec
  SolanaM.require (got == amount) Err.invalidArgument
  let off : UInt64 := if side == UP then rUp else rDown
  AccountView.writeDataU64 round off (← checkedAdd64 (← AccountView.readDataU64 round off) amount)

  zeroWords (AccountView.dataPtr ticket) 0 (ticketSize >>> 3)
  AccountView.writeDataU8 ticket tInit 1
  AccountView.writeDataU8 ticket tSide side
  pubkeyCopy (AccountView.dataPtr ticket + tOwner) (AccountView.keyPtr owner)
  pubkeyCopy (AccountView.dataPtr ticket + tRound) (AccountView.keyPtr round)
  AccountView.writeDataU64 ticket tAmount amount

@[noinline] private def handleLock (a0 : AccountView) (progId : Ptr) : SolanaM Unit := do
  let market := a0
  let round  ← AccountView.nextCursor market
  let price  ← AccountView.nextCursor round
  requireNonDup4 market round price price
  SolanaM.require (← AccountView.isWritable round) Err.invalidAccountData
  checkMarket market progId
  checkRound round market progId
  SolanaM.require ((← AccountView.readDataU8 round rStatus) == OPEN) Err.invalidArgument
  let lockT ← AccountView.readDataU64 round rLock
  SolanaM.require ((← readUnixTs) >= lockT) Err.invalidArgument
  let (p, expo) ← readPrice price market lockT (← AccountView.readDataU64 market mMaxDelay)
  AccountView.writeDataU64 round rLockPrice p
  AccountView.writeDataU32 round rExpo expo
  AccountView.writeDataU8 round rStatus LOCKED

@[noinline] private def handleSettle (a0 : AccountView) (progId : Ptr) : SolanaM Unit := do
  let market   := a0
  let round    ← AccountView.nextCursor market
  let price    ← AccountView.nextCursor round
  let pdaAuth  ← AccountView.nextCursor price
  let mint     ← AccountView.nextCursor pdaAuth
  let vault    ← AccountView.nextCursor mint
  let treasury ← AccountView.nextCursor vault
  let tokProg  ← AccountView.nextCursor treasury
  requireNonDup4 market round price pdaAuth
  requireNonDup4 mint vault treasury tokProg
  SolanaM.require (← AccountView.isWritable round) Err.invalidAccountData
  checkMarket market progId
  checkRound round market progId
  checkTokenOr2022Prog tokProg
  requireStored market vault mVault
  requireStored market treasury mTreasury
  requireStored market pdaAuth mPda
  SolanaM.require ((← AccountView.readDataU8 round rStatus) == LOCKED) Err.invalidArgument
  let closeT ← AccountView.readDataU64 round rClose
  SolanaM.require ((← readUnixTs) >= closeT) Err.invalidArgument
  let (p, expo) ← readPrice price market closeT (← AccountView.readDataU64 market mMaxDelay)
  SolanaM.require (expo == (← AccountView.readDataU32 round rExpo)) Err.invalidAccountData
  AccountView.writeDataU64 round rClosePrice p

  let lockP ← AccountView.readDataU64 round rLockPrice
  let up    ← AccountView.readDataU64 round rUp
  let down  ← AccountView.readDataU64 round rDown
  let result : UInt8 := if p > lockP then UP else if p < lockP then DOWN else VOID
  AccountView.writeDataU8 round rResult result
  if result == VOID || up == 0 || down == 0 then
    -- Empate ou ninguém do outro lado: todos recebem de volta, sem taxa
    AccountView.writeDataU8 round rStatus CANCELLED
  else
    let total ← checkedAdd64 up down
    let feeBps ← loadU16 (AccountView.dataPtr market) mFee
    -- Taxa só sobre o lado PERDEDOR: assim quem acerta nunca recebe menos que apostou
    let losers := if result == UP then down else up
    let f ← mulDiv64 losers feeBps.toUInt64 10000
    AccountView.writeDataU64 round rFee f
    AccountView.writeDataU64 round rPool (total - f)
    AccountView.writeDataU8 round rStatus SETTLED
    if f > 0 then
      let dec  ← AccountView.readDataU8 market mDec
      let bump ← AccountView.readDataU8 market mBump
      signedOut tokProg vault mint treasury pdaAuth market f dec bump

@[noinline] private def handleCancel (a0 : AccountView) (progId : Ptr) : SolanaM Unit := do
  let market := a0
  let round  ← AccountView.nextCursor market
  requireNonDup4 market round round round
  SolanaM.require (← AccountView.isWritable round) Err.invalidAccountData
  checkMarket market progId
  checkRound round market progId
  let now ← readUnixTs
  let st ← AccountView.readDataU8 round rStatus
  let maxDelay ← AccountView.readDataU64 market mMaxDelay
  let lockDeadline ← checkedAdd64 (← AccountView.readDataU64 round rLock) maxDelay
  let closeDeadline ← checkedAdd64 (← AccountView.readDataU64 round rClose) maxDelay
  -- Só quando o oráculo não chegou a tempo: ninguém consegue cancelar uma rodada saudável
  SolanaM.require ((st == OPEN && now > lockDeadline) || (st == LOCKED && now > closeDeadline)) Err.invalidArgument
  AccountView.writeDataU8 round rStatus CANCELLED
  AccountView.writeDataU8 round rResult VOID

@[noinline] private def handleClaim (a0 : AccountView) (progId : Ptr) : SolanaM Unit := do
  let owner    := a0
  let market   ← AccountView.nextCursor owner
  let round    ← AccountView.nextCursor market
  let ticket   ← AccountView.nextCursor round
  let pdaAuth  ← AccountView.nextCursor ticket
  let mint     ← AccountView.nextCursor pdaAuth
  let vault    ← AccountView.nextCursor mint
  let ownerDst ← AccountView.nextCursor vault
  let tokProg  ← AccountView.nextCursor ownerDst
  requireNonDup4 owner market round ticket
  requireNonDup4 pdaAuth mint vault ownerDst
  requireNonDup tokProg
  SolanaM.require (← AccountView.isSigner owner) Err.missingRequiredSignature
  SolanaM.require (← AccountView.isWritable ticket) Err.invalidAccountData
  checkMarket market progId
  checkRound round market progId
  checkTokenOr2022Prog tokProg
  requireStored market vault mVault
  requireStored market pdaAuth mPda
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr ticket) progId) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen ticket) == ticketSize) Err.invalidAccountData
  SolanaM.require ((← AccountView.readDataU8 ticket tInit) == 1) Err.uninitializedAccount
  requireStored ticket owner tOwner
  requireStored ticket round tRound
  SolanaM.require ((← AccountView.readDataU8 ticket tClaimed) == 0) Err.invalidArgument

  let st ← AccountView.readDataU8 round rStatus
  let amount ← AccountView.readDataU64 ticket tAmount
  let side ← AccountView.readDataU8 ticket tSide
  let pay ← if st == CANCELLED then pure amount
    else if st == SETTLED then do
      let result ← AccountView.readDataU8 round rResult
      if side == result then do
        let w ← AccountView.readDataU64 round (if side == UP then rUp else rDown)
        mulDiv64 amount (← AccountView.readDataU64 round rPool) w
      else pure 0
    else do
      SolanaM.fail Err.invalidArgument
  SolanaM.require (pay > 0) Err.insufficientFunds
  -- Marca ANTES de transferir: um bilhete paga uma vez só
  AccountView.writeDataU8 ticket tClaimed 1
  let dec  ← AccountView.readDataU8 market mDec
  let bump ← AccountView.readDataU8 market mBump
  signedOut tokProg vault mint ownerDst pdaAuth market pay dec bump

@[noinline] private def handlePause (a0 : AccountView) (progId ixPtr : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  SolanaM.require (ixLen >= 2) Err.invalidInstructionData
  let admin  := a0
  let market ← AccountView.nextCursor admin
  requireNonDup4 admin market market market
  SolanaM.require (← AccountView.isSigner admin) Err.missingRequiredSignature
  SolanaM.require (← AccountView.isWritable market) Err.invalidAccountData
  checkMarket market progId
  requireStored market admin mAdmin
  AccountView.writeDataU8 market mPaused (if (← loadU8 ixPtr 1) == 0 then 0 else 1)

def entrypoint (input : Ptr) : SolanaM Unit := do
  let (n, a0, ix, progId) ← Input.parseIxOnly input
  SolanaM.require (ix.len >= 1) Err.invalidInstructionData
  let op ← loadU8 ix.ptr 0
  if op == 0 then
    SolanaM.require (n >= 7) Err.notEnoughAccountKeys
    handleInit a0 progId ix.ptr ix.len
  else if op == 1 then
    SolanaM.require (n >= 3) Err.notEnoughAccountKeys
    handleStart a0 progId
  else if op == 2 then
    SolanaM.require (n >= 8) Err.notEnoughAccountKeys
    handleBet a0 progId ix.ptr ix.len
  else if op == 3 then
    SolanaM.require (n >= 3) Err.notEnoughAccountKeys
    handleLock a0 progId
  else if op == 4 then
    SolanaM.require (n >= 8) Err.notEnoughAccountKeys
    handleSettle a0 progId
  else if op == 5 then
    SolanaM.require (n >= 2) Err.notEnoughAccountKeys
    handleCancel a0 progId
  else if op == 6 then
    SolanaM.require (n >= 9) Err.notEnoughAccountKeys
    handleClaim a0 progId
  else if op == 7 then
    SolanaM.require (n >= 2) Err.notEnoughAccountKeys
    handlePause a0 progId ix.ptr ix.len
  else
    SolanaM.fail Err.invalidInstructionData

/-! ### Teoremas (checados pelo kernel do Lean) -/

private theorem add_div_le (a b c : Nat) (hc : 0 < c) : a / c + b / c ≤ (a + b) / c := by
  apply (Nat.le_div_iff_mul_le hc).mpr
  rw [Nat.add_mul]
  have := Nat.div_mul_le_self a c
  have := Nat.div_mul_le_self b c
  omega

private theorem sum_div_le (bets : List Nat) (pool w : Nat) (hw : 0 < w) :
    (bets.map (fun a => a * pool / w)).sum ≤ bets.sum * pool / w := by
  induction bets with
  | nil => simp
  | cons a rest ih =>
    simp only [List.map_cons, List.sum_cons]
    have h := add_div_le (a * pool) (rest.sum * pool) w hw
    rw [Nat.add_mul]
    omega

/-- **O pote nunca paga a mais**: para QUALQUER conjunto de apostas vencedoras, a soma dos
    prêmios ≤ o pote. Os arredondamentos nunca criam dinheiro. -/
theorem payouts_le_pool (bets : List Nat) (pool : Nat) (h : bets.sum > 0) :
    totalPayout bets pool ≤ pool := by
  unfold totalPayout payout
  have h1 := sum_div_le bets pool bets.sum h
  have h2 : bets.sum * pool / bets.sum = pool := by
    rw [Nat.mul_comm]; exact Nat.mul_div_cancel pool h
  omega

/-- **A taxa nunca passa do lado perdedor** (feeBps ≤ 1000 = 10%), e taxa + pote = total apostado. -/
theorem fee_bounded (winners losers feeBps : Nat) (hf : feeBps ≤ 1000) :
    fee losers feeBps ≤ losers / 10 ∧ fee losers feeBps + pool winners losers feeBps = winners + losers := by
  unfold pool fee
  have hle : losers * feeBps / 10000 ≤ losers := by
    apply Nat.div_le_of_le_mul
    have := Nat.mul_le_mul_left losers (show feeBps ≤ 10000 by omega)
    rw [Nat.mul_comm 10000 losers]; exact this
  constructor
  · have h1 : losers * feeBps ≤ losers * 1000 := Nat.mul_le_mul_left losers hf
    have h2 : losers * feeBps / 10000 ≤ losers * 1000 / 10000 := Nat.div_le_div_right h1
    have h3 : losers * 1000 / 10000 = losers / 10 := by
      rw [show (10000 : Nat) = 1000 * 10 by rfl, ← Nat.div_div_eq_div_mul, Nat.mul_div_cancel losers (by decide)]
    omega
  · omega

/-- **Quem acerta nunca perde dinheiro**: o pote é sempre ≥ o total do lado vencedor, então
    cada vencedor recebe pelo menos o que apostou (para qualquer taxa até 100%). -/
theorem winner_never_loses (a winners losers feeBps : Nat) (hw : 0 < winners) (hf : feeBps ≤ 10000) :
    a ≤ payout a (pool winners losers feeBps) winners := by
  unfold payout
  have hfee : fee losers feeBps ≤ losers := by
    unfold fee; apply Nat.div_le_of_le_mul
    have := Nat.mul_le_mul_left losers hf
    rw [Nat.mul_comm 10000 losers]; exact this
  have hp : winners ≤ pool winners losers feeBps := by unfold pool; omega
  apply (Nat.le_div_iff_mul_le hw).mpr
  exact Nat.mul_le_mul_left a hp

/-- **Resultado bem definido**: exatamente um entre sobe, desce ou anulada. -/
theorem outcome_cases (l c : Nat) : outcome l c = 1 ∨ outcome l c = 2 ∨ outcome l c = 3 := by
  unfold outcome; split <;> (try split) <;> simp

/-- **Sobe só se fechou acima**: o resultado 1 implica preço de fechamento > abertura. -/
theorem outcome_up_iff (l c : Nat) : outcome l c = 1 ↔ c > l := by
  unfold outcome
  constructor
  · intro h; split at h <;> (try split at h) <;> simp_all
  · intro h; simp [h]

end NoraDefi.Pulse
