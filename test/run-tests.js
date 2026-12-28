'use strict';
/*
 * VayloBooks test suite: unit vectors (tax math, reports, auth) + a full
 * HTTP smoke test against a real server on a test port with a temp data dir.
 * Run: npm test   (or: node test/run-tests.js)
 */
const assert = require('assert');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tax = require('../lib/tax');
const reports = require('../lib/reports');
const auth = require('../lib/auth');
const recurringLib = require('../lib/recurring');
const { Store } = require('../lib/store');

let passed = 0;
const failures = [];
function check(name, fn) {
  try { fn(); passed++; console.log('PASS  ' + name); }
  catch (e) { failures.push(name + ': ' + e.message); console.log('FAIL  ' + name + ' — ' + e.message); }
}
async function checkAsync(name, fn) {
  try { await fn(); passed++; console.log('PASS  ' + name); }
  catch (e) { failures.push(name + ': ' + e.message); console.log('FAIL  ' + name + ' — ' + e.message); }
}

const TODAY = tax.todayString();
const HST_ON = [{ name: 'HST', rate: 13000, federal: true }];
const QC_FULL = [{ name: 'GST', rate: 5000, federal: true }, { name: 'QST', rate: 9975, federal: false }];
const GST_ONLY = [{ name: 'GST', rate: 5000, federal: true }];

/* ---------- tax math vectors ---------- */

check('Ontario: 1 x $100.00 at HST 13% -> tax $13.00, total $113.00', () => {
  const c = tax.computeInvoice({ storedStatus: 'sent', dueDate: '2999-01-01', payments: [],
    lines: [{ description: 'Work', qty: 1, unitPriceCents: 10000, taxComponents: HST_ON }] }, TODAY);
  assert.strictEqual(c.subtotalCents, 10000);
  assert.strictEqual(c.taxCents, 1300);
  assert.strictEqual(c.totalCents, 11300);
});

check('Quebec: $200.00 with GST 5% + QST 9.975% -> GST $10.00, QST $19.95, total $229.95', () => {
  const c = tax.computeInvoice({ storedStatus: 'sent', dueDate: '2999-01-01', payments: [],
    lines: [{ description: 'Work', qty: 1, unitPriceCents: 20000, taxComponents: QC_FULL }] }, TODAY);
  const gst = c.taxBreakdown.find(b => b.name === 'GST');
  const qst = c.taxBreakdown.find(b => b.name === 'QST');
  assert.strictEqual(gst.taxCents, 1000);
  assert.strictEqual(qst.taxCents, 1995);
  assert.strictEqual(c.taxCents, 2995);
  assert.strictEqual(c.totalCents, 22995);
  const split = tax.splitTax(c);
  assert.strictEqual(split.federalCents, 1000);
  assert.strictEqual(split.provincialCents, 1995);
});

check('Multi-line mixed rates: per-line rounding sums correctly', () => {
  // Line 1: 3 x $33.33 = $99.99 at HST 13% -> round(99.99 * .13) = $13.00
  // Line 2: 2 x $10.05 = $20.10 at GST 5%  -> round(20.10 * .05) = $1.01 (100.5c rounds up)
  // Line 3: 1 x $0.01 at HST 13%           -> round(0.13c) = $0.00
  const c = tax.computeInvoice({ storedStatus: 'sent', dueDate: '2999-01-01', payments: [],
    lines: [
      { description: 'A', qty: 3, unitPriceCents: 3333, taxComponents: HST_ON },
      { description: 'B', qty: 2, unitPriceCents: 1005, taxComponents: GST_ONLY },
      { description: 'C', qty: 1, unitPriceCents: 1, taxComponents: HST_ON },
    ] }, TODAY);
  assert.strictEqual(c.lines[0].taxCents, 1300);
  assert.strictEqual(c.lines[1].taxCents, 101);
  assert.strictEqual(c.lines[2].taxCents, 0);
  assert.strictEqual(c.subtotalCents, 12010);
  assert.strictEqual(c.taxCents, 1401);
  assert.strictEqual(c.totalCents, 13411);
});

check('Tax table: all 13 provinces/territories present with expected headline rates', () => {
  const total = code => tax.TAX_TABLE[code].components.reduce((s, c) => s + c.rate, 0);
  assert.strictEqual(Object.keys(tax.TAX_TABLE).length, 13);
  assert.strictEqual(total('ON'), 13000);
  assert.strictEqual(total('NB'), 15000);
  assert.strictEqual(total('NS'), 14000);
  assert.strictEqual(total('BC'), 12000);
  assert.strictEqual(total('QC'), 14975);
  assert.strictEqual(total('SK'), 11000);
  assert.strictEqual(total('MB'), 12000);
  assert.strictEqual(total('AB'), 5000);
});

/* ---------- report vectors ---------- */

function sampleData() {
  return {
    business: {}, customers: [],
    invoices: [{
      id: 'inv1', number: 'INV-1001', customerId: 'c1', customerName: 'Test Co',
      issueDate: TODAY, dueDate: '2999-01-01', storedStatus: 'sent', notes: '', payments: [],
      lines: [{ description: 'Services', qty: 1, unitPriceCents: 100000, taxComponents: HST_ON }],
    }],
    expenses: [
      { id: 'e1', date: TODAY, vendor: 'Landlord', category: 'Rent', preTaxCents: 20000, taxCents: 2600, note: '', customerId: '' },
      { id: 'e2', date: TODAY, vendor: 'SaaS Co', category: 'Software', preTaxCents: 15000, taxCents: 3900, note: '', customerId: '' },
    ],
    incomes: [],
  };
}

check('GST/HST report: $130.00 collected - $65.00 ITC = $65.00 net owing', () => {
  const r = reports.computeTaxReport(sampleData(), '2000-01-01', '2999-12-31', TODAY);
  assert.strictEqual(r.federalCollectedCents, 13000);
  assert.strictEqual(r.itcCents, 6500);
  assert.strictEqual(r.netOwingCents, 6500);
});

check('P&L: revenue $1,000 - expenses $350 (two categories) = net $650', () => {
  const r = reports.computePL(sampleData(), '2000-01-01', '2999-12-31', TODAY);
  assert.strictEqual(r.invoiceRevenueCents, 100000);
  assert.strictEqual(r.revenueCents, 100000);
  assert.strictEqual(r.expensesByCategory['Rent'], 20000);
  assert.strictEqual(r.expensesByCategory['Software'], 15000);
  assert.strictEqual(r.expensesCents, 35000);
  assert.strictEqual(r.netProfitCents, 65000);
});

check('Drafts and cancelled invoices never count as revenue', () => {
  const d = sampleData();
  d.invoices.push({ id: 'inv2', number: 'INV-1002', issueDate: TODAY, dueDate: '', storedStatus: 'draft', payments: [],
    lines: [{ description: 'X', qty: 1, unitPriceCents: 99900, taxComponents: HST_ON }] });
  d.invoices.push({ id: 'inv3', number: 'INV-1003', issueDate: TODAY, dueDate: '', storedStatus: 'cancelled', payments: [],
    lines: [{ description: 'X', qty: 1, unitPriceCents: 99900, taxComponents: HST_ON }] });
  const r = reports.computePL(d, '2000-01-01', '2999-12-31', TODAY);
  assert.strictEqual(r.invoiceRevenueCents, 100000);
});

/* ---------- auth ---------- */

check('Auth: scrypt hash + verify round-trip; wrong password rejected', () => {
  const { salt, hash } = auth.hashPassword('correct horse battery');
  assert.strictEqual(auth.verifyPassword('correct horse battery', salt, hash), true);
  assert.strictEqual(auth.verifyPassword('wrong password', salt, hash), false);
  const again = auth.hashPassword('correct horse battery');
  assert.notStrictEqual(again.hash, hash); // fresh salt every time
});

/* ---------- v2: discounts ---------- */

check('v2 Discount: 10% off a $100 Ontario HST invoice -> $90.00 subtotal, $11.70 tax, $101.70 total', () => {
  const c = tax.computeInvoice({ storedStatus: 'sent', dueDate: '2999-01-01', payments: [],
    discount: { type: 'percent', percent: 10 },
    lines: [{ description: 'Work', qty: 1, unitPriceCents: 10000, taxComponents: HST_ON }] }, TODAY);
  assert.strictEqual(c.subtotalCents, 10000);
  assert.strictEqual(c.discountCents, 1000);
  assert.strictEqual(c.discountedSubtotalCents, 9000);
  assert.strictEqual(c.taxCents, 1170);
  assert.strictEqual(c.totalCents, 10170);
});

check('v2 Discount: fixed $25 off a $200 Quebec invoice — per-line allocation 1500/1000, GST $8.75, QST $17.45, total $201.20', () => {
  // Documented rule: total discount allocated per line by share of subtotal,
  // rounded per line, last positive line absorbs the remainder; tax per line
  // on the discounted amount. Lines $120 + $80 -> allocations $15.00 / $10.00
  // -> discounted $105.00 / $70.00 -> GST 525+350=875, QST 1047+698=1745.
  const c = tax.computeInvoice({ storedStatus: 'sent', dueDate: '2999-01-01', payments: [],
    discount: { type: 'amount', amountCents: 2500 },
    lines: [
      { description: 'A', qty: 1, unitPriceCents: 12000, taxComponents: QC_FULL },
      { description: 'B', qty: 1, unitPriceCents: 8000, taxComponents: QC_FULL },
    ] }, TODAY);
  assert.strictEqual(c.lines[0].discountCents, 1500);
  assert.strictEqual(c.lines[1].discountCents, 1000);
  assert.strictEqual(c.discountCents, 2500);
  assert.strictEqual(c.discountedSubtotalCents, 17500);
  assert.strictEqual(c.taxBreakdown.find(b => b.name === 'GST').taxCents, 875);
  assert.strictEqual(c.taxBreakdown.find(b => b.name === 'QST').taxCents, 1745);
  assert.strictEqual(c.taxCents, 2620);
  assert.strictEqual(c.totalCents, 20120);
});

/* ---------- v2: estimates ---------- */

check('v2 Estimate: totals match invoice math; sent estimate past valid-until reads expired', () => {
  const est = { storedStatus: 'sent', validUntil: '2026-12-01',
    lines: [{ description: 'Quote', qty: 2, unitPriceCents: 5000, taxComponents: HST_ON }] };
  const c = tax.computeEstimate(est, '2026-12-26');
  assert.strictEqual(c.totalCents, 11300);
  assert.strictEqual(c.status, 'expired');
  const c2 = tax.computeEstimate(Object.assign({}, est, { validUntil: '2027-01-01' }), '2026-12-26');
  assert.strictEqual(c2.status, 'sent');
  const inv = tax.computeInvoice({ storedStatus: 'sent', dueDate: '2999-01-01', payments: [], lines: est.lines }, '2026-12-26');
  assert.strictEqual(inv.totalCents, c.totalCents); // conversion copies totals exactly
});

/* ---------- v2: bills ---------- */

check('v2 Bill lifecycle: $500 + GST bill ($525 total), $200 partial payment -> status partial; balance reaches $300 after $225 paid', () => {
  // Note: the bill total is $525.00 ($500 + 5% GST), so a $200 payment
  // leaves $325.00; the $300.00 balance point is reached at $225.00 paid.
  const bill = { id: 'b1', vendorId: 'v1', vendorName: 'Supplier', number: 'B-1',
    issueDate: TODAY, dueDate: '2999-01-01', storedStatus: 'active',
    lines: [{ description: 'Stock', category: 'Supplies', qty: 1, unitPriceCents: 50000, taxComponents: GST_ONLY }],
    payments: [{ id: 'p1', amountCents: 20000, date: TODAY, method: 'E-transfer' }] };
  const c = tax.computeBill(bill, TODAY);
  assert.strictEqual(c.subtotalCents, 50000);
  assert.strictEqual(c.taxCents, 2500);
  assert.strictEqual(c.totalCents, 52500);
  assert.strictEqual(c.paidCents, 20000);
  assert.strictEqual(c.balanceCents, 32500);
  assert.strictEqual(c.status, 'partial');
  bill.payments.push({ id: 'p2', amountCents: 2500, date: TODAY, method: 'E-transfer' });
  const c2 = tax.computeBill(bill, TODAY);
  assert.strictEqual(c2.balanceCents, 30000);
  assert.strictEqual(c2.status, 'partial');
});

check('v2 Bills feed P&L categories and GST/HST ITC exactly once (draft bills excluded)', () => {
  const d = sampleData();
  d.bills = [{ id: 'b1', vendorId: 'v1', vendorName: 'Supplier', number: 'B-1',
    issueDate: TODAY, dueDate: '2999-01-01', storedStatus: 'active',
    lines: [{ description: 'Stock', category: 'Supplies', qty: 1, unitPriceCents: 50000, taxComponents: GST_ONLY }],
    payments: [] }];
  const pl = reports.computePL(d, '2000-01-01', '2999-12-31', TODAY);
  assert.strictEqual(pl.expensesByCategory['Supplies'], 50000);
  assert.strictEqual(pl.expensesCents, 35000 + 50000);
  const tx = reports.computeTaxReport(d, '2000-01-01', '2999-12-31', TODAY);
  assert.strictEqual(tx.itcCents, 6500 + 2500); // manual expenses 6500 + bill GST 2500, once each
  d.bills.push(Object.assign({}, d.bills[0], { id: 'b2', storedStatus: 'draft' }));
  const pl2 = reports.computePL(d, '2000-01-01', '2999-12-31', TODAY);
  assert.strictEqual(pl2.expensesCents, pl.expensesCents);
  const tx2 = reports.computeTaxReport(d, '2000-01-01', '2999-12-31', TODAY);
  assert.strictEqual(tx2.itcCents, tx.itcCents);
});

/* ---------- v2: recurring ---------- */

check('v2 Recurring: monthly template from 2026-11-15 generates Nov 15 + Dec 15 drafts by 2026-12-26, second pass 0', () => {
  const data = { business: { invoicePrefix: 'INV', nextInvoiceNumber: 1001 }, invoices: [], recurring: [{
    id: 't1', customerId: 'c1', customerName: 'Cust', notes: '', frequency: 'monthly',
    startDate: '2026-11-15', endDate: '', count: 0, dueInDays: 30, storedStatus: 'active', lastGeneratedDate: '',
    lines: [{ description: 'Monthly service', qty: 1, unitPriceCents: 5000, taxComponents: HST_ON, taxLabel: 'HST 13%' }],
  }] };
  let n = 1001;
  const num = () => 'INV-' + (n++);
  const created1 = recurringLib.generateDue(data, '2026-12-26', num);
  assert.strictEqual(created1.length, 2);
  assert.deepStrictEqual(created1.map(i => i.issueDate), ['2026-11-15', '2026-12-15']);
  assert.ok(created1.every(i => i.storedStatus === 'draft'));
  assert.deepStrictEqual(created1.map(i => i.number), ['INV-1001', 'INV-1002']);
  const created2 = recurringLib.generateDue(data, '2026-12-26', num);
  assert.strictEqual(created2.length, 0);
  assert.strictEqual(data.recurring[0].nextDate, '2027-01-15');
  assert.strictEqual(data.recurring[0].lastGeneratedDate, '2026-12-15');
});

/* ---------- v2: aged receivables + statements + snapshot ---------- */

check('v2 Aged receivables: invoice due 45 days ago lands in the 31-60 bucket', () => {
  const d = sampleData();
  d.invoices = [{ id: 'a1', number: 'INV-1', customerId: 'c1', customerName: 'Slow Payer',
    issueDate: '2026-10-01', dueDate: '2026-11-11', storedStatus: 'sent', payments: [],
    lines: [{ description: 'X', qty: 1, unitPriceCents: 10000, taxComponents: HST_ON }] }];
  const r = reports.computeAgedReceivables(d, '2026-12-26'); // 2026-11-11 -> 2026-12-26 = 45 days
  assert.strictEqual(r.rows.length, 1);
  assert.strictEqual(r.rows[0].buckets.d31_60, 11300);
  assert.strictEqual(r.rows[0].buckets.current, 0);
  assert.strictEqual(r.totals.d31_60, 11300);
  assert.strictEqual(r.totalCents, 11300);
});

check('v2 Statement: outstanding and activity totals match invoice/payment sums', () => {
  const d = sampleData(); // invoice $1,000 + HST = $1,130 for customer c1
  d.invoices[0].payments = [{ id: 'p1', amountCents: 3000, date: TODAY, method: 'Cash' }];
  const out = reports.computeStatement(d, 'c1', 'outstanding', '', '', TODAY);
  assert.strictEqual(out.totalCents, 113000);
  assert.strictEqual(out.paidCents, 3000);
  assert.strictEqual(out.balanceCents, 110000);
  const act = reports.computeStatement(d, 'c1', 'activity', '2000-01-01', '2999-12-31', TODAY);
  assert.strictEqual(act.rows.length, 2);
  assert.strictEqual(act.rows[1].balanceCents, 110000);
  assert.strictEqual(act.balanceCents, 110000);
});

/* ---------- v2: migration ---------- */

check('v2 Migration: a v1-format data file loads with v2 defaults and v1 invoices compute unchanged', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vaylobooks-mig-'));
  try {
    const v1 = { users: [], sessions: [], verifyTokens: [], resetTokens: [], data: { u1: {
      business: { name: 'Old Biz', province: 'ON', invoicePrefix: 'INV', nextInvoiceNumber: 1050 },
      customers: [],
      invoices: [{ id: '11111111-1111-4111-8111-111111111111', number: 'INV-1049', customerId: '', customerName: 'Legacy',
        issueDate: '2026-01-01', dueDate: '', storedStatus: 'sent', payments: [],
        lines: [{ description: 'X', qty: 1, unitPriceCents: 10000, taxComponents: HST_ON }] }],
      expenses: [{ id: 'e1', date: '2026-01-02', vendor: 'V', category: 'Rent', preTaxCents: 10000, taxCents: 1300, note: '', customerId: '' }],
      incomes: [],
    } } };
    fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify(v1));
    const st = new Store(dir);
    const d = st.userData('u1');
    for (const k of ['vendors', 'estimates', 'bills', 'products', 'recurring']) assert.deepStrictEqual(d[k], [], k + ' should default to []');
    assert.strictEqual(d.business.accentColor, '#F97316');
    assert.strictEqual(d.business.estimatePrefix, 'EST');
    assert.strictEqual(d.business.nextEstimateNumber, 1001);
    assert.strictEqual(d.business.name, 'Old Biz'); // existing values preserved
    assert.strictEqual(d.business.nextInvoiceNumber, 1050);
    const c = tax.computeInvoice(d.invoices[0], TODAY); // no discount / poNumber fields on a v1 record
    assert.strictEqual(c.discountCents, 0);
    assert.strictEqual(c.totalCents, 11300);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------- v4: CSV import, custom tax rates, dashboard monthly ---------- */

const csvimport = require('../lib/csvimport');

check('v4 CSV: tokenizer handles quoted commas and escaped quotes; amounts handle $, commas, parentheses', () => {
  const rows = csvimport.parseCSV('Date,Description,Amount\n2026-01-05,"Coffee, large","$1,234.56"\n2026-01-06,"Say ""hi""",-45.00\n');
  assert.strictEqual(rows.length, 3);
  assert.deepStrictEqual(rows[1], ['2026-01-05', 'Coffee, large', '$1,234.56']);
  assert.strictEqual(rows[2][1], 'Say "hi"');
  assert.strictEqual(csvimport.parseAmount('$1,234.56'), 123456);
  assert.strictEqual(csvimport.parseAmount('(45.00)'), -4500);
  assert.strictEqual(csvimport.parseAmount('45.00-'), -4500);
  assert.strictEqual(csvimport.parseAmount('abc'), null);
  assert.strictEqual(csvimport.parseAmount(''), null);
});

check('v4 CSV: dates parse in YYYY-MM-DD, MM/DD/YYYY and DD-MMM-YYYY; impossible dates rejected', () => {
  assert.strictEqual(csvimport.parseDate('2026-01-05'), '2026-01-05');
  assert.strictEqual(csvimport.parseDate('01/05/2026'), '2026-01-05');
  assert.strictEqual(csvimport.parseDate('05-Jan-2026'), '2026-01-05');
  assert.strictEqual(csvimport.parseDate('5-january-2026'), '2026-01-05');
  assert.strictEqual(csvimport.parseDate('2026-02-30'), '');
  assert.strictEqual(csvimport.parseDate('not a date'), '');
});

check('v4 CSV: single signed Amount column — negative reads as expense, positive as income', () => {
  const p = csvimport.parseStatement('Date,Description,Amount\n2026-01-05,Office rent,-1200.00\n2026-01-06,Client payment,850.50\n');
  assert.strictEqual(p.headerFound, true);
  assert.strictEqual(p.rows.length, 2);
  assert.strictEqual(p.rows[0].ok, true);
  assert.strictEqual(p.rows[0].type, 'expense');
  assert.strictEqual(p.rows[0].amountCents, 120000);
  assert.strictEqual(p.rows[0].date, '2026-01-05');
  assert.strictEqual(p.rows[1].type, 'income');
  assert.strictEqual(p.rows[1].amountCents, 85050);
});

check('v4 CSV: Debit/Credit split columns, plus Withdrawal/Deposit synonyms and a Transaction Date header', () => {
  const p = csvimport.parseStatement('Date,Description,Debit,Credit\n2026-01-05,Hydro bill,85.20,\n2026-01-06,Refund,,25.00\n');
  assert.strictEqual(p.rows[0].type, 'expense'); assert.strictEqual(p.rows[0].amountCents, 8520);
  assert.strictEqual(p.rows[1].type, 'income'); assert.strictEqual(p.rows[1].amountCents, 2500);
  const q = csvimport.parseStatement('Transaction Date,Details,Withdrawal,Deposit\n01/07/2026,Bank fee,3.50,\n01/08/2026,Interest,,1.25\n');
  assert.strictEqual(q.headerFound, true);
  assert.strictEqual(q.rows[0].type, 'expense'); assert.strictEqual(q.rows[0].date, '2026-01-07'); assert.strictEqual(q.rows[0].amountCents, 350);
  assert.strictEqual(q.rows[1].type, 'income'); assert.strictEqual(q.rows[1].amountCents, 125);
});

check('v4 CSV: unparseable and zero rows come back as skips; a headerless file finds nothing', () => {
  const p = csvimport.parseStatement('Date,Description,Amount\n2026-01-05,Good row,-10.00\nbogus,Bad row,xyz\n2026-01-07,Zero,0.00\n');
  assert.strictEqual(p.rows[0].ok, true);
  assert.strictEqual(p.rows[1].ok, false); assert.strictEqual(p.rows[1].type, 'skip');
  assert.strictEqual(p.rows[2].ok, false); assert.strictEqual(p.rows[2].type, 'skip');
  const none = csvimport.parseStatement('just,some,text\n1,2,3\n');
  assert.strictEqual(none.headerFound, false);
  assert.strictEqual(none.rows.length, 0);
});

check('v4 CSV: duplicate detection matches same date + same total and flags similar wording', () => {
  const data = {
    expenses: [{ id: 'e1', date: '2026-01-05', vendor: 'Staples office supplies', preTaxCents: 10000, taxCents: 1300 }],
    incomes: [{ id: 'i1', date: '2026-01-06', source: 'Consulting', preTaxCents: 50000, taxCents: 0 }],
  };
  const dup = csvimport.findDuplicate({ date: '2026-01-05', amountCents: 11300, description: 'STAPLES #123' }, data);
  assert.ok(dup); assert.strictEqual(dup.kind, 'expense'); assert.strictEqual(dup.similarDescription, true);
  const dup2 = csvimport.findDuplicate({ date: '2026-01-05', amountCents: 11300, description: 'Random shop' }, data);
  assert.ok(dup2); assert.strictEqual(dup2.similarDescription, false);
  assert.strictEqual(csvimport.findDuplicate({ date: '2026-01-05', amountCents: 9999, description: 'Staples' }, data), null);
  assert.strictEqual(csvimport.findDuplicate({ date: '2026-01-09', amountCents: 11300, description: 'Staples' }, data), null);
  const inc = csvimport.findDuplicate({ date: '2026-01-06', amountCents: 50000, description: 'Consulting fee' }, data);
  assert.ok(inc); assert.strictEqual(inc.kind, 'income');
});

check('v4 tax: a Custom 7% line is taxed once on the line amount — $100.00 -> $7.00 tax, $107.00 total', () => {
  const comp = tax.customComponent(7);
  assert.deepStrictEqual(comp, { name: 'Custom', rate: 7000, federal: false });
  assert.strictEqual(tax.isCustomComponent(comp), true);
  assert.strictEqual(tax.isCustomComponent(HST_ON[0]), false);
  const c = tax.computeInvoice({ storedStatus: 'sent', dueDate: '2999-01-01', payments: [],
    lines: [{ description: 'Work', qty: 1, unitPriceCents: 10000, taxComponents: [comp], taxLabel: 'Custom 7%' }] }, TODAY);
  assert.strictEqual(c.taxCents, 700);
  assert.strictEqual(c.totalCents, 10700);
  assert.strictEqual(c.taxBreakdown.length, 1);
  assert.strictEqual(c.taxBreakdown[0].name, 'Custom');
  assert.strictEqual(c.taxBreakdown[0].rate, 7000);
});

check('v4 tax: custom rate applies to the discounted amount and never counts as GST/HST', () => {
  const c = tax.computeInvoice({ storedStatus: 'sent', dueDate: '2999-01-01', payments: [],
    discount: { type: 'percent', percentUnits: 10000 },
    lines: [{ description: 'Work', qty: 1, unitPriceCents: 20000, taxComponents: [tax.customComponent(7)] }] }, TODAY);
  // $200.00 − 10% discount = $180.00; 7% of $180.00 = $12.60.
  assert.strictEqual(c.discountCents, 2000);
  assert.strictEqual(c.taxCents, 1260);
  assert.strictEqual(c.totalCents, 19260);
  const split = tax.splitTax(c);
  assert.strictEqual(split.federalCents, 0);
  assert.strictEqual(split.provincialCents, 0);
});

check('v4 tax: two different custom rates stay as two separate breakdown rows', () => {
  const c = tax.computeInvoice({ storedStatus: 'sent', dueDate: '2999-01-01', payments: [],
    lines: [
      { description: 'A', qty: 1, unitPriceCents: 10000, taxComponents: [tax.customComponent(5)] },
      { description: 'B', qty: 1, unitPriceCents: 10000, taxComponents: [tax.customComponent(7)] },
    ] }, TODAY);
  assert.strictEqual(c.taxBreakdown.length, 2);
  assert.deepStrictEqual(c.taxBreakdown.map(b => b.rate).sort((a, b) => a - b), [5000, 7000]);
  assert.strictEqual(c.taxCents, 1200);
});

check('v4 reports: dashboard monthly series has 6 entries and the last one equals the month cards', () => {
  const data = {
    business: {}, customers: [], vendors: [], products: [], bills: [], estimates: [], recurring: [],
    invoices: [{ id: 'x1', number: 'INV-1', customerId: '', customerName: 'C', storedStatus: 'sent',
      issueDate: TODAY, dueDate: '2999-01-01',
      lines: [{ description: 'W', qty: 1, unitPriceCents: 10000, taxComponents: HST_ON }],
      payments: [{ id: 'p1', date: TODAY, amountCents: 11300, method: 'Cash' }] }],
    expenses: [{ id: 'e1', date: TODAY, vendor: 'V', category: 'Other', preTaxCents: 5000, taxCents: 650 }],
    incomes: [{ id: 'i1', date: TODAY, source: 'S', preTaxCents: 2000, taxCents: 0 }],
  };
  const d = reports.computeDashboard(data, TODAY);
  assert.strictEqual(d.monthly.length, 6);
  const last = d.monthly[5];
  assert.strictEqual(last.moneyInCents, d.month.moneyInCents);
  assert.strictEqual(last.moneyOutCents, d.month.moneyOutCents);
  assert.strictEqual(last.moneyInCents, 13300); // $113.00 payment + $20.00 income
  assert.strictEqual(last.moneyOutCents, 5650); // $50.00 + $6.50 expense total
  for (let i = 1; i < 6; i++) assert.ok(d.monthly[i].from > d.monthly[i - 1].from, 'months in chronological order');
});

/* ---------- HTTP smoke test ---------- */

const PORT = 4177;
const BASE = 'http://127.0.0.1:' + PORT;
let cookie = '';

async function req(method, urlPath, body) {
  const res = await fetch(BASE + urlPath, {
    method,
    headers: Object.assign({ 'Content-Type': 'application/json' }, cookie ? { Cookie: cookie } : {}),
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'manual',
  });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie && setCookie.startsWith('vb_session=') && !setCookie.startsWith('vb_session=;')) {
    cookie = setCookie.split(';')[0];
  }
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) { /* HTML pages */ }
  return { status: res.status, data, text };
}

async function waitForServer(proc) {
  for (let i = 0; i < 50; i++) {
    if (proc.exitCode !== null) throw new Error('Server exited early with code ' + proc.exitCode);
    try { const r = await fetch(BASE + '/api/me'); if (r.status === 401) return; } catch (e) { /* not up yet */ }
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error('Server did not start in time');
}

async function smoke() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vaylobooks-test-'));
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: Object.assign({}, process.env, { PORT: String(PORT), DATA_DIR: dataDir }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  proc.stdout.on('data', d => { serverLog += d; });
  proc.stderr.on('data', d => { serverLog += d; });
  try {
    await waitForServer(proc);

    await checkAsync('HTTP: server starts in DEV MODE (no email keys)', () => {
      assert.ok(serverLog.includes('DEV MODE'), 'expected DEV MODE note in server log');
    });

    await checkAsync('HTTP: signup (dev mode) returns 201 and auto-verifies', async () => {
      const r = await req('POST', '/api/signup', { email: 'owner@example.com', password: 'password123' });
      assert.strictEqual(r.status, 201);
      assert.strictEqual(r.data.verified, true);
      assert.strictEqual(r.data.devMode, true);
    });

    await checkAsync('HTTP: wrong password is rejected (401)', async () => {
      const r = await req('POST', '/api/login', { email: 'owner@example.com', password: 'nope-nope' });
      assert.strictEqual(r.status, 401);
    });

    await checkAsync('HTTP: login succeeds and sets a session cookie', async () => {
      const r = await req('POST', '/api/login', { email: 'owner@example.com', password: 'password123' });
      assert.strictEqual(r.status, 200);
      assert.ok(cookie.startsWith('vb_session='), 'session cookie captured');
    });

    await checkAsync('HTTP: business profile saves (Ontario)', async () => {
      const r = await req('PUT', '/api/business', { name: 'Test Bakery Inc.', province: 'ON', taxNumber: '123456789 RT0001' });
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.data.business.name, 'Test Bakery Inc.');
    });

    let customerId = '';
    await checkAsync('HTTP: create customer', async () => {
      const r = await req('POST', '/api/customers', { name: 'Maple Cafe', email: 'hi@maplecafe.example' });
      assert.strictEqual(r.status, 201);
      customerId = r.data.customer.id;
      assert.ok(customerId);
    });

    let invoiceId = '';
    await checkAsync('HTTP: create invoice INV-1001 — $100 + HST 13% = $113.00, status sent', async () => {
      const r = await req('POST', '/api/invoices', {
        customerId, issueDate: TODAY, dueDate: '2999-01-01', storedStatus: 'sent',
        lines: [{ description: 'Bread delivery', qty: 1, unitPriceCents: 10000, taxComponents: HST_ON }],
      });
      assert.strictEqual(r.status, 201);
      assert.strictEqual(r.data.invoice.number, 'INV-1001');
      assert.strictEqual(r.data.invoice.computed.totalCents, 11300);
      assert.strictEqual(r.data.invoice.computed.status, 'sent');
      invoiceId = r.data.invoice.id;
    });

    await checkAsync('HTTP: partial payment keeps balance; full payment marks invoice paid', async () => {
      let r = await req('POST', `/api/invoices/${invoiceId}/payments`, { amountCents: 1300, date: TODAY, method: 'E-transfer' });
      assert.strictEqual(r.status, 201);
      assert.strictEqual(r.data.invoice.computed.balanceCents, 10000);
      assert.strictEqual(r.data.invoice.computed.status, 'sent');
      r = await req('POST', `/api/invoices/${invoiceId}/payments`, { amountCents: 10000, date: TODAY, method: 'E-transfer' });
      assert.strictEqual(r.data.invoice.computed.status, 'paid');
      assert.strictEqual(r.data.invoice.computed.balanceCents, 0);
    });

    await checkAsync('HTTP: dashboard shows the money in and nothing outstanding', async () => {
      const r = await req('GET', '/api/dashboard');
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.data.month.moneyInCents, 11300);
      assert.strictEqual(r.data.outstandingCents, 0);
      assert.strictEqual(r.data.overdueCount, 0);
    });

    await checkAsync('HTTP: reports reflect the invoice (revenue $100, HST collected $13)', async () => {
      const pl = await req('GET', '/api/reports/pl?preset=year');
      assert.strictEqual(pl.data.invoiceRevenueCents, 10000);
      const tx = await req('GET', '/api/reports/tax?preset=year');
      assert.strictEqual(tx.data.federalCollectedCents, 1300);
      assert.strictEqual(tx.data.netOwingCents, 1300);
    });

    await checkAsync('HTTP: CSV export contains the invoice', async () => {
      const r = await req('GET', '/api/export/transactions.csv');
      assert.strictEqual(r.status, 200);
      assert.ok(r.text.includes('INV-1001'), 'CSV should mention INV-1001');
      assert.ok(r.text.includes('113.00'), 'CSV should show the $113.00 total');
    });

    await checkAsync('HTTP: print page renders for the invoice', async () => {
      const r = await req('GET', `/invoice/${invoiceId}/print`);
      assert.strictEqual(r.status, 200);
      assert.ok(r.text.includes('Invoice INV-1001'));
      assert.ok(r.text.includes('Test Bakery Inc.'));
    });

    await checkAsync('HTTP: duplicate invoice gets the next number as a draft', async () => {
      const r = await req('POST', `/api/invoices/${invoiceId}/duplicate`, {});
      assert.strictEqual(r.status, 201);
      assert.strictEqual(r.data.invoice.number, 'INV-1002');
      assert.strictEqual(r.data.invoice.computed.status, 'draft');
    });

    await checkAsync('HTTP v2: estimate EST-1001 converts to a draft invoice with identical totals', async () => {
      const r = await req('POST', '/api/estimates', {
        customerId, issueDate: TODAY, validUntil: '2999-01-01', storedStatus: 'sent',
        lines: [{ description: 'Catering quote', qty: 1, unitPriceCents: 10000, taxComponents: HST_ON }],
      });
      assert.strictEqual(r.status, 201);
      assert.strictEqual(r.data.estimate.number, 'EST-1001');
      assert.strictEqual(r.data.estimate.computed.totalCents, 11300);
      const conv = await req('POST', `/api/estimates/${r.data.estimate.id}/convert`, {});
      assert.strictEqual(conv.status, 201);
      assert.strictEqual(conv.data.invoice.computed.status, 'draft');
      assert.strictEqual(conv.data.invoice.computed.totalCents, 11300);
      assert.strictEqual(conv.data.estimate.computed.status, 'converted');
      assert.strictEqual(conv.data.estimate.convertedInvoiceId, conv.data.invoice.id);
      const list = await req('GET', '/api/invoices');
      assert.ok(list.data.invoices.some(i => i.id === conv.data.invoice.id), 'converted invoice appears in the invoice list');
    });

    await checkAsync('HTTP v2: vendor + bill — $500 + GST, $200 paid -> partial with $300 balance; reports count it once', async () => {
      const v = await req('POST', '/api/vendors', { name: 'Flour Supplier Co.' });
      assert.strictEqual(v.status, 201);
      const b = await req('POST', '/api/bills', {
        vendorId: v.data.vendor.id, number: 'SUP-77', issueDate: TODAY, dueDate: '2999-01-01', storedStatus: 'active',
        lines: [{ description: 'Flour', category: 'Supplies', qty: 1, unitPriceCents: 50000, taxComponents: GST_ONLY }],
      });
      assert.strictEqual(b.status, 201);
      assert.strictEqual(b.data.bill.computed.totalCents, 52500);
      const pay = await req('POST', `/api/bills/${b.data.bill.id}/payments`, { amountCents: 20000, date: TODAY, method: 'E-transfer' });
      assert.strictEqual(pay.status, 201);
      assert.strictEqual(pay.data.bill.computed.status, 'partial');
      assert.strictEqual(pay.data.bill.computed.balanceCents, 32500); // $525.00 total - $200.00 paid
      const pay2 = await req('POST', `/api/bills/${b.data.bill.id}/payments`, { amountCents: 2500, date: TODAY, method: 'E-transfer' });
      assert.strictEqual(pay2.data.bill.computed.balanceCents, 30000);
      assert.strictEqual(pay2.data.bill.computed.status, 'partial');
      const pl = await req('GET', '/api/reports/pl?preset=year');
      assert.strictEqual(pl.data.expensesByCategory['Supplies'], 50000);
      const tx = await req('GET', '/api/reports/tax?preset=year');
      assert.strictEqual(tx.data.itcCents, 2500);
    });

    await checkAsync('HTTP v2: product saved; snapshot shows the $300 bill payable; aged receivables empty', async () => {
      const p = await req('POST', '/api/products', { name: 'Sourdough loaf', priceCents: 800, type: 'product', taxComponents: HST_ON, taxLabel: 'HST 13%' });
      assert.strictEqual(p.status, 201);
      const snap = await req('GET', '/api/reports/snapshot');
      assert.strictEqual(snap.status, 200);
      assert.strictEqual(snap.data.payablesCents, 30000);
      assert.strictEqual(snap.data.receivablesCents, 0);
      const aged = await req('GET', '/api/reports/aged');
      assert.strictEqual(aged.status, 200);
      assert.strictEqual(aged.data.totalCents, 0);
    });

    await checkAsync('HTTP v2: receipt upload -> download -> expense delete removes the file; statement page renders', async () => {
      const e = await req('POST', '/api/expenses', { date: TODAY, vendor: 'Paper Store', category: 'Office supplies', preTaxCents: 1000, taxCents: 130 });
      assert.strictEqual(e.status, 201);
      const expId = e.data.expense.id;
      const fd = new FormData();
      fd.append('file', new Blob(['%PDF-1.4 fake receipt'], { type: 'application/pdf' }), 'receipt.pdf');
      const up = await fetch(BASE + `/api/expenses/${expId}/receipt`, { method: 'POST', headers: { Cookie: cookie }, body: fd });
      assert.strictEqual(up.status, 200);
      const upData = await up.json();
      assert.ok(upData.expense.receipt && upData.expense.receipt.file.indexOf('receipt-') === 0);
      const dl = await fetch(BASE + `/api/expenses/${expId}/receipt`, { headers: { Cookie: cookie } });
      assert.strictEqual(dl.status, 200);
      assert.ok((await dl.text()).includes('fake receipt'));
      const del = await req('DELETE', `/api/expenses/${expId}`, {});
      assert.strictEqual(del.status, 200);
      const dl2 = await fetch(BASE + `/api/expenses/${expId}/receipt`, { headers: { Cookie: cookie } });
      assert.strictEqual(dl2.status, 404);
      const st = await fetch(BASE + '/statement/' + customerId, { headers: { Cookie: cookie } });
      assert.strictEqual(st.status, 200);
      assert.ok((await st.text()).includes('Statement'));
    });

    await checkAsync('HTTP v2: logo upload serves back; accent colour saves on the business profile', async () => {
      const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000000020001e221bc330000000049454e44ae426082', 'hex');
      const fd = new FormData();
      fd.append('file', new Blob([png], { type: 'image/png' }), 'logo.png');
      const up = await fetch(BASE + '/api/business/logo', { method: 'POST', headers: { Cookie: cookie }, body: fd });
      assert.strictEqual(up.status, 200);
      const dl = await fetch(BASE + '/api/business/logo', { headers: { Cookie: cookie } });
      assert.strictEqual(dl.status, 200);
      const put = await req('PUT', '/api/business', { name: 'Test Bakery Inc.', province: 'ON', accentColor: '#123abc' });
      assert.strictEqual(put.status, 200);
      assert.strictEqual(put.data.business.accentColor, '#123abc');
    });

    await checkAsync('HTTP: data is partitioned — a second user sees none of it', async () => {
      await req('POST', '/api/logout', {});
      cookie = '';
      await req('POST', '/api/signup', { email: 'other@example.com', password: 'password123' });
      await req('POST', '/api/login', { email: 'other@example.com', password: 'password123' });
      const r = await req('GET', '/api/invoices');
      assert.strictEqual(r.data.invoices.length, 0);
      const d = await req('GET', '/api/dashboard');
      assert.strictEqual(d.data.outstandingCents, 0);
    });

    /* ---------- v3: live demo + trust pages ---------- */

    await checkAsync('HTTP v3: demo-login needs no password, returns a session and the seeded bakery', async () => {
      await req('POST', '/api/logout', {});
      cookie = '';
      const r = await req('POST', '/api/demo-login', {});
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.data.demo, true);
      assert.ok(cookie.startsWith('vb_session='), 'demo session cookie captured');
      const me = await req('GET', '/api/me');
      assert.strictEqual(me.data.email, 'demo@vaylobooks.com');
      assert.strictEqual(me.data.demo, true);
      const b = await req('GET', '/api/business');
      assert.strictEqual(b.data.business.name, 'Maple Lane Bakery');
      assert.strictEqual(b.data.business.province, 'ON');
      assert.strictEqual(b.data.business.accentColor, '#F97316'); // v3 orange default
    });

    await checkAsync('HTTP v3: seeded invoices have exact HST totals and statuses (paid / sent / overdue)', async () => {
      const r = await req('GET', '/api/invoices');
      assert.strictEqual(r.data.invoices.length, 3);
      const byNumber = {};
      for (const inv of r.data.invoices) byNumber[inv.number] = inv;
      // INV-1001: $520.00 + HST $67.60 = $587.60, paid in full
      assert.strictEqual(byNumber['INV-1001'].computed.subtotalCents, 52000);
      assert.strictEqual(byNumber['INV-1001'].computed.taxCents, 6760);
      assert.strictEqual(byNumber['INV-1001'].computed.totalCents, 58760);
      assert.strictEqual(byNumber['INV-1001'].computed.status, 'paid');
      assert.strictEqual(byNumber['INV-1001'].computed.balanceCents, 0);
      // INV-1002: $320.00 + HST $41.60 = $361.60, outstanding
      assert.strictEqual(byNumber['INV-1002'].computed.totalCents, 36160);
      assert.strictEqual(byNumber['INV-1002'].computed.status, 'sent');
      assert.strictEqual(byNumber['INV-1002'].computed.balanceCents, 36160);
      // INV-1003: $450.00 + HST $58.50 = $508.50, overdue
      assert.strictEqual(byNumber['INV-1003'].computed.totalCents, 50850);
      assert.strictEqual(byNumber['INV-1003'].computed.status, 'overdue');
      const d = await req('GET', '/api/dashboard');
      assert.strictEqual(d.data.outstandingCents, 36160 + 50850);
      assert.strictEqual(d.data.overdueCount, 1);
      assert.strictEqual(d.data.overdueCents, 50850);
      assert.strictEqual(d.data.billsOutstandingCents, 27460); // $474.60 bill - $200.00 paid
    });

    await checkAsync('HTTP v3: GST/HST report and P&L match the seeded records exactly', async () => {
      const range = '?from=2000-01-01&to=2999-12-31'; // all seed dates, any quarter layout
      const tx = await req('GET', '/api/reports/tax' + range);
      // Collected: invoice HST 6760 + 4160 + 5850 = 16770, plus market income HST 2405
      assert.strictEqual(tx.data.federalCollectedCents, 19175);
      assert.strictEqual(tx.data.provincialCollectedCents, 0);
      // ITC: expenses 5460 + 1820 + 832 + 1196 = 9308, plus the bill's HST 5460
      assert.strictEqual(tx.data.itcCents, 14768);
      assert.strictEqual(tx.data.netOwingCents, 4407);
      const pl = await req('GET', '/api/reports/pl' + range);
      assert.strictEqual(pl.data.invoiceRevenueCents, 129000); // 52000 + 32000 + 45000
      assert.strictEqual(pl.data.otherIncomeCents, 18500);
      assert.strictEqual(pl.data.revenueCents, 147500);
      assert.strictEqual(pl.data.expensesByCategory['Supplies'], 42000 + 42000); // expense + bill line
      assert.strictEqual(pl.data.expensesCents, 113600);
      assert.strictEqual(pl.data.netProfitCents, 33900);
      // Cross-check the report against the raw seeded records, summed by hand here.
      const invs = await req('GET', '/api/invoices');
      const exps = await req('GET', '/api/expenses');
      const bills = await req('GET', '/api/bills');
      const incs = await req('GET', '/api/incomes');
      let collected = incs.data.incomes.reduce((s, i) => s + i.taxCents, 0);
      for (const inv of invs.data.invoices) {
        if (inv.storedStatus !== 'sent') continue;
        for (const t of inv.computed.taxBreakdown) if (t.federal) collected += t.taxCents;
      }
      let itc = exps.data.expenses.reduce((s, e) => s + e.taxCents, 0);
      for (const bill of bills.data.bills) {
        for (const t of bill.computed.taxBreakdown) if (t.federal) itc += t.taxCents;
      }
      assert.strictEqual(tx.data.federalCollectedCents, collected);
      assert.strictEqual(tx.data.itcCents, itc);
    });

    await checkAsync('HTTP v3: a second demo-login reseeds — same counts, same numbers, no duplicates', async () => {
      const count = async p => (await req('GET', p)).data;
      const before = {
        customers: (await count('/api/customers')).customers.length,
        products: (await count('/api/products')).products.length,
        invoices: (await count('/api/invoices')).invoices.length,
        expenses: (await count('/api/expenses')).expenses.length,
        estimates: (await count('/api/estimates')).estimates.length,
        bills: (await count('/api/bills')).bills.length,
        incomes: (await count('/api/incomes')).incomes.length,
        vendors: (await count('/api/vendors')).vendors.length,
      };
      assert.deepStrictEqual(before, { customers: 3, products: 3, invoices: 3, expenses: 4, estimates: 1, bills: 1, incomes: 1, vendors: 1 });
      // Dirty the demo: add a customer and an expense, then log in again.
      await req('POST', '/api/customers', { name: 'Visitor Added This' });
      await req('POST', '/api/expenses', { date: TODAY, vendor: 'Visitor', category: 'Other', preTaxCents: 100, taxCents: 13 });
      const r = await req('POST', '/api/demo-login', {});
      assert.strictEqual(r.status, 200);
      const after = {
        customers: (await count('/api/customers')).customers.length,
        products: (await count('/api/products')).products.length,
        invoices: (await count('/api/invoices')).invoices.length,
        expenses: (await count('/api/expenses')).expenses.length,
        estimates: (await count('/api/estimates')).estimates.length,
        bills: (await count('/api/bills')).bills.length,
        incomes: (await count('/api/incomes')).incomes.length,
        vendors: (await count('/api/vendors')).vendors.length,
      };
      assert.deepStrictEqual(after, before);
      const b = await req('GET', '/api/business');
      assert.strictEqual(b.data.business.nextInvoiceNumber, 1004);
      assert.strictEqual(b.data.business.nextEstimateNumber, 1002);
      const custs = await req('GET', '/api/customers');
      assert.ok(!custs.data.customers.some(c => c.name === 'Visitor Added This'), 'visitor edits are wiped by the reseed');
    });

    await checkAsync('HTTP v3: demo account is protected — password change 403, demo email cannot sign up', async () => {
      const cp = await req('POST', '/api/change-password', { currentPassword: 'whatever123', newPassword: 'newpassword123' });
      assert.strictEqual(cp.status, 403);
      assert.ok(/demo/i.test(cp.data.error), 'error should explain it is the demo account');
      const su = await req('POST', '/api/signup', { email: 'demo@vaylobooks.com', password: 'password123' });
      assert.strictEqual(su.status, 400);
      // A normal user is unaffected by the demo guards.
      await req('POST', '/api/logout', {});
      cookie = '';
      await req('POST', '/api/login', { email: 'owner@example.com', password: 'password123' });
      const ok = await req('POST', '/api/change-password', { currentPassword: 'password123', newPassword: 'password456' });
      assert.strictEqual(ok.status, 200);
    });

    await checkAsync('HTTP v3: landing page serves the demo button, trust views and Canada samples', async () => {
      const r = await req('GET', '/');
      assert.strictEqual(r.status, 200);
      for (const s of ['Watch 2-Minute Demo', 'About VayloBooks', 'Contact Us', 'Privacy Policy', 'Terms of Service',
        'Security &amp; Your Data', 'hello@vaylobooks.com', 'Made for Canada — shown, not just said',
        'Maple Lane Bakery', '$587.60', '$67.60', '$191.75', '$147.68', '$44.07',
        'Railway cloud servers in the US East region', 'scrypt hash', 'Last updated December 2026', '#F97316',
        'Invoicing &amp; bookkeeping — with Canadian tax handled for you', 'id="authBtns"', 'Create free account',
        'How it works', 'Free — forever', 'Frequently asked questions', 'Is VayloBooks really free?',
        'What should a Canadian invoice include?', 'FAQPage', 'Your first invoice is about two minutes away',
        'Built for the way you work', 'Good for sole proprietors, freelancers and new businesses', 'Cash-flow outlook']) {
        assert.ok(r.text.includes(s), 'landing page should contain: ' + s);
      }
    });

    /* ----- v4 ----- */

    await checkAsync('HTTP v4: taxrates offers every province/territory as picker groups', async () => {
      const r = await req('GET', '/api/taxrates');
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.data.groups.length, 13);
      const bc = r.data.groups.find(g => g.code === 'BC');
      assert.ok(bc && bc.options.some(o => o.id === 'only-GST'), 'BC group offers its GST-only option');
      const qc = r.data.groups.find(g => g.code === 'QC');
      assert.ok(qc && qc.options.some(o => o.id === 'full'), 'QC group offers its full GST+QST option');
    });

    await checkAsync('HTTP v4: a Custom 7% invoice totals exactly $107.00 and adds nothing to GST/HST collected', async () => {
      const before = await req('GET', '/api/reports/tax?preset=year');
      const r = await req('POST', '/api/invoices', {
        customerId, issueDate: TODAY, dueDate: '2999-01-01', storedStatus: 'sent',
        lines: [{ description: 'Custom-taxed work', qty: 1, unitPriceCents: 10000,
          taxComponents: [{ name: 'Custom', rate: 7000, federal: false }], taxLabel: 'Custom 7%' }],
      });
      assert.strictEqual(r.status, 201);
      assert.strictEqual(r.data.invoice.computed.taxCents, 700);
      assert.strictEqual(r.data.invoice.computed.totalCents, 10700);
      assert.strictEqual(r.data.invoice.computed.taxBreakdown[0].name, 'Custom');
      const after = await req('GET', '/api/reports/tax?preset=year');
      assert.strictEqual(after.data.federalCollectedCents, before.data.federalCollectedCents);
      assert.strictEqual(after.data.provincialCollectedCents, before.data.provincialCollectedCents);
    });

    await checkAsync('HTTP v4: CSV import preview parses, flags the duplicate, and saves nothing yet', async () => {
      const e = await req('POST', '/api/expenses', { date: TODAY, vendor: 'Staples', category: 'Office', preTaxCents: 10000, taxCents: 1300 });
      assert.strictEqual(e.status, 201);
      const csv = 'Date,Description,Amount\n' + TODAY + ',STAPLES store,-113.00\n2026-02-01,New supplier,-56.50\n02/03/2026,Refund,25.00\n';
      const p = await req('POST', '/api/import/preview', { csv });
      assert.strictEqual(p.status, 200);
      assert.strictEqual(p.data.headerFound, true);
      assert.strictEqual(p.data.rows.length, 3);
      assert.ok(p.data.rows[0].duplicate, 'first row flagged as a duplicate');
      assert.strictEqual(p.data.rows[0].duplicate.kind, 'expense');
      assert.strictEqual(p.data.rows[1].duplicate, null);
      assert.strictEqual(p.data.rows[2].type, 'income');
      assert.strictEqual(p.data.rows[2].date, '2026-02-03');
      const exps = await req('GET', '/api/expenses');
      assert.ok(!exps.data.expenses.some(x => x.vendor === 'New supplier'), 'preview must not save anything');
    });

    await checkAsync('HTTP v4: CSV import confirm creates only the confirmed rows and splits the tax out of the total', async () => {
      const r = await req('POST', '/api/import/confirm', { rows: [
        { type: 'expense', date: '2026-02-01', description: 'New supplier', amountCents: 5650, taxCents: 650, category: 'Supplies' },
        { type: 'income', date: '2026-02-03', description: 'Refund', amountCents: 2500, taxCents: 0 },
        { type: 'skip', date: '2026-02-02', description: 'Skip me', amountCents: 9999, taxCents: 0 },
        { type: 'expense', date: '', description: 'No date', amountCents: 100, taxCents: 0 },
      ] });
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.data.expenses, 1);
      assert.strictEqual(r.data.incomes, 1);
      assert.strictEqual(r.data.skipped, 2);
      const exps = await req('GET', '/api/expenses');
      const imp = exps.data.expenses.find(x => x.vendor === 'New supplier');
      assert.ok(imp, 'confirmed expense exists');
      assert.strictEqual(imp.preTaxCents, 5000); // $56.50 statement total − $6.50 tax inside it
      assert.strictEqual(imp.taxCents, 650);
      assert.strictEqual(imp.category, 'Supplies');
      assert.ok(!exps.data.expenses.some(x => x.vendor === 'Skip me'), 'skipped row was not saved');
      const incs = await req('GET', '/api/incomes');
      assert.ok(incs.data.incomes.some(x => x.source === 'Refund' && x.preTaxCents === 2500), 'confirmed income exists');
    });

    await checkAsync('HTTP v5: import preview matches an open invoice balance; confirm records the payment, not income', async () => {
      const cust = await req('POST', '/api/customers', { name: 'Match Customer', email: 'match@example.com' });
      assert.strictEqual(cust.status, 201);
      const inv = await req('POST', '/api/invoices', {
        customerId: cust.data.customer.id, issueDate: TODAY, dueDate: '2999-01-01', storedStatus: 'sent',
        lines: [{ description: 'Match work', qty: 1, unitPriceCents: 20000, taxComponents: [] }],
      });
      assert.strictEqual(inv.status, 201);
      const total = inv.data.invoice.computed.totalCents;
      assert.strictEqual(total, 20000);
      const csv = 'Date,Description,Amount\n' + TODAY + ',Payment received,' + (total / 100).toFixed(2) + '\n';
      const p = await req('POST', '/api/import/preview', { csv });
      assert.strictEqual(p.status, 200);
      assert.ok(p.data.rows[0].match, 'row matched to the open invoice');
      assert.strictEqual(p.data.rows[0].match.kind, 'invoice');
      assert.strictEqual(p.data.rows[0].match.id, inv.data.invoice.id);
      const incomesBefore = (await req('GET', '/api/incomes')).data.incomes.length;
      const r = await req('POST', '/api/import/confirm', { rows: [
        { type: 'income', date: TODAY, description: 'Payment received', amountCents: total, taxCents: 0, payMatch: p.data.rows[0].match },
      ] });
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.data.matched, 1);
      assert.strictEqual(r.data.incomes, 0);
      const after = await req('GET', '/api/invoices/' + inv.data.invoice.id);
      assert.strictEqual(after.data.invoice.computed.status, 'paid');
      assert.strictEqual(after.data.invoice.payments.length, 1);
      assert.strictEqual(after.data.invoice.payments[0].method, 'Bank import');
      assert.strictEqual((await req('GET', '/api/incomes')).data.incomes.length, incomesBefore, 'no double-counted income');
    });

    await checkAsync('HTTP v6: import preview suggests categories (starter + learned) on expense rows', async () => {
      const csv = 'Date,Description,Amount\n' + TODAY + ',ESSO GAS BAR,-45.20\n' + TODAY + ',TORONTO HYDRO,-158.20\n' + TODAY + ',ZZZZ RANDOM,-10.00\n';
      const p = await req('POST', '/api/import/preview', { csv });
      assert.strictEqual(p.status, 200);
      assert.strictEqual(p.data.rows[0].suggestion.category, 'Vehicle');
      assert.strictEqual(p.data.rows[0].suggestion.source, 'starter');
      assert.strictEqual(p.data.rows[1].suggestion.category, 'Utilities');
      assert.strictEqual(p.data.rows[2].suggestion, null);
      // Learned: record an expense with a distinctive vendor, then re-preview.
      const e = await req('POST', '/api/expenses', { date: TODAY, vendor: 'Bean Supply Co', category: 'Supplies', preTaxCents: 1000, taxCents: 130 });
      assert.strictEqual(e.status, 201);
      const p2 = await req('POST', '/api/import/preview', { csv: 'Date,Description,Amount\n' + TODAY + ',BEAN SUPPLY CO,-25.00\n' });
      assert.strictEqual(p2.data.rows[0].suggestion.category, 'Supplies');
      assert.strictEqual(p2.data.rows[0].suggestion.source, 'history');
    });

    await checkAsync('HTTP v6: a named part-payment is suggested as a partial match and records against the balance', async () => {
      const cust = await req('POST', '/api/customers', { name: 'Zephyr Widgets', email: 'z@example.com' });
      assert.strictEqual(cust.status, 201);
      const inv = await req('POST', '/api/invoices', {
        customerId: cust.data.customer.id, issueDate: TODAY, dueDate: '2999-01-01', storedStatus: 'sent',
        lines: [{ description: 'Big job', qty: 1, unitPriceCents: 20000, taxComponents: [] }],
      });
      assert.strictEqual(inv.status, 201);
      const pay = await req('POST', '/api/invoices/' + inv.data.invoice.id + '/payments', { amountCents: 5000, date: TODAY, method: 'E-transfer' });
      assert.strictEqual(pay.status, 201);
      const csv = 'Date,Description,Amount\n' + TODAY + ',Payment from Zephyr Widgets,100.00\n';
      const p = await req('POST', '/api/import/preview', { csv });
      assert.strictEqual(p.status, 200);
      assert.ok(p.data.rows[0].match, 'partial match offered');
      assert.strictEqual(p.data.rows[0].match.partial, true);
      assert.strictEqual(p.data.rows[0].match.id, inv.data.invoice.id);
      const r = await req('POST', '/api/import/confirm', { rows: [
        { type: 'income', date: TODAY, description: 'Payment from Zephyr Widgets', amountCents: 10000, taxCents: 0, payMatch: p.data.rows[0].match },
      ] });
      assert.strictEqual(r.data.matched, 1);
      const after = await req('GET', '/api/invoices/' + inv.data.invoice.id);
      assert.strictEqual(after.data.invoice.computed.balanceCents, 5000);
      assert.strictEqual(after.data.invoice.computed.paidCents, 15000);
      // Invoices keep computed status 'sent' with a part payment; the UI
      // derives the 'Partial' label from paidCents/balanceCents.
      assert.strictEqual(after.data.invoice.computed.status, 'sent');
    });

    await checkAsync('HTTP v5.1: aged receivables and cash-flow on the demo seed are exact', async () => {
      const demo = require('../lib/demo');
      const reports = require('../lib/reports');
      const tax = require('../lib/tax');
      const fakeStore = { db: { data: {} }, save: async () => {} };
      demo.seedDemoData(fakeStore, 'qa-user');
      const data = fakeStore.db.data['qa-user'];
      const aged = reports.computeAgedReceivables(data, tax.todayString());
      assert.strictEqual(aged.totalCents, 87010);
      assert.strictEqual(aged.totals.current, 36160);
      assert.strictEqual(aged.totals.d1_30, 50850);
      const northwood = aged.rows.find(r => r.customerName === 'Northwood Dental');
      assert.ok(northwood && northwood.buckets.d1_30 === 50850 && northwood.totalCents === 50850);
      const dash = reports.computeDashboard(data);
      assert.strictEqual(dash.cashflow.overdueInCents, 50850);
      assert.strictEqual(dash.cashflow.inCents, 36160);
      assert.strictEqual(dash.cashflow.outCents, 27460);
      assert.strictEqual(dash.cashflow.netCents, 59550);
    });

    await checkAsync('HTTP v5.1: page carries the donut-legend row styling', async () => {
      const page = await req('GET', '/');
      assert.ok(page.text.includes('.donutrow{'), 'donutrow CSS present');
    });

    await checkAsync('HTTP v5: dashboard carries a consistent cash-flow outlook', async () => {
      const d = await req('GET', '/api/dashboard');
      assert.strictEqual(d.status, 200);
      const cf = d.data.cashflow;
      assert.ok(cf, 'cashflow present');
      assert.strictEqual(cf.days, 30);
      assert.strictEqual(cf.netCents, (cf.inCents + cf.overdueInCents) - (cf.outCents + cf.overdueOutCents));
    });

    await checkAsync('HTTP v4: emailing a draft invoice marks it Sent; the view link is public, wrong tokens 404', async () => {
      const cust = await req('POST', '/api/customers', { name: 'Email Customer', email: 'customer@example.com' });
      assert.strictEqual(cust.status, 201);
      const inv = await req('POST', '/api/invoices', {
        customerId: cust.data.customer.id, issueDate: TODAY, dueDate: '2999-01-01', storedStatus: 'draft',
        lines: [{ description: 'Emailed work', qty: 1, unitPriceCents: 10000, taxComponents: HST_ON }],
      });
      assert.strictEqual(inv.status, 201);
      const invId = inv.data.invoice.id;
      const em = await req('POST', `/api/invoices/${invId}/email`, {});
      assert.strictEqual(em.status, 200);
      assert.strictEqual(em.data.devMode, true); // test server has no email keys
      assert.strictEqual(em.data.invoice.computed.status, 'sent', 'draft became sent');
      const m = serverLog.match(/\/invoice-view\/([A-Za-z0-9_-]+)/);
      assert.ok(m, 'dev-mode invoice link was logged');
      const view = await fetch(BASE + '/invoice-view/' + m[1]); // no session cookie — public link
      assert.strictEqual(view.status, 200);
      const html = await view.text();
      assert.ok(html.includes(inv.data.invoice.number), 'view page shows the invoice number');
      assert.ok(html.includes('Emailed work'), 'view page shows the lines');
      assert.ok(html.includes('$113.00'), 'view page shows the total');
      const bad = await fetch(BASE + '/invoice-view/not-a-real-token');
      assert.strictEqual(bad.status, 404);
      // A customer with no email on file cannot be emailed.
      const plain = await req('POST', '/api/customers', { name: 'No Email Co' });
      const inv2 = await req('POST', '/api/invoices', {
        customerId: plain.data.customer.id, issueDate: TODAY, dueDate: '2999-01-01', storedStatus: 'sent',
        lines: [{ description: 'Work', qty: 1, unitPriceCents: 1000, taxComponents: HST_ON }],
      });
      const em2 = await req('POST', `/api/invoices/${inv2.data.invoice.id}/email`, {});
      assert.strictEqual(em2.status, 400);
    });

    /* ----- v4.1: SEO basics ----- */

    await checkAsync('HTTP v4.1 SEO: /robots.txt is a real text file — Allow /, Disallow /api/ and /invoice-view/, Sitemap line', async () => {
      const res = await fetch(BASE + '/robots.txt');
      assert.strictEqual(res.status, 200);
      assert.ok((res.headers.get('content-type') || '').includes('text/plain'), 'robots.txt served as text/plain');
      const body = await res.text();
      assert.ok(!body.includes('<!DOCTYPE html'), 'robots.txt must not be the SPA fallback HTML');
      assert.ok(body.includes('User-agent: *'), 'robots.txt has the user-agent line');
      assert.ok(body.includes('Allow: /'), 'robots.txt allows the site');
      assert.ok(body.includes('Disallow: /api/'), 'robots.txt disallows /api/');
      assert.ok(body.includes('Disallow: /invoice-view/'), 'robots.txt disallows /invoice-view/');
      assert.ok(body.includes('Sitemap: https://vaylobooks.com/sitemap.xml'), 'robots.txt points at the sitemap');
    });

    await checkAsync('HTTP v4.1 SEO: /sitemap.xml is well-formed XML listing only the homepage', async () => {
      const res = await fetch(BASE + '/sitemap.xml');
      assert.strictEqual(res.status, 200);
      assert.ok((res.headers.get('content-type') || '').includes('xml'), 'sitemap served as XML');
      const body = await res.text();
      assert.ok(!body.includes('<!DOCTYPE html'), 'sitemap must not be the SPA fallback HTML');
      assert.ok(body.startsWith('<?xml'), 'sitemap starts with an XML declaration');
      // Minimal well-formedness check: every opened tag closes in order.
      const stack = [];
      const tagRe = /<(\/?)([A-Za-z_][\w:.-]*)((?:"[^"]*"|'[^']*'|[^'"<>])*)(\/?)>/g;
      let m;
      while ((m = tagRe.exec(body)) !== null) {
        if (m[1] === '/') assert.strictEqual(stack.pop(), m[2], 'closing tag matches: ' + m[2]);
        else if (m[4] !== '/') stack.push(m[2]);
      }
      assert.deepStrictEqual(stack, [], 'all XML tags are closed');
      assert.ok(body.includes('<urlset'), 'sitemap has a urlset');
      assert.ok(body.includes('<loc>https://vaylobooks.com/</loc>'), 'sitemap lists the homepage');
      assert.strictEqual((body.match(/<loc>/g) || []).length, 1, 'sitemap lists exactly one URL');
      assert.ok(!body.includes('invoice-view'), 'sitemap must not list private invoice-view links');
      assert.ok(!body.includes('#'), 'sitemap must not list hash routes');
    });

    await checkAsync('HTTP v4.1 SEO: homepage carries the meta description, canonical, Open Graph and Twitter tags', async () => {
      const r = await req('GET', '/');
      assert.strictEqual(r.status, 200);
      const desc = 'VayloBooks is simple accounting built for Canadian small businesses: invoicing, expenses, and automatic GST/HST tracking for all 13 provinces. Free during early access.';
      assert.ok(r.text.includes('<meta name="description" content="' + desc + '">'), 'meta description present');
      assert.ok(r.text.includes('<link rel="canonical" href="https://vaylobooks.com/">'), 'canonical link present');
      assert.ok(r.text.includes('<meta property="og:title" content="VayloBooks — Simple accounting for Canadian small businesses">'), 'og:title matches the page title');
      assert.ok(r.text.includes('<meta property="og:description" content="' + desc + '">'), 'og:description present');
      assert.ok(r.text.includes('<meta property="og:type" content="website">'), 'og:type present');
      assert.ok(r.text.includes('<meta property="og:url" content="https://vaylobooks.com/">'), 'og:url present');
      assert.ok(r.text.includes('<meta name="twitter:card" content="summary_large_image">'), 'twitter:card present');
      assert.ok(r.text.includes('<meta property="og:image" content="https://vaylobooks.com/og-image.png">'), 'og:image present (logo share image, v2.3.0)');
      assert.ok(r.text.includes('<link rel="icon" href="/favicon.ico"'), 'favicon link present (v2.3.0)');
    });

    await checkAsync('HTTP v4: served page carries the freemium pricing view, charts, import and email UI — no price on the pricing view', async () => {
      const r = await req('GET', '/');
      assert.strictEqual(r.status, 200);
      for (const s of ['#/pricing', 'Free — forever', 'Coming soon', 'Pro pricing has not been set yet',
        'every feature is free for everyone', 'barChartSVG', 'donutSVG', 'Income vs expenses — last 6 months',
        'Where the money went — this quarter', 'Import CSV statement', 'Email to customer', 'Loading reports',
        'Custom rate…', 'displayStatus', 'optgroup', '<th class="right">Amount</th>']) {
        assert.ok(r.text.includes(s), 'page should contain: ' + s);
      }
      const start = r.text.indexOf('<h1>Pricing</h1>');
      assert.ok(start > 0, 'pricing view present');
      const slice = r.text.slice(start, r.text.indexOf('const TRUST_ROUTES'));
      assert.ok(!/\$\s?\d/.test(slice), 'no dollar price anywhere in the pricing view');
      assert.ok(slice.includes('Recurring invoices') && slice.includes('CSV statement import'), 'plan cards list their features');
    });
  } finally {
    proc.kill('SIGTERM');
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

(async () => {
  await smoke();
  console.log('');
  console.log(`RESULT: ${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    console.log('Failures:');
    for (const f of failures) console.log(' - ' + f);
    process.exit(1);
  }
})();
