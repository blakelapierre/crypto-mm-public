import { randomUUID } from 'crypto';
import { setTimeout as sleep } from 'timers/promises';
import { STABLECOINS, KEEP_ASSETS } from './env.js';
import { safeQuoteSize, normalizeAsset, incrementDecimals, snapToIncrement, formatVolume, postOnlyRetryPx } from './sizing.js';
import { coinbaseRequest, coinbasePublic, loadCoinbaseSigningKey, coinbaseWsBook, rememberCoinbaseBook } from './coinbase.js';
import { reserveSell, coolSide, sellable, dropReservation, dropSymbolReservations, clearReservations, reserved, reservationSnap, snapshotAgeMs } from './free-qty.js';
import { noteLimitFail } from './exit-book.js';
import { krakenPrivate, krakenPublic } from './kraken.js';
import { invalidateLiveCache } from './portfolio.js';

function money(v) {
  if (v == null || v === '') return 0;
  if (typeof v === 'object') return money(v.value ?? v.amount ?? v.total_commission ?? v.commission);
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
}
function coinbaseFee(o, fills = []) {
  let fee = money(o && o.total_fees) || money(o && o.total_fee) || money(o && o.commission) || money(o && o.fee);
  const det = (o && o.commission_detail_total) || {};
  if (!fee) fee = money(det.total_commission) || money(det.client_commission);
  if (!fee) {
    for (const f of fills) {
      fee += money(f.commission) || money(f.fee) || money((f.commission_detail_total || {}).total_commission);
    }
  }
  return fee;
}

export function createExchange(cfg, orderRegistry) {
  const name = cfg.exchange;
  const pairMeta = new Map();
  const bookCache = new Map();
  function bookTtl() { return Number(process.env.BOOK_CACHE_MS || 1000); }
  async function cachedBook(pair, venue, loader) {
    const key = String(venue) + ':' + String(pair);
    const hit = bookCache.get(key);
    const ttl = bookTtl();
    if (ttl > 0 && hit && Date.now() - hit.at < ttl) return hit.book;
    const book = await loader();
    if (book) bookCache.set(key, { at: Date.now(), book });
    return book;
  }
  async function freshCoinbaseBook(pair) {
    try {
      const data = await coinbaseRequest(cfg, 'GET', '/api/v3/brokerage/best_bid_ask?product_ids=' + encodeURIComponent(pair));
      const book = (data.pricebooks || [])[0];
      if (book && book.bids && book.bids[0] && book.asks && book.asks[0]) {
        const bid = parseFloat(book.bids[0].price); const ask = parseFloat(book.asks[0].price);
        if (bid > 0 && ask > 0) return { mid: (bid + ask) / 2, bid, ask, pair, venue: 'coinbase', src: 'rest' };
      }
    } catch { /* fall back to cached book */ }
    return null;
  }
  const poRejects = new Map();
  function poKey(pair, side) { return String(pair) + '|' + String(side || '').toLowerCase(); }
  function notePostOnlyReject(pair, side) {
    const k = poKey(pair, side);
    const now = Date.now();
    const xs = (poRejects.get(k) || []).filter((t) => now - t < 5 * 60 * 1000);
    xs.push(now);
    poRejects.set(k, xs);
  }
  function takePostOnlyBackoff(pair, side) {
    const k = poKey(pair, side);
    const now = Date.now();
    const xs = (poRejects.get(k) || []).filter((t) => now - t < 5 * 60 * 1000);
    if (xs.length < 2) { poRejects.set(k, xs); return false; }
    poRejects.set(k, []);
    const sym = String(pair || '').split(/[-/]/)[0];
    console.log('POSTONLY backoff ' + sym + ' ' + String(side || '').toLowerCase());
    return true;
  }
  async function retryPostOnly(self, pair, side, price, volume, meta, venue, inc) {
    notePostOnlyReject(pair, side);
    let fresh = null;
    try { fresh = venue === 'coinbase' ? await freshCoinbaseBook(pair) : null; } catch { fresh = null; }
    if (!fresh) { try { fresh = await self.getBook(pair, venue); } catch { /* keep the rejected price */ } }
    const retryPx = postOnlyRetryPx({
      side, original: price, freshBid: fresh && fresh.bid, freshAsk: fresh && fresh.ask, inc,
    });
    if (!(retryPx > 0) || Math.abs(retryPx - Number(price)) <= Math.max(Number(inc) || 0, 1e-12) / 2) return null;
    console.log('  post-only retry ' + side + ' ' + pair + ' ' + price + ' -> ' + retryPx);
    return self.limitOrder(pair, side, retryPx, volume, Object.assign({}, meta, { _retried: true }), venue);
  }
  return {
    name,
    loadKeyInfo() {
      if (name === 'coinbase') return loadCoinbaseSigningKey(cfg).alg;
      return null;
    },
    async getProducts(venue = name) {
      if (venue === 'coinbase') {
        let data;
        try { data = await coinbasePublic('/api/v3/brokerage/market/products'); }
        catch { data = await coinbaseRequest(cfg, 'GET', '/api/v3/brokerage/products?product_type=SPOT'); }
        const map = {};
        const q = cfg.quote.toUpperCase();
        for (const p of data.products || []) {
          if (p.is_disabled || p.trading_disabled || p.cancel_only || p.view_only || p.auction_mode) continue;
          if (p.status && String(p.status).toLowerCase() !== 'online') continue;
          const quoteId = (p.quote_currency_id || p.quote_currency || '').toUpperCase();
          if (quoteId !== q) continue;
          const base = (p.base_currency_id || p.base_currency || '').toUpperCase();
          if (!base || STABLECOINS.has(base)) continue;
          const bi = p.base_increment || '0.00000001';
          const qi = p.price_increment || p.quote_increment || '0.01';
          const rec = {
            venue: 'coinbase', pair: p.product_id || (base + '-' + q),
            quoteIncrement: parseFloat(qi) || 0.01, pairDecimals: incrementDecimals(qi), lotDecimals: incrementDecimals(bi),
            ordermin: parseFloat(p.base_min_size || '0') || 0,
            baseMin: parseFloat(p.base_min_size || '0') || 0,
            baseInc: parseFloat(bi) || 0,
            quoteMin: parseFloat(p.quote_min_size || '1') || 1,
            vol24: Number(p.approximate_quote_24h_volume || p.quote_volume_24h || 0) || 0,
          };
          map[base] = rec; pairMeta.set(rec.pair, rec);
        }
        return map;
      }
      if (venue === 'print') return {};
      const pairs = await krakenPublic('AssetPairs');
      const map = {};
      const q = cfg.quote.toUpperCase();
      for (const [k, v] of Object.entries(pairs)) {
        const b = normalizeAsset(v.base || '');
        const qq = normalizeAsset(v.quote || '');
        if (qq !== q) continue;
        if (STABLECOINS.has(b) || KEEP_ASSETS.has(b)) continue;
        const base = b === 'XBT' ? 'BTC' : b;
        const shortable = Array.isArray(v.leverage_sell) && v.leverage_sell.length > 0;
        if (map[base] && (map[base].shortable || !shortable)) continue;
        const buyLev = (Array.isArray(v.leverage_buy) ? v.leverage_buy : []).map(Number).filter((n) => n >= 2);
        const sellLev = (Array.isArray(v.leverage_sell) ? v.leverage_sell : []).map(Number).filter((n) => n >= 2);
        const maxLevBuy = buyLev.length ? Math.max(...buyLev) : 0;
        const maxLevSell = sellLev.length ? Math.max(...sellLev) : 0;
        const rec = { venue: 'kraken', pair: k, altname: v.altname || null, wsname: v.wsname || null, pairDecimals: v.pair_decimals ?? 5, lotDecimals: v.lot_decimals ?? 8, quoteIncrement: 10 ** -(v.pair_decimals ?? 5), ordermin: parseFloat(v.ordermin || '0') || 0, baseMin: parseFloat(v.ordermin || '0') || 0, baseInc: 10 ** -(v.lot_decimals ?? 8), quoteMin: Number(process.env.MIN_ORDER_USD || 1), shortable, leverageSell: v.leverage_sell || [], leverageBuy: v.leverage_buy || [], maxLevBuy, maxLevSell, maxLev: Math.max(maxLevBuy, maxLevSell), levSteps: [...new Set([...buyLev, ...sellLev])].sort((a, b) => b - a) };
        map[base] = rec; pairMeta.set(k, rec); if (v.altname) pairMeta.set(v.altname, rec);
      }
      return map;
    },
    async getBook(pair, venue = name) {
      if (venue === 'coinbase') {
        const ws = coinbaseWsBook(pair);
        if (ws && ws.mid > 0) return { mid: ws.mid, bid: ws.bid, ask: ws.ask, pair, venue, src: 'ws' };
      }
      return cachedBook(pair, venue, async () => {
        if (venue === 'coinbase') {
          try {
            const data = await coinbaseRequest(cfg, 'GET', '/api/v3/brokerage/best_bid_ask?product_ids=' + encodeURIComponent(pair));
            const book = (data.pricebooks || [])[0];
            if (book && book.bids && book.bids[0] && book.asks && book.asks[0]) {
              const bid = parseFloat(book.bids[0].price); const ask = parseFloat(book.asks[0].price);
              rememberCoinbaseBook(pair, bid, ask);
              return { mid: (bid + ask) / 2, bid, ask, pair, venue };
            }
          } catch { /* fallback */ }
          return null;
        }
        const ticker = await krakenPublic('Ticker', { pair });
        const t = ticker[Object.keys(ticker)[0]];
        return { mid: (parseFloat(t.b[0]) + parseFloat(t.a[0])) / 2, bid: parseFloat(t.b[0]), ask: parseFloat(t.a[0]), pair, venue };
      });
    },
    async getBooks(pairs, venue = name) {
      const out = new Map();
      const list = [...new Set((pairs || []).filter(Boolean))];
      if (!list.length) return out;
      if (venue === 'kraken') {
        try {
          const ticker = await krakenPublic('Ticker', { pair: list.join(',') });
          for (const [k, t] of Object.entries(ticker || {})) {
            const bid = parseFloat(t.b[0]); const ask = parseFloat(t.a[0]);
            const rec = { mid: (bid + ask) / 2, bid, ask, pair: k, venue };
            out.set(k, rec);
            for (const p of list) if (p === k || k.includes(p) || p.includes(k)) out.set(p, rec);
          }
        } catch (e) { console.warn('batch ticker', e.message); }
        return out;
      }
      if (venue === 'coinbase') {
        const missing = [];
        for (const p of list) {
          const ws = coinbaseWsBook(p);
          if (ws && ws.mid > 0) out.set(p, { mid: ws.mid, bid: ws.bid, ask: ws.ask, pair: p, venue, src: 'ws' });
          else missing.push(p);
        }
        const chunk = Number(process.env.BOOK_BATCH || 25);
        for (let i = 0; i < missing.length; i += chunk) {
          const part = missing.slice(i, i + chunk);
          const qs = part.map((id) => 'product_ids=' + encodeURIComponent(id)).join('&');
          try {
            const data = await coinbaseRequest(cfg, 'GET', '/api/v3/brokerage/best_bid_ask?' + qs);
            for (const book of data.pricebooks || []) {
              if (!(book.bids && book.bids[0] && book.asks && book.asks[0])) continue;
              const bid = parseFloat(book.bids[0].price);
              const ask = parseFloat(book.asks[0].price);
              rememberCoinbaseBook(book.product_id, bid, ask);
              const rec = { mid: (bid + ask) / 2, bid, ask, pair: book.product_id, venue, src: 'rest-batch' };
              out.set(book.product_id, rec);
              for (const p0 of part) {
                if (p0 === book.product_id || p0.replace('-USDC','-USD') === String(book.product_id).replace('-USDC','-USD')) out.set(p0, rec);
              }
            }
          } catch (e) { console.warn('book batch', e.message); }
        }
        return out;
      }
      for (const p of list) {
        try { const b = await this.getBook(p, venue); if (b) out.set(p, b); } catch { /* ignore */ }
        await sleep(cfg.rateLimitMs || 200);
      }
      return out;
    },
    async _touchThenMarket(pair, side, volume, quoteAmount, venue) {
      if (this.disableTouch) return { remainVol: volume, remainQuote: quoteAmount, filled: 0 };
      if (venue === 'kraken' && process.env.MARKET_TOUCH_KRAKEN !== '1') {
        return { remainVol: volume, remainQuote: quoteAmount, filled: 0 };
      }
      const waitMs = Number(process.env.MARKET_TOUCH_WAIT_MS || 0);
      if (!['1', 'true', 'yes'].includes(String(process.env.ALLOW_MARKET_EXIT || '0').toLowerCase())) {
        return { remainVol: volume, remainQuote: quoteAmount, filled: 0 };
      }
      if (!(waitMs > 0) || cfg.dryRun) return { remainVol: volume, remainQuote: quoteAmount, filled: 0 };
      let book;
      try { book = await this.getBook(pair, venue); } catch { book = null; }
      if (!book) return { remainVol: volume, remainQuote: quoteAmount, filled: 0 };
      const px = side === 'buy' ? book.bid : book.ask;
      if (!(px > 0)) return { remainVol: volume, remainQuote: quoteAmount, filled: 0 };
      let vol = Number(volume);
      if (!(vol > 0) && quoteAmount > 0) vol = Number(quoteAmount) / px;
      if (!(vol > 0)) return { remainVol: 0, remainQuote: 0, filled: 0 };
      console.log('  TOUCH ' + side + ' ' + pair + ' ' + vol + ' @ ' + px + ' wait ' + waitMs + 'ms');
      const r = await this.limitOrder(pair, side, px, vol, { level: 0 }, venue);
      const id = r && r.order_id;
      if (!id) return { remainVol: vol, remainQuote: quoteAmount, filled: 0 };
      const t0 = Date.now();
      let st = null;
      while (Date.now() - t0 < waitMs) {
        await sleep(1000);
        st = await this.getOrderStatus(id, venue);
        const s = String((st && st.status) || '').toUpperCase();
        if (s === 'FILLED' || s === 'CANCELLED' || s === 'EXPIRED' || s === 'FAILED') break;
      }
      try { await this.cancelOrder(id, venue); } catch { /* done */ }
      st = (await this.getOrderStatus(id, venue)) || st;
      const filled = Number((st && st.filledSize) || 0);
      const filledVal = Number((st && st.filledValue) || filled * px);
      const remainVol = Math.max(0, vol - filled);
      let remainQuote = quoteAmount;
      if (quoteAmount != null) remainQuote = Math.max(0, Number(quoteAmount) - filledVal);
      console.log('  TOUCH filled ' + filled + ' remain ' + remainVol);
      return { remainVol, remainQuote, filled };
    },
    async marketBuy(pair, volume, quoteAmount = null, venue = name) {
      if (!['1', 'true', 'yes'].includes(String(process.env.ALLOW_MARKET_EXIT || '0').toLowerCase())) {
        console.log('  skip MARKET BUY ' + pair + ' ALLOW_MARKET_EXIT=0');
        return null;
      }
      const sq = quoteAmount != null ? safeQuoteSize(cfg, quoteAmount) : null;
      if (cfg.dryRun) { console.log('[DRY] MARKET BUY', venue, pair); return { ok: true }; }
      const touch = await this._touchThenMarket(pair, 'buy', volume, sq, venue);
      if (!(touch.remainVol > 0) && !(touch.remainQuote > 0)) return { ok: true, touched: true };
      volume = touch.remainVol;
      const useQ = touch.remainQuote != null ? touch.remainQuote : sq;
      if (venue === 'coinbase') {
        const order_configuration = useQ != null ? { market_market_ioc: { quote_size: String(useQ) } } : { market_market_ioc: { base_size: String(volume) } };
        try {
          const res = await coinbaseRequest(cfg, 'POST', '/api/v3/brokerage/orders', { client_order_id: randomUUID(), product_id: pair, side: 'BUY', order_configuration });
          if (res.success === false || res.error_response) { console.error('MARKET BUY FAIL', res.error_response || res); return null; }
          return res;
        } catch (e) { console.error(e.message); return null; }
      }
      return krakenPrivate(cfg, 'AddOrder', { pair, type: 'buy', ordertype: 'market', volume: String(volume) });
    },
    async marketSell(pair, volume, venueOrOpts = name) {
      let venue = name;
      let reason = '';
      if (venueOrOpts && typeof venueOrOpts === 'object') {
        venue = venueOrOpts.venue || name;
        reason = String(venueOrOpts.reason || '');
      } else if (typeof venueOrOpts === 'string') venue = venueOrOpts;
      const stranded = reason === 'stranded' && ['1', 'true', 'yes'].includes(String(process.env.STRANDED_TAKER || '0').toLowerCase());
      if (!stranded && !['1', 'true', 'yes'].includes(String(process.env.ALLOW_MARKET_EXIT || '0').toLowerCase())) {
        console.log('  skip MARKET SELL ' + pair + ' ALLOW_MARKET_EXIT=0');
        return null;
      }
      if (cfg.dryRun) { console.log('[DRY] MARKET SELL', venue, pair, volume, reason); return { ok: true }; }
      if (!stranded) {
        const touch = await this._touchThenMarket(pair, 'sell', volume, null, venue);
        if (!(touch.remainVol > 0)) return { ok: true, touched: true };
        volume = touch.remainVol;
      }
      if (venue === 'coinbase') {
        try {
          const res = await coinbaseRequest(cfg, 'POST', '/api/v3/brokerage/orders', { client_order_id: randomUUID(), product_id: pair, side: 'SELL', order_configuration: { market_market_ioc: { base_size: String(volume) } } });
          if (res.success === false || res.error_response) { console.error('MARKET SELL FAIL', res.error_response || res); return null; }
          return res;
        } catch (e) { console.error(e.message); return null; }
      }
      return krakenPrivate(cfg, 'AddOrder', { pair, type: 'sell', ordertype: 'market', volume: String(volume) });
    },
    async limitOrder(pair, side, price, volume, meta = {}, venue = name) {
      const info = pairMeta.get(pair);
      const isSell = String(side).toLowerCase() === 'sell';
      const base = String(pair).split(/[-/]/)[0].toUpperCase();
      let heldReserve = null;
      const releaseReserve = (keepId) => {
        if (!heldReserve) return;
        dropReservation(heldReserve);
        heldReserve = null;
        if (keepId) reserveSell(base, volume, keepId);
      };
      const levN = Number(meta.leverage) || 0;
      const reducing = !!(meta.reduceOnly || meta.marginClose);
      const marginSell = isSell && !!(meta.marginShort || reducing || levN > 0);
      if (reducing || marginSell) {
        const quoteMin0 = Number((info && info.quoteMin) || process.env.MIN_ORDER_USD || 1);
        const minV0 = Number((info && (info.baseMin || info.ordermin)) || 0);
        let vol = Number(volume);
        const cap = Number(meta.positionQty);
        if (reducing && Number.isFinite(cap)) {
          if (!(cap > 0)) return { skipped: 'pos', sellable: 0 };
          if (vol > cap + 1e-12) {
            const next = formatVolume(cap, info && info.lotDecimals);
            console.log('  ' + (isSell ? 'SELL' : 'BUY') + ' CLAMP ' + base + ' want=' + volume + ' pos=' + cap);
            vol = Number(next);
          }
        }
        if (!(vol > 0) || vol + 1e-12 < minV0 || vol * Number(price) + 1e-12 < quoteMin0) {
          return { skipped: 'belowMin' };
        }
        volume = vol;
      } else if (isSell) {
        const quoteMin0 = Number((info && info.quoteMin) || process.env.MIN_ORDER_USD || 1);
        const minV0 = Number((info && (info.baseMin || info.ordermin)) || 0);
        if (!(Number(volume) > 0) || Number(volume) + 1e-12 < minV0 || Number(volume) * Number(price) + 1e-12 < quoteMin0) {
          return { skipped: 'belowMin', sellable: sellable(base), reserved: reserved(base) };
        }
        const free = sellable(base);
        if (Number.isFinite(free) && Number(volume) > free + 1e-12) {
          const next = formatVolume(free, info && info.lotDecimals);
          const quoteMin = Number((info && info.quoteMin) || process.env.MIN_ORDER_USD || 1);
          const minV = Number((info && (info.baseMin || info.ordermin)) || 0);
          const notional = Number(next) * Number(price);
          if (!(Number(next) > 0) || Number(next) + 1e-12 < minV || notional + 1e-12 < quoteMin) {
            const openSell = [...orderRegistry.values()].some((rec) => {
              if (!rec || rec.status !== 'open' || String(rec.side || '').toLowerCase() !== 'sell') return false;
              const sym = String(rec.symbol || String(rec.pair || '').split(/[-/]/)[0] || '').toUpperCase();
              return sym === base;
            });
            if (!meta._reset && snapshotAgeMs() < 10000 && !openSell) {
              const snap = reservationSnap();
              const n = (snap.nBy && snap.nBy[base]) || 0;
              const q = (snap.qty && snap.qty[base]) || 0;
              if (n > 0) {
                dropSymbolReservations(base);
                console.log('  RESERVE RESET ' + base + ' n=' + n + ' qty=' + q);
                return this.limitOrder(pair, side, price, volume, Object.assign({}, meta, { _reset: true }), venue);
              }
            }
            const k = pair;
            const now = Date.now();
            if (now - (this._clampAt && this._clampAt[k] || 0) > 20000) {
              this._clampAt = this._clampAt || {};
              this._clampAt[k] = now;
              console.log('  SELL CLAMP ' + base + ' want=' + volume + ' free=' + (Number.isFinite(free) ? free : 'na'));
            }
            return { skipped: 'free', sellable: free, reserved: reserved(base) };
          }
          volume = next;
        }
        heldReserve = 'pend-' + randomUUID();
        reserveSell(base, volume, heldReserve);
      }
      const inc = (info && info.quoteIncrement) || (info && info.pairDecimals != null ? 10 ** -info.pairDecimals : 0.01);
      let px = snapToIncrement(price, inc);
      let bookSnap = null;
      if (cfg.postOnly) {
        try {
          // The websocket book can be up to 120s old. On a fast drop a stale ask let a
          // post-only buy through above the live ask (TRIA 00:00:50Z, INVALID_LIMIT_PRICE_POST_ONLY).
          bookSnap = venue === 'coinbase' ? await freshCoinbaseBook(pair) : null;
          if (!bookSnap) bookSnap = await this.getBook(pair, venue);
          if (bookSnap) {
            if (side.toLowerCase() === 'buy' && px >= bookSnap.ask) px = snapToIncrement(bookSnap.bid, inc);
            if (side.toLowerCase() === 'sell' && px <= bookSnap.bid) px = snapToIncrement(bookSnap.ask, inc);
          }
        } catch { /* keep */ }
      }
      price = px;
      const failCtx = (err) => {
        releaseReserve(null);
        const msg = String(err && err.message || err || '');
        const k = venue + ':' + pair + ':' + side;
        const now = Date.now();
        if (now - (failCtx._at && failCtx._at[k] || 0) < 15000) return;
        failCtx._at = failCtx._at || {};
        failCtx._at[k] = now;
        console.error('LIMIT FAIL id=none', venue, pair, side, 'L' + (meta.level || ''), volume, '@', price, msg);
        noteLimitFail(msg);
        if (/insufficient/i.test(msg)) {
          coolSide(pair, side);
          invalidateLiveCache();
        }
      };
      if (cfg.postOnly && !meta._retried && takePostOnlyBackoff(pair, side)) {
        releaseReserve(null);
        return { skipped: 'backoff', error: 'postonly-backoff' };
      }
      if (cfg.dryRun) {
        const id = 'dry-' + randomUUID().slice(0, 8);
        if (isSell) releaseReserve(id);
        orderRegistry.set(id, { pair, side, level: meta.level, status: 'open', price, size: volume, venue });
        return { order_id: id };
      }
      if (venue === 'coinbase') {
        try {
          const res = await coinbaseRequest(cfg, 'POST', '/api/v3/brokerage/orders', {
            client_order_id: meta.clientOrderId || randomUUID(), product_id: pair, side: side.toUpperCase(),
            order_configuration: { limit_limit_gtc: { base_size: String(volume), limit_price: String(price), post_only: cfg.postOnly } },
          });
          if (res.success === false || res.error_response) {
            const msg = JSON.stringify(res.error_response || res);
            if (isSell && !marginSell && !meta._settleRetry && /insufficient/i.test(msg)) {
              releaseReserve(null);
              await sleep(Number(process.env.SELL_SETTLE_MS || 3000));
              invalidateLiveCache();
              const fresh = sellable(base);
              const next = formatVolume(Math.min(Number(volume), Number(fresh)), info && info.lotDecimals);
              const quoteMin = Number((info && info.quoteMin) || process.env.MIN_ORDER_USD || 1);
              const minV = Number((info && (info.baseMin || info.ordermin)) || 0);
              console.log('  SELL RETRY ' + base + ' ' + volume + ' -> ' + next + ' free=' + fresh);
              if (Number(next) > 0 && Number(next) + 1e-12 >= minV && Number(next) * Number(price) + 1e-12 >= quoteMin) {
                return this.limitOrder(pair, side, price, next, Object.assign({}, meta, { _settleRetry: true }), venue);
              }
              coolSide(pair, 'sell');
              noteLimitFail(msg);
              return { skipped: 'belowMin', sellable: fresh, reserved: reserved(base), error: msg };
            }
            failCtx(res.error_response || res);
            if (cfg.postOnly && !meta._retried && /POST_ONLY|INVALID_LIMIT_PRICE|post[-_ ]only/i.test(msg)) {
              const again = await retryPostOnly(this, pair, side, price, volume, meta, venue, inc);
              if (again) return again;
            }
            return { error: msg };
          }
          const oid = (res.success_response && res.success_response.order_id) || res.order_id;
          if (oid) {
            orderRegistry.set(oid, { pair, symbol: base, side, level: meta.level, status: 'open', price, size: volume, venue, placedAt: Date.now() });
            if (isSell) {
              releaseReserve(oid);
              invalidateLiveCache();
            }
          } else releaseReserve(null);
          return { order_id: oid };
        } catch (e) {
        const msg = String(e.message || e);
        if (isSell && !marginSell && !meta._settleRetry && /insufficient/i.test(msg)) {
          releaseReserve(null);
          await sleep(Number(process.env.SELL_SETTLE_MS || 3000));
          invalidateLiveCache();
          const fresh = sellable(base);
          const next = formatVolume(Math.min(Number(volume), Number(fresh)), info && info.lotDecimals);
          const quoteMin = Number((info && info.quoteMin) || process.env.MIN_ORDER_USD || 1);
          const minV = Number((info && (info.baseMin || info.ordermin)) || 0);
          if (Number(next) > 0 && Number(next) + 1e-12 >= minV && Number(next) * Number(price) + 1e-12 >= quoteMin) {
            return this.limitOrder(pair, side, price, next, Object.assign({}, meta, { _settleRetry: true }), venue);
          }
          coolSide(pair, 'sell');
          noteLimitFail(msg);
          return { error: msg, skipped: 'belowMin', sellable: fresh };
        }
        failCtx(msg);
        return { error: msg };
      }
      }
      try {
        const params = { pair, type: side.toLowerCase(), ordertype: 'limit', price: String(price), volume: String(volume) };
        if (cfg.postOnly) params.oflags = 'post';
        if (meta.userref) params.userref = String(meta.userref);
        if (meta.reduceOnly) params.reduce_only = true;
        const lev = meta.leverage != null ? Number(meta.leverage) : Number(cfg.marginLeverage || process.env.MARGIN_LEVERAGE || 0);
        if (lev >= 2) params.leverage = String(lev);
        const r = await krakenPrivate(cfg, 'AddOrder', params);
        const oid = r.txid && r.txid[0];
        if (oid) {
          orderRegistry.set(oid, { pair, side, level: meta.level, status: 'open', price, size: volume, venue });
          if (isSell) releaseReserve(oid);
        } else releaseReserve(null);
        return { order_id: oid };
      } catch (e) {
        const msg = String(e.message || e);
        if (isSell && !marginSell && !meta._settleRetry && /insufficient/i.test(msg)) {
          releaseReserve(null);
          await sleep(Number(process.env.SELL_SETTLE_MS || 3000));
          invalidateLiveCache();
          const fresh = sellable(base);
          const next = formatVolume(Math.min(Number(volume), Number(fresh)), info && info.lotDecimals);
          const quoteMin = Number((info && info.quoteMin) || process.env.MIN_ORDER_USD || 1);
          const minV = Number((info && (info.baseMin || info.ordermin)) || 0);
          if (Number(next) > 0 && Number(next) + 1e-12 >= minV && Number(next) * Number(price) + 1e-12 >= quoteMin) {
            return this.limitOrder(pair, side, price, next, Object.assign({}, meta, { _settleRetry: true }), venue);
          }
          coolSide(pair, 'sell');
          noteLimitFail(msg);
          return { error: msg, skipped: 'belowMin', sellable: fresh };
        }
        failCtx(msg);
        if (cfg.postOnly && !meta._retried && /post.?only|invalid.*price/i.test(msg)) {
          const again = await retryPostOnly(this, pair, side, price, volume, meta, venue, inc);
          if (again) return again;
        }
        return { error: msg };
      }
    },
    async getOrderStatus(orderId, venue = name) {
      if (!orderId) return null;
      if (String(orderId).startsWith('dry-')) return { status: (orderRegistry.get(orderId) || {}).status || 'open' };
      if (cfg.useUserWebsocket && process.env.COINBASE_REST_STATUS !== '1' && process.env.KRAKEN_REST_STATUS !== '1') {
        const rec = orderRegistry.get(orderId);
        if (rec && !rec.needFee) {
          return {
            status: String(rec.status || 'open').toUpperCase(),
            filledSize: rec.filledSize || 0,
            filledValue: rec.filledValue || 0,
            fee: rec.fee || 0,
            avgPrice: rec.avgPrice || rec.price || 0,
          };
        }
      }
      if (venue === 'coinbase') {
        try {
          const res = await coinbaseRequest(cfg, 'GET', '/api/v3/brokerage/orders/historical/' + orderId);
          const o = res.order || res;
          const st0 = String(o.status || '').toUpperCase();
          let fills = [];
          if (st0.indexOf('FILL') >= 0 || (orderRegistry.get(orderId) || {}).needFee) {
            try {
              const fl = await coinbaseRequest(cfg, 'GET', '/api/v3/brokerage/orders/historical/fills?order_ids=' + encodeURIComponent(orderId) + '&limit=100');
              fills = fl.fills || [];
            } catch { fills = []; }
          }
          const taker = fills.some((f) => String(f.liquidity_indicator || '').toUpperCase() === 'TAKER');
          const fee = coinbaseFee(o, fills);
          if (!(fee > 0) && st0.indexOf('FILL') >= 0 && !getOrderStatus._feeWarned) {
            getOrderStatus._feeWarned = true;
            console.warn('fills lookup empty fee', orderId, 'n=' + fills.length);
          }
          return { status: st0, raw: o, filledSize: money(o.filled_size), filledValue: money(o.filled_value), fee, avgPrice: money(o.average_filled_price), taker };
        } catch { return null; }
      }
      try {
        const r = await krakenPrivate(cfg, 'QueryOrders', { txid: orderId });
        const o = r[orderId];
        if (!o) return null;
        const map = { closed: 'FILLED', open: 'OPEN', canceled: 'CANCELLED', expired: 'EXPIRED' };
        return { status: map[o.status] || String(o.status).toUpperCase(), raw: o, filledSize: parseFloat(o.vol_exec || 0) || 0, filledValue: parseFloat(o.cost || 0) || 0, fee: parseFloat(o.fee || 0) || 0, avgPrice: parseFloat(o.price || 0) || 0 };
      } catch { return null; }
    },
    async listOpen(venue = name) {
      if (venue !== 'coinbase') return [];
      try {
        const open = await coinbaseRequest(cfg, 'GET', '/api/v3/brokerage/orders/historical/batch?order_status=OPEN&limit=100');
        return open.orders || [];
      } catch (e) { console.warn('list open', e.message); return null; }
    },
    async cancelAll(venue = name) {
      clearReservations();
      try { invalidateLiveCache(); } catch { /* ignore */ }
      if (cfg.dryRun) return;
      if (venue === 'coinbase') {
        try {
          const open = await coinbaseRequest(cfg, 'GET', '/api/v3/brokerage/orders/historical/batch?order_status=OPEN&limit=100');
          const ids = (open.orders || []).map((o) => o.order_id).filter(Boolean);
          if (ids.length) await coinbaseRequest(cfg, 'POST', '/api/v3/brokerage/orders/batch_cancel', { order_ids: ids });
        } catch (e) { console.warn(e.message); }
        return;
      }
      try { await krakenPrivate(cfg, 'CancelAll'); } catch (e) { console.warn(e.message); }
    },
    async cancelOrder(orderId, venue = name) {
      if (orderId) dropReservation(orderId);
      try { invalidateLiveCache(); } catch { /* ignore */ }
      if (!orderId || String(orderId).startsWith('dry-') || cfg.dryRun) return;
      if (venue === 'coinbase') { try { await coinbaseRequest(cfg, 'POST', '/api/v3/brokerage/orders/batch_cancel', { order_ids: [orderId] }); } catch { /* ignore */ } return; }
      try { await krakenPrivate(cfg, 'CancelOrder', { txid: orderId }); } catch { /* ignore */ }
    },
    async cancelPair(pair, venue = name) {
      const base = String(pair || '').split(/[-/]/)[0];
      if (base) dropSymbolReservations(base);
      try { invalidateLiveCache(); } catch { /* ignore */ }
      if (venue === 'coinbase') {
        try {
          const open = await coinbaseRequest(cfg, 'GET', '/api/v3/brokerage/orders/historical/batch?product_ids=' + encodeURIComponent(pair) + '&order_status=OPEN&limit=50');
          const ids = (open.orders || []).filter((o) => o.product_id === pair).map((o) => o.order_id).filter(Boolean);
          if (ids.length) await coinbaseRequest(cfg, 'POST', '/api/v3/brokerage/orders/batch_cancel', { order_ids: ids });
        } catch (e) { console.warn(e.message); }
        return;
      }
      const open = await krakenPrivate(cfg, 'OpenOrders');
      for (const [txid, order] of Object.entries(open.open || {})) {
        if ((order.descr && order.descr.pair === pair) || String((order.descr && order.descr.order) || '').includes(pair)) {
          try { await krakenPrivate(cfg, 'CancelOrder', { txid }); } catch { /* ignore */ }
          await sleep(cfg.rateLimitMs);
        }
      }
    },
  };
}
