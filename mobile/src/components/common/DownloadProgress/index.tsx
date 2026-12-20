import { useEffect, useState } from 'react'
import { StyleSheet, Text, View } from 'react-native'
import { subscribeExportProgress, type ExportProgress } from '@/core/download'
import { useI18n } from '@/lang'

export default () => {
  const t = useI18n()
  const [info, setInfo] = useState<ExportProgress | null>(null)

  useEffect(() => {
    return subscribeExportProgress(setInfo)
  }, [])

  if (!info) return null

  const percent = Math.max(0, Math.min(100, Math.round(info.progress * 100)))

  return (
    <View style={styles.container} pointerEvents="none">
      <View style={styles.row}>
        <Text style={styles.title} numberOfLines={1}>{t('download_ing_tip')}</Text>
        <Text style={styles.percent}>{percent}%</Text>
      </View>
      <Text style={styles.name} numberOfLines={1}>{info.name}</Text>
      <View style={styles.bar}>
        <View style={[styles.inner, { flex: percent }]} />
        <View style={{ flex: 100 - percent }} />
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  container: {
    position: 'absolute',
    left: 12,
    right: 12,
    bottom: 90,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 8,
    backgroundColor: 'rgba(0, 0, 0, 0.82)',
    elevation: 6,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  title: {
    flex: 1,
    fontSize: 13,
    color: '#fff',
  },
  percent: {
    marginLeft: 8,
    fontSize: 13,
    color: '#fff',
  },
  name: {
    marginTop: 2,
    fontSize: 11,
    color: 'rgba(255, 255, 255, 0.7)',
  },
  bar: {
    marginTop: 6,
    flexDirection: 'row',
    height: 3,
    borderRadius: 2,
    overflow: 'hidden',
    backgroundColor: 'rgba(255, 255, 255, 0.25)',
  },
  inner: {
    height: '100%',
    borderRadius: 2,
    backgroundColor: '#fff',
  },
})
