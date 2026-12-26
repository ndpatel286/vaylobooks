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
 *   data: { [userId]: { business, customers: [], invoices: [], expenses: [], incomes: [] } }
 * }
 * Records are partitioned by userId under `data`.
 */
const fs = require('fs');
const path = require('path');

function emptyDb() {
  return { users: [], sessions: [], verifyTokens: [], resetTokens: [], data: {} };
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
    currency: 'CAD',
  };
}

function emptyUserData() {
  return { business: defaultBusiness(), customers: [], invoices: [], expenses: [], incomes: [] };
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
    if (!d.business) d.business = defaultBusiness();
    for (const k of ['customers', 'invoices', 'expenses', 'incomes']) {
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
