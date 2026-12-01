// Books import engine: payment-app and marketplace CSV exports in,
// accounting-software import files out. Plain ES module, zero dependencies,
// runs unchanged in browsers and Node 20+. No network access.
import { EngineError, fail } from './src/errors.js';
import { parseCSV, writeCSV } from './src/csv.js';
import { SOURCES, TARGETS } from './src/catalog.js';
import * as venmo from './src/sources/venmo.js';
import * as cashapp from './src/sources/cashapp.js';
import * as paypal from './src/sources/paypal.js';
import * as stripe from './src/sources/stripe.js';
import * as etsy from './src/sources/etsy.js';
import * as airbnb from './src/sources/airbnb.js';
import * as gumroad from './src/sources/gumroad.js';
import * as generic from './src/sources/generic.js';
import * as square from './src/sources/square.js';
import * as shopify from './src/sources/shopify.js';
import * as wise from './src/sources/wise.js';
import * as mt940 from './src/sources/mt940.js';
import * as camt from './src/sources/camt.js';
import * as amazon from './src/sources/amazon.js';
import * as ebay from './src/sources/ebay.js';
import * as gusto from './src/sources/gusto.js';
import * as walmart from './src/sources/walmart.js';
import { writeOfx } from './src/targets/ofx.js';
import { writeQboCsv, writeXeroCsv } from './src/targets/csvbank.js';
import { writeSpreadsheetCsv } from './src/targets/spreadsheet.js';
import { writeJournal, isPayroll } from './src/targets/journal.js';
import { writeXeroJournal } from './src/targets/xerojournal.js';
import { summarizePayouts as summarize } from './src/payouts.js';
import { normalizeTxns } from './src/targets/common.js';
import { checkParseOptions } from './src/locale.js';
import { parseMoney, setRoundingReporter } from './src/money.js';
import { parseDate } from './src/dates.js';
import { norm, finishMeta } from './src/util.js';

export { SOURCES, TARGETS, EngineError, parseCSV, writeCSV };

const PARSERS = {
  venmo: { detect: (rows) => venmo.detect(rows), parse: venmo.parse },
  cashapp: { detect: (rows) => cashapp.detect(rows), parse: cashapp.parse },
  paypal: { detect: (rows) => paypal.detect(rows), parse: paypal.parse },
  'stripe-balance': { detect: (rows) => stripe.detect(rows, 'stripe-balance'), parse: stripe.parse },
  'stripe-payouts': { detect: (rows) => stripe.detect(rows, 'stripe-payouts'), parse: stripe.parse },
  etsy: { detect: (rows) => etsy.detect(rows), parse: etsy.parse },
  airbnb: { detect: (rows) => airbnb.detect(rows), parse: airbnb.parse },
  gumroad: { detect: (rows) => gumroad.detect(rows), parse: gumroad.parse },
  square: { detect: (rows) => square.detect(rows), parse: square.parse },
  'shopify-transactions': { detect: (rows) => shopify.detect(rows, 'shopify-transactions'), parse: shopify.parseTransactionsFile },
  'shopify-payouts': { detect: (rows) => shopify.detect(rows, 'shopify-payouts'), parse: shopify.parsePayoutsFile },
  wise: { detect: (rows) => wise.detect(rows), parse: wise.parse },
  'amazon-settlement': { detect: (rows) => amazon.detect(rows), parse: amazon.parse },
  ebay: { detect: (rows) => ebay.detect(rows), parse: ebay.parse },
  'gusto-payroll': { detect: (rows) => gusto.detect(rows), parse: gusto.parse },
  'walmart-recon': { detect: (rows) => walmart.detect(rows), parse: walmart.parse },
  'generic-bank': { detect: (rows) => generic.detect(rows), parse: generic.parse },
};

// Bank statement files that are not CSV (MT940 text, camt.053 XML). They
// are recognised from the text itself before any CSV reading.
const TEXT_PARSERS = {
  mt940: { parse: mt940.parse },
  camt053: { parse: camt.parse },
  camt052: { parse: camt.parse052 },
  camt054: { parse: camt.parse054 },
};

const STATEMENT_NAMES = { mt940: ['an MT940 bank statement', 'MT940'], camt053: ['a camt.053 bank statement', 'camt.053'], camt052: ['a camt.052 account report', 'camt.052'], camt054: ['a camt.054 debit or credit notification', 'camt.054'] };

const MT940_REASON = 'Found MT940 statement fields (:20:, :25:, :60F:, :61:, :62F:).';

// { sourceId, reason } for a statement file, { refuse } for a related file
// we do not convert, or null for anything else.
function statementSniff(text) {
  const m = mt940.sniff(text);
  if (m && m.kind === 'mt940-bad') return { refuse: m.reason };
  if (m) return m.kind === 'mt940' ? { sourceId: 'mt940', reason: MT940_REASON } : { refuse: 'This is an MT942 interim (intraday) report, not an MT940 statement. MT942 has no opening and closing balances, so it cannot be checked. Download the MT940 statement (end of day) from your bank instead.' };
  const c = camt.sniff(text);
  if (!c) return null;
  if (c.kind === 'camt053') return { sourceId: 'camt053', reason: `Found an ISO 20022 bank statement (${c.version}).` };
  if (c.kind === 'camt052' || c.kind === 'camt054') return { sourceId: c.kind, reason: camt.KIND_REASON[c.kind](c.version) };
  return { refuse: camt.refusal(c) };
}

const MAX_BYTES = 50 * 1024 * 1024;

// Reject things that are clearly not a CSV, with a message a person can act on.
function sniffNonCsv(text) {
  if (typeof text !== 'string') return 'The file could not be read as text. Please upload the .csv file exactly as it was downloaded.';
  const head = text.slice(0, 512);
  if (!text.trim()) return 'This file is empty. Please upload the CSV file exactly as you downloaded it.';
  if (head.startsWith('%PDF')) return 'This is a PDF statement. Please download the CSV version of your activity instead (PDF statements cannot be converted reliably).';
  if (head.startsWith('PK')) return 'This looks like an Excel (.xlsx) or zip file. Open it in Excel or Google Sheets and save or download it as CSV, then upload the CSV.';
  if (/^\s*OFXHEADER:|^\s*<\?xml[^>]*\?>\s*<\?OFX|^\s*<OFX>/i.test(head)) return 'This file is already an OFX/QFX/QBO file, which accounting software can import directly.';
  if (/^\s*!(Type|Account|Option)/i.test(head)) return 'This is a QIF file, not a CSV. Please download a CSV export instead.';
  if (/^\s*<(!doctype|html)/i.test(head)) return 'This is a web page, not a CSV export. Save the download link target, or use the export button in the app.';
  if (head.includes('\u0000')) return 'This file is not plain text (it may be a spreadsheet or a UTF-16 file). Save it as "CSV UTF-8" and try again.';
  if (text.length > MAX_BYTES) return 'This file is larger than 50 MB. Please export a shorter date range.';
  return null;
}

function rowsOf(text, options = {}) {
  const bad = sniffNonCsv(text);
  if (bad) fail('NOT_CSV', bad);
  return parseCSV(text, { delimiter: options.delimiter });
}

// Exports from supported platforms that are not money movements (Square item
// sales, Shopify orders and products): a plain "wrong export" message instead
// of a bank-CSV guess.
function wrongExportReason(rows) {
  for (const f of [square.wrongExport, shopify.wrongExport, amazon.wrongExport, ebay.wrongExport, gusto.wrongExport, walmart.wrongExport]) {
    let r = null;
    try { r = f(rows); } catch { r = null; }
    if (r) return r;
  }
  return null;
}

export function detectSource(text) {
  try { return detectImpl(text); } catch (e) { return { sourceId: null, confidence: 0, reason: internal(e).message }; }
}

function detectImpl(text) {
  const bad = sniffNonCsv(text);
  if (bad) return { sourceId: null, confidence: 0, reason: bad };
  const st = statementSniff(text);
  if (st) return st.sourceId ? { sourceId: st.sourceId, confidence: 0.98, reason: st.reason } : { sourceId: null, confidence: 0, reason: st.refuse };
  let rows;
  try {
    rows = parseCSV(text.slice(0, 200000), { maxRows: 60 });
  } catch (e) {
    return { sourceId: null, confidence: 0, reason: e instanceof EngineError ? e.message : 'The file could not be read as CSV.' };
  }
  const wrong = wrongExportReason(rows);
  if (wrong) return { sourceId: null, confidence: 0, reason: wrong };
  let best = { sourceId: null, confidence: 0, reason: '' };
  for (const [id, p] of Object.entries(PARSERS)) {
    let r;
    try { r = p.detect(rows); } catch { r = { score: 0 }; }
    if (r.score > best.confidence) best = { sourceId: id, confidence: r.score, reason: r.reason || '' };
  }
  if (!best.sourceId || best.confidence < 0.3) {
    return { sourceId: null, confidence: best.confidence, reason: best.reason || "We couldn't recognize this file. It needs a header row with at least a date column and an amount column. If it came from Venmo, Cash App, PayPal, Stripe, Square, Shopify, Wise, Etsy, Airbnb, Gumroad, Amazon or eBay, make sure you uploaded the original download." };
  }
  if (best.confidence < 0.5 && best.reason) best.reason += ' Check the preview before converting.';
  return best;
}

// Sources whose id identifies exactly one source row. Gumroad is left out on
// purpose: one purchase id appears on its sale and on every partial refund,
// and two identical partial refunds are real money.
const ROW_UNIQUE_IDS = new Set(['venmo', 'cashapp', 'paypal', 'stripe-balance', 'stripe-payouts', 'etsy', 'airbnb']);

// A header row holds words only. A cell that reads as a date or an amount in
// any of the shapes the reader accepts makes the row a data row. Before
// 2026-11-26 this check read cells as US dates and dot-decimal amounts only,
// so "15.10.2026;KARTE;-2,94 €" looked like a header (day above 12, comma
// amount) and a second identical row was dropped as a repeated header, while
// the same rows on 05.10 were kept.
function valueCell(t) {
  for (const dec of ['.', ',']) {
    const m = parseMoney(t, dec);
    if (m !== null && !Number.isNaN(m)) return true;
  }
  return !!(parseDate(t) || parseDate(t, 'dmy'));
}

function headerLike(row) {
  let filled = 0;
  for (const v of row) {
    const t = v.trim();
    if (!t) continue;
    filled++;
    if (valueCell(t)) return false;
  }
  return filled >= 3;
}

// Several exports pasted into one file repeat the header row. Drop every
// exact repeat of an earlier header-like row. Since 2026-11-26 headerLike
// never matches a row the reader could book (every booked row has a cell
// that reads as a date), so only text rows are dropped and identical data
// rows are all kept. The R7-N3 "exact copy of an earlier row" note is gone
// with it: no data row is left out here any more, and a header with a date
// in a cell ("Saldo am 31.10.2026") gets the header note.
const HEADER_NOTE = (n) => `The column header row appears ${n} times, so this file looks like several exports pasted together. The extra header rows were ignored.`;
// Added to the header note when the bank reader also names exact-copy rows.
const HEADER_ALSO = ' The column header row also repeats, which usually means an export was pasted in twice, so check the copies first.';
const ROUNDED_ALSO = ' Some amounts have more than two decimals and were rounded to cents, and that rounding can also make the balance miss on some steps.';
// A balance column's name (site/static/convert-core.js BAL_HEAD, copied).
const BAL_WORD = /(^|[^a-z])(running\s*)?bal(ance)?\.?($|[^a-z])|saldo|solde|kontostand/i;
const COPY_NOTE = /^(Row \d+ \(.*\) is an exact copy of an earlier row|\d+ rows are exact copies of earlier rows) in every column/;

function dropRepeatedHeaders(rows, warnings, meta = {}, found = null) {
  const seen = new Map();
  const out = [];
  let repeats = 0;
  let mark = false;
  for (const r of rows) {
    if (headerLike(r)) {
      const k = r.map(norm).join('\u0001');
      if (seen.has(k)) { repeats++; seen.get(k).times++; mark = true; continue; }
      seen.set(k, { row: r, times: 1 });
    }
    // The first row kept after a dropped repeat starts a pasted block (the
    // bank reader's dated "Total" footer rule needs block ends).
    if (mark) { Object.defineProperty(r, '_blockStart', { value: true }); mark = false; }
    out.push(r);
  }
  if (repeats) {
    warnings.push(HEADER_NOTE(repeats + 1));
    meta.headerRepeats = repeats;
    if (found) { found.note = warnings[warnings.length - 1]; found.repeated = [...seen.values()].filter((x) => x.times > 1); }
  }
  return out;
}

// The header note names what really repeats (evening 2026-11-26). It said
// "The column header row appears N times" also when a title line with three
// or more text cells is what repeats, and N counted the title copies too.
// Once the reader has named its date column, the row holding that name is
// the column header row; any other repeated row is a line without a date or
// an amount. Only the words change: the same rows are dropped and
// meta.headerRepeats (which the gate reads) is unchanged.
function headerNoteFor(found, mapping) {
  const dateName = mapping && typeof mapping.date === 'string' ? norm(mapping.date) : '';
  if (!dateName || !found.repeated.length) return null;
  // Morning 2026-11-27: the header row holds every column name the reader
  // mapped, not only the date name, so a title line "Date,Printed,Statement"
  // is not called the column header row.
  const names = [...new Set(Object.values(mapping).filter((v) => typeof v === 'string' && v.trim()).map(norm))];
  const isHeader = (x) => { const cells = new Set(x.row.map(norm)); return names.every((n) => cells.has(n)); };
  const head = found.repeated.filter(isHeader);
  const other = found.repeated.filter((x) => !isHeader(x));
  if (!other.length) return null;
  const show = (x) => { const t = x.row.map((v) => String(v).trim()).filter(Boolean).join(', '); return t.length > 60 ? `${t.slice(0, 57)}...` : t; };
  const most = Math.max(...other.map((x) => x.times));
  const lines = other.length === 1
    ? `the line "${show(other[0])}" appears ${most} times`
    : `${other.length} lines without a date or an amount repeat (the first is "${show(other[0])}", up to ${most} times)`;
  if (head.length) {
    const h = Math.max(...head.map((x) => x.times));
    return `The column header row appears ${h} times and ${lines}, so this file looks like several exports pasted together. The extra header and title lines were ignored.`;
  }
  if (other.length === 1) return `The line "${show(other[0])}", which holds no date or amount, appears ${most} times. The extra title lines were ignored.`;
  return `${lines.charAt(0).toUpperCase()}${lines.slice(1)}. The extra title lines were ignored.`;
}

// A row is dropped only when the source guarantees row-unique ids and the
// entire source row (every cell) is identical to an earlier row with the same
// id: that only happens when exports are pasted together.
function dropRepeatedTransactions(txns, warnings) {
  const seen = new Map();
  const out = [];
  let dropped = 0;
  let droppedCents = 0;
  let clashes = 0;
  // Rows without an id cannot be told apart from a real second payment of
  // the same amount, so they are always kept; exact copies are counted so
  // the note never claims the whole file was de-duplicated.
  const noId = new Set();
  let noIdRepeats = 0;
  let noIdCents = 0;
  for (const t of txns) {
    if (!t.id) {
      const sig = JSON.stringify(t.raw) + '|' + t.date + '|' + Math.round(t.amount * 100);
      if (noId.has(sig)) { noIdRepeats++; noIdCents += Math.round(t.amount * 100); } else noId.add(sig);
      out.push(t);
      continue;
    }
    const sig = JSON.stringify(t.raw) + '|' + t.date + '|' + Math.round(t.amount * 100);
    const prev = seen.get(t.id);
    if (prev === undefined) { seen.set(t.id, sig); out.push(t); continue; }
    if (prev === sig) { dropped++; droppedCents += Math.round(t.amount * 100); continue; }
    clashes++;
    out.push(t);
  }
  if (dropped) warnings.push(`Removed ${dropped} duplicate transaction(s) totalling ${(droppedCents / 100).toFixed(2)}: each is an exact copy of an earlier row with the same transaction id, which happens when overlapping exports are combined. Each of those transactions is now included once.`);
  if (noIdRepeats) warnings.push(`${noIdRepeats} row(s) without a transaction id, totalling ${(noIdCents / 100).toFixed(2)}, are exact copies of earlier rows. They were kept, because two identical payments on the same day can be real${dropped ? ', but this file also repeats rows that have ids, so it probably joins overlapping exports: remove the repeated rows or export one period without overlap' : ''}.`);
  if (clashes) warnings.push(`${clashes} transaction(s) share an id with a different row. Both were kept; please check them in the preview.`);
  return out;
}

function internal(e) {
  if (e instanceof EngineError) return e;
  return new EngineError('INTERNAL', 'Something unexpected went wrong while handling this file. Nothing was saved or sent anywhere. Please try again; if it keeps happening, the file may use a layout we do not support yet.', { cause: String((e && e.message) || e) });
}

function guarded(fn) {
  return (...args) => { try { return fn(...args); } catch (e) { throw internal(e); } };
}

function parseImpl(sourceId, text, options = {}) {
  let id = sourceId;
  const warnings = [];
  const bad = sniffNonCsv(text);
  if (bad) fail('NOT_CSV', bad);
  if (options === null || typeof options !== 'object') fail('BAD_OPTION', 'Options must be an object.');
  checkParseOptions(options);
  if (sourceId !== undefined && sourceId !== null && typeof sourceId !== 'string') fail('UNKNOWN_SOURCE', 'The source must be one of the source ids, or "auto".');
  if (!id || id === 'auto') {
    const d = detectSource(text);
    if (!d.sourceId) fail('UNRECOGNIZED', d.reason);
    id = d.sourceId;
  }
  if (Object.prototype.hasOwnProperty.call(TEXT_PARSERS, id)) return parseStatementFile(id, text, options, warnings);
  const p = Object.prototype.hasOwnProperty.call(PARSERS, id) ? PARSERS[id] : null;
  if (!p) fail('UNKNOWN_SOURCE', `Unknown source "${sourceId}". Choose one of: ${[...Object.keys(PARSERS), ...Object.keys(TEXT_PARSERS)].join(', ')}.`);
  const st = statementSniff(text);
  if (st) fail('WRONG_SOURCE', st.sourceId ? `This is ${STATEMENT_NAMES[st.sourceId][0]}, not a CSV export. Choose ${STATEMENT_NAMES[st.sourceId][1]} as the file type.` : st.refuse);
  const raw = rowsOf(text, options);
  if (id === 'generic-bank') {
    const wrong = wrongExportReason(raw.slice(0, 60));
    if (wrong) fail('WRONG_SOURCE', wrong);
  }
  const ctx = { meta: {}, delimiter: raw.delimiter };
  // A Gusto payroll journal repeats its header once per pay schedule on purpose.
  // Row numbers for notes, counted before any row is dropped.
  raw.forEach((r, i) => { Object.defineProperty(r, '_rowNo', { value: i + 1 }); });
  const found = {};
  const rows = id === 'gusto-payroll' ? raw : dropRepeatedHeaders(raw, warnings, ctx.meta, found);
  const popts = { ...options, _ctx: ctx };
  const rounded = new Map();
  setRoundingReporter((orig, cents) => { if (!rounded.has(orig)) rounded.set(orig, cents); });
  let res;
  try { res = p.parse(rows, popts, warnings); } finally { setRoundingReporter(null); }
  // R7-N2 (evening 2026-11-26, the note only): amounts rounded to cents
  // make a balance column kept to three decimals miss on some steps, which is
  // not a sign of missing rows. The reader's balance note says so when an
  // amount (not a balance cell) was rounded. The gate is unchanged.
  const mp = (res.meta && res.meta.mapping) || {};
  const moneyNames = ['amount', 'debit', 'credit'].map((k) => mp[k]).filter((x) => typeof x === 'string' && x);
  let amountRounded = false;
  for (const [orig, cents] of rounded) {
    const t = res.transactions.find((x) => Object.values(x.raw || {}).some((v) => String(v).trim() === orig));
    if (!t) continue; // value from a skipped or non-money column
    const isAmount = moneyNames.some((n) => t.raw && String(t.raw[n] ?? '').trim() === orig);
    if (isAmount) amountRounded = true;
    // Morning 2026-11-27: a balance (or other) cell is not called "the
    // amount". The note says what the cell is by its role, never by the
    // quoted column name: convert-core.js balanceOffSteps skips a balance
    // column that any note names in quotes (it takes that as the reader's own
    // check), so quoting it here would change the pay gate.
    const col = isAmount ? '' : Object.keys(t.raw || {}).find((k) => String(t.raw[k]).trim() === orig);
    const role = isAmount || col === undefined ? 'amount'
      : (col === mp.balance || BAL_WORD.test(String(col))) ? 'balance'
      : col === mp.fee ? 'fee' : 'value';
    warnings.push(`The row dated ${t.date} (${t.description || 'no description'}) has the ${role} "${orig}", which has more than two decimals; we used ${(cents / 100).toFixed(2)}. Check that row.`);
  }
  if (amountRounded) {
    for (const list of new Set([warnings, res.warnings])) {
      const i = list.findIndex((w) => /^The ".*" column does not move by the amount on \d+ of \d+ step\(s\) from row to row\./.test(w));
      if (i >= 0 && !list[i].endsWith(ROUNDED_ALSO)) list[i] += ROUNDED_ALSO;
    }
  }
  Object.assign(res.meta, ctx.meta);
  if (found.note) {
    const better = headerNoteFor(found, res.meta.mapping);
    if (better) for (const list of new Set([warnings, res.warnings])) { const i = list.indexOf(found.note); if (i >= 0) list[i] = better; }
  }
  for (const list of new Set([warnings, res.warnings])) {
    if (!list.some((w) => COPY_NOTE.test(w))) continue;
    const i = list.findIndex((w) => /^The column header row appears \d+ times/.test(w) && !w.endsWith(HEADER_ALSO));
    if (i >= 0) list[i] += HEADER_ALSO;
  }
  let transactions = res.transactions;
  if (ROW_UNIQUE_IDS.has(id)) transactions = dropRepeatedTransactions(transactions, warnings);
  if (!transactions.length) warnings.push('No transactions were found in this file. Check that you exported the right date range and the right report.');
  res.meta.sourceId = id;
  if (transactions.length !== res.transactions.length) {
    res.meta.duplicatesRemoved = res.transactions.length - transactions.length;
    Object.assign(res.meta, finishMeta(transactions, res.meta.rowsRead, res.meta.rowsSkipped + res.meta.duplicatesRemoved, {}), { sourceId: id, duplicatesRemoved: res.meta.duplicatesRemoved });
  }
  return { transactions, warnings: dedupe(res.warnings), meta: res.meta };
}

function parseStatementFile(id, text, options, warnings) {
  const res = TEXT_PARSERS[id].parse(text, options, warnings);
  res.meta.sourceId = id;
  if (!res.transactions.length) warnings.push('No transactions were found in this file. Check that you exported the right date range and the right account.');
  return { transactions: res.transactions, warnings: dedupe(warnings), meta: res.meta };
}

function dedupe(arr) {
  return [...new Set(arr)];
}

function writeImpl(targetId, transactions, options = {}) {
  if (options === null || typeof options !== 'object') fail('BAD_OPTION', 'Options must be an object.');
  let res;
  // A payroll report is not a bank statement: refused for every bank file.
  if (['qbo', 'qfx', 'ofx', 'qbo-csv-3', 'qbo-csv-4', 'xero-csv'].includes(targetId) && Array.isArray(transactions) && isPayroll(transactions, options)) {
    fail('NOT_SUPPORTED', 'Bank files (.qbo, .qfx, .ofx, QuickBooks Online bank CSV, Xero bank CSV) are not available for a Gusto payroll report: it is not a bank statement, and importing wages and taxes into a bank account would put them in the wrong place. Choose the QuickBooks journal entry, the Xero manual journal or the spreadsheet CSV instead.');
  }
  // camt.052 and camt.054 (2026-11-09): spreadsheet CSV only. Both repeat
  // bookings that are also on the account statement, and neither gives a
  // closing balance a bank register can trust (FORMATS.md, camt.052 and camt.054).
  const interim = interimSource(transactions, options);
  if (interim && targetId !== 'spreadsheet-csv' && TARGETS.some((t) => t.id === targetId)) {
    fail('NOT_SUPPORTED', interim === 'camt052'
      ? 'Only the spreadsheet CSV is available for a camt.052 account report. An intraday report shows bookings that come again in the end-of-day camt.053 statement, so a bank file or journal built from it would count them twice once the statement is imported, and pending entries can still change. Convert the camt.053 statement for your books, or choose the spreadsheet CSV to look at the report.'
      : 'Only the spreadsheet CSV is available for a camt.054 notification. Its bookings are also on your account statement, often as one batch line, so a bank file or journal built from it would count them twice, and it has no balance to check. Use the spreadsheet CSV to match payments to invoices, and import the camt.053 or MT940 statement into your bank account.');
  }
  switch (targetId) {
    case 'qbo':
    case 'qfx':
    case 'ofx':
      res = writeOfx(targetId, transactions, options); break;
    case 'qbo-csv-3':
    case 'qbo-csv-4':
      res = writeQboCsv(targetId, transactions, options); break;
    case 'xero-csv':
      res = writeXeroCsv(transactions, options); break;
    case 'spreadsheet-csv':
      res = writeSpreadsheetCsv(transactions, options); break;
    case 'qbo-journal':
      res = writeJournal(transactions, options); break;
    case 'xero-journal':
      res = writeXeroJournal(transactions, options); break;
    default:
      fail('UNKNOWN_TARGET', `Unknown output format "${String(targetId)}". Choose one of: ${TARGETS.map((t) => t.id).join(', ')}.`);
  }
  // Amazon settlements in a bank-style file: the lines describe the Amazon
  // balance, not the bank (review finding 5). Not for the spreadsheet,
  // which is not imported anywhere.
  const bankStyle = targetId !== 'qbo-journal' && targetId !== 'xero-journal' && targetId !== 'spreadsheet-csv';
  if (bankStyle && isWalmartRecon(transactions, options)) {
    res.warnings.unshift('Import this file into a separate Walmart clearing account (a bank or other current asset account named for example "Walmart"), not your checking account. It lists the payout\'s sales, commission, labels and tax, and its last line moves the payout out to your bank, where it matches the deposit in your bank feed. Imported into checking, every sale and fee would land in the bank register and the payout would be counted twice.');
  } else if (bankStyle && isEbayReport(transactions, options)) {
    res.warnings.unshift('Import this file into a separate eBay clearing account (a bank or other current asset account named for example "eBay"), not your checking account. It lists each payout\'s sales, fees, refunds and holds, and each payout\'s last line moves the money out to your bank, where it matches the deposit in your bank feed. Imported into checking, every sale and fee would land in the bank register and each payout would be counted twice.');
  } else if (bankStyle && isAmazonSettlement(transactions, options)) {
    res.warnings.unshift('Import this file into a separate Amazon clearing account (a bank or other current asset account named for example "Amazon"), not your checking account. It lists the settlement\'s sales, fees, tax and reserve, and its last line moves the deposit out to your bank, where it matches the deposit in your bank feed. Imported into checking, every sale and fee would land in the bank register and the deposit would be counted twice.');
  }
  res.warnings = dedupe(res.warnings);
  return res;
}

function interimSource(transactions, options) {
  if (options.sourceId === 'camt052' || options.sourceId === 'camt054') return options.sourceId;
  if (!Array.isArray(transactions)) return null;
  for (const t of transactions) {
    if (!t || !t.raw || typeof t.raw !== 'object') continue;
    if (Object.prototype.hasOwnProperty.call(t.raw, 'camt.052 entry')) return 'camt052';
    if (Object.prototype.hasOwnProperty.call(t.raw, 'camt.054 entry')) return 'camt054';
  }
  return null;
}

function isWalmartRecon(transactions, options) {
  if (options.sourceId === 'walmart-recon') return true;
  if (options.sourceId) return false;
  return Array.isArray(transactions) && transactions.some((t) => t && t.raw && typeof t.raw === 'object' && Object.prototype.hasOwnProperty.call(t.raw, 'Walmart recon'));
}

function isEbayReport(transactions, options) {
  if (options.sourceId === 'ebay') return true;
  if (options.sourceId) return false;
  return Array.isArray(transactions) && transactions.some((t) => t && t.journalLine && typeof t.id === 'string' && t.raw && typeof t.raw === 'object' && Object.prototype.hasOwnProperty.call(t.raw, 'Payout ID') && /^eBay payout /.test(String(t.description)));
}

function isAmazonSettlement(transactions, options) {
  if (options.sourceId === 'amazon-settlement') return true;
  return Array.isArray(transactions) && transactions.some((t) => t && t.journalLine && t.raw && typeof t.raw === 'object' && Object.prototype.hasOwnProperty.call(t.raw, 'settlement-id'));
}

export const parse = guarded(parseImpl);
export const write = guarded(writeImpl);

export const summarizePayouts = guarded((transactions, options = {}) => {
  if (options === null || typeof options !== 'object') fail('BAD_OPTION', 'Options must be an object.');
  return summarize(normalizeTxns(transactions), options);
});

// Convenience: parse then write in one call.
export const convert = guarded((sourceId, text, targetId, options = {}) => {
  const parsed = parseImpl(sourceId, text, options);
  const out = writeImpl(targetId, parsed.transactions, { sourceId: parsed.meta.sourceId, ...options });
  return { ...out, warnings: dedupe([...parsed.warnings, ...out.warnings]), meta: parsed.meta };
});
