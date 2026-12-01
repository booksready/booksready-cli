// ISO 20022 camt.053 bank-to-customer statement (XML). Versions
// camt.053.001.02 to .001.08 share the elements read here:
//   Document > BkToCstmrStmt > Stmt (one per account and period)
//   Stmt: Id, ElctrncSeqNb, Acct > Id > IBAN | Othr > Id, Acct > Ccy,
//     Bal (Tp > CdOrPrtry > Cd OPBD / PRCD / CLBD, Amt Ccy, CdtDbtInd, Dt),
//     Ntry (Amt Ccy, CdtDbtInd, RvslInd, Sts, BookgDt, ValDt, AcctSvcrRef,
//     NtryRef, AddtlNtryInf, NtryDtls > TxDtls (Refs, Amt or AmtDtls,
//     CdtDbtInd, RltdPties, RmtInf Ustrd / Strd, AddtlTxInf)).
// Sign: CdtDbtInd. ISO 20022 defines RvslInd as a marker on an entry whose
// CdtDbtInd already gives the direction of the reversal booking ("If the
// CreditDebitIndicator is CRDT and ReversalIndicator is Yes, the original
// operation was a debit entry"), so RvslInd never flips the sign here; the
// entry is labelled as a reversal. The balance check confirms the reading.
import { fail } from '../errors.js';
import { isValidYMD } from '../dates.js';
import { parseXmlAll, child, all, text } from '../xml.js';
import { finishStatements } from './statement.js';
import { formatCents } from '../money.js';

export function sniff(input) {
  const head = String(input).replace(/^﻿/, '').slice(0, 4000);
  if (!/^\s*(<\?xml[^>]*\?>\s*)?(<!--[\s\S]*?-->\s*)*<([A-Za-z0-9_]+:)?Document[\s>]/.test(head) && !/<([A-Za-z0-9_]+:)?BkToCstmr/.test(head)) {
    return null;
  }
  const ns = /camt\.(\d{3})\.001\.(\d{2})/.exec(head);
  if (/BkToCstmrStmt/.test(head) || (ns && ns[1] === '053')) return { kind: 'camt053', version: ns ? `camt.053.001.${ns[2]}` : 'camt.053' };
  // Version .001.01 (2006; body elements end in V01, e.g. BkToCstmrAcctRptV01) is refused by name.
  const v01 = /<([A-Za-z0-9_]+:)?BkToCstmr(AcctRpt|DbtCdtNtfctn)V01[\s>]/.exec(head);
  if (v01 || (ns && (ns[1] === '052' || ns[1] === '054') && ns[2] === '01')) {
    const k = (v01 && v01[2] === 'AcctRpt') || (!v01 && ns[1] === '052') ? '052' : '054';
    return { kind: 'camt-v01', name: `camt.${k}`, version: `camt.${k}.001.01` };
  }
  if (/BkToCstmrAcctRpt/.test(head) || (ns && ns[1] === '052')) return { kind: 'camt052', version: ns && ns[1] === '052' ? `camt.052.001.${ns[2]}` : 'camt.052' };
  if (/BkToCstmrDbtCdtNtfctn/.test(head) || (ns && ns[1] === '054')) return { kind: 'camt054', version: ns && ns[1] === '054' ? `camt.054.001.${ns[2]}` : 'camt.054' };
  const pain = /pain\.(\d{3})\.\d{3}\.\d{2}/.exec(head);
  if (pain) return { kind: 'pain', name: `pain.${pain[1]}` };
  return { kind: 'other-xml', name: ns ? `camt.${ns[1]}` : '' };
}

export function detect(input) {
  const s = sniff(input);
  if (s && s.kind === 'camt053') return { score: 0.98, reason: `Found an ISO 20022 bank statement (${s.version}).` };
  return { score: 0 };
}

export const KIND_REASON = {
  camt052: (v) => `Found an ISO 20022 account report (${v}).`,
  camt054: (v) => `Found an ISO 20022 debit or credit notification (${v}).`,
};

export function refusal(s) {
  if (!s) return null;
  if (s.kind === 'camt-v01') return `This is a ${s.name} file in version .001.01 (the 2006 version), and version .001.01 is not supported. We read versions .001.02 to .001.08. Ask your bank for a newer ${s.name} version, or download the camt.053 statement.`;
  if (s.kind === 'pain') return `This is a ${s.name} payment file (instructions sent to a bank), not a bank statement. Only camt.053 statements, camt.052 reports, camt.054 notifications and MT940 files can be converted here.`;
  if (s.kind === 'other-xml') return `This XML file is ${s.name ? `a ${s.name} message` : 'not a bank statement we know'}. Only camt.053 statements, camt.052 reports, camt.054 notifications (and MT940 text files) can be converted here.`;
  return null;
}

function day(el) {
  if (!el) return null;
  const v = text(el, 'Dt') || text(el, 'DtTm');
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v);
  return m && isValidYMD(+m[1], +m[2], +m[3]) ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

// "1234.5" -> 123450. More than two non-zero decimals: null.
function decimalCents(v) {
  const m = /^(\d{1,15})(?:\.(\d+))?$/.exec(String(v).trim());
  if (!m) return null;
  const frac = (m[2] || '').replace(/0+$/, '');
  if (frac.length > 2) return null;
  return +m[1] * 100 + +(frac.padEnd(2, '0') || '0');
}

function amountOf(el) {
  if (!el) return null;
  const cents = decimalCents(el.text);
  return { cents, currency: (el.attrs.Ccy || '').toUpperCase(), raw: el.text.trim() };
}

function sign(ind) {
  if (ind === 'CRDT') return 1;
  if (ind === 'DBIT') return -1;
  return 0;
}

const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const provided = (s) => { const v = clean(s); return !v || /^(NOTPROVIDED|NONREF|NONE)$/i.test(v) ? '' : v; };

function partyName(p) {
  return clean(text(p, 'Nm') || text(p, 'Pty', 'Nm'));
}

function partyAccount(a) {
  return clean(text(a, 'Id', 'IBAN') || text(a, 'Id', 'Othr', 'Id'));
}

function txInfo(tx, entrySign) {
  const ind = text(tx, 'CdtDbtInd');
  const s = ind ? sign(ind) : entrySign;
  const rp = child(tx, 'RltdPties');
  const theirs = s > 0 ? 'Dbtr' : 'Cdtr';
  const name = partyName(child(rp, theirs)) || partyName(child(rp, s > 0 ? 'UltmtDbtr' : 'UltmtCdtr'));
  const acct = partyAccount(child(rp, `${theirs}Acct`));
  const rmt = child(tx, 'RmtInf');
  const ustrd = all(rmt, 'Ustrd').map((u) => clean(u.text)).filter(Boolean).join(' ');
  const strdRef = all(rmt, 'Strd').map((st) => clean(text(st, 'CdtrRefInf', 'Ref'))).filter(Boolean).join(' ');
  const e2e = provided(text(tx, 'Refs', 'EndToEndId'));
  let amt = amountOf(child(tx, 'Amt'));
  if (!amt) amt = amountOf(child(tx, 'AmtDtls', 'TxAmt', 'Amt'));
  return {
    sign: s,
    amt,
    counterparty: name,
    counterpartyAccount: acct,
    description: ustrd || strdRef || clean(text(tx, 'AddtlTxInf')),
    reference: e2e || strdRef,
    id: clean(text(tx, 'Refs', 'AcctSvcrRef') || text(tx, 'Refs', 'TxId')) || e2e,
  };
}

// Paged statements: a page that ends (or starts) at a page break carries an
// interim booked balance (ITBD) there instead of CLBD (or OPBD).
function pageBalances(stmt, warnings) {
  let opening = balanceOf(stmt, ['OPBD', 'PRCD'], warnings, 'opening');
  let closing = balanceOf(stmt, ['CLBD'], warnings, 'closing');
  const itbd = all(stmt, 'Bal').filter((b) => (text(b, 'Tp', 'CdOrPrtry', 'Cd') || text(b, 'Tp', 'CdOrPrtry', 'Prtry')) === 'ITBD');
  if (itbd.length && (!opening || !closing)) {
    const read = (b) => { const a = amountOf(child(b, 'Amt')); const sg = sign(text(b, 'CdtDbtInd')); if (!a || a.cents === null || !sg) fail('BAD_FILE', 'An interim balance (ITBD) of a statement in this camt.053 file could not be read.'); return { cents: sg * a.cents, currency: a.currency, date: day(child(b, 'Dt')) || '', interim: true }; };
    if (!opening) opening = read(itbd[0]);
    if (!closing && (itbd.length > 1 || opening.interim !== true)) closing = read(itbd[itbd.length - 1]);
  }
  return { opening, closing };
}

function balanceOf(stmt, codes, warnings, label) {
  for (const code of codes) {
    for (const b of all(stmt, 'Bal')) {
      const c = text(b, 'Tp', 'CdOrPrtry', 'Cd') || text(b, 'Tp', 'CdOrPrtry', 'Prtry');
      if (c !== code) continue;
      const a = amountOf(child(b, 'Amt'));
      const sg = sign(text(b, 'CdtDbtInd'));
      if (!a || a.cents === null || !sg) fail('BAD_FILE', `The ${label} balance of a statement in this camt.053 file could not be read.`);
      return { cents: sg * a.cents, currency: a.currency, date: day(child(b, 'Dt')) || '' };
    }
  }
  void warnings;
  return null;
}

export function parse(input, options = {}, warnings = []) {
  const s = sniff(input);
  const no = refusal(s);
  if (no) fail('WRONG_SOURCE', no);
  if (s && KIND_NAME[s.kind]) fail('WRONG_SOURCE', `This is ${KIND_NAME[s.kind]}, not a camt.053 statement. Choose ${s.kind === 'camt052' ? 'camt.052' : 'camt.054'} as the file type.`);
  if (!s) fail('WRONG_SOURCE', "This doesn't look like a camt.053 bank statement (an ISO 20022 XML file starting with <Document>). In your online banking choose the camt.053 (sometimes called ISO 20022 or XML) statement download.");
  const ver = /camt\.053\.001\.(\d{2})/.exec(s.version || '');
  if (ver && (+ver[1] < 2 || +ver[1] > 8)) warnings.push(`This file uses ${s.version}. We read versions .001.02 to .001.08; this one has the same layout in the parts we use, but check the preview.`);
  // Every <Document> in the file is read: daily camt.053 files are often
  // joined into one. Anything that is not a camt.053 Document is refused.
  const docs = parseXmlAll(input);
  const bodies = docs.map((doc, i) => {
    const b = doc.name === 'Document' ? child(doc, 'BkToCstmrStmt') : null;
    if (!b) fail('WRONG_SOURCE', docs.length > 1 ? `This file joins ${docs.length} XML documents, and document ${i + 1} is not a camt.053 statement (no BkToCstmrStmt section). Upload the camt.053 files on their own.` : 'This XML file has no BkToCstmrStmt section, so it is not a camt.053 statement.');
    return b;
  });
  if (docs.length > 1) warnings.push(`This file joins ${docs.length} camt.053 documents. All of them were read.`);
  const statements = [];
  let read = 0, skipped = 0, pending = 0, splitEntries = 0, keptBatches = 0;
  for (const stmt of bodies.flatMap((b) => all(b, 'Stmt'))) {
    const acct = child(stmt, 'Acct');
    const account = partyAccount(acct) || '(no account number)';
    const { opening, closing } = pageBalances(stmt, warnings);
    const currency = (text(acct, 'Ccy') || (opening && opening.currency) || (closing && closing.currency) || '').toUpperCase();
    const number = clean(text(stmt, 'ElctrncSeqNb') || text(stmt, 'LglSeqNb') || text(stmt, 'Id'));
    const st = { account, currency, number, opening, closing, entries: [] };
    statements.push(st);
    for (const b of [opening, closing]) if (b && currency && b.currency && b.currency !== currency) warnings.push(`Statement ${number} for ${account} is in ${currency} but a balance is in ${b.currency}. Check this file with your bank.`);
    all(stmt, 'Ntry').forEach((n, idx) => {
      read++;
      const sts = (text(n, 'Sts') || text(n, 'Sts', 'Cd')).toUpperCase();
      if (sts && sts !== 'BOOK') { pending++; skipped++; return; }
      const amt = amountOf(child(n, 'Amt'));
      const sg = sign(text(n, 'CdtDbtInd'));
      const date = day(child(n, 'BookgDt')) || day(child(n, 'ValDt'));
      const valueDate = day(child(n, 'ValDt')) || undefined;
      const where = `entry ${idx + 1} of statement ${number || account}`;
      if (!amt || amt.cents === null || !sg || !date) { skipped++; warnings.push(`Skipped ${where}: its ${!amt || amt.cents === null ? 'amount' : !sg ? 'credit/debit mark' : 'date'} could not be read. The statement balance check will show the difference.`); return; }
      const cur = amt.currency || currency;
      if (!cur) fail('BAD_FILE', `A camt.053 entry has no currency and its statement names none. We do not guess currencies. Download the statement again from your bank.`);
      if (!st.currency) st.currency = cur;
      if (cur !== st.currency) { skipped++; warnings.push(`Skipped ${where}: it is in ${cur} but the account is in ${st.currency}.`); return; }
      const cents = sg * amt.cents;
      const reversal = /^(true|1)$/i.test(text(n, 'RvslInd'));
      const entryId = clean(text(n, 'AcctSvcrRef') || text(n, 'NtryRef'));
      const bk = clean(text(n, 'BkTxCd', 'Prtry', 'Cd')) || [text(n, 'BkTxCd', 'Domn', 'Cd'), text(n, 'BkTxCd', 'Domn', 'Fmly', 'Cd'), text(n, 'BkTxCd', 'Domn', 'Fmly', 'SubFmlyCd')].filter(Boolean).join('-');
      const addtl = clean(text(n, 'AddtlNtryInf'));
      const batchN = +text(n, 'NtryDtls', 'Btch', 'NbOfTxs') || 0;
      const txs = all(n, 'NtryDtls').flatMap((d) => all(d, 'TxDtls')).map((tx) => txInfo(tx, sg));
      const raw = { 'camt.053 statement': number, 'camt.053 entry': String(idx + 1), 'Entry reference': entryId, 'Entry amount': amt.raw, 'CdtDbtInd': text(n, 'CdtDbtInd'), 'RvslInd': text(n, 'RvslInd'), 'Additional info': addtl };
      const label = (d) => (reversal ? `Reversal: ${d}` : d);
      const fee = /CHRG|FEES|COMM/.test(bk) ? 'fee' : 'other';
      const canSplit = txs.length > 1 && txs.every((t) => t.amt && t.amt.cents !== null && t.amt.currency === cur && t.sign)
        && txs.reduce((a, t) => a + t.sign * t.amt.cents, 0) === cents;
      if (canSplit) {
        splitEntries++;
        txs.forEach((t, k) => st.entries.push({
          date, valueDate, cents: t.sign * t.amt.cents,
          counterparty: t.counterparty || undefined, counterpartyAccount: t.counterpartyAccount || undefined,
          description: label(t.description || addtl || t.counterparty || 'Bank transaction'),
          reference: t.reference || undefined,
          id: `${entryId || `E${idx + 1}`}/${t.id || k + 1}`, type: fee, raw: { ...raw, 'Batch line': String(k + 1) },
        }));
        return;
      }
      const one = txs.length === 1 ? txs[0] : null;
      if (txs.length > 1) keptBatches++;
      st.entries.push({
        date, valueDate, cents,
        counterparty: (one && one.counterparty) || undefined, counterpartyAccount: (one && one.counterpartyAccount) || undefined,
        description: label((one && one.description) || addtl || (txs.length > 1 || batchN > 1 ? `Batch of ${Math.max(txs.length, batchN)} transactions` : '') || (one && one.counterparty) || (bk ? `Bank transaction (${bk})` : 'Bank transaction')),
        reference: (one && one.reference) || undefined,
        id: entryId || (one && one.id) || undefined, type: fee, raw,
      });
    });
  }
  if (!statements.length) fail('NO_TRANSACTIONS', 'This camt.053 file has no statements (no Stmt sections).');
  for (const st of statements) if (!st.currency) fail('BAD_FILE', `Statement ${st.number || st.account} names no currency and has no entries to take one from. We do not guess currencies.`);
  const one = (n) => n === 1;
  if (pending) warnings.push(one(pending) ? 'Left out 1 entry that is not booked yet (status pending or information only). It does not change the booked balance; a later statement will show it once it is booked.' : `Left out ${pending} entries that are not booked yet (status pending or information only). They do not change the booked balance; a later statement will show them once they are booked.`);
  if (splitEntries) warnings.push(one(splitEntries) ? '1 batch entry was split into its individual payments, because the payments add up exactly to the booked amount.' : `${splitEntries} batch entries were split into their individual payments, because the payments add up exactly to the booked amount.`);
  if (keptBatches) warnings.push(one(keptBatches) ? '1 batch entry was kept as one line: its individual payments do not add up to the booked amount in the account currency.' : `${keptBatches} batch entries were kept as one line each: their individual payments do not add up to the booked amount in the account currency.`);
  const res = finishStatements(statements, options, warnings, 'camt.053');
  res.meta.rowsRead = read;
  res.meta.rowsSkipped = skipped;
  res.meta.format = s.version;
  return res;
}

// ---------------------------------------------------------------------------
// camt.052 (BkToCstmrAcctRpt > Rpt) and camt.054 (BkToCstmrDbtCdtNtfctn >
// Ntfctn). Same Ntry layout as camt.053 (SIX Implementation Guidelines for
// Cash Management v2.0.2, sections 4.2 and 4.3: "The content structure of the
// deviating data type is identical except ..."). Sources and decisions are in
// FORMATS.md (camt.052 and camt.054).
const KIND_NAME = { camt052: 'a camt.052 account report', camt054: 'a camt.054 debit or credit notification' };
const KIND = {
  camt052: { label: 'camt.052', body: 'BkToCstmrAcctRpt', block: 'Rpt', unit: 'report' },
  camt054: { label: 'camt.054', body: 'BkToCstmrDbtCdtNtfctn', block: 'Ntfctn', unit: 'notification' },
};

function balCode(b) {
  return text(b, 'Tp', 'CdOrPrtry', 'Cd') || text(b, 'Tp', 'CdOrPrtry', 'Prtry');
}

function readBal(b, label) {
  const a = amountOf(child(b, 'Amt'));
  const sg = sign(text(b, 'CdtDbtInd'));
  if (!a || a.cents === null || !sg) fail('BAD_FILE', `A balance (${balCode(b)}) in this ${label} file could not be read.`);
  const dt = child(b, 'Dt');
  return { code: balCode(b), cents: sg * a.cents, currency: a.currency, date: day(dt) || '', dtm: text(dt, 'DtTm'), dt: text(dt, 'Dt') };
}

// Order of two interim balances: -1 (a first), 1 (b first), or 0 when they
// cannot be put in order. Two date-times are compared as instants (offsets
// and Z honoured; both must carry an offset or both none). A date against a
// date-time, or two dates, only order when the days differ. A tie, or
// anything unreadable, is 0: the check is then skipped, never guessed.
const TZ = /(Z|[+-]\d{2}:\d{2})$/;
function stampOrder(a, b) {
  const dayOf = (x) => { const m = /^(\d{4}-\d{2}-\d{2})/.exec(x.dtm || x.dt || ''); return m ? m[1] : ''; };
  if (a.dtm && b.dtm) {
    if (TZ.test(a.dtm) !== TZ.test(b.dtm)) return 0;
    const ok = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/;
    if (!ok.test(a.dtm) || !ok.test(b.dtm)) return 0;
    const ta = Date.parse(a.dtm), tb = Date.parse(b.dtm);
    if (!Number.isFinite(ta) || !Number.isFinite(tb) || ta === tb) return 0;
    return ta < tb ? -1 : 1;
  }
  const da = dayOf(a), db = dayOf(b);
  if (!da || !db || da === db) return 0;
  return da < db ? -1 : 1;
}

// Booked balance pair for a camt.052 report, or null. Only booked balances
// qualify: OPBD or PRCD (or the earlier of two ITBD) as the opening, CLBD or
// the later ITBD as the closing. Available balances (CLAV, ITAV, OPAV, FWAV)
// and XPCD are never used: they include value-dated or expected items that
// are not entries of the report.
function reportPair(rpt) {
  const bals = all(rpt, 'Bal');
  const of = (code) => bals.filter((b) => balCode(b) === code).map((b) => readBal(b, 'camt.052'));
  const itbd = of('ITBD');
  let opening = of('OPBD')[0] || of('PRCD')[0] || null;
  let closing = of('CLBD')[0] || null;
  const needItbd = (!opening && itbd.length >= 2) || (!closing && itbd.length >= 2);
  if (needItbd) {
    // Earliest and latest ITBD; every pair must be orderable.
    let first = itbd[0], last = itbd[0];
    for (const b of itbd.slice(1)) {
      const f = stampOrder(b, first), l = stampOrder(b, last);
      if (f === 0 || l === 0) return { opening: null, closing: null, why: "the report's interim balances could not be put in order" };
      if (f < 0) first = b;
      if (l > 0) last = b;
    }
    if (!opening) opening = first;
    if (!closing) closing = last;
  } else if (!closing && itbd.length === 1 && opening) {
    closing = itbd[0];
  }
  if (opening && closing && opening === closing) closing = null;
  return { opening, closing, why: '' };
}

export function parseReport(kind, input, options = {}, warnings = []) {
  const K = KIND[kind];
  const s = sniff(input);
  const no = refusal(s);
  if (no) fail('WRONG_SOURCE', no);
  if (!s) fail('WRONG_SOURCE', `This doesn't look like a ${K.label} file (an ISO 20022 XML file starting with <Document>). In your online banking choose the ${K.label} (ISO 20022 XML) download.`);
  if (s.kind !== kind) {
    const what = s.kind === 'camt053' ? 'a camt.053 statement' : KIND_NAME[s.kind];
    fail('WRONG_SOURCE', `This is ${what}, not ${KIND_NAME[kind]}. Choose ${s.kind === 'camt053' ? 'camt.053' : s.kind === 'camt052' ? 'camt.052' : 'camt.054'} as the file type.`);
  }
  const ver = new RegExp(`${K.label.replace('.', '\\.')}\\.001\\.(\\d{2})`).exec(s.version || '');
  if (ver && (+ver[1] < 2 || +ver[1] > 8)) warnings.push(`This file uses ${s.version}. We read versions .001.02 to .001.08; this one has the same layout in the parts we use, but check the preview.`);
  const docs = parseXmlAll(input);
  const bodies = docs.map((doc, i) => {
    const b = doc.name === 'Document' ? child(doc, K.body) : null;
    if (!b) fail('WRONG_SOURCE', docs.length > 1 ? `This file joins ${docs.length} XML documents, and document ${i + 1} is not a ${K.label} file (no ${K.body} section). Upload the ${K.label} files on their own.` : `This XML file has no ${K.body} section, so it is not a ${K.label} file.`);
    return b;
  });
  if (docs.length > 1) warnings.push(`This file joins ${docs.length} ${K.label} documents. All of them were read.`);
  const statements = [];
  const seenEntry = new Map();
  let read = 0, skipped = 0, pendingN = 0, infoN = 0, splitEntries = 0, keptBatches = 0, repeats = 0, lookalikes = 0;
  const dropped = [];
  const seenNear = new Map();
  const nearList = [];
  let nearTwins = 0;
  let checked = 0, failedChecks = 0, unchecked = 0;
  const pendingDetail = [];
  for (const rpt of bodies.flatMap((b) => all(b, K.block))) {
    const acct = child(rpt, 'Acct');
    const account = partyAccount(acct) || '(no account number)';
    const pair = kind === 'camt052' ? reportPair(rpt) : { opening: null, closing: null, codes: all(rpt, 'Bal').map(balCode) };
    const anyBal = all(rpt, 'Bal').map((b) => (child(b, 'Amt') || { attrs: {} }).attrs.Ccy).find(Boolean) || '';
    const currency = (text(acct, 'Ccy') || (pair.opening && pair.opening.currency) || (pair.closing && pair.closing.currency) || anyBal).toUpperCase();
    const number = clean(text(rpt, 'ElctrncSeqNb') || text(rpt, 'LglSeqNb') || text(rpt, 'Id'));
    const st = { account, currency, number, opening: null, closing: null, entries: [] };
    statements.push(st);
    let notBooked = 0, bookedTotal = 0, unreadable = 0;
    all(rpt, 'Ntry').forEach((n, idx) => {
      read++;
      const sts = (text(n, 'Sts', 'Cd') || text(n, 'Sts')).toUpperCase();
      const amt = amountOf(child(n, 'Amt'));
      const sg = sign(text(n, 'CdtDbtInd'));
      const where = `entry ${idx + 1} of ${K.unit} ${number || account}`;
      if (sts !== 'BOOK') {
        notBooked++; skipped++;
        if (!st.currency && amt && amt.currency) st.currency = amt.currency;
        if (sts === 'INFO') infoN++; else pendingN++;
        if (pendingDetail.length < 5) pendingDetail.push(`${sts || 'no status'} ${amt && amt.cents !== null && sg ? formatAmt(sg * amt.cents) : '?'} ${amt && amt.currency ? amt.currency : ''}`.replace(/\s+/g, ' ').trim());
        return;
      }
      const date = day(child(n, 'BookgDt')) || day(child(n, 'ValDt'));
      const valueDate = day(child(n, 'ValDt')) || undefined;
      // A booked entry that cannot be read is left out loudly: a camt.054 has
      // no balance check behind it, so this line is the only trace.
      const rawAmt = amt ? `${amt.raw}${amt.currency ? ` ${amt.currency}` : ''}` : '(none)';
      const leftOut = (why) => { skipped++; unreadable++; warnings.push(`WARNING: booked ${where} (amount "${rawAmt}", ${text(n, 'CdtDbtInd') || 'no credit/debit mark'}) was left out: ${why}. Check this booking with your bank and add it by hand if it is real.`); };
      if (!amt || amt.cents === null) { leftOut('its amount could not be read (more than two decimals, or not a number)'); return; }
      const cur = amt.currency || currency;
      if (!cur) fail('BAD_FILE', `A ${K.label} entry has no currency and its ${K.unit} names none. We do not guess currencies. Download the file again from your bank.`);
      if (!st.currency) st.currency = cur;
      if (cur !== st.currency) { leftOut(`it is in ${cur} but the account is in ${st.currency}`); return; }
      if (!sg) { leftOut('its credit/debit mark could not be read'); return; }
      if (!date) { leftOut('it has no booking date or value date'); return; }
      const cents = sg * amt.cents;
      bookedTotal += cents;
      const entryId = clean(text(n, 'AcctSvcrRef') || text(n, 'NtryRef'));
      // Repeats (review F1). camt.052 only: a "full" intraday report repeats
      // every booking since the last statement. An entry is dropped as a
      // repeat only when (a) an EARLIER report of the same account holds an
      // entry whose whole normalised content (every element and attribute,
      // TxDtls included) is identical, and (b) it carries a real AcctSvcrRef
      // (NONREF, NOTPROVIDED, empty and 0 are not references, nor is NtryRef:
      // Sparkasse writes NONREF on every entry, GLS reuses references). With
      // no real reference identical entries are kept with a WARNING.
      // camt.054 never drops: notifications do not repeat by design; fully
      // identical entries are kept with a WARNING.
      const key = `${compactAcct(account)}|${canon(n)}`;
      const twin = seenEntry.get(key);
      const ref = realRef(n);
      if (twin && (kind === 'camt054' || twin !== st)) {
        if (kind === 'camt052' && ref) { repeats++; dropped.push(`${date} ${formatAmt(cents)} ${cur}`); return; }
        lookalikes++;
      } else if (kind === 'camt052' && ref) {
        // Near twin (review R2-1): same bank reference, date, amount and
        // direction as a booking in an earlier report, other fields differ.
        // Kept (it may be a different payment) but said loudly, since a bank
        // that changes a field in every report would otherwise double it.
        const near = seenNear.get(`${compactAcct(account)}|${cur}|${ref}|${date}|${cents}`);
        if (near && near !== st) { nearTwins++; nearList.push(`${date} ${formatAmt(cents)} ${cur}`); }
      }
      if (!twin) seenEntry.set(key, st);
      if (kind === 'camt052' && ref) { const nk = `${compactAcct(account)}|${cur}|${ref}|${date}|${cents}`; if (!seenNear.has(nk)) seenNear.set(nk, st); }
      const reversal = /^(true|1)$/i.test(text(n, 'RvslInd'));
      const bk = clean(text(n, 'BkTxCd', 'Prtry', 'Cd')) || [text(n, 'BkTxCd', 'Domn', 'Cd'), text(n, 'BkTxCd', 'Domn', 'Fmly', 'Cd'), text(n, 'BkTxCd', 'Domn', 'Fmly', 'SubFmlyCd')].filter(Boolean).join('-');
      const addtl = clean(text(n, 'AddtlNtryInf'));
      const batchN = +text(n, 'NtryDtls', 'Btch', 'NbOfTxs') || 0;
      const txs = all(n, 'NtryDtls').flatMap((d) => all(d, 'TxDtls')).map((tx) => ({ ...txInfo(tx, sg), cref: creditorRef(tx) }));
      const raw = { [`${K.label} ${K.unit}`]: number, [`${K.label} entry`]: String(idx + 1), 'Entry reference': entryId, 'Entry amount': amt.raw, 'CdtDbtInd': text(n, 'CdtDbtInd'), 'RvslInd': text(n, 'RvslInd'), 'Additional info': addtl };
      const label = (d) => (reversal ? `Reversal: ${d}` : d);
      const fee = /CHRG|FEES|COMM/.test(bk) ? 'fee' : 'other';
      // camt.054: the creditor reference (QRR, SCOR, ISR) is what matches an
      // invoice, so it comes first in the reference column.
      const refOf = (t) => (kind === 'camt054' ? (t.cref.ref || t.reference) : t.reference);
      const descOf = (t) => (t.cref.ref && (!t.description || t.description === t.cref.ref) ? `${t.cref.type ? `${t.cref.type} ` : ''}reference ${t.cref.ref}` : t.description);
      const canSplit = txs.length > 1 && txs.every((t) => t.amt && t.amt.cents !== null && t.amt.currency === cur && t.sign)
        && txs.reduce((a, t) => a + t.sign * t.amt.cents, 0) === cents;
      if (canSplit) {
        splitEntries++;
        txs.forEach((t, k) => st.entries.push({
          date, valueDate, cents: t.sign * t.amt.cents,
          counterparty: t.counterparty || undefined, counterpartyAccount: t.counterpartyAccount || undefined,
          description: label(descOf(t) || addtl || t.counterparty || 'Bank transaction'),
          reference: refOf(t) || undefined,
          id: `${entryId || `E${idx + 1}`}/${t.id || k + 1}`, type: fee, raw: { ...raw, 'Batch line': String(k + 1), 'Creditor reference type': t.cref.type, 'Creditor reference': t.cref.ref },
        }));
        return;
      }
      const one = txs.length === 1 ? txs[0] : null;
      if (txs.length > 1) keptBatches++;
      st.entries.push({
        date, valueDate, cents,
        counterparty: (one && one.counterparty) || undefined, counterpartyAccount: (one && one.counterpartyAccount) || undefined,
        description: label((one && descOf(one)) || addtl || (txs.length > 1 || batchN > 1 ? `Batch of ${Math.max(txs.length, batchN)} transactions` : '') || (one && one.counterparty) || (bk ? `Bank transaction (${bk})` : 'Bank transaction')),
        reference: (one && refOf(one)) || undefined,
        id: entryId || (one && one.id) || undefined, type: fee, raw: one ? { ...raw, 'Creditor reference type': one.cref.type, 'Creditor reference': one.cref.ref } : raw,
      });
    });
    // Balance check (camt.052 only). Pending entries may or may not be inside
    // the bank's interim balance (Swiss banks count them: SIX IG 4.2.1), so a
    // report with any entry that is not booked, or with an entry we could
    // not read, is not checked rather than checked against a guess.
    const c = { account, currency: st.currency, number: number || '', entries: st.entries.length, entriesTotal: bookedTotal / 100, reconciled: null };
    if (kind === 'camt052') {
      const { opening, closing } = pair;
      if (opening && closing && !notBooked && !unreadable && (!opening.currency || !st.currency || opening.currency === st.currency) && (!closing.currency || !st.currency || closing.currency === st.currency)) {
        c.opening = opening.cents / 100; c.closing = closing.cents / 100;
        c.openingType = opening.code; c.closingType = closing.code;
        c.reconciled = opening.cents + bookedTotal === closing.cents;
        checked++;
        if (!c.reconciled) {
          failedChecks++;
          warnings.push(`WARNING: report ${number || '(no number)'} for account ${account} (${st.currency}) does not add up. Its booked balance ${opening.code} ${formatAmt(opening.cents)} plus the booked entries ${formatAmt(bookedTotal)} is ${formatAmt(opening.cents + bookedTotal)}, but its booked balance ${closing.code} is ${formatAmt(closing.cents)} (difference ${formatAmt(closing.cents - opening.cents - bookedTotal)}). Entries may be missing from this file. Compare it with your bank before using it.`);
        }
      } else {
        unchecked++;
        c.why = pair.why || (!(opening && closing) ? 'no pair of booked balances' : notBooked ? 'entries that are not booked yet' : 'entries that could not be read');
      }
    }
    st.precheck = c;
  }
  if (!statements.length) fail('NO_TRANSACTIONS', `This ${K.label} file has no ${K.unit}s (no ${K.block} sections).`);
  for (const st of statements) if (!st.currency) fail('BAD_FILE', `${K.unit[0].toUpperCase()}${K.unit.slice(1)} ${st.number || st.account} names no currency and has no entries to take one from. We do not guess currencies.`);
  const one = (n) => n === 1;
  const notBookedAll = pendingN + infoN;
  if (notBookedAll) {
    const kinds = [];
    if (pendingN) kinds.push(`${pendingN} pending`);
    if (infoN) kinds.push(`${infoN} information only`);
    const shown = pendingDetail.join('; ') + (notBookedAll > pendingDetail.length ? '; ...' : '');
    const what = one(notBookedAll) ? 'entry that is' : 'entries that are';
    warnings.push(`WARNING: left out ${notBookedAll} ${what} not booked (${kinds.join(', ')}: ${shown}). Only booked entries are converted. A pending entry can still change or be cancelled; it appears on a later statement once it is booked.`);
  }
  if (repeats) warnings.push(`WARNING: left out ${repeats} ${one(repeats) ? 'booking' : 'bookings'} as ${one(repeats) ? 'a repeat' : 'repeats'}: ${one(repeats) ? 'it is' : 'each is'} identical in every field, including the bank reference, to a booking in an earlier report of this file (${dropped.slice(0, 10).join('; ')}${dropped.length > 10 ? '; ...' : ''}). Intraday reports often repeat every booking since the last statement. If ${one(repeats) ? 'this was' : 'these were'} really separate payments, add ${one(repeats) ? 'it' : 'them'} back by hand.`);
  if (nearTwins) warnings.push(`WARNING: ${nearTwins} ${one(nearTwins) ? 'booking shares' : 'bookings share'} a bank reference, booking date and amount with a booking in an earlier report of this file but ${one(nearTwins) ? 'differs' : 'differ'} in other fields (${nearList.slice(0, 10).join('; ')}${nearList.length > 10 ? '; ...' : ''}). Both were kept. If your bank repeats bookings in every report, delete the copies by hand.`);
  if (lookalikes) warnings.push(kind === 'camt052'
    ? `WARNING: ${lookalikes} ${one(lookalikes) ? 'booking is' : 'bookings are'} identical in every field to a booking in an earlier report of this file but ${one(lookalikes) ? 'has' : 'have'} no real bank reference (AcctSvcrRef empty, NONREF or NOTPROVIDED; NtryRef does not count). ${one(lookalikes) ? 'It was' : 'They were'} kept, because two equal payments cannot be told apart without a reference. If your bank repeats bookings in every report, delete the repeats.`
    : `WARNING: ${lookalikes} ${one(lookalikes) ? 'booking is' : 'bookings are'} identical in every field to another booking in this file. Both were kept, because a notification does not repeat bookings by design. If one is a copy, delete it.`);
  if (splitEntries) warnings.push(one(splitEntries) ? '1 batch entry was split into its individual payments, because the payments add up exactly to the booked amount.' : `${splitEntries} batch entries were split into their individual payments, because the payments add up exactly to the booked amount.`);
  if (keptBatches) warnings.push(one(keptBatches) ? '1 batch entry was kept as one line: its individual payments do not add up to the booked amount in the account currency.' : `${keptBatches} batch entries were kept as one line each: their individual payments do not add up to the booked amount in the account currency.`);
  if (kind === 'camt052') {
    if (checked && !failedChecks && !unchecked) warnings.push(`${one(checked) ? 'The report was' : `All ${checked} reports were`} checked: each booked opening balance plus its booked entries equals its booked closing balance.${repeats ? ` Each report was checked on its own entries, before ${repeats} ${one(repeats) ? 'repeat was' : 'repeats were'} left out (see the WARNING).` : ''}`);
    else if (checked && !failedChecks) warnings.push(`${checked} of ${checked + unchecked} reports were checked and add up. The other ${unchecked} could not be checked (see below).`);
    if (unchecked) {
      const why = [...new Set(statements.map((x) => x.precheck.why).filter(Boolean))].join(', or ');
      warnings.push(`This is an interim account report and ${one(unchecked) ? (checked ? '1 report' : 'it') : `${unchecked} reports`} could not be balance-checked (${why}). Nothing in the file confirms that no booking is missing.`);
    }
    warnings.push('Do not import this next to your camt.053 statement or bank feed for the same account: an intraday report shows bookings that appear again in the end-of-day camt.053 statement, so importing both counts them twice.');
  } else {
    warnings.push('A camt.054 notification carries no balances, so this file was not balance-checked. Nothing in the file confirms that no booking is missing.');
    warnings.push('Do not import this next to your account statement (camt.053, MT940 or bank feed) for the same account: the bookings in a notification are also on the statement, often as one batch line, so importing both counts them twice. Use it to match payments to invoices, or to replace a batch line by hand.');
  }
  const res = finishStatements(statements, options, warnings, K.label, { prechecked: true, unit: K.unit });
  res.meta.rowsRead = read;
  res.meta.rowsSkipped = skipped;
  res.meta.format = s.version;
  res.meta.pendingLeftOut = notBookedAll;
  res.meta.repeatsLeftOut = repeats;
  res.meta.nearRepeatsKept = nearTwins;
  return res;
}

function compactAcct(a) {
  return String(a || '').replace(/\s+/g, '').toUpperCase();
}

const formatAmt = (c) => formatCents(c);

// Normalised content of an element: names, attributes and text (spaces
// collapsed), children in order.
function canon(el) {
  if (!el) return '';
  const attrs = Object.keys(el.attrs || {}).sort().map((k) => `${k}=${el.attrs[k]}`).join(',');
  return `<${el.name}${attrs ? ` ${attrs}` : ''}>${clean(el.text)}${(el.children || []).map(canon).join('')}</${el.name}>`;
}

const PLACEHOLDER = /^(NONREF|NOTPROVIDED|NOT PROVIDED|0+)?$/i;
// Only AcctSvcrRef counts as a bank reference (review R2-3): banks use
// NtryRef as a per-report sequence number.
function realRef(n) {
  const r = clean(text(n, 'AcctSvcrRef'));
  return PLACEHOLDER.test(r) ? '' : r;
}

// RmtInf > Strd > CdtrRefInf: Tp > CdOrPrtry > Cd (SCOR) or Prtry (QRR,
// ISR, IPI), and Ref. SIX IG v2.0.2, Transaction Details table.
function creditorRef(tx) {
  const strd = all(child(tx, 'RmtInf'), 'Strd');
  for (const st of strd) {
    const ref = clean(text(st, 'CdtrRefInf', 'Ref'));
    if (!ref) continue;
    const type = clean(text(st, 'CdtrRefInf', 'Tp', 'CdOrPrtry', 'Cd') || text(st, 'CdtrRefInf', 'Tp', 'CdOrPrtry', 'Prtry'));
    return { ref, type };
  }
  return { ref: '', type: '' };
}

export const parse052 = (input, options, warnings) => parseReport('camt052', input, options, warnings);
export const parse054 = (input, options, warnings) => parseReport('camt054', input, options, warnings);
