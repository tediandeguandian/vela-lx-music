package cn.toside.music.mobile.watch

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.IBinder
import android.os.PowerManager

/**
 * 手表连接/传输期间的保活服务。
 *
 * 作用：
 *  1. 前台服务 + 常驻通知：把进程提到前台优先级，避免切到后台后被系统冻结或回收（MIUI 上尤其明显）；
 *  2. PARTIAL_WAKE_LOCK：分块传输靠蓝牙停等，CPU 一休眠就会把每块 ack 拖到秒级，持锁可保证传输节奏；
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

        fun isRunning(): Boolean = alive

        /** 启动或更新前台服务（已在运行则只更新通知文案） */
        fun start(ctx: Context, title: String, text: String) {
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

        /** 只刷新通知，不重启服务；服务没起就什么都不做 */
        fun update(ctx: Context, title: String, text: String) {
            if (!alive) return
            try {
                val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                nm.notify(NOTIFY_ID, build(ctx, title, text))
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
        // 必须尽快 startForeground，否则 startForegroundService 会被判 5s 超时
        try {
            startForeground(NOTIFY_ID, build(this, "LX音乐 · 手表连接中", "正在与手表保持连接"))
        } catch (_: Throwable) {
        }
        acquireWake()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val title = intent?.getStringExtra("title") ?: "LX音乐 · 手表连接中"
        val text = intent?.getStringExtra("text") ?: "正在与手表保持连接"
        try {
            startForeground(NOTIFY_ID, build(this, title, text))
        } catch (_: Throwable) {
        }
        acquireWake()
        return START_STICKY
    }

    override fun onDestroy() {
        alive = false
        releaseWake()
        try {
            stopForeground(true)
        } catch (_: Throwable) {
        }
        super.onDestroy()
    }

    private fun acquireWake() {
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

    private fun releaseWake() {
        try {
            if (wake?.isHeld == true) wake?.release()
        } catch (_: Throwable) {
        }
        wake = null
    }
}
