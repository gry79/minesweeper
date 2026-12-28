# Leaderboard-API (PHP + SQLite)

Globale Rangliste für Minesweeper – „Modern Edition“.
Die API verifiziert Siege per **Replay-Verifikation**: Der Client mitschicken
eine vollständige Zugfolge (`seed` + Aktionen), die der Server bit-identisch
nachspielt (`sim.php` spiegelt `game.js`, inkl. mulberry32-PRNG). Nur wer das
Brett wirklich regelfüchtig gewinnt, landet in der Tabelle – gefälschte
Requests (curl, DevTools, signierte Secrets) bringen nichts.

## Endpunkte

| Methode | Aufruf | Zweck |
|---|---|---|
| GET | `leaderboard.php?action=seed&difficulty=X` | vergibt einmalig nutzbaren Seed (TTL 3 h) |
| GET | `leaderboard.php?action=top[&difficulty=X]` | Bestenliste(n), Top 10 je Stufe |
| POST | `leaderboard.php?action=submit` | JSON-Body `{difficulty, seed, name, time_ms, actions}` → verifiziert & speichert |

`actions` = Array von `[zellIndex, 'r'|'f'|'c', msSeitBrettstart]`.

## Deployment

1. Projekt (inkl. `api/`) auf den Server kopieren; `index.html` bleibt an der
   Stelle, von der aus die Seite ausgeliefert wird – `API_URL` in `game.js`
   ist relativ (`api/leaderboard.php`).
2. Voraussetzungen: PHP ≥ 7.4 mit `pdo_sqlite`, JSON-Extension (Standard).
3. `api/data/` muss für den Webserver-Prozess beschreibbar sein
   (SQLite legt die DB beim ersten Request an).
4. **Apache:** `.htaccess` in `api/data/` blockiert den DB-Download (mitgeliefert).
   Die Root-`.htaccess` setzt für HTML/CSS/JS und weitere statische Dateien
   No-Cache-Header (`Cache-Control`, `Pragma`, `Expires`, ohne ETag/Last-Modified),
   damit Browser und Proxys möglichst keinen Client-Cache verwenden.
   `api/data/.htaccess` und die PHP-Ausführung in `api/` bleiben davon unberührt.
   **nginx:** zusätzlich absichern, z. B.
   `location ~ ^/api/data/ { deny all; }`
5. HTTPS empfehlen (damit Zugfolgen/Seeds nicht mitgelesen werden können).
6. Feinjustierung der Schutzschrauben: Konstanten am Anfang von
   `leaderboard.php` (`LB_RATE_MAX_PER_HOUR`, `LB_RATE_MIN_GAP`,
   `LB_MIN_TIME_MS`, `LB_TIME_TOLERANCE_MS`, `LB_ALLOWED_ORIGINS` …).

### Automatisches Deployment auf Hostpoint

Der Workflow `.github/workflows/deploy.yml` prüft PHP-Syntax und den
JS↔PHP-Board-Hash. Nach erfolgreicher Prüfung deployed er per SSH/rsync auf
Hostpoint:

- bei jedem Push/Merge auf `main`
- manuell über **Actions → Deploy Hostpoint → Run workflow** (nur von `main`)

Die SQLite-Laufzeitdateien in `api/data/` (`leaderboard.sqlite`, `-wal`, `-shm`
sowie weitere `*.sqlite*`, `*.db*`, `*.lock`) werden weder überschrieben noch
gelöscht. `api/data/.htaccess` und die Root-`.htaccess` werden weiterhin mit
deployed.

Vor dem `rsync` stempelt der Deploy-Job lokale Asset-URLs in `index.html`
(`style.css`, `game.js` und weitere lokale CSS/JS-/Manifest-/Icon-Dateien) mit
`?v=<kurzer-Commit-SHA>`. So sieht insbesondere iOS Safari nach jedem Deploy
neue URLs. `index.html` im Git bleibt unverändert; das Stempeln passiert nur
im Arbeitsverzeichnis des Deploy-Jobs. Die Root-`.htaccess` ergänzt das mit
No-Cache-Headern. Die JSON-API sendet dieselben No-Cache-Header.

GitHub Secrets unter **Settings → Secrets and variables → Actions**:

| Secret | Pflicht | Beispiel |
|---|---|---|
| `HOSTPOINT_SSH_HOST` | ja | `HauptAccount.ssh.cloud.hostpoint.ch` |
| `HOSTPOINT_SSH_USER` | ja | `HauptAccount` |
| `HOSTPOINT_SSH_KEY` | ja | privater Schlüssel inkl. `BEGIN`/`END`-Zeilen, **ohne** Passphrase |
| `HOSTPOINT_TARGET_PATH` | ja | `/home/HauptAccount/www/ihre-domain.ch` |
| `HOSTPOINT_SSH_PORT` | nein | `22` (Standard, falls leer) |

Deploy-Schlüsselpaar erzeugen (Passphrase leer lassen, sonst kann GitHub
Actions den Key nicht nutzen):

```bash
ssh-keygen -t ed25519 -C "github-hostpoint-deploy" -f ./hostpoint_deploy -N ""
```

- **Privat** (`hostpoint_deploy`): komplett in das Secret `HOSTPOINT_SSH_KEY`
- **Öffentlich** (`hostpoint_deploy.pub`): im Hostpoint Control Panel unter
  **Advanced → SSH-Zugang → SSH Authorized Keys bearbeiten** einfügen

Danach den privaten Key lokal löschen oder sicher verwahren. SSH-Login
funktioniert nur mit dem Hosting-Hauptaccount, nicht mit der Hostpoint ID.

## Schutzschichten gegen Missbrauch

- Serververgabe + Einmal-Seed mit TTL (keine Seed-Farmerei, keine Wiederverwendung)
- Replay-Nachsimulation: Sieg muss nachweisbar sein (inkl. Chord-/Flag-Regeln)
- Zeit-Plausibilität: `time_ms` vs. Aktions-Zeitstempel (Toleranz), Stufen-Bodenwerte
- Mindestabstand zwischen Aktionen (Timestamp-Kompression entwertet)
- Rate-Limit pro IP (Submits/Stunde + Mindestabstand), opportunistisches Pruning
- `UNIQUE`-Hash je Replay (Duplikat-Sperre), Prepared Statements, Namens-Sanitizing
- Same-Origin-CORS; Fremde-Origin nur über `LB_ALLOWED_ORIGINS`
- JSON-Antworten mit `Cache-Control: no-store, no-cache, must-revalidate, max-age=0`,
  `Pragma: no-cache` und `Expires` in der Vergangenheit

## Bekannte Grenze

Ein Bot, der Bretter *echt* lösen kann, bleibt möglich (wie in jedem Online-Minesweeper
mit Replay-Verifikation). Rate-Limits + Zeitböden machen ihn unattraktiv; ganz dicht
wäre nur ein server-autoritatives Spiel (Server owns den Zustand).

## Tests (lokal, ohne Server)

```bash
php -l api/sim.php && php -l api/leaderboard.php
php api/sim.php hash 42 40 9 9 10     # Board-Hash (Cross-Check gegen game.js)
php -S 127.0.0.1:8080 -t .            # API + Seite lokal testen
```
