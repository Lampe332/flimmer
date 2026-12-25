# Building from source

Most people only need the [downloads](https://github.com/Lampe332/flimmer/releases/latest). To build Flimmer yourself:

- `desktop/`: Tauri v2 app for Windows. Needs Rust (edition 2024), the MSVC build tools, Node.js, FFmpeg in `tools\ffmpeg\bin` and uBlock Origin Lite in `desktop\extensions\ubol`. The last two are not in the repository, see [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md). Run `.\desktop\build-installer.ps1` in PowerShell. The installer lands in `target\release\bundle\nsis\`.
- `android/`: the standalone Android app. Needs the Android SDK with NDK, JDK 21 and the Rust target `aarch64-linux-android`. Run `.\android\build-apk.ps1`. The arm64 APK stays unsigned unless you add `android\gen\android\keystore.properties`. More in [docs/android.md](android.md).
- `server/`: the Rust server (axum). The same code runs on the desktop and inside the Android app.
- `web/`: the interface, built with React, TypeScript and Vite. Run `npm install` once in this folder before building.
- `docs/`: API, security, Android, translations and other notes.
