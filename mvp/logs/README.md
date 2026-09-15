# logs/

各轮验证原始输出：
- `probes-devtools.json` / `probes-android.json` / `probes-ios.json` — V0 特性矩阵（用户从探针页"复制结果 JSON"回传后由 agent 存入）
- `cad-g2-{devtools,android,ios}.json` — G2 运行时验证结果
- `worker-g3-{comboA,comboB}-{android,ios}.json` — G3 组合矩阵
- `size-*.md` — G1 体积明细与迭代史
- `build-*.log` — 关键构建输出

文件名带设备/环境标识；内容为小程序页面产出的 `minicad-poc-v1` 信封 JSON 或 agent 记录的构建数据。
