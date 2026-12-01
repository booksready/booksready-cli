// Wise balance statement CSV (Wise > a currency balance > Statements and
// reports > CSV). One file per currency balance, newest first. Header names
// with spaces are quoted. Three layouts are known (FORMATS.md, Wise):
//   A: "TransferWise ID",Date,Amount,Currency,Description,"Payment Reference",
//      "Running Balance","Exchange From","Exchange To","Exchange Rate",
//      "Payer Name","Payee Name","Payee Account Number",Merchant,
//      "Card Last Four Digits","Card Holder Full Name",Attachment,Note,
//      "Total fees"
//   B: A + "Exchange To Amount"
//   C: B + "Date Time" after Date + "Transaction Type",
//      "Transaction Details Type" at the end
// Date DD-MM-YYYY. Amount is signed and is what moved the balance. A fee can
// be its own row ("... Charges for: TRANSFER-...") while the main row's
// "Total fees" shows the same fee, so Total fees is never subtracted again:
// Amount is used as written and Running Balance checks the result.
import { fail } from '../errors.js';
import { parseMoney, formatCents } from '../money.js';
import { parseDate } from '../dates.js';
import { resolveDateOrder } from '../locale.js';
import { columnMap, pick, cell, cleanText, rawObject, makeTxn, finishMeta, sortByDate, findHeaderRow } from '../util.js';

const ID_COL = ['TransferWise ID', 'Wise ID'];

function headerIndex(rows) {
  for (const id of ID_COL) {
    const h = findHeaderRow(rows, [id, 'Date', 'Amount', 'Currency', 'Description', 'Running Balance'], 5);
    if (h >= 0) return h;
  }
  return -1;
}

export function detect(rows) {
  const h = headerIndex(rows);
  if (h < 0) return { score: 0 };
  return { score: 0.97, reason: 'Found Wise statement columns (TransferWise ID, Running Balance, Exchange From, Exchange To).' };
}

const num = (v) => {
  const m = parseMoney(v, '.');
  return m === null || Number.isNaN(m) ? null : m;
};

function mapType(id, description, amount) {
  if (/charges? for:/i.test(description) || /^fee-/i.test(id)) return 'fee';
  if (/^BALANCE-/i.test(id) || /^converted /i.test(description)) return 'other'; // currency conversion between your own balances
  if (/^CARD-/i.test(id)) return amount < 0 ? 'payment' : 'refund';
  return amount === 0 ? 'other' : 'payment';
}

export function parse(rows, options = {}, warnings = []) {
  const h = headerIndex(rows);
  if (h < 0) fail('WRONG_SOURCE', "This doesn't look like a Wise statement: we couldn't find the \"TransferWise ID\" and \"Running Balance\" columns. In Wise open the currency balance, choose Statements, and download the statement as CSV.");
  const header = rows[h];
  const map = columnMap(header);
  const c = {
    id: pick(map, ...ID_COL), date: pick(map, 'Date'), amount: pick(map, 'Amount'), currency: pick(map, 'Currency'),
    description: pick(map, 'Description'), reference: pick(map, 'Payment Reference'), balance: pick(map, 'Running Balance'),
    payer: pick(map, 'Payer Name'), payee: pick(map, 'Payee Name'), merchant: pick(map, 'Merchant'), note: pick(map, 'Note'),
  };
  const data = rows.slice(h + 1).filter((r) => !r.every((v) => v.trim() === ''));
  // Wise writes DD-MM-YYYY (dashes) or YYYY-MM-DD; both are read as such.
  // Slash dates only appear in files re-saved in a spreadsheet, whose order
  // depends on the spreadsheet, so those are checked.
  const native = (v) => /^\d{1,2}-\d{1,2}-\d{4}$/.test(v.trim()) || /^\d{4}-\d{2}-\d{2}/.test(v.trim());
  const reSaved = data.map((r) => cell(r, c.date)).filter((v) => v && !native(v));
  const dOrder = reSaved.length ? resolveDateOrder(reSaved, options, warnings, 'this Wise file', { order: 'dmy', reason: 'Wise writes day/month/year' }) : 'dmy';
  // A blank Currency cell takes the file's own currency (each Wise statement
  // is one balance); only with no currency anywhere is a default used, and
  // either way a warning says so.
  const curCounts = new Map();
  for (const r of data) { const k = cell(r, c.currency).toUpperCase(); if (/^[A-Z]{3}$/.test(k)) curCounts.set(k, (curCounts.get(k) || 0) + 1); }
  const fileCur = [...curCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
  let blankCur = 0;
  const txns = [];
  let read = 0, skipped = 0, zero = 0;
  for (const row of data) {
    read++;
    const dateRaw = cell(row, c.date);
    // Wise writes DD-MM-YYYY; a re-saved file may show YYYY-MM-DD, which parses the same way.
    const date = parseDate(dateRaw, native(dateRaw) ? 'dmy' : dOrder);
    if (!date) { skipped++; warnings.push(`Skipped a Wise row with an unreadable date "${dateRaw}".`); continue; }
    const amount = num(cell(row, c.amount));
    if (amount === null) { skipped++; warnings.push(`Skipped a Wise row dated ${dateRaw}: unreadable amount "${cell(row, c.amount)}".`); continue; }
    if (amount === 0) { skipped++; zero++; continue; }
    const id = cell(row, c.id);
    const desc = cleanText(cell(row, c.description));
    const who = cleanText(cell(row, c.merchant)) || cleanText(amount < 0 ? cell(row, c.payee) : cell(row, c.payer));
    const ref = cleanText(cell(row, c.reference));
    const description = [desc || who || 'Wise transaction', ref && !desc.includes(ref) ? ref : ''].filter(Boolean).join(' - ');
    const type = mapType(id, desc, amount);
    const t = {
      date, description, amountCents: amount, currency: (cell(row, c.currency) || ((blankCur++, fileCur || options.currency || 'USD'))).toUpperCase(),
      id: id || undefined, type, counterparty: who || undefined, raw: rawObject(header, row),
    };
    if (type === 'refund') t.refundSide = 'purchase';
    t._balance = num(cell(row, c.balance));
    txns.push(t);
  }
  if (zero) warnings.push(`Left out ${zero} Wise row(s) with a zero amount.`);
  if (blankCur) warnings.push(`${blankCur} Wise row(s) have no currency; they are treated as ${(fileCur || options.currency || 'USD').toUpperCase()}${fileCur ? ', the currency of the rest of this statement' : ', because the file names no currency at all'}. Check them in the preview.`);
  if (curCounts.size > 1) warnings.push(`This Wise file mixes currencies (${[...curCounts.keys()].sort().join(', ')}). Each Wise statement normally covers one currency balance; each converted file keeps one currency and leaves the others out.`);
  // Wise writes the newest row first, but a file re-sorted in a spreadsheet
  // can be oldest first (checker N1, 2026-11-21). The direction comes from
  // the dates: newest first when they never rise down the file, oldest first
  // when they never fall. All dates equal, or dates that go both ways, leave
  // the direction unknown (rows are then kept in the file's order reversed,
  // as before, and the balance is not used).
  const n = txns.length;
  let rises = false, falls = false;
  for (let i = 1; i < n; i++) { if (txns[i].date > txns[i - 1].date) rises = true; else if (txns[i].date < txns[i - 1].date) falls = true; }
  const direction = n < 2 ? 'newest' : falls && !rises ? 'newest' : rises && !falls ? 'oldest' : null;
  const chainBreaks = (list) => {
    let b = 0;
    for (let i = 1; i < list.length; i++) {
      const prev = list[i - 1], cur = list[i];
      if (prev._balance === null || cur._balance === null || prev.currency !== cur.currency) continue;
      if (prev._balance + cur.amountCents !== cur._balance) b++;
    }
    return b;
  };
  const chainLinks = (list) => {
    let k = 0;
    for (let i = 1; i < list.length; i++) if (list[i - 1]._balance !== null && list[i]._balance !== null && list[i - 1].currency === list[i].currency) k++;
    return k;
  };
  const asNewest = [...txns].reverse();
  const chrono = direction === 'oldest' ? txns : asNewest;
  const breaks = chainBreaks(chrono);
  const meta = {};
  if (chrono.length && chrono[0]._balance !== null && chrono[chrono.length - 1]._balance !== null && new Set(chrono.map((t) => t.currency)).size === 1) {
    meta.openingBalance = (chrono[0]._balance - chrono[0].amountCents) / 100;
    meta.closingBalance = chrono[chrono.length - 1]._balance / 100;
    // The balance is used only when the order is known and the chain cannot
    // be read the other way to a different closing balance.
    const other = chrono === txns ? asNewest : txns;
    const both = n > 1 && chainLinks(other) > 0 && chainBreaks(other) === 0 && other[0]._balance !== null && other[n - 1]._balance !== null && other[n - 1]._balance !== chrono[n - 1]._balance;
    meta.reconciled = breaks === 0 && direction !== null && !both;
    if (breaks === 0 && (direction === null || both)) warnings.push(direction === null ? 'The rows of this Wise file are not in date order, so the Running Balance column cannot show which row came last. Its ending balance was not used.' : 'The Running Balance column of this Wise file adds up whether the rows are read from the top or from the bottom, and the two readings end on different balances. Its ending balance was not used.');
  }
  if (breaks) warnings.push(`The Running Balance column does not follow from the amounts in ${breaks} place(s). Rows may be missing from this export, or several rows share a time and are listed in a different order. Check the totals against Wise.`);
  const out = chrono.map(({ _balance, ...t }) => makeTxn(t));
  const sorted = sortByDate(out);
  return { transactions: sorted, warnings, meta: finishMeta(sorted, read, skipped, { timeZone: 'as exported', ...meta }) };
}
