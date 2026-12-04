# Flimmer

Watch movies and shows on your PC, phone and tablet, with the server, source search and player all running on your own devices.

[![Latest release](https://img.shields.io/github/v/release/Lampe332/flimmer)](https://github.com/Lampe332/flimmer/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/Lampe332/flimmer/total)](https://github.com/Lampe332/flimmer/releases)
[![Platforms](https://img.shields.io/badge/platform-Windows%20%7C%20Android-informational)](#download)
[![License](https://img.shields.io/github/license/Lampe332/flimmer)](LICENSE)

[![Download for Windows](https://img.shields.io/badge/Download-Windows-0078D6?style=for-the-badge)](https://github.com/Lampe332/flimmer/releases/latest)
[![Download for Android](https://img.shields.io/badge/Download-Android-3DDC84?style=for-the-badge)](https://github.com/Lampe332/flimmer/releases/latest)

No account and no cloud service. Flimmer ships without any sources: you add them from a marketplace of extensions. Version 1.1.0 is the first release meant to be downloaded and used as is.

![Flimmer on desktop: browsing, opening a title and starting playback](docs/images/desktop-demo.gif)

**Contents:** [Download](#download) · [Add a marketplace](#first-step-add-a-marketplace) · [First start](#first-start) · [Pair a phone](#pair-a-phone-or-tablet-with-your-pc) · [Features](#what-flimmer-does) · [Write an extension](#write-your-own-extension) · [Screenshots](#more-screenshots) · [Privacy](#privacy-and-security) · [Build](#building-from-source) · [Legal](#legal-notice)

## Download

Both files are on the [latest release](https://github.com/Lampe332/flimmer/releases/latest) page.

| Platform | File | Notes |
|---|---|---|
| Windows (PC) | `Flimmer_1.1.0_x64-setup.exe` | Installs per user. No admin rights needed. |
| Android (phone, tablet) | `Flimmer-1.1.0.apk` | arm64 devices. Allow installs from your browser or file manager when Android asks. |

The screenshots below show the German interface. Flimmer comes in 12 languages.

## First step: add a marketplace

A fresh Flimmer has no sources. The player, the source card and the download dialog will say that no extension is installed until you add some. So do this first:

1. Open **Settings, Extensions**.
2. Paste the marketplace link `https://github.com/Lampe332/flimmer-extensions`.
3. Press **Add**.
4. Install the extensions you want. One click installs, updates, switches off or removes one.

![Settings, Extensions: the marketplace link is added, 51 extensions are ready to install](docs/images/desktop-extensions.jpg)

You only need to do this once, on your PC. Phones and tablets you pair with it get the marketplace link and your extensions through sync. The Android app also works on its own: do the same four steps in its Settings.

<p align="center"><img src="docs/images/phone-extensions.jpg" alt="The same Extensions page on a phone" width="300"></p>

Once a day Flimmer checks for extension updates and marks the ones with a newer version.

## First start

1. **TMDB token.** Flimmer needs your own free TMDB API Read Access Token, and does not ship one. Create an account at themoviedb.org, copy the token from the API settings and paste it into the setup screen.
2. **VPN file for torrents (optional).** Pick a WireGuard `.conf` file in the setup. Flimmer keeps a copy in its own folder and runs torrents only through that tunnel. Without the file, no torrent starts.
3. **Torrents without a VPN.** Possible, but only as a deliberate setting. It is off by default.

## Pair a phone or tablet with your PC

1. On the PC, open **Settings, Phone & tablet**, switch on Wi-Fi access and press **Connect device**. A PIN and a QR code appear.
2. On the phone or tablet, open **Settings, Sync with PC**. Flimmer looks for the PC on your network. If it does not find it, type the address shown on the PC. Then enter the PIN.

![Settings, Phone & tablet: Wi-Fi access is on, the address for the phone, a QR code and a one-time PIN](docs/images/desktop-pair.jpg)

Paired devices share your watchlist, Continue watching, history and likes over your home Wi-Fi. Each device keeps working alone and catches up the next time it is on the same network.

Android 17 asks for permission to reach devices on your local network ("Nearby devices"). Allow it, or sync cannot find the PC.

## What Flimmer does

- **Browse and search.** Movies, shows, cast and trailers come from TMDB. Search by title, by person ("tom holland"), by short form ("lotr") or by describing what you feel like watching.
- **For you.** Home rows like "For you", "Because you liked" and "Liked, not watched yet" are built from your likes and your history. "Not interested" removes a title and similar ones.
- **Built-in player.** Your extensions find stream and torrent sources, and one source card lists them with live counts. Skip intro, skip recap and skip credits appear when a segment is known. Flimmer remembers your quality choice, up to 4K.
- **Torrents only through your own WireGuard tunnel.** If the tunnel drops, torrent traffic stops. Seeding is off.
- **Watchlist, history, statistics.** Progress is saved per title and per episode. A Statistics page shows what you watched.
- **Downloads and auto-downloads.** Save movies and episodes to disk, by hand or with rules.
- **Android without a PC.** The APK contains the server, source search, torrents and player. Tablets get a layout with a side rail.
- **Phone player with gestures.** Double tap left to go back 5 seconds, right to skip 10. Long press plays at 2x. Swipe for brightness and volume.

![Home screen with the "For you" row, built from a handful of liked titles](docs/images/desktop-for-you.jpg)

## Write your own extension

The **Builder** lives under **Settings, Extensions** on the PC and in the Android app. Load a template for a stream source or a torrent source, change the code, then test it with a search term. The Builder shows the hits, the console output and the line that failed. "Check links" opens each stream link to see whether it answers. When you are happy, install it locally. It shows up tagged "Local", and nobody else sees it.

![The Builder: a torrent source in the code editor, and a test run for "Big Buck Bunny" with 25 hits](docs/images/desktop-builder.jpg)

To share it, press "Export manifest" and open a pull request at [github.com/Lampe332/flimmer-extensions](https://github.com/Lampe332/flimmer-extensions). [docs/EXTENSIONS.md](docs/EXTENSIONS.md) describes the file format.

## More screenshots

<table>
  <tr>
    <td><img src="docs/images/desktop-title.jpg" alt="Title page of Sintel with Play, Trailer and Watchlist buttons"></td>
    <td><img src="docs/images/desktop-player.jpg" alt="Desktop player with the control bar visible"></td>
  </tr>
  <tr>
    <td align="center">Title page</td>
    <td align="center">Player</td>
  </tr>
</table>

<table>
  <tr>
    <td><img src="docs/images/phone-start.jpg" alt="Flimmer on a phone: home screen with bottom navigation" width="250"></td>
    <td><img src="docs/images/phone-player.jpg" alt="Phone player in portrait with controls" width="250"></td>
    <td><img src="docs/images/phone-player-settings.jpg" alt="Player settings sheet with speed, aspect ratio and sleep timer" width="250"></td>
  </tr>
  <tr>
    <td align="center">Phone home</td>
    <td align="center">Phone player</td>
    <td align="center">Player settings</td>
  </tr>
</table>

<p align="center"><img src="docs/images/phone-landscape.jpg" alt="Phone player in landscape with title and controls over the picture"></p>

<p align="center"><img src="docs/images/phone-demo.gif" alt="Phone player: controls, double tap to seek and the settings sheet" width="300"></p>

## Privacy and security

- The server binds to `127.0.0.1`. Wi-Fi access for other devices is off by default.
- Other devices pair with a PIN or QR code. PINs and tokens work once, and wrong PINs are rate limited.
- Only the PC can change the setup, the TMDB token, the VPN file and the download folder. A paired device cannot.
- Torrents run inside the program behind your own WireGuard tunnel, never over your normal connection.
- [docs/security.md](docs/security.md) has the threat model, the known gaps and what Flimmer does not protect against.

## Building from source

Most people only need the downloads above. If you want to build it yourself:

- `desktop/`: Tauri v2 app for Windows. Needs Rust (edition 2024), the MSVC build tools, Node.js, FFmpeg in `tools\ffmpeg\bin` and uBlock Origin Lite in `desktop\extensions\ubol`. The last two are not in the repository, see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Run `.\desktop\build-installer.ps1` in PowerShell. The installer lands in `target\release\bundle\nsis\`.
- `android/`: the standalone Android app. Needs the Android SDK with NDK, JDK 21 and the Rust target `aarch64-linux-android`. Run `.\android\build-apk.ps1`. The arm64 APK stays unsigned unless you add `android\gen\android\keystore.properties`. More in [docs/android.md](docs/android.md).
- `server/`: the Rust server (axum). The same code runs on the desktop and inside the Android app.
- `web/`: the interface, built with React, TypeScript and Vite. Run `npm install` once in this folder before building.
- `docs/`: API, security, Android, translations and other notes, mostly in German.

## Legal notice

Flimmer does not host, store or distribute movies or shows. It shows data from TMDB and opens sources that you add yourself through extensions. What you watch or download, and whether that is legal where you live, is up to you. Follow the laws of your country and respect the rights of creators.

This product uses the TMDB API but is not endorsed or certified by TMDB.

## License and thanks

Flimmer is licensed under the [GPL-3.0](LICENSE).

Thanks to Seanime Mobile, which the phone player's logic is based on. The torrent search follows the approach of tork by melqtx. Licenses and sources for all bundled software (FFmpeg, uBlock Origin Lite, librqbit, BoringTun, Tauri and more) are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
