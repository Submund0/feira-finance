/-
  NoraDefi.Perps — Long/short com alavancagem em ações tokenizadas (xStocks), contra um cofre em USDC.

  Modelo "trader contra o cofre" (como Jupiter Perps / GMX v1), simplificado e com limites duros:
    - O cofre guarda a liquidez da casa (`pool`) e o colateral dos traders (`collTotal`).
    - Toda posição RESERVA no cofre o seu lucro máximo (= o tamanho dela). Só abre se houver liquidez
      livre (`pool - reserved`) para isso. Lucro é sempre limitado à reserva: o cofre nunca fica devendo.
    - Prejuízo é limitado ao colateral: o trader nunca deve nada além do que colocou.
    - Preço: conta de mercado atualizada pelo oráculo da Defeira (preços dos xStocks na CoinGecko),
      com variação máxima por atualização e validade curta. Abrir/fechar/liquidar exige preço recente.
    - Se o oráculo parar por muito tempo (`emergencyAge`), o dono fecha pelo ÚLTIMO preço publicado
      (com lucro/prejuízo e taxas normais). Não é uma opção grátis: o prejuízo já registrado continua valendo.

  Layout do Vault (224 bytes):
    [0] init | [1] bump | [2] decimals | [4] openBps u16 | [6] closeBps u16
    [8..40] admin | [40..72] oracle | [72..104] vaultToken | [104..136] pdaAuth | [136..168] mint
    [168] pool | [176] collTotal | [184] reserved | [192] maxPriceAge
    [200] borrowBpsPerDay u16 | [202] liqBps u16 | [204] liqRewardBps u16 | [206] maxMoveBps u16
    [208] minCollateral | [216] emergencyAge
  Layout do Market (96 bytes):
    [0] init | [1] maxLeverage | [2] paused | [8..40] vault | [40..48] símbolo (8 bytes ASCII)
    [48] price (micro-USD) | [56] priceTime | [64] longOI | [72] shortOI | [80] maxOI | [88] positionsOpened
  Layout da Position (120 bytes):
    [0] status (1 aberta, 2 fechada, 3 liquidada, 4 fechada em emergência) | [1] side (1 long, 2 short) | [2] leverage
    [8..40] owner | [40..72] market | [72] collateral | [80] size | [88] entryPrice | [96] openTime
    [104] exitPrice | [112] payout

  Instruções:
    0 InitVault [0, bump, openBps u16, closeBps u16, liqBps u16, liqRewardBps u16, maxMoveBps u16, borrowBpd u16,
                 maxPriceAge u64, minCollateral u64, emergencyAge u64]
       [admin(S), vault(S,W), pdaAuth, mint, vaultToken(W), oracle, tokProg]
    1 InitMarket [1, maxLev u8, símbolo 8B, maxOI u64, price u64]   [admin(S), vault, market(S,W)]
    2 Fund   [2, amount u64]  [admin(S), vault(W), mint, adminSrc(W), vaultToken(W), tokProg]
    3 Defund [3, amount u64]  [admin(S), vault(W), pdaAuth, mint, vaultToken(W), adminDst(W), tokProg]
    4 SetPrice [4, price u64] [oracle(S), vault, market(W)]
    5 Open  [5, side u8, lev u8, amount u64, limitPrice u64]
       [owner(S), vault(W), market(W), position(S,W), mint, ownerSrc(W), vaultToken(W), tokProg]
    6 Close [6, limitPrice u64]   [owner(S), vault(W), market(W), position(W), pdaAuth, mint, vaultToken(W), ownerDst(W), tokProg]
    7 Liquidate [7]               [liquidator(S), vault(W), market(W), position(W), pdaAuth, mint, vaultToken(W), liqDst(W), tokProg]
    8 Emergency [8]               [owner(S), vault(W), market(W), position(W), pdaAuth, mint, vaultToken(W), ownerDst(W), tokProg]
    9 SetMarket [9, maxLev u8, paused u8, maxOI u64]   [admin(S), vault, market(W)]
   10 SetOracle [10]                [admin(S), vault(W), newOracle]   (troca a chave do oráculo se ela vazar)
-/
import LeanSVM

open LeanSVM
open LeanSVM.Math
open LeanSVM.CPI

namespace NoraDefi.Perps

private abbrev tagPerp : UInt32 := 0x70726570 -- "perp" little-endian

-- Vault
private abbrev vInit : UInt64 := 0
private abbrev vBump : UInt64 := 1
private abbrev vDec : UInt64 := 2
private abbrev vOpenBps : UInt64 := 4
private abbrev vCloseBps : UInt64 := 6
private abbrev vAdmin : UInt64 := 8
private abbrev vOracle : UInt64 := 40
private abbrev vToken : UInt64 := 72
private abbrev vPda : UInt64 := 104
private abbrev vMint : UInt64 := 136
private abbrev vPool : UInt64 := 168
private abbrev vColl : UInt64 := 176
private abbrev vReserved : UInt64 := 184
private abbrev vMaxAge : UInt64 := 192
private abbrev vBorrowBpd : UInt64 := 200
private abbrev vLiqBps : UInt64 := 202
private abbrev vLiqRewardBps : UInt64 := 204
private abbrev vMaxMoveBps : UInt64 := 206
private abbrev vMinColl : UInt64 := 208
private abbrev vEmergencyAge : UInt64 := 216
private abbrev vaultSize : UInt64 := 224

-- Market
private abbrev mInit : UInt64 := 0
private abbrev mMaxLev : UInt64 := 1
private abbrev mPaused : UInt64 := 2
private abbrev mVault : UInt64 := 8
private abbrev mSymbol : UInt64 := 40
private abbrev mPrice : UInt64 := 48
private abbrev mPriceTime : UInt64 := 56
private abbrev mLongOI : UInt64 := 64
private abbrev mShortOI : UInt64 := 72
private abbrev mMaxOI : UInt64 := 80
private abbrev mCount : UInt64 := 88
private abbrev marketSize : UInt64 := 96

-- Position
private abbrev pStatus : UInt64 := 0
private abbrev pSide : UInt64 := 1
private abbrev pLev : UInt64 := 2
private abbrev pOwner : UInt64 := 8
private abbrev pMarket : UInt64 := 40
private abbrev pColl : UInt64 := 72
private abbrev pSize : UInt64 := 80
private abbrev pEntry : UInt64 := 88
private abbrev pOpenTime : UInt64 := 96
private abbrev pExit : UInt64 := 104
private abbrev pPayout : UInt64 := 112
private abbrev positionSize : UInt64 := 120

abbrev LONG : UInt8 := 1
abbrev SHORT : UInt8 := 2
abbrev OPEN : UInt8 := 1
abbrev CLOSED : UInt8 := 2
abbrev LIQUIDATED : UInt8 := 3
abbrev REFUNDED : UInt8 := 4

/-! ### Modelo matemático puro (os teoremas no fim do arquivo falam destas funções) -/

/-- Lucro limitado à reserva da posição (= tamanho). -/
def capGain (gainRaw size : Nat) : Nat := if gainRaw < size then gainRaw else size

/-- Fechamento: devolve (pagamento ao trader, entra no cofre, sai do cofre).
    Lucro: o trader recebe colateral + lucro − taxas. Prejuízo: perde no máximo o colateral. -/
def settle (coll gain loss fees : Nat) : Nat × Nat × Nat :=
  if gain > 0 then
    let equity := coll + gain
    let fp := if fees < equity then fees else equity
    (equity - fp, fp, gain)
  else
    let lc := if loss < coll then loss else coll
    let rem := coll - lc
    let fp := if fees < rem then fees else rem
    (rem - fp, lc + fp, 0)

/-- Liquidação: o liquidante leva a recompensa (limitada ao colateral), o resto do colateral vai ao cofre. -/
def liquidation (coll rewardRaw : Nat) : Nat × Nat :=
  let r := if rewardRaw < coll then rewardRaw else coll
  (r, coll - r)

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

@[noinline] private def checkVault (v : AccountView) (progId : Ptr) : SolanaM Unit := do
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr v) progId) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen v) == vaultSize) Err.invalidAccountData
  SolanaM.require ((← AccountView.readDataU8 v vInit) == 1) Err.uninitializedAccount

/-- Mercado deste programa, inicializado e pertencente a este cofre. -/
@[noinline] private def checkMarket (m vault : AccountView) (progId : Ptr) : SolanaM Unit := do
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr m) progId) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen m) == marketSize) Err.invalidAccountData
  SolanaM.require ((← AccountView.readDataU8 m mInit) == 1) Err.uninitializedAccount
  requireStored m vault mVault

/-- Preço do mercado, exigindo que tenha sido atualizado há no máximo `maxPriceAge` segundos. -/
@[noinline] private def freshPrice (market vault : AccountView) (now : UInt64) : SolanaM UInt64 := do
  let t ← AccountView.readDataU64 market mPriceTime
  let maxAge ← AccountView.readDataU64 vault vMaxAge
  SolanaM.require (now < t || now - t <= maxAge) Err.invalidArgument
  AccountView.readDataU64 market mPrice

@[noinline] private def transferIn (tokProg src mint vaultTok user : AccountView) (amt : UInt64) (dec : UInt8) :
    SolanaM UInt64 := do
  let before ← AccountView.readDataU64 vaultTok 64
  tokenTransferChecked tokProg src mint vaultTok user amt dec
  let after ← AccountView.readDataU64 vaultTok 64
  checkedSub64 after before

@[noinline] private def signedOut (tokProg vaultTok mint dst pdaAuth vault : AccountView) (amt : UInt64) (dec bump : UInt8) :
    SolanaM Unit := do
  tokenTransferCheckedSigned tokProg vaultTok mint dst pdaAuth amt dec tagPerp (AccountView.keyPtr vault) bump

/-- Lucro bruto e prejuízo de uma posição ao preço `price` (um dos dois é zero).
    Lucro arredonda para baixo e prejuízo para cima: o arredondamento sempre favorece o cofre.
    Quando o preço anda 100% ou mais, o valor satura no tamanho (o limite do lucro e acima do colateral). -/
@[noinline] private def pnlRt (side : UInt8) (size entry price : UInt64) : SolanaM (UInt64 × UInt64) := do
  if side == LONG then
    if price > entry then
      let d := price - entry
      if d >= entry then return (size, 0)
      let g ← mulDiv64 size d entry
      return (g, 0)
    else
      let l ← mulDiv64Ceil size (entry - price) entry
      return (0, l)
  else
    if price < entry then
      let g ← mulDiv64 size (entry - price) entry
      return (g, 0)
    else
      let d := price - entry
      if d >= entry then return (0, size)
      let l ← mulDiv64Ceil size d entry
      return (0, l)

/-- Taxas de saída: empréstimo (por dia, proporcional ao tempo aberto) + taxa de fechamento. -/
@[noinline] private def feesRt (vault position : AccountView) (size now : UInt64) : SolanaM UInt64 := do
  let opened ← AccountView.readDataU64 position pOpenTime
  let dt := if now > opened then now - opened else 0
  let bpd ← loadU16 (AccountView.dataPtr vault) vBorrowBpd
  let borrow ← mulDiv64 size (bpd.toUInt64 * dt) 864000000
  let closeBps ← loadU16 (AccountView.dataPtr vault) vCloseBps
  let cf ← mulDiv64 size closeBps.toUInt64 10000
  checkedAdd64 borrow cf

@[noinline] private def settleRt (coll gain loss fees : UInt64) : SolanaM (UInt64 × UInt64 × UInt64) := do
  if gain > 0 then
    let equity ← checkedAdd64 coll gain
    let fp := if fees < equity then fees else equity
    return (equity - fp, fp, gain)
  else
    let lc := if loss < coll then loss else coll
    let rem := coll - lc
    let fp := if fees < rem then fees else rem
    return (rem - fp, lc + fp, 0)

/-- Libera a posição do cofre e do mercado (reserva, colateral e interesse aberto). -/
@[noinline] private def releaseRt (vault market : AccountView) (side : UInt8) (coll size poolIn poolOut : UInt64) : SolanaM Unit := do
  let pool ← AccountView.readDataU64 vault vPool
  let p1 ← checkedAdd64 pool poolIn
  AccountView.writeDataU64 vault vPool (← checkedSub64 p1 poolOut)
  AccountView.writeDataU64 vault vColl (← checkedSub64 (← AccountView.readDataU64 vault vColl) coll)
  AccountView.writeDataU64 vault vReserved (← checkedSub64 (← AccountView.readDataU64 vault vReserved) size)
  let off : UInt64 := if side == LONG then mLongOI else mShortOI
  AccountView.writeDataU64 market off (← checkedSub64 (← AccountView.readDataU64 market off) size)

/-! ### Handlers -/

@[noinline] private def handleInitVault (a0 : AccountView) (progId ixPtr : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  SolanaM.require (ixLen >= 38) Err.invalidInstructionData
  let admin    := a0
  let vault    ← AccountView.nextCursor admin
  let pdaAuth  ← AccountView.nextCursor vault
  let mint     ← AccountView.nextCursor pdaAuth
  let vaultTok ← AccountView.nextCursor mint
  let oracle   ← AccountView.nextCursor vaultTok
  let tokProg  ← AccountView.nextCursor oracle
  requireNonDup4 admin vault pdaAuth mint
  requireNonDup4 vaultTok oracle tokProg tokProg
  SolanaM.require (← AccountView.isSigner admin) Err.missingRequiredSignature
  SolanaM.require (← AccountView.isSigner vault) Err.missingRequiredSignature
  SolanaM.require (← AccountView.isWritable vault) Err.invalidAccountData
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr vault) progId) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen vault) == vaultSize) Err.invalidAccountData
  SolanaM.require ((← AccountView.readDataU8 vault vInit) == 0) Err.accountAlreadyInitialized
  checkTokenOr2022Prog tokProg
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr mint) (AccountView.keyPtr tokProg)) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen mint) >= 82) Err.invalidAccountData

  let bump      ← loadU8  ixPtr 1
  let openBps   ← loadU16 ixPtr 2
  let closeBps  ← loadU16 ixPtr 4
  let liqBps    ← loadU16 ixPtr 6
  let liqRew    ← loadU16 ixPtr 8
  let maxMove   ← loadU16 ixPtr 10
  let borrowBpd ← loadU16 ixPtr 12
  let maxAge    ← loadU64 ixPtr 14
  let minColl   ← loadU64 ixPtr 22
  let emerg     ← loadU64 ixPtr 30
  SolanaM.require (openBps <= 100 && closeBps <= 100) Err.invalidArgument
  SolanaM.require (liqBps >= 50 && liqBps <= 2000) Err.invalidArgument
  SolanaM.require (liqRew <= 100 && borrowBpd <= 100) Err.invalidArgument
  SolanaM.require (maxMove >= 100 && maxMove <= 5000) Err.invalidArgument
  SolanaM.require (maxAge >= 10 && maxAge <= 3600) Err.invalidArgument
  SolanaM.require (minColl > 0 && emerg >= 3600) Err.invalidArgument
  let dec ← AccountView.readDataU8 mint 44

  -- Prova on-chain: o vaultToken é do PDA ["perp", vault, bump] e do mint informado
  signedOut tokProg vaultTok mint vaultTok pdaAuth vault 0 dec bump

  zeroWords (AccountView.dataPtr vault) 0 (vaultSize >>> 3)
  AccountView.writeDataU8 vault vInit 1
  AccountView.writeDataU8 vault vBump bump
  AccountView.writeDataU8 vault vDec dec
  storeU16 (AccountView.dataPtr vault) vOpenBps openBps
  storeU16 (AccountView.dataPtr vault) vCloseBps closeBps
  pubkeyCopy (AccountView.dataPtr vault + vAdmin) (AccountView.keyPtr admin)
  pubkeyCopy (AccountView.dataPtr vault + vOracle) (AccountView.keyPtr oracle)
  pubkeyCopy (AccountView.dataPtr vault + vToken) (AccountView.keyPtr vaultTok)
  pubkeyCopy (AccountView.dataPtr vault + vPda) (AccountView.keyPtr pdaAuth)
  pubkeyCopy (AccountView.dataPtr vault + vMint) (AccountView.keyPtr mint)
  AccountView.writeDataU64 vault vMaxAge maxAge
  storeU16 (AccountView.dataPtr vault) vBorrowBpd borrowBpd
  storeU16 (AccountView.dataPtr vault) vLiqBps liqBps
  storeU16 (AccountView.dataPtr vault) vLiqRewardBps liqRew
  storeU16 (AccountView.dataPtr vault) vMaxMoveBps maxMove
  AccountView.writeDataU64 vault vMinColl minColl
  AccountView.writeDataU64 vault vEmergencyAge emerg

@[noinline] private def handleInitMarket (a0 : AccountView) (progId ixPtr : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  SolanaM.require (ixLen >= 26) Err.invalidInstructionData
  let admin  := a0
  let vault  ← AccountView.nextCursor admin
  let market ← AccountView.nextCursor vault
  requireNonDup4 admin vault market market
  SolanaM.require (← AccountView.isSigner admin) Err.missingRequiredSignature
  SolanaM.require (← AccountView.isSigner market) Err.missingRequiredSignature
  SolanaM.require (← AccountView.isWritable market) Err.invalidAccountData
  checkVault vault progId
  requireStored vault admin vAdmin
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr market) progId) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen market) == marketSize) Err.invalidAccountData
  SolanaM.require ((← AccountView.readDataU8 market mInit) == 0) Err.accountAlreadyInitialized
  let maxLev ← loadU8 ixPtr 1
  let symbol ← loadU64 ixPtr 2
  let maxOI  ← loadU64 ixPtr 10
  let price  ← loadU64 ixPtr 18
  SolanaM.require (maxLev >= 1 && maxLev <= 20) Err.invalidArgument
  SolanaM.require (maxOI > 0 && price > 0) Err.invalidArgument
  zeroWords (AccountView.dataPtr market) 0 (marketSize >>> 3)
  AccountView.writeDataU8 market mInit 1
  AccountView.writeDataU8 market mMaxLev maxLev
  pubkeyCopy (AccountView.dataPtr market + mVault) (AccountView.keyPtr vault)
  AccountView.writeDataU64 market mSymbol symbol
  AccountView.writeDataU64 market mPrice price
  AccountView.writeDataU64 market mPriceTime (← readUnixTs)
  AccountView.writeDataU64 market mMaxOI maxOI

@[noinline] private def handleFund (a0 : AccountView) (progId ixPtr : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  SolanaM.require (ixLen >= 9) Err.invalidInstructionData
  let admin    := a0
  let vault    ← AccountView.nextCursor admin
  let mint     ← AccountView.nextCursor vault
  let src      ← AccountView.nextCursor mint
  let vaultTok ← AccountView.nextCursor src
  let tokProg  ← AccountView.nextCursor vaultTok
  requireNonDup4 admin vault mint src
  requireNonDup4 vaultTok tokProg tokProg tokProg
  SolanaM.require (← AccountView.isSigner admin) Err.missingRequiredSignature
  SolanaM.require (← AccountView.isWritable vault) Err.invalidAccountData
  checkVault vault progId
  requireStored vault admin vAdmin
  requireStored vault mint vMint
  requireStored vault vaultTok vToken
  checkTokenOr2022Prog tokProg
  let amount ← loadU64 ixPtr 1
  SolanaM.require (amount > 0) Err.invalidArgument
  let got ← transferIn tokProg src mint vaultTok admin amount (← AccountView.readDataU8 vault vDec)
  SolanaM.require (got == amount) Err.invalidArgument
  AccountView.writeDataU64 vault vPool (← checkedAdd64 (← AccountView.readDataU64 vault vPool) amount)

@[noinline] private def handleDefund (a0 : AccountView) (progId ixPtr : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  SolanaM.require (ixLen >= 9) Err.invalidInstructionData
  let admin    := a0
  let vault    ← AccountView.nextCursor admin
  let pdaAuth  ← AccountView.nextCursor vault
  let mint     ← AccountView.nextCursor pdaAuth
  let vaultTok ← AccountView.nextCursor mint
  let dst      ← AccountView.nextCursor vaultTok
  let tokProg  ← AccountView.nextCursor dst
  requireNonDup4 admin vault pdaAuth mint
  requireNonDup4 vaultTok dst tokProg tokProg
  SolanaM.require (← AccountView.isSigner admin) Err.missingRequiredSignature
  SolanaM.require (← AccountView.isWritable vault) Err.invalidAccountData
  checkVault vault progId
  requireStored vault admin vAdmin
  requireStored vault pdaAuth vPda
  requireStored vault mint vMint
  requireStored vault vaultTok vToken
  checkTokenOr2022Prog tokProg
  let amount ← loadU64 ixPtr 1
  let pool ← AccountView.readDataU64 vault vPool
  let free ← checkedSub64 pool (← AccountView.readDataU64 vault vReserved)
  -- Só sai liquidez LIVRE: a reserva dos lucros possíveis dos traders nunca pode ser retirada
  SolanaM.require (amount > 0 && amount <= free) Err.insufficientFunds
  AccountView.writeDataU64 vault vPool (pool - amount)
  signedOut tokProg vaultTok mint dst pdaAuth vault amount (← AccountView.readDataU8 vault vDec) (← AccountView.readDataU8 vault vBump)

@[noinline] private def handleSetPrice (a0 : AccountView) (progId ixPtr : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  SolanaM.require (ixLen >= 9) Err.invalidInstructionData
  let oracle := a0
  let vault  ← AccountView.nextCursor oracle
  let market ← AccountView.nextCursor vault
  requireNonDup4 oracle vault market market
  SolanaM.require (← AccountView.isSigner oracle) Err.missingRequiredSignature
  SolanaM.require (← AccountView.isWritable market) Err.invalidAccountData
  checkVault vault progId
  requireStored vault oracle vOracle
  checkMarket market vault progId
  let price ← loadU64 ixPtr 1
  SolanaM.require (price > 0) Err.invalidArgument
  let now ← readUnixTs
  let t ← AccountView.readDataU64 market mPriceTime
  SolanaM.require (now >= t) Err.invalidArgument
  -- Com preço recente (menos de 1 h), cada atualização anda no máximo `maxMoveBps`
  if now - t <= 3600 then
    let old ← AccountView.readDataU64 market mPrice
    let maxMove ← loadU16 (AccountView.dataPtr vault) vMaxMoveBps
    let bound ← mulDiv64 old maxMove.toUInt64 10000
    let diff := if price > old then price - old else old - price
    SolanaM.require (diff <= bound) Err.invalidArgument
  AccountView.writeDataU64 market mPrice price
  AccountView.writeDataU64 market mPriceTime now

@[noinline] private def handleOpen (a0 : AccountView) (progId ixPtr : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  SolanaM.require (ixLen >= 19) Err.invalidInstructionData
  let owner    := a0
  let vault    ← AccountView.nextCursor owner
  let market   ← AccountView.nextCursor vault
  let position ← AccountView.nextCursor market
  let mint     ← AccountView.nextCursor position
  let src      ← AccountView.nextCursor mint
  let vaultTok ← AccountView.nextCursor src
  let tokProg  ← AccountView.nextCursor vaultTok
  requireNonDup4 owner vault market position
  requireNonDup4 mint src vaultTok tokProg
  SolanaM.require (← AccountView.isSigner owner) Err.missingRequiredSignature
  SolanaM.require (← AccountView.isSigner position) Err.missingRequiredSignature
  SolanaM.require (← AccountView.isWritable vault) Err.invalidAccountData
  SolanaM.require (← AccountView.isWritable market) Err.invalidAccountData
  SolanaM.require (← AccountView.isWritable position) Err.invalidAccountData
  checkVault vault progId
  checkMarket market vault progId
  requireStored vault mint vMint
  requireStored vault vaultTok vToken
  checkTokenOr2022Prog tokProg
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr position) progId) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen position) == positionSize) Err.invalidAccountData
  SolanaM.require ((← AccountView.readDataU8 position pStatus) == 0) Err.accountAlreadyInitialized

  let side   ← loadU8  ixPtr 1
  let lev    ← loadU8  ixPtr 2
  let amount ← loadU64 ixPtr 3
  let limit  ← loadU64 ixPtr 11
  SolanaM.require ((← AccountView.readDataU8 market mPaused) == 0) Err.invalidArgument
  SolanaM.require (side == LONG || side == SHORT) Err.invalidArgument
  SolanaM.require (lev >= 1 && lev <= (← AccountView.readDataU8 market mMaxLev)) Err.invalidArgument
  SolanaM.require (amount >= (← AccountView.readDataU64 vault vMinColl)) Err.invalidArgument

  let now ← readUnixTs
  let price ← freshPrice market vault now
  -- Proteção de preço: long não abre acima de `limit`, short não abre abaixo (0 = sem limite)
  SolanaM.require (limit == 0 || (if side == LONG then price <= limit else price >= limit)) Err.invalidArgument

  let size ← mulDiv64 amount lev.toUInt64 1
  let openBps ← loadU16 (AccountView.dataPtr vault) vOpenBps
  let fee ← mulDiv64 size openBps.toUInt64 10000
  SolanaM.require (fee < amount) Err.invalidArgument
  let coll := amount - fee

  -- Liquidez livre para reservar o lucro máximo desta posição
  let pool ← AccountView.readDataU64 vault vPool
  let reserved ← AccountView.readDataU64 vault vReserved
  let free ← checkedSub64 pool reserved
  SolanaM.require (size <= free) Err.insufficientFunds
  let off : UInt64 := if side == LONG then mLongOI else mShortOI
  let oi ← checkedAdd64 (← AccountView.readDataU64 market off) size
  SolanaM.require (oi <= (← AccountView.readDataU64 market mMaxOI)) Err.invalidArgument

  let got ← transferIn tokProg src mint vaultTok owner amount (← AccountView.readDataU8 vault vDec)
  SolanaM.require (got == amount) Err.invalidArgument

  AccountView.writeDataU64 vault vPool (← checkedAdd64 pool fee)
  AccountView.writeDataU64 vault vColl (← checkedAdd64 (← AccountView.readDataU64 vault vColl) coll)
  AccountView.writeDataU64 vault vReserved (← checkedAdd64 reserved size)
  AccountView.writeDataU64 market off oi
  AccountView.writeDataU64 market mCount (← checkedAdd64 (← AccountView.readDataU64 market mCount) 1)

  zeroWords (AccountView.dataPtr position) 0 (positionSize >>> 3)
  AccountView.writeDataU8 position pStatus OPEN
  AccountView.writeDataU8 position pSide side
  AccountView.writeDataU8 position pLev lev
  pubkeyCopy (AccountView.dataPtr position + pOwner) (AccountView.keyPtr owner)
  pubkeyCopy (AccountView.dataPtr position + pMarket) (AccountView.keyPtr market)
  AccountView.writeDataU64 position pColl coll
  AccountView.writeDataU64 position pSize size
  AccountView.writeDataU64 position pEntry price
  AccountView.writeDataU64 position pOpenTime now

/-- Fecha (op 6), liquida (op 7) ou devolve em emergência (op 8). Mesmas contas para os três. -/
@[noinline] private def handleExit (op : UInt8) (a0 : AccountView) (progId ixPtr : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  let actor    := a0
  let vault    ← AccountView.nextCursor actor
  let market   ← AccountView.nextCursor vault
  let position ← AccountView.nextCursor market
  let pdaAuth  ← AccountView.nextCursor position
  let mint     ← AccountView.nextCursor pdaAuth
  let vaultTok ← AccountView.nextCursor mint
  let dst      ← AccountView.nextCursor vaultTok
  let tokProg  ← AccountView.nextCursor dst
  requireNonDup4 actor vault market position
  requireNonDup4 pdaAuth mint vaultTok dst
  requireNonDup tokProg
  SolanaM.require (← AccountView.isSigner actor) Err.missingRequiredSignature
  SolanaM.require (← AccountView.isWritable vault) Err.invalidAccountData
  SolanaM.require (← AccountView.isWritable market) Err.invalidAccountData
  SolanaM.require (← AccountView.isWritable position) Err.invalidAccountData
  checkVault vault progId
  checkMarket market vault progId
  requireStored vault pdaAuth vPda
  requireStored vault mint vMint
  requireStored vault vaultTok vToken
  checkTokenOr2022Prog tokProg
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr position) progId) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen position) == positionSize) Err.invalidAccountData
  SolanaM.require ((← AccountView.readDataU8 position pStatus) == OPEN) Err.invalidArgument
  requireStored position market pMarket

  let side  ← AccountView.readDataU8 position pSide
  let coll  ← AccountView.readDataU64 position pColl
  let size  ← AccountView.readDataU64 position pSize
  let entry ← AccountView.readDataU64 position pEntry
  let now ← readUnixTs
  let dec  ← AccountView.readDataU8 vault vDec
  let bump ← AccountView.readDataU8 vault vBump

  if op == 8 then
    -- Emergência: o oráculo parou há mais de `emergencyAge`. O dono fecha pelo ÚLTIMO preço publicado, com a
    -- mesma conta do fechamento normal. Assim o dinheiro nunca fica preso, e esperar o oráculo parar não apaga
    -- o prejuízo que já estava registrado (não vira opção grátis contra o cofre).
    requireStored position actor pOwner
    let t ← AccountView.readDataU64 market mPriceTime
    let emerg ← AccountView.readDataU64 vault vEmergencyAge
    SolanaM.require (now > t && now - t > emerg) Err.invalidArgument
    let last ← AccountView.readDataU64 market mPrice
    let (gainRaw, loss) ← pnlRt side size entry last
    let gain := if gainRaw < size then gainRaw else size
    let fees ← feesRt vault position size now
    let (payout, poolIn, poolOut) ← settleRt coll gain loss fees
    releaseRt vault market side coll size poolIn poolOut
    AccountView.writeDataU8 position pStatus REFUNDED
    AccountView.writeDataU64 position pExit last
    AccountView.writeDataU64 position pPayout payout
    if payout > 0 then
      signedOut tokProg vaultTok mint dst pdaAuth vault payout dec bump
  else
    let price ← freshPrice market vault now
    let (gainRaw, loss) ← pnlRt side size entry price
    let gain := if gainRaw < size then gainRaw else size
    let fees ← feesRt vault position size now
    if op == 6 then
      requireStored position actor pOwner
      SolanaM.require (ixLen >= 9) Err.invalidInstructionData
      let limit ← loadU64 ixPtr 1
      -- Proteção de preço na saída: long não fecha abaixo de `limit`, short não fecha acima (0 = sem limite)
      SolanaM.require (limit == 0 || (if side == LONG then price >= limit else price <= limit)) Err.invalidArgument
      let (payout, poolIn, poolOut) ← settleRt coll gain loss fees
      releaseRt vault market side coll size poolIn poolOut
      AccountView.writeDataU8 position pStatus CLOSED
      AccountView.writeDataU64 position pExit price
      AccountView.writeDataU64 position pPayout payout
      if payout > 0 then
        signedOut tokProg vaultTok mint dst pdaAuth vault payout dec bump
    else
      -- Liquidação: patrimônio (colateral + lucro − prejuízo − taxas) abaixo da margem de manutenção
      let liqBps ← loadU16 (AccountView.dataPtr vault) vLiqBps
      let maint ← mulDiv64 size liqBps.toUInt64 10000
      let lhs ← checkedAdd64 coll gain
      let rhs ← checkedAdd64 (← checkedAdd64 loss fees) maint
      SolanaM.require (lhs < rhs) Err.invalidArgument
      let rewBps ← loadU16 (AccountView.dataPtr vault) vLiqRewardBps
      let rewRaw ← mulDiv64 size rewBps.toUInt64 10000
      let reward := if rewRaw < coll then rewRaw else coll
      releaseRt vault market side coll size (coll - reward) 0
      AccountView.writeDataU8 position pStatus LIQUIDATED
      AccountView.writeDataU64 position pExit price
      if reward > 0 then
        signedOut tokProg vaultTok mint dst pdaAuth vault reward dec bump

@[noinline] private def handleSetMarket (a0 : AccountView) (progId ixPtr : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  SolanaM.require (ixLen >= 11) Err.invalidInstructionData
  let admin  := a0
  let vault  ← AccountView.nextCursor admin
  let market ← AccountView.nextCursor vault
  requireNonDup4 admin vault market market
  SolanaM.require (← AccountView.isSigner admin) Err.missingRequiredSignature
  SolanaM.require (← AccountView.isWritable market) Err.invalidAccountData
  checkVault vault progId
  requireStored vault admin vAdmin
  checkMarket market vault progId
  let maxLev ← loadU8 ixPtr 1
  let paused ← loadU8 ixPtr 2
  let maxOI  ← loadU64 ixPtr 3
  SolanaM.require (maxLev >= 1 && maxLev <= 20 && maxOI > 0) Err.invalidArgument
  -- Pausar só impede posições NOVAS: fechar, liquidar e a emergência continuam funcionando
  AccountView.writeDataU8 market mMaxLev maxLev
  AccountView.writeDataU8 market mPaused (if paused == 0 then 0 else 1)
  AccountView.writeDataU64 market mMaxOI maxOI

/-- Troca a chave do oráculo (só o admin). Serve para revogar uma chave vazada sem migrar o cofre. -/
@[noinline] private def handleSetOracle (a0 : AccountView) (progId : Ptr) : SolanaM Unit := do
  let admin     := a0
  let vault     ← AccountView.nextCursor admin
  let newOracle ← AccountView.nextCursor vault
  requireNonDup4 admin vault newOracle newOracle
  SolanaM.require (← AccountView.isSigner admin) Err.missingRequiredSignature
  SolanaM.require (← AccountView.isWritable vault) Err.invalidAccountData
  checkVault vault progId
  requireStored vault admin vAdmin
  pubkeyCopy (AccountView.dataPtr vault + vOracle) (AccountView.keyPtr newOracle)

def entrypoint (input : Ptr) : SolanaM Unit := do
  let (n, a0, ix, progId) ← Input.parseIxOnly input
  SolanaM.require (ix.len >= 1) Err.invalidInstructionData
  let op ← loadU8 ix.ptr 0
  if op == 0 then
    SolanaM.require (n >= 7) Err.notEnoughAccountKeys
    handleInitVault a0 progId ix.ptr ix.len
  else if op == 1 then
    SolanaM.require (n >= 3) Err.notEnoughAccountKeys
    handleInitMarket a0 progId ix.ptr ix.len
  else if op == 2 then
    SolanaM.require (n >= 6) Err.notEnoughAccountKeys
    handleFund a0 progId ix.ptr ix.len
  else if op == 3 then
    SolanaM.require (n >= 7) Err.notEnoughAccountKeys
    handleDefund a0 progId ix.ptr ix.len
  else if op == 4 then
    SolanaM.require (n >= 3) Err.notEnoughAccountKeys
    handleSetPrice a0 progId ix.ptr ix.len
  else if op == 5 then
    SolanaM.require (n >= 8) Err.notEnoughAccountKeys
    handleOpen a0 progId ix.ptr ix.len
  else if op == 6 || op == 7 || op == 8 then
    SolanaM.require (n >= 9) Err.notEnoughAccountKeys
    handleExit op a0 progId ix.ptr ix.len
  else if op == 9 then
    SolanaM.require (n >= 3) Err.notEnoughAccountKeys
    handleSetMarket a0 progId ix.ptr ix.len
  else if op == 10 then
    SolanaM.require (n >= 3) Err.notEnoughAccountKeys
    handleSetOracle a0 progId
  else
    SolanaM.fail Err.invalidInstructionData

/-! ### Teoremas (checados pelo kernel do Lean) -/

/-- **Fechar uma posição conserva o dinheiro**: o que o trader recebe + o que entra no cofre
    = o colateral dele + o que sai do cofre. Nenhum centavo aparece ou some. -/
theorem settle_conserves (c g l f : Nat) :
    (settle c g l f).1 + (settle c g l f).2.1 = c + (settle c g l f).2.2 := by
  unfold settle
  by_cases hg : g > 0
  · simp only [hg, if_true]
    split <;> omega
  · simp only [hg, if_false]
    split <;> split <;> omega

/-- **O cofre nunca paga mais do que o lucro (limitado)**: o que sai do cofre ≤ o lucro informado. -/
theorem settle_out_le_gain (c g l f : Nat) : (settle c g l f).2.2 ≤ g := by
  unfold settle
  by_cases hg : g > 0
  · simp [hg]
  · simp [hg]

/-- **O lucro é limitado ao tamanho da posição**, que é exatamente o que ela reservou no cofre. -/
theorem capGain_le_size (gainRaw size : Nat) : capGain gainRaw size ≤ size := by
  unfold capGain; split <;> omega

/-- **O trader nunca perde mais do que o colateral**: sem lucro, o cofre não recebe mais que o colateral. -/
theorem loss_bounded_by_collateral (c l f : Nat) : (settle c 0 l f).2.1 ≤ c := by
  unfold settle
  simp only [show ¬ (0 > 0) from by omega, if_false]
  split <;> split <;> omega

/-- **O cofre é solvente a cada fechamento**: se a reserva da posição (= tamanho) está contida no total
    reservado, e o total reservado nunca passa do `pool` (garantido ao abrir e ao retirar), então
    pagar o lucro nunca deixa o `pool` negativo. -/
theorem vault_solvent (pool reserved size c gainRaw l f : Nat)
    (hr : size ≤ reserved) (hp : reserved ≤ pool) :
    (settle c (capGain gainRaw size) l f).2.2 ≤ pool + (settle c (capGain gainRaw size) l f).2.1 := by
  have h1 := settle_out_le_gain c (capGain gainRaw size) l f
  have h2 := capGain_le_size gainRaw size
  omega

/-- **Liquidação conserva o dinheiro**: recompensa do liquidante + parte do cofre = colateral. -/
theorem liquidation_conserves (c r : Nat) : (liquidation c r).1 + (liquidation c r).2 = c := by
  unfold liquidation; simp only; split <;> omega

/-- **Abrir mantém o cofre coberto**: se a posição só abre com `size ≤ pool − reserved`, depois de abrir
    o total reservado continua ≤ pool (a taxa de abertura só aumenta o pool). -/
theorem open_keeps_reserve (pool reserved size fee : Nat) (h : size ≤ pool - reserved) (hr : reserved ≤ pool) :
    reserved + size ≤ pool + fee := by
  omega

end NoraDefi.Perps
