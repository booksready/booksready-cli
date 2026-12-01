// Refused uploads of 2026-11-21: a merged "Amount" heading over two columns,
// saved as CSV, must not lose the second column's amounts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../index.js';

const merged = 'Date,Description,Amount,,Balance\n11/02/2026,COFFEE,4.50,,995.50\n11/03/2026,PAYROLL,,1000.00,1995.50\n11/04/2026,RENT,900.00,,1095.50\n';

test('merged Amount heading: refused with a heading fix, never rows left out', () => {
  for (const o of [{}, { invertSign: true }, { invertSign: false }, { dateOrder: 'mdy' }]) {
    assert.throws(() => parse('generic-bank', merged, o), (e) => e.code === 'NO_COLUMNS' && /has no heading/.test(e.message) && /11\/03\/2026, 1000\.00/.test(e.message));
  }
});

test('merged Amount heading from an Excel file (ISO dates, plain numbers): refused too', () => {
  const t = 'Date,Description,Amount,,Balance\n2026-11-02,COFFEE,4.5,,995.5\n2026-11-03,PAYROLL,,1000,1995.5\n';
  assert.throws(() => parse('generic-bank', t, {}), (e) => e.code === 'NO_COLUMNS' && /has no heading/.test(e.message));
});

test('the same file with its own headings converts', () => {
  const t = merged.replace('Amount,,Balance', 'Money out,Money in,Balance');
  const p = parse('generic-bank', t, { dateOrder: 'mdy' });
  assert.deepEqual(p.transactions.map((x) => x.amount), [-4.5, 1000, -900]);
});

test('an unnamed column filled next to the amount on the same rows is not this case', () => {
  const t = 'Date,Description,Amount,\n2026-11-02,COFFEE,-4.50,17\n2026-11-03,PAYROLL,1000.00,18\n';
  const p = parse('generic-bank', t, { invertSign: false });
  assert.deepEqual(p.transactions.map((x) => x.amount), [-4.5, 1000]);
});

test('an unnamed column of words is not this case', () => {
  const t = 'Date,Description,Amount,\n2026-11-02,COFFEE,-4.50,\n2026-11-03,NOTE,,see letter\n2026-11-04,PAYROLL,1000.00,\n';
  const p = parse('generic-bank', t, { invertSign: false });
  assert.deepEqual(p.transactions.map((x) => x.amount), [-4.5, 1000]);
});
