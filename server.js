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
const demo = require('./lib/demo');
const reminders = require('./lib/reminders');
const accounts = require('./lib/accounts');
const tax = require('./lib/tax');
const reports = require('./lib/reports');
const recurring = require('./lib/recurring');
const csvimport = require('./lib/csvimport');
const suggest = require('./lib/suggest');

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

/* The raw session record for a request (no expiry cleanup), or null. */
function sessionRecord(req) {
  const token = parseCookies(req).vb_session;
  if (!token) return null;
  const hash = auth.hashToken(token);
  const sess = db.sessions.find(x => x.tokenHash === hash);
  if (!sess || sess.expiresAt < Date.now()) return null;
  return sess;
}

/*
 * Team access (v2.12): a session may be viewing another owner's books after
 * a workspace switch. Returns { ownerId, role } — role is 'owner' for the
 * user's own books, otherwise the membership role (admin/editor/viewer).
 * Falls back to the user's own books when access is gone.
 */
function resolveWorkspace(req, user) {
  const sess = sessionRecord(req);
  const wanted = (sess && sess.workspaceId) || user.id;
  if (wanted === user.id) return { ownerId: user.id, role: 'owner' };
  const m = (db.memberships || []).find(x => x.ownerId === wanted && x.memberUserId === user.id && x.status === 'active');
  if (!m) return { ownerId: user.id, role: 'owner' };
  return { ownerId: wanted, role: m.role };
}

function presentMembership(m) {
  return { id: m.id, email: m.email, role: m.role, status: m.status, createdAt: m.createdAt };
}

/* Create a fresh login session for a user; returns the raw token. */
function createSession(user) {
  const token = auth.randomToken(32);
  db.sessions.push({ tokenHash: auth.hashToken(token), userId: user.id, workspaceId: user.id, expiresAt: Date.now() + SESSION_DAYS * 24 * 3600 * 1000 });
  return token;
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

/* ---------------- file uploads (logo + receipts) ---------------- */

const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const IMAGE_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const RECEIPT_EXT = Object.assign({}, IMAGE_EXT, { 'application/pdf': 'pdf' });

function userUploadDir(userId) {
  const dir = path.join(UPLOAD_DIR, userId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function uploadPath(userId, filename) {
  // Filenames are server-generated; still refuse anything with path tricks.
  if (!filename || /[/\\]|\.\./.test(filename)) return null;
  return path.join(UPLOAD_DIR, userId, filename);
}

/* Minimal multipart/form-data reader (single file field). Built-ins only. */
function readMultipart(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const ct = String(req.headers['content-type'] || '');
    const m = ct.match(/boundary=(?:"([^"]+)"|([^;]+))/);
    if (!m) return reject(new Error('Expected a file upload.'));
    const boundary = Buffer.from('--' + (m[1] || m[2]).trim());
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > maxBytes + 65536) { reject(new Error('That file is too large.')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const buf = Buffer.concat(chunks);
        const fields = {};
        let file = null;
        let pos = 0;
        while (true) {
          const start = buf.indexOf(boundary, pos);
          if (start === -1) break;
          let p = start + boundary.length;
          if (buf[p] === 45 && buf[p + 1] === 45) break; // final "--"
          if (buf[p] === 13 && buf[p + 1] === 10) p += 2;
          const headEnd = buf.indexOf('\r\n\r\n', p);
          if (headEnd === -1) break;
          const head = buf.slice(p, headEnd).toString('utf8');
          const bodyStart = headEnd + 4;
          const next = buf.indexOf(boundary, bodyStart);
          if (next === -1) break;
          const body = buf.slice(bodyStart, Math.max(bodyStart, next - 2)); // strip trailing CRLF
          const nameM = head.match(/name="([^"]+)"/);
          const fileM = head.match(/filename="([^"]*)"/);
          const typeM = head.match(/Content-Type:\s*([^\r\n]+)/i);
          if (nameM && fileM && fileM[1]) {
            if (!file) file = { filename: fileM[1], contentType: (typeM ? typeM[1].trim() : ''), data: body };
          } else if (nameM) {
            fields[nameM[1]] = body.toString('utf8');
          }
          pos = next;
        }
        resolve({ fields, file });
      } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function serveUpload(res, userId, filename, mime, downloadName) {
  const file = uploadPath(userId, filename);
  if (!file || !fs.existsSync(file)) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('File not found'); }
  res.writeHead(200, {
    'Content-Type': mime || 'application/octet-stream',
    'Content-Disposition': `inline; filename="${String(downloadName || filename).replace(/"/g, '')}"`,
  });
  return res.end(fs.readFileSync(file));
}

function deleteUpload(userId, filename) {
  const file = filename ? uploadPath(userId, filename) : null;
  if (file && fs.existsSync(file)) { try { fs.unlinkSync(file); } catch (e) { /* already gone */ } }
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

function sanitizeLines(body, withCategory) {
  const linesIn = Array.isArray(body.lines) ? body.lines : [];
  return linesIn.slice(0, 100).map(l => {
    const line = {
      description: cleanStr(l.description, 300),
      qty: Number(l.qty) || 0,
      unitPriceCents: cents(l.unitPriceCents),
      taxComponents: tax.sanitizeComponents(l.taxComponents),
      taxLabel: cleanStr(l.taxLabel, 60),
      productId: cleanStr(l.productId, 100),
    };
    if (withCategory) line.category = cleanStr(l.category, 60) || 'Other';
    return line;
  });
}

function sanitizeInvoiceInput(data, body, existing) {
  const customer = data.customers.find(c => c.id === body.customerId);
  return {
    customerId: customer ? customer.id : '',
    customerName: customer ? customer.name : cleanStr(body.customerName, 200),
    issueDate: cleanDate(body.issueDate) || tax.todayString(),
    dueDate: cleanDate(body.dueDate),
    poNumber: cleanStr(body.poNumber, 60),
    discount: tax.sanitizeDiscount(body.discount),
    lines: sanitizeLines(body, false),
    notes: cleanStr(body.notes, 2000),
    storedStatus: ['draft', 'sent', 'cancelled'].includes(body.storedStatus)
      ? body.storedStatus
      : (existing ? existing.storedStatus : 'draft'),
  };
}

function presentEstimate(data, est) {
  const customer = data.customers.find(c => c.id === est.customerId);
  return Object.assign({}, est, {
    customerName: est.customerName || (customer ? customer.name : ''),
    computed: tax.computeEstimate(est, tax.todayString()),
  });
}

function sanitizeEstimateInput(data, body, existing) {
  const customer = data.customers.find(c => c.id === body.customerId);
  const allowed = ['draft', 'sent', 'accepted', 'declined'];
  return {
    customerId: customer ? customer.id : '',
    customerName: customer ? customer.name : cleanStr(body.customerName, 200),
    issueDate: cleanDate(body.issueDate) || tax.todayString(),
    validUntil: cleanDate(body.validUntil),
    discount: tax.sanitizeDiscount(body.discount),
    lines: sanitizeLines(body, false),
    notes: cleanStr(body.notes, 2000),
    storedStatus: allowed.includes(body.storedStatus)
      ? body.storedStatus
      : (existing && allowed.includes(existing.storedStatus) ? existing.storedStatus : 'draft'),
  };
}

function presentBill(data, bill) {
  const vendor = (data.vendors || []).find(v => v.id === bill.vendorId);
  return Object.assign({}, bill, {
    vendorName: bill.vendorName || (vendor ? vendor.name : ''),
    computed: tax.computeBill(bill, tax.todayString()),
  });
}

function sanitizeBillInput(data, body, existing) {
  const vendor = (data.vendors || []).find(v => v.id === body.vendorId);
  return {
    vendorId: vendor ? vendor.id : '',
    vendorName: vendor ? vendor.name : cleanStr(body.vendorName, 200),
    number: cleanStr(body.number, 60),
    issueDate: cleanDate(body.issueDate) || tax.todayString(),
    dueDate: cleanDate(body.dueDate),
    lines: sanitizeLines(body, true),
    notes: cleanStr(body.notes, 2000),
    storedStatus: ['draft', 'active', 'cancelled'].includes(body.storedStatus)
      ? body.storedStatus
      : (existing ? existing.storedStatus : 'active'),
  };
}

function presentRecurring(data, tpl) {
  const customer = data.customers.find(c => c.id === tpl.customerId);
  const pseudo = { lines: tpl.lines || [], discount: null, payments: [], storedStatus: 'sent', dueDate: '2999-01-01' };
  return Object.assign({}, tpl, {
    customerName: tpl.customerName || (customer ? customer.name : ''),
    nextDate: recurring.nextOccurrence(tpl),
    computed: tax.computeInvoice(pseudo, tax.todayString()),
  });
}

function sanitizeRecurringInput(data, body, existing) {
  const customer = data.customers.find(c => c.id === body.customerId);
  const countRaw = parseInt(body.count, 10);
  const dueRaw = parseInt(body.dueInDays, 10);
  return {
    customerId: customer ? customer.id : '',
    customerName: customer ? customer.name : cleanStr(body.customerName, 200),
    lines: sanitizeLines(body, false),
    notes: cleanStr(body.notes, 2000),
    frequency: recurring.FREQUENCIES.includes(body.frequency) ? body.frequency : 'monthly',
    startDate: cleanDate(body.startDate) || tax.todayString(),
    endDate: cleanDate(body.endDate),
    count: Number.isFinite(countRaw) && countRaw > 0 ? countRaw : 0,
    dueInDays: Number.isFinite(dueRaw) ? Math.min(365, Math.max(0, dueRaw)) : 30,
    storedStatus: body.storedStatus === 'paused' ? 'paused' : 'active',
    lastGeneratedDate: existing ? (existing.lastGeneratedDate || '') : '',
  };
}

/* Run the recurring generation pass for one user; returns invoices created. */
function runRecurring(data) {
  const created = recurring.generateDue(data, tax.todayString(), () => {
    const n = `${data.business.invoicePrefix}-${data.business.nextInvoiceNumber}`;
    data.business.nextInvoiceNumber += 1;
    return n;
  });
  return created;
}

/* ---------------- auth routes ---------------- */

async function handleSignup(req, res) {
  const body = await readBody(req);
  const email = cleanStr(body.email, 200).trim().toLowerCase();
  const password = String(body.password || '');
  if (email === demo.DEMO_EMAIL) return json(res, 400, { error: 'That email address is reserved for the live demo. Please use your own email — or tap “Watch 2-Minute Demo” to look around.' });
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
  const token = createSession(user);
  await store.save();
  setSessionCookie(res, token);
  return json(res, 200, { ok: true, email: user.email });
}

/*
 * Live demo login (v3): no password. Finds-or-creates the demo user,
 * reseeds its data partition fresh (every visitor gets the same clean
 * sample business), clears its old sessions and uploads, and signs the
 * visitor in with a normal session. It can only ever touch the demo
 * account — no other user is looked up or modified here.
 */
async function handleDemoLogin(req, res) {
  let user = findUserByEmail(demo.DEMO_EMAIL);
  if (!user) {
    const { salt, hash } = auth.hashPassword(auth.randomToken(24));
    user = {
      id: auth.newId(), email: demo.DEMO_EMAIL, passSalt: salt, passHash: hash,
      verified: true, createdAt: new Date().toISOString(),
    };
    db.users.push(user);
  }
  user.verified = true;
  demo.seedDemoData(store, user.id);
  db.sessions = db.sessions.filter(s => s.userId !== user.id);
  try { fs.rmSync(path.join(UPLOAD_DIR, user.id), { recursive: true, force: true }); } catch (e) { /* no uploads yet */ }
  const token = createSession(user);
  await store.save();
  setSessionCookie(res, token);
  return json(res, 200, { ok: true, email: user.email, demo: true });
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
  if (user && !demo.isDemoUser(user)) await sendResetEmail(user); // the demo account has no mailbox and no real password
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
  if (demo.isDemoUser(user)) return json(res, 400, { error: 'The demo account password cannot be changed. Create your own free account to use VayloBooks for real.' });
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
  const ws = resolveWorkspace(req, user);
  const wsId = ws.ownerId;
  const data = store.userData(wsId);
  const parts = url.pathname.split('/').filter(Boolean); // ['api', resource, id?, sub?]
  const resource = parts[1];
  const id = parts[2];
  const sub = parts[3];
  const method = req.method;

  /* ---- team access: members & workspaces (v2.12) ---- */
  if (!Array.isArray(db.memberships)) db.memberships = [];
  if (resource === 'members') {
    if (method === 'GET' && !id) {
      if (ws.role !== 'owner' && ws.role !== 'admin') return json(res, 403, { error: 'Only the owner and admins can see the team list.' });
      const list = db.memberships.filter(m => m.ownerId === wsId).map(presentMembership);
      return json(res, 200, { members: list, myRole: ws.role });
    }
    if (method === 'POST' && id === 'invite') {
      if (ws.role !== 'owner' && ws.role !== 'admin') return json(res, 403, { error: 'Only the owner and admins can invite team members.' });
      const body = await readBody(req);
      const email = cleanStr(body.email, 200).trim().toLowerCase();
      const role = ['admin', 'editor', 'viewer'].includes(body.role) ? body.role : 'viewer';
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json(res, 400, { error: 'Please enter a valid email address.' });
      if (ws.role === 'admin' && role === 'admin') return json(res, 403, { error: 'Admins can invite editors and viewers. Only the owner can add another admin.' });
      const ownerUser = db.users.find(u => u.id === wsId);
      if (ownerUser && ownerUser.email.toLowerCase() === email) return json(res, 400, { error: 'That is the business owner — they already have full access.' });
      if (db.memberships.some(m => m.ownerId === wsId && m.email === email)) return json(res, 400, { error: 'That person has already been invited to this business.' });
      const token = auth.randomToken(32);
      const m = { id: auth.newId(), ownerId: wsId, email, memberUserId: '', role, status: 'invited', tokenHash: auth.hashToken(token), createdAt: new Date().toISOString() };
      db.memberships.push(m);
      await store.save();
      const link = `${APP_URL}/accept-invite?token=${token}`;
      if (!EMAIL_ENABLED) console.log(`[vaylobooks] DEV MODE invite link for ${email}: ${link}`);
      const sent = await sendEmail(email, `You are invited to join ${data.business.name || 'a business'} on VayloBooks`,
        `<p>Hello,</p>` +
        `<p>${esc(data.business.name || 'A business')} uses VayloBooks for its books, and you have been invited to help as <strong>${esc(role)}</strong>.</p>` +
        `<p><a href="${link}">Accept the invitation</a> — sign in (or create your free account) with this email address, and the business will be added to your account.</p>` +
        `<p>If you were not expecting this, you can ignore this email.</p>`);
      return json(res, 201, { ok: true, emailed: sent, devMode: !EMAIL_ENABLED, member: presentMembership(m) });
    }
    if (method === 'POST' && id === 'accept') {
      const body = await readBody(req);
      let m = null;
      if (body.token) m = db.memberships.find(x => x.tokenHash && x.tokenHash === auth.hashToken(String(body.token)) && x.status === 'invited');
      else if (body.membershipId) m = db.memberships.find(x => x.id === body.membershipId && x.status === 'invited');
      if (!m) return json(res, 404, { error: 'That invitation could not be found — it may already have been accepted.' });
      if (m.email !== user.email.toLowerCase()) return json(res, 403, { error: 'This invitation was sent to a different email address. Sign in with the invited email to accept it.' });
      m.memberUserId = user.id;
      m.status = 'active';
      m.tokenHash = '';
      const sess = sessionRecord(req);
      if (sess) sess.workspaceId = m.ownerId;
      await store.save();
      const ownerData = store.userData(m.ownerId);
      return json(res, 200, { ok: true, businessName: ownerData.business.name || '', role: m.role });
    }
    if (method === 'PUT' && id) {
      if (ws.role !== 'owner') return json(res, 403, { error: 'Only the owner can change team roles.' });
      const body = await readBody(req);
      const m = db.memberships.find(x => x.id === id && x.ownerId === wsId);
      if (!m) return json(res, 404, { error: 'Team member not found.' });
      if (['admin', 'editor', 'viewer'].includes(body.role)) m.role = body.role;
      await store.save();
      return json(res, 200, { member: presentMembership(m) });
    }
    if (method === 'DELETE' && id) {
      const m = db.memberships.find(x => x.id === id && x.ownerId === wsId);
      if (!m) return json(res, 404, { error: 'Team member not found.' });
      if (ws.role !== 'owner' && ws.role !== 'admin') return json(res, 403, { error: 'Only the owner and admins can remove team members.' });
      if (ws.role === 'admin' && m.role === 'admin') return json(res, 403, { error: 'Admins cannot remove other admins.' });
      if (m.memberUserId && m.memberUserId === user.id) return json(res, 400, { error: 'You cannot remove yourself. The owner can remove you.' });
      db.memberships = db.memberships.filter(x => x.id !== id);
      await store.save();
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { error: 'Not found.' });
  }
  if (resource === 'workspaces') {
    if (method === 'GET' && !id) {
      const list = [{ ownerId: user.id, businessName: store.userData(user.id).business.name || 'My business', role: 'owner', status: 'active', active: wsId === user.id }];
      for (const m of db.memberships) {
        if (m.memberUserId === user.id && m.status === 'active') {
          list.push({ ownerId: m.ownerId, businessName: store.userData(m.ownerId).business.name || 'Shared business', role: m.role, status: 'active', active: wsId === m.ownerId });
        } else if (m.status === 'invited' && m.email === user.email.toLowerCase()) {
          list.push({ ownerId: m.ownerId, businessName: store.userData(m.ownerId).business.name || 'Shared business', role: m.role, status: 'invited', membershipId: m.id, active: false });
        }
      }
      return json(res, 200, { workspaces: list, activeOwnerId: wsId, myRole: ws.role });
    }
    if (method === 'POST' && id === 'switch') {
      const body = await readBody(req);
      const target = String(body.ownerId || '');
      if (target !== user.id) {
        const m = db.memberships.find(x => x.ownerId === target && x.memberUserId === user.id && x.status === 'active');
        if (!m) return json(res, 403, { error: 'You do not have access to that business.' });
      }
      const sess = sessionRecord(req);
      if (sess) sess.workspaceId = target;
      await store.save();
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { error: 'Not found.' });
  }

  /* Role gates for the shared books: viewers are read-only; editors cannot
     change business settings (the business resource covers the profile,
     logo and reminder settings). */
  if (ws.role === 'viewer' && method !== 'GET') {
    return json(res, 403, { error: 'You have view-only access to this business, so nothing can be changed.' });
  }
  if (ws.role === 'editor' && method !== 'GET' && resource === 'business') {
    return json(res, 403, { error: 'Editors cannot change business settings.' });
  }

  /* ---- business profile ---- */
  if (resource === 'business') {
    if (id === 'logo') {
      if (method === 'GET') {
        if (!data.business.logoFile) return json(res, 404, { error: 'No logo uploaded.' });
        return serveUpload(res, wsId, data.business.logoFile, data.business.logoMime, 'logo');
      }
      if (method === 'POST') {
        const up = await readMultipart(req, 2 * 1024 * 1024);
        if (!up.file) return json(res, 400, { error: 'Please choose an image file.' });
        const ext = IMAGE_EXT[String(up.file.contentType || '').toLowerCase()];
        if (!ext) return json(res, 400, { error: 'Logo must be a PNG, JPG, GIF or WebP image.' });
        if (up.file.data.length > 2 * 1024 * 1024) return json(res, 400, { error: 'Logo must be 2 MB or smaller.' });
        deleteUpload(wsId, data.business.logoFile);
        const filename = 'logo.' + ext;
        fs.writeFileSync(path.join(userUploadDir(wsId), filename), up.file.data);
        data.business.logoFile = filename;
        data.business.logoMime = up.file.contentType;
        await store.save();
        return json(res, 200, { business: data.business });
      }
      if (method === 'DELETE') {
        deleteUpload(wsId, data.business.logoFile);
        data.business.logoFile = '';
        data.business.logoMime = '';
        await store.save();
        return json(res, 200, { business: data.business });
      }
    }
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
      b.estimatePrefix = (cleanStr(body.estimatePrefix, 10).toUpperCase() || 'EST');
      const estNum = parseInt(body.nextEstimateNumber, 10);
      if (Number.isFinite(estNum) && estNum > 0) b.nextEstimateNumber = estNum;
      const accent = cleanStr(body.accentColor, 20);
      if (/^#[0-9a-fA-F]{6}$/.test(accent)) b.accentColor = accent;
      if (body.reminders && typeof body.reminders === 'object') {
        const iv = parseInt(body.reminders.intervalDays, 10);
        b.reminders = {
          enabled: body.reminders.enabled === true,
          intervalDays: Number.isFinite(iv) ? Math.min(30, Math.max(1, iv)) : 7,
        };
      }
      b.currency = 'CAD';
      await store.save();
      return json(res, 200, { business: b });
    }
  }

  /* ---- tax rates ---- */
  if (resource === 'taxrates' && method === 'GET') {
    // v4: `groups` carries every province/territory's rate options so the
    // line-item tax picker can offer all of them, not just the business's
    // own province. `options` (own province) is kept for compatibility.
    const groups = Object.keys(tax.TAX_TABLE).map(code => ({
      code, province: tax.TAX_TABLE[code].province, options: tax.rateOptions(code),
    }));
    return json(res, 200, { table: tax.TAX_TABLE, options: tax.rateOptions(data.business.province), groups });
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

  /* ---- vendors ---- */
  if (resource === 'vendors') {
    if (method === 'GET') return json(res, 200, { vendors: data.vendors });
    if (method === 'POST') {
      const body = await readBody(req);
      const v = {
        id: auth.newId(),
        name: cleanStr(body.name, 200),
        contact: cleanStr(body.contact, 200),
        email: cleanStr(body.email, 200),
        phone: cleanStr(body.phone, 60),
        address: cleanStr(body.address, 500),
        notes: cleanStr(body.notes, 1000),
        createdAt: new Date().toISOString(),
      };
      if (!v.name) return json(res, 400, { error: 'Vendor name is required.' });
      data.vendors.push(v);
      await store.save();
      return json(res, 201, { vendor: v });
    }
    const v = data.vendors.find(x => x.id === id);
    if (!v) return json(res, 404, { error: 'Vendor not found.' });
    if (method === 'PUT') {
      const body = await readBody(req);
      v.name = cleanStr(body.name, 200) || v.name;
      v.contact = cleanStr(body.contact, 200);
      v.email = cleanStr(body.email, 200);
      v.phone = cleanStr(body.phone, 60);
      v.address = cleanStr(body.address, 500);
      v.notes = cleanStr(body.notes, 1000);
      await store.save();
      return json(res, 200, { vendor: v });
    }
    if (method === 'DELETE') {
      data.vendors = data.vendors.filter(x => x.id !== id);
      await store.save();
      return json(res, 200, { ok: true });
    }
  }

  /* ---- products & services ---- */
  if (resource === 'products') {
    if (method === 'GET' && !id) return json(res, 200, { products: data.products });
    if (method === 'POST' && !id) {
      const body = await readBody(req);
      const p = {
        id: auth.newId(),
        name: cleanStr(body.name, 200),
        description: cleanStr(body.description, 500),
        priceCents: cents(body.priceCents),
        taxComponents: tax.sanitizeComponents(body.taxComponents),
        taxLabel: cleanStr(body.taxLabel, 60),
        type: body.type === 'product' ? 'product' : 'service',
        createdAt: new Date().toISOString(),
      };
      if (!p.name) return json(res, 400, { error: 'Product or service name is required.' });
      data.products.push(p);
      await store.save();
      return json(res, 201, { product: p });
    }
    const p = data.products.find(x => x.id === id);
    if (!p) return json(res, 404, { error: 'Product not found.' });
    if (method === 'PUT') {
      const body = await readBody(req);
      p.name = cleanStr(body.name, 200) || p.name;
      p.description = cleanStr(body.description, 500);
      p.priceCents = cents(body.priceCents);
      p.taxComponents = tax.sanitizeComponents(body.taxComponents);
      p.taxLabel = cleanStr(body.taxLabel, 60);
      p.type = body.type === 'product' ? 'product' : 'service';
      await store.save();
      return json(res, 200, { product: p });
    }
    if (method === 'DELETE') {
      data.products = data.products.filter(x => x.id !== id);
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
    if (method === 'POST' && sub === 'remind') {
      // Manual payment reminder (v2.10): same secure view link as emailing
      // the invoice, with reminder wording, and the send is logged on the
      // invoice so the automatic pass does not pile on.
      if (inv.storedStatus === 'cancelled') return json(res, 400, { error: 'A cancelled invoice cannot be reminded.' });
      if (inv.storedStatus === 'draft') return json(res, 400, { error: 'Send the invoice first, then you can remind about it.' });
      const cc = tax.computeInvoice(inv, tax.todayString());
      if (cc.balanceCents <= 0) return json(res, 400, { error: 'This invoice is already fully paid.' });
      const rr = await sendInvoiceReminder(wsId, data, inv, 'manual');
      if (!rr.ok) return json(res, 400, { error: rr.error });
      return json(res, 200, { ok: true, emailed: rr.emailed, devMode: !EMAIL_ENABLED, invoice: presentInvoice(data, inv) });
    }
    if (method === 'POST' && sub === 'email') {
      // Email the invoice to the customer (v4): they get a read-only
      // /invoice-view/<token> link — no login, no other data exposed.
      // Emailing a draft marks it Sent, like handing it over would.
      const customer = data.customers.find(c => c.id === inv.customerId) || {};
      const to = String(customer.email || '').trim();
      if (!to) return json(res, 400, { error: 'This customer has no email address on file. Add one under Customers first.' });
      if (inv.storedStatus === 'cancelled') return json(res, 400, { error: 'A cancelled invoice cannot be emailed.' });
      const token = auth.randomToken(32);
      if (!Array.isArray(db.invoiceViewTokens)) db.invoiceViewTokens = [];
      // One live link per invoice: re-emailing replaces the old link.
      db.invoiceViewTokens = db.invoiceViewTokens.filter(t => !(t.userId === wsId && t.invoiceId === inv.id));
      db.invoiceViewTokens.push({
        tokenHash: auth.hashToken(token), userId: wsId, invoiceId: inv.id,
        expiresAt: Date.now() + 30 * 24 * 3600 * 1000,
      });
      if (inv.storedStatus === 'draft') inv.storedStatus = 'sent';
      await store.save();
      const link = `${APP_URL}/invoice-view/${token}`;
      if (!EMAIL_ENABLED) console.log(`[vaylobooks] DEV MODE invoice link for ${to}: ${link}`);
      const c = tax.computeInvoice(inv, tax.todayString());
      const duePart = c.balanceCents > 0
        ? `, with a balance of <strong>${money(c.balanceCents)}</strong>${inv.dueDate ? ` due ${esc(inv.dueDate)}` : ''}`
        : '';
      const sent = await sendEmail(to, `Invoice ${inv.number} from ${data.business.name || 'VayloBooks'}`,
        `<p>Hello ${esc(customer.name || 'there')},</p>` +
        `<p>Here is invoice <strong>${esc(inv.number)}</strong> for <strong>${money(c.totalCents)}</strong>${duePart}.</p>` +
        `<p><a href="${link}">View your invoice</a> — this secure link works for 30 days and does not need a password.</p>` +
        `<p>Thank you${data.business.name ? `,<br>${esc(data.business.name)}` : ''}.</p>`);
      return json(res, 200, { ok: true, emailed: sent, devMode: !EMAIL_ENABLED, invoice: presentInvoice(data, inv) });
    }
  }

  /* ---- estimates / quotes ---- */
  if (resource === 'estimates') {
    if (method === 'GET' && !id) {
      return json(res, 200, { estimates: data.estimates.map(e => presentEstimate(data, e)) });
    }
    if (method === 'POST' && !id) {
      const body = await readBody(req);
      const fields = sanitizeEstimateInput(data, body, null);
      const number = `${data.business.estimatePrefix}-${data.business.nextEstimateNumber}`;
      data.business.nextEstimateNumber += 1;
      const est = Object.assign({
        id: auth.newId(), number, convertedInvoiceId: '', createdAt: new Date().toISOString(),
      }, fields);
      data.estimates.push(est);
      await store.save();
      return json(res, 201, { estimate: presentEstimate(data, est) });
    }
    const est = data.estimates.find(e => e.id === id);
    if (!est) return json(res, 404, { error: 'Estimate not found.' });
    if (method === 'GET') return json(res, 200, { estimate: presentEstimate(data, est) });
    if (method === 'PUT') {
      if (est.storedStatus === 'converted') return json(res, 400, { error: 'This estimate was already converted to an invoice and can no longer be edited.' });
      const body = await readBody(req);
      Object.assign(est, sanitizeEstimateInput(data, body, est));
      await store.save();
      return json(res, 200, { estimate: presentEstimate(data, est) });
    }
    if (method === 'DELETE') {
      data.estimates = data.estimates.filter(e => e.id !== id);
      await store.save();
      return json(res, 200, { ok: true });
    }
    if (method === 'POST' && sub === 'convert') {
      if (est.storedStatus === 'converted') return json(res, 400, { error: 'This estimate was already converted to an invoice.' });
      const c = tax.computeEstimate(est, tax.todayString());
      const number = `${data.business.invoicePrefix}-${data.business.nextInvoiceNumber}`;
      data.business.nextInvoiceNumber += 1;
      const inv = {
        id: auth.newId(),
        number,
        customerId: est.customerId,
        customerName: est.customerName,
        issueDate: tax.todayString(),
        dueDate: '',
        poNumber: '',
        discount: est.discount ? JSON.parse(JSON.stringify(est.discount)) : null,
        lines: c.lines.map(l => ({
          description: l.description, qty: l.qty, unitPriceCents: l.unitPriceCents,
          taxComponents: l.taxComponents, taxLabel: l.taxLabel || '', productId: l.productId || '',
        })),
        notes: est.notes || '',
        storedStatus: 'draft',
        payments: [],
        estimateId: est.id,
        createdAt: new Date().toISOString(),
      };
      data.invoices.push(inv);
      est.storedStatus = 'converted';
      est.convertedInvoiceId = inv.id;
      await store.save();
      return json(res, 201, { invoice: presentInvoice(data, inv), estimate: presentEstimate(data, est) });
    }
  }

  /* ---- bills (accounts payable) ---- */
  if (resource === 'bills') {
    if (method === 'GET' && !id) {
      return json(res, 200, { bills: data.bills.map(b => presentBill(data, b)) });
    }
    if (method === 'POST' && !id) {
      const body = await readBody(req);
      const bill = Object.assign({
        id: auth.newId(), payments: [], createdAt: new Date().toISOString(),
      }, sanitizeBillInput(data, body, null));
      data.bills.push(bill);
      await store.save();
      return json(res, 201, { bill: presentBill(data, bill) });
    }
    const bill = data.bills.find(b => b.id === id);
    if (!bill) return json(res, 404, { error: 'Bill not found.' });
    if (method === 'GET') return json(res, 200, { bill: presentBill(data, bill) });
    if (method === 'PUT') {
      const body = await readBody(req);
      Object.assign(bill, sanitizeBillInput(data, body, bill));
      await store.save();
      return json(res, 200, { bill: presentBill(data, bill) });
    }
    if (method === 'DELETE') {
      data.bills = data.bills.filter(b => b.id !== id);
      await store.save();
      return json(res, 200, { ok: true });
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
      bill.payments.push(payment);
      await store.save();
      return json(res, 201, { bill: presentBill(data, bill), payment });
    }
    if (method === 'DELETE' && sub === 'payments') {
      const paymentId = url.searchParams.get('paymentId');
      bill.payments = (bill.payments || []).filter(p => p.id !== paymentId);
      await store.save();
      return json(res, 200, { bill: presentBill(data, bill) });
    }
  }

  /* ---- recurring invoice templates ---- */
  if (resource === 'recurring') {
    if (method === 'GET' && !id) {
      return json(res, 200, { recurring: data.recurring.map(t => presentRecurring(data, t)) });
    }
    if (method === 'POST' && !id) {
      const body = await readBody(req);
      const tpl = Object.assign({ id: auth.newId(), createdAt: new Date().toISOString() }, sanitizeRecurringInput(data, body, null));
      data.recurring.push(tpl);
      await store.save();
      return json(res, 201, { recurring: presentRecurring(data, tpl) });
    }
    if (method === 'POST' && id === 'generate-all') {
      const created = runRecurring(data);
      if (created.length) await store.save();
      return json(res, 200, { created: created.map(inv => presentInvoice(data, inv)) });
    }
    const tpl = data.recurring.find(t => t.id === id);
    if (!tpl) return json(res, 404, { error: 'Recurring template not found.' });
    if (method === 'GET') return json(res, 200, { recurring: presentRecurring(data, tpl) });
    if (method === 'PUT') {
      const body = await readBody(req);
      Object.assign(tpl, sanitizeRecurringInput(data, body, tpl));
      await store.save();
      return json(res, 200, { recurring: presentRecurring(data, tpl) });
    }
    if (method === 'DELETE') {
      data.recurring = data.recurring.filter(t => t.id !== id);
      await store.save();
      return json(res, 200, { ok: true });
    }
    if (method === 'POST' && sub === 'generate') {
      const created = runRecurring(data);
      if (created.length) await store.save();
      return json(res, 200, { created: created.map(inv => presentInvoice(data, inv)) });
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
    if (sub === 'receipt') {
      if (method === 'GET') {
        if (!exp.receipt || !exp.receipt.file) return json(res, 404, { error: 'No receipt attached.' });
        return serveUpload(res, wsId, exp.receipt.file, exp.receipt.mime, exp.receipt.name || 'receipt');
      }
      if (method === 'POST') {
        const up = await readMultipart(req, 10 * 1024 * 1024);
        if (!up.file) return json(res, 400, { error: 'Please choose a receipt file.' });
        const ext = RECEIPT_EXT[String(up.file.contentType || '').toLowerCase()];
        if (!ext) return json(res, 400, { error: 'Receipt must be an image (PNG, JPG, GIF, WebP) or a PDF.' });
        if (up.file.data.length > 10 * 1024 * 1024) return json(res, 400, { error: 'Receipt must be 10 MB or smaller.' });
        if (exp.receipt && exp.receipt.file) deleteUpload(wsId, exp.receipt.file);
        const filename = `receipt-${exp.id}.${ext}`;
        fs.writeFileSync(path.join(userUploadDir(wsId), filename), up.file.data);
        exp.receipt = { file: filename, name: cleanStr(up.file.filename, 200), mime: up.file.contentType, size: up.file.data.length };
        await store.save();
        return json(res, 200, { expense: exp });
      }
      if (method === 'DELETE') {
        if (exp.receipt && exp.receipt.file) deleteUpload(wsId, exp.receipt.file);
        exp.receipt = null;
        await store.save();
        return json(res, 200, { expense: exp });
      }
    }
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
      if (exp.receipt && exp.receipt.file) deleteUpload(wsId, exp.receipt.file);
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

  /* ---- CSV statement import (v4; matching added in v5) ---- */
  function findImportMatch(r, data) {
    // A statement line that exactly equals the open balance of an invoice
    // (money in) or a bill (money out) is almost certainly that payment.
    const todayS = tax.todayString();
    if (r.flow === 'in' || (!r.flow && r.type === 'income')) {
      for (const inv of data.invoices || []) {
        if (inv.storedStatus !== 'sent') continue;
        const c = tax.computeInvoice(inv, todayS);
        if (c.balanceCents > 0 && c.balanceCents === r.amountCents)
          return { kind: 'invoice', id: inv.id, label: 'Invoice ' + (inv.number || '') + (inv.customerName ? ' · ' + inv.customerName : '') };
      }
    }
    if (r.flow === 'out' || (!r.flow && r.type === 'expense')) {
      for (const bill of data.bills || []) {
        if (bill.storedStatus === 'draft' || bill.storedStatus === 'cancelled') continue;
        const c = tax.computeBill(bill, todayS);
        if (c.balanceCents > 0 && c.balanceCents === r.amountCents)
          return { kind: 'bill', id: bill.id, label: 'Bill' + (bill.number ? ' ' + bill.number : '') + (bill.vendorName ? ' · ' + bill.vendorName : '') };
      }
    }
    // Likely part-payment: the amount is smaller than the open balance
    // and the statement line actually names the customer/vendor.
    const nameHit = name => {
      const words = String(name || '').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 4);
      const d = ' ' + String(r.description || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ') + ' ';
      return words.some(w => d.includes(' ' + w + ' '));
    };
    if (r.flow === 'in' || (!r.flow && r.type === 'income')) {
      for (const inv of data.invoices || []) {
        if (inv.storedStatus !== 'sent') continue;
        const c = tax.computeInvoice(inv, todayS);
        if (c.balanceCents > 0 && r.amountCents < c.balanceCents && nameHit(inv.customerName))
          return { kind: 'invoice', id: inv.id, label: 'Invoice ' + (inv.number || '') + (inv.customerName ? ' · ' + inv.customerName : ''), partial: true };
      }
    }
    if (r.flow === 'out' || (!r.flow && r.type === 'expense')) {
      for (const bill of data.bills || []) {
        if (bill.storedStatus === 'draft' || bill.storedStatus === 'cancelled') continue;
        const c = tax.computeBill(bill, todayS);
        if (c.balanceCents > 0 && r.amountCents < c.balanceCents && nameHit(bill.vendorName))
          return { kind: 'bill', id: bill.id, label: 'Bill' + (bill.number ? ' ' + bill.number : '') + (bill.vendorName ? ' · ' + bill.vendorName : ''), partial: true };
      }
    }
    return null;
  }

  if (resource === 'import' && method === 'POST') {
    const body = await readBody(req);
    if (id === 'preview') {
      // Parse only — nothing is saved. Each row comes back with a
      // suggested type and a duplicate warning for the user to review.
      const parsed = csvimport.parseStatement(String(body.csv || ''));
      const rows = parsed.rows.map(r => Object.assign({}, r, {
        duplicate: r.ok ? csvimport.findDuplicate(r, data) : null,
        match: r.ok ? findImportMatch(r, data) : null,
        suggestion: (r.ok && r.type === 'expense') ? suggest.suggestCategory(r.description, data) : null,
      }));
      return json(res, 200, { headerFound: parsed.headerFound, rows });
    }
    if (id === 'confirm') {
      // Create exactly the rows the user confirmed, through the same
      // record shapes the expense/income endpoints create.
      const rowsIn = Array.isArray(body.rows) ? body.rows.slice(0, 1000) : [];
      let nExpenses = 0;
      let nIncomes = 0;
      let nSkipped = 0;
      let nMatched = 0;
      for (const r of rowsIn) {
        const pm = r && r.payMatch;
        if (pm && (pm.kind === 'invoice' || pm.kind === 'bill')) {
          // Record the statement line as the payment for the matched
          // invoice/bill instead of creating a new income/expense (which
          // would double-count it).
          const coll = pm.kind === 'invoice' ? data.invoices : data.bills;
          const target = coll.find(x => x.id === pm.id);
          const mDate = cleanDate(r.date);
          const mAmount = cents(r.amountCents);
          const c = target ? (pm.kind === 'invoice' ? tax.computeInvoice(target, tax.todayString()) : tax.computeBill(target, tax.todayString())) : null;
          if (target && c && mDate && mAmount > 0 && mAmount <= c.balanceCents) {
            target.payments = target.payments || [];
            target.payments.push({ id: auth.newId(), amountCents: mAmount, date: mDate, method: 'Bank import', createdAt: new Date().toISOString() });
            nMatched++;
          } else nSkipped++;
          continue;
        }
        const type = r && r.type;
        const date = cleanDate(r && r.date);
        const amountCents = cents(r && r.amountCents);
        if ((type !== 'expense' && type !== 'income') || !date || !(amountCents > 0)) { nSkipped++; continue; }
        const label = cleanStr(r.description, 200);
        // The statement amount is the TOTAL (what the bank shows, tax
        // included) — the same basis findDuplicate() checks. The tax the
        // user typed is the GST/HST inside that total, so the stored
        // before-tax amount is total − tax.
        const taxCents = Math.min(Math.max(0, cents(r.taxCents)), amountCents);
        const note = cleanStr(r.note, 1000);
        if (type === 'expense') {
          data.expenses.push({
            id: auth.newId(), date, vendor: label,
            category: cleanStr(r.category, 60) || 'Other',
            preTaxCents: amountCents - taxCents, taxCents, note, customerId: '',
            createdAt: new Date().toISOString(),
          });
          nExpenses++;
        } else {
          data.incomes.push({
            id: auth.newId(), date, source: label,
            preTaxCents: amountCents - taxCents, taxCents, note,
            createdAt: new Date().toISOString(),
          });
          nIncomes++;
        }
      }
      if (nExpenses || nIncomes || nMatched) await store.save();
      return json(res, 200, { ok: true, expenses: nExpenses, incomes: nIncomes, matched: nMatched, skipped: nSkipped });
    }
  }

  /* ---- dashboard & reports ---- */
  if (resource === 'dashboard' && method === 'GET') {
    // Recurring generation pass: due draft invoices appear with the dashboard.
    const created = runRecurring(data);
    if (created.length) await store.save();
    return json(res, 200, reports.computeDashboard(data));
  }
  if (resource === 'accounts' && method === 'GET') {
    return json(res, 200, {
      chart: accounts.computeChartOfAccounts(data),
      reconciliation: accounts.computeReconciliation(data),
    });
  }
  if (resource === 'reconcile' && method === 'POST') {
    const body = await readBody(req);
    const flag = body.reconciled === true;
    let target = null;
    if (body.kind === 'invoicePayment' || body.kind === 'billPayment') {
      const doc = (body.kind === 'invoicePayment' ? data.invoices : data.bills).find(d => d.id === body.id);
      if (doc) target = (doc.payments || []).find(pay => pay.id === body.paymentId) || null;
    } else if (body.kind === 'expense') {
      target = data.expenses.find(e => e.id === body.id) || null;
    } else if (body.kind === 'income') {
      target = data.incomes.find(e => e.id === body.id) || null;
    }
    if (!target) return json(res, 404, { error: 'That transaction could not be found.' });
    target.reconciled = flag;
    await store.save();
    return json(res, 200, { ok: true, reconciliation: accounts.computeReconciliation(data) });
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
    if (kind === 'snapshot') return json(res, 200, reports.computeSnapshot(data, url.searchParams.get('asOf') || today));
    if (kind === 'aged') return json(res, 200, reports.computeAgedReceivables(data));
    if (kind === 'agedpayables') return json(res, 200, reports.computeAgedPayables(data));
    if (kind === 'balancesheet') return json(res, 200, reports.computeBalanceSheet(data, range.to || today));
    if (kind === 'cashflow') return json(res, 200, reports.computeCashFlow(data, range.from, range.to));
    if (kind === 'incomebycustomer') return json(res, 200, reports.computeIncomeByCustomer(data, range.from, range.to));
    if (kind === 'purchasesbyvendor') return json(res, 200, reports.computePurchasesByVendor(data, range.from, range.to));
    if (kind === 'statement') {
      const customerId = url.searchParams.get('customerId') || '';
      const mode = url.searchParams.get('mode') === 'activity' ? 'activity' : 'outstanding';
      return json(res, 200, reports.computeStatement(data, customerId, mode, range.from, range.to));
    }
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
      const payload = JSON.stringify({ exportedAt: new Date().toISOString(), business: data.business, customers: data.customers, invoices: data.invoices, expenses: data.expenses, incomes: data.incomes, vendors: data.vendors, estimates: data.estimates, bills: data.bills, products: data.products, recurring: data.recurring }, null, 2);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': 'attachment; filename="vaylobooks-backup.json"' });
      return res.end(payload);
    }
    return json(res, 404, { error: 'Export not found.' });
  }

  return json(res, 404, { error: 'Not found.' });
}

/* ---------------- invoice print page ---------------- */

function renderPrintPage(data, inv, opts) {
  const b = data.business;
  // The emailed public view (v4) cannot use the login-protected
  // /api/business/logo route, so it passes a token-scoped logo URL.
  const logoUrl = (opts && opts.logoUrl) || '/api/business/logo';
  const accent = /^#[0-9a-fA-F]{6}$/.test(b.accentColor || '') ? b.accentColor : '#F97316';
  const isEst = !!(opts && opts.docType === 'estimate');
  const c = isEst ? tax.computeEstimate(inv, tax.todayString()) : tax.computeInvoice(inv, tax.todayString());
  const presented = isEst ? presentEstimate(data, inv) : presentInvoice(data, inv);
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
<html lang="en"><head><meta charset="utf-8"><title>${isEst ? 'Estimate' : 'Invoice'} ${esc(inv.number)} — ${esc(b.name || 'VayloBooks')}</title>
<style>
  body{font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#14213a;margin:40px;font-size:14px}
  h1{font-size:26px;margin:0;color:#0A1B3D} h2{font-size:15px;color:#0A1B3D;margin:22px 0 6px}
  .accent{color:${accent}} .muted{color:#5a6a86} .r{text-align:right} table{width:100%;border-collapse:collapse;margin-top:8px}
  th,td{padding:7px 6px;border-bottom:1px solid #dfe6f0;text-align:left;vertical-align:top}
  th{border-bottom:2px solid ${accent};font-size:12px;text-transform:uppercase;letter-spacing:.04em}
  .top{display:flex;justify-content:space-between;gap:20px;flex-wrap:wrap;border-top:6px solid ${accent};padding-top:16px}
  .status{display:inline-block;padding:3px 10px;border-radius:999px;background:#FFEDD5;color:#C2410C;font-weight:600;font-size:12px;text-transform:capitalize}
  .totals td{border-bottom:none} .grand{font-size:16px;font-weight:700}
  .logoimg{max-height:64px;max-width:240px;display:block;margin-bottom:8px}
  @media print{ body{margin:16px} .noprint{display:none} }
</style></head><body>
<div class="top">
  <div>
    ${b.logoFile ? `<img class="logoimg" src="${logoUrl}" alt="">` : ''}
    <h1>${esc(b.name || 'Your Business')}</h1>
    <div class="muted">${esc(b.address || '').replace(/\n/g, '<br>')}</div>
    <div class="muted">${esc(b.email || '')}${b.phone ? ' · ' + esc(b.phone) : ''}</div>
    ${b.taxNumber ? `<div class="muted">GST/HST #: ${esc(b.taxNumber)}</div>` : ''}
  </div>
  <div style="text-align:right">
    <h1>${isEst ? 'Estimate' : 'Invoice'} ${esc(inv.number)}</h1>
    <div><span class="status">${esc(presented.computed.status)}</span></div>
    <div class="muted" style="margin-top:6px">Issued: ${esc(inv.issueDate)}<br>${isEst ? `Valid until: ${esc(inv.validUntil || '—')}` : `Due: ${esc(inv.dueDate || '—')}`}${inv.poNumber ? `<br>P.O. #: ${esc(inv.poNumber)}` : ''}</div>
  </div>
</div>
<h2>${isEst ? 'Prepared for' : 'Bill to'}</h2>
<div><strong>${esc(presented.customerName || customer.name || '')}</strong>
${customer.address ? `<br><span class="muted">${esc(customer.address).replace(/\n/g, '<br>')}</span>` : ''}
${customer.email ? `<br><span class="muted">${esc(customer.email)}</span>` : ''}</div>
<table>
  <thead><tr><th>Description</th><th class="r">Qty</th><th class="r">Unit price</th><th>Tax</th><th class="r">Amount</th></tr></thead>
  <tbody>${linesHtml}</tbody>
  <tbody class="totals">
    <tr><td></td><td colspan="3">Subtotal</td><td class="r">${money(c.subtotalCents)}</td></tr>
    ${c.discountCents > 0 ? `<tr><td></td><td colspan="3">Discount</td><td class="r">− ${money(c.discountCents)}</td></tr>
    <tr><td></td><td colspan="3">Subtotal after discount</td><td class="r">${money(c.discountedSubtotalCents)}</td></tr>` : ''}
    ${taxHtml}
    <tr class="grand"><td></td><td colspan="3">Total (CAD)</td><td class="r">${money(c.totalCents)}</td></tr>
    ${isEst ? '' : `<tr><td></td><td colspan="3">Payments received</td><td class="r">${money(c.paidCents)}</td></tr>
    <tr class="grand"><td></td><td colspan="3">Balance due</td><td class="r">${money(c.balanceCents)}</td></tr>`}
  </tbody>
</table>
${inv.notes ? `<h2>Notes</h2><div>${esc(inv.notes).replace(/\n/g, '<br>')}</div>` : ''}
${(inv.payments || []).length ? `<h2>Payments</h2><table><thead><tr><th>Date</th><th>Method</th><th class="r">Amount</th></tr></thead><tbody>${payHtml}</tbody></table>` : ''}
<p class="noprint" style="margin-top:28px"><button onclick="window.print()">Print / Save as PDF</button></p>
</body></html>`;
}

/* ---------------- customer statement page ---------------- */

function renderStatementPage(data, customerId, mode, from, to) {
  const b = data.business;
  const accent = /^#[0-9a-fA-F]{6}$/.test(b.accentColor || '') ? b.accentColor : '#F97316';
  const st = reports.computeStatement(data, customerId, mode, from, to, tax.todayString());
  const customer = st.customer || {};
  let bodyHtml = '';
  if (st.mode === 'activity') {
    const rows = st.rows.map(r =>
      `<tr><td>${esc(r.date)}</td><td>${esc(r.label)}</td><td class="r">${r.amountCents >= 0 ? money(r.amountCents) : ''}</td><td class="r">${r.amountCents < 0 ? money(-r.amountCents) : ''}</td><td class="r">${money(r.balanceCents)}</td></tr>`).join('');
    bodyHtml = `<p class="muted">Account activity ${st.from ? `from ${esc(st.from)}` : ''} ${st.to ? `to ${esc(st.to)}` : ''} — invoices add to the balance, payments reduce it.</p>
<table><thead><tr><th>Date</th><th>What</th><th class="r">Charged</th><th class="r">Paid</th><th class="r">Balance</th></tr></thead>
<tbody>${rows || '<tr><td colspan="5" class="muted">No activity in this period.</td></tr>'}</tbody>
<tbody class="totals"><tr class="grand"><td></td><td colspan="3">Balance for this period</td><td class="r">${money(st.balanceCents)}</td></tr></tbody></table>`;
  } else {
    const rows = st.rows.map(r =>
      `<tr><td>${esc(r.number)}</td><td>${esc(r.date)}</td><td>${esc(r.dueDate || '—')}</td><td>${esc(r.status)}</td><td class="r">${money(r.totalCents)}</td><td class="r">${money(r.paidCents)}</td><td class="r">${money(r.balanceCents)}</td></tr>`).join('');
    bodyHtml = `<p class="muted">Invoices still outstanding for this customer.</p>
<table><thead><tr><th>Invoice</th><th>Issued</th><th>Due</th><th>Status</th><th class="r">Total</th><th class="r">Paid</th><th class="r">Balance owing</th></tr></thead>
<tbody>${rows || '<tr><td colspan="7" class="muted">Nothing outstanding — this customer is all paid up.</td></tr>'}</tbody>
<tbody class="totals"><tr class="grand"><td></td><td colspan="5">Total balance owing</td><td class="r">${money(st.balanceCents)}</td></tr></tbody></table>`;
  }
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Statement — ${esc(customer.name || 'Customer')} — ${esc(b.name || 'VayloBooks')}</title>
<style>
  body{font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#14213a;margin:40px;font-size:14px}
  h1{font-size:24px;margin:0;color:#0A1B3D} h2{font-size:15px;color:#0A1B3D;margin:22px 0 6px}
  .muted{color:#5a6a86} .r{text-align:right} table{width:100%;border-collapse:collapse;margin-top:8px}
  th,td{padding:7px 6px;border-bottom:1px solid #dfe6f0;text-align:left;vertical-align:top}
  th{border-bottom:2px solid ${accent};font-size:12px;text-transform:uppercase;letter-spacing:.04em}
  .top{display:flex;justify-content:space-between;gap:20px;flex-wrap:wrap;border-top:6px solid ${accent};padding-top:16px}
  .totals td{border-bottom:none} .grand{font-size:16px;font-weight:700}
  .logoimg{max-height:64px;max-width:240px;display:block;margin-bottom:8px}
  @media print{ body{margin:16px} .noprint{display:none} }
</style></head><body>
<div class="top">
  <div>
    ${b.logoFile ? '<img class="logoimg" src="/api/business/logo" alt="">' : ''}
    <h1>${esc(b.name || 'Your Business')}</h1>
    <div class="muted">${esc(b.address || '').replace(/\n/g, '<br>')}</div>
    <div class="muted">${esc(b.email || '')}${b.phone ? ' · ' + esc(b.phone) : ''}</div>
  </div>
  <div style="text-align:right">
    <h1>Statement</h1>
    <div class="muted" style="margin-top:6px">${st.mode === 'activity' ? 'Account activity' : 'Outstanding invoices'}<br>${esc(tax.todayString())}</div>
  </div>
</div>
<h2>Customer</h2>
<div><strong>${esc(customer.name || '')}</strong>
${customer.address ? `<br><span class="muted">${esc(customer.address).replace(/\n/g, '<br>')}</span>` : ''}
${customer.email ? `<br><span class="muted">${esc(customer.email)}</span>` : ''}</div>
${bodyHtml}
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
    if (url.pathname === '/api/demo-login' && req.method === 'POST') return await handleDemoLogin(req, res);
    if (url.pathname === '/api/logout' && req.method === 'POST') return await handleLogout(req, res);
    if (url.pathname === '/api/verify' && req.method === 'GET') return await handleVerify(req, res, url);
    if (url.pathname === '/api/forgot' && req.method === 'POST') return await handleForgot(req, res);
    if (url.pathname === '/api/reset-password' && req.method === 'POST') return await handleResetPassword(req, res);

    if (url.pathname === '/api/me') {
      const user = sessionUser(req);
      if (!user) return json(res, 401, { error: 'Not logged in.' });
      return json(res, 200, { email: user.email, verified: user.verified, devMode: !EMAIL_ENABLED, demo: demo.isDemoUser(user) });
    }
    if (url.pathname === '/api/change-password' && req.method === 'POST') {
      const user = sessionUser(req);
      if (!user) return json(res, 401, { error: 'Not logged in.' });
      if (demo.isDemoUser(user)) return json(res, 403, { error: 'The demo account password cannot be changed. Create your own free account to use VayloBooks for real.' });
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
      const data = store.userData(resolveWorkspace(req, user).ownerId);
      const inv = data.invoices.find(i => i.id === printMatch[1]);
      if (!inv) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Invoice not found'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(renderPrintPage(data, inv));
    }

    const estPrintMatch = url.pathname.match(/^\/estimate\/([0-9a-fA-F-]{36})\/print$/);
    if (estPrintMatch && req.method === 'GET') {
      const user = sessionUser(req);
      if (!user) { res.writeHead(302, { Location: '/' }); return res.end(); }
      const data = store.userData(resolveWorkspace(req, user).ownerId);
      const est = data.estimates.find(e => e.id === estPrintMatch[1]);
      if (!est) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Estimate not found'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(renderPrintPage(data, est, { docType: 'estimate' }));
    }

    /*
     * Public invoice view (v4): the link emailed to a customer. The token
     * is stored hashed; a valid, unexpired token shows exactly one
     * invoice (read-only, same branded page as print) plus its logo.
     * Anything else — wrong token, expired, invoice gone — is a 404.
     */
    const viewMatch = url.pathname.match(/^\/invoice-view\/([A-Za-z0-9_-]+)(\/logo)?$/);
    if (viewMatch && req.method === 'GET') {
      const hash = auth.hashToken(viewMatch[1]);
      if (!Array.isArray(db.invoiceViewTokens)) db.invoiceViewTokens = [];
      const tok = db.invoiceViewTokens.find(t => t.tokenHash === hash);
      if (!tok || tok.expiresAt < Date.now()) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        return res.end('This invoice link is invalid or has expired.');
      }
      const vdata = store.userData(tok.userId);
      const vinv = vdata.invoices.find(i => i.id === tok.invoiceId);
      if (!vinv) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Invoice not found'); }
      if (viewMatch[2]) {
        if (!vdata.business.logoFile) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('No logo'); }
        return serveUpload(res, tok.userId, vdata.business.logoFile, vdata.business.logoMime, 'logo');
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(renderPrintPage(vdata, vinv, { logoUrl: `/invoice-view/${viewMatch[1]}/logo`, publicView: true }));
    }

    const stmtMatch = url.pathname.match(/^\/statement\/([0-9a-fA-F-]{36})$/);
    if (stmtMatch && req.method === 'GET') {
      const user = sessionUser(req);
      if (!user) { res.writeHead(302, { Location: '/' }); return res.end(); }
      const data = store.userData(resolveWorkspace(req, user).ownerId);
      const cust = data.customers.find(c => c.id === stmtMatch[1]);
      if (!cust) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Customer not found'); }
      const mode = url.searchParams.get('mode') === 'activity' ? 'activity' : 'outstanding';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(renderStatementPage(data, cust.id, mode, url.searchParams.get('from') || '', url.searchParams.get('to') || ''));
    }

    /*
     * SEO basics (v4.1): real /robots.txt and /sitemap.xml. These must be
     * explicit routes — serveStatic's SPA fallback would otherwise answer
     * both with index.html. /invoice-view/ links are private customer
     * links and /api/ is not crawlable content, so both are disallowed.
     * The sitemap lists only the homepage: every other app view is a
     * hash route inside the SPA, not a separate URL.
     */
    if (url.pathname === '/robots.txt' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /invoice-view/\nSitemap: https://vaylobooks.com/sitemap.xml\n');
    }
    if (url.pathname === '/sitemap.xml' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8' });
      return res.end('<?xml version="1.0" encoding="UTF-8"?>\n' +
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
        '  <url>\n' +
        '    <loc>https://vaylobooks.com/</loc>\n' +
        '  </url>\n' +
        '</urlset>\n');
    }

    return serveStatic(req, res, url);
  } catch (err) {
    console.error('[vaylobooks] request error:', err);
    if (!res.headersSent) json(res, 500, { error: 'Something went wrong. Please try again.' });
    else res.end();
  }
});

/* ---------------- payment reminders (v2.10) ---------------- */

async function sendInvoiceReminder(ownerId, data, inv, via) {
  const customer = data.customers.find(c => c.id === inv.customerId) || {};
  const to = String(customer.email || '').trim();
  if (!to) return { ok: false, error: 'This customer has no email address on file. Add one under Customers first.' };
  const token = auth.randomToken(32);
  if (!Array.isArray(db.invoiceViewTokens)) db.invoiceViewTokens = [];
  db.invoiceViewTokens = db.invoiceViewTokens.filter(t => !(t.userId === ownerId && t.invoiceId === inv.id));
  db.invoiceViewTokens.push({
    tokenHash: auth.hashToken(token), userId: ownerId, invoiceId: inv.id,
    expiresAt: Date.now() + 30 * 24 * 3600 * 1000,
  });
  const link = `${APP_URL}/invoice-view/${token}`;
  if (!EMAIL_ENABLED) console.log(`[vaylobooks] DEV MODE reminder link for ${to}: ${link}`);
  const today = tax.todayString();
  const c = tax.computeInvoice(inv, today);
  const days = inv.dueDate ? tax.diffDays(inv.dueDate, today) : 0;
  const when = days > 0
    ? `was due on ${esc(inv.dueDate)} (${days} day${days === 1 ? '' : 's'} ago)`
    : `is due on ${esc(inv.dueDate || '')}`;
  const sent = await sendEmail(to, `Payment reminder: invoice ${inv.number} from ${data.business.name || 'VayloBooks'}`,
    `<p>Hello ${esc(customer.name || 'there')},</p>` +
    `<p>A friendly reminder that invoice <strong>${esc(inv.number)}</strong> for <strong>${money(c.totalCents)}</strong> ${when}, with a balance of <strong>${money(c.balanceCents)}</strong> still to pay.</p>` +
    `<p><a href="${link}">View your invoice</a> — this secure link works for 30 days and does not need a password.</p>` +
    `<p>If you have already paid, thank you — please ignore this note.</p>` +
    `<p>Thank you${data.business.name ? `,<br>${esc(data.business.name)}` : ''}.</p>`);
  if (!Array.isArray(inv.reminders)) inv.reminders = [];
  inv.reminders.push({ date: today, via, delivered: !!sent });
  await store.save();
  return { ok: true, emailed: sent };
}

async function runAutoReminders() {
  let sentCount = 0;
  for (const uid of Object.keys(db.data)) {
    const user = db.users.find(u => u.id === uid);
    if (!user) continue;
    const data = store.userData(uid);
    for (const due of reminders.remindersDue(data, tax.todayString())) {
      const inv = data.invoices.find(i => i.id === due.invoiceId);
      if (!inv) continue;
      const r = await sendInvoiceReminder(uid, data, inv, 'auto');
      if (r.ok) sentCount++;
    }
  }
  if (sentCount) console.log(`[vaylobooks] Sent ${sentCount} automatic payment reminder(s).`);
  return sentCount;
}

/* Recurring generation pass on server start (and again on each dashboard load). */
try {
  let generated = 0;
  for (const uid of Object.keys(db.data)) {
    generated += runRecurring(store.userData(uid)).length;
  }
  if (generated) {
    store.save();
    console.log(`[vaylobooks] Recurring pass generated ${generated} draft invoice(s).`);
  }
} catch (e) {
  console.error('[vaylobooks] Recurring pass failed:', e.message);
}

/* Payment reminders: one pass on start, then every 6 hours. Only businesses
   that switched reminders on in Settings ever get sends. */
if (!process.env.VAYLO_DISABLE_SCHEDULER) {
  runAutoReminders().catch(e => console.error('[vaylobooks] Reminder pass failed:', e.message));
  const reminderTimer = setInterval(() => {
    runAutoReminders().catch(e => console.error('[vaylobooks] Reminder pass failed:', e.message));
  }, 6 * 3600 * 1000);
  if (reminderTimer.unref) reminderTimer.unref();
}

server.listen(PORT, () => {
  console.log(`[vaylobooks] VayloBooks is running on port ${PORT} (data dir: ${DATA_DIR})`);
});
