// public/js/manualTrade.js
// Manual Over/Under with Rule Set 1 + Rule Set 2 (A/B/C/D sub-sets).
//
// ─── RULE SET 1 (barriers OVER 0/1, UNDER 8/9) ─────────────────────
// Trigger A: extreme-loss digit appears → fire immediately
// Trigger B: 4+ consecutive ticks in far region (≥4 from barrier) → fire
// Recovery: exempt from rule sets, fires the moment pending
//
// ─── RULE SET 2 (barriers OVER/UNDER 2..7) ─────────────────────────
// Four independent sub-sets. User picks ONE per session. Recovery
// state per barrier is tracked and preserved across barrier switches.
//
//   Sub-set A — Frequency (Bayesian smoothed, rolling 100)
//   Sub-set B — Transition matrix (Laplace smoothed, rolling 100)
//   Sub-set C — Binomial test (discrete 100-tick batches, α=0.00417)
//   Sub-set D — Combined (2 of 3 engines must agree)
//
// Predictor Mode (toggle):
//   OFF → full statistical test (Z=1.2 CI for A/B, binomial for C)
//   ON  → simple P_est > P_be comparison (fires ~20-40% of ticks)
//
// ─── SYMBOL ENFORCEMENT ────────────────────────────────────────────
// Every fire reads the dropdown symbol FRESH. Server echo verified.
//
// ─── PREWARM KEEPALIVE ─────────────────────────────────────────────
// While auto mode is ON, prewarm refreshes every 2s for the current
// config. On recovery trigger, immediate prewarm for recovery config.
//
// ─── [FEATURE-HIGH-FREQ] ───────────────────────────────────────────
// Rolling client-side digit window (10–1000 ticks, user-selected via
// dropdown). Highlights THE single highest-frequency digit with a
// soft light-green ring. The SAME window drives:
//   • the % shown inside each digit card
//   • the OVER/UNDER win% shown on the side buttons + EXECUTE button
//   • the green-ring highlight
// Seeded from server recentDigits on first tick so warm-up is instant
// whenever the server provides them. Falls back to server digitFreq
// while the ring is below 10 samples.
//
// ─── [FEATURE-RED-CURSOR] ──────────────────────────────────────────
// The live cursor is now RED so it never competes visually with the
// green high-frequency ring. Trail dots inherit the same red at lower
// opacity. Selection border (blue) is unchanged.

'use strict';

(function () {
  // ═══════════════════════════════════════════════════════════════
  //  CONFIG + STATE
  // ═══════════════════════════════════════════════════════════════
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
    // Rule Set 1 state
    farStreakCount: 0, farStreakSide: null, farStreakBarrier: null,
    // Rule Set 2 state
    activeRuleSet2SubSet: null,  // 'A'|'B'|'C'|'D'|null
    predictorMode: false,
    // Infrastructure
    lastCursorLeft: null, hasHandler: false,
    availableSymbols: [], digitRefs: null, cursorPositions: null,
    prewarmTimer: null, prewarmInFlight: false, prewarmKeepalive: null,
    // Rule Set 2 data structures
    perSymbol: {},              // { normSym: { digits, matrix, rowTotals, batch, ... } }
    perBarrierState: {},        // { 'R100_OVER_4': { accumLoss, recoveryCount, suspended } }
    payoutCache: {},            // { 'R100_OVER_4': { payout, at } }
    // [FEATURE-HIGH-FREQ] Client-side rolling digit window
    digitRing: [],              // oldest → newest, capped at HIGH_FREQ_MAX
    digitRingSeeded: false,     // true once seeded from server recentDigits
    highFreqSampleSize: 100,    // user-selected window N
    lastHighFreqSet: null,      // Set<number> from last renderDigitsPatch (used by flashDigit)
    lastDist: null,             // last computed distribution (debugging)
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
  // Rule Set 2 tuning (defaults)
  const R2_WINDOW = 100;          // rolling window for A and B
  const R2_BAYES_K = 10;          // Bayesian prior strength for A
  const R2_Z = 1.2;               // Z-threshold for A/B CI tests
  const R2_MIN_ROW_SAMPLES = 10;  // min transitions per row for B
  const R2_BATCH_SIZE = 100;      // discrete batch for C and D's E3
  const R2_ALPHA = 0.05 / 12;     // Bonferroni-corrected binomial α

  // [FEATURE-HIGH-FREQ] tuning
  const HIGH_FREQ_PRESETS = [10, 25, 50, 100, 200, 500, 1000];
  const HIGH_FREQ_MAX = 1000;
  // Only the single highest-frequency digit is highlighted.
  const HIGH_FREQ_TOP_N = 1;
  const HIGH_FREQ_MIN_WINDOW = 10;
  const HIGH_FREQ_SHADOW = '0 0 0 3px #86efac, 0 0 12px rgba(134, 239, 172, 0.55)';

  // [FEATURE-RED-CURSOR] Cursor + trail colors (red, so no clash with the
  // green high-frequency ring). Even/odd parity is no longer differentiated
  // because the RED is now the dominant "where the tick landed" signal.
  const CURSOR_COLOR = '#ef4444';
  const CURSOR_SHADOW = '0 0 0 3px #fff, 0 0 14px rgba(239, 68, 68, 0.7)';
  const TRAIL_COLOR = '#ef4444';

  let pollTimer = null, symbolPollTimer = null;
  function $(id) { return document.getElementById(id); }

  // ═══════════════════════════════════════════════════════════════
  //  HELPERS
  // ═══════════════════════════════════════════════════════════════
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

  function barrierKey(symbol, side, barrier) {
    return `${normalizeSym(symbol)}_${side}_${barrier}`;
  }

  // ═══════════════════════════════════════════════════════════════
  //  [FEATURE-HIGH-FREQ] ROLLING DIGIT WINDOW + DISTRIBUTION
  // ═══════════════════════════════════════════════════════════════
  function resetDigitRing() {
    S.digitRing = [];
    S.digitRingSeeded = false;
    S.lastHighFreqSet = null;
    S.lastDist = null;
  }

  function pushDigitToRing(digit) {
    if (!Number.isFinite(digit)) return;

    if (!S.digitRingSeeded) {
      S.digitRingSeeded = true;
      // Seed from server's recentDigits if the server provides them
      const recent = S.view && Array.isArray(S.view.recentDigits) ? S.view.recentDigits : [];
      if (recent.length > 0) {
        const seed = recent.slice(-HIGH_FREQ_MAX).map(Number).filter(Number.isFinite);
        S.digitRing = seed;
      }
      // If seeding already ends with this digit, don't duplicate
      if (S.digitRing.length > 0 && S.digitRing[S.digitRing.length - 1] === digit) return;
    }

    S.digitRing.push(digit);
    if (S.digitRing.length > HIGH_FREQ_MAX) S.digitRing.shift();
  }

  function computeWindowDistribution() {
    const n = Math.max(HIGH_FREQ_MIN_WINDOW, Math.min(HIGH_FREQ_MAX, Number(S.highFreqSampleSize) || 100));
    const ring = S.digitRing || [];

    if (ring.length < HIGH_FREQ_MIN_WINDOW) {
      // Warm-up: fall back to server distribution if available
      if (S.view && Array.isArray(S.view.digitFreq) && Number(S.view.sampleSize) > 0) {
        const counts = S.view.digitFreq.map(Number);
        const total = Number(S.view.sampleSize);
        const pcts = counts.map(c => (c / total) * 100);
        return { source: 'server', counts, pcts, total, targetN: n, ringLen: ring.length };
      }
      return { source: 'empty', counts: null, pcts: null, total: 0, targetN: n, ringLen: ring.length };
    }

    const windowArr = ring.length <= n ? ring : ring.slice(ring.length - n);
    const counts = new Array(10).fill(0);
    for (const d of windowArr) counts[d]++;
    const total = windowArr.length;
    const pcts = counts.map(c => (c / total) * 100);
    return { source: 'ring', counts, pcts, total, targetN: n, ringLen: ring.length };
  }

  function computeHighFreqSet(dist) {
    const set = new Set();
    if (!dist || !dist.pcts || dist.total < HIGH_FREQ_MIN_WINDOW) return set;
    const indexed = dist.pcts.map((p, d) => ({ d, p }));
    // Sort by % desc; tie-break by lower digit (deterministic).
    indexed.sort((a, b) => b.p - a.p || a.d - b.d);
    for (let i = 0; i < HIGH_FREQ_TOP_N && i < indexed.length; i++) {
      if (indexed[i].p > 0) set.add(indexed[i].d);
    }
    return set;
  }

  function pctOverFromDist(dist, b) {
    if (!dist || !dist.counts || !dist.total || b >= 9) return 0;
    let c = 0;
    for (let d = b + 1; d <= 9; d++) c += dist.counts[d];
    return (c / dist.total) * 100;
  }
  function pctUnderFromDist(dist, b) {
    if (!dist || !dist.counts || !dist.total || b <= 0) return 0;
    let c = 0;
    for (let d = 0; d < b; d++) c += dist.counts[d];
    return (c / dist.total) * 100;
  }
  function digitPctFromDist(dist, d) {
    if (!dist || !dist.pcts || !dist.total) return 0;
    return Number(dist.pcts[d] || 0);
  }

  function updateSampleFillLabel(dist) {
    const el = $('mtSampleFill'); if (!el) return;
    if (!dist || dist.source === 'empty') {
      el.textContent = '(waiting for ticks)';
      el.className = 'text-muted ms-1';
      return;
    }
    const target = dist.targetN || 100;
    const used = dist.total || 0;
    if (dist.source === 'ring' && used < target) {
      el.textContent = `(${used}/${target} filling)`;
      el.className = 'text-warning ms-1';
    } else if (dist.source === 'ring') {
      el.textContent = `(${used} ticks)`;
      el.className = 'text-muted ms-1';
    } else {
      // server fallback — transitional
      el.textContent = `(server ${used})`;
      el.className = 'text-muted ms-1';
    }
  }

  // ═══════════════════════════════════════════════════════════════
  //  BARRIER DEFINITIONS + THEORETICAL PROBABILITY
  // ═══════════════════════════════════════════════════════════════
  const BARRIERS = [
    { key: 'OVER_2',  side: 'OVER',  barrier: 2, digits: [3,4,5,6,7,8,9], theory: 0.70 },
    { key: 'OVER_3',  side: 'OVER',  barrier: 3, digits: [4,5,6,7,8,9],   theory: 0.60 },
    { key: 'OVER_4',  side: 'OVER',  barrier: 4, digits: [5,6,7,8,9],     theory: 0.50 },
    { key: 'OVER_5',  side: 'OVER',  barrier: 5, digits: [6,7,8,9],       theory: 0.40 },
    { key: 'OVER_6',  side: 'OVER',  barrier: 6, digits: [7,8,9],         theory: 0.30 },
    { key: 'OVER_7',  side: 'OVER',  barrier: 7, digits: [8,9],           theory: 0.20 },
    { key: 'UNDER_2', side: 'UNDER', barrier: 2, digits: [0,1],           theory: 0.20 },
    { key: 'UNDER_3', side: 'UNDER', barrier: 3, digits: [0,1,2],         theory: 0.30 },
    { key: 'UNDER_4', side: 'UNDER', barrier: 4, digits: [0,1,2,3],       theory: 0.40 },
    { key: 'UNDER_5', side: 'UNDER', barrier: 5, digits: [0,1,2,3,4],     theory: 0.50 },
    { key: 'UNDER_6', side: 'UNDER', barrier: 6, digits: [0,1,2,3,4,5],   theory: 0.60 },
    { key: 'UNDER_7', side: 'UNDER', barrier: 7, digits: [0,1,2,3,4,5,6], theory: 0.70 },
  ];

  // Fallback payout table if prewarm doesn't return payout
  const FALLBACK_PAYOUT = {
    OVER_2: 1.35, OVER_3: 1.55, OVER_4: 1.80, OVER_5: 2.15, OVER_6: 2.90, OVER_7: 4.20,
    UNDER_2: 4.20, UNDER_3: 2.90, UNDER_4: 2.15, UNDER_5: 1.80, UNDER_6: 1.55, UNDER_7: 1.35,
  };

  function getBarrierDef(side, barrier) {
    return BARRIERS.find(b => b.side === side && b.barrier === Number(barrier));
  }

  function getPayout(symbol, side, barrier) {
    const key = barrierKey(symbol, side, barrier);
    const cached = S.payoutCache[key];
    if (cached && (Date.now() - cached.at) < 60000) return cached.payout;
    const def = getBarrierDef(side, barrier);
    return def ? FALLBACK_PAYOUT[def.key] : 2.0;
  }

  function getPBe(symbol, side, barrier) {
    const payout = getPayout(symbol, side, barrier);
    return 1 / payout;
  }

  // ═══════════════════════════════════════════════════════════════
  //  STATISTICAL PRIMITIVES
  // ═══════════════════════════════════════════════════════════════
  function bayesSmooth(wins, n, theoryP, K = R2_BAYES_K) {
    return (wins + K * theoryP) / (n + K);
  }

  function lowerBound(p, n, z = R2_Z) {
    if (n <= 0) return 0;
    const se = Math.sqrt(Math.max(p * (1 - p), 1e-9) / n);
    return p - z * se;
  }

  function logBinomCoef(n, k) {
    let r = 0;
    for (let i = 1; i <= k; i++) r += Math.log(n - i + 1) - Math.log(i);
    return r;
  }

  function binomPMF(k, n, p) {
    if (k < 0 || k > n) return 0;
    if (p <= 0) return k === 0 ? 1 : 0;
    if (p >= 1) return k === n ? 1 : 0;
    const lp = logBinomCoef(n, k) + k * Math.log(p) + (n - k) * Math.log(1 - p);
    return Math.exp(lp);
  }

  function binomTailP(n, k, p0) {
    // P(X >= k | n, p0) under null
    if (k <= 0) return 1;
    if (k > n) return 0;
    let sum = 0;
    for (let i = k; i <= n; i++) sum += binomPMF(i, n, p0);
    return Math.min(1, Math.max(0, sum));
  }

  // ═══════════════════════════════════════════════════════════════
  //  PER-SYMBOL DATA STRUCTURES
  // ═══════════════════════════════════════════════════════════════
  function ensurePerSymbol(symbol) {
    const norm = normalizeSym(symbol);
    if (!S.perSymbol[norm]) {
      S.perSymbol[norm] = {
        digits: [],        // rolling 200
        matrix: Array.from({ length: 10 }, () => new Array(10).fill(0)),
        rowTotals: new Array(10).fill(0),
        batch: [],         // current 100-tick batch
        batchVerdictsC: {},       // latest batch C verdict per barrier
        batchVerdictsPrevC: {},   // previous batch C verdict (for fresh validation)
        batchVerdictsE3: {},      // latest batch binomial verdict per barrier (D's E3)
      };
    }
    return S.perSymbol[norm];
  }

  function updatePerSymbol(symbol, digit) {
    const d = ensurePerSymbol(symbol);
    // Rolling digits (keep 200 for full window coverage)
    d.digits.push(digit);
    if (d.digits.length > 200) d.digits.shift();

    // Transition matrix
    if (d.digits.length >= 2) {
      const prev = d.digits[d.digits.length - 2];
      if (prev >= 0 && prev <= 9 && digit >= 0 && digit <= 9) {
        d.matrix[prev][digit]++;
        d.rowTotals[prev]++;
      }
    }

    // Batch
    d.batch.push(digit);
    if (d.batch.length >= R2_BATCH_SIZE) {
      processBatch(symbol, d.batch);
      d.batch = [];
    }
  }

  function processBatch(symbol, batch) {
    const d = ensurePerSymbol(symbol);
    // Move current C verdicts to prev
    d.batchVerdictsPrevC = { ...d.batchVerdictsC };
    d.batchVerdictsC = {};
    d.batchVerdictsE3 = {};

    for (const bdef of BARRIERS) {
      // Count winning digits in batch
      const winSet = new Set(bdef.digits);
      let wins = 0;
      for (const digit of batch) if (winSet.has(digit)) wins++;
      const n = batch.length;
      const pBe = getPBe(symbol, bdef.side, bdef.barrier);

      // Binomial test
      const tailP = binomTailP(n, wins, pBe);
      const rejectsNull = tailP < R2_ALPHA;
      d.batchVerdictsC[bdef.key] = {
        wins, n, pObs: wins / n, pBe, tailP, rejectsNull,
      };
      // E3 for D uses same binomial result
      d.batchVerdictsE3[bdef.key] = { rejectsNull, tailP };
    }
  }

  // ═══════════════════════════════════════════════════════════════
  //  STRATEGY ENGINE — A, B, C, D
  // ═══════════════════════════════════════════════════════════════
  function strategyA(symbol, bdef) {
    const d = ensurePerSymbol(symbol);
    const n = Math.min(d.digits.length, R2_WINDOW);
    if (n < 20) return { fire: false, reason: 'warmup' };
    const winSet = new Set(bdef.digits);
    let wins = 0;
    for (let i = d.digits.length - n; i < d.digits.length; i++) {
      if (winSet.has(d.digits[i])) wins++;
    }
    const pEst = bayesSmooth(wins, n, bdef.theory);
    const pBe = getPBe(symbol, bdef.side, bdef.barrier);
    const pLower = lowerBound(pEst, n, R2_Z);

    if (S.predictorMode) {
      const fire = pEst > pBe;
      return { fire, reason: fire ? 'A:predictor' : 'A:below_be', pEst, pBe, pLower, wins, n };
    }
    const fire = pEst > pBe && pLower > pBe;
    return { fire, reason: fire ? 'A:ci_pass' : (pEst > pBe ? 'A:ci_fail' : 'A:below_be'), pEst, pBe, pLower, wins, n };
  }

  function strategyB(symbol, bdef) {
    const d = ensurePerSymbol(symbol);
    if (d.digits.length < 2) return { fire: false, reason: 'warmup' };
    const current = d.digits[d.digits.length - 1];
    if (current < 0 || current > 9) return { fire: false, reason: 'invalid' };
    const row = d.matrix[current];
    const rowTotal = d.rowTotals[current];
    if (rowTotal < R2_MIN_ROW_SAMPLES) return { fire: false, reason: 'B:row_sparse', rowTotal };

    // Laplace smoothing: sum over winning digits of (count+1) / (rowTotal+10)
    let smoothedWins = 0;
    for (const wd of bdef.digits) smoothedWins += (row[wd] + 1);
    const pEst = smoothedWins / (rowTotal + 10);
    const pBe = getPBe(symbol, bdef.side, bdef.barrier);
    const pLower = lowerBound(pEst, rowTotal, R2_Z);

    if (S.predictorMode) {
      const fire = pEst > pBe;
      return { fire, reason: fire ? 'B:predictor' : 'B:below_be', pEst, pBe, pLower, rowTotal, current };
    }
    const fire = pEst > pBe && pLower > pBe;
    return { fire, reason: fire ? 'B:ci_pass' : (pEst > pBe ? 'B:ci_fail' : 'B:below_be'), pEst, pBe, pLower, rowTotal, current };
  }

  function strategyC(symbol, bdef) {
    const d = ensurePerSymbol(symbol);
    const latest = d.batchVerdictsC[bdef.key];
    const prev = d.batchVerdictsPrevC[bdef.key];

    if (!latest) return { fire: false, reason: 'C:warming' };
    if (S.predictorMode) {
      const fire = latest.pObs > latest.pBe;
      return { fire, reason: fire ? 'C:predictor' : 'C:below_be', latest };
    }
    // Strict: latest must reject null AND prev must have rejected too
    if (!latest.rejectsNull) return { fire: false, reason: 'C:no_signal', latest };
    if (!prev || !prev.rejectsNull) return { fire: false, reason: 'C:await_validation', latest };
    return { fire: true, reason: 'C:validated', latest, prev };
  }

  function strategyD(symbol, bdef) {
    const e1 = strategyA(symbol, bdef);
    const e2 = strategyB(symbol, bdef);
    const d = ensurePerSymbol(symbol);
    const e3 = d.batchVerdictsE3[bdef.key];

    const passes = [];
    if (e1.fire) passes.push('E1');
    if (e2.fire) passes.push('E2');
    if (e3 && (S.predictorMode ? true : e3.rejectsNull)) passes.push('E3');

    // E3 in predictor mode: use batch P_obs > P_be directly
    let e3Pass = false;
    if (e3) {
      if (S.predictorMode) {
        const batchV = d.batchVerdictsC[bdef.key];
        e3Pass = batchV ? batchV.pObs > batchV.pBe : false;
      } else {
        e3Pass = e3.rejectsNull;
      }
    }
    const engineResults = [
      { name: 'E1', pass: e1.fire },
      { name: 'E2', pass: e2.fire },
      { name: 'E3', pass: e3Pass },
    ];
    const passCount = engineResults.filter(e => e.pass).length;
    const fire = passCount >= 2;
    return {
      fire,
      reason: fire ? `D:${engineResults.filter(e => e.pass).map(e => e.name).join('+')}` : 'D:insufficient',
      engines: engineResults,
      passCount,
      e1, e2, e3,
    };
  }

  function evaluateRuleSet2(symbol, bdef, subSet) {
    switch (subSet) {
      case 'A': return strategyA(symbol, bdef);
      case 'B': return strategyB(symbol, bdef);
      case 'C': return strategyC(symbol, bdef);
      case 'D': return strategyD(symbol, bdef);
      default: return { fire: false, reason: 'no_subset' };
    }
  }

  // ═══════════════════════════════════════════════════════════════
  //  RULE SET 1 + RECOVERY HELPERS
  // ═══════════════════════════════════════════════════════════════
  function isInFarRegion(side, barrier, digit) {
    if (!Number.isFinite(digit)) return false;
    if (side === 'OVER')  return digit >= Number(barrier) + 4 && digit <= 9;
    if (side === 'UNDER') return digit >= 0 && digit <= Number(barrier) - 4;
    return false;
  }

  function getBarrierState(symbol, side, barrier) {
    const key = barrierKey(symbol, side, barrier);
    if (!S.perBarrierState[key]) {
      S.perBarrierState[key] = { accumLoss: 0, recoveryCount: 0, suspended: false };
    }
    return S.perBarrierState[key];
  }

  // ═══════════════════════════════════════════════════════════════
  //  RULE SET DISPATCH
  // ═══════════════════════════════════════════════════════════════
  const RULE_SETS = {
    1: {
      label: 'R1',
      appliesTo: (side, barrier) =>
        (side === 'OVER'  && (Number(barrier) === 0 || Number(barrier) === 1)) ||
        (side === 'UNDER' && (Number(barrier) === 8 || Number(barrier) === 9)),
    },
    2: {
      label: 'R2',
      appliesTo: (side, barrier) => Number(barrier) >= 2 && Number(barrier) <= 7,
    },
  };

  function getApplicableRuleSet(side, barrier) {
    for (const key of Object.keys(RULE_SETS)) {
      if (RULE_SETS[key].appliesTo(side, barrier)) return { id: key, set: RULE_SETS[key] };
    }
    return null;
  }

  // ═══════════════════════════════════════════════════════════════
  //  PREWARM
  // ═══════════════════════════════════════════════════════════════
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
      if (data && data.success && data.payout != null) {
        const key = barrierKey(tradeSymbol, eff.side, eff.barrier);
        S.payoutCache[key] = { payout: Number(data.payout), at: Date.now() };
      }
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

  // ═══════════════════════════════════════════════════════════════
  //  DECISION LOGGING
  // ═══════════════════════════════════════════════════════════════
  function logDecision(entry) {
    // Fire-and-forget — never blocks UI
    fetch('/api/bots/manual/log-decision', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(entry),
    }).catch(() => {});
  }

  // ═══════════════════════════════════════════════════════════════
  //  SYMBOL DISCOVERY
  // ═══════════════════════════════════════════════════════════════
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

  // ═══════════════════════════════════════════════════════════════
  //  DIGIT HANDLER — main entry point per tick
  // ═══════════════════════════════════════════════════════════════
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

    // [FEATURE-HIGH-FREQ] Push BEFORE render so the patch sees fresh data
    if (newTick) pushDigitToRing(S.lastDigit);

    if (S.digitRefs) renderDigitsPatch(); else renderDigits();
    if (newTick) {
      // Update per-symbol structures (rolling digits, matrix, batch)
      updatePerSymbol(C.symbol, incomingDigit);
      updateFarStreak(incomingDigit);
      flashDigit(S.lastDigit);
      moveCursorTo(S.lastDigit);
      renderLastTick();
      renderTickHistory();
      if (S.autoMode) evaluateAutoFire();
      // Refresh percentage displays that depend on the ring window
      renderSide();
      renderExecute();
      renderStatus();
    }
  }

  function updateFarStreak(digit) {
    const eff = effectiveConfig();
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

  // ═══════════════════════════════════════════════════════════════
  //  AUTO FIRE EVALUATION
  // ═══════════════════════════════════════════════════════════════
  function evaluateAutoFire() {
    if (!S.autoMode) return;
    if (S.stopped) return;
    if (S.firing) return;
    if (hasOpenTrade()) return;
    if (S.lastDigit === null || !Number.isFinite(S.lastDigit)) return;

    const eff = effectiveConfig();
    const symbol = getDropdownSymbol();

    // ── RECOVERY PRIORITY ──
    if (eff.isRecovery && C.recoveryEnabled) {
      if (eff.side === 'OVER' && eff.barrier >= 9) return;
      if (eff.side === 'UNDER' && eff.barrier <= 0) return;
      console.log('[manualTrade] AUTO-FIRE RECOVERY', { symbol, side: eff.side, barrier: eff.barrier, stake: eff.stake });
      doAutoFire('recovery_priority', eff, { symbol });
      return;
    }

    const ruleEntry = getApplicableRuleSet(eff.side, eff.barrier);
    if (!ruleEntry) return;

    // ── RULE SET 1 ──
    if (ruleEntry.id === '1') {
      const digit = S.lastDigit;
      const triggerA =
        (eff.side === 'OVER'  && (digit === 0 || digit === 1)) ||
        (eff.side === 'UNDER' && (digit === 8 || digit === 9));
      if (triggerA) {
        doAutoFire('R1:extreme_loss_digit', eff, { symbol, digit });
        return;
      }
      if (isInFarRegion(eff.side, eff.barrier, digit) && S.farStreakCount >= FAR_STREAK_THRESHOLD) {
        doAutoFire(`R1:far_concentration_${S.farStreakCount}`, eff, { symbol, digit, streak: S.farStreakCount });
        return;
      }
      return;
    }

    // ── RULE SET 2 ──
    if (ruleEntry.id === '2') {
      const subSet = S.activeRuleSet2SubSet;
      if (!subSet) return;  // no sub-set selected → no fire
      const bdef = getBarrierDef(eff.side, eff.barrier);
      if (!bdef) return;

      const barrierState = getBarrierState(symbol, eff.side, eff.barrier);
      if (barrierState.suspended) return;

      const result = evaluateRuleSet2(symbol, bdef, subSet);
      if (result.fire) {
        console.log(`[manualTrade] AUTO-FIRE R2.${subSet}`, { symbol, barrier: bdef.key, reason: result.reason, digit: S.lastDigit });
        logDecision({
          strategy: subSet,
          symbol,
          barrierKey: bdef.key,
          side: eff.side,
          barrier: eff.barrier,
          digit: S.lastDigit,
          decision: 'fire',
          reason: result.reason,
          pEst: result.pEst ?? result.latest?.pObs,
          pBe: result.pBe ?? result.latest?.pBe,
          predictorMode: S.predictorMode,
          timestamp: new Date().toISOString(),
        });
        doAutoFire(`R2.${subSet}:${result.reason}`, eff, { symbol, digit: S.lastDigit, bdef, result });
      }
    }
  }

  function doAutoFire(reason, eff, extra) {
    S.autoFireCount++;
    S.lastAutoFire = {
      at: Date.now(), reason,
      digit: S.lastDigit, streak: S.farStreakCount,
      side: eff.side, barrier: eff.barrier,
      symbol: extra?.symbol || getDropdownSymbol(),
    };
    executeClick('auto', reason);
  }

  // ═══════════════════════════════════════════════════════════════
  //  STATS
  // ═══════════════════════════════════════════════════════════════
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

  // ═══════════════════════════════════════════════════════════════
  //  SHELL
  // ═══════════════════════════════════════════════════════════════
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

          <!-- Recovery row -->
          <div class="border rounded p-2 mb-3" style="background:#fffbea;">
            <div class="row g-2 align-items-center">
              <div class="col-auto">
                <div class="form-check form-switch mb-0">
                  <input class="form-check-input" type="checkbox" id="mtRecEnabled" ${C.recoveryEnabled ? 'checked' : ''}>
                  <label class="form-check-label small fw-bold" for="mtRecEnabled"><i class="fas fa-redo me-1"></i>Recovery</label>
                </div>
              </div>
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

          <!-- Rule Set 2 sub-set selector (hidden by default) -->
          <div class="border rounded p-2 mb-3" id="mtR2SubSetRow" style="background:#f0f9ff; display:none;">
            <div class="d-flex align-items-center gap-2 flex-wrap">
              <div class="small fw-bold text-muted" style="min-width:140px;">
                <i class="fas fa-flask me-1"></i>Rule Set 2 sub-set:
              </div>
              <div class="btn-group btn-group-sm" id="mtR2SubSetGroup">
                <button class="btn btn-outline-secondary" data-r2="A">A · Frequency</button>
                <button class="btn btn-outline-secondary" data-r2="B">B · Transition</button>
                <button class="btn btn-outline-secondary" data-r2="C">C · Binomial</button>
                <button class="btn btn-outline-secondary" data-r2="D">D · Combined</button>
              </div>
              <div class="form-check form-switch ms-auto mb-0">
                <input class="form-check-input" type="checkbox" id="mtPredictorMode" ${S.predictorMode ? 'checked' : ''}>
                <label class="form-check-label small" for="mtPredictorMode" title="OFF = strict CI/binomial tests. ON = simple P_est > P_be.">
                  Predictor Mode
                </label>
              </div>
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
            <div class="d-flex justify-content-between align-items-center flex-wrap gap-2 mb-2">
              <div class="fw-bold small text-uppercase text-muted" style="letter-spacing:0.05em;">
                <span class="badge bg-primary me-1">1</span>Click a digit to set the barrier
              </div>
              <div class="small text-muted" style="white-space:nowrap;">
                <i class="fas fa-eye me-1"></i>Sample:
                <select id="mtSampleSize" class="form-select form-select-sm d-inline-block align-middle" style="width:auto; font-size:0.75rem; padding:2px 24px 2px 6px;">
                  ${HIGH_FREQ_PRESETS.map(nn => `<option value="${nn}" ${nn === S.highFreqSampleSize ? 'selected' : ''}>${nn}</option>`).join('')}
                </select>
                <span id="mtSampleFill" class="text-muted ms-1" style="font-size:0.7rem;"></span>
                <span class="text-muted" style="font-size:0.7rem;">· <span style="color:#86efac; font-weight:700;">●</span> top digit</span>
              </div>
            </div>
            <div style="position:relative;">
              <div id="mtDigitStrip" class="d-flex gap-1 w-100" style="min-height:82px;"></div>
              <div id="mtCursorTrack" style="position:relative; height:34px; margin-top:6px;">
                <div style="position:absolute; top:14px; left:0; right:0; height:3px; background:linear-gradient(90deg,#e2e8f0,#cbd5e1,#e2e8f0); border-radius:2px;"></div>
                <div id="mtCursorTrail" style="position:absolute; top:0; left:0; right:0; height:34px; pointer-events:none;"></div>
                <div id="mtLiveCursor" style="position:absolute; top:1px; left:5%; width:32px; height:32px; background:${CURSOR_COLOR}; border-radius:50%; box-shadow:${CURSOR_SHADOW}; display:flex; align-items:center; justify-content:center; color:#fff; font-weight:800; font-size:1rem; transform:translateX(-50%) scale(1); transition:left 0.22s cubic-bezier(0.34,1.56,0.64,1), transform 0.10s ease-out, opacity 0.3s; opacity:0; z-index:5; pointer-events:none;">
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
    renderR2SubSetRow();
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
      card.style.cssText = 'flex:1; min-width:0; border:1px solid #dee2e6; background:#fff;border-radius:8px; padding:8px 4px; cursor:pointer; text-align:center;transition:border 0.12s, background 0.12s, box-shadow 0.25s;';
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
        renderDigitsPatch(); renderSide(); renderR2SubSetRow(); renderExecute(); renderStatus();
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

    // [FEATURE-HIGH-FREQ] Compute distribution once, reuse everywhere
    const dist = computeWindowDistribution();
    const highSet = computeHighFreqSet(dist);
    S.lastDist = dist;
    S.lastHighFreqSet = highSet;

    const hasData = !!dist.counts && dist.total > 0;

    for (let d = 0; d <= 9; d++) {
      const r = S.digitRefs[d]; if (!r) continue;
      if (!hasData) {
        r.pctEl.textContent = '—';
        r.overEl.textContent = 'O —'; r.overEl.style.color = '#adb5bd';
        r.underEl.textContent = 'U —'; r.underEl.style.color = '#adb5bd';
        r.card.style.border = '1px solid #dee2e6'; r.card.style.background = '#fff';
        r.card.style.boxShadow = '';
        r.num.style.color = '#212529';
        continue;
      }
      const dp = digitPctFromDist(dist, d);
      const op = pctOverFromDist(dist, d);
      const up = pctUnderFromDist(dist, d);
      const overValid = d < 9; const underValid = d > 0;
      const isSelected = d === S.selectedBarrier;
      const isHigh = highSet.has(d);
      let border, bg;
      if (isSelected) { border = '3px solid #1a73e8'; bg = '#e0f2fe'; }
      else { border = '1px solid #dee2e6'; bg = '#fff'; }
      r.card.style.border = border; r.card.style.background = bg;
      // [FEATURE-HIGH-FREQ] soft green ring for the single top digit
      r.card.style.boxShadow = isHigh ? HIGH_FREQ_SHADOW : '';
      r.num.style.color = isSelected ? '#1a73e8' : '#212529';
      r.pctEl.textContent = dp.toFixed(1) + '%';
      if (overValid) { r.overEl.textContent = 'O ' + op.toFixed(0) + '%'; r.overEl.style.color = colorPct(op); }
      else { r.overEl.textContent = 'O —'; r.overEl.style.color = '#adb5bd'; }
      if (underValid) { r.underEl.textContent = 'U ' + up.toFixed(0) + '%'; r.underEl.style.color = colorPct(up); }
      else { r.underEl.textContent = 'U —'; r.underEl.style.color = '#adb5bd'; }
    }

    updateSampleFillLabel(dist);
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
    // [FEATURE-RED-CURSOR] Single red — no parity alternation, so the cursor
    // is unambiguously distinct from the green high-frequency ring.
    cursor.style.background = CURSOR_COLOR;
    cursor.style.boxShadow = CURSOR_SHADOW;
    S.lastCursorLeft = center;
  }

  function addTrailDot(leftPx) {
    const trail = $('mtCursorTrail'); if (!trail) return;
    const dot = document.createElement('div');
    dot.style.cssText = `position:absolute; top:18px; left:${leftPx}px;width:9px; height:9px; background:${TRAIL_COLOR}; border-radius:50%;transform:translateX(-50%); opacity:0.55;transition:opacity 1.2s ease-out; pointer-events:none;`;
    trail.appendChild(dot);
    requestAnimationFrame(() => { dot.style.opacity = '0'; });
    setTimeout(() => dot.remove(), 1300);
    while (trail.children.length > TRAIL_MAX) trail.firstChild.remove();
  }

  function flashDigit(d) {
    const card = S.digitRefs?.[d]?.card; if (!card) return;
    // [FEATURE-HIGH-FREQ] Remember whether this digit should end up with the green ring
    const isHigh = !!(S.lastHighFreqSet && S.lastHighFreqSet.has(d));
    card.style.transition = 'none';
    card.style.boxShadow = '0 0 0 4px #10b981, 0 0 18px rgba(16,185,129,0.5)';
    card.style.transform = 'scale(1.06)';
    setTimeout(() => {
      card.style.transition = 'border 0.12s, background 0.12s, box-shadow 0.4s, transform 0.4s';
      card.style.transform = 'scale(1)';
      // Fade to the correct final state (green ring if top digit, else none)
      card.style.boxShadow = isHigh ? HIGH_FREQ_SHADOW : '';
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
        S.view = null; S.lastDigit = null; S.tickHistory = []; S.lastCursorLeft = null;
        S.farStreakCount = 0; S.farStreakSide = null; S.farStreakBarrier = null;
        S.autoFireCount = 0; S.lastAutoFire = null;
        // [FEATURE-HIGH-FREQ] Reset the rolling window for the new symbol
        resetDigitRing();
        renderSymbolStatus(); renderDigits(); renderLastTick(); renderTickHistory();
        renderR2SubSetRow(); renderExecute(); renderStatus();
        schedulePrewarm();
        fetch(`/api/digit/${targetSym}`)
          .then(r => r.ok ? r.json() : null)
          .then(d => { if (d && !d.error && window.onDigitUpdate) window.onDigitUpdate(d); })
          .catch(() => {});
      });
    });
  }

  // ═══════════════════════════════════════════════════════════════
  //  RULE SET 2 SUB-SET SELECTOR
  // ═══════════════════════════════════════════════════════════════
  function renderR2SubSetRow() {
    const row = $('mtR2SubSetRow'); if (!row) return;
    const b = S.selectedBarrier;
    const isR2 = b >= 2 && b <= 7;
    row.style.display = isR2 ? '' : 'none';
    if (!isR2) return;

    row.querySelectorAll('button[data-r2]').forEach(btn => {
      const isActive = btn.dataset.r2 === S.activeRuleSet2SubSet;
      btn.classList.toggle('btn-primary', isActive);
      btn.classList.toggle('btn-outline-secondary', !isActive);
    });

    const predToggle = $('mtPredictorMode');
    if (predToggle) predToggle.checked = S.predictorMode;
  }

  function renderSide() {
    const el = $('mtSideRow'); if (!el) return;
    const dist = computeWindowDistribution();
    const hasData = !!dist.counts && dist.total > 0;
    const b = S.selectedBarrier;
    const overValid = b < 9; const underValid = b > 0;
    const overCls = S.selectedSide === 'OVER' ? 'btn-success' : 'btn-outline-success';
    const underCls = S.selectedSide === 'UNDER' ? 'btn-danger' : 'btn-outline-danger';
    el.innerHTML = `
      <button class="btn ${overCls} flex-fill" data-side="OVER" ${overValid ? '' : 'disabled'}>
        <i class="fas fa-arrow-up me-1"></i>OVER ${b}
        ${overValid && hasData ? `<span class="ms-2 small">(${pctOverFromDist(dist, b).toFixed(1)}%)</span>` : ''}
      </button>
      <button class="btn ${underCls} flex-fill" data-side="UNDER" ${underValid ? '' : 'disabled'}>
        <i class="fas fa-arrow-down me-1"></i>UNDER ${b}
        ${underValid && hasData ? `<span class="ms-2 small">(${pctUnderFromDist(dist, b).toFixed(1)}%)</span>` : ''}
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
        renderR2SubSetRow(); renderExecute(); renderStatus(); schedulePrewarm();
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
    const dist = computeWindowDistribution();
    const hasData = !!dist.counts && dist.total > 0;
    const winPct = eff.side === 'OVER'
      ? (hasData ? pctOverFromDist(dist, eff.barrier) : 0)
      : (hasData ? pctUnderFromDist(dist, eff.barrier) : 0);
    const btnCls = eff.isRecovery ? 'btn-warning' : (eff.side === 'OVER' ? 'btn-success' : 'btn-danger');
    const displaySym = getDropdownSymbol();
    const label = eff.isRecovery
      ? `🔄 EXECUTE RECOVERY · ${displaySym} · ${eff.side} ${eff.barrier} @ $${eff.stake.toFixed(2)}`
      : `▶ EXECUTE · ${displaySym} · ${eff.side} ${eff.barrier} @ $${eff.stake.toFixed(2)} · ${C.ticks}t`;
    const winInfo = invalid
      ? '<span class="text-danger fw-bold">⚠ Impossible config</span>'
      : (hasData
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
          } else if (ruleEntry.id === '1') {
            let streakInfo = '';
            if (isInFarRegion(eff.side, eff.barrier, S.lastDigit)) streakInfo = ` · far:${S.farStreakCount}/${FAR_STREAK_THRESHOLD}`;
            autoEl.innerHTML = `<strong>Auto:</strong> R1 · ${S.autoFireCount}×${streakInfo}`;
          } else if (ruleEntry.id === '2') {
            const subSet = S.activeRuleSet2SubSet;
            if (!subSet) {
              autoEl.innerHTML = `<strong>Auto:</strong> <span class="text-warning">R2 · pick sub-set first</span>`;
            } else {
              const bdef = getBarrierDef(eff.side, eff.barrier);
              let detail = '';
              if (bdef) {
                const d = ensurePerSymbol(C.symbol);
                if (subSet === 'C' || subSet === 'D') {
                  detail = ` · batch:${d.batch.length}/${R2_BATCH_SIZE}`;
                }
                if (subSet === 'A' || subSet === 'D') {
                  const pEst = strategyA(C.symbol, bdef).pEst;
                  if (pEst) detail += ` · pA:${(pEst * 100).toFixed(0)}%`;
                }
              }
              autoEl.innerHTML = `<strong>Auto:</strong> R2.${subSet}${S.predictorMode ? '⚡' : ''} · ${S.autoFireCount}×${detail}`;
            }
          }
        }
      }
    }
    const pendingCount = S.trades.filter(t => !t.resolved).length;
    if (pendingEl) pendingEl.innerHTML = pendingCount > 0 ? `<i class="fas fa-spinner fa-spin me-1"></i>${pendingCount} pending…` : '';
    if (stopEl) stopEl.innerHTML = S.stopped ? `⛔ ${S.stopReason} — Reset to trade again` : '';
  }

  // ═══════════════════════════════════════════════════════════════
  //  EXECUTE
  // ═══════════════════════════════════════════════════════════════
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

    console.log('[manualTrade] FIRE', { source, reason, symbol: tradeSymbol, side: eff.side, barrier: eff.barrier, stake: eff.stake, ticks: C.ticks });

    S.firing = true;
    const btn = $('mtExecuteBtn');
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = source === 'auto' ? `<i class="fas fa-bolt fa-beat"></i> AUTO FIRING...` : `<i class="fas fa-bolt fa-beat"></i> SENDING...`;
      btn.classList.remove('btn-success', 'btn-danger', 'btn-warning');
      btn.classList.add('btn-secondary');
    }

    try {
      const res = await fetch('/api/bots/manual/trade', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: tradeSymbol, side: eff.side, barrier: eff.barrier, stake: eff.stake, ticks: C.ticks }),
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
      console.log('[manualTrade] CONFIRMED', { source, reason, traceId: data.traceId, requestedSymbol: tradeSymbol, echoedSymbol: data.symbol, contractId: data.contractId, fastPath: data.fastPath });

      S.trades.push({
        contractId: String(data.contractId),
        symbol: tradeSymbol, traceId: data.traceId,
        side: eff.side, barrier: eff.barrier, stake: eff.stake,
        isRecovery: eff.isRecovery, source, reason,
        firedAt: Date.now(), seenOpenAt: null, resolved: false, pnl: null, result: null,
      });

      const prefix = source === 'auto' ? `AUTO ${reason ? reason.split(':')[0] : ''} · ` : (eff.isRecovery ? '🔄 RECOVERY · ' : '');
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

  // ═══════════════════════════════════════════════════════════════
  //  TRADE RESOLUTION POLLING
  // ═══════════════════════════════════════════════════════════════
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

    // Log resolution
    logDecision({
      event: 'resolution',
      contractId: t.contractId,
      symbol: t.symbol,
      side: t.side,
      barrier: t.barrier,
      stake: t.stake,
      result: t.result,
      pnl,
      source: t.source,
      reason: t.reason,
      timestamp: new Date().toISOString(),
    });

    // Per-barrier recovery state
    if (t.isRecovery) {
      S.recoveryPending = false;
      S.consecutiveLosses = 0;
    } else if (t.result === 'WIN') {
      S.consecutiveLosses = 0;
    } else if (t.result === 'LOSS') {
      S.consecutiveLosses++;
      if (C.recoveryEnabled && S.consecutiveLosses >= C.recoveryThreshold) {
        S.recoveryPending = true;
        S.consecutiveLosses = 0;
        schedulePrewarm(0);
      }
    }

    // Per-barrier accumLoss tracking (Rule Set 2)
    if (t.symbol && t.side && t.barrier != null) {
      const bKey = barrierKey(t.symbol, t.side, t.barrier);
      const bState = S.perBarrierState[bKey];
      if (bState) {
        if (t.result === 'LOSS') {
          bState.accumLoss += Math.abs(pnl);
        } else if (t.result === 'WIN') {
          bState.accumLoss = 0;
          bState.recoveryCount = 0;
        }
      }
    }

    if (C.tp > 0 && S.sessionPnl >= C.tp) {
      S.stopped = true; S.stopReason = `TP hit +$${S.sessionPnl.toFixed(2)}`;
      if (S.autoMode) { S.autoMode = false; stopPrewarmKeepalive(); }
    } else if (C.sl > 0 && S.sessionPnl <= -C.sl) {
      S.stopped = true; S.stopReason = `SL hit $${S.sessionPnl.toFixed(2)}`;
      if (S.autoMode) { S.autoMode = false; stopPrewarmKeepalive(); }
    }

    window._liveToast?.(
      `${t.symbol || '?'} · ${t.result} ${t.side} ${t.barrier} · ${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}`,
      t.result === 'WIN' ? 'success' : 'error'
    );

    schedulePrewarm(50);
    renderStatus();
  }

  // ═══════════════════════════════════════════════════════════════
  //  AUTO MODE TOGGLE
  // ═══════════════════════════════════════════════════════════════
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
      window._liveToast?.(`No rule set applies to ${eff.side} ${eff.barrier}`, 'warn');
      return;
    }

    // Rule Set 2 requires sub-set selection
    if (ruleEntry && ruleEntry.id === '2' && !S.activeRuleSet2SubSet) {
      window._liveToast?.('Pick a Rule Set 2 sub-set (A/B/C/D) before enabling Auto', 'warn');
      return;
    }

    if (!S.view) { window._liveToast?.('No digit data for ' + C.symbol, 'warn'); return; }
    if (S.stopped) { window._liveToast?.(`Session stopped: ${S.stopReason}`, 'warn'); return; }

    S.autoMode = true;
    S.autoFireCount = 0;
    S.lastAutoFire = null;
    btn.classList.remove('btn-outline-primary'); btn.classList.add('btn-primary');
    btn.innerHTML = `<i class="fas fa-stop"></i> Auto: ${labelForCurrentAuto()}`;
    renderStatus();
    schedulePrewarm(0);
    startPrewarmKeepalive();

    window._liveToast?.(`AUTO ON · ${labelForCurrentAuto()} · ${eff.side} ${eff.barrier}${S.predictorMode ? ' · Predictor' : ''}`, 'success');
  }

  function labelForCurrentAuto() {
    const eff = effectiveConfig();
    if (eff.isRecovery) return 'RECOVERY';
    const ruleEntry = getApplicableRuleSet(eff.side, eff.barrier);
    if (!ruleEntry) return '—';
    if (ruleEntry.id === '1') return 'R1';
    if (ruleEntry.id === '2') return S.activeRuleSet2SubSet ? `R2.${S.activeRuleSet2SubSet}` : 'R2';
    return '—';
  }

  // ═══════════════════════════════════════════════════════════════
  //  EVENT WIRING
  // ═══════════════════════════════════════════════════════════════
  function wireEvents() {
    $('mtSymbol').addEventListener('change', e => {
      C.symbol = e.target.value;
      S.view = null; S.lastDigit = null; S.tickHistory = []; S.lastCursorLeft = null;
      S.farStreakCount = 0; S.farStreakSide = null; S.farStreakBarrier = null;
      S.autoFireCount = 0; S.lastAutoFire = null;
      // [FEATURE-HIGH-FREQ] Reset rolling window on symbol change
      resetDigitRing();
      renderSymbolStatus(); renderDigits(); renderLastTick(); renderTickHistory();
      renderR2SubSetRow(); renderExecute(); renderStatus();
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

    // [FEATURE-HIGH-FREQ] Sample-size dropdown
    const sampleSel = $('mtSampleSize');
    if (sampleSel) {
      sampleSel.value = String(S.highFreqSampleSize);
      sampleSel.addEventListener('change', e => {
        const v = Math.max(HIGH_FREQ_MIN_WINDOW, Math.min(HIGH_FREQ_MAX, Number(e.target.value) || 100));
        S.highFreqSampleSize = v;
        renderDigitsPatch();
        renderSide();
        renderExecute();
      });
    }

    // Recovery toggle — clears pending state when OFF
    $('mtRecEnabled').addEventListener('change', e => {
      C.recoveryEnabled = e.target.checked;
      if (!C.recoveryEnabled) {
        S.recoveryPending = false;
        S.consecutiveLosses = 0;
        // Clear all per-barrier accumulated losses and suspend flags
        for (const key of Object.keys(S.perBarrierState)) {
          S.perBarrierState[key].accumLoss = 0;
          S.perBarrierState[key].recoveryCount = 0;
          S.perBarrierState[key].suspended = false;
        }
        schedulePrewarm(0);
      }
      renderStatus(); renderExecute();
    });

    $('mtRecThreshold').addEventListener('input', e => { C.recoveryThreshold = Math.max(1, Number(e.target.value) || 2); renderStatus(); });
    $('mtRecSide').addEventListener('change', e => { C.recoverySide = e.target.value; });
    $('mtRecBarrier').addEventListener('input', e => { C.recoveryBarrier = Math.max(0, Math.min(9, Number(e.target.value) || 0)); });
    $('mtRecStake').addEventListener('input', e => { C.recoveryStake = Number(e.target.value) || 4; renderExecute(); });

    // Rule Set 2 sub-set selection
    document.querySelectorAll('#mtR2SubSetGroup button[data-r2]').forEach(btn => {
      btn.addEventListener('click', () => {
        S.activeRuleSet2SubSet = btn.dataset.r2;
        renderR2SubSetRow();
        renderStatus();
        const autoBtn = $('mtAutoBtn');
        if (autoBtn) autoBtn.innerHTML = `<i class="fas fa-${S.autoMode ? 'stop' : 'magic'}"></i> Auto: ${S.autoMode ? labelForCurrentAuto() : '—'}`;
      });
    });

    // Predictor mode toggle
    const predToggle = $('mtPredictorMode');
    if (predToggle) {
      predToggle.addEventListener('change', e => {
        S.predictorMode = e.target.checked;
        renderStatus();
        window._liveToast?.(`Predictor mode: ${S.predictorMode ? 'ON (fires faster)' : 'OFF (strict stats)'}`, 'info');
      });
    }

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
      // Clear all per-barrier state
      S.perBarrierState = {};
      S.payoutCache = {};
      renderStatus(); renderExecute(); schedulePrewarm();
    });

    $('mtAutoBtn').addEventListener('click', toggleAutoMode);

    window.addEventListener('resize', () => {
      computeCursorPositions();
      if (S.lastDigit != null) moveCursorTo(S.lastDigit);
    });
  }

  // ═══════════════════════════════════════════════════════════════
  //  MOUNT
  // ═══════════════════════════════════════════════════════════════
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

  window.manualTrade = {
    mount, state: S, config: C,
    BARRIERS, RULE_SETS,
    strategyA, strategyB, strategyC, strategyD,
    isInFarRegion,
    refreshAvailableSymbols,
    // [FEATURE-HIGH-FREQ] debugging helpers
    getWindowDistribution: computeWindowDistribution,
    getHighFreqSet: () => computeHighFreqSet(computeWindowDistribution()),
    get digitRing() { return S.digitRing.slice(); },
    resetDigitRing,
    get hasHandler() { return S.hasHandler; },
  };
})();
