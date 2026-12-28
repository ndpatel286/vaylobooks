#!/usr/bin/env python3
"""VayloBooks v2.5.0: (1) landing industry section + Good-for lines,
(2) dashboard cash-flow outlook (lib/reports computeDashboard),
(3) CSV import matching — exact-balance rows can be recorded as the
payment for an open invoice/bill instead of a new income/expense."""
R = '/home/hatch/workspace/vaylobooks/'

# ---------- lib/reports.js : cashflow ----------
p = R + 'lib/reports.js'
s = open(p).read()
old = "const { computeInvoice, computeBill, splitTax, todayString, diffDays, addMonths } = require('./tax');"
assert s.count(old) == 1
s = s.replace(old, "const { computeInvoice, computeBill, splitTax, todayString, diffDays, addMonths, addDays } = require('./tax');")

old = """  return {
    today: t,"""
assert s.count(old) == 1
cf = """  // Cash-flow outlook (v5): open balances already overdue, plus those
  // falling due in the next 30 days — money in, money out, and the net.
  const horizon = addDays(t, 30);
  let cfInCents = 0, cfOutCents = 0, cfOverdueInCents = 0, cfOverdueOutCents = 0;
  for (const inv of data.invoices || []) {
    if (inv.storedStatus !== 'sent') continue;
    const c = computeInvoice(inv, t);
    if (c.balanceCents <= 0) continue;
    if (c.status === 'overdue') cfOverdueInCents += c.balanceCents;
    else if (inv.dueDate && inv.dueDate <= horizon) cfInCents += c.balanceCents;
  }
  for (const bill of data.bills || []) {
    if (bill.storedStatus === 'draft' || bill.storedStatus === 'cancelled') continue;
    const c = computeBill(bill, t);
    if (c.balanceCents <= 0) continue;
    if (c.status === 'overdue') cfOverdueOutCents += c.balanceCents;
    else if (bill.dueDate && bill.dueDate <= horizon) cfOutCents += c.balanceCents;
  }
  const cashflow = { days: 30, inCents: cfInCents, outCents: cfOutCents,
    overdueInCents: cfOverdueInCents, overdueOutCents: cfOverdueOutCents,
    netCents: (cfInCents + cfOverdueInCents) - (cfOutCents + cfOverdueOutCents) };

"""
s = s.replace(old, cf + old)

old = "    quarterTaxNetCents: quarterTax.netOwingCents,\n    monthly,"
assert s.count(old) == 1
s = s.replace(old, "    quarterTaxNetCents: quarterTax.netOwingCents,\n    cashflow,\n    monthly,")
open(p, 'w').write(s)
print('reports.js ok')

# ---------- server.js : import matching ----------
p = R + 'server.js'
s = open(p).read()

old = "  /* ---- CSV statement import (v4) ---- */"
assert s.count(old) == 1
helper = """  /* ---- CSV statement import (v4; matching added in v5) ---- */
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
    return null;
  }
"""
s = s.replace(old, helper)

old = """      const rows = parsed.rows.map(r => Object.assign({}, r, {
        duplicate: r.ok ? csvimport.findDuplicate(r, data) : null,
      }));"""
assert s.count(old) == 1
s = s.replace(old, """      const rows = parsed.rows.map(r => Object.assign({}, r, {
        duplicate: r.ok ? csvimport.findDuplicate(r, data) : null,
        match: r.ok ? findImportMatch(r, data) : null,
      }));""")

old = """      let nExpenses = 0;
      let nIncomes = 0;
      let nSkipped = 0;
      for (const r of rowsIn) {
        const type = r && r.type;"""
assert s.count(old) == 1
s = s.replace(old, """      let nExpenses = 0;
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
        const type = r && r.type;""")

old = "      if (nExpenses || nIncomes) await store.save();\n      return json(res, 200, { ok: true, expenses: nExpenses, incomes: nIncomes, skipped: nSkipped });"
assert s.count(old) == 1
s = s.replace(old, "      if (nExpenses || nIncomes || nMatched) await store.save();\n      return json(res, 200, { ok: true, expenses: nExpenses, incomes: nIncomes, matched: nMatched, skipped: nSkipped });")
open(p, 'w').write(s)
print('server.js ok')

# ---------- public/index.html ----------
p = R + 'public/index.html'
s = open(p).read()

# CSS for the match flag
old = "  .dupflag{display:block;color:var(--amber);font-weight:700;font-size:12px;margin-top:4px}"
assert s.count(old) == 1
s = s.replace(old, old + "\n  .matchflag{display:block;color:var(--green);font-weight:700;font-size:12px;margin-top:6px}\n  .matchflag input{width:auto;margin-right:4px}")

# dashboard cash-flow card
old = """    '</div>' +
    charts +"""
assert s.count(old) == 1
s = s.replace(old, """    '</div>' +
    (d.cashflow ? '<div class="card" style="margin-bottom:16px"><h2>Cash-flow outlook — next 30 days</h2>' +
      '<div class="statgrid" style="margin:0">' +
      '<div class="stat"><div class="k">Coming in</div><div class="v">'+fmt(d.cashflow.inCents + d.cashflow.overdueInCents)+'</div><div class="s">'+fmt(d.cashflow.inCents)+' due in 30 days'+(d.cashflow.overdueInCents?' · '+fmt(d.cashflow.overdueInCents)+' already overdue':'')+'</div></div>' +
      '<div class="stat"><div class="k">Going out</div><div class="v">'+fmt(d.cashflow.outCents + d.cashflow.overdueOutCents)+'</div><div class="s">'+fmt(d.cashflow.outCents)+' due in 30 days'+(d.cashflow.overdueOutCents?' · '+fmt(d.cashflow.overdueOutCents)+' already overdue':'')+'</div></div>' +
      '<div class="stat"><div class="k">Net outlook</div><div class="v">'+fmt(d.cashflow.netCents)+'</div><div class="s">'+(d.cashflow.netCents>=0?'More coming in than going out':'More going out than coming in — worth a look')+'</div></div>' +
      '</div></div>' : '') +
    charts +""")

# import preview: match checkbox in the description cell
old = """        (row.duplicate ? '<div class="dupflag">⚠ Possible duplicate — a similar entry already exists for this date and amount.</div>' : '') + '</td>' +"""
assert s.count(old) == 1
s = s.replace(old, """        (row.duplicate ? '<div class="dupflag">⚠ Possible duplicate — a similar entry already exists for this date and amount.</div>' : '') +
        (row.match ? '<label class="matchflag"><input type="checkbox" class="imp-match" data-kind="'+row.match.kind+'" data-id="'+row.match.id+'" checked> ✓ This looks like the payment for '+esc(row.match.label)+' — record it as that payment, not as '+(row.match.kind==='invoice'?'income':'an expense')+'.</label>' : '') + '</td>' +""")

# import confirm: send payMatch + report matched count
old = """  const dates = $$('#modalBox .imp-date'), descs = $$('#modalBox .imp-desc'), amts = $$('#modalBox .imp-amt'),
        taxes = $$('#modalBox .imp-tax'), types = $$('#modalBox .imp-type'), cats = $$('#modalBox .imp-cat');
  const rows = [];
  for(let i = 0; i < dates.length; i++){
    rows.push({ date: dates[i].value, description: descs[i].value, amountCents: toCents(amts[i].value),
      taxCents: toCents(taxes[i].value), type: types[i].value, category: cats[i].value });
  }"""
assert s.count(old) == 1
s = s.replace(old, """  const dates = $$('#modalBox .imp-date'), descs = $$('#modalBox .imp-desc'), amts = $$('#modalBox .imp-amt'),
        taxes = $$('#modalBox .imp-tax'), types = $$('#modalBox .imp-type'), cats = $$('#modalBox .imp-cat'),
        matchBoxes = $$('#modalBox .imp-match');
  const rows = [];
  for(let i = 0; i < dates.length; i++){
    const mb = matchBoxes[i];
    rows.push({ date: dates[i].value, description: descs[i].value, amountCents: toCents(amts[i].value),
      taxCents: toCents(taxes[i].value), type: types[i].value, category: cats[i].value,
      payMatch: (mb && mb.checked) ? { kind: mb.dataset.kind, id: mb.dataset.id } : undefined });
  }""")

old = """    const created = (r.expenses || 0) + (r.incomes || 0);
    alert('Imported ' + created + ' row' + (created===1?'':'s') + (r.skipped ? ' · ' + r.skipped + ' skipped' : '') + '.');"""
assert s.count(old) == 1
s = s.replace(old, """    const created = (r.expenses || 0) + (r.incomes || 0);
    alert('Imported ' + created + ' row' + (created===1?'':'s') + (r.matched ? ' · ' + r.matched + ' recorded as payment' + (r.matched===1?'':'s') : '') + (r.skipped ? ' · ' + r.skipped + ' skipped' : '') + '.');""")

# landing: industry section before Made-for-Canada
old = '    <h2 style="margin:28px 0 4px">Made for Canada — shown, not just said</h2>'
assert s.count(old) == 1
industry = """    <h2 style="margin:28px 0 4px">Built for the way you work</h2>
    <p class="muted" style="margin-top:0">Whatever you sell — hours, jobs or goods — the books work the same honest way.</p>
    <div class="features" style="margin-bottom:6px">
      <div class="card"><h3>🔨 Trades &amp; construction</h3><p class="muted">Quote with an estimate, turn it into an invoice when the job is done, and let the tax calculate itself — from the office or the driveway.</p></div>
      <div class="card"><h3>🛍️ Shops, cafés &amp; food</h3><p class="muted">Daily sales in, supplier bills tracked, and your GST/HST number ready and waiting when the quarter ends.</p></div>
      <div class="card"><h3>💻 Freelancers &amp; services</h3><p class="muted">Invoice clients in any province with the right tax on every line, and email it straight from VayloBooks.</p></div>
    </div>

"""
s = s.replace(old, industry + old)

# landing: Good-for lines on the pricing cards
old = '<div class="card"><span class="sampletag">Free</span><h3>Free — forever</h3>'
assert s.count(old) == 1
s = s.replace(old, old + '\n      <p class="muted" style="margin:0 0 4px">Good for sole proprietors, freelancers and new businesses.</p>')
old = '<div class="card"><span class="sampletag">Coming soon</span><h3>Pro</h3>'
assert s.count(old) == 1
s = s.replace(old, old + '\n      <p class="muted" style="margin:0 0 4px">Good for growing businesses that want the extras.</p>')

open(p, 'w').write(s)
print('index.html ok')
