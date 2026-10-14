# GCP Teilefinder

Eine mobile Web-App zum Scannen eines Fahrzeugscheins und zur Recherche von Ersatzteilen mit Hilfe von NVIDIA NIM (Nemotron Nano VL).

## Voraussetzungen

- Node.js 18 oder neuer
- Ein gültiger NVIDIA-API-Schlüssel (build.nvidia.com)

## Installation

```bash
npm install
```

## API-Schlüssel

Der Schlüssel liegt in der Datei `.env` im Projektroot (siehe `.env.example`):

```
NVIDIA_API_KEY=DEIN_SCHLUESSEL
```

Bitte vor dem Start prüfen, dass der eigene Schlüssel in `.env` eingetragen ist.

## Start

```bash
npm start
```

Die App läuft unter **http://localhost:3000**.

## Auf dem Handy öffnen

1. Stelle sicher, dass Handy und Rechner im selben WLAN sind.
2. Ermittle die lokale IP-Adresse deines Rechners.
3. Öffne im Handy-Browser: `http://<DEINE-IP>:3000`

## Hinweise

- Der API-Schlüssel verbleibt ausschließlich serverseitig in der `.env` und wird nie an das Frontend ausgeliefert.
- Fahrzeugscheinfoto und Teilewunsch werden nur vom Backend an NVIDIA NIM gesendet.
- Die App gibt bei Fehlern nur verständliche deutsche Meldungen aus (keine Stacktraces, keine Schlüssel).
