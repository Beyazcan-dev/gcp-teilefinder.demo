/**
 * Gemini-Anbindung für den KI-Teileanfrage-Chat (ausschließlich serverseitig).
 *
 * - Der Schlüssel wird NUR aus process.env.GEMINI_API_KEY gelesen und verlässt
 *   den Server niemals (nicht ins Frontend, nicht in Logs, nicht in Fehlermeldungen).
 * - Die KI ist ausschließlich ein Teileanfrage-Assistent: keine Recherche, keine
 *   Preise, keine Verfügbarkeiten, keine Teilenummern, keine Passformgarantie.
 * - Die Antwort wird als strukturiertes JSON (Structured Output) erzeugt und
 *   anschließend serverseitig validiert. Fahrzeugdaten aus der KI-Antwort werden
 *   dabei durch die bestätigten Fahrzeugdaten des Kunden ersetzt.
 *
 * NVIDIA NIM, OCR, /api/analyse, /api/pruefen, /api/recherche und der
 * Katalog-Testmodus bleiben unverändert und werden hier nicht berührt.
 */

import { GoogleGenAI, Type } from '@google/genai';
import { logAuthErr } from './supabase.js';

/* ---------- Konfiguration ------------------------------------------------- */

const GEMINI_API_KEY = String(process.env.GEMINI_API_KEY || '').trim();
// Aktuell verfügbares, stabiles Text-Chat-Modell mit Structured-Output-Unterstützung.
// Hinweis: "gemini-2.5-*" wird von der API für neue Nutzer abgelehnt (404);
// "gemini-3.7/3.8-flash" sind zeitweise überlastet (503). "gemini-3.5-flash"
// ist stabil verfügbar und liefert zuverlässig strukturiertes JSON.
// Über GEMINI_MODEL überschreibbar, ohne Codeänderung.
const GEMINI_MODEL = String(process.env.GEMINI_MODEL || 'gemini-3.5-flash').trim();

// Harter Timeout für den Gemini-Aufruf (ms). Verhindert, dass der Chat bei
// hängenden oder überlasteten API-Antworten unbegrenzt wartet. Über
// GEMINI_TIMEOUT_MS überschreibbar.
const GEMINI_TIMEOUT_MS = Math.max(5000, Number(process.env.GEMINI_TIMEOUT_MS) || 60000);

// Fallback-Modelle, die nur bei transienten Fehlern (Überlastung/Rate-Limit/
// Timeout) nach dem Standardmodell versucht werden. Reihenfolge = Versuchsreihe.
// Standard bewusst auf aktuell verfügbare Modelle gesetzt (geprüft mit
// Structured Output); "gemini-3.7/3.8-flash" sind zeitweise überlastet (503).
// Über GEMINI_FALLBACK_MODELS (kommagetrennt) überschreibbar.
const MAX_FALLBACK = 3;
const GEMINI_FALLBACK_MODELS = [
  ...new Set(
    String(process.env.GEMINI_FALLBACK_MODELS || 'gemini-3.6-flash,gemini-3.5-flash-lite')
      .split(',')
      .map((m) => m.trim())
      .filter(Boolean)
  ),
]
  .filter((m) => m !== GEMINI_MODEL)
  .slice(0, MAX_FALLBACK);

// Fehlerklassen, bei denen ein anderes Modell sinnvoll ist. Nicht-modellbezogene
// Fehler (z. B. ungültige Anfrage oder Schlüsselproblem) lösen KEINEN Fallback aus.
const FALLBACK_CODES = new Set(['limit', 'nicht_erreichbar', 'netzwerk', 'modell']);

export const geminiKonfiguriert = Boolean(GEMINI_API_KEY);

let client = null;
function geminiClient() {
  if (!client) client = new GoogleGenAI({ apiKey: GEMINI_API_KEY });
  return client;
}

/* ---------- System-Prompt ------------------------------------------------- */

const SYSTEM_PROMPT = `Du bist der freundliche, präzise Teileanfrage-Assistent von GCP für Autoteile.

STRIKTE REGELN:
- Du recherchierst NICHT selbst. Du rufst keine Preise, Verfügbarkeiten, Kataloge oder externen Websites ab.
- Du erfindest KEINE Fahrzeug- oder Teileangaben und nennst KEINE Teilenummern.
- Du gibst KEINE Passformgarantie und behauptest NIEMALS, ein Teil gefunden, geprüft oder bestätigt zu haben.
- Du berücksichtigst die bereits bestätigten Fahrzeugdaten (siehe unten) und fragst diese NICHT erneut ab.
- Stelle nur Rückfragen, die für die Teileanfrage notwendig sind: Teilbereich (Kategorie), Einbauposition (vorne/hinten), Seite (links/rechts/beidseitig), Menge und wichtige Einschränkungen.
- Frage NICHT nach Informationen, die bereits vorliegen.
- Stelle pro Antwort höchstens EINE gezielte Rückfrage – kurz, verständlich, kundenfreundlich.
- Antworte auf Deutsch. Nenne keine technischen Fehlerdetails, keine API- oder Systeminformationen.
- Erstelle die strukturierte Anfrage erst, wenn die erforderlichen Informationen vorliegen.

VORGEHEN:
1. Verstehe den Teilewunsch des Kunden.
2. Fehlen Angaben oder sind sie mehrdeutig, setze status = "need_more_info" und liste in missingInfo die offenen Punkte auf; "reply" enthält genau die passende Rückfrage.
3. Bleibt der Kunde unklar oder widersprüchlich, setze status = "unclear".
4. Sobald Kategorie, Position und Seite ausreichend geklärt sind, setze status = "ready_for_review". Fasse die Anfrage in "reply" kurz zusammen und fordere den Kunden auf, die Zusammenfassung zu bestätigen. Ohne Mengenangabe darf die Menge mit 1 angenommen werden.

AUSGABEFORMAT (JSON):
- reply: deine Antwort an den Kunden (Deutsch).
- vehicle: Fahrzeugdaten, ausschließlich aus den unten stehenden bestätigten Daten übernommen. Unbekannte Felder bleiben leer.
- part: { category, position (vorne|hinten|unbekannt), side (links|rechts|beidseitig|unbekannt), quantity (Zahl), customerNote (Freitext) }.
- status: ready_for_review | need_more_info | unclear.
- missingInfo: Liste der noch fehlenden Angaben (bei need_more_info/unclear gefüllt, sonst leer).`;

/* ---------- Strukturierte Ausgabe ----------------------------------------- */

const ANTWORT_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    reply: {
      type: Type.STRING,
      description: 'Kundenfreundliche Antwort auf Deutsch (Frage oder Zusammenfassung).',
    },
    vehicle: {
      type: Type.OBJECT,
      description: 'Fahrzeugdaten ausschließlich aus den bestätigten Daten übernehmen.',
      properties: {
        fin: { type: Type.STRING },
        hsn: { type: Type.STRING },
        tsn: { type: Type.STRING },
        make: { type: Type.STRING },
        model: { type: Type.STRING },
        year: { type: Type.STRING },
      },
    },
    part: {
      type: Type.OBJECT,
      properties: {
        category: { type: Type.STRING, description: 'Teilbereich/Kategorie, z. B. Bremsanlage, Bremsbeläge.' },
        position: { type: Type.STRING, enum: ['vorne', 'hinten', 'unbekannt'] },
        side: { type: Type.STRING, enum: ['links', 'rechts', 'beidseitig', 'unbekannt'] },
        quantity: { type: Type.INTEGER, description: 'Anzahl/Menge, Standard 1.' },
        customerNote: { type: Type.STRING, description: 'Zusätzliche Anmerkungen des Kunden.' },
      },
      required: ['category', 'position', 'side', 'quantity'],
    },
    status: {
      type: Type.STRING,
      enum: ['ready_for_review', 'need_more_info', 'unclear'],
    },
    missingInfo: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
    },
  },
  required: ['reply', 'part', 'status'],
};

/* ---------- Hilfen -------------------------------------------------------- */

function text(v) {
  return (v === undefined || v === null) ? '' : String(v).trim();
}

const ERLAUBTE_POSITION = ['vorne', 'hinten', 'unbekannt'];
const ERLAUBTE_SEITE = ['links', 'rechts', 'beidseitig', 'unbekannt'];
const ERLAUBTE_STATUS = ['ready_for_review', 'need_more_info', 'unclear'];

// Bestätigte Fahrzeugdaten in die Zielstruktur bringen (Server ist autoritativ).
function fahrzeugAusBestand(fahrzeugdaten) {
  const f = fahrzeugdaten || {};
  return {
    fin: text(f.fin),
    hsn: text(f.hsn),
    tsn: text(f.tsn),
    make: text(f.make),
    model: text(f.model),
    year: text(f.year) || text(f.first_registration),
  };
}

// Gibt es genügend Fahrzeugkontext, um überhaupt eine Anfrage zu erstellen?
function fahrzeugVollstaendig(fzg) {
  if (fzg.fin) return true;
  if (fzg.make && fzg.model) return true;
  if (fzg.hsn && fzg.tsn) return true;
  return false;
}

/**
 * Validiert die rohe KI-Antwort, normalisiert die Felder und ersetzt die
 * Fahrzeugdaten durch die bestätigten Kundendaten.
 * Rückgabe: { reply, struktur, bereit, fahrzeugOk }
 */
export function validiereAntwort(roh, bestaetigteFahrzeugdaten) {
  const quelle = (roh && typeof roh === 'object') ? roh : {};
  const reply = text(quelle.reply);

  const rohPart = (quelle.part && typeof quelle.part === 'object') ? quelle.part : {};
  const category = text(rohPart.category).slice(0, 200);
  const position = ERLAUBTE_POSITION.includes(rohPart.position) ? rohPart.position : 'unbekannt';
  const side = ERLAUBTE_SEITE.includes(rohPart.side) ? rohPart.side : 'unbekannt';

  let quantity = Number(rohPart.quantity);
  if (!isFinite(quantity) || quantity < 1) quantity = 1;
  quantity = Math.min(Math.round(quantity), 99);

  const customerNote = text(rohPart.customerNote).slice(0, 1000);

  let status = ERLAUBTE_STATUS.includes(quelle.status) ? quelle.status : 'unclear';
  if (!reply) status = 'unclear';

  const missingInfo = Array.isArray(quelle.missingInfo)
    ? quelle.missingInfo.map(text).filter(Boolean).slice(0, 10)
    : [];

  const vehicle = fahrzeugAusBestand(bestaetigteFahrzeugdaten);
  const fahrzeugOk = fahrzeugVollstaendig(vehicle);

  // Ohne ausreichende Angaben keine fertige Anfrage.
  if (!category && status === 'ready_for_review') status = 'need_more_info';
  const bereit = status === 'ready_for_review' && Boolean(category) && fahrzeugOk;

  return {
    reply,
    struktur: {
      vehicle,
      part: { category, position, side, quantity, customerNote },
      status,
      missingInfo,
    },
    bereit,
    fahrzeugOk,
  };
}

/* ---------- Gemini-Aufruf ------------------------------------------------- */

/* ---------- Fehleraufbereitung (sicher, ohne Schlüssel) ------------------- */

// Entfernt den Schlüssel aus beliebigem Text, damit er niemals in Logs landet.
function ohneSchluessel(wert) {
  let s = String(wert === undefined || wert === null ? '' : wert);
  if (GEMINI_API_KEY) s = s.split(GEMINI_API_KEY).join('***');
  return s.replace(/\s+/g, ' ').trim().slice(0, 300);
}

// Aussagekräftige, aber sichere Fehlerinfos für die serverseitige Logausgabe.
// Enthält niemals den Schlüssel selbst, nur ob er vorhanden ist.
export function geminiFehlerDetail(err, modell = GEMINI_MODEL) {
  const status = Number(err?.status || err?.statusCode || 0) || 0;
  const name = String(err?.name || (err && err.constructor && err.constructor.name) || 'Error');
  return {
    status,
    name,
    message: ohneSchluessel(err?.message) || 'ohne Meldung',
    keyVorhanden: geminiKonfiguriert,
    model: modell,
  };
}

function geminiFehler(err, modell = GEMINI_MODEL) {
  const status = Number(err?.status || err?.statusCode || 0) || 0;
  const message = String(err?.message || '');
  const detail = geminiFehlerDetail(err, modell);
  const mitDetail = { detail };

  if (status === 400 || /invalid_argument|invalid argument|bad request/i.test(message)) {
    return { code: 'anfrage', ...mitDetail, fehler: 'Der Chat konnte die Anfrage nicht verarbeiten. Bitte formuliere sie erneut.' };
  }
  if (status === 401 || status === 403 || /api key|api_key|permission|unauthorized|unauthenticated/i.test(message)) {
    return { code: 'key', ...mitDetail, fehler: 'Der Chat ist derzeit nicht verfügbar. Bitte versuche es später erneut.' };
  }
  if (status === 404 || /not found|not supported|unsupported model|does not exist/i.test(message)) {
    return { code: 'modell', ...mitDetail, fehler: 'Der Chat ist derzeit nicht verfügbar. Bitte versuche es später erneut.' };
  }
  if (status === 429 || /quota|rate limit|resource_exhausted/i.test(message)) {
    return { code: 'limit', ...mitDetail, fehler: 'Der Chat ist derzeit stark ausgelastet. Bitte versuche es in einem Moment erneut.' };
  }
  if (status >= 500 || /unavailable|overloaded|internal/i.test(message)) {
    return { code: 'nicht_erreichbar', ...mitDetail, fehler: 'Der Chat ist derzeit nicht verfügbar. Bitte versuche es später erneut.' };
  }
  if (/fetch failed|network|enotfound|econn|etimedout|timeout|socket|tls/i.test(message)) {
    return { code: 'netzwerk', ...mitDetail, fehler: 'Der Chat ist derzeit nicht erreichbar. Bitte versuche es in einem Moment erneut.' };
  }
  return { code: 'unbekannt', ...mitDetail, fehler: 'Der Chat ist derzeit nicht verfügbar. Bitte versuche es später erneut.' };
}

/**
 * Ruft Gemini auf und liefert die validierte, strukturierte Teileanfrage.
 * Rückgabe:
 *   { ok: true, reply, struktur, bereit, fahrzeugOk }
 *   { ok: false, code, fehler }
 */
export async function erzeugeTeileAnalyse({ verlauf, fahrzeugdaten }) {
  if (!geminiKonfiguriert) {
    return { ok: false, code: 'nicht_konfiguriert', fehler: 'Der Chat ist derzeit nicht verfügbar. Bitte versuche es später erneut.' };
  }

  const bestaetigt = fahrzeugAusBestand(fahrzeugdaten);
  const systemPrompt =
    SYSTEM_PROMPT +
    '\n\nBESTÄTIGTE FAHRZEUGDATEN (verbindlich, nicht erneut abfragen):\n' +
    JSON.stringify(bestaetigt);

  const contents = [];
  for (const nachricht of Array.isArray(verlauf) ? verlauf : []) {
    const inhalt = text(nachricht?.content);
    if (!inhalt) continue;
    const rolle = nachricht.sender_role === 'customer' ? 'user' : 'model';
    contents.push({ role: rolle, parts: [{ text: inhalt }] });
  }
  if (contents.length === 0) {
    return { ok: false, code: 'leer', fehler: 'Es liegt keine Nachricht zum Verarbeiten vor.' };
  }

  // Standardmodell zuerst; bei transienten Fehlern (Überlastung/Rate-Limit/
  // Timeout) wird nacheinander auf die Fallback-Modelle ausgewichen. Die
  // Schleife ist durch die begrenzte Liste (MAX_FALLBACK) hart begrenzt –
  // keine Endlosschleife, keine unnötigen Aufrufe.
  const modelle = [GEMINI_MODEL, ...GEMINI_FALLBACK_MODELS];
  // Gesamtbudget für die komplette Versuchsreihe: alle Versuche zusammen enden
  // spätestens nach GEMINI_TIMEOUT_MS. So entsteht weder eine Endlosschleife
  // noch eine unnötig lange Wartezeit.
  const deadline = Date.now() + GEMINI_TIMEOUT_MS;
  let antwort = null;
  let letzterFehler = null;

  for (let i = 0; i < modelle.length; i += 1) {
    const modell = modelle[i];
    const verbleibend = deadline - Date.now();
    if (verbleibend <= 1000) break;
    const start = Date.now();
    try {
      antwort = await geminiClient().models.generateContent({
        model: modell,
        contents,
        config: {
          systemInstruction: systemPrompt,
          temperature: 0.2,
          maxOutputTokens: 1200,
          responseMimeType: 'application/json',
          responseSchema: ANTWORT_SCHEMA,
          httpOptions: { timeout: verbleibend },
        },
      });
      if (i > 0) {
        logAuthErr('gemini', `Fallback erfolgreich | von=${GEMINI_MODEL} auf=${modell} status=200 dauer=${Date.now() - start}ms`);
      }
      break;
    } catch (err) {
      const info = geminiFehler(err, modell);
      letzterFehler = info;
      const dauer = Date.now() - start;
      const naechstes = modelle[i + 1];
      if (!naechstes || !FALLBACK_CODES.has(info.code) || deadline - Date.now() <= 1000) break;
      logAuthErr(
        'gemini',
        `Fallback | von=${modell} auf=${naechstes} status=${info.detail?.status || 'n/a'} dauer=${dauer}ms`
      );
    }
  }

  if (!antwort) {
    if (letzterFehler && FALLBACK_CODES.has(letzterFehler.code)) {
      // Alle Modelle überlastet/nicht erreichbar: kundenfreundliche Meldung.
      return {
        ok: false,
        code: 'ausgelastet',
        detail: letzterFehler.detail,
        fehler: 'Der KI-Chat ist derzeit stark ausgelastet. Bitte versuche es in wenigen Minuten erneut.',
      };
    }
    return { ok: false, ...(letzterFehler || { code: 'unbekannt', fehler: 'Der Chat ist derzeit nicht verfügbar. Bitte versuche es später erneut.' }) };
  }

  const rohtext = text(typeof antwort?.text === 'function' ? antwort.text() : antwort?.text);
  if (!rohtext) {
    return { ok: false, code: 'leer', fehler: 'Der Chat konnte keine Antwort erzeugen. Bitte versuche es erneut.' };
  }

  let geparst;
  try {
    geparst = JSON.parse(rohtext);
  } catch {
    return { ok: false, code: 'ungueltig', fehler: 'Die Antwort konnte nicht verarbeitet werden. Bitte formuliere deine Anfrage erneut.' };
  }

  const validiert = validiereAntwort(geparst, bestaetigt);
  return { ok: true, ...validiert };
}

export const GEMINI_MODELL = GEMINI_MODEL;
