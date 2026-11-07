/* ============================================================
   Mitarbeiter-Dashboard
   - Sitzung prüfen (/api/auth/me), Reiter umschalten, Daten laden
   - Alle dynamischen Werte werden ausschließlich über textContent
     bzw. neu erzeugte DOM-Knoten gesetzt (kein innerHTML mit Daten).
   ============================================================ */
(function () {
  'use strict';

  /* ===== Hilfen ===== */

  // Zentrale Anfrage: immer JSON und immer mit Cookies (same-origin).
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
      return antwort
        .json()
        .catch(function () { return {}; })
        .then(function (json) {
          return { status: antwort.status, json: json || {} };
        });
    });
  }

  // Element mit optionaler Klasse und reinem Textinhalt erzeugen.
  function erzeuge(tag, klassen, text) {
    var knoten = document.createElement(tag);
    if (klassen) knoten.className = klassen;
    if (text !== undefined && text !== null) knoten.textContent = String(text);
    return knoten;
  }

  function leereKnoten(knoten) {
    while (knoten.firstChild) knoten.removeChild(knoten.firstChild);
  }

  var STATUS_LABELS = {
    neu: 'Neu',
    in_bearbeitung: 'In Bearbeitung',
    wartet_auf_kunde: 'Wartet auf Kunde',
    abgeschlossen: 'Abgeschlossen',
    abgebrochen: 'Abgebrochen'
  };
  var STATUS_REIHENFOLGE = ['neu', 'in_bearbeitung', 'wartet_auf_kunde', 'abgeschlossen', 'abgebrochen'];

  function statusKlasse(status) {
    switch (status) {
      case 'abgeschlossen': return 'status-ok';
      case 'abgebrochen': return 'status-danger';
      case 'in_bearbeitung': return 'status-warn';
      case 'wartet_auf_kunde': return 'status-warn';
      case 'neu': return 'status-info';
      default: return 'status-info';
    }
  }

  function statusBadge(status) {
    return erzeuge('span', 'status-badge ' + statusKlasse(status), STATUS_LABELS[status] || 'Unbekannt');
  }

  function formatiereDatum(wert) {
    if (!wert) return '–';
    var d = new Date(wert);
    if (isNaN(d.getTime())) return '–';
    return (
      d.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' }) +
      ', ' +
      d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })
    ) + ' Uhr';
  }

  function formatiereDatumKurz(wert) {
    if (!wert) return '–';
    var d = new Date(wert);
    if (isNaN(d.getTime())) return '–';
    return d.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
  }

  function zeile(label, wert, mono) {
    var row = erzeuge('div', 'row');
    row.appendChild(erzeuge('span', 'label', label));
    var inhalt = (wert === undefined || wert === null || wert === '') ? '–' : wert;
    row.appendChild(erzeuge('span', 'value' + (mono ? ' mono' : ''), inhalt));
    return row;
  }

  // Container füllen; bei leerer Liste den Leerhinweis zeigen.
  function fuellListe(containerId, leerId, eintraege, renderFn) {
    var container = document.getElementById(containerId);
    var leer = document.getElementById(leerId);
    leereKnoten(container);
    var liste = Array.isArray(eintraege) ? eintraege : [];
    if (liste.length === 0) {
      leer.hidden = false;
      return;
    }
    leer.hidden = true;
    for (var i = 0; i < liste.length; i++) {
      container.appendChild(renderFn(liste[i]));
    }
  }

  /* ===== Render-Funktionen ===== */

  function fahrzeugKarte(f) {
    var karte = erzeuge('article', 'item-karte');
    var titel = [f.make, f.model, f.variant].filter(Boolean).join(' ');
    var kopf = erzeuge('div', 'item-kopf');
    kopf.appendChild(erzeuge('span', 'item-titel', titel || 'Fahrzeug'));
    karte.appendChild(kopf);
    if (f.fin) karte.appendChild(zeile('FIN', f.fin, true));
    if (f.hsn || f.tsn) {
      karte.appendChild(zeile('HSN / TSN', [f.hsn, f.tsn].filter(Boolean).join(' / '), true));
    }
    if (f.first_registration) karte.appendChild(zeile('Erstzulassung', formatiereDatumKurz(f.first_registration)));
    if (f.fuel_type) karte.appendChild(zeile('Kraftstoff', f.fuel_type));
    if (f.engine_power) karte.appendChild(zeile('Leistung', f.engine_power));
    if (f.engine_displacement) karte.appendChild(zeile('Hubraum', f.engine_displacement));
    karte.appendChild(zeile('Hinterlegt', formatiereDatum(f.created_at)));
    return karte;
  }

  function anfrageKarte(a) {
    var karte = erzeuge('article', 'item-karte');
    var kopf = erzeuge('div', 'item-kopf');
    kopf.appendChild(erzeuge('span', 'item-titel', a.title || 'Ohne Titel'));
    kopf.appendChild(statusBadge(a.status));
    karte.appendChild(kopf);
    karte.appendChild(zeile('Erstellt', formatiereDatum(a.created_at)));
    if (a.updated_at) karte.appendChild(zeile('Aktualisiert', formatiereDatum(a.updated_at)));
    return karte;
  }

  // Verbindliche Event-Typen aus sql/schema.sql
  var EREIGNIS_LABELS = {
    anfrage_erstellt: 'Anfrage erstellt',
    fahrzeugdaten_geaendert: 'Fahrzeugdaten geändert',
    chat_nachricht: 'Nachricht',
    status_geaendert: 'Status geändert',
    mitarbeiter_zugewiesen: 'Mitarbeiter zugewiesen',
    notiz_hinzugefuegt: 'Notiz hinzugefügt'
  };

  function ereignisLabel(typ) {
    if (EREIGNIS_LABELS[typ]) return EREIGNIS_LABELS[typ];
    return String(typ || 'Ereignis').replace(/_/g, ' ');
  }

  function ereignisKarte(e) {
    var karte = erzeuge('div', 'item-karte');
    var kopf = erzeuge('div', 'item-kopf');
    kopf.appendChild(erzeuge('span', 'item-titel', ereignisLabel(e.event_type)));
    karte.appendChild(kopf);
    if (e.details) {
      var text = (typeof e.details === 'string') ? e.details : JSON.stringify(e.details);
      karte.appendChild(erzeuge('p', 'muted', text));
    }
    karte.appendChild(zeile('Zeitpunkt', formatiereDatum(e.created_at)));
    return karte;
  }

  function notizKarte(n) {
    var karte = erzeuge('div', 'item-karte');
    karte.appendChild(erzeuge('p', 'text-block', n.content || ''));
    karte.appendChild(zeile('Erstellt', formatiereDatum(n.created_at)));
    return karte;
  }

  function chatKarte(c) {
    var karte = erzeuge('div', 'item-karte');
    karte.appendChild(erzeuge('p', 'text-block', (c && c.text) ? c.text : ''));
    return karte;
  }

  // Deaktivierter Platzhalter für die spätere Statusänderung.
  function statusPlatzhalter() {
    var box = erzeuge('div', 'detail-notiz');
    var label = erzeuge('label', 'detail-notiz-label', 'Status ändern');
    label.setAttribute('for', 'statusPlatzhalterSelect');

    var select = document.createElement('select');
    select.id = 'statusPlatzhalterSelect';
    select.className = 'status-select';
    select.disabled = true;
    for (var i = 0; i < STATUS_REIHENFOLGE.length; i++) {
      var opt = document.createElement('option');
      opt.value = STATUS_REIHENFOLGE[i];
      opt.textContent = STATUS_LABELS[STATUS_REIHENFOLGE[i]];
      select.appendChild(opt);
    }

    var button = erzeuge('button', 'btn btn-ghost', 'Status ändern (folgt später)');
    button.type = 'button';
    button.disabled = true;

    box.appendChild(label);
    box.appendChild(select);
    box.appendChild(button);
    box.appendChild(erzeuge('p', 'muted', 'Statusänderung folgt in einem späteren Schritt.'));
    return box;
  }

  /* ===== Bereiche / Reiter ===== */

  var bereiche = {};
  var aktuellerKundeId = null;

  function registriereBereich(name, ladenFn) {
    bereiche[name] = {
      btn: document.querySelector('.tab-btn[data-tab="' + name + '"]'),
      section: document.getElementById('tab-' + name),
      geladen: false,
      laden: ladenFn
    };
  }

  function aktiviereBereich(name) {
    Object.keys(bereiche).forEach(function (key) {
      var b = bereiche[key];
      if (!b || !b.section) return;
      var aktiv = (key === name);
      b.section.hidden = !aktiv;
      if (b.btn) {
        b.btn.classList.toggle('tab-btn--aktiv', aktiv);
        b.btn.setAttribute('aria-selected', aktiv ? 'true' : 'false');
      }
    });
    var ziel = bereiche[name];
    if (ziel && !ziel.geladen) {
      ziel.geladen = true;
      ziel.laden();
    }
  }

  /* ===== Datenlader ===== */

  function setzeKpi(id, wert) {
    var knoten = document.getElementById(id);
    var anzeige = (typeof wert === 'number' && isFinite(wert)) ? String(wert) : '0';
    knoten.textContent = anzeige;
  }

  function ladeKennzahlen() {
    var hinweis = document.getElementById('kpiHinweis');
    hinweis.hidden = true;
    hinweis.textContent = '';
    return holeJson('/api/staff/metrics')
      .then(function (r) {
        var json = r.json || {};
        setzeKpi('kpiOffene', json.offeneAnfragen);
        setzeKpi('kpiHeute', json.anfragenHeute);
        setzeKpi('kpiKunden', json.kundenInsgesamt);
        setzeKpi('kpiBearbeitung', json.inBearbeitung);
        if (r.status !== 200) {
          hinweis.textContent = json.fehler || 'Kennzahlen konnten nicht geladen werden.';
          hinweis.hidden = false;
        }
      })
      .catch(function () {
        setzeKpi('kpiOffene', 0);
        setzeKpi('kpiHeute', 0);
        setzeKpi('kpiKunden', 0);
        setzeKpi('kpiBearbeitung', 0);
        hinweis.textContent = 'Kennzahlen konnten nicht geladen werden.';
        hinweis.hidden = false;
      });
  }

  function ladeChats() {
    var liste = document.getElementById('chatsListe');
    var leer = document.getElementById('chatsLeer');
    return holeJson('/api/staff/requests')
      .then(function (r) {
        var anfragen = (r.json && r.json.anfragen) || [];
        leereKnoten(liste);
        if (!Array.isArray(anfragen) || anfragen.length === 0) {
          leer.textContent = (r.status === 503 && r.json.fehler)
            ? r.json.fehler
            : 'Noch keine Chats oder Anfragen vorhanden.';
          leer.hidden = false;
        } else {
          leer.hidden = true;
          for (var i = 0; i < anfragen.length; i++) {
            liste.appendChild(anfrageKarte(anfragen[i]));
          }
        }
        // Platzhalter für die (noch nicht aktive) Statusänderung.
        if (!document.getElementById('statusPlatzhalterSelect')) {
          liste.appendChild(statusPlatzhalter());
        }
      })
      .catch(function () {
        leereKnoten(liste);
        leer.textContent = 'Chats und Anfragen konnten nicht geladen werden.';
        leer.hidden = false;
      });
  }

  function ladeKunden(suche) {
    var liste = document.getElementById('kundenListe');
    var leer = document.getElementById('kundenLeer');
    var text = (suche || '').trim();
    var url = '/api/staff/customers' + (text ? '?suche=' + encodeURIComponent(text) : '');
    return holeJson(url)
      .then(function (r) {
        var kunden = (r.json && r.json.kunden) || [];
        leereKnoten(liste);
        if (r.status === 403) {
          leer.textContent = (r.json && r.json.fehler) || 'Kein Zugriff auf diesen Bereich.';
          leer.hidden = false;
          return;
        }
        if (!Array.isArray(kunden) || kunden.length === 0) {
          leer.textContent = text
            ? 'Keine Kunden zu dieser Suche gefunden.'
            : 'Noch keine Kunden vorhanden.';
          leer.hidden = false;
          return;
        }
        leer.hidden = true;
        for (var i = 0; i < kunden.length; i++) {
          liste.appendChild(kundenEintrag(kunden[i]));
        }
      })
      .catch(function () {
        leereKnoten(liste);
        leer.textContent = 'Kunden konnten nicht geladen werden.';
        leer.hidden = false;
      });
  }

  function kundenEintrag(k) {
    var knopf = document.createElement('button');
    knopf.type = 'button';
    knopf.className = 'kunden-eintrag';

    knopf.appendChild(erzeuge('span', 'kunden-name', k.name || 'Ohne Namen'));
    knopf.appendChild(erzeuge('span', 'kunden-mail', k.email || 'keine E-Mail hinterlegt'));

    var anzahl = (typeof k.anfragenAnzahl === 'number') ? k.anfragenAnzahl : 0;
    knopf.appendChild(erzeuge('span', 'kunden-meta', anzahl === 1 ? '1 Anfrage' : anzahl + ' Anfragen'));
    knopf.appendChild(erzeuge('span', 'kunden-meta', 'Registriert am ' + formatiereDatumKurz(k.registriertAm)));

    knopf.addEventListener('click', function () {
      oeffneKunde(k.id);
    });
    return knopf;
  }

  function ladeKundendetail(id) {
    var fehlerBox = document.getElementById('kundenDetailFehler');
    fehlerBox.hidden = true;
    fehlerBox.textContent = '';
    return holeJson('/api/staff/customers/' + encodeURIComponent(id))
      .then(function (r) {
        var json = r.json || {};
        if (r.status !== 200 || !json.kunde) {
          fehlerBox.textContent = json.fehler || 'Kunde konnte nicht geladen werden.';
          fehlerBox.hidden = false;
          return;
        }
        var k = json.kunde;
        document.getElementById('detailName').textContent = k.name || 'Ohne Namen';
        document.getElementById('detailEmail').textContent = k.email || '–';
        document.getElementById('detailRolle').textContent = (k.role === 'staff') ? 'Mitarbeiter' : 'Kunde';
        document.getElementById('detailRegistriert').textContent = formatiereDatumKurz(k.registriertAm);

        fuellListe('detailFahrzeuge', 'detailFahrzeugeLeer', json.fahrzeuge, fahrzeugKarte);
        fuellListe('detailAnfragen', 'detailAnfragenLeer', json.anfragen, anfrageKarte);
        fuellListe('detailChats', 'detailChatsLeer', json.chats, chatKarte);
        fuellListe('detailEreignisse', 'detailEreignisseLeer', json.ereignisse, ereignisKarte);
        fuellListe('detailNotizen', 'detailNotizenLeer', json.notizen, notizKarte);
      })
      .catch(function () {
        fehlerBox.textContent = 'Kunde konnte nicht geladen werden.';
        fehlerBox.hidden = false;
      });
  }

  function oeffneKunde(id) {
    aktuellerKundeId = id;
    var detail = document.getElementById('kundenDetail');
    detail.hidden = false;
    ladeKundendetail(id).then(function () {
      if (typeof detail.scrollIntoView === 'function') {
        detail.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    });
  }

  function ladeFahrzeuge() {
    var liste = document.getElementById('fahrzeugListe');
    var leer = document.getElementById('fahrzeugLeer');
    return holeJson('/api/staff/vehicles')
      .then(function (r) {
        var fahrzeuge = (r.json && r.json.fahrzeuge) || [];
        leereKnoten(liste);
        if (!Array.isArray(fahrzeuge) || fahrzeuge.length === 0) {
          leer.textContent = (r.status === 503 && r.json.fehler)
            ? r.json.fehler
            : 'Noch keine Fahrzeuge hinterlegt.';
          leer.hidden = false;
          return;
        }
        leer.hidden = true;
        for (var i = 0; i < fahrzeuge.length; i++) {
          liste.appendChild(fahrzeugKarte(fahrzeuge[i]));
        }
      })
      .catch(function () {
        leereKnoten(liste);
        leer.textContent = 'Fahrzeuge konnten nicht geladen werden.';
        leer.hidden = false;
      });
  }

  // Es gibt keine globale Ereignis-Route: nur den Leerhinweis zeigen.
  function ladeHistorie() {
    // Bewusst leer – der Hinweistext steht bereits im HTML.
  }

  /* ===== Notiz speichern ===== */

  function speichereNotiz() {
    if (!aktuellerKundeId) return;
    var textFeld = document.getElementById('notizText');
    var fehlerBox = document.getElementById('notizFehler');
    var button = document.getElementById('notizSpeichern');

    fehlerBox.hidden = true;
    fehlerBox.textContent = '';

    var inhalt = textFeld.value.trim();
    if (!inhalt) {
      fehlerBox.textContent = 'Bitte einen Notiztext eingeben.';
      fehlerBox.hidden = false;
      return;
    }

    button.disabled = true;
    fetch('/api/staff/customers/' + encodeURIComponent(aktuellerKundeId) + '/notes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ content: inhalt })
    })
      .then(function (antwort) {
        return antwort
          .json()
          .catch(function () { return {}; })
          .then(function (json) {
            return { status: antwort.status, json: json || {} };
          });
      })
      .then(function (r) {
        var json = r.json;
        if (r.status === 200 && json.ok) {
          textFeld.value = '';
          return ladeKundendetail(aktuellerKundeId);
        }
        fehlerBox.textContent = json.fehler || 'Notiz konnte nicht gespeichert werden.';
        fehlerBox.hidden = false;
      })
      .catch(function () {
        fehlerBox.textContent = 'Notiz konnte nicht gespeichert werden.';
        fehlerBox.hidden = false;
      })
      .then(function () {
        button.disabled = false;
      });
  }

  /* ===== Abmelden ===== */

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

  /* ===== Start ===== */

  function starte() {
    // Bereiche registrieren (Laden erfolgt beim ersten Öffnen).
    registriereBereich('uebersicht', ladeKennzahlen);
    registriereBereich('chats', ladeChats);
    registriereBereich('kunden', function () { ladeKunden(''); });
    registriereBereich('fahrzeuge', ladeFahrzeuge);
    registriereBereich('historie', ladeHistorie);

    // Reiter-Klicks binden.
    Object.keys(bereiche).forEach(function (name) {
      var b = bereiche[name];
      if (b && b.btn) {
        b.btn.addEventListener('click', function () { aktiviereBereich(name); });
      }
    });

    // Kundensuche mit kleiner Verzögerung.
    var sucheFeld = document.getElementById('kundenSuche');
    var sucheTimer = null;
    sucheFeld.addEventListener('input', function () {
      if (sucheTimer) clearTimeout(sucheTimer);
      sucheTimer = setTimeout(function () {
        ladeKunden(sucheFeld.value);
      }, 250);
    });

    // Kundendetail schließen.
    document.getElementById('kundenDetailZurueck').addEventListener('click', function () {
      document.getElementById('kundenDetail').hidden = true;
      aktuellerKundeId = null;
    });

    // Notizformular.
    document.getElementById('notizSpeichern').addEventListener('click', speichereNotiz);
    document.getElementById('notizForm').addEventListener('submit', function (e) {
      e.preventDefault();
      speichereNotiz();
    });

    // Abmelden.
    document.getElementById('logoutBtn').addEventListener('click', abmelden);

    // Sitzung prüfen und starten.
    holeJson('/api/auth/me')
      .then(function (r) {
        if (r.status === 401) {
          window.location.assign('/login');
          return;
        }
        var json = r.json || {};
        if (json.role !== 'staff') {
          window.location.assign('/customer');
          return;
        }
        var anzeige = (json.name && json.email)
          ? json.name + ' · ' + json.email
          : (json.name || json.email || 'Mitarbeiter');
        document.getElementById('staffName').textContent = anzeige;
        aktiviereBereich('uebersicht');
      })
      .catch(function () {
        window.location.assign('/login');
      });
  }

  starte();
})();
