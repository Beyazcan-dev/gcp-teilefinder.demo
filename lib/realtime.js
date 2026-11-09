/**
 * Echtzeit-Brücke (Supabase Realtime -> Browser) für den Live-Support-Chat.
 *
 * Warum eine Brücke statt direktem Realtime im Browser?
 * - Der Browser erhält in dieser Anwendung bewusst KEINEN Supabase-Schlüssel
 *   (weder Anon- noch Service-Key). Das Frontend spricht nur mit diesem Server.
 * - Diese Route öffnet pro angemeldetem Nutzer einen Server-Sent-Events (SSE)
 *   Stream. Serverseitig wird Supabase Realtime im Namen des Nutzers abonniert
 *   (Anon-Key + Access-Token des Nutzers) – dadurch greifen die RLS-Policies:
 *   Kunden empfangen nur Änderungen ihrer eigenen Chats, Mitarbeiter alle für
 *   sie sichtbaren Anfragen. Der Service-Role-Key wird NIE verwendet.
 *
 * Fallback: Bricht die Verbindung ab, lädt das Frontend die Daten beim
 * erneuten Öffnen/Reconnect wieder aus der Datenbank (siehe customer.js/staff.js).
 */

import express from 'express';
import { authentifiziere, nurApi } from './auth.js';
import {
  realtimeClientFuerBenutzer,
  supabaseKonfiguriert,
  ROLLEN,
  logAuthErr,
  authVorgangsId,
} from './supabase.js';

export const realtimeRouter = express.Router();

const TABELLEN = ['chat_messages', 'chat_sessions', 'part_requests'];

realtimeRouter.get('/api/realtime/stream', authentifiziere, nurApi(), (req, res) => {
  const vorgangsId = authVorgangsId();
  const rolle = req.auth?.profil?.role;

  if (rolle !== ROLLEN.CUSTOMER && rolle !== ROLLEN.STAFF) {
    return res.status(403).json({ fehler: 'Kein Zugriff auf diesen Bereich.' });
  }
  if (!supabaseKonfiguriert) {
    return res.status(503).json({ fehler: 'Echtzeit ist derzeit nicht verfügbar.' });
  }

  const client = realtimeClientFuerBenutzer(req.auth?.accessToken);
  if (!client) {
    return res.status(503).json({ fehler: 'Echtzeit ist derzeit nicht verfügbar.' });
  }

  // Kein Server-Timeout für diese langlebige Antwort.
  res.setTimeout(0);
  if (req.socket && typeof req.socket.setTimeout === 'function') req.socket.setTimeout(0);

  res.set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();
  res.write('retry: 5000\n\n');
  res.write(`event: bereit\ndata: ${JSON.stringify({ rolle })}\n\n`);

  let geschlossen = false;

  function sende(name, daten) {
    if (geschlossen) return;
    try {
      res.write(`event: ${name}\ndata: ${JSON.stringify(daten)}\n\n`);
    } catch {
      // Verbindung bereits weg – Aufräumen erfolgt über 'close'.
    }
  }

  const channel = client.channel(`support-${req.auth.user.id.slice(0, 8)}-${Date.now()}`);
  for (const tabelle of TABELLEN) {
    channel.on(
      'postgres_changes',
      { event: '*', schema: 'public', table: tabelle },
      (nutzlast) => {
        sende('aenderung', {
          tabelle,
          typ: nutzlast?.eventType || 'UNKNOWN',
          neu: nutzlast?.new || null,
          alt: nutzlast?.old || null,
        });
      }
    );
  }

  channel.subscribe((status) => {
    sende('status', { status });
    if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
      logAuthErr(vorgangsId, `Realtime-Kanal Problem | rolle=${rolle} status=${status}`);
    }
  });

  const herzschlag = setInterval(() => {
    if (geschlossen) return;
    try {
      res.write(': ping\n\n');
    } catch {
      // ignorieren – 'close' räumt auf
    }
  }, 25000);

  req.on('close', () => {
    geschlossen = true;
    clearInterval(herzschlag);
    try {
      client.removeChannel(channel);
    } catch {
      // optional
    }
    try {
      if (client.realtime && typeof client.realtime.disconnect === 'function') {
        client.realtime.disconnect();
      }
    } catch {
      // optional
    }
    try {
      res.end();
    } catch {
      // optional
    }
  });
});
