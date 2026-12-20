# LX Music 伴侣

给小米 Vela 手表（Redmi Watch 5，432×514 方屏，Vela / HyperOS）做的一套「手机端 + 手表端」离线音乐同步方案：

- **手机端**：在 [lyswhut/lx-music-mobile](https://github.com/lyswhut/lx-music-mobile)（LX Music 移动版，Apache-2.0）基础上修改，新增「设备」页，把歌曲经 `@system.interconnect` 通道传进手表，并支持从手机本地选择音频文件直接上传、后台保活、断点续传等。
- **手表端**：小米 Vela 快应用（rpk），接收分块数据写入 `internal://files/lxmusic/`，内置歌曲列表与播放页，可离线播放、删除歌曲。

## 目录结构

```
mobile/    手机端（React Native，基于 lx-music-mobile 的修改版，versionName 1.0.0-beta.x）
watch/     手表端（Vela 快应用，JavaScript，versionName 1.0.0-beta.x）
```

## 手机端相对上游的主要改动

- 新增 **设备页**：手表连接状态 / 重新连接 / 测试 / 断开，手表存储与已下载歌曲列表，删除手表歌曲
- **传输**：20 KB 分块 + 滑窗流水线、断点续传、传输中断后显示「重新传输」按钮、传输中误报断开时二次核实
- **后台保活**：前台服务常驻（不连手表也可开启），保活状态常显；打开 App 自动连接手表并持续重试
- **从手机本地添加**：选择本地音频文件直接传进手表
- 新增 **单曲下载**：可导出到用户自选目录
- 版本策略：从 `1.0.0-beta.1` 起步，默认只发 beta 包；APK 只构建 arm64-v8a，文件名不带 ABI 后缀
- 主题背景图改为 WebP 并裁剪多语言资源，减小安装包体积

手机端完整说明见 [mobile/README.md](mobile/README.md)（上游 README）。

## 手表端

见 [watch/README.md](watch/README.md)：目录结构、构建方式、传输协议、已知限制。

## 构建

- **手机端**（`mobile/`）：按 React Native 工程构建（`npm install` → `android/gradlew assembleRelease`）。

  签名与依赖说明：
  - 发布签名 keystore 不入库（用 `keystore.properties` 或环境变量 `MYAPP_UPLOAD_*` 提供）。
  - `android/app/libs/xms-wearable-lib_1.4_release.aar` 是小米穿戴开放平台的 SDK，不在本仓库分发，请自行从开放平台下载后放到该目录。
  - `android/app/src/main/assets/index.android.bundle` 为构建时生成，不入库。

- **手表端**（`watch/`）：`npm install` → `npm test` → `npm run release`（需要 `sign/release/` 下的发行证书，证书不入库，且必须与手机端同源签名）。

**本仓库只放源码，不放构建产物**：APK / rpk 不提交到仓库；CI 打包流水线由单独的私有仓库维护，也不在本仓库内。

## 许可与致谢

- 本仓库沿用上游的 [Apache License 2.0](LICENSE)（见 `LICENSE` 与 `mobile/LICENSE`），手机端修改部分同样以 Apache-2.0 发布。
- 手机端基于 [lyswhut/lx-music-mobile](https://github.com/lyswhut/lx-music-mobile) 修改，感谢原作者。
- 手表端的分块传输思路与协议参考了 [MiBandBox](https://github.com/lkjhg10576/MiBandBox)。
- 本仓库与 LX Music 官方无关；不提供任何音源，音乐均来自用户自己的文件或自有账号。