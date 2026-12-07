/-
  NoraDefi.Spot — Balcão de swap a preço de oráculo: troca USDC ⇄ um ativo tokenizado (ação ou moeda de teste).

  Cada ativo tem um "balcão" (desk) com dois cofres de token, ambos do PDA ["spot", desk]:
    - cofre de USDC e cofre do ativo (estoque colocado pelo admin);
    - o preço vem da conta de MERCADO do long/short (NoraDefi.Perps), a mesma que o oráculo da Defeira
      atualiza. O balcão guarda o endereço e o dono (programa) dessa conta e exige preço recente.
  Comprar: o usuário paga USDC e recebe o ativo pelo preço do oráculo, menos a taxa.
  Vender: o usuário paga o ativo e recebe USDC pelo preço do oráculo, menos a taxa.
  Arredondamento sempre a favor do balcão; a taxa fica no cofre de USDC.

  Layout do Desk (296 bytes):
    [0] init | [1] bump | [2] assetDecimals | [3] paused | [4] feeBps u16
    [8..40] admin | [40..72] usdcMint | [72..104] assetMint | [104..136] usdcVault | [136..168] assetVault
    [168..200] pdaAuth | [200..232] priceMarket | [232..264] priceProgram (dono da conta de mercado)
    [264] maxPriceAge | [272] scale (10^assetDecimals) | [280] volume em USDC | [288] número de trocas

  Instruções:
    0 InitDesk [0, bump u8, feeBps u16, maxAge u64]
       [admin(S), desk(S,W), pdaAuth, usdcMint, assetMint, usdcVault(W), assetVault(W), priceMarket, tokProg]
    1 Buy  [1, usdcIn u64, minOut u64]
    2 Sell [2, assetIn u64, minOut u64]
       [user(S), desk(W), pdaAuth, priceMarket, usdcMint, assetMint, userUsdc(W), userAsset(W), usdcVault(W), assetVault(W), tokProg]
    3 Withdraw [3, which u8 (0 USDC, 1 ativo), amount u64]  [admin(S), desk, pdaAuth, mint, vaultTok(W), dst(W), tokProg]
    4 SetDesk [4, feeBps u16, paused u8, maxAge u64]          [admin(S), desk(W)]
-/
import LeanSVM

open LeanSVM
open LeanSVM.Math
open LeanSVM.CPI

namespace NoraDefi.Spot

private abbrev tagSpot : UInt32 := 0x746f7073 -- "spot" little-endian

private abbrev dInit : UInt64 := 0
private abbrev dBump : UInt64 := 1
private abbrev dDec : UInt64 := 2
private abbrev dPaused : UInt64 := 3
private abbrev dFee : UInt64 := 4
private abbrev dAdmin : UInt64 := 8
private abbrev dUsdcMint : UInt64 := 40
private abbrev dAssetMint : UInt64 := 72
private abbrev dUsdcVault : UInt64 := 104
private abbrev dAssetVault : UInt64 := 136
private abbrev dPda : UInt64 := 168
private abbrev dMarket : UInt64 := 200
private abbrev dMarketProg : UInt64 := 232
private abbrev dMaxAge : UInt64 := 264
private abbrev dScale : UInt64 := 272
private abbrev dVolume : UInt64 := 280
private abbrev dTrades : UInt64 := 288
private abbrev deskSize : UInt64 := 296

-- Conta de mercado do long/short (NoraDefi.Perps)
private abbrev mInit : UInt64 := 0
private abbrev mPrice : UInt64 := 48
private abbrev mPriceTime : UInt64 := 56
private abbrev marketSize : UInt64 := 96

/-! ### Modelo matemático puro -/

/-- Taxa arredondada para cima (a favor do balcão). -/
def feeCeil (amt bps : Nat) : Nat := (amt * bps + 9999) / 10000

/-- Quanto do ativo sai numa compra: valor líquido em USDC ÷ preço, em unidades do ativo. -/
def buyOut (net scale price : Nat) : Nat := net * scale / price

/-- Quanto de USDC (bruto) vale uma venda: quantidade × preço, em unidades do USDC. -/
def sellGross (amt price scale : Nat) : Nat := amt * price / scale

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

@[noinline] private def checkDesk (d : AccountView) (progId : Ptr) : SolanaM Unit := do
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr d) progId) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen d) == deskSize) Err.invalidAccountData
  SolanaM.require ((← AccountView.readDataU8 d dInit) == 1) Err.uninitializedAccount

private def pow10 (d : UInt8) : UInt64 :=
  if d == 0 then 1 else if d == 1 then 10 else if d == 2 then 100 else if d == 3 then 1000
  else if d == 4 then 10000 else if d == 5 then 100000 else if d == 6 then 1000000
  else if d == 7 then 10000000 else if d == 8 then 100000000 else 1000000000

@[noinline] private def transferIn (tokProg src mint vaultTok user : AccountView) (amt : UInt64) (dec : UInt8) :
    SolanaM UInt64 := do
  let before ← AccountView.readDataU64 vaultTok 64
  tokenTransferChecked tokProg src mint vaultTok user amt dec
  let after ← AccountView.readDataU64 vaultTok 64
  checkedSub64 after before

@[noinline] private def signedOut (tokProg vaultTok mint dst pdaAuth desk : AccountView) (amt : UInt64) (dec bump : UInt8) :
    SolanaM Unit := do
  tokenTransferCheckedSigned tokProg vaultTok mint dst pdaAuth amt dec tagSpot (AccountView.keyPtr desk) bump

/-- Preço do mercado do long/short, exigindo a conta certa (endereço e dono guardados) e preço recente. -/
@[noinline] private def oraclePrice (desk market : AccountView) : SolanaM UInt64 := do
  requireStored desk market dMarket
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr market) (AccountView.dataPtr desk + dMarketProg)) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen market) == marketSize) Err.invalidAccountData
  let now ← readUnixTs
  let t ← AccountView.readDataU64 market mPriceTime
  let maxAge ← AccountView.readDataU64 desk dMaxAge
  SolanaM.require (now < t || now - t <= maxAge) Err.invalidArgument
  let p ← AccountView.readDataU64 market mPrice
  SolanaM.require (p > 0) Err.invalidArgument
  return p

/-! ### Handlers -/

@[noinline] private def handleInit (a0 : AccountView) (progId ixPtr : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  SolanaM.require (ixLen >= 12) Err.invalidInstructionData
  let admin      := a0
  let desk       ← AccountView.nextCursor admin
  let pdaAuth    ← AccountView.nextCursor desk
  let usdcMint   ← AccountView.nextCursor pdaAuth
  let assetMint  ← AccountView.nextCursor usdcMint
  let usdcVault  ← AccountView.nextCursor assetMint
  let assetVault ← AccountView.nextCursor usdcVault
  let market     ← AccountView.nextCursor assetVault
  let tokProg    ← AccountView.nextCursor market
  requireNonDup4 admin desk pdaAuth usdcMint
  requireNonDup4 assetMint usdcVault assetVault market
  requireNonDup tokProg
  SolanaM.require (← AccountView.isSigner admin) Err.missingRequiredSignature
  SolanaM.require (← AccountView.isSigner desk) Err.missingRequiredSignature
  SolanaM.require (← AccountView.isWritable desk) Err.invalidAccountData
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr desk) progId) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen desk) == deskSize) Err.invalidAccountData
  SolanaM.require ((← AccountView.readDataU8 desk dInit) == 0) Err.accountAlreadyInitialized
  checkTokenOr2022Prog tokProg
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr usdcMint) (AccountView.keyPtr tokProg)) Err.illegalOwner
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr assetMint) (AccountView.keyPtr tokProg)) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen usdcMint) >= 82) Err.invalidAccountData
  SolanaM.require ((← AccountView.dataLen assetMint) >= 82) Err.invalidAccountData
  SolanaM.require ((← AccountView.dataLen market) == marketSize) Err.invalidAccountData
  SolanaM.require ((← AccountView.readDataU8 market mInit) == 1) Err.uninitializedAccount

  let bump   ← loadU8  ixPtr 1
  let feeBps ← loadU16 ixPtr 2
  let maxAge ← loadU64 ixPtr 4
  SolanaM.require (feeBps <= 500) Err.invalidArgument
  SolanaM.require (maxAge >= 10 && maxAge <= 3600) Err.invalidArgument
  let usdcDec  ← AccountView.readDataU8 usdcMint 44
  let assetDec ← AccountView.readDataU8 assetMint 44
  SolanaM.require (usdcDec == 6 && assetDec <= 9) Err.invalidArgument

  -- Prova on-chain: os dois cofres são do PDA ["spot", desk, bump] e dos mints informados
  signedOut tokProg usdcVault usdcMint usdcVault pdaAuth desk 0 usdcDec bump
  signedOut tokProg assetVault assetMint assetVault pdaAuth desk 0 assetDec bump

  zeroWords (AccountView.dataPtr desk) 0 (deskSize >>> 3)
  AccountView.writeDataU8 desk dInit 1
  AccountView.writeDataU8 desk dBump bump
  AccountView.writeDataU8 desk dDec assetDec
  storeU16 (AccountView.dataPtr desk) dFee feeBps
  pubkeyCopy (AccountView.dataPtr desk + dAdmin) (AccountView.keyPtr admin)
  pubkeyCopy (AccountView.dataPtr desk + dUsdcMint) (AccountView.keyPtr usdcMint)
  pubkeyCopy (AccountView.dataPtr desk + dAssetMint) (AccountView.keyPtr assetMint)
  pubkeyCopy (AccountView.dataPtr desk + dUsdcVault) (AccountView.keyPtr usdcVault)
  pubkeyCopy (AccountView.dataPtr desk + dAssetVault) (AccountView.keyPtr assetVault)
  pubkeyCopy (AccountView.dataPtr desk + dPda) (AccountView.keyPtr pdaAuth)
  pubkeyCopy (AccountView.dataPtr desk + dMarket) (AccountView.keyPtr market)
  pubkeyCopy (AccountView.dataPtr desk + dMarketProg) (AccountView.ownerPtr market)
  AccountView.writeDataU64 desk dMaxAge maxAge
  AccountView.writeDataU64 desk dScale (pow10 assetDec)

@[noinline] private def handleTrade (op : UInt8) (a0 : AccountView) (progId ixPtr : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  SolanaM.require (ixLen >= 17) Err.invalidInstructionData
  let user       := a0
  let desk       ← AccountView.nextCursor user
  let pdaAuth    ← AccountView.nextCursor desk
  let market     ← AccountView.nextCursor pdaAuth
  let usdcMint   ← AccountView.nextCursor market
  let assetMint  ← AccountView.nextCursor usdcMint
  let userUsdc   ← AccountView.nextCursor assetMint
  let userAsset  ← AccountView.nextCursor userUsdc
  let usdcVault  ← AccountView.nextCursor userAsset
  let assetVault ← AccountView.nextCursor usdcVault
  let tokProg    ← AccountView.nextCursor assetVault
  requireNonDup4 user desk pdaAuth market
  requireNonDup4 usdcMint assetMint userUsdc userAsset
  requireNonDup4 usdcVault assetVault tokProg tokProg
  SolanaM.require (← AccountView.isSigner user) Err.missingRequiredSignature
  SolanaM.require (← AccountView.isWritable desk) Err.invalidAccountData
  checkDesk desk progId
  requireStored desk pdaAuth dPda
  requireStored desk usdcMint dUsdcMint
  requireStored desk assetMint dAssetMint
  requireStored desk usdcVault dUsdcVault
  requireStored desk assetVault dAssetVault
  checkTokenOr2022Prog tokProg
  SolanaM.require ((← AccountView.readDataU8 desk dPaused) == 0) Err.invalidArgument

  let amountIn ← loadU64 ixPtr 1
  let minOut   ← loadU64 ixPtr 9
  SolanaM.require (amountIn > 0) Err.invalidArgument
  let price ← oraclePrice desk market
  let scale ← AccountView.readDataU64 desk dScale
  let feeBps ← loadU16 (AccountView.dataPtr desk) dFee
  let assetDec ← AccountView.readDataU8 desk dDec
  let bump ← AccountView.readDataU8 desk dBump
  if op == 1 then
    -- Compra: USDC entra (creditado pelo que realmente chegou), ativo sai
    let got ← transferIn tokProg userUsdc usdcMint usdcVault user amountIn 6
    let fee ← mulDiv64Ceil got feeBps.toUInt64 10000
    let net ← checkedSub64 got fee
    let out ← mulDiv64 net scale price
    SolanaM.require (out > 0 && out >= minOut) Err.invalidArgument
    signedOut tokProg assetVault assetMint userAsset pdaAuth desk out assetDec bump
    AccountView.writeDataU64 desk dVolume (← checkedAdd64 (← AccountView.readDataU64 desk dVolume) got)
  else
    -- Venda: ativo entra, USDC sai
    let got ← transferIn tokProg userAsset assetMint assetVault user amountIn assetDec
    let gross ← mulDiv64 got price scale
    let fee ← mulDiv64Ceil gross feeBps.toUInt64 10000
    let out ← checkedSub64 gross fee
    SolanaM.require (out > 0 && out >= minOut) Err.invalidArgument
    signedOut tokProg usdcVault usdcMint userUsdc pdaAuth desk out 6 bump
    AccountView.writeDataU64 desk dVolume (← checkedAdd64 (← AccountView.readDataU64 desk dVolume) gross)
  AccountView.writeDataU64 desk dTrades (← checkedAdd64 (← AccountView.readDataU64 desk dTrades) 1)

@[noinline] private def handleWithdraw (a0 : AccountView) (progId ixPtr : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  SolanaM.require (ixLen >= 10) Err.invalidInstructionData
  let admin    := a0
  let desk     ← AccountView.nextCursor admin
  let pdaAuth  ← AccountView.nextCursor desk
  let mint     ← AccountView.nextCursor pdaAuth
  let vaultTok ← AccountView.nextCursor mint
  let dst      ← AccountView.nextCursor vaultTok
  let tokProg  ← AccountView.nextCursor dst
  requireNonDup4 admin desk pdaAuth mint
  requireNonDup4 vaultTok dst tokProg tokProg
  SolanaM.require (← AccountView.isSigner admin) Err.missingRequiredSignature
  checkDesk desk progId
  requireStored desk admin dAdmin
  requireStored desk pdaAuth dPda
  checkTokenOr2022Prog tokProg
  let which  ← loadU8 ixPtr 1
  let amount ← loadU64 ixPtr 2
  SolanaM.require (amount > 0) Err.invalidArgument
  let dec ← if which == 0 then do
      requireStored desk mint dUsdcMint
      requireStored desk vaultTok dUsdcVault
      pure (6 : UInt8)
    else do
      requireStored desk mint dAssetMint
      requireStored desk vaultTok dAssetVault
      AccountView.readDataU8 desk dDec
  signedOut tokProg vaultTok mint dst pdaAuth desk amount dec (← AccountView.readDataU8 desk dBump)

@[noinline] private def handleSetDesk (a0 : AccountView) (progId ixPtr : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  SolanaM.require (ixLen >= 12) Err.invalidInstructionData
  let admin := a0
  let desk  ← AccountView.nextCursor admin
  requireNonDup4 admin desk desk desk
  SolanaM.require (← AccountView.isSigner admin) Err.missingRequiredSignature
  SolanaM.require (← AccountView.isWritable desk) Err.invalidAccountData
  checkDesk desk progId
  requireStored desk admin dAdmin
  let feeBps ← loadU16 ixPtr 1
  let paused ← loadU8 ixPtr 3
  let maxAge ← loadU64 ixPtr 4
  SolanaM.require (feeBps <= 500 && maxAge >= 10 && maxAge <= 3600) Err.invalidArgument
  storeU16 (AccountView.dataPtr desk) dFee feeBps
  AccountView.writeDataU8 desk dPaused (if paused == 0 then 0 else 1)
  AccountView.writeDataU64 desk dMaxAge maxAge

def entrypoint (input : Ptr) : SolanaM Unit := do
  let (n, a0, ix, progId) ← Input.parseIxOnly input
  SolanaM.require (ix.len >= 1) Err.invalidInstructionData
  let op ← loadU8 ix.ptr 0
  if op == 0 then
    SolanaM.require (n >= 9) Err.notEnoughAccountKeys
    handleInit a0 progId ix.ptr ix.len
  else if op == 1 || op == 2 then
    SolanaM.require (n >= 11) Err.notEnoughAccountKeys
    handleTrade op a0 progId ix.ptr ix.len
  else if op == 3 then
    SolanaM.require (n >= 7) Err.notEnoughAccountKeys
    handleWithdraw a0 progId ix.ptr ix.len
  else if op == 4 then
    SolanaM.require (n >= 2) Err.notEnoughAccountKeys
    handleSetDesk a0 progId ix.ptr ix.len
  else
    SolanaM.fail Err.invalidInstructionData

/-! ### Teoremas (checados pelo kernel do Lean) -/

/-- **A compra nunca entrega mais do que foi pago**: o ativo entregue, ao preço do oráculo, vale no máximo
    o valor líquido pago (o arredondamento fica com o balcão). -/
theorem buy_value_le_paid (net scale price : Nat) : buyOut net scale price * price ≤ net * scale := by
  unfold buyOut; exact Nat.div_mul_le_self _ _

/-- **A venda nunca paga mais do que o ativo vale**: USDC bruto × escala ≤ quantidade × preço. -/
theorem sell_value_le_worth (amt price scale : Nat) : sellGross amt price scale * scale ≤ amt * price := by
  unfold sellGross; exact Nat.div_mul_le_self _ _

/-- **A taxa nunca passa do valor da troca** (com taxa de até 100%), então o líquido nunca fica negativo. -/
theorem fee_le_amount (amt bps : Nat) (h : bps ≤ 10000) : feeCeil amt bps ≤ amt := by
  unfold feeCeil
  have hx : amt * bps ≤ amt * 10000 := Nat.mul_le_mul_left amt h
  generalize amt * bps = x at hx
  omega

/-- **Ida e volta não dá lucro**: comprar com `net` e vender o que recebeu, ao mesmo preço e sem taxa,
    devolve no máximo `net` (em unidades do USDC). -/
theorem round_trip_no_profit (net scale price : Nat) :
    sellGross (buyOut net scale price) price scale ≤ net := by
  unfold sellGross
  apply Nat.div_le_of_le_mul
  rw [Nat.mul_comm scale net]
  exact buy_value_le_paid net scale price

end NoraDefi.Spot
