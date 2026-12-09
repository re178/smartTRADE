// api/botRoutes.js
// Bot lifecycle + run history + FULL ANALYTICS + digit analysis endpoints.
//
// [FEATURE-MANUAL-TRADE] POST /bots/manual/trade — single-shot manual
//   over/under fire. Stateless from the server's perspective.
//
// [FAST-PATH] Proposal pre-warming:
//   POST /bots/manual/prewarm   — start background proposal subscription
//   POST /bots/manual/unprewarm — cancel it
//   The trade endpoint uses a fresh (<500ms) pre-warmed proposal when
//   available, skipping the proposal round-trip to Deriv (~200–300ms
//   saved per trade). If the broker does not support pre-warming (the
//   broker file hasn't been upgraded yet), everything still works via
//   the original cold path.
//
//   Pre-warming is transparent to the frontend — the trade endpoint
//   still accepts the same body and returns the same response shape.

'use strict';

const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const botRunner = require('../core/bots/runner');
const { listBots, getBot } = require('../core/bots/registry');
const BotRun = require('../models/BotRun');
const digitAnalyzer = require('../core/intelligence/digit/analyzer');
const contractService = require('../core/execution/contractService');
const logger = require('../infrastructure/logger') || console;

// ─────────────────────────────────────────────────────────────
// [FAST-PATH] Pre-warm cache — one entry per server
//   { key, proposalId, askPrice, spot, at }
// key = `${symbol}|${side}|${barrier}|${stake}|${ticks}`
// Populated by /bots/manual/prewarm + broker's background subscription.
// Consumed once by /bots/manual/trade; invalidated after use.
// ─────────────────────────────────────────────────────────────
const PREWARM_TTL_MS = 500;
let _prewarm = null;
let _prewarmTimer = null;
let _prewarmKey = null;

// Optional broker methods — present only if core/execution/broker.js has
// the pre-warming patch. Safe to be undefined.
function brokerSupportsPrewarm() {
  try {
    const broker = require('../core/execution/brokerFactory').getBroker('deriv_cfd');
    return !!(broker && typeof broker.prewarmProposal === 'function'
                     && typeof broker.unprewarmProposal === 'function'
                     && typeof broker.consumePrewarmedProposal === 'function');
  } catch (_) { return false; }
}

function prewarmKeyFor(body) {
  const symbol = String(body.symbol || '').toUpperCase();
  const side = String(body.side || '').toUpperCase();
  const barrier = Number(body.barrier);
  const stake = Number(body.stake);
  const ticks = Number(body.ticks) || 1;
  return `${symbol}|${side}|${barrier}|${stake}|${ticks}`;
}

async function startPrewarm(body) {
  if (!brokerSupportsPrewarm()) return { success: false, available: false, error: 'broker does not support pre-warming yet' };

  const key = prewarmKeyFor(body);
  if (_prewarmKey === key && _prewarm && (Date.now() - _prewarm.at) < PREWARM_TTL_MS) {
    return { success: true, available: true, key, reused: true };
  }

  // Cancel any existing pre-warm first
  await stopPrewarm();

  try {
    const broker = require('../core/execution/brokerFactory').getBroker('deriv_cfd');
    const contractType = String(body.side).toUpperCase() === 'OVER' ? 'DIGITOVER' : 'DIGITUNDER';
    const result = await broker.prewarmProposal({
      symbol: body.symbol,
      contractType,
      barrier: Number(body.barrier),
      stake: Number(body.stake),
      duration: Number(body.ticks) || 1,
      durationUnit: 't',
    });
    _prewarmKey = key;
    _prewarm = {
      key,
      proposalId: result.proposalId,
      askPrice: result.askPrice,
      spot: result.spot,
      at: Date.now(),
    };
    // The broker keeps refreshing the underlying proposal; we refresh our
    // snapshot from the broker every 250ms until consumed.
    _prewarmTimer = setInterval(() => {
      try {
        const snap = broker.consumePrewarmedProposal();
        if (snap && snap.proposalId) {
          _prewarm = { key, proposalId: snap.proposalId, askPrice: snap.askPrice, spot: snap.spot, at: Date.now() };
        }
      } catch (_) {}
    }, 250);
    if (typeof _prewarmTimer.unref === 'function') _prewarmTimer.unref();
    return { success: true, available: true, key };
  } catch (err) {
    _prewarm = null; _prewarmKey = null;
    return { success: false, available: true, error: err.message };
  }
}

async function stopPrewarm() {
  if (_prewarmTimer) { clearInterval(_prewarmTimer); _prewarmTimer = null; }
  _prewarm = null;
  _prewarmKey = null;
  if (brokerSupportsPrewarm()) {
    try {
      const broker = require('../core/execution/brokerFactory').getBroker('deriv_cfd');
      await broker.unprewarmProposal();
    } catch (_) {}
  }
}

// ============================================================
// 1. FIXED PATHS
// ============================================================

router.get('/bots', (req, res) => {
  try {
    const bots = listBots().map(b => ({
      id: b.id, name: b.name, description: b.description,
      assetClass: b.assetClass, contractClass: b.contractClass,
      defaultConfig: b.defaultConfig,
    }));
    res.json(bots);
  } catch (err) {
    logger.error('[botRoutes] /bots failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.get('/bots/running', (req, res) => {
  try {
    const list = botRunner.list();
    res.json(Array.isArray(list) ? list : []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/bots/stop-all', (req, res) => {
  try {
    const count = botRunner.stopAll();
    res.json({ success: true, stoppedCount: count });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// 2. EXPORT & CLEAR RUNS
// ============================================================

router.get('/bots/runs/export', async (req, res) => {
  try {
    const runs = await BotRun.find({}).sort({ openedAt: -1 }).lean();
    res.json(runs);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/bots/runs', async (req, res) => {
  try {
    await BotRun.deleteMany({});
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// 3. FULL ANALYTICS ENGINE
// ============================================================
router.get('/bots/analytics', async (req, res) => {
  try {
    const runs = await BotRun.find({ status: 'CLOSED' }).lean();

    const byBot = {};
    const byDay = {};
    const byMonth = {};
    let globalTotalPnL = 0;
    let globalWins = 0;
    let globalLosses = 0;
    let globalTrades = 0;

    runs.forEach(run => {
      const pnl = Number(run.pnl) || 0;
      const isWin = run.result === 'WIN';
      const botId = run.botId;
      const dateObj = new Date(run.closedAt || run.openedAt);

      const dayKey = dateObj.toISOString().slice(0, 10);
      const monthKey = dateObj.toISOString().slice(0, 7);

      globalTotalPnL += pnl;
      globalTrades++;
      if (isWin) globalWins++;
      else if (run.result === 'LOSS') globalLosses++;

      if (!byBot[botId]) {
        byBot[botId] = { botId, trades: 0, wins: 0, losses: 0, pnl: 0, winRate: 0, avgPnl: 0 };
      }
      byBot[botId].trades++;
      byBot[botId].pnl += pnl;
      if (isWin) byBot[botId].wins++;
      else if (run.result === 'LOSS') byBot[botId].losses++;

      if (!byDay[dayKey]) {
        byDay[dayKey] = { date: dayKey, trades: 0, wins: 0, losses: 0, pnl: 0 };
      }
      byDay[dayKey].trades++;
      byDay[dayKey].pnl += pnl;
      if (isWin) byDay[dayKey].wins++;
      else if (run.result === 'LOSS') byDay[dayKey].losses++;

      if (!byMonth[monthKey]) {
        byMonth[monthKey] = { month: monthKey, trades: 0, wins: 0, losses: 0, pnl: 0 };
      }
      byMonth[monthKey].trades++;
      byMonth[monthKey].pnl += pnl;
      if (isWin) byMonth[monthKey].wins++;
      else if (run.result === 'LOSS') byMonth[monthKey].losses++;
    });

    Object.values(byBot).forEach(b => {
      b.winRate = b.trades > 0 ? ((b.wins / b.trades) * 100).toFixed(1) : 0;
      b.avgPnl = b.trades > 0 ? (b.pnl / b.trades).toFixed(2) : 0;
    });

    const globalWinRate = globalTrades > 0 ? ((globalWins / globalTrades) * 100).toFixed(1) : 0;

    res.json({
      summary: {
        totalTrades: globalTrades,
        wins: globalWins,
        losses: globalLosses,
        winRate: globalWinRate,
        totalPnL: globalTotalPnL.toFixed(2),
      },
      bots: Object.values(byBot).sort((a, b) => b.pnl - a.pnl),
      daily: Object.values(byDay).sort((a, b) => new Date(b.date) - new Date(a.date)).slice(0, 30),
      monthly: Object.values(byMonth).sort((a, b) => new Date(b.month) - new Date(a.month)).slice(0, 12),
    });
  } catch (err) {
    logger.error('[botRoutes] Analytics failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// 4. SPECIFIC INSTANCE & BOT ROUTES
// ============================================================

router.get('/bots/instance/:instanceId/runs', async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 100, 500);
    const runs = await BotRun.find({ instanceId: req.params.instanceId })
      .sort({ openedAt: -1 }).limit(limit).lean();
    res.json(runs);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/bots/instance/:instanceId/stop', (req, res) => {
  try {
    const result = botRunner.stop(req.params.instanceId);
    if (!result) return res.status(404).json({ error: 'Instance not found' });
    res.json({ success: true, instance: result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/bots/instance/:instanceId/force-real', async (req, res) => {
  try {
    const result = await botRunner.forceRealTrade(req.params.instanceId);
    if (result.error === 'Instance not found') {
      return res.status(404).json(result);
    }
    return res.status(result.success ? 200 : 400).json(result);
  } catch (err) {
    logger.error('[botRoutes] force-real failed:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/bots/:botId', (req, res) => {
  const bot = getBot(req.params.botId);
  if (!bot) return res.status(404).json({ error: 'Bot not found' });
  res.json({
    id: bot.id, name: bot.name, description: bot.description,
    assetClass: bot.assetClass, contractClass: bot.contractClass,
    defaultConfig: bot.defaultConfig,
  });
});

router.post('/bots/:botId/start', (req, res) => {
  try {
    const instance = botRunner.start(req.params.botId, req.body || {});
    res.json({ success: true, instance });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.get('/bots/:botId/runs', async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 50, 500);
    const runs = await BotRun.find({ botId: req.params.botId })
      .sort({ openedAt: -1 }).limit(limit).lean();
    res.json(runs);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// 5. DIGIT ANALYSIS
// ============================================================

router.get('/digit', (req, res) => {
  try { res.json(digitAnalyzer.getAllViews() || {}); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/digit/:symbol', (req, res) => {
  try {
    const view = digitAnalyzer.getView(req.params.symbol);
    if (!view) return res.status(404).json({ error: 'No digit data for symbol yet' });
    res.json(view);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/digit/:symbol/signal', (req, res) => {
  try { res.json(digitAnalyzer.getLastSignal(req.params.symbol) || { message: 'No signal yet' }); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

// ============================================================
// 6. [FAST-PATH] Manual over/under — pre-warm proposal
// ============================================================
// Starts a background proposal subscription for the params provided.
// The broker keeps the proposal refreshed (~250ms cadence) and we
// snapshot the freshest ID + price. When /bots/manual/trade is called
// within PREWARM_TTL_MS with the same params, the cached proposal is
// consumed → one round-trip to Deriv skipped.
//
// Graceful: if broker has not been upgraded, returns
//   { success: false, available: false, error: '...' }
// and the frontend can ignore it. /bots/manual/trade still works.
router.post('/bots/manual/prewarm', async (req, res) => {
  try {
    const body = req.body || {};
    const symbol = String(body.symbol || '').trim();
    const side = String(body.side || '').toUpperCase();
    const barrier = Number(body.barrier);
    const stake = Number(body.stake);
    const ticks = Number(body.ticks) || 1;

    if (!symbol) return res.status(400).json({ success: false, error: 'Missing symbol' });
    if (side !== 'OVER' && side !== 'UNDER') return res.status(400).json({ success: false, error: 'side must be OVER or UNDER' });
    if (!Number.isInteger(barrier) || barrier < 0 || barrier > 9) return res.status(400).json({ success: false, error: 'barrier must be integer 0-9' });
    if (side === 'OVER' && barrier >= 9) return res.status(400).json({ success: false, error: 'OVER 9 impossible' });
    if (side === 'UNDER' && barrier <= 0) return res.status(400).json({ success: false, error: 'UNDER 0 impossible' });
    if (!Number.isFinite(stake) || stake < 0.35) return res.status(400).json({ success: false, error: 'stake must be >= 0.35' });

    const result = await startPrewarm({ symbol, side, barrier, stake, ticks });
    return res.json(result);
  } catch (err) {
    logger.warn('[ManualTrade] prewarm failed:', err.message);
    return res.status(200).json({ success: false, available: false, error: err.message });
  }
});

router.post('/bots/manual/unprewarm', async (req, res) => {
  try {
    await stopPrewarm();
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================
// 7. [FAST-PATH] Manual over/under — single-shot fire
// ============================================================
// Same public contract as before:
//   Body: { symbol, side, barrier, stake, ticks }
//   Returns: { success, contractId, entryPrice, side, barrier, stake, ticks }
// or { success: false, error }
//
// Internally:
//   1. If a fresh pre-warmed proposal exists for the exact same params,
//      use the fast path (broker.consumePrewarmedProposal → buy).
//   2. Otherwise fall back to the cold path (contractService.placeContract).
//
// The response is fired the moment we have contractId — logger.info runs
// after res.json() so nothing blocks the network write.
router.post('/bots/manual/trade', async (req, res) => {
  try {
    const body = req.body || {};
    const symbol = body.symbol;
    const sideRaw = String(body.side || '').toUpperCase();
    const barrierNum = Number(body.barrier);
    const stakeNum = Number(body.stake);
    const ticksNum = Math.max(1, Math.min(3600, Math.floor(Number(body.ticks) || 1)));

    // ── Validate ──
    if (!symbol || typeof symbol !== 'string') {
      return res.status(400).json({ success: false, error: 'Missing symbol' });
    }
    if (sideRaw !== 'OVER' && sideRaw !== 'UNDER') {
      return res.status(400).json({ success: false, error: 'side must be OVER or UNDER' });
    }
    if (!Number.isInteger(barrierNum) || barrierNum < 0 || barrierNum > 9) {
      return res.status(400).json({ success: false, error: 'barrier must be integer 0-9' });
    }
    if (sideRaw === 'OVER' && barrierNum >= 9) {
      return res.status(400).json({ success: false, error: 'OVER 9 has no winning digits' });
    }
    if (sideRaw === 'UNDER' && barrierNum <= 0) {
      return res.status(400).json({ success: false, error: 'UNDER 0 has no winning digits' });
    }
    if (!Number.isFinite(stakeNum) || stakeNum < 0.35) {
      return res.status(400).json({ success: false, error: 'stake must be >= 0.35' });
    }

    const contractType = sideRaw === 'OVER' ? 'DIGITOVER' : 'DIGITUNDER';
    const usePrewarm = _prewarm
      && _prewarmKey === prewarmKeyFor({ symbol, side: sideRaw, barrier: barrierNum, stake: stakeNum, ticks: ticksNum })
      && (Date.now() - _prewarm.at) < PREWARM_TTL_MS
      && brokerSupportsPrewarm();

    let result;
    let fastPath = false;

    if (usePrewarm) {
      // ── FAST PATH: use the pre-warmed proposal ──
      try {
        const broker = require('../core/execution/brokerFactory').getBroker('deriv_cfd');
        const snap = broker.consumePrewarmedProposal();
        if (snap && snap.proposalId && snap.askPrice) {
          result = await contractService.buyPrewarmedProposal({
            symbol,
            contractType,
            barrier: barrierNum,
            stake: stakeNum,
            duration: ticksNum,
            durationUnit: 't',
            proposalId: snap.proposalId,
            askPrice: snap.askPrice,
            strategy: 'manual_over_under',
            regimeCode: 'NEUTRAL',
            entryThesis: {
              botId: 'manual_over_under',
              instanceId: 'manual-' + Date.now(),
              reasons: [`MANUAL ${sideRaw} ${barrierNum} @ $${stakeNum} · ${ticksNum}t [FAST]`],
              flip: 'NORMAL',
              session: null,
            },
          });
          fastPath = true;
        }
      } catch (fastErr) {
        // Fast path failed — fall through to cold path silently
        logger.debug('[ManualTrade] prewarm consume failed, cold path:', fastErr.message);
      }
      // Consume once
      _prewarm = null;
      _prewarmKey = null;
    }

    if (!result) {
      // ── COLD PATH (unchanged behavior) ──
      result = await contractService.placeContract({
        symbol,
        contractType,
        barrier: barrierNum,
        stake: stakeNum,
        duration: ticksNum,
        durationUnit: 't',
        strategy: 'manual_over_under',
        regimeCode: 'NEUTRAL',
        entryThesis: {
          botId: 'manual_over_under',
          instanceId: 'manual-' + Date.now(),
          reasons: [`MANUAL ${sideRaw} ${barrierNum} @ $${stakeNum} · ${ticksNum}t`],
          flip: 'NORMAL',
          session: null,
        },
      });
    }

    // ── Fire the response immediately, log after ──
    const response = {
      success: true,
      contractId: String(result.contractId),
      entryPrice: result.entryPrice != null ? result.entryPrice : null,
      side: sideRaw,
      barrier: barrierNum,
      stake: stakeNum,
      ticks: ticksNum,
      fastPath,
    };
    res.json(response);

    // Log after response is sent — never blocks the network write
    logger.info(
      `[ManualTrade] ${sideRaw} ${barrierNum} @ $${stakeNum} × ${ticksNum}t on ${symbol} ` +
      `→ ${result.contractId}${fastPath ? ' [FAST]' : ' [COLD]'}`
    );
  } catch (err) {
    logger.error('[ManualTrade] fire failed:', err.message);
    return res.status(400).json({ success: false, error: err.message });
  }
});

module.exports = router;
