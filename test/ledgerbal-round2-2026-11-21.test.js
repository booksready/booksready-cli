// LEDGERBAL round 2 (2026-11-21): checker defects D2 to D8 from
// the review notes, and the QuickBooks Online
// rule observed on 2026-11-19 and 2026-11-21
// (the review notes, "The rule as
// observed"): "Opening Balance from Bank" = the file's LEDGERBAL minus every
// transaction held for the account (duplicates by FITID dropped), posted only
// while the account has no entry and no accepted transaction.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse, write } from '../index.js';
import {
  BALANCE_STATEMENT_QBO, BALANCE_TYPED_QBO, BACKFILL_QBO, SPLIT_ORDER_QBO, SPLIT_ONE_OR_OTHER, SPLIT_RUNNING_TOTAL, CREDITLINE_UNTESTED, BALANCE_NOTES,
} from '../src/targets/ofx.js';

const fx = (f) => readFileSync(new URL(`../fixtures/${f}`, import.meta.url), 'utf8');
const balamt = (c) => [...c.matchAll(/<BALAMT>([^<]+)</g)].map((m) => m[1]);
const csv = (rows) => 'Date,Description,Amount\n' + rows.map((r) => r.join(',')).join('\n') + '\n';
const bank = (rows) => parse('generic-bank', csv(rows), { dateOrder: 'mdy', invertSign: false }).transactions;
const tx = bank([['09/03/2026', 'Deposit', '100.00'], ['09/10/2026', 'Coffee', '-4.50']]);
const TYPES = ['checking', 'creditcard', 'creditline'];
const refused = (v, at, opts = {}) => assert.throws(() => write('qbo', tx, { endingBalance: v, accountType: at, ...opts }), (e) => e.code === 'BAD_OPTION', `${JSON.stringify(v)} on ${at}`);
const typed = (v, at) => balamt(write('qbo', tx, { endingBalance: v, accountType: at }).content)[0];

describe('round 2: typed balance forms (D4, D5, D8 and the refusal gaps)', () => {
  for (const at of TYPES) {
    test(`${at}: two sign markers are refused (D4)`, () => {
      for (const v of ['-1234.56 DR', '(1234.56) DR', '-1234.56 CR', '(1234.56) CR', '--5', '+-5', '-5-', '(-5)', '+5 CR', '(1,234.56) cr', '−1234.56 DR']) refused(v, at);
    });
    test(`${at}: a space that is not a thousands group is refused (D8)`, () => {
      for (const v of ['1 23', '12 3.45', '1 2345.67', '1234.56 1234.56']) refused(v, at);
    });
    test(`${at}: a currency code other than the file's is refused with both codes named (D8)`, () => {
      for (const v of ['1234.56 EUR', 'EUR 1234.56', 'GBP1234.56', '1234.56 SCR', 'CHF 12.00', '\u20ac1234.56', '1234.56 \u20ac', '\u00a31234.56', '\u00a51234', 'USD 1234.56 EUR']) refused(v, at);
      assert.throws(() => write('qbo', tx, { endingBalance: '1234.56 EUR', accountType: at }), /is in EUR, and this file is in USD/);
    });
    test(`${at}: dashes other than the minus, CR or DR as a prefix, and unsure separators stay refused`, () => {
      for (const v of ['–1234.56', '—1234.56', '‐1234.56', '‒1234.56', '﹣1234.56', '－1234.56', 'CR 1234.56', 'DR 1234.56', 'cr1234.56', '1,234', '$12,000', '1,234,567', '1.234', '1234.567', '1.234,56', '12,50', '1234.56 dR']) refused(v, at);
    });
  }
  test('accepted forms keep their value on a bank account', () => {
    const cases = { '1,234.56': '1234.56', '$1,234.56': '1234.56', '-1,234.56': '-1234.56', '(1,234.56)': '-1234.56', '1234.56-': '-1234.56', '−1234.56': '-1234.56', '1234.56 USD': '1234.56', 'USD 1234.56': '1234.56', 'US$1,234.56': '1234.56', '$-1,234.56': '-1234.56', '- 1234.56': '-1234.56', '1 234.56': '1234.56', '1 234.56': '1234.56', '1 234.56': '1234.56', '1234.56 CR': '1234.56', '1234.56 DR': '-1234.56', '1234.56cr': '1234.56', '1234.56 Dr': '-1234.56', '+1234.56': '1234.56', '0': '0.00', '.50': '0.50' };
    for (const [v, want] of Object.entries(cases)) assert.equal(typed(v, 'checking'), want, v);
  });
  test('a symbol that matches the file currency is accepted (EUR, GBP, JPY)', () => {
    for (const [cur, v, want] of [['EUR', '\u20ac1234.56', '1234.56'], ['EUR', '1234.56 \u20ac', '1234.56'], ['GBP', '\u00a31234.56', '1234.56'], ['JPY', '\u00a51234', '1234.00'], ['EUR', 'EUR 1234.56', '1234.56']]) {
      const t2 = tx.map((t) => ({ ...t, currency: cur }));
      assert.equal(balamt(write('qbo', t2, { endingBalance: v }).content)[0], want, `${v} in ${cur}`);
    }
  });
  test('cards: CR, DR and a bare number keep their meaning', () => {
    for (const at of ['creditcard', 'creditline']) {
      assert.equal(typed('45.00 CR', at), '45.00');
      assert.equal(typed('45.00 DR', at), '-45.00');
      assert.equal(typed('45.00', at), '-45.00');
      assert.equal(typed('1,234.56 USD', at), '-1234.56');
    }
  });
  test('a currency code that ends in CR is not read as CR (D5); in its own file it is owed on a card', () => {
    const scr = tx.map((t) => ({ ...t, currency: 'SCR' }));
    assert.equal(balamt(write('qbo', scr, { endingBalance: '1234.56 SCR', accountType: 'creditcard' }).content)[0], '-1234.56');
    assert.equal(balamt(write('qbo', scr, { endingBalance: '1234.56 SCR', accountType: 'checking' }).content)[0], '1234.56');
  });
  test('the refusal message offers both accepted forms (wording fix 8)', () => {
    assert.throws(() => write('qbo', tx, { endingBalance: '1,234' }), /such as 1234\.56 or 1,234\.56\./);
  });
});

describe('round 2: a source\'s own checked balance (D3)', () => {
  const venmo = (f) => parse('auto', fx(f));
  test('Venmo and Wise: the closing balance is written when the rows add up, for every OFX target', () => {
    for (const [f, want] of [['venmo-2025.csv', '636.90'], ['venmo-2021.csv', '140.06'], ['wise-statement.csv', '1996.17']]) {
      const p = venmo(f);
      assert.equal(p.meta.reconciled, true, f);
      for (const t of ['qbo', 'qfx', 'ofx']) {
        const o = write(t, p.transactions, { sourceId: p.meta.sourceId, sourceBalance: { opening: p.meta.openingBalance, closing: p.meta.closingBalance } });
        assert.equal(balamt(o.content)[0], want, `${f} ${t}`);
        assert.equal(o.balanceFrom, 'statement');
        assert.ok(o.warnings.includes(`This file carries the statement's own ending balance: ${want} ${p.meta.currency}.`), `${f} ${t}`);
        assert.equal(o.warnings.includes(BALANCE_STATEMENT_QBO), t === 'qbo');
      }
    }
  });
  test('fees as separate rows keep the same net, so the balance is still used', () => {
    const p = venmo('venmo-2025.csv');
    const o = write('qbo', p.transactions, { sourceId: 'venmo', includeFeesAsSeparateRows: true, sourceBalance: { opening: p.meta.openingBalance, closing: p.meta.closingBalance } });
    assert.equal(balamt(o.content)[0], '636.90');
  });
  test('not used when the opening balance plus the written rows misses the closing balance', () => {
    const o = write('qbo', tx, { sourceBalance: { opening: 10, closing: 500 } });
    assert.equal(o.balanceFrom, 'rows');
    assert.equal(balamt(o.content)[0], '95.50');
  });
  test('not used when rows of another currency were left out (one file per currency)', () => {
    const mixed = [...tx, ...bank([['09/12/2026', 'Sale', '50.00']]).map((t) => ({ ...t, currency: 'EUR' }))];
    // opening 0 + all three rows = 145.50, but the USD file holds only 95.50
    const o = write('qbo', mixed, { sourceBalance: { opening: 0, closing: 145.5 } });
    assert.equal(o.balanceFrom, 'rows');
    assert.equal(balamt(o.content)[0], '95.50');
  });
  test('not used for a card or credit line account type (a payment app balance is money held)', () => {
    for (const at of ['creditcard', 'creditline']) {
      const o = write('qbo', tx, { accountType: at, sourceBalance: { opening: 0, closing: 95.5 } });
      assert.equal(o.balanceFrom, 'rows');
    }
  });
  test('same precedence as MT940: it wins over a typed balance with a note, and a statement balance wins over it', () => {
    const o = write('qbo', tx, { endingBalance: '999.00', sourceBalance: { opening: 400, closing: 495.5 } });
    assert.equal(balamt(o.content)[0], '495.50');
    assert.ok(o.warnings.some((w) => /the ending balance you entered was not used/.test(w)));
    const s = write('qbo', tx, { ledgerBalance: 1000, sourceBalance: { opening: 400, closing: 495.5 } });
    assert.equal(balamt(s.content)[0], '1000.00');
  });
  test('no balance entered and no source balance: content is what it was (row total)', () => {
    const p = venmo('venmo-2025.csv');
    const o = write('qbo', p.transactions, { sourceId: 'venmo' });
    assert.equal(balamt(o.content)[0], '516.90');
    assert.equal(o.balanceFrom, 'rows');
  });
});

describe('round 2: notes (D2, D1, D6, wording fixes)', () => {
  const many = bank(Array.from({ length: 2600 }, (_, i) => [`${String(1 + Math.floor(i / 250)).padStart(2, '0')}/${String(1 + (Math.floor(i / 10) % 25)).padStart(2, '0')}/2025`, `Row ${i}`, (i % 5 ? -(i % 90 + 1) : 300 + i % 7).toFixed(2)]));
  test('statement balance to .qbo: the QuickBooks note and the backfill note (fix 4, D1)', () => {
    const o = write('qbo', tx, { ledgerBalance: 595.5 });
    assert.ok(o.warnings.includes(BALANCE_STATEMENT_QBO));
    assert.ok(o.warnings.includes(BACKFILL_QBO));
    assert.match(BALANCE_STATEMENT_QBO, /Upload your statements oldest first\./);
    for (const t of ['qfx', 'ofx']) assert.ok(!write(t, tx, { ledgerBalance: 595.5 }).warnings.includes(BALANCE_STATEMENT_QBO));
  });
  test('typed balance to .qbo: the rule, oldest first and the backfill note (fix 2, D1)', () => {
    const o = write('qbo', tx, { endingBalance: '595.50' });
    assert.ok(o.warnings.includes(BALANCE_TYPED_QBO));
    assert.ok(o.warnings.includes(BACKFILL_QBO));
    assert.match(BALANCE_TYPED_QBO, /Later files do not post another one or change it\./);
    assert.match(BACKFILL_QBO, /edit the "Opening Balance from Bank" amount in the register to the balance before the oldest file/);
  });
  for (const [label, opts, orderNote] of [['typed', { endingBalance: '9999.00' }, SPLIT_ORDER_QBO], ['statement', { ledgerBalance: 9999 }, SPLIT_ORDER_QBO], ['no balance', {}, SPLIT_RUNNING_TOTAL]]) {
    test(`split with ${label}: part 1 first, and parts or the full file (D2, fix 3)`, () => {
      const o = write('qbo', many, opts);
      assert.ok(o.parts.length >= 3);
      assert.ok(o.warnings.includes(orderNote), label);
      assert.ok(o.warnings.includes(SPLIT_ONE_OR_OTHER), label);
      assert.match(orderNote, /part 1 first/);
    });
  }
  test('rows of another currency left out with a typed balance: the note says the balance is for this currency alone (D6)', () => {
    const mixed = [...tx, ...bank([['09/12/2026', 'Sale', '50.00']]).map((t) => ({ ...t, currency: 'EUR' }))];
    const o = write('qbo', mixed, { endingBalance: '147.00' });
    assert.ok(o.warnings.some((w) => /The ending balance you entered must be the balance of the USD account alone\. Otherwise QuickBooks Online can count the difference inside the "Opening Balance from Bank" entry\./.test(w)));
    assert.ok(!write('qbo', mixed, {}).warnings.some((w) => /must be the balance of the USD account alone/.test(w)));
    assert.ok(write('ofx', mixed, { endingBalance: '147.00' }).warnings.some((w) => /must be the balance of the USD account alone\.$/.test(w)));
  });
  test('credit line: the untested note (fix 9), not on a card', () => {
    assert.ok(write('qbo', tx, { endingBalance: '10.00', accountType: 'creditline' }).warnings.includes(CREDITLINE_UNTESTED));
    assert.ok(!write('qbo', tx, { endingBalance: '10.00', accountType: 'creditcard' }).warnings.includes(CREDITLINE_UNTESTED));
  });
  test('wording: qfx and ofx say "can post" (fix 6), qbo says the entry is posted once and how to fix it (fixes 7, 10)', () => {
    for (const t of ['qfx', 'ofx']) assert.match(BALANCE_NOTES[t], /it can post an "Opening Balance from Bank" entry/);
    assert.match(BALANCE_NOTES.qbo, /You can delete it or edit the amount\./);
    assert.match(BALANCE_NOTES.qbo, /Later files do not post another one or change it\./);
    for (const n of [...Object.values(BALANCE_NOTES), BALANCE_TYPED_QBO, BALANCE_STATEMENT_QBO, BACKFILL_QBO, SPLIT_ORDER_QBO, SPLIT_ONE_OR_OTHER, CREDITLINE_UNTESTED]) {
      assert.ok(!/—|;|\btrial\b/i.test(n), n);
    }
  });
});

// The observed QuickBooks Online rule applied to real outputs. Not modelled:
// the account card's "Bank balance" figure, and the uploads where QuickBooks
// Online ignored a balance it should have used (1 of 30 on 2026-11-21). This
// is a converter test, so only the entry and the books are checked.
function qboAccount() {
  const held = new Map(); // FITID -> cents
  let accepted = false; // an accepted transaction (never undone by deleting the entry)
  const entries = [];
  const cents = (s) => Math.round(Number(s) * 100);
  return {
    upload(content) {
      for (const m of content.matchAll(/<TRNAMT>([^<]+)<\/TRNAMT>\s*<FITID>([^<]+)<\/FITID>/g)) if (!held.has(m[2])) held.set(m[2], cents(m[1]));
      const ledger = cents(balamt(content)[0]);
      const net = [...held.values()].reduce((a, b) => a + b, 0) + entries.reduce((a, b) => a + b, 0);
      if (!accepted && !entries.length && ledger !== net) entries.push(ledger - net);
    },
    accept() { accepted = true; },
    // Deleting the entry reopens it only while nothing is accepted
    // (checker 2026-11-21, point 5).
    deleteEntry() { entries.length = 0; },
    editEntry(c) { entries[0] = c; },
    get entries() { return entries; },
    get books() { return [...held.values()].reduce((a, b) => a + b, 0) + entries.reduce((a, b) => a + b, 0); },
  };
}

describe('round 2: the observed QuickBooks Online rule on real outputs', () => {
  // Opening 100.00 before September, Sep net +400.00 (end 500.00), Oct net -150.00 (end 350.00): the 2026-11-21 SE files.
  const sep = bank([['09/01/2026', 'Client East', '700.00'], ['09/09/2026', 'Hardware Depot', '-120.00'], ['09/16/2026', 'Fuel Stop', '-80.00'], ['09/24/2026', 'Office Supply', '-100.00']]);
  const oct = bank([['10/02/2026', 'Client West', '250.00'], ['10/07/2026', 'Oak Street Rent', '-300.00'], ['10/14/2026', 'Internet Co', '-60.00'], ['10/28/2026', 'Water Utility', '-40.00']]);
  test('two consecutive files with true typed balances: one entry, the true opening balance, books equal the bank', () => {
    const a = qboAccount();
    a.upload(write('qbo', sep, { endingBalance: '500.00' }).content);
    a.upload(write('qbo', oct, { endingBalance: '350.00' }).content);
    assert.deepEqual(a.entries, [10000]);
    assert.equal(a.books, 35000);
  });
  test('first file without a balance, second with its true balance: the entry is still the true opening balance', () => {
    const a = qboAccount();
    a.upload(write('qbo', sep, {}).content);
    a.upload(write('qbo', oct, { endingBalance: '350.00' }).content);
    assert.deepEqual(a.entries, [10000]);
  });
  test('two consecutive files without a balance into an empty account: the wrong entry the notes warn about (Seq B)', () => {
    const a = qboAccount();
    a.upload(write('qbo', sep, {}).content);
    a.upload(write('qbo', oct, {}).content);
    assert.deepEqual(a.entries, [-40000]);
  });
  test('a later file with a wrong balance after the entry posts nothing (R4 SE1, R4 SE2)', () => {
    const a = qboAccount();
    a.upload(write('qbo', sep, { endingBalance: '500.00' }).content);
    a.upload(write('qbo', oct, { endingBalance: '400.00' }).content);
    assert.deepEqual(a.entries, [10000]);
  });
  test('backfill: the older file leaves the entry, the books are off by its total (R4 BF1), as BACKFILL_QBO says', () => {
    const a = qboAccount();
    a.upload(write('qbo', oct, { endingBalance: '350.00' }).content);
    a.upload(write('qbo', sep, { endingBalance: '500.00' }).content);
    assert.deepEqual(a.entries, [50000]);
    assert.equal(a.books - 35000, 40000); // off by September's net
  });
  test('backfill fixes from BACKFILL_QBO: delete the entry and upload the newest file again (R4 BF1), or edit the amount (R4 BF2)', () => {
    const a = qboAccount();
    const octFile = write('qbo', oct, { endingBalance: '350.00' }).content;
    a.upload(octFile);
    a.upload(write('qbo', sep, { endingBalance: '500.00' }).content);
    a.deleteEntry();
    a.upload(octFile);
    assert.deepEqual(a.entries, [10000]);
    assert.equal(a.books, 35000);
    const b = qboAccount();
    b.upload(octFile);
    b.upload(write('qbo', sep, { endingBalance: '500.00' }).content);
    b.editEntry(10000);
    assert.equal(b.books, 35000);
  });
  test('split parts with a typed balance: in order right, 2 then 1 then 3 wrong (R4 SPA, R4 SPB)', () => {
    const rows = Array.from({ length: 2600 }, (_, i) => [`${String(1 + Math.floor(i / 250)).padStart(2, '0')}/${String(1 + (Math.floor(i / 10) % 25)).padStart(2, '0')}/2025`, `Row ${i}`, (i % 5 ? -(i % 90 + 1) : 300 + i % 7).toFixed(2)]);
    const all = bank(rows);
    const net = all.reduce((s, t) => s + Math.round(t.amount * 100), 0);
    const end = ((50000 + net) / 100).toFixed(2);
    const o = write('qbo', all, { endingBalance: end });
    assert.equal(o.parts.length, 3);
    const inOrder = qboAccount();
    for (const p of o.parts) inOrder.upload(p.content);
    assert.deepEqual(inOrder.entries, [50000]);
    assert.equal(inOrder.books, 50000 + net);
    const outOfOrder = qboAccount();
    for (const i of [1, 0, 2]) outOfOrder.upload(o.parts[i].content);
    assert.notDeepEqual(outOfOrder.entries, [50000]);
    assert.equal(outOfOrder.entries.length, 1);
  });
  test('split parts with no balance, in order: no entry (Seq A)', () => {
    const rows = Array.from({ length: 2600 }, (_, i) => [`${String(1 + Math.floor(i / 250)).padStart(2, '0')}/${String(1 + (Math.floor(i / 10) % 25)).padStart(2, '0')}/2025`, `Row ${i}`, (i % 5 ? -(i % 90 + 1) : 300 + i % 7).toFixed(2)]);
    const o = write('qbo', bank(rows), {});
    const a = qboAccount();
    for (const p of o.parts) a.upload(p.content);
    assert.deepEqual(a.entries, []);
  });
  test('accepted transactions before the first mismatch stop the entry (R4 ACC2)', () => {
    const a = qboAccount();
    a.upload(write('qbo', sep, {}).content);
    a.accept();
    a.upload(write('qbo', oct, { endingBalance: '350.00' }).content);
    assert.deepEqual(a.entries, []);
  });
  // Checker 2026-11-21 point 5: the sequences of its scenario table.
  const nov = bank([['11/03/2026', 'Client North', '200.00'], ['11/12/2026', 'Phone Co', '-45.00'], ['11/20/2026', 'Bank Fee', '-5.00']]);
  test('three files without a balance, nothing accepted: exactly one entry, minus the first file\'s total (sequence A)', () => {
    const a = qboAccount();
    for (const f of [sep, oct, nov]) a.upload(write('qbo', f, {}).content);
    assert.deepEqual(a.entries, [-40000]);
  });
  test('first file without a balance, rows accepted, then files without a balance: no entry (sequence B)', () => {
    const a = qboAccount();
    a.upload(write('qbo', sep, {}).content);
    a.accept();
    a.upload(write('qbo', oct, {}).content);
    a.upload(write('qbo', nov, {}).content);
    assert.deepEqual(a.entries, []);
    assert.equal(a.books, 40000 - 15000 + 15000);
  });
  test('typed on the first file only, later files without a balance: one entry, books right (sequence E)', () => {
    const a = qboAccount();
    a.upload(write('qbo', sep, { endingBalance: '500.00' }).content);
    a.upload(write('qbo', oct, {}).content);
    a.upload(write('qbo', nov, {}).content);
    assert.deepEqual(a.entries, [10000]);
    assert.equal(a.books, 10000 + 40000 - 15000 + 15000);
  });
  test('deleting the entry after rows were accepted does not reopen it', () => {
    const a = qboAccount();
    a.upload(write('qbo', sep, { endingBalance: '500.00' }).content);
    a.accept();
    a.deleteEntry();
    a.upload(write('qbo', oct, { endingBalance: '350.00' }).content);
    assert.deepEqual(a.entries, []);
  });
  test('Venmo month 1 then month 2 with their own balances: one entry, books equal the second statement', () => {
    const v = parse('auto', fx('venmo-2025.csv'));
    const m2 = v.transactions.map((t, i) => ({ ...t, id: `${t.id || i}-m2`, date: t.date.replace(/^(\d{4})/, (y) => String(Number(y) + 1)) }));
    const net2 = m2.reduce((x, t) => x + Math.round(t.amount * 100), 0);
    const close2 = (Math.round(v.meta.closingBalance * 100) + net2) / 100;
    const a = qboAccount();
    a.upload(write('qbo', v.transactions, { sourceId: 'venmo', sourceBalance: { opening: v.meta.openingBalance, closing: v.meta.closingBalance } }).content);
    a.upload(write('qbo', m2, { sourceId: 'venmo', sourceBalance: { opening: v.meta.closingBalance, closing: close2 } }).content);
    assert.deepEqual(a.entries, [Math.round(v.meta.openingBalance * 100)]);
    assert.equal(a.books, Math.round(close2 * 100));
  });
  test('Wise statement through the account: the true opening entry, books equal the statement', () => {
    const w = parse('auto', fx('wise-statement.csv'));
    assert.equal(w.meta.reconciled, true);
    const a = qboAccount();
    a.upload(write('qbo', w.transactions, { sourceId: 'wise', sourceBalance: { opening: w.meta.openingBalance, closing: w.meta.closingBalance } }).content);
    assert.deepEqual(a.entries, [Math.round(w.meta.openingBalance * 100)]);
    assert.equal(a.books, Math.round(w.meta.closingBalance * 100));
  });
  test('Venmo statement with no balance typed: the source balance gives the true opening entry and books equal the statement', () => {
    const v = parse('auto', fx('venmo-2025.csv'));
    const o1 = write('qbo', v.transactions, { sourceId: 'venmo', sourceBalance: { opening: v.meta.openingBalance, closing: v.meta.closingBalance } });
    const a = qboAccount();
    a.upload(o1.content);
    assert.deepEqual(a.entries, [Math.round(v.meta.openingBalance * 100)]);
    assert.equal(a.books, Math.round(v.meta.closingBalance * 100));
  });
});
