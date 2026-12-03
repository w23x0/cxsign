# 第三方前端依赖

| 文件 | 来源 | 用途 | 许可证 |
|---|---|---|---|
| `jsqr.js` | [jsQR](https://github.com/cozmo/jsQR) 1.4.0 | 二维码解码兜底 | Apache-2.0 |
| `zxing-reader.js` | [zxing-wasm](https://github.com/Sec-ant/zxing-wasm) 3.1.7 (iife reader) | 主解码器 | MIT |
| `zxing_reader.wasm` | 同上 | 同上（WebAssembly 核心） | MIT |
| `wechat-qrcode-0.2.0/` | [wechat-qrcode-wasm v0.2.0](https://github.com/PPKunOfficial/wechat-qrcode-wasm/tree/v0.2.0) | OpenCV WeChatQRCode 小码检测、超分辨率和解码 | Apache-2.0，附第三方许可 |

以上资源均从本站加载。WeChatQRCode 的浏览器封装、WASM 和两个 ONNX 模型取自提交 `86df12f3bbf6df95398781bef8d65b73c4c728c6`，归属和许可随版本目录发布。
