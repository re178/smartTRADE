// public/js/bots.js
// Bot catalog, config form, running list, run receipts.
// Event-driven (via window.onBotEvent from live.js) + 8s polling fallback.
// Includes EXPORT and CLEAR functionality for recent runs.
//
// v3 changes:
//   • Boolean config fields render as checkboxes, not text inputs.
//   • Flip-related fields grouped visually with a section header.
//   • Checkbox state submitted as real booleans on Start.
//   • Running-bot cards show current flip state (NORMAL / FLIPPED).
//
// [FIX-SHADOW-UI] Shadow trading display — grouped config section, running
//   card detail line, sequence badges, gate-at-entry column in runs table.
//
// [FIX-COMPOUND-UI] Compound stake — grouped config section, status line
//   with growth/reset counters, progress bar toward reset.
//
// [FIX-SHADOW-PHASE-UI] Real-shadow-phase display.
//
// [FIX-FORCE-REAL-UI] Manual "Force Real" button on gated-shadow cards.
//
// [FEATURE-TICKS-UI] durationTicks field rendered as a button-group
//   widget (1t / 2t / 3t / 5t / 10t + custom). Submitted identically
//   under name="durationTicks" so server-side code is unchanged.
//
// [FEATURE-RECOVERY-UI] Threshold Switch Recovery config section,
//   running-card status line, and "Rec" column in the runs table.
//   Sub-fields collapse when recoveryEnabled is unchecked.
//
// [FEATURE-ADAPTIVE-UI] Adaptive Observation Cycle config section and
//   running-card phase badge. Applies to the 9 adaptive Over/Under bots
//   (assetClass synthetic_digit). Sub-fields are always visible because
//   adaptiveDefaultStreakThreshold is used in both ON and OFF modes.
//   Phase badge on the running card is derived from inst.lastReason, so
//   no runner changes are required to surface it. Sub-field descriptions
//   are inline in the section header.

'use strict';

(function () {
  let _bots = [];
  let _selectedBot = null;
  let _running = [];

  // Fields grouped under their own section headers in the start form
  const FLIP_FIELDS = ['flipEnabled', 'flipBelowPct', 'flipMinTrades', 'flipStableTrades'];
  const SHADOW_FIELDS = ['shadowWinsRequired', 'shadowObservational', 'shadowStake'];
  const COMPOUND_FIELDS = [
    'compoundEnabled',
    'compoundMaxStake',
    'compoundStartAfterWins',
    'compoundGrowthRatePct',
    'compoundStopAfterWins',
    'compoundResetAfterWins',
  ];
  const TICKS_FIELDS = ['durationTicks'];
  const RECOVERY_FIELDS = [
    'recoveryEnabled',
    'recoveryLossesThreshold',
    'recoveryStake',
    'recoveryBarrier',
    'recoverySide',
    'recoveryTrades',
  ];
  const ADAPTIVE_FIELDS = [
    'adaptiveEnabled',
    'adaptivePhaseDurationMs',
    'adaptiveDefaultStreakThreshold',
    'adaptiveMaxConsecutiveLosses',
    'adaptiveRecoveryCooldownMs',
  ];

  const TICK_PRESETS = [1, 2, 3, 5, 10];

  // ============================================================
  // 1. FETCHERS
  // ============================================================

  async function fetchBots() {
    const container = document.getElementById('botListContainer');
    if (container) container.innerHTML = '<p class="text-muted">Loading bots...</p>';
    console.log('[Bots] Fetching /api/bots...');
    try {
      const res = await fetch('/api/bots');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      _bots = await res.json();
      if (!Array.isArray(_bots)) throw new Error('Expected array from /api/bots');
      console.log('[Bots] ✓ Loaded ' + _bots.length + ' bots');
      renderBotList();
    } catch (err) {
      if (container) container.innerHTML = `<div class="alert alert-danger m-3">Error loading bots: ${err.message}</div>`;
      console.error('[Bots] fetch failed:', err);
    }
  }

  async function fetchRunning() {
    try {
      const res = await fetch('/api/bots/running');
      if (!res.ok) return;
      _running = await res.json();
      if (!Array.isArray(_running)) _running = [];
      renderRunningBots();
      const el = document.getElementById('runningBotCount');
      if (el) el.textContent = _running.length;
    } catch (err) {
      console.warn('[Bots] running failed:', err.message);
    }
  }

  async function fetchRuns() {
    if (_bots.length === 0) return;
    try {
      const all = [];
      for (const bot of _bots) {
        try {
          const runs = await (await fetch(`/api/bots/${bot.id}/runs?limit=10`)).json();
          if (Array.isArray(runs)) all.push(...runs);
        } catch (_) {}
      }
      all.sort((a, b) => new Date(b.openedAt) - new Date(a.openedAt));
      renderRuns(all.slice(0, 50));
    } catch (err) {
      console.warn('[Bots] runs failed:', err.message);
    }
  }

  // ============================================================
  // 2. RENDERERS
  // ============================================================

  function renderBotList() {
    const container = document.getElementById('botListContainer');
    if (!container) return;
    if (_bots.length === 0) { container.innerHTML = '<p class="text-muted">No bots available</p>'; return; }

    const groups = {
      fx: { label: 'FX Multiplier Bots', color: '#1a73e8', bots: [] },
      synthetic_digit: { label: 'Synthetic Digit Bots (Adaptive Over/Under · 9 barriers)', color: '#9333ea', bots: [] },
      synthetic_binary: { label: 'Synthetic Rise/Fall & Volatility Bots', color: '#d97706', bots: [] },
    };
    for (const b of _bots) if (groups[b.assetClass]) groups[b.assetClass].bots.push(b);

    container.innerHTML = Object.entries(groups).map(([key, group]) => {
      if (group.bots.length === 0) return '';
      return `<div class="mb-4">
        <h6 style="color:${group.color}; border-bottom:2px solid ${group.color}; padding-bottom:6px;">
          ${group.label} <span class="badge bg-secondary">${group.bots.length}</span>
        </h6>
        <div class="row g-2">
          ${group.bots.map(bot => `
            <div class="col-md-6 col-lg-4">
              <div class="card h-100" style="border-left:3px solid ${group.color};">
                <div class="card-body p-3">
                  <h6 class="mb-1">${bot.name}</h6>
                  <p class="small text-muted mb-2" style="min-height:2.5em;">${bot.description}</p>
                  <button class="btn btn-sm btn-primary w-100" data-bot="${bot.id}">
                    <i class="fas fa-play"></i> Configure & Start
                  </button>
                </div>
              </div>
            </div>
          `).join('')}
        </div>
      </div>`;
    }).join('');

    container.querySelectorAll('button[data-bot]').forEach(btn => {
      btn.addEventListener('click', () => selectBot(btn.dataset.bot));
    });
  }

  function buildField(key, val, extras) {
    // [FEATURE-TICKS-UI] Special renderer for durationTicks
    if (key === 'durationTicks') return buildTicksField(val);

    const extrasAttr = extras
      ? Object.entries(extras).map(([k, v]) => `${k}="${v}"`).join(' ')
      : '';

    if (typeof val === 'boolean') {
      const id = `botfield_${key}`;
      return `<div class="col-6 col-md-4">
        <div class="form-check mt-3">
          <input class="form-check-input" type="checkbox" name="${key}" id="${id}" ${val ? 'checked' : ''}>
          <label class="form-check-label small" for="${id}">${key}</label>
        </div>
      </div>`;
    }
    if (typeof val === 'number') {
      return `<div class="col-6 col-md-4">
        <label class="form-label small text-muted mb-1">${key}</label>
        <input class="form-control form-control-sm" name="${key}" value="${val}" type="number" step="any" ${extrasAttr} />
      </div>`;
    }
    return `<div class="col-6 col-md-4">
      <label class="form-label small text-muted mb-1">${key}</label>
      <input class="form-control form-control-sm" name="${key}" value="${val}" type="text" ${extrasAttr} />
    </div>`;
  }

  // [FEATURE-TICKS-UI] Button-group widget, submits under name="durationTicks"
  function buildTicksField(val) {
    const cur = Number(val) || 5;
    const isPreset = TICK_PRESETS.indexOf(cur) >= 0;
    const buttons = TICK_PRESETS.map(t => {
      const active = t === cur ? 'btn-primary' : 'btn-outline-primary';
      return `<button type="button" class="btn btn-sm ${active}" data-ticks-value="${t}">${t}t</button>`;
    }).join('');
    return `<div class="col-12 col-md-6">
      <label class="form-label small text-muted mb-1">
        <i class="fas fa-clock me-1"></i>Ticks (duration)
      </label>
      <div class="d-flex gap-2 align-items-center">
        <div class="btn-group btn-group-sm" data-ticks-group="durationTicks">${buttons}</div>
        <input class="form-control form-control-sm" name="durationTicks" type="number"
               min="1" max="3600" step="1" value="${cur}" style="max-width:80px;"
               title="Custom tick duration">
        <span class="small text-muted">t</span>
      </div>
    </div>`;
  }

  function selectBot(botId) {
    _selectedBot = _bots.find(b => b.id === botId);
    if (!_selectedBot) { alert('Bot not found'); return; }

    const form = document.getElementById('botStartForm');
    const name = document.getElementById('botStartName');
    const fields = document.getElementById('botConfigFields');

    if (name) name.textContent = `${_selectedBot.name} (${_selectedBot.assetClass})`;

    if (fields) {
      const cfg = _selectedBot.defaultConfig || {};
      const compoundEntries = [];
      const shadowEntries = [];
      const flipEntries = [];
      const ticksEntries = [];
      const recoveryEntries = [];
      const adaptiveEntries = [];
      const mainEntries = [];
      for (const [key, val] of Object.entries(cfg)) {
        if (val === null || val === undefined) continue;
        if (COMPOUND_FIELDS.indexOf(key) >= 0) compoundEntries.push([key, val]);
        else if (SHADOW_FIELDS.indexOf(key) >= 0) shadowEntries.push([key, val]);
        else if (FLIP_FIELDS.indexOf(key) >= 0) flipEntries.push([key, val]);
        else if (TICKS_FIELDS.indexOf(key) >= 0) ticksEntries.push([key, val]);
        else if (RECOVERY_FIELDS.indexOf(key) >= 0) recoveryEntries.push([key, val]);
        else if (ADAPTIVE_FIELDS.indexOf(key) >= 0) adaptiveEntries.push([key, val]);
        else mainEntries.push([key, val]);
      }

      let html = '';

      // ── Ticks widget first (most prominent) ──
      if (ticksEntries.length > 0) {
        html += ticksEntries.map(([key, val]) => buildField(key, val)).join('');
      }

      // ── Main fields ──
      html += mainEntries.map(([key, val]) => buildField(key, val)).join('');

      // ── Recovery group ──
      if (recoveryEntries.length > 0) {
        html += `<div class="col-12 mt-3 mb-1">
          <hr class="mt-1 mb-2"/>
          <div class="small fw-bold text-uppercase text-muted" style="letter-spacing:0.05em;">
            <i class="fas fa-redo me-1"></i> Threshold Switch Recovery
          </div>
          <div class="small text-muted mb-2">
            After <strong>N consecutive losses</strong>, switches to an alternate side + barrier + stake
            for a fixed number of trades, then resets to base. Off by default.
            <br><em>⚠️ Mutually exclusive with compound stake — enabling both will refuse to start.</em>
          </div>
        </div>`;

        // recoveryEnabled checkbox first
        const enabledEntry = recoveryEntries.find(([k]) => k === 'recoveryEnabled');
        const subEntries = recoveryEntries.filter(([k]) => k !== 'recoveryEnabled');
        const enabledVal = enabledEntry ? enabledEntry[1] : false;
        const subId = `recoverySubFields_${_selectedBot.id}`;

        html += `<div class="col-6 col-md-4">
          <div class="form-check mt-3">
            <input class="form-check-input" type="checkbox" name="recoveryEnabled"
                   id="botfield_recoveryEnabled" ${enabledVal ? 'checked' : ''}>
            <label class="form-check-label small" for="botfield_recoveryEnabled">recoveryEnabled</label>
          </div>
        </div>`;

        html += `<div class="col-12 mt-2" id="${subId}" style="${enabledVal ? '' : 'display:none;'}">
          <div class="row g-2">
            ${subEntries.map(([key, val]) => {
              let extras = null;
              if (key === 'recoveryLossesThreshold') extras = { min: 1, max: 20, step: 1 };
              if (key === 'recoveryStake') extras = { min: 0.01, step: 0.01 };
              if (key === 'recoveryBarrier') extras = { min: 0, max: 9, step: 1 };
              if (key === 'recoveryTrades') extras = { min: 1, max: 10, step: 1 };
              return buildField(key, val, extras);
            }).join('')}
          </div>
        </div>`;
      }

      // ── [FEATURE-ADAPTIVE-UI] Adaptive Observation Cycle group ──
      if (adaptiveEntries.length > 0) {
        html += `<div class="col-12 mt-3 mb-1">
          <hr class="mt-1 mb-2"/>
          <div class="small fw-bold text-uppercase text-muted" style="letter-spacing:0.05em;">
            <i class="fas fa-brain me-1"></i> Adaptive Observation Cycle
          </div>
          <div class="small text-muted mb-2">
            <strong>adaptiveEnabled = OFF</strong> → trade immediately on the fixed threshold (<code>adaptiveDefaultStreakThreshold</code>).<br>
            <strong>adaptiveEnabled = ON</strong> → OBSERVE for <code>adaptivePhaseDurationMs</code>, learn a run-length threshold, TRADE for the same duration, then REASSESS. Cycle repeats.
            <br>Recovery is bot-local: on loss, entry pauses for <code>adaptiveRecoveryCooldownMs</code>, then re-entry requires <strong>1.5× the learned threshold</strong>. No stake escalation. Hard-stops after <code>adaptiveMaxConsecutiveLosses</code> consecutive losses — manual restart required.
            <br><em>Time values are in milliseconds: 60000 = 60s, 30000 = 30s.</em>
          </div>
        </div>`;

        const enabledEntry = adaptiveEntries.find(([k]) => k === 'adaptiveEnabled');
        const subEntries = adaptiveEntries.filter(([k]) => k !== 'adaptiveEnabled');
        const enabledVal = enabledEntry ? enabledEntry[1] : false;

        html += `<div class="col-12 col-md-4 mt-2">
          <div class="form-check form-switch">
            <input class="form-check-input" type="checkbox" role="switch" name="adaptiveEnabled"
                   id="botfield_adaptiveEnabled" ${enabledVal ? 'checked' : ''}>
            <label class="form-check-label small fw-bold" for="botfield_adaptiveEnabled">
              <i class="fas fa-brain me-1"></i>adaptiveEnabled
            </label>
          </div>
        </div>`;

        html += subEntries.map(([key, val]) => {
          let extras = null;
          if (key === 'adaptivePhaseDurationMs') {
            extras = { min: 5000, max: 3600000, step: 1000, title: 'Observation/trading phase in ms (60000 = 60s)' };
          } else if (key === 'adaptiveDefaultStreakThreshold') {
            extras = { min: 2, max: 8, step: 1, title: 'Fixed-mode threshold; also the initial threshold before the first learn completes' };
          } else if (key === 'adaptiveMaxConsecutiveLosses') {
            extras = { min: 1, max: 20, step: 1, title: 'Suspend after this many consecutive losses. Manual restart required to resume.' };
          } else if (key === 'adaptiveRecoveryCooldownMs') {
            extras = { min: 0, max: 600000, step: 1000, title: 'Cooldown after a loss before re-entry is allowed (ms)' };
          }
          return buildField(key, val, extras);
        }).join('');
      }

      // ── Compound group ──
      if (compoundEntries.length > 0) {
        html += `<div class="col-12 mt-3 mb-1">
          <hr class="mt-1 mb-2"/>
          <div class="small fw-bold text-uppercase text-muted" style="letter-spacing:0.05em;">
            <i class="fas fa-chart-line me-1"></i> Compound Stake (synthetic & volatility bots)
          </div>
          <div class="small text-muted mb-2">
            Grows stake on consecutive wins, resets periodically. Base = the <code>stake</code> field above.
            <br><strong>Off by default.</strong> Applies only when <code>compoundEnabled</code> is checked.
            Restarts of the bot reset the counter and current stake back to base.
            <br><em>⚠️ Mutually exclusive with recovery — both override stake on win/loss.</em>
          </div>
        </div>`;
        for (const [key, val] of compoundEntries) {
          const extras = { min: 0, step: 'any' };
          if (key === 'compoundGrowthRatePct') { extras.min = 0; extras.max = 100; extras.step = 1; }
          if (key === 'compoundMaxStake') { extras.min = 0.01; extras.step = 0.01; }
          if (key === 'compoundStartAfterWins' || key === 'compoundStopAfterWins' || key === 'compoundResetAfterWins') {
            extras.min = 0; extras.step = 1;
          }
          html += buildField(key, val, extras);
        }
      }

      // ── Shadow group ──
      if (shadowEntries.length > 0) {
        html += `<div class="col-12 mt-3 mb-1">
          <hr class="mt-1 mb-2"/>
          <div class="small fw-bold text-uppercase text-muted" style="letter-spacing:0.05em;">
            <i class="fas fa-user-secret me-1"></i> Shadow Trading (real-money validation phase)
          </div>
          <div class="small text-muted mb-2">
            <strong>shadowWinsRequired &gt; 0</strong> → GATED: first N fires place real trades at <code>shadowStake</code> (e.g. $0.35).
            After N consecutive shadow-phase wins, fires real trades at <code>stake</code> until a real loss.<br>
            <strong>wins=0 + shadowObservational=true</strong> → OBSERVATIONAL: fires real immediately, mirrors outcome for shadow stats.<br>
            <strong>wins=0 + obs=false</strong> → OFF: no shadow.
            <br><em>⚠️ Gated shadow costs real money — only profitable on bots with payout &gt; 2× (MATCH/DIFF, OVER/UNDER, TOUCH, VANILLA, TURBO, ACCU).</em>
          </div>
        </div>`;
        html += shadowEntries.map(([key, val]) => {
          let extras = null;
          if (key === 'shadowWinsRequired') extras = { min: 0, max: 10, step: 1 };
          if (key === 'shadowStake') extras = { min: 0.01, step: 0.01 };
          return buildField(key, val, extras);
        }).join('');
      }

      // ── Flip group ──
      if (flipEntries.length > 0) {
        html += `<div class="col-12 mt-3 mb-1">
          <hr class="mt-1 mb-2"/>
          <div class="small fw-bold text-uppercase text-muted" style="letter-spacing:0.05em;">
            <i class="fas fa-exchange-alt me-1"></i> Adaptive Flip (bot reverses entry direction if losing)
          </div>
          <div class="small text-muted mb-2">
            Enabled: flips when normal-phase win rate drops below threshold.
            Unflips when flipped-phase PnL goes negative.
          </div>
        </div>`;
        html += flipEntries.map(([key, val]) => buildField(key, val)).join('');
      }

      fields.innerHTML = html;

      // ── [FEATURE-TICKS-UI] Wire tick buttons ──
      const tickInput = fields.querySelector('input[name="durationTicks"]');
      if (tickInput) {
        const btnGroup = fields.querySelector('[data-ticks-group="durationTicks"]');
        if (btnGroup) {
          btnGroup.querySelectorAll('button[data-ticks-value]').forEach(btn => {
            btn.addEventListener('click', () => {
              tickInput.value = btn.dataset.ticksValue;
              btnGroup.querySelectorAll('button[data-ticks-value]').forEach(b => {
                b.classList.remove('btn-primary');
                b.classList.add('btn-outline-primary');
              });
              btn.classList.remove('btn-outline-primary');
              btn.classList.add('btn-primary');
            });
          });
          // sync active state when user types a custom value
          tickInput.addEventListener('input', () => {
            const v = Number(tickInput.value);
            btnGroup.querySelectorAll('button[data-ticks-value]').forEach(b => {
              const match = Number(b.dataset.ticksValue) === v;
              b.classList.toggle('btn-primary', match);
              b.classList.toggle('btn-outline-primary', !match);
            });
          });
        }
      }

      // ── [FEATURE-RECOVERY-UI] Wire recoveryEnabled toggle ──
      const recEnabledCheckbox = fields.querySelector('input[name="recoveryEnabled"]');
      if (recEnabledCheckbox) {
        const subId = `recoverySubFields_${_selectedBot.id}`;
        const subFields = document.getElementById(subId);
        if (subFields) {
          const toggle = () => {
            subFields.style.display = recEnabledCheckbox.checked ? '' : 'none';
          };
          recEnabledCheckbox.addEventListener('change', toggle);
          toggle();
        }
      }

      // [FEATURE-ADAPTIVE-UI] No toggle for adaptive sub-fields — all are
      // always visible because adaptiveDefaultStreakThreshold is used in
      // both ON and OFF modes.
    }

    if (form) { form.style.display = 'block'; form.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
  }

  // ─────────────────────────────────────────────────────────────
  //  Helpers
  // ─────────────────────────────────────────────────────────────
  function hasShadow(inst) {
    return !!(inst && inst.shadow && inst.shadow.enabled);
  }

  function hasCompound(inst) {
    return !!(inst && inst.compound && inst.compound.enabled);
  }

  function hasRecovery(inst) {
    return !!(inst && inst.recovery && inst.recovery.enabled);
  }

  // [FIX-SHADOW-PHASE-UI] Resolve the stake that the NEXT fire will use.
  // Recovery takes precedence over compound when both would be active
  // (mutually exclusive at start, but defensive).
  function nextFireStake(inst) {
    const shadow = inst.shadow;
    const compound = inst.compound;
    const recovery = inst.recovery;
    const cfg = inst.config || {};

    let realStake;
    if (recovery && recovery.enabled && recovery.inRecovery) {
      realStake = Number(recovery.currentStake);
    } else if (compound && compound.enabled) {
      realStake = Number(compound.currentStake);
    } else {
      realStake = Number(cfg.stake) || 1;
    }

    if (!shadow || shadow.mode !== 'gated') return realStake;
    if (shadow.shadowRequired && (shadow.consecutiveShadowWins || 0) < (shadow.currentGate || 0)) {
      return Number(cfg.shadowStake) || 0.35;
    }
    return realStake;
  }

  // ─────────────────────────────────────────────────────────────
  //  Shadow rendering — state-aware (unchanged)
  // ─────────────────────────────────────────────────────────────
  function renderShadowBlock(inst) {
    if (!hasShadow(inst)) return { badge: '', detail: '', sequence: '', progress: '' };

    const shadow = inst.shadow;
    const stats = shadow.stats || { wins: 0, losses: 0, total: 0, winRate: 0 };
    const gate = Number(shadow.currentGate) || 0;
    const wins = Number(shadow.consecutiveShadowWins) || 0;
    const shadowStake = Number(inst.config && inst.config.shadowStake) || 0.35;
    const realStake = nextFireStake(inst);

    // Observational mode — unchanged rendering
    if (shadow.mode === 'observational') {
      const badge = `<span class="badge bg-secondary ms-1" title="Observing real outcomes without gating">OBS</span>`;
      const detail = `<div class="small text-muted mt-1" style="font-size:0.72rem;">
        <i class="fas fa-user-secret me-1"></i>Observational · ${stats.wins}W/${stats.losses}L shadows (${(stats.winRate * 100).toFixed(0)}%)
      </div>`;
      const seq = renderSequence(shadow.sequence);
      return { badge, detail, sequence: seq, progress: '' };
    }

    // Gated mode — three sub-states
    const gateMet = gate > 0 && wins >= gate;

    // State A: post-win real mode
    if (shadow.shadowRequired === false) {
      const badge = `<span class="badge bg-success ms-1" title="Real wins continue directly; only a real loss triggers re-shadow">REAL</span>`;
      const detail = `<div class="small text-success mt-1" style="font-size:0.72rem;">
        <i class="fas fa-rocket me-1"></i>Real mode · next fire <strong>$${realStake.toFixed(2)}</strong> · real loss triggers re-shadow
        ${stats.total > 0 ? ` · ${stats.wins}W/${stats.losses}L shadows` : ''}
      </div>`;
      return { badge, detail, sequence: renderSequence(shadow.sequence), progress: '' };
    }

    // State B: gate met
    if (gateMet) {
      const badge = `<span class="badge bg-success ms-1" title="Gate met — next fire is a real trade">GATE MET</span>`;
      const detail = `<div class="small text-success mt-1" style="font-size:0.72rem;">
        <i class="fas fa-check-circle me-1"></i>${wins}/${gate} shadow wins · next fire <strong>REAL $${realStake.toFixed(2)}</strong>
      </div>`;
      const progress = renderProgressBar(wins, gate, true);
      return { badge, detail, sequence: renderSequence(shadow.sequence), progress };
    }

    // State C: accumulating shadow wins
    const badge = `<span class="badge bg-warning text-dark ms-1" title="Accumulating shadow-phase wins">SHADOW ${wins}/${gate}</span>`;
    const detail = `<div class="small text-warning mt-1" style="font-size:0.72rem;">
      <i class="fas fa-user-secret me-1"></i>Shadow phase · <strong>${wins}/${gate}</strong> wins · next fire <strong>$${shadowStake.toFixed(2)}</strong>
      ${stats.total > 0 ? ` · ${stats.wins}W/${stats.losses}L total` : ''}
    </div>`;
    const progress = renderProgressBar(wins, gate, false);
    return { badge, detail, sequence: renderSequence(shadow.sequence), progress };
  }

  function renderSequence(sequence) {
    if (!Array.isArray(sequence) || sequence.length === 0) return '';
    const badges = sequence.slice(-10).map(o => {
      const cls = o === 'W' ? 'bg-success' : 'bg-danger';
      return `<span class="badge ${cls}" style="font-size:0.6em; padding:2px 5px;">${o}</span>`;
    }).join(' ');
    return `<div class="mt-1" style="font-size:0.7rem;" title="Last ${Math.min(sequence.length, 10)} shadow outcomes (oldest → newest)">
      <span class="text-muted">Sequence:</span> ${badges}
    </div>`;
  }

  function renderProgressBar(wins, gate, met) {
    if (gate <= 0) return '';
    const pct = Math.min(100, (wins / gate) * 100);
    const barColor = met ? '#00b894' : (pct >= 66 ? '#f39c12' : '#eab308');
    return `<div class="mt-1" title="${wins} of ${gate} consecutive shadow wins">
      <div style="height:4px; background:#e9edf2; border-radius:2px; overflow:hidden;">
        <div style="height:100%; width:${pct.toFixed(1)}%; background:${barColor}; transition:width 0.3s ease;"></div>
      </div>
    </div>`;
  }

  // ─────────────────────────────────────────────────────────────
  //  Compound rendering
  // ─────────────────────────────────────────────────────────────
  function renderCompoundBlock(inst) {
    if (!hasCompound(inst)) return { detail: '', progress: '' };

    const compound = inst.compound;
    const base = Number(compound.baseStake) || 0;
    const cur = Number(compound.currentStake) || 0;
    const max = Number(compound.maxStake) || 0;
    const wins = Number(compound.winsSinceReset) || 0;
    const resetAfter = Number(compound.resetAfterWins) || 0;
    const grows = Number(compound.growthCount) || 0;
    const resets = Number(compound.resetCount) || 0;

    const stakePart = (cur > base + 0.001)
      ? `stake <strong>$${base.toFixed(2)} → $${cur.toFixed(2)}</strong>`
      : `stake <strong>$${cur.toFixed(2)}</strong>`;
    const winsPart = resetAfter > 0 ? `${wins}/${resetAfter} wins` : `${wins}W`;

    const countParts = [];
    if (grows > 0) countParts.push(`${grows}↑`);
    if (resets > 0) countParts.push(`${resets}↺`);
    const countStr = countParts.length > 0 ? ` · ${countParts.join(' ')}` : '';

    const detail = `<div class="small text-success mt-1" style="font-size:0.72rem;">
      <i class="fas fa-chart-line me-1"></i>${stakePart} · ${winsPart} · max $${max}${countStr}
    </div>`;

    let progress = '';
    if (resetAfter > 0) {
      const pct = Math.min(100, (wins / resetAfter) * 100);
      const barColor = pct >= 100 ? '#e74c5e' : (pct >= 75 ? '#f39c12' : '#00b894');
      progress = `<div class="mt-1" title="${wins} of ${resetAfter} wins until stake resets to base">
        <div style="height:4px; background:#e9edf2; border-radius:2px; overflow:hidden;">
          <div style="height:100%; width:${pct.toFixed(1)}%; background:${barColor}; transition:width 0.3s ease;"></div>
        </div>
      </div>`;
    }

    return { detail, progress };
  }

  // ─────────────────────────────────────────────────────────────
  //  [FEATURE-RECOVERY-UI] Recovery rendering
  // ─────────────────────────────────────────────────────────────
  function renderRecoveryBlock(inst) {
    if (!hasRecovery(inst)) return { detail: '' };

    const r = inst.recovery;
    const threshold = Number(r.threshold) || 0;
    const maxTrades = Number(r.maxTrades) || 1;
    const lossCount = Number(r.lossCount) || 0;
    const inRecovery = !!r.inRecovery;
    const tradesInRecovery = Number(r.tradesInRecovery) || 0;
    const triggerCount = Number(r.triggerCount) || 0;
    const lossCountBefore = Number(r.lossCountBefore) || 0;
    const curStake = Number(r.currentStake) || 0;
    const curBarrier = r.currentBarrier;
    const curSide = r.currentSide;

    if (inRecovery) {
      const step = tradesInRecovery + 1;
      const detail = `<div class="small mt-1" style="font-size:0.72rem; color:#d97706;">
        <i class="fas fa-redo me-1"></i>
        <strong>RECOVERY ${step}/${maxTrades}</strong> ·
        <strong>${curSide} ${curBarrier}</strong> @ <strong>$${curStake.toFixed(2)}</strong> ·
        triggered ${triggerCount}×${lossCountBefore > 0 ? ` · ${lossCountBefore}L before switch` : ''}
      </div>`;
      return { detail };
    }

    const remaining = Math.max(0, threshold - lossCount);
    const triggeredNote = triggerCount > 0 ? ` · ${triggerCount}× triggered` : '';
    const detail = `<div class="small mt-1" style="font-size:0.72rem; color:#6b7280;">
      <i class="fas fa-shield-halved me-1"></i>
      Recovery armed · ${lossCount}/${threshold} losses → ${remaining} to switch${triggeredNote}
    </div>`;
    return { detail };
  }

  // ─────────────────────────────────────────────────────────────
  //  [FEATURE-ADAPTIVE-UI] Adaptive rendering
  //
  //  Reads inst.lastReason (already populated by runner) and maps the
  //  common phase markers to a colored badge. Also produces a short
  //  detail line for the current phase. No runner changes required.
  // ─────────────────────────────────────────────────────────────
  function renderAdaptiveBlock(inst) {
    const cfg = (inst && inst.config) || {};
    if (cfg.adaptiveEnabled !== true) return { badge: '', detail: '' };

    const reason = String((inst && inst.lastReason) || '');
    let badgeText = 'ADAPTIVE';
    let badgeCls = 'bg-info text-dark';
    let detailText = reason;
    let title = 'Adaptive Over/Under bot';

    if (reason.indexOf('observing') >= 0) {
      badgeText = 'OBSERVING';
      badgeCls = 'bg-warning text-dark';
      title = 'Observation phase — learning entry threshold';
    } else if (reason.indexOf('reassess') >= 0 || reason.indexOf('REASSESS') >= 0) {
      badgeText = 'REASSESS';
      badgeCls = 'bg-secondary';
      title = 'Re-entering observation phase';
    } else if (reason.indexOf('suspended') >= 0) {
      badgeText = 'SUSPENDED';
      badgeCls = 'bg-danger';
      title = 'Hard-stop — too many consecutive losses. Manual restart required.';
    } else if (reason.indexOf('RECOVERY') >= 0 || reason.indexOf('recovery cooldown') >= 0) {
      badgeText = 'RECOVERY';
      badgeCls = 'bg-warning text-dark';
      title = 'Recovery mode — stricter threshold, entry cooldown active';
    } else if (reason.indexOf('losing streak') >= 0 || reason.indexOf('TRADE PLACED') >= 0 || reason.indexOf('observation complete') >= 0) {
      badgeText = 'TRADING';
      badgeCls = 'bg-success';
      title = 'Trading phase — watching for the entry threshold';
    }

    const badge = `<span class="badge ${badgeCls} ms-1" title="${title}">${badgeText}</span>`;
    const detail = detailText
      ? `<div class="small mt-1" style="font-size:0.72rem; color:#6b7280;">
           <i class="fas fa-brain me-1"></i>${detailText}
         </div>`
      : '';
    return { badge, detail };
  }

  // ─────────────────────────────────────────────────────────────
  //  Running bot card
  // ─────────────────────────────────────────────────────────────
  function renderRunningBots() {
    const container = document.getElementById('runningBotsContainer');
    if (!container) return;
    if (_running.length === 0) { container.innerHTML = '<p class="text-muted p-3">No bots running.</p>'; return; }

    container.innerHTML = _running.map(inst => {
      const s = inst.stats || { runs: 0, entries: 0, wins: 0, losses: 0, pnl: 0, peakPnl: 0 };
      const pnlClass = s.pnl >= 0 ? 'text-success' : 'text-danger';
      const cfg = inst.config || {};
      const tp = Number(cfg.botTakeProfit) || 0;
      const sl = Math.abs(Number(cfg.botStopLoss) || 0);
      const trail = Number(cfg.trailingDrawdownPct) || 0;
      const maxLoss = Number(cfg.stopAfterLosses) || 0;
      const peak = Number(s.peakPnl) || 0;
      const ticks = Number(cfg.durationTicks) || null;
      const riskLine = [
        tp > 0 ? `TP +$${tp}` : null,
        sl > 0 ? `SL -$${sl}` : null,
        trail > 0 ? `Trail ${trail}%` : null,
        maxLoss > 0 ? `Stop@${maxLoss}L` : null,
        peak > 0 ? `Peak +$${peak.toFixed(2)}` : null,
      ].filter(Boolean).join(' · ');

      // Flip status
      const flipEnabled = !!cfg.flipEnabled;
      const flipped = !!s.flipped;
      const flipBadge = flipEnabled
        ? (flipped
            ? `<span class="badge bg-warning text-dark ms-1" title="Bot is betting the opposite direction">FLIPPED</span>`
            : `<span class="badge bg-light text-muted ms-1" title="Bot is betting normal direction">NORMAL</span>`)
        : '';
      const phaseLine = flipEnabled
        ? `<div class="small text-muted mt-1" style="font-size:0.72rem;">
             <i class="fas fa-exchange-alt me-1"></i>
             phase ${s.phaseTrades || 0} trades · $${Number(s.phasePnl || 0).toFixed(2)}
             ${s.normalTrades > 0 ? ` · normal ${s.normalTrades}t $${Number(s.normalPnl || 0).toFixed(2)}` : ''}
             ${s.flippedTrades > 0 ? ` · flipped ${s.flippedTrades}t $${Number(s.flippedPnl || 0).toFixed(2)}` : ''}
             ${s.flipCount > 0 ? ` · flips ${s.flipCount}` : ''}
           </div>`
        : '';

      // Shadow + compound + recovery + adaptive blocks
      const shadowBlock = renderShadowBlock(inst);
      const compoundBlock = renderCompoundBlock(inst);
      const recoveryBlock = renderRecoveryBlock(inst);
      const adaptiveBlock = renderAdaptiveBlock(inst);

      // [FIX-FORCE-REAL-UI] Manual override button — only on gated-shadow cards.
      const showForceReal = !!(inst.shadow && inst.shadow.mode === 'gated');
      const forceRealBtn = showForceReal
        ? `<button class="btn btn-sm btn-warning w-100" data-force-real="${inst.instanceId}"
             title="Fire the next ENTER signal as a REAL trade (skips shadow gate)">
             <i class="fas fa-bolt"></i> Force Real
           </button>`
        : '';

      const ticksBadge = ticks
        ? `<span class="badge bg-info text-dark ms-1" title="Tick duration">${ticks}t</span>`
        : '';

      return `<div class="card mb-2" style="border-left:3px solid #00b894;">
        <div class="card-body p-3">
          <div class="d-flex justify-content-between align-items-start">
            <div style="flex:1;">
              <h6 class="mb-1">${inst.name} ${ticksBadge}${adaptiveBlock.badge}${flipBadge}${shadowBlock.badge} <span class="badge bg-success ms-2">RUNNING</span></h6>
              <div class="small text-muted">${inst.symbol} · ${inst.instanceId}</div>
              <div class="small mt-1">
                Runs <strong>${s.runs}</strong> · Entries <strong>${s.entries}</strong> ·
                <span class="text-success">${s.wins}W</span>/<span class="text-danger">${s.losses}L</span> ·
                P/L <strong class="${pnlClass}">${s.pnl >= 0 ? '+' : ''}${s.pnl.toFixed(2)}</strong>
              </div>
              <div class="small text-muted mt-1" style="font-size:0.72rem;">
                <i class="fas fa-shield-halved me-1"></i>${riskLine || 'no risk limits'}
              </div>
              ${phaseLine}
              ${adaptiveBlock.detail}
              ${recoveryBlock.detail}
              ${compoundBlock.detail}
              ${compoundBlock.progress}
              ${shadowBlock.detail}
              ${shadowBlock.progress}
              ${shadowBlock.sequence}
              <div class="small text-muted mt-1 fw-bold" style="font-size:0.75rem;">${inst.lastReason || ''}</div>
            </div>
            <div class="d-flex flex-column gap-1 ms-2" style="flex-shrink:0;">
              ${forceRealBtn}
              <button class="btn btn-sm btn-danger" data-stop="${inst.instanceId}">
                <i class="fas fa-stop"></i> Stop
              </button>
            </div>
          </div>
        </div>
      </div>`;
    }).join('');

    container.querySelectorAll('button[data-stop]').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (!confirm('Stop this bot? Open positions remain under OTIE management.')) return;
        await fetch(`/api/bots/instance/${btn.dataset.stop}/stop`, { method: 'POST' });
        fetchRunning();
      });
    });

    container.querySelectorAll('button[data-force-real]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.forceReal;
        if (!confirm('Force the next ENTER signal to fire as a REAL trade at full stake?\n\nOnly works if the bot has an active signal this cycle.')) return;
        const orig = btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Forcing…';
        try {
          const res = await fetch(`/api/bots/instance/${id}/force-real`, { method: 'POST' });
          const data = await res.json().catch(() => ({}));
          if (data.success && data.fired) {
            alert('✅ Force-real fired. Trade is open at real stake.');
          } else {
            alert('⚠️ No trade fired: ' + (data.error || data.lastReason || 'unknown'));
          }
        } catch (e) {
          alert('Force failed: ' + e.message);
        } finally {
          btn.disabled = false;
          btn.innerHTML = orig;
          fetchRunning();
          fetchRuns();
        }
      });
    });
  }

  // ─────────────────────────────────────────────────────────────
  //  Runs table — [FEATURE-RECOVERY-UI] Rec column added
  // ─────────────────────────────────────────────────────────────
  function renderRuns(runs) {
    const container = document.getElementById('botRunsContainer');
    if (!container) return;
    if (!runs || runs.length === 0) { container.innerHTML = '<p class="text-muted p-3">No runs yet.</p>'; return; }

    const rows = runs.map(r => {
      const pnlClass = r.pnl >= 0 ? 'text-success fw-bold' : 'text-danger fw-bold';
      const badge = r.result === 'WIN' ? '<span class="badge bg-success">WIN</span>'
                  : r.result === 'LOSS' ? '<span class="badge bg-danger">LOSS</span>'
                  : `<span class="badge bg-warning">${r.status || 'OPEN'}</span>`;

      const flipLabel = r.entryThesis && r.entryThesis.flip === 'FLIPPED'
        ? '<span class="badge bg-warning text-dark">F</span>'
        : '<span class="text-muted small">N</span>';

      // Shadow gate-at-entry indicator
      let shadowLabel = '<span class="text-muted small">—</span>';
      if (r.shadowEnabled) {
        const gate = Number(r.gateAtEntry) || 0;
        const origGate = Number(r.originalGate) || gate;
        const tightens = Number(r.gateTightenCount) || 0;
        const title = tightens > 0
          ? `Shadow gate ${gate} (started at ${origGate}, ${tightens} tighten${tightens === 1 ? '' : 's'})`
          : `Shadow gate ${gate}`;
        shadowLabel = `<span class="badge bg-secondary" title="${title}" style="font-size:0.75em;">G${gate}</span>`;
      }

      // [FEATURE-RECOVERY-UI] Recovery-phase indicator
      let recoveryLabel = '<span class="text-muted small">—</span>';
      if (r.recoveryPhase) {
        const step = Number(r.recoveryStep) || null;
        const triggers = Number(r.recoveryTriggerCount) || 0;
        const title = `Recovery trade${step ? ` #${step}` : ''} (trigger #${triggers || '?'})`;
        recoveryLabel = `<span class="badge bg-warning text-dark" title="${title}" style="font-size:0.75em;">R${step || ''}</span>`;
      } else if (r.recoveryEnabled) {
        recoveryLabel = '<span class="text-muted small" title="Recovery enabled but this was a normal trade">·</span>';
      }

      // Stake cell — tag shadow-phase trades
      const stakeNum = Number(r.stake) || 0;
      const isShadowPhase = !!r.shadowPhase;
      const shadowPhaseBadge = isShadowPhase
        ? ` <span class="badge bg-info text-dark" style="font-size:0.65em; vertical-align:middle;" title="Shadow-phase validation trade at shadowStake">S</span>`
        : '';
      const stakeCell = `$${stakeNum.toFixed(2)}${shadowPhaseBadge}`;

      return `<tr>
        <td>${new Date(r.openedAt).toLocaleString()}</td>
        <td><strong>${r.botId}</strong></td>
        <td>${r.symbol}</td>
        <td>${r.side}</td>
        <td class="text-center">${flipLabel}</td>
        <td class="text-center">${shadowLabel}</td>
        <td class="text-center">${recoveryLabel}</td>
        <td>${stakeCell}</td>
        <td>${r.multiplier ? r.multiplier + 'x' : (r.duration ? r.duration + 't' : '—')}</td>
        <td>${r.entryPrice ? r.entryPrice.toFixed(5) : '—'}</td>
        <td class="${pnlClass}">${r.pnl >= 0 ? '+' : ''}${(r.pnl || 0).toFixed(2)}</td>
        <td>${badge}</td>
      </tr>`;
    }).join('');

    container.innerHTML = `<table class="table table-sm table-striped mb-0">
      <thead style="position:sticky; top:0; background:#fff; z-index:2;">
        <tr><th>Opened</th><th>Bot</th><th>Symbol</th><th>Side</th><th>Flip</th>
            <th title="Shadow gate at entry">Shadow</th>
            <th title="Recovery phase at entry (R1 = recovery trade #1)">Rec</th>
            <th title="Stake used · S badge = shadow-phase validation trade">Stake</th>
            <th>Mult</th><th>Entry</th><th>P/L</th><th>Result</th></tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>`;
  }

  // ============================================================
  // 3. ACTIONS
  // ============================================================

  async function startSelectedBot() {
    if (!_selectedBot) return;
    const form = document.getElementById('botConfigForm');
    const config = {};

    form.querySelectorAll('input[name]').forEach(f => {
      const name = f.name;
      const type = f.type;

      if (type === 'checkbox') {
        config[name] = !!f.checked;
        return;
      }

      const raw = f.value.trim();
      if (raw === '') return;
      const n = Number(raw);
      config[name] = Number.isFinite(n) ? n : raw;
    });

    const res = await fetch(`/api/bots/${_selectedBot.id}/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(config),
    });
    const data = await res.json();

    if (data.success) {
      document.getElementById('botStartForm').style.display = 'none';
      _selectedBot = null;
      fetchRunning();
      fetchRuns();
    } else {
      alert('Start failed: ' + (data.error || 'unknown'));
    }
  }

  async function exportRunsToCSV() {
    try {
      const res = await fetch('/api/bots/runs/export');
      const runs = await res.json();
      if (!runs || runs.length === 0) { alert('No runs to export.'); return; }

      let csv = 'Date,Bot,Symbol,Type,Stake,ShadowPhase,RecoveryPhase,RecoveryStep,Entry,PnL,Result,Reason\n';
      runs.forEach(r => {
        const reason = (r.reasons || []).join(' | ').replace(/,/g, ';');
        const phase = r.shadowPhase ? 'shadow' : 'real';
        const recPhase = r.recoveryPhase ? 'recovery' : 'normal';
        const recStep = r.recoveryStep != null ? r.recoveryStep : '';
        csv += `${new Date(r.openedAt).toISOString()},${r.botId},${r.symbol},${r.side},${r.stake},${phase},${recPhase},${recStep},${r.entryPrice || ''},${r.pnl || 0},${r.result || 'OPEN'},"${reason}"\n`;
      });

      const blob = new Blob([csv], { type: 'text/csv' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `bot_runs_${new Date().toISOString().slice(0,10)}.csv`;
      a.click(); URL.revokeObjectURL(a.href);
    } catch (e) { alert('Export failed: ' + e.message); }
  }

  async function clearRuns() {
    if (!confirm('Are you sure you want to delete ALL bot runs? This cannot be undone.')) return;
    try {
      const res = await fetch('/api/bots/runs', { method: 'DELETE' });
      if (res.ok) { alert('All runs cleared.'); fetchRuns(); }
      else alert('Failed to clear runs.');
    } catch (e) { alert('Clear failed: ' + e.message); }
  }

  // ============================================================
  // 4. EVENT WIRING
  // ============================================================

  window.onBotEvent = function () { fetchRunning(); fetchRuns(); };

  document.addEventListener('DOMContentLoaded', function () {
    fetchBots();
    fetchRunning();
    fetchRuns();

    setInterval(() => {
      if (document.getElementById('section-bots')?.style.display !== 'none') fetchRunning();
    }, 8000);

    document.getElementById('botConfigForm')?.addEventListener('submit', e => {
      e.preventDefault();
      startSelectedBot();
    });

    document.getElementById('cancelBotStart')?.addEventListener('click', () => {
      document.getElementById('botStartForm').style.display = 'none';
      _selectedBot = null;
    });

    document.getElementById('botsReload')?.addEventListener('click', () => {
      fetchBots(); fetchRunning(); fetchRuns();
    });

    document.getElementById('stopAllBots')?.addEventListener('click', async () => {
      if (!confirm('Stop all running bots?')) return;
      await fetch('/api/bots/stop-all', { method: 'POST' });
      fetchRunning();
    });

    document.getElementById('exportRunsBtn')?.addEventListener('click', exportRunsToCSV);
    document.getElementById('clearRunsBtn')?.addEventListener('click', clearRuns);
  });
})();
