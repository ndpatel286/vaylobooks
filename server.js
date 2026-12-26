'use strict';
/*
 * VayloBooks — Canada-first accounting for small businesses.
 * Zero external dependencies: Node built-ins only (http, crypto, fs, path).
 * Data lives in a JSON store under DATA_DIR (Railway volume in production).
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { Store } = require('./lib/store');
const auth = require('./lib/auth');
const tax = require('./lib/tax');
const reports = require('./lib/reports');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const APP_URL = (process.env.APP_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
const MAIL_FROM = process.env.MAIL_FROM || '';
const EMAIL_ENABLED = !!(RESEND_API_KEY && MAIL_FROM);
const SESSION_DAYS = 30;

const store = new Store(DATA_DIR);
const db = store.db;

if (EMAIL_ENABLED) {
  console.log(`[vaylobooks] Email enabled via Resend (from ${MAIL_FROM}).`);
} else {
  console.log('[vaylobooks] DEV MODE: RESEND_API_KEY / MAIL_FROM not set. ' +
    'Verification and password-reset links are printed to this console, and new accounts are auto-verified.');
}

/* ---------------- email ---------------- */

async function sendEmail(to, subject, html) {
  if (!EMAIL_ENABLED) {
    console.log(`[vaylobooks] DEV MODE email to ${to}: ${subject}`);
    return false;
  }
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: MAIL_FROM, to: [to], subject, html }),
    });
    if (!res.ok) console.error('[vaylobooks] Resend error:', res.status, await res.text());
    return res.ok;
  } catch (e) {
    console.error('[vaylobooks] Resend send failed:', e.message);
    return false;
  }
}

async function sendVerifyEmail(user) {
  const token = auth.randomToken(32);
  db.verifyTokens = db.verifyTokens.filter(t => t.userId !== user.id);
  db.verifyTokens.push({ tokenHash: auth.hashToken(token), userId: user.id, expiresAt: Date.now() + 24 * 3600 * 1000 });
  await store.save();
  const link = `${APP_URL}/verify?token=${token}`;
  if (!EMAIL_ENABLED) console.log(`[vaylobooks] DEV MODE verify link for ${user.email}: ${link}`);
  await sendEmail(user.email, 'Verify your VayloBooks account',
    `<p>Welcome to VayloBooks.</p><p><a href="${link}">Click here to verify your email</a> — this link expires in 24 hours.</p>`);
}

async function sendResetEmail(user) {
  const token = auth.randomToken(32);
  db.resetTokens = db.resetTokens.filter(t => t.userId !== user.id);
  db.resetTokens.push({ tokenHash: auth.hashToken(token), userId: user.id, expiresAt: Date.now() + 3600 * 1000 });
  await store.save();
  const link = `${APP_URL}/reset?token=${token}`;
  if (!EMAIL_ENABLED) console.log(`[vaylobooks] DEV MODE password reset link for ${user.email}: ${link}`);
  await sendEmail(user.email, 'Reset your VayloBooks password',
    `<p>We received a request to reset your VayloBooks password.</p><p><a href="${link}">Click here to choose a new password</a> — this link expires in 1 hour. If you did not ask for this, you can ignore this email.</p>`);
}

/* ---------------- helpers ---------------- */

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function money(cents) {
  const v = Math.round(Number(cents) || 0) / 100;
  return '$' + v.toLocaleString('en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function findUserByEmail(email) {
  const e = String(email || '').trim().toLowerCase();
  return db.users.find(u => u.email === e) || null;
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function sessionUser(req) {
  const token = parseCookies(req).vb_session;
  if (!token) return null;
  const hash = auth.hashToken(token);
  const idx = db.sessions.findIndex(s => s.tokenHash === hash);
  if (idx === -1) return null;
  const sess = db.sessions[idx];
  if (sess.expiresAt < Date.now()) { db.sessions.splice(idx, 1); store.save(); return null; }
  return db.users.find(u => u.id === sess.userId) || null;
}

function setSessionCookie(res, token) {
  const maxAge = SESSION_DAYS * 24 * 3600;
  res.setHeader('Set-Cookie', `vb_session=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAge}`);
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', 'vb_session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0');
}

function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > 1024 * 1024) { reject(new Error('Body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function cleanStr(v, max) {
  return String(v == null ? '' : v).slice(0, max || 300);
}

function cleanDate(v) {
  const s = cleanStr(v, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '';
}

function cents(v) {
  return Math.round(Number(v) || 0);
}

/* Present an invoice with computed totals/status and customer name filled in. */
function presentInvoice(data, inv) {
  const customer = data.customers.find(c => c.id === inv.customerId);
  const c = tax.computeInvoice(inv, tax.todayString());
  return Object.assign({}, inv, {
    customerName: inv.customerName || (customer ? customer.name : ''),
    computed: c,
  });
}

function sanitizeInvoiceInput(data, body, existing) {
  const customer = data.customers.find(c => c.id === body.customerId);
  const linesIn = Array.isArray(body.lines) ? body.lines : [];
  const lines = linesIn.slice(0, 100).map(l => ({
    description: cleanStr(l.description, 300),
    qty: Number(l.qty) || 0,
    unitPriceCents: cents(l.unitPriceCents),
    taxComponents: tax.sanitizeComponents(l.taxComponents),
    taxLabel: cleanStr(l.taxLabel, 60),
  }));
  return {
    customerId: customer ? customer.id : '',
    customerName: customer ? customer.name : cleanStr(body.customerName, 200),
    issueDate: cleanDate(body.issueDate) || tax.todayString(),
    dueDate: cleanDate(body.dueDate),
    lines,
    notes: cleanStr(body.notes, 2000),
    storedStatus: ['draft', 'sent', 'cancelled'].includes(body.storedStatus)
      ? body.storedStatus
      : (existing ? existing.storedStatus : 'draft'),
  };
}

/* ---------------- auth routes ---------------- */

async function handleSignup(req, res) {
  const body = await readBody(req);
  const email = cleanStr(body.email, 200).trim().toLowerCase();
  const password = String(body.password || '');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json(res, 400, { error: 'Please enter a valid email address.' });
  if (password.length < 8) return json(res, 400, { error: 'Password must be at least 8 characters.' });
  if (findUserByEmail(email)) return json(res, 400, { error: 'An account with this email already exists. Try logging in.' });
  const { salt, hash } = auth.hashPassword(password);
  const user = {
    id: auth.newId(), email, passSalt: salt, passHash: hash,
    verified: !EMAIL_ENABLED, // dev mode auto-verifies
    createdAt: new Date().toISOString(),
  };
  db.users.push(user);
  store.userData(user.id);
  await store.save();
  if (EMAIL_ENABLED) await sendVerifyEmail(user);
  return json(res, 201, { ok: true, verified: user.verified, devMode: !EMAIL_ENABLED });
}

async function handleLogin(req, res) {
  const body = await readBody(req);
  const user = findUserByEmail(body.email);
  if (!user || !auth.verifyPassword(body.password || '', user.passSalt, user.passHash)) {
    return json(res, 401, { error: 'Email or password is not correct.' });
  }
  if (!user.verified) return json(res, 403, { error: 'Please verify your email first — check your inbox for the verification link.', needsVerify: true });
  const token = auth.randomToken(32);
  db.sessions.push({ tokenHash: auth.hashToken(token), userId: user.id, expiresAt: Date.now() + SESSION_DAYS * 24 * 3600 * 1000 });
  await store.save();
  setSessionCookie(res, token);
  return json(res, 200, { ok: true, email: user.email });
}

async function handleLogout(req, res) {
  const token = parseCookies(req).vb_session;
  if (token) {
    const hash = auth.hashToken(token);
    db.sessions = db.sessions.filter(s => s.tokenHash !== hash);
    await store.save();
  }
  clearSessionCookie(res);
  return json(res, 200, { ok: true });
}

async function handleVerify(req, res, url) {
  const token = url.searchParams.get('token') || '';
  const hash = auth.hashToken(token);
  const idx = db.verifyTokens.findIndex(t => t.tokenHash === hash);
  if (idx === -1 || db.verifyTokens[idx].expiresAt < Date.now()) {
    return json(res, 400, { error: 'This verification link is invalid or has expired.' });
  }
  const user = db.users.find(u => u.id === db.verifyTokens[idx].userId);
  db.verifyTokens.splice(idx, 1);
  if (user) user.verified = true;
  await store.save();
  return json(res, 200, { ok: true });
}

async function handleForgot(req, res) {
  const body = await readBody(req);
  const user = findUserByEmail(body.email);
  if (user) await sendResetEmail(user);
  return json(res, 200, { ok: true }); // same answer either way
}

async function handleResetPassword(req, res) {
  const body = await readBody(req);
  const password = String(body.password || '');
  if (password.length < 8) return json(res, 400, { error: 'Password must be at least 8 characters.' });
  const hash = auth.hashToken(String(body.token || ''));
  const idx = db.resetTokens.findIndex(t => t.tokenHash === hash);
  if (idx === -1 || db.resetTokens[idx].expiresAt < Date.now()) {
    return json(res, 400, { error: 'This reset link is invalid or has expired.' });
  }
  const user = db.users.find(u => u.id === db.resetTokens[idx].userId);
  if (!user) return json(res, 400, { error: 'This reset link is invalid or has expired.' });
  const { salt, hash: passHash } = auth.hashPassword(password);
  user.passSalt = salt;
  user.passHash = passHash;
  user.verified = true;
  db.resetTokens.splice(idx, 1);
  db.sessions = db.sessions.filter(s => s.userId !== user.id);
  await store.save();
  return json(res, 200, { ok: true });
}

async function handleChangePassword(req, res, user) {
  const body = await readBody(req);
  if (!auth.verifyPassword(body.currentPassword || '', user.passSalt, user.passHash)) {
    return json(res, 400, { error: 'Your current password is not correct.' });
  }
  const password = String(body.newPassword || '');
  if (password.length < 8) return json(res, 400, { error: 'New password must be at least 8 characters.' });
  const { salt, hash } = auth.hashPassword(password);
  user.passSalt = salt;
  user.passHash = hash;
  await store.save();
  return json(res, 200, { ok: true });
}

/* ---------------- app API (login required) ---------------- */

async function handleApi(req, res, url, user) {
  const data = store.userData(user.id);
  const parts = url.pathname.split('/').filter(Boolean); // ['api', resource, id?, sub?]
  const resource = parts[1];
  const id = parts[2];
  const sub = parts[3];
  const method = req.method;

  /* ---- business profile ---- */
  if (resource === 'business') {
    if (method === 'GET') return json(res, 200, { business: data.business });
    if (method === 'PUT') {
      const body = await readBody(req);
      const b = data.business;
      b.name = cleanStr(body.name, 200);
      b.ownerName = cleanStr(body.ownerName, 200);
      b.email = cleanStr(body.email, 200);
      b.phone = cleanStr(body.phone, 60);
      b.address = cleanStr(body.address, 500);
      b.province = tax.TAX_TABLE[body.province] ? body.province : b.province;
      b.taxNumber = cleanStr(body.taxNumber, 60);
      b.defaultTaxOption = cleanStr(body.defaultTaxOption, 30) || 'full';
      b.invoicePrefix = (cleanStr(body.invoicePrefix, 10).toUpperCase() || 'INV');
      const startNum = parseInt(body.nextInvoiceNumber, 10);
      if (Number.isFinite(startNum) && startNum > 0) b.nextInvoiceNumber = startNum;
      b.currency = 'CAD';
      await store.save();
      return json(res, 200, { business: b });
    }
  }

  /* ---- tax rates ---- */
  if (resource === 'taxrates' && method === 'GET') {
    return json(res, 200, { table: tax.TAX_TABLE, options: tax.rateOptions(data.business.province) });
  }

  /* ---- customers ---- */
  if (resource === 'customers') {
    if (method === 'GET') return json(res, 200, { customers: data.customers });
    if (method === 'POST') {
      const body = await readBody(req);
      const cust = {
        id: auth.newId(),
        name: cleanStr(body.name, 200),
        contact: cleanStr(body.contact, 200),
        email: cleanStr(body.email, 200),
        phone: cleanStr(body.phone, 60),
        address: cleanStr(body.address, 500),
        createdAt: new Date().toISOString(),
      };
      if (!cust.name) return json(res, 400, { error: 'Customer name is required.' });
      data.customers.push(cust);
      await store.save();
      return json(res, 201, { customer: cust });
    }
    const cust = data.customers.find(c => c.id === id);
    if (!cust) return json(res, 404, { error: 'Customer not found.' });
    if (method === 'PUT') {
      const body = await readBody(req);
      cust.name = cleanStr(body.name, 200) || cust.name;
      cust.contact = cleanStr(body.contact, 200);
      cust.email = cleanStr(body.email, 200);
      cust.phone = cleanStr(body.phone, 60);
      cust.address = cleanStr(body.address, 500);
      await store.save();
      return json(res, 200, { customer: cust });
    }
    if (method === 'DELETE') {
      data.customers = data.customers.filter(c => c.id !== id);
      await store.save();
      return json(res, 200, { ok: true });
    }
  }

  /* ---- invoices ---- */
  if (resource === 'invoices') {
    if (method === 'GET' && !id) {
      return json(res, 200, { invoices: data.invoices.map(inv => presentInvoice(data, inv)) });
    }
    if (method === 'POST' && !id) {
      const body = await readBody(req);
      const fields = sanitizeInvoiceInput(data, body, null);
      const number = `${data.business.invoicePrefix}-${data.business.nextInvoiceNumber}`;
      data.business.nextInvoiceNumber += 1;
      const inv = Object.assign({
        id: auth.newId(), number, payments: [], createdAt: new Date().toISOString(),
      }, fields);
      data.invoices.push(inv);
      await store.save();
      return json(res, 201, { invoice: presentInvoice(data, inv) });
    }
    const inv = data.invoices.find(i => i.id === id);
    if (!inv) return json(res, 404, { error: 'Invoice not found.' });
    if (method === 'GET') return json(res, 200, { invoice: presentInvoice(data, inv) });
    if (method === 'PUT') {
      const body = await readBody(req);
      Object.assign(inv, sanitizeInvoiceInput(data, body, inv));
      await store.save();
      return json(res, 200, { invoice: presentInvoice(data, inv) });
    }
    if (method === 'DELETE') {
      data.invoices = data.invoices.filter(i => i.id !== id);
      await store.save();
      return json(res, 200, { ok: true });
    }
    if (method === 'POST' && sub === 'duplicate') {
      const number = `${data.business.invoicePrefix}-${data.business.nextInvoiceNumber}`;
      data.business.nextInvoiceNumber += 1;
      const copy = JSON.parse(JSON.stringify(inv));
      copy.id = auth.newId();
      copy.number = number;
      copy.storedStatus = 'draft';
      copy.payments = [];
      copy.issueDate = tax.todayString();
      copy.createdAt = new Date().toISOString();
      delete copy.computed;
      data.invoices.push(copy);
      await store.save();
      return json(res, 201, { invoice: presentInvoice(data, copy) });
    }
    if (method === 'POST' && sub === 'payments') {
      const body = await readBody(req);
      const payment = {
        id: auth.newId(),
        amountCents: cents(body.amountCents),
        date: cleanDate(body.date) || tax.todayString(),
        method: cleanStr(body.method, 40) || 'Other',
        createdAt: new Date().toISOString(),
      };
      if (payment.amountCents <= 0) return json(res, 400, { error: 'Payment amount must be more than zero.' });
      inv.payments.push(payment);
      await store.save();
      return json(res, 201, { invoice: presentInvoice(data, inv), payment });
    }
    if (method === 'DELETE' && sub === 'payments') {
      const paymentId = url.searchParams.get('paymentId');
      inv.payments = (inv.payments || []).filter(p => p.id !== paymentId);
      await store.save();
      return json(res, 200, { invoice: presentInvoice(data, inv) });
    }
  }

  /* ---- expenses ---- */
  if (resource === 'expenses') {
    if (method === 'GET' && !id) return json(res, 200, { expenses: data.expenses, categories: reports.EXPENSE_CATEGORIES });
    if (method === 'POST' && !id) {
      const body = await readBody(req);
      const exp = {
        id: auth.newId(),
        date: cleanDate(body.date) || tax.todayString(),
        vendor: cleanStr(body.vendor, 200),
        category: cleanStr(body.category, 60) || 'Other',
        preTaxCents: cents(body.preTaxCents),
        taxCents: cents(body.taxCents),
        note: cleanStr(body.note, 1000),
        customerId: cleanStr(body.customerId, 100),
        createdAt: new Date().toISOString(),
      };
      data.expenses.push(exp);
      await store.save();
      return json(res, 201, { expense: exp });
    }
    const exp = data.expenses.find(e => e.id === id);
    if (!exp) return json(res, 404, { error: 'Expense not found.' });
    if (method === 'PUT') {
      const body = await readBody(req);
      exp.date = cleanDate(body.date) || exp.date;
      exp.vendor = cleanStr(body.vendor, 200);
      exp.category = cleanStr(body.category, 60) || 'Other';
      exp.preTaxCents = cents(body.preTaxCents);
      exp.taxCents = cents(body.taxCents);
      exp.note = cleanStr(body.note, 1000);
      exp.customerId = cleanStr(body.customerId, 100);
      await store.save();
      return json(res, 200, { expense: exp });
    }
    if (method === 'DELETE') {
      data.expenses = data.expenses.filter(e => e.id !== id);
      await store.save();
      return json(res, 200, { ok: true });
    }
  }

  /* ---- other income ---- */
  if (resource === 'incomes') {
    if (method === 'GET' && !id) return json(res, 200, { incomes: data.incomes });
    if (method === 'POST' && !id) {
      const body = await readBody(req);
      const inc = {
        id: auth.newId(),
        date: cleanDate(body.date) || tax.todayString(),
        source: cleanStr(body.source, 200),
        preTaxCents: cents(body.preTaxCents),
        taxCents: cents(body.taxCents),
        note: cleanStr(body.note, 1000),
        createdAt: new Date().toISOString(),
      };
      data.incomes.push(inc);
      await store.save();
      return json(res, 201, { income: inc });
    }
    const inc = data.incomes.find(i => i.id === id);
    if (!inc) return json(res, 404, { error: 'Income entry not found.' });
    if (method === 'PUT') {
      const body = await readBody(req);
      inc.date = cleanDate(body.date) || inc.date;
      inc.source = cleanStr(body.source, 200);
      inc.preTaxCents = cents(body.preTaxCents);
      inc.taxCents = cents(body.taxCents);
      inc.note = cleanStr(body.note, 1000);
      await store.save();
      return json(res, 200, { income: inc });
    }
    if (method === 'DELETE') {
      data.incomes = data.incomes.filter(i => i.id !== id);
      await store.save();
      return json(res, 200, { ok: true });
    }
  }

  /* ---- dashboard & reports ---- */
  if (resource === 'dashboard' && method === 'GET') {
    return json(res, 200, reports.computeDashboard(data));
  }
  if (resource === 'reports' && method === 'GET') {
    const kind = parts[2];
    const today = tax.todayString();
    let range = { from: url.searchParams.get('from') || '', to: url.searchParams.get('to') || '' };
    const preset = url.searchParams.get('preset');
    if (preset === 'month') range = reports.monthRange(today);
    else if (preset === 'quarter') range = reports.quarterRange(today);
    else if (preset === 'year') range = reports.yearRange(today);
    if (kind === 'pl') return json(res, 200, reports.computePL(data, range.from, range.to));
    if (kind === 'tax') return json(res, 200, reports.computeTaxReport(data, range.from, range.to));
    return json(res, 404, { error: 'Report not found.' });
  }
  if (resource === 'export' && method === 'GET') {
    const kind = parts[2];
    if (kind === 'transactions.csv') {
      const from = url.searchParams.get('from') || '';
      const to = url.searchParams.get('to') || '';
      const csv = reports.toCSV(reports.transactionRows(data, from, to));
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="vaylobooks-transactions.csv"' });
      return res.end(csv);
    }
    if (kind === 'backup.json') {
      const payload = JSON.stringify({ exportedAt: new Date().toISOString(), business: data.business, customers: data.customers, invoices: data.invoices, expenses: data.expenses, incomes: data.incomes }, null, 2);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': 'attachment; filename="vaylobooks-backup.json"' });
      return res.end(payload);
    }
    return json(res, 404, { error: 'Export not found.' });
  }

  return json(res, 404, { error: 'Not found.' });
}

/* ---------------- invoice print page ---------------- */

function renderPrintPage(data, inv) {
  const b = data.business;
  const c = tax.computeInvoice(inv, tax.todayString());
  const presented = presentInvoice(data, inv);
  const customer = data.customers.find(x => x.id === inv.customerId) || {};
  const linesHtml = c.lines.map(l => {
    const taxLabel = (l.taxes && l.taxes.length)
      ? l.taxes.map(t => `${esc(t.name)} ${tax.ratePct(t.rate)}%`).join(' + ')
      : (l.taxLabel || '—');
    return `<tr><td>${esc(l.description)}</td><td class="r">${esc(l.qty)}</td><td class="r">${money(l.unitPriceCents)}</td><td>${esc(taxLabel)}</td><td class="r">${money(l.amountCents)}</td></tr>`;
  }).join('');
  const taxHtml = c.taxBreakdown.map(t =>
    `<tr><td></td><td colspan="3">${esc(t.name)} (${tax.ratePct(t.rate)}%)</td><td class="r">${money(t.taxCents)}</td></tr>`).join('');
  const payHtml = (inv.payments || []).map(p =>
    `<tr><td>${esc(p.date)}</td><td>${esc(p.method)}</td><td class="r">${money(p.amountCents)}</td></tr>`).join('');
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Invoice ${esc(inv.number)} — ${esc(b.name || 'VayloBooks')}</title>
<style>
  body{font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#14213a;margin:40px;font-size:14px}
  h1{font-size:26px;margin:0;color:#0B1D3A} h2{font-size:15px;color:#0B1D3A;margin:22px 0 6px}
  .muted{color:#5a6a86} .r{text-align:right} table{width:100%;border-collapse:collapse;margin-top:8px}
  th,td{padding:7px 6px;border-bottom:1px solid #dfe6f0;text-align:left;vertical-align:top}
  th{border-bottom:2px solid #0B1D3A;font-size:12px;text-transform:uppercase;letter-spacing:.04em}
  .top{display:flex;justify-content:space-between;gap:20px;flex-wrap:wrap}
  .status{display:inline-block;padding:3px 10px;border-radius:999px;background:#e6f7f4;color:#0a6b5e;font-weight:600;font-size:12px;text-transform:capitalize}
  .totals td{border-bottom:none} .grand{font-size:16px;font-weight:700}
  @media print{ body{margin:16px} .noprint{display:none} }
</style></head><body>
<div class="top">
  <div>
    <h1>${esc(b.name || 'Your Business')}</h1>
    <div class="muted">${esc(b.address || '').replace(/\n/g, '<br>')}</div>
    <div class="muted">${esc(b.email || '')}${b.phone ? ' · ' + esc(b.phone) : ''}</div>
    ${b.taxNumber ? `<div class="muted">GST/HST #: ${esc(b.taxNumber)}</div>` : ''}
  </div>
  <div style="text-align:right">
    <h1>Invoice ${esc(inv.number)}</h1>
    <div><span class="status">${esc(presented.computed.status)}</span></div>
    <div class="muted" style="margin-top:6px">Issued: ${esc(inv.issueDate)}<br>Due: ${esc(inv.dueDate || '—')}</div>
  </div>
</div>
<h2>Bill to</h2>
<div><strong>${esc(presented.customerName || customer.name || '')}</strong>
${customer.address ? `<br><span class="muted">${esc(customer.address).replace(/\n/g, '<br>')}</span>` : ''}
${customer.email ? `<br><span class="muted">${esc(customer.email)}</span>` : ''}</div>
<table>
  <thead><tr><th>Description</th><th class="r">Qty</th><th class="r">Unit price</th><th>Tax</th><th class="r">Amount</th></tr></thead>
  <tbody>${linesHtml}</tbody>
  <tbody class="totals">
    <tr><td></td><td colspan="3">Subtotal</td><td class="r">${money(c.subtotalCents)}</td></tr>
    ${taxHtml}
    <tr class="grand"><td></td><td colspan="3">Total (CAD)</td><td class="r">${money(c.totalCents)}</td></tr>
    <tr><td></td><td colspan="3">Payments received</td><td class="r">${money(c.paidCents)}</td></tr>
    <tr class="grand"><td></td><td colspan="3">Balance due</td><td class="r">${money(c.balanceCents)}</td></tr>
  </tbody>
</table>
${inv.notes ? `<h2>Notes</h2><div>${esc(inv.notes).replace(/\n/g, '<br>')}</div>` : ''}
${(inv.payments || []).length ? `<h2>Payments</h2><table><thead><tr><th>Date</th><th>Method</th><th class="r">Amount</th></tr></thead><tbody>${payHtml}</tbody></table>` : ''}
<p class="noprint" style="margin-top:28px"><button onclick="window.print()">Print / Save as PDF</button></p>
</body></html>`;
}

/* ---------------- static files & router ---------------- */

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.json': 'application/json' };
const PUBLIC_DIR = path.join(__dirname, 'public');

function serveStatic(req, res, url) {
  let rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    // SPA fallback for app routes like /verify and /reset
    const indexFile = path.join(PUBLIC_DIR, 'index.html');
    res.writeHead(200, { 'Content-Type': MIME['.html'] });
    return res.end(fs.readFileSync(indexFile));
  }
  const ext = path.extname(file).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
  return res.end(fs.readFileSync(file));
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');

    if (url.pathname === '/api/signup' && req.method === 'POST') return await handleSignup(req, res);
    if (url.pathname === '/api/login' && req.method === 'POST') return await handleLogin(req, res);
    if (url.pathname === '/api/logout' && req.method === 'POST') return await handleLogout(req, res);
    if (url.pathname === '/api/verify' && req.method === 'GET') return await handleVerify(req, res, url);
    if (url.pathname === '/api/forgot' && req.method === 'POST') return await handleForgot(req, res);
    if (url.pathname === '/api/reset-password' && req.method === 'POST') return await handleResetPassword(req, res);

    if (url.pathname === '/api/me') {
      const user = sessionUser(req);
      if (!user) return json(res, 401, { error: 'Not logged in.' });
      return json(res, 200, { email: user.email, verified: user.verified, devMode: !EMAIL_ENABLED });
    }
    if (url.pathname === '/api/change-password' && req.method === 'POST') {
      const user = sessionUser(req);
      if (!user) return json(res, 401, { error: 'Not logged in.' });
      return await handleChangePassword(req, res, user);
    }

    if (url.pathname.startsWith('/api/')) {
      const user = sessionUser(req);
      if (!user) return json(res, 401, { error: 'Not logged in.' });
      return await handleApi(req, res, url, user);
    }

    const printMatch = url.pathname.match(/^\/invoice\/([0-9a-fA-F-]{36})\/print$/);
    if (printMatch && req.method === 'GET') {
      const user = sessionUser(req);
      if (!user) { res.writeHead(302, { Location: '/' }); return res.end(); }
      const data = store.userData(user.id);
      const inv = data.invoices.find(i => i.id === printMatch[1]);
      if (!inv) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Invoice not found'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(renderPrintPage(data, inv));
    }

    return serveStatic(req, res, url);
  } catch (err) {
    console.error('[vaylobooks] request error:', err);
    if (!res.headersSent) json(res, 500, { error: 'Something went wrong. Please try again.' });
    else res.end();
  }
});

server.listen(PORT, () => {
  console.log(`[vaylobooks] VayloBooks is running on port ${PORT} (data dir: ${DATA_DIR})`);
});
