// Regression tests for the fourth check's defects (D1 to D8,
// the review notes). The repro
// files are read from the review notes
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '../index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPRO = path.join(HERE, 'repro', 'check4');
const repro = (f) => fs.readFileSync(path.join(REPRO, fs.readdirSync(REPRO).find((x) => x.startsWith(f + '-'))), 'utf8');
const cents = (r) => r.transactions.map((t) => Math.round(t.amount * 100));
const has = (warnings, s) => warnings.some((w) => w.includes(s));
const P = (text, o = {}) => parse('generic-bank', text, { dateOrder: 'mdy', ...o });
const A = (text, o = {}) => parse('auto', text, { dateOrder: 'mdy', ...o });
const err = (fn) => { try { fn(); } catch (e) { return e; } return null; };
const opt = (fn) => { const e = err(fn); return e && e.details ? e.details.option : e ? e.code : 'NO ERROR'; };
const answer = (text, o, re, run = P) => { const e = err(() => run(text, o)); assert.ok(e && e.details, `expected a question, got ${e ? e.code : 'no error'}`); const c = e.details.candidates.find((x) => re.test(x.label)); assert.ok(c, `no candidate matching ${re} in ${e.details.candidates.map((x) => x.label).join(' / ')}`); return { ...o, [c.option || e.details.option]: c.value }; };
const sum = (a) => a.reduce((x, y) => x + y, 0);

// Money in only: deposits on some rows, interest on others.
const D1_ROWS = [['09/01/2026', 'DEPOSIT', '3133.49', ''], ['09/02/2026', 'INTEREST', '', '4.49'], ['09/03/2026', 'DEPOSIT', '152.34', ''], ['09/05/2026', 'INTEREST', '', '1.33'], ['09/10/2026', 'DEPOSIT', '400.39', ''], ['09/14/2026', 'DEPOSIT', '25.00', '']];
const D1_CENTS = [313349, 449, 15234, 133, 40039, 2500];
const twoIn = (h1, h2, bal = true, start = 100000) => {
  let b = start;
  const lines = [`Date,Description,${h1},${h2}${bal ? ',Balance' : ''}`];
  for (const [d, t, x, y] of D1_ROWS) { b += Math.round(Number(x || 0) * 100) + Math.round(Number(y || 0) * 100); lines.push(`${d},${t},${x},${y}${bal ? `,${(b / 100).toFixed(2)}` : ''}`); }
  return lines.join('\n') + '\n';
};

describe('D1: two money-in columns are never read as an out/in pair', () => {
  test('repro files: Deposits + Interest, with and without a balance, every row money in', () => {
    for (const f of ['D1', 'D1b']) {
      const r = A(repro(f));
      assert.ok(cents(r).every((c) => c > 0), f);
      assert.equal(cents(r).length, 20, f);
    }
  });
  test('money-in names next to Deposits or Credits, with and without a balance', () => {
    for (const [a, b] of [['Deposits', 'Interest'], ['Deposits', 'Dividends'], ['Deposits', 'Interest Earned'], ['Deposits', 'Refunds'], ['Credits', 'Interest'], ['Interest', 'Deposits'], ['Deposit Amount', 'Dividend'], ['Money In', 'Interest Paid']]) {
      for (const bal of [true, false]) {
        const t = twoIn(a, b, bal);
        // "Refunds" with no balance is asked: a merchant pays refunds out.
        if (b === 'Refunds' && !bal) { assert.equal(opt(() => P(t)), 'pairOut'); assert.deepEqual(cents(P(t, answer(t, {}, /both are money in/))), D1_CENTS); continue; }
        assert.deepEqual(cents(P(t)), D1_CENTS, `${a} + ${b} ${bal ? 'with' : 'without'} balance`);
      }
    }
  });
  test('unknown names: a balance that rises with both makes both money in, with a note', () => {
    const r = A(twoIn('Col A', 'Col B'));
    assert.deepEqual(cents(r), D1_CENTS);
    assert.ok(has(r.warnings, 'both read as money in'));
  });
  test('unknown names and no balance: asked, and "both are money in" is one answer', () => {
    const t = twoIn('Col A', 'Col B', false);
    assert.equal(opt(() => A(t)), 'pairOut');
    assert.deepEqual(cents(A(t, answer(t, {}, /both are money in/, A))), D1_CENTS);
    const r = A(t, answer(t, {}, /"Col A" is money out/, A));
    assert.ok(cents(r).some((c) => c < 0));
  });
  test('a money-in name next to an unnamed column: a balance rising with both is asked; with no balance the names make the pair', () => {
    const t0 = twoIn('Deposits', 'Other');
    assert.equal(opt(() => P(t0)), 'pairOut');
    assert.deepEqual(cents(P(t0, answer(t0, {}, /both are money in/))), D1_CENTS);
    // Review B4: Payments/Deposits, Payments/Receipts with no balance convert
    // with no question, as before.
    for (const [o, i] of [['Payments', 'Deposits'], ['Payments', 'Receipts'], ['Bills', 'Deposits']]) {
      const t = `Date,Description,${o},${i}\n09/01/2026,A,12.50,\n09/02/2026,B,,100.00\n09/03/2026,C,7.25,\n09/04/2026,D,3.00,\n`;
      assert.deepEqual(cents(P(t, { invertSign: false })), [-1250, 10000, -725, -300], `${o}/${i}`);
    }
    // The balance proves "Other" is money out.
    let b = 100000; const lines = ['Date,Description,Deposits,Other,Balance'];
    for (const [d, tx, x, y] of D1_ROWS) { b += Math.round(Number(x || 0) * 100) - Math.round(Number(y || 0) * 100); lines.push(`${d},${tx},${x},${y},${(b / 100).toFixed(2)}`); }
    assert.deepEqual(cents(P(lines.join('\n') + '\n')), [313349, -449, 15234, -133, 40039, 2500]);
  });
  test('a money-in name next to an unnamed column used only on the first row: asked', () => {
    const t = 'Date,Description,Strukmi,Received,Balance\n01/18/2026,INTEREST CREDIT,39.61,,5545.91\n01/19/2026,A,,1105.68,6651.59\n01/20/2026,B,,1971.80,8623.39\n01/21/2026,C,,2565.18,11188.57\n';
    assert.equal(opt(() => P(t)), 'pairOut');
    assert.deepEqual(cents(P(t, answer(t, {}, /both are money in/))), [3961, 110568, 197180, 256518]);
  });
  test('both named money in, but the balance proves an out/in pair: asked', () => {
    // "Interest" here moves the balance down.
    let b = 100000; const lines = ['Date,Description,Deposits,Interest,Balance'];
    for (const [d, t, x, y] of D1_ROWS) { b += Math.round(Number(x || 0) * 100) - Math.round(Number(y || 0) * 100); lines.push(`${d},${t},${x},${y},${(b / 100).toFixed(2)}`); }
    const t = lines.join('\n') + '\n';
    assert.equal(opt(() => P(t)), 'pairOut');
    assert.deepEqual(cents(P(t, answer(t, {}, /"Interest" is money out/))), [313349, -449, 15234, -133, 40039, 2500]);
  });
  test('a real out/in pair is unchanged: Withdrawals/Deposits, Charges/Refunds, Debit/Credit', () => {
    for (const [o, i] of [['Withdrawals', 'Deposits'], ['Charges', 'Refunds'], ['Debit', 'Credit'], ['Checks', 'Deposits']]) {
      const t = `Date,Description,${o},${i}\n09/01/2026,A,12.50,\n09/02/2026,B,,100.00\n09/03/2026,C,7.25,\n09/04/2026,D,3.00,\n`;
      assert.deepEqual(cents(P(t, { invertSign: false })), [-1250, 10000, -725, -300], `${o}/${i}`);
    }
  });
});

describe('review round 1: signed money-in columns, card interest, deposit-heavy checking', () => {
  const rowsB1 = [['09/01/2026', 'DEPOSIT', '500.00', ''], ['09/02/2026', 'OD INTEREST', '', '-4.15'], ['09/03/2026', 'DEPOSIT', '152.34', ''], ['09/05/2026', 'INTEREST', '', '1.12'], ['09/10/2026', 'DEPOSIT', '40.00', ''], ['09/14/2026', 'OD INTEREST', '', '-2.30']];
  const want = [50000, -415, 15234, 112, 4000, -230];
  test('B1: a minus sign in a money-in column is money out, with and without a balance', () => {
    let b = 100000;
    const nob = 'Date,Description,Deposits,Interest\n' + rowsB1.map((r) => r.join(',')).join('\n') + '\n';
    const bal = 'Date,Description,Deposits,Interest,Balance\n' + rowsB1.map((r) => { b += Math.round(Number(r[2] || r[3]) * 100); return [...r, (b / 100).toFixed(2)].join(','); }).join('\n') + '\n';
    for (const t of [nob, bal]) { const r = P(t); assert.deepEqual(cents(r), want); assert.ok(has(r.warnings, 'minus sign')); }
  });
  test('B2: Interest next to Debit/Credit on a card is never booked as money in', () => {
    const t = 'Date,Description,Debit,Credit,Interest\n09/01/2026,SHELL,40.00,,\n09/02/2026,PAYMENT,,100.00,\n09/03/2026,AMAZON,25.00,,\n09/04/2026,INTEREST CHARGE ON PURCHASES,,,22.18\n';
    for (const o of [{}, { accountType: 'creditcard' }]) {
      const e = err(() => P(t, { invertSign: false, ...o }));
      if (!e) assert.ok(!cents(P(t, { invertSign: false, ...o })).includes(2218));
    }
    const t2 = 'Date,Description,Credits,Interest\n09/01/2026,PAYMENT,100.00,\n09/04/2026,INTEREST CHARGE,,22.18\n09/05/2026,REFUND,5.00,\n';
    assert.equal(opt(() => P(t2, { accountType: 'creditcard' })), 'pairOut');
  });
  test('B3: a checking month with many small deposits and many bills is not asked', () => {
    const rows = []; let b = 50000;
    for (let k = 0; k < 25; k++) { const a = k % 3 === 2 ? -(20000 + k * 300) : 2500 + k * 100; b += a; rows.push(`09/${String(k + 1).padStart(2, '0')}/2026,R${k},${(a / 100).toFixed(2)},${(b / 100).toFixed(2)}`); }
    assert.equal(cents(P('Date,Description,Amount,Balance\n' + rows.join('\n') + '\n')).length, 25);
  });
});

describe('D2: a card-shaped file with a rising balance is asked again', () => {
  test('repro: owed balance, purchases positive, no card column: asked, and both answers give one of the two readings', () => {
    const t = repro('D2');
    assert.equal(opt(() => A(t)), 'invertSign');
    const yes = cents(A(t, answer(t, {}, /^Yes/, A)));
    const no = cents(A(t, answer(t, {}, /^No/, A)));
    assert.deepEqual(yes, no.map((c) => -c));
    assert.ok(yes.filter((c) => c < 0).length === 16);
  });
  test('balances named as an amount owed are card evidence', () => {
    for (const bn of ['Statement Balance', 'Balance Owed', 'Outstanding Balance', 'Amount Owed', 'Current Balance Owed']) {
      const t = `Date,Description,Amount,${bn}\n09/01/2026,SHELL,40.00,140.00\n09/02/2026,PAYMENT,-100.00,40.00\n09/03/2026,AMAZON,25.00,65.00\n09/04/2026,STAPLES,10.00,75.00\n`;
      assert.equal(opt(() => P(t)), 'invertSign', bn);
      const r = P(t, answer(t, {}, /^Yes/));
      assert.deepEqual(cents(r), [-4000, 10000, -2500, -1000], bn);
    }
  });
  test('with a transaction date and a post date and an owed balance name: asked', () => {
    const t = 'Transaction Date,Post Date,Description,Amount,Statement Balance\n09/01/2026,09/02/2026,SHELL,40.00,140.00\n09/02/2026,09/03/2026,PAYMENT,-100.00,40.00\n09/03/2026,09/04/2026,AMAZON,25.00,65.00\n';
    assert.equal(opt(() => P(t)), 'invertSign');
  });
  test('a checking file with both signs and a balance that chains stays unasked, deposits few or many', () => {
    // Deposit-heavy month: more deposits than payments, deposits larger.
    const rows = [['09/01/2026', 'PAYROLL', 2500.00], ['09/02/2026', 'SHELL', -40.00], ['09/03/2026', 'DEPOSIT', 800.00], ['09/05/2026', 'ZELLE FROM K', 300.00], ['09/09/2026', 'RENT', -1200.00], ['09/15/2026', 'PAYROLL', 2500.00], ['09/20/2026', 'DEPOSIT', 150.00]];
    let b = 100000; const t = 'Date,Description,Amount,Balance\n' + rows.map(([d, s, a]) => { b += Math.round(a * 100); return `${d},${s},${a.toFixed(2)},${(b / 100).toFixed(2)}`; }).join('\n') + '\n';
    const r = P(t);
    assert.deepEqual(cents(r), rows.map((x) => Math.round(x[2] * 100)));
    // Payment-heavy month.
    const rows2 = [['09/01/2026', 'PAYROLL', 2500.00], ['09/02/2026', 'SHELL', -40.00], ['09/03/2026', 'AMAZON', -80.00], ['09/09/2026', 'RENT', -1200.00]];
    b = 100000; const t2 = 'Date,Description,Amount,Balance\n' + rows2.map(([d, s, a]) => { b += Math.round(a * 100); return `${d},${s},${a.toFixed(2)},${(b / 100).toFixed(2)}`; }).join('\n') + '\n';
    assert.deepEqual(cents(P(t2)), rows2.map((x) => Math.round(x[2] * 100)));
  });
  test('an Ending Balance or Current Balance is not an owed balance', () => {
    for (const bn of ['Ending Balance', 'Current Balance', 'Running Balance']) {
      const t = `Date,Description,Amount,${bn}\n09/01/2026,PAYROLL,2500.00,3500.00\n09/02/2026,SHELL,-40.00,3460.00\n09/03/2026,DEPOSIT,800.00,4260.00\n09/04/2026,RENT,-1200.00,3060.00\n`;
      assert.deepEqual(cents(P(t)), [250000, -4000, 80000, -120000], bn);
    }
  });
});

describe('D3: status columns under outcome and state headers', () => {
  test('repro: Result Approved/Declined leaves the declined rows out with a counted note', () => {
    const r = A(repro('D3'));
    assert.equal(cents(r).length, 16);
    assert.ok(has(r.warnings, 'Left out 4 row(s) with the state declined'));
  });
  const file = (h, vals) => `Date,Description,Amount,${h}\n` + vals.map((v, k) => `09/${String(k + 1).padStart(2, '0')}/2026,ROW ${k},${k % 2 ? '-' : ''}${10 + k}.00,${v}`).join('\n') + '\n09/13/2026,LAST,-1.00,' + vals[0] + '\n';
  test('Outcome Success/Failed, Disposition Approved/Declined, Txn State Completed/Reversed: not-booked rows left out', () => {
    for (const [h, ok, bad] of [['Outcome', 'Success', 'Failed'], ['Disposition', 'Approved', 'Declined'], ['Txn State', 'Completed', 'Reversed'], ['Result', 'Completed', 'Cancelled'], ['State', 'Completed', 'Voided']]) {
      const r = P(file(h, [ok, ok, bad, ok, ok]));
      assert.equal(cents(r).length, 5, h);
      assert.ok(has(r.warnings, 'Left out 1 row(s)'), h);
    }
  });
  test('Unconfirmed is pending; an unknown word next to it is asked', () => {
    const t = file('State', ['Udført', 'Udført', 'Unconfirmed', 'Udført', 'Wobbled']);
    assert.equal(opt(() => P(t)), 'statusWords');
    const r = P(file('State', ['Completed', 'Completed', 'Unconfirmed', 'Completed', 'Completed']));
    assert.equal(cents(r).length, 5);
    assert.ok(has(r.warnings, 'pending'));
  });
  test('an unknown word under Result next to a known one is asked', () => {
    assert.equal(opt(() => P(file('Result', ['Approved', 'Approved', 'Wobbled', 'Approved', 'Approved']))), 'statusWords');
  });
  test('State with US state codes or place names is not a status column', () => {
    for (const v of [['CA', 'NY', 'TX', 'CA', 'WA'], ['California', 'Texas', 'Texas', 'California', 'Texas']]) assert.equal(cents(P(file('State', v), { invertSign: false })).length, 6);
  });
  test('Mercury: Sent is booked, no status question', () => {
    const t = 'Date (UTC),Description,Amount,Status,Source Account\n09/01/2026,STRIPE,500.00,Sent,Ops Checking 1234\n09/02/2026,AWS,-20.00,Sent,Ops Checking 1234\n09/03/2026,GUSTO,-300.00,Pending,Ops Checking 1234\n09/04/2026,FIGMA,-15.00,Sent,Ops Checking 1234\n';
    const r = A(t, { invertSign: false });
    assert.deepEqual(cents(r), [50000, -2000, -1500]);
  });
});

describe('D5, D7, D8: summary lines, CR suffix, Unicode minus', () => {
  test('D5: Balance Forward and dated totals lines are left out with a note', () => {
    const r = A(repro('D5'));
    assert.equal(cents(r).length, 20);
    assert.ok(!cents(r).includes(481237));
    assert.ok(has(r.warnings, 'Balance Forward'));
    const r2 = A(repro('D5b'));
    assert.equal(cents(r2).length, 20);
    assert.ok(has(r2.warnings, 'Period totals'));
    for (const d of ['Opening Balance', 'Beginning Balance', 'BALANCE BROUGHT FORWARD', 'Grand Total', 'Totals']) {
      const t = `Date,Description,Amount\n09/01/2026,${d},500.00\n09/02/2026,SHELL,-40.00\n09/03/2026,PAYROLL,900.00\n`;
      assert.deepEqual(cents(P(t, { invertSign: false })), [-4000, 90000], d);
    }
  });
  test('D5: a merchant whose name holds a summary word is kept', () => {
    assert.deepEqual(cents(P('Date,Description,Amount\n09/01/2026,TOTAL,-50.00\n09/02/2026,SHELL,-40.00\n09/03/2026,PAYROLL,900.00\n', { invertSign: false })), [-5000, -4000, 90000]);
    const t = 'Date,Description,Amount\n09/01/2026,TOTAL WINE & MORE,-50.00\n09/02/2026,BALANCE FITNESS,-40.00\n09/03/2026,PAYROLL,900.00\n';
    assert.deepEqual(cents(P(t, { invertSign: false })), [-5000, -4000, 90000]);
  });
  test('D7: CR on credits only, plain debits: plain rows are money out', () => {
    const r = A(repro('D7'));
    assert.equal(cents(r).filter((c) => c > 0).length, 4);
    assert.equal(cents(r).filter((c) => c < 0).length, 16);
    assert.ok(has(r.warnings, '"CR"'));
  });
  test('D8: the Unicode minus sign is a minus', () => {
    const r = A(repro('D8'));
    assert.equal(cents(r).length, 20);
    assert.equal(cents(r).filter((c) => c < 0).length, 16);
    assert.equal(sum(cents(P('Date,Description,Amount\n09/01/2026,A,−12.50\n09/02/2026,B,100.00\n09/03/2026,C,−3.00\n'))), 10000 - 1250 - 300);
  });
});

describe('second money-in names Div, Divs, Gains (open items 2026-11-18; Int and Distribution(s) stay out)', () => {
  const NEW = ['Div', 'Divs', 'Div.', 'Gains', 'Capital Gains', 'Div Payments'];
  test('next to Deposits, Credits or Money In, with and without a balance, every row money in', () => {
    for (const a of ['Deposits', 'Credits', 'Money In']) for (const b of NEW) for (const bal of [true, false]) {
      assert.deepEqual(cents(P(twoIn(a, b, bal))), D1_CENTS, `${a} + ${b} ${bal ? 'with' : 'without'} balance`);
      assert.deepEqual(cents(P(twoIn(b, a, bal))), D1_CENTS, `${b} + ${a} ${bal ? 'with' : 'without'} balance`);
    }
  });
  test('a balance that falls with the new column is asked, and the answer books it as money out', () => {
    for (const name of ['Div', 'Divs', 'Gains']) {
      let b = 100000; const lines = [`Date,Description,Deposits,${name},Balance`];
      for (const [d, tx, x, y] of D1_ROWS) { b += Math.round(Number(x || 0) * 100) - Math.round(Number(y || 0) * 100); lines.push(`${d},${tx},${x},${y},${(b / 100).toFixed(2)}`); }
      const t = lines.join('\n') + '\n';
      assert.equal(opt(() => P(t)), 'pairOut', name);
      assert.deepEqual(cents(P(t, answer(t, {}, new RegExp(`"${name}" is money out`)))), [313349, -449, 15234, -133, 40039, 2500], name);
    }
  });
  test('a minus sign in the Gains column is money out', () => {
    const rows = [['09/01/2026', 'DEPOSIT', '500.00', ''], ['09/02/2026', 'LOSS', '', '-4.15'], ['09/03/2026', 'DEPOSIT', '152.34', ''], ['09/05/2026', 'GAIN', '', '1.12']];
    const r = P('Date,Description,Deposits,Gains\n' + rows.map((x) => x.join(',')).join('\n') + '\n');
    assert.deepEqual(cents(r), [50000, -415, 15234, 112]);
    assert.ok(has(r.warnings, 'minus sign'));
  });
  test('whole words only: Division, Divide, Dividers, Divided, Individual, Gain read as an unnamed column, as before', () => {
    for (const name of ['Division', 'Divide', 'Dividers', 'Divided', 'Individual', 'Gain']) {
      // With a rising balance a money-in name next to an unnamed column is asked (not both money in).
      assert.equal(opt(() => P(twoIn('Deposits', name))), 'pairOut', `${name} with balance`);
      // With no balance the "Deposits" name makes the pair: the other column is money out.
      assert.deepEqual(cents(P(twoIn('Deposits', name, false))), [313349, -449, 15234, -133, 40039, 2500], `${name} without balance`);
    }
  });
  test('Int, Distribution and Distributions are still not money-in names', () => {
    for (const name of ['Int', 'Distribution', 'Distributions', "Int'l"]) {
      assert.equal(opt(() => P(twoIn('Deposits', name))), 'pairOut', `${name} with balance`);
      assert.deepEqual(cents(P(twoIn('Deposits', name, false))), [313349, -449, 15234, -133, 40039, 2500], `${name} without balance`);
    }
  });
  test('real out/in pairs and a "Div Rate" column are unchanged', () => {
    for (const [o, i] of [['Withdrawals', 'Deposits'], ['Debit', 'Credit'], ['Withdrawals', 'Gains']]) {
      const t = `Date,Description,${o},${i}\n09/01/2026,A,12.50,\n09/02/2026,B,,100.00\n09/03/2026,C,7.25,\n09/04/2026,D,3.00,\n`;
      assert.deepEqual(cents(P(t, { invertSign: false })), [-1250, 10000, -725, -300], `${o}/${i}`);
    }
    const t = 'Date,Description,Amount,Div Rate\n09/01/2026,A,-12.50,4.1\n09/02/2026,B,100.00,4.1\n09/03/2026,C,-7.25,4.1\n';
    assert.deepEqual(cents(P(t, { invertSign: false })), [-1250, 10000, -725]);
  });
  test('on a card, Credits next to Div is asked', () => {
    const t = 'Date,Description,Credits,Div\n09/01/2026,PAYMENT,100.00,\n09/04/2026,INTEREST CHARGE,,22.18\n09/05/2026,REFUND,5.00,\n';
    assert.equal(opt(() => P(t, { accountType: 'creditcard' })), 'pairOut');
  });
});
