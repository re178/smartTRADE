// public/js/manualTrade.js
// Manual Over/Under trader — Deriv-style digit UI.
//
// Consumes the existing 'digitUpdate' WebSocket message (dispatched by
// live.js → window.onDigitUpdate). Renders the digit histogram with
// per-bar heights from digitFreqPct, colours winning digits green for
// the current (side, barrier), and animates a sweeping cursor over
// digits 0-9 that locks on click.
//
// Submits to /api/bots/threshold_switch_recovery/start so every manual
// session runs through the same _execute() / recovery / TP-SL / runs
// pipeline as any other bot.
//
// Requires (added in index.html):
//   <div id="manualTradeContainer"></div>

'use strict';

(function () {
  // ────────────────────────────────────────────────────────────
  //  State
  // ────────────────────────────────────────────────────────────
  const S = {
    // base trade
    symbol: '1HZ100V',
    side: 'OVER',
    barrier: 6,
    stake: 1,
    ticks: 1,
    tp: 5,
    sl: 5,
    maxStake: 50,

    // recovery (threshold switch)
    recoveryEnabled: true,
    recoveryLossesThreshold: 2,
    recoveryStake: 4,
    recoveryBarrier: 4,
    recoverySide: 'UNDER',
    recoveryTrades: 1,

    // live
    view: null,
    cursorPos: 0,
    cursorDir: 1,
    cursorLocked: false,
    sweepTimer: null,
    starting: false,
  };

  const SWEEP_MS = 140;
  const TICK_PRESETS = [1, 2, 3, 5, 10];

  const SYMBOLS = [
    '1HZ10V', '1HZ25V', '1HZ50V', '1HZ75V', '1HZ100V', '1HZ150V', '1HZ250V',
    'R_10', 'R_25', 'R_50', 'R_75', 'R_100',
  ];

  // ────────────────────────────────────────────────────────────
  //  Install digitUpdate handler (chained with any existing handler)
  // ────────────────────────────────────────────────────────────
  const _prevOnDigitUpdate = window.onDigitUpdate;
  window.onDigitUpdate = function (data) {
    if (typeof _prevOnDigitUpdate === 'function') {
      try { _prevOnDigitUpdate(data); } catch (_) {}
    }
    if (!data || !data.symbol) return;
    if (String(data.symbol).toUpperCase() !== String(S.symbol).toUpperCase()) return;
    S.view = data;
    if (document.getElementById('mtRoot')) renderLive(data);
  };

  // ────────────────────────────────────────────────────────────
  //  Helpers
  // ────────────────────────────────────────────────────────────
  function winningDigits(side, barrier) {
    const set = new Set();
    if (side === 'OVER') {
      for (let d = Number(barrier) + 1; d <= 9; d++) set.add(d);
    } else {
      for (let d = 0; d < Number(barrier); d++) set.add(d);
    }
    return set;
  }

  function isConfigValid() {
    if (S.side === 'OVER' && S.barrier >= 9) return false;
    if (S.side === 'UNDER' && S.barrier <= 0) return false;
    if (!Number.isFinite(S.barrier) || S.barrier < 0 || S.barrier > 9) return false;
    if (!Number.isFinite(S.stake) || S.stake < 0.35) return false;
    if (!Number.isFinite(S.ticks) || S.ticks < 1) return false;
    return true;
  }

  function winPctFromView(view, side, barrier) {
    if (!view || !Array.isArray(view.digitFreq) || !view.sampleSize) return { pct: 0, count: 0, total: 0 };
    const total = Number(view.sampleSize) || 0;
    const winning = winningDigits(side, barrier);
    let cnt = 0;
    for (const d of winning) cnt += Number(view.digitFreq[d] || 0);
    return {
      pct: total > 0 ? (cnt / total) * 100 : 0,
      count: cnt,
      total,
    };
  }

  function $(id) { return document.getElementById(id); }

  // ────────────────────────────────────────────────────────────
  //  Sweep
  // ────────────────────────────────────────────────────────────
  function startSweep() {
    stopSweep();
    S.cursorLocked = false;
    S.sweepTimer = setInterval(() => {
      if (S.cursorPos >= 9) S.cursorDir = -1;
      else if (S.cursorPos <= 0) S.cursorDir = 1;
      S.cursorPos += S.cursorDir;
      S.barrier = S.cursorPos;
      const inp = $('mtBarrier');
      if (inp) inp.value = S.barrier;
      if (S.view) renderLive(S.view);
    }, SWEEP_MS);
  }
  function stopSweep() {
    if (S.sweepTimer) { clearInterval(S.sweepTimer); S.sweepTimer = null; }
  }

  // ────────────────────────────────────────────────────────────
  //  Render — full shell (structure + inputs)
  // ────────────────────────────────────────────────────────────
  function renderShell() {
    const root = document.getElementById('mtRoot');
    if (!root) return;

    root.innerHTML = `
      <div class="card shadow-sm mb-3">
        <div class="card-body p-3">

          <!-- Header -->
          <div class="d-flex justify-content-between align-items-center mb-2">
            <h5 class="mb-0">
              <i class="fas fa-hand-pointer me-1 text-primary"></i>
              Manual Over / Under
            </h5>
            <span class="badge bg-secondary" id="mtFeedBadge">feed —</span>
          </div>

          <!-- Row 1: symbol / side / ticks -->
          <div class="row g-2 mb-3">
            <div class="col-md-4">
              <label class="form-label small text-muted mb-1">Volatility Index</label>
              <select class="form-select form-select-sm" id="mtSymbol">
                ${SYMBOLS.map(s => `<option value="${s}" ${s === S.symbol ? 'selected' : ''}>${s}</option>`).join('')}
              </select>
            </div>
            <div class="col-md-3">
              <label class="form-label small text-muted mb-1">Side</label>
              <select class="form-select form-select-sm" id="mtSide">
                <option value="OVER"  ${S.side === 'OVER'  ? 'selected' : ''}>OVER</option>
                <option value="UNDER" ${S.side === 'UNDER' ? 'selected' : ''}>UNDER</option>
              </select>
            </div>
            <div class="col-md-5">
              <label class="form-label small text-muted mb-1">
                <i class="fas fa-clock me-1"></i>Ticks
              </label>
              <div class="d-flex gap-2 align-items-center">
                <div class="btn-group btn-group-sm" id="mtTicksGroup">
                  ${TICK_PRESETS.map(t => `
                    <button type="button"
                            class="btn ${t === S.ticks ? 'btn-primary' : 'btn-outline-primary'}"
                            data-ticks="${t}">${t}t</button>
                  `).join('')}
                </div>
                <input type="number" class="form-control form-control-sm" id="mtTicksCustom"
                       min="1" max="3600" step="1"
                       value="${TICK_PRESETS.indexOf(S.ticks) === -1 ? S.ticks : ''}"
                       placeholder="Nt" style="max-width:70px;">
                <span class="small text-muted">t</span>
              </div>
            </div>
          </div>

          <!-- Histogram -->
          <div class="d-flex justify-content-between align-items-center mb-1">
            <div class="small text-muted">
              <i class="fas fa-chart-bar me-1"></i>Digit distribution
              <span id="mtSampleLabel"></span>
            </div>
            <div class="small fw-bold" id="mtWinLabel">—</div>
          </div>
          <div id="mtDigitBars"
               class="d-flex gap-1 align-items-stretch p-2"
               style="background:#f8f9fa; border-radius:8px; min-height:140px; overflow:hidden;">
            <div class="text-muted small w-100 text-center py-5">Waiting for ticks…</div>
          </div>
          <div class="small text-muted text-center mt-1 mb-2">
            Click a digit to lock the barrier · <strong>Sweep</strong> auto-animates
          </div>

          <hr class="my-2"/>

          <!-- Base config -->
          <div class="row g-2 mb-2">
            <div class="col-6 col-md-3">
              <label class="form-label small text-muted mb-1">Barrier (0–9)</label>
              <input type="number" class="form-control form-control-sm" id="mtBarrier"
                     min="0" max="9" step="1" value="${S.barrier}">
            </div>
            <div class="col-6 col-md-3">
              <label class="form-label small text-muted mb-1">Stake ($)</label>
              <input type="number" class="form-control form-control-sm" id="mtStake"
                     min="0.35" step="0.01" value="${S.stake}">
            </div>
            <div class="col-6 col-md-3">
              <label class="form-label small text-muted mb-1">Take Profit ($)</label>
              <input type="number" class="form-control form-control-sm" id="mtTp"
                     min="0" step="0.01" value="${S.tp}">
            </div>
            <div class="col-6 col-md-3">
              <label class="form-label small text-muted mb-1">Stop Loss ($)</label>
              <input type="number" class="form-control form-control-sm" id="mtSl"
                     min="0" step="0.01" value="${S.sl}">
            </div>
          </div>

          <!-- Recovery -->
          <div class="border rounded p-2 mb-2" style="background:#fffbea;">
            <div class="form-check form-switch mb-2">
              <input class="form-check-input" type="checkbox" id="mtRecEnabled" ${S.recoveryEnabled ? 'checked' : ''}>
              <label class="form-check-label small fw-bold" for="mtRecEnabled">
                <i class="fas fa-redo me-1"></i>Threshold Switch Recovery
              </label>
            </div>
            <div class="row g-2" id="mtRecFields" style="${S.recoveryEnabled ? '' : 'display:none;'}">
              <div class="col-6 col-md-3">
                <label class="form-label small text-muted mb-1">Trigger after N losses</label>
                <input type="number" class="form-control form-control-sm" id="mtRecThreshold"
                       min="1" max="20" step="1" value="${S.recoveryLossesThreshold}">
              </div>
              <div class="col-6 col-md-3">
                <label class="form-label small text-muted mb-1">Recovery side</label>
                <select class="form-select form-select-sm" id="mtRecSide">
                  <option value="OVER"  ${S.recoverySide === 'OVER'  ? 'selected' : ''}>OVER</option>
                  <option value="UNDER" ${S.recoverySide === 'UNDER' ? 'selected' : ''}>UNDER</option>
                </select>
              </div>
              <div class="col-6 col-md-3">
                <label class="form-label small text-muted mb-1">Recovery barrier</label>
                <input type="number" class="form-control form-control-sm" id="mtRecBarrier"
                       min="0" max="9" step="1" value="${S.recoveryBarrier}">
              </div>
              <div class="col-6 col-md-3">
                <label class="form-label small text-muted mb-1">Recovery stake ($)</label>
                <input type="number" class="form-control form-control-sm" id="mtRecStake"
                       min="0.35" step="0.01" value="${S.recoveryStake}">
              </div>
              <div class="col-6 col-md-3">
                <label class="form-label small text-muted mb-1">Recovery trades</label>
                <input type="number" class="form-control form-control-sm" id="mtRecTrades"
                       min="1" max="10" step="1" value="${S.recoveryTrades}">
              </div>
            </div>
          </div>

          <!-- Actions -->
          <div class="d-flex gap-2 flex-wrap">
            <button class="btn btn-success" id="mtStartBtn" ${isConfigValid() ? '' : 'disabled'}>
              <i class="fas fa-play"></i> Start Session
            </button>
            <button class="btn btn-outline-warning" id="mtSweepBtn">
              <i class="fas fa-magic"></i> Sweep Barrier
            </button>
            <button class="btn btn-outline-secondary" id="mtResetBtn">
              <i class="fas fa-redo"></i> Reset
            </button>
          </div>
        </div>
      </div>`;

    wireEvents();
    startSweep();
    if (S.view) renderLive(S.view);
  }

  // ────────────────────────────────────────────────────────────
  //  Wire input events
  // ────────────────────────────────────────────────────────────
  function wireEvents() {
    $('mtSymbol').addEventListener('change', e => {
      S.symbol = e.target.value;
      S.view = null;
      renderShell();
    });

    $('mtSide').addEventListener('change', e => {
      S.side = e.target.value;
      if (S.view) renderLive(S.view);
    });

    // Barrier input — typing locks and stops sweep
    $('mtBarrier').addEventListener('input', e => {
      const raw = Number(e.target.value);
      if (!Number.isFinite(raw)) return;
      const clamped = Math.max(0, Math.min(9, Math.round(raw)));
      S.barrier = clamped;
      S.cursorPos = clamped;
      S.cursorLocked = true;
      stopSweep();
      if (S.view) renderLive(S.view);
    });

    $('mtStake').addEventListener('input', e => {
      S.stake = Number(e.target.value) || 0;
      updateStartButton();
    });
    $('mtTp').addEventListener('input', e => { S.tp = Number(e.target.value) || 0; });
    $('mtSl').addEventListener('input', e => { S.sl = Number(e.target.value) || 0; });

    // Ticks presets
    document.querySelectorAll('#mtTicksGroup button[data-ticks]').forEach(btn => {
      btn.addEventListener('click', () => {
        S.ticks = Number(btn.dataset.ticks);
        document.querySelectorAll('#mtTicksGroup button[data-ticks]').forEach(b => {
          const active = Number(b.dataset.ticks) === S.ticks;
          b.classList.toggle('btn-primary', active);
          b.classList.toggle('btn-outline-primary', !active);
        });
        const custom = $('mtTicksCustom');
        if (custom) custom.value = '';
        updateStartButton();
      });
    });

    // Ticks custom
    $('mtTicksCustom').addEventListener('input', e => {
      const v = Number(e.target.value);
      if (Number.isFinite(v) && v >= 1 && v <= 3600) {
        S.ticks = Math.round(v);
        document.querySelectorAll('#mtTicksGroup button[data-ticks]').forEach(b => {
          b.classList.remove('btn-primary');
          b.classList.add('btn-outline-primary');
        });
        updateStartButton();
      }
    });

    // Recovery toggle
    $('mtRecEnabled').addEventListener('change', e => {
      S.recoveryEnabled = e.target.checked;
      $('mtRecFields').style.display = S.recoveryEnabled ? '' : 'none';
    });
    $('mtRecThreshold').addEventListener('input', e => {
      S.recoveryLossesThreshold = Math.max(1, Number(e.target.value) || 2);
    });
    $('mtRecSide').addEventListener('change', e => { S.recoverySide = e.target.value; });
    $('mtRecBarrier').addEventListener('input', e => {
      const v = Number(e.target.value);
      if (Number.isFinite(v)) S.recoveryBarrier = Math.max(0, Math.min(9, Math.round(v)));
    });
    $('mtRecStake').addEventListener('input', e => { S.recoveryStake = Number(e.target.value) || 0; });
    $('mtRecTrades').addEventListener('input', e => {
      S.recoveryTrades = Math.max(1, Number(e.target.value) || 1);
    });

    // Actions
    $('mtStartBtn').addEventListener('click', startSession);
    $('mtSweepBtn').addEventListener('click', () => { startSweep(); });
    $('mtResetBtn').addEventListener('click', () => {
      stopSweep();
      S.cursorPos = 0;
      S.cursorDir = 1;
      S.cursorLocked = false;
      renderShell();
    });
  }

  function updateStartButton() {
    const btn = $('mtStartBtn');
    if (!btn) return;
    const ok = isConfigValid();
    btn.disabled = !ok;
    if (!ok) {
      btn.title =
        (S.side === 'OVER' && S.barrier >= 9) ? 'OVER 9 has no winning digits' :
        (S.side === 'UNDER' && S.barrier <= 0) ? 'UNDER 0 has no winning digits' :
        'Check stake / ticks / barrier';
    } else {
      btn.title = '';
    }
  }

  // ────────────────────────────────────────────────────────────
  //  Render live — histogram + labels
  // ────────────────────────────────────────────────────────────
  function renderLive(view) {
    const barsEl = $('mtDigitBars');
    const sampleEl = $('mtSampleLabel');
    const winEl = $('mtWinLabel');
    const feedEl = $('mtFeedBadge');
    if (!barsEl || !view) return;

    const freq = Array.isArray(view.digitFreq) ? view.digitFreq : new Array(10).fill(0);
    const pct = Array.isArray(view.digitFreqPct) ? view.digitFreqPct : new Array(10).fill(0);
    const total = Number(view.sampleSize) || 0;

    // Sample label
    if (sampleEl) sampleEl.textContent = total > 0 ? ` (last ${total} ticks)` : '';

    // Feed badge
    if (feedEl) {
      const age = Number(view.tickAgeMs);
      if (!Number.isFinite(age)) {
        feedEl.className = 'badge bg-secondary';
        feedEl.textContent = 'feed —';
      } else if (age < 5_000) {
        feedEl.className = 'badge bg-success';
        feedEl.textContent = 'feed live';
      } else if (age < 15_000) {
        feedEl.className = 'badge bg-warning text-dark';
        feedEl.textContent = `feed ${Math.round(age / 1000)}s ago`;
      } else {
        feedEl.className = 'badge bg-danger';
        feedEl.textContent = `feed ${Math.round(age / 1000)}s ago`;
      }
    }

    // Win label
    const winInfo = winPctFromView(view, S.side, S.barrier);
    if (winEl) {
      const invalid =
        (S.side === 'OVER' && S.barrier >= 9) ||
        (S.side === 'UNDER' && S.barrier <= 0);
      if (invalid) {
        winEl.innerHTML = `<span class="text-danger">Impossible (${S.side} ${S.barrier})</span>`;
      } else {
        const cls = winInfo.pct >= 50 ? 'text-success' : 'text-muted';
        winEl.innerHTML =
          `${S.side} ${S.barrier} → <strong class="${cls}">${winInfo.pct.toFixed(1)}%</strong>` +
          ` (${winInfo.count}/${winInfo.total})`;
      }
    }

    // Histogram
    const winning = winningDigits(S.side, S.barrier);
    const maxPct = Math.max(...pct, 1);
    const isLocked = S.cursorLocked;
    const cursorPos = isLocked ? S.barrier : S.cursorPos;

    let html = '';
    for (let d = 0; d < 10; d++) {
      const count = freq[d] || 0;
      const p = pct[d] || 0;
      const isWin = winning.has(d);
      const isCursor = cursorPos === d;
      const bg = isWin ? '#00b894' : '#adb5bd';
      const opacity = isWin ? '1' : '0.55';
      const border = isLocked
        ? (isCursor ? '3px solid #0984e3' : '1px solid #dee2e6')
        : (isCursor ? '3px dashed #e17055' : '1px solid #dee2e6');
      const heightPct = Math.max(8, (p / maxPct) * 100);
      const labelBg = isCursor
        ? (isLocked ? '#0984e3' : '#e17055')
        : 'transparent';
      const labelColor = isCursor ? '#fff' : '#212529';

      html += `
        <div class="mt-digit-col" data-digit="${d}"
             style="flex:1; display:flex; flex-direction:column; align-items:center;
                    cursor:pointer; min-width:0;">
          <div style="font-size:0.68rem; color:#6c757d;">${p.toFixed(1)}%</div>
          <div style="flex:1; width:100%; display:flex; align-items:flex-end; min-height:60px;">
            <div style="width:100%; height:${heightPct}%; background:${bg}; opacity:${opacity};
                        border-radius:3px 3px 0 0; border:${border};
                        transition:height 0.25s ease, border 0.15s;"></div>
          </div>
          <div style="font-weight:700; font-size:0.9rem; padding:4px 0; width:100%;
                      text-align:center; background:${labelBg}; color:${labelColor};
                      border-radius:4px; transition:background 0.15s, color 0.15s;">${d}</div>
          <div style="font-size:0.62rem; color:#adb5bd;">${count}</div>
        </div>`;
    }
    barsEl.innerHTML = html;

    barsEl.querySelectorAll('.mt-digit-col').forEach(el => {
      el.addEventListener('click', () => {
        const d = Number(el.dataset.digit);
        S.barrier = d;
        S.cursorPos = d;
        S.cursorLocked = true;
        stopSweep();
        const inp = $('mtBarrier');
        if (inp) inp.value = d;
        renderLive(S.view);
        updateStartButton();
      });
    });
  }

  // ────────────────────────────────────────────────────────────
  //  Start session
  // ────────────────────────────────────────────────────────────
  async function startSession() {
    if (S.starting) return;
    if (!isConfigValid()) {
      window._liveToast?.('Invalid config — check side/barrier/stake/ticks', 'warn');
      return;
    }

    const body = {
      // base trade
      symbol: S.symbol,
      side: S.side,
      barrier: S.barrier,
      stake: S.stake,
      durationTicks: S.ticks,

      // recovery
      recoveryEnabled: !!S.recoveryEnabled,
      recoveryLossesThreshold: S.recoveryLossesThreshold,
      recoveryStake: S.recoveryStake,
      recoveryBarrier: S.recoveryBarrier,
      recoverySide: S.recoverySide,
      recoveryTrades: S.recoveryTrades,

      // risk
      botTakeProfit: S.tp,
      botStopLoss: S.sl,
      maxStake: S.maxStake,

      // explicitly disable other subsystems
      flipEnabled: false,
      shadowWinsRequired: 0,
      shadowObservational: false,
      compoundEnabled: false,
    };

    const btn = $('mtStartBtn');
    S.starting = true;
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Starting…';
    }

    try {
      const res = await fetch('/api/bots/threshold_switch_recovery/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (data.success) {
        window._liveToast?.(
          `Session started · ${S.side} ${S.barrier} @ $${S.stake.toFixed(2)} (${S.ticks}t)` +
          (S.recoveryEnabled ? ` · recovery ${S.recoverySide} ${S.recoveryBarrier} @ $${S.recoveryStake}` : ''),
          'success'
        );
        if (typeof window.onBotEvent === 'function') window.onBotEvent();
      } else {
        window._liveToast?.('Start failed: ' + (data.error || 'unknown'), 'error');
      }
    } catch (err) {
      window._liveToast?.('Start failed: ' + err.message, 'error');
    } finally {
      S.starting = false;
      if (btn) {
        btn.disabled = !isConfigValid();
        btn.innerHTML = '<i class="fas fa-play"></i> Start Session';
      }
    }
  }

  // ────────────────────────────────────────────────────────────
  //  Mount — inject #mtRoot into #manualTradeContainer
  // ────────────────────────────────────────────────────────────
  function mount() {
    const target = document.getElementById('manualTradeContainer');
    if (!target) return;
    let root = document.getElementById('mtRoot');
    if (!root) {
      root = document.createElement('div');
      root.id = 'mtRoot';
      target.appendChild(root);
    }
    renderShell();
  }

  document.addEventListener('DOMContentLoaded', () => {
    // Try mount immediately (in case the container already exists)
    setTimeout(mount, 250);

    // Re-mount when section-bots becomes visible
    const section = document.getElementById('section-bots');
    if (section && typeof MutationObserver !== 'undefined') {
      const obs = new MutationObserver(() => {
        if (!document.getElementById('mtRoot')) mount();
      });
      obs.observe(section, { attributes: true, attributeFilter: ['style', 'class'] });
    }
  });

  // Expose for debugging
  window.manualTrade = { mount, state: S };
})();
