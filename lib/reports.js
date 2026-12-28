'use strict';
/*
 * Reports: Profit & Loss, GST/HST report, dashboard figures, CSV rows.
 * Dates are 'YYYY-MM-DD' strings; range checks are inclusive string compares.
 * Invoice revenue is accrual: invoices count when issued (status sent/paid/overdue),
 * drafts and cancelled invoices never count. Revenue and expenses in the P&L are
 * pre-tax amounts (sales tax is not income; expense tax is a recoverable ITC).
 */
const { computeInvoice, computeBill, splitTax, todayString, diffDays, addMonths, addDays } = require('./tax');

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

/* Bills that count in reports: recorded (not draft, not cancelled), by issue date. */
function issuedBills(data, from, to) {
  return (data.bills || []).filter(b =>
    b.storedStatus !== 'draft' && b.storedStatus !== 'cancelled' && inRange(b.issueDate, from, to));
}

function computePL(data, from, to, today) {
  const t = today || todayString();
  let invoiceRevenueCents = 0;
  for (const inv of issuedInvoices(data, from, to)) {
    // Revenue is net of any discount given (discounted subtotal).
    invoiceRevenueCents += computeInvoice(inv, t).discountedSubtotalCents;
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
  // Bills: each line is an expense in its category, counted once, on the
  // bill's issue date (accrual). Bills and manual expenses are separate
  // record types, so summing both never double-counts one entry.
  for (const bill of issuedBills(data, from, to)) {
    const c = computeBill(bill, t);
    for (const line of c.lines) {
      const cat = line.category || 'Other';
      byCategory[cat] = (byCategory[cat] || 0) + line.discountedAmountCents;
      expensesCents += line.discountedAmountCents;
    }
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
  // ITC also includes the GST/HST (federal) part of the tax paid on bills.
  // The provincial part of a bill's tax is not an ITC and is not counted.
  for (const bill of issuedBills(data, from, to)) {
    itcCents += splitTax(computeBill(bill, t)).federalCents;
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
    for (const bill of data.bills || []) {
      if (bill.storedStatus === 'cancelled') continue;
      for (const p of bill.payments || []) {
        if (inRange(p.date, range.from, range.to)) cents += Math.round(Number(p.amountCents) || 0);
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

  let billsOutstandingCents = 0;
  let billsOverdueCount = 0;
  let billsOverdueCents = 0;
  for (const bill of data.bills || []) {
    if (bill.storedStatus === 'draft' || bill.storedStatus === 'cancelled') continue;
    const c = computeBill(bill, t);
    if (c.balanceCents > 0) {
      billsOutstandingCents += c.balanceCents;
      if (c.status === 'overdue') { billsOverdueCount += 1; billsOverdueCents += c.balanceCents; }
    }
  }

  const quarterTax = computeTaxReport(data, quarter.from, quarter.to, t);

  // Last 6 months of money in / out (v4 dashboard chart). Deliberately
  // computed with the very same moneyIn/moneyOut closures as the cards
  // above, so the current month's bars always equal the card figures.
  const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const monthly = [];
  for (let i = 5; i >= 0; i--) {
    const r = monthRange(addMonths(t, -i));
    monthly.push({
      from: r.from, to: r.to,
      label: MONTH_LABELS[Number(r.from.slice(5, 7)) - 1],
      moneyInCents: moneyIn(r),
      moneyOutCents: moneyOut(r),
    });
  }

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
  for (const bill of data.bills || []) {
    const c = computeBill(bill, t);
    activity.push({ kind: 'bill', date: bill.issueDate, createdAt: bill.createdAt || '', label: `Bill ${bill.number || ''} — ${bill.vendorName || 'Vendor'}`, amountCents: -c.totalCents, status: c.status === 'draft' ? 'draft' : '' });
    for (const p of bill.payments || []) {
      activity.push({ kind: 'billpayment', date: p.date, createdAt: p.createdAt || '', label: `Bill payment — ${bill.vendorName || 'Vendor'}`, amountCents: -Math.round(Number(p.amountCents) || 0), status: '' });
    }
  }
  activity.sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.createdAt || '').localeCompare(a.createdAt || ''));

  // Cash-flow outlook (v5): open balances already overdue, plus those
  // falling due in the next 30 days — money in, money out, and the net.
  const horizon = addDays(t, 30);
  let cfInCents = 0, cfOutCents = 0, cfOverdueInCents = 0, cfOverdueOutCents = 0;
  for (const inv of data.invoices || []) {
    if (inv.storedStatus !== 'sent') continue;
    const c = computeInvoice(inv, t);
    if (c.balanceCents <= 0) continue;
    if (c.status === 'overdue') cfOverdueInCents += c.balanceCents;
    else if (inv.dueDate && inv.dueDate <= horizon) cfInCents += c.balanceCents;
  }
  for (const bill of data.bills || []) {
    if (bill.storedStatus === 'draft' || bill.storedStatus === 'cancelled') continue;
    const c = computeBill(bill, t);
    if (c.balanceCents <= 0) continue;
    if (c.status === 'overdue') cfOverdueOutCents += c.balanceCents;
    else if (bill.dueDate && bill.dueDate <= horizon) cfOutCents += c.balanceCents;
  }
  const cashflow = { days: 30, inCents: cfInCents, outCents: cfOutCents,
    overdueInCents: cfOverdueInCents, overdueOutCents: cfOverdueOutCents,
    netCents: (cfInCents + cfOverdueInCents) - (cfOutCents + cfOverdueOutCents) };

  return {
    today: t,
    month: { from: month.from, to: month.to, moneyInCents: moneyIn(month), moneyOutCents: moneyOut(month) },
    quarter: { from: quarter.from, to: quarter.to, moneyInCents: moneyIn(quarter), moneyOutCents: moneyOut(quarter) },
    outstandingCents,
    overdueCount,
    overdueCents,
    billsOutstandingCents,
    billsOverdueCount,
    billsOverdueCents,
    quarterTaxNetCents: quarterTax.netOwingCents,
    cashflow,
    monthly,
    recentActivity: activity.slice(0, 8),
  };
}

/*
 * Snapshot (v2) — a deliberately simple, cash-flavoured picture as of a
 * date. It is NOT a formal accrual balance sheet; every line is labelled in
 * plain words on the page that shows it:
 *  - bankCents:       invoice payments received + other income taken in,
 *                     minus expenses paid and bill payments made (all time
 *                     up to the as-of date)
 *  - receivablesCents: unpaid balances on issued invoices
 *  - payablesCents:   unpaid balances on recorded bills
 *  - netCents:        bank + receivables - payables
 */
function computeSnapshot(data, asOf, today) {
  const t = today || todayString();
  const upto = asOf || t;
  let paymentsReceivedCents = 0;
  let receivablesCents = 0;
  for (const inv of data.invoices || []) {
    if (inv.storedStatus === 'cancelled') continue;
    for (const p of inv.payments || []) {
      if (!p.date || p.date <= upto) paymentsReceivedCents += Math.round(Number(p.amountCents) || 0);
    }
    if (inv.storedStatus === 'sent' && (!inv.issueDate || inv.issueDate <= upto)) {
      const c = computeInvoice(inv, t);
      if (c.balanceCents > 0) receivablesCents += c.balanceCents;
    }
  }
  let incomeReceivedCents = 0;
  for (const inc of data.incomes || []) {
    if (inc.date && inc.date <= upto) {
      incomeReceivedCents += (Math.round(Number(inc.preTaxCents) || 0) + Math.round(Number(inc.taxCents) || 0));
    }
  }
  let expensesPaidCents = 0;
  for (const exp of data.expenses || []) {
    if (exp.date && exp.date <= upto) {
      expensesPaidCents += (Math.round(Number(exp.preTaxCents) || 0) + Math.round(Number(exp.taxCents) || 0));
    }
  }
  let billPaymentsCents = 0;
  let payablesCents = 0;
  for (const bill of data.bills || []) {
    if (bill.storedStatus === 'cancelled') continue;
    for (const p of bill.payments || []) {
      if (!p.date || p.date <= upto) billPaymentsCents += Math.round(Number(p.amountCents) || 0);
    }
    if (bill.storedStatus !== 'draft' && (!bill.issueDate || bill.issueDate <= upto)) {
      const c = computeBill(bill, t);
      if (c.balanceCents > 0) payablesCents += c.balanceCents;
    }
  }
  const bankCents = paymentsReceivedCents + incomeReceivedCents - expensesPaidCents - billPaymentsCents;
  return {
    asOf: upto,
    paymentsReceivedCents,
    incomeReceivedCents,
    expensesPaidCents,
    billPaymentsCents,
    bankCents,
    receivablesCents,
    payablesCents,
    netCents: bankCents + receivablesCents - payablesCents,
  };
}

/*
 * Aged receivables (v2): unpaid issued invoices grouped by customer into
 * Current (not yet due) / 1-30 / 31-60 / 61-90 / 90+ days overdue buckets,
 * by balance. An invoice with no due date counts as Current.
 */
const AGED_BUCKETS = ['current', 'd1_30', 'd31_60', 'd61_90', 'd90plus'];

function agedBucket(daysOverdue) {
  if (daysOverdue <= 0) return 'current';
  if (daysOverdue <= 30) return 'd1_30';
  if (daysOverdue <= 60) return 'd31_60';
  if (daysOverdue <= 90) return 'd61_90';
  return 'd90plus';
}

function emptyBuckets() {
  return { current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90plus: 0 };
}

function computeAgedReceivables(data, today) {
  const t = today || todayString();
  const byCustomer = new Map();
  const totals = emptyBuckets();
  let totalCents = 0;
  for (const inv of data.invoices || []) {
    if (inv.storedStatus !== 'sent') continue;
    const c = computeInvoice(inv, t);
    if (c.balanceCents <= 0) continue;
    const days = inv.dueDate ? diffDays(inv.dueDate, t) : 0;
    const bucket = agedBucket(days);
    const key = inv.customerId || inv.customerName || '';
    if (!byCustomer.has(key)) {
      byCustomer.set(key, { customerId: inv.customerId || '', customerName: inv.customerName || '', buckets: emptyBuckets(), totalCents: 0 });
    }
    const row = byCustomer.get(key);
    row.buckets[bucket] += c.balanceCents;
    row.totalCents += c.balanceCents;
    totals[bucket] += c.balanceCents;
    totalCents += c.balanceCents;
  }
  const rows = Array.from(byCustomer.values()).sort((a, b) => b.totalCents - a.totalCents);
  return { today: t, rows, totals, totalCents };
}

/*
 * Customer statement (v2).
 *  - mode 'outstanding': every unpaid issued invoice for the customer, with
 *    totals of what was billed, what was paid, and the balance still owing.
 *  - mode 'activity': invoices issued and payments received inside the date
 *    range, in date order, with a running balance (invoices add, payments
 *    subtract; the running balance starts at 0 for the chosen range).
 */
function computeStatement(data, customerId, mode, from, to, today) {
  const t = today || todayString();
  const customer = (data.customers || []).find(c => c.id === customerId) || null;
  const invoices = (data.invoices || []).filter(inv =>
    inv.customerId === customerId && inv.storedStatus !== 'cancelled' && inv.storedStatus !== 'draft');

  if (mode === 'activity') {
    const events = [];
    for (const inv of invoices) {
      const c = computeInvoice(inv, t);
      if (inRange(inv.issueDate, from, to)) {
        events.push({ date: inv.issueDate, label: `Invoice ${inv.number}`, kind: 'invoice', amountCents: c.totalCents });
      }
      for (const p of inv.payments || []) {
        if (inRange(p.date, from, to)) {
          events.push({ date: p.date, label: `Payment — Invoice ${inv.number} (${p.method || 'payment'})`, kind: 'payment', amountCents: -Math.round(Number(p.amountCents) || 0) });
        }
      }
    }
    events.sort((a, b) => (a.date || '').localeCompare(b.date || ''));
    let running = 0;
    const rows = events.map(e => { running += e.amountCents; return Object.assign({}, e, { balanceCents: running }); });
    return { mode, customer, from: from || '', to: to || '', rows, balanceCents: running };
  }

  // outstanding
  const rows = [];
  let totalCents = 0;
  let paidCents = 0;
  let balanceCents = 0;
  for (const inv of invoices) {
    const c = computeInvoice(inv, t);
    if (c.balanceCents <= 0) continue;
    rows.push({
      date: inv.issueDate, dueDate: inv.dueDate || '', number: inv.number, status: c.status,
      totalCents: c.totalCents, paidCents: c.paidCents, balanceCents: c.balanceCents,
    });
    totalCents += c.totalCents;
    paidCents += c.paidCents;
    balanceCents += c.balanceCents;
  }
  rows.sort((a, b) => (a.date || '').localeCompare(b.date || ''));
  return { mode: 'outstanding', customer, rows, totalCents, paidCents, balanceCents };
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
  for (const bill of issuedBills(data, from, to)) {
    const c = computeBill(bill, t);
    const cats = Array.from(new Set(c.lines.map(l => l.category || 'Other'))).join('; ');
    rows.push(['Bill', bill.issueDate, bill.number || '', bill.vendorName || '', cats, dollars(-c.discountedSubtotalCents), dollars(-c.taxCents), dollars(-c.totalCents)]);
  }
  rows.sort((a, b) => String(a[1]).localeCompare(String(b[1])));
  return rows;
}

function toCSV(rows) {
  return rows.map(r => r.map(csvEscape).join(',')).join('\n') + '\n';
}


/*
 * Aged payables (v2.8): the mirror of aged receivables for bills — what the
 * business owes vendors, grouped by vendor into the same overdue buckets,
 * by balance. Draft and cancelled bills never count.
 */
function computeAgedPayables(data, today) {
  const t = today || todayString();
  const byVendor = new Map();
  const totals = emptyBuckets();
  let totalCents = 0;
  for (const bill of data.bills || []) {
    if (bill.storedStatus === 'draft' || bill.storedStatus === 'cancelled') continue;
    const c = computeBill(bill, t);
    if (c.balanceCents <= 0) continue;
    const days = bill.dueDate ? diffDays(bill.dueDate, t) : 0;
    const bucket = agedBucket(days);
    const vendor = (data.vendors || []).find(v => v.id === bill.vendorId);
    const key = bill.vendorId || bill.vendorName || '';
    if (!byVendor.has(key)) {
      byVendor.set(key, { vendorId: bill.vendorId || '', vendorName: bill.vendorName || (vendor ? vendor.name : ''), buckets: emptyBuckets(), totalCents: 0 });
    }
    const row = byVendor.get(key);
    row.buckets[bucket] += c.balanceCents;
    row.totalCents += c.balanceCents;
    totals[bucket] += c.balanceCents;
    totalCents += c.balanceCents;
  }
  const rows = Array.from(byVendor.values()).sort((a, b) => b.totalCents - a.totalCents);
  return { today: t, rows, totals, totalCents };
}

/*
 * Balance sheet (v2.8), as of a date, built from the same figures as the
 * snapshot: Assets = money in the bank + what customers owe + any GST/HST
 * refund expected. Liabilities = what vendors are owed + GST/HST owing to
 * the CRA (cumulative). Equity is the balancing figure — everything the
 * business is worth after debts, for a simple one-book system.
 */
function computeBalanceSheet(data, asOf, today) {
  const t = today || todayString();
  const upto = asOf || t;
  const snap = computeSnapshot(data, upto, t);
  const taxAll = computeTaxReport(data, '', upto, t);
  const taxRefundCents = taxAll.netOwingCents < 0 ? -taxAll.netOwingCents : 0;
  const taxOwingCents = taxAll.netOwingCents > 0 ? taxAll.netOwingCents : 0;
  const totalAssetsCents = snap.bankCents + snap.receivablesCents + taxRefundCents;
  const totalLiabilitiesCents = snap.payablesCents + taxOwingCents;
  return {
    asOf: upto,
    assets: { bankCents: snap.bankCents, receivablesCents: snap.receivablesCents, taxRefundCents },
    totalAssetsCents,
    liabilities: { payablesCents: snap.payablesCents, taxOwingCents },
    totalLiabilitiesCents,
    equityCents: totalAssetsCents - totalLiabilitiesCents,
  };
}

/*
 * Cash flow (v2.8) for a period, on a cash basis: money that actually moved.
 * In = invoice payments received + other income. Out = expenses paid + bill
 * payments. Opening/closing bank come from the snapshot so the period ties
 * out: opening + net = closing. `monthly` feeds the money in/out chart.
 */
function computeCashFlow(data, from, to, today) {
  const t = today || todayString();
  let paymentsInCents = 0, otherIncomeInCents = 0, expensesOutCents = 0, billPaymentsOutCents = 0;
  const byMonth = new Map();
  const addMonth = (dateStr, inC, outC) => {
    const k = (dateStr || '').slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(k)) return;
    const m = byMonth.get(k) || { key: k, moneyInCents: 0, moneyOutCents: 0 };
    m.moneyInCents += inC; m.moneyOutCents += outC;
    byMonth.set(k, m);
  };
  for (const inv of data.invoices || []) {
    if (inv.storedStatus === 'cancelled') continue;
    for (const pay of inv.payments || []) {
      if (!inRange(pay.date, from, to)) continue;
      const amt = Math.round(Number(pay.amountCents) || 0);
      paymentsInCents += amt; addMonth(pay.date, amt, 0);
    }
  }
  for (const inc of data.incomes || []) {
    if (!inRange(inc.date, from, to)) continue;
    const amt = Math.round(Number(inc.preTaxCents) || 0) + Math.round(Number(inc.taxCents) || 0);
    otherIncomeInCents += amt; addMonth(inc.date, amt, 0);
  }
  for (const exp of data.expenses || []) {
    if (!inRange(exp.date, from, to)) continue;
    const amt = Math.round(Number(exp.preTaxCents) || 0) + Math.round(Number(exp.taxCents) || 0);
    expensesOutCents += amt; addMonth(exp.date, 0, amt);
  }
  for (const bill of data.bills || []) {
    if (bill.storedStatus === 'cancelled') continue;
    for (const pay of bill.payments || []) {
      if (!inRange(pay.date, from, to)) continue;
      const amt = Math.round(Number(pay.amountCents) || 0);
      billPaymentsOutCents += amt; addMonth(pay.date, 0, amt);
    }
  }
  const moneyInCents = paymentsInCents + otherIncomeInCents;
  const moneyOutCents = expensesOutCents + billPaymentsOutCents;
  const openingBankCents = from ? computeSnapshot(data, addDays(from, -1), t).bankCents : 0;
  const closingBankCents = computeSnapshot(data, to || t, t).bankCents;
  // Continuous monthly series for the chart: from the range start (or the
  // earliest activity / six months back) to the range end, gaps filled.
  const endKey = (to || t).slice(0, 7);
  let startKey = from ? from.slice(0, 7) : '';
  if (!startKey) {
    const keys = Array.from(byMonth.keys()).sort();
    startKey = keys.length ? keys[0] : endKey;
    // keep at most the last 6 months when no range was chosen
    const sixBack = addMonths(endKey + '-01', -5).slice(0, 7);
    if (startKey < sixBack) startKey = sixBack;
  }
  const monthly = [];
  let cursor = startKey;
  for (let i = 0; i < 24 && cursor <= endKey; i++) {
    monthly.push(byMonth.get(cursor) || { key: cursor, moneyInCents: 0, moneyOutCents: 0 });
    cursor = addMonths(cursor + '-01', 1).slice(0, 7);
  }
  return {
    from, to,
    paymentsInCents, otherIncomeInCents, moneyInCents,
    expensesOutCents, billPaymentsOutCents, moneyOutCents,
    netCents: moneyInCents - moneyOutCents,
    openingBankCents, closingBankCents,
    monthly,
  };
}

/* Income by customer (v2.8): issued invoices in the period, grouped. */
function computeIncomeByCustomer(data, from, to, today) {
  const t = today || todayString();
  const by = new Map();
  for (const inv of issuedInvoices(data, from, to)) {
    const c = computeInvoice(inv, t);
    const customer = (data.customers || []).find(x => x.id === inv.customerId);
    const key = inv.customerId || inv.customerName || '';
    if (!by.has(key)) by.set(key, { customerId: inv.customerId || '', customerName: inv.customerName || (customer ? customer.name : ''), invoiceCount: 0, revenueCents: 0, taxCents: 0, totalCents: 0 });
    const r = by.get(key);
    r.invoiceCount += 1;
    r.revenueCents += c.discountedSubtotalCents;
    r.taxCents += c.taxCents;
    r.totalCents += c.totalCents;
  }
  const rows = Array.from(by.values()).sort((a, b) => b.revenueCents - a.revenueCents);
  return { from, to, rows, totalRevenueCents: rows.reduce((s2, r) => s2 + r.revenueCents, 0), totalCents: rows.reduce((s2, r) => s2 + r.totalCents, 0) };
}

/* Purchases by vendor (v2.8): recorded bills in the period, grouped. */
function computePurchasesByVendor(data, from, to, today) {
  const t = today || todayString();
  const by = new Map();
  for (const bill of issuedBills(data, from, to)) {
    const c = computeBill(bill, t);
    const vendor = (data.vendors || []).find(v => v.id === bill.vendorId);
    const key = bill.vendorId || bill.vendorName || '';
    if (!by.has(key)) by.set(key, { vendorId: bill.vendorId || '', vendorName: bill.vendorName || (vendor ? vendor.name : ''), billCount: 0, purchasesCents: 0, taxCents: 0, totalCents: 0 });
    const r = by.get(key);
    r.billCount += 1;
    r.purchasesCents += c.discountedSubtotalCents;
    r.taxCents += c.taxCents;
    r.totalCents += c.totalCents;
  }
  const rows = Array.from(by.values()).sort((a, b) => b.purchasesCents - a.purchasesCents);
  return { from, to, rows, totalPurchasesCents: rows.reduce((s2, r) => s2 + r.purchasesCents, 0), totalCents: rows.reduce((s2, r) => s2 + r.totalCents, 0) };
}

module.exports = {
  EXPENSE_CATEGORIES,
  inRange,
  issuedInvoices,
  issuedBills,
  computePL,
  computeTaxReport,
  monthRange,
  quarterRange,
  yearRange,
  computeDashboard,
  computeSnapshot,
  computeAgedReceivables,
  computeAgedPayables,
  computeBalanceSheet,
  computeCashFlow,
  computeIncomeByCustomer,
  computePurchasesByVendor,
  computeStatement,
  AGED_BUCKETS,
  transactionRows,
  toCSV,
  dollars,
};
