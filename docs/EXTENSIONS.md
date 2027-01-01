# Flimmer extensions (format v1)

Flimmer ships without any stream or torrent sources. Sources come from **extensions** that users install from
one or more **marketplaces**. This page is for people who write extensions or host a marketplace.

## Marketplace

A marketplace is one JSON file: an array of entries, without code.

```json
[
  {
    "id": "example-stream",
    "name": "Example Stream",
    "version": "1.0.0",
    "type": "stream-provider",
    "author": "you",
    "description": "Opens example.com for movies and shows",
    "lang": "en",
    "manifestURI": "stream/example-stream.json"
  }
]
```

- `manifestURI` may be absolute or relative to the marketplace file.
- Users add the marketplace by its link. A plain GitHub repository link `https://github.com/<user>/<repo>`
  (no further path) is read as `https://raw.githubusercontent.com/<user>/<repo>/HEAD/marketplace.json`, so keep
  `marketplace.json` in the repository root. Any other link is loaded as given.
- `sha256` (optional, recommended): the SHA-256 of the manifest file as hex. Flimmer refuses a file that differs.
  Without it Flimmer shows that the marketplace gives no checksum.
- Entries that break the format are skipped; the rest of the list still works. If a user has several
  marketplaces and two offer the same `id`, the one listed first wins.
- Lists, manifests and payloads may be at most 1 MB each.

## Manifest (`<id>.json`)

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | `^[a-z0-9][a-z0-9-]{1,40}$`, stable forever |
| `name` | yes | shown in the app |
| `version` | yes | `x.y.z`; an update is the same `id` with a higher version |
| `type` | yes | `stream-provider` or `torrent-provider` |
| `author`, `description`, `lang` | no | shown in the app |
| `minAppVersion` | no | `x.y.z`; older Flimmer versions refuse the install |
| `changes` | no | what is new in this version, plain text, at most 2000 bytes; shown in the details |
| `payloadSha256` | no | SHA-256 of the file behind `payloadURI`; a file that differs is refused |
| `data` | stream providers | link templates, see below |
| `payload` or `payloadURI` | torrent providers | the JavaScript itself, or a link to it (absolute or relative to the manifest); exactly one of the two |

The version in the marketplace entry should match the manifest; Flimmer compares the marketplace version
against the installed one to offer updates once a day.

## Websites and updates

Flimmer reads the host names after `http://` and `https://` in the link templates and in the code and shows them in the
details. An update that names a host the installed version does not have waits until the user agrees. This is a hint, not
a lock: a script can still put an address together while it runs.

## Stream provider

Pure data, no code. Flimmer fills the templates and opens the page to find the stream.

```json
{
  "id": "example-stream",
  "name": "Example Stream",
  "version": "1.0.0",
  "type": "stream-provider",
  "data": {
    "no_ads": true,
    "movie": "https://example.com/embed/movie/{tmdb}",
    "tv": "https://example.com/embed/tv/{tmdb}/{s}/{e}"
  }
}
```

- Placeholders: `{tmdb}` (TMDB id), `{imdb}` (IMDb id, `tt…`; the title is skipped when it has none),
  `{s}` and `{e}` (season and episode, TV only).
- Leave `movie` or `tv` empty when the site has no movies or no shows; at least one must be set. Templates must
  be `http` or `https` links.
- `no_ads`: `true` when the site plays without pop-ups.

### Built-in catalogue lookups (Flimmer 1.5.4 and later)

For a site without a direct player link, an extension can set `data.lookup` and
`minAppVersion` to `1.5.4` or later. A lookup is a named operation in Flimmer.
The manifest still contains only data. Its templates must match the operation in
[`stream_lookup.rs`](../server/src/stream_lookup.rs). The builder shows the initial
catalogue request. Flimmer resolves it when the provider gets a scan slot, within
that provider's timeout.

| Lookup | What Flimmer opens |
| --- | --- |
| `huhu` | A German source from HUHU's TMDB movie or episode results |
| `gokino` | A GoKino movie or specific episode |
| `zona-hd` | A Zona-HD movie or specific episode |
| `kellerkino` | A KellerKino movie with a matching IMDb ID |

GoKino and Zona-HD episode templates require Flimmer 1.5.5 or newer. The scanner
matches the series and its available seasons, requests the episode in the player
and checks the stream duration against episode metadata. Unknown episode durations
are skipped. These checks reduce false matches but cannot confirm the content of
two episodes with similar runtimes. Earlier movie-only templates remain valid.

GoKino, Zona-HD and KellerKino get title metadata from www.mhub.mx. A missing or
ambiguous match leaves the other providers running. The extension details include
the sites a lookup can select. Omitting `lookup` keeps the direct URL behavior.

## Torrent provider

JavaScript that runs in a sandbox (QuickJS): 64 MB memory, 30 s per call including network, no files, no
processes, no modules. The code must declare `class Provider` with an async `search` method.

```js
class Provider {
  async search(q) {
    // q = { query: "Some Title 2024" }
    const res = await fetch("https://example.com/api/search?q=" + encodeURIComponent(q.query));
    if (!res.ok) return [];
    const list = await res.json();
    return list.map(t => ({
      infohash: t.hash,          // or magnet: "magnet:?xt=urn:btih:…"
      name: t.title,
      size: t.bytes,             // bytes
      seeders: t.seeders,
      leechers: t.leechers,
      added: t.unix_time,        // optional, seconds since 1970
    }));
  }
}
```

**Input:** `q.query`, the search text.

**Output:** an array of hits. Hits that cannot be read are dropped.

| Field | Meaning |
|---|---|
| `infohash` or `magnet` | 40-character info hash, or a magnet link (its trackers are used too) |
| `name` | release name (required) |
| `size`, `seeders`, `leechers` | numbers (strings with digits work too); missing means 0 |
| `added` | optional, Unix time in seconds |
| `fileIndex` | optional, which file of the torrent is meant |
| `noSeeds` | optional, `true` when the site does not report seeders |

**What the script can use:**

- `fetch(url, {method, headers, body})` for `http`/`https` only, 15 s and 8 MB per request. The answer has
  `status`, `ok`, `headers`, `text()` and `json()`.
- `$html(text)` for HTML: `.select("div.row a[href]")` (tag, `.class`, `#id`, `[attr]`, `[attr=value]`,
  descendant by space), `.first(sel)`, `.attr(name)`, `.text()`, `.html()`.
- `console.log/warn/error`, and the language itself (`RegExp`, `JSON`, `Promise`).

Manifest with the code in a separate file:

```json
{
  "id": "example-torrent",
  "name": "Example Torrent",
  "version": "1.0.0",
  "type": "torrent-provider",
  "payloadURI": "example-torrent.js"
}
```

## In the app

The server stores an installed extension as `<data>/extensions/<id>.json` (manifest with the code inlined) and
keeps the marketplace links and the on/off state in its database. API, for reference:

| Method and path | Does |
|---|---|
| `GET` / `PUT /api/extensions/marketplaces` | read / replace the links, body `{"links": ["…"]}` |
| `GET /api/extensions/marketplace` | (`?kept=true`: the list from last time, at once) all offers of all links with `installed`, `installedVersion`, `updateAvailable`, plus per-link `sources` with errors |
| `GET /api/extensions` | installed extensions (`enabled`, `updateAvailable` from the daily check) |
| `POST /api/extensions/{id}/install` | install from the marketplaces |
| `POST /api/extensions/{id}/update` | install a higher version, body `{"hosts": ["…"]}` with the new websites the user agreed to; answers `{"version", "newHosts"}` and changes nothing when one is missing there |
| `GET /api/extensions/{id}/details` | websites, changes, marketplace; `?offered=true` for the marketplace's version with `newHosts` and `checked` |
| `POST /api/extensions/{id}/restore` | take back a deletion made since the start |
| `POST /api/extensions/marketplaces/share` | body `{"link": "…"}`; answers `flimmer://marketplace?u=…` and its QR code (the Android app opens it and asks) |
| `PUT /api/extensions/{id}/enabled` | body `{"enabled": false}` |
| `DELETE /api/extensions/{id}` | remove |
| `POST /api/extensions/playground/validate` | builder: check a manifest, see below |
| `POST /api/extensions/playground/run` | builder: test run |
| `POST /api/extensions/playground/install` | builder: install as a local extension |
| `POST /api/extensions/playground/export` | builder: save the manifest as a file |

## Builder-API

The extension builder tests a manifest before it is published. All four routes take JSON with the manifest inline
(a torrent provider carries its code in `payload`) and, like install, are open to the PC only, not to paired devices.

- `validate` — body `{"manifest": {…}}`. Same checks as install and load. Answer
  `{"ok": true, "problems": [], "id": "…", "type": "…"}` or `{"ok": false, "problems": [{"field": "version", "reason": "…"}]}`.
- `run`, torrent provider — body `{"manifest": {…}, "query": "example", "search": {…}}` (`search` optional: the whole request object the script gets, `query` sets its `query` field;
  one of both must carry a query). Runs `search` in a fresh sandbox with the same memory and time limits as a real
  search. Answer `{"ok", "problems", "type", "hits": [...], "skipped", "logs": [{"level": "info|warn|error", "text"}], "ms",
  "error"?}`; a script error or timeout comes as `error: {"message", "line"?, "column"?}`, not as an HTTP error.
- `run`, stream provider — body `{"manifest": {…}, "title": {"tmdb": 1, "type": "tv", "season": 1, "episode": 2}}` or
  `"titles": [...]` (up to 20), optional `"check": true`. The templates are filled exactly like the app fills them
  (a missing `imdb` is looked up through TMDB), e.g. `https://example.com/tv/1/1/2`. With `check`, each link is
  requested (8 s timeout, 6 at a time). Answer `{"links": [{"title", "url", "status"? | "checkError"?} | {"title", "error"}]}`.
- `install` — body `{"manifest": {…}}`. Installs on this device with `source: "local"`: it shows in `GET /api/extensions`
  with `"local": true`, can be switched and removed like any other, but is never synced to other devices and never
  updated by a marketplace. An id a marketplace extension already uses is refused with 409.
- `export` - body `{"manifest": {…}}`. Same checks as `install`, then writes `<id>.json` (or `<id>-2.json` and so on)
  into the Downloads folder on Windows or the app's video folder on Android and answers `{"path": "…"}`. The app
  windows have no browser download, so the file is written by the server.

## Testing with the builder

The builder lives in the app under Settings, Sources, tab "Builder" (on the PC and in the Android app, not on
paired devices). Pick a template (for torrent sources an HTML page, a JSON API, an RSS feed or an empty frame) and edit the fields or the JSON.

- Torrent provider: write `search` in the code editor, enter a search text and press "Test". You get the hits,
  the console output (`console.log`) and, on an error, the line in the editor is marked.
- Stream provider: give a test title (TMDB id, for a series also season and episode) and press "Test". The builder
  shows the links exactly as the app would build them; "Check links" also requests each one.
- "Check" runs the same checks as an install. "Install locally" puts the extension on this device only; it shows
  under Installed with the tag "Local". An id that a marketplace extension already uses is refused.
- "Export manifest" saves `<id>.json` and shows where it went. To publish it, open a pull request with that file
  at [github.com/Lampe332/flimmer-extensions](https://github.com/Lampe332/flimmer-extensions).
