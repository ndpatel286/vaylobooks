'use strict';
/*
 * Payment reminders (v2.10). Pure decision logic: given a business's data,
 * which invoices should get an automatic reminder today? Sending lives in
 * server.js; this file only decides, so it can be unit-tested.
 *
 * An invoice qualifies when it has been sent (not draft/cancelled), its due
 * date has passed, money is still owing, the customer has an email address,
 * and the last reminder (if any) was at least `intervalDays` ago.
 */

const tax = require('./tax');

function reminderSettings(business) {
  const r = (business && business.reminders) || {};
  const days = parseInt(r.intervalDays, 10);
  return {
    enabled: r.enabled === true,
    intervalDays: Number.isFinite(days) ? Math.min(30, Math.max(1, days)) : 7,
  };
}

function remindersDue(data, today) {
  const t = today || tax.todayString();
  const settings = reminderSettings(data.business);
  if (!settings.enabled) return [];
  const out = [];
  for (const inv of data.invoices || []) {
    if (inv.storedStatus !== 'sent') continue;
    if (!inv.dueDate || inv.dueDate >= t) continue;
    const c = tax.computeInvoice(inv, t);
    if (c.balanceCents <= 0) continue;
    const customer = (data.customers || []).find(x => x.id === inv.customerId) || {};
    const email = String(customer.email || '').trim();
    if (!email) continue;
    const log = Array.isArray(inv.reminders) ? inv.reminders : [];
    const last = log.length ? log[log.length - 1].date : '';
    if (last && tax.diffDays(last, t) < settings.intervalDays) continue;
    out.push({
      invoiceId: inv.id,
      number: inv.number,
      customerName: inv.customerName || customer.name || '',
      email,
      balanceCents: c.balanceCents,
      totalCents: c.totalCents,
      dueDate: inv.dueDate,
      daysOverdue: tax.diffDays(inv.dueDate, t),
    });
  }
  return out;
}

module.exports = { reminderSettings, remindersDue };
