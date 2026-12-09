import test from 'node:test';
import assert from 'node:assert/strict';
import { ByteMeter } from '../budget/meter.js';
import { BriefShelf } from '../budget/shelf.js';
import { Conditions } from '../intent/conditions.js';
import { Departures } from '../navigation/departures.js';
import { NavigationDesk } from '../navigation/open.js';
import { PassageSamples } from '../navigation/comparison.js';

const a = { key: 'a/day', bytes: 90, revision: '1', ttlMs: 1000 };
const b = { ...a, key: 'b/day' };

function deferredPaint() {
  let resolve;
  const settled = new Promise(resolvePromise => {
    resolve = resolvePromise;
  });
  return { paint: () => settled, resolve: () => resolve() };
}

function fixture({ paint = async () => {} } = {}) {
  let time = 0;
  const now = () => ++time;
  const conditions = new Conditions();
  const meter = new ByteMeter(180, 2);
  const shelf = new BriefShelf({ capacity: 2, now });
  const flights = [];
  const events = [];
  const shown = [];
  const samples = new PassageSamples();
  const emit = (type, data) => events.push({ type, data });
  const transport = {
    start(selection, purpose, profile, progress = () => {}) {
      const pending = Promise.withResolvers();
      const id = 'run.' + (flights.length + 1);
      const flight = {
        id,
        key: selection.key,
        done: pending.promise,
        purpose,
        profile,
        progress,
        cancel: () => pending.reject(new Error('closed')),
        complete: () => {
          progress(selection.bytes);
          pending.resolve({ id, brief: { ...selection } });
        },
      };
      flights.push(flight);
      return flight;
    },
  };
  const departures = new Departures({ meter, shelf, conditions, transport, emit });
  const desk = new NavigationDesk({
    shelf, transport, conditions, now, samples, emit,
    publish: (_, view) => shown.push(view),
    paint,
  });
  return { conditions, meter, shelf, flights, events, shown, departures, desk, samples };
}

test('shelf claim is tentative: release hands the body back, commit spends it once', () => {
  let now = 0;
  const shelf = new BriefShelf({ capacity: 2, now: () => now });
  const selection = { key: 'a/day', revision: '1', ttlMs: 100 };
  shelf.put(selection, { ...selection, bytes: 10 }, 'receipt-a');
  now = 10;

  const first = shelf.claim(selection, 1);
  assert.equal(first.ageMs, 10);
  assert.equal(first.receipt, 'receipt-a');
  assert.equal(shelf.has(selection), true);
  assert.equal(shelf.snapshot().entries[0].claimed, true);

  // Replaced before presentation: the unfulfilled prefetch returns to the pool.
  assert.equal(shelf.release(first.claim), true);
  assert.equal(shelf.snapshot().entries[0].claimed, false);
  now = 20;
  const second = shelf.claim(selection, 2);
  assert.equal(second.claim.token, 2);
  assert.equal(second.ageMs, 20);

  // The presented navigation commits exactly once and removes the entry.
  const record = shelf.commit(second.claim);
  assert.equal(record.ordinal, 1);
  assert.equal(record.receipt, 'receipt-a');
  assert.equal(shelf.has(selection), false);
  assert.equal(shelf.claim(selection), null);
  assert.equal(shelf.commit(second.claim), null);
  assert.equal(shelf.release(second.claim), false);

  // A later completed prefetch of the same selection refills the library.
  shelf.put(selection, { ...selection, bytes: 10 }, 'receipt-a-2');
  const refilled = shelf.claim(selection);
  assert.equal(refilled.receipt, 'receipt-a-2');
  assert.equal(shelf.release(refilled.claim), true);
});

test('rapid clicks on the same edition let only the final presented open spend the prefetch', async () => {
  const paint = deferredPaint();
  const f = fixture({ paint: paint.paint });
  const warm = f.departures.attempt(a);
  f.flights[0].complete();
  assert.equal((await warm).ready, true);
  const warmId = f.flights[0].id;

  // Three clicks before any attempt reaches the presentation gate.
  const first = f.desk.open(a);
  const second = f.desk.open(a);
  const third = f.desk.open(a);

  // Every click still sees the unfulfilled body; none falls through to cold.
  assert.equal(f.shelf.has(a), true);
  assert.equal(f.flights.length, 1);
  assert.deepEqual(f.flights.map(flight => flight.purpose), ['warm']);
  assert.equal(f.shown.length, 3);

  paint.resolve();
  const [r1, r2, r3] = await Promise.all([first, second, third]);
  assert.equal(r1.outcome, 'superseded');
  assert.equal(r2.outcome, 'superseded');
  assert.equal(r3.outcome, 'visible');
  assert.equal(r3.sample.mode, 'reuse');
  assert.equal(r3.sample.receipt, warmId);
  assert.equal(r3.sample.token, f.shown.at(-1).token);

  const rows = f.samples.snapshot().rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].key, a.key);
  assert.equal(rows[0].receipt, warmId);
  assert.equal(f.events.filter(event => event.type === 'open-visible').length, 1);
  assert.deepEqual(
    f.events.filter(event => event.type === 'open-cancel').map(event => event.data.token),
    [1, 2],
  );
  assert.equal(f.shelf.has(a), false);
  assert.equal(f.shelf.snapshot().entries.length, 0);
  assert.equal(f.flights.length, 1);
});

test('switching away before presentation releases the claim and the return open still reuses', async () => {
  const paint = deferredPaint();
  const f = fixture({ paint: paint.paint });
  const warm = f.departures.attempt(a);
  f.flights[0].complete();
  await warm;
  const warmId = f.flights[0].id;

  const away = f.desk.open(a);
  // Switch to B before A presents; B starts its own cold flight and supersedes A.
  const visitB = f.desk.open(b);
  assert.equal(f.flights.length, 2);
  assert.equal(f.flights[1].key, b.key);
  assert.equal(f.flights[1].purpose, 'open');
  assert.equal(f.shelf.has(a), true);

  // Return to A while B is in flight; the new A open supersedes B and reclaims
  // the same still-unfulfilled prefetch.
  const backToA = f.desk.open(a);
  assert.equal(
    f.events.some(event => event.type === 'open-cancel' && event.data.key === b.key),
    true,
  );
  assert.equal(f.shelf.has(a), true);
  assert.deepEqual(
    f.flights.filter(flight => flight.key === a.key).map(flight => flight.purpose),
    ['warm'],
  );

  paint.resolve();
  const [rA1, rB, rA2] = await Promise.all([away, visitB, backToA]);
  assert.equal(rA1.outcome, 'superseded');
  assert.equal(rB.outcome, 'superseded');
  assert.equal(rA2.outcome, 'visible');
  assert.equal(rA2.sample.mode, 'reuse');
  assert.equal(rA2.sample.receipt, warmId);

  const rows = f.samples.snapshot().rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].key, a.key);
  assert.equal(rows[0].mode, 'reuse');
  assert.equal(f.shelf.has(a), false);
});

test('a presented prefetch is spent: reopen goes cold until the same edition is re-prefetched', async () => {
  const f = fixture();
  const warm1 = f.departures.attempt(a);
  f.flights[0].complete();
  await warm1;
  const warmId1 = f.flights[0].id;

  const reused = await f.desk.open(a);
  assert.equal(reused.sample.mode, 'reuse');
  assert.equal(reused.sample.receipt, warmId1);
  assert.equal(f.shelf.has(a), false);

  // The next open must be a new foreground request.
  const reopened = f.desk.open(a);
  assert.equal(f.flights.length, 2);
  assert.equal(f.flights[1].key, a.key);
  assert.equal(f.flights[1].purpose, 'open');
  f.flights[1].complete();
  const cold = await reopened;
  assert.equal(cold.outcome, 'visible');
  assert.equal(cold.sample.mode, 'cold');
  assert.equal(cold.sample.receipt, f.flights[1].id);
  assert.equal(f.shelf.has(a), false);

  // A later genuine prefetch of the same station/version refills the library.
  const warm2 = f.departures.attempt(a);
  assert.equal(f.flights.length, 3);
  assert.equal(f.flights[2].purpose, 'warm');
  f.flights[2].complete();
  assert.equal((await warm2).ready, true);
  const warmId2 = f.flights[2].id;
  assert.notEqual(warmId2, warmId1);
  assert.equal(f.shelf.has(a), true);

  const reusedAgain = await f.desk.open(a);
  assert.equal(reusedAgain.sample.mode, 'reuse');
  assert.equal(reusedAgain.sample.receipt, warmId2);
  assert.equal(f.shelf.has(a), false);

  assert.deepEqual(
    f.samples.snapshot().rows.map(row => [row.mode, row.receipt]),
    [
      ['reuse', warmId1],
      ['cold', f.flights[1].id],
      ['reuse', warmId2],
    ],
  );
  assert.equal(f.flights.length, 3);
});

test('a failed publish releases the claim so the retained body stays usable', async () => {
  const f = fixture();
  const warm = f.departures.attempt(a);
  f.flights[0].complete();
  await warm;

  let clock = 0;
  const failingDesk = new NavigationDesk({
    shelf: f.shelf,
    transport: { start: () => { throw new Error('cold path must not be reached'); } },
    conditions: f.conditions,
    now: () => ++clock,
    samples: f.samples,
    emit: (type, data) => f.events.push({ type, data }),
    publish: () => {
      throw new Error('view crashed');
    },
    paint: async () => {},
  });

  const failed = await failingDesk.open(a);
  assert.equal(failed.outcome, 'failed');
  assert.equal(failed.reason, 'view crashed');
  assert.equal(f.shelf.has(a), true);
  assert.equal(f.shelf.snapshot().entries[0].claimed, false);

  const recovery = await f.desk.open(a);
  assert.equal(recovery.outcome, 'visible');
  assert.equal(recovery.sample.mode, 'reuse');
  assert.equal(recovery.sample.receipt, f.flights[0].id);
  assert.equal(f.shelf.has(a), false);
});
