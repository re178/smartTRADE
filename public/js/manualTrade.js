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
      const overValid = d < 
