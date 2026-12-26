'use strict';
/*
 * Reports: Profit & Loss, GST/HST report, dashboard figures, CSV rows.
 * Dates are 'YYYY-MM-DD' strings; range checks are inclusive string compares.
 * Invoice revenue is accrual: invoices count when issued (status sent/paid/overdue),
 * drafts and cancelled invoices never count. Revenue and expenses in the P&L are
 * pre-tax amounts (sales tax is not income; expense tax is a recoverable ITC).
 */
const { computeInvoice, splitTax, todayString } = require('./tax');

const EXPENSE_CATEGORIES = [
  'Advertising', 'Bank fees', 'Insurance', 'Meals', 'Office supplies', 'Rent',
  'Software', 'Subcontractors', 'Supplies', 'Travel', 'Utilities', 'Vehicle', 'Other',
];

function inRange(dateStr, from, to) {
  if (!dateStr) return false;
  if (from && dateStr < from) return false;
  if (to && dateStr > to) return false;
  return true;
}

function issuedInvoices(data, from, to) {
  return (data.invoices || []).filter(inv =>
    inv.storedStatus === 'sent' && inRange(inv.issueDate, from, to));
}

function computePL(data, from, to, today) {
  const t = today || todayString();
  let invoiceRevenueCents = 0;
  for (const inv of issuedInvoices(data, from, to)) {
    invoiceRevenueCents += computeInvoice(inv, t).subtotalCents;
  }
  let otherIncomeCents = 0;
  for (const inc of data.incomes || []) {
    if (inRange(inc.date, from, to)) otherIncomeCents += Math.round(Number(inc.preTaxCents) || 0);
  }
  const byCategory = {};
  let expensesCents = 0;
  for (const exp of data.expenses || []) {
    if (!inRange(exp.date, from, to)) continue;
    const cat = exp.category || 'Other';
    const amt = Math.round(Number(exp.preTaxCents) || 0);
    byCategory[cat] = (byCategory[cat] || 0) + amt;
    expensesCents += amt;
  }
  const revenueCents = invoiceRevenueCents + otherIncomeCents;
  return {
    from, to,
    invoiceRevenueCents,
    otherIncomeCents,
    revenueCents,
    expensesByCategory: byCategory,
    expensesCents,
    netProfitCents: revenueCents - expensesCents,
  };
}

/*
 * GST/HST report for a period:
 *  - federalCollectedCents: GST/HST charged on issued invoices + tax on other income
 *  - provincialCollectedCents: PST/RST/QST charged on issued invoices (information only)
 *  - itcCents: GST/HST paid on expenses (input tax credits)
 *  - netOwingCents: federalCollected - itc (negative = refund position)
 */
function computeTaxReport(data, from, to, today) {
  const t = today || todayString();
  let federalCollectedCents = 0;
  let provincialCollectedCents = 0;
  for (const inv of issuedInvoices(data, from, to)) {
    const split = splitTax(computeInvoice(inv, t));
    federalCollectedCents += split.federalCents;
    provincialCollectedCents += split.provincialCents;
  }
  for (const inc of data.incomes || []) {
    if (inRange(inc.date, from, to)) federalCollectedCents += Math.round(Number(inc.taxCents) || 0);
  }
  let itcCents = 0;
  for (const exp of data.expenses || []) {
    if (inRange(exp.date, from, to)) itcCents += Math.round(Number(exp.taxCents) || 0);
  }
  return {
    from, to,
    federalCollectedCents,
    provincialCollectedCents,
    itcCents,
    netOwingCents: federalCollectedCents - itcCents,
  };
}

function monthRange(dateStr) {
  const [y, m] = dateStr.split('-').map(Number);
  const last = new Date(y, m, 0).getDate();
  const mm = String(m).padStart(2, '0');
  return { from: `${y}-${mm}-01`, to: `${y}-${mm}-${String(last).padStart(2, '0')}` };
}

function quarterRange(dateStr) {
  const [y, m] = dateStr.split('-').map(Number);
  const qStartMonth = Math.floor((m - 1) / 3) * 3 + 1;
  const qEndMonth = qStartMonth + 2;
  const last = new Date(y, qEndMonth, 0).getDate();
  return {
    from: `${y}-${String(qStartMonth).padStart(2, '0')}-01`,
    to: `${y}-${String(qEndMonth).padStart(2, '0')}-${String(last).padStart(2, '0')}`,
  };
}

function yearRange(dateStr) {
  const y = dateStr.split('-')[0];
  return { from: `${y}-01-01`, to: `${y}-12-31` };
}

function computeDashboard(data, today) {
  const t = today || todayString();
  const month = monthRange(t);
  const quarter = quarterRange(t);

  function moneyIn(range) {
    let cents = 0;
    for (const inv of data.invoices || []) {
      if (inv.storedStatus === 'cancelled') continue;
      for (const p of inv.payments || []) {
        if (inRange(p.date, range.from, range.to)) cents += Math.round(Number(p.amountCents) || 0);
      }
    }
    for (const inc of data.incomes || []) {
      if (inRange(inc.date, range.from, range.to)) {
        cents += (Math.round(Number(inc.preTaxCents) || 0) + Math.round(Number(inc.taxCents) || 0));
      }
    }
    return cents;
  }
  function moneyOut(range) {
    let cents = 0;
    for (const exp of data.expenses || []) {
      if (inRange(exp.date, range.from, range.to)) {
        cents += (Math.round(Number(exp.preTaxCents) || 0) + Math.round(Number(exp.taxCents) || 0));
      }
    }
    return cents;
  }

  let outstandingCents = 0;
  let overdueCount = 0;
  let overdueCents = 0;
  for (const inv of data.invoices || []) {
    if (inv.storedStatus !== 'sent') continue;
    const c = computeInvoice(inv, t);
    if (c.balanceCents > 0) {
      outstandingCents += c.balanceCents;
      if (c.status === 'overdue') { overdueCount += 1; overdueCents += c.balanceCents; }
    }
  }

  const quarterTax = computeTaxReport(data, quarter.from, quarter.to, t);

  const activity = [];
  for (const inv of data.invoices || []) {
    const c = computeInvoice(inv, t);
    activity.push({ kind: 'invoice', date: inv.issueDate, createdAt: inv.createdAt || '', label: `Invoice ${inv.number} — ${inv.customerName || 'Customer'}`, amountCents: c.totalCents, status: c.status });
    for (const p of inv.payments || []) {
      activity.push({ kind: 'payment', date: p.date, createdAt: p.createdAt || '', label: `Payment received — Invoice ${inv.number}`, amountCents: Math.round(Number(p.amountCents) || 0), status: 'paid' });
    }
  }
  for (const exp of data.expenses || []) {
    activity.push({ kind: 'expense', date: exp.date, createdAt: exp.createdAt || '', label: `Expense — ${exp.vendor || exp.category || 'Expense'}`, amountCents: -((Math.round(Number(exp.preTaxCents) || 0) + Math.round(Number(exp.taxCents) || 0))), status: '' });
  }
  for (const inc of data.incomes || []) {
    activity.push({ kind: 'income', date: inc.date, createdAt: inc.createdAt || '', label: `Income — ${inc.source || 'Other income'}`, amountCents: (Math.round(Number(inc.preTaxCents) || 0) + Math.round(Number(inc.taxCents) || 0)), status: '' });
  }
  activity.sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.createdAt || '').localeCompare(a.createdAt || ''));

  return {
    today: t,
    month: { from: month.from, to: month.to, moneyInCents: moneyIn(month), moneyOutCents: moneyOut(month) },
    quarter: { from: quarter.from, to: quarter.to, moneyInCents: moneyIn(quarter), moneyOutCents: moneyOut(quarter) },
    outstandingCents,
    overdueCount,
    overdueCents,
    quarterTaxNetCents: quarterTax.netOwingCents,
    recentActivity: activity.slice(0, 8),
  };
}

function csvEscape(v) {
  const s = String(v == null ? '' : v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function dollars(cents) {
  return (Math.round(Number(cents) || 0) / 100).toFixed(2);
}

/* Flat transaction rows for CSV export: invoices, expenses, other income. */
function transactionRows(data, from, to, today) {
  const t = today || todayString();
  const rows = [['Type', 'Date', 'Number/Source', 'Name', 'Category/Status', 'Before tax', 'Tax', 'Total']];
  for (const inv of issuedInvoices(data, from, to)) {
    const c = computeInvoice(inv, t);
    rows.push(['Invoice', inv.issueDate, inv.number, inv.customerName || '', c.status, dollars(c.subtotalCents), dollars(c.taxCents), dollars(c.totalCents)]);
  }
  for (const exp of data.expenses || []) {
    if (!inRange(exp.date, from, to)) continue;
    const pre = Math.round(Number(exp.preTaxCents) || 0);
    const tax = Math.round(Number(exp.taxCents) || 0);
    rows.push(['Expense', exp.date, '', exp.vendor || '', exp.category || 'Other', dollars(-pre), dollars(-tax), dollars(-(pre + tax))]);
  }
  for (const inc of data.incomes || []) {
    if (!inRange(inc.date, from, to)) continue;
    const pre = Math.round(Number(inc.preTaxCents) || 0);
    const tax = Math.round(Number(inc.taxCents) || 0);
    rows.push(['Income', inc.date, inc.source || '', '', '', dollars(pre), dollars(tax), dollars(pre + tax)]);
  }
  rows.sort((a, b) => String(a[1]).localeCompare(String(b[1])));
  return rows;
}

function toCSV(rows) {
  return rows.map(r => r.map(csvEscape).join(',')).join('\n') + '\n';
}

module.exports = {
  EXPENSE_CATEGORIES,
  inRange,
  issuedInvoices,
  computePL,
  computeTaxReport,
  monthRange,
  quarterRange,
  yearRange,
  computeDashboard,
  transactionRows,
  toCSV,
  dollars,
};
