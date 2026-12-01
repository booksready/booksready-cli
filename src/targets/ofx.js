// OFX 1.0.2 SGML writer used for three targets:
//  qbo: QuickBooks Web Connect (.qbo), with INTU.BID
//  qfx: Quicken Web Connect (.qfx), with INTU.BID
//  ofx: generic OFX 1.0.2 (.ofx), no Intuit extensions
// Rules applied (see FORMATS.md): 9-line header + blank line, CRLF, ASCII
// only, & < > escaped, NAME <= 32, MEMO <= 255, ACCTID <= 22, FITID
// deterministic and <= 32, DTPOSTED at noon, CREDIT/DEBIT by sign, credit
// cards in CREDITCARDMSGSRSV1/CCSTMTRS/CCACCTFROM, LEDGERBAL always present.
import { fail } from '../errors.js';
import { formatCents, toCents, parseMoney } from '../money.js';
import { addDays } from '../dates.js';
import { fnv1a64 } from '../hash.js';
import { noteSplit, validateTxns, selectCurrency, toLines, asciiText, truncate, dateRange, sumCents, slug, checkAmountDigits } from './common.js';

const ACCT_TYPES = { checking: 'CHECKING', savings: 'SAVINGS', moneymrkt: 'MONEYMRKT', moneymarket: 'MONEYMRKT', creditline: 'CREDITLINE', creditcard: 'CREDITCARD', credit: 'CREDITCARD', cc: 'CREDITCARD' };

export const QBO_ONLINE_MAX_ROWS = 1000;
// Intuit: "Your upload file must be in English and 350 KB or less", with KB
// not defined. The strict reading (350,000 bytes) is used, so a part never
// lands between 350,000 and 358,400 bytes (FORMATS.md, Part 3, QBO split threshold).
export const QBO_ONLINE_MAX_BYTES = 350000;

function esc(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function clean(s, n) {
  const v = truncate(asciiText(s), n);
  return esc(v);
}

function dt(iso, time = '120000') {
  return iso.replace(/-/g, '') + time;
}

function header() {
  return [
    'OFXHEADER:100', 'DATA:OFXSGML', 'VERSION:102', 'SECURITY:NONE', 'ENCODING:USASCII', 'CHARSET:1252',
    'COMPRESSION:NONE', 'OLDFILEUID:NONE', 'NEWFILEUID:NONE', '', '',
  ].join('\r\n');
}

// Serialize a nested [tag, value|children] tree. Leaf elements get end tags
// when closeLeaves is true (allowed by OFX 1.0.2 and safest for strict
// non-Intuit parsers); aggregates always get end tags.
function render(node, closeLeaves, out, depth = 0) {
  const [tag, val] = node;
  const ind = '';
  void depth;
  if (Array.isArray(val)) {
    out.push(`${ind}<${tag}>`);
    for (const child of val) if (child) render(child, closeLeaves, out, depth + 1);
    out.push(`${ind}</${tag}>`);
  } else {
    out.push(closeLeaves ? `${ind}<${tag}>${val}</${tag}>` : `${ind}<${tag}>${val}`);
  }
}

export function accountKind(options) {
  const k = String(options.accountType || 'checking').toLowerCase().replace(/[^a-z]/g, '');
  const v = ACCT_TYPES[k];
  if (!v) fail('BAD_OPTION', `Unknown account type "${options.accountType}". Use checking, savings, moneymrkt, creditline or creditcard.`);
  return v;
}

function buildStatementBlock(lines, opts) {
  const { kind, currency, acctId, bankId, from, to, balanceCents, trnuid } = opts;
  const trns = lines.map((l) => {
    // A name that folds to nothing (all CJK, for example) falls back to the
    // memo, so any ASCII left in the line still names it.
    const name = clean(l.name || '', 32) || clean(l.memo || '', 32) || 'Transaction';
    const memo = clean(l.memo, 255);
    const children = [
      ['TRNTYPE', l.cents >= 0 ? 'CREDIT' : 'DEBIT'],
      ['DTPOSTED', dt(l.date)],
      ['TRNAMT', formatCents(l.cents)],
      ['FITID', l.fitid],
      ['NAME', name],
    ];
    if (memo && memo !== name) children.push(['MEMO', memo]);
    return ['STMTTRN', children];
  });
  const tranList = ['BANKTRANLIST', [['DTSTART', dt(from, '000000')], ['DTEND', dt(to, '235959')], ...trns]];
  const ledger = ['LEDGERBAL', [['BALAMT', formatCents(balanceCents)], ['DTASOF', dt(to, '235959')]]];
  const status = ['STATUS', [['CODE', '0'], ['SEVERITY', 'INFO']]];
  if (kind === 'CREDITCARD') {
    return ['CREDITCARDMSGSRSV1', [['CCSTMTTRNRS', [['TRNUID', trnuid], status, ['CCSTMTRS', [
      ['CURDEF', currency], ['CCACCTFROM', [['ACCTID', acctId]]], tranList, ledger,
    ]]]]]];
  }
  return ['BANKMSGSRSV1', [['STMTTRNRS', [['TRNUID', trnuid], status, ['STMTRS', [
    ['CURDEF', currency], ['BANKACCTFROM', [['BANKID', bankId], ['ACCTID', acctId], ['ACCTTYPE', kind]]], tranList, ledger,
  ]]]]]];
}

export function renderOfx(lines, cfg) {
  const { from, to } = dateRange(lines);
  const balanceCents = cfg.ledgerBalanceCents !== null && cfg.ledgerBalanceCents !== undefined ? cfg.ledgerBalanceCents : sumCents(lines);
  const sonrs = [
    ['STATUS', [['CODE', '0'], ['SEVERITY', 'INFO']]],
    ['DTSERVER', dt(addDays(to, 0), '120000')],
    ['LANGUAGE', 'ENG'],
    ['FI', [['ORG', cfg.org], ['FID', cfg.fid]]],
  ];
  if (cfg.intuBid) sonrs.push(['INTU.BID', cfg.intuBid]);
  const tree = ['OFX', [
    ['SIGNONMSGSRSV1', [['SONRS', sonrs]]],
    buildStatementBlock(lines, { kind: cfg.kind, currency: cfg.currency, acctId: cfg.acctId, bankId: cfg.bankId, from, to, balanceCents, trnuid: cfg.trnuid }),
  ]];
  const out = [];
  render(tree, cfg.closeLeaves, out);
  return header() + out.join('\r\n') + '\r\n';
}

const PROFILES = {
  qbo: { ext: 'qbo', mime: 'application/vnd.intu.qbo', intuit: true, product: 'QuickBooks' },
  qfx: { ext: 'qfx', mime: 'application/vnd.intu.qfx', intuit: true, product: 'Quicken' },
  ofx: { ext: 'ofx', mime: 'application/x-ofx', intuit: false, product: 'OFX' },
};

// Default ACCTID for a bank statement account: the account number in upper
// case (letters and digits only) followed by the currency, always, so the
// same account gets the same id in every file whether or not that file also
// shows the account in another currency, and the EUR and USD parts of one
// account never share a register. When that is longer than the 22
// characters OFX allows: the last 12 characters of the account number (the
// part people recognise), 7 hex digits of a hash of the full number, and the
// currency, so two long numbers that share their last characters still get
// different ids.
export function statementAcctId(account, currency) {
  const a = asciiText(account).toUpperCase().replace(/[^A-Z0-9]/g, '') || 'ACCOUNT';
  const c = String(currency || '').toUpperCase();
  if (a.length + c.length <= 22) return a + c;
  return a.slice(-12) + fnv1a64(a).slice(0, 7).toUpperCase() + c;
}

export const ACCOUNT_ID_NOTE = 'No account number was given, so every file of this kind (same source, currency and account type) carries the same account id, and QuickBooks Desktop and Quicken file them all into one account. If you import more than one account of this kind, enter each account\'s last 4 digits or a nickname under "Account number" so each goes to its own account.';
// The statement balance (LEDGERBAL) is required: QuickBooks Online refuses a
// Web Connect file without it ("The uploaded file isn't a valid Web Connect
// file.", bank and card, AVAILBAL alone also refused; test 2026-11-19). On
// every upload QuickBooks Online posts "Opening Balance from Bank" = LEDGERBAL
// minus the net of all transactions in that account. When the source has no
// balance the file carries the total of its own rows, which is right for the
// first file in an empty account and wrong for every later one
//.
const NO_BALANCE_START = 'No ending balance was entered, so the balance in this file is the total of its transactions. It is not your bank balance.';
const ENTER_BALANCE = 'To avoid it, enter the ending balance from your statement under "Ending balance on the statement" and convert again.';
// Delete and Edit were both used in the 2026-11-21 test (R4 SE1, R4 BF1,
// R4 BF2). After a delete, the next upload posted a new entry from that
// file's balance.
const FIX_ENTRY = 'To fix a wrong entry, open the account register in QuickBooks Online and click the "Opening Balance from Bank" row. You can delete it or edit the amount. If you delete it before you accept any transactions, the next upload can post a new entry from that file\'s balance.';
// The rule as observed 2026-11-19 and 2026-11-21: the entry is posted only
// while the account's register is empty (no earlier entry, no accepted
// transaction). Later balances change only the Bank figure on the card.
const QBO_RULE = 'QuickBooks Online compares the balance in a file with all transactions in the account you upload into, including the ones in the file. In our tests, if they differ and the account has no accepted transactions and no "Opening Balance from Bank" entry yet, it posts the difference as that entry by itself, against Opening Balance Equity. Later files do not post another one or change it.';
export const BALANCE_NOTES = {
  qbo: `${NO_BALANCE_START} ${QBO_RULE} For the first file in an empty account they match, so no entry is posted. For a later file in the same account they differ. If the account still has no accepted transactions and no such entry, QuickBooks Online posts one wrong entry, minus the total of the earlier files. ${ENTER_BALANCE} ${FIX_ENTRY}`,
  qfx: `${NO_BALANCE_START} Enter the ending balance from your statement under "Ending balance on the statement" to write the real one. If you upload this file to QuickBooks Online, it can post an "Opening Balance from Bank" entry from this balance (tested with .qbo files). How Quicken uses it was not tested.`,
  ofx: `${NO_BALANCE_START} Enter the ending balance from your statement under "Ending balance on the statement" to write the real one. If you upload this file to QuickBooks Online, it can post an "Opening Balance from Bank" entry from this balance (tested with .qbo files). How Xero, Wave and other programs use it was not tested.`,
};
export function balanceFromRowsNote(targetId) {
  return BALANCE_NOTES[targetId] || BALANCE_NOTES.ofx;
}
export const BALANCE_TYPED_QBO = `${QBO_RULE} If this is the oldest file for the account and it goes in first, that entry is your real opening balance. Upload your files oldest first.`;
export const BALANCE_STATEMENT_QBO = `${QBO_RULE} If this is the oldest statement for the account and it goes in first, that entry is your real opening balance. Upload your statements oldest first.`;
// Backfill (checker D1), tested 2026-11-21 (R4 BF1, R4 BF2): an older file
// added after the entry leaves the entry as it was, so the books are off by
// that file's total. Deleting the entry and uploading the newest file again
// gave the right entry (R4 BF1; R4 VBF on the second try, QuickBooks once
// ignored the upload's balance); so did editing the amount (R4 BF2).
export const BACKFILL_QBO = 'Adding a file older than the transactions already in the account does not change that entry, so the books end up off by the older file\'s total. To fix it, edit the "Opening Balance from Bank" amount in the register to the balance before the oldest file. If you have not accepted any transactions in that account yet, you can instead delete the entry and upload the newest file again with its ending balance. Then check the register. In our test QuickBooks Online once took no notice of such an upload, and the same upload again worked. In our test the entry kept the date of the newer file, so the register showed the older months before it.';
export const BALANCE_TYPED_CARD = 'For a card or credit line, the amount you owe is written as a negative balance in the file. In our QuickBooks Online test a card file written this way was read as an amount owed.';
export const CREDITLINE_UNTESTED = 'A credit line file was not tested.';
export const balanceTypedNote = (formatted, currency) => `This file states the ending balance you entered: ${formatted} ${currency}.`;
export const statementBalanceNote = (formatted, currency) => `This file carries the statement's own ending balance: ${formatted} ${currency}.`;
export const cardCreditNote = (formatted, currency) => `You entered a negative balance for a card, so it was written as a credit balance of ${formatted} ${currency} (the card owes you). If you owe that amount, enter it without the minus sign.`;
export const SPLIT_RUNNING_TOTAL = 'The parts carry a running total, so uploaded in order into one account they count as one file. Upload them in order, part 1 first.';
// Tested 2026-11-21 (R4 SPB): parts 2, 1, 3 left the entry from part 2.
export const SPLIT_ORDER_QBO = 'Upload the parts in order, part 1 first. In our test, parts uploaded out of order left a wrong "Opening Balance from Bank" entry that the later parts did not correct.';
// Tested 2026-11-21 (R4 SPC): a 2,600-row, 434 KB file was refused.
export const SPLIT_ONE_OR_OTHER = 'Upload either the parts or the full file into one account. Do not upload both. In our test QuickBooks Online refused a full file over its limit with "The uploaded file is too large."';
export const leftOutCurrencyNote = (currency, targetId) => `Rows in another currency were left out of this file. The ending balance you entered must be the balance of the ${currency} account alone.${targetId === 'qbo' ? ' Otherwise QuickBooks Online can count the difference inside the "Opening Balance from Bank" entry.' : ''}`;

export const ACCOUNT_ID_UNUSABLE ='The account number or nickname you entered could not be used, because it has no letters or digits, so the default account id was written. Use letters and digits only.';

// Default ACCTID for a file without an account number: "BI" and 10 hex digits
// of a hash of the source id and currency (the id every earlier version
// wrote, so existing QuickBooks and Quicken links keep working), plus the
// account type when it is not checking, so a card and a bank account from
// one source never share an id. It is stable: one account's monthly files
// keep one id. Two accounts of the same kind need accountId (FORMATS.md,
// Part 3, ACCTID).
export function defaultAcctId(sourceId, currency, kind) {
  const key = kind && kind !== 'CHECKING' ? `${sourceId || ''}|${currency}|${kind}` : `${sourceId || ''}|${currency}`;
  return 'BI' + fnv1a64(key).slice(0, 10).toUpperCase();
}

// accountId as typed: letters, digits and "-" are kept. A value longer than
// the 22 characters OFX allows keeps its end when it is an account number
// (digits) and its start when it is a nickname.
// Since 2026-11-18 (checker D9): case is ignored ("amex" and "Amex" are one
// account), a currency other than USD is added ("1234EUR"), so one typed
// value never joins a USD and a EUR account, and a long nickname keeps its
// start plus a short hash of the whole value, so two nicknames that differ
// only after 22 characters stay two accounts.
export function cleanAccountId(v, currency = 'USD') {
  const a = asciiText(v).replace(/[^A-Za-z0-9-]/g, '').toUpperCase();
  if (!a) return { id: '', cut: false };
  const cur = currency && String(currency).toUpperCase() !== 'USD' ? String(currency).toUpperCase().replace(/[^A-Z]/g, '').slice(0, 3) : '';
  const room = 22 - cur.length;
  if (a.length <= room) return { id: a + cur, cut: false };
  if (/^[0-9-]+$/.test(a)) return { id: a.slice(-room) + cur, cut: true };
  return { id: a.slice(0, room - 7) + fnv1a64(a).slice(0, 7).toUpperCase() + cur, cut: true };
}

// A CR or DR suffix after a digit, a space, a bracket or a dot (checker D5:
// "1234.56 SCR" is a Seychelles rupee amount, not a credit).
const DRCR_SUFFIX = /(?:^|[\d\s\u00a0\u202f).])(CR|DR)\.?\s*$/i;
// Forms parseMoney would read but a typed balance must not (checker D4, D8):
// two sign markers ("-1234.56 DR", "(1234.56) DR", "--5", "+-5"), a space
// inside the digits that is not a thousands group ("1 23"), and a currency
// code other than the file's ("1234.56 EUR" in a USD file).
function checkTypedForm(raw, currency) {
  const s = raw.trim();
  const minus = (s.match(/[-\u2212]/g) || []).length;
  const plus = (s.match(/\+/g) || []).length;
  const brackets = /\(.*\)/.test(s) ? 1 : 0;
  const suffix = DRCR_SUFFIX.test(s) ? 1 : 0;
  if (minus > 1 || plus > 1 || minus + plus + brackets + suffix > 1) {
    fail('BAD_OPTION', `The ending balance "${raw}" has more than one sign (a minus, a plus, brackets, CR or DR). Use one, such as -1234.56 or 1234.56 DR.`);
  }
  // Every three-letter code, and the symbols that name one currency
  // (review R1 2026-11-21: "1234.56 €" in a USD file was accepted). "$",
  // "kr" and "¥" stand for several currencies, so "$" and "kr" are not
  // checked and "¥" must be JPY or CNY.
  const cur = String(currency).toUpperCase();
  const codes = [...s.matchAll(/(?:^|[^A-Za-z])([A-Z]{3})(?![A-Za-z])/g)].map((m) => m[1]);
  for (const [sym, ok] of [['\u20ac', ['EUR']], ['\u00a3', ['GBP']], ['\u00a5', ['JPY', 'CNY']], ['\u20b9', ['INR']], ['\u20a9', ['KRW']], ['\u20a6', ['NGN']], ['\u20b1', ['PHP']], ['\u20ab', ['VND']], ['\u20aa', ['ILS']], ['\u20ba', ['TRY']], ['\u20b4', ['UAH']], ['\u20bd', ['RUB']]]) {
    if (s.includes(sym) && !ok.includes(cur)) codes.push(ok[0]);
  }
  const other = codes.find((c) => c !== cur);
  if (other) {
    fail('BAD_OPTION', `The ending balance "${raw}" is in ${other}, and this file is in ${currency}. Enter the balance of the ${currency} account.`);
  }
  const core = s.replace(/(?:^|[^A-Za-z])[A-Z]{3}(?![A-Za-z])/g, ' ').replace(DRCR_SUFFIX, ' ').replace(/[^\d.,\s\u00a0\u202f]/g, ' ').trim();
  if (/\d[\s\u00a0\u202f]+\d/.test(core) && !/^\d{1,3}(?:[\s\u00a0\u202f]\d{3})+(?:\.\d{0,2})?$/.test(core)) {
    fail('BAD_OPTION', `The ending balance "${raw}" has a space we cannot read. Type it with a dot and two decimals, such as 1234.56 or 1,234.56.`);
  }
}

export function writeOfx(targetId, transactions, options = {}) {
  const p = PROFILES[targetId];
  const warnings = [];
  transactions = validateTxns(transactions);
  const { currency, kept } = selectCurrency(transactions, options, warnings);
  const droppedOtherCurrency = transactions.length - kept.length;
  const kind = accountKind(options);
  const lines = toLines(kept, options);
  noteSplit(options, warnings);
  checkAmountDigits(lines);
  let intuBid = null;
  if (!p.intuit && options.intuBid !== undefined) warnings.push('The intuBid option only applies to QBO and QFX files and was ignored for this OFX file.');
  if (p.intuit) {
    if (options.intuBid !== undefined && typeof options.intuBid !== 'string' && typeof options.intuBid !== 'number') fail('BAD_OPTION', 'The intuBid option must be a number such as 3000.');
    intuBid = String(options.intuBid || (currency === 'CAD' ? '2' : '3000'));
    if (!/^\d{1,5}$/.test(intuBid)) fail('BAD_OPTION', `INTU.BID must be a number of up to 5 digits from Intuit's bank list, got "${intuBid}".`);
    if (currency !== 'USD' && !(currency === 'CAD' && intuBid === '2')) {
      warnings.push(`${p.product} US editions only accept US dollar Web Connect files, and this file is in ${currency}. QuickBooks Canada accepts CAD or USD with bank id 2. For other currencies use the Xero CSV or generic OFX instead.`);
    }
  }
  const bankName = asciiText(options.bankName || (p.intuit ? 'Books Import' : 'Books Import'));
  const org = esc(truncate(bankName, 32)) || 'Books Import';
  const fid = p.intuit ? intuBid : String(options.fid || '1001');
  if (options.accountId !== undefined && options.accountId !== null && typeof options.accountId !== 'string' && typeof options.accountId !== 'number') fail('BAD_OPTION', 'The accountId option must be text.');
  if (options.bankName !== undefined && options.bankName !== null && typeof options.bankName !== 'string') fail('BAD_OPTION', 'The bankName option must be text.');
  // Bank statements (MT940, camt.053), and bank CSVs with one own-account
  // number column, carry the account number on every transaction; it
  // becomes the default ACCTID so two accounts never share one register.
  // Other sources get the stable default (FORMATS.md, Part 3, ACCTID).
  const stmtAcct = kept.length && typeof kept[0].account === 'string' && kept[0].account && kept.every((t) => t.account === kept[0].account) ? statementAcctId(kept[0].account, currency) : '';
  const given = options.accountId !== undefined && options.accountId !== null && String(options.accountId).trim() !== '';
  const typed = given ? cleanAccountId(options.accountId, currency) : { id: '', cut: false };
  if (given && !typed.id) warnings.push(ACCOUNT_ID_UNUSABLE);
  if (typed.cut) warnings.push(`The account number or nickname is longer than OFX allows, so the file carries the account id ${typed.id}. Use the same value every time for this account.`);
  const acctId = typed.id || stmtAcct || defaultAcctId(options.sourceId, currency, kind);
  if (!typed.id && !stmtAcct && !given) warnings.push(ACCOUNT_ID_NOTE);
  const bankId = String(options.routingNumber || options.bankId || '000000000').replace(/\D/g, '').slice(0, 9) || '000000000';
  // ledgerBalance: the balance exactly as the file states it (a bank
  // statement's own closing balance; negative = owed on a card).
  // endingBalance: the balance the user reads on the statement. For a card
  // or credit line a positive number is what is owed, so it is written
  // negative (the card convention of this writer: purchases are negative,
  // the 2026-11-19 QuickBooks Online test showed an owed balance as -78.40
  // with no entry). A statement's own balance wins over a typed one.
  const isCard = kind === 'CREDITCARD' || kind === 'CREDITLINE';
  const readBalance = (lb) => {
    const c = typeof lb === 'number' ? toCents(lb) : typeof lb === 'string' ? parseMoney(lb) : NaN;
    if (c === null || Number.isNaN(c) || !Number.isFinite(c) || Math.abs(c) > 99999999999) {
      fail('BAD_OPTION', `The ending balance "${String(lb)}" is not a number we can read. Use a plain number such as 1234.56.`);
    }
    return c;
  };
  const has = (v) => v !== undefined && v !== null && String(v).trim() !== '';
  // A source's own closing balance (Venmo, Wise: meta.reconciled), passed by
  // the site as sourceBalance { opening, closing }. It is used only when the
  // opening balance plus the rows actually written equals the closing
  // balance, so a row left out (another currency, skipped) or a balance of
  // another currency never reaches the file, and only for bank account
  // types, since a payment app balance is money held (checker D3).
  const sb = options.sourceBalance;
  let sourceCents = null;
  if (sb && typeof sb === 'object' && !isCard && typeof sb.opening === 'number' && typeof sb.closing === 'number' && Number.isFinite(sb.opening) && Number.isFinite(sb.closing)) {
    const o = toCents(sb.opening), c = toCents(sb.closing);
    if (o + sumCents(lines) === c && Math.abs(c) <= 99999999999) sourceCents = c;
  }
  let ledgerBalanceCents = null;
  let balanceFrom = 'rows';
  let typedCardCredit = false;
  if (has(options.ledgerBalance) || sourceCents !== null) {
    ledgerBalanceCents = has(options.ledgerBalance) ? readBalance(options.ledgerBalance) : sourceCents;
    balanceFrom = 'statement';
    if (has(options.endingBalance)) warnings.push('This file states its own ending balance, so that balance was written and the ending balance you entered was not used.');
  } else if (has(options.endingBalance)) {
    // "1.234" is a thousand in much of Europe and 1.23 to parseMoney, so a
    // typed balance with more than two decimals is refused, not guessed.
    // The check runs on the digits and separators alone, so "(1.234)",
    // "1.234-" or "1.234 EUR" cannot hide the three decimals (review F1).
    if (typeof options.endingBalance === 'string' && /[.,]\d{3,}$/.test(options.endingBalance.replace(/[^\d.,]/g, ''))) {
      fail('BAD_OPTION', `The ending balance "${options.endingBalance}" has more than two decimals or a thousands separator we cannot be sure of. Type it with a dot and two decimals, such as 1234.56 or 1,234.56.`);
    }
    if (typeof options.endingBalance === 'string') checkTypedForm(options.endingBalance, currency);
    const typed = readBalance(options.endingBalance);
    // Card: a bare number is owed (written negative). A CR suffix is a
    // credit balance (positive) and DR is owed (negative), whatever sign
    // parseMoney gave them (review F2). The suffix must follow a digit, a
    // space, a bracket or a dot, so a currency code such as SCR is not read
    // as CR (checker D5).
    const suffix = typeof options.endingBalance === 'string' ? (DRCR_SUFFIX.exec(options.endingBalance.trim()) || [])[1] : undefined;
    if (!isCard) ledgerBalanceCents = typed;
    else if (suffix && /^cr$/i.test(suffix)) ledgerBalanceCents = Math.abs(typed);
    else if (suffix) ledgerBalanceCents = typed === 0 ? 0 : -Math.abs(typed);
    else ledgerBalanceCents = typed === 0 ? 0 : -typed;
    typedCardCredit = isCard && !suffix && typed < 0;
    balanceFrom = 'typed';
  }
  const closeLeaves = options.closeLeafTags !== undefined ? !!options.closeLeafTags : true;
  const trnuid = '1';
  const cfg = { kind, currency, acctId, bankId, intuBid, org, fid, ledgerBalanceCents, closeLeaves, trnuid };
  const content = renderOfx(lines, cfg);
  const { from, to } = dateRange(lines);
  const base = `${slug(options.filenameBase || options.sourceId || 'transactions')}-${from}-to-${to}`;
  const result = { filename: `${base}.${p.ext}`, mime: p.mime, content, warnings, balanceFrom };
  if (balanceFrom === 'rows') warnings.push(balanceFromRowsNote(targetId));
  if (balanceFrom === 'statement') {
    warnings.push(statementBalanceNote(formatCents(ledgerBalanceCents), currency));
    if (targetId === 'qbo') warnings.push(BALANCE_STATEMENT_QBO, BACKFILL_QBO);
  }
  if (balanceFrom === 'typed') {
    if (!isCard) warnings.push(balanceTypedNote(formatCents(ledgerBalanceCents), currency));
    else warnings.push(balanceTypedNote(`${formatCents(Math.abs(ledgerBalanceCents))}${ledgerBalanceCents < 0 ? ' owed' : ledgerBalanceCents > 0 ? ' credit balance' : ''}`, currency).replace(/ (owed|credit balance) ([A-Z]{3})\.$/, ' $2 $1.'));
    if (targetId === 'qbo') warnings.push(BALANCE_TYPED_QBO, BACKFILL_QBO);
    if (isCard) warnings.push(BALANCE_TYPED_CARD);
    if (kind === 'CREDITLINE') warnings.push(CREDITLINE_UNTESTED);
    if (typedCardCredit) warnings.push(cardCreditNote(formatCents(ledgerBalanceCents), currency));
    // Checker D6: rows of another currency are not in this file, but a
    // typed balance may include them.
    if (droppedOtherCurrency) warnings.push(leftOutCurrencyNote(currency, targetId));
  }
  if (targetId === 'qbo') {
    const bytes = new TextEncoder().encode(content).length;
    if (lines.length > QBO_ONLINE_MAX_ROWS || bytes > QBO_ONLINE_MAX_BYTES) {
      // Each part's statement balance is the running balance at its last day,
      // counted back from the full file's ending balance.
      const endBalance = ledgerBalanceCents !== null ? ledgerBalanceCents : sumCents(lines);
      const total = sumCents(lines);
      const parts = splitLines(lines, (chunk, endIdx) => {
        let after = 0;
        if (endIdx < lines.length) after = total - sumCents(lines.slice(0, endIdx));
        return renderOfx(chunk, { ...cfg, ledgerBalanceCents: endBalance - after });
      }, QBO_ONLINE_MAX_ROWS, QBO_ONLINE_MAX_BYTES);
      result.parts = parts.map((c, i) => ({ filename: `${base}-part${i + 1}of${parts.length}.${p.ext}`, content: c }));
      warnings.push(`QuickBooks Online accepts at most ${QBO_ONLINE_MAX_ROWS} transactions and 350 KB (350,000 bytes) per upload. This file has ${lines.length} transactions (${bytes.toLocaleString('en-US')} bytes), so it is also provided as ${parts.length} smaller files, split between days where possible, each ending with the running balance on its last day. QuickBooks Desktop can take the single full file.`);
      warnings.push(balanceFrom === 'rows' ? SPLIT_RUNNING_TOTAL : SPLIT_ORDER_QBO, SPLIT_ONE_OR_OTHER);
    }
  }
  return result;
}

// Split lines (sorted by date) into chunks that satisfy row and byte limits.
// A chunk boundary is moved back to the start of a day when that day would
// otherwise be split, unless the day alone is bigger than a chunk.
// renderChunk(chunk, endIndex) returns the file text for lines[start..endIndex).
export function splitLines(lines, renderChunk, maxRows, maxBytes) {
  const enc = new TextEncoder();
  const out = [];
  let start = 0;
  const dayStart = (end) => {
    if (end >= lines.length || lines[end - 1].date !== lines[end].date) return end;
    let j = end - 1;
    while (j > start && lines[j - 1].date === lines[end].date) j--;
    return j > start ? j : end;
  };
  while (start < lines.length) {
    let end = dayStart(Math.min(lines.length, start + maxRows));
    let content = renderChunk(lines.slice(start, end), end);
    while (enc.encode(content).length > maxBytes && end - start > 1) {
      end = dayStart(start + Math.max(1, Math.floor((end - start) * 0.9)));
      content = renderChunk(lines.slice(start, end), end);
    }
    out.push(content);
    start = end;
  }
  return out;
}
