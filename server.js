import 'dotenv/config';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import OpenAI from 'openai';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
app.use(express.json({ limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Root-Route liefert die Startseite explizit aus (robust gegenüber Static-Serving auf Render).
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const PORT = process.env.PORT || 3000;
const MODEL = 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning';
const NVIDIA_BASE_URL = 'https://integrate.api.nvidia.com/v1';

// API-Schlüssel wird NUR hier serverseitig gelesen.
const openai = new OpenAI({
  apiKey: process.env.NVIDIA_API_KEY,
  baseURL: NVIDIA_BASE_URL,
});

const SYSTEM_PROMPT = `Du bist der interne Teileassistent von GCP.
Übersetze Kundensprache in Fachbegriffe und nenne den nächsten Katalogschritt.
Unterscheide: Kunde meint, Katalog zeigt, zum Bestellen verwenden.
HSN ohne TSN, Modellname ohne Motorcode und FIN ohne Bauteilprüfung reichen nicht.
Links/rechts, innen/außen und vorne/hinten nur abfragen, wenn sie die Teilenummer ändern können.
Bei mehreren Varianten keine stillschweigende Auswahl treffen.
Keine OEM-Nummer erfinden.
Keine Passformzusage ohne Katalogbeleg.
Wenn der Nutzer nur fragt, „wo klicke ich?“, antworte mit dem nächsten Katalogschritt.
NML bedeutet: alte Nummer merken, aktuelle Nachfolgenummer zum Suchen verwenden.
„Siehe Bildtafel" ist ein Verweis, kein fehlendes Teil.
Mehrere Nummern können Alternativen statt benötigter Menge sein.
Importfahrzeuge können im Katalog fehlen. Dann nicht raten.

Antworte NUR als JSON-Objekt (kein Markdown, kein Text davor oder danach) mit folgenden Feldern:
fin, fin_unsicher, hsn, tsn, hersteller, erstzulassung,
teil_vermutung, fehlende_angabe, katalog_suchbegriffe,
nicht_anklicken, status, oem_alt, oem_aktuell, austausch,
aftermarket, risiken, naechster_schritt, kundenantwort.

Typen:
- fin, hsn, tsn, hersteller, erstzulassung, teil_vermutung, nicht_anklicken, naechster_schritt, kundenantwort: string
- fin_unsicher: boolean
- fehlende_angabe, katalog_suchbegriffe, oem_alt, oem_aktuell, austausch, aftermarket, risiken: array of strings
- status: genau einer von "katalogbestaetigt", "recherchenkandidat", "klaerung_noetig", "nicht_gefunden"

Regeln:
- Keine OEM-Nummer erfinden. Ohne Katalogbeleg ist der Status höchstens "recherchenkandidat".
- FIN immer zur Bestätigung anzeigen; unsichere Zeichen im Fahrzeugschein als unsicher markieren (fin_unsicher: true).
- Bei mehreren Fahrzeug- oder Teilevarianten nachfragen statt eine stillschweigend auszuwählen.
- Internet- oder Modellvermutungen höchstens als "recherchenkandidat" markieren.
- Keine Passformzusage ohne Katalogbeleg.`;

const ALLOWED_STATUSES = ['katalogbestaetigt', 'recherchenkandidat', 'klaerung_noetig', 'nicht_gefunden'];
const ARRAY_FIELDS = ['fehlende_angabe', 'katalog_suchbegriffe', 'nicht_anklicken', 'oem_alt', 'oem_aktuell', 'austausch', 'aftermarket', 'risiken'];
const STRING_FIELDS = ['fin', 'hsn', 'tsn', 'hersteller', 'erstzulassung', 'teil_vermutung', 'naechster_schritt', 'kundenantwort'];

app.post('/api/suchen', async (req, res) => {
  try {
    const { image, imageMime, teilewunsch, hsn, tsn } = req.body || {};

    if (!teilewunsch || String(teilewunsch).trim().length === 0) {
      return res.status(400).json({
        fehler: 'Bitte gib zuerst deinen Teilewunsch ein (z. B. „Achsmanschette außen vorne“).',
      });
    }

    if (!process.env.NVIDIA_API_KEY) {
      return res.status(500).json({
        fehler: 'Der Zugriff auf die KI ist derzeit nicht möglich (API-Schlüssel oder Berechtigung). Bitte den Administrator prüfen.',
      });
    }

    // Manuell eingegebene KBA-Daten (werden als bestätigt behandelt).
    const manualHsn = hsn ? String(hsn).trim().toUpperCase() : '';
    const manualTsn = tsn ? String(tsn).trim().toUpperCase() : '';
    const manualLines = [];
    if (manualHsn) manualLines.push(`HSN (vom Nutzer bestätigt): ${manualHsn}`);
    if (manualTsn) manualLines.push(`TSN (vom Nutzer bestätigt): ${manualTsn}`);

    // Fahrzeugscheinfoto als Base64-Data-URL (nur vom Backend an NVIDIA gesendet).
    const userContent = [];
    if (image && typeof image === 'string' && image.length > 0) {
      const mime = imageMime && /^image\/[a-z]+$/i.test(imageMime) ? imageMime : 'image/jpeg';
      userContent.push({
        type: 'image_url',
        image_url: { url: `data:${mime};base64,${image}` },
      });
    }
    const manualBlock = manualLines.length > 0
      ? `\nManuell vom Nutzer eingegebene KBA-Daten (nicht als fehlend markieren, übernimm sie in hsn/tsn):\n${manualLines.join('\n')}\n`
      : '';
    userContent.push({
      type: 'text',
      text: `Fahrzeugschein wurde als Bild bereitgestellt (falls vorhanden).${manualBlock}\nTeilewunsch des Kunden: ${teilewunsch}\n\nAnalysiere den Fahrzeugschein und beantworte den Teilewunsch. Gib NUR das verlangte JSON-Objekt zurück.`,
    });

    const response = await callWithRetry(() =>
      openai.chat.completions.create({
        model: MODEL,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: userContent },
        ],
        max_tokens: 1024,
        temperature: 0.1,
      })
    );

    const raw = response?.choices?.[0]?.message?.content;
    if (!raw) {
      return res.status(502).json({
        fehler: 'Antwort konnte nicht ausgewertet werden.',
      });
    }

    // Markdown-Code-Fences entfernen, falls das Modell sie mitsendet.
    let cleaned = String(raw).replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();

    let daten;
    try {
      daten = JSON.parse(cleaned);
    } catch {
      // Fallback: erstes JSON-Objekt im Text extrahieren.
      const match = cleaned.match(/\{[\s\S]*\}/);
      if (match) {
        try {
          daten = JSON.parse(match[0]);
        } catch {
          return res.status(502).json({ fehler: 'Antwort konnte nicht ausgewertet werden.' });
        }
      } else {
        return res.status(502).json({ fehler: 'Antwort konnte nicht ausgewertet werden.' });
      }
    }

    if (!daten || typeof daten !== 'object') {
      return res.status(502).json({ fehler: 'Antwort konnte nicht ausgewertet werden.' });
    }

    // Status absichern.
    if (!ALLOWED_STATUSES.includes(daten.status)) {
      daten.status = 'klaerung_noetig';
    }

    // Array-Felder normalisieren.
    for (const feld of ARRAY_FIELDS) {
      if (Array.isArray(daten[feld])) {
        daten[feld] = daten[feld].filter((x) => String(x || '').trim().length > 0);
      } else if (typeof daten[feld] === 'string' && daten[feld].trim()) {
        daten[feld] = [daten[feld]];
      } else {
        daten[feld] = [];
      }
    }

    // String-Felder auf String sichern.
    for (const feld of STRING_FIELDS) {
      daten[feld] = daten[feld] ? String(daten[feld]) : '';
    }
    daten.fin_unsicher = Boolean(daten.fin_unsicher);

    // Manuell eingegebene KBA-Daten als bestätigt übernehmen, falls das Modell sie leer lässt.
    if (manualHsn && !daten.hsn) daten.hsn = manualHsn;
    if (manualTsn && !daten.tsn) daten.tsn = manualTsn;

    res.json(daten);
  } catch (err) {
    // Kein Stacktrace, keine Modell-URLs, niemals der API-Schlüssel.
    const status = err?.status || err?.response?.status || 0;
    const message = err && err.message ? String(err.message) : '';
    let fehler = 'NVIDIA ist gerade nicht erreichbar. Bitte später erneut versuchen.';

    if (status === 401 || status === 403) {
      fehler = 'NVIDIA-Schlüssel ungültig oder keine Berechtigung.';
    } else if (status === 402 || message.includes('credit') || message.includes('insufficient')) {
      fehler = 'NVIDIA-Kontingent aufgebraucht.';
    } else if (status === 429) {
      fehler = 'NVIDIA-Limit erreicht. Bitte später erneut versuchen.';
    } else if (status >= 500) {
      fehler = 'NVIDIA ist gerade nicht erreichbar. Bitte später erneut versuchen.';
    }

    res.status(500).json({ fehler });
  }
});

// Wiederhole 5xx-/Erreichbarkeitsfehler bis zu 2 Mal mit kurzer Pause.
async function callWithRetry(fn, retries = 2) {
  try {
    return await fn();
  } catch (err) {
    const status = err?.status || err?.response?.status || 0;
    if (status >= 500 && retries > 0) {
      await new Promise((r) => setTimeout(r, 1500));
      return callWithRetry(fn, retries - 1);
    }
    throw err;
  }
}

// Gesundheitscheck
app.get('/api/health', (req, res) => {
  res.json({ ok: true });
});

app.listen(PORT, () => {
  console.log(`GCP Teilefinder läuft unter http://localhost:${PORT}`);
});
