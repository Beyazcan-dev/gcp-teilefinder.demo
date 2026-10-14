(() => {
  const scanBtn = document.getElementById('scanBtn');
  const uploadBtn = document.getElementById('uploadBtn');
  const cameraInput = document.getElementById('cameraInput');
  const fileInput = document.getElementById('fileInput');
  const previewWrap = document.getElementById('previewWrap');
  const previewImg = document.getElementById('previewImg');
  const removeImgBtn = document.getElementById('removeImgBtn');
  const teilewunsch = document.getElementById('teilewunsch');
  const hsnInput = document.getElementById('hsn');
  const tsnInput = document.getElementById('tsn');
  const suchenBtn = document.getElementById('suchenBtn');
  const loadingSection = document.getElementById('loadingSection');
  const loadingText = document.getElementById('loadingText');
  const errorSection = document.getElementById('errorSection');
  const errorText = document.getElementById('errorText');
  const results = document.getElementById('results');

  let currentImage = null; // { data: base64, mime: string }

  scanBtn.addEventListener('click', () => cameraInput.click());
  uploadBtn.addEventListener('click', () => fileInput.click());

  cameraInput.addEventListener('change', (e) => handleFile(e.target.files[0]));
  fileInput.addEventListener('change', (e) => handleFile(e.target.files[0]));

  removeImgBtn.addEventListener('click', () => {
    currentImage = null;
    previewImg.src = '';
    previewWrap.hidden = true;
    cameraInput.value = '';
    fileInput.value = '';
  });

  function handleFile(file) {
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      showError('Bitte wähle eine Bilddatei aus.');
      return;
    }
    const reader = new FileReader();
    reader.onload = (ev) => {
      const dataUrl = ev.target.result;
      const comma = dataUrl.indexOf(',');
      const meta = dataUrl.slice(0, comma);
      const mimeMatch = meta.match(/data:(image\/[a-z+]+);base64/i);
      const mime = mimeMatch ? mimeMatch[1] : 'image/jpeg';
      const base64 = dataUrl.slice(comma + 1);
      currentImage = { data: base64, mime };
      previewImg.src = dataUrl;
      previewWrap.hidden = false;
    };
    reader.onerror = () => showError('Das Bild konnte nicht gelesen werden.');
    reader.readAsDataURL(file);
  }

  suchenBtn.addEventListener('click', () => {
    const wunsch = teilewunsch.value.trim();
    if (!wunsch) {
      showError('Bitte gib zuerst deinen Teilewunsch ein.');
      teilewunsch.focus();
      return;
    }
    suchen(wunsch);
  });

  teilewunsch.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      suchenBtn.click();
    }
  });

  async function suchen(wunsch) {
    results.hidden = true;
    results.innerHTML = '';
    errorSection.hidden = true;
    loadingSection.hidden = false;
    suchenBtn.disabled = true;

    const loadingSteps = [
      'Fahrzeugschein wird analysiert …',
      'Teilewunsch wird übersetzt …',
      'Katalog wird durchsucht …',
    ];
    let step = 0;
    const stepTimer = setInterval(() => {
      step = (step + 1) % loadingSteps.length;
      loadingText.textContent = loadingSteps[step];
    }, 1800);

    try {
      const body = {
        teilewunsch: wunsch,
      };
      if (currentImage) {
        body.image = currentImage.data;
        body.imageMime = currentImage.mime;
      }
      const hsn = hsnInput.value.trim();
      const tsn = tsnInput.value.trim();
      if (hsn) body.hsn = hsn;
      if (tsn) body.tsn = tsn;

      const res = await fetch('/api/suchen', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      const json = await res.json().catch(() => ({}));

      if (!res.ok) {
        throw new Error(json.fehler || 'Die Anfrage ist fehlgeschlagen.');
      }

      renderResults(json);
    } catch (err) {
      showError(err.message || 'Unbekannter Fehler. Bitte versuche es erneut.');
    } finally {
      clearInterval(stepTimer);
      loadingSection.hidden = true;
      suchenBtn.disabled = false;
    }
  }

  function showError(msg) {
    errorText.textContent = msg;
    errorSection.hidden = false;
  }

  /* ===== Rendering ===== */

  const STATUS_LABELS = {
    katalogbestaetigt: 'Katalog bestätigt',
    recherchenkandidat: 'Recherche-Kandidat',
    klaerung_noetig: 'Klärung nötig',
    nicht_gefunden: 'Nicht gefunden',
  };

  function renderResults(d) {
    results.innerHTML = '';
    results.hidden = false;

    const status = d.status || 'klaerung_noetig';
    const statusLabel = STATUS_LABELS[status] || status;

    results.appendChild(buildFahrzeugCard(d));
    results.appendChild(buildTeilCard(d, status, statusLabel));
    results.appendChild(buildNummernCard(d, status, statusLabel));
    if (hasList(d.risiken)) results.appendChild(buildRisikoCard(d));
    results.appendChild(buildSchrittCard(d));
    if (d.kundenantwort) results.appendChild(buildKundenantwortCard(d));

    results.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function buildFahrzeugCard(d) {
    const card = document.createElement('article');
    card.className = 'result-card';
    card.style.animationDelay = '0.05s';

    const fin = d.fin || '';
    const unsicher = d.fin_unsicher !== false && Boolean(fin);

    card.innerHTML = `
      <div class="card-head">
        ${iconCar()}
        <h2>Fahrzeug</h2>
      </div>
      <div class="card-body">
        ${fin ? `
          <div class="fin-box ${unsicher ? '' : 'confirmed'}" data-fin-box>
            <div class="fin-row">
              <div>
                <div class="num-label">FIN / Fahrgestellnummer</div>
                <div class="fin-value">${escapeHtml(fin)}</div>
              </div>
              <button class="confirm-btn ${unsicher ? '' : 'confirmed'}" data-fin-confirm type="button">
                ${unsicher ? 'FIN bestätigen' : '✓ Bestätigt'}
              </button>
            </div>
            <div class="fin-hint">
              ${unsicher
                ? 'Bitte vor der Verwendung mit dem Fahrzeugschein abgleichen.'
                : 'FIN als gültig markiert.'}
            </div>
          </div>
        ` : '<div class="muted">Keine FIN aus dem Fahrzeugschein erkannt.</div>'}
        ${d.hersteller ? kv('Hersteller', d.hersteller) : ''}
        ${rowIf('HSN', d.hsn)}
        ${rowIf('TSN', d.tsn)}
        ${rowIf('Erstzulassung', d.erstzulassung)}
      </div>
    `;

    const confirmBtn = card.querySelector('[data-fin-confirm]');
    const finBox = card.querySelector('[data-fin-box]');
    if (confirmBtn && finBox) {
      confirmBtn.addEventListener('click', () => {
        finBox.classList.add('confirmed');
        confirmBtn.classList.add('confirmed');
        confirmBtn.innerHTML = '✓ Bestätigt';
        finBox.querySelector('.fin-hint').textContent = 'FIN als gültig markiert.';
      });
    }

    return card;
  }

  function buildTeilCard(d, status, statusLabel) {
    const card = document.createElement('article');
    card.className = 'result-card';
    card.style.animationDelay = '0.1s';

    card.innerHTML = `
      <div class="card-head">
        ${iconPart()}
        <h2>Teil</h2>
        <span class="status-badge status-${status}">${statusLabel}</span>
      </div>
      <div class="card-body">
        ${d.teil_vermutung ? `
          <div>
            <div class="num-label">Kunde meint</div>
            <div class="text-block">${escapeHtml(d.teil_vermutung)}</div>
          </div>
        ` : ''}
        ${hasList(d.katalog_suchbegriffe) ? `
          <div>
            <div class="num-label">Katalog-Suchbegriffe</div>
            <div class="chip-list">${d.katalog_suchbegriffe.map(s => `<span class="chip">${escapeHtml(s)}</span>`).join('')}</div>
          </div>
        ` : ''}
        ${hasList(d.fehlende_angabe) ? `
          <div>
            <div class="num-label">Fehlende Angaben</div>
            <ul style="margin:6px 0 0;padding-left:18px;color:var(--text-dim);font-size:0.9rem;">
              ${d.fehlende_angabe.map(s => `<li>${escapeHtml(s)}</li>`).join('')}
            </ul>
          </div>
        ` : ''}
        ${hasList(d.nicht_anklicken) ? `
          <div style="padding:10px 12px;border-radius:10px;background:rgba(248,113,113,0.06);border:1px solid rgba(248,113,113,0.2);">
            <div class="num-label" style="color:var(--danger);">Nicht anklicken</div>
            <ul style="margin:6px 0 0;padding-left:18px;color:var(--text);font-size:0.9rem;">
              ${d.nicht_anklicken.map(s => `<li>${escapeHtml(s)}</li>`).join('')}
            </ul>
          </div>
        ` : ''}
      </div>
    `;
    return card;
  }

  function buildNummernCard(d, status, statusLabel) {
    const card = document.createElement('article');
    card.className = 'result-card';
    card.style.animationDelay = '0.15s';

    const sections = [
      { label: 'OEM aktuell (bestellen)', items: d.oem_aktuell, highlight: true },
      { label: 'OEM alt / NML', items: d.oem_alt },
      { label: 'Austausch', items: d.austausch },
      { label: 'Aftermarket', items: d.aftermarket },
    ];

    const hasAny = sections.some(s => hasList(s.items));

    card.innerHTML = `
      <div class="card-head">
        ${iconNumbers()}
        <h2>Nummern</h2>
        <span class="status-badge status-${status}">${statusLabel}</span>
      </div>
      <div class="card-body">
        ${hasAny ? sections.map(s => numSection(s.label, s.items, s.highlight)).join('') : `
          <div class="num-empty">Keine Nummern gefunden. Bitte die fehlenden Angaben ergänzen.</div>
        `}
        ${status !== 'katalogbestaetigt' ? `
          <p class="muted" style="margin-top:8px;">Hinweis: Nummern ohne Katalogbeleg sind nur Recherche-Kandidaten – vor der Bestellung immer im Katalog prüfen.</p>
        ` : ''}
      </div>
    `;
    return card;
  }

  function buildRisikoCard(d) {
    const card = document.createElement('article');
    card.className = 'result-card';
    card.style.animationDelay = '0.2s';
    card.innerHTML = `
      <div class="card-head">
        ${iconWarn()}
        <h2>Risiken &amp; Hinweise</h2>
      </div>
      <div class="card-body">
        ${d.risiken.map(r => `<div class="risiko-item">${escapeHtml(r)}</div>`).join('')}
      </div>
    `;
    return card;
  }

  function buildSchrittCard(d) {
    const card = document.createElement('article');
    card.className = 'result-card naechster-schritt-card';
    card.style.animationDelay = '0.25s';
    card.innerHTML = `
      <div class="card-head">
        ${iconNext()}
        <h2>Nächster Schritt</h2>
      </div>
      <div class="card-body">
        <div class="text-block">${escapeHtml(d.naechster_schritt || 'Keine Angabe.')}</div>
      </div>
    `;
    return card;
  }

  function buildKundenantwortCard(d) {
    const card = document.createElement('article');
    card.className = 'result-card kundenantwort-card';
    card.style.animationDelay = '0.3s';
    card.innerHTML = `
      <div class="card-head">
        ${iconReply()}
        <h2>Antwort an den Kunden</h2>
      </div>
      <div class="card-body">
        <div class="text-block">${escapeHtml(d.kundenantwort)}</div>
      </div>
    `;
    return card;
  }

  /* ===== Hilfsfunktionen ===== */

  function hasList(v) {
    return Array.isArray(v) && v.some(x => String(x || '').trim().length > 0);
  }

  function numSection(label, items, highlight) {
    if (!hasList(items)) return '';
    return `
      <div class="num-row" ${highlight ? 'style="border-color:rgba(52,211,153,0.3);background:rgba(52,211,153,0.05);"' : ''}>
        <div class="num-label">${label}</div>
        <div class="num-value">${items.map(escapeHtml).join(' · ')}</div>
      </div>
    `;
  }

  function rowIf(label, value) {
    if (!value) return '';
    return kv(label, value);
  }

  function kv(label, value) {
    return `<div class="row"><span class="label">${label}</span><span class="value">${escapeHtml(value)}</span></div>`;
  }

  function escapeHtml(str) {
    if (str == null) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /* ===== Icons ===== */

  function iconCar() {
    return `<svg class="icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M5 13l1.5-4.5A2 2 0 018.4 7h7.2a2 2 0 011.9 1.5L19 13M5 13h14M5 13v5a1 1 0 001 1h1a1 1 0 001-1v-1h8v1a1 1 0 001 1h1a1 1 0 001-1v-5" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><circle cx="7.5" cy="15.5" r="1" fill="currentColor"/><circle cx="16.5" cy="15.5" r="1" fill="currentColor"/></svg>`;
  }
  function iconPart() {
    return `<svg class="icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="3" stroke="currentColor" stroke-width="1.6"/><path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`;
  }
  function iconNumbers() {
    return `<svg class="icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h10" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`;
  }
  function iconWarn() {
    return `<svg class="icon" viewBox="0 0 24 24" fill="none" aria-hidden="true" style="color:var(--warn);"><path d="M12 3l9 16H3L12 3z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M12 10v5M12 17h.01" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`;
  }
  function iconNext() {
    return `<svg class="icon" viewBox="0 0 24 24" fill="none" aria-hidden="true" style="color:var(--info);"><path d="M5 12h14M13 6l6 6-6 6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  }
  function iconReply() {
    return `<svg class="icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M9 17H5a2 2 0 01-2-2V7a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-4l-4 4v-4z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>`;
  }
})();
