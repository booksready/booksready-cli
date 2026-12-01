// Regression tests for the defects the independent checker found on
// 2026-11-17. Every
// input is synthetic; the repro texts are the checker's own.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../index.js';

const cents = (r) => r.transactions.map((t) => Math.round(t.amount * 100));
const has = (warnings, s) => warnings.some((w) => w.includes(s));
const P = (text, o = {}) => parse('generic-bank', text, { dateOrder: 'mdy', ...o });
// Signs \"As in the file\": for tests that are not about signs (a 1-to-1 file is
// asked since review round 2).
const PA = (text, o = {}) => P(text, { invertSign: false, ...o });
const code = (fn) => { try { fn(); } catch (e) { return e.code; } return 'NO ERROR'; };
const details = (fn) => { try { fn(); } catch (e) { return e.details; } return null; };

describe('D1: headerless debit/credit/balance file never books the balance', () => {
  const d1 = '01/15/2026,COFFEE,4.50,,995.50\n01/16/2026,PAYROLL,,2500.00,3495.50\n01/17/2026,INFO ONLY MESSAGE,,,3495.50\n01/18/2026,RENT,1200.00,,2295.50\n';
  test('a row with both money cells blank is left out with a counted note', () => {
    const r = P(d1);
    assert.deepEqual(cents(r), [-450, 250000, -120000]);
    assert.ok(has(r.warnings, 'Left out 1 row(s) with no amount'));
    assert.ok(has(r.warnings, 'INFO ONLY MESSAGE'));
  });
  test('a row with 4.50 and 0.00 is read as 4.50 out', () => {
    const r = P(d1.replace('4.50,,995.50', '4.50,0.00,995.50'));
    assert.deepEqual(cents(r), [-450, 250000, -120000]);
  });
  test('credit first is settled by the balance', () => {
    const r = P('01/15/2026,COFFEE,,4.50,995.50\n01/16/2026,PAYROLL,2500.00,,3495.50\n01/17/2026,NOTE,,,3495.50\n');
    assert.deepEqual(cents(r), [-450, 250000]);
  });
  test('both money cells non-zero on one row: refused', () => {
    assert.equal(code(() => P('01/15/2026,COFFEE,4.50,1.00,996.50\n01/16/2026,PAYROLL,,2500.00,3496.50\n01/18/2026,RENT,1200.00,,2296.50\n')), 'NO_COLUMNS');
  });
  test('a blank row where the balance moves: refused, never the balance as amount', () => {
    assert.equal(code(() => P('01/15/2026,COFFEE,4.50,,995.50\n01/16/2026,PAYROLL,,2500.00,3495.50\n01/17/2026,MYSTERY,,,3400.00\n')), 'NO_COLUMNS');
  });
  test('one partly filled money column next to a full one: refused', () => {
    assert.equal(code(() => P('01/15/2026,COFFEE,4.50,995.50\n01/16/2026,PAYROLL,,995.50\n01/18/2026,RENT,1200.00,-204.50\n')), 'NO_COLUMNS');
  });
  test('three partly filled money columns: refused', () => {
    assert.equal(code(() => P('01/15/2026,COFFEE,4.50,,,995.50\n01/16/2026,PAYROLL,,2500.00,,3495.50\n01/18/2026,RENT,,,1200.00,2295.50\n')), 'NO_COLUMNS');
  });
  test('the clean TD-style file still converts', () => {
    const r = P('01/15/2026,COFFEE,4.50,,995.50\n01/16/2026,PAYROLL,,2500.00,3495.50\n01/18/2026,RENT,1200.00,,2295.50\n');
    assert.deepEqual(cents(r), [-450, 250000, -120000]);
  });
});

describe('D2: a balance-like column next to debit and credit is never the amount', () => {
  const body = '01/15/2026,COFFEE,4.50,,995.50\n01/16/2026,PAYROLL,,2500.00,3495.50\n';
  for (const name of ['Total Balance', 'Net Balance', 'Running Balance', 'Available Balance', 'Ledger Balance', 'Closing Balance', 'Saldo', 'Running Total', 'Balance (USD)']) {
    test(`"${name}" is ignored as a money column`, () => {
      const r = P(`Date,Description,Withdrawals,Deposits,${name}\n${body}`);
      assert.deepEqual(cents(r), [-450, 250000]);
    });
  }
  for (const name of ['Total', 'Value', 'Net', 'Gross', 'Amount', 'Net Amount', 'Total (USD)']) {
    test(`"${name}" that moves like a balance is read as the balance, with a note`, () => {
      const r = P(`Date,Description,Withdrawals,Deposits,${name}\n${body}`);
      assert.deepEqual(cents(r), [-450, 250000]);
      assert.ok(has(r.warnings, 'read as a running balance'));
    });
  }
  test('an amount column that disagrees and is not a balance: the user is asked', () => {
    const t = 'Date,Description,Withdrawals,Deposits,Total\n01/15/2026,COFFEE,4.50,,995.50\n';
    assert.equal(code(() => P(t)), 'AMBIGUOUS_COLUMNS');
    const d = details(() => P(t));
    assert.equal(d.kind, 'choice');
    assert.equal(d.option, 'amountFrom');
    assert.deepEqual(d.candidates.map((c) => c.value), ['debit-credit', 'amount']);
    assert.deepEqual(cents(P(t, { amountFrom: 'debit-credit' })), [-450]);
    assert.deepEqual(cents(P(t, { amountFrom: 'amount' })), [99550]);
    assert.ok(has(P(t, { amountFrom: 'amount' }).warnings, 'As you chose'));
  });
  test('an unsigned Amount with the direction in Debit and Credit uses the pair', () => {
    const r = P('Date,Description,Amount,Debit,Credit\n01/15/2026,COFFEE,4.50,4.50,\n01/16/2026,PAYROLL,2500.00,,2500.00\n');
    assert.deepEqual(cents(r), [-450, 250000]);
  });
  test('a signed Amount that agrees with Debit and Credit is kept', () => {
    const r = P('Date,Description,Amount,Debit,Credit\n01/15/2026,COFFEE,-4.50,4.50,\n01/16/2026,PAYROLL,2500.00,,2500.00\n01/17/2026,FEE,-1.00,,\n');
    assert.deepEqual(cents(r), [-450, 250000, -100]);
  });
  test('a bad amountFrom value is refused', () => {
    assert.equal(code(() => P('Date,Description,Amount\n01/15/2026,X,1.00\n', { amountFrom: 'x' })), 'BAD_OPTION');
  });
});

describe('Phase 1 review findings (2026-11-18)', () => {
  test('P1-1: a lone prefix match next to a weak amount name is not a money column', () => {
    for (const [hdr, rows] of [['Total,Debit Card', '-4.50,1234|,1234|-1200.00,1234'], ['Total,Credit Limit', '-4.50,5000.00|,5000.00|-1200.00,5000.00'], ['Net,Out of Network', '-4.50,|,12.50|-1200.00,'], ['Value,Payments Received', '-4.50,|,25.00|-1200.00,']]) {
      const r = rows.split('|');
      const text = `Date,Description,${hdr}\n01/15/2026,A,${r[0]}\n01/16/2026,B,${r[1]}\n01/18/2026,C,${r[2]}\n`;
      // Converted right, or asked (round 2: a lone prefix column that holds
      // money-shaped numbers is compared and, if it disagrees, asked about).
      const c = code(() => P(text));
      if (c === 'NO ERROR') assert.deepEqual(cents(P(text)), [-450, -120000], hdr);
      else assert.equal(c, 'AMBIGUOUS_COLUMNS', hdr);
    }
  });
  test('P1-2: a weak amount next to one direction column is checked like a pair', () => {
    assert.deepEqual(cents(P('Date,Description,Withdrawals,Total\n01/15/2026,COFFEE,4.50,995.50\n01/16/2026,GAS,40.00,955.50\n01/18/2026,RENT,1200.00,-244.50\n')), [-450, -4000, -120000]);
    assert.deepEqual(cents(P('Date,Description,Deposits,Total\n01/15/2026,I,1.50,1001.50\n01/16/2026,T,500.00,1501.50\n')), [150, 50000]);
  });
  test('a weak amount filled where the pair is blank is never taken as the amount', () => {
    assert.deepEqual(cents(P('Date,Description,Withdrawals,Deposits,Total\n01/15/2026,OPENING DEPOSIT,,1000.00,1000.00\n01/16/2026,INFO,,,1000.00\n')), [100000]);
    assert.equal(code(() => P('Date,Description,Withdrawals,Deposits,Total\n01/15/2026,COFFEE,,,995.50\n01/16/2026,PAYROLL,,,3495.50\n')), 'AMBIGUOUS_COLUMNS');
  });
});

describe('D9: typed account value', () => {
  test('case does not matter, the currency is part of the id, long nicknames stay apart', async () => {
    const { cleanAccountId } = await import('../src/targets/ofx.js');
    assert.equal(cleanAccountId('amex').id, cleanAccountId('Amex').id);
    assert.notEqual(cleanAccountId('1234', 'USD').id, cleanAccountId('1234', 'EUR').id);
    assert.equal(cleanAccountId('1234', 'EUR').id, '1234EUR');
    const a = cleanAccountId('Chase Business Checking ****1234').id, b = cleanAccountId('Chase Business Checking ****1299').id;
    assert.notEqual(a, b);
    assert.ok(a.length <= 22 && b.length <= 22);
  });
});

// ---------------------------------------------------------------- phase 2
const ans = (fn) => { try { fn(); } catch (e) { return e.details; } return null; };

describe('D3: unsigned amounts with a blank or unknown marker are asked about', () => {
  const d3 = 'Date,Description,Transaction Type,Amount\n01/15/2026,COFFEE,Withdrawal,4.50\n01/16/2026,PAYROLL,Deposit,2500.00\n01/17/2026,ATM FEE,Fee,3.00\n';
  test('"Fee" is a question; each answer converts as labelled', () => {
    const d = ans(() => P(d3));
    assert.equal(d.option, 'markerSigns');
    assert.deepEqual(cents(P(d3, { markerSigns: d.candidates[0].value })), [-450, 250000, -300]);
    assert.deepEqual(cents(P(d3, { markerSigns: d.candidates[1].value })), [-450, 250000, 300]);
    assert.ok(has(P(d3, { markerSigns: { fee: 'out' } }).warnings, 'As you chose'));
  });
  test('a blank Cr/Dr cell is a question', () => {
    const t = 'Date,Description,Cr/Dr,Amount\n01/15/2026,A,DR,4.50\n01/16/2026,B,CR,2500.00\n01/17/2026,C,,75.00\n';
    assert.equal(code(() => P(t)), 'AMBIGUOUS_COLUMNS');
    assert.deepEqual(cents(P(t, { markerSigns: { '': 'out' } })), [-450, 250000, -7500]);
  });
  test('ISO words DBIT and CRDT are directions', () => {
    assert.deepEqual(cents(P('Date,Description,Credit Debit Indicator,Amount\n01/15/2026,A,DBIT,4.50\n01/16/2026,B,CRDT,25.00\n')), [-450, 2500]);
  });
  test('a bad markerSigns value is refused', () => {
    assert.equal(code(() => P(d3, { markerSigns: { fee: 'sideways' } })), 'BAD_OPTION');
  });
});

describe('D4: a marker that contradicts the file\'s own signs is asked about', () => {
  const d4 = 'Date,Description,Type,Amount\n01/15/2026,COFFEE,Debit,-4.50\n01/16/2026,REFUND COFFEE,Debit,4.50\n01/17/2026,PAYROLL,Credit,2500.00\n01/18/2026,PAYROLL REVERSAL,Credit,-2500.00\n';
  test('question, then the signs or the marker decide', () => {
    assert.equal(ans(() => P(d4)).option, 'signFrom');
    assert.deepEqual(cents(P(d4, { signFrom: 'amount' })), [-450, 450, 250000, -250000]);
    assert.deepEqual(cents(P(d4, { signFrom: 'marker' })), [-450, -450, 250000, 250000]);
  });
  test('signs and marker that agree convert without a question', () => {
    assert.deepEqual(cents(P('Date,Description,Type,Amount\n01/15/2026,A,Debit,-4.50\n01/17/2026,B,Credit,2500.00\n01/18/2026,C,Check,-12.00\n')), [-450, 250000, -1200]);
  });
});

describe('D5: a negative number in a Credit column is asked about', () => {
  const d5 = 'Date,Description,Debit,Credit\n01/15/2026,COFFEE,4.50,\n01/17/2026,REVERSAL OF DEPOSIT,,-100.00\n';
  test('question; reversal gives -100.00, column gives +100.00', () => {
    assert.equal(ans(() => P(d5)).option, 'pairSigns');
    assert.deepEqual(cents(P(d5, { pairSigns: 'reverse' })), [-450, -10000]);
    assert.deepEqual(cents(P(d5, { pairSigns: 'column' })), [-450, 10000]);
  });
  test('a debit column written negative throughout is normal', () => {
    assert.deepEqual(cents(P('Date,Description,Debit,Credit\n01/15/2026,A,-4.50,\n01/16/2026,B,,25.00\n01/17/2026,C,-1.00,\n')), [-450, 2500, -100]);
  });
});

describe('D6: headerless pair without a balance is asked about', () => {
  const d6 = '01/15/2026,COFFEE,,4.50\n01/16/2026,PAYROLL,2500.00,\n01/17/2026,RENT,,1200.00\n';
  test('question names both columns; each answer converts', () => {
    const d = ans(() => P(d6));
    assert.equal(d.option, 'headerlessOut');
    assert.deepEqual(cents(P(d6, { headerlessOut: 'second' })), [-450, 250000, -120000]);
    assert.deepEqual(cents(P(d6, { headerlessOut: 'first' })), [450, -250000, 120000]);
  });
  test('one unsigned headerless amount column is asked about', () => {
    const t = '01/15/2026,COFFEE,4.50\n01/16/2026,RENT,1200.00\n';
    assert.equal(ans(() => P(t)).option, 'headerlessSign');
    assert.deepEqual(cents(P(t, { headerlessSign: 'out' })), [-450, -120000]);
    assert.deepEqual(cents(P(t, { headerlessSign: 'in' })), [450, 120000]);
  });
});

describe('D7: pending detection', () => {
  test('pending words, PENDING prefix, Pending yes/no, blank posted date; unknown status named', () => {
    const t = 'Date,Description,Amount,Status\n01/10/2026,ITEM 0,-10.00,Posted\n01/11/2026,ITEM 1,-11.00,Pending Authorization\n01/12/2026,ITEM 2,-12.00,Processing\n01/13/2026,ITEM 3,-13.00,On Hold\n01/14/2026,PENDING - ITEM 4,-14.00,\n01/15/2026,ITEM 5,-15.00,Returned\n';
    // An unknown status value is asked about since the second check (N4).
    assert.equal(code(() => P(t)), 'AMBIGUOUS_COLUMNS');
    const r = P(t, { statusWords: { returned: 'booked' } });
    assert.deepEqual(cents(r), [-1000, -1500]);
    assert.ok(has(r.warnings, 'Left out 4 pending'));
    assert.deepEqual(cents(P(t, { statusWords: { returned: 'pending' } })), [-1000]);
    assert.deepEqual(cents(P('Date,Description,Amount,Pending\n01/13/2026,A,-10.00,No\n01/15/2026,B,-11.00,Yes\n')), [-1000]);
    // Third check (C3): a transaction date next to a posted date is card
    // evidence, so an all-negative file is asked; the signs as written here.
    assert.deepEqual(cents(P('Transaction Date,Posted Date,Description,Amount\n01/13/2026,01/14/2026,A,-10.00\n01/15/2026,,B,-11.00\n', { invertSign: false })), [-1000]);
    assert.deepEqual(cents(P('Transaction State,Date,Description,Amount\nAuthorized,01/13/2026,A,-10.00\nSettled,01/14/2026,B,-11.00\n')), [-1100]);
  });
  test('a blank posting date with a filled value date is pending, not a footer', () => {
    const r = P('Posting Date,Value Date,Description,Amount\n01/13/2026,01/13/2026,A,-10.00\n,01/15/2026,B,-11.00\n');
    assert.deepEqual(cents(r), [-1000]);
    assert.ok(has(r.warnings, 'pending'));
  });
});

describe('D8: two accounts in one file', () => {
  const d8 = 'Account Number,Date,Description,Amount\n111122223333,01/15/2026,COFFEE,-4.50\n999988887777,01/16/2026,SAVINGS INTEREST,2.10\n111122223333,01/17/2026,RENT,-1200.00\n';
  test('one account per download, the others named, chosen with account', () => {
    const r = P(d8);
    assert.deepEqual(cents(r), [-450, -120000]);
    assert.equal(r.meta.accounts.length, 2);
    assert.ok(has(r.warnings, 'holds 2 accounts'));
    assert.deepEqual(cents(P(d8, { account: '999988887777 USD' })), [210]);
    assert.equal(code(() => P(d8, { account: 'nope' })), 'BAD_OPTION');
  });
});

describe('D11: PayPal zone names', async () => {
  const { zoneOrder } = await import('../src/sources/paypal.js');
  test('IANA names decide; GMT does not', () => {
    assert.equal(zoneOrder('America/Los_Angeles'), 'mdy');
    assert.equal(zoneOrder('US/Eastern'), 'mdy');
    assert.equal(zoneOrder('Europe/Berlin'), 'dmy');
    assert.equal(zoneOrder('Australia/Sydney'), 'dmy');
    assert.equal(zoneOrder('GMT'), null);
    assert.equal(zoneOrder('America/Toronto'), null);
  });
});

describe('D12: currency edge cases', () => {
  test('currency words', () => {
    assert.equal(P('Date,Description,Amount,Currency\n01/15/2026,A,-4.50,Euro\n01/16/2026,B,-5.00,Euro\n').transactions[0].currency, 'EUR');
  });
  test('blank currency cells next to one named currency are named in a note', () => {
    assert.ok(has(P('Date,Description,Amount,Currency\n01/15/2026,A,-4.50,GBP\n01/16/2026,B,-5.00,\n', { dateOrder: 'dmy' }).warnings, 'have no currency'));
  });
  test('Billing Amount next to Amount: asked, then used', () => {
    const t = 'Date,Description,Billing Amount,Amount,Currency\n01/15/2026,A,-4.50,-5.20,EUR\n01/16/2026,B,-5.00,-5.00,USD\n';
    assert.equal(ans(() => P(t)).option, 'amountColumn');
    assert.deepEqual(cents(P(t, { amountColumn: 'Billing Amount' })), [-450, -500]);
  });
});

describe('weak-named columns side by side', () => {
  test('Amount ($) beats a Value balance', () => {
    assert.deepEqual(cents(PA('Amount ($),Posted Date,Memo,Value\n-86.41,01/13/2026,A,-7445.26\n186.94,01/14/2026,B,-7258.32\n')), [-8641, 18694]);
  });
  test('Total and Value: the running balance one is proved, else asked', () => {
    assert.deepEqual(cents(PA('Value,Total,Memo,Booking Date\n5802.85,-12.27,A,01/07/2026\n5936.06,133.21,B,01/09/2026\n')), [-1227, 13321]);
    assert.equal(code(() => PA('Value,Total,Memo,Booking Date\n5802.85,-12.27,A,01/07/2026\n')), 'AMBIGUOUS_COLUMNS');
  });
});

describe('browser defaults never decide a file\'s meaning', () => {
  test('ambiguous dates with only a browser default: asked', () => {
    assert.equal(code(() => parse('generic-bank', 'Date,Description,Amount\n01/02/2026,A,-4.50\n01/05/2026,B,-5.00\n', { dateOrder: 'dmy', dateOrderFromLocale: true })), 'AMBIGUOUS_DATE_ORDER');
  });
  test('a currency in the file no longer settles it (second check, N7): asked', () => {
    assert.equal(code(() => parse('generic-bank', 'Date,Description,Amount,Currency\n01/02/2026,A,-4.50,GBP\n', { dateOrder: 'mdy', dateOrderFromLocale: true })), 'AMBIGUOUS_DATE_ORDER');
    assert.equal(parse('generic-bank', 'Date,Description,Amount,Currency\n01/02/2026,A,-4.50,GBP\n', { dateOrder: 'dmy' }).transactions[0].date, '2026-02-01');
  });
  test('ambiguous amounts with only a browser default: asked', () => {
    assert.equal(code(() => parse('generic-bank', 'Date;Description;Amount\n01/15/2026;A;1,234\n', { dateOrder: 'mdy', decimal: '.', decimalFromLocale: true })), 'AMBIGUOUS_NUMBER_FORMAT');
  });
});

describe('Phase 1 review round 2 (2026-11-18)', () => {
  test('R2-1: a weak amount next to a lone prefix-matched direction column is checked', () => {
    assert.deepEqual(cents(P('Date,Description,Withdrawals (USD),Total\n01/15/2026,COFFEE,4.50,995.50\n01/16/2026,GAS,40.00,955.50\n01/18/2026,RENT,1200.00,-244.50\n')), [-450, -4000, -120000]);
  });
  test('R2-2: an unsigned amount next to one direction column is asked about', () => {
    assert.equal(code(() => P('Date,Description,Amount,Debit\n01/15/2026,COFFEE,4.50,4.50\n01/16/2026,PAYROLL,2500.00,\n')), 'AMBIGUOUS_COLUMNS');
  });
  test('a whole-number "Debit Card" column next to Total is not money', () => {
    assert.deepEqual(cents(P('Date,Description,Total,Debit Card\n01/15/2026,A,-4.50,1234\n01/16/2026,B,,1234\n01/18/2026,C,-1200.00,1234\n')), [-450, -120000]);
  });
});

describe('Phase 1 review round 3 (2026-11-18)', () => {
  for (const [name, w] of [['whole numbers', ['5', '40', '1200']], ['USD suffix', ['4.50 USD', '40.00 USD', '1200.00 USD']], ['trailing minus', ['4.50-', '40.00-', '1200.00-']]]) {
    test(`R3-1: lone prefixed column with ${name} is compared with Total`, () => {
      const t0 = name === 'whole numbers' ? ['995', '955', '-245'] : ['995.50', '955.50', '-244.50'];
      const text = `Date,Description,Withdrawals (USD),Total\n01/15/2026,A,${w[0]},${t0[0]}\n01/16/2026,B,${w[1]},${t0[1]}\n01/18/2026,C,${w[2]},${t0[2]}\n`;
      const want = name === 'whole numbers' ? [-500, -4000, -120000] : [-450, -4000, -120000];
      assert.deepEqual(cents(P(text)), want);
    });
  }
});

describe('Phase 1 review round 4 (2026-11-18)', () => {
  test('R4-1: an unproved weak amount next to one direction column is asked about, never booked', () => {
    assert.equal(code(() => P('Date,Description,Withdrawals,Total\n01/15/2026,COFFEE,4.50,995.50\n')), 'AMBIGUOUS_COLUMNS');
    assert.equal(code(() => P('Date,Description,Withdrawals (USD),Total\n01/15/2026,COFFEE,4.50,995.50\n')), 'AMBIGUOUS_COLUMNS');
    assert.equal(code(() => P('Date,Description,Withdrawals (USD),Total\n01/15/2026,COFFEE,4.50,995.50\n01/16/2026,GAS,40.00,955.50\n01/18/2026,RENT,1200.00,-300.00\n')), 'AMBIGUOUS_COLUMNS');
    assert.equal(code(() => P('Date,Description,Withdrawals (USD),Total\n01/15/2026,COFFEE x3,4.50,13.50\n01/16/2026,GAS x1,40.00,40.00\n')), 'AMBIGUOUS_COLUMNS');
  });
});

describe('Phase 2 review round 1 (2026-11-18)', () => {
  test('finding 1: a Type column with few direction words and unsigned amounts asks about the others', () => {
    const t = 'Date,Description,Type,Amount\n01/15/2026,COFFEE SHOP,Debit,4.50\n01/16/2026,ATM FEE,Fee,3.00\n01/17/2026,CARD,POS,12.00\n';
    assert.equal(code(() => P(t)), 'AMBIGUOUS_COLUMNS');
    assert.deepEqual(cents(P(t, { markerSigns: { fee: 'out', pos: 'out' } })), [-450, -300, -1200]);
  });
  test('finding 2: Gross, Fee and Net use Net once; Fee and Net alone never take the fee twice', () => {
    assert.deepEqual(cents(P('Date,Description,Gross,Fee,Net\n01/15/2026,S1,100.00,-3.20,96.80\n01/16/2026,S2,50.00,-1.75,48.25\n')), [9680, 4825]);
    assert.deepEqual(cents(P('Date,Description,Fee,Net\n01/15/2026,S1,-3.20,96.80\n')), [9680]);
    assert.deepEqual(cents(P('Date,Description,Net Amount,Fee\n01/15/2026,S1,96.80,-3.20\n')), [9680]);
  });
  test('finding 3: when the marker decides, an unknown marker word is asked about', () => {
    const t = 'Date,Description,Type,Amount\n01/15/2026,COFFEE,Withdrawal,4.50\n01/16/2026,PAYROLL,Deposit,2500.00\n01/17/2026,ATM FEE,Fee,3.00\n01/18/2026,ADJ,Debit,-1.00\n';
    assert.equal(code(() => P(t, { signFrom: 'marker' })), 'AMBIGUOUS_COLUMNS');
  });
  test('note: two named accounts get different account ids', async () => {
    const { convert } = await import('../index.js');
    const t = 'Account,Date,Description,Amount\nChecking,01/15/2026,A,-4.50\nSavings,01/16/2026,B,2.10\nChecking,01/17/2026,C,-1.00\n';
    const id = (o) => /<ACCTID>([^<]+)</.exec(convert('generic-bank', t, 'qbo', { dateOrder: 'mdy', ...o }).content)[1];
    assert.notEqual(id({}), id({ account: 'Savings USD' }));
  });
});

describe('Phase 2 review round 2 (2026-11-18)', () => {
  test('R2-1: a Net column answer never takes the fee off again', () => {
    const t = 'Date,Description,Billing Amount,Fee,Net\n01/15/2026,S1,100.00,-3.20,96.80\n01/16/2026,S2,50.00,-1.75,48.25\n';
    assert.deepEqual(cents(P(t)), [9680, 4825]);
    assert.deepEqual(cents(P(t, { amountColumn: 'Net' })), [9680, 4825]);
  });
  test('R2-2: an exact account value is matched before the folded one', () => {
    const t = 'Account,Date,Description,Amount\nSavings,01/15/2026,A,-4.50\nSAVINGS,01/16/2026,B,2.10\nSavings,01/17/2026,C,-1.00\n';
    assert.deepEqual(cents(P(t, { account: 'SAVINGS USD' })), [210]);
  });
});

describe('Phase 2 review round 3 (2026-11-18)', () => {
  test('R3-1: Net and Fee headers with a currency or a plural are recognised; the fee is never taken twice', () => {
    for (const h of ['Fee,Net Amount (USD)', 'Fees,Net', 'Fee (USD),Net Amount (USD)', 'Fee,Net USD']) {
      const [f, n] = h.split(',');
      assert.deepEqual(cents(P(`Date,Description,${f},${n}\n01/15/2026,S1,-3.20,96.80\n`)), [9680], h);
    }
    assert.deepEqual(cents(P('Date,Description,Gross,Fee,Net (USD)\n01/15/2026,S1,100.00,-3.20,96.80\n')), [9680]);
    assert.deepEqual(cents(P('Date,Description,Amount (USD),Fee (USD),Net Amount (USD)\n01/15/2026,S1,100.00,-3.20,96.80\n')), [9680]);
  });
});
