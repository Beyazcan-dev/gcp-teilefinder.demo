/* ============================================================
   Kundenportal
   - Sitzung prüfen (/api/auth/me), Begrüßung füllen, Scan-Hinweis,
     optionale Zähler aus /api/customer/uebersicht, Abmelden.
   Bewusst minimal: kein Zugang zu Mitarbeiterdaten.
   ============================================================ */
(function () {
  'use strict';

  function holeJson(url) {
    return fetch(url, { credentials: 'same-origin' }).then(function (antwort) {
      return antwort
        .json()
        .catch(function () { return {}; })
        .then(function (json) {
          return { status: antwort.status, json: json || {} };
        });
    });
  }

  function setzeText(id, text) {
    var knoten = document.getElementById(id);
    if (knoten) knoten.textContent = text;
  }

  function abmelden() {
    fetch('/api/auth/logout', {
      method: 'POST',
      credentials: 'same-origin'
    })
      .catch(function () { /* Weiterleitung erfolgt in jedem Fall */ })
      .then(function () {
        window.location.assign('/login');
      });
  }

  function starte() {
    // Scan-Button: nur ein Hinweis auf den späteren Schritt.
    document.getElementById('scanBtn').addEventListener('click', function () {
      var hinweis = document.getElementById('scanHinweis');
      hinweis.textContent = 'Fahrzeugschein-Scan folgt in einem späteren Schritt.';
      hinweis.hidden = false;
    });

    // Abmelden.
    document.getElementById('logoutBtn').addEventListener('click', abmelden);

    // Sitzung prüfen.
    holeJson('/api/auth/me')
      .then(function (r) {
        if (r.status === 401) {
          window.location.assign('/login');
          return;
        }
        var json = r.json || {};
        if (json.role !== 'customer') {
          window.location.assign('/staff');
          return;
        }
        var name = json.name || 'Kundin/Kunde';
        var email = json.email || '';
        setzeText('kundeName', name);
        setzeText('kundeNameGross', name);
        setzeText('kundeMail', email || 'Keine E-Mail hinterlegt');

        // Optionale Zähler – Fehler werden bewusst ignoriert.
        holeJson('/api/customer/uebersicht')
          .then(function (u) {
            var daten = u.json || {};
            setzeText('portalFahrzeuge', String(typeof daten.fahrzeuge === 'number' ? daten.fahrzeuge : 0));
            setzeText('portalAnfragen', String(typeof daten.anfragen === 'number' ? daten.anfragen : 0));
          })
          .catch(function () {
            setzeText('portalFahrzeuge', '0');
            setzeText('portalAnfragen', '0');
          });
      })
      .catch(function () {
        window.location.assign('/login');
      });
  }

  starte();
})();
