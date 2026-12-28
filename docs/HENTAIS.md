# Hentais tab

The desktop app has an optional Hentais tab. It is off by default. The switch
in Settings, General first asks for the user's own AniList access: create a
client at AniList with `https://anilist.co/api/v2/oauth/pin` as redirect URL,
type its ID, approve, paste the token. Once AniList accepts the token the tab
appears, and it stays after a restart. This is a step in the interface, not a
lock: the catalogue itself needs no token. The tab combines the public AniList catalogue, which only supplies
title information, with video files already on this PC. It has no online video
source and ships without content.

The play button appears only when a title exists as a local file. While
the tab is off, its addresses lead back to the home page. Resetting the app
turns it off again and deletes its lists.

Watchlist, favourites and watched marks of catalogue titles are the same on the
PC and in the connected Android app, as long as the tab is on at both ends. The
newest change wins. A device with the tab off gets none of them, and switching
it on later fetches everything. Switching it off hides the entries and deletes
nothing. A PIN closes the pages on that device while the lists keep syncing in
the background. Likes, marks and history of local files, the PIN and the
switches of this area stay on each device. Exports do not contain these lists.

## Android app

The app for phone and tablet has the same section, switched on the same way.
AniList opens in the browser, the token is pasted by hand. There is no folder for
own files on Android, so Local, History and everything about playback are hidden.
The PIN works as on the PC, the encrypted library stays Windows only. Browsers
and devices paired over WLAN have no access.

## Shared desktop PIN

The protected router contains all catalogue, account, local media and local
deletion endpoints. It runs inside the existing loopback PC session guard.
When a PIN is configured, missing grants return HTTP 423. Locking cancels
ongoing responses. Do not serve files outside that router.

The browser checks `/api/private-lock` before opening either section. The first
launch with an older screen PIN transfers its verifier from the old profile,
then removes the old value after server confirmation. Enabling or unlocking
issues a session-bound, in-memory grant. Leaving both sections, using the shield,
or restarting the server closes it. Disabling protection requires the PIN.
A general app reset does not remove the server verifier. Do not log these
request bodies, credentials or cookies.

## Encrypted local library on Windows

A provisioned library has an authenticated `index.fv`, a `vault-v1.json`
key envelope and opaque encrypted files. A separate `private-vault-v1.marker`
in the application's data directory keeps the gate closed if a junction or
drive goes missing. With any marker present the server does not mount the
plaintext file service. Unavailable storage must never trigger a fallback.

The encrypted route supports GET, HEAD and single byte ranges. Each file has
its own random 256-bit key and 128-bit identifier. AES-256-GCM authenticates
1 MiB blocks with the file identifier, plaintext length and zero-based block
number. Never reuse a file key when rewriting content. The index uses a random
nonce and the library key. A deletion writes a new encrypted library.json with
a fresh file key, commits the encrypted index, then retires obsolete blobs.
There is no plaintext playback or extracted folder on unlock.

The library key is protected with Windows user DPAPI and PIN-derived entropy.
The server returns `vault: true` on the lock endpoint. An encrypted installation
requires the current PIN and a live grant to change the PIN. It cannot remove
the PIN through the ordinary screen-lock settings. Changing the PIN updates
only the key envelope for this library. A separate backup retains its own key
and PIN. Each library needs its own recovery export before a Windows profile
change. Keep recovery files outside the media folder, repository and installer.

The ordinary screen lock is still used for unprovisioned plaintext directories.
Do not copy plaintext files into a provisioned folder. The encrypted library
format covers indexed media and metadata, not browser storage, the watchlist,
favourites and watched marks in Flimmer's database, external files
or the contents of a previously opened player buffer.

## Public metadata

All endpoints below are GET requests. They require the authenticated PC session
on the loopback listener. Paired devices and internal playback helpers have no
access. The catalogue makes fixed, anonymous GraphQL reads against AniList.
The public catalogue never uses an account token or uploads progress. Only
search terms, selected filters and requested studio or media IDs are sent with these
queries. Any opt-in account tracking uses a separate API and is independent
of catalogue browsing.

| Path | Result |
| --- | --- |
| `/api/hentai/home` | `{popular: Media[], recent: Media[]}` |
| `/api/hentai/search?q=…&page=1` | `{items: Media[], page: number, hasNextPage: boolean}` |
| `/api/hentai/studios?q=…` | Up to 12 `{id, name}` suggestions from the AniList studio directory. A studio need not have matching titles. |
| `/api/hentai/filters` | `{tags: [{name, category, isAdult}], genres: string[]}` from AniList, including adult tags |
| `/api/hentai/browse` | `{items: Media[], page: number, hasNextPage: boolean}`, with optional filters below |
| `/api/hentai/title/{id}` | One adult anime by positive AniList ID, including characters, staff, related adult anime and the airing schedule when available |
| `/api/hentai/title/{id}/cast/{character}` | Character biography and voice actors for this title |
| `/api/hentai/title/{id}/cast/{character}/voice/{actor}/{page}` | Voice actor profile and a page of roles. The actor must voice this character. Regular anime are shown only as credits. |
| `/api/hentai/image/{path}` | Art from fixed AniList image directories |

Search accepts 1 to 160 characters and pages 1 to 100. Results use AniList field
names. Nullable metadata is normal, including the number of episodes. Treat
descriptions as untrusted text. A title tag is no evidence for an individual
episode tag.

### Discovering titles

Browse works without a keyword, including when the local library is empty.
Single searches request 40 records per page. The UI fetches up to three initial
pages to fill the grid after filtering, then loads more as the viewer scrolls.
Use the exact AniList names from the filters endpoint. For example, the local
tag `Pregnant` corresponds to the AniList tag `Pregnancy`. AniList tags refer
to the title. Preserve episode-level matches separately for local files.

| Parameter | Accepted values |
| --- | --- |
| `q`, `page` | Optional keyword of up to 160 characters, page 1 to 100 |
| `studioId` | Positive 32-bit AniList studio ID from a suggestion or `studios.nodes` on a title |
| `tags`, `exclude` | Comma-separated tag names, up to 12 included and 32 excluded |
| `any` | `false` (default) requires all included tags. `true` accepts any of up to four included tags. |
| `genres`, `excludeGenres` | Up to eight comma-separated names each. All included genres are required. |
| `format` | `TV`, `TV_SHORT`, `MOVIE`, `SPECIAL`, `OVA`, `ONA` or `MUSIC` |
| `status` | `RELEASING`, `FINISHED`, `NOT_YET_RELEASED`, `CANCELLED` or `HIATUS` |
| `year` | AniList season year, 1900 to 2100 |
| `yearMin`, `yearMax` | Inclusive release years |
| `ratingMin`, `ratingMax`, `votes` | Score range from 0 to 10 and minimum votes from the AniList score distribution |
| `sort` | `popular`, `newest`, `oldest`, `score`, `title` (romaji A to Z), `title_desc` (Z to A), `episodes` (most first), `trending`, `search`. Default is search relevance with a keyword, popularity otherwise. |

Studio suggestions require 1 to 160 characters. A studio filter first reads
the studio's credits in batches of eight pages of up to 25 records each.
These reads request only IDs, media type and adult flag. Only IDs of adult
anime enter the regular browse query, so all filters, sort orders and pages
apply to the selected studio. Empty matches produce an empty result.
If the credits exceed 16 batches, discovery reports an error instead of
returning a partial list. The same cache and rate limit apply to all reads.

An OR search runs one fixed GraphQL document with up to four page aliases,
one per included tag. Each contributes up to 16 results. The API deduplicates
the merged page by AniList ID and reports more pages if any alias has more.
When appending pages, deduplicate by ID again because the same title can
have a different rank for each tag. For relevance sorting the aliases retain
their native match order.

The server keeps at most 32 successful queries in memory for five minutes.
A rate limit returns HTTP 429 and `Retry-After`. Wait until the cooldown ends.
Local playback and local metadata do not depend on AniList. See the
[AniList terms](https://docs.anilist.co/guide/terms-of-use) and
[rate limit guidance](https://docs.anilist.co/guide/rate-limiting).

Spelling suggestions run on this device using visible catalogue entries,
aliases, tags and plot summaries. The ordinary AniList text search still goes
to AniList. Local mode works offline. Private mode skips suggestions from
other catalogues.

## Adult content filter

The server drops every title tagged Loli, Shota, Kids, Primarily Child Cast or
Primarily Teen Cast. It applies to search, browse, title pages and related
titles. Keep it in place when changing the catalogue.

Run `cargo test --release --locked -p flimmer --lib hentai` to exercise the
catalogue and route boundaries with local test data.

## Optional account tracking

The desktop hub accepts a personal AniList OAuth access token in its own settings. Never bundle a token or a client secret. The anonymous catalogue and general movie and TV views do not receive that token. All account routes require the authenticated local PC session on loopback.

- `GET /api/hentai/account` returns only the viewer name and tracking switch.
- `POST /api/hentai/account` validates the token through Viewer and starts with tracking off. The server keeps the token in RAM. Disconnect with `DELETE /api/hentai/account`. Reset and process exit also end the session.
- `POST /api/hentai/account/tracking` accepts a boolean enabled field. Only the user should turn this on.
- `POST /api/hentai/account/progress` accepts mediaId and episode. At 96% playback position, eligible playback can advance the AniList list entry. Jumping to the end counts. Private mode, offline mode and unlinked titles skip updates. The local player also respects paused history. Neither old history nor manual watched marks are imported.

AniList stores the highest episode number as progress. A jump to episode six can therefore set the progress to six even if earlier episodes were skipped. The server checks the AniList ID, adult flag, anime type, current progress and known episode count before writing. New entries are private. Existing entries retain their visibility. A completed entry and a higher or equal progress value are left alone. Clearing local history does not undo a remote update.

Read the [AniList authentication guide](https://github.com/AniList/docs/blob/master/docs/guide/auth/authenticated-requests.md) before changing the account client. Never log a request body, an access token or a raw upstream error.
