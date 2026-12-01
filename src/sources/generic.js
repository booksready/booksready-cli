// Generic bank CSV with column auto-mapping. Finds a header row (skipping
// preamble lines such as account numbers), then maps date, description and
// either a signed amount column or separate debit/credit columns. A file
// without a header row is mapped from the contents of its columns.
// options.mapping = { date, description, amount, debit, credit, id, drcr }
// (header names or zero-based indexes) overrides the auto-mapping.
// options.invertSign = true flips signs (for card exports that show
// purchases as positive numbers). Rows whose sign comes from a debit/credit
// indicator column are not flipped: the indicator already says which way
// the money went (FORMATS.md, Generic bank CSV).
// options.currency is the currency used when the file itself does not say.
import { fail } from '../errors.js';
import { parseMoney, analyzeDecimal } from '../money.js';
import { parseDate, sniffDateOrder } from '../dates.js';
import { resolveDecimal, resolveDateOrder } from '../locale.js';
import { columnMap, cell, cleanText, rawObject, makeTxn, finishMeta, sortByDate, norm } from '../util.js';

const DATE_NAMES = ['date', 'transaction date', 'trans date', 'trans. date', 'posted date', 'posting date', 'post date', 'value date', 'booking date', 'effective date', 'datum', 'fecha', 'date posted', 'settlement date', 'created', 'completed date', 'buchungstag', 'buchungsdatum', 'transactiedatum', 'boekdatum', 'date opération', 'date operation', 'data', 'fecha operación', 'buchung', 'wertstellungsdatum', 'wertstellung', 'valutadatum'];
const DESC_NAMES = ['description', 'transaction description', 'details', 'narrative', 'memo', 'transaction details', 'particulars', 'reference', 'payment reference', 'description 1', 'remarks', 'item', 'omschrijving', 'omschrijving-1', 'naam / omschrijving', 'mededelingen', 'verwendungszweck', 'buchungstext', 'beschreibung', 'libellé', 'libelle', 'concepto', 'descrizione', 'purpose'];
// Who was paid or who paid: written as the payee (NAME), with the
// description kept as the memo.
const CP_NAMES = ['counter party', 'counterparty', 'counterparty name', 'partner name', 'payee', 'payee name', 'name', 'merchant', 'merchant name', 'beneficiary', 'naam tegenpartij', 'tegenrekeninghouder', 'naam', 'beguenstigter/zahlungspflichtiger', 'begünstigter / auftraggeber', 'auftraggeber / begünstigter', 'auftraggeber/empfänger', 'empfänger', 'auftraggeber'];
// Weak names (value, total, net, gross) come last: a file with "Amount ($)"
// and a "Value" balance uses the amount.
// Second check (2026-11-18, N2): abbreviations and other common amount
// headers are known names too.
const AMOUNT_NAMES = ['amount', 'transaction amount', 'amount (usd)', 'amount usd', 'net amount', 'betrag', 'importe', 'montant', 'amount ($)', 'bedrag', 'bedrag (eur)', 'betrag (eur)', 'umsatz', 'importo', 'cad$',
  'amt', 'amt.', 'txn amount', 'txn amt', 'trans amount', 'trans. amount', 'tran amount', 'transaction amt', 'trans amt', 'dollar amount', 'posted amount', 'amount posted', 'posting amount', 'booked amount', 'booking amount', 'amount in usd', 'usd amount', 'movement', 'transaction value', 'monto', 'valor', 'kwota', 'belopp', 'beløb', 'beloep', 'summe',
  'value', 'total', 'net', 'gross', 'sum', 'subtotal', 'sub total'];
const DEBIT_NAMES = ['debit', 'debits', 'debit amount', 'withdrawal', 'withdrawals', 'withdrawal amount', 'money out', 'paid out', 'out', 'charges', 'debit (usd)', 'amount debit', 'outflow', 'spent', 'soll', 'debit amt', 'withdrawal amt', 'dr', 'dr amount', 'outgoing', 'outgoings'];
const CREDIT_NAMES = ['credit', 'credits', 'credit amount', 'deposit', 'deposits', 'deposit amount', 'money in', 'paid in', 'in', 'payments', 'credit (usd)', 'amount credit', 'inflow', 'received', 'haben', 'credit amt', 'deposit amt', 'cr', 'cr amount', 'incoming'];
const ID_NAMES = ['transaction id', 'reference number', 'ref', 'reference no', 'id', 'check number', 'cheque number', 'check or slip #', 'fitid'];
const DRCR_NAMES = ['af bij', 'af/bij', 'creditdebet', 'credit/debet', 'debet/credit', 'credit debit indicator', 'debit credit indicator', 'credit/debit indicator', 'cr/dr', 'dr/cr', 'debit/credit', 'credit/debit', 'soll/haben', 'indicator',
  'direction', 'transaction direction', 'd/c', 'c/d', 'dc', 'dr/cr indicator', 'cr/dr indicator', 'debit or credit', 'credit or debit', 'dr cr', 'cr dr', 'in/out', 'out/in', 'flow', 'money flow', 'debit credit', 'credit debit', 'sign', 'dc indicator', 'debit/credit flag', 'debit credit flag', 'drcr', 'crdr',
  'type', 'transaction type', 'details', 'txn type', 'entry', 'entry type', 'tran type', 'trans type', 'trans. type', 'posting type', 'booking type', 'kind', 'transaction kind'];
// Marker headers that only say "type": a whole word (debit, credit,
// withdrawal) counts there, a single letter (C card, D direct debit) does not.
const GENERIC_MARKER = new Set(['type', 'transaction type', 'details', 'txn type', 'entry', 'entry type', 'tran type', 'trans type', 'trans. type', 'posting type', 'booking type', 'kind', 'transaction kind']);
const STATUS_NAMES = ['status', 'state', 'info', 'transaction status', 'transaction state', 'booking status', 'posting status', 'buchungsstatus',
  'txn status', 'trans status', 'tran status', 'status code', 'stage', 'transaction stage', 'condition', 'posting state', 'clearing status', 'cleared status', 'settlement status', 'cleared', 'cleared?', 'posted?', 'progress', 'estado', 'statut', 'stato'];
// Headers whose role is something else: never read as a status column by
// their values alone.
const NOT_STATUS = /type|kind|categor|desc|memo|merchant|name|payee|note|reference|currency|account|acct|card|direction|indicator|flow|sign|method|channel|tag|label|statement/;
// A header that names a status in any words ("Txn Status", "Posting State").
const STATUS_LIKE = /status|state|stage|condition|clear|posted|settle|progress|phase|estado|statut|stato|^booking$/;
// A header that names a status as a whole word ("Txn Status", "Posting
// State", "Clearing"), never "Statement", "Settled Via" or a place (review
// round 1, finding 1).
const STATUS_WORD = /\b(status|state|stage|condition|cleared|clearing|posted|settled|progress|phase|estado|statut|stato|lifecycle|zustand|etat|settlement|finali[sz]ed|booked|result|outcome|disposition)\b|^booking$|^posting$/;
const statusHeader = (h) => { const k = hwords(h); return (STATUS_WORD.test(k) || /^[a-z]{3,12}(status|state|stage)$/.test(loose(h))) && !/statement|\bvia\b|\bdate\b|\bon\b|\bby\b/.test(k) && !PLACE_LIKE.test(loose(h)) && !/balance|saldo|solde|kontostand/.test(loose(h)); };
// Header words: lower case, accents dropped, punctuation as spaces.
const hwords = (h) => norm(h).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
// Third check (C4, review round 1 B3): a status header that names the
// status of something other than the bank booking ("Approval Status",
// "Receipt", "Review", "Sync Status") is weak: its pending-looking values
// are asked about, never decided. Any other status header is strong.
// Headers of a code column (category, class, tax, GL): letters there are codes.
const CODE_HEADER = /\b(cat|cats|categ\w*|code|codes|class|classes|tax|taxes|vat|gl|tag|tags|type|kind|group|dept|department|division|project|job)\b/;
const OTHER_STATUS = /\b(approval|approvals|approve|approved|approver|receipt|receipts|review|reviewed|reviewer|reimbursement|reimbursements|reimburse|reimbursable|sync|synced|syncing|export|exported|dispute|disputes|points|reward|rewards|match|matched|matching|reconciliation|reconcile|reconciled|document|documents|documentation|attachment|attachments|upload|uploaded|audit|audited|compliance|verification|verified|kyc|invoice|invoices|order|orders|shipping|shipment|delivery|fulfillment|fulfilment|memo|note|notes|budget|categorization|categorisation|manager|submission|submitted|expense report|policy|coding|bookkeeping|accountant|accounting)\b/;
const weakStatusHeader = (h) => OTHER_STATUS.test(hwords(h));
// A whole value that is a status word ("Pending", "Pending Review",
// "Cleared"), not a merchant name holding one ("AUTHORIZE.NET").
const PENDING_STRICT = /^(pending( [a-z]+){0,2}|auth|processing|in process|in progress|on hold( [a-z]+)?|hold|held|authori[sz]ed|authori[sz]ation|scheduled|uncleared|not (yet )?(posted|cleared|settled|booked)( [a-z]+){0,2}|unposted|memo post(ed)?|pend|pndg|pdg|queued|awaiting( [a-z]+)?|provisional|unsettled|in flight|in transit|pre-?auth(ori[sz]ed)?|reserved|incomplete|initiated|submitted|requested|vorgemerkt|umsatz vorgemerkt|pendiente|en cours|en attente|in sospeso|in attesa|ausstehend|in bearbeitung|in afwachting|in behandeling|nicht gebucht|unconfirmed)$/i;
function strictKind(v, letters = false) {
  const whole = strictKind1(v, letters);
  if (whole !== 'unknown') return whole;
  // "Posted - Card", "Pending: ACH", "Pending/Card": the first part decides
  // (review round 3, R3-1).
  const m = /^([^:/]+?)\s*(?:\s-\s|:|\/)\s*\S/.exec(String(v || '').trim());
  return m ? strictKind1(m[1], false) : 'unknown';
}
function strictKind1(v, letters = false) {
  const x = String(v || '').trim();
  if (!x) return 'blank';
  if (letters && x.length === 1) return /^p$/i.test(x) ? 'pending' : /^[crxb]$/i.test(x) ? 'booked' : 'unknown';
  if (NOT_BOOKED.test(x)) return 'void';
  if (PENDING_STRICT.test(x)) return 'pending';
  if (BOOKED.test(x)) return 'booked';
  // Two or three words led by a status word ("Auth Settlement", "Posted
  // Item"; third check, fuzz).
  if (STEM_SHAPE.test(x)) { if (PENDING_STEM.test(x)) return 'pending'; if (BOOKED_STEM.test(x)) return 'booked'; }
  return 'unknown';
}
// A status word and a word that qualifies it, letters only ("Auth
// Settlement", "Hold Review"), never free text ("Processing fee").
const STEM_SHAPE = /^[a-z-]+ (review|settlement|authori[sz]ation|approval|posting|clearing|transaction|txn|item|status|state|payment|charge|entry)$/i;
const PENDING_STEM = /^(pending|pend|processing|auth|authorized|authorised|hold|held|awaiting|unposted|uncleared|unsettled|provisional|preauth|pre-auth|preauthorized)\b/i;
const BOOKED_STEM = /^(posted|cleared|booked|settled|completed?|processed|finali[sz]ed|confirmed)\b/i;
// "City/State" and other places are not a status.
const PLACE_LIKE = /city|address|zip|postal|country|province|region|location|county|merchantstate|billingstate|shippingstate/;
// A yes/no column that says whether a row is still pending.
const PENDING_FLAG_NAMES = ['pending', 'is pending', 'pending?', 'pending transaction'];
// A second date column that stays blank until the bank books the row.
const POSTED_DATE_NAMES = ['posted date', 'post date', 'posting date', 'date posted', 'posted on', 'clearing date', 'cleared date', 'settled date', 'settlement date'];
// Columns that hold the amount in the account's own currency next to an
// "Amount" in the original currency.
const BILLING_NAMES = ['billing amount', 'billed amount', 'amount in billing currency', 'billing currency amount', 'settled amount', 'settlement amount', 'amount in account currency', 'account currency amount', 'card currency amount'];
const BILLING_CURRENCY_NAMES = ['billing currency', 'billed currency', 'settlement currency', 'account currency', 'card currency'];
const CURRENCY_NAMES = ['currency', 'currency code', 'ccy', 'valutacode', 'munt', 'währung', 'devise', 'moneda', 'valuta', 'divisa'];

// Indicator values (FORMATS.md, Generic bank CSV): money out / money in.
// Second check (N3): dotted and plural forms, OUT/IN, Sent/Received and the
// Romance-language words count too.
const IND_OUT = /^(-|dr|debit|debits|d|withdrawal|withdrawals|af|debet|soll|s|dbit|db|dbt|out|outgoing|outflow|sent|paid out|money out|purchase|purchases|débit|debito|débito|cargo|addebito)$/;
const IND_IN = /^(\+|cr|credit|credits|c|deposit|deposits|bij|haben|h|crdt|cdt|in|incoming|inflow|received|paid in|money in|crédit|credito|crédito|abono|accredito)$/;
// "Dr." and "CR." mean DR and CR.
const indWord = (v) => String(v || '').trim().toLowerCase().replace(/\.+$/, '').replace(/\s+/g, ' ');
// Status values (FORMATS.md, Generic bank CSV, pending rows). Pending rows
// change: they come again as booked in a later export, or vanish.
const PENDING = /pending|^auth$|vorgemerkt|processing|in process|in progress|on hold|^hold$|^held$|authori[sz]|scheduled|in bearbeitung|en attente|in afwachting|in behandeling|uncleared|not posted|unposted|not yet posted|memo post|^pend$|^pndg$|^pdg$|queued|awaiting|provisional|unsettled|not settled|not cleared|not yet cleared|in flight|in transit|pre-?auth|reserved|incomplete|initiated|submitted|^requested$|^unconfirmed$|pendiente|en cours|in sospeso|in attesa|ausstehend|nicht gebucht/i;
const BOOKED = /^(posted|cleared|complete|completed|booked|settled|success|successful|paid|processed|gebucht|umsatz gebucht|done|ok|reconciled|approved|executed|verwerkt|geboekt|confirmed|final|finished|finali[sz]ed|valid|pstd|bkd|clrd|cleared and posted|applied|realizado|completado|liquidado|effectué|comptabilisé|contabilizzato|eseguito|sent|udført|udfort|utført|utfort|bokförd|bokford|bokført|bokfort)$/i;
// Rows that never moved money (Revolut State REVERTED, DECLINED, FAILED).
const NOT_BOOKED = /^(reverted|reversed|declined|failed|failure|unsuccessful|cancelled|canceled|voided|void|rejected|denied|refused|expired|abgelehnt)$/i;
// Fourth check (D5): a line that carries a balance or a total, written in
// the description of a dated row.
// The same words in German, French, Spanish and Dutch (dup-rows review
// 2026-11-26, must-fix 2), always the whole description: "Saldo Miete
// Oktober" stays a transaction. A bare "Total" is left out of the list on
// purpose: it is also a fuel brand (TOTAL, kept by the D5 test).
// site/static/pass.js BALANCE_LINE has the same list.
const SUMMARY_ROW = /^\W*((balance|bal\.?) (brought |carried )?forward|(brought|carried) forward|b\/f|c\/f|(opening|beginning|starting|previous|prior|closing|ending) balance|totals|(period|grand|statement|monthly|page|account|sub) totals?|totals? for (the )?(period|month|statement)|sub-?totals?|(alter |neuer )?kontostand|anfangssaldo|endsaldo|saldo|summe|übertrag|solde( initial| final)?|saldo (inicial|final)|beginsaldo|eindsaldo|totaal)\W*$/i;
const PENDING_TEXT = /^\s*[*[(]?\s*pending\b/i;
// "Pending" written as a marker, not as the start of a name: "*PENDING*",
// "[Pending] ...", "PENDING - ...", "Pending: ...", or the whole text.
const PENDING_MARK = /^\s*(?:[*[(]\s*pending\b|pending\s*[*\])]|pending\s*(?:[-:\u2013|]\s|[:|])|pending\s*$)/i;
// Section heading rows ("Pending Transactions" above the pending rows,
// "Posted Transactions" above the booked ones).
// A heading phrase only, with a count or a date allowed ("Pending
// Transactions (1)", "Pending as of 01/18/2026"); never a sentence such as
// "Pending transactions are not shown" (review round 2, R2-2).
const HEAD_TAIL = String.raw`(\s+(transactions?|items?|activity|charges|payments|deposits|debits|credits|entries|umsätze))?(\s*[(\[]?\s*\d+\s*[)\]]?|\s+(as of|since|on)\s+[\d/.\-]+)?\s*:?\s*$`;
const PENDING_HEAD = new RegExp(String.raw`^\W*(pending|authori[sz]ed|processing|not yet posted|uncleared|in progress|on hold|scheduled|vorgemerkt)` + HEAD_TAIL, 'i');
const POSTED_HEAD = new RegExp(String.raw`^\W*(posted|cleared|completed|booked|settled|processed|gebucht)` + HEAD_TAIL, 'i');
// letters: the column holds single letters only (P pending, C cleared, R
// reconciled); words: the user's answers (options.statusWords).
function statusKind(v, letters = false, words = null) {
  const x = String(v || '').trim();
  if (!x) return 'blank';
  if (words && Object.prototype.hasOwnProperty.call(words, x.toLowerCase())) return words[x.toLowerCase()];
  if (letters && x.length === 1) return /^p$/i.test(x) ? 'pending' : /^[crxb]$/i.test(x) ? 'booked' : 'unknown';
  if (NOT_BOOKED.test(x)) return 'void';
  if (PENDING.test(x)) return 'pending';
  if (BOOKED.test(x)) return 'booked';
  if (STEM_SHAPE.test(x)) { if (PENDING_STEM.test(x)) return 'pending'; if (BOOKED_STEM.test(x)) return 'booked'; }
  // "Posted - Card": the first part decides (review round 3, R3-1).
  const m = /^([^:/]+?)\s*(?:\s-\s|:|\/)\s*\S/.exec(x);
  if (m && BOOKED.test(m[1].trim())) return 'booked';
  if (m && NOT_BOOKED.test(m[1].trim())) return 'void';
  return 'unknown';
}
function flagKind(v) {
  const x = String(v || '').trim();
  if (/^(y|yes|true|1|x|pending)$/i.test(x)) return 'pending';
  if (/^(n|no|false|0|)$/i.test(x)) return 'booked';
  return 'unknown';
}
// The account the file describes (not the counterparty's: "Tegenrekening",
// "Kontonummer/IBAN" are left out on purpose).
// Second check (N5): more names; and see accountLike() for any header that
// names an account.
const OWN_ACCOUNT_NAMES = ['account number', 'account no', 'account', 'rekeningnummer', 'rekening', 'iban/bban', 'auftragskonto', 'account name', 'acct', 'acct no', 'acct #', 'acct number', 'iban', 'account type', 'account id', 'bank account', 'wallet', 'wallet name', 'account nickname', 'konto', 'compte', 'cuenta', 'conto'];
// A header that names the file's own account in other words; the
// counterparty's account ("To Account", "Tegenrekening") is not one.
const ACCOUNT_LIKE = /account|acct|wallet|iban|konto|compte|cuenta|rekening/;
const OTHER_PARTY = /counter|contra|tegen|beneficiar|payee|recipient|sender|^to|^from|transfer|offset|other|partner|destination|opposing|gegen|empf|auftraggeber|category|categor|balance|saldo|currency|gl|expense|income|code|accounting|ledger|class|quickbooks|qb|xero|asset|liabilit|equity|revenue|cost|split|chart/;
// Third check (C7): share, suffix, portfolio, pocket, fund, product and
// ledger columns can separate accounts too; whether they do is decided by
// their values (accountEvidence).
const ACCOUNT_WORD_HEADER = /^(ledger|ledger name|ledger id|share|share id|share no|share number|share suffix|share type|suffix|portfolio|portfolio name|portfolio id|pocket|pocket name|fund|fund name|fund id|product|product name|product type|sub account|subaccount|sub acct|sub account name)$/;
const ACCOUNT_TOKEN = /\b(share|suffix|portfolio|pocket|subaccount|sub account|sub acct)\b/;
const accountLike = (h) => { const k = loose(h), w = hwords(h); if (balanceLike(h) && w !== 'ledger') return false; if (ACCOUNT_WORD_HEADER.test(w)) return true; if (/^(my|own|source)?(share|suffix|portfolio|pocket|subaccount|account|acct|wallet)(name|id|no|number|nr)?$/.test(k) && !/balance/.test(k)) return true; if (ACCOUNT_TOKEN.test(w) && !OTHER_PARTY.test(k.replace(/^(my|own|source)/, '')) && !/balance|amount|amt|price|value|rate/.test(k)) return true; return ACCOUNT_LIKE.test(k) && !OTHER_PARTY.test(k.replace(/^(my|own|source)/, '')); };
// Values that look like accounts: a number (3 digits or more, masked or
// not, an IBAN) or a name with an account word in it.
const ACCOUNT_VALUE_WORD = /\b(checking|chequing|savings?|current account|money market|share draft|loan|mortgage|brokerage|ira|roth|401k|hsa|certificate|account|acct|wallet|vault|pocket)\b/i;
function accountEvidence(vals) {
  const d = [...new Set(vals.map((v) => v.trim()).filter(Boolean))];
  if (d.length <= 1) return 'single';
  // Payees or categories: many different values, or most rows different.
  if (d.length > 10 || (vals.length >= 4 && d.length > vals.length / 2)) return 'no';
  // Money amounts (a balance) are not account names.
  if (d.every((v) => /^[-+(]?\s*[$€£]?\s*[\d.,' ]+\)?$/.test(v) && /[.,]\d{2}\)?$/.test(v))) return 'no';
  if (d.every((v) => (v.match(/\d/g) || []).length >= 3 || ACCOUNT_VALUE_WORD.test(v))) return 'split';
  return 'ask';
}
const BALANCE_NAMES = ['balance', 'running balance', 'runningbalance', 'saldo', 'saldo na trn', 'balance after'];

// A header that names a balance (running, available, ledger, closing) is
// never an amount, a debit or a credit column (checked on loose() keys).
const BALANCE_LIKE = /balance|saldo|solde|kontostand|running|cumulative|available|ledger|closing|opening|owed|(^|[a-z])bal$/;
// "Ledger Amount", "Available Amount" name an amount (third check, C11);
// a header that says balance outright is always a balance.
const BAL_PLAIN = /^(ledger|available|avail|closing|opening|running|cumulative|cum|total|position|funds|remaining|current|end|ending|book|after|new|account|acct|usd|eur|gbp|cad|aud|[$€£])$/;
const balanceLike = (h) => {
  const k = loose(h);
  if (!BALANCE_LIKE.test(k)) return false;
  if (/balance|saldo|solde|kontostand|owed|(^|[a-z])bal$/.test(k)) return true;
  // "Ledger", "Running Total", "Closing" are balances; "Ledger Amount",
  // "Ledger Figure USD" are amounts (third check, C11 and fuzz).
  return hwords(h).split(' ').filter(Boolean).every((w) => BAL_PLAIN.test(w));
};
// Amount names that are also used for balances or totals: with debit and
// credit columns in the file they are checked against them before use.
const WEAK_AMOUNT = ['value', 'total', 'net', 'gross', 'sum', 'subtotal', 'sub total'];
// A header without a trailing currency ("Net Amount (USD)", "Fee EUR",
// "Net ($)"), for the Net and Fee tests (review phase 2 round 3, R3-1).
const bareName = (h) => norm(h).replace(/\s*\((?:[a-z]{3}|[$€£])\)$/, '').replace(/\s+(?:[a-z]{3})$/, (m0) => (KNOWN_CURRENCIES_LC.has(m0.trim()) ? '' : m0)).trim();
const isNetName = (h) => /^net( amount)?$/.test(bareName(h));
const isFeeName = (h) => /^fees?( amount)?$/.test(bareName(h));
const isWeakAmount = (h) => { const k = norm(h); return WEAK_AMOUNT.some((n) => k === n || k.startsWith(n + ' ') || k.startsWith(n + '(')); };

const KNOWN_CURRENCIES = new Set(['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'NZD', 'CHF', 'SEK', 'NOK', 'DKK', 'PLN', 'CZK', 'HUF', 'RON', 'BGN', 'ISK', 'JPY', 'CNY', 'HKD', 'SGD', 'INR', 'MXN', 'BRL', 'ZAR', 'TRY', 'ILS', 'AED']);
const KNOWN_CURRENCIES_LC = new Set([...KNOWN_CURRENCIES].map((c) => c.toLowerCase()));
// Currencies whose banks write dates day first.
const DAY_FIRST = new Set(['GBP', 'EUR', 'AUD', 'NZD', 'CHF', 'SEK', 'NOK', 'DKK', 'PLN', 'CZK', 'HUF', 'RON', 'BGN', 'ISK', 'INR', 'BRL', 'ZAR', 'TRY', 'ILS', 'MXN']);

// Header key that ignores accents, umlaut spellings (ae, oe, ue), case,
// spaces and punctuation, so "Beguenstigter" matches "Begünstigter" and
// "Zahlungsempfänger*in" matches "zahlungsempfangerin".
function loose(h) {
  return norm(h).replace(/ß/g, 'ss').normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/ae/g, 'a').replace(/oe/g, 'o').replace(/ue/g, 'u').replace(/[^a-z0-9$]/g, '');
}

function findCol(map, names, exclude = new Set(), opts = {}) {
  for (const n of names) { const i = map.get(n); if (i !== undefined && !exclude.has(i)) return i; }
  if (opts.header) {
    const want = new Set(names.map(loose));
    for (let i = 0; i < opts.header.length; i++) if (!exclude.has(i) && want.has(loose(opts.header[i]))) return i;
  }
  if (opts.fuzzy === false) return -1;
  // Prefix fuzzy: "Amount (CAD)", "Posting Date 2"
  for (const [k, i] of map) if (!exclude.has(i) && names.some((n) => k.startsWith(n + ' ') || k.startsWith(n + '('))) return i;
  return -1;
}

function resolve(map, header, v) {
  if (v === undefined || v === null || v === '') return -1;
  if (typeof v === 'number') return v < header.length ? v : -1;
  const i = map.get(norm(v));
  return i === undefined ? -1 : i;
}

// letters: single letters (D, C, S, H) count only in a column whose header
// names a direction; in a bare "Type" column C or D can mean card or direct
// debit.
function indicator(v, letters = true) {
  const s = indWord(v);
  if (!letters && s.length === 1 && s !== '+' && s !== '-') return 0;
  if (IND_OUT.test(s)) return -1;
  if (IND_IN.test(s)) return 1;
  return 0;
}

// Headers whose role is something else (category, card, location, notes):
// never read as a direction column by their contents alone.
const NOT_MARKER = /categor|merchant|card|location|city|state|country|zip|address|note|memo|tag|label|member|purchased|reference|ref|check|cheque|desc|detail|narrative|name|payee|currency|account|acct|iban|status|stage|id$|number|mcc|channel|method|bank|branch|time|date/;
// A header that names a direction ("D/C", "Flow", "Dr/Cr"): single letters
// count there.
const DIRECTION_LIKE = /direction|debit|credit|^dc$|^cd$|^drcr|^crdr|^dr$|^cr$|flow|inout|outin|^sign$|indicator|afbij|sollhaben/;

// The indicator column: the first named candidate whose filled cells are
// mostly indicator words; else (second check, N3) any other column of few
// distinct values that holds direction words, whatever its header.
// known: marker words the user has answered (options.markerSigns); notMarker:
// columns the user said are not a direction column.
function findIndicator(header, map, used, data, amountCol = -1, known = {}, notMarker = []) {
  const tried = new Set(used);
  const unsigned = amountCol >= 0 && data.some((r) => cell(r, amountCol)) && !data.some((r) => NEG_TEXT.test(cell(r, amountCol)));
  const isKnown = (v) => Object.prototype.hasOwnProperty.call(known, indWord(v));
  for (;;) {
    const i = findCol(map, DRCR_NAMES, tried, { header });
    if (i < 0) break;
    tried.add(i);
    if (notMarker.includes(String(header[i]).trim())) continue;
    const vals = data.map((r) => cell(r, i)).filter(Boolean);
    // A column named only "Type", "Transaction type" or "Details" must be
    // mostly whole indicator words; a column named as a direction (Af Bij,
    // CreditDebet, Cr/Dr, Indicator) needs one, and single letters count.
    const generic = GENERIC_MARKER.has(norm(header[i]));
    const hits = vals.filter((v) => indicator(v, !generic) !== 0 || isKnown(v)).length;
    // With amounts that carry no minus sign at all, any direction word makes
    // the column the direction column: the other words are then asked about
    // (review phase 2, finding 1).
    if (hits && (!generic || hits / vals.length >= 0.5 || unsigned)) return { col: i, letters: !generic };
  }
  // Any other column (second check, N3): few distinct short values, and
  // direction words in it.
  for (let i = 0; i < header.length; i++) {
    if (used.has(i) || i === amountCol || notMarker.includes(String(header[i]).trim())) continue;
    const k = loose(header[i]);
    const dirName = DIRECTION_LIKE.test(k);
    const vals = data.map((r) => cell(r, i)).filter(Boolean);
    if (!vals.length) continue;
    // Any header, once the user has said what each word means (third
    // check, C5: Category, Notes).
    if (!dirName && NOT_MARKER.test(k) && !(unsigned && vals.every((v) => isKnown(v)))) continue;
    // A column of one value cannot say which way the money went; the
    // user's answers belong to the column the question named (review
    // round 4, R4-N2).
    if (new Set(vals.map(indWord)).size < 2 && !dirName) continue;
    const distinct = new Set(vals.map(indWord));
    if (distinct.size > 6 || [...distinct].some((v) => v.length > 24 || (/\d/.test(v) && !isKnown(v)))) continue;
    // Under a header that does not name a direction ("Payment Type" with
    // Credit and Debit card types), words decide nothing on their own: the
    // column is used only once the user has said what each word means
    // (review round 1, finding 2).
    if (!dirName) {
      if (unsigned && vals.every((v) => isKnown(v))) return { col: i, letters: false };
      // Third check (C12): with signed amounts, a column of whole direction
      // words (DEBIT, CREDIT) that agree with the signs on every row, both
      // directions present, states the direction the file already writes:
      // it settles the sign question and changes no amount.
      if (!unsigned && amountCol >= 0) {
        const rowsW = data.filter((r) => cell(r, i) && cell(r, amountCol));
        const agree = rowsW.length >= 2 && rowsW.length === vals.length && rowsW.every((r) => { const d = indicator(cell(r, i), false); return d !== 0 && (d < 0) === NEG_TEXT.test(cell(r, amountCol)); });
        const dirs = new Set(rowsW.map((r) => indicator(cell(r, i), false)));
        if (agree && dirs.size === 2) return { col: i, letters: false };
      }
      continue;
    }
    const hits = vals.filter((v) => indicator(v, dirName) !== 0 || isKnown(v)).length;
    if (!hits) continue;
    if (unsigned || vals.every((v) => indicator(v, dirName) !== 0 || isKnown(v)) || hits / vals.length >= 0.5) return { col: i, letters: dirName };
  }
  return { col: -1, letters: false };
}

// A column of unsigned amounts may still get its direction from a column of
// two words that are not known direction words ("Spend" / "Earn"): the user
// is asked which one means money out (second check, N3).
function markerCandidate(header, used, data, amountCol, notMarker = []) {
  for (let i = 0; i < header.length; i++) {
    if (used.has(i) || i === amountCol || notMarker.includes(String(header[i]).trim())) continue;
    const k = loose(header[i]);
    const vals = data.map((r) => cell(r, i)).filter(Boolean);
    // Third check (C5): under a header with another role (Category, Notes,
    // Details), a column of a few values that holds a direction word or
    // letter is still offered as a question; it never decides on its own.
    if (!DIRECTION_LIKE.test(k) && NOT_MARKER.test(k) && !(/categor|note|memo|detail|remark|comment|tag|label|class|group|code/.test(k) && (vals.some((v) => indicator(v, true) !== 0) || new Set(vals.map((v) => v.trim())).size === 2))) continue;
    if (vals.length < 2) continue;
    const distinct = [...new Set(vals.map((v) => v.trim()))];
    // Two to six words (review round 1, finding 3: Sale, Return, Payment).
    const zeroOne = distinct.length === 2 && distinct.every((v) => v === '0' || v === '1');
    if (!zeroOne && (distinct.length < 2 || distinct.length > 6 || distinct.some((v) => v.length > 24 || /\d/.test(v) || !/\p{L}|^[+-]$/u.test(v)))) continue;
    // Every value different: words like a description ("COFFEE BAR") are
    // not markers; single short words ("ATM", "Salary") may be.
    if (distinct.length >= vals.length && !DIRECTION_LIKE.test(k) && !distinct.some((v) => indicator(v, false)) && distinct.some((v) => /\s/.test(v) || v.length > 12)) continue;
    return i;
  }
  return -1;
}

function currencyCols(header) {
  const want = new Set(CURRENCY_NAMES.map(loose));
  const out = [];
  header.forEach((h, i) => { if (want.has(loose(h))) out.push(i); });
  return out;
}

// Currency named in an amount column header: "Amount (EUR)", "Betrag (€)",
// "CAD$", "Amount USD".
export function headerCurrency(h) {
  const s = String(h || '').trim();
  let m = /\(([A-Za-z]{3})\)\s*$/.exec(s) || /\s([A-Z]{3})$/i.exec(s) || /^([A-Z]{3})\$$/i.exec(s);
  if (m && KNOWN_CURRENCIES.has(m[1].toUpperCase())) return m[1].toUpperCase();
  if (/\(\s*€\s*\)|€/.test(s)) return 'EUR';
  if (/\(\s*£\s*\)|£/.test(s)) return 'GBP';
  return null;
}

// Currency shown inside one amount cell: an ISO code ("EUR 12.00",
// "12,00 EUR") or a symbol that names one currency (€, £, C$, A$, NZ$, US$,
// HK$). A plain "$" names no currency (US, Canadian, Australian...).
export function amountCurrency(v) {
  const s = String(v || '');
  const m = /(?:^|[^A-Za-z])([A-Z]{3})(?:$|[^A-Za-z])/.exec(s);
  if (m && KNOWN_CURRENCIES.has(m[1])) return m[1];
  if (s.includes('€')) return 'EUR';
  if (s.includes('£')) return 'GBP';
  const d = /(?:^|[^A-Z])(US|C|A|NZ|HK)\$/.exec(s);
  if (d) return { US: 'USD', C: 'CAD', A: 'AUD', NZ: 'NZD', HK: 'HKD' }[d[1]];
  return null;
}

// Currency names written out in a Currency column ("Euro", "US Dollar").
// A bare "Dollar" names no currency.
const CURRENCY_WORDS = new Map(Object.entries({
  'euro': 'EUR', 'euros': 'EUR', 'us dollar': 'USD', 'us dollars': 'USD', 'u.s. dollar': 'USD', 'u.s. dollars': 'USD', 'united states dollar': 'USD', 'american dollar': 'USD',
  'pound sterling': 'GBP', 'pounds sterling': 'GBP', 'british pound': 'GBP', 'british pounds': 'GBP', 'sterling': 'GBP', 'canadian dollar': 'CAD', 'canadian dollars': 'CAD',
  'australian dollar': 'AUD', 'australian dollars': 'AUD', 'new zealand dollar': 'NZD', 'swiss franc': 'CHF', 'swiss francs': 'CHF', 'japanese yen': 'JPY', 'yen': 'JPY',
  'swedish krona': 'SEK', 'norwegian krone': 'NOK', 'danish krone': 'DKK', 'mexican peso': 'MXN', 'indian rupee': 'INR', 'singapore dollar': 'SGD', 'hong kong dollar': 'HKD',
}));
function cellCurrency(v) {
  const s = String(v || '').trim().toUpperCase();
  if (/^[A-Z]{3}$/.test(s)) return s;
  if (s === '€') return 'EUR';
  if (s === '£') return 'GBP';
  const w = CURRENCY_WORDS.get(s.toLowerCase().replace(/\s+/g, ' '));
  return w || null;
}

// An amount column next to separate debit and credit columns: is it the
// same money (signed, or unsigned with the direction in the pair), a running
// balance of the pair, or something else? Rows: the data rows; date: the
// date column (only rows with a date are compared).
function amountVsPair(rows, date, a, d, c, weak = false, skip = () => false) {
  const data = rows.slice(0, 5000).filter((r) => isDate(cell(r, date)) && !skip(r));
  const decimal = analyzeDecimal(data.flatMap((r) => [cell(r, a), cell(r, d), cell(r, c)])).decimal || '.';
  const P = (r, i) => { const x = cell(r, i); if (!x) return null; const v = parseMoney(x, decimal); return v === null || Number.isNaN(v) ? NaN : v; };
  const A = [], N = [];
  let compared = 0, exact = true, mag = true, conflict = -1, orphan = -1, signDiff = -1;
  data.forEach((r, k) => {
    const av = P(r, a), dv = P(r, d), cv = P(r, c);
    const net = dv === null && cv === null ? 0 : Number.isNaN(dv) || Number.isNaN(cv) ? NaN : Math.abs(cv || 0) - Math.abs(dv || 0);
    A.push(av); N.push(net);
    // A weak name ("Total") filled on a row where the pair is blank is a
    // sign of a balance or total, not an amount (review 2026-11-18).
    if (weak && net === 0 && typeof av === 'number' && av !== 0 && orphan < 0) orphan = k;
    if (av === null || Number.isNaN(av) || Number.isNaN(net) || net === 0) return;
    compared++;
    if (av !== net) { exact = false; if (signDiff < 0) signDiff = k; }
    if (Math.abs(av) !== Math.abs(net)) { mag = false; if (conflict < 0) conflict = k; }
  });
  if (orphan < 0 && (!compared || exact)) return { kind: 'same' };
  if (orphan < 0 && mag) return { kind: 'unsigned', row: data[signDiff] };
  // Running balance of the pair, oldest or newest first.
  const ok = A.every((v) => typeof v === 'number' && !Number.isNaN(v)) && N.every((v) => !Number.isNaN(v)) && A.length >= 2;
  if (ok) {
    let up = true, down = true;
    for (let r = 1; r < A.length; r++) {
      if (A[r] - A[r - 1] !== N[r]) up = false;
      if (A[r - 1] - A[r] !== N[r - 1]) down = false;
    }
    if (up || down) return { kind: 'balance' };
  }
  return { kind: 'conflict', row: data[conflict >= 0 ? conflict : orphan] };
}

// Card exports known by their header row (second check, N1): positive
// says whether a purchase is a positive number in that layout.
function cardIssuer(header) {
  const hk = new Set(header.map(loose));
  const has = (...xs) => xs.every((x) => hk.has(loose(x)));
  if (has('Card Member') || (has('Appears On Your Statement As') && (has('Extended Details') || has('Account #')))) return { name: 'an American Express', positive: true };
  if (has('Trans. Date', 'Post Date', 'Description', 'Amount', 'Category') && !hk.has('type') && !hk.has('memo')) return { name: 'a Discover', positive: true };
  if (has('Clearing Date', 'Purchased By') || has('Clearing Date', 'Merchant', 'Category', 'Type')) return { name: 'an Apple Card', positive: true };
  if (has('Transaction Date', 'Post Date', 'Description', 'Category', 'Type', 'Amount')) return { name: 'a Chase card', positive: false };
  if (has('Posted Date', 'Reference Number', 'Payee', 'Address', 'Amount')) return { name: 'a Bank of America card', positive: false };
  // Bank account layouts that write money out with a minus sign and carry
  // no balance (layouts/bank-LAYOUTS.md): their signs need no question.
  if (has('Number', 'Date', 'Account', 'Amount', 'Subcategory', 'Memo')) return { name: 'a Barclays', positive: false, bank: true };
  if (has('Account Type', 'Account Number', 'Transaction Date', 'Cheque Number', 'Description 1', 'Description 2', 'CAD$')) return { name: 'an RBC', positive: false, bank: true };
  if (has('Booking Date', 'Value Date', 'Partner Name', 'Partner Iban', 'Payment Reference', 'Amount (EUR)')) return { name: 'an N26', positive: false, bank: true };
  if (has('Date', 'Payee', 'Account number', 'Transaction type', 'Payment reference', 'Category', 'Amount (EUR)')) return { name: 'an N26', positive: false, bank: true };
  if (has('Buchungsdatum', 'Wertstellung', 'Zahlungspflichtige*r', 'Verwendungszweck', 'Umsatztyp', 'Betrag (€)')) return { name: 'a DKB', positive: false, bank: true };
  if (has('Datum', 'Bedrag', 'Rekening', 'Tegenrekening', 'Naam', 'Omschrijving')) return { name: 'a bunq', positive: false, bank: true };
  // Bank account layouts with a balance (a balance cannot tell a bank from a
  // card balance owed, so the layout is what is known; review round 6).
  for (const [name, cols] of KNOWN_BANKS) if (has(...cols)) return { name, positive: false, bank: true };
  return null;
}
// From layouts/bank-LAYOUTS.md (gen/gen-bank-csv.mjs), checking and savings
// accounts that write money out with a minus sign.
const KNOWN_BANKS = [
  ['a Chase checking', ['Details', 'Posting Date', 'Description', 'Amount', 'Type', 'Balance', 'Check or Slip #']],
  ['a Bank of America checking', ['Date', 'Description', 'Amount', 'Running Bal.']],
  ['a Capital One 360', ['Account Number', 'Transaction Date', 'Transaction Amount', 'Transaction Type', 'Transaction Description', 'Balance']],
  ['a Starling', ['Date', 'Counter Party', 'Reference', 'Type', 'Amount (GBP)', 'Balance (GBP)']],
  ['a Monzo', ['Transaction ID', 'Date', 'Time', 'Type', 'Name', 'Emoji', 'Category', 'Amount', 'Currency']],
  ['a Revolut', ['Type', 'Product', 'Started Date', 'Completed Date', 'Description', 'Amount', 'Fee', 'Currency', 'State', 'Balance']],
  ['a Rabobank', ['IBAN/BBAN', 'Munt', 'Volgnr', 'Datum', 'Bedrag', 'Saldo na trn']],
  ['a KBC', ['Rekeningnummer', 'Rubrieknaam', 'Naam', 'Munt', 'Afschriftnummer', 'Datum', 'Omschrijving', 'Bedrag', 'Saldo']],
  ['a DKB', ['Buchungstag', 'Wertstellung', 'Buchungstext', 'Auftraggeber / Begünstigter', 'Verwendungszweck', 'Betrag (EUR)']],
  ['a Sparkasse', ['Auftragskonto', 'Buchungstag', 'Valutadatum', 'Buchungstext', 'Verwendungszweck', 'Betrag', 'Waehrung', 'Info']],
  ['an ING', ['Buchung', 'Wertstellungsdatum', 'Auftraggeber/Empfänger', 'Buchungstext', 'Verwendungszweck', 'Saldo', 'Betrag']],
  ['a Commerzbank', ['Buchungstag', 'Wertstellung', 'Umsatzart', 'Buchungstext', 'Betrag', 'Währung']],
];
const CARD_LIKE = new Set(['category', 'merchant', 'merchantname', 'merchantcategory', 'cardmember', 'cardno', 'cardnumber', 'card', 'cardending', 'cardlast4', 'purchasedby', 'clearingdate', 'mcc', 'rewards', 'points']);
const cardLike = (header) => header.some((x) => CARD_LIKE.has(loose(x)));
// Third check (C3): evidence in the header row that a file is a card
// export: card columns (Card Member, Card No., Purchased By, Clearing Date,
// MCC, Rewards), a transaction date next to a posting date with no running
// balance, or two of Category, Merchant and Reference. A header that names
// a bank account ("Checking Account Balance") is bank evidence and cancels
// it.
// Debit cards appear in bank exports too, so "Card", "Last 4", "Name On
// Card" and "Cash Back" are not card evidence (review round 2, R2-B1).
const CARD_STRONG = /^(cardmember|cardholder|cardholdername|cardno|cardnumber|cardending|cardendingin|purchasedby|clearingdate|mcc|merchantcategory|merchantcategorycode|rewards|points|rewardpoints|miles)$/;
const CARD_WEAK = /^(category|categories|merchant|merchantname|merchantcity|reference|referencenumber|referenceno|refnumber|extendeddetails|appearsonyourstatementas)$/;
const OWED_BALANCE = /^(statement balance|balance owed|outstanding balance|amount owed|current balance owed|total balance owed|balance due|new balance owed|owed)( \(?(usd|eur|gbp|cad|aud)\)?)?$/;
function cardEvidenceHeader(header) {
  const ks = header.map(loose);
  // Bank evidence: a header naming a bank account, or a check number
  // column (cards have no checks).
  const bank = header.some((x) => /\b(checking|chequing|savings|current account|share draft)\b/.test(hwords(x)) || /^(check|cheque) ?(number|no|num|#)$/.test(hwords(x).replace(/#/, ' #').trim()) || /^(checkno|checknumber|chequeno|chequenumber|check)$/.test(loose(x)));
  const strongCol = ks.some((k) => CARD_STRONG.test(k));
  const balance = header.some((x) => /balance|saldo|solde|kontostand|running/.test(loose(x)));
  const tdate = header.some((x) => /^(transaction|trans|txn|tran|purchase) ?date$/.test(hwords(x).replace(/\.$/, '')));
  const pdate = header.some((x) => /^(post|posted|posting|clearing|settlement|settled) ?date$/.test(hwords(x)));
  const weak = ks.filter((k) => CARD_WEAK.test(k)).length;
  // Fourth check (D2): a balance named as an amount owed is a card's.
  const owed = header.some((x) => OWED_BALANCE.test(hwords(x)));
  // Review round 2 (R2-B1): Category, Merchant and Reference are common in
  // bank exports too, so they are not card evidence on their own or together.
  const strong = !bank && (strongCol || owed || (tdate && pdate && !balance));
  return { strong, weak: weak > 0, bank, owed };
}
// A card payment line ("AUTOPAY PAYMENT - THANK YOU", "ONLINE PAYMENT,
// THANK YOU"): card issuers write it that way, banks do not.
// Only at the start of the text, as issuers write it: "CUSTOMER PAYMENT -
// THANK YOU" on a business bank deposit is not one (review round 2).
const CARD_PAYMENT_TEXT = /^\W*(autopay |auto pay |automatic |online |internet |mobile |electronic |e-?payment |ach |web )?(payment|pymt|pmt)( received| - received)?[\s,.\-:]*thank\s*you|^\W*thank\s*you for your payment/i;
// Final check (N1): words that mark a bank account's deposits, and check
// numbers or ATM withdrawals among its money out. Used only to keep a
// proven bank file out of the card-shape sign question.
const BANK_IN_TEXT = /\b(direct ?dep(osit)?|dir dep|(mobile|remote|atm|branch|online|ach|counter) dep(osit)?|cash deposit|deposit from|payouts?|ach credit|zelle (payment |transfer )?from|(online |mobile )?transfer from (sav|chk|checking|savings|share)\w*|xfer from|salary|wages|interest (paid|earned))\b/i;
// Not check numbers: a card paid by mailed check writes "CHECK 1201" on its
// payment lines (open-items review 2026-11-18). A fee or a .com merchant
// that carries a deposit word ("UBER INSTANT PAYOUT FEE", "SALARY.COM") is
// a purchase, not a deposit.
const BANK_OUT_TEXT = /\batm (withdrawal|w\/d|wd)\b/i;
const BANK_IN_NOT = /\bfees?\b|\.com\b/i;

function citiLayout(header) {
  const hk = new Set(header.map(loose));
  return ['status', 'date', 'description', 'debit', 'credit'].every((x) => hk.has(x));
}

// The status column: a known name; a status-like header ("Txn Status",
// "Stage", "Clearing"); or a column of few short values one of which is a
// pending or booked word, or single letters with P (second check, N4).
// strict: the value scan needs a pending word (used by the proofs, before
// the direction column is known: "Paid" / "Received" is not a status).
function findStatusCol(header, map, data, used, strict = false) {
  const colVals = (i) => data.map((r) => cell(r, i)).filter(Boolean);
  const lettersOf = (v) => v.length > 0 && v.every((y) => y.length === 1);
  // A known name wins when its values hold a status word; a "State" column
  // of US states loses to a real status column elsewhere (fuzz, review 2).
  const named = findCol(map, STATUS_NAMES, used, { header, fuzzy: false });
  const hasStatusWord = (i) => { const v = colVals(i); return v.some((y) => strictKind(y, lettersOf(v)) !== 'unknown'); };
  if (named >= 0 && hasStatusWord(named)) return named;
  const other = findStatusCol2(header, data, new Set([...used, ...(named >= 0 ? [named] : [])]), colVals, lettersOf);
  // A known status name over two or three unknown words (third check, C8).
  if (other < 0 && named >= 0 && hwords(header[named]) !== 'state' && hwords(header[named]) !== 'info') {
    const v = colVals(named); const d = new Set(v.map((y) => y.toLowerCase()));
    if (v.length >= 2 && d.size >= 2 && d.size <= 3 && [...d].every((y) => y.length > 1 && y.length <= 20 && !/\d/.test(y) && /\p{L}/u.test(y)) && ![...d].some((y) => indicator(y, false) !== 0) && !v.every((y) => /^[A-Z]{2}$/.test(y))) return named;
  }
  // A named column with no status word at all (an "Info" column of free
  // text) is not a status column (review round 2, R2-3).
  return other;
}
function findStatusCol2(header, data, used, colVals, lettersOf) {
  let st;
  // By header: a status word in the header and a status word among the
  // values.
  st = header.findIndex((x, i) => {
    if (used.has(i) || !(statusHeader(x) || /^(is )?pending( transaction| status)?$/.test(hwords(x))) || DATE_NAMES.includes(norm(x))) return false;
    const v = colVals(i);
    if (!v.length || isDate(v[0]) || v.some((y) => /\d/.test(y)) || new Set(v).size > 8) return false;
    // A "Pending" yes/no flag is read as a flag, not here.
    if (v.every((y) => /^(y|yes|n|no|true|false|x)$/i.test(y))) return false;
    return v.some((y) => strictKind(y, lettersOf(v)) !== 'unknown');
  });
  if (st >= 0) return st;
  // Third check (C8): a header that plainly names a transaction status
  // ("Lifecycle", "Zustand", "Ledger State") over two or three short words
  // none of which we know: a status column whose words are asked about.
  st = header.findIndex((x, i) => {
    if (used.has(i) || !statusHeader(x) || weakStatusHeader(x) || hwords(x) === 'state' || DATE_NAMES.includes(norm(x))) return false;
    const v = colVals(i);
    const d = new Set(v.map((y) => y.toLowerCase()));
    return v.length >= 2 && d.size >= 2 && d.size <= 3 && [...d].every((y) => y.length <= 20 && !/\d/.test(y) && /\p{L}/u.test(y) && y.length > 1) && ![...d].some((y) => indicator(y, false) !== 0) && !v.every((y) => /^[A-Z]{2}$/.test(y));
  });
  if (st >= 0) return st;
  return header.findIndex((x, i) => {
    if (used.has(i)) return false;
    const v = colVals(i);
    const d = new Set(v.map((y) => y.toLowerCase()));
    if (!v.length || d.size > 4 || [...d].some((y) => y.length > 30 || /\d/.test(y))) return false;
    const lettersOnly = [...d].every((y) => y.length === 1);
    // Third check (C4): P under a header that names a category, code, class
    // or tax is a code, never a status. Under another header ("Sts", "Clr")
    // single letters make a weak status column: P is asked about.
    if (lettersOnly && CODE_HEADER.test(hwords(x))) return false;
    // A header that names something else and no status ("Receipt",
    // "Approval", "Sync"): never a status column (review round 1, N1).
    if (OTHER_STATUS.test(hwords(x))) return false;
    // Whole values only here (review round 4, R4-1: "Pending: review later"
    // in a Remarks column is not a status).
    const kinds = [...d].map((y) => strictKind1(y, lettersOnly));
    // Under any header, a column of nothing but status words with a pending
    // one ("Transaction Type": Posted, Pending) is a status column.
    if (NOT_STATUS.test(loose(x))) return !lettersOnly && kinds.includes('pending') && kinds.includes('booked') && kinds.every((k) => k !== 'unknown');
    // By values alone a pending word is needed ("Paid" / "Received" is a
    // direction, not a status). With an unknown word or letters next to it
    // the column is weak (asked about; third check, C4 and review B2).
    // Two or three values, one a booked word ("Posted") and the others
    // unknown words: a weak status column too, its other words asked about.
    return kinds.includes('pending') || (!lettersOnly && d.size >= 2 && d.size <= 3 && kinds.filter((k) => k === 'booked').length === 1 && kinds.every((k) => k === 'booked' || k === 'unknown') && [...d].every((y) => /\p{L}/u.test(y) && y.length <= 20 && indicator(y, false) === 0) && [...d].some((y) => BOOKED.test(y)));
  });
}

// The dated rows that can prove a column's role (a running balance, a fee
// relation): pending and void rows repeat the balance, and a row whose
// status value is unknown next to known ones may be pending too.
function provingRows(rows, h, header, map, date, limit) {
  const dated = rows.slice(h + 1, h + 1 + Math.min(limit, rows.length)).filter((r) => isDate(cell(r, date)));
  const st = findStatusCol(header, map, dated.slice(0, 100), new Set([date]), true);
  if (st < 0) return dated;
  const vals = dated.map((r) => cell(r, st)).filter(Boolean);
  const letters = vals.length > 0 && vals.every((v) => v.length === 1);
  // Unknown values are set aside only next to a known booked value; next
  // to pending values only, the unknown one is the booked one ("Finalized"
  // next to "In process"; third check, fuzz).
  const anyKnown = vals.some((v) => statusKind(v, letters) === 'booked');
  // Status words none of which we know (asked later): the proofs use the
  // rows with the most common value, the likely booked ones.
  if (!vals.some((v) => statusKind(v, letters) !== 'unknown')) {
    const cnt = new Map(); for (const v of vals) cnt.set(v, (cnt.get(v) || 0) + 1);
    const top = [...cnt].sort((a, b) => b[1] - a[1])[0];
    if (top && cnt.size > 1) return dated.filter((r) => cell(r, st) === top[0] || !cell(r, st));
  }
  return dated.filter((r) => { const k = statusKind(cell(r, st), letters); return k !== 'pending' && k !== 'void' && !(anyKnown && k === 'unknown'); });
}

// Direction words inside a header ("Payments Out", "Amount In").
const inWord = /\b(in|credit|credits|deposit|deposits|received|incoming|inflow|paid in|money in)\b/;
const outWord = /\b(out|debit|debits|withdrawal|withdrawals|spent|outgoing|outflow|paid out|money out|charges?)\b/;

// Third check (C1, C2): the direction a header names in any words
// ("Checks & Debits", "Amount Debit", "Deposits & Credits", "Funds Out").
// 'out', 'in', or null when it names neither or both ("Debit/Credit").
// "in USD", "in account currency" name a currency, not a direction.
const OUT_HW = /\b(out|outs|outgoing|outgoings|outflow|outflows|debit|debits|debited|dr|withdrawal|withdrawals|withdrawn|withdraw|spent|spend|spending|charge|charges|charged|checks|cheques|subtraction|subtractions|decrease|decreases|minus|expense|expenses|expenditure|expenditures|sortie|sorties|salida|salidas|uscita|uscite|lastschrift|lastschriften|ausgang|ausgange|ausgaben|soll|af|debet|debe|cargo|cargos|addebito|addebiti|debito|egreso|egresos|afschrijving|afschrijvingen|uit)\b/;
const IN_HW = /\b(in|incoming|inflow|inflows|credit|credits|credited|cr|deposit|deposits|deposited|received|receipt|receipts|addition|additions|increase|increases|plus|income|revenue|entree|entrees|entrada|entradas|entrata|entrate|gutschrift|gutschriften|eingang|eingange|einnahmen|haben|bij|abono|abonos|accredito|accrediti|credito|ingreso|ingresos|ontvangst|bijschrijving|bijschrijvingen)\b/;
// Fourth check (D1): names of money that only comes in, which name no
// direction word ("Interest", "Dividends", "Refunds"). "Div", "Divs" and
// "Gains" are whole words of the header ("Division", "Divide" do not match);
// "Int" and "Distribution(s)" stay out: Int'l wires and HSA or owner
// distributions are money out.
const IN_NOUN = /\b(interest|interests|dividend|dividends|refund|refunds|refunded|rebate|rebates|bonus|bonuses|cashback|cash back|reward|rewards|earnings|earned|reimbursement|reimbursements|div|divs|gains|zinsen|interets|intereses|interessi|rente|renten)\b/;
function headerDir(h) {
  const k = hwords(h).replace(/\bin (?:[a-z]{3}|account|local|base|billing|card|original|home|reporting|settlement|transaction|cents|dollars|euros?|pounds?)\b.*$/, '').replace(/\bpaid out\b|\bmoney out\b/g, ' out ').replace(/\bpaid in\b|\bmoney in\b/g, ' in ');
  // A number or id column ("Check Number", "Cheque #") names no direction.
  if (/\b(number|num|no|nr|id|ref|reference)\b|#/.test(k) || /#/.test(String(h))) return null;
  const o = OUT_HW.test(k), i = IN_HW.test(k);
  return o && !i ? 'out' : i && !o ? 'in' : null;
}

// Headers of money columns that are never the transaction amount.
const NON_AMOUNT = /fee|tax|vat|gst|hst|tip|discount|shipping|rate|exchange|qty|quantity|units|price|percent|points|reward|cashback|limit|minimum|due|count|number|^no$|id$|ref(?!und)|check|cheque|card|zip|code|year|serial|instructed|foreign|original|local|orig/;

export function mapColumns(rows, mapping, opts = {}) {
  const r = mapPass(rows, mapping, opts, false);
  if (r || mapping) return r;
  // Second pass: a header row with a date column but no money column name.
  return mapPass(rows, null, opts, true) || headerless(rows, opts);
}

// The money columns of a file whose header row has a date column but no
// known money name, worked out from their contents like a file without a
// header row (second check, N2): the only money column, a balance that
// proves which column is the amount, or a pair proved by a balance; else
// the user is asked or the file is refused.
function contentColumns(rows, h, header, date, opts) {
  const hdr = header.map((x) => String(x).trim()).filter(Boolean);
  if (hdr.length < 3 || hdr.some((x) => isDate(x) || AMOUNT_CELL.test(x))) return null;
  const map = columnMap(header);
  const dataRows = provingRows(rows, h, header, map, date, Infinity);
  if (!dataRows.length) return null;
  // Account columns ("Share No", "Account") hold numbers that are not money.
  const keep = (i) => i === date || (!NON_AMOUNT.test(loose(header[i])) && !accountLike(header[i]) && findCol(columnMap([header[i]]), OWN_ACCOUNT_NAMES, new Set(), { fuzzy: false, header: [header[i]] }) !== 0);
  const sub = dataRows.map((r) => header.map((x, i) => (keep(i) ? cell(r, i) : '')));
  const res = headerless(sub, { ...opts, headerlessSign: opts.headerlessSign || 'in' }, { names: header, date });
  if (!res) return null;
  if (res.refuse || res.ask) return res;
  const q = (i) => `"${String(header[i]).trim()}"`;
  const bal = res.m.balance >= 0 ? ` and the ${q(res.m.balance)} column moves by it as a running balance` : '';
  if ([res.m.amount, res.m.debit, res.m.credit].some((i) => i >= 0 && balanceLike(header[i]))) return { refuse: HEADERED_UNSURE };
  if (res.m.amount >= 0) return { m: res.m, note: `The amounts come from the ${q(res.m.amount)} column: its name is not one we know, but it is the only column of money amounts${bal}. Check the preview.` };
  const how = res.headerless.assumedOrder === 'chosen' ? 'as you chose' : `the ${q(res.m.balance)} column shows which is which`;
  return { m: res.m, note: `Money out comes from the ${q(res.m.debit)} column and money in from the ${q(res.m.credit)} column (${how}); their names are not ones we know. Check the preview.` };
}

// A money-out / money-in pair found by its contents (third check, C1, C2):
// two partly filled money columns, never both non-zero on one row, that
// between them fill most dated rows. Returns { out, in, note } or { ask },
// or null when the file has no such single pair.
function structuralPair({ rows, h, header, date, dataRows, noMoney, opts }) {
  if (dataRows.length < 1) return null;
  const dec = analyzeDecimal(dataRows.flatMap((r) => header.map((x, i) => (i === date ? '' : cell(r, i))))).decimal || '.';
  const val = (r, i) => { const x = cell(r, i); if (!x) return null; const v = parseMoney(x, dec); return typeof v === 'number' && !Number.isNaN(v) ? v : NaN; };
  const isMoneyCol = (i) => {
    const v = dataRows.map((r) => cell(r, i)).filter(Boolean);
    return v.length > 0 && v.every((x) => AMOUNT_CELL.test(x) && !isDate(x)) && v.some((x) => MONEYISH.test(x));
  };
  const cand = header.map((x, i) => i).filter((i) => {
    if (i === date || noMoney.has(i) || balanceLike(header[i])) return false;
    // A fee, tax or reference column is never a side, unless its header
    // names a direction ("Checks & Debits").
    // ("Interest Paid" ends in "id" but is no id column; fourth check, D1.)
    if (NON_AMOUNT.test(loose(header[i]).replace(/paid$/, '')) && !headerDir(header[i])) return false;
    if (!isMoneyCol(i)) return false;
    const nz = dataRows.filter((r) => { const v = val(r, i); return typeof v === 'number' && v !== 0; }).length;
    return nz > 0 && nz < dataRows.length;
  });
  if (cand.length < 2) return null;
  const nz = (r, i) => { const v = val(r, i); return typeof v === 'number' && !Number.isNaN(v) && v !== 0; };
  const pairs = [];
  for (let a = 0; a < cand.length; a++) for (let b = a + 1; b < cand.length; b++) {
    const x = cand[a], y = cand[b];
    if (dataRows.some((r) => nz(r, x) && nz(r, y))) continue;
    const covered = dataRows.filter((r) => nz(r, x) || nz(r, y)).length;
    if (covered < Math.max(1, Math.ceil(dataRows.length * 0.8))) continue;
    pairs.push([x, y]);
  }
  if (pairs.length !== 1) return null;
  const [x, y] = pairs[0];
  const dx = headerDir(header[x]), dy = headerDir(header[y]);
  // Fourth check (D1): a column named for money that only comes in
  // ("Interest", "Dividends", "Refunds") next to a money-in column
  // ("Deposits", "Credits") is a second money-in column, not money out.
  // Two columns are a money-out / money-in pair only when the names say so
  // or a running balance proves it.
  const sx = dx || (IN_NOUN.test(hwords(header[x])) ? 'in-noun' : null), sy = dy || (IN_NOUN.test(hwords(header[y])) ? 'in-noun' : null);
  const inish = (s) => s === 'in' || s === 'in-noun';
  const bothInNamed = inish(sx) && inish(sy);
  let named = null;
  // One direction name next to a column with no direction name still names
  // the pair; a balance that rises with both columns is then asked (below).
  if (!bothInNamed) {
    if (dx === 'out' && dy !== 'out') named = [x, y];
    else if (dx === 'in' && dy !== 'in') named = [y, x];
    else if (dy === 'out' && !dx) named = [y, x];
    else if (dy === 'in' && !dx) named = [x, y];
  }
  const oneSided = !(dx && dy);
  // The user's answer.
  if (opts.pairBothIn === true) return { out: -1, in: x, in2: y, note: `As you chose, "${String(header[x]).trim()}" and "${String(header[y]).trim()}" are both money in.` };
  const chosenOut = opts.pairOut !== undefined ? [x, y].find((i) => String(header[i]).trim() === opts.pairOut) : undefined;
  const q = (i) => `"${String(header[i]).trim()}"`;
  // A running balance: a balance-named column of money, or another full
  // money column.
  const net = (o, i, r) => Math.abs(val(r, i) || 0) - Math.abs(val(r, o) || 0);
  // A balance after each row or before it ("Opening Balance"), in the
  // direction the dates run (review round 2, R2-B2).
  // One date order for the whole file: month first unless a date only
  // reads day first.
  // Both orders are tried; when every date reads either way and the two
  // disagree on the direction, the direction is unknown (review round 3).
  const dirIn = (ord) => { if (!dataRows.every((r) => parseDate(cell(r, date), ord))) return undefined; const a = parseDate(cell(dataRows[0], date), ord), b = parseDate(cell(dataRows[dataRows.length - 1], date), ord); return a < b ? true : a > b ? false : null; };
  const tm = dirIn('mdy'), td = dirIn('dmy');
  const timeDown = tm === undefined ? (td ?? null) : td === undefined ? tm : tm === td ? tm : null;
  const chainsBy = (nf, b) => {
    if (dataRows.length < 2) return false;
    const ok = [true, true, true, true];
    for (let k = 1; k < dataRows.length; k++) {
      const b1 = val(dataRows[k], b), b0 = val(dataRows[k - 1], b);
      if (typeof b1 !== 'number' || typeof b0 !== 'number' || Number.isNaN(b1) || Number.isNaN(b0)) return false;
      if (b1 - b0 !== nf(dataRows[k])) ok[0] = false;
      if (b1 - b0 !== nf(dataRows[k - 1])) ok[1] = false;
      if (b0 - b1 !== nf(dataRows[k - 1])) ok[2] = false;
      if (b0 - b1 !== nf(dataRows[k])) ok[3] = false;
    }
    const forms = timeDown === true ? [0, 1] : timeDown === false ? [2, 3] : [0, 2];
    return forms.some((f) => ok[f]);
  };
  const chains = (o, i, b) => chainsBy((r) => net(o, i, r), b);
  const bals = header.map((z, i) => i).filter((i) => i !== x && i !== y && i !== date && dataRows.every((r) => cell(r, i)) && dataRows.map((r) => cell(r, i)).every((v) => AMOUNT_CELL.test(v) && !isDate(v)));
  const fwd = bals.find((b) => chains(x, y, b)), rev = bals.find((b) => chains(y, x, b));
  // Both columns money in, as a running balance shows it.
  // Numbers are taken with their written signs: a minus sign in a money-in
  // column ("-4.15" overdraft interest) is money out (review B1).
  const both = bals.find((b) => chainsBy((r) => (val(r, x) || 0) + (val(r, y) || 0), b));
  const anyNeg = dataRows.some((r) => (val(r, x) || 0) < 0 || (val(r, y) || 0) < 0);
  const card = opts.accountType === 'creditcard' || opts.accountType === 'creditline' || cardEvidenceHeader(header).strong;
  if (chosenOut !== undefined) return { out: chosenOut, in: chosenOut === x ? y : x, note: `As you chose, ${q(chosenOut)} is money out and ${q(chosenOut === x ? y : x)} is money in.` };
  const negNote = anyNeg ? ` Numbers in ${q(x)} or ${q(y)} with a minus sign were read as money out.` : '';
  const bothIn = (note) => ({ out: -1, in: x, in2: y, note: note || (negNote ? negNote.trim() : null) });
  // On a card, "Interest" is a charge: two money-in names there are asked
  // (review B2).
  if (bothInNamed && card) return { ask: pairAsk(header, dataRows, date, x, y, val, null) };
  // "Refunds" can be refunds paid out to customers (a merchant) as well as
  // refunds received: with no balance that rises with both, asked.
  const refundOnly = (i) => !headerDir(header[i]) && /\brefund(s|ed)?\b/.test(hwords(header[i]));
  if (bothInNamed && (refundOnly(x) || refundOnly(y)) && both === undefined) return { ask: pairAsk(header, dataRows, date, x, y, val, null) };
  if (bothInNamed) {
    // The names say both are money in. A balance that proves a pair
    // instead is asked; a balance never contradicts the result.
    if ((fwd !== undefined || rev !== undefined) && both === undefined) return { ask: pairAsk(header, dataRows, date, x, y, val, `the ${q(fwd ?? rev)} column moves as if one of them were money out`, 'names-both') };
    return bothIn(null);
  }
  // Names that do not settle it: a balance that rises with both columns
  // makes both money in.
  if (!named && both !== undefined && fwd === undefined && rev === undefined && !card) return bothIn(`${q(x)} and ${q(y)} are both read as money in. Their names do not say which is which, but the ${q(both)} column rises with both as a running balance.${negNote} Check the preview.`);
  // Only a money-in name leaves the other column's direction open: under
  // the names it is money out, under a balance that rises with both it is
  // money in, so that is asked. Next to a money-out name the other column is
  // money in either way.
  if (named && oneSided && (dx === 'in' || dy === 'in') && both !== undefined && !card && timeDown !== null) return { ask: pairAsk(header, dataRows, date, x, y, val, `the ${q(both)} column rises with both of them`, true) };
  if (named) {
    const [o, i] = named;
    const agree = o === x ? fwd : rev, against = o === x ? rev : fwd;
    // The balance moves the other way: a card's balance owed rises with
    // purchases, so on a card that is expected; on a bank account the
    // names and the balance disagree, which is asked.
    if (against !== undefined && agree === undefined && !card && timeDown !== null) return { ask: pairAsk(header, dataRows, date, x, y, val, `the ${q(against)} column moves the other way: it rises with ${q(o)} and falls with ${q(i)}`) };
    // Fourth check (fuzz): the balance moves by the other column's numbers
    // with their own signs: that column is a signed amount, not a side.
    if (agree === undefined && bals.some((b) => chainsBy((r) => (val(r, i) || 0) - Math.abs(val(r, o) || 0), b)) && dataRows.some((r) => (val(r, i) || 0) < 0)) return null;
    return { out: o, in: i, note: null };
  }
  // (A balance that also rises with both columns proves neither reading.)
  if (fwd !== undefined && rev === undefined && both === undefined && !card) return { out: x, in: y, note: `Money out comes from the ${q(x)} column and money in from the ${q(y)} column. Their names do not say which is which, but the ${q(fwd)} column moves that way as a running balance. Check the preview.` };
  if (rev !== undefined && fwd === undefined && both === undefined && !card) return { out: y, in: x, note: `Money out comes from the ${q(y)} column and money in from the ${q(x)} column. Their names do not say which is which, but the ${q(rev)} column moves that way as a running balance. Check the preview.` };
  return { ask: pairAsk(header, dataRows, date, x, y, val, null) };
}
function pairAsk(header, dataRows, date, x, y, val, why, offerBoth = !why) {
  const q = (i) => `"${String(header[i]).trim()}"`;
  const ex = (i) => { const r = dataRows.find((row) => { const v = val(row, i); return typeof v === 'number' && v !== 0; }); return { date: cell(r, date), value: cell(r, i).replace(/^[+\-]/, '') }; };
  const A = ex(x), B = ex(y);
  // Fourth check (D1): the names say both columns are money in, but a
  // balance moves as if one were money out.
  const bothNamed = offerBoth === 'names-both';
  return {
    message: bothNamed ? `This file has two amount columns, ${q(x)} and ${q(y)}, and their names say both are money in, but ${why}. Choose how to read them, or check the file and upload it again.` : why ? `This file has two amount columns, ${q(x)} and ${q(y)}, and their names say which is money out, but ${why}. Choose which column is money out, or check the file and upload it again.` : `This file has two amount columns, ${q(x)} and ${q(y)}, and nothing in the file shows which is money out. Choose which column is money out, or rename them "Money out" and "Money in" and upload the file again.`,
    details: {
      kind: 'choice', option: 'pairOut', sample: A.date,
      question: offerBoth ? `Which column is money out: ${q(x)}, ${q(y)}, or neither?` : `Which column is money out: ${q(x)} or ${q(y)}?`,
      help: `${q(x)} has ${A.value} on ${A.date}; ${q(y)} has ${B.value} on ${B.date}.${why ? ` The names say one thing, but ${why}. On a credit card the balance owed rises with purchases; on a bank account the balance falls with money out.` : ''} Your answer applies to the whole file.`,
      candidates: [
        { value: String(header[x]).trim(), label: `${q(x)} is money out`, explain: `${A.date} becomes -${A.value}, ${B.date} becomes +${B.value}` },
        { value: String(header[y]).trim(), label: `${q(y)} is money out`, explain: `${A.date} becomes +${A.value}, ${B.date} becomes -${B.value}` },
        ...(offerBoth ? [{ option: 'pairBothIn', value: true, label: 'Neither, both are money in', explain: `${A.date} becomes +${A.value}, ${B.date} becomes +${B.value}` }] : []),
      ],
    },
  };
}

// A row of names only (no cell reads as a date or an amount) that names a
// date column and a money column ("Date,Amount Due,Minimum Payment").
// weakOk: a weak money name ("Total Amount", "Value") also counts.
function namesHeader(row, weakOk = false) {
  let filled = 0;
  for (const v of row) {
    const t = String(v).trim();
    if (!t) continue;
    filled++;
    if (isDate(t)) return false;
    for (const dec of ['.', ',']) { const x = parseMoney(t, dec); if (x !== null && !Number.isNaN(x)) return false; }
  }
  if (filled < 3) return false;
  const map = columnMap(row);
  return findCol(map, DATE_NAMES, new Set(), { header: row }) >= 0
    && ([AMOUNT_NAMES, DEBIT_NAMES, CREDIT_NAMES].some((n) => findCol(map, n, new Set(), { header: row }) >= 0)
      || (weakOk && row.some((v) => isWeakAmount(v))));
}

// Morning 2026-11-27: a title row above the real header that names a date
// and a money column ("Date,Amount Due,Minimum Payment" over "Posted
// Date,Description,Amount") was taken as the header, so no amount could be
// read. A names-only row is not the header when another names-only row with
// a date and a money name follows it before any row with a date cell, with
// at most 3 lines between them (a subtitle, or a summary line such as
// "10/01/2026 - 10/31/2026,1133.40,Checking"): the header is the one right
// above the data. A row with a date cell ends the search, so a header with
// rows of its own is never passed over.
function laterHeader(rows, h, lim) {
  if (!namesHeader(rows[h], true)) return false;
  let between = 0;
  for (let k = h + 1; k < lim; k++) {
    const r = rows[k];
    if (!r.some((v) => String(v).trim())) continue;
    if (namesHeader(r)) return true;
    if (r.some((v) => isDate(String(v).trim()))) return false;
    if (++between > 3) return false;
  }
  return false;
}

function mapPass(rows, mapping, opts = {}, contentsOk = false) {
  const lim = Math.min(rows.length, 40);
  for (let h = 0; h < lim; h++) {
    const header = rows[h];
    const map = columnMap(header);
    let m;
    if (!mapping && laterHeader(rows, h, lim)) continue;
    if (mapping) {
      m = { date: resolve(map, header, mapping.date), description: resolve(map, header, mapping.description), amount: resolve(map, header, mapping.amount), debit: resolve(map, header, mapping.debit), credit: resolve(map, header, mapping.credit), id: resolve(map, header, mapping.id), drcr: resolve(map, header, mapping.drcr), drcrLetters: true, ownAccount: -1, balance: -1, counterparty: -1, payer: -1, payee: -1, status: -1, fee: -1, currency: -1 };
      if (m.date < 0 || (m.amount < 0 && m.debit < 0 && m.credit < 0)) continue;
    } else {
      const used = new Set();
      let date = findCol(map, DATE_NAMES, used, { header });
      // Second pass: a header that is not a known date name ("Txn Dt",
      // "When") over a column whose cells are all dates.
      if (date < 0 && contentsOk) {
        const below = rows.slice(h + 1, h + 21).filter((r) => r.some((v) => String(v).trim()));
        if (below.length && header.filter((x) => String(x).trim()).length >= 3 && !header.some((x) => isDate(String(x).trim()))) {
          date = header.findIndex((x, i) => String(x).trim() && below.filter((r) => isDate(cell(r, i))).length >= Math.max(1, Math.ceil(below.length * 0.6)));
        }
      }
      if (date < 0) continue;
      used.add(date);
      const notes0 = [];
      // Balance columns ("Total Balance", "Net Balance", "Saldo") are never
      // read as money columns.
      const noMoney = new Set(used);
      header.forEach((x, i) => { if (balanceLike(x)) noMoney.add(i); });
      // A column of words ("Debit Credit Code" with Charge and Refund,
      // "Movement Type") is never a money column, whatever its name
      // (second check, fuzz).
      {
        const below = rows.slice(h + 1, h + 201).filter((r) => isDate(cell(r, date)));
        header.forEach((x, i) => {
          if (i === date) return;
          const v = below.map((r) => cell(r, i)).filter(Boolean);
          if (v.length && v.filter((y) => !/\d/.test(y)).length > v.length / 2) noMoney.add(i);
        });
      }
      // A header that names one direction ("Amount Debit", "Amount Credit")
      // is a side of a money-out / money-in pair, never the signed amount
      // (third check, C2).
      // Only when the file also names the other direction: "Charge Amount"
      // alone is the amount column.
      const dirs0 = header.map((x) => headerDir(x));
      const noAmt = new Set([...noMoney, ...header.map((x, i) => i).filter((i) => dirs0[i] && dirs0.some((d, j) => j !== i && d && d !== dirs0[i]))]);
      let amount = findCol(map, AMOUNT_NAMES, noAmt, { header });
      // A strong name anywhere ("Amount ($)") beats a weak one found first
      // by the loose match.
      if (amount >= 0 && isWeakAmount(header[amount])) {
        const strong = findCol(map, AMOUNT_NAMES.filter((n) => !isWeakAmount(n)), noAmt, { header });
        if (strong >= 0) amount = strong;
      }
      let weak = amount >= 0 && isWeakAmount(header[amount]);
      // A Fee column and a Net (or Net Amount) column: Net is what reached
      // the account, after the fee, so it is the amount and the fee is never
      // taken off again (review phase 2, finding 2).
      const netIdx = header.findIndex((x, i) => !noMoney.has(i) && isNetName(x));
      const feeIdx = header.findIndex((x, i) => i !== netIdx && isFeeName(x));
      const netWithFee = netIdx >= 0 && feeIdx >= 0 && opts.amountColumn === undefined;
      const grossIdx = netWithFee && amount >= 0 && amount !== netIdx ? amount : -1;
      if (netWithFee) { amount = netIdx; weak = false; }
      // Dated, booked rows and the columns that hold money under a header
      // that is not a known name (second check, N2 and N6).
      const dataRows = provingRows(rows, h, header, map, date, 5000);
      const moneyLike = (i) => {
        if (i === date || noMoney.has(i) || NON_AMOUNT.test(loose(header[i]))) return false;
        const v = dataRows.map((r) => cell(r, i)).filter(Boolean);
        return v.length > 0 && v.every((x) => AMOUNT_CELL.test(x) && !isDate(x)) && v.some((x) => MONEYISH.test(x));
      };
      const knownName = (i, names) => { const k = loose(header[i]), k2 = norm(header[i]); return names.some((n) => loose(n) === k || k2.startsWith(n + ' ') || k2.startsWith(n + '(')); };
      // A debit or credit name that says the other direction ("Payments
      // Out") is not a known name.
      const k2 = (i) => norm(header[i]);
      const knownDir = (i) => (knownName(i, DEBIT_NAMES) && !(inWord.test(k2(i)) && !outWord.test(k2(i)))) || (knownName(i, CREDIT_NAMES) && !(outWord.test(k2(i)) && !inWord.test(k2(i))));
      const unknownMoney = header.map((x, i) => i).filter((i) => i !== amount && !isWeakAmount(header[i]) && !knownName(i, AMOUNT_NAMES) && !knownDir(i) && moneyLike(i));
      const dec0 = analyzeDecimal(dataRows.flatMap((r) => header.map((x, i) => (moneyLike(i) || i === feeIdx ? cell(r, i) : '')))).decimal || '.';
      const val0 = (r, i) => { const x = cell(r, i); if (!x) return null; const v = parseMoney(x, dec0); return typeof v === 'number' && !Number.isNaN(v) ? v : NaN; };
      // A running balance: B moves by A from row to row, oldest or newest first.
      const moves = (a, b) => {
        if (dataRows.length < 2) return false;
        let up = true, down = true;
        for (let k = 1; k < dataRows.length; k++) {
          const A1 = val0(dataRows[k], a), A0 = val0(dataRows[k - 1], a), B1 = val0(dataRows[k], b), B0 = val0(dataRows[k - 1], b);
          if (!(B1 - B0 === A1)) up = false;
          if (!(B0 - B1 === A0)) down = false;
        }
        return up || down;
      };
      // A Fee column and two money columns where one is the other minus the
      // fee on every row ("Subtotal", "Fees", "Total"): the smaller one is
      // what reached the account, so it is the amount and the fee is not
      // taken off again (second check, N6).
      let feeSettled = false;
      let provenBal = -1;
      if (!netWithFee && feeIdx >= 0 && opts.amountColumn === undefined) {
        const cands = header.map((x, i) => i).filter((i) => i !== feeIdx && i !== date && (i === amount || ((moneyLike(i) || isWeakAmount(header[i])) && !noMoney.has(i))));
        const hits = [];
        for (const x of cands) for (const y of cands) {
          if (x === y) continue;
          let feeSeen = false, ok = dataRows.length > 0;
          for (const r of dataRows) {
            const xv = val0(r, x), yv = val0(r, y), fv = val0(r, feeIdx) || 0;
            if (typeof xv !== 'number' || typeof yv !== 'number' || Number.isNaN(xv) || Number.isNaN(yv) || Number.isNaN(fv)) { ok = false; break; }
            if (fv) feeSeen = true;
            if (yv !== xv - Math.abs(fv)) { ok = false; break; }
          }
          if (ok && feeSeen) hits.push([x, y]);
        }
        if (hits.length === 1) {
          const [x, y] = hits[0];
          amount = y; weak = false; feeSettled = true;
          noMoney.add(x);
          notes0.push(`The "${String(header[y]).trim()}" column is "${String(header[x]).trim()}" minus "${String(header[feeIdx]).trim()}" on every row, so "${String(header[y]).trim()}" (what reached the account) is the amount and the fee was not taken off again.`);
        }
      }
      // A weak amount ("Sum After") next to two partly filled money columns
      // under other names ("Sent", "Got"): the weak one may be the running
      // balance of a pair, so the money columns are worked out from their
      // contents on the second pass (second check, fuzz).
      let forceContents = false;
      if (weak && opts.amountColumn === undefined) {
        const partial = header.map((x, i) => i).filter((i) => i !== amount && moneyLike(i) && dataRows.some((r) => !cell(r, i)));
        if (partial.length >= 2 && partial.some((i) => !knownDir(i) && !knownName(i, AMOUNT_NAMES))) {
          if (!contentsOk) continue;
          amount = -1; weak = false; forceContents = true;
        }
      }
      // A weak amount ("Total") next to columns of money under unknown
      // headers ("Amt", "Movimiento"): one may be the running balance of the
      // other; else the user picks (second check, N2).
      if (weak) {
        const otherWeak = header.map((x, i) => i).filter((i) => i !== amount && !noMoney.has(i) && (isWeakAmount(header[i]) || unknownMoney.includes(i)));
        const chosen = opts.amountColumn !== undefined ? header.findIndex((x) => String(x).trim() === opts.amountColumn) : -1;
        if (chosen >= 0 && (chosen === amount || otherWeak.includes(chosen))) {
          amount = chosen;
          notes0.push(`As you chose, the amounts come from the "${String(header[chosen]).trim()}" column.`);
        } else if (otherWeak.length) {
          const st = findCol(map, STATUS_NAMES, new Set([date]), { header, fuzzy: false });
          const keep = rows.slice(h + 1, h + 5001).filter((r) => isDate(cell(r, date)) && !(st >= 0 && ['pending', 'void'].includes(statusKind(cell(r, st)))));
          const all = [amount, ...otherWeak];
          const dec = analyzeDecimal(keep.flatMap((r) => all.map((i) => cell(r, i)))).decimal || '.';
          const V = (r, i) => { const v = parseMoney(cell(r, i), dec); return typeof v === 'number' && !Number.isNaN(v) ? v : NaN; };
          const moves = (a, b) => {
            if (keep.length < 2) return false;
            let up = true, down = true;
            for (let k = 1; k < keep.length; k++) {
              const A1 = V(keep[k], a), A0 = V(keep[k - 1], a), B1 = V(keep[k], b), B0 = V(keep[k - 1], b);
              if (!(B1 - B0 === A1)) up = false;
              if (!(B0 - B1 === A0)) down = false;
            }
            return up || down;
          };
          const fits = all.filter((a) => all.some((b) => b !== a && moves(a, b)));
          if (fits.length === 1) {
            const bal = all.find((b) => b !== fits[0] && moves(fits[0], b));
            amount = fits[0];
            provenBal = bal;
            notes0.push(`The "${String(header[bal]).trim()}" column moves by the "${String(header[amount]).trim()}" amounts from row to row, so it was read as a running balance and "${String(header[amount]).trim()}" as the amount.`);
          } else {
            const r0 = keep[0] || rows[h + 1] || [];
            const what = cell(r0, date);
            return { h, header, m: { date, amount: -1, debit: -1, credit: -1 }, ask: {
              message: `This file has ${all.length} columns that could hold the amount (${all.map((i) => `"${String(header[i]).trim()}"`).join(', ')}), and the numbers do not show which one is a balance. Choose the amount column, or delete the others and upload the file again.`,
              details: {
                kind: 'choice', option: 'amountColumn', sample: what,
                question: 'Which column holds the transaction amounts?',
                help: `On ${what}: ${all.map((i) => `"${String(header[i]).trim()}" ${cell(r0, i) || 'empty'}`).join(', ')}. A balance or total column is not an amount. Your answer applies to the whole file.`,
                candidates: all.map((i) => ({ value: String(header[i]).trim(), label: `"${String(header[i]).trim()}"`, explain: `${cell(r0, i) || 'empty'} on ${what}` })),
              },
            }, notes: [] };
          }
        }
        for (const i of otherWeak) if (i !== amount) noMoney.add(i);
        weak = isWeakAmount(header[amount]);
      } else if (amount >= 0 && !netWithFee && !feeSettled) {
        // A known amount name next to a weak one ("Amount" and "Net",
        // "Amount" and "Total") that holds other numbers: a running balance
        // is fine, anything else is a question (second check, N10).
        // Third check: another column with an amount name ("Amount (EUR)"
        // next to "Txn Amt USD") is compared the same way.
        const others = header.map((x, i) => i).filter((i) => i !== amount && !noMoney.has(i) && (isWeakAmount(header[i]) || (knownName(i, AMOUNT_NAMES) && !headerDir(header[i]) && !BILLING_NAMES.includes(norm(header[i])))) && moneyLike(i));
        // A running balance of the amount, or (amounts without signs, the
        // direction in a marker column) a balance that moves by the amount's
        // size from row to row; rows with no amount (information lines) are
        // skipped.
        const movesBySize = (a, b) => {
          const rs = dataRows.filter((r) => typeof val0(r, a) === 'number' && !Number.isNaN(val0(r, a)) && typeof val0(r, b) === 'number' && !Number.isNaN(val0(r, b)));
          if (rs.length < 2) return false;
          let up = true, down = true;
          for (let k = 1; k < rs.length; k++) {
            const d = val0(rs[k], b) - val0(rs[k - 1], b);
            if (Math.abs(d) !== Math.abs(val0(rs[k], a))) up = false;
            if (Math.abs(d) !== Math.abs(val0(rs[k - 1], a))) down = false;
          }
          return up || down;
        };
        const differ = others.filter((i) => dataRows.some((r) => val0(r, i) !== null && val0(r, i) !== val0(r, amount)) && !moves(amount, i) && !movesBySize(amount, i));
        const chosen = opts.amountColumn !== undefined ? header.findIndex((x) => String(x).trim() === opts.amountColumn) : -1;
        if (differ.length && chosen >= 0 && (chosen === amount || differ.includes(chosen))) {
          if (chosen !== amount) { noMoney.add(amount); amount = chosen; }
          notes0.push(`As you chose, the amounts come from the "${String(header[amount]).trim()}" column.`);
          for (const i of differ) noMoney.add(i);
        } else if (differ.length) {
          const all = [amount, ...differ];
          const r0 = dataRows.find((r) => differ.some((i) => val0(r, i) !== val0(r, amount))) || dataRows[0] || rows[h + 1] || [];
          const what = cell(r0, date);
          return { h, header, m: { date, amount: -1, debit: -1, credit: -1 }, ask: {
            message: `This file has ${all.length} columns that could hold the amount (${all.map((i) => `"${String(header[i]).trim()}"`).join(', ')}), and they hold different numbers that are not a running balance. Choose the amount column, or delete the others and upload the file again.`,
            details: {
              kind: 'choice', option: 'amountColumn', sample: what,
              question: 'Which column holds the amount that left or reached the account?',
              help: `On ${what}: ${all.map((i) => `"${String(header[i]).trim()}" ${cell(r0, i) || 'empty'}`).join(', ')}. One may be before a fee or tax and the other after it. Your answer applies to the whole file.`,
              candidates: all.map((i) => ({ value: String(header[i]).trim(), label: `"${String(header[i]).trim()}"`, explain: `${cell(r0, i) || 'empty'} on ${what}` })),
            },
          }, notes: [] };
        } else { for (const i of others) noMoney.add(i); provenBal = others.find((i) => moves(amount, i)) ?? -1; }
      }
      if (amount >= 0) { used.add(amount); noMoney.add(amount); }
      // Debit/credit columns: the amount itself when there is no amount
      // column, otherwise a fallback for rows whose amount cell is empty
      // (Deutsche Bank: Soll/Haben filled, Betrag empty).
      // A header that names the other direction ("Payments Out" is not a
      // credit column though it starts with "Payments"; second check, fuzz).
      const notDebit = new Set([...noMoney, ...header.map((x, i) => i).filter((i) => inWord.test(norm(header[i])) && !outWord.test(norm(header[i])))]);
      const notCredit = new Set([...noMoney, ...header.map((x, i) => i).filter((i) => outWord.test(norm(header[i])) && !inWord.test(norm(header[i])))]);
      // Two partly filled money columns that are never both filled on one
      // row are a money-out / money-in pair, whatever their signs
      // (third check, C1 and C2), when a name or a running balance says so.
      // Two money-in names are both money in (fourth check, D1); otherwise
      // the balance decides, or the user is asked.
      let sp = null;
      // The user chose a column under an unknown name as the amount.
      if (opts.amountColumn !== undefined && amount >= 0) {
        const ch = header.findIndex((x) => String(x).trim() === opts.amountColumn);
        if (ch >= 0 && ch !== amount && unknownMoney.includes(ch)) { noMoney.add(amount); amount = ch; weak = false; notes0.push(`As you chose, the amounts come from the "${String(header[ch]).trim()}" column.`); }
      }
      // Third check (fuzz): an amount name over numbers with no minus sign
      // ("Amount (EUR)", an original-currency column) next to signed money
      // under an unknown name, or next to a money-out / money-in pair: the
      // other columns may hold the amount, so they are compared or asked.
      if (amount >= 0 && !forceContents && opts.amountColumn === undefined && (opts.amountFrom === undefined || opts.amountFrom === 'debit-credit') && !netWithFee && !feeSettled && dataRows.length && dataRows.every((r) => !NEG_TEXT.test(cell(r, amount)))) {
        const sp2 = structuralPair({ rows, h, header, date, dataRows, noMoney: new Set([...noMoney, amount]), opts });
        if (sp2 && !sp2.ask && !(sp2.in2 >= 0)) sp = sp2;
        else {
          const bySize = (a, b) => { if (dataRows.length < 2) return false; let up = true, down = true; for (let k = 1; k < dataRows.length; k++) { const d = val0(dataRows[k], b) - val0(dataRows[k - 1], b); if (Math.abs(d) !== Math.abs(val0(dataRows[k], a))) up = false; if (Math.abs(d) !== Math.abs(val0(dataRows[k - 1], a))) down = false; } return up || down; };
          const signedOther = opts.amountFrom ? [] : unknownMoney.filter((i) => i !== amount && !noMoney.has(i) && !balanceLike(header[i]) && dataRows.every((r) => cell(r, i)) && dataRows.some((r) => val0(r, i) !== val0(r, amount)) && !moves(amount, i) && !moves(i, amount) && !bySize(amount, i));
          if (signedOther.length === 1) {
            const all = [amount, signedOther[0]];
            const r0 = dataRows[0];
            const what = cell(r0, date);
            return { h, header, m: { date, amount: -1, debit: -1, credit: -1 }, ask: {
              message: `This file has ${all.length} columns that could hold the amount (${all.map((i) => `"${String(header[i]).trim()}"`).join(', ')}), and they hold different numbers. Choose the amount column, or delete the other and upload the file again.`,
              details: {
                kind: 'choice', option: 'amountColumn', sample: what,
                question: 'Which column holds the amount that left or reached the account?',
                help: `On ${what}: ${all.map((i) => `"${String(header[i]).trim()}" ${cell(r0, i) || 'empty'}`).join(', ')}. One may be in another currency. Your answer applies to the whole file.`,
                candidates: all.map((i) => ({ value: String(header[i]).trim(), label: `"${String(header[i]).trim()}"`, explain: `${cell(r0, i) || 'empty'} on ${what}` })),
              },
            }, notes: [] };
          }
        }
      }
      if (amount < 0 && !forceContents) {
        sp = structuralPair({ rows, h, header, date, dataRows, noMoney, opts });
        if (sp && sp.ask) return { h, header, m: { date, amount: -1, debit: -1, credit: -1 }, ask: sp.ask, notes: [] };
        if (sp && sp.note) notes0.push(sp.note);
      }
      let debit = sp ? sp.out : forceContents ? -1 : findCol(map, DEBIT_NAMES, notDebit, { header, fuzzy: amount < 0 });
      let credit = sp ? sp.in : forceContents ? -1 : findCol(map, CREDIT_NAMES, new Set([...notCredit, debit]), { header, fuzzy: amount < 0 });
      // Fourth check (D1): a second money-in column ("Deposits" and "Interest").
      const credit2 = sp && sp.in2 >= 0 ? sp.in2 : -1;
      if (credit2 >= 0) { used.add(credit2); noMoney.add(credit2); }
      // Third check (C1): a header that names one direction in other words
      // ("Checks & Debits") over money cells is that side, when the name
      // lists found none (a month with no money in, for example).
      if (amount < 0 && !forceContents && !sp) {
        const moneyCells = (i) => { const v = dataRows.map((r) => cell(r, i)).filter(Boolean); return v.every((x) => AMOUNT_CELL.test(x) && !isDate(x)) && (!v.length || v.some((x) => MONEYISH.test(x))); };
        const byDir = (d, other) => header.findIndex((x, i) => i !== date && i !== other && !noMoney.has(i) && headerDir(x) === d && moneyCells(i));
        // Both sides are needed: "Charge Amount" alone is a signed amount.
        const d2 = debit >= 0 ? debit : byDir('out', credit);
        const c2 = credit >= 0 ? credit : byDir('in', d2);
        if (d2 >= 0 && c2 >= 0) { debit = d2; credit = c2; }
      }
      // Next to a weak amount name, prefix-matched debit and credit columns
      // ("Withdrawals (USD)") count only as a pair, and the pair is then
      // checked against the amount below. A lone prefix match ("Debit Card",
      // "Credit Limit") is never a money column (review 2026-11-18, P1-1).
      let probeOnly = false;
      if (weak && (debit < 0 || credit < 0)) {
        const fd = debit >= 0 ? debit : findCol(map, DEBIT_NAMES, notDebit, { header });
        const fc = credit >= 0 ? credit : findCol(map, CREDIT_NAMES, new Set([...notCredit, fd]), { header });
        if (fd >= 0 && fc >= 0) { debit = fd; credit = fc; }
        // A lone prefix match ("Withdrawals (USD)") is only compared with
        // the amount below: a running balance of it, or the same money, is
        // proved; it is never a fallback for blank amount cells (review
        // 2026-11-18, R2-1).
        else if (fd >= 0 || fc >= 0) {
          // A column of whole numbers ("Debit Card" with the last four
          // digits) is not money at all.
          // Always compared with the amount (review round 3, R3-1); used only
          // when it is proved, or asked about when it holds cents.
          // Only a column found by the prefix lookup is compare-only; an
          // exact or loose name ("Withdrawals", "Out") is a real direction
          // column (review round 4, R4-1).
          probeOnly = (fd >= 0 && debit < 0) || (fc >= 0 && credit < 0);
          debit = fd; credit = fc;
        }
      }
      // Only one side of a pair found by name, next to another partly filled
      // money column ("Payments In" found, "Payments Out" not): the pair is
      // worked out from the contents on the second pass (second check, fuzz).
      if (amount < 0 && (debit < 0) !== (credit < 0) && credit2 < 0) {
        const other = header.map((x, i) => i).filter((i) => i !== debit && i !== credit && moneyLike(i));
        if (other.length) {
          if (!contentsOk) continue;
          debit = -1; credit = -1;
        }
      }
      if (debit >= 0) { used.add(debit); noMoney.add(debit); }
      if (credit >= 0) { used.add(credit); noMoney.add(credit); }
      if (amount < 0 && debit < 0 && credit < 0) {
        // No column has a money name: on the second pass the money columns
        // are worked out from their contents, as for a file without a
        // header row (second check, N2).
        if (!contentsOk) continue;
        const c = contentColumns(rows, h, header, date, opts);
        if (!c) continue;
        if (c.refuse || c.ask) return { h, header, m: { date, amount: -1, debit: -1, credit: -1 }, refuse: c.refuse, ask: c.ask, notes: [] };
        amount = c.m.amount; debit = c.m.debit; credit = c.m.credit;
        for (const i of [amount, debit, credit, c.m.balance]) if (i >= 0) { used.add(i); noMoney.add(i); }
        notes0.push(c.note);
      }
      // An amount column and both debit and credit columns: the amount is
      // used only when it agrees with them; a running balance of the pair is
      // dropped with a note; anything else is a question for the user.
      const notes = notes0;
      let ask = null;
      // With only one direction column the same check runs, the missing
      // side counted as blank (review 2026-11-18, P1-2).
      if (amount >= 0 && (debit >= 0 || credit >= 0)) {
        const an = String(header[amount]).trim();
        const dn = debit >= 0 ? String(header[debit]).trim() : '', cn = credit >= 0 ? String(header[credit]).trim() : '';
        const both = debit >= 0 && credit >= 0;
        const pn = both ? `"${dn}" and "${cn}"` : `"${dn || cn}"`;
        const pnCols = both ? `the "${dn}" and "${cn}" columns` : `the "${dn || cn}" column`;
        const fromPair = both ? `"${dn}" (money out) and "${cn}" (money in)` : debit >= 0 ? `"${dn}" (money out)` : `"${cn}" (money in)`;
        // Pending and void rows repeat the balance; they cannot prove or
        // disprove anything.
        const st = findCol(map, STATUS_NAMES, new Set([date, amount, debit, credit]), { header, fuzzy: false });
        const skip = (r) => st >= 0 && ['pending', 'void'].includes(statusKind(cell(r, st)));
        let rel = opts.amountFrom ? { kind: opts.amountFrom } : amountVsPair(rows.slice(h + 1), date, amount, debit, credit, weak, skip);
        // One direction column cannot carry the other direction: an amount
        // that differs from it only in sign is a question (R2-2).
        if (rel.kind === 'unsigned' && !both) rel = { kind: 'conflict', row: rel.row };
        // A lone prefix match that disagrees and holds only whole numbers
        // ("Debit Card" 1234) is not money: it is ignored, with a note that
        // names it (review round 5, R5-1).
        const probeCol = debit >= 0 ? debit : credit;
        const probeCents = probeOnly && rel.kind === 'conflict' && rows.slice(h + 1, h + 5001).some((r) => { const v = parseMoney(cell(r, probeCol), '.'); const w = parseMoney(cell(r, probeCol), ','); return [v, w].some((x) => typeof x === 'number' && !Number.isNaN(x) && x % 100 !== 0); });
        if (probeOnly && rel.kind === 'conflict' && !probeCents) {
          rel = { kind: 'same' };
          notes.push(`The "${String(header[probeCol]).trim()}" column holds whole numbers that do not match the "${an}" amounts, so it was not read as money; the amounts come from "${an}". If "${String(header[probeCol]).trim()}" is money out or money in, rename it (for example "Money out") and convert again.`);
        }
        if (probeOnly && (rel.kind === 'same' || rel.kind === 'amount')) {
          used.delete(debit); used.delete(credit); debit = -1; credit = -1;
        } else if (rel.kind === 'unsigned' || rel.kind === 'debit-credit') {
          if (rel.kind === 'unsigned') notes.push(`The "${an}" column has the same numbers as ${pnCols} but not always their direction, so the amounts come from ${fromPair}.`);
          if (rel.kind === 'debit-credit') notes.push(`As you chose, the amounts come from ${pnCols}; the "${an}" column was not used.`);
          used.delete(amount); amount = -1;
        } else if (rel.kind === 'balance') {
          notes.push(`The "${an}" column moves by the amounts in ${pnCols} from row to row, so it was read as a running balance, not as the amount. The amounts come from ${fromPair}.`);
          used.delete(amount); amount = -1;
        } else if (rel.kind === 'amount') {
          notes.push(`As you chose, the amounts come from the "${an}" column; ${pnCols} ${both ? 'are' : 'is'} used only where "${an}" is empty.`);
        } else if (rel.kind === 'conflict') {
          const r0 = rel.row;
          const desc = findCol(map, DESC_NAMES, used, { header });
          const what = `${cell(r0, date)}${desc >= 0 && cell(r0, desc) ? ` ${cleanText(cell(r0, desc))}` : ''}`;
          const pairText = [cell(r0, debit) && `${dn} ${cell(r0, debit)}`, cell(r0, credit) && `${cn} ${cell(r0, credit)}`].filter(Boolean).join(', ') || `${pn} empty`;
          const pairEmpty = !cell(r0, debit) && !cell(r0, credit);
          ask = {
            message: `This file has a column named "${an}" and also ${both ? `columns named ${pn}` : `a column named ${pn}`}, and they disagree (on ${what}: ${an} ${cell(r0, amount)}, ${pairText}). We cannot tell which holds the transaction amounts. Choose one, or delete the column that is not the amount and upload the file again.`,
            details: {
              kind: 'choice', option: 'amountFrom', sample: what,
              question: both ? `Which columns hold the transaction amounts?` : `Which column holds the transaction amounts?`,
              help: `On ${what} the "${an}" column says ${cell(r0, amount)}, but ${pairEmpty ? `${pn} ${both ? 'are' : 'is'} empty` : `${pn} ${both ? 'say' : 'says'} ${pairText}`}. A balance or total column is not an amount. Your answer applies to the whole file.`,
              candidates: [
                { value: 'debit-credit', label: pn, explain: both ? `money out from "${dn}", money in from "${cn}"` : debit >= 0 ? `money out from "${dn}"` : `money in from "${cn}"` },
                { value: 'amount', label: `"${an}"`, explain: `${cell(r0, amount)} on ${what}` },
              ],
            },
          };
        }
      }
      // DKB names both sides: the payer and the payee.
      const payer = findCol(map, ['zahlungspflichtige*r', 'zahlungspflichtiger'], used, { header, fuzzy: false });
      const payee = findCol(map, ['zahlungsempfänger*in', 'zahlungsempfangerin'], used, { header, fuzzy: false });
      if (payer >= 0 && payee >= 0) { used.add(payer); used.add(payee); }
      const counterparty = payer >= 0 && payee >= 0 ? -1 : findCol(map, CP_NAMES, used, { header, fuzzy: false });
      if (counterparty >= 0) used.add(counterparty);
      // A prefix match ("Details 2") over a column of two or three short
      // words is a marker, not the description (third check, fuzz).
      let description = findCol(map, DESC_NAMES, used, { header, fuzzy: false });
      if (description < 0) {
        const fz = findCol(map, DESC_NAMES, used, { header });
        const dv = fz >= 0 ? rows.slice(h + 1, h + 101).filter((r) => isDate(cell(r, date))).map((r) => cell(r, fz)).filter(Boolean) : [];
        description = fz >= 0 && !(dv.length >= 4 && new Set(dv).size <= 3) ? fz : -1;
      }
      if (description >= 0) used.add(description);
      const id = findCol(map, ID_NAMES, used, { header });
      const data = rows.slice(h + 1, h + 101).filter((r) => isDate(cell(r, date)));
      const notMarker = Array.isArray(opts.notMarker) ? opts.notMarker : [];
      const ind = amount >= 0 ? findIndicator(header, map, used, data, amount, opts.markerSigns || {}, notMarker) : { col: -1, letters: false };
      const drcr = ind.col;
      if (drcr >= 0) used.add(drcr);
      const colVals = (i) => data.map((r) => cell(r, i)).filter(Boolean);
      let status = findStatusCol(header, map, data, used);
      if (status >= 0) used.add(status);
      // Third check (C8): a yes/no column whose header says the row is
      // booked ("Booked", "Posted?", "Cleared", "Is Settled"): No is not
      // booked yet; a blank next to a mark is asked.
      let bookedFlag = -1;
      {
        const yesNo = (v) => /^(y|yes|true|1|x|\u2713|\u2714|ja|si|s\u00ed|oui|no|n|false|0|nein|non)$/i.test(v);
        const cand = header.findIndex((x, i) => (i === status || !used.has(i)) && /^(is )?(booked|posted|cleared|settled|finali[sz]ed|gebucht|contabilizzato|comptabilise|confirmed|completed?)$/.test(hwords(x)) && colVals(i).length > 0 && colVals(i).every(yesNo) && new Set(colVals(i).map((v) => v.toLowerCase())).size <= 2);
        if (cand >= 0) { bookedFlag = cand; used.add(cand); if (status === cand) status = -1; }
      }
      // A status header that names the status of something else ("Approval
      // Status"): its pending values are asked about (third check, C4).
      const statusWeak = status >= 0 && (weakStatusHeader(header[status]) || (!statusHeader(header[status]) && !STATUS_NAMES.includes(norm(header[status])) && (() => { const v = [...new Set(colVals(status).map((y) => y.toLowerCase()))]; const lo = v.every((y) => y.length === 1); return lo || v.some((y) => strictKind1(y, false) === 'unknown'); })()));
      const curs = currencyCols(header).filter((i) => !used.has(i));
      const currency = curs.includes(amount + 1) ? amount + 1 : curs.length ? curs[0] : -1;
      let ownAccount = findCol(map, OWN_ACCOUNT_NAMES, used, { header, fuzzy: false });
      // Any other header that names the file's own account (second check,
      // N5): two or more values split the file by account.
      if (ownAccount < 0) {
        ownAccount = header.findIndex((x, i) => !used.has(i) && i !== currency && accountLike(x) && colVals(i).length > 0 && accountEvidence(colVals(i)) !== 'no');
      }
      // Third check (C6): a column of categories or payees under an account
      // name is not split on; names that do not look like accounts are
      // asked about.
      let accountMode = ownAccount >= 0 ? accountEvidence(colVals(ownAccount)) : 'none';
      // Card numbers of several cardholders on one card account: asked,
      // never split on their own (review round 2, D9).
      if (accountMode === 'split' && /\bcard\b/.test(hwords(header[ownAccount]))) accountMode = 'ask';
      if (accountMode === 'no') ownAccount = -1;
      if (ownAccount >= 0) used.add(ownAccount);
      const markerCand = amount >= 0 && drcr < 0 ? markerCandidate(header, new Set([...used, currency]), data, amount, notMarker) : -1;
      const balance = findCol(map, BALANCE_NAMES, used, { header, fuzzy: false });
      const pendingFlag = findCol(map, PENDING_FLAG_NAMES, used, { header, fuzzy: false });
      const postedDate = findCol(map, POSTED_DATE_NAMES, used, { header, fuzzy: false });
      m = { date, description, amount, debit, credit, credit2, id, drcr, drcrLetters: ind.letters, ownAccount, balance: -1, counterparty, payer: payer >= 0 && payee >= 0 ? payer : -1, payee: payer >= 0 && payee >= 0 ? payee : -1, status, fee: -1, currency, pendingFlag, postedDate, markerCand, provenBal, statusLetters: status >= 0 && colVals(status).length > 0 && colVals(status).every((v) => v.length === 1), statusWeak, accountMode, bookedFlag };
      // An amount in the account's currency next to an amount in the
      // original currency: the same on every row, or the user picks one.
      const billing = amount >= 0 ? findCol(map, BILLING_NAMES, used, { header, fuzzy: false }) : -1;
      if (billing >= 0 && !ask && !netWithFee) {
        const bn = String(header[billing]).trim(), an = String(header[amount]).trim();
        const billCur = findCol(map, BILLING_CURRENCY_NAMES, used, { header, fuzzy: false });
        if (opts.amountColumn === bn) {
          m.amount = billing;
          m.currency = billCur;
          notes.push(`As you chose, the amounts come from the "${bn}" column.${billCur < 0 ? ` The file has no column that names the currency of "${bn}"; check the currency below.` : ''}`);
        } else if (opts.amountColumn !== an) {
          const dataRows = rows.slice(h + 1).filter((r) => isDate(cell(r, date)));
          const dec = analyzeDecimal(dataRows.flatMap((r) => [cell(r, amount), cell(r, billing)])).decimal || '.';
          const diff = dataRows.find((r) => cell(r, billing) && cell(r, amount) && parseMoney(cell(r, billing), dec) !== parseMoney(cell(r, amount), dec));
          if (diff) {
            const what = `${cell(diff, date)}${description >= 0 && cell(diff, description) ? ` ${cleanText(cell(diff, description))}` : ''}`;
            ask = {
              message: `This file has an "${an}" column and a "${bn}" column, and they differ (on ${what}: ${an} ${cell(diff, amount)}, ${bn} ${cell(diff, billing)}). One is usually in the original currency of a purchase and the other in your account's currency. Choose which one to use, or delete the other column and upload the file again.`,
              details: {
                kind: 'choice', option: 'amountColumn', sample: what,
                question: 'Which column holds the amounts in your account\'s currency?',
                help: `On ${what} "${an}" says ${cell(diff, amount)} and "${bn}" says ${cell(diff, billing)}. Your books need the amount that left or reached the account. Your answer applies to the whole file.`,
                candidates: [
                  { value: bn, label: `"${bn}"`, explain: `${cell(diff, billing)} on ${what}` },
                  { value: an, label: `"${an}"`, explain: `${cell(diff, amount)} on ${what}` },
                ],
              },
            };
          }
        }
      }
      if (ask) return { h, header, m, ask, notes };
      // Fee and Net columns next to Amount: Net is what hit the account.
      // Net after a fee is what reached the account: its sign convention is
      // known (positive means money in).
      m.netSettled = netWithFee || feeSettled || (m.amount >= 0 && feeIdx >= 0 && isNetName(header[m.amount]));
      if (netWithFee) {
        if (grossIdx >= 0) return { h, header, m, usedNet: { amount: grossIdx }, notes };
        notes.push(`This file has "${String(header[netIdx]).trim()}" and "${String(header[feeIdx]).trim()}" columns; "${String(header[netIdx]).trim()}" is the amount after the fee, so the fee was not taken off again.`);
        return { h, header, m, notes };
      }
      // Fee without Net (Revolut): the fee is taken from the balance on top
      // of the amount, so the line is Amount minus Fee.
      const fee0 = header.findIndex((x, i) => i !== m.amount && isFeeName(x));
      const fee = fee0 >= 0 ? fee0 : undefined;
      // Never on a Net column, whatever was chosen: Net is already after the
      // fee (review phase 2 round 2, R2-1).
      if (m.amount >= 0 && fee !== undefined && fee !== m.amount && !isNetName(header[m.amount]) && !feeSettled) { m.fee = fee; m.balance = balance; }
      return { h, header, m, notes };
    }
    return { h, header, m };
  }
  return null;
}

// ---- Files without a header row (Wells Fargo, TD, CIBC, Scotiabank,
// CommBank, ABN AMRO TAB): the columns are worked out from their contents.

// A money cell: digits with an optional sign, symbol, grouping and up to two
// decimals ("-50", "-12.5", "1,234.56"). A column of unsigned whole numbers
// with no decimals (an account or cheque number) is not money.
const AMOUNT_CELL = /^[+\-(]?\s*[$€£]?\s*[+\-]?\d[\d.,' ]*\)?\s*(?:[-+]|(?:dr|cr)\.?)?$/i;
const MONEYISH = /[.,]\d{1,2}\)?\s*(?:[-+]|(?:dr|cr)\.?)?$|^[+\-(]|[-+]$|\d\s*(?:dr|cr)\.?$/i;
// A money cell written as money out: a leading minus, parentheses, a
// trailing minus or a DR suffix.
const NEG_TEXT = /^\s*[-(]|-\s*$|\ddr\.?\s*$|\d\s+dr\.?\s*$/i;
const isDate = (v) => !!(parseDate(v, 'mdy') || parseDate(v, 'dmy'));

const HEADERLESS_UNSURE = 'This file has no header row, and its numbers do not show which column is the amount and which is the balance. Add a header row to the file (for example Date,Description,Amount,Balance) and upload it again.';
const HEADERED_UNSURE = 'The money columns in this file have names we do not know, and their numbers do not show which column is the amount and which is a balance. Rename the amount column to "Amount" (or the two columns to "Money out" and "Money in") and upload the file again.';

// hd: { names, date } when called for a file whose header row names no
// money column (contentColumns): questions and refusals then name the
// columns by their headers.
function headerless(rows, opts = {}, hd = null) {
  const nm = (i) => (hd ? `"${String(hd.names[i]).trim()}"` : `column ${i + 1}`);
  const Nm = (i) => (hd ? nm(i) : `Column ${i + 1}`);
  const UNSURE = hd ? HEADERED_UNSURE : HEADERLESS_UNSURE;
  const data = rows.filter((r) => !r.every((v) => String(v).trim() === ''));
  if (!data.length) return null;
  const width = data[0].length;
  if (width < 2) return null;
  const sample = data.slice(0, 500);
  if (!sample.every((r) => r.length === width)) return null;
  const col = (i) => sample.map((r) => cell(r, i));
  const dates = [], money = [], text = [], wholes = [];
  let currency = -1;
  for (let i = 0; i < width; i++) {
    const v = col(i);
    const filled = v.filter(Boolean);
    if (!filled.length) continue;
    if (v.every((x) => x && isDate(x))) { dates.push(i); continue; }
    if (filled.every((x) => AMOUNT_CELL.test(x) && !isDate(x))) {
      if (filled.some((x) => MONEYISH.test(x))) money.push(i);
      else if (v.every(Boolean)) wholes.push(i); // a partly filled one is a cheque number
      continue;
    }
    if (currency < 0 && v.every((x) => KNOWN_CURRENCIES.has(x.toUpperCase()))) { currency = i; continue; }
    if (filled.some((x) => /\p{L}/u.test(x))) text.push(i);
  }
  if (!dates.length || !money.length) return null;
  // Unsigned whole numbers may be an account number or a spreadsheet-trimmed
  // amount ("50"). With such a column present, the amount must be proved by
  // the balance relation like any other candidate, or the file is refused.
  // Third check (fuzz): with a header row, a column of unsigned whole
  // numbers ("MCC", "Miles") next to exactly one column of money with
  // cents and minus signs is a code or a count, not money.
  const signedCents = money.filter((i) => col(i).some((x) => /^\s*[-(]|-\s*$/.test(x)));
  // A whole-number column with two or three values repeated is an account
  // or a code, never money (third check, fuzz).
  const codeLike = (i) => { const v = col(i); return new Set(v).size <= 3 && new Set(v).size < v.length; };
  const wholes2 = hd ? wholes.filter((i) => !codeLike(i)) : wholes;
  if (!(hd && money.length === 1 && signedCents.length === 1)) money.push(...wholes2);
  const decimal = analyzeDecimal(money.flatMap(col)).decimal || '.';
  const cents = (i) => col(i).map((x) => (x ? parseMoney(x, decimal) : null));
  const full = money.filter((i) => col(i).every(Boolean));
  const partial = money.filter((i) => !full.includes(i));
  const n = sample.length;
  // Running balance check: B changes by A from row to row (oldest or
  // newest first).
  const balances = (a, b) => {
    if (n < 2) return false;
    let up = true, down = true;
    for (let r = 1; r < n; r++) {
      if (b[r] - b[r - 1] !== a[r]) up = false;
      if (b[r - 1] - b[r] !== a[r - 1]) down = false;
    }
    return up || down;
  };
  // With a header row (hd), amounts without any minus sign may get their
  // direction from a marker column: a balance that moves by their size
  // proves the amount column (the direction is settled in parse()).
  const balancesBySize = (a, b) => {
    if (!hd || n < 2 || a.some((v) => typeof v === 'number' && v < 0)) return false;
    let up = true, down = true;
    for (let r = 1; r < n; r++) {
      if (Math.abs(b[r] - b[r - 1]) !== Math.abs(a[r])) up = false;
      if (Math.abs(b[r - 1] - b[r]) !== Math.abs(a[r - 1])) down = false;
    }
    return up || down;
  };
  const moves = (a, b) => balances(a, b) || balancesBySize(a, b);
  const m = { date: hd ? hd.date : dates[0], description: -1, amount: -1, debit: -1, credit: -1, id: -1, drcr: -1, ownAccount: -1, balance: -1, counterparty: -1, payer: -1, payee: -1, status: -1, fee: -1, currency };
  let assumedOrder = false;
  // Partly filled money columns can only be a money-out / money-in pair:
  // exactly two of them, never both non-zero on one row. Rows where both are
  // blank or zero carry no amount (they are left out with a note). Any other
  // shape is refused: a column filled on every row could then be the
  // balance, and the balance must never be booked as the amount.
  const nz = (i) => cents(i).map((v) => typeof v === 'number' && !Number.isNaN(v) && v !== 0);
  let pair = null;
  if (partial.length === 2) {
    const a = nz(partial[0]), b = nz(partial[1]);
    if (a.some(Boolean) && b.some(Boolean) && !a.some((v, r) => v && b[r])) pair = [partial[0], partial[1]];
  }
  if (partial.length && !pair) return { refuse: UNSURE };
  if (pair) {
    // Money out first is the usual order; a balance column settles it.
    const [a, b] = pair.map(cents);
    const net = (out, inn) => out.map((_, r) => Math.abs(inn[r] || 0) - Math.abs(out[r] || 0));
    const fit = full.filter((i) => balances(net(a, b), cents(i)) || balances(net(b, a), cents(i)));
    // A column filled on every row that is not the balance of the pair may
    // be the amount itself: refuse.
    if (full.length && fit.length !== 1) return { refuse: UNSURE };
    const bal = fit[0];
    if (bal !== undefined && balances(net(a, b), cents(bal)) && balances(net(b, a), cents(bal))) return { refuse: UNSURE };
    if (bal !== undefined && !balances(net(a, b), cents(bal))) { m.debit = pair[1]; m.credit = pair[0]; }
    else if (bal !== undefined) { m.debit = pair[0]; m.credit = pair[1]; }
    else if (opts.headerlessOut === 'first' || opts.headerlessOut === 'second') {
      // No balance: nothing in the file says which column is money out, so
      // the user said it.
      const first = opts.headerlessOut === 'first';
      m.debit = first ? pair[0] : pair[1]; m.credit = first ? pair[1] : pair[0];
      assumedOrder = 'chosen';
    } else {
      // No balance: nothing in the file says which column is money out. Ask,
      // showing one row from each column.
      const textCol = text.length ? text.reduce((best, i) => (new Set(col(i)).size >= new Set(col(best)).size ? i : best), text[0]) : -1;
      const ex = (i) => { const r = sample.findIndex((row) => { const v = parseMoney(cell(row, i), decimal); return typeof v === 'number' && !Number.isNaN(v) && v !== 0; }); return { date: cell(sample[r], dates[0]), desc: textCol >= 0 ? cleanText(cell(sample[r], textCol)) : '', value: cell(sample[r], i).replace(/^[+\-]/, '') }; };
      const A = ex(pair[0]), B = ex(pair[1]);
      const say = (x) => `${x.date}${x.desc ? ` ${x.desc}` : ''}`;
      return {
        ask: {
          message: hd ? `This file has two amount columns (${nm(pair[0])} and ${nm(pair[1])}) whose names we do not know, and no balance column that shows which is money out. Choose which column is money out, or rename them "Money out" and "Money in" and upload the file again.` : `This file has no header row and two amount columns (column ${pair[0] + 1} and column ${pair[1] + 1}), and no balance column that shows which is money out. Choose which column is money out, or add a header row (for example Date,Description,Money out,Money in) and upload the file again.`,
          details: {
            kind: 'choice', option: 'headerlessOut', sample: say(A),
            question: `Which column is money out: ${nm(pair[0])} or ${nm(pair[1])}?`,
            help: `${Nm(pair[0])} has ${A.value} on ${say(A)}; ${nm(pair[1])} has ${B.value} on ${say(B)}. Your answer applies to the whole file.`,
            candidates: [
              { value: 'first', label: `${Nm(pair[0])} is money out`, explain: `${say(A)} becomes -${A.value}, ${say(B)} becomes +${B.value}` },
              { value: 'second', label: `${Nm(pair[1])} is money out`, explain: `${say(A)} becomes +${A.value}, ${say(B)} becomes -${B.value}` },
            ],
          },
        },
      };
    }
    if (bal !== undefined) m.balance = bal;
  } else if (full.length === 1) {
    m.amount = full[0];
    // One amount column with no minus sign anywhere: it may be money in
    // (signed, a month of deposits) or money out written without signs.
    if (!cents(full[0]).some((v) => typeof v === 'number' && v < 0)) {
      if (opts.headerlessSign === 'out') m.amountSign = -1;
      else if (opts.headerlessSign !== 'in') {
        const textCol = text.length ? text.reduce((best, i) => (new Set(col(i)).size >= new Set(col(best)).size ? i : best), text[0]) : -1;
        const r0 = sample[0];
        const what = `${cell(r0, dates[0])}${textCol >= 0 ? ` ${cleanText(cell(r0, textCol))}` : ''}`;
        const v = cell(r0, full[0]).replace(/^\+/, '');
        return {
          ask: {
            message: `This file has no header row and one amount column (column ${full[0] + 1}) with no minus signs, so nothing shows whether the amounts are money in or money out. Choose one, or add a header row and signs and upload the file again.`,
            details: {
              kind: 'choice', option: 'headerlessSign', sample: what,
              question: `Are the amounts in column ${full[0] + 1} money in or money out?`,
              help: `No amount in column ${full[0] + 1} has a minus sign, for example ${what} ${v}. A bank file usually marks money out with a minus sign, but a card file or a file with only one kind of transaction may not. Your answer applies to every row.`,
              candidates: [
                { value: 'in', label: 'Money in', explain: `${what} becomes ${v}` },
                { value: 'out', label: 'Money out', explain: `${what} becomes -${v}` },
              ],
            },
          },
        };
      }
    }
  } else if (full.length > 1) {
    const vals = new Map(full.map((i) => [i, cents(i)]));
    // Balance columns: one that continues another from row to row (opening
    // balance = previous closing balance), or one that moves by another.
    const bal = new Set();
    for (const x of full) for (const y of full) {
      if (x === y || n < 2) continue;
      const X = vals.get(x), Y = vals.get(y);
      let chain = true;
      for (let r = 1; r < n; r++) if (X[r] !== Y[r - 1]) chain = false;
      if (chain) { bal.add(x); bal.add(y); }
      if (moves(X, Y)) bal.add(y);
    }
    // The amount moves a balance, or is the closing balance minus the
    // opening balance on its own row (closing written to the right).
    const proof = new Set();
    // feeBal: the amount minus a fee column moves a balance (second check,
    // N9): amount -> [fee column, balance column].
    const feeBal = new Map();
    const pass = full.filter((i) => !bal.has(i)).filter((i) => {
      const a = vals.get(i);
      for (const j of full) {
        if (j === i) continue;
        if (moves(a, vals.get(j))) return true;
        for (const f of full) {
          if (f === i || f === j || !vals.get(f).some((v) => v)) continue;
          if (balances(a.map((v, r) => v - Math.abs(vals.get(f)[r] || 0)), vals.get(j))) { feeBal.set(i, [f, j]); return true; }
        }
        for (const k of full) if (k > j && k !== i && vals.get(k).every((v, r) => v - vals.get(j)[r] === a[r])) { proof.add(j); proof.add(k); return true; }
      }
      return false;
    });
    // No guessing: when the numbers do not prove which column is the amount
    // (one row, a broken balance chain, two candidates), refuse.
    if (pass.length !== 1) return { refuse: UNSURE };
    m.amount = pass[0];
    const b = full.find((j) => j !== m.amount && moves(vals.get(m.amount), vals.get(j))) ?? (feeBal.has(m.amount) ? feeBal.get(m.amount)[1] : undefined);
    if (b !== undefined) m.balance = b;
    // Another money column with numbers in it (second check, N9): a fee
    // taken off the amount, or something the balance does not show. The
    // balance decides; when it cannot (the fee only on a row the balance
    // does not check), the user is asked.
    const rest = money.filter((j) => j !== m.amount && j !== m.balance && !bal.has(j) && !proof.has(j) && !wholes.includes(j) && cents(j).some((v) => typeof v === 'number' && v !== 0));
    if (rest.length > 1 || (rest.length && b === undefined)) return { refuse: UNSURE };
    if (rest.length) {
      const f = rest[0];
      const a = vals.get(m.amount), fv = cents(f).map((v) => (typeof v === 'number' && !Number.isNaN(v) ? Math.abs(v) : 0));
      const withFee = balances(a.map((v, r) => v - fv[r]), vals.get(b));
      const without = moves(a, vals.get(b));
      if (withFee && !without) m.fee = f;
      else if (withFee && without) {
        if (opts.headerlessFee === 'subtract') m.fee = f;
        else if (opts.headerlessFee !== 'ignore') {
          const r = fv.findIndex((v) => v);
          const what = `${cell(sample[r], m.date)}`;
          const av = cell(sample[r], m.amount), fx = cell(sample[r], f);
          const net = money2(a[r] - fv[r]);
          return {
            ask: {
              message: `${hd ? 'This file' : 'This file has no header row and'} has a column (${nm(f)}) next to the amount (${nm(m.amount)}) that may be a fee, and the balance in ${nm(b)} cannot show whether it was taken off. Choose, or add a header row (for example Date,Description,Amount,Fee,Balance) and upload the file again.`,
              details: {
                kind: 'choice', option: 'headerlessFee', sample: what,
                question: `On ${what}, ${nm(m.amount)} is ${av} and ${nm(f)} is ${fx}. Was ${fx} taken from the account on top of ${av}?`,
                help: `The balance in ${nm(b)} does not check that row, so the file cannot show it. Your answer applies to every row with a number in ${nm(f)}.`,
                candidates: [
                  { value: 'subtract', label: `Yes, ${nm(f)} is a fee taken off`, explain: `${what} becomes ${net}` },
                  { value: 'ignore', label: `No, leave ${nm(f)} out`, explain: `${what} stays ${money2(a[r])}` },
                ],
              },
            },
          };
        }
      } else m.ignored = f;
    }
  } else return null;
  if (text.length) {
    // The text column with the most different values is the description;
    // on a tie the rightmost (bank layouts put it last).
    let best = -1, bestN = -1;
    for (const i of text) { const k = new Set(col(i)).size; if (k >= bestN) { best = i; bestN = k; } }
    m.description = best;
  }
  const header = Array.from({ length: width }, (_, i) => `Column ${i + 1}`);
  return { h: -1, header, m, headerless: { assumedOrder } };
}

export function detect(rows) {
  const r = mapColumns(rows);
  if (!r) return { score: 0 };
  if (r.refuse || (r.ask && r.h === undefined)) return { score: 0.35, reason: 'Bank CSV without a header row.' };
  // Confirm at least one data row parses.
  const sample = rows.slice(r.h + 1, r.h + 6).filter((row) => isDate(cell(row, r.m.date)));
  if (!sample.length) return { score: 0.1 };
  if (r.headerless) return { score: 0.35, reason: 'Bank CSV without a header row: the date, amount and description columns were worked out from their contents.' };
  const cols = [r.header[r.m.date], r.m.description >= 0 ? r.header[r.m.description] : null, r.m.amount >= 0 ? r.header[r.m.amount] : `${r.header[r.m.debit] || ''}/${r.header[r.m.credit] || ''}`].filter(Boolean);
  return { score: 0.4, reason: `Generic bank CSV: mapped columns ${cols.map((x) => `"${String(x).trim()}"`).join(', ')}.` };
}

const money2 = (c) => (c / 100).toFixed(2);

export function parse(rows, options = {}, warnings = []) {
  const r = mapColumns(rows, options.mapping, { amountFrom: options.amountFrom, headerlessOut: options.headerlessOut, headerlessSign: options.headerlessSign, headerlessFee: options.headerlessFee, amountColumn: options.amountColumn, markerSigns: options.markerSigns, notMarker: options.notMarker, pairOut: options.pairOut, pairBothIn: options.pairBothIn, accountType: options.accountType });
  if (!r) fail('NO_COLUMNS', "We couldn't find a date column and an amount column (or debit and credit columns) in this file. Check that the file has a header row, or tell us which columns hold the date, description and amount.");
  if (r.refuse) fail('NO_COLUMNS', r.refuse);
  if (r.ask) fail('AMBIGUOUS_COLUMNS', r.ask.message, r.ask.details);
  for (const n of r.notes || []) warnings.push(n);
  const { h, header, m } = r;
  // Lines above the header row are never read as transactions. A line there
  // with a date and an amount may be a transaction (round 4, check point 4),
  // so it is named rather than dropped in silence.
  if (h > 0) {
    const above = rows.slice(0, h).filter((row) => row.some((v, i) => isDate(v) && row.some((w, j) => j !== i && AMOUNT_CELL.test(String(w).trim()) && /\d/.test(w) && !isDate(w))));
    if (above.length) {
      const show = (row) => row.map((v) => String(v).trim()).filter(Boolean).join(', ');
      warnings.push(`${above.length} line(s) above the column header row hold a date and an amount and were not read: ${above.slice(0, 3).map(show).join('; ')}${above.length > 3 ? '; and more' : ''}. Lines above the header row are never converted. If any of them is a transaction, move it below the header row and convert again.`);
    }
  }
  // A merged "Amount" heading over two columns, saved as CSV, leaves the
  // second column without a name (2026-11-21). Its amounts sit on the rows
  // where "Amount" is empty, and they would be left out as rows with no
  // amount: refuse instead.
  if (!options.mapping && h >= 0 && m.amount >= 0 && m.debit < 0 && m.credit < 0) {
    const used = new Set(Object.values(m).filter((v) => typeof v === 'number' && v >= 0));
    const body = rows.slice(h + 1).filter((row) => isDate(cell(row, m.date)));
    for (let j = 0; j < header.length; j++) {
      if (used.has(j) || String(header[j] || '').trim() !== '') continue;
      const num = (row) => { const v = cell(row, j); return v !== '' && AMOUNT_CELL.test(v) && /\d/.test(v); };
      const alone = body.filter((row) => cell(row, m.amount) === '' && num(row));
      if (!alone.length || body.some((row) => cell(row, m.amount) !== '' && cell(row, j) !== '')) continue;
      const an = String(header[m.amount]).trim();
      const ex = alone[0];
      fail('NO_COLUMNS', `A column in this file has no heading, and it holds amounts on rows where "${an}" is empty (for example ${cell(ex, m.date)}, ${cell(ex, j)}). This happens when one "${an}" heading covers two columns, such as money out and money in. Give each of the two columns its own heading. Name the column with purchases and withdrawals Money out and the column with deposits Money in, then upload the file again.`);
    }
  }
  // A line above the header row is never read (see above), and neither is
  // an exact copy of it further down, as when an export with a dated
  // balance line on top ("31.10.2026;Kontostand;98.750,00") is pasted in
  // twice (dup-rows review 2026-11-26, must-fix 1).
  const lineKey = (row) => { const c = row.map((v) => String(v).trim()); while (c.length && c[c.length - 1] === '') c.pop(); return c.join('\u0001'); };
  const aboveKeys = new Set(h > 0 ? rows.slice(0, h).filter((row) => row.some((v) => String(v).trim())).map(lineKey) : []);
  const data = rows.slice(h + 1).filter((row) => !row.every((v) => v.trim() === '') && !aboveKeys.has(lineKey(row)));
  const amountCols = [m.amount, m.debit, m.credit, m.credit2].filter((i) => i >= 0);
  const decimal = resolveDecimal(data.flatMap((row) => amountCols.map((i) => cell(row, i))), options, warnings, 'this file');
  // Currency (FORMATS.md, Generic bank CSV): a Currency column, else a code
  // in the amount column's header, else a code or symbol in the amount
  // cells, else the currency option, else USD.
  const hdrCur = (m.amount >= 0 && headerCurrency(header[m.amount])) || (m.debit >= 0 && headerCurrency(header[m.debit])) || (m.credit >= 0 && headerCurrency(header[m.credit])) || null;
  // A symbol names the file's currency only when at least two amount cells
  // show one and all of them show the same one.
  const symbols = new Map();
  let symCells = 0;
  for (const row of data) for (const i of amountCols) { const c = amountCurrency(cell(row, i)); if (c) { symCells++; symbols.set(c, (symbols.get(c) || cell(row, i))); } }
  const symCur = symbols.size === 1 && symCells >= 2 ? [...symbols.keys()][0] : null;
  const rowSymbols = symbols.size > 1;
  if (symbols.size === 1 && symCells === 1) warnings.push(`Only one amount in this file ("${[...symbols.values()][0]}") shows a currency, so it was not taken as the currency of the whole file.`);
  const colCount = new Map();
  const curBlank = [], curUnknown = new Map();
  if (m.currency >= 0) {
    for (const row of data) {
      if (!isDate(cell(row, m.date))) continue;
      const raw = cell(row, m.currency);
      const c = cellCurrency(raw);
      if (c) colCount.set(c, (colCount.get(c) || 0) + 1);
      else if (!raw) curBlank.push(cell(row, m.date));
      else curUnknown.set(raw, (curUnknown.get(raw) || 0) + 1);
    }
  }
  const colCurs = new Set(colCount.keys());
  const optCur = options.currency ? String(options.currency).toUpperCase() : null;
  const evidence = hdrCur || symCur || null;
  // A Currency column that names one currency also covers its blank cells.
  const colMain = colCount.size ? [...colCount.entries()].sort((a, b) => b[1] - a[1])[0][0] : null;
  const fileCur = (colCount.size === 1 ? colMain : null) || evidence || optCur || 'USD';
  const curSource = colCurs.size ? 'column' : hdrCur ? 'header' : symCur ? 'amounts' : optCur ? 'option' : 'default';
  const curName = m.currency >= 0 ? String(header[m.currency]).trim() : '';
  const unknownCurList = [...curUnknown].slice(0, 5).map(([v, n]) => `"${v}" on ${n === 1 ? '1 row' : `${n} rows`}`).join(', ');
  const givenCur = colCount.size === 1 ? `${colMain}, the currency the other rows name` : fileCur;
  if (curUnknown.size) warnings.push(`The "${curName}" column has values that name no currency we know: ${unknownCurList}. Those rows were given ${givenCur}. If that is wrong, choose the currency under "Currency" and convert again.`);
  if (colCount.size === 1 && curBlank.length) warnings.push(`${curBlank.length} row(s) have no currency in the "${curName}" column (${curBlank.slice(0, 5).join(', ')}${curBlank.length > 5 ? ', and more' : ''}); they were given ${colMain}, the only currency the column names. Check that these rows are in ${colMain}.`);
  if (optCur) {
    const said = colCurs.size ? [...colCurs] : evidence ? [evidence] : [];
    if (said.length && !said.includes(optCur)) warnings.push(`You chose ${optCur} as the currency, but this file says its amounts are in ${said.sort().join(' and ')}, so we used what the file says.`);
  }
  // A currency named in the file is a date order signal (FORMATS.md, Part 3,
  // date order): it beats the browser's default, never a chosen order.
  const named = colCurs.size === 1 ? [...colCurs][0] : colCurs.size ? null : evidence;
  // A currency in the file does not decide the date order (second check,
  // N7): a US dollar account can be held by a UK business, and a euro column
  // can sit in a US file. When no date settles the order, the page asks.
  const sn = { order: resolveDateOrder(data.map((row) => cell(row, m.date)), options, warnings, 'this file', null) };
  sn.numeric = sniffDateOrder(data.map((row) => cell(row, m.date))).numeric > 0;
  if (r.headerless) {
    const at = (i) => `column ${i + 1}`;
    const amt = m.amount >= 0 ? `the amount from ${at(m.amount)}` : `money out from ${at(m.debit)} and money in from ${at(m.credit)}`;
    warnings.push(`This file has no header row, so we worked out the columns from their contents: the date from ${at(m.date)}, ${amt}${m.description >= 0 ? `, and the description from ${at(m.description)}` : ''}.${r.headerless.assumedOrder === 'chosen' ? ` Column ${m.debit + 1} is money out, as you chose.` : ''} Check the preview.`);
    if (m.ignored >= 0) warnings.push(`${at(m.ignored)[0].toUpperCase() + at(m.ignored).slice(1)} also holds numbers, but the balance in ${at(m.balance)} moves by the amount alone, so ${at(m.ignored)} was left out. Check it against your statement.`);
  }
  const netName = String(header[m.amount]).trim();
  const feeName = r.usedNet ? String(header[header.findIndex((x, i) => i !== m.amount && isFeeName(x))] || 'Fee').trim() : '';
  if (r.usedNet) warnings.push(`This file has "${String(header[r.usedNet.amount]).trim()}", "${feeName}" and "${netName}" columns; we used "${netName}" (what actually reached the account) as the amount, and did not take the fee off again.`);
  // Fee without Net: the line is Amount minus the fee. A Balance column, when
  // there is one, must agree; if Amount alone moves it, the fee is left out.
  let useFee = m.fee >= 0;
  // Revolut's own layout takes the fee on top of the amount.
  const hk = new Set(header.map(loose));
  const revolut = ['type', 'product', 'starteddate', 'completeddate', 'description', 'amount', 'fee', 'state'].every((x) => hk.has(x));
  let feeProven = revolut;
  if (useFee && m.balance >= 0) {
    const pts = data.map((row) => ({ a: parseMoney(cell(row, m.amount), decimal), f: parseMoney(cell(row, m.fee), decimal), b: parseMoney(cell(row, m.balance), decimal) }))
      .filter((p) => [p.a, p.b].every((x) => typeof x === 'number' && !Number.isNaN(x)));
    const score = (withFee) => {
      const v = (p) => p.a - (withFee && typeof p.f === 'number' && !Number.isNaN(p.f) ? Math.abs(p.f) : 0);
      let up = 0, down = 0;
      for (let i = 1; i < pts.length; i++) {
        if (pts[i].b - pts[i - 1].b === v(pts[i])) up++;
        if (pts[i - 1].b - pts[i].b === v(pts[i - 1])) down++;
      }
      return Math.max(up, down);
    };
    const hasFees = pts.some((p) => typeof p.f === 'number' && p.f);
    if (!hasFees) feeProven = true;
    if (hasFees && pts.length >= 2) {
      const w = score(true), wo = score(false);
      if (w > wo) feeProven = true;
      if (wo > w) {
        feeProven = true;
        useFee = false;
        warnings.push(`This file has a "${String(header[m.fee]).trim()}" column, but its "${String(header[m.balance]).trim()}" column moves by the amount alone, so the fee was not taken off. Check the fee lines in the preview.`);
      } else if (w < pts.length - 1) {
        warnings.push(`The "${String(header[m.balance]).trim()}" column does not match the amounts minus fees on every row (${pts.length - 1 - w} of ${pts.length - 1} steps differ). Rows may be missing or out of order; check the preview against your statement.`);
      }
    }
  }
  // A fee the balance does not prove (no balance column, one row, or the
  // fees only on rows the balance cannot check): whether the amount already
  // includes it is asked (second check; before, Revolut's rule was assumed).
  if (useFee && !feeProven && !r.headerless) {
    const feeRows = data.filter((row) => isDate(cell(row, m.date)) && (() => { const f = parseMoney(cell(row, m.fee), decimal); return typeof f === 'number' && !Number.isNaN(f) && f !== 0; })());
    if (!feeRows.length) useFee = false;
    else if (options.feeMode === 'ignore') useFee = false;
    else if (options.feeMode !== 'subtract') {
      const row = feeRows[0];
      const an = String(header[m.amount]).trim(), fn = String(header[m.fee]).trim();
      const av = parseMoney(cell(row, m.amount), decimal), fv = Math.abs(parseMoney(cell(row, m.fee), decimal));
      const what = `${cell(row, m.date)}${m.description >= 0 && cell(row, m.description) ? ` ${cleanText(cell(row, m.description))}` : ''}`;
      fail('AMBIGUOUS_COLUMNS', `This file has "${an}" and "${fn}" columns and nothing that shows whether the fee was taken from the account on top of the amount, or is already inside it. Choose, or add a Net or Balance column and upload the file again.`, {
        kind: 'choice', option: 'feeMode', sample: what,
        question: `On ${what}, "${an}" is ${cell(row, m.amount)} and "${fn}" is ${cell(row, m.fee)}. Did the account change by the amount minus the fee?`,
        help: `${feeRows.length} row(s) have a fee. Some apps (Revolut) take the fee on top of the amount; others show the amount before the fee and pay out the rest. Your answer applies to every row with a fee.`,
        candidates: [
          { value: 'subtract', label: 'Yes, take the fee off', explain: `${what} becomes ${money2(av - fv)}` },
          { value: 'ignore', label: 'No, the amount is what changed', explain: `${what} stays ${money2(av)}` },
        ],
      });
    }
  }
  // A fee cell that cannot be read with the file's decimal separator is
  // never taken off; say so instead of dropping it silently (Excel re-check
  // observation, 2026-11-21).
  if (m.fee >= 0 && options.feeMode !== 'ignore') {
    const bad = data.filter((row) => isDate(cell(row, m.date)) && Number.isNaN(parseMoney(cell(row, m.fee), decimal)));
    if (bad.length) warnings.push(`${bad.length} row(s) have a "${String(header[m.fee]).trim()}" value we cannot read as an amount, such as "${cell(bad[0], m.fee)}". No fee was taken off on ${bad.length === 1 ? 'that row' : 'those rows'}. Check ${bad.length === 1 ? 'it' : 'them'} in the preview.`);
  }
  if (useFee) warnings.push(`This file has "${String(header[m.amount]).trim()}" and "${String(header[m.fee]).trim()}" columns and no Net column; each line is the amount minus the fee${revolut ? ', as in Revolut\'s layout' : feeProven ? ', which is what the balance changed by' : ', as you chose'}.`);
  const flip = options.invertSign === true && !(m.amount >= 0 && m.debit < 0 && m.credit < 0 && !r.headerless) ? -1 : 1;

  const blankCurrency = [];
  const rowCurrency = (row, date, desc) => {
    const c = m.currency >= 0 && cellCurrency(cell(row, m.currency));
    if (c) return c;
    if (rowSymbols) for (const i of amountCols) { const x = amountCurrency(cell(row, i)); if (x) return x; }
    // Several currencies in the column and this cell blank: the most common
    // one, named in a warning, so the row is never dropped silently.
    if (m.currency >= 0 && colCount.size > 1) { blankCurrency.push(`${date} (${desc})`); return colMain; }
    return fileCur;
  };

  // Rows the bank has not booked (FORMATS.md, Generic bank CSV, pending
  // rows): a status word, a Pending yes/no column, a blank posted date next
  // to a filled transaction date, or a description that starts with PENDING.
  const postedUsed = m.postedDate >= 0 && data.some((row) => isDate(cell(row, m.postedDate)));
  const descOf = (row) => cleanText((m.counterparty >= 0 && cell(row, m.counterparty)) || (m.description >= 0 && cell(row, m.description)) || '');
  // Rows under a "Pending Transactions" heading row, up to a "Posted" one
  // (second check, N4).
  const inPendingSection = new Set();
  {
    let on = false;
    for (const row of data) {
      const filled = row.map((v) => String(v).trim()).filter(Boolean);
      if (!isDate(cell(row, m.date)) && filled.length === 1) {
        if (filled[0].length <= 40 && PENDING_HEAD.test(filled[0])) on = true;
        else if (filled[0].length <= 40 && POSTED_HEAD.test(filled[0])) on = false;
        continue;
      }
      if (on) inPendingSection.add(row);
    }
  }
  // A description that starts with "Pending" (third check, C4): a merchant
  // can be named "Pending Coffee". The row is left out only when the text
  // is written as a marker ("*PENDING*", "Pending - ", "[Pending]") or
  // another signal agrees (no running balance on that row while the other
  // rows have one); otherwise it is kept, with a note.
  const balForPending = header.findIndex((x, i) => ![m.amount, m.debit, m.credit, m.credit2].includes(i) && /balance|saldo|solde|kontostand|running/.test(loose(x)));
  const balFilled = balForPending >= 0 ? data.filter((row) => isDate(cell(row, m.date)) && cell(row, balForPending)).length : 0;
  const balDated = data.filter((row) => isDate(cell(row, m.date))).length;
  const pendingDescKept = [];
  const descPending = (row) => {
    const texts = [m.description >= 0 ? cell(row, m.description) : '', m.counterparty >= 0 ? cell(row, m.counterparty) : ''];
    if (texts.some((t) => PENDING_MARK.test(t))) return 'pending';
    if (!texts.some((t) => PENDING_TEXT.test(t))) return null;
    if (balForPending >= 0 && !cell(row, balForPending) && balFilled >= Math.max(2, (balDated - 1) / 2)) return 'pending';
    return 'kept';
  };
  const statusWords = options.statusWords && typeof options.statusWords === 'object' ? options.statusWords : null;
  const kindOf = (row) => {
    const k = statusKind(cell(row, m.status), m.statusLetters, statusWords);
    // A weak status column (third check, C4): pending is never decided by
    // the word lists, only by the user's answer.
    if (m.statusWeak && k === 'pending' && !(statusWords && Object.prototype.hasOwnProperty.call(statusWords, cell(row, m.status).toLowerCase()))) return 'unknown';
    return k;
  };
  const pendingOf = (row) => {
    const k0 = pendingOf0(row);
    // Third check (item 3): the user said the rows the balance moves by are
    // booked, though marked pending.
    if (k0 === 'pending' && options.pendingMoved === 'book') return null;
    return k0;
  };
  const pendingOf0 = (row) => {
    if (inPendingSection.has(row)) return 'pending';
    if (m.status >= 0) {
      const k = kindOf(row);
      if (k === 'void' || k === 'pending') return k;
    }
    if (m.pendingFlag >= 0 && flagKind(cell(row, m.pendingFlag)) === 'pending') return 'pending';
    if (m.bookedFlag >= 0) {
      const v = cell(row, m.bookedFlag).trim();
      if (/^(no|n|false|0|nein|non)$/i.test(v)) return 'pending';
      if (!v && statusWords && statusWords[''] === 'pending') return 'pending';
    }
    if (postedUsed && !cell(row, m.postedDate) && isDate(cell(row, m.date))) return 'pending';
    if (descPending(row) === 'pending') return 'pending';
    return null;
  };
  const label = (row) => `${cell(row, m.date)}${descOf(row) ? ` ${descOf(row)}` : ''}`;
  const dated = data.filter((row) => isDate(cell(row, m.date)) && !pendingOf(row));
  // Sign convention of a single amount column (second check, N1). Card
  // issuers whose exports show purchases as positive numbers are known by
  // their header row; a Signs choice by the user always wins.
  const explicitSign = options.invertSign === true || options.invertSign === false;
  const single = m.amount >= 0 && m.debit < 0 && m.credit < 0 && !r.headerless;
  const issuer = single ? cardIssuer(header) : null;
  const cardSign = issuer && issuer.positive && !explicitSign ? -1 : 1;
  // American Express writes each card member's own card ending in
  // "Account #"; supplementary cards are one card account, so the file is
  // not split by it (review round 1, note 10).
  if (issuer && /American Express/.test(issuer.name) && m.ownAccount >= 0 && loose(header[m.ownAccount]) === 'account') m.ownAccount = -1;
  // With one amount column, Flip (or a known card layout) is the file's sign
  // convention: it applies before a marker column is compared with the
  // signs. Separate money-out and money-in columns are flipped at the end.
  const signMul = cardSign * (single && options.invertSign === true ? -1 : 1);
  if (cardSign === -1) warnings.push(`This looks like ${issuer.name} export, which shows purchases as positive numbers, so purchases were booked as money out and payments as money in. If that is wrong, set "Signs" to "As in the file".`);
  const num = (row, i) => { const v = i >= 0 ? parseMoney(cell(row, i), decimal) : null; return typeof v === 'number' && !Number.isNaN(v) ? (i === m.amount && i >= 0 ? v * signMul : v) : null; };
  const rawNum = (row, i) => { const v = i >= 0 ? parseMoney(cell(row, i), decimal) : null; return typeof v === 'number' && !Number.isNaN(v) ? v : null; };

  // Status values that are neither booked nor pending are asked about
  // (second check, N4), unless the column holds too many different values
  // to be a status column (then they are named in a note, as before).
  if (m.status >= 0) {
    const sv = data.filter((row) => isDate(cell(row, m.date)) && !inPendingSection.has(row));
    const distinct = new Set(sv.map((row) => cell(row, m.status).toLowerCase()).filter(Boolean));
    const unknownVals = [...new Set(sv.filter((row) => kindOf(row) === 'unknown').map((row) => cell(row, m.status)))];
    const knownStatus = [...distinct].some((v) => ['booked', 'pending', 'void'].includes(strictKind(v, m.statusLetters)));
    const askAll = !knownStatus && statusHeader(header[m.status]) && !weakStatusHeader(header[m.status]) && hwords(header[m.status]) !== 'state' && distinct.size >= 2 && distinct.size <= 3;
    if (unknownVals.length && unknownVals.length <= 3 && distinct.size <= 8 && (knownStatus || askAll)) {
      const v = unknownVals[0];
      const rowsWith = sv.filter((row) => cell(row, m.status) === v);
      const sn0 = String(header[m.status]).trim();
      const ex = rowsWith[0];
      const others = [...distinct].filter((x) => x !== v.toLowerCase()).map((x) => `"${sv.find((row) => cell(row, m.status).toLowerCase() === x) ? cell(sv.find((row) => cell(row, m.status).toLowerCase() === x), m.status) : x}"`);
      const weakWhy = m.statusWeak && strictKind(v, m.statusLetters) === 'pending' ? `, and the column's name says it may be about something other than the bank booking the row (an approval or a receipt, for example)` : ', which we do not know as booked or pending';
      fail('AMBIGUOUS_COLUMNS', `The "${sn0}" column has the value "${v}" on ${rowsWith.length} row(s) (for example ${label(ex)})${weakWhy}. A pending transaction is not booked yet and comes again in a later export, so it must be left out. Choose what "${v}" means, or delete those rows and upload the file again.`, {
        kind: 'choice', option: 'statusWords', sample: label(ex),
        question: `Is "${v}" in the "${sn0}" column a booked transaction or a pending one?`,
        help: `${rowsWith.length} row(s) have "${v}", for example ${label(ex)} ${cell(ex, m.amount >= 0 ? m.amount : m.debit >= 0 && cell(ex, m.debit) ? m.debit : m.credit)}.${others.length ? ` The other values in the column are ${others.join(', ')}.` : ''} Your answer applies to every row with "${v}".`,
        candidates: [
          { value: { ...(statusWords || {}), [v.toLowerCase()]: 'booked' }, label: 'Booked', explain: `${rowsWith.length} row(s) converted` },
          { value: { ...(statusWords || {}), [v.toLowerCase()]: 'pending' }, label: 'Pending (not booked yet)', explain: `${rowsWith.length} row(s) left out` },
        ],
      });
    }
  }

  // Third check (C8): blanks in a booked yes/no column next to a mark.
  if (m.bookedFlag >= 0 && !(statusWords && Object.prototype.hasOwnProperty.call(statusWords, ''))) {
    const allD = data.filter((row) => isDate(cell(row, m.date)));
    const blanks = allD.filter((row) => !cell(row, m.bookedFlag).trim());
    const marked = allD.filter((row) => cell(row, m.bookedFlag).trim());
    if (blanks.length && marked.length) {
      const fn = String(header[m.bookedFlag]).trim();
      const ex = blanks[0];
      fail('AMBIGUOUS_COLUMNS', `The "${fn}" column is filled on ${marked.length} row(s) and empty on ${blanks.length} (for example ${label(ex)}). A row that is not booked yet comes again in a later export, so it must be left out. Choose what an empty "${fn}" means, or fill it in and upload the file again.`, {
        kind: 'choice', option: 'statusWords', sample: label(ex),
        question: `Rows with nothing in the "${fn}" column: booked or pending?`,
        help: `${blanks.length} row(s) are empty there, for example ${label(ex)}; the others have "${cell(marked[0], m.bookedFlag)}". Your answer applies to every empty row.`,
        candidates: [
          { value: { ...(statusWords || {}), '': 'booked' }, label: 'Booked', explain: `${blanks.length} row(s) converted` },
          { value: { ...(statusWords || {}), '': 'pending' }, label: 'Pending (not booked yet)', explain: `${blanks.length} row(s) left out` },
        ],
      });
    }
  }
  // Third check (C6): an account column whose values do not look like
  // accounts (no account number, no account word) is asked about.
  if (m.ownAccount >= 0 && options.accountSplit === 'no') m.ownAccount = -1;
  if (m.ownAccount >= 0 && m.accountMode === 'ask' && options.accountSplit !== 'yes') {
    const an0 = String(header[m.ownAccount]).trim();
    const vs = [...new Set(dated.map((row) => cell(row, m.ownAccount).trim()).filter(Boolean))];
    const shown = vs.slice(0, 4).map((v) => `"${v}"`).join(', ') + (vs.length > 4 ? ', and more' : '');
    fail('AMBIGUOUS_COLUMNS', `The "${an0}" column holds ${vs.length} different values (${shown}). If they are separate accounts, an import file holds one account, so the file is converted one account at a time; if they are categories or names, every row belongs to one account. Choose, or delete the column and upload the file again.`, {
      kind: 'choice', option: 'accountSplit', sample: shown,
      question: `Does the "${an0}" column say which bank account each row belongs to?`,
      help: `It holds ${shown}. Separate accounts (for example Checking and Savings) are converted one at a time. Categories, payees or classes are not accounts. Your answer applies to the whole file.`,
      candidates: [
        { value: 'yes', label: 'Yes, they are separate accounts', explain: 'one account per download' },
        { value: 'no', label: 'No, every row is one account', explain: 'all rows in one file' },
      ],
    });
  }

  // Direction from a marker column (Type, Cr/Dr, Af/Bij). When the amounts
  // carry their own signs, the signs decide; a row where the marker says the
  // opposite is a question for the user. When the amounts have no signs,
  // the marker decides, and a blank or unknown marker is a question.
  // Third check (fuzz): single letters decide only when every letter in
  // the column is a known one; W next to D may mean withdrawal and deposit.
  if (m.drcr >= 0 && m.drcrLetters) {
    const lv = new Set(data.filter((row) => isDate(cell(row, m.date))).map((row) => indWord(cell(row, m.drcr))).filter(Boolean));
    if ([...lv].some((v) => v.length === 1 && v !== '+' && v !== '-' && indicator(v, true) === 0 && !Object.prototype.hasOwnProperty.call(options.markerSigns || {}, v))) m.drcrLetters = false;
  }
  let signMode = null;
  const markerSigns = {};
  for (const [k, v] of Object.entries(options.markerSigns || {})) markerSigns[indWord(k)] = v;
  const markerResolved = new Map();
  if (m.drcr >= 0 && m.amount >= 0) {
    const mk = String(header[m.drcr]).trim(), an = String(header[m.amount]).trim();
    // The user's answer for a word wins over the word lists.
    const indOf = (word) => { const w = indWord(word); return markerSigns[w] === 'out' ? -1 : markerSigns[w] === 'in' ? 1 : indicator(word, m.drcrLetters); };
    const vals = dated.filter((row) => cell(row, m.amount)).map((row) => ({ row, a: num(row, m.amount), raw: rawNum(row, m.amount), ind: indOf(cell(row, m.drcr)), word: cell(row, m.drcr) })).filter((x) => x.a !== null && x.a !== 0);
    // Whether the file writes signs is a property of its text, not of Flip.
    const signedFile = vals.some((x) => x.raw < 0);
    if (signedFile) {
      const conflicts = vals.filter((x) => x.ind && Math.sign(x.a) !== x.ind);
      const agree = vals.find((x) => x.ind && Math.sign(x.a) === x.ind && x.a < 0) || vals.find((x) => x.ind && Math.sign(x.a) === x.ind);
      if (conflicts.length && !['amount', 'marker', 'marker-signed'].includes(options.signFrom)) {
        const x = conflicts[0];
        const list = conflicts.slice(0, 3).map((c) => `${label(c.row)} (${c.word}, ${cell(c.row, m.amount)})`).join('; ');
        const both = (f) => [x, agree].filter(Boolean).map((y) => `${label(y.row)} becomes ${money2(f(y))}`).join(', ');
        // Three readings (second check, N11): the signs alone; the marker
        // alone; or the marker, with a minus sign reversing it (a refund
        // written as a negative "Debit").
        fail('AMBIGUOUS_COLUMNS', `The amounts in "${an}" carry their own signs, but on ${conflicts.length} row(s) the "${mk}" column says the opposite: ${list}. We cannot tell which is right. Choose how to read the file, or correct those rows and upload it again.`, {
          kind: 'choice', option: 'signFrom', sample: label(x.row),
          question: `The signs in "${an}" and the words in "${mk}" disagree on ${conflicts.length} row(s). How should the file be read?`,
          help: `For example ${label(x.row)}: "${mk}" says ${x.word}, but the amount is ${cell(x.row, m.amount)}${agree ? `; on ${label(agree.row)} "${mk}" says ${agree.word} and the amount is ${cell(agree.row, m.amount)}` : ''}. Some files give the direction in "${mk}" and write a refund or reversal as a negative number. Your answer applies to the whole file.`,
          candidates: [
            { value: 'amount', label: `The signs in "${an}" decide`, explain: both((y) => y.a) },
            { value: 'marker-signed', label: `"${mk}" decides, and a minus sign reverses it`, explain: both((y) => y.ind * y.raw) },
            { value: 'marker', label: `"${mk}" alone decides`, explain: both((y) => y.ind * Math.abs(y.a)) },
          ],
        });
      }
      signMode = options.signFrom === 'marker' || options.signFrom === 'marker-signed' ? options.signFrom : 'amount';

      const decider = signMode === 'marker' ? `the "${mk}" column` : signMode === 'marker-signed' ? `the "${mk}" column, with a minus sign reversing it,` : `the signs in "${an}"`;
      const conflictList = conflicts.slice(0, 5).map((c) => label(c.row)).join('; ') + (conflicts.length > 5 ? '; and more' : '');
      if (conflicts.length) warnings.push(`On ${conflicts.length} row(s) the signs in "${an}" and the "${mk}" column disagree; as you chose, ${decider} decided the direction: ${conflictList}.`);
    } else signMode = 'marker';
    // When the marker decides (no signs in the file, or the user chose it),
    // a blank or unknown marker word is a question (review phase 2, 3).
    if (signMode === 'marker' || signMode === 'marker-signed') {
      const unknown = new Map();
      for (const x of vals) {
        const w = indWord(x.word);
        if (markerSigns[w] === 'out' || markerSigns[w] === 'in') { markerResolved.set(w, (markerResolved.get(w) || 0) + 1); continue; }
        if (x.ind) continue;
        if (!unknown.has(w)) unknown.set(w, []);
        unknown.get(w).push(x);
      }
      if (unknown.size) {
        const [w, xs] = [...unknown][0];
        const x = xs[0];
        const shown = w ? `"${x.word.trim()}"` : 'nothing';
        const amt = money2(Math.abs(x.a));
        const why = signedFile ? `As you chose, the "${mk}" column says which way the money went` : `The amounts in "${an}" have no minus signs, so the "${mk}" column says which way the money went`;
        fail('AMBIGUOUS_COLUMNS', `${why}, but ${xs.length} row(s) have ${shown} there, which does not say debit or credit (for example ${label(x.row)} ${cell(x.row, m.amount)}). Choose whether those rows are money out or money in, or fix them in the file and upload it again.`, {
          kind: 'choice', option: 'markerSigns', sample: label(x.row),
          question: w ? `Is "${x.word.trim()}" in the "${mk}" column money out or money in?` : `Rows with nothing in the "${mk}" column: money out or money in?`,
          help: `${xs.length} row(s) have ${shown} in "${mk}", for example ${label(x.row)} ${cell(x.row, m.amount)}. Only words such as debit, credit, DR, CR, withdrawal, deposit, out and in are read as a direction. Your answer applies to every row with ${shown} there.`,
          candidates: [
            { value: { ...markerSigns, [w]: 'out' }, label: 'Money out', explain: `${label(x.row)} becomes -${amt}` },
            { value: { ...markerSigns, [w]: 'in' }, label: 'Money in', explain: `${label(x.row)} becomes ${amt}` },
          ],
        });
      }
      for (const [w, n] of markerResolved) { const shownWord = w ? `"${w}"` : 'nothing'; warnings.push(`As you chose, ${n} row(s) with ${shownWord} in the "${mk}" column are money ${markerSigns[w]}.`); }
    }
    if (!signedFile && issuer === null && m.drcr >= 0) {
      const names = [...new Set(vals.map((x) => x.word.trim()))].slice(0, 4).map((x) => `"${x}"`).join(', ');
      if (findCol(columnMap(header), DRCR_NAMES, new Set(), { header }) !== m.drcr) warnings.push(`The amounts in "${an}" have no minus signs, so the direction comes from the "${mk}" column (${names}). Check the preview.`);
    }
  }

  // A single amount column with no direction column whose signs are not
  // proved by the file: the user is asked (second check, N1 and N3).
  // A known bank layout is still asked when the user says it is a card
  // (review round 5, R5-2: RBC exports cards in the same layout).
  const cardType = options.accountType === 'creditcard' || options.accountType === 'creditline';
  // A known bank layout writes money out with a minus sign: a mix of signs
  // needs no question there, but a file with no minus sign at all still
  // does (review round 5, r81).
  const bankKnown = !!(issuer && issuer.bank && !cardType);
  // Third check (C3): card evidence. The account type, card columns in the
  // header (cardEvidenceHeader), or a card payment line ("PAYMENT - THANK
  // YOU") in the descriptions; a header naming a bank account cancels the
  // header and text evidence.
  const ceh = cardEvidenceHeader(header);
  // An account column that names a checking or savings account ("Mercury
  // Checking 1234") is bank evidence too.
  const bankVals = header.some((x, i) => accountLike(x) && dated.some((row) => /\b(checking|chequing|savings)\b/i.test(cell(row, i))));
  const cardText = !ceh.bank && !bankVals && dated.some((row) => CARD_PAYMENT_TEXT.test(descOf(row)) || (m.description >= 0 && CARD_PAYMENT_TEXT.test(cell(row, m.description))));
  const cardEv = cardType || (ceh.strong && !bankVals) || cardText;
  // Directions settled from a running balance for amounts with no signs
  // (third check, C11): row -> -1 or 1.
  const balSign = new Map();
  if (single && m.drcr < 0 && !explicitSign && (!issuer || issuer.bank) && !m.netSettled) {
    const an = String(header[m.amount]).trim();
    const vals = dated.map((row) => ({ row, a: num(row, m.amount) })).filter((x) => x.a !== null && x.a !== 0);
    const pos = vals.filter((x) => x.a > 0), neg = vals.filter((x) => x.a < 0);
    // A balance-named column, or a weak one ("Value") the mapping proved to be
    // the running balance.
    const balCol = m.provenBal >= 0 ? m.provenBal : header.findIndex((x, i) => i !== m.amount && balanceLike(x));
    const bv = (row) => num(row, balCol);
    const chain = (f) => {
      if (balCol < 0 || vals.length < 2) return false;
      let up = true, down = true;
      for (let k = 1; k < vals.length; k++) {
        const b1 = bv(vals[k].row), b0 = bv(vals[k - 1].row);
        if (b1 === null || b0 === null) return false;
        if (b1 - b0 !== f(vals[k])) up = false;
        if (b0 - b1 !== f(vals[k - 1])) down = false;
      }
      return up || down;
    };
    const feeOf = (x) => (m.fee >= 0 ? Math.abs(num(x.row, m.fee) || 0) : 0);
    // A balance proves signs that are written; with no minus sign anywhere
    // it cannot prove the first row it does not check, so it proves nothing.
    const proven = neg.length > 0 && (chain((x) => x.a) || chain((x) => x.a - feeOf(x)));
    // Review round 2 (R2-B1): a running balance that moves by the amounts
    // as written outweighs a card payment line; card-only columns (Card
    // Member, Card No., Purchased By, MCC, Rewards) and the Credit card
    // account type still ask, since a card's balance owed also moves that
    // way.
    const cardEvS = cardType || (ceh.strong && !bankVals) || (cardText && !proven);
    // Fourth check (D7): "CR" written after some amounts, no "DR" and no
    // minus sign anywhere: the CR rows are money in and the plain rows money
    // out (UK and Indian statements write it so).
    const crCell = (row) => /\d\s*cr\.?$/i.test(cell(row, m.amount));
    const crOnly = !neg.length && vals.length >= 2 && vals.some((x) => crCell(x.row)) && !vals.every((x) => crCell(x.row)) && !dated.some((row) => /\d\s*dr\.?$/i.test(cell(row, m.amount)) || NEG_TEXT.test(cell(row, m.amount)));
    if (crOnly) {
      for (const x of vals) balSign.set(x.row, crCell(x.row) ? 1 : -1);
      warnings.push(`Some amounts in "${an}" end in "CR" and the others have no mark, so the "CR" rows were read as money in and the others as money out. Check the preview.`);
    }
    // (A balance that goes down by every unsigned amount is not taken as
    // proof that every row is money out: the first row it cannot check.)
    if (!crOnly && !proven && vals.length && !neg.length) {
      const x = vals[0];
      const v = money2(Math.abs(x.a));
      const allDated = data.filter((row) => isDate(cell(row, m.date)));
      const words = m.markerCand >= 0 ? [...new Set(allDated.map((row) => cell(row, m.markerCand)).filter(Boolean))] : [];
      if (m.markerCand >= 0 && words.length === 2) {
        const mk = String(header[m.markerCand]).trim();
        const ex = words.map((w) => vals.find((y) => cell(y.row, m.markerCand) === w) || { row: allDated.find((row) => cell(row, m.markerCand) === w), a: num(allDated.find((row) => cell(row, m.markerCand) === w), m.amount) || 0 });
        const say = (k, sign) => `${label(ex[k].row)} becomes ${sign < 0 ? '-' : ''}${money2(Math.abs(ex[k].a))}`;
        const nm0 = Array.isArray(options.notMarker) ? options.notMarker : [];
        fail('AMBIGUOUS_COLUMNS', `No amount in "${an}" has a minus sign, and the "${mk}" column holds only "${words[0]}" and "${words[1]}". We cannot tell which word means money out. Choose, or add a minus sign to money out and upload the file again.`, {
          kind: 'choice', option: 'markerSigns', sample: label(x.row),
          question: `No amount in "${an}" has a minus sign. Which word in the "${mk}" column means money out?`,
          help: `"${mk}" holds only "${words[0]}" and "${words[1]}", for example ${label(ex[0].row)} has "${words[0]}" and ${label(ex[1].row)} has "${words[1]}". Your answer applies to every row.`,
          candidates: [
            { value: { ...markerSigns, [indWord(words[0])]: 'out', [indWord(words[1])]: 'in' }, label: `"${words[0]}" is money out`, explain: `${say(0, -1)}, ${say(1, 1)}` },
            { value: { ...markerSigns, [indWord(words[0])]: 'in', [indWord(words[1])]: 'out' }, label: `"${words[1]}" is money out`, explain: `${say(0, 1)}, ${say(1, -1)}` },
            { option: 'notMarker', value: [...nm0, mk], label: `Neither: "${mk}" does not say which way the money went`, explain: 'we then ask whether the amounts are money in or money out' },
          ],
        });
      }
      // Three to six words (Sale, Return, Payment): one word at a time, each
      // answer kept (review round 1, finding 3).
      const open = words.filter((w) => markerSigns[indWord(w)] !== 'out' && markerSigns[indWord(w)] !== 'in');
      if (m.markerCand >= 0 && words.length > 2 && open.length) {
        const mk = String(header[m.markerCand]).trim();
        const w = open[0];
        const row = allDated.find((r0) => cell(r0, m.markerCand) === w);
        const a0 = money2(Math.abs(num(row, m.amount) || 0));
        const nm0 = Array.isArray(options.notMarker) ? options.notMarker : [];
        const n = allDated.filter((r0) => cell(r0, m.markerCand) === w).length;
        fail('AMBIGUOUS_COLUMNS', `No amount in "${an}" has a minus sign, and the "${mk}" column holds the words ${words.map((x) => `"${x}"`).join(', ')}. We cannot tell which of them mean money out. Choose for each word, or add a minus sign to money out and upload the file again.`, {
          kind: 'choice', option: 'markerSigns', sample: label(row),
          question: `No amount in "${an}" has a minus sign. Is "${w}" in the "${mk}" column money out or money in?`,
          help: `${n} row(s) have "${w}", for example ${label(row)} ${cell(row, m.amount)}. The column also holds ${words.filter((x) => x !== w).map((x) => `"${x}"`).join(', ')}; you are asked about each word in turn. Your answer applies to every row with "${w}".`,
          candidates: [
            { value: { ...markerSigns, [indWord(w)]: 'out' }, label: 'Money out', explain: `${label(row)} becomes -${a0}` },
            { value: { ...markerSigns, [indWord(w)]: 'in' }, label: 'Money in', explain: `${label(row)} becomes ${a0}` },
            { option: 'notMarker', value: [...nm0, mk], label: `Neither: "${mk}" does not say which way the money went`, explain: 'we then ask whether the amounts are money in or money out' },
          ],
        });
      }
      // A balance that moves both ways by the unsigned amounts: the file has
      // both directions and nothing marks them.
      // Third check (C11): a running balance that moves by each unsigned
      // amount shows each row's direction, except the row at the old end
      // of the file (no row before it): that one is asked.
      let fromBalance = false;
      if (balCol >= 0 && chain((x) => x.a) === false && vals.length >= 2 && bv(vals[0].row) !== null) {
        const B = vals.map((x) => bv(x.row)), A = vals.map((x) => Math.abs(x.a));
        const okB = B.every((b) => b !== null);
        const upFits = okB && B.slice(1).every((b, k) => Math.abs(b - B[k]) === A[k + 1] && b !== B[k]);
        const downFits = okB && B.slice(1).every((b, k) => Math.abs(B[k] - b) === A[k] && b !== B[k]);
        const d0 = parseDate(cell(vals[0].row, m.date), sn.order), d1 = parseDate(cell(vals[vals.length - 1].row, m.date), sn.order);
        const timeDown0 = d0 && d1 && d0 < d1 ? true : d0 && d1 && d0 > d1 ? false : null;
        const up = upFits && downFits ? timeDown0 : upFits ? true : downFits ? false : null;
        // The form that runs against the dates is a balance written before
        // each row ("Opening Balance"): its steps point the other way
        // (review round 2, R2-B2). With no date order, nothing is decided.
        const before = up !== null && !(upFits && downFits) && timeDown0 !== null && up !== timeDown0;
        if (up !== null && !(timeDown0 === null && !(upFits && downFits))) {
          // A card's balance owed rises with purchases: with card evidence
          // the balance's meaning is asked (option balanceOwed).
          const owed = (options.balanceOwed === true ? -1 : 1) * (before ? -1 : 1);
          if (cardEv && options.balanceOwed !== true && options.balanceOwed !== false) {
            fail('AMBIGUOUS_COLUMNS', `No amount in "${an}" has a minus sign, and the "${String(header[balCol]).trim()}" column moves by each amount, so it shows which rows went which way. This file looks like a card file, where the balance is the amount owed. Choose what the balance is.`, {
              kind: 'choice', option: 'balanceOwed', sample: label(vals[1].row),
              question: `Is "${String(header[balCol]).trim()}" the amount you owe on a card, or the money in a bank account?`,
              help: `On a card the balance owed rises with a purchase; in a bank account the balance falls with money out. For example ${label(vals[1].row)} ${cell(vals[1].row, m.amount)} moves the balance to ${cell(vals[1].row, balCol)}. Your answer applies to every row.`,
              candidates: [
                { value: true, label: 'The amount owed on a card', explain: 'a rise in the balance is a purchase (money out)' },
                { value: false, label: 'Money in a bank account', explain: 'a rise in the balance is money in' },
              ],
            });
          }
          for (let k = 0; k < vals.length; k++) {
            const other = up ? k - 1 : k + 1;
            if (other < 0 || other >= vals.length) continue;
            balSign.set(vals[k].row, owed * Math.sign(up ? B[k] - B[other] : B[k] - B[other]));
          }
          const edge = up ? vals[0] : vals[vals.length - 1];
          if (options.edgeSign === 'out' || options.edgeSign === 'in') balSign.set(edge.row, options.edgeSign === 'out' ? -1 : 1);
          else {
            const ev = money2(Math.abs(edge.a));
            fail('AMBIGUOUS_COLUMNS', `No amount in "${an}" has a minus sign, but the "${String(header[balCol]).trim()}" column moves by each amount, so it shows which way every row went except ${label(edge.row)}: that row has no row before it in the file. Choose whether it is money in or money out.`, {
              kind: 'choice', option: 'edgeSign', sample: label(edge.row),
              question: `Is ${label(edge.row)} ${cell(edge.row, m.amount)} money in or money out?`,
              help: `The "${String(header[balCol]).trim()}" column shows the direction of the other ${vals.length - 1} row(s). It cannot show this one, because the file has no balance from before it. Your answer applies to that row only.`,
              candidates: [
                { value: 'out', label: 'Money out', explain: `${label(edge.row)} becomes -${ev}` },
                { value: 'in', label: 'Money in', explain: `${label(edge.row)} becomes ${ev}` },
                ...(options.balanceOwed === undefined ? [{ option: 'balanceOwed', value: true, label: `"${String(header[balCol]).trim()}" is the amount owed on a credit card`, explain: 'a rise in the balance is a purchase' }] : []),
              ],
            });
          }
          fromBalance = true;
          const owedNote = options.balanceOwed === true ? ' (read as the amount owed on a card, as you chose)' : '';
          const edgeNote = options.edgeSign === 'out' ? `; ${label(edge.row)} is money out, as you chose` : options.edgeSign === 'in' ? `; ${label(edge.row)} is money in, as you chose` : '';
          warnings.push(`No amount in "${an}" has a minus sign, so the direction of each row comes from the "${String(header[balCol]).trim()}" column, which moves by the amounts${owedNote}${edgeNote}. Check the preview.`);
        }
        if (!fromBalance) {
          let both = true, dirs = new Set();
          for (let k = 1; k < vals.length; k++) { const d = bv(vals[k].row) - bv(vals[k - 1].row); if (Math.abs(d) !== Math.abs(vals[k].a) && Math.abs(d) !== Math.abs(vals[k - 1].a)) both = false; dirs.add(Math.sign(d)); }
          if (both && dirs.size > 1) fail('NO_COLUMNS', `No amount in "${an}" has a minus sign, and the "${String(header[balCol]).trim()}" column shows that money went both in and out, but not row by row, so nothing in the file says which rows are money out. Add a minus sign to money out (or a column that says Debit or Credit) and upload the file again.`);
        }
      }
      if (!fromBalance) fail('AMBIGUOUS_COLUMNS', `No amount in "${an}" has a minus sign, so nothing in the file shows whether the amounts are money in or money out. Choose one, or add a minus sign to money out and upload the file again.`, {
        kind: 'choice', option: 'invertSign', sample: label(x.row),
        question: `No amount in "${an}" has a minus sign. Are these amounts money in or money out?`,
        help: `For example ${label(x.row)} ${cell(x.row, m.amount)}. A card file often shows purchases as positive numbers; a bank file marks money out with a minus sign. If the file holds both kinds, add a minus sign to money out (or a Debit/Credit column) and upload it again. Your answer applies to every row.`,
        candidates: [
          { value: false, label: 'Money in', explain: `${label(x.row)} becomes ${v}` },
          { value: true, label: 'Money out (for example card purchases)', explain: `${label(x.row)} becomes -${v}` },
        ],
      });
    }
    const card = cardType;
    // Third check (C3): a card file (account type or card evidence) whose
    // layout is not known is asked even when every amount is negative.
    if (!bankKnown && !pos.length && neg.length && cardEvS && options.accountType !== 'savings') {
      const n0 = neg[0];
      const nv = money2(Math.abs(n0.a));
      fail('AMBIGUOUS_COLUMNS', `Every amount in "${an}" is negative and ${card ? 'the account type is a credit card' : 'this looks like a card file'}, so nothing shows whether the rows are payments and refunds (money in on a card) or purchases written as negative numbers. Choose, or set "Signs" and convert again.`, {
        kind: 'choice', option: 'invertSign', sample: label(n0.row),
        question: 'In this file, are the negative amounts payments or refunds to the card?',
        help: `For example ${label(n0.row)} is ${cell(n0.row, m.amount)}. American Express, Discover and Apple Card write payments and refunds as negative numbers; Chase and most banks write purchases as negative numbers. Your answer applies to every row.`,
        candidates: [
          { value: true, label: 'Yes, payments or refunds (money in)', explain: `${label(n0.row)} becomes ${nv}` },
          { value: false, label: 'No, purchases or money out', explain: `${label(n0.row)} stays -${nv}` },
        ],
      });
    }
    // Most amounts positive and nothing proves the signs: asked, whatever
    // the columns (an American Express 3-column export has no signature;
    // review round 1, finding 4). A savings account type is not asked.
    // A running balance cannot settle this question: a card's balance (the
    // amount owed) rises with purchases just as a bank balance rises with
    // deposits (review round 5, R5-1). So it is asked whenever it applies.
    // Third check (item 9): with no card evidence, a running balance that
    // moves by the amounts as written settles a bank file: no question.
    // (On a card the balance owed rises with purchases, so with card
    // evidence the balance proves nothing about the sign and it is asked.)
    // Review round 3 (R3-N2): when the balance alone settled a file whose
    // amounts are mostly positive, a note names it, since a card's balance
    // owed moves the same way.
    // Fourth check (D2): a balance that moves with the signs as written does
    // not settle a file shaped like a card's: most rows positive, and the
    // positive amounts the smaller ones (many purchases, a few large
    // payments). A card's balance owed moves with those signs too, so that
    // file is asked. A bank file with more deposits than payments, where
    // the deposits are the larger amounts, is not asked.
    const medAbs = (a) => { const v = a.map((x) => Math.abs(x.a)).sort((p, q) => p - q); return v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2; };
    // Few negative rows too (a month's payments and refunds): a checking
    // account with many small deposits also has many bills (review B3).
    // Final check (N1, 2026-11-18): a checking account with many small
    // deposits and a few larger payments has the same numbers. The
    // descriptions tell them apart: bank deposit wording (direct or mobile
    // deposit, payout, Zelle payment from, xfer from) on at least half the
    // positive rows, or ATM withdrawals on three or more negative rows, are
    // a bank's. Bare "deposit", "payroll" and "transfer from" are left out,
    // and so are check numbers: a card can carry HOTEL DEPOSIT, GUSTO PAYROLL
    // FEE, BALANCE TRANSFER FROM or payments by check (the review notes
    // REVIEW-2026-11-18.md, the review notes). A card file with
    // a plain "Balance" column and merchant names is asked as before.
    const dtext = (row) => `${descOf(row)} ${m.description >= 0 ? cell(row, m.description) : ''}`;
    const inHits = pos.filter((x) => BANK_IN_TEXT.test(dtext(x.row)) && !BANK_IN_NOT.test(dtext(x.row))).length;
    const outHits = neg.filter((x) => BANK_OUT_TEXT.test(dtext(x.row))).length;
    const bankText = (inHits >= 2 && inHits * 2 >= pos.length) || outHits >= 3;
    const purchaseShape = proven && !cardEvS && !bankText && pos.length > neg.length && neg.length <= Math.max(1, Math.floor(vals.length * 0.2)) && medAbs(pos) < medAbs(neg);
    if (!bankKnown && proven && !cardEvS && !purchaseShape && pos.length >= neg.length && options.accountType !== 'savings') {
      const bn0 = String(header[balCol]).trim();
      warnings.push(`The signs were read as written: the "${bn0}" column moves with them as a running balance. If this is a credit card and "${bn0}" is the amount you owe, set "Signs" to "Flip" and convert again.`);
    }
    if (!bankKnown && neg.length && pos.length && options.accountType !== 'savings' && (cardEvS || pos.length >= neg.length) && !(proven && !cardEvS && !purchaseShape)) {
      const p0 = pos[0], n0 = neg[0];
      const pv = money2(p0.a), nv = money2(Math.abs(n0.a));
      fail('AMBIGUOUS_COLUMNS', `${pos.length} of ${vals.length} amounts in "${an}" are positive${card ? ' and the account type is a credit card' : cardEvS ? ' and this looks like a card file' : ''}, and nothing in the file shows whether a purchase is a positive or a negative number. Choose, or set "Signs" and convert again.`, {
        kind: 'choice', option: 'invertSign', sample: label(p0.row),
        question: cardEvS || cardLike(header) ? 'In this file, is a purchase a positive number?' : 'In this file, is money out (a purchase or a payment you made) a positive number?',
        help: `For example ${label(p0.row)} is ${cell(p0.row, m.amount)} and ${label(n0.row)} is ${cell(n0.row, m.amount)}. American Express, Discover and Apple Card show purchases as positive numbers and payments as negative; a bank account shows money out as a negative number. Your answer applies to every row.`,
        candidates: [
          { value: true, label: cardEvS || cardLike(header) ? 'Yes, purchases are positive' : 'Yes, money out is positive', explain: `${label(p0.row)} becomes -${pv}, ${label(n0.row)} becomes ${nv}` },
          { value: false, label: 'No, money out is negative (as in most bank accounts)', explain: `${label(p0.row)} stays ${pv}, ${label(n0.row)} stays -${nv}` },
        ],
      });
    }
  }

  // Separate money-out and money-in columns: a number whose sign is the
  // opposite of the rest of its column (a negative number in Credit) is a
  // question: a reversal, or the column decides.
  let pairMode = 'column';
  let pairAsked = false;
  let debitUsual = 1;
  let creditUsual = 1;
  const odd = [];
  if (m.debit >= 0 || m.credit >= 0) {
    const usesPair = (row) => !(m.amount >= 0 && cell(row, m.amount));
    const dv = dated.filter(usesPair).map((row) => num(row, m.debit)).filter((v) => v !== null && v !== 0);
    const neg = dv.filter((v) => v < 0).length;
    debitUsual = neg > dv.length - neg ? -1 : 1;
    // A credit column written negative throughout (Citi: payments as
    // negative numbers) is that bank's way of writing it, when it holds at
    // least two numbers; one negative credit could be a reversal.
    const cv = dated.filter(usesPair).map((row) => num(row, m.credit)).filter((v) => v !== null && v !== 0);
    // Citi's own layout (Status, Date, Description, Debit, Credit) writes
    // every payment negative, even a month's only one (second check, N8).
    // In Citi's layout a mixed credit column that is mostly negative (or
    // tied) is negative-usual, so the question names the row whose sign is
    // the odd one (a refund written positive among negative payments), not
    // the payments. Outside Citi's layout a negative credit stays the odd one:
    // in a bank file it is literally money out, such as a returned deposit
    // (case C). A mixed column
    // is asked either way: only the rows named change.
    const negC = cv.filter((v) => v < 0).length;
    const mixedNeg = citiLayout(header) && negC > 0 && negC < cv.length && negC * 2 >= cv.length;
    creditUsual = ((cv.length >= 2 || citiLayout(header)) && cv.length && cv.every((v) => v < 0)) || mixedNeg ? -1 : 1;
    for (const row of dated.filter(usesPair)) {
      const d = num(row, m.debit), c = num(row, m.credit);
      if (d && Math.sign(d) !== debitUsual) odd.push({ row, col: m.debit, v: d, out: true });
      if (c && Math.sign(c) !== creditUsual) odd.push({ row, col: m.credit, v: c, out: false });
    }
    if (odd.length) {
      if (options.pairSigns !== 'reverse' && options.pairSigns !== 'column') {
        const x = odd[0];
        const cn = String(header[x.col]).trim();
        const amt = money2(Math.abs(x.v));
        const rev = x.out ? amt : `-${amt}`, col = x.out ? `-${amt}` : amt;
        // When both columns have odd rows, the help names one of each, so the
        // person sees a row of each kind their answer reverses (review case B).
        const y = odd.find((o) => o.out !== x.out);
        const ex = (o) => `${label(o.row)}: ${String(header[o.col]).trim()} ${cell(o.row, o.col)}`;
        const examples = y ? `${ex(x)} and ${ex(y)}` : ex(x);
        // A card has payments and credits, not deposits.
        const cardQ = options.accountType === 'creditcard' || citiLayout(header);
        const outWhy = cardQ ? 'out (a reversed payment or credit)' : 'out (a reversed deposit)';
        fail('AMBIGUOUS_COLUMNS', `${odd.length} number(s) in the money-out and money-in columns have the opposite sign to the rest of their column, for example ${label(x.row)}: ${cn} ${cell(x.row, x.col)}. We cannot tell whether that is a reversal. Choose how to read them, or correct the file and upload it again.`, {
          kind: 'choice', option: 'pairSigns', sample: label(x.row),
          question: `Is ${cell(x.row, x.col)} in the "${cn}" column money ${x.out ? 'in (a reversed charge)' : outWhy}?`,
          help: `${odd.length} number(s) in "${String(header[m.debit] ?? '').trim() || 'money out'}" and "${String(header[m.credit] ?? '').trim() || 'money in'}" have the opposite sign to the rest of their column, for example ${examples}. Your answer applies to all of them.`,
          candidates: [
            { value: 'reverse', label: `Yes, a reversal`, explain: `${label(x.row)} becomes ${rev}` },
            { value: 'column', label: `No, the column decides`, explain: `${label(x.row)} becomes ${col}` },
          ],
        });
      }
      pairMode = options.pairSigns;
      pairAsked = true;
      const how = pairMode === 'reverse' ? 'they were read as reversals' : 'the column decided the direction';
      const oddList = odd.slice(0, 5).map((x) => `${label(x.row)} ${String(header[x.col]).trim()} ${cell(x.row, x.col)}`).join('; ') + (odd.length > 5 ? '; and more' : '');
      warnings.push(`${odd.length} number(s) in the money-out and money-in columns have the opposite sign to the rest of their column; as you chose, ${how}: ${oddList}.`);
    }
  }

  const amountOf = (row) => {
    let amount = null;
    let fixed = false;
    let feeCents = 0;
    const raw = m.amount >= 0 ? cell(row, m.amount) : '';
    if (m.amount >= 0 && raw !== '') {
      amount = parseMoney(raw, decimal);
      const rawAmount = amount;
      if (amount !== null && !Number.isNaN(amount)) amount *= signMul;
      if (balSign.has(row) && amount !== null && !Number.isNaN(amount)) { amount = balSign.get(row) * Math.abs(amount); fixed = true; }
      if (m.drcr >= 0 && amount !== null && !Number.isNaN(amount) && amount !== 0) {
        const word = cell(row, m.drcr);
        const wk = indWord(word);
        const ind = markerSigns[wk] === 'out' ? -1 : markerSigns[wk] === 'in' ? 1 : indicator(word, m.drcrLetters);
        if (signMode === 'amount') {
          // The file's own sign decides; a marker that agrees still states
          // the direction, so Flip leaves the row alone.
          if (ind && Math.sign(amount) === ind && !single) fixed = true;
        } else {
          const w = indWord(word);
          const d = ind || (markerSigns[w] === 'out' ? -1 : markerSigns[w] === 'in' ? 1 : 0);
          // marker-signed: a minus sign reverses the marker (a refund
          // written as a negative "Debit"; second check, N11).
          if (d) { amount = signMode === 'marker-signed' ? d * rawAmount : d * Math.abs(amount); fixed = true; }
        }
      }
      if (useFee && amount !== null && !Number.isNaN(amount)) {
        // A fee always takes money away, whatever sign the file writes.
        const f = parseMoney(cell(row, m.fee), decimal);
        if (f !== null && !Number.isNaN(f) && f !== 0) { feeCents = Math.abs(f); amount -= Math.abs(f); }
      }
    } else if (m.debit >= 0 || m.credit >= 0) {
      const d = m.debit >= 0 ? parseMoney(cell(row, m.debit), decimal) : null;
      let cr = m.credit >= 0 ? parseMoney(cell(row, m.credit), decimal) : null;
      // A second money-in column fills the rows the first leaves empty.
      // Its written sign is kept: a minus sign there is money out (review B1).
      let c2v = null;
      if (m.credit2 >= 0 && !cr) { const c2 = parseMoney(cell(row, m.credit2), decimal); if (c2 !== null) c2v = c2; }
      if ((d !== null && Number.isNaN(d)) || (cr !== null && Number.isNaN(cr)) || (c2v !== null && Number.isNaN(c2v))) amount = NaN;
      else if (c2v !== null) amount = c2v;
      else if (d === null && cr === null) amount = null;
      else {
        // Money out from the debit column, money in from the credit column;
        // a reversal (sign opposite to its column) only when the user said so.
        const out = d ? (pairMode === 'reverse' && Math.sign(d) !== debitUsual ? Math.abs(d) : -Math.abs(d)) : 0;
        const inn = cr ? (pairMode === 'reverse' && Math.sign(cr) !== creditUsual ? -Math.abs(cr) : Math.abs(cr)) : 0;
        amount = out + inn;
      }
    }
    if (amount === null || Number.isNaN(amount)) return { amount };
    if (m.amountSign === -1) amount = -Math.abs(amount);
    const s = fixed ? 1 : flip;
    return { amount: amount * s, fixed, feeCents: feeCents * s };
  };

  const txns = [];
  const bookedRow = new Map();
  const pending = [];
  const notBooked = [];
  const accounts = new Set();
  let read = 0;
  let skipped = 0;
  let trailing = 0;
  let zero = 0;
  let fixedRows = 0;
  const noAmount = [];
  const noAmountRows = [];
  const statusUnknown = new Map();
  let statusKnown = 0;
  const altDates = header.map((x, i) => i).filter((i) => i !== m.date && DATE_NAMES.includes(norm(header[i])));
  const summaryRows = [];
  // A dated footer whose whole description is "Total" (French, Spanish and
  // English exports) is left out as a total only when its amount equals the
  // sum of the rows booked since the start or the previous total line, with
  // at least two of them (DUP-ROWS review round 2, follow-up 1; evening
  // 2026-11-26). Any other "Total" row stays a transaction (TOTAL is also a
  // fuel brand). Only in files without a balance column: with one, the
  // balance checks see the line as they did before.
  const moneyCols0 = [m.amount, m.debit, m.credit, m.credit2, m.date, m.fee];
  const noBalanceCol = !(m.balance >= 0 || m.provenBal >= 0 || header.some((x, i) => !moneyCols0.includes(i) && balanceLike(x)));
  const totalRows = new Set();
  let segSum = 0;
  let segCount = 0;
  // Evening review S1: only the last dated row of the file or of a pasted
  // block (after it: the end, undated or blank lines, or a dropped repeated
  // header or title row) can be such a footer, and its amount must equal the
  // sum of every row booked in that block above it.
  const blockEnd = new Set();
  if (noBalanceCol && m.description >= 0) {
    let tailOk = true;
    for (let k = data.length - 1; k >= 0; k--) {
      const r = data[k];
      const dated = isDate(cell(r, m.date));
      if (dated && tailOk) blockEnd.add(r);
      if (dated) tailOk = false;
      if (r._blockStart) tailOk = true;
    }
  }
  for (const row of data) {
    if (row._blockStart) { segSum = 0; segCount = 0; }
    const dateRaw = cell(row, m.date);
    if (m.status >= 0) {
      const k = kindOf(row);
      if (k === 'unknown') { const v = cell(row, m.status); if (!statusUnknown.has(v)) statusUnknown.set(v, []); statusUnknown.get(v).push(row); } else if (k !== 'blank') statusKnown++;
    }
    const pk = pendingOf(row);
    if (!pk && isDate(dateRaw) && descPending(row) === 'kept') pendingDescKept.push(label(row));
    // No booking date yet while another date column is filled: pending.
    const noDateYet = !dateRaw && altDates.some((i) => isDate(cell(row, i)));
    if (pk === 'void' && m.status >= 0) {
      const a = amountOf(row).amount;
      notBooked.push({ state: cell(row, m.status).toLowerCase(), cents: typeof a === 'number' && !Number.isNaN(a) ? a : null, date: parseDate(dateRaw, sn.order) || row.map((v) => parseDate(String(v).trim(), sn.order)).find(Boolean) || '(no date)' });
      skipped++;
      continue;
    }
    if (pk === 'pending' || noDateYet) {
      // Pending (not yet booked) rows change: they come again as booked in a
      // later export, or vanish.
      const a = amountOf(row).amount;
      const d = parseDate(dateRaw, sn.order) || row.map((v) => parseDate(String(v).trim(), sn.order)).find(Boolean) || '(no date)';
      const desc = cleanText((m.counterparty >= 0 && cell(row, m.counterparty)) || (m.description >= 0 && cell(row, m.description)) || '');
      pending.push({ date: d, cents: typeof a === 'number' && !Number.isNaN(a) ? a : null, description: desc });
      skipped++;
      continue;
    }
    const date = parseDate(dateRaw, sn.order);
    if (!date) {
      // A value shaped like a date that is not a real date under the settled
      // order is an error, never a silently dropped row.
      if (/^\d{1,2}[\/.\-]\d{1,2}[\/.\-]\d{2,4}\b|^\d{4}[\/.\-]\d{1,2}[\/.\-]\d{1,2}\b/.test(dateRaw)) {
        fail('UNREADABLE_DATE', `Line ${rows.indexOf(row) + 1} has the date "${dateRaw}", which is not a real date when read as ${sn.order === 'mdy' ? 'month/day/year' : 'day/month/year'}. Fix that line, or check the date order, and upload again.`, { line: rows.indexOf(row) + 1, value: dateRaw, dateOrder: sn.order });
      }
      // Footer lines (totals, closing balance, disclaimers) have no date.
      trailing++;
      continue;
    }
    // Fourth check (D5): a dated balance or totals line ("Balance Forward",
    // "Opening Balance", "Period totals") is not a transaction.
    if (m.description >= 0 && SUMMARY_ROW.test(cleanText(cell(row, m.description)))) { summaryRows.push(label(row)); skipped++; continue; }
    if (blockEnd.has(row) && segCount >= 2 && /^\W*total\W*$/i.test(cleanText(cell(row, m.description)))) {
      const a = amountOf(row).amount;
      if (typeof a === 'number' && !Number.isNaN(a) && a !== 0 && a === segSum) { summaryRows.push(label(row)); totalRows.add(row); skipped++; continue; }
    }
    read++;
    const { amount, fixed, feeCents } = amountOf(row);
    // A row with no amount in any money column is left out like a pending
    // row, so it is not counted in rowsRead (the count the pay panel prices):
    // 50 rows plus 2 without an amount read 50, not 51 or 52 (evening
    // 2026-11-26, small-fixes review nit). It stays in rowsSkipped.
    if (amount === null) { read--; skipped++; noAmount.push(`${dateRaw}${m.description >= 0 && cell(row, m.description) ? ` (${cleanText(cell(row, m.description))})` : ''}`); noAmountRows.push(row); continue; }
    if (Number.isNaN(amount)) { skipped++; warnings.push(`Skipped a row dated ${dateRaw}: we could not read the amount.`); continue; }
    if (amount === 0) { skipped++; zero++; continue; }
    if (fixed) fixedRows++;
    const description = m.description >= 0 ? cleanText(cell(row, m.description)) : '';
    let cp = '';
    if (m.payer >= 0) cp = cleanText(cell(row, amount < 0 ? m.payee : m.payer));
    else if (m.counterparty >= 0) cp = cleanText(cell(row, m.counterparty));
    const t = makeTxn({
      date, description: description || cp || 'Bank transaction', amountCents: amount, currency: rowCurrency(row, date, description || cp),
      id: m.id >= 0 ? cell(row, m.id) || undefined : undefined, type: 'other', counterparty: cp || undefined, raw: rawObject(header, row),
    });
    if (m.ownAccount >= 0) { const acc = cleanText(cell(row, m.ownAccount)); accounts.add(acc); if (acc) t.account = acc; }
    if (feeCents) { t.gross = (amount + feeCents) / 100; t.fee = feeCents / 100; t.net = t.amount; }
    txns.push(t);
    bookedRow.set(row, t);
    segSum += amount;
    segCount++;
  }
  // Morning 2026-11-27 (evening review S4): per-section "Total" lines and a
  // grand "Total" at the end of a block. The rule above sees only the last
  // line and compares it with every booked row, subtotals included, so the
  // whole chain was booked. A chain is left out only when the arithmetic
  // proves every line of it: two or more bare "Total" lines in the block, the
  // last one is the block's last dated row, each earlier one equals the sum
  // of the rows booked since the previous Total (one or more), and the last
  // equals the sum of every other booked row of the block (two or more).
  // Same guards as above: no balance column, a description column, and the
  // lines still count as copies for the gate flag (totalRows). Otherwise
  // every line stays a transaction, as before.
  if (noBalanceCol && m.description >= 0) {
    const bare = (row) => /^\W*total\W*$/i.test(cleanText(cell(row, m.description)));
    const cents = (row) => Math.round(bookedRow.get(row).amount * 100);
    const blocks = [[]];
    for (const row of data) {
      if (row._blockStart && blocks[blocks.length - 1].length) blocks.push([]);
      if (bookedRow.has(row)) blocks[blocks.length - 1].push(row);
    }
    for (const b of blocks) {
      const last = b[b.length - 1];
      if (!last || !blockEnd.has(last) || !bare(last)) continue;
      const subs = [];
      let sec = 0, secN = 0, all = 0, allN = 0, ok = true;
      for (const row of b.slice(0, -1)) {
        const c = cents(row);
        if (bare(row)) {
          if (secN < 1 || c === 0 || c !== sec) { ok = false; break; }
          subs.push(row); sec = 0; secN = 0;
        } else { sec += c; secN++; all += c; allN++; }
      }
      if (!ok || !subs.length || allN < 2 || all === 0 || cents(last) !== all) continue;
      for (const row of [...subs, last]) {
        const t = bookedRow.get(row);
        txns.splice(txns.indexOf(t), 1);
        bookedRow.delete(row);
        read--; skipped++;
        summaryRows.push(label(row));
        totalRows.add(row);
      }
    }
  }
  // Third check (item 3, C9): a running balance that chains checks the
  // booked amounts before output. When the amounts as booked do not move
  // it, but another reading does (a fee column taken off, rows marked
  // pending that moved it, every sign reversed), the balance settles it or
  // the user is asked. A balance that no reading chains is not a running
  // balance, and decides nothing.
  {
    const used0 = [m.amount, m.debit, m.credit, m.credit2, m.date, m.fee].filter((i) => i >= 0);
    const balC = r.headerless ? m.balance : m.provenBal >= 0 ? m.provenBal : header.findIndex((x, i) => !used0.includes(i) && balanceLike(x) && data.some((row) => isDate(cell(row, m.date)) && cell(row, i)) && data.filter((row) => isDate(cell(row, m.date)) && cell(row, i)).every((row) => AMOUNT_CELL.test(cell(row, i))));
    if (balC >= 0 && !m.netSettled && balSign.size === 0) {
      const bvv = (row) => { const v = parseMoney(cell(row, balC), decimal); return typeof v === 'number' && !Number.isNaN(v) ? v : null; };
      const groupOf = (row) => (m.ownAccount >= 0 ? cleanText(cell(row, m.ownAccount)) : '');
      const groups = new Map();
      for (const row of data) { if (!isDate(cell(row, m.date)) || bvv(row) === null) continue; const g = groupOf(row); if (!groups.has(g)) groups.set(g, []); groups.get(g).push(row); }
      const booked = (row) => { const t = bookedRow.get(row); return t ? Math.round(t.amount * 100) : 0; };
      // The direction of time in the file (dates rising or falling down the
      // rows) and the two ways a balance is written: after the row, or
      // before it (an "Opening Balance" per row; review round 2, R2-B2).
      // A reading counts only in the forms that match the dates; when the
      // dates cannot tell, any form counts and the sign is never asked.
      const dts = data.filter((row) => bookedRow.has(row)).map((row) => bookedRow.get(row).date);
      const timeDown = dts.length >= 2 && dts[0] < dts[dts.length - 1] ? true : dts.length >= 2 && dts[0] > dts[dts.length - 1] ? false : null;
      const score = (f) => {
        let steps = 0; const n = [0, 0, 0, 0];
        for (const seq of groups.values()) for (let k = 1; k < seq.length; k++) {
          steps++;
          const b1 = bvv(seq[k]), b0 = bvv(seq[k - 1]);
          if (b1 - b0 === f(seq[k])) n[0]++; // after, time down
          if (b1 - b0 === f(seq[k - 1])) n[1]++; // before, time down
          if (b0 - b1 === f(seq[k - 1])) n[2]++; // after, time up
          if (b0 - b1 === f(seq[k])) n[3]++; // before, time up
        }
        const forms = timeDown === true ? [0, 1] : timeDown === false ? [2, 3] : [0, 1, 2, 3];
        const best = Math.max(...forms.map((i) => n[i]));
        return { steps, full: steps >= 2 && best === steps, best };
      };
      const base = score(booked);
      if (base.steps >= 2 && !base.full) {
        // A fee column the balance shows taken off ("Service Charge").
        const feeCols = header.map((x, i) => i).filter((i) => !used0.includes(i) && i !== balC && i !== m.ownAccount && data.some((row) => isDate(cell(row, m.date)) && cell(row, i)) && data.filter((row) => isDate(cell(row, m.date)) && cell(row, i)).every((row) => AMOUNT_CELL.test(cell(row, i))) && data.some((row) => { const v = parseMoney(cell(row, i), decimal); return bookedRow.has(row) && typeof v === 'number' && v !== 0; }));
        const feeV = (row, i) => { const v = parseMoney(cell(row, i), decimal); return typeof v === 'number' && !Number.isNaN(v) ? Math.abs(v) : 0; };
        const feeFits = feeCols.filter((i) => score((row) => (bookedRow.has(row) ? booked(row) - feeV(row, i) : 0)).full);
        // Rows left out as pending that moved the balance.
        const pendAmt = (row) => { if (bookedRow.has(row)) return booked(row); if (!pendingOf(row) || pendingOf(row) === 'void') return 0; const a = amountOf(row).amount; return typeof a === 'number' && !Number.isNaN(a) ? a : 0; };
        const pendMoved = [...groups.values()].flat().filter((row) => !bookedRow.has(row) && pendingOf(row) === 'pending' && pendAmt(row) !== 0);
        const pendFits = pendMoved.length > 0 && score(pendAmt).full;
        // R7-S1 (2026-11-26): the other sign convention (the balance moves by
        // minus the amount: a card's balance owed, or signs reversed) is
        // scored once for the whole file too, so a row missing from such a
        // file gets the note below instead of no check at all.
        const neg = score((row) => -booked(row));
        const negFits = neg.full;
        const bn = String(header[balC]).trim();
        // Rows with no amount in the mapped columns whose money sits in
        // another column ("Charges", "Interest Paid" on their own rows),
        // when the balance moves by it (review round 2, A1 and P1).
        const naSet = new Set(noAmountRows);
        const extraFits = [];
        // Never next to an available balance: it counts rows the bank has
        // not booked (review round 4, R4-B1).
        if (naSet.size && !/avail/.test(loose(header[balC]))) for (let i = 0; i < header.length; i++) {
          if (used0.includes(i) || i === balC || i === m.ownAccount || !noAmountRows.some((row) => cell(row, i))) continue;
          // Only a column whose whole name is a fee or interest name ("Charges",
          // "Service Charge", "Interest Paid", "Monthly Fee (USD)"): an allow
          // list, so a pending column in any words ("Outstanding Debits",
          // "Upcoming Withdrawals") is never used (review round 5, R5-B1).
          const hw = hwords(header[i]).split(' ').filter(Boolean);
          if (!hw.length || !hw.every((w) => /^(fee|fees|charge|charges|service|monthly|overdraft|penalty|penalties|interest|earned|paid|dividend|dividends|rebate|rebates|bonus|commission|commissions|bank|maintenance|amount|amt|usd|eur|gbp|cad|aud)$/.test(w)) || !hw.some((w) => /^(fee|fees|charge|charges|overdraft|penalty|penalties|interest|dividend|dividends|rebate|rebates|bonus|commission|commissions)$/.test(w))) continue;
          const d = headerDir(header[i]);
          for (const sg of d === 'out' ? [-1] : d === 'in' ? [1] : [-1, 1]) if (score((row) => (naSet.has(row) ? sg * feeV(row, i) : booked(row))).full) extraFits.push([i, sg]);
        }
        if (extraFits.length === 1) {
          const [xi, sg] = extraFits[0], xn = String(header[xi]).trim();
          const added = [];
          noAmountRows.forEach((row, k) => {
            const v = feeV(row, xi);
            if (!v) return;
            const date = parseDate(cell(row, m.date), sn.order);
            const description = m.description >= 0 ? cleanText(cell(row, m.description)) : '';
            const cp = m.counterparty >= 0 ? cleanText(cell(row, m.counterparty)) : '';
            const t = makeTxn({ date, description: description || cp || 'Bank transaction', amountCents: sg * v, currency: rowCurrency(row, date, description || cp), id: m.id >= 0 ? cell(row, m.id) || undefined : undefined, type: 'other', counterparty: cp || undefined, raw: rawObject(header, row) });
            if (m.ownAccount >= 0) { const acc = cleanText(cell(row, m.ownAccount)); if (acc) t.account = acc; }
            txns.push(t); bookedRow.set(row, t); added.push(k);
          });
          for (const k of added.reverse()) { noAmount.splice(k, 1); noAmountRows.splice(k, 1); }
          skipped -= added.length;
          // Booked after all, so counted in rowsRead again (evening review R1).
          read += added.length;
          warnings.push(`${added.length} row(s) have their amount in the "${xn}" column, not in the money-out or money-in columns; the "${bn}" column moves by it, so they were booked as money ${sg < 0 ? 'out' : 'in'}.`);
        } else if (feeFits.length === 1) {
          const fi = feeFits[0], fname = String(header[fi]).trim();
          let n = 0;
          for (const [row, t] of bookedRow) {
            const f = feeV(row, fi);
            if (!f) continue;
            n++;
            const net = Math.round(t.amount * 100) - f;
            t.gross = t.amount; t.fee = f / 100; t.amount = net / 100; t.net = t.amount;
          }
          warnings.push(`The "${bn}" column moves by the amount minus the "${fname}" column, so "${fname}" was taken off on ${n} row(s). Check the fee lines in the preview.`);
        } else if (pendFits && options.pendingMoved !== 'book') {
          // A balance that counts pending rows (an available balance): the
          // rows are still pending and come again as booked, so they stay
          // out; a note says so (review round 2, R2-B3: no question).
          warnings.push(`The "${bn}" column also moves by the ${pendMoved.length} row(s) marked pending, so it is probably an available balance that counts them. They were left out, because they come again as booked transactions in a later export.`);
        } else if (negFits && timeDown !== null && !explicitSign && !cardEv && !(issuer && issuer.positive) && !r.headerless && !(m.drcr >= 0)) {
          const t0 = txns[0], row0 = [...bookedRow].find(([, t]) => t === t0)[0];
          const v0 = money2(Math.round(t0.amount * 100));
          fail('AMBIGUOUS_COLUMNS', `The "${bn}" column moves the opposite way to the amounts as read: it falls where we read money in and rises where we read money out. On a bank account that means the signs are reversed; on a credit card the balance is the amount owed and rises with purchases. Choose which it is.`, {
            kind: 'choice', option: 'invertSign', sample: label(row0),
            question: `Is "${bn}" the amount owed on a credit card?`,
            help: `For example ${label(row0)} is read as ${v0}. Your answer applies to every row.`,
            candidates: [
              { value: false, label: 'Yes, it is a card balance owed', explain: `${label(row0)} stays ${v0}` },
              { value: true, label: 'No, it is a bank balance (reverse the signs)', explain: `${label(row0)} becomes ${money2(-Math.round(t0.amount * 100))}` },
            ],
          });
        } else if (m.fee < 0 && Math.max(base.best, neg.best) >= Math.ceil(base.steps * 0.75) && Math.max(base.best, neg.best) < base.steps) {
          const best = Math.max(base.best, neg.best);
          // Evening review S2 (copy only): the answer about odd-signed
          // Debit/Credit numbers can be the cause too; same sentence as the
          // site's balance note (pass-ui.js balanceOffNote).
          const pairLabel = { reverse: 'Yes, a reversal', column: 'No, the column decides' };
          const pairTail = pairAsked ? ` You answered "${pairLabel[pairMode]}" about the numbers with the opposite sign to the rest of their column. That answer may be the cause. To try "${pairLabel[pairMode === 'reverse' ? 'column' : 'reverse']}", click "Convert another file" and choose this file again.` : '';
          // Morning 2026-11-27 (R7-S1 review, the note only): when the steps
          // that fit are nearly all steps where the balance moves by minus
          // the amount, the bigger story is the sign, not missing rows (an
          // export with reversed signs pasted into the file, or signs set the
          // wrong way). Not for card files or a Debit/Credit marker column,
          // where the sign is settled another way. The gate reads this note
          // by its start, so no decision changes.
          // Only when the file writes signs: some money cells carry a minus
          // sign or brackets and some do not. Unsigned amounts (direction by
          // a CR suffix, or none) are a different story; Flip would not fix it.
          const moneyIdx = [m.amount, m.debit, m.credit].filter((i) => i >= 0);
          const cellsW = [...bookedRow.keys()].flatMap((row) => moneyIdx.map((i) => cell(row, i)).filter(Boolean));
          const minusW = cellsW.filter((v) => /^\s*[-(\u2212]|-\s*$/.test(v)).length;
          const signsWritten = minusW > 0 && minusW < cellsW.length;
          const flip = signsWritten && neg.best === best && neg.best > base.best && base.best * 4 <= base.steps && !cardEv && !(issuer && issuer.positive) && !r.headerless && !(m.drcr >= 0);
          // Evening 2026-11-27 (morning review S1, copy only): with the sign
          // sentence the first count is the steps the amounts as read do
          // not fit (base.best), not base.steps - best, which counted the
          // minus-the-amount steps as fitting and contradicted the sentence.
          // The note keeps its start, which the gate (pass.js UNRECONCILED)
          // and the rounding lookup (index.js) match. No column name in
          // quotes is added (convert-core balanceOffSteps).
          if (flip) {
            const off = base.steps - base.best;
            // Evening review S1: neither = the steps that fit no reading (the
            // balance moves by neither the amount nor minus it, after or
            // before the row); asRead = the steps that fit only the amounts
            // as read (some signs as written, others reversed). Counted
            // against all steps: a zero amount fits both forms.
            const fitsK = [0, 0];
            for (const seq of groups.values()) for (let k = 1; k < seq.length; k++) {
              const mv = Math.abs(bvv(seq[k]) - bvv(seq[k - 1]));
              if (mv === Math.abs(booked(seq[k]))) fitsK[0]++;
              if (mv === Math.abs(booked(seq[k - 1]))) fitsK[1]++;
            }
            const neither = Math.max(0, base.steps - Math.max(fitsK[0], fitsK[1]));
            const asRead = Math.max(0, base.steps - neg.best - neither);
            const flipRest = (asRead > 0 ? ` On ${asRead} step(s) it moves by the amount as read, so the signs may not be the same in the whole file: check those rows before you flip.` : '')
              + (neither > 0 ? ` On the other ${neither} step(s), rows may be missing or out of order; check the preview against your statement.` : '');
            warnings.push(`The "${bn}" column does not move by the amount on ${off} of ${base.steps} step(s) from row to row. It moves by minus the amount on ${neg.best} of ${base.steps} step(s), so most amounts have the opposite sign to the balance. On a bank account that means those signs are reversed: set "Signs" to "${options.invertSign === true ? 'As in the file' : 'Flip'}" and convert again. On a credit card, where "${bn}" is the amount owed, this is expected.${flipRest}${pairTail}`);
          } else warnings.push(`The "${bn}" column does not move by the amount on ${base.steps - best} of ${base.steps} step(s) from row to row. Rows may be missing or out of order; check the preview against your statement.${pairTail}`);
        }
      }
    }
  }
  if (!txns.length && read === 0 && !pending.length) fail('NO_ROWS', 'We found the column headers but no rows with a readable date under them. Check that the file is not empty and that the dates are real dates.');
  if (pending.length) {
    const items = pending.slice(0, 10).map((p) => `${p.date} ${p.cents === null ? '(no amount)' : money2(p.cents)}${p.description ? ` (${p.description})` : ''}`).join('; ');
    warnings.push(`Left out ${pending.length} pending transaction(s) that the bank had not booked yet when this file was exported: ${items}${pending.length > 10 ? '; and more' : ''}. They come again as booked transactions in a later export, so convert them from that one.`);
  }
  // Booked rows equal to an earlier booked row in every cell are all kept
  // (two identical payments on one day can be real), and named (dup-rows
  // review 2026-11-26, section 5). Rows that differ in any cell (a balance,
  // a time, a reference) are not copies. With no balance column the file
  // cannot show whether a copy is real; when the copies repeat an earlier
  // run of 3 or more rows in the same order, or the header row repeats too,
  // meta.copiesUnproven tells the pay gate (site/static/pass.js).
  {
    const booked = data.filter((row) => bookedRow.has(row));
    const first = new Map();
    const firstOf = booked.map((row, i) => { const k = lineKey(row); if (!first.has(k)) first.set(k, i); return first.get(k); });
    const copies = booked.map((row, i) => i).filter((i) => firstOf[i] < i);
    if (copies.length) {
      const c0 = booked[copies[0]];
      const no = c0._rowNo || rows.indexOf(c0) + 1;
      const show = c0.map((v) => String(v).trim()).filter(Boolean).join(', ');
      warnings.push(copies.length === 1
        ? `Row ${no} (${show}) is an exact copy of an earlier row in every column. Both were kept, because two identical payments on one day can be real. If part of an export was pasted in twice, delete the copy and convert again.`
        : `${copies.length} rows are exact copies of earlier rows in every column (the first is row ${no}: ${show}). They were all kept, because two identical payments on one day can be real. If part of an export was pasted in twice, delete the copies and convert again.`);
      const isCopy = new Set(copies);
      const run = copies.some((i) => isCopy.has(i + 1) && isCopy.has(i + 2) && firstOf[i + 1] === firstOf[i] + 1 && firstOf[i + 2] === firstOf[i] + 2);
      const ctxMeta = options._ctx && options._ctx.meta;
      const moneyCols = [m.amount, m.debit, m.credit, m.credit2, m.date, m.fee];
      const hasBalance = m.balance >= 0 || m.provenBal >= 0 || header.some((x, i) => !moneyCols.includes(i) && balanceLike(x));
      if (ctxMeta && !hasBalance && (run || ctxMeta.headerRepeats > 0)) ctxMeta.copiesUnproven = true;
    }
    // "Total" lines left out by the sum rule above still count as copies for
    // the gate flag, exactly as when they were booked, so leaving them out
    // never makes a free file charged. They are not named in the copy note.
    const ctxMeta = options._ctx && options._ctx.meta;
    if (totalRows.size && ctxMeta && noBalanceCol && !ctxMeta.copiesUnproven) {
      const all = data.filter((row) => bookedRow.has(row) || totalRows.has(row));
      const first = new Map();
      const firstOf = all.map((row, i) => { const k = lineKey(row); if (!first.has(k)) first.set(k, i); return first.get(k); });
      const copies = all.map((row, i) => i).filter((i) => firstOf[i] < i);
      const isCopy = new Set(copies);
      const run = copies.some((i) => isCopy.has(i + 1) && isCopy.has(i + 2) && firstOf[i + 1] === firstOf[i] + 1 && firstOf[i + 2] === firstOf[i] + 2);
      if (copies.length && (run || ctxMeta.headerRepeats > 0)) ctxMeta.copiesUnproven = true;
    }
  }
  if (summaryRows.length) warnings.push(`Left out ${summaryRows.length} line(s) that hold only a balance or a total: ${summaryRows.slice(0, 5).join('; ')}${summaryRows.length > 5 ? '; and more' : ''}.`);
  if (pendingDescKept.length) warnings.push(`${pendingDescKept.length} row(s) have a description that starts with "Pending" (${pendingDescKept.slice(0, 5).join('; ')}${pendingDescKept.length > 5 ? '; and more' : ''}). Nothing else in the file shows they are not booked yet, so they were converted. If any of them is still pending at the bank, delete it from the file and convert again.`);
  if (notBooked.length) {
    const states = [...new Set(notBooked.map((p) => p.state))].join(', ');
    const items = notBooked.slice(0, 10).map((p) => `${p.date} ${p.cents === null ? '(no amount)' : money2(p.cents)} (${p.state})`).join('; ');
    warnings.push(`Left out ${notBooked.length} row(s) with the state ${states}: they never changed the balance. ${items}${notBooked.length > 10 ? '; and more' : ''}.`);
  }
  if (statusKnown && statusUnknown.size) {
    const n = [...statusUnknown.values()].reduce((a, v) => a + v.length, 0);
    const rowsWere = n === 1 ? 'That row was converted as a booked transaction; if it is not booked yet, delete it from the file and convert again.' : `Those ${n} rows were converted as booked transactions; if any is not booked yet, delete it from the file and convert again.`;
    const unknownList = [...statusUnknown].slice(0, 5).map(([v, list]) => `"${v}" (${list.slice(0, 3).map(label).join('; ')}${list.length > 3 ? '; and more' : ''})`).join(', ');
    warnings.push(`The "${String(header[m.status]).trim()}" column has values we do not recognise as booked or pending: ${unknownList}. ${rowsWere}`);
  }
  if (blankCurrency.length) warnings.push(`${blankCurrency.length} row(s) have no currency in the "${String(header[m.currency]).trim()}" column, and the file holds several currencies; they were given ${colMain}, the most common one: ${blankCurrency.slice(0, 5).join('; ')}${blankCurrency.length > 5 ? '; and more' : ''}. Check them.`);
  if (noAmount.length) warnings.push(`Left out ${noAmount.length} row(s) with no amount in any money column: ${noAmount.slice(0, 5).join('; ')}${noAmount.length > 5 ? '; and more' : ''}. Check them against your statement.`);
  if (zero) warnings.push(`Left out ${zero} row(s) with an amount of 0.00, because they do not change the balance.`);
  if (trailing > 0 && trailing <= 5) warnings.push(`Ignored ${trailing} line(s) without a date (usually totals or balance lines at the end).`);
  else if (trailing > 5) warnings.push(`Ignored ${trailing} lines without a readable date. If that is more than the footer, the date column may be wrong.`);
  if (options.invertSign && fixedRows) warnings.push(`${fixedRows} row(s) take their direction from the "${String(header[m.drcr]).trim()}" column (debit or credit), so Flip does not change them; it only flips the rows without a debit or credit mark.`);
  // Currency notes.
  if (curSource === 'default') {
    const signals = [];
    // Only when the file writes a decimal comma itself (round 4, N5): a
    // separator that was only chosen, or number cells of a sheet written
    // with it, say nothing about the bank's country.
    const commaWritten = options.sheetText === true ? options.sheetCommaText === true : data.some((row) => amountCols.some((i) => /\d,\d/.test(cell(row, i))));
    if (decimal === ',' && commaWritten) signals.push('decimal commas');
    // Only dates the file writes day first count (ISO dates, such as the
    // date cells of an Excel file, say nothing about the bank's country).
    if (sn.order === 'dmy' && sn.numeric) signals.push('day-first dates');
    const iban = /\b[A-Z]{2}\d{2} ?[A-Z0-9]{4}(?: ?[A-Z0-9]{4}){2,7}/;
    if (rows.slice(0, Math.min(rows.length, h + 60)).some((row) => row.some((v) => iban.test(String(v))))) signals.push('IBAN account numbers');
    if (signals.length) warnings.push(`This file does not say which currency it is in, so it is labelled US dollars (USD). Its ${signals.join(', ')} suggest a bank outside the US: if this account is not in US dollars, choose its currency under "Currency" and convert again.`);
  }
  if (named && DAY_FIRST.has(named) && sn.order === 'mdy' && options._ctx && options._ctx.meta.dateOrderAssumed) {
    warnings.push(`This file is in ${named}, and banks that use ${named} usually write dates day first. If these dates are day/month/year, choose that order and convert again.`);
  }
  // One own-account number for every row: it becomes the account id in bank
  // files, like a statement's. Several (or a blank) mean no account id.
  // Only a value with at least 4 digits is an account number (masked numbers
  // and IBANs included); a name or category such as "Checking" is not.
  // Several accounts in one file (an "Account" column with two or more
  // values): one import file holds one account, so the file is converted
  // one account at a time, like a statement with several accounts.
  let kept = txns;
  let acctList = null, acctChosen = null;
  const namedAccts = [...accounts].filter(Boolean);
  if (namedAccts.length >= 2) {
    const groups = new Map();
    for (const t of txns) { const k = t.account || '(none)'; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(t); }
    const curOf = (list) => { const c = new Map(); for (const t of list) c.set(t.currency, (c.get(t.currency) || 0) + 1); return [...c].sort((a, b) => b[1] - a[1])[0][0]; };
    acctList = [...groups].map(([k, list]) => ({ account: k, currency: curOf(list), transactions: list.length }));
    const compact = (v) => String(v || '').replace(/\s+/g, '').toUpperCase();
    if (options.account !== undefined && options.account !== null && options.account !== '') {
      if (typeof options.account !== 'string') fail('BAD_OPTION', 'The account option must be text, such as an account number.');
      const want = compact(options.account);
      const exact = options.account.trim();
      const hit = acctList.find((a) => `${a.account} ${a.currency}` === exact || a.account === exact) || acctList.find((a) => compact(a.account + a.currency) === want || compact(a.account) === want);
      if (!hit) fail('BAD_OPTION', `This file has no account "${options.account}". It holds: ${acctList.map((a) => a.account).join(', ')}.`, { accounts: acctList });
      acctChosen = hit;
    } else acctChosen = acctList.reduce((best, a) => (a.transactions > best.transactions ? a : best), acctList[0]);
    kept = groups.get(acctChosen.account);
    const others = acctList.filter((a) => a !== acctChosen);
    const acctText = acctList.map((a) => `${a.account} (${a.transactions} transaction(s))`).join(', ');
    const otherName = others.length === 1 ? others[0].account : 'another account';
    const theirs = others.length === 1 ? 'its' : 'their';
    warnings.push(`This file holds ${acctList.length} accounts in its "${String(header[m.ownAccount]).trim()}" column: ${acctText}. An import file holds one account, so this download holds ${acctChosen.account} only. Choose ${otherName} under "Account" and convert again to get ${theirs} transactions.`);
  }
  const keptAccts = new Set(kept.map((t) => t.account || ''));
  const onlyAcct = keptAccts.size === 1 ? [...keptAccts][0] : '';
  // When the file holds several accounts, the chosen one keeps its value
  // (a number or a name such as "Savings") as its account id, so two
  // accounts from one file never share an id (review phase 2, note).
  if (!acctList && (!onlyAcct || onlyAcct === '(none)' || (onlyAcct.match(/\d/g) || []).length < 4)) for (const t of kept) delete t.account;
  if (acctList && onlyAcct === '(none)') for (const t of kept) delete t.account;
  const desc = kept.length > 1 && kept[0].date > kept[kept.length - 1].date;
  const sorted = sortByDate(desc ? kept.reverse() : kept);
  const mappingUsed = {};
  for (const k of ['date', 'description', 'amount', 'debit', 'credit', 'id', 'drcr', 'ownAccount', 'balance', 'counterparty', 'payer', 'payee', 'status', 'fee', 'currency']) if (m[k] >= 0) mappingUsed[k] = String(header[m[k]]).trim();
  const meta = finishMeta(sorted, read, skipped, { mapping: mappingUsed, dateOrder: sn.order, timeZone: 'as exported', currencySource: curSource });
  if (r.headerless) meta.headerless = true;
  if (pending.length) meta.pendingLeftOut = pending.length;
  if (acctList) { meta.accounts = acctList; meta.account = acctChosen.account; }
  return { transactions: sorted, warnings, meta };
}
