// Which row the money-out / money-in sign question names
//. A Citi card file writes
// payments negative in Credit; a refund written positive there is the row
// that makes the sign unclear, so the question must name the refund, not the
// payment. Every file is made up (invented merchants and amounts), in the
// layouts of test/fixtures/citi-credit-card-made-up.csv and the Capital One
// card layout of the review notes
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../index.js';

const P = (text, o = {}) => parse('generic-bank', text, { dateOrder: 'mdy', decimal: '.', ...o });
const err = (fn) => { try { fn(); } catch (e) { return e; } return null; };
const byDesc = (r) => Object.fromEntries(r.transactions.map((t) => [t.description, Math.round(t.amount * 100)]));

const CITI_H = 'Status,Date,Description,Debit,Credit,Member Name\n';
const CITI_POS_REFUND = CITI_H + [
  'Cleared,10/16/2026,"HARBOR LANE BAKERY 4471 ANYTOWN CA",12.40,,SAMPLE PERSON',
  'Cleared,10/14/2026,"BLUE FINCH OUTFITTERS ANYTOWN CA",,19.99,SAMPLE PERSON',
  'Cleared,10/12/2026,"ONLINE PAYMENT, THANK YOU",,-1250.00,SAMPLE PERSON',
  'Cleared,10/11/2026,"BLUE FINCH OUTFITTERS ANYTOWN CA",119.99,,SAMPLE PERSON',
  'Cleared,10/08/2026,"SUMMIT AIR 0062 800-555-0100 TX",1412.80,,SAMPLE PERSON',
].join('\n') + '\n';

describe('Citi card: a refund written positive in Credit', () => {
  for (const [name, o] of [['no account type', {}], ['credit card account type', { accountType: 'creditcard' }]]) {
    test(`(${name}) the question names the refund row, not the payment`, () => {
      const e = err(() => P(CITI_POS_REFUND, o));
      assert.equal(e && e.code, 'AMBIGUOUS_COLUMNS');
      const d = e.details;
      assert.equal(d.option, 'pairSigns');
      assert.equal(d.sample, '10/14/2026 BLUE FINCH OUTFITTERS ANYTOWN CA');
      assert.equal(d.question, 'Is 19.99 in the "Credit" column money out (a reversed payment or credit)?');
      assert.match(d.help, /^1 number\(s\)/);
      assert.doesNotMatch(`${e.message} ${d.question} ${d.help} ${JSON.stringify(d.candidates)}`, /1250|ONLINE PAYMENT/);
      assert.match(e.message, /BLUE FINCH OUTFITTERS ANYTOWN CA: Credit 19\.99/);
      assert.deepEqual(d.candidates.map((c) => [c.value, c.explain]), [
        ['reverse', '10/14/2026 BLUE FINCH OUTFITTERS ANYTOWN CA becomes -19.99'],
        ['column', '10/14/2026 BLUE FINCH OUTFITTERS ANYTOWN CA becomes 19.99'],
      ]);
    });
  }
  test('"No, the column decides": payment +1250.00 and refund +19.99, the same transactions as main', () => {
    const r = P(CITI_POS_REFUND, { pairSigns: 'column' });
    const a = byDesc(r);
    assert.equal(a['ONLINE PAYMENT, THANK YOU'], 125000);
    assert.equal(r.transactions.filter((t) => t.amount > 0).length, 2);
    assert.ok(r.transactions.some((t) => t.date === '2026-10-14' && Math.round(t.amount * 100) === 1999));
  });
  test('"No, the column decides": the after-convert warning names the refund row (new)', () => {
    const r = P(CITI_POS_REFUND, { pairSigns: 'column' });
    assert.ok(r.warnings.some((w) => w.includes('1 number(s)') && w.includes('10/14/2026 BLUE FINCH OUTFITTERS ANYTOWN CA Credit 19.99') && !w.includes('1250')), r.warnings.join(' | '));
  });
  test('"Yes, a reversal" turns the refund row into money out and keeps the payment as money in', () => {
    const r = P(CITI_POS_REFUND, { pairSigns: 'reverse' });
    const pos = r.transactions.filter((t) => t.amount > 0).map((t) => [t.description, Math.round(t.amount * 100)]);
    assert.deepEqual(pos, [['ONLINE PAYMENT, THANK YOU', 125000]]);
    assert.ok(r.transactions.some((t) => t.date === '2026-10-14' && Math.round(t.amount * 100) === -1999));
  });
  test('two payments negative and one refund positive: still one odd row, the refund', () => {
    const t = CITI_POS_REFUND + 'Cleared,10/02/2026,"AUTOPAY PAYMENT, THANK YOU",,-300.00,SAMPLE PERSON\n';
    const e = err(() => P(t));
    assert.equal(e.details.question, 'Is 19.99 in the "Credit" column money out (a reversed payment or credit)?');
    assert.match(e.details.help, /^1 number\(s\)/);
  });
  test('Citi, a Debit odd row first and a Credit tie: the help names a Credit example too; "Yes" gives payment +1250.00 and refund -19.99', () => {
    const t = CITI_H + 'Cleared,10/17/2026,"RETURN HARBOR LANE BAKERY",-5.00,,SAMPLE PERSON\n' + CITI_POS_REFUND.slice(CITI_H.length);
    const d = err(() => P(t)).details;
    assert.equal(d.question, 'Is -5.00 in the "Debit" column money in (a reversed charge)?');
    assert.equal(d.help, '2 number(s) in "Debit" and "Credit" have the opposite sign to the rest of their column, for example 10/17/2026 RETURN HARBOR LANE BAKERY: Debit -5.00 and 10/14/2026 BLUE FINCH OUTFITTERS ANYTOWN CA: Credit 19.99. Your answer applies to all of them.');
    const a = byDesc(P(t, { pairSigns: 'reverse' }));
    assert.equal(a['ONLINE PAYMENT, THANK YOU'], 125000);
    assert.equal(a['RETURN HARBOR LANE BAKERY'], 500);
    assert.ok(P(t, { pairSigns: 'reverse' }).transactions.some((x) => x.date === '2026-10-14' && Math.round(x.amount * 100) === -1999));
  });
  test('unchanged: Credit all negative converts with no question; a month with one payment too', () => {
    const all = P(CITI_POS_REFUND.replace(',,19.99,', ',,-19.99,'));
    assert.equal(byDesc(all)['ONLINE PAYMENT, THANK YOU'], 125000);
    assert.ok(!all.warnings.some((w) => /opposite sign/.test(w)));
    const one = P(CITI_H + 'Cleared,10/16/2026,"HARBOR LANE BAKERY",12.40,,SAMPLE PERSON\nCleared,10/12/2026,"ONLINE PAYMENT, THANK YOU",,-1250.00,SAMPLE PERSON\n');
    assert.equal(byDesc(one)['ONLINE PAYMENT, THANK YOU'], 125000);
  });
});

describe('Other Debit/Credit layouts: the question names the row with the odd sign', () => {
  test('bank file with no Status column, Credit mostly negative (returned deposits): the negatives are named, as on main; "Yes" books them as money out', () => {
    const t = 'Date,Description,Debit,Credit\n10/16/2026,RENT,1200.00,\n10/14/2026,CLIENT DEPOSIT,,500.00\n10/12/2026,RETURNED DEPOSIT A,,-80.00\n10/02/2026,RETURNED DEPOSIT B,,-60.00\n';
    const e = err(() => P(t));
    assert.equal(e.details.option, 'pairSigns');
    assert.equal(e.details.question, 'Is -80.00 in the "Credit" column money out (a reversed deposit)?');
    assert.match(e.details.help, /^2 number\(s\)/);
    assert.deepEqual(byDesc(P(t, { pairSigns: 'reverse' })), { RENT: -120000, 'CLIENT DEPOSIT': 50000, 'RETURNED DEPOSIT A': -8000, 'RETURNED DEPOSIT B': -6000 });
  });
  test('the same bank file with the credit card account type: card wording, same rows', () => {
    const t = 'Date,Description,Debit,Credit\n10/16/2026,RENT,1200.00,\n10/14/2026,CLIENT DEPOSIT,,500.00\n10/12/2026,RETURNED DEPOSIT A,,-80.00\n';
    assert.equal(err(() => P(t, { accountType: 'creditcard' })).details.question, 'Is -80.00 in the "Credit" column money out (a reversed payment or credit)?');
  });
  test('outside Citi\'s layout one negative and one positive credit: the negative one is asked about (as before)', () => {
    const t = 'Date,Description,Debit,Credit\n10/16/2026,BAKERY,12.40,\n10/14/2026,DEPOSIT,,19.99\n10/12/2026,X,,-500.00\n';
    assert.equal(err(() => P(t)).details.question, 'Is -500.00 in the "Credit" column money out (a reversed deposit)?');
  });
  const CAP_H = 'Transaction Date,Posted Date,Card No.,Description,Category,Debit,Credit\n';
  const cap = (refund) => CAP_H + [
    '2026-10-16,2026-10-17,1234,HARBOR LANE BAKERY,Dining,12.40,',
    `2026-10-14,2026-10-15,1234,BLUE FINCH OUTFITTERS,Merchandise,${refund}`,
    '2026-10-12,2026-10-12,1234,CAPITAL ONE AUTOPAY PYMT,Payment/Credit,,1250.00',
    '2026-10-11,2026-10-12,1234,BLUE FINCH OUTFITTERS,Merchandise,119.99,',
    '2026-10-08,2026-10-09,1234,SUMMIT AIR,Other Travel,1412.80,',
  ].join('\n') + '\n';
  test('Capital One card: a refund written negative in Debit is the row named', () => {
    const e = err(() => P(cap('-19.99,'), { accountType: 'creditcard' }));
    assert.equal(e.details.sample, '2026-10-14 BLUE FINCH OUTFITTERS');
    assert.equal(e.details.question, 'Is -19.99 in the "Debit" column money in (a reversed charge)?');
  });
  test('Capital One card: a refund written negative in Credit is the row named', () => {
    const e = err(() => P(cap(',-19.99'), { accountType: 'creditcard' }));
    assert.equal(e.details.sample, '2026-10-14 BLUE FINCH OUTFITTERS');
    assert.equal(e.details.question, 'Is -19.99 in the "Credit" column money out (a reversed payment or credit)?');
  });
});
