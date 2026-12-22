// Property check of the rights commands: a seeded random walk (scripts/research/rights-walk.mjs) with seven
// properties checked after every step, and the independent history check against a changed record.
import test from 'node:test';
import assert from 'node:assert/strict';
import {rightsWalk, historyProblems} from '../../scripts/research/rights-walk.mjs';

test('seeded random walks over the rights commands keep every property', async () => {
  for (const seed of [11, 12]) {
    const run = await rightsWalk({seed, steps: 400});
    assert.deepEqual(run.violations, [], 'seed ' + seed);
    assert.equal(run.ok, true);
    assert.ok(run.commands_executed > 300, 'seed ' + seed + ' executed ' + run.commands_executed);
    for (const t of ['SUBMIT', 'QUANTIFY', 'REQUEST_VERIFICATION']) assert.ok(run.accepted_transitions[t] > 0, 'seed ' + seed + ' reached ' + t);
    assert.ok(Object.keys(run.refused_codes).length > 0, 'refusals are part of the walk');
    // The same seed gives the same walk.
    const again = await rightsWalk({seed, steps: 400});
    assert.deepEqual(again.accepted_transitions, run.accepted_transitions);
    assert.deepEqual(again.refused_codes, run.refused_codes);
  }
});

test('the history check finds an entry that skips a state, a wrong target and an entry after a terminal state', async () => {
  const run = await rightsWalk({seed: 11, steps: 400, returnMarket: true});
  const record = [...run.market.s.credits.values()].find(c => c.history.length >= 3);
  assert.ok(record);
  assert.deepEqual(historyProblems(record), []);
  const skipped = structuredClone(record);
  skipped.history.splice(1, 1);
  assert.ok(historyProblems(skipped).some(p => p.startsWith('FROM_IS_NOT_PREVIOUS_TO:1')));
  const wrong = structuredClone(record);
  wrong.history[1].to = 'RETIRED';
  assert.ok(historyProblems(wrong).some(p => p.startsWith('WRONG_TARGET:1')));
  const late = structuredClone(record);
  late.history = late.history.slice(0, 1).concat([{...late.history[0], transition: 'INVALIDATE', from: late.history[0].to, to: 'INVALIDATED'}, {...late.history[1], from: 'INVALIDATED'}]);
  late.state = late.history.at(-1).to;
  assert.ok(historyProblems(late).some(p => p.startsWith('AFTER_TERMINAL:2')));
  // Every changed copy also fails the hash chain.
  for (const r of [skipped, wrong, late]) assert.ok(historyProblems(r).some(p => p.startsWith('HISTORY_CHAIN:')));
});
