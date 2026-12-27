'use strict';
/*
 * JSON-file data store with atomic writes and a serialized write queue.
 *
 * Layout: <dataDir>/db.json
 * {
 *   users:        [{ id, email, passSalt, passHash, verified, createdAt }],
 *   sessions:     [{ tokenHash, userId, expiresAt }],
 *   verifyTokens: [{ tokenHash, userId, expiresAt }],
 *   resetTokens:  [{ tokenHash, userId, expiresAt }],
 *   invoiceViewTokens: [{ tokenHash, userId, invoiceId, expiresAt }], (v4)
 *   data: { [userId]: { business, customers: [], invoices: [], expenses: [],
 *                       incomes: [], vendors: [], estimates: [], bills: [],
 *                       products: [], recurring: [] } }
 * }
 * Records are partitioned by userId under `data`.
 *
 * MIGRATION: v1 data files lack the v2 collections and the v2 business
 * fields. userData() fills every missing collection with [] and merges the
 * business profile over defaultBusiness(), so a v1 file loads unchanged in
 * behaviour and gains the new defaults. Record-level v2 fields (invoice
 * discount, poNumber, expense receipt) are optional everywhere they are
 * read, so v1 records need no rewriting.
 */
const fs = require('fs');
const path = require('path');

function emptyDb() {
  return { users: [], sessions: [], verifyTokens: [], resetTokens: [], invoiceViewTokens: [], data: {} };
}

function defaultBusiness() {
  return {
    name: '',
    ownerName: '',
    email: '',
    phone: '',
    address: '',
    province: 'ON',
    taxNumber: '', // GST/HST number
    defaultTaxOption: 'full',
    invoicePrefix: 'INV',
    nextInvoiceNumber: 1001,
    estimatePrefix: 'EST',
    nextEstimateNumber: 1001,
    accentColor: '#F97316',
    logoFile: '', // filename under DATA_DIR/uploads/<userId>/, '' = no logo
    logoMime: '',
    currency: 'CAD',
  };
}

const COLLECTIONS = ['customers', 'invoices', 'expenses', 'incomes', 'vendors', 'estimates', 'bills', 'products', 'recurring'];

function emptyUserData() {
  const d = { business: defaultBusiness() };
  for (const k of COLLECTIONS) d[k] = [];
  return d;
}

class Store {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'db.json');
    this.db = emptyDb();
    this.queue = Promise.resolve();
    fs.mkdirSync(dataDir, { recursive: true });
    if (fs.existsSync(this.file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        this.db = Object.assign(emptyDb(), parsed);
        if (!this.db.data) this.db.data = {};
      } catch (e) {
        // Corrupt file: keep it for inspection, start fresh rather than crash.
        fs.renameSync(this.file, this.file + '.corrupt-' + Date.now());
        this.db = emptyDb();
      }
    }
  }

  userData(userId) {
    if (!this.db.data[userId]) this.db.data[userId] = emptyUserData();
    const d = this.db.data[userId];
    // Merge over defaults: existing values win, missing (v1) fields gain
    // their v2 defaults. This is the whole v1 -> v2 data migration.
    d.business = Object.assign(defaultBusiness(), d.business || {});
    for (const k of COLLECTIONS) {
      if (!Array.isArray(d[k])) d[k] = [];
    }
    return d;
  }

  /* Serialize all writes; each write is atomic (temp file + rename). */
  save() {
    this.queue = this.queue.then(() => {
      const tmp = this.file + '.tmp-' + process.pid;
      fs.writeFileSync(tmp, JSON.stringify(this.db, null, 2));
      fs.renameSync(tmp, this.file);
    }).catch(err => {
      console.error('[store] write failed:', err && err.message);
    });
    return this.queue;
  }
}

module.exports = { Store, defaultBusiness, emptyUserData };
