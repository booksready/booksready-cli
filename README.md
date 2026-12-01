# booksready

Convert bank statements and payment app exports into files QuickBooks, Quicken and Xero can import.

```
booksready bank.csv --to qfx
```

It reads the CSV your bank or app gives you and writes a .qbo, .qfx, OFX or import CSV. It runs on your computer. Nothing is uploaded and there is no row limit.

Prefer a browser? https://booksready.org runs the same converter in the page, with a preview before you download.

## What it reads

- Any bank or credit card CSV with a date and an amount (one signed column, or separate debit and credit columns)
- Venmo, Cash App, PayPal, Stripe, Square, Wise, Gumroad
- Shopify Payments, Etsy, Airbnb, Amazon settlement reports, eBay transaction reports, Walmart Recon reports
- Gusto payroll journal reports
- MT940 and camt.053 bank statements

## What it writes

| `--to` | File |
|---|---|
| `qbo` | QuickBooks Web Connect (.qbo) |
| `qfx` | Quicken (.qfx) |
| `ofx` | OFX 1.0.2 |
| `qbo-csv-3`, `qbo-csv-4` | QuickBooks Online bank CSV, 3 or 4 columns |
| `xero-csv` | Xero bank statement CSV |
| `qbo-journal`, `xero-journal` | One balanced journal entry per payout or month |
| `spreadsheet-csv` | A clean CSV for Excel or Google Sheets |

`booksready --list` prints every source and format id.

## Install

Node 20 or newer. No other dependencies.

Download version 0.1.0 and unpack it:

```
curl -L -o booksready-cli-0.1.0.tar.gz https://github.com/booksready/booksready-cli/archive/refs/tags/v0.1.0.tar.gz
tar -xzf booksready-cli-0.1.0.tar.gz
cd booksready-cli-0.1.0
```

Or clone the repository:

```
git clone https://github.com/booksready/booksready-cli.git
cd booksready-cli
```

Then, in that folder:

```
npm install -g .
booksready statement.csv --to qbo
```

Or run it without installing:

```
node bin/booksready.js statement.csv --to qbo
```

## Use

```
booksready <file> --to <format> [options]
```

| Option | What it does |
|---|---|
| `--to <format>` | Output format (required) |
| `--from <source>` | Skip detection and read the file as this source |
| `-o, --out <path>` | Output file or folder. Default: next to the input |
| `--account <type>` | `checking` (default), `savings`, `moneymrkt`, `creditline`, `creditcard` |
| `--ending-balance <n>` | The balance printed on the statement, for .qbo, .qfx and OFX |
| `--set <name=value>` | Any engine option, or the answer to a question |
| `--no-ask` | Print questions and stop instead of asking |
| `--stdout` | Write the result to standard output |

### Questions

Some files can be read two ways. A date like 01/02/2025 can be January 2 or February 1. A file with one Amount column might list purchases as positive. The converter does not guess. On a terminal it asks, using a value from your file to show what each answer means. In a script it stops with exit code 3 and prints the flag for each answer:

```
$ booksready bank.csv --to qbo --no-ask
Run again with one of:
  --set dateOrder=mdy    Month first (01/02/2025 is 2025-01-02)
  --set dateOrder=dmy    Day first (01/02/2025 is 2025-02-01)
```

After it asks, it prints the flags so the next run of the same kind of file needs no questions.

### Exit codes

`0` done, `1` the file could not be converted (the message says why), `2` bad command line, `3` a question needs an answer.

### Large files and QuickBooks Online

QuickBooks Online takes at most 1,000 rows or 350 KB per bank file upload. When a .qbo or QuickBooks Online CSV is bigger, the full file is written plus numbered parts that fit.

## Use it from code

```js
import { convert } from './index.js';
import fs from 'node:fs';

const out = convert('auto', fs.readFileSync('bank.csv', 'utf8'), 'qfx', { accountType: 'checking' });
fs.writeFileSync(out.filename, out.content);
```

`API.md` covers the functions, `OPTIONS.md` every id and option, `FORMATS.md` the format rules and where each one comes from.

## Tests

```
npm test
```

## Licence

MIT. Some test fixtures are published bank samples; `NOTICES.md` lists them and their sources.

Made by BooksReady, https://booksready.org. Source: https://github.com/booksready/booksready-cli. Questions: hello@booksready.org
