
import { collapseDuplicateJumpPending, openPending, displayCapital } from '../src/bots/as/quote.js';
import assert from 'assert';

const t0 = 1798767835185;
let st = {
  startEquity: 22.23148115649486,
  originEquity: 4.071954156494856,
  capitalBaseline: 22.23148115649486,
  lifetimeTransfers: 18.159527,
  pendingShift: 0,
  transferPendingQueue: [],
};
// simulate two opens of same jump if guard absent: call openPending twice
const a = openPending(st, 28.947906, 'jump', t0);
assert.equal(a.opened, true);
const b = openPending(a.state, 28.947906, 'jump', t0 + 194);
assert.equal(b.opened, false, 'second identical jump should be ignored');
assert.equal(b.state.transferPendingQueue.length, 1);

// existing duplicate queue like production
const dup = {
  startEquity: 80.12729315649486,
  originEquity: 4.071954156494856,
  capitalBaseline: 80.12729315649486,
  lifetimeTransfers: 76.055339,
  pendingShift: 57.89581199999999,
  transferPendingQueue: [
    { usd: 28.947905999999996, at: 1798767835379, since: 1798767835379, source: 'jump', id: 'a' },
    { usd: 28.947905999999996, at: 1798767835185, since: 1798767835185, source: 'jump', id: 'b' },
  ],
};
const c = collapseDuplicateJumpPending(dup, 15000);
assert.equal(c.removed, 1);
assert.equal(c.state.transferPendingQueue.length, 1);
assert.ok(Math.abs(c.state.pendingShift - 28.947905999999996) < 1e-6, 'pendingShift ' + c.state.pendingShift);
assert.ok(Math.abs(c.state.startEquity - (80.12729315649486 - 28.947905999999996)) < 1e-6, 'start ' + c.state.startEquity);
assert.ok(Math.abs(displayCapital(c.state) - 22.23148115649486) < 1e-4, 'display ' + displayCapital(c.state));
const again = collapseDuplicateJumpPending(c.state, 15000);
assert.equal(again.removed, 0);

// different amounts are not duplicates
const two = {
  startEquity: 30, originEquity: 4, capitalBaseline: 30, lifetimeTransfers: 26, pendingShift: 12,
  transferPendingQueue: [
    { usd: 5, at: t0, since: t0, source: 'jump' },
    { usd: 7, at: t0 + 100, since: t0 + 100, source: 'jump' },
  ],
};
assert.equal(collapseDuplicateJumpPending(two, 15000).removed, 0);
console.log('ok duplicate jump pending');
