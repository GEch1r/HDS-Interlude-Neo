use std::sync::atomic::{AtomicBool, Ordering};
use tauri::Manager;

static CLOSE_TO_TRAY: AtomicBool = AtomicBool::new(true);
#[cfg(windows)]
static EXITING: AtomicBool = AtomicBool::new(false);
#[cfg(windows)]
const TRAY_ID: &str = "hdsi";
#[cfg(windows)]
const TRAY_TOOLTIP: &str = "HDSI · Interlude";

#[tauri::command]
fn client_platform_info() -> &'static str {
    std::env::consts::OS
}

#[tauri::command]
fn set_close_to_tray(enabled: bool) {
    CLOSE_TO_TRAY.store(enabled, Ordering::Relaxed);
}

#[tauri::command]
fn get_runtime_capabilities() -> serde_json::Value {
    serde_json::json!({
        "platform": std::env::consts::OS,
        "closeToTray": CLOSE_TO_TRAY.load(Ordering::Relaxed)
    })
}

fn main_window(app: &tauri::AppHandle) -> Result<tauri::WebviewWindow, String> {
    app.get_webview_window("main")
        .ok_or_else(|| "Main window is unavailable".to_string())
}

#[tauri::command]
fn minimize_main_window(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(not(mobile))]
    return main_window(&app)?.minimize().map_err(|err| err.to_string());
    #[cfg(mobile)]
    {
        let _ = app;
        Err("Window minimization is only available on desktop".into())
    }
}

#[tauri::command]
async fn hide_to_background(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "android")]
    return call_main_activity(&app, |env, activity| {
        env.call_method(activity, "moveToBackground", "()Z", &[])?.z()
    })
    .await?
    .then_some(())
    .ok_or_else(|| "Android could not move the task to the background".to_string());

    #[cfg(not(target_os = "android"))]
    return main_window(&app)?.hide().map_err(|err| err.to_string());
}

#[tauri::command]
fn show_main_window(app: tauri::AppHandle) -> Result<(), String> {
    let window = main_window(&app)?;
    window.show().map_err(|err| err.to_string())?;
    #[cfg(not(mobile))]
    window.unminimize().map_err(|err| err.to_string())?;
    window.set_focus().map_err(|err| err.to_string())?;
    Ok(())
}

#[tauri::command]
async fn notify_incoming_message(
    app: tauri::AppHandle,
    sender: String,
    preview: String,
) -> Result<(), String> {
    #[cfg(target_os = "android")]
    return call_main_activity(&app, move |env, activity| {
        let sender = env.new_string(sender)?;
        let preview = env.new_string(preview)?;
        env.call_method(
            activity,
            "postMessageNotification",
            "(Ljava/lang/String;Ljava/lang/String;)V",
            &[(&sender).into(), (&preview).into()],
        )?;
        Ok(())
    })
    .await;

    #[cfg(windows)]
    {
        let _ = preview;
        let window = main_window(&app)?;
        let visible = window.is_visible().map_err(|err| err.to_string())?;
        let minimized = window.is_minimized().map_err(|err| err.to_string())?;
        if !visible || minimized {
            if let Some(tray) = app.tray_by_id(TRAY_ID) {
                let sender: String = sender
                    .chars()
                    .filter(|ch| !ch.is_control())
                    .take(32)
                    .collect();
                tray.set_tooltip(Some(format!("{TRAY_TOOLTIP} — 来自 {sender} 的新消息")))
                    .map_err(|err| err.to_string())?;
            }
            if visible {
                window
                    .request_user_attention(Some(tauri::UserAttentionType::Informational))
                    .map_err(|err| err.to_string())?;
            }
        }
        Ok(())
    }
    #[cfg(not(any(windows, target_os = "android")))]
    {
        let _ = (app, sender, preview);
        Ok(())
    }
}

#[cfg(target_os = "android")]
async fn call_main_activity<T: Send + 'static>(
    app: &tauri::AppHandle,
    call: impl FnOnce(&mut jni::JNIEnv<'_>, &jni::objects::JObject<'_>) -> jni::errors::Result<T>
        + Send
        + 'static,
) -> Result<T, String> {
    let (send, mut receive) = tauri::async_runtime::channel(1);
    main_window(app)?
        .with_webview(move |webview| {
            webview.jni_handle().exec(move |env, activity, _| {
                let result = call(env, activity).map_err(|err| {
                    let _ = env.exception_clear();
                    err.to_string()
                });
                let _ = send.try_send(result);
            });
        })
        .map_err(|err| err.to_string())?;
    receive
        .recv()
        .await
        .ok_or_else(|| "Android activity is unavailable".to_string())?
}

#[cfg(windows)]
fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    use tauri::{
        menu::{Menu, MenuItem},
        tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    };

    let open = MenuItem::with_id(app, "open", "打开主界面", true, None::<&str>)?;
    let hide = MenuItem::with_id(app, "hide", "隐藏至后台托盘", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "彻底退出 HDSI", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &hide, &quit])?;
    let mut tray = TrayIconBuilder::with_id(TRAY_ID);
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray
        .tooltip(TRAY_TOOLTIP)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => {
                let _ = show_main_window(app.clone());
            }
            "hide" => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.hide();
                }
            }
            "quit" => {
                EXITING.store(true, Ordering::Relaxed);
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let _ = show_main_window(tray.app_handle().clone());
            }
        })
        .build(app)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(target_os = "android")]
    let builder = builder.plugin(
        tauri::plugin::Builder::<tauri::Wry>::new("hdsi-android-navigation")
            .on_navigation(|_, url| {
                // The Android JavaScript bridge is only for the bundled client and its dev server.
                matches!(url.scheme(), "http" | "https") && url.host_str() == Some("tauri.localhost")
                    || cfg!(debug_assertions)
                        && url.scheme() == "http"
                        && url.host_str() == Some("localhost")
                        && url.port() == Some(1420)
            })
            .build(),
    );
    #[cfg(windows)]
    let builder = builder.on_window_event(|window, event| {
        if window.label() != "main" {
            return;
        }
        match event {
            tauri::WindowEvent::CloseRequested { api, .. }
                if CLOSE_TO_TRAY.load(Ordering::Relaxed) && !EXITING.load(Ordering::Relaxed) =>
            {
                api.prevent_close();
                let _ = window.hide();
            }
            tauri::WindowEvent::Focused(true) => {
                let _ = window.request_user_attention(None);
                if let Some(tray) = window.app_handle().tray_by_id(TRAY_ID) {
                    let _ = tray.set_tooltip(Some(TRAY_TOOLTIP));
                }
            }
            _ => {}
        }
    });
    builder
        .setup(|_app| {
            #[cfg(windows)]
            setup_tray(_app)?;
            Ok(())
        })
        .on_permission_request(|_, _kind| {
            #[cfg(target_os = "android")]
            use tauri::webview::PermissionKind;
            use tauri::webview::PermissionResponse;

            // Wry's Android chrome client grants video after Android grants CAMERA.
            // Leave WebView2's camera prompt and screen picker to the runtime.
            match _kind {
                #[cfg(target_os = "android")]
                PermissionKind::Microphone => PermissionResponse::Deny,
                _ => PermissionResponse::Default,
            }
        })
        .invoke_handler(tauri::generate_handler![
            client_platform_info,
            set_close_to_tray,
            get_runtime_capabilities,
            minimize_main_window,
            hide_to_background,
            show_main_window,
            notify_incoming_message,
        ])
        .run(tauri::generate_context!())
        .expect("error while running HDSI Tauri application");
}
