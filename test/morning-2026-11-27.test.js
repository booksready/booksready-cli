// Morning build 2026-11-27.
// Every file here is made up.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../index.js';

const rows = (n, from = 0) => Array.from({ length: n }, (_, i) => `10/${String(13 + ((from + i) % 15)).padStart(2, '0')}/2026,SHOP ${from + i},-${from + i + 1}.25`);
const H = 'Date,Description,Amount';
const run = (lines, o = {}) => parse('generic-bank', lines.join('\n') + '\n', o);

describe('(1) a title row that holds the word Date is not the header row', () => {
  test('title "Date,Amount Due,Minimum Payment" above the real header: the real header wins', () => {
    const r = run(['Date,Amount Due,Minimum Payment', 'Posted Date,Description,Amount', ...rows(5)]);
    assert.equal(r.transactions.length, 5);
    assert.equal(r.meta.mapping.date, 'Posted Date');
    assert.equal(r.meta.mapping.amount, 'Amount');
    assert.deepEqual(r.transactions.map((t) => t.amount), [-1.25, -2.25, -3.25, -4.25, -5.25]);
  });
  test('title and a subtitle above a Debit/Credit header, with a blank line', () => {
    const r = run(['Statement Date,Amount,Account Name', 'Checking,,', '', 'Posted Date,Payee,Debit,Credit', '10/13/2026,SHOP,1.00,', '10/14/2026,PAY,,5.00', '10/15/2026,X,2.00,']);
    assert.equal(r.meta.mapping.date, 'Posted Date');
    assert.deepEqual(r.transactions.map((t) => t.amount), [-1, 5, -2]);
  });
  test('titles that already worked still work', () => {
    for (const t of ['"Statement Date: 11/01/2026 to 11/30/2026"', 'Transactions by Date', 'Transactions by Date,Checking,Account 1234', 'Date,Printed,Statement', 'Date Printed,Statement Period,Account']) {
      const r = run([t, H, ...rows(4)]);
      assert.equal(r.transactions.length, 4, t);
      assert.equal(r.meta.mapping.amount, 'Amount', t);
    }
  });
  test('a header row followed by data is kept even when a names row comes further down', () => {
    const r = run([H, ...rows(3), 'Date,Amount Due,Minimum Payment', ...rows(2, 3)]);
    assert.equal(r.meta.mapping.date, 'Date');
    assert.equal(r.meta.mapping.amount, 'Amount');
    assert.equal(r.transactions.length, 5);
  });
  test('a title and a summary line with a date above the header (unchanged)', () => {
    const r = run(['Date Range,Total Amount,Account', '10/01/2026 - 10/31/2026,1133.40,Checking', H, '10/02/2026,COFFEE,-4.50', '10/13/2026,PAYROLL,1200.00', '10/25/2026,GROCERY,-62.10']);
    assert.equal(r.transactions.length, 3);
    assert.equal(r.meta.mapping.amount, 'Amount');
  });
  test('header note: a repeated title "Date,Printed,Statement" is named as a title line', () => {
    const r = run(['Date,Printed,Statement', H, ...rows(5), 'Date,Printed,Statement', H, ...rows(5, 5)]);
    assert.equal(r.transactions.length, 10);
    assert.ok(r.warnings.includes('The column header row appears 2 times and the line "Date, Printed, Statement" appears 2 times, so this file looks like several exports pasted together. The extra header and title lines were ignored.'), r.warnings.join(' | '));
    assert.equal(r.meta.headerRepeats, 2);
  });
  test('header note: only the title "Date,Printed,Statement" repeats', () => {
    const r = run(['Date,Printed,Statement', H, ...rows(5), 'Date,Printed,Statement', ...rows(5, 5)]);
    assert.ok(r.warnings.includes('The line "Date, Printed, Statement", which holds no date or amount, appears 2 times. The extra title lines were ignored.'), r.warnings.join(' | '));
    assert.ok(!r.warnings.some((w) => w.startsWith('The column header row appears')));
  });
  test('header note: only the header repeats (unchanged)', () => {
    const r = run([H, ...rows(5), H, ...rows(5, 5)]);
    assert.ok(r.warnings.includes('The column header row appears 2 times, so this file looks like several exports pasted together. The extra header rows were ignored.'));
  });
});

describe('(3) the more-than-two-decimals note names the column', () => {
  const file = ['Date,Description,Amount,Running Bal.', '10/13/2026,CARD 1,-2.00,500.00', '10/14/2026,CARD 2,-2.003,497.997', '10/15/2026,CARD 3,-1.00,496.997'];
  test('an amount cell is still "the amount"', () => {
    const r = run(file);
    assert.ok(r.warnings.includes('The row dated 2026-10-14 (CARD 2) has the amount "-2.003", which has more than two decimals; we used -2.00. Check that row.'), r.warnings.join(' | '));
  });
  test('a balance cell is called the balance, not "the amount", and its column is not quoted', () => {
    const r = run(file);
    assert.ok(r.warnings.includes('The row dated 2026-10-14 (CARD 2) has the balance "497.997", which has more than two decimals; we used 498.00. Check that row.'), r.warnings.join(' | '));
    assert.ok(!r.warnings.some((w) => /the amount "49\d\.997"/.test(w)));
    // convert-core.js skips a balance column a note names in quotes.
    assert.ok(!r.warnings.some((w) => /more than two decimals/.test(w) && w.includes('"Running Bal."')));
  });
  test('the converted amounts are unchanged', () => {
    assert.deepEqual(run(file).transactions.map((t) => t.amount), [-2, -2, -1]);
  });
});

describe('(2) subtotal lines and a grand Total (evening review S4)', () => {
  const W = 'Left out 3 line(s) that hold only a balance or a total: 10/15/2026 Total; 10/18/2026 Total; 10/19/2026 Total.';
  const chain = ['10/13/2026,A,-1.00', '10/14/2026,B,-2.00', '10/15/2026,Total,-3.00', '10/16/2026,C,-4.00', '10/17/2026,D,-5.00', '10/18/2026,Total,-9.00', '10/19/2026,Total,-12.00'];
  test('each subtotal equals its section and the grand total equals the rows: all three left out', () => {
    const r = run([H, ...chain]);
    assert.deepEqual(r.transactions.map((t) => t.description), ['A', 'B', 'C', 'D']);
    assert.equal(r.meta.rowsRead, 4);
    assert.ok(r.warnings.includes(W), r.warnings.join(' | '));
  });
  test('rows after the last subtotal: the grand total equals every row', () => {
    const r = run([H, '10/13/2026,A,-1.00', '10/14/2026,B,-2.00', '10/15/2026,TOTAL,-3.00', '10/16/2026,C,-4.00', '10/17/2026,D,-5.00', '10/19/2026,TOTAL,-12.00']);
    assert.deepEqual(r.transactions.map((t) => t.description), ['A', 'B', 'C', 'D']);
  });
  test('a subtotal that does not match its section: every line stays a transaction', () => {
    const r = run([H, '10/13/2026,A,-1.00', '10/14/2026,B,-2.00', '10/15/2026,Total,-4.00', '10/16/2026,C,-4.00', '10/17/2026,D,-5.00', '10/18/2026,Total,-9.00', '10/19/2026,Total,-12.00']);
    assert.equal(r.transactions.length, 7);
  });
  test('a grand total that does not match: every line stays a transaction', () => {
    const r = run([H, ...chain.slice(0, -1), '10/19/2026,Total,-20.00']);
    assert.equal(r.transactions.length, 7);
  });
  test('a mid-file TOTAL purchase with no grand total at the end is booked', () => {
    const r = run([H, '10/13/2026,COFFEE,-20.00', '10/14/2026,LUNCH,-25.00', '10/15/2026,TOTAL,-45.00', '10/16/2026,BOOKS,-7.00', '10/17/2026,GAS,-30.00']);
    assert.equal(r.transactions.length, 5);
  });
  test('a file with a balance column is untouched', () => {
    const r = run(['Date,Description,Amount,Balance', '10/13/2026,A,-1.00,99.00', '10/14/2026,B,-2.00,97.00', '10/15/2026,Total,-3.00,', '10/16/2026,C,-4.00,93.00', '10/17/2026,D,-5.00,88.00', '10/18/2026,Total,-9.00,', '10/19/2026,Total,-12.00,']);
    assert.equal(r.transactions.length, 7);
  });
  test('Debit/Credit columns: the chain is proven on the signed amounts', () => {
    const r = run(['Date,Description,Debit,Credit', '10/13/2026,A,1.00,', '10/14/2026,PAY,,10.00', '10/15/2026,Total,,9.00', '10/16/2026,C,4.00,', '10/17/2026,D,5.00,', '10/18/2026,Total,9.00,', '10/19/2026,Total,,0.00']);
    // The grand total is 0.00 here, so nothing is proven: all lines stay (0.00 rows are skipped as zero).
    assert.equal(r.transactions.length, 6);
    const r2 = run(['Date,Description,Debit,Credit', '10/13/2026,A,1.00,', '10/14/2026,PAY,,10.00', '10/15/2026,Total,,9.00', '10/16/2026,C,4.00,', '10/17/2026,D,1.00,', '10/18/2026,Total,5.00,', '10/19/2026,Total,,4.00']);
    assert.deepEqual(r2.transactions.map((t) => t.description), ['A', 'PAY', 'C', 'D']);
  });
  test('a chain pasted twice still counts as copies for the gate flag', () => {
    const r = run([H, ...chain, H, ...chain]);
    assert.equal(r.transactions.length, 8);
    assert.equal(r.meta.copiesUnproven, true);
  });
});

describe('(4) a note when most amounts have the opposite sign to the balance', () => {
  // 12 made-up bank rows; the balance is after each row. sign -1 writes every
  // amount with the opposite sign to the balance's move.
  const make = ({ sign = -1, drop = -1 } = {}) => {
    let bal = 1000;
    const out = ['Date,Description,Amount,Balance'];
    for (let i = 0; i < 12; i++) {
      const real = i % 4 === 0 ? 250 + i : -(10 + i * 3);
      bal += real;
      if (i === drop) continue;
      out.push(`10/${String(i + 2).padStart(2, '0')}/2026,ITEM ${i},${(sign * real).toFixed(2)},${bal.toFixed(2)}`);
    }
    return out;
  };
  const S = ' On the other 9 step(s) it moves by minus the amount, so most amounts have the opposite sign to the balance. On a bank account that means those signs are reversed: set "Signs" to "Flip" and convert again. On a credit card, where "Balance" is the amount owed, this is expected.';
  const NOTE = 'The "Balance" column does not move by the amount on 1 of 10 step(s) from row to row. Rows may be missing or out of order; check the preview against your statement.';
  // Evening 2026-11-27 (review S1): the sign note's first count is now the
  // steps the amounts as read do not fit (10 of 10, was "1 of 10").
  const FLIP_NOTE = 'The "Balance" column does not move by the amount on 10 of 10 step(s) from row to row. It moves by minus the amount on 9 of 10 step(s), so most amounts have the opposite sign to the balance. On a bank account that means those signs are reversed: set "Signs" to "Flip" and convert again. On a credit card, where "Balance" is the amount owed, this is expected. On the other 1 step(s), rows may be missing or out of order; check the preview against your statement.';
  test('reversed signs and a row missing, signs as in the file: the note says so', () => {
    const r = run(make({ drop: 5 }), { invertSign: false });
    assert.ok(r.warnings.includes(FLIP_NOTE), r.warnings.join(' | '));
    assert.ok(!r.warnings.includes(NOTE + S));
  });
  test('the converted rows are unchanged by the note', () => {
    const r = run(make({ drop: 5 }), { invertSign: false });
    assert.equal(r.transactions.length, 11);
    assert.deepEqual(r.transactions.slice(0, 2).map((t) => t.amount), [-250, 13]);
  });
  test('after "Flip" the plain note stays, with no sign sentence', () => {
    const r = run(make({ drop: 5 }), { invertSign: true });
    assert.ok(r.warnings.includes(NOTE), r.warnings.join(' | '));
  });
  test('signs that match the balance and a row missing: no sign sentence', () => {
    const r = run(make({ sign: 1, drop: 5 }));
    assert.ok(r.warnings.includes(NOTE), r.warnings.join(' | '));
    assert.ok(!r.warnings.some((w) => w.includes('opposite sign to the balance')));
  });
  test('a card file ("Balance Owed") with a row missing: no sign sentence', () => {
    const lines = make({ drop: 5 });
    lines[0] = 'Date,Description,Amount,Balance Owed';
    const r = run(lines, { invertSign: false });
    assert.ok(r.warnings.includes(NOTE.replace('"Balance"', '"Balance Owed"')), r.warnings.join(' | '));
  });
  test('reversed signs and nothing missing, no answer: still the question, no note', () => {
    assert.throws(() => run(make()), (e) => e.code === 'AMBIGUOUS_COLUMNS' && e.details.option === 'invertSign');
  });
});
