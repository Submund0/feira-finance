/-
  NoraDefi.Pool — Pool AMM USDC/BRS (produto constante x·y = k) em Lean 4 → Solana sBPF.

  Baseado em `Examples.Amm` do lean-svm, com estas correções de segurança:
    * LP token real (mint SPL cuja autoridade é o PDA da pool). O exemplo original só
      somava `lpSupply` e deixava qualquer assinante sacar a liquidez.
    * InitPool exige a assinatura da conta da pool (evita front-run) e PROVA on-chain,
      com uma transferência assinada de 0 (vault → ele mesmo), que:
        - o `pdaAuth` informado é mesmo o PDA ["pool", pool, bump] deste programa;
        - cada vault pertence ao PDA e é do mint informado, com os decimais certos.
    * O mint de LP precisa ter supply 0, autoridade = PDA e nenhuma freeze authority.
    * O primeiro depósito não multiplica amtA*amtB (que estourava em u64). LP inicial
      = amtA, com MIN_LIQ unidades travadas para sempre (contra o ataque de inflação).
    * Depósitos posteriores cobram ceil(lp·reserva/S) de cada token (arredondado a favor
      da pool) e devolvem o excedente para o usuário (não cobram).
    * Créditos medem o saldo real do vault antes e depois da CPI. A liquidez exige
      recebimento exato (bloqueia tokens com taxa de transferência). O swap credita o
      valor realmente recebido.

  Layout da conta da pool (160 bytes):
    [0]        initialized : u8
    [1]        bump        : u8   (seeds PDA: ["pool", pool_key, bump])
    [2]        decimalsA   : u8
    [3]        decimalsB   : u8
    [4..6]     feeBps      : u16  (máx. 1000 = 10%)
    [8..40]    vaultA      : Pubkey
    [40..72]   vaultB      : Pubkey
    [72..104]  lpMint      : Pubkey
    [104..112] reserveA    : u64
    [112..120] reserveB    : u64
    [120..128] lpSupply    : u64  (inclui MIN_LIQ travado)
    [128..160] pdaAuth     : Pubkey

  Instruções:
    0 InitPool  [0, bump:u8, feeBps:u16]
      Contas (10): [payer(S), pool(S,W), pdaAuth, mintA, mintB, vaultA(W), vaultB(W),
                    lpMint, tokProgA, tokProgB]
    1 AddLiquidity [1, maxA:u64, maxB:u64, minLp:u64]
      Contas (14): [user(S), pool(W), pdaAuth, mintA, mintB, vaultA(W), vaultB(W),
                    userA(W), userB(W), lpMint(W), userLp(W), tokProgA, tokProgB, tokProgLp]
    2 SwapExactIn [2, dir:u8 (0=A→B, 1=B→A), amtIn:u64, minOut:u64]
      Contas (11): [user(S), pool(W), pdaAuth, mintIn, mintOut, vaultIn(W), vaultOut(W),
                    userIn(W), userOut(W), tokProgIn, tokProgOut]
    3 RemoveLiquidity [3, lpBurn:u64, minA:u64, minB:u64]
      Contas (14): mesma ordem do AddLiquidity
-/
import LeanSVM

open LeanSVM
open LeanSVM.Math
open LeanSVM.CPI

namespace NoraDefi.Pool

private abbrev tagPool : UInt32 := 0x6c6f6f70 -- "pool" little-endian

private abbrev offInit     : UInt64 := 0
private abbrev offBump     : UInt64 := 1
private abbrev offDecA     : UInt64 := 2
private abbrev offDecB     : UInt64 := 3
private abbrev offFeeBps   : UInt64 := 4
private abbrev offVaultA   : UInt64 := 8
private abbrev offVaultB   : UInt64 := 40
private abbrev offLpMint   : UInt64 := 72
private abbrev offResA     : UInt64 := 104
private abbrev offResB     : UInt64 := 112
private abbrev offLpSupply : UInt64 := 120
private abbrev offPda      : UInt64 := 128
private abbrev poolDataSize : UInt64 := 160

/-- LP travado para sempre no primeiro depósito (anti-inflação). -/
abbrev MIN_LIQ : UInt64 := 1000

-- Layout de conta SPL Token: mint [0..32], owner [32..64], amount [64..72]
private abbrev tokAmountOff : UInt64 := 64
-- Layout de Mint SPL: authOpt u32 [0..4], auth [4..36], supply [36..44], decimals [44],
-- isInit [45], freezeOpt u32 [46..50]
private abbrev mintAuthOptOff : UInt64 := 0
private abbrev mintAuthOff    : UInt64 := 4
private abbrev mintSupplyOff  : UInt64 := 36
private abbrev mintDecOff     : UInt64 := 44
private abbrev mintFreezeOff  : UInt64 := 46

/-! ### Modelo matemático puro (usado nos teoremas; o runtime calcula o mesmo com `mulDiv64`) -/

/-- Saída do swap com taxa: `out = ⌊(dx·(1-fee))·y / (x + dx·(1-fee))⌋`. -/
def calcSwapOut (resIn resOut amountIn feeBps : Nat) : Nat :=
  let amtAfterFee := (amountIn * (10000 - feeBps)) / 10000
  (amtAfterFee * resOut) / (resIn + amtAfterFee)

/-- Quanto o depósito cobra de um token para emitir `lp` cotas: `⌈lp·res/S⌉`. -/
def depositCost (lp res supply : Nat) : Nat := (lp * res + supply - 1) / supply

/-- Quanto o saque paga de um token ao queimar `burn` cotas: `⌊burn·res/S⌋`. -/
def withdrawOut (burn res supply : Nat) : Nat := (burn * res) / supply

/-! ### Contas duplicadas
  O parser do lean-svm (`nextCursor`) devolve, para uma conta repetida na instrução, um
  ponteiro para a entrada "dup" de 8 bytes, e não para a conta original. Ler chave/dono ali
  lê lixo. Por isso: (1) toda conta comum precisa ser única (fail-closed) e (2) os programas
  de token, que podem repetir de forma legítima (ex.: USDC e LP no mesmo SPL Token), são
  resolvidos para a conta original pelo índice. -/

@[noinline] def requireNonDup (acc : AccountView) : SolanaM Unit := do
  let d ← rawLoadU8 acc
  SolanaM.require (d == ABI.nonDupMarker) Err.invalidArgument

/-- Resolve `raw` (que pode ser duplicata da conta de índice `i1` ou `i2`) para a view original. -/
@[noinline] def resolveDup (raw c1 : AccountView) (i1 : UInt8) (c2 : AccountView) (i2 : UInt8) :
    SolanaM AccountView := do
  let d ← rawLoadU8 raw
  if d == ABI.nonDupMarker then return raw
  else if d == i1 then return c1
  else if d == i2 then return c2
  else SolanaM.fail Err.invalidArgument

@[noinline] def requireNonDup4 (a b c d : AccountView) : SolanaM Unit := do
  requireNonDup a
  requireNonDup b
  requireNonDup c
  requireNonDup d

/-! ### Helpers de runtime -/

@[noinline] private def checkPool (pool : AccountView) (progId : Ptr) : SolanaM Unit := do
  SolanaM.require (← AccountView.isWritable pool) Err.invalidAccountData
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr pool) progId) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen pool) == poolDataSize) Err.invalidAccountData
  SolanaM.require ((← AccountView.readDataU8 pool offInit) == 1) Err.uninitializedAccount

/-- Exige que `acc` seja exatamente a chave guardada em `pool.data[off..off+32]`. -/
@[noinline] private def requireStored (pool acc : AccountView) (off : UInt64) : SolanaM Unit := do
  SolanaM.require (← pubkeyEq (AccountView.dataPtr pool + off) (AccountView.keyPtr acc)) Err.invalidAccountData

@[inline] private def tokBalance (acc : AccountView) : SolanaM UInt64 :=
  AccountView.readDataU64 acc tokAmountOff

/-- Transfere do usuário para o vault e devolve o valor que REALMENTE chegou no vault. -/
@[noinline] private def transferIn (tokProg src mint vault user : AccountView) (amt : UInt64) (dec : UInt8) :
    SolanaM UInt64 := do
  let before ← tokBalance vault
  tokenTransferChecked tokProg src mint vault user amt dec
  let after ← tokBalance vault
  checkedSub64 after before

/-- Igual a `transferIn`, mas falha se chegou menos que `amt` (token com taxa de transferência). -/
@[noinline] private def transferInExact (tokProg src mint vault user : AccountView) (amt : UInt64) (dec : UInt8) :
    SolanaM Unit := do
  let got ← transferIn tokProg src mint vault user amt dec
  SolanaM.require (got == amt) Err.invalidArgument

@[noinline] private def poolSignedOut (tokProg vault mint dst pdaAuth pool : AccountView) (amt : UInt64) (dec bump : UInt8) :
    SolanaM Unit := do
  tokenTransferCheckedSigned tokProg vault mint dst pdaAuth amt dec tagPool (AccountView.keyPtr pool) bump

/-- Exige que o DONO da conta (ex.: o mint de LP) seja o SPL Token clássico. -/
@[noinline] private def requireOwnedByClassicToken (acc : AccountView) : SolanaM Unit := do
  let k := AccountView.ownerPtr acc
  let w0 ← loadU64 k 0
  let w1 ← loadU64 k 8
  let w2 ← loadU64 k 16
  let w3 ← loadU64 k 24
  SolanaM.require (w0 == TOKEN_PROG_W0 && w1 == TOKEN_PROG_W1 &&
                   w2 == TOKEN_PROG_W2 && w3 == TOKEN_PROG_W3) Err.illegalOwner

/-! ### Handlers -/

@[noinline] private def handleInitPool (a0 : AccountView) (progId ixPtr : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  SolanaM.require (ixLen >= 4) Err.invalidInstructionData
  let payer    := a0
  let pool     ← AccountView.nextCursor payer
  let pdaAuth  ← AccountView.nextCursor pool
  let mintA    ← AccountView.nextCursor pdaAuth
  let mintB    ← AccountView.nextCursor mintA
  let vaultA   ← AccountView.nextCursor mintB
  let vaultB   ← AccountView.nextCursor vaultA
  let lpMint   ← AccountView.nextCursor vaultB
  let tokProgA ← AccountView.nextCursor lpMint
  let tokProgBRaw ← AccountView.nextCursor tokProgA
  requireNonDup4 payer pool pdaAuth mintA
  requireNonDup4 mintB vaultA vaultB lpMint
  requireNonDup tokProgA
  let tokProgB ← resolveDup tokProgBRaw tokProgA 8 tokProgA 8

  SolanaM.require (← AccountView.isSigner payer) Err.missingRequiredSignature
  -- A conta da pool precisa assinar: ninguém inicializa a pool de outra pessoa.
  SolanaM.require (← AccountView.isSigner pool) Err.missingRequiredSignature
  SolanaM.require (← AccountView.isWritable pool) Err.invalidAccountData
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr pool) progId) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen pool) == poolDataSize) Err.invalidAccountData
  SolanaM.require ((← AccountView.readDataU8 pool offInit) == 0) Err.accountAlreadyInitialized
  checkTokenOr2022Prog tokProgA
  checkTokenOr2022Prog tokProgB
  SolanaM.require (!(← pubkeyEq (AccountView.keyPtr mintA) (AccountView.keyPtr mintB))) Err.invalidArgument
  SolanaM.require (!(← pubkeyEq (AccountView.keyPtr vaultA) (AccountView.keyPtr vaultB))) Err.invalidArgument
  -- Mints pertencem ao programa de token informado
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr mintA) (AccountView.keyPtr tokProgA)) Err.illegalOwner
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr mintB) (AccountView.keyPtr tokProgB)) Err.illegalOwner
  SolanaM.require ((← AccountView.dataLen mintA) >= 82) Err.invalidAccountData
  SolanaM.require ((← AccountView.dataLen mintB) >= 82) Err.invalidAccountData

  let bump   ← loadU8  ixPtr 1
  let feeBps ← loadU16 ixPtr 2
  SolanaM.require (feeBps <= 1000) Err.invalidArgument
  let decA ← AccountView.readDataU8 mintA mintDecOff
  let decB ← AccountView.readDataU8 mintB mintDecOff

  -- Mint de LP: SPL Token clássico, supply 0, autoridade = pdaAuth, sem freeze authority
  requireOwnedByClassicToken lpMint
  SolanaM.require ((← AccountView.dataLen lpMint) == 82) Err.invalidAccountData
  SolanaM.require ((← AccountView.readDataU32 lpMint mintAuthOptOff) == 1) Err.invalidAccountData
  SolanaM.require (← pubkeyEq (AccountView.dataPtr lpMint + mintAuthOff) (AccountView.keyPtr pdaAuth)) Err.invalidAccountData
  SolanaM.require ((← AccountView.readDataU64 lpMint mintSupplyOff) == 0) Err.invalidAccountData
  SolanaM.require ((← AccountView.readDataU8 lpMint mintFreezeOff) == 0) Err.invalidAccountData

  -- Prova on-chain de posse: transferência ASSINADA de 0 de cada vault para ele mesmo.
  -- O runtime só concede a assinatura se pdaAuth == PDA(["pool", pool, bump]); o programa
  -- de token só aceita se vault.owner == pdaAuth, vault.mint == mint e os decimais batem.
  poolSignedOut tokProgA vaultA mintA vaultA pdaAuth pool 0 decA bump
  poolSignedOut tokProgB vaultB mintB vaultB pdaAuth pool 0 decB bump

  zeroWords (AccountView.dataPtr pool) 0 (poolDataSize >>> 3)
  AccountView.writeDataU8  pool offInit 1
  AccountView.writeDataU8  pool offBump bump
  AccountView.writeDataU8  pool offDecA decA
  AccountView.writeDataU8  pool offDecB decB
  storeU16 (AccountView.dataPtr pool) offFeeBps feeBps
  pubkeyCopy (AccountView.dataPtr pool + offVaultA) (AccountView.keyPtr vaultA)
  pubkeyCopy (AccountView.dataPtr pool + offVaultB) (AccountView.keyPtr vaultB)
  pubkeyCopy (AccountView.dataPtr pool + offLpMint) (AccountView.keyPtr lpMint)
  pubkeyCopy (AccountView.dataPtr pool + offPda)    (AccountView.keyPtr pdaAuth)

@[noinline] private def handleAddLiquidity (a0 : AccountView) (progId ixPtr : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  SolanaM.require (ixLen >= 25) Err.invalidInstructionData
  let user      := a0
  let pool      ← AccountView.nextCursor user
  let pdaAuth   ← AccountView.nextCursor pool
  let mintA     ← AccountView.nextCursor pdaAuth
  let mintB     ← AccountView.nextCursor mintA
  let vaultA    ← AccountView.nextCursor mintB
  let vaultB    ← AccountView.nextCursor vaultA
  let userA     ← AccountView.nextCursor vaultB
  let userB     ← AccountView.nextCursor userA
  let lpMint    ← AccountView.nextCursor userB
  let userLp    ← AccountView.nextCursor lpMint
  let tokProgA  ← AccountView.nextCursor userLp
  let tokProgBRaw  ← AccountView.nextCursor tokProgA
  let tokProgLpRaw ← AccountView.nextCursor tokProgBRaw
  requireNonDup4 user pool pdaAuth mintA
  requireNonDup4 mintB vaultA vaultB userA
  requireNonDup4 userB lpMint userLp tokProgA
  let tokProgB  ← resolveDup tokProgBRaw tokProgA 11 tokProgA 11
  let tokProgLp ← resolveDup tokProgLpRaw tokProgA 11 tokProgB 12

  SolanaM.require (← AccountView.isSigner user) Err.missingRequiredSignature
  checkPool pool progId
  checkTokenOr2022Prog tokProgA
  checkTokenOr2022Prog tokProgB
  checkTokenProg tokProgLp
  requireStored pool vaultA offVaultA
  requireStored pool vaultB offVaultB
  requireStored pool lpMint offLpMint
  requireStored pool pdaAuth offPda

  let maxA  ← loadU64 ixPtr 1
  let maxB  ← loadU64 ixPtr 9
  let minLp ← loadU64 ixPtr 17
  SolanaM.require (maxA > 0 && maxB > 0) Err.invalidArgument

  let resA  ← AccountView.readDataU64 pool offResA
  let resB  ← AccountView.readDataU64 pool offResB
  let lpSup ← AccountView.readDataU64 pool offLpSupply
  let decA  ← AccountView.readDataU8 pool offDecA
  let decB  ← AccountView.readDataU8 pool offDecB
  let bump  ← AccountView.readDataU8 pool offBump

  if lpSup == 0 then
    -- Primeiro depósito define o preço. LP = maxA; MIN_LIQ fica travado para sempre.
    let lp := maxA
    SolanaM.require (lp > MIN_LIQ) Err.invalidArgument
    let toUser := lp - MIN_LIQ
    SolanaM.require (toUser >= minLp) Err.invalidArgument
    transferInExact tokProgA userA mintA vaultA user maxA decA
    transferInExact tokProgB userB mintB vaultB user maxB decB
    tokenMintToSigned tokProgLp lpMint userLp pdaAuth toUser tagPool (AccountView.keyPtr pool) bump
    AccountView.writeDataU64 pool offResA maxA
    AccountView.writeDataU64 pool offResB maxB
    AccountView.writeDataU64 pool offLpSupply lp
  else
    -- Cotas proporcionais: lp = min(⌊maxA·S/resA⌋, ⌊maxB·S/resB⌋)
    let lpA ← mulDiv64 maxA lpSup resA
    let lpB ← mulDiv64 maxB lpSup resB
    let lp := if lpA <= lpB then lpA else lpB
    SolanaM.require (lp >= minLp && lp > 0) Err.invalidArgument
    -- Cobra ⌈lp·res/S⌉ de cada lado (a favor da pool); nunca passa de maxA/maxB
    let amtA ← mulDiv64Ceil lp resA lpSup
    let amtB ← mulDiv64Ceil lp resB lpSup
    SolanaM.require (amtA <= maxA && amtB <= maxB) Err.invalidArgument
    transferInExact tokProgA userA mintA vaultA user amtA decA
    transferInExact tokProgB userB mintB vaultB user amtB decB
    tokenMintToSigned tokProgLp lpMint userLp pdaAuth lp tagPool (AccountView.keyPtr pool) bump
    AccountView.writeDataU64 pool offResA (← checkedAdd64 resA amtA)
    AccountView.writeDataU64 pool offResB (← checkedAdd64 resB amtB)
    AccountView.writeDataU64 pool offLpSupply (← checkedAdd64 lpSup lp)

@[noinline] private def handleSwap (a0 : AccountView) (progId ixPtr : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  SolanaM.require (ixLen >= 18) Err.invalidInstructionData
  let user       := a0
  let pool       ← AccountView.nextCursor user
  let pdaAuth    ← AccountView.nextCursor pool
  let mintIn     ← AccountView.nextCursor pdaAuth
  let mintOut    ← AccountView.nextCursor mintIn
  let vaultIn    ← AccountView.nextCursor mintOut
  let vaultOut   ← AccountView.nextCursor vaultIn
  let userIn     ← AccountView.nextCursor vaultOut
  let userOut    ← AccountView.nextCursor userIn
  let tokProgIn  ← AccountView.nextCursor userOut
  let tokProgOutRaw ← AccountView.nextCursor tokProgIn
  requireNonDup4 user pool pdaAuth mintIn
  requireNonDup4 mintOut vaultIn vaultOut userIn
  requireNonDup userOut
  requireNonDup tokProgIn
  let tokProgOut ← resolveDup tokProgOutRaw tokProgIn 9 tokProgIn 9

  SolanaM.require (← AccountView.isSigner user) Err.missingRequiredSignature
  checkPool pool progId
  checkTokenOr2022Prog tokProgIn
  checkTokenOr2022Prog tokProgOut
  requireStored pool pdaAuth offPda

  let dir    ← loadU8  ixPtr 1
  let amtIn  ← loadU64 ixPtr 2
  let minOut ← loadU64 ixPtr 10
  SolanaM.require (amtIn > 0) Err.invalidArgument
  SolanaM.require (dir <= 1) Err.invalidArgument

  let feeBps ← loadU16 (AccountView.dataPtr pool) offFeeBps
  let bump   ← AccountView.readDataU8 pool offBump
  let decA   ← AccountView.readDataU8 pool offDecA
  let decB   ← AccountView.readDataU8 pool offDecB
  let offIn  : UInt64 := if dir == 0 then offVaultA else offVaultB
  let offOut : UInt64 := if dir == 0 then offVaultB else offVaultA
  let offRIn : UInt64 := if dir == 0 then offResA else offResB
  let offROut: UInt64 := if dir == 0 then offResB else offResA
  let decIn  : UInt8  := if dir == 0 then decA else decB
  let decOut : UInt8  := if dir == 0 then decB else decA
  requireStored pool vaultIn offIn
  requireStored pool vaultOut offOut

  let resIn  ← AccountView.readDataU64 pool offRIn
  let resOut ← AccountView.readDataU64 pool offROut
  SolanaM.require (resIn > 0 && resOut > 0) Err.insufficientFunds

  -- Credita o que REALMENTE chegou (robusto a tokens com taxa de transferência)
  let got ← transferIn tokProgIn userIn mintIn vaultIn user amtIn decIn
  SolanaM.require (got > 0) Err.invalidArgument
  let afterFee ← mulDiv64 got (10000 - feeBps.toUInt64) 10000
  let denom    ← checkedAdd64 resIn afterFee
  let amtOut   ← mulDiv64 afterFee resOut denom
  SolanaM.require (amtOut >= minOut && amtOut > 0 && amtOut < resOut) Err.invalidArgument
  poolSignedOut tokProgOut vaultOut mintOut userOut pdaAuth pool amtOut decOut bump
  AccountView.writeDataU64 pool offRIn (← checkedAdd64 resIn got)
  AccountView.writeDataU64 pool offROut (resOut - amtOut)

@[noinline] private def handleRemoveLiquidity (a0 : AccountView) (progId ixPtr : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  SolanaM.require (ixLen >= 25) Err.invalidInstructionData
  let user      := a0
  let pool      ← AccountView.nextCursor user
  let pdaAuth   ← AccountView.nextCursor pool
  let mintA     ← AccountView.nextCursor pdaAuth
  let mintB     ← AccountView.nextCursor mintA
  let vaultA    ← AccountView.nextCursor mintB
  let vaultB    ← AccountView.nextCursor vaultA
  let userA     ← AccountView.nextCursor vaultB
  let userB     ← AccountView.nextCursor userA
  let lpMint    ← AccountView.nextCursor userB
  let userLp    ← AccountView.nextCursor lpMint
  let tokProgA  ← AccountView.nextCursor userLp
  let tokProgBRaw  ← AccountView.nextCursor tokProgA
  let tokProgLpRaw ← AccountView.nextCursor tokProgBRaw
  requireNonDup4 user pool pdaAuth mintA
  requireNonDup4 mintB vaultA vaultB userA
  requireNonDup4 userB lpMint userLp tokProgA
  let tokProgB  ← resolveDup tokProgBRaw tokProgA 11 tokProgA 11
  let tokProgLp ← resolveDup tokProgLpRaw tokProgA 11 tokProgB 12

  SolanaM.require (← AccountView.isSigner user) Err.missingRequiredSignature
  checkPool pool progId
  checkTokenOr2022Prog tokProgA
  checkTokenOr2022Prog tokProgB
  checkTokenProg tokProgLp
  requireStored pool vaultA offVaultA
  requireStored pool vaultB offVaultB
  requireStored pool lpMint offLpMint
  requireStored pool pdaAuth offPda

  let lpBurn ← loadU64 ixPtr 1
  let minA   ← loadU64 ixPtr 9
  let minB   ← loadU64 ixPtr 17
  let lpSup  ← AccountView.readDataU64 pool offLpSupply
  -- Estritamente menor: o MIN_LIQ travado nunca sai
  SolanaM.require (lpBurn > 0 && lpBurn < lpSup) Err.invalidArgument

  let resA ← AccountView.readDataU64 pool offResA
  let resB ← AccountView.readDataU64 pool offResB
  let outA ← mulDiv64 lpBurn resA lpSup
  let outB ← mulDiv64 lpBurn resB lpSup
  SolanaM.require (outA >= minA && outB >= minB) Err.invalidArgument

  let bump ← AccountView.readDataU8 pool offBump
  let decA ← AccountView.readDataU8 pool offDecA
  let decB ← AccountView.readDataU8 pool offDecB

  -- Queima as cotas da conta do usuário. O programa de token exige a assinatura do dono,
  -- então só quem TEM LP consegue sacar.
  tokenBurn tokProgLp userLp lpMint user lpBurn
  poolSignedOut tokProgA vaultA mintA userA pdaAuth pool outA decA bump
  poolSignedOut tokProgB vaultB mintB userB pdaAuth pool outB decB bump

  AccountView.writeDataU64 pool offResA (resA - outA)
  AccountView.writeDataU64 pool offResB (resB - outB)
  AccountView.writeDataU64 pool offLpSupply (lpSup - lpBurn)

def entrypoint (input : Ptr) : SolanaM Unit := do
  let (n, a0, ix, progId) ← Input.parseIxOnly input
  SolanaM.require (ix.len >= 1) Err.invalidInstructionData
  let op ← loadU8 ix.ptr 0
  if op == 0 then
    SolanaM.require (n >= 10) Err.notEnoughAccountKeys
    handleInitPool a0 progId ix.ptr ix.len
  else if op == 1 then
    SolanaM.require (n >= 14) Err.notEnoughAccountKeys
    handleAddLiquidity a0 progId ix.ptr ix.len
  else if op == 2 then
    SolanaM.require (n >= 11) Err.notEnoughAccountKeys
    handleSwap a0 progId ix.ptr ix.len
  else if op == 3 then
    SolanaM.require (n >= 14) Err.notEnoughAccountKeys
    handleRemoveLiquidity a0 progId ix.ptr ix.len
  else
    SolanaM.fail Err.invalidInstructionData

/-! ### Teoremas (checados pelo kernel do Lean) -/

/-- **k nunca diminui**: depois de qualquer swap com taxa ≤ 100%, `x'·y' ≥ x·y`. -/
theorem swap_preserves_k (x y dx feeBps : Nat) (hfee : feeBps ≤ 10000) :
    (x + dx) * (y - calcSwapOut x y dx feeBps) ≥ x * y := by
  unfold calcSwapOut
  generalize hd : (dx * (10000 - feeBps)) / 10000 = d
  have hdx : d ≤ dx := by
    rw [← hd]
    have h1 : dx * (10000 - feeBps) ≤ dx * 10000 := Nat.mul_le_mul_left dx (by omega)
    exact Nat.div_le_of_le_mul (by omega)
  by_cases hz : x + d = 0
  · have hx0 : x = 0 := by omega
    simp [hx0]
  · have hpos : 0 < x + d := Nat.pos_of_ne_zero hz
    have hmul : (d * y) / (x + d) * (x + d) ≤ d * y := Nat.div_mul_le_self (d * y) (x + d)
    generalize (d * y) / (x + d) = o at hmul
    have e2 : (x + d) * y = x * y + d * y := Nat.add_mul x d y
    have hoy : o ≤ y := by
      have : o * (x + d) ≤ y * (x + d) := by
        have h' : d * y ≤ (x + d) * y := Nat.mul_le_mul_right y (by omega)
        rw [Nat.mul_comm y (x + d)]; omega
      exact Nat.le_of_mul_le_mul_right this hpos
    have e1 : (x + d) * (y - o) + (x + d) * o = (x + d) * y := by
      rw [← Nat.mul_add, Nat.sub_add_cancel hoy]
    have e3 : (x + d) * o = o * (x + d) := Nat.mul_comm _ _
    have h2 : (x + d) * (y - o) ≤ (x + dx) * (y - o) := Nat.mul_le_mul_right (y - o) (by omega)
    omega

/-- **Swap nunca zera a reserva**: com reservas positivas, a saída é sempre menor que `y`. -/
theorem swap_never_drains (x y dx feeBps : Nat) (hx : x > 0) (hy : y > 0) :
    calcSwapOut x y dx feeBps < y := by
  unfold calcSwapOut
  generalize (dx * (10000 - feeBps)) / 10000 = d
  have hpos : 0 < x + d := by omega
  apply (Nat.div_lt_iff_lt_mul hpos).mpr
  have : 0 < x * y := Nat.mul_pos hx hy
  rw [Nat.mul_add]
  have : d * y = y * d := Nat.mul_comm d y
  have : x * y = y * x := Nat.mul_comm x y
  omega

/-- **Depósito não dilui ninguém**: depois de emitir `lp` cotas cobrando `⌈lp·res/S⌉`,
    o valor de cada cota (res/S) nunca cai: `res/S ≤ (res+cost)/(S+lp)`. -/
theorem deposit_no_dilution (lp res S : Nat) (hS : S > 0) :
    res * (S + lp) ≤ (res + depositCost lp res S) * S := by
  unfold depositCost
  have hc : lp * res ≤ (lp * res + S - 1) / S * S := by
    have := Nat.lt_div_mul_add (a := lp * res + S - 1) hS
    have h2 := Nat.div_add_mod (lp * res + S - 1) S
    have h3 := Nat.mod_lt (lp * res + S - 1) hS
    have h4 : (lp * res + S - 1) = S * ((lp * res + S - 1) / S) + (lp * res + S - 1) % S := h2.symm
    rw [Nat.mul_comm] at h4
    omega
  rw [Nat.mul_add, Nat.add_mul]
  have : res * lp = lp * res := Nat.mul_comm res lp
  omega

/-- **Depósito respeita o máximo**: se `lp ≤ ⌊max·S/res⌋`, o custo `⌈lp·res/S⌉ ≤ max`. -/
theorem deposit_within_max (lp res S maxAmt : Nat) (hS : S > 0) (hres : res > 0)
    (hlp : lp ≤ (maxAmt * S) / res) :
    depositCost lp res S ≤ maxAmt := by
  unfold depositCost
  have h1 : lp * res ≤ maxAmt * S := by
    have := Nat.mul_le_mul_right res hlp
    exact Nat.le_trans this (Nat.div_mul_le_self _ _)
  have h2 : (lp * res + S - 1) / S < maxAmt + 1 := by
    apply (Nat.div_lt_iff_lt_mul hS).mpr
    rw [Nat.add_mul, Nat.one_mul]; omega
  omega

/-- **Saque não dilui quem fica**: queimar `burn ≤ S` cotas pagando `⌊burn·res/S⌋`
    nunca reduz o valor das cotas restantes: `res·(S-burn) ≤ (res-out)·S`. -/
theorem withdraw_no_dilution (burn res S : Nat) (hS : S > 0) (hb : burn ≤ S) :
    res * (S - burn) ≤ (res - withdrawOut burn res S) * S := by
  unfold withdrawOut
  have hm : (burn * res) / S * S ≤ burn * res := Nat.div_mul_le_self _ _
  have hle : (burn * res) / S ≤ res := by
    apply Nat.div_le_of_le_mul
    exact Nat.mul_le_mul_right res hb
  generalize (burn * res) / S = o at hm hle
  rw [Nat.mul_sub_left_distrib, Nat.sub_mul]
  have : res * burn = burn * res := Nat.mul_comm res burn
  have : res * S = res * S := rfl
  have h5 : o * S ≤ res * S := Nat.mul_le_mul_right S hle
  omega

/-- **Saque nunca zera a reserva** enquanto sobrar ao menos 1 cota (o MIN_LIQ travado). -/
theorem withdraw_keeps_reserve (burn res S : Nat) (hres : res > 0) (hb : burn < S) :
    withdrawOut burn res S < res := by
  unfold withdrawOut
  have hS : 0 < S := by omega
  apply (Nat.div_lt_iff_lt_mul hS).mpr
  have : burn * res < S * res := Nat.mul_lt_mul_of_pos_right hb hres
  rw [Nat.mul_comm res S]; exact this

end NoraDefi.Pool
