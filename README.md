# Flimmer

Watch movies and shows on your PC, phone and tablet. The server, the source search and the player all run on your own devices.

[![Latest release](https://img.shields.io/github/v/release/Lampe332/flimmer)](https://github.com/Lampe332/flimmer/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/Lampe332/flimmer/total)](https://github.com/Lampe332/flimmer/releases)
[![Platforms](https://img.shields.io/badge/platform-Windows%20%7C%20Android-informational)](#download)
[![License](https://img.shields.io/github/license/Lampe332/flimmer)](LICENSE)

[![Download for Windows](https://img.shields.io/badge/Download-Windows-0078D6?style=for-the-badge)](https://github.com/Lampe332/flimmer/releases/latest)
[![Download for Android](https://img.shields.io/badge/Download-Android-3DDC84?style=for-the-badge)](https://github.com/Lampe332/flimmer/releases/latest)

![Flimmer on desktop: the home screen, the free library, a title page for Sintel, then a 1946 film in the built-in player](docs/images/hero.gif)

No account. No cloud service. The free library works right away, with films and shows from public broadcasters and the Internet Archive. Any other source you add yourself from a marketplace of extensions.

**Contents:** [Quick start](#quick-start) · [Marketplace](#add-the-marketplace) · [First start](#first-start) · [Pair a device](#pair-a-phone-or-tablet) · [Features](#features) · [On your phone](#on-your-phone) · [Extensions](#write-your-own-extension) · [Privacy](#privacy-and-security) · [Build](#building-from-source) · [Legal](#legal-notice) · [License](#license-and-thanks)

## Quick start

1. **Install.** Get the files from the [latest release](https://github.com/Lampe332/flimmer/releases/latest).
2. **Add the marketplace.** Paste `https://github.com/Lampe332/flimmer-extensions` into **Settings, Sources**. Details are [below](#add-the-marketplace).
3. **Pair your phone.** Let phones connect in the PC settings, then scan the QR code or type the PIN. Details are [below](#pair-a-phone-or-tablet).

## Download

| Platform | File | Notes |
|---|---|---|
| Windows 10/11 | `Flimmer_<version>_x64-setup.exe` | Installs per user. No admin rights needed. |
| Android (phone, tablet) | `Flimmer-<version>.apk` | arm64 devices. Allow installs from your browser or file manager when Android asks. |

Flimmer comes in 12 languages.

## Add the marketplace

Apart from the free library, a fresh Flimmer has no sources. The player, the source card and the download dialog tell you that no extension is installed until you add some.

1. Open **Settings, Sources**.
2. Paste the marketplace link `https://github.com/Lampe332/flimmer-extensions`.
3. Press **Add**.
4. Install the extensions you want. One click installs, updates, switches off or removes an extension.

![Settings, Sources: the marketplace link is entered and 51 extensions are ready to install](docs/images/desktop-extensions.jpg)

Do this once, on your PC. Paired phones and tablets get the marketplace link and your extensions through sync. The Android app also works alone. Repeat the four steps in its Settings.

<p align="center"><img src="docs/images/phone-extensions.jpg" alt="The Sources page in the Android app with the marketplace link added" width="260"></p>

Flimmer checks for extension updates once a day and marks any extension that has a newer version.

## First start

1. **TMDB token.** Flimmer does not ship one. Create a free account at themoviedb.org, copy your API Read Access Token from the API settings and paste it into the setup screen.
2. **VPN file for torrents (optional).** Pick a WireGuard `.conf` file in the setup. Flimmer keeps a copy in its own folder and sends torrent traffic only through that tunnel. Without the file, no torrent starts.
3. **Torrents without a VPN.** Possible, but only as a deliberate setting. It is off by default.

## Pair a phone or tablet

1. On the PC, open **Settings, Devices**, allow phones and tablets to connect and press **Connect a device**. A QR code and a PIN appear.
2. Scan the code with the phone's camera. It opens Flimmer. You can also open **Settings, Devices** on the phone, pick the PC that Flimmer found and type the PIN. If it finds nothing, type the address shown on the PC.

![Settings, Devices: phones and tablets may connect, with a QR code and a one-time PIN](docs/images/desktop-pair.jpg)

Paired devices share your watchlist, your own lists, Continue watching, history and likes over your home Wi-Fi. A change on one device shows up on the others within a second or two while both are open. Stop a film on the PC and the phone offers to continue at the same spot. Each device also works alone and catches up the next time it is on the same network.

Android 17 asks for permission to reach devices on your local network ("Nearby devices"). Allow it, or sync cannot find the PC.

## Features

### Browse and search

The home screen opens with a large title and a Top 10 row. Movies, shows, cast and trailers come from TMDB. Results appear while you type. Search by title, by person ("tom holland"), by short form ("lotr") or by describing what you feel like watching.

![Desktop home screen with a large featured title, the search field and a Continue watching row](docs/images/desktop-home.jpg)

Not sure what to watch? The finder on the home screen asks a few quick questions and suggests something. Filters narrow movies and shows by streaming service, year, rating and runtime.

### Free library

Films and shows from the online libraries of ARD, ZDF, ARTE, 3sat, ORF, SRF, KiKA and the regional channels, plus public domain films from the Internet Archive. All of it is legal to watch and needs no extension. Most of the broadcaster content is in German. Some of it only plays in the broadcaster's own country, and some only in the evening because of its age rating. [docs/free-sources.md](docs/free-sources.md) explains where it comes from.

![The free library with a film of the day, tabs for films, series, documentaries, kids and classics, and a row of new films](docs/images/desktop-library.jpg)

### Title pages

Each title has Play, Save, Trailer and Like. Download, Mark as watched and the rest sit in the menu next to them. It also shows which streaming services have the title in your country.

![Title page for Sintel with Play, Saved and Trailer buttons, where to watch it and the cast](docs/images/desktop-title.jpg)

### Built-in player

Your extensions find stream and torrent sources. One source card lists them with live counts. Skip intro, skip recap and skip credits show up when Flimmer knows the segment. It remembers your quality choice, up to 4K.

![Desktop player with the control bar open: seek bar, volume, subtitles, settings, picture in picture and fullscreen](docs/images/desktop-player.jpg)

### For you

Home rows such as "For you", "Because you liked" and "Liked, not watched yet" are built from your likes and your history. "Not interested" removes a title and similar ones.

![Home screen with the "For you" row built from a few liked titles, above "Liked, not watched yet"](docs/images/desktop-for-you.jpg)

### More

- **Torrents only through your own WireGuard tunnel.** If the tunnel drops, torrent traffic stops. Seeding is off.
- **Lists and calendar.** Make your own lists and see when new episodes and films come out.
- **Import.** Bring your watchlist and the titles you have seen from Letterboxd, IMDb or Trakt as a CSV file.
- **Watchlist, history, statistics.** Progress is saved per title and per episode. A Statistics page shows what you watched.
- **Downloads and auto-downloads.** Save movies and episodes to disk, by hand or with rules.
- **Android without a PC.** The APK contains the server, the source search, torrents and the player. Tablets get a layout with a side rail.

## On your phone

The phone player has gestures. Double tap the left side to go back, the right side to skip ahead. How far it jumps is up to you, from 5 to 30 seconds. Long press plays at 2x. Swipe for brightness and volume.

<table>
  <tr>
    <td><img src="docs/images/phone-home.jpg" alt="Android home screen with Trending today, Continue watching, a For you row and bottom navigation" width="260"></td>
    <td><img src="docs/images/phone-player.jpg" alt="Android player in portrait with seek controls above the title and the plot of a 1946 film" width="260"></td>
    <td><img src="docs/images/phone-player-settings.jpg" alt="Player settings sheet with audio, subtitles, quality, speed, aspect and sleep timer" width="260"></td>
  </tr>
  <tr>
    <td align="center">Home</td>
    <td align="center">Player</td>
    <td align="center">Player settings</td>
  </tr>
</table>

## Write your own extension

The **Builder** lives under **Settings, Sources**, on the PC and in the Android app. Load a template for a stream source or a torrent source and change the code. Then test it with a search term. The Builder shows the hits, the console output and the line that failed. "Check links" opens each stream link to see whether it answers.

When it works, install it locally. It shows up tagged "Local", and nobody else sees it.

![The Builder with the template of a torrent source in the code editor](docs/images/desktop-builder.jpg)

To share it, press "Export manifest" and open a pull request at [github.com/Lampe332/flimmer-extensions](https://github.com/Lampe332/flimmer-extensions). [docs/EXTENSIONS.md](docs/EXTENSIONS.md) describes the file format.

## Privacy and security

- The server binds to `127.0.0.1`. Wi-Fi access for other devices is off by default.
- Other devices pair with a PIN or QR code. PINs and tokens work once, and wrong PINs are rate limited.
- Only the PC can change the setup, the TMDB token, the VPN file and the download folder. A paired device cannot.
- Torrents run inside the program behind your own WireGuard tunnel, never over your normal connection.
- [docs/security.md](docs/security.md) has the threat model, the known gaps and what Flimmer does not protect against.

## Building from source

Most people only need the downloads above. To build it yourself:

- `desktop/`: Tauri v2 app for Windows. Needs Rust (edition 2024), the MSVC build tools, Node.js, FFmpeg in `tools\ffmpeg\bin` and uBlock Origin Lite in `desktop\extensions\ubol`. The last two are not in the repository, see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Run `.\desktop\build-installer.ps1` in PowerShell. The installer lands in `target\release\bundle\nsis\`.
- `android/`: the standalone Android app. Needs the Android SDK with NDK, JDK 21 and the Rust target `aarch64-linux-android`. Run `.\android\build-apk.ps1`. The arm64 APK stays unsigned unless you add `android\gen\android\keystore.properties`. More in [docs/android.md](docs/android.md).
- `server/`: the Rust server (axum). The same code runs on the desktop and inside the Android app.
- `web/`: the interface, built with React, TypeScript and Vite. Run `npm install` once in this folder before building.
- `docs/`: API, security, Android, translations and other notes.

## Legal notice

Flimmer does not host, store or distribute movies or shows. It shows data from TMDB and opens sources that you add yourself through extensions. What you watch or download, and whether that is legal where you live, is up to you. Follow the laws of your country and respect the rights of creators.

This product uses the TMDB API but is not endorsed or certified by TMDB.

## License and thanks

Flimmer is licensed under the [GPL-3.0](LICENSE).

Thanks to Seanime Mobile, which the phone player's logic is based on. The torrent search follows the approach of tork by melqtx. Licenses and sources for all bundled software (FFmpeg, uBlock Origin Lite, librqbit, BoringTun, Tauri and more) are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
