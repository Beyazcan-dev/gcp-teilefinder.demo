/**
 * KI-Chat und Teileanfragen (Kunden) sowie Anfragen-Dashboard (Mitarbeiter).
 *
 * Datenmodell (siehe sql/schema.sql, Abschnitt "KI-CHAT"):
 *   chat_sessions  – ein Chat/eine Anfrage zu einem bestätigten Fahrzeug
 *   chat_messages  – Nachrichtenverlauf
 *   part_requests  – strukturierte Teileanfrage (Entwurf bis zur Übergabe)
 *
 * Wichtig:
 * - Die KI recherchiert NICHT. Sie erstellt ausschließlich eine strukturierte
 *   Teileanfrage; Recherche und Freigabe bleiben beim Mitarbeiter.
 * - Zwei Phasen pro Chat (chat_sessions):
 *     "ki"          – vor der Übergabe (keine übergebene part_request): die KI
 *                     klärt den Bedarf und antwortet automatisch.
 *     "mitarbeiter" – nach der Übergabe (details.submitted = true): die KI
 *                     antwortet NICHT mehr; nur der übernehmende Mitarbeiter
 *                     schreibt (siehe assignedStaffId / staff_id).
 * - "Übergeben" heißt: part_requests.details.submitted = true. Entwürfe
 *   (submitted = false) erscheinen NICHT im Mitarbeiter-Dashboard.
 * - Statusänderungen dürfen laut DB-Trigger nur Mitarbeiter (oder die
 *   Service-Role des Servers) ausführen. Für Statusänderungen im Namen eines
 *   Nutzers wird ein Client im Namen des angemeldeten Mitarbeiters verwendet
 *   (siehe clientFuerBenutzer) – so gelten RLS und Trigger korrekt.
 */

import express from 'express';
import {
  supabaseAdmin,
  supabaseKonfiguriert,
  clientFuerBenutzer,
  ROLLEN,
  logAuthErr,
  authVorgangsId,
} from './supabase.js';
import { authentifiziere, nurApi, istSchemaFehler, datenbankHinweis } from './auth.js';
import { erzeugeTeileAnalyse, geminiKonfiguriert } from './gemini.js';
import {
  benachrichtigeKunde,
  benachrichtigeMitarbeiter,
  benachrichtigeAlleMitarbeiter,
} from './push.js';

export const chatRouter = express.Router();

const CUSTOMER = [authentifiziere, nurApi(ROLLEN.CUSTOMER)];
const STAFF = [authentifiziere, nurApi(ROLLEN.STAFF)];

const STATUSWERTE = ['neu', 'wartet_auf_mitarbeiter', 'in_bearbeitung', 'wartet_auf_kunde', 'abgeschlossen', 'abgebrochen'];
const STATUS_GESCHLOSSEN = ['abgeschlossen', 'abgebrochen'];
const MAX_NACHRICHT = 2000;

// Entwürfe (Sitzungen ohne übergebene Teileanfrage) werden nach dieser Zeit
// ohne Aktivität automatisch entfernt. Das Fahrzeug des Kunden bleibt erhalten.
const ENTWURF_TTL_MINUTEN = Number(process.env.DRAFT_TTL_MINUTES || 30);

/* ---------- Hilfen -------------------------------------------------------- */

function text(v) {
  return (v === undefined || v === null) ? '' : String(v).trim();
}

function istUebergeben(anfrage) {
  return Boolean(anfrage && anfrage.details && anfrage.details.submitted === true);
}

function baueTitel(fahrzeug) {
  const f = fahrzeug || {};
  const basis = [text(f.make), text(f.model)].filter(Boolean).join(' ');
  let titel = basis || 'Fahrzeug';
  if (text(f.variant)) titel += ' – ' + text(f.variant);
  if (!basis && !text(f.variant)) {
    if (f.hsn || f.tsn) titel = 'Fahrzeug (HSN/TSN ' + [text(f.hsn), text(f.tsn)].filter(Boolean).join('/') + ')';
  }
  return titel;
}

function fahrzeugKontext(fahrzeug) {
  const f = fahrzeug || {};
  return {
    fin: text(f.fin),
    hsn: text(f.hsn),
    tsn: text(f.tsn),
    make: text(f.make),
    model: text(f.model),
    variant: text(f.variant),
    year: f.first_registration ? String(new Date(f.first_registration).getFullYear()) : '',
  };
}

function fahrzeugAusZeile(row) {
  if (!row) return null;
  return {
    id: row.id,
    titel: baueTitel(row),
    fin: row.fin || '',
    hsn: row.hsn || '',
    tsn: row.tsn || '',
    make: row.make || '',
    model: row.model || '',
    variant: row.variant || '',
    first_registration: row.first_registration || null,
    erstellt: row.created_at || null,
  };
}

async function ladeNachrichten(sessionId) {
  const { data } = await supabaseAdmin
    .from('chat_messages')
    .select('id, sender_role, sender_id, content, created_at, read_by_customer, read_by_staff')
    .eq('chat_session_id', sessionId)
    .order('created_at', { ascending: true });
  return data || [];
}

// Letzte Nachricht je Sitzung (für die Vorschau in der Chatliste).
async function letzteNachrichtenProSession(sessionIds) {
  const karte = new Map();
  if (!Array.isArray(sessionIds) || sessionIds.length === 0) return karte;
  const { data } = await supabaseAdmin
    .from('chat_messages')
    .select('chat_session_id, sender_role, content, created_at')
    .in('chat_session_id', sessionIds)
    .order('created_at', { ascending: false });
  for (const m of data || []) {
    if (!karte.has(m.chat_session_id)) {
      karte.set(m.chat_session_id, { rolle: m.sender_role, text: m.content, zeit: m.created_at });
    }
  }
  return karte;
}

async function ladeSessionsAnfragen(sessionIds) {
  if (!sessionIds.length) return [];
  const { data, error } = await supabaseAdmin
    .from('part_requests')
    .select('id, chat_session_id, customer_id, vehicle_id, staff_id, status, category, position, side, quantity, customer_note, details, accepted_at, completed_at, created_at, updated_at')
    .in('chat_session_id', sessionIds);
  if (error) logAuthErr('-', `Teilanfragen konnten nicht geladen werden | code=${error.code || 'n/a'}`);
  return data || [];
}

// Sitzung mit allen Teilanfragen laden (Eigentümerprüfung erfolgt außerhalb).
async function ladeSessionMitAnfragen(sessionId) {
  const { data: session } = await supabaseAdmin
    .from('chat_sessions')
    .select('id, customer_id, vehicle_id, staff_id, title, status, staff_joined_at, ai_phase_ended_at, last_message_at, created_at, updated_at')
    .eq('id', sessionId)
    .maybeSingle();
  if (!session) return null;
  const anfragen = await ladeSessionsAnfragen([session.id]);
  return { session, anfragen };
}

function letzteUebergebene(anfragen) {
  return (anfragen || [])
    .filter(istUebergeben)
    .sort((a, b) => new Date(b.updated_at || b.created_at) - new Date(a.updated_at || a.created_at))[0] || null;
}

function entwurfOf(anfragen) {
  return (anfragen || []).find((a) => !istUebergeben(a)) || null;
}

// Ist der Chat insgesamt geschlossen (nur noch lesbar)?
function istGeschlossen(status) {
  return STATUS_GESCHLOSSEN.includes(status);
}

// Chatweiter Status: die Sitzung führt den Status; die übergebene Anfrage
// spiegelt ihn. Ohne übergebene Anfrage (KI-Phase) gilt "neu".
function chatStatus(session, anfragen) {
  const uebergeben = letzteUebergebene(anfragen);
  const eigener = session?.status || '';
  if (eigener && eigener !== 'neu') return eigener;
  if (uebergeben && uebergeben.status) return uebergeben.status;
  return eigener || 'neu';
}

// Phase: "ki" solange keine Anfrage übergeben wurde, sonst "mitarbeiter".
function chatPhase(session, anfragen) {
  if (session?.ai_phase_ended_at) return 'mitarbeiter';
  return letzteUebergebene(anfragen) ? 'mitarbeiter' : 'ki';
}

// Für den Kunden ist der Chat nur noch lesbar, wenn er geschlossen ist.
function istSchreibgeschuetzt(session, anfragen) {
  return istGeschlossen(chatStatus(session, anfragen));
}

// updated_at der Sitzung pflegen (löst set_updated_at aus; Status bleibt gleich).
async function beruehreSession(session) {
  await supabaseAdmin
    .from('chat_sessions')
    .update({ title: session.title || '', last_message_at: new Date().toISOString() })
    .eq('id', session.id);
}

/**
 * Entwürfe aufräumen: Sitzungen ohne übergebene Teileanfrage, die seit
 * ENTWURF_TTL_MINUTEN keine Aktivität mehr hatten, werden gelöscht.
 * Über die Fremdschlüssel-Kaskade verschwinden Nachrichten und Anfrage-
 * entwürfe mit; das Fahrzeug des Kunden bleibt unberührt.
 */
export async function raeumeEntwuerfeAuf() {
  if (!supabaseKonfiguriert) return { entfernt: 0 };
  const grenze = new Date(Date.now() - ENTWURF_TTL_MINUTEN * 60 * 1000).toISOString();

  const { data: kandidaten, error } = await supabaseAdmin
    .from('chat_sessions')
    .select('id')
    .lt('updated_at', grenze)
    .limit(1000);
  if (error || !kandidaten || kandidaten.length === 0) return { entfernt: 0 };

  const ids = kandidaten.map((s) => s.id);
  const behalten = new Set();
  const { data: anfragen } = await supabaseAdmin
    .from('part_requests')
    .select('chat_session_id, details')
    .in('chat_session_id', ids);
  for (const a of anfragen || []) {
    if (a.details && a.details.submitted === true) behalten.add(a.chat_session_id);
  }

  const entfernen = ids.filter((id) => !behalten.has(id));
  if (entfernen.length === 0) return { entfernt: 0 };

  const { error: loeschFehler } = await supabaseAdmin
    .from('chat_sessions')
    .delete()
    .in('id', entfernen);
  if (loeschFehler) {
    logAuthErr('-', `Entwurf-Aufräumen fehlgeschlagen | code=${loeschFehler.code || 'n/a'}`);
    return { entfernt: 0 };
  }
  return { entfernt: entfernen.length };
}

// Nachricht speichern (Service-Role; Berechtigungen werden serverseitig geprüft).
// Die schreibende Seite gilt sofort als gelesen, die Gegenseite nicht.
async function speichereNachricht(sessionId, rolle, inhalt, senderId) {
  const zeile = {
    chat_session_id: sessionId,
    sender_role: rolle,
    content: inhalt,
    read_by_customer: rolle === 'customer',
    read_by_staff: rolle === 'staff',
  };
  if (senderId) zeile.sender_id = senderId;
  return supabaseAdmin.from('chat_messages').insert(zeile);
}

// Ungelesene Nachrichten je Session zählen (seite = 'customer' | 'staff').
// Kunde zählt ungelesene KI-/Mitarbeiter-Nachrichten, Mitarbeiter die des Kunden.
async function zaehleUngelesen(sessionIds, seite) {
  const zaehler = new Map();
  if (!Array.isArray(sessionIds) || sessionIds.length === 0) return zaehler;
  const spalte = seite === 'staff' ? 'read_by_staff' : 'read_by_customer';
  const rollen = seite === 'staff' ? ['customer'] : ['assistant', 'staff'];
  const { data } = await supabaseAdmin
    .from('chat_messages')
    .select('chat_session_id')
    .in('chat_session_id', sessionIds)
    .in('sender_role', rollen)
    .eq(spalte, false);
  for (const m of data || []) {
    zaehler.set(m.chat_session_id, (zaehler.get(m.chat_session_id) || 0) + 1);
  }
  return zaehler;
}

// Sitzungsstatus + Zeitstempel setzen (Service-Role erlaubt Statuswechsel).
async function setzeSessionStatus(sessionId, status, extra) {
  return supabaseAdmin
    .from('chat_sessions')
    .update({ status, last_message_at: new Date().toISOString(), ...(extra || {}) })
    .eq('id', sessionId);
}

// Status der übergebenen Anfrage mit der Sitzung synchron halten.
async function setzeAnfrageStatus(anfrageId, status, extra) {
  return supabaseAdmin
    .from('part_requests')
    .update({ status, ...(extra || {}) })
    .eq('id', anfrageId);
}

// Nachrichten als gelesen markieren (kunden- oder mitarbeiterseitig).
async function markiereGelesen(sessionId, seite, rollen) {
  const spalte = seite === 'staff' ? 'read_by_staff' : 'read_by_customer';
  let abfrage = supabaseAdmin
    .from('chat_messages')
    .update({ [spalte]: true })
    .eq('chat_session_id', sessionId)
    .eq(spalte, false);
  if (Array.isArray(rollen) && rollen.length) abfrage = abfrage.in('sender_role', rollen);
  return abfrage;
}

/* ---------- Kunden: Fahrzeuge --------------------------------------------- */

// Eigene Fahrzeuge des Kunden (für die Fahrzeugauswahl im Chat).
chatRouter.get('/api/customer/vehicles', ...CUSTOMER, async (req, res) => {
  try {
    const { data, error } = await supabaseAdmin
      .from('vehicles')
      .select('id, fin, hsn, tsn, make, model, variant, first_registration, fuel_type, engine_power, engine_displacement, created_at')
      .eq('customer_id', req.auth.user.id)
      .order('created_at', { ascending: false });
    if (error) {
      if (istSchemaFehler(error)) return res.status(503).json({ fehler: datenbankHinweis() });
      return res.status(500).json({ fehler: 'Fahrzeuge konnten nicht geladen werden.' });
    }

    // Anzahl übergebener Anfragen je Fahrzeug (optional, nur zur Anzeige).
    const zaehler = new Map();
    const { data: anfragen } = await supabaseAdmin
      .from('part_requests')
      .select('vehicle_id, details')
      .eq('customer_id', req.auth.user.id);
    for (const a of anfragen || []) {
      if (!a.details || a.details.submitted !== true) continue;
      zaehler.set(a.vehicle_id, (zaehler.get(a.vehicle_id) || 0) + 1);
    }

    res.json({
      fahrzeuge: (data || []).map((zeile) => {
        const f = fahrzeugAusZeile(zeile);
        return { ...f, anfragen: zaehler.get(f.id) || 0 };
      }),
    });
  } catch (err) {
    logAuthErr('-', `Kundenfahrzeuge Fehler: ${String(err?.message || 'unbekannt')}`);
    res.status(500).json({ fehler: 'Fahrzeuge konnten nicht geladen werden.' });
  }
});

/* ---------- Kunden: Chats ------------------------------------------------- */

// Chat starten (für ein bestätigtes Fahrzeug des Kunden).
chatRouter.post('/api/chats/start', ...CUSTOMER, async (req, res) => {
  try {
    if (!supabaseKonfiguriert) return res.status(503).json({ fehler: 'Der Chat ist derzeit nicht verfügbar.' });
    const vehicleId = text(req.body?.vehicleId);
    if (!vehicleId) return res.status(400).json({ fehler: 'Bitte wähle zuerst ein Fahrzeug aus.' });

    const { data: fahrzeug, error } = await supabaseAdmin
      .from('vehicles')
      .select('id, fin, hsn, tsn, make, model, variant, first_registration')
      .eq('id', vehicleId)
      .eq('customer_id', req.auth.user.id)
      .maybeSingle();
    if (error) {
      if (istSchemaFehler(error)) return res.status(503).json({ fehler: datenbankHinweis() });
      return res.status(500).json({ fehler: 'Chat konnte nicht gestartet werden.' });
    }
    if (!fahrzeug) return res.status(404).json({ fehler: 'Fahrzeug nicht gefunden.' });

    // Läuft für dieses Fahrzeug bereits ein offener Entwurf (noch nicht
    // übergeben), wird dieser fortgesetzt statt einen zweiten Chat anzulegen.
    const { data: offene } = await supabaseAdmin
      .from('chat_sessions')
      .select('id, title, status')
      .eq('customer_id', req.auth.user.id)
      .eq('vehicle_id', fahrzeug.id)
      .order('updated_at', { ascending: false })
      .limit(20);
    if (offene && offene.length) {
      const offeneIds = offene.map((s) => s.id);
      const { data: prs } = await supabaseAdmin
        .from('part_requests')
        .select('chat_session_id, details')
        .in('chat_session_id', offeneIds);
      const uebergeben = new Set(
        (prs || []).filter((a) => a.details && a.details.submitted === true).map((a) => a.chat_session_id)
      );
      const entwurf = offene.find((s) => !uebergeben.has(s.id) && !STATUS_GESCHLOSSEN.includes(s.status));
      if (entwurf) {
        await beruehreSession(entwurf);
        return res.json({
          ok: true,
          fortgesetzt: true,
          chat: { id: entwurf.id, titel: entwurf.title, status: entwurf.status },
        });
      }
    }

    const titel = baueTitel(fahrzeug);
    const { data: session, error: fehlerSession } = await supabaseAdmin
      .from('chat_sessions')
      .insert({ customer_id: req.auth.user.id, vehicle_id: fahrzeug.id, title: titel, status: 'neu' })
      .select('id, title, status, created_at, updated_at')
      .single();
    if (fehlerSession) {
      if (istSchemaFehler(fehlerSession)) return res.status(503).json({ fehler: datenbankHinweis() });
      return res.status(500).json({ fehler: 'Chat konnte nicht gestartet werden.' });
    }

    await speichereNachricht(
      session.id,
      'assistant',
      'Hallo! Ich helfe dir bei deiner Teileanfrage für dein Fahrzeug. ' +
        'Beschreibe einfach, welches Teil du brauchst – zum Beispiel „Bremse vorne“.'
    );
    await beruehreSession(session);

    res.json({ ok: true, chat: { id: session.id, titel: session.title, status: session.status } });
  } catch (err) {
    logAuthErr('-', `Chat-Start Fehler: ${String(err?.message || 'unbekannt')}`);
    res.status(500).json({ fehler: 'Chat konnte nicht gestartet werden.' });
  }
});

// Eigene Chats („Letzte Chats“ / „Meine Anfragen“).
chatRouter.get('/api/chats', ...CUSTOMER, async (req, res) => {
  try {
    const { data: sessions, error } = await supabaseAdmin
      .from('chat_sessions')
      .select('id, title, status, vehicle_id, staff_id, ai_phase_ended_at, last_message_at, created_at, updated_at')
      .eq('customer_id', req.auth.user.id)
      .order('updated_at', { ascending: false })
      .limit(100);
    if (error) {
      if (istSchemaFehler(error)) return res.status(503).json({ fehler: datenbankHinweis() });
      return res.status(500).json({ fehler: 'Chats konnten nicht geladen werden.' });
    }

    const liste = sessions || [];
    const anfragen = await ladeSessionsAnfragen(liste.map((s) => s.id));
    const ungelesen = await zaehleUngelesen(liste.map((s) => s.id), 'customer');
    const letzte = await letzteNachrichtenProSession(liste.map((s) => s.id));

    // Fahrzeuge in einem Aufruf laden.
    const fahrzeugIds = [...new Set(liste.map((s) => s.vehicle_id).filter(Boolean))];
    const fahrzeuge = new Map();
    if (fahrzeugIds.length) {
      const { data: fz } = await supabaseAdmin.from('vehicles').select('*').in('id', fahrzeugIds);
      for (const f of fz || []) fahrzeuge.set(f.id, fahrzeugAusZeile(f));
    }

    const chats = liste.map((s) => {
      const eigene = anfragen.filter((a) => a.chat_session_id === s.id);
      const uebergeben = letzteUebergebene(eigene);
      const letzteNachricht = letzte.get(s.id) || null;
      return {
        id: s.id,
        titel: s.title || baueTitel(fahrzeuge.get(s.vehicle_id)),
        status: chatStatus(s, eigene),
        phase: chatPhase(s, eigene),
        istEntwurf: !uebergeben,
        mitarbeiterAktiv: Boolean(s.staff_id),
        ungelesen: ungelesen.get(s.id) || 0,
        schreibgeschuetzt: istSchreibgeschuetzt(s, eigene),
        fahrzeug: fahrzeuge.get(s.vehicle_id) || null,
        vorschau: letzteNachricht ? letzteNachricht.text : '',
        letzteRolle: letzteNachricht ? letzteNachricht.rolle : '',
        letzteZeit: letzteNachricht ? letzteNachricht.zeit : '',
        erstellt: s.created_at,
        aktualisiert: s.updated_at,
      };
    });

    res.json({ chats });
  } catch (err) {
    logAuthErr('-', `Chatliste Fehler: ${String(err?.message || 'unbekannt')}`);
    res.status(500).json({ fehler: 'Chats konnten nicht geladen werden.' });
  }
});

// Einzelner Chat: Verlauf, Fahrzeugdaten, Anfrage-Status, Entwurf.
chatRouter.get('/api/chats/:chatSessionId', ...CUSTOMER, async (req, res) => {
  try {
    const geladen = await ladeSessionMitAnfragen(text(req.params.chatSessionId));
    if (!geladen || geladen.session.customer_id !== req.auth.user.id) {
      return res.status(404).json({ fehler: 'Chat nicht gefunden.' });
    }
    const { session, anfragen } = geladen;

    let fahrzeug = null;
    if (session.vehicle_id) {
      const { data } = await supabaseAdmin.from('vehicles').select('*').eq('id', session.vehicle_id).maybeSingle();
      fahrzeug = fahrzeugAusZeile(data);
    }

    const nachrichten = (await ladeNachrichten(session.id)).map((m) => ({
      id: m.id,
      rolle: m.sender_role,
      text: m.content,
      zeit: m.created_at,
    }));

    const uebergeben = letzteUebergebene(anfragen);
    const entwurf = entwurfOf(anfragen);

    // Beim Öffnen markiert der Kunde die KI-/Mitarbeiter-Nachrichten als gelesen.
    await markiereGelesen(session.id, 'customer', ['assistant', 'staff']);

    res.json({
      chat: {
        id: session.id,
        titel: session.title || baueTitel(fahrzeug),
        status: chatStatus(session, anfragen),
        phase: chatPhase(session, anfragen),
        istEntwurf: !uebergeben,
        mitarbeiterAktiv: Boolean(session.staff_id),
        schreibgeschuetzt: istSchreibgeschuetzt(session, anfragen),
        erstellt: session.created_at,
        aktualisiert: session.updated_at,
      },
      fahrzeug,
      nachrichten,
      entwurf: entwurf
        ? {
            bereit: Boolean(entwurf.details && entwurf.details.bereit),
            ai_status: entwurf.details?.ai_status || 'unclear',
            part: entwurf.details?.part || {
              category: entwurf.category || '',
              position: entwurf.position || '',
              side: entwurf.side || '',
              quantity: entwurf.quantity || 1,
              customerNote: entwurf.customer_note || '',
            },
            missingInfo: entwurf.details?.missingInfo || [],
            fahrzeug_ok: entwurf.details?.fahrzeug_ok !== false,
          }
        : null,
      anfrage: uebergeben
        ? { id: uebergeben.id, status: uebergeben.status, erstellt: uebergeben.created_at }
        : null,
    });
  } catch (err) {
    logAuthErr('-', `Chatdetail Fehler: ${String(err?.message || 'unbekannt')}`);
    res.status(500).json({ fehler: 'Chat konnte nicht geladen werden.' });
  }
});

// Kunden-Nachricht: speichern, Gemini aufrufen, Antwort speichern, Entwurf pflegen.
chatRouter.post('/api/chats/:chatSessionId/message', ...CUSTOMER, async (req, res) => {
  const vorgangsId = authVorgangsId();
  try {
    if (!supabaseKonfiguriert) return res.status(503).json({ fehler: 'Der Chat ist derzeit nicht verfügbar.' });

    const geladen = await ladeSessionMitAnfragen(text(req.params.chatSessionId));
    if (!geladen || geladen.session.customer_id !== req.auth.user.id) {
      return res.status(404).json({ fehler: 'Chat nicht gefunden.' });
    }
    const { session, anfragen } = geladen;
    if (istSchreibgeschuetzt(session, anfragen)) {
      return res.status(409).json({ fehler: 'Dieser Chat ist abgeschlossen und nur noch lesbar.' });
    }

    const nachricht = text(req.body?.text);
    if (!nachricht) return res.status(400).json({ fehler: 'Bitte gib eine Nachricht ein.' });
    if (nachricht.length > MAX_NACHRICHT) return res.status(400).json({ fehler: 'Die Nachricht ist zu lang (maximal 2000 Zeichen).' });

    // 1) Kunden-Nachricht speichern.
    const { error: fehlerNachricht } = await speichereNachricht(session.id, 'customer', nachricht, req.auth.user.id);
    if (fehlerNachricht) {
      if (istSchemaFehler(fehlerNachricht)) return res.status(503).json({ fehler: datenbankHinweis() });
      return res.status(500).json({ fehler: 'Nachricht konnte nicht gespeichert werden.' });
    }

    // 2) Mitarbeiter-Phase: die KI antwortet nicht mehr. Hatte der Mitarbeiter
    //    eine Rückfrage gestellt (wartet_auf_kunde), wechselt der Status zurück
    //    auf in_bearbeitung, sobald der Kunde antwortet.
    if (chatPhase(session, anfragen) === 'mitarbeiter') {
      const uebergeben = letzteUebergebene(anfragen);
      if (chatStatus(session, anfragen) === 'wartet_auf_kunde') {
        await setzeSessionStatus(session.id, 'in_bearbeitung');
        if (uebergeben) await setzeAnfrageStatus(uebergeben.id, 'in_bearbeitung');
      } else {
        await beruehreSession(session);
      }

      // Mitarbeiter benachrichtigen (kein Push, wenn der Chat dort offen ist).
      const anfrageId = uebergeben ? uebergeben.id : null;
      const text = nachricht.slice(0, 140);
      const zugewiesen = session.staff_id || (uebergeben ? uebergeben.staff_id : null);
      if (zugewiesen) {
        void benachrichtigeMitarbeiter(zugewiesen, {
          sessionId: session.id,
          anfrageId,
          titel: 'Neue Nachricht vom Kunden',
          text,
        });
      } else {
        void benachrichtigeAlleMitarbeiter({
          sessionId: session.id,
          anfrageId,
          titel: 'Neue Nachricht vom Kunden',
          text,
        });
      }

      return res.json({ ok: true, phase: 'mitarbeiter', antwort: null });
    }

    // 3) KI-Phase: Gemini anbinden (der Schlüssel wird nur hier benötigt).
    if (!geminiKonfiguriert) {
      logAuthErr(vorgangsId, 'Chat-Nachricht abgelehnt | GEMINI_API_KEY nicht konfiguriert');
      await beruehreSession(session);
      return res.status(503).json({ fehler: 'Der Chat ist derzeit nicht verfügbar. Bitte versuche es später erneut.' });
    }

    // Fahrzeugdaten und Verlauf ermitteln.
    let fahrzeugdaten = {};
    if (session.vehicle_id) {
      const { data } = await supabaseAdmin.from('vehicles').select('*').eq('id', session.vehicle_id).maybeSingle();
      fahrzeugdaten = fahrzeugKontext(data);
    }
    const verlauf = await ladeNachrichten(session.id);

    // 3) Gemini aufrufen.
    const analyse = await erzeugeTeileAnalyse({ verlauf, fahrzeugdaten });
    if (!analyse.ok) {
      const d = analyse.detail || {};
      const key = d.keyVorhanden === true ? 'ja' : 'nein';
      const hinweis = `code=${analyse.code} status=${d.status || 'n/a'} name=${d.name || 'n/a'} key=${key} modell=${d.model || 'n/a'} meldung=${d.message || 'n/a'}`;
      if (analyse.code === 'anfrage' || analyse.code === 'unbekannt') {
        logAuthErr(vorgangsId, `Gemini-Aufruf fehlgeschlagen | ${hinweis}`);
      } else {
        logAuthErr(vorgangsId, `Gemini nicht verfügbar | ${hinweis}`);
      }
      await beruehreSession(session);
      const status = (analyse.code === 'nicht_konfiguriert' || analyse.code === 'ausgelastet') ? 503 : 502;
      return res.status(status).json({
        fehler: analyse.fehler,
        code: analyse.code,
      });
    }

    // 4) KI-Antwort speichern.
    await speichereNachricht(session.id, 'assistant', analyse.reply);

    // 5) Anfrageentwurf pflegen (noch nicht übergeben).
    await speichereEntwurf(session, analyse);
    await beruehreSession(session);

    res.json({
      ok: true,
      phase: 'ki',
      antwort: analyse.reply,
      bereit: analyse.bereit,
      entwurf: analyse.struktur,
    });
  } catch (err) {
    logAuthErr(vorgangsId, `Chat-Nachricht Fehler: ${String(err?.message || 'unbekannt')}`);
    res.status(500).json({ fehler: 'Der Chat ist derzeit nicht verfügbar. Bitte versuche es später erneut.' });
  }
});

// Entwurf speichern/aktualisieren (details.submitted bleibt false).
// Sonderfall Rückfrage-Phase: Liegt zu diesem Chat bereits eine übergebene
// Anfrage mit Status "wartet_auf_kunde" vor und ist die neue Auswertung bereit
// (ready_for_review), werden ausschließlich die Angaben dieser Anfrage
// aktualisiert. status und submitted bleiben unverändert, damit der Kunde
// antworten kann, ohne dass eine zweite Anfrage entsteht.
async function speichereEntwurf(session, analyse) {
  const details = {
    ai_status: analyse.struktur.status,
    bereit: analyse.bereit,
    fahrzeug_ok: analyse.fahrzeugOk,
    missingInfo: analyse.struktur.missingInfo,
    vehicle: analyse.struktur.vehicle,
    part: analyse.struktur.part,
    submitted: false,
    submitted_at: null,
  };
  const angaben = {
    category: analyse.struktur.part.category || null,
    position: analyse.struktur.part.position || null,
    side: analyse.struktur.part.side || null,
    quantity: analyse.struktur.part.quantity || 1,
    customer_note: analyse.struktur.part.customerNote || null,
  };

  const { data: vorhanden } = await supabaseAdmin
    .from('part_requests')
    .select('id, status, details')
    .eq('chat_session_id', session.id);
  const zeilen = vorhanden || [];

  const entwurf = zeilen.find((a) => !istUebergeben(a));
  if (entwurf) {
    await supabaseAdmin
      .from('part_requests')
      .update({ ...angaben, status: 'neu', details })
      .eq('id', entwurf.id);
    return;
  }

  const rueckfrage = zeilen.find((a) => istUebergeben(a) && a.status === 'wartet_auf_kunde');
  if (rueckfrage) {
    // Ohne belastbare Auswertung bleibt die Anfrage unverändert; die Nachrichten
    // wurden bereits gespeichert.
    if (!analyse.bereit) return;
    const zusammengefuehrt = {
      ...(rueckfrage.details || {}),
      ...details,
      submitted: true,
      submitted_at: rueckfrage.details?.submitted_at || null,
    };
    await supabaseAdmin
      .from('part_requests')
      .update({ ...angaben, details: zusammengefuehrt })
      .eq('id', rueckfrage.id);
    return;
  }

  await supabaseAdmin.from('part_requests').insert({
    chat_session_id: session.id,
    customer_id: session.customer_id,
    vehicle_id: session.vehicle_id,
    ...angaben,
    status: 'neu',
    details,
  });
}

// Anfrage bestätigen und an das Dashboard übergeben.
chatRouter.post('/api/chats/:chatSessionId/submit', ...CUSTOMER, async (req, res) => {
  try {
    const geladen = await ladeSessionMitAnfragen(text(req.params.chatSessionId));
    if (!geladen || geladen.session.customer_id !== req.auth.user.id) {
      return res.status(404).json({ fehler: 'Chat nicht gefunden.' });
    }
    const { session, anfragen } = geladen;

    if (letzteUebergebene(anfragen)) {
      return res.status(409).json({ fehler: 'Diese Anfrage wurde bereits an das GCP-Team übergeben.' });
    }
    const entwurf = entwurfOf(anfragen);
    if (!entwurf || !(entwurf.details && entwurf.details.bereit)) {
      return res.status(409).json({
        fehler: 'Die Anfrage ist noch nicht vollständig. Bitte beantworte zuerst die offenen Fragen im Chat.',
      });
    }

    const jetzt = new Date().toISOString();
    const details = {
      ...(entwurf.details || {}),
      submitted: true,
      submitted_at: jetzt,
    };
    // Anfrage und Sitzung in Einklang bringen: nach der KI-Bestätigung wartet
    // die Anfrage auf einen Mitarbeiter; die KI-Phase endet damit.
    const { error } = await supabaseAdmin
      .from('part_requests')
      .update({ details, status: 'wartet_auf_mitarbeiter' })
      .eq('id', entwurf.id);
    if (error) {
      if (istSchemaFehler(error)) return res.status(503).json({ fehler: datenbankHinweis() });
      return res.status(500).json({ fehler: 'Die Anfrage konnte nicht übergeben werden.' });
    }

    await speichereNachricht(
      session.id,
      'system',
      'Deine Teileanfrage wurde an das GCP-Team übergeben. Ein Mitarbeiter übernimmt deine Anfrage in Kürze.'
    );
    await setzeSessionStatus(session.id, 'wartet_auf_mitarbeiter', { ai_phase_ended_at: jetzt });

    // Team informieren: neue Teileanfrage (kein Push, wenn dort offen).
    void benachrichtigeAlleMitarbeiter({
      sessionId: session.id,
      anfrageId: entwurf.id,
      titel: 'Neue Teileanfrage',
      text: 'Eine neue Anfrage wartet auf Bearbeitung.',
    });

    res.json({ ok: true, anfrage: { id: entwurf.id, status: 'wartet_auf_mitarbeiter' } });
  } catch (err) {
    logAuthErr('-', `Anfrage-Übergabe Fehler: ${String(err?.message || 'unbekannt')}`);
    res.status(500).json({ fehler: 'Die Anfrage konnte nicht übergeben werden.' });
  }
});

// Kunde markiert neue KI-/Mitarbeiter-Nachrichten eines Chats als gelesen.
chatRouter.post('/api/chats/:chatSessionId/read', ...CUSTOMER, async (req, res) => {
  try {
    const geladen = await ladeSessionMitAnfragen(text(req.params.chatSessionId));
    if (!geladen || geladen.session.customer_id !== req.auth.user.id) {
      return res.status(404).json({ fehler: 'Chat nicht gefunden.' });
    }
    await markiereGelesen(geladen.session.id, 'customer', ['assistant', 'staff']);
    res.json({ ok: true });
  } catch (err) {
    logAuthErr('-', `Chat-Gelesen Fehler: ${String(err?.message || 'unbekannt')}`);
    res.status(500).json({ fehler: 'Der Chat konnte nicht aktualisiert werden.' });
  }
});

/* ---------- Mitarbeiter: Anfragen ----------------------------------------- */

// Anfragen-Liste (nur übergebene Anfragen) + Zähler neuer Anfragen.
chatRouter.get('/api/staff/requests', ...STAFF, async (req, res) => {
  try {
    const { data: alle, error } = await supabaseAdmin
      .from('part_requests')
      .select('id, chat_session_id, customer_id, vehicle_id, staff_id, category, position, side, quantity, customer_note, status, details, accepted_at, completed_at, created_at, updated_at')
      .order('created_at', { ascending: false })
      .limit(500);
    if (error) {
      if (istSchemaFehler(error)) return res.status(503).json({ fehler: datenbankHinweis() });
      return res.status(500).json({ fehler: 'Anfragen konnten nicht geladen werden.' });
    }

    const anfragen = (alle || []).filter(istUebergeben);

    // Kunden-, Fahrzeug-, Mitarbeiter- und Gelesen-Daten gebündelt laden.
    const kundenIds = [...new Set(anfragen.map((a) => a.customer_id).filter(Boolean))];
    const fahrzeugIds = [...new Set(anfragen.map((a) => a.vehicle_id).filter(Boolean))];
    const sessionIds = [...new Set(anfragen.map((a) => a.chat_session_id).filter(Boolean))];
    const staffIds = [...new Set(anfragen.map((a) => a.staff_id).filter(Boolean))];

    const kunden = new Map();
    if (kundenIds.length) {
      const { data: profile } = await supabaseAdmin
        .from('profiles').select('id, username, display_name').in('id', kundenIds);
      for (const p of profile || []) kunden.set(p.id, p.display_name || p.username || 'Ohne Namen');
    }
    const mitarbeiter = new Map();
    if (staffIds.length) {
      const { data: profile } = await supabaseAdmin
        .from('profiles').select('id, username, display_name').in('id', staffIds);
      for (const p of profile || []) mitarbeiter.set(p.id, p.display_name || p.username || 'Mitarbeiter');
    }
    const fahrzeuge = new Map();
    if (fahrzeugIds.length) {
      const { data: fz } = await supabaseAdmin.from('vehicles').select('*').in('id', fahrzeugIds);
      for (const f of fz || []) fahrzeuge.set(f.id, fahrzeugAusZeile(f));
    }
    const titel = new Map();
    if (sessionIds.length) {
      const { data: sessions } = await supabaseAdmin.from('chat_sessions').select('id, title').in('id', sessionIds);
      for (const s of sessions || []) titel.set(s.id, s.title || '');
    }
    const ungelesen = await zaehleUngelesen(sessionIds, 'staff');
    const letzte = await letzteNachrichtenProSession(sessionIds);

    const liste = anfragen.map((a) => {
      const fzg = fahrzeuge.get(a.vehicle_id) || null;
      const d = a.details || {};
      const letzteNachricht = letzte.get(a.chat_session_id) || null;
      return {
        id: a.id,
        chatSessionId: a.chat_session_id,
        status: a.status,
        neu: a.status === 'wartet_auf_mitarbeiter',
        staffId: a.staff_id || null,
        istMeine: a.staff_id === req.auth.user.id,
        schreibgeschuetzt: istGeschlossen(a.status),
        uebernommenVon: a.staff_id ? (mitarbeiter.get(a.staff_id) || 'Mitarbeiter') : '',
        ungelesen: ungelesen.get(a.chat_session_id) || 0,
        kundeName: kunden.get(a.customer_id) || 'Unbekannt',
        fahrzeugTitel: titel.get(a.chat_session_id) || (fzg ? fzg.titel : 'Fahrzeug'),
        fin: fzg ? fzg.fin : '',
        hsn: fzg ? fzg.hsn : '',
        tsn: fzg ? fzg.tsn : '',
        category: a.category || '',
        position: a.position || '',
        side: a.side || '',
        quantity: a.quantity || 1,
        customerNote: a.customer_note || '',
        aiStatus: d.ai_status || '',
        vorschau: letzteNachricht ? letzteNachricht.text : '',
        letzteRolle: letzteNachricht ? letzteNachricht.rolle : '',
        letzteZeit: letzteNachricht ? letzteNachricht.zeit : '',
        erstellt: a.created_at,
        aktualisiert: a.updated_at,
      };
    });

    // Zähler bezieht sich immer auf alle neuen Anfragen (nicht auf den Filter).
    const neue = liste.filter((a) => a.neu).length;

    // Sortierung: neue Anfragen zuerst, danach nach letzter Aktivität.
    const rang = (a) => {
      if (a.status === 'wartet_auf_mitarbeiter') return 0;
      if (a.status === 'in_bearbeitung' || a.status === 'wartet_auf_kunde') return 1;
      return 2;
    };
    liste.sort((a, b) => {
      const r = rang(a) - rang(b);
      if (r !== 0) return r;
      return new Date(b.aktualisiert || b.erstellt) - new Date(a.aktualisiert || a.erstellt);
    });

    // Filter (Status) und Suche (Kunde, Fahrzeug, FIN) serverseitig anwenden.
    const statusFilter = text(req.query?.status);
    const suche = text(req.query?.suche).toLowerCase();
    let gefiltert = liste;
    if (statusFilter && STATUSWERTE.includes(statusFilter)) {
      gefiltert = gefiltert.filter((a) => a.status === statusFilter);
    }
    if (suche) {
      gefiltert = gefiltert.filter(
        (a) =>
          String(a.kundeName || '').toLowerCase().includes(suche) ||
          String(a.fahrzeugTitel || '').toLowerCase().includes(suche) ||
          String(a.fin || '').toLowerCase().includes(suche)
      );
    }

    res.json({ anfragen: gefiltert, neue, gesamt: liste.length });
  } catch (err) {
    logAuthErr('-', `Staff-Anfragen Fehler: ${String(err?.message || 'unbekannt')}`);
    res.status(500).json({ fehler: 'Anfragen konnten nicht geladen werden.' });
  }
});

// Mitarbeitername zu einer ID (Anzeigename bevorzugt).
async function staffName(id) {
  if (!id) return '';
  const { data } = await supabaseAdmin
    .from('profiles').select('id, username, display_name').eq('id', id).maybeSingle();
  return data ? (data.display_name || data.username || 'Mitarbeiter') : 'Mitarbeiter';
}

// Anfrage-Detail inkl. Chatverlauf.
chatRouter.get('/api/staff/requests/:id', ...STAFF, async (req, res) => {
  try {
    const { data: anfrage, error } = await supabaseAdmin
      .from('part_requests')
      .select('*')
      .eq('id', text(req.params.id))
      .maybeSingle();
    if (error) {
      if (istSchemaFehler(error)) return res.status(503).json({ fehler: datenbankHinweis() });
      return res.status(500).json({ fehler: 'Anfrage konnte nicht geladen werden.' });
    }
    if (!anfrage || !istUebergeben(anfrage)) return res.status(404).json({ fehler: 'Anfrage nicht gefunden.' });

    const [nachrichten, session, vehicle, kunde] = await Promise.all([
      ladeNachrichten(anfrage.chat_session_id),
      supabaseAdmin
        .from('chat_sessions')
        .select('id, title, status, staff_id, staff_joined_at, ai_phase_ended_at, created_at, updated_at')
        .eq('id', anfrage.chat_session_id)
        .maybeSingle(),
      anfrage.vehicle_id
        ? supabaseAdmin.from('vehicles').select('*').eq('id', anfrage.vehicle_id).maybeSingle()
        : Promise.resolve({ data: null }),
      supabaseAdmin.from('profiles').select('id, username, display_name').eq('id', anfrage.customer_id).maybeSingle(),
    ]);

    const sitzung = session.data || null;
    const staffId = anfrage.staff_id || sitzung?.staff_id || null;
    const uebernommenVon = staffId ? await staffName(staffId) : '';
    const geschlossen = istGeschlossen(anfrage.status);

    // Beim Öffnen markiert der Mitarbeiter die Kunden-Nachrichten als gelesen.
    await markiereGelesen(anfrage.chat_session_id, 'staff', ['customer']);

    res.json({
      anfrage: {
        id: anfrage.id,
        status: anfrage.status,
        chatSessionId: anfrage.chat_session_id,
        staffId,
        uebernommenVon,
        istMeine: staffId === req.auth.user.id,
        uebernahmeMoeglich: !geschlossen && (!staffId || staffId === req.auth.user.id),
        schreibgeschuetzt: geschlossen,
        category: anfrage.category || '',
        position: anfrage.position || '',
        side: anfrage.side || '',
        quantity: anfrage.quantity || 1,
        customerNote: anfrage.customer_note || '',
        aiStatus: anfrage.details?.ai_status || '',
        details: anfrage.details || {},
        erstellt: anfrage.created_at,
        aktualisiert: anfrage.updated_at,
      },
      kunde: {
        id: anfrage.customer_id,
        name: kunde.data ? (kunde.data.display_name || kunde.data.username || 'Ohne Namen') : 'Unbekannt',
      },
      titel: sitzung?.title || baueTitel(vehicle.data),
      fahrzeug: fahrzeugAusZeile(vehicle.data),
      nachrichten: nachrichten.map((m) => ({
        id: m.id,
        rolle: m.sender_role,
        text: m.content,
        zeit: m.created_at,
      })),
    });
  } catch (err) {
    logAuthErr('-', `Staff-Anfragedetail Fehler: ${String(err?.message || 'unbekannt')}`);
    res.status(500).json({ fehler: 'Anfrage konnte nicht geladen werden.' });
  }
});

// Status einer Anfrage ändern (nur Mitarbeiter; erfolgt im Nutzerkontext,
// damit der Statusschutz-Trigger greift).
chatRouter.patch('/api/staff/requests/:id/status', ...STAFF, async (req, res) => {
  const vorgangsId = authVorgangsId();
  try {
    const neuerStatus = text(req.body?.status);
    if (!STATUSWERTE.includes(neuerStatus)) {
      return res.status(400).json({ fehler: 'Unbekannter Status.' });
    }

    const { data: anfrage, error } = await supabaseAdmin
      .from('part_requests')
      .select('id, status, chat_session_id, details, staff_id, accepted_at')
      .eq('id', text(req.params.id))
      .maybeSingle();
    if (error) {
      if (istSchemaFehler(error)) return res.status(503).json({ fehler: datenbankHinweis() });
      return res.status(500).json({ fehler: 'Status konnte nicht geändert werden.' });
    }
    if (!anfrage || !istUebergeben(anfrage)) return res.status(404).json({ fehler: 'Anfrage nicht gefunden.' });

    const nutzerClient = clientFuerBenutzer(req.auth?.accessToken);
    if (!nutzerClient) {
      logAuthErr(vorgangsId, 'Statusänderung ohne gültigen Nutzerkontext abgelehnt');
      return res.status(503).json({ fehler: 'Status konnte nicht geändert werden. Bitte erneut anmelden.' });
    }

    const jetzt = new Date().toISOString();
    const aktualisierung = { status: neuerStatus };
    // Zuordnung nicht entwerten: nur setzen, wenn noch kein Mitarbeiter übernommen hat.
    if (!anfrage.staff_id) {
      aktualisierung.staff_id = req.auth.user.id;
      aktualisierung.accepted_at = anfrage.accepted_at || jetzt;
    }
    if (neuerStatus === 'abgeschlossen') aktualisierung.completed_at = jetzt;

    const { error: fehlerUpdate } = await nutzerClient
      .from('part_requests')
      .update(aktualisierung)
      .eq('id', anfrage.id);
    if (fehlerUpdate) {
      logAuthErr(vorgangsId, `Statusänderung fehlgeschlagen | code=${fehlerUpdate.code || 'n/a'}`);
      return res.status(500).json({ fehler: 'Status konnte nicht geändert werden.' });
    }

    // Sitzungsstatus mitführen (gleiche Semantik).
    await nutzerClient
      .from('chat_sessions')
      .update({ status: neuerStatus })
      .eq('id', anfrage.chat_session_id);

    res.json({ ok: true, status: neuerStatus });
  } catch (err) {
    logAuthErr(vorgangsId, `Statusänderung Fehler: ${String(err?.message || 'unbekannt')}`);
    res.status(500).json({ fehler: 'Status konnte nicht geändert werden.' });
  }
});

// Chat übernehmen: ordnet die Anfrage dem Mitarbeiter zu und beendet die
// automatische KI-Phase. Doppelte Übernahme durch andere wird verhindert.
chatRouter.post('/api/staff/requests/:id/accept', ...STAFF, async (req, res) => {
  const vorgangsId = authVorgangsId();
  try {
    const { data: anfrage, error } = await supabaseAdmin
      .from('part_requests')
      .select('id, status, chat_session_id, customer_id, staff_id, details')
      .eq('id', text(req.params.id))
      .maybeSingle();
    if (error) {
      if (istSchemaFehler(error)) return res.status(503).json({ fehler: datenbankHinweis() });
      return res.status(500).json({ fehler: 'Der Chat konnte nicht übernommen werden.' });
    }
    if (!anfrage || !istUebergeben(anfrage)) return res.status(404).json({ fehler: 'Anfrage nicht gefunden.' });
    if (istGeschlossen(anfrage.status)) {
      return res.status(409).json({ fehler: 'Dieser Chat ist bereits abgeschlossen.' });
    }
    if (anfrage.staff_id && anfrage.staff_id !== req.auth.user.id) {
      const name = await staffName(anfrage.staff_id);
      return res.status(409).json({
        fehler: `Dieser Chat wurde bereits von ${name} übernommen.`,
        code: 'bereits_uebernommen',
        uebernommenVon: name,
      });
    }

    const selbstUebernommen = anfrage.staff_id === req.auth.user.id;
    const jetzt = new Date().toISOString();

    const { error: fehlerAnfrage } = await supabaseAdmin
      .from('part_requests')
      .update({ staff_id: req.auth.user.id, accepted_at: jetzt, status: 'in_bearbeitung' })
      .eq('id', anfrage.id);
    if (fehlerAnfrage) {
      logAuthErr(vorgangsId, `Übernahme fehlgeschlagen | code=${fehlerAnfrage.code || 'n/a'}`);
      return res.status(500).json({ fehler: 'Der Chat konnte nicht übernommen werden.' });
    }

    const { error: fehlerSession } = await supabaseAdmin
      .from('chat_sessions')
      .update({ staff_id: req.auth.user.id, staff_joined_at: jetzt, status: 'in_bearbeitung' })
      .eq('id', anfrage.chat_session_id);
    if (fehlerSession) {
      logAuthErr(vorgangsId, `Session-Zuordnung fehlgeschlagen | code=${fehlerSession.code || 'n/a'}`);
    }

    // Systemnachricht nur beim tatsächlichen Wechsel (nicht bei erneutem Klick).
    if (!selbstUebernommen) {
      await speichereNachricht(anfrage.chat_session_id, 'system', 'Ein Mitarbeiter ist dem Chat beigetreten.');
      // Kunden informieren (kein Push, wenn der Chat dort offen ist).
      void benachrichtigeKunde(anfrage.customer_id, {
        sessionId: anfrage.chat_session_id,
        titel: 'GCP Teilefinder',
        text: 'Ein Mitarbeiter ist deinem Chat beigetreten.',
      });
    }

    res.json({ ok: true, status: 'in_bearbeitung', staffId: req.auth.user.id });
  } catch (err) {
    logAuthErr(vorgangsId, `Chat-Übernahme Fehler: ${String(err?.message || 'unbekannt')}`);
    res.status(500).json({ fehler: 'Der Chat konnte nicht übernommen werden.' });
  }
});

// Mitarbeiter-Nachricht: nur der übernehmende Mitarbeiter darf schreiben.
chatRouter.post('/api/staff/requests/:id/message', ...STAFF, async (req, res) => {
  const vorgangsId = authVorgangsId();
  try {
    const { data: anfrage, error } = await supabaseAdmin
      .from('part_requests')
      .select('id, status, chat_session_id, customer_id, staff_id, details')
      .eq('id', text(req.params.id))
      .maybeSingle();
    if (error) {
      if (istSchemaFehler(error)) return res.status(503).json({ fehler: datenbankHinweis() });
      return res.status(500).json({ fehler: 'Nachricht konnte nicht gesendet werden.' });
    }
    if (!anfrage || !istUebergeben(anfrage)) return res.status(404).json({ fehler: 'Anfrage nicht gefunden.' });
    if (istGeschlossen(anfrage.status)) {
      return res.status(409).json({ fehler: 'Dieser Chat ist abgeschlossen und nur noch lesbar.' });
    }
    if (anfrage.staff_id !== req.auth.user.id) {
      return res.status(409).json({
        fehler: 'Bitte übernimm zuerst den Chat, um zu antworten.',
        code: 'nicht_uebernommen',
      });
    }

    const nachricht = text(req.body?.text);
    if (!nachricht) return res.status(400).json({ fehler: 'Bitte gib eine Nachricht ein.' });
    if (nachricht.length > MAX_NACHRICHT) {
      return res.status(400).json({ fehler: `Die Nachricht ist zu lang (maximal ${MAX_NACHRICHT} Zeichen).` });
    }

    const { error: fehlerNachricht } = await speichereNachricht(
      anfrage.chat_session_id,
      'staff',
      nachricht,
      req.auth.user.id
    );
    if (fehlerNachricht) {
      if (istSchemaFehler(fehlerNachricht)) return res.status(503).json({ fehler: datenbankHinweis() });
      return res.status(500).json({ fehler: 'Nachricht konnte nicht gesendet werden.' });
    }

    // War die Anfrage noch neu/zugewiesen, gilt sie jetzt als in Bearbeitung.
    let status = anfrage.status;
    if (status === 'neu' || status === 'wartet_auf_mitarbeiter') {
      status = 'in_bearbeitung';
      await setzeAnfrageStatus(anfrage.id, status);
      await setzeSessionStatus(anfrage.chat_session_id, status);
    } else {
      await supabaseAdmin
        .from('chat_sessions')
        .update({ last_message_at: new Date().toISOString() })
        .eq('id', anfrage.chat_session_id);
    }

    res.json({ ok: true, status, antwort: nachricht });

    // Kunden über die neue Mitarbeiter-Nachricht informieren.
    void benachrichtigeKunde(anfrage.customer_id, {
      sessionId: anfrage.chat_session_id,
      titel: 'Neue Nachricht vom GCP-Team',
      text: nachricht.slice(0, 140),
    });
  } catch (err) {
    logAuthErr(vorgangsId, `Staff-Nachricht Fehler: ${String(err?.message || 'unbekannt')}`);
    res.status(500).json({ fehler: 'Nachricht konnte nicht gesendet werden.' });
  }
});

// Chat als abgeschlossen markieren (nur der übernehmende Mitarbeiter).
chatRouter.post('/api/staff/requests/:id/complete', ...STAFF, async (req, res) => {
  const vorgangsId = authVorgangsId();
  try {
    const { data: anfrage, error } = await supabaseAdmin
      .from('part_requests')
      .select('id, status, chat_session_id, customer_id, staff_id, details')
      .eq('id', text(req.params.id))
      .maybeSingle();
    if (error) {
      if (istSchemaFehler(error)) return res.status(503).json({ fehler: datenbankHinweis() });
      return res.status(500).json({ fehler: 'Der Chat konnte nicht abgeschlossen werden.' });
    }
    if (!anfrage || !istUebergeben(anfrage)) return res.status(404).json({ fehler: 'Anfrage nicht gefunden.' });
    if (anfrage.staff_id && anfrage.staff_id !== req.auth.user.id) {
      return res.status(409).json({
        fehler: 'Nur der übernehmende Mitarbeiter kann diesen Chat abschließen.',
        code: 'nicht_uebernommen',
      });
    }

    const jetzt = new Date().toISOString();
    await setzeAnfrageStatus(anfrage.id, 'abgeschlossen', {
      staff_id: anfrage.staff_id || req.auth.user.id,
      completed_at: jetzt,
    });
    await setzeSessionStatus(anfrage.chat_session_id, 'abgeschlossen');
    await speichereNachricht(anfrage.chat_session_id, 'system', 'Diese Anfrage wurde abgeschlossen.');

    // Kunden über den Abschluss informieren.
    void benachrichtigeKunde(anfrage.customer_id, {
      sessionId: anfrage.chat_session_id,
      titel: 'GCP Teilefinder',
      text: 'Deine Anfrage wurde abgeschlossen.',
    });

    res.json({ ok: true, status: 'abgeschlossen' });
  } catch (err) {
    logAuthErr(vorgangsId, `Chat-Abschluss Fehler: ${String(err?.message || 'unbekannt')}`);
    res.status(500).json({ fehler: 'Der Chat konnte nicht abgeschlossen werden.' });
  }
});
