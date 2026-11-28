# Scan-Geschwindigkeit

Gemessen am 20.11.2026 mit `force=1`, 41 Anbieter, Film 550 und Serie 1396 S1E1, gleicher PC, eigene Testinstanz auf Port 43303.
Zeiten ab dem POST. "Beste" = Zeitpunkt, zu dem die am Ende beste Quelle (höchste Auflösung, Filter "Qualität") fertig war.
RAM = Spitze von Flimmer.exe samt aller WebView2-Prozesse.

## Vorher / Nachher

| Lauf | Titel | erste Quelle | beste Quelle | ganzer Scan | ok / kein Stream / Fehler | RAM-Spitze |
|---|---|---|---|---|---|---|
| Vorher | Film | 1,5 s | 1,9 s | 142,9 s | 16 / 19 / 6 | 2,7 GB |
| Vorher | Serie | 1,9 s | 14,8 s | 127,4 s | 18 / 16 / 7 | 2,1 GB |
| Nachher 1 (kalt, leere Statistik) | Film | 1,7 s | 2,7 s | 45,1 s | 17 / 19 / 5 | 3,4 GB |
| Nachher 1 (kalt) | Serie | 1,8 s | 1,8 s | 43,9 s | 17 / 19 / 5 | 3,0 GB |
| Nachher 2 (mit Statistik) | Film | 1,1 s | 5,1 s | 42,3 s | 18 / 18 / 5 | 2,8 GB |
| Nachher 2 | Serie | 0,6 s | 2,8 s | 48,5 s | 17 / 18 / 6 | 2,6 GB |
| Nachher 3 | Film | 1,8 s | 7,3 s | 44,7 s | 17 / 18 / 6 | 2,4 GB |
| Nachher 3 | Serie | 0,7 s | 2,9 s | 44,1 s | 18 / 17 / 6 | 2,4 GB |
| Nachher 4 (tote Anbieter übersprungen) | Film | 0,8 s | 7,7 s | 20,8 s | 18 / 18 / 5 | 2,3 GB |
| Nachher 4 | Serie | 0,6 s | 2,9 s | 22,6 s | 18 / 17 / 6 | 2,7 GB |

Ziele: erste Quelle ≤ 5 s erreicht, beste Quelle ≤ 15 s erreicht. Ganzer Scan ≤ 45 s: in den ersten drei Scans knapp (42 bis 48 s), ab dem vierten Scan rund 21 bis 23 s. Der Rest dort ist provider, das erst nach 12 s liefert.

## Was geändert wurde

- 10 Seiten gleichzeitig statt 4, Start im Abstand von 0,3 s.
- Aufgeben nach 15 s, wenn die Seite gar keine Medienanfrage gezeigt hat (vorher immer 25 s). Mit Medienanfrage 6 s Nachlauf, höchstens 25 s. Klicks bei 7, 10 und 13 s statt 7, 12 und 18 s, Play-Versuch ab 2,5 s statt 6 s.
- Statistik je Anbieter in SQLite (`provider_health`, getrennt nach Film und Serie). Reihenfolge: zuletzt erfolgreiche zuerst (schnellste vorn), dann unbekannte, dann zuletzt erfolglose.
- Drei Scans in Folge ohne Stream: Anbieter wird übersprungen und frühestens 24 h nach dem letzten Versuch wieder getestet, am Ende der Warteschlange. Gezielter Einzel-Scan eines Anbieters geht immer.
- Zuletzt erfolgreicher Anbieter ohne Stream bekommt im selben Scan einen zweiten Versuch.
- Der Sniffer lässt nur noch mögliche Medien-URLs über den UI-Thread laufen statt jede Anfrage jeder Seite. Ein leeres verstecktes Fenster hält den Scan-Browser samt Werbeblocker geladen.

## Geprüft und verworfen

- HTTP-Vorabcheck: hat provider nach 5 s als "timed out" aussortiert, obwohl die Seite im Fenster funktioniert. Gewinn wäre nur etwa 1 s bei den fünf Anbietern ohne DNS-Eintrag gewesen.
- 12 Seiten gleichzeitig: im kalten Serien-Scan 14 bis 17 ok gegenüber 15 bis 18 bei 10 Seiten, bei nur etwa 5 s Zeitgewinn.
- Erster Klick schon nach 3 s: provider und provider starteten danach mehrfach nicht mehr.
- Zweiter Versuch erst ganz am Ende des Scans: verlängerte den Scan auf 59 s.
- Fenster-Pool: das Öffnen eines Fensters kostet rund 0,1 s, kein messbarer Gewinn.

## Verlorene Quellen

Verglichen mit "Vorher" fehlen in "Nachher 4":
- provider (Film und Serie) und provider (Serie). Beide liefern inzwischen auch allein gescannt nichts, mit dem alten und dem neuen Build (je 2 bis 3 Einzel-Scans um 06:15 und 06:45). Das liegt an den Seiten, nicht am Scan. provider lief um 05:50 allein noch.

Dazugekommen sind provider, provider und provider (Film) sowie provider und provider (Serie).
Peestream und 1embed melden jetzt "kein Stream" statt "Fehler", weil das Fenster vor dem Lade-Timeout des Browsers aufgibt.

## Offen

- Anbieter schwanken von Scan zu Scan: auch im alten Stand fehlten je Scan ein bis zwei, die sonst gehen. Ein einzelner Fehlversuch schadet nicht, erst drei in Folge führen zum Überspringen.
- Je mehr Seiten gleichzeitig laden, desto öfter startet eine sonst funktionierende Seite nicht. Die Ursache ist nicht abschließend geklärt. Der zweite Versuch fängt das für bekannte Anbieter ab, im allerersten Scan (leere Statistik) nicht.
- Der Nutzen des dauerhaft offenen leeren Fensters wurde nicht einzeln gemessen.

## Scan-Fenster ohne Bilder, Schriften und Stream-Stücke (28.11.2026)

Scan-Fenster laden keine Bilder und keine Web-Schriften mehr (Browser-Schalter, die Anfragen entstehen gar nicht) und bekommen Stream-Stücke (.ts, .m4s, .m4f, .cmfv, .cmfa) mit 403 beantwortet. Playlists (.m3u8, .mpd) und mp4-Adressen bleiben unberührt und werden gemeldet wie bisher. Ein Schalter: `BLOCK_HEAVY` in `desktop/src/sniffer.rs`.

Gemessen mit `force=1` ohne `stop_at`, eigene Testinstanz auf Port 43393, je 2 Läufe dicht hintereinander. Vorher = Release-Build vom Vormittag, Nachher = Debug-Build mit der Sperre. RAM = Spitze aller WebView2-Prozesse der Instanz (Summe Working Set, alle 2 s), darin das Hauptfenster mit rund 870 MB im Leerlauf.

| Lauf | Titel | ganzer Scan | ok | RAM-Spitze |
|---|---|---|---|---|
| Vorher 1 | Sintel | 19,7 s | 8 | 1623 MB |
| Vorher 1 | Big Buck Bunny | 13,6 s | 9 | 1636 MB |
| Vorher 1 | Kong: Skull Island | 21,2 s | 9 | 1657 MB |
| Vorher 2 | Sintel | 10,6 s | 8 | 1462 MB |
| Vorher 2 | Big Buck Bunny | 16,7 s | 9 | 1604 MB |
| Vorher 2 | Kong: Skull Island | 6,0 s | 9 | 1351 MB |
| Nachher 1 | Sintel | 10,6 s | 8 | 1442 MB |
| Nachher 1 | Big Buck Bunny | 13,6 s | 9 | 1442 MB |
| Nachher 1 | Kong: Skull Island | 6,0 s | 9 | 1478 MB |
| Nachher 2 | Sintel | 13,7 s | 8 | 1476 MB |
| Nachher 2 | Big Buck Bunny | 16,6 s | 9 | 1561 MB |
| Nachher 2 | Kong: Skull Island | 6,1 s | 9 | 1296 MB |

- Dieselben Anbieter liefern vorher und nachher einen Stream (Sintel 8, die anderen beiden 9), kein Anbieter ging verloren.
- RAM-Spitze im Mittel 1556 MB vorher, 1449 MB nachher. Ohne den Leerlauf des Hauptfensters: 681 MB zu 579 MB, also rund 15 % weniger für die Scan-Fenster. Die Läufe streuen um bis zu 300 MB, der Gewinn ist klein, aber in 5 von 6 Paaren sichtbar.
- Einschränkungen: Von 25 Anbietern liefen je Scan nur 9, die anderen 16 waren wegen dreier Fehlversuche in Folge übersprungen. Mit mehr offenen Seiten dürfte der Unterschied größer sein, das ist nicht gemessen. Die gesparte Datenmenge im Netz wurde nicht gemessen. Vorher und Nachher sind verschiedene Build-Arten (Release, Debug).

### Cloudflare-Prüfung

Das Limit von 15 s sitzt im Scan-Fenster (`GIVE_UP_QUIET` in `desktop/src/sniffer.rs`). Fragt eine Seite `challenges.cloudflare.com` an, bekommt sie jetzt 40 s gesamt (`GIVE_UP_CHALLENGE`), Klicks pausieren solange. Die Prüfung wird nur abgewartet, nicht gelöst. Der Wächter im Server (`PROBE_LIMIT` in `server/src/scan.rs`) stieg dafür von 32 s auf 45 s. Ein früher Halt (`stop_at`) schließt wartende Seiten wie bisher sofort.

Einzel-Scan provider, Kong: Prüfung erkannt nach 0,8 s, Fenster blieb 40,0 s offen (vorher 15,0 s), Ergebnis weiter "kein Stream". Die Seite kommt im versteckten Fenster also auch mit mehr Zeit nicht durch die Prüfung.
