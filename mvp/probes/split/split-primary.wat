;; split-primary.wat — Gate 0 模块 A（primary）
;; 导出：memory / table / 可变全局 / 函数（供 secondary 通过 imports 共享）
(module
  (type $t_i32_i32_i32 (func (param i32 i32) (result i32)))
  (type $t_r_i32 (func (result i32)))

  ;; 共享线性内存（1 页，最大 100 页）
  (memory (export "memory") 1 100)
  ;; 共享函数表（ref-types funcref）
  (table (export "table") 1 funcref)
  ;; 共享【可变】全局（需要 mutable-globals 提案）
  (global $g (export "sharedGlobal") (mut i32) (i32.const 7))

  ;; 普通导出函数：供 B 直接 call
  (func (export "add") (type $t_i32_i32_i32)
    (i32.add (local.get 0) (local.get 1)))

  (func (export "getGlobal") (type $t_r_i32)
    (global.get $g))

  ;; 供 B 通过共享 table 间接调用的目标
  (func $target (export "target") (type $t_r_i32) (i32.const 4242))
  (elem (i32.const 0) $target)
)
