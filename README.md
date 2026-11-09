# GCP Teilefinder

Mobile Web-App zur Identifikation von Fahrzeugteilen: Fahrzeugschein scannen (oder HSN/TSN eingeben),
Teilewunsch prüfen lassen und eine belegte Teile-Recherche über NVIDIA NIM erhalten.

## Voraussetzungen

- Node.js 18 oder neuer
- Ein gültiger NVIDIA-API-Schlüssel (build.nvidia.com)

## Installation

```bash
npm install
```

## Umgebungsvariablen

Alle Werte liegen serverseitig in `.env` (Vorlage: `.env.example`). Pflicht ist nur der Schlüssel.
Die Modell- und Limit-Angaben sind optional und mit den hier gezeigten Standardwerten vorbelegt.

```
NVIDIA_API_KEY=DEIN_SCHLUESSEL
NVIDIA_BASE_URL=https://integrate.api.nvidia.com/v1

NVIDIA_MODEL_OCR=nvidia/nemotron-3.5-super-vl-120b-a12b
NVIDIA_MODEL_VALIDATE=meta/muse-glimmer-30b
NVIDIA_MODEL_PLAN=meta/muse-glimmer-30b
NVIDIA_MODEL_BILSTEIN=meta/muse-glimmer-30b
NVIDIA_MODEL_CHECK=meta/muse-glimmer-30b

SEARCH_PROVIDER=duckduckgo
BRAVE_API_KEY=
TAVILY_API_KEY=

BILSTEIN_ENABLED=true

LIMIT_OCR_MS=300000
LIMIT_PRUEFUNG_MS=60000
LIMIT_RECHERCHE_PFAD_MS=120000
LIMIT_ABSCHLUSS_MS=90000
LIMIT_GESAMT_MS=150000

# Katalog-Testmodus (optional, standardmäßig aus)
AUTOPARTS_API_KEY=
AUTOPARTS_BASE_URL=https://auto-parts-catalog.apiprofile.com
AUTOPARTS_ENABLED=false
AUTOPARTS_LANG_ID=1
AUTOPARTS_COUNTRY_ID=63
AUTOPARTS_MAX_CALLS_PER_SEARCH=8
# serverseitiger Basic-Auth-Testzugang für die Katalogrouten
AUTOPARTS_TEST_USER=
AUTOPARTS_TEST_PASS=

# Supabase (Login, Rollen, geschützte Bereiche). Alle drei Werte bleiben serverseitig.
SUPABASE_URL=
SUPABASE_ANON_KEY=
SUPABASE_SERVICE_ROLE_KEY=

# KI-Chat (Gemini) – serverseitiger Teileanfrage-Assistent. Nur Platzhalter, echter Schlüssel nur in .env.
GEMINI_API_KEY=dein_gemini_api_key_hier
GEMINI_MODEL=gemini-3.5-flash
GEMINI_FALLBACK_MODELS=gemini-3.6-flash,gemini-3.5-flash-lite
GEMINI_TIMEOUT_MS=60000
```

## Start

```bash
npm start
```

Die App läuft unter **http://localhost:3000**.

## Auf dem Handy öffnen

1. Stelle sicher, dass Handy und Rechner im selben WLAN sind.
2. Ermittle die lokale IP-Adresse deines Rechners.
3. Öffne im Handy-Browser: `http://<DEINE-IP>:3000`

## Anmeldung, Rollen und Bereiche (Supabase)

Es gibt folgende Seiten:

| Route | Zugriff | Zweck |
| --- | --- | --- |
| `/` | öffentlich | Weiterleitung nach Anmeldung: nicht angemeldet → `/login`, `staff` → `/staff`, `customer` → `/customer` |
| `/login` | öffentlich | Anmeldung mit E-Mail und Passwort |
| `/staff` | nur `staff` | Mitarbeiter-Dashboard (Übersicht, Chats/Anfragen, Kunden, Fahrzeuge, Historie) |
| `/customer` | nur `customer` | Kundenportal mit KI-Teileanfrage-Chat (Fahrzeug wählen, Chat, „Letzte Chats“) |

> Die frühere öffentliche Startseite (`public/index.html`) ist nicht mehr erreichbar. `/` und
> `/index.html` leiten gemäß der Rollenlogik weiter; ohne Anmeldung landet man immer auf `/login`.

### Datenbank einrichten

Einmalig im Supabase-Dashboard unter **SQL Editor** ausführen:

```
sql/schema.sql
```

Das Skript legt die Tabellen `requests`, `messages`, `request_events`, `vehicles` und
`customer_notes` an, ergänzt Indizes, Trigger (u. a. Historie und Statusschutz) und aktiviert
Row Level Security mit passenden Policies. Es ist mehrfach ausführbar. Vorausgesetzt wird die
bereits vorhandene Tabelle `public.profiles` (siehe unten) mit den Rollen `staff` und `customer`.

Der Abschnitt **„KI-CHAT“** ergänzt die Tabellen `chat_sessions`, `chat_messages` und
`part_requests` (inkl. RLS-Policies und Statusschutz-Trigger) für den Teileanfrage-Chat. Die
bestehenden Tabellen `requests`, `messages`, `request_events` und `vehicles` bleiben unverändert.

### Login- und Rollen-Flow

1. Auf `/login` werden E-Mail und Passwort eingegeben.
2. Der Express-Server meldet sich mit dem **Anon-Key** bei Supabase Auth an
   (`signInWithPassword`). Das Passwort wird nie gespeichert.
3. Aus `public.profiles` wird die Rolle geladen. Fehlt ein Profil, wird die Sitzung sofort
   wieder verworfen und eine verständliche Meldung angezeigt (ohne technische Details).
4. Die Sitzung liegt in **httpOnly-Cookies** (`gcp_sb_access`, `gcp_sb_refresh`); der Browser
   kann die Token nicht auslesen. Das Frontend spricht **nie** direkt mit Supabase.
5. Bei jedem Aufruf von `/staff` bzw. `/customer` prüft der Server die Sitzung **und** die Rolle:
   - nicht angemeldet → Weiterleitung zu `/login`
   - falsche Rolle → Weiterleitung in den eigenen Bereich
   - alles korrekt → Ausliefern der geschützten HTML-Seite (liegt außerhalb von `public/`)

Voraussetzung in Supabase: **Neue Registrierungen sind deaktiviert**; Konten werden ausschließlich
im Supabase-Dashboard oder serverseitig angelegt. Für jeden Nutzer existiert ein Eintrag in
`public.profiles` mit `role` = `staff` oder `customer`.

### Testanleitung

Voraussetzung: `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` und
`GEMINI_API_KEY` sind in `.env` gesetzt und `sql/schema.sql` wurde ausgeführt. Der Kunden-Testnutzer
braucht mindestens ein Fahrzeug in `vehicles`. Server starten mit `npm start`.

1. **Als Mitarbeiter anmelden:** `http://localhost:3000/login` öffnen, die E-Mail/Passwort des
   staff-Testnutzers eingeben → Weiterleitung nach `/staff`. Kopfzeile zeigt Name/E-Mail, Rolle
   „Mitarbeiter“ und den Abmelden-Button.
2. **Als Kunde anmelden:** im selben Browser zuvor abmelden, dann mit dem customer-Testnutzer
   anmelden → Weiterleitung nach `/customer` mit Fahrzeugauswahl und „Letzte Chats“.
3. **Kunde erreicht `/staff` nicht:** als Kunde eingeloggt `/staff` direkt aufrufen
   (`http://localhost:3000/staff`) → automatische Weiterleitung nach `/customer`.
4. **Mitarbeiter erreicht `/customer` nicht:** als Mitarbeiter eingeloggt `/customer` direkt
   aufrufen → automatische Weiterleitung nach `/staff`.
5. **Nicht angemeldet:** in einem privaten Fenster `http://localhost:3000/staff` bzw.
   `http://localhost:3000/customer` aufrufen → Weiterleitung zu `/login`.

Zusätzlich prüfbar über die API (Statuscodes werden serverseitig gesetzt):
`GET /api/auth/me` liefert ohne Login `401`, `GET /api/staff/metrics` als Kunde `403`,
`GET /api/chats` ohne Login `401`.

#### KI-Chat testen (Abnahme)

1. Als **Kunde** anmelden und im Bereich „Teileanfrage starten“ ein Fahrzeug wählen → „Chat starten“.
2. Im Chat schreiben: **„Bremse vorne“**.
3. Die KI fragt nach (z. B. Bremsbeläge oder Bremsscheiben). Antworten: **„Bremsbeläge“**.
4. Ggf. weitere gezielte Fragen beantworten (Position/Seite/Menge).
5. Die KI zeigt eine **Zusammenfassung** und den Button „Anfrage übergeben“. Prüfen und bestätigen.
6. Danach ist der Chat für den Kunden **nur noch lesbar** (Eingabefeld verschwindet, Hinweis erscheint).
7. Der Chat erscheint unter **„Letzte Chats“** mit dem Fahrzeug als Titel und dem Status.
8. Als **Mitarbeiter** anmelden → Reiter „Chats“. Die neue Anfrage ist hervorgehoben; oben stehen der
   Zähler und ein Badge am Reiter. „Anfrage öffnen“ zeigt Kunde, Fahrzeug (FIN/HSN/TSN), Teilewunsch,
   Menge, Kommentar und den **Chatverlauf**.
9. Im Detail-Dialog den **Status** ändern (z. B. auf „In Bearbeitung“) und speichern.
10. Zurück im Kundenbereich (nach Neuladen): der Status der Anfrage ist aktualisiert; neue Nachrichten
    sind nur möglich, wenn der Status „wartet_auf_kunde“ ist.

### Bewusst leer / späterer Ausbau

Diese Bereiche sind absichtlich als Platzhalter angelegt und werden in späteren Schritten befüllt:

- **Kundenportal** – „Fahrzeugschein scannen“ zeigt weiterhin nur den Hinweis
  „Fahrzeugschein-Scan folgt in einem späteren Schritt.“ (OCR-/Scan-Flow folgt).
- **Fahrzeuge** – „Noch keine Fahrzeuge hinterlegt.“ (Fahrzeugschein-Verarbeitung folgt).
- **Historie** – leer (Events entstehen automatisch, sobald Anfragen/Nachrichten/Fahrzeuge existieren).

## KI-Teileanfrage-Chat (Gemini)

Der Kunde beschreibt im Chat seinen Teilewunsch. Gemini (serverseitig, `@google/genai`,
`process.env.GEMINI_API_KEY`) stellt bei Bedarf gezielte Rückfragen und erzeugt daraus eine
**strukturierte Teileanfrage**. Der Chat-Assistent recherchiert **nicht** selbst: keine Preise,
keine Verfügbarkeiten, keine Teilenummern, keine Passformgarantie, keine Bestellfreigabe.

- Modell: `GEMINI_MODEL` (Standard `gemini-3.5-flash`, Text-Chat mit Structured Output).
  Ältere Modelle wie `gemini-2.5-flash`/`gemini-2.5-flash-lite` werden von der Gemini-API
  inzwischen abgelehnt (HTTP 404, „no longer available to new users“); `gemini-3.7/3.8-flash`
  sind zeitweise überlastet (HTTP 503). `gemini-3.5-flash` ist stabil verfügbar.
- Fallback: Bei Überlastung (HTTP 503), Rate-Limit (HTTP 429) oder Timeout wird automatisch
  das nächste Modell aus `GEMINI_FALLBACK_MODELS` (kommagetrennt, Standard
  `gemini-3.6-flash,gemini-3.5-flash-lite`, maximal 3) versucht. Jeder Wechsel wird serverseitig
  mit Ausgangsmodell, Zielmodell, Status und Dauer protokolliert. Schlagen alle Modelle fehl,
  erhält der Kunde die Meldung „Der KI-Chat ist derzeit stark ausgelastet. Bitte versuche es in
  wenigen Minuten erneut.“ Nicht-modellbezogene Fehler (z. B. Schlüsselproblem) lösen keinen
  Fallback aus.
- Timeout: `GEMINI_TIMEOUT_MS` (Standard `60000`). Ein hängender API-Aufruf wird abgebrochen
  und als sauberer Fehler behandelt, statt die Anfrage unbegrenzt zu blockieren.
- Der Schlüssel wird nur aus `process.env.GEMINI_API_KEY` gelesen und nie geloggt; bei Fehlern
  protokolliert der Server ausschließlich HTTP-Status, Fehlername, Kurzmeldung (ohne Schlüssel)
  und ob der Schlüssel vorhanden ist. Kunden sehen nur eine allgemeine, verständliche Meldung.

- Die KI-Antwort ist ein validiertes JSON (Structured Output) mit `reply`, `vehicle`, `part`
  (`category`, `position`, `side`, `quantity`, `customerNote`), `status`
  (`ready_for_review`, `need_more_info`, `unclear`) und `missingInfo`.
- Das Backend validiert zusätzlich und ersetzt die Fahrzeugdaten durch die **bestätigten**
  Kundendaten. Fehlen Fahrzeugdaten oder sind sie widersprüchlich, wird keine Anfrage erstellt.
- Die Anfrage bleibt **Entwurf**, bis der Kunde sie bestätigt. „Übergeben“ bedeutet
  `part_requests.details.submitted = true` – erst dann erscheint sie im Mitarbeiter-Dashboard.
- Ein übergebener Chat ist für den Kunden nur noch lesbar; im Status `wartet_auf_kunde`
  (Rückfrage des Teams) kann der Kunde wieder antworten.

Endpunkte (alle serverseitig auf Rolle und Eigentum geprüft):

| Methode & Route | Zugriff | Zweck |
| --- | --- | --- |
| `POST /api/customer/vehicles/scan` | `customer` | Fahrzeugschein-Foto → bestehende OCR-Logik, gibt erkannte Fahrzeugdaten zurück (speichert nichts) |
| `POST /api/customer/vehicles` | `customer` | bestätigtes Fahrzeug speichern (serverseitig validiert, FIN-Duplikat beim selben Kunden wird vermieden) |
| `POST /api/chats/start` | `customer` | Chat für ein bestätigtes Fahrzeug anlegen (Titel aus dem Fahrzeug) |
| `POST /api/chats/:chatSessionId/message` | `customer` | Kunden-Nachricht speichern, Gemini aufrufen, Entwurf pflegen |
| `GET /api/chats` | `customer` | eigene Chats („Letzte Chats“) |
| `GET /api/chats/:chatSessionId` | `customer` | Verlauf, Fahrzeug, Anfragestatus, Entwurf |
| `POST /api/chats/:chatSessionId/submit` | `customer` | Anfrage bestätigen und an das Dashboard übergeben |
| `GET /api/customer/vehicles` | `customer` | eigene Fahrzeuge für die Auswahl |
| `GET /api/staff/requests` | `staff` | übergebene Anfragen + Zähler neuer Anfragen |
| `GET /api/staff/requests/:id` | `staff` | Anfrage-Detail inkl. Chatverlauf |
| `PATCH /api/staff/requests/:id/status` | `staff` | Status ändern (im Nutzerkontext, damit der Trigger greift) |

### Primärer Kundenablauf: Fahrzeugschein scannen

Der bevorzugte Weg im Kundenportal beginnt mit dem Scan (die Auswahl gespeicherter Fahrzeuge
bleibt zusätzlich erhalten):

1. „Fahrzeugschein scannen“ öffnet den Scan-Dialog (Kamera am Handy, Bild-Upload am PC).
2. Das Bild wird clientseitig verkleinert und an `POST /api/customer/vehicles/scan` gesendet.
3. Der Server nutzt die **bestehende OCR-Logik** (`rolleFahrzeugdaten`, unverändert) und gibt
   die erkannten Felder zurück (FIN, HSN, TSN, Hersteller, Modell, Erstzulassung, Kraftstoff,
   Leistung, Hubraum). Unlesbare Werte bleiben leer – es wird nichts geraten; **nichts wird gespeichert**.
4. Der Kunde prüft/korrigiert die Felder und bestätigt. Erst jetzt speichert
   `POST /api/customer/vehicles` das Fahrzeug. Eine bereits geprüfte FIN wird **nicht**
   erneut streng validiert; blockiert wird nur eine leere oder klar ungültige FIN
   („Bitte FIN prüfen oder manuell eingeben.“). Eine von der OCR als unsicher markierte
   FIN erscheint lediglich als dezenter Hinweis („Bitte FIN kurz prüfen.“) und blockiert nicht.
5. Direkt danach wird automatisch `POST /api/chats/start` aufgerufen und der Chat für dieses
   Fahrzeug geöffnet. Das Bild selbst wird nie gespeichert.

Schlägt der Scan fehl, erscheint eine verständliche Meldung; der Kunde kann erneut fotografieren
oder die Daten manuell eingeben.

Fehlerfälle werden kundenfreundlich beantwortet (ohne technische Details): Gemini nicht
erreichbar → „Der Chat ist derzeit nicht verfügbar. Bitte versuche es später erneut.“; Rate Limit
→ verständliche Auslastungsmeldung; ungültige KI-Antwort → keine Anfrage, Chat läuft weiter.

## Ablauf in der App

1. **Fahrzeugdaten** – Foto des Fahrzeugscheins aufnehmen/hochladen oder HSN/TSN manuell eingeben. Der
   Teilewunsch ist zusätzlich erforderlich.
2. **FIN-Bestätigung** – Wird eine FIN gelesen, muss sie über ein Modal („FIN überprüfen“) bestätigt oder
   verworfen werden („Neues Foto“). Ist sie unlesbar, kann – sofern HSN/TSN vorliegen – ohne FIN fortgefahren werden.
3. **Teilewunsch-Prüfung** – Ungenaue Wünsche lösen genau eine Rückfrage aus (Modal mit schwarzem Hintergrund,
   roter Rand), maximal drei Runden. Danach erfolgt eine gezielte Aufforderung zur Präzisierung.
4. **Recherche** – Zwei Wege laufen parallel, der Fortschritt erscheint live; ein Abbruch ist jederzeit möglich.
5. **Ergebnisansicht** – eigene Ansicht mit FIN, Fahrzeugdaten, normalisiertem Teilewunsch, Rechercheergebnis,
   getrennten OE-Kandidaten und Zubehörartikeln, Quellen/Einschränkungen sowie „Neues Fahrzeug scannen“.

## Modellrollen

Die Rollen sind getrennte Aufrufe und können dasselbe Modell nutzen:

| Rolle | Aufgabe | Standardmodell | Env-Variable |
| --- | --- | --- | --- |
| OCR | Fahrzeugdaten aus Bild/HSN/TSN extrahieren | `nvidia/nemotron-3.5-super-vl-120b-a12b` | `NVIDIA_MODEL_OCR` |
| Validierung | Teilewunsch prüfen, Rückfragen erzeugen | `meta/muse-glimmer-30b` | `NVIDIA_MODEL_VALIDATE` |
| Planung | Suchbegriffe und Auswertung der Quellen | `meta/muse-glimmer-30b` | `NVIDIA_MODEL_PLAN` |
| Bilstein | Auswertung des Bilstein-PartsFinder | `meta/muse-glimmer-30b` | `NVIDIA_MODEL_BILSTEIN` |
| Prüfer | Abschließende Belegprüfung | `meta/muse-glimmer-30b` | `NVIDIA_MODEL_CHECK` |

## Recherchewege

- **Weg A – allgemeine Webrecherche:** echte Suche über den konfigurierten Anbieter
  (`duckduckgo` ohne Schlüssel, alternativ `brave`/`tavily` mit Schlüssel), anschließend werden bis zu fünf
  Produktseiten tatsächlich abgerufen und ausgewertet.
- **Weg B – Bilstein PartsFinder:** Der PartsFinder ist eine clientseitig gerenderte Anwendung mit CAPTCHA.
  Eine automatisierte Abfrage ist daher nicht zulässig; der Weg meldet den Grund ehrlich als
  „nur clientseitig und CAPTCHA“ und verweist auf die manuelle Prüfung im Katalog.

## API

- `GET /api/health` – Status, aktive Modelle, Suchanbieter und Bilstein-Schalter
- `POST /api/analyse` – Fahrzeugdaten aus Bild oder HSN/TSN
- `POST /api/pruefen` – Teilewunsch prüfen
- `POST /api/recherche` – Recherche als Server-Sent-Events-Stream (`start`, `fortschritt`, `ergebnis`, `fehler`)

### Katalog-Testmodus (AutoPartsAPI)

Optionaler, FIN-basierter Katalog-Testmodus. Er ist nur aktiv, wenn `AUTOPARTS_ENABLED=true`
und ein Schlüssel gesetzt ist, und wird ausschließlich durch ausdrückliche Klicks auf
beschriftete Buttons ausgelöst – nie durch Upload, OCR-Bestätigung, Seitenladen, Texteingabe
oder Rendern. Alle Anbieteraufrufe laufen serverseitig; der Schlüssel verlässt den Server nie.

- `GET /api/katalog/status` – Modus/Schlüssel/Zugang konfiguriert? (kein Anbieteraufruf)
- `POST /api/katalog/vehicle` – genau ein VIN-Aufruf, erzeugt die Katalogsitzung
- `POST /api/katalog/groups` – Teilegruppen des Katalogfahrzeugs
- `POST /api/katalog/articles` – Artikel einer Blattkategorie (nur die angeforderte Seite)
- `POST /api/katalog/criteria/vehicle` – fahrzeugbezogene Kriterien
- `POST /api/katalog/criteria/article` – artikelspezifische Merkmale
- `POST /api/katalog/oe-references` – OE-Querverweise eines gewählten Artikels

Die Katalogrouten sind durch einen serverseitigen Testzugang (HTTP-Basic-Auth, `AUTOPARTS_TEST_USER` /
`AUTOPARTS_TEST_PASS`) geschützt. Jede Sitzung hat ein Aufrufkontingent (`AUTOPARTS_MAX_CALLS_PER_SEARCH`,
Standard 8); der lokale Zähler in der Oberfläche ist **nicht** das verbindliche Restkontingent des
Anbieterkontos. Ohne eindeutig belegte IDs wird **keine** Folgeabfrage gestartet, sondern der Status
`mapping_required` samt Schema-Diagnose zurückgegeben. Eine leere Kriterien-/Merkmalsantwort ist kein
Passformnachweis. Unklare Referenztypen werden nicht als OE-Nummer gewertet.

## Hinweise

- Der API-Schlüssel verbleibt ausschließlich serverseitig in der `.env` und wird nie an das Frontend ausgeliefert.
- Es werden keine OEM-Nummern erfunden und keine Passform zugesagt. Trifft etwas nicht belegbar zu, wird das
  offen ausgewiesen.
- Die App gibt bei Fehlern nur verständliche deutsche Meldungen aus (keine Stacktraces, keine Schlüssel).
- Die Laufzeitlimits sind praxisgerecht gesetzt, da die verfügbaren Reasoning-Modelle real in etwa 25–50 s
  antworten. Sie lassen sich über die `LIMIT_*`-Variablen anpassen.
