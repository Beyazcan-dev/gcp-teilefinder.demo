(() => {
  'use strict';

  /* ============================================================
     Elementreferenzen
     ============================================================ */
  const ein = (id) => document.getElementById(id);

  const eingabeAnsicht = ein('eingabeAnsicht');
  const scanBtn = ein('scanBtn');
  const uploadBtn = ein('uploadBtn');
  const cameraInput = ein('cameraInput');
  const fileInput = ein('fileInput');
  const previewWrap = ein('previewWrap');
  const previewImg = ein('previewImg');
  const removeImgBtn = ein('removeImgBtn');
  const teilewunsch = ein('teilewunsch');
  const teilewunschSperre = ein('teilewunschSperre');
  const hsnInput = ein('hsn');
  const tsnInput = ein('tsn');
  const suchenBtn = ein('suchenBtn');
  const eingabeHinweis = ein('eingabeHinweis');

  const loadingSection = ein('loadingSection');
  const loadingText = ein('loadingText');
  const fortschrittListe = ein('fortschrittListe');
  const abbrechenBtn = ein('abbrechenBtn');
  const hinweisBereich = ein('hinweisBereich');

  const errorSection = ein('errorSection');
  const errorText = ein('errorText');
  const errorCloseBtn = ein('errorCloseBtn');

  const ergebnisAnsicht = ein('ergebnisAnsicht');

  const fahrzeugModal = ein('fahrzeugModal');
  const fahrzeugModalInhalt = ein('fahrzeugModalInhalt');
  const fahrzeugModalActions = ein('fahrzeugModalActions');

  const klaerungModal = ein('klaerungModal');
  const klaerungFrage = ein('klaerungFrage');
  const klaerungAntwort = ein('klaerungAntwort');
  const klaerungWeiterBtn = ein('klaerungWeiterBtn');

  /* ============================================================
     Zustand
     ============================================================ */
  let currentImage = null;          // { data: base64, mime: string }
  let lauf = 0;                     // Zähler-Token gegen verspätete Antworten
  let aborter = null;               // aktueller AbortController
  let abgebrochenDurchNutzer = false;
  let laufModus = '';               // 'foto' | 'suche'

  let hatteFoto = false;
  let fahrzeugdaten = null;
  let fotoBestaetigt = false;       // Fahrzeugdaten des aktuellen Fotos bestätigt
  let freigabeTeilewunsch = null;   // finale, valide Prüfung
  let teilewunschAktuell = '';
  let klaerungsrunden = 0;
  let finFinal = '';
  let finUnsicher = false;
  let letzterFortschritt = '';

  let aktiverFahrzeugResolver = null;
  let aktiverKlaerungResolver = null;

  const MAX_KLAERUNGSRUNDEN = 3;

  /* ============================================================
     Kamera / Upload / Vorschau (bestehende Logik)
     ============================================================ */
  scanBtn.addEventListener('click', () => cameraInput.click());
  uploadBtn.addEventListener('click', () => fileInput.click());

  cameraInput.addEventListener('change', (e) => handleFile(e.target.files && e.target.files[0]));
  fileInput.addEventListener('change', (e) => handleFile(e.target.files && e.target.files[0]));

  removeImgBtn.addEventListener('click', () => {
    fotoVerwerfen();
    zeigeEingabeHinweis('Foto entfernt. Du kannst ohne Foto mit HSN und TSN fortfahren.');
  });

  function handleFile(file) {
    if (!file) return;
    if (!file.type || !file.type.startsWith('image/')) {
      zeigeError('Bitte wähle eine Bilddatei aus.');
      return;
    }
    const reader = new FileReader();
    reader.onload = (ev) => {
      const dataUrl = ev.target.result || '';
      const comma = dataUrl.indexOf(',');
      if (comma === -1) {
        zeigeError('Das Bild konnte nicht gelesen werden.');
        return;
      }
      const meta = dataUrl.slice(0, comma);
      const mimeMatch = meta.match(/data:(image\/[a-z0-9.+-]+);base64/i);
      const mime = mimeMatch ? mimeMatch[1] : 'image/jpeg';
      const base64 = dataUrl.slice(comma + 1);
      if (!base64) {
        zeigeError('Das Bild konnte nicht gelesen werden.');
        return;
      }
      currentImage = { data: base64, mime };
      previewImg.src = dataUrl;
      previewWrap.hidden = false;
      pruefeFotoUndBestaetige();
    };
    reader.onerror = () => zeigeError('Das Bild konnte nicht gelesen werden.');
    reader.readAsDataURL(file);
  }

  function fotoVerwerfen() {
    currentImage = null;
    fotoBestaetigt = false;
    previewImg.src = '';
    previewWrap.hidden = true;
    cameraInput.value = '';
    fileInput.value = '';
    fahrzeugdaten = null;
    finFinal = '';
    finUnsicher = false;
    sperreTeilewunsch(false);
  }

  function sperreTeilewunsch(sperren) {
    teilewunsch.disabled = sperren;
    suchenBtn.disabled = sperren;
    teilewunschSperre.hidden = !sperren;
  }

  /* ============================================================
     Foto prüfen: Fahrzeugdaten anzeigen, bestätigen oder ablehnen
     ============================================================ */
  async function pruefeFotoUndBestaetige() {
    if (!currentImage) return;

    const meinLauf = ++lauf;
    laufModus = 'foto';
    abgebrochenDurchNutzer = false;
    if (aborter) aborter.abort();
    aborter = new AbortController();

    fotoBestaetigt = false;
    fahrzeugdaten = null;
    finFinal = '';
    finUnsicher = false;

    errorSection.hidden = true;
    eingabeHinweis.hidden = true;
    eingabeHinweis.textContent = '';
    ergebnisAnsicht.hidden = true;
    ergebnisAnsicht.innerHTML = '';
    hinweisBereich.hidden = true;
    hinweisBereich.innerHTML = '';
    fortschrittListe.innerHTML = '';
    letzterFortschritt = '';

    sperreTeilewunsch(true);
    eingabeAnsicht.hidden = true;
    loadingSection.hidden = false;
    setzeLadetext('Fahrzeugdaten werden gelesen');
    fuegeFortschrittHinzu('Fahrzeugdaten werden gelesen');
    window.scrollTo({ top: 0, behavior: 'smooth' });

    try {
      const antwort = await fetch('/api/analyse', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image: currentImage.data, imageMime: currentImage.mime }),
        signal: aborter.signal,
      });
      if (meinLauf !== lauf) return;

      const json = await antwort.json().catch(() => ({}));
      if (meinLauf !== lauf) return;

      if (!antwort.ok || !json || !json.fahrzeugdaten) {
        zurueckZurEingabe((json && json.fehler) || 'Die Fahrzeugdaten konnten nicht gelesen werden.');
        return;
      }

      const gelesen = json.fahrzeugdaten;
      loadingSection.hidden = true;
      eingabeAnsicht.hidden = false;

      const aktion = await oeffneFahrzeugModal(gelesen);
      if (meinLauf !== lauf) return;

      if (aktion === 'bestaetigen') {
        fahrzeugdaten = gelesen;
        fotoBestaetigt = true;
        finFinal = gelesen.fin_lesbar === true && gelesen.fin ? String(gelesen.fin) : '';
        finUnsicher = gelesen.fin_unsicher === true;
        sperreTeilewunsch(false);
        zeigeEingabeHinweis(
          finFinal
            ? 'Fahrzeugdaten bestätigt. Bitte jetzt den Teilewunsch eingeben.'
            : 'Fahrzeugdaten bestätigt (ohne FIN). Bitte jetzt den Teilewunsch eingeben.'
        );
        teilewunsch.focus();
        return;
      }

      // Ablehnung: Foto verwerfen und erneut aufnehmen lassen
      fotoVerwerfen();
      zeigeEingabeHinweis(
        'Foto abgelehnt. Bitte den Fahrzeugschein erneut aufnehmen – vollständig, scharf und ohne Spiegelung.',
        'warn'
      );
      cameraInput.click();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (err) {
      if (meinLauf !== lauf) return;
      if (abgebrochenDurchNutzer || (err && err.name === 'AbortError')) return;
      zurueckZurEingabe('Die Anfrage ist fehlgeschlagen. Bitte erneut versuchen.');
    }
  }

  /* ============================================================
     Start & Prüfung der Eingabe (A)
     ============================================================ */
  suchenBtn.addEventListener('click', () => starteVorgang());

  teilewunsch.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      starteVorgang();
    }
  });

  abbrechenBtn.addEventListener('click', () => {
    const warFotoPruefung = laufModus === 'foto';
    abgebrochenDurchNutzer = true;
    lauf += 1;
    if (aborter) {
      aborter.abort();
      aborter = null;
    }
    beendeLaufen();
    if (warFotoPruefung) {
      fotoVerwerfen();
      zeigeEingabeHinweis('Foto-Prüfung abgebrochen. Bitte den Fahrzeugschein erneut aufnehmen.', 'warn');
    } else {
      zeigeEingabeHinweis('Vorgang abgebrochen.');
    }
  });

  errorCloseBtn.addEventListener('click', () => {
    errorSection.hidden = true;
  });

  async function starteVorgang() {
    if (currentImage && !fotoBestaetigt) {
      zeigeError('Bitte bestätige zuerst die Fahrzeugdaten aus dem Foto.');
      return;
    }

    const wunsch = teilewunsch.value.trim();
    if (!wunsch) {
      zeigeError('Bitte gib zuerst deinen Teilewunsch ein.');
      teilewunsch.focus();
      return;
    }
    const hsn = hsnInput.value.trim();
    const tsn = tsnInput.value.trim();
    if (!currentImage && !hsn && !tsn) {
      zeigeError('Bitte ein Fahrzeugschein-Foto aufnehmen oder HSN/TSN eingeben.');
      return;
    }

    // Bei bestätigtem Foto liegen die Fahrzeugdaten bereits vor.
    const nutzeBestaetigteDaten = Boolean(currentImage && fotoBestaetigt && fahrzeugdaten);

    const meinLauf = ++lauf;
    laufModus = 'suche';
    abgebrochenDurchNutzer = false;
    if (aborter) aborter.abort();
    aborter = new AbortController();

    hatteFoto = Boolean(currentImage);
    if (!nutzeBestaetigteDaten) {
      fahrzeugdaten = null;
      finFinal = '';
      finUnsicher = false;
    }
    freigabeTeilewunsch = null;
    teilewunschAktuell = wunsch;
    klaerungsrunden = 0;

    errorSection.hidden = true;
    eingabeHinweis.hidden = true;
    eingabeHinweis.textContent = '';
    ergebnisAnsicht.hidden = true;
    ergebnisAnsicht.innerHTML = '';
    hinweisBereich.hidden = true;
    hinweisBereich.innerHTML = '';
    fortschrittListe.innerHTML = '';
    letzterFortschritt = '';

    eingabeAnsicht.hidden = true;
    loadingSection.hidden = false;
    if (nutzeBestaetigteDaten) {
      setzeLadetext('Teilewunsch wird geprüft');
    } else {
      setzeLadetext('Fahrzeugdaten werden gelesen');
      fuegeFortschrittHinzu('Fahrzeugdaten werden gelesen');
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });

    try {
      /* ---------- Schritt B: Fahrzeugdaten lesen (nur ohne bestätigtes Foto) ---------- */
      if (!nutzeBestaetigteDaten) {
        const body = {};
        if (hsn) body.hsn = hsn;
        if (tsn) body.tsn = tsn;

        const antwort = await fetch('/api/analyse', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: aborter.signal,
        });
        if (meinLauf !== lauf) return;

        const json = await antwort.json().catch(() => ({}));
        if (meinLauf !== lauf) return;

        if (!antwort.ok || !json || !json.fahrzeugdaten) {
          zurueckZurEingabe((json && json.fehler) || 'Die Fahrzeugdaten konnten nicht gelesen werden.');
          return;
        }
        fahrzeugdaten = json.fahrzeugdaten;

        /* ---------- Schritt C: Hinweis ohne FIN ---------- */
        zeigeHinweis('Ohne FIN ist die Zuordnung des Teils eingeschränkt. HSN und TSN werden nicht erfunden oder ergänzt.');
      }

      /* ---------- Schritt D: Teilewunsch prüfen ---------- */
      const pruefung = await pruefeTeilewunsch(meinLauf);
      if (meinLauf !== lauf || !pruefung) return;
      freigabeTeilewunsch = pruefung;

      /* ---------- Schritt E: Recherche (SSE) ---------- */
      const recherche = await leseRecherche(meinLauf);
      if (meinLauf !== lauf || !recherche) return;

      /* ---------- Schritt F: Ergebnisansicht ---------- */
      renderErgebnis(recherche);
    } catch (err) {
      if (meinLauf !== lauf) return;
      if (abgebrochenDurchNutzer || (err && err.name === 'AbortError')) return;
      zurueckZurEingabe('Die Anfrage ist fehlgeschlagen. Bitte erneut versuchen.');
    }
  }

  /* ============================================================
     Schritt D: Teilewunsch prüfen (inkl. Rückfragen)
     ============================================================ */
  async function pruefeTeilewunsch(meinLauf) {
    setzeLadetext('Teilewunsch wird geprüft');
    fuegeFortschrittHinzu('Teilewunsch wird geprüft');

    while (true) {
      const antwort = await fetch('/api/pruefen', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ teilewunsch: teilewunschAktuell, fahrzeugdaten }),
        signal: aborter.signal,
      });
      if (meinLauf !== lauf) return null;

      const json = await antwort.json().catch(() => ({}));
      if (meinLauf !== lauf) return null;

      if (!antwort.ok) {
        zurueckZurEingabe((json && json.fehler) || 'Der Teilewunsch konnte nicht geprüft werden.');
        return null;
      }

      const p = (json && json.pruefung) || {};

      if (p.status === 'valid') return p;

      if (p.status === 'clarification_required') {
        if (klaerungsrunden >= MAX_KLAERUNGSRUNDEN) {
          zurueckZurEingabe(null);
          zeigeEingabeHinweis(
            'Nach drei Rückfragen konnte der Teilewunsch nicht eindeutig geklärt werden. ' +
            'Bitte beschreiben Sie das benötigte Teil gezielter (Bauteil, Einbauposition, links/rechts) und starten Sie die Suche erneut.',
            'warn'
          );
          return null;
        }
        const antwortText = await oeffneKlaerungModal(p.question);
        if (meinLauf !== lauf) return null;
        if (!antwortText) return null;
        teilewunschAktuell = teilewunschAktuell + ' – ' + antwortText;
        klaerungsrunden += 1;
        continue;
      }

      // status === "invalid"
      zurueckZurEingabe(p.fehler || 'Ungenaue Eingabe. Bitte beschreiben Sie das benötigte Teil genauer.');
      return null;
    }
  }

  /* ============================================================
     Schritt E: Recherche über SSE lesen
     ============================================================ */
  async function leseRecherche(meinLauf) {
    const antwort = await fetch('/api/recherche', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fahrzeugdaten,
        teilewunsch: teilewunschAktuell,
        klareungsrunden: klaerungsrunden,
      }),
      signal: aborter.signal,
    });
    if (meinLauf !== lauf) return null;

    if (!antwort.ok || !antwort.body) {
      zurueckZurEingabe('Die Recherche konnte nicht gestartet werden.');
      return null;
    }

    const reader = antwort.body.getReader();
    const decoder = new TextDecoder();
    let puffer = '';
    let ergebnis = null;
    let fehlerText = '';

    while (true) {
      const { value, done } = await reader.read();
      if (meinLauf !== lauf) return null;
      if (done) break;

      puffer += decoder.decode(value, { stream: true });

      let grenze;
      while ((grenze = puffer.indexOf('\n\n')) !== -1) {
        const block = puffer.slice(0, grenze);
        puffer = puffer.slice(grenze + 2);

        const ev = parseSseBlock(block);
        if (!ev) continue;

        if (ev.event === 'fortschritt' && ev.data && ev.data.meldung) {
          setzeLadetext(ev.data.meldung);
          fuegeFortschrittHinzu(ev.data.meldung);
        } else if (ev.event === 'ergebnis' && ev.data) {
          ergebnis = ev.data;
        } else if (ev.event === 'fehler' && ev.data) {
          fehlerText = ev.data.fehler || 'Die Recherche ist fehlgeschlagen.';
        }
      }
    }

    if (fehlerText) {
      zurueckZurEingabe(fehlerText);
      return null;
    }
    if (!ergebnis || !ergebnis.ergebnis) {
      zurueckZurEingabe('Es wurde kein Ergebnis geliefert.');
      return null;
    }
    return ergebnis;
  }

  function parseSseBlock(block) {
    let event = 'message';
    const datenZeilen = [];
    for (const rohZeile of block.split('\n')) {
      const zeile = rohZeile.replace(/\r$/, '');
      if (zeile.startsWith('event:')) {
        event = zeile.slice(6).trim();
      } else if (zeile.startsWith('data:')) {
        datenZeilen.push(zeile.slice(5).trim());
      }
    }
    if (!datenZeilen.length) return null;
    try {
      return { event, data: JSON.parse(datenZeilen.join('\n')) };
    } catch {
      return null;
    }
  }

  /* ============================================================
     Modals (C: Fahrzeugdaten, D: Rückfrage)
     ============================================================ */
  function oeffneFahrzeugModal(fz) {
    return new Promise((resolve) => {
      let erledigt = false;
      let onKey = null;
      const fertig = (aktion) => {
        if (erledigt) return;
        erledigt = true;
        aktiverFahrzeugResolver = null;
        if (onKey) document.removeEventListener('keydown', onKey);
        fahrzeugModal.hidden = true;
        fahrzeugModalInhalt.innerHTML = '';
        fahrzeugModalActions.innerHTML = '';
        resolve(aktion);
      };
      aktiverFahrzeugResolver = fertig;

      onKey = (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          fertig('ablehnen');
        }
      };
      document.addEventListener('keydown', onKey);

      const fin = fz && fz.fin_lesbar === true && fz.fin ? String(fz.fin) : '';
      const markeModell = [fz && fz.hersteller, fz && fz.fahrzeugtyp]
        .map((x) => (x == null ? '' : String(x).trim()))
        .filter(Boolean)
        .join(' ');
      const zeilen = [
        ['FIN', fin || 'nicht erkannt'],
        ['HSN', fz && fz.hsn],
        ['TSN', fz && fz.tsn],
        ['Baujahr / Erstzulassung', fz && fz.erstzulassung],
        ['Marke / Modell', markeModell],
      ];

      const liste = document.createElement('div');
      liste.className = 'fz-liste';
      zeilen.forEach(([label, wert]) => {
        const roh = wert == null ? '' : String(wert).trim();
        const wertText = roh || 'nicht erkannt';
        const row = document.createElement('div');
        row.className = 'fz-row';
        row.innerHTML = `
          <span class="fz-label">${escapeHtml(label)}</span>
          <span class="fz-wert${roh ? '' : ' fz-wert-leer'}">${escapeHtml(wertText)}</span>
        `;
        liste.appendChild(row);
      });
      fahrzeugModalInhalt.appendChild(liste);

      const frage = document.createElement('p');
      frage.className = 'modal-frage';
      frage.textContent = 'Sind diese Fahrzeugdaten richtig?';
      fahrzeugModalInhalt.appendChild(frage);

      const unsicher = Array.isArray(fz && fz.unsichere_werte)
        ? fz.unsichere_werte.filter((x) => String(x || '').trim())
        : [];
      if ((fz && fz.fin_unsicher === true) || unsicher.length) {
        const warn = document.createElement('p');
        warn.className = 'modal-warn';
        warn.textContent = 'Einige Werte wurden unsicher gelesen – bitte genau abgleichen.';
        fahrzeugModalInhalt.appendChild(warn);
      }

      const bestaetigen = baueButton('Bestätigen', 'btn btn-primary', () => fertig('bestaetigen'));
      const neuesFoto = baueButton('Neues Foto', 'btn btn-ghost', () => fertig('ablehnen'));
      fahrzeugModalActions.append(bestaetigen, neuesFoto);

      fahrzeugModal.hidden = false;
      bestaetigen.focus();
    });
  }

  function oeffneKlaerungModal(frage) {
    return new Promise((resolve) => {
      klaerungFrage.textContent = frage || 'Bitte präzisieren Sie den benötigten Teilewunsch.';
      klaerungAntwort.value = '';
      aktiverKlaerungResolver = (antwort) => resolve(antwort);
      klaerungModal.hidden = false;
      klaerungWeiterBtn.focus();
    });
  }

  klaerungWeiterBtn.addEventListener('click', () => {
    const resolver = aktiverKlaerungResolver;
    if (!resolver) return;
    const text = klaerungAntwort.value.trim();
    if (!text) {
      klaerungAntwort.focus();
      return;
    }
    aktiverKlaerungResolver = null;
    klaerungModal.hidden = true;
    resolver(text);
  });

  function schliesseFahrzeugModal() {
    if (aktiverFahrzeugResolver) {
      const resolver = aktiverFahrzeugResolver;
      aktiverFahrzeugResolver = null;
      resolver('abgebrochen');
    }
    fahrzeugModal.hidden = true;
    fahrzeugModalInhalt.innerHTML = '';
    fahrzeugModalActions.innerHTML = '';
  }

  function schliesseKlaerungModal() {
    if (aktiverKlaerungResolver) {
      const resolver = aktiverKlaerungResolver;
      aktiverKlaerungResolver = null;
      klaerungModal.hidden = true;
      resolver('');
    }
  }

  function baueButton(text, klasse, onClick) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = klasse;
    button.textContent = text;
    button.addEventListener('click', onClick);
    return button;
  }

  /* ============================================================
     Ansichtswechsel / Ablaufsteuerung
     ============================================================ */
  function beendeLaufen() {
    loadingSection.hidden = true;
    eingabeAnsicht.hidden = false;
    aborter = null;
    schliesseFahrzeugModal();
    schliesseKlaerungModal();
  }

  function zurueckZurEingabe(fehlerText) {
    lauf += 1;
    beendeLaufen();
    if (fehlerText) zeigeError(fehlerText);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function resetAlles() {
    lauf += 1;
    if (aborter) {
      aborter.abort();
      aborter = null;
    }
    abgebrochenDurchNutzer = false;
    laufModus = '';

    schliesseFahrzeugModal();
    schliesseKlaerungModal();

    currentImage = null;
    fotoBestaetigt = false;
    previewImg.src = '';
    previewWrap.hidden = true;
    cameraInput.value = '';
    fileInput.value = '';

    teilewunsch.value = '';
    hsnInput.value = '';
    tsnInput.value = '';

    fahrzeugdaten = null;
    freigabeTeilewunsch = null;
    teilewunschAktuell = '';
    klaerungsrunden = 0;
    finFinal = '';
    finUnsicher = false;
    hatteFoto = false;
    sperreTeilewunsch(false);

    ergebnisAnsicht.hidden = true;
    ergebnisAnsicht.innerHTML = '';
    errorSection.hidden = true;
    loadingSection.hidden = true;
    hinweisBereich.hidden = true;
    hinweisBereich.innerHTML = '';
    fortschrittListe.innerHTML = '';
    letzterFortschritt = '';
    eingabeHinweis.hidden = true;
    eingabeHinweis.textContent = '';

    eingabeAnsicht.hidden = false;
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function zeigeError(msg) {
    errorText.textContent = msg;
    errorSection.hidden = false;
  }

  function zeigeEingabeHinweis(text, typ) {
    eingabeHinweis.textContent = text;
    eingabeHinweis.className = 'hinweis-box' + (typ === 'warn' ? ' hinweis-box--warn' : '');
    eingabeHinweis.hidden = false;
  }

  function zeigeHinweis(text) {
    const item = document.createElement('div');
    item.className = 'hinweis-item';
    item.textContent = text;
    hinweisBereich.appendChild(item);
    hinweisBereich.hidden = false;
  }

  function setzeLadetext(text) {
    loadingText.textContent = text;
  }

  function fuegeFortschrittHinzu(text) {
    if (!text || text === letzterFortschritt) return;
    letzterFortschritt = text;
    const li = document.createElement('li');
    li.className = 'fortschritt-item';
    li.textContent = text;
    fortschrittListe.appendChild(li);
  }

  /* ============================================================
     F) Ergebnisansicht
     ============================================================ */
  const ERGEBNIS_STATUS_TEXTE = {
    belegter_recherchekandidat: 'Belegter Recherchekandidat',
    mehrere_varianten: 'Mehrere Varianten gefunden',
    widerspruechliche_ergebnisse: 'Widersprüchliche Ergebnisse',
    kein_belegter_treffer: 'Kein belegter Treffer',
    recherche_teilweise_nicht_verfuegbar: 'Recherche teilweise nicht verfügbar',
    recherche_technisch_fehlgeschlagen: 'Recherche technisch fehlgeschlagen',
  };

  const ERGEBNIS_STATUS_TON = {
    belegter_recherchekandidat: 'status-ok',
    mehrere_varianten: 'status-info',
    widerspruechliche_ergebnisse: 'status-warn',
    kein_belegter_treffer: 'status-danger',
    recherche_teilweise_nicht_verfuegbar: 'status-warn',
    recherche_technisch_fehlgeschlagen: 'status-danger',
  };

  const WEG_GRUND_TEXTE = {
    nur_clientseitig_und_captcha:
      'Bilstein PartsFinder ist nur clientseitig mit CAPTCHA nutzbar – bitte manuell im Katalog prüfen (https://partsfinder.bilsteingroup.com/de/index).',
    nicht_konfiguriert: 'Such-API nicht konfiguriert.',
    keine_suchtreffer: 'Keine Suchtreffer.',
    seiten_nicht_abrufbar: 'Quellseiten nicht abrufbar.',
    technischer_fehler: 'Technischer Fehler.',
    http_429: 'Rate Limit erreicht.',
    timeout: 'Zeitüberschreitung.',
    abgebrochen: 'Zeitüberschreitung.',
  };

  function renderErgebnis(daten) {
    const e = (daten && daten.ergebnis) || {};

    loadingSection.hidden = true;
    eingabeAnsicht.hidden = true;
    ergebnisAnsicht.innerHTML = '';
    ergebnisAnsicht.hidden = false;

    if (daten && daten.abgebrochen === true) {
      const hinweis = document.createElement('div');
      hinweis.className = 'abgebrochen-hinweis';
      hinweis.textContent = 'Recherche abgebrochen – nur Teilergebnisse.';
      ergebnisAnsicht.appendChild(hinweis);
    }

    ergebnisAnsicht.appendChild(baueFinKarte());
    ergebnisAnsicht.appendChild(baueFahrzeugKarte());
    ergebnisAnsicht.appendChild(baueTeilewunschKarte());
    ergebnisAnsicht.appendChild(baueRechercheKarte(e));
    ergebnisAnsicht.appendChild(baueOeKandidatenKarte(e));
    ergebnisAnsicht.appendChild(baueZubehoerKarte(e));
    ergebnisAnsicht.appendChild(baueQuellenKarte(e));

    const wegeKarte = baueWegeKarte(e);
    if (wegeKarte) ergebnisAnsicht.appendChild(wegeKarte);

    ergebnisAnsicht.appendChild(baueSicherheitsHinweis());
    ergebnisAnsicht.appendChild(baueResetKarte());

    ergebnisAnsicht.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  /* 1. Bestätigte FIN */
  function baueFinKarte() {
    const karte = macheKarte(iconCar(), 'Fahrzeug / FIN', null, 0.05);
    const body = karte.querySelector('.card-body');

    if (finFinal) {
      const box = document.createElement('div');
      box.className = 'fin-result';
      box.innerHTML = `
        <div class="num-label">Bestätigte FIN</div>
        <div class="fin-value fin-value-big">${escapeHtml(finFinal)}</div>
        ${finUnsicher ? '<p class="fin-warn">FIN unsicher gelesen – bitte genau abgleichen.</p>' : ''}
      `;
      body.appendChild(box);
    } else {
      const box = document.createElement('div');
      box.className = 'fin-result fin-result-leer';
      box.innerHTML = `
        <div class="num-label">FIN</div>
        <div class="muted">Keine FIN vorhanden</div>
      `;
      body.appendChild(box);
    }
    return karte;
  }

  /* 2. Übrige Fahrzeugdaten (nur befüllte Werte) */
  function baueFahrzeugKarte() {
    const karte = macheKarte(iconCar(), 'Fahrzeugdaten', null, 0.1);
    const body = karte.querySelector('.card-body');
    const f = fahrzeugdaten || {};

    const felder = [
      ['HSN', f.hsn],
      ['TSN', f.tsn],
      ['Hersteller', f.hersteller],
      ['Fahrzeugtyp', f.fahrzeugtyp],
      ['Erstzulassung', f.erstzulassung],
      ['Kraftstoff', f.kraftstoff],
      ['Leistung', f.leistung],
      ['Hubraum', f.hubraum],
    ];

    let etwas = false;
    felder.forEach(([label, wert]) => {
      if (wert == null || !String(wert).trim()) return;
      etwas = true;
      body.insertAdjacentHTML('beforeend', kvZeile(label, wert));
    });

    const unsicher = Array.isArray(f.unsichere_werte)
      ? f.unsichere_werte.filter((x) => String(x || '').trim())
      : [];
    if (unsicher.length) {
      etwas = true;
      const warnung = document.createElement('p');
      warnung.className = 'muted';
      warnung.textContent = 'Unsichere Werte: ' + unsicher.join(', ');
      body.appendChild(warnung);
    }

    if (!etwas) {
      body.innerHTML = '<div class="muted">Keine weiteren Fahrzeugdaten vorhanden.</div>';
    }
    return karte;
  }

  /* 3. Normalisierter Teilewunsch */
  function baueTeilewunschKarte() {
    const karte = macheKarte(iconPart(), 'Teilewunsch', null, 0.15);
    const body = karte.querySelector('.card-body');
    const p = freigabeTeilewunsch || {};

    if (p.normalized_part) {
      body.insertAdjacentHTML('beforeend', `
        <div>
          <div class="num-label">Normalisiertes Teil</div>
          <div class="text-block">${escapeHtml(p.normalized_part)}</div>
        </div>
      `);
    } else {
      body.insertAdjacentHTML('beforeend', '<div class="muted">Keine normalisierte Teilebezeichnung erhalten.</div>');
    }
    if (p.position) {
      body.insertAdjacentHTML('beforeend', kvZeile('Einbauposition', p.position));
    }
    return karte;
  }

  /* 4. Rechercheergebnis */
  function baueRechercheKarte(e) {
    const status = e.ergebnisstatus || '';
    const ton = ERGEBNIS_STATUS_TON[status] || 'status-info';
    const label = ERGEBNIS_STATUS_TEXTE[status] || 'Ergebnis';
    const text = e.ergebnisstatus_text || ERGEBNIS_STATUS_TEXTE[status] || 'Ergebnis liegt vor.';

    const karte = macheKarte(
      iconSearch(),
      'Rechercheergebnis',
      `<span class="status-badge ${ton}">${escapeHtml(label)}</span>`,
      0.2
    );
    karte.querySelector('.card-body').innerHTML = `<div class="text-block">${escapeHtml(text)}</div>`;
    return karte;
  }

  /* 5. OE-Kandidaten */
  function baueOeKandidatenKarte(e) {
    const karte = macheKarte(iconNumbers(), 'OE-Kandidaten', null, 0.25);
    const body = karte.querySelector('.card-body');
    const liste = Array.isArray(e.oe_kandidaten) ? e.oe_kandidaten : [];

    if (!liste.length) {
      body.innerHTML = '<div class="num-empty">Keine OE-Nummern belegt.</div>';
      return karte;
    }

    liste.forEach((k) => {
      const kandidat = k || {};
      const quellen = Array.isArray(kandidat.quellen) ? kandidat.quellen.filter((q) => String(q || '').trim()) : [];
      const div = document.createElement('div');
      div.className = 'item-karte';
      div.innerHTML = `
        <div class="item-kopf">
          <span class="item-titel mono">${escapeHtml(String(kandidat.nummer || 'Ohne Nummer'))}</span>
          <span class="status-badge ${kandidat.belegt === true ? 'status-ok' : 'status-warn'}">
            ${kandidat.belegt === true ? 'belegt' : 'nicht belegt'}
          </span>
        </div>
        ${kandidat.bezeichnung ? kvZeile('Bezeichnung', kandidat.bezeichnung) : ''}
        ${kandidat.position ? kvZeile('Einbauposition', kandidat.position) : ''}
        ${quellen.length ? quellenBlock(quellen) : ''}
      `;
      body.appendChild(div);
    });
    return karte;
  }

  /* 6. Zubehörartikel (Marke + Artikelnummer gemeinsam) */
  function baueZubehoerKarte(e) {
    const karte = macheKarte(iconBox(), 'Zubehörartikel', null, 0.3);
    const body = karte.querySelector('.card-body');
    const liste = Array.isArray(e.zubehoerartikel) ? e.zubehoerartikel : [];

    if (!liste.length) {
      body.innerHTML = '<div class="num-empty">Keine Zubehörartikel belegt.</div>';
      return karte;
    }

    liste.forEach((z) => {
      const artikel = z || {};
      const oe = Array.isArray(artikel.oe_referenzen) ? artikel.oe_referenzen.filter((x) => String(x || '').trim()) : [];
      const quellen = Array.isArray(artikel.quellen) ? artikel.quellen.filter((q) => String(q || '').trim()) : [];
      const div = document.createElement('div');
      div.className = 'item-karte';
      div.innerHTML = `
        <div class="item-kopf">
          <span class="item-titel mono">${escapeHtml(String(artikel.marke || 'Ohne Marke'))} · ${escapeHtml(String(artikel.artikelnummer || 'ohne Nummer'))}</span>
        </div>
        ${artikel.position ? kvZeile('Einbauposition', artikel.position) : ''}
        ${oe.length ? `
          <div>
            <div class="num-label">OE-Referenzen</div>
            <div class="chip-list">${oe.map((x) => `<span class="chip">${escapeHtml(x)}</span>`).join('')}</div>
          </div>
        ` : ''}
        ${quellen.length ? quellenBlock(quellen) : ''}
      `;
      body.appendChild(div);
    });
    return karte;
  }

  /* 7. Quellen und offene Einschränkungen */
  function baueQuellenKarte(e) {
    const karte = macheKarte(iconLink(), 'Quellen &amp; Einschränkungen', null, 0.35);
    const body = karte.querySelector('.card-body');

    const quellen = Array.isArray(e.quellen) ? e.quellen.filter((q) => String(q || '').trim()) : [];
    const einschraenkungen = Array.isArray(e.offene_einschraenkungen)
      ? e.offene_einschraenkungen.filter((x) => String(x || '').trim())
      : [];

    if (quellen.length) {
      body.insertAdjacentHTML('beforeend', `
        <div>
          <div class="num-label">Quellen</div>
          <div class="quellen-liste">
            ${quellen.map((q) => `<div class="quelle-item">${escapeHtml(q)}</div>`).join('')}
          </div>
        </div>
      `);
    }

    if (einschraenkungen.length) {
      body.insertAdjacentHTML('beforeend', `
        <div>
          <div class="num-label">Offene Einschränkungen</div>
          <ul class="liste">${einschraenkungen.map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul>
        </div>
      `);
    }

    if (!quellen.length && !einschraenkungen.length) {
      body.innerHTML = '<div class="muted">Keine Quellen und keine Einschränkungen angegeben.</div>';
    }
    return karte;
  }

  /* Zusätzlich: Status der Recherchewege */
  function baueWegeKarte(e) {
    const wege = (e && e.wege) || {};
    const a = wege.a || {};
    const b = wege.b || {};

    const probleme = [];
    if (a.verfuegbar === false) {
      probleme.push({ titel: 'Weg A – Allgemeine Webrecherche', grund: a.grund });
    }
    if (b.verfuegbar === false) {
      probleme.push({ titel: 'Weg B – Bilstein PartsFinder', grund: b.grund });
    }
    if (!probleme.length) return null;

    const karte = macheKarte(iconWarn(), 'Hinweis zu den Recherchewegen', null, 0.4);
    const body = karte.querySelector('.card-body');

    probleme.forEach((p) => {
      const div = document.createElement('div');
      div.className = 'wege-item';
      div.innerHTML = `
        <span class="wege-titel">${escapeHtml(p.titel)}</span>
        <span>${escapeHtml(wegGrundText(p.grund))}</span>
      `;
      body.appendChild(div);
    });
    return karte;
  }

  function wegGrundText(grund) {
    const key = String(grund || '').trim();
    if (!key) return 'Nicht verfügbar.';
    if (WEG_GRUND_TEXTE[key]) return WEG_GRUND_TEXTE[key];
    return 'Nicht verfügbar (Grund: ' + key + ').';
  }

  function baueSicherheitsHinweis() {
    const div = document.createElement('div');
    div.className = 'sicherheit-hinweis';
    div.innerHTML = `${iconShield()}<span>Keine erfundenen Nummern, keine Passformzusage.</span>`;
    return div;
  }

  function baueResetKarte() {
    const wrap = document.createElement('div');
    wrap.className = 'reset-wrap';
    const button = baueButton('Neues Fahrzeug scannen', 'btn btn-primary btn-large', resetAlles);
    button.insertAdjacentHTML('afterbegin', iconRefresh());
    wrap.appendChild(button);
    return wrap;
  }

  /* ============================================================
     Bausteine / Hilfsfunktionen
     ============================================================ */
  function macheKarte(iconHtml, titel, badgeHtml, delay) {
    const karte = document.createElement('article');
    karte.className = 'result-card';
    if (delay != null) karte.style.animationDelay = delay + 's';
    karte.innerHTML = `
      <div class="card-head">
        ${iconHtml}
        <h2>${titel}</h2>
        ${badgeHtml || ''}
      </div>
      <div class="card-body"></div>
    `;
    return karte;
  }

  function kvZeile(label, wert) {
    return `<div class="row"><span class="label">${escapeHtml(label)}</span><span class="value">${escapeHtml(wert)}</span></div>`;
  }

  function quellenBlock(quellen) {
    return `
      <div>
        <div class="num-label">Quellen</div>
        <div class="quellen-liste">
          ${quellen.map((q) => `<div class="quelle-item">${escapeHtml(q)}</div>`).join('')}
        </div>
      </div>
    `;
  }

  function escapeHtml(str) {
    if (str == null) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /* ============================================================
     Icons
     ============================================================ */
  function iconCar() {
    return `<svg class="icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M5 13l1.5-4.5A2 2 0 018.4 7h7.2a2 2 0 011.9 1.5L19 13M5 13h14M5 13v5a1 1 0 001 1h1a1 1 0 001-1v-1h8v1a1 1 0 001 1h1a1 1 0 001-1v-5" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><circle cx="7.5" cy="15.5" r="1" fill="currentColor"/><circle cx="16.5" cy="15.5" r="1" fill="currentColor"/></svg>`;
  }
  function iconPart() {
    return `<svg class="icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="3" stroke="currentColor" stroke-width="1.6"/><path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`;
  }
  function iconSearch() {
    return `<svg class="icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="11" cy="11" r="7" stroke="currentColor" stroke-width="1.7"/><path d="M20 20l-3.5-3.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>`;
  }
  function iconNumbers() {
    return `<svg class="icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h10" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`;
  }
  function iconBox() {
    return `<svg class="icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M3 8l9-4 9 4v8l-9 4-9-4V8z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M3 8l9 4 9-4M12 12v8" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>`;
  }
  function iconLink() {
    return `<svg class="icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M10 14a4 4 0 005.7 0l2.3-2.3a4 4 0 00-5.7-5.7l-1 1" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><path d="M14 10a4 4 0 00-5.7 0L6 12.3a4 4 0 005.7 5.7l1-1" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`;
  }
  function iconWarn() {
    return `<svg class="icon" viewBox="0 0 24 24" fill="none" aria-hidden="true" style="color:var(--warn);"><path d="M12 3l9 16H3L12 3z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M12 10v5M12 17h.01" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`;
  }
  function iconShield() {
    return `<svg class="icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 3l7 3v6c0 4.2-2.9 7.7-7 9-4.1-1.3-7-4.8-7-9V6l7-3z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M9.5 12l1.8 1.8L15 10" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  }
  function iconRefresh() {
    return `<svg viewBox="0 0 24 24" fill="none" aria-hidden="true" class="icon"><path d="M20 12a8 8 0 10-2.3 5.6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M20 6v5h-5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  }
})();
