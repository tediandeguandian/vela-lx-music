# LX音乐 · 手表端（小米 Vela 快应用 rpk）

给 Redmi Watch 5（432×514 方屏，Vela / HyperOS）做的离线音乐接收与播放器：手机端把歌曲按块发过来，手表边收边存到本地 `internal://files/lxmusic/`，收完即可离线播放。接收通道、分块协议参考 [MiBandBox](https://github.com/lkjhg10576/MiBandBox) 的 `interconnectCore.js` / `backupProtocol.js`。

- 包名：`com.tddgd.velalxmusic`（与手机端一致，同源签名才能互通）
- 当前版本：`1.0.0-beta.7`（versionCode 15）
- 需要的系统能力：`system.interconnect`、`system.file`、`system.audio`、`system.volume`、`system.device`、`system.power`、`system.brightness`、`system.app`、`system.prompt`、`system.router`

## 功能

- **列表页**：标题旁的状态胶囊显示「等待手机 / 已连接 / 已断开」，标题右侧有「诊断」入口；收到歌曲时顶部出现进度卡片（歌名、百分比、进度条）；下方是本地歌曲列表，点歌进入播放页。
- **播放页**：封面图标、歌名、歌手、进度条与时间，上一首 / 播放暂停 / 下一首（播完自动切下一首）、音量、删除当前歌曲。
- **诊断面板**：①歌曲文件 ②音频属性 ③系统音量 ④内置音 ⑤本地路径，逐项独立超时，不依赖系统接口回调也能给出结论。
- **接收**：应用在前台或后台（manifest 声明了 `background.features: ["system.audio"]`）都能收；滑窗流水线 + 累计 ack、断点续传（按已落盘长度对齐到整块边界）、重复块幂等、乱序回 nack。
- **传输稳定性**：① 背压——内存缓冲（待落盘块）超过 40 KB 时暂缓回 ack，等积压写完再补发累计 ack，避免手表内存被写不动的数据撑爆；② 每写 10 块主动 `runGC()` 回收临时对象；③ 新任务顶掉旧任务时清空消息队列余项，并重置延迟 ack 标记；④ 收到 `song` 先查存储，剩余空间不够（文件所需 + 8 MB 余量）直接回 `err(no_space)`，不乱写半截文件。
- 限制：单文件 ≤ 32 MB；扩展名白名单 `mp3 / flac / m4a / aac / wav / ogg / ape`；文件名、歌手会清洗控制字符。

## 目录结构

```
src/
  app.ux                 应用入口，onCreate 时 init() 启动接收器（单例挂在 globalThis.__lxWatch）
  manifest.json          package=com.tddgd.velalxmusic，features 列表，入口 pages/home
  common/                图标、内置自检音 selftest.mp3
  pages/home/home.ux     列表页 + 播放页 + 诊断浮层（单页切换）
  utils/api.js           @system.* 接口封装：兼容回调式与 Promise 式两种固件形态
  utils/fs.js            @system.file 封装（get/copy/delete/access/readText/writeText/writeArrayBuffer/list）
  utils/protocol.js      协议常量与消息解析/校验/格式化
  utils/receiver.js      接收器：消息串行队列、song/chunk/end 状态机、续传、library.json 持久化
  utils/storage.js       @system.device 存储空间查询
  utils/b64.js           纯 JS Base64 解码
test/
  receiver.test.mjs      协议模拟测试
  receiver-fixes.mjs     续传 / 取消等回归测试
  sim-transfer.mjs       端到端模拟传输
  stubs/                 @system.interconnect / @system.file / @system.device 的 Node 桩
icon-design/             图标设计稿与生成脚本
```

`sign/`（发行签名证书与私钥）不入库——手表端与手机端必须用**同一张证书**签名才能通过 `@system.interconnect` 互通，请自备证书放到 `sign/release/`（`certificate.pem`、`private.pem`、`*.p12`）。

## 构建

```bash
npm install
npm test          # 协议模拟测试（Node 直接跑，不需要模拟器）
npm run release   # aiot release → dist/com.tddgd.velalxmusic.release.<version>.rpk（需 sign/release 下的发行证书）
npm run build     # aiot build → 测试签名包，勿分发
```

安装到手表（需已开开发者模式 / ADB）：

```bash
adb push dist/com.tddgd.velalxmusic.release.1.0.0-beta.6.rpk /data/app/lx.rpk
adb shell pm install /data/app/lx.rpk
adb shell am start com.tddgd.velalxmusic
```

用 rpkbox 等三方安装器时保留 `META-INF` 签名块，不要重签成别的证书。

## 传输协议（`@system.interconnect`，UTF-8 JSON）

所有消息都是扁平 JSON 对象：`{ "app": "lx-watch", "v": 1, "type": "...", ... }`。

- 单块原始数据 `CHUNK_RAW = 20480` 字节（base64 后约 27 KB 一帧）
- 手机端滑窗 `WINDOW = 6` 块在途；手表端每块回累计 ack，攒 `FLUSH_BYTES = 2 × CHUNK_RAW` 落一次盘
- 续传点按「已落盘长度」对齐到整块边界

### 手机 → 手表

| type | 字段 | 说明 |
|---|---|---|
| `ping` | — | 探活，手表回 `pong` |
| `song` | `id`, `name`, `singer`, `ext`, `size`(字节) | 开始/继续传一首歌 |
| `chunk` | `id`, `seq`(从 0), `total`, `data`(base64) | 第 seq 块 |
| `end` | `id` | 声明块已发完，请求落库 |
| `abort` | `id` | 放弃本次传输并删除半成品 |
| `cancel` | `id?` | 取消当前传输 |
| `list` | — | 查询手表歌曲列表，回 `library` |
| `info` | — | 查询手表存储空间，回 `info_result` |
| `remove` | `id` | 删除手表上的一首歌 |

### 手表 → 手机

| type | 字段 | 说明 |
|---|---|---|
| `pong` | — | 回答 `ping` |
| `song_ack` | `id`, `offset`, `seq`, `total`, `chunk` | 允许开传；`seq` 是期望的下一个块号，`offset` 是已落盘字节数 |
| `ack` | `id`, `seq` | 累计确认：≤ seq 的块都已收下 |
| `nack` | `id`, `seq` | 期望 `seq`（当前块号不对，需要重发该块） |
| `done` | `id`, `ok`, `size` | `end` 校验通过，已写入 `library.json` |
| `err` | `id`, `code`, `seq?` | 出错 |
| `aborted` | `id` | 已删除半成品 |
| `removed` | `id` | 已从手表删除 |
| `library` | `items[]`（`id,name,singer,ext,size,uri,addedAt`） | 回答 `list` |
| `info_result` | `total`, `free`, `used`, `libraryUsed`, `songs` | 回答 `info`（字节） |

`err.code`：`bad_id`、`bad_ext`、`bad_size`、`too_large`、`no_song`、`bad_seq`、`bad_total`、`bad_data`（base64 非法或长度不符）、`write_failed`、`incomplete`（未收齐就发 end）、`size_mismatch`、`busy`（该 id 正在传）、`no_space`（手表剩余空间不足，附带 `free`、`need` 字节数）。

## 已知限制（如实说明）

1. **播放依赖固件**：在 Vela 模拟器（vela-miwear-watch-5.0）上实测，`@system.audio` 的 `duration` 恒为 `-1`、`currentTime` 恒为 `0`、`onplay` 不触发，且没有任何 `error` 事件；页面因此把「无 error」当作播放器已接受文件，不再用 `currentTime` 推进来判定失败。真机播放效果仍以诊断面板为准。
2. **`getPlayState` 等回调式接口**在这块固件上可能完全不回调，代码里一律用 `invoke()` 兼容 Promise / 回调两种形态，诊断则直接读属性。
3. **模拟器触摸注入不可用**：官方模拟器 v0.1.0 的 gRPC `sendTouch` 坐标映射有误，UI 点击无法驱动，只能看启动后的页面。
4. **`internal://files/` 有包名沙箱**：`internal://files/lxmusic/a.mp3` 实际映射到 `/data/files/<包名>/lxmusic/a.mp3`。