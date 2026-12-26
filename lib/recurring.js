'use strict';
/*
 * Recurring invoice templates (v2).
 *
 * A template: { id, customerId, customerName, lines, notes, frequency,
 *   startDate, endDate ('' = none), count (0/null = no limit), dueInDays,
 *   storedStatus: 'active'|'paused', lastGeneratedDate ('' = none yet),
 *   nextDate (maintained for display) }
 *
 * Occurrences fall on startDate, then step by frequency. An occurrence is
 * generated as a DRAFT invoice once its date is <= today, provided it is
 * <= endDate (when set) and its 0-based index is < count (when set).
 * lastGeneratedDate records the newest generated occurrence, so a pass can
 * never generate the same occurrence twice.
 */
const { addDays, addMonths } = require('./tax');

const FREQUENCIES = ['weekly', 'biweekly', 'monthly', 'quarterly', 'yearly'];

function step(dateStr, frequency) {
  switch (frequency) {
    case 'weekly': return addDays(dateStr, 7);
    case 'biweekly': return addDays(dateStr, 14);
    case 'monthly': return addMonths(dateStr, 1);
    case 'quarterly': return addMonths(dateStr, 3);
    case 'yearly': return addMonths(dateStr, 12);
    default: return addMonths(dateStr, 1);
  }
}

function occurrenceAllowed(tpl, dateStr, idx) {
  if (!dateStr) return false;
  if (tpl.endDate && dateStr > tpl.endDate) return false;
  if (tpl.count && idx >= tpl.count) return false;
  return true;
}

/* First occurrence not yet generated (ignores whether it is due yet). */
function nextOccurrence(tpl) {
  if (!tpl.startDate) return null;
  let date = tpl.startDate;
  let idx = 0;
  for (let guard = 0; guard < 5000; guard++) {
    if (!occurrenceAllowed(tpl, date, idx)) return null;
    if (!tpl.lastGeneratedDate || date > tpl.lastGeneratedDate) return date;
    date = step(date, tpl.frequency);
    idx++;
  }
  return null;
}

/*
 * Generate every due occurrence for every active template in `data`
 * (mutates data: pushes draft invoices, advances lastGeneratedDate and
 * nextDate). `makeNumber` is a callback returning the next invoice number.
 * Returns the list of invoices created (possibly empty).
 */
function generateDue(data, todayStr, makeNumber) {
  const created = [];
  for (const tpl of data.recurring || []) {
    if (!tpl.startDate) { tpl.nextDate = null; continue; }
    // Walk to the first ungenerated occurrence.
    let date = tpl.startDate;
    let idx = 0;
    for (let guard = 0; guard < 5000; guard++) {
      if (!occurrenceAllowed(tpl, date, idx)) break;
      if (!tpl.lastGeneratedDate || date > tpl.lastGeneratedDate) break;
      date = step(date, tpl.frequency);
      idx++;
    }
    if (tpl.storedStatus === 'active') {
      for (let guard = 0; guard < 5000; guard++) {
        if (!occurrenceAllowed(tpl, date, idx)) break;
        if (date > todayStr) break;
        const inv = {
          id: require('crypto').randomUUID(),
          number: makeNumber(),
          customerId: tpl.customerId || '',
          customerName: tpl.customerName || '',
          issueDate: date,
          dueDate: addDays(date, Number.isFinite(Number(tpl.dueInDays)) ? Number(tpl.dueInDays) : 30),
          lines: JSON.parse(JSON.stringify(tpl.lines || [])),
          notes: tpl.notes || '',
          discount: null,
          poNumber: '',
          storedStatus: 'draft',
          payments: [],
          recurringId: tpl.id,
          recurringDate: date,
          createdAt: new Date().toISOString(),
        };
        data.invoices.push(inv);
        created.push(inv);
        tpl.lastGeneratedDate = date;
        date = step(date, tpl.frequency);
        idx++;
      }
    }
    tpl.nextDate = occurrenceAllowed(tpl, date, idx) ? date : null;
  }
  return created;
}

module.exports = { FREQUENCIES, step, nextOccurrence, generateDue };
