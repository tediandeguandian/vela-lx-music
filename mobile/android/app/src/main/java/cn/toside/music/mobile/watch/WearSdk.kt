package cn.toside.music.mobile.watch

import android.content.Context
import android.content.pm.PackageManager
import java.lang.reflect.InvocationHandler
import java.lang.reflect.InvocationTargetException
import java.lang.reflect.Method
import java.lang.reflect.Proxy
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * 小米穿戴第三方 App 能力开放 SDK（xms-wearable-lib_1.4_release.aar）的反射封装。
 *
 * 全程反射、不产生编译期依赖：APK 里打包了 AAR 就能用，没打包也能编译。
 * 与 MiBandBox android-companion 的 XiaomiWearSdkBridge 同一套调用顺序：
 *   已连接节点 → checkPermissions/requestPermission(DEVICE_MANAGER, NOTIFY)
 *   → addListener(onMessageReceived) → query/subscribe 连接态 → sendMessage(nodeId, byte[])
 *
 * 所有方法都是阻塞式（内部 CountDownLatch 等 SDK 的 Task），必须在工作线程调用。
 */
class WearSdkException(val code: String, message: String) : Exception(message)

data class WearNode(val id: String, val name: String)

data class PermissionOutcome(val allGranted: Boolean, val denied: List<String>)

object WearSdk {
    private const val CLS_WEARABLE = "com.xiaomi.xms.wearable.Wearable"
    private const val CLS_NODE = "com.xiaomi.xms.wearable.node.Node"
    private const val CLS_DATA_ITEM = "com.xiaomi.xms.wearable.node.DataItem"
    private const val CLS_DATA_SUBSCRIBE_RESULT = "com.xiaomi.xms.wearable.node.DataSubscribeResult"
    private const val CLS_ON_DATA_CHANGED = "com.xiaomi.xms.wearable.node.OnDataChangedListener"
    private const val CLS_MESSAGE_LISTENER = "com.xiaomi.xms.wearable.message.OnMessageReceivedListener"
    private const val CLS_PERMISSION = "com.xiaomi.xms.wearable.auth.Permission"
    private const val CLS_ON_SUCCESS = "com.xiaomi.xms.wearable.tasks.OnSuccessListener"
    private const val CLS_ON_FAILURE = "com.xiaomi.xms.wearable.tasks.OnFailureListener"
    private const val CLS_SERVICE_LISTENER = "com.xiaomi.xms.wearable.service.OnServiceConnectionListener"
    private const val TASK_TIMEOUT_MS = 3_000L

    /** 消息监听代理必须强引用，否则可能被 GC，SDK 回调就静默失效。 */
    @Volatile private var messageListener: Any? = null
    @Volatile private var connectionListener: Any? = null
    @Volatile private var serviceListener: Any? = null

    fun isSdkPresent(): Boolean = try {
        Class.forName(CLS_WEARABLE)
        true
    } catch (_: Throwable) {
        false
    }

    fun isHostInstalled(context: Context): Boolean {
        for (pkg in arrayOf("com.xiaomi.wearable", "com.mi.health")) {
            try {
                context.packageManager.getPackageInfo(pkg, 0)
                return true
            } catch (_: PackageManager.NameNotFoundException) {
            } catch (_: Throwable) {
            }
        }
        return false
    }

    fun connectedNode(context: Context): WearNode {
        val wearable = wearableOrThrow()
        val nodeApi = wearable.getMethod("getNodeApi", Context::class.java).invoke(null, context)
            ?: throw WearSdkException("unknown", "NodeApi 为空")
        val task = nodeApi.javaClass.getMethod("getConnectedNodes").invoke(nodeApi)
        val result = awaitTask(task)
        val nodes = result as? List<*> ?: emptyList<Any>()
        val node = nodes.firstOrNull() ?: throw WearSdkException("disconnected", "手环未连接，请先在小米运动健康中连接手环")
        val cls = Class.forName(CLS_NODE)
        val id = cls.getField("id").get(node) as? String ?: ""
        val name = cls.getField("name").get(node) as? String ?: ""
        if (id.isBlank()) throw WearSdkException("unknown", "设备 id 为空")
        return WearNode(id, name.ifBlank { "Redmi Watch 5" })
    }

    fun ensurePermissions(context: Context, nodeId: String): PermissionOutcome {
        val wearable = wearableOrThrow()
        val authApi = wearable.getMethod("getAuthApi", Context::class.java).invoke(null, context)
            ?: throw WearSdkException("unknown", "AuthApi 为空")
        val permissionCls = Class.forName(CLS_PERMISSION)
        val permissions = java.lang.reflect.Array.newInstance(permissionCls, 2)
        java.lang.reflect.Array.set(permissions, 0, permissionCls.getField("DEVICE_MANAGER").get(null))
        java.lang.reflect.Array.set(permissions, 1, permissionCls.getField("NOTIFY").get(null))
        val arrayCls = permissions.javaClass
        val requested = permissionNames(permissions)
        val checked = awaitTask(
            authApi.javaClass.getMethod("checkPermissions", String::class.java, arrayCls).invoke(authApi, nodeId, permissions)
        ) as? BooleanArray
        if (checked != null && checked.isNotEmpty() && checked.all { it }) {
            return PermissionOutcome(true, emptyList())
        }
        val granted = awaitTask(
            authApi.javaClass.getMethod("requestPermission", String::class.java, arrayCls).invoke(authApi, nodeId, permissions)
        )
        val grantedNames = permissionNames(granted).toSet()
        val denied = requested.filter { it !in grantedNames }
        return PermissionOutcome(denied.isEmpty() && requested.isNotEmpty(), denied)
    }

    fun sendMessage(context: Context, nodeId: String, payload: ByteArray) {
        val wearable = wearableOrThrow()
        val api = wearable.getMethod("getMessageApi", Context::class.java).invoke(null, context)
            ?: throw WearSdkException("unknown", "MessageApi 为空")
        val task = api.javaClass.getMethod("sendMessage", String::class.java, ByteArray::class.java).invoke(api, nodeId, payload)
        awaitTask(task)
    }

    /**
     * 非阻塞发送：只把消息交给 SDK 的 Task，立刻返回，不等 onSuccess。
     *
     * 分块传输里 sendMessage 的耗时全在「SDK 把一条消息塞进 BLE 桥」这一段，
     * 逐块 await 等于把整条链路的往返全部串行化（实测 20KB 一块要 4s）。
     * 用这个版本可以让多条消息同时在途，由调用方用窗口大小控制背压。
     *
     * @return true 表示已交给 SDK；false 表示反射/环境问题（调用方应回退到阻塞版本）
     */
    /**
     * 异步发送的代理必须强引用，否则被 GC 后回调静默失效（同 messageListener 的坑）。
     * 按 Task 存一对 (onSuccess, onFailure)：回调完成时只删自己这对，不再按位置裁最老的（会误删还在途的代理）。
     */
    private val asyncRefs = HashMap<Any, Pair<Any, Any>>()
    private val asyncInFlight = java.util.concurrent.atomic.AtomicInteger(0)
    /** SDK 偶发吞掉回调时的兜底超时：到点强制收尾并减计数，避免在途计数只增不减把发送窗口卡死 */
    private val asyncTimeout = java.util.concurrent.ScheduledThreadPoolExecutor(1) { r ->
        Thread(r, "wear-async-timeout").apply { isDaemon = true }
    }
    private const val ASYNC_TIMEOUT_MS = 30_000L

    /** 当前还没回调的异步 sendMessage 数量，调用方据此做背压 */
    fun pendingSends(): Int = asyncInFlight.get()

    /** 等到在途消息数低于 limit（最多等 timeoutMs），返回是否等到 */
    fun awaitSendSlots(limit: Int, timeoutMs: Long): Boolean {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (asyncInFlight.get() >= limit) {
            if (System.currentTimeMillis() >= deadline) return false
            try { Thread.sleep(5) } catch (_: InterruptedException) { return false }
        }
        return true
    }

    fun sendMessageAsync(
        context: Context,
        nodeId: String,
        payload: ByteArray,
        onDone: ((Boolean) -> Unit)? = null,
    ): Boolean {
        var counted = false
        var task: Any? = null
        val finished = java.util.concurrent.atomic.AtomicBoolean(false)
        // 幂等收尾：只有真正加过计数的那次结束才减计数（成功回调、失败回调、兜底超时、异常回滚 谁先到算谁）
        val finish: (Boolean) -> Unit = { okFlag ->
            if (finished.compareAndSet(false, true)) {
                val t = task
                if (t != null) synchronized(asyncRefs) { asyncRefs.remove(t) }
                asyncInFlight.decrementAndGet()
                onDone?.invoke(okFlag)
            }
        }
        return try {
            val wearable = wearableOrThrow()
            val api = wearable.getMethod("getMessageApi", Context::class.java).invoke(null, context)
                ?: return false
            val t = api.javaClass.getMethod("sendMessage", String::class.java, ByteArray::class.java)
                .invoke(api, nodeId, payload) ?: return false
            task = t
            val onSuccessCls = Class.forName(CLS_ON_SUCCESS)
            val onFailureCls = Class.forName(CLS_ON_FAILURE)
            val ok = newProxy(onSuccessCls) { methodName, _ ->
                if (methodName == "onSuccess") finish(true)
            }
            val bad = newProxy(onFailureCls) { methodName, _ ->
                if (methodName == "onFailure") finish(false)
            }
            // 先登记代理和计数，再挂监听；挂监听中途抛异常由 catch 统一回滚
            synchronized(asyncRefs) { asyncRefs[t] = ok to bad }
            asyncInFlight.incrementAndGet()
            counted = true
            val taskCls = t.javaClass
            taskCls.getMethod("addOnSuccessListener", onSuccessCls).invoke(t, ok)
            taskCls.getMethod("addOnFailureListener", onFailureCls).invoke(t, bad)
            try {
                asyncTimeout.schedule({ finish(false) }, ASYNC_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            } catch (_: Throwable) {
            }
            true
        } catch (_: Throwable) {
            if (counted) {
                // 注册失败必须把计数减回去：以前先加后注册，异常直接 return false 就漏掉了
                try { finish(false) } catch (_: Throwable) {}
            } else {
                val t = task
                if (t != null) synchronized(asyncRefs) { asyncRefs.remove(t) }
            }
            false
        }
    }

    fun addMessageListener(context: Context, nodeId: String, onMessage: (ByteArray) -> Unit): Boolean {
        return try {
            val wearable = Class.forName(CLS_WEARABLE)
            val api = wearable.getMethod("getMessageApi", Context::class.java).invoke(null, context) ?: return false
            val listenerCls = Class.forName(CLS_MESSAGE_LISTENER)
            val proxy = newProxy(listenerCls) { methodName, args ->
                if (methodName == "onMessageReceived") {
                    val bytes = args?.getOrNull(1) as? ByteArray
                    if (bytes != null) onMessage(bytes)
                }
            }
            val addMethod = api.javaClass.getMethod("addListener", String::class.java, listenerCls)
            try {
                awaitTask(addMethod.invoke(api, nodeId, proxy))
            } catch (e: WearSdkException) {
                if (e.message?.contains("you have registered", ignoreCase = true) == true) {
                    runCatching {
                        val rm = api.javaClass.getMethod("removeListener", String::class.java).invoke(api, nodeId)
                        awaitTask(rm)
                    }
                    awaitTask(addMethod.invoke(api, nodeId, proxy))
                } else throw e
            }
            messageListener = proxy
            true
        } catch (_: Throwable) {
            messageListener = null
            false
        }
    }

    fun removeMessageListener(context: Context, nodeId: String) {
        messageListener = null
        try {
            val wearable = Class.forName(CLS_WEARABLE)
            val api = wearable.getMethod("getMessageApi", Context::class.java).invoke(null, context) ?: return
            api.javaClass.getMethod("removeListener", String::class.java).invoke(api, nodeId)
        } catch (_: Throwable) {
        }
    }

    fun queryConnection(context: Context, nodeId: String): Boolean? {
        return try {
            val wearable = Class.forName(CLS_WEARABLE)
            val api = wearable.getMethod("getNodeApi", Context::class.java).invoke(null, context) ?: return null
            val dataItemCls = Class.forName(CLS_DATA_ITEM)
            val item = dataItemCls.getField("ITEM_CONNECTION").get(null) ?: return null
            val task = api.javaClass.getMethod("query", String::class.java, dataItemCls).invoke(api, nodeId, item)
            val result = awaitTask(task) ?: return null
            result.javaClass.getField("isConnected").get(result) as? Boolean
        } catch (_: Throwable) {
            null
        }
    }

    fun subscribeConnection(context: Context, nodeId: String, onChanged: (Boolean) -> Unit): Boolean {
        return try {
            val wearable = Class.forName(CLS_WEARABLE)
            val api = wearable.getMethod("getNodeApi", Context::class.java).invoke(null, context) ?: return false
            val dataItemCls = Class.forName(CLS_DATA_ITEM)
            val item = dataItemCls.getField("ITEM_CONNECTION").get(null) ?: return false
            val listenerCls = Class.forName(CLS_ON_DATA_CHANGED)
            val connectedStatus = Class.forName(CLS_DATA_SUBSCRIBE_RESULT).getField("RESULT_CONNECTION_CONNECTED").getInt(null)
            val proxy = newProxy(listenerCls) { methodName, args ->
                if (methodName == "onDataChanged") {
                    val result = args?.getOrNull(2)
                    val status = result?.javaClass?.getMethod("getConnectedStatus")?.invoke(result) as? Int
                    if (status != null) onChanged(status == connectedStatus)
                }
            }
            val task = api.javaClass.getMethod("subscribe", String::class.java, dataItemCls, listenerCls).invoke(api, nodeId, item, proxy)
            awaitTask(task)
            connectionListener = proxy
            true
        } catch (_: Throwable) {
            false
        }
    }

    fun unsubscribeConnection(context: Context, nodeId: String) {
        connectionListener = null
        try {
            val wearable = Class.forName(CLS_WEARABLE)
            val api = wearable.getMethod("getNodeApi", Context::class.java).invoke(null, context) ?: return
            val dataItemCls = Class.forName(CLS_DATA_ITEM)
            val item = dataItemCls.getField("ITEM_CONNECTION").get(null) ?: return
            api.javaClass.getMethod("unsubscribe", String::class.java, dataItemCls).invoke(api, nodeId, item)
        } catch (_: Throwable) {
        }
    }

    fun isWatchAppInstalled(context: Context, nodeId: String): Boolean? {
        return try {
            val wearable = Class.forName(CLS_WEARABLE)
            val api = wearable.getMethod("getNodeApi", Context::class.java).invoke(null, context) ?: return null
            awaitTask(api.javaClass.getMethod("isWearAppInstalled", String::class.java).invoke(api, nodeId)) as? Boolean
        } catch (_: Throwable) {
            null
        }
    }

    fun launchWearApp(context: Context, nodeId: String, uri: String) {
        val wearable = wearableOrThrow()
        val api = wearable.getMethod("getNodeApi", Context::class.java).invoke(null, context)
            ?: throw WearSdkException("unknown", "NodeApi 为空")
        awaitTask(api.javaClass.getMethod("launchWearApp", String::class.java, String::class.java).invoke(api, nodeId, uri))
    }

    fun registerServiceListener(context: Context, onConnected: () -> Unit, onDisconnected: () -> Unit): Boolean {
        return try {
            val wearable = Class.forName(CLS_WEARABLE)
            val api = wearable.getMethod("getServiceApi", Context::class.java).invoke(null, context) ?: return false
            val listenerCls = Class.forName(CLS_SERVICE_LISTENER)
            val proxy = newProxy(listenerCls) { methodName, _ ->
                when (methodName) {
                    "onServiceConnected" -> onConnected()
                    "onServiceDisconnected" -> onDisconnected()
                }
            }
            api.javaClass.getMethod("registerServiceConnectionListener", listenerCls).invoke(api, proxy)
            serviceListener = proxy
            true
        } catch (_: Throwable) {
            false
        }
    }

    fun unregisterServiceListener(context: Context) {
        val proxy = serviceListener ?: return
        serviceListener = null
        try {
            val wearable = Class.forName(CLS_WEARABLE)
            val api = wearable.getMethod("getServiceApi", Context::class.java).invoke(null, context) ?: return
            val listenerCls = Class.forName(CLS_SERVICE_LISTENER)
            api.javaClass.getMethod("unregisterServiceConnectionListener", listenerCls).invoke(api, proxy)
        } catch (_: Throwable) {
        }
    }

    // ------------------------------------------------------------------
    // 反射与 Task 适配
    // ------------------------------------------------------------------

    private fun wearableOrThrow(): Class<*> = try {
        Class.forName(CLS_WEARABLE)
    } catch (_: Throwable) {
        throw WearSdkException("sdk_unavailable", "安装包未内置小米穿戴 SDK（xms-wearable AAR）")
    }

    private fun permissionNames(array: Any?): List<String> {
        if (array == null) return emptyList()
        return try {
            val length = java.lang.reflect.Array.getLength(array)
            (0 until length).mapNotNull { i ->
                val item = java.lang.reflect.Array.get(array, i) ?: return@mapNotNull null
                item.javaClass.getMethod("getName").invoke(item) as? String
            }
        } catch (_: Throwable) {
            emptyList()
        }
    }

    /** 阻塞等待 SDK Task 落定（工作线程调用）。 */
    private fun awaitTask(task: Any?): Any? {
        if (task == null) return null
        val latch = CountDownLatch(1)
        val result = AtomicReference<Any?>(null)
        val error = AtomicReference<Throwable?>(null)
        val onSuccessCls = Class.forName(CLS_ON_SUCCESS)
        val onFailureCls = Class.forName(CLS_ON_FAILURE)
        val successProxy = newProxy(onSuccessCls) { methodName, args ->
            if (methodName == "onSuccess") {
                result.set(args?.getOrNull(0))
                latch.countDown()
            }
        }
        val failureProxy = newProxy(onFailureCls) { methodName, args ->
            if (methodName == "onFailure") {
                error.set((args?.getOrNull(0) as? Throwable) ?: WearSdkException("unknown", "unknown"))
                latch.countDown()
            }
        }
        try {
            val taskCls = task.javaClass
            taskCls.getMethod("addOnSuccessListener", onSuccessCls).invoke(task, successProxy)
            taskCls.getMethod("addOnFailureListener", onFailureCls).invoke(task, failureProxy)
        } catch (t: Throwable) {
            throw mapError(unwrap(t))
        }
        if (!latch.await(TASK_TIMEOUT_MS, TimeUnit.MILLISECONDS)) {
            throw WearSdkException("timeout", "小米穿戴服务响应超时")
        }
        error.get()?.let { throw mapError(it) }
        return result.get()
    }

    private fun newProxy(iface: Class<*>, onCall: (String, Array<out Any?>?) -> Unit): Any =
        Proxy.newProxyInstance(iface.classLoader, arrayOf(iface), InvocationHandler { proxy, method: Method, args ->
            if (method.declaringClass == Any::class.java) {
                return@InvocationHandler when (method.name) {
                    "equals" -> proxy === args?.getOrNull(0)
                    "hashCode" -> System.identityHashCode(proxy)
                    "toString" -> "${iface.simpleName}@${System.identityHashCode(proxy).toString(16)}"
                    else -> null
                }
            }
            onCall(method.name, args)
            null
        })

    private fun unwrap(t: Throwable): Throwable =
        if (t is InvocationTargetException && t.targetException != null) t.targetException else t

    private fun mapError(t: Throwable): WearSdkException {
        if (t is WearSdkException) return t
        val name = t.javaClass.simpleName
        return when (name) {
            "SignatureVerifyFailedException" ->
                WearSdkException("signature_mismatch", "签名校验失败：手机 App 必须与手表快应用使用同一张证书（包名 cn.toside.music.mobile）")
            "AppNotInstalledException" ->
                WearSdkException("watch_app_missing", "手表端未安装「LX音乐」快应用")
            "PermissionDeniedException" ->
                WearSdkException("permission_denied", "未授予「设备管理」权限，请在系统弹窗中允许")
            "DeviceDisconnectedException" ->
                WearSdkException("disconnected", "手表未连接，请先在小米运动健康中连接手表")
            else -> WearSdkException("unknown", "小米穿戴通信失败：${t.message ?: name}")
        }
    }
}