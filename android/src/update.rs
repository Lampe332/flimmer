//! Installs a new version through Android's own installer (the Kotlin class `UpdatePlugin`; `server/src/update.rs`
//! finds, loads and checks the file).

use std::path::PathBuf;

use flimmer::update::{Handover, InstallFuture, Installer};
use serde::{Deserialize, Serialize};
use tauri::{Wry, plugin::PluginHandle};

use crate::Log;

/// The Kotlin class `local.flimmer.app.UpdatePlugin`.
#[derive(Clone)]
pub struct Updater(pub PluginHandle<Wry>);

pub struct Apk {
    pub updater: Updater,
    pub log: Log,
}

#[derive(Serialize)]
struct File {
    path: PathBuf,
}

#[derive(Deserialize)]
struct Answer {
    value: bool,
}

impl Apk {
    fn yes(&self, command: &'static str) -> InstallFuture<bool> {
        let updater = self.updater.clone();
        Box::pin(async move { updater.0.run_mobile_plugin_async::<Answer>(command, ()).await.is_ok_and(|a| a.value) })
    }
}

impl Installer for Apk {
    fn allowed(&self) -> InstallFuture<bool> {
        self.yes("allowed")
    }

    fn ask(&self) -> InstallFuture<bool> {
        self.yes("ask")
    }

    /// Android ends this process when the new version is in place, so every answer means it is not.
    fn install(&self, path: PathBuf) -> InstallFuture<Handover> {
        let (updater, log) = (self.updater.clone(), self.log.clone());
        Box::pin(async move {
            match updater.0.run_mobile_plugin_async::<serde_json::Value>("install", File { path }).await {
                Ok(_) => Handover::Cancelled,
                Err(e) => {
                    log.line(format_args!("update: {e}"));
                    Handover::Failed
                }
            }
        })
    }
}
