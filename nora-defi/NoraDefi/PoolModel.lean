/-
  NoraDefi.PoolModel — modelo de ESTADO da Pool e os invariantes 1 a 6 da lista
  "Feira Finance: invariantes para provar".

  Os teoremas em `Pool.lean` provam fórmulas soltas (um swap, um depósito). Aqui o objeto
  é o estado da pool depois de QUALQUER sequência de instruções, de qualquer pessoa:
  InitPool, AddLiquidity, SwapExactIn (nos dois sentidos), RemoveLiquidity e doações
  diretas para os vaults.

  O modelo segue `handleInitPool`, `handleAddLiquidity`, `handleSwapExactIn` e
  `handleRemoveLiquidity` de `Pool.lean`: as mesmas fórmulas (`calcSwapOut`,
  `depositCost`, `withdrawOut`, copiadas sem mudança), as mesmas condições `require` e as
  mesmas escritas na conta da pool. Uma instrução que falha não muda nada (`none`).

  O que NÃO está no modelo (fica para a etapa do bytecode, itens 17 a 19):
    * checagem de contas (assinatura, dono, PDA, duplicatas): o modelo supõe que a
      instrução recebeu as contas certas, que é o que essas checagens garantem;
    * limites de u64: o modelo usa `Nat`. No programa, `checkedAdd64` e `mulDiv64`
      fazem a instrução FALHAR em vez de dar volta, então o programa só aceita um
      subconjunto do que o modelo aceita, e os invariantes continuam valendo;
    * `mulDiv64` / `mulDiv64Ceil` são tratados como a divisão exata de `Nat`
      (piso / teto), como nos teoremas que já existem em `Pool.lean`.

  Arquivo independente (só o núcleo do Lean, sem LeanSVM). Para checar:
      lake env lean NoraDefi/PoolModel.lean
  O `PoolModelLink.lean` (opcional) confere que as fórmulas são as mesmas do `Pool.lean`.
-/

namespace NoraDefi.PoolModel

/-- LP travado para sempre no primeiro depósito (o mesmo `MIN_LIQ` do `Pool.lean`). -/
def MIN_LIQ : Nat := 1000

/-! ### Fórmulas (copiadas de `Pool.lean`) -/

def calcSwapOut (resIn resOut amountIn feeBps : Nat) : Nat :=
  let amtAfterFee := (amountIn * (10000 - feeBps)) / 10000
  (amtAfterFee * resOut) / (resIn + amtAfterFee)

def depositCost (lp res supply : Nat) : Nat := (lp * res + supply - 1) / supply

def withdrawOut (burn res supply : Nat) : Nat := (burn * res) / supply

/-! ### Estado e instruções -/

/-- O que importa da conta da pool e dos vaults. -/
structure St where
  /-- `initialized` -/
  init  : Bool
  /-- `feeBps`, gravado no InitPool -/
  fee   : Nat
  /-- `reserveA` / `reserveB` registrados na conta da pool -/
  resA  : Nat
  resB  : Nat
  /-- saldo REAL dos vaults (inclui doações) -/
  vA    : Nat
  vB    : Nat
  /-- `lpSupply` registrado (inclui o MIN_LIQ travado) -/
  S     : Nat
  /-- supply do mint de LP = soma dos saldos de LP de todo mundo -/
  lpOut : Nat

inductive Op where
  | initPool (fee : Nat)
  | add (maxA maxB minLp : Nat)
  /-- `got` = o que REALMENTE chegou no vault (o programa mede antes/depois da CPI) -/
  | swapAB (got minOut : Nat)
  | swapBA (got minOut : Nat)
  | remove (burn minA minB : Nat)
  /-- alguém manda tokens direto para os vaults, sem passar pelo programa -/
  | donate (a b : Nat)

/-- InitPool: só uma vez, taxa de no máximo 10%. -/
def stepInit (s : St) (f : Nat) : Option St :=
  if s.init = false ∧ f ≤ 1000 then some { s with init := true, fee := f } else none

/-- Primeiro depósito: LP = maxA, MIN_LIQ fica travado (é contado em `S`, nunca é emitido). -/
def stepAddFirst (s : St) (maxA maxB minLp : Nat) : Option St :=
  if MIN_LIQ < maxA ∧ minLp ≤ maxA - MIN_LIQ then
    some { s with resA := maxA, resB := maxB, vA := s.vA + maxA, vB := s.vB + maxB,
                  S := maxA, lpOut := s.lpOut + (maxA - MIN_LIQ) }
  else none

/-- Cotas proporcionais: `min(⌊maxA·S/resA⌋, ⌊maxB·S/resB⌋)`. -/
def lpFor (s : St) (maxA maxB : Nat) : Nat := min (maxA * s.S / s.resA) (maxB * s.S / s.resB)

/-- Depósitos seguintes: cobra `⌈lp·res/S⌉` de cada lado (transferência exata). -/
def stepAddMore (s : St) (maxA maxB minLp : Nat) : Option St :=
  if 0 < s.resA ∧ 0 < s.resB ∧ minLp ≤ lpFor s maxA maxB ∧ 0 < lpFor s maxA maxB ∧
     depositCost (lpFor s maxA maxB) s.resA s.S ≤ maxA ∧
     depositCost (lpFor s maxA maxB) s.resB s.S ≤ maxB then
    some { s with
      resA  := s.resA + depositCost (lpFor s maxA maxB) s.resA s.S,
      resB  := s.resB + depositCost (lpFor s maxA maxB) s.resB s.S,
      vA    := s.vA + depositCost (lpFor s maxA maxB) s.resA s.S,
      vB    := s.vB + depositCost (lpFor s maxA maxB) s.resB s.S,
      S     := s.S + lpFor s maxA maxB,
      lpOut := s.lpOut + lpFor s maxA maxB }
  else none

def stepAdd (s : St) (maxA maxB minLp : Nat) : Option St :=
  if s.init = true ∧ 0 < maxA ∧ 0 < maxB then
    if s.S = 0 then stepAddFirst s maxA maxB minLp else stepAddMore s maxA maxB minLp
  else none

/-- Swap A→B: credita o que chegou, exige `minOut ≤ out`, `0 < out < resOut`. -/
def stepSwapAB (s : St) (got minOut : Nat) : Option St :=
  if s.init = true ∧ 0 < got ∧ 0 < s.resA ∧ 0 < s.resB ∧
     minOut ≤ calcSwapOut s.resA s.resB got s.fee ∧
     0 < calcSwapOut s.resA s.resB got s.fee ∧
     calcSwapOut s.resA s.resB got s.fee < s.resB then
    some { s with resA := s.resA + got, vA := s.vA + got,
                  resB := s.resB - calcSwapOut s.resA s.resB got s.fee,
                  vB := s.vB - calcSwapOut s.resA s.resB got s.fee }
  else none

/-- Swap B→A, simétrico. -/
def stepSwapBA (s : St) (got minOut : Nat) : Option St :=
  if s.init = true ∧ 0 < got ∧ 0 < s.resA ∧ 0 < s.resB ∧
     minOut ≤ calcSwapOut s.resB s.resA got s.fee ∧
     0 < calcSwapOut s.resB s.resA got s.fee ∧
     calcSwapOut s.resB s.resA got s.fee < s.resA then
    some { s with resB := s.resB + got, vB := s.vB + got,
                  resA := s.resA - calcSwapOut s.resB s.resA got s.fee,
                  vA := s.vA - calcSwapOut s.resB s.resA got s.fee }
  else none

/-- RemoveLiquidity: `0 < burn < S`. `burn ≤ lpOut` porque o programa de token só queima
    o que o usuário tem, e a soma dos saldos é o supply do mint. -/
def stepRemove (s : St) (burn minA minB : Nat) : Option St :=
  if s.init = true ∧ 0 < burn ∧ burn < s.S ∧ burn ≤ s.lpOut ∧
     minA ≤ withdrawOut burn s.resA s.S ∧ minB ≤ withdrawOut burn s.resB s.S then
    some { s with
      resA  := s.resA - withdrawOut burn s.resA s.S,
      resB  := s.resB - withdrawOut burn s.resB s.S,
      vA    := s.vA - withdrawOut burn s.resA s.S,
      vB    := s.vB - withdrawOut burn s.resB s.S,
      S     := s.S - burn,
      lpOut := s.lpOut - burn }
  else none

def stepDonate (s : St) (a b : Nat) : Option St := some { s with vA := s.vA + a, vB := s.vB + b }

def step (s : St) : Op → Option St
  | .initPool f      => stepInit s f
  | .add a b m       => stepAdd s a b m
  | .swapAB g m      => stepSwapAB s g m
  | .swapBA g m      => stepSwapBA s g m
  | .remove l a b    => stepRemove s l a b
  | .donate a b      => stepDonate s a b

/-- Roda uma sequência de instruções. Instrução que falha não muda o estado. -/
def run : St → List Op → St
  | s, []         => s
  | s, op :: ops  => run ((step s op).getD s) ops

/-- Antes do InitPool: nada registrado; os vaults podem já ter tokens (doações). -/
def genesis (vA vB : Nat) : St :=
  { init := false, fee := 0, resA := 0, resB := 0, vA := vA, vB := vB, S := 0, lpOut := 0 }

/-! ### Lemas de fórmula (copiados de `Pool.lean`, mesmas provas) -/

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

theorem withdraw_keeps_reserve (burn res S : Nat) (hres : res > 0) (hb : burn < S) :
    withdrawOut burn res S < res := by
  unfold withdrawOut
  have hS : 0 < S := by omega
  apply (Nat.div_lt_iff_lt_mul hS).mpr
  have : burn * res < S * res := Nat.mul_lt_mul_of_pos_right hb hres
  rw [Nat.mul_comm res S]; exact this

/-! ### O invariante -/

/-- Vale em todo estado alcançável (teorema `reachable_inv`).
    * `backA`/`backB` (item 1): as reservas registradas nunca passam do saldo real.
    * `locked` (item 3): o supply de LP registrado = supply do mint + MIN_LIQ travado.
    * `fee` (item 4, com `fee_fixed`): taxa de no máximo 10%.
    * `live` (item 5, com `never_drained`): com LP emitido, as duas reservas são positivas. -/
structure Inv (s : St) : Prop where
  fee    : s.init = true → s.fee ≤ 1000
  backA  : s.resA ≤ s.vA
  backB  : s.resB ≤ s.vB
  empty  : s.S = 0 → s.resA = 0 ∧ s.resB = 0 ∧ s.lpOut = 0
  locked : 0 < s.S → MIN_LIQ ≤ s.S ∧ s.lpOut + MIN_LIQ = s.S
  live   : 0 < s.S → 0 < s.resA ∧ 0 < s.resB

variable {s s' : St} {f got minOut maxA maxB minLp burn minA minB a b : Nat}

theorem inv_genesis (vA vB : Nat) : Inv (genesis vA vB) := by
  refine ⟨?_, ?_, ?_, ?_, ?_, ?_⟩ <;> simp [genesis]

theorem inv_init (hs : Inv s) (h : stepInit s f = some s') : Inv s' := by
  unfold stepInit at h
  split at h
  · rename_i hc
    obtain ⟨_, hf⟩ := hc
    obtain rfl := Option.some.inj h
    exact ⟨fun _ => hf, hs.backA, hs.backB, hs.empty, hs.locked, hs.live⟩
  · cases h

theorem inv_addFirst (hs : Inv s) (hi : s.init = true) (h0 : s.S = 0) (hb : 0 < maxB)
    (h : stepAddFirst s maxA maxB minLp = some s') : Inv s' := by
  unfold stepAddFirst at h
  split at h
  · rename_i hc
    obtain ⟨hm, _⟩ := hc
    obtain rfl := Option.some.inj h
    obtain ⟨_, _, hl0⟩ := hs.empty h0
    refine ⟨?_, ?_, ?_, ?_, ?_, ?_⟩
    · intro _; exact hs.fee hi
    · dsimp only; omega
    · dsimp only; omega
    · dsimp only; intro h1; omega
    · dsimp only; intro _; omega
    · dsimp only; intro _; omega
  · cases h

theorem inv_addMore (hs : Inv s) (hi : s.init = true) (h0 : ¬ s.S = 0)
    (h : stepAddMore s maxA maxB minLp = some s') : Inv s' := by
  unfold stepAddMore at h
  split at h
  · rename_i hc
    obtain ⟨hra, hrb, _, hlp, _, _⟩ := hc
    obtain rfl := Option.some.inj h
    have hS : 0 < s.S := Nat.pos_of_ne_zero h0
    obtain ⟨hm, hlo⟩ := hs.locked hS
    have hA := hs.backA
    have hB := hs.backB
    refine ⟨?_, ?_, ?_, ?_, ?_, ?_⟩
    · intro _; exact hs.fee hi
    · dsimp only; omega
    · dsimp only; omega
    · dsimp only; intro h1; omega
    · dsimp only; intro _; omega
    · dsimp only; intro _; omega
  · cases h

theorem inv_add (hs : Inv s) (h : stepAdd s maxA maxB minLp = some s') : Inv s' := by
  unfold stepAdd at h
  split at h
  · rename_i hc
    obtain ⟨hi, _, hb⟩ := hc
    split at h
    · rename_i h0
      exact inv_addFirst hs hi h0 hb h
    · rename_i h0
      exact inv_addMore hs hi h0 h
  · cases h

theorem inv_swapAB (hs : Inv s) (h : stepSwapAB s got minOut = some s') : Inv s' := by
  unfold stepSwapAB at h
  split at h
  · rename_i hc
    obtain ⟨hi, _, hra, _, _, _, hlt⟩ := hc
    obtain rfl := Option.some.inj h
    have hA := hs.backA
    have hB := hs.backB
    have hS : 0 < s.S := by
      apply Nat.pos_of_ne_zero; intro h0; have := (hs.empty h0).1; omega
    refine ⟨?_, ?_, ?_, ?_, ?_, ?_⟩
    · intro _; exact hs.fee hi
    · dsimp only; omega
    · dsimp only; omega
    · dsimp only; intro h0; omega
    · exact hs.locked
    · dsimp only; intro _; omega
  · cases h

theorem inv_swapBA (hs : Inv s) (h : stepSwapBA s got minOut = some s') : Inv s' := by
  unfold stepSwapBA at h
  split at h
  · rename_i hc
    obtain ⟨hi, _, hra, _, _, _, hlt⟩ := hc
    obtain rfl := Option.some.inj h
    have hA := hs.backA
    have hB := hs.backB
    have hS : 0 < s.S := by
      apply Nat.pos_of_ne_zero; intro h0; have := (hs.empty h0).1; omega
    refine ⟨?_, ?_, ?_, ?_, ?_, ?_⟩
    · intro _; exact hs.fee hi
    · dsimp only; omega
    · dsimp only; omega
    · dsimp only; intro h0; omega
    · exact hs.locked
    · dsimp only; intro _; omega
  · cases h

theorem inv_remove (hs : Inv s) (h : stepRemove s burn minA minB = some s') : Inv s' := by
  unfold stepRemove at h
  split at h
  · rename_i hc
    obtain ⟨hi, _, hbS, hbl, _, _⟩ := hc
    obtain rfl := Option.some.inj h
    have hS : 0 < s.S := by omega
    obtain ⟨hm, hlo⟩ := hs.locked hS
    obtain ⟨hra, hrb⟩ := hs.live hS
    have hA := hs.backA
    have hB := hs.backB
    have hoA := withdraw_keeps_reserve burn s.resA s.S hra hbS
    have hoB := withdraw_keeps_reserve burn s.resB s.S hrb hbS
    refine ⟨?_, ?_, ?_, ?_, ?_, ?_⟩
    · intro _; exact hs.fee hi
    · dsimp only; omega
    · dsimp only; omega
    · dsimp only; intro h1; omega
    · dsimp only; intro _; omega
    · dsimp only; intro _; omega
  · cases h

theorem inv_donate (hs : Inv s) (h : stepDonate s a b = some s') : Inv s' := by
  unfold stepDonate at h
  obtain rfl := Option.some.inj h
  have hA := hs.backA
  have hB := hs.backB
  refine ⟨hs.fee, ?_, ?_, hs.empty, hs.locked, hs.live⟩
  · dsimp only; omega
  · dsimp only; omega

/-- Toda instrução que dá certo preserva o invariante. -/
theorem inv_step {op : Op} (hs : Inv s) (h : step s op = some s') : Inv s' := by
  cases op with
  | initPool f   => exact inv_init hs h
  | add a b m    => exact inv_add hs h
  | swapAB g m   => exact inv_swapAB hs h
  | swapBA g m   => exact inv_swapBA hs h
  | remove l a b => exact inv_remove hs h
  | donate a b   => exact inv_donate hs h

theorem inv_getD (hs : Inv s) (op : Op) : Inv ((step s op).getD s) := by
  cases h : step s op with
  | none => exact hs
  | some s' => exact inv_step hs h

theorem inv_run : ∀ (s : St) (ops : List Op), Inv s → Inv (run s ops)
  | s, [], hs => by simpa [run] using hs
  | s, op :: ops, hs => by
      simp only [run]
      exact inv_run _ ops (inv_getD hs op)

/-- **Itens 1 e 3**: em QUALQUER estado alcançável, por qualquer sequência de instruções
    de qualquer pessoa, vale o invariante. -/
theorem reachable_inv (vA vB : Nat) (ops : List Op) : Inv (run (genesis vA vB) ops) :=
  inv_run _ ops (inv_genesis vA vB)

/-! ### Item 2: o valor de cada cota de LP nunca cai -/

/-- **Swap**: `k = resA·resB` nunca diminui e nenhuma cota nova é criada, então o valor
    por cota só sobe (as taxas ficam com os LPs). Também (item 6): sai pelo menos `minOut`. -/
theorem swapAB_k (hs : Inv s) (h : stepSwapAB s got minOut = some s') :
    s.resA * s.resB ≤ s'.resA * s'.resB ∧ s'.S = s.S ∧ s'.lpOut = s.lpOut ∧
    minOut ≤ s.resB - s'.resB := by
  unfold stepSwapAB at h
  split at h
  · rename_i hc
    obtain ⟨hi, _, _, _, hmin, _, hlt⟩ := hc
    obtain rfl := Option.some.inj h
    have hfee : s.fee ≤ 10000 := by have := hs.fee hi; omega
    have hk := swap_preserves_k s.resA s.resB got s.fee hfee
    refine ⟨?_, rfl, rfl, ?_⟩
    · dsimp only; exact hk
    · dsimp only; omega
  · cases h

theorem swapBA_k (hs : Inv s) (h : stepSwapBA s got minOut = some s') :
    s.resA * s.resB ≤ s'.resA * s'.resB ∧ s'.S = s.S ∧ s'.lpOut = s.lpOut ∧
    minOut ≤ s.resA - s'.resA := by
  unfold stepSwapBA at h
  split at h
  · rename_i hc
    obtain ⟨hi, _, _, _, hmin, _, hlt⟩ := hc
    obtain rfl := Option.some.inj h
    have hfee : s.fee ≤ 10000 := by have := hs.fee hi; omega
    have hk := swap_preserves_k s.resB s.resA got s.fee hfee
    refine ⟨?_, rfl, rfl, ?_⟩
    · dsimp only
      rw [Nat.mul_comm s.resA s.resB, Nat.mul_comm (s.resA - calcSwapOut s.resB s.resA got s.fee)]
      exact hk
    · dsimp only; omega
  · cases h

/-- **Depósito**: depois de um depósito numa pool que já tem LP, `res/S` não cai em
    nenhum dos dois lados (`res·S' ≤ res'·S`): quem já estava não é diluído. -/
theorem add_no_dilution (hS : 0 < s.S) (h : stepAdd s maxA maxB minLp = some s') :
    s.resA * s'.S ≤ s'.resA * s.S ∧ s.resB * s'.S ≤ s'.resB * s.S := by
  unfold stepAdd at h
  split at h
  · split at h
    · rename_i h0
      exact absurd h0 (by omega)
    · unfold stepAddMore at h
      split at h
      · obtain rfl := Option.some.inj h
        dsimp only
        exact ⟨deposit_no_dilution _ _ _ hS, deposit_no_dilution _ _ _ hS⟩
      · cases h
  · cases h

/-- **Saque**: `res/S` não cai para quem fica, e sai pelo menos `minA`/`minB` (item 6). -/
theorem remove_no_dilution (hs : Inv s) (h : stepRemove s burn minA minB = some s') :
    s.resA * s'.S ≤ s'.resA * s.S ∧ s.resB * s'.S ≤ s'.resB * s.S ∧
    minA ≤ s.resA - s'.resA ∧ minB ≤ s.resB - s'.resB := by
  unfold stepRemove at h
  split at h
  · rename_i hc
    obtain ⟨_, _, hbS, _, hmA, hmB⟩ := hc
    obtain rfl := Option.some.inj h
    have hS : 0 < s.S := by omega
    obtain ⟨hra, hrb⟩ := hs.live hS
    have hoA := withdraw_keeps_reserve burn s.resA s.S hra hbS
    have hoB := withdraw_keeps_reserve burn s.resB s.S hrb hbS
    refine ⟨?_, ?_, ?_, ?_⟩
    · exact withdraw_no_dilution burn s.resA s.S hS (Nat.le_of_lt hbS)
    · exact withdraw_no_dilution burn s.resB s.S hS (Nat.le_of_lt hbS)
    · dsimp only; omega
    · dsimp only; omega
  · cases h

/-! ### Item 4: a taxa é imutável -/

/-- Depois de inicializada, a pool não pode ser inicializada de novo. -/
theorem init_once (hi : s.init = true) : stepInit s f = none := by
  unfold stepInit
  split
  · rename_i hc
    rw [hi] at hc
    exact absurd hc.1 (by decide)
  · rfl

/-- **Nenhuma instrução muda a taxa** depois do InitPool (e a pool continua inicializada). -/
theorem fee_fixed {op : Op} (hi : s.init = true) (h : step s op = some s') :
    s'.fee = s.fee ∧ s'.init = true := by
  cases op with
  | initPool f =>
      have h2 : step s (.initPool f) = none := init_once hi
      rw [h2] at h; cases h
  | add a b m =>
      change stepAdd s a b m = some s' at h
      unfold stepAdd at h
      split at h
      · split at h
        · unfold stepAddFirst at h
          split at h
          · obtain rfl := Option.some.inj h; exact ⟨rfl, hi⟩
          · cases h
        · unfold stepAddMore at h
          split at h
          · obtain rfl := Option.some.inj h; exact ⟨rfl, hi⟩
          · cases h
      · cases h
  | swapAB g m =>
      change stepSwapAB s g m = some s' at h
      unfold stepSwapAB at h
      split at h
      · obtain rfl := Option.some.inj h; exact ⟨rfl, hi⟩
      · cases h
  | swapBA g m =>
      change stepSwapBA s g m = some s' at h
      unfold stepSwapBA at h
      split at h
      · obtain rfl := Option.some.inj h; exact ⟨rfl, hi⟩
      · cases h
  | remove l a b =>
      change stepRemove s l a b = some s' at h
      unfold stepRemove at h
      split at h
      · obtain rfl := Option.some.inj h; exact ⟨rfl, hi⟩
      · cases h
  | donate a b =>
      change stepDonate s a b = some s' at h
      unfold stepDonate at h
      obtain rfl := Option.some.inj h; exact ⟨rfl, hi⟩

/-! ### Item 5: a pool não pode ser drenada -/

/-- Com LP emitido: as duas reservas são positivas, têm lastro nos vaults, e MESMO QUE
    TODOS os donos de LP saquem tudo de uma vez, sobra reserva nos dois lados (por causa
    do MIN_LIQ travado). -/
theorem never_drained (hs : Inv s) (hS : 0 < s.S) :
    0 < s.resA ∧ 0 < s.resB ∧ s.resA ≤ s.vA ∧ s.resB ≤ s.vB ∧
    withdrawOut s.lpOut s.resA s.S < s.resA ∧ withdrawOut s.lpOut s.resB s.S < s.resB := by
  obtain ⟨hra, hrb⟩ := hs.live hS
  obtain ⟨_, hlo⟩ := hs.locked hS
  have hM : 0 < MIN_LIQ := by unfold MIN_LIQ; decide
  have hlt : s.lpOut < s.S := by omega
  exact ⟨hra, hrb, hs.backA, hs.backB,
    withdraw_keeps_reserve _ _ _ hra hlt, withdraw_keeps_reserve _ _ _ hrb hlt⟩

/-- **Item 5 para qualquer história**: partindo do zero, depois de qualquer sequência de
    instruções, a pool nunca fica sem reserva nem sem lastro. -/
theorem reachable_never_drained (vA vB : Nat) (ops : List Op)
    (hS : 0 < (run (genesis vA vB) ops).S) :
    let s := run (genesis vA vB) ops
    0 < s.resA ∧ 0 < s.resB ∧ s.resA ≤ s.vA ∧ s.resB ≤ s.vB ∧
    withdrawOut s.lpOut s.resA s.S < s.resA ∧ withdrawOut s.lpOut s.resB s.S < s.resB :=
  never_drained (reachable_inv vA vB ops) hS

end NoraDefi.PoolModel

-- Devem listar só axiomas padrão (propext, Quot.sound, Classical.choice) e nenhum sorryAx.
#print axioms NoraDefi.PoolModel.reachable_inv
#print axioms NoraDefi.PoolModel.reachable_never_drained
#print axioms NoraDefi.PoolModel.swapAB_k
#print axioms NoraDefi.PoolModel.swapBA_k
#print axioms NoraDefi.PoolModel.add_no_dilution
#print axioms NoraDefi.PoolModel.remove_no_dilution
#print axioms NoraDefi.PoolModel.fee_fixed
