// Identical data rows are all kept.
// Before 2026-11-26 the repeated-header check read cells as US dates and
// dot-decimal amounts only, so a second identical "15.10.2026;...;-3,50 €"
// row was dropped as a repeated header while the same rows on 05.10 were kept.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../index.js';

const eur = (c) => `${c < 0 ? '-' : ''}${Math.floor(Math.abs(c) / 100)},${String(Math.abs(c) % 100).padStart(2, '0')} €`;
const plainComma = (c) => (c / 100).toFixed(2).replace('.', ',');
const usd = (c) => (c / 100).toFixed(2);
const SHAPES = {
  'DD.MM.YYYY, "€" amounts': { d: (dd) => `${dd}.10.2026`, m: eur, sep: ';', o: { dateOrder: 'dmy', decimal: ',' } },
  'DD.MM.YY, comma amounts': { d: (dd) => `${dd}.10.26`, m: plainComma, sep: ';', o: { dateOrder: 'dmy', decimal: ',' } },
  'DD/MM/YYYY, "€" amounts': { d: (dd) => `${dd}/10/2026`, m: eur, sep: ';', o: { dateOrder: 'dmy', decimal: ',' } },
  'DD-MM-YYYY, comma amounts': { d: (dd) => `${dd}-10-2026`, m: plainComma, sep: ';', o: { dateOrder: 'dmy', decimal: ',' } },
  'DD/MM/YYYY, dot amounts': { d: (dd) => `${dd}/10/2026`, m: usd, sep: ',', o: { dateOrder: 'dmy' } },
  'MM/DD/YYYY, dot amounts': { d: (dd) => `10/${dd}/2026`, m: usd, sep: ',', o: {} },
  'ISO, dot amounts': { d: (dd) => `2026-10-${dd}`, m: usd, sep: ',', o: {} },
  'ISO, "€" amounts': { d: (dd) => `2026-10-${dd}`, m: eur, sep: ';', o: { decimal: ',' } },
};

// 28 shop rows plus two identical coffees on `day`. With a balance column the
// two coffees differ in the balance, as on a real statement.
function file(s, day, balance) {
  const lines = [(balance ? ['Date', 'Description', 'Amount', 'Balance'] : ['Date', 'Description', 'Amount']).join(s.sep)];
  let b = 100000;
  for (let i = 1; i <= 28; i++) {
    const dd = String(i).padStart(2, '0');
    b -= 100 + i;
    lines.push([s.d(dd), `SHOP ${i}`, s.m(-(100 + i)), ...(balance ? [s.m(b)] : [])].join(s.sep));
    if (dd === day) for (let k = 0; k < 2; k++) { b -= 350; lines.push([s.d(dd), 'COFFEE', s.m(-350), ...(balance ? [s.m(b)] : [])].join(s.sep)); }
  }
  return lines.join('\n') + '\n';
}

describe('two identical coffees are both kept, whatever the day', () => {
  for (const [name, s] of Object.entries(SHAPES)) {
    for (const balance of [false, true]) {
      for (const day of ['05', '15', '28']) {
        test(`${name}, ${balance ? 'with' : 'no'} balance column, day ${day}`, () => {
          const r = parse('generic-bank', file(s, day, balance), s.o);
          assert.equal(r.transactions.length, 30);
          assert.equal(r.transactions.filter((t) => /COFFEE/.test(t.description)).length, 2);
          assert.equal(r.meta.rowsRead, 30);
          assert.ok(!r.warnings.some((w) => /header row appears/.test(w)), r.warnings.join(' | '));
          // Without a balance column the two coffees match in every cell, so
          // the copy note names the second one (review section 5). With a
          // balance column they differ, so there is no copy note.
          const copy = r.warnings.filter((w) => /is an exact copy of an earlier row in every column/.test(w));
          assert.equal(copy.length, balance ? 0 : 1, r.warnings.join(' | '));
          if (!balance) assert.match(copy[0], /^Row \d+ \([^)]*COFFEE[^)]*\) is an exact copy of an earlier row in every column\. Both were kept, because two identical payments on one day can be real\. If part of an export was pasted in twice, delete the copy and convert again\.$/);
          // Two isolated coffees never make the file free.
          assert.notEqual(r.meta.copiesUnproven, true);
        });
      }
    }
  }
});

describe('an exact copy of a whole row (balance too) is kept and is not called a header', () => {
  const H = 'Datum;Text;Betrag;Saldo';
  let b = 100000;
  const data = Array.from({ length: 20 }, (_, i) => { b -= 125 + i; return `${String(i + 1).padStart(2, '0')}.10.2026;KARTE ${i + 1};${eur(-(125 + i))};${eur(b)}`; });
  for (const at of [4, 14]) {
    test(`row ${at + 1} pasted twice`, () => {
      const t = [H, ...data]; t.splice(at + 2, 0, data[at]);
      const r = parse('generic-bank', t.join('\n') + '\n', { dateOrder: 'dmy', decimal: ',' });
      assert.equal(r.transactions.length, 21);
      assert.ok(!r.warnings.some((w) => /header row appears/.test(w)), r.warnings.join(' | '));
      assert.ok(r.warnings.some((w) => w.startsWith(`Row ${at + 3} (${data[at].split(';').join(', ')}) is an exact copy of an earlier row in every column.`)), r.warnings.join(' | '));
    });
  }
  test('three copies of row 15: all three kept', () => {
    const t = [H, ...data]; t.splice(16, 0, data[14], data[14]);
    assert.equal(parse('generic-bank', t.join('\n') + '\n', { dateOrder: 'dmy', decimal: ',' }).transactions.length, 22);
  });
});

describe('repeated header rows are still dropped, with the header note', () => {
  const H = 'Datum;Text;Betrag;Saldo';
  let b = 100000;
  const data = Array.from({ length: 20 }, (_, i) => { b -= 125 + i; return `${String(i + 1).padStart(2, '0')}.10.2026;KARTE ${i + 1};${eur(-(125 + i))};${eur(b)}`; });
  const run = (lines) => parse('generic-bank', lines.join('\n') + '\n', { dateOrder: 'dmy', decimal: ',' });
  test('header repeated mid-file', () => {
    const r = run([H, ...data.slice(0, 10), H, ...data.slice(10)]);
    assert.equal(r.transactions.length, 20);
    assert.ok(r.warnings.some((w) => /header row appears 2 times/.test(w)));
  });
  test('title and header both repeated', () => {
    const T = 'Umsaetze;Girokonto;Max Muster';
    const r = run([T, H, ...data.slice(0, 10), T, H, ...data.slice(10)]);
    assert.equal(r.transactions.length, 20);
    assert.ok(r.warnings.some((w) => /header row appears/.test(w)));
  });
  test('a header with a date in a cell, below a title, repeated: header note, not a row note (R7-N3 nit)', () => {
    const T = 'Umsaetze;Girokonto;Max Muster';
    const HD = 'Datum;Text;Betrag;Saldo am 31.10.2026';
    const r = run([T, HD, ...data.slice(0, 10), HD, ...data.slice(10)]);
    assert.equal(r.transactions.length, 20);
    assert.ok(r.warnings.some((w) => /header row appears 2 times/.test(w)), r.warnings.join(' | '));
    assert.ok(!r.warnings.some((w) => /exact cop|by hand/.test(w)));
  });
});

// Review of 5df5569, the
// review's made-up files.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const RV = path.join(path.dirname(fileURLToPath(import.meta.url)), 'repro', 'dup-rows');
const rv = (f) => parse('generic-bank', fs.readFileSync(path.join(RV, f), 'utf8'), { dateOrder: 'dmy', decimal: ',' });
const sum = (r) => r.transactions.reduce((a, t) => a + Math.round(t.amount * 100), 0);
const bal = (r) => r.transactions.filter((t) => /kontostand|saldo|solde/i.test(t.description));

describe('dup-rows review must-fix 1: a copy of a line above the header row is never booked', () => {
  test('mf1: dated Kontostand line above the header, export pasted twice', () => {
    const r = rv('mf1-preamble-balance-pasted-twice.csv');
    assert.equal(r.transactions.length, 30);
    assert.equal(sum(r), -3465);
    assert.equal(r.meta.rowsRead, 30);
    assert.equal(bal(r).length, 0);
  });
  test('rv-de-pasted-n30-bal-33: preamble Kontostand never booked', () => {
    const r = rv('rv-de-pasted-n30-bal-33.csv');
    assert.equal(bal(r).length, 0);
    assert.equal(r.meta.rowsRead, 60);
  });
  test('a copy of a preamble line that is not right after a repeated header is left out too', () => {
    const lines = ['Umsatzanzeige;Girokonto', '31.10.2026;Kontostand;98.750,00', 'Buchungstag;Verwendungszweck;Betrag', '14.10.2026;KARTE 1;-1,01', '31.10.2026;Kontostand;98.750,00', '15.10.2026;KARTE 2;-1,02'];
    const r = parse('generic-bank', lines.join('\n') + '\n', { dateOrder: 'dmy', decimal: ',' });
    assert.deepEqual(r.transactions.map((t) => Math.round(t.amount * 100)), [-101, -102]);
    assert.equal(r.meta.rowsRead, 2);
  });
});

describe('dup-rows review must-fix 2: dated balance and total lines in de, fr, es, nl are left out', () => {
  test('mf2: Neuer Kontostand at the end of each pasted export, both copies left out', () => {
    const r = rv('mf2-footer-balance-pasted-twice.csv');
    assert.equal(r.transactions.length, 30);
    assert.equal(sum(r), -3465);
    assert.ok(r.warnings.some((w) => w.startsWith('Left out 2 line(s) that hold only a balance or a total: 31.10.2026 Neuer Kontostand; 31.10.2026 Neuer Kontostand.')), r.warnings.join(' | '));
  });
  test('rv-nl-pasted-n50-nobal-23: Beginsaldo and Eindsaldo never booked', () => {
    const r = rv('rv-nl-pasted-n50-nobal-23.csv');
    assert.equal(bal(r).length, 0);
    assert.ok(r.warnings.some((w) => /^Left out 2 line\(s\) that hold only a balance or a total: 24-10-2026 Eindsaldo; 24-10-2026 Eindsaldo\./.test(w)));
  });
  test('rv-de-pasted-n50-nobal-89: no balance line booked', () => assert.equal(bal(rv('rv-de-pasted-n50-nobal-89.csv')).length, 0));
  const words = ['Kontostand', 'Alter Kontostand', 'Neuer Kontostand', 'Anfangssaldo', 'Endsaldo', 'Saldo', 'Summe', 'Übertrag', 'Solde', 'Solde initial', 'Solde final', 'Saldo inicial', 'Saldo final', 'Beginsaldo', 'Eindsaldo', 'Totaal', 'NEUER KONTOSTAND', 'übertrag'];
  for (const w of words) {
    test(`"${w}" as the whole description is left out`, () => {
      const r = parse('generic-bank', `Buchungstag;Verwendungszweck;Betrag\n14.10.2026;KARTE 1;-1,01\n31.10.2026;${w};98.750,00\n15.10.2026;KARTE 2;-1,02\n`, { dateOrder: 'dmy', decimal: ',' });
      assert.equal(r.transactions.length, 2);
      assert.ok(r.warnings.some((x) => x.startsWith('Left out 1 line(s) that hold only a balance or a total')));
    });
  }
  for (const w of ['Saldo Miete Oktober', 'Kontostand Abfrage Gebuehr', 'TOTAL', 'Solde carte cadeau']) {
    test(`"${w}" stays a transaction`, () => {
      const r = parse('generic-bank', `Buchungstag;Verwendungszweck;Betrag\n14.10.2026;KARTE 1;-1,01\n31.10.2026;${w};-5,00\n15.10.2026;KARTE 2;-1,02\n`, { dateOrder: 'dmy', decimal: ',' });
      assert.equal(r.transactions.length, 3);
    });
  }
});

describe('dup-rows review must-fix 3: exact-copy note and the pasted-export flag', () => {
  test('mf3: whole export pasted twice, no balance: plural note, header sentence, copiesUnproven', () => {
    const r = rv('mf3-export-pasted-twice-no-balance.csv');
    assert.equal(r.transactions.length, 60);
    assert.ok(r.warnings.includes('30 rows are exact copies of earlier rows in every column (the first is row 33: 01.10.2026, KARTE 1, -1,01). They were all kept, because two identical payments on one day can be real. If part of an export was pasted in twice, delete the copies and convert again.'), r.warnings.join(' | '));
    assert.ok(r.warnings.includes('The column header row appears 2 times, so this file looks like several exports pasted together. The extra header rows were ignored. The column header row also repeats, which usually means an export was pasted in twice, so check the copies first.'));
    assert.equal(r.meta.copiesUnproven, true);
  });
  test('rv-de-pasted-n30-nobal-51: copiesUnproven', () => assert.equal(rv('rv-de-pasted-n30-nobal-51.csv').meta.copiesUnproven, true));
  test('rv-de-pasted-n30-bal-33 has a balance column: copy note, no copiesUnproven', () => {
    const r = rv('rv-de-pasted-n30-bal-33.csv');
    assert.ok(r.warnings.some((w) => /^30 rows are exact copies of earlier rows in every column/.test(w)));
    assert.notEqual(r.meta.copiesUnproven, true);
  });
  const base = (n) => Array.from({ length: n }, (_, i) => `${String(i + 1).padStart(2, '0')}.10.2026;KARTE ${i + 1};-${i + 1},25`);
  const run = (lines) => parse('generic-bank', ['Datum;Text;Betrag', ...lines].join('\n') + '\n', { dateOrder: 'dmy', decimal: ',' });
  test('3 rows repeating an earlier run in order, no header repeat: copiesUnproven', () => {
    const d = base(20);
    assert.equal(run([...d, d[4], d[5], d[6]]).meta.copiesUnproven, true);
  });
  test('2 rows repeating an earlier run: not set', () => {
    const d = base(20);
    assert.notEqual(run([...d, d[4], d[5]]).meta.copiesUnproven, true);
  });
  test('3 isolated copies out of order: not set', () => {
    const d = base(20);
    assert.notEqual(run([...d, d[6], d[2], d[11]]).meta.copiesUnproven, true);
  });
  test('one row three more times: not a run, not set', () => {
    const d = base(20);
    assert.notEqual(run([...d, d[4], d[4], d[4]]).meta.copiesUnproven, true);
  });
  test('rows that differ in one cell are not copies: no note', () => {
    const r = parse('generic-bank', 'Datum;Text;Betrag;Ref\n15.10.2026;COFFEE;-3,50;A1\n15.10.2026;COFFEE;-3,50;A2\n16.10.2026;X;-1,00;A3\n', { dateOrder: 'dmy', decimal: ',' });
    assert.ok(!r.warnings.some((w) => /exact cop/.test(w)));
  });
  test('header repeated with no copy rows: header note unchanged, not set', () => {
    const d = base(20);
    const r = run([...d.slice(0, 10), 'Datum;Text;Betrag', ...d.slice(10)]);
    assert.ok(r.warnings.includes('The column header row appears 2 times, so this file looks like several exports pasted together. The extra header rows were ignored.'));
    assert.notEqual(r.meta.copiesUnproven, true);
  });
});
