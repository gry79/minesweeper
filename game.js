/* =========================================================
   Minesweeper – Modern Edition
   Vanilla JS, keine Abhängigkeiten
   ========================================================= */
(() => {
  'use strict';

  /* ---------- Konfiguration ---------- */

  const DIFFICULTIES = {
    beginner:     { label: 'Anfänger',        cols: 9,  rows: 9,  mines: 10, maxCell: 46 },
    intermediate: { label: 'Fortgeschritten', cols: 16, rows: 16, mines: 40, maxCell: 36 },
    expert:       { label: 'Experte',         cols: 30, rows: 16, mines: 99, maxCell: 30 },
  };

  const API_URL = 'api/leaderboard.php'; // relativer Pfad; anpassen falls API woanders liegt
  const PREF_KEY = 'minesweeper-prefs-v1';
  const LONG_PRESS_MS = 400;
  const LONG_PRESS_MOVE = 12; // px Toleranz für Long-Press

  /* ---------- DOM ---------- */

  const $ = (id) => document.getElementById(id);
  const boardEl = $('board');
  const boardWrap = $('board-wrap');
  const mineCounterEl = $('mine-counter');
  const timerEl = $('timer');
  const faceBtn = $('face-btn');
  const pauseBtn = $('pause-btn');
  const bestEl = $('best-time');
  const scoresBtn = $('scores-btn');
  const winModal = $('win-modal');
  const winTimeEl = $('win-time');
  const winNoteEl = $('win-note');
  const winForm = $('win-score-form');
  const winNameInput = $('win-name');
  const scoresModal = $('scores-modal');
  const scoreGrid = $('score-grid');
  const confettiEl = $('confetti');
  const modeRevealBtn = $('mode-reveal');
  const modeFlagBtn = $('mode-flag');
  const diffButtons = Array.from(document.querySelectorAll('.difficulty button'));

  /* ---------- Zustand ---------- */

  let diff = 'beginner';
  let cfg = DIFFICULTIES[diff];
  let cells = [];            // { mine, adj, flagged, revealed, el, neighbors }
  let cellEls = [];
  let started = false;       // erster Klick erfolgt → Minen platziert, Timer läuft
  let over = false;
  let won = false;
  let flagCount = 0;
  let revealedCount = 0;
  let startTs = 0;
  let timerId = null;
  let elapsedMs = 0;
  let explodedIdx = null;
  let pendingWinSec = null;

  // Rangliste / Replay-Verifikation
  let boardReady = false;     // Brett spielbar (Seed geladen oder API offline)
  let currentSeed = null;     // Seed, den der Server für diese Runde vergibt
  let rng = null;             // gesoadetes PRNG für die Minen-Platzierung
  let actions = [];           // aufgezeichnete Zugfolge [idx, art, ms]
  let gameStartTs = 0;        // performance.now() beim Freischalten des Bretts
  let gameSeed = null;        // Snapshot des beim ersten Klick genutzten Seeds
  let finalTimeMs = 0;        // Endzeit bei Sieg (für die Einreichung)
  let paused = false;          // Pause aktiv (Brett blur + Input gesperrt)
  let elapsedBeforePause = 0;  // gespielte ms vor der aktuellen Pause
  let pauseAccumMs = 0;        // kumulierte Pausendauer (für Aktions-Zeitstempel)
  let pauseStartTs = 0;        // performance.now() beim Beginn der aktuellen Pause

  // Touch-Bedienung
  let longPressTimer = null;
  let longPressFired = false;
  let touchStartX = 0;
  let touchStartY = 0;
  let flagMode = false;       // Tipp setzt Flagge statt aufzudecken
  let gameGen = 0;            // verhindert, dass ein veralteter Seed ein neueres Spiel überschreibt

  /* ---------- BrettAufbau ---------- */

  function buildBoard() {
    boardEl.innerHTML = '';
    boardEl.classList.remove('finished');
    boardEl.style.setProperty('--cols', cfg.cols);
    cellEls = [];
    cells = [];

    const frag = document.createDocumentFragment();
    for (let i = 0; i < cfg.rows * cfg.cols; i++) {
      const el = document.createElement('div');
      el.className = 'cell';
      el.dataset.i = String(i);
      frag.appendChild(el);
      cellEls.push(el);
    }
    boardEl.appendChild(frag);

    // Modell + Nachbarschafts-Listen vorberechnen
    for (let r = 0; r < cfg.rows; r++) {
      for (let c = 0; c < cfg.cols; c++) {
        const i = r * cfg.cols + c;
        const neighbors = [];
        for (let dr = -1; dr <= 1; dr++) {
          for (let dc = -1; dc <= 1; dc++) {
            if (dr === 0 && dc === 0) continue;
            const nr = r + dr;
            const nc = c + dc;
            if (nr >= 0 && nr < cfg.rows && nc >= 0 && nc < cfg.cols) {
              neighbors.push(nr * cfg.cols + nc);
            }
          }
        }
        cells.push({
          mine: false,
          adj: 0,
          flagged: false,
          revealed: false,
          el: cellEls[i],
          neighbors,
        });
      }
    }
  }

  async function fetchSeed() {
    try {
      const res = await fetch(`${API_URL}?action=seed&difficulty=${encodeURIComponent(diff)}`, { cache: 'no-store' });
      const data = await res.json();
      if (res.ok && data && Number.isInteger(data.seed)) return data.seed;
    } catch {
      /* API offline – Runde läuft ohne verifizierbaren Seed */
    }
    return null;
  }

  async function newGame() {
    const gen = ++gameGen;
    cfg = DIFFICULTIES[diff];
    started = false;
    over = false;
    won = false;
    flagCount = 0;
    revealedCount = 0;
    explodedIdx = null;
    stopTimer();
    elapsedMs = 0;
    actions = [];
    gameSeed = null;
    currentSeed = null;
    rng = null;
    finalTimeMs = 0;
    paused = false;
    elapsedBeforePause = 0;
    pauseAccumMs = 0;
    pauseStartTs = 0;
    pendingWinSec = null;
    boardReady = false;
    timerEl.textContent = '00:00';
    setFace('🙂');
    pauseBtn.textContent = '⏸';
    pauseBtn.setAttribute('aria-label', 'Pause');
    pauseBtn.disabled = true;
    boardEl.classList.remove('paused');
    boardWrap.classList.remove('paused');
    boardWrap.classList.remove('shake');
    closeAllModals();
    buildBoard();
    updateMineCounter();
    applyCellSize();
    boardEl.classList.add('waiting');

    const seed = await fetchSeed();
    if (gen !== gameGen) return; // inzwischen wurde ein neueres Spiel gestartet
    currentSeed = seed;
    rng = currentSeed != null ? mulberry32(currentSeed) : null;

    boardReady = true;
    boardEl.classList.remove('waiting');
    gameStartTs = performance.now();
    refreshBest();
  }

  /** Gesicht nur setzen, wenn es sich wirklich ändert – sonst bricht iOS den folgenden Click ab. */
  function setFace(emoji) {
    if (faceBtn.textContent !== emoji) faceBtn.textContent = emoji;
  }

  /* ---------- Minen & Flood-Fill ---------- */

  /** mulberry32 – bit-identisch zur PHP-Implementierung in api/sim.php */
  function mulberry32(seed) {
    let a = seed | 0;
    return function () {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /**
   * Minen-Set rein berechnet (ohne DOM, ohne Global-State) –
   * Grundlage für den Cross-Check JS ↔ PHP und die Replay-Verifikation.
   */
  function computeMineSet(seed, firstClick, cols, rows, mines) {
    const total = cols * rows;
    const neighborsOf = (i) => {
      const r = Math.floor(i / cols);
      const c = i % cols;
      const out = [];
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          if (dr === 0 && dc === 0) continue;
          const nr = r + dr;
          const nc = c + dc;
          if (nr >= 0 && nr < rows && nc >= 0 && nc < cols) out.push(nr * cols + nc);
        }
      }
      return out;
    };

    // First-Click-Safety: Klickfeld + Umfeld (3×3) bleiben frei
    const safe = new Set([firstClick, ...neighborsOf(firstClick)]);
    const candidates = [];
    for (let i = 0; i < total; i++) {
      if (!safe.has(i)) candidates.push(i);
    }

    const rand = seed != null ? mulberry32(seed) : Math.random;
    const mineSet = [];
    for (let n = 0; n < mines; n++) {
      const j = n + Math.floor(rand() * (candidates.length - n));
      [candidates[n], candidates[j]] = [candidates[j], candidates[n]];
      mineSet.push(candidates[n]);
    }
    return mineSet;
  }

  function placeMines(safeIdx) {
    const mineSet = new Set(computeMineSet(currentSeed, safeIdx, cfg.cols, cfg.rows, cfg.mines));
    for (let i = 0; i < cells.length; i++) {
      cells[i].mine = mineSet.has(i);
    }
    // Nachbar-Zahlen berechnen
    for (const cell of cells) {
      if (!cell.mine) continue;
      for (const n of cell.neighbors) cells[n].adj++;
    }
  }

  function revealCell(i, dist = 0) {
    const cell = cells[i];
    cell.revealed = true;
    revealedCount++;
    const el = cell.el;
    // Wellige Animationsverzögerung für Flood-Fill
    el.style.setProperty('--d', Math.min(dist, 14) * 22 + 'ms');
    el.classList.add('revealed');
    if (cell.adj > 0) {
      el.textContent = String(cell.adj);
      el.classList.add('n' + cell.adj);
    }
  }

  function floodReveal(startIdx) {
    const queue = [[startIdx, 0]];
    const seen = new Set([startIdx]);
    while (queue.length) {
      const [i, dist] = queue.shift();
      const cell = cells[i];
      if (cell.revealed || cell.flagged) continue;
      revealCell(i, dist);
      if (cell.adj === 0) {
        for (const n of cell.neighbors) {
          if (!seen.has(n)) {
            seen.add(n);
            queue.push([n, dist + 1]);
          }
        }
      }
    }
  }

  function reveal(i) {
    const cell = cells[i];
    if (cell.flagged || cell.revealed || over || !boardReady) return;
    recordAction(i, 'r');
    if (gameSeed == null) gameSeed = currentSeed;

    if (!started) {
      started = true;
      placeMines(i);
      startTs = Date.now();
      pauseBtn.disabled = false;
      startTimer();
    }

    if (cell.mine) {
      explodedIdx = i;
      endGame(false);
      return;
    }

    floodReveal(i);
    checkWin();
  }

  function recordAction(i, kind) {
    // Pausenzeit herausrechnen, damit die Replay-Zeit zum Timer passt
    const t = Math.round(performance.now() - gameStartTs - pauseAccumMs);
    actions.push([i, kind, t]);
  }

  function toggleFlag(i) {
    const cell = cells[i];
    if (!cell || cell.revealed || over || !boardReady) return;
    recordAction(i, 'f');

    cell.flagged = !cell.flagged;
    flagCount += cell.flagged ? 1 : -1;

    const el = cell.el;
    el.classList.remove('flagged');
    if (cell.flagged) {
      void el.offsetWidth; // Animation neu starten
      el.classList.add('flagged');
      el.textContent = '🚩';
    } else {
      el.textContent = '';
    }
    updateMineCounter();
  }

  function chord(i) {
    const cell = cells[i];
    if (!cell.revealed || cell.adj === 0 || over || !boardReady) return;
    recordAction(i, 'c');

    const targets = cell.neighbors.filter((n) => !cells[n].flagged && !cells[n].revealed);
    if (!targets.length) return;

    const flaggedNeighbors = cell.neighbors.filter((n) => cells[n].flagged).length;
    if (flaggedNeighbors !== cell.adj) {
      cell.el.classList.remove('deny');
      void cell.el.offsetWidth;
      cell.el.classList.add('deny');
      return;
    }

    const mineTarget = targets.find((n) => cells[n].mine);
    if (mineTarget != null) {
      explodedIdx = mineTarget;
      for (const n of targets) revealCell(n, 0);
      endGame(false);
      return;
    }

    for (const n of targets) revealCell(n, 0);
    checkWin();
  }

  /* ---------- Pause ---------- */

  function togglePause() {
    if (!started || over || !boardReady) return;
    if (paused) {
      paused = false;
      pauseAccumMs += performance.now() - pauseStartTs;
      startTs = Date.now() - elapsedBeforePause;
      startTimer();
      boardEl.classList.remove('paused');
      boardWrap.classList.remove('paused');
      pauseBtn.textContent = '⏸';
      pauseBtn.setAttribute('aria-label', 'Pause');
    } else {
      paused = true;
      elapsedBeforePause = Date.now() - startTs;
      pauseStartTs = performance.now();
      stopTimer();
      boardEl.classList.add('paused');
      boardWrap.classList.add('paused');
      pauseBtn.textContent = '▶';
      pauseBtn.setAttribute('aria-label', 'Fortsetzen');
    }
  }

  /* ---------- Spielende ---------- */

  function checkWin() {
    if (revealedCount === cells.length - cfg.mines) endGame(true);
  }

  function endGame(didWin) {
    over = true;
    won = didWin;
    if (started) elapsedMs = Date.now() - startTs;
    stopTimer();
    pauseBtn.disabled = true;
    boardEl.classList.add('finished');

    if (didWin) {
      setFace('😎');
      // Restliche Minen automatisch flaggen
      for (const cell of cells) {
        if (cell.mine && !cell.flagged) {
          cell.flagged = true;
          flagCount++;
          cell.el.classList.add('flagged');
          cell.el.textContent = '🚩';
        }
      }
      updateMineCounter();
      confetti();
      finalTimeMs = Math.round(elapsedMs);
      const sec = Math.max(1, Math.round(elapsedMs / 1000));
      setTimeout(() => showWinModal(sec), 650);
    } else {
      setFace('😵');
      boardWrap.classList.add('shake');
      cells.forEach((cell, i) => {
        if (cell.mine && !cell.flagged && i !== explodedIdx) {
          cell.el.classList.add('revealed', 'mine');
          cell.el.textContent = '💣';
        } else if (cell.flagged && !cell.mine) {
          cell.el.classList.add('wrong');
        }
      });
      if (explodedIdx != null) {
        const el = cellEls[explodedIdx];
        el.classList.add('revealed', 'mine', 'exploded');
        el.textContent = '💣';
      }
    }
  }

  /* ---------- Timer & Anzeigen ---------- */

  function startTimer() {
    timerId = setInterval(() => {
      timerEl.textContent = formatTime(Date.now() - startTs);
    }, 250);
  }

  function stopTimer() {
    if (timerId) {
      clearInterval(timerId);
      timerId = null;
    }
  }

  function formatTime(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const m = Math.min(99, Math.floor(total / 60));
    const s = total % 60;
    return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  }

  function formatCounter(v) {
    if (v < 0) {
      return '-' + String(Math.min(99, Math.abs(v))).padStart(2, '0');
    }
    return String(Math.min(999, v)).padStart(3, '0');
  }

  function updateMineCounter() {
    mineCounterEl.textContent = formatCounter(cfg.mines - flagCount);
  }

  function applyCellSize() {
    // Nutzbare Breite = Content-Box des board-wraps (Padding abziehen),
    // inkl. Grid-Lücken, damit das Brett auch auf schmalen Screens passt
    const cs = getComputedStyle(boardWrap);
    const padX = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
    const padY = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
    const gap = 3; // muss zum gap von .board passen
    const availW = Math.max(0, boardWrap.clientWidth - padX);
    const fittedW = Math.floor((availW - (cfg.cols - 1) * gap) / cfg.cols);

    const viewH = window.visualViewport ? window.visualViewport.height : window.innerHeight;
    const availH = Math.max(0, viewH - boardWrap.getBoundingClientRect().top - padY - 16);
    const fittedH = Math.floor((availH - (cfg.rows - 1) * gap) / cfg.rows);

    const coarse = window.matchMedia('(pointer: coarse)').matches;
    const minTap = coarse ? 28 : 22;

    let size;
    if (fittedW >= 22) {
      // Brett passt in die Breite: so groß wie möglich, ohne unnötiges Scrollen
      size = Math.min(cfg.maxCell, fittedW);
      // Nur im Querformat auf dem Handy an die Höhe anpassen – Desktop behält die gewohnte Größe
      if (coarse && viewH <= 500 && fittedH > 0) {
        size = Math.min(size, Math.max(minTap, fittedH));
      }
      size = Math.max(22, size);
    } else {
      // z. B. Experte auf dem Handy: horizontal scrollen, Zellen trotzdem treffsicher
      size = minTap;
    }
    document.documentElement.style.setProperty('--cell', size + 'px');
  }

  /* ---------- Highscores (localStorage) ---------- */

  async function fetchTop(diffKey) {
    try {
      const res = await fetch(`${API_URL}?action=top&difficulty=${encodeURIComponent(diffKey)}`, { cache: 'no-store' });
      const data = await res.json();
      if (res.ok && data && data.boards) return data.boards[diffKey] || [];
    } catch {
      /* API offline */
    }
    return null;
  }

  async function fetchAllTop() {
    try {
      const res = await fetch(`${API_URL}?action=top`, { cache: 'no-store' });
      const data = await res.json();
      if (res.ok && data && data.boards) return data.boards;
    } catch {
      /* API offline */
    }
    return null;
  }

  async function refreshBest() {
    const list = await fetchTop(diff);
    if (list == null) {
      bestEl.textContent = 'Rangliste derzeit nicht erreichbar';
      return;
    }
    if (!list.length) {
      bestEl.textContent = `Noch keine Einträge für „${cfg.label}“`;
      return;
    }
    const best = list[0];
    bestEl.textContent = `Beste Zeit (${cfg.label}): ${formatTime(best.time_ms)} – ${best.name}`;
  }

  async function renderScoresModal() {
    scoreGrid.innerHTML = '<p class="lb-status">Rangliste wird geladen …</p>';
    const boards = await fetchAllTop();
    scoreGrid.innerHTML = '';
    const medals = ['🥇', '🥈', '🥉', '4.', '5.'];

    for (const [key, d] of Object.entries(DIFFICULTIES)) {
      const col = document.createElement('div');
      col.className = 'score-col';

      const h = document.createElement('h3');
      h.textContent = `${d.label} (${d.cols}×${d.rows})`;
      col.appendChild(h);

      const list = boards ? boards[key] || [] : null;
      if (list == null) {
        const p = document.createElement('p');
        p.className = 'empty error';
        p.textContent = 'Rangliste nicht erreichbar';
        col.appendChild(p);
      } else if (!list.length) {
        const p = document.createElement('p');
        p.className = 'empty';
        p.textContent = 'Noch keine Einträge';
        col.appendChild(p);
      } else {
        const ol = document.createElement('ol');
        list.forEach((entry, i) => {
          const li = document.createElement('li');

          const rank = document.createElement('span');
          rank.className = 'rank';
          rank.textContent = medals[i] || String(i + 1);

          const name = document.createElement('span');
          name.className = 'name';
          name.textContent = entry.name;
          name.title = entry.name;

          const time = document.createElement('span');
          time.className = 'time';
          time.textContent = formatTime(entry.time_ms);

          const date = document.createElement('span');
          date.className = 'date';
          date.textContent = entry.date || '';

          li.append(rank, name, time, date);
          ol.appendChild(li);
        });
        col.appendChild(ol);
      }

      scoreGrid.appendChild(col);
    }
  }

  /* ---------- Modals ---------- */

  function syncModalLock() {
    const open = winModal.classList.contains('open') || scoresModal.classList.contains('open');
    document.body.classList.toggle('modal-open', open);
  }

  function openModal(el) {
    el.classList.add('open');
    syncModalLock();
  }

  function closeModal(el) {
    el.classList.remove('open');
    syncModalLock();
  }

  function closeAllModals() {
    closeModal(winModal);
    closeModal(scoresModal);
  }

  function setFlagMode(on) {
    flagMode = !!on;
    modeRevealBtn.classList.toggle('active', !flagMode);
    modeFlagBtn.classList.toggle('active', flagMode);
    modeRevealBtn.setAttribute('aria-pressed', String(!flagMode));
    modeFlagBtn.setAttribute('aria-pressed', String(flagMode));
  }

  function showWinModal(sec) {
    pendingWinSec = sec;
    winTimeEl.textContent = formatTime(sec * 1000);
    const online = gameSeed != null;
    winForm.style.display = online ? '' : 'none';
    winNoteEl.textContent = online
      ? 'Trag dich in die globale Rangliste ein.'
      : 'Rangliste derzeit offline – Einreichung nicht möglich.';
    winNameInput.value = '';
    openModal(winModal);
    if (online) setTimeout(() => winNameInput.focus(), 260);
  }

  /* ---------- Konfetti ---------- */

  function confetti() {
    const colors = ['#22d3ee', '#a78bfa', '#f472b6', '#4ade80', '#fbbf24', '#fb7185'];
    for (let i = 0; i < 90; i++) {
      const s = document.createElement('span');
      s.style.left = Math.random() * 100 + 'vw';
      s.style.background = colors[i % colors.length];
      s.style.animationDuration = 2.5 + Math.random() * 2 + 's';
      s.style.animationDelay = Math.random() * 0.8 + 's';
      s.style.transform = `rotate(${Math.round(Math.random() * 360)}deg)`;
      confettiEl.appendChild(s);
      setTimeout(() => s.remove(), 6000);
    }
  }

  /* ---------- Einstellungen ---------- */

  function loadPrefs() {
    try {
      return JSON.parse(localStorage.getItem(PREF_KEY)) || {};
    } catch {
      return {};
    }
  }

  function savePrefs(prefs) {
    try {
      localStorage.setItem(PREF_KEY, JSON.stringify(prefs));
    } catch {
      /* ignorieren */
    }
  }

  /* ---------- Events ---------- */

  function bindEvents() {
    // Schwierigkeits-Auswahl
    for (const btn of diffButtons) {
      btn.addEventListener('click', () => {
        diff = btn.dataset.diff;
        for (const b of diffButtons) b.classList.toggle('active', b === btn);
        savePrefs({ difficulty: diff });
        newGame();
      });
    }

    // Gesicht = neues Spiel (auch während einer laufenden Partie)
    faceBtn.addEventListener('click', (e) => {
      e.preventDefault();
      newGame();
    });

    // Pause / Fortsetzen
    pauseBtn.addEventListener('click', togglePause);

    // Touch: Aufdecken- vs. Flaggen-Modus
    modeRevealBtn.addEventListener('click', () => setFlagMode(false));
    modeFlagBtn.addEventListener('click', () => setFlagMode(true));

    // Brett: Rechtsklick = Flagge
    boardEl.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (longPressFired) return; // Android: Long-Press wurde schon als Flagge gewertet
      const cellEl = e.target.closest('.cell');
      if (!cellEl || over) return;
      toggleFlag(Number(cellEl.dataset.i));
    });

    // Brett: Maustasten
    boardEl.addEventListener('mousedown', (e) => {
      if (over) return;
      if (e.button === 1) {
        // Mittlere Maustaste = Chording
        e.preventDefault();
        const cellEl = e.target.closest('.cell');
        if (cellEl) chord(Number(cellEl.dataset.i));
        return;
      }
      if (e.button === 0) setFace('😮');
    });

    document.addEventListener('mouseup', () => {
      // Nur zurücksetzen, wenn das Gesicht gerade „erschrocken“ ist.
      // Ein No-Op-Schreiben von textContent würde auf Touch-Geräten den
      // anschließenden Click auf den Smiley verschlucken.
      if (!over && faceBtn.textContent === '😮') setFace('🙂');
    });

    // Brett: Klick (aufdecken oder Chording)
    boardEl.addEventListener('click', (e) => {
      if (over) return;
      if (longPressFired) {
        longPressFired = false;
        return;
      }
      const cellEl = e.target.closest('.cell');
      if (!cellEl) return;
      const i = Number(cellEl.dataset.i);
      if (cells[i].revealed) chord(i);
      else if (flagMode) toggleFlag(i);
      else reveal(i);
    });

    // Brett: Touch (Tap = aufdecken, Gedrückthalten = Flagge)
    boardEl.addEventListener('touchstart', (e) => {
      if (over) return;
      const cellEl = e.target.closest('.cell');
      if (!cellEl) return;
      longPressFired = false;
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
      clearTimeout(longPressTimer);
      longPressTimer = setTimeout(() => {
        longPressFired = true;
        toggleFlag(Number(cellEl.dataset.i));
        if (navigator.vibrate) navigator.vibrate(35);
      }, LONG_PRESS_MS);
    }, { passive: true });

    boardEl.addEventListener('touchmove', (e) => {
      const t = e.touches[0];
      if (
        Math.abs(t.clientX - touchStartX) > LONG_PRESS_MOVE ||
        Math.abs(t.clientY - touchStartY) > LONG_PRESS_MOVE
      ) {
        clearTimeout(longPressTimer);
      }
    }, { passive: true });

    boardEl.addEventListener('touchend', (e) => {
      clearTimeout(longPressTimer);
      if (longPressFired) {
        e.preventDefault(); // Tap nach Long-Press unterdrücken
        longPressFired = false;
      }
    });

    boardEl.addEventListener('touchcancel', () => clearTimeout(longPressTimer), { passive: true });

    // Bestzeiten-Modal
    scoresBtn.addEventListener('click', () => {
      openModal(scoresModal);
      renderScoresModal();
      $('scores-close').focus({ preventScroll: true });
    });
    $('scores-close').addEventListener('click', () => closeModal(scoresModal));
    $('scores-close-x').addEventListener('click', () => closeModal(scoresModal));

    // Gewinn-Modal
    $('win-close').addEventListener('click', () => closeModal(winModal));
    $('win-close-x').addEventListener('click', () => closeModal(winModal));
    winForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (pendingWinSec == null || gameSeed == null) return;
      const btn = winForm.querySelector('button');
      btn.disabled = true;
      winNoteEl.textContent = 'Wird eingetragen …';
      try {
        const res = await fetch(`${API_URL}?action=submit`, {
          method: 'POST',
          cache: 'no-store',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            difficulty: diff,
            seed: gameSeed,
            name: winNameInput.value,
            time_ms: finalTimeMs,
            actions,
          }),
        });
        const data = await res.json();
        winForm.style.display = 'none';
        winNoteEl.textContent = data.ok
          ? `${data.message}${data.rank ? ` (Platz ${data.rank})` : ''}`
          : data.message || 'Einreichung fehlgeschlagen.';
        if (data.ok) refreshBest();
      } catch {
        winNoteEl.textContent = 'Übertragung fehlgeschlagen.';
      } finally {
        btn.disabled = false;
      }
    });

    // Backdrop-Klick schließt Modals
    for (const m of [winModal, scoresModal]) {
      m.addEventListener('click', (e) => {
        if (e.target === m) closeModal(m);
      });
    }

    // Tastatur: R = neues Spiel, Esc schließt
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeAllModals();
      const active = document.activeElement;
      const typing = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA');
      if ((e.key === 'r' || e.key === 'R') && !e.metaKey && !e.ctrlKey && !e.altKey && !typing) {
        newGame();
      }
      if ((e.key === 'p' || e.key === 'P') && !e.metaKey && !e.ctrlKey && !e.altKey && !typing) {
        togglePause();
      }
    });

    // Fenstergröße → Zellgröße anpassen
    window.addEventListener('resize', applyCellSize);
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', applyCellSize);
    }
  }

  /* ---------- Start ---------- */

  function init() {
    const prefs = loadPrefs();
    if (prefs.difficulty && DIFFICULTIES[prefs.difficulty]) {
      diff = prefs.difficulty;
      for (const b of diffButtons) b.classList.toggle('active', b.dataset.diff === diff);
    }
    bindEvents();
    setFlagMode(false);
    newGame();
  }

  init();

  // Debug-/Test-Hooks (ungefährlich, hilft bei Konsole & Tests)
  window.__minesweeper = {
    get cells() { return cells; },
    get info() {
      return { diff, started, over, won, flagCount, revealedCount, total: cells.length, paused };
    },
    get replay() { return { seed: gameSeed, actions }; },
    computeMineSet,
  };
})();
