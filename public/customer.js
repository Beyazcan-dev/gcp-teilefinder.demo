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

  /* ===== Status ===== */

  var STATUS_LABELS = {
    neu: 'Neu',
    in_bearbeitung: 'In Bearbeitung',
    wartet_auf_kunde: 'Wartet auf Rückfrage',
    abgeschlossen: 'Abgeschlossen',
    abgebrochen: 'Abgebrochen'
  };

  function statusKlasse(status) {
    switch (status) {
      case 'abgeschlossen': return 'status-ok';
      case 'abgebrochen': return 'status-danger';
      case 'in_bearbeitung': return 'status-warn';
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

  /* ===== Startbereich: Fahrzeuge ===== */

  function fahrzeugKarte(f) {
    var karte = erzeuge('article', 'item-karte');
    var kopf = erzeuge('div', 'item-kopf');
    kopf.appendChild(erzeuge('span', 'item-titel', f.titel || 'Fahrzeug'));
    karte.appendChild(kopf);
    if (f.fin) karte.appendChild(zeile('FIN', f.fin, true));
    if (f.hsn || f.tsn) {
      karte.appendChild(zeile('HSN / TSN', [f.hsn, f.tsn].filter(Boolean).join(' / '), true));
    }

    var knopf = erzeuge('button', 'btn btn-primary chat-start', 'Chat starten');
    knopf.type = 'button';
    knopf.addEventListener('click', function () { starteChat(f.id, knopf); });
    karte.appendChild(knopf);
    return karte;
  }

  function zeigeStartFehler(text) {
    var box = document.getElementById('anfrageFehler');
    if (!text) {
      box.hidden = true;
      box.textContent = '';
      return;
    }
    box.textContent = text;
    box.hidden = false;
  }

  function ladeFahrzeuge() {
    var box = document.getElementById('fahrzeugAuswahl');
    var leer = document.getElementById('fahrzeugLeer');
    return holeJson('/api/customer/vehicles')
      .then(function (r) {
        var fahrzeuge = (r.json && r.json.fahrzeuge) || [];
        leereKnoten(box);
        if (!Array.isArray(fahrzeuge) || fahrzeuge.length === 0) {
          leer.hidden = false;
          return;
        }
        leer.hidden = true;
        for (var i = 0; i < fahrzeuge.length; i++) {
          box.appendChild(fahrzeugKarte(fahrzeuge[i]));
        }
      })
      .catch(function () {
        leereKnoten(box);
        leer.hidden = false;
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

  /* ===== „Letzte Chats“ ===== */

  function chatEintrag(c) {
    var knopf = document.createElement('button');
    knopf.type = 'button';
    knopf.className = 'chat-eintrag';

    var kopf = erzeuge('div', 'item-kopf');
    kopf.appendChild(erzeuge('span', 'item-titel', c.titel || 'Fahrzeug'));
    if (c.istEntwurf) {
      kopf.appendChild(erzeuge('span', 'status-badge status-info', 'Entwurf'));
    } else {
      kopf.appendChild(statusBadge(c.status));
    }
    knopf.appendChild(kopf);

    knopf.appendChild(erzeuge('span', 'chat-eintrag-meta', 'Letzte Aktivität: ' + formatiereDatum(c.aktualisiert || c.erstellt)));

    var zusatz = c.istEntwurf
      ? 'Noch nicht übergeben – du kannst den Chat fortsetzen.'
      : (c.schreibgeschuetzt ? 'Übergeben – nur noch lesbar.' : 'Offen – du kannst antworten.');
    knopf.appendChild(erzeuge('span', 'chat-eintrag-meta', zusatz));

    knopf.addEventListener('click', function () { oeffneChat(c.id); });
    return knopf;
  }

  function ladeChats() {
    var box = document.getElementById('chatsListe');
    var leer = document.getElementById('chatsLeer');
    return holeJson('/api/chats')
      .then(function (r) {
        var chats = (r.json && r.json.chats) || [];
        leereKnoten(box);
        if (!Array.isArray(chats) || chats.length === 0) {
          leer.hidden = false;
          return;
        }
        leer.hidden = true;
        for (var i = 0; i < chats.length; i++) {
          box.appendChild(chatEintrag(chats[i]));
        }
      })
      .catch(function () {
        leereKnoten(box);
        leer.textContent = 'Chats konnten nicht geladen werden.';
        leer.hidden = false;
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
    document.getElementById('bereichStart').hidden = true;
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
    document.getElementById('bereichStart').hidden = false;
    ladeChats();
    var start = document.getElementById('bereichStart');
    if (typeof start.scrollIntoView === 'function') {
      start.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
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
    zeichneFahrzeug(json.fahrzeug, chat.titel);
    zeichneStatusHinweis(json);
    zeichneVerlauf(json.nachrichten);
    zeichneZusammenfassung(json);
    zeichneEingabe(chat);
  }

  function zeichneFahrzeug(fzg, titel) {
    var box = document.getElementById('chatFahrzeug');
    leereKnoten(box);
    if (!fzg && !titel) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    box.appendChild(erzeuge('span', 'chat-kontext-titel', titel || 'Fahrzeug'));
    var teile = [];
    if (fzg && fzg.fin) teile.push('FIN ' + fzg.fin);
    if (fzg && (fzg.hsn || fzg.tsn)) {
      teile.push('HSN/TSN ' + [fzg.hsn, fzg.tsn].filter(Boolean).join('/'));
    }
    if (teile.length) {
      box.appendChild(erzeuge('span', 'chat-kontext-meta', teile.join(' · ')));
    }
  }

  function zeichneStatusHinweis(json) {
    var box = document.getElementById('chatStatusHinweis');
    box.hidden = true;
    box.textContent = '';
    var anfrage = json.anfrage;
    if (anfrage && anfrage.status === 'wartet_auf_kunde') {
      box.textContent = 'Unser GCP-Team hat eine Rückfrage. Du kannst unten im Chat antworten.';
      box.hidden = false;
    }
  }

  function nachrichtBlase(m) {
    var istKi = m.rolle === 'assistant';
    var istSystem = m.rolle === 'system';
    var klassen = istSystem
      ? 'chat-blase chat-blase--system'
      : (istKi ? 'chat-blase chat-blase--ki' : 'chat-blase chat-blase--kunde');
    var blase = erzeuge('div', klassen);
    blase.appendChild(erzeuge('span', 'chat-blase-rolle', istSystem ? 'Hinweis' : (istKi ? 'KI' : 'Du')));
    blase.appendChild(erzeuge('p', 'chat-blase-text', m.text || ''));
    if (m.zeit) blase.appendChild(erzeuge('span', 'chat-blase-zeit', formatiereDatum(m.zeit)));
    return blase;
  }

  function zeichneVerlauf(nachrichten) {
    var box = document.getElementById('chatVerlauf');
    leereKnoten(box);
    var liste = Array.isArray(nachrichten) ? nachrichten : [];
    if (liste.length === 0) {
      box.appendChild(erzeuge('p', 'muted', 'Noch keine Nachrichten vorhanden.'));
      return;
    }
    for (var i = 0; i < liste.length; i++) {
      box.appendChild(nachrichtBlase(liste[i]));
    }
    box.scrollTop = box.scrollHeight;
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
      var hinweis = (anfrage.status === 'wartet_auf_kunde')
        ? 'Unser GCP-Team hat eine Rückfrage – bitte antworte unten im Chat.'
        : 'Deine Anfrage liegt beim GCP-Team. Du wirst benachrichtigt, sobald es Neuigkeiten gibt.';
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
      readonly.textContent = 'Diese Anfrage wurde an unser GCP-Team übergeben und ist nur noch lesbar.';
    } else {
      form.hidden = false;
      readonly.hidden = true;
    }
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

  /* ===== Start ===== */

  function starte() {
    document.getElementById('scanBtn').addEventListener('click', function () {
      var hinweis = document.getElementById('scanHinweis');
      hinweis.textContent = 'Fahrzeugschein-Scan folgt in einem späteren Schritt. Bitte wähle vorerst ein Fahrzeug aus.';
      hinweis.hidden = false;
    });

    document.getElementById('logoutBtn').addEventListener('click', abmelden);
    document.getElementById('chatZurueck').addEventListener('click', schliesseChat);

    document.getElementById('chatForm').addEventListener('submit', function (e) {
      e.preventDefault();
      sendeNachricht();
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
        setzeText('kundeMail', json.email || 'Keine E-Mail hinterlegt');

        ladeFahrzeuge();
        ladeChats();
        ladeUebersicht();
      })
      .catch(function () {
        window.location.assign('/login');
      });
  }

  starte();
})();
