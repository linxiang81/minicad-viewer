(module
  (global $g (export "g") (mut i32) (i32.const 7))
  (func (export "get") (result i32) (global.get $g))
  (func (export "set") (param i32) (global.set $g (local.get 0)))
)
