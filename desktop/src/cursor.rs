//! Hides the mouse in the player for real.
//!
//! The page sets `cursor: none` once the mouse has rested, but Chromium applies a cursor change under a resting mouse
//! only while its window is the active one and it knows where the mouse is (`LocalFrameView::ShouldSetCursor`). Coming
//! over from a second screen without a click, the arrow stayed on the film. So the page also sends `cursor:hide` and
//! `cursor:show`, and in between an arrow resting on our window is taken away here.

use std::time::Duration;

use tauri::{Manager, WebviewWindow};
use tokio::sync::watch;
use webview2_com::{NavigationStartingEventHandler, WebMessageReceivedEventHandler, take_pwstr};
use windows::{
    Win32::{
        Foundation::{HWND, POINT},
        UI::WindowsAndMessaging::{
            CURSOR_SHOWING, CURSORINFO, GA_ROOT, GetAncestor, GetCursorInfo, GetForegroundWindow, SetCursor, WindowFromPoint,
        },
    },
    core::PWSTR,
};

use crate::Log;

const CHECK_EVERY: Duration = Duration::from_millis(150);

/// Where the mouse is, if an arrow (or any other cursor) is visible on `main` right now.
fn visible_on(main: HWND) -> Option<POINT> {
    let mut info = CURSORINFO { cbSize: size_of::<CURSORINFO>() as u32, ..Default::default() };
    // SAFETY: plain queries; `info` is a valid, sized struct.
    unsafe {
        GetCursorInfo(&mut info).ok()?;
        let shown = info.flags == CURSOR_SHOWING && !info.hCursor.is_invalid();
        (shown && GetAncestor(WindowFromPoint(info.ptScreenPos), GA_ROOT) == main).then_some(info.ptScreenPos)
    }
}

pub fn hide_when_asked(win: &WebviewWindow, log: Log) -> tauri::Result<()> {
    let (tx, mut wanted) = watch::channel(false);
    let blink = win.clone();
    win.with_webview(move |pw| {
        let left = tx.clone();
        // a reloaded page starts with a visible mouse
        let on_leave = NavigationStartingEventHandler::create(Box::new(move |_, _| {
            left.send_replace(false);
            Ok(())
        }));
        let on_message = WebMessageReceivedEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else { return Ok(()) };
            let mut text = PWSTR::null();
            // SAFETY: COM call on the WebView2 thread; `take_pwstr` frees the string.
            let text = unsafe {
                args.TryGetWebMessageAsString(&mut text)?;
                take_pwstr(text)
            };
            match text.as_str() {
                // a copied key was picked up while the browser is in front: the taskbar button blinks
                "attention" => _ = blink.request_user_attention(Some(tauri::UserAttentionType::Informational)),
                "cursor:hide" => _ = tx.send_replace(true),
                "cursor:show" => _ = tx.send_replace(false),
                _ => {}
            }
            Ok(())
        }));
        // SAFETY: COM calls on the WebView2 thread; the handlers live as long as the webview.
        unsafe {
            if let Ok(view) = pw.controller().CoreWebView2() {
                let _ = view.add_WebMessageReceived(&on_message, &mut 0);
                let _ = view.add_NavigationStarting(&on_leave, &mut 0);
            }
        }
    })?;

    let main = win.hwnd()?.0 as isize;
    let app = win.app_handle().clone();
    tauri::async_runtime::spawn(async move {
        while wanted.wait_for(|w| *w).await.is_ok() {
            let mut at = None;
            let mut logged = false;
            while *wanted.borrow() {
                tokio::time::sleep(CHECK_EVERY).await;
                let hwnd = HWND(main as _);
                let now = visible_on(hwnd);
                // twice at the same spot: a mouse on its way belongs to the page
                if now.is_some() && now == at && *wanted.borrow() {
                    if !logged {
                        logged = true;
                        // SAFETY: plain query.
                        let active = unsafe { GetForegroundWindow() } == hwnd;
                        log.line(format_args!("cursor left visible by the page, hiding it (window active: {active})"));
                    }
                    // SAFETY: sets the cursor of the thread that owns the window.
                    let _ = app.run_on_main_thread(|| _ = unsafe { SetCursor(None) });
                }
                at = now;
            }
        }
    });
    Ok(())
}
