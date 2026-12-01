// Command line: bin/booksready.js run as a user would run it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { main, decode, parseArgs } from '../bin/booksready.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, '..', 'bin', 'booksready.js');
const FIX = path.join(HERE, '..', 'fixtures');
const PKG = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8'));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'booksready-cli-'));
const run = (args, opts = {}) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', ...opts });

// Month or day first cannot be told from these dates, so the converter asks.
// The sign question (are purchases positive?) is answered with --set invertSign=false.
const AMBIGUOUS = 'Date,Description,Amount\n01/02/2025,Coffee shop,-3.50\n03/04/2025,Client payment,100.00\n';
const SIGN = ['--set', 'invertSign=false'];

test('--help, --version and --list', () => {
  const h = run(['--help']);
  assert.equal(h.status, 0);
  assert.match(h.stdout, /booksready <file> --to <format>/);
  assert.match(h.stdout, /https:\/\/booksready\.org/);
  const v = run(['--version']);
  assert.equal(v.stdout.trim(), PKG.version);
  const l = run(['--list']);
  assert.equal(l.status, 0);
  for (const id of ['venmo', 'generic-bank', 'mt940', 'qbo', 'qfx', 'ofx', 'xero-csv']) assert.match(l.stdout, new RegExp(`\\b${id}\\b`));
});

test('the package declares the command and the MIT licence', () => {
  assert.equal(PKG.bin.booksready, 'bin/booksready.js');
  assert.equal(PKG.license, 'MIT');
  assert.match(fs.readFileSync(path.join(HERE, '..', 'LICENSE'), 'utf8'), /Copyright \(c\) 2026 BooksReady/);
  assert.match(fs.readFileSync(BIN, 'utf8'), /^#!\/usr\/bin\/env node\n/);
});

test('a bank CSV becomes a Quicken file next to an output folder', () => {
  const dir = tmp();
  const r = run([path.join(FIX, 'generic-bank-signed.csv'), '--to', 'qfx', '--out', dir, '--set', 'dateOrder=mdy', '--no-ask']);
  assert.equal(r.status, 0, r.stderr);
  const files = fs.readdirSync(dir);
  assert.equal(files.length, 1);
  assert.match(files[0], /\.qfx$/);
  const out = fs.readFileSync(path.join(dir, files[0]), 'utf8');
  assert.match(out, /^OFXHEADER:100/);
  assert.match(out, /<STMTTRN>/);
  assert.match(r.stderr, /Wrote /);
});

test('every fixture with a CSV source converts to at least one target or explains why not', () => {
  const dir = tmp();
  for (const f of ['venmo-2025.csv', 'paypal-us.csv', 'stripe-balance-history.csv', 'square-transactions.csv', 'shopify-payouts.csv', 'generic-bank-debit-credit.csv']) {
    const r = run([path.join(FIX, f), '--to', 'spreadsheet-csv', '--out', path.join(dir, f + '.out.csv'), '--no-ask']);
    assert.ok(r.status === 0 || r.status === 3, `${f}: ${r.stderr}`);
    if (r.status === 0) assert.ok(fs.statSync(path.join(dir, f + '.out.csv')).size > 0, f);
  }
});

test('MT940 statements are read too', () => {
  const r = run([path.join(FIX, 'mt940-abnamro.sta'), '--to', 'qbo', '--stdout', '--no-ask']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^OFXHEADER:100/);
  assert.match(r.stderr, /MT940/);
});

test('a question stops with the exact flags to answer it, and the flag answers it', () => {
  const dir = tmp();
  const f = path.join(dir, 'bank.csv');
  fs.writeFileSync(f, AMBIGUOUS);
  const q = run([f, '--to', 'qbo-csv-3', ...SIGN, '--no-ask']);
  assert.equal(q.status, 3, q.stderr);
  assert.match(q.stderr, /--set dateOrder=mdy/);
  assert.match(q.stderr, /--set dateOrder=dmy/);
  const mdy = run([f, '--to', 'qbo-csv-3', '--stdout', ...SIGN, '--set', 'dateOrder=mdy']);
  const dmy = run([f, '--to', 'qbo-csv-3', '--stdout', ...SIGN, '--set', 'dateOrder=dmy']);
  assert.equal(mdy.status, 0, mdy.stderr);
  assert.equal(dmy.status, 0, dmy.stderr);
  assert.match(mdy.stdout, /01\/02\/2025/);
  assert.match(dmy.stdout, /02\/01\/2025/);
});

test('asked on a terminal, the answer is used and the flag is printed for next time', async () => {
  const dir = tmp();
  const f = path.join(dir, 'bank.csv');
  fs.writeFileSync(f, AMBIGUOUS);
  let err = '';
  let out = '';
  const stderr = new Writable({ write(c, e, cb) { err += c; cb(); } });
  const stdout = new Writable({ write(c, e, cb) { out += c; cb(); } });
  const stdin = Readable.from(['2\n']);
  const code = await main([f, '--to', 'qbo-csv-3', '--stdout', ...SIGN], { stdin, stdout, stderr, interactive: true });
  assert.equal(code, 0, err);
  assert.match(err, /1\. Month first/);
  assert.match(err, /To skip the questions next time, add: --set dateOrder=dmy/);
  assert.match(out, /02\/01\/2025/);
});

test('a question with no answer on standard input stops with the flags (exit 3)', async () => {
  const dir = tmp();
  const f = path.join(dir, 'bank.csv');
  fs.writeFileSync(f, AMBIGUOUS);
  let err = '';
  const stderr = new Writable({ write(c, e, cb) { err += c; cb(); } });
  const stdout = new Writable({ write(c, e, cb) { cb(); } });
  const code = await main([f, '--to', 'qbo-csv-3', '--stdout'], { stdin: Readable.from([]), stdout, stderr, interactive: true });
  assert.equal(code, 3, err);
  assert.match(err, /No answer\. Run again with one of:/);
  assert.match(err, /--set dateOrder=mdy/);
});

test('bad input gets a plain message and a non-zero exit', () => {
  const dir = tmp();
  assert.equal(run([path.join(dir, 'missing.csv'), '--to', 'qbo']).status, 1);
  const pdf = path.join(dir, 'statement.pdf');
  fs.writeFileSync(pdf, '%PDF-1.7\n');
  const p = run([pdf, '--to', 'qbo']);
  assert.equal(p.status, 1);
  assert.match(p.stderr, /PDF statement/);
  const t = run([pdf, '--to', 'nope']);
  assert.equal(t.status, 2);
  assert.match(t.stderr, /Unknown output format/);
  assert.equal(run([pdf]).status, 2);
  assert.equal(run(['--bogus']).status, 2);
});

test('reads Windows-1252 and UTF-16 files like the web converter', () => {
  assert.equal(decode(Buffer.from([0x43, 0x61, 0x66, 0xe9])), 'Café');
  assert.equal(decode(Buffer.from([0xff, 0xfe, 0x41, 0x00])), 'A');
  assert.equal(decode(Buffer.from('Café', 'utf8')), 'Café');
});

test('--set reads JSON values and plain text', () => {
  const a = parseArgs(['x.csv', '--set', 'invertSign=true', '--set', 'currency=EUR', '--set', 'notMarker=["A","B"]', '--account', 'creditcard']);
  assert.deepEqual(a.set, { invertSign: true, currency: 'EUR', notMarker: ['A', 'B'], accountType: 'creditcard' });
});
