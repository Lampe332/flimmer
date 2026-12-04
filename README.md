# Flimmer

Flimmer is a movie and TV app for Windows, Android phones and tablets. Everything runs on your own devices: the server, the source search and the player. No account, no cloud service. Version 1.1.0 is the first release that is meant to be downloaded and used as is.

![Flimmer on desktop: browsing, opening a title and starting playback](docs/images/desktop-demo.gif)

## Download

Get the latest files from the [GitHub Releases](https://github.com/Lampe332/flimmer/releases/latest) page:

| Platform | File | Notes |
|---|---|---|
| Windows (PC) | `Flimmer_1.1.0_x64-setup.exe` | Installs per user, no admin rights needed |
| Android (phone, tablet) | `Flimmer-1.1.0.apk` | arm64 devices. Allow installs from your browser or file manager when Android asks |

## First step after installing: add a marketplace

Flimmer comes without any sources. Until you add some, the player, the source card and the download dialog tell you that no extension is installed. Fix that first:

1. Open **Settings, Extensions**.
2. Paste this marketplace link: `https://github.com/Lampe332/flimmer-extensions`
3. Press **Add**.
4. Install the extensions you want. One click installs, updates, switches off or removes one.

Do this once on your PC. Phones and tablets that you pair with it get the marketplace link and your extensions through sync (see below). The Android app also works alone: do the same four steps in its own Settings.

Flimmer checks for extension updates once a day and marks the ones that have a newer version.

## First start

1. **TMDB token:** Flimmer needs your own free TMDB API Read Access Token. Create a TMDB account at themoviedb.org and copy the token from the API settings. The setup screen asks for it. Flimmer does not ship one.
2. **VPN file for torrents (optional):** select a WireGuard `.conf` file in the setup. Flimmer keeps a copy in its own folder. Torrents only run through that tunnel. Without the file, no torrent starts.
3. **Torrents without a VPN:** only as a deliberate setting, off by default.

## Pair a phone or tablet with your PC

1. On the PC, open **Settings, Phone & tablet** and press **Connect device**. A PIN appears.
2. On the phone or tablet, open **Settings, Sync with PC**. Flimmer finds the PC; type the address if it does not, then the PIN.

Paired devices share your watchlist, Continue watching, history and likes over your home Wi-Fi. Each device keeps working on its own and catches up the next time it is on the same network.

Android 17 asks for permission to reach devices on your local network ("Nearby devices"). Allow it, otherwise sync cannot find the PC.

## What Flimmer does

- **Browse and search:** movies, shows, cast and trailers come from TMDB. You can search by title, by person ("tom holland"), by short forms ("lotr") or by describing what you want to watch. The interface is available in 12 languages.
- **For you:** home rows like "For you", "Because you liked" and "Liked, not watched yet" are picked from your likes and what you watched. "Not interested" removes a title and similar ones.
- **Built-in player:** your installed extensions find stream and torrent sources, and one Source card lists them with live counts. Skip intro, skip recap and skip credits buttons appear when a segment is known. Your quality choice, up to 4K, is remembered.
- **Torrents only through your own WireGuard tunnel:** if the tunnel drops, torrent traffic stops. Seeding is off.
- **Watchlist, history, statistics:** progress is saved per title and per episode, and a Statistics page shows what you watched.
- **Downloads and auto-downloads:** save movies and episodes to disk, by hand or with rules.
- **Android without a PC:** the APK ships the server, source search, torrents and player. A tablet layout with a side rail is included.
- **Phone player with gestures:** double tap left to go back 5 seconds, right to skip ahead 10. Long press plays at 2x, swiping adjusts brightness and volume.

## Write your own extension

Under **Settings, Extensions, Builder** (PC and Android app) you can write an extension, test it and install it locally, tagged "Local", before anyone else sees it. Start from a template for a stream source or a torrent source. The Builder shows search hits, console output and the failing line, and "Check links" opens each stream link to see if it answers.

When it works, use "Export manifest" and open a pull request at [github.com/Lampe332/flimmer-extensions](https://github.com/Lampe332/flimmer-extensions). The file format is described in [docs/EXTENSIONS.md](docs/EXTENSIONS.md).

## Screenshots

### Desktop

<table>
  <tr>
    <td><img src="docs/images/desktop-start.jpg" alt="Home screen with a large featured title and rows of popular movies"></td>
    <td><img src="docs/images/desktop-title.jpg" alt="Title page of Sintel with Play, Trailer and Watchlist buttons"></td>
  </tr>
  <tr>
    <td align="center">Home</td>
    <td align="center">Title page</td>
  </tr>
  <tr>
    <td colspan="2"><img src="docs/images/desktop-player.jpg" alt="Desktop player with the control bar visible"></td>
  </tr>
  <tr>
    <td colspan="2" align="center">Player</td>
  </tr>
</table>

### Phone

<table>
  <tr>
    <td><img src="docs/images/phone-start.jpg" alt="Flimmer on a phone: home screen with bottom navigation" width="260"></td>
    <td><img src="docs/images/phone-player.jpg" alt="Phone player in portrait with controls" width="260"></td>
    <td><img src="docs/images/phone-player-settings.jpg" alt="Player settings sheet with speed, aspect ratio and sleep timer" width="260"></td>
  </tr>
  <tr>
    <td align="center">Home</td>
    <td align="center">Player</td>
    <td align="center">Player settings</td>
  </tr>
</table>

<p align="center"><img src="docs/images/phone-landscape.jpg" alt="Phone player in landscape with title and controls over the picture"></p>

<p align="center"><img src="docs/images/phone-demo.gif" alt="Phone player: controls, double tap to seek and the settings sheet" width="300"></p>

## Privacy and security

- The server binds to `127.0.0.1`. LAN mode for other devices is off by default.
- Other devices pair with a PIN or QR code. PINs and tokens work once, and wrong PINs are rate limited.
- Only the PC can change setup, the TMDB token, the VPN file and the download folder. A paired device cannot.
- Torrents run inside the program behind your own WireGuard tunnel, not over your normal connection.
- The threat model, known gaps and what Flimmer does not protect against are in [docs/security.md](docs/security.md).

## Building from source

Most people only need the downloads above. To build yourself:

- `desktop/`: Tauri v2 app for Windows. Needs Rust (edition 2024), the MSVC build tools, Node.js, FFmpeg in `tools\ffmpeg\bin` and uBlock Origin Lite in `desktop\extensions\ubol`. Neither of the last two is in the repository, see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Run `.\desktop\build-installer.ps1` in PowerShell. The installer lands in `target\release\bundle\nsis\`.
- `android/`: the standalone Android app. Needs the Android SDK with NDK, JDK 21 and the Rust target `aarch64-linux-android`. Run `.\android\build-apk.ps1`. The arm64 APK is unsigned unless you add `android\gen\android\keystore.properties`. More in [docs/android.md](docs/android.md).
- `server/`: the Rust server (axum). The same code runs on desktop and inside the Android app.
- `web/`: the interface, built with React, TypeScript and Vite. Run `npm install` once in this folder before building.
- `docs/`: API, security, Android, translations and other notes, mostly in German.

## Legal notice

Flimmer does not host, store or distribute movies or shows. It is a tool that shows data from TMDB and opens sources that you add yourself through extensions. What you watch or download, and whether that is legal where you live, is up to you. Follow the laws of your country and respect the rights of creators.

This product uses the TMDB API but is not endorsed or certified by TMDB.

## License and thanks

Flimmer is licensed under the [GPL-3.0](LICENSE).

Thanks to Seanime Mobile, which the phone player's logic is based on. The torrent search follows the approach of tork by melqtx. Licenses and sources for all bundled software (FFmpeg, uBlock Origin Lite, librqbit, BoringTun, Tauri and more) are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
