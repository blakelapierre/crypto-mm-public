import assert from 'assert';
import { openPending, settleTransfer, displayCapital, recordAutoFill, autoTransferSnapshot, checkAutoTransfers, pnlResidual } from '../src/bots/as/quote.js';

const t0 = 1798767835185;
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6, (msg || '') + ' ' + a + ' != ' + b);
const book = (long) => ({ positions: { XXX: { long, short: 0, mid: 2 } } });

function start() {
  const s = { startEquity: 22, originEquity: 22, capitalBaseline: 22, lifetimeTransfers: 0, transfers: 0, pendingShift: 0, transferPendingQueue: [], seenLedgers: {} };
  s.autoXferBase = autoTransferSnapshot(s, book(5), 12);
  return s;
}
function open(s, usd, t = t0) {
  const r = openPending(s, usd, 'jump', t);
  assert.equal(r.opened, true);
  return r.state;
}
function check(s, cash, long, i, fresh = true) {
  return checkAutoTransfers(s, autoTransferSnapshot(s, book(long), cash), t0 + i * 20000, { fresh, ccy: 'USDC' });
}

// Deposit: duplicate detection is ignored, then the deposit settles once after 3 checks.
{
  let s = open(start(), 28.947906);
  assert.equal(openPending(s, 28.947906, 'jump', t0 + 15000).opened, false);
  near(displayCapital(s), 22);
  for (let i = 1; i <= 2; i++) {
    const r = check(s, 40.947906, 5, i);
    assert.equal(r.settled.length, 0);
    s = r.state;
  }
  const r = check(s, 40.947906, 5, 3);
  assert.equal(r.settled.length, 1);
  assert.equal(r.settled[0].type, 'deposit');
  s = r.state;
  near(displayCapital(s), 50.947906);
  near(s.transfers, 28.947906);
  near(s.pendingShift, 0);
  assert.equal(s.transferPendingQueue.length, 0);
  const again = check(s, 40.947906, 5, 4);
  assert.equal(again.settled.length, 0);
  near(displayCapital(again.state), 50.947906);
  assert.equal(settleTransfer(s, r.settled[0]).booked, false);
  assert.equal(openPending(s, 28.947906, 'jump', t0 + 14000).opened, false, 'dedupe survives settlement');
  const xfer = s.startEquity - s.originEquity - s.pendingShift;
  near(pnlResidual({ equity: 50.947906, startEquity: s.startEquity, transfers: s.transfers - xfer }), 0);
}

// Withdrawal, including withdrawing all cash.
for (const amount of [5, 12]) {
  let s = open(start(), -amount);
  let r;
  for (let i = 1; i <= 3; i++) { r = check(s, 12 - amount, 5, i); s = r.state; }
  assert.equal(r.settled.length, 1);
  assert.equal(r.settled[0].type, 'withdrawal');
  near(displayCapital(s), 22 - amount);
  near(s.transfers, -amount);
}

// Cash that reverts resets the consecutive count.
{
  let s = open(start(), 10);
  s = check(s, 22, 5, 1).state;
  s = check(s, 22, 5, 2).state;
  s = check(s, 12, 5, 3).state;
  assert.equal(s.autoXferChecks, 0);
  s = check(s, 22, 5, 4).state;
  s = check(s, 22, 5, 5, false).state;
  assert.equal(s.autoXferChecks, 0);
  for (let i = 6; i <= 7; i++) { const r = check(s, 22, 5, i); assert.equal(r.settled.length, 0); s = r.state; }
  assert.equal(check(s, 22, 5, 8).settled.length, 1);
}

// A late fill or an inventory change means the cash move was not a cash-only transfer.
{
  let sold = open(start(), 4);
  recordAutoFill(sold, { symbol: 'XXX', side: 'sell', size: 2, price: 2, fee: 0, feeCcy: 'USDC' });
  for (let i = 1; i <= 5; i++) {
    const r = check(sold, 16, 3, i);
    assert.equal(r.settled.length, 0);
    sold = r.state;
  }
  let unreported = open(start(), 4);
  for (let i = 1; i <= 5; i++) {
    const r = check(unreported, 16, 3, i);
    assert.equal(r.settled.length, 0);
    unreported = r.state;
  }
}

// A real deposit still settles if an ordinary trade happens during confirmation.
{
  let s = open(start(), 10);
  recordAutoFill(s, { symbol: 'XXX', side: 'buy', size: 2, price: 2, fee: 0.02, feeCcy: 'USDC' });
  let r;
  for (let i = 1; i <= 3; i++) { r = check(s, 22 - 4.02, 7, i); s = r.state; }
  assert.equal(r.settled.length, 1);
  near(displayCapital(s), 32);
}

// Manual booking first removes the pending entry; nothing is booked again.
{
  let s = open(start(), 10);
  s = settleTransfer(s, { id: 'control-1', usd: 10, source: 'control' }).state;
  for (let i = 1; i <= 4; i++) {
    const r = check(s, 22, 5, i);
    assert.equal(r.settled.length, 0);
    s = r.state;
  }
  near(displayCapital(s), 32);
  near(s.transfers, 10);
}

// Legacy pending entries without a baseline stay pending.
{
  let s = open(start(), 10);
  s.autoXferBase = null;
  for (let i = 1; i <= 4; i++) { const r = check(s, 22, 5, i); assert.equal(r.settled.length, 0); s = r.state; }
}

// Two distinct deposits more than 15 seconds apart are both kept.
{
  let s = open(start(), 10);
  const b = openPending(s, 10, 'jump', t0 + 20000);
  assert.equal(b.opened, true);
  s = b.state;
  let r;
  for (let i = 2; i <= 4; i++) { r = check(s, 32, 5, i); s = r.state; }
  assert.equal(r.settled.length, 2);
  near(displayCapital(s), 42);
}

console.log('ok automatic deposit and withdrawal settlement');
