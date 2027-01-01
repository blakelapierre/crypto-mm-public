import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { fileURLToPath } from 'url';
import { setTimeout as sleep } from 'timers/promises';
import { loadProjectEnv, baseConfig, envNum, envBool, envStr } from '../../shared/env.js';
import { createExchange } from '../../shared/exchange.js';
import { krakenPrivate, krakenPublic } from '../../shared/kraken.js';
import { coinbaseRequest } from '../../shared/coinbase.js';
import { creditBalance } from '../../shared/free-qty.js';
import { fetchLivePortfolio, invalidateLiveCache } from '../../shared/portfolio.js';
import { formatPrice, formatVolume } from '../../shared/sizing.js';
import { postStatus, postFill, pullVenueScan } from '../../shared/status-client.js';
import { snapshotApi } from '../../shared/api-timing.js';
import { refreshFeeTier, feeTierSnap } from '../../shared/fee-tier.js';
import { asQuote, realizedSigma, liqNotionalCap, halfSpread, exitBound, clampToBand, halveToward, backoffSec, feeToBps, applyEntry, entryAvg, opensRisk, touchExit, bookNotional, cashBudget, feeMul, takeBuyBudget, fitOpeningPair, notionalForCarry, holdExitPx, pnlResidual, inventoryMarkPnl, fillScore, unwindAsk, sentHalfBps, adaptiveHalf, exitLossNotional, gradualHoldExit, holdingClass, openingMinHalfBps, costFloorPx, posEffectOf, riskAllowsLoss, stepToward, roundUpReduce, rankByNetEdge, haltPhase, haltTimeoutPx, haltExitBound, widenOpenDecision, openGateWhy, unexplainedJump, dustTopupUsd, bookSlots, openClipUsd, tradableBookTarget, positionAboveMin, roundTripPadBps, roundTripFloorPx, oppositeFloorPx, edgeGate, riskExempt, roundTripNet, pairCooldownMs, churnSignal, lifetimePct, lifetimeHalt, lifeText, resetAllowed, leverageNotch, rankByExpectedEdge, cbTransferAllowed, transferUsd, pendingTrigger, haltRiskAction, bookSlotsScaled, slotClipUsd, loopClipUsd, applyBudgetHalve, coinbaseWantUsd, nameCapBidRoom, idleRelax, marksForPending, krakenOpeningPlan, krakenNotionalRoom, lifeTradingText, dustCanExit, cashTransferJump, drawdownPct, lossHalts, displayCapital, applyCapitalShift, openPending, settleTransfer, clearPendingState, controlResume, statusMoney, accountVsCapital, pairQuotePlan, minAboveRoom, releaseK, releaseStep, releaseQtyForBudget, releaseAllowed, releaseWorstLoss, fundedSlots, countAskCover, bidRoomShare, carryRateBps, accountCarryBps, sessionCapPct, orderWorstUsd, feeTier, mlAfter, freshBookMid, parkStepPlan, dustTopupDecision, migrateLegacyPending, collapseDuplicateJumpPending, recordAutoFill, autoTransferSnapshot, checkAutoTransfers, neutralEquity, stopRoomBudget, anchorActive, followMidQuote, capHysteresis, exitAskPx, migrateDustArmed } from './quote.js';

loadProjectEnv(process.env.BOT_CONFIG || 'configs/as-kraken.env');
process.env.BOT = process.env.BOT || 'as';
const cfg = baseConfig();
if (!cfg.postOnly) throw new Error('POST_ONLY is required');
const ex = createExchange(cfg, new Map());
const VENUE = cfg.exchange === 'coinbase' ? 'coinbase' : 'kraken';
const USERREF = String(envNum('AS_USERREF', 20261011));
const MAX_PAIRS = Math.max(1, envNum('MM_MAX_PAIRS', 2));
const GAMMA = envNum('AS_GAMMA', 40);
const KAPPA = envNum('AS_KAPPA', 1.5);
const TAU = envNum('AS_TAU_MIN', 15);
const MAX_HALF = envNum('MAX_HALF_BPS', 200) / 10000;
const MIN_HALF_BPS = envNum('MIN_HALF_BPS', 0);
const MAX_HOLD_MIN = envNum('AS_MAX_HOLD_MIN', 240);
const MAX_SHIFT = envNum('AS_MAX_SHIFT_BPS', 150) / 10000;
const MIN_RANGE = envNum('VOL_ENTER_PCT', 0.4) / 100;
const LOOP = envNum('AS_LOOP_MS', 20000);
const LIVE = envBool('AS_LIVE', false) && !cfg.dryRun;
const LEV_UTIL = envNum('AS_LEV_UTIL', 0.8);
const CLIPS_PER_SIDE = Math.max(1, envNum('AS_CLIPS_PER_SIDE', 2));
const LIQ_MIN = envNum('AS_LIQ_MIN_PCT', 15) / 100;
const ML_STOP = envNum('AS_MARGIN_LEVEL_STOP', 300);
const ML_CUT = envNum('AS_MARGIN_LEVEL_CUT', 200);
const SESSION_LOSS = envNum('AS_MAX_SESSION_LOSS_PCT', 8) / 100;
const DAY_LOSS = envNum('AS_MAX_DAY_LOSS_PCT', 12) / 100;
const BOOK_TARGET = envNum('BOOK_TARGET_FRAC', 0.9);
const MIN_VOL = envNum('SCAN_MIN_VOL24_USD', 250000);
const MAX_SPREAD = envNum('SCAN_MAX_SPREAD_BPS', 250) / 10000;
const SCAN_EVAL_N = Math.max(1, envNum('SCAN_EVAL_N', 40));
const BUY_REPRICE_BPS = Math.max(1, envNum('AS_BUY_REPRICE_BPS', 25));
const BUY_REPRICE_MAX_BPS = Math.max(BUY_REPRICE_BPS, envNum('AS_BUY_REPRICE_MAX_BPS', 35));
const DUST_TOPUP_BUFFER = Math.max(1, envNum('AS_DUST_TOPUP_BUFFER', 1.3));
const RECENT_CANCEL_TTL_MS = 5 * 60 * 1000;
function buyRepriceTol(sigma) {
  const sigBps = Number(sigma) > 0 ? Number(sigma) * Math.sqrt(TAU) * 10000 : 0;
  const bps = Math.min(BUY_REPRICE_MAX_BPS, Math.max(BUY_REPRICE_BPS, 0.25 * sigBps));
  return bps / 10000;
}
function noteRecentCancel(state, id) {
  if (!state || !id) return;
  state.recentCancels = state.recentCancels || {};
  state.recentCancels[String(id)] = Date.now();
}
const SCAN_TARGET_VOL = envNum('SCAN_TARGET_VOL24_USD', 1000000);
const FEE_BPS = envNum('MAKER_FEE_BPS', VENUE === 'kraken' ? 16 : 40);
const PROFIT_BPS = envNum('AS_PROFIT_BPS', 10);
const ML_HALT = envNum('AS_MARGIN_LEVEL_HALT', 150);
const ML_RESUME = envNum('AS_MARGIN_LEVEL_RESUME', 350);
const MAX_FROM_MID = envNum('AS_MAX_FROM_MID', 0.02);
const SIGMA_K = envNum('AS_SIGMA_K', 1.5);
const MAX_EXIT_LOSS = envNum('AS_MAX_EXIT_LOSS_PCT', 1.5) / 100;
const CLIP_CAP = envNum('CLIP_MAX_USD', 0);
const FEE_BUFFER = envNum('AS_FEE_BUFFER_BPS', 6);
const MIN_EDGE = envNum('AS_MIN_EDGE_BPS', 8);
const MAX_QUOTE_DIST = envNum('AS_MAX_QUOTE_DIST_BPS', 150);
const STOP_SIGMA = envNum('AS_STOP_SIGMA', 3);
const STOP_PCT = envNum('AS_STOP_PCT', 3) / 100;
const HALT_COOLDOWN = envNum('AS_HALT_COOLDOWN_MIN', 60) * 60 * 1000;
const MAX_Q = envNum('AS_MAX_Q', 2);
const DUST_COMBINE_MAX = Math.max(0, envNum('AS_DUST_COMBINE_MAX', 2));
const HALT_HOLD_MS = envNum('AS_HALT_HOLD_H', 6) * 3600 * 1000;
const HALT_MAX_MS = envNum('AS_HALT_MAX_H', 24) * 3600 * 1000;
const HALT_EXIT_LOSS = envNum('AS_HALT_MAX_EXIT_LOSS_PCT', 1.5) / 100;
const HALT_MAX_LEV = envNum('AS_HALT_MAX_LEV', 2);
const HALT_EXTRA_LOSS = envNum('AS_HALT_EXTRA_LOSS_PCT', 2) / 100;
const HALT_MAX_HOLD_H = envNum('AS_HALT_MAX_HOLD_H', 6);
const XFER_PENDING_MS = envNum('AS_XFER_PENDING_MAX_MIN', 30) * 60 * 1000;
const CB_MAX_PAIRS = Math.max(1, envNum('AS_CB_MAX_PAIRS', 6));
const MAX_RESETS = Math.max(0, envNum('AS_MAX_RESETS_PER_DAY', 1));
const RESET_LEV = envNum('AS_RESET_LEV', 2);
const LIFETIME_DD = envNum('AS_LIFETIME_DD_PCT', 25) / 100;
const PAIR_COOLDOWN_MIN = envNum('AS_PAIR_COOLDOWN_MIN', 60);
const SCAN_ALERT_H = envNum('AS_SCAN_ALERT_H', 6);
const CB_NAME_CAP = envNum('AS_CB_NAME_CAP_FRAC', 0.5);
const RELEASE_IDLE_H = envNum('AS_RELEASE_IDLE_H', 12);
const RELEASE_STEP_H = envNum('AS_RELEASE_STEP_H', 2);
const RELEASE_STEP_BPS = envNum('AS_RELEASE_STEP_BPS', 150);
const RELEASE_MAX_LOSS_BPS = envNum('AS_RELEASE_MAX_LOSS_BPS', 800);
const RELEASE_MAX_DAY = envNum('AS_RELEASE_MAX_DAY_PCT', 1.5) / 100;
const MIN_BID_SHARE = envNum('AS_MIN_BID_SHARE', 0.15);
const PARK_STEP_H = envNum('AS_PARK_STEP_H', 6);
const ANCHOR_TTL_H = envNum('AS_ANCHOR_TTL_H', 4);
const ANCHOR_SIGMA_K = envNum('AS_ANCHOR_SIGMA_K', 3);
const ANCHOR_FLAT = envBool('AS_ANCHOR_FLAT_EXPIRE', true);
const PARK_DEEP_MODE = envStr('AS_PARK_DEEP_MODE', 'hold');
const PARK_DEEP_H = envNum('AS_PARK_DEEP_H', 72);
const PARK_DEEP_MAX = envNum('AS_PARK_DEEP_MAX_LOSS_BPS', 0);
const SCAN_MIN_NET = envNum('AS_SCAN_MIN_NET_BPS', MIN_EDGE);
const ROLLOVER_4H = envNum('AS_ROLLOVER_BPS_4H', 2);
const MIN_NET_EDGE = envNum('AS_MIN_NET_EDGE_BPS', 1);
const SANITY_VOL = 25000;
const BOT_NAME = process.env.BOT || 'as';
let makerFeeBps = FEE_BPS;
let feeSource = 'default';
const statePath = path.join(process.cwd(), 'data', 'as-' + VENUE + '.json');
const pairCachePath = path.join(process.cwd(), 'data', 'as-' + VENUE + '.pairs.json');
const lockPath = path.join(process.cwd(), 'data', 'as-' + VENUE + '.lock');
const fillPath = path.join(process.cwd(), 'logs', 'fills-' + BOT_NAME + '.jsonl');
const ledgerPath = path.join(process.cwd(), 'logs', 'ledger-' + BOT_NAME + '.jsonl');
const markoutPath = path.join(process.cwd(), 'logs', 'markouts-' + BOT_NAME + '.jsonl');
const transferPath = path.join(process.cwd(), 'logs', 'transfers-' + BOT_NAME + '.jsonl');
const controlLogPath = path.join(process.cwd(), 'logs', 'control-' + BOT_NAME + '.jsonl');
const controlPath = path.join(process.cwd(), 'data', BOT_NAME + '.control.json');
let bookSample = { at: 0, rows: new Map() };
let bookSampleErrAt = 0;

function ceiling(name) {
  const v = String(process.env[name] ?? 'max').trim().toLowerCase();
  if (!v || v === 'max') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
const LEV_CAP = ceiling('AS_LEVERAGE');
const NOTIONAL_CAP = ceiling('AS_MAX_NOTIONAL');

function loadState() {
  try { return JSON.parse(fs.readFileSync(statePath, 'utf8')); }
  catch { return {}; }
}
function saveState(st) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify(st));
}
function lock() {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  let previous = '';
  try { previous = fs.readFileSync(lockPath, 'utf8').trim(); } catch { /* first start */ }
  if (previous && previous !== String(process.pid)) {
    try { process.kill(Number(previous), 0); console.error('already running pid ' + previous); process.exit(0); }
    catch { /* stale */ }
  }
  fs.writeFileSync(lockPath, String(process.pid));
  const unlock = () => { try { if (fs.readFileSync(lockPath, 'utf8').trim() === String(process.pid)) fs.unlinkSync(lockPath); } catch { /* gone */ } };
  process.on('exit', unlock);
  process.on('SIGTERM', () => { unlock(); process.exit(0); });
  process.on('SIGINT', () => { unlock(); process.exit(0); });
  console.log('restart reason ' + (previous ? 'service' : 'start') + ' pid=' + process.pid);
}
async function krakenOnce(name, params) {
  for (let i = 0; i < 5; i++) {
    try { return await krakenPrivate(cfg, name, params); }
    catch (e) {
      if (!/nonce|rate/i.test(e.message) || i === 4) throw e;
      await sleep(400 + i * 300);
    }
  }
}
function snap(px, inc, side) {
  const tick = Number(inc) > 0 ? Number(inc) : 0.00000001;
  const n = side === 'buy' ? Math.floor(px / tick + 1e-8) * tick : Math.ceil(px / tick - 1e-8) * tick;
  return n;
}
function symbolOf(pair) {
  return String(pair || '').replace(/USD:BTNL$/i, '').replace(/USD$/i, '').replace(/^XBT/, 'BTC').toUpperCase();
}
function orderPairOf(rec, symbol) {
  if (VENUE === 'coinbase') return rec.pair;
  if (rec && rec.orderPair) return rec.orderPair;
  const alt = (rec && rec.altname) || ((symbol || '') + 'USD');
  if (rec && rec.marginOk) return alt + ':BTNL';
  return alt;
}
function heldOrderPair(rec, sym, pos) {
  const raw = pos && pos.venuePair ? String(pos.venuePair) : '';
  if (raw) return raw;
  const alt = (rec && rec.altname) || (sym + 'USD');
  if (pos && (Number(pos.lev) >= 2 || Number(pos.margin) > 0)) return alt + ':BTNL';
  return alt;
}
function loadPairCache() {
  try {
    const raw = JSON.parse(fs.readFileSync(pairCachePath, 'utf8'));
    raw.probes = raw.probes || {};
    raw.deny = raw.deny || {};
    return raw;
  } catch {
    return { probes: {}, deny: {} };
  }
}
function savePairCache(cache) {
  fs.mkdirSync(path.dirname(pairCachePath), { recursive: true });
  fs.writeFileSync(pairCachePath, JSON.stringify(cache));
}
function noteUnknownPair(row) {
  const cache = loadPairCache();
  const now = Date.now();
  const sym = row.symbol;
  const alt = (row && row.altname) || (sym + 'USD');
  cache.probes[sym] = { marginOk: false, orderPair: alt, at: now, reason: 'unknown-pair' };
  cache.deny[sym] = { until: now + 24 * 3600 * 1000, reason: 'unknown-pair', orderPair: (row && row.orderPair) || (alt + ':BTNL') };
  savePairCache(cache);
  console.log('PAIR deny ' + sym + ' reason=unknown-pair');
}
function logMinRoom(state, sym, min, room) {
  state.minRoomLog = state.minRoomLog || {};
  const now = Date.now();
  if (now - (state.minRoomLog[sym] || 0) < 3600 * 1000) return;
  state.minRoomLog[sym] = now;
  if (!(state.minRoomMin > 0) || Number(min) < Number(state.minRoomMin)) state.minRoomMin = Number(min);
  console.log('SCAN reject ' + sym + ' reason=min-gt-room min=$' + Number(min).toFixed(2) + ' room=$' + Number(room).toFixed(2));
  state.lastRejects = state.lastRejects || [];
  const tag = sym + ':min-gt-room';
  if (!state.lastRejects.includes(tag)) state.lastRejects.unshift(tag);
  state.lastRejects = state.lastRejects.slice(0, 12);
}
async function probeMarginPair(row) {
  const alt = row.altname || (row.symbol + 'USD');
  const orderPair = alt + ':BTNL';
  const mid = Number(row.mid) || 0;
  const px = formatPrice(mid > 0 ? mid * 0.5 : 0.01, row.pairDecimals ?? 8);
  const vol = Math.max(Number(row.ordermin) || 0, mid > 0 ? 1 / mid : 0);
  try {
    await krakenOnce('AddOrder', {
      pair: orderPair, type: 'buy', ordertype: 'limit', leverage: '2', oflags: 'post', validate: true,
      price: String(px), volume: String(vol || 1),
    });
    return { marginOk: true, orderPair, reason: '' };
  } catch (e) {
    const msg = String(e.message || e);
    if (/unknown asset pair/i.test(msg)) return { marginOk: false, orderPair: alt, reason: 'unknown-pair' };
    if (/nonce|rate|timeout|unavailable|EService|EGeneral/i.test(msg)) return { marginOk: false, retry: true, reason: '' };
    return { marginOk: true, orderPair, reason: '' };
  }
}
async function confirmMarginPairs(rows) {
  const cache = loadPairCache();
  const now = Date.now();
  const out = [];
  let dirty = false;
  for (const row of rows || []) {
    if (out.length >= MAX_PAIRS) break;
    if (row.marginOk && !row.needsProbe) { out.push(row); continue; }
    if (!row.needsProbe) continue;
    const probe = await probeMarginPair(row);
    if (probe.retry) continue;
    dirty = true;
    if (probe.marginOk) {
      cache.probes[row.symbol] = { marginOk: true, orderPair: probe.orderPair, at: now };
      row.marginOk = true;
      row.longOnly = false;
      row.needsProbe = false;
      row.orderPair = probe.orderPair;
      out.push(row);
    } else {
      const alt = row.altname || (row.symbol + 'USD');
      cache.probes[row.symbol] = { marginOk: false, orderPair: alt, at: now, reason: probe.reason || 'unknown-pair' };
      cache.deny[row.symbol] = { until: now + 24 * 3600 * 1000, reason: probe.reason || 'unknown-pair', orderPair: alt + ':BTNL' };
      console.log('PAIR deny ' + row.symbol + ' reason=' + (probe.reason || 'unknown-pair'));
    }
  }
  if (dirty) savePairCache(cache);
  return out;
}
function median(xs) {
  if (!xs || !xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}
function halfFor(spreadBps, sigma) {
  const floorBps = openingNeedBps();
  return adaptiveHalf({
    feeBps: makerFeeBps,
    profitBps: Math.max(0, floorBps - makerFeeBps),
    sigma: Number(sigma) || 0,
    k: SIGMA_K,
    touchSpreadBps: Number(spreadBps) || 0,
    maxHalfBps: Math.max(MAX_HALF * 10000, floorBps),
  });
}
function openingNeedBps() {
  return openingMinHalfBps({
    feeBps: makerFeeBps, bufferBps: FEE_BUFFER, profitBps: PROFIT_BPS,
    minEdgeBps: MIN_EDGE, minHalfBps: MIN_HALF_BPS,
  });
}
function widenOpen(px, side, mid, inc, needBps, touch, otherTouch, spreadMed) {
  return widenOpenDecision({
    px, side, mid, needBps, touch, otherTouch, maxDistBps: MAX_QUOTE_DIST, inc, spreadMedBps: spreadMed,
  });
}
function gateText(decision) {
  if (!decision || decision.why === 'ok') return '';
  const need = Math.round(Number(decision.need) || 0);
  if (decision.why === 'max-dist') {
    const med = Number(decision.spreadMed) > 0 ? ' spread_med=' + Math.round(Number(decision.spreadMed)) : '';
    return 'max-dist need=' + need + ' dist_touch=' + Math.round(Number(decision.distTouch) || 0) + ' cap=' + Math.round(Number(decision.cap) || 0) + med;
  }
  if (decision.why === 'below-need' && Number(decision.half) + 0.5 < Number(decision.need)) {
    return 'fee-edge half=' + Math.round(Number(decision.half) || 0) + ' need=' + need;
  }
  if (decision.why === 'no-mid') return 'no-mid';
  return openGateWhy(decision);
}
function logGate(state, sym, side, why) {
  const reason = String(why || '').split(' ')[0] || 'other';
  const key = sym + '|' + side + '|' + reason;
  state.gateLog = state.gateLog || {};
  state.gateCounts = state.gateCounts || {};
  state.gateCounts[key] = (state.gateCounts[key] || 0) + 1;
  const now = Date.now();
  if (now - (state.gateLog[key] || 0) < 10 * 60 * 1000) return;
  state.gateLog[key] = now;
  console.log('GATE ' + sym + ' ' + side + ' ' + why);
}
function logClamp(state, sym, side, fromBps, toBps, cap) {
  const key = sym + '|' + side + '|CLAMP';
  state.gateLog = state.gateLog || {};
  const now = Date.now();
  if (now - (state.gateLog[key] || 0) < 10 * 60 * 1000) return;
  state.gateLog[key] = now;
  console.log('CLAMP ' + sym + ' ' + side + ' from=' + Math.round(Number(fromBps) || 0) + 'bp to=' + Math.round(Number(toBps) || 0) + 'bp cap=' + Math.round(Number(cap) || 0));
}
function logAnchorExpire(state, sym, side, px, info) {
  const key = sym + '|' + side + '|' + (info && info.reason) + '|' + px;
  state.anchorLog = state.anchorLog || {};
  if (state.anchorLog[key]) return;
  state.anchorLog[key] = Date.now();
  const ageH = Number(info && info.ageH) || 0;
  const move = Math.round(Number(info && info.moveBps) || 0);
  console.log('ANCHOR expire ' + sym + ' side=' + side + ' px=' + px + ' reason=' + (info && info.reason) + ' age=' + ageH.toFixed(2) + 'h move=' + move + 'bp');
}
function noteSyncSkip(state, sym, side, why, k, target, resting) {
  const key = sym + '|' + (k || 0) + '|' + why;
  state.syncSkipOnce = state.syncSkipOnce || {};
  if (state.syncSkipOnce[key]) return;
  state.syncSkipOnce[key] = 1;
  console.log('SYNC skip ' + sym + ' ' + side + ' why=' + why + ' target=' + target + ' resting=' + resting);
}
function noteStepSent(state, sym, why, k, px, kept) {
  if (why !== 'park' && why !== 'release') return;
  const key = sym + '|' + why + '|' + (k || 0) + '|' + (kept ? 'kept' : 'sent') + '|' + px;
  state.stepOnce = state.stepOnce || {};
  if (state.stepOnce[key]) return;
  state.stepOnce[key] = 1;
  const tag = why === 'park' ? 'PARK step ' : 'RELEASE step ';
  console.log(tag + sym + ' k=' + (k || 0) + (kept ? ' kept=' : ' sent=') + px);
}
function noteSpread(state, sym, bps) {
  if (!(Number(bps) > 0) || !sym) return;
  state.spreads = state.spreads || {};
  const hist = state.spreads[sym] || [];
  hist.push(Number(bps));
  while (hist.length > 360) hist.shift();
  state.spreads[sym] = hist;
}
function warmSpreads(state) {
  if (state.spreadsWarm) return;
  state.spreadsWarm = true;
  const file = path.join(process.cwd(), 'data', 'feed', VENUE === 'kraken' ? 'kraken.json' : 'coinbase.json');
  let row = null;
  try { row = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return; }
  for (const r of (row && row.ranked) || []) {
    const sym = String(r.symbol || '').toUpperCase();
    const bid = Number(r.bid);
    const ask = Number(r.ask);
    const mid = Number(r.mid) || (bid > 0 && ask > 0 ? (bid + ask) / 2 : 0);
    if (!sym || !(bid > 0) || !(ask > bid) || !(mid > 0)) continue;
    const hist = (state.spreads && state.spreads[sym]) || [];
    if (hist.length >= 3) continue;
    const bps = (ask - bid) / mid * 10000;
    noteSpread(state, sym, bps);
    noteSpread(state, sym, bps);
    noteSpread(state, sym, bps);
  }
}
function logTransfer(rec) {
  const usd = Number(rec.usd) || 0;
  const src = rec.source || (rec.inferred ? 'jump' : 'v2');
  if (rec.inferred) console.log('TRANSFER inferred $' + usd.toFixed(2));
  console.log('TRANSFER detect src=' + src + ' usd=' + usd.toFixed(2) + ' id=' + (rec.id || '-'));
  try {
    fs.mkdirSync(path.dirname(transferPath), { recursive: true });
    fs.appendFileSync(transferPath, JSON.stringify({ id: rec.id, type: rec.type, ccy: rec.ccy, amount: rec.amount, usd, source: src, inferred: !!rec.inferred, time: rec.time || new Date().toISOString() }) + '\n');
  } catch { /* keep going */ }
}
function assignState(state, next) {
  const keep = state.orders;
  Object.assign(state, next);
  if (keep && next && next.orders === keep) state.orders = keep;
}
function bookTransfer(state, rec) {
  const { state: next, booked } = settleTransfer(state, rec);
  if (!booked) return false;
  assignState(state, next);
  state.transferBookedLoop = true;
  logTransfer(rec);
  if (state.replacedPending) console.log('TRANSFER replace pending ' + state.replacedPending);
  return true;
}
let openedAutoXfer = 0;
function markPending(state, usd, source, now) {
  const hadPending = Array.isArray(state.transferPendingQueue) ? state.transferPendingQueue.length > 0 : !!state.transferPending;
  const { state: next, opened, id } = openPending(state, usd, source, now);
  if (!opened) return false;
  assignState(state, next);
  if (VENUE === 'coinbase') {
    openedAutoXfer += 1;
    state.autoXferChecks = 0;
    if (!hadPending) state.autoXferBase = state.autoXferPrev ? state.autoXferPrev : null;
  }
  console.log('TRANSFER detect src=' + source + ' usd=' + Number(usd).toFixed(2) + ' id=' + id);
  console.log('TRANSFER pending $' + Number(usd).toFixed(2) + ' source=' + source);
  return true;
}
function haltLossUsed(state, sym) {
  let n = 0;
  for (const [k, v] of Object.entries(state.haltLossPlan || {})) {
    if (k === sym) continue;
    n += Number(v) || 0;
  }
  return n;
}
function quoteMid(state, orderId, sym, timeIso) {
  const rec = state.orderMid && state.orderMid[String(orderId)];
  if (rec && Number(rec.mid) > 0) return Number(rec.mid);
  const t = Date.parse(timeIso) || Date.now();
  let best = 0;
  let bestT = -1;
  for (const h of (state.pxHist && state.pxHist[sym]) || []) {
    if (h && h.t <= t && Number(h.mid) > 0 && h.t >= bestT) { bestT = h.t; best = Number(h.mid); }
  }
  return best;
}
function riskStep(state, key) {
  state.riskSteps = state.riskSteps || {};
  const cur = state.riskSteps[key] || { n: 0, at: Date.now() };
  if (Date.now() - cur.at >= 15 * 60 * 1000) { cur.n += 1; cur.at = Date.now(); }
  state.riskSteps[key] = cur;
  return cur.n;
}
function pxText(n) {
  const x = Number(n);
  if (!(x > 0)) return '-';
  const d = x >= 100 ? 2 : x >= 1 ? 4 : 6;
  return String(Number(x.toFixed(d)));
}
function realizedFeeBps(state) {
  const rows = (state && state.feeSamples) || [];
  let fee = 0;
  let notion = 0;
  for (const r of rows) {
    fee += Number(r.fee) || 0;
    notion += Number(r.n) || 0;
  }
  if (!(notion > 0) || rows.length < 5) return { bps: 0, n: rows.length };
  return { bps: fee / notion * 10000, n: rows.length };
}
function seedFeeSamples(state) {
  if (((state && state.feeSamples) || []).length >= 5) return;
  let text = '';
  try { text = fs.readFileSync(fillPath, 'utf8'); } catch { return; }
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('{')) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row || String(row.liquidity || 'maker') === 'taker') continue;
    const n = Number(row.price) * Number(row.size);
    if (!(Number(row.fee) > 0) || !(n > 0)) continue;
    rows.push({ fee: Number(row.fee), n });
  }
  if (rows.length) state.feeSamples = rows.slice(-20);
}
async function loadMakerFee(state, book) {
  let venueBps = 0;
  let takerBps = 0;
  let vol30 = 0;
  let nextTxt = '-';
  let venueStale = false;
  seedFeeSamples(state);
  try {
    if (VENUE === 'coinbase') {
      const tier = await refreshFeeTier(cfg);
      if (tier && tier.makerBps > 0) {
        venueBps = tier.makerBps;
        takerBps = Number(tier.takerBps) || 0;
        venueStale = !!tier.stale;
        if (state) state.feeCache = { makerBps: tier.makerBps, at: tier.refreshedAt || Date.now(), stale: venueStale };
      } else if (state && state.feeCache && state.feeCache.makerBps > 0) {
        const age = Date.now() - (Number(state.feeCache.at) || 0);
        if (age <= 24 * 3600 * 1000) {
          venueBps = state.feeCache.makerBps;
          venueStale = true;
          const since = state.feeCache.at ? new Date(state.feeCache.at).toISOString() : 'unknown';
          console.warn('FEE tier stale since=' + since);
        }
      }
    } else {
      const pairs = [];
      const addPair = (p) => { if (p && !pairs.includes(p)) pairs.push(p); };
      for (const p of (state && state.feePairs) || []) addPair(p);
      for (const row of Object.values((book && book.positions) || {})) addPair(row.venuePair);
      const tv = await krakenOnce('TradeVolume', pairs.length ? { pair: pairs.slice(0, 12).join(',') } : {});
      const bookFee = (tv && tv.fees_maker) || {};
      for (const row of Object.values(bookFee)) {
        const bps = feeToBps(row && row.fee);
        if (bps > venueBps) venueBps = bps;
        if (row && row.nextfee && row.nextvolume && nextTxt === '-') {
          nextTxt = '$' + Number(row.nextvolume).toFixed(0) + '@' + feeToBps(row.nextfee).toFixed(0) + 'bp';
        }
      }
      const takerBook = (tv && tv.fees) || {};
      for (const row of Object.values(takerBook)) {
        const bps = feeToBps(row && row.fee);
        if (bps > takerBps) takerBps = bps;
      }
      vol30 = Number(tv && tv.volume) || 0;
      if (tv && tv.fees_maker && Object.keys(tv.fees_maker).length) feeSource = 'venue';
    }
  } catch (e) {
    console.warn('fee', e.message);
    const snap = feeTierSnap();
    if (snap && snap.makerBps > 0) venueBps = snap.makerBps;
  }
  const realized = realizedFeeBps(state);
  const prevFee = Number(state && state.feeBps) || 0;
  const tierPick = feeTier({ venue: venueBps, realized: realized.bps, config: FEE_BPS, fills: realized.n, stale: venueStale });
  makerFeeBps = tierPick.maker > 0 ? tierPick.maker : FEE_BPS;
  feeSource = tierPick.src;
  if (realized.n >= 10 && venueBps > 0 && realized.bps > venueBps + 3 && realized.bps > makerFeeBps + 1e-9) {
    makerFeeBps = realized.bps;
    feeSource = 'fills';
    console.log('FEE drift realized=' + realized.bps.toFixed(1) + 'bp');
  }
  if (prevFee > 0 && makerFeeBps + 15 < prevFee - 1e-9) {
    console.log('FEE drop old=' + prevFee.toFixed(2) + ' new=' + makerFeeBps.toFixed(2) + ' src=' + feeSource);
  }
  if (feeSource === 'default' && !(venueBps > 0) && realized.n < 5) console.warn('FEE tier source=default venue and fills unavailable');
  if (state) {
    state.feeBps = makerFeeBps;
    state.feeSrc = feeSource;
    state.takerBps = takerBps;
  }
  console.log('FEE tier maker=' + makerFeeBps.toFixed(2) + 'bp taker=' + (takerBps ? takerBps.toFixed(2) + 'bp' : '-') + ' vol30=$' + vol30.toFixed(0) + ' next=' + nextTxt + ' src=' + feeSource);
  console.log('maker fee ' + makerFeeBps.toFixed(2) + 'bp source=' + feeSource + ' profit ' + PROFIT_BPS + 'bp minHalf ' + (makerFeeBps + PROFIT_BPS).toFixed(2) + 'bp');
}
function levWant(row, side) {
  const max = side === 'sell' ? Number(row.maxLevSell || row.maxLev || 2) : Number(row.maxLevBuy || row.maxLev || 2);
  if (!(max >= 2)) return 0;
  return LEV_CAP ? Math.min(LEV_CAP, max) : max;
}
function clipFor(equity, lev) {
  const utilRoom = equity * Math.max(lev, 1) * LEV_UTIL;
  const liqRoom = VENUE === 'kraken' ? liqNotionalCap(equity, Math.max(lev, 1), LIQ_MIN) : equity;
  let room = Math.min(utilRoom, liqRoom);
  if (NOTIONAL_CAP) room = Math.min(room, NOTIONAL_CAP);
  return Math.max(1, room / (MAX_PAIRS * CLIPS_PER_SIDE));
}

async function probeLev(row, side, mid) {
  const want = levWant(row, side);
  const steps = (row.levSteps && row.levSteps.length ? row.levSteps : [want]).filter((n) => n <= want && n >= 2);
  const list = steps.length ? steps : [want];
  for (const lev of list) {
    try {
      await krakenOnce('AddOrder', {
        pair: row.orderPair, type: side, ordertype: 'limit', leverage: String(lev), oflags: 'post', validate: true,
        price: String(formatPrice(side === 'buy' ? mid * 0.5 : mid * 1.5, row.pairDecimals)),
        volume: String(Math.max(Number(row.ordermin) || 0, mid > 0 ? 1 / mid : 0)),
      });
      return lev;
    } catch (e) {
      if (/leverage/i.test(e.message)) continue;
      return lev;
    }
  }
  return list[list.length - 1] || 2;
}

function noteFill(state, row) {
  state.seenFills = state.seenFills || {};
  if (!row.venueFillId || state.seenFills[row.venueFillId]) return false;
  state.seenFills[row.venueFillId] = row.time;
  const ids = Object.keys(state.seenFills);
  if (ids.length > 400) delete state.seenFills[ids[0]];
  if (row.capture != null && Number.isFinite(Number(row.capture))) state.makerCapture = (state.makerCapture || 0) + Number(row.capture);
  state.fees = (state.fees || 0) + (row.fee || 0);
  state.fillCount = (Number(state.fillCount) || 0) + 1;
  recordAutoFill(state, row);
  state.fillTimes = state.fillTimes || [];
  state.fillTimes.push(Date.parse(row.time) || Date.now());
  const prev = state.entry && state.entry[row.symbol];
  const effect = posEffectOf({
    longQty: prev && prev.longQty, shortQty: prev && prev.shortQty, side: row.side, size: row.size,
  });
  row.posEffect = effect;
  if (effect === 'reduce' || effect === 'close' || effect === 'flip') {
    const buy = String(row.side || '').toLowerCase() === 'buy';
    const have = buy ? Number(prev && prev.shortQty) || 0 : Number(prev && prev.longQty) || 0;
    const closeQty = Math.min(have, Number(row.size) || 0);
    const avg = buy ? entryAvg(prev, 'short') : entryAvg(prev, 'long');
    row.realized = roundTripNet({
      entry: avg, exit: Number(row.price), qty: closeQty, feeBps: makerFeeBps, side: buy ? 'short' : 'long',
    });
    if ((effect === 'close' || effect === 'flip') && closeQty > 0) {
      const now = Date.now();
      state.recentTrips = state.recentTrips || [];
      state.recentTrips.push({ t: now, sym: row.symbol, net: row.realized });
      state.recentTrips = state.recentTrips.filter((t) => now - t.t < 48 * 3600 * 1000);
      if (row.realized < 0) {
        state.pairLosses = state.pairLosses || {};
        const arr = (state.pairLosses[row.symbol] || []).filter((t) => now - t < 24 * 3600 * 1000);
        arr.push(now);
        state.pairLosses[row.symbol] = arr;
        const cd = pairCooldownMs({ losing: true, losses24h: arr.length, cooldownMin: PAIR_COOLDOWN_MIN });
        state.pairCooldown = state.pairCooldown || {};
        state.pairCooldown[row.symbol] = now + cd;
      }
    }
  }
  state.lastFill = state.lastFill || {};
  state.lastFill[row.symbol] = { side: row.side, price: row.price, time: row.time, size: row.size };
  state.lastFillAt = state.lastFillAt || {};
  state.lastFillAt[row.symbol] = Date.parse(row.time) || Date.now();
  if (String(row.side || '').toLowerCase() === 'buy') {
    if (state.fundsTwice) delete state.fundsTwice[row.symbol];
    if (state.fundsHits) delete state.fundsHits[row.symbol];
  }
  if (String(row.side || '').toLowerCase() === 'sell') {
    if (state.dustArmed) delete state.dustArmed[row.symbol];
    if (state.dustArmedAt) delete state.dustArmedAt[row.symbol];
  }
  if (String(row.liquidity || 'maker') !== 'taker' && Number(row.fee) > 0 && Number(row.price) > 0 && Number(row.size) > 0) {
    state.feeSamples = state.feeSamples || [];
    state.feeSamples.push({ fee: Number(row.fee), n: Number(row.price) * Number(row.size) });
    if (state.feeSamples.length > 20) state.feeSamples.splice(0, state.feeSamples.length - 20);
  }
  const meta = state.knownIds && row.orderId && state.knownIds[String(row.orderId)];
  if (meta && meta.why === 'release') {
    row.reason = 'release';
    row.releaseStep = meta.releaseStep || 0;
    const loss = Number(row.realized) < 0 ? -Number(row.realized) : 0;
    row.releaseLoss = loss;
    state.releaseLoss = (Number(state.releaseLoss) || 0) + loss;
    state.releaseN = (Number(state.releaseN) || 0) + 1;
    const day = new Date().toISOString().slice(0, 10);
    state.releaseDay = state.releaseDay && state.releaseDay.day === day ? state.releaseDay : { day, usd: 0 };
    state.releaseDay.usd += loss;
  }
  const next = applyEntry(prev, row);
  state.entry = state.entry || {};
  if (!(Number(next.longQty) > 1e-10) && !(Number(next.shortQty) > 1e-10) && Math.abs(Number(next.realizedMark) || 0) > 1e-12) next.closed = true;
  state.entry[row.symbol] = next;
  state.pairStats = state.pairStats || {};
  const ps = state.pairStats[row.symbol] || { fills: 0, capture: 0, fees: 0, realized: 0 };
  ps.fills += 1;
  ps.capture += Number(row.capture) || 0;
  ps.fees += Number(row.fee) || 0;
  ps.realized += Number(row.realized) || 0;
  state.pairStats[row.symbol] = ps;
  state.pairWindow = state.pairWindow || {};
  const nowFill = Date.now();
  const windowRows = (state.pairWindow[row.symbol] || []).filter((x) => nowFill - x.t < 3600 * 1000);
  windowRows.push({ t: nowFill, fee: Number(row.fee) || 0, capture: Number(row.capture) || 0 });
  state.pairWindow[row.symbol] = windowRows;
  const winFees = windowRows.reduce((s, x) => s + x.fee, 0);
  const winCap = windowRows.reduce((s, x) => s + x.capture, 0);
  if (churnSignal({ fills: windowRows.length, fees: winFees, capture: winCap })) {
    state.churnLogged = state.churnLogged || {};
    if (nowFill - (state.churnLogged[row.symbol] || 0) > 3600 * 1000) {
      state.churnLogged[row.symbol] = nowFill;
      console.log('CHURN ' + row.symbol + ' fills=' + windowRows.length + ' fees=$' + winFees.toFixed(2) + ' capture=$' + winCap.toFixed(2));
      state.pairCooldown = state.pairCooldown || {};
      state.pairCooldown[row.symbol] = nowFill + pairCooldownMs({ losing: true, losses24h: 1, cooldownMin: PAIR_COOLDOWN_MIN });
    }
  }
  state.fillOrders = state.fillOrders || [];
  if (row.orderId) state.fillOrders.push(String(row.orderId));
  if (state.fillOrders.length > 2000) state.fillOrders.splice(0, state.fillOrders.length - 2000);
  state.markouts = state.markouts || [];
  state.markouts.push({
    id: row.venueFillId, symbol: row.symbol, side: row.side, price: row.price, size: row.size,
    time: row.time, fillMid: row.mid || row.price, fee: row.fee || 0,
  });
  fs.mkdirSync(path.dirname(fillPath), { recursive: true });
  fs.appendFileSync(fillPath, JSON.stringify(row) + '\n');
  postFill(row);
  console.log('  FILL ' + row.side + ' ' + row.symbol + ' ' + row.size + ' @ ' + row.price + ' ' + row.liquidity);
  return true;
}

async function pollFills(state, mids) {
  if (VENUE === 'kraken') {
    const start = state.fillCursor || Math.floor(Date.now() / 1000) - 6 * 3600;
    const closed = await krakenOnce('ClosedOrders', { start });
    let newest = start;
    for (const [id, o] of Object.entries((closed && closed.closed) || {})) {
      if (String(o.userref || '') !== USERREF) continue;
      const d = o.descr || {};
      const exec = Number(o.vol_exec || 0);
      const prev = (state.exec && state.exec[id]) || 0;
      if (exec > prev + 1e-12) {
        const px = Number(d.price || o.price || 0);
        const sym = symbolOf(d.pair);
        const timeIso = new Date((Number(o.closetm) || Date.now() / 1000) * 1000).toISOString();
        const mid = quoteMid(state, id, sym, timeIso);
        const venueFillId = id + ':' + exec;
        if (!(state.seenFills && state.seenFills[venueFillId]) && !(mid > 0)) console.log('CAPTURE missing ' + id);
        const side = String(d.type || '').toLowerCase();
        const delta = exec - prev;
        const capture = mid > 0 ? (side === 'buy' ? mid - px : px - mid) * delta : null;
        noteFill(state, {
          venueFillId, time: timeIso,
          symbol: sym, side, price: px, size: delta, fee: Number(o.fee || 0), feeCcy: 'USD',
          liquidity: 'maker', orderId: id, leverage: Number(String(d.leverage || '').split(':')[0]) || 0,
          capture, mid: mid || null,
        });
      }
      state.exec = state.exec || {};
      state.exec[id] = exec;
      newest = Math.max(newest, Number(o.closetm) || 0);
    }
    state.fillCursor = Math.max(start, newest - 120);
    return;
  }
  const data = await coinbaseRequest(cfg, 'GET', '/api/v3/brokerage/orders/historical/fills?limit=50');
  for (const f of data.fills || []) {
    const cid = String(f.client_order_id || '');
    if (!cid.startsWith('as-cb-') && !(state.knownIds && state.knownIds[f.order_id])) continue;
    const px = Number(f.price || 0);
    const sz = Number(f.size || 0);
    const sym = String(f.product_id || '').split('-')[0].toUpperCase();
    const side = String(f.side || '').toLowerCase();
    const timeIso = f.trade_time || new Date().toISOString();
    const venueFillId = f.trade_id || f.entry_id;
    const mid = quoteMid(state, f.order_id, sym, timeIso);
    if (!(state.seenFills && state.seenFills[venueFillId]) && !(mid > 0)) console.log('CAPTURE missing ' + (f.order_id || sym));
    noteFill(state, {
      venueFillId, time: timeIso,
      symbol: sym, side, price: px, size: sz, fee: Number(f.commission || 0), feeCcy: 'USDC',
      liquidity: String(f.liquidity_indicator || 'MAKER').toLowerCase().includes('taker') ? 'taker' : 'maker',
      orderId: f.order_id, leverage: 0,
      capture: mid > 0 ? (side === 'buy' ? mid - px : px - mid) * sz : null, mid: mid || null,
    });
  }
}

function feeAlreadyOnFill(state, row) {
  const ids = [row && row.refid, row && row.ordertxid, row && row.tradeid].filter(Boolean).map(String);
  if (!ids.length) return false;
  const known = state.fillOrders || [];
  return ids.some((id) => known.includes(id));
}
function attributeCarry(state, row, usd, positions) {
  if (!(usd > 0)) return;
  state.carry = state.carry || {};
  const sym = symbolOf(row && row.asset);
  const t = Number(row && row.time) > 0 ? Number(row.time) * 1000 : Date.now();
  const bump = (slot) => {
    slot.usd += usd;
    if (!(slot.since > 0) || t < slot.since) slot.since = t;
  };
  if (sym && positions && positions[sym]) {
    const c = state.carry[sym] || { usd: 0, since: t };
    bump(c);
    state.carry[sym] = c;
    return;
  }
  state.carryAccount = state.carryAccount || { usd: 0, since: t, notional: 0 };
  bump(state.carryAccount);
}
function appendLedger(id, type, row) {
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  fs.appendFileSync(ledgerPath, JSON.stringify({ id, type, row }) + '\n');
}
function ingestLedger(state, id, type, row, positions) {
  state.seenLedgers = state.seenLedgers || {};
  state.ledgerWritten = state.ledgerWritten || {};
  if (!state.ledgerWritten[id]) {
    appendLedger(id, type, row);
    state.ledgerWritten[id] = true;
  }
  if (state.seenLedgers[id]) return;
  const amt = Number(row.amount || 0);
  const fee = Number(row.fee || 0);
  if (type === 'deposit' || type === 'withdrawal') {
    const usd = Number(amt) || 0;
    if (usd) bookTransfer(state, { id, type, ccy: (row && row.asset) || 'USD', amount: usd, usd, source: 'ledger', time: row && row.time ? new Date(Number(row.time) * 1000).toISOString() : new Date().toISOString() });
    else state.seenLedgers[id] = true;
    return;
  }
  if (type === 'rollover') {
    let carry = Math.abs(Math.min(0, amt));
    if (fee > 0 && Math.abs(fee - carry) > 1e-8) carry += fee;
    if (carry > 0) {
      state.fundingBorrow = (state.fundingBorrow || 0) + carry;
      attributeCarry(state, row, carry, positions);
    }
    state.seenLedgers[id] = true;
    return;
  }
  if (type !== 'margin') {
    state.seenLedgers[id] = true;
    return;
  }
  if (feeAlreadyOnFill(state, row)) {
    state.seenLedgers[id] = true;
    return;
  }
  const age = Date.now() / 1000 - Number(row.time || 0);
  if (fee > 0 && age < 600) return;
  if (fee > 0) {
    console.log('LEDGER orphan ' + (row.refid || id));
    state.fees = (state.fees || 0) + fee;
  }
  if (amt) state.ledgerPnl = (state.ledgerPnl || 0) + amt;
  state.seenLedgers[id] = true;
}
async function rememberTradeIds(state, start) {
  const known = new Set(state.fillOrders || []);
  for (let ofs = 0; ofs < 1000; ofs += 50) {
    let page;
    try { page = await krakenOnce('TradesHistory', { start, ofs }); }
    catch { break; }
    const trades = (page && page.trades) || {};
    const ids = Object.keys(trades);
    if (!ids.length) break;
    for (const [tid, t] of Object.entries(trades)) {
      known.add(String(tid));
      if (t && t.ordertxid) known.add(String(t.ordertxid));
    }
    if (ids.length < 50) break;
  }
  state.fillOrders = [...known].slice(-4000);
}
async function pollTransfers(state, positions) {
  state.transferThisLoop = 0;
  if (VENUE === 'kraken') {
    const origin = Math.floor(Date.parse(state.startTime || new Date().toISOString()) / 1000) || Math.floor(Date.now() / 1000) - 86400;
    const start = state.fundingReplay ? origin : (state.ledgerCursor || origin);
    try { await rememberTradeIds(state, start); } catch { /* fills still match by order id */ }
    let sawRollover = !state.fundingReplay;
    for (const type of ['deposit', 'withdrawal', 'rollover', 'margin']) {
      let page;
      try { page = await krakenOnce('Ledgers', { start, type }); }
      catch { continue; }
      if (type === 'rollover') sawRollover = true;
      for (const [id, row] of Object.entries((page && page.ledger) || {})) ingestLedger(state, id, type, row, positions);
    }
    state.ledgerCursor = Math.floor(Date.now() / 1000) - 60;
    if (sawRollover) state.fundingReplay = false;
    return;
  }
  await pollCoinbaseTransfers(state, positions);
}
function quoteCcy(code) {
  const c = String(code || '').toUpperCase();
  return c === 'USD' || c === 'USDC' || c === String(cfg.quote || '').toUpperCase();
}
function logTransferError(state, ccy, err) {
  const raw = String((err && err.message) || err || 'error');
  const status = (raw.match(/Coinbase (\d{3})/) || raw.match(/\b(\d{3})\b/) || [])[1] || 'err';
  const msg = raw.replace(/bearer\s+\S+/ig, '').replace(/key|secret|authorization/ig, '').slice(0, 160);
  state.transferErrAt = state.transferErrAt || {};
  const now = Date.now();
  if (now - (state.transferErrAt[ccy] || 0) < 10 * 60 * 1000) return;
  state.transferErrAt[ccy] = now;
  console.log('TRANSFER error ' + ccy + ' ' + status + ' ' + msg);
}
async function coinbaseAccounts() {
  let path = '/v2/accounts?limit=100';
  const out = [];
  for (let i = 0; i < 20 && path; i++) {
    const page = await coinbaseRequest(cfg, 'GET', path);
    for (const acct of (page && page.data) || []) if (acct && acct.id) out.push(acct);
    const next = page && page.pagination && page.pagination.next_uri;
    path = next ? String(next).replace(/^https:\/\/api\.coinbase\.com/i, '') : '';
  }
  return out;
}
async function pollCoinbaseTransfers(state, positions) {
  state.seenLedgers = state.seenLedgers || {};
  state.cbTxCursor = state.cbTxCursor || {};
  if (!state.transferSourceLogged) state.transferSourceLogged = 'pending';
  const now = Date.now();
  if (state.v2Denied && now - (state.v2ScopeLogAt || 0) < 3600 * 1000) {
    await pollCoinbaseV3Balances(state);
    if (state.transferSourceLogged === 'v3') state.transferBlind = false;
    return;
  }
  state.v2Denied = false;
  let accts = [];
  try {
    accts = await coinbaseAccounts();
    state.transferFailStreak = 0;
    state.transferBlind = false;
  } catch (e) {
    const msg = String((e && e.message) || e || '');
    if (/Coinbase 401|Coinbase 403/.test(msg)) {
      const now = Date.now();
      if (now - (state.v2ScopeLogAt || 0) > 3600 * 1000) {
        state.v2ScopeLogAt = now;
        console.log('TRANSFER v2 scope-missing');
      }
      state.v2Denied = true;
      state.transferBlind = false;
      await pollCoinbaseV3Balances(state);
      return;
    }
    state.transferFailStreak = (Number(state.transferFailStreak) || 0) + 1;
    logTransferError(state, 'accounts', e);
    if (state.transferFailStreak >= 3) state.transferBlind = true;
    await pollCoinbaseV3Balances(state);
    if (state.transferSourceLogged === 'v3') state.transferBlind = false;
    return;
  }
  const rows = [];
  const seenCcy = new Set();
  for (const acct of accts) {
    const ccy = String((acct.currency && acct.currency.code) || acct.currency || '').toUpperCase();
    const bal = Math.abs(Number(acct.balance && acct.balance.amount) || 0);
    seenCcy.add(ccy);
    if (quoteCcy(ccy) || bal > 0 || (positions && positions[ccy])) rows.push({ id: acct.id, ccy });
  }
  for (const ccy of ['USD', 'USDC', String(cfg.quote || '').toUpperCase()]) {
    if (!ccy || seenCcy.has(ccy)) continue;
    const acct = accts.find((a) => String((a.currency && a.currency.code) || a.currency || '').toUpperCase() === ccy);
    if (acct && acct.id) rows.push({ id: acct.id, ccy });
  }
  if (state.transferSourceLogged === 'pending') {
    console.log('TRANSFER source=v2 accounts=' + rows.length);
    state.transferSourceLogged = 'v2';
  }
  const origin = Date.parse(state.startTime || '') || 0;
  let failures = 0;
  for (const acct of rows) {
    const cursor = state.cbTxCursor[acct.id] || '';
    let path = '/v2/accounts/' + acct.id + '/transactions?limit=100';
    let newest = cursor;
    let failed = false;
    for (let page = 0; page < 10 && path; page++) {
      let tx;
      try { tx = await coinbaseRequest(cfg, 'GET', path); }
      catch (e) {
        failed = true;
        failures += 1;
        logTransferError(state, acct.ccy || acct.id, e);
        break;
      }
      let stop = false;
      for (const t of (tx && tx.data) || []) {
        const type = String(t.type || '').toLowerCase();
        const ts = Date.parse(t.created_at || '') || 0;
        const stamp = (t.created_at || '') + '|' + (t.id || '');
        if (stamp > newest) newest = stamp;
        if (cursor && stamp <= cursor) { stop = true; continue; }
        if (origin && ts && ts + 120000 < origin) { stop = true; continue; }
        if (!cbTransferAllowed(type)) continue;
        if (!t.id || state.seenLedgers[t.id]) continue;
        const raw = Number(t.amount && t.amount.amount);
        if (!raw) continue;
        let px = 1;
        if (!quoteCcy(acct.ccy)) {
          px = positions && positions[acct.ccy] && Number(positions[acct.ccy].mid);
          if (!(px > 0)) continue;
        }
        const usd = transferUsd({ amount: raw, px, status: t.status || 'completed' });
        if (!usd) continue;
        bookTransfer(state, {
          id: t.id, type, ccy: acct.ccy, amount: raw, usd, source: 'v2',
          time: t.created_at || new Date().toISOString(),
        });
      }
      if (stop) break;
      const next = tx && tx.pagination && tx.pagination.next_uri;
      path = next ? String(next).replace(/^https:\/\/api\.coinbase\.com/i, '') : '';
    }
    if (!failed && newest) state.cbTxCursor[acct.id] = newest;
  }
  if (failures > 0 && failures >= rows.length && rows.length) {
    state.transferFailStreak = (Number(state.transferFailStreak) || 0) + 1;
    if (state.transferFailStreak >= 3) {
      state.transferBlind = true;
      await pollCoinbaseV3Balances(state);
    }
  } else if (rows.length) {
    state.transferFailStreak = 0;
    state.transferBlind = false;
  }
}
async function pollCoinbaseV3Balances(state) {
  let cursor = '';
  const bals = {};
  try {
    for (let i = 0; i < 10; i++) {
      const path = '/api/v3/brokerage/accounts?limit=250' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
      const data = await coinbaseRequest(cfg, 'GET', path);
      for (const a of (data && data.accounts) || []) {
        const ccy = String(a.currency || '').toUpperCase();
        if (!quoteCcy(ccy)) continue;
        const avail = Number(a.available_balance && a.available_balance.value) || 0;
        const hold = Number(a.hold && a.hold.value) || 0;
        bals[ccy] = (bals[ccy] || 0) + avail + hold;
      }
      if (!data || !data.has_next || !data.cursor) break;
      cursor = data.cursor;
    }
  } catch (e) {
    logTransferError(state, 'v3', e);
    state.transferBlind = true;
    return;
  }
  if (state.transferSourceLogged !== 'v2') {
    console.log('TRANSFER source=v3 accounts=' + Object.keys(bals).length);
    state.transferSourceLogged = 'v3';
  }
  state.cbBalances = state.cbBalances || {};
  state.v3AutoFresh = Object.keys(bals).length > 0;
  for (const [ccy, bal] of Object.entries(bals)) {
    const prev = Number(state.cbBalances[ccy]);
    state.cbBalances[ccy] = bal;
    if (!(prev > 0)) continue;
    const delta = bal - prev;
    if (Math.abs(delta) >= 1 && !state.transferThisLoop && state.quietForTransfer) {
      markPending(state, delta, 'jump', Date.now());
    }
  }
}
function rebuildFillsFromLog(state) {
  let text = '';
  try { text = fs.readFileSync(fillPath, 'utf8'); } catch { return; }
  const seen = new Set();
  const orders = new Set(state.fillOrders || []);
  let fees = 0;
  let maker = 0;
  let n = 0;
  for (const line of text.split('\n')) {
    if (!line.startsWith('{')) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row || typeof row !== 'object') continue;
    const id = row.venueFillId ? String(row.venueFillId) : '';
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    if (row.orderId) orders.add(String(row.orderId));
    fees += Number(row.fee) || 0;
    maker += Number(row.capture) || 0;
    n += 1;
  }
  state.fillOrders = [...orders].slice(-4000);
  if (n > 0) {
    state.fees = fees;
    state.makerCapture = maker;
    state.fillCount = n;
  }
}

async function krakenBook(state) {
  const tb = await krakenOnce('TradeBalance', { asset: 'ZUSD' });
  const pos = await krakenOnce('OpenPositions', { docalcs: true });
  const open = await krakenOnce('OpenOrders', {});
  const positions = {};
  let upnl = 0;
  for (const p of Object.values(pos || {})) {
    const sym = symbolOf(p.pair);
    const opened = Number(p.vol || 0);
    const closed = Number(p.vol_closed || 0);
    const vol = opened - closed;
    if (!(vol > 0)) continue;
    const row = positions[sym] || { long: 0, short: 0, longCost: 0, shortCost: 0, margin: 0, value: 0 };
    const cost = Number(p.cost || 0);
    // `cost` is the opening cost of the original volume, not of the remainder.
    const basisVol = opened > vol ? opened : vol;
    const remainCost = basisVol > 0 ? cost * (vol / basisVol) : cost;
    const margin = Number(p.margin || 0);
    const value = Number(p.value || 0) || remainCost;
    if (String(p.type).toLowerCase() === 'sell') { row.short += vol; row.shortCost += remainCost; }
    else { row.long += vol; row.longCost += remainCost; }
    row.margin += margin;
    row.value += value;
    row.venuePair = String(p.pair || row.venuePair || '');
    upnl += Number(p.net || 0);
    positions[sym] = row;
  }
  for (const row of Object.values(positions)) {
    row.avgLong = row.long > 0 && row.longCost > 0 ? row.longCost / row.long : 0;
    row.avgShort = row.short > 0 && row.shortCost > 0 ? row.shortCost / row.short : 0;
    const rawLev = row.margin > 0 && row.value > 0 ? row.value / row.margin : 0;
    row.lev = rawLev >= 2 && rawLev <= 20 ? Math.max(2, Math.round(rawLev)) : 0;
  }
  const mine = {};
  const known = state.knownIds || {};
  for (const [id, o] of Object.entries((open && open.open) || {})) {
    const sym = symbolOf((o.descr || {}).pair);
    const ours = String(o.userref || '') === USERREF || known[id];
    if (!ours) continue;
    const left = Number(o.vol || 0) - Number(o.vol_exec || 0);
    const rec = { id, sym, side: String((o.descr || {}).type || '').toLowerCase(), price: Number((o.descr || {}).price || 0), size: left > 0 ? left : Number(o.vol || 0), ours: true };
    (mine[sym] = mine[sym] || []).push(rec);
    known[id] = { sym, side: rec.side, at: (known[id] && known[id].at) || Date.now() };
  }
  state.knownIds = known;
  const hasPos = Object.keys(positions).length > 0;
  const eb = Number(tb.eb || 0);
  const marked = Number(tb.e);
  const equity = marked > 0 ? marked : eb + upnl;
  return {
    equity, cashEq: eb, cash: Number(tb.mf || 0), positions, mine, foreign: new Set(),
    ml: hasPos ? Number(tb.ml || 0) : null, inventoryPnl: upnl, quoteHold: 0,
  };
}

async function coinbaseBook(state, products) {
  const live = await fetchLivePortfolio(cfg, ex, products, 'coinbase');
  let orders = [];
  let fetchMiss = false;
  try {
    const listed = await ex.listOpen('coinbase');
    if (listed == null) fetchMiss = true;
    else orders = listed;
  } catch (e) {
    fetchMiss = true;
    console.warn('list open', e.message);
  }
  const known = state.knownIds || {};
  const foreign = new Set();
  const mine = {};
  for (const o of orders || []) {
    const sym = String(o.product_id || '').split('-')[0].toUpperCase();
    const cid = String(o.client_order_id || '');
    const ours = cid.startsWith('as-cb-') || known[o.order_id];
    const limit = ((o.order_configuration || {}).limit_limit_gtc) || {};
    const baseSz = Number(limit.base_size || 0);
    const filled = Number(o.filled_size || 0);
    const rec = {
      id: o.order_id, sym, side: String(o.side || '').toLowerCase(), price: Number(limit.limit_price || 0),
      size: baseSz > filled ? baseSz - filled : baseSz, ours,
    };
    if (!ours) foreign.add(sym);
    else {
      (mine[sym] = mine[sym] || []).push(rec);
      known[o.order_id] = { sym, side: rec.side, at: (known[o.order_id] && known[o.order_id].at) || Date.now() };
    }
  }
  state.knownIds = known;
  const positions = {};
  let markedEq = Number(live.freeQuote || 0) + Number(live.quoteHold || 0);
  for (const [sym, p] of Object.entries(live.positions || {})) {
    const avail = Number(p.amount || 0);
    const hold = Number(p.hold || 0);
    const qty = avail + hold;
    if (!(qty > 0)) continue;
    const mid = Number(p.mid || 0);
    positions[sym] = {
      long: qty, short: 0, available: avail, hold, usd: Number(p.valueQuote || 0),
      mid, bid: Number(p.bestBid || 0), quoteMin: Number(p.quoteMin || 1),
    };
    markedEq += mid > 0 ? qty * mid : Number(p.valueQuote || 0);
  }
  return {
    equity: markedEq > 0 ? markedEq : Number(live.totalEquity || 0),
    cash: Number(live.freeQuote || 0), quoteHold: Number(live.quoteHold || 0),
    positions, mine, foreign, ml: null, inventoryPnl: 0,
    fetchMiss, fetchEmpty: !fetchMiss && orders.length === 0,
  };
}

async function stats(row) {
  if (VENUE === 'kraken') {
    const data = await krakenPublic('OHLC', { pair: row.pair, interval: 1 });
    const key = Object.keys(data || {}).find((k) => k !== 'last');
    const rows = (key ? data[key] : []).slice(-31);
    const closes = rows.map((c) => Number(c[4])).filter((n) => n > 0);
    if (closes.length < 5) return null;
    const mid = closes[closes.length - 1];
    const win = rows.slice(-15);
    const hi = Math.max(...win.map((c) => Number(c[2])));
    const lo = Math.min(...win.map((c) => Number(c[3])));
    let bid = 0; let ask = 0; let vol = 0; let trades = 0;
    try {
      const t = await krakenPublic('Ticker', { pair: row.pair });
      const tk = t[row.pair] || t[row.altname] || Object.values(t).find((x) => x && x.c) || {};
      bid = Number((tk.b || [])[0] || 0);
      ask = Number((tk.a || [])[0] || 0);
      vol = Number((tk.v || [])[1] || (tk.v || [])[0] || 0) * mid;
      trades = Number((tk.t || [])[1] || (tk.t || [])[0] || 0);
    } catch { /* range still usable */ }
    return { mid, bid, ask, sigma: realizedSigma(closes), sigmaWarmup: closes.length < 8, range: mid > 0 ? (hi - lo) / mid : 0, vol, tradesPerHour: trades / 24 };
  }
  const book = await ex.getBook(row.pair, 'coinbase');
  if (!book || !(book.mid > 0)) return null;
  let sigma = 0;
  let sigmaWarmup = true;
  let range = MIN_RANGE;
  let tradesPerHour = 0;
  try {
    const end = Math.floor(Date.now() / 1000);
    const data = await coinbaseRequest(cfg, 'GET', '/api/v3/brokerage/market/products/' + encodeURIComponent(row.pair) + '/candles?start=' + (end - 35 * 60) + '&end=' + end + '&granularity=ONE_MINUTE');
    const candles = data.candles || [];
    const closes = candles.map((c) => Number(c.close)).filter((n) => n > 0).reverse();
    if (closes.length >= 8) {
      sigma = realizedSigma(closes);
      sigmaWarmup = !(sigma > 0);
    }
    if (sigmaWarmup) {
      const spark = feedSpark(row.symbol);
      if (spark.length >= 8) {
        sigma = realizedSigma(spark);
        sigmaWarmup = !(sigma > 0);
      }
    }
    const win = candles.slice(0, 15);
    const hi = Math.max(...win.map((c) => Number(c.high)).filter((n) => n > 0));
    const lo = Math.min(...win.map((c) => Number(c.low)).filter((n) => n > 0));
    if (book.mid > 0 && hi > lo) range = (hi - lo) / book.mid;
    const volBase = win.reduce((s, c) => s + (Number(c.volume) || 0), 0);
    if (volBase > 0 && book.mid > 0) tradesPerHour = (volBase * book.mid) / Math.max(1, 15 / 60) / 1000;
  } catch { /* keep fallback */ }
  return { mid: book.mid, bid: book.bid, ask: book.ask, sigma, sigmaWarmup, range, vol: MIN_VOL, tradesPerHour };
}

let feedSparkCache = { at: 0, sparks: null };
function feedSpark(sym) {
  try {
    const now = Date.now();
    if (!feedSparkCache.sparks || now - feedSparkCache.at > 15000) {
      const row = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'data', 'feed', 'coinbase.json'), 'utf8'));
      feedSparkCache = { at: now, sparks: (row && row.sparks) || {} };
    }
    const arr = feedSparkCache.sparks && feedSparkCache.sparks[sym];
    if (!Array.isArray(arr) || arr.length < 8) return [];
    const closes = [];
    let bucket = 0;
    for (const x of arr) {
      const t = Number(x.t) || 0;
      const p = Number(x.p);
      if (!(p > 0)) continue;
      const b = Math.floor(t / 60000);
      if (b !== bucket) { closes.push(p); bucket = b; }
    }
    return closes;
  } catch { return []; }
}
function markDust(state, sym, mid) {
  state.belowMin = state.belowMin || {};
  state.belowMin[sym] = mid || state.belowMin[sym] || true;
}
function restingBidUsd(mine) {
  let n = 0;
  for (const orders of Object.values(mine || {})) {
    for (const o of orders || []) {
      if (o.side === 'buy') n += Number(o.price || 0) * Number(o.size || 0);
    }
  }
  return n;
}
function restingAskUsd(mine) {
  let n = 0;
  for (const orders of Object.values(mine || {})) {
    for (const o of orders || []) {
      if (o.side === 'sell') n += Number(o.price || 0) * Number(o.size || 0);
    }
  }
  return n;
}
function restingBuyNotional(mine) {
  const mul = feeMul(makerFeeBps);
  let n = 0;
  for (const orders of Object.values(mine || {})) {
    for (const o of orders || []) {
      if (o.side === 'buy') n += Number(o.price || 0) * Number(o.size || 0) * mul;
    }
  }
  return n;
}
function rejectReason(why) {
  const s = String(why || '');
  if (/TOO_FAR/i.test(s)) return 'too-far';
  if (/belowMin|ordermin|minimum/i.test(s)) return 'below-min';
  if (/post only|would execute|POST_ONLY|INVALID_LIMIT/i.test(s)) return 'post-only';
  if (/insufficient/i.test(s)) return 'funds';
  if (s === 'pos' || s === 'free') return 'size';
  return (s || 'reject').slice(0, 40);
}
function armBackoff(state, sym, reason) {
  state.backoff = state.backoff || {};
  const prev = state.backoff[sym] || { n: 0, reason };
  const n = prev.reason === reason ? (Number(prev.n) || 0) + 1 : 1;
  const sec = backoffSec(n);
  state.backoff[sym] = { n, reason, until: Date.now() + sec * 1000 };
  console.log('BACKOFF ' + sym + ' ' + reason + ' ' + n + ' ' + sec);
}
function backoffActive(state, sym) {
  const b = state.backoff && state.backoff[sym];
  return !!(b && b.until > Date.now());
}
function maxBackoffN(state) {
  let n = 0;
  for (const b of Object.values(state.backoff || {})) n = Math.max(n, Number(b.n) || 0);
  return n;
}
function exitResting(book) {
  for (const [sym, orders] of Object.entries(book.mine || {})) {
    const pos = book.positions[sym] || {};
    const net = Number(pos.long || 0) - Number(pos.short || 0);
    for (const o of orders || []) {
      if (net > 0 && o.side === 'sell') return true;
      if (net < 0 && o.side === 'buy') return true;
    }
  }
  return false;
}
function largestSymbol(positions) {
  let best = null;
  let bestN = 0;
  for (const [sym, p] of Object.entries(positions || {})) {
    const mid = Number(p.mid || p.avgLong || p.avgShort || 0);
    const n = Math.abs(Number(p.long || 0) - Number(p.short || 0)) * mid;
    if (n > bestN) { bestN = n; best = sym; }
  }
  return best;
}
// One-time restore of realized mark P&L lost when closed entries were deleted.
// Replays the fill log per symbol from flat. Symbols that sold more than they bought
// (pre-existing holdings, e.g. ALIGN/DIMO) are skipped because their basis predates the log.
function restoreClosedRealized(state) {
  if (state.closedRealizedRestored) return;
  try {
    const rows = fs.readFileSync(fillPath, 'utf8').split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean)
      .sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
    const E = {};
    for (const f of rows) {
      const sym = String(f.symbol || '').toUpperCase();
      if (!sym) continue;
      const e = E[sym] || (E[sym] = { longQty: 0, longCost: 0, longMark: 0, shortQty: 0, shortCost: 0, shortMark: 0, realizedMark: 0, legacy: false });
      if (String(f.side).toLowerCase() === 'sell' && Number(f.size) > e.longQty + 1e-9) e.legacy = true;
      Object.assign(e, applyEntry(e, f));
    }
    state.entry = state.entry || {};
    let restored = 0;
    for (const [sym, e] of Object.entries(E)) {
      if (e.legacy) continue;
      const flat = !(e.longQty > 1e-10) && !(e.shortQty > 1e-10);
      if (!flat || !(Math.abs(e.realizedMark) > 1e-12)) continue;
      const cur = state.entry[sym];
      if (cur && (Number(cur.longQty) > 1e-10 || Number(cur.shortQty) > 1e-10)) continue;
      if (cur && Math.abs(Number(cur.realizedMark) || 0) > 1e-12) continue;
      state.entry[sym] = { longQty: 0, longCost: 0, longMark: 0, shortQty: 0, shortCost: 0, shortMark: 0, basis: 'fill', at: Date.now(), realizedMark: e.realizedMark, closed: true };
      restored += e.realizedMark;
    }
    state.closedRealizedRestored = true;
    console.log('PNL restore closed realized $' + restored.toFixed(4));
  } catch (e) { console.warn('PNL restore closed realized failed', e && e.message); }
}

// Recompute realized mark P&L for symbols that are flat now. A full exit whose
// balance went to zero before the fill was recorded lost that realized amount.
function repairClosedRealized(state) {
  if (state.closedRealizedRepaired) return;
  try {
    const rows = fs.readFileSync(fillPath, 'utf8').split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean)
      .sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
    const E = {};
    for (const f of rows) {
      const sym = String(f.symbol || '').toUpperCase();
      if (!sym) continue;
      const e = E[sym] || (E[sym] = { longQty: 0, longCost: 0, longMark: 0, shortQty: 0, shortCost: 0, shortMark: 0, realizedMark: 0, legacy: false });
      if (String(f.side).toLowerCase() === 'sell' && Number(f.size) > e.longQty + 1e-9) e.legacy = true;
      Object.assign(e, applyEntry(e, f));
    }
    state.entry = state.entry || {};
    let delta = 0;
    let n = 0;
    for (const [sym, e] of Object.entries(E)) {
      if (e.legacy) continue;
      const flat = !(e.longQty > 1e-10) && !(e.shortQty > 1e-10);
      if (!flat) continue;
      const cur = state.entry[sym];
      if (cur && (Number(cur.longQty) > 1e-10 || Number(cur.shortQty) > 1e-10)) continue;
      const have = Number(cur && cur.realizedMark) || 0;
      const want = Number(e.realizedMark) || 0;
      if (Math.abs(want - have) < 1e-9) continue;
      state.entry[sym] = { longQty: 0, longCost: 0, longMark: 0, shortQty: 0, shortCost: 0, shortMark: 0, basis: 'fill', at: Date.now(), realizedMark: want, closed: true };
      delta += want - have;
      n += 1;
    }
    state.closedRealizedRepaired = true;
    console.log('PNL repair closed realized $' + delta.toFixed(4) + ' n=' + n);
  } catch (e) { console.warn('PNL repair closed realized failed', e && e.message); }
}
function clearFlatEntry(state, positions) {
  if (!state.entry) return;
  for (const sym of Object.keys(state.entry)) {
    const pos = positions && positions[sym];
    const qty = pos ? Number(pos.long || 0) + Number(pos.short || 0) : 0;
    if (!(qty > 0)) {
      // Keep realized mark P&L of a closed position; dropping it made resid jump
      // (TRIA exit 00:28Z: -0.05 -> -0.14).
      const e = state.entry[sym];
      if (e && Math.abs(Number(e.realizedMark) || 0) > 1e-12) {
        state.entry[sym] = { longQty: 0, longCost: 0, longMark: 0, shortQty: 0, shortCost: 0, shortMark: 0, basis: e.basis || 'fill', at: e.at || Date.now(), realizedMark: Number(e.realizedMark) || 0, closed: true };
      } else delete state.entry[sym];
    }
  }
}
function ensureEntry(state, sym, pos, mid) {
  state.entry = state.entry || {};
  let cur = state.entry[sym];
  const long = Number(pos.long || 0);
  const short = Number(pos.short || 0);
  const avg = long > 0 ? Number(pos.avgLong || 0) : Number(pos.avgShort || 0);
  if (VENUE === 'kraken' && avg > 0 && (long > 0 || short > 0)) {
    const have = long > 0 ? Number(cur && cur.longQty || 0) : Number(cur && cur.shortQty || 0);
    const need = long > 0 ? long : short;
    if (!(have > need * 0.75)) {
      const keptRealized = Number(cur && cur.realizedMark) || 0;
      cur = long > 0
        ? { longQty: long, longCost: long * avg, longMark: long * avg, shortQty: 0, shortCost: 0, shortMark: 0, basis: 'fill', at: (cur && cur.at) || Date.now(), realizedMark: keptRealized }
        : { longQty: 0, longCost: 0, longMark: 0, shortQty: short, shortCost: short * avg, shortMark: short * avg, basis: 'fill', at: (cur && cur.at) || Date.now(), realizedMark: keptRealized };
      state.entry[sym] = cur;
      return cur;
    }
  }
  if (cur && (Number(cur.longQty) > 1e-10 || Number(cur.shortQty) > 1e-10)) return cur;
  if (!(long > 0 || short > 0) || !(mid > 0)) return cur || null;
  const keptRealized = Number(cur && cur.realizedMark) || 0;
  cur = long >= short
    ? { longQty: long, longCost: long * mid, longMark: long * mid, shortQty: 0, shortCost: 0, shortMark: 0, basis: 'legacy', at: Date.now(), realizedMark: keptRealized }
    : { longQty: 0, longCost: 0, longMark: 0, shortQty: short, shortCost: short * mid, shortMark: short * mid, basis: 'legacy', at: Date.now(), realizedMark: keptRealized };
  state.entry[sym] = cur;
  return cur;
}
function noteRail(state, mode, ml) {
  const prev = state.railMode || 'ok';
  if (mode === prev) return;
  if (mode === 'stop') console.log('RAIL margin-stop ml=' + ml);
  else if (mode === 'cut') console.log('RAIL margin-cut ml=' + ml);
  else if (mode === 'halt') console.log('RAIL halt ml=' + (ml == null ? '-' : ml));
  else if (prev === 'stop' || prev === 'cut' || prev === 'halt') console.log('RAIL exit-' + prev + ' ml=' + (ml == null ? '-' : ml));
  state.railMode = mode;
}

async function sampleBooks(rows) {
  const now = Date.now();
  if (bookSample.rows.size && now - bookSample.at < 45000) return bookSample.rows;
  const out = new Map();
  if (VENUE === 'kraken') {
    for (let i = 0; i < rows.length; i += 15) {
      const chunk = rows.slice(i, i + 15);
      try {
        const t = await krakenPublic('Ticker', { pair: chunk.map((r) => r.pair).join(',') });
        for (const row of chunk) {
          const tk = t[row.pair] || t[row.altname] || null;
          if (!tk) continue;
          const bid = Number((tk.b || [])[0] || 0);
          const ask = Number((tk.a || [])[0] || 0);
          const last = Number((tk.c || [])[0] || 0);
          const mid = bid > 0 && ask > 0 ? (bid + ask) / 2 : last;
          const volBase = Number((tk.v || [])[1] || (tk.v || [])[0] || 0);
          if (!(mid > 0)) continue;
          out.set(row.symbol, { bid, ask, mid, vol: volBase * mid });
        }
      } catch { /* next page */ }
      await sleep(150);
    }
  } else {
    const byVol = [...rows].sort((a, b) => (Number(b.vol24) || 0) - (Number(a.vol24) || 0));
    const head = byVol.filter((r) => !r.dustBid).slice(0, Math.max(SCAN_EVAL_N, 40));
    const ranked = head.concat(rows.filter((r) => r.dustBid && !head.some((h) => h.symbol === r.symbol)));
    for (let i = 0; i < ranked.length; i += 20) {
      const chunk = ranked.slice(i, i + 20);
      try {
        const qs = chunk.map((r) => 'product_ids=' + encodeURIComponent(r.pair)).join('&');
        const data = await coinbaseRequest(cfg, 'GET', '/api/v3/brokerage/best_bid_ask?' + qs);
        const byPair = new Map(((data && data.pricebooks) || []).map((b) => [b.product_id, b]));
        for (const row of chunk) {
          const b = byPair.get(row.pair);
          if (!b) continue;
          const bid = parseFloat((b.bids && b.bids[0] && b.bids[0].price) || 0);
          const ask = parseFloat((b.asks && b.asks[0] && b.asks[0].price) || 0);
          const mid = bid > 0 && ask > 0 ? (bid + ask) / 2 : 0;
          if (!(mid > 0)) continue;
          out.set(row.symbol, { bid, ask, mid, vol: Number(row.vol24) || 0 });
        }
      } catch (e) {
        if (Date.now() - bookSampleErrAt > 10 * 60 * 1000) {
          bookSampleErrAt = Date.now();
          console.log('SCAN books ' + String((e && e.message) || e).replace(/bearer\s+\S+/ig, '').slice(0, 160));
        }
      }
      await sleep(80);
    }
  }
  if (out.size) bookSample = { at: now, rows: out };
  return out;
}
function markoutBySymbol(state, sym, key) {
  const xs = (state.markouts || [])
    .filter((m) => m && m.symbol === sym)
    .map((m) => Number(m[key]))
    .filter((n) => Number.isFinite(n));
  if (!xs.length) return null;
  return xs.reduce((s, n) => s + n, 0) / xs.length;
}
function spreadRow(state, row, bookRow) {
  const mid = bookRow.mid;
  const tickBps = mid > 0 ? ((row.quoteIncrement || 0.01) / mid) * 10000 : 0;
  const liveBps = bookRow.bid > 0 && bookRow.ask > bookRow.bid ? (bookRow.ask - bookRow.bid) / mid * 10000 : 0;
  if (liveBps > 0) noteSpread(state, row.symbol, liveBps);
  const hist = (state.spreads && state.spreads[row.symbol]) || [];
  const spreadBps = hist.length >= 3 ? median(hist) : liveBps;
  let sigma = Number(bookRow.sigma || row.sigma || 0);
  if (!(sigma > 0)) {
    const pxH = (state.pxHist && state.pxHist[row.symbol]) || [];
    if (pxH.length >= 8) {
      sigma = realizedSigma(pxH.map((h) => Number(h.mid)).filter((n) => n > 0));
    }
  }
  if (!(sigma > 0) && VENUE === 'coinbase') {
    const sp = feedSpark(row.symbol);
    if (sp.length >= 8) sigma = realizedSigma(sp);
  }
  const symM5 = markoutBySymbol(state, row.symbol, 'm5');
  const adverseBps = symM5 != null && symM5 < 0 ? -symM5 : 0;
  return {
    ...row, spreadBps, vol24: Number(bookRow.vol) || Number(row.vol24) || 0, tickBps, sigma, adverseBps,
    bid: bookRow.bid, ask: bookRow.ask, mid,
  };
}
function logScan(state, decision) {
  const now = Date.now();
  state.feeSpreadLog = state.feeSpreadLog || {};
  for (const sym of decision.feeSpread || []) {
    if (now - (state.feeSpreadLog[sym] || 0) < 3600 * 1000) continue;
    state.feeSpreadLog[sym] = now;
    console.log('GATE ' + sym + ' both fee-spread');
  }
  const diag = 'SCAN source=' + (decision.source || 'api') + ' n=' + (decision.raw ?? 0) + ' after_products=' + (decision.afterProducts ?? 0) + ' after_quote=' + (decision.afterQuote ?? 0) + ' fee=' + makerFeeBps.toFixed(1) + ' src=' + feeSource;
  const rejSum = ['feeSpread', 'vol', 'tick', 'wide', 'edge'].reduce((s, k) => s + Number((decision.rejected || {})[k] || 0), 0);
  const emptyScan = !(decision.raw > 0) || (!(decision.picked || []).length && rejSum === 0 && !(decision.evaluated > 0));
  if (emptyScan && now - (state.scanEmptyAt || 0) > 10 * 60 * 1000) {
    state.scanEmptyAt = now;
    console.log('SCAN empty ' + diag + ' after_filters=' + (decision.evaluated || 0));
  }
  state.scanRejectLog = state.scanRejectLog || {};
  const top = (decision.reasons || []).slice(0, 20);
  for (const r of top) {
    const key = r.symbol + '|' + r.reason;
    if (now - (state.scanRejectLog[key] || 0) < 10 * 60 * 1000) continue;
    state.scanRejectLog[key] = now;
    console.log('SCAN reject ' + r.symbol + ' reason=' + r.reason + ' val=' + Number(r.val || 0).toFixed(1) + ' need=' + Number(r.need || 0).toFixed(1) + ' fee=' + makerFeeBps.toFixed(1) + ' src=' + feeSource);
  }
  state.lastRejects = top.map((r) => r.symbol + ':' + r.reason);
  state.scanSkipLog = state.scanSkipLog || {};
  for (const r of decision.reasons || []) {
    if (r.reason !== 'min-net') continue;
    if (now - (state.scanSkipLog[r.symbol] || 0) < 3600 * 1000) continue;
    state.scanSkipLog[r.symbol] = now;
    console.log('SCAN skip ' + r.symbol + ' exp_edge=' + Number(r.val || 0).toFixed(1) + ' min_net=' + Number(r.minNet != null ? r.minNet : SCAN_MIN_NET).toFixed(1));
  }
  if (now - (state.scanLogAt || 0) < 3600 * 1000) return;
  state.scanLogAt = now;
  console.log(diag);
  for (const b of decision.best5 || []) {
    console.log('SCAN best ' + b.symbol + ' exp_edge=' + Number(b.expEdge).toFixed(1) + ' min_net=' + Number(b.minNet != null ? b.minNet : SCAN_MIN_NET).toFixed(1) + ' pad=' + Number(b.need).toFixed(0) + ' fillp=' + Number(b.fillp).toFixed(2));
  }
  const rej = decision.rejected || { feeSpread: 0, vol: 0, tick: 0 };
  const n = (rej.feeSpread || 0) + (rej.vol || 0) + (rej.tick || 0) + (rej.wide || 0);
  const picked = (decision.picked || []).map((p) => {
    if (decision.net && p.h != null) return p.symbol + ':' + Number(p.edge).toFixed(0) + 'bp:h' + Math.round(Number(p.h)) + ':p' + Number(p.fillp || 0).toFixed(2);
    return p.symbol + ':' + Number(p.edge).toFixed(0) + ':' + Math.round(Number(p.vol24) || 0);
  }).join(',');
  console.log('SCAN picked=' + (picked || '-') + ' rejected=' + n + ' (fee-spread ' + (rej.feeSpread || 0) + ', vol ' + (rej.vol || 0) + ', tick ' + (rej.tick || 0) + ')');
  if (!(decision.picked || []).length) {
    const best = decision.best;
    const netBp = best ? Number(best.edge).toFixed(1) : '-';
    const hBp = best && best.h != null ? Math.round(Number(best.h)) : '-';
    console.log('SCAN none-tradeable best=' + (best && best.symbol || '-') + ' net=' + netBp + 'bp h=' + hBp + 'bp fee=' + makerFeeBps.toFixed(1) + 'bp edge=' + netBp);
    if (!state.noneSince) state.noneSince = now;
    const hours = (now - state.noneSince) / 3600000;
    if (hours > SCAN_ALERT_H && !state.scanAlerted) {
      state.scanAlerted = true;
      console.log('SCAN alert none-tradeable for=' + hours.toFixed(1) + 'h');
    }
  } else {
    state.noneSince = 0;
    state.scanAlerted = false;
  }
}
function scanReason(row, fee, minEdge, minVol, maxSpread) {
  const tick = Number(row.tickBps) || 0;
  const vol = Number(row.vol24) || 0;
  const spread = Number(row.spreadBps) || 0;
  const need = roundTripPadBps({ feeBps: fee, minEdgeBps: minEdge });
  if (tick > 10) return { symbol: row.symbol, reason: 'tick', val: tick, need };
  if (vol + 1e-9 < minVol) return { symbol: row.symbol, reason: 'vol', val: vol, need };
  if (spread > maxSpread) return { symbol: row.symbol, reason: 'wide', val: spread, need };
  if (spread - 2 * fee + 1e-9 < minEdge) return { symbol: row.symbol, reason: 'fee-spread', val: spread, need };
  return null;
}
async function select(products, book, state) {
  warmSpreads(state);
  const held = [];
  state.dustWatch = [];
  for (const [sym, pos] of Object.entries(book.positions || {})) {
    if (!(Number(pos.long) > 0 || Number(pos.short) > 0)) continue;
    if (VENUE !== 'kraken' && state.skip && state.skip[sym]) continue;
    const rec = products[sym];
    if (!rec) {
      if (VENUE !== 'kraken') {
        const qty = Number(pos.long || 0);
        const mid = Number(pos.mid || 0);
        const usd = qty > 0 && mid > 0 ? qty * mid : Number(pos.value || 0);
        if (usd > 0) {
          state.dustWatch.push({
            symbol: sym, dustBid: true, unlisted: true, listed: false,
            dustUsd: usd, qty, quoteMin: Number(pos.quoteMin || 1),
          });
        }
      }
      continue;
    }
    if (VENUE !== 'kraken') {
      const qty = Number(pos.long || 0);
      const mid = Number(pos.mid || 0);
      const klass = holdingClass({
        qty, mid,
        minNotional: Number(pos.quoteMin || rec.quoteMin || 1),
        minSize: Number(rec.baseMin || rec.ordermin || 0),
      });
      if (klass === 'dust') {
        markDust(state, sym, mid);
        state.dustWatch.push({
          ...rec, symbol: sym, orderPair: orderPairOf(rec, sym), dustBid: true, listed: true,
          dustUsd: qty * mid, qty, quoteMin: Number(pos.quoteMin || rec.quoteMin || 1),
        });
        continue;
      }
      if (state.belowMin) delete state.belowMin[sym];
    }
    const op = VENUE === 'kraken' ? heldOrderPair(rec, sym, pos) : orderPairOf(rec, sym);
    const marginHeld = VENUE === 'kraken' && /:BTNL$/i.test(op);
    held.push({ ...rec, symbol: sym, orderPair: op, marginOk: marginHeld, longOnly: VENUE === 'kraken' && !marginHeld });
  }
  const scan = await pullVenueScan(VENUE);
  const rank = new Map(((scan && scan.ranked) || []).map((r, i) => [String(r.symbol || r.pair || '').toUpperCase(), i]));
  let spotMode = false;
  const candidates = [];
  if (VENUE === 'kraken') {
    const cache = loadPairCache();
    const nowPick = Date.now();
    const margin = [];
    const spot = [];
    for (const [symbol, rec] of Object.entries(products)) {
      if (held.some((r) => r.symbol === symbol) || book.foreign.has(symbol)) continue;
      if (state.minSizeSkip && Number(state.minSizeSkip[symbol]) > nowPick) continue;
      const plan = pairQuotePlan({
        altname: rec.altname, symbol,
        leverageBuy: rec.leverageBuy, leverageSell: rec.leverageSell,
        probe: cache.probes && cache.probes[symbol],
        denied: cache.deny && cache.deny[symbol],
        now: nowPick,
      });
      const row = {
        ...rec, symbol, orderPair: plan.orderPair, marginOk: !!plan.marginOk, longOnly: !!plan.longOnly,
        needsProbe: !!plan.needsProbe, scan: rank.has(symbol) ? rank.get(symbol) : 999,
      };
      if ((plan.marginOk || plan.needsProbe) && !plan.deniedMargin) margin.push(row);
      else spot.push(row);
    }
    spot.sort((a, b) => a.scan - b.scan || String(a.symbol).localeCompare(String(b.symbol)));
    candidates.push(...margin);
    const spotTake = spot.slice(0, Math.max(SCAN_EVAL_N, 40));
    for (const s of spotTake) {
      if (!candidates.some((c) => c.symbol === s.symbol)) candidates.push(s);
    }
    if (!margin.length) spotMode = true;
  } else {
    for (const [symbol, rec] of Object.entries(products)) {
      if (held.some((r) => r.symbol === symbol) || book.foreign.has(symbol) || (state.skip && state.skip[symbol])) continue;
      if (state.minSizeSkip && Number(state.minSizeSkip[symbol]) > Date.now()) continue;
      candidates.push({ ...rec, symbol, orderPair: orderPairOf(rec, symbol), scan: rank.has(symbol) ? rank.get(symbol) : 999 });
    }
  }
  const dustRows = (state.dustWatch || []).filter((d) => !candidates.some((c) => c.symbol === d.symbol) && !held.some((h) => h.symbol === d.symbol));
  const books = await sampleBooks(candidates.concat(dustRows));
  const measured = [];
  for (const row of candidates) {
    const b = books.get(row.symbol);
    if (b) measured.push(spreadRow(state, row, b));
  }
  let rankedRows = measured;
  if (VENUE === 'kraken') {
    const useLev = spotMode ? 1 : ((state.levRamp && Number(state.levRamp.lev) > 0) ? Number(state.levRamp.lev) : 2);
    const roomN = krakenNotionalRoom({
      equity: book.equity, lev: useLev, stop: spotMode ? 0 : ML_STOP, spot: spotMode, bookFrac: BOOK_TARGET,
    }).notional;
    const keep = [];
    state.minRoomMin = 0;
    for (const row of measured) {
      const g = minAboveRoom({ ordermin: row.ordermin || row.baseMin, price: row.mid, quoteMin: row.quoteMin, room: roomN });
      if (g.reject) { logMinRoom(state, row.symbol, g.min, roomN); continue; }
      keep.push(row);
    }
    if (!keep.length && measured.length) {
      const nowPick = Date.now();
      if (!state.minRoomSince) state.minRoomSince = nowPick;
      if (nowPick - state.minRoomSince > 6 * 3600 * 1000 && nowPick - (state.deadlockLogAt || 0) > 3600 * 1000) {
        state.deadlockLogAt = nowPick;
        console.log('IDLE deadlock room=$' + roomN.toFixed(2) + ' minMin=$' + Number(state.minRoomMin || 0).toFixed(2) + ' lev=' + useLev);
      }
    } else state.minRoomSince = 0;
    rankedRows = keep;
  }
  const scanTs = Number(scan && (scan.ts || scan.at)) || 0;
  const scanFresh = scanTs > 0 && Date.now() - scanTs < 2 * 3600 * 1000 && ((scan && scan.ranked) || []).length > 0;
  const relax = state.scanRelax || {};
  const minEdge = MIN_EDGE;
  const minVol = Number(relax.volFloor) > 0 ? Number(relax.volFloor) : MIN_VOL;
  if (VENUE !== 'kraken' && rankedRows.length && !rankedRows.some((r) => Number(r.vol24) > 0)) {
    for (const r of rankedRows) r.vol24 = minVol;
  }
  const m5 = markoutAvg(state, 'm5');
  const krakenNet = VENUE === 'kraken';
  const decision = rankByExpectedEdge(rankedRows, {
    feeBps: makerFeeBps, minEdgeBps: minEdge, minVol: krakenNet ? SANITY_VOL : minVol,
    maxSpreadBps: MAX_SPREAD * 10000,
    maxPairs: krakenNet ? (state.probation ? 1 : (spotMode ? MAX_PAIRS : Math.max(MAX_PAIRS * 6, 8))) : CB_MAX_PAIRS + 8,
    k: SIGMA_K, tauMin: TAU, kappa: KAPPA,
    net: krakenNet, sanityVol: SANITY_VOL, minNetBps: MIN_NET_EDGE, scanMinNetBps: SCAN_MIN_NET,
    adverseBps: m5 != null && m5 < 0 ? -m5 : 0,
    carryBpsPerHour: ROLLOVER_4H / 4, holdMin: MAX_HOLD_MIN, maxHalfBps: Math.max(MAX_HALF * 10000, 250),
  });
  if (!decision.reasons) {
    decision.reasons = rankedRows
      .slice()
      .sort((a, b) => (Number(b.vol24) || 0) - (Number(a.vol24) || 0))
      .map((row) => scanReason(row, makerFeeBps, minEdge, minVol, MAX_SPREAD * 10000))
      .filter(Boolean);
  }
  decision.raw = Object.keys(products || {}).length;
  decision.afterProducts = candidates.length;
  decision.afterQuote = rankedRows.length;
  decision.source = scanFresh ? 'file' : 'api';
  logScan(state, decision);
  if (VENUE === 'kraken' && !spotMode) {
    const spotPicked = (decision.picked || []).filter((p) => p.longOnly);
    const marginPicked = (decision.picked || []).filter((p) => !p.longOnly);
    const confirmed = await confirmMarginPairs(marginPicked);
    let picked = confirmed.concat(spotPicked);
    if (!picked.length) {
      const cache = loadPairCache();
      const nowPick = Date.now();
      const spot = [];
      for (const [symbol, rec] of Object.entries(products)) {
        if (held.some((r) => r.symbol === symbol) || book.foreign.has(symbol)) continue;
        if (state.minSizeSkip && Number(state.minSizeSkip[symbol]) > nowPick) continue;
        const plan = pairQuotePlan({
          altname: rec.altname, symbol,
          leverageBuy: rec.leverageBuy, leverageSell: rec.leverageSell,
          probe: cache.probes && cache.probes[symbol],
          denied: cache.deny && cache.deny[symbol],
          now: nowPick,
        });
        if (plan.marginOk || plan.needsProbe) continue;
        const alt = rec.altname || (symbol + 'USD');
        spot.push({
          ...rec, symbol, orderPair: alt, marginOk: false, longOnly: true, needsProbe: false,
          scan: rank.has(symbol) ? rank.get(symbol) : 999,
        });
      }
      spot.sort((a, b) => a.scan - b.scan || String(a.symbol).localeCompare(String(b.symbol)));
      const spotPool = spot.slice(0, Math.max(SCAN_EVAL_N, 40));
      const spotBooks = await sampleBooks(spotPool);
      const spotMeasured = [];
      for (const row of spotPool) {
        const b = spotBooks.get(row.symbol);
        if (b) spotMeasured.push(spreadRow(state, row, b));
      }
      const roomN = krakenNotionalRoom({ equity: book.equity, lev: 1, spot: true, bookFrac: BOOK_TARGET }).notional;
      const keep = [];
      for (const row of spotMeasured) {
        const g = minAboveRoom({ ordermin: row.ordermin || row.baseMin, price: row.mid, quoteMin: row.quoteMin, room: roomN });
        if (g.reject) { logMinRoom(state, row.symbol, g.min, roomN); continue; }
        keep.push(row);
      }
      const spotDecision = rankByExpectedEdge(keep, {
        feeBps: makerFeeBps, minEdgeBps: minEdge, minVol: SANITY_VOL, maxSpreadBps: MAX_SPREAD * 10000,
        maxPairs: state.probation ? 1 : MAX_PAIRS, k: SIGMA_K, tauMin: TAU, kappa: KAPPA,
        net: true, sanityVol: SANITY_VOL, minNetBps: MIN_NET_EDGE, scanMinNetBps: SCAN_MIN_NET,
        adverseBps: m5 != null && m5 < 0 ? -m5 : 0,
        carryBpsPerHour: ROLLOVER_4H / 4, holdMin: MAX_HOLD_MIN, maxHalfBps: Math.max(MAX_HALF * 10000, 250),
      });
      decision.picked = spotDecision.picked || [];
      decision.net = true;
      if (!decision.best && spotDecision.best) decision.best = spotDecision.best;
    } else {
      picked.sort((a, b) => (Number(b.expEdge) || 0) - (Number(a.expEdge) || 0) || String(a.symbol).localeCompare(String(b.symbol)));
      decision.picked = picked.slice(0, state.probation ? 1 : MAX_PAIRS);
    }
  }
  state.feePairs = (decision.picked || []).map((p) => p.orderPair).filter(Boolean).slice(0, 12);
  if (VENUE !== 'kraken') {
    const picked = decision.picked || [];
    const cool = state.pairCooldown || {};
    const nowPick = Date.now();
    state.scanPool = picked.slice(CB_MAX_PAIRS).filter((r) => !(cool[r.symbol] > nowPick));
    decision.picked = picked.slice(0, CB_MAX_PAIRS);
  }
  const best = decision.best;
  state.bestEdge = best && best.symbol ? best.symbol + ':' + Number(best.edge).toFixed(0) + 'bp' : '';
  const dustMeasured = [];
  const dustTickBySym = new Map();
  for (const row of dustRows) {
    const b = books.get(row.symbol);
    if (b) {
      const sr = spreadRow(state, row, { ...b, vol: Math.max(Number(b.vol) || 0, MIN_VOL) });
      dustTickBySym.set(row.symbol, sr.tickBps);
      if (!(sr.tickBps > 10)) dustMeasured.push(sr);
    }
  }
  const dustDecision = rankByNetEdge(dustMeasured, {
    feeBps: makerFeeBps, minEdgeBps: MIN_EDGE, minVol: 0,
    maxSpreadBps: MAX_SPREAD * 10000, targetVol: SCAN_TARGET_VOL,
    evalN: SCAN_EVAL_N, maxPairs: dustMeasured.length || 1,
  });
  const dustOk = new Set((dustDecision.picked || []).map((p) => p.symbol));
  decision.picked.forEach((r, i) => { r.hot = i < 2; });
  for (const h of held) h.hot = (rank.get(h.symbol) ?? 99) < 2;
  for (const d of state.dustWatch || []) {
    d.scan = rank.has(d.symbol) ? rank.get(d.symbol) : 999;
    d.tickBps = dustTickBySym.has(d.symbol) ? dustTickBySym.get(d.symbol) : (d.mid > 0 ? ((d.quoteIncrement || 0.01) / d.mid) * 10000 : 0);
    d.edgeOk = dustOk.has(d.symbol) && !(d.tickBps > 10);
  }
  return held.concat(decision.picked);
}


// Dashboard-only view of the book. Never feeds trading decisions.
let dashFillCache = { at: 0, mtime: 0, bySym: {}, rows: [] };
function dashFillStats() {
  try {
    const st = fs.statSync(fillPath);
    const now = Date.now();
    if (st.mtimeMs === dashFillCache.mtime && now - dashFillCache.at < 60000) return dashFillCache;
    const bySym = {};
    const rows = [];
    for (const line of fs.readFileSync(fillPath, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let f = null;
      try { f = JSON.parse(line); } catch { continue; }
      if (!f || !f.symbol) continue;
      const sym = String(f.symbol).toUpperCase();
      const usd = (Number(f.price) || 0) * (Number(f.size) || 0);
      const ps = bySym[sym] || { fills: 0, buyUsd: 0, sellUsd: 0, fees: 0, capture: 0, realized: 0 };
      ps.fills += 1;
      if (String(f.side).toLowerCase() === 'sell') ps.sellUsd += usd; else ps.buyUsd += usd;
      ps.fees += Number(f.fee) || 0;
      ps.capture += Number(f.capture) || 0;
      ps.realized += Number(f.realized) || 0;
      bySym[sym] = ps;
      rows.push({ ...f, notional: usd, ts: f.ts || f.time });
      (bySym[sym].rows || (bySym[sym].rows = [])).push({ ...f, notional: usd, ts: f.ts || f.time });
    }
    rows.sort((a, b) => Date.parse(b.time || b.ts || 0) - Date.parse(a.time || a.ts || 0));
    dashFillCache = { at: now, mtime: st.mtimeMs, bySym, rows: rows.slice(0, 50) };
  } catch { /* no fills yet */ }
  return dashFillCache;
}
// Edge 1h: notional-weighted 5-minute markout (bps) of fills in the last hour.
function edge1h(state) {
  const cut = Date.now() - 3600 * 1000;
  let w = 0; let acc = 0; let n = 0;
  for (const m of state.markouts || []) {
    const t = Date.parse(m.time || 0);
    const v = Number(m.m5);
    if (!(t >= cut) || !Number.isFinite(v)) continue;
    const usd = Math.abs(Number(m.price) * Number(m.size)) || 1;
    acc += v * usd; w += usd; n += 1;
  }
  return { bps: w > 0 ? acc / w : null, n };
}
function dashboardFields(state, book, markets, info) {
  const fills = dashFillStats();
  // Coins that traded but are no longer quoted still count toward volume and per-market stats.
  const present = new Set((markets || []).map((m) => String(m.symbol).toUpperCase()));
  for (const sym of Object.keys(fills.bySym)) {
    if (present.has(sym)) continue;
    const pos = (book.positions && book.positions[sym]) || {};
    markets.push({ symbol: sym, mid: Number(pos.mid) || 0, bids: 0, asks: 0, bidUsd: 0, askUsd: 0, orders: [], q: 0, halfBps: 0, closed: true });
    present.add(sym);
  }
  const quote = String(cfg.quote || 'USDC').toUpperCase();
  let bids = 0; let asks = 0;
  for (const m of markets || []) {
    for (const o of m.orders || []) {
      const usd = o.usd != null ? Number(o.usd) || 0 : (Number(o.price) || 0) * (Number(o.size) || 0);
      if (o.side === 'buy') bids += usd; else if (o.side === 'sell') asks += usd;
    }
    const ps = fills.bySym[String(m.symbol).toUpperCase()] || { fills: 0, buyUsd: 0, sellUsd: 0, fees: 0, capture: 0 };
    const pos = (book.positions && book.positions[m.symbol]) || {};
    const qty = Math.abs(Number(pos.long || 0) - Number(pos.short || 0));
    const mid = Number(m.mid || pos.mid || 0);
    m.invUsd = qty > 0 && mid > 0 ? qty * mid : 0;
    m.fills = ps.fills;
    m.buyUsd = ps.buyUsd;
    m.sellUsd = ps.sellUsd;
    m.fees = ps.fees;
    m.makerPnl = ps.capture;
    m.sparkFills = (ps.rows || []).slice(-20);
    if (m.fee == null) m.fee = makerFeeBps;
  }
  let invUsd = 0; let dustUsd = 0;
  const wallet = [];
  const cashFree = Math.max(0, Number(book.cash) || 0);
  const cashHold = Math.max(0, Number(book.quoteHold) || 0);
  wallet.push({ asset: quote, amount: Number((cashFree + cashHold).toFixed(8)), mid: 1, value: cashFree + cashHold, free: cashFree, hold: cashHold });
  if (quote === 'USDC') {
    // USD balance is reported separately by the portfolio reader; include it if known.
  }
  for (const [sym, pos] of Object.entries(book.positions || {})) {
    const q = Math.abs(Number(pos.long || 0) - Number(pos.short || 0));
    if (!(q > 0)) continue;
    const mid = Number(pos.mid || 0);
    const value = mid > 0 ? q * mid : Number(pos.usd || 0);
    const klass = holdingClass({ qty: q, mid, minNotional: Number(pos.quoteMin || 1), minSize: Number(pos.baseMin || 0) });
    if (klass === 'dust') dustUsd += value; else invUsd += value;
    wallet.push({ asset: sym, amount: q, mid, value, dust: klass === 'dust' });
  }
  let api = null;
  try { api = snapshotApi(); } catch { api = null; }
  return {
    working: {
      bids, asks, book: bids + asks,
      cash: cashFree, cashHold, quoteBalance: cashFree + cashHold,
      inventory: invUsd, dustUsd,
      equity: Number(book.equity) || 0,
      fills: Number(info.fillsN) || 0,
    },
    wallet,
    fills: fills.rows,
    api,
  };
}

async function syncSide(row, side, target, size, mine, state, lev, reduceOnly, budget, extra) {
  extra = extra || {};
  const cur = (mine || []).find((o) => o.side === side);
  const slot = state.orders[row.symbol] || {};
  const prev = side === 'buy' ? Number(slot.bidPx || 0) : Number(slot.askPx || 0);
  if (!(target > 0) || !(Number(size) > 0)) {
    if (cur && extra && extra.pull) {
      console.log('CANCEL why=' + (extra.why || 'flat') + ' ' + row.symbol + ' ' + side + ' ' + cur.id);
      noteRecentCancel(state, cur.id);
      if (LIVE) await ex.cancelOrder(cur.id, VENUE);
      if (side === 'buy') { slot.bid = null; slot.bidPx = 0; slot.bidSz = 0; } else { slot.ask = null; slot.askPx = 0; slot.askSz = 0; }
      state.orders[row.symbol] = slot;
    }
    return;
  }
  const notional = Number(size) * target;
  if (extra.hold && cur) {
    if (side === 'buy' && !slot.bid) {
      slot.bid = cur.id; slot.bidPx = Number(cur.price) || 0; slot.bidSz = Number(cur.size) || 0;
    } else if (side === 'sell' && !slot.ask) {
      slot.ask = cur.id; slot.askPx = Number(cur.price) || 0; slot.askSz = Number(cur.size) || 0;
    }
    state.orders[row.symbol] = slot;
    if (state.backoff) delete state.backoff[row.symbol];
    if (extra.why === 'park' || extra.why === 'release') noteSyncSkip(state, row.symbol, side, 'hold', extra.releaseStep, target, Number(cur.price) || 0);
    return;
  }
  if (side === 'buy' && !reduceOnly && budget && VENUE !== 'kraken') {
    const cost = notional * feeMul(makerFeeBps);
    const allowed = Number(extra.charged) || 0;
    if (VENUE === 'coinbase') {
      const clipCap = Number(budget.clip) || 0;
      const roomFree = Math.max(0, Number(budget.free) || 0) + allowed;
      const room = clipCap > 0 ? Math.min(clipCap, roomFree) : roomFree;
      if (notional > room * 1.02 + 1e-6) {
        if (allowed > 0) {
          const own = Number(extra.own) || 0;
          budget.left = Math.max(0, Number(budget.left) || 0) + allowed - own;
          budget.free = Math.max(0, roomFree - own);
          budget.freeRoom = budget.free;
        }
        console.log('SKIP ' + row.symbol + ' clip need=$' + notional.toFixed(2) + ' clip=$' + clipCap.toFixed(2) + ' free=$' + Math.max(0, Number(budget.free) || 0).toFixed(2));
        return;
      }
    }
    if (!(allowed > 0) || cost > allowed + 1e-6) {
      budget.skipped = budget.skipped || {};
      if (!budget.skipped[row.symbol]) {
        budget.skipped[row.symbol] = true;
        console.log('SKIP ' + row.symbol + ' budget');
      }
      return;
    }
  }
  const livePx = cur ? Number(cur.price) || 0 : 0;
  const liveSz = cur ? Number(cur.size) || 0 : 0;
  const refPx = livePx > 0 ? livePx : prev;
  const refSz = liveSz > 0 ? liveSz : (prev > 0 ? Number(side === 'buy' ? slot.bidSz : slot.askSz) : 0);
  const hyst = cur && capHysteresis({
    restingPx: livePx || refPx, targetPx: target, capBps: MAX_QUOTE_DIST,
    mid: Number(extra.mid) || 0, touch: Number(extra.touch) || 0,
  });
  const isOpenBuy = side === 'buy' && !reduceOnly && !extra.risk && extra.why !== 'park' && extra.why !== 'release';
  const pxTol = isOpenBuy ? buyRepriceTol(extra.sigma || 0) : 0.0015;
  const szTol = isOpenBuy ? 0.05 : 0.02;
  if (cur && (hyst || (refPx > 0 && Math.abs(refPx - target) / target < pxTol && Math.abs(refSz - Number(size)) <= Math.max(1e-8, Number(size) * szTol)))) {
    const actualPx = livePx > 0 ? livePx : (refPx || target);
    const actualSz = liveSz > 0 ? liveSz : (refSz || Number(size));
    if (side === 'buy') { slot.bid = cur.id; slot.bidPx = actualPx; slot.bidSz = actualSz; }
    else { slot.ask = cur.id; slot.askPx = actualPx; slot.askSz = actualSz; }
    state.orders[row.symbol] = slot;
    if (state.backoff) delete state.backoff[row.symbol];
    if (state.tooFar && state.tooFar[row.symbol] && state.tooFar[row.symbol].side === side) delete state.tooFar[row.symbol];
    if (extra.why === 'park' || extra.why === 'release') {
      noteStepSent(state, row.symbol, extra.why, extra.releaseStep, target, true);
      noteSyncSkip(state, row.symbol, side, 'keep', extra.releaseStep, target, livePx || refPx);
    }
    return;
  }
  if (cur && LIVE) {
    console.log('CANCEL why=requote ' + row.symbol + ' ' + side + ' ' + cur.id);
    noteRecentCancel(state, cur.id);
    await ex.cancelOrder(cur.id, VENUE);
    if (VENUE !== 'kraken' && side === 'sell' && Number(cur.size) > 0) creditBalance(row.symbol, cur.size);
  }
  const clientOrderId = 'as-cb-' + randomUUID();
  const sigTxt = extra.sigmaBps != null ? ' sig=' + extra.sigmaBps + 'bp' : '';
  const distTxt = extra.distBps != null ? ' dist=' + extra.distBps + 'bp' : '';
  console.log('  ' + side.toUpperCase() + ' ' + row.symbol + ' ' + size + ' @ ' + target + (lev ? ' ' + lev + 'x' : '') + (reduceOnly ? ' reduce' : '') + (extra.halfBps != null ? ' half=' + extra.halfBps + 'bp' : '') + (extra.halfSrc ? ' half_src=' + extra.halfSrc : '') + (extra.risk ? ' risk=' + extra.risk : '') + sigTxt + distTxt + (extra.floorTxt ? ' floor=' + extra.floorTxt : ''));
  if (extra.lossBps != null) console.log('EXIT LOSS ' + row.symbol + ' ' + extra.lossBps);
  if (!LIVE) {
    noteStepSent(state, row.symbol, extra.why, extra.releaseStep, target, false);
    return;
  }
  const meta = { level: 1, userref: Number(USERREF), leverage: lev || 0, clientOrderId };
  if (reduceOnly) {
    meta.reduceOnly = true;
    if (Number(extra.positionQty) > 0) meta.positionQty = Number(extra.positionQty);
  }
  const paramsNote = VENUE === 'kraken' ? row.orderPair : row.pair;
  if (VENUE === 'coinbase' && side === 'buy' && !reduceOnly && LIVE) {
    // A replace credits the cancelled order's cash, but that order may have filled first
    // (C98 23:30:36Z filled 4s before its requote cancel). Check the live free quote.
    let liveFree = null;
    try {
      invalidateLiveCache();
      const live = await fetchLivePortfolio(cfg, ex, new Map(), 'coinbase');
      if (live && Number.isFinite(Number(live.freeQuote))) liveFree = Number(live.freeQuote);
    } catch { liveFree = null; }
    const need = Number(size) * Number(target) * (feeMul(makerFeeBps) || 1);
    if (liveFree != null && need > liveFree + 1e-6) {
      console.log('SKIP ' + row.symbol + ' live-free need=$' + need.toFixed(2) + ' free=$' + liveFree.toFixed(2) + (cur ? ' (replaced order already gone)' : ''));
      if (side === 'buy') { slot.bid = null; slot.bidPx = 0; slot.bidSz = 0; }
      state.orders[row.symbol] = slot;
      if (budget) {
        const reserve = Number(budget.reserve) || 0;
        budget.free = Math.max(0, liveFree - reserve);
        budget.freeRoom = budget.free;
        budget.left = Math.min(Math.max(0, Number(budget.left) || 0), budget.free);
      }
      return;
    }
    if (liveFree != null && budget) {
      const reserve = Number(budget.reserve) || 0;
      budget.free = Math.min(Number(budget.free) || 0, Math.max(0, liveFree - reserve));
      budget.freeRoom = budget.free;
    }
  }
  const r = await ex.limitOrder(paramsNote, side, target, size, meta, VENUE);
  if (r && r.order_id) {
    noteStepSent(state, row.symbol, extra.why, extra.releaseStep, target, false);
    state.knownIds = state.knownIds || {};
    state.knownIds[r.order_id] = { sym: row.symbol, side, at: Date.now(), why: extra.why || '', releaseStep: extra.releaseStep || 0 };
    state.orderMid = state.orderMid || {};
    if (Number(extra.mid) > 0) state.orderMid[r.order_id] = { mid: Number(extra.mid), t: Date.now() };
    if (state.backoff) delete state.backoff[row.symbol];
    if (state.tooFar && state.tooFar[row.symbol] && state.tooFar[row.symbol].side === side) delete state.tooFar[row.symbol];
    if (state.stepAway) delete state.stepAway[row.symbol + ':' + side];
    if (side === 'buy') { slot.bid = r.order_id; slot.bidPx = target; slot.bidSz = size; }
    else { slot.ask = r.order_id; slot.askPx = target; slot.askSz = size; }
  } else {
    const why = (r && (r.error || r.skipped)) || 'no id';
    const reason = rejectReason(why);
    if (side === 'buy' && !reduceOnly && budget && extra.charged) {
      const charged = Number(extra.charged) || 0;
      budget.left += charged;
      if (VENUE === 'coinbase') {
        budget.free = Math.max(0, (Number(budget.free) || 0) + charged);
        budget.freeRoom = budget.free;
      }
      if (reason === 'funds') {
        invalidateLiveCache();
        const open = Date.now() < (Number(state.budgetHalveUntil) || 0);
        const raw = Number(budget.start) > 0 ? Number(budget.start) : Math.max(0, Number(budget.left) || 0);
        const before = open && Number(state.budgetPreHalve) > 0 ? Number(state.budgetPreHalve) : raw;
        const after = applyBudgetHalve(before, true);
        if (!open) {
          state.budgetPreHalve = before;
          state.budgetHalveUntil = Date.now() + 10 * 60 * 1000;
          budget.start = after;
          budget.left = Math.min(Math.max(0, Number(budget.left) || 0), after);
          budget.clip = loopClipUsd({ budget: after, slots: Math.max(1, Number(budget.slots) || 1), venueMin: 1 });
          state.fundsHits = state.fundsHits || {};
          state.fundsHits[row.symbol] = 1;
        } else {
          state.fundsHits = state.fundsHits || {};
          state.fundsHits[row.symbol] = (Number(state.fundsHits[row.symbol]) || 1) + 1;
          if (state.fundsHits[row.symbol] >= 2) {
            state.fundsTwice = state.fundsTwice || {};
            state.fundsTwice[row.symbol] = state.budgetHalveUntil;
          }
        }
        budget.shocked = true;
        let freeNow = Number(budget.free) || 0;
        if (VENUE === 'coinbase') {
          try {
            const live = await fetchLivePortfolio(cfg, ex, new Map(), 'coinbase');
            const reserve = Number(budget.reserve) || 0;
            freeNow = Math.max(0, Number(live.freeQuote || 0) - reserve);
            budget.free = freeNow;
            budget.freeRoom = freeNow;
            budget.left = Math.min(Math.max(0, Number(budget.left) || 0), freeNow);
          } catch (e) {
            console.warn('budget refetch', e.message || e);
          }
        }
        console.log('BUDGET halve ' + row.symbol + ' b=$' + before.toFixed(2) + '→$' + after.toFixed(2) + ' free=$' + freeNow.toFixed(2));
      }
    }
    if (reason === 'too-far') {
      state.tooFar = state.tooFar || {};
      const prevFar = state.tooFar[row.symbol] || { n: 0 };
      state.tooFar[row.symbol] = { n: (Number(prevFar.n) || 0) + 1, px: target, side, at: Date.now(), touch: Number(extra.touch) || 0 };
    } else if (reason === 'below-min') markDust(state, row.symbol, target);
    else if (reason === 'post-only') {
      state.stepAway = state.stepAway || {};
      const key = row.symbol + ':' + side;
      state.stepAway[key] = (Number(state.stepAway[key]) || 0) + 1;
    }
    const unknownPair = /unknown asset pair/i.test(String(why));
    if (unknownPair) noteUnknownPair(row);
    if (reason === 'below-min') {
      state.belowMinLog = state.belowMinLog || {};
      if (Date.now() - (state.belowMinLog[row.symbol + ':' + side] || 0) > 3600 * 1000) {
        state.belowMinLog[row.symbol + ':' + side] = Date.now();
        console.log('  REJECT ' + row.symbol + ' ' + side + ' ' + why);
      }
    } else console.log('  REJECT ' + row.symbol + ' ' + side + ' ' + why);
    if (!unknownPair && reason !== 'below-min' && reason !== 'too-far') armBackoff(state, row.symbol, reason);
    if (side === 'buy') slot.bid = null; else slot.ask = null;
  }
  state.orders[row.symbol] = slot;
}

async function cancelIds(orders, why) {
  if (!orders.length) return false;
  for (const o of orders) {
    console.log('CANCEL why=' + (why || 'open') + ' ' + o.sym + ' ' + o.side + ' ' + o.id);
    if (LIVE) await ex.cancelOrder(o.id, VENUE);
  }
  if (!LIVE) return true;
  const ids = new Set(orders.map((o) => o.id));
  for (let i = 0; i < 5; i++) {
    await sleep(500);
    try {
      if (VENUE === 'kraken') {
        const open = await krakenOnce('OpenOrders', {});
        const still = Object.keys((open && open.open) || {}).some((id) => ids.has(id));
        if (!still) return true;
      } else {
        const live = await ex.listOpen(VENUE);
        const still = (live || []).some((o) => ids.has(o.order_id));
        if (!still) return true;
      }
    } catch { /* retry */ }
  }
  console.log('  CANCEL open wait timed out');
  return true;
}
async function cancelOpening(book) {
  const doomed = [];
  for (const [sym, orders] of Object.entries(book.mine || {})) {
    const pos = book.positions[sym] || {};
    const net = Number(pos.long || 0) - Number(pos.short || 0);
    for (const o of orders || []) if (opensRisk(net, o.side)) doomed.push(o);
  }
  return cancelIds(doomed, 'rail');
}
async function cancelOurs(book) {
  const all = [];
  for (const orders of Object.values(book.mine || {})) all.push(...(orders || []));
  return cancelIds(all, 'halt');
}

function resyncEntry(state, book) {
  if (VENUE === 'coinbase') return;
  const now = Date.now();
  state.entry = state.entry || {};
  for (const [sym, pos] of Object.entries(book.positions || {})) {
    const cur = state.entry[sym];
    const long = Number(pos.long) || 0;
    const short = Number(pos.short) || 0;
    const avgL = Number(pos.avgLong) || 0;
    const avgS = Number(pos.avgShort) || 0;
    const shortSide = short > 0 && short >= long;
    const newQ = shortSide ? short : long;
    const newAvg = shortSide ? avgS : avgL;
    if (!(newQ > 0) || !(newAvg > 0)) continue;
    const oldQty = shortSide ? Number(cur && cur.shortQty) || 0 : Number(cur && cur.longQty) || 0;
    const oldAvg = shortSide
      ? (oldQty > 0 && cur ? Number(cur.shortCost) / oldQty : 0)
      : (Number(cur && cur.longQty) > 0 ? Number(cur.longCost) / Number(cur.longQty) : 0);
    const differ = Math.abs(newQ - oldQty) / newQ > 0.01 || !(oldAvg > 0) || Math.abs(newAvg - oldAvg) / newAvg > 0.01;
    if (!differ) continue;
    console.log('ENTRY resync ' + sym + ' qty ' + oldQty.toFixed(4) + '→' + newQ.toFixed(4) + ' avg ' + (oldAvg > 0 ? oldAvg.toFixed(6) : '0') + '→' + newAvg.toFixed(6));
    const kept = Number(cur && cur.realizedMark) || 0;
    state.entry[sym] = shortSide
      ? { longQty: 0, longCost: 0, longMark: 0, shortQty: short, shortCost: short * avgS, shortMark: short * avgS, basis: 'venue', at: (cur && cur.at) || now, realizedMark: kept }
      : { longQty: long, longCost: long * avgL, longMark: long * avgL, shortQty: 0, shortCost: 0, shortMark: 0, basis: 'venue', at: (cur && cur.at) || now, realizedMark: kept };
  }
  state.entrySyncAt = now;
}
function pickRelease(state, book, now) {
  const rows = releaseCandidates(state, book, now);
  if (!rows.length) return null;
  return rows[0];
}
function releaseCandidates(state, book, now) {
  if (VENUE === 'kraken') return [];
  if (!releaseAllowed({
    sessionLossPct: Number(state.sessionLossPct) || 0,
    sessionCapPct: SESSION_LOSS * 100,
    stopDistPp: Number(state.stopDistPp),
    rail: !!state.halted || !!state.onRail,
  })) return [];
  const rows = [];
  for (const [sym, pos] of Object.entries(book.positions || {})) {
    const qty = Number(pos.long) || 0;
    const mid = Number(pos.mid) || 0;
    if (!(qty > 0) || !(mid > 0)) continue;
    const klass = holdingClass({ qty, mid, minNotional: Number(pos.quoteMin || 1), minSize: 0 });
    if (klass !== 'inventory') continue;
    const last = (state.lastFillAt && state.lastFillAt[sym]) || (state.entry && state.entry[sym] && state.entry[sym].at) || 0;
    if (!(last > 0)) continue;
    const idleH = (now - last) / 3600000;
    const k = releaseK({ idleH, idleNeed: RELEASE_IDLE_H, stepH: RELEASE_STEP_H });
    if (!(k >= 1)) continue;
    const entry = entryAvg(state.entry && state.entry[sym], 'long') || mid;
    const cost = costFloorPx({ entry, side: 'long', feeBps: makerFeeBps, profitBps: PROFIT_BPS });
    const floor = releaseStep({ entry, costFloor: cost, touch: mid, k, stepBps: RELEASE_STEP_BPS, maxLossBps: RELEASE_MAX_LOSS_BPS });
    const lossToTouch = Math.max(0, (floor - mid) * qty);
    rows.push({ sym, k, floor, qty, entry, lossToTouch, idleH, quoteMin: Number(pos.quoteMin || 1), mid });
  }
  rows.sort((a, b) => a.lossToTouch - b.lossToTouch || String(a.sym).localeCompare(String(b.sym)));
  return rows;
}
function fitReleaseBook(state, book, now) {
  const rows = releaseCandidates(state, book, now);
  const day = new Date().toISOString().slice(0, 10);
  let used = state.releaseDay && state.releaseDay.day === day ? Number(state.releaseDay.usd) || 0 : 0;
  const dayCap = RELEASE_MAX_DAY * Number(book.equity || 0);
  const fit = {};
  for (const row of rows) {
    const minQty = Math.max(0, row.quoteMin / Math.max(row.floor || row.mid || 1, 1e-12));
    const f = releaseQtyForBudget({
      entry: row.entry, floor: row.floor, qty: row.qty, feeBps: makerFeeBps, dayUsed: used, dayCap, minQty,
    });
    fit[row.sym] = { ...row, qty: f.qty, maxLoss: f.loss, hold: f.hold || '' };
    if (f.qty > 0) used += Number(f.loss) || 0;
  }
  return { best: rows[0] || null, fit };
}
function carryBpsPerHour(state, sym) {
  const c = state.carry && state.carry[sym];
  const rate = carryRateBps({
    usd: c && c.usd, notionalHours: c && c.notionalHours, perPair: !!(c && c.usd > 0 && c.notionalHours > 0),
    rollover4h: ROLLOVER_4H,
  });
  return rate;
}
function logHold(state, sym, ageMin, carryUsd) {
  state.holdLogAt = state.holdLogAt || {};
  if (Date.now() - (state.holdLogAt[sym] || 0) < 60 * 60 * 1000) return;
  state.holdLogAt[sym] = Date.now();
  console.log('HOLD ' + sym + ' ' + Math.round(ageMin) + ' carry=$' + Number(carryUsd || 0).toFixed(2));
}
async function quoteSymbol(row, book, state, clip, addOk, budget, rail) {
  rail = rail || {};
  const s = await stats(row);
  if (!s) return null;
  const mid = s.mid;
  state.touches = state.touches || {};
  state.touches[row.symbol] = { bid: s.bid, ask: s.ask, mid, at: Date.now() };
  const pos = book.positions[row.symbol] || { long: 0, short: 0 };
  const net = (Number(pos.long || 0) - Number(pos.short || 0)) * mid;
  const q = clip > 0 ? net / clip : 0;
  const spreads = (state.spreads && state.spreads[row.symbol]) || [];
  if (s.bid > 0 && s.ask > s.bid) {
    spreads.push((s.ask - s.bid) / mid * 10000);
    while (spreads.length > 180) spreads.shift();
    state.spreads = state.spreads || {};
    state.spreads[row.symbol] = spreads;
  }
  state.pxHist = state.pxHist || {};
  const pxHist = state.pxHist[row.symbol] || [];
  pxHist.push({ t: Date.now(), mid });
  while (pxHist.length > 200) pxHist.shift();
  state.pxHist[row.symbol] = pxHist;
  const entry = ensureEntry(state, row.symbol, pos, mid);
  const legacy = !!(entry && entry.basis === 'legacy');
  const ageMs = entry && entry.at ? Date.now() - Number(entry.at) : 0;
  const longAvg = entryAvg(entry, 'long');
  const shortAvg = entryAvg(entry, 'short');
  const plan = halfFor(median(spreads), s.sigmaWarmup ? 0 : s.sigma);
  const minH = plan.half;
  const model = asQuote({
    mid, q, sigma: s.sigmaWarmup ? 0 : (s.sigma || 0), gamma: GAMMA, kappa: KAPPA, tau: TAU,
    minHalf: minH, maxHalf: Math.max(MAX_HALF, minH), maxShift: MAX_SHIFT,
  });
  if (!model) return null;
  const halfBps = Math.round(model.half * 10000);
  const inc = row.quoteIncrement || 0.01;
  let lossOk = !!(rail.lossOk || rail.mode === 'cut');
  let bidPx = snap(model.bid, inc, 'buy');
  let askPx = snap(model.ask, inc, 'sell');
  if (!(bidPx < mid)) bidPx = snap(mid - inc, inc, 'buy');
  if (!(askPx > mid)) askPx = snap(mid + inc, inc, 'sell');
  if (!rail.forceTouch) {
    const floorBid = snap(mid * (1 - plan.half), inc, 'buy');
    const floorAsk = snap(mid * (1 + plan.half), inc, 'sell');
    if (!(Number(pos.long) > 0)) bidPx = Math.min(bidPx, floorBid);
    if (!(Number(pos.short) > 0)) askPx = Math.max(askPx, floorAsk);
  }
  const tightNeed = Math.max(1, 0.05 * Number(book.equity || 0));
  const tight = book.equity > 0 && Number(book.cash) + 1e-9 < tightNeed;
  const legacyWindow = legacy && tight ? 6 * 3600 * 1000 : 24 * 3600 * 1000;
  if (VENUE !== 'kraken' && Number(pos.long) > 0 && s.ask > 0) {
    state.unwindAt = state.unwindAt || {};
    if (!state.unwindAt[row.symbol]) state.unwindAt[row.symbol] = Date.now();
    const walked = unwindAsk({ bid: s.bid, ask: s.ask, tick: inc, ageMs: Date.now() - state.unwindAt[row.symbol], windowMs: MAX_HOLD_MIN * 60 * 1000 });
    if (walked > 0) askPx = walked;
  } else if (state.unwindAt && state.unwindAt[row.symbol]) delete state.unwindAt[row.symbol];
  if (VENUE === 'kraken' && !rail.forceTouch) {
    if (Number(pos.long) > 0 && s.ask > 0) askPx = s.ask;
    if (Number(pos.short) > 0 && s.bid > 0) bidPx = s.bid;
  }
  if (rail.forceTouch) {
    if (Number(pos.long) > 0 && s.ask > 0) askPx = s.ask;
    if (Number(pos.short) > 0 && s.bid > 0) bidPx = s.bid;
    const stepS = Number(state.stepAway && state.stepAway[row.symbol + ':sell'] || 0);
    const stepB = Number(state.stepAway && state.stepAway[row.symbol + ':buy'] || 0);
    if (stepS && Number(pos.long) > 0 && s.ask > 0) askPx = s.ask + stepS * inc;
    if (stepB && Number(pos.short) > 0 && s.bid > 0) bidPx = s.bid - stepB * inc;
  }
  const longFloor = longAvg > 0 ? exitBound({ entry: longAvg, side: 'long', feeBps: makerFeeBps, profitBps: PROFIT_BPS, touch: s.ask || mid, legacy, ageMs, windowMs: legacyWindow }) : 0;
  const shortCeil = shortAvg > 0 ? exitBound({ entry: shortAvg, side: 'short', feeBps: makerFeeBps, profitBps: PROFIT_BPS, touch: s.bid || mid, legacy, ageMs, windowMs: legacyWindow }) : 0;
  const hardLong = longAvg > 0 ? exitBound({ entry: longAvg, side: 'long', feeBps: makerFeeBps, profitBps: PROFIT_BPS }) : 0;
  const hardShort = shortAvg > 0 ? exitBound({ entry: shortAvg, side: 'short', feeBps: makerFeeBps, profitBps: PROFIT_BPS }) : 0;
  if (!lossOk && !legacy) {
    if (Number(pos.long) > 0 && longFloor > 0) askPx = Math.max(askPx, longFloor);
    if (Number(pos.short) > 0 && shortCeil > 0) bidPx = Math.min(bidPx, shortCeil);
  }
  const ageMin = ageMs / 60000;
  const carryUsd = (state.carry && state.carry[row.symbol] && state.carry[row.symbol].usd) || 0;
  if (VENUE === 'kraken' && !lossOk && ageMin >= 0.75 * MAX_HOLD_MIN) {
    if (Number(pos.long) > 0 && longAvg > 0) {
      const px = gradualHoldExit({ entry: longAvg, side: 'long', feeBps: makerFeeBps, profitBps: PROFIT_BPS, carryPerUnit: carryUsd / Number(pos.long), ageMin, maxHoldMin: MAX_HOLD_MIN, touch: s.ask || mid, halfBps: plan.bps });
      if (px > 0) askPx = px;
      logHold(state, row.symbol, ageMin, carryUsd);
    }
    if (Number(pos.short) > 0 && shortAvg > 0) {
      const px = gradualHoldExit({ entry: shortAvg, side: 'short', feeBps: makerFeeBps, profitBps: PROFIT_BPS, carryPerUnit: carryUsd / Number(pos.short), ageMin, maxHoldMin: MAX_HOLD_MIN, touch: s.bid || mid, halfBps: plan.bps });
      if (px > 0) bidPx = px;
      logHold(state, row.symbol, ageMin, carryUsd);
    }
  }
  let blockSell = false;
  let blockBuy = false;
  let far = state.tooFar && state.tooFar[row.symbol];
  if (far && far.n >= 3) {
    const touch = far.side === 'sell' ? (s.ask || mid) : (s.bid || mid);
    const stuckAt = Number(far.touch) > 0 ? Number(far.touch) : Number(far.px);
    const unchanged = !(touch > 0) || (stuckAt > 0 && Math.abs(touch - stuckAt) / stuckAt < 0.001);
    if (unchanged) {
      if (far.side === 'sell') blockSell = true;
      else if (far.side === 'buy') blockBuy = true;
    } else {
      delete state.tooFar[row.symbol];
      far = null;
    }
  }
  if (far && far.n > 0 && far.n < 3) {
    if (far.side === 'sell' && !blockSell) {
      const touch = s.ask || mid;
      let next = far.n >= 2 ? touch : halveToward(far.px || askPx, touch, far.n);
      if (!legacy && !lossOk && hardLong > 0) next = Math.max(next, hardLong);
      askPx = next;
    } else if (far.side === 'buy' && !blockBuy) {
      const touch = s.bid || mid;
      let next = far.n >= 2 ? touch : halveToward(far.px || bidPx, touch, far.n);
      if (!legacy && !lossOk && hardShort > 0) next = Math.min(next, hardShort);
      bidPx = next;
    }
  }
  if (VENUE !== 'kraken' && mid > 0 && MAX_FROM_MID > 0) {
    const bandAsk = clampToBand(askPx, mid, MAX_FROM_MID);
    const bandBid = clampToBand(bidPx, mid, MAX_FROM_MID);
    if (legacy || lossOk || !(hardLong > 0) || bandAsk + 1e-12 >= hardLong) askPx = bandAsk;
    if (legacy || lossOk || !(hardShort > 0) || bandBid - 1e-12 <= hardShort) bidPx = bandBid;
    if (s.bid > 0 && askPx <= s.bid) askPx = s.bid + inc;
    if (s.ask > 0 && bidPx >= s.ask) bidPx = s.ask - inc;
  }
  const ageMinNow = ageMs / 60000;
  const adverseLong = longAvg > 0 && mid > 0 && Number(pos.long) > 0 ? Math.max(0, (longAvg - mid) / longAvg) : 0;
  const adverseShort = shortAvg > 0 && mid > 0 && Number(pos.short) > 0 ? Math.max(0, (mid - shortAvg) / shortAvg) : 0;
  const sigmaMove = (s.sigmaWarmup ? 0 : Number(s.sigma) || 0) * Math.sqrt(Math.max(1, ageMinNow) / 15);
  const haltKind = state.halted === 'day-loss' || state.halted === 'margin-halt' ? state.halted : '';
  const risk = riskAllowsLoss({
    ml: book.ml, cut: ML_CUT, adverseFrac: Math.max(adverseLong, adverseShort), sigmaMove,
    stopSigma: STOP_SIGMA, stopPct: STOP_PCT, ageMin: ageMinNow, maxHoldMin: MAX_HOLD_MIN, haltKind,
  });
  const costLong = roundTripFloorPx({ entry: longAvg, side: 'long', feeBps: makerFeeBps, minEdgeBps: MIN_EDGE, tick: inc });
  const costShort = roundTripFloorPx({ entry: shortAvg, side: 'short', feeBps: makerFeeBps, minEdgeBps: MIN_EDGE, tick: inc });
  const spreadMed = median(((state.spreads && state.spreads[row.symbol]) || []).slice(-30));
  const needBps = Math.max(openingNeedBps(), roundTripPadBps({ feeBps: makerFeeBps, minEdgeBps: MIN_EDGE }));
  const distCap = Math.max(MAX_QUOTE_DIST, (Number(spreadMed) || 0) / 2 + needBps);
  const lastFill = state.lastFill && state.lastFill[row.symbol];
  const fillAt = Number((state.lastFillAt && state.lastFillAt[row.symbol]) || 0) || (lastFill && lastFill.time ? Date.parse(lastFill.time) || 0 : 0);
  const fillAgeMin = fillAt > 0 ? Math.max(0, (Date.now() - fillAt) / 60000) : 0;
  let effOppBid = 0;
  let effOppAsk = 0;
  let riskTag = '';
  if (state.halted === 'day-loss') riskTag = 'day-kill';
  else if (state.halted === 'lifetime-dd') riskTag = 'lifetime-rail';
  else if (state.halted && state.haltAction === 'delever') riskTag = 'halt-delever';
  else if (state.halted && state.haltAction === 'cap-exit') riskTag = 'halt-cap';
  else if (rail.mode === 'cut' && book.ml != null && book.ml < ML_HALT) riskTag = 'liq';
  const exempt = riskExempt(riskTag);
  if (lastFill && Number(lastFill.price) > 0 && !exempt) {
    const sellFill = String(lastFill.side) === 'sell';
    const buyFill = String(lastFill.side) === 'buy';
    const protectQty = sellFill ? Number(pos.short) || 0 : Number(pos.long) || 0;
    const info = anchorActive({
      fill: lastFill.price, mid, sigma: s.sigmaWarmup ? 0 : (Number(s.sigma) || 0), ageMin: fillAgeMin,
      posQty: protectQty, minQty: Number(row.baseMin || row.ordermin || 0),
      minNotional: Number(row.quoteMin || pos.quoteMin || 1),
      ttlH: ANCHOR_TTL_H, sigmaK: ANCHOR_SIGMA_K, needBps, flatExpire: ANCHOR_FLAT,
      warming: !!s.sigmaWarmup || !(Number(s.sigma) > 0),
    });
    if (!info.active && info.reason && info.reason !== 'none') {
      logAnchorExpire(state, row.symbol, sellFill ? 'sell' : 'buy', lastFill.price, info);
    }
    if (info.active && sellFill && !(Number(pos.short) > 0)) {
      const raw = oppositeFloorPx({ fillPx: lastFill.price, side: 'sell', feeBps: makerFeeBps, minEdgeBps: MIN_EDGE, tick: inc });
      const followed = followMidQuote({ px: bidPx, side: 'buy', mid, touch: s.bid || mid, anchorPx: raw, anchorOn: true, capBps: distCap });
      bidPx = followed.px;
      effOppBid = followed.effAnchor;
    }
    if (info.active && buyFill && !(Number(pos.long) > 0)) {
      const raw = oppositeFloorPx({ fillPx: lastFill.price, side: 'buy', feeBps: makerFeeBps, minEdgeBps: MIN_EDGE, tick: inc });
      const followed = followMidQuote({ px: askPx, side: 'sell', mid, touch: s.ask || mid, anchorPx: raw, anchorOn: true, capBps: distCap });
      askPx = followed.px;
      effOppAsk = followed.effAnchor;
    }
  }
  if (!exempt) {
    if (Number(pos.long) > 0 && costLong > 0) askPx = Math.max(askPx, costLong);
    if (Number(pos.short) > 0 && costShort > 0) bidPx = Math.min(bidPx, costShort);
  } else if (riskTag === 'halt-delever') {
    if (Number(pos.long) > 0 && s.ask > 0) askPx = s.ask;
    if (Number(pos.short) > 0 && s.bid > 0) bidPx = s.bid;
  } else if (riskTag) {
    if (Number(pos.long) > 0) {
      askPx = stepToward({ from: costLong || askPx, to: s.ask || mid, halfBps: plan.bps, steps: riskStep(state, row.symbol + ':halt-sell'), entry: longAvg || mid });
    }
    if (Number(pos.short) > 0) {
      bidPx = stepToward({ from: costShort || bidPx, to: s.bid || mid, halfBps: plan.bps, steps: riskStep(state, row.symbol + ':halt-buy'), entry: shortAvg || mid });
    }
  }
  let haltExit = '';
  if (!exempt && state.halted === 'session-loss' && state.haltPhase === 'B') {
    if (Number(pos.long) > 0 && (costLong > 0 || longAvg > 0)) {
      const cost = costLong || longAvg;
      const steps = riskStep(state, row.symbol + ':halt-sell');
      askPx = haltTimeoutPx({
        cost, side: 'long', touch: s.ask || mid, halfBps: plan.bps, steps,
        maxLossPct: HALT_EXIT_LOSS, equity: book.equity, qty: Number(pos.long),
        haltLossUsed: haltLossUsed(state, row.symbol),
      });
      haltExit = 'halt-timeout';
      state.haltLossPlan = state.haltLossPlan || {};
      state.haltLossPlan[row.symbol] = Math.max(0, (cost - askPx) * Number(pos.long));
    }
    if (Number(pos.short) > 0 && (costShort > 0 || shortAvg > 0)) {
      const cost = costShort || shortAvg;
      const steps = riskStep(state, row.symbol + ':halt-buy');
      bidPx = haltTimeoutPx({
        cost, side: 'short', touch: s.bid || mid, halfBps: plan.bps, steps,
        maxLossPct: HALT_EXIT_LOSS, equity: book.equity, qty: Number(pos.short),
        haltLossUsed: haltLossUsed(state, row.symbol),
      });
      haltExit = 'halt-timeout';
      state.haltLossPlan = state.haltLossPlan || {};
      state.haltLossPlan[row.symbol + ':short'] = Math.max(0, (bidPx - cost) * Number(pos.short));
    }
  }
  let buyOpenPx = bidPx;
  let buyOpenMid = mid;
  let sellOpenPx = askPx;
  let sellOpenMid = mid;
  if (VENUE !== 'kraken' && !row.dustBid) {
    const fresh = freshBookMid({ bookBid: s.bid, bookAsk: s.ask, feedMid: mid, needBps, spreadMedBps: spreadMed });
    if (fresh.stale && fresh.mid > 0) {
      state.midStaleAt = state.midStaleAt || {};
      if (Date.now() - (state.midStaleAt[row.symbol] || 0) > 3600 * 1000) {
        state.midStaleAt[row.symbol] = Date.now();
        console.log('MID stale ' + row.symbol + ' src=feed diff=' + Math.round(fresh.diffBps) + 'bp');
      }
      if (!(Number(pos.short) > 0)) { buyOpenPx = fresh.mid; buyOpenMid = fresh.mid; }
      if (!(Number(pos.long) > 0)) { sellOpenPx = fresh.mid; sellOpenMid = fresh.mid; }
    }
  }
  let blockOpenBuy = false;
  let blockOpenSell = false;
  let openBuyWhy = '';
  let openSellWhy = '';
  if (!(Number(pos.short) > 0) && !exempt && !row.dustBid) {
    const w = widenOpen(buyOpenPx, 'buy', buyOpenMid, inc, needBps, s.bid, s.ask, spreadMed);
    if (w.why === 'ok' || w.why === 'clamped') {
      bidPx = w.px;
      if (w.why === 'clamped') logClamp(state, row.symbol, 'buy', w.fromBps, w.distTouch, w.cap);
    } else { blockOpenBuy = true; openBuyWhy = gateText(w); }
  }
  if (!(Number(pos.long) > 0) && !exempt && !row.dustBid) {
    const w = widenOpen(sellOpenPx, 'sell', sellOpenMid, inc, needBps, s.ask, s.bid, spreadMed);
    if (w.why === 'ok' || w.why === 'clamped') {
      askPx = w.px;
      if (w.why === 'clamped') logClamp(state, row.symbol, 'sell', w.fromBps, w.distTouch, w.cap);
    } else { blockOpenSell = true; openSellWhy = gateText(w); }
  }
  if (s.bid > 0 && askPx > 0 && askPx <= s.bid) askPx = s.bid + inc;
  if (s.ask > 0 && bidPx > 0 && bidPx >= s.ask) bidPx = s.ask - inc;
  if (haltExit && !exempt && Number(pos.long) > 0) {
    const bound = haltExitBound({ cost: costLong || longAvg, side: 'long', maxLossPct: HALT_EXIT_LOSS, equity: book.equity, qty: Number(pos.long), haltLossUsed: haltLossUsed(state, row.symbol) });
    if (bound > 0 && askPx + 1e-12 < bound) askPx = bound;
  }
  if (haltExit && !exempt && Number(pos.short) > 0) {
    const bound = haltExitBound({ cost: costShort || shortAvg, side: 'short', maxLossPct: HALT_EXIT_LOSS, equity: book.equity, qty: Number(pos.short), haltLossUsed: haltLossUsed(state, row.symbol + ':short') });
    if (bound > 0 && bidPx - 1e-12 > bound) bidPx = bound;
  }
  bidPx = formatPrice(bidPx, row.pairDecimals ?? 8);
  askPx = formatPrice(askPx, row.pairDecimals ?? 8);
  let releasePlan = null;
  let releasePx = 0;
  const releaseFit = state.releaseFit && state.releaseFit[row.symbol];
  if (VENUE !== 'kraken' && releaseFit && Number(pos.long) > 0 && !rail.lossOk && !state.halted) {
    const day = new Date().toISOString().slice(0, 10);
    if (releaseFit.hold === 'day-cap' || !(releaseFit.qty > 0)) {
      if (releaseFit.hold === 'day-cap' && state.releaseHoldLog !== row.symbol + ':' + day) {
        state.releaseHoldLog = row.symbol + ':' + day;
        console.log('RELEASE hold ' + row.symbol + ' reason=day-cap');
      }
    } else {
      const touch = s.ask > 0 ? s.ask : mid;
      releasePx = Math.max(Number(releaseFit.floor) || 0, touch || 0);
      if (s.bid > 0 && releasePx <= s.bid) releasePx = s.bid + inc;
      releasePlan = { qty: releaseFit.qty, k: releaseFit.k, maxLoss: releaseFit.maxLoss };
    }
  }
  let parkPlan = null;
  let parkPx = 0;
  if (VENUE === 'coinbase' && Number(pos.long) > 0 && mid > 0 && !exempt && !rail.lossOk) {
    const entryPx = longAvg || 0;
    const parkCost = entryPx > 0 ? costFloorPx({ entry: entryPx, side: 'long', feeBps: makerFeeBps, profitBps: PROFIT_BPS }) : 0;
    const parkedNow = parkCost > mid * 1.05 + 1e-12;
    const lastPark = (state.lastFillAt && state.lastFillAt[row.symbol]) || (entry && entry.at) || 0;
    const idleH = lastPark > 0 ? (Date.now() - Number(lastPark)) / 3600000 : 0;
    const touchAsk = s.ask > 0 ? s.ask : mid;
    const lossBound = entryPx > 0 ? entryPx * (1 - RELEASE_MAX_LOSS_BPS / 10000) : 0;
    if (parkedNow && touchAsk > 0 && lossBound > touchAsk + 1e-12) {
      state.parkStuckLog = state.parkStuckLog || {};
      if (Date.now() - (state.parkStuckLog[row.symbol] || 0) > 6 * 3600 * 1000) {
        state.parkStuckLog[row.symbol] = Date.now();
        const lossBp = entryPx > 0 ? Math.round((entryPx - touchAsk) / entryPx * 10000) : 0;
        console.log('PARK stuck ' + row.symbol + ' loss=' + lossBp + 'bp bound=' + pxText(lossBound) + ' touch=' + pxText(touchAsk));
      }
    }
    if (parkedNow && idleH + 1e-9 >= PARK_STEP_H) {
      const plan = parkStepPlan({
        entry: entryPx, costFloor: parkCost, touch: touchAsk, idleH,
        stepH: PARK_STEP_H, stepBps: RELEASE_STEP_BPS, maxLossBps: RELEASE_MAX_LOSS_BPS,
        qty: Number(pos.long), feeBps: makerFeeBps,
        stopDistPp: Number(state.stopDistPp), capital: Number(state.capitalShown) || 0,
        deepMode: PARK_DEEP_MODE, deepH: PARK_DEEP_H, deepMaxLossBps: PARK_DEEP_MAX,
      });
      if (plan.ok && plan.px > 0) {
        parkPx = plan.px;
        if (s.bid > 0 && parkPx <= s.bid) parkPx = s.bid + inc;
        parkPlan = plan;
      }
    }
  }
  if (releasePlan || parkPlan) {
    const lossBound = longAvg > 0 ? longAvg * (1 - RELEASE_MAX_LOSS_BPS / 10000) : 0;
    const resolved = exitAskPx({
      releasePx: releasePlan ? releasePx : 0,
      parkPx: parkPlan ? parkPx : 0,
      touch: s.ask > 0 ? s.ask : 0,
      lossBound,
    });
    if (resolved > 0) askPx = formatPrice(resolved, row.pairDecimals ?? 8);
  }
  const spotOpen = VENUE === 'kraken' && (!row.marginOk || !!row.longOnly);
  let lev = 0;
  if (VENUE === 'kraken' && row.marginOk && !row.longOnly) {
    const keyB = row.symbol + ':buy';
    const keyS = row.symbol + ':sell';
    state.levOk = state.levOk || {};
    if (!state.levOk[keyB]) state.levOk[keyB] = await probeLev(row, 'buy', mid);
    if (!state.levOk[keyS]) state.levOk[keyS] = await probeLev(row, 'sell', mid);
    lev = Math.max(state.levOk[keyB], state.levOk[keyS]);
  }
  const reduce = !!rail.onRail || !!state.halted;
  const cut = rail.mode === 'cut';
  let buySz = 0; let sellSz = 0;
  let cbMiss = '';
  let keepBid = false;
  let inSlot = false;
  const minUsd = Number(row.quoteMin || pos.quoteMin || 1);
  const lot = row.lotDecimals ?? 8;
  const frac = rail.halfSize || cut ? 0.5 : 1;
  const focusedOut = rail.focus && rail.focus !== row.symbol;
  if (!(focusedOut && reduce)) {
    if (row.dustBid) {
      sellSz = 0;
      const baseMin = Number(row.baseMin || row.ordermin || 0);
      const qty = Number(row.qty || pos.long || 0);
      if (dustCanExit({ qty, mid, minSize: baseMin, minNotional: minUsd })) {
        const floor = roundTripFloorPx({ entry: longAvg || mid, side: 'long', feeBps: makerFeeBps, minEdgeBps: MIN_EDGE, tick: inc });
        const touch = s.ask > 0 ? s.ask : mid;
        askPx = formatPrice(Math.max(floor || 0, touch || 0), row.pairDecimals ?? 8);
        sellSz = formatVolume(qty, lot);
        buySz = 0;
      } else {
        const tickOk = !(Number(row.tickBps) > 10);
        const dec = dustTopupDecision({
          dustUsd: row.dustUsd, venueMin: minUsd, listed: row.listed !== false && !row.unlisted && tickOk,
          bufferMul: DUST_TOPUP_BUFFER,
        });
        const topup = dec.usd;
        const forced = !!(budget && budget.forceTopup === row.symbol);
        const allow = !!(budget && (budget.dustTopupOk || forced) && !dec.reason && topup > 0 && tickOk && !s.sigmaWarmup);
        if (addOk && allow) {
          if (s.bid > 0) bidPx = formatPrice(s.bid, row.pairDecimals ?? 8);
          if (bidPx > 0) {
            buySz = formatVolume(topup / bidPx, lot);
            row.dustTopupUsd = topup;
            if (forced) budget.forceTopup = '';
          } else row.dustNoCash = true;
        } else {
          if (s.sigmaWarmup) {
            state.dustVolSkip = state.dustVolSkip || {};
            state.dustVolSkip[row.symbol] = Date.now() + 30 * 60 * 1000;
          }
          row.dustNoCash = true;
        }
      }
    } else if (reduce && state.belowMin && state.belowMin[row.symbol]) {
      buySz = 0;
      sellSz = 0;
    } else if (reduce && (Number(pos.long) > 0 || Number(pos.short) > 0)) {
      if (Number(pos.long) > 0) sellSz = formatVolume(Number(pos.long) * frac, lot);
      if (Number(pos.short) > 0) buySz = formatVolume(Number(pos.short) * frac, lot);
    } else if (VENUE === 'coinbase') {
      const klass = holdingClass({ qty: Number(pos.long) || 0, mid, minNotional: minUsd, minSize: Number(row.baseMin || row.ordermin || 0) });
      if (klass === 'inventory') {
        sellSz = formatVolume(releasePlan ? releasePlan.qty : Number(pos.long), lot);
        if (state.belowMin) delete state.belowMin[row.symbol];
      } else if (Number(pos.long) > 0) {
        markDust(state, row.symbol, mid);
      }
      const slots = Math.max(1, Number(budget && budget.slots) || 1);
      const openingMaxDist = blockOpenBuy && String(openBuyWhy || '').split(' ')[0] === 'max-dist';
      if (openingMaxDist) {
        state.slotReleaseAt = state.slotReleaseAt || {};
        if (Date.now() - (state.slotReleaseAt[row.symbol] || 0) > 10 * 60 * 1000) {
          state.slotReleaseAt[row.symbol] = Date.now();
          console.log('SLOT release ' + row.symbol);
        }
        if (budget && !(state.scanPool && state.scanPool.length)) {
          const nextSlots = Math.max(1, slots - 1);
          if (nextSlots < Number(budget.slots)) {
            budget.slots = nextSlots;
            budget.clip = loopClipUsd({ budget: Number(budget.start) || 0, slots: nextSlots, venueMin: minUsd, haircut: 0.96 });
          }
        }
      } else if (row.slotPull || (budget && (budget.slotUsed || 0) < Number(budget.slots || slots))) {
        inSlot = true;
      }
      const curEarly = (book.mine[row.symbol] || []).find((o) => o.side === 'buy');
      const ownN = curEarly ? Number(curEarly.price) * Number(curEarly.size) : 0;
      const openPxTol = !reduce && !rail.mode && !(Number(pos.short) > 0) ? buyRepriceTol(s.sigmaWarmup ? 0 : s.sigma) : 0.0015;
      keepBid = !!(curEarly && ownN > 0 && bidPx > 0 && Math.abs(Number(curEarly.price) - bidPx) / bidPx < openPxTol);
      if (keepBid && Number(budget && budget.clip) > 0) {
        const clipNow = Number(budget.clip);
        if (ownN > clipNow * 1.05 + 1e-6 || (ownN + 1e-6 < clipNow * 0.85 && Math.max(0, Number(budget.left) || 0) + ownN + 1e-6 >= clipNow && Math.max(0, Number(budget.free) || 0) + ownN + 1e-6 >= clipNow)) {
          keepBid = false;
        }
      }
      let wantUsd = 0;
      if (!inSlot) cbMiss = 'slots';
      else if (!(q < MAX_Q)) cbMiss = 'max-q';
      else if (!(bidPx > 0)) cbMiss = 'no-bid';
      else if (!keepBid) {
        const twiceUntil = state.fundsTwice && state.fundsTwice[row.symbol];
        const twice = twiceUntil && Date.now() < Number(twiceUntil);
        const clipNow = twice ? Math.min(Number(budget.clip) || minUsd, minUsd) : (Number(budget.clip) || 0);
        const leftFor = Math.max(0, Number(budget.left) || 0) + ownN;
        const freeFor = Math.max(0, Number(budget.free) || 0) + ownN;
        const plan = coinbaseWantUsd({ clip: clipNow, left: leftFor, free: freeFor, venueMin: minUsd });
        if (plan.gate === 'budget-spent') cbMiss = 'budget-spent left=$' + Number(budget.left || 0).toFixed(2) + ' clip=$' + Number(clipNow || 0).toFixed(2);
        else if (plan.gate) cbMiss = 'free-cash free=$' + Number(budget.free || 0).toFixed(2) + ' need=$' + Number(clipNow || minUsd).toFixed(2);
        else wantUsd = plan.usd;
      }
      const nameCap = Number(budget && budget.nameCap) || 0;
      if (nameCap > 0 && wantUsd > nameCap + 1e-6) {
        wantUsd = nameCap;
        budget.nameCapLogged = budget.nameCapLogged || {};
        if (!budget.nameCapLogged[row.symbol]) {
          budget.nameCapLogged[row.symbol] = true;
          console.log('BOOK concentrate ' + row.symbol + ' cap=$' + nameCap.toFixed(2));
        }
      }
      if (nameCap > 0) {
        // Count inventory already held: held value + this bid must stay within the per-coin cap.
        const heldUsd = Math.max(0, Number(pos.long) || 0) * (Number(mid) || 0);
        const room = nameCapBidRoom({ cap: nameCap, heldUsd });
        if (keepBid && heldUsd + ownN > nameCap + 1e-6) keepBid = false;
        if (!keepBid && wantUsd > room + 1e-9) {
          wantUsd = room;
          if (room + 1e-9 < minUsd) {
            wantUsd = 0;
            if (!cbMiss) cbMiss = 'name-cap held=$' + heldUsd.toFixed(2) + ' cap=$' + nameCap.toFixed(2);
          }
          budget.nameCapLogged = budget.nameCapLogged || {};
          if (!budget.nameCapLogged[row.symbol + ':held']) {
            budget.nameCapLogged[row.symbol + ':held'] = true;
            console.log('BOOK name-cap ' + row.symbol + ' held=$' + heldUsd.toFixed(2) + ' room=$' + room.toFixed(2) + ' cap=$' + nameCap.toFixed(2));
          }
        }
      }
      if (addOk && !cbMiss && q < MAX_Q && bidPx > 0 && wantUsd > 0) buySz = formatVolume(wantUsd / bidPx, lot);
    } else if (!reduce) {
      const useLev = spotOpen ? 1 : ((state.levRamp && Number(state.levRamp.lev) > 0) ? Number(state.levRamp.lev) : (lev || 2));
      const room = krakenNotionalRoom({
        equity: book.equity, lev: useLev, stop: ML_STOP,
        usedMargin: rail.margin ? rail.margin.used : 0, bookFrac: BOOK_TARGET,
        spot: spotOpen,
      });
      const sz = room.notional > 0 && mid > 0 ? room.notional / mid : 0;
      if (q < MAX_Q && sz > 0) buySz = formatVolume(sz, lot);
      if (!spotOpen && q > -MAX_Q && row.shortable !== false && sz > 0) sellSz = formatVolume(sz, lot);
    }
  }
  if (blockSell) sellSz = 0;
  if (blockBuy) buySz = 0;
  if (reduce) {
    const fitReduce = (sz, px, posQty) => {
      if (!(sz > 0) || !(px > 0)) return 0;
      const minSz = Math.max(Number(row.ordermin || row.baseMin || 0), px > 0 ? minUsd / px : 0);
      const fit = roundUpReduce({ size: Number(sz), minSize: minSz, posQty });
      if (fit.dust) { markDust(state, row.symbol, mid); return 0; }
      return formatVolume(fit.size, lot);
    };
    if (Number(pos.long) > 0) sellSz = fitReduce(sellSz, askPx, Number(pos.long));
    if (Number(pos.short) > 0) buySz = fitReduce(buySz, bidPx, Number(pos.short));
  }
  const rampLev = state.levRamp && Number(state.levRamp.lev) > 0 ? Number(state.levRamp.lev) : 0;
  const posLev = Number(pos.lev) >= 2 ? Number(pos.lev) : 0;
  let buyLev = VENUE === 'kraken' ? (posLev || state.levOk[row.symbol + ':buy'] || lev) : 0;
  let sellLev = VENUE === 'kraken' ? (posLev || state.levOk[row.symbol + ':sell'] || lev) : 0;
  if (rampLev > 0 && VENUE === 'kraken') {
    if (opensRisk(Number(pos.long || 0) - Number(pos.short || 0), 'buy')) buyLev = Math.min(buyLev || rampLev, rampLev);
    if (opensRisk(Number(pos.long || 0) - Number(pos.short || 0), 'sell')) sellLev = Math.min(sellLev || rampLev, rampLev);
  }
  if (spotOpen) { buyLev = 0; sellLev = 0; }
  const orderminNow = Number(row.ordermin || row.baseMin || 0);
  const dustShort = VENUE === 'kraken' && Number(pos.short) > 0 && orderminNow > 0 && Number(pos.short) + 1e-12 < orderminNow;
  const dustLong = VENUE === 'kraken' && Number(pos.long) > 0 && orderminNow > 0 && Number(pos.long) + 1e-12 < orderminNow;
  let closeExact = false;
  let buyMiss = '';
  if (dustShort || dustLong) {
    if (dustShort) {
      const entryPx = shortAvg;
      if (entryPx > 0 && mid > 0 && mid + 1e-12 < entryPx) {
        const capPx = entryPx * (1 - (makerFeeBps + PROFIT_BPS) / 10000);
        if (capPx > 0) bidPx = Math.min(Number(bidPx) || capPx, capPx);
        if (s.ask > 0 && bidPx >= s.ask) bidPx = s.ask - inc;
        bidPx = formatPrice(Math.max(0, bidPx), row.pairDecimals ?? 8);
      }
      const excessQty = Math.max(0, orderminNow - Number(pos.short));
      const excessUsd = excessQty * (mid || 0);
      const useLev = (state.levRamp && state.levRamp.lev) || RESET_LEV;
      const room = krakenNotionalRoom({
        equity: book.equity, lev: Math.max(2, useLev), stop: ML_STOP,
        usedMargin: rail.margin ? rail.margin.used : 0, bookFrac: BOOK_TARGET,
      });
      const excessOk = excessUsd <= 0.30 * Number(book.equity || 0) + 1e-9 && (room.notional <= 0 || excessUsd <= room.notional + 1e-9);
      state.dustClosePlan = state.dustClosePlan || {};
      const cached = state.dustClosePlan[row.symbol];
      let exactOk = !!(cached && Date.now() - cached.at < 10 * 60 * 1000 && cached.exact);
      if (!(cached && Date.now() - cached.at < 10 * 60 * 1000) && bidPx > 0) {
        try {
          await krakenOnce('AddOrder', {
            pair: row.orderPair, type: 'buy', ordertype: 'limit', oflags: 'post',
            price: String(bidPx), volume: String(pos.short), validate: true, reduce_only: true,
            ...(row.marginOk && !row.longOnly ? { leverage: String(Math.max(2, useLev)) } : {}),
          });
          exactOk = true;
        } catch (e) {
          exactOk = false;
          if (!/volume|minimum|ordermin/i.test(String(e.message || e))) console.log('CLOSE validate ' + row.symbol + ' ' + (e.message || e));
        }
        state.dustClosePlan[row.symbol] = { at: Date.now(), exact: exactOk };
      }
      if (exactOk && bidPx > 0) {
        buySz = formatVolume(Number(pos.short), lot);
        closeExact = true;
        sellSz = 0;
        console.log('CLOSE ' + row.symbol + ' exact qty=' + pos.short);
      } else if (excessOk && (addOk || state.halted) && bidPx > 0) {
        buySz = formatVolume(orderminNow, lot);
        sellSz = 0;
        state.excessExit = state.excessExit || {};
        state.excessExit[row.symbol] = { qty: excessQty, entry: Number(bidPx), at: Date.now() };
        console.log('CLOSE ' + row.symbol + ' ordermin=' + orderminNow + ' excess=' + excessQty.toFixed(4) + ' ask-after-fill');
      } else {
        buySz = 0;
        sellSz = 0;
        buyMiss = 'below-min';
      }
    }
    if (dustLong) {
      const minNotional = orderminNow * (mid || 0);
      const afford = minNotional > 0 && minNotional <= 0.30 * Number(book.equity || 0);
      if (sellSz > 0) sellSz = formatVolume(Number(sellSz) + Number(pos.long), lot);
      else if (afford) sellSz = formatVolume(orderminNow, lot);
      else sellSz = 0;
    }
  }
  if (state.probation && VENUE === 'kraken' && !reduce && !closeExact && orderminNow > 0) {
    if (buySz > orderminNow) buySz = formatVolume(orderminNow, lot);
    if (sellSz > orderminNow) sellSz = formatVolume(orderminNow, lot);
  }
  if (riskTag === 'halt-delever') {
    const eqNow = Math.max(0, Number(book.equity || 0) - pendingOf(state));
    const capN = HALT_MAX_LEV * eqNow;
    if (Number(pos.long) > 0 && askPx > 0) {
      const excess = Math.max(0, Number(pos.long) * mid - capN);
      sellSz = excess > 0 ? formatVolume(excess / askPx, lot) : 0;
      buySz = 0;
    }
    if (Number(pos.short) > 0 && bidPx > 0) {
      const excess = Math.max(0, Number(pos.short) * mid - capN);
      buySz = excess > 0 ? formatVolume(excess / bidPx, lot) : 0;
      sellSz = 0;
    }
  }
  const cooling = (state.pairCooldown && state.pairCooldown[row.symbol] || 0) > Date.now();
  if (cooling) {
    const netNow = Number(pos.long || 0) - Number(pos.short || 0);
    if (buySz > 0 && opensRisk(netNow, 'buy')) buySz = 0;
    if (sellSz > 0 && opensRisk(netNow, 'sell')) sellSz = 0;
  }
  const mine = book.mine[row.symbol] || [];
  const klassNow = holdingClass({ qty: Number(pos.long) || 0, mid, minNotional: minUsd, minSize: Number(row.baseMin || row.ordermin || 0) });
  if (klassNow === 'inventory' && state.belowMin) delete state.belowMin[row.symbol];
  if (VENUE !== 'kraken' && sellSz > 0 && askPx * sellSz + 1e-9 < minUsd) {
    markDust(state, row.symbol, mid);
    sellSz = 0;
  } else if (sellSz > 0 && state.belowMin && klassNow === 'inventory') delete state.belowMin[row.symbol];
  const gates = [];
  const gate = (side, why) => {
    if (gates.some((g) => g.startsWith(side + ' '))) return;
    gates.push(side + ' ' + why);
    if (String(why || '').split(' ')[0] === 'below-min') {
      state.dustGate = state.dustGate || {};
      state.dustGate[row.symbol] = true;
      return;
    }
    logGate(state, row.symbol, side, why);
  };
  const netQty = Number(pos.long || 0) - Number(pos.short || 0);
  const hasPos = Number(pos.long || 0) > 0 || Number(pos.short || 0) > 0;
  if (blockOpenBuy && !(Number(pos.short) > 0)) { buySz = 0; if (openBuyWhy) gate('buy', openBuyWhy); }
  if (blockOpenSell && !(Number(pos.long) > 0)) { sellSz = 0; if (openSellWhy) gate('sell', openSellWhy); }
  if (reduce && hasPos) {
    const why = state.halted || rail.mode === 'halt' ? 'halt' : rail.mode === 'cut' ? 'cut' : 'stop';
    if (!(Number(pos.short) > 0)) gate('buy', why);
    if (!(Number(pos.long) > 0)) gate('sell', why);
  }
  if (s.sigmaWarmup) {
    if (buySz > 0 && opensRisk(netQty, 'buy')) { buySz = 0; gate('buy', 'vol-warmup'); }
    if (sellSz > 0 && opensRisk(netQty, 'sell')) { sellSz = 0; gate('sell', 'vol-warmup'); }
  }
  if (VENUE !== 'kraken' && tight && buySz > 0) {
    const curBuy = (book.mine[row.symbol] || []).find((o) => o.side === 'buy');
    const cost = buySz * bidPx * (feeMul(makerFeeBps) || 1);
    if (!curBuy && !(cost <= Number(book.cash) + 1e-9)) {
      buySz = 0;
      gate('buy', 'budget-tight cash=$' + Number(book.cash || 0).toFixed(2) + ' need=$' + cost.toFixed(2));
    }
  }
  if (VENUE === 'kraken' && !reduce) {
    const rateN = Math.max(buySz * bidPx, sellSz * askPx, Number(pos.value) || Math.abs(net));
    const rateRow = carryBpsPerHour(state, row.symbol);
    const rate = rateRow.bps;
    state.carryShown = rateRow;
    if (Date.now() - (state.carryLogAt || 0) > 3600 * 1000) {
      state.carryLogAt = Date.now();
      const acc = state.carryAccount || {};
      console.log('CARRY rate=' + rate.toFixed(2) + 'bp/h src=' + rateRow.src + ' usd=$' + Number((state.carry && state.carry[row.symbol] && state.carry[row.symbol].usd) || acc.usd || 0).toFixed(4) + ' nh=' + Number((state.carry && state.carry[row.symbol] && state.carry[row.symbol].notionalHours) || acc.notionalHours || 0).toFixed(1));
    }
    const ordermin = Number(row.ordermin) || 0;
    if (buySz > 0 && opensRisk(netQty, 'buy')) {
      const n = notionalForCarry({ notional: buySz * bidPx, holdMin: MAX_HOLD_MIN, bpsPerHour: rate, profitBps: PROFIT_BPS, minNotional: Math.max(minUsd, ordermin * bidPx) });
      if (!(n > 0)) { buySz = 0; gate('buy', 'carry'); }
      else buySz = formatVolume(n / bidPx, lot);
    }
    if (sellSz > 0 && opensRisk(netQty, 'sell')) {
      const n = notionalForCarry({ notional: sellSz * askPx, holdMin: MAX_HOLD_MIN, bpsPerHour: rate, profitBps: PROFIT_BPS, minNotional: Math.max(minUsd, ordermin * askPx) });
      if (!(n > 0)) { sellSz = 0; gate('sell', 'carry'); }
      else sellSz = formatVolume(n / askPx, lot);
    }
    const lossCapRaw = exitLossNotional({ equity: book.equity, feeBps: makerFeeBps, sigma: s.sigmaWarmup ? 0 : s.sigma, holdMin: MAX_HOLD_MIN, maxLossPct: MAX_EXIT_LOSS });
    const worst = orderWorstUsd({ equity: book.equity, stopDistPp: state.stopDistPp });
    const roomStop = stopRoomBudget({ stopDistPp: state.stopDistPp, capital: Number(state.capitalShown) || Number(book.equity) || 0 });
    let lossCap = worst > 0 ? Math.min(lossCapRaw, worst) : lossCapRaw;
    if (roomStop.bind) lossCap = Math.min(lossCap, roomStop.usd);
    const minBuy = Math.max(minUsd, ordermin * (bidPx || mid || 0));
    const minSell = Math.max(minUsd, ordermin * (askPx || mid || 0));
    const touchHalf = s.bid > 0 && s.ask > s.bid && mid > 0 ? (s.ask - s.bid) / mid * 5000 : 0;
    const sentBuyHalf = mid > 0 && bidPx > 0 ? Math.abs(mid - bidPx) / mid * 10000 : 0;
    const sentSellHalf = mid > 0 && askPx > 0 ? Math.abs(askPx - mid) / mid * 10000 : 0;
    const planFit = krakenOpeningPlan({
      equity: book.equity,
      lev: spotOpen ? 1 : ((state.levRamp && state.levRamp.lev) || buyLev || lev || 2),
      stop: ML_STOP,
      spot: spotOpen,
      usedMargin: rail.margin ? rail.margin.used : 0,
      bookFrac: BOOK_TARGET,
      sides: [
        { id: row.symbol + ':buy', sym: row.symbol, side: 'buy', want: buySz > 0 && opensRisk(netQty, 'buy') ? buySz * bidPx : 0, min: minBuy, lossCap, stopRoom: roomStop.bind, fillp: row.fillp, wider: sentBuyHalf > touchHalf + 1, expEdge: row.expEdge || row.edge || 0 },
        { id: row.symbol + ':sell', sym: row.symbol, side: 'sell', want: sellSz > 0 && opensRisk(netQty, 'sell') ? sellSz * askPx : 0, min: minSell, lossCap, stopRoom: roomStop.bind, fillp: row.fillp, wider: sentSellHalf > touchHalf + 1, expEdge: row.expEdge || row.edge || 0 },
      ],
    });
    const applyFit = (sideName, px) => {
      const rowFit = planFit.sides.find((s) => s.side === sideName);
      if (!rowFit) return 0;
      if (!(rowFit.fit > 0) || !(px > 0)) {
        if (rowFit.reason) gate(sideName, rowFit.reason);
        return 0;
      }
      return formatVolume(rowFit.fit / px, lot);
    };
    if (buySz > 0 && opensRisk(netQty, 'buy')) buySz = applyFit('buy', bidPx);
    if (sellSz > 0 && opensRisk(netQty, 'sell')) sellSz = applyFit('sell', askPx);
    const liveSides = planFit.sides.filter((s) => s.fit > 0 || s.reason);
    const blocked = liveSides.length && liveSides.every((s) => s.reason === 'min-size' || s.reason === 'stop-room');
    if (blocked) {
      state.minSizeSkip = state.minSizeSkip || {};
      state.minSizeSkip[row.symbol] = Date.now() + 30 * 60 * 1000;
      const why = liveSides.some((s) => s.reason === 'stop-room') ? 'stop-room' : 'min-size';
      console.log('SCAN reject ' + row.symbol + ' reason=' + why + ' val=' + planFit.sides[0].min.toFixed(2) + ' need=' + planFit.room.toFixed(2) + ' fee=' + makerFeeBps.toFixed(1) + ' src=' + feeSource);
    }
    const sig = planFit.sides.map((s) => s.side + ':' + s.fit.toFixed(2) + ':' + s.reason).join('|');
    state.sizeLog = state.sizeLog || {};
    if (state.sizeLog[row.symbol] !== sig) {
      state.sizeLog[row.symbol] = sig;
      for (const s of planFit.sides) {
        console.log('SIZE ' + row.symbol + ' ' + s.side + ' room=$' + planFit.room.toFixed(2) + ' min=$' + s.min.toFixed(2) + ' lossCap=$' + Number(s.lossCap).toFixed(2) + ' clip=$' + Number(CLIP_CAP || 0).toFixed(2) + ' fit=$' + s.fit.toFixed(2) + (s.reason ? ' ' + s.reason : ''));
      }
    }
    if (rail.margin) {
      const usedAdd = (buySz > 0 && opensRisk(netQty, 'buy') ? (buySz * bidPx) / (buyLev || lev || 2) : 0)
        + (sellSz > 0 && opensRisk(netQty, 'sell') ? (sellSz * askPx) / (sellLev || lev || 2) : 0);
      rail.margin.used += usedAdd;
    }
  }
  let buyHold = false;
  let buyCharged = 0;
  let skipBuySend = false;
  if (VENUE !== 'kraken' && !reduce && buySz > 0 && bidPx > 0) {
    const curBuy = mine.find((o) => o.side === 'buy');
    const own = curBuy ? Number(curBuy.price) * Number(curBuy.size) : 0;
    const slotNow = state.orders[row.symbol] || {};
    const livePx = curBuy ? Number(curBuy.price) || 0 : 0;
    const refPx = Number(slotNow.bidPx) > 0 ? Number(slotNow.bidPx) : livePx;
    const refSz = Number(slotNow.bidSz) > 0 ? Number(slotNow.bidSz) : (curBuy ? Number(curBuy.size) || 0 : 0);
    const priceClose = !!(curBuy && refPx > 0 && bidPx > 0 && Math.abs(refPx - bidPx) / bidPx < 0.0015);
    const mul = feeMul(makerFeeBps) || 1;
    const newCost = Number(buySz) * bidPx * mul;
    const freeNow = Math.max(0, Number(budget.free) || 0);
    const grow = refSz > 0 && Number(buySz) > refSz * 1.25 && newCost <= freeNow + own + 1e-9;
    const same = priceClose && !grow;
    if (VENUE === 'coinbase' && Number(budget.clip) > 0 && bidPx > 0 && !same) {
      const capSz = Number(budget.clip) / bidPx;
      if (Number(buySz) > capSz + 1e-12) {
        const pow = 10 ** Math.max(0, Number(lot) || 0);
        buySz = Math.floor(capSz * pow + 1e-9) / pow;
      }
    }
    const taken = takeBuyBudget(Math.max(0, Number(budget.left) || 0), {
      price: bidPx, wantSize: buySz, curNotional: own / mul, feeBps: makerFeeBps, free: freeNow,
      minNotional: row.dustBid ? Math.max(0, Number(row.dustTopupUsd) || 0) : minUsd,
      minSize: Number(row.baseMin || row.ordermin || 0), lot, same,
    });
    if (taken.skip) {
      buySz = 0;
      skipBuySend = true;
      const why = freeNow + own + 1e-9 < minUsd
        ? 'free-cash free=$' + freeNow.toFixed(2) + ' need=$' + minUsd.toFixed(2)
        : 'budget-spent left=$' + Number(budget.left || 0).toFixed(2) + ' clip=$' + Number(budget.clip || 0).toFixed(2);
      gate('buy', row.dustBid ? 'dust-budget' : why);
      if (!budget.skipped || !budget.skipped[row.symbol]) {
        budget.skipped = budget.skipped || {};
        budget.skipped[row.symbol] = true;
        console.log('SKIP ' + row.symbol + ' ' + (row.dustBid ? 'dust-budget' : why.split(' ')[0]));
      }
    } else if (taken.send) {
      buySz = taken.size;
      buyCharged = taken.cost;
      budget.left = Math.max(0, Number(budget.left) + own - taken.cost);
      budget.free = Math.max(0, freeNow + own - taken.cost);
      budget.freeRoom = budget.free;
      if (row.dustBid && budget) budget.dustLeft = Math.max(0, Number(budget.dustLeft) - taken.cost);
    } else {
      buyHold = true;
      keepBid = true;
    }
  }
  const bidHalf = buySz > 0 ? sentHalfBps(mid, bidPx, 0) : 0;
  let askHalf = 0;
  let halfShown = 'b' + (bidHalf || '-') + '/a-';
  const floorPx = Number(pos.long) > 0 ? (costLong || longFloor) : Number(pos.short) > 0 ? (costShort || shortCeil) : 0;
  const floorTxt = pxText(floorPx);
  const sellThrough = !!(risk && Number(pos.long) > 0 && costLong > 0 && askPx + 1e-12 < costLong);
  const buyThrough = !!(risk && Number(pos.short) > 0 && costShort > 0 && bidPx - 1e-12 > costShort);
  const sellRisk = riskTag && Number(pos.long) > 0 ? riskTag : (haltExit && Number(pos.long) > 0 ? 'halt-timeout' : (sellThrough ? risk : ''));
  const buyRisk = riskTag && Number(pos.short) > 0 ? riskTag : (haltExit && Number(pos.short) > 0 ? 'halt-timeout' : (buyThrough ? risk : ''));
  const sellLoss = lossOk && hardLong > 0 && askPx + 1e-12 < hardLong ? Math.round((askPx / longAvg - 1) * 10000) : null;
  const buyLoss = lossOk && hardShort > 0 && bidPx - 1e-12 > hardShort ? Math.round((1 - bidPx / shortAvg) * 10000) : null;
  const sigmaBps = s.sigmaWarmup ? null : Math.round((s.sigma || 0) * 10000);
  const quoteExtra = { halfBps: halfShown, halfSrc: plan.src, floorTxt, sigmaBps, sigma: s.sigmaWarmup ? 0 : (s.sigma || 0), mid };
  const quiet = backoffActive(state, row.symbol) && !rail.ignoreBackoff;
  const aboveMin = positionAboveMin({
    qty: Number(pos.long) || 0, mid, minNotional: minUsd,
    minSize: Number(row.baseMin || row.ordermin || 0),
  });
  state.dustArmedAt = state.dustArmedAt || {};
  if (state.dustArmed && state.dustArmed[row.symbol]) {
    const armedAt = Number(state.dustArmedAt[row.symbol]) || 0;
    if (aboveMin || (armedAt > 0 && Date.now() - armedAt > 24 * 3600 * 1000)) {
      delete state.dustArmed[row.symbol];
      delete state.dustArmedAt[row.symbol];
    }
  }
  if (row.dustBid && buySz > 0) {
    state.dustArmed = state.dustArmed || {};
    state.dustArmed[row.symbol] = true;
    if (!state.dustArmedAt[row.symbol]) state.dustArmedAt[row.symbol] = Date.now();
    state.dustTopupTimes = state.dustTopupTimes || [];
    state.dustTopupTimes.push(Date.now());
    if (budget) budget.dustTopupOk = state.dustTopupTimes.filter((t) => Date.now() - t < 3600 * 1000).length < 2;
    state.dustTopupLogAt = state.dustTopupLogAt || {};
    if (Date.now() - (state.dustTopupLogAt[row.symbol] || 0) > 10 * 60 * 1000) {
      state.dustTopupLogAt[row.symbol] = Date.now();
      console.log('DUST topup ' + row.symbol + ' bid=$' + (buySz * bidPx).toFixed(2));
    }
  }
  if (!(parkPlan || releasePlan) && state.dustArmed && state.dustArmed[row.symbol] && sellSz > 0 && Number(pos.long) > 0) {
    const floor = roundTripFloorPx({ entry: longAvg || mid, side: 'long', feeBps: makerFeeBps, minEdgeBps: MIN_EDGE, tick: inc });
    if (floor > 0 && askPx + 1e-12 < floor) askPx = formatPrice(floor, row.pairDecimals ?? 8);
    state.dustExitLogged = state.dustExitLogged || {};
    if (!state.dustExitLogged[row.symbol]) {
      state.dustExitLogged[row.symbol] = true;
      console.log('DUST exit ' + row.symbol);
    }
  }
  askHalf = sellSz > 0 ? sentHalfBps(mid, 0, askPx) : 0;
  halfShown = 'b' + (bidHalf || '-') + '/a' + (askHalf || '-');
  quoteExtra.halfBps = halfShown;
  if (quiet) { gate('buy', 'backoff'); gate('sell', 'backoff'); }
  if (cooling) {
    const netNow = Number(pos.long || 0) - Number(pos.short || 0);
    if (opensRisk(netNow, 'buy')) gate('buy', 'cooldown');
    if (opensRisk(netNow, 'sell')) gate('sell', 'cooldown');
  }
  const sellFloor = (parkPlan || releasePlan) ? Number(askPx) : Math.max(costLong || 0, effOppAsk || 0);
  const buyFloors = [costShort, effOppBid].filter((n) => Number(n) > 0);
  const buyEdge = edgeGate({ px: bidPx, floor: buyFloors.length ? Math.min(...buyFloors) : 0, side: 'buy', risk: buyRisk });
  const sellEdge = edgeGate({ px: askPx, floor: sellFloor, side: 'sell', risk: sellRisk });
  if (sellSz > 0 && !sellEdge.ok) { sellSz = 0; gate('sell', sellEdge.why); }
  if (buySz > 0 && !buyEdge.ok) { buySz = 0; gate('buy', buyEdge.why); }
  if (!(buySz > 0) && !gates.some((g) => g.startsWith('buy '))) {
    if (row.dustBid) gate('buy', 'dust-budget');
    else if (state.halted) gate('buy', 'halt');
    else if (VENUE === 'kraken') gate('buy', buyMiss || 'unsized');
    else if (keepBid) { /* resting bid stays; its cash is already reserved */ }
    else if (cbMiss) gate('buy', cbMiss);
    else {
      const leftNow = Math.max(0, Number(budget && budget.left) || 0);
      const freeNow = Math.max(0, Number(budget && budget.free) || 0);
      const clipNow = Number(budget && budget.clip) || 0;
      const rank = (budget && budget.bidRank) || [];
      const slotsNow = Math.max(1, Number(budget && budget.slots) || 1);
      const rankAt = rank.indexOf(row.symbol);
      const inSlot = !rank.length || (rankAt >= 0 && rankAt < slotsNow);
      if (!inSlot) gate('buy', 'slots');
      else if (leftNow + 1e-9 >= clipNow && clipNow > 0 && freeNow + 1e-9 >= clipNow) {
        state.budgetBugAt = state.budgetBugAt || {};
        if (Date.now() - (state.budgetBugAt[row.symbol] || 0) > 3600 * 1000) {
          state.budgetBugAt[row.symbol] = Date.now();
          console.log('BUDGET bug ' + row.symbol + ' left=$' + leftNow.toFixed(2) + ' free=$' + freeNow.toFixed(2) + ' clip=$' + clipNow.toFixed(2) + ' q=' + Number(q).toFixed(2) + ' bid=' + bidPx);
        }
        gate('buy', 'budget');
      } else if (freeNow + 1e-9 < minUsd) gate('buy', 'free-cash free=$' + freeNow.toFixed(2) + ' need=$' + minUsd.toFixed(2));
      else gate('buy', 'budget-spent left=$' + leftNow.toFixed(2) + ' clip=$' + clipNow.toFixed(2));
    }
  }
  if (!(sellSz > 0) && !gates.some((g) => g.startsWith('sell '))) {
    const underMin = row.dustBid || klassNow === 'dust' || (state.belowMin && state.belowMin[row.symbol]);
    if (Number(pos.long) > 0 && underMin) gate('sell', 'below-min');
    else if (state.halted && Number(pos.long) > 0) gate('sell', 'halt');
    else if (VENUE === 'kraken' && opensRisk(netQty, 'sell')) gate('sell', spotOpen ? 'margin' : 'unsized');
  }
  const buyWhy = (gates.find((g) => g.startsWith('buy ')) || '').replace(/^buy /, '');
  const sellWhy = (gates.find((g) => g.startsWith('sell ')) || '').replace(/^sell /, '');
  const sellDust = sellWhy.split(' ')[0] === 'below-min';
  const buyTok = buySz > 0 ? String(bidHalf || 0) : (buyWhy ? 'gate=' + buyWhy.split(' ')[0] : '-');
  const sellTok = sellSz > 0 ? String(askHalf || 0) : (sellDust ? '-' : (sellWhy ? 'gate=' + sellWhy.split(' ')[0] : '-'));
  halfShown = 'b' + buyTok + '/a' + sellTok;
  quoteExtra.halfBps = halfShown;
  const buyJob = { row, side: 'buy', target: buySz > 0 ? bidPx : 0, size: buySz, mine, lev: buyLev, reduceOnly: (reduce && Number(pos.short) > 0) || closeExact, extra: { ...quoteExtra, risk: buyRisk, positionQty: pos.short, lossBps: buyLoss, touch: s.bid, distBps: mid > 0 && s.bid > 0 ? Math.round(Math.abs(bidPx - s.bid) / mid * 10000) : 0, charged: buyCharged, hold: buyHold, own: (mine.find((o) => o.side === 'buy') ? Number(mine.find((o) => o.side === 'buy').price) * Number(mine.find((o) => o.side === 'buy').size) : 0), why: closeExact ? 'close' : '' } };
  const sellJob = { row, side: 'sell', target: sellSz > 0 ? askPx : 0, size: sellSz, mine, lev: sellLev, reduceOnly: reduce && Number(pos.long) > 0, extra: { ...quoteExtra, risk: sellRisk, positionQty: pos.long, lossBps: sellLoss, touch: s.ask, distBps: mid > 0 && s.ask > 0 ? Math.round(Math.abs(askPx - s.ask) / mid * 10000) : 0, why: parkPlan ? 'park' : (releasePlan ? 'release' : ''), releaseStep: releasePlan ? releasePlan.k : (parkPlan ? parkPlan.k : 0) } };
  const buyGate = buyWhy.split(' ')[0];
  buyJob.extra.pull = !(buySz > 0) && !keepBid && buyGate !== 'budget' && buyGate !== 'dust-budget' && buyGate !== 'budget-tight' && buyGate !== 'budget-spent' && buyGate !== 'free-cash' && buyGate !== 'slots';
  sellJob.extra.pull = !(sellSz > 0) && sellWhy.split(' ')[0] !== 'below-min';
  const willBid = !row.dustBid && !quiet && !(focusedOut && reduce) && (keepBid || (buySz > 0 && !skipBuySend));
  if (VENUE === 'coinbase' && budget && inSlot && willBid) {
    budget.slotUsed = (budget.slotUsed || 0) + 1;
  }
  if (!quiet && !(focusedOut && reduce)) {
    if (rail.defer) {
      rail.defer.sells.push(sellJob);
      if (!skipBuySend) rail.defer.buys.push(buyJob);
    } else {
      await syncSide(row, 'sell', sellJob.target, sellJob.size, mine, state, sellLev, sellJob.reduceOnly, budget, sellJob.extra);
      if (!skipBuySend) await syncSide(row, 'buy', buyJob.target, buyJob.size, mine, state, buyLev, buyJob.reduceOnly, budget, buyJob.extra);
    }
  } else if (sellJob.extra.why === 'park' || sellJob.extra.why === 'release') {
    const curSell = (mine || []).find((o) => o.side === 'sell');
    noteSyncSkip(state, row.symbol, 'sell', quiet ? 'quiet' : 'focus', sellJob.extra.releaseStep, sellJob.target, curSell ? Number(curSell.price) || 0 : 0);
  }
  const slot = state.orders[row.symbol] || {};
  return {
    symbol: row.symbol, mid, q, lev: lev || posLev || 0, sigmaBps,
    shiftBps: Math.round(-model.shift * 10000), halfBps: halfShown, halfSrc: plan.src, floor: floorPx, floorTxt,
    bids: slot.bid ? 1 : 0, asks: slot.ask ? 1 : 0,
    orders: [
      slot.bid ? { side: 'buy', price: slot.bidPx, size: slot.bidSz, status: 'open' } : null,
      slot.ask ? { side: 'sell', price: slot.askPx, size: slot.askSz, status: 'open' } : null,
    ].filter(Boolean),
    openOrders: [slot.bid, slot.ask].filter(Boolean),
  };
}

function lossPct(base, equity, transfers) {
  if (!(base > 0)) return 0;
  const adj = equity - base - (transfers || 0);
  return Math.max(0, -adj) / base;
}
function usedMargin(book) {
  let used = 0;
  for (const p of Object.values(book.positions || {})) {
    if (Number(p.margin) > 0) used += Number(p.margin);
    else if (Number(p.lev) >= 2 && Number(p.value) > 0) used += Number(p.value) / Number(p.lev);
  }
  if (!(used > 0) && book.ml > 0 && book.equity > 0 && book.ml < 1e6) used = book.equity / (book.ml / 100);
  return used;
}
function openBookNotional(state, book) {
  let n = 0;
  for (const orders of Object.values((book && book.mine) || {})) {
    for (const o of orders || []) {
      if (o && Number(o.price) > 0 && Number(o.size) > 0) n += Number(o.price) * Number(o.size);
    }
  }
  return n;
}
function markoutAvg(state, key) {
  const xs = (state.markouts || []).map((m) => Number(m[key])).filter((n) => Number.isFinite(n));
  if (!xs.length) return null;
  return xs.reduce((s, n) => s + n, 0) / xs.length;
}
function updateMarkouts(state, mids) {
  const now = Date.now();
  let changed = false;
  for (const m of state.markouts || []) {
    const mid = Number(mids[m.symbol] || 0);
    const base = Number(m.fillMid || m.price || 0);
    if (!(mid > 0) || !(base > 0)) continue;
    const age = (now - Date.parse(m.time || 0)) / 60000;
    const fav = (String(m.side) === 'buy' ? mid - base : base - mid) / base * 10000;
    for (const [key, min] of [['m1', 1], ['m5', 5], ['m15', 15]]) {
      if (age + 1e-9 >= min && m[key] == null) { m[key] = fav; changed = true; }
    }
  }
  if ((state.markouts || []).length > 400) state.markouts.splice(0, state.markouts.length - 400);
  if (!changed) return;
  try {
    fs.mkdirSync(path.dirname(markoutPath), { recursive: true });
    fs.appendFileSync(markoutPath, JSON.stringify({ ts: new Date().toISOString(), m5: markoutAvg(state, 'm5') }) + '\n');
  } catch { /* keep going */ }
}
function pruneState(state, book, now) {
  const open = new Set();
  for (const orders of Object.values((book && book.mine) || {})) {
    for (const o of orders || []) if (o && o.id) open.add(o.id);
  }
  const cutoff = now - 24 * 3600 * 1000;
  state.execAt = state.execAt || {};
  for (const id of Object.keys(state.exec || {})) {
    if (open.has(id)) state.execAt[id] = now;
    else if ((state.execAt[id] || 0) < cutoff) {
      delete state.exec[id];
      delete state.execAt[id];
    }
  }
  for (const id of Object.keys(state.knownIds || {})) {
    if (!open.has(id) && (state.execAt[id] || 0) < cutoff && !(state.knownIds[id] && state.knownIds[id].at > cutoff)) delete state.knownIds[id];
  }
  for (const sym of Object.keys(state.orders || {})) {
    const pos = book.positions && book.positions[sym];
    const held = pos && (Number(pos.long) > 0 || Number(pos.short) > 0);
    const mine = book.mine && book.mine[sym];
    if (!held && !(mine && mine.length)) delete state.orders[sym];
  }
  if (state.seenFunding) {
    const ids = Object.keys(state.seenFunding);
    if (ids.length > 2000) {
      for (const id of ids.slice(0, ids.length - 2000)) delete state.seenFunding[id];
    }
  }
}

function beginSession(state, equity, reason) {
  const prev = Number(state.startEquity) || 0;
  state.startEquity = equity;
  state.resetBaselines = state.resetBaselines || [];
  state.resetBaselines.push(Number(equity) || 0);
  if (state.resetBaselines.length > 30) state.resetBaselines.splice(0, state.resetBaselines.length - 30);
  state.startTime = new Date().toISOString();
  state.transfers = 0;
  state.makerCapture = 0;
  state.fees = 0;
  state.fundingBorrow = 0;
  state.ledgerPnl = 0;
  state.markBasis = 0;
  state.carry = {};
  state.needPnlBasis = true;
  state.halted = null;
  state.haltSwept = false;
  state.haltSince = 0;
  state.haltAt = 0;
  state.haltEquity = 0;
  state.haltNotional = 0;
  state.haltAction = '';
  state.haltPhase = '';
  state.haltLossPlan = {};
  state.flatSince = 0;
  state.resetCapLogged = false;
  state.equityPauseUntil = 0;
  const now = Date.now();
  state.resetTimes = state.resetTimes || [];
  state.resetTimes.push(now);
  state.resetTimes = state.resetTimes.filter((t) => now - t < 48 * 3600 * 1000);
  state.levRamp = { step: 0, lev: RESET_LEV, since: now };
  const day = new Date().toISOString().slice(0, 10);
  if (state.resetDay !== day) { state.resetDay = day; state.sessionResets = 0; }
  state.sessionResets = (Number(state.sessionResets) || 0) + 1;
  console.log('SESSION reset baseline=$' + Number(equity).toFixed(2) + ' prev=$' + prev.toFixed(2) + ' reason=' + reason + ' lev=' + RESET_LEV);
}
function writeControl(state, cmd, result) {
  const row = { cmd: cmd || '', at: new Date().toISOString(), result: result || '' };
  state.lastControl = row;
  try {
    fs.mkdirSync(path.dirname(controlLogPath), { recursive: true });
    fs.appendFileSync(controlLogPath, JSON.stringify(row) + '\n');
  } catch { /* keep going */ }
  return row;
}
function clearLossHalt(state, why) {
  const prev = state.halted;
  if (!prev || !['session-loss', 'day-loss', 'lifetime-dd'].includes(prev)) return false;
  state.halted = null;
  state.haltSwept = false;
  state.haltSince = 0;
  state.haltAt = 0;
  state.haltPhase = '';
  state.haltAction = '';
  state.haltEquity = 0;
  state.haltNotional = 0;
  state.haltLossPlan = {};
  console.log('HALT ' + prev + ' cleared ' + why);
  return true;
}
function handleControl(state, equity) {
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(controlPath, 'utf8')); }
  catch { return; }
  const cmd = raw && raw.cmd;
  try { fs.renameSync(controlPath, controlPath.replace(/\.json$/, '.' + Date.now() + '.done')); } catch { /* renamed by a racing loop */ }
  console.log('CONTROL ' + cmd);
  let result = 'ok';
  if (cmd === 'reset-session' && equity > 0) { beginSession(state, equity, 'control'); result = 'session'; }
  else if (cmd === 'halt') { state.halted = 'manual'; state.haltSwept = false; result = 'halted'; console.log('HALT manual'); }
  else if (cmd === 'resume') {
    const resumed = controlResume(state);
    assignState(state, resumed.state);
    result = 'resumed';
    console.log('CONTROL resume prev=' + (resumed.prev || '-'));
  } else if (cmd === 'book-transfer') {
    const usd = Number(raw.usd);
    if (!usd) result = 'ignored';
    else {
      const id = 'control-' + Date.now();
      const ok = bookTransfer(state, { id, type: usd < 0 ? 'withdrawal' : 'deposit', ccy: cfg.quote, amount: usd, usd, source: 'control', note: raw.note || '', time: new Date().toISOString() });
      result = ok ? 'booked' : 'duplicate';
    }
  } else if (cmd === 'clear-pending') {
    const prevId = (state.transferPending && state.transferPending.id) || raw.id || '-';
    const cleared = clearPendingState(state, raw.id || '');
    assignState(state, cleared.state);
    result = cleared.result;
    if (cleared.result === 'cleared') console.log('TRANSFER clear-pending id=' + prevId);
  } else result = 'unknown';
  writeControl(state, cmd, result);
}
function bookIsFlat(book) {
  for (const p of Object.values(book.positions || {})) {
    const qty = Math.abs(Number(p.long || 0) - Number(p.short || 0));
    if (!(qty > 0)) continue;
    const mid = Number(p.mid || p.avgLong || p.avgShort || 0) || (qty > 0 && Number(p.value) > 0 ? Number(p.value) / qty : 0);
    if (positionAboveMin({ qty, mid, minNotional: Number(p.quoteMin || 1), minSize: Number(p.baseMin || 0) })) return false;
  }
  for (const [sym, orders] of Object.entries(book.mine || {})) {
    const p = (book.positions && book.positions[sym]) || {};
    const qty = Math.abs(Number(p.long || 0) - Number(p.short || 0));
    const mid = Number(p.mid || p.avgLong || p.avgShort || 0);
    const real = positionAboveMin({ qty, mid, minNotional: Number(p.quoteMin || 1), minSize: Number(p.baseMin || 0) });
    for (const o of orders || []) {
      if (real) return false;
      const opens = o.side === 'buy' ? !(Number(p.short) > 0) : !(Number(p.long) > 0);
      if (opens) return false;
    }
  }
  return true;
}
function holdInvText(state, book) {
  const parts = [];
  for (const [sym, p] of Object.entries(book.positions || {})) {
    const qty = Math.abs(Number(p.long || 0) - Number(p.short || 0));
    if (!(qty > 0)) continue;
    const entry = state.entry && state.entry[sym];
    const cost = Number(p.long) >= Number(p.short) ? entryAvg(entry, 'long') : entryAvg(entry, 'short');
    parts.push(sym + ':' + qty + '@' + (cost > 0 ? cost : 0));
  }
  return parts.join(',') || '-';
}
function adoptOrphans(state, book) {
  const now = Date.now();
  if (state.recentCancels) {
    for (const [id, at] of Object.entries(state.recentCancels)) {
      if (now - Number(at || 0) > RECENT_CANCEL_TTL_MS) delete state.recentCancels[id];
    }
  }
  const tracked = new Set();
  for (const slot of Object.values(state.orders || {})) {
    if (slot && slot.bid) tracked.add(slot.bid);
    if (slot && slot.ask) tracked.add(slot.ask);
  }
  state.orphanLogged = state.orphanLogged || {};
  let n = 0;
  for (const [sym, orders] of Object.entries(book.mine || {})) {
    for (const o of orders || []) {
      n += 1;
      if (!o || tracked.has(o.id)) continue;
      if (state.recentCancels && state.recentCancels[String(o.id)]) continue;
      if (!state.orphanLogged[o.id]) {
        console.log('ORPHAN ' + o.id);
        state.orphanLogged[o.id] = true;
      }
      const slot = state.orders[sym] || {};
      const free = o.side === 'buy' ? !slot.bid : o.side === 'sell' ? !slot.ask : false;
      if (free) {
        if (o.side === 'buy') { slot.bid = o.id; slot.bidPx = o.price; slot.bidSz = o.size; }
        else { slot.ask = o.id; slot.askPx = o.price; slot.askSz = o.size; }
        state.orders[sym] = slot;
        tracked.add(o.id);
      } else {
        state.orphanCancel = state.orphanCancel || [];
        if (!state.orphanCancel.includes(o.id)) state.orphanCancel.push(o.id);
      }
    }
  }
  return n;
}
function dropStaleOrders(state, book) {
  const live = new Set();
  for (const orders of Object.values((book && book.mine) || {})) {
    for (const o of orders || []) if (o && o.id) live.add(o.id);
  }
  state.staleSeen = state.staleSeen || {};
  for (const [sym, slot] of Object.entries(state.orders || {})) {
    if (!slot) continue;
    for (const side of ['bid', 'ask']) {
      const id = slot[side];
      if (!id) continue;
      if (live.has(id)) { delete state.staleSeen[id]; continue; }
      state.staleSeen[id] = (Number(state.staleSeen[id]) || 0) + 1;
      if (state.staleSeen[id] < 2) continue;
      const px = side === 'bid' ? slot.bidPx : slot.askPx;
      const name = side === 'bid' ? 'buy' : 'sell';
      console.log('ORDER stale ' + sym + ' ' + name + ' ' + px + ' dropped');
      console.log('RECON order ' + id + ' local=open exch=missing → drop');
      slot[side] = null;
      if (side === 'bid') { slot.bidPx = 0; slot.bidSz = 0; }
      else { slot.askPx = 0; slot.askSz = 0; }
      delete state.staleSeen[id];
    }
  }
}
function positionNotional(book) {
  let n = 0;
  for (const p of Object.values((book && book.positions) || {})) {
    const qty = Math.abs(Number(p.long || 0) - Number(p.short || 0));
    const mid = Number(p.mid || p.avgLong || p.avgShort || 0);
    if (qty > 0 && mid > 0) n += qty * mid;
    else if (Number(p.value) > 0) n += Number(p.value);
  }
  return n;
}
function pendingOf(state) {
  if (Array.isArray(state && state.transferPendingQueue)) {
    return state.transferPendingQueue.reduce((s, p) => s + (Number(p && p.usd) || 0), 0);
  }
  const p = state && state.transferPending;
  if (!p) return 0;
  return Number(p.usd) || 0;
}
function haltEquityNow(equity, state) {
  const pend = pendingOf(state);
  const shifted = Number(state.pendingShift) || 0;
  if (!shifted) return Number(equity) || 0;
  return (Number(equity) || 0) - (pend - shifted);
}
function lifeBase(state) {
  if (Number(state.capitalBaseline) > 0) return Number(state.capitalBaseline);
  return (Number(state.originEquity) || Number(state.startEquity) || 0) + (Number(state.lifetimeTransfers) || 0);
}
function canAutoReset(state, now) {
  if (state.halted === 'lifetime-dd') return false;
  return resetAllowed({ resets: state.resetTimes || [], now, max: MAX_RESETS, windowMs: 24 * 3600 * 1000 });
}
function noteHaltStart(state, now, book) {
  if (!(state.haltAt > 0)) state.haltAt = state.haltSince > 0 ? state.haltSince : now;
  if (!(state.haltSince > 0)) state.haltSince = state.haltAt;
  if (!(state.haltEquity > 0)) state.haltEquity = haltEquityNow(book.equity, state);
  if (!(state.haltNotional > 0)) state.haltNotional = positionNotional(book);
}
function ensureBaseline(state, equity) {
  if (Number(state.capitalBaseline) > 0 && Number(state.originEquity) > 0) return;
  const origin = Number(state.originEquity) > 0 ? Number(state.originEquity) : (Number(state.startEquity) > 0 ? Number(state.startEquity) : equity);
  state.originEquity = origin;
  const already = Number(state.lifetimeTransfers);
  state.lifetimeTransfers = Number.isFinite(already) ? already : (Number(state.transfers) || 0);
  state.capitalBaseline = origin + Number(state.lifetimeTransfers);
}
function migrateV9(state) {
  if (state.specV9) return;
  state.specV9 = true;
  state.cbTxCursor = {};
  state.cbTransferBooted = false;
  state.transferSourceLogged = '';
  if (!(state.resetTimes || []).length && (state.sessionResets || 0) > 0) state.resetTimes = [Date.now()];
  if (!state.levRamp) state.levRamp = { step: 0, lev: RESET_LEV, since: Date.now() };
  state.equityPauseUntil = 0;
}
function quoteCashOf(book) {
  return (Number(book && book.cash) || 0) + (Number(book && book.quoteHold) || 0);
}
function trackedCount(state) {
  let n = 0;
  for (const slot of Object.values(state.orders || {})) {
    if (slot && slot.bid) n += 1;
    if (slot && slot.ask) n += 1;
  }
  return n;
}
function mineFromSlots(state) {
  const mine = {};
  for (const [sym, slot] of Object.entries(state.orders || {})) {
    if (!slot) continue;
    const rows = [];
    if (slot.bid) rows.push({ id: slot.bid, sym, side: 'buy', price: Number(slot.bidPx) || 0, size: Number(slot.bidSz) || 0, ours: true });
    if (slot.ask) rows.push({ id: slot.ask, sym, side: 'sell', price: Number(slot.askPx) || 0, size: Number(slot.askSz) || 0, ours: true });
    if (rows.length) mine[sym] = rows;
  }
  return mine;
}
function holdBook(state, book) {
  const got = Object.values(book.mine || {}).reduce((n, xs) => n + ((xs && xs.length) || 0), 0);
  const tracked = trackedCount(state);
  if (book.fetchMiss || (got === 0 && tracked > 0)) {
    state.bookMiss = (Number(state.bookMiss) || 0) + 1;
    console.log('BOOK fetch ' + (book.fetchMiss ? 'miss' : 'empty') + ' tracked=' + tracked + ' miss=' + state.bookMiss);
    if (state.bookMiss < 3) {
      book.mine = mineFromSlots(state);
      return book;
    }
  } else state.bookMiss = 0;
  return book;
}
function tradingNow(state, book) {
  let marked = 0;
  for (const [sym, pos] of Object.entries((book && book.positions) || {})) {
    const mid = Number(pos.mid) || 0;
    const entry = state.entry && state.entry[sym];
    marked += inventoryMarkPnl(entry, { ...pos, mid });
  }
  marked += (Number(state.markBasis) || 0) + (Number(state.ledgerPnl) || 0);
  return (Number(state.makerCapture) || 0) - (Number(state.fees) || 0) - (Number(state.fundingBorrow) || 0) + marked;
}
async function main() {
  lock();
  console.log('as venue=' + VENUE + ' live=' + LIVE + ' lev=' + (LEV_CAP || 'max') + ' util=' + LEV_UTIL);
  let products = await ex.getProducts(VENUE);
  let productsAt = Date.now();
  const state = loadState();
  state.symbols = state.symbols || [];
  state.orders = state.orders || {};
  state.knownIds = state.knownIds || {};
  if (state.fillCount == null) state.fillCount = Object.keys(state.seenFills || {}).length;
  if (envBool('AS_RESUME', false)) {
    console.log('AS_RESUME deprecated; use control {"cmd":"resume"}');
    state.halted = null;
    state.haltSwept = false;
  }
  if (envBool('AS_NEW_SESSION', false) || !(state.startEquity > 0)) {
    state.startEquity = 0;
    state.startTime = new Date().toISOString();
    state.transfers = 0;
    state.makerCapture = 0;
    state.fees = 0;
    state.fundingBorrow = 0;
    state.equityMarks = [];
    state.pnlModel = 3;
  }
  if (state.pnlModel !== 4 && state.pnlModel !== 5) {
    state.fundingBorrow = 0;
    state.carry = {};
    state.carryAccount = { usd: 0, since: Date.now(), notional: 0 };
    state.ledgerPnl = 0;
    state.seenLedgers = {};
    state.fundingReplay = true;
    state.needPnlBasis = true;
    state.pnlModel = 4;
    rebuildFillsFromLog(state);
    console.log('PNL ledger model 4, funding is rollover only');
  }
  if (state.pnlModel !== 5) {
    state.needPnlBasis = true;
    state.pnlModel = 5;
    console.log('PNL equity model 5, marked equity');
  }
  migrateV9(state);
  let feeAt = 0;
  for (;;) {
    try {
      if (Date.now() - productsAt > 3600 * 1000) { products = await ex.getProducts(VENUE); productsAt = Date.now(); }
      let book = VENUE === 'kraken' ? await krakenBook(state) : await coinbaseBook(state, products);
      if (!feeAt || feeSource === 'default' || Date.now() - feeAt > 3600 * 1000) {
        await loadMakerFee(state, book);
        feeAt = Date.now();
      }
      book = holdBook(state, book);
      state.ordersSyncedAt = Date.now();
      if (!(state.startEquity > 0) && book.equity > 0) state.startEquity = book.equity;
      ensureBaseline(state, book.equity);
      const now = Date.now();
      const collapsed = collapseDuplicateJumpPending(state, 15000);
      if (collapsed.removed) {
        assignState(state, collapsed.state);
        console.log('TRANSFER drop duplicate pending $' + Number(collapsed.usd).toFixed(2) + ' n=' + collapsed.removed);
      }
      const migrated = migrateLegacyPending(state, now);
      assignState(state, migrated.state);
      if (migrated.expired) console.log('PENDING expire unexplained $' + Number(migrated.usd).toFixed(2));
      const fillsBefore = Number(state.fillCount) || 0;
      const feesBefore = Number(state.fees) || 0;
      restoreClosedRealized(state);
      repairClosedRealized(state);
      const seedMids = {};
      for (const [sym, p] of Object.entries(book.positions || {})) if (p.mid > 0) seedMids[sym] = p.mid;
      let fillsPollFailed = false;
      try { await pollFills(state, seedMids); } catch (e) { fillsPollFailed = true; console.warn('fills', e.message); }
      // Clear flat entries only after fills are applied. A sell can land after the
      // balance is already zero; clearing first made that sell look like a new short
      // and dropped the realized mark P&L of the close.
      if (!fillsPollFailed) clearFlatEntry(state, book.positions);
      resyncEntry(state, book);
      state.transferThisLoop = 0;
      state.transferBookedLoop = false;
      state.quietForTransfer = (Number(state.fillCount) || 0) === fillsBefore && Math.abs((Number(state.fees) || 0) - feesBefore) < 0.05;
      openedAutoXfer = 0;
      state.v3AutoFresh = false;
      try { await pollTransfers(state, book.positions); } catch (e) { console.warn('ledgers', e.message); }
      const qCash = quoteCashOf(book);
      if (VENUE === 'coinbase' && !state.transferThisLoop) {
        const jump = cashTransferJump({
          prevCash: state.prevQuoteCash, nextCash: qCash,
          fillDelta: state.quietForTransfer ? 0 : 1,
          feeDelta: Math.abs((Number(state.fees) || 0) - feesBefore),
        });
        if (jump) markPending(state, jump, 'jump', now);
      }
      if (Number(qCash) > 0 || Number(state.prevQuoteCash) > 0) state.prevQuoteCash = qCash;
      if (VENUE === 'coinbase') {
        const fresh = !!state.v3AutoFresh && !fillsPollFailed;
        const v3Cash = Object.values(state.cbBalances || {}).reduce((n, v) => n + (Number(v) || 0), 0);
        const snap = autoTransferSnapshot(state, book, state.v3AutoFresh ? v3Cash : qCash);
        const waiting = Array.isArray(state.transferPendingQueue) ? state.transferPendingQueue.length : (state.transferPending ? 1 : 0);
        if (waiting && openedAutoXfer <= 0) {
          if (state.v2Denied) {
            const checked = checkAutoTransfers(state, snap, now, { fresh, ccy: cfg.quote });
            assignState(state, checked.state);
            for (const rec of checked.settled) {
              logTransfer(rec);
              console.log('TRANSFER auto-settled ' + rec.type + ' ' + rec.usd.toFixed(6) + ' id=' + rec.id);
            }
          }
        } else if (!waiting) {
          state.autoXferBase = null;
          state.autoXferChecks = 0;
        }
        if (fresh) state.autoXferPrev = snap;
      }
      if (Number(state.prevEquity) > 0 && state.quietForTransfer && !state.transferThisLoop && !state.skipHalt) {
        const eqJump = unexplainedJump({ prev: state.prevEquity, next: book.equity, quiet: true });
        if (eqJump) console.log('EQUITY jump unexplained $' + eqJump.toFixed(2));
      }
      handleControl(state, book.equity);
      const capShown = displayCapital(state);
      state.capitalShown = capShown;
      const tr = tradingNow(state, book);
      if (state.v14PnLBase == null) state.v14PnLBase = tr;
      const sessionDelta = tr - Number(state.v14PnLBase || 0);
      const neutral = neutralEquity({ equity: book.equity, pending: pendingOf(state), unexplained: Number(state.unexplained) || 0 });
      const vsCap = neutral - capShown;
      const lifeTrading = VENUE === 'kraken' ? vsCap : tr;
      const life = capShown > 0 ? lifeTrading / capShown : 0;
      const lifeDistPp = (LIFETIME_DD + Math.min(0, life)) * 100;
      const sessionCap = sessionCapPct({ maxPct: SESSION_LOSS * 100, stopDistPp: lifeDistPp }) / 100;
      state.stopDistPp = lifeDistPp;
      const halts = lossHalts({
        sessionTrading: sessionDelta, dayTrading: tr, lifeTrading,
        sessionCapital: capShown, dayCapital: capShown, lifeCapital: capShown,
        sessionLoss: sessionCap, dayLoss: DAY_LOSS, lifetimeDd: LIFETIME_DD,
        resid: 0, pending: pendingOf(state),
      });
      state.sessionLossPct = halts.session * 100;
      const sessionLoss = halts.session;
      const dayLoss = halts.day;
      state.equityMarks = state.equityMarks || [];
      if (!state.equityMarks.length || now - state.equityMarks[state.equityMarks.length - 1].t > 60000) {
        state.equityMarks.push({ t: now, eq: book.equity });
      }
      state.equityMarks = state.equityMarks.filter((m) => now - m.t < 26 * 3600 * 1000);
      if (lifeDistPp <= 5 && lifeDistPp > 0 && now - (state.lifeRailLog || 0) > 3600 * 1000) {
        state.lifeRailLog = now;
        console.log('RAIL lifetime dist=' + lifeDistPp.toFixed(1) + ' resume=control');
      }
      if (!state.skipHalt && !state.halted) {
        if (halts.lifetimeHalt) {
          state.halted = 'lifetime-dd';
          state.haltSince = now;
          state.haltAt = now;
          console.log('HALT lifetime-dd');
        } else if (halts.sessionHalt) {
          state.halted = 'session-loss';
          state.haltSince = now;
          state.haltAt = now;
          console.log('HALT session-loss');
        } else if (halts.dayHalt) {
          state.halted = 'day-loss';
          state.haltSince = now;
          state.haltAt = now;
          console.log('HALT day-loss');
        }
      }
      if (state.transferBookedLoop) {
        const still = state.halted === 'lifetime-dd' ? halts.lifetimeHalt : state.halted === 'day-loss' ? halts.dayHalt : state.halted === 'session-loss' ? halts.sessionHalt : true;
        if (!still) clearLossHalt(state, 'transfer');
      }
      state.skipHalt = false;
      if (!state.halted && book.ml != null && book.ml < ML_HALT) {
        state.halted = 'margin-halt';
        state.haltSince = now;
        state.haltAt = now;
        console.log('HALT margin-halt ml=' + book.ml);
      }
      if (state.halted) noteHaltStart(state, now, book);
      if (state.halted && !(state.haltSince > 0)) state.haltSince = now;
      const wasOnRail = !!state.onRail;
      if (book.ml != null && book.ml < ML_STOP) state.onRail = true;
      if (book.ml == null || book.ml >= ML_RESUME) {
        if (wasOnRail && book.ml != null && book.ml >= ML_RESUME) console.log('RAIL resume ml=' + book.ml);
        state.onRail = false;
      }
      let mode = 'ok';
      if (state.halted) mode = 'halt';
      else if (book.ml != null && book.ml < ML_CUT) mode = 'cut';
      else if (book.ml != null && book.ml < ML_STOP) mode = 'stop';
      if (book.ml != null && book.ml < ML_CUT) state.cutLatch = true;
      if (book.ml == null || book.ml >= ML_STOP) state.cutLatch = false;
      noteRail(state, mode, book.ml);
      const resetDay = new Date().toISOString().slice(0, 10);
      if (state.resetDay !== resetDay) { state.resetDay = resetDay; state.sessionResets = 0; state.resetCapLogged = false; }
      if (state.halted === 'day-loss' && dayLoss < DAY_LOSS && book.equity > 0 && !state.transferPending && now - (state.haltAt || now) > 24 * 3600 * 1000) beginSession(state, book.equity, 'day-window');
      if (state.halted === 'session-loss') {
        state.haltPhase = haltPhase({ halted: 'session-loss', since: state.haltAt || state.haltSince, now, holdMs: HALT_HOLD_MS, maxMs: HALT_MAX_MS });
        if (bookIsFlat(book)) {
          if (!state.flatSince) state.flatSince = now;
          if (now - state.flatSince >= HALT_COOLDOWN) {
            if (canAutoReset(state, now) && book.equity > 0) beginSession(state, book.equity, 'flat-cooldown');
            else if (!state.resetCapLogged) { console.log('SESSION reset capped'); state.resetCapLogged = true; }
          }
        } else {
          state.flatSince = 0;
          if (state.haltPhase === 'C' && canAutoReset(state, now) && book.equity > 0) {
            beginSession(state, book.equity, 'hold-timeout inv=' + holdInvText(state, book));
          } else if (state.haltPhase === 'C' && !state.resetCapLogged) {
            console.log('SESSION reset capped');
            state.resetCapLogged = true;
          }
        }
      } else if (state.halted === 'lifetime-dd') {
        state.haltPhase = 'C';
        if (!state.resetCapLogged) { console.log('SESSION reset capped'); state.resetCapLogged = true; }
      } else state.haltPhase = '';
      if (state.halted && !state.haltSwept) {
        await cancelOurs(book);
        state.haltSwept = true;
        book = holdBook(state, VENUE === 'kraken' ? await krakenBook(state) : await coinbaseBook(state, products));
      } else if (state.onRail) {
        const cancelled = await cancelOpening(book);
        if (cancelled) book = holdBook(state, VENUE === 'kraken' ? await krakenBook(state) : await coinbaseBook(state, products));
      }
      const rail = {
        mode, onRail: !!state.onRail || !!state.halted,
        forceTouch: mode === 'stop' || mode === 'cut' || !!state.cutLatch || state.halted === 'day-loss' || state.halted === 'margin-halt',
        halfSize: mode === 'cut',
        ignoreBackoff: mode === 'cut' || mode === 'halt' || !!state.halted || !!state.cutLatch,
        lossOk: mode === 'cut' || !!state.cutLatch || state.halted === 'day-loss' || state.halted === 'margin-halt',
        focus: null,
        defer: { sells: [], buys: [] },
        margin: { used: usedMargin(book), slots: MAX_PAIRS * 2 },
      };
      if (mode === 'stop' && !state.cutLatch && maxBackoffN(state) >= 3 && !exitResting(book)) {
        rail.halfSize = true;
        rail.focus = largestSymbol(book.positions);
      }
      state.prevEquity = book.equity;
      state.lastEquity = book.equity;
      const addOk = !state.halted && !state.onRail;
      if (state.halted) {
        const eqNow = haltEquityNow(book.equity, state);
        const notion = positionNotional(book);
        const action = (state.halted === 'day-loss' || state.halted === 'lifetime-dd')
          ? 'cap-exit'
          : haltRiskAction({
            notional: notion, equity: book.equity, haltEquity: state.haltEquity, equityNow: eqNow,
            ageH: state.haltAt ? (now - state.haltAt) / 3600000 : 0,
            maxLev: HALT_MAX_LEV, extraLossPct: HALT_EXTRA_LOSS, maxHoldH: HALT_MAX_HOLD_H,
          });
        state.haltAction = action;
        const loss = (Number(state.haltEquity) || eqNow) - eqNow;
        const pct = state.haltEquity > 0 ? loss / state.haltEquity * 100 : 0;
        if (action !== state.haltActionLogged || now - (state.haltRiskLog || 0) > 3600 * 1000) {
          console.log('HALT risk notional=$' + notion.toFixed(2) + ' lev=' + (eqNow > 0 ? (notion / eqNow).toFixed(2) : '-') + ' haltLoss=$' + loss.toFixed(2) + ' (' + pct.toFixed(1) + '%) action=' + action);
          state.haltActionLogged = action;
          state.haltRiskLog = now;
        }
      } else {
        state.haltAction = '';
        const ramp = state.levRamp || { step: 0, lev: RESET_LEV, since: now, lossAt: 0 };
        const since = Number(ramp.since) || now;
        const lossAt = Number(ramp.lossAt) || 0;
        const trips = state.recentTrips || [];
        const newLoss = trips.filter((t) => Number(t.net) < 0 && Number(t.t) > lossAt).sort((a, b) => Number(b.t) - Number(a.t))[0];
        let sinceNow = since;
        let lossNow = lossAt;
        if (newLoss) {
          sinceNow = Number(newLoss.t) || now;
          lossNow = sinceNow;
        }
        const lost = trips.some((t) => Number(t.net) < 0 && Number(t.t) > lossNow);
        const positive = trips.some((t) => Number(t.net) > 0 && Number(t.t) >= sinceNow) && !lost;
        const next = leverageNotch({
          step: ramp.step || 0, elapsedMs: now - sinceNow, positive, lost, maxLev: LEV_CAP || 10,
          idleMs: now - sinceNow, fills: 0, repeatIdle: true,
        });
        if (next.idle && next.advanced) console.log('LEV idle notch ' + next.lev + 'x');
        if (next.advanced) state.levRamp = { step: next.step, lev: next.lev, since: now, lossAt: lossNow };
        else state.levRamp = { step: ramp.step || 0, lev: next.lev, since: sinceNow, lossAt: lossNow };
      }
      const goodTrips = (state.recentTrips || []).filter((t) => Number(t.net) >= 0);
      const tripNet = (state.recentTrips || []).reduce((s, t) => s + (Number(t.net) || 0), 0);
      const lifted = goodTrips.length >= 10 && tripNet >= 0;
      const wasProb = !!state.probation;
      if (state.probation) {
        if (lifted && lifeDistPp >= 10) state.probation = false;
      } else if (lifeDistPp < 10 || (Number(state.probationMarkPp) > 0 && lifeDistPp < Number(state.probationMarkPp) * 0.75)) {
        state.probation = true;
      }
      if (!state.probation) state.probationMarkPp = lifeDistPp;
      if (state.probation && state.levRamp && Number(state.levRamp.lev) > (LEV_CAP || 10)) {
        state.levRamp.lev = LEV_CAP || 10;
      }
      if (state.probation !== wasProb || (state.probation && now - (state.probationLogAt || 0) > 3600 * 1000)) {
        state.probationLogAt = now;
        const capUsd = sessionCap * capShown;
        console.log('RISK probation stopDist=' + lifeDistPp.toFixed(1) + 'pp cap=$' + capUsd.toFixed(2) + ' on=' + (state.probation ? 1 : 0));
      }
      dropStaleOrders(state, book);
      for (const id of state.orphanCancel || []) {
        console.log('CANCEL why=orphan ' + id);
        noteRecentCancel(state, id);
        if (LIVE) { try { await ex.cancelOrder(id, VENUE); } catch { /* next loop */ } }
      }
      state.orphanCancel = [];
      const levGuess = VENUE === 'kraken' ? ((state.levRamp && state.levRamp.lev) || RESET_LEV) : 1;
      const clip = clipFor(book.equity, levGuess);
      const chosen = await select(products, book, state);
      const quoteNames = chosen.filter((r) => !r.dustBid).length;
      let dustAdded = 0;
      const dustSum = (state.dustWatch || []).reduce((s, d) => s + (Number(d.dustUsd) || 0), 0);
      const bookTargetUsd = Math.max(0, Number(book.equity || 0) - dustSum) * BOOK_TARGET;
      state.dustTopupTimes = (state.dustTopupTimes || []).filter((t) => now - t < 3600 * 1000);
      const dustTopupOk = Number(book.cash || 0) > bookTargetUsd + 0.05 && state.dustTopupTimes.length < 2;
      let forceSym = '';
      if (VENUE === 'coinbase' && addOk) {
        const roomUsd = Math.max(0, (Number(state.stopDistPp) - 2) / 100) * Math.max(0, Number(state.capitalShown) || 0);
        for (const d of state.dustWatch || []) {
          if (d.unlisted || d.listed === false) continue;
          if (Number(d.tickBps) > 10) { d.dustWhy = 'tick'; continue; }
          if (state.dustVolSkip && Number(state.dustVolSkip[d.symbol]) > now) { d.dustWhy = 'vol-warmup'; continue; }
          const dec = dustTopupDecision({ dustUsd: d.dustUsd, venueMin: Number(d.quoteMin || 1), listed: true, bufferMul: DUST_TOPUP_BUFFER });
          if (dec.reason || !(dec.usd > 0)) { if (dec.reason) d.dustWhy = dec.reason; continue; }
          const qty = Number(d.qty) || 0;
          const midPx = qty > 0 ? Number(d.dustUsd) / qty : 0;
          const entryPx = entryAvg(state.entry && state.entry[d.symbol], 'long') || midPx;
          const addQty = midPx > 0 ? dec.usd / midPx : 0;
          const newQty = qty + addQty;
          const blended = newQty > 0 ? (qty * entryPx + addQty * midPx) / newQty : 0;
          const floor = roundTripFloorPx({ entry: blended, side: 'long', feeBps: makerFeeBps, minEdgeBps: MIN_EDGE });
          const worst = releaseWorstLoss({ entry: blended, floor: floor || midPx, qty: newQty, feeBps: makerFeeBps });
          if (worst > roomUsd + 1e-9) { d.dustWhy = 'loss'; continue; }
          forceSym = d.symbol;
          d.edgeOk = true;
          break;
        }
      }
      for (const d of state.dustWatch || []) {
        if (d.unlisted || d.listed === false) continue;
        const forced = d.symbol === forceSym;
        if (!forced && dustAdded >= DUST_COMBINE_MAX) continue;
        const baseMin = Number(d.baseMin || d.ordermin || 0);
        const canExit = dustCanExit({ qty: d.qty, mid: d.dustUsd > 0 && d.qty > 0 ? d.dustUsd / d.qty : 0, minSize: baseMin, minNotional: Number(d.quoteMin || 1) });
        if (!canExit && (Number(d.tickBps) > 10 || (state.dustVolSkip && Number(state.dustVolSkip[d.symbol]) > now))) continue;
        if (!canExit && !dustTopupOk && !forced) continue;
        if (!canExit && !d.edgeOk && !forced) continue;
        chosen.push(d);
        if (!forced) dustAdded += 1;
      }
      const chosenSet = new Set(chosen.map((r) => r.symbol));
      for (const sym of Object.keys(state.orders || {})) {
        if (chosenSet.has(sym)) continue;
        const pos = (book.positions && book.positions[sym]) || {};
        if (Number(pos.long) > 0 || Number(pos.short) > 0) continue;
        for (const o of (book.mine && book.mine[sym]) || []) {
          console.log('CANCEL why=dropped ' + sym + ' ' + o.id);
          noteRecentCancel(state, o.id);
          if (LIVE) { try { await ex.cancelOrder(o.id, VENUE); } catch { /* next loop */ } }
        }
        delete state.orders[sym];
      }
      const halve = now < (state.budgetHalveUntil || 0);
      let budgetLeft = Number(book.cash || 0);
      let slotN = MAX_PAIRS;
      let budgetStart = budgetLeft;
      let loopClip = 0;
      let freeCash = Math.max(0, Number(book.cash || 0));
      let cbReserve = 0;
      if (VENUE === 'coinbase') {
        const heldBuys = restingBuyNotional(book.mine);
        const mul = feeMul(makerFeeBps) || 1;
        const grossCash = Number(book.cash || 0) + heldBuys / mul;
        const reserve = Math.max(Number(book.equity || 0) * 0.01, 0.1);
        budgetLeft = cashBudget({ free: grossCash, restingCost: heldBuys, equity: book.equity, halve: false, netOfHolds: true });
        let dustNow = 0;
        let parkedN = 0;
        let parkedUsd = 0;
        let parkedH = 0;
        for (const [sym, p] of Object.entries(book.positions || {})) {
          const qty = Number(p.long || 0);
          const px = Number(p.mid || 0);
          const usd = qty > 0 && px > 0 ? qty * px : 0;
          const klass = holdingClass({ qty, mid: px, minNotional: Number(p.quoteMin || 1) });
          if (klass === 'inventory') {
            const entry = entryAvg(state.entry && state.entry[sym], 'long');
            const floor = entry > 0 ? costFloorPx({ entry, side: 'long', feeBps: makerFeeBps, profitBps: PROFIT_BPS }) : 0;
            const cov = countAskCover({ usd, mid: px, floor });
            if (cov.parked) {
              parkedN += 1;
              parkedUsd += cov.full;
              const last = (state.lastFillAt && state.lastFillAt[sym]) || (state.entry && state.entry[sym] && state.entry[sym].at) || 0;
              if (last > 0) parkedH = Math.max(parkedH, (now - last) / 3600000);
            }
          } else if (klass === 'dust') dustNow += usd;
        }
        state.dustArmed = migrateDustArmed(state.dustArmed, book.positions || {});
        const restingOrders = [];
        for (const [sym, list] of Object.entries(book.mine || {})) {
          const sampled = (bookSample && bookSample.rows && bookSample.rows.get(sym)) || {};
          const cached = (state.touches && state.touches[sym]) || {};
          const pos = book.positions[sym] || {};
          const midPx = Number(sampled.mid) || Number(cached.mid) || Number(pos.mid) || 0;
          const bidTouch = Number(sampled.bid) || Number(cached.bid) || Number(pos.bid) || midPx;
          const askTouch = Number(sampled.ask) || Number(cached.ask) || midPx;
          for (const o of list || []) {
            const px = Number(o.price) || 0;
            const usd = px * (Number(o.size) || 0);
            if (!(usd > 0)) continue;
            restingOrders.push({
              side: o.side, px, usd,
              touch: o.side === 'buy' ? bidTouch : askTouch,
              mid: midPx || px,
            });
          }
        }
        const room = tradableBookTarget({
          equity: book.equity, dust: dustNow, reserve, frac: BOOK_TARGET,
          restingOrders, maxDistBps: MAX_QUOTE_DIST, free: Number(book.cash || 0), share: MIN_BID_SHARE,
        });
        state.bookReserve = reserve;
        state.coverSnap = { cover: room.cover, target: room.target, parked: room.parkedUsd };
        let askCoverNow = 0;
        for (const o of restingOrders) {
          if (o.side !== 'sell') continue;
          const dist = o.mid > 0 && o.px > 0 && o.touch > 0 ? Math.abs(o.px - o.touch) / o.mid * 10000 : Infinity;
          if (dist <= MAX_QUOTE_DIST + 1e-6) askCoverNow += o.usd;
        }
        freeCash = Math.max(0, Number(book.cash || 0) - reserve);
        const rawRestingBids = restingBidUsd(book.mine);
        const totalBidSpend = Math.max(0, grossCash - reserve);
        let fullBidBudget = Math.min(Math.max(0, room.target - askCoverNow), totalBidSpend);
        if (halve) {
          const cap = Number(state.budgetPreHalve) > 0 ? Number(state.budgetPreHalve) * 0.5 : fullBidBudget * 0.5;
          fullBidBudget = Math.min(applyBudgetHalve(fullBidBudget, true), cap);
        }
        const venueMin = 1;
        slotN = fundedSlots({ budget: fullBidBudget, venueMin, names: Math.max(1, quoteNames || 1), haircut: 0.96 });
        state.parkedSnap = { n: parkedN, usd: parkedUsd, h: parkedH };
        budgetStart = fullBidBudget;
        loopClip = loopClipUsd({ budget: budgetStart, slots: slotN, venueMin, haircut: 0.96 });
        budgetLeft = Math.min(Math.max(0, fullBidBudget - rawRestingBids), freeCash);
        cbReserve = reserve;
        if (Math.abs(budgetStart - (state.lastBudget ?? budgetStart)) >= 1 || slotN !== state.lastSlots) {
          console.log('BOOK replan budget=$' + budgetStart.toFixed(2) + ' slots=' + slotN);
        }
        state.lastBudget = budgetStart;
        state.lastSlots = slotN;
        console.log('BUDGET free=' + freeCash.toFixed(2) + ' held=' + heldBuys.toFixed(2) + ' reserve=' + reserve.toFixed(2) + ' → b=' + budgetStart.toFixed(2) + ' left=' + budgetLeft.toFixed(2) + ' slots=' + slotN + ' clip=$' + loopClip.toFixed(2) + ' reach=$' + room.cover.toFixed(2) + ' parked=$' + room.parkedUsd.toFixed(2) + ' cover=$' + room.cover.toFixed(2) + '/$' + room.target.toFixed(2));
      } else state.bookReserve = 0;
      const releaseBook = fitReleaseBook(state, book, now);
      state.releasePick = releaseBook.best;
      state.releaseFit = releaseBook.fit;
      const heldForBid = new Set(Object.keys(book.positions || {}).filter((s) => {
        const p = book.positions[s];
        return Number(p.long) > 0 || Number(p.short) > 0;
      }));
      const bidRank = chosen.filter((r) => !r.dustBid).slice().sort((a, b) => {
        const ae = Number(a.expEdge) || Number(a.edge) || 0;
        const be = Number(b.expEdge) || Number(b.edge) || 0;
        if (be !== ae) return be - ae;
        return (heldForBid.has(a.symbol) ? 1 : 0) - (heldForBid.has(b.symbol) ? 1 : 0);
      });
      const budget = {
        left: Math.max(0, budgetLeft), start: Math.max(0, VENUE === 'coinbase' ? budgetStart : budgetLeft), slots: Math.max(1, slotN || 1),
        clip: loopClip, free: VENUE === 'coinbase' ? freeCash : Math.max(0, Number(book.cash || 0)), reserve: cbReserve,
        dustLeft: Math.max(0, budgetLeft) * 0.25,
        dustTopupOk, forceTopup: forceSym, nameCap: VENUE === 'coinbase' ? Math.max(0, (Number(book.equity || 0) - dustSum) * CB_NAME_CAP) : 0,
        bidRank: bidRank.map((r) => r.symbol),
      };
      const markets = [];
      const mids = {};
      const quotedSyms = new Set();
      const quoteRows = [];
      for (const r of bidRank) {
        if (quotedSyms.has(r.symbol)) continue;
        quotedSyms.add(r.symbol);
        quoteRows.push(r);
      }
      for (const r of chosen) {
        if (quotedSyms.has(r.symbol)) continue;
        quotedSyms.add(r.symbol);
        quoteRows.push(r);
      }
      for (const row of quoteRows) {
        const m = await quoteSymbol(row, book, state, clip, addOk, budget, rail);
        if (m) { markets.push(m); mids[m.symbol] = m.mid; }
        await sleep(150);
      }
      if (VENUE === 'coinbase' && addOk) {
        while ((budget.slotUsed || 0) < Number(budget.slots) && state.scanPool && state.scanPool.length) {
          const nextRow = state.scanPool.shift();
          if (!nextRow || quotedSyms.has(nextRow.symbol)) continue;
          if ((state.pairCooldown && state.pairCooldown[nextRow.symbol]) > now) continue;
          quotedSyms.add(nextRow.symbol);
          nextRow.slotPull = true;
          state.scanPullLog = state.scanPullLog || {};
          if (now - (state.scanPullLog[nextRow.symbol] || 0) > 10 * 60 * 1000) {
            state.scanPullLog[nextRow.symbol] = now;
            console.log('SCAN pull ' + nextRow.symbol);
          }
          budget.bidRank.push(nextRow.symbol);
          const m = await quoteSymbol(nextRow, book, state, clip, addOk, budget, rail);
          if (m) { markets.push(m); mids[m.symbol] = m.mid; }
          await sleep(150);
        }
      }
      for (const job of rail.defer.sells) {
        await syncSide(job.row, job.side, job.target, job.size, job.mine, state, job.lev, job.reduceOnly, budget, job.extra);
      }
      for (const job of rail.defer.buys) {
        await syncSide(job.row, job.side, job.target, job.size, job.mine, state, job.lev, job.reduceOnly, budget, job.extra);
        if (budget.shocked && VENUE === 'coinbase') {
          invalidateLiveCache();
          try { book = await coinbaseBook(state, products); } catch { /* keep */ }
          const reserve = Number(budget.reserve) > 0 ? Number(budget.reserve) : Math.max(Number(book.equity || 0) * 0.01, 0.1);
          const start = Math.max(0, Number(budget.start) || 0);
          const free = Math.max(0, Number(book.cash || 0) - reserve);
          budget.reserve = reserve;
          budget.free = free;
          budget.freeRoom = free;
          budget.clip = loopClipUsd({ budget: start, slots: Math.max(1, Number(budget.slots) || 1), venueMin: 1, haircut: 0.96 });
          budget.left = Math.min(Math.max(0, start - restingBidUsd(book.mine)), free);
          budget.shocked = false;
        }
      }
      for (const m of markets) {
        const slot = state.orders[m.symbol] || {};
        m.bids = slot.bid ? 1 : 0;
        m.asks = slot.ask ? 1 : 0;
        m.orders = [
          slot.bid ? { side: 'buy', price: slot.bidPx, size: slot.bidSz, usd: (Number(slot.bidPx) || 0) * (Number(slot.bidSz) || 0), level: 1, status: 'open' } : null,
          slot.ask ? { side: 'sell', price: slot.askPx, size: slot.askSz, usd: (Number(slot.askPx) || 0) * (Number(slot.askSz) || 0), level: 1, status: 'open' } : null,
        ].filter(Boolean);
      }
      const heldSyms = Object.keys(book.positions || {}).filter((s) => {
        const p = book.positions[s];
        return Number(p.long || 0) > 0 || Number(p.short || 0) > 0;
      });
      state.symbols = [...new Set(markets.map((m) => m.symbol).concat(heldSyms))];
      const bySym = {};
      let marked = 0;
      const countedEntry = new Set();
      let notion = 0;
      let dustUsd = 0;
      let dustN = 0;
      let invUsd = 0;
      let invN = 0;
      for (const [sym, pos] of Object.entries(book.positions || {})) {
        const mid = pos.mid || mids[sym] || 0;
        const entry = ensureEntry(state, sym, pos, mid);
        const pnl = inventoryMarkPnl(entry, { ...pos, mid });
        if (Math.abs(pnl) > 1e-6) bySym[sym] = pnl;
        marked += pnl;
        countedEntry.add(sym);
        const qty = Math.abs(Number(pos.long || 0) - Number(pos.short || 0));
        const usd = qty > 0 && mid > 0 ? qty * mid : Number(pos.value || pos.usd || 0);
        notion += usd;
        const klass = holdingClass({ qty, mid, minNotional: Number(pos.quoteMin || 1), minSize: Number(pos.baseMin || 0) });
        if (klass === 'dust') { dustUsd += usd; dustN += 1; }
        else if (usd > 0) { invUsd += usd; invN += 1; }
      }
      for (const [sym, e] of Object.entries(state.entry || {})) {
        if (countedEntry.has(sym) || !e) continue;
        const pos = (book.positions || {})[sym];
        if (pos && (Number(pos.long || 0) > 0 || Number(pos.short || 0) > 0)) continue;
        const r = Number(e.realizedMark) || 0;
        if (Math.abs(r) > 1e-9) { marked += r; bySym[sym] = r; }
      }
      updateMarkouts(state, mids);
      if (state.carryAccount) {
        const dtH = state.carryTick ? (now - state.carryTick) / 3600000 : 0;
        state.carryTick = now;
        if (dtH > 0 && dtH < 2 && notion > 0) state.carryAccount.notionalHours = (Number(state.carryAccount.notionalHours) || 0) + notion * dtH;
        state.carryAccount.notional = notion;
      }
      if (state.prevDustUsd == null) state.prevDustUsd = dustUsd;
      const dustDelta = dustUsd - Number(state.prevDustUsd || 0);
      state.prevDustUsd = dustUsd;
      state.dustPnl = (Number(state.dustPnl) || 0) + dustDelta;
      const netMaker = (state.makerCapture || 0) - (state.fees || 0);
      if (state.needPnlBasis && book.equity > 0) {
        const gap = pnlResidual({
          equity: book.equity, startEquity: state.startEquity || book.equity, transfers: state.transfers || 0,
          netMaker, inventoryPnl: marked, fundingBorrow: state.fundingBorrow || 0,
        });
        state.markBasis = gap;
        state.needPnlBasis = false;
        console.log('PNL basis $' + gap.toFixed(2));
      }
      const inv = marked + (Number(state.markBasis) || 0) + (Number(state.ledgerPnl) || 0);
      // startEquity is shifted by every booked transfer (applyCapitalShift), so only the part of
      // state.transfers that is not already inside startEquity is subtracted again.
      const xferInStart = Number(state.originEquity) > 0 && Number(state.startEquity) > 0
        ? Number(state.startEquity) - Number(state.originEquity) - (Number(state.pendingShift) || 0) : 0;
      const residTransfers = (Number(state.transfers) || 0) - xferInStart;
      const resid = pnlResidual({
        equity: book.equity - (Number(state.pendingShift) ? 0 : pendingOf(state)),
        startEquity: state.startEquity || book.equity, transfers: Math.abs(residTransfers) < 1e-9 ? 0 : residTransfers,
        netMaker, inventoryPnl: inv, fundingBorrow: state.fundingBorrow || 0,
        // dustPnl is the change in dust value, which includes coins moving between dust and
        // inventory (ALIGN top-up) and dust price moves already inside inv. It is not a P&L leg.
        dustPnl: 0,
      });
      if (Math.abs(resid) > 1) {
        if (!state.residFlagSince) state.residFlagSince = now;
        if (now - state.residFlagSince > 30 * 60 * 1000 && now - (state.residFlagLog || 0) > 3600 * 1000) {
          console.log('RESID flag $' + resid.toFixed(2));
          state.residFlagLog = now;
        }
      } else state.residFlagSince = 0;
      const pend = pendingOf(state);
      const capitalShown = displayCapital(state);
      const tradingPnl = (Number(state.makerCapture) || 0) - (Number(state.fees) || 0) - (Number(state.fundingBorrow) || 0) + inv;
      const equityAdj = book.equity - pend - (state.startEquity || book.equity) - (state.transfers || 0);
      if (book.equity > 0 && Math.abs(resid) > 0.02 && now - (state.reconLogAt || 0) > 3600 * 1000) {
        const m5 = markoutAvg(state, 'm5');
        const bucket = Math.abs(resid) > 0.25 ? (Math.abs(dustDelta) > 0.2 ? 'dust' : 'unknown') : 'ok';
        console.log('RECON drift parts=resid=' + resid.toFixed(2) + ' bucket=' + bucket + ' dust=$' + dustUsd.toFixed(2) + ' inv=$' + inv.toFixed(2) + ' fund=$' + (state.fundingBorrow || 0).toFixed(2) + ' fees=$' + (state.fees || 0).toFixed(2) + ' markout5=' + (m5 == null ? '-' : m5.toFixed(1)));
        state.reconLogAt = now;
      }
      const hour = now - 3600 * 1000;
      const fillsN = Number(state.fillCount) || 0;
      const fillsH = (state.fillTimes || []).filter((t) => t >= hour).length;
      state.fillTimes = (state.fillTimes || []).filter((t) => t >= hour);
      const levBySymbol = {};
      for (const m of markets) if (m.lev) levBySymbol[m.symbol] = m.lev;
      const dust = Object.keys(state.belowMin || {});
      const openNotional = openBookNotional(state, book);
      const reserveNow = Number(state.bookReserve) || 0;
      const exBase = Math.max(0, book.equity - dustUsd - reserveNow);
      const bookFrac = book.equity > 0 ? openNotional / book.equity : 0;
      const bookEx = exBase > 0 ? openNotional / exBase : 0;
      const exDustEq = Math.max(0, book.equity - dustUsd);
      if (exDustEq > 1 && book.cash > 0.5 * exDustEq) {
        if (!state.idleSince) state.idleSince = now;
        const mins = (now - state.idleSince) / 60000;
        if (mins > 15 && now - (state.idleLogAt || 0) > 10 * 60 * 1000) {
          state.idleLogAt = now;
          const why = markets.length > 0
            ? 'sizing(open=$' + openNotional.toFixed(2) + '/target=$' + Number((state.coverSnap && state.coverSnap.target) || 0).toFixed(2) + ',slots=' + slotN + ',clip=$' + loopClip.toFixed(2) + ')'
            : ((state.lastRejects || []).slice(0, 4).join(',') || 'no-candidate');
          console.log('IDLE free=$' + book.cash.toFixed(2) + ' (' + Math.round(100 * book.cash / exDustEq) + '%) for=' + mins.toFixed(0) + ' min reason=' + why);
        }
        if (mins > 60 && !(state.scanRelax && state.scanRelax.relaxed)) {
          state.scanRelax = idleRelax({ idleMin: mins, minEdgeBps: MIN_EDGE, volFloor: MIN_VOL });
          state.relaxStep = (Number(state.relaxStep) || 0) + 1;
          console.log('SCAN relax step=' + state.relaxStep);
        }
      } else state.idleSince = 0;
      if (bookEx >= 0.8) {
        if (!state.bookOkSince) state.bookOkSince = now;
        if (state.scanRelax && now - state.bookOkSince > 30 * 60 * 1000) state.scanRelax = null;
      } else state.bookOkSince = 0;
      const tracked = adoptOrphans(state, book);
      if (VENUE !== 'kraken' && budgetLeft + 1e-9 < 1 && dustUsd >= 0.3 * Number(book.equity || 0) && now - (state.starvedLogAt || 0) > 3600 * 1000) {
        console.log('BUDGET starved dust=$' + dustUsd.toFixed(2));
        state.starvedLogAt = now;
      }
      if (now - (state.dustStuckAt || 0) > 3600 * 1000) {
        const stuck = [];
        for (const d of state.dustWatch || []) {
          if (!(d.dustUsd > 0)) continue;
          const baseMin = Number(d.baseMin || d.ordermin || 0);
          const mid = d.qty > 0 ? d.dustUsd / d.qty : 0;
          if (dustCanExit({ qty: d.qty, mid, minSize: baseMin, minNotional: Number(d.quoteMin || 1) })) continue;
          const dec = dustTopupDecision({
            dustUsd: d.dustUsd, venueMin: Number(d.quoteMin || 1), listed: !(d.unlisted || d.listed === false),
            bufferMul: DUST_TOPUP_BUFFER,
          });
          stuck.push(d);
          if (!dec.reason && !(Number(d.tickBps) > 10)) {
            console.log('DUST stuck ' + d.symbol + ' qty=' + Number(d.qty || 0) + ' usd=' + Number(d.dustUsd).toFixed(2) + ' need_topup=$' + dec.usd.toFixed(2));
          }
        }
        if (stuck.length) console.log('DUST stuck n=' + stuck.length + ' usd=$' + stuck.reduce((s, d) => s + Number(d.dustUsd || 0), 0).toFixed(2));
        const dustList = [];
        for (const d of state.dustWatch || []) {
          const dec = dustTopupDecision({
            dustUsd: d.dustUsd, venueMin: Number(d.quoteMin || 1), listed: !(d.unlisted || d.listed === false),
            bufferMul: DUST_TOPUP_BUFFER,
          });
          const why = d.dustWhy || dec.reason;
          if (!why || !(d.dustUsd > 0)) continue;
          dustList.push(d.symbol + ' qty=' + Number(d.qty || 0) + ' $' + Number(d.dustUsd).toFixed(2) + ' ' + why);
        }
        if (dustList.length) console.log('DUST list ' + dustList.join(', '));
        const gated = Object.keys(state.dustGate || {});
        if (gated.length) console.log('DUST stuck gate=below-min ' + gated.join(','));
        state.dustGate = {};
        for (const m of markets) {
          const ps = (state.pairStats && state.pairStats[m.symbol]) || {};
          console.log('PAIR ' + m.symbol + ' fills=' + (ps.fills || 0) + ' capture=' + Number(ps.capture || 0).toFixed(2) + ' fees=' + Number(ps.fees || 0).toFixed(2) + ' realized=' + Number(ps.realized || 0).toFixed(2) + ' half=' + m.halfBps + ' need=' + Math.round(openingNeedBps()));
        }
        const gateN = Object.values(state.gateCounts || {}).reduce((s, n) => s + Number(n || 0), 0);
        console.log('GATES n=' + gateN);
        state.gateCounts = {};
        state.dustStuckAt = now;
      }
      pruneState(state, book, now);
      saveState(state);
      const shownTrading = (Number(book.equity) || 0) - capShown;
      let dash = {};
      try { dash = dashboardFields(state, book, markets, { fillsN, capitalShown, shownTrading, inv }); }
      catch (e) { console.warn('dashboard fields', e && e.message); }
      postStatus({
        ...dash,
        bot: process.env.BOT, exchange: VENUE, quote: cfg.quote,
        edgeBps: edge1h(state).bps, edgeN: edge1h(state).n,
        pnl: {
          startEquity: state.startEquity, startTime: state.startTime, lastEquity: book.equity,
          transfers: state.transfers || 0, equityAdj, makerCapture: state.makerCapture || 0,
          fees: state.fees || 0, inventoryPnl: inv, fundingBorrow: state.fundingBorrow || 0,
          recon: resid, resid, fills: fillsN, fillsHour: fillsH,
          netMaker, pricePnl: inv, sessionStart: state.startTime, sessionResets: state.sessionResets || 0,
          capitalBaseline: capitalShown, lifetimePct: capitalShown > 0 ? shownTrading / capitalShown * 100 : 0,
          tradingPnl: shownTrading, pending: pend, resid,
          ordersSyncedAt: state.ordersSyncedAt || now,
          feeBps: makerFeeBps, feeSrc: feeSource,
          releaseLoss: Number(state.releaseLoss) || 0, releaseN: Number(state.releaseN) || 0,
          parkedN: (state.parkedSnap && state.parkedSnap.n) || 0,
          parkedUsd: (state.parkedSnap && state.parkedSnap.usd) || 0,
          bidShare: book.equity > 0 ? Math.max(0, budgetLeft) / book.equity : 0,
          best: state.bestEdge || '',
          stopDistPp: lifeDistPp, probation: state.probation ? 1 : 0,
          carryBps: state.carryShown ? state.carryShown.bps : ROLLOVER_4H / 4,
          carrySrc: state.carryShown ? state.carryShown.src : 'venue',
          startedAt: state.startTime,
          otherPnl: resid,
          makerPnl: Number(state.makerCapture) || 0,
          walletGain: shownTrading,
          takerFees: 0,
        },
        rails: {
          ml: book.ml, liqDistPct: LIQ_MIN * 100, sessionLossPct: sessionLoss * 100,
          dayLossPct: dayLoss * 100, halted: state.halted || null, haltPhase: state.haltPhase || null,
          haltAgeH: (state.haltAt || state.haltSince) ? (now - (state.haltAt || state.haltSince)) / 3600000 : 0,
          haltLoss: state.halted ? (Number(state.haltEquity) || 0) - haltEquityNow(book.equity, state) : 0,
          levBySymbol, onRail: !!state.onRail, lifetimePct: capitalShown > 0 ? shownTrading / capitalShown * 100 : 0,
        },
        bookFrac: (state.ordersSyncedAt && now - state.ordersSyncedAt > 2 * LOOP) ? null : bookFrac,
        bookStale: !!(state.ordersSyncedAt && now - state.ordersSyncedAt > 2 * LOOP),
        dust, markets, sessionStart: state.startTime, sessionResets: state.sessionResets || 0,
      });
      const line = markets.map((m) => m.symbol + ' q=' + (Number(m.q) || 0).toFixed(2) + ' half=' + m.halfBps + 'bp' + (m.halfSrc ? '/' + m.halfSrc : '') + ' sig=' + (m.sigmaBps == null ? 'warmup' : m.sigmaBps + 'bp') + ' floor=' + (m.floorTxt || '-')).join(' ');
      const ageH = ((now - (state.haltAt || state.haltSince || now)) / 3600000);
      const hLoss = state.halted ? ((Number(state.haltEquity) || 0) - haltEquityNow(book.equity, state)) : 0;
      const haltTxt = state.halted ? ' halt=' + state.halted + ' phase=' + (state.haltPhase || '-') + ' age=' + ageH.toFixed(1) + 'h haltLoss=$' + hLoss.toFixed(2) : '';
      const xferTxt = state.transferBlind ? ' xfer=blind' : (pend ? ' xfer=pending $' + pend.toFixed(2) : '');
      const idleTxt = state.idleSince && now - state.idleSince > 15 * 60 * 1000 ? ' idle=' + ((now - state.idleSince) / 60000).toFixed(0) + 'm' : '';
      const cmdTxt = state.lastControl && state.lastControl.cmd ? ' cmd=' + state.lastControl.cmd : '';
      const lastTs = Math.max(0, ...Object.values(state.lastFillAt || { t: 0 }).map((n) => Number(n) || 0));
      const lastFill = lastTs > 0 ? ((now - lastTs) / 3600000 >= 1.5 ? ((now - lastTs) / 3600000).toFixed(0) + 'h' : Math.round((now - lastTs) / 60000) + 'm') : 'none';
      const parked = state.parkedSnap || { n: 0, usd: 0, h: 0 };
      const money = statusMoney({
        equity: book.equity, capital: capitalShown, trading: shownTrading, resid, pending: pend,
        stopPct: LIFETIME_DD,
        feeBps: makerFeeBps, feeSrc: feeSource, lastFill,
        parkedN: parked.n, parkedUsd: parked.usd, parkedH: parked.h,
        releaseLoss: Number(state.releaseLoss) || 0, releaseN: Number(state.releaseN) || 0,
        bidShare: (book.equity > 0 ? Math.round(100 * Math.max(0, budgetLeft) / book.equity) : 0) + '%',
        best: state.bestEdge || '',
        probation: !!state.probation,
        carryBps: VENUE === 'kraken' ? (state.carryShown ? state.carryShown.bps : ROLLOVER_4H / 4) : null,
        carrySrc: state.carryShown ? state.carryShown.src : 'venue',
        unexplained: state.unexplained == null ? null : state.unexplained,
      });
      const parkPct = book.equity > 0 ? Math.round(100 * (((state.parkedSnap && state.parkedSnap.usd) || 0) / book.equity)) : 0;
      const bookLabel = (state.ordersSyncedAt && now - state.ordersSyncedAt > 2 * LOOP) ? 'book=stale' : ('book=' + Math.round(bookFrac * 100) + '% (ex-dust ' + Math.round(bookEx * 100) + '%) park=' + parkPct + '%');
      console.log('  AS ' + money + ' free=$' + book.cash.toFixed(2) + ' maker=$' + (state.makerCapture || 0).toFixed(2) + ' fees=$' + (state.fees || 0).toFixed(2) + ' inv=$' + invUsd.toFixed(2) + ' (' + invN + ') dust=$' + dustUsd.toFixed(2) + ' (' + dustN + ') fund=$' + (state.fundingBorrow || 0).toFixed(2) + ' fills=' + fillsN + '/' + fillsH + ' ' + bookLabel + ' tracked=' + tracked + ' lev=' + (Object.values(levBySymbol)[0] || (state.levRamp && state.levRamp.lev) || 0) + ' ml=' + (book.ml == null ? '-' : book.ml) + haltTxt + xferTxt + idleTxt + cmdTxt + ' | ' + (line || 'no names'));
    } catch (e) {
      console.warn('as loop', e.message);
    }
    await sleep(LOOP);
  }
}

const self = fileURLToPath(import.meta.url);
if (process.env.SMOKE === '1') {
  console.log('smoke import ok');
} else if (process.argv[1] && path.resolve(process.argv[1]) === self) {
  main().catch((e) => { console.error('Fatal:', e.message || e); process.exit(1); });
}
