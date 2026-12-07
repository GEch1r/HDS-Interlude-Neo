package com.hdsi.interlude.client

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.util.Log
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.Keep
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  override val handleBackNavigation = false
  private var appWebView: WebView? = null
  @Volatile private var isActivityInForeground = false
  private var navigationReady = false
  private var pendingTarget: String? = null
  private var audioRequestPending = false
  private val preferences by lazy { getSharedPreferences("hdsi_background", MODE_PRIVATE) }
  private val keepAliveEnabled get() = preferences.getBoolean("keep_alive", true)
  private val notificationPermission =
    registerForActivityResult(ActivityResultContracts.RequestPermission()) {}

  private val audioPermission =
    registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
      audioRequestPending = false
      appWebView?.evaluateJavascript(
        "window.dispatchEvent(new CustomEvent('hdsi-android-audio-permission', { detail: $granted }))",
        null,
      )
    }

  private fun readNotificationTarget(intent: Intent) {
    val target = intent.getStringExtra("hdsi_target")
    intent.removeExtra("hdsi_target")
    if (target == "chat" || target == "moments") pendingTarget = target
    dispatchNotificationTarget()
  }

  private fun dispatchNotificationTarget() {
    val webView = appWebView ?: return
    val target = pendingTarget ?: return
    if (!navigationReady) return
    pendingTarget = null
    webView.evaluateJavascript(
      "window.dispatchEvent(new CustomEvent('hdsi-navigate-target', { detail: '$target' }))",
      null,
    )
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    readNotificationTarget(intent)
  }

  private val serviceStateChanged: () -> Unit = {
    if (!isActivityInForeground) updateBackgroundWebView()
    appWebView?.evaluateJavascript("window.dispatchEvent(new Event('hdsi-android-runtime'))", null)
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge(
      statusBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
      navigationBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
    )
    super.onCreate(savedInstanceState)
    KeepAliveService.onStateChanged = serviceStateChanged
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        val webView = appWebView
        if (webView == null) {
          finishBack(this)
          return
        }
        webView.evaluateJavascript(
          "window.dispatchEvent(new CustomEvent('hdsi-android-back', { cancelable: true }))"
        ) { unhandled ->
          if (unhandled != "false" && isActivityInForeground) finishBack(this)
        }
      }
    })
    val content = findViewById<View>(android.R.id.content)
    content.setBackgroundColor(Color.rgb(13, 13, 15))
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
      val safe = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or
          WindowInsetsCompat.Type.displayCutout() or
          WindowInsetsCompat.Type.ime()
      )
      // Fit the WebView even on WebView versions without CSS system-bar insets.
      view.setPadding(safe.left, safe.top, safe.right, safe.bottom)
      WindowInsetsCompat.CONSUMED
    }
    ViewCompat.requestApplyInsets(content)
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    appWebView = webView
    navigationReady = false
    readNotificationTarget(intent)
    webView.addJavascriptInterface(HdsiAndroidBridge(), "HdsiAndroidHost")
  }

  override fun onResume() {
    super.onResume()
    isActivityInForeground = true
    appWebView?.resumeTimers()
    readNotificationTarget(intent)
    appWebView?.evaluateJavascript("window.dispatchEvent(new Event('hdsi-android-resume'))", null)
    syncKeepAlive()
  }

  override fun onPause() {
    isActivityInForeground = false
    super.onPause()
    updateBackgroundWebView()
  }

  override fun onDestroy() {
    if (KeepAliveService.onStateChanged === serviceStateChanged) {
      KeepAliveService.onStateChanged = null
    }
    appWebView?.removeJavascriptInterface("HdsiAndroidHost")
    appWebView = null
    super.onDestroy()
  }

  private fun updateBackgroundWebView() {
    if (keepAliveEnabled && KeepAliveService.isRunning) {
      appWebView?.onResume()
      appWebView?.resumeTimers()
    } else {
      appWebView?.onPause()
    }
  }

  private fun finishBack(callback: OnBackPressedCallback) {
    if (keepAliveEnabled && moveToBackground()) return
    callback.isEnabled = false
    try {
      onBackPressedDispatcher.onBackPressed()
    } finally {
      callback.isEnabled = true
    }
  }

  private fun syncKeepAlive() {
    val intent = Intent(this, KeepAliveService::class.java)
    if (!keepAliveEnabled) {
      stopService(intent)
    } else if (isActivityInForeground && !KeepAliveService.isRunning) {
      try {
        ContextCompat.startForegroundService(this, intent)
      } catch (error: IllegalStateException) {
        Log.w("HDSI", "Could not start the foreground service", error)
      } catch (error: SecurityException) {
        Log.w("HDSI", "Foreground service permission unavailable", error)
      }
    }
  }

  private fun requestNotificationPermission() {
    if (isActivityInForeground && Build.VERSION.SDK_INT >= 33 &&
      ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED &&
      !preferences.getBoolean("notification_prompted", false)
    ) {
      preferences.edit().putBoolean("notification_prompted", true).apply()
      notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
    }
  }

  @Keep
  fun moveToBackground(): Boolean = moveTaskToBack(true)

  @Keep
  fun postMessageNotification(sender: String, content: String, target: String) {
    if (!isActivityInForeground) KeepAliveService.postMessage(this, sender, content, target)
  }

  @Keep
  inner class HdsiAndroidBridge {
    @JavascriptInterface
    fun navigationReady() = runOnUiThread {
      navigationReady = true
      dispatchNotificationTarget()
    }

    @JavascriptInterface
    fun isForeground(): Boolean = isActivityInForeground

    @JavascriptInterface
    fun ensureAudioPermission(): Boolean {
      if (ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.RECORD_AUDIO) ==
        PackageManager.PERMISSION_GRANTED
      ) return true
      runOnUiThread {
        if (!audioRequestPending) {
          audioRequestPending = true
          audioPermission.launch(Manifest.permission.RECORD_AUDIO)
        }
      }
      return false
    }

    @JavascriptInterface
    fun setKeepAliveEnabled(enabled: Boolean): Boolean {
      preferences.edit().putBoolean("keep_alive", enabled).apply()
      runOnUiThread {
        syncKeepAlive()
        if (keepAliveEnabled) requestNotificationPermission()
        if (!isActivityInForeground) updateBackgroundWebView()
      }
      return enabled
    }

    @JavascriptInterface
    fun isKeepAliveEnabled(): Boolean = keepAliveEnabled

    @JavascriptInterface
    fun isKeepAliveRunning(): Boolean = KeepAliveService.isRunning

    @JavascriptInterface
    fun moveToBackground() = runOnUiThread { this@MainActivity.moveToBackground() }

    @JavascriptInterface
    fun isIgnoringBatteryOptimizations(): Boolean =
      getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName)

    @JavascriptInterface
    fun requestIgnoreBatteryOptimizations() = runOnUiThread {
      try {
        startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
      } catch (_: ActivityNotFoundException) {
        startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
      } catch (_: SecurityException) {
        startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
      }
    }

    @JavascriptInterface
    fun postMessageNotification(sender: String, content: String, target: String) =
      runOnUiThread { this@MainActivity.postMessageNotification(sender, content, target) }
  }
}
