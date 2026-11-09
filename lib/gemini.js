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

/* ---------- Konfiguration ------------------------------------------------- */

const GEMINI_API_KEY = String(process.env.GEMINI_API_KEY || '').trim();
const GEMINI_MODEL = String(process.env.GEMINI_MODEL || 'gemini-2.5-flash').trim();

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

function geminiFehler(err) {
  const status = Number(err?.status || err?.code || 0);
  const message = String(err?.message || '');
  if (status === 401 || status === 403 || /api key|permission|unauthorized/i.test(message)) {
    return { code: 'key', fehler: 'Der Chat ist derzeit nicht verfügbar. Bitte versuche es später erneut.' };
  }
  if (status === 429 || /quota|rate limit|resource_exhausted/i.test(message)) {
    return { code: 'limit', fehler: 'Der Chat ist derzeit stark ausgelastet. Bitte versuche es in einem Moment erneut.' };
  }
  if (status >= 500 || /unavailable|overloaded|internal/i.test(message)) {
    return { code: 'nicht_erreichbar', fehler: 'Der Chat ist derzeit nicht verfügbar. Bitte versuche es später erneut.' };
  }
  return { code: 'unbekannt', fehler: 'Der Chat ist derzeit nicht verfügbar. Bitte versuche es später erneut.' };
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

  let antwort;
  try {
    antwort = await geminiClient().models.generateContent({
      model: GEMINI_MODEL,
      contents,
      config: {
        systemInstruction: systemPrompt,
        temperature: 0.2,
        maxOutputTokens: 1200,
        responseMimeType: 'application/json',
        responseSchema: ANTWORT_SCHEMA,
      },
    });
  } catch (err) {
    const info = geminiFehler(err);
    return { ok: false, ...info };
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
