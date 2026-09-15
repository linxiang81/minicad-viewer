// wasm-exceptions 探针：C++ try/throw/catch 编译为 EH 指令（-fwasm-exceptions），期望 42。
// optnone 阻止 -O2 把"同函数内 throw+catch"折叠为直通返回，保留字面 EH 代码生成。
extern "C" __attribute__((optnone)) int probe() {
  try {
    throw 42;
  } catch (int e) {
    return e;
  }
  return -1;
}
