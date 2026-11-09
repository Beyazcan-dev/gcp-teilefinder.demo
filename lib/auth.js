/**
 * Authentifizierung, Rollenprüfung und geschützte Bereiche.
 *
 * - Login läuft über Supabase Auth (E-Mail + Passwort). Es werden keine
 *   Passwörter gespeichert.
 * - Die Sitzung liegt in httpOnly-Cookies; der Browser kann die Token nicht lesen.
 * - Jede Berechtigungsprüfung erfolgt serverseitig.
 */

import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  supabaseAdmin,
  supabaseAnon,
  supabaseKonfiguriert,
  holeSitzung,
  ladeProfil,
  setzeSitzungCookies,
  loescheSitzungCookies,
  leseCookies,
  ROLLEN,
  logAuthInfo,
  logAuthErr,
  authVorgangsId,
} from './supabase.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VIEWS_DIR = path.join(__dirname, '..', 'views');

export const authRouter = express.Router();

/* ============================================================
   Hilfen
   ============================================================ */

// PostgREST/Postgres: fehlende Tabelle o. Ä. klar melden statt roher Fehler.
export function istSchemaFehler(error) {
  const code = String(error?.code || '');
  return code === '42P01' || code === 'PGRST205' || code === '42703';
}

export function datenbankHinweis() {
  return 'Die Datenbanktabellen sind noch nicht eingerichtet. Bitte zuerst sql/schema.sql im Supabase-SQL-Editor ausführen.';
}

function sendeSeite(res, datei) {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(VIEWS_DIR, datei));
}

function istApi(req) {
  return req.path.startsWith('/api/');
}

// Wird vor jeder geschützten Route ausgeführt und hinterlegt req.auth.
export async function authentifiziere(req, res, next) {
  try {
    req.auth = await holeSitzung(req, res);
  } catch (err) {
    logAuthErr('-', `Sitzungsprüfung fehlgeschlagen: ${String(err?.message || 'unbekannt')}`);
    req.auth = null;
  }
  next();
}

// Nur für Seiten: leitet sicher zur Login-Seite bzw. in den eigenen Bereich.
function nurSeite(rolle) {
  return (req, res, next) => {
    if (!req.auth || !req.auth.user) {
      return res.redirect('/login?weiter=' + encodeURIComponent(req.originalUrl));
    }
    if (!req.auth.profil || !req.auth.profil.role) {
      loescheSitzungCookies(req, res);
      return res.redirect('/login?fehler=profil');
    }
    if (req.auth.profil.role !== rolle) {
      return res.redirect(req.auth.profil.role === ROLLEN.STAFF ? '/staff' : '/customer');
    }
    next();
  };
}

// Nur für API-Routen: 401 nicht angemeldet, 403 falsche Rolle.
export function nurApi(rolle) {
  return (req, res, next) => {
    if (!supabaseKonfiguriert) {
      return res.status(503).json({ fehler: 'Anmeldung ist derzeit nicht verfügbar.' });
    }
    if (!req.auth || !req.auth.user) {
      return res.status(401).json({ fehler: 'Nicht angemeldet.' });
    }
    if (rolle && (!req.auth.profil || req.auth.profil.role !== rolle)) {
      return res.status(403).json({ fehler: 'Kein Zugriff auf diesen Bereich.' });
    }
    next();
  };
}

// Token beim Abmelden serverseitig widerrufen, sofern die Bibliothek das anbietet.
async function widerrufeToken(accessToken) {
  try {
    if (accessToken && typeof supabaseAdmin?.auth?.admin?.signOut === 'function') {
      await supabaseAdmin.auth.admin.signOut(accessToken);
    }
  } catch {
    // Widerruf ist optional – Cookies werden in jedem Fall gelöscht.
  }
}

/* ============================================================
   Seiten
   ============================================================ */

// Wurzel "/": je nach Anmeldung in den passenden Bereich, sonst zur Anmeldung.
// Es gibt keine öffentliche Startseite mehr.
authRouter.get('/', authentifiziere, (req, res) => {
  const rolle = req.auth?.profil?.role;
  if (rolle === ROLLEN.STAFF) return res.redirect('/staff');
  if (rolle === ROLLEN.CUSTOMER) return res.redirect('/customer');
  return res.redirect('/login');
});

authRouter.get('/login', authentifiziere, (req, res) => {
  if (req.auth?.profil?.role === ROLLEN.STAFF) return res.redirect('/staff');
  if (req.auth?.profil?.role === ROLLEN.CUSTOMER) return res.redirect('/customer');
  sendeSeite(res, 'login.html');
});

authRouter.get('/staff', authentifiziere, nurSeite(ROLLEN.STAFF), (req, res) => {
  sendeSeite(res, 'staff.html');
});

authRouter.get('/customer', authentifiziere, nurSeite(ROLLEN.CUSTOMER), (req, res) => {
  sendeSeite(res, 'customer.html');
});

/* ============================================================
   Anmeldung / Abmeldung
   ============================================================ */

authRouter.post('/api/auth/login', async (req, res) => {
  const vorgangsId = authVorgangsId();
  const start = Date.now();
  try {
    if (!supabaseKonfiguriert) {
      logAuthErr(vorgangsId, 'Login abgelehnt | Supabase nicht konfiguriert');
      return res.status(503).json({ fehler: 'Anmeldung ist derzeit nicht verfügbar.' });
    }

    const email = String(req.body?.email || '').trim().toLowerCase();
    const passwort = String(req.body?.password || '');
    if (!email || !passwort) {
      return res.status(400).json({ fehler: 'Bitte E-Mail und Passwort eingeben.' });
    }

    const { data, error } = await supabaseAnon.auth.signInWithPassword({ email, password: passwort });
    if (error || !data?.session || !data?.user) {
      // Bewusst keine technischen Supabase-Details an den Nutzer.
      logAuthErr(vorgangsId, `Login fehlgeschlagen | dauer=${Date.now() - start}ms`);
      return res.status(401).json({ fehler: 'E-Mail oder Passwort ist falsch.' });
    }

    const profil = await ladeProfil(data.user.id);
    if (!profil || profil.fehler || !profil.role) {
      // Ohne gültiges Profil wird der Nutzer nicht angemeldet (Token wird widerrufen).
      await widerrufeToken(data.session.access_token);
      logAuthErr(vorgangsId, `Login abgelehnt | kein gültiges Profil | dauer=${Date.now() - start}ms`);
      return res.status(403).json({
        fehler: 'Für dieses Konto ist kein gültiges Profil hinterlegt. Bitte den Administrator kontaktieren.',
      });
    }

    setzeSitzungCookies(req, res, data.session);
    logAuthInfo(vorgangsId, `Login ok | rolle=${profil.role} dauer=${Date.now() - start}ms`);
    res.json({
      ok: true,
      role: profil.role,
      weiter: profil.role === ROLLEN.STAFF ? '/staff' : '/customer',
      name: profil.display_name || profil.username || '',
    });
  } catch (err) {
    logAuthErr(vorgangsId, `Login Fehler: ${String(err?.message || 'unbekannt')}`);
    res.status(500).json({ fehler: 'Anmeldung derzeit nicht möglich. Bitte später erneut versuchen.' });
  }
});

authRouter.post('/api/auth/logout', authentifiziere, async (req, res) => {
  const vorgangsId = authVorgangsId();
  const rolle = req.auth?.profil?.role || 'unbekannt';
  if (req.auth) {
    // Access-Token aus dem Cookie serverseitig widerrufen.
    try {
      const token = leseCookies(req)['gcp_sb_access'];
      await widerrufeToken(token);
    } catch {
      // optional
    }
  }
  loescheSitzungCookies(req, res);
  logAuthInfo(vorgangsId, `Logout | rolle=${rolle}`);
  res.json({ ok: true });
});

/* ============================================================
   Eigene Sitzung
   ============================================================ */

authRouter.get('/api/auth/me', authentifiziere, nurApi(), (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    email: req.auth.user.email || '',
    role: req.auth.profil.role,
    name: req.auth.profil.display_name || req.auth.profil.username || '',
  });
});

/* ============================================================
   Mitarbeiter-Dashboard (nur staff)
   ============================================================ */

const STAFF = [authentifiziere, nurApi(ROLLEN.STAFF)];

// Kennzahlen auf Basis der übergebenen Teileanfragen (part_requests).
// Nur bestätigte/übergebene Anfragen zählen (details.submitted = true).
authRouter.get('/api/staff/metrics', ...STAFF, async (req, res) => {
  try {
    const tagesbeginn = new Date();
    tagesbeginn.setHours(0, 0, 0, 0);

    const [anfragen, kunden] = await Promise.all([
      supabaseAdmin.from('part_requests').select('status, created_at, details').limit(2000),
      supabaseAdmin.from('profiles').select('*', { count: 'exact', head: true }).eq('role', ROLLEN.CUSTOMER),
    ]);

    const ersteFehler = [anfragen, kunden].find((r) => r.error);
    if (ersteFehler) {
      if (istSchemaFehler(ersteFehler.error)) return res.status(503).json({ fehler: datenbankHinweis() });
      return res.status(500).json({ fehler: 'Kennzahlen konnten nicht geladen werden.' });
    }

    const uebergeben = (anfragen.data || []).filter((a) => a.details && a.details.submitted === true);
    const offen = uebergeben.filter((a) => ['neu', 'in_bearbeitung', 'wartet_auf_kunde'].includes(a.status)).length;
    const heute = uebergeben.filter((a) => new Date(a.created_at) >= tagesbeginn).length;
    const inBearbeitung = uebergeben.filter((a) => a.status === 'in_bearbeitung').length;

    res.json({
      offeneAnfragen: offen,
      anfragenHeute: heute,
      kundenInsgesamt: kunden.count || 0,
      inBearbeitung,
    });
  } catch (err) {
    logAuthErr('-', `Kennzahlen Fehler: ${String(err?.message || 'unbekannt')}`);
    res.status(500).json({ fehler: 'Kennzahlen konnten nicht geladen werden.' });
  }
});

// Kundenliste mit Anfragenzahl, Suche nach Name/E-Mail.
authRouter.get('/api/staff/customers', ...STAFF, async (req, res) => {
  try {
    const suche = String(req.query.suche || '').trim().toLowerCase();

    const { data: profile, error } = await supabaseAdmin
      .from('profiles')
      .select('id, username, display_name, role, created_at')
      .eq('role', ROLLEN.CUSTOMER)
      .order('created_at', { ascending: false });
    if (error) {
      if (istSchemaFehler(error)) return res.status(503).json({ fehler: datenbankHinweis() });
      return res.status(500).json({ fehler: 'Kunden konnten nicht geladen werden.' });
    }

    // E-Mail-Adressen liegen in auth.users und werden über die Admin-API gelesen.
    const emails = new Map();
    try {
      const { data: nutzer } = await supabaseAdmin.auth.admin.listUsers({ page: 1, perPage: 1000 });
      for (const u of nutzer?.users || []) emails.set(u.id, u.email || '');
    } catch {
      // Ohne E-Mail-Liste bleiben E-Mails leer – kein harter Fehler.
    }

    // Übergebene Teileanfragen je Kunde zählen (details.submitted = true).
    const anfragenProKunde = new Map();
    const { data: anfragen } = await supabaseAdmin.from('part_requests').select('customer_id, details');
    for (const a of anfragen || []) {
      if (!a.details || a.details.submitted !== true) continue;
      anfragenProKunde.set(a.customer_id, (anfragenProKunde.get(a.customer_id) || 0) + 1);
    }

    let kunden = (profile || []).map((p) => ({
      id: p.id,
      name: p.display_name || p.username || 'Ohne Namen',
      email: emails.get(p.id) || '',
      role: p.role,
      registriertAm: p.created_at,
      anfragenAnzahl: anfragenProKunde.get(p.id) || 0,
    }));

    if (suche) {
      kunden = kunden.filter(
        (k) => k.name.toLowerCase().includes(suche) || k.email.toLowerCase().includes(suche)
      );
    }

    res.json({ kunden });
  } catch (err) {
    logAuthErr('-', `Kundenliste Fehler: ${String(err?.message || 'unbekannt')}`);
    res.status(500).json({ fehler: 'Kunden konnten nicht geladen werden.' });
  }
});

// Kundendetail: Profil, Fahrzeuge, Anfragen, Historie, Notizen.
authRouter.get('/api/staff/customers/:id', ...STAFF, async (req, res) => {
  try {
    const id = String(req.params.id || '');
    const { data: profil, error } = await supabaseAdmin
      .from('profiles')
      .select('id, username, display_name, role, created_at')
      .eq('id', id)
      .maybeSingle();
    if (error) {
      if (istSchemaFehler(error)) return res.status(503).json({ fehler: datenbankHinweis() });
      return res.status(500).json({ fehler: 'Kunde konnte nicht geladen werden.' });
    }
    if (!profil) return res.status(404).json({ fehler: 'Kunde nicht gefunden.' });

    let email = '';
    try {
      const { data } = await supabaseAdmin.auth.admin.getUserById(id);
      email = data?.user?.email || '';
    } catch {
      // optional
    }

    const [fahrzeuge, sessions, teilanfragen, ereignisse, notizen] = await Promise.all([
      supabaseAdmin.from('vehicles').select('*').eq('customer_id', id).order('created_at', { ascending: false }),
      supabaseAdmin.from('chat_sessions').select('id, title, status, vehicle_id, created_at, updated_at').eq('customer_id', id).order('updated_at', { ascending: false }),
      supabaseAdmin.from('part_requests').select('id, chat_session_id, status, category, position, side, quantity, customer_note, details, created_at, updated_at').eq('customer_id', id).order('created_at', { ascending: false }),
      supabaseAdmin.from('request_events').select('id, request_id, event_type, actor_id, details, created_at').eq('customer_id', id).order('created_at', { ascending: false }).limit(100),
      supabaseAdmin.from('customer_notes').select('id, author_id, content, created_at').eq('customer_id', id).order('created_at', { ascending: false }),
    ]);

    const schemaFehler = [fahrzeuge, sessions, teilanfragen, ereignisse, notizen].find((r) => r.error);
    if (schemaFehler && istSchemaFehler(schemaFehler.error)) {
      return res.status(503).json({ fehler: datenbankHinweis() });
    }

    const sessionTitel = new Map((sessions.data || []).map((s) => [s.id, s.title]));

    // Nur übergebene Teileanfragen erscheinen als Anfragen (details.submitted = true).
    const anfragen = (teilanfragen.data || [])
      .filter((a) => a.details && a.details.submitted === true)
      .map((a) => ({
        id: a.id,
        status: a.status,
        title: sessionTitel.get(a.chat_session_id) || 'Teileanfrage',
        category: a.category || '',
        created_at: a.created_at,
        updated_at: a.updated_at,
      }));

    const chats = (sessions.data || []).map((s) => ({
      id: s.id,
      title: s.title,
      status: s.status,
      updated_at: s.updated_at,
    }));

    res.json({
      kunde: {
        id: profil.id,
        name: profil.display_name || profil.username || 'Ohne Namen',
        email,
        role: profil.role,
        registriertAm: profil.created_at,
      },
      fahrzeuge: fahrzeuge.data || [],
      anfragen,
      chats,
      ereignisse: ereignisse.data || [],
      notizen: notizen.data || [],
    });
  } catch (err) {
    logAuthErr('-', `Kundendetail Fehler: ${String(err?.message || 'unbekannt')}`);
    res.status(500).json({ fehler: 'Kunde konnte nicht geladen werden.' });
  }
});

// Notiz zu einem Kunden hinterlegen.
authRouter.post('/api/staff/customers/:id/notes', ...STAFF, async (req, res) => {
  try {
    const id = String(req.params.id || '');
    const inhalt = String(req.body?.content || '').trim();
    if (!inhalt) return res.status(400).json({ fehler: 'Bitte einen Notiztext eingeben.' });
    if (inhalt.length > 2000) return res.status(400).json({ fehler: 'Die Notiz ist zu lang (maximal 2000 Zeichen).' });

    const { data, error } = await supabaseAdmin
      .from('customer_notes')
      .insert({ customer_id: id, author_id: req.auth.user.id, content: inhalt })
      .select('id, author_id, content, created_at')
      .single();
    if (error) {
      if (istSchemaFehler(error)) return res.status(503).json({ fehler: datenbankHinweis() });
      return res.status(500).json({ fehler: 'Notiz konnte nicht gespeichert werden.' });
    }
    res.json({ ok: true, notiz: data });
  } catch {
    res.status(500).json({ fehler: 'Notiz konnte nicht gespeichert werden.' });
  }
});

// Fahrzeugübersicht (optional gefiltert nach Kunde).
authRouter.get('/api/staff/vehicles', ...STAFF, async (req, res) => {
  try {
    let abfrage = supabaseAdmin.from('vehicles').select('*').order('created_at', { ascending: false }).limit(200);
    const kundenId = String(req.query.kundeId || '').trim();
    if (kundenId) abfrage = abfrage.eq('customer_id', kundenId);
    const { data, error } = await abfrage;
    if (error) {
      if (istSchemaFehler(error)) return res.status(503).json({ fehler: datenbankHinweis() });
      return res.status(500).json({ fehler: 'Fahrzeuge konnten nicht geladen werden.' });
    }
    res.json({ fahrzeuge: data || [] });
  } catch {
    res.status(500).json({ fehler: 'Fahrzeuge konnten nicht geladen werden.' });
  }
});

/* ============================================================
   Kundenportal (nur customer)
   ============================================================ */

authRouter.get('/api/customer/uebersicht', authentifiziere, nurApi(ROLLEN.CUSTOMER), async (req, res) => {
  try {
    const id = req.auth.user.id;
    const [fahrzeuge, anfragen] = await Promise.all([
      supabaseAdmin.from('vehicles').select('id').eq('customer_id', id),
      supabaseAdmin.from('part_requests').select('id, details').eq('customer_id', id),
    ]);
    const fehler = [fahrzeuge, anfragen].find((r) => r.error);
    if (fehler && istSchemaFehler(fehler.error)) return res.status(503).json({ fehler: datenbankHinweis() });
    const uebergeben = (anfragen.data || []).filter((a) => a.details && a.details.submitted === true);
    res.json({
      fahrzeuge: (fahrzeuge.data || []).length,
      anfragen: uebergeben.length,
    });
  } catch {
    res.status(500).json({ fehler: 'Übersicht konnte nicht geladen werden.' });
  }
});
