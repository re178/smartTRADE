// public/js/manualTrade.js
// Manual Over/Under with Rule Set 1 auto mode.
//
// [RULE-SET-1] Fires when:
//   Trigger A — extreme-loss digit appears:
//     OVER 0/1 → digit ∈ {0,1}     UNDER 8/9 → digit ∈ {8,9}
//   Trigger B — far concentration (≥4 consecutive ticks in far region):
//     OVER 0  → 4 ticks in {4,5,6,7,8,9}
//     OVER 1  → 4 ticks in {5,6,7,8,9}
//     UNDER 8 → 4 ticks in {0,1,2,3,4}
//     UNDER 9 → 4 ticks in {0,1,2,3,4,5}
//   Recovery is exempt from rule sets — pending recovery auto-fires on next tick.
//
// [PREWARM-KEEPALIVE] During auto mode, prewarm refreshes every 2s so every
//   fire hits the broker fast path. On recovery trigger, immediate prewarm
//   for the recovery config so recovery is also fast.
//
// [SYMBOL-ENFORCE] Reads symbol fresh from dropdown, hard-rejects on mismatch.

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
    autoMode: false, autoFireCount: 0, lastAutoFire: null,
    // far concentration streak
    farStreakCount: 0,
    farStreakSide: null,
    farStreakBarrier: null,
    // ui/misc
    lastCursorLeft: null, hasHandler: false,
    availableSymbols: [], digitRefs: null, cursorPositions: null,
    prewarmTimer: null, prewarmInFlight: false, prewarmKeepalive: null,
  };

  const SYMBOLS = [
    '1HZ10V','1HZ25V','1HZ50V','1HZ75V','1HZ100V','1HZ150V','1HZ250V',
    'R_10','R_25','R_50','R_75','R_100',
    'EURUSD','GBPUSD','USDJPY',
  ];
  const TICK_PRESETS = [1, 2, 3, 5, 10];
  const POLL_MS = 800;
  const TICK_HISTORY_MAX = 20, TRAIL_MAX = 8;
  const PREWARM_DEBOUNCE_MS = 200;
  const PREWARM_KEEPALIVE_MS = 2000;
  const AUTO_FIRE_LOCK_MS = 2000;
  const FAR_STREAK_THRESHOLD = 4;

  // ══════════════════════════════════════════════════════════════
  // [RULE-SET-1] Far region + streak helpers
  // ══════════════════════════════════════════════════════════════
  function isInFarRegion(side, barrier, digit) {
    if (!Number.isFinite(digit)) return false;
    if (side === 'OVER')  return digit >= barrier + 4 && digit <= 9;
    if (side === 'UNDER') return digit >= 0 && digit <= barrier - 4;
    return false;
  }

  const RULE_SETS = {
    1: {
      label: 'R1',
      appliesTo: (side, barrier) =>
        (side === 'OVER'  && (barrier === 0 || barrier === 1)) ||
        (side === 'UNDER' && (barrier === 8 || barrier === 9)),

      triggers: (side, barrier, digit, streak) => {
        // Trigger A — extreme-loss digit
        const triggerA =
          (side === 'OVER'  && (digit === 0 || digit === 1)) ||
          (side === 'UNDER' && (digit === 8 || digit === 9));
        if (triggerA) return { fire: true, reason: 'extreme_loss_digit' };

        // Trigger B — far concentration
        if (isInFarRegion(side, barrier, digit) && streak >= FAR_STREAK_THRESHOLD) {
          return { fire: true, reason: `far_concentration_${streak}` };
        }

        // Not firing
        if (isInFarRegion(side, barrier, digit)) return { fire: false, reason: 'far_building' };
        return { fire: false, reason: 'middle_zone' };
      },
    },
    // Rule Sets 2, 3, 4 — add later by extending this object
  };

  function getApplicableRuleSet(side, barrier) {
    for (const key of Object.keys(RULE_SETS)) {
      const rs = RULE_SETS[key];
      if (rs.appliesTo && rs.appliesTo(side, barrier)) return { id: key, set: rs };
    }
    return null;
  }

  // ══════════════════════════════════════════════════════════════
  //  Far streak updater — called on each new tick
  // ══════════════════════════════════════════════════════════════
  function updateFarStreak(digit) {
    const eff = effectiveConfig();

    // Reset if config changed since last tick
    if (S.farStreakSide !== eff.side || S.farStreakBarrier !== eff.barrier) {
      S.farStreakCount = 0;
      S.farStreakSide = eff.side;
      S.farStreakBarrier = eff.barrier;
    }

    if (isInFarRegion(eff.side, eff.barrier, digit)) {
      S.farStreakCount++;
    } else {
      S.farStreakCount = 0;
    }
  }

  let pollTimer = null, symbolPollTimer = null;
  function $(id) { return document.getElementById(id); }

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

  function getDropdownSymbol() {
    const sel = $('mtSymbol');
    return (sel && sel.value) ? String(sel.value).trim() : C.symbol;
  }

  // ─── prewarm ───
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
    const tradeSymbol = getDropdownSymbol();
    if (!tradeSymbol) return;
    S.prewarmInFlight = true;
    try {
      const res = await fetch('/api/bots/manual/prewarm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbol: tradeSymbol, side: eff.side, barrier: eff.barrier,
          stake: eff.stake, ticks: C.ticks,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (data && data.success === false && data.available === false) return;
    } catch (_) {}
    finally { S.prewarmInFlight = false; }
  }

  function startPrewarmKeepalive() {
    stopPrewarmKeepalive();
    S.prewarmKeepalive = setInterval(() => {
      if (!S.autoMode) return;
      if (S.stopped) return;
      if (S.firing) return;
      if (hasOpenTrade()) return;
      schedulePrewarm(0);
    }, PREWARM_KEEPALIVE_MS);
  }
  function stopPrewarmKeepalive() {
    if (S.prewarmKeepalive) { clearInterval(S.prewarmKeepalive); S.prewarmKeepalive = null; }
  }

  async function refreshAvailableSymbols() {
    try {
      const res = await fetch('/api/digit');
      if (!res.ok) return;
      const views = await res.json();
      const seen = new Set(); const list = [];
      for (const k of Object.keys(views || {})) {
        const v = views[k];
        if (!v || !(Number(v.sampleSize) > 0)) continue;
        const disp = toDisplaySymbol(k);
        const norm = normalizeSym(disp);
        if (seen.has(norm)) continue;
        seen.add(norm); list.push(disp);
      }
      list.sort(); S.availableSymbols = list; renderSymbolStatus();
    } catch (e) {}
  }

  // ══════════════════════════════════════════════════════════════
  //  Digit handler — updates streak, then evaluates auto fire
  // ══════════════════════════════════════════════════════════════
  function handleDigitUpdate(data) {
    if (!data || !data.symbol) return;
    if (Number(data.sampleSize) > 0 && !isInAvailable(data.symbol)) {
      const disp = toDisplaySymbol(data.symbol);
      if (!isInAvailable(disp)) {
        S.availableSymbols.push(disp); S.availableSymbols.sort(); renderSymbolStatus();
      }
    }
    if (!symsMatch(data.symbol, C.symbol)) return;

    S.view = data;
    const incomingDigit = Number(data.currentDigit);
    const incomingArrow = data.arrow || 'flat';
    let newTick = false;

    if (Number.isFinite(incomingDigit)) {
      const isNew = S.lastDigit === null || incomingDigit !== S.lastDigit ||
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
    if (S.digitRefs) renderDigitsPatch(); else renderDigits();
    if (newTick) {
      // Update far streak BEFORE evaluating rules
      updateFarStreak(S.lastDigit);
      flashDigit(S.lastDigit);
      moveCursorTo(S.lastDigit);
      renderLastTick();
      renderTickHistory();
      // Evaluate rules AFTER streak update
      if (S.autoMode) evaluateAutoFire();
      renderStatus();  // refresh streak display
    }
  }

  // ══════════════════════════════════════════════════════════════
  //  Auto-fire evaluation
  // ══════════════════════════════════════════════════════════════
  function evaluateAutoFire() {
    if (!S.autoMode) return;
    if (S.stopped) return;
    if (S.firing) return;
    if (hasOpenTrade()) return;
    if (S.lastDigit === null || !Number.isFinite(S.lastDigit)) return;

    const eff = effectiveConfig();

    // ── [RECOVERY PRIORITY] Fire recovery the moment it's pending ──
    if (eff.isRecovery && C.recoveryEnabled) {
      if (eff.side === 'OVER' && eff.barrier >= 9) return;
      if (eff.side === 'UNDER' && eff.barrier <= 0) return;
      console.log('[manualTrade] AUTO-FIRE RECOVERY', {
        side: eff.side, barrier: eff.barrier, stake: eff.stake,
        digit: S.lastDigit, symbol: getDropdownSymbol(),
      });
      doAutoFire('recovery_priority', eff);
      return;
    }

    // ── Normal rule set application ──
    const ruleEntry = getApplicableRuleSet(eff.side, eff.barrier);
    if (!ruleEntry) return;

    const result = ruleEntry.set.triggers(eff.side, eff.barrier, S.lastDigit, S.farStreakCount);
    if (!result || !result.fire) return;

    console.log(
      `[manualTrade] AUTO-FIRE R${ruleEntry.id}`,
      `reason=${result.reason}`, `digit=${S.lastDigit}`, `streak=${S.farStreakCount}`,
      `side=${eff.side}`, `barrier=${eff.barrier}`,
      `symbol=${getDropdownSymbol()}`, `#${S.autoFireCount + 1}`
    );

    doAutoFire(`R${ruleEntry.id}:${result.reason}`, eff);
  }

  function doAutoFire(reason, eff) {
    S.autoFireCount++;
    S.lastAutoFire = {
      at: Date.now(), reason,
      digit: S.lastDigit, streak: S.farStreakCount,
      side: eff.side, barrier: eff.barrier,
      symbol: getDropdownSymbol(),
    };
    executeClick('auto', reason);
  }

  // ─── stats ───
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

  // ─── SHELL (same UI, adds streak display in status) ───
  function renderShell() {
    const root = $('mtRoot');
    if (!root) return;
    root.innerHTML = `
      <div class="card shadow-sm mb-3">
        <div class="card-body p-3">
          <div class="d-flex justify-content-between align-items-center mb-3 flex-wrap gap-2">
            <h5 class="mb-0"><i class="fas fa-hand-pointer me-1 text-primary"></i>Manual Over / Under</h5>
            <div class="d-flex gap-2 align-items-center">
              <span id="mtLastTickBadge" class="badge bg-light text-dark" style="font-size:0.9rem; padding:6px 12px; border:1px solid #dee2e6;">Last: —</span>
              <button class="btn btn-sm btn-outline-primary" id="mtAutoBtn"><i class="fas fa-magic"></i> Auto: —</button>
              <button class="btn btn-sm btn-outline-secondary" id="mtResetBtn"><i class="fas fa-redo"></i> Reset</button>
            </div>
          </div>
          <div id="mtSymbolStatus" class="alert alert-info py-2 small mb-3"><i class="fas fa-spinner fa-spin me-1"></i>Checking server…</div>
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
                ${TICK_PRESETS.map(t => `<button class="btn ${t === C.ticks ? 'btn-primary' : 'btn-outline-primary'}" data-ticks="${t}">${t}t</button>`).join('')}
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
              <div class="col-auto"><div class="form-check form-switch mb-0">
                <input class="form-check-input" type="checkbox" id="mtRecEnabled" ${C.recoveryEnabled ? 'checked' : ''}>
                <label class="form-check-label small fw-bold" for="mtRecEnabled"><i class="fas fa-redo me-1"></i>Recovery</label>
              </div></div>
              <div class="col-6 col-md-2"><label class="form-label small text-muted mb-1">After N losses</label>
                <input class="form-control form-control-sm" id="mtRecThreshold" type="number" min="1" max="10" value="${C.recoveryThreshold}"></div>
              <div class="col-6 col-md-2"><label class="form-label small text-muted mb-1">Side</label>
                <select class="form-select form-select-sm" id="mtRecSide">
                  <option value="OVER" ${C.recoverySide === 'OVER' ? 'selected' : ''}>OVER</option>
                  <option value="UNDER" ${C.recoverySide === 'UNDER' ? 'selected' : ''}>UNDER</option>
                </select></div>
              <div class="col-6 col-md-2"><label class="form-label small text-muted mb-1">Barrier</label>
                <input class="form-control form-control-sm" id="mtRecBarrier" type="number" min="0" max="9" value="${C.recoveryBarrier}"></div>
              <div class="col-6 col-md-2"><label class="form-label small text-muted mb-1">Stake ($)</label>
                <input class="form-control form-control-sm" id="mtRecStake" type="number" min="0.35" step="0.01" value="${C.recoveryStake}"></div>
            </div>
          </div>
          <div class="d-flex flex-wrap gap-3 align-items-center p-2 mb-3 rounded" style="background:#eff6ff; border:1px solid #bfdbfe; font-size:0.85rem;">
            <span id="mtStatusPnl"><strong>PnL:</strong> $0.00</span>
            <span id="mtStatusTrades"><strong>Trades:</strong> 0</span>
            <span id="mtStatusLosses"><strong>Losses:</strong> 0</span>
            <span id="mtStatusRecovery"><strong>Recovery:</strong> armed</span>
            <span id="mtStatusAuto" class="text-primary"></span>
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
                <div style="position:absolute; top:14px; left:0; right:0; height:3px; background:linear-gradient(90deg,#e2e8f0,#cbd5e1,#e2e8f0); border-radius:2px;"></div>
                <div id="mtCursorTrail" style="position:absolute; top:0; left:0; right:0; height:34px; pointer-events:none;"></div>
                <div id="mtLiveCursor" style="position:absolute; top:1px; left:5%; width:32px; height:32px; background:#10b981; border-radius:50%; box-shadow:0 0 0 3px #fff, 0 0 14px rgba(16,185,129,0.55); display:flex; align-items:center; justify-content:center; color:#fff; font-weight:800; font-size:1rem; transform:translateX(-50%) scale(1); transition:left 0.22s cubic-bezier(0.34,1.56,0.64,1), transform 0.10s ease-out, opacity 0.3s; opacity:0; z-index:5; pointer-events:none;">
                  <span id="mtLiveCursorDigit">·</span>
                </div>
              </div>
              <div class="text-muted text-center" style="font-size:0.68rem; margin-top:2px;">▲ Cursor lands on each digit as it arrives</div>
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

  function buildDigitStrip() {
    const el = $('mtDigitStrip'); if (!el) return;
    el.innerHTML = ''; S.digitRefs = {};
    for (let d = 0; d <= 9; d++) {
      const card = document.createElement('div');
      card.className = 'mt-digit-card';
      card.dataset.digit = String(d);
      card.style.cssText = 'flex:1; min-width:0; border:1px solid #dee2e6; background:#fff;border-radius:8px; padding:8px 4px; cursor:pointer; text-align:center;transition:border 0.12s, background 0.12s;';
      const num = document.createElement('div');
      num.style.cssText = 'font-size:1.5rem; font-weight:800; line-height:1; color:#212529;';
      num.textContent = String(d);
      const pctEl = document.createElement('div');
      pctEl.style.cssText = 'font-size:0.62rem; color:#6c757d; margin-top:2px;';
      pctEl.textContent = '—';
      const sidesEl = document.createElement('div');
      sidesEl.style.cssText = 'display:flex; justify-content:space-between; font-size:0.58rem; margin-top:4px; padding:0 2px; gap:2px;';
      const overEl = document.createElement('span');
      overEl.textContent = 'O —'; overEl.style.color = '#adb5bd';
      const underEl = document.createElement('span');
      underEl.textContent = 'U —'; underEl.style.color = '#adb5bd';
      sidesEl.appendChild(overEl); sidesEl.appendChild(underEl);
      card.appendChild(num); card.appendChild(pctEl); card.appendChild(sidesEl);
      card.addEventListener('click', () => {
        S.selectedBarrier = d;
        S.farStreakCount = 0; S.farStreakSide = null; S.farStreakBarrier = null;
        renderDigitsPatch(); renderSide(); renderExecute(); renderStatus();
        schedulePrewarm();
      });
      el.appendChild(card);
      S.digitRefs[d] = { card, num, pctEl, overEl, underEl };
    }
  }

  function computeCursorPositions() {
    if (!S.digitRefs) return;
    const trackEl = $('mtCursorTrack'); if (!trackEl) return;
    const tRect = trackEl.getBoundingClientRect();
    if (tRect.width === 0) return;
    const positions = {};
    for (let d = 0; d <= 9; d++) {
      const card = S.digitRefs[d]?.card; if (!card) continue;
      const cRect = card.getBoundingClientRect();
      positions[d] = cRect.left + cRect.width / 2 - tRect.left;
    }
    S.cursorPositions = positions;
  }

  function renderDigitsPatch() {
    if (!S.digitRefs) return;
    const view = S.view;
    for (let d = 0; d <= 9; d++) {
      const r = S.digitRefs[d]; if (!r) continue;
      if (!view) {
        r.pctEl.textContent = '—';
        r.overEl.textContent = 'O —'; r.overEl.style.color = '#adb5bd';
        r.underEl.textContent = 'U —'; r.underEl.style.color = '#adb5bd';
        r.card.style.border = '1px solid #dee2e6'; r.card.style.background = '#fff';
        r.num.style.color = '#212529';
        continue;
      }
      const dp = digitPct(view, d); const op = pctOver(view, d); const up = pctUnder(view, d);
      const overValid = d < 9; const underValid = d > 0;
      const isSelected = d === S.selectedBarrier;
      let border, bg;
      if (isSelected) { border = '3px solid #1a73e8'; bg = '#e0f2fe'; }
      else { border = '1px solid #dee2e6'; bg = '#fff'; }
      r.card.style.border = border; r.card.style.background = bg;
      r.num.style.color = isSelected ? '#1a73e8' : '#212529';
      r.pctEl.textContent = dp.toFixed(1) + '%';
      if (overValid) { r.overEl.textContent = 'O ' + op.toFixed(0) + '%'; r.overEl.style.color = colorPct(op); }
      else { r.overEl.textContent = 'O —'; r.overEl.style.color = '#adb5bd'; }
      if (underValid) { r.underEl.textContent = 'U ' + up.toFixed(0) + '%'; r.underEl.style.color = colorPct(up); }
      else { r.underEl.textContent = 'U —'; r.underEl.style.color = '#adb5bd'; }
    }
  }

  function renderDigits() {
    if (!S.digitRefs) { buildDigitStrip(); setTimeout(computeCursorPositions, 20); }
    renderDigitsPatch();
  }

  function moveCursorTo(digit) {
    const cursor = $('mtLiveCursor');
    if (!cursor || !S.cursorPositions) return;
    const center = S.cursorPositions[digit]; if (center == null) return;
    if (S.lastCursorLeft !== null && Math.abs(S.lastCursorLeft - center) > 6) addTrailDot(S.lastCursorLeft);
    cursor.style.opacity = '1';
    cursor.style.left = center + 'px';
    cursor.style.transform = 'translateX(-50%) scale(1.35)';
    setTimeout(() => { cursor.style.transform = 'translateX(-50%) scale(1)'; }, 110);
    const digitSpan = $('mtLiveCursorDigit'); if (digitSpan) digitSpan.textContent = String(digit);
    if (digit % 2 === 0) {
      cursor.style.background = '#10b981'; cursor.style.boxShadow = '0 0 0 3px #fff, 0 0 14px rgba(16,185,129,0.55)';
    } else {
      cursor.style.background = '#3b82f6'; cursor.style.boxShadow = '0 0 0 3px #fff, 0 0 14px rgba(59,130,246,0.55)';
    }
    S.lastCursorLeft = center;
  }

  function addTrailDot(leftPx) {
    const trail = $('mtCursorTrail'); if (!trail) return;
    const dot = document.createElement('div');
    dot.style.cssText = `position:absolute; top:18px; left:${leftPx}px;width:9px; height:9px; background:#10b981; border-radius:50%;transform:translateX(-50%); opacity:0.65;transition:opacity 1.2s ease-out; pointer-events:none;`;
    trail.appendChild(dot);
    requestAnimationFrame(() => { dot.style.opacity = '0'; });
    setTimeout(() => dot.remove(), 1300);
    while (trail.children.length > TRAIL_MAX) trail.firstChild.remove();
  }

  function flashDigit(d) {
    const card = S.digitRefs?.[d]?.card; if (!card) return;
    card.style.transition = 'none';
    card.style.boxShadow = '0 0 0 4px #10b981, 0 0 18px rgba(16,185,129,0.5)';
    card.style.transform = 'scale(1.06)';
    setTimeout(() => {
      card.style.transition = 'border 0.12s, background 0.12s, box-shadow 0.4s, transform 0.4s';
      card.style.boxShadow = ''; card.style.transform = 'scale(1)';
    }, 50);
  }

  function renderLastTick() {
    const el = $('mtLastTickBadge'); if (!el) return;
    if (S.lastDigit === null) { el.innerHTML = 'Last: —'; el.style.background = '#f8f9fa'; return; }
    const glyph = arrowGlyph(S.lastArrow);
    const color = arrowColor(S.lastArrow);
    el.innerHTML = `Last: <strong style="font-size:1.2rem; color:#1a73e8;">${S.lastDigit}</strong>
                    <span style="color:${color}; font-weight:700; font-size:1.1rem;">${glyph}</span>`;
    el.style.background = '#d1fae5'; el.style.borderColor = '#10b981';
    setTimeout(() => { el.style.background = '#f8f9fa'; el.style.borderColor = '#dee2e6'; }, 300);
  }

  function renderTickHistory() {
    const el = $('mtTickHistory'); if (!el) return;
    if (S.tickHistory.length === 0) { el.innerHTML = '<span class="text-muted small">Waiting for ticks…</span>'; return; }
    let html = '';
    for (let i = 0; i < S.tickHistory.length; i++) {
      const t = S.tickHistory[i]; const isNewest = i === 0;
      html += `<div style="display:inline-flex; align-items:center; gap:3px;background:${isNewest ? '#10b981' : '#fff'};color:${isNewest ? '#fff' : '#212529'};border:${isNewest ? '2px solid #059669' : '1px solid #cbd5e1'};border-radius:6px; padding:${isNewest ? '4px 10px' : '2px 8px'};font-weight:700; font-size:${isNewest ? '1.5rem' : '1.15rem'}; line-height:1;transition:all 0.15s;">
          ${t.digit}<span style="font-size:0.7em; color:${isNewest ? '#fff' : arrowColor(t.arrow)};">${arrowGlyph(t.arrow)}</span>
        </div>`;
    }
    el.innerHTML = html;
  }

  function renderSymbolStatus() {
    const el = $('mtSymbolStatus'); if (!el) return;
    const syms = S.availableSymbols || [];
    const currentHasData = syms.some(s => symsMatch(s, C.symbol));
    if (syms.length === 0) {
      el.className = 'alert alert-info py-2 small mb-3';
      el.innerHTML = `<i class="fas fa-spinner fa-spin me-1"></i>Waiting for server to receive its first ticks…
        <button class="btn btn-sm btn-outline-primary ms-2" id="mtRefreshSyms">Check again</button>`;
    } else if (currentHasData) {
      el.className = 'alert alert-success py-2 small mb-3';
      const others = syms.filter(s => !symsMatch(s, C.symbol));
      el.innerHTML = `<i class="fas fa-broadcast-tower me-1"></i><strong>${C.symbol}</strong> is live.
        <span class="text-muted">Other: ${others.join(', ') || '—'}</span>`;
    } else {
      el.className = 'alert alert-warning py-2 small mb-3';
      const chips = syms.map(s => `<button class="btn btn-sm btn-warning py-0 px-2 ms-1" style="font-size:0.75rem;" data-switch-symbol="${s}">${s}</button>`).join('');
      el.innerHTML = `<i class="fas fa-exclamation-triangle me-1"></i><strong>${C.symbol}</strong> no data yet. Streaming: ${chips}
        <button class="btn btn-sm btn-outline-secondary py-0 px-2 ms-1" id="mtRefreshSyms" style="font-size:0.75rem;">↻</button>`;
    }
    $('mtRefreshSyms')?.addEventListener('click', refreshAvailableSymbols);
    el.querySelectorAll('button[data-switch-symbol]').forEach(btn => {
      btn.addEventListener('click', () => {
        const targetSym = btn.dataset.switchSymbol;
        C.symbol = targetSym;
        const sel = $('mtSymbol'); if (sel) sel.value = targetSym;
        resetStreakAndView();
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

  function resetStreakAndView() {
    S.view = null; S.lastDigit = null; S.tickHistory = []; S.lastCursorLeft = null;
    S.farStreakCount = 0; S.farStreakSide = null; S.farStreakBarrier = null;
    S.autoFireCount = 0; S.lastAutoFire = null;
  }

  function renderSide() {
    const el = $('mtSideRow'); if (!el) return;
    const b = S.selectedBarrier;
    const overValid = b < 9; const underValid = b > 0;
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
        S.farStreakCount = 0; S.farStreakSide = null; S.farStreakBarrier = null;
        el.querySelectorAll('button[data-side]').forEach(b2 => {
          const on = b2.dataset.side === S.selectedSide;
          const isOver = b2.dataset.side === 'OVER';
          b2.classList.toggle(isOver ? 'btn-success' : 'btn-danger', on);
          b2.classList.toggle(isOver ? 'btn-outline-success' : 'btn-outline-danger', !on);
        });
        renderExecute(); renderStatus(); schedulePrewarm();
      });
    });
  }

  function renderExecute() {
    const el = $('mtExecuteRow'); if (!el) return;
    const eff = effectiveConfig();
    const busy = S.firing || hasOpenTrade();
    const stopped = S.stopped;
    const invalid = (eff.side === 'OVER' && eff.barrier >= 9) || (eff.side === 'UNDER' && eff.barrier <= 0);
    const disabled = busy || stopped || invalid;
    const winPct = eff.side === 'OVER'
      ? (S.view ? pctOver(S.view, eff.barrier) : 0)
      : (S.view ? pctUnder(S.view, eff.barrier) : 0);
    const btnCls = eff.isRecovery ? 'btn-warning' : (eff.side === 'OVER' ? 'btn-success' : 'btn-danger');
    const displaySym = getDropdownSymbol();
    const label = eff.isRecovery
      ? `🔄 EXECUTE RECOVERY · ${displaySym} · ${eff.side} ${eff.barrier} @ $${eff.stake.toFixed(2)}`
      : `▶ EXECUTE · ${displaySym} · ${eff.side} ${eff.barrier} @ $${eff.stake.toFixed(2)} · ${C.ticks}t`;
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
    $('mtExecuteBtn')?.addEventListener('click', () => executeClick('manual', null));
  }

  function renderStatus() {
    const pnlEl = $('mtStatusPnl'), tradesEl = $('mtStatusTrades'), lossesEl = $('mtStatusLosses');
    const recEl = $('mtStatusRecovery'), autoEl = $('mtStatusAuto'), pendingEl = $('mtStatusPending'), stopEl = $('mtStopReason');
    if (pnlEl) {
      const cls = S.sessionPnl >= 0 ? 'text-success' : 'text-danger';
      pnlEl.innerHTML = `<strong>PnL:</strong> <span class="${cls}">${S.sessionPnl >= 0 ? '+' : ''}$${S.sessionPnl.toFixed(2)}</span>`;
    }
    if (tradesEl) tradesEl.innerHTML = `<strong>Trades:</strong> ${S.trades.length}`;
    if (lossesEl) lossesEl.innerHTML = `<strong>Losses:</strong> ${S.consecutiveLosses}`;
    if (recEl) {
      if (!C.recoveryEnabled) recEl.innerHTML = '<strong>Recovery:</strong> <span class="text-muted">off</span>';
      else if (S.recoveryPending) recEl.innerHTML = `<strong>Recovery:</strong> <span class="text-warning fw-bold">PENDING → ${C.recoverySide} ${C.recoveryBarrier} @ $${C.recoveryStake}</span>`;
      else recEl.innerHTML = `<strong>Recovery:</strong> armed · ${S.consecutiveLosses}/${C.recoveryThreshold}`;
    }
    if (autoEl) {
      if (!S.autoMode) { autoEl.innerHTML = ''; }
      else {
        const eff = effectiveConfig();
        if (eff.isRecovery) {
          autoEl.innerHTML = `<strong>Auto:</strong> <span class="text-warning fw-bold">RECOVERY pending</span>`;
        } else {
          const ruleEntry = getApplicableRuleSet(eff.side, eff.barrier);
          if (!ruleEntry) {
            autoEl.innerHTML = `<strong>Auto:</strong> <span class="text-muted">no rule set for ${eff.side} ${eff.barrier}</span>`;
          } else {
            const last = S.lastAutoFire;
            let streakInfo = '';
            if (isInFarRegion(eff.side, eff.barrier, S.lastDigit)) {
              streakInfo = ` · far:${S.farStreakCount}/${FAR_STREAK_THRESHOLD}`;
            }
            autoEl.innerHTML = `<strong>Auto:</strong> R${ruleEntry.id} · ${S.autoFireCount}×${streakInfo}` +
              (last ? ` · last:${last.reason}` : '');
          }
        }
      }
    }
    const pendingCount = S.trades.filter(t => !t.resolved).length;
    if (pendingEl) pendingEl.innerHTML = pendingCount > 0 ? `<i class="fas fa-spinner fa-spin me-1"></i>${pendingCount} pending…` : '';
    if (stopEl) stopEl.innerHTML = S.stopped ? `⛔ ${S.stopReason} — Reset to trade again` : '';
  }

  // ══════════════════════════════════════════════════════════════
  //  Execute
  // ══════════════════════════════════════════════════════════════
  async function executeClick(source = 'manual', reason = null) {
    if (S.firing) return;
    if (hasOpenTrade()) {
      if (source === 'manual') window._liveToast?.('Wait for current trade to close', 'warn');
      return;
    }
    if (S.stopped) {
      if (source === 'manual') window._liveToast?.(`Session stopped: ${S.stopReason}`, 'warn');
      return;
    }
    const tradeSymbol = getDropdownSymbol();
    if (!tradeSymbol) { if (source === 'manual') window._liveToast?.('No symbol selected', 'warn'); return; }
    if (tradeSymbol !== C.symbol) C.symbol = tradeSymbol;
    const eff = effectiveConfig();
    if (eff.side === 'OVER' && eff.barrier >= 9) { if (source === 'manual') window._liveToast?.('OVER 9 impossible', 'warn'); return; }
    if (eff.side === 'UNDER' && eff.barrier <= 0) { if (source === 'manual') window._liveToast?.('UNDER 0 impossible', 'warn'); return; }
    if (!Number.isFinite(eff.stake) || eff.stake < 0.35) { if (source === 'manual') window._liveToast?.('Stake must be >= $0.35', 'warn'); return; }

    console.log('[manualTrade] FIRE', {
      source, reason, symbol: tradeSymbol,
      side: eff.side, barrier: eff.barrier, stake: eff.stake, ticks: C.ticks,
    });

    S.firing = true;
    const btn = $('mtExecuteBtn');
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = source === 'auto'
        ? `<i class="fas fa-bolt fa-beat"></i> AUTO FIRING...`
        : `<i class="fas fa-bolt fa-beat"></i> SENDING...`;
      btn.classList.remove('btn-success', 'btn-danger', 'btn-warning');
      btn.classList.add('btn-secondary');
    }

    try {
      const res = await fetch('/api/bots/manual/trade', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbol: tradeSymbol, side: eff.side, barrier: eff.barrier,
          stake: eff.stake, ticks: C.ticks,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!data.success) {
        console.error('[manualTrade] TRADE FAILED', data);
        if (source === 'manual') window._liveToast?.(`Fire failed: ${data.error || 'unknown'}`, 'error');
        return;
      }
      if (data.symbol && !symsMatch(data.symbol, tradeSymbol)) {
        console.error('[manualTrade] SYMBOL MISMATCH', { requested: tradeSymbol, returned: data.symbol, traceId: data.traceId });
        window._liveToast?.(`⚠ SYMBOL MISMATCH — sent ${tradeSymbol} got ${data.symbol}. Trace=${data.traceId}`, 'error');
        return;
      }
      console.log('[manualTrade] CONFIRMED', {
        source, reason, traceId: data.traceId,
        requestedSymbol: tradeSymbol, echoedSymbol: data.symbol,
        contractId: data.contractId, fastPath: data.fastPath,
      });
      S.trades.push({
        contractId: String(data.contractId),
        symbol: tradeSymbol, traceId: data.traceId,
        side: eff.side, barrier: eff.barrier, stake: eff.stake,
        isRecovery: eff.isRecovery, source, reason,
        firedAt: Date.now(), seenOpenAt: null, resolved: false, pnl: null, result: null,
      });
      const prefix = source === 'auto'
        ? `AUTO ${reason ? reason.split(':')[0] : ''} · `
        : (eff.isRecovery ? '🔄 RECOVERY · ' : '');
      window._liveToast?.(
        `${prefix}${tradeSymbol} · ${eff.side} ${eff.barrier} @ $${eff.stake.toFixed(2)}${data.fastPath ? ' ⚡' : ''}`,
        eff.isRecovery ? 'warning' : 'success'
      );
    } catch (err) {
      console.error('[manualTrade] NETWORK ERROR', err);
      window._liveToast?.('Fire failed: ' + err.message, 'error');
    } finally {
      S.firing = false; renderExecute(); renderStatus();
    }
  }

  function hasOpenTrade() {
    return S.trades.some(t => {
      if (t.resolved) return false;
      if (t.seenOpenAt) return true;
      return (Date.now() - t.firedAt) < AUTO_FIRE_LOCK_MS;
    });
  }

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
        // PREWARM recovery config immediately so next auto fire is fast
        schedulePrewarm(0);
      }
    }
    if (C.tp > 0 && S.sessionPnl >= C.tp) { S.stopped = true; S.stopReason = `TP hit +$${S.sessionPnl.toFixed(2)}`; if (S.autoMode) { stopAutoModeKeepalive(); S.autoMode = false; } }
    else if (C.sl > 0 && S.sessionPnl <= -C.sl) { S.stopped = true; S.stopReason = `SL hit $${S.sessionPnl.toFixed(2)}`; if (S.autoMode) { stopAutoModeKeepalive(); S.autoMode = false; } }
    window._liveToast?.(
      `${t.symbol || '?'} · ${t.result} ${t.side} ${t.barrier} · ${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}`,
      t.result === 'WIN' ? 'success' : 'error'
    );
    // Prewarm for next likely fire
    schedulePrewarm(0);
    renderStatus();
  }

  function stopAutoModeKeepalive() {
    stopPrewarmKeepalive();
    const btn = $('mtAutoBtn');
    if (btn) {
      btn.classList.remove('btn-primary'); btn.classList.add('btn-outline-primary');
      btn.innerHTML = `<i class="fas fa-magic"></i> Auto: —`;
    }
  }

  function toggleAutoMode() {
    const btn = $('mtAutoBtn'); if (!btn) return;

    if (S.autoMode) {
      S.autoMode = false;
      stopPrewarmKeepalive();
      btn.classList.remove('btn-primary'); btn.classList.add('btn-outline-primary');
      btn.innerHTML = `<i class="fas fa-magic"></i> Auto: ${labelForCurrentAuto()}`;
      renderStatus();
      return;
    }

    const eff = effectiveConfig();
    const ruleEntry = getApplicableRuleSet(eff.side, eff.barrier);

    if (!ruleEntry && !eff.isRecovery) {
      window._liveToast?.(
        `No rule set applies to ${eff.side} ${eff.barrier}. Rule Set 1 handles OVER 0/1 and UNDER 8/9.`,
        'warn'
      );
      return;
    }
    if (!S.view) { window._liveToast?.('No digit data for ' + C.symbol, 'warn'); return; }
    if (S.stopped) { window._liveToast?.(`Session stopped: ${S.stopReason}`, 'warn'); return; }

    S.autoMode = true;
    S.autoFireCount = 0;
    S.lastAutoFire = null;
    btn.classList.remove('btn-outline-primary'); btn.classList.add('btn-primary');
    btn.innerHTML = `<i class="fas fa-stop"></i> Auto: ${ruleEntry ? 'R' + ruleEntry.id : 'RECOVERY'}`;
    renderStatus();

    // Warm cache + start keepalive
    schedulePrewarm(0);
    startPrewarmKeepalive();

    window._liveToast?.(
      `AUTO ON · ${ruleEntry ? `Rule Set ${ruleEntry.id}` : 'Recovery priority'} · ${eff.side} ${eff.barrier}`,
      'success'
    );
  }

  function labelForCurrentAuto() {
    const eff = effectiveConfig();
    if (eff.isRecovery) return 'RECOVERY';
    const ruleEntry = getApplicableRuleSet(eff.side, eff.barrier);
    return ruleEntry ? `R${ruleEntry.id}` : '—';
  }

  function wireEvents() {
    $('mtSymbol').addEventListener('change', e => {
      C.symbol = e.target.value;
      resetStreakAndView();
      renderSymbolStatus(); renderDigits(); renderLastTick(); renderTickHistory();
      renderExecute(); renderStatus();
      const btn = $('mtAutoBtn');
      if (btn) btn.innerHTML = `<i class="fas fa-${S.autoMode ? 'stop' : 'magic'}"></i> Auto: ${S.autoMode ? labelForCurrentAuto() : '—'}`;
      schedulePrewarm();
      fetch(`/api/digit/${C.symbol}`)
        .then(r => r.ok ? r.json() : null)
        .then(d => { if (d && !d.error && window.onDigitUpdate) window.onDigitUpdate(d); })
        .catch(() => {});
    });
    $('mtStake').addEventListener('input', e => { C.stake = Number(e.target.value) || 1; renderExecute(); schedulePrewarm(); });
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
      S.autoFireCount = 0; S.lastAutoFire = null;
      S.farStreakCount = 0; S.farStreakSide = null; S.farStreakBarrier = null;
      renderStatus(); renderExecute(); schedulePrewarm();
    });
    $('mtAutoBtn').addEventListener('click', toggleAutoMode);
    window.addEventListener('resize', () => { computeCursorPositions(); if (S.lastDigit != null) moveCursorTo(S.lastDigit); });
  }

  function mount() {
    const target = $('manualTradeContainer');
    if (!target) return;
    let root = $('mtRoot');
    if (!root) {
      root = document.createElement('div');
      root.id = 'mtRoot';
      target.innerHTML = ''; target.appendChild(root);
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

  window.manualTrade = {
    mount, state: S, config: C,
    ruleSets: RULE_SETS, isInFarRegion,
    refreshAvailableSymbols,
    get hasHandler() { return S.hasHandler; },
  };
})();
