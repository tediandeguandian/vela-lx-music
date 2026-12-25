# LX音乐 · 手表端（小米 Vela 快应用 rpk）

给小米 Vela 手表 / 手环做的离线音乐接收与播放器：手机端把歌曲按块发过来，手表边收边存到本地 `internal://files/lxmusic/`，收完即可离线播放。接收通道、分块协议参考 [MiBandBox](https://github.com/lkjhg10576/MiBandBox) 的 `interconnectCore.js` / `backupProtocol.js`。

当前已提供 7 个机型 profile（`profiles/*.json`）：REDMI Watch 5/6（432×514 基线）、手环 9 Pro/10 Pro（336×480）、手环 10/11（212×520）、手环 9（192×490）、手表 S3/S4/S4 Sport（466×466）、S4 41mm/S5 41mm（466×466）、S5 46mm（480×480）。执行 `npm run release:profiles` 可一次构建全部机型 rpk。

- 包名：`com.tddgd.velalxmusic`（与手机端一致，同源签名才能互通）
- 当前版本：`0.0.5`（versionCode 100）
- 需要的系统能力：`system.interconnect`、`system.file`、`system.audio`、`system.volume`、`system.device`、`system.power`、`system.brightness`、`system.app`、`system.prompt`、`system.router`

## 功能

- **列表页**：标题旁的状态胶囊显示「等待手机 / 已连接 / 已断开」，标题右侧有「诊断」入口；收到歌曲时顶部出现进度卡片（歌名、百分比、进度条）；下方是本地歌曲列表，点歌进入播放页。
- **播放页**：封面（专辑图）、歌名、歌手、进度条与时间，上一首 / 播放暂停 / 下一首（播完自动切下一首）、音量、删除当前歌曲。点右上「歌词」切到歌词态。
- **歌词**：LRC 解析在本机完成，逐句跟随 `currentTime` 滚动，当前句居中并逐字点亮；有翻译时同句下方小字显示。无时间戳的纯文本歌词降级成静态阅读。
- **封面与模糊背景**：专辑封面 200×200 显示在播放页；歌词态用它的模糊版 `-bg.jpg` 铺满整页当背景，再压一道暗色遮罩保证文字可读。两张图都是手机端提前烘好的，手表只负责显示（Vela 没有 CSS `filter: blur`）。
- **离线自足**：封面、模糊背景、歌词都是传输时落到手表本地的文件，没连手机、飞行模式下照常显示；缺图缺词时降级成音符占位和「暂无歌词」，绝不等待手机。
- **诊断面板**：①歌曲文件 ②音频属性 ③系统音量 ④内置音 ⑤本地路径，逐项独立超时，不依赖系统接口回调也能给出结论。
- **接收**：应用在前台或后台（manifest 声明了 `background.features: ["system.audio"]`）都能收；滑窗流水线 + 累计 ack、断点续传（按已落盘长度对齐到整块边界）、重复块幂等、乱序回 nack。
- **传输稳定性与速度**：① 累计 ack 每 2 块回一次（最后一块、重复块必回），手机端滑窗 10 块在途，卡顿判定 20 秒、最多重发 2 次；② 手表端攒 2 块（40 KB）落一次盘，用两块预分配缓冲做双缓冲，收块直接解码进缓冲（零临时对象），落盘和收包并行；缓冲放不下时回 `nack` 让手机等落盘后重发；③ 每写 10 块主动 `runGC()`；④ 新任务顶掉旧任务时清空消息队列余项并重置缓冲偏移；⑤ 收到 `song` 先查存储，剩余空间不够（文件所需 + 8 MB 余量）直接回 `err(no_space)`，不乱写半截文件；⑥ 启动时索引自愈：盘上有、索引没有的音频补回列表，索引有、盘上没有的摘掉，**永不主动删歌**（旧版会在 rpk 升级后首次启动把歌当孤儿删掉）。
- 限制：单文件 ≤ 32 MB；扩展名白名单 `mp3 / flac / m4a / aac / wav / ogg / ape`；文件名、歌手会清洗控制字符。

## 目录结构

```
src/
  app.ux                 应用入口，onCreate 时 init() 启动接收器（单例挂在 globalThis.__lxWatch）
  manifest.json          package=com.tddgd.velalxmusic，features 列表，入口 pages/home
  common/                图标、内置自检音 selftest.mp3、歌词上下渐隐图 ly_fade_top/bot.png
  pages/home/home.ux     列表页 + 播放页 + 诊断浮层（单页切换）
  utils/api.js           @system.* 接口封装：兼容回调式与 Promise 式两种固件形态
  utils/fs.js            @system.file 封装（get/copy/delete/access/readText/writeText/writeArrayBuffer/list）
  utils/protocol.js      协议常量与消息解析/校验/格式化
  utils/receiver.js      接收器：消息串行队列、song/chunk/end 状态机、续传、library.json 持久化
  utils/online.js        手机端收藏 / 实时播放 / 要下载直链（online_* 旁路协议）
  utils/dl.js            手表端直连下载：@system.fetch 按 Range 分段拉音频 → 按偏移写 .part → move 成正式文件（路线 A）
  utils/dlCore.js        直连下载纯逻辑（响应头 / Content-Range / Range 区间 / 扩展名 / UTF-8 截断）
  utils/back.js          返回手势判定纯逻辑（层级 / 右滑阈值）
  utils/storage.js       @system.device 存储空间查询
  utils/b64.js           纯 JS Base64 解码
  utils/lrc.js           LRC 解析（多时间戳、offset、翻译合并、二分查找、行内进度）
  utils/lyricLayout.js   歌词排版：折行、绝对坐标行数组、视口窗口裁剪、逐字宽度
  utils/textMetrics.js   文本宽高估算（快应用没有测文本的 API，按字宽估、宁可高估）
test/
  receiver.test.mjs      协议模拟测试
  receiver-fixes.mjs     续传 / 取消等回归测试
  sim-transfer.mjs       端到端模拟传输
  lyrics-asset.test.mjs  歌词解析/排版 + 封面·歌词附属文件传输
  online.test.mjs        我喜欢 / 实时播放 / 下载直链协议测试
  direct.test.mjs        手表直连下载：206 分段 / 断网续传 / 200 整包 / file 模式降级 / 失败回落
  back.test.mjs          返回手势层级与阈值
  stubs/                 @system.interconnect / @system.file / @system.device 的 Node 桩
icon-design/             图标设计稿与生成脚本
```

`sign/`（发行签名证书与私钥）不入库——手表端与手机端必须用**同一张证书**签名才能通过 `@system.interconnect` 互通，请自备证书放到 `sign/release/`（`certificate.pem`、`private.pem`、`*.p12`）。

## 构建

```bash
npm install
npm test                # 协议模拟测试 + profiles 校验（Node 直接跑，不需要模拟器）
npm run release         # 仅 rw432 → dist/com.tddgd.velalxmusic.rw.release.<version>.rpk（与 MiBandBox 的 .rw. 一致）
npm run release:profiles # 全部机型各出一个 rpk（构建期按 profiles/*.json 物化到独立临时目录，不污染源码树）
npm run release:profile -- <id>  # 只出某一个机型，如 rw432 / watch466 / band10
npm run build           # aiot build → 测试签名包，勿分发
```

### 多机型 / 手环适配（参考 MiBandBox 的 profile 物化方式）

- 源码固定为 **432×514 设计画布**（`.page > .stage`）；`profiles/<id>.json` 是各机型唯一真源，记录屏幕宽高/形状/ppi 与 `.stage` 的 `scale/x/y`。
- `tools/apply-profile.mjs` 在独立目录物化一个 profile：复制源码树、生成 `src/common/layout.js`（`PROFILE/SCREEN/STAGE`）、把 `.page` 尺寸与 `.stage` 的 `transform: scale()`/偏移追加到 `home.ux` 的样式末尾，并支持 `files` 逐文件替换对做后续机型专属微调。
- `tools/build-profiles.mjs` 逐机型在临时目录跑 `aiot release --enable-jsc`，产物复制到 `dist/`；包名都保持 `com.tddgd.velalxmusic`（与手机端同签名才能互通），通过文件名机型段区分：`rw432` → `.rw.`，`pro336` → `.pro.`，`band10` → `.band10-11.`（同一包覆盖手环 10 / 10 NFC / 11 / 11 NFC），`band9` → `.band9.`，`watch466` → `.S3_4_4S.`，`watch466_41` → `.S4_5-41.`，`watch480` → `.S5.`。
- 当前 7 个 profile：REDMI Watch 5/6（432×514 基线）、小米手环 9 Pro/10 Pro（336×480）、手环 10/11（212×520）、手环 9（192×490）、手表 S3/S4/S4 Sport（466×466）、S4 41mm/S5 41mm（466×466）、S5 46mm（480×480）。圆屏/窄屏先采用整画布等比缩放 + 居中偏移，后续可继续在 `profiles/*.json` 的 `stage`/`files` 做逐机型精细排版。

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
- 手机端滑窗 `WINDOW = 10` 块在途；手表端每 `ACK_EVERY = 2` 块回一次累计 ack，攒 `FLUSH_BYTES = 2 × CHUNK_RAW` 落一次盘
- 手表端用两块预分配缓冲做双缓冲：收块直接解码进当前缓冲（零临时对象），攒满就整块写盘、同时切到另一块继续收
- 缓冲放不下（落盘没追上）时回 `nack`，手机停在这块等落盘完成再重发；这条路径替代了原来「压住 ack」的背压
- 续传点按「已落盘长度」对齐到整块边界
- 启动时索引自愈：盘上有、索引里没有的音频自动补进列表；索引里有、盘上已消失的条目自动摘掉。**不会主动删歌**（旧版会在 rpk 升级后首次启动时把歌当孤儿删掉，导致必须重传）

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

## 封面 / 歌词（附属文件）

封面和歌词不是新协议，而是**同一首歌的附属文件**：同 `id`、换扩展名，走完全一样的分块通道
（`song` → `chunk` → `end`），手表端接收代码不需要第二套状态机。

| 文件 | ext | 内容 | 体积 |
|---|---|---|---|
| `<id>.jpg` | `jpg` | 专辑封面，手机端裁成正方形并缩到 200×200、JPEG q82 | 12–20 KB |
| `<id>-bg.jpg` | `jpg` | 模糊背景：8×8 打死细节后放大到 108×128，再做两遍半径 4 的盒式模糊，最后压暗 50% | 2–4 KB |
| `<id>.lrc` | `lrc` | LRC 原文（原文与翻译按同时间戳相邻合并） | 2–8 KB |

- 手表端收到 `jpg`/`lrc` **不会**把它们登记成歌，只给父条目打 `hasCover` / `hasLyric` 标记；
  `-bg` 后缀的条目不参与标记。
- 附属文件上限 2 MB，不做 8 MB 存储预检（体积太小）。
- 删歌时连带删掉它的三个附属文件。
- 启动自愈会按磁盘重算 `hasCover`/`hasLyric`，所以 rpk 升级不会丢标记。
- 手机上是以「音频发完 → 封面 → 模糊背景 → 歌词」的顺序补发的；任一步失败只记日志，
  不会把这次成功的发歌判成失败。

歌词排版参数（`utils/lyricLayout.js` 的 `METRICS`）：宽度 372px、主字号 19 / 行距 27、
翻译字号 14 / 行距 22，视口高 132px，只渲染当前句上下各两句（`windowFor`，
节点数恒定，不做整篇渲染）。

## 许可与致谢

- 本项目以 **Apache-2.0** 发布。
- 传输通道、分块帧尺寸与歌词排版的若干做法参考 **[MiBandBox](https://github.com/lkjhg10576/MiBandBox)（MIT）**，
  逐字高亮（两层同排版文字 + 裁剪层宽度）、歌词「只渲染视口窗口」、字宽估算口径都源自它的实现思路。
  按 MIT 要求，原许可与致谢保留在 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。
- 手机端伴侣 App 基于 [lx-music-mobile](https://github.com/lyswhut/lx-music-mobile)（Apache-2.0）二次开发。

## 已知限制（如实说明）

1. **播放依赖固件**：在 Vela 模拟器（vela-miwear-watch-5.0）上实测，`@system.audio` 的 `duration` 恒为 `-1`、`currentTime` 恒为 `0`、`onplay` 不触发，且没有任何 `error` 事件；页面因此把「无 error」当作播放器已接受文件，不再用 `currentTime` 推进来判定失败。真机播放效果仍以诊断面板为准。
2. **`getPlayState` 等回调式接口**在这块固件上可能完全不回调，代码里一律用 `invoke()` 兼容 Promise / 回调两种形态，诊断则直接读属性。
3. **模拟器触摸注入不可用**：官方模拟器 v0.1.0 的 gRPC `sendTouch` 坐标映射有误，UI 点击无法驱动，只能看启动后的页面。
4. **`internal://files/` 有包名沙箱**：`internal://files/lxmusic/a.mp3` 实际映射到 `/data/files/<包名>/lxmusic/a.mp3`。