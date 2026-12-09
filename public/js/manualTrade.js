// public/js/manualTrade.js
// Manual Over/Under — pick digit → pick side → Execute.
//
// [SYMBOL-ENFORCE] Every trade and every prewarm reads the symbol FRESH
//   from the <select> element at fire time. C.symbol is treated as a
//   mirror, not the source of truth. This guarantees that whatever the
//   user has selected in the dropdown is what the trade is sent with,
//   even if there's a brief moment where C.symbol hasn't caught up.
//   Console logs [manualTrade] FIRE symbol=... so the discrepancy can
//   be confirmed in DevTools at click time.
//
// [PREWARM] Auto-calls /api/bots/manual/prewarm whenever config changes.

'use strict';

(function () {
  const C = {
    symbol: '1HZ100V',
    stake: 1, ticks: 1, tp: 5, sl: 5,
    recoveryEnabled: true, recoveryThreshold: 2,
    recoverySide: 'UNDER', recoveryBarrier: 4, recoveryStake: 4,
  };

  const S = {
    selectedBarrier: 6, selectedSide: 'OVER', view: null,
    lastDigit: null, lastDigitAt: 0, lastArrow: 'flat', tickHistory: [],
    trades: [], sessionPnl: 0, consecutiveLosses: 0, recoveryPending: false,
    stopped: false, stopReason: null, firing: false,
    autoMode: false, cursorPos: -1, autoTimer: null, autoDwellTimer: null,
    lastCursorLeft: null, hasHandler: false,
    availableSymbols: [],
    digitRefs: null,
    cursorPositions: null,
    prewarmTimer: null,
    prewarmInFlight: false,
  };

  const SYMBOLS = [
    '1HZ10V','1HZ25V','1HZ50V','1HZ75V','1HZ100V','1HZ150V','1HZ250V',
    'R_10','R_25','R_50','R_75','R_100',
    'EURUSD','GBPUSD','USDJPY',
  ];
  const TICK_PRESETS = [1, 2, 3, 5, 10];
  const POLL_MS = 800, AUTO_STEP_MS = 180, AUTO_DWELL_MS = 250;
  const TICK_HISTORY_MAX = 20, TRAIL_MAX = 8;
  const PREWARM_DEBOUNCE_MS = 200;

  let pollTimer = null;
  let symbolPollTimer = null;
  function $(id) { return document.getElementById(id); }

  // ──────────────────────────────────────────────────────────
  //  Symbol normalization
  // ──────────────────────────────────────────────────────────
  function normalizeSym(sym) {
    return String(sym || '').replace(/^frx/i, '').replace(/[/\-_]/g, '').toUpperCase();
  }
  function symsMatch(a, b) { return !!a && !!b && normalizeSym(a) === normalizeSym(b); }
  function toDisplaySymbol(rawKey) {
    const norm = normalizeSym(rawKey);
    for (const s of SYMBOLS) if (normalizeSym(s) === norm) return s;
    return rawKey;
  }
  function isInAvailable(sym) { return S.availableSymbols.some(s => symsMatch(s, sym)); }

  // ──────────────────────────────────────────────────────────
  //  [SYMBOL-ENFORCE] Read symbol FRESH from the dropdown.
  //  Dropdown is the SOURCE OF TRUTH. C.symbol mirrors it, but we
  //  never trust C.symbol alone for anything that fires a trade.
  // ──────────────────────────────────────────────────────────
  function getDropdownSymbol() {
    const sel = $('mtSymbol');
    const raw = sel && sel.value ? String(sel.value).trim() : '';
    if (raw) return raw;
    // Dropdown missing — fall back to config (should never happen after mount)
    return C.symbol;
  }

  function syncConfigSymbolFromDropdown() {
    const fresh = getDropdownSymbol();
    if (fresh && fresh !== C.symbol) {
      console.warn('[manualTrade] SYNC: C.symbol', C.symbol, '→ dropdown', fresh);
      C.symbol = fresh;
    }
    return C.symbol;
  }

  // ──────────────────────────────────────────────────────────
  //  [PREWARM] Fire /api/bots/manual/prewarm using dropdown symbol
  // ──────────────────────────────────────────────────────────
  function schedulePrewarm(delay = PREWARM_DEBOUNCE_MS) {
    if (S.prewarmTimer) clearTimeout(S.prewarmTimer);
    S.prewarmTimer = setTimeout(firePrewarm, delay);
  }

  async function firePrewarm() {
    if (S.prewarmInFlight) return;
    if (S.stopped) return;
    if (hasOpenTrade()) return;

    const eff = effectiveConfig();
    if (eff.side === 'OVER' && eff.barrier >= 9) return;
    if (eff.side === 'UNDER' && eff.barrier <= 0) return;
    if (!Number.isFinite(eff.stake) || eff.stake < 0.35) return;

    // [SYMBOL-ENFORCE] Read dropdown fresh — this is what prewarm uses
    const tradeSymbol = getDropdownSymbol();
    if (!tradeSymbol) return;

    S.prewarmInFlight = true;
    try {
      const res = await fetch('/api/bots/manual/prewarm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbol: tradeSymbol,
          side: eff.side,
          barrier: eff.barrier,
          stake: eff.stake,
          ticks: C.ticks,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (data && data.success === false && data.available === false) {
        return;
      }
      console.log('[manualTrade] PREWARM', tradeSymbol, eff.side, eff.barrier, '→', data?.success ? 'cached' : 'failed');
    } catch (_) {
      // Silent — cold path will take over
    } finally {
      S.prewarmInFlight = false;
    }
  }

  // ──────────────────────────────────────────────────────────
  //  Server symbol discovery
  // ──────────────────────────────────────────────────────────
  async function refreshAvailableSymbols() {
    try {
      const res = await fetch('/api/digit');
      if (!res.ok) return;
      const views = await res.json();
      const seen = new Set();
      const list = [];
      for (const k of Object.keys(views || {})) {
        const v = views[k];
        if (!v || !(Number(v.sampleSize) > 0)) continue;
        const disp = toDisplaySymbol(k);
        const norm = normalizeSym(disp);
        if (seen.has(norm)) continue;
        seen.add(norm);
        list.push(disp);
      }
      list.sort();
      S.availableSymbols = list;
      renderSymbolStatus();
    } catch (e) { /* silent */ }
  }

  // ──────────────────────────────────────────────────────────
  //  Digit handler
  // ──────────────────────────────────────────────────────────
  function handleDigitUpdate(data) {
    if (!data || !data.symbol) return;

    if (Number(data.sampleSize) > 0 && !isInAvailable(data.symbol)) {
      const disp = toDisplaySymbol(data.symbol);
      if (!isInAvailable(disp)) {
        S.availableSymbols.push(disp);
        S.availableSymbols.sort();
        renderSymbolStatus();
      }
    }

    if (!symsMatch(data.symbol, C.symbol)) return;

    S.view = data;
    const incomingDigit = Number(data.currentDigit);
    const incomingArrow = data.arrow || 'flat';
    let newTick = false;

    if (Number.isFinite(incomingDigit)) {
      const isNew =
        S.lastDigit === null ||
        incomingDigit !== S.lastDigit ||
        (data.tickAgeMs != null && data.tickAgeMs < 500);

      if (isNew && (Date.now() - S.lastDigitAt) > 200) {
        S.lastDigit = incomingDigit;
        S.lastDigitAt = Date.now();
        S.lastArrow = incomingArrow;
        S.tickHistory.unshift({ digit: incomingDigit, arrow: incomingArrow, at: Date.now() });
        if (S.tickHistory.length > TICK_HISTORY_MAX) S.tickHistory.pop();
        newTick = true;
      }
    }

    if (!$('mtRoot')) return;

    if (S.digitRefs) renderDigitsPatch();
    else renderDigits();

    if (newTick) {
      flashDigit(S.lastDigit);
      moveCursorTo(S.lastDigit);
      renderLastTick();
      renderTickHistory();
    }
  }

  // ──────────────────────────────────────────────────────────
  //  Stats
  // ──────────────────────────────────────────────────────────
  function pctOver(view, b) {
    if (!view || !view.digitFreq || !view.sampleSize || b >= 9) return 0;
    let c = 0; for (let d = b + 1; d <= 9; d++) c += Number(view.digitFreq[d] || 0);
    return (c / view.sampleSize) * 100;
  }
  function pctUnder(view, b) {
    if (!view || !view.digitFreq || !view.sampleSize || b <= 0) return 0;
    let c = 0; for (let d = 0; d < b; d++) c += Number(view.digitFreq[d] || 0);
    return (c / view.sampleSize) * 100;
  }
  function digitPct(view, d) {
    if (!view || !view.digitFreqPct) return 0;
    return Number(view.digitFreqPct[d] || 0);
  }
  function colorPct(p) {
    if (p >= 65) return '#0a7c3f';
    if (p >= 50) return '#15803d';
    if (p >= 35) return '#6b7280';
    return '#b91c1c';
  }
  function arrowGlyph(a) { return a === 'up' ? '↑' : a === 'down' ? '↓' : '·'; }
  function arrowColor(a) { return a === 'up' ? '#10b981' : a === 'down' ? '#ef4444' : '#94a3b8'; }

  function effectiveConfig() {
    if (S.recoveryPending && C.recoveryEnabled) {
      return { side: C.recoverySide, barrier: C.recoveryBarrier, stake: C.recoveryStake, isRecovery: true };
    }
    return { side: S.selectedSide, barrier: S.selectedBarrier, stake: C.stake, isRecovery: false };
  }

  // ──────────────────────────────────────────────────────────
  //  Shell — identical UI
  // ──────────────────────────────────────────────────────────
  function renderShell() {
    const root = $('mtRoot');
    if (!root) return;
    root.innerHTML = `
      <div class="card shadow-sm mb-3">
        <div class="card-body p-3">

          <div class="d-flex justify-content-between align-items-center mb-3 flex-wrap gap-2">
            <h5 class="mb-0"><i class="fas fa-hand-pointer me-1 text-primary"></i>Manual Over / Under</h5>
            <div class="d-flex gap-2 align-items-center">
              <span id="mtLastTickBadge" class="badge bg-light text-dark"
                    style="font-size:0.9rem; padding:6px 12px; border:1px solid #dee2e6;">
                Last: —
              </span>
              <button class="btn btn-sm btn-outline-primary" id="mtAutoBtn">
                <i class="fas fa-magic"></i> Auto: OFF
              </button>
              <button class="btn btn-sm btn-outline-secondary" id="mtResetBtn">
                <i class="fas fa-redo"></i> Reset
              </button>
            </div>
          </div>

          <div id="mtSymbolStatus" class="alert alert-info py-2 small mb-3">
            <i class="fas fa-spinner fa-spin me-1"></i>Checking server…
          </div>

          <div class="row g-2 mb-3 p-2" style="background:#f8f9fa; border-radius:8px;">
            <div class="col-6 col-md-2">
              <label class="form-label small text-muted mb-1">Symbol</label>
              <select class="form-select form-select-sm" id="mtSymbol">
                ${SYMBOLS.map(s => `<option value="${s}" ${s === C.symbol ? 'selected' : ''}>${s}</option>`).join('')}
              </select>
            </div>
            <div class="col-6 col-md-2">
              <label class="form-label small text-muted mb-1">Stake ($)</label>
              <input class="form-control form-control-sm" id="mtStake" type="number" min="0.35" step="0.01" value="${C.stake}">
            </div>
            <div class="col-6 col-md-3">
              <label class="form-label small text-muted mb-1">Ticks</label>
              <div class="btn-group btn-group-sm w-100" id="mtTicksGroup">
                ${TICK_PRESETS.map(t => `
                  <button class="btn ${t === C.ticks ? 'btn-primary' : 'btn-outline-primary'}" data-ticks="${t}">${t}t</button>
                `).join('')}
              </div>
            </div>
            <div class="col-6 col-md-2">
              <label class="form-label small text-muted mb-1">TP ($)</label>
              <input class="form-control form-control-sm" id="mtTp" type="number" min="0" step="0.01" value="${C.tp}">
            </div>
            <div class="col-6 col-md-2">
              <label class="form-label small text-muted mb-1">SL ($)</label>
              <input class="form-control form-control-sm" id="mtSl" type="number" min="0" step="0.01" value="${C.sl}">
            </div>
          </div>

          <div class="border rounded p-2 mb-3" style="background:#fffbea;">
            <div class="row g-2 align-items-center">
              <div class="col-auto">
                <div class="form-check form-switch mb-0">
                  <input class="form-check-input" type="checkbox" id="mtRecEnabled" ${C.recoveryEnabled ? 'checked' : ''}>
                  <label class="form-check-label small fw-bold" for="mtRecEnabled">
                    <i class="fas fa-redo me-1"></i>Recovery
                  </label>
                </div>
              </div>
              <div class="col-6 col-md-2">
                <label class="form-label small text-muted mb-1">After N losses</label>
                <input class="form-control form-control-sm" id="mtRecThreshold" type="number" min="1" max="10" value="${C.recoveryThreshold}">
              </div>
              <div class="col-6 col-md-2">
                <label class="form-label small text-muted mb-1">Side</label>
                <select class="form-select form-select-sm" id="mtRecSide">
                  <option value="OVER"  ${C.recoverySide === 'OVER'  ? 'selected' : ''}>OVER</option>
                  <option value="UNDER" ${C.recoverySide === 'UNDER' ? 'selected' : ''}>UNDER</option>
                </select>
              </div>
              <div class="col-6 col-md-2">
                <label class="form-label small text-muted mb-1">Barrier</label>
                <input class="form-control form-control-sm" id="mtRecBarrier" type="number" min="0" max="9" value="${C.recoveryBarrier}">
              </div>
              <div class="col-6 col-md-2">
                <label class="form-label small text-muted mb-1">Stake ($)</label>
                <input class="form-control form-control-sm" id="mtRecStake" type="number" min="0.35" step="0.01" value="${C.recoveryStake}">
              </div>
            </div>
          </div>

          <div class="d-flex flex-wrap gap-3 align-items-center p-2 mb-3 rounded"
               style="background:#eff6ff; border:1px solid #bfdbfe; font-size:0.85rem;">
            <span id="mtStatusPnl"><strong>PnL:</strong> $0.00</span>
            <span id="mtStatusTrades"><strong>Trades:</strong> 0</span>
            <span id="mtStatusLosses"><strong>Losses:</strong> 0</span>
            <span id="mtStatusRecovery"><strong>Recovery:</strong> armed</span>
            <span id="mtStatusPending" class="text-muted"></span>
            <span id="mtStopReason" class="fw-bold text-danger"></span>
          </div>

          <div class="mb-2">
            <div class="fw-bold small text-uppercase text-muted mb-2" style="letter-spacing:0.05em;">
              <span class="badge bg-primary me-1">1</span>Click a digit to set the barrier
            </div>
            <div style="position:relative;">
              <div id="mtDigitStrip" class="d-flex gap-1 w-100" style="min-height:82px;"></div>
              <div id="mtCursorTrack" style="position:relative; height:34px; margin-top:6px;">
                <div style="position:absolute; top:14px; left:0; right:0; height:3px;
                            background:linear-gradient(90deg,#e2e8f0,#cbd5e1,#e2e8f0); border-radius:2px;"></div>
                <div id="mtCursorTrail"
                     style="position:absolute; top:0; left:0; right:0; height:34px; pointer-events:none;"></div>
                <div id="mtLiveCursor"
                     style="position:absolute; top:1px; left:5%; width:32px; height:32px;
                            background:#10b981; border-radius:50%;
                            box-shadow:0 0 0 3px #fff, 0 0 14px rgba(16,185,129,0.55);
                            display:flex; align-items:center; justify-content:center;
                            color:#fff; font-weight:800; font-size:1rem;
                            transform:translateX(-50%) scale(1);
                            transition:left 0.22s cubic-bezier(0.34,1.56,0.64,1),
                                       transform 0.10s ease-out, opacity 0.3s;
                            opacity:0; z-index:5; pointer-events:none;">
                  <span id="mtLiveCursorDigit">·</span>
                </div>
              </div>
              <div class="text-muted text-center" style="font-size:0.68rem; margin-top:2px;">
                ▲ Cursor lands on each digit as it arrives
              </div>
            </div>
          </div>

          <div class="mb-3 p-2 rounded" style="background:#f1f5f9; border:1px solid #e2e8f0;">
            <div class="small text-muted mb-1" style="font-size:0.7rem; text-transform:uppercase; letter-spacing:0.05em;">
              <i class="fas fa-wave-square me-1"></i>Live tick stream
              <span class="text-muted fw-normal" style="text-transform:none;">(newest ← left)</span>
            </div>
            <div id="mtTickHistory" style="display:flex; gap:4px; flex-wrap:wrap; min-height:32px; align-items:center;">
              <span class="text-muted small">Waiting for ticks…</span>
            </div>
          </div>

          <div class="mb-3">
            <div class="fw-bold small text-uppercase text-muted mb-2" style="letter-spacing:0.05em;">
              <span class="badge bg-primary me-1">2</span>Choose OVER or UNDER
            </div>
            <div id="mtSideRow" class="d-flex gap-2"></div>
          </div>

          <div>
            <div class="fw-bold small text-uppercase text-muted mb-2" style="letter-spacing:0.05em;">
              <span class="badge bg-primary me-1">3</span>Execute
            </div>
            <div id="mtExecuteRow"></div>
          </div>

        </div>
      </div>`;

    wireEvents();
    startPolling();
    buildDigitStrip();
    computeCursorPositions();
    renderSymbolStatus();
    renderSide();
    renderExecute();
    renderStatus();
    renderLastTick();
    renderTickHistory();

    if (S.view) renderDigits();
    setTimeout(computeCursorPositions, 100);
    setTimeout(computeCursorPositions, 500);

    schedulePrewarm(400);
  }

  // ──────────────────────────────────────────────────────────
  //  Digit strip
  // ──────────────────────────────────────────────────────────
  function buildDigitStrip() {
    const el = $('mtDigitStrip');
    if (!el) return;
    el.innerHTML = '';
    S.digitRefs = {};

    for (let d = 0; d <= 9; d++) {
      const card = document.createElement('div');
      card.className = 'mt-digit-card';
      card.dataset.digit = String(d);
      card.style.cssText = 'flex:1; min-width:0; border:1px solid #dee2e6; background:#fff;' +
        'border-radius:8px; padding:8px 4px; cursor:pointer; text-align:center;' +
        'transition:border 0.12s, background 0.12s;';

      const num = document.createElement('div');
      num.style.cssText = 'font-size:1.5rem; font-weight:800; line-height:1; color:#212529;';
      num.textContent = String(d);

      const pctEl = document.createElement('div');
      pctEl.style.cssText = 'font-size:0.62rem; color:#6c757d; margin-top:2px;';
      pctEl.textContent = '—';

      const sidesEl = document.createElement('div');
      sidesEl.style.cssText = 'display:flex; justify-content:space-between; font-size:0.58rem; margin-top:4px; padding:0 2px; gap:2px;';

      const overEl = document.createElement('span');
      overEl.textContent = 'O —';
      overEl.style.color = '#adb5bd';

      const underEl = document.createElement('span');
      underEl.textContent = 'U —';
      underEl.style.color = '#adb5bd';

      sidesEl.appendChild(overEl);
      sidesEl.appendChild(underEl);
      card.appendChild(num);
      card.appendChild(pctEl);
      card.appendChild(sidesEl);

      card.addEventListener('click', () => {
        S.selectedBarrier = d;
        renderDigitsPatch();
        renderSide();
        renderExecute();
        schedulePrewarm();
      });

      el.appendChild(card);
      S.digitRefs[d] = { card, num, pctEl, overEl, underEl };
    }
  }

  function computeCursorPositions() {
    if (!S.digitRefs) return;
    const trackEl = $('mtCursorTrack');
    if (!trackEl) return;
    const tRect = trackEl.getBoundingClientRect();
    if (tRect.width === 0) return;
    const positions = {};
    for (let d = 0; d <= 9; d++) {
      const card = S.digitRefs[d]?.card;
      if (!card) continue;
      const cRect = card.getBoundingClientRect();
      positions[d] = cRect.left + cRect.width / 2 - tRect.left;
    }
    S.cursorPositions = positions;
  }

  function renderDigitsPatch() {
    if (!S.digitRefs) return;
    const view = S.view;

    for (let d = 0; d <= 9; d++) {
      const r = S.digitRefs[d];
      if (!r) continue;

      if (!view) {
        r.pctEl.textContent = '—';
        r.overEl.textContent = 'O —'; r.overEl.style.color = '#adb5bd';
        r.underEl.textContent = 'U —'; r.underEl.style.color = '#adb5bd';
        r.card.style.border = '1px solid #dee2e6';
        r.card.style.background = '#fff';
        r.num.style.color = '#212529';
        continue;
      }

      const dp = digitPct(view, d);
      const op = pctOver(view, d);
      const up = pctUnder(view, d);
      const overValid = d < 9;
      const underValid = d > 0;
      const isSelected = d === S.selectedBarrier;
      const isCursor = S.autoMode && S.cursorPos === d;
      const isTarget = isCursor && isSelected;

      let border, bg;
      if (isTarget)        { border = '3px solid #e17055'; bg = '#fff7ed'; }
      else if (isCursor)   { border = '3px dashed #e17055'; bg = '#fff7ed'; }
      else if (isSelected) { border = '3px solid #1a73e8'; bg = '#e0f2fe'; }
      else                 { border = '1px solid #dee2e6'; bg = '#fff'; }

      r.card.style.border = border;
      r.card.style.background = bg;
      r.num.style.color = isSelected ? '#1a73e8' : '#212529';
      r.pctEl.textContent = dp.toFixed(1) + '%';

      if (overValid) {
        r.overEl.textContent = 'O ' + op.toFixed(0) + '%';
        r.overEl.style.color = colorPct(op);
      } else {
        r.overEl.textContent = 'O —'; r.overEl.style.color = '#adb5bd';
      }
      if (underValid) {
        r.underEl.textContent = 'U ' + up.toFixed(0) + '%';
        r.underEl.style.color = colorPct(up);
      } else {
        r.underEl.textContent = 'U —'; r.underEl.style.color = '#adb5bd';
      }
    }
  }

  function renderDigits() {
    if (!S.digitRefs) { buildDigitStrip(); setTimeout(computeCursorPositions, 20); }
    renderDigitsPatch();
  }

  function moveCursorTo(digit) {
    const cursor = $('mtLiveCursor');
    if (!cursor || !S.cursorPositions) return;
    const center = S.cursorPositions[digit];
    if (center == null) return;

    if (S.lastCursorLeft !== null && Math.abs(S.lastCursorLeft - center) > 6) addTrailDot(S.lastCursorLeft);

    cursor.style.opacity = '1';
    cursor.style.left = center + 'px';
    cursor.style.transform = 'translateX(-50%) scale(1.35)';
    setTimeout(() => { cursor.style.transform = 'translateX(-50%) scale(1)'; }, 110);

    const digitSpan = $('mtLiveCursorDigit');
    if (digitSpan) digitSpan.textContent = String(digit);

    if (digit % 2 === 0) {
      cursor.style.background = '#10b981';
      cursor.style.boxShadow = '0 0 0 3px #fff, 0 0 14px rgba(16,185,129,0.55)';
    } else {
      cursor.style.background = '#3b82f6';
      cursor.style.boxShadow = '0 0 0 3px #fff, 0 0 14px rgba(59,130,246,0.55)';
    }
    S.lastCursorLeft = center;
  }

  function addTrailDot(leftPx) {
    const trail = $('mtCursorTrail');
    if (!trail) return;
    const dot = document.createElement('div');
    dot.style.cssText = `position:absolute; top:18px; left:${leftPx}px;
      width:9px; height:9px; background:#10b981; border-radius:50%;
      transform:translateX(-50%); opacity:0.65;
      transition:opacity 1.2s ease-out; pointer-events:none;`;
    trail.appendChild(dot);
    requestAnimationFrame(() => { dot.style.opacity = '0'; });
    setTimeout(() => dot.remove(), 1300);
    while (trail.children.length > TRAIL_MAX) trail.firstChild.remove();
  }

  function flashDigit(d) {
    const card = S.digitRefs?.[d]?.card;
    if (!card) return;
    card.style.transition = 'none';
    card.style.boxShadow = '0 0 0 4px #10b981, 0 0 18px rgba(16,185,129,0.5)';
    card.style.transform = 'scale(1.06)';
    setTimeout(() => {
      card.style.transition = 'border 0.12s, background 0.12s, box-shadow 0.4s, transform 0.4s';
      card.style.boxShadow = '';
      card.style.transform = 'scale(1)';
    }, 50);
  }

  function renderLastTick() {
    const el = $('mtLastTickBadge');
    if (!el) return;
    if (S.lastDigit === null) { el.innerHTML = 'Last: —'; el.style.background = '#f8f9fa'; return; }
    const glyph = arrowGlyph(S.lastArrow);
    const color = arrowColor(S.lastArrow);
    el.innerHTML = `Last: <strong style="font-size:1.2rem; color:#1a73e8;">${S.lastDigit}</strong>
                    <span style="color:${color}; font-weight:700; font-size:1.1rem;">${glyph}</span>`;
    el.style.background = '#d1fae5'; el.style.borderColor = '#10b981';
    setTimeout(() => { el.style.background = '#f8f9fa'; el.style.borderColor = '#dee2e6'; }, 300);
  }

  function renderTickHistory() {
    const el = $('mtTickHistory');
    if (!el) return;
    if (S.tickHistory.length === 0) {
      el.innerHTML = '<span class="text-muted small">Waiting for ticks…</span>';
      return;
    }
    let html = '';
    for (let i = 0; i < S.tickHistory.length; i++) {
      const t = S.tickHistory[i];
      const isNewest = i === 0;
      html += `<div style="display:inline-flex; align-items:center; gap:3px;
                    background:${isNewest ? '#10b981' : '#fff'};
                    color:${isNewest ? '#fff' : '#212529'};
                    border:${isNewest ? '2px solid #059669' : '1px solid #cbd5e1'};
                    border-radius:6px; padding:${isNewest ? '4px 10px' : '2px 8px'};
                    font-weight:700; font-size:${isNewest ? '1.5rem' : '1.15rem'}; line-height:1;
                    transition:all 0.15s;">
          ${t.digit}
          <span style="font-size:0.7em; color:${isNewest ? '#fff' : arrowColor(t.arrow)};">${arrowGlyph(t.arrow)}</span>
        </div>`;
    }
    el.innerHTML = html;
  }

  function renderSymbolStatus() {
    const el = $('mtSymbolStatus');
    if (!el) return;
    const syms = S.availableSymbols || [];
    const currentHasData = syms.some(s => symsMatch(s, C.symbol));

    if (syms.length === 0) {
      el.className = 'alert alert-info py-2 small mb-3';
      el.innerHTML = `<i class="fas fa-spinner fa-spin me-1"></i>
        Waiting for server to receive its first ticks…
        <button class="btn btn-sm btn-outline-primary ms-2" id="mtRefreshSyms">Check again</button>`;
    } else if (currentHasData) {
      el.className = 'alert alert-success py-2 small mb-3';
      const others = syms.filter(s => !symsMatch(s, C.symbol));
      el.innerHTML = `<i class="fas fa-broadcast-tower me-1"></i>
        <strong>${C.symbol}</strong> is live.
        <span class="text-muted">Other: ${others.join(', ') || '—'}</span>`;
    } else {
      el.className = 'alert alert-warning py-2 small mb-3';
      const chips = syms.map(s => `
        <button class="btn btn-sm btn-warning py-0 px-2 ms-1" style="font-size:0.75rem;"
                data-switch-symbol="${s}">${s}</button>`).join('');
      el.innerHTML = `<i class="fas fa-exclamation-triangle me-1"></i>
        <strong>${C.symbol}</strong> no data yet. Streaming: ${chips}
        <button class="btn btn-sm btn-outline-secondary py-0 px-2 ms-1" id="mtRefreshSyms"
                style="font-size:0.75rem;">↻</button>`;
    }

    $('mtRefreshSyms')?.addEventListener('click', refreshAvailableSymbols);
    el.querySelectorAll('button[data-switch-symbol]').forEach(btn => {
      btn.addEventListener('click', () => {
        const targetSym = btn.dataset.switchSymbol;
        C.symbol = targetSym;
        const sel = $('mtSymbol');
        if (sel) sel.value = targetSym;
        S.view = null; S.lastDigit = null; S.tickHistory = []; S.lastCursorLeft = null;
        renderSymbolStatus(); renderDigits(); renderLastTick(); renderTickHistory();
        renderExecute(); renderStatus();
        schedulePrewarm();
        fetch(`/api/digit/${targetSym}`)
          .then(r => r.ok ? r.json() : null)
          .then(d => { if (d && !d.error && window.onDigitUpdate) window.onDigitUpdate(d); })
          .catch(() => {});
      });
    });
  }

  function renderSide() {
    const el = $('mtSideRow');
    if (!el) return;
    const b = S.selectedBarrier;
    const overValid = b < 9;
    const underValid = b > 0;
    const overCls = S.selectedSide === 'OVER' ? 'btn-success' : 'btn-outline-success';
    const underCls = S.selectedSide === 'UNDER' ? 'btn-danger' : 'btn-outline-danger';
    el.innerHTML = `
      <button class="btn ${overCls} flex-fill" data-side="OVER" ${overValid ? '' : 'disabled'}>
        <i class="fas fa-arrow-up me-1"></i>OVER ${b}
        ${overValid && S.view ? `<span class="ms-2 small">(${pctOver(S.view, b).toFixed(1)}%)</span>` : ''}
      </button>
      <button class="btn ${underCls} flex-fill" data-side="UNDER" ${underValid ? '' : 'disabled'}>
        <i class="fas fa-arrow-down me-1"></i>UNDER ${b}
        ${underValid && S.view ? `<span class="ms-2 small">(${pctUnder(S.view, b).toFixed(1)}%)</span>` : ''}
      </button>`;
    el.querySelectorAll('button[data-side]').forEach(btn => {
      btn.addEventListener('click', () => {
        S.selectedSide = btn.dataset.side;
        el.querySelectorAll('button[data-side]').forEach(b2 => {
          const on = b2.dataset.side === S.selectedSide;
          const isOver = b2.dataset.side === 'OVER';
          b2.classList.toggle(isOver ? 'btn-success' : 'btn-danger', on);
          b2.classList.toggle(isOver ? 'btn-outline-success' : 'btn-outline-danger', !on);
        });
        renderExecute();
        schedulePrewarm();
      });
    });
  }

  function renderExecute() {
    const el = $('mtExecuteRow');
    if (!el) return;
    const eff = effectiveConfig();
    const busy = S.firing || hasOpenTrade();
    const stopped = S.stopped;
    const invalid = (eff.side === 'OVER' && eff.barrier >= 9) || (eff.side === 'UNDER' && eff.barrier <= 0);
    const disabled = busy || stopped || invalid;
    const winPct = eff.side === 'OVER'
      ? (S.view ? pctOver(S.view, eff.barrier) : 0)
      : (S.view ? pctUnder(S.view, eff.barrier) : 0);
    const btnCls = eff.isRecovery ? 'btn-warning' : (eff.side === 'OVER' ? 'btn-success' : 'btn-danger');
    const label = eff.isRecovery
      ? `🔄 EXECUTE RECOVERY · ${eff.side} ${eff.barrier} @ $${eff.stake.toFixed(2)}`
      : `▶ EXECUTE · ${eff.side} ${eff.barrier} @ $${eff.stake.toFixed(2)} · ${C.ticks}t`;
    const winInfo = invalid
      ? '<span class="text-danger fw-bold">⚠ Impossible config</span>'
      : (S.view
          ? `<span style="color:${colorPct(winPct)}; font-weight:700;">${winPct.toFixed(1)}%</span> win chance (historical)`
          : '<span class="text-muted">waiting for digit data…</span>');
    const reason = stopped
      ? `<span class="text-danger fw-bold">⛔ ${S.stopReason}</span>`
      : busy ? '<span class="text-warning">⏳ trade pending…</span>' : '';

    el.innerHTML = `
      <div class="d-flex flex-wrap gap-2 align-items-center">
        <button class="btn ${btnCls} btn-lg px-4" id="mtExecuteBtn" ${disabled ? 'disabled' : ''}>${label}</button>
        <div class="small">${winInfo} ${reason}</div>
      </div>`;
    $('mtExecuteBtn')?.addEventListener('click', executeClick);
  }

  function renderStatus() {
    const pnlEl = $('mtStatusPnl');
    const tradesEl = $('mtStatusTrades');
    const lossesEl = $('mtStatusLosses');
    const recEl = $('mtStatusRecovery');
    const pendingEl = $('mtStatusPending');
    const stopEl = $('mtStopReason');

    if (pnlEl) {
      const cls = S.sessionPnl >= 0 ? 'text-success' : 'text-danger';
      pnlEl.innerHTML = `<strong>PnL:</strong> <span class="${cls}">${S.sessionPnl >= 0 ? '+' : ''}$${S.sessionPnl.toFixed(2)}</span>`;
    }
    if (tradesEl) tradesEl.innerHTML = `<strong>Trades:</strong> ${S.trades.length}`;
    if (lossesEl) lossesEl.innerHTML = `<strong>Losses:</strong> ${S.consecutiveLosses}`;
    if (recEl) {
      if (!C.recoveryEnabled) recEl.innerHTML = '<strong>Recovery:</strong> <span class="text-muted">off</span>';
      else if (S.recoveryPending) recEl.innerHTML = `<strong>Recovery:</strong> <span class="text-warning fw-bold">PENDING → next fires ${C.recoverySide} ${C.recoveryBarrier} @ $${C.recoveryStake}</span>`;
      else recEl.innerHTML = `<strong>Recovery:</strong> armed · ${S.consecutiveLosses}/${C.recoveryThreshold} to switch`;
    }
    const pendingCount = S.trades.filter(t => !t.resolved).length;
    if (pendingEl) pendingEl.innerHTML = pendingCount > 0 ? `<i class="fas fa-spinner fa-spin me-1"></i>${pendingCount} pending…` : '';
    if (stopEl) stopEl.innerHTML = S.stopped ? `⛔ ${S.stopReason} — Reset to trade again` : '';
  }

  // ──────────────────────────────────────────────────────────
  //  [SYMBOL-ENFORCE] Execute — reads dropdown fresh, syncs, logs
  // ──────────────────────────────────────────────────────────
  async function executeClick() {
    if (S.firing) return;
    if (hasOpenTrade()) { window._liveToast?.('Wait for current trade to close', 'warn'); return; }
    if (S.stopped) { window._liveToast?.(`Session stopped: ${S.stopReason}`, 'warn'); return; }

    // [SYMBOL-ENFORCE] Dropdown is source of truth, read fresh NOW
    const tradeSymbol = getDropdownSymbol();
    const configBefore = C.symbol;
    syncConfigSymbolFromDropdown();
    const configAfter = C.symbol;

    const viewSymbol = S.view ? toDisplaySymbol(S.view.symbol) : null;

    // [DEBUG] Log everything before firing
    console.log('[manualTrade] FIRE', {
      dropdown: tradeSymbol,
      configBefore,
      configAfter,
      viewSymbol,
      analysisMatches: viewSymbol ? symsMatch(viewSymbol, tradeSymbol) : false,
    });

    if (!tradeSymbol) {
      window._liveToast?.('No symbol selected', 'warn');
      return;
    }

    const eff = effectiveConfig();
    if (eff.side === 'OVER' && eff.barrier >= 9) { window._liveToast?.('OVER 9 impossible', 'warn'); return; }
    if (eff.side === 'UNDER' && eff.barrier <= 0) { window._liveToast?.('UNDER 0 impossible', 'warn'); return; }
    if (!Number.isFinite(eff.stake) || eff.stake < 0.35) { window._liveToast?.('Stake must be >= $0.35', 'warn'); return; }

    S.firing = true;
    const btn = $('mtExecuteBtn');
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = '<i class="fas fa-bolt fa-beat"></i> SENDING...';
      btn.classList.remove('btn-success', 'btn-danger', 'btn-warning');
      btn.classList.add('btn-secondary');
    }

    try {
      const res = await fetch('/api/bots/manual/trade', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbol: tradeSymbol,     // ← dropdown value, read fresh
          side: eff.side,
          barrier: eff.barrier,
          stake: eff.stake,
          ticks: C.ticks,
        }),
      });
      const data = await res.json().catch(() => ({}));

      if (!data.success) {
        window._liveToast?.(`Fire failed: ${data.error || 'unknown'}`, 'error');
        return;
      }

      // [DEBUG] Log confirmation — verify the response echoes the same symbol
      console.log('[manualTrade] CONFIRMED', {
        requestedSymbol: tradeSymbol,
        responseSymbol: data.symbol,
        contractId: data.contractId,
        fastPath: data.fastPath,
        match: data.symbol ? symsMatch(data.symbol, tradeSymbol) : 'no echo',
      });

      S.trades.push({
        contractId: String(data.contractId),
        symbol: tradeSymbol,   // ← track which symbol this trade was on
        side: eff.side, barrier: eff.barrier, stake: eff.stake,
        isRecovery: eff.isRecovery,
        firedAt: Date.now(), seenOpenAt: null, resolved: false, pnl: null, result: null,
      });

      window._liveToast?.(
        `${eff.isRecovery ? '🔄 RECOVERY · ' : ''}${tradeSymbol} · ${eff.side} ${eff.barrier} @ $${eff.stake.toFixed(2)}`,
        eff.isRecovery ? 'warning' : 'success'
      );
    } catch (err) {
      window._liveToast?.('Fire failed: ' + err.message, 'error');
    } finally {
      S.firing = false;
      renderExecute();
      renderStatus();
    }
  }

  function hasOpenTrade() { return S.trades.some(t => !t.resolved && t.seenOpenAt); }

  function startPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(checkPending, POLL_MS);
  }

  function checkPending() {
    const positions = (window.dashboardState && window.dashboardState.positions) || [];
    const states = (window.dashboardState && window.dashboardState.contractStates) || {};
    const now = Date.now(); let changed = false;

    for (const t of S.trades) {
      if (t.resolved) continue;
      const pos = positions.find(p => String(p.id ?? p.contractId) === t.contractId);
      if (pos) { if (!t.seenOpenAt) { t.seenOpenAt = now; changed = true; } t.lastPnl = Number(pos.unrealizedPL) || 0; continue; }
      if (!t.seenOpenAt) {
        if (now - t.firedAt > 6000) { resolveTrade(t, states[t.contractId]?.currentProfit ?? 0); changed = true; }
        continue;
      }
      const finalPnl = states[t.contractId]?.currentProfit ?? t.lastPnl ?? 0;
      resolveTrade(t, Number(finalPnl) || 0); changed = true;
    }

    if (changed) { renderExecute(); renderStatus(); }
  }

  function resolveTrade(t, pnl) {
    t.resolved = true; t.pnl = pnl;
    t.result = pnl > 0 ? 'WIN' : pnl < 0 ? 'LOSS' : 'BREAKEVEN';
    t.closedAt = Date.now(); S.sessionPnl += pnl;

    if (t.isRecovery) { S.recoveryPending = false; S.consecutiveLosses = 0; }
    else if (t.result === 'WIN') { S.consecutiveLosses = 0; }
    else if (t.result === 'LOSS') {
      S.consecutiveLosses++;
      if (C.recoveryEnabled && S.consecutiveLosses >= C.recoveryThreshold) {
        S.recoveryPending = true; S.consecutiveLosses = 0;
      }
    }

    if (C.tp > 0 && S.sessionPnl >= C.tp) { S.stopped = true; S.stopReason = `TP hit +$${S.sessionPnl.toFixed(2)}`; stopAutoMode(); }
    else if (C.sl > 0 && S.sessionPnl <= -C.sl) { S.stopped = true; S.stopReason = `SL hit $${S.sessionPnl.toFixed(2)}`; stopAutoMode(); }

    window._liveToast?.(
      `${t.symbol || ''} · ${t.result} ${t.side} ${t.barrier} · ${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}`,
      t.result === 'WIN' ? 'success' : 'error'
    );

    schedulePrewarm(50);
  }

  function toggleAutoMode() {
    const btn = $('mtAutoBtn'); if (!btn) return;
    if (S.autoMode) { stopAutoMode(); return; }
    if (!S.view) { window._liveToast?.('No digit data for ' + C.symbol, 'warn'); return; }
    if (hasOpenTrade()) { window._liveToast?.('Wait for current trade to close', 'warn'); return; }
    if (S.stopped) { window._liveToast?.(`Session stopped: ${S.stopReason}`, 'warn'); return; }
    S.autoMode = true; S.cursorPos = 0;
    btn.classList.remove('btn-outline-primary'); btn.classList.add('btn-primary');
    btn.innerHTML = '<i class="fas fa-stop"></i> Auto: ON';
    renderDigitsPatch(); startAutoSweep();
  }

  function startAutoSweep() {
    stopAutoSweepTimers();
    S.autoTimer = setInterval(() => {
      if (!S.autoMode) return;
      if (hasOpenTrade()) return;
      if (S.stopped) { stopAutoMode(); return; }
      S.cursorPos = (S.cursorPos + 1) % 10;
      renderDigitsPatch();
      if (S.cursorPos === S.selectedBarrier) {
        if (S.autoDwellTimer) clearTimeout(S.autoDwellTimer);
        S.autoDwellTimer = setTimeout(() => {
          if (!S.autoMode) return;
          if (hasOpenTrade()) return;
          if (S.stopped) { stopAutoMode(); return; }
          executeClick();
        }, AUTO_DWELL_MS);
      }
    }, AUTO_STEP_MS);
  }

  function stopAutoSweepTimers() {
    if (S.autoTimer) { clearInterval(S.autoTimer); S.autoTimer = null; }
    if (S.autoDwellTimer) { clearTimeout(S.autoDwellTimer); S.autoDwellTimer = null; }
  }

  function stopAutoMode() {
    S.autoMode = false; S.cursorPos = -1;
    stopAutoSweepTimers();
    const btn = $('mtAutoBtn');
    if (btn) {
      btn.classList.remove('btn-primary'); btn.classList.add('btn-outline-primary');
      btn.innerHTML = '<i class="fas fa-magic"></i> Auto: OFF';
    }
    renderDigitsPatch();
  }

  function wireEvents() {
    $('mtSymbol').addEventListener('change', e => {
      C.symbol = e.target.value;
      S.view = null; S.lastDigit = null; S.tickHistory = []; S.lastCursorLeft = null;
      renderSymbolStatus(); renderDigits(); renderLastTick(); renderTickHistory();
      renderExecute(); renderStatus();
      schedulePrewarm();
      fetch(`/api/digit/${C.symbol}`)
        .then(r => r.ok ? r.json() : null)
        .then(d => { if (d && !d.error && window.onDigitUpdate) window.onDigitUpdate(d); })
        .catch(() => {});
    });
    $('mtStake').addEventListener('input', e => {
      C.stake = Number(e.target.value) || 1;
      renderExecute();
      schedulePrewarm();
    });
    $('mtTp').addEventListener('input', e => { C.tp = Number(e.target.value) || 0; });
    $('mtSl').addEventListener('input', e => { C.sl = Number(e.target.value) || 0; });
    $('mtRecEnabled').addEventListener('change', e => { C.recoveryEnabled = e.target.checked; renderStatus(); renderExecute(); });
    $('mtRecThreshold').addEventListener('input', e => { C.recoveryThreshold = Math.max(1, Number(e.target.value) || 2); renderStatus(); });
    $('mtRecSide').addEventListener('change', e => { C.recoverySide = e.target.value; });
    $('mtRecBarrier').addEventListener('input', e => { C.recoveryBarrier = Math.max(0, Math.min(9, Number(e.target.value) || 0)); });
    $('mtRecStake').addEventListener('input', e => { C.recoveryStake = Number(e.target.value) || 4; renderExecute(); });

    $('mtTicksGroup').querySelectorAll('button[data-ticks]').forEach(btn => {
      btn.addEventListener('click', () => {
        C.ticks = Number(btn.dataset.ticks);
        $('mtTicksGroup').querySelectorAll('button').forEach(b => {
          const on = Number(b.dataset.ticks) === C.ticks;
          b.classList.toggle('btn-primary', on);
          b.classList.toggle('btn-outline-primary', !on);
        });
        schedulePrewarm();
      });
    });

    $('mtResetBtn').addEventListener('click', () => {
      if (!confirm('Reset session? PnL, losses, and recovery state will clear.')) return;
      S.trades = []; S.sessionPnl = 0; S.consecutiveLosses = 0;
      S.recoveryPending = false; S.stopped = false; S.stopReason = null; S.firing = false;
      renderStatus(); renderExecute();
      schedulePrewarm();
    });

    $('mtAutoBtn').addEventListener('click', toggleAutoMode);

    window.addEventListener('resize', () => {
      computeCursorPositions();
      if (S.lastDigit != null) moveCursorTo(S.lastDigit);
    });
  }

  function mount() {
    const target = $('manualTradeContainer');
    if (!target) return;
    let root = $('mtRoot');
    if (!root) {
      root = document.createElement('div');
      root.id = 'mtRoot';
      target.innerHTML = '';
      target.appendChild(root);
    }
    renderShell();
    refreshAvailableSymbols();
  }

  document.addEventListener('DOMContentLoaded', () => {
    setTimeout(() => {
      const _prev = window.onDigitUpdate;
      window.onDigitUpdate = function (data) {
        if (typeof _prev === 'function') { try { _prev(data); } catch (e) { console.warn('[manualTrade] prev threw:', e); } }
        try { handleDigitUpdate(data); } catch (e) { console.warn('[manualTrade] own threw:', e); }
      };
      S.hasHandler = true;
      if (S.view && S.lastDigit != null) setTimeout(() => moveCursorTo(S.lastDigit), 100);
    }, 0);

    setTimeout(mount, 200);
    symbolPollTimer = setInterval(() => {
      if ((S.availableSymbols || []).length === 0) refreshAvailableSymbols();
    }, 30000);

    const section = document.getElementById('section-bots');
    if (section && typeof MutationObserver !== 'undefined') {
      const obs = new MutationObserver(() => {
        if (!$('mtRoot')) mount();
        else { computeCursorPositions(); if (S.lastDigit != null) moveCursorTo(S.lastDigit); }
      });
      obs.observe(section, { attributes: true, attributeFilter: ['style', 'class'] });
    }
  });

  window.manualTrade = { mount, state: S, config: C, refreshAvailableSymbols, get hasHandler() { return S.hasHandler; } };
})();
