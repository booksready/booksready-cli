// Reader leftovers from the review notes and the
// small-fixes review.
// Every file here is made up.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../index.js';

const us = (n, from = 1) => Array.from({ length: n }, (_, i) => `10/${String(1 + ((from + i) % 28)).padStart(2, '0')}/2026,CARD ${from + i},-${from + i}.25`);
const de = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => `${String(a + i).padStart(2, '0')}.10.2026;KARTE ${a + i};-1,${String(a + i).padStart(2, '0')}`);
const DMY = { dateOrder: 'dmy', decimal: ',' };

describe('(a) rows with no amount are not counted in rowsRead', () => {
  test('50 rows plus 2 "Pending" rows without an amount read 50 (was 51)', () => {
    const r = parse('generic-bank', ['Date,Description,Amount', ...us(50), '10/30/2026,PENDING,', '10/30/2026,PENDING 2,'].join('\n') + '\n');
    assert.equal(r.transactions.length, 50);
    assert.equal(r.meta.rowsRead, 50);
    assert.equal(r.meta.rowsSkipped, 2);
  });
  test('50 rows plus 2 plain rows without an amount read 50 (was 52); the note still names them', () => {
    const r = parse('generic-bank', ['Date,Description,Amount', ...us(50), '10/30/2026,SHOP X,', '10/30/2026,SHOP Y,'].join('\n') + '\n');
    assert.equal(r.meta.rowsRead, 50);
    assert.ok(r.warnings.some((w) => w.startsWith('Left out 2 row(s) with no amount in any money column: 10/30/2026 (SHOP X); 10/30/2026 (SHOP Y).')), r.warnings.join(' | '));
  });
  test('a dated "Closing balance as of" line with no amount does not lift a 50-row file to 51', () => {
    const r = parse('generic-bank', ['Date,Description,Amount', ...us(50), '10/31/2026,Closing balance as of 10/31/2026,'].join('\n') + '\n');
    assert.equal(r.transactions.length, 50);
    assert.equal(r.meta.rowsRead, 50);
  });
  test('zero and pending rows with an amount count as before', () => {
    const r = parse('generic-bank', ['Date,Description,Amount', ...us(50), '10/30/2026,PENDING,-3.00', '10/30/2026,FEE WAIVED,0.00'].join('\n') + '\n');
    assert.equal(r.transactions.length, 50);
    assert.equal(r.meta.rowsRead, 51);
  });
});

describe('(c) the header note names what repeats', () => {
  const T = 'Kontoauszug;Girokonto;Privatkunde';
  const H = 'Buchungstag;Verwendungszweck;Betrag';
  const run = (lines) => parse('generic-bank', lines.join('\n') + '\n', DMY);
  test('title and header pasted twice: header appears 2 times (was 3), the title is named', () => {
    const r = run([T, H, ...de(1, 15), T, H, ...de(16, 30)]);
    assert.equal(r.transactions.length, 30);
    assert.equal(r.meta.headerRepeats, 2, 'gate input unchanged');
    assert.ok(r.warnings.includes('The column header row appears 2 times and the line "Kontoauszug, Girokonto, Privatkunde" appears 2 times, so this file looks like several exports pasted together. The extra header and title lines were ignored.'), r.warnings.join(' | '));
    assert.ok(!r.warnings.some((w) => /appears 3 times/.test(w)));
  });
  test('three exports: 3 times each (was 5)', () => {
    const r = run([T, H, ...de(1, 10), T, H, ...de(11, 20), T, H, ...de(21, 30)]);
    assert.ok(r.warnings.some((w) => w.startsWith('The column header row appears 3 times and the line "Kontoauszug, Girokonto, Privatkunde" appears 3 times')), r.warnings.join(' | '));
  });
  test('only a title line repeats (page break): not called the header row', () => {
    const r = run([T, H, ...de(1, 15), T, ...de(16, 30)]);
    assert.equal(r.transactions.length, 30);
    assert.equal(r.meta.headerRepeats, 1, 'gate input unchanged');
    assert.ok(r.warnings.includes('The line "Kontoauszug, Girokonto, Privatkunde", which holds no date or amount, appears 2 times. The extra title lines were ignored.'), r.warnings.join(' | '));
    assert.ok(!r.warnings.some((w) => /column header row/.test(w)), r.warnings.join(' | '));
  });
  test('only the header repeats: wording as before', () => {
    const r = run([H, ...de(1, 15), H, ...de(16, 30)]);
    assert.ok(r.warnings.includes('The column header row appears 2 times, so this file looks like several exports pasted together. The extra header rows were ignored.'), r.warnings.join(' | '));
  });
  test('title and header pasted with copied rows: the copy sentence is still added', () => {
    const r = run([T, H, ...de(1, 15), T, H, ...de(1, 15)]);
    assert.ok(r.warnings.some((w) => w.startsWith('The column header row appears 2 times and the line') && w.endsWith('so check the copies first.')), r.warnings.join(' | '));
  });
});

describe('(b) a dated "Total" footer is left out only when it equals the sum of the rows above', () => {
  const H = 'Date opération;Libellé;Montant';
  const fr = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => `${String(a + i).padStart(2, '0')}/10/2026;CARTE ${a + i};-1,${String(a + i).padStart(2, '0')}`);
  const sum = (a, b) => { let c = 0; for (let i = a; i <= b; i++) c += 100 + i; return c; };
  const eur = (c) => `${c < 0 ? '-' : ''}${Math.floor(Math.abs(c) / 100)},${String(Math.abs(c) % 100).padStart(2, '0')}`;
  const run = (lines) => parse('generic-bank', lines.join('\n') + '\n', DMY);
  test('two exports pasted, each with its own matching "Total": both left out with the total note', () => {
    const r = run([H, ...fr(1, 15), `31/10/2026;Total;${eur(-sum(1, 15))}`, H, ...fr(16, 30), `31/10/2026;Total;${eur(-sum(16, 30))}`]);
    assert.equal(r.transactions.length, 30);
    assert.equal(r.meta.rowsRead, 30);
    assert.ok(!r.transactions.some((t) => /total/i.test(t.description)));
    assert.ok(r.warnings.includes('Left out 2 line(s) that hold only a balance or a total: 31/10/2026 Total; 31/10/2026 Total.'), r.warnings.join(' | '));
  });
  test('one matching footer, Spanish header, "TOTAL" in capitals', () => {
    const r = run(['Fecha;Concepto;Importe', ...fr(1, 30), `31/10/2026;TOTAL;${eur(-sum(1, 30))}`]);
    assert.equal(r.transactions.length, 30);
  });
  test('a "Total" whose amount is not the sum stays a transaction (as before)', () => {
    const r = run([H, ...fr(1, 15), '31/10/2026;Total;-3.465,00', H, ...fr(16, 30), '31/10/2026;Total;-3.465,00']);
    assert.equal(r.transactions.length, 32);
    assert.equal(r.meta.copiesUnproven, true);
  });
  test('the TOTAL fuel merchant stays, also when it equals the one row above it', () => {
    assert.equal(run([H, ...fr(1, 30), '30/10/2026;TOTAL;-45,00']).transactions.length, 31);
    assert.equal(run([H, ...fr(1, 1), '02/10/2026;TOTAL;-1,01', ...fr(3, 30)]).transactions.length, 30);
  });
  test('"Total Energies" or "Total 3 Karten" is never a total line', () => {
    const r = run([H, ...fr(1, 2), `03/10/2026;Total Energies;${eur(-sum(1, 2))}`]);
    assert.equal(r.transactions.length, 3);
  });
  test('with a balance column the line is treated as before (kept)', () => {
    let bal = 100000;
    const rows = Array.from({ length: 10 }, (_, i) => { bal -= 101 + i; return `${String(1 + i).padStart(2, '0')}/10/2026;CARTE ${1 + i};-1,${String(1 + i).padStart(2, '0')};${eur(bal)}`; });
    const r = run(['Date;Libellé;Montant;Solde', ...rows, `31/10/2026;Total;${eur(-sum(1, 10))};`]);
    assert.equal(r.transactions.length, 11);
  });
  test('a copied "Total" left out still sets the pasted-twice gate flag, as when it was booked', () => {
    const lines = [H, '01/10/2026;CARTE A;-1,00', '02/10/2026;CARTE B;-2,00', '31/10/2026;Total;-3,00', H, '03/10/2026;CARTE C;-0,50', '04/10/2026;CARTE D;-2,50', '31/10/2026;Total;-3,00'];
    const r = run(lines);
    assert.equal(r.transactions.length, 4);
    assert.equal(r.meta.copiesUnproven, true);
    assert.ok(!r.warnings.some((w) => /exact cop/.test(w)), 'left-out lines are not named as kept copies');
  });
});

describe('R7-N2 (note only): the reader balance note says when amounts were rounded to cents', () => {
  const file = (amtDec) => {
    let bal = 500000; // thousandths
    const lines = ['Date,Description,Amount,Balance'];
    for (let i = 1; i <= 60; i++) {
      const a = amtDec === 3 ? -(1000 + (i % 5)) : -(1000 + (i % 5) * 10);
      bal += a;
      lines.push(`10/${String(1 + (i % 28)).padStart(2, '0')}/2026,CARD ${i},${(a / 1000).toFixed(amtDec)},${(bal / 1000).toFixed(3)}`);
    }
    return lines.join('\n') + '\n';
  };
  const SENT = ' Some amounts have more than two decimals and were rounded to cents, and that rounding can also make the balance miss on some steps.';
  test('three-decimal amounts and balance: the sentence is added to the balance note', () => {
    const r = parse('generic-bank', file(3), { decimal: '.' });
    const w = r.warnings.find((x) => /^The "Balance" column does not move by the amount on/.test(x));
    assert.ok(w && w.endsWith(SENT), r.warnings.join(' | '));
    assert.ok(w.startsWith('The "Balance" column does not move by the amount on'), 'the gate still matches the note by its start');
  });
  test('two-decimal amounts: no sentence', () => {
    const r = parse('generic-bank', file(2), { decimal: '.' });
    assert.ok(!r.warnings.some((x) => x.endsWith(SENT)), r.warnings.join(' | '));
  });
});

describe('evening review fixes', () => {
  test('R1: rows with their money only in a fee column, booked from it, count in rowsRead', () => {
    let bal = 100000;
    const lines = ['Date,Description,Money Out,Money In,Monthly Fee,Balance'];
    for (let i = 1; i <= 55; i++) {
      const fee = i % 5 === 0;
      const c = fee ? 500 : 1000 + i;
      bal -= c;
      lines.push(`10/${String(1 + (i % 28)).padStart(2, '0')}/2026,${fee ? 'MONTHLY FEE' : `CARD ${i}`},${fee ? '' : (c / 100).toFixed(2)},,${fee ? (c / 100).toFixed(2) : ''},${(bal / 100).toFixed(2)}`);
    }
    const r = parse('generic-bank', lines.join('\n') + '\n');
    assert.equal(r.transactions.length, 55, r.warnings.join(' | '));
    assert.equal(r.meta.rowsRead, 55);
  });
  const H = 'Date,Description,Amount';
  const rows = (n, from) => Array.from({ length: n }, (_, i) => `10/${String(1 + ((from + i) % 28)).padStart(2, '0')}/2026,CARD ${from + i},-${from + i}.00`);
  test('S1: a "TOTAL" purchase in the middle that equals the sum of the rows above stays', () => {
    const r = parse('generic-bank', [H, '10/01/2026,COFFEE,-20.00', '10/02/2026,LUNCH,-25.00', '10/03/2026,TOTAL,-45.00', ...rows(30, 4)].join('\n') + '\n');
    assert.equal(r.transactions.length, 33);
  });
  test('S1: a matching "Total" as the last row, followed by undated trailer lines, is left out', () => {
    const r = parse('generic-bank', [H, '10/01/2026,COFFEE,-20.00', '10/02/2026,LUNCH,-25.00', '10/03/2026,Total,-45.00', 'Printed 10/31,,', ',End of statement,'].join('\n') + '\n', { dateOrder: 'mdy' });
    assert.equal(r.transactions.length, 2, r.warnings.join(' | '));
  });
  test('S1: the sum is over the whole block, not since an earlier total', () => {
    const r = parse('generic-bank', [H, '10/01/2026,A,-1.00', '10/02/2026,B,-2.00', '10/03/2026,Total,-3.00', '10/04/2026,C,-4.00', '10/05/2026,D,-5.00', '10/06/2026,Total,-9.00'].join('\n') + '\n', { dateOrder: 'mdy' });
    // The first Total is not the last row; the last one is not the sum of the block (-15.00 with the first kept).
    assert.equal(r.transactions.length, 6);
    const r2 = parse('generic-bank', [H, '10/01/2026,A,-1.00', '10/02/2026,B,-2.00', '10/04/2026,C,-4.00', '10/06/2026,Total,-7.00'].join('\n') + '\n', { dateOrder: 'mdy' });
    assert.equal(r2.transactions.length, 3);
  });
});
