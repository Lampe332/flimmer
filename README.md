![Flimmer: movies and shows on your own devices](docs/images/banner.png)

# Flimmer

Watch movies and shows on your PC, phone and tablet. Everything runs on your own devices, and there is no Flimmer account.

[![Latest release](https://img.shields.io/github/v/release/Lampe332/flimmer)](https://github.com/Lampe332/flimmer/releases/latest)
[![License](https://img.shields.io/github/license/Lampe332/flimmer)](LICENSE)

![Flimmer on a PC: the home screen, the free library, a title page and a 1946 film in the player](docs/images/hero.gif)

- **Free library.** Films and shows from ARD, ZDF, ARTE, 3sat, ORF and SRF, plus public domain films from the Internet Archive. Mostly in German, and some titles only play in the broadcaster's own country.
- **Sync over your Wi-Fi.** Watchlist, lists, history and progress. Stop on the PC, continue on the phone.
- **Works alone too.** The Android app doesn't need the PC.
- **Extensions.** Any other source is something you add yourself.

## Install

Get the file from the [latest release](https://github.com/Lampe332/flimmer/releases/latest).

| | File | Needs |
|---|---|---|
| Windows | `Flimmer_<version>_x64-setup.exe` | Windows 10 or 11. The installer isn't signed, so Windows may warn you. |
| Android | `Flimmer-<version>.apk` | Android 8 or newer, arm64 |

On first start Flimmer asks for a TMDB token, which is where titles and covers come from. Create a free account at [themoviedb.org](https://www.themoviedb.org), then copy the API Read Access Token from your API settings.

To connect a phone or tablet, open **Settings, Devices** on the PC, press **Connect a device** and scan the code. The phone takes the TMDB token from the PC.

<p>
  <img src="docs/images/phone-home.jpg" alt="Home screen on a phone" width="200">
  <img src="docs/images/phone-library.jpg" alt="Free library on a phone" width="200">
  <img src="docs/images/phone-title.jpg" alt="Title page on a phone, with where to watch" width="200">
  <img src="docs/images/phone-player.jpg" alt="Player on a phone" width="200">
</p>

## Good to know

- Extensions go in under **Settings, Sources**. Paste the link of a marketplace, for example [flimmer-extensions](https://github.com/Lampe332/flimmer-extensions).
- Torrents only start with your own WireGuard file, unless you turn that off.
- One person maintains this. Bugs and ideas are welcome in the [issues](https://github.com/Lampe332/flimmer/issues).

## Docs

[Write an extension](docs/EXTENSIONS.md) · [Build from source](docs/building.md) · [Free library](docs/free-sources.md) · [Security](docs/security.md) (German) · [API](docs/API.md)

## Legal

Flimmer hosts no movies or shows. What you open through extensions is up to you, so follow the laws of your country and respect the rights of creators.

This product uses the TMDB API but is not endorsed or certified by TMDB.

[GPL-3.0](LICENSE). The phone player builds on the logic of Seanime Mobile, and the torrent search follows tork by melqtx. Everything else that ships with Flimmer is in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
