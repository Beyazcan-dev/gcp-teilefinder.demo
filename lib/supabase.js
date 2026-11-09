/**
 * Zentrale Supabase-Anbindung (ausschließlich serverseitig).
 *
 * - Der Service-Role-Key bleibt IMMER auf dem Server. Er verlässt den
 *   Server nicht – nicht ins Frontend, nicht in Fehlermeldungen, nicht ins Log.
 * - Der Browser erhält in dieser Anwendung überhaupt keinen Schlüssel: das
 *   Frontend spricht nur mit diesem Express-Server (/api/...). Damit ist
 *   ausgeschlossen, dass Anon-/Service-Keys im Client landen.
 * - Keine Passwörter werden gespeichert; Login und Session laufen über
 *   Supabase Auth (signInWithPassword / getUser / refreshSession).
 */

import { createClient } from '@supabase/supabase-js';

/* ---------- Konfiguration ------------------------------------------------- */

// Toleranz für einen häufigen Tippfehler in der .env:
// z. B. "SUPABASE_URL=https://..." als Wert -> führendes "SUPABASE_URL=" entfernen.
function saeubereWert(name, roh) {
  let wert = String(roh == null ? '' : roh).trim();
  const doppelt = new RegExp(`^${name}\\s*=\\s*`, 'i');
  if (doppelt.test(wert)) wert = wert.replace(doppelt, '').trim();
  return wert;
}

const SUPABASE_URL = saeubereWert('SUPABASE_URL', process.env.SUPABASE_URL).replace(/\/+$/, '');
const SUPABASE_ANON_KEY = saeubereWert('SUPABASE_ANON_KEY', process.env.SUPABASE_ANON_KEY);
const SUPABASE_SERVICE_ROLE_KEY = saeubereWert('SUPABASE_SERVICE_ROLE_KEY', process.env.SUPABASE_SERVICE_ROLE_KEY);

export const supabaseKonfiguriert = Boolean(SUPABASE_URL && SUPABASE_ANON_KEY && SUPABASE_SERVICE_ROLE_KEY);

const CLIENT_OPTIONEN = {
  auth: {
    // Serverseitig bewusst zustandslos: keine persistierten Sitzungen,
    // kein automatisches Token-Refresh, keine URL-Auswertung.
    persistSession: false,
    autoRefreshToken: false,
    detectSessionInUrl: false,
  },
};

// Admin-Client: Service-Role-Key -> umgeht RLS, nur serverseitig verwenden.
export const supabaseAdmin = supabaseKonfiguriert
  ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, CLIENT_OPTIONEN)
  : null;

// Anon-Client: nur für den Passwort-Login (signInWithPassword) und Refresh.
export const supabaseAnon = supabaseKonfiguriert
  ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY, CLIENT_OPTIONEN)
  : null;

/**
 * Client im Namen eines angemeldeten Nutzers (Authorization-Header mit dessen
 * Access-Token). Damit gelten RLS-Policies UND Trigger, die auth.uid() auswerten.
 * Das ist für Statusänderungen erforderlich: die Statusschutz-Trigger erlauben
 * einen Wechsel nur, wenn public.ist_staff() gilt – der Service-Role-Client hat
 * keinen Nutzerbezug (auth.uid() = null) und würde daran scheitern.
 */
export function clientFuerBenutzer(accessToken) {
  if (!supabaseKonfiguriert || !accessToken) return null;
  return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    ...CLIENT_OPTIONEN,
    global: { headers: { Authorization: `Bearer ${accessToken}` } },
  });
}

/**
 * Client im Namen eines angemeldeten Nutzers – ausschließlich für Realtime.
 * Der Access-Token wird über die accessToken-Option an den Realtime-Client
 * übergeben, damit RLS-Policies auch für Änderungsnachrichten greifen. Der
 * Service-Role-Key wird hier bewusst NICHT verwendet und verlässt den Server nie.
 */
export function realtimeClientFuerBenutzer(accessToken) {
  if (!supabaseKonfiguriert || !accessToken) return null;
  return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    ...CLIENT_OPTIONEN,
    accessToken: async () => accessToken,
  });
}

/* ---------- Cookies ------------------------------------------------------- */

const ACCESS_COOKIE = 'gcp_sb_access';
const REFRESH_COOKIE = 'gcp_sb_refresh';
// Access-Token standardmäßig 1 h gültig; Cookie deshalb kurz halten.
const ACCESS_COOKIE_MAX_AGE = 60 * 60;

export function leseCookies(req) {
  const kopf = String(req.headers?.cookie || '');
  const out = {};
  if (!kopf) return out;
  for (const teil of kopf.split(';')) {
    const idx = teil.indexOf('=');
    if (idx < 0) continue;
    const name = teil.slice(0, idx).trim();
    const wert = teil.slice(idx + 1).trim();
    if (name) out[name] = decodeURIComponent(wert);
  }
  return out;
}

function cookieText(name, wert, maxAge, sicher) {
  const teile = [
    `${name}=${encodeURIComponent(wert)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ];
  if (sicher) teile.push('Secure');
  return teile.join('; ');
}

function istSicher(req) {
  // Secure nur, wenn tatsächlich über HTTPS ausgeliefert wird (z. B. Render).
  return req.secure || req.headers['x-forwarded-proto'] === 'https';
}

export function setzeSitzungCookies(req, res, session) {
  if (!session) return;
  const sicher = istSicher(req);
  const accessMax = Number(session.expires_in) > 0 ? Number(session.expires_in) : ACCESS_COOKIE_MAX_AGE;
  res.append('Set-Cookie', cookieText(ACCESS_COOKIE, session.access_token, accessMax, sicher));
  if (session.refresh_token) {
    // Refresh-Token länger gültig halten (30 Tage, Supabase-Standardgrenze).
    res.append('Set-Cookie', cookieText(REFRESH_COOKIE, session.refresh_token, 60 * 60 * 24 * 30, sicher));
  }
}

export function loescheSitzungCookies(req, res) {
  const sicher = istSicher(req);
  res.append('Set-Cookie', cookieText(ACCESS_COOKIE, '', 0, sicher));
  res.append('Set-Cookie', cookieText(REFRESH_COOKIE, '', 0, sicher));
}

/* ---------- Diagnose-Logging (ohne PII) ----------------------------------- */

// Gleiches Format wie in server.js, aber eigenständig (kein Zirkel-Import).
// Es werden NIE E-Mail-Adressen, Passwörter, Token oder Schlüssel geloggt.
function zeitstempel() {
  return new Date().toISOString();
}

function neuerAuthVorgang() {
  return 'a' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}

export function logAuthInfo(vorgangsId, meldung) {
  console.log(`[${zeitstempel()}][${vorgangsId}] ${meldung}`);
}

export function logAuthErr(vorgangsId, meldung) {
  console.error(`[${zeitstempel()}][${vorgangsId}] ${meldung}`);
}

export function authVorgangsId() {
  return neuerAuthVorgang();
}

/* ---------- Profil und Sitzung ------------------------------------------- */

export const ROLLEN = Object.freeze({ STAFF: 'staff', CUSTOMER: 'customer' });

/**
 * Liest Rolle und Anzeigename aus public.profiles.
 * Rückgabe: { role, username, display_name } oder null.
 */
export async function ladeProfil(userId) {
  if (!supabaseAdmin || !userId) return null;
  const { data, error } = await supabaseAdmin
    .from('profiles')
    .select('role, username, display_name')
    .eq('id', userId)
    .maybeSingle();
  if (error) return { fehler: true, role: null };
  if (!data) return null;
  const role = data.role === ROLLEN.STAFF ? ROLLEN.STAFF : data.role === ROLLEN.CUSTOMER ? ROLLEN.CUSTOMER : null;
  return { role, username: data.username || '', display_name: data.display_name || '' };
}

/**
 * Ermittelt die aktuelle Sitzung serverseitig.
 * - Access-Token aus dem httpOnly-Cookie wird bei Supabase Auth verifiziert (getUser).
 * - Ist er abgelaufen, wird per Refresh-Token erneuert und die Cookies neu gesetzt.
 * Rückgabe: { user, profil, accessToken } oder null. accessToken ist der gültige,
 * serverseitig verifizierte/erneuerte Token (für Aufrufe im Nutzerkontext).
 */
export async function holeSitzung(req, res) {
  if (!supabaseKonfiguriert) return null;
  const cookies = leseCookies(req);
  let accessToken = cookies[ACCESS_COOKIE] || '';
  const refreshToken = cookies[REFRESH_COOKIE] || '';

  let user = null;
  let gueltigerToken = '';

  if (accessToken) {
    const { data, error } = await supabaseAdmin.auth.getUser(accessToken);
    if (!error && data?.user) {
      user = data.user;
      gueltigerToken = accessToken;
    }
  }

  if (!user && refreshToken) {
    const { data, error } = await supabaseAnon.auth.refreshSession({ refresh_token: refreshToken });
    if (!error && data?.session && data?.user) {
      user = data.user;
      gueltigerToken = data.session.access_token;
      setzeSitzungCookies(req, res, data.session);
    }
  }

  if (!user) return null;

  const profil = await ladeProfil(user.id);
  if (!profil || profil.fehler) return { user, profil: null, accessToken: gueltigerToken };
  return { user, profil, accessToken: gueltigerToken };
}
