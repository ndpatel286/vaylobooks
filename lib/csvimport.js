'use strict';
/*
 * Bank / credit-card statement CSV import (v4).
 *
 * Tolerant parser for the CSV files banks and card issuers hand out:
 *  - proper quoted fields (commas, quotes and newlines inside quotes),
 *  - amounts with $ signs, thousands commas, (parentheses) or a trailing
 *    minus for negatives,
 *  - dates as YYYY-MM-DD, MM/DD/YYYY or DD-MMM-YYYY (e.g. 05-Jan-2026),
 *  - either one signed Amount column, or separate Debit/Credit columns
 *    (Withdrawal/Deposit and other common synonyms work too),
 *  - header names matched case-insensitively.
 *
 * parseStatement() returns one entry per data row:
 *   { date: 'YYYY-MM-DD' | '', description, amountCents (absolute),
 *     flow: 'out' | 'in' | null, type: 'expense' | 'income' | 'skip',
 *     ok: boolean, raw: [original cells] }
 * Rows that cannot be parsed come back ok:false, type 'skip' — the user
 * can still fix the date/amount by hand in the preview, or skip them.
 * Nothing here writes anything; the server creates records only when the
 * user confirms the import.
 */

const MONTHS = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
  january: 1, february: 2, march: 3, april: 4, june: 6, july: 7,
  august: 8, september: 9, october: 10, november: 11, december: 12,
};

/* RFC-4180-ish tokenizer: quotes, "" escapes, commas/newlines in quotes, CRLF. */
function parseCSV(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const s = String(text == null ? '' : text).replace(/^\uFEFF/, '');
  let i = 0;
  const pushField = () => { row.push(field); field = ''; };
  const pushRow = () => { pushField(); rows.push(row); row = []; };
  while (i < s.length) {
    const ch = s[i];
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQuotes = false; i++; continue;
      }
      field += ch; i++; continue;
    }
    if (ch === '"') { inQuotes = true; i++; continue; }
    if (ch === ',') { pushField(); i++; continue; }
    if (ch === '\r') { i++; continue; }
    if (ch === '\n') { pushRow(); i++; continue; }
    field += ch; i++;
  }
  if (field.length || row.length) pushRow();
  // Drop fully-empty rows (trailing newline, blank lines).
  return rows.filter(r => r.some(c => String(c).trim() !== ''));
}

function daysInMonth(y, m) {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function validDate(y, m, d) {
  if (!(y >= 1900 && y <= 2999) || m < 1 || m > 12 || d < 1) return '';
  if (d > daysInMonth(y, m)) return '';
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/* 'YYYY-MM-DD' | 'MM/DD/YYYY' | 'DD-MMM-YYYY' (and close cousins) -> 'YYYY-MM-DD' or '' */
function parseDate(value) {
  const s = String(value == null ? '' : value).trim();
  if (!s) return '';
  let m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(s);
  if (m) return validDate(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s); // MM/DD/YYYY
  if (m) return validDate(Number(m[3]), Number(m[1]), Number(m[2]));
  m = /^(\d{1,2})[- ]([A-Za-z]{3,9})[- ](\d{4})$/.exec(s); // DD-MMM-YYYY
  if (m) {
    const mon = MONTHS[m[2].toLowerCase()];
    if (mon) return validDate(Number(m[3]), mon, Number(m[1]));
    return '';
  }
  m = /^(\d{1,2})[-](\d{1,2})[-](\d{4})$/.exec(s); // MM-DD-YYYY
  if (m) return validDate(Number(m[3]), Number(m[1]), Number(m[2]));
  return '';
}

/* '$1,234.56' | '(45.00)' | '45.00-' | '-12.3' -> integer cents (signed) or null */
function parseAmount(value) {
  if (value == null) return null;
  let s = String(value).trim();
  if (!s) return null;
  let negative = false;
  if (/^\(.*\)$/.test(s)) { negative = true; s = s.slice(1, -1); }
  s = s.replace(/[$,\s]/g, '');
  if (/^-/.test(s)) { negative = true; s = s.slice(1); }
  if (/^\+/.test(s)) s = s.slice(1);
  if (/-$/.test(s)) { negative = true; s = s.slice(0, -1); }
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const cents = Math.round(parseFloat(s) * 100);
  if (!Number.isFinite(cents)) return null;
  return negative ? -cents : cents;
}

const HEADER_SYNONYMS = {
  date: ['date', 'transaction date', 'trans date', 'posted date', 'posting date', 'value date'],
  description: ['description', 'memo', 'name', 'details', 'detail', 'payee', 'transaction', 'narrative', 'particulars', 'merchant'],
  amount: ['amount', 'value', 'total', 'transaction amount', 'amt'],
  debit: ['debit', 'debits', 'debit amount', 'withdrawal', 'withdrawals', 'withdrawal amount', 'money out', 'paid out'],
  credit: ['credit', 'credits', 'credit amount', 'deposit', 'deposits', 'deposit amount', 'money in', 'paid in'],
};

function normalizeHeader(cell) {
  return String(cell == null ? '' : cell).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/*
 * Find the header row (within the first few rows) and map its columns.
 * Returns { headerIndex, columns: { date, description, amount, debit, credit } }
 * with column indexes or -1, or null when no usable header exists.
 */
function detectColumns(rows) {
  const limit = Math.min(rows.length, 5);
  for (let h = 0; h < limit; h++) {
    const cells = rows[h].map(normalizeHeader);
    const columns = { date: -1, description: -1, amount: -1, debit: -1, credit: -1 };
    for (const key of Object.keys(HEADER_SYNONYMS)) {
      for (let c = 0; c < cells.length; c++) {
        if (HEADER_SYNONYMS[key].includes(cells[c])) { columns[key] = c; break; }
      }
    }
    const hasMoney = columns.amount !== -1 || (columns.debit !== -1 || columns.credit !== -1);
    if (columns.date !== -1 && hasMoney) return { headerIndex: h, columns };
  }
  return null;
}

function parseStatement(text) {
  const all = parseCSV(text);
  const detected = detectColumns(all);
  if (!detected) return { headerFound: false, rows: [] };
  const { headerIndex, columns } = detected;
  const rows = [];
  for (let i = headerIndex + 1; i < all.length; i++) {
    const cells = all[i];
    const get = idx => (idx >= 0 && idx < cells.length ? String(cells[idx]) : '');
    const date = parseDate(get(columns.date));
    const description = get(columns.description).trim();
    let amountCents = null;
    let flow = null;
    if (columns.debit !== -1 || columns.credit !== -1) {
      const debit = columns.debit !== -1 ? parseAmount(get(columns.debit)) : null;
      const credit = columns.credit !== -1 ? parseAmount(get(columns.credit)) : null;
      if (debit !== null && debit !== 0) { amountCents = Math.abs(debit); flow = 'out'; }
      else if (credit !== null && credit !== 0) { amountCents = Math.abs(credit); flow = 'in'; }
    } else if (columns.amount !== -1) {
      const signed = parseAmount(get(columns.amount));
      if (signed !== null && signed !== 0) {
        amountCents = Math.abs(signed);
        flow = signed < 0 ? 'out' : 'in';
      }
    }
    const ok = !!(date && amountCents !== null && amountCents > 0);
    rows.push({
      date,
      description,
      amountCents: amountCents || 0,
      flow,
      type: ok ? (flow === 'in' ? 'income' : 'expense') : 'skip',
      ok,
      raw: cells,
    });
  }
  return { headerFound: true, rows };
}

/* Words of 4+ letters, lowercased — enough for a "looks like the same vendor" hint. */
function descTokens(s) {
  return new Set(String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 4));
}

function descriptionsSimilar(a, b) {
  const ta = descTokens(a);
  const tb = descTokens(b);
  if (!ta.size || !tb.size) return false;
  for (const w of ta) if (tb.has(w)) return true;
  return false;
}

/*
 * Duplicate warning: an existing expense or income on the same date for
 * the same total amount (before-tax + tax, i.e. what a statement shows).
 * Returns { kind: 'expense' | 'income', id, similarDescription } or null.
 */
function findDuplicate(row, data) {
  if (!row || !row.date || !(row.amountCents > 0)) return null;
  for (const exp of data.expenses || []) {
    const total = Math.round(Number(exp.preTaxCents) || 0) + Math.round(Number(exp.taxCents) || 0);
    if (exp.date === row.date && total === row.amountCents) {
      return { kind: 'expense', id: exp.id, similarDescription: descriptionsSimilar(row.description, exp.vendor || exp.note || '') };
    }
  }
  for (const inc of data.incomes || []) {
    const total = Math.round(Number(inc.preTaxCents) || 0) + Math.round(Number(inc.taxCents) || 0);
    if (inc.date === row.date && total === row.amountCents) {
      return { kind: 'income', id: inc.id, similarDescription: descriptionsSimilar(row.description, inc.source || inc.note || '') };
    }
  }
  return null;
}

module.exports = { parseCSV, parseDate, parseAmount, detectColumns, parseStatement, findDuplicate, descriptionsSimilar };
