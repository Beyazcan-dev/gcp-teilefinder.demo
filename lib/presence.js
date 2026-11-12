/**
 * Präsenz: welcher Nutzer hat welchen Chat gerade aktiv geöffnet?
 *
 * Zweck: Web-Push wird nur dann versendet, wenn der Empfänger den betroffenen
 * Chat NICHT aktiv geöffnet hat (z. B. Tab geschlossen, anderer Chat offen oder
 * Tab im Hintergrund). Das Frontend meldet den Zustand über /api/presence und
 * hält ihn mit einem Herzschlag aktuell.
 *
 * Bewusst im Arbeitsspeicher (kein zusätzlicher DB-Verkehr). Bei einem einzelnen
 * Serverprozess ist das ausreichend; Einträge verfallen nach kurzer Zeit von
 * selbst, damit ein geschlossener Tab nicht dauerhaft als "offen" gilt.
 */

const PRASENZ_TTL_MS = 45000; // Frontend sendet ca. alle 20 s einen Herzschlag.

// userId -> { sessionId: string|null, ts: number }
const offeneChats = new Map();

/** Meldet, dass ein Nutzer den Chat aktiv geöffnet hat (oder null = keiner). */
export function meldeOffenenChat(userId, sessionId) {
  if (!userId) return;
  offeneChats.set(userId, { sessionId: sessionId || null, ts: Date.now() });
}

/** Meldet, dass der Nutzer keinen Chat mehr aktiv offen hat. */
export function beendeChat(userId) {
  if (!userId) return;
  offeneChats.set(userId, { sessionId: null, ts: Date.now() });
}

/** True, wenn der Nutzer genau diesen Chat aktuell aktiv geöffnet hat. */
export function hatChatOffen(userId, sessionId) {
  if (!userId || !sessionId) return false;
  const eintrag = offeneChats.get(userId);
  if (!eintrag) return false;
  if (Date.now() - eintrag.ts > PRASENZ_TTL_MS) {
    offeneChats.delete(userId);
    return false;
  }
  return eintrag.sessionId === sessionId;
}
