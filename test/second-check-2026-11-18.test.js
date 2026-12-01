// Regression tests for the second check's defects (N1 to N11,
// the review notes) and for the class
// behind them: a column's role comes from a known name or from evidence in
// the file, otherwise the user is asked or the file is refused. Every input
// is synthetic; the N-numbered texts are the checker's repro files.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../index.js';

const cents = (r) => r.transactions.map((t) => Math.round(t.amount * 100));
const has = (warnings, s) => warnings.some((w) => w.includes(s));
// mdy as the page sends it: a browser default, never deciding.
const P = (text, o = {}) => parse('generic-bank', text, { dateOrder: 'mdy', dateOrderFromLocale: true, ...o });
// Signs \"As in the file\": for tests that are not about signs (a 1-to-1 file is
// asked since review round 2).
const PA = (text, o = {}) => P(text, { invertSign: false, ...o });
const err = (fn) => { try { fn(); } catch (e) { return e; } return null; };
const opt = (fn) => { const e = err(fn); return e && e.details ? e.details.option : e ? e.code : 'NO ERROR'; };

describe('N1: card files with purchases positive', () => {
  const body = (h, rows) => `${h}\n${rows.join('\n')}\n`;
  test('American Express, Discover and Apple Card layouts are recognised, with a note', () => {
    const amex = body('Date,Description,Card Member,Account #,Amount', ['01/13/2026,COFFEE,J DOE,-71004,4.50', '01/14/2026,GROCERY,J DOE,-71004,86.40', '01/16/2026,ONLINE PAYMENT - THANK YOU,J DOE,-71004,-500.00', '01/17/2026,DINER,J DOE,-71004,22.00']);
    const disc = body('Trans. Date,Post Date,Description,Amount,Category', ['01/13/2026,01/14/2026,COFFEE,4.50,Restaurants', '01/14/2026,01/15/2026,GROCERY,86.40,Supermarkets', '01/16/2026,01/16/2026,INTERNET PAYMENT - THANK YOU,-500.00,Payments and Credits', '01/17/2026,01/18/2026,DINER,22.00,Restaurants']);
    const apple = body('Transaction Date,Clearing Date,Description,Merchant,Category,Type,Amount (USD),Purchased By', ['01/13/2026,01/14/2026,COFFEE,COFFEE,Restaurants,Purchase,4.50,J DOE', '01/14/2026,01/15/2026,GROCERY,GROCERY,Grocery,Purchase,86.40,J DOE', '01/16/2026,01/16/2026,ACH DEPOSIT INTERNET TRANSFER,PAYMENT,Payment,Payment,-500.00,J DOE', '01/17/2026,01/18/2026,DINER,DINER,Restaurants,Purchase,22.00,J DOE', '01/18/2026,01/19/2026,REFUND,STORE,Other,Credit,-25.99,J DOE']);
    for (const [t, name] of [[amex, 'American Express'], [disc, 'Discover'], [apple, 'Apple Card']]) {
      const r = P(t);
      assert.deepEqual(cents(r).slice(0, 4), [-450, -8640, 50000, -2200], name);
      assert.ok(has(r.warnings, name) && has(r.warnings, 'purchases were booked as money out'), name);
      // "As in the file" turns it off (Apple's Type column then disagrees
      // with the signs, which is asked).
      if (name !== 'Apple Card') assert.deepEqual(cents(P(t, { invertSign: false })).slice(0, 4), [450, 8640, -50000, 2200], name);
      else assert.equal(opt(() => P(t, { invertSign: false })), 'signFrom');
    }
    assert.deepEqual(cents(P(apple)), [-450, -8640, 50000, -2200, 2599]);
  });
  test('a month with no payment (no minus sign anywhere) is still recognised', () => {
    assert.deepEqual(cents(P('Trans. Date,Post Date,Description,Amount,Category\n01/13/2026,01/14/2026,COFFEE,4.50,Restaurants\n01/14/2026,01/15/2026,GROCERY,86.40,Supermarkets\n')), [-450, -8640]);
  });
  test('Chase card and a bank file keep their signs with no question', () => {
    assert.deepEqual(cents(P('Transaction Date,Post Date,Description,Category,Type,Amount,Memo\n01/13/2026,01/14/2026,COFFEE,Food,Sale,-4.50,\n01/16/2026,01/16/2026,PAYMENT THANK YOU,,Payment,500.00,\n01/17/2026,01/18/2026,DINER,Food,Sale,-22.00,\n', { accountType: 'creditcard' })), [-450, 50000, -2200]);
    assert.deepEqual(cents(P('Date,Description,Amount\n01/13/2026,COFFEE,-4.50\n01/16/2026,PAYROLL,2500.00\n01/17/2026,RENT,-1200.00\n')), [-450, 250000, -120000]);
  });
  test('an unknown card layout with most amounts positive is asked "is a purchase a positive number?"', () => {
    const t = 'Date,Description,Category,Amount\n01/13/2026,COFFEE,Food,4.50\n01/14/2026,GROCERY,Food,86.40\n01/16/2026,PAYMENT THANK YOU,Payment,-500.00\n';
    const e = err(() => P(t));
    assert.equal(e.details.option, 'invertSign');
    assert.equal(e.details.question, 'In this file, is a purchase a positive number?');
    assert.deepEqual(cents(P(t, { invertSign: true })), [-450, -8640, 50000]);
    assert.deepEqual(cents(P(t, { invertSign: false })), [450, 8640, -50000]);
  });
  test('a credit card account type asks for an unknown layout even when most amounts are negative', () => {
    const t = 'Date,Description,Amount\n01/13/2026,COFFEE,-4.50\n01/14/2026,GROCERY,-86.40\n01/16/2026,PAYMENT,500.00\n';
    assert.equal(opt(() => P(t, { accountType: 'creditcard' })), 'invertSign');
    assert.deepEqual(cents(P(t)), [-450, -8640, 50000]);
  });
  test('no minus sign anywhere and no direction column: money in or money out is asked', () => {
    const t = 'Date,Description,Amount\n01/13/2026,COFFEE,4.50\n01/14/2026,GROCERY,86.40\n';
    const e = err(() => P(t));
    assert.equal(e.details.option, 'invertSign');
    assert.match(e.details.question, /money in or money out/);
    assert.deepEqual(cents(P(t, { invertSign: true })), [-450, -8640]);
  });
  test('a balance that moves both ways by unsigned amounts gives each direction; the first row is asked (third check, C11)', () => {
    const t = 'Date,Description,Amount,Balance\n01/13/2026,A,4.50,995.50\n01/14/2026,B,100.00,1095.50\n01/15/2026,C,5.50,1090.00\n';
    assert.equal(opt(() => P(t)), 'edgeSign');
    assert.deepEqual(cents(P(t, { edgeSign: 'out' })), [-450, 10000, -550]);
  });
  test('a balance settles the signs of a bank file, but not of a card file (a card balance owed rises with purchases; review round 5, third check item 9)', () => {
    const t = 'Date,Description,Category,Amount,Balance\n01/13/2026,A,Food,4.50,1004.50\n01/14/2026,B,Food,86.40,1090.90\n01/15/2026,C,Pay,-5.50,1085.40\n';
    assert.deepEqual(cents(P(t)), [450, 8640, -550]);
    assert.equal(opt(() => P(t, { accountType: 'creditcard' })), 'invertSign');
    // Review round 2 of the third check (R2-B1): card columns do not outweigh
    // a balance that moves by the amounts as written.
    assert.deepEqual(cents(P(t.replace('Category,', 'Category,Card,').replace(/Food,|Pay,/g, (x) => x + '1004,'))), [450, 8640, -550]);
    // A card-only column (Card No.) still asks: a card's balance owed moves
    // the same way.
    assert.equal(opt(() => P(t.replace('Category,', 'Category,Card No.,').replace(/Food,|Pay,/g, (x) => x + '1004,'))), 'invertSign');
  });
});

describe('N2: amount names outside the list', () => {
  test('known abbreviations next to a Total or Value balance', () => {
    for (const a of ['Amt', 'Txn Amount', 'Trans Amount', 'Dollar Amount', 'Posted Amount', 'Movement']) {
      for (const b of ['Total', 'Value', 'Net', 'Gross']) {
        assert.deepEqual(cents(P(`Date,Description,${a},${b}\n01/15/2026,COFFEE,-4.50,995.50\n01/16/2026,PAYROLL,2500.00,3495.50\n01/17/2026,RENT,-1200.00,2295.50\n`)), [-450, 250000, -120000], `${a}/${b}`);
      }
    }
  });
  test('an unknown amount name next to a weak balance: the balance chain settles it', () => {
    const r = P('Date,Description,Movimiento,Total\n01/15/2026,COFFEE,-4.50,995.50\n01/16/2026,PAYROLL,2500.00,3495.50\n01/17/2026,RENT,-1200.00,2295.50\n');
    assert.deepEqual(cents(r), [-450, 250000, -120000]);
    assert.ok(has(r.warnings, 'running balance'));
  });
  test('an unknown amount name next to a weak column that is not a balance: asked', () => {
    const t = 'Date,Description,Movimiento,Total\n01/15/2026,COFFEE,-4.50,7.00\n01/16/2026,PAYROLL,2500.00,9.00\n';
    assert.equal(opt(() => PA(t)), 'amountColumn');
    assert.deepEqual(cents(PA(t, { amountColumn: 'Movimiento' })), [-450, 250000]);
  });
  test('no money name at all: the only money column, or a balance, decides; else asked or refused', () => {
    assert.deepEqual(cents(PA('Date,Description,Delta,Running Bal\n01/15/2026,COFFEE,-4.50,995.50\n01/16/2026,PAYROLL,2500.00,3495.50\n')), [-450, 250000]);
    const r = PA('Date,Description,Delta\n01/15/2026,COFFEE,-4.50\n01/16/2026,PAYROLL,2500.00\n');
    assert.deepEqual(cents(r), [-450, 250000]);
    assert.ok(has(r.warnings, 'only column of money amounts'));
    // A pair under unknown names, no balance: which is money out is asked.
    // Third check: the pair is found by its contents on the first pass, so
    // the question is pairOut; "Spend" names money out and is not asked.
    const pair = 'Date,Description,Zorp,Quux\n01/15/2026,COFFEE,4.50,\n01/16/2026,PAYROLL,,2500.00\n';
    assert.equal(opt(() => PA(pair)), 'pairOut');
    assert.deepEqual(cents(PA(pair, { pairOut: 'Zorp' })), [-450, 250000]);
    assert.deepEqual(cents(PA('Date,Description,Spend,Earn\n01/15/2026,COFFEE,4.50,\n01/16/2026,PAYROLL,,2500.00\n')), [-450, 250000]);
    // With a balance the pair is proved.
    assert.deepEqual(cents(PA('Date,Description,Earn,Spend,Remaining\n01/15/2026,COFFEE,,4.50,995.50\n01/16/2026,PAYROLL,2500.00,,3495.50\n')), [-450, 250000]);
  });
  test('a header that names the other direction is not taken by its prefix ("Payments Out")', () => {
    assert.deepEqual(cents(P('Date,Description,Payments Out,Payments In,Remaining\n01/15/2026,COFFEE,4.50,,995.50\n01/16/2026,PAYROLL,,2500.00,3495.50\n01/17/2026,RENT,1200.00,,2295.50\n')), [-450, 250000, -120000]);
  });
  test('a column of words is never a money column ("Debit Credit Code", "Movement Type")', () => {
    const t = 'Date,Description,Debit Credit Code,Amount\n01/15/2026,COFFEE,Debit,4.50\n01/16/2026,PAYROLL,Credit,2500.00\n';
    assert.deepEqual(cents(P(t)), [-450, 250000]);
  });
});

describe('N3: direction columns and words outside the list', () => {
  test('the checker\'s four repros', () => {
    for (const [h, o, i] of [['Direction', 'Out', 'In'], ['Type', 'Dr.', 'Cr.'], ['D/C', 'D', 'C'], ['Txn Type', 'DEBIT', 'CREDIT'], ['Entry Type', 'Withdrawal', 'Deposit'], ['Flow', 'OUT', 'IN'], ['Kind', 'Sent', 'Received'], ['Sign', '-', '+'], ['Dr/Cr Code', 'Cargo', 'Abono']]) {
      assert.deepEqual(cents(P(`Date,Description,${h},Amount\n01/15/2026,COFFEE,${o},4.50\n01/16/2026,PAYROLL,${i},2500.00\n01/17/2026,RENT,${o},1200.00\n`)), [-450, 250000, -120000], h);
    }
  });
  test('direction words under a header that does not name a direction are asked, never decided (review round 1, finding 2)', () => {
    const t = 'Date,Description,Payment Type,Amount\n01/15/2026,SALE A,Credit,30.00\n01/16/2026,SALE B,Debit,8.00\n01/17/2026,SALE C,Credit,12.00\n';
    const d = err(() => P(t)).details;
    assert.equal(d.option, 'markerSigns');
    assert.equal(d.candidates[2].option, 'notMarker');
    assert.deepEqual(cents(P(t, { notMarker: ['Payment Type'], invertSign: false })), [3000, 800, 1200]);
  });
  test('three unknown words are asked one at a time (review round 1, finding 3)', () => {
    const t = 'Date,Description,Type,Amount\n01/15/2026,SALE,Sale,30.00\n01/16/2026,RETURN,Return,8.00\n01/17/2026,PAY,Payment,12.00\n01/18/2026,SALE2,Sale,5.00\n';
    assert.equal(opt(() => P(t)), 'markerSigns');
    assert.equal(opt(() => P(t, { markerSigns: { sale: 'in' } })), 'markerSigns');
    assert.deepEqual(cents(P(t, { markerSigns: { sale: 'in', return: 'out', payment: 'out' } })), [3000, -800, -1200, 500]);
  });
  test('Purchase / Payment: Purchase is money out, Payment is asked (it means either)', () => {
    const t = 'Date,Description,Type,Amount\n01/15/2026,COFFEE,Purchase,4.50\n01/16/2026,CARD PAYMENT,Payment,500.00\n01/17/2026,DINER,Purchase,22.00\n';
    assert.equal(opt(() => P(t)), 'markerSigns');
    assert.deepEqual(cents(P(t, { markerSigns: { payment: 'in' } })), [-450, 50000, -2200]);
  });
  test('two unknown words: one question "which word means money out", with a "neither" answer', () => {
    const t = 'Date,Description,Art,Amount\n01/15/2026,COFFEE,Abgang,4.50\n01/16/2026,PAYROLL,Zugang,2500.00\n01/17/2026,RENT,Abgang,1200.00\n';
    const d = err(() => P(t)).details;
    assert.equal(d.option, 'markerSigns');
    assert.equal(d.candidates.length, 3);
    assert.equal(d.candidates[2].option, 'notMarker');
    assert.deepEqual(cents(P(t, { markerSigns: d.candidates[0].value })), [-450, 250000, -120000]);
    // "Neither" leads to the money in / money out question.
    assert.equal(opt(() => P(t, { notMarker: ['Art'] })), 'invertSign');
  });
});

describe('N4: pending rows outside the list', () => {
  test('a status header outside the list, single letters, a heading row', () => {
    assert.deepEqual(cents(PA('Date,Description,Amount,Txn Status\n01/15/2026,ITEM A,-10.00,Posted\n01/16/2026,PAYROLL,2500.00,Posted\n01/17/2026,ITEM C,-12.00,Pending\n')), [-1000, 250000]);
    assert.deepEqual(cents(PA('Date,Description,Amount,Status\n01/15/2026,ITEM A,-10.00,C\n01/16/2026,PAYROLL,2500.00,C\n01/17/2026,ITEM C,-12.00,P\n')), [-1000, 250000]);
    const r = PA('Date,Description,Amount\nPending Transactions,,\n01/17/2026,ITEM C,-12.00\nPosted Transactions,,\n01/16/2026,PAYROLL,2500.00\n01/15/2026,ITEM A,-10.00\n');
    assert.deepEqual(cents(r), [-1000, 250000]);
    assert.ok(has(r.warnings, 'Left out 1 pending'));
  });
  test('an unknown status value is asked about; each answer is used', () => {
    const t = 'Date,Description,Amount,Stage\n01/15/2026,ITEM A,-10.00,Done\n01/16/2026,PAYROLL,2500.00,Done\n01/17/2026,ITEM C,-12.00,Tentative\n';
    assert.equal(opt(() => PA(t)), 'statusWords');
    assert.deepEqual(cents(PA(t, { statusWords: { tentative: 'pending' } })), [-1000, 250000]);
    assert.deepEqual(cents(PA(t, { statusWords: { tentative: 'booked' } })), [-1000, 250000, -1200]);
  });
  test('a status column found by its values (a pending word among few values)', () => {
    assert.deepEqual(cents(PA('Date,Description,Amount,Phase\n01/15/2026,ITEM A,-10.00,Cleared\n01/16/2026,PAYROLL,2500.00,Cleared\n01/17/2026,ITEM C,-12.00,Queued\n')), [-1000, 250000]);
  });
  test('"City/State" is not a status column (Amex)', () => {
    assert.deepEqual(cents(P('Date,Description,Card Member,Account #,Amount,City/State\n01/13/2026,COFFEE,J DOE,-71004,4.50,"NEW YORK\nNY"\n01/16/2026,PAYMENT,J DOE,-71004,-500.00,"NEW YORK\nNY"\n')), [-450, 50000]);
  });
});

describe('N5: account columns outside the list', () => {
  for (const h of ['Account Name', 'Acct', 'IBAN', 'Account Type', 'Account ID', 'Bank Account', 'Wallet', 'Acct Nickname', 'Konto']) {
    test(`"${h}" with two accounts splits the file`, () => {
      const r = P(`${h},Date,Description,Amount\nChecking,01/15/2026,COFFEE,-4.50\nSavings,01/16/2026,SAVINGS INTEREST,2.10\nChecking,01/17/2026,RENT,-1200.00\n`);
      assert.deepEqual(cents(r), [-450, -120000]);
      assert.equal(r.meta.accounts.length, 2);
    });
  }
  test('the other party\'s account is not a split ("To Account")', () => {
    assert.deepEqual(cents(P('To Account,Date,Description,Amount\nA1,01/15/2026,COFFEE,-4.50\nB2,01/16/2026,X,2.10\nA1,01/17/2026,RENT,-1200.00\n')), [-450, 210, -120000]);
  });
});

describe('N6, N9, N10: fees and two amount columns', () => {
  test('N6: Subtotal, Fees, Total takes the fee once', () => {
    const r = P('Date,Description,Subtotal,Fees,Total\n01/15/2026,SALE A,100.00,3.20,96.80\n01/16/2026,SALE B,50.00,1.75,48.25\n');
    assert.deepEqual(cents(r), [9680, 4825]);
    assert.ok(has(r.warnings, 'minus "Fees" on every row'));
  });
  test('N10: Amount and Net that differ, no Fee column: asked', () => {
    const t = 'Date,Description,Amount,Net\n01/15/2026,SALE A,100.00,96.80\n01/16/2026,SALE B,50.00,48.25\n';
    assert.equal(opt(() => P(t)), 'amountColumn');
    assert.deepEqual(cents(P(t, { amountColumn: 'Net', invertSign: false })), [9680, 4825]);
    assert.deepEqual(cents(P(t, { amountColumn: 'Amount', invertSign: false })), [10000, 5000]);
  });
  test('N10: a Net column that is a running balance of Amount is fine', () => {
    assert.deepEqual(cents(PA('Date,Description,Amount,Net\n01/15/2026,A,-4.50,995.50\n01/16/2026,B,2500.00,3495.50\n')), [-450, 250000]);
  });
  test('N9: a headerless fee column the balance cannot check is asked about', () => {
    const t = '01/15/2026,WIRE OUT,-100.00,25.00,875.00\n01/16/2026,PAYROLL,2500.00,0.00,3375.00\n01/17/2026,RENT,-1200.00,0.00,2175.00\n';
    assert.equal(opt(() => P(t)), 'headerlessFee');
    assert.deepEqual(cents(P(t, { headerlessFee: 'subtract' })), [-12500, 250000, -120000]);
  });
  test('N9: a fee the balance proves is taken off with no question', () => {
    assert.deepEqual(cents(P('01/15/2026,PAYROLL,2500.00,0.00,3375.00\n01/16/2026,WIRE OUT,-100.00,25.00,3250.00\n01/17/2026,RENT,-1200.00,0.00,2050.00\n')), [250000, -12500, -120000]);
  });
});

describe('N7: a currency does not decide the date order', () => {
  test('UK dates with a USD column, and US dates with EUR, are asked', () => {
    assert.equal(err(() => P('Date,Description,Amount,Currency\n05/03/2026,ITEM 0,-1.00,USD\n06/03/2026,ITEM 1,-2.00,USD\n')).code, 'AMBIGUOUS_DATE_ORDER');
    assert.equal(err(() => P('Date,Description,Amount (EUR)\n05/03/2026,ITEM 0,-1.00\n06/03/2026,ITEM 1,-2.00\n')).code, 'AMBIGUOUS_DATE_ORDER');
    assert.deepEqual(P('Date,Description,Amount,Currency\n05/03/2026,ITEM 0,-1.00,USD\n06/03/2026,ITEM 1,-2.00,USD\n', { dateOrder: 'dmy', dateOrderFromLocale: false }).transactions.map((t) => t.date), ['2026-03-05', '2026-03-06']);
  });
  test('a US file whose dates settle the order is not asked', () => {
    assert.equal(P('Date,Description,Amount,Currency\n01/15/2026,A,-1.00,USD\n01/16/2026,B,-2.00,USD\n').transactions.length, 2);
  });
});

describe('N8, N11: questions with a right answer', () => {
  test('N8: a Citi month with one payment converts with no question', () => {
    assert.deepEqual(cents(P('Status,Date,Description,Debit,Credit\nCleared,01/15/2026,COFFEE,4.50,\nCleared,01/16/2026,AUTOPAY PAYMENT,,-500.00\nCleared,01/17/2026,GROCERY,86.40,\n')), [-450, 50000, -8640]);
  });
  test('N8: outside Citi\'s layout one negative credit is still asked', () => {
    assert.equal(opt(() => P('Date,Description,Debit,Credit\n01/15/2026,COFFEE,4.50,\n01/16/2026,X,,-500.00\n01/17/2026,GROCERY,86.40,\n')), 'pairSigns');
  });
  test('N11: Type all Debit with a negative refund: "the marker decides, a minus sign reverses it" is offered', () => {
    const t = 'Date,Description,Type,Amount\n01/15/2026,COFFEE,Debit,4.50\n01/16/2026,RENT,Debit,1200.00\n01/17/2026,REFUND,Debit,-30.25\n';
    const d = err(() => P(t)).details;
    assert.deepEqual(d.candidates.map((c) => c.value), ['amount', 'marker-signed', 'marker']);
    assert.deepEqual(cents(P(t, { signFrom: 'marker-signed' })), [-450, -120000, 3025]);
  });
});

describe('review round 1 (2026-11-18)', () => {
  test('1: "Statement" headers, "State" and "Settled Via" are not status columns', () => {
    const amex = 'Date,Description,Card Member,Account #,Amount,Appears On Your Statement As\n01/13/2026,NETFLIX,J DOE,-71004,15.49,NETFLIX.COM\n01/14/2026,HOST,J DOE,-71004,30.00,AUTHORIZE.NET WEBHOST\n01/16/2026,PAYMENT,J DOE,-71004,-500.00,ONLINE PAYMENT\n';
    assert.deepEqual(cents(P(amex)), [-1549, -3000, 50000]);
    assert.deepEqual(cents(P('Date,Statement Description,Amount\n01/13/2026,SCHEDULED TRANSFER TO SAVINGS,-100.00\n01/14/2026,COFFEE,-4.50\n01/15/2026,PAYROLL,50.00\n')), [-10000, -450, 5000]);
    assert.deepEqual(cents(P('Date,Description,Amount,City,State\n01/13/2026,A,-1.00,Boston,MA\n01/14/2026,B,-2.00,Austin,TX\n')), [-100, -200]);
  });
  test('1: a "State" column of places loses to a real status column', () => {
    assert.deepEqual(cents(P('Date,Description,Amount,State,Post Status\n01/13/2026,A,-1.00,MA,Posted\n01/14/2026,B,-2.00,TX,Pending\n01/15/2026,C,-3.00,MA,Posted\n')), [-100, -300]);
  });
  test('4: a plain file with most amounts positive is asked (an American Express 3-column export)', () => {
    const t = 'Date,Description,Amount\n01/13/2026,COFFEE,4.50\n01/14/2026,GROCERY,86.40\n01/16/2026,ONLINE PAYMENT - THANK YOU,-500.00\n01/17/2026,DINER,22.00\n';
    assert.equal(opt(() => P(t)), 'invertSign');
    assert.deepEqual(cents(P(t, { invertSign: true })), [-450, -8640, 50000, -2200]);
    assert.deepEqual(cents(P(t, { accountType: 'savings' })), [450, 8640, -50000, 2200]);
  });
  test('5: a GL, expense or QuickBooks account column does not split the file', () => {
    for (const h of ['GL Account', 'Expense Account', 'Account Code', 'QuickBooks Account', 'Accounting Code']) {
      const r = P(`Date,Description,Amount,${h}\n01/13/2026,A,-1.00,Meals\n01/14/2026,B,-2.00,Supplies\n01/15/2026,C,-3.00,Meals\n`);
      assert.deepEqual(cents(r), [-100, -200, -300], h);
      assert.equal(r.meta.accounts, undefined, h);
    }
  });
  test('7: a pending heading with a count or a date', () => {
    assert.deepEqual(cents(PA('Date,Description,Amount\nPending Transactions (1),,\n01/17/2026,ITEM C,-12.00\nPosted Transactions (2),,\n01/16/2026,PAYROLL,2500.00\n01/15/2026,ITEM A,-10.00\n')), [-1000, 250000]);
    assert.deepEqual(cents(PA('Date,Description,Amount\nPending as of 01/18/2026,,\n01/17/2026,ITEM C,-12.00\nPosted,,\n01/16/2026,PAYROLL,2500.00\n01/15/2026,ITEM A,-10.00\n')), [-1000, 250000]);
  });
  test('note 10: American Express supplementary cards stay one account', () => {
    const r = P('Date,Description,Card Member,Account #,Amount\n01/13/2026,A,J DOE,-71004,4.50\n01/14/2026,B,K DOE,-71012,86.40\n01/16/2026,PAYMENT,J DOE,-71004,-500.00\n');
    assert.deepEqual(cents(r), [-450, -8640, 50000]);
  });
  test('note 8: a Transaction Type of Posted / Pending is a status column; Tags are not', () => {
    assert.deepEqual(cents(PA('Date,Description,Amount,Transaction Type\n01/15/2026,A,-10.00,Posted\n01/16/2026,B,2500.00,Posted\n01/17/2026,C,-12.00,Pending\n')), [-1000, 250000]);
    assert.deepEqual(cents(PA('Date,Description,Amount,Tags\n01/15/2026,A,-10.00,\n01/16/2026,B,-25.00,scheduled\n')), [-1000, -2500]);
  });
});

describe('review round 2 (2026-11-18)', () => {
  test('R2-1: as many payments as purchases in a plain file is asked too', () => {
    const t = 'Date,Description,Amount\n01/13/2026,NETFLIX.COM,15.49\n01/20/2026,AUTOPAY PAYMENT,-15.49\n';
    assert.equal(opt(() => P(t)), 'invertSign');
    assert.deepEqual(cents(P(t, { invertSign: true })), [-1549, 1549]);
  });
  test('R2-2: a sentence that starts with "Pending" is not a heading', () => {
    assert.deepEqual(cents(PA('Date,Description,Amount\nPending transactions are not shown,,\n01/15/2026,A,-10.00\n01/16/2026,B,2500.00\n01/17/2026,C,-12.00\n')), [-1000, 250000, -1200]);
  });
  test('R2-3: an Info column of free text is not a status column', () => {
    assert.deepEqual(cents(PA('Date,Description,Amount,Info\n01/15/2026,A,-10.00,Processing fee\n01/16/2026,B,2500.00,Salary\n01/17/2026,C,-12.00,Card\n')), [-1000, 250000, -1200]);
  });
});

describe('review round 3 (2026-11-18)', () => {
  test('R3-1: compound status values ("Posted - Card", "Pending - Card") keep the status column', () => {
    const r = PA('Date,Description,Amount,Status\n01/13/2026,A,-4.50,Posted - Card\n01/14/2026,B,-86.40,Pending - Card\n01/15/2026,C,2500.00,Posted - ACH\n01/16/2026,D,-9.00,Posted - Card\n');
    assert.deepEqual(cents(r), [-450, 250000, -900]);
    assert.ok(has(r.warnings, 'Left out 1 pending'));
  });
});

describe('after review round 4 (2026-11-18)', () => {
  test('known bank layouts without a balance are not asked on a tie (Barclays)', () => {
    assert.deepEqual(cents(P('Number,Date,Account,Amount,Subcategory,Memo\n,12/02/2026,20-00-00 12345678,-100.02,PAYMENT,TESCO\n,13/02/2026,20-00-00 12345678,329.46,DIRECTDEP,TRANSFER\n')), [-10002, 32946]);
  });
  test('a weak column proved to be the running balance is read as the balance; the signs of a 1-to-1 file are still asked', () => {
    const t = 'Amount ($),Posted Date,Memo,Value\n-4.50,01/15/2026,COFFEE,995.50\n2500.00,01/16/2026,PAYROLL,3495.50\n';
    // Third check (item 9): the balance proves the signs of a bank file.
    assert.deepEqual(cents(P(t)), [-450, 250000]);
    // A card file whose balance is the amount owed is asked when it is
    // known to be a card.
    assert.equal(opt(() => P('Date,Description,Amount,Value\n01/13/2026,A,4.50,604.50\n01/14/2026,B,86.40,690.90\n01/15/2026,PAY,-500.00,190.90\n01/16/2026,C,22.00,212.90\n', { accountType: 'creditcard' })), 'invertSign');
    assert.equal(opt(() => P('Date,Description,Amount,Balance\n01/13/2026,A,4.50,604.50\n01/14/2026,B,86.40,690.90\n01/15/2026,PAY,-500.00,190.90\n01/16/2026,C,22.00,212.90\n', { accountType: 'creditcard' })), 'invertSign');
    assert.equal(opt(() => P('Account Type,Account Number,Transaction Date,Cheque Number,Description 1,Description 2,CAD$,USD$\nVisa,4500,1/13/2026,,A,,-4.50,\nVisa,4500,1/14/2026,,PAY,,500.00,\n', { accountType: 'creditcard' })), 'invertSign');
  });
  test('R4-1: "Pending: review later" in a Remarks column is not a status', () => {
    assert.deepEqual(cents(PA('Date,Description,Amount,Remarks\n01/15/2026,A,-10.00,\n01/16/2026,B,2500.00,Pending: review later\n01/17/2026,C,-12.00,\n')), [-1000, 250000, -1200]);
  });
});
