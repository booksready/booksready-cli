#!/usr/bin/env node
// Runs the third check's repro files
// through an engine copy and compares with the truth. A question is followed
// like a user who knows the truth: every candidate is tried, and the file
// passes when one answer path gives the truth. A file that converts with no
// question must be right; a refusal counts as bad here, since every repro
// file is convertible.
// Usage: node test-support/third-check-run.mjs [engine/index.js path] [repro dir]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const enginePath = process.argv[2] || (() => {
  const dist = path.resolve(HERE, '..', 'site', 'dist', 'assets');
  const v = fs.readdirSync(dist).find((d) => d.startsWith('v-'));
  return path.join(dist, v, 'engine', 'index.js');
})();
const DIR = process.argv[3] || path.join(HERE, '..', 'test', 'repro', 'check3');
const engine = await import(pathToFileURL(path.resolve(enginePath)).href);

// Rows of a repro file: { iso, cells } (dates are mm/dd/yyyy, yyyy-mm-dd or
// dd.mm.yyyy in these files).
function rowsOf(text) {
  const lines = text.trim().split(/\r?\n/);
  const sep = lines[0].includes(';') ? ';' : ',';
  const header = lines[0].split(sep);
  return { header, rows: lines.slice(1).map((l) => {
    const cells = l.split(sep);
    const d = cells[0];
    let iso;
    if (/^\d{2}\/\d{2}\/\d{4}$/.test(d)) iso = `${d.slice(6)}-${d.slice(0, 2)}-${d.slice(3, 5)}`;
    else if (/^\d{2}\.\d{2}\.\d{4}$/.test(d)) iso = `${d.slice(6)}-${d.slice(3, 5)}-${d.slice(0, 2)}`;
    else iso = d;
    return { iso, cells };
  }) };
}
const cents = (s) => Math.round(parseFloat(String(s).replace(/[$,]/g, '')) * 100);
const col = (header, name) => header.indexOf(name);
// The amounts as written in a column.
const asWritten = (name) => (text) => { const { header, rows } = rowsOf(text); const i = col(header, name); return rows.map((r) => [r.iso, cents(r.cells[i])]); };
const negated = (name) => (text) => asWritten(name)(text).map(([d, c]) => [d, -c]);
// Money out / money in columns, unsigned.
const pair = (out, inn) => (text) => { const { header, rows } = rowsOf(text); const o = col(header, out), i = col(header, inn); return rows.map((r) => [r.iso, r.cells[o] ? -Math.abs(cents(r.cells[o])) : Math.abs(cents(r.cells[i]))]); };
// A marker column: words that mean money out.
const marker = (amount, mk, outWords) => (text) => { const { header, rows } = rowsOf(text); const a = col(header, amount), m = col(header, mk); return rows.map((r) => [r.iso, (outWords.includes(r.cells[m]) ? -1 : 1) * Math.abs(cents(r.cells[a]))]); };

const T = {
  'c1-checks-and-debits-pair-money-out-dropped.csv': pair('Checks & Debits', 'Deposits & Credits'),
  // "12,50+" and "4,50-": the trailing sign decides.
  'c10-trailing-plus-sign-rows-skipped.csv': (text) => rowsOf(text).rows.map((r) => { const v = r.cells[2]; return [r.iso, (v.endsWith('-') ? -1 : 1) * Math.round(parseFloat(v.replace(/[+-]$/, '').replace(/\./g, '').replace(',', '.')) * 100)]; }),
  // Unsigned amounts; the balance shows each direction (opening 5,000.00).
  'c11a-unsigned-amount-with-balance-refused.csv': (text) => { const { rows } = rowsOf(text); let prev = 500000; return rows.map((r) => { const b = cents(r.cells[3]); const d = b - prev; prev = b; return [r.iso, d]; }); },
  'c11b-ledger-amount-refused.csv': asWritten('Ledger Amount'),
  'c12-usbank-debit-credit-words-still-asked.csv': asWritten('Amount'),
  'c2a-amount-debit-amount-credit-unsigned.csv': pair('Amount Debit', 'Amount Credit'),
  'c2b-amount-debit-amount-credit-unsigned-with-balance.csv': pair('Amount Debit', 'Amount Credit'),
  // Card files with purchases written positive.
  'c3a-amex-3col-two-purchases-three-credits.csv': negated('Amount'),
  'c3b-synchrony-two-purchases-three-credits.csv': negated('Amount'),
  'c3c-discover-renamed-date-headers.csv': negated('Amount'),
  // A payment and a return on a card are money in for the card account.
  'c3d-card-payments-only.csv': negated('Amount'),
  'c4a-category-code-letter-P-dropped-as-pending.csv': asWritten('Amount'),
  'c4b-code-P-purchase-C-credit.csv': asWritten('Amount'),
  'c4c-approval-status-pending.csv': asWritten('Amount'),
  'c4d-receipt-column-pending-attached.csv': asWritten('Amount'),
  'c4e-merchant-named-pending-coffee.csv': asWritten('Amount'),
  'c5a-direction-letters-under-category.csv': marker('Amount', 'Category', ['D']),
  'c5b-direction-words-under-notes.csv': marker('Amount', 'Notes', ['Withdrawal']),
  'c6a-account-column-holds-categories.csv': asWritten('Amount'),
  'c6b-account-name-column-holds-payees.csv': asWritten('Amount'),
  // Two accounts: the download holds one (S0009 Checking, the larger).
  'c7-share-column-two-accounts-merged.csv': (text) => { const { rows } = rowsOf(text); return rows.filter((r) => /Checking/.test(r.cells[3])).map((r) => [r.iso, cents(r.cells[2])]); },
  // Booked = No rows are not booked yet.
  'c8a-booked-yes-no-pending-booked.csv': (text) => { const { rows } = rowsOf(text); return rows.filter((r) => r.cells[3] === 'Yes').map((r) => [r.iso, cents(r.cells[2])]); },
  // The balance shows the service charge taken off.
  'c9-service-charge-column-ignored.csv': (text) => rowsOf(text).rows.map((r) => [r.iso, cents(r.cells[2]) - Math.abs(cents(r.cells[3]))]),
};
// Extra options a user would have set: the card files are converted with
// the default account type and again as a credit card account.
const VARIANTS = { 'c3a': [{}, { accountType: 'creditcard' }], 'c3b': [{}, { accountType: 'creditcard' }], 'c3c': [{}, { accountType: 'creditcard' }], 'c3d': [{}, { accountType: 'creditcard' }] };

const key = (a) => a.map(([d, c]) => `${d} ${c}`).sort().join('|');
function run(text, opts) {
  try { const r = engine.parse('auto', text, opts); return { ok: true, got: r.transactions.map((t) => [t.date, Math.round(t.amount * 100)]), warnings: r.warnings }; } catch (e) { return { ok: false, code: e.code, message: e.message, details: e.details }; }
}
function explore(text, opts, depth, pathSoFar, out) {
  const r = run(text, opts);
  if (r.ok) { out.push({ path: pathSoFar, got: r.got, warnings: r.warnings }); return; }
  if (depth > 6) { out.push({ path: pathSoFar, error: 'too deep' }); return; }
  if (r.code === 'AMBIGUOUS_DATE_ORDER') {
    const next = { ...opts, dateOrder: 'mdy' }; delete next.dateOrderFromLocale;
    explore(text, next, depth + 1, [...pathSoFar, 'dateOrder=mdy'], out);
    return;
  }
  if (r.code === 'AMBIGUOUS_NUMBER_FORMAT') {
    const next = { ...opts, decimal: ',' }; delete next.decimalFromLocale;
    explore(text, next, depth + 1, [...pathSoFar, 'decimal=,'], out);
    return;
  }
  if (r.code === 'AMBIGUOUS_COLUMNS' && r.details && Array.isArray(r.details.candidates)) {
    out.question = out.question || [];
    out.question.push(r.details.question);
    for (const c of r.details.candidates) {
      const opt = c.option || r.details.option;
      explore(text, { ...opts, [opt]: c.value }, depth + 1, [...pathSoFar, `${opt}=${JSON.stringify(c.value)} (${c.label})`], out);
    }
    return;
  }
  out.push({ path: pathSoFar, error: `${r.code}: ${r.message}` });
}

let bad = 0, n = 0;
const tally = {};
for (const f of fs.readdirSync(DIR).filter((x) => x.endsWith('.csv')).sort()) {
  const text = fs.readFileSync(path.join(DIR, f), 'utf8');
  const truth = T[f] ? T[f](text) : null;
  if (!truth) { console.log(`${f}: no truth defined`); bad++; continue; }
  for (const extra of VARIANTS[f.split('-')[0]] || [{}]) {
    n++;
    const opts = { dateOrder: 'mdy', decimal: '.', dateOrderFromLocale: true, decimalFromLocale: true, timeZone: 'America/Los_Angeles', ...extra };
    if (f.startsWith('c10')) { opts.decimal = ','; opts.dateOrder = 'dmy'; }
    const out = [];
    explore(text, opts, 0, [], out);
    const direct = out.length === 1 && out[0].path.length === 0;
    const right = out.filter((o) => o.got && key(o.got) === key(truth));
    let verdict;
    if (direct && out[0].got) verdict = right.length ? 'OK' : 'WRONG';
    else if (direct) verdict = 'REFUSED';
    else verdict = right.length ? 'ASKED (right answer exists)' : 'ASKED (NO right answer)';
    if (/WRONG|NO right|REFUSED/.test(verdict)) bad++;
    tally[verdict] = (tally[verdict] || 0) + 1;
    console.log(`${f}${Object.keys(extra).length ? ' ' + JSON.stringify(extra) : ''}: ${verdict}`);
    if (out.question) for (const q of out.question) console.log(`   Q: ${q}`);
    for (const o of out) console.log(`   ${o.path.join(' > ') || '(no question)'} -> ${o.error || JSON.stringify(o.got)}`);
    if (direct && out[0].warnings) for (const w of out[0].warnings) console.log(`   note: ${w.slice(0, 220)}`);
    if (/WRONG|NO right|REFUSED/.test(verdict)) console.log(`   truth: ${JSON.stringify(truth)}`);
  }
}
console.log(`\n${n} runs: ${JSON.stringify(tally)}; ${bad} bad`);
process.exit(bad ? 1 : 0);
