// Regression tests for the 2026-11-17 import-proof findings (FORMATS.md,
// Part 3). Every input is synthetic, shaped like the repro files of that run.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parse, write, convert } from '../index.js';
import { QBO_ONLINE_MAX_BYTES, ACCOUNT_ID_NOTE, ACCOUNT_ID_UNUSABLE, defaultAcctId, cleanAccountId } from '../src/targets/ofx.js';
import { asciiText } from '../src/targets/common.js';

const acct = (out) => /<ACCTID>([^<]+)</.exec(out.content)[1];
const lines = (r) => r.transactions.map((t) => [t.date, Math.round(t.amount * 100)]);
const has = (warnings, s) => warnings.some((w) => w.includes(s));

describe('ACCTID (high)', () => {
  const a = 'Date,Description,Amount\n03/02/2026,COFFEE,-4.50\n03/03/2026,PAYROLL,1500.00\n';
  const b = 'Date,Description,Amount\n04/02/2026,RENT,-1200.00\n04/04/2026,REFUND,25.00\n';
  test('stable default: one account\'s monthly files keep one id, the same as before for checking', () => {
    const x = convert('generic-bank', a, 'qbo', { invertSign: false, dateOrder: 'mdy' });
    const y = convert('generic-bank', b, 'qbo', { invertSign: false, dateOrder: 'mdy' });
    assert.equal(acct(x), acct(y));
    assert.equal(acct(x), defaultAcctId('generic-bank', 'USD', 'CHECKING'));
    assert.match(acct(x), /^BI[0-9A-F]{10}$/);
    assert.ok(x.warnings.includes(ACCOUNT_ID_NOTE));
    for (const t of ['qfx', 'ofx']) assert.equal(acct(convert('generic-bank', a, t, { dateOrder: 'mdy', invertSign: false })), acct(x));
  });
  test('a card account and a checking account from one source differ', () => {
    // A card account type with a file of unknown layout asks the sign
    // question (second check, N1); answered here.
    const card = convert('generic-bank', a, 'qbo', { dateOrder: 'mdy', invertSign: false, accountType: 'creditcard', invertSign: false });
    assert.notEqual(acct(card), acct(convert('generic-bank', a, 'qbo', { dateOrder: 'mdy', invertSign: false })));
  });
  test('accountId wins and silences the note; statements keep their account number', () => {
    const x = convert('generic-bank', a, 'qbo', { invertSign: false, dateOrder: 'mdy', accountId: 'Chase 1234' });
    assert.equal(acct(x), 'CHASE1234'); // upper case since 2026-11-18 (D9)
    assert.ok(!x.warnings.includes(ACCOUNT_ID_NOTE));
    const sta = ':20:R\n:25:NL81ASNB9999999999\n:28C:1/1\n:60F:C260401EUR100,00\n:61:2604010401D25,00NTRFNONREF\n:86:x\n:62F:C260401EUR75,00\n-\n';
    const s2 = convert('mt940', sta, 'qbo', {});
    assert.equal(acct(s2), 'NL81ASNB9999999999EUR');
    assert.ok(!s2.warnings.includes(ACCOUNT_ID_NOTE));
  });
  test('a bank CSV with one own-account number column uses it like a statement', () => {
    const lloyds = 'Transaction Date,Transaction Type,Sort Code,Account Number,Transaction Description,Debit Amount,Credit Amount,Balance\n07/02/2026,FPI,30-94-57,12345678,SALARY ACME LTD,,3706.43,8033.95\n08/02/2026,DEB,30-94-57,12345678,TESCO,12.00,,8021.95\n';
    const x = convert('generic-bank', lloyds, 'qbo', { dateOrder: 'dmy', currency: 'GBP' });
    assert.equal(acct(x), '12345678GBP');
    assert.ok(!x.warnings.includes(ACCOUNT_ID_NOTE));
  });
  test('note 10: an unusable value says so; long nicknames keep their start, numbers their end', () => {
    const x = convert('generic-bank', a, 'qbo', { invertSign: false, dateOrder: 'mdy', accountId: '★★' });
    assert.ok(x.warnings.includes(ACCOUNT_ID_UNUSABLE) && !x.warnings.includes(ACCOUNT_ID_NOTE));
    // 2026-11-18 (D9): the start plus a hash of the whole value.
    assert.match(cleanAccountId('Mein Konto Übersicht 2026 Geschäft').id, /^MEINKONTOUBERSI[0-9A-F]{7}$/);
    assert.equal(cleanAccountId('1234567890123456789012345').id, '4567890123456789012345');
  });
  test('every split part shares the id of the full file', () => {
    let csv = 'Date,Description,Amount\n';
    for (let i = 0; i < 1500; i++) csv += `03/${String(1 + (i % 28)).padStart(2, '0')}/2026,SHOP ${i},-${(i % 90) + 1}.25\n`;
    const out = convert('generic-bank', csv, 'qbo', { dateOrder: 'mdy' });
    assert.ok(out.parts.length >= 2);
    for (const p of out.parts) assert.equal(acct(p), acct(out));
  });
});

describe('QBO split threshold (medium)', () => {
  test('350,000 bytes, and no part above it', () => {
    assert.equal(QBO_ONLINE_MAX_BYTES, 350000);
    let csv = 'Date,Description,Amount\n';
    const long = 'X'.repeat(200);
    for (let i = 0; i < 1500; i++) csv += `03/${String(1 + (i % 28)).padStart(2, '0')}/2026,SHOP ${i} ${long},-${(i % 90) + 1}.25\n`;
    const out = convert('generic-bank', csv, 'qbo', { dateOrder: 'mdy', includeFeesAsSeparateRows: false });
    assert.ok(out.parts.length >= 2);
    for (const p of out.parts) assert.ok(new TextEncoder().encode(p.content).length <= 350000);
    assert.ok(has(out.warnings, '350 KB (350,000 bytes)'));
  });
});

describe('generic bank CSV', () => {
  test('M-2 ING NL "Af Bij" sets the sign', () => {
    const csv = '"Datum","Naam / Omschrijving","Rekening","Tegenrekening","Code","Af Bij","Bedrag (EUR)","MutatieSoort","Mededelingen"\n"20260213","Albert Heijn 1016","NL99INGB9999999999","","BA","Af","12,50","Betaalautomaat","Pasvolgnr 001"\n"20260214","Salaris ACME BV","NL99INGB9999999999","NL20RABO0123456789","OV","Bij","2500,00","Overschrijving","Februari"\n';
    const r = parse('generic-bank', csv, { dateOrder: 'dmy', decimal: ',' });
    assert.deepEqual(lines(r), [['2026-02-13', -1250], ['2026-02-14', 250000]]);
    assert.equal(r.transactions[0].currency, 'EUR');
  });
  test('M-3 Knab CreditDebet C/D, counterparty as payee, Valutacode currency', () => {
    const csv = 'KNAB EXPORT;;;;;;\nRekeningnummer;Transactiedatum;Valutacode;CreditDebet;Bedrag;Tegenrekeningnummer;Tegenrekeninghouder;Omschrijving\n"NL99KNAB9999999999";"21-06-2026";"EUR";"D";"827,75";"FR99";"PAYEE NAME";"Tresorie"\n"NL99KNAB9999999999";"22-06-2026";"EUR";"C";"100,00";"NL20";"KLANT BV";"Factuur 7"\n';
    const r = parse('auto', csv, { dateOrder: 'mdy', decimal: ',' });
    assert.equal(r.meta.sourceId, 'generic-bank');
    assert.deepEqual(lines(r), [['2026-06-21', -82775], ['2026-06-22', 10000]]);
    assert.equal(r.transactions[0].counterparty, 'PAYEE NAME');
    assert.equal(r.transactions[0].description, 'Tresorie');
    const q = write('qbo', r.transactions, { sourceId: 'generic-bank' });
    assert.match(q.content, /<NAME>PAYEE NAME<\/NAME>\r\n<MEMO>Tresorie<\/MEMO>/);
    assert.match(q.content, /<CURDEF>EUR/);
  });
  test('Navy Federal style "Credit Debit Indicator"', () => {
    const csv = 'Posting Date,Transaction Date,Amount,Credit Debit Indicator,Description\n03/02/2026,03/02/2026,12.00,Debit,CAFE\n03/03/2026,03/03/2026,100.00,Credit,DEPOSIT\n';
    assert.deepEqual(lines(parse('generic-bank', csv, { dateOrder: 'mdy' })), [['2026-03-02', -1200], ['2026-03-03', 10000]]);
  });
  test('M-9 an indicator row is not flipped again by invertSign', () => {
    const csv = 'Transaction Date,Clearing Date,Description,Merchant,Category,Type,Amount (USD),Purchased By\n03/02/2026,03/03/2026,CAFE 1 MAIN ST,Cafe,Restaurants,Purchase,12.00,CARD HOLDER\n03/20/2026,03/21/2026,APPLE STORE REFUND,Apple Store,Other,Credit,-25.99,CARD HOLDER\n03/25/2026,03/25/2026,ACH DEPOSIT INTERNET TRANSFER,Payment,Payment,Payment,-100.00,CARD HOLDER\n';
    const r = parse('generic-bank', csv, { dateOrder: 'mdy', invertSign: true });
    assert.deepEqual(lines(r), [['2026-03-02', -1200], ['2026-03-20', 2599], ['2026-03-25', 10000]]);
    const cap = 'Account Number,Transaction Date,Transaction Amount,Transaction Type,Transaction Description\n3601,02/02/26,372.19,Debit,HOME DEPOT\n3601,02/03/26,50.00,Credit,REFUND\n';
    const c = parse('generic-bank', cap, { dateOrder: 'mdy', invertSign: true });
    assert.deepEqual(lines(c), [['2026-02-02', -37219], ['2026-02-03', 5000]]);
    assert.ok(has(c.warnings, 'Flip does not change them'));
  });
  test('M-4 pending rows (Sparkasse, Schwab, Revolut) are left out with a warning listing them', () => {
    const spk = '"Auftragskonto";"Buchungstag";"Valutadatum";"Buchungstext";"Verwendungszweck";"Beguenstigter/Zahlungspflichtiger";"Kontonummer/IBAN";"Betrag";"Waehrung";"Info"\n"12345678";"28.03.26";"03.04.26";"FOLGELASTSCHRIFT";"MIETE04/26";"ASDF Immobilien GmbH";"DE12";"-1234,56";"EUR";"Umsatz vorgemerkt"\n"12345678";"27.03.26";"27.03.26";"KARTENZAHLUNG";"REWE SAGT DANKE";"REWE Markt GmbH";"DE13";"-23,40";"EUR";"Umsatz gebucht"\n';
    const r = parse('generic-bank', spk, { dateOrder: 'mdy', decimal: ',' });
    assert.deepEqual(lines(r), [['2026-03-27', -2340]]);
    assert.equal(r.transactions[0].counterparty, 'REWE Markt GmbH');
    assert.ok(has(r.warnings, 'Left out 1 pending transaction(s)') && has(r.warnings, '2026-03-28 -1234.56'));
    const schwab = '"Date","Status","Type","CheckNumber","Description","Withdrawal","Deposit","RunningBalance"\n"03/11/2026","Pending","ACH","","PG&E WEBRECURRING","$562.58","",""\n"03/10/2026","Posted","ACH","","STARBUCKS","$104.30","","$3,082.71"\n';
    assert.deepEqual(lines(parse('generic-bank', schwab, { dateOrder: 'mdy' })), [['2026-03-10', -10430]]);
    const rev = 'Type,Product,Started Date,Completed Date,Description,Amount,Fee,Currency,State,Balance\nCARD_PAYMENT,Current,2026-03-12 12:36:48,,Deutsche Bahn,-711.38,0.00,EUR,PENDING,\nCARD_PAYMENT,Current,2026-03-05 0:00:00,2026-03-05 7:13:29,Kruidvat,-240.93,0.00,EUR,COMPLETED,2259.07\n';
    const rr = parse('generic-bank', rev, {});
    assert.deepEqual(lines(rr), [['2026-03-05', -24093]]);
    assert.ok(has(rr.warnings, '2026-03-12 -711.38 (Deutsche Bahn)'));
    assert.ok(!has(rr.warnings, 'without a date'));
  });
  test('M-5 Revolut Fee: the line is Amount minus Fee, and can be split', () => {
    const csv = 'Type,Product,Started Date,Completed Date,Description,Amount,Fee,Currency,State,Balance\nATM,Current,2026-07-02 10:01:00,2026-07-02 10:01:00,Cash at ATM Lisboa,-100.00,2.00,EUR,COMPLETED,898.00\nCARD_PAYMENT,Current,2026-07-03 12:00:00,2026-07-03 12:00:00,Cafe Central,-5.00,0.00,EUR,COMPLETED,893.00\n';
    const r = parse('generic-bank', csv, {});
    assert.deepEqual(lines(r), [['2026-07-02', -10200], ['2026-07-03', -500]]);
    const split = write('qbo', r.transactions, { includeFeesAsSeparateRows: true });
    assert.ok(split.content.includes('<TRNAMT>-100.00') && split.content.includes('<TRNAMT>-2.00'));
  });
  test('M-6 Revolut multi-currency goes through the one-currency selection', () => {
    const csv = 'Type,Product,Started Date,Completed Date,Description,Amount,Fee,Currency,State,Balance\nCARD_PAYMENT,Current,2026-07-02 10:00:00,2026-07-02 10:00:00,Shop Paris,-10.00,0.00,EUR,COMPLETED,90.00\nCARD_PAYMENT,Current,2026-07-03 10:00:00,2026-07-03 10:00:00,Shop London,-20.00,0.00,GBP,COMPLETED,30.00\nCARD_PAYMENT,Current,2026-07-04 10:00:00,2026-07-04 10:00:00,Shop Berlin,-5.00,0.00,EUR,COMPLETED,85.00\n';
    const r = parse('generic-bank', csv, {});
    assert.deepEqual(r.meta.currencies, ['EUR', 'GBP']);
    const q = write('qbo', r.transactions, {});
    assert.match(q.content, /<CURDEF>EUR/);
    assert.ok(has(q.warnings, 'Left out 1 transaction(s) in GBP'));
  });
  test('M-7 currency from a column, the amount header, symbols, the option, else USD with a warning', () => {
    const monzo = 'Transaction ID,Date,Time,Type,Name,Amount,Currency,Description\ntx_1,14/08/2026,12:00:00,Card payment,Pret A Manger,-4.50,GBP,PRET A MANGER LONDON GBR\n';
    const m = parse('generic-bank', monzo, {});
    assert.equal(m.transactions[0].currency, 'GBP');
    assert.equal(m.meta.currencySource, 'column');
    assert.equal(m.transactions[0].counterparty, 'Pret A Manger');
    const star = 'Date,Counter Party,Reference,Type,Amount (GBP),Balance (GBP)\n02/02/2026,THAMES WATER DD,REF 4400,DIRECT DEBIT,-596.08,1903.92\n';
    const s = parse('generic-bank', star, { dateOrder: 'dmy' });
    assert.equal(s.transactions[0].currency, 'GBP');
    assert.equal(s.transactions[0].counterparty, 'THAMES WATER DD');
    assert.equal(s.transactions[0].description, 'REF 4400');
    const sym = 'Date,Description,Amount\n14/08/2026,TESCO,£12.00\n15/08/2026,BOOTS,£3.00\n';
    assert.equal(parse('generic-bank', sym, { invertSign: false }).transactions[0].currency, 'GBP');
    const bare = 'Date,Description,Amount\n14.08.2026,REWE,"-12,00"\n';
    const opt = parse('generic-bank', bare, { currency: 'EUR' });
    assert.equal(opt.transactions[0].currency, 'EUR');
    assert.equal(opt.meta.currencySource, 'option');
    const def = parse('generic-bank', bare, {});
    assert.equal(def.transactions[0].currency, 'USD');
    assert.ok(has(def.warnings, 'labelled US dollars (USD)') && has(def.warnings, 'decimal commas'));
    const clash = parse('generic-bank', sym, { currency: 'EUR', invertSign: false });
    assert.equal(clash.transactions[0].currency, 'GBP');
    assert.ok(has(clash.warnings, 'You chose EUR'));
  });
  test('M-8 ING Germany "Buchung" header behind a preamble', () => {
    const csv = 'Umsatzanzeige;Datei erstellt am: 28.12.2026 16:57\nIBAN;DE12 3456 7890 1234 5678 90\nBank;ING\n\nBuchung;Wertstellungsdatum;Auftraggeber/Empfänger;Buchungstext;Verwendungszweck;Saldo;Währung;Betrag;Währung\n28.12.2026;28.12.2026;Blumen Shop;Lastschrift;PP.1234.PP;150,00;EUR;-5,50;EUR\n';
    const r = parse('auto', csv, { dateOrder: 'mdy', decimal: ',' });
    assert.deepEqual(lines(r), [['2026-12-28', -550]]);
    assert.equal(r.transactions[0].counterparty, 'Blumen Shop');
    assert.equal(r.transactions[0].currency, 'EUR');
  });
  test('M-10 headerless Wells Fargo, TD, Scotiabank, CommBank and ABN AMRO files', () => {
    const wf = '"12/04/2026","-12.07","*","","CHECK CRD PURCHASE 12/02 COFFEE"\n"12/14/2026","1500.00","*","","DEPOSIT"\n';
    const r = parse('auto', wf, { dateOrder: 'mdy' });
    assert.deepEqual(lines(r), [['2026-12-04', -1207], ['2026-12-14', 150000]]);
    assert.equal(r.transactions[0].description, 'CHECK CRD PURCHASE 12/02 COFFEE');
    assert.ok(has(r.warnings, 'no header row'));
    const td = '02/02/2026,WALGREENS #3310,817.17,,1682.83\n02/03/2026,BLUE BOTTLE COFFEE,220.59,,1462.24\n02/04/2026,MOBILE DEPOSIT,,3136.00,4598.24\n';
    assert.deepEqual(lines(parse('generic-bank', td, { dateOrder: 'mdy' })), [['2026-02-02', -81717], ['2026-02-03', -22059], ['2026-02-04', 313600]]);
    const scotia = '02/03/2026,-349.20,-,POS PURCHASE,APPLE.COM/BILL\n02/04/2026,836.00,-,DEPOSIT,PAYROLL ACME WIDGETS\n';
    const sc = parse('generic-bank', scotia, { dateOrder: 'mdy' });
    assert.deepEqual(lines(sc), [['2026-02-03', -34920], ['2026-02-04', 83600]]);
    assert.equal(sc.transactions[0].description, 'APPLE.COM/BILL');
    const cba = '"03/02/2026","-788.00","DELTA AIR 0062","+1712.00"\n"03/02/2026","-320.11","COSTCO WHSE #1004","+1391.89"\n';
    assert.deepEqual(lines(parse('generic-bank', cba, { dateOrder: 'dmy' })), [['2026-02-03', -78800], ['2026-02-03', -32011]]);
    const abn = '123456789\tEUR\t20260203\t2500,00\t6231,41\t20260203\t3731,41\tBEA   NR:XXX123   Salaris ACME BV\n123456789\tEUR\t20260204\t6231,41\t5424,78\t20260204\t-806,63\tBEA   NR:XXX123   REWE Markt GmbH\n';
    const a = parse('auto', abn, {});
    assert.deepEqual(lines(a), [['2026-02-03', 373141], ['2026-02-04', -80663]]);
    assert.equal(a.transactions[0].currency, 'EUR');
  });
  test('M-11 N26, Rabobank, bunq, Deutsche Bank and DKB keep the counterparty as payee', () => {
    const n26 = '"Booking Date","Value Date","Partner Name","Partner Iban",Type,"Payment Reference","Account Name","Amount (EUR)"\n2026-10-10,2026-10-10,Muster GmbH,DE99999999999999999999,Presentment,Invoice 42,"Main Account",-12.34\n';
    const n = parse('generic-bank', n26, { invertSign: false }).transactions[0];
    assert.deepEqual([n.counterparty, n.description, n.currency], ['Muster GmbH', 'Invoice 42', 'EUR']);
    const rabo = '"IBAN/BBAN","Munt","Datum","Bedrag","Naam tegenpartij","Omschrijving-1"\n"NL11RABO0123456789","EUR","2026-02-03","-89,40","Kruidvat 7781","Rechnung 1000"\n';
    const rb = parse('generic-bank', rabo, { invertSign: false, decimal: ',' }).transactions[0];
    assert.deepEqual([rb.counterparty, rb.description], ['Kruidvat 7781', 'Rechnung 1000']);
    const bunq = '"Datum";"Bedrag";"Rekening";"Tegenrekening";"Naam";"Omschrijving"\n"2026-02-03";"-748,56";"NL63BUNQ";"NL58BUNQ";"Café de Flore";"Rechnung 1000"\n';
    assert.equal(parse('generic-bank', bunq, { invertSign: false, decimal: ',' }).transactions[0].counterparty, 'Café de Flore');
    const dkb = '"Buchungsdatum";"Wertstellung";"Status";"Zahlungspflichtige*r";"Zahlungsempfänger*in";"Verwendungszweck";"Umsatztyp";"IBAN";"Betrag (€)"\n"10.02.26";"10.02.26";"Gebucht";"KONTOINHABER";"Bäckerei Schäfer";"Rechnung 1019";"Ausgang";"DE00";"-641,08"\n"11.02.26";"11.02.26";"Gebucht";"Salaris ACME BV";"KONTOINHABER";"Lohn";"Eingang";"DE00";"768,71"\n"12.02.26";"12.02.26";"Vorgemerkt";"KONTOINHABER";"Shop";"x";"Ausgang";"DE00";"-1,00"\n';
    const d = parse('generic-bank', dkb, { invertSign: false });
    assert.deepEqual(d.transactions.map((t) => t.counterparty), ['Bäckerei Schäfer', 'Salaris ACME BV']);
    assert.equal(d.transactions[0].currency, 'EUR');
  });
  test('M-13 Deutsche Bank: Soll/Haben when Betrag is empty', () => {
    const csv = 'Umsätze Girokonto;;;;\n\nBuchungstag;Wert;Umsatzart;Begünstigter / Auftraggeber;Verwendungszweck;Betrag;Soll;Haben;Währung\n07.03.2026;07.03.2026;SEPA-Lastschrift;Bäckerei Schäfer;Brot;;-663,36;;EUR\n08.03.2026;08.03.2026;Gutschrift;Salaris ACME BV;Lohn;;;2300,93;EUR\n';
    const r = parse('generic-bank', csv, { decimal: ',' });
    assert.deepEqual(lines(r), [['2026-03-07', -66336], ['2026-03-08', 230093]]);
    assert.equal(r.transactions[0].counterparty, 'Bäckerei Schäfer');
  });
  test('M-12 a day-first currency adds a note when the order was only assumed', () => {
    const csv = 'Date,Description,Amount,Currency\n05/03/2026,TESCO,-12.00,GBP\n02/03/2026,PRET,-3.40,GBP\n';
    const r = parse('generic-bank', csv, { dateOrder: 'mdy' });
    assert.ok(has(r.warnings, 'banks that use GBP usually write dates day first'));
  });
  test('6: zero rows are left out with one warning', () => {
    const csv = 'Date,Description,Amount\n05/19/2026,Card Verification Zero,0.00\n05/20/2026,SHOP,-3.00\n';
    const r = parse('generic-bank', csv, { dateOrder: 'mdy' });
    assert.deepEqual(lines(r), [['2026-05-20', -300]]);
    assert.ok(has(r.warnings, 'Left out 1 row(s) with an amount of 0.00'));
  });
});

describe('MT940 (M-1)', () => {
  test('spaces where the entry date goes: the value date is used', () => {
    const sta = ':20:REPRO1\n:25:NL81ASNB9999999999\n:28C:1/1\n:60F:C260401EUR100,00\n:61:260401    D25,00NTRFNONREF\n:86:spaces where the optional entry date goes\n:62F:C260401EUR75,00\n-\n';
    const r = parse('mt940', sta);
    assert.deepEqual(lines(r), [['2026-04-01', -2500]]);
    assert.ok(!has(r.warnings, 'could not read'));
    assert.equal(r.meta.reconciled, true);
  });
});

describe('ASCII folding (5)', () => {
  test('letters NFKD keeps whole are spelled out', () => {
    assert.equal(asciiText('Café Zürich Straße Größe'), 'Cafe Zurich Strasse Grosse');
    assert.equal(asciiText('æ Æ ø Ø œ Œ ł Ł đ Đ þ ı'), 'ae AE o O oe OE l L d D th i');
  });
  test('a NAME that folds to nothing uses the memo', () => {
    const t = [{ date: '2026-05-01', amount: -9.5, description: 'Ramen Shop Tokyo', counterparty: '東京ラーメン', type: 'other' }];
    assert.match(write('qbo', t, {}).content, /<NAME>Ramen Shop Tokyo<\/NAME>/);
  });
});

describe('payment sources (PAYMENTS-LOG M1 to M5)', () => {
  const pp = (rows) => '"Date","Time","TimeZone","Name","Type","Status","Currency","Gross","Fee","Net","Transaction ID","Balance Impact"\n' + rows.join('\n') + '\n';
  const us = pp(['"03/05/2025","10:00:00","PST","Theo Brandt","Express Checkout Payment","Completed","USD","30.00","-1.17","28.83","SFSA7YDJBYLA0RY8D","Credit"', '"01/02/2025","10:00:00","PST","Mara Quill","Express Checkout Payment","Completed","USD","20.00","-0.88","19.12","M31J50BFHUPH4TYRN","Credit"']);
  const eu = pp(['"02/01/2025","10:00:00","CET","Jan Kos","Express Checkout Payment","Completed","EUR","20,00","-0,88","19,12","A1","Credit"', '"04/03/2025","10:00:00","CET","Eva Lind","Express Checkout Payment","Completed","EUR","30,00","-1,17","28,83","A2","Credit"']);
  test('M3/M4 the PayPal time zone beats a browser-language date order', () => {
    const a = parse('paypal', us, { dateOrder: 'dmy', dateOrderFromLocale: true, decimal: '.' });
    assert.deepEqual(a.transactions.map((t) => t.date).sort(), ['2025-01-02', '2025-03-05']);
    const b = parse('paypal', eu, { dateOrder: 'mdy', dateOrderFromLocale: true, decimal: ',' });
    assert.deepEqual(b.transactions.map((t) => t.date).sort(), ['2025-01-02', '2025-03-04']);
  });
  test('M3/M4 a date order the user chose still wins', () => {
    const a = parse('paypal', us, { dateOrder: 'dmy', decimal: '.' });
    assert.deepEqual(a.transactions.map((t) => t.date).sort(), ['2025-02-01', '2025-05-03']);
    assert.throws(() => parse('paypal', us, { dateOrderFromLocale: 'yes' }), /dateOrderFromLocale/);
  });
  test('M-12 a generic bank file that names GBP no longer decides the date order (second check, N7): asked', () => {
    const csv = 'Date,Description,Amount,Currency\n05/03/2026,TESCO,-12.00,GBP\n02/03/2026,PRET,-3.40,GBP\n';
    assert.throws(() => parse('generic-bank', csv, { dateOrder: 'mdy', dateOrderFromLocale: true }), (e) => e.code === 'AMBIGUOUS_DATE_ORDER');
    const r = parse('generic-bank', csv, { dateOrder: 'dmy' });
    assert.deepEqual(r.transactions.map((t) => t.date), ['2026-03-02', '2026-03-05']);
  });
  const ca = (rows) => '"Date","Transaction ID","Transaction Type","Currency","Amount","Fee","Net Amount","Asset Type","Asset Price","Asset Amount","Status","Notes","Name of sender/receiver","Account"\n' + rows.join('\n') + '\n';
  test('M2 Cash App savings transfers never reach the bank in journals', () => {
    const csv = ca(['"2026-06-03 12:17:07 EDT","","Savings Internal Transfer","USD","-$50.00","$0.00","-$50.00","","","","COMPLETE","Savings","","Cash Balance"', '"2026-06-02 10:00:00 EDT","abc1234","P2P","USD","$80.00","$0.00","$80.00","","","","COMPLETE","$80 Payment From Kofi Vance","Kofi Vance","Cash Balance"']);
    const p = parse('cashapp', csv);
    assert.ok(has(p.warnings, 'Cash App Savings'));
    const j = write('qbo-journal', p.transactions, { sourceId: 'cashapp' });
    assert.ok(!/,Checking,/.test(j.content));
    assert.match(j.content, /Uncategorized Asset,50\.00,,Moved to Cash App Savings/);
    const x = write('xero-journal', p.transactions, { sourceId: 'cashapp', accounts: { sales: '200', clearing: '610', payoutClearing: '611' } });
    assert.ok(x.content.includes('Moved to Cash App Savings'));
    assert.deepEqual(lines(p).sort(), [['2026-06-02', 8000], ['2026-06-03', -5000]]);
  });
  test('M5 pasted Cash App rows without ids are kept, and the note says so', () => {
    const row1 = '"2026-06-03 12:17:07 EDT","","P2P","USD","-$40.00","$0.00","-$40.00","","","","COMPLETE","$40 Payment To Ivo Ferro","Ivo Ferro","Cash Balance"';
    const row2 = '"2026-06-02 10:00:00 EDT","id42","P2P","USD","$80.00","$0.00","$80.00","","","","COMPLETE","$80 Payment From Kofi Vance","Kofi Vance","Cash Balance"';
    const one = ca([row1, row2]);
    const p = parse('cashapp', one + one);
    assert.equal(p.transactions.length, 3);
    assert.ok(has(p.warnings, 'Each of those transactions is now included once'));
    assert.ok(has(p.warnings, '1 row(s) without a transaction id, totalling -40.00, are exact copies'));
  });
  test('M1 a one-row Venmo statement finds the holder from the (@handle) title', () => {
    const csv = '"Account Statement - (@Rae-Okafor) ",,,,,,,,,,,,,,,,,,,,,\nAccount Activity,,,,,,,,,,,,,,,,,,,,,\n,ID,Datetime,Type,Status,Note,From,To,Amount (total),Amount (tip),Amount (tax),Amount (fee),Tax Rate,Tax Exempt,Funding Source,Destination,Beginning Balance,Ending Balance,Statement Period Venmo Fees,Terminal Location,Year to Date Venmo Fees,Disclaimer\n,,,,,,,,,,,,,,,,$14.95,,,,,\n,4300000000800091396,2025-03-02T18:00:00,Charge,Complete,Dinner split,Rae Okafor,Hana Pryce,+ $16.89,,0,,0,,,Venmo balance,,,,Venmo,,\n';
    const t = parse('venmo', csv, { timeZone: 'America/Los_Angeles' }).transactions[0];
    assert.equal(t.counterparty, 'Hana Pryce');
  });
});

describe('review round 1 (IMPORT-PROOF-REVIEW-2026-11-17)', () => {
  const amts = (r) => r.transactions.map((t) => Math.round(t.amount * 100));
  test('1: the engine reports the date order it used (PayPal meta and the assumption sample)', () => {
    const csv = '"Date","Time","TimeZone","Name","Type","Status","Currency","Gross","Fee","Net","Transaction ID","Balance Impact"\n"07/12/2025","10:00:00","PST","Mara Quill","Express Checkout Payment","Completed","USD","20.00","-0.88","19.12","M31J","Credit"\n';
    const r = parse('paypal', csv, { dateOrder: 'dmy', dateOrderFromLocale: true, decimal: '.' });
    assert.equal(r.meta.dateOrder, 'mdy');
    const s = r.meta.assumptionSamples.find((x) => x.kind === 'dateOrder');
    assert.equal(s.used, 'mdy');
  });
  test('2: a negative Fee column still reduces the line', () => {
    const csv = 'Date,Description,Amount,Fee\n01/02/2026,SALE,100.00,-3.20\n01/03/2026,SALE,50.00,-1.75\n';
    // With no balance the fee is asked about since the second check.
    assert.throws(() => parse('generic-bank', csv, { dateOrder: 'mdy', invertSign: false }), (e) => e.details && e.details.option === 'feeMode');
    assert.deepEqual(amts(parse('generic-bank', csv, { dateOrder: 'mdy', invertSign: false, feeMode: 'subtract' })), [9680, 4825]);
  });
  test('2: a Balance column that moves by the amount alone switches the fee off, with a warning', () => {
    const csv = 'Date,Description,Amount,Fee,Balance\n01/02/2026,A,-10.00,1.00,990.00\n01/03/2026,B,-20.00,2.00,970.00\n01/04/2026,C,5.00,0.50,975.00\n';
    const r = parse('generic-bank', csv, { dateOrder: 'mdy' });
    assert.deepEqual(amts(r), [-1000, -2000, 500]);
    assert.ok(has(r.warnings, 'moves by the amount alone'));
  });
  test('3: a blank Currency cell takes the column\'s only currency', () => {
    const csv = 'Date,Description,Amount,Currency\n01/02/2026,A,-10.00,EUR\n01/03/2026,FEE,-1.00,\n01/04/2026,B,-7.00,EUR\n';
    const r = parse('generic-bank', csv, { dateOrder: 'mdy', currency: 'GBP' });
    assert.deepEqual(r.transactions.map((t) => t.currency), ['EUR', 'EUR', 'EUR']);
    assert.equal(write('qbo', r.transactions, {}).warnings.some((w) => w.includes('Left out')), false);
  });
  test('3: with several currencies a blank cell gets the most common one and a warning naming the row', () => {
    const csv = 'Date,Description,Amount,Currency\n01/02/2026,A,-10.00,EUR\n01/03/2026,FEE,-1.00,\n01/04/2026,B,-7.00,EUR\n01/05/2026,C,-2.00,GBP\n';
    const r = parse('generic-bank', csv, { dateOrder: 'mdy' });
    assert.equal(r.transactions[1].currency, 'EUR');
    assert.ok(has(r.warnings, '2026-01-03 (FEE)'));
  });
  test('4: headerless amounts re-saved without decimals are still the amount', () => {
    const csv = '01/02/2026,-50,COFFEE AND CO,950.25\n01/03/2026,-12.5,BOOKS,937.75\n01/04/2026,100.10,REFUND,1037.85\n';
    assert.deepEqual(amts(parse('generic-bank', csv, { dateOrder: 'mdy' })), [-5000, -1250, 10010]);
  });
  test('4: headerless with amount and balance that cannot be told apart is refused, not guessed', () => {
    for (const csv of ['01/02/2026,1200.00,-50.00,RENT\n', '01/04/2026,1500.00,350.00,PAY\n01/02/2026,1200.00,-50.00,RENT\n01/03/2026,1130.00,-20.00,FOOD\n']) {
      assert.throws(() => parse('generic-bank', csv, { dateOrder: 'mdy' }), (e) => e.code === 'NO_COLUMNS' && /Add a header row/.test(e.message));
    }
  });
  test('6: single letters in a bare Type column are not indicators', () => {
    const csv = 'Date,Description,Type,Amount\n01/02/2026,SHOP,C,-10.00\n01/03/2026,GYM,D,-30.00\n01/04/2026,PAY,C,900.00\n';
    assert.deepEqual(amts(parse('generic-bank', csv, { dateOrder: 'mdy' })), [-1000, -3000, 90000]);
  });
  test('7: one symbol in one cell does not set the file currency', () => {
    const csv = 'Date,Description,Amount\n01/02/2026,A,-10.00\n01/03/2026,B,€5.00\n';
    const r = parse('generic-bank', csv, { invertSign: false, dateOrder: 'mdy' });
    assert.deepEqual(r.transactions.map((t) => t.currency), ['USD', 'USD']);
    assert.ok(has(r.warnings, 'Only one amount'));
  });
  test('8: Revolut reverted and declined rows are left out by state', () => {
    const csv = 'Type,Product,Started Date,Completed Date,Description,Amount,Fee,Currency,State,Balance\nCARD_PAYMENT,Current,2026-03-05 0:00:00,2026-03-05 7:13:29,Shop,-20.00,0.00,EUR,COMPLETED,980.00\nCARD_PAYMENT,Current,2026-03-06 0:00:00,2026-03-06 7:13:29,Shop2,-15.00,0.00,EUR,REVERTED,\nCARD_PAYMENT,Current,2026-03-07 0:00:00,,Shop3,-9.00,0.00,EUR,DECLINED,\n';
    const r = parse('generic-bank', csv, {});
    assert.deepEqual(amts(r), [-2000]);
    assert.ok(has(r.warnings, 'Left out 2 row(s) with the state reverted, declined'));
    assert.ok(!has(r.warnings, 'without a date'));
  });
});

describe('review round 2', () => {
  const amts = (r) => r.transactions.map((t) => Math.round(t.amount * 100));
  const refused = (csv) => assert.throws(() => parse('generic-bank', csv, { dateOrder: 'mdy' }), (e) => e.code === 'NO_COLUMNS' && /Add a header row/.test(e.message));
  test('R2-1: headerless unsigned whole amounts plus a balance never book the balance', () => {
    refused('01/02/2026,50,COFFEE,950.25\n');
    refused('01/02/2026,50,COFFEE,950.25\n01/03/2026,120,SHOP,830.25\n');
  });
  test('R2-1: whole amounts the balance proves still convert; ABN AMRO account numbers stay out', () => {
    assert.deepEqual(amts(parse('generic-bank', '01/02/2026,-50,COFFEE,950\n01/03/2026,-120,SHOP,830\n01/04/2026,100,PAY,930\n', { dateOrder: 'mdy' })), [-5000, -12000, 10000]);
    const abn = '123456789\tEUR\t20260203\t2500,00\t6231,41\t20260203\t3731,41\tBEA Salaris\n';
    assert.deepEqual(amts(parse('generic-bank', abn, {})), [373141]);
  });
  test('R2-1: a partly filled cheque number column does not block a Wells Fargo file', () => {
    assert.deepEqual(amts(parse('generic-bank', '"01/02/2026","-50.00","*","1043","CHECK 1043"\n"01/03/2026","-12.00","*","","SHOP"\n', { dateOrder: 'mdy' })), [-5000, -1200]);
  });
  test('R2-2: a one-row file: the balance cannot check the fee, so it is asked (second check)', () => {
    const t = 'Date,Description,Amount,Fee,Balance\n01/02/2026,A,-100.00,2.00,898.00\n';
    assert.throws(() => parse('generic-bank', t, { dateOrder: 'mdy' }), (e) => e.details && e.details.option === 'feeMode');
    assert.deepEqual(amts(parse('generic-bank', t, { dateOrder: 'mdy', feeMode: 'subtract' })), [-10200]);
    assert.deepEqual(amts(parse('generic-bank', t, { dateOrder: 'mdy', feeMode: 'ignore' })), [-10000]);
  });
  test('R2-3: an Account column without 4 digits is not an account number', () => {
    const x = convert('generic-bank', 'Date,Description,Amount,Account\n01/02/2026,A,-10.00,Groceries\n01/03/2026,B,-5.00,Groceries\n', 'qbo', { dateOrder: 'mdy' });
    assert.match(acct(x), /^BI[0-9A-F]{10}$/);
    assert.ok(x.warnings.includes(ACCOUNT_ID_NOTE));
    const y = convert('generic-bank', 'Date,Description,Amount,Account\n01/02/2026,A,-10.00,****1234\n', 'qbo', { dateOrder: 'mdy' });
    assert.equal(acct(y), '1234USD');
  });
});
