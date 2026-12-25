# Free sources

Flimmer has two built-in sources that are free and legal to watch. They need no account, no scan and no browser window.

| Source | Content | Asked at |
| --- | --- | --- |
| Public broadcasters (ARD, ZDF, 3sat, ARTE, ORF, SRF, KiKA and the regional channels) | What is currently in their online libraries | `mediathekviewweb.de` |
| Internet Archive | Public domain films | `archive.org` |

## What counts as a match

No hit is better than a wrong one.

- **Film:** the title equals the German, original, English or an alternative German title after cleaning (case, accents, punctuation, "- Spielfilm, USA 2022"). A year named by the source may differ by one. The length may differ by 12 % from TMDB's, or by 8 % when the source names no year. Without a year and a length to compare there is no match.
- **Episode:** the topic is the series, and the number (`S01/E03`, or `3/6` in the first season) or the episode's title is equal.
- An entry under another programme's topic ("Stille Nacht" under "Tatort") is not a film of that name.
- Several copies of one version become one hit. The others are used when the best one no longer answers. ORF and SRF rank last because they only play in their own country.
- `fsk12`, `fsk16` or `fsk18` in the file name becomes the field `age`. Broadcasters often show these films only in the evening. The app names the age limit and does not get around the block.

## Playing

Playlists play over `/api/stream/{id}/master.m3u8`, single MP4 files over `/api/stream/{id}/file`. Chrome takes a file whose address ends in `.m3u8` for a playlist and fails on it.

## Internet Archive

Anyone can upload there, so an entry is only used when all of this is true:

- its licence is Public Domain Mark or CC0,
- it is in one of the collections `feature_films`, `silent_films`, `SciFi_Horror`, `Film_Noir`, `Comedy_Films` or `prelinger`,
- the film is from before 1973.

This is a filter, not legal advice: a film can be in the public domain in one country and protected in another.

## Requests

- User agent `Flimmer/<version>`, nothing about the user or the device.
- At most four requests at once per service. After `429` the service is left alone for as long as it asks (10 s to 15 min).
- Files and subtitles are only fetched over https from the hosts listed in `server/src/free/net.rs`. A new broadcaster host has to be added there, otherwise its entries do not show up.
- Lists are kept in memory for one hour, the archive's list for a day and also in the database. An old list is shown at once while a new one is fetched.

## Files

- `server/src/free.rs`: routes, caches, merging, TMDB entries for the browse rows
- `server/src/free/titles.rs`: cleaning and matching of titles
- `server/src/free/mediathek.rs`, `server/src/free/archive.rs`: the two sources
- `server/src/free/ttml.rs`: EBU-TT and TTML subtitles to WebVTT
- `server/src/free/net.rs`: allowed hosts and request limits
