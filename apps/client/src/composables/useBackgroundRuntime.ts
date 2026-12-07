import { invoke } from '@tauri-apps/api/core'
import { onMounted, onScopeDispose, reactive, ref, watch } from 'vue'

export type NotificationTarget = 'chat' | 'moments'

export interface AndroidHost {
  navigationReady?(): void
  isForeground?(): boolean
  ensureAudioPermission?(): boolean
  setKeepAliveEnabled(enabled: boolean): boolean
  isKeepAliveEnabled(): boolean
  isKeepAliveRunning(): boolean
  moveToBackground(): void
  isIgnoringBatteryOptimizations(): boolean
  requestIgnoreBatteryOptimizations(): void
  postMessageNotification(sender: string, content: string, target: NotificationTarget): void
}

interface BackgroundPreferences {
  closeToTray: boolean
  androidKeepAlive: boolean
  backgroundNotifications: boolean
}

const STORAGE_KEY = 'hdsi_neo_bg_runtime_v1'

function readPreferences(android: AndroidHost | undefined): BackgroundPreferences {
  let saved: Partial<BackgroundPreferences> | null = null
  try {
    saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null')
  } catch {}
  return {
    closeToTray: saved?.closeToTray !== false,
    androidKeepAlive: typeof saved?.androidKeepAlive === 'boolean'
      ? saved.androidKeepAlive
      : android?.isKeepAliveEnabled() ?? true,
    backgroundNotifications: saved?.backgroundNotifications !== false,
  }
}

export function useBackgroundRuntime() {
  const android = (window as Window & { HdsiAndroidHost?: AndroidHost }).HdsiAndroidHost
  const runtime = ref<'tauri-windows' | 'tauri-android' | 'web'>(android ? 'tauri-android' : 'web')
  const hasTauri = '__TAURI_INTERNALS__' in window
  const preferences = reactive(readPreferences(android))
  const batteryUnrestricted = ref(false)
  const keepAliveRunning = ref(false)
  const error = ref('')
  const webNotificationPermission = ref(typeof Notification === 'undefined' ? 'unavailable' : Notification.permission)

  function refreshBatteryStatus() {
    if (!android) return
    batteryUnrestricted.value = android.isIgnoringBatteryOptimizations()
    keepAliveRunning.value = android.isKeepAliveRunning()
  }

  function refreshWhenVisible() {
    if (!document.hidden) refreshBatteryStatus()
  }

  async function runAction(action: () => void | Promise<void>) {
    error.value = ''
    try {
      await action()
    } catch (cause) {
      console.warn('HDSI background action failed', cause)
      error.value = '无法完成后台操作，请重试。'
    }
  }

  onMounted(() => {
    if (android) {
      android.setKeepAliveEnabled(preferences.androidKeepAlive)
      refreshBatteryStatus()
    } else if (hasTauri) {
      void runAction(async () => {
        const info = await invoke<{ platform: string }>('get_runtime_capabilities')
        if (info.platform !== 'windows') return
        await invoke('set_close_to_tray', { enabled: preferences.closeToTray })
        runtime.value = 'tauri-windows'
      })
    }
  })

  watch(preferences, () => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(preferences))
    } catch {}
  })
  watch(() => preferences.closeToTray, enabled => {
    if (runtime.value === 'tauri-windows') void runAction(() => invoke('set_close_to_tray', { enabled }))
  })
  watch(() => preferences.androidKeepAlive, enabled => {
    if (!android) return
    void runAction(() => {
      android.setKeepAliveEnabled(enabled)
      refreshBatteryStatus()
    })
  })

  document.addEventListener('visibilitychange', refreshWhenVisible)
  window.addEventListener('focus', refreshBatteryStatus)
  window.addEventListener('hdsi-android-runtime', refreshBatteryStatus)
  onScopeDispose(() => {
    document.removeEventListener('visibilitychange', refreshWhenVisible)
    window.removeEventListener('focus', refreshBatteryStatus)
    window.removeEventListener('hdsi-android-runtime', refreshBatteryStatus)
  })

  function minimizeWindow() {
    if (runtime.value === 'tauri-windows') return runAction(() => invoke('minimize_main_window'))
  }

  function enterBackground() {
    return runAction(() => {
      if (hasTauri) return invoke('hide_to_background')
      android?.moveToBackground()
    })
  }

  function requestBatteryUnrestricted() {
    return runAction(() => android?.requestIgnoreBatteryOptimizations())
  }

  async function requestWebNotifications() {
    if (runtime.value === 'web' && typeof Notification !== 'undefined') {
      await runAction(async () => {
        webNotificationPermission.value = await Notification.requestPermission()
      })
    }
  }

  function isForeground() {
    return !document.hidden && (android?.isForeground?.() ?? document.hasFocus())
  }

  function notifyIfBackground(sender: string, text: string, target: NotificationTarget = 'chat') {
    if (!preferences.backgroundNotifications) return
    // The native host checks actual activity or window state, including a hidden tray window.
    if (hasTauri) {
      void invoke('notify_incoming_message', { sender, preview: text, target }).catch(cause => {
        console.warn('HDSI background notification failed', cause)
      })
    } else if (android) {
      android.postMessageNotification(sender, text, target)
    } else if (!isForeground() && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      try {
        const notification = new Notification(sender, { body: text })
        notification.onclick = () => {
          window.focus()
          window.dispatchEvent(new CustomEvent('hdsi-navigate-target', { detail: target }))
          notification.close()
        }
      } catch (cause) {
        console.warn('HDSI browser notification failed', cause)
      }
    }
  }

  return {
    runtime, preferences, batteryUnrestricted, keepAliveRunning, error, webNotificationPermission,
    minimizeWindow, enterBackground, requestBatteryUnrestricted, refreshBatteryStatus,
    requestWebNotifications, notifyIfBackground, isForeground, android,
  }
}
