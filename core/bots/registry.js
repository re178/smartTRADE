// core/bots/registry.js
// 9 Adaptive Over/Under bots (RTS specification).
//
// Design intent:
//   OBSERVE → IDENTIFY → ESTABLISH CONDITIONS → EXECUTE → REASSESS → ADAPT
//
// Each bot is independent. Over 0-4 and Under 5-8. Each bot learns its
// own entry threshold from live tick behaviour during a 1-minute observation
// window, trades for 1 minute, then re-observes. Recovery is bot-local:
// on loss, entries pause, and re-entry requires a STRICTER threshold than
// the base rule (default 1.5×, configurable). No stake escalation is ever
// applied here — that would be handled at the runner level if enabled,
// and is disabled by default for these bots.
//
// Adaptive OFF: the bot uses adaptiveDefaultStreakThreshold as a fixed
// rule and skips the observation phase entirely — trading begins on the
// first cycle. Adaptive ON: full cycle.
//
// [FIX-ADAPTIVE-CONFIGURABLE] All previously hardcoded thresholds in the
// adaptive logic are now config fields (present in defaultConfig, therefore
// rendered in the form and submitted at Start):
//   adaptiveMinSamplesForLearning      — min ticks before a learned rule is trusted
//   adaptiveMinThreshold               — clamp lower bound for learned threshold
//   adaptiveMaxThreshold               — clamp upper bound for learned threshold
//   adaptiveMaxObservationBuffer       — rolling observation buffer cap
//   adaptiveRecoveryStricterMultiplier — how much stricter the recovery threshold is
//   adaptivePostEntryCooldownMs        — cooldown after every ENTER before the next fire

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
