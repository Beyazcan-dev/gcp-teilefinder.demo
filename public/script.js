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
    aktualisiereKatalogKontext();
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
        aktualisiereKatalogKontext();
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
      aktualisiereKatalogKontext();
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
        aktualisiereKatalogKontext();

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
    aktualisiereKatalogButtons();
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

    katalogReset();
    aktualisiereKatalogKontext();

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
     Katalog-Testmodus (FIN-basierter Teilekatalog)

     Jeder Backend-Aufruf wird ausschließlich durch einen
     ausdrücklichen Klick auf einen beschrifteten Button ausgelöst.
     Upload, OCR-Bestätigung, Seitenladen, Texteingabe und Rendern
     lösen KEINE Katalogabfrage aus.
     ============================================================ */
  const katalogTest = ein('katalogTest');
  const katalogTeilewunschEl = ein('katalogTeilewunsch');
  const katalogPositionEl = ein('katalogPosition');
  const katalogFinEl = ein('katalogFin');
  const katalogHinweis = ein('katalogHinweis');
  const katalogZaehler = ein('katalogZaehler');
  const katalogVehicleBtn = ein('katalogVehicleBtn');
  const katalogAbbrechenBtn = ein('katalogAbbrechenBtn');
  const katalogStatus = ein('katalogStatus');
  const katalogSchrittFahrzeug = ein('katalogSchrittFahrzeug');
  const katalogFahrzeugDaten = ein('katalogFahrzeugDaten');
  const katalogFahrzeugBestaetigenBtn = ein('katalogFahrzeugBestaetigenBtn');
  const katalogSchrittGruppen = ein('katalogSchrittGruppen');
  const katalogGruppenListe = ein('katalogGruppenListe');
  const katalogArtikelBtn = ein('katalogArtikelBtn');
  const katalogSchrittArtikel = ein('katalogSchrittArtikel');
  const katalogArtikelHinweis = ein('katalogArtikelHinweis');
  const katalogArtikelListe = ein('katalogArtikelListe');
  const katalogMehrArtikelBtn = ein('katalogMehrArtikelBtn');
  const katalogSchrittArtikelDetail = ein('katalogSchrittArtikelDetail');
  const katalogArtikelDetail = ein('katalogArtikelDetail');
  const katalogKriterienVehicleBtn = ein('katalogKriterienVehicleBtn');
  const katalogKriterienArtikelBtn = ein('katalogKriterienArtikelBtn');
  const katalogOeBtn = ein('katalogOeBtn');
  const katalogKriterienVehicle = ein('katalogKriterienVehicle');
  const katalogKriterienArtikel = ein('katalogKriterienArtikel');
  const katalogOeRefs = ein('katalogOeRefs');

  const FIN_REGEX = /^[A-HJ-NPR-Z0-9]{17}$/;

  let katalogStatusInfo = null;      // Antwort von /api/katalog/status
  let katalogVerfuegbar = false;     // enabled !== false
  let katalogTestId = '';            // Sitzungs-ID (data.testId)
  let katalogFahrzeug = null;        // bestätigbares Katalogfahrzeug
  let katalogFahrzeugBestaetigt = false;
  let katalogKategorie = null;       // manuell gewählte Blattkategorie
  let katalogSeite = 1;              // aktuelle Artikelseite
  let katalogAktiverArtikel = null;  // manuell gewählter Artikel
  let katalogBusy = false;           // laufende Katalog-Anfrage
  let katalogAborter = null;         // AbortController der Katalog-Anfrage
  let katalogAbgebrochen = false;

  /* ---------- Kontext / Sichtbarkeit / Buttons ---------- */

  function katalogFinGueltig() {
    return FIN_REGEX.test(String(finFinal || '').trim().toUpperCase());
  }

  function katalogZugangOk() {
    return Boolean(katalogStatusInfo && katalogStatusInfo.zugangKonfiguriert === true);
  }

  function aktualisiereKatalogKontext() {
    if (!katalogTest) return;
    const wunsch = (teilewunschAktuell || teilewunsch.value || '').trim();
    const p = freigabeTeilewunsch || {};
    const position =
      (p.position && String(p.position).trim()) ||
      (p.normalized_part && String(p.normalized_part).trim()) ||
      '';
    katalogTeilewunschEl.textContent = wunsch || '–';
    katalogPositionEl.textContent = position || '–';
    katalogFinEl.textContent = finFinal || '–';
    aktualisiereKatalogSichtbarkeit();
    aktualisiereKatalogButtons();
  }

  function aktualisiereKatalogSichtbarkeit() {
    if (!katalogTest) return;
    // Bereich erscheint erst nach bestätigten Fahrzeugdaten.
    if (!katalogVerfuegbar || !fahrzeugdaten) {
      katalogTest.hidden = true;
      return;
    }
    katalogTest.hidden = false;

    const teile = [];
    if (!katalogZugangOk()) {
      teile.push('Katalog-Testzugang ist serverseitig nicht konfiguriert.');
    } else {
      teile.push(
        'Beim ersten Aufruf fragt der Browser nach dem Katalog-Testzugang (HTTP-Basic-Auth). ' +
        'Zugangsdaten werden nicht im Browser gespeichert.'
      );
    }
    if (!katalogFinGueltig()) {
      teile.push(
        'Keine gültige bestätigte FIN (17 Zeichen, A–H/J–N/P/R–Z/0–9). ' +
        'Bitte zuerst die Fahrzeugdaten inklusive FIN bestätigen – dann ist „Fahrzeug im Katalog suchen“ verfügbar.'
      );
    }
    katalogHinweis.textContent = teile.join(' ');
    katalogHinweis.className = 'hinweis-box' + (katalogZugangOk() ? '' : ' hinweis-box--warn');
  }

  function aktualisiereKatalogButtons() {
    if (!katalogTest) return;
    const altLaeuft = !loadingSection.hidden;   // alte Recherche aktiv
    const sperre = katalogBusy || altLaeuft || !katalogZugangOk();

    katalogVehicleBtn.disabled = sperre || !katalogFinGueltig();
    katalogFahrzeugBestaetigenBtn.disabled = sperre;
    katalogArtikelBtn.disabled = sperre || !katalogKategorie;
    katalogMehrArtikelBtn.disabled = sperre;
    katalogKriterienVehicleBtn.disabled = sperre || !katalogAktiverArtikel;
    katalogKriterienArtikelBtn.disabled = sperre || !katalogAktiverArtikel;
    katalogOeBtn.disabled = sperre || !katalogAktiverArtikel;
    katalogAbbrechenBtn.hidden = !katalogBusy;
  }

  /* ---------- Statusanzeige ---------- */

  function versteckeKatalogStatus() {
    katalogStatus.hidden = true;
    katalogStatus.textContent = '';
    katalogStatus.className = 'katalog-status';
  }

  function setzeKatalogLadetext(text) {
    katalogStatus.className = 'katalog-status katalog-status--laden';
    katalogStatus.textContent = text;
    katalogStatus.hidden = false;
  }

  function zeigeKatalogStatus(text, typ) {
    katalogStatus.textContent = text;
    katalogStatus.className = 'katalog-status' + (typ === 'warn' ? ' katalog-status--warn' : typ === 'error' ? ' katalog-status--error' : '');
    katalogStatus.hidden = false;
  }

  function baueWarnBox(warns) {
    const box = document.createElement('div');
    box.className = 'hinweis-box hinweis-box--warn';
    const liste = document.createElement('ul');
    liste.className = 'liste';
    warns.forEach((w) => {
      const li = document.createElement('li');
      li.textContent = String(w == null ? '' : w);
      liste.appendChild(li);
    });
    box.appendChild(liste);
    return box;
  }

  function baueDiagnose(auszug) {
    const wrap = document.createElement('div');
    wrap.className = 'katalog-diagnose';
    const label = document.createElement('div');
    label.className = 'num-label';
    label.textContent = 'Schema-Diagnose (nur Testmodus, Rohantwort als Text)';
    const pre = document.createElement('pre');
    pre.className = 'katalog-diagnose-text';
    pre.textContent = String(auszug);
    wrap.append(label, pre);
    return wrap;
  }

  function zeigeKatalogFehler(json, fallback) {
    katalogStatus.innerHTML = '';
    katalogStatus.className = 'katalog-status katalog-status--error';
    katalogStatus.hidden = false;

    const fehler = (json && json.error) || fallback || 'Der Katalog-Aufruf ist fehlgeschlagen.';
    const text = document.createElement('p');
    text.className = 'katalog-status-text';
    text.textContent = fehler;
    katalogStatus.appendChild(text);

    if (json && json.status) {
      const meta = document.createElement('p');
      meta.className = 'katalog-status-meta';
      meta.textContent = 'Status: ' + String(json.status);
      katalogStatus.appendChild(meta);
    }

    const warns = Array.isArray(json && json.warnings) ? json.warnings.filter(Boolean) : [];
    if (warns.length) katalogStatus.appendChild(baueWarnBox(warns));

    const diagnose = json && json.data && json.data.diagnose;
    if (diagnose && diagnose.auszug) katalogStatus.appendChild(baueDiagnose(diagnose.auszug));
  }

  function zeigeKatalogWarnungen(json) {
    const warns = Array.isArray(json && json.warnings) ? json.warnings.filter(Boolean) : [];
    if (!warns.length) return;
    katalogStatus.innerHTML = '';
    katalogStatus.className = 'katalog-status';
    katalogStatus.hidden = false;
    katalogStatus.appendChild(baueWarnBox(warns));
  }

  function behandleKatalogFehler(res, fallback) {
    const json = res && res.json;
    if (json && json.status && json.status !== 'ok') {
      zeigeKatalogFehler(json, fallback);
      return;
    }
    if (res && res.httpStatus === 401) {
      zeigeKatalogFehler(
        { status: 'unauthorized', error: 'Katalog-Testzugang erforderlich – der Browser fragt nach Benutzername und Passwort. Bitte Zugangsdaten eingeben und den Schritt erneut auslösen.' },
        fallback
      );
      return;
    }
    if (res && res.httpStatus === 503) {
      zeigeKatalogFehler(
        { status: 'not_configured', error: 'Der Katalog-Testmodus ist serverseitig nicht verfügbar.' },
        fallback
      );
      return;
    }
    zeigeKatalogFehler(json, fallback);
  }

  function aktualisiereZaehler(json) {
    if (!json || typeof json.callsUsed !== 'number' || typeof json.callsRemaining !== 'number') return;
    const max = katalogStatusInfo && katalogStatusInfo.maxCallsPerSearch;
    katalogZaehler.textContent =
      'Lokaler Zähler: ' + json.callsUsed + ' Aufrufe verwendet, ' + json.callsRemaining + ' verbleibend' +
      (max != null ? ' (max. ' + max + ' pro Suchvorgang).' : '.') +
      ' Lokaler Zähler für diesen Suchvorgang – NICHT das verbindliche Restkontingent des Anbieterkontos.';
    katalogZaehler.hidden = false;
  }

  /* ---------- Anfrage-Helfer (Klick-ausgelöst) ---------- */

  async function katalogAnfrage(pfad, body) {
    katalogAbgebrochen = false;
    katalogBusy = true;
    katalogAborter = new AbortController();
    suchenBtn.disabled = true;
    aktualisiereKatalogButtons();
    try {
      const antwort = await fetch(pfad, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(body || {}),
        signal: katalogAborter.signal,
      });
      const json = await antwort.json().catch(() => null);
      return { httpOk: antwort.ok, httpStatus: antwort.status, json };
    } finally {
      katalogBusy = false;
      katalogAborter = null;
      suchenBtn.disabled = teilewunsch.disabled;
      aktualisiereKatalogButtons();
    }
  }

  katalogAbbrechenBtn.addEventListener('click', () => {
    katalogAbgebrochen = true;
    if (katalogAborter) katalogAborter.abort();
    zeigeKatalogStatus('Katalog-Anfrage abgebrochen. Es wurden keine Folgeabfragen ausgeführt.', 'warn');
  });

  /* ---------- Schritt A: FIN → Katalogfahrzeug ---------- */

  katalogVehicleBtn.addEventListener('click', katalogStarteFahrzeug);

  async function katalogStarteFahrzeug() {
    if (!katalogFinGueltig()) {
      zeigeKatalogStatus('Keine gültige bestätigte FIN (17 Zeichen). Bitte zuerst die Fahrzeugdaten inklusive FIN bestätigen.', 'warn');
      return;
    }
    const fin = String(finFinal).trim().toUpperCase();

    versteckeKatalogStatus();
    katalogSchrittFahrzeug.hidden = true;
    katalogSchrittGruppen.hidden = true;
    katalogSchrittArtikel.hidden = true;
    katalogSchrittArtikelDetail.hidden = true;
    katalogFahrzeugDaten.innerHTML = '';
    katalogGruppenListe.innerHTML = '';
    katalogArtikelListe.innerHTML = '';
    katalogArtikelDetail.innerHTML = '';
    katalogMehrArtikelBtn.hidden = true;
    katalogArtikelHinweis.hidden = true;
    katalogFahrzeug = null;
    katalogFahrzeugBestaetigt = false;
    katalogKategorie = null;
    katalogAktiverArtikel = null;
    katalogTestId = '';
    katalogSeite = 1;

    setzeKatalogLadetext('Fahrzeug wird im Katalog gesucht …');

    let res;
    try {
      res = await katalogAnfrage('/api/katalog/vehicle', { fin });
    } catch (err) {
      if (katalogAbgebrochen) return;
      zeigeKatalogStatus('Die Katalog-Anfrage ist fehlgeschlagen. Bitte erneut versuchen.', 'error');
      return;
    }
    const json = res.json;
    aktualisiereZaehler(json);

    if (!json || json.status !== 'ok') {
      behandleKatalogFehler(res, 'Das Fahrzeug konnte nicht im Katalog gefunden werden.');
      return;
    }

    katalogTestId = (json.data && json.data.testId) || '';
    katalogFahrzeug = (json.data && json.data.fahrzeug) || null;
    zeigeKatalogFahrzeug(katalogFahrzeug);
    versteckeKatalogStatus();
    zeigeKatalogWarnungen(json);
    katalogSchrittFahrzeug.hidden = false;
    katalogSchrittFahrzeug.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function zeigeKatalogFahrzeug(fz) {
    katalogFahrzeugDaten.innerHTML = '';
    if (!fz) {
      katalogFahrzeugDaten.innerHTML = '<div class="muted">Keine Fahrzeugdaten erhalten.</div>';
      return;
    }
    const motor = fz.motor || {};
    const zeilen = [
      ['Hersteller', fz.hersteller],
      ['Modell', fz.modell],
      ['Motorcode', motor.motorcode],
      ['Leistung', motor.leistung],
      ['Hubraum', motor.hubraum],
      ['Kraftstoff', motor.kraftstoff],
      ['Bauzeit', motor.bauzeit],
      ['Katalog-Fahrzeug-ID', fz.vehicleId],
    ];
    zeilen.forEach(([label, wert]) => {
      const roh = wert == null ? '' : String(wert).trim();
      if (!roh) return;
      katalogFahrzeugDaten.insertAdjacentHTML('beforeend', kvZeile(label, roh));
    });
    if (!katalogFahrzeugDaten.children.length) {
      katalogFahrzeugDaten.innerHTML = '<div class="muted">Keine Fahrzeugdaten erhalten.</div>';
    }
  }

  /* ---------- Schritt B: Katalogfahrzeug bestätigen → Teilegruppen ---------- */

  katalogFahrzeugBestaetigenBtn.addEventListener('click', () => {
    if (!katalogTestId) {
      zeigeKatalogStatus('Keine gültige Katalogsitzung. Bitte „Fahrzeug im Katalog suchen“ erneut ausführen.', 'warn');
      return;
    }
    katalogFahrzeugBestaetigt = true;
    katalogLadeGruppen();
  });

  async function katalogLadeGruppen() {
    if (!katalogTestId) return;
    versteckeKatalogStatus();
    katalogSchrittGruppen.hidden = true;
    katalogSchrittArtikel.hidden = true;
    katalogSchrittArtikelDetail.hidden = true;
    katalogGruppenListe.innerHTML = '';
    katalogArtikelListe.innerHTML = '';
    katalogMehrArtikelBtn.hidden = true;
    katalogKategorie = null;
    katalogAktiverArtikel = null;
    katalogSeite = 1;

    setzeKatalogLadetext('Teilegruppen werden geladen …');

    let res;
    try {
      res = await katalogAnfrage('/api/katalog/groups', { testId: katalogTestId });
    } catch (err) {
      if (katalogAbgebrochen) return;
      zeigeKatalogStatus('Die Katalog-Anfrage ist fehlgeschlagen. Bitte erneut versuchen.', 'error');
      return;
    }
    const json = res.json;
    aktualisiereZaehler(json);

    if (!json || json.status !== 'ok') {
      behandleKatalogFehler(res, 'Die Teilegruppen konnten nicht geladen werden.');
      return;
    }
    const gruppen = (json.data && json.data.gruppen) || [];
    if (!Array.isArray(gruppen) || !gruppen.length) {
      zeigeKatalogFehler({ status: 'no_results', error: 'Es wurden keine Teilegruppen geliefert.', warnings: json.warnings }, null);
      return;
    }
    gruppen.forEach((g) => katalogGruppenListe.appendChild(baueGruppeKnoten(g)));
    versteckeKatalogStatus();
    zeigeKatalogWarnungen(json);
    katalogSchrittGruppen.hidden = false;
    katalogSchrittGruppen.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function baueGruppeKnoten(node) {
    const n = node || {};
    const kinder = Array.isArray(n.children) ? n.children.filter(Boolean) : [];
    const name = n.name ? String(n.name) : 'Ohne Bezeichnung';
    const categoryId = n.categoryId ? String(n.categoryId) : '';

    if (kinder.length) {
      const details = document.createElement('details');
      details.className = 'katalog-gruppe';
      const summary = document.createElement('summary');
      summary.className = 'katalog-gruppe-name';
      summary.textContent = name;
      details.appendChild(summary);
      const ul = document.createElement('ul');
      ul.className = 'katalog-gruppe-kinder';
      kinder.forEach((k) => ul.appendChild(baueGruppeKnoten(k)));
      details.appendChild(ul);
      return details;
    }

    const blatt = document.createElement('div');
    blatt.className = 'katalog-gruppe-blatt';
    if (!categoryId) {
      const span = document.createElement('span');
      span.className = 'katalog-gruppe-name';
      span.textContent = name + ' (ohne Kategorie-ID)';
      blatt.appendChild(span);
      return blatt;
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'katalog-gruppe-btn';
    btn.textContent = name;
    btn.addEventListener('click', () => {
      katalogKategorie = { categoryId, name };
      katalogGruppenListe
        .querySelectorAll('.katalog-gruppe-btn--aktiv')
        .forEach((b) => b.classList.remove('katalog-gruppe-btn--aktiv'));
      btn.classList.add('katalog-gruppe-btn--aktiv');
      aktualisiereKatalogButtons();
    });
    blatt.appendChild(btn);
    return blatt;
  }

  /* ---------- Schritt C: Artikel der gewählten Kategorie ---------- */

  katalogArtikelBtn.addEventListener('click', () => {
    if (!katalogTestId || !katalogKategorie) {
      zeigeKatalogStatus('Bitte zuerst eine Blattkategorie auswählen.', 'warn');
      return;
    }
    katalogSeite = 1;
    katalogLadeArtikel(true);
  });

  katalogMehrArtikelBtn.addEventListener('click', () => {
    if (!katalogTestId || !katalogKategorie) return;
    katalogSeite += 1;
    katalogLadeArtikel(false);
  });

  async function katalogLadeArtikel(ersetzen) {
    if (!katalogTestId || !katalogKategorie) return;
    versteckeKatalogStatus();
    if (ersetzen) {
      katalogArtikelListe.innerHTML = '';
      katalogAktiverArtikel = null;
      katalogSchrittArtikelDetail.hidden = true;
      katalogArtikelDetail.innerHTML = '';
      katalogMehrArtikelBtn.hidden = true;
      katalogArtikelHinweis.hidden = true;
    }

    setzeKatalogLadetext('Artikel werden geladen …');

    let res;
    try {
      res = await katalogAnfrage('/api/katalog/articles', {
        testId: katalogTestId,
        categoryId: katalogKategorie.categoryId,
        page: katalogSeite,
      });
    } catch (err) {
      if (katalogAbgebrochen) return;
      zeigeKatalogStatus('Die Katalog-Anfrage ist fehlgeschlagen. Bitte erneut versuchen.', 'error');
      return;
    }
    const json = res.json;
    aktualisiereZaehler(json);

    if (!json || json.status !== 'ok') {
      if (!ersetzen) katalogSeite -= 1;
      behandleKatalogFehler(res, 'Die Artikel konnten nicht geladen werden.');
      return;
    }

    const artikel = (json.data && json.data.artikel) || [];
    if (!Array.isArray(artikel)) {
      if (!ersetzen) katalogSeite -= 1;
      behandleKatalogFehler(res, 'Die Artikel konnten nicht geladen werden.');
      return;
    }
    artikel.forEach((a) => katalogArtikelListe.appendChild(baueArtikelKarte(a)));

    const seite = (json.data && json.data.seite) || {};
    const unvollstaendig = seite.unvollstaendig === true;
    katalogMehrArtikelBtn.hidden = !unvollstaendig;
    if (unvollstaendig) {
      katalogArtikelHinweis.textContent =
        'Diese Seite ist möglicherweise unvollständig (Seite ' + (seite.page || katalogSeite) + ', ' +
        (seite.anzahl != null ? seite.anzahl : artikel.length) + ' Einträge). Kein vollständiger Katalog-Abzug.';
      katalogArtikelHinweis.hidden = false;
    } else {
      katalogArtikelHinweis.hidden = true;
    }

    versteckeKatalogStatus();
    zeigeKatalogWarnungen(json);
    katalogSchrittArtikel.hidden = false;
    if (ersetzen) katalogSchrittArtikel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function baueArtikelKarte(a) {
    const art = a || {};
    const karte = document.createElement('div');
    karte.className = 'katalog-artikel-karte';

    const kopf = document.createElement('div');
    kopf.className = 'item-kopf';
    const titel = document.createElement('span');
    titel.className = 'item-titel mono';
    titel.textContent = String(art.articleNumber || art.productName || 'Artikel');
    kopf.appendChild(titel);
    karte.appendChild(kopf);

    const zeilen = [
      ['Bezeichnung', art.productName],
      ['Lieferant/Marke', art.supplierName],
      ['articleId', art.articleId],
      ['productId', art.productId],
    ];
    zeilen.forEach(([label, wert]) => {
      const roh = wert == null ? '' : String(wert).trim();
      if (!roh) return;
      karte.insertAdjacentHTML('beforeend', kvZeile(label, roh));
    });

    const waehlen = document.createElement('button');
    waehlen.type = 'button';
    waehlen.className = 'btn btn-ghost katalog-artikel-waehlen';
    waehlen.textContent = 'Diesen Artikel wählen';
    if (!art.articleId) {
      waehlen.disabled = true;
    } else {
      waehlen.addEventListener('click', () => {
        katalogAktiverArtikel = {
          articleId: String(art.articleId),
          articleNumber: art.articleNumber,
          productName: art.productName,
          supplierName: art.supplierName,
          productId: art.productId,
        };
        katalogArtikelListe
          .querySelectorAll('.katalog-artikel-karte--aktiv')
          .forEach((k) => k.classList.remove('katalog-artikel-karte--aktiv'));
        karte.classList.add('katalog-artikel-karte--aktiv');
        zeigeArtikelDetail();
      });
    }
    karte.appendChild(waehlen);
    return karte;
  }

  /* ---------- Schritt D: Artikeldetail ---------- */

  function zeigeArtikelDetail() {
    const a = katalogAktiverArtikel || {};
    katalogArtikelDetail.innerHTML = '';
    const zeilen = [
      ['Artikelnummer', a.articleNumber],
      ['Bezeichnung', a.productName],
      ['Lieferant/Marke', a.supplierName],
      ['articleId', a.articleId],
      ['productId', a.productId],
    ];
    zeilen.forEach(([label, wert]) => {
      const roh = wert == null ? '' : String(wert).trim();
      if (!roh) return;
      katalogArtikelDetail.insertAdjacentHTML('beforeend', kvZeile(label, roh));
    });
    if (!katalogArtikelDetail.children.length) {
      katalogArtikelDetail.innerHTML = '<div class="muted">Keine Artikeldaten vorhanden.</div>';
    }

    // Ergebnisse der Detailabfragen zurücksetzen – keine automatischen Folgeschritte.
    katalogKriterienVehicle.hidden = true;
    katalogKriterienVehicle.innerHTML = '';
    katalogKriterienArtikel.hidden = true;
    katalogKriterienArtikel.innerHTML = '';
    katalogOeRefs.hidden = true;
    katalogOeRefs.innerHTML = '';

    katalogSchrittArtikelDetail.hidden = false;
    katalogSchrittArtikelDetail.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    aktualisiereKatalogButtons();
  }

  katalogKriterienVehicleBtn.addEventListener('click', () => katalogLadeKriterien('vehicle'));
  katalogKriterienArtikelBtn.addEventListener('click', () => katalogLadeKriterien('article'));
  katalogOeBtn.addEventListener('click', katalogLadeOeReferenzen);

  async function katalogLadeKriterien(art) {
    if (!katalogTestId || !katalogAktiverArtikel) {
      zeigeKatalogStatus('Bitte zuerst einen Artikel wählen.', 'warn');
      return;
    }
    const istVehicle = art === 'vehicle';
    const ziel = istVehicle ? katalogKriterienVehicle : katalogKriterienArtikel;
    const pfad = istVehicle ? '/api/katalog/criteria/vehicle' : '/api/katalog/criteria/article';
    versteckeKatalogStatus();
    ziel.hidden = true;
    ziel.innerHTML = '';
    setzeKatalogLadetext('Kriterien werden geladen …');

    let res;
    try {
      res = await katalogAnfrage(pfad, { testId: katalogTestId, articleId: katalogAktiverArtikel.articleId });
    } catch (err) {
      if (katalogAbgebrochen) return;
      zeigeKatalogStatus('Die Katalog-Anfrage ist fehlgeschlagen. Bitte erneut versuchen.', 'error');
      return;
    }
    const json = res.json;
    aktualisiereZaehler(json);

    if (!json || json.status !== 'ok') {
      behandleKatalogFehler(res, 'Die Kriterien konnten nicht geladen werden.');
      return;
    }

    const kriterien = (json.data && json.data.kriterien) || [];
    const keinPass = json.data && json.data.kein_passformnachweis === true;
    if (keinPass || !Array.isArray(kriterien) || !kriterien.length) {
      const p = document.createElement('p');
      p.className = 'hinweis-box hinweis-box--warn';
      p.textContent = 'Leere Antwort – KEIN Passformnachweis. Eine leere Kriterienliste belegt keine Passgenauigkeit.';
      ziel.appendChild(p);
    } else {
      kriterien.forEach((kr) => ziel.appendChild(baueKriteriumKarte(kr)));
    }
    ziel.hidden = false;
    versteckeKatalogStatus();
    zeigeKatalogWarnungen(json);
  }

  function baueKriteriumKarte(kr) {
    const k = kr || {};
    const div = document.createElement('div');
    div.className = 'katalog-kriterium';

    const name = document.createElement('span');
    name.className = 'katalog-kriterium-name';
    name.textContent = String(k.name == null ? '' : k.name) || 'Kriterium';
    const value = document.createElement('span');
    value.className = 'katalog-kriterium-wert';
    value.textContent = String(k.value == null ? '' : k.value);
    div.append(name, value);

    const wf = k.weitere_felder && typeof k.weitere_felder === 'object' ? k.weitere_felder : null;
    if (wf) {
      Object.keys(wf).forEach((key) => {
        const v = wf[key];
        if (v == null || typeof v === 'object') return;
        div.insertAdjacentHTML('beforeend', kvZeile(key, v));
      });
    }
    return div;
  }

  async function katalogLadeOeReferenzen() {
    if (!katalogTestId || !katalogAktiverArtikel) {
      zeigeKatalogStatus('Bitte zuerst einen Artikel wählen.', 'warn');
      return;
    }
    versteckeKatalogStatus();
    katalogOeRefs.hidden = true;
    katalogOeRefs.innerHTML = '';
    setzeKatalogLadetext('OE-Querverweise werden geladen …');

    let res;
    try {
      res = await katalogAnfrage('/api/katalog/oe-references', {
        testId: katalogTestId,
        articleId: katalogAktiverArtikel.articleId,
      });
    } catch (err) {
      if (katalogAbgebrochen) return;
      zeigeKatalogStatus('Die Katalog-Anfrage ist fehlgeschlagen. Bitte erneut versuchen.', 'error');
      return;
    }
    const json = res.json;
    aktualisiereZaehler(json);

    if (!json || json.status !== 'ok') {
      behandleKatalogFehler(res, 'Die OE-Querverweise konnten nicht geladen werden.');
      return;
    }

    const d = json.data || {};
    katalogOeRefs.appendChild(baueRefGruppe('OEM/OES-Kandidaten', d.oem_oes));
    katalogOeRefs.appendChild(baueRefGruppe('IAM-Alternativen', d.iam_alternativen));
    katalogOeRefs.appendChild(baueRefGruppe('Unklassifiziert', d.unklassifiziert));
    katalogOeRefs.hidden = false;
    versteckeKatalogStatus();
    zeigeKatalogWarnungen(json);
  }

  function baueRefGruppe(titel, liste) {
    const wrap = document.createElement('div');
    wrap.className = 'katalog-ref-gruppe';
    const h = document.createElement('div');
    h.className = 'num-label';
    h.textContent = titel;
    wrap.appendChild(h);

    const arr = Array.isArray(liste) ? liste.filter(Boolean) : [];
    if (!arr.length) {
      const empty = document.createElement('div');
      empty.className = 'num-empty';
      empty.textContent = 'Keine Einträge.';
      wrap.appendChild(empty);
      return wrap;
    }
    arr.forEach((r) => {
      const item = document.createElement('div');
      item.className = 'katalog-ref-item';
      const zeilen = [['Nummer', r && r.nummer], ['Marke', r && r.marke], ['Typ (roh)', r && r.typRoh]];
      zeilen.forEach(([label, wert]) => {
        const roh = wert == null ? '' : String(wert).trim();
        if (roh) item.insertAdjacentHTML('beforeend', kvZeile(label, roh));
      });
      if (!item.children.length) item.innerHTML = '<div class="muted">Keine Angaben.</div>';
      wrap.appendChild(item);
    });
    return wrap;
  }

  /* ---------- Reset / Init ---------- */

  function katalogReset() {
    if (katalogAborter) {
      try { katalogAborter.abort(); } catch (e) { /* bewusst ignoriert */ }
      katalogAborter = null;
    }
    katalogBusy = false;
    katalogAbgebrochen = false;
    katalogTestId = '';
    katalogFahrzeug = null;
    katalogFahrzeugBestaetigt = false;
    katalogKategorie = null;
    katalogAktiverArtikel = null;
    katalogSeite = 1;

    if (!katalogTest) return;

    katalogFahrzeugDaten.innerHTML = '';
    katalogGruppenListe.innerHTML = '';
    katalogArtikelListe.innerHTML = '';
    katalogArtikelDetail.innerHTML = '';
    katalogKriterienVehicle.innerHTML = '';
    katalogKriterienVehicle.hidden = true;
    katalogKriterienArtikel.innerHTML = '';
    katalogKriterienArtikel.hidden = true;
    katalogOeRefs.innerHTML = '';
    katalogOeRefs.hidden = true;
    katalogSchrittFahrzeug.hidden = true;
    katalogSchrittGruppen.hidden = true;
    katalogSchrittArtikel.hidden = true;
    katalogSchrittArtikelDetail.hidden = true;
    katalogMehrArtikelBtn.hidden = true;
    katalogArtikelHinweis.hidden = true;
    katalogZaehler.hidden = true;
    katalogZaehler.textContent = '';
    versteckeKatalogStatus();
  }

  async function katalogInit() {
    try {
      const antwort = await fetch('/api/katalog/status', { credentials: 'same-origin' });
      const json = await antwort.json().catch(() => null);
      if (!antwort.ok || !json) {
        katalogVerfuegbar = false;
        if (katalogTest) katalogTest.hidden = true;
        return;
      }
      katalogStatusInfo = json;
      if (json.enabled === false) {
        katalogVerfuegbar = false;
        if (katalogTest) katalogTest.hidden = true;
        return;
      }
      katalogVerfuegbar = true;
    } catch (e) {
      katalogVerfuegbar = false;
      if (katalogTest) katalogTest.hidden = true;
      return;
    }
    aktualisiereKatalogKontext();
  }

  teilewunsch.addEventListener('input', aktualisiereKatalogKontext);

  katalogInit();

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
