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
 * Compute an invoice: subtotal, tax total, per-tax-name breakdown,
 * grand total, payments, balance, and the effective status.
 * invoice: { storedStatus: 'draft'|'sent'|'cancelled', dueDate, lines: [], payments: [] }
 * Effective status: cancelled > draft > paid > overdue > sent.
 */
function computeInvoice(invoice, todayStr) {
  let subtotalCents = 0;
  let taxCents = 0;
  const breakdown = {}; // name -> { name, rate, federal, taxCents }
  const lines = (invoice.lines || []).map(line => {
    const c = computeLine(line);
    subtotalCents += c.amountCents;
    taxCents += c.taxCents;
    for (const t of c.taxes) {
      if (!breakdown[t.name]) breakdown[t.name] = { name: t.name, rate: t.rate, federal: t.federal, taxCents: 0 };
      breakdown[t.name].taxCents += t.taxCents;
    }
    return Object.assign({}, line, c);
  });
  const totalCents = subtotalCents + taxCents;
  const paidCents = (invoice.payments || []).reduce((s, p) => s + (Math.round(Number(p.amountCents) || 0)), 0);
  const balanceCents = totalCents - paidCents;

  let status;
  if (invoice.storedStatus === 'cancelled') status = 'cancelled';
  else if (invoice.storedStatus === 'draft') status = 'draft';
  else if (totalCents > 0 && paidCents >= totalCents) status = 'paid';
  else if (invoice.dueDate && todayStr && invoice.dueDate < todayStr) status = 'overdue';
  else status = 'sent';

  return {
    lines,
    subtotalCents,
    taxCents,
    taxBreakdown: Object.values(breakdown),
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

module.exports = { TAX_TABLE, RATE_DENOM, ratePct, rateOptions, sanitizeComponents, computeLine, computeInvoice, splitTax, todayString };
