// Xero manual journal target (xero-journal): same balanced entries as the
// QuickBooks journal, written in Xero's manual journal import layout.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parse, write, convert, EngineError } from '../index.js';
import { readFixture } from '../test-support/fixtures.js';
import { checkXeroJournal, checkJournal } from '../test-support/csv-checks.js';
import { strictParse } from '../test-support/csv-checks.js';

const CODES = { payoutClearing: '615', sales: '200', fees: '404', clearing: '610', adjustmentsIncome: '260', adjustmentsExpense: '429', paymentsSent: '429', tips: '820', giftCards: '821', taxesPayable: '825' };
const PAYROLL = { payoutClearing: '615', wages: '477', payrollTaxExpense: '478', payrollTaxesPayable: '825', payrollDeductions: '826', benefitsExpense: '479', reimbursements: '480', clearing: '610' };
const cents = (v) => Math.round(Number(v) * 100);

describe('xero-journal', () => {
  test('header is the Xero template columns and dates are dd mmm yyyy', () => {
    const out = convert('auto', readFixture('amazon-settlement-us.txt'), 'xero-journal', { accounts: CODES });
    const rows = strictParse(out.content);
    assert.deepEqual(rows[0], ['*Narration', '*Date', 'Description', '*AccountCode', '*TaxRate', '*Amount', 'TrackingName1', 'TrackingOption1', 'TrackingName2', 'TrackingOption2']);
    assert.match(rows[1][1], /^\d{2} [A-Z][a-z]{2} \d{4}$/);
    const v = checkXeroJournal(out.content, { requireCodes: true });
    assert.deepEqual(v.errors, []);
    assert.equal(v.journals.length, 1);
    assert.ok(out.filename.includes('xero-manual-journal'));
    assert.ok(!out.warnings.some((w) => /no account code/.test(w)));
  });

  test('same entries as the QuickBooks journal: debits positive, credits negative, per account', () => {
    for (const [file, opts] of [['amazon-settlement-us.txt', {}], ['ebay-transaction-report.csv', {}], ['walmart-recon-report.csv', {}], ['stripe-payout-reconciliation.csv', {}], ['etsy-statement-2025-3.csv', {}], ['gusto-payroll-journal.csv', {}]]) {
      const parsed = parse('auto', readFixture(file));
      const src = parsed.meta.sourceId;
      const q = checkJournal(write('qbo-journal', parsed.transactions, { sourceId: src, ...opts }).content);
      const x = checkXeroJournal(write('xero-journal', parsed.transactions, { sourceId: src, ...opts }).content);
      assert.deepEqual(x.errors, [], file);
      const qe = [...q.entries.values()];
      assert.equal(x.journals.length, qe.length, file);
      x.journals.forEach((j, i) => {
        const signed = qe[i].lines.map((l) => (l.dr ? cents(l.dr) : -cents(l.cr)));
        assert.deepEqual(j.lines.map((l) => cents(l.amt)), signed, `${file} journal ${i}`);
        assert.deepEqual(j.lines.map((l) => l.desc), qe[i].lines.map((l) => l.desc), `${file} journal ${i}`);
      });
    }
  });

  test('narration names the source, the payout and the date; continuation rows are blank', () => {
    const out = convert('auto', readFixture('ebay-transaction-report.csv'), 'xero-journal', { accounts: CODES });
    const rows = strictParse(out.content).slice(1);
    const firsts = rows.filter((r) => r[0]);
    assert.equal(firsts.length, 2);
    for (const r of firsts) assert.match(r[0], /^eBay payout \d+ \(\d{4}-\d{2}-\d{2}, BI-\d{8}-\d\)$/);
    for (const r of rows.filter((x) => !x[0])) assert.equal(r[1], '');
  });

  test('codes go in AccountCode; refunds and marketplace tax default to the sales code', () => {
    const out = convert('auto', readFixture('amazon-settlement-us.txt'), 'xero-journal', { accounts: CODES });
    const rows = strictParse(out.content).slice(1);
    const byDesc = (re) => rows.find((r) => re.test(r[2]));
    assert.equal(byDesc(/^Product sales/)[3], '200');
    assert.equal(byDesc(/^Refunds: product sales/)[3], '200');
    assert.equal(byDesc(/^FBA fulfillment fees/)[3], '404'); // fulfillmentFees falls back to fees
    assert.equal(byDesc(/^Advertising/)[3], '404');
    const dep = rows.find((r) => r[3] === '615' && /^Deposit/.test(r[2]));
    assert.ok(dep && cents(dep[5]) > 0, 'deposit is a debit (positive) on the payout clearing code');
  });

  test('missing codes: blank AccountCode cells and a WARNING naming them', () => {
    const out = convert('auto', readFixture('gusto-payroll-journal.csv'), 'xero-journal');
    const w = out.warnings.find((x) => x.startsWith('WARNING:') && /no account code/.test(x));
    assert.ok(w);
    assert.match(w, /wages/);
    assert.match(w, /payout clearing/);
    assert.ok(out.warnings[0] === w || out.warnings.indexOf(w) < out.warnings.findIndex((x) => !/^Gusto pays/.test(x) && x !== w), 'missing-code warning comes before the writer notes');
    assert.deepEqual(write('xero-journal', parse('auto', readFixture('gusto-payroll-journal.csv')).transactions, { sourceId: 'gusto-payroll' }).warnings[0], w);
    const full = convert('auto', readFixture('gusto-payroll-journal.csv'), 'xero-journal', { accounts: PAYROLL });
    assert.deepEqual(checkXeroJournal(full.content, { requireCodes: true }).errors, []);
    assert.ok(!full.warnings.some((x) => /no account code/.test(x)));
  });

  test('empty strings in accounts keep the default instead of throwing', () => {
    const out = convert('auto', readFixture('stripe-payout-reconciliation.csv'), 'xero-journal', { accounts: { payoutClearing: '', sales: '200' } });
    assert.ok(out.warnings.some((x) => /no account code/.test(x) && /payout clearing/.test(x)));
  });

  test('taxRate fills every line; empty tax rate is explained', () => {
    const a = convert('auto', readFixture('stripe-payout-reconciliation.csv'), 'xero-journal', { accounts: CODES, taxRate: 'Tax Exempt' });
    for (const r of strictParse(a.content).slice(1)) assert.equal(r[4], 'Tax Exempt');
    const b = convert('auto', readFixture('stripe-payout-reconciliation.csv'), 'xero-journal', { accounts: CODES });
    assert.ok(b.warnings.some((x) => /TaxRate column is empty/.test(x)));
  });

  test('dd/mm/yyyy is offered; other date formats are refused', () => {
    const a = convert('auto', readFixture('stripe-payout-reconciliation.csv'), 'xero-journal', { dateFormat: 'DD/MM/YYYY' });
    assert.match(strictParse(a.content)[1][1], /^\d{2}\/\d{2}\/\d{4}$/);
    assert.deepEqual(checkXeroJournal(a.content).errors, []);
    assert.throws(() => convert('auto', readFixture('stripe-payout-reconciliation.csv'), 'xero-journal', { dateFormat: 'MM/DD/YYYY' }), (e) => e instanceof EngineError && e.code === 'BAD_OPTION');
  });

  test('bad options are plain errors', () => {
    const t = parse('auto', readFixture('stripe-payout-reconciliation.csv')).transactions;
    assert.throws(() => write('xero-journal', t, { accounts: { nope: '1' } }), (e) => e.code === 'BAD_OPTION');
    assert.throws(() => write('xero-journal', t, { accounts: { payoutClearing: 90 } }), (e) => e.code === 'BAD_OPTION');
    for (const k of ['bank', 'transfers', 'fundingCard']) assert.throws(() => write('xero-journal', t, { accounts: { [k]: '090' } }), (e) => e.code === 'BAD_OPTION' && /bank or credit card/.test(e.message));
    assert.throws(() => write('xero-journal', t, { taxRate: 5 }), (e) => e.code === 'BAD_OPTION');
  });

  test('an account name typed into a code field gets a WARNING', () => {
    const out = convert('auto', readFixture('stripe-payout-reconciliation.csv'), 'xero-journal', { accounts: { ...CODES, sales: 'Sales of Product Income' } });
    assert.ok(out.warnings.some((w) => /^WARNING: "Sales of Product Income" \(sales\) looks like an account name/.test(w)));
    const ok = convert('auto', readFixture('stripe-payout-reconciliation.csv'), 'xero-journal', { accounts: CODES });
    assert.ok(!ok.warnings.some((w) => /looks? like an account name/.test(w)));
  });

  test('no line goes to a bank-type account: deposit, transfers and card lines use the payout clearing code', () => {
    for (const f of ['venmo-2025.csv', 'amazon-settlement-us.txt', 'gusto-payroll-journal.csv', 'stripe-payout-reconciliation.csv']) {
      const parsed = parse('auto', readFixture(f));
      const src = parsed.meta.sourceId;
      const out = write('xero-journal', parsed.transactions, { sourceId: src, accounts: { ...(src === 'gusto-payroll' ? PAYROLL : CODES) } });
      const q = checkJournal(write('qbo-journal', parsed.transactions, { sourceId: src, accounts: { bank: 'BANKX', fundingCard: 'CARDX', transfers: 'TRX' } }).content);
      const qLines = [...q.entries.values()].flatMap((e) => e.lines);
      const xLines = checkXeroJournal(out.content).journals.flatMap((j) => j.lines);
      qLines.forEach((l, i) => { if (['BANKX', 'CARDX', 'TRX'].includes(l.account)) assert.equal(xLines[i].code, '615', `${f} line ${i}`); });
      assert.ok(qLines.some((l) => ['BANKX', 'TRX', 'CARDX'].includes(l.account)), f);
    }
  });

  test('a non-zero tax rate gets a WARNING; a zero rate does not', () => {
    const a = convert('auto', readFixture('stripe-payout-reconciliation.csv'), 'xero-journal', { accounts: CODES, taxRate: '15% GST on Income' });
    assert.ok(a.warnings.some((w) => /^WARNING: the tax rate "15% GST on Income" is not a zero rate/.test(w)));
    for (const r of ['Tax Exempt', 'Tax Exempt (0%)', 'No VAT', 'BAS Excluded']) {
      const b = convert('auto', readFixture('stripe-payout-reconciliation.csv'), 'xero-journal', { accounts: CODES, taxRate: r });
      assert.ok(!b.warnings.some((w) => /is not a zero rate/.test(w)), r);
    }
  });

  test('cash basis checkbox is mentioned', () => {
    const a = convert('auto', readFixture('stripe-payout-reconciliation.csv'), 'xero-journal', { accounts: CODES });
    assert.ok(a.warnings.some((w) => /Show journal on cash basis reports/.test(w)));
  });

  test('Wise and bank statements are refused like the QuickBooks journal', () => {
    assert.throws(() => convert('wise', readFixture('wise-statement.csv'), 'xero-journal'), (e) => e.code === 'NOT_SUPPORTED');
    assert.throws(() => convert('mt940', readFixture('mt940-abnamro.sta'), 'xero-journal'), (e) => e.code === 'NOT_SUPPORTED');
  });

  test('no clearing-account warning from the bank-file path', () => {
    const out = convert('auto', readFixture('walmart-recon-report.csv'), 'xero-journal', { accounts: CODES });
    assert.ok(!out.warnings.some((w) => /^Import this file into a separate/.test(w)));
  });

  test('base currency note names the currency', () => {
    const out = convert('auto', readFixture('amazon-settlement-de.txt'), 'xero-journal');
    assert.ok(out.warnings.some((w) => /base currency only\. This file is in EUR/.test(w)));
  });

  test('more than 300 lines: split into files of at most 300 lines, never inside a journal', () => {
    const txns = [];
    for (let i = 0; i < 150; i++) {
      const day = `2026-0${1 + (i % 9)}-${String(1 + (i % 28)).padStart(2, '0')}`;
      txns.push({ date: day, description: `Sale ${i}`, amount: 10, gross: 10.5, fee: 0.5, currency: 'USD', type: 'payment', payoutId: `po_${i}`, id: `ch_${i}` });
      txns.push({ date: day, description: `Payout ${i}`, amount: -10, currency: 'USD', type: 'payout', payoutId: `po_${i}`, id: `po_${i}` });
    }
    const out = write('xero-journal', txns, { accounts: CODES, groupBy: 'payout' });
    const all = checkXeroJournal(out.content, { maxLines: Infinity });
    assert.deepEqual(all.errors, []);
    const total = all.journals.reduce((s, j) => s + j.lines.length, 0);
    assert.ok(total > 300, `only ${total} lines`);
    assert.ok(out.parts && out.parts.length >= 2);
    let seen = 0;
    for (const p of out.parts) {
      const v = checkXeroJournal(p.content, { requireCodes: true, maxLines: 300 });
      assert.deepEqual(v.errors, []);
      assert.ok(strictParse(p.content).length <= 300);
      seen += v.journals.length;
    }
    assert.equal(seen, all.journals.length);
    assert.ok(out.warnings.some((w) => /up to 300 lines per manual journal file/.test(w)));
  });
});
