package cn.toside.music.mobile.watch

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager

/**
 * 手表连接/传输期间的保活服务。
 *
 * 作用：
 *  1. 前台服务 + 常驻通知：把进程提到前台优先级，避免切到后台后被系统冻结或回收（MIUI 上尤其明显）；
 *  2. PARTIAL_WAKE_LOCK：只在真正传输（setWorkActive(true) → 传完 false）时持有，
 *     分块发送靠蓝牙停等，CPU 一休眠会把 ack 拖到秒级；空闲保活时绝不持锁，CPU 可以正常休眠省电；
 *  3. 通知上实时显示「正在发送《歌名》 42%」，点通知直接回到 App。
 *
 * 生命周期：connect() 成功后启动；disconnect()/连接断开/发送结束后更新文案；
 * 断开连接时 stop()，服务销毁会释放唤醒锁。
 */
class WatchKeepAliveService : Service() {

    companion object {
        private const val CHANNEL_ID = "lxm_watch_sync"
        private const val CHANNEL_NAME = "手表连接与同步"
        private const val NOTIFY_ID = 0x4C58_0001
        private const val WAKE_TAG = "lxmusic:watch-keepalive"
        private const val WAKE_TIMEOUT_MS = 60L * 60L * 1000L

        @Volatile
        private var alive = false

        /** 正在传输（下载/发送/直链传输）才为 true：只在这段时间持有 PARTIAL_WAKE_LOCK */
        @Volatile
        private var workActive = false

        /** 当前存活的实例（唤醒锁跟着实例走，服务销毁自动释放） */
        @Volatile
        private var instance: WatchKeepAliveService? = null

        /** 已经展示在通知栏上的标题/文案：一样就不再重复 notify / startService */
        @Volatile
        private var shownTitle = ""
        @Volatile
        private var shownText = ""
        /** 是否已经成功进过前台（startForeground 失败过就要重试，不能因为文案相同被去重跳过） */
        @Volatile
        private var foregroundShown = false

        fun isRunning(): Boolean = alive

        /**
         * 标记「现在是否真的有传输在跑」。
         * 开：立刻拿 PARTIAL_WAKE_LOCK（服务还没创建则由 onCreate 补拿）；
         * 关：立刻释放，空闲保活不再把 CPU 钉醒。
         */
        fun setWorkActive(active: Boolean) {
            workActive = active
            try {
                instance?.syncWake()
            } catch (_: Throwable) {
            }
        }

        fun isWorkActive(): Boolean = workActive

        /** 启动或更新前台服务（已在运行且文案没变则什么都不做） */
        fun start(ctx: Context, title: String, text: String) {
            if (alive && foregroundShown && title == shownTitle && text == shownText) return
            try {
                val i = Intent(ctx, WatchKeepAliveService::class.java)
                i.putExtra("title", title)
                i.putExtra("text", text)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ctx.startForegroundService(i)
                else ctx.startService(i)
            } catch (_: Throwable) {
            }
        }

        fun stop(ctx: Context) {
            try {
                ctx.stopService(Intent(ctx, WatchKeepAliveService::class.java))
            } catch (_: Throwable) {
            }
        }

        /** 只刷新通知，不重启服务；服务没起或文案没变就什么都不做 */
        fun update(ctx: Context, title: String, text: String) {
            if (!alive) return
            if (title == shownTitle && text == shownText) return
            try {
                val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                nm.notify(NOTIFY_ID, build(ctx, title, text))
                shownTitle = title
                shownText = text
            } catch (_: Throwable) {
            }
        }

        private fun ensureChannel(ctx: Context) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
            try {
                val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                if (nm.getNotificationChannel(CHANNEL_ID) == null) {
                    val ch = NotificationChannel(CHANNEL_ID, CHANNEL_NAME, NotificationManager.IMPORTANCE_LOW)
                    ch.setShowBadge(false)
                    ch.enableVibration(false)
                    ch.setSound(null, null)
                    nm.createNotificationChannel(ch)
                }
            } catch (_: Throwable) {
            }
        }

        fun build(ctx: Context, title: String, text: String): Notification {
            ensureChannel(ctx)
            val b = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                Notification.Builder(ctx, CHANNEL_ID)
            } else {
                @Suppress("DEPRECATION")
                Notification.Builder(ctx)
            }
            b.setContentTitle(title)
                .setContentText(text)
                .setSmallIcon(android.R.drawable.stat_sys_download)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
            try {
                val li = ctx.packageManager.getLaunchIntentForPackage(ctx.packageName)
                if (li != null) {
                    val flag = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                    } else {
                        PendingIntent.FLAG_UPDATE_CURRENT
                    }
                    b.setContentIntent(PendingIntent.getActivity(ctx, 0, li, flag))
                }
            } catch (_: Throwable) {
            }
            return b.build()
        }
    }

    private var wake: PowerManager.WakeLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        alive = true
        instance = this
        // 必须尽快 startForeground，否则 startForegroundService 会被判 5s 超时
        shownTitle = "LX音乐 · 手表连接中"
        shownText = "正在与手表保持连接"
        try {
            startForegroundCompat(build(this, shownTitle, shownText))
            foregroundShown = true
        } catch (_: Throwable) {
        }
        // 空闲保活只保进程优先级，不拿唤醒锁（CPU 可正常休眠）
        syncWake()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val title = intent?.getStringExtra("title") ?: "LX音乐 · 手表连接中"
        val text = intent?.getStringExtra("text") ?: "正在与手表保持连接"
        if (!foregroundShown || title != shownTitle || text != shownText) {
            shownTitle = title
            shownText = text
            try {
                startForegroundCompat(build(this, title, text))
                foregroundShown = true
            } catch (_: Throwable) {
            }
        }
        syncWake()
        return START_STICKY
    }

    override fun onDestroy() {
        alive = false
        foregroundShown = false
        if (instance === this) instance = null
        releaseWake()
        try {
            stopForeground(true)
        } catch (_: Throwable) {
        }
        super.onDestroy()
    }

    /**
     * Android 10+ 显式带上前台服务类型（dataSync）：清单里已声明 foregroundServiceType="dataSync"，
     * 但 Android 14+ 在部分 HyperOS 固件上两参版 startForeground 会抛 MissingForegroundServiceTypeException，
     * 被 catch 吞掉后服务等于没进前台，很快被系统回收，看起来就像「保活开了又没开」。
     */
    private fun startForegroundCompat(n: Notification) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFY_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            startForeground(NOTIFY_ID, n)
        }
    }

    /** 传输中才持锁；空闲保活时立刻释放，避免整夜 CPU 常醒 */
    @Synchronized
    private fun syncWake() {
        if (workActive) acquireWake() else releaseWake()
    }

    @Synchronized
    private fun acquireWake() {
        if (!workActive) return
        if (wake?.isHeld == true) return
        try {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            val w = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, WAKE_TAG)
            w.setReferenceCounted(false)
            w.acquire(WAKE_TIMEOUT_MS)
            wake = w
        } catch (_: Throwable) {
        }
    }

    @Synchronized
    private fun releaseWake() {
        try {
            if (wake?.isHeld == true) wake?.release()
        } catch (_: Throwable) {
        }
        wake = null
    }
}
