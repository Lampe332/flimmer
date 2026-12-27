//! Installs a new version: starts the checked NSIS installer and closes Flimmer for it (`server/src/update.rs`
//! finds, loads and checks the file).

use std::{
    path::PathBuf,
    process::{Command, Stdio},
};

use flimmer::update::{Handover, InstallFuture, Installer};
use tauri::{AppHandle, Manager};

use crate::{Log, SAVE_GRACE};

/// Switches of Tauri's NSIS script: only a progress window, start Flimmer again afterwards, and keep everything of
/// the old version (without `/UPDATE` its uninstaller would run first).
const SWITCHES: [&str; 3] = ["/P", "/R", "/UPDATE"];

pub struct Nsis {
    pub app: AppHandle,
    pub log: Log,
}

impl Installer for Nsis {
    fn install(&self, file: PathBuf) -> InstallFuture<Handover> {
        let (app, log) = (self.app.clone(), self.log.clone());
        Box::pin(async move {
            let main = app.get_webview_window("main");
            // The installer ends a running Flimmer by itself, so the player has to save before it starts.
            if let Some(main) = &main {
                let _ = main.eval("window.dispatchEvent(new Event('flimmer:beforeclose'))");
                tokio::time::sleep(SAVE_GRACE).await;
            }
            let mut cmd = Command::new(&file);
            cmd.args(SWITCHES).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
            if let Some(dir) = file.parent() {
                cmd.current_dir(dir);
            }
            if let Err(e) = cmd.spawn() {
                log.line(format_args!("update: the installer does not start: {e}"));
                return Handover::Failed;
            }
            log.line("update: installer started, closing");
            if main.is_none_or(|m| m.close().is_err()) {
                app.exit(0);
            }
            Handover::Leaving
        })
    }
}
