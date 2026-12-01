// Excel reader check: the engine side.
// - options.onDecimal reports the separator the engine settled on, also when
//   the parse then stops with another question (the site writes Excel number
//   cells with that separator).
// - "day-first dates" counts as a sign of a bank outside the US only when the
//   file writes its dates day first (wording item 3).
import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../index.js';

const csv = (amts, dates = ['2026-11-01', '2026-11-02', '2026-11-03']) => 'Date,Description,Amount\n' + amts.map((a, i) => `${dates[i]},ITEM ${i},${/[,"]/.test(a) ? `"${a}"` : a}`).join('\n') + '\n';

test('onDecimal: reports the separator and the votes', () => {
  const seen = [];
  parse('generic-bank', csv(['-12.50', '2.5', '3']), { invertSign: false, onDecimal: (d, v) => seen.push([d, v]) });
  assert.deepEqual(seen, [['.', { dot: 2, comma: 0, ambiguous: 0 }]]);
  seen.length = 0;
  parse('generic-bank', csv(['-12,50', '2,5', '3']), { invertSign: false, onDecimal: (d, v) => seen.push([d, v]) });
  assert.equal(seen[0][0], ',');
  seen.length = 0;
  parse('generic-bank', csv(['-12', '2', '3']), { invertSign: false, decimal: ',', onDecimal: (d, v) => seen.push([d, v]) });
  assert.deepEqual(seen[0][1], { dot: 0, comma: 0, ambiguous: 0 });
});

test('onDecimal: not called when the separator itself is the question', () => {
  const seen = [];
  assert.throws(() => parse('generic-bank', csv(['-1.234', '2.500', '3.800']), { invertSign: false, decimal: ',', decimalFromLocale: true, onDecimal: (d) => seen.push(d) }), (e) => e.code === 'AMBIGUOUS_NUMBER_FORMAT');
  assert.deepEqual(seen, []);
});

test('onDecimal: called before a later question (the sign) stops the parse', () => {
  const seen = [];
  assert.throws(() => parse('generic-bank', csv(['12.50', '2.5', '-3']), { onDecimal: (d) => seen.push(d) }), (e) => e.code === 'AMBIGUOUS_COLUMNS');
  assert.deepEqual(seen, ['.']);
});

test('onDecimal must be a function', () => {
  assert.throws(() => parse('generic-bank', csv(['-1', '2', '3']), { onDecimal: 'x' }), (e) => e.code === 'BAD_OPTION');
});

test('wording item 3: ISO dates read with a day-first default are not "day-first dates"', () => {
  const r = parse('generic-bank', csv(['-12.50', '2.50', '3.00']), { invertSign: false, dateOrder: 'dmy', dateOrderFromLocale: true });
  assert.ok(!r.warnings.some((w) => /day-first dates/.test(w)), r.warnings.join('\n'));
  const d = parse('generic-bank', csv(['-12.50', '2.50', '3.00'], ['13/11/2026', '14/11/2026', '15/11/2026']), { invertSign: false });
  assert.ok(d.warnings.some((w) => /Its day-first dates suggest a bank outside the US/.test(w)));
});
