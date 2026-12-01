// qbo-csv-4 column direction (2026-11-25 evening). Intuit's 4-column example
// in "Format CSV files in Excel to get bank transactions into QuickBooks"
// (US, CA, UK, AU, SG copies) has "Example of a payment" 100.00 under Credit
// and "Example of a deposit" 200.00 under Debit. Our file follows it: money
// out under Credit, money in under Debit. Sources:
// the review notes Every input is synthetic.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { convert } from '../index.js';

const O = { dateOrder: 'mdy', dateOrderFromLocale: true, invertSign: false };
const lines = (s) => s.trim().split(/\r?\n/);

describe('qbo-csv-4: Credit is money out, Debit is money in', () => {
  const text = 'Date,Description,Amount\n01/01/2026,EXAMPLE OF A PAYMENT,-100.00\n01/01/2026,EXAMPLE OF A DEPOSIT,200.00\n';

  test('Intuit example rows come out as in Intuit\'s table', () => {
    const r = convert('generic-bank', text, 'qbo-csv-4', O);
    assert.deepEqual(lines(r.content), [
      'Date,Description,Credit,Debit',
      '01/01/2026,EXAMPLE OF A PAYMENT,100.00,',
      '01/01/2026,EXAMPLE OF A DEPOSIT,,200.00',
    ]);
  });

  test('the 3-column file of the same rows is unchanged', () => {
    const r = convert('generic-bank', text, 'qbo-csv-3', O);
    assert.deepEqual(lines(r.content), [
      'Date,Description,Amount',
      '01/01/2026,EXAMPLE OF A PAYMENT,-100.00',
      '01/01/2026,EXAMPLE OF A DEPOSIT,200.00',
    ]);
  });

  test('a bank file with Debit and Credit columns: the bank\'s Debit (money out) lands under our Credit', () => {
    const bank = 'Date,Description,Debit,Credit\n01/15/2026,COFFEE,4.75,\n01/16/2026,PAYROLL,,2500.00\n';
    const r = convert('generic-bank', bank, 'qbo-csv-4', O);
    assert.deepEqual(lines(r.content).slice(1), ['01/15/2026,COFFEE,4.75,', '01/16/2026,PAYROLL,,2500.00']);
  });

  test('only money-out rows: every row under Credit, Debit empty, warning kept', () => {
    const out = 'Date,Description,Amount\n01/15/2026,COFFEE,-4.75\n01/16/2026,RENT,-900.00\n';
    const r = convert('generic-bank', out, 'qbo-csv-4', O);
    for (const l of lines(r.content).slice(1)) assert.match(l, /,\d+\.\d\d,$/);
    assert.ok(r.warnings.some((w) => w.startsWith('This file has only money-out rows, so one of its two amount columns is empty.')));
  });
});
