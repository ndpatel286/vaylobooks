'use strict';
/*
 * Chart of accounts + reconciliation (v2.11).
 *
 * VayloBooks keeps one set of books, so the chart of accounts is derived
 * from the records the user already has: bank and receivables/payables come
 * from the snapshot, tax from the cumulative GST/HST report, income and
 * expense accounts from the all-time profit & loss, and owner's equity is
 * the balancing figure — the same construction as the balance sheet, so the
 * chart always ties to it: Assets = Liabilities + Equity.
 *
 * Reconciliation works on money movements (the same cash events the
 * snapshot's bank figure is built from). Each movement can be ticked off
 * ("reconciled") when it is matched against the real bank statement.
 */

const tax = require('./tax');
const reports = require('./reports');

function moneyMovements(data) {
  const rows = [];
  for (const inv of data.invoices || []) {
    if (inv.storedStatus === 'cancelled') continue;
    for (const p of inv.payments || []) {
      rows.push({
        kind: 'invoicePayment', id: inv.id, paymentId: p.id || '', date: p.date || '',
        label: 'Payment received — ' + (inv.number || 'Invoice') + (inv.customerName ? ' · ' + inv.customerName : ''),
        amountCents: Math.round(Number(p.amountCents) || 0),
        reconciled: p.reconciled === true,
      });
    }
  }
  for (const inc of data.incomes || []) {
    rows.push({
      kind: 'income', id: inc.id, paymentId: '', date: inc.date || '',
      label: 'Other income — ' + (inc.source || 'Income'),
      amountCents: Math.round(Number(inc.preTaxCents) || 0) + Math.round(Number(inc.taxCents) || 0),
      reconciled: inc.reconciled === true,
    });
  }
  for (const exp of data.expenses || []) {
    rows.push({
      kind: 'expense', id: exp.id, paymentId: '', date: exp.date || '',
      label: 'Expense — ' + (exp.vendor || 'Expense') + (exp.category ? ' · ' + exp.category : ''),
      amountCents: -(Math.round(Number(exp.preTaxCents) || 0) + Math.round(Number(exp.taxCents) || 0)),
      reconciled: exp.reconciled === true,
    });
  }
  for (const bill of data.bills || []) {
    if (bill.storedStatus === 'cancelled') continue;
    for (const p of bill.payments || []) {
      rows.push({
        kind: 'billPayment', id: bill.id, paymentId: p.id || '', date: p.date || '',
        label: 'Bill payment — ' + (bill.number || 'Bill') + (bill.vendorName ? ' · ' + bill.vendorName : ''),
        amountCents: -Math.round(Number(p.amountCents) || 0),
        reconciled: p.reconciled === true,
      });
    }
  }
  rows.sort((a, b) => String(b.date).localeCompare(String(a.date)) || String(a.label).localeCompare(String(b.label)));
  return rows;
}

function computeReconciliation(data, today) {
  const t = today || tax.todayString();
  const snap = reports.computeSnapshot(data, t, t);
  const moves = moneyMovements(data);
  const reconciledCents = moves.filter(m => m.reconciled).reduce((s, m) => s + m.amountCents, 0);
  return {
    bankCents: snap.bankCents,
    reconciledCents,
    unreconciledCents: snap.bankCents - reconciledCents,
    count: moves.length,
    reconciledCount: moves.filter(m => m.reconciled).length,
    movements: moves,
  };
}

function computeChartOfAccounts(data, today) {
  const t = today || tax.todayString();
  const snap = reports.computeSnapshot(data, t, t);
  const pl = reports.computePL(data, '', '', t);
  const taxAll = reports.computeTaxReport(data, '', '', t);
  const bs = reports.computeBalanceSheet(data, t, t);
  const accounts = [];
  accounts.push({ code: '1000', name: 'Bank / cash', type: 'Asset', balanceCents: snap.bankCents });
  accounts.push({ code: '1100', name: 'Accounts receivable — customers owe you', type: 'Asset', balanceCents: snap.receivablesCents });
  if (taxAll.netOwingCents < 0) {
    accounts.push({ code: '1200', name: 'GST/HST refund expected', type: 'Asset', balanceCents: -taxAll.netOwingCents });
  }
  accounts.push({ code: '2000', name: 'Accounts payable — you owe vendors', type: 'Liability', balanceCents: snap.payablesCents });
  if (taxAll.netOwingCents > 0) {
    accounts.push({ code: '2100', name: 'GST/HST owing to the CRA', type: 'Liability', balanceCents: taxAll.netOwingCents });
  }
  accounts.push({ code: '3000', name: "Owner's equity", type: 'Equity', balanceCents: bs.equityCents });
  accounts.push({ code: '4000', name: 'Sales revenue', type: 'Income', balanceCents: pl.invoiceRevenueCents });
  accounts.push({ code: '4100', name: 'Other income', type: 'Income', balanceCents: pl.otherIncomeCents });
  Object.keys(pl.expensesByCategory).sort().forEach((cat, i) => {
    accounts.push({ code: String(5000 + i * 10), name: cat, type: 'Expense', balanceCents: pl.expensesByCategory[cat] });
  });
  const totals = { Asset: 0, Liability: 0, Equity: 0, Income: 0, Expense: 0 };
  for (const a of accounts) totals[a.type] += a.balanceCents;
  return { asOf: t, accounts, totals, netProfitCents: pl.netProfitCents };
}

module.exports = { moneyMovements, computeReconciliation, computeChartOfAccounts };
