// Xero manual journal import CSV (Accounting > Manual journals > Import).
// Same balanced entries as the QuickBooks journal (prepareJournal in
// journal.js): one Xero journal per payout, payroll or month.
//
// Format, from Xero Central "Add, import and post manual journals"
// (https://central.xero.com/0/article/Add-import-and-post-manual-journals),
// see FORMATS.md appendix "Xero manual journal":
//   - Narration and Date on the first row of a journal; rows with both left
//     blank belong to the journal above.
//   - Date as dd mmm yyyy or dd/mm/yyyy (we write dd mmm yyyy by default:
//     it reads the same in every locale).
//   - AccountCode is the code only, never the name.
//   - Debits positive, credits negative; debits must equal credits to post.
//   - TaxRate is the full tax rate name from the organisation's tax
//     settings; a file with no tax rate imports, but each line needs one
//     before the journal can be posted.
//   - Up to 300 lines per template file; journals import as drafts in the
//     base currency.
// The exact header text (with the asterisks Xero puts on required columns)
// is UNVERIFIED: the template download needs a Xero login.
import { fail } from '../errors.js';
import { formatCents } from '../money.js';
import { writeCSV } from '../csv.js';
import { NO_PAYOUT_KEY } from '../payouts.js';
import { DEFAULT_ACCOUNTS, prepareJournal } from './journal.js';
import { unicodeText, truncate, slug, csvSafe } from './common.js';

export const XERO_JOURNAL_HEADER = ['*Narration', '*Date', 'Description', '*AccountCode', '*TaxRate', '*Amount', 'TrackingName1', 'TrackingOption1', 'TrackingName2', 'TrackingOption2'];
// 300 lines per file (Xero Central). Kept to 299 journal lines so the file,
// header row included, is never over 300 lines.
export const XERO_JOURNAL_MAX_LINES = 299;
export const XERO_JOURNAL_DATE_FORMATS = ['DD MMM YYYY', 'DD/MM/YYYY'];

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// No default Xero account codes are sourced (the default charts are not
// published in a form we could check), so every code starts unset. A marker
// stands in for an unset code inside the shared journal model and becomes an
// empty AccountCode cell.
const UNSET = '\u0001';
// Keys the QuickBooks model leaves null on purpose (they fall back to
// another account inside journalLines): transfers -> bank, advertising and
// fulfillmentFees -> fees, reserve -> clearing.
const FALLBACK_KEYS = ['transfers', 'advertising', 'fulfillmentFees', 'reserve'];
// Xero does not accept bank accounts (and so credit card accounts, which are
// bank-type accounts in Xero) in manual journals (review finding 1; sources in
// FORMATS.md Appendix H). The lines the QuickBooks journal books to the bank,
// the transfers account and the funding card all go to one non-bank
// current-asset "payout clearing" account instead; the bank feed deposit is
// then reconciled against that account in Xero.
const PAYOUT_CLEARING_KEYS = ['bank', 'transfers', 'fundingCard'];
const XERO_DEFAULTS = Object.fromEntries(Object.keys(DEFAULT_ACCOUNTS).map((k) => [k, PAYOUT_CLEARING_KEYS.includes(k) ? UNSET + 'payoutClearing' : FALLBACK_KEYS.includes(k) ? null : UNSET + k]));
// Option keys: the QuickBooks journal keys minus the bank-type ones, plus payoutClearing.
export const XERO_ACCOUNT_KEYS = [...Object.keys(DEFAULT_ACCOUNTS).filter((k) => !PAYOUT_CLEARING_KEYS.includes(k)), 'payoutClearing'];
// QuickBooks books refunds and marketplace sales tax to the sales account by
// default; the Xero journal does the same with the sales code unless set.
const SAME_AS_SALES = ['refunds', 'taxes'];

export const XERO_ACCOUNT_LABELS = {
  payoutClearing: 'payout clearing', sales: 'sales', tips: 'tips', giftCards: 'gift cards sold', refunds: 'refunds', fees: 'fees', taxes: 'sales tax collected by the marketplace',
  adjustmentsIncome: 'other income (adjustments)', adjustmentsExpense: 'other expense (adjustments)', clearing: 'clearing', paymentsSent: 'payments sent',
  fundingCard: 'funding card', transfers: 'transfers to bank', advertising: 'advertising', fulfillmentFees: 'fulfillment fees', reserve: 'reserve',
  taxesPayable: 'sales tax / VAT payable', wages: 'wages', payrollTaxExpense: 'employer payroll tax expense', benefitsExpense: 'employer benefits expense',
  reimbursements: 'reimbursements', payrollTaxesPayable: 'payroll taxes payable', payrollDeductions: 'deductions payable',
};

function xeroDate(iso, fmt) {
  const [y, m, d] = iso.split('-');
  return fmt === 'DD/MM/YYYY' ? `${d}/${m}/${y}` : `${d} ${MONTHS[Number(m) - 1]} ${y}`;
}

export function writeXeroJournal(transactions, options = {}) {
  if (options.accounts !== undefined && (options.accounts === null || typeof options.accounts !== 'object')) fail('BAD_OPTION', 'The accounts option must be an object of Xero account codes.');
  const accounts = {};
  for (const [k, v] of Object.entries(options.accounts || {})) {
    if (!XERO_ACCOUNT_KEYS.includes(k) && !PAYOUT_CLEARING_KEYS.includes(k)) fail('BAD_OPTION', `Unknown account "${k}". Use one of: ${XERO_ACCOUNT_KEYS.join(', ')}.`);
    if (v === null || v === undefined || (typeof v === 'string' && !v.trim())) continue; // empty field: keep the default
    if (PAYOUT_CLEARING_KEYS.includes(k)) fail('BAD_OPTION', `Xero does not accept bank or credit card accounts in a manual journal, so the Xero journal has no "${k}" account. Give the code of a payout clearing account (a current asset account that is not a bank account) as payoutClearing instead.`);
    if (typeof v !== 'string') fail('BAD_OPTION', `The Xero account code for "${k}" must be text, such as 200.`);
    accounts[k] = v.trim();
  }
  const given = Object.entries(accounts); // what the caller typed, before the fallbacks below
  if (accounts.payoutClearing) { for (const k of PAYOUT_CLEARING_KEYS) accounts[k] = accounts.payoutClearing; }
  delete accounts.payoutClearing;
  for (const k of SAME_AS_SALES) if (!accounts[k] && accounts.sales) accounts[k] = accounts.sales;
  if (!accounts.taxesPayable && options.accounts && typeof options.accounts.taxes === 'string' && options.accounts.taxes.trim()) accounts.taxesPayable = options.accounts.taxes.trim();
  if (options.taxRate !== undefined && options.taxRate !== null && typeof options.taxRate !== 'string') fail('BAD_OPTION', 'The taxRate option must be the name of a tax rate as it appears in Xero, such as "Tax Exempt".');
  const taxRate = unicodeText(options.taxRate || '');
  const fmt = options.dateFormat || 'DD MMM YYYY';
  if (!XERO_JOURNAL_DATE_FORMATS.includes(fmt)) fail('BAD_OPTION', `Xero manual journals accept dates as dd mmm yyyy or dd/mm/yyyy. Use one of: ${XERO_JOURNAL_DATE_FORMATS.join(', ')}.`);

  const { warnings, rows, entries, groupBy, payroll } = prepareJournal(transactions, { ...options, accounts }, XERO_DEFAULTS);
  if (options.includeFeesAsSeparateRows) warnings.push('includeFeesAsSeparateRows does not apply to journal entries (fees always get their own line) and was ignored.');

  const missing = new Map(); // key -> number of lines
  const codeOf = (account) => {
    if (account.startsWith(UNSET)) { const k = account.slice(1); missing.set(k, (missing.get(k) || 0) + 1); return ''; }
    return account;
  };
  const journals = entries.map((e) => {
    const narration = truncate(unicodeText(e.what.includes(e.date) ? `${e.what} (${e.no})` : `${e.what} (${e.date}, ${e.no})`), 4000);
    return { e, rows: e.lines.map((l, i) => [
      i === 0 ? csvSafe(narration) : '',
      i === 0 ? xeroDate(e.date, fmt) : '',
      csvSafe(truncate(unicodeText(l.desc), 4000)),
      csvSafe(codeOf(l.account)),
      csvSafe(taxRate),
      formatCents(l.debit - l.credit), // debits positive, credits negative
      '', '', '', '',
    ]) };
  });
  // Each journal must balance: debits (positive) and credits (negative) sum to zero.
  for (const j of journals) {
    const sum = j.e.lines.reduce((s, l) => s + l.debit - l.credit, 0);
    if (sum !== 0) fail('UNBALANCED', `Internal check failed: journal ${j.e.no} does not balance (off by ${formatCents(sum)}). Please report this file.`);
  }
  const render = (list) => writeCSV([XERO_JOURNAL_HEADER, ...list.flatMap((j) => j.rows)]);
  const content = render(journals);

  const cur = entries.length ? entries[0].currency : rows[0].currency;
  const code = (k) => (accounts[k] ? `account ${accounts[k]}` : `the ${XERO_ACCOUNT_LABELS[k]} account`);
  if (rows.some((r) => r.key === NO_PAYOUT_KEY)) warnings.push(`Some transactions are not part of any payout yet; they are booked to ${code('clearing')} until they are paid out.`);
  const offs = rows.filter((r) => r.hasPayoutRow && r.difference !== 0 && r.groupBy === 'payout');
  if (offs.length && payroll) warnings.push(`${offs.length} payroll(s) do not add up to the report's Check Amount total; the difference is booked to the clearing account so each journal still balances. Check those payrolls.`);
  else if (offs.length) warnings.push(`${offs.length} payout(s) do not equal the activity listed with them; the difference is booked to the clearing account so each journal still balances. Check those payouts.`);
  if (rows.some((r) => r.fundingToCard || r.fundingFromCard)) warnings.push(`Some payments were funded by (or paid to) a card or another source that is not recognisably your bank. They are booked to ${code('payoutClearing')} like the deposit; match the card statement line against that account in Xero.`);
  if (rows.some((r) => r.paymentsSent)) warnings.push(`Money you sent to other people is booked to ${code('paymentsSent')}, not deducted from sales.`);
  if (rows.some((r) => r.tipsCollected)) warnings.push(`Tips collected with sales are booked to ${code('tips')}, not to sales, because they are owed to staff.`);
  if (rows.some((r) => r.giftCardSales)) warnings.push(`Gift cards you sold are booked to ${code('giftCards')}, not to sales: the money is owed to the card holder until the card is spent.`);
  // Shown first (review finding 2): without codes the file cannot import.
  let missingWarning = null;
  if (missing.size) {
    const n = [...missing.values()].reduce((a, b) => a + b, 0);
    const names = [...missing.keys()].map((k) => XERO_ACCOUNT_LABELS[k] || k);
    missingWarning = `WARNING: ${n} line(s) have no account code, because no code was given for: ${names.join(', ')}. Xero needs the account code (for example 200), not the account name, on every line, so this file will not import yet. Enter the codes from your Xero chart of accounts in the options before downloading, or fill the AccountCode column yourself.`;
  }
  const named = given.filter(([, v]) => /[\s:]/.test(v) || v.length > 10);
  if (named.length) warnings.push(`WARNING: ${named.map(([k, v]) => `"${v}" (${XERO_ACCOUNT_LABELS[k] || k})`).join(', ')} look${named.length === 1 ? 's' : ''} like an account name, not a code. Xero's manual journal import needs the account code (for example 200).`);
  warnings.push('Every account code in this file must already exist in your Xero chart of accounts. Xero does not accept bank or credit card accounts (or a clearing account set up as a bank account) in a manual journal, so the deposit goes to the payout clearing account: use a current asset account for it, then reconcile the deposit in your bank feed against that account in Xero.');
  if (taxRate) warnings.push(`Every line has the tax rate "${taxRate}". It must match the name of a tax rate in your Xero tax settings exactly.`);
  // A non-zero rate on a Tax Exclusive journal adds tax on top of every line,
  // the clearing and fee lines included (Xero Central; review finding 3).
  const pct = /(\d+(?:[.,]\d+)?)\s*%/.exec(taxRate);
  if (pct && Number(pct[1].replace(',', '.')) > 0) warnings.push(`WARNING: the tax rate "${taxRate}" is not a zero rate, and it is put on every line, including the fee, clearing and deposit lines. On a Tax Exclusive journal Xero adds that tax on top of each line, which changes the amounts booked. This journal is written for a zero-rate or exempt tax rate; use one, or set the tax on the sales lines by hand in Xero.`);
  else warnings.push('The TaxRate column is empty. Xero imports the journals without a tax rate, but each line needs one before you can post the journal. To fill every line, enter the name of your no-tax rate exactly as it appears in your Xero tax settings in the tax rate option.');
  warnings.push(`Xero imports manual journals in your organisation's base currency only. This file is in ${cur}; import it only if that is your Xero base currency.`);
  warnings.push(`Dates are written as ${fmt === 'DD/MM/YYYY' ? 'dd/mm/yyyy' : 'dd mmm yyyy (for example 05 Mar 2026)'}, one of the two formats Xero accepts for manual journals.`);
  warnings.push('The import template has no column for "Show journal on cash basis reports". If you report on a cash basis, open each draft journal in Xero and tick that box before posting, or the journal will not appear on cash basis reports.');

  const from = rows[0].date;
  const to = rows[rows.length - 1].date;
  const res = { filename: `${slug(options.filenameBase || options.sourceId || 'payouts')}-xero-manual-journal-${groupBy}-${from}-to-${to}.csv`, mime: 'text/csv', content, warnings };
  const lineCount = journals.reduce((s, j) => s + j.rows.length, 0);
  if (lineCount > XERO_JOURNAL_MAX_LINES) {
    // Never split a journal across files.
    const parts = [];
    let cur2 = [];
    let n = 0;
    for (const j of journals) {
      if (n + j.rows.length > XERO_JOURNAL_MAX_LINES && cur2.length) { parts.push(render(cur2)); cur2 = []; n = 0; }
      cur2.push(j); n += j.rows.length;
    }
    if (cur2.length) parts.push(render(cur2));
    if (parts.length > 1) res.parts = parts.map((c, i) => ({ filename: res.filename.replace(/\.csv$/, `-part${i + 1}of${parts.length}.csv`), content: c }));
    const big = journals.filter((j) => j.rows.length > XERO_JOURNAL_MAX_LINES);
    if (big.length) {
      const one = big.length === 1;
      const what = one ? `journal ${big[0].e.no} has ${big[0].rows.length} lines plus the header row` : `${big.length} journals have more than ${XERO_JOURNAL_MAX_LINES} lines each plus the header row`;
      warnings.push(`WARNING: ${what}, more than the 300 lines Xero imports from one template file (we count the header row, as it is not confirmed whether Xero does). A journal is never split across files, so Xero will refuse ${one ? 'that file' : 'those files'}. Enter ${one ? 'that journal' : 'those journals'} by hand from the spreadsheet CSV, or combine lines.`);
    }
    if (parts.length > 1) warnings.push(`Xero imports up to 300 lines per manual journal file, so the journals are also provided as ${parts.length} files of at most ${XERO_JOURNAL_MAX_LINES} lines plus the header${big.length ? ` (except the ${big.length === 1 ? 'file holding the oversized journal' : 'files holding the oversized journals'} above)` : ''}. Import them one at a time.`);
  }
  if (missingWarning) warnings.unshift(missingWarning);
  res.missingCodes = [...missing.keys()];
  return res;
}
