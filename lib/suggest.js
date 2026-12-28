'use strict';
/*
 * Smart organizing for the CSV import (v6).
 *
 * Category suggestions for statement lines, from two rule sources:
 *  1. the customer's own history — if their past expenses say vendor X
 *     is category Y, a new line naming X suggests Y ("learned"), and
 *  2. a starter dictionary of common Canadian vendors and keywords.
 *
 * Pure rules on purpose: no AI service, no cost, and no customer data
 * ever leaves their account. A suggestion only pre-fills the import
 * review screen — the customer sees it, can change it, and nothing is
 * saved until they confirm. Because the learned rules are re-derived
 * from the customer's entries on every preview, correcting a category
 * once teaches the app for next time.
 */

const STARTER = [
  { keys: ['esso', 'petro-canada', 'petro canada', 'shell canada', 'husky energy', 'pioneer gas', 'ultramar', 'irving oil', 'gas bar', 'fuel'], category: 'Vehicle' },
  { keys: ['toronto hydro', 'hydro one', 'bc hydro', 'hydro-quebec', 'hydro québec', 'enbridge', 'fortisbc', 'epcor', 'rogers', 'bell canada', 'telus', 'fido', 'koodo', 'freedom mobile', 'videotron', 'shaw cable'], category: 'Utilities' },
  { keys: ['staples', 'grand & toy', 'grand and toy', 'office depot', 'bureau en gros', 'printer paper'], category: 'Office supplies' },
  { keys: ['tim hortons', 'starbucks', 'mcdonalds', 'mcdonald', 'subway', 'restaurant', 'pizza', 'diner', 'grill', 'kitchen', 'eatery'], category: 'Meals' },
  { keys: ['amazon', 'costco', 'walmart', 'dollarama', 'canadian tire', 'home depot', 'rona', 'home hardware'], category: 'Supplies' },
  { keys: ['microsoft', 'adobe', 'shopify', 'quickbooks', 'intuit', 'zoom', 'dropbox', 'notion', 'godaddy', 'google workspace', 'hosting', 'domain name'], category: 'Software' },
  { keys: ['air canada', 'westjet', 'via rail', 'uber', 'lyft', 'airbnb', 'booking.com', 'expedia', 'marriott', 'hilton'], category: 'Travel' },
  { keys: ['intact insurance', 'aviva', 'co-operators', 'cooperators', 'desjardins', 'insurance premium'], category: 'Insurance' },
  { keys: ['bank fee', 'service charge', 'nsf fee', 'account fee', 'monthly plan fee', 'interac fee'], category: 'Bank fees' },
  { keys: ['facebook ads', 'google ads', 'meta ads', 'instagram ads', 'advertising'], category: 'Advertising' },
  { keys: ['rent payment', 'lease payment', 'landlord'], category: 'Rent' },
];

function norm(s) { return String(s || '').toLowerCase(); }

function tokens(s) {
  return new Set(norm(s).split(/[^a-z0-9]+/).filter(Boolean));
}

/* Long keys match as substrings; short keys must be a whole word, so
 * "rent" never fires on "current" and "uber" never on "hubert". */
function keyMatches(descNorm, descTokens, key) {
  if (key.length >= 5) return descNorm.includes(key);
  return descTokens.has(key);
}

/* vendor name (lowercased) -> most-used category in the customer's expenses */
function learnedRules(data) {
  const counts = new Map();
  for (const e of data.expenses || []) {
    const v = norm(e.vendor).trim();
    if (!v || !e.category) continue;
    if (!counts.has(v)) counts.set(v, new Map());
    const m = counts.get(v);
    m.set(e.category, (m.get(e.category) || 0) + 1);
  }
  const rules = [];
  for (const [v, m] of counts) {
    let best = null;
    let bestN = 0;
    for (const [cat, n] of m) if (n > bestN) { best = cat; bestN = n; }
    if (best) rules.push({ key: v, category: best });
  }
  rules.sort((a, b) => b.key.length - a.key.length); // longest vendor name wins
  return rules;
}

function suggestCategory(description, data) {
  const desc = norm(description).trim();
  if (!desc) return null;
  const toks = tokens(desc);
  for (const r of learnedRules(data || {})) {
    if (keyMatches(desc, toks, r.key)) return { category: r.category, source: 'history' };
  }
  for (const rule of STARTER) {
    for (const k of rule.keys) {
      if (keyMatches(desc, toks, k)) return { category: rule.category, source: 'starter' };
    }
  }
  return null;
}

module.exports = { suggestCategory, learnedRules, STARTER };
