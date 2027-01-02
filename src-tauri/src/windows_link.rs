// One program for every file (the owner, 2027-01-02: a file opened from Explorer while Omniweave runs came up in a second
// program window): a start with files hands them to the running window, which opens them in tabs and comes forward. A
// start without files still opens a window of its own (two documents side by side).
//
// How: every running copy has a hidden message window whose class name carries the app identifier; the new process finds
// them, picks the one whose main window was in front last, and sends it the paths with WM_COPYDATA. Anything that fails
// (no answer, a copy running as administrator) leaves the new process to open the files itself.

use std::path::PathBuf;
use std::sync::OnceLock;
use tauri::{AppHandle, Emitter, Manager};
use windows::core::{BOOL, HSTRING, PCWSTR};
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM};
use windows::Win32::Graphics::Gdi::ScreenToClient;
use windows::Win32::System::DataExchange::COPYDATASTRUCT;
use windows::Win32::UI::WindowsAndMessaging::*;

const MAGIC: usize = 0x6f6d_7731; // "omw1"
static APP: OnceLock<AppHandle> = OnceLock::new();

fn class_name(identifier: &str) -> HSTRING {
    HSTRING::from(format!("omniweave-open-{identifier}"))
}

/// Hand `files` to the running copy; true when it took them (this process then ends).
pub fn hand_over(identifier: &str, files: &[PathBuf]) -> bool {
    let class = class_name(identifier);
    let text = files.iter().map(|p| p.to_string_lossy()).collect::<Vec<_>>().join("\n");
    unsafe {
        let mut inboxes: Vec<(HWND, u32)> = Vec::new();
        let mut after = None;
        while let Ok(h) = FindWindowExW(None, after, &class, PCWSTR::null()) {
            let mut pid = 0;
            GetWindowThreadProcessId(h, Some(&mut pid));
            inboxes.push((h, pid));
            after = Some(h);
        }
        if inboxes.is_empty() {
            return false;
        }
        // top-level windows come front to back: the first one of a running copy was used last
        extern "system" fn each(h: HWND, out: LPARAM) -> BOOL {
            unsafe {
                if IsWindowVisible(h).as_bool() {
                    let mut pid = 0;
                    GetWindowThreadProcessId(h, Some(&mut pid));
                    (*(out.0 as *mut Vec<u32>)).push(pid);
                }
            }
            true.into()
        }
        let mut order: Vec<u32> = Vec::new();
        let _ = EnumWindows(Some(each), LPARAM(&mut order as *mut _ as isize));
        inboxes.sort_by_key(|(_, pid)| order.iter().position(|p| p == pid).unwrap_or(usize::MAX));
        let (to, pid) = inboxes[0];
        let _ = AllowSetForegroundWindow(pid);
        let bytes = text.as_bytes();
        let data = COPYDATASTRUCT { dwData: MAGIC, cbData: bytes.len() as u32, lpData: bytes.as_ptr() as *mut _ };
        let mut answer = 0usize;
        let sent = SendMessageTimeoutW(to, WM_COPYDATA, WPARAM(0), LPARAM(&data as *const _ as isize), SMTO_ABORTIFHUNG, 5000, Some(&mut answer));
        sent.0 != 0 && answer == 1
    }
}

extern "system" fn inbox(h: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    unsafe {
        if msg == WM_COPYDATA && l.0 != 0 {
            let d = &*(l.0 as *const COPYDATASTRUCT);
            if d.dwData == MAGIC && !d.lpData.is_null() {
                let text = String::from_utf8_lossy(std::slice::from_raw_parts(d.lpData as *const u8, d.cbData as usize)).into_owned();
                if let Some(app) = APP.get() {
                    // only files that are there, as at a start
                    let files: Vec<PathBuf> = text.lines().map(PathBuf::from).filter(|p| p.is_absolute() && p.is_file()).collect();
                    crate::launched().lock().unwrap().extend(files);
                    if let Some(win) = app.get_webview_window("main") {
                        let _ = win.unminimize();
                        let _ = win.show();
                        let _ = win.set_focus();
                    }
                    let _ = app.emit("launch-files", ());
                    return LRESULT(1);
                }
            }
        }
        DefWindowProcW(h, msg, w, l)
    }
}

/// Start listening (on the main thread, whose message loop serves the hidden window).
pub fn listen(app: &AppHandle) {
    let _ = APP.set(app.clone());
    let class = class_name(&app.config().identifier);
    unsafe {
        let wc = WNDCLASSW { lpfnWndProc: Some(inbox), lpszClassName: PCWSTR(class.as_ptr()), ..Default::default() };
        RegisterClassW(&wc);
        let _ = CreateWindowExW(WINDOW_EX_STYLE(0), &class, PCWSTR::null(), WINDOW_STYLE(0), 0, 0, 0, 0, None, None, None, None);
    }
}

/// Where the mouse is in this window's page (CSS px) when this window is the one under it, else None: what was dragged
/// out of another Omniweave window is dropped here (ui/windowLink.ts).
#[tauri::command]
pub fn cursor_here(window: tauri::WebviewWindow) -> Option<(f64, f64)> {
    let me = window.hwnd().ok()?;
    let scale = window.scale_factor().ok()?;
    let mut p = POINT::default();
    unsafe {
        GetCursorPos(&mut p).ok()?;
        let root = GetAncestor(WindowFromPoint(p), GA_ROOT);
        if root.0 as isize != me.0 as isize || !ScreenToClient(root, &mut p).as_bool() {
            return None;
        }
    }
    Some((p.x as f64 / scale, p.y as f64 / scale))
}
