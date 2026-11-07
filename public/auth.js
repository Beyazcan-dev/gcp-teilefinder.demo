/* ============================================================
   Anmeldung (Login-Seite)
   - Formular absenden, an /api/auth/login senden
   - Fehler als verständlichen deutschen Text anzeigen
   - Bei Erfolg zur Zielseite weiterleiten
   Kein Auto-Login, keine Passwort-Reset-Funktion.
   ============================================================ */
(function () {
  'use strict';

  var form = document.getElementById('loginForm');
  var emailFeld = document.getElementById('email');
  var passwortFeld = document.getElementById('password');
  var fehlerBox = document.getElementById('loginFehler');
  var button = document.getElementById('loginBtn');

  function zeigeFehler(text) {
    fehlerBox.textContent = text;
    fehlerBox.hidden = false;
  }

  function versteckeFehler() {
    fehlerBox.textContent = '';
    fehlerBox.hidden = true;
  }

  // Hinweis aus der URL (?fehler=profil) übernehmen.
  try {
    var parameter = new URLSearchParams(window.location.search);
    if (parameter.get('fehler') === 'profil') {
      zeigeFehler('Für dieses Konto ist kein gültiges Profil hinterlegt. Bitte den Administrator kontaktieren.');
    }
  } catch (e) {
    // Ohne URLSearchParams bleibt die Fehlermeldung einfach verborgen.
  }

  form.addEventListener('submit', function (ereignis) {
    ereignis.preventDefault();
    versteckeFehler();

    var email = emailFeld.value.trim();
    var passwort = passwortFeld.value;

    if (!email || !passwort) {
      zeigeFehler('Bitte E-Mail und Passwort eingeben.');
      return;
    }

    button.disabled = true;
    button.textContent = 'Anmeldung läuft …';

    fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ email: email, password: passwort })
    })
      .then(function (antwort) {
        return antwort
          .json()
          .catch(function () { return {}; })
          .then(function (json) {
            return { status: antwort.status, json: json || {} };
          });
      })
      .then(function (ergebnis) {
        var json = ergebnis.json;
        if (ergebnis.status === 200 && json.ok) {
          window.location.assign(json.weiter || '/login');
          return;
        }
        // Nur die vom Server gelieferte, verständliche Meldung anzeigen.
        zeigeFehler(json.fehler || 'Anmeldung ist derzeit nicht möglich. Bitte später erneut versuchen.');
      })
      .catch(function () {
        zeigeFehler('Anmeldung ist derzeit nicht möglich. Bitte später erneut versuchen.');
      })
      .then(function () {
        button.disabled = false;
        button.textContent = 'Anmelden';
      });
  });
})();
