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
 * - "Übergeben" heißt: part_requests.details.submitted = true. Entwürfe
 *   (submitted = false) erscheinen NICHT im Mitarbeiter-Dashboard.
 * - Statusänderungen dürfen laut DB-Trigger nur Mitarbeiter ausführen. Da der
 *   Service-Role-Client keinen Nutzerbezug hat (auth.uid() = null), wird dafür
 *   ein Client im Namen des angemeldeten Mitarbeiters verwendet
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

export const chatRouter = express.Router();

const CUSTOMER = [authentifiziere, nurApi(ROLLEN.CUSTOMER)];
const STAFF = [authentifiziere, nurApi(ROLLEN.STAFF)];

const STATUSWERTE = ['neu', 'in_bearbeitung', 'wartet_auf_kunde', 'abgeschlossen', 'abgebrochen'];
const MAX_NACHRICHT = 2000;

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
  };
}

async function ladeNachrichten(sessionId) {
  const { data } = await supabaseAdmin
    .from('chat_messages')
    .select('id, sender_role, content, created_at')
    .eq('chat_session_id', sessionId)
    .order('created_at', { ascending: true });
  return data || [];
}

async function ladeSessionsAnfragen(sessionIds) {
  if (!sessionIds.length) return [];
  const { data } = await supabaseAdmin
    .from('part_requests')
    .select('id, chat_session_id, status, category, position, side, quantity, customer_note, details, created_at, updated_at')
    .in('chat_session_id', sessionIds);
  return data || [];
}

// Sitzung mit allen Teilanfragen laden (Eigentümerprüfung erfolgt außerhalb).
async function ladeSessionMitAnfragen(sessionId) {
  const { data: session } = await supabaseAdmin
    .from('chat_sessions')
    .select('id, customer_id, vehicle_id, title, status, created_at, updated_at')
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

// Ist der Chat für den Kunden schreibgeschützt?
function istSchreibgeschuetzt(anfragen) {
  const uebergeben = letzteUebergebene(anfragen);
  if (!uebergeben) return false;                 // noch Entwurfsphase
  return uebergeben.status !== 'wartet_auf_kunde'; // nur bei Rückfrage wieder offen
}

// updated_at der Sitzung pflegen (löst set_updated_at aus; Status bleibt gleich).
async function beruehreSession(session) {
  await supabaseAdmin.from('chat_sessions').update({ title: session.title || '' }).eq('id', session.id);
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
    res.json({ fahrzeuge: (data || []).map(fahrzeugAusZeile) });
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

    await supabaseAdmin.from('chat_messages').insert({
      chat_session_id: session.id,
      sender_role: 'assistant',
      content:
        'Hallo! Ich helfe dir bei deiner Teileanfrage für dein Fahrzeug. ' +
        'Beschreibe einfach, welches Teil du brauchst – zum Beispiel „Bremse vorne“.',
    });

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
      .select('id, title, status, vehicle_id, created_at, updated_at')
      .eq('customer_id', req.auth.user.id)
      .order('updated_at', { ascending: false })
      .limit(100);
    if (error) {
      if (istSchemaFehler(error)) return res.status(503).json({ fehler: datenbankHinweis() });
      return res.status(500).json({ fehler: 'Chats konnten nicht geladen werden.' });
    }

    const liste = sessions || [];
    const anfragen = await ladeSessionsAnfragen(liste.map((s) => s.id));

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
      const istEntwurf = !uebergeben;
      return {
        id: s.id,
        titel: s.title || baueTitel(fahrzeuge.get(s.vehicle_id)),
        status: uebergeben ? uebergeben.status : 'neu',
        istEntwurf,
        schreibgeschuetzt: istSchreibgeschuetzt(eigene),
        fahrzeug: fahrzeuge.get(s.vehicle_id) || null,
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

    res.json({
      chat: {
        id: session.id,
        titel: session.title || baueTitel(fahrzeug),
        status: uebergeben ? uebergeben.status : 'neu',
        istEntwurf: !uebergeben,
        schreibgeschuetzt: istSchreibgeschuetzt(anfragen),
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
    if (!geminiKonfiguriert) {
      logAuthErr(vorgangsId, 'Chat-Nachricht abgelehnt | GEMINI_API_KEY nicht konfiguriert');
      return res.status(503).json({ fehler: 'Der Chat ist derzeit nicht verfügbar. Bitte versuche es später erneut.' });
    }

    const geladen = await ladeSessionMitAnfragen(text(req.params.chatSessionId));
    if (!geladen || geladen.session.customer_id !== req.auth.user.id) {
      return res.status(404).json({ fehler: 'Chat nicht gefunden.' });
    }
    const { session, anfragen } = geladen;
    if (istSchreibgeschuetzt(anfragen)) {
      return res.status(409).json({ fehler: 'Dieser Chat wurde bereits an das GCP-Team übergeben und ist nicht mehr beschreibbar.' });
    }

    const nachricht = text(req.body?.text);
    if (!nachricht) return res.status(400).json({ fehler: 'Bitte gib eine Nachricht ein.' });
    if (nachricht.length > MAX_NACHRICHT) return res.status(400).json({ fehler: 'Die Nachricht ist zu lang (maximal 2000 Zeichen).' });

    // 1) Kunden-Nachricht speichern.
    const { error: fehlerNachricht } = await supabaseAdmin.from('chat_messages').insert({
      chat_session_id: session.id,
      sender_role: 'customer',
      sender_id: req.auth.user.id,
      content: nachricht,
    });
    if (fehlerNachricht) {
      if (istSchemaFehler(fehlerNachricht)) return res.status(503).json({ fehler: datenbankHinweis() });
      return res.status(500).json({ fehler: 'Nachricht konnte nicht gespeichert werden.' });
    }

    // 2) Fahrzeugdaten und Verlauf ermitteln.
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
    await supabaseAdmin.from('chat_messages').insert({
      chat_session_id: session.id,
      sender_role: 'assistant',
      content: analyse.reply,
    });

    // 5) Anfrageentwurf pflegen (noch nicht übergeben).
    await speichereEntwurf(session, analyse);
    await beruehreSession(session);

    res.json({
      ok: true,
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

    const details = {
      ...(entwurf.details || {}),
      submitted: true,
      submitted_at: new Date().toISOString(),
    };
    const { error } = await supabaseAdmin
      .from('part_requests')
      .update({ details })
      .eq('id', entwurf.id);
    if (error) {
      if (istSchemaFehler(error)) return res.status(503).json({ fehler: datenbankHinweis() });
      return res.status(500).json({ fehler: 'Die Anfrage konnte nicht übergeben werden.' });
    }

    await supabaseAdmin.from('chat_messages').insert({
      chat_session_id: session.id,
      sender_role: 'system',
      content: 'Deine Teileanfrage wurde an das GCP-Team übergeben. Du wirst benachrichtigt, sobald es Neuigkeiten gibt.',
    });
    await beruehreSession(session);

    res.json({ ok: true, anfrage: { id: entwurf.id, status: entwurf.status } });
  } catch (err) {
    logAuthErr('-', `Anfrage-Übergabe Fehler: ${String(err?.message || 'unbekannt')}`);
    res.status(500).json({ fehler: 'Die Anfrage konnte nicht übergeben werden.' });
  }
});

/* ---------- Mitarbeiter: Anfragen ----------------------------------------- */

// Anfragen-Liste (nur übergebene Anfragen) + Zähler neuer Anfragen.
chatRouter.get('/api/staff/requests', ...STAFF, async (req, res) => {
  try {
    const { data: alle, error } = await supabaseAdmin
      .from('part_requests')
      .select('id, chat_session_id, customer_id, vehicle_id, staff_id, category, position, side, quantity, customer_note, status, details, created_at, updated_at')
      .order('created_at', { ascending: false })
      .limit(500);
    if (error) {
      if (istSchemaFehler(error)) return res.status(503).json({ fehler: datenbankHinweis() });
      return res.status(500).json({ fehler: 'Anfragen konnten nicht geladen werden.' });
    }

    const anfragen = (alle || []).filter(istUebergeben);

    // Kunden- und Fahrzeugdaten gebündelt laden.
    const kundenIds = [...new Set(anfragen.map((a) => a.customer_id).filter(Boolean))];
    const fahrzeugIds = [...new Set(anfragen.map((a) => a.vehicle_id).filter(Boolean))];
    const sessionIds = [...new Set(anfragen.map((a) => a.chat_session_id).filter(Boolean))];

    const kunden = new Map();
    if (kundenIds.length) {
      const { data: profile } = await supabaseAdmin
        .from('profiles').select('id, username, display_name').in('id', kundenIds);
      for (const p of profile || []) kunden.set(p.id, p.display_name || p.username || 'Ohne Namen');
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

    const liste = anfragen.map((a) => {
      const fzg = fahrzeuge.get(a.vehicle_id) || null;
      const d = a.details || {};
      return {
        id: a.id,
        chatSessionId: a.chat_session_id,
        status: a.status,
        neu: a.status === 'neu',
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
        erstellt: a.created_at,
        aktualisiert: a.updated_at,
      };
    });

    res.json({ anfragen: liste, neue: liste.filter((a) => a.neu).length });
  } catch (err) {
    logAuthErr('-', `Staff-Anfragen Fehler: ${String(err?.message || 'unbekannt')}`);
    res.status(500).json({ fehler: 'Anfragen konnten nicht geladen werden.' });
  }
});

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
      supabaseAdmin.from('chat_sessions').select('id, title, status, created_at, updated_at').eq('id', anfrage.chat_session_id).maybeSingle(),
      anfrage.vehicle_id
        ? supabaseAdmin.from('vehicles').select('*').eq('id', anfrage.vehicle_id).maybeSingle()
        : Promise.resolve({ data: null }),
      supabaseAdmin.from('profiles').select('id, username, display_name').eq('id', anfrage.customer_id).maybeSingle(),
    ]);

    res.json({
      anfrage: {
        id: anfrage.id,
        status: anfrage.status,
        chatSessionId: anfrage.chat_session_id,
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
      titel: session.data?.title || baueTitel(vehicle.data),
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
      .select('id, status, chat_session_id, details')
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

    const aktualisierung = { status: neuerStatus };
    if (neuerStatus !== anfrage.status) aktualisierung.staff_id = req.auth.user.id;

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
