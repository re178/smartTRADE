// models/BotRun.js
// One document per executed bot trade.
//
// Written by BotRunner._persistBotRun (create, status=OPEN) and
// updated by BotRunner._onTradeClosed (status=CLOSED, result, pnl, ...).
//
// [FEATURE-RECOVERY] Added 4 fields to support the threshold-switch
//   recovery subsystem:
//     recoveryEnabled        — was the bot started with recovery on?
//     recoveryPhase          — was THIS trade part of a recovery sequence?
//     recoveryStep           — 1-indexed step within the sequence (1..maxTrades)
//     recoveryTriggerCount   — how many times recovery had triggered by entry
//   All fields default to false/null — no migration needed for existing docs.
//
// [FIX-COMPOUND-UI] Added 3 fields to snapshot compound state at entry so
//   historical runs remain readable even after the bot's live stake drifts:
//     compoundEnabled        — was compounding active at entry?
//     compoundStep           — winsSinceReset at entry
//     compoundStakeAtEntry   — the stake the compound engine produced
//
// Strict mode is ON — every field written by runner.js must be declared
// here, or it will be silently dropped.

'use strict';

const mongoose = require('mongoose');

const { Schema } = mongoose;

// ── Sub-schemas ──────────────────────────────────────────────
// entryThesis is a rich object whose shape varies by asset class
// (FX / high-payout vs. digit). We use Mixed for the deep branch but
// pin the top-level fields so they're always queryable.

const EntryThesisSchema = new Schema({
  botId: { type: String, default: null },
  instanceId: { type: String, default: null },
  reasons: { type: [String], default: [] },
  edgeTest: { type: Boolean, default: false },
  session: { type: String, default: null },
  flip: { type: String, default: null },           // 'NORMAL' | 'FLIPPED'
  phaseStats: { type: Schema.Types.Mixed, default: null },

  // FX / high-payout branch
  confidence: { type: Number, default: null },
  direction: { type: String, default: null },
  predictedDirection: { type: String, default: null },
  entryTickNum: { type: Number, default: null },
  expiry: { type: Schema.Types.Mixed, default: null },
  pattern: { type: Schema.Types.Mixed, default: null },
  momentum: { type: Schema.Types.Mixed, default: null },
  volatility: { type: Schema.Types.Mixed, default: null },
  regime: { type: String, default: null },
  regimeConfidence: { type: Number, default: null },
  strategyConsensus: { type: Schema.Types.Mixed, default: null },

  // Digit branch
  digitView: { type: Schema.Types.Mixed, default: null },
  measurementSnapshot: { type: Schema.Types.Mixed, default: null },
}, { _id: false, strict: false });   // strict:false to accept any extra future keys

const ShadowStatsSchema = new Schema({
  wins: { type: Number, default: 0 },
  losses: { type: Number, default: 0 },
  total: { type: Number, default: 0 },
  winRate: { type: Number, default: 0 },
}, { _id: false });

// ── Main schema ──────────────────────────────────────────────
const BotRunSchema = new Schema({
  // ── Identity ──
  botId: { type: String, required: true, index: true },
  instanceId: { type: String, required: true, index: true },
  contractId: { type: String, required: true, index: true },

  // ── Contract snapshot ──
  symbol: { type: String, required: true, index: true },
  side: { type: String, default: null },          // contractType or direction
  contractType: { type: String, default: null },  // DIGITOVER, CALL, MULTUP, ...
  stake: { type: Number, required: true },
  multiplier: { type: Number, default: null },
  duration: { type: Number, default: null },
  durationUnit: { type: String, default: null },  // 't' | 's' | 'm' | 'h'
  barrier: { type: String, default: null },

  // ── Entry / exit prices ──
  entryPrice: { type: Number, default: null },
  closePrice: { type: Number, default: null },
  takeProfitLevel: { type: Number, default: null },
  knockoutLevel: { type: Number, default: null },

  // ── Reasons & thesis ──
  reasons: { type: [String], default: [] },
  entryThesis: { type: EntryThesisSchema, default: null },

  // ── Context at entry ──
  regimeCode: { type: String, default: null },
  session: { type: String, default: null },
  isEdgeTest: { type: Boolean, default: false },

  // ── Shadow snapshot ──
  shadowEnabled: { type: Boolean, default: false },
  shadowSequence: { type: [String], default: [] },   // ['W','L',...]
  shadowStats: { type: ShadowStatsSchema, default: null },
  gateAtEntry: { type: Number, default: null },
  originalGate: { type: Number, default: null },
  gateTightenCount: { type: Number, default: 0 },
  shadowPhase: { type: Boolean, default: false },    // was this a shadow-phase trade?

  // ── [FEATURE-RECOVERY] Recovery snapshot ──
  recoveryEnabled: { type: Boolean, default: false, index: true },
  recoveryPhase: { type: Boolean, default: false },  // was THIS trade part of a recovery?
  recoveryStep: { type: Number, default: null },     // 1..maxTrades
  recoveryTriggerCount: { type: Number, default: null },

  // ── [FIX-COMPOUND-UI] Compound snapshot ──
  compoundEnabled: { type: Boolean, default: false },
  compoundStep: { type: Number, default: null },     // winsSinceReset at entry
  compoundStakeAtEntry: { type: Number, default: null },

  // ── High-payout metadata ──
  payoutPerPoint: { type: Number, default: null },
  growthRate: { type: Number, default: null },
  strikePrice: { type: Number, default: null },
  touchBarrier: { type: Number, default: null },
  touchDirection: { type: String, default: null },

  // ── Lifecycle ──
  openedAt: { type: Date, required: true, index: true, default: Date.now },
  closedAt: { type: Date, default: null },
  status: { type: String, enum: ['OPEN', 'CLOSED', 'CANCELLED'], default: 'OPEN', index: true },
  result: { type: String, enum: ['WIN', 'LOSS', 'BREAKEVEN', null], default: null },
  pnl: { type: Number, default: 0 },
  realizedProfit: { type: Number, default: 0 },
}, {
  timestamps: false,          // openedAt / closedAt are the canonical timestamps
  strict: true,               // every field written by runner.js MUST be declared
  minimize: false,            // keep empty arrays/objects (needed by some renderers)
  versionKey: false,
});

// ── Compound indexes for common queries ─────────────────────
// /bots/:botId/runs (sorted by openedAt desc)
BotRunSchema.index({ botId: 1, openedAt: -1 });

// /bots/instance/:instanceId/runs (sorted by openedAt desc)
BotRunSchema.index({ instanceId: 1, openedAt: -1 });

// _onTradeClosed → BotRun.findOne({ contractId, status: 'OPEN' })
BotRunSchema.index({ contractId: 1, status: 1 });

// /bots/analytics → BotRun.find({ status: 'CLOSED' }).sort({ openedAt: -1 })
BotRunSchema.index({ status: 1, openedAt: -1 });

// Manual-trader / recovery analytics
BotRunSchema.index({ recoveryPhase: 1, openedAt: -1 });

// ── Statics / methods ───────────────────────────────────────
BotRunSchema.statics.findOpenByContract = function (contractId) {
  return this.findOne({ contractId: String(contractId), status: 'OPEN' });
};

BotRunSchema.statics.recentForBot = function (botId, limit = 50) {
  return this.find({ botId }).sort({ openedAt: -1 }).limit(Math.min(limit, 500));
};

BotRunSchema.statics.recentForInstance = function (instanceId, limit = 100) {
  return this.find({ instanceId }).sort({ openedAt: -1 }).limit(Math.min(limit, 500));
};

BotRunSchema.methods.isRecoveryTrade = function () {
  return this.recoveryEnabled === true && this.recoveryPhase === true;
};

BotRunSchema.methods.isShadowTrade = function () {
  return this.shadowPhase === true;
};

// ── Export ──────────────────────────────────────────────────
const BotRun = mongoose.models.BotRun || mongoose.model('BotRun', BotRunSchema);

module.exports = BotRun;
