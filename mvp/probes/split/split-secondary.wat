;; split-secondary.wat — Gate 0 模块 B（secondary）
;; 从 A 导入：memory / table / 可变全局 / 函数；用于验证跨实例共享同一逻辑程序状态
(module
  (type $t_i32_i32_i32 (func (param i32 i32) (result i32)))
  (type $t_r_i32 (func (result i32)))

  (import "primary" "memory" (memory 1 100))
  (import "primary" "table" (table 1 funcref))
  (import "primary" "sharedGlobal" (global $g (mut i32)))
  (import "primary" "add" (func $add (type $t_i32_i32_i32)))
  (import "primary" "getGlobal" (func $getGlobal (type $t_r_i32)))

  ;; ① 写共享内存（A 应能观察到）
  (func (export "writeSharedMemory") (param $ptr i32) (param $val i32)
    (i32.store (local.get $ptr) (local.get $val)))

  (func (export "readSharedMemory") (param $ptr i32) (result i32)
    (i32.load (local.get $ptr)))

  ;; ② 修改共享【可变全局】（A 应能观察到）
  (func (export "bumpGlobal") (result i32)
    (global.set $g (i32.add (global.get $g) (i32.const 1)))
    (global.get $g))

  (func (export "readGlobal") (type $t_r_i32)
    (global.get $g))

  ;; ③ 直接调用 A 的函数
  (func (export "callAdd") (type $t_i32_i32_i32)
    (call $add (local.get 0) (local.get 1)))

  ;; ④ 通过共享 table 间接调用 A 的函数（验证 table 共享）
  (func (export "callViaTable") (type $t_r_i32)
    (call_indirect (type $t_r_i32) (i32.const 0)))

  ;; ⑤ 探针自身版本标记
  (func (export "secondaryReady") (type $t_r_i32) (i32.const 1))
)
