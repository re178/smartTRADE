// core/bots/registry.js
// 9 Adaptive Over/Under bots (RTS specification) + 3 Sequence bots.
//
// Design intent (adaptive bots):
//   OBSERVE → IDENTIFY → ESTABLISH CONDITIONS → EXECUTE → REASSESS → ADAPT
//
// [FEATURE-SEQUENCE-BOTS] Adds 3 order-of-fire sequence bots:
//   sequence_over3_under6_double      — fixed OV3 → UN6 → UN6 loop
//   sequence_over1_under8_recover_over3 — OV1 ↔ UN8 primary, OV3 recovery
//   sequence_over2_over3_under6        — OV2 → OV3 → UN6 staged escalation
//
// These bots perform NO market analysis. They fire DIGITOVER/DIGITUNDER
// contracts in a fixed or outcome-driven order. Designed for use when the
// human has already decided to trade (manual analysis done). Default config
// disables shadow, flip, compound and threshold-switch recovery — the
// sequence itself is the entire entry/recovery logic.
//
// State persistence: sequence state lives in ctx.adaptiveState (the same
// per-instance bucket the adaptive bots use), so no runner changes are
// required. Trade closes are detected by comparing stats.closedTrades to
// a previously-seen value; the win/loss of the trade that just closed is
// inferred from stats.wins / stats.losses deltas, and the realized PnL
// delta drives both loss accumulation and payout self-calibration.
//
// [FIX-SEQUENCE-EXACT-RECOVERY] Sequence bots now recover with an EXACT
// stake escalation instead of a flat one. Recovery stake is computed as:
//
//     stake = (accumulated_losses + profit_buffer) / (payout - 1)
//
// Where `payout` is the multiplier Deriv pays on the specific contract
// (e.g. 1.55× on OVER 3). On a win, profit = stake × (payout - 1) which
// equals accumulated_losses + profit_buffer — so a single winning
// recovery trade fully covers every prior loss AND leaves the buffer.
//
// Payout source priority:
//   1. OBSERVED — auto-calibrated from any prior winning trade on the
//      same (side, barrier). Computed as 1 + (realizedProfit / requestedStake).
//      This is the most accurate source and improves over session time.
//   2. ASSUMED  — conservative internal table for Deriv 1-tick digit
//      contracts (see ASSUMED_PAYOUTS). Slightly under Deriv's real payout,
//      so the calculated stake overshoots a touch — safe direction.
//   3. If the required stake exceeds recoveryMaxStake (or maxStake when 0),
//      it is capped, the reason string flags "CAPPED", and the trade fires
//      at the cap. Recovery will be partial in that edge case — user must
//      raise the cap or stop the bot manually.
//
// The accumulator resets to 0 on any WIN, so the next trade fires at base
// stake. A loss adds |realizedProfit| to the accumulator.
//
// [FIX-ADAPTIVE-CONFIGURABLE] All previously hardcoded thresholds in the
// adaptive logic are config fields (present in defaultConfig, therefore
// rendered in the form and submitted at Start).

'use strict';

const { EMA, BollingerBands } = require('../strategy/engine');

function normalizeSymbol(s) {
  return String(s || '').replace(/^frx/i, '').replace(/[/\-_]/g, '').toUpperCase();
}

function getPipSize(symbol) {
  const clean = normalizeSymbol(symbol);
  const map = {
    EURUSD: 0.0001, GBPUSD: 0.0001, AUDUSD: 0.0001, NZDUSD: 0.0001, USDCHF: 0.0001, USDCAD: 0.0001,
    USDJPY: 0.01, EURJPY: 0.01, GBPJPY: 0.01, AUDJPY: 0.01,
    XAUUSD: 0.01, XAGUSD: 0.001, BTCUSD: 0.1, ETHUSD: 0.01,
  };
  return map[clean] || 0.0001;
}

function getPricePrecision(symbol) {
  const clean = normalizeSymbol(symbol);
  const map = {
    EURUSD: 5, GBPUSD: 5, AUDUSD: 5, NZDUSD: 5, USDCHF: 5, USDCAD: 5,
    USDJPY: 3, EURJPY: 3, GBPJPY: 3, AUDJPY: 3,
    XAUUSD: 2, XAGUSD: 3, BTCUSD: 2, ETHUSD: 2,
  };
  return map[clean] != null ? map[clean] : 5;
}

function getBarrierPrecision(symbol) {
  const clean = normalizeSymbol(symbol);
  if (/^(R_|1HZ|JD|STPRNG)/i.test(clean)) return 2;
  return getPricePrecision(symbol);
}

function roundPrice(symbol, price) {
  if (price == null || !Number.isFinite(Number(price))) return null;
  const p = getPricePrecision(symbol);
  const f = Math.pow(10, p);
  return Math.round(Number(price) * f) / f;
}

function wait(reason) {
  return { action: 'WAIT', reasons: Array.isArray(reason) ? reason : [reason] };
}

function sanitizeDigitView(dv) {
  if (!dv) return null;
  const hasDirections = Array.isArray(dv.directions) && dv.directions.length >= 5;
  const freq = dv.digitFreq;
  const total = Number(dv.sampleSize) || 0;
  const hasFreq = Array.isArray(freq) && freq.length === 10 && total > 0;

  if (!hasDirections && !hasFreq) return null;

  if (hasFreq) {
    const freqSum = freq.reduce((a, b) => a + (Number(b) || 0), 0);
    if (Math.abs(freqSum - total) > total * 0.05) return null;
    const evenCount = (freq[0] || 0) + (freq[2] || 0) + (freq[4] || 0) + (freq[6] || 0) + (freq[8] || 0);
    const oddCount = (freq[1] || 0) + (freq[3] || 0) + (freq[5] || 0) + (freq[7] || 0) + (freq[9] || 0);
    const evenPct = (evenCount / total) * 100;
    const oddPct = (oddCount / total) * 100;
    if (Math.abs(evenPct + oddPct - 100) > 2) return null;
    return Object.assign({}, dv, { evenPct, oddPct });
  }

  if (Number(dv.evenStreak) > 200 || Number(dv.oddStreak) > 200) return null;
  return dv;
}

function shouldFlip(config, stats) {
  if (!config || !config.flipEnabled) return false;
  return !!(stats && stats.flipped);
}

function consensusAgrees(consensus, direction) {
  if (!consensus || !consensus.consensus) return false;
  const c = consensus.consensus;
  return c.action === 'SIGNAL' && c.direction === direction;
}

function resolveFinalDirection(baseDir, config, stats, notes) {
  let dir = baseDir;
  if (config && config.reverseSignal === true) {
    dir = dir === 'CALL' ? 'PUT' : 'CALL';
    if (notes) notes.push(`REVERSED→${dir}`);
  }
  if (shouldFlip(config, stats)) {
    dir = dir === 'CALL' ? 'PUT' : 'CALL';
    if (notes) notes.push(`FLIP→${dir}`);
  }
  return dir;
}

function enterMultiplier(direction, config, overrides, reasons) {
  const finalKnockout = (config.knockoutLevel != null && config.knockoutLevel !== '')
    ? Number(config.knockoutLevel)
    : (overrides.knockoutLevel != null ? Number(overrides.knockoutLevel) : null);
  const finalTakeProfit = (config.takeProfitLevel != null && config.takeProfitLevel !== '')
    ? Number(config.takeProfitLevel)
    : (overrides.takeProfitLevel != null ? Number(overrides.takeProfitLevel) : null);

  return {
    action: 'ENTER',
    direction,
    reasons,
    tradeParams: {
      symbol: config.symbol,
      direction,
      stake: config.stake,
      multiplier: config.multiplier,
      duration: null,
      durationUnit: null,
      knockoutLevel: roundPrice(config.symbol, finalKnockout),
      takeProfitLevel: roundPrice(config.symbol, finalTakeProfit),
      contractClass: 'multiplier',
    },
  };
}

function enterDigit(contractType, config, reason) {
  return {
    action: 'ENTER',
    direction: contractType,
    reasons: [reason],
    tradeParams: {
      symbol: config.symbol,
      contractType,
      stake: config.stake,
      duration: config.durationTicks,
      durationUnit: 't',
      contractClass: 'digit',
    },
  };
}

function enterDigitBarrier(contractType, barrier, config, reason) {
  return {
    action: 'ENTER',
    direction: contractType,
    reasons: [reason],
    tradeParams: {
      symbol: config.symbol,
      contractType,
      barrier,
      stake: config.stake,
      duration: config.durationTicks,
      durationUnit: 't',
      contractClass: 'digit',
    },
  };
}

function enterBinary(contractType, config, reason) {
  return {
    action: 'ENTER',
    direction: contractType,
    reasons: [reason],
    tradeParams: {
      symbol: config.symbol,
      contractType,
      stake: config.stake,
      duration: config.durationTicks,
      durationUnit: 't',
      contractClass: 'binary',
    },
  };
}

function enterTouch(touchDirection, barrier, config, reason) {
  const contractType = touchDirection === 'TOUCH' ? 'ONETOUCH' : 'NOTOUCH';
  return {
    action: 'ENTER',
    direction: contractType,
    reasons: [reason],
    tradeParams: {
      symbol: config.symbol,
      contractClass: 'touch',
      contractType,
      touchDirection,
      barrier: String(barrier),
      stake: config.stake,
      duration: config.durationMinutes != null ? Number(config.durationMinutes) : 10,
      durationUnit: 'm',
    },
  };
}

function enterVanilla(direction, barrier, config, reason) {
  const contractType = direction === 'BUY' ? 'VANILLALONGCALL' : 'VANILLALONGPUT';
  return {
    action: 'ENTER',
    direction,
    reasons: [reason],
    tradeParams: {
      symbol: config.symbol,
      contractClass: 'vanilla',
      contractType,
      direction,
      barrier: String(barrier),
      stake: config.stake,
      duration: config.durationMinutes != null ? Number(config.durationMinutes) : 60,
      durationUnit: 'm',
    },
  };
}

function enterTurbo(direction, barrier, config, reason) {
  const contractType = direction === 'BUY' ? 'TURBOSLONG' : 'TURBOSSHORT';
  const takeProfit = config.turboTakeProfit != null && Number(config.turboTakeProfit) > 0
    ? Number(config.turboTakeProfit)
    : null;
  return {
    action: 'ENTER',
    direction,
    reasons: [reason],
    tradeParams: {
      symbol: config.symbol,
      contractClass: 'turbo',
      contractType,
      direction,
      barrier: String(barrier),
      stake: config.stake,
      duration: config.durationMinutes != null ? Number(config.durationMinutes) : 15,
      durationUnit: 'm',
      takeProfit,
    },
  };
}

function enterAccumulator(growthRate, config, reason) {
  const takeProfit = config.accumulatorTakeProfit != null && Number(config.accumulatorTakeProfit) > 0
    ? Number(config.accumulatorTakeProfit)
    : null;
  return {
    action: 'ENTER',
    direction: 'ACCU',
    reasons: [reason],
    tradeParams: {
      symbol: config.symbol,
      contractClass: 'accumulator',
      contractType: 'ACCU',
      growthRate: Number(growthRate),
      stake: config.stake,
      duration: config.durationTicks != null ? Number(config.durationTicks) : 30,
      durationUnit: 't',
      takeProfit,
    },
  };
}

// ════════════════════════════════════════════════════════════════
// ADAPTIVE OVER/UNDER — shared helpers
// ════════════════════════════════════════════════════════════════

function getLosingDigits(side, barrier) {
  const b = Number(barrier);
  const out = [];
  if (side === 'OVER') {
    for (let d = 0; d <= b; d++) out.push(d);
  } else {
    for (let d = b; d <= 9; d++) out.push(d);
  }
  return out;
}

function currentLosingStreak(recentDigits, side, barrier) {
  if (!recentDigits || recentDigits.length === 0) return 0;
  const losingSet = new Set(getLosingDigits(side, barrier));
  let streak = 0;
  for (let i = recentDigits.length - 1; i >= 0; i--) {
    const d = Number(recentDigits[i]);
    if (!Number.isFinite(d)) break;
    if (losingSet.has(d)) streak++;
    else break;
  }
  return streak;
}

function deriveRuleFromObservation(observationDigits, side, barrier, config) {
  const c = config || {};
  const minSamples = Math.max(1, Number(c.adaptiveMinSamplesForLearning) || 10);
  const minTh = Math.max(1, Number(c.adaptiveMinThreshold) || 2);
  const maxTh = Math.max(minTh, Number(c.adaptiveMaxThreshold) || 8);

  if (!Array.isArray(observationDigits) || observationDigits.length < minSamples) {
    return {
      streakThreshold: minTh,
      source: 'default_insufficient',
      sampleSize: observationDigits ? observationDigits.length : 0,
    };
  }

  const losingSet = new Set(getLosingDigits(side, barrier));

  const runs = [];
  let current = 0;
  for (const d of observationDigits) {
    if (losingSet.has(d)) {
      current++;
    } else {
      if (current > 0) runs.push(current);
      current = 0;
    }
  }

  if (runs.length === 0) {
    return {
      streakThreshold: minTh,
      source: 'default_rare',
      sampleSize: observationDigits.length,
      runCount: 0,
    };
  }

  const mean = runs.reduce((a, b) => a + b, 0) / runs.length;
  const sorted = runs.slice().sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const p75 = sorted[Math.floor(sorted.length * 0.75)] || sorted[sorted.length - 1];

  const threshold = Math.max(minTh, Math.min(maxTh, Math.ceil(mean)));

  return {
    streakThreshold: threshold,
    meanRunLength: Number(mean.toFixed(2)),
    medianRunLength: median,
    p75RunLength: p75,
    runCount: runs.length,
    sampleSize: observationDigits.length,
    source: 'adaptive',
  };
}

function ensureAdaptiveState(ctx) {
  const a = ctx.adaptiveState;
  if (!a._initialized) {
    a._initialized = true;
    a.phase = 'observing';
    a.phaseStartedAt = Date.now();
    a.observationDigits = [];
    a.lastSeenSampleSize = Number(ctx.digitView?.sampleSize) || 0;
    a.lastSeenTickAt = Number(ctx.digitView?.lastTickAt) || 0;
    a.derivedRule = null;
    a.observedWins = 0;
    a.observedLosses = 0;
    a.observedClosedTrades = Number(ctx.stats?.closedTrades) || 0;
    a.consecutiveLosses = 0;
    a.inRecovery = false;
    a.recoveryStartedAt = null;
    a.postLossCooldownUntil = 0;
    a.postEntryCooldownUntil = 0;
    a._wasAdaptive = false;
  }
  return a;
}

function accumulateObservation(adaptive, dv, config) {
  const currentSampleSize = Number(dv.sampleSize) || 0;
  const currentLastTickAt = Number(dv.lastTickAt) || 0;

  if (!adaptive.lastSeenTickAt) {
    adaptive.lastSeenTickAt = currentLastTickAt;
    adaptive.lastSeenSampleSize = currentSampleSize;
    return;
  }

  if (currentLastTickAt <= adaptive.lastSeenTickAt) return;

  const recent = dv.recentDigits || [];
  if (recent.length === 0) return;

  const delta = Math.max(1, currentSampleSize - adaptive.lastSeenSampleSize);
  const newDigits = (currentSampleSize > adaptive.lastSeenSampleSize && delta <= recent.length)
    ? recent.slice(-delta)
    : [recent[recent.length - 1]];

  for (const d of newDigits) adaptive.observationDigits.push(d);

  const bufCap = Math.max(50, Number((config || {}).adaptiveMaxObservationBuffer) || 500);
  if (adaptive.observationDigits.length > bufCap) {
    adaptive.observationDigits = adaptive.observationDigits.slice(-bufCap);
  }

  adaptive.lastSeenSampleSize = currentSampleSize;
  adaptive.lastSeenTickAt = currentLastTickAt;
}

function updateAdaptiveRecovery(adaptive, stats, config) {
  const wins = Number(stats.wins) || 0;
  const losses = Number(stats.losses) || 0;
  const closed = Number(stats.closedTrades) || 0;

  if (closed > adaptive.observedClosedTrades) {
    const deltaWins = wins - adaptive.observedWins;
    const deltaLosses = losses - adaptive.observedLosses;

    if (deltaLosses > 0) {
      adaptive.consecutiveLosses += deltaLosses;
      adaptive.inRecovery = true;
      adaptive.recoveryStartedAt = Date.now();
      const cooldownMs = Number(config.adaptiveRecoveryCooldownMs) || 30000;
      adaptive.postLossCooldownUntil = Date.now() + cooldownMs;
    }
    if (deltaWins > 0) {
      adaptive.consecutiveLosses = 0;
      adaptive.inRecovery = false;
    }

    adaptive.observedWins = wins;
    adaptive.observedLosses = losses;
    adaptive.observedClosedTrades = closed;
  }
}

function evaluateAdaptiveBot(ctx, side, barrier) {
  const dv = sanitizeDigitView(ctx.digitView);
  if (!dv) return wait('Corrupt or missing digit data');

  const config = ctx.config;
  const stats = ctx.stats;
  const adaptive = ensureAdaptiveState(ctx);

  updateAdaptiveRecovery(adaptive, stats, config);

  const now = Date.now();
  const adaptiveOn = config.adaptiveEnabled === true;
  const phaseDuration = Number(config.adaptivePhaseDurationMs) || 60000;

  if (adaptiveOn) {
    if (!adaptive._wasAdaptive) {
      adaptive._wasAdaptive = true;
      adaptive.phase = 'observing';
      adaptive.phaseStartedAt = now;
      adaptive.observationDigits = [];
      adaptive.lastSeenSampleSize = Number(dv.sampleSize) || 0;
      adaptive.lastSeenTickAt = Number(dv.lastTickAt) || 0;
      adaptive.derivedRule = null;
    }

    const phaseElapsed = now - adaptive.phaseStartedAt;

    if (adaptive.phase === 'observing') {
      accumulateObservation(adaptive, dv, config);

      if (phaseElapsed >= phaseDuration) {
        adaptive.derivedRule = deriveRuleFromObservation(adaptive.observationDigits, side, barrier, config);
        adaptive.phase = 'trading';
        adaptive.phaseStartedAt = now;
        return wait(
          `${side} ${barrier}: observation complete (${adaptive.observationDigits.length} ticks, ` +
          `threshold=${adaptive.derivedRule.streakThreshold}, source=${adaptive.derivedRule.source}) → TRADING`
        );
      }
      return wait(
        `${side} ${barrier}: observing ${Math.floor(phaseElapsed / 1000)}s/` +
        `${Math.floor(phaseDuration / 1000)}s (${adaptive.observationDigits.length} ticks)`
      );
    }

    if (adaptive.phase === 'trading' && phaseElapsed >= phaseDuration) {
      adaptive.phase = 'observing';
      adaptive.phaseStartedAt = now;
      adaptive.observationDigits = [];
      adaptive.lastSeenSampleSize = Number(dv.sampleSize) || 0;
      adaptive.lastSeenTickAt = Number(dv.lastTickAt) || 0;
      return wait(`${side} ${barrier}: reassess — new observation phase started`);
    }
  } else {
    adaptive._wasAdaptive = false;
    if (!adaptive.derivedRule || adaptive.derivedRule.source !== 'fixed') {
      const minTh = Math.max(1, Number(config.adaptiveMinThreshold) || 2);
      const maxTh = Math.max(minTh, Number(config.adaptiveMaxThreshold) || 8);
      adaptive.derivedRule = {
        streakThreshold: Math.max(minTh, Math.min(maxTh, Number(config.adaptiveDefaultStreakThreshold) || 3)),
        source: 'fixed',
      };
    }
  }

  if (now < adaptive.postLossCooldownUntil) {
    const remaining = Math.ceil((adaptive.postLossCooldownUntil - now) / 1000);
    return wait(`${side} ${barrier}: recovery cooldown ${remaining}s`);
  }
  if (now < adaptive.postEntryCooldownUntil) {
    const remaining = Math.ceil((adaptive.postEntryCooldownUntil - now) / 1000);
    return wait(`${side} ${barrier}: entry cooldown ${remaining}s`);
  }

  const maxLosses = Number(config.adaptiveMaxConsecutiveLosses) || 5;
  if (adaptive.consecutiveLosses >= maxLosses) {
    return wait(
      `${side} ${barrier}: suspended — ${adaptive.consecutiveLosses} consecutive losses ` +
      `(max ${maxLosses}). Manual reset required.`
    );
  }

  const currentStreak = currentLosingStreak(dv.recentDigits, side, barrier);
  const baseThreshold = adaptive.derivedRule.streakThreshold;
  const recoveryMultiplier = Math.max(1, Number(config.adaptiveRecoveryStricterMultiplier) || 1.5);
  const requiredThreshold = adaptive.inRecovery
    ? Math.ceil(baseThreshold * recoveryMultiplier)
    : baseThreshold;

  if (currentStreak < requiredThreshold) {
    const recoveryTag = adaptive.inRecovery ? ` (RECOVERY, stricter)` : '';
    return wait(
      `${side} ${barrier}: losing streak ${currentStreak}/${requiredThreshold}${recoveryTag}`
    );
  }

  const contractType = side === 'OVER' ? 'DIGITOVER' : 'DIGITUNDER';
  const recoveryTag = adaptive.inRecovery ? ', RECOVERY' : '';
  const reason =
    `${side} ${barrier}: ${currentStreak}-tick persistence ` +
    `(threshold=${requiredThreshold}, source=${adaptive.derivedRule.source}${recoveryTag})`;

  const entryCooldownMs = Math.max(0, Number(config.adaptivePostEntryCooldownMs) || 5000);
  adaptive.postEntryCooldownUntil = now + entryCooldownMs;

  return enterDigitBarrier(contractType, barrier, config, reason);
}

// ════════════════════════════════════════════════════════════════
// BOTS — 9 adaptive Over/Under bots
// ════════════════════════════════════════════════════════════════

function makeAdaptiveBot(id, name, side, barrier, description) {
  const theoreticalWinRate = side === 'OVER'
    ? (10 - barrier - 1) / 10
    : barrier / 10;
  return {
    id,
    name,
    description,
    assetClass: 'synthetic_digit',
    contractClass: 'digit',
    baseRate: theoreticalWinRate,
    defaultConfig: {
      // ── Core trade ──
      symbol: '1HZ100V',
      stake: 1,
      durationTicks: 1,

      // ── Adaptive mode ──
      adaptiveEnabled: false,
      adaptivePhaseDurationMs: 60000,
      adaptiveDefaultStreakThreshold: 3,

      // ── Learning parameters (all user-configurable) ──
      adaptiveMinSamplesForLearning: 10,
      adaptiveMinThreshold: 2,
      adaptiveMaxThreshold: 8,
      adaptiveMaxObservationBuffer: 500,

      // ── Recovery behaviour (all user-configurable) ──
      adaptiveMaxConsecutiveLosses: 5,
      adaptiveRecoveryCooldownMs: 30000,
      adaptiveRecoveryStricterMultiplier: 1.5,
      adaptivePostEntryCooldownMs: 5000,

      // ── Override session-level auto-stops (this bot manages itself) ──
      stopAfterLosses: 0,

      // ── Neutralise subsystems that don't apply to adaptive bots ──
      flipEnabled: false,
      shadowWinsRequired: 0,
      shadowObservational: false,
      compoundEnabled: false,
    },
    evaluate(ctx) {
      return evaluateAdaptiveBot(ctx, side, barrier);
    },
  };
}

// ════════════════════════════════════════════════════════════════
// SEQUENCE BOTS — order-of-fire sequencers (no market analysis)
// ════════════════════════════════════════════════════════════════
//
// Shared state lives in ctx.adaptiveState under a _seqInit guard so it
// coexists safely with adaptive bots if a future bot is both. State:
//   step                  — current sequence position (bot-specific shape)
//   lastSeenClosed        — stats.closedTrades at last evaluate() call
//   lastSeenWins          — stats.wins at last evaluate() call
//   lastSeenLosses        — stats.losses at last evaluate() call
//   lastSeenPnl           — stats.pnl at last evaluate() call
//   lastRequestedStake    — stake of the trade we last asked runner to place
//   lastRequestedBarrierKey — 'OVER_3' / 'UNDER_6' / etc.
//   accumulatedLosses     — sum of |realizedProfit| since last WIN
//   lastKnownPayouts      — { 'OVER_3': 1.60, ... } learned from observed wins
//
// On each evaluate() we compare current stats.closedTrades to
// lastSeenClosed. When it grows, a trade has settled — we infer the
// outcome from wins/losses deltas, compute realized PnL from the pnl
// delta, use it to (a) calibrate payout from a win, (b) accumulate loss
// from a loss, then advance the sequence.

// [FIX-SEQUENCE-EXACT-RECOVERY] Conservative assumed payouts for Deriv
// 1-tick digit contracts. Used only until a real payout is observed for
// that barrier. Values are slightly below Deriv's typical payout so the
// calculated recovery stake overshoots a touch (safe direction).
// Real observed payouts override these automatically.
const ASSUMED_PAYOUTS = {
  OVER_0: 1.03,  OVER_1: 1.10,  OVER_2: 1.28,  OVER_3: 1.55,  OVER_4: 1.90,
  OVER_5: 2.30,  OVER_6: 2.90,  OVER_7: 4.00,  OVER_8: 7.00,
  UNDER_1: 7.00, UNDER_2: 4.00, UNDER_3: 2.90, UNDER_4: 2.30, UNDER_5: 1.90,
  UNDER_6: 1.55, UNDER_7: 1.28, UNDER_8: 1.10, UNDER_9: 1.03,
};

function barrierKey(side, barrier) {
  return `${side}_${Number(barrier)}`;
}

function getAssumedPayout(side, barrier) {
  const k = barrierKey(side, barrier);
  const v = ASSUMED_PAYOUTS[k];
  return Number.isFinite(v) && v > 1 ? v : 1.55; // safe middle default
}

function computeRecoveryStake(side, barrier, ctx, a) {
  const baseStake = Math.max(0.35, Number(ctx.config.stake) || 1);
  const accLosses = Math.max(0, Number(a.accumulatedLosses) || 0);
  const buffer = Math.max(0, Number(ctx.config.recoveryProfitBuffer != null ? ctx.config.recoveryProfitBuffer : 1) || 0);

  // No accumulated losses → use base stake
  if (accLosses <= 0.005) {
    return {
      stake: baseStake,
      exact: false,
      reason: `base stake $${baseStake.toFixed(2)} (no accumulated losses)`,
    };
  }

  // Resolve payout: observed (per-barrier) > assumed table
  const key = barrierKey(side, barrier);
  const observed = Number(a.lastKnownPayouts && a.lastKnownPayouts[key]);
  let payout, source;
  if (Number.isFinite(observed) && observed > 1.01 && observed < 20) {
    payout = observed;
    source = 'observed';
  } else {
    payout = getAssumedPayout(side, barrier);
    source = 'assumed';
  }

  // Exact recovery: stake × (payout - 1) = losses + buffer
  const ratio = Math.max(1.01, payout);
  const neededRaw = (accLosses + buffer) / (ratio - 1);
  const needed = Math.round(neededRaw * 100) / 100;

  // Cap at recoveryMaxStake, or maxStake when recoveryMaxStake is 0/unset
  const capConfigured = Number(ctx.config.recoveryMaxStake);
  const maxStake = (Number.isFinite(capConfigured) && capConfigured > 0)
    ? capConfigured
    : (Number(ctx.config.maxStake) > 0 ? Number(ctx.config.maxStake) : 50);

  const capped = Math.min(needed, maxStake);
  const isCapped = needed > maxStake + 0.005;
  const finalStake = Math.max(0.35, Math.round(capped * 100) / 100);

  const capTag = isCapped
    ? ` · CAPPED at $${maxStake.toFixed(2)} (full recovery needs $${needed.toFixed(2)})`
    : '';
  const reason =
    `recover $${accLosses.toFixed(2)} + buffer $${buffer.toFixed(2)} = ` +
    `$${(accLosses + buffer).toFixed(2)} target · payout ${ratio.toFixed(2)} (${source}) ` +
    `→ stake $${finalStake.toFixed(2)}${capTag}`;

  return {
    stake: finalStake,
    exact: !isCapped,
    payout,
    payoutSource: source,
    needed,
    capped: isCapped,
    reason,
  };
}

function ensureSequenceState(ctx, initialStep) {
  const a = ctx.adaptiveState;
  if (!a._seqInit) {
    a._seqInit = true;
    a.step = initialStep;
    a.lastSeenClosed = Number(ctx.stats && ctx.stats.closedTrades) || 0;
    a.lastSeenWins = Number(ctx.stats && ctx.stats.wins) || 0;
    a.lastSeenLosses = Number(ctx.stats && ctx.stats.losses) || 0;
    a.lastSeenPnl = Number(ctx.stats && ctx.stats.pnl) || 0;
    a.lastRequestedStake = 0;
    a.lastRequestedBarrierKey = null;
    a.accumulatedLosses = 0;
    a.lastKnownPayouts = {};
  }
  return a;
}

function evaluateSequenceBot(ctx, botDef) {
  // We don't use digit content, but the runner only calls us when there's
  // a live digit view. Guard against a corrupt payload — wait one cycle.
  if (!ctx.digitView || !ctx.digitView.sampleSize) {
    return wait('Waiting for digit feed');
  }

  const stats = ctx.stats || {};
  const a = ensureSequenceState(ctx, botDef.initialStep);

  const closed = Number(stats.closedTrades) || 0;
  const wins = Number(stats.wins) || 0;
  const losses = Number(stats.losses) || 0;
  const pnl = Number(stats.pnl) || 0;

  // ── Handle stats reset (e.g. user clicked Reset while bot running) ──
  if (closed < a.lastSeenClosed) {
    a.lastSeenClosed = closed;
    a.lastSeenWins = wins;
    a.lastSeenLosses = losses;
    a.lastSeenPnl = pnl;
    a.accumulatedLosses = 0;
    // lastKnownPayouts kept — still valid observations
  }

  // ── Detect trade close → calibrate payout + accumulate loss + advance ──
  if (closed > a.lastSeenClosed) {
    const dW = wins - a.lastSeenWins;
    const dL = losses - a.lastSeenLosses;
    const dPnl = pnl - a.lastSeenPnl;
    const lastResult = dW > dL ? 'WIN' : (dL > dW ? 'LOSS' : null);

    // (1) Calibrate payout from a WIN — payout = 1 + realizedProfit / requestedStake
    if (lastResult === 'WIN' && a.lastRequestedStake > 0 && a.lastRequestedBarrierKey && dPnl > 0) {
      const computedPayout = 1 + (dPnl / a.lastRequestedStake);
      if (computedPayout > 1.01 && computedPayout < 20) {
        a.lastKnownPayouts[a.lastRequestedBarrierKey] = Number(computedPayout.toFixed(4));
      }
    }

    // (2) Update accumulator
    if (lastResult === 'LOSS') {
      a.accumulatedLosses = (Number(a.accumulatedLosses) || 0) + Math.abs(dPnl);
    } else if (lastResult === 'WIN') {
      a.accumulatedLosses = 0;
    }

    // (3) Advance sequence
    botDef.advance(a, lastResult);

    a.lastSeenClosed = closed;
    a.lastSeenWins = wins;
    a.lastSeenLosses = losses;
    a.lastSeenPnl = pnl;
  }

  // ── Defensive: entries > closed means a trade is open or unsettled.
  //    The runner already blocks this via _pendingContracts, but stay safe.
  if ((Number(stats.entries) || 0) > closed) {
    return wait('Previous trade still settling');
  }

  const step = botDef.current(a);
  const contractType = step.side === 'OVER' ? 'DIGITOVER' : 'DIGITUNDER';

  // [FIX-SEQUENCE-EXACT-RECOVERY] Compute escalating stake
  const stakeResult = computeRecoveryStake(step.side, step.barrier, ctx, a);

  // Remember what we requested (used for payout calibration on next win)
  a.lastRequestedStake = stakeResult.stake;
  a.lastRequestedBarrierKey = barrierKey(step.side, step.barrier);

  return {
    action: 'ENTER',
    direction: contractType,
    reasons: [`${step.label} · ${stakeResult.reason}`],
    tradeParams: {
      symbol: ctx.config.symbol,
      contractType,
      barrier: step.barrier,
      stake: stakeResult.stake,
      duration: ctx.config.durationTicks,
      durationUnit: 't',
      contractClass: 'digit',
    },
  };
}

function makeSequenceBot(id, name, description, botDef) {
  return {
    id,
    name,
    description,
    assetClass: 'synthetic_digit',
    contractClass: 'digit',
    baseRate: 0, // no single theoretical rate — depends on step
    defaultConfig: {
      // ── Core trade ──
      symbol: '1HZ100V',
      stake: 1,
      durationTicks: 1,

      // ── [FIX-SEQUENCE-EXACT-RECOVERY] Recovery escalation ──
      // On each loss, the next trade's stake grows so that a single WIN
      // fully recovers ALL accumulated losses + profit_buffer.
      //   stake = (accumulated_losses + profit_buffer) / (payout - 1)
      // Resets to `stake` after any WIN.
      recoveryProfitBuffer: 1,   // $ profit on top of recovered losses
      recoveryMaxStake: 0,       // 0 = fall back to `maxStake` from RISK_DEFAULTS

      // ── Safety: no loss-based auto-stop (user controls this manually) ──
      stopAfterLosses: 0,

      // ── Neutralise everything that would fight the sequence ──
      flipEnabled: false,
      shadowWinsRequired: 0,
      shadowObservational: false,
      compoundEnabled: false,
      recoveryEnabled: false,

      // TP / SL / trailing left at RISK_DEFAULTS so the user can cap
      // total session PnL. Set any to 0 in the form to disable.
    },
    evaluate(ctx) {
      return evaluateSequenceBot(ctx, botDef);
    },
  };
}

// ── Bot 58 definition ──
const BOT_58_SEQ = {
  initialStep: 0,
  current(a) {
    const seq = [
      { side: 'OVER',  barrier: 3, label: 'SEQ 1/3 · OVER 3' },
      { side: 'UNDER', barrier: 6, label: 'SEQ 2/3 · UNDER 6' },
      { side: 'UNDER', barrier: 6, label: 'SEQ 3/3 · UNDER 6' },
    ];
    return seq[a.step % 3];
  },
  advance(a) {
    // Outcomes are ignored — fixed loop.
    a.step = ((Number(a.step) || 0) + 1) % 3;
  },
};

// ── Bot 59 definition ──
const BOT_59_SEQ = {
  initialStep: 'P1',
  current(a) {
    const map = {
      P1:  { side: 'OVER',  barrier: 1, label: 'PRIMARY · OVER 1' },
      P2:  { side: 'UNDER', barrier: 8, label: 'PRIMARY · UNDER 8' },
      REC: { side: 'OVER',  barrier: 3, label: 'RECOVERY · OVER 3' },
    };
    return map[a.step] || map.P1;
  },
  advance(a, result) {
    if (a.step === 'P1') {
      a.step = result === 'WIN' ? 'P2' : 'REC';
    } else if (a.step === 'P2') {
      a.step = result === 'WIN' ? 'P1' : 'REC';
    } else if (a.step === 'REC') {
      if (result === 'WIN') a.step = 'P1';
      // loss → stay REC (retry OVER 3 until it wins)
    }
  },
};

// ── Bot 60 definition ──
const BOT_60_SEQ = {
  initialStep: 'S1',
  current(a) {
    const map = {
      S1: { side: 'OVER',  barrier: 2, label: 'STAGE 1 · OVER 2' },
      S2: { side: 'OVER',  barrier: 3, label: 'STAGE 2 · OVER 3' },
      S3: { side: 'UNDER', barrier: 6, label: 'STAGE 3 · UNDER 6' },
    };
    return map[a.step] || map.S1;
  },
  advance(a, result) {
    if (a.step === 'S1') {
      a.step = result === 'WIN' ? 'S1' : 'S2';
    } else if (a.step === 'S2') {
      a.step = result === 'WIN' ? 'S1' : 'S3';
    } else if (a.step === 'S3') {
      // UNDER 6 is the final recovery stage — win or loss resets to OVER 2.
      a.step = 'S1';
    }
  },
};

const BOTS = {
  adaptive_over_0: makeAdaptiveBot(
    'adaptive_over_0',
    'Adaptive OVER 0',
    'OVER', 0,
    'Adaptive Over 0. Watches runs of zero (the only losing digit for OVER 0). Enters when zero-streak hits the learned threshold. 90% theoretical win rate, very low payout. 1-tick expiry.'
  ),
  adaptive_over_1: makeAdaptiveBot(
    'adaptive_over_1',
    'Adaptive OVER 1',
    'OVER', 1,
    'Adaptive Over 1. Watches runs of digits ≤1. Enters when losing streak hits learned threshold. 80% theoretical win rate. 1-tick expiry.'
  ),
  adaptive_over_2: makeAdaptiveBot(
    'adaptive_over_2',
    'Adaptive OVER 2',
    'OVER', 2,
    'Adaptive Over 2. Watches runs of digits ≤2. Enters when losing streak hits learned threshold. 70% theoretical win rate. 1-tick expiry.'
  ),
  adaptive_over_3: makeAdaptiveBot(
    'adaptive_over_3',
    'Adaptive OVER 3',
    'OVER', 3,
    'Adaptive Over 3. Watches runs of digits ≤3. Enters when losing streak hits learned threshold. 60% theoretical win rate. 1-tick expiry.'
  ),
  adaptive_over_4: makeAdaptiveBot(
    'adaptive_over_4',
    'Adaptive OVER 4',
    'OVER', 4,
    'Adaptive Over 4. Watches runs of digits ≤4. Enters when losing streak hits learned threshold. 50% theoretical win rate, ~2× payout. 1-tick expiry.'
  ),
  adaptive_under_5: makeAdaptiveBot(
    'adaptive_under_5',
    'Adaptive UNDER 5',
    'UNDER', 5,
    'Adaptive Under 5. Watches runs of digits ≥5. Enters when losing streak hits learned threshold. 50% theoretical win rate, ~2× payout. 1-tick expiry.'
  ),
  adaptive_under_6: makeAdaptiveBot(
    'adaptive_under_6',
    'Adaptive UNDER 6',
    'UNDER', 6,
    'Adaptive Under 6. Watches runs of digits ≥6. Enters when losing streak hits learned threshold. 60% theoretical win rate. 1-tick expiry.'
  ),
  adaptive_under_7: makeAdaptiveBot(
    'adaptive_under_7',
    'Adaptive UNDER 7',
    'UNDER', 7,
    'Adaptive Under 7. Watches runs of digits ≥7. Enters when losing streak hits learned threshold. 70% theoretical win rate. 1-tick expiry.'
  ),
  adaptive_under_8: makeAdaptiveBot(
    'adaptive_under_8',
    'Adaptive UNDER 8',
    'UNDER', 8,
    'Adaptive Under 8. Watches runs of digits ≥8. Enters when losing streak hits learned threshold. 80% theoretical win rate. 1-tick expiry.'
  ),

  // ── [FEATURE-SEQUENCE-BOTS] ──
  sequence_over3_under6_double: makeSequenceBot(
    'sequence_over3_under6_double',
    '58 · OVER 3 – UNDER 6 – UNDER 6 Double Trader',
    'Fixed 3-trade sequence: OVER 3 → UNDER 6 → UNDER 6, looping forever. Outcomes ignored for sequence advancement — this bot does not adapt its step order. Stake escalates on losses via exact recovery math (see recoveryProfitBuffer). No shadow, no flip, no compound, no threshold-switch recovery. 1-tick expiry default.',
    BOT_58_SEQ
  ),
  sequence_over1_under8_recover_over3: makeSequenceBot(
    'sequence_over1_under8_recover_over3',
    '59 · OVER 1 – UNDER 8 – Recover OVER 3 Trader',
    'Alternates PRIMARY between OVER 1 and UNDER 8 on each win. Any primary loss triggers the OVER 3 recovery trade. Recovery win → back to OVER 1. Recovery loss → retry OVER 3 at a larger stake (exact recovery math). No analysis, no adaptive logic, no shadow, no compound. 1-tick expiry default.',
    BOT_59_SEQ
  ),
  sequence_over2_over3_under6: makeSequenceBot(
    'sequence_over2_over3_under6',
    '60 · OVER 2 – OVER 3 – Switch to UNDER 6 Trader',
    'Staged escalation bot. Starts OVER 2. Consecutive losses escalate: OVER 2 → OVER 3 → UNDER 6, with each stage using exact recovery stake math. Any win resets to OVER 2 at base stake. UNDER 6 (final stage) resolves to OVER 2 regardless of outcome. No analysis, no adaptive logic, no shadow, no compound. 1-tick expiry default.',
    BOT_60_SEQ
  ),
};

// ── Session-level risk defaults (applied to ALL bots) ──
const RISK_DEFAULTS = {
  botTakeProfit: 20,
  botStopLoss: 10,
  trailingDrawdownPct: 25,
  stopAfterLosses: 3,
  maxStake: 50,
  minRiskReward: 0,
  requireConsensus: false,
  allowedRegimes: [],
  allowedSessions: [],
  flipEnabled: false,
  flipBelowPct: 10,
  flipMinTrades: 20,
  flipStableTrades: 20,
  shadowWinsRequired: 0,
  shadowObservational: false,
  shadowStake: 0.35,
};

for (const id in BOTS) {
  BOTS[id].defaultConfig = Object.assign({}, RISK_DEFAULTS, BOTS[id].defaultConfig);
}

const COMPOUND_DEFAULTS = {
  compoundEnabled: false,
  compoundMaxStake: 10,
  compoundStartAfterWins: 0,
  compoundGrowthRatePct: 25,
  compoundStopAfterWins: 0,
  compoundResetAfterWins: 0,
};

for (const id in BOTS) {
  if (BOTS[id].assetClass === 'synthetic_binary') {
    BOTS[id].defaultConfig = Object.assign({}, COMPOUND_DEFAULTS, BOTS[id].defaultConfig);
  }
}

const RECOVERY_DEFAULTS = {
  recoveryEnabled: false,
  recoveryMode: 'threshold_switch',
  recoveryLossesThreshold: 2,
  recoveryStake: 4,
  recoveryBarrier: 4,
  recoverySide: 'UNDER',
  recoveryTrades: 1,
};

for (const id in BOTS) {
  const ac = BOTS[id].assetClass;
  if (ac === 'synthetic_digit' || ac === 'synthetic_binary') {
    BOTS[id].defaultConfig = Object.assign({}, RECOVERY_DEFAULTS, BOTS[id].defaultConfig);
  }
}

function getBot(id) { return BOTS[id] || null; }
function listBots() { return Object.values(BOTS); }
function listEnabledBots() { return Object.values(BOTS); }

module.exports = {
  BOTS,
  RISK_DEFAULTS,
  COMPOUND_DEFAULTS,
  RECOVERY_DEFAULTS,
  getBot,
  listBots,
  listEnabledBots,
  normalizeSymbol,
  roundPrice,
  getPricePrecision,
  getBarrierPrecision,
  sanitizeDigitView,
};
