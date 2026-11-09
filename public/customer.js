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
  var speichert = false;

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

  /* ===== Start ===== */

  function starte() {
    document.getElementById('scanBtn').addEventListener('click', oeffneScan);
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
