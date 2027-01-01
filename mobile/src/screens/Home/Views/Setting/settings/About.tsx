import { memo } from 'react'
import { View, TouchableOpacity } from 'react-native'

import Section from '../components/Section'

import { createStyle, openUrl } from '@/utils/tools'
import { useTheme } from '@/store/theme/hook'
import { useI18n } from '@/lang'
import Text from '@/components/common/Text'
import { showPactModal } from '@/core/common'
import { APP_GITHUB_URL, APP_WEBSITE_URL, APP_RELEASES_URL, APP_LICENSE_URL, APP_ISSUES_URL } from '@/config/constant'

const APP_GITCODE_URL = 'https://gitcode.com/shuwangmax/vela-lx-music'

export default memo(() => {
  const theme = useTheme()
  const t = useI18n()
  const openHomePage = () => {
    void openUrl(APP_WEBSITE_URL)
  }
  const openGithubPage = () => {
    void openUrl(APP_GITHUB_URL)
  }
  const openGitcodePage = () => {
    void openUrl(APP_GITCODE_URL)
  }
  const openIssuePage = () => {
    void openUrl(APP_ISSUES_URL)
  }
  const openGHReleasePage = () => {
    void openUrl(APP_RELEASES_URL)
  }
  const openPactModal = () => {
    showPactModal()
  }
  const openPartPage = () => {
    void openUrl(APP_LICENSE_URL)
  }

  const textLinkStyle = {
    ...styles.text,
    textDecorationLine: 'underline',
    color: theme['c-primary-font'],
  } as const

  return (
    <Section title={t('setting_about')}>
      <View style={styles.part}>
        <Text style={styles.text}>LX Music 伴侣（手机端）是配合手表端使用的免费开源软件：把音乐、专辑封面与歌词传到手表本地离线播放，同时也保留了 LX Music 的在线搜索与播放能力。</Text>
      </View>
      <View style={styles.part}>
        <Text style={styles.text}>官网：</Text>
        <TouchableOpacity onPress={openHomePage}>
          <Text style={textLinkStyle}>{APP_WEBSITE_URL}</Text>
        </TouchableOpacity>
      </View>
      <View style={styles.part}>
        <Text style={styles.text}>开源地址：</Text>
        <TouchableOpacity onPress={openGithubPage}>
          <Text style={textLinkStyle}>{APP_GITHUB_URL}</Text>
        </TouchableOpacity>
      </View>
      <View style={styles.part}>
        <Text style={styles.text}>GitCode 镜像：</Text>
        <TouchableOpacity onPress={openGitcodePage}>
          <Text style={textLinkStyle}>{APP_GITCODE_URL}</Text>
        </TouchableOpacity>
      </View>
      <View style={styles.part}>
        <Text style={styles.text}>发布页：</Text>
        <TouchableOpacity onPress={openGHReleasePage}>
          <Text style={textLinkStyle}>GitHub Releases</Text>
        </TouchableOpacity>
      </View>
      <View style={styles.part}>
        <Text style={styles.text}>遇到问题或有建议，欢迎到 GitHub </Text>
        <TouchableOpacity onPress={openIssuePage}>
          <Text style={textLinkStyle}>提交 Issue</Text>
        </TouchableOpacity>
        <Text style={styles.text}>。</Text>
      </View>
      <View style={styles.part}>
        <Text style={styles.text}>本项目基于 <Text style={styles.boldText}>LX Music（lx-music-mobile，作者：落雪无痕）</Text> 修改而来，感谢原作者；手表端的界面与传输方案参考了 <Text style={styles.boldText}>MiBandBox</Text> 项目。项目遵循 Apache-2.0 许可协议。</Text>
      </View>
      <View style={styles.part}>
        <Text style={styles.text}>本项目是第三方开源项目，与小米、Redmi 官方无隶属或合作关系，相关商标归各自权利人所有。</Text>
      </View>
      <View style={styles.part}>
        <Text style={styles.text}>项目纯属学习与研究之用，完全免费，不包含任何广告或付费内容。</Text>
      </View>
      <View style={styles.part}>
        <Text style={styles.text}>你已签署本软件的</Text>
        <TouchableOpacity onPress={openPactModal}><Text style={styles.text} color={theme['c-primary-font']}>许可协议</Text></TouchableOpacity>
        <Text style={styles.text}>，协议的在线版本在</Text>
        <TouchableOpacity onPress={openPartPage}><Text style={textLinkStyle}>这里</Text></TouchableOpacity>
        <Text style={styles.text}>。</Text>
      </View>
      <View style={styles.part}>
        <Text style={styles.boldText}>更新日志（0.0.6-beta1）</Text>
      </View>
      <View style={styles.part}>
        <Text style={styles.text}>· 手表端新增播放队列、顺序/单曲循环/随机播放（上一首左侧图标切换状态），支持手势左右切歌、上下调音量</Text>
      </View>
      <View style={styles.part}>
        <Text style={styles.text}>· 新增睡眠定时（15/30/60 分钟）、息屏继续播放；支持多首下载排队与进度提示</Text>
      </View>
      <View style={styles.part}>
        <Text style={styles.text}>· 搜索支持音源筛选、历史记录与最近搜索；歌词支持 ±0.5 秒偏移、翻译开关、标准/大字两档字号与长句折行</Text>
      </View>
      <View style={styles.part}>
        <Text style={styles.text}>· 设备页新增「选择本地音乐」多选批量发送、按缺封面/缺歌词/歌手筛选、批量补全封面/背景/歌词；连接手机打开手表端应用时自动补同步缺失的模糊背景</Text>
      </View>
      <View style={styles.part}>
        <Text style={styles.text}>· 手表端音量页新增输出增益条（-30 dB ~ 0 dB），已改为通过系统媒体音量实际生效并持久保存</Text>
      </View>
      <View style={styles.part}>
        <Text style={styles.text}>· 手表端歌词页右上角新增「设置」按钮：可调歌词提前/延后 0.5 秒，并支持开关「歌词页强制亮屏」</Text>
      </View>
      <View style={styles.part}>
        <Text style={styles.text}>· 手表端移除诊断页，优化播放与连接稳定性</Text>
      </View>
      <View style={styles.part}>
        <Text style={styles.text}>By: </Text>
        <Text style={styles.text}>tddgd</Text>
      </View>
    </Section>
  )
})

const styles = createStyle({
  part: {
    marginLeft: 15,
    marginRight: 15,
    marginBottom: 10,
    flexDirection: 'row',
    flexWrap: 'wrap',
  },
  text: {
    fontSize: 14,
    textAlignVertical: 'bottom',
  },
  boldText: {
    fontSize: 14,
    fontWeight: 'bold',
    textAlignVertical: 'bottom',
  },
  throughText: {
    fontSize: 14,
    textDecorationLine: 'line-through',
    textAlignVertical: 'bottom',
  },
  btn: {
    flexDirection: 'row',
  },
})
