// LEDGERBAL fix.
// QuickBooks Online refuses a Web Connect file without LEDGERBAL and posts
// "Opening Balance from Bank" = LEDGERBAL minus the net of the account on
// every upload. The writer keeps LEDGERBAL, takes a typed ending balance
// (endingBalance; card: owed is positive, written negative), keeps a
// statement's own balance (ledgerBalance) first, and no longer says the
// balance "does not change your books".
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, write, TARGETS, EngineError } from '../index.js';
import { CASES, GOLDEN, readFixture, UNSUPPORTED } from '../test-support/fixtures.js';
import { validateOfx } from '../test-support/ofx-validator.js';
import { BALANCE_NOTES, BALANCE_TYPED_QBO, BALANCE_TYPED_CARD, SPLIT_RUNNING_TOTAL, balanceTypedNote, cardCreditNote } from '../src/targets/ofx.js';

const OFX_TARGETS = ['qbo', 'qfx', 'ofx'];
const err = (code) => (e) => e instanceof EngineError && e.code === code;
const balamt = (c) => (c.match(/<LEDGERBAL>\r?\n?<BALAMT>([^<]+)<\/BALAMT>\r?\n?<DTASOF>([^<]+)</) || []).slice(1);
const strip = (c) => c.replace(/<LEDGERBAL>[\s\S]*?<\/LEDGERBAL>/, '');
const rows = (c) => [...c.matchAll(/<TRNAMT>([^<]+)<\/TRNAMT>\r?\n?<FITID>([^<]+)</g)].map((m) => [m[1], m[2]]);
const tx = [
  { date: '2026-07-01', amount: 2400, description: 'Client Gamma', currency: 'USD' },
  { date: '2026-07-03', amount: -1850, description: 'Oak Street Rent', currency: 'USD' },
  { date: '2026-07-28', amount: -42.1, description: 'Phone Service', currency: 'USD' },
];
const OLD_TEXT = /only display it|does not change your books/;

describe('ledgerbal: no balance in the source', () => {
  for (const t of OFX_TARGETS) {
    test(`${t}: LEDGERBAL is the row total dated the last day, balanceFrom rows, plain note`, () => {
      const out = write(t, tx, {});
      assert.deepEqual(balamt(out.content), ['507.90', '20260728235959']);
      assert.equal(out.balanceFrom, 'rows');
      assert.ok(out.warnings.includes(BALANCE_NOTES[t]));
      assert.ok(!out.warnings.some((w) => OLD_TEXT.test(w)));
      assert.ok(!out.warnings.includes(BALANCE_TYPED_QBO));
      assert.deepEqual(validateOfx(out.content).errors || [], []);
    });
  }
  test('notes: no em dash, no semicolon, name the entry; qbo says how to fix it', () => {
    for (const n of Object.values(BALANCE_NOTES)) {
      assert.ok(!/—|;/.test(n));
      assert.match(n, /It is not your bank balance\./);
      assert.match(n, /Opening Balance from Bank/);
      assert.match(n, /Ending balance on the statement/);
    }
    assert.match(BALANCE_NOTES.qbo, /delete it or edit the amount/);
    assert.match(BALANCE_NOTES.qbo, /No ending balance was entered/);
    assert.match(BALANCE_TYPED_QBO, /Upload your files oldest first\./);
    // 2026-11-21 (round 2): the shared QuickBooks rule sentence says "the ones in the file".
    assert.match(BALANCE_TYPED_QBO, /including the ones in the file/);
    assert.match(SPLIT_RUNNING_TOTAL, /part 1 first/);
    // 2026-11-21 (round 2, checker wording fix 7 and the observed rule): reworded.
    assert.match(BALANCE_NOTES.qbo, /For a later file in the same account they differ\. If the account still has no accepted transactions and no such entry, QuickBooks Online posts one wrong entry, minus the total of the earlier files\./);
    assert.match(BALANCE_NOTES.qfx, /How Quicken uses it was not tested\./);
    assert.match(BALANCE_NOTES.ofx, /How Xero, Wave and other programs use it was not tested\./);
    for (const n of [BALANCE_TYPED_QBO, BALANCE_TYPED_CARD, SPLIT_RUNNING_TOTAL]) assert.ok(!/—|;/.test(n));
  });
});

describe('ledgerbal: typed ending balance (endingBalance)', () => {
  for (const t of OFX_TARGETS) {
    test(`${t} bank: written as given, only the balance block changes`, () => {
      const base = write(t, tx, {});
      const out = write(t, tx, { endingBalance: '1,234.56' });
      assert.deepEqual(balamt(out.content), ['1234.56', '20260728235959']);
      assert.equal(out.balanceFrom, 'typed');
      assert.equal(strip(out.content), strip(base.content));
      assert.ok(!out.warnings.some((w) => /No ending balance was entered/.test(w)));
      assert.equal(out.warnings.includes(BALANCE_TYPED_QBO), t === 'qbo');
      assert.ok(!out.warnings.includes(BALANCE_TYPED_CARD));
    });
    for (const at of ['creditcard', 'creditline']) {
      test(`${t} ${at}: owed 492.23 written -492.23, credit balance -10 written 10.00, zero stays 0.00`, () => {
        const owed = write(t, tx, { endingBalance: '492.23', accountType: at });
        assert.equal(balamt(owed.content)[0], '-492.23');
        assert.ok(owed.warnings.includes(BALANCE_TYPED_CARD));
        assert.equal(balamt(write(t, tx, { endingBalance: '-10', accountType: at }).content)[0], '10.00');
        assert.equal(balamt(write(t, tx, { endingBalance: 0, accountType: at }).content)[0], '0.00');
        assert.equal(balamt(write(t, tx, { endingBalance: '$1,050.00', accountType: at }).content)[0], '-1050.00');
      });
    }
    test(`${t} card with no typed balance keeps the row total (owed negative)`, () => {
      const out = write(t, tx.map((x) => ({ ...x, amount: -Math.abs(x.amount) })), { accountType: 'creditcard' });
      assert.match(out.content, /<CCSTMTRS>/);
      assert.equal(balamt(out.content)[0], '-4292.10');
      assert.equal(out.balanceFrom, 'rows');
    });
  }
  test('number forms: numbers, $, parentheses, empty and spaces mean no balance', () => {
    assert.equal(balamt(write('qbo', tx, { endingBalance: 99.5 }).content)[0], '99.50');
    assert.equal(balamt(write('qbo', tx, { endingBalance: '(25.00)' }).content)[0], '-25.00');
    assert.equal(write('qbo', tx, { endingBalance: '   ' }).balanceFrom, 'rows');
    assert.equal(write('qbo', tx, { endingBalance: '' }).balanceFrom, 'rows');
    assert.equal(write('qbo', tx, { endingBalance: null }).balanceFrom, 'rows');
  });
  test('refused: text, three decimals, an unsure thousands separator, too big', () => {
    for (const v of ['abc', '1.234', '1,234', '12,50', '1.234,56', '12.345', '999999999999.00', '(1.234)', '1.234-', '1.234 USD', '1.234 \u20ac', '1.234 kr', '1.234+', '(1.234) CR', '-1.234', '\u22121.234']) {
      assert.throws(() => write('qbo', tx, { endingBalance: v }), err('BAD_OPTION'), v);
    }
  });
});

describe('ledgerbal: a statement balance (ledgerBalance) wins', () => {
  test('ledgerBalance is written as is, also for a card; a typed balance next to it is ignored with a note', () => {
    const out = write('qbo', tx, { ledgerBalance: 75.5, endingBalance: '9.99' });
    assert.equal(balamt(out.content)[0], '75.50');
    assert.equal(out.balanceFrom, 'statement');
    assert.ok(out.warnings.some((w) => /ending balance you entered was not used/.test(w)));
    assert.ok(!out.warnings.some((w) => /No ending balance was entered/.test(w)));
    const card = write('qbo', tx, { ledgerBalance: -20, accountType: 'creditcard' });
    assert.equal(balamt(card.content)[0], '-20.00');
    assert.ok(!card.warnings.includes(BALANCE_TYPED_CARD));
  });
  test('MT940 and camt.053 through the site path keep their closing balance', () => {
    const r = parse('camt053', readFixture('camt053-v08.xml'));
    const out = write('qbo', r.transactions, { ledgerBalance: r.meta.closingBalance, sourceId: 'camt053' });
    assert.equal(out.balanceFrom, 'statement');
    assert.equal(balamt(out.content)[0], '75.50');
  });
});

describe('ledgerbal: split .qbo parts', () => {
  const many = [];
  for (let i = 0; i < 1500; i++) many.push({ date: `2026-${String(1 + Math.floor(i / 130)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')}`, amount: (i % 7) - 3 + 0.25, description: `Row ${i}`, currency: 'USD' });
  const cents = (s) => Math.round(Number(s) * 100);
  const partSum = (c) => rows(c).reduce((a, [amt]) => a + cents(amt), 0);
  test('typed balance: the last part ends at it, each part steps back by the later rows', () => {
    const out = write('qbo', many, { endingBalance: '5000.00' });
    assert.ok(out.parts.length >= 2);
    const bals = out.parts.map((p) => cents(balamt(p.content)[0]));
    assert.equal(bals[bals.length - 1], 500000);
    for (let i = 1; i < bals.length; i++) assert.equal(bals[i] - bals[i - 1], partSum(out.parts[i].content));
    assert.ok(!out.warnings.includes(SPLIT_RUNNING_TOTAL));
  });
  test('no balance: running total from zero, and the note says parts in order count as one file', () => {
    const out = write('qbo', many, {});
    let run = 0;
    for (const p of out.parts) { run += partSum(p.content); assert.equal(cents(balamt(p.content)[0]), run); }
    assert.ok(out.warnings.includes(SPLIT_RUNNING_TOTAL));
    assert.ok(out.warnings.includes(BALANCE_NOTES.qbo));
  });
  test('typed balance does not change rows, counts or FITIDs of any part', () => {
    const a = write('qbo', many, {});
    const b = write('qbo', many, { endingBalance: '5000.00' });
    assert.equal(a.parts.length, b.parts.length);
    a.parts.forEach((p, i) => assert.equal(strip(p.content), strip(b.parts[i].content)));
  });
});

describe('ledgerbal: every corpus fixture, every OFX target', () => {
  for (const c of CASES) {
    const parsed = parse(c.source, readFixture(c.file), c.options);
    for (const t of OFX_TARGETS) {
      if (UNSUPPORTED.has(`${c.source}>${t}`)) continue;
      test(`${c.file} > ${t}: default output equals the golden (HEAD), a typed balance changes only LEDGERBAL`, () => {
        const def = write(t, parsed.transactions, { sourceId: c.source });
        const golden = readFileSync(join(GOLDEN, `${c.file.replace(/\.csv$/, '')}.${t}`), 'utf8');
        assert.equal(def.content, golden);
        const typed = write(t, parsed.transactions, { sourceId: c.source, endingBalance: '123.45' });
        assert.equal(strip(typed.content), strip(def.content));
        assert.deepEqual(rows(typed.content), rows(def.content));
        assert.equal(balamt(typed.content)[0], '123.45');
        assert.equal(def.balanceFrom, 'rows');
      });
    }
  }
  test('every OFX target is covered', () => {
    for (const t of OFX_TARGETS) assert.ok(TARGETS.some((x) => x.id === t));
  });
});

describe('ledgerbal: review fixes (LEDGERBAL-REVIEW-2026-11-19.md)', () => {
  for (const at of ['creditcard', 'creditline']) {
    test(`${at}: CR suffix is a credit balance (positive), DR is owed (negative), whatever the sign`, () => {
      assert.equal(balamt(write('qbo', tx, { endingBalance: '45.00 CR', accountType: at }).content)[0], '45.00');
      assert.equal(balamt(write('qbo', tx, { endingBalance: '45.00 DR', accountType: at }).content)[0], '-45.00');
      assert.equal(balamt(write('qbo', tx, { endingBalance: '45.00 cr.', accountType: at }).content)[0], '45.00');
      // 2026-11-21 (round 2, checker D4): two sign markers are refused on every account type.
      assert.throws(() => write('qbo', tx, { endingBalance: '(45.00) CR', accountType: at }), (e) => e.code === 'BAD_OPTION');
      assert.throws(() => write('qbo', tx, { endingBalance: '-45.00 DR', accountType: at }), (e) => e.code === 'BAD_OPTION');
      const cr = write('qbo', tx, { endingBalance: '45.00 CR', accountType: at });
      assert.ok(!cr.warnings.some((w) => /You entered a negative balance/.test(w)));
    });
    test(`${at}: a bare minus is a credit balance with a note`, () => {
      const out = write('qbo', tx, { endingBalance: '-340.25', accountType: at });
      assert.equal(balamt(out.content)[0], '340.25');
      assert.ok(out.warnings.includes(cardCreditNote('340.25', 'USD')));
      assert.ok(out.warnings.includes(balanceTypedNote('340.25 USD credit balance', '').replace(/ \.$/, '.')) || out.warnings.some((w) => w === 'This file states the ending balance you entered: 340.25 USD credit balance.'));
      const owed = write('qbo', tx, { endingBalance: '340.25', accountType: at });
      assert.ok(owed.warnings.includes('This file states the ending balance you entered: 340.25 USD owed.'));
      assert.ok(!owed.warnings.some((w) => /You entered a negative balance/.test(w)));
    });
  }
  test('bank: CR and DR keep their meaning (CR money in, DR overdrawn)', () => {
    assert.equal(balamt(write('qbo', tx, { endingBalance: '45.00 CR' }).content)[0], '45.00');
    assert.equal(balamt(write('qbo', tx, { endingBalance: '45.00 DR' }).content)[0], '-45.00');
  });
  test('the typed note names the amount and the currency of the file (EUR)', () => {
    const eur = tx.map((x) => ({ ...x, currency: 'EUR' }));
    for (const t of OFX_TARGETS) {
      const out = write(t, eur, { endingBalance: '500.00' });
      assert.ok(out.warnings.includes(balanceTypedNote('500.00', 'EUR')), t);
    }
  });
  test('card split with a typed balance: the last part ends at minus the owed amount', () => {
    const many = [];
    for (let i = 0; i < 1300; i++) many.push({ date: `2026-${String(1 + Math.floor(i / 120)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')}`, amount: -((i % 9) + 0.5), description: `Charge ${i}`, currency: 'USD' });
    const out = write('qbo', many, { endingBalance: '2500.00', accountType: 'creditcard' });
    assert.ok(out.parts.length >= 2);
    const cents = (v) => Math.round(Number(v) * 100);
    const bals = out.parts.map((p) => cents(balamt(p.content)[0]));
    assert.equal(bals[bals.length - 1], -250000);
    for (let i = 1; i < bals.length; i++) {
      const sum = rows(out.parts[i].content).reduce((a, [amt]) => a + cents(amt), 0);
      assert.equal(bals[i] - bals[i - 1], sum);
    }
  });
  test('byte-limit split (under 1,000 rows, over 350,000 bytes): parts step back to the typed balance', () => {
    const long = 'L'.repeat(250);
    const many = [];
    for (let i = 0; i < 900; i++) many.push({ date: `2026-${String(1 + Math.floor(i / 80)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')}`, amount: (i % 5) - 2 + 0.1, description: `Payee ${i} ${long}`, currency: 'USD' });
    const out = write('qbo', many, { endingBalance: '777.77' });
    assert.ok(out.parts && out.parts.length >= 2, 'expected a byte split');
    const cents = (v) => Math.round(Number(v) * 100);
    const bals = out.parts.map((p) => cents(balamt(p.content)[0]));
    assert.equal(bals[bals.length - 1], 77777);
    for (let i = 1; i < bals.length; i++) assert.equal(bals[i] - bals[i - 1], rows(out.parts[i].content).reduce((a, [amt]) => a + cents(amt), 0));
    for (const p of out.parts) assert.ok(new TextEncoder().encode(p.content).length <= 350000);
  });
});
