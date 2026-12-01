// R7-S1: the bank
// reader's balance note scored only the convention where the balance moves by
// the amount. A file whose balance moves by minus the amount (a card's balance
// owed, or reversed signs) with a row gone got no note at all, and the pay
// gate's own count lets up to a quarter of the steps off through, so it was
// charged. The reader now scores both conventions, once for the whole file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../index.js';

const pad = (x) => String(x).padStart(2, '0');
const us = (c) => `${c < 0 ? '-' : ''}${Math.floor(Math.abs(c) / 100)}.${pad(Math.abs(c) % 100)}`;
function file({ s, desc = false, drop = 0 }) {
  const rows = [];
  let b = 2300000;
  for (let i = 1; i <= 80; i++) {
    const a = i % 7 === 0 ? 150000 + i * 100 : -(1500 + i * 37);
    b += s * a;
    if (i !== drop) rows.push(`10/${pad((Math.floor(i / 3) % 28) + 1)}/2026,CARD ${i},${us(a)},${us(b)}`);
  }
  return ['Date,Description,Amount,Balance', ...(desc ? rows.reverse() : rows)].join('\n');
}
const NOTE = /^The "Balance" column does not move by the amount on (\d+) of (\d+) step\(s\)/;
const opts = { dateOrder: 'mdy', decimal: '.', invertSign: false };

test('R7-S1: a balance that moves by minus the amount, one row gone: the reader notes the step that does not fit (both date orders)', () => {
  for (const desc of [false, true]) {
    const clean = parse('generic-bank', file({ s: -1, desc }), opts);
    assert.ok(!clean.warnings.some((w) => NOTE.test(w)), clean.warnings.join(' | '));
    const bad = parse('generic-bank', file({ s: -1, desc, drop: 40 }), opts);
    const m = bad.warnings.map((w) => NOTE.exec(w)).find(Boolean);
    assert.ok(m, `desc ${desc}: ${bad.warnings.join(' | ')}`);
    // Evening 2026-11-27 (morning review S1): with the opposite-sign
    // sentence the first count is the steps the amounts as read do not fit
    // (78 of 78); the 1 step that fits neither way is named after it.
    assert.equal(m[1], '78');
    assert.equal(m[2], '78');
    const w = bad.warnings.find((x) => NOTE.test(x));
    assert.match(w, /It moves by minus the amount on 77 of 78 step\(s\),/);
    assert.match(w, /On the other 1 step\(s\), rows may be missing or out of order/);
    assert.equal(bad.transactions.length, 79);
  }
});

test('R7-S1: the usual bank convention is noted as before; a clean file in either convention gets no note', () => {
  const bad = parse('generic-bank', file({ s: 1, drop: 40 }), opts);
  assert.ok(bad.warnings.some((w) => NOTE.test(w)), bad.warnings.join(' | '));
  for (const s of [1, -1]) for (const desc of [false, true]) {
    const r = parse('generic-bank', file({ s, desc }), opts);
    assert.ok(!r.warnings.some((w) => NOTE.test(w)), `s ${s} desc ${desc}: ${r.warnings.join(' | ')}`);
    assert.equal(r.transactions.length, 80);
  }
});

test('R7-S1 review item 7: whole-number amounts and a "20.000,00" balance with "," chosen: no "You chose" line quoting "undefined"', () => {
  const lines = ['Datum;Text;Betrag;Saldo'];
  let b = 2000000;
  for (let i = 1; i <= 60; i++) { const a = (i % 4 === 0 ? 5 : -(1 + (i % 3))) * 1000; b += a * 100; lines.push(`${pad((i % 28) + 1)}.03.2026;A ${i};${a};${String(b / 100).replace(/\B(?=(\d{3})+(?!\d))/g, '.')},00`); }
  const text = lines.join('\n');
  const r = parse('generic-bank', text, { decimal: ',' });
  assert.ok(!r.warnings.some((w) => /undefined/.test(w)), r.warnings.join(' | '));
  assert.ok(!r.warnings.some((w) => /^You chose "," as the decimal separator/.test(w)), r.warnings.join(' | '));
  // A file whose amounts do show "." still gets the line.
  const dot = parse('generic-bank', ['Date,Description,Amount', '03/01/2026,A,-12.50', '03/02/2026,B,-3.75'].join('\n'), { decimal: ',', dateOrder: 'mdy' });
  assert.ok(dot.warnings.some((w) => /^You chose "," as the decimal separator, but amounts in .* such as "-12\.50"/.test(w)), dot.warnings.join(' | '));
});
