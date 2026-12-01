// Decisions that change money or dates are never guessed silently. These
// helpers either decide from the data (and say so in a warning), use the
// caller's explicit option, or throw an EngineError whose `details` lists the
// candidate interpretations so the UI can ask the user.
import { fail } from './errors.js';
import { analyzeDecimal, parseMoney, decimalVote, readsEitherWay, quietParse } from './money.js';
import { parseDate, sniffDateOrder, utcToZoneDate, isValidTimeZone, parseIsoTimestamp } from './dates.js';

export function checkParseOptions(options) {
  if (options === null || typeof options !== 'object') fail('BAD_OPTION', 'Options must be an object.');
  if (options.decimal !== undefined && options.decimal !== '.' && options.decimal !== ',') fail('BAD_OPTION', 'The decimal option must be "." or ",".');
  if (options.dateOrder !== undefined && options.dateOrder !== 'mdy' && options.dateOrder !== 'dmy') fail('BAD_OPTION', 'The dateOrder option must be "mdy" (month first) or "dmy" (day first).');
  if (options.timeZone !== undefined && !isValidTimeZone(options.timeZone)) fail('BAD_OPTION', `"${String(options.timeZone)}" is not a time zone we recognize. Use a name like "America/Los_Angeles" or "Europe/Berlin".`);
  if (options.mapping !== undefined && (options.mapping === null || typeof options.mapping !== 'object')) fail('BAD_OPTION', 'The mapping option must be an object such as { date: "Date", amount: "Amount" }.');
  if (options.currency !== undefined && !/^[A-Za-z]{3}$/.test(String(options.currency))) fail('BAD_OPTION', 'The currency option must be a 3-letter code such as USD.');
  if (options.amountFrom !== undefined && options.amountFrom !== 'amount' && options.amountFrom !== 'debit-credit') fail('BAD_OPTION', 'The amountFrom option must be "amount" or "debit-credit".');
  if (options.signFrom !== undefined && options.signFrom !== 'amount' && options.signFrom !== 'marker' && options.signFrom !== 'marker-signed') fail('BAD_OPTION', 'The signFrom option must be "amount", "marker" or "marker-signed".');
  if (options.invertSign !== undefined && typeof options.invertSign !== 'boolean') fail('BAD_OPTION', 'The invertSign option must be true or false.');
  if (options.feeMode !== undefined && options.feeMode !== 'subtract' && options.feeMode !== 'ignore') fail('BAD_OPTION', 'The feeMode option must be "subtract" or "ignore".');
  if (options.headerlessFee !== undefined && options.headerlessFee !== 'subtract' && options.headerlessFee !== 'ignore') fail('BAD_OPTION', 'The headerlessFee option must be "subtract" or "ignore".');
  if (options.notMarker !== undefined && (!Array.isArray(options.notMarker) || options.notMarker.some((v) => typeof v !== 'string'))) fail('BAD_OPTION', 'The notMarker option must be a list of column names.');
  if (options.statusWords !== undefined && (options.statusWords === null || typeof options.statusWords !== 'object' || Array.isArray(options.statusWords) || Object.values(options.statusWords).some((v) => v !== 'booked' && v !== 'pending'))) fail('BAD_OPTION', 'The statusWords option must map status values to "booked" or "pending".');
  if (options.pairSigns !== undefined && options.pairSigns !== 'reverse' && options.pairSigns !== 'column') fail('BAD_OPTION', 'The pairSigns option must be "reverse" or "column".');
  if (options.headerlessOut !== undefined && options.headerlessOut !== 'first' && options.headerlessOut !== 'second') fail('BAD_OPTION', 'The headerlessOut option must be "first" or "second".');
  if (options.headerlessSign !== undefined && options.headerlessSign !== 'in' && options.headerlessSign !== 'out') fail('BAD_OPTION', 'The headerlessSign option must be "in" or "out".');
  if (options.amountColumn !== undefined && typeof options.amountColumn !== 'string') fail('BAD_OPTION', 'The amountColumn option must be a column name.');
  if (options.markerSigns !== undefined && (options.markerSigns === null || typeof options.markerSigns !== 'object' || Array.isArray(options.markerSigns) || Object.values(options.markerSigns).some((v) => v !== 'out' && v !== 'in'))) fail('BAD_OPTION', 'The markerSigns option must map marker words to "out" or "in".');
  if (options.decimalFromLocale !== undefined && typeof options.decimalFromLocale !== 'boolean') fail('BAD_OPTION', 'The decimalFromLocale option must be true or false.');
  if (options.dateOrderFromLocale !== undefined && typeof options.dateOrderFromLocale !== 'boolean') fail('BAD_OPTION', 'The dateOrderFromLocale option must be true or false.');
  if (options.onDecimal !== undefined && typeof options.onDecimal !== 'function') fail('BAD_OPTION', 'The onDecimal option must be a function.');
  if (options.sheetText !== undefined && typeof options.sheetText !== 'boolean') fail('BAD_OPTION', 'The sheetText option must be true or false.');
  if (options.sheetCommaText !== undefined && typeof options.sheetCommaText !== 'boolean') fail('BAD_OPTION', 'The sheetCommaText option must be true or false.');
}

// A quoted "1,000" in a comma-delimited file was quoted on purpose, so it is
// thousands (decimalVote). Not when the caller wrote the text itself from
// spreadsheet cells (sheetText): its delimiter and quoting prove nothing, and
// "2,500" is asked about like "2.500" (Excel re-check R1, 2026-11-21).
function commaDelimitedOf(options) {
  return options.sheetText !== true && !!(options._ctx && options._ctx.delimiter === ',');
}

// Record that a value was assumed rather than confirmed by the data.
function assume(options, key, sample) {
  const ctx = options._ctx;
  if (!ctx) return;
  ctx.meta[key] = true;
  if (!ctx.meta.assumptionSamples) ctx.meta.assumptionSamples = [];
  if (!ctx.meta.assumptionSamples.some((s) => s.kind === sample.kind)) ctx.meta.assumptionSamples.push(sample);
}

// used: the reading the engine applied, so the page's confirm box can
// describe it (it may differ from the option the page sent).
function decimalSample(sample, used) {
  // Readings for the page only: the rounding reporter does not hear them
  // (review R2-L2).
  return { kind: 'decimal', option: 'decimal', sample, used, readings: [{ decimal: '.', amount: centsToNumber(quietParse(sample, '.')) }, { decimal: ',', amount: centsToNumber(quietParse(sample, ',')) }] };
}

function dateSample(sample, used) {
  return { kind: 'dateOrder', option: 'dateOrder', sample, used, readings: [{ dateOrder: 'mdy', date: parseDate(sample, 'mdy') }, { dateOrder: 'dmy', date: parseDate(sample, 'dmy') }] };
}

// values: raw amount strings from the money columns.
// fallback: the platform's fixed convention, used instead of an error when
// the values cannot decide (platform exports never raise).
export function resolveDecimal(values, options, warnings, label = 'this file', fallback = null) {
  // A value that could be read two ways but is not an amount with either
  // separator ("-1,234 zł": an unknown currency word) is skipped later
  // whatever the answer, so it never raises the question ("it could be
  // unreadable or unreadable"). Other values vote as before.
  const cd = { commaDelimited: commaDelimitedOf(options) };
  values = values.filter((v) => decimalVote(v, cd) !== 'ambiguous' || readsEitherWay(v));
  const d = decideDecimal(values, options, warnings, label, fallback);
  // A caller that writes some amounts itself (the site's Excel reader writes
  // number cells with the separator the engine settles on) learns which
  // separator was used and what the values said. Not called when the values
  // raise a question or an error instead.
  if (typeof options.onDecimal === 'function') {
    const a = analyzeDecimal(values, { commaDelimited: commaDelimitedOf(options) });
    options.onDecimal(d, { ...a.votes }, a.ambiguousSample);
  }
  return d;
}

function decideDecimal(values, options, warnings, label, fallback) {
  const commaDelimited = commaDelimitedOf(options);
  const a = analyzeDecimal(values, { commaDelimited });
  const sample = a.ambiguousSample || values.find((v) => v && /[.,]/.test(String(v))) || values.find((v) => v && String(v).trim()) || '';
  // The file's own data wins whenever it settles the question; the option
  // only breaks a genuine tie.
  if (a.votes.dot && a.votes.comma) {
    const dotEx = values.find((v) => decimalVote(v, { commaDelimited }) === '.');
    const commaEx = values.find((v) => decimalVote(v, { commaDelimited }) === ',');
    fail('AMBIGUOUS_NUMBER_FORMAT', `The amounts in ${label} mix two number styles: "${dotEx}" only makes sense with "." as the decimal point and "${commaEx}" only with ",". Check the file; it may combine exports from different places.`, {
      kind: 'decimal', option: 'decimal', mixed: true, sample: dotEx,
      samples: [{ decimal: '.', value: dotEx }, { decimal: ',', value: commaEx }],
      candidates: [{ decimal: '.', amount: centsToNumber(parseMoney(dotEx, '.')) }, { decimal: ',', amount: centsToNumber(parseMoney(dotEx, ',')) }],
    });
  }
  // A decimal separator that is only the browser language's default never
  // decides an amount that could be read two ways (2026-11-18).
  if (options.decimalFromLocale === true && !a.decimal) {
    if (!a.votes.ambiguous) return options.decimal || '.';
    if (fallback) {
      assume(options, 'decimalAssumed', decimalSample(sample, fallback));
      warnings.push(`Amounts in ${label} such as "${sample}" could be read two ways; this platform writes "${fallback}" as the decimal separator, so we read them that way.`);
      return fallback;
    }
  } else if (options.decimal && !a.decimal) {
    if (a.votes.ambiguous) {
      assume(options, 'decimalAssumed', decimalSample(sample, options.decimal));
      warnings.push(`Amounts in ${label} such as "${sample}" can be read two ways; we used "${options.decimal}" as the decimal separator as chosen. Please confirm in the preview.`);
    }
    return options.decimal;
  }
  if (options.decimal && options.decimalFromLocale !== true && a.decimal && a.decimal !== options.decimal) {
    const ex = values.find((v) => decimalVote(v, { commaDelimited }) === a.decimal);
    // R7-S1 review item 7: only when a value shows that mark (a file of whole
    // numbers and an unreadable balance gave 'such as "undefined"').
    if (ex !== undefined) warnings.push(`You chose "${options.decimal}" as the decimal separator, but amounts in ${label} such as "${ex}" can only be read with "${a.decimal}", so we used "${a.decimal}" and ignored the setting.`);
  }
  if (a.decimal) {
    if (a.votes.ambiguous) {
      warnings.push(`${a.votes.ambiguous} amount(s) in ${label}, like "${a.ambiguousSample}", could be read two ways. Other amounts in the file use "${a.decimal}" as the decimal separator, so we read them that way.`);
    }
    return a.decimal;
  }
  if (fallback) {
    assume(options, 'decimalAssumed', decimalSample(sample, fallback));
    warnings.push(`Amounts in ${label} such as "${sample}" could be read two ways; this platform writes "${fallback}" as the decimal separator, so we read them that way.`);
    return fallback;
  }
  const asDot = parseMoney(sample, '.');
  const asComma = parseMoney(sample, ',');
  fail('AMBIGUOUS_NUMBER_FORMAT', a.votes.dot && a.votes.comma
    ? `The amounts in ${label} mix "1,234.56" and "1.234,56" styles, so we cannot tell which separator is the decimal point. Tell us which one your bank uses.`
    : `We can't tell how to read amounts like "${sample}" in ${label}: it could be ${fmt(asDot)} or ${fmt(asComma)}. Tell us whether "." or "," is the decimal separator.`,
  {
    kind: 'decimal',
    option: 'decimal',
    sample,
    candidates: [
      { decimal: '.', amount: centsToNumber(asDot) },
      { decimal: ',', amount: centsToNumber(asComma) },
    ],
  });
  return '.';
}

function centsToNumber(c) { return c === null || Number.isNaN(c) ? null : c / 100; }
function fmt(c) { return c === null || Number.isNaN(c) ? 'unreadable' : (c / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }

const ORDER_NAME = { mdy: 'month/day/year', dmy: 'day/month/year' };

// hint: { order, reason } from source knowledge (the time zone a PayPal export
// prints, a platform's fixed format), used only when the dates cannot decide.
// hint.fromFile marks a signal printed in the file itself (PayPal's TimeZone
// column, a generic bank file's currency). It beats a dateOrder that is only
// the browser language's default (options.dateOrderFromLocale, set by the
// site), but never a dateOrder the user chose (FORMATS.md, Part 3, date order).
export function resolveDateOrder(values, options, warnings, label = 'this file', hint = null) {
  const sn = sniffDateOrder(values);
  if (sn.conflicting) {
    fail('MIXED_DATE_FORMATS', `${label[0].toUpperCase() + label.slice(1)} mixes date formats: "${sn.mdyEvidence}" only makes sense as month/day/year, but "${sn.dmyEvidence}" only makes sense as day/month/year. Check the file; it may combine exports from different places.`, {
      kind: 'dateOrder', mixed: true,
      samples: [{ dateOrder: 'mdy', value: sn.mdyEvidence, date: parseDate(sn.mdyEvidence, 'mdy') }, { dateOrder: 'dmy', value: sn.dmyEvidence, date: parseDate(sn.dmyEvidence, 'dmy') }],
    });
  }
  if (!sn.numeric) return options.dateOrder || 'mdy';
  // Evidence in the data (a part above 12) always wins over the option.
  if (sn.evidence) {
    // "You chose" only when the visitor chose (round 4, N5): an order that is
    // only the browser language's default gets the plain note.
    if (options.dateOrder && options.dateOrderFromLocale !== true && options.dateOrder !== sn.order) warnings.push(`You chose ${ORDER_NAME[options.dateOrder]}, but dates in ${label} such as "${sn.evidence}" can only be ${ORDER_NAME[sn.order]}, so we read every date that way and ignored the setting.`);
    else warnings.push(`Dates in ${label} are read as ${ORDER_NAME[sn.order]} because "${sn.evidence}" can only be read that way.`);
    return sn.order;
  }
  // A date order that is only the browser language's default never decides
  // what a file means (2026-11-18): the data, a signal in the file or the
  // platform's own format decides, and otherwise the user is asked.
  const localeOnly = options.dateOrderFromLocale === true;
  if (options.dateOrder && !localeOnly) {
    if (sn.ambiguous || sn.dotted) {
      assume(options, 'dateOrderAssumed', dateSample(sn.sample, options.dateOrder));
      warnings.push(`Dates in ${label} such as "${sn.sample}" can be read as month/day or day/month; we used ${ORDER_NAME[options.dateOrder]} as chosen. Please confirm in the preview.`);
    }
    return options.dateOrder;
  }
  if (!sn.ambiguous) {
    if (sn.dotted) warnings.push(`Dates in ${label} use dots (like "${sn.sample}"), which means day/month/year, so we read them that way.`);
    return sn.order || options.dateOrder || 'mdy';
  }
  if (hint && hint.order) {
    assume(options, 'dateOrderAssumed', dateSample(sn.sample, hint.order));
    warnings.push(`Dates in ${label} like "${sn.sample}" could be month/day or day/month; ${hint.reason}, so we read them as ${ORDER_NAME[hint.order]}.`);
    return hint.order;
  }
  fail('AMBIGUOUS_DATE_ORDER', `We can't tell whether "${sn.sample}" in ${label} is ${long(parseDate(sn.sample, 'mdy'))} or ${long(parseDate(sn.sample, 'dmy'))}. Tell us whether your dates are month/day/year or day/month/year.`, {
    kind: 'dateOrder',
    option: 'dateOrder',
    sample: sn.sample,
    candidates: [
      { dateOrder: 'mdy', date: parseDate(sn.sample, 'mdy') },
      { dateOrder: 'dmy', date: parseDate(sn.sample, 'dmy') },
    ],
  });
  return 'mdy';
}

const MONTH = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function long(iso) {
  if (!iso) return 'not a valid date';
  const [y, m, d] = iso.split('-').map(Number);
  return `${MONTH[m - 1]} ${d}, ${y}`;
}

// UTC timestamp handling shared by Venmo, Stripe and Gumroad.
// Returns a function raw -> 'YYYY-MM-DD'.
// - ISO timestamps with a time are converted to options.timeZone (an
//   explicit offset or Z in the text is honoured; none means UTC).
// - Anything else (a date only, or a timestamp re-saved by a spreadsheet such
//   as "7/1/2025 2:12") has lost its time zone meaning: it is not converted
//   and a warning says so.
// Without options.timeZone dates stay UTC dates and a warning says so.
export function utcDateReader(options, warnings, meta, label, values = []) {
  const tz = options.timeZone;
  // Non-ISO values (re-saved files) use the order the data settles, else the
  // platform's US convention, marked as assumed.
  const nonIso = values.filter((v) => v && !parseIsoTimestamp(v));
  const order = nonIso.length ? resolveDateOrder(nonIso, options, warnings, `this ${label} file`, { order: 'mdy', reason: `${label} and spreadsheets in the US write month/day/year` }) : 'mdy';
  meta.timeZone = tz || 'UTC';
  let unconverted = 0;
  let warnedFormat = false;
  if (!tz) warnings.push(`${label} times are in UTC and no time zone was chosen, so dates are UTC dates. A transaction late in the evening in the Americas (or early morning in Asia) can land on the next (or previous) day, and possibly in another month. Choose your time zone to fix this.`);
  return (raw) => {
    const p = parseIsoTimestamp(raw);
    if (p) {
      if (tz) return utcToZoneDate(raw, tz);
      if (p.explicit) return utcToZoneDate(raw, 'UTC');
      return parseDate(raw);
    }
    const d = parseDate(raw, order);
    if (d && tz && /\d{1,2}:\d{2}/.test(String(raw))) {
      unconverted++;
      meta.timeZone = `${tz} (some dates not converted)`;
      meta.datesNotConverted = unconverted;
      if (!warnedFormat) {
        warnedFormat = true;
        warnings.push(`Some ${label} timestamps (like "${String(raw).trim()}") are not in ${label}'s own format, which usually means the file was opened and re-saved in a spreadsheet. Their time zone can no longer be trusted, so those dates were not converted to ${tz} and are kept as printed. Download the file again from ${label} for exact dates.`);
      }
    }
    return d;
  };
}
