/* ============================================================
   Push-Client – GCP Teilefinder (Kunde + Mitarbeiter)

   Aufgaben:
   - Service Worker registrieren.
   - Browser-Berechtigung NUR nach einer klaren Nutzeraktion anfragen
     (Klick auf den Button „Benachrichtigungen aktivieren“).
   - Subscription erzeugen und dem angemeldeten Konto melden.
   - Dem Server melden, welcher Chat aktiv geöffnet ist (Präsenz-Heartbeat),
     damit Push nur bei nicht geöffnetem Chat versendet wird.
   Enthält bewusst KEINE Geheimnisse (nur den öffentlichen VAPID-Schlüssel,
   den der Server liefert).
   ============================================================ */
(function () {
  'use strict';

  var BTN_ID = 'pushBtn';
  var STATUS_ID = 'pushStatus';
  var HERZSCHLAG_MS = 20000;

  var herzschlagTimer = null;
  var offenerChatId = null;

  function unterstuetzt() {
    return ('serviceWorker' in navigator) && ('PushManager' in window) && ('Notification' in window);
  }

  function setzeStatus(text) {
    var el = document.getElementById(STATUS_ID);
    if (el) el.textContent = text || '';
  }

  function zeigeButton(sichtbar, beschriftung) {
    var btn = document.getElementById(BTN_ID);
    if (!btn) return;
    btn.hidden = !sichtbar;
    if (beschriftung) btn.textContent = beschriftung;
  }

  function holeJson(url, optionen) {
    var opts = optionen || {};
    var konfiguration = {
      method: opts.method || 'GET',
      credentials: 'same-origin'
    };
    if (opts.body) {
      konfiguration.headers = { 'Content-Type': 'application/json' };
      konfiguration.body = JSON.stringify(opts.body);
    }
    return fetch(url, konfiguration).then(function (antwort) {
      return antwort.json().catch(function () { return {}; }).then(function (json) {
        return { status: antwort.status, json: json || {} };
      });
    });
  }

  // Base64-URL (VAPID) in ein Uint8Array umwandeln (Web-Push-Standard).
  function urlBase64ToUint8Array(base64String) {
    var padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    var base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    var rohdaten = window.atob(base64);
    var ausgabe = new Uint8Array(rohdaten.length);
    for (var i = 0; i < rohdaten.length; i++) ausgabe[i] = rohdaten.charCodeAt(i);
    return ausgabe;
  }

  function registriereWorker() {
    return navigator.serviceWorker.register('/sw.js');
  }

  function holeRegistrierung() {
    return navigator.serviceWorker.getRegistration('/').then(function (reg) {
      return reg || registriereWorker();
    });
  }

  // Subscription erzeugen (und bei Schlüsselwechsel neu aufbauen) + an Server senden.
  function erzeugeUndMeldeSubscription(key) {
    return holeRegistrierung().then(function (reg) {
      return reg.pushManager.getSubscription().then(function (vorhanden) {
        if (vorhanden) return vorhanden;
        return reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(key)
        });
      });
    }).then(function (sub) {
      if (!sub) throw new Error('keine-subscription');
      return holeJson('/api/push/subscribe', { method: 'POST', body: { subscription: sub.toJSON() } });
    });
  }

  // Wird nur über den Button (klare Nutzeraktion) aufgerufen.
  function aktiviereNachKlick() {
    if (!unterstuetzt()) {
      setzeStatus('Dein Browser unterstützt keine Benachrichtigungen.');
      return Promise.resolve();
    }
    if (Notification.permission === 'denied') {
      setzeStatus('Benachrichtigungen sind im Browser blockiert. Bitte dort erlauben.');
      return Promise.resolve();
    }

    var frage = (Notification.permission === 'granted')
      ? Promise.resolve('granted')
      : Notification.requestPermission();

    return frage.then(function (erlaubnis) {
      if (erlaubnis !== 'granted') {
        setzeStatus('Benachrichtigungen wurden nicht erlaubt.');
        return null;
      }
      return holeJson('/api/push/public-key').then(function (r) {
        var key = (r.json && r.json.key) || '';
        if (!r.json || r.json.enabled !== true || !key) {
          meldeProblem(r);
          return null;
        }
        return erzeugeUndMeldeSubscription(key).then(function () {
          setzeStatus('Benachrichtigungen sind aktiv.');
          zeigeButton(false);
        });
      });
    }).catch(function () {
      setzeStatus('Benachrichtigungen konnten nicht aktiviert werden.');
    });
  }

  // Zeigt die KONKRETE Ursache an, statt jeden Fehler als "nicht verfügbar"
  // zu maskieren. Der Button bleibt sichtbar, damit die Aktion wiederholbar ist.
  function meldeProblem(r) {
    var status = r && typeof r.status === 'number' ? r.status : 0;
    if (status === 0) {
      setzeStatus('Benachrichtigungen konnten nicht geladen werden (keine Verbindung). Bitte Seite neu laden.');
    } else if (status === 401) {
      setzeStatus('Für Benachrichtigungen bitte erneut anmelden (Sitzung abgelaufen).');
    } else if (status === 404) {
      setzeStatus('Der Server kennt die Benachrichtigungs-Route nicht – Server bitte neu starten.');
    } else if (status === 503) {
      setzeStatus('Benachrichtigungen sind am Server nicht bereit.');
    } else if (r && r.json && r.json.enabled === false) {
      setzeStatus('Benachrichtigungen sind am Server nicht konfiguriert (VAPID-Schlüssel fehlen).');
    } else {
      setzeStatus('Benachrichtigungen sind derzeit nicht verfügbar (HTTP ' + status + ').');
    }
    zeigeButton(true, 'Benachrichtigungen aktivieren');
  }

  // Beim Laden prüfen: Falls bereits erlaubt, Subscription erneut an den Server
  // melden (aktualisiert z. B. ein abgelaufenes last_seen/updated_at).
  function pruefeStatus() {
    return holeJson('/api/push/public-key').then(function (r) {
      if (!r.json || r.json.enabled !== true || !r.json.key) {
        meldeProblem(r);
        return;
      }
      if (Notification.permission === 'granted') {
        return erzeugeUndMeldeSubscription(r.json.key).then(function () {
          setzeStatus('Benachrichtigungen sind aktiv.');
          zeigeButton(false);
        }).catch(function () {
          zeigeButton(true, 'Benachrichtigungen aktivieren');
        });
      }
      if (Notification.permission === 'denied') {
        setzeStatus('Benachrichtigungen sind im Browser blockiert.');
        zeigeButton(false);
        return;
      }
      zeigeButton(true, 'Benachrichtigungen aktivieren');
      setzeStatus('Aktiviere Benachrichtigungen, um neue Nachrichten sofort zu erhalten.');
    }).catch(function () {
      meldeProblem({ status: 0 });
    });
  }

  /* ===== Präsenz (welcher Chat ist aktiv offen) ===== */

  function sendePraesenz() {
    var wert = (document.visibilityState === 'visible') ? offenerChatId : null;
    return holeJson('/api/presence', {
      method: 'POST',
      body: { chatSessionId: wert }
    }).catch(function () { /* Präsenz ist unkritisch */ });
  }

  function meldeOffenenChat(sessionId) {
    offenerChatId = sessionId || null;
    sendePraesenz();
    if (!herzschlagTimer) {
      herzschlagTimer = window.setInterval(sendePraesenz, HERZSCHLAG_MS);
    }
  }

  function beendeChat() {
    offenerChatId = null;
    sendePraesenz();
    if (herzschlagTimer) {
      window.clearInterval(herzschlagTimer);
      herzschlagTimer = null;
    }
  }

  function bindeEreignisse() {
    var btn = document.getElementById(BTN_ID);
    if (btn) {
      btn.addEventListener('click', function () { aktiviereNachKlick(); });
    }
    document.addEventListener('visibilitychange', function () {
      if (offenerChatId) sendePraesenz();
    });
    window.addEventListener('beforeunload', function () {
      if (!offenerChatId) return;
      // Best-effort: Präsenz beim Verlassen freigeben.
      try {
        var daten = JSON.stringify({ chatSessionId: null });
        if (navigator.sendBeacon) navigator.sendBeacon('/api/presence', new Blob([daten], { type: 'application/json' }));
      } catch (e) { /* ignorieren */ }
    });
  }

  function init() {
    bindeEreignisse();

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', function (event) {
        if (event.data && event.data.typ === 'gcp-navigate' && event.data.url) {
          window.location.assign(event.data.url);
        }
      });
    }

    if (!unterstuetzt()) {
      setzeStatus('Dein Browser unterstützt keine Benachrichtigungen.');
      zeigeButton(false);
      return;
    }
    pruefeStatus();
  }

  window.GCPPush = {
    init: init,
    unterstuetzt: unterstuetzt,
    meldeOffenenChat: meldeOffenenChat,
    beendeChat: beendeChat
  };
})();
