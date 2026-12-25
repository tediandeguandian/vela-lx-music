# 第三方代码与思路来源

本项目（LX音乐手表端 / `com.tddgd.velalxmusic`）以 Apache-2.0 发布。以下第三方成果被**参考或直接沿用**，
按其原许可在此保留声明。MIT 与 Apache-2.0 兼容，可以并入，但必须保留原版权与许可声明。

---

## MiBandBox · 小米手环百宝箱

- 仓库：https://github.com/lkjhg10576/MiBandBox
- 许可：**MIT**
- 用途：本项目手表端的 `@system.interconnect` 传输通道、分块帧尺寸（20KB/块）以及歌词排版的具体做法，
  均参考该项目实现。

具体借鉴点（代码在本仓库里是重写/改编版，不是原样复制，但思路与参数口径来自它）：

| 本项目文件 | 借鉴内容 |
|---|---|
| `src/utils/protocol.js` | 单帧尺寸按「同通道实测先例」取值（20KB 原始块 / 约 27KB 一帧），不做 MTU 猜测 |
| `src/utils/receiver.js` | 消息串行队列 + 滑窗累计 ack 的整体结构 |
| `src/utils/lyricLayout.js` | 歌词「全量算几何 + 只渲染视口窗口」的做法；`windowFor` 的「旧窗口仍覆盖就复用」判断 |
| `src/utils/textMetrics.js` | 快应用没有测文本 API，按字宽分档估算（宁可高估）的口径与分档系数 |
| `src/pages/home/home.ux` | 逐字高亮用「两层同排版文字 + 裁剪层宽度」实现；歌词区上下用 PNG 渐隐而不是 CSS 渐变 |
| `src/common/ly_fade_top.png` / `ly_fade_bot.png` | 渐隐遮罩的用途（图为本项目自行生成） |

### MIT 许可原文

```
MIT License

Copyright (c) MiBandBox authors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## LX Music（洛雪音乐助手）

- 仓库：https://github.com/lyswhut/lx-music-mobile 、https://github.com/lyswhut/lx-music-desktop
- 许可：Apache-2.0
- 用途：手机端伴侣 App 基于 `lx-music-mobile` 二次开发，保留其原有 LICENSE 与版权声明。
