import test from 'node:test';
import assert from 'node:assert/strict';
import {DeadlineIndex} from '../../packages/market-core/deadline-index.mjs';
import {Tx} from '../../packages/market-core/transaction.mjs';

test('deadline index agrees with a map under seeded scheduling, cancellation, pops, and rollback', () => {
  for (const seed of [1, 24, 42, 720]) {
    let state = seed;
    const next = max => { state = (Math.imul(1664525, state) + 1013904223) >>> 0; return state % max; };
    const index = new DeadlineIndex();
    let expected = new Map();
    for (let step = 0; step < 600; step++) {
      const tx = new Tx(), candidate = new Map(expected);
      const key = 'item-' + next(61);
      const when = next(40), now = next(50);
      if (next(7) < 5) {
        index.update(tx, key, when);
        candidate.set(key, when);
      } else {
        index.remove(tx, key);
        candidate.delete(key);
      }
      assert.equal(Boolean(index.due(now)), [...candidate.values()].some(at => at <= now));
      if (next(7) < 2) {
        const due = [...candidate].filter(([, at]) => at <= now).map(([id]) => id);
        assert.deepEqual(index.takeDue(tx, now).sort(), due.sort());
        for (const id of due) candidate.delete(id);
      }
      if (next(7) < 3) tx.rollback();
      else { tx.commit(); expected = candidate; }
      assert.equal(index.positions.size, expected.size);
      assert.equal(index.entries.length, expected.size);
      for (const [id, at] of expected) assert.deepEqual(index.entries[index.positions.get(id)], {key: id, at});
    }
  }
});
