import { memo } from 'react'
import { StyleSheet, TouchableOpacity, View } from 'react-native'
import { useTheme } from '@/store/theme/hook'
import { useI18n } from '@/lang'
import { useNavActiveId } from '@/store/common/hook'
import { setNavActiveId } from '@/core/common'
import { Icon } from '@/components/common/Icon'
import Text from '@/components/common/Text'
import { createStyle } from '@/utils/tools'

/**
 * 底部菜单栏：第一项固定为「设备页」，其余为 LX Music 左侧栏（NAV_MENUS）的节选。
 * 与左侧抽屉共用同一套 navActiveId，切换即走 setNavActiveId。
 */
const TABS = [
  { id: 'nav_device', icon: 'music_time' },
  { id: 'nav_search', icon: 'search-2' },
  { id: 'nav_songlist', icon: 'album' },
  { id: 'nav_love', icon: 'love' },
  { id: 'nav_setting', icon: 'setting' },
] as const

export default memo(() => {
  const theme = useTheme()
  const t = useI18n()
  const activeId = useNavActiveId()

  return (
    <View style={{ ...styles.container, backgroundColor: theme['c-primary-background'], borderTopColor: theme['c-border-background'] }}>
      {TABS.map(tab => {
        const active = activeId === tab.id
        const color = active ? theme['c-primary-font'] : theme['c-font-label']
        return (
          <TouchableOpacity
            key={tab.id}
            style={styles.tab}
            activeOpacity={0.7}
            onPress={() => { setNavActiveId(tab.id) }}
          >
            <Icon name={tab.icon} size={17} color={color} />
            <Text style={{ ...styles.label, color }} size={10} numberOfLines={1}>{t(tab.id)}</Text>
          </TouchableOpacity>
        )
      })}
    </View>
  )
})

const styles = createStyle({
  container: {
    flexDirection: 'row',
    height: 50,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  tab: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  label: {
    marginTop: 2,
  },
})
