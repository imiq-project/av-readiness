# AV-RRI Submission-Server — Anleitung für die IT

AV-RRI = Automated Vehicle Regional Readiness Index (bis 03.12.2026: „SMARTAUTO Regional AV-Readiness Assessment“). Kontakt: av-readiness@ovgu.de

**Interne Namen bleiben:** Dienst `smartauto.service`, Ordner `/opt/smartauto/`, Cookie- und Header-Namen (`smartauto_map`, `smartauto_admin`, `X-SmartAuto-Admin`) und der Admin-Nutzer `smartauto` behalten ihre Namen. Sie sind nach außen nicht sichtbar; eine Umbenennung würde nur Risiko bringen.

**Ziel-URL:** `https://imiq-public.et.uni-magdeburg.de/av-readiness`

**Alte URL** `…/smartauto/` leitet dauerhaft auf `…/av-readiness/` weiter (308, Pfad und Parameter bleiben erhalten), damit bereits verschickte Einladungs-, Ergebnis- und Kartenlinks weiter funktionieren (siehe Schritt 4).

**Zweck:** hostet das Assessment (eine statische HTML-Datei) und nimmt die Abgaben der Regionen per POST entgegen; Speicherung in SQLite. **Null Abhängigkeiten** — benötigt nur **Node.js ≥ 22.5** (eingebautes `node:sqlite`), kein `npm install`, kein Datenbankserver.

## Architektur

```
Browser der Region
   │  GET  https://imiq-public.et.uni-magdeburg.de/av-readiness/          → Assessment-Seite
   │  POST https://imiq-public.et.uni-magdeburg.de/av-readiness/submit?key=<KEY>   (JSON, ~10–30 KB)
   ▼
Webserver (nginx/Apache, TLS)  ──proxy──▶  Node-Prozess (127.0.0.1:3000, server.js)
                                                 │
                                                 ▼
                                           submissions.db   (SQLite-Datei im Server-Ordner)
```

## Einrichtung Schritt für Schritt

1. **Ordner ablegen**, z. B. nach `/opt/smartauto/` (Inhalt: `server.js`, `export_json.js`, `package.json`, `public/AV-RRI_Assessment.html`).
2. **Key erzeugen:** `openssl rand -hex 24` → das ist `SUBMIT_KEY`.
3. **Dienst einrichten** (`/etc/systemd/system/smartauto.service`):

   ```ini
   [Unit]
   Description=AV-RRI submission server (Automated Vehicle Regional Readiness Index)
   After=network.target

   [Service]
   Environment=SUBMIT_KEY=HIER_DEN_KEY_EINTRAGEN
   Environment=PORT=3000
   ExecStart=/usr/bin/node /opt/smartauto/server.js
   WorkingDirectory=/opt/smartauto
   Restart=always
   User=www-data

   [Install]
   WantedBy=multi-user.target
   ```

   `systemctl daemon-reload && systemctl enable --now smartauto`
4. **Reverse-Proxy** auf dem bestehenden Webserver:

   nginx:
   ```nginx
   location /av-readiness/ {
       proxy_pass http://127.0.0.1:3000/;   # Slash am Ende: /av-readiness wird abgeschnitten
       proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
       proxy_set_header Host $host;
       client_max_body_size 2m;
   }
   # alter Pfad: dauerhafte Weiterleitung, Pfad und Parameter bleiben (308 behält auch POST bei)
   location ~ ^/smartauto(/.*)?$ {
       return 308 /av-readiness$1$is_args$args;
   }
   ```

   Apache:
   ```apache
   ProxyPass        /av-readiness/ http://127.0.0.1:3000/
   ProxyPassReverse /av-readiness/ http://127.0.0.1:3000/
   # alter Pfad: dauerhafte Weiterleitung, Pfad und Parameter bleiben (308 behält auch POST bei)
   RedirectMatch 308 ^/smartauto/(.*)$ /av-readiness/$1
   RequestHeader set X-Forwarded-For %{REMOTE_ADDR}s
   ```

   Die Weiterleitung muss Pfad und Query-String mitnehmen (`?inv=…`, `report.json?t=…`, `map.html?code=…`). Am besten 308, weil dabei auch ein POST auf `/smartauto/submit` (etwa aus einer noch im Browser zwischengespeicherten alten Seite) ein POST bleibt.

   Falls der Proxy den Pfad-Präfix **nicht** abschneidet: zusätzlich `Environment=BASE_PATH=/av-readiness` in die systemd-Unit — der Server kommt mit beiden Varianten zurecht.
5. **Funktionstest** (von außen):

   ```bash
   curl -I  https://imiq-public.et.uni-magdeburg.de/av-readiness/                      # → 200, HTML
   curl -sI "https://imiq-public.et.uni-magdeburg.de/smartauto/map.html?code=X" | grep -i '^location'   # → /av-readiness/map.html?code=X (308)
   curl -X POST "https://imiq-public.et.uni-magdeburg.de/av-readiness/submit?key=FALSCH" \
        -H "Content-Type: application/json" -d '{}'                                 # → 403
   curl -X POST "https://imiq-public.et.uni-magdeburg.de/av-readiness/submit?key=<KEY>&test=1" \
        -H "Content-Type: application/json" \
        -d '{"responses":{"test":1},"region":{"name":"curl-test"}}'                 # → 204
   curl https://imiq-public.et.uni-magdeburg.de/av-readiness/regions.json              # → 200, JSON
   ```

   (Mit `&test=1` gesendete Abgaben werden als Test markiert und nie auf der Karte gezeigt.)
6. **An Adrian melden:** Bestätigung der URL + den `SUBMIT_KEY`. Adrian trägt dann in der HTML `CONFIG.submitUrl` ein und liefert die finale Datei für `public/` — ab dann erscheint im Tool automatisch der Button „Submit to study server"; der JSON-Download bleibt als Fallback erhalten.

## Endpoint-Contract

- `POST /submit?key=<KEY>`, `Content-Type: application/json`, Body = Export-JSON des Tools
- Antworten: **200** gespeichert (JSON `{"ok":true,"mail":"queued"|"sent"|"none"}`; ältere Fassungen antworteten 204) · **403** falscher/fehlender Key · **400** ungültiger Body · **413** > 1 MB · **429** Rate-Limit (30 POSTs / 10 min / IP, via X-Forwarded-For)
- `POST /submit?key=<KEY>&test=1`: wie oben, Abgabe wird als Test markiert (Spalte `test` = 1) und nie veröffentlicht.
- `GET /` liefert das Assessment.
- `GET /map.html`: mit gültigem Zugangscode (Cookie `smartauto_map`) oder angemeldet in der Konsole die vollständige Karte aus `private/map.html`, sonst die öffentliche Vorschau `public/map_public.html` (Punkte und Namen, keine Werte, Feld für den Code). `GET /map.html?code=ABCD-EFGH` prüft den Code, setzt das Cookie (1 Jahr, `HttpOnly`, `SameSite=Lax`, `Secure`) und leitet weiter; `POST /map-access` (Formular) ebenso; `GET /map-logout` löscht das Cookie. Höchstens 10 falsche Codes je IP in 15 Minuten.
- `GET /points.json` (öffentlich): Name, Land und Position der freigegebenen Regionen, für die Vorschau und `map_teaser.html`.
- `GET /report.json?t=<Token>`: die eigene Abgabe einer Region (Region, Antworten, Begründungen, ohne E-Mail) für den Ergebnislink aus der Ergebnismail. Token zufällig, 128 Bit; höchstens 60 Abrufe je IP in 10 Minuten.
- `GET /regions.json` liefert die **Kartendaten**, nur mit gültigem Zugangscode oder Konsolen-Anmeldung (sonst 401). Enthalten sind nur Abgaben, die das Studienteam in der Konsole **freigegeben** hat (Tabelle `reviews`), mit Einwilligung zur Karte (`consent.map`), vollständig beantwortet, nicht als Test markiert und nicht in `map_overrides.json` ausgeblendet; je `submissionId` gilt die freigegebene `revision` (eine neuere Fassung wartet auf Freigabe, bis dahin bleibt die freigegebene stehen). Nach außen gehen nur: Regionsname, Land, Gebietsart, NUTS-Codes, Monat, die vier Dimensionswerte mit Bandbreite, mittlere Confidence, K.O.-Items. **Keine** Rollen, Begründungen, Einzelantworten oder Zeitstempel. Eine Leseschnittstelle auf einzelne Abgaben gibt es weiterhin nicht.

## Admin-Konsole: `…/av-readiness/admin`

Seit 03.12.2026:

- **Persönliche Konten** (Tabelle `admin_users`): Das Hauptkonto kommt aus `ADMIN_USER`/`ADMIN_PASS_HASH`. Weitere Konten legt ein Admin in der Konsole an (Einstellungen > Zugänge). Die Konten `karolin` und `leander` (Vertretung) legt der Server beim ersten Start ohne Passwort an. Die Konsole erzeugt ein Startpasswort (16 Zeichen), das nur einmal angezeigt wird; beim ersten Anmelden muss die Person ein eigenes Passwort (mindestens 12 Zeichen) setzen. Rollen: Admin (alles, auch Konten und Mailkonto) und Team (alles andere). Jede Person kann ihr Passwort selbst ändern, auch das Hauptkonto: das neue gilt dann vor dem Wert aus der Unit. Das Log nennt bei jeder Änderung den Nutzer.
- **Freigabe** (Tabelle `reviews`): Neue Abgaben warten auf Freigabe. Eine Vorprüfung markiert Ausreißer, zum Beispiel ein sehr hohes Mittel, fast nur Stufe 3, Stufe 3 ohne Begründung oder bei Confidence 1, sehr kurze Bearbeitung oder weite Abstände zum Median der Regionen auf der Karte. Unauffällige Abgaben lassen sich gesammelt freigeben. Entscheidungen: freigeben, zurückstellen (Rückfrage läuft), nicht auf die Karte, zurücknehmen. Beim ersten Start gelten Abgaben, die schon auf der Karte waren, als freigegeben.
- **Ergebnismail und Zugangscodes** (`access.js`, Tabellen `results`, `map_access`): Nach jeder Abgabe geht über das Mailkonto der Konsole eine Mail an die Kontaktadresse, mit dem Profil, einem Link zum Ergebnis (`…/smartauto/?report=<Token>`, One-Pager und vollständiges Profil) und einem Zugangscode zur vollständigen Karte. Spätere Fassungen derselben Abgabe lösen keine neue Mail aus. Höchstens 30 Ergebnismails je Stunde und 3 je Adresse und Tag. Die Vorlagen (Art „Ergebnismail“, Deutsch und Englisch) sind in der Konsole bearbeitbar. Ist noch kein Mailkonto eingetragen, wartet die Mail und geht raus, sobald eines eingetragen ist. Weitere Codes, etwa für Partner, und das Sperren von Codes: Einstellungen > Zugangscodes.
- **Rückfrage direkt senden**: Mit Mailkonto schickt die Konsole die Rückfrage selbst und stellt die Abgabe bis zur Antwort zurück.
- **Auswertung** (Reiter „Auswertung“, Client `admin_analysis.js`, ausgeliefert als `/admin/analysis.js`): `GET /admin/api/analysis` liefert alle Abgaben mit Item-Stufen, Confidence, Belegtexten, Status und den Dimensionswerten (gleiche Berechnung wie die Ergebnisseite), dazu Items, Anker und Gewichte aus dem `CONFIG`-Block von `public/AV-RRI_Assessment.html` und die Profile der Erstanwendung. Berechnet wird im Browser: Überblick, Matrix, Item-Statistik, Regionsprofil, Vergleich und Zweitbewertungen (gewichtetes Kappa), Gruppen, Korrelationen, Ward-Cluster mit MDS-Karte, Begriffe, Rücklauf und CSV-Exporte. Jeder Abruf steht im Log (`admin … analysis`).
- **Kodierung der Belegtexte** (Tabellen `codebook`, `evidence_codes`, legt der Server beim Start selbst an): `GET/POST /admin/api/codes` (Aktionen `add`, `remove`, `define`, `rename`, `delete`). Codes gelten je `submissionId` und Item.

Übersicht aller Abgaben (auch Tests und ältere Fassungen), Detailansicht mit allen Antworten und Begründungen, automatische Prüfhinweise, Karten-Korrekturen per Knopfdruck und Export als CSV/JSON. Für das Projektteam (Adrian), ohne dass die IT bei jeder Abfrage helfen muss.

Seit 02.12.2026 zusätzlich: Rückfragen an die Region. Das Tool fragt beim Start eine Kontakt-E-Mail ab (Pflichtfeld, nie veröffentlicht). In der Konsole lassen sich Items anhaken und eine Frage formulieren; „E-Mail-Entwurf öffnen“ öffnet das eigene Mailprogramm mit fertigem Text an diese Adresse. Status und interne Notiz je Abgabe liegen in der neuen Tabelle `admin_notes` (wird automatisch angelegt).

Reiter „Belegtexte“: Er zeigt die Begründungen aller aktuellen Abgaben nach Item, mit Volltextsuche und Export (`GET /admin/api/evidence`, mit `?format=csv` als Datei). Nur lesend, keine neue Tabelle.

Seit 02.12.2026 außerdem die **Ansprache der Regionen** (Reiter Übersicht, Kontakte, Versand, Vorlagen, Einstellungen; Server: `outreach.js`, Seite: `admin_outreach.js`, ausgeliefert unter `/admin/outreach.js`):

- Kontaktliste mit Gruppen, Filtern, Import (CSV, mit Dublettenprüfung) und Export; Verlauf je Kontakt (Einladung, Erinnerung, Antwort, Anruf, Notiz, unzustellbar).
- Vorlagen mit Platzhaltern (`{Anrede}`, `{Region}`, `{Link}` …), Fassungsnummer je Änderung; jede eingetragene Mail speichert Betreff, Text und Fassung.
- Versand ohne Mailkonto: Die Konsole erzeugt Entwürfe als `.eml` (öffnen in Outlook als Entwurf, `X-Unsent: 1`) oder Links für Outlook im Web; danach trägt Adrian sie als gesendet ein.
- Jeder Kontakt hat einen persönlichen Link `…/av-readiness/?inv=<Kürzel>`. Das Tool schickt das Kürzel mit der Abgabe mit (`session.invite`); die Konsole ordnet die Abgabe so dem Kontakt zu.
- **Direktversand (`mailer.js`, ohne Zusatzpakete):** Trägt Adrian unter Einstellungen > Mailkonto Kennung und Passwort eines Mailkontos ein, sendet der Server selbst per SMTP (STARTTLS auf 587 oder TLS auf 465, Zertifikat wird geprüft), jede Mail einzeln mit Pause und Tageslimit, und trägt sie in den Verlauf ein. Erinnerungen gehen als Antwort auf die erste Mail (In-Reply-To), damit der Verlauf beim Empfänger zusammenbleibt.
- **Antworten:** Ist ein Posteingangsserver (IMAP) eingetragen, liest der Server alle 10 Minuten neue Mails (nur lesend, `EXAMINE`/`BODY.PEEK`, ändert nichts im Postfach). Gespeichert werden nur Mails von Adressen aus der Kontaktliste, Antworten auf eigene Mails und Unzustellbar-Meldungen; alles andere wird verworfen. Abwesenheitsnotizen werden als solche markiert.
- **Passwort:** AES-256-GCM verschlüsselt in `outreach_settings`; Schlüssel aus `MAIL_KEY` oder der Datei `mail.key` (wird mit Rechten 600 angelegt). Die Konsole zeigt das Passwort nie wieder an. Wer Datenbank und Schlüssel lesen kann, kann es entschlüsseln: am besten ein eigenes Konto für die Erhebung nehmen.
- Ausgehende Verbindungen nur zu den eingetragenen Mailservern (OVGU: `mail.ovgu.de:587`, IMAP z. B. `cyrus.ovgu.de:993` oder `exchange.ovgu.de:993`).

**Einrichten (einmalig):**

1. `node admin_setup.js adrian` im Server-Ordner ausführen. Es gibt aus: zwei `Environment=`-Zeilen (`ADMIN_USER`, `ADMIN_PASS_HASH`) und ein neues Zufallspasswort mit 20 Zeichen.
2. Die Zeilen in `/etc/systemd/system/smartauto.service` unter `[Service]` eintragen, dann `systemctl daemon-reload && systemctl restart smartauto`.
3. Nutzername und Passwort **persönlich oder telefonisch** an Adrian geben, nicht per unverschlüsselter Mail.

Ohne `ADMIN_PASS_HASH` ist die Konsole abgeschaltet (alle `/admin`-Adressen antworten mit 404). Neues Passwort: `admin_setup.js` erneut ausführen und Zeilen ersetzen. Optional lässt sich ein zweiter Faktor zuschalten: `node admin_setup.js adrian --totp` erzeugt zusätzlich `ADMIN_TOTP`; dann verlangt die Anmeldung auch den Code aus einer Authenticator-App.

**Sicherheit** (die Konsole ist bewusst ohne VPN aus dem Internet erreichbar):

- Anmeldung mit Nutzername und langem Zufallspasswort (wird nicht von Hand gewählt); optional zusätzlich Einmalcode aus einer Authenticator-App, jeder Code gilt dann nur einmal.
- Höchstens 5 Fehlversuche je IP in 15 Minuten; nach 20 Fehlversuchen insgesamt binnen einer Stunde ist die Anmeldung für alle eine Stunde gesperrt.
- Passwort nur als scrypt-Hash gespeichert; Sitzungscookie zufällig (256 Bit), `HttpOnly`, `Secure`, `SameSite=Strict`, höchstens 8 Stunden, nach 60 Minuten ohne Aktivität abgelaufen.
- Ändernde Anfragen brauchen einen eigenen Header und eine passende Herkunft (Schutz gegen Cross-Site-Anfragen); strenge Content-Security-Policy, kein Caching, kein Einbetten in fremde Seiten.
- Jede Anmeldung, jeder Fehlversuch, jede Änderung und jeder Export steht im Log: `journalctl -u smartauto | grep admin`.
- Voraussetzung: Die Seite läuft nur über HTTPS (ist über den bestehenden Proxy so). Der Proxy sollte `X-Forwarded-For` setzen (steht schon in der Anleitung oben), damit die Sperre je IP greift.

## Korrekturen an der Karte (optional): `map_overrides.json`

Datei neben `server.js`, wird bei Änderung automatisch neu gelesen (kein Neustart). Ohne Datei wird alles Passende gezeigt.

```json
{
  "hide": ["<id>"],
  "edit": {
    "<id>": { "name": "Burgenlandkreis", "country": "Germany", "nuts": ["DEE08"],
              "lat": 51.13, "lon": 11.95, "approx": true, "group": "Sachsen-Anhalt" }
  }
}
```

`<id>` steht in `regions.json` bei jeder Bewertung (`assessments[].id`). `hide` blendet aus (z. B. Dubletten), `edit` korrigiert Name, Land oder Gebiet, setzt einen Punkt für Regionen ohne NUTS-Code, und `group` führt Bewertungen derselben Region zur Bewertungshistorie zusammen. Am einfachsten pflegt Adrian die Datei über die Admin-Konsole (Knöpfe „Ausblenden“, „Korrektur speichern“); von Hand bearbeiten geht weiterhin.

## Die Datenbank

- **SQLite = eine einzige Datei** (`submissions.db`) neben `server.js`. Kein DB-Server, keine Zugangsdaten, nichts zu installieren; angelegt wird sie beim ersten Start automatisch.
- **Schema** (bewusst minimal — die Abgabe wird unzerlegt gespeichert):

  | Spalte | Inhalt |
  |---|---|
  | `id` | laufende Nummer |
  | `received_at` | Eingangszeitpunkt (ISO, UTC) |
  | `region` | Regionsname aus der Abgabe (nur zur Orientierung) |
  | `payload` | das komplette Export-JSON als Text |
  | `test` | 1 = Testabgabe (gesendet mit `?test=1`), sonst 0; wird beim ersten Start des neuen `server.js` automatisch ergänzt |

- **Reinschauen** (optional): `sqlite3 submissions.db "SELECT id, received_at, region FROM submissions;"`
- **Export für die Auswertung:** `node export_json.js` → erzeugt `export/submission_<id>_<region>.json`; diese Dateien gehen an Adrian (Drag & Drop ins Analyse-Dashboard). Mehrfachabgaben einer Region sind an `id`/`received_at` erkennbar; es zählt i. d. R. die neueste.
- **Backup:** die Datei `submissions.db` regelmäßig sichern (einfaches Datei-Backup genügt; zur Sicherheit vorher `systemctl stop smartauto` oder `sqlite3 submissions.db ".backup backup.db"`).

## Betrieb

- Logs: `journalctl -u smartauto -f` · Neustart: `systemctl restart smartauto`
- Node < 22.5? Entweder Node aktualisieren oder auf `better-sqlite3` umbauen (gleiche Tabelle, ~5 Zeilen Unterschied).
- Datenschutz: Veröffentlicht wird nur, was in `regions.json` steht (siehe oben); Grundlage ist die Pflicht-Einwilligung auf der ersten Seite des Tools. Die Payload enthält per Design keine Namen (nur Rollen + Freitext-Evidenz); das Formular weist die Ausfüllenden darauf hin, keine personenbezogenen Daten Dritter einzutragen.
