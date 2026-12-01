// Excel reader round 4: the engine side.
// - Lines above the chosen header row that hold a date and an amount are named in a note (check point 4).
// - "You chose" a date order only when the caller did not flag it as the browser language's default (N5).
// - The "decimal commas" currency signal only when the amounts are written with a comma, or, for a sheet,
//   when the caller says a text cell writes one (sheetCommaText) (N5).
import test from 'node:test';
import assert from 'node:assert/strict';
import { parse } from '../index.js';

test('check point 4: lines above the header row with a date and an amount are named', () => {
  const csv = '2026-11-20,PAY,,1500.00\n2026-11-13,REFUND,,250.75\nCard,Visa,Debit,Held\n2026-11-05,RENT,900.00,\n2026-11-03,GROCER,20.00,\n';
  const r = parse('generic-bank', csv, { invertSign: false });
  assert.ok(r.warnings.some((w) => w === '2 line(s) above the column header row hold a date and an amount and were not read: 2026-11-20, PAY, 1500.00; 2026-11-13, REFUND, 250.75. Lines above the header row are never converted. If any of them is a transaction, move it below the header row and convert again.'), JSON.stringify(r.warnings));
  // Title, account and period lines (no amount beside a date) give no note.
  const plain = 'Account statement\nAccount,DE89 3704 0044 0532 0130 00\nFrom,2026-11-01,To,2026-11-30\nDate,Description,Amount\n2026-11-03,RENT,-900.00\n2026-11-05,SHOP,-20.50\n';
  const p = parse('generic-bank', plain, { invertSign: false });
  assert.ok(!p.warnings.some((w) => /above the column header row/.test(w)), JSON.stringify(p.warnings));
  assert.equal(p.transactions.length, 2);
});

test('N5: "You chose" only for a date order the visitor chose', () => {
  const csv = 'Date,Description,Amount\n03/11/2026,RENT,-900\n13/11/2026,PAY,1500\n';
  const loc = parse('generic-bank', csv, { invertSign: false, dateOrder: 'mdy', dateOrderFromLocale: true });
  assert.ok(loc.warnings.includes('Dates in this file are read as day/month/year because "13/11/2026" can only be read that way.'), JSON.stringify(loc.warnings));
  assert.ok(!loc.warnings.some((w) => /You chose/.test(w)));
  const chose = parse('generic-bank', csv, { invertSign: false, dateOrder: 'mdy' });
  assert.ok(chose.warnings.some((w) => /^You chose month\/day\/year, but dates in this file such as "13\/11\/2026" can only be day\/month\/year/.test(w)));
});

test('N5: "decimal commas" only when the amounts are written with a comma', () => {
  const note = (r) => r.warnings.find((w) => /does not say which currency/.test(w)) || '';
  // Written with commas: the signal stays.
  assert.match(note(parse('generic-bank', 'Date;Text;Amount\n2026-11-03;A;-900,00\n2026-11-05;B;-20,50\n', { invertSign: false })), /Its decimal commas suggest/);
  // Answered "," with no comma in the amounts: no signal.
  assert.doesNotMatch(note(parse('generic-bank', 'Buchungstag;Verwendungszweck;Betrag\n03.11.2026;MIETE;-1.234\n05.11.2026;LADEN;-2.500\n', { invertSign: false, decimal: ',' })), /decimal commas/);
  // A sheet: its number cells are written with the separator, so only sheetCommaText counts.
  const sheet = 'Date,Description,Amount\n2026-11-03,A,"-900,5"\n2026-11-05,B,"-20,5"\n';
  assert.doesNotMatch(note(parse('generic-bank', sheet, { invertSign: false, decimal: ',', sheetText: true })), /decimal commas/);
  assert.match(note(parse('generic-bank', sheet, { invertSign: false, decimal: ',', sheetText: true, sheetCommaText: true })), /Its decimal commas suggest/);
  assert.throws(() => parse('generic-bank', sheet, { sheetCommaText: 'yes' }), (e) => e.code === 'BAD_OPTION');
});
