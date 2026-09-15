(module
 (type $0 (func (result i32)))
 (type $1 (func))
 (import "shared" "g" (global $gimport$0 (mut i32)))
 (export "add10" (func $0))
 (export "get" (func $1))
 (export "ready" (func $2))
 (func $0
  (global.set $gimport$0
   (i32.add
    (global.get $gimport$0)
    (i32.const 10)
   )
  )
 )
 (func $1 (result i32)
  (global.get $gimport$0)
 )
 (func $2 (result i32)
  (i32.const 1)
 )
)

