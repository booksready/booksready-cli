// Final check N1: a plain checking file
// (Date, Description, Amount, Balance) with many small deposits and a few
// larger payments was asked the card sign question although the balance
// proves the signs. Bank deposit wording on at least half the positive rows,
// or ATM withdrawals on three or more negative rows, now keep it unasked.
// Check numbers do not count: a card paid by mailed check writes them too
//. A card-shaped file with merchant names and a plain
// "Balance" column is still asked, and so are card files with words a card
// can carry too (HOTEL DEPOSIT, GUSTO PAYROLL FEE, BALANCE TRANSFER FROM, two
// payments by check): the review notes, tightened.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../index.js';

const cents = (r) => r.transactions.map((t) => Math.round(t.amount * 100));
const P = (text, o = {}) => parse('generic-bank', text, { dateOrder: 'mdy', ...o });
const A = (text, o = {}) => parse('auto', text, { dateOrder: 'mdy', ...o });
const err = (fn) => { try { fn(); } catch (e) { return e; } return null; };
const opt = (fn) => { const e = err(fn); return e && e.details ? e.details.option : e ? e.code : 'NO ERROR'; };

// rows: [day, description, cents]; the balance chains with the signs as written.
const file = (rows, bal = 'Balance', start = 150000) => {
  let b = start;
  return `Date,Description,Amount,${bal}\n` + rows.map(([d, s, c]) => { b += c; return `09/${String(d).padStart(2, '0')}/2026,${s},${(c / 100).toFixed(2)},${(b / 100).toFixed(2)}`; }).join('\n') + '\n';
};
const smallIn = (descs, n = 16) => Array.from({ length: n }, (_, k) => [1 + k, descs[k % descs.length], 2000 + ((k * 737) % 7000)]);

describe('N1: proven checking files with many small deposits are not asked', () => {
  test('gig payouts and two larger bills: signs as written, no question', () => {
    const rows = [...smallIn(['UBER DRIVER PAYOUT', 'DOORDASH DASHER', 'LYFT DRIVER PAY', 'UBER DRIVER PAYOUT']), [20, 'RENT PAYMENT', -120000], [24, 'T-MOBILE', -8000]].sort((a, z) => a[0] - z[0]);
    const t = file(rows);
    assert.deepEqual(cents(A(t)), rows.map((x) => x[2]));
    assert.deepEqual(cents(P(t)), rows.map((x) => x[2]));
  });
  test('cash deposits and one rent payment: no question', () => {
    const rows = [...smallIn(['CASH DEPOSIT'], 15), [21, 'RENT PAYMENT', -95000]].sort((a, z) => a[0] - z[0]);
    assert.deepEqual(cents(A(file(rows))), rows.map((x) => x[2]));
  });
  test('payroll, Zelle from and transfer from deposits: no question', () => {
    const rows = [...smallIn(['ACH CREDIT ACME PAYROLL', 'ZELLE FROM R SMITH', 'ONLINE TRANSFER FROM SAV', 'VENMO CASHOUT'], 12), [22, 'MORTGAGE', -180000]].sort((a, z) => a[0] - z[0]);
    assert.deepEqual(cents(P(file(rows))), rows.map((x) => x[2]));
  });
  test('ATM withdrawals on three payments mark a bank file even with merchant-like deposits', () => {
    const rows = [...smallIn(['SQUARE INC', 'STRIPE', 'SHOPIFY'], 14), [16, 'ATM WITHDRAWAL 0092 BROADWAY', -30000], [18, 'ATM WITHDRAWAL 0092 BROADWAY', -60000], [25, 'ATM WITHDRAWAL 1180 MAIN ST', -45000]].sort((a, z) => a[0] - z[0]);
    assert.deepEqual(cents(P(file(rows))), rows.map((x) => x[2]));
  });
  test('check numbers alone do not mark a bank file: still asked', () => {
    const rows = [...smallIn(['SQUARE INC', 'STRIPE', 'SHOPIFY'], 14), [16, 'CHECK 1041', -30000], [18, 'CHECK 1042', -60000], [25, 'CHECK 1043', -45000]].sort((a, z) => a[0] - z[0]);
    assert.equal(opt(() => P(file(rows))), 'invertSign');
  });
  test('Chase "Zelle payment from" and credit-union "XFER FROM", "MOBILE DEP": no question', () => {
    const rows = [...smallIn(['Zelle payment from J SMITH', 'XFER FROM SAVINGS', 'MOBILE DEP', 'ACH DEP ACME', 'ONLINE TRANSFER FROM SAV 1234'], 14), [12, 'RENT', -150000], [24, 'GEICO', -18000]].sort((a, z) => a[0] - z[0]);
    assert.deepEqual(cents(A(file(rows))), rows.map((x) => x[2]));
  });
  test('two checks and gig deposits with no bank word: still asked (two checks are not enough)', () => {
    const rows = [...smallIn(['UBER *EARNINGS', 'DOORDASH INC', 'LYFT INC'], 14), [4, 'CHECK 1101', -120000], [12, 'CHECK 1102', -30000]].sort((a, z) => a[0] - z[0]);
    assert.equal(opt(() => P(file(rows))), 'invertSign');
  });
  test('bank words on fewer than half the deposits: still asked', () => {
    const descs = ['DIRECT DEP ACME', 'SQUARE INC', 'STRIPE', 'MOBILE DEPOSIT', 'SHOPIFY', 'ETSY'];
    const rows = [...smallIn(descs, 14), [22, 'MORTGAGE', -180000]].sort((a, z) => a[0] - z[0]);
    assert.equal(opt(() => P(file(rows))), 'invertSign');
  });
});

describe('N1: card-shaped files are still asked', () => {
  const card = (descs, bal = 'Balance') => {
    const rows = [...smallIn(descs, 16), [26, 'PAYMENT THANK YOU', -150000]].sort((a, z) => a[0] - z[0]);
    return { rows, t: file(rows, bal, 20000) };
  };
  test('merchant purchases positive and one payment, plain "Balance": asked', () => {
    const { t } = card(['SHELL OIL', 'AMAZON MKTPL', 'STARBUCKS', 'TARGET', 'NETFLIX']);
    assert.equal(opt(() => A(t)), 'invertSign');
  });
  test('"PURCHASE" rows and one "CREDIT": asked', () => {
    const { t } = card(['PURCHASE']);
    assert.equal(opt(() => P(t)), 'invertSign');
  });
  test('one purchase that says deposit (a hotel deposit) is not enough', () => {
    const { t } = card(['HOTEL DEPOSIT HOLD', 'SHELL OIL', 'AMAZON MKTPL', 'STARBUCKS', 'TARGET', 'NETFLIX', 'SAFEWAY', 'COSTCO']);
    assert.equal(opt(() => P(t)), 'invertSign');
  });
  // The review's card repros: words a card month can carry too.
  const cardRows = (rows, start = 20000) => file(rows, 'Balance', start);
  test('card paid twice by mailed check ("CHECK 2041", "CHECK 2042"): asked', () => {
    const t = cardRows([[1, 'SHELL OIL 57444', 4512], [2, 'AMAZON MKTPL*2K4L', 2399], [3, 'STARBUCKS 0912', 675], [5, 'TARGET 00012345', 8834], [6, 'CHECK 2041', -40000], [8, 'NETFLIX.COM', 1599], [9, 'SAFEWAY #1234', 6721], [12, 'COSTCO WHSE #0478', 15432], [14, 'UBER *TRIP', 1876], [18, 'CHECK 2042', -35000], [20, 'CHEVRON 0091', 5110], [24, 'WALGREENS #3321', 1290], [27, 'HOME DEPOT #1012', 9877]]);
    assert.equal(opt(() => A(t)), 'invertSign');
  });
  test('business card with payroll-service fees: asked', () => {
    const t = cardRows([[1, 'GUSTO PAYROLL FEE', 8000], [3, 'GOOGLE *WORKSPACE', 1440], [5, 'ADP PAYROLL FEES', 12500], [7, 'ZOOM.US', 1599], [10, 'STAPLES 0042', 4321], [14, 'PAYMENT THANK YOU', -90000], [16, 'UPS STORE 1234', 2210], [20, 'ADOBE *CREATIVE', 5499], [25, 'SHELL OIL 57444', 4800]]);
    assert.equal(opt(() => A(t)), 'invertSign');
  });
  test('card with booking deposits paid by card (VENUE, HOTEL, SECURITY DEPOSIT): asked', () => {
    const t = cardRows([[2, 'VENUE DEPOSIT THE ROSE', 50000], [4, 'TRADER JOE S #55', 6234], [6, 'HOTEL DEPOSIT MARRIOTT', 25000], [9, 'SECURITY DEPOSIT AVALON', 650], [11, 'DEPOSIT - CATERING CO', 40000], [15, 'AMAZON MKTPL*2K4L', 3400], [19, 'SHELL OIL 57444', 4100], [22, 'ONLINE PAYMENT THANK YOU', -250000], [26, 'UBER *TRIP', 2300]]);
    assert.equal(opt(() => A(t)), 'invertSign');
  });
  test('card with balance transfers and convenience checks among purchases: asked', () => {
    const t = cardRows([[1, 'BALANCE TRANSFER FROM CITI', 150000], [2, 'BALANCE TRANSFER FROM DISCOVER', 80000], [3, 'STARBUCKS 0912', 675], [5, 'TARGET 00012345', 8834], [8, 'CONVENIENCE CHECK 1001', 50000], [9, 'SAFEWAY #1234', 6721], [12, 'PAYMENT THANK YOU', -300000], [14, 'UBER *TRIP', 1876], [20, 'CHEVRON 0091', 5110]]);
    assert.equal(opt(() => A(t)), 'invertSign');
  });
  // Open-items review: cards paid by mailed check over several months.
  const months = (n, pay) => { const rows = []; const M = ['SHELL OIL 57444', 'AMAZON MKTPL*2K4L', 'STARBUCKS 0912', 'TARGET 00012345', 'SAFEWAY #1234', 'NETFLIX.COM', 'COSTCO WHSE #0478', 'UBER *TRIP', 'CHEVRON 0091', 'WALGREENS #3321']; let line = 0;
    for (let m = 0; m < n; m++) { for (let k = 0; k < 10; k++) rows.push([`${String(m + 1).padStart(2, '0')}/${String(1 + k * 2).padStart(2, '0')}/2026`, M[k], 1500 + ((line++ * 911) % 9000)]); rows.push([`${String(m + 1).padStart(2, '0')}/25/2026`, pay(m), -40000]); }
    let b = 20000; return 'Date,Description,Amount,Balance\n' + rows.map(([d, x, c]) => { b += c; return `${d},${x},${(c / 100).toFixed(2)},${(b / 100).toFixed(2)}`; }).join('\n') + '\n'; };
  for (const [name, pay] of [['CHECK 12nn, 12 months', (m) => `CHECK ${1201 + m}`, 12], ['CHECK #33nn PAYMENT', (m) => `CHECK #${3341 + m} PAYMENT`], ['CHEQUE 8n (Canada)', (m) => `CHEQUE ${88 + m}`], ['Check # 100n Payment Thank You', (m) => `Check # ${1001 + m} Payment Thank You`], ['CHK 45n PMT RCVD', (m) => `CHK ${451 + m} PMT RCVD`]]) {
    test(`card paid by check every month ("${name}"): asked`, () => {
      assert.equal(opt(() => A(months(name.includes('12 months') ? 12 : 3, pay))), 'invertSign');
    });
  }
  test('card with payout and cash-out fee lines and .com merchants: asked', () => {
    const t = cardRows([[1, 'UBER INSTANT PAYOUT FEE', 199], [2, 'LYFT EXPRESS PAYOUT FEE', 150], [3, 'VENMO CASH OUT FEE', 175], [5, 'SALARY.COM', 4900], [8, 'UBER INSTANT PAYOUT FEE', 199], [9, 'SAFEWAY #1234', 6721], [12, 'PAYMENT THANK YOU', -60000], [14, 'LYFT EXPRESS PAYOUT FEE', 150], [20, 'CHEVRON 0091', 5110]]);
    assert.equal(opt(() => A(t)), 'invertSign');
  });
  test('card evidence still asks even with deposit words', () => {
    const { t } = card(['CASH DEPOSIT']);
    assert.equal(opt(() => P(t, { accountType: 'creditcard' })), 'invertSign');
    const { t: t2 } = card(['CASH DEPOSIT'], 'Statement Balance');
    assert.equal(opt(() => P(t2)), 'invertSign');
  });
});
