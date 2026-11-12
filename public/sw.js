/* ============================================================
   Service Worker – GCP Teilefinder
   - Empfängt Web-Push-Nachrichten und zeigt eine Benachrichtigung.
   - Klick auf die Benachrichtigung öffnet den richtigen Chat
     (Kunde: /customer?chat=<id>, Mitarbeiter: /staff?anfrage=<id>).
   Es werden hier bewusst KEINE Geheimnisse verwendet oder gespeichert.
   ============================================================ */
'use strict';

self.addEventListener('install', function () {
  self.skipWaiting();
});

self.addEventListener('activate', function (event) {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', function (event) {
  var daten = {};
  try {
    daten = event.data ? event.data.json() : {};
  } catch (e) {
    daten = { text: event.data ? event.data.text() : '' };
  }

  var titel = daten.titel || 'GCP Teilefinder';
  var optionen = {
    body: daten.text || 'Neue Nachricht',
    tag: daten.tag || 'gcp-chat',
    renotify: true,
    data: { url: daten.url || '/' }
  };

  event.waitUntil(self.registration.showNotification(titel, optionen));
});

self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  var ziel = (event.notification.data && event.notification.data.url) || '/';

  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then(function (liste) {
        // Bereits geöffnetes Fenster derselben Anwendung fokussieren und
        // dorthin navigieren – so wird kein zweiter Tab geöffnet.
        for (var i = 0; i < liste.length; i++) {
          var klient = liste[i];
          if (klient.url && klient.url.indexOf(self.location.origin) === 0) {
            if ('focus' in klient) klient.focus();
            if ('navigate' in klient) return klient.navigate(ziel);
            klient.postMessage({ typ: 'gcp-navigate', url: ziel });
            return undefined;
          }
        }
        return self.clients.openWindow(ziel);
      })
  );
});
