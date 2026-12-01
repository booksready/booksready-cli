// camt.052 account reports and camt.054 notifications (2026-11-09).
// Decisions and sources: FORMATS.md (camt.052 and camt.054).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse, write, detectSource } from '../index.js';
import { readFixture } from '../test-support/fixtures.js';

const doc = (ns, body, blocks) => `<?xml version="1.0"?><Document xmlns="urn:iso:std:iso:20022:tech:xsd:${ns}"><${body}><GrpHdr><MsgId>T</MsgId></GrpHdr>${blocks}</${body}></Document>`;
const bal = (code, amt, ind = 'CRDT', dt = '<Dt>2026-01-05</Dt>') => `<Bal><Tp><CdOrPrtry><Cd>${code}</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">${amt}</Amt><CdtDbtInd>${ind}</CdtDbtInd><Dt>${dt}</Dt></Bal>`;
const ntry = (amt, ind, sts = 'BOOK', ref = '', extra = '') => `<Ntry><Amt Ccy="EUR">${amt}</Amt><CdtDbtInd>${ind}</CdtDbtInd><Sts><Cd>${sts}</Cd></Sts><BookgDt><Dt>2026-01-05</Dt></BookgDt>${ref ? `<AcctSvcrRef>${ref}</AcctSvcrRef>` : ''}${extra}</Ntry>`;
const rpt = (inner, id = '1') => `<Rpt><Id>${id}</Id><ElctrncSeqNb>${id}</ElctrncSeqNb><Acct><Id><IBAN>DE89370400440532013000</IBAN></Id><Ccy>EUR</Ccy></Acct>${inner}</Rpt>`;
const r052 = (blocks, v = '08') => doc(`camt.052.001.${v}`, 'BkToCstmrAcctRpt', blocks);
const ntf = (inner) => `<Ntfctn><Id>N</Id><Acct><Id><IBAN>DE89370400440532013000</IBAN></Id><Ccy>EUR</Ccy></Acct>${inner}</Ntfctn>`;
const r054 = (blocks) => doc('camt.054.001.08', 'BkToCstmrDbtCdtNtfctn', blocks);

test('detect: camt.052 and camt.054 are sources now', () => {
  assert.equal(detectSource(readFixture('camt052-intraday.xml')).sourceId, 'camt052');
  assert.equal(detectSource(readFixture('camt054-qr-batch.xml')).sourceId, 'camt054');
});

test('camt.052: OPBD + booked entries = ITBD is checked and passes', () => {
  const r = parse('camt052', r052(rpt(bal('OPBD', '100.00') + bal('ITBD', '130.00', 'CRDT', '<DtTm>2026-01-05T12:00:00</DtTm>') + ntry('50.00', 'CRDT', 'BOOK', 'A1') + ntry('20.00', 'DBIT', 'BOOK', 'A2'))));
  assert.equal(r.transactions.length, 2);
  assert.equal(r.meta.reconciled, true);
  assert.equal(r.meta.statements[0].reconciled, true);
  assert.ok(r.warnings.some((w) => /was checked/.test(w)));
  assert.ok(r.warnings.some((w) => /end-of-day camt\.053 statement, so importing both counts them twice/.test(w)));
});

test('camt.052: a report that does not add up gets a loud WARNING', () => {
  const r = parse('camt052', r052(rpt(bal('OPBD', '100.00') + bal('ITBD', '131.00') + ntry('50.00', 'CRDT', 'BOOK', 'A1') + ntry('20.00', 'DBIT', 'BOOK', 'A2'))));
  assert.equal(r.meta.reconciled, false);
  assert.ok(r.warnings.some((w) => /^WARNING: report 1 .* does not add up.*difference 1\.00/.test(w)));
});

test('camt.052: a report with a pending entry is not checked, even when booked entries would add up', () => {
  const r = parse('camt052', r052(rpt(bal('OPBD', '100.00') + bal('ITBD', '130.00') + ntry('30.00', 'CRDT', 'BOOK', 'A1') + ntry('500.00', 'DBIT', 'PDNG'))));
  assert.equal(r.transactions.length, 1);
  assert.equal(r.meta.statements[0].reconciled, null);
  assert.equal(r.meta.reconciled, false);
  assert.ok(r.warnings.some((w) => /^WARNING: left out 1 entry that is not booked \(1 pending: PDNG -500\.00 EUR\)/.test(w)));
  assert.ok(r.warnings.some((w) => /could not be balance-checked \(entries that are not booked yet\)/.test(w)));
  assert.equal(r.meta.rowsRead, 2);
  assert.equal(r.meta.rowsSkipped, 1);
});

test('camt.052: INFO entries are left out and named', () => {
  const r = parse('camt052', r052(rpt(ntry('30.00', 'CRDT', 'BOOK', 'A1') + ntry('7.00', 'CRDT', 'INFO'))));
  assert.equal(r.transactions.length, 1);
  assert.ok(r.warnings.some((w) => /1 information only/.test(w)));
});

test('camt.052: available balances and a single ITBD never make a check', () => {
  for (const bals of [bal('CLAV', '100.00') + bal('ITAV', '130.00'), bal('ITBD', '130.00'), bal('OPBD', '100.00') + bal('ITAV', '130.00'), bal('OPAV', '100.00') + bal('CLAV', '130.00')]) {
    const r = parse('camt052', r052(rpt(bals + ntry('30.00', 'CRDT', 'BOOK', 'A1'))));
    assert.equal(r.meta.statements[0].reconciled, null, bals);
    assert.ok(r.warnings.some((w) => /could not be balance-checked \(no pair of booked balances\)/.test(w)));
  }
});

test('camt.052: two ITBD are opening and closing by date-time, whatever their file order', () => {
  const late = bal('ITBD', '130.00', 'CRDT', '<DtTm>2026-01-05T16:00:00</DtTm>');
  const early = bal('ITBD', '100.00', 'CRDT', '<DtTm>2026-01-05T08:00:00</DtTm>');
  const r = parse('camt052', r052(rpt(late + early + ntry('30.00', 'CRDT', 'BOOK', 'A1'))));
  assert.equal(r.meta.statements[0].reconciled, true);
  assert.equal(r.meta.statements[0].opening, 100);
});

test('camt.052: Sts without Cd (older versions) is read', () => {
  const x = r052(rpt(`<Ntry><Amt Ccy="EUR">5.00</Amt><CdtDbtInd>DBIT</CdtDbtInd><Sts>BOOK</Sts><BookgDt><Dt>2026-01-05</Dt></BookgDt></Ntry>`), '02');
  const r = parse('camt052', x);
  assert.equal(r.transactions.length, 1);
  assert.equal(r.transactions[0].amount, -5);
});

test('camt.052: a booking repeated in a later report with the same reference is converted once', () => {
  const r = parse('camt052', readFixture('camt052-intraday.xml'));
  assert.deepEqual(r.transactions.map((t) => t.amount), [250, -80.4, -19.9]);
  assert.ok(r.warnings.some((w) => /^WARNING: left out 2 bookings as repeats: .*2026-03-10 250\.00 CHF; 2026-03-10 -80\.40 CHF/.test(w)));
  assert.equal(r.meta.repeatsLeftOut, 2);
  assert.equal(r.meta.statements[0].reconciled, true);
  assert.equal(r.meta.statements[1].reconciled, null);
});

test('camt.052: a repeat without a bank reference is kept with a WARNING', () => {
  const e = ntry('9.00', 'DBIT', 'BOOK', '', '<AddtlNtryInf>Coffee</AddtlNtryInf>');
  const r = parse('camt052', r052(rpt(e, '1') + rpt(e, '2')));
  assert.equal(r.transactions.length, 2);
  assert.ok(r.warnings.some((w) => /^WARNING: 1 booking is identical in every field to a booking in an earlier report of this file but has no real bank reference/.test(w)));
});

test('camt.052: versions outside .02 to .08 get a note', () => {
  const r = parse('camt052', r052(rpt(ntry('1.00', 'CRDT', 'BOOK', 'A')), '10'));
  assert.ok(r.warnings.some((w) => /camt\.052\.001\.10/.test(w)));
});

test('camt.054: no balance check, notice on every result, QR and SCOR references kept', () => {
  const r = parse('camt054', readFixture('camt054-qr-batch.xml'));
  assert.deepEqual(r.transactions.map((t) => t.amount), [120, 75.5, 304.5, 42]);
  assert.deepEqual(r.transactions.map((t) => t.reference), ['000000000000000000000100015', '000000000000000000000100028', '000000000000000000000100031', 'RF00INVOICE4711']);
  assert.equal(r.transactions[0].description, 'QRR reference 000000000000000000000100015');
  assert.equal(r.transactions[2].description, 'Order 88');
  assert.equal(r.meta.reconciled, false);
  assert.ok(r.warnings.some((w) => /carries no balances, so this file was not balance-checked/.test(w)));
  assert.ok(r.warnings.some((w) => /also on the statement.*counts them twice/.test(w)));
  assert.ok(r.warnings.some((w) => /^WARNING: left out 1 entry that is not booked/.test(w)));
});

test('camt.054: a batch whose payments do not add up stays one line', () => {
  const tx = (a) => `<TxDtls><Amt Ccy="EUR">${a}</Amt><CdtDbtInd>CRDT</CdtDbtInd></TxDtls>`;
  const r = parse('camt054', r054(ntf(ntry('100.00', 'CRDT', 'BOOK', 'B1', `<NtryDtls><Btch><NbOfTxs>2</NbOfTxs></Btch>${tx('60.00')}${tx('30.00')}</NtryDtls>`))));
  assert.equal(r.transactions.length, 1);
  assert.equal(r.transactions[0].amount, 100);
  assert.ok(r.warnings.some((w) => /kept as one line/.test(w)));
});

test('camt.052 and camt.054: only the spreadsheet CSV is written', () => {
  for (const [src, f] of [['camt052', 'camt052-intraday.xml'], ['camt054', 'camt054-qr-batch.xml']]) {
    const r = parse(src, readFixture(f));
    assert.ok(write('spreadsheet-csv', r.transactions, { sourceId: src }).content.length > 0);
    for (const t of ['qbo', 'qfx', 'ofx', 'qbo-csv-3', 'qbo-csv-4', 'xero-csv', 'qbo-journal', 'xero-journal']) {
      assert.throws(() => write(t, r.transactions, { sourceId: src }), (e) => e.code === 'NOT_SUPPORTED' && /Only the spreadsheet CSV/.test(e.message), `${src} ${t}`);
      // Also refused when the caller forgets the sourceId.
      assert.throws(() => write(t, r.transactions, {}), (e) => e.code === 'NOT_SUPPORTED', `${src} ${t} no sourceId`);
    }
  }
});

test('wrong file type for each camt reader names the right one', () => {
  const s053 = readFixture('camt053-v08.xml');
  assert.throws(() => parse('camt052', s053), (e) => e.code === 'WRONG_SOURCE' && /camt\.053 statement, not a camt\.052/.test(e.message));
  assert.throws(() => parse('camt054', readFixture('camt052-intraday.xml')), (e) => e.code === 'WRONG_SOURCE' && /camt\.052 account report, not a camt\.054/.test(e.message));
  assert.throws(() => parse('camt053', readFixture('camt054-qr-batch.xml')), (e) => e.code === 'WRONG_SOURCE' && /camt\.054/.test(e.message));
  assert.throws(() => parse('venmo', readFixture('camt054-qr-batch.xml')), (e) => e.code === 'WRONG_SOURCE' && /Choose camt\.054/.test(e.message));
});

test('camt.052: two accounts, one per output, Account option picks the other', () => {
  const other = `<Rpt><Id>9</Id><Acct><Id><IBAN>NL91ABNA0417164300</IBAN></Id><Ccy>EUR</Ccy></Acct>${ntry('1.00', 'CRDT', 'BOOK', 'Z')}</Rpt>`;
  const x = r052(rpt(ntry('2.00', 'CRDT', 'BOOK', 'Y') + ntry('3.00', 'CRDT', 'BOOK', 'W')) + other);
  assert.equal(parse('camt052', x).transactions.length, 2);
  assert.equal(parse('camt052', x, { account: 'NL91ABNA0417164300' }).transactions.length, 1);
});

/* ---------------- fixes from the independent review, round 1 ---------------- */
const ntryR = (amt, ind, ref, info, date = '2026-01-05', sts = '<Sts><Cd>BOOK</Cd></Sts>') => `<Ntry><Amt Ccy="EUR">${amt}</Amt><CdtDbtInd>${ind}</CdtDbtInd>${sts}<BookgDt><Dt>${date}</Dt></BookgDt>${ref ? `<AcctSvcrRef>${ref}</AcctSvcrRef>` : ''}<AddtlNtryInf>${info}</AddtlNtryInf></Ntry>`;
const amounts = (r) => r.transactions.map((t) => `${t.amount} ${t.description}`);

test('F1 (case 1): NONREF on two different payments in two reports: both kept', () => {
  const r = parse('camt052', r052(rpt(ntryR('50.00', 'DBIT', 'NONREF', 'Miete Garage'), '1') + rpt(ntryR('50.00', 'DBIT', 'NONREF', 'Spende Tierheim'), '2')));
  assert.deepEqual(amounts(r), ['-50 Miete Garage', '-50 Spende Tierheim']);
  assert.equal(r.meta.repeatsLeftOut, 0);
});

test('F1 (case 1b): a reused AcctSvcrRef on different payees in two reports: both kept', () => {
  const r = parse('camt052', r052(rpt(ntryR('1.10', 'CRDT', '2024041210041357000', 'Payer A'), '1') + rpt(ntryR('1.10', 'CRDT', '2024041210041357000', 'Payer B'), '2')));
  assert.deepEqual(amounts(r), ['1.1 Payer A', '1.1 Payer B']);
});

test('F1 (case 1c): camt.054 never drops, even identical entries; WARNING only when identical in every field', () => {
  const two = parse('camt054', r054(ntf(ntryR('108.00', 'CRDT', 'NONREF', 'Payer A')) + ntf(ntryR('108.00', 'CRDT', 'NONREF', 'Payer B'))));
  assert.equal(two.transactions.length, 2);
  assert.ok(!two.warnings.some((w) => /identical in every field/.test(w)));
  const same = ntryR('108.00', 'CRDT', 'REAL-1', 'Payer A');
  const dup = parse('camt054', r054(ntf(same) + ntf(same)));
  assert.equal(dup.transactions.length, 2);
  assert.ok(dup.warnings.some((w) => /^WARNING: 1 booking is identical in every field to another booking in this file\. Both were kept/.test(w)));
});

test('F1: placeholders NONREF, NOTPROVIDED, empty and 0 (any case) are no reference: identical entries kept with a WARNING', () => {
  for (const ref of ['NONREF', 'nonref', 'NOTPROVIDED', '', '0']) {
    const e = ntryR('9.00', 'DBIT', ref, 'Coffee');
    const r = parse('camt052', r052(rpt(e, '1') + rpt(e, '2')));
    assert.equal(r.transactions.length, 2, `ref "${ref}"`);
    assert.ok(r.warnings.some((w) => /^WARNING: 1 booking is identical in every field/.test(w)), `ref "${ref}"`);
  }
});

test('F1: same reference but any other field different (TxDtls, value date) is kept', () => {
  const tx = (e2e) => `<NtryDtls><TxDtls><Refs><EndToEndId>${e2e}</EndToEndId></Refs></TxDtls></NtryDtls>`;
  const a = `<Ntry><Amt Ccy="EUR">5.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>2026-01-05</Dt></BookgDt><AcctSvcrRef>R1</AcctSvcrRef>${tx('E1')}</Ntry>`;
  const b = a.replace('E1', 'E2');
  assert.equal(parse('camt052', r052(rpt(a, '1') + rpt(b, '2'))).transactions.length, 2);
  const c = a.replace('</BookgDt>', '</BookgDt><ValDt><Dt>2026-01-06</Dt></ValDt>');
  assert.equal(parse('camt052', r052(rpt(a, '1') + rpt(c, '2'))).transactions.length, 2);
});

test('F1: identical entries inside ONE report are both kept (two real equal payments)', () => {
  const e = ntryR('9.99', 'DBIT', 'R9', 'Netflix');
  assert.equal(parse('camt052', r052(rpt(e + e, '1'))).transactions.length, 2);
});

test('F1 (case 4): full reports A,B then A,B,C with real references: 3 rows, the drop is a WARNING with date and amount', () => {
  const r = parse('camt052', r052(rpt(ntryR('1.00', 'CRDT', 'A', 'a') + ntryR('2.00', 'CRDT', 'B', 'b'), '1') + rpt(ntryR('1.00', 'CRDT', 'A', 'a') + ntryR('2.00', 'CRDT', 'B', 'b') + ntryR('3.00', 'CRDT', 'C', 'c'), '2')));
  assert.deepEqual(r.transactions.map((t) => t.amount), [1, 2, 3]);
  assert.ok(r.warnings.some((w) => /^WARNING: left out 2 bookings as repeats: .*\(2026-01-05 1\.00 EUR; 2026-01-05 2\.00 EUR\)/.test(w)));
  assert.equal(r.meta.repeatsLeftOut, 2);
});

test('F1 (case 2): a whole report repeated exactly with real references: each booking once, both reports checked on their own entries', () => {
  const one = rpt(bal('OPBD', '100.00') + bal('CLBD', '130.00') + ntryR('50.00', 'CRDT', 'A1', 'x') + ntryR('20.00', 'DBIT', 'A2', 'y'), '7');
  const r = parse('camt052', r052(one + one));
  assert.equal(r.transactions.length, 2);
  assert.equal(r.meta.repeatsLeftOut, 2);
  assert.ok(r.warnings.some((w) => /^WARNING: left out 2 bookings as repeats/.test(w)));
});

test('F2 (case 5): ITBD date-time against a date on the same day: check skipped with a reason, no false alarm', () => {
  const r = parse('camt052', r052(rpt(bal('ITBD', '100.00', 'CRDT', '<DtTm>2026-01-05T08:00:00</DtTm>') + bal('ITBD', '130.00', 'CRDT', '<Dt>2026-01-05</Dt>') + ntryR('30.00', 'CRDT', 'A', 'x'))));
  assert.equal(r.meta.statements[0].reconciled, null);
  assert.ok(!r.warnings.some((w) => /does not add up/.test(w)));
  assert.ok(r.warnings.some((w) => /interim balances could not be put in order/.test(w)));
});

test('F2 (case 5b): ITBD with offsets compared as instants (23:30+01:00 is before 23:00Z): check passes', () => {
  const r = parse('camt052', r052(rpt(bal('ITBD', '130.00', 'CRDT', '<DtTm>2026-01-05T23:00:00Z</DtTm>') + bal('ITBD', '100.00', 'CRDT', '<DtTm>2026-01-05T23:30:00+01:00</DtTm>') + ntryR('30.00', 'CRDT', 'A', 'x'))));
  assert.equal(r.meta.statements[0].reconciled, true);
});

test('F2: a tie, or one stamp with an offset and one without, skips the check', () => {
  for (const [d1, d2] of [['<DtTm>2026-01-05T08:00:00</DtTm>', '<DtTm>2026-01-05T08:00:00</DtTm>'], ['<DtTm>2026-01-05T08:00:00Z</DtTm>', '<DtTm>2026-01-05T09:00:00</DtTm>'], ['<Dt>2026-01-05</Dt>', '<Dt>2026-01-05</Dt>']]) {
    const r = parse('camt052', r052(rpt(bal('ITBD', '100.00', 'CRDT', d1) + bal('ITBD', '130.00', 'CRDT', d2) + ntryR('30.00', 'CRDT', 'A', 'x'))));
    assert.equal(r.meta.statements[0].reconciled, null, d1 + d2);
  }
  const days = parse('camt052', r052(rpt(bal('ITBD', '130.00', 'CRDT', '<DtTm>2026-01-06T08:00:00</DtTm>') + bal('ITBD', '100.00', 'CRDT', '<Dt>2026-01-05</Dt>') + ntryR('30.00', 'CRDT', 'A', 'x'))));
  assert.equal(days.meta.statements[0].reconciled, true);
});

test('F3 (3 decimals): an unreadable booked entry is left out with a WARNING naming it and showing the raw amount', () => {
  for (const [kind, x] of [['camt052', r052(rpt(ntryR('1.234', 'CRDT', 'A', 'x')))], ['camt054', r054(ntf(ntryR('1.234', 'CRDT', 'A', 'x')))]]) {
    const r = parse(kind, x);
    assert.equal(r.transactions.length, 0);
    assert.ok(r.warnings.some((w) => /^WARNING: booked entry 1 of .* \(amount "1\.234 EUR", CRDT\) was left out: its amount could not be read/.test(w)), kind);
  }
  const usd = parse('camt052', r052(rpt(ntryR('1.00', 'CRDT', 'A', 'x').replace('Ccy="EUR"', 'Ccy="USD"') + ntryR('2.00', 'CRDT', 'B', 'y'))));
  assert.ok(usd.warnings.some((w) => /^WARNING: booked entry 1 .*\(amount "1\.00 USD", CRDT\) was left out: it is in USD but the account is in EUR/.test(w)));
});

test('F5: an entry with a currency but no date: the error names the missing date, not the currency', () => {
  const x = doc('camt.054.001.08', 'BkToCstmrDbtCdtNtfctn', '<Ntfctn><Id>N</Id><Acct><Id><IBAN>SE4550000000058398257466</IBAN></Id></Acct><Ntry><Amt Ccy="SEK">10.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Sts><Cd>BOOK</Cd></Sts></Ntry></Ntfctn>');
  const r = parse('camt054', x);
  assert.equal(r.transactions.length, 0);
  assert.ok(r.warnings.some((w) => /^WARNING: booked entry 1 .* was left out: it has no booking date or value date/.test(w)));
});

test('F6: version .001.01 (V01 body) is refused by name, and detection agrees', () => {
  const v1 = '<?xml version="1.0"?><Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.052.001.01"><BkToCstmrAcctRptV01><GrpHdr><MsgId>T</MsgId></GrpHdr></BkToCstmrAcctRptV01></Document>';
  const d = detectSource(v1);
  assert.ok(!d.sourceId);
  assert.match(d.reason, /camt\.052 file in version \.001\.01.*version \.001\.01 is not supported/);
  assert.throws(() => parse('camt052', v1), (e) => e.code === 'WRONG_SOURCE' && /version \.001\.01 is not supported/.test(e.message));
  assert.throws(() => parse('auto', v1), (e) => /version \.001\.01 is not supported/.test(e.message));
  const v1n = v1.replace(/camt\.052/g, 'camt.054').replace(/BkToCstmrAcctRptV01/g, 'BkToCstmrDbtCdtNtfctnV01');
  assert.throws(() => parse('camt054', v1n), (e) => /camt\.054 file in version \.001\.01/.test(e.message));
});

test('pending in report 1, booked in report 2: one row', () => {
  const r = parse('camt052', r052(rpt(ntryR('5.00', 'DBIT', 'P', 'p', '2026-01-05', '<Sts><Cd>PDNG</Cd></Sts>'), '1') + rpt(ntryR('5.00', 'DBIT', 'P', 'p'), '2')));
  assert.equal(r.transactions.length, 1);
});

/* ---------------- fixes from the independent review, round 2 ---------------- */
const E2 = ({ amt = '50.00', ind = 'DBIT', ref = 'R1', ntryRef = '', info = 'Pay' } = {}) =>
  `<Ntry>${ntryRef ? `<NtryRef>${ntryRef}</NtryRef>` : ''}<Amt Ccy="EUR">${amt}</Amt><CdtDbtInd>${ind}</CdtDbtInd><Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>2026-01-05</Dt></BookgDt>${ref ? `<AcctSvcrRef>${ref}</AcctSvcrRef>` : ''}<AddtlNtryInf>${info}</AddtlNtryInf></Ntry>`;

test('R2-1: near-twin (same AcctSvcrRef, date, amount; NtryRef differs) is kept with a WARNING listing it', () => {
  const r = parse('camt052', r052(rpt(E2({ ntryRef: '1' }), '1') + rpt(E2({ ref: 'R0', amt: '9.00', ntryRef: '1' }) + E2({ ntryRef: '2' }), '2')));
  assert.equal(r.transactions.length, 3);
  assert.equal(r.meta.nearRepeatsKept, 1);
  assert.equal(r.meta.repeatsLeftOut, 0);
  assert.ok(r.warnings.some((w) => /^WARNING: 1 booking shares a bank reference, booking date and amount with a booking in an earlier report of this file but differs in other fields \(2026-01-05 -50\.00 EUR\)\. Both were kept\. If your bank repeats bookings in every report, delete the copies by hand\./.test(w)));
});

test('R2-1: same reference and date but other amount or direction is no near-twin; same report is no near-twin; camt.054 unchanged', () => {
  const a = parse('camt052', r052(rpt(E2(), '1') + rpt(E2({ amt: '51.00' }), '2')));
  assert.equal(a.meta.nearRepeatsKept, 0);
  const b = parse('camt052', r052(rpt(E2(), '1') + rpt(E2({ ind: 'CRDT' }), '2')));
  assert.equal(b.meta.nearRepeatsKept, 0);
  const c = parse('camt052', r052(rpt(E2({ info: 'A' }) + E2({ info: 'B' }), '1')));
  assert.equal(c.meta.nearRepeatsKept, 0);
  const d = parse('camt054', r054(ntf(E2({ info: 'A' })) + ntf(E2({ info: 'B' }))));
  assert.equal(d.transactions.length, 2);
  assert.ok(!d.warnings.some((w) => /shares a bank reference/.test(w)));
});

test('R2-1: an exact repeat with a real reference is still dropped (rule unchanged), not also counted as a near-twin', () => {
  const r = parse('camt052', r052(rpt(E2(), '1') + rpt(E2(), '2')));
  assert.equal(r.transactions.length, 1);
  assert.equal(r.meta.repeatsLeftOut, 1);
  assert.equal(r.meta.nearRepeatsKept, 0);
});

test('R2-3: NtryRef alone is no reference: two equal fees with NtryRef 1 and NONREF in two reports are both kept, with the identical-entry WARNING', () => {
  const e = E2({ ref: 'NONREF', ntryRef: '1', amt: '2.50', info: 'Parkhaus' });
  const r = parse('camt052', r052(rpt(e, '1') + rpt(e, '2')));
  assert.equal(r.transactions.length, 2);
  assert.equal(r.meta.repeatsLeftOut, 0);
  assert.ok(r.warnings.some((w) => /^WARNING: 1 booking is identical in every field .* no real bank reference/.test(w)));
  const only = E2({ ref: '', ntryRef: 'N-77' });
  const r2 = parse('camt052', r052(rpt(only, '1') + rpt(only, '2')));
  assert.equal(r2.transactions.length, 2);
});
