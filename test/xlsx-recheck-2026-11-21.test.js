// Excel reader re-check: the engine side.
// - options.sheetText: the text was written from spreadsheet cells by the caller, so a quoted "2,500" in its
//   comma-delimited text is asked about like "2.500" (R1). Without it a CSV is read as before.
// - A fee cell that cannot be read with the file's separator gets a note instead of a silent drop.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../index.js';

const text = 'Date,Description,Amount\n2026-11-01,A,"2,500"\n2026-11-02,B,"1,234"\n2026-11-03,C,100\n';
const amounts = (r) => r.transactions.map((t) => t.amount);

test('sheetText: "2,500" from a sheet is asked about; the same CSV still reads thousands', () => {
  assert.deepEqual(amounts(parse('generic-bank', text, { invertSign: false })), [2500, 1234, 100]);
  for (const o of [{}, { decimal: '.', decimalFromLocale: true }, { decimal: ',', decimalFromLocale: true }]) {
    assert.throws(() => parse('generic-bank', text, { invertSign: false, sheetText: true, ...o }), (e) => e.code === 'AMBIGUOUS_NUMBER_FORMAT' && e.details.option === 'decimal' && e.details.sample === '2,500');
  }
  assert.deepEqual(amounts(parse('generic-bank', text, { invertSign: false, sheetText: true, decimal: ',' })), [2.5, 1.23, 100]);
  assert.deepEqual(amounts(parse('generic-bank', text, { invertSign: false, sheetText: true, decimal: '.' })), [2500, 1234, 100]);
  // onDecimal sees the same votes the decision used.
  const seen = [];
  parse('generic-bank', text, { invertSign: false, sheetText: true, decimal: ',', onDecimal: (d, v) => seen.push([d, v]) });
  assert.deepEqual(seen, [[',', { dot: 0, comma: 0, ambiguous: 2 }]]);
  assert.throws(() => parse('generic-bank', text, { sheetText: 'yes' }), (e) => e.code === 'BAD_OPTION');
});

test('fee note: an unreadable fee is named, a readable one is not', () => {
  const csv = 'Date,Description,Amount,Fee\n2026-11-01,A,-12.5,"1,50"\n2026-11-02,B,-1.25,"0,25"\n';
  const r = parse('generic-bank', csv, { invertSign: false });
  assert.deepEqual(amounts(r), [-12.5, -1.25]);
  assert.ok(r.warnings.includes('2 row(s) have a "Fee" value we cannot read as an amount, such as "1,50". No fee was taken off on those rows. Check them in the preview.'), r.warnings.join('\n'));
  const one = parse('generic-bank', 'Date,Description,Amount,Fee,Balance\n2026-11-01,A,-12.5,abc,87.5\n2026-11-02,B,-1.25,0.25,86\n', { invertSign: false });
  assert.ok(one.warnings.some((w) => /^1 row\(s\) have a "Fee" value we cannot read as an amount, such as "abc"\. No fee was taken off on that row\. Check it in the preview\.$/.test(w)), one.warnings.join('\n'));
  const ok = parse('generic-bank', 'Date,Description,Amount,Fee,Balance\n2026-11-01,A,-12.5,1.50,86\n2026-11-02,B,-1.25,0.25,84.5\n', { invertSign: false });
  assert.ok(!ok.warnings.some((w) => /cannot read as an amount/.test(w)));
  // The visitor said to ignore fees: no note.
  const ign = parse('generic-bank', csv, { invertSign: false, feeMode: 'ignore' });
  assert.ok(!ign.warnings.some((w) => /cannot read as an amount/.test(w)));
});

test('review M-1: the readability check makes no rounding note; an unreadable value raises no question', () => {
  const r = parse('generic-bank', 'Buchungstag;Verwendungszweck;Betrag\n03.11.2026;MIETE;-1.234\n04.11.2026;LADEN;-12,50\n', { invertSign: false });
  assert.deepEqual(amounts(r), [-1234, -12.5]);
  assert.ok(!r.warnings.some((w) => /more than two decimals/.test(w)), r.warnings.join('\n'));
  const z = 'Date;Description;Amount\n2026-11-01;A;-1,234 z\u0142\n2026-11-02;B;2,500 z\u0142\n';
  let err = null;
  try { parse('generic-bank', z, { invertSign: false }); } catch (e) { err = e; }
  assert.ok(!(err && /unreadable or unreadable/.test(err.message)), err && err.message);
});
