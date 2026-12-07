/-
  NoraDefi.Guardiao — a chave-mestra pós-quântica da Defeira.

  Na Solana, quem pode trocar o código de um contrato é a "autoridade de atualização" dele, uma
  chave comum (Ed25519). Quem quebrar essa chave (hoje roubando o arquivo, amanhã com um computador
  quântico) troca o contrato por outro e leva tudo. O Guardião resolve isso: a autoridade de
  atualização dos contratos passa a ser o PDA ["gard", estado], e esse PDA só assina uma ordem se ela
  vier com uma assinatura Winternitz sobre SHA-256 (a mesma verificação do Kofre, com as mesmas provas).

  Cada chave assina uma ordem só. A ordem já traz a raiz da próxima chave ("nextRoot"), que o
  Guardião grava no estado; o número da ordem ("seq") entra na mensagem, então nada se repete.

  Estado (96 bytes, dono = este programa):
    [0] 'G' quando iniciado · [8..40] raiz atual · [40..48] seq u64 · [48..80] hash da última ordem

  Instruções (dados):
    0 Iniciar        [0, raiz 32]                                         contas: [estado (W, assina)]
    1 Atualizar      [1, bump, sal u64, nextRoot 32, assinatura 26×24]    contas: [estado(W), pdaAuth, programData(W),
                                                                                  programa(W), buffer(W), spill(W), rent, clock, instalador]
    2 Trocar dono    [2, bump, sal, nextRoot, assinatura]                 contas: [estado(W), pdaAuth, programData(W),
                                                                                  novoDono, instalador]  (sem novoDono = travar para sempre)
    3 Girar a chave  [3, bump, sal, nextRoot, assinatura]                 contas: [estado(W)]

  Mensagem assinada = SHA256(programa ‖ estado ‖ seq ‖ op ‖ contas da ordem ‖ hash do código novo ‖ nextRoot ‖ sal).
  Na atualização, o hash é do código que está no buffer, calculado aqui: nem trocando o buffer
  alguém instala outro código com a mesma assinatura.
-/
import LeanSVM
import NoraDefi.Kofre

open LeanSVM
open LeanSVM.Math
open LeanSVM.CPI

namespace NoraDefi.Guardiao

private abbrev tagGuard : UInt32 := 0x64726167 -- "gard" little-endian

abbrev stateSize : UInt64 := 96
abbrev sMagic : UInt64 := 0
abbrev sRoot : UInt64 := 8
abbrev sSeq : UInt64 := 40
abbrev sLast : UInt64 := 48
abbrev magicG : UInt8 := 0x47

abbrev ixSize : UInt64 := 666   -- op, bump, sal, nextRoot, assinatura
abbrev oBump : UInt64 := 1
abbrev oSalt : UInt64 := 2
abbrev oNext : UInt64 := 10
abbrev oSig : UInt64 := 42
abbrev bufferHeader : UInt64 := 37 -- UpgradeableLoaderState::Buffer: tag u32 + Option<Pubkey>

/-! Erros (log: "custom program error: 0x…") -/
abbrev errDup     : UInt64 := Err.custom 1
abbrev errWork    : UInt64 := Err.custom 2
abbrev errRoot    : UInt64 := Err.custom 3
abbrev errHash    : UInt64 := Err.custom 4
abbrev errState   : UInt64 := Err.custom 10  -- estado errado, não iniciado ou já iniciado
abbrev errLoader  : UInt64 := Err.custom 11  -- conta que não é o instalador de programas da Solana
abbrev errBuffer  : UInt64 := Err.custom 12  -- buffer de código inválido

/-- BPFLoaderUpgradeab1e11111111111111111111111 em 4 palavras u64 little-endian. -/
abbrev LOADER_W0 : UInt64 := 0xb0a1884e91f6a802
abbrev LOADER_W1 : UInt64 := 0x2bae63f73e1510e2
abbrev LOADER_W2 : UInt64 := 0xd224c1163db9c200
abbrev LOADER_W3 : UInt64 := 0x00008004107a53c0

/-! ### Modelo: a sequência de ordens -/

/-- O estado do Guardião no modelo: a raiz da chave atual e o número da ordem. -/
structure GState where
  root : Nat
  seq : Nat

/-- Uma ordem aceita: a raiz vira a `nextRoot` assinada e o número da ordem sobe 1. -/
def step (s : GState) (nextRoot : Nat) : GState := ⟨nextRoot, s.seq + 1⟩

/-- Depois de qualquer sequência de ordens, o número da ordem subiu exatamente uma vez por ordem.
    Como esse número faz parte da mensagem assinada, uma mensagem aceita nunca vale de novo. -/
theorem seq_after_orders (s : GState) (nexts : List Nat) :
    (nexts.foldl step s).seq = s.seq + nexts.length := by
  induction nexts generalizing s with
  | nil => simp
  | cons r rs ih =>
    rw [List.foldl_cons, ih]
    simp [step]
    omega

/-- Depois de uma ordem, a chave em vigor é a que veio assinada nela (`nextRoot`). -/
theorem root_after_order (s : GState) (r : Nat) : (step s r).root = r := rfl

/-! ### Runtime -/

@[noinline] def requireNonDup (acc : AccountView) : SolanaM Unit := do
  let d ← rawLoadU8 acc
  SolanaM.require (d == ABI.nonDupMarker) errDup

@[noinline] def requireNonDup4 (a b c d : AccountView) : SolanaM Unit := do
  requireNonDup a
  requireNonDup b
  requireNonDup c
  requireNonDup d

@[noinline] def isLoaderV3 (k : Ptr) : SolanaM Bool := do
  let w0 ← loadU64 k 0
  let w1 ← loadU64 k 8
  let w2 ← loadU64 k 16
  let w3 ← loadU64 k 24
  return w0 == LOADER_W0 && w1 == LOADER_W1 && w2 == LOADER_W2 && w3 == LOADER_W3

/-- O estado é deste programa, tem o tamanho certo e já foi iniciado. -/
@[noinline] def checkState (state : AccountView) (progId : Ptr) : SolanaM Unit := do
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr state) progId) errState
  SolanaM.require ((← AccountView.dataLen state) >= stateSize) errState
  SolanaM.require ((← AccountView.readDataU8 state sMagic) == magicG) errState

/-- Confere a assinatura Winternitz da mensagem `digits` (32 bytes; os bytes 24 e 25 viram o checksum)
    contra a raiz em `rootPtr`. É a mesma verificação do Kofre (`cs_lt`, `wots_no_domination`, `work_cap`). -/
@[noinline] def verifyWots (digits sig rootPtr : Ptr) : SolanaM Unit := do
  let c ← NoraDefi.Kofre.checksumLoop digits 0 NoraDefi.Kofre.msgDigits 0
  let cHi := c >>> 8
  let cLo := c &&& 0xff
  storeU8 digits 24 cHi.toUInt8
  storeU8 digits 25 cLo.toUInt8
  SolanaM.require (c + (255 - cHi) + (255 - cLo) <= NoraDefi.Kofre.maxIters) errWork
  let bufA ← stackAlloc 40
  let bufB ← stackAlloc 40
  let dA ← stackAlloc 16
  let dB ← stackAlloc 16
  storeU64 dA 0 bufA
  storeU64 dA 8 26
  storeU64 dB 0 bufB
  storeU64 dB 8 26
  let pk ← stackAlloc 624
  NoraDefi.Kofre.chainsLoop dA dB bufA bufB digits pk sig 0 NoraDefi.Kofre.chains
  let pdesc ← stackAlloc 16
  storeU64 pdesc 0 pk
  storeU64 pdesc 8 624
  let rootCalc ← stackAlloc 32
  let rc ← sha256 pdesc 1 rootCalc
  SolanaM.require (rc == 0) errHash
  SolanaM.require (← pubkeyEq rootCalc rootPtr) errRoot

/-- Assinatura do PDA ["gard", estado, bump] para a chamada ao instalador. -/
@[inline] private def writeSigner (sbuf keySeedPtr : Ptr) (bump : UInt8) : SolanaM Ptr := do
  let seedsArr   := sbuf + 8
  let signersArr := sbuf + 56
  storeU32 sbuf 0 tagGuard
  storeU8  sbuf 4 bump
  storeU64 seedsArr 0  sbuf
  storeU64 seedsArr 8  4
  storeU64 seedsArr 16 keySeedPtr
  storeU64 seedsArr 24 32
  storeU64 seedsArr 32 (sbuf + 4)
  storeU64 seedsArr 40 1
  storeU64 signersArr 0 seedsArr
  storeU64 signersArr 8 3
  return signersArr

/-- Instalador, `Upgrade` (3): [programData W, programa W, buffer W, spill W, rent, clock, autoridade S]. -/
@[noinline] def cpiUpgrade (loader pdata program buffer spill rent clock auth : AccountView)
    (stateKey : Ptr) (bump : UInt8) : SolanaM Unit := do
  -- 40 ix + 112 metas + 392 infos + 8 dados + 72 sementes = 624
  let buf ← stackAlloc 624
  let metas := buf + 40
  let infos := buf + 152
  let data  := buf + 544
  let sbuf  := buf + 552
  storeU32 data 0 3
  writeMeta metas         pdata   1 0
  writeMeta (metas + 16)  program 1 0
  writeMeta (metas + 32)  buffer  1 0
  writeMeta (metas + 48)  spill   1 0
  writeMeta (metas + 64)  rent    0 0
  writeMeta (metas + 80)  clock   0 0
  writeMeta (metas + 96)  auth    0 1
  writeAccountInfo infos         pdata
  writeAccountInfo (infos + 56)  program
  writeAccountInfo (infos + 112) buffer
  writeAccountInfo (infos + 168) spill
  writeAccountInfo (infos + 224) rent
  writeAccountInfo (infos + 280) clock
  writeAccountInfo (infos + 336) auth
  writeInstruction buf (AccountView.keyPtr loader) metas 7 data 4
  let signers ← writeSigner sbuf stateKey bump
  let rc ← sysInvokeSignedC buf infos 7 signers 1
  SolanaM.require (rc == 0) rc

/-- Instalador, `SetAuthority` (4): [programData W, autoridade atual S, (nova autoridade)].
    Sem a nova autoridade (`nAcc = 2`), o contrato fica travado para sempre. -/
@[noinline] def cpiSetAuthority (loader pdata auth newAuth : AccountView) (nAcc : UInt64)
    (stateKey : Ptr) (bump : UInt8) : SolanaM Unit := do
  -- 40 ix + 48 metas + 168 infos + 8 dados + 72 sementes = 336
  let buf ← stackAlloc 336
  let metas := buf + 40
  let infos := buf + 88
  let data  := buf + 256
  let sbuf  := buf + 264
  storeU32 data 0 4
  writeMeta metas        pdata   1 0
  writeMeta (metas + 16) auth    0 1
  writeMeta (metas + 32) newAuth 0 0
  writeAccountInfo infos        pdata
  writeAccountInfo (infos + 56) auth
  writeAccountInfo (infos + 112) newAuth
  writeInstruction buf (AccountView.keyPtr loader) metas nAcc data 4
  let signers ← writeSigner sbuf stateKey bump
  let rc ← sysInvokeSignedC buf infos nAcc signers 1
  SolanaM.require (rc == 0) rc

/-- Depois de uma ordem conferida: guarda o hash dela, a próxima raiz e soma 1 ao número da ordem. -/
@[noinline] def advance (state : AccountView) (ixPtr digest : Ptr) : SolanaM Unit := do
  let sd := AccountView.dataPtr state
  memcpy (sd + sLast) digest 32
  memcpy (sd + sRoot) (ixPtr + oNext) 32
  let seq ← AccountView.readDataU64 state sSeq
  let seq' ← checkedAdd64 seq 1
  AccountView.writeDataU64 state sSeq seq'

/-- Preenche os 4 primeiros pedaços da mensagem: programa, estado, seq e op. -/
@[inline] private def descHead (desc progId : Ptr) (state : AccountView) (ixPtr : Ptr) : SolanaM Unit := do
  storeU64 desc 0  progId
  storeU64 desc 8  32
  storeU64 desc 16 (AccountView.keyPtr state)
  storeU64 desc 24 32
  storeU64 desc 32 (AccountView.dataPtr state + sSeq)
  storeU64 desc 40 8
  storeU64 desc 48 ixPtr
  storeU64 desc 56 1

/-- Preenche os 2 últimos pedaços: nextRoot e sal. -/
@[inline] private def descTail (desc : Ptr) (off : UInt64) (ixPtr : Ptr) : SolanaM Unit := do
  storeU64 desc off (ixPtr + oNext)
  storeU64 desc (off + 8) 32
  storeU64 desc (off + 16) (ixPtr + oSalt)
  storeU64 desc (off + 24) 8

@[noinline] private def handleInit (a0 : AccountView) (progId ixPtr : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  SolanaM.require (ixLen == 33) Err.invalidInstructionData
  let state := a0
  requireNonDup state
  SolanaM.require (← AccountView.isSigner state) Err.missingRequiredSignature
  SolanaM.require (← pubkeyEq (AccountView.ownerPtr state) progId) errState
  SolanaM.require ((← AccountView.dataLen state) >= stateSize) errState
  SolanaM.require ((← AccountView.readDataU8 state sMagic) == 0) errState
  let sd := AccountView.dataPtr state
  storeU8 sd sMagic magicG
  memcpy (sd + sRoot) (ixPtr + 1) 32
  AccountView.writeDataU64 state sSeq 0

@[noinline] private def handleUpgrade (a0 : AccountView) (progId ixPtr : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  SolanaM.require (ixLen == ixSize) Err.invalidInstructionData
  let state   := a0
  let auth    ← AccountView.nextCursor state
  let pdata   ← AccountView.nextCursor auth
  let program ← AccountView.nextCursor pdata
  let buffer  ← AccountView.nextCursor program
  let spill   ← AccountView.nextCursor buffer
  let rent    ← AccountView.nextCursor spill
  let clock   ← AccountView.nextCursor rent
  let loader  ← AccountView.nextCursor clock
  requireNonDup4 state auth pdata program
  requireNonDup4 buffer spill rent clock
  requireNonDup loader
  checkState state progId
  SolanaM.require (← isLoaderV3 (AccountView.keyPtr loader)) errLoader
  SolanaM.require (← isLoaderV3 (AccountView.ownerPtr buffer)) errBuffer
  let blen ← AccountView.dataLen buffer
  SolanaM.require (blen > bufferHeader) errBuffer
  SolanaM.require ((← AccountView.readDataU8 buffer 0) == 1) errBuffer
  -- hash do código que vai ser instalado
  let hdesc ← stackAlloc 16
  storeU64 hdesc 0 (AccountView.dataPtr buffer + bufferHeader)
  storeU64 hdesc 8 (blen - bufferHeader)
  let codeHash ← stackAlloc 32
  let rc0 ← sha256 hdesc 1 codeHash
  SolanaM.require (rc0 == 0) errHash
  -- mensagem: programa ‖ estado ‖ seq ‖ op ‖ contrato ‖ buffer ‖ spill ‖ hash do código ‖ nextRoot ‖ sal
  let desc ← stackAlloc 160
  descHead desc progId state ixPtr
  storeU64 desc 64 (AccountView.keyPtr program)
  storeU64 desc 72 32
  storeU64 desc 80 (AccountView.keyPtr buffer)
  storeU64 desc 88 32
  storeU64 desc 96 (AccountView.keyPtr spill)
  storeU64 desc 104 32
  storeU64 desc 112 codeHash
  storeU64 desc 120 32
  descTail desc 128 ixPtr
  let digest ← stackAlloc 32
  let digits ← stackAlloc 32
  let rc ← sha256 desc 10 digest
  SolanaM.require (rc == 0) errHash
  memcpy digits digest 32
  verifyWots digits (ixPtr + oSig) (AccountView.dataPtr state + sRoot)
  let bump ← loadU8 ixPtr oBump
  cpiUpgrade loader pdata program buffer spill rent clock auth (AccountView.keyPtr state) bump
  advance state ixPtr digest

@[noinline] private def handleSetAuthority (n : UInt64) (a0 : AccountView) (progId ixPtr : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  SolanaM.require (ixLen == ixSize) Err.invalidInstructionData
  let state := a0
  let auth  ← AccountView.nextCursor state
  let pdata ← AccountView.nextCursor auth
  let a3    ← AccountView.nextCursor pdata
  requireNonDup4 state auth pdata a3
  checkState state progId
  let zero ← stackAlloc 32
  storeU64 zero 0 0
  storeU64 zero 8 0
  storeU64 zero 16 0
  storeU64 zero 24 0
  -- 5 contas: [.., novoDono, instalador]; 4 contas: [.., instalador] = travar para sempre
  let travar := n == 4
  let loader ← if travar then pure a3 else AccountView.nextCursor a3
  if !travar then requireNonDup loader
  SolanaM.require (← isLoaderV3 (AccountView.keyPtr loader)) errLoader
  let newKey := if travar then zero else AccountView.keyPtr a3
  -- mensagem: programa ‖ estado ‖ seq ‖ op ‖ programData ‖ novo dono (ou zeros) ‖ nextRoot ‖ sal
  let desc ← stackAlloc 128
  descHead desc progId state ixPtr
  storeU64 desc 64 (AccountView.keyPtr pdata)
  storeU64 desc 72 32
  storeU64 desc 80 newKey
  storeU64 desc 88 32
  descTail desc 96 ixPtr
  let digest ← stackAlloc 32
  let digits ← stackAlloc 32
  let rc ← sha256 desc 8 digest
  SolanaM.require (rc == 0) errHash
  memcpy digits digest 32
  verifyWots digits (ixPtr + oSig) (AccountView.dataPtr state + sRoot)
  let bump ← loadU8 ixPtr oBump
  cpiSetAuthority loader pdata auth a3 (if travar then 2 else 3) (AccountView.keyPtr state) bump
  advance state ixPtr digest

@[noinline] private def handleRotate (a0 : AccountView) (progId ixPtr : Ptr) (ixLen : UInt64) : SolanaM Unit := do
  SolanaM.require (ixLen == ixSize) Err.invalidInstructionData
  let state := a0
  requireNonDup state
  checkState state progId
  -- mensagem: programa ‖ estado ‖ seq ‖ op ‖ nextRoot ‖ sal
  let desc ← stackAlloc 96
  descHead desc progId state ixPtr
  descTail desc 64 ixPtr
  let digest ← stackAlloc 32
  let digits ← stackAlloc 32
  let rc ← sha256 desc 6 digest
  SolanaM.require (rc == 0) errHash
  memcpy digits digest 32
  verifyWots digits (ixPtr + oSig) (AccountView.dataPtr state + sRoot)
  advance state ixPtr digest

def entrypoint (input : Ptr) : SolanaM Unit := do
  let (n, a0, ix, progId) ← Input.parseIxOnly input
  SolanaM.require (ix.len >= 1) Err.invalidInstructionData
  let op ← loadU8 ix.ptr 0
  if op == 0 then
    SolanaM.require (n >= 1) Err.notEnoughAccountKeys
    handleInit a0 progId ix.ptr ix.len
  else if op == 1 then
    SolanaM.require (n >= 9) Err.notEnoughAccountKeys
    handleUpgrade a0 progId ix.ptr ix.len
  else if op == 2 then
    SolanaM.require (n >= 4) Err.notEnoughAccountKeys
    handleSetAuthority n a0 progId ix.ptr ix.len
  else if op == 3 then
    SolanaM.require (n >= 1) Err.notEnoughAccountKeys
    handleRotate a0 progId ix.ptr ix.len
  else
    SolanaM.fail Err.invalidInstructionData

end NoraDefi.Guardiao
