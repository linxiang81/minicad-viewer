;; g-secondary.wat — Gate 0.5 模块 B（secondary）
;; 与 primary 共享同一个 JS 创建的 "shared"."g"；两侧修改必须互相可见。
(module
  (import "shared" "g" (global $g (mut i32)))

  (func (export "add10")
    (global.set $g (i32.add (global.get $g) (i32.const 10))))

  (func (export "get") (result i32)
    (global.get $g))

  (func (export "ready") (result i32)
    (i32.const 1))
)
