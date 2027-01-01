# LX Music 伴侣

给小米 Vela 手表 / 手环（REDMI Watch 5/6 基线 432×514，另含手环 9 / 9 Pro / 10 / 11 与手表 S3 / S4 / S5 共 7 个机型 profile）做的一套「手机端 + 手表端 + AstroBox 插件」离线 / 在线音乐方案：

- **手机端**：在 [lyswhut/lx-music-mobile](https://github.com/lyswhut/lx-music-mobile)（LX Music 移动版，Apache-2.0）基础上修改，新增「设备」页。在线歌曲点「发送到手表」只把直链推给手表、由手表自己下载；只有从手机上传本地音乐时才走蓝牙分块通道。支持后台保活（仅传输时唤醒 CPU）、断点续传、手表端搜索/收藏/实时播放/直连下载的手机侧承接等。
- **手表端**：小米 Vela 快应用（rpk），支持本地歌曲离线播放、歌词本（专辑封面模糊背景）、搜索音乐（拼音键盘）、手机收藏（我喜欢）、纯直链实时播放（不占存储）、手表直连下载（`@system.fetch` 分段 Range 落盘，含全屏进度与息屏续传）及原生返回手势。源码以 432×514 为设计画布，通过 `watch/profiles/*.json` 按机型 profile 物化，分别构建 7 款手表 / 手环的独立 rpk（包名不变，文件名带机型段）。
- **AstroBox 插件**：API Level 5 插件（[插件仓库](https://github.com/tediandeguandian/lx-music-astrobox-plugin)），连接手表端后提供在线搜歌、实时播放、直链下载到手表本地及封面/歌词/模糊背景同步；也支持在插件页面查看已连接手表、手表已有歌曲与切换音源偏好。适合 iPhone、PC 等无法安装 Android APK 的环境。读取手表已有歌曲前需要先在手表上打开 LX Music 伴侣。

## 目录结构

```
mobile/            手机端（React Native，基于 lx-music-mobile 的修改版，versionName 0.0.6）
watch/             手表端（Vela 快应用，JavaScript，versionName 0.0.6，含 7 个机型 profile）
astrobox-plugin/   AstroBox 插件（API Level 5，versionName 0.0.6）
downloads/         AstroBox 资源清单引用的手表端 rpk
```

## 手机端相对上游的主要改动

- 新增 **设备页**：手表连接状态 / 重新连接 / 测试 / 断开，手表存储与已下载歌曲列表，删除手表歌曲
- **在线发送**：歌曲菜单「发送到手表」改为把直链推给手表（拉起手表快应用 + ack 重发），由手表直接下载
- **本地音乐传输**：20 KB 分块 + 滑窗流水线、断点续传、传输中断后显示「重新传输」按钮、传输中误报断开时二次核实，仅用于「选择本地音乐」上传
- **后台保活**：前台服务常驻（不连手表也可开启），空闲不持唤醒锁、空闲看门狗休眠不再 ping 手表；打开 App 自动连接手表并持续重试
- **手表搜索/收藏/在线播放**：手机侧统一用本机洛雪 `search()` 与 `getMusicUrl()` 承接手表请求；手表端搜索支持拼音键盘输入
- 新增 **单曲下载**：可导出到用户自选目录
- 版本策略：当前版本 `0.0.6`（手机端 versionCode 105 / 手表端 versionCode 108）；APK 只构建 arm64-v8a，文件名不带 ABI 后缀
- 主题背景图改为 WebP 并裁剪多语言资源，减小安装包体积

手机端完整说明见 [mobile/README.md](mobile/README.md)（上游 README）。

## 手表端

见 [watch/README.md](watch/README.md)：目录结构、构建方式、传输协议、已知限制。

## AstroBox 插件

见 [astrobox-plugin/README.md](astrobox-plugin/README.md)：安装方式、权限与构建说明。插件下载：

- GitHub Release：https://github.com/tediandeguandian/lx-music-astrobox-plugin/releases/tag/v0.0.6
- 官网：https://shuwang.dpdns.org

插件提供在线搜歌、实时播放与直链下载；本地歌曲传输到手表、同步「我喜欢」等功能仍需使用手机端 APK。

## 构建

- **手机端**（`mobile/`）：按 React Native 工程构建（`npm install` → `android/gradlew assembleRelease`）。

  签名与依赖说明：
  - 发布签名 keystore 不入库（用 `keystore.properties` 或环境变量 `MYAPP_UPLOAD_*` 提供）。
  - `android/app/libs/xms-wearable-lib_1.4_release.aar` 是小米穿戴开放平台的 SDK，不在本仓库分发，请自行从开放平台下载后放到该目录。
  - `android/app/src/main/assets/index.android.bundle` 为构建时生成，不入库。

- **手表端**（`watch/`）：`npm install` → `npm test` → `npm run release`（仅 rw432 基线）或 `npm run release:profiles`（7 个机型各出一个 rpk，按 `watch/profiles/*.json` 物化）；需要 `sign/release/` 下的发行证书，证书不入库，且必须与手机端同源签名。
- **AstroBox 插件**（`astrobox-plugin/`）：`npm install` → `node scripts/build-web.mjs` → `node scripts/build.mjs --package`；需要设置 `COMPONENTIZE_JS` 指向支持 async WIT 的 ComponentizeJS 入口。详见 [astrobox-plugin/README.md](astrobox-plugin/README.md)。

仓库以源码为主，APK 与插件 abp 通过 GitHub Release 分发；`downloads/` 仅保存 AstroBox 资源清单引用的 4 个手表端 rpk。CI 打包流水线由单独的私有仓库维护，也不在本仓库内。

## 许可与致谢

- 本仓库沿用上游的 [Apache License 2.0](LICENSE)（见 `LICENSE` 与 `mobile/LICENSE`），手机端修改部分同样以 Apache-2.0 发布。
- 手机端基于 [lyswhut/lx-music-mobile](https://github.com/lyswhut/lx-music-mobile) 修改，感谢原作者。
- AstroBox 插件使用 AstroBox Plugin SDK，在线音源脚本来源见插件内说明。
- 手表端的分块传输思路与协议参考了 [MiBandBox](https://github.com/lkjhg10576/MiBandBox)。
- 本仓库与 LX Music 官方无关；不提供音乐内容，在线音源来自公开第三方音源脚本，音乐版权归原作者与平台所有。