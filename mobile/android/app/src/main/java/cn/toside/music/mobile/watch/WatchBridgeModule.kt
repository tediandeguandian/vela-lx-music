package cn.toside.music.mobile.watch

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.database.Cursor
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.PorterDuff
import android.graphics.PorterDuffColorFilter
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.provider.OpenableColumns
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.util.Base64
import android.util.Log
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.BaseActivityEventListener
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import kotlin.math.min

/**
 * 手机端 → 手表端（LX音乐 Vela 快应用）的桥。
 *
 * 协议与 lx-watch/src/utils/protocol.js 一一对应：
 *   { app: 'lx-watch', v: 1, type: 'list' | 'song' | 'chunk' | 'end' | 'remove' | 'ping' ... }
 * 文本 JSON 经小米穿戴 SDK 的 MessageApi.sendMessage(nodeId, byte[]) 下发；
 * 手表回包经 addListener 的 onMessageReceived 进入 onIncoming()。
 *
 * 所有阻塞操作（SDK Task 等待、文件下载、逐块停等）都在单线程 worker 上执行，
 * 不占用 RN 主线程/JS 线程。事件：
 *   WatchConnection   { state: 'connected' | 'disconnected' | 'connecting', name, message }
 *   WatchSendProgress { id, phase: 'download' | 'send' | 'done' | 'error', percent, received, size, error }
 */
class WatchBridgeModule(private val reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    companion object {
        private const val TAG = "LXWatchBridge"
        private const val APP_ID = "lx-watch"
        private const val VERSION = 1
        // 20KB/块，base64 后约 27.4KB 一帧：照抄小米运动健康 App 音乐导入的节奏
        private const val CHUNK_RAW = 20480
        // 滑窗流水线：最多 8 块在途（不逐块停等，手表端 protocol.js 的 WINDOW 与此一致）。
        // 参照小米运动健康 L1 传输层（对端窗口默认 4，最大 32）+ 用户允许手表内存到 ~2MB，
        // 从 6 提到 8：多两块在途减少一次往返等待，手表端双缓冲同步放到 2×160KB。
        private const val WINDOW = 8
        // 进度刻度（两端共用）：0~15 手机下载音频，15~24 封面/模糊背景/歌词，24~100 音频发送
        private const val ASSET_PCT_START = 15
        private const val ASSET_PCT_END = 24
        private const val AUDIO_PCT_START = 24
        // SDK 侧在途消息上限：只比窗口多两块，别让 BLE 桥里压着几百 KB。
        // 队列堆太深（以前是 14 块 = 378KB）时，ack 会在手表消化完一大段后成批回来，
        // 表现就是「卡一会儿、猛推一段」再循环；浅队列让 ack 连续往回走。
        private const val SEND_QUEUE_LIMIT = WINDOW + 2
        // 连续这么久没有任何 ack 进度就当链路卡住，回退到已确认位置重发。
        // 手表端每 2 块才回一次累计 ack，而且落盘时整段 JS 线程都被占住，
        // 阈值给到 20 秒：宁可等，也别误判卡住后整窗重发（重发会把速度拖到 4KB/s 量级）。
        private const val STALL_MS = 20000L
        // 很久没收到手表回包：重新拉起一次手表快应用（唤醒），再宽限一会儿；仍是掉线则显示「已断开连接，可能重启」
        private const val REWAKE_AFTER_MS = 8000L
        private const val REWAKE_GRACE_MS = 8000L
        private const val REWAKE_COOLDOWN_MS = 15000L
        // 分块发送期间：这么久没收到任何回包就 ping 一下，探测手表是否已断开/重启
        private const val IDLE_PROBE_MS = 20000L
        private const val PROBE_TIMEOUT_MS = 20000L
        // 空闲（没在发歌）：不发 ping、不扰动手表和蓝牙，只按这个间隔查一次系统连接态
        private const val IDLE_LINK_CHECK_MS = 60000L
        private const val MSG_DISCONNECTED_REBOOT = "已断开连接，可能重启"
        private const val PICK_DONE = -2
        private const val PICK_ERR = -3
        // 调试开关：打开后发送完成会带一条“块数/耗时/平均速率”的进度事件
        private const val DEBUG_SPEED = true
        private const val MAX_FILE = 32 * 1024 * 1024
        private const val ALLOWED_EXT = "mp3,flac,m4a,aac,wav,ogg,ape"
        private const val MAX_RETRY = 2
        // 手表端快应用被系统重启/回收后，内存里的传输任务没了（盘上文件还在）：
        // 它会对每块都回 err no_song。这时不能判整首失败，重新握一次手让它量盘上长度接着传。
        // 允许 3 次（真机一次重启 + 一次被系统挂起足够），超过才真的报错。
        private const val MAX_REHANDSHAKE = 3
        // 重新握手的等待：手表快应用刚被拉起时还在初始化，给足时间
        private const val REHANDSHAKE_TIMEOUT_MS = 10000L
        // 通知刷新节流：进度事件每 250ms 一次，没必要每次都打通知
        private const val NOTIFY_MIN_GAP_MS = 800L
        // 后台保活开关存在 SharedPreferences，跨进程重启后仍然生效
        private const val PREF_NAME = "lxm_watch_bridge"
        private const val KEY_KEEPALIVE = "keepalive_enabled"
        // 上次连上的手表名（Node.name）：断开或重启后仍能显示机型外观
        private const val KEY_NODE_NAME = "last_node_name"
        // 手表端存储查询超时（手表要读文件系统统计，给足时间）
        private const val INFO_TIMEOUT_MS = 2500L
        // 选择本地音频的 requestCode（ACTION_OPEN_DOCUMENT）
        private const val PICK_AUDIO_REQUEST = 0x1A31
    }

    private val worker = Executors.newSingleThreadExecutor { r ->
        Thread(r, "lx-watch-bridge").apply { isDaemon = true }
    }
    /**
     * 旁路小消息专用线程：搜索/取直链/探活回包（online_*，≤12KB）都走这里。
     * 本地音乐分块传歌（sendSong）会长时间占着 worker，旁路回包要是排在它后面，
     * 手表表现就是「明明连着、传歌时搜歌没反应」，所以旁路不与传歌共用同一个等待队列。
     */
    private val controlWorker = Executors.newSingleThreadExecutor { r ->
        Thread(r, "lx-watch-control").apply { isDaemon = true }
    }
    /** 封面模糊图（要下载+压缩，可能慢几秒）独立线程：既不挡旁路消息，也不排在传歌后面 */
    private val assetWorker = Executors.newSingleThreadExecutor { r ->
        Thread(r, "lx-watch-asset").apply { isDaemon = true }
    }
    private val main = Handler(Looper.getMainLooper())

    @Volatile private var nodeId: String? = null
    @Volatile private var nodeName: String? = null
    @Volatile private var connected = false
    /** 最近一次收到手表回包（任何 lx-watch 消息）的时间 */
    @Volatile private var lastIncomingAt = System.currentTimeMillis()
    /** 最近一次主动拉起手表快应用的时间（限流用） */
    @Volatile private var lastWakeAt = 0L
    /** 空闲心跳状态（看门狗线程读写） */
    @Volatile private var probeAt = 0L
    @Volatile private var probeWoken = false
    /** 看门狗等待锁：有回包/状态变化时 notify 立刻醒来，其余时间休眠不轮询 */
    private val watchdogLock = Object()
    /** 上一次空闲连接巡检时间 */
    @Volatile private var idleLinkCheckedAt = 0L

    private val prefs by lazy { reactContext.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE) }
    /** 后台保活开关：打开后不管有没有连上手表，都常驻前台服务 */
    @Volatile private var keepAliveEnabled = false
    /** 当前正在发的歌（断开/失败时要给手表发 abort，别让它卡在同步界面） */
    @Volatile private var activeSendId: String? = null
    /** 正在等系统文件选择器结果的 Promise */
    @Volatile private var pickPromise: Promise? = null

    /** 系统文件选择器回调：把选中的音频转成 { uri, name, size, ext } 列表 */
    private val pickListener = object : BaseActivityEventListener() {
        override fun onActivityResult(activity: Activity, requestCode: Int, resultCode: Int, data: Intent?) {
            if (requestCode != PICK_AUDIO_REQUEST) return
            val promise = pickPromise ?: return
            pickPromise = null
            if (resultCode != Activity.RESULT_OK || data == null) {
                promise.resolve("[]")
                return
            }
            try {
                val uris = ArrayList<Uri>()
                val clip = data.clipData
                if (clip != null) {
                    for (i in 0 until clip.itemCount) {
                        clip.getItemAt(i)?.uri?.let { uris.add(it) }
                    }
                } else {
                    data.data?.let { uris.add(it) }
                }
                val list = JSONArray()
                uris.forEach { uri ->
                    // 尽量拿到长期读权限，后面断点续传还能重新打开这个文件
                    try {
                        reactContext.contentResolver.takePersistableUriPermission(
                            uri, Intent.FLAG_GRANT_READ_URI_PERMISSION
                        )
                    } catch (_: Throwable) {
                    }
                    val name = queryDisplayName(uri)
                    list.put(JSONObject().apply {
                        put("uri", uri.toString())
                        put("name", name)
                        put("size", querySize(uri))
                        put("ext", resolveExt(null, name))
                    })
                }
                promise.resolve(list.toString())
            } catch (e: Throwable) {
                promise.reject("pick_failed", e.message ?: "读取所选文件失败", e)
            }
        }
    }

    override fun initialize() {
        super.initialize()
        keepAliveEnabled = try {
            prefs.getBoolean(KEY_KEEPALIVE, false)
        } catch (_: Throwable) {
            false
        }
        if (nodeName.isNullOrEmpty()) {
            nodeName = try { prefs.getString(KEY_NODE_NAME, null) } catch (_: Throwable) { null }
        }
        reactContext.addActivityEventListener(pickListener)
        startWatchdog()
        // 上次退出时开关是开的：App 一起来就把服务挂上，不用等连接手表
        if (keepAliveEnabled) startKeepAliveNow(
            "LX音乐 · 手表保活",
            "后台保持运行，连接手表后可直接同步"
        )
    }

    private class Waiter(val match: (JSONObject) -> Boolean) {
        @Volatile var result: JSONObject? = null
        @Volatile var done = false
    }

    private val lock = Object()
    private val waiters = ArrayList<Waiter>()

    /** 发送期间的确认状态（手表回的 ack/nack/err 都先喂给它，不占 waiter） */
    private class ChunkTracker(val id: String, val total: Int) {
        val lock = Object()
        @Volatile var next = 0
        @Volatile var acked = 0
        @Volatile var errCode: String? = null
        @Volatile var lastProgressAt = System.currentTimeMillis()
        /** 正在重新握手（手表端重启后重新发 song）：这段时间里的块级 err/no_song 一律忽略，
         *  只等 song_ack，避免把上一轮在途块的回包当成握手结果。 */
        @Volatile var awaitHandshake = false
        @Volatile var handshakeAck: JSONObject? = null
        /** 本轮卡住后是否已经重新拉起过手表 app */
        @Volatile var rewoken = false
        /** 每块发出时刻，用来算 ack 往返 */
        val sendAt = LongArray(total.coerceIn(1, 65536))
        /** ack 往返采样（环形） */
        val rtts = LongArray(1024)
        var rttN = 0

        fun noteSent(seq: Int, at: Long) {
            synchronized(lock) { if (seq in sendAt.indices) sendAt[seq] = at }
        }

        fun rttSummary(): String {
            synchronized(lock) {
                if (rttN == 0) return "rtt=n/a"
                val n = rttN.coerceAtMost(rtts.size)
                val arr = LongArray(n)
                for (i in 0 until n) arr[i] = rtts[(rttN - 1 - i) % rtts.size]
                arr.sort()
                val p = { q: Double -> arr[((n - 1) * q).toInt()] }
                val avg = arr.sum() / n
                return "rtt(ms) avg=$avg p50=${p(0.5)} p90=${p(0.9)} max=${arr[n - 1]} n=$n"
            }
        }

        fun onEvent(o: JSONObject) {
            synchronized(lock) {
                when (o.optString("type")) {
                    "ack" -> {
                        val s = o.optInt("seq", -1)
                        if (s >= 0 && s + 1 > acked) {
                            val now = System.currentTimeMillis()
                            if (s in sendAt.indices && sendAt[s] > 0) {
                                rtts[rttN % rtts.size] = now - sendAt[s]
                                rttN++
                            }
                            acked = min(total, s + 1)
                            lastProgressAt = now
                        }
                    }
                    "nack" -> {
                        val s = o.optInt("seq", -1)
                        if (s >= 0 && s < next) next = s.coerceAtLeast(acked)
                        lastProgressAt = System.currentTimeMillis()
                    }
                    "err" -> {
                        val code = o.optString("code", "err")
                        // 握手中：手表还不认识这个任务时对在途块回的就是 no_song，
                        // 这不是新错误，等 song_ack 就行；其余错误（no_space 等）照常中断
                        if (!awaitHandshake || code != "no_song") errCode = code
                        lock.notifyAll()
                    }
                    "song_ack" -> {
                        if (awaitHandshake) {
                            handshakeAck = o
                            lock.notifyAll()
                        }
                    }
                    // 手表端点了「取消同步」：等同一次失败，让发送循环立刻收手
                    "aborted" -> errCode = "canceled"
                }
                lock.notifyAll()
            }
        }
    }

    @Volatile private var chunkTracker: ChunkTracker? = null

    override fun getName(): String = "WatchBridge"

    // ------------------------------------------------------------------
    // 入站消息分发（SDK 回调线程）
    // ------------------------------------------------------------------
    private fun onIncoming(payload: ByteArray) {
        val text = String(payload, Charsets.UTF_8)
        val json = try {
            JSONObject(text)
        } catch (_: Throwable) {
            null
        }
        if (json != null && json.optString("app") == APP_ID) {
            lastIncomingAt = System.currentTimeMillis()
            kickWatchdog()
            // 块级别回执走滑窗追踪器，避免 ack 洪峰里误配给某个 waiter
            val tr = chunkTracker
            val tp = json.optString("type")
            if (tr != null && json.optString("id") == tr.id &&
                (tp == "ack" || tp == "nack" || tp == "err" || tp == "aborted" ||
                    (tp == "song_ack" && tr.awaitHandshake))
            ) {
                tr.onEvent(json)
                emit("WatchIncoming", text)
                return
            }
            synchronized(lock) {
                val it = waiters.iterator()
                while (it.hasNext()) {
                    val w = it.next()
                    if (!w.done && w.match(json)) {
                        w.result = json
                        w.done = true
                        it.remove()
                        lock.notifyAll()
                        break
                    }
                }
            }
        }
        emit("WatchIncoming", text)
    }

    private fun addWaiter(match: (JSONObject) -> Boolean): Waiter {
        val w = Waiter(match)
        synchronized(lock) { waiters.add(w) }
        return w
    }

    private fun cancelWaiter(w: Waiter) {
        synchronized(lock) { waiters.remove(w) }
    }

    /**
     * 等手表回包。等不到时：
     *   1) 连接已断（query 不到）→ 标记断开并提示「已断开连接，可能重启」；
     *   2) 连接还在 → 重新拉起一次手表快应用（可能被系统挂起/重启后停在了表盘），再多等 REWAKE_GRACE_MS；
     *   3) 仍无回包再查一次连接，断了同样给出「已断开连接，可能重启」。
     */
    private fun awaitWaiter(w: Waiter, timeoutMs: Long): JSONObject? {
        val started = System.currentTimeMillis()
        var deadline = started + timeoutMs
        var rewoken = false
        while (true) {
            var timedOut = false
            synchronized(lock) {
                if (w.done) return w.result
                val now = System.currentTimeMillis()
                val left = deadline - now
                if (left <= 0) {
                    timedOut = true
                } else {
                    // 还没到唤醒点时，把「唤醒点」当作分段等待的边界
                    val wakeAt = started + REWAKE_AFTER_MS
                    val step = if (!rewoken && wakeAt > now) min(left, wakeAt - now) else left
                    try {
                        lock.wait(step)
                    } catch (_: InterruptedException) {
                        Thread.currentThread().interrupt()
                        return null
                    }
                    if (w.done) return w.result
                }
            }
            if (timedOut) {
                if (!rewoken) {
                    rewoken = true
                    if (!stillConnected()) {
                        markDisconnectedPossiblyReboot()
                        return null
                    }
                    wakeWatchAppOnce("no-reply")
                    deadline = System.currentTimeMillis() + REWAKE_GRACE_MS
                    continue
                }
                if (!stillConnected()) markDisconnectedPossiblyReboot()
                return null
            }
            // 等待中途到达唤醒点仍无回包：拉起一次手表 app 后继续等到原 deadline
            if (!rewoken && System.currentTimeMillis() - started >= REWAKE_AFTER_MS) {
                rewoken = true
                if (!stillConnected()) {
                    markDisconnectedPossiblyReboot()
                    return null
                }
                wakeWatchAppOnce("slow-reply")
            }
        }
    }

    private fun emit(name: String, source: Any) {
        try {
            val payload = when (source) {
                is ReadableMap -> {
                    val m = Arguments.createMap()
                    m.putString("json", source.toString())
                    m
                }
                else -> {
                    val m = Arguments.createMap()
                    m.putString("raw", source.toString())
                    m
                }
            }
            main.post {
                try {
                    reactContext.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java).emit(name, payload)
                } catch (_: Throwable) {
                }
            }
        } catch (_: Throwable) {
        }
    }

    private fun emitJson(name: String, obj: JSONObject) {
        try {
            val m = Arguments.createMap()
            val it = obj.keys()
            while (it.hasNext()) {
                val k = it.next()
                when (val v = obj.opt(k)) {
                    is Boolean -> m.putBoolean(k, v)
                    is Int -> m.putInt(k, v)
                    is Long -> m.putDouble(k, v.toDouble())
                    is Double -> m.putDouble(k, v)
                    is JSONObject, is JSONArray -> m.putString(k, v.toString())
                    null -> m.putNull(k)
                    else -> m.putString(k, v.toString())
                }
            }
            main.post {
                try {
                    reactContext.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java).emit(name, m)
                } catch (_: Throwable) {
                }
            }
        } catch (_: Throwable) {
        }
    }

    @Volatile private var asyncSendFailures = 0

    private fun sendRaw(obj: JSONObject) {
        val id = nodeId ?: throw WearSdkException("not_connected", "手表未连接")
        WearSdk.sendMessage(reactContext, id, obj.toString().toByteArray(Charsets.UTF_8))
    }

    /**
     * 分块专用：不阻塞等 SDK 回调，直接把消息塞进发送队列。
     * 失败时返回 false，调用方回退到阻塞发送，保证不会静默丢块。
     */
    private fun sendRawAsync(obj: JSONObject): Boolean {
        val id = nodeId ?: throw WearSdkException("not_connected", "手表未连接")
        val bytes = obj.toString().toByteArray(Charsets.UTF_8)
        return WearSdk.sendMessageAsync(reactContext, id, bytes) { success ->
            if (!success) asyncSendFailures++
        }
    }

    /**
     * 手表端传输任务丢了（快应用被系统重启/回收，内存里的 S.current 没了）之后重新握手：
     * 再发一条 song，手表会量盘上已有长度并回 song_ack{offset, seq}（断点位置），
     * 或 complete=true（盘上其实已经完整）。
     *
     * 不能走 exchange 的 waiter：这段时间在途的块还会被手表回 err no_song，
     * 靠 tracker.awaitHandshake 把这些 no_song 过滤掉，只认 song_ack。
     */
    private fun rehandshake(t: ChunkTracker, frame: JSONObject, id: String): JSONObject? {
        synchronized(t.lock) {
            t.awaitHandshake = true
            t.handshakeAck = null
            t.errCode = null
        }
        try {
            sendRaw(frame)
            val until = System.currentTimeMillis() + REHANDSHAKE_TIMEOUT_MS
            synchronized(t.lock) {
                while (t.handshakeAck == null) {
                    val left = until - System.currentTimeMillis()
                    if (left <= 0) break
                    try {
                        t.lock.wait(min(left, 200L))
                    } catch (_: InterruptedException) {
                        Thread.currentThread().interrupt()
                        break
                    }
                }
                return t.handshakeAck
            }
        } finally {
            synchronized(t.lock) {
                t.awaitHandshake = false
                t.handshakeAck = null
            }
        }
    }

    /**
     * 取下一个可以发的块号（WINDOW=1 时就是停等式：没确认就不发下一块）：
     *   >=0 正常块号；PICK_DONE 全部确认完；PICK_ERR 手表报错；-1 窗口满（调用方稍等再试）
     */
    private fun pickSeq(t: ChunkTracker): Int = synchronized(t.lock) {
        if (t.errCode != null) return PICK_ERR
        if (t.acked >= t.total) return PICK_DONE
        // next 已经追到末尾但还没全部确认：说明尾巴上有块丢了，等 ack 超时后回退重发，
        // 不能把 total 当成块号发出去（会算出负的读取长度直接崩）
        if (t.next >= t.total || t.next - t.acked >= WINDOW) {
            try {
                t.lock.wait(150)
            } catch (_: InterruptedException) {
            }
            return -1
        }
        val s = t.next
        t.next++
        s
    }

    private fun base(type: String) = JSONObject().apply {
        put("app", APP_ID)
        put("v", VERSION)
        put("type", type)
    }

    private fun reject(p: Promise, e: Throwable) {
        if (e is WearSdkException) p.reject(e.code, e.message) else p.reject("watch_error", e.message ?: "未知错误")
    }

    private fun run(p: Promise, block: () -> Any?) {
        worker.execute {
            try {
                p.resolve(block())
            } catch (e: Throwable) {
                reject(p, e)
            }
        }
    }

    private fun runControl(p: Promise, block: () -> Any?) {
        controlWorker.execute {
            try {
                p.resolve(block())
            } catch (e: Throwable) {
                reject(p, e)
            }
        }
    }

    private fun runAsset(p: Promise, block: () -> Any?) {
        assetWorker.execute {
            try {
                p.resolve(block())
            } catch (e: Throwable) {
                reject(p, e)
            }
        }
    }

    // ------------------------------------------------------------------
    // 对外 API
    // ------------------------------------------------------------------

    @ReactMethod
    fun getStatus(promise: Promise) {
        // 本地状态直读：不排进 worker，避免被手表往返（list/info）堵在前面
        try {
            val m = Arguments.createMap()
            m.putBoolean("sdk", WearSdk.isSdkPresent())
            m.putBoolean("host", WearSdk.isHostInstalled(reactContext))
            m.putBoolean("connected", connected && nodeId != null)
            m.putString("name", nodeName ?: "")
            m.putString("nodeId", nodeId ?: "")
            promise.resolve(m)
            if (!connected && nodeId != null) worker.execute { restoreConnectedIfAlive() }
        } catch (e: Throwable) {
            reject(promise, e)
        }
    }

    /** 后台保活状态：前台服务是否在跑、是否已加入电池优化白名单 */
    @ReactMethod
    fun getKeepAliveInfo(promise: Promise) {
        // 同上：只读 SharedPreferences 和服务状态，必须随时能立刻回，不受连接状态与手表往返影响
        try {
            val m = Arguments.createMap()
            m.putBoolean("service", WatchKeepAliveService.isRunning())
            m.putBoolean("ignoringBattery", isIgnoringBatteryOptimizations())
            m.putBoolean("enabled", keepAliveEnabled)
            m.putBoolean("connected", connected)
            promise.resolve(m)
        } catch (e: Throwable) {
            reject(promise, e)
        }
    }

    /**
     * 后台保活开关：不连手表也能开着。
     * 不走 worker 线程：worker 是单线程，连接/传输/手表查询这些会阻塞好几秒的任务都排在它上面，
     * 开关任务排到后面就一直不 resolve，界面上的开关表现为「点了没反应/打不开」。
     * 这里只改内存开关 + 写 SharedPreferences + 启停前台服务，都是瞬时操作，直接在当前线程做完。
     */
    @ReactMethod
    fun setKeepAlive(enabled: Boolean, promise: Promise) {
        try {
            keepAliveEnabled = enabled
            try {
                prefs.edit().putBoolean(KEY_KEEPALIVE, enabled).apply()
            } catch (_: Throwable) {
            }
            // 正在传输时就算关了开关也先让服务把这次传完，finally 里会按开关收尾
            if (enabled) startKeepAlive()
            else if (activeSendId == null) WatchKeepAliveService.stop(reactContext)
            promise.resolve(enabled)
        } catch (e: Throwable) {
            reject(promise, e)
        }
    }

    /** 手机端取消当前发送：给手表发 abort，并让本地发送循环立刻退出 */
    @ReactMethod
    fun cancelSend(promise: Promise) {
        try {
            val id = activeSendId
            val t = chunkTracker
            if (t != null) {
                synchronized(t.lock) {
                    t.errCode = "canceled"
                    t.lock.notifyAll()
                }
            }
            // 不发 abort 的话手表会留着半截文件并停在同步界面
            if (id != null) Thread { sendAbort(id) }.start()
            promise.resolve(true)
        } catch (e: Throwable) {
            reject(promise, e)
        }
    }

    /** 手表存储空间：手表读 @system.device 的总量/可用量并回包 */
    @ReactMethod
    fun getWatchStorage(promise: Promise) {
        run(promise) {
            requireConnected()
            val res = exchange(
                base("info"),
                { it.optString("type") == "info_result" || (it.optString("type") == "err" && it.optString("id") == "info") },
                INFO_TIMEOUT_MS
            )
            if (res.optString("type") == "err") {
                throw WearSdkException(res.optString("code", "err"), "手表没有返回存储信息")
            }
            res.toString()
        }
    }

    /** 请求加入电池优化白名单（小米/HyperOS 还需要手动把省电策略设为「无限制」） */
    @ReactMethod
    fun requestIgnoreBatteryOptimizations(promise: Promise) {
        run(promise) {
            if (isIgnoringBatteryOptimizations()) return@run true
            try {
                val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS)
                intent.data = Uri.parse("package:${reactContext.packageName}")
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                reactContext.startActivity(intent)
                true
            } catch (_: Throwable) {
                val fallback = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
                fallback.data = Uri.parse("package:${reactContext.packageName}")
                fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                try {
                    reactContext.startActivity(fallback)
                    true
                } catch (_: Throwable) {
                    throw WearSdkException("no_settings", "打不开系统设置，请手动到「设置-应用-LX音乐」允许后台运行")
                }
            }
        }
    }

    private fun isIgnoringBatteryOptimizations(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true
        return try {
            val pm = reactContext.getSystemService(Context.POWER_SERVICE) as PowerManager
            pm.isIgnoringBatteryOptimizations(reactContext.packageName)
        } catch (_: Throwable) {
            false
        }
    }

    @ReactMethod
    fun connect(promise: Promise) {
        run(promise) {
            if (connected && nodeId != null) {
                // 已连接：确保保活服务在跑（例如上次被系统回收过）
                startKeepAlive()
                return@run JSONObject().apply { put("connected", true); put("name", nodeName ?: ""); put("nodeId", nodeId ?: "") }.toString()
            }
            emitJson("WatchConnection", JSONObject().apply { put("state", "connecting") })
            if (!WearSdk.isSdkPresent()) throw WearSdkException("sdk_unavailable", "安装包未内置小米穿戴 SDK")
            if (!WearSdk.isHostInstalled(reactContext)) throw WearSdkException("app_not_installed", "未安装小米运动健康，无法连接手表")

            // 这两个回调在穿戴服务重绑/BLE 抖动时会误报，统一走 onLinkDown 核实
            WearSdk.registerServiceListener(reactContext, {
                worker.execute { onLinkDown("穿戴服务已断开") }
            }, {
                worker.execute { onLinkDown("穿戴服务已断开") }
            })

            try {
                val node = WearSdk.connectedNode(reactContext)
                nodeId = node.id
                nodeName = node.name
                if (node.name.isNotEmpty()) prefs.edit().putString(KEY_NODE_NAME, node.name).apply()
                val perm = WearSdk.ensurePermissions(reactContext, node.id)
                if (!perm.allGranted) {
                    throw WearSdkException("permission_denied", "未授予权限：${perm.denied.joinToString("、").ifEmpty { "未知权限" }}，请在系统弹窗中允许")
                }
                val listenerOk = WearSdk.addMessageListener(reactContext, node.id) { payload -> onIncoming(payload) }
                if (!listenerOk) throw WearSdkException("unknown", "注册消息监听失败")
                val queried = WearSdk.queryConnection(reactContext, node.id)
                val subOk = WearSdk.subscribeConnection(reactContext, node.id) { ok ->
                    worker.execute {
                        if (ok) {
                            val changed = !connected
                            connected = true
                            if (changed) {
                                startKeepAlive()
                                emitJson("WatchConnection", JSONObject().apply { put("state", "connected"); put("name", nodeName ?: "") })
                            }
                        } else {
                            onLinkDown("手表连接中断")
                        }
                    }
                }
                if (queried == false || (queried == null && !subOk)) {
                    throw WearSdkException("disconnected", "手表未连接，请先在小米运动健康中连接手表")
                }
                connected = true
                lastIncomingAt = System.currentTimeMillis()
                kickWatchdog()
                startKeepAlive()
                emitJson("WatchConnection", JSONObject().apply {
                    put("state", "connected"); put("name", node.name); put("nodeId", node.id)
                })
                JSONObject().apply { put("connected", true); put("name", node.name); put("nodeId", node.id) }.toString()
            } catch (e: Throwable) {
                releaseResources()
                emitJson("WatchConnection", JSONObject().apply { put("state", "disconnected"); put("message", e.message ?: "连接失败") })
                throw e
            }
        }
    }

    @ReactMethod
    fun disconnect(promise: Promise) {
        run(promise) {
            releaseResources()
            WearSdk.unregisterServiceListener(reactContext)
            emitJson("WatchConnection", JSONObject().apply { put("state", "disconnected") })
            true
        }
    }

    /**
     * 穿戴服务回调 / 连接订阅回调都会误报断开：服务重绑、息屏、连续传输大量分片时都可能来一发。
     * 只有真的 query 不到连接才认断开，否则传输会被中途 abort，界面还会跳成「未连接」。
     */
    private fun onLinkDown(message: String) {
        if (!connected) return
        if (!confirmDisconnected()) {
            // 误报：连接还在，只把保活服务拉起来，不发断开事件、不 abort 传输
            startKeepAlive()
            return
        }
        // 统一走掉线处理：除了通知界面、保留续传数据，还会把 chunkTracker 唤醒并置成
        // disconnected，避免正在发送的 transfer 还卡在等待 ack 里多等 20 秒 STALL_MS。
        markDisconnectedPossiblyReboot()
    }

    /** 连续两次 query 都拿不到连接，才算真断开（单次可能撞上服务正忙） */
    private fun confirmDisconnected(): Boolean {
        val id = nodeId ?: return true
        if (queryConnected(id)) return false
        try {
            Thread.sleep(500)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        }
        return !queryConnected(id)
    }

    private fun queryConnected(id: String): Boolean =
        try {
            WearSdk.queryConnection(reactContext, id) == true
        } catch (_: Throwable) {
            false
        }

    /** 状态被误报打成未连接后纠回来，顺带把保活服务拉起 */
    private fun restoreConnectedIfAlive(): Boolean {
        if (connected && nodeId != null) return true
        val id = nodeId ?: return false
        if (!queryConnected(id)) return false
        connected = true
        lastIncomingAt = System.currentTimeMillis()
        kickWatchdog()
        if (keepAliveEnabled) startKeepAlive()
        emitJson("WatchConnection", JSONObject().apply { put("state", "connected"); put("name", nodeName ?: "") })
        return true
    }

    private fun releaseResources() {
        // 传输中被动断开：先把当前任务废掉，手表端才不会停在同步界面
        val sending = activeSendId
        if (sending != null) {
            sendAbort(sending, true)
            activeSendId = null
        }
        connected = false
        kickWatchdog()
        val id = nodeId
        nodeId = null
        if (id != null) {
            WearSdk.removeMessageListener(reactContext, id)
            WearSdk.unsubscribeConnection(reactContext, id)
        }
        synchronized(lock) {
            waiters.clear()
            lock.notifyAll()
        }
        // 断开连接：开关关着才停服务；开着就继续在后台等手表回来
        if (!keepAliveEnabled) WatchKeepAliveService.stop(reactContext)
    }

    /** 连接期间挂前台服务 + 唤醒锁，切到后台也不会被冻住 */
    private fun startKeepAlive() {
        if (!keepAliveEnabled) return
        if (connected) {
            startKeepAliveNow("LX音乐 · 已连接手表", "${nodeName ?: "Redmi Watch 5"} · 后台保持连接")
        } else {
            startKeepAliveNow("LX音乐 · 手表保活", "后台保持运行，连接手表后可直接同步")
        }
    }

    private fun startKeepAliveNow(title: String, text: String) {
        try {
            WatchKeepAliveService.start(reactContext, title, text)
        } catch (_: Throwable) {
        }
    }

    /** 给手表发 abort（尽力而为）：失败/断开时用，避免手表一直停在同步界面 */
    /**
     * 让手表放弃当前任务。
     * keep=true：手表保留已落盘的半截文件，下次同一首直接续传（断开/超时/失败都走这条）；
     * keep=false：用户主动取消，整首清掉。
     */
    private fun sendAbort(id: String?, keep: Boolean = false) {
        if (id == null) return
        try {
            sendRaw(base("abort").put("id", id).put("keep", keep))
        } catch (_: Throwable) {
        }
    }

    @Volatile private var lastNotifyAt = 0L

    private fun notifyProgress(title: String, text: String, force: Boolean = false) {
        val now = System.currentTimeMillis()
        if (!force && now - lastNotifyAt < NOTIFY_MIN_GAP_MS) return
        lastNotifyAt = now
        WatchKeepAliveService.update(reactContext, title, text)
    }

    private fun requireConnected(): String {
        val id = nodeId ?: throw WearSdkException("not_connected", "手表未连接，请先点「连接手表」")
        if (connected) return id
        // 可能被误报打成未连接：真还在连就直接放行，别让用户白点一次
        if (queryConnected(id)) {
            connected = true
            if (keepAliveEnabled) startKeepAlive()
            return id
        }
        throw WearSdkException("not_connected", "手表未连接，请先点「连接手表」")
    }

    @ReactMethod
    fun ping(promise: Promise) {
        // 旁路消息：走独立线程，不被本地传歌（sendSong 长期占 worker）堵住
        runControl(promise) {
            requireConnected()
            val start = System.currentTimeMillis()
            val w = addWaiter { it.optString("type") == "pong" }
            try {
                sendRaw(base("ping"))
                val r = awaitWaiter(w, 3000) ?: throw WearSdkException("timeout", "手表没有回应（确认手表端已启动 LX音乐）")
                JSONObject().apply { put("ok", true); put("rtt", (System.currentTimeMillis() - start).toInt()) }.toString()
            } finally {
                cancelWaiter(w)
            }
        }
    }

    /** 查询手表已下载歌曲：发 list → 等 library{items[]}，返回 items 的 JSON 字符串 */
    @ReactMethod
    fun listSongs(promise: Promise) {
        run(promise) {
            requireConnected()
            val w = addWaiter { it.optString("type") == "library" }
            try {
                sendRaw(base("list"))
                val r = awaitWaiter(w, 5000) ?: throw WearSdkException("timeout", "读取手表歌曲列表超时")
                (r.optJSONArray("items") ?: JSONArray()).toString()
            } finally {
                cancelWaiter(w)
            }
        }
    }

    /** 主动拉起手表端 LX音乐 快应用（冷启动时先唤醒；不等待页面就绪，调用方自行重发消息） */
    @ReactMethod
    fun wakeWatch(promise: Promise) {
        runControl(promise) {
            val watchId = requireConnected()
            wakeWatchApp(watchId)
            true
        }
    }

    /**
     * 只生成手表用的模糊背景（108×128 模糊 + 压暗的 JPEG，约 2–4KB），回 base64。
     * 给直连下载 / 手机推送直链的歌补 <id>-bg.jpg：这两条路只带封面地址和歌词，原本没有模糊背景。
     */
    @ReactMethod
    fun makeWatchBg(picUrl: String?, promise: Promise) {
        runAsset(promise) {
            val url = picUrl?.trim().orEmpty()
            var out = ""
            if (url.isNotEmpty()) {
                try {
                    val cover = buildCover(url, null)
                    if (cover != null && cover.second.isNotEmpty()) {
                        out = Base64.encodeToString(cover.second, Base64.NO_WRAP)
                    }
                } catch (e: Throwable) {
                    Log.w(TAG, "makeWatchBg failed: ${e.message}")
                }
            }
            out
        }
    }

    /**
     * 手表端「我喜欢（手机收藏）/实时播放/下载」的「旁路」消息：JS 组好 JSON 直接发给手表。
     * 只做发送，不等回包（手表的回包统一走 WatchIncoming 事件）。
     */
    @ReactMethod
    fun sendRawJson(text: String, promise: Promise) {
        // 旁路小消息（搜索/直链/收藏/探活回包）：独立线程，不排在本地分块传歌后面
        runControl(promise) {
            requireConnected()
            val obj = try {
                JSONObject(text)
            } catch (_: Throwable) {
                throw WearSdkException("bad_json", "消息不是合法 JSON")
            }
            if (!obj.has("app")) obj.put("app", APP_ID)
            sendRaw(obj)
            true
        }
    }

    @ReactMethod
    fun removeSong(id: String, promise: Promise) {
        run(promise) {
            requireConnected()
            val w = addWaiter {
                val t = it.optString("type")
                it.optString("id") == id && (t == "removed" || t == "err")
            }
            try {
                sendRaw(base("remove").put("id", id))
                val r = awaitWaiter(w, 4000) ?: throw WearSdkException("timeout", "删除超时")
                if (r.optString("type") == "err") throw WearSdkException(r.optString("code", "err"), "手表拒绝删除：${r.optString("code")}")
                true
            } finally {
                cancelWaiter(w)
            }
        }
    }

    /**
     * 发送一首歌到手表：opts = { url, name, singer, id?, ext? }
     * 流程：下载音频到缓存 → song → 20KB/块 停等式发送（base64，每块等 ack）→ end → done。
     * 进度通过 WatchSendProgress 事件上报。
     */
    /**
     * 打开系统文件选择器挑本地音频，返回 JSON 数组字符串：[{ uri, name, size, ext }]
     * 用户取消返回 "[]"。
     */
    @ReactMethod
    fun pickLocalAudio(promise: Promise) {
        val activity = reactContext.currentActivity
        if (activity == null) {
            promise.reject("no_activity", "当前没有可用的界面，无法打开文件选择器")
            return
        }
        if (pickPromise != null) {
            promise.reject("busy", "已经在选择文件了")
            return
        }
        pickPromise = promise
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "audio/*"
            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
            putExtra(
                Intent.EXTRA_MIME_TYPES,
                arrayOf("audio/*", "application/octet-stream", "application/ogg")
            )
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
        }
        try {
            activity.startActivityForResult(intent, PICK_AUDIO_REQUEST)
        } catch (e: Throwable) {
            pickPromise = null
            promise.reject("pick_failed", e.message ?: "打开文件选择器失败", e)
        }
    }

    /**
     * 主动把手表端应用拉到前台（入口页）。
     * 手表端是单页应用，拉起即停在首页（有传输时就是同步界面 + 常亮），
     * 避免传输时手表端被系统当后台挂起、或停在表盘不处理消息。失败静默，不阻塞传输。
     */
    private fun wakeWatchApp(id: String) {
        try {
            WearSdk.launchWearApp(reactContext, id, "/pages/home")
        } catch (_: Throwable) {
        }
    }

    /** 很久没收到手表回包：重新拉起一次手表 app（带冷却，避免频繁拉起） */
    private fun wakeWatchAppOnce(reason: String) {
        val id = nodeId ?: return
        val now = System.currentTimeMillis()
        if (now - lastWakeAt < REWAKE_COOLDOWN_MS) return
        lastWakeAt = now
        Log.w(TAG, "no reply from watch ($reason), relaunch watch app once")
        wakeWatchApp(id)
    }

    /** 连接是否还在：nodeId 为空或 query 不到连接都算不在 */
    private fun stillConnected(): Boolean {
        val id = nodeId ?: return false
        return queryConnected(id)
    }

    /**
     * 判定为掉线（很可能是手表重启了）：通知界面「已断开连接，可能重启」，
     * 正在发的任务作废（stop 循环 + 尽力发 abort，保留手表已落盘数据方便续传）。
     */
    private fun markDisconnectedPossiblyReboot() {
        val wasConnected = connected
        connected = false
        val t = chunkTracker
        if (t != null) {
            synchronized(t.lock) {
                t.errCode = "disconnected"
                t.lock.notifyAll()
            }
        }
        val sending = activeSendId
        if (sending != null) {
            activeSendId = null
            try { sendRaw(base("abort").put("id", sending).put("keep", true)) } catch (_: Throwable) {}
        }
        probeAt = 0L
        probeWoken = false
        idleLinkCheckedAt = 0L
        kickWatchdog()
        if (!keepAliveEnabled) WatchKeepAliveService.stop(reactContext)
        if (wasConnected || nodeId != null) {
            Log.w(TAG, "watch link lost: $MSG_DISCONNECTED_REBOOT")
            emitJson("WatchConnection", JSONObject().apply { put("state", "disconnected"); put("message", MSG_DISCONNECTED_REBOOT) })
        }
    }

    /** 唤醒看门狗线程重新算下一次等待时间（收到回包/连接状态变化时调用） */
    private fun kickWatchdog() {
        try {
            synchronized(watchdogLock) { watchdogLock.notifyAll() }
        } catch (_: Throwable) {
        }
    }

    /** 看门狗休眠：到点或有 kick 才醒，不再 1 秒轮询一次（那会让 CPU 整夜每秒钟醒一次） */
    private fun waitWatchdog(ms: Long) {
        synchronized(watchdogLock) {
            watchdogLock.wait(ms.coerceIn(50L, 600_000L))
        }
    }

    /**
     * 手表回包看门狗（独立线程，不占单线程 worker）：
     * - 空闲（没在分块发送）：完全不 ping 手表，只每 IDLE_LINK_CHECK_MS 查一次系统连接态，
     *   断了才提示「已断开连接，可能重启」；不打扰手表，也不让蓝牙反复唤醒。
     * - 分块发送中：IDLE_PROBE_MS 没收到任何回包 → ping；ping 后 REWAKE_AFTER_MS 仍无回包 → 重新拉起一次手表 app；
     *   直到 PROBE_TIMEOUT_MS 都没回包且 query 不到连接 → 显示「已断开连接，可能重启」。
     * 空闲时绝不拉起快应用（否则没传歌手表也会自己弹出 LX 音乐）。
     */
    private fun startWatchdog() {
        val t = Thread({
            while (true) {
                try {
                    val id = nodeId
                    if (!connected || id == null) {
                        probeAt = 0L
                        probeWoken = false
                        idleLinkCheckedAt = 0L
                        waitWatchdog(60_000L)
                        continue
                    }
                    val now = System.currentTimeMillis()
                    // 只有真正的分块发送阶段才探测手表 app；下载音频/准备阶段手表还没参与，不去打扰它
                    if (chunkTracker == null) {
                        probeAt = 0L
                        probeWoken = false
                        if (idleLinkCheckedAt == 0L) idleLinkCheckedAt = now
                        val due = idleLinkCheckedAt + IDLE_LINK_CHECK_MS
                        if (now < due) {
                            waitWatchdog(due - now)
                            continue
                        }
                        idleLinkCheckedAt = now
                        // 空闲只查系统连接态（不走 BLE 数据通道，也不给手表发消息）
                        if (!stillConnected()) markDisconnectedPossiblyReboot()
                        continue
                    }
                    idleLinkCheckedAt = 0L
                    if (probeAt == 0L) {
                        val due = lastIncomingAt + IDLE_PROBE_MS
                        if (now >= due) {
                            if (!stillConnected()) {
                                markDisconnectedPossiblyReboot()
                                continue
                            }
                            probeAt = now
                            probeWoken = false
                            try { sendRaw(base("ping")) } catch (_: Throwable) {}
                            continue
                        }
                        waitWatchdog(due - now)
                    } else if (lastIncomingAt >= probeAt) {
                        // 手表有回应，结束本轮探测
                        probeAt = 0L
                        probeWoken = false
                    } else if (!probeWoken) {
                        val due = probeAt + REWAKE_AFTER_MS
                        if (now >= due) {
                            probeWoken = true
                            if (!stillConnected()) {
                                markDisconnectedPossiblyReboot()
                            } else if (chunkTracker != null) {
                                // 只有正在分块传输时才自动拉起手表快应用
                                wakeWatchAppOnce("idle-probe")
                            }
                            continue
                        }
                        waitWatchdog(due - now)
                    } else {
                        val due = probeAt + PROBE_TIMEOUT_MS
                        if (now >= due) {
                            if (!stillConnected()) {
                                markDisconnectedPossiblyReboot()
                            } else {
                                // 蓝牙还连着但一直没回包：隔一个周期再试
                                lastIncomingAt = now
                            }
                            probeAt = 0L
                            probeWoken = false
                            continue
                        }
                        waitWatchdog(due - now)
                    }
                } catch (_: InterruptedException) {
                    break
                } catch (_: Throwable) {
                    // 兜底：别让偶发异常把看门狗线程打死，短暂停一下继续
                    try { Thread.sleep(1000) } catch (_: InterruptedException) { break }
                }
            }
        }, "lx-watch-watchdog")
        t.isDaemon = true
        t.start()
    }

    /** 只补传封面 / 模糊背景 / 歌词，不下载也不发送音频（用于给手表已有歌曲补全附属文件） */
    @ReactMethod
    fun sendAssetsOnly(opts: ReadableMap, promise: Promise) {
        run(promise) {
            val watchId = requireConnected()
            wakeWatchApp(watchId)
            val rawId = if (opts.hasKey("id")) opts.getString("id") else null
            val id = sanitizeId(rawId)
            val name = cleanText(opts.getString("name"), 40).ifEmpty { "未知歌曲" }
            val singer = cleanText(opts.getString("singer"), 40).ifEmpty { "未知歌手" }
            val picUrl = if (opts.hasKey("picUrl")) opts.getString("picUrl") else null
            val lyricText = if (opts.hasKey("lyric")) opts.getString("lyric") else null
            val artFromPath = if (opts.hasKey("artFromPath")) opts.getString("artFromPath") else null
            val note = try {
                sendAssets(watchId, id, name, singer, picUrl, lyricText, artFromPath) { }
            } catch (e: Throwable) {
                Log.w(TAG, "asset-only failed: ${e.message}")
                null
            }
            JSONObject().apply {
                put("ok", note != null)
                put("detail", note ?: "没有可补传的封面或歌词")
            }.toString()
        }
    }

    @ReactMethod
    fun sendSong(opts: ReadableMap, promise: Promise) {
        run(promise) {
            val watchId = requireConnected()
            wakeWatchApp(watchId)
            val localPath = if (opts.hasKey("localPath")) opts.getString("localPath") else null
            val url = if (localPath == null) opts.getString("url") else null
            if (localPath == null && url == null) throw WearSdkException("bad_args", "缺少音频地址")
            val name = cleanText(opts.getString("name"), 40).ifEmpty { "未知歌曲" }
            val singer = cleanText(opts.getString("singer"), 40).ifEmpty { "未知歌手" }
            // 音源代码（kg/mg/tx/wy/kw/bd/local）：随 song 元信息带给手表，播放页显示
            val source = cleanText(if (opts.hasKey("source")) opts.getString("source") else "", 8)
                .lowercase().replace(Regex("[^a-z0-9]"), "").ifEmpty { "local" }
            val rawId = if (opts.hasKey("id")) opts.getString("id") else null
            val id = sanitizeId(rawId)
            val givenExt = if (opts.hasKey("ext")) opts.getString("ext") else null
            val ext = resolveExt(givenExt, localPath ?: url.orEmpty())
            // 附属文件（封面 / 模糊背景 / 歌词）的来源，任何一个拿不到都不影响发歌
            val picUrl = if (opts.hasKey("picUrl")) opts.getString("picUrl") else null
            val lyricText = if (opts.hasKey("lyric")) opts.getString("lyric") else null
            val artFromPath = if (opts.hasKey("artFromPath")) opts.getString("artFromPath") else null
            if (ext.isEmpty()) throw WearSdkException("bad_ext", "不支持的音频格式")

            fun emitProgress(
                phase: String, percent: Int, received: Long, size: Long,
                error: String? = null, kbps: Int = 0, detail: String? = null,
            ) {
                // 每次新建一份快照：emitJson 会把对象 post 到主线程再读，
                // 复用同一个实例会被下一帧的字段覆盖，进度数值会串帧
                val progress = JSONObject()
                progress.put("id", id).put("name", name).put("phase", phase)
                progress.put("percent", percent).put("received", received).put("size", size)
                if (error != null) progress.put("error", error)
                if (kbps > 0) progress.put("kbps", kbps)
                if (!detail.isNullOrEmpty()) progress.put("detail", detail)
                emitJson("WatchSendProgress", progress)
                // 同步刷新前台服务通知（节流），退到后台也能看到进度
                val label = when (phase) {
                    "download" -> "正在下载音频 $percent%"
                    "send" -> "正在发送到手表 $percent%"
                    "done" -> "已发送到手表"
                    "error" -> "发送失败"
                    else -> "准备中"
                }
                notifyProgress("正在发送《$name》", label, phase == "done" || phase == "error")
            }

            lastNotifyAt = 0L
            var sendStartedAt = 0L
            // 传输期间一定要有前台服务兜着（不管开关开没开），传完再按开关收尾
            WatchKeepAliveService.start(reactContext, "正在发送《$name》", "准备中")
            // 缓存放 App 缓存目录：设置里的「清理缓存」会连子目录一起清掉，
            // 断了也能续传，所以这里只顺手清掉 3 天前的历史文件
            val cacheDir = File(reactContext.cacheDir, "watch_send").apply { mkdirs() }
            pruneCache(cacheDir)
            val file = File(cacheDir, "$id.$ext")
            activeSendId = id
            kickWatchdog()
            var size = 0L
            var ok = false
            // 只有真正在传输时才拿 CPU 唤醒锁；传完（含失败/取消）立刻放掉
            WatchKeepAliveService.setWorkActive(true)
            try {
                emitProgress("download", 0, 0, 0)
                size = if (localPath != null) copyLocal(localPath, file) { got, total ->
                    val pct = if (total > 0) ((got * 15) / total).toInt().coerceIn(0, 15) else 0
                    emitProgress("download", pct, got, total)
                } else download(url!!, file) { got, total ->
                    // 下载阶段只占进度表前 15%，发送阶段从 15% 起，
                    // 否则会出现「下载 100% → 发送 15%」的进度条倒退
                    val pct = if (total > 0) ((got * 15) / total).toInt().coerceIn(0, 15) else 0
                    emitProgress("download", pct, got, total)
                }
                if (size <= 0L) throw WearSdkException("bad_size", "下载到的文件为空")
                if (size > MAX_FILE) throw WearSdkException("too_large", "文件超过 32 MB 上限")
                val total = ((size + CHUNK_RAW - 1) / CHUNK_RAW).toInt()

                // 0) 先把封面 / 模糊背景 / 歌词发过去。
                // 这三样合起来只有几 KB，几秒钟就传完，却决定了「歌一落手表就有封面和歌词」。
                // 放在音频前面还有个好处：音频传到一半断线/闪退，封面歌词已经在了，不会白等一整首歌。
                val assetNote = try {
                    sendAssets(watchId, id, name, singer, picUrl, lyricText, artFromPath) { pct ->
                        // 附属文件回调的就是绝对百分比（15~24），和手表端同一个刻度
                        emitProgress("asset", pct.coerceIn(ASSET_PCT_START, ASSET_PCT_END), 0, 0)
                    }
                } catch (e: Throwable) {
                    Log.w(TAG, "asset failed: ${e.message}")
                    null
                }

                // 1) song
                // 整首文件的指纹：手表拿它判断「盘上那半截」是不是同一个源文件的前半截
                val sig = "${String.format("%08x", crcOfRange(file, 0, size))}-$size"
                val songFrame = {
                    base("song").put("id", id).put("name", name).put("singer", singer).put("source", source).put("ext", ext).put("size", size)
                        .put("sig", sig)
                        .put("base", AUDIO_PCT_START).put("span", 100 - AUDIO_PCT_START)
                }
                val songAck = exchange(
                    songFrame(),
                    { it.optString("id") == id && (it.optString("type") == "song_ack" || it.optString("type") == "err") },
                    6000
                )
                if (songAck.optString("type") == "err") throw WearSdkException(songAck.optString("code", "err"), "手表拒绝接收：${songAck.optString("code")}")
                if (songAck.optBoolean("complete", false)) {
                    // 音频已经在手表上了。封面/歌词刚刚已经补发过一遍（断点续传、旧版本传过去的歌、
                    // 之前补发失败，都在这一步补齐），所以这里可以直接收尾。
                    ok = true
                    emitProgress("done", 100, size, size, null, 0, assetNote)
                    return@run JSONObject().apply {
                        put("ok", true); put("size", size); put("skipped", true)
                        if (assetNote != null) put("detail", assetNote)
                    }.toString()
                }
                var seq = songAck.optInt("seq", 0).coerceIn(0, total)
                val ackTotal = songAck.optInt("total", total)

                // 2) chunks：滑窗连发（不再逐块停等），ack 只用来推进窗口
                asyncSendFailures = 0
                val tracker = ChunkTracker(id, total).apply { next = seq; acked = seq }
                chunkTracker = tracker
                kickWatchdog()
                try {
                    RandomAccessFile(file, "r").use { raf ->
                        var retries = 0
                        // 本轮已经重新握手过几次（手表重启/被回收后重新对齐断点）
                        var rehandshakes = 0
                        var lastAcked = seq
                        val started = System.currentTimeMillis()
                        sendStartedAt = started
                        var sentChunks = 0
                        var lastEmitAt = started
                        var lastEmitGot = min(size, seq.toLong() * CHUNK_RAW)
                        // 起始帧先报一次：点了「发送到手表」进设备页就该看到进度，
                        // 以前只在整百分比变化时才发，慢链路上要等十几秒才出现第一帧。
                        emitProgress(
                            "send",
                            (AUDIO_PCT_START + (lastEmitGot * (99 - AUDIO_PCT_START)) / size).toInt().coerceIn(AUDIO_PCT_START, 99),
                            lastEmitGot, size, null, 0,
                        )
                        while (true) {
                            // 只有“确认进度”真的前进了才算恢复，否则发送本身会不停把重试计数清零
                            if (tracker.acked > lastAcked) {
                                lastAcked = tracker.acked
                                retries = 0
                                tracker.rewoken = false
                            }
                            val seqToSend = pickSeq(tracker)
                            if (seqToSend == PICK_DONE) break
                            if (seqToSend == PICK_ERR) {
                                val code = tracker.errCode ?: "err"
                                // 手表端快应用被系统重启/回收过：内存里的任务没了、盘上那半截还在，
                                // 它会对每一块都回 err no_song。以前这里直接抛错 → 手机上「重新打开
                                // 手表端快应用也续不上，只能从头再传、再崩一次」。现在重新握一次手：
                                // 手表量一下盘上长度，把 offset/seq 回过来，手机按它重置窗口继续滑。
                                // disconnected 但链路其实还在的情况（手表刚重启完）也照这个走。
                                val resumable = code == "no_song" || (code == "disconnected" && stillConnected())
                                if (resumable && rehandshakes < MAX_REHANDSHAKE) {
                                    rehandshakes++
                                    Log.w(TAG, "watch lost transfer task ($code), re-handshake #$rehandshakes")
                                    if (!stillConnected()) wakeWatchAppOnce("rehandshake")
                                    val hs = try {
                                        rehandshake(tracker, songFrame(), id)
                                    } catch (e: Throwable) {
                                        Log.w(TAG, "re-handshake failed: ${e.message}")
                                        null
                                    }
                                    if (hs == null) {
                                        throw WearSdkException(code, "手表端已重新打开，但重新握手没有回应（$code）")
                                    }
                                    if (hs.optString("type") == "err") {
                                        throw WearSdkException(hs.optString("code", "err"), "手表拒绝接收：${hs.optString("code")}")
                                    }
                                    if (hs.optBoolean("complete", false)) {
                                        ok = true
                                        emitProgress("done", 100, size, size, null, 0, assetNote)
                                        return@run JSONObject().apply {
                                            put("ok", true); put("size", size); put("skipped", true)
                                            if (assetNote != null) put("detail", assetNote)
                                        }.toString()
                                    }
                                    val ns = hs.optInt("seq", 0).coerceIn(0, total)
                                    synchronized(tracker.lock) {
                                        tracker.next = ns
                                        tracker.acked = ns
                                        tracker.errCode = null
                                        tracker.rewoken = false
                                        tracker.lastProgressAt = System.currentTimeMillis()
                                    }
                                    retries = 0
                                    lastAcked = ns
                                    // 进度按断点位置重报一次，界面上不会因为「从头算」来回跳
                                    lastEmitGot = min(size, ns.toLong() * CHUNK_RAW)
                                    emitProgress(
                                        "send",
                                        (AUDIO_PCT_START + (lastEmitGot * (99 - AUDIO_PCT_START)) / size).toInt().coerceIn(AUDIO_PCT_START, 99),
                                        lastEmitGot, size, null, 0,
                                    )
                                    continue
                                }
                                throw WearSdkException(code, "手表写入失败：$code")
                            }
                            if (seqToSend < 0) {
                                // 窗口满：等 ack；很久没任何回包 → 先重新拉起一次手表 app，再久等无进展就回退重发
                                val idleMs = System.currentTimeMillis() - tracker.lastProgressAt
                                if (!tracker.rewoken && idleMs > REWAKE_AFTER_MS) {
                                    tracker.rewoken = true
                                    if (!stillConnected()) {
                                        markDisconnectedPossiblyReboot()
                                        throw WearSdkException("disconnected", MSG_DISCONNECTED_REBOOT)
                                    }
                                    wakeWatchAppOnce("send-stall")
                                }
                                if (idleMs > STALL_MS) {
                                    retries++
                                    if (retries > MAX_RETRY) throw WearSdkException("timeout", "手表连续 ${STALL_MS}ms 未确认任何块（已重发 $MAX_RETRY 次）")
                                    synchronized(tracker.lock) {
                                        tracker.next = tracker.acked
                                        tracker.lastProgressAt = System.currentTimeMillis()
                                    }
                                }
                                // 等窗口时让出 CPU：这里是死循环，全速空转会把发送线程和 BLE 桥一起拖慢
                                try { Thread.sleep(4) } catch (e: InterruptedException) { Thread.currentThread().interrupt() }
                                continue
                            }
                            val offset = seqToSend.toLong() * CHUNK_RAW
                            val len = min(CHUNK_RAW.toLong(), size - offset).toInt()
                            val buf = ByteArray(len)
                            raf.seek(offset)
                            raf.readFully(buf)
                            val frame = base("chunk").put("id", id).put("seq", seqToSend)
                                .put("total", ackTotal).put("data", Base64.encodeToString(buf, Base64.NO_WRAP))
                            // 背压：SDK 队列满就小步等（200ms 一轮），不再一口气阻塞 3 秒。
                            // 3 秒长阻塞结束后往往一次性灌进一整批帧，正是「卡一下再猛推」的节奏。
                            var waitRounds = 0
                            while (!WearSdk.awaitSendSlots(SEND_QUEUE_LIMIT, 200)) {
                                if (tracker.errCode != null) break
                                if (++waitRounds > 40) break // 兜底：卡太久也硬发，别把会话拖死
                            }
                            tracker.noteSent(seqToSend, System.currentTimeMillis())
                            if (!sendRawAsync(frame)) sendRaw(frame)
                            sentChunks++
                            if (DEBUG_SPEED && sentChunks % 50 == 0) {
                                Log.d(TAG, "send $sentChunks/$ackTotal chunks, acked=${tracker.acked}, pending=${WearSdk.pendingSends()}")
                            }
                            val acked = tracker.acked
                            val got = min(size, acked.toLong() * CHUNK_RAW)
                            val pct = (AUDIO_PCT_START + (got * (99 - AUDIO_PCT_START)) / size).toInt().coerceIn(AUDIO_PCT_START, 99)
                            val now = System.currentTimeMillis()
                            // 进度事件按时间节流（400ms 一帧），不再按整百分比变化。
                            // 慢链路上 1% 可能要十几秒，按百分比发会让人以为「没有实时速度」。
                            if (now - lastEmitAt >= 400L) {
                                val winEl = (now - lastEmitAt).coerceAtLeast(1)
                                // 实时速率用窗口内新增字节算，比「从开始到现在」的平均值更跟手
                                val inst = (((got - lastEmitGot).coerceAtLeast(0) * 1000 / winEl) / 1024).toInt()
                                lastEmitAt = now
                                lastEmitGot = got
                                emitProgress("send", pct, got, size, null, inst)
                            }
                        }
                        if (DEBUG_SPEED) {
                            val ms = (System.currentTimeMillis() - started).coerceAtLeast(1)
                            Log.d(TAG, "send done: $sentChunks chunks / $ms ms / ${size * 1000 / ms / 1024} KB/s / ${tracker.rttSummary()} / asyncFail=$asyncSendFailures")
                        }
                    }
                } finally {
                    chunkTracker = null
                }

                // 3) end
                val done = exchange(
                    base("end").put("id", id),
                    { it.optString("id") == id && (it.optString("type") == "done" || it.optString("type") == "err") },
                    8000
                )
                if (done.optString("type") == "err") throw WearSdkException(done.optString("code", "err"), "手表收尾校验失败：${done.optString("code")}")
                // 4) 校验：手表算的是「这次收到的区间」的 CRC32，手机按同一区间再算一遍。
                //    对不上说明传输把字节搞坏了（丢块/重块/错位），这种文件放上去只会电音、爆音、时长变长，
                //    所以宁可删掉重传，也不能让它进歌单。
                val crcFrom = done.optLong("crcFrom", -1L)
                val gotCrc = done.optLong("crc", -1L)
                if (crcFrom >= 0 && gotCrc >= 0) {
                    val wantCrc = crcOfRange(file, crcFrom, size)
                    if (wantCrc != gotCrc) {
                        Log.w(TAG, "crc mismatch: watch=$gotCrc want=$wantCrc from=$crcFrom size=$size")
                        // 删掉手表上这份坏文件（不然它会留在歌单里，用户点了就是爆音）
                        try {
                            exchange(
                                base("remove").put("id", id),
                                { it.optString("id") == id && (it.optString("type") == "removed" || it.optString("type") == "err") },
                                4000
                            )
                        } catch (_: Throwable) {}
                        throw WearSdkException("crc_mismatch", "音频校验没通过（传输中字节被破坏），已丢弃，请重试")
                    }
                }
                ok = true
                // 平均速率打在 done 事件里：设备页能显示「已发送到手表 · 平均 xx KB/s」，不用 adb 看日志
                val totalMs = (System.currentTimeMillis() - sendStartedAt).coerceAtLeast(1)
                val avgKbps = (size * 1000 / totalMs / 1024).toInt()
                // 手表端回传的写盘统计：写盘次数很少但单次很久 → 瓶颈在 flash；
                // 反之写盘很快、整体还是很慢 → 瓶颈在蓝牙/协议。
                val writeCount = done.optInt("writeCount", 0)
                val writeMs = done.optLong("writeMs", 0L)
                if (DEBUG_SPEED) {
                    val per = if (writeCount > 0) writeMs / writeCount else 0
                    Log.d(TAG, "watch flush: $writeCount 次 / 共 ${writeMs}ms / 平均 ${per}ms / 最长 ${done.optLong("writeMaxMs", 0L)}ms")
                }
                val detail = if (writeCount > 0) "${writeMs / writeCount}ms×$writeCount" else null
                // 封面 / 模糊背景 / 歌词在音频之前就发完了（见上面的 assetNote）
                val finalDetail: String? = listOfNotNull(detail, assetNote)
                    .joinToString(" · ").takeIf { it.isNotEmpty() }
                emitProgress("done", 100, size, size, null, avgKbps, finalDetail)
                JSONObject().apply { put("ok", true); put("size", size); put("kbps", avgKbps) }.toString()
            } catch (e: Throwable) {
                // 关键：告诉手表把这次任务丢掉，否则它会一直停在同步界面 + 屏幕常亮。
                // keep=true：已落盘的部分留着，用户点「重新传输」能接着传，不用从头再来。
                sendAbort(id, true)
                emitProgress("error", 0, 0, size, e.message ?: "发送失败")
                throw e
            } finally {
                activeSendId = null
                chunkTracker = null
                // 传输结束：先放掉唤醒锁，再把通知/服务恢复成空闲保活状态
                WatchKeepAliveService.setWorkActive(false)
                kickWatchdog()
                // 失败时保留缓存文件，下次重试直接从断点续传；发成功了才删
                if (ok) {
                    try { file.delete() } catch (_: Throwable) {}
                    try { File(file.path + ".meta").delete() } catch (_: Throwable) {}
                }
                if (keepAliveEnabled) startKeepAlive()
                else WatchKeepAliveService.stop(reactContext)
            }
        }
    }

    /* ---------------- 附属文件：封面 / 模糊背景 / 歌词 ---------------- */

    /**
     * 补发这首歌的三个附属文件。全部复用「song + chunk + end」这套通道：
     *   手表端把 <id>.<ext> 直接写到同一目录，收到 jpg/lrc 不给歌单加条目，只打 hasCover/hasLyric 标记。
     *
     * 附属文件最多两三块，不值得上滑窗，这里逐块等 ack。
     */
    /**
     * 附属文件固定占整体进度 15%~24% 这一段，并且把每一小段（base/span）塞进 song 头，
     * 手表端据此算出「这首歌的整体百分比」——两端进度条就走同一个刻度，不会各走各的。
     */
    private fun sendAssets(
        watchId: String,
        songId: String,
        songName: String,
        songSinger: String,
        picUrl: String?,
        lyric: String?,
        artPath: String?,
        onProgress: (Int) -> Unit,
    ): String? {
        val items = ArrayList<Triple<String, String, ByteArray>>()
        if (!picUrl.isNullOrEmpty() || !artPath.isNullOrEmpty()) {
            val cover = try {
                buildCover(picUrl, artPath)
            } catch (e: Throwable) {
                Log.w(TAG, "cover build failed: ${e.message}")
                null
            }
            if (cover != null) {
                items.add(Triple(songId, "jpg", cover.first))
                items.add(Triple("$songId-bg", "jpg", cover.second))
            }
        }
        val lrc = lyric.takeUnless { it.isNullOrBlank() } ?: readSiblingLrc(artPath)
        if (!lrc.isNullOrBlank()) {
            val bytes = lrc.toByteArray(Charsets.UTF_8)
            if (bytes.size <= 512 * 1024) items.add(Triple(songId, "lrc", bytes))
        }
        if (items.isEmpty()) {
            onProgress(ASSET_PCT_END)
            return if (lrc.isNullOrBlank()) null else "歌词发送失败"
        }
        var got = 0
        var lrcOk = false
        onProgress(ASSET_PCT_START)
        for (i in items.indices) {
            val (fileId, ext, bytes) = items[i]
            val base = ASSET_PCT_START + (ASSET_PCT_END - ASSET_PCT_START) * i / items.size
            val span = (ASSET_PCT_END - ASSET_PCT_START) / items.size
            val label = if (fileId.endsWith("-bg")) "$songName（模糊背景）" else if (ext == "lrc") "$songName（歌词）" else "$songName（封面）"
            val ok = sendAsset(watchId, fileId, ext, bytes, base, span, label, songSinger)
            if (ok) {
                got++
                if (ext == "lrc" && fileId == songId) lrcOk = true
            }
            onProgress(ASSET_PCT_START + (ASSET_PCT_END - ASSET_PCT_START) * (i + 1) / items.size)
        }
        // 文案要能区分三种情况，用户在设备页/提示里一眼看出歌词到底有没有发出去
        return when {
            lrcOk -> "封面歌词已存到手表"
            got > 0 -> "封面已存，歌词未取到"
            lrc.isNullOrBlank() -> "歌词源没有返回内容"
            else -> "歌词发送失败"
        }
    }

    /** 单独发一个附属文件；失败返回 false（调用方只记日志） */
    private fun sendAsset(
        watchId: String,
        fileId: String,
        ext: String,
        bytes: ByteArray,
        base0: Int,
        span0: Int,
        label: String,
        singerLabel: String,
    ): Boolean {
        if (bytes.isEmpty()) return false
        val total = (bytes.size + CHUNK_RAW - 1) / CHUNK_RAW
        val ack = exchange(
            base("song").put("id", fileId).put("name", label.take(40)).put("singer", singerLabel.take(40))
                .put("ext", ext).put("size", bytes.size.toLong())
                .put("base", base0).put("span", span0),
            { it.optString("id") == fileId && (it.optString("type") == "song_ack" || it.optString("type") == "err") },
            6000,
        )
        if (ack.optString("type") == "err") {
            Log.w(TAG, "asset $ext rejected: ${ack.optString("code")}")
            return false
        }
        if (ack.optBoolean("complete", false)) return true
        var seq = ack.optInt("seq", 0).coerceIn(0, total)
        var guard = 0
        val limit = total * 4 + 8
        while (seq < total && guard < limit) {
            guard++
            val offset = seq * CHUNK_RAW
            val len = min(CHUNK_RAW, bytes.size - offset)
            val frame = base("chunk").put("id", fileId).put("seq", seq).put("total", total)
                .put("data", Base64.encodeToString(bytes.copyOfRange(offset, offset + len), Base64.NO_WRAP))
            val r = try {
                exchange(frame, {
                    it.optString("id") == fileId &&
                        (it.optString("type") == "ack" || it.optString("type") == "nack" || it.optString("type") == "err")
                }, 6000)
            } catch (e: Throwable) {
                null
            }
            val type = r?.optString("type") ?: ""
            if (type == "ack") {
                seq = maxOf(seq + 1, (r?.optInt("seq", seq) ?: seq) + 1)
            } else if (type == "nack") {
                seq = (r?.optInt("seq", seq) ?: seq).coerceIn(0, total)
            } else {
                return false
            }
        }
        if (seq < total) return false
        val done = try {
            exchange(
                base("end").put("id", fileId),
                { it.optString("id") == fileId && (it.optString("type") == "done" || it.optString("type") == "err") },
                8000,
            )
        } catch (e: Throwable) {
            null
        }
        if (done == null) return false
        return done.optString("type") == "done"
    }

    /**
     * 封面 + 模糊背景一次做完，输出两张 JPEG：
     *   cover 200×200 q82（约 12–20KB），手表上直接当封面显示；
     *   bg    8×8 打死细节 → 放大到 108×128 → 两遍盒式模糊抹平放大痕迹 → 压暗 50%，
     *         手表解码只占 55KB 堆。糊到只剩色块，跟 MiBandBox 那种毛玻璃底一个观感。
     * 直接在手表上做模糊会卡死（Vela 没有 CSS filter），所以必须在这里烘好。
     */
    /**
     * 可分离盒式模糊（先横后竖），跑 passes 遍近似高斯。
     * 只用在 108×128 的模糊背景上，1.4 万像素、半径 4，手机端毫秒级。
     */
    private fun boxBlur(src: Bitmap, radius: Int, passes: Int): Bitmap {
        val w = src.width
        val h = src.height
        val px = IntArray(w * h)
        src.getPixels(px, 0, w, 0, 0, w, h)
        val tmp = IntArray(w * h)
        val n = radius * 2 + 1
        for (pass in 0 until passes) {
            // 横向
            for (y in 0 until h) {
                val row = y * w
                for (x in 0 until w) {
                    var a = 0; var r = 0; var g = 0; var b = 0
                    for (k in -radius..radius) {
                        val p = px[row + (x + k).coerceIn(0, w - 1)]
                        a += (p ushr 24) and 0xFF
                        r += (p shr 16) and 0xFF
                        g += (p shr 8) and 0xFF
                        b += p and 0xFF
                    }
                    tmp[row + x] = ((a / n) shl 24) or ((r / n) shl 16) or ((g / n) shl 8) or (b / n)
                }
            }
            // 纵向
            for (y in 0 until h) {
                for (x in 0 until w) {
                    var a = 0; var r = 0; var g = 0; var b = 0
                    for (k in -radius..radius) {
                        val p = tmp[(y + k).coerceIn(0, h - 1) * w + x]
                        a += (p ushr 24) and 0xFF
                        r += (p shr 16) and 0xFF
                        g += (p shr 8) and 0xFF
                        b += p and 0xFF
                    }
                    px[y * w + x] = ((a / n) shl 24) or ((r / n) shl 16) or ((g / n) shl 8) or (b / n)
                }
            }
        }
        val out = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
        out.setPixels(px, 0, w, 0, 0, w, h)
        return out
    }

    private fun buildCover(picUrl: String?, artPath: String?): Pair<ByteArray, ByteArray>? {
        val raw = readPicBytes(picUrl, artPath) ?: return null
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(raw, 0, raw.size, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
        var sample = 1
        val maxSide = maxOf(bounds.outWidth, bounds.outHeight)
        // 先粗降采样，避免大图直接进内存把手机端撑爆
        while (maxSide / sample > 640) sample *= 2
        val src = BitmapFactory.decodeByteArray(raw, 0, raw.size, BitmapFactory.Options().apply { inSampleSize = sample })
            ?: return null
        val side = min(src.width, src.height)
        if (side <= 0) return null
        val sq = Bitmap.createBitmap(src, (src.width - side) / 2, (src.height - side) / 2, side, side)
        val coverBmp = Bitmap.createScaledBitmap(sq, 200, 200, true)
        val cover = ByteArrayOutputStream().use { bos ->
            coverBmp.compress(Bitmap.CompressFormat.JPEG, 82, bos)
            bos.toByteArray()
        }
        val tiny = Bitmap.createScaledBitmap(sq, 8, 8, true)
        val stretched = Bitmap.createScaledBitmap(tiny, 108, 128, true)
        val bgBmp = boxBlur(stretched, 4, 2)
        Canvas(bgBmp).drawPaint(
            Paint().apply { colorFilter = PorterDuffColorFilter(0x80000000.toInt(), PorterDuff.Mode.SRC_OVER) }
        )
        val bg = ByteArrayOutputStream().use { bos ->
            bgBmp.compress(Bitmap.CompressFormat.JPEG, 60, bos)
            bos.toByteArray()
        }
        for (b in arrayOf(src, sq, coverBmp, tiny, stretched, bgBmp)) {
            try { if (!b.isRecycled) b.recycle() } catch (_: Throwable) {}
        }
        return cover to bg
    }

    /** 拉封面图：带浏览器 UA 与站内 Referer，避免图床因缺头 403 导致模糊背景生成失败 */
    private fun fetchPicHttp(url: String): ByteArray? {
        var conn: HttpURLConnection? = null
        return try {
            conn = URL(url).openConnection() as HttpURLConnection
            conn.connectTimeout = 8000
            conn.readTimeout = 15000
            conn.instanceFollowRedirects = true
            conn.setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36")
            conn.setRequestProperty("Accept", "image/avif,image/webp,image/*,*/*;q=0.8")
            try {
                val u = URL(url)
                conn.setRequestProperty("Referer", u.protocol + "://" + u.host + "/")
                if (u.host.contains("126.net") || u.host.contains("163.com")) {
                    conn.setRequestProperty("Referer", "https://music.163.com/")
                } else if (u.host.contains("kuwo.cn")) {
                    conn.setRequestProperty("Referer", "https://www.kuwo.cn/")
                }
            } catch (_: Throwable) {}
            conn.inputStream.use { it.readBytes() }
        } catch (e: Throwable) {
            Log.w(TAG, "pic fetch failed: ${e.message}")
            null
        } finally {
            try { conn?.disconnect() } catch (_: Throwable) {}
        }
    }

    /** 封面字节：先按 URL 拿，再退回音频文件的内嵌封面 */
    private fun readPicBytes(picUrl: String?, artPath: String?): ByteArray? {
        if (!picUrl.isNullOrEmpty()) {
            try {
                if (picUrl.startsWith("http", true)) {
                    val bytes = fetchPicHttp(picUrl)
                    if (bytes != null && bytes.isNotEmpty()) return bytes
                    // 部分图床 http 直连会被拒：再试一次 https
                    if (picUrl.startsWith("http://", true)) {
                        val alt = fetchPicHttp("https://" + picUrl.substring(7))
                        if (alt != null && alt.isNotEmpty()) return alt
                    }
                } else {
                    val uri = Uri.parse(picUrl)
                    if (uri.scheme == "file") {
                        val f = File(uri.path ?: "")
                        if (f.isFile) return f.readBytes()
                    } else {
                        reactContext.contentResolver.openInputStream(uri)?.use { return it.readBytes() }
                    }
                }
            } catch (e: Throwable) {
                Log.w(TAG, "pic fetch failed: ${e.message}")
            }
        }
        if (!artPath.isNullOrEmpty()) {
            var mmr: MediaMetadataRetriever? = null
            try {
                mmr = MediaMetadataRetriever()
                val uri = Uri.parse(artPath)
                if (uri.scheme == "file") mmr.setDataSource(uri.path ?: "")
                else mmr.setDataSource(reactContext, uri)
                val art = mmr.embeddedPicture
                if (art != null && art.isNotEmpty()) return art
            } catch (e: Throwable) {
                Log.w(TAG, "embedded art failed: ${e.message}")
            } finally {
                try { mmr?.release() } catch (_: Throwable) {}
            }
        }
        return null
    }

    /** 本地歌常见的「同目录同名 .lrc」，有就用它当歌词 */
    private fun readSiblingLrc(artPath: String?): String? {
        if (artPath.isNullOrEmpty()) return null
        return try {
            val uri = Uri.parse(artPath)
            if (uri.scheme != "file") return null
            val f = File(uri.path ?: "")
            val base = f.name.replace(Regex("\\.[^.]+$"), "")
            val lrc = File(f.parentFile, "$base.lrc")
            if (lrc.isFile) lrc.readText(Charsets.UTF_8) else null
        } catch (e: Throwable) {
            null
        }
    }

    private fun exchange(request: JSONObject, match: (JSONObject) -> Boolean, timeoutMs: Long): JSONObject {
        val w = addWaiter(match)
        try {
            sendRaw(request)
            return awaitWaiter(w, timeoutMs) ?: throw WearSdkException("timeout", "手表没有回应（${request.optString("type")}）")
        } finally {
            cancelWaiter(w)
        }
    }

    /** 从 content:// 或 file:// 里读显示名（含扩展名） */
    private fun queryDisplayName(uri: Uri): String {
        if (uri.scheme == "file") return uri.lastPathSegment ?: "本地音频"
        var cursor: Cursor? = null
        try {
            cursor = reactContext.contentResolver.query(uri, null, null, null, null)
            if (cursor != null && cursor.moveToFirst()) {
                val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                if (idx >= 0) {
                    val name = cursor.getString(idx)
                    if (!name.isNullOrEmpty()) return name
                }
            }
        } catch (_: Throwable) {
        } finally {
            try { cursor?.close() } catch (_: Throwable) {}
        }
        return uri.lastPathSegment ?: "本地音频"
    }

    /** 读取文件大小，读不到返回 0（进度条按不确定处理） */
    private fun querySize(uri: Uri): Long {
        if (uri.scheme == "file") {
            return try { File(uri.path ?: "").length() } catch (_: Throwable) { 0L }
        }
        var cursor: Cursor? = null
        try {
            cursor = reactContext.contentResolver.query(uri, null, null, null, null)
            if (cursor != null && cursor.moveToFirst()) {
                val idx = cursor.getColumnIndex(OpenableColumns.SIZE)
                if (idx >= 0 && !cursor.isNull(idx)) return cursor.getLong(idx)
            }
        } catch (_: Throwable) {
        } finally {
            try { cursor?.close() } catch (_: Throwable) {}
        }
        return try {
            reactContext.contentResolver.openAssetFileDescriptor(uri, "r")?.use { it.length } ?: 0L
        } catch (_: Throwable) {
            0L
        }
    }

    /**
     * 把本地音频（content:// 或 file://）复制到发送缓存，供分片发送使用。
     * 复制阶段和在线下载共用进度表前 15%，所以续传/进度表现一致。
     */
    /**
     * 算文件某一段的 CRC32（和手表端 crc32.js 同多项式）。
     * 用途：sig = 整首文件的指纹（续传前和手表盘上那半截对账），crc = 本次实际发送区间的校验。
     */
    private fun crcOfRange(file: File, from: Long, to: Long): Long {
        val crc = java.util.zip.CRC32()
        RandomAccessFile(file, "r").use { raf ->
            raf.seek(from)
            val buf = ByteArray(64 * 1024)
            var left = to - from
            while (left > 0) {
                val n = raf.read(buf, 0, min(buf.size.toLong(), left).toInt())
                if (n <= 0) break
                crc.update(buf, 0, n)
                left -= n.toLong()
            }
        }
        return crc.value
    }

    private fun copyLocal(path: String, target: File, onProgress: (Long, Long) -> Unit): Long {
        val uri = Uri.parse(path)
        val total = querySize(uri)
        if (target.isFile) target.delete()
        var got = 0L
        var lastReport = 0L
        try {
            val input = if (uri.scheme == "file") {
                FileInputStream(File(uri.path ?: throw WearSdkException("bad_args", "本地文件路径无效")))
            } else {
                reactContext.contentResolver.openInputStream(uri)
                    ?: throw WearSdkException("bad_args", "无法读取所选文件")
            }
            input.use { ins ->
                FileOutputStream(target).use { out ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val n = ins.read(buf)
                        if (n <= 0) break
                        out.write(buf, 0, n)
                        got += n
                        if (got > MAX_FILE) throw WearSdkException("too_large", "文件超过 32 MB 上限")
                        val now = System.currentTimeMillis()
                        if (now - lastReport > 200) {
                            lastReport = now
                            onProgress(got, total)
                        }
                    }
                    out.flush()
                }
            }
            onProgress(got, total)
            return got
        } catch (e: Throwable) {
            target.delete()
            throw e
        }
    }

    /** 清掉缓存目录里 3 天前的历史文件，避免长期残留把缓存撑大 */
    private fun pruneCache(dir: File) {
        try {
            val before = System.currentTimeMillis() - 3L * 24 * 3600 * 1000
            dir.listFiles()?.forEach { f ->
                if (f.isFile && f.lastModified() < before) f.delete()
            }
        } catch (_: Throwable) {
        }
    }

    /**
     * 下载音频到缓存，支持断点续传：
     *  缓存里已有 N 字节 → 带 `Range: bytes=N-` 接着下（服务器回 206）；
     *  服务器不认 Range（回 200 / 416）→ 丢掉缓存整段重下；
     *  失败不删缓存文件 —— 下次重试从断点继续，不用把整首重下一遍。
     */
    private fun download(url: String, target: File, onProgress: (Long, Long) -> Unit): Long {
        // 缓存元信息：续传必须确认「盘上这半截」和「这次要下的是同一个文件」。
        // 只按长度续传是不够的：换了一条直链（不同码率/采样率/容器）时长度也可能对得上，
        // 拼出来的就是两版音频的混流 —— 听感正是电音、爆音、时长变长、中间有重复片段。
        val meta = File(target.path + ".meta")
        val metaJson = try {
            if (meta.isFile) JSONObject(meta.readText()) else JSONObject()
        } catch (_: Throwable) {
            JSONObject()
        }
        var skip = if (target.isFile) target.length() else 0L
        if (skip > MAX_FILE) {
            target.delete()
            skip = 0L
        }
        val metaTotal = metaJson.optLong("total", 0L)
        val metaCrc = metaJson.optLong("crc", -1L)
        if (skip > 0L && metaTotal > 0L && skip == metaTotal) {
            // 上次已经完整下过一遍：先按记下的整文件 CRC 复核一遍才敢复用。
            // 旧缓存没记过 CRC（-1）、或者 CRC 对不上，一律删掉重下——
            // 坏缓存一旦被复用，每次发出去的都是同一份坏音频，手表端怎么校验都查不出来。
            if (metaCrc >= 0L && crcOfRange(target, 0, skip) == metaCrc) {
                onProgress(skip, skip)
                return skip
            }
            Log.w(TAG, "cache full but crc missing/mismatch (meta=$metaCrc), redownload")
            target.delete()
            skip = 0L
        }
        if (skip > 0L && (metaTotal <= 0L || skip > metaTotal)) {
            // 没有元信息（老缓存）或者比记录还长：不可信，整段重下
            target.delete()
            skip = 0L
        }
        var conn: HttpURLConnection? = null
        try {
            fun open(rangeFrom: Long): HttpURLConnection =
                (URL(url).openConnection() as HttpURLConnection).apply {
                    instanceFollowRedirects = true
                    connectTimeout = 15000
                    readTimeout = 20000
                    setRequestProperty("User-Agent", "LXMusic-WatchBridge/1.0")
                    if (rangeFrom > 0) setRequestProperty("Range", "bytes=$rangeFrom-")
                }

            var c = open(skip)
            conn = c
            var code = c.responseCode
            if (code == 416 || code == 413) {
                // 区间越界：本地缓存对不上远端（文件变了/已经下完）→ 整段重下
                target.delete()
                skip = 0L
                try { c.disconnect() } catch (_: Throwable) {}
                c = open(0)
                conn = c
                code = c.responseCode
            }
            if (code !in 200..299) throw WearSdkException("download_failed", "下载音频失败：HTTP $code")

            // 只有真的回了 206 才能接着写；否则从头覆盖写
            var append = skip > 0 && code == 206
            if (append) {
                // 续传必须证明是同一个文件：ETag 一致 + Content-Range 里的总长一致
                val etag = c.getHeaderField("ETag") ?: ""
                val metaEtag = metaJson.optString("etag", "")
                val rangeHeader = c.getHeaderField("Content-Range")
                val rangeStart = parseContentRangeStart(rangeHeader)
                val rangeTotal = parseContentRangeTotal(rangeHeader)
                val sameFile = (metaEtag.isEmpty() || etag.isEmpty() || metaEtag == etag) &&
                    (metaTotal <= 0L || rangeTotal <= 0L || metaTotal == rangeTotal)
                if (!sameFile) {
                    Log.w(TAG, "cache meta mismatch (etag='$etag'/'$metaEtag' total=$rangeTotal/$metaTotal), restart download")
                    target.delete()
                    skip = 0L
                    append = false
                    try { c.disconnect() } catch (_: Throwable) {}
                    c = open(0)
                    conn = c
                    code = c.responseCode
                    if (code !in 200..299) throw WearSdkException("download_failed", "下载音频失败：HTTP $code")
                } else if (rangeStart >= 0L && rangeStart != skip) {
                    // 206 的起点必须正好是我们请求的 skip。有的 CDN 会忽略 Range、自己从 0 开始回一段 206，
                    // 这时若直接 append 到缓存尾巴上，文件开头就被写了两遍，而总长度照样等于 total，
                    // 后面字节全部错位——播出来就是「重复片段 + 乱序 + 电音 + 时长变长」，
                    // 而且任何按长度/内容校验都发现不了。这里当没续上，从头覆盖写。
                    Log.w(TAG, "206 range start mismatch (got=$rangeStart want=$skip), restart from 0")
                    if (rangeStart == 0L) {
                        // 响应体本身就是从 0 开始的内容：直接覆盖写，省一次请求
                        append = false
                        skip = 0L
                    } else {
                        target.delete()
                        skip = 0L
                        append = false
                        try { c.disconnect() } catch (_: Throwable) {}
                        c = open(0)
                        conn = c
                        code = c.responseCode
                        if (code !in 200..299) throw WearSdkException("download_failed", "下载音频失败：HTTP $code")
                    }
                }
            }
            if (!append) skip = 0L
            val contentLen = c.contentLengthLong
            val total = if (contentLen > 0) contentLen + skip else 0L
            // 记下这一版文件的身份，下次续传拿它对账
            try {
                meta.writeText(JSONObject().apply {
                    put("etag", c.getHeaderField("ETag") ?: "")
                    put("total", if (total > 0) total else (parseContentRangeTotal(c.getHeaderField("Content-Range")).takeIf { it > 0 } ?: 0L))
                }.toString())
            } catch (_: Throwable) {}
            if (total > MAX_FILE) throw WearSdkException("too_large", "文件超过 32 MB 上限")

            var got = skip
            var lastEmit = 0L
            c.inputStream.use { input ->
                FileOutputStream(target, append).use { output ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val n = input.read(buf)
                        if (n < 0) break
                        output.write(buf, 0, n)
                        got += n
                        if (got > MAX_FILE) throw WearSdkException("too_large", "文件超过 32 MB 上限")
                        val now = System.currentTimeMillis()
                        if (now - lastEmit > 250) {
                            lastEmit = now
                            onProgress(got, total)
                        }
                    }
                }
            }
            // 有 Content-Length 却没收齐：保留半截缓存，下次续传
            if (total > 0 && got != total) {
                throw WearSdkException("download_incomplete", "音频下载不完整（$got/$total），重试可续传")
            }
            if (got <= 0L) throw WearSdkException("bad_size", "下载到的文件为空")
            // 下完整了：把整文件 CRC 记进 meta，下次复用这份缓存前先复核
            try {
                meta.writeText(JSONObject().apply {
                    put("etag", c.getHeaderField("ETag") ?: "")
                    put("total", got)
                    put("crc", crcOfRange(target, 0, got))
                }.toString())
            } catch (_: Throwable) {}
            onProgress(got, if (total > 0) total else got)
            return got
        } finally {
            try { conn?.disconnect() } catch (_: Throwable) {}
        }
    }

    /** 解析 `Content-Range: bytes 0-1023/12345` 里的起点 0，取不到返回 -1 */
    private fun parseContentRangeStart(header: String?): Long {
        if (header.isNullOrEmpty()) return -1L
        val s = header.trim()
        if (!s.startsWith("bytes", ignoreCase = true)) return -1L
        val body = s.substring(5).trim()
        val dash = body.indexOf('-')
        val slash = body.indexOf('/')
        if (dash <= 0 || (slash in 0 until dash)) return -1L
        return body.substring(0, dash).trim().toLongOrNull() ?: -1L
    }

    /** 解析 `Content-Range: bytes 0-1023/12345` 里的总长，取不到返回 0 */
    private fun parseContentRangeTotal(header: String?): Long {
        if (header.isNullOrEmpty()) return 0L
        val idx = header.lastIndexOf('/')
        if (idx < 0) return 0L
        return header.substring(idx + 1).trim().toLongOrNull() ?: 0L
    }

    private fun cleanText(s: String?, max: Int): String {
        if (s == null) return ""
        val cleaned = s.replace(Regex("[\\u0000-\\u001f\\u007f]"), " ").trim()
        return if (cleaned.length > max) cleaned.substring(0, max) else cleaned
    }

    private fun sanitizeId(raw: String?): String {
        val filtered = (raw ?: "").replace(Regex("[^A-Za-z0-9_-]"), "").take(64)
        if (filtered.isNotEmpty()) return filtered
        return "s" + System.currentTimeMillis().toString(36)
    }

    private fun resolveExt(given: String?, url: String): String {
        val allowed = ALLOWED_EXT.split(",").toSet()
        val fromGiven = given?.lowercase()?.trim()?.removePrefix(".")
        if (!fromGiven.isNullOrEmpty() && fromGiven in allowed) return fromGiven
        val path = url.substringBefore('?').substringBefore('#')
        val m = Regex("\\.(mp3|flac|m4a|aac|wav|ogg|ape)$", RegexOption.IGNORE_CASE).find(path)
        val ext = m?.groupValues?.get(1)?.lowercase() ?: ""
        return if (ext in allowed) ext else ""
    }
}