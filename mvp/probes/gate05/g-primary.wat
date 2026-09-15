;; g-primary.wat — Gate 0.5 模块 A（primary）
;; 关键：本模块**不定义也不导出** global，而是从 JS 创建的 "shared"."g" 导入。
;; 用于验证指引 §5.2 的 ABI：
;;   「JS 创建 WXWebAssembly.Global → primary 与 secondary 共同 import」
;; （此前 Gate 0 否定的是「WASM 定义并导出 global → JS 透传」这一种 ABI）
(module
  (import "shared" "g" (global $g (mut i32)))

  (func (export "inc")
    (global.set $g (i32.add (global.get $g) (i32.const 1))))

  (func (export "get") (result i32)
    (global.get $g))

  ;; 用于确认实例化成功
  (func (export "ready") (result i32)
    (i32.const 1))
)
