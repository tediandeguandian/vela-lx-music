/**
 * 手表机型外观目录：把小米穿戴 SDK 上报的设备名（Node.name，如「Redmi Watch 5」
 * 「红米手表 5」「o65」）匹配到对应机型图，供设备页左栏显示手表种类。
 *
 * 匹配规则沿用 MiBandBox 伴侣端（DeviceArtCatalog）的做法：
 * 规范化后「整名相等」优先，其次「包含别名」，同档内别名越长越优先。
 * 表图与机型别名来自 lkjhg10576/MiBandBox（android-companion/assets/device_art）。
 */
/* eslint-disable @typescript-eslint/no-var-requires */
import type { ImageSourcePropType } from 'react-native'

export interface WatchArt {
  key: string
  /** 机型展示名，例如 REDMI Watch 5 */
  displayName: string
  src: ImageSourcePropType
  aliases: string[]
}

export const WATCH_ARTS: WatchArt[] = [
  {
    key: 'redmi_watch_5',
    displayName: 'REDMI Watch 5',
    src: require('@/resources/images/watch/redmi_watch_5.webp') as ImageSourcePropType,
    aliases: [
      'REDMI Watch 5',
      '红米手表 5',
      'o65',
    ],
  },
  {
    key: 'redmi_watch_6',
    displayName: 'REDMI Watch 6',
    src: require('@/resources/images/watch/redmi_watch_6.webp') as ImageSourcePropType,
    aliases: [
      'REDMI Watch 6',
      '红米手表 6',
      'p65',
    ],
  },
  {
    key: 'redmi_watch_6_active',
    displayName: 'REDMI Watch 6 活力版',
    src: require('@/resources/images/watch/redmi_watch_6_active.webp') as ImageSourcePropType,
    aliases: [
      'REDMI Watch 6 活力版',
      'Redmi Watch 6 Active',
      '红米手表 6 活力版',
      'q65acn',
    ],
  },
  {
    key: 'redmi_watch_3',
    displayName: 'Redmi Watch 3',
    src: require('@/resources/images/watch/redmi_watch_3.webp') as ImageSourcePropType,
    aliases: [
      'Redmi Watch 3',
      '红米手表 3',
      'm65s',
    ],
  },
  {
    key: 'redmi_watch_3_youth',
    displayName: 'Redmi Watch 3 青春版',
    src: require('@/resources/images/watch/redmi_watch_3_youth.webp') as ImageSourcePropType,
    aliases: [
      'Redmi Watch 3 青春版',
      'Redmi Watch 3 Youth',
      'Redmi Watch 3 Lite',
      '红米手表 3 青春版',
      'm65ac',
    ],
  },
  {
    key: 'redmi_watch_4',
    displayName: 'Redmi Watch 4',
    src: require('@/resources/images/watch/redmi_watch_4.webp') as ImageSourcePropType,
    aliases: [
      'Redmi Watch 4',
      '红米手表 4',
      'n65',
    ],
  },
  {
    key: 'redmi_watch_2',
    displayName: 'Redmi 手表 2',
    src: require('@/resources/images/watch/redmi_watch_2.webp') as ImageSourcePropType,
    aliases: [
      'Redmi 手表 2',
      'Redmi Watch 2',
      '红米手表 2',
      'k65',
    ],
  },
  {
    key: 'redmi_watch_1',
    displayName: 'Redmi 手表',
    src: require('@/resources/images/watch/redmi_watch_1.webp') as ImageSourcePropType,
    aliases: [
      'Redmi 手表',
      'Redmi Watch',
      '红米手表',
      'v1',
    ],
  },
  {
    key: 'xiaomi_watch_5_esim',
    displayName: 'Xiaomi Watch 5 eSIM',
    src: require('@/resources/images/watch/xiaomi_watch_5_esim.webp') as ImageSourcePropType,
    aliases: [
      'Xiaomi Watch 5 eSIM',
      'Mi Watch 5 eSIM',
      '小米手表 5 eSIM',
      'Xiaomi Watch 5',
      '小米手表5',
      'o61lte',
    ],
  },
  {
    key: 'xiaomi_watch_6',
    displayName: 'Xiaomi Watch 6',
    src: require('@/resources/images/watch/xiaomi_watch_6.webp') as ImageSourcePropType,
    aliases: [
      'Xiaomi Watch 6',
      'Mi Watch 6',
      '小米手表 6',
      'q61',
    ],
  },
  {
    key: 'xiaomi_watch_color_2',
    displayName: 'Xiaomi Watch Color 2',
    src: require('@/resources/images/watch/xiaomi_watch_color_2.webp') as ImageSourcePropType,
    aliases: [
      'Xiaomi Watch Color 2',
      'Mi Watch Color 2',
      '小米手表 Color 2',
      'k63',
    ],
  },
  {
    key: 'xiaomi_watch_h1',
    displayName: 'Xiaomi Watch H1',
    src: require('@/resources/images/watch/xiaomi_watch_h1.webp') as ImageSourcePropType,
    aliases: [
      'Xiaomi Watch H1',
      'Mi Watch H1',
      '小米手表 H1',
      'n60',
    ],
  },
  {
    key: 'xiaomi_watch_s1_pro',
    displayName: 'Xiaomi Watch S1 Pro',
    src: require('@/resources/images/watch/xiaomi_watch_s1_pro.webp') as ImageSourcePropType,
    aliases: [
      'Xiaomi Watch S1 Pro',
      'Mi Watch S1 Pro',
      '小米手表 S1 Pro',
      'l61',
    ],
  },
  {
    key: 'xiaomi_watch_s1',
    displayName: 'Xiaomi Watch S1',
    src: require('@/resources/images/watch/xiaomi_watch_s1.webp') as ImageSourcePropType,
    aliases: [
      'Xiaomi Watch S1',
      'Mi Watch S1',
      '小米手表 S1',
      'k62',
    ],
  },
  {
    key: 'xiaomi_watch_s2_42',
    displayName: 'Xiaomi Watch S2 42mm',
    src: require('@/resources/images/watch/xiaomi_watch_s2_42.webp') as ImageSourcePropType,
    aliases: [
      'Xiaomi Watch S2 42mm',
      'Mi Watch S2 42mm',
      'Xiaomi Watch S2 42',
      '小米手表 S2 42mm',
      '小米手表S2 42',
      'm62a',
    ],
  },
  {
    key: 'xiaomi_watch_s2_46',
    displayName: 'Xiaomi Watch S2 46mm',
    src: require('@/resources/images/watch/xiaomi_watch_s2_46.webp') as ImageSourcePropType,
    aliases: [
      'Xiaomi Watch S2 46mm',
      'Mi Watch S2 46mm',
      'Xiaomi Watch S2 46',
      '小米手表 S2 46mm',
      '小米手表S2 46',
      'm62s',
    ],
  },
  {
    key: 'xiaomi_watch_s3_esim',
    displayName: 'Xiaomi Watch S3 eSIM（赛道版）',
    src: require('@/resources/images/watch/xiaomi_watch_s3_esim.webp') as ImageSourcePropType,
    aliases: [
      'Xiaomi Watch S3 eSIM',
      'Mi Watch S3 eSIM',
      'Xiaomi Watch S3 eSIM 赛道版',
      '小米手表 S3 eSIM',
      '小米手表S3eSIM 赛道版',
      'n62car',
    ],
  },
  {
    key: 'xiaomi_watch_s3_esim_green',
    displayName: 'Xiaomi Watch S3 eSIM（橄榄绿）',
    src: require('@/resources/images/watch/xiaomi_watch_s3_esim_green.webp') as ImageSourcePropType,
    aliases: [
      'Xiaomi Watch S3 eSIM 橄榄绿',
      'Xiaomi Watch S3 eSIM Green',
      '小米手表 S3 eSIM 橄榄绿',
      'n62cg',
    ],
  },
  {
    key: 'xiaomi_watch_s3',
    displayName: 'Xiaomi Watch S3',
    src: require('@/resources/images/watch/xiaomi_watch_s3.webp') as ImageSourcePropType,
    aliases: [
      'Xiaomi Watch S3',
      'Mi Watch S3',
      '小米手表 S3',
      'n62',
    ],
  },
  {
    key: 'xiaomi_watch_s4_41',
    displayName: 'Xiaomi Watch S4 41mm',
    src: require('@/resources/images/watch/xiaomi_watch_s4_41.webp') as ImageSourcePropType,
    aliases: [
      'Xiaomi Watch S4 41mm',
      'Mi Watch S4 41mm',
      'Xiaomi Watch S4 41',
      '小米手表 S4 41mm',
      '小米手表S4 41',
      'Xiaomi Watch S4',
      '小米手表S4',
      'o63',
    ],
  },
  {
    key: 'xiaomi_watch_s4_sport',
    displayName: 'Xiaomi Watch S4 Sport',
    src: require('@/resources/images/watch/xiaomi_watch_s4_sport.webp') as ImageSourcePropType,
    aliases: [
      'Xiaomi Watch S4 Sport',
      'Mi Watch S4 Sport',
      '小米手表 S4 Sport',
      'n62s',
    ],
  },
  {
    key: 'xiaomi_watch_s4_esim',
    displayName: 'Xiaomi Watch S4 eSIM（银色）',
    src: require('@/resources/images/watch/xiaomi_watch_s4_esim.webp') as ImageSourcePropType,
    aliases: [
      'Xiaomi Watch S4 eSIM',
      'Mi Watch S4 eSIM',
      '小米手表 S4 eSIM',
      'o62lte',
    ],
  },
  {
    key: 'xiaomi_watch_s4_esim_black',
    displayName: 'Xiaomi Watch S4 eSIM（黑色）',
    src: require('@/resources/images/watch/xiaomi_watch_s4_esim_black.webp') as ImageSourcePropType,
    aliases: [
      'Xiaomi Watch S4 eSIM 黑色',
      'Xiaomi Watch S4 eSIM Black',
      '小米手表 S4 eSIM 黑色',
      'o62m',
    ],
  },
  {
    key: 'xiaomi_watch_s5_46',
    displayName: 'Xiaomi Watch S5 46mm',
    src: require('@/resources/images/watch/xiaomi_watch_s5_46.webp') as ImageSourcePropType,
    aliases: [
      'Xiaomi Watch S5 46mm',
      'Mi Watch S5 46mm',
      'Xiaomi Watch S5 46',
      '小米手表 S5 46mm',
      '小米手表S5 46',
      'p62',
    ],
  },
  {
    key: 'xiaomi_watch_s5',
    displayName: 'Xiaomi Watch S5',
    src: require('@/resources/images/watch/xiaomi_watch_s5.webp') as ImageSourcePropType,
    aliases: [
      'Xiaomi Watch S5',
      'Mi Watch S5',
      '小米手表 S5',
      'q63',
    ],
  },
  {
    key: 'mi_watch_color',
    displayName: '小米手表 Color',
    src: require('@/resources/images/watch/mi_watch_color.webp') as ImageSourcePropType,
    aliases: [
      '小米手表 Color',
      'Xiaomi Watch Color',
      'Mi Watch Color',
      'ds',
    ],
  },
  {
    key: 'mi_watch_color_sport',
    displayName: '小米手表 Color 运动版',
    src: require('@/resources/images/watch/mi_watch_color_sport.webp') as ImageSourcePropType,
    aliases: [
      '小米手表 Color 运动版',
      'Xiaomi Watch Color Sport',
      'Xiaomi Watch Color Sports',
      'Mi Watch Color Sport',
      'sports',
    ],
  },
  {
    key: 'mi_watch',
    displayName: '小米手表',
    src: require('@/resources/images/watch/mi_watch.webp') as ImageSourcePropType,
    aliases: [
      '小米手表',
      'Mi Watch',
      'Xiaomi Watch',
      'mars',
    ],
  },
]

/** 设备名规范化：全角转半角、小写、去掉模拟器标记，只保留字母与数字（与 MiBandBox 一致） */
export const normalizeAlias = (raw: string): string =>
  raw.normalize('NFKC').toLowerCase().replace(/模拟|mock/g, '').replace(/[^\p{L}\p{N}]/gu, '')

const EXACT_SCORE = 10000
const CONTAINS_SCORE = 1000

const INDEX: Array<{ art: WatchArt, aliases: string[] }> = WATCH_ARTS.map(art => ({
  art,
  aliases: Array.from(new Set(art.aliases.map(normalizeAlias).filter(a => a.length > 0))),
}))

/** 按设备名匹配机型图；无匹配返回 null（调用方退化成通用手表示意） */
export const matchWatchArt = (deviceName?: string | null): WatchArt | null => {
  const name = normalizeAlias(deviceName ?? '')
  if (!name) return null
  let best: WatchArt | null = null
  let bestScore = -1
  for (const { art, aliases } of INDEX) {
    for (const alias of aliases) {
      const score = name === alias
        ? EXACT_SCORE + alias.length
        : name.includes(alias) ? CONTAINS_SCORE + alias.length : -1
      if (score > bestScore) {
        bestScore = score
        best = art
      }
    }
  }
  return best
}

/** 默认机型图：未连接、或设备名还没上报时先用它（项目目标机型 REDMI Watch 5） */
export const DEFAULT_WATCH_ART: WatchArt | null = matchWatchArt('REDMI Watch 5')
