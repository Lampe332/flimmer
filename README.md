# Flimmer

Watch movies and shows on Windows and Android. Keep your lists and playback progress in sync over Wi-Fi, or use either device on its own. You don't need a Flimmer account.

[Download Flimmer](https://github.com/Lampe332/flimmer/releases/latest) · [Add sources](#add-sources) · [Connect a phone](#connect-a-phone-or-tablet)

[![Latest release](https://img.shields.io/github/v/release/Lampe332/flimmer)](https://github.com/Lampe332/flimmer/releases/latest)
[![License](https://img.shields.io/github/license/Lampe332/flimmer)](LICENSE)

![Flimmer: movies and shows on your own devices](docs/images/banner.png)

![Flimmer on a PC: the home screen, a title page, a phone asking to connect, and the player](docs/images/hero.gif)

- **Sync over your Wi-Fi.** Watchlist, lists, history and progress. Stop on the PC, continue on the phone.
- **Works alone too.** The Android app doesn't need the PC.
- **Updates in the app.** A window tells you when there is a new version and what changed. It downloads and installs when you say so.
- **Live subtitles (Windows).** For videos that come without any. Your PC listens and writes them while you watch. The speech model is a separate download in the settings, 190 MB to 1.6 GB.

## Install

Get the file from the [latest release](https://github.com/Lampe332/flimmer/releases/latest).

| | File | Needs |
|---|---|---|
| Windows | `Flimmer_<version>_x64-setup.exe` | Windows 10 or 11. The installer isn't signed, so Windows may warn you. |
| Android | `Flimmer-<version>.apk` | Android 8 or newer, arm64 |

**Connecting a phone to a PC?** Choose [Connect to PC](#connect-a-phone-or-tablet) during setup. Your phone gets the TMDB key and extensions from that PC.

For a standalone setup, Flimmer asks for a TMDB key to look up titles and covers. Create a free account at [TMDB](https://www.themoviedb.org), then copy your API key or API read access token from [API settings](https://www.themoviedb.org/settings/api). On Windows, Flimmer can fill in the key from the clipboard.

## Add sources

Flimmer ships without stream or torrent extensions. During setup or later in **Settings → Sources**, paste the link to the [Flimmer Marketplace](https://github.com/Lampe332/flimmer-extensions).

```text
https://github.com/Lampe332/flimmer-extensions
```

Press **Add**, then **Install** beside a provider in **Marketplace**. Open a movie or episode to see the available sources. You can switch providers on or off under **Installed**.

**Updating from 1.5.0?** Keep your marketplace link. Update Flimmer on both devices to get the improved stream checks. Version 1.5.1 also fixes missed playlists on Android for Braflix and VixSrc. Use **Update all** under **Settings → Sources** when extension updates are available.

## Connect a phone or tablet

![A PC and a phone showing the same number, with Allow and Decline on the PC](docs/images/connect.jpg)

1. On the PC, open **Settings → Devices** and press **Connect a device**. If the Windows firewall blocks Flimmer, it tells you and asks Windows to let it through.
2. On the phone, choose **Connect to PC** on first start, or open **Settings → Devices** later. Tap your PC in the list, or scan the code with the camera.
3. Check that both show the same number, then click **Allow** on the PC.

The phone takes the TMDB key, your lists and the extensions from the PC. Both need to be on the same Wi-Fi, and syncing only happens while Flimmer is open on the PC.

<p>
  <img src="docs/images/phone-home.jpg" alt="Home screen on a phone" width="200">
  <img src="docs/images/phone-title.jpg" alt="Title page on a phone, with where to watch" width="200">
  <img src="docs/images/phone-player.jpg" alt="Player on a phone" width="200">
</p>

## Good to know

- The [interface supports 12 languages](web/src/i18n/index.ts), including English and German. Audio and subtitle languages depend on the source.
- Torrents only start with your own WireGuard file, unless you turn that off.
- One person maintains this. Bugs and ideas are welcome in the [issues](https://github.com/Lampe332/flimmer/issues).

## Docs

[Write an extension](docs/EXTENSIONS.md) · [Build from source](docs/building.md) · [Security](docs/security.md) (German) · [API](docs/API.md)

## Legal

Flimmer hosts no movies or shows. What you open through extensions is up to you, so follow the laws of your country and respect the rights of creators.

This product uses the TMDB API but is not endorsed or certified by TMDB.

[GPL-3.0](LICENSE). The phone player builds on the logic of Seanime Mobile, and the torrent search follows tork by melqtx. Everything else that ships with Flimmer is in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
