# AstroBox 插件 · LX Music 伴侣

版本：**v0.0.6**（API Level 5）

安装后，手表端快应用 `com.tddgd.velalxmusic` 在连接 AstroBox 时，不依赖安卓手机 APK 也能使用在线音乐能力：

- 在线搜歌（支持酷我、网易云、酷狗、QQ 音乐、咪咕音乐等来源）
- 实时播放（手表直接拉取直链，不占手表存储）
- 下载歌曲到手表本地，并同步封面、歌词与歌词页模糊背景
- 在插件页面查看已连接手表、手表已有歌曲和切换音源偏好

手表端无需任何额外改动，插件通过 AstroBox Interconnect 收发快应用消息。

## 安装

1. 使用支持插件 API Level 5 的 AstroBox（2.3 及以上）。
2. 在 AstroBox 插件市场中安装「LX Music 伴侣」，或打开底部「插件」→ 插件页右上角「＋」→ 选择 `lx-music-astrobox-plugin-v0.0.6.abp` 安装。
3. 重启 AstroBox 并按提示授权。
4. 连接手表后打开手表端 LX Music 伴侣，即可在线搜歌、播放或下载。

> 读取手表已有歌曲前，需要先在手表上打开 LX Music 伴侣。

插件下载：https://github.com/tediandeguandian/lx-music-astrobox-plugin/releases/tag/v0.0.6

## 权限

- `device`：列出已连接的设备
- `register_interconnect_recv` / `interconnect`：收发快应用消息
- `socket.tcp`：访问在线音源接口与音频直链

## 目录结构

```
manifest.json          插件清单（API Level 5 / runtime component）
icon.png               插件图标
src/                   插件后端源码
web/                   Web 面板源码（打包时内联为单文件）
scripts/               构建脚本
wit/                   Component 模型接口定义
vendor/                内置音源脚本来源
```

## 构建

```bash
npm install
node scripts/build-web.mjs
node scripts/build.mjs --package
```

`scripts/build.mjs` 通过 `COMPONENTIZE_JS` 环境变量指定支持 async WIT 的 ComponentizeJS 入口；打包产物位于 `dist/lx-music-astrobox-plugin-v0.0.6.abp`。

## 功能范围

插件提供在线搜歌、实时播放与直链下载；本地歌曲传输到手表、同步「我喜欢」等功能仍需要手机端 APK。
