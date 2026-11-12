/**
 * Web-Push (Service Worker + Push API) – ausschließlich serverseitig.
 *
 * - Der private VAPID-Schlüssel bleibt IMMER auf dem Server (aus .env). Ins
 *   Frontend gelangt nur der öffentliche VAPID-Schlüssel.
 * - Subscriptions werden konto-gebunden in public.push_subscriptions abgelegt
 *   (Zugriff nur über die Service-Role; der Browser hat keinen Supabase-Key).
 * - Beim Versand gilt: Es wird NICHT gepusht, wenn der Empfänger den betroffenen
 *   Chat gerade aktiv geöffnet hat (siehe lib/presence.js).
 * - Ungültige Subscriptions (HTTP 404/410) werden automatisch entfernt.
 */

import express from 'express';
import * as webPush from 'web-push';
import {
  supabaseAdmin,
  supabaseKonfiguriert,
  ROLLEN,
  logAuthErr,
} from './supabase.js';
import { authentifiziere, nurApi } from './auth.js';
import { hatChatOffen, meldeOffenenChat, beendeChat } from './presence.js';

export const pushRouter = express.Router();

/* ---------- VAPID-Konfiguration ------------------------------------------- */

const VAPID_PUBLIC = String(process.env.VAPID_PUBLIC_KEY || '').trim();
const VAPID_PRIVATE = String(process.env.VAPID_PRIVATE_KEY || '').trim();
const VAPID_SUBJECT = String(process.env.VAPID_SUBJECT || 'mailto:admin@gcp-teilefinder.de').trim();

let vapidBereit = false;
if (
  VAPID_PUBLIC &&
  VAPID_PRIVATE &&
  webPush &&
  typeof webPush.setVapidDetails === 'function'
) {
  try {
    webPush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC, VAPID_PRIVATE);
    vapidBereit = true;
  } catch {
    logAuthErr('-', 'Web-Push: VAPID-Konfiguration ungültig – Push ist deaktiviert.');
  }
}

export const pushKonfiguriert = Boolean(vapidBereit && supabaseKonfiguriert);

/* ---------- Subscription-Speicher (Service-Role) -------------------------- */

async function speichereSubscription(userId, rolle, sub, userAgent) {
  if (!supabaseAdmin || !userId || !sub || !sub.endpoint) return false;
  const p256dh = sub.keys && sub.keys.p256dh ? String(sub.keys.p256dh) : '';
  const auth = sub.keys && sub.keys.auth ? String(sub.keys.auth) : '';
  if (!p256dh || !auth) return false;

  const jetzt = new Date().toISOString();
  const { error } = await supabaseAdmin
    .from('push_subscriptions')
    .upsert(
      {
        user_id: userId,
        role: rolle || null,
        endpoint: sub.endpoint,
        p256dh,
        auth,
        user_agent: userAgent ? String(userAgent).slice(0, 300) : null,
        updated_at: jetzt,
        last_seen_at: jetzt,
      },
      { onConflict: 'endpoint' }
    );
  if (error) {
    logAuthErr('-', `Web-Push: Subscription konnte nicht gespeichert werden | code=${error.code || 'n/a'}`);
    return false;
  }
  return true;
}

async function entferneSubscription(endpoint) {
  if (!supabaseAdmin || !endpoint) return;
  await supabaseAdmin.from('push_subscriptions').delete().eq('endpoint', endpoint);
}

async function entferneSubscriptionFuerUser(userId, endpoint) {
  if (!supabaseAdmin || !endpoint) return;
  let abfrage = supabaseAdmin.from('push_subscriptions').delete().eq('endpoint', endpoint);
  if (userId) abfrage = abfrage.eq('user_id', userId);
  await abfrage;
}

/* ---------- Versand ------------------------------------------------------- */

// Sendet an alle Geräte eines Nutzers; entfernt abgelaufene Subscriptions.
async function sendeAnUser(userId, nutzdaten) {
  if (!pushKonfiguriert || !userId) return;
  const { data, error } = await supabaseAdmin
    .from('push_subscriptions')
    .select('endpoint, p256dh, auth')
    .eq('user_id', userId);
  if (error || !data || data.length === 0) return;

  for (const zeile of data) {
    const sub = {
      endpoint: zeile.endpoint,
      keys: { p256dh: zeile.p256dh, auth: zeile.auth },
    };
    try {
      await webPush.sendNotification(sub, nutzdaten);
    } catch (err) {
      const code = err && err.statusCode;
      if (code === 404 || code === 410) {
        // Subscription existiert nicht mehr -> entfernen.
        await entferneSubscription(zeile.endpoint);
      }
      // Andere Fehler (z. B. 429) bewusst nicht weiter eskalieren.
    }
  }
}

function baueNutzdaten({ titel, text, url, tag }) {
  return JSON.stringify({
    titel: titel || 'GCP Teilefinder',
    text: text || '',
    url: url || '/',
    tag: tag || 'gcp-chat',
  });
}

/* ---------- Öffentliche Helfer für lib/chat.js ---------------------------- */

/** Benachrichtigt einen Kunden (Klick öffnet den richtigen Chat). */
export async function benachrichtigeKunde(customerId, { sessionId, titel, text }) {
  if (!pushKonfiguriert || !customerId) return;
  // Kein Push, wenn der Kunde den Chat gerade aktiv geöffnet hat.
  if (sessionId && hatChatOffen(customerId, sessionId)) return;
  const url = sessionId ? `/customer?chat=${encodeURIComponent(sessionId)}` : '/customer';
  const tag = sessionId ? `chat-${sessionId}` : 'gcp-chat';
  await sendeAnUser(customerId, baueNutzdaten({ titel, text, url, tag }));
}

/** Benachrichtigt einen bestimmten Mitarbeiter. */
export async function benachrichtigeMitarbeiter(staffId, { sessionId, anfrageId, titel, text }) {
  if (!pushKonfiguriert || !staffId) return;
  // Kein Push, wenn der Mitarbeiter den Chat gerade aktiv geöffnet hat.
  if (sessionId && hatChatOffen(staffId, sessionId)) return;
  const url = anfrageId ? `/staff?anfrage=${encodeURIComponent(anfrageId)}` : '/staff';
  const tag = sessionId ? `chat-${sessionId}` : 'gcp-chat';
  await sendeAnUser(staffId, baueNutzdaten({ titel, text, url, tag }));
}

/** Benachrichtigt alle Mitarbeiter (z. B. bei einer neuen Teileanfrage). */
export async function benachrichtigeAlleMitarbeiter({ sessionId, anfrageId, titel, text }) {
  if (!pushKonfiguriert || !supabaseAdmin) return;
  const { data } = await supabaseAdmin.from('profiles').select('id').eq('role', ROLLEN.STAFF);
  const url = anfrageId ? `/staff?anfrage=${encodeURIComponent(anfrageId)}` : '/staff';
  const tag = sessionId ? `chat-${sessionId}` : 'gcp-chat';
  const nutzdaten = baueNutzdaten({ titel, text, url, tag });
  for (const profil of data || []) {
    if (sessionId && hatChatOffen(profil.id, sessionId)) continue;
    await sendeAnUser(profil.id, nutzdaten);
  }
}

/* ---------- API-Endpunkte -------------------------------------------------- */

const ANGEMELDET = [authentifiziere, nurApi()];

// Konfigurations-/Statusantworten nie cachen – sonst kann der Browser nach einer
// Serveränderung eine veraltete "enabled:false"-Antwort weiterverwenden.
pushRouter.use('/api/push', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

// Öffentlicher VAPID-Schlüssel (kein Geheimnis) für die Subscription im Browser.
pushRouter.get('/api/push/public-key', ...ANGEMELDET, (req, res) => {
  res.json({ enabled: pushKonfiguriert, key: pushKonfiguriert ? VAPID_PUBLIC : '' });
});

// Subscription des angemeldeten Kontos speichern bzw. aktualisieren.
pushRouter.post('/api/push/subscribe', ...ANGEMELDET, async (req, res) => {
  if (!supabaseKonfiguriert) return res.status(503).json({ fehler: 'Der Dienst ist derzeit nicht verfügbar.' });
  const sub = req.body && req.body.subscription;
  if (!sub || !sub.endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) {
    return res.status(400).json({ fehler: 'Ungültige Push-Subscription.' });
  }
  const rolle = req.auth?.profil?.role || null;
  const ok = await speichereSubscription(req.auth.user.id, rolle, sub, req.headers['user-agent']);
  if (!ok) return res.status(500).json({ fehler: 'Die Benachrichtigung konnte nicht gespeichert werden.' });
  res.json({ ok: true });
});

// Subscription entfernen (Abmelden des Geräts).
pushRouter.post('/api/push/unsubscribe', ...ANGEMELDET, async (req, res) => {
  const endpoint = req.body && req.body.endpoint ? String(req.body.endpoint).trim() : '';
  if (!endpoint) return res.status(400).json({ fehler: 'Es wurde kein Endpunkt angegeben.' });
  await entferneSubscriptionFuerUser(req.auth.user.id, endpoint);
  res.json({ ok: true });
});

// Präsenz melden: welcher Chat ist gerade aktiv geöffnet? (null = keiner)
pushRouter.post('/api/presence', ...ANGEMELDET, (req, res) => {
  const chatSessionId = req.body && req.body.chatSessionId ? String(req.body.chatSessionId).trim() : '';
  if (chatSessionId) meldeOffenenChat(req.auth.user.id, chatSessionId);
  else beendeChat(req.auth.user.id);
  res.json({ ok: true });
});
