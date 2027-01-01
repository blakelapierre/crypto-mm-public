import assert from 'assert';
import { nameCapBidRoom } from '../src/bots/as/quote.js';

// No cap configured: no limit.
assert.equal(nameCapBidRoom({ cap: 0, heldUsd: 5 }), Infinity);

// Nothing held: the whole cap is available to the bid.
assert.equal(nameCapBidRoom({ cap: 11, heldUsd: 0 }), 11);

// Held inventory counts: $6 held of an $11 cap leaves $5 for the bid.
assert.equal(nameCapBidRoom({ cap: 11, heldUsd: 6 }), 5);

// Held at or above the cap: no new bid.
assert.equal(nameCapBidRoom({ cap: 11, heldUsd: 11 }), 0);
assert.equal(nameCapBidRoom({ cap: 11, heldUsd: 14 }), 0);

// Repeated buys into a falling coin: each fill adds to held, room shrinks, total never exceeds cap.
let held = 0;
const cap = 0.5 * 22; // 50% of $22 equity
for (let i = 0; i < 20; i++) {
  const room = nameCapBidRoom({ cap, heldUsd: held });
  const bid = Math.min(1.6, room);
  assert.ok(held + bid <= cap + 1e-9, 'held ' + held + ' + bid ' + bid + ' exceeds cap ' + cap);
  held += bid; // bid fills
}
assert.ok(Math.abs(held - cap) < 1e-9);

console.log('ok per-coin cap counts held inventory');
