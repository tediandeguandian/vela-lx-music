package cn.toside.music.mobile.watch

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.database.Cursor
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
        // 滑窗流水线：最多 6 块在途（不逐块停等）。停等会把每条消息的 BLE 往返全暴露出来，
        // 实测 20KB/块要 4s；手表端每块都回 ack，所以只要放大窗口就能把链路喂满。
        private const val WINDOW = 6
        // SDK 侧在途消息上限（窗口之外再加一点，让 BLE 桥的队列始终有货）
        private const val SEND_QUEUE_LIMIT = WINDOW + 3
        // 连续这么久没有任何 ack 进度就当链路卡住，回退到已确认位置重发
        private const val STALL_MS = 4000L
        private const val PICK_DONE = -2
        private const val PICK_ERR = -3
        // 调试开关：打开后发送完成会带一条“块数/耗时/平均速率”的进度事件
        private const val DEBUG_SPEED = true
        private const val MAX_FILE = 32 * 1024 * 1024
        private const val ALLOWED_EXT = "mp3,flac,m4a,aac,wav,ogg,ape"
        private const val MAX_RETRY = 4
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
    private val main = Handler(Looper.getMainLooper())

    @Volatile private var nodeId: String? = null
    @Volatile private var nodeName: String? = null
    @Volatile private var connected = false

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
                    "err" -> errCode = o.optString("code", "err")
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
            // 块级别回执走滑窗追踪器，避免 ack 洪峰里误配给某个 waiter
            val tr = chunkTracker
            val tp = json.optString("type")
            if (tr != null && json.optString("id") == tr.id &&
                (tp == "ack" || tp == "nack" || tp == "err" || tp == "aborted")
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

    private fun awaitWaiter(w: Waiter, timeoutMs: Long): JSONObject? {
        val deadline = System.currentTimeMillis() + timeoutMs
        synchronized(lock) {
            while (!w.done) {
                val left = deadline - System.currentTimeMillis()
                if (left <= 0) break
                try {
                    lock.wait(left)
                } catch (_: InterruptedException) {
                    break
                }
            }
            return if (w.done) w.result else null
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

    /** 后台保活开关：不连手表也能开着 */
    @ReactMethod
    fun setKeepAlive(enabled: Boolean, promise: Promise) {
        run(promise) {
            keepAliveEnabled = enabled
            try {
                prefs.edit().putBoolean(KEY_KEEPALIVE, enabled).apply()
            } catch (_: Throwable) {
            }
            if (enabled) startKeepAlive() else WatchKeepAliveService.stop(reactContext)
            enabled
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
        connected = false
        sendAbort(activeSendId)
        activeSendId = null
        if (!keepAliveEnabled) WatchKeepAliveService.stop(reactContext)
        emitJson("WatchConnection", JSONObject().apply { put("state", "disconnected"); put("message", message) })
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
        if (keepAliveEnabled) startKeepAlive()
        emitJson("WatchConnection", JSONObject().apply { put("state", "connected"); put("name", nodeName ?: "") })
        return true
    }

    private fun releaseResources() {
        // 传输中被动断开：先把当前任务废掉，手表端才不会停在同步界面
        val sending = activeSendId
        if (sending != null) {
            sendAbort(sending)
            activeSendId = null
        }
        connected = false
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
    private fun sendAbort(id: String?) {
        if (id == null) return
        try {
            sendRaw(base("abort").put("id", id))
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
        run(promise) {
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
            val rawId = if (opts.hasKey("id")) opts.getString("id") else null
            val id = sanitizeId(rawId)
            val givenExt = if (opts.hasKey("ext")) opts.getString("ext") else null
            val ext = resolveExt(givenExt, localPath ?: url.orEmpty())
            if (ext.isEmpty()) throw WearSdkException("bad_ext", "不支持的音频格式")

            fun emitProgress(
                phase: String, percent: Int, received: Long, size: Long,
                error: String? = null, kbps: Int = 0,
            ) {
                // 每次新建一份快照：emitJson 会把对象 post 到主线程再读，
                // 复用同一个实例会被下一帧的字段覆盖，进度数值会串帧
                val progress = JSONObject()
                progress.put("id", id).put("name", name).put("phase", phase)
                progress.put("percent", percent).put("received", received).put("size", size)
                if (error != null) progress.put("error", error)
                if (kbps > 0) progress.put("kbps", kbps)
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
            // 传输期间一定要有前台服务兜着（不管开关开没开），传完再按开关收尾
            WatchKeepAliveService.start(reactContext, "正在发送《$name》", "准备中")
            // 缓存放 App 缓存目录：设置里的「清理缓存」会连子目录一起清掉，
            // 断了也能续传，所以这里只顺手清掉 3 天前的历史文件
            val cacheDir = File(reactContext.cacheDir, "watch_send").apply { mkdirs() }
            pruneCache(cacheDir)
            val file = File(cacheDir, "$id.$ext")
            activeSendId = id
            var size = 0L
            var ok = false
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

                // 1) song
                val songAck = exchange(
                    base("song").put("id", id).put("name", name).put("singer", singer).put("ext", ext).put("size", size),
                    { it.optString("id") == id && (it.optString("type") == "song_ack" || it.optString("type") == "err") },
                    6000
                )
                if (songAck.optString("type") == "err") throw WearSdkException(songAck.optString("code", "err"), "手表拒绝接收：${songAck.optString("code")}")
                if (songAck.optBoolean("complete", false)) {
                    ok = true
                    emitProgress("done", 100, size, size)
                    return@run JSONObject().apply { put("ok", true); put("size", size); put("skipped", true) }.toString()
                }
                var seq = songAck.optInt("seq", 0).coerceIn(0, total)
                val ackTotal = songAck.optInt("total", total)

                // 2) chunks：滑窗连发（不再逐块停等），ack 只用来推进窗口
                asyncSendFailures = 0
                val tracker = ChunkTracker(id, total).apply { next = seq; acked = seq }
                chunkTracker = tracker
                try {
                    RandomAccessFile(file, "r").use { raf ->
                        var retries = 0
                        var lastAcked = seq
                        var lastPct = -1
                        val started = System.currentTimeMillis()
                        var sentChunks = 0
                        while (true) {
                            // 只有“确认进度”真的前进了才算恢复，否则发送本身会不停把重试计数清零
                            if (tracker.acked > lastAcked) {
                                lastAcked = tracker.acked
                                retries = 0
                            }
                            val seqToSend = pickSeq(tracker)
                            if (seqToSend == PICK_DONE) break
                            if (seqToSend == PICK_ERR) {
                                val code = tracker.errCode ?: "err"
                                throw WearSdkException(code, "手表写入失败：$code")
                            }
                            if (seqToSend < 0) {
                                // 窗口满：等 ack；久等无进展就回退重发
                                if (System.currentTimeMillis() - tracker.lastProgressAt > STALL_MS) {
                                    retries++
                                    if (retries > MAX_RETRY) throw WearSdkException("timeout", "手表连续 ${STALL_MS}ms 未确认任何块（已重发 $MAX_RETRY 次）")
                                    synchronized(tracker.lock) {
                                        tracker.next = tracker.acked
                                        tracker.lastProgressAt = System.currentTimeMillis()
                                    }
                                }
                                continue
                            }
                            val offset = seqToSend.toLong() * CHUNK_RAW
                            val len = min(CHUNK_RAW.toLong(), size - offset).toInt()
                            val buf = ByteArray(len)
                            raf.seek(offset)
                            raf.readFully(buf)
                            val frame = base("chunk").put("id", id).put("seq", seqToSend)
                                .put("total", ackTotal).put("data", Base64.encodeToString(buf, Base64.NO_WRAP))
                            // 背压：SDK 里别堆太多任务，否则失败率上去了反而更慢
                            WearSdk.awaitSendSlots(SEND_QUEUE_LIMIT, 3000)
                            tracker.noteSent(seqToSend, System.currentTimeMillis())
                            if (!sendRawAsync(frame)) sendRaw(frame)
                            sentChunks++
                            if (DEBUG_SPEED && sentChunks % 50 == 0) {
                                Log.d(TAG, "send $sentChunks/$ackTotal chunks, acked=${tracker.acked}, pending=${WearSdk.pendingSends()}")
                            }
                            val acked = tracker.acked
                            val got = min(size, acked.toLong() * CHUNK_RAW)
                            val pct = (15 + (got * 85) / size).toInt().coerceIn(0, 99)
                            if (pct != lastPct) {
                                lastPct = pct
                                // 实时速率塞进进度事件，没 adb 也能在设备页看到（单位 KB/s）
                                val el = (System.currentTimeMillis() - started).coerceAtLeast(1)
                                val kbps = ((got * 1000 / el) / 1024).toInt()
                                emitProgress("send", pct, got, size, null, kbps)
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
                ok = true
                emitProgress("done", 100, size, size)
                JSONObject().apply { put("ok", true); put("size", size) }.toString()
            } catch (e: Throwable) {
                // 关键：告诉手表把这次任务丢掉，否则它会一直停在同步界面 + 屏幕常亮
                sendAbort(id)
                emitProgress("error", 0, 0, size, e.message ?: "发送失败")
                throw e
            } finally {
                activeSendId = null
                chunkTracker = null
                // 失败时保留缓存文件，下次重试直接从断点续传；发成功了才删
                if (ok) {
                    try { file.delete() } catch (_: Throwable) {}
                }
                if (!keepAliveEnabled) WatchKeepAliveService.stop(reactContext)
            }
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
        var skip = if (target.isFile) target.length() else 0L
        if (skip > MAX_FILE) {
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
            val append = skip > 0 && code == 206
            if (!append) skip = 0L
            val contentLen = c.contentLengthLong
            val total = if (contentLen > 0) contentLen + skip else 0L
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
            onProgress(got, if (total > 0) total else got)
            return got
        } finally {
            try { conn?.disconnect() } catch (_: Throwable) {}
        }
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