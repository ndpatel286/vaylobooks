'use strict';
/*
 * Canada sales-tax table (2026) and invoice money math.
 *
 * All money is integer cents. All rates are integers in units of 1/100000
 * (so 13% = 13000, 9.975% = 9975, 5% = 5000). Tax is rounded per component,
 * per line: taxCents = round(amountCents * rate / 100000).
 *
 * Each component is flagged `federal` when it is the GST or the HST
 * (the federal GST/HST system). PST / RST / QST components are provincial.
 * Reports use this split: GST/HST collected vs PST/QST collected, and the
 * GST/HST input tax credits (ITC) from expenses.
 */

const RATE_DENOM = 100000;

const TAX_TABLE = {
  AB: { province: 'Alberta', components: [ { name: 'GST', rate: 5000, federal: true } ] },
  BC: { province: 'British Columbia', components: [ { name: 'GST', rate: 5000, federal: true }, { name: 'PST', rate: 7000, federal: false } ] },
  MB: { province: 'Manitoba', components: [ { name: 'GST', rate: 5000, federal: true }, { name: 'RST', rate: 7000, federal: false } ] },
  NB: { province: 'New Brunswick', components: [ { name: 'HST', rate: 15000, federal: true } ] },
  NL: { province: 'Newfoundland and Labrador', components: [ { name: 'HST', rate: 15000, federal: true } ] },
  NS: { province: 'Nova Scotia', components: [ { name: 'HST', rate: 14000, federal: true } ] },
  NT: { province: 'Northwest Territories', components: [ { name: 'GST', rate: 5000, federal: true } ] },
  NU: { province: 'Nunavut', components: [ { name: 'GST', rate: 5000, federal: true } ] },
  ON: { province: 'Ontario', components: [ { name: 'HST', rate: 13000, federal: true } ] },
  PE: { province: 'Prince Edward Island', components: [ { name: 'HST', rate: 15000, federal: true } ] },
  QC: { province: 'Quebec', components: [ { name: 'GST', rate: 5000, federal: true }, { name: 'QST', rate: 9975, federal: false } ] },
  SK: { province: 'Saskatchewan', components: [ { name: 'GST', rate: 5000, federal: true }, { name: 'PST', rate: 6000, federal: false } ] },
  YT: { province: 'Yukon', components: [ { name: 'GST', rate: 5000, federal: true } ] },
};

function ratePct(rateUnits) {
  // 13000 -> "13", 9975 -> "9.975", 5000 -> "5"
  const s = (rateUnits / 1000).toFixed(3).replace(/\.?0+$/, '');
  return s;
}

/*
 * Rate choices offered for an invoice line in a given province:
 *  - none: no tax
 *  - full: every component of the province combined
 *  - one entry per individual component (e.g. "GST only" in BC/QC)
 */
function rateOptions(provinceCode) {
  const entry = TAX_TABLE[provinceCode] || TAX_TABLE.ON;
  const opts = [{ id: 'none', label: 'No tax (0%)', components: [] }];
  if (entry.components.length > 1) {
    const label = entry.components.map(c => `${c.name} ${ratePct(c.rate)}%`).join(' + ');
    opts.push({ id: 'full', label, components: entry.components.map(cloneComponent) });
    for (const c of entry.components) {
      opts.push({ id: 'only-' + c.name, label: `${c.name} only (${ratePct(c.rate)}%)`, components: [cloneComponent(c)] });
    }
  } else if (entry.components.length === 1) {
    const c = entry.components[0];
    opts.push({ id: 'full', label: `${c.name} ${ratePct(c.rate)}%`, components: [cloneComponent(c)] });
  }
  return opts;
}

function cloneComponent(c) {
  return { name: c.name, rate: c.rate, federal: !!c.federal };
}

/*
 * A custom-rate component (v4): the user types a percentage for one line.
 * It is stored on the line like any other component, named 'Custom', and
 * its tax is computed once on the (discounted) line amount by the normal
 * per-line math. It is deliberately NOT flagged federal: a made-up rate
 * must never inflate the GST/HST report's collected/ITC figures — it
 * lands in the provincial/other bucket of the tax breakdown instead.
 */
function customComponent(percent) {
  const pct = Number(percent) || 0;
  return { name: 'Custom', rate: Math.max(0, Math.round(pct * 1000)), federal: false };
}

function isCustomComponent(c) {
  return !!c && c.name === 'Custom';
}

function sanitizeComponents(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const c of input) {
    if (!c || typeof c.name !== 'string' || !Number.isFinite(Number(c.rate))) continue;
    out.push({ name: c.name.slice(0, 12), rate: Math.max(0, Math.round(Number(c.rate))), federal: !!c.federal });
  }
  return out.slice(0, 4);
}

/* Compute one invoice line: amount, per-component taxes, line tax, line total. */
function computeLine(line) {
  const qty = Number(line.qty) || 0;
  const unitPriceCents = Math.round(Number(line.unitPriceCents) || 0);
  const amountCents = Math.round(qty * unitPriceCents);
  const components = sanitizeComponents(line.taxComponents);
  const taxes = components.map(c => ({
    name: c.name,
    rate: c.rate,
    federal: c.federal,
    taxCents: Math.round(amountCents * c.rate / RATE_DENOM),
  }));
  const taxCents = taxes.reduce((s, t) => s + t.taxCents, 0);
  return { amountCents, taxes, taxCents, totalCents: amountCents + taxCents };
}

/*
 * Document discount (v2). Stored shape on an invoice/estimate:
 *   { type: 'percent', percentUnits }  — percentUnits uses RATE_DENOM units (10% = 10000)
 *   { type: 'amount',  amountCents }   — fixed amount off
 *   null / missing                     — no discount (all v1 records)
 *
 * ROUNDING RULE (documented, tested): the discount applies to the subtotal
 * BEFORE tax. The total discount is computed once (percent: round(subtotal *
 * percentUnits / 100000); amount: capped at the subtotal), then allocated to
 * lines in proportion to each line's share of the subtotal, rounded per line.
 * The LAST line with a positive amount absorbs any rounding remainder, so the
 * per-line allocations always sum exactly to the total discount. Tax is then
 * computed per line, per component, on the line's discounted amount, rounded
 * per line as usual.
 */
function sanitizeDiscount(input) {
  if (!input || typeof input !== 'object') return null;
  if (input.type === 'percent') {
    let units = Number(input.percentUnits);
    if (!Number.isFinite(units) && Number.isFinite(Number(input.percent))) units = Math.round(Number(input.percent) * 1000);
    units = Math.round(Number(units) || 0);
    if (units <= 0) return null;
    return { type: 'percent', percentUnits: Math.min(units, RATE_DENOM) };
  }
  if (input.type === 'amount') {
    const amountCents = Math.round(Number(input.amountCents) || 0);
    if (amountCents <= 0) return null;
    return { type: 'amount', amountCents };
  }
  return null;
}

/*
 * Compute the lines of any document (invoice, estimate, bill) with an
 * optional discount. Returns computed lines (each with amountCents,
 * discountCents, discountedAmountCents, taxes, taxCents, totalCents),
 * subtotalCents (before discount), discountCents, taxCents and the
 * per-tax-name breakdown.
 */
function computeDocLines(doc) {
  const raw = (doc.lines || []).map(line => {
    const qty = Number(line.qty) || 0;
    const unitPriceCents = Math.round(Number(line.unitPriceCents) || 0);
    return { line, amountCents: Math.round(qty * unitPriceCents) };
  });
  const subtotalCents = raw.reduce((s, r) => s + r.amountCents, 0);
  const discount = sanitizeDiscount(doc.discount);
  let discountCents = 0;
  if (discount && subtotalCents > 0) {
    discountCents = discount.type === 'percent'
      ? Math.round(subtotalCents * discount.percentUnits / RATE_DENOM)
      : Math.min(discount.amountCents, subtotalCents);
  }
  const lastPositive = raw.reduce((acc, r, i) => (r.amountCents > 0 ? i : acc), -1);
  let allocated = 0;
  let taxCents = 0;
  const breakdown = {}; // name -> { name, rate, federal, taxCents }
  const lines = raw.map((r, i) => {
    let lineDiscount = 0;
    if (discountCents > 0 && r.amountCents > 0) {
      if (i === lastPositive) lineDiscount = discountCents - allocated;
      else lineDiscount = Math.round(discountCents * r.amountCents / subtotalCents);
      allocated += lineDiscount;
    }
    const discountedAmountCents = r.amountCents - lineDiscount;
    const components = sanitizeComponents(r.line.taxComponents);
    const taxes = components.map(c => ({
      name: c.name,
      rate: c.rate,
      federal: c.federal,
      taxCents: Math.round(discountedAmountCents * c.rate / RATE_DENOM),
    }));
    const lineTax = taxes.reduce((s, t) => s + t.taxCents, 0);
    taxCents += lineTax;
    for (const t of taxes) {
      // Keyed by name + rate so two different custom rates stay separate;
      // province components always share one rate per name, so their
      // breakdown entries are unchanged.
      const key = t.name + '|' + t.rate;
      if (!breakdown[key]) breakdown[key] = { name: t.name, rate: t.rate, federal: t.federal, taxCents: 0 };
      breakdown[key].taxCents += t.taxCents;
    }
    return Object.assign({}, r.line, {
      amountCents: r.amountCents,
      discountCents: lineDiscount,
      discountedAmountCents,
      taxes,
      taxCents: lineTax,
      totalCents: discountedAmountCents + lineTax,
    });
  });
  return { lines, subtotalCents, discountCents, taxCents, taxBreakdown: Object.values(breakdown) };
}

function sumPayments(doc) {
  return (doc.payments || []).reduce((s, p) => s + (Math.round(Number(p.amountCents) || 0)), 0);
}

/*
 * Compute an invoice: subtotal, discount, tax total, per-tax-name breakdown,
 * grand total, payments, balance, and the effective status.
 * invoice: { storedStatus: 'draft'|'sent'|'cancelled', dueDate, lines: [], payments: [], discount? }
 * Effective status: cancelled > draft > paid > overdue > sent.
 */
function computeInvoice(invoice, todayStr) {
  const d = computeDocLines(invoice);
  const discountedSubtotalCents = d.subtotalCents - d.discountCents;
  const totalCents = discountedSubtotalCents + d.taxCents;
  const paidCents = sumPayments(invoice);
  const balanceCents = totalCents - paidCents;

  let status;
  if (invoice.storedStatus === 'cancelled') status = 'cancelled';
  else if (invoice.storedStatus === 'draft') status = 'draft';
  else if (totalCents > 0 && paidCents >= totalCents) status = 'paid';
  else if (invoice.dueDate && todayStr && invoice.dueDate < todayStr) status = 'overdue';
  else status = 'sent';

  return {
    lines: d.lines,
    subtotalCents: d.subtotalCents,
    discountCents: d.discountCents,
    discountedSubtotalCents,
    taxCents: d.taxCents,
    taxBreakdown: d.taxBreakdown,
    totalCents,
    paidCents,
    balanceCents,
    status,
  };
}

/*
 * Compute an estimate/quote. Same money math as an invoice, no payments.
 * estimate: { storedStatus: 'draft'|'sent'|'accepted'|'declined'|'converted',
 *             validUntil, lines: [], discount? }
 * Effective status: a still-open 'sent' estimate past its valid-until date
 * reads as 'expired'; every other stored status is shown as stored.
 */
function computeEstimate(estimate, todayStr) {
  const d = computeDocLines(estimate);
  const discountedSubtotalCents = d.subtotalCents - d.discountCents;
  const totalCents = discountedSubtotalCents + d.taxCents;

  let status = estimate.storedStatus || 'draft';
  if (status === 'sent' && estimate.validUntil && todayStr && estimate.validUntil < todayStr) status = 'expired';

  return {
    lines: d.lines,
    subtotalCents: d.subtotalCents,
    discountCents: d.discountCents,
    discountedSubtotalCents,
    taxCents: d.taxCents,
    taxBreakdown: d.taxBreakdown,
    totalCents,
    paidCents: 0,
    balanceCents: totalCents,
    status,
  };
}

/*
 * Compute a bill (accounts payable). Lines each carry an expense `category`;
 * the tax on a bill is tax PAID (its federal part is an input tax credit).
 * bill: { storedStatus: 'draft'|'active'|'cancelled', dueDate, lines: [], payments: [] }
 * Effective status: cancelled > draft > paid > overdue > partial > unpaid.
 */
function computeBill(bill, todayStr) {
  const d = computeDocLines(bill);
  const discountedSubtotalCents = d.subtotalCents - d.discountCents;
  const totalCents = discountedSubtotalCents + d.taxCents;
  const paidCents = sumPayments(bill);
  const balanceCents = totalCents - paidCents;

  let status;
  if (bill.storedStatus === 'cancelled') status = 'cancelled';
  else if (bill.storedStatus === 'draft') status = 'draft';
  else if (totalCents > 0 && paidCents >= totalCents) status = 'paid';
  else if (bill.dueDate && todayStr && bill.dueDate < todayStr && balanceCents > 0) status = 'overdue';
  else if (paidCents > 0) status = 'partial';
  else status = 'unpaid';

  return {
    lines: d.lines,
    subtotalCents: d.subtotalCents,
    discountCents: d.discountCents,
    discountedSubtotalCents,
    taxCents: d.taxCents,
    taxBreakdown: d.taxBreakdown,
    totalCents,
    paidCents,
    balanceCents,
    status,
  };
}

/* Federal (GST/HST) vs provincial (PST/RST/QST) tax inside a computed invoice. */
function splitTax(computed) {
  let federalCents = 0;
  let provincialCents = 0;
  for (const b of computed.taxBreakdown) {
    // A user-typed Custom rate is neither GST/HST nor a provincial tax —
    // it stays in the invoice totals but out of both report buckets.
    if (isCustomComponent(b)) continue;
    if (b.federal) federalCents += b.taxCents; else provincialCents += b.taxCents;
  }
  return { federalCents, provincialCents };
}

function todayString(d) {
  const dt = d ? new Date(d) : new Date();
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const day = String(dt.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/* ---- date helpers on 'YYYY-MM-DD' strings (UTC math, no DST drift) ---- */

function parseDateStr(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return null;
  return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
}

function fmtDateStr(y, m, d) {
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function addDays(dateStr, n) {
  const p = parseDateStr(dateStr);
  if (!p) return dateStr;
  const dt = new Date(Date.UTC(p.y, p.m - 1, p.d));
  dt.setUTCDate(dt.getUTCDate() + (Number(n) || 0));
  return fmtDateStr(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

/* Add whole months, clamping the day to the target month's length
   (e.g. Jan 31 + 1 month = Feb 28). */
function addMonths(dateStr, n) {
  const p = parseDateStr(dateStr);
  if (!p) return dateStr;
  const total = (p.y * 12 + (p.m - 1)) + (Number(n) || 0);
  const y = Math.floor(total / 12);
  const m = (total % 12) + 1;
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return fmtDateStr(y, m, Math.min(p.d, last));
}

/* Whole days from a to b (b - a); negative when b is before a. */
function diffDays(a, b) {
  const pa = parseDateStr(a);
  const pb = parseDateStr(b);
  if (!pa || !pb) return 0;
  return Math.round((Date.UTC(pb.y, pb.m - 1, pb.d) - Date.UTC(pa.y, pa.m - 1, pa.d)) / 86400000);
}

module.exports = {
  TAX_TABLE, RATE_DENOM, ratePct, rateOptions, sanitizeComponents, sanitizeDiscount,
  customComponent, isCustomComponent,
  computeLine, computeDocLines, computeInvoice, computeEstimate, computeBill,
  splitTax, todayString, addDays, addMonths, diffDays,
};
