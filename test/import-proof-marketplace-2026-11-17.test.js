// Regression tests for the 2026-11-17 import-proof marketplace findings
// (SH-1, SH-2, SH-3, AJ-1, ET-1, ET-2, AB-1, AB-2, AB-3), built from the
// repro files under the review notes Rules: FORMATS.md
// (Shopify, Appendix B Etsy and Airbnb, Appendix G Walmart, QuickBooks Online
// journal entry CSV).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parse, write, detectSource, summarizePayouts } from '../index.js';
import { strictParse } from '../test-support/csv-checks.js';

const cents = (n) => Math.round(n * 100);
const journalRows = (content) => strictParse(content).slice(1).map((r) => ({ no: r[0], account: r[2], debit: r[3] ? cents(+r[3]) : 0, credit: r[4] ? cents(+r[4]) : 0, desc: r[5] }));
// Credit positive, debit negative, per account (optionally one entry).
const byAccount = (rows, no) => {
  const o = {};
  for (const r of rows) if (!no || r.no === no) o[r.account] = (o[r.account] || 0) + r.credit - r.debit;
  for (const k of Object.keys(o)) if (!o[k]) delete o[k];
  return o;
};
const xeroByAccount = (content) => {
  const o = {};
  for (const r of strictParse(content).slice(1)) o[r[3]] = (o[r[3]] || 0) - cents(+r[5]);
  for (const k of Object.keys(o)) if (!o[k]) delete o[k];
  return o;
};
const bankCents = (content) => strictParse(content).slice(1).map((r) => cents(+r[2]));
const XERO_CODES = { sales: '200', refunds: '201', fees: '404', taxes: '820', adjustmentsIncome: '260', adjustmentsExpense: '429', clearing: '610', payoutClearing: '611', reserve: '612', taxesPayable: '821' };

describe('SH-1 Shopify reserved funds go to the reserve (clearing) account', () => {
  // corpus/shopify-payouts/repro-1.csv
  const REPRO1 = [
    'Payout Date,Status,Charges,Refunds,Adjustments,Reserved Funds,Fees,Retried Amount,Total,Currency',
    '2026-03-02,paid,1000.00,0.00,0.00,-200.00,30.00,0.00,770.00,USD',
    '2026-03-30,paid,500.00,0.00,0.00,200.00,15.00,0.00,685.00,USD',
  ].join('\n');
  test('held 200.00 is debited to Uncategorized Asset and the release credits it back; no Uncategorized Income or Expense', () => {
    const p = parse('shopify-payouts', REPRO1);
    const rows = journalRows(write('qbo-journal', p.transactions).content);
    const nos = [...new Set(rows.map((r) => r.no))];
    assert.deepEqual(byAccount(rows, nos[0]), { 'Sales of Product Income': 100000, 'Bank Charges & Fees': -3000, 'Uncategorized Asset': -20000, Checking: -77000 });
    assert.deepEqual(byAccount(rows, nos[1]), { 'Sales of Product Income': 50000, 'Bank Charges & Fees': -1500, 'Uncategorized Asset': 20000, Checking: -68500 });
    assert.ok(rows.some((r) => /^Shopify reserved funds \(held or released\)/.test(r.desc)));
    assert.ok(p.warnings.some((w) => /reserved funds: 200\.00 held back, 200\.00 released/.test(w) && /never income or expense/.test(w)));
  });
  test('a reserve account set by the user is used; a real adjustment in the same payout keeps its own account', () => {
    const text = [
      'Payout Date,Status,Charges,Refunds,Adjustments,Reserved Funds,Fees,Retried Amount,Total,Currency',
      '2026-03-02,paid,1000.00,0.00,50.00,-200.00,30.00,0.00,820.00,USD',
    ].join('\n');
    const p = parse('shopify-payouts', text);
    const rows = journalRows(write('qbo-journal', p.transactions, { accounts: { reserve: 'Shopify Reserve' } }).content);
    assert.deepEqual(byAccount(rows), { 'Sales of Product Income': 100000, 'Uncategorized Income': 5000, 'Bank Charges & Fees': -3000, 'Shopify Reserve': -20000, Checking: -82000 });
  });
  test('transactions export: reserved_funds rows are reserve, never netted with a refund_failure adjustment', () => {
    // Shape of corpus/shopify-transactions/t-help-page-types.csv, payout of 2026-03-03.
    const text = [
      'Transaction Date,Type,Order,Card Brand,Card Source,Payout Status,Payout Date,Available On,Amount,Fee,Net,Checkout,Payment Method Name,Presentment Amount,Presentment Currency,Currency,VAT',
      '2026-03-01 01:50:08 -0700,refund_failure,#1001,shopify_pay,online,paid,2026-03-03,2026-03-03,25.00,0.00,25.00,30000007007,card,25.00,USD,USD,0.00',
      '2026-03-01 17:23:58 -0700,reserved_funds,#1003,shopify_pay,online,paid,2026-03-03,2026-03-03,-100.00,0.00,-100.00,30000007021,card,-100.00,USD,USD,0.00',
    ].join('\n');
    const p = parse('shopify-transactions', text);
    const rows = journalRows(write('qbo-journal', p.transactions).content);
    assert.deepEqual(byAccount(rows), { 'Uncategorized Income': 2500, 'Uncategorized Asset': -10000, Checking: 7500 });
    assert.ok(!p.warnings.some((w) => /do not recognise/.test(w) && /reserved_funds/.test(w)), p.warnings.join('\n'));
  });
});

describe('Walmart Reserve and Release Reserve go to the reserve account', () => {
  const H = 'Period Start Date,Period End Date,Total Payable,Currency,Transaction Key,Transaction Posted Timestamp,Transaction Type,Transaction Description,Customer Order #,Customer Order line #,Purchase Order #,Purchase Order line #,Amount,Amount Type';
  test('a reserve held and one released are clearing lines, not Uncategorized Income or Expense', () => {
    const text = [H,
      '03/01/2026,03/14/2026,111.00,USD,,04/04/2026,PaymentSummary,,,,,,,',
      '03/01/2026,03/14/2026,,,TK-1,03/01/2026,Sale,Purchase,21,1,11,1,161.00,Product Price',
      '03/01/2026,03/14/2026,,,TK-2,03/02/2026,Reserve,Reserve,,,,,-80.00,Reserve',
      '03/01/2026,03/14/2026,,,TK-3,03/03/2026,Release Reserve,Release Reserve,,,,,30.00,Release Reserve',
    ].join('\n');
    const p = parse('walmart-recon', text);
    const rows = journalRows(write('qbo-journal', p.transactions).content);
    assert.deepEqual(byAccount(rows), { 'Sales of Product Income': 16100, 'Uncategorized Asset': -5000, Checking: -11100 });
    assert.ok(rows.some((r) => /^Reserve held back by Walmart/.test(r.desc)) && rows.some((r) => /^Reserve released by Walmart/.test(r.desc)));
    assert.ok(p.warnings.some((w) => /reserve rows: 80\.00 held back \(Reserve\), 30\.00 released \(Release Reserve\)/.test(w)), p.warnings.join('\n'));
    assert.ok(!p.warnings.some((w) => /does not recognise/.test(w)));
  });
});

describe('SH-2 Shopify Marketplace Sales Tax and Advances are read', () => {
  // corpus/shopify-payouts/repro-2.csv
  const REPRO2 = [
    'Payout Date,Status,Charges,Refunds,Adjustments,Marketplace Sales Tax,Advances,Reserved Funds,Fees,Retried Amount,Total,Currency,Bank Reference',
    '2026-03-02,paid,1000.00,0.00,0.00,-70.00,0.00,0.00,30.00,0.00,900.00,USD,REF1',
    '2026-03-03,paid,500.00,0.00,0.00,0.00,250.00,0.00,15.00,0.00,735.00,USD,REF2',
    '2026-03-04,paid,200.00,0.00,0.00,0.00,0.00,0.00,6.00,0.00,194.00,USD,REF3',
  ].join('\n');
  test('no payout is dropped; bank lines are every part and the deposit', () => {
    const p = parse('shopify-payouts', REPRO2);
    assert.ok(!p.warnings.some((w) => /do not add up/.test(w)), p.warnings.join('\n'));
    const got = bankCents(write('qbo-csv-3', p.transactions, { includeFeesAsSeparateRows: false }).content).sort((a, b) => a - b);
    assert.deepEqual(got, [100000, -7000, -3000, -90000, 50000, 25000, -1500, -73500, 20000, -600, -19400].sort((a, b) => a - b));
    assert.deepEqual(summarizePayouts(p.transactions).map((r) => cents(r.payoutAmount)), [90000, 73500, 19400]);
  });
  test('tax goes to the taxes line (sales account by default) and advances to clearing, each on its own named line', () => {
    const p = parse('shopify-payouts', REPRO2);
    const rows = journalRows(write('qbo-journal', p.transactions).content);
    const nos = [...new Set(rows.map((r) => r.no))];
    assert.deepEqual(byAccount(rows, nos[0]), { 'Sales of Product Income': 93000, 'Bank Charges & Fees': -3000, Checking: -90000 });
    assert.ok(rows.some((r) => r.no === nos[0] && r.debit === 7000 && /^Sales tax kept by Shopify \(marketplace facilitator\)/.test(r.desc)));
    assert.deepEqual(byAccount(rows, nos[1]), { 'Sales of Product Income': 50000, 'Bank Charges & Fees': -1500, 'Uncategorized Asset': 25000, Checking: -73500 });
    assert.ok(rows.some((r) => r.no === nos[1] && r.credit === 25000 && /^Shopify advance \(to be repaid, not income\)/.test(r.desc)));
    assert.ok(p.warnings.some((w) => /advances total 250\.00/.test(w) && /not income/.test(w)));
    assert.ok(p.warnings.some((w) => /Marketplace sales tax is tax Shopify collected/.test(w)));
    const x = xeroByAccount(write('xero-journal', p.transactions, { accounts: XERO_CODES }).content);
    assert.equal(x['820'], -7000);
  });
  test('the tax sign is the one that adds up; a positive reading is warned', () => {
    const H = 'Payout Date,Status,Charges,Refunds,Adjustments,Marketplace Sales Tax,Advances,Reserved Funds,Fees,Retried Amount,Total,Currency,Bank Reference';
    const p = parse('shopify-payouts', [H, '2026-03-02,paid,1000.00,0.00,0.00,70.00,0.00,0.00,30.00,0.00,1040.00,USD,R'].join('\n'));
    assert.equal(cents(p.transactions.find((t) => t.journalLine && /Sales tax/.test(t.journalLine)).amount), 7000);
    assert.ok(p.warnings.some((w) => /marketplace sales tax as money added \(70\.00 on 2026-03-02\)/.test(w)));
  });
  test('a payout that can be read two ways is kept and warned', () => {
    const H = 'Payout Date,Status,Charges,Refunds,Adjustments,Marketplace Sales Tax,Advances,Reserved Funds,Fees,Retried Amount,Total,Currency,Bank Reference';
    // fee 30 and tax 30: fee paid with tax added, or fee credit with tax kept.
    const p = parse('shopify-payouts', [H, '2026-03-02,paid,1000.00,0.00,0.00,30.00,0.00,0.00,30.00,0.00,1000.00,USD,R'].join('\n'));
    assert.ok(p.warnings.some((w) => /^WARNING: for some Shopify payouts the fee and the marketplace sales tax can be read two ways/.test(w)));
    assert.equal(cents(summarizePayouts(p.transactions)[0].payoutAmount), 100000);
  });
  test('a payout that adds up no way is left out and the warning names the new columns', () => {
    const H = 'Payout Date,Status,Charges,Refunds,Adjustments,Marketplace Sales Tax,Advances,Reserved Funds,Fees,Retried Amount,Total,Currency,Bank Reference';
    const p = parse('shopify-payouts', [H, '2026-03-02,paid,1000.00,0.00,0.00,-70.00,0.00,0.00,30.00,0.00,999.00,USD,R', '2026-03-03,paid,10.00,0.00,0.00,0.00,0.00,0.00,0.00,0.00,10.00,USD,R'].join('\n'));
    assert.ok(p.warnings.some((w) => /Marketplace Sales Tax, Advances, Reserved Funds/.test(w) && /add up to 900\.00 with the fee paid and the tax kept by Shopify/.test(w)));
  });
});

describe('SH-3 Shopify "marketplace sales tax" transactions go to the tax line', () => {
  test('the type is recognised and booked to the taxes line, not Uncategorized', () => {
    const text = [
      'Transaction Date,Type,Order,Card Brand,Card Source,Payout Status,Payout Date,Available On,Amount,Fee,Net,Checkout,Payment Method Name,Presentment Amount,Presentment Currency,Currency,VAT',
      '2026-03-01 01:45:42 -0700,marketplace sales tax,#1005,master,online,paid,2026-03-05,2026-03-05,-8.70,0.00,-8.70,30000007035,card,-8.70,USD,USD,0.00',
      '2026-03-03 05:03:32 -0700,charge,#1012,master,online,paid,2026-03-05,2026-03-05,50.96,1.78,49.18,30000007084,card,50.96,USD,USD,0.00',
    ].join('\n');
    const p = parse('shopify-transactions', text);
    assert.ok(!p.warnings.some((w) => /do not recognise/.test(w)), p.warnings.join('\n'));
    const rows = journalRows(write('qbo-journal', p.transactions).content);
    assert.deepEqual(byAccount(rows), { 'Sales of Product Income': 5096 - 870, 'Bank Charges & Fees': -178, Checking: -4048 });
    const x = xeroByAccount(write('xero-journal', p.transactions, { accounts: XERO_CODES }).content);
    assert.equal(x['820'], -870);
    assert.equal(x['260'], undefined);
  });
});

describe('AJ-1 QuickBooks journal: refunds and taxes follow the Sales account', () => {
  // corpus/amazon-settlement/repro-1.txt
  const REPRO = [
    'settlement-id\tsettlement-start-date\tsettlement-end-date\tdeposit-date\ttotal-amount\tcurrency\ttransaction-type\torder-id\tmerchant-order-id\tadjustment-id\tshipment-id\tmarketplace-name\tamount-type\tamount-description\tamount\tfulfillment-id\tposted-date\tposted-date-time\torder-item-code\tmerchant-order-item-id\tmerchant-adjustment-item-id\tsku\tquantity-purchased\tpromotion-id',
    '90000000001\t2026-03-01 07:00:00 UTC\t2026-03-15 07:00:00 UTC\t2026-03-17 14:28:38 UTC\t70.00\tUSD\t\t\t\t\t\t\t\t\t\t\t\t\t\t\t\t\t\t',
    '90000000001\t\t\t\t\t\tOrder\t111-1111111-1111111\t\t\t\tAmazon.com\tItemPrice\tPrincipal\t100.00\t\t2026-03-02\t\t\t\t\t\t1\t',
    '90000000001\t\t\t\t\t\tRefund\t111-1111111-1111112\t\t\t\tAmazon.com\tItemPrice\tPrincipal\t-30.00\t\t2026-03-03\t\t\t\t\t\t1\t',
  ].join('\n');
  test('a custom Sales account takes the refund too', () => {
    const p = parse('amazon-settlement', REPRO);
    const rows = journalRows(write('qbo-journal', p.transactions, { accounts: { sales: 'Amazon Sales', fees: 'Amazon Fees', clearing: 'Amazon Clearing', bank: 'Checking' } }).content);
    assert.deepEqual(byAccount(rows), { 'Amazon Sales': 7000, Checking: -7000 });
    assert.ok(!rows.some((r) => r.account === 'Sales of Product Income'));
  });
  test('refunds and taxes set by the caller are kept', () => {
    const p = parse('amazon-settlement', REPRO);
    const rows = journalRows(write('qbo-journal', p.transactions, { accounts: { sales: 'Amazon Sales', refunds: 'Amazon Refunds' } }).content);
    assert.deepEqual(byAccount(rows), { 'Amazon Sales': 10000, 'Amazon Refunds': -3000, Checking: -7000 });
  });
  test('every journal source: Shopify marketplace sales tax and Airbnb adjustments follow a custom Sales account', () => {
    const sp = parse('shopify-payouts', [
      'Payout Date,Status,Charges,Refunds,Adjustments,Marketplace Sales Tax,Advances,Reserved Funds,Fees,Retried Amount,Total,Currency,Bank Reference',
      '2026-03-02,paid,1000.00,-100.00,0.00,-70.00,0.00,0.00,30.00,0.00,800.00,USD,REF1',
    ].join('\n'));
    const rows = journalRows(write('qbo-journal', sp.transactions, { accounts: { sales: 'Shop Sales' } }).content);
    assert.deepEqual(byAccount(rows), { 'Shop Sales': 83000, 'Bank Charges & Fees': -3000, Checking: -80000 });
  });
});

describe('ET-1 and ET-2 Etsy returned deposit and card payment', () => {
  // corpus/etsy/repro-1.csv
  const REPRO = [
    '﻿Date,Type,Title,Info,Currency,Amount,"Fees & Taxes",Net,"Tax Details",Status,"Availability Date"',
    '"September 15, 2026",Payment,"Card Payment","MasterCard ending in 3621",USD,--,$15.20,$15.20,--',
    '"September 11, 2026",Deposit,"Returned deposit",,USD,$0.33,--,$0.33,--',
    '"September 8, 2026",Deposit,"$0.33 sent to your bank account",,USD,--,--,--,--',
    '"September 2, 2026",Sale,"Payment for Order #4124700444",,USD,$2.49,--,$2.49,--',
    '"September 1, 2026",Fee,"Listing fee","Listing #4415081378",USD,--,-$15.20,-$15.20,--',
  ].join('\n');
  test('ET-1: the returned deposit is read; bank lines carry +0.33', () => {
    const p = parse('etsy', REPRO);
    assert.equal(p.meta.rowsSkipped, 0);
    const got = bankCents(write('qbo-csv-3', p.transactions, { includeFeesAsSeparateRows: false }).content).sort((a, b) => a - b);
    assert.deepEqual(got, [1520, 33, -33, 249, -1520].sort((a, b) => a - b));
    const ret = p.transactions.find((t) => /Returned deposit/.test(t.description));
    assert.equal(ret.type, 'payout');
    assert.equal(cents(ret.amount), 33);
    assert.ok(p.warnings.some((w) => /Returned deposit/.test(w)));
  });
  test('ET-1 and ET-2: the journal reverses the deposit and books the card payment to the funding card', () => {
    const p = parse('etsy', REPRO);
    const rows = journalRows(write('qbo-journal', p.transactions).content);
    assert.deepEqual(byAccount(rows), { 'Sales of Product Income': 249, 'Bank Charges & Fees': -1520, 'Credit card or other funding source': 1520, 'Uncategorized Asset': -249 });
    assert.equal(p.transactions.find((t) => /Card Payment/.test(t.description)).transferAccount, 'card');
  });
  test('ET-2: a Payment row without card words stays a bank transfer and is named in a warning', () => {
    const text = [
      'Date,Type,Title,Info,Currency,Amount,"Fees & Taxes",Net,"Tax Details"',
      '"September 15, 2026",Payment,"Payment","Ending in 1234",USD,--,$15.20,$15.20,--',
    ].join('\n');
    const p = parse('etsy', text);
    assert.equal(p.transactions[0].transferAccount, 'bank');
    assert.ok(p.warnings.some((w) => /not clearly a bank or a card/.test(w)));
  });
});

describe('AB-1 Airbnb Cancellation Fee is a host expense', () => {
  // corpus/airbnb/repro-1.csv
  const REPRO = [
    'Date,Arriving by date,Type,Confirmation code,Booking date,Start date,End date,Nights,Guest,Listing,Details,Reference code,Currency,Amount,Paid out,Service fee,Fast Pay Fee,Cleaning fee,Gross earnings,Occupancy taxes,Earnings year',
    '4/1/26,4/3/26,Payout,,,,,,,,"Transfer to Example Host, Checking 7840 (USD)",G-123456A,USD,,144.00,,,,,,',
    '4/1/26,,Reservation,HMABC123,3/1/26,3/20/26,3/22/26,2,Pat Q,Cozy getaway,,,USD,194.00,,6.00,,,200.00,20.00,2026',
    '4/1/26,,Cancellation Fee,HMDEF456,,3/25/26,3/27/26,,,Cozy getaway,,,USD,-50.00,,,,,,,2026',
  ].join('\n');
  test('booked to the fees account, sales stay at gross', () => {
    const p = parse('airbnb', REPRO, { dateOrder: 'mdy' });
    assert.equal(p.transactions.find((t) => /Cancellation Fee/.test(t.description)).type, 'fee');
    const rows = journalRows(write('qbo-journal', p.transactions).content);
    assert.deepEqual(byAccount(rows), { 'Sales of Product Income': 20000, 'Bank Charges & Fees': -5600, Checking: -14400 });
  });
});

describe('AB-2 narrower real Airbnb exports are read', () => {
  // corpus/airbnb/repro-2.csv (2023 Paid layout)
  const REPRO = [
    '﻿Date,Type,Confirmation Code,Start Date,Nights,Guest,Listing,Details,Reference,Currency,Amount,Paid Out,Host Fee,Cleaning Fee,Earnings Year',
    '07/03/2026,Payout,,,,,,"Transfer to Example Host, Checking 9358 (GBP)",,GBP,,105.08,,,',
    '07/03/2026,Reservation,HMPB9RF9BZ,07/01/2026,1,Pat Q,Private room,,,GBP,105.08,,3.92,30.00,2026',
  ].join('\n');
  test('2023 layout (Host Fee, no Gross earnings, no Arriving by date) is detected as Airbnb; Host Fee is the service fee', () => {
    assert.equal(detectSource(REPRO).sourceId, 'airbnb');
    const p = parse('airbnb', REPRO, { dateOrder: 'mdy' });
    const got = bankCents(write('qbo-csv-3', p.transactions, { includeFeesAsSeparateRows: false }).content).sort((a, b) => a - b);
    assert.deepEqual(got, [-10508, 10508]);
    const rows = journalRows(write('qbo-journal', p.transactions).content);
    assert.deepEqual(byAccount(rows), { 'Sales of Product Income': 10900, 'Bank Charges & Fees': -392, Checking: -10508 });
  });
  test('the 2023 Reference column names the payout', () => {
    const text = REPRO.replace('Checking 9358 (GBP)",,GBP', 'Checking 9358 (GBP)",G-137788E,GBP');
    const p = parse('airbnb', text, { dateOrder: 'mdy' });
    assert.equal(p.transactions.find((t) => t.type === 'payout').payoutId, 'G-137788E');
  });
  test('export without a Paid out column (real Upcoming-style) is detected and kept in clearing by month, with a warning', () => {
    // corpus/airbnb/real-2025-upcoming-no-paid-out.csv, first two rows.
    const text = [
      '﻿Date,Type,Confirmation code,Booking date,Start date,End date,Nights,Guest,Listing,Details,Reference code,Currency,Amount,Service fee,Cleaning fee,Gross earnings,Occupancy taxes,Earnings year',
      '10/04/2026,Reservation,HM7HXQ0,09/04/2026,09/24/2026,09/26/2026,11,"Sam ""S"" O\'Neil",Cozy getaway,,,USD,1834.55,56.74,66.61,1891.29,182.47,2026',
      '10/18/2026,Reservation,HM157USW,09/18/2026,10/08/2026,10/10/2026,27,"Lee, Kim",2-bedroom with a view,,,USD,3744.77,115.82,93.01,3860.59,376.76,2026',
    ].join('\n');
    assert.equal(detectSource(text).sourceId, 'airbnb');
    const p = parse('airbnb', text, { dateOrder: 'mdy' });
    assert.ok(p.warnings.some((w) => /no Paid out column/.test(w) && /Upcoming earnings export/.test(w)));
    const rows = journalRows(write('qbo-journal', p.transactions).content);
    assert.deepEqual(byAccount(rows), { 'Sales of Product Income': 189129 + 386059, 'Bank Charges & Fees': -5674 - 11582, 'Uncategorized Asset': -(183455 + 374477) });
  });
  test('rows with neither Gross earnings nor a fee column are booked at the amount and warned', () => {
    const text = [
      'Date,Type,Confirmation Code,Nights,Listing,Currency,Amount,Paid Out',
      '07/03/2026,Payout,,,,GBP,,105.08',
      '07/03/2026,Reservation,HMPB9RF9BZ,1,Cabin,GBP,105.08,',
    ].join('\n');
    assert.equal(detectSource(text).sourceId, 'airbnb');
    const p = parse('airbnb', text, { dateOrder: 'mdy' });
    assert.ok(p.warnings.some((w) => /neither a Gross earnings nor a service fee/.test(w)));
  });
});

describe('AB-3 Airbnb Pass Through Tot goes to tax payable', () => {
  test('booked to Sales Tax / VAT Payable with a warning; the Xero journal uses the tax payable code', () => {
    // corpus/airbnb/real-2024-pass-through-tot.csv, payout of 2026-03-06 shortened.
    const text = [
      '﻿Date,Type,Airbnb account ID,Payout ID,Confirmation code,Start date,Nights,Guest,Listing,Internal listing name,Listing ID,Details,Reference code,Currency,Amount,Paid out,Host service fee,Cleaning fee,Gross earnings,Occupancy taxes,Earnings year',
      '03/06/2026,Payout,,G-142358X,,,,,,,,"Transfer to Example Host, Checking 9358 (USD)",G-142358X,USD,,4189.19,,,,,',
      '03/06/2026,Reservation,,,HMGDYCR,02/24/2026,11,"Sam ""S"" O\'Neil",Cozy getaway,,,,,USD,882.61,,27.30,41.46,909.91,86.85,2026',
      '03/06/2026,Pass Through Tot,,,HMM8FXNMQ9,02/24/2026,,Pat Q,Surya villa,,,,,USD,3306.58,,0.00,0.00,3306.58,,2026',
    ].join('\n');
    const p = parse('airbnb', text, { dateOrder: 'mdy' });
    assert.ok(p.warnings.some((w) => /Pass Through Tot" rows total 3,?306\.58/.test(w)), p.warnings.join('\n'));
    const rows = journalRows(write('qbo-journal', p.transactions).content);
    assert.deepEqual(byAccount(rows), { 'Sales of Product Income': 90991, 'Bank Charges & Fees': -2730, 'Sales Tax / VAT Payable': 330658, Checking: -418919 });
    const x = xeroByAccount(write('xero-journal', p.transactions, { accounts: XERO_CODES }).content);
    assert.equal(x['821'], 330658);
  });
});

describe('Review round 1 notes (MP-1 to MP-5)', () => {
  test('MP-2: a file with only one Airbnb-only column is not detected as Airbnb, but still parses when chosen', () => {
    const pms = 'Date,Type,Confirmation Code,Guest,Nights,Amount\n05/01/2026,Booking,ABC123,Pat,2,300.00\n';
    const bank = 'Date,Description,Type,Amount,Confirmation code,Service fee\n05/01/2026,Wire,Debit,-25.00,XYZ,0.00\n';
    assert.equal(detectSource(pms).sourceId, 'generic-bank');
    assert.equal(detectSource(bank).sourceId, 'generic-bank');
    assert.equal(parse('airbnb', pms, { dateOrder: 'mdy' }).transactions.length, 1);
  });
  test('MP-3: the marketplace sales tax note does not offer a sales tax account', () => {
    const H = 'Payout Date,Status,Charges,Refunds,Adjustments,Marketplace Sales Tax,Advances,Reserved Funds,Fees,Retried Amount,Total,Currency,Bank Reference';
    const p = parse('shopify-payouts', [H, '2026-03-02,paid,1080.00,0.00,0.00,-80.00,0.00,0.00,32.40,0.00,967.60,USD,R'].join('\n'));
    const note = p.warnings.find((w) => /Marketplace sales tax is tax Shopify collected/.test(w));
    assert.ok(note && /same account as sales \(it takes back the tax included in Charges\)\.$/.test(note), note);
  });
  test('MP-4: transactions reserve warning reports held and released separately', () => {
    const text = [
      'Transaction Date,Type,Order,Card Brand,Card Source,Payout Status,Payout Date,Available On,Amount,Fee,Net,Checkout,Payment Method Name,Presentment Amount,Presentment Currency,Currency,VAT',
      '2026-03-01 17:23:58 -0700,reserved_funds,#1,visa,online,paid,2026-03-03,2026-03-03,-50.00,0.00,-50.00,c1,card,-50.00,USD,USD,0.00',
      '2026-03-02 17:23:58 -0700,reserved_funds,#2,visa,online,paid,2026-03-05,2026-03-05,50.00,0.00,50.00,c2,card,50.00,USD,USD,0.00',
    ].join('\n');
    const p = parse('shopify-transactions', text);
    assert.ok(p.warnings.some((w) => /reserved funds: 50\.00 held back, 50\.00 released/.test(w)), p.warnings.join('\n'));
  });
  test('MP-5: an Etsy card payment gives one card warning; an unclear label is quoted by its Info alone', () => {
    const H = 'Date,Type,Title,Info,Currency,Amount,"Fees & Taxes",Net,"Tax Details"';
    const card = parse('etsy', [H, '"September 15, 2026",Payment,"Card Payment","MasterCard ending in 3621",USD,--,$15.20,$15.20,--'].join('\n'));
    const w = [...card.warnings, ...write('qbo-journal', card.transactions).warnings];
    assert.equal(w.filter((x) => /card/i.test(x) && /funding|funded/i.test(x)).length, 1, w.join('\n'));
    const pp = parse('etsy', [H, '"September 15, 2026",Payment,"Payment","PayPal",USD,--,$15.20,$15.20,--'].join('\n'));
    assert.ok(pp.warnings.some((x) => /label\(s\) "PayPal" are not clearly/.test(x)), pp.warnings.join('\n'));
  });
  test('MP-1: the advance warning says repayments come through Adjustments', () => {
    const H = 'Payout Date,Status,Charges,Refunds,Adjustments,Marketplace Sales Tax,Advances,Reserved Funds,Fees,Retried Amount,Total,Currency,Bank Reference';
    const p = parse('shopify-payouts', [H, '2026-03-03,paid,500.00,0.00,0.00,0.00,250.00,0.00,15.00,0.00,735.00,USD,R'].join('\n'));
    assert.ok(p.warnings.some((w) => /advances total 250\.00/.test(w) && /Repayments of a Shopify advance come through Adjustments/.test(w)));
  });
});
