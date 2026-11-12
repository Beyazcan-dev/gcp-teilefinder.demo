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
    wartet_auf_mitarbeiter: 'Wartet auf Mitarbeiter',
    in_bearbeitung: 'In Bearbeitung',
    wartet_auf_kunde: 'Wartet auf Kunde',
    abgeschlossen: 'Abgeschlossen',
    abgebrochen: 'Abgebrochen'
  };
  var STATUS_REIHENFOLGE = ['neu', 'wartet_auf_mitarbeiter', 'in_bearbeitung', 'wartet_auf_kunde', 'abgeschlossen', 'abgebrochen'];

  function statusKlasse(status) {
    switch (status) {
      case 'abgeschlossen': return 'status-ok';
      case 'abgebrochen': return 'status-danger';
      case 'in_bearbeitung': return 'status-warn';
      case 'wartet_auf_mitarbeiter': return 'status-neu';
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

  // Nur die Uhrzeit – wie in gängigen Messengern bei Nachrichten üblich.
  function formatiereZeitKurz(wert) {
    if (!wert) return '';
    var d = new Date(wert);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
  }

  function tagSchluessel(wert) {
    var d = new Date(wert);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
  }

  // Tagestrenner zwischen Nachrichten ("Heute", "Gestern", sonst Datum).
  function tagLabel(wert) {
    var d = new Date(wert);
    if (isNaN(d.getTime())) return '';
    if (tagSchluessel(wert) === tagSchluessel(new Date())) return 'Heute';
    if (tagSchluessel(wert) === tagSchluessel(new Date(Date.now() - 86400000))) return 'Gestern';
    return d.toLocaleDateString('de-DE', { day: '2-digit', month: 'long', year: 'numeric' });
  }

  // Kompakte Zeitangabe für die Chatliste: heute Uhrzeit, sonst Datum.
  function formatiereListeZeit(wert) {
    if (!wert) return '';
    var d = new Date(wert);
    if (isNaN(d.getTime())) return '';
    if (tagSchluessel(wert) === tagSchluessel(new Date())) return formatiereZeitKurz(wert);
    return d.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: '2-digit' });
  }

  function avatarKnoten(quelle) {
    var t = String(quelle || '?').trim();
    return erzeuge('span', 'chat-avatar', t ? t.charAt(0).toUpperCase() : '?');
  }

  // Immer bis zur neuesten Nachricht scrollen (mittlerer Bereich des Fensters).
  function scrolleAnfrageNachUnten() {
    var mitte = document.getElementById('anfrageMitte');
    if (mitte) mitte.scrollTop = mitte.scrollHeight;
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

  var POSITION_LABELS = { vorne: 'Vorne', hinten: 'Hinten', unbekannt: 'Unbekannt' };
  var SEITE_LABELS = { links: 'Links', rechts: 'Rechts', beidseitig: 'Beidseitig', unbekannt: 'Unbekannt' };

  function teilewunsch(a) {
    var teile = [];
    if (a.category) teile.push(a.category);
    if (a.position) teile.push('Position: ' + (POSITION_LABELS[a.position] || a.position));
    if (a.side) teile.push('Seite: ' + (SEITE_LABELS[a.side] || a.side));
    return teile.join(' · ');
  }

  // Anfragekarte – unterstützt sowohl die Dashboard-Liste (/api/staff/requests)
  // als auch die kürzere Form im Kundendetail (Titel + Status + Daten).
  function anfrageKarte(a) {
    var karte = erzeuge('article', 'item-karte' + (a.neu ? ' item-karte--neu' : ''));
    var kopf = erzeuge('div', 'item-kopf');
    kopf.appendChild(erzeuge('span', 'item-titel', a.fahrzeugTitel || a.title || 'Teileanfrage'));
    kopf.appendChild(statusBadge(a.status));
    if (a.neu) kopf.appendChild(erzeuge('span', 'status-badge status-neu', 'Neu'));
    if (a.ungelesen > 0) kopf.appendChild(erzeuge('span', 'chat-ungelesen', a.ungelesen + ' neu'));
    karte.appendChild(kopf);

    if (a.kundeName) karte.appendChild(zeile('Kunde', a.kundeName));
    if (a.uebernommenVon) karte.appendChild(zeile('Übernommen von', a.uebernommenVon));
    var wunsch = teilewunsch(a);
    if (wunsch) karte.appendChild(zeile('Teilewunsch', wunsch));
    if (a.quantity) karte.appendChild(zeile('Menge', String(a.quantity)));
    if (a.customerNote) karte.appendChild(zeile('Kundenkommentar', a.customerNote));
    if (a.fin) karte.appendChild(zeile('FIN', a.fin, true));
    if (a.hsn || a.tsn) karte.appendChild(zeile('HSN / TSN', [a.hsn, a.tsn].filter(Boolean).join(' / '), true));
    karte.appendChild(zeile('Erstellt', formatiereDatum(a.erstellt || a.created_at)));
    if (a.aktualisiert || a.updated_at) {
      karte.appendChild(zeile('Letzte Aktivität', formatiereDatum(a.aktualisiert || a.updated_at)));
    }

    if (a.chatSessionId) {
      var aktionen = erzeuge('div', 'item-aktionen');
      var oeffnen = erzeuge('button', 'btn btn-ghost', 'Chat öffnen');
      oeffnen.type = 'button';
      oeffnen.addEventListener('click', function () { oeffneAnfrage(a.id); });
      aktionen.appendChild(oeffnen);

      // Nur solange kein Mitarbeiter übernommen hat, den Übernahme-Button zeigen.
      if (!a.uebernommenVon && !a.schreibgeschuetzt) {
        var uebernehmen = erzeuge('button', 'btn btn-primary', 'Chat übernehmen');
        uebernehmen.type = 'button';
        uebernehmen.addEventListener('click', function () { oeffneUndUebernehme(a.id); });
        aktionen.appendChild(uebernehmen);
      }
      karte.appendChild(aktionen);
    }
    return karte;
  }

  // Vorschauzeile für die Chatliste (letzte Nachricht, sonst Teilewunsch).
  function vorschauText(a) {
    if (a.vorschau) {
      var prefix = a.letzteRolle === 'staff'
        ? 'Du: '
        : (a.letzteRolle === 'assistant' ? 'GCP Assistent: ' : (a.letzteRolle === 'system' ? '' : 'Kunde: '));
      return prefix + a.vorschau;
    }
    return teilewunsch(a) || '';
  }

  // Listeneintrag im Messenger-Stil. Die Zeile selbst öffnet den Chat,
  // ein zusätzlicher Button übernimmt ihn direkt (solange nicht übernommen).
  function chatListeEintrag(a) {
    var eintrag = erzeuge('div', 'chat-listeneintrag' + ((a.neu || a.ungelesen > 0) ? ' chat-listeneintrag--neu' : ''));
    eintrag.setAttribute('role', 'button');
    eintrag.tabIndex = 0;

    eintrag.appendChild(avatarKnoten(a.kundeName || a.fahrzeugTitel || a.title));

    var mitte = erzeuge('div', 'chat-liste-mitte');

    var zeileOben = erzeuge('div', 'chat-liste-zeile');
    zeileOben.appendChild(erzeuge('span', 'chat-liste-titel', a.fahrzeugTitel || a.title || 'Teileanfrage'));
    zeileOben.appendChild(erzeuge('span', 'chat-liste-zeit', formatiereListeZeit(a.letzteZeit || a.aktualisiert || a.erstellt || a.created_at)));
    mitte.appendChild(zeileOben);

    var nameZeile = erzeuge('div', 'chat-liste-zeile');
    nameZeile.appendChild(erzeuge('span', 'chat-liste-sub', a.kundeName || 'Kunde'));
    mitte.appendChild(nameZeile);

    var vorschau = vorschauText(a);
    if (vorschau) mitte.appendChild(erzeuge('div', 'chat-liste-vorschau', vorschau));

    var unten = erzeuge('div', 'chat-liste-unten');
    var links = erzeuge('div', 'chat-liste-zeile');
    links.appendChild(statusBadge(a.status));
    if (a.neu) links.appendChild(erzeuge('span', 'status-badge status-neu', 'Neu'));
    unten.appendChild(links);
    if (a.ungelesen > 0) unten.appendChild(erzeuge('span', 'chat-ungelesen', String(a.ungelesen)));
    mitte.appendChild(unten);

    eintrag.appendChild(mitte);

    if (a.chatSessionId && !a.uebernommenVon && !a.schreibgeschuetzt) {
      var aktion = erzeuge('div', 'chat-liste-aktion');
      var uebernehmen = erzeuge('button', 'btn btn-primary', 'Übernehmen');
      uebernehmen.type = 'button';
      uebernehmen.addEventListener('click', function (ev) {
        ev.stopPropagation();
        oeffneUndUebernehme(a.id);
      });
      aktion.appendChild(uebernehmen);
      eintrag.appendChild(aktion);
    }

    function oeffnen() { oeffneAnfrage(a.id); }
    eintrag.addEventListener('click', oeffnen);
    eintrag.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        oeffnen();
      }
    });
    return eintrag;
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
    var kopf = erzeuge('div', 'item-kopf');
    kopf.appendChild(erzeuge('span', 'item-titel', (c && c.title) ? c.title : 'Chat'));
    if (c && c.status) kopf.appendChild(statusBadge(c.status));
    karte.appendChild(kopf);
    if (c && c.updated_at) karte.appendChild(zeile('Letzte Aktivität', formatiereDatum(c.updated_at)));
    return karte;
  }

  /* ===== Anfrage-Detail (Chatverlauf und Status) ===== */

  var aktuellerAnfrageId = null;

  // Zwischen Liste und offenem Chat-Fenster umschalten.
  function setzeChatAnsicht(imChat) {
    var uebersicht = document.getElementById('chatsUebersicht');
    var detail = document.getElementById('anfrageDetail');
    if (uebersicht) uebersicht.hidden = imChat;
    if (detail) detail.hidden = !imChat;
    if (!imChat && window.GCPPush) window.GCPPush.beendeChat();
    if (imChat && detail && typeof detail.scrollIntoView === 'function') {
      detail.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  function oeffneAnfrage(id) {
    aktuellerAnfrageId = id;
    // Detailansicht liegt im Chats-Reiter – diesen zuerst aktivieren.
    aktiviereBereich('chats');
    setzeChatAnsicht(true);
    ladeAnfrageDetail(id);
  }

  // Aus der Liste heraus öffnen und sofort verbindlich übernehmen.
  function oeffneUndUebernehme(id) {
    aktuellerAnfrageId = id;
    aktiviereBereich('chats');
    setzeChatAnsicht(true);
    ladeAnfrageDetail(id).then(function () {
      return uebernehmeChat();
    });
  }

  function ladeAnfrageDetail(id) {
    var fehlerBox = document.getElementById('anfrageDetailFehler');
    fehlerBox.hidden = true;
    fehlerBox.textContent = '';
    return holeJson('/api/staff/requests/' + encodeURIComponent(id))
      .then(function (r) {
        var json = r.json || {};
        if (r.status !== 200 || !json.anfrage) {
          fehlerBox.textContent = json.fehler || 'Anfrage konnte nicht geladen werden.';
          fehlerBox.hidden = false;
          return;
        }
        zeichneAnfrageDetail(json);
      })
      .catch(function () {
        fehlerBox.textContent = 'Anfrage konnte nicht geladen werden.';
        fehlerBox.hidden = false;
      });
  }

  function setzeDetail(id, wert) {
    var knoten = document.getElementById(id);
    if (knoten) knoten.textContent = (wert === undefined || wert === null || wert === '') ? '–' : wert;
  }

  // Chip-Zeilen im Kopf/der Teilzeile ein- bzw. ausblenden.
  function setzeChip(id, sichtbar) {
    var knoten = document.getElementById(id);
    if (knoten) knoten.hidden = !sichtbar;
  }

  function zeichneAnfrageDetail(json) {
    var a = json.anfrage || {};
    var fzg = json.fahrzeug || {};

    // Präsenz melden: dieser Chat ist beim Mitarbeiter aktiv geöffnet
    // (verhindert Push, solange er mitliest).
    if (a.chatSessionId && window.GCPPush) window.GCPPush.meldeOffenenChat(a.chatSessionId);

    setzeDetail('anfrageTitel', json.titel || a.category || 'Teileanfrage');
    var kundeName = json.kunde ? json.kunde.name : '';
    setzeDetail('anfrageUntertitel', kundeName || 'Kunde');
    setzeDetail('anfrageKunde', kundeName || 'Unbekannt');
    var av = document.getElementById('anfrageAvatar');
    if (av) {
      var basisText = String(kundeName || json.titel || 'K').trim();
      av.textContent = (basisText.charAt(0) || 'K').toUpperCase();
    }
    setzeDetail('anfrageFahrzeug', json.titel || [fzg.make, fzg.model, fzg.variant].filter(Boolean).join(' '));
    setzeDetail('anfrageFin', fzg.fin);
    setzeDetail('anfrageHsnTsn', [fzg.hsn, fzg.tsn].filter(Boolean).join(' / '));
    setzeDetail('anfrageTeil', teilewunsch(a));
    setzeDetail('anfrageMenge', a.quantity ? String(a.quantity) : '1');
    setzeDetail('anfrageKommentar', a.customerNote);
    setzeDetail('anfrageAktualisiert', formatiereDatum(a.aktualisiert));
    setzeDetail('anfrageUebernommenVon', a.uebernommenVon || 'Noch nicht übernommen');

    // Nur belegte Zusatzinformationen als Chips zeigen, leere ausblenden.
    setzeChip('anfrageFinChip', Boolean(fzg.fin));
    setzeChip('anfrageHsnTsnChip', Boolean(fzg.hsn || fzg.tsn));
    setzeChip('anfrageKommentarChip', Boolean(a.customerNote));

    // Statusanzeige als Badge.
    var statusWert = document.getElementById('anfrageStatusWert');
    leereKnoten(statusWert);
    statusWert.appendChild(statusBadge(a.status));

    // Statusauswahl auf den aktuellen Wert setzen.
    var select = document.getElementById('anfrageStatusSelect');
    select.value = a.status || 'neu';
    select.setAttribute('data-letzter', select.value);
    var statusHinweis = document.getElementById('anfrageStatusHinweis');
    if (statusHinweis) {
      statusHinweis.hidden = true;
      statusHinweis.textContent = '';
    }

    zeichneUebernahme(a);
    zeichneAntwortbereich(a);

    // Chatverlauf.
    var verlauf = document.getElementById('anfrageVerlauf');
    var leer = document.getElementById('anfrageVerlaufLeer');
    leereKnoten(verlauf);
    var nachrichten = Array.isArray(json.nachrichten) ? json.nachrichten : [];
    if (nachrichten.length === 0) {
      leer.hidden = false;
      return;
    }
    leer.hidden = true;
    var letzterTag = '';
    for (var i = 0; i < nachrichten.length; i++) {
      var m = nachrichten[i];
      var tag = m.zeit ? tagSchluessel(m.zeit) : '';
      if (tag && tag !== letzterTag) {
        verlauf.appendChild(erzeuge('span', 'chat-trenner', tagLabel(m.zeit)));
        letzterTag = tag;
      }
      verlauf.appendChild(nachrichtBlase(m));
    }
    scrolleAnfrageNachUnten();
  }

  // Übernahmebereich: Button zum Übernehmen oder Hinweis, wer bereits übernommen hat.
  function zeichneUebernahme(a) {
    var box = document.getElementById('anfrageUebernahmeBox');
    var hinweis = document.getElementById('anfrageUebernahmeHinweis');
    var knopf = document.getElementById('anfrageUebernehmen');

    if (a.schreibgeschuetzt) {
      box.hidden = true;
      return;
    }
    if (a.istMeine) {
      box.hidden = false;
      hinweis.textContent = 'Du hast diesen Chat übernommen. Neue Nachrichten des Kunden erscheinen hier.';
      knopf.hidden = true;
      return;
    }
    if (a.uebernahmeMoeglich) {
      box.hidden = false;
      hinweis.textContent = 'Dieser Chat ist noch nicht übernommen. Mit dem Button übernimmst du ihn verbindlich.';
      knopf.hidden = false;
      return;
    }
    box.hidden = false;
    hinweis.textContent = 'Dieser Chat wurde bereits von ' + (a.uebernommenVon || 'einem Kollegen') + ' übernommen.';
    knopf.hidden = true;
  }

  // Antwortfeld: nur der übernehmende Mitarbeiter darf schreiben; geschlossene Chats sind gesperrt.
  function zeichneAntwortbereich(a) {
    var form = document.getElementById('anfrageAntwortForm');
    var hinweis = document.getElementById('anfrageAntwortHinweis');
    var abschluss = document.getElementById('anfrageAbschliessen');

    if (a.schreibgeschuetzt) {
      form.hidden = true;
      hinweis.hidden = false;
      hinweis.textContent = 'Dieser Chat ist abgeschlossen und nur noch lesbar.';
      return;
    }
    if (!a.istMeine) {
      form.hidden = true;
      hinweis.hidden = false;
      hinweis.textContent = a.uebernahmeMoeglich
        ? 'Bitte übernimm zuerst den Chat, um antworten zu können.'
        : 'Nur ' + (a.uebernommenVon || 'der übernehmende Mitarbeiter') + ' kann in diesem Chat antworten.';
      return;
    }
    // Nach der Übernahme ist das Eingabefeld sofort verfügbar (kein Zwischenschritt).
    form.hidden = false;
    hinweis.hidden = true;
    abschluss.hidden = false;
  }

  function nachrichtBlase(m) {
    var istKi = m.rolle === 'assistant';
    var istSystem = m.rolle === 'system';
    var istStaff = m.rolle === 'staff';
    var klassen = istSystem
      ? 'chat-blase chat-blase--system'
      : (istStaff ? 'chat-blase chat-blase--staff' : (istKi ? 'chat-blase chat-blase--ki' : 'chat-blase chat-blase--kunde'));
    // Aus Mitarbeitersicht: Kunde, GCP Assistent, eigener Beitrag ("Du"), Hinweis.
    var rolle = istSystem ? 'Hinweis' : (istStaff ? 'Du' : (istKi ? 'GCP Assistent' : 'Kunde'));
    var blase = erzeuge('div', klassen);
    blase.appendChild(erzeuge('span', 'chat-blase-rolle', rolle));
    blase.appendChild(erzeuge('p', 'chat-blase-text', m.text || ''));
    if (m.zeit) blase.appendChild(erzeuge('span', 'chat-blase-zeit', formatiereZeitKurz(m.zeit)));
    return blase;
  }

  // Eingabefeld an den Textinhalt anpassen (wächst bis zu einer Höchstgrenze).
  function passeAntwortAn() {
    var feld = document.getElementById('anfrageAntwortText');
    if (!feld) return;
    feld.style.height = 'auto';
    feld.style.height = Math.min(feld.scrollHeight, 150) + 'px';
  }

  function fuellStatusSelect() {
    var select = document.getElementById('anfrageStatusSelect');
    if (!select || select.options.length) return;
    for (var i = 0; i < STATUS_REIHENFOLGE.length; i++) {
      var opt = document.createElement('option');
      opt.value = STATUS_REIHENFOLGE[i];
      opt.textContent = STATUS_LABELS[STATUS_REIHENFOLGE[i]];
      select.appendChild(opt);
    }
  }

  // Status über das Auswahlfeld ändern – getrennt vom Nachrichtenversand.
  // Der Antwortbereich bleibt dabei sofort nutzbar.
  function speichereStatus() {
    if (!aktuellerAnfrageId) return;
    var select = document.getElementById('anfrageStatusSelect');
    var hinweis = document.getElementById('anfrageStatusHinweis');
    var vorher = select.getAttribute('data-letzter') || select.value;
    hinweis.hidden = true;
    hinweis.textContent = '';
    select.disabled = true;

    holeJson('/api/staff/requests/' + encodeURIComponent(aktuellerAnfrageId) + '/status', {
      method: 'PATCH',
      body: { status: select.value }
    })
      .then(function (r) {
        var json = r.json || {};
        if (r.status === 200 && json.ok) {
          return ladeAnfrageDetail(aktuellerAnfrageId).then(function () { return ladeChats(); });
        }
        // Rücksetzen auf den letzten gültigen Wert.
        select.value = vorher;
        hinweis.textContent = json.fehler || 'Status konnte nicht geändert werden.';
        hinweis.hidden = false;
      })
      .catch(function () {
        select.value = vorher;
        hinweis.textContent = 'Status konnte nicht geändert werden.';
        hinweis.hidden = false;
      })
      .then(function () {
        select.disabled = false;
        select.setAttribute('data-letzter', select.value);
      });
  }

  /* ===== Übernahme / Antwort / Abschluss ===== */

  function zeigeAntwortFehler(text) {
    var box = document.getElementById('anfrageAntwortFehler');
    box.hidden = true;
    box.textContent = '';
    if (text) {
      box.textContent = text;
      box.hidden = false;
    }
  }

  function uebernehmeChat() {
    if (!aktuellerAnfrageId) return;
    var knopf = document.getElementById('anfrageUebernehmen');
    var fehlerBox = document.getElementById('anfrageDetailFehler');
    fehlerBox.hidden = true;
    fehlerBox.textContent = '';
    knopf.disabled = true;
    holeJson('/api/staff/requests/' + encodeURIComponent(aktuellerAnfrageId) + '/accept', { method: 'POST' })
      .then(function (r) {
        var json = r.json || {};
        if (r.status === 200 && json.ok) {
          return ladeAnfrageDetail(aktuellerAnfrageId).then(function () {
            // Nach der Übernahme steht das Eingabefeld sofort bereit und erhält den Fokus.
            var feld = document.getElementById('anfrageAntwortText');
            if (feld && !document.getElementById('anfrageAntwortForm').hidden) feld.focus();
            return ladeChats();
          });
        }
        fehlerBox.textContent = json.fehler || 'Der Chat konnte nicht übernommen werden.';
        fehlerBox.hidden = false;
        if (r.status === 409) {
          return ladeAnfrageDetail(aktuellerAnfrageId).then(function () { return ladeChats(); });
        }
      })
      .catch(function () {
        fehlerBox.textContent = 'Der Chat konnte nicht übernommen werden.';
        fehlerBox.hidden = false;
      })
      .then(function () {
        knopf.disabled = false;
      });
  }

  function sendeAntwort() {
    if (!aktuellerAnfrageId) return;
    var feld = document.getElementById('anfrageAntwortText');
    var knopf = document.getElementById('anfrageSenden');
    var text = (feld.value || '').trim();
    if (!text) return;

    knopf.disabled = true;
    feld.disabled = true;
    zeigeAntwortFehler('');

    holeJson('/api/staff/requests/' + encodeURIComponent(aktuellerAnfrageId) + '/message', {
      method: 'POST',
      body: { text: text }
    })
      .then(function (r) {
        var json = r.json || {};
        if (r.status === 200 && json.ok) {
          feld.value = '';
          passeAntwortAn();
          return ladeAnfrageDetail(aktuellerAnfrageId).then(function () { return ladeChats(); });
        }
        zeigeAntwortFehler(json.fehler || 'Die Nachricht konnte nicht gesendet werden.');
        if (r.status === 409) {
          return ladeAnfrageDetail(aktuellerAnfrageId);
        }
      })
      .catch(function () {
        zeigeAntwortFehler('Die Nachricht konnte nicht gesendet werden.');
      })
      .then(function () {
        knopf.disabled = false;
        feld.disabled = false;
      });
  }

  function schliesseAnfrage() {
    if (!aktuellerAnfrageId) return;
    var knopf = document.getElementById('anfrageAbschliessen');
    var fehlerBox = document.getElementById('anfrageDetailFehler');
    fehlerBox.hidden = true;
    fehlerBox.textContent = '';
    knopf.disabled = true;
    holeJson('/api/staff/requests/' + encodeURIComponent(aktuellerAnfrageId) + '/complete', { method: 'POST' })
      .then(function (r) {
        var json = r.json || {};
        if (r.status === 200 && json.ok) {
          return ladeAnfrageDetail(aktuellerAnfrageId).then(function () { return ladeChats(); });
        }
        fehlerBox.textContent = json.fehler || 'Der Chat konnte nicht abgeschlossen werden.';
        fehlerBox.hidden = false;
      })
      .catch(function () {
        fehlerBox.textContent = 'Der Chat konnte nicht abgeschlossen werden.';
        fehlerBox.hidden = false;
      })
      .then(function () {
        knopf.disabled = false;
      });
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
    // Beim Wechsel in den Chats-Reiter immer die Liste zeigen.
    if (name === 'chats') setzeChatAnsicht(false);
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

  function aktualisiereReiterZaehler(anzahl) {
    var btn = document.querySelector('.tab-btn[data-tab="chats"]');
    if (!btn) return;
    var badge = btn.querySelector('.tab-badge');
    if (anzahl > 0) {
      if (!badge) {
        badge = erzeuge('span', 'tab-badge');
        btn.appendChild(badge);
      }
      badge.textContent = String(anzahl);
    } else if (badge) {
      badge.parentNode.removeChild(badge);
    }
  }

  function ladeChats() {
    var liste = document.getElementById('chatsListe');
    var leer = document.getElementById('chatsLeer');
    var neuBox = document.getElementById('chatsNeu');

    var statusFeld = document.getElementById('chatFilterStatus');
    var sucheFeld = document.getElementById('chatSuche');
    var status = statusFeld ? statusFeld.value : '';
    var suche = sucheFeld ? (sucheFeld.value || '').trim() : '';

    var params = [];
    if (status) params.push('status=' + encodeURIComponent(status));
    if (suche) params.push('suche=' + encodeURIComponent(suche));
    var url = '/api/staff/requests' + (params.length ? '?' + params.join('&') : '');

    return holeJson(url)
      .then(function (r) {
        var json = r.json || {};
        var anfragen = Array.isArray(json.anfragen) ? json.anfragen : [];
        leereKnoten(liste);
        if (anfragen.length === 0) {
          var gefiltert = Boolean(status || suche);
          leer.textContent = (r.status === 503 && json.fehler)
            ? json.fehler
            : (gefiltert ? 'Keine Anfragen zu dieser Auswahl.' : 'Noch keine übergebenen Anfragen vorhanden.');
          leer.hidden = false;
        } else {
          leer.hidden = true;
          for (var i = 0; i < anfragen.length; i++) {
            liste.appendChild(chatListeEintrag(anfragen[i]));
          }
        }

        var neue = (typeof json.neue === 'number')
          ? json.neue
          : anfragen.filter(function (a) { return a.neu; }).length;
        if (neue > 0) {
          neuBox.textContent = (neue === 1)
            ? '1 neue Anfrage wartet auf Bearbeitung.'
            : neue + ' neue Anfragen warten auf Bearbeitung.';
          neuBox.hidden = false;
        } else {
          neuBox.textContent = '';
          neuBox.hidden = true;
        }
        aktualisiereReiterZaehler(neue);
      })
      .catch(function () {
        leereKnoten(liste);
        leer.textContent = 'Anfragen konnten nicht geladen werden.';
        leer.hidden = false;
      });
  }

  // Statusfilter füllen (immer mit "Alle").
  function fuellFilterSelect() {
    var select = document.getElementById('chatFilterStatus');
    if (!select || select.options.length) return;
    var alle = document.createElement('option');
    alle.value = '';
    alle.textContent = 'Alle Status';
    select.appendChild(alle);
    for (var i = 0; i < STATUS_REIHENFOLGE.length; i++) {
      var opt = document.createElement('option');
      opt.value = STATUS_REIHENFOLGE[i];
      opt.textContent = STATUS_LABELS[STATUS_REIHENFOLGE[i]];
      select.appendChild(opt);
    }
  }

  var realtimeQuelle = null;
  var realtimeTimer = null;

  // Nach einer Änderung die betroffenen Ansichten debounced neu laden.
  function aktualisiereNachAenderung() {
    if (realtimeTimer) return;
    realtimeTimer = setTimeout(function () {
      realtimeTimer = null;
      ladeChats();
      ladeKennzahlen();
      if (aktuellerAnfrageId) ladeAnfrageDetail(aktuellerAnfrageId);
      if (aktuellerKundeId) ladeKundendetail(aktuellerKundeId);
    }, 400);
  }

  // Echtzeit über die serverseitige SSE-Brücke (kein Supabase-Schlüssel im Browser).
  function starteRealtime() {
    if (typeof window.EventSource !== 'function') return;
    try {
      realtimeQuelle = new EventSource('/api/realtime/stream');
    } catch (e) {
      return;
    }

    realtimeQuelle.addEventListener('aenderung', aktualisiereNachAenderung);

    // Nach jedem (Wieder-)Aufbau einmal vollständig nachladen – Fallback,
    // falls zwischenzeitlich Ereignisse verloren gegangen sind.
    realtimeQuelle.addEventListener('bereit', function () {
      ladeChats();
      ladeKennzahlen();
      if (aktuellerAnfrageId) ladeAnfrageDetail(aktuellerAnfrageId);
    });

    window.addEventListener('beforeunload', function () {
      if (realtimeQuelle) realtimeQuelle.close();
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

    // Anfrage-Detail: schließen, Status ändern, übernehmen, antworten, abschließen.
    fuellStatusSelect();
    fuellFilterSelect();
    document.getElementById('anfrageDetailZurueck').addEventListener('click', function () {
      setzeChatAnsicht(false);
      aktuellerAnfrageId = null;
    });
    document.getElementById('anfrageStatusSelect').addEventListener('change', speichereStatus);
    document.getElementById('anfrageUebernehmen').addEventListener('click', uebernehmeChat);
    document.getElementById('anfrageAbschliessen').addEventListener('click', schliesseAnfrage);
    document.getElementById('anfrageAntwortForm').addEventListener('submit', function (e) {
      e.preventDefault();
      sendeAntwort();
    });

    // Messenger-Verhalten: Enter sendet, Umschalt+Enter macht einen Zeilenumbruch.
    var antwortFeld = document.getElementById('anfrageAntwortText');
    antwortFeld.addEventListener('input', passeAntwortAn);
    antwortFeld.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendeAntwort();
      }
    });

    // Filter und Suche im Chats-Reiter (mit kleiner Verzögerung bei der Suche).
    var filterSucheTimer = null;
    document.getElementById('chatSuche').addEventListener('input', function () {
      if (filterSucheTimer) clearTimeout(filterSucheTimer);
      filterSucheTimer = setTimeout(function () { ladeChats(); }, 250);
    });
    document.getElementById('chatFilterStatus').addEventListener('change', function () { ladeChats(); });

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
        // Neue-Anfragen-Zähler sofort füllen und per Echtzeit aktuell halten.
        ladeChats();
        starteRealtime();
        // Benachrichtigungen (Service Worker + Subscription) initialisieren.
        if (window.GCPPush) window.GCPPush.init();

        // Über eine Benachrichtigung geöffnet? Dann direkt diese Anfrage zeigen.
        var anfrageAusLink = new URLSearchParams(window.location.search).get('anfrage');
        if (anfrageAusLink) oeffneAnfrage(anfrageAusLink);
      })
      .catch(function () {
        window.location.assign('/login');
      });
  }

  starte();
})();
