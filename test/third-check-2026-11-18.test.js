// Regression tests for the third check's defects (C1 to C12,
// the review notes) and for the
// class behind each: a column's role comes from what its header means and
// from evidence in the file, never from one letter or one word alone; a
// running balance that chains is used to prove or fix the booked amounts.
// The repro files are read from the review notes
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '../index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPRO = path.join(HERE, 'repro', 'check3');
const repro = (f) => fs.readFileSync(path.join(REPRO, fs.readdirSync(REPRO).find((x) => x.startsWith(f + '-'))), 'utf8');
const cents = (r) => r.transactions.map((t) => Math.round(t.amount * 100));
const has = (warnings, s) => warnings.some((w) => w.includes(s));
// Dates as the user chose (month first), so short test files are not asked the
// date order.
const P = (text, o = {}) => parse('generic-bank', text, { dateOrder: 'mdy', ...o });
const err = (fn) => { try { fn(); } catch (e) { return e; } return null; };
const opt = (fn) => { const e = err(fn); return e && e.details ? e.details.option : e ? e.code : 'NO ERROR'; };
// Follow one question: the candidate whose label matches.
const answer = (text, o, re) => { const e = err(() => P(text, o)); assert.ok(e && e.details, `expected a question, got ${e ? e.code : 'no error'}`); const c = e.details.candidates.find((x) => re.test(x.label)); assert.ok(c, `no candidate matching ${re} in ${e.details.candidates.map((x) => x.label).join(' / ')}`); return { ...o, [c.option || e.details.option]: c.value }; };

describe('C4: single letters, approval and receipt columns, merchant names', () => {
  test('a letter column with P under Cat, Code, Class, Tax keeps every row', () => {
    assert.deepEqual(cents(P(repro('c4a'))), [-450, 100007, -1789, -120000, -8000]);
    assert.deepEqual(cents(P(repro('c4b'))).length, 11);
    for (const h of ['Cat', 'Category Code', 'Class', 'Tax', 'Code', 'Tag']) {
      const t = `Date,Description,Amount,${h}\n03/02/2026,A,-4.50,P\n03/04/2026,B,1000.07,B\n03/16/2026,C,-17.89,T\n03/27/2026,D,-12.00,P\n`;
      assert.deepEqual(cents(P(t, { invertSign: false })), [-450, 100007, -1789, -1200], h);
    }
  });
  test('letters under a header that names a status still mark pending rows', () => {
    const t = 'Date,Description,Amount,Status\n03/02/2026,A,-4.50,C\n03/04/2026,B,1000.07,C\n03/16/2026,C,-17.89,P\n';
    const r = P(t, { invertSign: false });
    assert.deepEqual(cents(r), [-450, 100007]);
    assert.ok(has(r.warnings, 'pending'));
  });
  test('"Approval Status: Pending" is asked, and Booked keeps every row', () => {
    const t = repro('c4c');
    assert.equal(opt(() => P(t)), 'statusWords');
    assert.equal(cents(P(t, answer(t, {}, /^Booked/))).length, 11);
    assert.equal(cents(P(t, answer(t, {}, /^Pending/))).length, 6);
  });
  test('a Receipt column with Attached and Pending is not a status column', () => {
    assert.equal(cents(P(repro('c4d'))).length, 11);
  });
  test('a merchant named "Pending Coffee" is kept, with a note', () => {
    const r = P(repro('c4e'));
    assert.equal(cents(r).length, 11);
    assert.ok(has(r.warnings, 'starts with "Pending"'));
  });
  test('"PENDING - " and "*PENDING*" markers still leave the row out', () => {
    for (const d of ['PENDING - AMAZON', '*PENDING* AMAZON', '[Pending] AMAZON', 'Pending: AMAZON', 'PENDING']) {
      const r = P(`Date,Description,Amount\n03/02/2026,${d},-4.50\n03/04/2026,PAYROLL,1000.07\n03/16/2026,SHELL,-17.89\n`, { invertSign: false });
      assert.deepEqual(cents(r), [100007, -1789], d);
    }
  });
  test('a "Pending" description with no running balance on that row is left out', () => {
    const r = P('Date,Description,Amount,Balance\n03/02/2026,SHELL,-17.89,982.11\n03/04/2026,PAYROLL,1000.07,1982.18\n03/16/2026,PENDING AMAZON,-4.50,\n', { invertSign: false });
    assert.deepEqual(cents(r), [-1789, 100007]);
  });
});

describe('every check3 repro: right, or asked with a right answer', () => {
  test('test-support/third-check-run.mjs passes on this engine', async () => {
    const { spawnSync } = await import('node:child_process');
    const r = spawnSync(process.execPath, [path.join(HERE, '..', 'test-support', 'third-check-run.mjs'), path.join(HERE, '..', 'index.js'), path.join(HERE, 'repro', 'check3')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout.split('\n').filter((l) => /WRONG|NO right|REFUSED|bad/.test(l)).join('\n'));
  });
});

describe('C1, C2: money-out / money-in pairs whatever their names and signs', () => {
  test('Checks & Debits / Deposits & Credits keeps every money-out row', () => {
    assert.deepEqual(cents(P(repro('c1'))), [-450, 100007, -1789, -120000]);
  });
  test('Amount Debit / Amount Credit with unsigned debits books them as money out', () => {
    assert.deepEqual(cents(P(repro('c2a'))), [-450, 100007, -1789, -120000]);
    assert.deepEqual(cents(P(repro('c2b'))), [-450, 100007, -1789, -120000]);
  });
  test('a month with no money in still reads the money-out column', () => {
    assert.deepEqual(cents(P('Date,Deposits & Credits,Checks & Debits,Memo\n12/16/2026,,112.51,A\n12/12/2026,,101.35,B\n')), [-10135, -11251]);
  });
  test('names the balance disproves on a bank file are asked; a card balance owed is expected', () => {
    const t = 'Date,Description,Debits,Credits,Balance\n03/02/2026,A,4.50,,1004.50\n03/04/2026,B,,100.00,904.50\n03/16/2026,C,17.89,,922.39\n';
    assert.equal(opt(() => P(t)), 'pairOut');
    assert.deepEqual(cents(P(t, { pairOut: 'Credits' })), [450, -10000, 1789]);
    assert.deepEqual(cents(P(t, { accountType: 'creditcard' })), [-450, 10000, -1789]);
  });
  test('unnamed sides: the balance decides, or the user is asked', () => {
    const withBal = 'Date,Description,Zorp,Quux,Remaining\n03/02/2026,A,4.50,,995.50\n03/04/2026,B,,100.00,1095.50\n03/05/2026,C,10.00,,1085.50\n';
    assert.deepEqual(cents(P(withBal)), [-450, 10000, -1000]);
    // Fourth check (D1): when "Zorp" has money only on the first row, which
    // the balance cannot check, it may be money in too: asked.
    assert.equal(opt(() => P('Date,Description,Zorp,Quux,Remaining\n03/02/2026,A,4.50,,995.50\n03/04/2026,B,,100.00,1095.50\n')), 'pairOut');
    assert.equal(opt(() => P('Date,Description,Zorp,Quux\n03/02/2026,A,4.50,\n03/04/2026,B,,100.00\n')), 'pairOut');
  });
  test('a check number column is not a money side', () => {
    const t = 'Date,Description,Withdrawn Amt,Deposited Amt,Check #,Balance\n03/02/2026,A,4.50,,1040,995.50\n03/04/2026,B,,100.00,,1095.50\n03/05/2026,C,10.00,,1044,1085.50\n';
    assert.deepEqual(cents(P(t)), [-450, 10000, -1000]);
  });
});

describe('item 3 and C9: the balance checks the booked amounts', () => {
  test('a fee column the balance shows is taken off, with a note', () => {
    const r = P(repro('c9'));
    assert.deepEqual(cents(r).slice(0, 4), [-600, 100007, -1789, -3267]);
    assert.ok(has(r.warnings, '"Service Charge" was taken off'));
  });
  test('rows marked pending that the balance moves by stay out, with a note (an available balance)', () => {
    const t = 'Date,Description,Amount,Status,Balance\n03/02/2026,A,-4.50,Posted,995.50\n03/04/2026,B,100.00,Pending,1095.50\n03/05/2026,C,-10.00,Posted,1085.50\n';
    const r = P(t);
    assert.deepEqual(cents(r), [-450, -1000]);
    assert.ok(has(r.warnings, 'available balance'));
    assert.deepEqual(cents(P(t, { pendingMoved: 'book' })), [-450, 10000, -1000]);
  });
  test('a balance written before each row (Opening Balance) is read the right way (review round 2, R2-B2)', () => {
    const t = 'Date,Description,Amount,Opening Balance\n03/02/2026,A,-4.50,1000.00\n03/04/2026,B,100.00,995.50\n03/05/2026,C,-10.00,1095.50\n03/06/2026,D,-1.00,1085.50\n';
    assert.deepEqual(cents(P(t)), [-450, 10000, -1000, -100]);
    const u = t.replace(/,-?(\d+\.\d\d),/g, ',$1,');
    assert.deepEqual(cents(P(u, answer(u, {}, /^Money out/))), [-450, 10000, -1000, -100]);
  });
});

describe('C3: card files the engine does not recognise', () => {
  test('purchases positive in the minority are asked, by card columns or a card payment line', () => {
    for (const f of ['c3a', 'c3b', 'c3c']) assert.equal(opt(() => P(repro(f))), 'invertSign', f);
    assert.deepEqual(cents(P(repro('c3a'), { invertSign: true })), [-450, 6300, -1789, 7600, 8900]);
  });
  test('a payments-only card file is asked, with or without the account type', () => {
    assert.equal(opt(() => P(repro('c3d'))), 'invertSign');
    assert.equal(opt(() => P(repro('c3d'), { accountType: 'creditcard' })), 'invertSign');
    assert.deepEqual(cents(P(repro('c3d'), { invertSign: true })), [6300, 7600]);
  });
  test('the Credit card account type asks even when every amount is negative', () => {
    assert.equal(opt(() => P('Date,Description,Amount\n03/02/2026,A,-4.50\n03/04/2026,B,-10.00\n', { accountType: 'creditcard' })), 'invertSign');
  });
  test('a bank file with a header naming the account is not taken for a card', () => {
    const t = 'Date,Description,Amount,Last Four Digits,Checking Account Balance\n03/02/2026,A,-4.50,1234,995.50\n03/04/2026,B,100.00,1234,1095.50\n03/05/2026,C,-10.00,1234,1085.50\n';
    assert.deepEqual(cents(P(t)), [-450, 10000, -1000]);
  });
});

describe('C5: direction words under Category, Notes or Details', () => {
  test('the per-word question is offered and has a right answer', () => {
    const t = repro('c5b');
    assert.equal(opt(() => P(t)), 'markerSigns');
    assert.deepEqual(cents(P(t, answer(t, {}, /^"Withdrawal" is money out/))), [-450, 100007, -1789]);
    const a = repro('c5a');
    assert.deepEqual(cents(P(a, answer(a, {}, /^"D" is money out/))).slice(0, 2), [-450, 100007]);
  });
});

describe('C6, C7: account columns', () => {
  test('categories under Account are asked about; No keeps every row', () => {
    const t = repro('c6a');
    assert.equal(opt(() => P(t)), 'accountSplit');
    assert.equal(cents(P(t, { accountSplit: 'no' })).length, 11);
  });
  test('payees under Account Name are not an account column', () => {
    assert.equal(cents(P(repro('c6b'))).length, 11);
  });
  test('a Share column with account numbers splits the file', () => {
    const r = P(repro('c7'));
    assert.deepEqual(cents(r), [-450, 100007, -20000, -120000]);
    assert.ok(has(r.warnings, 'holds 2 accounts'));
  });
  for (const h of ['Share ID', 'Suffix', 'Portfolio', 'Pocket', 'Fund', 'Product', 'Ledger', 'MyShare']) {
    test(`"${h}" with two account numbers splits`, () => {
      const t = `Date,Description,Amount,${h}\n03/02/2026,A,-4.50,S0009 Checking\n03/04/2026,B,1000.07,S0009 Checking\n03/16/2026,C,200.00,S0001 Savings\n03/27/2026,D,-12.00,S0009 Checking\n`;
      assert.deepEqual(cents(P(t, { invertSign: false })), [-450, 100007, -1200]);
    });
  }
});

describe('C8: status columns outside the lists', () => {
  test('Booked Yes/No leaves the No rows out, with a counted note', () => {
    const r = P(repro('c8a'));
    assert.equal(cents(r).length, 9);
    assert.ok(has(r.warnings, 'Left out 2 pending'));
  });
  test('Cleared X/blank asks about the blank rows', () => {
    const t = 'Date,Description,Amount,Cleared\n03/02/2026,A,-4.50,X\n03/04/2026,B,1000.07,X\n03/16/2026,C,-17.89,\n';
    assert.equal(opt(() => P(t, { invertSign: false })), 'statusWords');
  });
  for (const h of ['Lifecycle', 'Zustand', 'Ledger State', 'Stato', 'ClearingState']) {
    test(`"${h}" with two unknown words is asked`, () => {
      const t = `Date,Description,Amount,${h}\n03/02/2026,A,-4.50,Closed\n03/04/2026,B,1000.07,Closed\n03/16/2026,C,-17.89,Open\n`;
      assert.equal(opt(() => P(t, { invertSign: false })), 'statusWords');
    });
  }
  test('"Auth" and "Not Posted ..." are pending words', () => {
    const t = 'Date,Description,Amount,Txn Status\n03/02/2026,A,-4.50,Posted\n03/04/2026,B,1000.07,Auth\n03/16/2026,C,-17.89,Not Posted Yet\n03/17/2026,D,-1.00,Posted\n';
    assert.deepEqual(cents(P(t, { invertSign: false })), [-450, -100]);
  });
});

describe('C10, C11, C12: amount shapes', () => {
  test('a trailing plus and DR/CR suffixes are read', () => {
    assert.equal(cents(P(repro('c10'), { decimal: ',', dateOrder: 'dmy' })).length, 11);
    assert.deepEqual(cents(P('Date,Description,Amount\n03/02/2026,A,$45.00 DR\n03/04/2026,B,$100.00 CR\n03/16/2026,C,$12.00 DR\n', { invertSign: false })), [-4500, 10000, -1200]);
  });
  test('unsigned amounts next to a balance get each direction from it; the first row is asked', () => {
    const t = repro('c11a');
    assert.equal(opt(() => P(t)), 'edgeSign');
    const r = cents(P(t, { edgeSign: 'out' }));
    assert.deepEqual(r.slice(0, 3), [-450, 100007, -1789]);
  });
  test('a single Ledger Amount column is accepted', () => {
    assert.deepEqual(cents(P(repro('c11b'))), [-450, 100007, -1789, -120000]);
  });
  test('DEBIT and CREDIT words that agree with the signs settle them', () => {
    assert.deepEqual(cents(P(repro('c12'))), [-450, 6300, -1789, 7600, -3128, 8900]);
  });
});

describe('item 9: fewer questions on ordinary files', () => {
  test('a checking file whose balance chains with its signs is not asked, even at half deposits', () => {
    const t = 'Date,Description,Amount,Balance\n03/02/2026,A,-4.50,995.50\n03/04/2026,PAYROLL,1000.00,1995.50\n03/05/2026,DEPOSIT,200.00,2195.50\n03/06/2026,C,-10.00,2185.50\n';
    assert.deepEqual(cents(P(t)), [-450, 100000, 20000, -1000]);
  });
  test('the same file is asked when the account type is Credit card', () => {
    const t = 'Date,Description,Amount,Balance\n03/02/2026,A,-4.50,995.50\n03/04/2026,PAYROLL,1000.00,1995.50\n03/05/2026,DEPOSIT,200.00,2195.50\n03/06/2026,C,-10.00,2185.50\n';
    assert.equal(opt(() => P(t, { accountType: 'creditcard' })), 'invertSign');
  });
});

describe('review rounds 2 to 4', () => {
  const base = (h, rows) => `${h}\n${rows.join('\n')}\n`;
  test('pending money in its own column next to an available balance is never booked', () => {
    for (const col of ['Pending Amount', 'Authorization Hold', 'Uncleared Debits', 'Processing Debits', 'Scheduled Withdrawals', 'Card Charges Today', 'Outstanding Debits', 'Upcoming Withdrawals', 'Uncollected Deposits']) {
      for (const bal of ['Available Balance', 'Balance']) {
        const t = base(`Date,Description,Amount,${col},${bal}`, ['03/13/2026,A,-17.89,,982.11', '03/14/2026,B,100.00,,1082.11', '03/15/2026,C,,10.00,1072.11', '03/16/2026,D,,5.00,1067.11']);
        assert.deepEqual(cents(P(t)), [-1789, 10000], `${col} / ${bal}`);
      }
    }
  });
  test('a fee in its own column on its own row is booked when the balance proves it', () => {
    const t = base('Date,Description,Debit,Credit,Charges,Balance', ['03/13/2026,A,17.89,,,982.11', '03/14/2026,B,,100.00,,1082.11', '03/15/2026,FEE,,,12.00,1070.11', '03/16/2026,D,5.00,,,1065.11']);
    const r = P(t);
    assert.deepEqual(cents(r), [-1789, 10000, -1200, -500]);
    assert.ok(has(r.warnings, '"Charges" column'));
  });
  test('debit card columns and a check number column are not card evidence', () => {
    const t = base('Date,Description,Amount,Card,Last Four Digits,Check Number', ['03/13/2026,A,-17.89,4821,4821,', '03/14/2026,PAYROLL,100.00,,,', '03/15/2026,B,-20.00,4821,4821,1043']);
    assert.deepEqual(cents(P(t)), [-1789, 10000, -2000]);
    assert.equal(opt(() => P('Date,Description,Amount,Card No.\n03/13/2026,A,17.89,1004\n03/14/2026,PAY,-100.00,1004\n03/15/2026,B,20.00,1004\n')), 'invertSign');
  });
  test('a constant column never takes the answer meant for the marker column', () => {
    const t = base('Quika,Wozu,Desc,Amt,Day', ['Selyar,Selyar,A,10.00,01/22/2026', 'Selyar,Venpel,B,25.13,01/21/2026', 'Selyar,Selyar,C,5.00,01/20/2026']);
    assert.deepEqual(cents(P(t, { markerSigns: { selyar: 'out', venpel: 'in' } })).sort((a, b) => a - b), [-1000, -500, 2513].sort((a, b) => a - b));
  });
});
