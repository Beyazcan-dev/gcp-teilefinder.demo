/* ============================================================
   Kundenportal – KI-Teileanfrage-Chat
   - Sitzung prüfen (/api/auth/me), Begrüßung füllen
   - Eigene Fahrzeuge laden und Chat starten (/api/chats/start)
   - „Letzte Chats“ (/api/chats) und Chat-Detailansicht (/api/chats/:id)
   - Nachricht senden (/api/chats/:id/message) mit Ladezustand und Fehlerbehandlung
   - Zusammenfassung prüfen und Anfrage übergeben (/api/chats/:id/submit)
   - Übergebene Chats sind für den Kunden nur noch lesbar.
   Alle dynamischen Werte werden ausschließlich über textContent bzw. neu
   erzeugte DOM-Knoten gesetzt (kein innerHTML mit Daten).
   ============================================================ */
(function () {
  'use strict';

  /* ===== Hilfen ===== */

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

  function erzeuge(tag, klassen, text) {
    var knoten = document.createElement(tag);
    if (klassen) knoten.className = klassen;
    if (text !== undefined && text !== null) knoten.textContent = String(text);
    return knoten;
  }

  function leereKnoten(knoten) {
    while (knoten.firstChild) knoten.removeChild(knoten.firstChild);
  }

  function setzeText(id, text) {
    var knoten = document.getElementById(id);
    if (knoten) knoten.textContent = text;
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

  function zeile(label, wert, mono) {
    var row = erzeuge('div', 'row');
    row.appendChild(erzeuge('span', 'label', label));
    var inhalt = (wert === undefined || wert === null || wert === '') ? '–' : wert;
    row.appendChild(erzeuge('span', 'value' + (mono ? ' mono' : ''), inhalt));
    return row;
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

  // Runder Avatar mit den Initialen des Fahrzeugs/der Anfrage.
  function avatarKnoten(quelle) {
    var text = String(quelle || '?').trim();
    var initial = text ? text.charAt(0).toUpperCase() : '?';
    return erzeuge('span', 'chat-avatar', initial);
  }

  // Immer bis zur neuesten Nachricht scrollen (mittlerer Bereich des Fensters).
  function scrolleNachUnten() {
    var mitte = document.getElementById('chatMitte');
    if (mitte) mitte.scrollTop = mitte.scrollHeight;
  }

  /* ===== Status ===== */

  var STATUS_LABELS = {
    neu: 'Neu',
    wartet_auf_mitarbeiter: 'Wartet auf Mitarbeiter',
    in_bearbeitung: 'In Bearbeitung',
    wartet_auf_kunde: 'Wartet auf deine Antwort',
    abgeschlossen: 'Abgeschlossen',
    abgebrochen: 'Abgebrochen'
  };

  function statusKlasse(status) {
    switch (status) {
      case 'abgeschlossen': return 'status-ok';
      case 'abgebrochen': return 'status-danger';
      case 'in_bearbeitung': return 'status-warn';
      case 'wartet_auf_mitarbeiter': return 'status-info';
      case 'wartet_auf_kunde': return 'status-warn';
      default: return 'status-info';
    }
  }

  function statusBadge(status) {
    return erzeuge('span', 'status-badge ' + statusKlasse(status), STATUS_LABELS[status] || 'Unbekannt');
  }

  function labelPosition(wert) {
    if (wert === 'vorne') return 'Vorne';
    if (wert === 'hinten') return 'Hinten';
    return 'Unbekannt';
  }

  function labelSeite(wert) {
    if (wert === 'links') return 'Links';
    if (wert === 'rechts') return 'Rechts';
    if (wert === 'beidseitig') return 'Beidseitig';
    return 'Unbekannt';
  }

  /* ===== Zustand ===== */

  var aktuellerChatId = null;
  var sendet = false;
  var speichert = false;
  var aktuellerBereich = 'start';
  var realtimeQuelle = null;
  var realtimeTimer = null;

  /* ===== Navigation ===== */

  var BEREICHE = ['start', 'fahrzeuge', 'chats', 'profil'];

  function zeigeBereich(name) {
    if (BEREICHE.indexOf(name) === -1) name = 'start';
    aktuellerBereich = name;

    // Chat-Ansicht verlassen, wenn in einen Navigationsbereich gewechselt wird.
    document.getElementById('bereichChat').hidden = true;
    if (window.GCPPush) window.GCPPush.beendeChat();

    BEREICHE.forEach(function (teil) {
      var panel = document.getElementById('bereich' + teil.charAt(0).toUpperCase() + teil.slice(1));
      if (panel) panel.hidden = teil !== name;
    });

    var knoepfe = document.querySelectorAll('#kundenNav .kunden-nav-btn');
    for (var i = 0; i < knoepfe.length; i++) {
      knoepfe[i].classList.toggle('is-active', knoepfe[i].getAttribute('data-bereich') === name);
    }

    if (name === 'fahrzeuge') ladeFahrzeuge();
    if (name === 'chats') ladeChats();
    if (name === 'profil') ladeUebersicht();
  }

  function setzeChatsBadge(anzahl) {
    var badge = document.getElementById('navChatsBadge');
    if (!badge) return;
    if (anzahl > 0) {
      badge.textContent = String(anzahl);
      badge.hidden = false;
    } else {
      badge.hidden = true;
    }
  }

  /* ===== Fahrzeuge ===== */

  function fahrzeugKarte(f) {
    var karte = erzeuge('article', 'item-karte');
    var kopf = erzeuge('div', 'item-kopf');
    kopf.appendChild(erzeuge('span', 'item-titel', f.titel || 'Fahrzeug'));
    kopf.appendChild(erzeuge('span', 'item-badge', (typeof f.anfragen === 'number' ? f.anfragen : 0) + ' Anfragen'));
    karte.appendChild(kopf);

    if (f.make) karte.appendChild(zeile('Hersteller', f.make));
    if (f.model) karte.appendChild(zeile('Modell', f.model));
    if (f.variant) karte.appendChild(zeile('Variante', f.variant));
    if (f.fin) karte.appendChild(zeile('FIN', f.fin, true));
    if (f.hsn || f.tsn) karte.appendChild(zeile('HSN / TSN', [f.hsn, f.tsn].filter(Boolean).join(' / '), true));
    karte.appendChild(zeile('Erstzulassung', f.first_registration ? formatiereDatum(f.first_registration) : '–'));
    karte.appendChild(zeile('Hinzugefügt', formatiereDatum(f.erstellt)));

    var knopf = erzeuge('button', 'btn btn-primary chat-start', 'Neue Anfrage starten');
    knopf.type = 'button';
    knopf.addEventListener('click', function () { starteChat(f.id, knopf); });
    karte.appendChild(knopf);
    return karte;
  }

  function zeigeStartFehler(text) {
    var box = document.getElementById('anfrageFehler');
    if (!box) return;
    if (!text) {
      box.hidden = true;
      box.textContent = '';
      return;
    }
    box.textContent = text;
    box.hidden = false;
  }

  function ladeFahrzeuge() {
    var box = document.getElementById('fahrzeugeListe');
    var leer = document.getElementById('fahrzeugeLeer');
    if (!box) return Promise.resolve();
    return holeJson('/api/customer/vehicles')
      .then(function (r) {
        var fahrzeuge = (r.json && r.json.fahrzeuge) || [];
        leereKnoten(box);
        if (!Array.isArray(fahrzeuge) || fahrzeuge.length === 0) {
          if (leer) leer.hidden = false;
          return;
        }
        if (leer) leer.hidden = true;
        for (var i = 0; i < fahrzeuge.length; i++) {
          box.appendChild(fahrzeugKarte(fahrzeuge[i]));
        }
      })
      .catch(function () {
        leereKnoten(box);
        if (leer) leer.hidden = false;
      });
  }

  function starteChat(vehicleId, knopf) {
    if (knopf) knopf.disabled = true;
    zeigeStartFehler('');
    holeJson('/api/chats/start', { method: 'POST', body: { vehicleId: vehicleId } })
      .then(function (r) {
        var json = r.json || {};
        if (r.status === 200 && json.chat && json.chat.id) {
          return ladeChats().then(function () { return oeffneChat(json.chat.id); });
        }
        zeigeStartFehler(json.fehler || 'Der Chat konnte nicht gestartet werden.');
      })
      .catch(function () {
        zeigeStartFehler('Der Chat konnte nicht gestartet werden. Bitte versuche es später erneut.');
      })
      .then(function () { if (knopf) knopf.disabled = false; });
  }

  /* ===== „Meine Chats“ ===== */

  // Kompakte Zeitangabe für die Chatliste: heute Uhrzeit, sonst Datum.
  function formatiereListeZeit(wert) {
    if (!wert) return '';
    var d = new Date(wert);
    if (isNaN(d.getTime())) return '';
    if (tagSchluessel(wert) === tagSchluessel(new Date())) return formatiereZeitKurz(wert);
    return d.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: '2-digit' });
  }

  function chatVorschau(c) {
    var text = (c.vorschau || '').trim();
    if (!text) {
      return c.istEntwurf ? 'Neuer Chat – beschreibe, welches Teil du brauchst.' : '';
    }
    var prefix = c.letzteRolle === 'assistant'
      ? 'GCP Assistent: '
      : (c.letzteRolle === 'staff' ? 'Mitarbeiter: ' : (c.letzteRolle === 'system' ? '' : 'Du: '));
    return prefix + text;
  }

  function chatEintrag(c) {
    var eintrag = erzeuge('div', 'chat-listeneintrag');
    if (c.ungelesen > 0) eintrag.classList.add('chat-listeneintrag--neu');
    eintrag.setAttribute('role', 'button');
    eintrag.tabIndex = 0;

    eintrag.appendChild(avatarKnoten(c.titel || 'Chat'));

    var mitte = erzeuge('div', 'chat-liste-mitte');

    var zeileOben = erzeuge('div', 'chat-liste-zeile');
    zeileOben.appendChild(erzeuge('span', 'chat-liste-titel', c.titel || 'Fahrzeug'));
    zeileOben.appendChild(erzeuge('span', 'chat-liste-zeit', formatiereListeZeit(c.letzteZeit || c.aktualisiert || c.erstellt)));
    mitte.appendChild(zeileOben);

    var vorschau = chatVorschau(c);
    if (vorschau) mitte.appendChild(erzeuge('div', 'chat-liste-vorschau', vorschau));

    var unten = erzeuge('div', 'chat-liste-unten');
    var links = erzeuge('div', 'chat-liste-zeile');
    if (c.istEntwurf) {
      links.appendChild(erzeuge('span', 'status-badge status-info', 'Entwurf'));
    } else {
      links.appendChild(statusBadge(c.status));
    }
    unten.appendChild(links);
    if (c.ungelesen > 0) {
      unten.appendChild(erzeuge('span', 'chat-ungelesen', String(c.ungelesen)));
    }
    mitte.appendChild(unten);

    eintrag.appendChild(mitte);

    function oeffnen() { oeffneChat(c.id); }
    eintrag.addEventListener('click', oeffnen);
    eintrag.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        oeffnen();
      }
    });
    return eintrag;
  }

  function ladeChats() {
    var box = document.getElementById('chatsListe');
    var leer = document.getElementById('chatsLeer');
    if (!box) return Promise.resolve();
    return holeJson('/api/chats')
      .then(function (r) {
        var chats = (r.json && r.json.chats) || [];
        leereKnoten(box);
        if (!Array.isArray(chats) || chats.length === 0) {
          if (leer) leer.hidden = false;
          setzeChatsBadge(0);
          return;
        }
        if (leer) leer.hidden = true;
        var ungel = 0;
        for (var i = 0; i < chats.length; i++) {
          box.appendChild(chatEintrag(chats[i]));
          if (chats[i].ungelesen > 0) ungel += chats[i].ungelesen;
        }
        setzeChatsBadge(ungel);
      })
      .catch(function () {
        leereKnoten(box);
        if (leer) {
          leer.textContent = 'Chats konnten nicht geladen werden.';
          leer.hidden = false;
        }
      });
  }

  /* ===== Chat-Ansicht ===== */

  function zeigeChatFehler(text) {
    var box = document.getElementById('chatFehler');
    if (!text) {
      box.hidden = true;
      box.textContent = '';
      return;
    }
    box.textContent = text;
    box.hidden = false;
  }

  function oeffneChat(id) {
    aktuellerChatId = id;
    // Präsenz melden: der Kunde hat genau diesen Chat aktiv geöffnet. Dadurch
    // unterbleibt ein Push, solange er mitliest.
    if (window.GCPPush) window.GCPPush.meldeOffenenChat(id);
    // Alle Navigationsbereiche ausblenden, Chat-Ansicht einblenden.
    BEREICHE.forEach(function (teil) {
      var panel = document.getElementById('bereich' + teil.charAt(0).toUpperCase() + teil.slice(1));
      if (panel) panel.hidden = true;
    });
    var bereich = document.getElementById('bereichChat');
    bereich.hidden = false;
    if (typeof bereich.scrollIntoView === 'function') {
      bereich.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    return ladeChat(id);
  }

  function schliesseChat() {
    aktuellerChatId = null;
    document.getElementById('bereichChat').hidden = true;
    zeigeBereich('chats');
  }

  function ladeChat(id) {
    zeigeChatFehler('');
    return holeJson('/api/chats/' + encodeURIComponent(id))
      .then(function (r) {
        var json = r.json || {};
        if (r.status !== 200 || !json.chat) {
          zeigeChatFehler(json.fehler || 'Der Chat konnte nicht geladen werden.');
          return;
        }
        zeichneChat(json);
      })
      .catch(function () {
        zeigeChatFehler('Der Chat konnte nicht geladen werden.');
      });
  }

  function zeichneChat(json) {
    var chat = json.chat || {};

    setzeText('chatTitel', chat.titel || 'Chat');
    setzeText('chatUntertitel', untertitelFuer(json));
    var av = document.getElementById('chatAvatar');
    if (av) {
      var t = String(chat.titel || 'G').trim();
      av.textContent = (t.charAt(0) || 'G').toUpperCase();
    }

    zeichneFahrzeug(json.fahrzeug, chat.titel);
    zeichneStatusHinweis(json);
    zeichneVerlauf(json.nachrichten);
    zeichneZusammenfassung(json);
    zeichneEingabe(chat);
    scrolleNachUnten();
  }

  // Kurze Statuszeile unter dem Chat-Titel (wie der "zuletzt online"-Text).
  function untertitelFuer(json) {
    var chat = json.chat || {};
    var anfrage = json.anfrage;
    if (chat.schreibgeschuetzt) return 'Abgeschlossen';
    if (anfrage && anfrage.status === 'wartet_auf_kunde') return 'Ein Mitarbeiter wartet auf deine Antwort';
    if (chat.mitarbeiterAktiv) return 'Ein Mitarbeiter ist im Chat';
    if (anfrage && anfrage.status === 'wartet_auf_mitarbeiter') return 'Deine Anfrage wartet auf einen Mitarbeiter';
    return 'GCP Assistent';
  }

  function chip(bezeichnung, wert) {
    var c = erzeuge('span', 'chat-chip');
    c.appendChild(document.createTextNode(bezeichnung + ': '));
    c.appendChild(erzeuge('b', null, wert));
    return c;
  }

  function chipMono(bezeichnung, wert) {
    var c = erzeuge('span', 'chat-chip mono');
    c.appendChild(document.createTextNode(bezeichnung + ' '));
    c.appendChild(erzeuge('b', null, wert));
    return c;
  }

  function zeichneFahrzeug(fzg, titel) {
    var box = document.getElementById('chatKontext');
    leereKnoten(box);
    var hatInhalt = false;
    if (titel) {
      box.appendChild(chip('Fahrzeug', titel));
      hatInhalt = true;
    }
    if (fzg && fzg.fin) {
      box.appendChild(chipMono('FIN', fzg.fin));
      hatInhalt = true;
    }
    if (fzg && (fzg.hsn || fzg.tsn)) {
      box.appendChild(chipMono('HSN/TSN', [fzg.hsn, fzg.tsn].filter(Boolean).join('/')));
      hatInhalt = true;
    }
    box.hidden = !hatInhalt;
  }

  function zeichneStatusHinweis(json) {
    var box = document.getElementById('chatStatusHinweis');
    box.hidden = true;
    box.textContent = '';
    var chat = json.chat || {};
    var anfrage = json.anfrage;

    if (anfrage && anfrage.status === 'wartet_auf_kunde') {
      box.textContent = 'Unser GCP-Team hat eine Rückfrage. Du kannst unten im Chat antworten.';
      box.hidden = false;
      return;
    }
    if (chat.schreibgeschuetzt) {
      box.textContent = 'Dieser Chat ist abgeschlossen. Der Verlauf bleibt lesbar.';
      box.hidden = false;
      return;
    }
    // Nach der Übergabe ist die KI-Phase beendet, aber noch kein Mitarbeiter
    // zugeordnet: Der Kunde wartet auf die Übernahme.
    if (anfrage && anfrage.status === 'wartet_auf_mitarbeiter') {
      box.textContent = 'Deine Anfrage wartet auf einen Mitarbeiter.';
      box.hidden = false;
      return;
    }
    if (chat.phase === 'mitarbeiter') {
      box.textContent = 'Ein Mitarbeiter ist dem Chat beigetreten.';
      box.hidden = false;
    }
  }

  function nachrichtBlase(m) {
    var istKi = m.rolle === 'assistant';
    var istSystem = m.rolle === 'system';
    var istStaff = m.rolle === 'staff';
    var klassen = istSystem
      ? 'chat-blase chat-blase--system'
      : (istKi ? 'chat-blase chat-blase--ki' : (istStaff ? 'chat-blase chat-blase--staff' : 'chat-blase chat-blase--kunde'));
    // Aus Kundensicht: eigene Beiträge ("Du"), KI ("GCP Assistent"),
    // Mitarbeiter und Systemhinweise klar getrennt.
    var rolle = istSystem ? 'Hinweis' : (istKi ? 'GCP Assistent' : (istStaff ? 'Mitarbeiter' : 'Du'));
    var blase = erzeuge('div', klassen);
    blase.appendChild(erzeuge('span', 'chat-blase-rolle', rolle));
    blase.appendChild(erzeuge('p', 'chat-blase-text', m.text || ''));
    if (m.zeit) blase.appendChild(erzeuge('span', 'chat-blase-zeit', formatiereZeitKurz(m.zeit)));
    return blase;
  }

  function zeichneVerlauf(nachrichten) {
    var box = document.getElementById('chatVerlauf');
    leereKnoten(box);
    var liste = Array.isArray(nachrichten) ? nachrichten : [];
    if (liste.length === 0) {
      box.appendChild(erzeuge('p', 'chat-leer', 'Noch keine Nachrichten vorhanden. Schreib uns einfach, welches Teil du brauchst.'));
      return;
    }
    var letzterTag = '';
    for (var i = 0; i < liste.length; i++) {
      var m = liste[i];
      var tag = m.zeit ? tagSchluessel(m.zeit) : '';
      if (tag && tag !== letzterTag) {
        box.appendChild(erzeuge('span', 'chat-trenner', tagLabel(m.zeit)));
        letzterTag = tag;
      }
      box.appendChild(nachrichtBlase(m));
    }
    scrolleNachUnten();
  }

  function zeichneZusammenfassung(json) {
    var box = document.getElementById('chatZusammenfassung');
    leereKnoten(box);
    box.hidden = true;

    var anfrage = json.anfrage;
    var entwurf = json.entwurf;

    if (anfrage) {
      // Bereits übergeben: Status zeigen, keine Bestätigung mehr.
      box.hidden = false;
      box.appendChild(erzeuge('h3', 'chat-zusammenfassung-titel', 'Anfrage übergeben'));
      var kopf = erzeuge('div', 'chat-zusammenfassung-status');
      kopf.appendChild(statusBadge(anfrage.status));
      box.appendChild(kopf);
      var hinweis;
      if (anfrage.status === 'wartet_auf_kunde') {
        hinweis = 'Unser GCP-Team hat eine Rückfrage – bitte antworte unten im Chat.';
      } else if (anfrage.status === 'abgeschlossen' || anfrage.status === 'abgebrochen') {
        hinweis = 'Diese Anfrage ist abgeschlossen. Der Verlauf bleibt lesbar.';
      } else if (anfrage.status === 'wartet_auf_mitarbeiter') {
        hinweis = 'Deine Anfrage liegt beim GCP-Team. Ein Mitarbeiter übernimmt sie in Kürze.';
      } else {
        hinweis = 'Ein Mitarbeiter des GCP-Teams bearbeitet deine Anfrage.';
      }
      box.appendChild(erzeuge('p', 'muted', hinweis));
      return;
    }

    if (!entwurf) return;

    var part = entwurf.part || {};

    if (entwurf.bereit) {
      box.hidden = false;
      box.appendChild(erzeuge('h3', 'chat-zusammenfassung-titel', 'Zusammenfassung deiner Anfrage'));
      box.appendChild(zeile('Teilbereich', part.category || '–'));
      box.appendChild(zeile('Position', labelPosition(part.position)));
      box.appendChild(zeile('Seite', labelSeite(part.side)));
      box.appendChild(zeile('Menge', part.quantity ? String(part.quantity) : '1'));
      if (part.customerNote) box.appendChild(zeile('Anmerkung', part.customerNote));
      box.appendChild(erzeuge('p', 'muted', 'Bitte prüfe die Angaben. Mit dem Button übergibst du die Anfrage an unser GCP-Team.'));

      var bestaetigen = erzeuge('button', 'btn btn-primary', 'Anfrage übergeben');
      bestaetigen.type = 'button';
      bestaetigen.id = 'chatBestaetigen';
      bestaetigen.addEventListener('click', function () { bestaetigeAnfrage(bestaetigen); });
      box.appendChild(bestaetigen);
      return;
    }

    var offen = Array.isArray(entwurf.missingInfo) ? entwurf.missingInfo.filter(Boolean) : [];
    if (offen.length) {
      box.hidden = false;
      box.appendChild(erzeuge('h3', 'chat-zusammenfassung-titel', 'Noch offene Angaben'));
      var liste = erzeuge('ul', 'chat-offen-liste');
      for (var i = 0; i < offen.length; i++) {
        liste.appendChild(erzeuge('li', null, offen[i]));
      }
      box.appendChild(liste);
      box.appendChild(erzeuge('p', 'muted', 'Bitte ergänze die fehlenden Angaben im Chat.'));
    }
  }

  function zeichneEingabe(chat) {
    var form = document.getElementById('chatForm');
    var readonly = document.getElementById('chatReadonly');
    if (chat.schreibgeschuetzt) {
      form.hidden = true;
      readonly.hidden = false;
      readonly.textContent = 'Diese Anfrage ist abgeschlossen und nur noch lesbar.';
    } else {
      form.hidden = false;
      readonly.hidden = true;
    }
  }

  // Eingabefeld an den Textinhalt anpassen (wächst bis zu einer Höchstgrenze).
  function passeEingabeAn() {
    var feld = document.getElementById('chatInput');
    if (!feld) return;
    feld.style.height = 'auto';
    feld.style.height = Math.min(feld.scrollHeight, 150) + 'px';
  }

  /* ===== Senden / Bestätigen ===== */

  function sendeNachricht() {
    if (sendet || !aktuellerChatId) return;
    var feld = document.getElementById('chatInput');
    var knopf = document.getElementById('chatSenden');
    var text = (feld.value || '').trim();
    if (!text) return;

    sendet = true;
    knopf.disabled = true;
    feld.disabled = true;
    zeigeChatFehler('');
    var lade = document.getElementById('chatLaedt');
    lade.hidden = false;

    holeJson('/api/chats/' + encodeURIComponent(aktuellerChatId) + '/message', {
      method: 'POST',
      body: { text: text }
    })
      .then(function (r) {
        var json = r.json || {};
        if (r.status === 200 && json.ok) {
          feld.value = '';
          passeEingabeAn();
          return ladeChat(aktuellerChatId);
        }
        if (r.status === 409) {
          return ladeChat(aktuellerChatId).then(function () {
            zeigeChatFehler(json.fehler || 'Dieser Chat ist nicht mehr beschreibbar.');
          });
        }
        zeigeChatFehler(json.fehler || 'Die Nachricht konnte nicht gesendet werden. Bitte versuche es später erneut.');
      })
      .catch(function () {
        zeigeChatFehler('Die Nachricht konnte nicht gesendet werden. Bitte versuche es später erneut.');
      })
      .then(function () {
        sendet = false;
        knopf.disabled = false;
        feld.disabled = false;
        lade.hidden = true;
      });
  }

  function bestaetigeAnfrage(knopf) {
    if (sendet || !aktuellerChatId) return;
    sendet = true;
    if (knopf) knopf.disabled = true;
    zeigeChatFehler('');

    holeJson('/api/chats/' + encodeURIComponent(aktuellerChatId) + '/submit', { method: 'POST' })
      .then(function (r) {
        var json = r.json || {};
        if (r.status === 200 && json.ok) {
          return ladeChat(aktuellerChatId);
        }
        zeigeChatFehler(json.fehler || 'Die Anfrage konnte nicht übergeben werden.');
      })
      .catch(function () {
        zeigeChatFehler('Die Anfrage konnte nicht übergeben werden. Bitte versuche es später erneut.');
      })
      .then(function () {
        sendet = false;
        if (knopf) knopf.disabled = false;
      });
  }

  /* ===== Fahrzeugschein scannen ===== */

  var scanBildBase64 = '';
  var scanBildMime = 'image/jpeg';

  function scanFehler(text) {
    var box = document.getElementById('scanFehler');
    if (!text) {
      box.hidden = true;
      box.textContent = '';
      return;
    }
    box.textContent = text;
    box.hidden = false;
  }

  function zeigeScanSchritt(schritt) {
    document.getElementById('scanSchrittBild').hidden = schritt !== 'bild';
    document.getElementById('scanSchrittDaten').hidden = schritt !== 'daten';
  }

  function feldWert(id) {
    var feld = document.getElementById(id);
    return feld ? (feld.value || '').trim() : '';
  }

  function setzeFeld(id, wertigkeit) {
    var feld = document.getElementById(id);
    if (feld) feld.value = (wertigkeit === undefined || wertigkeit === null) ? '' : String(wertigkeit);
  }

  function leereScanFelder() {
    [
      'scanFin', 'scanHsn', 'scanTsn', 'scanHersteller', 'scanModell',
      'scanErstzulassung', 'scanKraftstoff', 'scanLeistung', 'scanHubraum'
    ].forEach(function (id) { setzeFeld(id, ''); });
    setzeFinHinweis(false);
  }

  // Dezenter Hinweis auf eine unsichere FIN (blockiert das Speichern nicht).
  function setzeFinHinweis(an) {
    document.getElementById('scanFinHinweis').hidden = !an;
  }

  function setzeScanBild(datenUrl) {
    scanBildBase64 = String(datenUrl).split(',')[1] || '';
    scanBildMime = 'image/jpeg';
    var vorschau = document.getElementById('scanVorschau');
    vorschau.src = datenUrl;
    document.getElementById('scanVorschauBox').hidden = false;
  }

  function verwerfeScanBild() {
    scanBildBase64 = '';
    scanBildMime = 'image/jpeg';
    document.getElementById('scanKamera').value = '';
    document.getElementById('scanUpload').value = '';
    document.getElementById('scanVorschau').removeAttribute('src');
    document.getElementById('scanVorschauBox').hidden = true;
  }

  function oeffneScan() {
    scanFehler('');
    verwerfeScanBild();
    document.getElementById('scanLaedt').hidden = true;
    leereScanFelder();
    zeigeScanSchritt('bild');
    document.getElementById('scanModal').hidden = false;
  }

  function schliesseScan() {
    document.getElementById('scanModal').hidden = true;
    verwerfeScanBild();
    scanFehler('');
  }

  // Bild clientseitig verkleinern (max. 1800 px), damit auch Handyfotos
  // zuverlässig übertragen werden. Das Bild wird nie gespeichert.
  function verkleinereBild(datei) {
    return new Promise(function (aufloesen, ablehnen) {
      var leser = new FileReader();
      leser.onerror = function () { ablehnen(new Error('lesen')); };
      leser.onload = function () {
        var bild = new Image();
        bild.onerror = function () { ablehnen(new Error('bild')); };
        bild.onload = function () {
          var max = 1800;
          var b = bild.naturalWidth || 1;
          var h = bild.naturalHeight || 1;
          var skala = Math.min(1, max / Math.max(b, h));
          var zw = document.createElement('canvas');
          zw.width = Math.max(1, Math.round(b * skala));
          zw.height = Math.max(1, Math.round(h * skala));
          zw.getContext('2d').drawImage(bild, 0, 0, zw.width, zw.height);
          aufloesen(zw.toDataURL('image/jpeg', 0.85));
        };
        bild.src = String(leser.result);
      };
      leser.readAsDataURL(datei);
    });
  }

  function waehleBild(datei) {
    if (!datei) return;
    scanFehler('');
    if (!/^image\//i.test(datei.type || '')) {
      scanFehler('Bitte wähle eine Bilddatei aus.');
      return;
    }
    verkleinereBild(datei)
      .then(function (datenUrl) {
        setzeScanBild(datenUrl);
        zeigeScanSchritt('bild');
      })
      .catch(function () {
        scanFehler('Das Bild konnte nicht gelesen werden. Bitte wähle ein anderes Bild.');
      });
  }

  function fuelleScanFelder(daten) {
    var d = daten || {};
    setzeFeld('scanFin', d.fin);
    setzeFeld('scanHsn', d.hsn);
    setzeFeld('scanTsn', d.tsn);
    setzeFeld('scanHersteller', d.hersteller);
    setzeFeld('scanModell', d.fahrzeugtyp);
    setzeFeld('scanErstzulassung', d.erstzulassung);
    setzeFeld('scanKraftstoff', d.kraftstoff);
    setzeFeld('scanLeistung', d.leistung);
    setzeFeld('scanHubraum', d.hubraum);

    // Nur ein dezenter Hinweis, wenn die OCR die FIN als unsicher markiert hat.
    var unsicher = Array.isArray(d.unsichere_werte)
      ? d.unsichere_werte.some(function (x) { return /fin/i.test(String(x || '')); })
      : false;
    setzeFinHinweis(d.fin_unsicher === true || unsicher);
  }

  function erkenneFahrzeugschein() {
    if (!scanBildBase64) {
      scanFehler('Bitte zuerst ein Bild auswählen.');
      return;
    }
    scanFehler('');
    var laedt = document.getElementById('scanLaedt');
    var knopf = document.getElementById('scanErkennenBtn');
    laedt.hidden = false;
    knopf.disabled = true;

    holeJson('/api/customer/vehicles/scan', {
      method: 'POST',
      body: { image: scanBildBase64, imageMime: scanBildMime }
    })
      .then(function (r) {
        var json = r.json || {};
        if (r.status === 200 && json.fahrzeugdaten) {
          fuelleScanFelder(json.fahrzeugdaten);
          zeigeScanSchritt('daten');
          return;
        }
        scanFehler(json.fehler || 'Die Fahrzeugdaten konnten nicht erkannt werden. Bitte erneut fotografieren oder manuell eingeben.');
      })
      .catch(function () {
        scanFehler('Die Fahrzeugdaten konnten nicht erkannt werden. Bitte erneut versuchen oder manuell eingeben.');
      })
      .then(function () {
        laedt.hidden = true;
        knopf.disabled = false;
      });
  }

  function speichereFahrzeug() {
    if (speichert) return;
    scanFehler('');
    var daten = {
      fin: feldWert('scanFin'),
      hsn: feldWert('scanHsn'),
      tsn: feldWert('scanTsn'),
      make: feldWert('scanHersteller'),
      model: feldWert('scanModell'),
      first_registration: feldWert('scanErstzulassung'),
      fuel_type: feldWert('scanKraftstoff'),
      engine_power: feldWert('scanLeistung'),
      engine_displacement: feldWert('scanHubraum')
    };
    // Der Kunde hat die Daten im Scan-Dialog bereits geprüft und bestätigt.
    // Es blockiert nur eine leere oder klar ungültige FIN; das FIN-Feld bleibt
    // dabei editierbar, damit der Kunde direkt korrigieren kann.
    var fin = daten.fin.toUpperCase();
    if (!fin || !/^[A-Z0-9]{5,17}$/.test(fin)) {
      scanFehler('Bitte FIN prüfen oder manuell eingeben.');
      document.getElementById('scanFin').focus();
      return;
    }
    daten.fin = fin;

    var knopf = document.getElementById('scanSpeichern');
    speichert = true;
    knopf.disabled = true;

    holeJson('/api/customer/vehicles', { method: 'POST', body: daten })
      .then(function (r) {
        var json = r.json || {};
        if (r.status === 200 && json.fahrzeug && json.fahrzeug.id) {
          var fahrzeugId = json.fahrzeug.id;
          schliesseScan();
          ladeFahrzeuge();
          ladeUebersicht();
          // Direkt danach automatisch einen neuen Chat für dieses Fahrzeug öffnen.
          return starteChat(fahrzeugId, null);
        }
        scanFehler(json.fehler || 'Das Fahrzeug konnte nicht gespeichert werden.');
      })
      .catch(function () {
        scanFehler('Das Fahrzeug konnte nicht gespeichert werden. Bitte versuche es später erneut.');
      })
      .then(function () {
        speichert = false;
        knopf.disabled = false;
      });
  }

  /* ===== Übersicht / Abmelden ===== */

  function ladeUebersicht() {
    return holeJson('/api/customer/uebersicht')
      .then(function (r) {
        var d = r.json || {};
        setzeText('portalFahrzeuge', typeof d.fahrzeuge === 'number' ? String(d.fahrzeuge) : '0');
        setzeText('portalAnfragen', typeof d.anfragen === 'number' ? String(d.anfragen) : '0');
      })
      .catch(function () {
        setzeText('portalFahrzeuge', '0');
        setzeText('portalAnfragen', '0');
      });
  }

  function abmelden() {
    fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' })
      .catch(function () { /* Weiterleitung erfolgt in jedem Fall */ })
      .then(function () { window.location.assign('/login'); });
  }

  /* ===== Echtzeit (SSE-Brücke) ===== */

  function aktualisiereNachAenderung() {
    if (realtimeTimer) return;
    realtimeTimer = window.setTimeout(function () {
      realtimeTimer = null;
      if (aktuellerChatId) ladeChat(aktuellerChatId);
      ladeChats();
      if (aktuellerBereich === 'fahrzeuge') ladeFahrzeuge();
      if (aktuellerBereich === 'profil') ladeUebersicht();
    }, 400);
  }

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
      if (aktuellerChatId) ladeChat(aktuellerChatId);
    });

    realtimeQuelle.addEventListener('error', function () {
      // EventSource verbindet sich mit dem gesetzten "retry" automatisch neu;
      // zusätzlich beim nächsten Aufbau aus der DB nachladen (siehe "bereit").
    });

    window.addEventListener('beforeunload', function () {
      if (realtimeQuelle) realtimeQuelle.close();
    });
  }

  /* ===== Start ===== */

  function starte() {
    document.getElementById('scanBtn').addEventListener('click', oeffneScan);
    var scanBtn2 = document.getElementById('scanBtn2');
    if (scanBtn2) scanBtn2.addEventListener('click', oeffneScan);
    document.getElementById('scanSchliessen').addEventListener('click', schliesseScan);
    document.getElementById('scanKameraBtn').addEventListener('click', function () {
      document.getElementById('scanKamera').click();
    });
    document.getElementById('scanUploadBtn').addEventListener('click', function () {
      document.getElementById('scanUpload').click();
    });
    document.getElementById('scanKamera').addEventListener('change', function () {
      waehleBild(this.files && this.files[0]);
    });
    document.getElementById('scanUpload').addEventListener('change', function () {
      waehleBild(this.files && this.files[0]);
    });
    document.getElementById('scanErkennenBtn').addEventListener('click', erkenneFahrzeugschein);
    document.getElementById('scanFin').addEventListener('input', function () {
      setzeFinHinweis(false);
    });
    document.getElementById('scanVerwerfenBtn').addEventListener('click', function () {
      verwerfeScanBild();
      scanFehler('');
    });
    document.getElementById('scanManuellBtn').addEventListener('click', function () {
      scanFehler('');
      leereScanFelder();
      zeigeScanSchritt('daten');
    });
    document.getElementById('scanZurueck').addEventListener('click', function () {
      scanFehler('');
      zeigeScanSchritt('bild');
    });
    document.getElementById('scanSpeichern').addEventListener('click', speichereFahrzeug);
    document.getElementById('scanModal').addEventListener('click', function (e) {
      if (e.target === this) schliesseScan();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !document.getElementById('scanModal').hidden) schliesseScan();
    });

    document.getElementById('logoutBtn').addEventListener('click', abmelden);
    document.getElementById('chatZurueck').addEventListener('click', schliesseChat);

    var navKnoepfe = document.querySelectorAll('#kundenNav .kunden-nav-btn');
    for (var n = 0; n < navKnoepfe.length; n++) {
      navKnoepfe[n].addEventListener('click', function () {
        zeigeBereich(this.getAttribute('data-bereich'));
      });
    }

    document.getElementById('chatForm').addEventListener('submit', function (e) {
      e.preventDefault();
      sendeNachricht();
    });

    // Messenger-Verhalten: Enter sendet, Umschalt+Enter macht einen Zeilenumbruch.
    var chatInputFeld = document.getElementById('chatInput');
    chatInputFeld.addEventListener('input', passeEingabeAn);
    chatInputFeld.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendeNachricht();
      }
    });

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
        setzeText('kundeName', name);
        setzeText('kundeNameGross', name);
        setzeText('kundeProfilName', name);
        setzeText('kundeMail', json.email || 'Keine E-Mail hinterlegt');

        zeigeBereich('start');
        ladeFahrzeuge();
        ladeChats();
        ladeUebersicht();
        starteRealtime();
        // Benachrichtigungen (Service Worker + Subscription) initialisieren.
        if (window.GCPPush) window.GCPPush.init();

        // Über eine Benachrichtigung geöffnet? Dann direkt diesen Chat zeigen.
        var chatAusLink = new URLSearchParams(window.location.search).get('chat');
        if (chatAusLink) oeffneChat(chatAusLink);
      })
      .catch(function () {
        window.location.assign('/login');
      });
  }

  starte();
})();
