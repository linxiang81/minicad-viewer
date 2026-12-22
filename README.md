# 数模快读（MiniCAD Viewer）

> 在微信里直接打开聊天中收到的 **STEP / STP / STL / BREP / DXF / DWG / GLTF / GLB** 三维模型文件，随时查看模型并测量尺寸。
>
> **纯本地运行，模型文件不离开你的设备。**

---

## 开始使用

### 扫码打开小程序

![数模快读小程序码](assets/images/minicad-viewer.png)

微信扫码即可进入「数模快读」小程序。

### 1. 打开小程序

进入首页后，点击 **「从聊天中选择文件」**，从聊天记录里挑选要查看的模型文件；看过的文件会保留在「最近文件」列表中，随时可以再次打开。

![主页面](assets/images/resized/mainpage.jpg)

支持后缀：`step`、`stp`、`stl`、`brep`、`dxf`、`dwg`、`gltf`、`glb`。

### 2. 查看与测量

文件打开后会进行三维渲染。点击底部的 **「测量：选边」**，再点选模型上的一条边，即可查看这条边的信息（例如类型、长度、两个端点坐标、是否闭合），选中的边会高亮显示。

![渲染页面与边测量](assets/images/resized/render.jpg)

页面底部的按钮还可以切换**着色 / 等轴 / 适配 / 透视 / 网格**、切换单位（`mm`）以及查看模型**信息**。

### 3. 直接从聊天记录打开

首次在首页点击 **「从聊天中选择文件」** 打开某个类型的文件后，之后在聊天记录中收到同类型文件时，文件页面下方就会出现 **「数模快读」** 入口，点击即可直接打开，无需再经过首页。

![从聊天记录直接打开文件](assets/images/resized/openwith.jpg)

> 提示：如果是从未打开过的文件类型，需要先回首页用「从聊天中选择文件」打开一次，之后该类型才会直接显示本小程序入口。

---

## 隐私说明

- 模型文件只在本机微信内解析和渲染，**不会上传到服务器**。
- 历史文件列表仅保存在本机，清除小程序数据或更换设备后不会保留。

---

## 开发者文档

### 本地配置（AppID 与 ICP 备案号）

仓库不保存真实的微信小程序 AppID 与备案号，二者均在本地配置：

1. **AppID**：在 `miniprogram/project.private.config.json` 的顶层 `appid` 字段填写自己的 AppID（或在微信开发者工具「详情 → 基本信息」中修改）。该文件已被 `.gitignore` 忽略，不会入库；`miniprogram/project.config.json` 保持占位值 `touristappid`。
2. **ICP 备案号**：复制 `miniprogram/local.config.example.js` 为 `miniprogram/local.config.js`，填入 `icp` 字段（首次克隆后必须先复制，否则小程序无法编译）。

可复制的示例：

```powershell
Copy-Item miniprogram\local.config.example.js miniprogram\local.config.js
```

```js
module.exports = { icp: '粤ICP备XXXXXXXX号' };
```

### 文档

| 文档 | 说明 |
|---|---|
| [`doc/minicad-viewer-pr.md`](doc/minicad-viewer-pr.md) | 产品需求文档（PRD） |
| [`AGENTS.md`](AGENTS.md) | 开发约束清单与工程文档索引 |
| [`doc/`](doc/) | 工程文档（问题排查 / WASM 重建 / 设备验证等） |

本地开发与运行测试：

```powershell
node tools\unit-test.cjs
```