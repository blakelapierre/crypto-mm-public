// Avellaneda–Stoikov quote.
// q is inventory in clips, positive when long.
// sigma is the standard deviation of one-minute log returns.
// tau is the horizon in minutes. gamma is risk aversion per clip.
// The reservation price moves against inventory. The spread widens with variance.
export function asQuote({ mid, q = 0, sigma = 0, gamma = 40, kappa = 1.5, tau = 15, minHalf = 0.006, maxHalf = 0.02, maxShift = 0.015 }) {
  const m = Number(mid);
  if (!(m > 0)) return null;
  const sig = Math.max(0, Number(sigma) || 0);
  const g = Math.max(1e-6, Number(gamma) || 40);
  const k = Math.max(1e-6, Number(kappa) || 1.5);
  const t = Math.max(1, Number(tau) || 15);
  const variance = sig * sig * t;
  const rawShift = Number(q) * g * variance;
  const shift = clamp(rawShift, -maxShift, maxShift);
  const reservation = m * (1 - shift);
  const intensity = (Math.log(1 + g / k) / g) * sig;
  const half = clamp(0.5 * g * variance + intensity, minHalf, maxHalf);
  return {
    reservation,
    shift,
    half,
    bid: reservation * (1 - half),
    ask: reservation * (1 + half),
  };
}

export function realizedSigma(closes) {
  const px = (closes || []).map(Number).filter((n) => n > 0);
  if (px.length < 5) return 0;
  const rets = [];
  for (let i = 1; i < px.length; i++) rets.push(Math.log(px[i] / px[i - 1]));
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const v = rets.reduce((s, r) => s + (r - mean) ** 2, 0) / Math.max(1, rets.length - 1);
  return Math.sqrt(Math.max(0, v));
}

// Largest position notional whose cross-margin liquidation stays at least minDist
// (a fraction, 0.15 = 15%) away from the fill, at the given leverage.
export function liqNotionalCap(equity, lev, minDist) {
  const e = Number(equity);
  const l = Math.max(1, Number(lev) || 1);
  const d = Math.max(0, Number(minDist) || 0);
  if (!(e > 0)) return 0;
  return e / (d + 1 / l);
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

export function minHalfBps(feeBps, profitBps) {
  return Math.max(0, Number(feeBps) || 0) + Math.max(0, Number(profitBps) || 0);
}

// Half-spread as a fraction of mid. Never tighter than fee + profit per side.
export function halfSpread({ feeBps = 0, profitBps = 0, touchHalfBps = 0, maxHalfBps = 200 } = {}) {
  const minB = Math.max(minHalfBps(feeBps, profitBps), 1);
  const bps = Math.max(minB, Number(touchHalfBps) || 0);
  const hi = Number(maxHalfBps) > 0 ? Number(maxHalfBps) : bps;
  return Math.max(minB, Math.min(hi, bps)) / 10000;
}

// Long exit is a floor (ask must be at or above it). Short exit is a ceiling.
// Legacy lots decay from that bound to the touch over windowMs.
export function exitBound({ entry, side = 'long', feeBps = 0, profitBps = 0, touch = 0, legacy = false, ageMs = 0, windowMs = 24 * 3600 * 1000 } = {}) {
  const e = Number(entry);
  if (!(e > 0)) return 0;
  const pad = (2 * (Number(feeBps) || 0) + (Number(profitBps) || 0)) / 10000;
  const raw = side === 'short' || side === 'buy' ? e * (1 - pad) : e * (1 + pad);
  if (!legacy) return raw;
  const win = Number(windowMs) > 0 ? Number(windowMs) : 24 * 3600 * 1000;
  const t = Math.max(0, Math.min(1, (Number(ageMs) || 0) / win));
  const touchPx = Number(touch) > 0 ? Number(touch) : raw;
  return raw + (touchPx - raw) * t;
}

export function clampToBand(px, mid, maxFrac) {
  const p = Number(px);
  const m = Number(mid);
  const f = Number(maxFrac);
  if (!(p > 0) || !(m > 0) || !(f > 0)) return p;
  return Math.min(m * (1 + f), Math.max(m * (1 - f), p));
}

// Pull a rejected price toward the touch. After `steps` failures the price is the touch.
export function halveToward(px, touch, steps) {
  const p = Number(px);
  const t = Number(touch);
  const n = Math.max(0, Number(steps) || 0);
  if (!(t > 0)) return p;
  if (!(p > 0) || n >= 3) return t;
  return t + (p - t) / (2 ** n);
}

export function backoffSec(n) {
  const k = Math.max(1, Number(n) || 1);
  return Math.min(600, 20 * 2 ** (k - 1));
}

export function feeToBps(v) {
  const n = Number(v);
  if (!(n > 0)) return 0;
  if (n < 0.01) return n * 10000;
  if (n < 2) return n * 100;
  return n;
}

export function applyEntry(entry, fill) {
  const e = {
    longQty: Number(entry && entry.longQty) || 0,
    longCost: Number(entry && entry.longCost) || 0,
    shortQty: Number(entry && entry.shortQty) || 0,
    shortCost: Number(entry && entry.shortCost) || 0,
    basis: (entry && entry.basis) || 'fill',
    at: Number(entry && entry.at) || 0,
    longMark: Number(entry && entry.longMark) || 0,
    shortMark: Number(entry && entry.shortMark) || 0,
    realizedMark: Number(entry && entry.realizedMark) || 0,
  };
  const qty = Number(fill && fill.size);
  const px = Number(fill && fill.price);
  if (!(qty > 0) || !(px > 0)) return e;
  const buy = String(fill.side || '').toLowerCase() === 'buy';
  const when = Date.parse(fill.time) || Number(fill.at) || Date.now();
  const mid = Number(fill.mid) > 0 ? Number(fill.mid) : px;
  if (buy) {
    const close = Math.min(e.shortQty, qty);
    if (close > 0 && e.shortQty > 0) {
      const avg = e.shortCost / e.shortQty;
      const mark = (e.shortMark > 0 ? e.shortMark : e.shortCost) / e.shortQty;
      e.realizedMark = (Number(e.realizedMark) || 0) + (mark - mid) * close;
      e.shortQty -= close;
      e.shortCost = Math.max(0, avg * e.shortQty);
      e.shortMark = Math.max(0, mark * e.shortQty);
    }
    const open = qty - close;
    if (open > 0) {
      e.longCost += open * px;
      e.longMark = (Number(e.longMark) || 0) + open * mid;
      e.longQty += open;
      e.basis = 'fill';
      e.at = when;
    }
  } else {
    const close = Math.min(e.longQty, qty);
    if (close > 0 && e.longQty > 0) {
      const avg = e.longCost / e.longQty;
      const mark = (e.longMark > 0 ? e.longMark : e.longCost) / e.longQty;
      e.realizedMark = (Number(e.realizedMark) || 0) + (mid - mark) * close;
      e.longQty -= close;
      e.longCost = Math.max(0, avg * e.longQty);
      e.longMark = Math.max(0, mark * e.longQty);
    }
    const open = qty - close;
    if (open > 0) {
      e.shortCost += open * px;
      e.shortMark = (Number(e.shortMark) || 0) + open * mid;
      e.shortQty += open;
      e.basis = 'fill';
      e.at = when;
    }
  }
  return e;
}

export function entryAvg(entry, side) {
  if (!entry) return 0;
  if (side === 'short' || side === 'buy') return entry.shortQty > 0 ? entry.shortCost / entry.shortQty : 0;
  return entry.longQty > 0 ? entry.longCost / entry.longQty : 0;
}

export function positionPnl(entry, pos) {
  const mid = Number(pos && (pos.mid || pos.mark) || 0);
  if (!entry || !(mid > 0)) return 0;
  const longQty = Math.min(Number(entry.longQty || 0), Number(pos && pos.long != null ? pos.long : entry.longQty || 0));
  const shortQty = Math.min(Number(entry.shortQty || 0), Number(pos && pos.short != null ? pos.short : entry.shortQty || 0));
  let pnl = 0;
  if (longQty > 0 && entry.longQty > 0) pnl += (mid - entry.longCost / entry.longQty) * longQty;
  if (shortQty > 0 && entry.shortQty > 0) pnl += (entry.shortCost / entry.shortQty - mid) * shortQty;
  return pnl;
}

// True when this order would increase absolute inventory.
export function opensRisk(net, side) {
  const n = Number(net) || 0;
  const s = String(side || '').toLowerCase();
  if (n > 1e-12) return s === 'buy';
  if (n < -1e-12) return s === 'sell';
  return true;
}

// Inventory exit at the touch. A wide spread joins one tick inside instead of the far touch.
export function touchExit(side, bid, ask, inc, wideBps = 40) {
  const b = Number(bid) || 0;
  const a = Number(ask) || 0;
  const tick = Number(inc) > 0 ? Number(inc) : 0;
  const s = String(side || '').toLowerCase();
  if (s === 'sell') {
    if (!(a > b) || !(b > 0)) return a;
    const mid = (a + b) / 2;
    if (tick > 0 && mid > 0 && ((a - b) / mid) * 10000 > wideBps) return b + tick;
    return a;
  }
  if (!(a > b) || !(a > 0)) return b;
  const mid = (a + b) / 2;
  if (tick > 0 && mid > 0 && ((a - b) / mid) * 10000 > wideBps) return a - tick;
  return b;
}

export function bookNotional(orders) {
  let n = 0;
  for (const o of orders || []) n += Math.abs(Number(o.price) || 0) * Math.abs(Number(o.size) || 0);
  return n;
}

export function feeMul(feeBps) {
  return 1 + Math.max(0, Number(feeBps) || 0) / 10000;
}

// free quote minus a cash reserve. Subtract resting buys only when the venue
// figure does not already exclude them (Coinbase available is already net).
export function cashBudget({ free = 0, restingCost = 0, equity = 0, halve = false, netOfHolds = false } = {}) {
  const reserve = Math.max((Number(equity) || 0) * 0.01, 0.1);
  const held = netOfHolds ? 0 : Math.max(0, Number(restingCost) || 0);
  let b = Math.max(0, (Number(free) || 0) - held - reserve);
  if (halve) b *= 0.5;
  return b;
}

function floorToLot(size, lot) {
  const d = Math.max(0, Number(lot) || 0);
  const pow = 10 ** d;
  return Math.floor((Number(size) || 0) * pow + 1e-9) / pow;
}

// Shrink a buy to the cash left. `curNotional` is the resting order we would cancel first.
// `same` means that order already matches: it stays, and the budget is unchanged.
export function takeBuyBudget(budgetLeft, { price = 0, wantSize = 0, curNotional = 0, feeBps = 0, minNotional = 0, minSize = 0, lot = 8, same = false, free = null } = {}) {
  const left = Math.max(0, Number(budgetLeft) || 0);
  const want = Number(wantSize) || 0;
  if (same) return { budgetLeft: left, size: want, send: false, skip: false, cost: 0 };
  const px = Number(price);
  const mul = feeMul(feeBps);
  const own = Math.max(0, Number(curNotional) || 0) * mul;
  let room = left + own;
  if (free != null) room = Math.min(room, Math.max(0, Number(free) || 0) + own);
  if (!(px > 0) || !(room > 0)) return { budgetLeft: left, size: 0, send: false, skip: true, cost: 0 };
  let sz = floorToLot(Math.min(want, room / (px * mul)), lot);
  const cost = sz * px * mul;
  const minN = Number(minNotional) || 0;
  const minS = Number(minSize) || 0;
  if (!(sz > 0) || sz + 1e-12 < minS || sz * px + 1e-12 < minN || cost > room + 1e-6) {
    return { budgetLeft: left, size: 0, send: false, skip: true, cost: 0 };
  }
  return { budgetLeft: room - cost, size: sz, send: true, skip: false, cost };
}

export function mlAfter(equity, usedMargin) {
  const e = Number(equity);
  const u = Number(usedMargin);
  if (!(e > 0) || !(u > 0)) return null;
  return (e / u) * 100;
}

// Extra opening notional that still leaves margin level at `resume`.
export function openingNotionalCap({ equity = 0, usedMargin = 0, lev = 1, resume = 350 } = {}) {
  const e = Number(equity);
  const used = Math.max(0, Number(usedMargin) || 0);
  const L = Math.max(1, Number(lev) || 1);
  const r = Number(resume) > 0 ? Number(resume) : 350;
  if (!(e > 0)) return 0;
  const room = e / (r / 100) - used;
  if (!(room > 0)) return 0;
  return room * L;
}

// Both opening sides consume margin until one fills. Scale them into the room.
export function fitOpeningPair({ equity = 0, usedMargin = 0, resume = 350, buy = {}, sell = {} } = {}) {
  const e = Number(equity);
  const r = (Number(resume) > 0 ? Number(resume) : 350) / 100;
  let room = e > 0 ? Math.max(0, e / r - Math.max(0, Number(usedMargin) || 0)) : 0;
  const bOpen = !!buy.opening;
  const sOpen = !!sell.opening;
  const bLev = Math.max(1, Number(buy.lev) || 1);
  const sLev = Math.max(1, Number(sell.lev) || 1);
  const bWant = Math.max(0, Number(buy.notional) || 0);
  const sWant = Math.max(0, Number(sell.notional) || 0);
  let buyN = bOpen ? 0 : bWant;
  let sellN = sOpen ? 0 : sWant;
  if (bOpen && sOpen) {
    const half = room / 2;
    buyN = Math.min(bWant, half * bLev);
    sellN = Math.min(sWant, half * sLev);
    let spare = room - (buyN / bLev + sellN / sLev);
    if (spare > 1e-12 && buyN + 1e-12 < bWant) {
      const add = Math.min(bWant - buyN, spare * bLev);
      buyN += add;
      spare -= add / bLev;
    }
    if (spare > 1e-12 && sellN + 1e-12 < sWant) {
      const add = Math.min(sWant - sellN, spare * sLev);
      sellN += add;
    }
  } else if (bOpen) {
    buyN = Math.min(bWant, room * bLev);
  } else if (sOpen) {
    sellN = Math.min(sWant, room * sLev);
  }
  const usedAdd = (bOpen ? buyN / bLev : 0) + (sOpen ? sellN / sLev : 0);
  return { buy: buyN, sell: sellN, usedAdd };
}

export function carryAllows({ holdMin = 0, bpsPerHour = 0, profitBps = 0 } = {}) {
  const cost = (Math.max(0, Number(holdMin) || 0) / 60) * Math.max(0, Number(bpsPerHour) || 0);
  return cost < Math.max(0, Number(profitBps) || 0) / 2;
}

// Expected hold × carry rate must stay under half the profit. Otherwise shrink, then skip.
export function notionalForCarry({ notional = 0, holdMin = 0, bpsPerHour = 0, profitBps = 0, minNotional = 0 } = {}) {
  const want = Math.max(0, Number(notional) || 0);
  const rate = Math.max(0, Number(bpsPerHour) || 0);
  if (!(want > 0)) return 0;
  if (!(rate > 0) || carryAllows({ holdMin, bpsPerHour: rate, profitBps })) return want;
  const limit = Math.max(0, Number(profitBps) || 0) / 2;
  const cost = (Math.max(0, Number(holdMin) || 0) / 60) * rate;
  if (!(cost > 0)) return want;
  const scaled = want * (limit / cost);
  const minN = Number(minNotional) || 0;
  if (scaled + 1e-9 < minN) return 0;
  return scaled;
}

// After max hold, the exit walks from entry+fee+profit to entry+fee+carry over 2h, then to the touch.
export function holdExitPx({ entry = 0, side = 'long', feeBps = 0, profitBps = 0, carryPerUnit = 0, ageMin = 0, maxHoldMin = 240, touch = 0 } = {}) {
  const e = Number(entry);
  if (!(e > 0)) return 0;
  const fee = Math.max(0, Number(feeBps) || 0) / 10000;
  const profit = Math.max(0, Number(profitBps) || 0) / 10000;
  const carry = Math.max(0, Number(carryPerUnit) || 0);
  const sign = side === 'short' || side === 'buy' ? -1 : 1;
  const profitPx = e * (1 + sign * (fee + profit));
  const bePx = e * (1 + sign * fee) + sign * carry;
  const age = Number(ageMin) || 0;
  const maxH = Number(maxHoldMin) > 0 ? Number(maxHoldMin) : 240;
  if (age <= maxH) return 0;
  const t = (age - maxH) / 120;
  if (t < 1) return profitPx + (bePx - profitPx) * Math.max(0, t);
  const touchPx = Number(touch);
  return touchPx > 0 ? touchPx : bePx;
}

// Mark change versus the mid at fill (longMark), plus drift already realized on closes.
export function inventoryMarkPnl(entry, pos) {
  if (!entry) return 0;
  const mid = Number(pos && (pos.mid || pos.mark) || 0);
  let pnl = Number(entry.realizedMark) || 0;
  if (!(mid > 0)) return pnl;
  const lq = Number(entry.longQty) || 0;
  const sq = Number(entry.shortQty) || 0;
  const haveL = Math.min(lq, pos && pos.long != null ? Number(pos.long) : lq);
  const haveS = Math.min(sq, pos && pos.short != null ? Number(pos.short) : sq);
  if (haveL > 0 && lq > 0) {
    const basis = Number(entry.longMark) > 0 ? entry.longMark / lq : entry.longCost / lq;
    pnl += (mid - basis) * haveL;
  }
  if (haveS > 0 && sq > 0) {
    const basis = Number(entry.shortMark) > 0 ? entry.shortMark / sq : entry.shortCost / sq;
    pnl += (basis - mid) * haveS;
  }
  return pnl;
}

export function fillScore({ tradesPerHour = 0, range = 0, needRange = 0 } = {}) {
  const rng = Number(range) || 0;
  const need = Number(needRange) || 0;
  if (rng + 1e-12 < need) return 0;
  return Math.max(0, Number(tradesPerHour) || 0) * rng;
}

// Post-only ask walks from the best ask toward one tick above the bid over windowMs.
export function unwindAsk({ bid = 0, ask = 0, tick = 0, ageMs = 0, windowMs = 2 * 3600 * 1000 } = {}) {
  const a = Number(ask);
  const b = Number(bid);
  if (!(a > 0)) return 0;
  const tickN = Number(tick) > 0 ? Number(tick) : 0;
  const dest = b > 0 ? b + tickN : a;
  const win = Number(windowMs) > 0 ? Number(windowMs) : 2 * 3600 * 1000;
  const t = Math.max(0, Math.min(1, (Number(ageMs) || 0) / win));
  let px = a + (dest - a) * t;
  if (b > 0 && px <= b) px = dest > b ? dest : b + tickN;
  return px;
}

export function sentHalfBps(mid, bidPx, askPx) {
  const m = Number(mid);
  if (!(m > 0)) return 0;
  let h = 0;
  if (Number(bidPx) > 0) h = Math.max(h, (m - Number(bidPx)) / m * 10000);
  if (Number(askPx) > 0) h = Math.max(h, (Number(askPx) - m) / m * 10000);
  return Math.round(h);
}

// half = max(fee + profit, k × sigma, half the touch). Never under the fee floor.
export function adaptiveHalf({ feeBps = 0, profitBps = 0, sigma = 0, k = 1.5, touchSpreadBps = 0, maxHalfBps = 200 } = {}) {
  const floor = Math.max(minHalfBps(feeBps, profitBps), 1);
  const vol = Math.max(0, Number(k) || 0) * Math.max(0, Number(sigma) || 0) * 10000;
  const touch = 0.5 * Math.max(0, Number(touchSpreadBps) || 0);
  let src = 'floor';
  let bps = floor;
  if (vol > bps + 1e-9) { bps = vol; src = 'vol'; }
  if (touch > bps + 1e-9) { bps = touch; src = 'touch'; }
  const hi = Math.max(floor, Number(maxHalfBps) > 0 ? Number(maxHalfBps) : bps);
  if (bps > hi) bps = hi;
  if (bps + 1e-9 < floor) { bps = floor; src = 'floor'; }
  return { half: bps / 10000, bps, src };
}

// Notional whose forced exit (round-trip fee + a sigma move over the hold) stays inside maxLossPct of equity.
export function exitLossNotional({ equity = 0, feeBps = 0, sigma = 0, holdMin = 240, maxLossPct = 0.015 } = {}) {
  const e = Number(equity);
  if (!(e > 0)) return 0;
  const fee = Math.max(0, Number(feeBps) || 0) / 10000;
  const move = Math.max(0, Number(sigma) || 0) * Math.sqrt(Math.max(1, Number(holdMin) || 1) / 15);
  const lossFrac = 2 * fee + move;
  const cap = Math.max(0, Number(maxLossPct) || 0);
  if (!(lossFrac > 0)) return e * cap;
  return (e * cap) / lossFrac;
}

// From 75% of the hold cap, walk the exit from entry+fee+profit toward breakeven.
// After the cap, step a quarter-spread toward the touch every 15 minutes. 0 means "keep the v2 floor".
export function gradualHoldExit({ entry = 0, side = 'long', feeBps = 0, profitBps = 0, carryPerUnit = 0, ageMin = 0, maxHoldMin = 240, touch = 0, halfBps = 26 } = {}) {
  const e = Number(entry);
  if (!(e > 0)) return 0;
  const fee = Math.max(0, Number(feeBps) || 0) / 10000;
  const profit = Math.max(0, Number(profitBps) || 0) / 10000;
  const carry = Math.max(0, Number(carryPerUnit) || 0);
  const sign = side === 'short' || side === 'buy' ? -1 : 1;
  const profitPx = e * (1 + sign * (fee + profit));
  const bePx = e * (1 + sign * fee) + sign * carry;
  const age = Number(ageMin) || 0;
  const maxH = Number(maxHoldMin) > 0 ? Number(maxHoldMin) : 240;
  if (age + 1e-9 < 0.75 * maxH) return 0;
  if (age < maxH) {
    const t = (age - 0.75 * maxH) / (0.25 * maxH);
    return profitPx + (bePx - profitPx) * Math.max(0, Math.min(1, t));
  }
  const touchPx = Number(touch) > 0 ? Number(touch) : bePx;
  const steps = Math.floor((age - maxH) / 15);
  const step = Math.abs(e) * (Math.max(1, Number(halfBps) || 26) / 10000) * 0.25;
  const dir = touchPx >= bePx ? 1 : -1;
  let px = bePx + dir * step * Math.max(0, steps);
  if (dir > 0) px = Math.min(touchPx, Math.max(bePx, px));
  else px = Math.max(touchPx, Math.min(bePx, px));
  return px;
}

export function holdingClass({ qty = 0, mid = 0, minNotional = 1, minSize = 0 } = {}) {
  const q = Number(qty) || 0;
  const m = Number(mid) || 0;
  if (!(q > 0) || !(m > 0)) return 'dust';
  if (q + 1e-12 < (Number(minSize) || 0)) return 'dust';
  if (q * m + 1e-12 < Math.max(0, Number(minNotional) || 0)) return 'dust';
  return 'inventory';
}

// Opening half must pay the fee, the buffer, the profit, and a positive round trip.
export function openingMinHalfBps({ feeBps = 0, bufferBps = 6, profitBps = 10, minEdgeBps = 8, minHalfBps = 0 } = {}) {
  const fee = Math.max(0, Number(feeBps) || 0);
  const byBuffer = fee + Math.max(0, Number(bufferBps) || 0) + Math.max(0, Number(profitBps) || 0);
  const byEdge = fee + Math.max(0, Number(minEdgeBps) || 0) / 2;
  return Math.max(byBuffer, byEdge, Number(minHalfBps) || 0, 1);
}

// Long exit sits at or above this. Short exit sits at or below it.
export function costFloorPx({ entry = 0, side = 'long', feeBps = 0, profitBps = 0 } = {}) {
  const e = Number(entry);
  if (!(e > 0)) return 0;
  const pad = (Math.max(0, Number(feeBps) || 0) + Math.max(0, Number(profitBps) || 0)) / 10000;
  const sign = side === 'short' || side === 'buy' ? -1 : 1;
  return e * (1 + sign * pad);
}

export function posEffectOf({ longQty = 0, shortQty = 0, side = 'buy', size = 0 } = {}) {
  const sz = Math.max(0, Number(size) || 0);
  const buy = String(side || '').toLowerCase() === 'buy';
  const long = Math.max(0, Number(longQty) || 0);
  const short = Math.max(0, Number(shortQty) || 0);
  if (!(sz > 0)) return 'open';
  const have = buy ? short : long;
  const same = buy ? long : short;
  if (!(have > 1e-12) && !(same > 1e-12)) return 'open';
  if (!(have > 1e-12)) return 'add';
  if (sz + 1e-8 < have) return 'reduce';
  if (Math.abs(sz - have) <= Math.max(1e-8, have * 1e-6)) return 'close';
  return 'flip';
}

export function quoteCapture({ side = 'buy', price = 0, size = 0, mid = 0 } = {}) {
  const px = Number(price);
  const sz = Number(size);
  const m = Number(mid);
  if (!(px > 0) || !(sz > 0) || !(m > 0)) return null;
  return (String(side || '').toLowerCase() === 'buy' ? m - px : px - m) * sz;
}

// A tag means the exit may cross the cost floor. Session-loss is not one of them.
export function riskAllowsLoss({ ml = null, cut = 200, adverseFrac = 0, sigmaMove = 0, stopSigma = 3, stopPct = 0.03, ageMin = 0, maxHoldMin = 240, haltKind = '' } = {}) {
  if (ml != null && Number(ml) > 0 && Number(ml) < Number(cut)) return 'margin';
  const adv = Math.max(0, Number(adverseFrac) || 0);
  const need = Math.max(0, Number(stopSigma) || 0) * Math.max(0, Number(sigmaMove) || 0);
  if ((need > 0 && adv + 1e-12 >= need) || (Number(stopPct) > 0 && adv + 1e-12 >= Number(stopPct))) return 'stop';
  const maxH = Number(maxHoldMin) > 0 ? Number(maxHoldMin) : 240;
  if ((Number(ageMin) || 0) + 1e-9 >= 2 * maxH) return 'hold';
  if (haltKind === 'day-loss' || haltKind === 'margin-halt') return 'halt';
  return '';
}

export function stepToward({ from = 0, to = 0, halfBps = 26, steps = 0, entry = 0 } = {}) {
  const a = Number(from);
  const b = Number(to);
  if (!(a > 0)) return b > 0 ? b : 0;
  if (!(b > 0)) return a;
  const step = Math.abs(Number(entry) > 0 ? Number(entry) : a) * (Math.max(1, Number(halfBps) || 26) / 10000) * 0.25;
  const n = Math.max(0, Math.floor(Number(steps) || 0));
  const dir = b >= a ? 1 : -1;
  let px = a + dir * step * n;
  if (dir > 0) px = Math.min(b, px);
  else px = Math.max(b, px);
  return px;
}

// A reduce below the venue minimum rounds up only when that stays inside the position.
export function roundUpReduce({ size = 0, minSize = 0, posQty = 0 } = {}) {
  const sz = Math.max(0, Number(size) || 0);
  const minS = Math.max(0, Number(minSize) || 0);
  const pos = Math.max(0, Number(posQty) || 0);
  if (!(sz > 0)) return { size: 0, dust: true };
  if (!(minS > 0) || sz + 1e-12 >= minS) return { size: sz, dust: false };
  if (minS <= pos + 1e-12) return { size: minS, dust: false };
  return { size: 0, dust: true };
}

// Touch spread a maker must see before the round trip clears fees plus the minimum edge.
export function minBookSpreadBps({ feeBps = 0, minEdgeBps = 8 } = {}) {
  return 2 * Math.max(0, Number(feeBps) || 0) + Math.max(0, Number(minEdgeBps) || 0);
}

// Rank by net edge, not by how tight the book is. Volume is a weight, not the sort.
export function rankByNetEdge(rows, opts = {}) {
  const fee = Math.max(0, Number(opts.feeBps) || 0);
  const minEdge = Math.max(0, Number(opts.minEdgeBps) || 0);
  const minVol = Math.max(0, Number(opts.minVol) || 0);
  const maxSpread = Number(opts.maxSpreadBps) > 0 ? Number(opts.maxSpreadBps) : Infinity;
  const target = Math.max(0, Number(opts.targetVol) || 0);
  const evalN = Math.max(1, Number(opts.evalN) || 40);
  const maxPairs = Math.max(0, Number(opts.maxPairs) || 0);
  const ordered = [...(rows || [])].sort((a, b) => (Number(b.vol24) || 0) - (Number(a.vol24) || 0) || String(a.symbol || '').localeCompare(String(b.symbol || '')));
  const evald = ordered.slice(0, evalN);
  const rejected = { feeSpread: 0, vol: 0, tick: 0, wide: 0 };
  const feeSpread = [];
  const ok = [];
  let best = null;
  for (const row of evald) {
    const spread = Number(row.spreadBps) || 0;
    const edge = spread - 2 * fee;
    const vol = Number(row.vol24) || 0;
    if (!best || edge > best.edge) best = { symbol: row.symbol, edge };
    const tickBps = Number(row.tickBps) || 0;
    if (tickBps > 10) { rejected.tick += 1; continue; }
    if (vol + 1e-9 < minVol) { rejected.vol += 1; continue; }
    if (spread > maxSpread) { rejected.wide += 1; continue; }
    if (edge + 1e-9 < minEdge) { rejected.feeSpread += 1; feeSpread.push(row.symbol); continue; }
    const volW = target > 0 ? Math.min(1, vol / target) : 1;
    const tie = (Number(row.sigma) || 0) + tickBps;
    ok.push({ ...row, edge, score: edge * volW, tie });
  }
  ok.sort((a, b) => b.score - a.score || a.tie - b.tie || String(a.symbol).localeCompare(String(b.symbol)));
  return {
    picked: maxPairs > 0 ? ok.slice(0, maxPairs) : ok,
    rejected, feeSpread, best, evaluated: evald.length,
  };
}

export function haltPhase({ halted = '', since = 0, now = 0, holdMs = 6 * 3600 * 1000, maxMs = 24 * 3600 * 1000 } = {}) {
  if (halted !== 'session-loss') return '';
  const start = since == null || since === '' ? Number(now) : Number(since);
  const age = Math.max(0, Number(now) - (Number.isFinite(start) ? start : Number(now)));
  if (age + 1e-9 >= Number(maxMs)) return 'C';
  if (age + 1e-9 >= Number(holdMs)) return 'B';
  return 'A';
}

// Lowest long exit (highest short cover) once a session-loss halt is allowed to give ground.
export function haltExitBound({ cost = 0, side = 'long', maxLossPct = 0.015, equity = 0, qty = 0, haltLossUsed = 0 } = {}) {
  const c = Number(cost);
  if (!(c > 0)) return 0;
  const short = side === 'short' || side === 'buy';
  const cap = Math.max(0, Number(maxLossPct) || 0);
  const pctBound = short ? c * (1 + cap) : c * (1 - cap);
  const q = Number(qty) || 0;
  const eq = Number(equity) || 0;
  if (!(q > 0) || !(eq > 0)) return pctBound;
  const room = Math.max(0, eq * 0.01 - Math.max(0, Number(haltLossUsed) || 0));
  const eqBound = short ? c + room / q : c - room / q;
  return short ? Math.min(pctBound, eqBound) : Math.max(pctBound, eqBound);
}

// Phase B: step a quarter-spread toward the touch, never through the loss bound.
export function haltTimeoutPx({ cost = 0, side = 'long', touch = 0, halfBps = 26, steps = 0, maxLossPct = 0.015, equity = 0, qty = 0, haltLossUsed = 0 } = {}) {
  const c = Number(cost);
  if (!(c > 0)) return 0;
  const short = side === 'short' || side === 'buy';
  const bound = haltExitBound({ cost: c, side, maxLossPct, equity, qty, haltLossUsed });
  const touchPx = Number(touch) || 0;
  const dest = short
    ? (touchPx > 0 ? Math.min(Math.max(touchPx, c), bound) : bound)
    : (touchPx > 0 ? Math.max(Math.min(touchPx, c), bound) : bound);
  return stepToward({ from: c, to: dest, halfBps, steps, entry: c });
}

function snapOpen(px, inc, side) {
  const tick = Number(inc) > 0 ? Number(inc) : 0;
  if (!(tick > 0)) return px;
  return side === 'buy' ? Math.floor(px / tick + 1e-8) * tick : Math.ceil(px / tick - 1e-8) * tick;
}

// why is ok, max-dist, below-need, or no-mid. half is the half that would have been sent.
export function widenOpenDecision({ px = 0, side = 'buy', mid = 0, needBps = 0, touch = 0, otherTouch = 0, maxDistBps = 150, inc = 0, spreadMedBps = 0 } = {}) {
  const m = Number(mid);
  const need = Math.max(0, Number(needBps) || 0);
  const capBase = Math.max(0, Number(maxDistBps) || 0);
  if (!(m > 0)) return { px: 0, why: 'no-mid', need, distTouch: 0, cap: capBase, half: 0, spreadMed: 0 };
  const buy = String(side) !== 'sell';
  const raw = buy ? m * (1 - need / 10000) : m * (1 + need / 10000);
  let next = buy ? Math.min(Number(px) > 0 ? Number(px) : raw, raw) : Math.max(Number(px) > 0 ? Number(px) : raw, raw);
  next = snapOpen(next, inc, buy ? 'buy' : 'sell');
  if (buy && !(next < m)) next = snapOpen(raw, inc, 'buy');
  if (!buy && !(next > m)) next = snapOpen(raw, inc, 'sell');
  if (!(next > 0)) return { px: 0, why: 'no-mid', need, distTouch: 0, cap: capBase, half: 0, spreadMed: 0 };
  const half = Math.abs(next - m) / m * 10000;
  const bid = buy ? Number(touch) || 0 : Number(otherTouch) || 0;
  const ask = buy ? Number(otherTouch) || 0 : Number(touch) || 0;
  const distTouch = Number(touch) > 0 ? Math.abs(next - Number(touch)) / m * 10000 : 0;
  const touchSpread = bid > 0 && ask > bid ? (ask - bid) / m * 10000 : 0;
  const spreadMed = Number(spreadMedBps) > 0 ? Number(spreadMedBps) : touchSpread;
  const wide = need > 0 && touchSpread > 2 * need;
  const cap = Math.max(capBase, spreadMed / 2 + need);
  const measured = wide ? half : distTouch;
  if (measured > cap + 1e-6) {
    const srcTouch = Number(touch) > 0 ? Number(touch) : m;
    let clamped = buy
      ? snapOpen(srcTouch * (1 - cap / 10000), inc, 'buy')
      : snapOpen(srcTouch * (1 + cap / 10000), inc, 'sell');
    if (buy && clamped > m) clamped = snapOpen(m * (1 - Math.min(cap, 9999) / 10000), inc, 'buy');
    if (!buy && clamped < m) clamped = snapOpen(m * (1 + cap / 10000), inc, 'sell');
    const cross = buy ? (ask > 0 && clamped >= ask - 1e-12) : (bid > 0 && clamped <= bid + 1e-12);
    const halfC = Math.abs(clamped - m) / m * 10000;
    const distC = Number(touch) > 0 ? Math.abs(clamped - Number(touch)) / m * 10000 : halfC;
    if (cross || !(clamped > 0) || halfC + 0.5 < need) {
      return { px: 0, why: 'max-dist', need, distTouch, cap, half, spreadMed, fromBps: measured };
    }
    return { px: clamped, why: 'clamped', need, distTouch: distC, cap, half: halfC, spreadMed, fromBps: measured };
  }
  if (half + 0.5 < need) return { px: 0, why: 'below-need', need, distTouch, cap, half, spreadMed };
  return { px: next, why: 'ok', need, distTouch, cap, half, spreadMed };
}

export function openGateWhy(decision) {
  if (!decision || decision.why === 'ok') return '';
  const need = Math.round(Number(decision.need) || 0);
  if (decision.why === 'max-dist') {
    const med = Number(decision.spreadMed) > 0 ? ' spread_med=' + Math.round(Number(decision.spreadMed)) : '';
    return 'max-dist need=' + need + ' dist_touch=' + Math.round(Number(decision.distTouch) || 0) + ' cap=' + Math.round(Number(decision.cap) || 0) + med;
  }
  if (decision.why === 'below-need') {
    const half = Number(decision.half) || 0;
    if (!(half + 0.5 < Number(decision.need))) return '';
    return 'fee-edge half=' + Math.round(half) + ' need=' + need;
  }
  if (decision.why === 'no-mid') return 'no-mid';
  if (decision.why === 'clamped') return '';
  return '';
}

// A last-fill anchor dies of age, of a move bigger than the quote needs, or of a flat book.
export function anchorActive({
  fill = 0, mid = 0, sigma = 0, ageMin = 0, posQty = 0, minQty = 0, minNotional = 1,
  ttlH = 4, sigmaK = 3, needBps = 0, flatExpire = true, warming = false,
} = {}) {
  const f = Number(fill) || 0;
  const m = Number(mid) || 0;
  const age = Math.max(0, Number(ageMin) || 0);
  const ageH = age / 60;
  const moveBps = f > 0 && m > 0 ? Math.abs(m - f) / f * 10000 : 0;
  if (!(f > 0)) return { active: false, reason: 'none', ageH, moveBps, thresh: 0 };
  if (ageH + 1e-9 >= Math.max(0, Number(ttlH) || 4)) return { active: false, reason: 'ttl', ageH, moveBps, thresh: 0 };
  const need = Math.max(0, Number(needBps) || 0);
  const sig = Number(sigma) || 0;
  const thresh = (warming || !(sig > 0))
    ? need
    : Math.max(need, (Number(sigmaK) || 3) * sig * Math.sqrt(age) * 10000);
  if (m > 0 && thresh > 0 && moveBps + 1e-9 >= thresh) return { active: false, reason: 'move', ageH, moveBps, thresh };
  if (flatExpire && !positionAboveMin({ qty: posQty, mid: m || 1, minNotional, minSize: minQty })) {
    return { active: false, reason: 'flat', ageH, moveBps, thresh };
  }
  return { active: true, reason: '', ageH, moveBps, thresh };
}

// The anchor may widen a quote only up to the distance cap. It never pins the quote off the book.
export function followMidQuote({
  px = 0, side = 'buy', mid = 0, touch = 0, anchorPx = 0, anchorOn = false, capBps = 150,
} = {}) {
  const buy = String(side) !== 'sell';
  let next = Number(px) || 0;
  const t = Number(touch) || 0;
  const cap = Math.max(0, Number(capBps) || 0);
  const rawAnchor = anchorOn ? Number(anchorPx) || 0 : 0;
  if (!(rawAnchor > 0)) return { px: next, effAnchor: 0 };
  next = buy ? Math.min(next > 0 ? next : rawAnchor, rawAnchor) : Math.max(next > 0 ? next : rawAnchor, rawAnchor);
  const limit = t > 0 && cap > 0 ? (buy ? t * (1 - cap / 10000) : t * (1 + cap / 10000)) : 0;
  if (limit > 0 && next > 0) {
    if (buy && next + 1e-12 < limit) next = limit;
    if (!buy && next - 1e-12 > limit) next = limit;
  }
  const effAnchor = limit > 0
    ? (buy ? Math.max(rawAnchor, limit) : Math.min(rawAnchor, limit))
    : rawAnchor;
  return { px: next, effAnchor };
}

// A resting quote already inside the last 2bp of the cap stays put.
export function capHysteresis({ restingPx = 0, targetPx = 0, capBps = 150, mid = 0, touch = 0, bandBps = 2 } = {}) {
  const rest = Number(restingPx) || 0;
  const tgt = Number(targetPx) || 0;
  const m = Number(mid) || 0;
  if (!(rest > 0) || !(tgt > 0) || !(m > 0)) return false;
  if (Math.abs(rest - tgt) / tgt > 0.0015 + 1e-12) return false;
  const cap = Number(capBps) || 0;
  const ref = Number(touch) > 0 ? Number(touch) : m;
  const dist = Math.abs(rest - ref) / m * 10000;
  return dist + 1e-9 >= cap - Math.max(0, Number(bandBps) || 0) && dist <= cap + 1e-6;
}

// One exit price. A park or release step outranks a stale dust floor.
export function exitAskPx({ releasePx = 0, parkPx = 0, touch = 0, lossBound = 0, costFloor = 0, dustFloor = 0 } = {}) {
  const rel = Number(releasePx) || 0;
  const park = Number(parkPx) || 0;
  const t = Number(touch) || 0;
  const bound = Number(lossBound) || 0;
  if (rel > 0 || park > 0) {
    const stepped = rel > 0 && park > 0 ? Math.min(rel, park) : (rel || park);
    return Math.max(bound, t, stepped);
  }
  return Math.max(Number(costFloor) || 0, Number(dustFloor) || 0, t);
}

export function sentHalfFromPx({ mid = 0, px = 0 } = {}) {
  const m = Number(mid) || 0;
  const p = Number(px) || 0;
  if (!(m > 0) || !(p > 0)) return 0;
  return Math.abs(p - m) / m * 10000;
}

// An armed dust flag does not survive once the holding clears the venue minimum.
export function migrateDustArmed(armed, positions) {
  const next = { ...(armed || {}) };
  for (const sym of Object.keys(next)) {
    const p = (positions && positions[sym]) || {};
    const qty = Math.abs(Number(p.long || p.qty || 0) - Number(p.short || 0));
    const mid = Number(p.mid) || 0;
    if (positionAboveMin({ qty, mid, minNotional: Number(p.quoteMin || p.minNotional || 1), minSize: Number(p.minSize || p.baseMin || 0) })) {
      delete next[sym];
    }
  }
  return next;
}

export function scanTradeable({ expEdge = 0, minNet = 8 } = {}) {
  return Number(expEdge) + 1e-9 >= Number(minNet);
}

export function unexplainedJump({ prev = 0, next = 0, quiet = true } = {}) {
  if (!quiet) return 0;
  const p = Number(prev) || 0;
  const n = Number(next) || 0;
  if (!(p > 0)) return 0;
  const jump = n - p;
  if (Math.abs(jump) > Math.max(Math.abs(p) * 0.05, 1)) return jump;
  return 0;
}

export function dustTopupUsd({ dustUsd = 0, venueMin = 1, bufferMul = 1 } = {}) {
  const mul = Math.max(1, Number(bufferMul) || 1);
  return Math.max(0, (Number(venueMin) || 0) * mul - Math.max(0, Number(dustUsd) || 0));
}

export function bookSlots({ budget = 0, maxPairs = 1, venueMin = 1 } = {}) {
  const floor = Math.max(0.01, (Number(venueMin) || 1) * 1.2);
  const n = Math.floor(Math.max(0, Number(budget) || 0) / floor);
  return Math.max(0, Math.min(Math.max(0, Number(maxPairs) || 0), n));
}

// Per-slot share of the cash budget. A CLIP_MAX under that share cannot hit the book target,
// so it only binds when it is wider than the venue minimum.
export function openClipUsd({ budget = 0, slots = 1, clipMax = 0, venueMin = 1 } = {}) {
  const n = Math.max(1, Number(slots) || 1);
  const share = Math.max(0, Number(budget) || 0) / n;
  const venueFloor = Math.max(Number(venueMin) || 0, (Number(venueMin) || 0) * 1.2);
  if (share + 1e-9 < Math.max(Number(venueMin) || 0, venueFloor)) return 0;
  const cap = Number(clipMax) || 0;
  if (cap > venueFloor) return Math.min(share, cap);
  return share;
}

export function tradableBookTarget({
  equity = 0, dust = 0, reserve = 0, frac = 0.9, askCover = 0,
  restingAsks = null, restingBids = null, restingOrders = null,
  maxDistBps = 150, free = null, share = 0,
} = {}) {
  const res = Math.max(0, Number(reserve) || 0);
  const base = Math.max(0, (Number(equity) || 0) - (Number(dust) || 0) - res);
  const target = Math.max(0, Number(frac) || 0) * base;
  let cover = 0;
  let parkedUsd = 0;
  if (Array.isArray(restingOrders)) {
    const cap = Math.max(0, Number(maxDistBps) || 0);
    for (const o of restingOrders) {
      const usd = Math.max(0, Number(o && o.usd) || 0);
      const px = Number(o && o.px) || 0;
      const touch = Number(o && o.touch) || 0;
      const mid = Number(o && o.mid) > 0 ? Number(o.mid) : 0;
      const dist = mid > 0 && px > 0 && touch > 0 ? Math.abs(px - touch) / mid * 10000 : Infinity;
      if (dist <= cap + 1e-6) cover += usd;
      else parkedUsd += usd;
    }
  } else {
    const useResting = restingAsks != null || restingBids != null;
    const asks = useResting ? Math.max(0, Number(restingAsks) || 0) : Math.max(0, Number(askCover) || 0);
    const bids = useResting ? Math.max(0, Number(restingBids) || 0) : 0;
    cover = asks + bids;
  }
  const bidRoom = Math.max(0, target - cover);
  let budget = bidRoom;
  if (free != null) {
    const spend = Math.max(0, Number(free) - res);
    const floor = Math.min(spend, Math.max(0, Number(share) || 0) * base);
    budget = Math.max(Math.min(bidRoom, spend), floor);
    if (budget > spend) budget = spend;
  }
  return { target, bidRoom, base, cover, parkedUsd, budget };
}

// Missing price does not count as flat. A known price under the venue minimum does.
export function positionAboveMin({ qty = 0, mid = 0, minNotional = 1, minSize = 0 } = {}) {
  const q = Math.abs(Number(qty) || 0);
  if (!(q > 0)) return false;
  if ((Number(minSize) || 0) > 0 && q + 1e-12 < Number(minSize)) return false;
  const m = Number(mid) || 0;
  if (!(m > 0)) return true;
  return q * m + 1e-12 >= Math.max(0, Number(minNotional) || 0);
}

// Round trip is both fees plus the minimum edge. One fee is not a close.
export function roundTripPadBps({ feeBps = 0, minEdgeBps = 8 } = {}) {
  return 2 * Math.max(0, Number(feeBps) || 0) + Math.max(0, Number(minEdgeBps) || 0);
}

function snapAway(px, tick, dir) {
  const t = Number(tick) > 0 ? Number(tick) : 0;
  if (!(t > 0) || !(Number(px) > 0)) return Number(px) || 0;
  if (dir > 0) return Math.ceil(Number(px) / t - 1e-12) * t;
  return Math.floor(Number(px) / t + 1e-12) * t;
}

// Long close ask is at least this. Short close bid is at most this. Rounded away from entry.
export function roundTripFloorPx({ entry = 0, side = 'long', feeBps = 0, minEdgeBps = 8, tick = 0 } = {}) {
  const e = Number(entry);
  if (!(e > 0)) return 0;
  const pad = roundTripPadBps({ feeBps, minEdgeBps }) / 10000;
  const short = side === 'short' || side === 'buy';
  const raw = short ? e * (1 - pad) : e * (1 + pad);
  return snapAway(raw, tick, short ? -1 : 1);
}

// After a fill, the opposite order cannot sit tighter than fill ± the same pad.
export function oppositeFloorPx({ fillPx = 0, side = 'buy', feeBps = 0, minEdgeBps = 8, tick = 0 } = {}) {
  const f = Number(fillPx);
  if (!(f > 0)) return 0;
  const pad = roundTripPadBps({ feeBps, minEdgeBps }) / 10000;
  const buy = String(side || '').toLowerCase() === 'buy';
  const raw = buy ? f * (1 + pad) : f * (1 - pad);
  return snapAway(raw, tick, buy ? 1 : -1);
}

const RISK_EXEMPT = new Set(['halt-delever', 'halt-cap', 'day-kill', 'lifetime-rail', 'liq']);

export function riskExempt(tag) {
  return RISK_EXEMPT.has(String(tag || ''));
}

// A close (or a requote) inside the round-trip floor is not sent unless the tag is a defined risk exit.
export function edgeGate({ px = 0, floor = 0, side = 'sell', risk = '' } = {}) {
  if (riskExempt(risk)) return { ok: true, why: '' };
  const p = Number(px);
  const f = Number(floor);
  if (!(p > 0) || !(f > 0)) return { ok: true, why: '' };
  const sell = String(side || '') !== 'buy';
  const through = sell ? p + 1e-12 < f : p - 1e-12 > f;
  if (!through) return { ok: true, why: '' };
  return { ok: false, why: 'edge need=' + f + ' have=' + p };
}

// Opening bid after the anchor. An expired anchor leaves the model price.
export function buildOpenBid({
  modelBid = 0, mid = 0, touch = 0, anchorPx = 0, anchorOn = false, capBps = 150, costShort = 0,
} = {}) {
  const followed = followMidQuote({
    px: modelBid, side: 'buy', mid, touch, anchorPx, anchorOn, capBps,
  });
  const floors = [Number(costShort) || 0, Number(followed.effAnchor) || 0].filter((n) => n > 0);
  const floor = floors.length ? Math.min(...floors) : 0;
  const gate = edgeGate({ px: followed.px, floor, side: 'buy' });
  return { bidPx: followed.px, effAnchor: followed.effAnchor, floor, ok: gate.ok, why: gate.why };
}

// (exit − entry) × qty − both fees. Short profits when exit is below entry.
export function roundTripNet({ entry = 0, exit = 0, qty = 0, feeBps = 0, side = 'long' } = {}) {
  const e = Number(entry);
  const x = Number(exit);
  const q = Math.abs(Number(qty) || 0);
  if (!(e > 0) || !(x > 0) || !(q > 0)) return 0;
  const short = side === 'short' || side === 'buy';
  const gross = short ? (e - x) * q : (x - e) * q;
  const fees = (e + x) * q * (Math.max(0, Number(feeBps) || 0) / 10000);
  return gross - fees;
}

export function pairCooldownMs({ losses24h = 0, losing = false, cooldownMin = 60 } = {}) {
  if (!(losing || Number(losses24h) >= 2)) return 0;
  if (Number(losses24h) >= 2) return 6 * 3600 * 1000;
  return Math.max(0, Number(cooldownMin) || 60) * 60 * 1000;
}

export function churnSignal({ fills = 0, fees = 0, capture = 0, minFills = 6 } = {}) {
  if ((Number(fills) || 0) + 1e-9 < (Number(minFills) || 6)) return false;
  return (Number(fees) || 0) - (Number(capture) || 0) > 0;
}

export function lifetimePct({ equity = 0, baseline = 0 } = {}) {
  const b = Number(baseline);
  if (!(b > 0)) return 0;
  return ((Number(equity) || 0) - b) / b;
}

export function lifetimeHalt({ equity = 0, baseline = 0, ddPct = 0.25 } = {}) {
  const b = Number(baseline);
  if (!(b > 0)) return false;
  return lifetimePct({ equity, baseline: b }) <= -Math.abs(Number(ddPct) || 0.25) + 1e-12;
}

export function lifeText({ equity = 0, baseline = 0 } = {}) {
  const b = Number(baseline) || 0;
  const e = Number(equity) || 0;
  const p = lifetimePct({ equity: e, baseline: b }) * 100;
  return 'life=$' + e.toFixed(2) + ' vs $' + b.toFixed(2) + ' (' + (p >= 0 ? '+' : '') + p.toFixed(1) + '%)';
}

export function resetAllowed({ resets = [], now = 0, max = 1, windowMs = 24 * 3600 * 1000 } = {}) {
  const t = Number(now) || 0;
  const recent = (resets || []).filter((x) => t - Number(x) < Number(windowMs));
  return recent.length < Math.max(0, Number(max) || 0);
}

export function leverageNotch({ step = 0, elapsedMs = 0, positive = false, lost = false, maxLev = 5, stepMs = 2 * 3600 * 1000, notches = null, idleMs = 0, fills = null, idleStepMs = 6 * 3600 * 1000, repeatIdle = false } = {}) {
  const cap = Math.max(2, Number(maxLev) || 5);
  const ladder = (notches && notches.length ? notches : [2, 3, 5, cap]).map((n) => Math.min(cap, Number(n) || 2));
  if (ladder[ladder.length - 1] < cap) ladder.push(cap);
  let i = Math.max(0, Math.min(ladder.length - 1, Math.floor(Number(step) || 0)));
  if (lost) return { step: i, lev: ladder[i], advanced: false };
  if (positive && Number(elapsedMs) + 1e-9 >= Number(stepMs) && i + 1 < ladder.length) {
    i += 1;
    return { step: i, lev: ladder[i], advanced: true };
  }
  // v15: one notch per idle window, up to the venue cap, as long as no new loss reset the clock.
  if (repeatIdle && Number(idleMs) + 1e-9 >= Number(idleStepMs) && i + 1 < ladder.length) {
    i += 1;
    return { step: i, lev: ladder[i], advanced: true, idle: true };
  }
  // One notch after 6h with no fills and no loss. A later idle hour does not climb again.
  if (fills != null && Number(fills) === 0 && i === 0 && i + 1 < ladder.length && Number(idleMs) + 1e-9 >= Number(idleStepMs)) {
    i += 1;
    return { step: i, lev: ladder[i], advanced: true, idle: true };
  }
  return { step: i, lev: ladder[i], advanced: false };
}

// Expected half is the wider of the touch and k × σ over the hold. Quoting past the touch is allowed.
export function expectedEdgeRow(row, opts = {}) {
  const fee = Math.max(0, Number(opts.feeBps) || 0);
  const minEdge = Math.max(0, Number(opts.minEdgeBps) || 0);
  const k = Number(opts.k) > 0 ? Number(opts.k) : 1.5;
  const tau = Number(opts.tauMin) > 0 ? Number(opts.tauMin) : 15;
  const kappa = Number(opts.kappa) > 0 ? Number(opts.kappa) : 1.5;
  const quotedHalf = Math.max(0, Number(row && row.spreadBps) || 0) / 2;
  const sig = Math.max(0, Number(row && row.sigma) || 0);
  const horizonBps = sig * Math.sqrt(tau) * 10000;
  const need = roundTripPadBps({ feeBps: fee, minEdgeBps: minEdge });
  const expHalf = Math.max(quotedHalf, k * horizonBps, need);
  const extra = Math.max(0, expHalf - quotedHalf);
  const fillp = Math.exp(-kappa * extra / 100);
  const rowAdverse = Math.max(0, Number(row && row.adverseBps) || 0);
  const expEdge = fillp * (2 * expHalf - 2 * fee - rowAdverse * 0.5);
  const minNet = opts.scanMinNetBps != null
    ? Math.max(0, Number(opts.scanMinNetBps) || 0)
    : Math.max(0, Number(opts.minEdgeBps) || 0);
  const tradeable = expEdge + 1e-9 >= minNet;
  return { expHalf, need, fillp, expEdge, tradeable, quotedHalf, minNet };
}

export function rankByExpectedEdge(rows, opts = {}) {
  const minVol = Math.max(0, Number(opts.minVol) || 0);
  const maxSpread = Number(opts.maxSpreadBps) > 0 ? Number(opts.maxSpreadBps) : Infinity;
  const maxPairs = Math.max(0, Number(opts.maxPairs) || 0);
  const rejected = { feeSpread: 0, vol: 0, tick: 0, wide: 0, edge: 0 };
  const scored = [];
  const reasons = [];
  const considered = [];
  const sanityVol = Number(opts.sanityVol) > 0 ? Number(opts.sanityVol) : 25000;
  for (const row of rows || []) {
    const tickBps = Number(row.tickBps) || 0;
    const vol = Number(row.vol24) || 0;
    const spread = Number(row.spreadBps) || 0;
    let reason = '';
    let edgeRow = null;
    if (opts.net) {
      if (vol + 1e-9 < sanityVol) { rejected.vol += 1; reason = 'vol'; }
      else {
        edgeRow = netEdgeRow(row, opts);
        considered.push({ symbol: row.symbol, ...edgeRow, edge: edgeRow.expEdge, vol24: vol });
        if (!edgeRow.tradeable) { rejected.edge += 1; reason = 'edge'; }
        else scored.push({ ...row, ...edgeRow, edge: edgeRow.expEdge, score: edgeRow.expEdge });
      }
    } else if (tickBps > 10) { rejected.tick += 1; reason = 'tick'; }
    else if (vol + 1e-9 < minVol) { rejected.vol += 1; reason = 'vol'; }
    else if (spread > maxSpread) { rejected.wide += 1; reason = 'wide'; }
    else {
      edgeRow = expectedEdgeRow(row, opts);
      considered.push({ symbol: row.symbol, ...edgeRow, edge: edgeRow.expEdge, vol24: vol });
      if (!edgeRow.tradeable) { rejected.edge += 1; rejected.feeSpread += 1; reason = 'min-net'; }
      else scored.push({ ...row, ...edgeRow, edge: edgeRow.expEdge, score: edgeRow.expEdge });
    }
    if (reason) reasons.push({
      symbol: row.symbol, reason,
      val: edgeRow ? edgeRow.expEdge : (reason === 'vol' ? vol : reason === 'tick' ? tickBps : spread),
      need: edgeRow ? edgeRow.expHalf : roundTripPadBps({ feeBps: opts.feeBps, minEdgeBps: opts.minEdgeBps }),
      net: edgeRow ? edgeRow.expEdge : null,
      minNet: edgeRow ? edgeRow.minNet : (opts.scanMinNetBps != null ? Number(opts.scanMinNetBps) : Number(opts.minEdgeBps) || 0),
    });
  }
  scored.sort((a, b) => b.expEdge - a.expEdge || String(a.symbol).localeCompare(String(b.symbol)));
  considered.sort((a, b) => b.expEdge - a.expEdge || String(a.symbol).localeCompare(String(b.symbol)));
  const tradeableBest = considered.filter((r) => r.tradeable);
  const top = tradeableBest[0] || null;
  return {
    picked: maxPairs > 0 ? scored.slice(0, maxPairs) : scored,
    rejected,
    net: !!opts.net,
    feeSpread: reasons.filter((r) => r.reason === 'fee-spread' || r.reason === 'min-net').map((r) => r.symbol),
    best: top ? { symbol: top.symbol, edge: top.expEdge, h: top.expHalf, fillp: top.fillp } : null,
    best5: tradeableBest.slice(0, 5),
    evaluated: (rows || []).length,
    reasons,
  };
}

export function cbTransferAllowed(type) {
  const t = String(type || '').toLowerCase();
  if (/buy|sell|trade|advanced_trade_fill|retail_simple_dust|interest|staking_reward/.test(t)) return false;
  return /send|receive|fiat_deposit|fiat_withdrawal|deposit|withdrawal|transfer|exchange_deposit|exchange_withdrawal|pro_deposit|pro_withdrawal|intx_deposit|intx_withdrawal/.test(t);
}

// Sign comes from the amount. A send onto this account is a positive deposit.
export function transferUsd({ amount = 0, px = 1, status = 'completed' } = {}) {
  const st = String(status || 'completed').toLowerCase();
  if (st && st !== 'completed') return 0;
  const a = Number(amount);
  if (!Number.isFinite(a) || a === 0) return 0;
  const p = Number(px);
  if (!(p > 0)) return 0;
  return Math.sign(a) * Math.abs(a) * p;
}

export function pendingTrigger({ resid = 0, equity = 0, fillDelta = 0 } = {}) {
  if (Math.abs(Number(fillDelta) || 0) >= 0.05) return 0;
  const thresh = Math.max(1, Math.abs(Number(equity) || 0) * 0.03);
  const r = Number(resid) || 0;
  if (Math.abs(r) > thresh) return r;
  return 0;
}

// Pending cash is already inside older equity marks. Shift those marks by the
// pending amount so a day-loss check does not treat the same cash as a loss.
// Marks far from the current gross (a real earlier peak) stay put.
export function marksForPending({ marks = [], gross = 0, pending = 0, shifted = 0 } = {}) {
  const usd = Number(pending) || 0;
  const g = Number(gross) || 0;
  const prev = Number(shifted) || 0;
  const out = (marks || []).map((m) => ({ t: m.t, eq: Number(m.eq) || 0 }));
  if (!(usd > 0) || !(g > 0)) {
    if (prev) return { marks: out.map((m) => ({ t: m.t, eq: m.eq + prev })), shifted: 0 };
    return { marks: out, shifted: 0 };
  }
  if (prev) return { marks: out, shifted: prev };
  const band = Math.max(1, usd * 0.25);
  let n = 0;
  for (const m of out) {
    if (Math.abs(m.eq - g) <= band) { m.eq -= usd; n += 1; }
  }
  return { marks: out, shifted: n ? usd : 0 };
}

export function haltRiskAction({ notional = 0, equity = 0, haltEquity = 0, equityNow = 0, ageH = 0, maxLev = 2, extraLossPct = 0.02, maxHoldH = 6 } = {}) {
  const eq = Number(equityNow) > 0 ? Number(equityNow) : Number(equity);
  const capN = Math.max(0, Number(maxLev) || 2) * Math.max(0, eq);
  const n = Math.abs(Number(notional) || 0);
  const base = Number(haltEquity) || 0;
  const lossPct = base > 0 ? (base - eq) / base : 0;
  if (lossPct > Number(extraLossPct) + 1e-12 || Number(ageH) + 1e-9 >= Number(maxHoldH)) return 'cap-exit';
  if (capN > 0 && n > capN + 1e-6) return 'delever';
  return 'hold';
}

export function bookSlotsScaled({ budget = 0, venueMin = 1, maxPairs = 6 } = {}) {
  const floorUsd = Math.max(0.01, (Number(venueMin) || 1) * 1.2);
  const n = Math.floor(Math.max(0, Number(budget) || 0) / floorUsd);
  const cap = Math.max(1, Number(maxPairs) || 1);
  return Math.max(1, Math.min(cap, Math.max(n, 1)));
}

export function slotClipUsd({ budget = 0, slots = 1, venueMin = 1, haircut = 0.9 } = {}) {
  const n = Math.max(1, Number(slots) || 1);
  const hc = Number(haircut) > 0 && Number(haircut) <= 1 ? Number(haircut) : 0.9;
  const clip = Math.max(0, Number(budget) || 0) * hc / n;
  const min = Math.max(0, Number(venueMin) || 0);
  if (clip + 1e-9 < min) return min > 0 && clip + 1e-9 < min ? 0 : clip;
  return clip;
}

export function idleRelax({ idleMin = 0, minEdgeBps = 8, volFloor = 0 } = {}) {
  if (Number(idleMin) + 1e-9 < 60) return { minEdgeBps: Number(minEdgeBps) || 0, volFloor: Number(volFloor) || 0, relaxed: false };
  return {
    minEdgeBps: Math.min(Number(minEdgeBps) || 0, 2),
    volFloor: Math.max(0, Number(volFloor) || 0) / 2,
    relaxed: true,
  };
}

// Opening notional. A stop (margin-level percent) targets stop×1.2 after the fill:
// that is the largest size that still holds the floor. resume is only for callers
// that have not moved to the stop. Spot (plain pair, 1x) uses the book fraction.
export function krakenNotionalRoom({ equity = 0, lev = 2, resume = 350, stop = 0, usedMargin = 0, bookFrac = 0.9, spot = false } = {}) {
  const e = Math.max(0, Number(equity) || 0);
  const L = Math.max(1, Number(lev) || 1);
  const used = Math.max(0, Number(usedMargin) || 0);
  if (spot) {
    const notional = Math.max(0, e * Math.max(0, Number(bookFrac) || 0));
    return { marginRoom: e, notional, targetPct: 0, spot: true };
  }
  const stopN = Number(stop);
  const targetPct = stopN > 0 ? stopN * 1.2 : (Number(resume) > 0 ? Number(resume) : 350);
  const r = targetPct / 100;
  const marginRoom = r > 0 ? Math.max(0, e / r - used) : 0;
  const bookCap = e * L * Math.max(0, Number(bookFrac) || 0);
  return { marginRoom, notional: Math.max(0, Math.min(marginRoom * L, bookCap)), targetPct };
}

// Give room to the sides that clear the venue minimum, best expected edge first.
// A side that cannot fit releases its share. If none fit, the best side may take exactly the minimum.
// Reasons are min-size, margin, or loss-cap. Never "budget" (that label is Coinbase cash only).
export function krakenOpeningPlan({ equity = 0, lev = 2, resume = 350, stop = 0, usedMargin = 0, bookFrac = 0.9, spot = false, sides = [] } = {}) {
  const room = krakenNotionalRoom({ equity, lev, resume, stop, usedMargin, bookFrac, spot });
  const list = (sides || []).map((s) => ({
    id: s.id,
    sym: s.sym,
    side: s.side,
    want: Math.max(0, Number(s.want) || 0),
    min: Math.max(0, Number(s.min) || 0),
    lossCap: Number(s.lossCap) > 0 ? Number(s.lossCap) : Infinity,
    fillp: Number(s.fillp) > 0 && Number(s.fillp) <= 1 ? Number(s.fillp) : 1,
    wider: !!s.wider,
    expEdge: Number(s.expEdge) || 0,
    stopRoom: !!s.stopRoom,
  }));
  const result = list.map((s) => ({
    id: s.id, sym: s.sym, side: s.side, fit: 0, reason: '',
    min: s.min, lossCap: Number.isFinite(s.lossCap) ? s.lossCap : 0,
  }));
  for (let i = 0; i < list.length; i++) {
    if (!(list[i].want > 0)) continue;
    if (list[i].min > 0 && list[i].lossCap + 1e-9 < list[i].min) {
      result[i].reason = list[i].stopRoom ? 'stop-room' : 'min-size';
      list[i].dead = true;
    }
  }
  const alive = list.map((s, i) => ({ s, i })).filter((x) => !x.s.dead && x.s.want > 0);
  alive.sort((a, b) => b.s.expEdge - a.s.expEdge || String(a.s.id || '').localeCompare(String(b.s.id || '')));
  let left = room.notional;
  const placed = [];
  for (const { s, i } of alive) {
    let n = Math.min(s.want, s.lossCap, left);
    if (s.wider && s.fillp < 1) n *= s.fillp;
    if (s.min > 0 && n + 1e-9 < s.min) {
      if (s.stopRoom && !(s.lossCap + 1e-9 >= s.min)) result[i].reason = 'stop-room';
      else if (!(s.lossCap + 1e-9 >= s.min)) result[i].reason = 'loss-cap';
      else if (!(left + 1e-9 >= s.min)) result[i].reason = 'margin';
      else result[i].reason = 'min-size';
      continue;
    }
    if (!(n > 0)) { result[i].reason = 'margin'; continue; }
    result[i].fit = n;
    result[i].reason = '';
    left -= n;
    placed.push(i);
  }
  if (!placed.length) {
    const one = alive.find(({ s }) => s.lossCap + 1e-9 >= s.min && room.notional + 1e-9 >= s.min && s.min > 0);
    if (one) {
      result[one.i].fit = one.s.min;
      result[one.i].reason = '';
    }
  }
  for (let i = 0; i < result.length; i++) {
    if (result[i].fit > 0 || result[i].reason) continue;
    const s = list[i];
    if (s.min > 0 && s.stopRoom && !(s.lossCap + 1e-9 >= s.min)) result[i].reason = 'stop-room';
    else if (s.min > 0 && !(s.lossCap + 1e-9 >= s.min)) result[i].reason = 'loss-cap';
    else if (s.min > 0 && !(room.notional + 1e-9 >= s.min)) result[i].reason = 'margin';
    else result[i].reason = 'room-used';
  }
  return { room: room.notional, marginRoom: room.marginRoom, sides: result };
}

// Trading P&L only. Residual and pending are printed beside it and do not move the percent.
export function lifeTradingText({ trading = 0, baseline = 0, resid = 0, pending = 0 } = {}) {
  const b = Number(baseline) || 0;
  const t = Number(trading) || 0;
  const left = b + t;
  const p = b > 0 ? (t / b) * 100 : 0;
  let s = 'life=$' + left.toFixed(2) + ' vs $' + b.toFixed(2) + ' (' + (p >= 0 ? '+' : '') + p.toFixed(1) + '% trading)';
  const r = Number(resid) || 0;
  const q = Number(pending) || 0;
  if (Math.abs(r) >= 0.005) s += ' resid=$' + r.toFixed(2);
  if (Math.abs(q) >= 0.005) s += ' pending=$' + q.toFixed(2);
  return s;
}

export function cashTransferJump({ prevCash = 0, nextCash = 0, fillDelta = 0, feeDelta = 0, orderHoldDelta = 0 } = {}) {
  const prev = Number(prevCash) || 0;
  if (!(prev > 0)) return 0;
  if (Math.abs(Number(fillDelta) || 0) >= 0.05) return 0;
  if (Math.abs(Number(feeDelta) || 0) >= 0.05) return 0;
  const delta = (Number(nextCash) || 0) - prev;
  const unexplained = delta + (Number(orderHoldDelta) || 0);
  if (Math.abs(unexplained) + 1e-9 < 1) return 0;
  return unexplained;
}

// Trading loss as a fraction of capital. Residual and pending are not inputs.
export function drawdownPct({ trading = 0, capital = 0 } = {}) {
  const c = Number(capital) || 0;
  const t = Number(trading) || 0;
  if (!(c > 0) || !(t < 0)) return 0;
  return -t / c;
}

// Session, day, and lifetime each use trading / capital. resid and pending do not move them.
export function lossHalts({
  sessionTrading = 0, dayTrading = 0, lifeTrading = 0,
  sessionCapital = 0, dayCapital = 0, lifeCapital = 0,
  sessionLoss = 0.08, dayLoss = 0.12, lifetimeDd = 0.25,
  resid = 0, pending = 0,
} = {}) {
  const ignored = (Number(resid) || 0) * 0 + (Number(pending) || 0) * 0;
  const session = drawdownPct({ trading: sessionTrading, capital: sessionCapital }) + ignored;
  const day = drawdownPct({ trading: dayTrading, capital: dayCapital });
  const lifetime = drawdownPct({ trading: lifeTrading, capital: lifeCapital });
  return {
    session, day, lifetime,
    sessionHalt: session + 1e-12 >= Math.abs(Number(sessionLoss) || 0),
    dayHalt: day + 1e-12 >= Math.abs(Number(dayLoss) || 0),
    lifetimeHalt: lifetime + 1e-12 >= Math.abs(Number(lifetimeDd) || 0),
  };
}

export function displayCapital(state) {
  const s = state || {};
  const lifeT = Number(s.lifetimeTransfers) || 0;
  const origin = Number(s.originEquity) > 0 ? Number(s.originEquity) : (Number(s.capitalBaseline) > 0 ? Number(s.capitalBaseline) - lifeT : 0);
  const base = Number(s.capitalBaseline) > 0 ? Number(s.capitalBaseline) : origin + lifeT;
  return base - (Number(s.pendingShift) || 0);
}

// One shift for every stored baseline. Caller decides booked vs pending.
export function applyCapitalShift(state, usd, why) {
  const n = Number(usd) || 0;
  const s = { ...(state || {}) };
  if (!n) return s;
  if (Number(s.startEquity) > 0) s.startEquity = Number(s.startEquity) + n;
  const prevLife = Number(s.lifetimeTransfers) || 0;
  const origin = Number(s.originEquity) > 0
    ? Number(s.originEquity)
    : (Number(s.capitalBaseline) > 0 ? Number(s.capitalBaseline) - prevLife : 0);
  if (origin > 0) s.originEquity = origin;
  s.lifetimeTransfers = prevLife + n;
  s.capitalBaseline = origin + s.lifetimeTransfers;
  s.equityMarks = (s.equityMarks || []).map((m) => ({ t: m.t, eq: (Number(m.eq) || 0) + n }));
  if (s.halted && Number(s.haltEquity) > 0) s.haltEquity = Number(s.haltEquity) + n;
  s.resetBaselines = (s.resetBaselines || []).map((b) => (typeof b === 'number' ? b + n : { ...b, eq: (Number(b.eq) || 0) + n }));
  if (Number(s.prevEquity) > 0) s.prevEquity = Number(s.prevEquity) + n;
  if (Number(s.lastEquity) > 0) s.lastEquity = Number(s.lastEquity) + n;
  s.capitalShiftWhy = why || '';
  return s;
}

export function pendingQueueOf(state) {
  const s = state || {};
  if (Array.isArray(s.transferPendingQueue)) return s.transferPendingQueue.filter(Boolean).map((p) => ({ ...p }));
  return s.transferPending ? [{ ...s.transferPending }] : [];
}

function syncPendingFields(s, queue) {
  s.transferPendingQueue = queue;
  s.transferPending = queue.length ? queue[0] : null;
}

// The v3 balance poll and the quote-cash jump can both see the same deposit
// (about $28.95 on 2027-01-01, queued twice 194ms apart). Keep one pending.
export function collapseDuplicateJumpPending(state, windowMs = 15000) {
  const s = { ...(state || {}) };
  const queue = pendingQueueOf(s);
  if (queue.length < 2) return { state: s, removed: 0, usd: 0 };
  const kept = [];
  let removed = 0;
  let usd = 0;
  for (const item of queue) {
    const n = Number(item && item.usd) || 0;
    const t = Number(item && (item.at || item.since)) || 0;
    const dup = String(item && item.source || '') === 'jump' && kept.some((k) => {
      if (String(k.source || '') !== 'jump') return false;
      const kn = Number(k.usd) || 0;
      const kt = Number(k.at || k.since) || 0;
      const tol = Math.max(0.02, Math.abs(kn) * 0.02);
      return Math.abs(kn - n) <= tol && Math.abs(kt - t) <= windowMs;
    });
    if (dup) {
      removed += 1;
      usd += n;
      s.pendingShift = (Number(s.pendingShift) || 0) - n;
      Object.assign(s, applyCapitalShift(s, -n, 'dup-pending'));
    } else kept.push(item);
  }
  if (!removed) return { state: s, removed: 0, usd: 0 };
  syncPendingFields(s, kept);
  return { state: s, removed, usd };
}


// Auto-settle Coinbase cash transfers when the key cannot read v2 transactions.
export function recordAutoFill(state, row) {
  const side = String(row.side || '').toLowerCase();
  const size = Number(row.size) || 0;
  const price = Number(row.price) || 0;
  const fee = Number(row.fee) || 0;
  const sym = String(row.symbol || '').toUpperCase();
  const feeCcy = String(row.feeCcy || '').toUpperCase();
  const baseFee = feeCcy && feeCcy === sym ? fee / (price > 0 ? price : 1) : 0;
  if (side !== 'buy' && side !== 'sell') return;
  const gross = size * price;
  state.autoFillCash = (Number(state.autoFillCash) || 0) + (side === 'buy' ? -gross : gross) - (baseFee ? 0 : fee);
  const q = { ...(state.autoFillQty || {}) };
  q[sym] = (Number(q[sym]) || 0) + (side === 'buy' ? size : -size) - baseFee;
  state.autoFillQty = q;
}

export function autoTransferSnapshot(state, book, cash) {
  const qty = {};
  const mids = {};
  for (const [sym, p] of Object.entries((book && book.positions) || {})) {
    const k = String(sym).toUpperCase();
    qty[k] = (Number(p && p.long) || 0) - (Number(p && p.short) || 0);
    mids[k] = Number(p && p.mid) || 0;
  }
  return {
    cash: Number(cash) || 0, qty, mids,
    fillCash: Number(state.autoFillCash) || 0,
    fillQty: { ...(state.autoFillQty || {}) },
    transfers: Number(state.transfers) || 0,
  };
}

export function checkAutoTransfers(state, snap, now, opts = {}) {
  const s = { ...(state || {}) };
  const queue = pendingQueueOf(s);
  const needed = Math.max(3, Number(opts.checks) || 3);
  if (!queue.length) {
    s.autoXferBase = null;
    s.autoXferChecks = 0;
    return { state: s, settled: [], reason: 'none' };
  }
  const base = s.autoXferBase;
  const reset = (reason) => {
    s.autoXferChecks = 0;
    return { state: s, settled: [], reason };
  };
  if (!base) return reset('no-baseline');
  if (!snap || opts.fresh === false) return reset('stale');
  if (queue.some((p) => String(p.source || '') !== 'jump')) return reset('not-jump');

  const booked = (Number(snap.transfers) || 0) - (Number(base.transfers) || 0);
  const fillCash = (Number(snap.fillCash) || 0) - (Number(base.fillCash) || 0);
  const unexplained = (Number(snap.cash) || 0) - (Number(base.cash) || 0) - fillCash - booked;
  const pending = queue.reduce((n, p) => n + (Number(p.usd) || 0), 0);

  let inventoryGap = 0;
  const syms = new Set([
    ...Object.keys(base.qty || {}), ...Object.keys(snap.qty || {}),
    ...Object.keys(base.fillQty || {}), ...Object.keys(snap.fillQty || {}),
  ]);
  for (const sym of syms) {
    const actual = (Number((snap.qty || {})[sym]) || 0) - (Number((base.qty || {})[sym]) || 0);
    const traded = (Number((snap.fillQty || {})[sym]) || 0) - (Number((base.fillQty || {})[sym]) || 0);
    const gap = actual - traded;
    if (Math.abs(gap) <= 1e-8) continue;
    const px = Number((snap.mids || {})[sym]) || Number((base.mids || {})[sym]) || 0;
    inventoryGap += px > 0 ? Math.abs(gap) * px : Infinity;
  }
  if (inventoryGap > 0.30) return reset('inventory');
  if (Math.abs(unexplained - pending) > 0.30) return reset('cash');

  s.autoXferChecks = (Number(s.autoXferChecks) || 0) + 1;
  if (s.autoXferChecks < needed) return { state: s, settled: [], reason: 'confirming' };

  const seen = { ...(s.seenLedgers || {}) };
  const settled = [];
  let removed = 0;
  for (const p of queue) {
    const id = 'auto-v3-' + String(p.id || '');
    const usd = Number(p.usd) || 0;
    if (!p.id || !usd || seen[id]) return reset('duplicate-id');
    seen[id] = true;
    removed += usd;
    settled.push({ id, type: usd < 0 ? 'withdrawal' : 'deposit', ccy: opts.ccy || 'USDC', amount: usd, usd, source: 'v3-auto', inferred: false, time: new Date(Number(now) || Date.now()).toISOString() });
  }
  // The pending entries already shifted capital; booking them only moves them out of pending.
  s.seenLedgers = seen;
  s.transfers = (Number(s.transfers) || 0) + removed;
  s.pendingShift = (Number(s.pendingShift) || 0) - removed;
  if (Math.abs(s.pendingShift) < 1e-8) s.pendingShift = 0;
  s.transferThisLoop = (Number(s.transferThisLoop) || 0) + removed;
  s.transferBookedLoop = true;
  s.autoXferRecent = queue.map((p) => ({ usd: Number(p.usd) || 0, at: Number(p.at || p.since) || 0 }));
  syncPendingFields(s, []);
  s.autoXferBase = null;
  s.autoXferChecks = 0;
  return { state: s, settled, reason: 'settled' };
}

export function openPending(state, usd, source, now) {
  const s = { ...(state || {}) };
  const n = Number(usd) || 0;
  if (!n) return { state: s, opened: false, id: '' };
  const queue = pendingQueueOf(s);
  const t = Number(now) || Date.now();
  if (String(source || 'jump') === 'jump') {
    const recent = Array.isArray(s.autoXferRecent) ? s.autoXferRecent.map((p) => ({ ...p, source: 'jump' })) : [];
    const dup = queue.concat(recent).some((p) => {
      if (String(p.source || '') !== 'jump') return false;
      const pn = Number(p.usd) || 0;
      const pt = Number(p.at || p.since) || 0;
      const tol = Math.max(0.02, Math.abs(pn) * 0.02);
      return Math.abs(pn - n) <= tol && Math.abs(pt - t) <= 15000;
    });
    if (dup) return { state: s, opened: false, id: '' };
  }
  const id = String(source || 'jump') + '-' + t + (queue.length ? '-' + queue.length : '');
  const next = applyCapitalShift(s, n, 'pending');
  queue.push({ usd: n, at: t, since: t, source: source || 'jump', id });
  syncPendingFields(next, queue);
  next.pendingShift = (Number(s.pendingShift) || 0) + n;
  next.skipHalt = true;
  return { state: next, opened: true, id };
}

export function settleTransfer(state, rec) {
  const s = {
    ...(state || {}),
    seenLedgers: { ...((state && state.seenLedgers) || {}) },
    equityMarks: ((state && state.equityMarks) || []).map((m) => ({ ...m })),
    resetBaselines: ((state && state.resetBaselines) || []).slice(),
  };
  const id = String((rec && rec.id) || '');
  const usd = Number(rec && rec.usd) || 0;
  if (!id || !usd || s.seenLedgers[id]) return { state: s, booked: false };
  let shift = usd;
  const queue = pendingQueueOf(s);
  if (queue.length && !rec.inferred) {
    const idx = queue.findIndex((p) => {
      const tol = Math.max(0.02, Math.abs(Number(p.usd) || 0) * 0.02);
      return Math.abs(usd - Number(p.usd)) <= tol;
    });
    if (idx >= 0) {
      const pending = queue.splice(idx, 1)[0];
      shift = usd - Number(pending.usd);
      s.pendingShift = (Number(s.pendingShift) || 0) - Number(pending.usd);
      syncPendingFields(s, queue);
      s.replacedPending = pending.id || true;
    }
  }
  const inf = s.inferredOpen;
  if (inf && !rec.inferred) {
    const tol = Math.max(0.02, Math.abs(Number(inf.usd) || 0) * 0.02);
    if (Math.abs(usd - Number(inf.usd)) <= tol) {
      shift -= Number(inf.usd);
      s.transfers = (Number(s.transfers) || 0) - Number(inf.usd);
      s.inferredOpen = null;
    }
  }
  let next = shift ? applyCapitalShift(s, shift, (rec && rec.source) || 'book') : s;
  next.transfers = (Number(next.transfers) || 0) + usd;
  next.transferThisLoop = (Number(next.transferThisLoop) || 0) + usd;
  next.seenLedgers = { ...(next.seenLedgers || {}), [id]: true };
  if (rec && rec.inferred) {
    next.inferredOpen = { id, usd };
    if (queue.length) {
      queue.shift();
      syncPendingFields(next, queue);
    } else {
      syncPendingFields(next, []);
    }
  }
  return { state: next, booked: true, shift };
}

export function clearPendingState(state, id) {
  const s = { ...(state || {}) };
  const queue = pendingQueueOf(s);
  if (!queue.length) return { state: s, result: 'no-pending' };
  let idx = 0;
  if (id) {
    idx = queue.findIndex((p) => p && p.id && String(p.id) === String(id));
    if (idx < 0) return { state: s, result: 'id-mismatch' };
  }
  const p = queue.splice(idx, 1)[0];
  const usd = Number(p.usd) || 0;
  const next = usd ? applyCapitalShift(s, -usd, 'pending-reverse') : s;
  next.pendingShift = (Number(s.pendingShift) || 0) - usd;
  syncPendingFields(next, queue);
  return { state: next, result: 'cleared', usd };
}

export function controlResume(state) {
  const prev = (state && state.halted) || null;
  return {
    prev,
    state: {
      ...(state || {}),
      halted: null,
      haltSwept: false,
      haltSince: 0,
      haltAt: 0,
      haltPhase: '',
      haltAction: '',
      haltEquity: 0,
      haltNotional: 0,
      haltLossPlan: {},
    },
  };
}

export function accountVsCapital({ equity = 0, capital = 0, pending = 0 } = {}) {
  return (Number(equity) || 0) - (Number(pending) || 0) - (Number(capital) || 0);
}

export function statusMoney(opts = {}) {
  const equity = opts.equity;
  const capital = opts.capital;
  const trading = opts.trading;
  const resid = opts.resid;
  const pending = opts.pending;
  const stopPct = opts.stopPct;
  const c = Number(capital) || 0;
  const t = Number(trading) || 0;
  const p = c > 0 ? (t / c) * 100 : 0;
  const sign = p >= 0 ? '+' : '';
  let s = 'eq=$' + Number(equity || 0).toFixed(2)
    + ' capital=$' + c.toFixed(2)
    + ' trading=$' + t.toFixed(2) + ' (' + sign + p.toFixed(1) + '%)'
    + ' resid=$' + Number(resid || 0).toFixed(2)
    + ' pending=$' + Number(pending || 0).toFixed(2)
    + (Math.abs(Number(pending) || 0) >= 0.005 ? ' (excluded)' : '');
  if (opts.unexplained != null) s += ' unexplained=$' + Number(opts.unexplained).toFixed(2);
  const stop = Number(stopPct) || 0;
  if (stop > 0 && c > 0) {
    const dd = Math.max(0, -t / c);
    const dist = (stop - dd) * 100;
    s += ' stopDist=' + dist.toFixed(1) + 'pp';
  }
  if (opts.feeBps != null) s += ' fee=' + Number(opts.feeBps).toFixed(0) + 'bp src=' + (opts.feeSrc || 'default');
  if (opts.lastFill != null) s += ' lastFill=' + opts.lastFill;
  if (opts.parkedN != null) s += ' parked=' + opts.parkedN + ' $' + Number(opts.parkedUsd || 0).toFixed(2) + (opts.parkedH != null ? ' oldest=' + Number(opts.parkedH).toFixed(0) + 'h' : '');
  if (opts.releaseLoss != null) s += ' rel=$' + Number(opts.releaseLoss).toFixed(2) + ' (' + (Number(opts.releaseN) || 0) + ')';
  if (opts.bidShare != null) s += ' bidShare=' + opts.bidShare;
  if (opts.best) s += ' best=' + opts.best;
  if (opts.probation != null) s += ' probation=' + (opts.probation ? 1 : 0);
  if (opts.carryBps != null) s += ' carry=' + Number(opts.carryBps).toFixed(2) + 'bp/h src=' + (opts.carrySrc || 'venue');
  return s;
}

const PAIR_TTL_MS = 24 * 3600 * 1000;

// marginOk only after a cached probe. Public leverage is a reason to probe, not a reason to send :BTNL.
export function pairQuotePlan({ altname = '', symbol = '', leverageBuy = null, leverageSell = null, probe = null, denied = null, now = 0 } = {}) {
  const alt = altname || ((symbol || 'PAIR') + 'USD');
  const spotPair = alt;
  const btnl = alt + ':BTNL';
  const t = Number(now) || 0;
  if (denied && Number(denied.until) > t) {
    return { marginOk: false, longOnly: true, orderPair: spotPair, needsProbe: false, deniedMargin: true, reason: denied.reason || 'unknown-pair' };
  }
  const both = Array.isArray(leverageBuy) && leverageBuy.length > 0 && Array.isArray(leverageSell) && leverageSell.length > 0;
  if (probe && Number(probe.at) > 0 && t - Number(probe.at) < PAIR_TTL_MS) {
    if (probe.marginOk) {
      return { marginOk: true, longOnly: false, orderPair: probe.orderPair || btnl, needsProbe: false, deniedMargin: false, reason: '' };
    }
    return { marginOk: false, longOnly: true, orderPair: spotPair, needsProbe: false, deniedMargin: false, reason: probe.reason || 'unknown-pair' };
  }
  if (both) return { marginOk: false, longOnly: false, orderPair: btnl, needsProbe: true, deniedMargin: false, reason: '' };
  return { marginOk: false, longOnly: true, orderPair: spotPair, needsProbe: false, deniedMargin: false, reason: '' };
}

export function minAboveRoom({ ordermin = 0, price = 0, quoteMin = 0, room = 0 } = {}) {
  const px = Number(price) || 0;
  const min = Math.max(Number(quoteMin) || 0, (Number(ordermin) || 0) * px);
  const r = Number(room) || 0;
  return { min, room: r, reject: r > 0 && min > r + 1e-9 };
}

export function dustCanExit({ qty = 0, mid = 0, minSize = 0, minNotional = 1 } = {}) {
  const q = Number(qty) || 0;
  const m = Number(mid) || 0;
  if (!(q > 0) || !(m > 0)) return false;
  if (q + 1e-12 < (Number(minSize) || 0)) return false;
  return q * m + 1e-12 >= Math.max(0, Number(minNotional) || 0);
}

export function pnlResidual({ equity = 0, startEquity = 0, transfers = 0, netMaker = 0, inventoryPnl = 0, fundingBorrow = 0, dustPnl = 0 } = {}) {
  const left = Number(equity) - Number(startEquity) - Number(transfers || 0);
  const right = Number(netMaker || 0) + Number(inventoryPnl || 0) + Number(dustPnl || 0) - Number(fundingBorrow || 0);
  return left - right;
}

// Steps since the name went idle. 0 until AS_RELEASE_IDLE_H, then 1, plus one per step window.
export function releaseK({ idleH = 0, idleNeed = 12, stepH = 2 } = {}) {
  const idle = Number(idleH) || 0;
  const need = Math.max(0, Number(idleNeed) || 0);
  const step = Math.max(0.01, Number(stepH) || 2);
  if (idle + 1e-9 < need) return 0;
  return 1 + Math.floor((idle - need) / step + 1e-9);
}

// Decayed ask. Never through the touch, and never past the per-name loss floor versus entry.
export function releaseStep({ entry = 0, costFloor = 0, touch = 0, k = 0, stepBps = 150, maxLossBps = 800 } = {}) {
  const cost = Number(costFloor) > 0 ? Number(costFloor) : Number(entry);
  if (!(cost > 0)) return 0;
  if (!(Number(k) >= 1)) return Math.max(cost, Number(touch) || 0);
  const stepped = cost * (1 - Number(k) * Math.max(0, Number(stepBps) || 0) / 10000);
  const lossFloor = Number(entry) > 0 ? Number(entry) * (1 - Math.max(0, Number(maxLossBps) || 0) / 10000) : 0;
  const t = Number(touch) > 0 ? Number(touch) : 0;
  return Math.max(stepped, lossFloor, t);
}

export function releaseWorstLoss({ entry = 0, floor = 0, qty = 0, feeBps = 0 } = {}) {
  const e = Number(entry);
  const f = Number(floor);
  const q = Math.abs(Number(qty) || 0);
  if (!(e > 0) || !(f > 0) || !(q > 0)) return 0;
  return Math.max(0, (e * (1 + Math.max(0, Number(feeBps) || 0) / 10000) - f) * q);
}

// Shrink the release so today's realized-release loss stays inside the day cap.
export function releaseQtyForBudget({ entry = 0, floor = 0, qty = 0, feeBps = 0, dayUsed = 0, dayCap = 0, minQty = 0 } = {}) {
  const q = Math.abs(Number(qty) || 0);
  const room = Math.max(0, (Number(dayCap) || 0) - Math.max(0, Number(dayUsed) || 0));
  const loss = releaseWorstLoss({ entry, floor, qty: q, feeBps });
  if (!(q > 0)) return { qty: 0, loss: 0, hold: 'empty' };
  if (loss <= room + 1e-9) return { qty: q, loss, hold: '' };
  const per = loss / q;
  if (!(per > 0)) return { qty: q, loss: 0, hold: '' };
  const minQ = Math.max(0, Number(minQty) || 0);
  const fit = room / per;
  if (fit + 1e-12 < minQ) return { qty: 0, loss: 0, hold: 'day-cap' };
  const qtyFit = Math.min(q, fit);
  return { qty: qtyFit, loss: releaseWorstLoss({ entry, floor, qty: qtyFit, feeBps }), hold: '' };
}

export function releaseAllowed({ sessionLossPct = 0, sessionCapPct = 0, stopDistPp = 100, rail = false } = {}) {
  if (rail) return false;
  if (Number(stopDistPp) < 10) return false;
  const half = 0.5 * Math.max(0, Number(sessionCapPct) || 0);
  if (half > 0 && Number(sessionLossPct) + 1e-12 >= half) return false;
  return true;
}

// How many min-size clips the bid budget can fund. slotClipUsd only spends 90%
// of the budget, so the count has to fit inside that haircut or the clip drops
// under the venue minimum and every bid gates.
export function fundedSlots({ budget = 0, venueMin = 1, names = 1, haircut = 0.9 } = {}) {
  const min = Math.max(0.01, Number(venueMin) || 1);
  const b = Math.max(0, Number(budget) || 0);
  const cap = Math.max(1, Number(names) || 1);
  const hc = Number(haircut) > 0 && Number(haircut) <= 1 ? Number(haircut) : 0.9;
  let n = Math.floor((b * hc) / min);
  if (b + 1e-9 >= min && n < 1) n = 1;
  if (!(n > 0)) n = 1;
  return Math.max(1, Math.min(cap, n));
}

// Parked asks (floor more than 5% above mid) count at half toward ask cover.
export function countAskCover({ usd = 0, mid = 0, floor = 0 } = {}) {
  const u = Math.max(0, Number(usd) || 0);
  const parked = Number(mid) > 0 && Number(floor) > Number(mid) * 1.05 + 1e-12;
  return { usd: parked ? u * 0.5 : u, parked, full: u };
}

export function bidRoomShare({ bidRoom = 0, free = 0, tradable = 0, share = 0.15, target = 0 } = {}) {
  const floor = Math.min(Math.max(0, Number(free) || 0), Math.max(0, Number(share) || 0) * Math.max(0, Number(tradable) || 0));
  let raw = Math.max(Math.max(0, Number(bidRoom) || 0), floor);
  const cap = Number(target) || 0;
  if (cap > 0) raw = Math.min(raw, cap);
  return raw;
}

// Time-weighted. A small position today cannot inflate carry paid on a large one.
export function accountCarryBps({ usd = 0, notionalHours = 0 } = {}) {
  const nh = Number(notionalHours) || 0;
  const u = Number(usd) || 0;
  if (!(nh > 0) || !(u > 0)) return 0;
  return (u / nh) * 10000;
}

// No per-pair history uses the venue rollover, never the account average.
export function carryRateBps({ usd = 0, notionalHours = 0, perPair = false, rollover4h = 2 } = {}) {
  if (perPair) {
    const bps = accountCarryBps({ usd, notionalHours });
    if (bps > 0) return { bps, src: 'pair' };
  }
  return { bps: Math.max(0, Number(rollover4h) || 0) / 4, src: 'venue' };
}

export function sessionCapPct({ maxPct = 8, stopDistPp = 100 } = {}) {
  const cap = Math.max(0, Number(maxPct) || 0);
  const dist = Number(stopDistPp);
  if (!(dist > 0)) return cap;
  return Math.min(cap, 0.5 * dist);
}

export function orderWorstUsd({ equity = 0, stopDistPp = 0 } = {}) {
  return 0.25 * (Math.max(0, Number(stopDistPp) || 0) / 100) * Math.max(0, Number(equity) || 0);
}

// Book mid wins when the feed and the touch disagree by more than the quote needs.
export function freshBookMid({ bookBid = 0, bookAsk = 0, feedMid = 0, needBps = 0, spreadMedBps = 0 } = {}) {
  const bid = Number(bookBid) || 0;
  const ask = Number(bookAsk) || 0;
  const book = bid > 0 && ask > bid ? (bid + ask) / 2 : 0;
  const feed = Number(feedMid) || 0;
  if (!(book > 0)) return { mid: feed, stale: false, diffBps: 0, src: 'feed' };
  const diff = feed > 0 ? Math.abs(feed - book) / book * 10000 : 0;
  const tol = Math.max(Number(needBps) || 0, Number(spreadMedBps) || 0);
  if (feed > 0 && diff > tol + 1e-6) return { mid: book, stale: true, diffBps: diff, src: 'book' };
  return { mid: book, stale: false, diffBps: diff, src: 'book' };
}

// One step down from the cost floor every park window. Loss stays inside the stop room.
export function parkStepPlan({
  entry = 0, costFloor = 0, touch = 0, idleH = 0, stepH = 6, stepBps = 150, maxLossBps = 800,
  qty = 0, feeBps = 0, stopDistPp = 100, capital = 0, deepMode = 'hold', deepH = 72, deepMaxLossBps = 0,
} = {}) {
  const idle = Number(idleH) || 0;
  const step = Math.max(0.01, Number(stepH) || 6);
  const lossBound = Number(entry) > 0 ? Number(entry) * (1 - Math.max(0, Number(maxLossBps) || 0) / 10000) : 0;
  const touchPx = Number(touch) || 0;
  const stuck = touchPx > 0 && lossBound > touchPx + 1e-12;
  const room = Math.max(0, (Number(stopDistPp) - 2) / 100) * Math.max(0, Number(capital) || 0);
  if (idle + 1e-9 < step) return { k: 0, px: 0, worst: 0, ok: false, stuck, mode: String(deepMode || 'hold') };
  const k = 1 + Math.floor((idle - step) / step + 1e-9);
  let px = releaseStep({ entry, costFloor, touch, k, stepBps, maxLossBps });
  let mode = String(deepMode || 'hold');
  if (stuck && mode === 'cap') {
    const deep = Number(deepMaxLossBps) || 0;
    if (deep > 0 && Number(entry) > 0) {
      px = Math.max(Number(entry) * (1 - deep / 10000), touchPx);
    } else mode = 'hold';
  } else if (mode === 'trail' && stuck && idle + 1e-9 >= Math.max(0, Number(deepH) || 72)) {
    const extra = 1 + Math.floor((idle - Number(deepH)) / step + 1e-9);
    const widened = lossBound * (1 - extra * Math.max(0, Number(stepBps) || 0) / 10000);
    px = Math.max(widened, touchPx);
    mode = 'trail';
  }
  const worst = releaseWorstLoss({ entry, floor: px, qty, feeBps });
  return { k, px, worst, ok: px > 0 && worst <= room + 1e-9, stuck, mode };
}

// A top-up that costs more than the holding, or a market we no longer list, stays dust.
export function dustTopupDecision({ dustUsd = 0, venueMin = 1, listed = true, bufferMul = 1 } = {}) {
  if (!listed) return { usd: 0, reason: 'unlisted' };
  const usd = dustTopupUsd({ dustUsd, venueMin, bufferMul });
  if (!(usd > 0)) return { usd: 0, reason: 'above-min' };
  if (usd > Math.max(0, Number(dustUsd) || 0) + 1e-9) return { usd: 0, reason: 'cost' };
  return { usd, reason: '' };
}

// A pending with no id is legacy. After 72h with no ledger match it becomes unexplained.
export function migrateLegacyPending(state, now = 0) {
  const s = { ...(state || {}) };
  if (!s.halted && (Number(s.haltEquity) > 0 || Number(s.haltNotional) > 0)) {
    s.haltEquity = 0;
    s.haltNotional = 0;
    s.haltLossPlan = {};
  }
  const queue = pendingQueueOf(s);
  if (!queue.length) return { state: s, migrated: false, expired: false, usd: 0 };
  let migrated = false;
  let expiredUsd = 0;
  const t = Number(now) || Date.now();
  const kept = [];
  for (const item of queue) {
    let cur = item;
    if (!cur.id) {
      const since = Number(cur.since || cur.at) || 0;
      cur = { ...cur, id: 'legacy-' + since, source: cur.source || 'legacy', since };
      if (s.pendingShift == null) s.pendingShift = 0;
      migrated = true;
    }
    const since = Number(cur.since || cur.at) || 0;
    if (since > 0 && t - since >= 72 * 3600 * 1000) {
      const usd = Number(cur.usd) || 0;
      s.unexplained = (Number(s.unexplained) || 0) + usd;
      expiredUsd += usd;
    } else {
      kept.push(cur);
    }
  }
  syncPendingFields(s, kept);
  return { state: s, migrated, expired: expiredUsd !== 0, usd: expiredUsd };
}

export function neutralEquity({ equity = 0, pending = 0, unexplained = 0 } = {}) {
  return (Number(equity) || 0) - (Number(pending) || 0) - (Number(unexplained) || 0);
}

// Drawdown from transfer-neutral equity on both the mark and the current side.
export function windowDrawdowns({ equity = 0, capital = 0, dayMark = 0, sessionMark = 0, lifeMark = 0, pending = 0, unexplained = 0 } = {}) {
  const e = neutralEquity({ equity, pending, unexplained });
  const c = Number(capital) || 0;
  const one = (mark) => {
    const m = neutralEquity({ equity: mark, pending, unexplained });
    return drawdownPct({ trading: e - m, capital: c }) * 100;
  };
  return { day: one(dayMark), session: one(sessionMark), lifetime: one(lifeMark) };
}

// Under 5pp to the lifetime stop, one order's worst loss has to fit in the remaining room.
export function stopRoomBudget({ stopDistPp = 100, capital = 0 } = {}) {
  const dist = Number(stopDistPp);
  if (!(dist < 5)) return { bind: false, usd: Infinity };
  return { bind: true, usd: Math.max(0, (dist - 1) / 100) * Math.max(0, Number(capital) || 0) };
}

// Maker fee. The config default is only the cold start. A known venue tier
// (or realized fills) wins even when it is below that default. Realized wins
// over the venue when it is higher, which is what keeps a 31bp book on 16bp config.
export function feeTier({ venue = 0, realized = 0, config = 0, fills = 0, stale = false } = {}) {
  const v = Math.max(0, Number(venue) || 0);
  const c = Math.max(0, Number(config) || 0);
  const r = (Number(fills) || 0) >= 5 ? Math.max(0, Number(realized) || 0) : 0;
  if (v > 0) {
    if (r > v + 1e-9) return { maker: r, src: 'fills', warn: false };
    return { maker: v, src: stale ? 'stale' : 'venue', warn: false };
  }
  if (r > 0) return { maker: r, src: 'fills', warn: false };
  return { maker: c, src: 'default', warn: true };
}

// One clip for the whole loop, from the starting budget. Never re-divide the
// remainder. If the haircut drops under the venue minimum but the budget can
// still pay one order, the clip is exactly that minimum.
export function loopClipUsd({ budget = 0, slots = 1, venueMin = 1, haircut = 0.9 } = {}) {
  const min = Math.max(0, Number(venueMin) || 0);
  const b = Math.max(0, Number(budget) || 0);
  const n = Math.max(1, Number(slots) || 1);
  const clip = slotClipUsd({ budget: b, slots: n, venueMin: min, haircut });
  if (!(clip + 1e-9 >= min) && b + 1e-9 >= min) return min;
  return clip;
}

export function applyBudgetHalve(budget, halve) {
  const b = Math.max(0, Number(budget) || 0);
  return halve ? b * 0.5 : b;
}

// How much of this loop's clip a row may still buy. `left` and `free` already
// include this row's own resting bid when a replace is allowed.
// Per-coin cap: inventory already held plus the bid must stay within cap.
// Returns the largest new bid (USD) allowed for this coin. Infinity when no cap.
export function nameCapBidRoom({ cap = 0, heldUsd = 0 } = {}) {
  const c = Number(cap) || 0;
  if (!(c > 0)) return Infinity;
  return Math.max(0, c - Math.max(0, Number(heldUsd) || 0));
}

export function coinbaseWantUsd({ clip = 0, left = 0, free = 0, venueMin = 1 } = {}) {
  const min = Math.max(0, Number(venueMin) || 0);
  const c = Math.max(0, Number(clip) || 0);
  const L = Math.max(0, Number(left) || 0);
  const F = Math.max(0, Number(free) || 0);
  if (!(c > 0) || L + 1e-9 < min) return { usd: 0, gate: 'budget-spent' };
  const cap = Math.min(c, L, F);
  if (cap + 1e-9 < min) return { usd: 0, gate: 'free-cash' };
  return { usd: cap, gate: '' };
}

// Walk in-slot rows. A kept resting bid is reserved up front and is not a new order.
export function planCoinbaseBids({ start = 0, slots = 1, venueMin = 1, free = 0, rows = [] } = {}) {
  const clip = loopClipUsd({ budget: start, slots, venueMin });
  let left = Math.max(0, Number(start) || 0);
  let freeLeft = Math.max(0, Number(free) || 0);
  for (const row of rows) {
    if (row && row.keep) left = Math.max(0, left - Math.max(0, Number(row.own) || 0));
  }
  const planned = [];
  for (const row of rows || []) {
    if (row && row.keep) {
      planned.push({ symbol: row.symbol, usd: 0, gate: '', keep: true });
      continue;
    }
    if (row && row.inSlot === false) {
      planned.push({ symbol: row.symbol, usd: 0, gate: 'slots' });
      continue;
    }
    const plan = coinbaseWantUsd({ clip, left, free: freeLeft, venueMin });
    planned.push({ symbol: row.symbol, usd: plan.usd, gate: plan.gate });
    if (plan.usd > 0) {
      left = Math.max(0, left - plan.usd);
      freeLeft = Math.max(0, freeLeft - plan.usd);
    }
  }
  return { clip, left, free: freeLeft, rows: planned };
}

// Best half-spread by expected net, with no floor that makes every name look the same.
export function netEdgeRow(row, opts = {}) {
  const fee = Math.max(0, Number(opts.feeBps) || 0);
  const minEdge = Math.max(0, Number(opts.minEdgeBps) || 0);
  const need = roundTripPadBps({ feeBps: fee, minEdgeBps: minEdge });
  const spread = Math.max(0, Number(row && row.spreadBps) || 0);
  const touchHalf = spread / 2;
  const tick = Math.max(0, Number(row && row.tickBps) || 0);
  const k = Number(opts.k) > 0 ? Number(opts.k) : 1.5;
  const tau = Number(opts.tauMin) > 0 ? Number(opts.tauMin) : 15;
  const kappa = Number(opts.kappa) > 0 ? Number(opts.kappa) : 1.5;
  const sig = Math.max(0, Number(row && row.sigma) || 0);
  const sigBps = sig * Math.sqrt(tau) * 10000;
  const steps = [touchHalf, need];
  for (let i = 1; i <= 3; i++) steps.push(need + i * Math.max(5, sigBps));
  const wideCap = Math.max(150, 2 * tick, spread);
  const cap = tick > 10 ? Math.min(250, Math.max(wideCap, Number(opts.maxHalfBps) || 0)) : Math.max(need, Number(opts.maxHalfBps) || 200);
  const trades = Number(row && row.trades24);
  const vol = Number(row && row.vol24) || 0;
  const adverse = Math.max(0, Number(opts.adverseBps) || Number(row && row.adverseBps) || 0);
  const carry = Math.max(0, Number(opts.carryBpsPerHour) || 0) * (Math.max(0, Number(opts.holdMin) || 240) / 60);
  const scale = Math.max(k * sigBps, 100 / kappa, 1);
  let best = { h: touchHalf, fillp: 0, net: -1e9 };
  for (let h of steps) {
    if (tick > 0) h = Math.max(h, tick);
    if (h > cap) h = cap;
    if (!(h > 0)) continue;
    const extra = Math.max(0, h - touchHalf);
    let p0 = Math.exp(-extra / scale);
    if (Number.isFinite(trades) && trades >= 0 && row && row.trades24 != null) p0 *= Math.min(1, trades / 1440 * tau);
    if (vol > 0) p0 *= Math.min(1, vol / 250000);
    p0 = Math.max(0, Math.min(1, p0));
    const net = p0 * (2 * h - 2 * fee - adverse) - carry;
    if (net > best.net) best = { h, fillp: p0, net };
  }
  const minNet = opts.minNetBps != null ? Number(opts.minNetBps) : 1;
  return {
    expHalf: best.h, h: best.h, need, fillp: best.fillp, expEdge: best.net, net: best.net,
    tradeable: best.net + 1e-12 >= minNet, quotedHalf: touchHalf,
  };
}




