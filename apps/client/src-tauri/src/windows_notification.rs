use std::{cell::RefCell, mem::size_of};
use tauri::AppHandle;
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, WPARAM},
    UI::{
        Shell::{
            DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass, Shell_NotifyIconW, NIF_ICON,
            NIF_INFO, NIF_MESSAGE, NIF_TIP, NIIF_INFO, NIM_ADD, NIM_DELETE, NIM_MODIFY,
            NIN_BALLOONHIDE, NIN_BALLOONTIMEOUT, NIN_BALLOONUSERCLICK, NOTIFYICONDATAW,
        },
        WindowsAndMessaging::{LoadIconW, IDI_APPLICATION, WM_APP, WM_LBUTTONUP, WM_NCDESTROY},
    },
};

const ICON_ID: u32 = 1;
const CALLBACK: u32 = WM_APP + 7;

thread_local! {
    static NOTIFICATION: RefCell<Option<(AppHandle, String)>> = const { RefCell::new(None) };
}

pub(super) fn truncate_utf16(text: &str, limit: usize) -> String {
    let mut left = limit;
    text.chars()
        .take_while(|ch| {
            let width = ch.len_utf16();
            if width > left {
                return false;
            }
            left -= width;
            true
        })
        .collect()
}

fn icon_data(hwnd: HWND) -> NOTIFYICONDATAW {
    NOTIFYICONDATAW {
        cbSize: size_of::<NOTIFYICONDATAW>() as u32,
        hWnd: hwnd,
        uID: ICON_ID,
        ..Default::default()
    }
}

fn write_text(buffer: &mut [u16], text: &str) {
    let text = truncate_utf16(text, buffer.len() - 1);
    for (slot, unit) in buffer.iter_mut().zip(text.encode_utf16()) {
        *slot = unit;
    }
}

fn remove(hwnd: HWND) -> Option<(AppHandle, String)> {
    // This runs on the main window thread, including when the window is destroyed.
    unsafe {
        Shell_NotifyIconW(NIM_DELETE, &icon_data(hwnd));
        RemoveWindowSubclass(hwnd, Some(on_window_message), ICON_ID as usize);
    }
    NOTIFICATION.with(|current| current.take())
}

unsafe extern "system" fn on_window_message(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _: usize,
    _: usize,
) -> LRESULT {
    if msg == WM_NCDESTROY {
        remove(hwnd);
    }
    if msg == CALLBACK && wparam == ICON_ID as usize {
        match lparam as u32 {
            NIN_BALLOONUSERCLICK | WM_LBUTTONUP => {
                if let Some((app, target)) = remove(hwnd) {
                    let _ = super::open_notification_target(&app, Some(&target));
                }
            }
            NIN_BALLOONHIDE | NIN_BALLOONTIMEOUT => {
                remove(hwnd);
            }
            _ => {}
        }
        return 0;
    }
    unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) }
}

pub(super) fn show(
    hwnd: HWND,
    app: AppHandle,
    sender: &str,
    preview: &str,
    target: &str,
) -> Result<(), String> {
    // Use a transient shell icon for the balloon so the portable build also receives clicks.
    let needs_icon = NOTIFICATION.with(|current| current.borrow().is_none());
    let mut data = icon_data(hwnd);
    if needs_icon {
        data.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP;
        data.uCallbackMessage = CALLBACK;
        write_text(&mut data.szTip, super::TRAY_TOOLTIP);
        unsafe {
            data.hIcon = LoadIconW(std::ptr::null_mut(), IDI_APPLICATION);
            if SetWindowSubclass(hwnd, Some(on_window_message), ICON_ID as usize, 0) == 0 {
                return Err("Could not attach the Windows notification callback".into());
            }
            if Shell_NotifyIconW(NIM_ADD, &data) == 0 {
                remove(hwnd);
                return Err("Could not register the Windows notification icon".into());
            }
        }
    }
    NOTIFICATION.with(|current| current.replace(Some((app, target.into()))));
    data.uFlags = NIF_INFO;
    data.dwInfoFlags = NIIF_INFO;
    write_text(&mut data.szInfoTitle, sender);
    write_text(&mut data.szInfo, preview);
    if unsafe { Shell_NotifyIconW(NIM_MODIFY, &data) } == 0 {
        remove(hwnd);
        return Err("Windows could not display the notification".into());
    }
    Ok(())
}
