const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config')

const defaultConfig = getDefaultConfig(__dirname)

// Linux 下 inotify 默认上限只有 8192，而 node_modules 里各原生模块构建后会生成
// android/build/**（上万个目录），Metro 逐个目录 fs.watch 会直接 ENOSPC。
// blockList 会被当作 metro-file-map 的 ignorePattern，从扫描与监听中彻底剔除。
const nativeBuildDirs = /node_modules[\\/][^\\/]+[\\/]android[\\/]build[\\/]/

const prevBlockList = defaultConfig.resolver.blockList
const blockList = [
  nativeBuildDirs,
  ...(Array.isArray(prevBlockList) ? prevBlockList : prevBlockList ? [prevBlockList] : []),
]

/**
 * Metro configuration
 * https://facebook.github.io/metro/docs/configuration
 *
 * @type {import('metro-config').MetroConfig}
 */
const config = {
  resolver: {
    blockList,
    extraNodeModules: {
      // crypto: require.resolve('react-native-quick-crypto'),
      // stream: require.resolve('stream-browserify'),
      buffer: require.resolve('@craftzdog/react-native-buffer'),
    },
  },
}

module.exports = mergeConfig(defaultConfig, config)
