import 'dotenv/config';
import express from 'express';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import OpenAI from 'openai';
import { authRouter, authentifiziere, nurApi, istSchemaFehler, datenbankHinweis } from './lib/auth.js';
import { chatRouter, raeumeEntwuerfeAuf } from './lib/chat.js';
import { realtimeRouter } from './lib/realtime.js';
import { pushRouter } from './lib/push.js';
import { supabaseAdmin, supabaseKonfiguriert, ROLLEN, logAuthErr } from './lib/supabase.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
app.use(express.json({ limit: '15mb' }));

// Die frühere öffentliche Teile-Recherche-Seite ist nicht mehr erreichbar.
// Die Dateien (public/index.html, public/script.js) bleiben im Projekt, werden
// aber nicht mehr als Produktseite ausgeliefert.
app.get(['/index.html', '/index.htm'], (req, res) => {
  res.redirect('/');
});

// Statik ohne automatisches index.html: die Wurzel "/" wird von der
// Rollenlogik (siehe authRouter) bedient, nicht mehr von einer Startseite.
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

// Login, rollenbasierte Bereiche (/staff, /customer), deren APIs sowie die
// Wurzel "/" (Weiterleitung je nach Anmeldung). Die geschützten HTML-Seiten
// liegen bewusst außerhalb von /public und werden ausschließlich nach
// serverseitiger Berechtigungsprüfung ausgeliefert.
app.use(authRouter);

// KI-Chat (Kunden) und Anfragen-Dashboard (Mitarbeiter). Nutzt Gemini
// ausschließlich serverseitig; OCR/NVIDIA/Katalog bleiben unberührt.
app.use(chatRouter);

// Echtzeit-Brücke: Supabase Realtime wird serverseitig im Namen des Nutzers
// abonniert und als Server-Sent-Events an den Browser weitergegeben. Der
// Browser erhält dabei keinen Supabase-Schlüssel.
app.use(realtimeRouter);

// Web-Push: Subscription-Verwaltung und Präsenz (welcher Chat ist offen).
// Der private VAPID-Schlüssel bleibt serverseitig; ins Frontend gelangt nur der
// öffentliche Schlüssel.
app.use(pushRouter);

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
   AutoPartsAPI – FIN-basierter Katalog-Testmodus (Konfiguration)
   Alle externen Katalogaufrufe laufen ausschließlich serverseitig.
   Der API-Schlüssel verlässt den Server niemals – nicht ins
   Frontend, nicht in SSE-Nachrichten, nicht in Fehlermeldungen
   und nicht ins Log.
   ============================================================ */

const AUTOPARTS = {
  key: process.env.AUTOPARTS_API_KEY || '',
  baseUrl: (process.env.AUTOPARTS_BASE_URL || 'https://auto-parts-catalog.apiprofile.com').replace(/\/+$/, ''),
  enabled: process.env.AUTOPARTS_ENABLED !== 'false',
  langId: String(process.env.AUTOPARTS_LANG_ID || '1'),
  countryId: String(process.env.AUTOPARTS_COUNTRY_ID || '63'),
  maxCallsPerSearch: Math.max(1, Number(process.env.AUTOPARTS_MAX_CALLS_PER_SEARCH) || 8),
  // Für die im Auftrag genannten Pkw-Routen ist typeId=1 die Fahrzeugklasse.
  // Die vom Anbieter im VIN-Check als "typeId" bezeichnete Typkennung ist
  // NICHT diese Fahrzeugklasse und wird deshalb getrennt behandelt.
  pkwTypeId: '1',
  timeoutMs: 30000,        // Zeitlimit pro Anbieteraufruf
  minAbstandMs: 1100,      // serverweiter Mindestabstand zwischen Request-Starts
  sitzungTtlMs: 30 * 60 * 1000,
  diagnoseMaxZeichen: 4096,
};

// Minimaler serverseitiger Testzugang (HTTP-Basic-Auth aus Umgebungsvariablen).
// Ohne konfigurierten Zugang werden die Katalog-Routen nicht bedient, damit kein
// öffentlich ungeschützter Endpunkt das Anbieterkontingent verbrauchen kann.
const KATALOG_ZUGANG = {
  user: process.env.AUTOPARTS_TEST_USER || '',
  pass: process.env.AUTOPARTS_TEST_PASS || '',
};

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
   AutoPartsAPI-Adapter (nur serverseitig)

   Es werden ausschließlich die im Auftrag genannten festen Routen
   verwendet: kein generischer Proxy, keine alternativen
   Versionspfade, keine automatischen Wiederholungen, kein
   automatischer Versionswechsel. Provider-Parsing ist hier
   gekapselt; das Außenformat entspricht UNSEREM Adapterformat.
   ============================================================ */

// ---- Kleine Feldzugriffs-Helfer -------------------------------------------

function text(v) {
  return v == null ? '' : String(v).trim();
}

function idText(v) {
  if (v == null) return '';
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v === 'string' && v.trim()) return v.trim();
  return '';
}

// Liefert den ersten vorhandenen, nicht leeren Wert aus einer festen Namensliste.
function erstesFeld(obj, namen) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const n of namen) {
    const v = obj[n];
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
}

// Sucht eine Liste unter bekannten Container-Namen (max. zwei Ebenen tief).
function findeListe(json, namen) {
  if (Array.isArray(json)) return json;
  if (!json || typeof json !== 'object') return null;
  for (const n of namen) {
    const v = json[n];
    if (Array.isArray(v)) return v;
    if (v && typeof v === 'object') {
      for (const n2 of namen) {
        if (Array.isArray(v[n2])) return v[n2];
      }
    }
  }
  return null;
}

// Begrenzte, größenbeschränkte Strukturdiagnose für den geschützten Testmodus.
// Wird nur im HTTP-Ergebnis zurückgegeben, nicht geloggt oder gespeichert.
function katalogDiagnose(json) {
  let auszug = '';
  try {
    const t = JSON.stringify(json);
    auszug = t.length > AUTOPARTS.diagnoseMaxZeichen ? `${t.slice(0, AUTOPARTS.diagnoseMaxZeichen)}…` : t;
  } catch {
    auszug = '[nicht serialisierbar]';
  }
  return {
    struktur: Array.isArray(json) ? 'array' : typeof json,
    top_level_keys: json && typeof json === 'object' && !Array.isArray(json) ? Object.keys(json).slice(0, 60) : [],
    anzahl_eintraege: Array.isArray(json) ? json.length : undefined,
    auszug,
  };
}

// ---- VIN-Prüfung ----------------------------------------------------------

// Nur die vom Nutzer bestätigte FIN. Trimmen und großschreiben,
// keine automatische Zeichenkorrektur, keine US-Prüfziffernprüfung.
function normalisiereVin(roh) {
  const vin = String(roh == null ? '' : roh).trim().toUpperCase();
  if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(vin)) return '';
  return vin;
}

// ---- Antwortformat und Zugangsschutz --------------------------------------

function katalogAntwort({ status, stage, requestId = '', callsUsed = 0, callsRemaining = 0, data = {}, warnings = [], error = null }) {
  return { provider: 'autopartsapi', status, stage, requestId, callsUsed, callsRemaining, data, warnings, error };
}

function zeitSicherGleich(a, b) {
  const ba = Buffer.from(String(a), 'utf8');
  const bb = Buffer.from(String(b), 'utf8');
  if (ba.length !== bb.length) return false;
  try {
    return crypto.timingSafeEqual(ba, bb);
  } catch {
    return false;
  }
}

function katalogZugang(req, res, next) {
  if (!KATALOG_ZUGANG.user || !KATALOG_ZUGANG.pass) {
    return res.status(503).json(katalogAntwort({
      status: 'not_configured',
      stage: 'zugang',
      error: 'Katalog-Testzugang ist nicht konfiguriert. Bitte AUTOPARTS_TEST_USER und AUTOPARTS_TEST_PASS setzen (siehe .env.example).',
    }));
  }
  const kopf = String(req.headers['authorization'] || '');
  const m = /^Basic\s+(.+)$/i.exec(kopf);
  let erlaubt = false;
  if (m) {
    try {
      const roh = Buffer.from(m[1], 'base64').toString('utf8');
      const trenner = roh.indexOf(':');
      if (trenner >= 0) {
        erlaubt =
          zeitSicherGleich(roh.slice(0, trenner), KATALOG_ZUGANG.user) &&
          zeitSicherGleich(roh.slice(trenner + 1), KATALOG_ZUGANG.pass);
      }
    } catch {
      erlaubt = false;
    }
  }
  if (!erlaubt) {
    res.setHeader('WWW-Authenticate', 'Basic realm="GCP Katalog-Testmodus", charset="UTF-8"');
    return res.status(401).json(katalogAntwort({
      status: 'not_configured',
      stage: 'zugang',
      error: 'Zugang geschützt. Bitte den internen Testzugang angeben.',
    }));
  }
  next();
}

// ---- Sitzungen (Kontingent je Suchvorgang) --------------------------------

const katalogSitzungen = new Map();

function neueKatalogSitzung() {
  const id = `k${Date.now().toString(36)}-${crypto.randomBytes(8).toString('hex')}`;
  const s = {
    id,
    erstellt: Date.now(),
    zuletzt: Date.now(),
    verwendet: 0,
    cache: new Map(),
    laufend: new Map(),
    fahrzeug: null,
    artikel: new Map(),
  };
  katalogSitzungen.set(id, s);
  aufraeumenKatalogSitzungen();
  return s;
}

function holeKatalogSitzung(id) {
  const s = katalogSitzungen.get(String(id || ''));
  if (!s) return null;
  if (Date.now() - s.zuletzt > AUTOPARTS.sitzungTtlMs) {
    katalogSitzungen.delete(s.id);
    return null;
  }
  s.zuletzt = Date.now();
  return s;
}

function aufraeumenKatalogSitzungen() {
  const jetzt = Date.now();
  for (const [id, s] of katalogSitzungen) {
    if (jetzt - s.zuletzt > AUTOPARTS.sitzungTtlMs) katalogSitzungen.delete(id);
  }
}

function sitzungStatus(s) {
  const verwendet = s ? s.verwendet : 0;
  return { callsUsed: verwendet, callsRemaining: Math.max(0, AUTOPARTS.maxCallsPerSearch - verwendet) };
}

// ---- Serverweiter Mindestabstand zwischen Request-Starts ------------------

let katalogStartKette = Promise.resolve();
let katalogNaechsterStart = 0;

function reserviereKatalogStart() {
  const neu = katalogStartKette.then(async () => {
    const warte = katalogNaechsterStart - Date.now();
    if (warte > 0) await new Promise((r) => setTimeout(r, warte));
    katalogNaechsterStart = Date.now() + AUTOPARTS.minAbstandMs;
  });
  katalogStartKette = neu.catch(() => {});
  return neu;
}

// ---- Transport ------------------------------------------------------------

function katalogHttpFehlertext(status) {
  if (status === 401) return 'Anbieterzugang ungültig oder Schlüssel fehlt (401).';
  if (status === 403) return 'Zugang oder Kontingentproblem beim Anbieter (403).';
  if (status === 429) return 'Anbieter-Ratelimit erreicht (429).';
  if (status === 404) return 'Anbieterroute unbekannt oder kein Treffer (404) – nicht als fachlich leere Suche gewertet.';
  if (status >= 500) return `Anbieter-/Verarbeitungsfehler (${status}).`;
  return `Unerwarteter Anbieterstatus (${status}).`;
}

function katalogStatusAusHttp(status) {
  if (status === 429) return 'rate_limited';
  if (status === 404) return 'no_results';
  return 'provider_error';
}

// Führt genau einen Anbieteraufruf aus:
// - Zähler wird VOR dem Senden erhöht (Fehlversuche zählen mit)
// - keine automatischen Wiederholungen
// - mindestens AUTOPARTS.minAbstandMs Abstand zwischen den Starts
// - Zeitlimit AUTOPARTS.timeoutMs
// - identische laufende Anfragen werden dedupliziert
// - erfolgreich geladene Antworten werden sitzungsbezogen im RAM wiederverwendet
async function katalogTransport({ sitzung, endpointId, pfad, signal, vorgangsId }) {
  if (!sitzung) {
    return { ok: false, status: 'not_configured', error: 'Keine gültige Katalogsitzung.' };
  }
  const schluessel = `${endpointId}|${pfad}`;

  // Cache und Dedup kosten keinen Aufruf und werden daher VOR der
  // Kontingentprüfung bedient: bereits geladene Antworten bleiben
  // auch nach Erreichen des Limits abrufbar.
  if (sitzung.cache.has(schluessel)) {
    const eintrag = sitzung.cache.get(schluessel);
    logInfo(vorgangsId, `Katalog ${endpointId} aus Cache | zaehler=${sitzung.verwendet}/${AUTOPARTS.maxCallsPerSearch}`);
    return { ok: true, status: 'ok', json: eintrag.json, ausCache: true };
  }
  if (sitzung.laufend.has(schluessel)) {
    logInfo(vorgangsId, `Katalog ${endpointId} dedupliziert (identische Anfrage läuft bereits)`);
    return sitzung.laufend.get(schluessel);
  }

  if (sitzung.verwendet >= AUTOPARTS.maxCallsPerSearch) {
    return {
      ok: false,
      status: 'quota_exceeded',
      error: `Aufruflimit für diesen Suchvorgang erreicht (${AUTOPARTS.maxCallsPerSearch}). Bitte neuen Suchvorgang starten.`,
    };
  }

  const lauf = (async () => {
    // Budget vor dem Senden verbrauchen.
    sitzung.verwendet += 1;
    if (signal?.aborted) {
      return { ok: false, status: 'aborted', error: 'Vorgang abgebrochen.' };
    }
    await reserviereKatalogStart();
    if (signal?.aborted) {
      return { ok: false, status: 'aborted', error: 'Vorgang abgebrochen.' };
    }
    const limit = mitZeitlimit(signal, AUTOPARTS.timeoutMs);
    const start = Date.now();
    try {
      const res = await fetch(`${AUTOPARTS.baseUrl}${pfad}`, {
        method: 'GET',
        signal: limit.signal,
        redirect: 'error',
        headers: {
          Accept: 'application/json',
          'x-apiprofile-key': AUTOPARTS.key,
        },
      });
      const dauer = Date.now() - start;
      if (!res.ok) {
        // Keine Wiederholung – auch nicht bei 404/429/5xx.
        logErr(vorgangsId, `Katalog ${endpointId} fehlgeschlagen | status=${res.status} dauer=${dauer}ms zaehler=${sitzung.verwendet}/${AUTOPARTS.maxCallsPerSearch}`);
        return { ok: false, status: katalogStatusAusHttp(res.status), httpStatus: res.status, error: katalogHttpFehlertext(res.status) };
      }
      const typ = String(res.headers.get('content-type') || '');
      const rohtext = await res.text();
      if (!/json/i.test(typ) && !/^\s*[[{]/.test(rohtext)) {
        logErr(vorgangsId, `Katalog ${endpointId} fehlgeschlagen | status=200 aber kein JSON dauer=${dauer}ms`);
        return { ok: false, status: 'provider_error', error: 'Anbieterantwort ist kein JSON.' };
      }
      let json;
      try {
        json = JSON.parse(rohtext);
      } catch {
        logErr(vorgangsId, `Katalog ${endpointId} fehlgeschlagen | status=200 ungültiges JSON dauer=${dauer}ms`);
        return { ok: false, status: 'provider_error', error: 'Anbieterantwort ist kein gültiges JSON.' };
      }
      sitzung.cache.set(schluessel, { json, zeit: Date.now() });
      logInfo(vorgangsId, `Katalog ${endpointId} ok | status=200 dauer=${dauer}ms zaehler=${sitzung.verwendet}/${AUTOPARTS.maxCallsPerSearch}`);
      return { ok: true, status: 'ok', json };
    } catch (err) {
      const meldung = String(err?.message || '');
      const abgebrochen = /aborted|abgebrochen/i.test(meldung) || signal?.aborted;
      const timeout = /timeout/i.test(meldung);
      const status = abgebrochen ? 'aborted' : 'provider_error';
      logErr(vorgangsId, `Katalog ${endpointId} fehlgeschlagen | status=${timeout ? 'timeout' : abgebrochen ? 'aborted' : 'netzwerkfehler'} dauer=${Date.now() - start}ms zaehler=${sitzung.verwendet}/${AUTOPARTS.maxCallsPerSearch}`);
      return {
        ok: false,
        status,
        error: abgebrochen ? 'Vorgang abgebrochen.' : timeout ? 'Zeitüberschreitung beim Anbieteraufruf.' : 'Anbieter nicht erreichbar.',
      };
    } finally {
      limit.fertig();
      sitzung.laufend.delete(schluessel);
    }
  })();

  sitzung.laufend.set(schluessel, lauf);
  return lauf;
}

// ---- Parser: FIN → Katalogfahrzeug ---------------------------------------

// Begrenzte Kandidatensammlung: Wurzelobjekt und bekannte Container
// (max. eine Ebene darunter). Keine beliebige rekursive ID-Suche.
function sammleKandidaten(json) {
  const out = [];
  const push = (o) => {
    if (o && typeof o === 'object' && !Array.isArray(o) && !out.includes(o)) out.push(o);
  };
  if (Array.isArray(json)) {
    json.forEach(push);
  } else if (json && typeof json === 'object') {
    push(json);
    for (const n of ['data', 'daten', 'result', 'results', 'vehicle', 'fahrzeug', 'item', 'content', 'value']) {
      const v = json[n];
      if (Array.isArray(v)) v.forEach(push);
      else push(v);
    }
  }
  return out.slice(0, 12);
}

function extrahiereFahrzeug(json, fin) {
  const kandidaten = sammleKandidaten(json);
  const feld = (namen) => {
    for (const k of kandidaten) {
      const v = erstesFeld(k, namen);
      if (v !== undefined) {
        const quelle = namen.find((n) => k[n] !== undefined && k[n] !== null && k[n] !== '');
        return { wert: v, quelle: quelle || '' };
      }
    }
    return { wert: undefined, quelle: '' };
  };

  // vehicleId MUSS eindeutig semantisch belegt sein: nur Felder, die
  // ausdrücklich vehicleId/vehicle_id heißen. Eine numerische "id" oder
  // eine Modell-ID wird NICHT als vehicleId verwendet.
  // Liefert der Anbieter mehrere unterschiedliche vehicleId-Werte, wird
  // KEINE Variante stillschweigend gewählt (siehe pkwMehrdeutig).
  const vid = feld(['vehicleId', 'vehicle_id', 'vehicleid']);
  const vidKandidaten = [];
  for (const k of kandidaten) {
    const w = idText(erstesFeld(k, ['vehicleId', 'vehicle_id', 'vehicleid']));
    if (w && !vidKandidaten.includes(w)) vidKandidaten.push(w);
  }
  const vehicleIdMehrdeutig = vidKandidaten.length > 1;
  const typeIdRoh = feld(['typeId', 'type_id']);
  const hersteller = feld(['manufacturer', 'hersteller', 'manufacturerName', 'make', 'brand', 'marke']);
  const modell = feld(['model', 'modell', 'modelName', 'modelDescription', 'modellName']);
  const modellId = feld(['modelId', 'model_id', 'modellId']);
  const motorcode = feld(['engineCode', 'engine_code', 'motorcode', 'engineType', 'engine']);
  const leistung = feld(['power', 'leistung', 'powerKw', 'kw', 'powerHp', 'ps', 'hp', 'powerPs']);
  const hubraum = feld(['displacement', 'hubraum', 'capacity', 'ccm', 'engineCapacity']);
  const kraftstoff = feld(['fuelType', 'kraftstoff', 'fuel']);
  const bauzeit = feld(['constructionFrom', 'bauzeit', 'constructionTo', 'productionFrom', 'productionTo', 'yearFrom', 'yearTo']);

  const vehicleId = idText(vid.wert);

  return {
    fin,
    vehicleId,
    vehicleIdQuelle: vehicleId ? vid.quelle : '',
    vehicleIdMehrdeutig,
    vehicleIdAnzahl: vidKandidaten.length,
    typeIdRoh: idText(typeIdRoh.wert),
    typeIdQuelle: typeIdRoh.wert !== undefined ? typeIdRoh.quelle : '',
    pkwKlasse: AUTOPARTS.pkwTypeId,
    hersteller: text(hersteller.wert),
    modell: text(modell.wert),
    modellId: idText(modellId.wert),
    motor: {
      motorcode: text(motorcode.wert),
      leistung: text(leistung.wert),
      hubraum: text(hubraum.wert),
      kraftstoff: text(kraftstoff.wert),
      bauzeit: text(bauzeit.wert),
    },
    feldherkunft: {
      vehicleId: vid.quelle || null,
      hersteller: hersteller.quelle || null,
      modell: modell.quelle || null,
      motorcode: motorcode.quelle || null,
      leistung: leistung.quelle || null,
      hubraum: hubraum.quelle || null,
      kraftstoff: kraftstoff.quelle || null,
    },
  };
}

// ---- Parser: Teilegruppen -------------------------------------------------

function normalisiereGruppenKnoten(node, tiefe = 0) {
  if (!node || typeof node !== 'object' || tiefe > 6) return null;
  const idQuelle = erstesFeld(node, ['categoryId', 'category_id', 'categoryID', 'groupId', 'group_id']);
  const idFallback = erstesFeld(node, ['id']);
  const id = idText(idQuelle !== undefined ? idQuelle : idFallback);
  const name = text(erstesFeld(node, ['name', 'label', 'title', 'description', 'bezeichnung', 'categoryName', 'groupName']));
  const kinderRoh = erstesFeld(node, ['children', 'subGroups', 'subgroups', 'childGroups', 'childs', 'nodes', 'groups', 'items']);
  const kinder = Array.isArray(kinderRoh)
    ? kinderRoh.map((k) => normalisiereGruppenKnoten(k, tiefe + 1)).filter(Boolean)
    : [];
  if (!id && !name && !kinder.length) return null;
  return {
    categoryId: id,
    name,
    idQuelle: idQuelle !== undefined ? 'categoryId' : idFallback !== undefined ? 'id(ungeprüft)' : '',
    children: kinder,
  };
}

function normalisiereGruppen(json) {
  let liste = findeListe(json, ['groups', 'productGroups', 'productsGroups', 'categories', 'items', 'results', 'list', 'data', 'daten', 'content', 'nodes']);
  if (!liste && json && typeof json === 'object' && !Array.isArray(json)) {
    // Einzelner Wurzelknoten
    const einzel = normalisiereGruppenKnoten(json);
    liste = einzel ? [einzel] : null;
  }
  if (!Array.isArray(liste)) return null;
  const gruppen = liste.map((k) => normalisiereGruppenKnoten(k)).filter(Boolean);
  const warnings = [];
  if (warningsUnsichereId(gruppen)) {
    warnings.push('Mindestens eine Gruppen-ID stammt aus einem generischen Feld "id" – Zuordnung ungeprüft.');
  }
  return { gruppen, warnings };
}

function warningsUnsichereId(knoten) {
  for (const k of knoten) {
    if (k.idQuelle === 'id(ungeprüft)') return true;
    if (k.children && warningsUnsichereId(k.children)) return true;
  }
  return false;
}

// ---- Parser: Artikel ------------------------------------------------------

function normalisiereArtikelEintrag(a) {
  if (!a || typeof a !== 'object') return null;
  const f = (namen) => erstesFeld(a, namen);
  const articleId = idText(f(['articleId', 'article_id', 'articleID']));
  const nrFeld = f(['articleNumber', 'article_number', 'artikelnummer']);
  const nrFallback = f(['number']);
  const articleNumber = text(nrFeld !== undefined ? nrFeld : nrFallback);
  const supplierId = idText(f(['supplierId', 'supplier_id', 'supplierID']));
  const supplierName = text(f(['supplierName', 'supplier_name', 'supplier', 'brand', 'marke', 'manufacturer', 'hersteller']));
  const productId = idText(f(['productId', 'product_id', 'productID']));
  const productName = text(f(['productName', 'product_name', 'product', 'description', 'bezeichnung', 'name']));
  const medienRoh = f(['media', 'images', 'bilder', 'pictures', 'mediaItems']);
  let medien = [];
  if (Array.isArray(medienRoh)) {
    medien = medienRoh
      .map((x) => (typeof x === 'string' ? x : text(erstesFeld(x, ['url', 'link', 'src', 'mediaUrl', 'fileName']))))
      .filter(Boolean);
  } else if (typeof medienRoh === 'string' && medienRoh) {
    medien = [medienRoh];
  }
  if (!articleId && !articleNumber) return null;
  const warn = [];
  if (nrFeld === undefined && nrFallback !== undefined) {
    warn.push('Artikelnummer aus generischem Feld "number" übernommen (ungeprüft).');
  }
  return { articleId, articleNumber, articleNumberQuelle: nrFeld !== undefined ? 'articleNumber' : nrFallback !== undefined ? 'number(ungeprüft)' : '', supplierId, supplierName, productId, productName, medien, warnings: warn };
}

function normalisiereArtikel(json) {
  const liste = findeListe(json, ['articles', 'artikel', 'items', 'results', 'list', 'data', 'daten', 'content', 'products']);
  if (!Array.isArray(liste)) return null;
  const artikel = liste.map(normalisiereArtikelEintrag).filter(Boolean);
  const warnings = [];
  for (const a of artikel) for (const w of a.warnings) if (!warnings.includes(w)) warnings.push(w);
  return { artikel, warnings };
}

// ---- Parser: Kriterien ----------------------------------------------------

function normalisiereKriterien(json) {
  const liste = findeListe(json, ['criteria', 'kriterien', 'specifications', 'specificationCriteria', 'items', 'results', 'list', 'data', 'daten', 'content']);
  if (!Array.isArray(liste)) return null;
  const namensfelder = ['criteriaName', 'name', 'criteria', 'kriterium', 'label', 'bezeichnung', 'title', 'criteriaDescription'];
  const wertfelder = ['criteriaValue', 'value', 'wert', 'values', 'criteriaValues'];
  const kriterien = liste
    .map((k) => {
      if (k == null) return null;
      if (typeof k !== 'object') return { name: text(k), value: '', weitere_felder: {} };
      const name = text(erstesFeld(k, namensfelder));
      const wertRoh = erstesFeld(k, wertfelder);
      const value = Array.isArray(wertRoh) ? wertRoh.map(text).filter(Boolean).join(', ') : text(wertRoh);
      const weitere = {};
      for (const [kk, vv] of Object.entries(k)) {
        if (namensfelder.includes(kk) || wertfelder.includes(kk)) continue;
        if (vv === null || typeof vv === 'object') continue;
        weitere[kk] = String(vv);
      }
      if (!name && !value) return null;
      return { name, value, weitere_felder: weitere };
    })
    .filter(Boolean);
  return { kriterien };
}

// ---- Parser: OE-Querverweise ---------------------------------------------

function normalisiereOeReferenzen(json) {
  const liste = findeListe(json, ['crossReferences', 'cross_references', 'references', 'oeReferences', 'oemNumbers', 'results', 'items', 'list', 'data', 'daten', 'content']);
  if (!Array.isArray(liste)) return null;
  const oem_oes = [];
  const iam_alternativen = [];
  const unklassifiziert = [];
  const warnings = [];
  for (const r of liste) {
    if (!r || typeof r !== 'object') continue;
    const nummer = text(erstesFeld(r, ['referenceNumber', 'oeNumber', 'oemNumber', 'number', 'articleNumber', 'reference', 'nummer']));
    if (!nummer) continue;
    const typRoh = text(erstesFeld(r, ['referenceType', 'type', 'typ', 'numberType', 'classification']));
    const marke = text(erstesFeld(r, ['brand', 'manufacturer', 'marke', 'hersteller', 'supplierName', 'supplier']));
    const eintrag = { nummer, marke, typRoh };
    if (/oem|oes|original/i.test(typRoh)) oem_oes.push(eintrag);
    else if (/iam|aftermarket|alternative|zubeh|universal/i.test(typRoh)) iam_alternativen.push(eintrag);
    else unklassifiziert.push(eintrag);
  }
  if (unklassifiziert.length) {
    warnings.push('Es gab Referenzen ohne eindeutige Typangabe – sie werden NICHT als OE-Nummern gewertet (siehe unklassifiziert).');
  }
  if (oem_oes.length > 1) {
    warnings.push('Mehrere OEM/OES-Referenzen gefunden – als Kandidaten behandelt, nicht als eindeutige Originalnummer.');
  }
  return { oem_oes, iam_alternativen, unklassifiziert, warnings };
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

/* ============================================================
   Kundenportal: Fahrzeugschein-Scan und Fahrzeug speichern
   – nutzt die bestehende OCR-Logik (rolleFahrzeugdaten) wieder,
     verändert sie aber nicht.
   – speichert beim Scan NICHTS; erst die bestätigten Felder
     werden über POST /api/customer/vehicles gespeichert.
   ============================================================ */

const NUR_KUNDE = [authentifiziere, nurApi(ROLLEN.CUSTOMER)];

// Textfeld bereinigen und auf eine sinnvolle Länge begrenzen.
function feldText(v, max) {
  const t = sicherString(v).trim();
  return max ? t.slice(0, max) : t;
}

// Erstzulassung defensiv nach ISO umwandeln; unklare Werte bleiben null (nichts raten).
function parseErstzulassung(v) {
  const roh = sicherString(v).trim();
  if (!roh) return null;
  let m = roh.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = roh.match(/^(\d{4})-(\d{2})$/);
  if (m) return `${m[1]}-${m[2]}-01`;
  m = roh.match(/^(\d{2})\.(\d{4})$/);
  if (m) return `${m[2]}-${m[1]}-01`;
  m = roh.match(/^(\d{4})$/);
  if (m) return `${m[1]}-01-01`;
  return null;
}

// Fahrzeugschein scannen: erkannte Fahrzeugdaten zurückgeben, NICHT speichern.
app.post('/api/customer/vehicles/scan', ...NUR_KUNDE, async (req, res) => {
  const vorgangsId = neueVorgangsId();
  const start = Date.now();
  const { image, imageMime, hsn, tsn } = req.body || {};
  logInfo(vorgangsId, `POST /api/customer/vehicles/scan eingegangen | bild=${Boolean(image)} hsn=${Boolean(hsn)} tsn=${Boolean(tsn)}`);
  try {
    if (!supabaseKonfiguriert) {
      return res.status(503).json({ fehler: 'Der Scan ist derzeit nicht verfügbar. Bitte später erneut versuchen.' });
    }
    if (!image && !hsn && !tsn) {
      return res.status(400).json({ fehler: 'Bitte ein Fahrzeugschein-Foto aufnehmen oder hochladen.' });
    }
    if (!process.env.NVIDIA_API_KEY) {
      logErr(vorgangsId, 'Scan abgelehnt | kein API-Schlüssel konfiguriert');
      return res.status(500).json({ fehler: 'Der Scan ist derzeit nicht möglich. Bitte später erneut versuchen.' });
    }
    const daten = await rolleFahrzeugdaten({ image, imageMime, hsn, tsn }, null, vorgangsId);
    logInfo(vorgangsId, `Scan Ende | dauer=${Date.now() - start}ms fin_lesbar=${daten.fin_lesbar}`);
    res.json({ ok: true, fahrzeugdaten: daten });
  } catch (err) {
    logErr(vorgangsId, `Scan fehlgeschlagen | dauer=${Date.now() - start}ms grund=${uebersetzeFehler(err)}`);
    res.status(502).json({
      fehler: 'Die Fahrzeugdaten konnten nicht erkannt werden. Bitte erneut fotografieren oder die Daten manuell eingeben.',
    });
  }
});

// Bestätigtes Fahrzeug für den angemeldeten Kunden speichern.
app.post('/api/customer/vehicles', ...NUR_KUNDE, async (req, res) => {
  const vorgangsId = neueVorgangsId();
  const body = req.body || {};
  logInfo(vorgangsId, 'POST /api/customer/vehicles eingegangen');
  try {
    if (!supabaseKonfiguriert) {
      return res.status(503).json({ fehler: 'Das Speichern ist derzeit nicht verfügbar. Bitte später erneut versuchen.' });
    }

    const fahrzeug = {
      customer_id: req.auth.user.id,
      fin: feldText(body.fin, 17).toUpperCase(),
      hsn: feldText(body.hsn, 8).toUpperCase(),
      tsn: feldText(body.tsn, 12).toUpperCase(),
      make: feldText(body.make, 80),
      model: feldText(body.model, 120),
      first_registration: parseErstzulassung(body.first_registration),
      fuel_type: feldText(body.fuel_type, 40),
      engine_power: feldText(body.engine_power, 40),
      engine_displacement: feldText(body.engine_displacement, 40),
    };

    // Der Kunde hat die Daten im Scan-Dialog bereits geprüft und bestätigt.
    // Daher hier nur eine minimale Sicherung: die FIN darf nicht leer sein und
    // muss ein klar gültiges Format haben (nur A–Z/0–9, 5–17 Zeichen). Eine
    // strengere Plausibilitätsprüfung entfällt, um Korrekturen nicht zu blockieren.
    if (!fahrzeug.fin || !/^[A-Z0-9]{5,17}$/.test(fahrzeug.fin)) {
      return res.status(400).json({ fehler: 'Bitte FIN prüfen oder manuell eingeben.' });
    }

    // Doppelte FIN beim gleichen Kunden vermeiden: bestehendes Fahrzeug zurückgeben.
    if (fahrzeug.fin) {
      const { data: vorhanden, error: dupeFehler } = await supabaseAdmin
        .from('vehicles')
        .select('id')
        .eq('customer_id', req.auth.user.id)
        .eq('fin', fahrzeug.fin)
        .maybeSingle();
      if (dupeFehler) {
        if (istSchemaFehler(dupeFehler)) return res.status(503).json({ fehler: datenbankHinweis() });
        return res.status(500).json({ fehler: 'Das Fahrzeug konnte nicht gespeichert werden.' });
      }
      if (vorhanden) {
        logInfo(vorgangsId, 'Speichern übersprungen | FIN bereits vorhanden');
        return res.json({ ok: true, vorhanden: true, fahrzeug: { id: vorhanden.id } });
      }
    }

    const { data, error } = await supabaseAdmin
      .from('vehicles')
      .insert(fahrzeug)
      .select('id, fin, hsn, tsn, make, model, variant, first_registration, fuel_type, engine_power, engine_displacement')
      .single();
    if (error) {
      if (istSchemaFehler(error)) return res.status(503).json({ fehler: datenbankHinweis() });
      logAuthErr(vorgangsId, `Fahrzeug speichern Fehler: ${String(error.message || 'unbekannt')}`);
      return res.status(500).json({ fehler: 'Das Fahrzeug konnte nicht gespeichert werden.' });
    }

    logInfo(vorgangsId, `Fahrzeug gespeichert | id=${data.id}`);
    res.json({ ok: true, vorhanden: false, fahrzeug: { id: data.id } });
  } catch (err) {
    logAuthErr(vorgangsId, `Fahrzeug speichern Fehler: ${String(err?.message || 'unbekannt')}`);
    res.status(500).json({ fehler: 'Das Fahrzeug konnte nicht gespeichert werden.' });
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
   Routen: Katalog-Testmodus (schrittweise)

   Jeder Schritt wird ausschließlich durch einen ausdrücklichen
   Nutzerklick ausgelöst. Upload, OCR-Bestätigung, Seitenladen,
   Texteingabe und Rendern lösen KEINE Katalogabfrage aus.
   Die Routen sind durch einen serverseitigen Testzugang geschützt.
   ============================================================ */

// Statusabfrage ohne jeden Anbieteraufruf (liest nur die lokale Konfiguration).
app.get('/api/katalog/status', (req, res) => {
  res.json({
    provider: 'autopartsapi',
    enabled: AUTOPARTS.enabled,
    konfiguriert: Boolean(AUTOPARTS.key),
    zugangErforderlich: true,
    zugangKonfiguriert: Boolean(KATALOG_ZUGANG.user && KATALOG_ZUGANG.pass),
    maxCallsPerSearch: AUTOPARTS.maxCallsPerSearch,
    langId: AUTOPARTS.langId,
    countryId: AUTOPARTS.countryId,
    hinweis: 'Der lokale Zähler ist NICHT das verbindliche Restkontingent des Anbieterkontos.',
  });
});

// Reicht einen Client-Abbruch an den laufenden Anbieteraufruf weiter.
// Nach einem Abbruch werden keine Folgeschritte mehr gestartet.
function katalogAbbruch(res, vorgangsId) {
  const ctrl = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) {
      logErr(vorgangsId, 'Katalog: Verbindung durch den Client beendet – laufender Aufruf wird abgebrochen');
      ctrl.abort(new Error('abgebrochen'));
    }
  });
  return ctrl.signal;
}

// Gemeinsame Vorprüfung: Schalter und Schlüssel. Antwortet selbst bei Problemen.
function katalogBereit(res, vorgangsId) {
  if (!AUTOPARTS.enabled) {
    logErr(vorgangsId, 'Katalog abgelehnt | AUTOPARTS_ENABLED=false');
    res.status(503).json(katalogAntwort({ status: 'not_configured', stage: 'modus', error: 'Katalog-Testmodus ist deaktiviert (AUTOPARTS_ENABLED=false).' }));
    return false;
  }
  if (!AUTOPARTS.key) {
    logErr(vorgangsId, 'Katalog abgelehnt | kein API-Schlüssel konfiguriert');
    res.status(503).json(katalogAntwort({ status: 'not_configured', stage: 'modus', error: 'Kein AutoPartsAPI-Schlüssel konfiguriert (AUTOPARTS_API_KEY).' }));
    return false;
  }
  return true;
}

// A) FIN → Katalogfahrzeug (genau ein VIN-Aufruf, erzeugt die Sitzung)
app.post('/api/katalog/vehicle', katalogZugang, async (req, res) => {
  const vorgangsId = neueVorgangsId();
  const start = Date.now();
  if (!katalogBereit(res, vorgangsId)) return;
  const signal = katalogAbbruch(res, vorgangsId);

  const fin = normalisiereVin(req.body?.fin);
  if (!fin) {
    // Ungültige FIN verbraucht bewusst keinen Aufruf.
    logErr(vorgangsId, 'Katalog /vehicle abgelehnt | ungültige FIN – kein Aufruf verbraucht');
    return res.status(400).json(katalogAntwort({
      status: 'clarification_required',
      stage: 'vehicle',
      error: 'Die FIN ist ungültig. Erforderlich: genau 17 Zeichen aus A–H, J–N, P, R–Z und 0–9.',
    }));
  }

  const sitzung = neueKatalogSitzung();
  logInfo(vorgangsId, `Katalog /vehicle Start | sitzung=${sitzung.id} zaehler=0/${AUTOPARTS.maxCallsPerSearch}`);
  const erg = await katalogTransport({
    sitzung,
    endpointId: 'vin-check',
    pfad: `/api/vin/tecdoc-vin-check/${encodeURIComponent(fin)}`,
    signal,
    vorgangsId,
  });
  const basis = { stage: 'vehicle', ...sitzungStatus(sitzung) };

  if (!erg.ok) {
    logErr(vorgangsId, `Katalog /vehicle Ende | dauer=${Date.now() - start}ms status=${erg.status} zaehler=${basis.callsUsed}/${AUTOPARTS.maxCallsPerSearch}`);
    return res.json(katalogAntwort({ ...basis, status: erg.status, error: erg.error }));
  }

  const fahrzeug = extrahiereFahrzeug(erg.json, fin);
  if (fahrzeug.vehicleIdMehrdeutig) {
    // Keine stillschweigende Auswahl unter mehreren Fahrzeugvarianten.
    logErr(vorgangsId, `Katalog /vehicle mapping_required | ${fahrzeug.vehicleIdAnzahl} unterschiedliche vehicleId-Werte dauer=${Date.now() - start}ms`);
    return res.json(katalogAntwort({
      ...basis,
      status: 'mapping_required',
      error: 'Der Anbieter liefert mehrere unterschiedliche vehicleId-Werte. Es wurde KEINE Variante automatisch gewählt – bitte manuell prüfen. Es wurden KEINE Folgeabfragen ausgeführt.',
      warnings: ['Mehrere Fahrzeugvarianten erkannt – keine automatische Auswahl.'],
      data: { testId: sitzung.id, fin, diagnose: katalogDiagnose(erg.json) },
    }));
  }
  if (!fahrzeug.vehicleId) {
    logErr(vorgangsId, `Katalog /vehicle mapping_required | vehicleId nicht eindeutig belegt dauer=${Date.now() - start}ms`);
    return res.json(katalogAntwort({
      ...basis,
      status: 'mapping_required',
      error: 'Es konnte keine eindeutig belegte vehicleId abgeleitet werden. Es wurden KEINE Folgeabfragen ausgeführt.',
      warnings: ['Die Feldzuordnung der Anbieterantwort ist ungeklärt – kein Feld „vehicleId“/„vehicle_id“ gefunden.'],
      data: { testId: sitzung.id, fin, diagnose: katalogDiagnose(erg.json) },
    }));
  }

  sitzung.fahrzeug = fahrzeug;
  logInfo(vorgangsId, `Katalog /vehicle ok | dauer=${Date.now() - start}ms zaehler=${basis.callsUsed}/${AUTOPARTS.maxCallsPerSearch} hersteller=${fahrzeug.hersteller ? 'ja' : 'nein'} modell=${fahrzeug.modell ? 'ja' : 'nein'}`);
  res.json(katalogAntwort({ ...basis, status: 'ok', data: { testId: sitzung.id, fin, fahrzeug } }));
});

// B) Katalogfahrzeug → Teilegruppen
app.post('/api/katalog/groups', katalogZugang, async (req, res) => {
  const vorgangsId = neueVorgangsId();
  const start = Date.now();
  if (!katalogBereit(res, vorgangsId)) return;
  const signal = katalogAbbruch(res, vorgangsId);

  const sitzung = holeKatalogSitzung(req.body?.testId);
  if (!sitzung) {
    logErr(vorgangsId, 'Katalog /groups abgelehnt | unbekannte oder abgelaufene Sitzung');
    return res.status(409).json(katalogAntwort({ status: 'clarification_required', stage: 'groups', error: 'Keine gültige Katalogsitzung. Bitte zuerst „Fahrzeug im Katalog suchen“ starten.' }));
  }
  if (!sitzung.fahrzeug?.vehicleId) {
    logErr(vorgangsId, 'Katalog /groups abgelehnt | kein bestätigtes Katalogfahrzeug');
    return res.status(409).json(katalogAntwort({ ...sitzungStatus(sitzung), status: 'clarification_required', stage: 'groups', error: 'In dieser Sitzung ist kein bestätigtes Katalogfahrzeug vorhanden.' }));
  }

  const vehicleId = sitzung.fahrzeug.vehicleId;
  const pfad = `/api/category/type-id/${AUTOPARTS.pkwTypeId}/products-groups-variant-2/${encodeURIComponent(vehicleId)}/lang-id/${encodeURIComponent(AUTOPARTS.langId)}`;
  logInfo(vorgangsId, `Katalog /groups Start | sitzung=${sitzung.id} zaehler=${sitzung.verwendet}/${AUTOPARTS.maxCallsPerSearch}`);
  const erg = await katalogTransport({ sitzung, endpointId: 'groups', pfad, signal, vorgangsId });
  const basis = { stage: 'groups', ...sitzungStatus(sitzung) };

  if (!erg.ok) {
    logErr(vorgangsId, `Katalog /groups Ende | dauer=${Date.now() - start}ms status=${erg.status} zaehler=${basis.callsUsed}/${AUTOPARTS.maxCallsPerSearch}`);
    return res.json(katalogAntwort({ ...basis, status: erg.status, error: erg.error }));
  }
  const norm = normalisiereGruppen(erg.json);
  if (!norm || !norm.gruppen.length) {
    logErr(vorgangsId, `Katalog /groups schema_unrecognized | dauer=${Date.now() - start}ms`);
    return res.json(katalogAntwort({
      ...basis,
      status: 'schema_unrecognized',
      error: 'Die Teilegruppen-Antwort konnte nicht zugeordnet werden. Es wurden KEINE Folgeabfragen ausgeführt.',
      warnings: ['Unbekannte Antwortstruktur – Schema-Diagnose siehe data.diagnose.'],
      data: { testId: sitzung.id, diagnose: katalogDiagnose(erg.json) },
    }));
  }
  logInfo(vorgangsId, `Katalog /groups ok | dauer=${Date.now() - start}ms gruppen=${norm.gruppen.length} zaehler=${basis.callsUsed}/${AUTOPARTS.maxCallsPerSearch}`);
  res.json(katalogAntwort({ ...basis, status: 'ok', warnings: norm.warnings, data: { testId: sitzung.id, gruppen: norm.gruppen } }));
});

// C) Fahrzeug + Blattkategorie → Artikel (nur angeforderte Seite)
app.post('/api/katalog/articles', katalogZugang, async (req, res) => {
  const vorgangsId = neueVorgangsId();
  const start = Date.now();
  if (!katalogBereit(res, vorgangsId)) return;
  const signal = katalogAbbruch(res, vorgangsId);

  const sitzung = holeKatalogSitzung(req.body?.testId);
  if (!sitzung || !sitzung.fahrzeug?.vehicleId) {
    logErr(vorgangsId, 'Katalog /articles abgelehnt | keine gültige Sitzung/kein Fahrzeug');
    return res.status(409).json(katalogAntwort({ status: 'clarification_required', stage: 'articles', error: 'Keine gültige Katalogsitzung mit bestätigtem Fahrzeug. Bitte zuerst „Fahrzeug im Katalog suchen“ starten.' }));
  }
  const categoryId = idText(req.body?.categoryId);
  if (!categoryId) {
    logErr(vorgangsId, 'Katalog /articles abgelehnt | keine Kategorie');
    return res.status(400).json(katalogAntwort({ ...sitzungStatus(sitzung), status: 'clarification_required', stage: 'articles', error: 'Bitte zuerst eine Blattkategorie wählen.' }));
  }
  const page = Math.max(1, Math.floor(Number(req.body?.page) || 1));

  const vehicleId = sitzung.fahrzeug.vehicleId;
  const pfad = `/api/articles/list/type-id/${AUTOPARTS.pkwTypeId}/vehicle-id/${encodeURIComponent(vehicleId)}/category-id/${encodeURIComponent(categoryId)}/lang-id/${encodeURIComponent(AUTOPARTS.langId)}?page=${page}&perPage=100`;
  logInfo(vorgangsId, `Katalog /articles Start | sitzung=${sitzung.id} seite=${page} zaehler=${sitzung.verwendet}/${AUTOPARTS.maxCallsPerSearch}`);
  const erg = await katalogTransport({ sitzung, endpointId: `articles-p${page}`, pfad, signal, vorgangsId });
  const basis = { stage: 'articles', ...sitzungStatus(sitzung) };

  if (!erg.ok) {
    logErr(vorgangsId, `Katalog /articles Ende | dauer=${Date.now() - start}ms status=${erg.status} zaehler=${basis.callsUsed}/${AUTOPARTS.maxCallsPerSearch}`);
    return res.json(katalogAntwort({ ...basis, status: erg.status, error: erg.error }));
  }
  const norm = normalisiereArtikel(erg.json);
  if (!norm || !norm.artikel.length) {
    logErr(vorgangsId, `Katalog /articles schema_unrecognized | dauer=${Date.now() - start}ms`);
    return res.json(katalogAntwort({
      ...basis,
      status: 'schema_unrecognized',
      error: 'Die Artikel-Antwort konnte nicht zugeordnet werden. Es wurden KEINE Folgeabfragen ausgeführt.',
      warnings: ['Unbekannte Antwortstruktur – Schema-Diagnose siehe data.diagnose.'],
      data: { testId: sitzung.id, diagnose: katalogDiagnose(erg.json) },
    }));
  }

  // Artikel für die Folgeschritte im Sitzungsspeicher halten
  // (productId/supplierId stammen dadurch ausschließlich aus geladenen Daten).
  for (const a of norm.artikel) {
    if (a.articleId) sitzung.artikel.set(a.articleId, a);
  }

  const warnings = [...norm.warnings];
  warnings.push('Es wurde nur die angeforderte Seite geladen – die Liste kann unvollständig sein. Keine Vollständigkeits- oder Eindeutigkeitsaussage aus dieser Seite.');
  const unvollstaendig = norm.artikel.length >= 100;
  logInfo(vorgangsId, `Katalog /articles ok | dauer=${Date.now() - start}ms artikel=${norm.artikel.length} seite=${page} zaehler=${basis.callsUsed}/${AUTOPARTS.maxCallsPerSearch}`);
  res.json(katalogAntwort({
    ...basis,
    status: 'ok',
    warnings,
    data: {
      testId: sitzung.id,
      categoryId,
      seite: { page, perPage: 100, anzahl: norm.artikel.length, unvollstaendig },
      artikel: norm.artikel,
    },
  }));
});

// D) Fahrzeugbezogene Kriterien. productId/supplierId ausschließlich aus dem
//    in dieser Sitzung geladenen, gewählten Artikel – nicht vom Client.
app.post('/api/katalog/criteria/vehicle', katalogZugang, async (req, res) => {
  const vorgangsId = neueVorgangsId();
  const start = Date.now();
  if (!katalogBereit(res, vorgangsId)) return;
  const signal = katalogAbbruch(res, vorgangsId);

  const sitzung = holeKatalogSitzung(req.body?.testId);
  if (!sitzung || !sitzung.fahrzeug?.vehicleId) {
    return res.status(409).json(katalogAntwort({ status: 'clarification_required', stage: 'criteria_vehicle', error: 'Keine gültige Katalogsitzung mit bestätigtem Fahrzeug.' }));
  }
  const artikelId = idText(req.body?.articleId);
  const artikel = artikelId ? sitzung.artikel.get(artikelId) : null;
  if (!artikel) {
    logErr(vorgangsId, 'Katalog /criteria/vehicle abgelehnt | Artikel nicht in dieser Sitzung geladen');
    return res.status(409).json(katalogAntwort({ ...sitzungStatus(sitzung), status: 'clarification_required', stage: 'criteria_vehicle', error: 'Der Artikel wurde in dieser Sitzung nicht geladen. Bitte zuerst die Artikel laden und einen Artikel wählen.' }));
  }
  if (!artikel.productId || !artikel.supplierId) {
    logErr(vorgangsId, 'Katalog /criteria/vehicle mapping_required | productId/supplierId fehlt');
    return res.json(katalogAntwort({
      ...sitzungStatus(sitzung),
      status: 'mapping_required',
      stage: 'criteria_vehicle',
      error: 'Für diesen Artikel sind productId und/oder supplierId nicht belegt. Es wurden KEINE Folgeabfragen ausgeführt.',
      warnings: ['productId/supplierId konnten nicht aus der Artikelantwort abgeleitet werden.'],
    }));
  }

  const vehicleId = sitzung.fahrzeug.vehicleId;
  const pfad = `/api/articles/selection-of-the-criteria-for-articles-and-vehicle/type-id/${AUTOPARTS.pkwTypeId}/product-id/${encodeURIComponent(artikel.productId)}/vehicle-id/${encodeURIComponent(vehicleId)}/supplier-id/${encodeURIComponent(artikel.supplierId)}/lang-id/${encodeURIComponent(AUTOPARTS.langId)}/country-filter-id/${encodeURIComponent(AUTOPARTS.countryId)}?page=1&perPage=100`;
  logInfo(vorgangsId, `Katalog /criteria/vehicle Start | sitzung=${sitzung.id} zaehler=${sitzung.verwendet}/${AUTOPARTS.maxCallsPerSearch}`);
  const erg = await katalogTransport({ sitzung, endpointId: 'criteria-vehicle', pfad, signal, vorgangsId });
  const basis = { stage: 'criteria_vehicle', ...sitzungStatus(sitzung) };

  if (!erg.ok) {
    logErr(vorgangsId, `Katalog /criteria/vehicle Ende | dauer=${Date.now() - start}ms status=${erg.status}`);
    return res.json(katalogAntwort({ ...basis, status: erg.status, error: erg.error }));
  }
  const norm = normalisiereKriterien(erg.json);
  if (!norm) {
    logErr(vorgangsId, `Katalog /criteria/vehicle schema_unrecognized | dauer=${Date.now() - start}ms`);
    return res.json(katalogAntwort({
      ...basis,
      status: 'schema_unrecognized',
      error: 'Die Kriterien-Antwort konnte nicht zugeordnet werden. Es wurden KEINE Folgeabfragen ausgeführt.',
      warnings: ['Unbekannte Antwortstruktur – Schema-Diagnose siehe data.diagnose.'],
      data: { testId: sitzung.id, diagnose: katalogDiagnose(erg.json) },
    }));
  }
  const warnings = [];
  if (!norm.kriterien.length) {
    warnings.push('Leere Kriterienantwort – das ist KEIN positiver Passformnachweis.');
  }
  warnings.push('Eine Antwort kann mehrere Artikel betreffen. Nur eindeutig zuordenbare Kriterien wurden übernommen.');
  logInfo(vorgangsId, `Katalog /criteria/vehicle ok | dauer=${Date.now() - start}ms kriterien=${norm.kriterien.length}`);
  res.json(katalogAntwort({
    ...basis,
    status: 'ok',
    warnings,
    data: { testId: sitzung.id, articleId: artikelId, kriterien: norm.kriterien, kein_passformnachweis: !norm.kriterien.length },
  }));
});

// E) Artikelspezifische Merkmale
app.post('/api/katalog/criteria/article', katalogZugang, async (req, res) => {
  const vorgangsId = neueVorgangsId();
  const start = Date.now();
  if (!katalogBereit(res, vorgangsId)) return;
  const signal = katalogAbbruch(res, vorgangsId);

  const sitzung = holeKatalogSitzung(req.body?.testId);
  const artikelId = idText(req.body?.articleId);
  if (!sitzung) {
    return res.status(409).json(katalogAntwort({ status: 'clarification_required', stage: 'criteria_article', error: 'Keine gültige Katalogsitzung.' }));
  }
  if (!artikelId || !sitzung.artikel.has(artikelId)) {
    logErr(vorgangsId, 'Katalog /criteria/article abgelehnt | Artikel nicht in dieser Sitzung geladen');
    return res.status(409).json(katalogAntwort({ ...sitzungStatus(sitzung), status: 'clarification_required', stage: 'criteria_article', error: 'Der Artikel wurde in dieser Sitzung nicht geladen. Bitte zuerst die Artikel laden und einen Artikel wählen.' }));
  }

  const pfad = `/api/articles/selection-of-all-specifications-criterias-for-the-article/article-id/${encodeURIComponent(artikelId)}/lang-id/${encodeURIComponent(AUTOPARTS.langId)}/country-filter-id/${encodeURIComponent(AUTOPARTS.countryId)}?page=1&perPage=100`;
  logInfo(vorgangsId, `Katalog /criteria/article Start | sitzung=${sitzung.id} zaehler=${sitzung.verwendet}/${AUTOPARTS.maxCallsPerSearch}`);
  const erg = await katalogTransport({ sitzung, endpointId: 'criteria-article', pfad, signal, vorgangsId });
  const basis = { stage: 'criteria_article', ...sitzungStatus(sitzung) };

  if (!erg.ok) {
    logErr(vorgangsId, `Katalog /criteria/article Ende | dauer=${Date.now() - start}ms status=${erg.status}`);
    return res.json(katalogAntwort({ ...basis, status: erg.status, error: erg.error }));
  }
  const norm = normalisiereKriterien(erg.json);
  if (!norm) {
    logErr(vorgangsId, `Katalog /criteria/article schema_unrecognized | dauer=${Date.now() - start}ms`);
    return res.json(katalogAntwort({
      ...basis,
      status: 'schema_unrecognized',
      error: 'Die Merkmals-Antwort konnte nicht zugeordnet werden. Es wurden KEINE Folgeabfragen ausgeführt.',
      warnings: ['Unbekannte Antwortstruktur – Schema-Diagnose siehe data.diagnose.'],
      data: { testId: sitzung.id, diagnose: katalogDiagnose(erg.json) },
    }));
  }
  const warnings = [];
  if (!norm.kriterien.length) warnings.push('Leere Merkmalsantwort – das ist KEIN positiver Passformnachweis.');
  warnings.push('Einschränkungen (Bauzeit, FIN-Bereich, Motor, Getriebe, Hersteller) bleiben unverändert erhalten.');
  logInfo(vorgangsId, `Katalog /criteria/article ok | dauer=${Date.now() - start}ms kriterien=${norm.kriterien.length}`);
  res.json(katalogAntwort({
    ...basis,
    status: 'ok',
    warnings,
    data: { testId: sitzung.id, articleId: artikelId, kriterien: norm.kriterien, kein_passformnachweis: !norm.kriterien.length },
  }));
});

// F) OE-Querverweise eines gewählten Artikels
app.post('/api/katalog/oe-references', katalogZugang, async (req, res) => {
  const vorgangsId = neueVorgangsId();
  const start = Date.now();
  if (!katalogBereit(res, vorgangsId)) return;
  const signal = katalogAbbruch(res, vorgangsId);

  const sitzung = holeKatalogSitzung(req.body?.testId);
  const artikelId = idText(req.body?.articleId);
  if (!sitzung) {
    return res.status(409).json(katalogAntwort({ status: 'clarification_required', stage: 'oe_references', error: 'Keine gültige Katalogsitzung.' }));
  }
  const artikel = artikelId ? sitzung.artikel.get(artikelId) : null;
  if (!artikel) {
    logErr(vorgangsId, 'Katalog /oe-references abgelehnt | Artikel nicht in dieser Sitzung geladen');
    return res.status(409).json(katalogAntwort({ ...sitzungStatus(sitzung), status: 'clarification_required', stage: 'oe_references', error: 'Der Artikel wurde in dieser Sitzung nicht geladen. Bitte zuerst die Artikel laden und einen Artikel wählen.' }));
  }

  // supplierId nur mitsenden, wenn vorhanden.
  const supplierTeil = artikel.supplierId ? `&supplierId=${encodeURIComponent(artikel.supplierId)}` : '';
  const pfad = `/api/artlookup/search-for-cross-references-through-oem-numbers-by-article-id?articleId=${encodeURIComponent(artikelId)}${supplierTeil}&page=1&perPage=100`;
  logInfo(vorgangsId, `Katalog /oe-references Start | sitzung=${sitzung.id} zaehler=${sitzung.verwendet}/${AUTOPARTS.maxCallsPerSearch}`);
  const erg = await katalogTransport({ sitzung, endpointId: 'oe-references', pfad, signal, vorgangsId });
  const basis = { stage: 'oe_references', ...sitzungStatus(sitzung) };

  if (!erg.ok) {
    logErr(vorgangsId, `Katalog /oe-references Ende | dauer=${Date.now() - start}ms status=${erg.status}`);
    return res.json(katalogAntwort({ ...basis, status: erg.status, error: erg.error }));
  }
  const norm = normalisiereOeReferenzen(erg.json);
  if (!norm) {
    logErr(vorgangsId, `Katalog /oe-references schema_unrecognized | dauer=${Date.now() - start}ms`);
    return res.json(katalogAntwort({
      ...basis,
      status: 'schema_unrecognized',
      error: 'Die Querverweis-Antwort konnte nicht zugeordnet werden. Es wurden KEINE Folgeabfragen ausgeführt.',
      warnings: ['Unbekannte Antwortstruktur – Schema-Diagnose siehe data.diagnose.'],
      data: { testId: sitzung.id, diagnose: katalogDiagnose(erg.json) },
    }));
  }
  logInfo(vorgangsId, `Katalog /oe-references ok | dauer=${Date.now() - start}ms oem_oes=${norm.oem_oes.length} iam=${norm.iam_alternativen.length} unklassifiziert=${norm.unklassifiziert.length}`);
  res.json(katalogAntwort({
    ...basis,
    status: 'ok',
    warnings: norm.warnings,
    data: {
      testId: sitzung.id,
      articleId: artikelId,
      oem_oes: norm.oem_oes,
      iam_alternativen: norm.iam_alternativen,
      unklassifiziert: norm.unklassifiziert,
    },
  }));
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

/* ============================================================
   Aufräumen: Chat-Entwürfe (nicht übergebene Sitzungen)
   ------------------------------------------------------------
   Wird eine Anfrage gestartet, aber nie an das GCP-Team übergeben,
   bleibt eine Chat-Sitzung als Entwurf liegen. Solche Entwürfe werden
   nach DRAFT_TTL_MINUTES (Standard 30) ohne Aktivität automatisch
   entfernt. Die Fremdschlüssel-Kaskade löscht Nachrichten und den
   Anfrage-Entwurf mit; das Fahrzeug des Kunden bleibt im Sortiment.
   ============================================================ */

const ENTWURF_PRUEFUNG_MS = Number(process.env.DRAFT_CLEANUP_INTERVAL_MS || 5 * 60 * 1000);

const entwurfTimer = setInterval(() => {
  raeumeEntwuerfeAuf().catch(() => { /* Fehler werden im Modul protokolliert */ });
}, ENTWURF_PRUEFUNG_MS);
if (typeof entwurfTimer.unref === 'function') entwurfTimer.unref();

// Einmaliger Lauf kurz nach dem Start (erledigt Altbestände).
const entwurfStart = setTimeout(() => {
  raeumeEntwuerfeAuf().catch(() => { /* siehe oben */ });
}, 15 * 1000);
if (typeof entwurfStart.unref === 'function') entwurfStart.unref();

app.listen(PORT, () => {
  console.log(`GCP Teilefinder läuft unter http://localhost:${PORT}`);
});
