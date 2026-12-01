#!/usr/bin/env node
// booksready: convert bank, payment app and marketplace exports to
// QuickBooks, Quicken and Xero import files from the command line.
// The same engine runs in the browser at https://booksready.org
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { SOURCES, TARGETS, detectSource, convert, EngineError } from '../index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VERSION = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8')).version;

const HELP = `booksready ${VERSION}

Convert a bank, payment app or marketplace export to a file QuickBooks,
Quicken or Xero can import. Runs on your computer; nothing is uploaded.

Usage:
  booksready <file> --to <format> [options]
  booksready --list

Options:
  --to <format>          Output format, for example qbo, qfx, ofx, qbo-csv-3,
                         xero-csv, spreadsheet-csv (see --list)
  --from <source>        Source layout (default: detect it)
  -o, --out <path>       Output file or folder (default: next to the input)
  --account <type>       checking, savings, moneymrkt, creditline, creditcard
  --ending-balance <n>   Balance as printed on the statement (qbo, qfx, ofx)
  --set <name=value>     Any engine option, or the answer to a question the
                         converter asked. Repeatable. Values are read as JSON
                         when they parse as JSON, otherwise as text.
  --no-ask               Never ask; print the question and stop (exit 3)
  --stdout               Write the result to standard output
  --list                 List source and output formats
  -v, --version          Print the version
  -h, --help             Print this help

Web version, same engine, in the browser: https://booksready.org
`;

export function parseArgs(argv) {
  const a = { set: {}, files: [] };
  const need = (i, name) => {
    if (i + 1 >= argv.length) throw usage(`${name} needs a value.`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === '-h' || x === '--help') a.help = true;
    else if (x === '-v' || x === '--version') a.version = true;
    else if (x === '--list') a.list = true;
    else if (x === '--no-ask') a.noAsk = true;
    else if (x === '--stdout') a.stdout = true;
    else if (x === '--to') { a.to = need(i, x); i++; }
    else if (x === '--from') { a.from = need(i, x); i++; }
    else if (x === '-o' || x === '--out') { a.out = need(i, x); i++; }
    else if (x === '--account') { a.set.accountType = need(i, x); i++; }
    else if (x === '--ending-balance') { a.set.endingBalance = need(i, x); i++; }
    else if (x === '--set') {
      const kv = need(i, x); i++;
      const eq = kv.indexOf('=');
      if (eq < 1) throw usage(`--set needs name=value, got "${kv}".`);
      a.set[kv.slice(0, eq)] = readValue(kv.slice(eq + 1));
    } else if (x.startsWith('-') && x !== '-') throw usage(`Unknown option ${x}. See booksready --help.`);
    else a.files.push(x);
  }
  return a;
}

function readValue(s) {
  try { return JSON.parse(s); } catch { return s; }
}

function usage(message) {
  const e = new Error(message);
  e.exitCode = 2;
  return e;
}

// Same decoding as the web converter: UTF-16 with a byte order mark, UTF-8,
// and Windows-1252 for bank exports that are not UTF-8.
export function decode(buf) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf.subarray(2));
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf.subarray(2));
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder('windows-1252').decode(buf);
  }
}

function listFormats(out) {
  out.write('Sources (--from):\n');
  for (const s of SOURCES) out.write(`  ${s.id.padEnd(22)}${s.name}\n`);
  out.write('\nOutput formats (--to):\n');
  for (const t of TARGETS) out.write(`  ${t.id.padEnd(22)}${t.name}\n`);
}

// A question from the engine: { option, sample, candidates: [{ label, value | <option>, option?, explain? }] }.
function answers(details) {
  return (details.candidates || []).map((c) => {
    const option = c.option || details.option;
    const value = c.value !== undefined ? c.value : c[option];
    let label = c.label;
    if (!label && option === 'decimal') label = `"${c.decimal}" is the decimal mark (${details.sample} reads as ${c.amount})`;
    if (!label && option === 'dateOrder') label = `${c.dateOrder === 'mdy' ? 'Month first' : 'Day first'} (${details.sample} is ${c.date})`;
    return { option, value, label: label || `${option} = ${JSON.stringify(value)}`, explain: c.explain };
  });
}

function setFlag(option, value) {
  const v = typeof value === 'string' && !/^[\[{"]|^(true|false|null|-?\d)/.test(value) ? value : JSON.stringify(value);
  const arg = `${option}=${v}`;
  return /^[\w.=:\/-]+$/.test(arg) ? `--set ${arg}` : `--set '${arg.replace(/'/g, "'\\''")}'`;
}

function outPath(a, input, res) {
  if (!a.out) return path.join(path.dirname(input), res.filename);
  if (fs.existsSync(a.out) && fs.statSync(a.out).isDirectory()) return path.join(a.out, res.filename);
  return a.out;
}

export async function main(argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const stdin = io.stdin || process.stdin;
  const interactive = io.interactive !== undefined ? io.interactive : Boolean(stdin.isTTY && stderr.isTTY);
  let a;
  try { a = parseArgs(argv); } catch (e) { stderr.write(e.message + '\n'); return e.exitCode || 2; }
  if (a.help) { stdout.write(HELP); return 0; }
  if (a.version) { stdout.write(VERSION + '\n'); return 0; }
  if (a.list) { listFormats(stdout); return 0; }
  if (a.files.length !== 1) { stderr.write(a.files.length ? 'Give one input file.\n' : HELP); return 2; }
  if (!a.to) { stderr.write('Choose an output format with --to (see booksready --list).\n'); return 2; }
  if (!TARGETS.some((t) => t.id === a.to)) { stderr.write(`Unknown output format "${a.to}". Choose one of: ${TARGETS.map((t) => t.id).join(', ')}.\n`); return 2; }
  if (a.from && !SOURCES.some((s) => s.id === a.from)) { stderr.write(`Unknown source "${a.from}". Choose one of: ${SOURCES.map((s) => s.id).join(', ')}.\n`); return 2; }

  const input = a.files[0];
  let text;
  try {
    text = input === '-' ? decode(fs.readFileSync(0)) : decode(fs.readFileSync(input));
  } catch (e) {
    stderr.write(`Could not read ${input}: ${e.code === 'ENOENT' ? 'no such file' : e.message}\n`);
    return 1;
  }

  let sourceId = a.from;
  if (!sourceId) {
    const d = detectSource(text);
    if (!d.sourceId) { stderr.write(d.reason + '\n'); return 1; }
    sourceId = d.sourceId;
    stderr.write(`Read as: ${SOURCES.find((s) => s.id === sourceId)?.name || sourceId}. ${d.reason}\n`);
  }

  const options = { ...a.set };
  const asked = [];
  let rl = null;
  let stdinClosed = false;
  let closed = null;
  try {
    for (let round = 0; round < 25; round++) {
      let res;
      try {
        res = convert(sourceId, text, a.to, options);
      } catch (e) {
        if (!(e instanceof EngineError)) throw e;
        const choices = e.details && e.details.option ? answers(e.details) : [];
        if (!choices.length) { stderr.write(e.message + '\n'); return 1; }
        stderr.write(`\n${e.message}\n`);
        if (!interactive || a.noAsk || stdinClosed) {
          stderr.write('Run again with one of:\n');
          for (const c of choices) stderr.write(`  ${setFlag(c.option, c.value)}    ${c.label}\n`);
          return 3;
        }
        choices.forEach((c, i) => stderr.write(`  ${i + 1}. ${c.label}${c.explain ? ` (${c.explain})` : ''}\n`));
        if (!rl) {
          rl = readline.createInterface({ input: stdin, output: stderr });
          closed = new Promise((resolve) => rl.once('close', () => { stdinClosed = true; resolve(null); }));
        }
        let pick;
        while (!pick) {
          let ans;
          try { ans = await Promise.race([rl.question(`Choose 1 to ${choices.length}: `), closed]); } catch { ans = null; }
          if (typeof ans === 'string') ans = ans.trim();
          if (ans === null || stdinClosed && ans === '') {
            stderr.write('\nNo answer. Run again with one of:\n');
            for (const c of choices) stderr.write(`  ${setFlag(c.option, c.value)}    ${c.label}\n`);
            return 3;
          }
          pick = choices[Number(ans) - 1];
        }
        options[pick.option] = pick.value;
        asked.push(setFlag(pick.option, pick.value));
        continue;
      }
      for (const w of res.warnings || []) stderr.write(`Note: ${w}\n`);
      const n = res.meta && res.meta.rowsRead !== undefined ? res.meta : null;
      if (a.stdout) {
        stdout.write(res.content);
      } else {
        const dest = outPath(a, input === '-' ? path.join(process.cwd(), 'x') : input, res);
        fs.writeFileSync(dest, res.content);
        stderr.write(`Wrote ${dest}\n`);
        if (res.parts && res.parts.length > 1) {
          for (const p of res.parts) fs.writeFileSync(path.join(path.dirname(dest), p.filename), p.content);
          stderr.write(`Also wrote ${res.parts.length} smaller parts for QuickBooks Online's import limits: ${res.parts.map((p) => p.filename).join(', ')}\n`);
        }
      }
      if (n && n.dateRange) stderr.write(`${n.rowsRead} rows read, ${n.dateRange.from} to ${n.dateRange.to}.\n`);
      if (asked.length) stderr.write(`To skip the questions next time, add: ${asked.join(' ')}\n`);
      return 0;
    }
    stderr.write('Too many questions; stopping.\n');
    return 1;
  } finally {
    if (rl) rl.close();
  }
}

const isMain = process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => {
    process.stderr.write(`Unexpected error: ${e && e.stack ? e.stack : e}\n`);
    process.exitCode = 1;
  });
}
