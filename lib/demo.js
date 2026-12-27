'use strict';
/*
 * Live-demo account support (v3).
 *
 * The demo user (demo@vaylobooks.com) is a normal account whose data
 * partition is wiped and re-seeded on every demo login, so every visitor
 * sees the same clean, believable sample business: "Maple Lane Bakery",
 * an Ontario bakery (HST 13%).
 *
 * All seed dates are relative to today (recent days; the paid/sent
 * invoices, expenses, bill, estimate and income are also clamped into the
 * current quarter when the quarter is young) so the dashboard and the
 * GST/HST report always look alive. All money math goes through the app's
 * own tax code paths — records are stored in exactly the shapes the API
 * itself creates, and totals are whatever lib/tax.js computes from them.
 */
const auth = require('./auth');
const tax = require('./tax');
const reports = require('./reports');
const { emptyUserData } = require('./store');

const DEMO_EMAIL = 'demo@vaylobooks.com';

function isDemoUser(user) {
  return !!user && String(user.email || '').toLowerCase() === DEMO_EMAIL;
}

const HST_ON = [{ name: 'HST', rate: 13000, federal: true }];
const HST_LABEL = 'HST 13%';

/* The later of two 'YYYY-MM-DD' strings (string compare is safe here). */
function later(a, b) { return a >= b ? a : b; }

function seedDemoData(store, userId) {
  const today = tax.todayString();
  const quarter = reports.quarterRange(today);
  const daysAgo = n => tax.addDays(today, -n);
  // Recent date, but never before the start of the current quarter.
  const inQuarter = n => later(daysAgo(n), quarter.from);
  const now = new Date().toISOString();
  const id = () => auth.newId();

  const data = emptyUserData();

  data.business = Object.assign(data.business, {
    name: 'Maple Lane Bakery',
    ownerName: 'Sam Maple',
    email: 'hello@maplelanebakery.ca',
    phone: '416-555-0134',
    address: '128 Maple Lane\nToronto, ON  M4E 1V5',
    province: 'ON',
    taxNumber: '123456789 RT0001',
    defaultTaxOption: 'full',
    invoicePrefix: 'INV',
    nextInvoiceNumber: 1004,
    estimatePrefix: 'EST',
    nextEstimateNumber: 1002,
    accentColor: '#F97316',
    currency: 'CAD',
  });

  const harbour = { id: id(), name: 'Harbour Café', contact: 'Priya Shah', email: 'orders@harbourcafe.example', phone: '416-555-0119', address: '44 Queens Quay W\nToronto, ON', createdAt: now };
  const juniper = { id: id(), name: 'Juniper Yoga Studio', contact: 'Alex Tremblay', email: 'hello@juniperyoga.example', phone: '416-555-0142', address: '9 Ossington Ave\nToronto, ON', createdAt: now };
  const northwood = { id: id(), name: 'Northwood Dental', contact: 'Front Desk', email: 'office@northwooddental.example', phone: '416-555-0177', address: '2100 Yonge St\nToronto, ON', createdAt: now };
  data.customers = [harbour, juniper, northwood];

  const sourdough = { id: id(), name: 'Sourdough loaf', description: 'Sourdough loaf', priceCents: 850, taxComponents: HST_ON, taxLabel: HST_LABEL, type: 'product', createdAt: now };
  const croissant = { id: id(), name: 'Butter croissants (box of 6)', description: 'Butter croissants (box of 6)', priceCents: 1800, taxComponents: HST_ON, taxLabel: HST_LABEL, type: 'product', createdAt: now };
  const delivery = { id: id(), name: 'Wholesale bread delivery (weekly)', description: 'Wholesale bread delivery (weekly)', priceCents: 15000, taxComponents: HST_ON, taxLabel: HST_LABEL, type: 'service', createdAt: now };
  data.products = [sourdough, croissant, delivery];

  const mill = { id: id(), name: 'Golden Mill Flour Co.', contact: 'Orders Desk', email: 'orders@goldenmill.example', phone: '519-555-0108', address: '77 Industrial Rd\nGuelph, ON', notes: '', createdAt: now };
  data.vendors = [mill];

  const line = (product, qty) => ({
    description: product.description, qty, unitPriceCents: product.priceCents,
    taxComponents: product.taxComponents, taxLabel: product.taxLabel, productId: product.id,
  });

  // INV-1001 — PAID. 40 loaves + 10 croissant boxes:
  // subtotal $520.00, HST $67.60, total $587.60, paid in full.
  const paidIssue = inQuarter(12);
  let paidDate = tax.addDays(paidIssue, 2);
  if (paidDate > today) paidDate = today;
  const invPaid = {
    id: id(), number: 'INV-1001', customerId: harbour.id, customerName: harbour.name,
    issueDate: paidIssue, dueDate: tax.addDays(paidIssue, 14), poNumber: '', discount: null,
    lines: [line(sourdough, 40), line(croissant, 10)], notes: 'Weekly standing order.',
    storedStatus: 'sent',
    payments: [{ id: id(), amountCents: 58760, date: paidDate, method: 'E-transfer', createdAt: now }],
    createdAt: now,
  };

  // INV-1002 — SENT, still outstanding. Weekly delivery + 20 loaves:
  // subtotal $320.00, HST $41.60, total $361.60.
  const sentIssue = inQuarter(5);
  const invSent = {
    id: id(), number: 'INV-1002', customerId: juniper.id, customerName: juniper.name,
    issueDate: sentIssue, dueDate: tax.addDays(today, 9), poNumber: '', discount: null,
    lines: [line(delivery, 1), line(sourdough, 20)], notes: '',
    storedStatus: 'sent', payments: [], createdAt: now,
  };

  // INV-1003 — OVERDUE. 25 croissant boxes:
  // subtotal $450.00, HST $58.50, total $508.50, due 10 days ago.
  const invOverdue = {
    id: id(), number: 'INV-1003', customerId: northwood.id, customerName: northwood.name,
    issueDate: daysAgo(24), dueDate: daysAgo(10), poNumber: '', discount: null,
    lines: [line(croissant, 25)], notes: 'For the staff kitchen.',
    storedStatus: 'sent', payments: [], createdAt: now,
  };
  data.invoices = [invPaid, invSent, invOverdue];

  // Expenses — each carries the HST paid, so input tax credits show up.
  // ITC from expenses: 5460 + 1820 + 832 + 1196 = 9308 ($93.08).
  data.expenses = [
    { id: id(), date: inQuarter(9), vendor: 'Packaging Depot', category: 'Supplies', preTaxCents: 42000, taxCents: 5460, note: 'Cake boxes and bags', customerId: '', createdAt: now },
    { id: id(), date: inQuarter(6), vendor: 'Toronto Hydro', category: 'Utilities', preTaxCents: 14000, taxCents: 1820, note: 'Ovens run all morning', customerId: '', createdAt: now },
    { id: id(), date: inQuarter(3), vendor: 'Staples', category: 'Office supplies', preTaxCents: 6400, taxCents: 832, note: 'Labels and printer paper', customerId: '', createdAt: now },
    { id: id(), date: inQuarter(2), vendor: 'Esso', category: 'Vehicle', preTaxCents: 9200, taxCents: 1196, note: 'Delivery van fuel', customerId: '', createdAt: now },
  ];

  // One bill — flour from the mill, partly paid. $420.00 + HST $54.60 =
  // $474.60 total; $200.00 paid, $274.60 still owing. Its HST is also an ITC.
  data.bills = [{
    id: id(), vendorId: mill.id, vendorName: mill.name, number: 'GM-2214',
    issueDate: inQuarter(14), dueDate: tax.addDays(today, 6),
    lines: [{ description: 'Bread flour — 20 kg bags', qty: 10, unitPriceCents: 4200, taxComponents: HST_ON, taxLabel: HST_LABEL, productId: '', category: 'Supplies' }],
    notes: '', storedStatus: 'active',
    payments: [{ id: id(), amountCents: 20000, date: inQuarter(7), method: 'E-transfer', createdAt: now }],
    createdAt: now,
  }];

  // One estimate — a wedding order quote for the café. $430.00 + HST
  // $55.90 = $485.90.
  data.estimates = [{
    id: id(), number: 'EST-1001', customerId: harbour.id, customerName: harbour.name,
    issueDate: inQuarter(3), validUntil: tax.addDays(today, 14), discount: null,
    lines: [
      { description: 'Wedding cake tasting & consultation', qty: 1, unitPriceCents: 25000, taxComponents: HST_ON, taxLabel: HST_LABEL, productId: '' },
      { description: 'Butter croissants (box of 6)', qty: 10, unitPriceCents: 1800, taxComponents: HST_ON, taxLabel: HST_LABEL, productId: croissant.id },
    ],
    notes: 'Quote for a June wedding.', storedStatus: 'sent', convertedInvoiceId: '', createdAt: now,
  }];

  // One other-income entry — market stall cash sales. $185.00 + HST $24.05.
  data.incomes = [{
    id: id(), date: inQuarter(4), source: 'Farmers’ market stall — cash sales',
    preTaxCents: 18500, taxCents: 2405, note: 'Saturday market', createdAt: now,
  }];

  store.db.data[userId] = data;
  return data;
}

module.exports = { DEMO_EMAIL, isDemoUser, seedDemoData };
