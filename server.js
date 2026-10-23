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

/* ============================================================
   Konfiguration (ausschließlich serverseitig)
   ============================================================ */

const PORT = process.env.PORT || 3000;
const NVIDIA_BASE_URL = process.env.NVIDIA_BASE_URL || 'https://integrate.api.nvidia.com/v1';

// Modellrollen – über Umgebungsvariablen konfigurierbar.
// OCR/Extraktion, Teilewunsch-Prüfung, Rechercheplanung, Bilstein-Auswertung, Abschlussprüfung.
const MODELLE = {
  ocr: process.env.NVIDIA_MODEL_OCR || 'nvidia/nemotron-3.5-super-vl-120b-a12b',
  pruefung: process.env.NVIDIA_MODEL_VALIDATE || 'meta/muse-glimmer-30b',
  planung: process.env.NVIDIA_MODEL_PLAN || 'meta/muse-glimmer-30b',
  bilstein: process.env.NVIDIA_MODEL_BILSTEIN || 'meta/muse-glimmer-30b',
  pruefer: process.env.NVIDIA_MODEL_CHECK || 'meta/muse-glimmer-30b',
};

const SUCHANBIETER = (process.env.SEARCH_PROVIDER || 'duckduckgo').toLowerCase();
const BILSTEIN_AKTIV = process.env.BILSTEIN_ENABLED !== 'false';

// Laufzeit- und Mengenlimits (Millisekunden bzw. Anzahl).
// Startwerte sind konfigurierbar. Die verfügbaren NVIDIA-Reasoning-Modelle
// antworten real in etwa 25-50 s, daher sind die Vorgaben entsprechend gesetzt.
const LIMITS = {
  ocrMs: Number(process.env.LIMIT_OCR_MS) || 300000,
  pruefungMs: Number(process.env.LIMIT_PRUEFUNG_MS) || 60000,
  recherchePfadMs: Number(process.env.LIMIT_RECHERCHE_PFAD_MS) || 120000,
  abschlussMs: Number(process.env.LIMIT_ABSCHLUSS_MS) || 90000,
  gesamtMs: Number(process.env.LIMIT_GESAMT_MS) || 150000,
  maxSuchanfragenProPfad: 3,
  maxProduktseitenProPfad: 5,
  maxKonfliktRecherchen: 1,
  maxKonfliktSuchanfragen: 2,
  maxKlareungsrunden: 3,
};

const openai = new OpenAI({
  apiKey: process.env.NVIDIA_API_KEY,
  baseURL: NVIDIA_BASE_URL,
  // SDK-eigene Wiederholungen abschalten: Wiederholungen werden ausschließlich
  // in modellAufruf() gesteuert (genau eine eigene Wiederholung). Sonst würden
  // SDK-Retries (Standard 2) und die eigene Wiederholung mehrfach greifen.
  maxRetries: 0,
});

/* ============================================================
   Basis-Hilfsfunktionen
   ============================================================ */

let vorgangsZaehler = 0;
function neueVorgangsId() {
  vorgangsZaehler += 1;
  return `v${Date.now().toString(36)}-${vorgangsZaehler}`;
}

/* ============================================================
   Diagnose-Logging (Zeitstempel + Vorgangs-ID)
   Es werden ausschließlich technische Metadaten protokolliert –
   niemals API-Schlüssel, FINs, Bilder oder vollständige Eingabetexte.
   ============================================================ */

function logZeile(ebene, vorgangsId, meldung) {
  const zeile = `[${new Date().toISOString()}]${vorgangsId ? `[${vorgangsId}]` : ''} ${meldung}`;
  if (ebene === 'error') console.error(zeile);
  else console.log(zeile);
}

function logInfo(vorgangsId, meldung) {
  logZeile('info', vorgangsId, meldung);
}

function logErr(vorgangsId, meldung) {
  logZeile('error', vorgangsId, meldung);
}

// Erzeugt einen Abbruch-Signal, das bei Zeitüberschreitung oder externem Abbruch auslöst.
function mitZeitlimit(signal, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(new Error('timeout')), ms);
  const onAbort = () => ctrl.abort(new Error('abgebrochen'));
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: ctrl.signal,
    fertig: () => {
      clearTimeout(t);
      if (signal) signal.removeEventListener('abort', onAbort);
    },
  };
}

// Kürzt und bereinigt Fehlermeldungen für das Log (keine Schlüssel/Tokens/Bilder).
function kuerzeMeldung(text, max = 300) {
  let s = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  s = s.replace(/nvapi-[A-Za-z0-9._-]+/gi, 'nvapi-***').replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer ***');
  if (s.length > max) s = s.slice(0, max) + '…';
  return s;
}

// Technische Fehlerdetails eines Modellaufrufs (ohne sensible Daten).
function modellFehlerDetails(err) {
  const status = err?.status ?? err?.response?.status ?? 'n/a';
  const typ = err?.name || err?.constructor?.name || 'Unbekannt';
  const code = err?.code ?? err?.error?.code ?? 'n/a';
  const requestId =
    err?.request_id ||
    err?.error?.request_id ||
    err?.headers?.['x-request-id'] ||
    err?.headers?.['nvcf-reqid'] ||
    err?.response?.headers?.['x-request-id'] ||
    err?.response?.headers?.['nvcf-reqid'] ||
    'n/a';
  const meldung = kuerzeMeldung(err?.message);
  const ursache = kuerzeMeldung(err?.cause?.message || err?.cause?.code || '');
  return { status, typ, code, requestId, meldung, ursache };
}

// Modellaufruf mit Zeitlimit und maximal einem eigenen Wiederholungsversuch bei 429/5xx.
// Die SDK-eigenen Retries sind deaktiviert (maxRetries: 0) – Wiederholungen werden
// ausschließlich hier gesteuert.
async function modellAufruf({ modell, system, inhalt, maxTokens = 1200, signal, ms = 30000, json = true, rolle = 'modell', vorgangsId = '' }) {
  const aufruf = async (versuch) => {
    const start = Date.now();
    const limit = mitZeitlimit(signal, ms);
    try {
      const messages = [];
      if (system) messages.push({ role: 'system', content: system });
      messages.push({ role: 'user', content: inhalt });
      const res = await openai.chat.completions.create(
        {
          model: modell,
          messages,
          max_tokens: maxTokens,
          temperature: 0.1,
        },
        { signal: limit.signal }
      );
      const dauer = Date.now() - start;
      const wahl = (res && res.choices && res.choices[0]) || {};
      const nachricht = wahl.message || {};
      const content = typeof nachricht.content === 'string' ? nachricht.content : '';
      const reasoning = typeof nachricht.reasoning_content === 'string' ? nachricht.reasoning_content : '';
      const usage = (res && res.usage) || {};
      // Nur Metadaten protokollieren – niemals Antworttexte, Bilder oder FINs.
      logInfo(
        vorgangsId,
        `Modellaufruf ok | rolle=${rolle} modell=${modell} versuch=${versuch} status=200 dauer=${dauer}ms` +
          ` finish_reason=${wahl.finish_reason || 'n/a'} content_laenge=${content.length} reasoning_laenge=${reasoning.length}` +
          ` tokens_ein=${usage.prompt_tokens ?? 'n/a'} tokens_aus=${usage.completion_tokens ?? 'n/a'} tokens_gesamt=${usage.total_tokens ?? 'n/a'}` +
          ` request_id=${(res && res._request_id) || 'n/a'}`
      );
      // reasoning_content wird bewusst NICHT als Ersatz für das JSON-Ergebnis verwendet.
      return content;
    } catch (err) {
      const dauer = Date.now() - start;
      const det = modellFehlerDetails(err);
      logErr(
        vorgangsId,
        `Modellaufruf fehlgeschlagen | rolle=${rolle} modell=${modell} versuch=${versuch} dauer=${dauer}ms` +
          ` status=${det.status} typ=${det.typ} code=${det.code} request_id=${det.requestId}` +
          ` meldung="${det.meldung}"${det.ursache ? ` ursache="${det.ursache}"` : ''}`
      );
      throw err;
    } finally {
      limit.fertig();
    }
  };

  try {
    return await aufruf(1);
  } catch (err) {
    const status = err?.status || err?.response?.status || 0;
    const message = String(err?.message || '');
    const header = err?.headers?.['retry-after'] || err?.response?.headers?.['retry-after'];
    const istTimeoutOderAbbruch = /aborted|timeout/i.test(message);
    // Genau ein Wiederholungsversuch bei Rate-Limit, Serverfehler oder Zeitüberschreitung.
    const wiederholbar = status === 429 || status >= 500 || istTimeoutOderAbbruch;
    // Läuft der Gesamtvorgang bereits ab, nicht erneut versuchen (Gesamtlimit einhalten).
    if (wiederholbar && !signal?.aborted) {
      const wartezeit = header ? Math.min(Number(header) * 1000 || 1000, 5000) : 1200;
      logErr(vorgangsId, `Modellaufruf Wiederholung | rolle=${rolle} modell=${modell} versuch=2/2 in=${wartezeit}ms (eigene Wiederholung, SDK-Retries aus)`);
      await new Promise((r) => setTimeout(r, wartezeit));
      return aufruf(2);
    }
    logErr(vorgangsId, `Modellaufruf endgültig fehlgeschlagen | rolle=${rolle} modell=${modell} status=${status || 'n/a'}${signal?.aborted ? ' (Gesamtvorgang abgebrochen)' : ''}`);
    throw err;
  }
}

// OCR-Aufruf mit aktivem Reasoning und gestreamter NVIDIA-Antwort.
// Es wird ausschließlich delta.content zum fertigen Antworttext zusammengesetzt –
// Reasoning (delta.reasoning_content) wird NICHT als Ergebnis verwendet.
// Kein automatischer Wiederholungsversuch; festes Zeitlimit für den gesamten
// Vorgang (inkl. Stream-Lesen). Kein temperature-Parameter (wie im lokalen Test).
async function ocrAufrufStreaming({ modell, system, inhalt, maxTokens = 16384, signal, ms = 300000, vorgangsId = '' }) {
  const start = Date.now();
  const limit = mitZeitlimit(signal, ms);
  let text = '';
  let reasoningLaenge = 0;
  let stuecke = 0;
  let finishReason = '';
  let usage = null;

  try {
    const messages = [];
    if (system) messages.push({ role: 'system', content: system });
    messages.push({ role: 'user', content: inhalt });

    const stream = await openai.chat.completions.create(
      {
        model: modell,
        messages,
        max_tokens: maxTokens,
        stream: true,
        stream_options: { include_usage: true },
        chat_template_kwargs: { enable_thinking: true },
      },
      { signal: limit.signal }
    );

    for await (const chunk of stream) {
      if (chunk && chunk.usage) usage = chunk.usage;
      const wahl = (chunk && chunk.choices && chunk.choices[0]) || null;
      if (!wahl) continue;
      stuecke += 1;
      if (wahl.finish_reason) finishReason = wahl.finish_reason;
      const delta = wahl.delta || {};
      // Nur delta.content zählt; Reasoning wird verworfen.
      if (typeof delta.content === 'string') text += delta.content;
      if (typeof delta.reasoning_content === 'string') reasoningLaenge += delta.reasoning_content.length;
    }
  } catch (err) {
    const det = modellFehlerDetails(err);
    logErr(
      vorgangsId,
      `OCR-Stream fehlgeschlagen | rolle=ocr modell=${modell} dauer=${Date.now() - start}ms` +
        ` status=${det.status} typ=${det.typ} code=${det.code} request_id=${det.requestId}` +
        ` meldung="${det.meldung}"${det.ursache ? ` ursache="${det.ursache}"` : ''}`
    );
    throw err;
  } finally {
    limit.fertig();
  }

  // Nach dem Stream-Lesen: ausgeschöpftes Ausgabebudget hat Vorrang vor Teiltext.
  if (finishReason === 'length') {
    logErr(vorgangsId, `OCR-Tokenlimit erreicht | finish_reason=length content_laenge=${text.length} reasoning_laenge=${reasoningLaenge}`);
    const fehler = new Error('OCR-Tokenlimit erreicht');
    fehler.code = 'ocr_tokenlimit';
    throw fehler;
  }

  logInfo(
    vorgangsId,
    `OCR-Stream ok | rolle=ocr modell=${modell} status=200 dauer=${Date.now() - start}ms stuecke=${stuecke}` +
      ` finish_reason=${finishReason || 'n/a'} content_laenge=${text.length} reasoning_laenge=${reasoningLaenge}` +
      ` tokens_ein=${usage?.prompt_tokens ?? 'n/a'} tokens_aus=${usage?.completion_tokens ?? 'n/a'} tokens_gesamt=${usage?.total_tokens ?? 'n/a'}`
  );
  return text;
}

// Robuste JSON-Extraktion aus Modellantworten.
function jsonAusText(text) {
  if (!text) return null;
  let s = String(text).trim();
  s = s.replace(/```(?:json)?/gi, '').trim();
  const start = s.indexOf('{');
  const ende = s.lastIndexOf('}');
  if (start === -1 || ende === -1 || ende <= start) return null;
  const kandidat = s.slice(start, ende + 1);
  try {
    return JSON.parse(kandidat);
  } catch {
    return null;
  }
}

function sicherString(v) {
  return v == null ? '' : String(v);
}

function sicherArray(v) {
  if (Array.isArray(v)) return v.map(sicherString).filter((x) => x.trim().length > 0);
  if (typeof v === 'string' && v.trim()) return [v.trim()];
  return [];
}

function sicherBool(v) {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') return /^(true|ja|wahr|1)$/i.test(v.trim());
  return false;
}

/* ============================================================
   SSRF-Schutz und Seitenabruf
   ============================================================ */

function istErlaubteUrl(urlStr) {
  let u;
  try {
    u = new URL(urlStr);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) return false;
  if (host === 'metadata.google.internal') return false;
  // Private und reservierte IPv4-Bereiche blockieren.
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 127 || a === 10 || a === 0) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
  }
  if (host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')) return false;
  return true;
}

async function holeSeite(url, signal, ms = 15000) {
  if (!istErlaubteUrl(url)) {
    return { ok: false, grund: 'nicht_erlaubt' };
  }
  const limit = mitZeitlimit(signal, ms);
  try {
    const res = await fetch(url, {
      signal: limit.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml',
        'Accept-Language': 'de-DE,de;q=0.9',
      },
    });
    if (!res.ok) return { ok: false, grund: `http_${res.status}` };
    const typ = res.headers.get('content-type') || '';
    if (!typ.includes('html') && !typ.includes('text')) return { ok: false, grund: 'kein_html' };
    const rohtext = await res.text();
    return { ok: true, html: rohtext.slice(0, 400000) };
  } catch (err) {
    const abgebrochen = err?.message === 'abgebrochen' || limit.signal.aborted;
    return { ok: false, grund: abgebrochen ? 'abgebrochen' : 'netzwerkfehler' };
  } finally {
    limit.fertig();
  }
}

function htmlZuText(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

/* ============================================================
   Suchadapter (echte Websuche – keine Simulation)
   ============================================================ */

function dekodiereDuckUrl(href) {
  if (!href) return '';
  try {
    let h = href;
    if (h.startsWith('//')) h = 'https:' + h;
    const u = new URL(h);
    const ziel = u.searchParams.get('uddg');
    if (ziel) return decodeURIComponent(ziel);
    return h;
  } catch {
    return '';
  }
}

async function sucheDuckDuckGo(query, signal) {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const seite = await holeSeite(url, signal, 15000);
  if (!seite.ok) return { ok: false, grund: seite.grund, treffer: [] };
  const html = seite.html;
  const treffer = [];
  const re = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html)) && treffer.length < 8) {
    const ziel = dekodiereDuckUrl(m[1]);
    const titel = htmlZuText(m[2]);
    if (ziel && titel) treffer.push({ titel, url: ziel, snippet: '' });
  }
  // Snippets ergänzen.
  const sre = /<a[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>/gi;
  let si = 0;
  let sm;
  while ((sm = sre.exec(html)) && si < treffer.length) {
    treffer[si].snippet = htmlZuText(sm[1]);
    si += 1;
  }
  return { ok: true, treffer };
}

async function sucheBrave(query, signal) {
  const key = process.env.BRAVE_API_KEY;
  if (!key) return { ok: false, grund: 'nicht_konfiguriert', treffer: [] };
  const limit = mitZeitlimit(signal, 15000);
  try {
    const res = await fetch(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=8`, {
      signal: limit.signal,
      headers: { Accept: 'application/json', 'X-Subscription-Token': key },
    });
    if (!res.ok) return { ok: false, grund: `http_${res.status}`, treffer: [] };
    const data = await res.json();
    const treffer = (data?.web?.results || []).map((r) => ({
      titel: sicherString(r.title),
      url: sicherString(r.url),
      snippet: htmlZuText(sicherString(r.description)),
    }));
    return { ok: true, treffer };
  } catch {
    return { ok: false, grund: 'netzwerkfehler', treffer: [] };
  } finally {
    limit.fertig();
  }
}

async function sucheTavily(query, signal) {
  const key = process.env.TAVILY_API_KEY;
  if (!key) return { ok: false, grund: 'nicht_konfiguriert', treffer: [] };
  const limit = mitZeitlimit(signal, 15000);
  try {
    const res = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      signal: limit.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: key, query, max_results: 8, search_depth: 'basic' }),
    });
    if (!res.ok) return { ok: false, grund: `http_${res.status}`, treffer: [] };
    const data = await res.json();
    const treffer = (data?.results || []).map((r) => ({
      titel: sicherString(r.title),
      url: sicherString(r.url),
      snippet: htmlZuText(sicherString(r.content)).slice(0, 400),
    }));
    return { ok: true, treffer };
  } catch {
    return { ok: false, grund: 'netzwerkfehler', treffer: [] };
  } finally {
    limit.fertig();
  }
}

async function websuche(query, signal) {
  if (SUCHANBIETER === 'brave') return { anbieter: 'brave', ...(await sucheBrave(query, signal)) };
  if (SUCHANBIETER === 'tavily') return { anbieter: 'tavily', ...(await sucheTavily(query, signal)) };
  return { anbieter: 'duckduckgo', ...(await sucheDuckDuckGo(query, signal)) };
}

/* ============================================================
   Modellrollen
   ============================================================ */

const SYSTEM_GCP = `Du bist der interne Teileassistent von GCP.
Übersetze Kundensprache in Fachbegriffe und nenne den nächsten Katalogschritt.
Unterscheide: Kunde meint, Katalog zeigt, zum Bestellen verwenden.
HSN ohne TSN, Modellname ohne Motorcode und FIN ohne Bauteilprüfung reichen nicht.
Links/rechts, innen/außen und vorne/hinten nur abfragen, wenn sie die Teilenummer ändern können.
Bei mehreren Varianten keine stillschweigende Auswahl treffen.
Keine OEM-Nummer erfinden.
Keine Passformzusage ohne Katalogbeleg.
Wenn der Nutzer nur fragt, „wo klicke ich?", antworte mit dem nächsten Katalogschritt.
NML bedeutet: alte Nummer merken, aktuelle Nachfolgenummer zum Suchen verwenden.
„Siehe Bildtafel" ist ein Verweis, kein fehlendes Teil.
Mehrere Nummern können Alternativen statt benötigter Menge sein.
Importfahrzeuge können im Katalog fehlen. Dann nicht raten.

Gib ausschließlich das verlangte JSON-Objekt zurück. Kein Markdown, kein Text davor oder danach.`;

// Rolle 1: OCR / Fahrzeugdatenextraktion
async function rolleFahrzeugdaten({ image, imageMime, hsn, tsn }, signal, vorgangsId = '') {
  // OCR läuft bewusst ohne allgemeinen SYSTEM_GCP-Prompt und ohne eigenen System-Prompt.
  const hinweis = `Lies ausschließlich die Fahrzeugdaten aus dem Fahrzeugschein ab.
Nicht recherchieren, nicht ergänzen, keine Zeichen erraten.
Unlesbare Werte bleiben leer. Erstzulassung ist kein Produktionsdatum.
Gib ausschließlich dieses JSON mit diesen Schlüsseln zurück:
{
  "fin": "",
  "fin_lesbar": false,
  "fin_unsicher": false,
  "hsn": "",
  "tsn": "",
  "hersteller": "",
  "fahrzeugtyp": "",
  "erstzulassung": "",
  "kraftstoff": "",
  "leistung": "",
  "hubraum": "",
  "unsichere_werte": []
}
fin_lesbar ist true, wenn eine FIN ausgelesen wurde.
Bei unsicheren FIN-Zeichen fin_unsicher=true setzen und nicht raten.
Unsichere Felder in unsichere_werte aufführen.`;

  // User-Nachricht: zuerst der kurze Text, danach das Bild als image_url.
  const inhalt = [{ type: 'text', text: hinweis }];
  if (image) {
    const mime = imageMime && /^image\/[a-z0-9.+-]+$/i.test(imageMime) ? imageMime : 'image/jpeg';
    inhalt.push({ type: 'image_url', image_url: { url: `data:${mime};base64,${image}` } });
  }

  const antwort = await ocrAufrufStreaming({
    modell: MODELLE.ocr,
    inhalt,
    maxTokens: 16384,
    signal,
    ms: LIMITS.ocrMs,
    vorgangsId,
  });

  // Leere Modellantwort ist ein eigener Fehlerfall und wird nicht zu {} verschluckt.
  if (!String(antwort || '').trim()) {
    logErr(vorgangsId, 'OCR-Antwort leer | content_laenge=0');
    const fehler = new Error('Leere OCR-Antwort');
    fehler.code = 'ocr_leer';
    throw fehler;
  }

  // Ungültiges JSON erzeugt einen eindeutigen internen Fehlercode statt stiller {} .
  const d = jsonAusText(antwort);
  if (!d) {
    logErr(vorgangsId, `OCR-Antwort ungültiges JSON | content_laenge=${String(antwort).length}`);
    const fehler = new Error('OCR-Antwort ist kein gültiges JSON');
    fehler.code = 'ocr_json_ungueltig';
    throw fehler;
  }
  const fin = sicherString(d.fin).trim();
  const finLesbar = sicherBool(d.fin_lesbar) && fin.length > 0;
  return {
    fin: finLesbar ? fin : '',
    fin_unsicher: finLesbar ? sicherBool(d.fin_unsicher) : false,
    fin_lesbar: finLesbar,
    // Manuell eingegebene HSN/TSN haben Vorrang, sofern nicht leer.
    hsn: (hsn || '').trim() || sicherString(d.hsn).trim(),
    tsn: (tsn || '').trim() || sicherString(d.tsn).trim(),
    hersteller: sicherString(d.hersteller).trim(),
    fahrzeugtyp: sicherString(d.fahrzeugtyp).trim(),
    erstzulassung: sicherString(d.erstzulassung).trim(),
    kraftstoff: sicherString(d.kraftstoff).trim(),
    leistung: sicherString(d.leistung).trim(),
    hubraum: sicherString(d.hubraum).trim(),
    unsichere_werte: sicherArray(d.unsichere_werte),
  };
}

// Rolle 2: Prüfung des Teilewunsches
async function rolleTeilewunsch(teilewunsch, fahrzeugdaten, signal, vorgangsId = '') {
  const text = `Prüfe den folgenden Teilewunsch eines Kunden. Du recherchierst NICHT selbst.

Teilewunsch: "${teilewunsch}"
Bekannte Fahrzeugdaten: ${JSON.stringify({
    hsn: fahrzeugdaten?.hsn || '',
    tsn: fahrzeugdaten?.tsn || '',
    hersteller: fahrzeugdaten?.hersteller || '',
    fahrzeugtyp: fahrzeugdaten?.fahrzeugtyp || '',
  })}

Akzeptiere übliche Schreibfehler und umgangssprachliche Begriffe, wenn die Bedeutung eindeutig ist.
Frage keine Angaben ab, die für das konkrete Teil nicht erforderlich sind oder aus den bekannten Daten hervorgehen.

Beispiele:
- "Bremse vorn" -> clarification_required, Frage: "Benötigen Sie Bremsbeläge, Bremsscheiben oder ein anderes Bremsteil?"
- "Koppelstange" -> falls Achse nötig: "Benötigen Sie die Koppelstange für vorne oder hinten?"
- "Achsmanschette vorne" -> falls nötig: "Benötigen Sie die Manschette radseitig oder getriebeseitig?"

Antworte NUR mit JSON:
{
  "status": "valid" | "clarification_required" | "invalid",
  "normalized_part": "",
  "position": "",
  "missing_fields": [],
  "question": ""
}`;

  const antwort = await modellAufruf({
    modell: MODELLE.pruefung,
    system: SYSTEM_GCP,
    inhalt: text,
    maxTokens: 1500,
    signal,
    ms: LIMITS.pruefungMs,
    rolle: 'pruefung',
    vorgangsId,
  });

  const d = jsonAusText(antwort);
  if (!d) {
    return {
      status: 'invalid',
      normalized_part: '',
      position: '',
      missing_fields: [],
      question: '',
      fehler: 'Ungenaue Eingabe. Bitte beschreiben Sie das benötigte Teil genauer.',
    };
  }
  const status = ['valid', 'clarification_required', 'invalid'].includes(d.status) ? d.status : 'clarification_required';
  return {
    status,
    normalized_part: sicherString(d.normalized_part).trim(),
    position: sicherString(d.position).trim(),
    missing_fields: sicherArray(d.missing_fields),
    question: sicherString(d.question).trim(),
  };
}

// Rolle 3: Planung der allgemeinen Webrecherche
async function rolleRechercheplan(fahrzeugdaten, teilewunsch, signal, vorgangsId = '') {
  const text = `Erstelle Suchbegriffe für eine allgemeine Web-Recherche nach einem Ersatzteil.

Fahrzeugdaten: ${JSON.stringify({
    fin: fahrzeugdaten?.fin || '',
    hsn: fahrzeugdaten?.hsn || '',
    tsn: fahrzeugdaten?.tsn || '',
    hersteller: fahrzeugdaten?.hersteller || '',
    fahrzeugtyp: fahrzeugdaten?.fahrzeugtyp || '',
    erstzulassung: fahrzeugdaten?.erstzulassung || '',
  })}
Teilewunsch: "${teilewunsch}"

Bevorzuge offizielle Herstellerkataloge und nachvollziehbare Produktquellen.
Erfinde keine Nummern.

Antworte NUR mit JSON:
{
  "suchbegriffe": ["...", "..."],
  "teilart": "",
  "position": ""
}
Maximal 3 Suchbegriffe.`;

  const antwort = await modellAufruf({
    modell: MODELLE.planung,
    system: SYSTEM_GCP,
    inhalt: text,
    maxTokens: 1500,
    signal,
    ms: LIMITS.pruefungMs,
    rolle: 'planung',
    vorgangsId,
  });
  const d = jsonAusText(antwort) || {};
  return {
    suchbegriffe: sicherArray(d.suchbegriffe).slice(0, LIMITS.maxSuchanfragenProPfad),
    teilart: sicherString(d.teilart).trim(),
    position: sicherString(d.position).trim(),
  };
}

// Rolle 3b: Extraktion aus tatsächlich abgerufenen Seiteninhalten
async function rolleFundstellenExtrahieren(seiten, fahrzeugdaten, teilewunsch, signal, vorgangsId = '') {
  if (!seiten.length) return [];
  const kompakt = seiten.map((s, i) => ({
    nr: i + 1,
    url: s.url,
    abgerufen: s.abgerufen,
    text: s.text.slice(0, 6000),
  }));

  const text = `Extrahiere aus den folgenden tatsächlich abgerufenen Webseiten-Texten Angaben zu einem Ersatzteil.

Fahrzeugdaten: ${JSON.stringify({ hsn: fahrzeugdaten?.hsn || '', tsn: fahrzeugdaten?.tsn || '', hersteller: fahrzeugdaten?.hersteller || '', fahrzeugtyp: fahrzeugdaten?.fahrzeugtyp || '' })}
Teilewunsch: "${teilewunsch}"

Seiten:
${JSON.stringify(kompakt)}

Wichtig:
- Verwende ausschließlich Angaben, die im Text tatsächlich vorkommen.
- Erfinde keine Nummern. Wenn nichts belegt ist, gib leere Arrays zurück.
- Eine reine Nennung im Seitentext beweist keine Fahrzeugzuordnung; markiere das über "einschraenkungen".

Antworte NUR mit JSON:
{
  "fundstellen": [
    {
      "quelle_url": "",
      "marke": "",
      "artikelnummer": "",
      "oe_referenzen": [],
      "fahrzeugzuordnung": "",
      "position": "",
      "einschraenkungen": []
    }
  ]
}`;

  const antwort = await modellAufruf({
    modell: MODELLE.planung,
    system: SYSTEM_GCP,
    inhalt: text,
    maxTokens: 3000,
    signal,
    ms: LIMITS.recherchePfadMs,
    rolle: 'extraktion',
    vorgangsId,
  });
  const d = jsonAusText(antwort) || {};
  const roh = Array.isArray(d.fundstellen) ? d.fundstellen : [];
  return roh.slice(0, 20).map((f) => ({
    quelle_url: sicherString(f.quelle_url),
    marke: sicherString(f.marke),
    artikelnummer: sicherString(f.artikelnummer),
    oe_referenzen: sicherArray(f.oe_referenzen),
    fahrzeugzuordnung: sicherString(f.fahrzeugzuordnung),
    position: sicherString(f.position),
    einschraenkungen: sicherArray(f.einschraenkungen),
  }));
}

// Rolle 4: Auswertung der Bilstein-Recherche
async function rolleBilsteinAuswertung(rohtext, url, fahrzeugdaten, teilewunsch, signal, vorgangsId = '') {
  const text = `Werte die folgende tatsächlich abgerufene Bilstein-/febi-PartsFinder-Seite aus.

Quelle: ${url}
Auszug: ${rohtext.slice(0, 8000)}

Fahrzeugdaten: ${JSON.stringify({ hsn: fahrzeugdaten?.hsn || '', tsn: fahrzeugdaten?.tsn || '', hersteller: fahrzeugdaten?.hersteller || '' })}
Teilewunsch: "${teilewunsch}"

Verwende nur tatsächlich vorhandene Angaben. Erfinde keine Nummern.

Antworte NUR mit JSON:
{
  "fundstellen": [
    { "quelle_url": "", "marke": "", "artikelnummer": "", "oe_referenzen": [], "fahrzeugzuordnung": "", "position": "", "einschraenkungen": [] }
  ]
}`;

  const antwort = await modellAufruf({
    modell: MODELLE.bilstein,
    system: SYSTEM_GCP,
    inhalt: text,
    maxTokens: 2500,
    signal,
    ms: LIMITS.recherchePfadMs,
    rolle: 'bilstein',
    vorgangsId,
  });
  const d = jsonAusText(antwort) || {};
  const roh = Array.isArray(d.fundstellen) ? d.fundstellen : [];
  return roh.map((f) => ({
    quelle_url: sicherString(f.quelle_url) || url,
    marke: sicherString(f.marke),
    artikelnummer: sicherString(f.artikelnummer),
    oe_referenzen: sicherArray(f.oe_referenzen),
    fahrzeugzuordnung: sicherString(f.fahrzeugzuordnung),
    position: sicherString(f.position),
    einschraenkungen: sicherArray(f.einschraenkungen),
  }));
}

// Rolle 5: Abschließende Belegprüfung
async function rolleBelegpruefung(eingabe, signal, vorgangsId = '') {
  const text = `Führe die abschließende Belegprüfung durch. Du ergänzt KEINE Nummern aus Modellwissen.

${JSON.stringify(eingabe, null, 0).slice(0, 24000)}

Prüfkriterien:
- Ist jede ausgegebene Nummer belegt?
- Wurden OE-Nummern und Zubehörartikelnummern getrennt?
- Passen Teileart und Einbauposition?
- Gibt es ungeklärte Einschränkungen?
- Beruhen vermeintlich unabhängige Treffer auf derselben Quelle?

Keine erfundenen prozentualen Sicherheitswerte. Keine Kennzeichnung "garantiert passend".

Mögliche Ergebnisstatus:
- "belegter_recherchekandidat"
- "mehrere_varianten"
- "widerspruechliche_ergebnisse"
- "kein_belegter_treffer"
- "recherche_teilweise_nicht_verfuegbar"
- "recherche_technisch_fehlgeschlagen"

Antworte NUR mit JSON:
{
  "ergebnisstatus": "",
  "ergebnisstatus_text": "",
  "oe_kandidaten": [ { "nummer": "", "bezeichnung": "", "position": "", "belegt": false, "quellen": [] } ],
  "zubehoerartikel": [ { "marke": "", "artikelnummer": "", "oe_referenzen": [], "position": "", "quellen": [] } ],
  "quellen": [],
  "offene_einschraenkungen": [],
  "kundenantwort": "",
  "naechster_schritt": ""
}`;

  const antwort = await modellAufruf({
    modell: MODELLE.pruefer,
    system: SYSTEM_GCP,
    inhalt: text,
    maxTokens: 3500,
    signal,
    ms: LIMITS.abschlussMs,
    rolle: 'pruefer',
    vorgangsId,
  });
  const d = jsonAusText(antwort) || {};
  const erlaubte = [
    'belegter_recherchekandidat',
    'mehrere_varianten',
    'widerspruechliche_ergebnisse',
    'kein_belegter_treffer',
    'recherche_teilweise_nicht_verfuegbar',
    'recherche_technisch_fehlgeschlagen',
  ];
  const status = erlaubte.includes(d.ergebnisstatus) ? d.ergebnisstatus : 'kein_belegter_treffer';
  return {
    ergebnisstatus: status,
    ergebnisstatus_text: sicherString(d.ergebnisstatus_text),
    oe_kandidaten: Array.isArray(d.oe_kandidaten) ? d.oe_kandidaten : [],
    zubehoerartikel: Array.isArray(d.zubehoerartikel) ? d.zubehoerartikel : [],
    quellen: sicherArray(d.quellen),
    offene_einschraenkungen: sicherArray(d.offene_einschraenkungen),
    kundenantwort: sicherString(d.kundenantwort),
    naechster_schritt: sicherString(d.naechster_schritt),
  };
}

/* ============================================================
   Recherchewege
   ============================================================ */

// Weg A: allgemeine Webrecherche
async function wegAllgemeineWebrecherche(fahrzeugdaten, teilewunsch, plan, signal, fort, vorgangsId = '') {
  const start = Date.now();
  const ergebnis = { verfuegbar: true, grund: '', anbieter: SUCHANBIETER, suchbegriffe: [], fundstellen: [], seiten: [] };
  const suchbegriffe = plan.suchbegriffe.length
    ? plan.suchbegriffe
    : [teilewunsch];
  ergebnis.suchbegriffe = suchbegriffe.slice(0, LIMITS.maxSuchanfragenProPfad);
  logInfo(vorgangsId, `Rechercheweg A Start | anbieter=${SUCHANBIETER} suchbegriffe=${ergebnis.suchbegriffe.length}`);

  const alleTreffer = [];
  for (const begriff of ergebnis.suchbegriffe) {
    if (signal.aborted) {
      logErr(vorgangsId, 'Rechercheweg A: Abbruch vor der Suchanfrage');
      break;
    }
    fort('Quellen werden durchsucht');
    const suche = await websuche(begriff, signal);
    if (!suche.ok) {
      ergebnis.verfuegbar = false;
      ergebnis.grund = suche.grund;
      logErr(vorgangsId, `Rechercheweg A: Suche fehlgeschlagen | grund=${suche.grund}`);
      if (suche.grund === 'nicht_konfiguriert') {
        logInfo(vorgangsId, `Rechercheweg A Ende | dauer=${Date.now() - start}ms verfuegbar=false grund=nicht_konfiguriert seiten=0 fundstellen=0`);
        return ergebnis;
      }
      continue;
    }
    logInfo(vorgangsId, `Rechercheweg A: Suchanfrage ok | treffer=${suche.treffer.length}`);
    alleTreffer.push(...suche.treffer);
  }

  if (!alleTreffer.length) {
    if (ergebnis.verfuegbar) {
      ergebnis.verfuegbar = false;
      ergebnis.grund = 'keine_suchtreffer';
    }
    logInfo(vorgangsId, `Rechercheweg A Ende | dauer=${Date.now() - start}ms verfuegbar=${ergebnis.verfuegbar} grund=${ergebnis.grund} seiten=0 fundstellen=0`);
    return ergebnis;
  }

  // Produktseiten tatsächlich abrufen (max. 5).
  const gesehen = new Set();
  const seitenTexte = [];
  for (const t of alleTreffer) {
    if (signal.aborted) break;
    if (seitenTexte.length >= LIMITS.maxProduktseitenProPfad) break;
    if (!t.url || gesehen.has(t.url)) continue;
    gesehen.add(t.url);
    const seite = await holeSeite(t.url, signal, 15000);
    if (seite.ok) {
      const text = htmlZuText(seite.html);
      if (text.length > 200) {
        seitenTexte.push({ url: t.url, titel: t.titel, abgerufen: new Date().toISOString(), text });
      }
    }
  }
  ergebnis.seiten = seitenTexte.map((s) => ({ url: s.url, titel: s.titel, abgerufen: s.abgerufen }));
  logInfo(vorgangsId, `Rechercheweg A: Seiten abgerufen=${ergebnis.seiten.length}`);

  if (!seitenTexte.length) {
    ergebnis.verfuegbar = false;
    ergebnis.grund = 'seiten_nicht_abrufbar';
    logInfo(vorgangsId, `Rechercheweg A Ende | dauer=${Date.now() - start}ms verfuegbar=false grund=seiten_nicht_abrufbar seiten=0 fundstellen=0`);
    return ergebnis;
  }

  fort('Referenznummern werden verglichen');
  ergebnis.fundstellen = await rolleFundstellenExtrahieren(seitenTexte, fahrzeugdaten, teilewunsch, signal, vorgangsId);
  logInfo(vorgangsId, `Rechercheweg A Ende | dauer=${Date.now() - start}ms verfuegbar=${ergebnis.verfuegbar} seiten=${ergebnis.seiten.length} fundstellen=${ergebnis.fundstellen.length}`);
  return ergebnis;
}

// Weg B: Bilstein PartsFinder
async function wegBilstein(fahrzeugdaten, teilewunsch, signal, fort, vorgangsId = '') {
  const start = Date.now();
  if (!BILSTEIN_AKTIV) {
    logInfo(vorgangsId, 'Rechercheweg B Ende | deaktiviert');
    return { verfuegbar: false, grund: 'deaktiviert', url: 'https://partsfinder.bilsteingroup.com/de/index', fundstellen: [], seiten: [] };
  }
  logInfo(vorgangsId, 'Rechercheweg B Start | Bilstein PartsFinder');
  fort('Quellen werden durchsucht');
  const url = 'https://partsfinder.bilsteingroup.com/de/index';
  const seite = await holeSeite(url, signal, 20000);
  if (!seite.ok) {
    logErr(vorgangsId, `Rechercheweg B Ende | dauer=${Date.now() - start}ms grund=${seite.grund}`);
    return { verfuegbar: false, grund: seite.grund, url, fundstellen: [], seiten: [] };
  }
  const text = htmlZuText(seite.html);
  // Die Seite ist eine clientseitig gerenderte Vue-Anwendung mit reCAPTCHA.
  // Eine Suchabfrage ist damit ohne Umgehung von Schutzmaßnahmen nicht möglich.
  const istSpa = /vue\.global|recaptcha|id="app"/i.test(seite.html);
  if (istSpa && text.length < 3000) {
    logInfo(vorgangsId, `Rechercheweg B Ende | dauer=${Date.now() - start}ms grund=nur_clientseitig_und_captcha`);
    return {
      verfuegbar: false,
      grund: 'nur_clientseitig_und_captcha',
      url,
      fundstellen: [],
      seiten: [],
    };
  }

  const fundstellen = await rolleBilsteinAuswertung(text, url, fahrzeugdaten, teilewunsch, signal, vorgangsId);
  logInfo(vorgangsId, `Rechercheweg B Ende | dauer=${Date.now() - start}ms verfuegbar=true fundstellen=${fundstellen.length}`);
  return { verfuegbar: true, grund: '', url, fundstellen, seiten: [{ url, abgerufen: new Date().toISOString() }] };
}

/* ============================================================
   Routen
   ============================================================ */

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    modelle: MODELLE,
    suchanbieter: SUCHANBIETER,
    bilstein: BILSTEIN_AKTIV ? 'aktiv' : 'deaktiviert',
    suchKonfiguriert: SUCHANBIETER === 'duckduckgo' ? true : Boolean(process.env.BRAVE_API_KEY || process.env.TAVILY_API_KEY),
  });
});

// Schritt 1: Fahrzeugdaten aus Bild / HSN+TSN
app.post('/api/analyse', async (req, res) => {
  const vorgangsId = neueVorgangsId();
  const start = Date.now();
  const { image, imageMime, hsn, tsn } = req.body || {};
  logInfo(vorgangsId, `POST /api/analyse eingegangen | bild=${Boolean(image)} hsn=${Boolean(hsn)} tsn=${Boolean(tsn)}`);
  try {
    if (!process.env.NVIDIA_API_KEY) {
      logErr(vorgangsId, 'POST /api/analyse abgelehnt | kein API-Schlüssel konfiguriert');
      return res.status(500).json({ fehler: 'Der Zugriff auf die KI ist derzeit nicht möglich (API-Schlüssel oder Berechtigung).', vorgangsId });
    }
    if (!image && !hsn && !tsn) {
      logErr(vorgangsId, 'POST /api/analyse abgelehnt | keine Eingabedaten');
      return res.status(400).json({ fehler: 'Bitte ein Fahrzeugschein-Foto aufnehmen oder HSN/TSN eingeben.', vorgangsId });
    }
    logInfo(vorgangsId, 'Schritt Fahrzeugdaten Start');
    const daten = await rolleFahrzeugdaten({ image, imageMime, hsn, tsn }, null, vorgangsId);
    logInfo(vorgangsId, `Schritt Fahrzeugdaten Ende | dauer=${Date.now() - start}ms fin_lesbar=${daten.fin_lesbar}`);
    res.json({ vorgangsId, fahrzeugdaten: daten });
  } catch (err) {
    logErr(vorgangsId, `POST /api/analyse fehlgeschlagen | dauer=${Date.now() - start}ms code=${err?.code || 'n/a'} grund=${uebersetzeFehler(err)}`);
    res.status(502).json({ fehler: uebersetzeFehler(err), vorgangsId });
  }
});

// Schritt 2: Teilewunsch prüfen
app.post('/api/pruefen', async (req, res) => {
  const vorgangsId = neueVorgangsId();
  const start = Date.now();
  const { teilewunsch, fahrzeugdaten } = req.body || {};
  logInfo(vorgangsId, `POST /api/pruefen eingegangen | teilewunsch_laenge=${String(teilewunsch || '').length} fahrzeugdaten=${Boolean(fahrzeugdaten)}`);
  try {
    if (!teilewunsch || !String(teilewunsch).trim()) {
      logErr(vorgangsId, 'POST /api/pruefen abgelehnt | kein Teilewunsch');
      return res.status(400).json({ fehler: 'Bitte gib zuerst deinen Teilewunsch ein.', vorgangsId });
    }
    if (!process.env.NVIDIA_API_KEY) {
      logErr(vorgangsId, 'POST /api/pruefen abgelehnt | kein API-Schlüssel konfiguriert');
      return res.status(500).json({ fehler: 'Der Zugriff auf die KI ist derzeit nicht möglich (API-Schlüssel oder Berechtigung).', vorgangsId });
    }
    logInfo(vorgangsId, 'Schritt Teilewunsch-Prüfung Start');
    const pruefung = await rolleTeilewunsch(String(teilewunsch), fahrzeugdaten || {}, null, vorgangsId);
    logInfo(vorgangsId, `Schritt Teilewunsch-Prüfung Ende | dauer=${Date.now() - start}ms status=${pruefung.status}`);
    res.json({ vorgangsId, pruefung });
  } catch (err) {
    // Bei technischem Fehlschlag der strukturierten Prüfung:
    logErr(vorgangsId, `POST /api/pruefen fehlgeschlagen | dauer=${Date.now() - start}ms grund=${uebersetzeFehler(err)} -> Fallback-Antwort`);
    res.json({
      vorgangsId,
      pruefung: {
        status: 'invalid',
        normalized_part: '',
        position: '',
        missing_fields: [],
        question: '',
        fehler: 'Ungenaue Eingabe. Bitte beschreiben Sie das benötigte Teil genauer.',
      },
    });
  }
});

// Schritt 3: Recherche (SSE-Stream über POST, mit Abbruch bei Verbindungsende)
app.post('/api/recherche', async (req, res) => {
  const vorgangsId = neueVorgangsId();
  const start = Date.now();
  const { fahrzeugdaten, teilewunsch, klareungsrunden } = req.body || {};
  logInfo(vorgangsId, `POST /api/recherche eingegangen | teilewunsch_laenge=${String(teilewunsch || '').length} fahrzeugdaten=${Boolean(fahrzeugdaten)} klareungsrunden=${Number(klareungsrunden) || 0}`);

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const ctrl = new AbortController();
  let beendet = false;
  // Abbruch nur, wenn die Antwortverbindung tatsächlich endet (Client-Disconnect),
  // nicht schon beim vollständigen Lesen des Anfrage-Bodys.
  res.on('close', () => {
    if (!beendet && !res.writableEnded) {
      logErr(vorgangsId, 'Verbindung durch den Client beendet – Vorgang wird abgebrochen');
      ctrl.abort(new Error('abgebrochen'));
    }
  });

  const sende = (ereignis, daten) => {
    if (beendet) return;
    res.write(`event: ${ereignis}\ndata: ${JSON.stringify(daten)}\n\n`);
  };
  const fort = (meldung) => sende('fortschritt', { vorgangsId, meldung });

  const gesamtTimer = setTimeout(() => {
    logErr(vorgangsId, `Gesamtzeitlimit erreicht (${LIMITS.gesamtMs}ms) – laufende Aufrufe werden abgebrochen`);
    ctrl.abort(new Error('timeout'));
  }, LIMITS.gesamtMs);
  // Notausgang: beendet den Stream garantiert, falls ein Aufruf nicht reagiert.
  const notausTimer = setTimeout(() => {
    if (beendet) return;
    logErr(vorgangsId, `Notausgang nach ${LIMITS.gesamtMs + 5000}ms – Antwort wird zwangsweise beendet`);
    sende('fehler', { fehler: 'Zeitüberschreitung. Bitte erneut versuchen.', vorgangsId });
    beendet = true;
    clearTimeout(gesamtTimer);
    res.end();
  }, LIMITS.gesamtMs + 5000);

  try {
    if (!process.env.NVIDIA_API_KEY) {
      logErr(vorgangsId, 'POST /api/recherche abgelehnt | kein API-Schlüssel konfiguriert');
      sende('fehler', { fehler: 'Der Zugriff auf die KI ist derzeit nicht möglich.', vorgangsId });
      return res.end();
    }
    if (!teilewunsch || !String(teilewunsch).trim()) {
      logErr(vorgangsId, 'POST /api/recherche abgelehnt | kein Teilewunsch');
      sende('fehler', { fehler: 'Kein Teilewunsch übergeben.', vorgangsId });
      return res.end();
    }

    sende('start', { vorgangsId });

    // Rechercheplanung
    const planStart = Date.now();
    logInfo(vorgangsId, 'Schritt Rechercheplanung Start');
    const plan = await rolleRechercheplan(fahrzeugdaten || {}, String(teilewunsch), ctrl.signal, vorgangsId).catch(() => ({
      suchbegriffe: [String(teilewunsch)],
      teilart: '',
      position: '',
    }));
    logInfo(vorgangsId, `Schritt Rechercheplanung Ende | dauer=${Date.now() - planStart}ms suchbegriffe=${plan.suchbegriffe.length}`);

    // Weg A und Weg B parallel
    const pfadLimitSignal = () => ctrl.signal;
    const [wegA, wegB] = await Promise.all([
      wegAllgemeineWebrecherche(fahrzeugdaten || {}, String(teilewunsch), plan, pfadLimitSignal(), fort, vorgangsId).catch((e) => {
        logErr(vorgangsId, `Rechercheweg A fehlgeschlagen | grund=${uebersetzeFehler(e)}`);
        return {
          verfuegbar: false,
          grund: 'technischer_fehler',
          fundstellen: [],
          seiten: [],
          suchbegriffe: [],
          anbieter: SUCHANBIETER,
        };
      }),
      wegBilstein(fahrzeugdaten || {}, String(teilewunsch), pfadLimitSignal(), fort, vorgangsId).catch((e) => {
        logErr(vorgangsId, `Rechercheweg B fehlgeschlagen | grund=${uebersetzeFehler(e)}`);
        return {
          verfuegbar: false,
          grund: 'technischer_fehler',
          fundstellen: [],
          seiten: [],
        };
      }),
    ]);
    logInfo(vorgangsId, `Recherchewege Ende | wegA(verfuegbar=${wegA.verfuegbar} seiten=${wegA.seiten.length} fundstellen=${wegA.fundstellen.length}) wegB(verfuegbar=${wegB.verfuegbar} grund=${wegB.grund || '-'} fundstellen=${wegB.fundstellen.length})`);

    fort('Ergebnis wird geprüft');

    const alleOffen = ctrl.signal.aborted;
    const abschlussStart = Date.now();
    logInfo(vorgangsId, 'Schritt Abschlussprüfung Start');
    const abschluss = await rolleBelegpruefung(
      {
        fahrzeugdaten: fahrzeugdaten || {},
        teilewunsch,
        teilart: plan.teilart,
        position: plan.position,
        wegA,
        wegB,
        hinweis: alleOffen ? 'Laufzeit überschritten – nur Teilergebnisse vorhanden.' : '',
      },
      ctrl.signal,
      vorgangsId
    ).catch(() => null);
    logInfo(vorgangsId, `Schritt Abschlussprüfung Ende | dauer=${Date.now() - abschlussStart}ms ergebnis=${abschluss ? 'ok' : 'fehlgeschlagen'}`);

    const pruef = abschluss || {
      ergebnisstatus: 'recherche_technisch_fehlgeschlagen',
      ergebnisstatus_text: 'Recherche technisch fehlgeschlagen',
      oe_kandidaten: [],
      zubehoerartikel: [],
      quellen: [],
      offene_einschraenkungen: [],
      kundenantwort: '',
      naechster_schritt: '',
    };

    // Status bei nicht verfügbaren Wegen korrigieren.
    const beideBlockiert = !wegA.verfuegbar && !wegB.verfuegbar;
    if (beideBlockiert && pruef.ergebnisstatus === 'kein_belegter_treffer') {
      pruef.ergebnisstatus = 'recherche_teilweise_nicht_verfuegbar';
    }

    logInfo(vorgangsId, `Abschlussstatus=${pruef.ergebnisstatus} oe_kandidaten=${pruef.oe_kandidaten.length} zubehoerartikel=${pruef.zubehoerartikel.length} quellen=${pruef.quellen.length} abgebrochen=${alleOffen}`);

    sende('ergebnis', {
      vorgangsId,
      abgebrochen: alleOffen,
      ergebnis: {
        ...pruef,
        wege: {
          a: { verfuegbar: wegA.verfuegbar, grund: wegA.grund, anbieter: wegA.anbieter, suchbegriffe: wegA.suchbegriffe, seiten: wegA.seiten, fundstellen: wegA.fundstellen },
          b: { verfuegbar: wegB.verfuegbar, grund: wegB.grund, url: wegB.url, seiten: wegB.seiten, fundstellen: wegB.fundstellen },
        },
        klareungsrunden: Number(klareungsrunden) || 0,
      },
    });
  } catch (err) {
    logErr(vorgangsId, `POST /api/recherche fehlgeschlagen | grund=${uebersetzeFehler(err)}`);
    sende('fehler', { fehler: uebersetzeFehler(err), vorgangsId });
  } finally {
    clearTimeout(gesamtTimer);
    clearTimeout(notausTimer);
    logInfo(vorgangsId, `POST /api/recherche Ende | gesamt=${Date.now() - start}ms abgebrochen=${ctrl.signal.aborted} limit=${LIMITS.gesamtMs}ms`);
    beendet = true;
    res.end();
  }
});

/* ============================================================
   Fehlerübersetzung (deutsch, ohne Stacktrace/Key/URLs)
   ============================================================ */

function uebersetzeFehler(err) {
  const status = err?.status || err?.response?.status || 0;
  const message = sicherString(err?.message);
  const code = sicherString(err?.code);
  if (code === 'ocr_tokenlimit') return 'Die Fahrzeugdaten-Erkennung hat ihr Verarbeitungslimit erreicht. Bitte erneut versuchen oder Fahrzeugdaten manuell eingeben.';
  if (code === 'ocr_leer') return 'Die Fahrzeugdaten konnten nicht gelesen werden (leere KI-Antwort). Bitte erneut fotografieren.';
  if (code === 'ocr_json_ungueltig') return 'Die Fahrzeugdaten konnten nicht gelesen werden (ungültige KI-Antwort). Bitte erneut fotografieren.';
  if (status === 401 || status === 403) return 'NVIDIA-Schlüssel ungültig oder keine Berechtigung.';
  if (status === 402 || /credit|insufficient/i.test(message)) return 'NVIDIA-Kontingent aufgebraucht.';
  if (status === 429) return 'NVIDIA-Limit erreicht. Bitte später erneut versuchen.';
  if (status >= 500) return 'NVIDIA ist gerade nicht erreichbar. Bitte später erneut versuchen.';
  if (/timeout/i.test(message)) return 'Zeitüberschreitung. Bitte erneut versuchen.';
  if (/abgebrochen/i.test(message)) return 'Vorgang abgebrochen.';
  return 'Antwort konnte nicht ausgewertet werden.';
}

app.listen(PORT, () => {
  console.log(`GCP Teilefinder läuft unter http://localhost:${PORT}`);
});
