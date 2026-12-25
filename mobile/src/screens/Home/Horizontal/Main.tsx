import { useEffect, useMemo, useState } from 'react'
import Search from '../Views/Search'
import Device from '../Views/Device'
import SongList from '../Views/SongList'
import Mylist from '../Views/Mylist'
import Leaderboard from '../Views/Leaderboard'
import Setting from '../Views/Setting'
import commonState, { type InitState as CommonState } from '@/store/common/state'


const Main = () => {
  const [id, setId] = useState(commonState.navActiveId)

  useEffect(() => {
    const handleUpdate = (id: CommonState['navActiveId']) => {
      requestAnimationFrame(() => {
        setId(id)
      })
    }
    global.state_event.on('navActiveIdUpdated', handleUpdate)
    return () => {
      global.state_event.off('navActiveIdUpdated', handleUpdate)
    }
  }, [])

  const component = useMemo(() => {
    switch (id) {
      case 'nav_songlist': return <SongList />
      case 'nav_top': return <Leaderboard />
      case 'nav_love': return <Mylist />
      case 'nav_setting': return <Setting />
      // 设备页（手表同步）在横屏布局里也要接住：漏了它就会落到 default 变成搜索页，
      // 手机一转横屏就从「设备」跳去「搜索」，正是这个原因。
      case 'nav_device': return <Device />
      case 'nav_search':
      default: return <Search />
    }
  }, [id])

  return component
}


export default Main

