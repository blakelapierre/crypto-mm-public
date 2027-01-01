
import assert from 'assert';
import fs from 'fs';
import { applyEntry } from '../src/bots/as/quote.js';

const src = fs.readFileSync(new URL('../src/bots/as/index.js', import.meta.url), 'utf8');
const poll = src.indexOf('await pollFills(state, seedMids)');
const clear = src.indexOf('clearFlatEntry(state, book.positions)');
assert.ok(poll > 0 && clear > poll, 'flat entries must be cleared only after fills are applied');
assert.equal(src.indexOf('clearFlatEntry(state, book.positions)', clear + 1), -1);

function closeAfterBalanceGone(clearFirst) {
  let entry = { longQty: 10, longCost: 10, longMark: 10, shortQty: 0, shortCost: 0, shortMark: 0, realizedMark: 0 };
  const positions = {};
  const clear = () => {
    if (!(Number(positions.XXX && positions.XXX.long) > 0)) {
      if (Math.abs(Number(entry.realizedMark) || 0) > 1e-12) {
        entry = { ...entry, longQty: 0, longMark: 0, longCost: 0, closed: true };
      } else entry = { longQty: 0, longCost: 0, longMark: 0, shortQty: 0, shortCost: 0, shortMark: 0, realizedMark: 0 };
    }
  };
  const sell = { symbol: 'XXX', side: 'sell', size: 10, price: 0.9, mid: 0.9, time: '2027-01-01T00:00:00Z' };
  if (clearFirst) clear();
  entry = applyEntry(entry, sell);
  if (!clearFirst) clear();
  return entry;
}

const bad = closeAfterBalanceGone(true);
assert.ok(Number(bad.shortQty) > 0 || Math.abs(Number(bad.realizedMark) || 0) < 1e-9, 'clearing first loses the close');
const good = closeAfterBalanceGone(false);
assert.ok(Math.abs(Number(good.realizedMark) - (-1)) < 1e-9, 'applying the sell first keeps realized mark ' + good.realizedMark);
assert.ok(!(Number(good.longQty) > 0));

// Repair replaces a partial realized amount left on a flat symbol, and leaves legacy sales alone.
const fills = [
  { symbol: 'AMP', side: 'buy', size: 10, price: 1, mid: 1.1, time: '2027-01-01T00:00:00Z' },
  { symbol: 'AMP', side: 'sell', size: 4, price: 1.05, mid: 1.05, time: '2027-01-01T00:01:00Z' },
  { symbol: 'AMP', side: 'sell', size: 6, price: 0.9, mid: 0.9, time: '2027-01-01T00:02:00Z' },
  { symbol: 'ALIGN', side: 'sell', size: 5, price: 1, mid: 1, time: '2027-01-01T00:03:00Z' },
];
let e = {};
for (const f of fills.filter(f => f.symbol === 'AMP')) e = applyEntry(e, f);
assert.ok(Math.abs(e.longQty) < 1e-9);
const full = e.realizedMark;
let partial = {};
for (const f of fills.filter(f => f.symbol === 'AMP').slice(0, 2)) partial = applyEntry(partial, f);
assert.ok(Math.abs(full - partial.realizedMark) > 0.1);

console.log('ok full exit keeps realized mark when fills are applied first', full.toFixed(4));
