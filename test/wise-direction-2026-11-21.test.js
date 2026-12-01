// Checker N1: a
// Wise file listed oldest first must not carry a wrong statement balance.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parse } from '../index.js';

const WH = '"TransferWise ID",Date,Amount,Currency,Description,"Payment Reference","Running Balance","Exchange From","Exchange To","Exchange Rate","Payer Name","Payee Name","Payee Account Number",Merchant,"Card Last Four Digits","Card Holder Full Name",Attachment,Note,"Total fees"\n';
let n = 100;
const row = (date, amt, bal, desc) => `TRANSFER-${n++},${date},${amt},USD,${desc || 'Row ' + n},,${bal},,,,P,Q,,,,,,,0.00`;
const wise = (rows) => WH + rows.join('\n') + '\n';
const meta = (t) => parse('wise', t, {}).meta;

test('W1 newest first (as Wise writes it): reconciled, balances unchanged', () => {
  const m = meta(wise([row('05-09-2026', '-30.00', '570.00'), row('02-09-2026', '100.00', '600.00')]));
  assert.equal(m.reconciled, true);
  assert.equal(m.openingBalance, 500);
  assert.equal(m.closingBalance, 570);
});

test('the Wise fixture keeps its balance', () => {
  const m = meta(fs.readFileSync(new URL('../fixtures/wise-statement.csv', import.meta.url), 'utf8'));
  assert.equal(m.reconciled, true);
  assert.equal(m.closingBalance, 1996.17);
});

test('W11 oldest first, three rows: the direction comes from the dates', () => {
  const p = parse('wise', wise([row('02-09-2026', '100.00', '600.00'), row('05-09-2026', '-30.00', '570.00'), row('09-09-2026', '7.00', '577.00')]), {});
  assert.equal(p.meta.reconciled, true);
  assert.equal(p.meta.openingBalance, 500);
  assert.equal(p.meta.closingBalance, 577);
  assert.ok(!p.warnings.some((w) => /does not follow/.test(w)));
});

test('W12 oldest first, a charge and its full refund: never 454.90', () => {
  const m = meta(wise([row('02-09-2026', '-45.10', '454.90', 'Card transaction'), row('05-09-2026', '45.10', '500.00', 'Card refund')]));
  assert.ok(!(m.reconciled === true && m.closingBalance !== 500), JSON.stringify(m));
  assert.notEqual(m.reconciled, true, 'the chain holds both ways to different closing balances, so the balance is not used');
  assert.ok(parse('wise', wise([row('02-09-2026', '-45.10', '454.90', 'Card transaction'), row('05-09-2026', '45.10', '500.00', 'Card refund')]), {}).warnings.some((w) => /two readings end on different balances/.test(w)));
});

test('W14 oldest first, in 1,000 then out 1,000: never 1,000.00', () => {
  const m = meta(wise([row('02-09-2026', '1000.00', '1000.00'), row('05-09-2026', '-1000.00', '0.00')]));
  assert.notEqual(m.reconciled, true, JSON.stringify(m));
});

test('W14 newest first (the real Wise order) is also not used: both readings hold', () => {
  const m = meta(wise([row('05-09-2026', '-1000.00', '0.00'), row('02-09-2026', '1000.00', '1000.00')]));
  assert.notEqual(m.reconciled, true);
});

test('all dates equal: the order is unknown, so the balance is not used', () => {
  const m = meta(wise([row('05-09-2026', '-30.00', '570.00'), row('05-09-2026', '100.00', '600.00')]));
  assert.notEqual(m.reconciled, true);
});

test('dates that go both ways, with a chain that holds read from the bottom: the balance is not used, with a note', () => {
  // Read bottom up: 500 +100 = 600, -30 = 570, +5 = 575 holds, but the dates do not settle the order.
  const p = parse('wise', wise([row('09-09-2026', '5.00', '575.00'), row('02-09-2026', '-30.00', '570.00'), row('05-09-2026', '100.00', '600.00')]), {});
  assert.notEqual(p.meta.reconciled, true);
  assert.ok(p.warnings.some((w) => /not in date order/.test(w)));
});

test('a blank running balance in the middle (checker W6): the balance is still used', () => {
  const m = meta(wise([row('09-09-2026', '5.00', '575.00'), row('05-09-2026', '-30.00', ''), row('02-09-2026', '100.00', '600.00')]));
  assert.equal(m.reconciled, true);
  assert.equal(m.closingBalance, 575);
});

test('one row: the order cannot matter, the balance is used', () => {
  const m = meta(wise([row('02-09-2026', '100.00', '600.00')]));
  assert.equal(m.reconciled, true);
  assert.equal(m.closingBalance, 600);
});
