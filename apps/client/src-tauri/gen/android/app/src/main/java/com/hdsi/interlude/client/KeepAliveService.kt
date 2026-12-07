package com.hdsi.interlude.client

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import java.util.concurrent.atomic.AtomicInteger

class KeepAliveService : Service() {
  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    createChannels(this)
    val notification = NotificationCompat.Builder(this, KEEP_ALIVE_CHANNEL)
      .setSmallIcon(R.drawable.ic_hdsi_notification)
      .setContentTitle("HDSI · Interlude 正在后台运行")
      .setContentText("保持实时消息接收与陪伴连接（点击返回对话）")
      .setContentIntent(openApp(this))
      .setOngoing(true)
      .setSilent(true)
      .setPriority(NotificationCompat.PRIORITY_LOW)
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
      .build()
    val serviceType = if (Build.VERSION.SDK_INT >= 29) ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC else 0
    try {
      ServiceCompat.startForeground(this, KEEP_ALIVE_NOTIFICATION, notification, serviceType)
    } catch (error: IllegalStateException) {
      return stopAfterStartFailure(error)
    } catch (error: SecurityException) {
      return stopAfterStartFailure(error)
    }

    // A sticky restart without an activity has no WebView or gateway session to keep alive.
    if (onStateChanged == null) {
      stopSelf()
      return START_NOT_STICKY
    }
    setRunning(true)
    return START_STICKY
  }

  private fun stopAfterStartFailure(error: Exception): Int {
    Log.w("HDSI", "Could not promote the keep-alive service", error)
    stopSelf()
    return START_NOT_STICKY
  }

  override fun onTimeout(startId: Int, fgsType: Int) {
    stopSelf()
    setRunning(false)
  }

  override fun onDestroy() {
    ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
    setRunning(false)
    super.onDestroy()
  }

  private fun setRunning(running: Boolean) {
    if (isRunning == running) return
    isRunning = running
    onStateChanged?.invoke()
  }

  companion object {
    private const val KEEP_ALIVE_CHANNEL = "hdsi_keepalive"
    private const val MESSAGE_CHANNEL = "hdsi_messages"
    private const val KEEP_ALIVE_NOTIFICATION = 1001
    private val messageId = AtomicInteger(2000)

    @Volatile
    var isRunning = false
      private set
    var onStateChanged: (() -> Unit)? = null

    private fun createChannels(context: Context) {
      if (Build.VERSION.SDK_INT < 26) return
      val manager = context.getSystemService(NotificationManager::class.java)
      manager.createNotificationChannels(listOf(
        NotificationChannel(KEEP_ALIVE_CHANNEL, "HDSI 后台在线服务", NotificationManager.IMPORTANCE_LOW)
          .apply { setShowBadge(false) },
        NotificationChannel(MESSAGE_CHANNEL, "HDSI 新消息通知", NotificationManager.IMPORTANCE_HIGH),
      ))
    }

    private fun openApp(context: Context, target: String = "chat", requestCode: Int = 0): PendingIntent {
      val intent = Intent(context, MainActivity::class.java)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        .putExtra("hdsi_target", target)
      return PendingIntent.getActivity(context, requestCode, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }

    fun postMessage(context: Context, sender: String, content: String, target: String) {
      if (Build.VERSION.SDK_INT >= 33 &&
        ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
      ) return
      createChannels(context)
      val id = messageId.incrementAndGet()
      val body = content.take(500)
      val notification = NotificationCompat.Builder(context, MESSAGE_CHANNEL)
        .setSmallIcon(R.drawable.ic_hdsi_notification)
        .setContentTitle(sender.take(100).ifBlank { "HDSI · Interlude" })
        .setContentText(body)
        .setStyle(NotificationCompat.BigTextStyle().bigText(body))
        .setContentIntent(openApp(context, target, id))
        .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
        .setCategory(NotificationCompat.CATEGORY_MESSAGE)
        .setPriority(NotificationCompat.PRIORITY_HIGH)
        .setDefaults(NotificationCompat.DEFAULT_ALL)
        .setAutoCancel(true)
        .build()
      NotificationManagerCompat.from(context).notify(id, notification)
    }
  }
}
