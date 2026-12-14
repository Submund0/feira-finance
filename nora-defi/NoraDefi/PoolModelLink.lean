/-
  Opcional: confere que o modelo usa EXATAMENTE as mesmas fórmulas do programa.
  Precisa do lean-svm compilado (lake build). Para checar:
      lake env lean NoraDefi/PoolModelLink.lean
-/
import NoraDefi.Pool
import NoraDefi.PoolModel

example : NoraDefi.PoolModel.calcSwapOut = NoraDefi.Pool.calcSwapOut := rfl
example : NoraDefi.PoolModel.depositCost = NoraDefi.Pool.depositCost := rfl
example : NoraDefi.PoolModel.withdrawOut = NoraDefi.Pool.withdrawOut := rfl
example : NoraDefi.PoolModel.MIN_LIQ = NoraDefi.Pool.MIN_LIQ.toNat := by decide
