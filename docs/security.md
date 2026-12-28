# Sicherheit

Flimmer ist ein lokaler Server (`127.0.0.1:<Port>`) mit Web-Oberfläche. Diese Seite sagt, wovor er sich schützt, wie, und was offen bleibt. Belege: `server/tests/security.rs` (139 Angriffsproben gegen einen echten Server) und die Unit-Tests in `server/src/guard.rs`.

Starten der Proben: `cargo test --release --test security -- --nocapture`

## Wer darf mit dem Server reden

| Rolle | Wie sie sich ausweist | Was sie darf |
|---|---|---|
| PC (Flimmer-Fenster) | Sitzungs-Cookie `flimmer_s_<Port>` (HttpOnly, SameSite=Strict). Das Fenster bekommt es beim Start über einen Einmal-Link `/api/auth/enter?t=…`. Jeder Einmal-Link erzeugt ein eigenes Sitzungs-Token; auf dem PC liegt nur sein SHA-256-Wert, darum übersteht die Sitzung einen Server-Neustart. Höchstens 20 Sitzungen gelten gleichzeitig, die älteste fällt zuerst weg. | alles |
| Gerät (Handy, Tablet, Browser) | Geräte-Cookie `flimmer_d_<Port>` nach der Kopplung per PIN, QR-Code oder „Erlauben“ am PC. Auf dem PC liegt nur der SHA-256-Wert des Tokens. Die Android-App koppelt mit `client: "app"` und bekommt denselben Geräteschlüssel einmal im Antwort-Body. Sie schickt ihn als `Authorization: Bearer …`, und das gilt nur für `POST /api/sync`, `GET /api/sync/ping`, `GET /api/sync/wait`, `GET /api/sync/tmdb` und `PUT`/`DELETE /api/now-playing`, überall sonst wie ohne Cookie. Den TMDB-Token des PCs (`/api/sync/tmdb`) bekommt nur ein als App gekoppeltes Gerät, dessen Bearer-Schlüssel selbst geprüft wird (gehasht, konstante Zeit) und zum selben Gerät gehört; Cookie allein oder Cookie mit fremdem oder erfundenem Bearer ergibt `403`. `client: "app"` nimmt der PC nur ohne `Origin` und ohne `Sec-Fetch-Site` an (die App koppelt von ihrem eigenen Server aus, ein Browser schickt diese Kopfzeilen bei jedem JSON-POST immer mit); sonst `403 { code: "app_only" }`, bevor die PIN zählt. Der Schlüssel wird nie geloggt. | schauen, suchen, merken, Torrents starten (Liste unten), Sync mit dem PC |
| intern | ffmpeg liest Dateien mit einem Schlüssel pro Programmlauf (`?ik=`), nur über Loopback und nur `/api/torrents/:id/file/:n`. Die Torrent-Engine fragt den Tracker-Ersatz `/api/torrents/announce` ohne Browser-Kopfzeilen. | genau diese zwei Wege |
| niemand | kein gültiges Cookie | nur die App-Hülle, `/api/session`, `/api/pair` und im WLAN `/api/pair/ask` (um Erlaubnis fragen). `/api/session` nennt Rolle, Computernamen (`name`), Installations-Kennung (`hub_id`) und Uhrzeit (`now`) des PCs, damit ein Gerät seinen PC in der Liste erkennt und nach einem Adresswechsel wiederfindet. Nichts davon ist ein Geheimnis. |

Alles andere unter `/api` antwortet `401 { code: "pairing_required" }`.

## Bedrohungen und Gegenmaßnahmen

| Bedrohung | Gegenmaßnahme |
|---|---|
| Fremde Webseite schickt Anfragen an `127.0.0.1` (CSRF) | Jede `/api`-Anfrage braucht das Cookie. Dazu: `Sec-Fetch-Site` muss `same-origin` oder `none` sein, `Origin` muss Flimmers eigene Adresse sein. Das gilt auch für andere Programme auf demselben PC mit eigenem Port, denn SameSite schaut nicht auf den Port. Kein CORS: Der Server schickt keine `Access-Control-*`-Kopfzeilen. |
| DNS-Rebinding (fremder Name zeigt auf den PC) | `Host` muss genau `127.0.0.1:<Port>` oder `localhost:<Port>` sein, im WLAN-Modus zusätzlich `<LAN-Adresse>:<Port>` für jede gerade offene Adresse. Sonst `403`. |
| SSRF über den Stream-Proxy (`/api/stream/:id/r?u=`) | Der Proxy holt nur Adressen, die der Server selbst in eine Playlist dieses Streams geschrieben hat: `&s=` ist ein HMAC über Stream-Kennung und Adresse. Zusätzlich für jede ausgehende Anfrage, auch für mitgeschnittene Adressen und jede Weiterleitung: nur `http(s)`, keine Zugangsdaten in der Adresse, keine privaten, Loopback-, Link-Local-, CGNAT- oder reservierten Adressen (IPv4, IPv6, eingebettete IPv4). Namen werden beim Verbinden geprüft, also greift auch ein Name, der auf `127.0.0.1` zeigt, ins Leere. Playlists höchstens 8 MB, ein Segment im Cache höchstens 512 MB, 10 s Verbindungs- und 30 s Lese-Timeout, höchstens 5 Weiterleitungen. |
| Schadseite über den Proxy in Flimmers Herkunft | Der Proxy reicht nur Medien-Typen durch, alles andere als `application/octet-stream`. Dazu `X-Content-Type-Options: nosniff` und eine Content-Security-Policy (`script-src 'self'`, Bilder nur von TMDB). |
| Path-Traversal | Pfade mit `..`, `\`, NUL oder doppelter Kodierung werden vor jeder Route mit `400` abgewiesen. Torrent-Dateien, Untertitel und Tonspuren werden über Nummern angesprochen, Streams über Hex-Kennungen. |
| Ordner öffnen, Dateien löschen | Nur innerhalb der Download-Ordner (aktuelle und frühere), nach Auflösen von Links. |
| Download-Ordner oder VPN-Datei auf fremdem Rechner (`\\server\freigabe`) | Nur Pfade auf lokalen Laufwerken. Windows würde sich sonst mit deinem Konto bei dem fremden Rechner anmelden. Gilt auch beim Import. |
| Export und Import | Höchstens 1 MB, Art und Version geprüft, erst prüfen, dann anwenden. Jeder Teil läuft durch die normale Prüfung. Bildadressen müssen von `image.tmdb.org` sein, Texte werden gekürzt, höchstens 5000 Merklisten-Einträge. Token und VPN-Datei stehen nie im Export. Oberflächen-Einstellungen (`PUT /api/prefs`, auch beim Import) nehmen nur bekannte Schlüssel mit passendem Typ an, den Akzent nur als einen der bekannten Namen; Lesen und Export laufen durch dieselbe Prüfung. |
| Befehle einschleusen | ffmpeg, ffprobe und Explorer starten ohne Shell. Argumente bestehen aus Zahlen, festen Wörtern und der eigenen Loopback-Adresse. Text aus Anfragen landet nie in einem Argument. |
| SQL einschleusen | Alle Werte laufen über Parameter. Tabellennamen kommen aus einer festen Liste im Code. |
| Gefälschtes oder kaputtes Update | Gesucht wird nur im festen GitHub-Repo über HTTPS. Dateiname und Download-Adresse müssen genau zum Release passen. Größe und SHA-256 müssen mit der Angabe von GitHub übereinstimmen, nach dem Laden und noch einmal direkt vor dem Installieren, sonst wird die Datei gelöscht. Auf Android prüft Flimmer vorher Paketnamen und Signatur: beides muss zur laufenden App passen. Nichts wird ohne Tippen geladen oder installiert. Grenze: Der Windows-Installer ist nicht signiert. Wer das GitHub-Konto übernimmt, kann dort also eine fremde Datei als Update ausliefern. |
| Teure Endpunkte in einer Schleife | Kontingent pro Aufrufer: Scan, Torrent-Suche, Torrent-Start, ffmpeg, Vorladen, Auto-Download, Einrichtung, Kopplung, Sync, Update. Danach `429`. `POST /api/sync` nimmt höchstens 16 MB und 5000 Änderungen je Anfrage an und gibt höchstens 2000 je Runde zurück. |
| Sync-Daten eines Geräts | Nur gekoppelte Geräte (`403 { code: "device_only" }` für den PC selbst). Zeilen mit unbekannter Art, kaputtem Schlüssel oder ohne Daten werden verworfen. Alle Werte laufen über SQL-Parameter, „neueste Änderung gewinnt“, Gleichstand behält den Stand am PC. Ein Gerät mit der Installations-Kennung des PCs wird mit `400` abgewiesen. |
| Listen im Bereich „Hentais“ | Merkliste, Favoriten und Gesehen-Haken gehen nur zwischen PC und gekoppelter App hin und her, und nur, wenn der Tab auf beiden Seiten an ist und der Bearer-Schlüssel der App selbst geprüft wurde. Gekoppelte Browser bekommen sie nie (`403`). Die PIN sperrt Anzeige und lokale Wege (`423`), der Abgleich im Hintergrund läuft weiter. Titel stehen weder im Log noch in Exporten, Verlauf, Empfehlungen oder Statistik. |
| Fremdes Gerät gibt sich im WLAN als der PC aus | Bevor die App ihren Schlüssel schickt, fragt sie `/api/session?device=…&nonce=…`. `device` ist ein HMAC und nennt den Schlüssel nicht, `nonce` ist jedes Mal neu. Nur wer den Schlüssel dieses Geräts kennt, kann `proof` ausrechnen (HMAC über die Nonce und die gefragte Adresse). Ein Gerät dazwischen kann die Frage deshalb nicht an den echten PC weiterreichen: Der beweist sich nur unter genau der Adresse, auf der die Frage ankam, auch wenn er mehrere hat, und der Beweis passt dann nicht. Fehlt der Beweis oder passt er nicht, geht der Schlüssel nicht hinaus. Ein PC mit Flimmer 1.1.0 kennt das noch nicht; hat ein PC sich einmal bewiesen, muss er es immer. |
| Geheimnisse | TMDB-Token und VPN-Schlüssel gehen nie an die Oberfläche und nie ins Log. Fehlertexte zitieren sie nicht. Der Start-Link steht nicht im Log. |
| Zwischenablage (`/api/setup/clipboard`) | Nur das Flimmer-Fenster am PC, nie ein gekoppeltes Gerät. Der Server gibt den Text nur heraus, wenn er wie ein TMDB-Schlüssel, ein AniList-Token oder ein Marketplace-Link aussieht. Gefragt wird nur, solange die passende Seite offen ist. Nichts davon wird gespeichert oder geloggt. |
| Clickjacking, fremde Einbettung | `X-Frame-Options: DENY`, `frame-ancestors 'none'`, `Cross-Origin-Resource-Policy: same-origin`. |
| Tracker-Adressen aus Magnet-Links | Tracker mit privater Adresse oder `localhost` werden verworfen. |

## Handy & Tablet im WLAN

Standard: aus. Dann lauscht Flimmer nur auf `127.0.0.1`.

- **An:** „Gerät verbinden“ schaltet den Modus selbst ein. Flimmer lauscht dann zusätzlich auf den privaten Adressen der echten Netzwerkkarten (10.x, 172.16 bis 172.31, 192.168.x), nie auf `0.0.0.0`. Virtuelle Karten (VPN, Hyper-V, WSL, Docker) bleiben zu, außer es gibt keine andere. Erkannt werden sie an Name und Netzgröße, eine VPN-Karte mit neutralem Namen kann also mit offen sein. Wer eine Adresse von Hand wählt, öffnet nur diese, solange es sie gibt. Anfragen von öffentlichen Adressen werden abgewiesen. Ändert sich eine Adresse (DHCP), zieht Flimmer innerhalb von 5 Sekunden um.
- **Koppeln:** Am PC „Gerät verbinden“ wählen. Das öffnet für 10 Minuten eine Kopplung mit sechsstelliger PIN und QR-Code. Der QR-Code öffnet eine Seite auf dem PC und enthält die PIN und den Computernamen im `#`-Teil der Adresse, der nie an einen Server oder in ein Log geht. PIN und Token gelten einmal.
- **Ohne PIN („Erlauben“):** Die App fragt an, am PC erscheint der Gerätename mit einer zweistelligen Zahl, die auch das Handy zeigt. Erst der Klick am PC legt das Gerät an. Der Schlüssel geht genau einmal hinaus, nur an die Adresse, die gefragt hat, und nur mit dem Geheimnis, das sie beim Fragen bekam. Eine Anfrage gilt 2 Minuten, je Adresse eine, höchstens 3 zugleich. „Ablehnen“ sperrt die Adresse für 5 Minuten. Webseiten können nicht fragen (`403 { code: "app_only" }`), im Browser geht nur PIN oder QR-Code. Name und Zahl prüfen: Wer im selben WLAN ist, kann sich beliebig nennen.
- **Neu koppeln:** Koppelt die App mit derselben Installations-Kennung noch einmal, ersetzt sie ihren alten Eintrag, der alte Schlüssel gilt nicht mehr.
- **Schutz gegen Raten:** 5 falsche PINs von einer Adresse sperren diese für 5 Minuten, danach länger (bis 60 Minuten). 15 falsche PINs insgesamt werfen die PIN weg. Chance pro Kopplung: höchstens 15 zu 1.000.000.
- **Geräteliste:** Name, zuletzt gesehen, Adresse. „Entfernen“ wirkt sofort (`401` bei der nächsten Anfrage). Das Gerät kann sich auch selbst trennen. Höchstens 20 Geräte.
- **Nur am PC:** Einrichtung, TMDB-Token, VPN-Datei, Download-Ordner, Torrents ohne VPN, Kill-Switch lösen, Auto-Download-Regeln, Export und Import, Cache, Zurücksetzen, Ordner öffnen, Dateien löschen, Updates, der WLAN-Modus selbst samt PIN und Geräteliste. Ein Gerät bekommt dafür `403 { code: "pc_only" }`.
- **Ein Gerät darf:** stöbern, Quellen suchen und abspielen, Merkliste, Verlauf und Fortschritt, Quellen- und Oberflächen-Einstellungen, Torrents suchen, starten, pausieren und aus der Liste nehmen, den Kill-Switch auslösen.
- **Windows-Firewall:** Flimmer ändert sie nicht. Beim ersten Einschalten fragt Windows, ob Flimmer im Netzwerk kommunizieren darf. Erlaube es für private Netzwerke. Der Installer legt keine Regel an, weil das Administratorrechte braucht. Von Hand: Windows-Sicherheit, Firewall, „Zugriff von App durch Firewall zulassen“, Flimmer, Haken bei „Privat“.
- **App aufs Handy:** Manifest (`/manifest.webmanifest`) und Service Worker (`/sw.js`) sind dabei. Der Service Worker hält nur die App-Hülle vor und fasst `/api` nie an. Er wird nur für gekoppelte Geräte angemeldet, nicht im Flimmer-Fenster.

## Was offen bleibt

- **Kein HTTPS im WLAN.** Wer im selben WLAN mitliest, sieht den Verkehr und kann das Geräte-Cookie abgreifen. Nur im eigenen Netz nutzen, nicht in Gäste- oder Firmen-WLANs. Ein selbst signiertes Zertifikat würde auf jedem Handy eine Warnung zeigen und wurde deshalb nicht eingebaut.
- **Installierbare App nur eingeschränkt.** Browser erlauben Service Worker und die echte Installation nur über HTTPS oder `localhost`. Geprüft in Chromium auf dem PC über `127.0.0.1`: Service Worker aktiv, Manifest ohne Fehler, keine Installationshindernisse. Über `http://192.168.…` auf dem Handy ist nur „Zum Startbildschirm hinzufügen“ zu erwarten, ohne Offline-Hülle. Das muss am Gerät geprüft werden.
- **Programme auf dem PC selbst.** Ein Programm mit deinen Rechten kann die Datenbank und die VPN-Datei direkt lesen. Davor schützt ein lokaler Server nicht.
- **System-Proxy.** Ist in Windows ein Proxy eingestellt, löst dieser die Namen auf. Die Adressprüfung des Stream-Proxys greift dann nur für Adressen in Zahlenform.
- **Tracker-Namen.** Tracker werden nur nach Schreibweise gefiltert, nicht nach aufgelöster Adresse. Ohne VPN (ausdrücklich erlaubter Modus) könnte ein Tracker-Name auf ein Gerät im Heimnetz zeigen und dort eine Anfrage ohne Antwort auslösen.
- **Wechselnde Adresse.** Bekommt der PC eine neue LAN-Adresse, müssen Browser neu koppeln, weil Cookies an der Adresse hängen. Abhilfe: feste Adresse im Router. Die App sucht den PC im Heimnetz und verbindet sich selbst wieder, sobald er sich bewiesen hat.
- **App-Kopplung außerhalb des Browsers.** Wer die PIN kennt, kann mit einem eigenen Programm (z. B. curl) als App koppeln und bekommt dann den TMDB-Token. Das ist gewollt gleichwertig zur echten App: Die PIN steht nur in Flimmer am PC, gilt einmal und kurz, und ein Programm im Heimnetz lässt sich von der App nicht unterscheiden. Ein Browser mit PIN bekommt den Token nicht.
- **Abhängigkeiten:** siehe unten.

## Abhängigkeiten

Geprüft am 21.11.2026 mit `cargo audit` und `npm audit --omit=dev`.

| Meldung | Stand |
|---|---|
| `npm audit --omit=dev` | 0 Meldungen |
| RUSTSEC-2026-0459, `libsqlite3-sys` 0.35 (SQLite) | behoben: `rusqlite` 0.43 mit `libsqlite3-sys` 0.40 |
| RUSTSEC-2026-0293, `ringbuf` 0.4.8 | offen. Kommt über `librqbit-utp` aus `librqbit` 9.1.0 (neueste Version). Der Fehler tritt nur auf, wenn ein Element beim Aufräumen abbricht, und Flimmer nutzt uTP nicht (nur TCP über den eigenen SOCKS-Server). Fällt mit dem nächsten `librqbit`-Update weg. |
| RUSTSEC-2026-0543, `chrono` (nicht mehr gepflegt) | Hinweis, kein Fehler. Kommt über `librqbit-dht`. |
| RUSTSEC-2024-0370 `proc-macro-error`, RUSTSEC-2024-0429 `glib` | nur im Linux-Zweig von Tauri (GTK). Nicht im Windows-Programm. |
