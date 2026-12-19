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

  const HS_KEY = 'minesweeper-highscores-v1';
  const PREF_KEY = 'minesweeper-prefs-v1';
  const MAX_SCORES = 5;
  const LONG_PRESS_MS = 400;
  const LONG_PRESS_MOVE = 12; // px Toleranz für Long-Press

  /* ---------- DOM ---------- */

  const $ = (id) => document.getElementById(id);
  const boardEl = $('board');
  const boardWrap = $('board-wrap');
  const mineCounterEl = $('mine-counter');
  const timerEl = $('timer');
  const faceBtn = $('face-btn');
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

  // Touch-Bedienung
  let longPressTimer = null;
  let longPressFired = false;
  let touchStartX = 0;
  let touchStartY = 0;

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

  function newGame() {
    cfg = DIFFICULTIES[diff];
    started = false;
    over = false;
    won = false;
    flagCount = 0;
    revealedCount = 0;
    explodedIdx = null;
    stopTimer();
    elapsedMs = 0;
    timerEl.textContent = '00:00';
    faceBtn.textContent = '🙂';
    boardWrap.classList.remove('shake');
    buildBoard();
    updateMineCounter();
    applyCellSize();
    renderBest();
  }

  /* ---------- Minen & Flood-Fill ---------- */

  function placeMines(safeIdx) {
    // First-Click-Safety: Klickfeld + Umfeld (3×3) bleiben frei
    const safe = new Set([safeIdx, ...cells[safeIdx].neighbors]);
    const candidates = [];
    for (let i = 0; i < cells.length; i++) {
      if (!safe.has(i)) candidates.push(i);
    }
    // Teilweiser Fisher-Yates-Shuffle
    for (let n = 0; n < cfg.mines; n++) {
      const j = n + Math.floor(Math.random() * (candidates.length - n));
      [candidates[n], candidates[j]] = [candidates[j], candidates[n]];
      cells[candidates[n]].mine = true;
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
    if (cell.flagged || cell.revealed || over) return;

    if (!started) {
      started = true;
      placeMines(i);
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

  function toggleFlag(i) {
    const cell = cells[i];
    if (!cell || cell.revealed || over) return;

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
    if (!cell.revealed || cell.adj === 0 || over) return;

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

  /* ---------- Spielende ---------- */

  function checkWin() {
    if (revealedCount === cells.length - cfg.mines) endGame(true);
  }

  function endGame(didWin) {
    over = true;
    won = didWin;
    if (started) elapsedMs = Date.now() - startTs;
    stopTimer();
    boardEl.classList.add('finished');

    if (didWin) {
      faceBtn.textContent = '😎';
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
      const sec = Math.max(1, Math.round(elapsedMs / 1000));
      setTimeout(() => showWinModal(sec), 650);
    } else {
      faceBtn.textContent = '😵';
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
    startTs = Date.now();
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
    // including Grid-Lücken, damit das Brett auch auf schmalen Screens passt
    const cs = getComputedStyle(boardWrap);
    const pad = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
    const avail = boardWrap.clientWidth - pad;
    const gap = 3; // muss zum gap von .board passen
    const size = Math.max(
      22,
      Math.min(cfg.maxCell, Math.floor((avail - (cfg.cols - 1) * gap) / cfg.cols))
    );
    document.documentElement.style.setProperty('--cell', size + 'px');
  }

  /* ---------- Highscores (localStorage) ---------- */

  function loadScores() {
    try {
      return JSON.parse(localStorage.getItem(HS_KEY)) || {};
    } catch {
      return {};
    }
  }

  function saveScores(data) {
    try {
      localStorage.setItem(HS_KEY, JSON.stringify(data));
    } catch {
      /* Speicher nicht verfügbar – ignorieren */
    }
  }

  function qualifiesForBoard(sec) {
    const list = loadScores()[diff] || [];
    return list.length < MAX_SCORES || sec < list[list.length - 1].time;
  }

  function saveScore(rawName, sec) {
    const name = (rawName || '').trim() || 'Anonym';
    const data = loadScores();
    const list = data[diff] || [];
    list.push({ name, time: sec, date: new Date().toISOString() });
    list.sort((a, b) => a.time - b.time);
    data[diff] = list.slice(0, MAX_SCORES);
    saveScores(data);
    renderBest();
  }

  function clearScores(key) {
    const data = loadScores();
    delete data[key];
    saveScores(data);
  }

  function fmtDate(iso) {
    try {
      return new Date(iso).toLocaleDateString('de-DE');
    } catch {
      return '';
    }
  }

  function renderBest() {
    const list = loadScores()[diff] || [];
    if (!list.length) {
      bestEl.textContent = `Noch keine Bestzeit für „${cfg.label}“`;
      return;
    }
    const best = list[0];
    bestEl.textContent = `Bestzeit (${cfg.label}): ${formatTime(best.time * 1000)} – ${best.name}`;
  }

  function renderScoresModal() {
    const data = loadScores();
    scoreGrid.innerHTML = '';
    const medals = ['🥇', '🥈', '🥉', '4.', '5.'];

    for (const [key, d] of Object.entries(DIFFICULTIES)) {
      const col = document.createElement('div');
      col.className = 'score-col';

      const h = document.createElement('h3');
      h.textContent = `${d.label} (${d.cols}×${d.rows})`;
      col.appendChild(h);

      const list = data[key] || [];
      if (!list.length) {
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
          time.textContent = formatTime(entry.time * 1000);

          const date = document.createElement('span');
          date.className = 'date';
          date.textContent = fmtDate(entry.date);

          li.append(rank, name, time, date);
          ol.appendChild(li);
        });
        col.appendChild(ol);

        const clearBtn = document.createElement('button');
        clearBtn.type = 'button';
        clearBtn.className = 'link-btn';
        clearBtn.textContent = 'Liste leeren';
        clearBtn.addEventListener('click', () => {
          clearScores(key);
          renderScoresModal();
          renderBest();
        });
        col.appendChild(clearBtn);
      }

      scoreGrid.appendChild(col);
    }
  }

  /* ---------- Modals ---------- */

  function openModal(el) {
    el.classList.add('open');
  }

  function closeModal(el) {
    el.classList.remove('open');
  }

  function closeAllModals() {
    closeModal(winModal);
    closeModal(scoresModal);
  }

  function showWinModal(sec) {
    pendingWinSec = sec;
    winTimeEl.textContent = formatTime(sec * 1000);
    const qualifies = qualifiesForBoard(sec);
    winForm.style.display = qualifies ? '' : 'none';
    winNoteEl.textContent = qualifies
      ? `Platz in den Top ${MAX_SCORES}! Trag dich in die Bestenliste ein.`
      : `Nicht in den Top ${MAX_SCORES} – aber eine runde Partie!`;
    winNameInput.value = '';
    openModal(winModal);
    if (qualifies) setTimeout(() => winNameInput.focus(), 260);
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

    // Gesicht = neues Spiel
    faceBtn.addEventListener('click', newGame);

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
      if (e.button === 0) faceBtn.textContent = '😮';
    });

    document.addEventListener('mouseup', () => {
      if (!over) faceBtn.textContent = '🙂';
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
      renderScoresModal();
      openModal(scoresModal);
    });
    $('scores-close').addEventListener('click', () => closeModal(scoresModal));

    // Gewinn-Modal
    $('win-close').addEventListener('click', () => closeModal(winModal));
    winForm.addEventListener('submit', (e) => {
      e.preventDefault();
      if (pendingWinSec == null) return;
      saveScore(winNameInput.value, pendingWinSec);
      pendingWinSec = null;
      closeModal(winModal);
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
    });

    // Fenstergröße → Zellgröße anpassen
    window.addEventListener('resize', applyCellSize);
  }

  /* ---------- Start ---------- */

  function init() {
    const prefs = loadPrefs();
    if (prefs.difficulty && DIFFICULTIES[prefs.difficulty]) {
      diff = prefs.difficulty;
      for (const b of diffButtons) b.classList.toggle('active', b.dataset.diff === diff);
    }
    bindEvents();
    newGame();
  }

  init();

  // Debug-/Test-Hooks (ungefährlich, hilft bei Konsole & Tests)
  window.__minesweeper = {
    get cells() { return cells; },
    get info() {
      return { diff, started, over, won, flagCount, revealedCount, total: cells.length };
    },
  };
})();
