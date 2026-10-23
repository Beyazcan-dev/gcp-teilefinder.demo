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

## Hinweise

- Der API-Schlüssel verbleibt ausschließlich serverseitig in der `.env` und wird nie an das Frontend ausgeliefert.
- Es werden keine OEM-Nummern erfunden und keine Passform zugesagt. Trifft etwas nicht belegbar zu, wird das
  offen ausgewiesen.
- Die App gibt bei Fehlern nur verständliche deutsche Meldungen aus (keine Stacktraces, keine Schlüssel).
- Die Laufzeitlimits sind praxisgerecht gesetzt, da die verfügbaren Reasoning-Modelle real in etwa 25–50 s
  antworten. Sie lassen sich über die `LIMIT_*`-Variablen anpassen.
