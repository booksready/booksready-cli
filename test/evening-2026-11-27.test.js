// Evening build 2026-11-27.
// Morning review S1: the opposite-sign note's first count contradicted its
// own sentence ("does not move by the amount on 1 of 58 step(s) ... On the
// other 57 step(s) it moves by minus the amount", while the amounts as read
// fit 0 steps). Every file here is made up.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../index.js';

const run = (lines, o = {}) => parse('generic-bank', lines.join('\n') + '\n', o);
// n made-up bank rows, balance after each row. sign -1 writes every amount
// with the opposite sign to the balance's move; drop leaves rows out; zero
// makes those rows' amounts 0 (a step a zero amount fits both ways).
const make = ({ n = 60, sign = -1, drop = [], zero = [] } = {}) => {
  let bal = 5000;
  const out = ['Date,Description,Amount,Balance'];
  for (let i = 0; i < n; i++) {
    const real = zero.includes(i) ? 0 : i % 5 === 0 ? 400 + i : -(12 + i * 2);
    bal += real;
    if (drop.includes(i)) continue;
    const d = new Date(Date.UTC(2026, 8, 1 + i));
    out.push(`${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}/2026,ITEM ${i},${(sign * real).toFixed(2)},${bal.toFixed(2)}`);
  }
  return out;
};
// The site's gate (site/static/pass.js UNRECONCILED) and the rounding lookup
// (engine/index.js) both match the note by this start.
const GATE = /^The ".*" column does not (?:move by the amount|match the amounts minus fees)\b/;
const ROUND = /^The ".*" column does not move by the amount on \d+ of \d+ step\(s\) from row to row\./;
const COUNTS = /does not move by the amount on (\d+) of (\d+) step\(s\) from row to row\. It moves by minus the amount on (\d+) of (\d+) step\(s\), so most amounts have the opposite sign to the balance\..* On the other (\d+) step\(s\), rows may be missing or out of order; check the preview against your statement\./;
const note = (r) => r.warnings.find((w) => /column does not move by the amount/.test(w));

describe('S1: the opposite-sign note counts agree with each other', () => {
  test('60 rows, signs reversed, one row missing, "As in the file": 58 of 58 steps off as read, 57 by minus the amount, 1 left', () => {
    const r = run(make({ drop: [30] }), { invertSign: false });
    const w = note(r);
    assert.ok(w, r.warnings.join(' | '));
    assert.equal(w, 'The "Balance" column does not move by the amount on 58 of 58 step(s) from row to row. It moves by minus the amount on 57 of 58 step(s), so most amounts have the opposite sign to the balance. On a bank account that means those signs are reversed: set "Signs" to "Flip" and convert again. On a credit card, where "Balance" is the amount owed, this is expected. On the other 1 step(s), rows may be missing or out of order; check the preview against your statement.');
    assert.ok(GATE.test(w) && ROUND.test(w), 'the gate and the rounding lookup still match the start');
  });
  test('the first count is the steps the amounts as read do not fit; minus-the-amount plus the rest is every step', () => {
    for (const opts of [{ drop: [30] }, { drop: [10, 40] }, { drop: [7], zero: [20] }, { n: 25, drop: [12] }]) {
      const r = run(make(opts), { invertSign: false });
      const m = COUNTS.exec(note(r) || '');
      assert.ok(m, `${JSON.stringify(opts)}: ${r.warnings.join(' | ')}`);
      const [off, steps, neg, steps2, rest] = m.slice(1).map(Number);
      assert.equal(steps, steps2);
      assert.equal(neg + rest, steps, JSON.stringify(opts));
      assert.ok(off >= neg && off <= steps && rest >= 1, JSON.stringify(opts));
      // The amounts as read fit (steps - off) steps: never more than a quarter.
      assert.ok((steps - off) * 4 <= steps);
    }
  });
  test('"Flip" on a correctly signed file with a row missing: advice says "As in the file", same count shape', () => {
    const r = run(make({ sign: 1, drop: [30] }), { invertSign: true });
    const w = note(r);
    assert.match(w, COUNTS);
    assert.match(w, /set "Signs" to "As in the file" and convert again\./);
  });
  test('no new quoted name: the only quoted words are the balance column and the Signs control', () => {
    const r = run(make({ drop: [30] }), { invertSign: false });
    const quoted = new Set([...note(r).matchAll(/"([^"]*)"/g)].map((x) => x[1]));
    assert.deepEqual([...quoted].sort(), ['Balance', 'Flip', 'Signs']);
  });
  test('without the sign sentence the note is the plain one, as before', () => {
    const r = run(make({ sign: 1, drop: [30] }));
    assert.equal(note(r), 'The "Balance" column does not move by the amount on 1 of 58 step(s) from row to row. Rows may be missing or out of order; check the preview against your statement.');
  });
  test('converted rows are the same whatever the note says', () => {
    const r = run(make({ drop: [30] }), { invertSign: false });
    assert.equal(r.transactions.length, 59);
    assert.equal(r.transactions[0].amount, -400);
    assert.equal(r.meta.rowsRead, 59);
  });
});

// Evening review S1: some amounts reversed (an export with reversed signs
// pasted in), the last 12 as written. The steps that fit the amounts as read
// are named, and "rows may be missing" only for steps that fit neither way.
describe('review S1: mostly reversed signs', () => {
  const mostly = ({ n = 60, flipUpTo = 48, drop = [] } = {}) => {
    let bal = 5000;
    const out = ['Date,Description,Amount,Balance'];
    for (let i = 0; i < n; i++) {
      const real = i % 5 === 0 ? 400 + i : -(12 + i * 2);
      bal += real;
      if (drop.includes(i)) continue;
      const d = new Date(Date.UTC(2026, 8, 1 + i));
      out.push(`${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}/2026,ITEM ${i},${((i < flipUpTo ? -1 : 1) * real).toFixed(2)},${bal.toFixed(2)}`);
    }
    return out;
  };
  const MID = ' It moves by minus the amount on 47 of 59 step(s), so most amounts have the opposite sign to the balance. On a bank account that means those signs are reversed: set "Signs" to "Flip" and convert again. On a credit card, where "Balance" is the amount owed, this is expected.';
  test('mostly reversed, no gap: the 12 steps as read are named, no "rows may be missing"', () => {
    const w = note(run(mostly(), { invertSign: false }));
    assert.equal(w, 'The "Balance" column does not move by the amount on 47 of 59 step(s) from row to row.' + MID + ' On 12 step(s) it moves by the amount as read, so the signs may not be the same in the whole file: check those rows before you flip.');
    assert.ok(GATE.test(w) && ROUND.test(w));
  });
  test('mostly reversed, one gap: as read 12, the 1 step that fits neither way is the missing row', () => {
    const w = note(run(mostly({ drop: [20] }), { invertSign: false }));
    assert.equal(w, 'The "Balance" column does not move by the amount on 46 of 58 step(s) from row to row. It moves by minus the amount on 45 of 58 step(s), so most amounts have the opposite sign to the balance. On a bank account that means those signs are reversed: set "Signs" to "Flip" and convert again. On a credit card, where "Balance" is the amount owed, this is expected. On 12 step(s) it moves by the amount as read, so the signs may not be the same in the whole file: check those rows before you flip. On the other 1 step(s), rows may be missing or out of order; check the preview against your statement.');
    const quoted = new Set([...w.matchAll(/"([^"]*)"/g)].map((x) => x[1]));
    assert.deepEqual([...quoted].sort(), ['Balance', 'Flip', 'Signs']);
  });
  test('all reversed with a gap: no "as read" sentence, as before', () => {
    const w = note(run(make({ drop: [30] }), { invertSign: false }));
    assert.ok(!/as read, so the signs may not be the same/.test(w), w);
    assert.match(w, /On the other 1 step\(s\), rows may be missing/);
  });
});
