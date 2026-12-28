#!/usr/bin/env python3
"""VayloBooks v2.4.0: QuickBooks-style landing rebuild.
- Signup/login form moves INTO the hero (top of page), plus header Log in / Create free account buttons.
- New: 6 feature cards, How it works, pricing strip, Free-vs-Pro comparison table, FAQ (+ JSON-LD), final CTA.
- Preserves: all auth IDs/handlers, the Made-for-Canada samples block verbatim, demo button."""
import json

P = '/home/hatch/workspace/vaylobooks/public/index.html'
src = open(P).read()
orig_len = len(src)

AUTH = """        <div class="authwrap">
      <div class="card" id="authCard">
        <h2 id="authTitle">Create your account</h2>
        <div class="error" id="authError"></div>
        <div class="notice" id="authNotice"></div>
        <form id="authForm">
          <label for="authEmail">Email</label>
          <input id="authEmail" type="email" autocomplete="email" required>
          <label for="authPassword">Password</label>
          <input id="authPassword" type="password" autocomplete="current-password" required>
          <p class="small muted" id="authHint">Use at least 8 characters.</p>
          <button class="btn" style="width:100%;margin-top:14px" id="authSubmit" type="submit">Create account</button>
        </form>
        <p class="small" style="margin-top:12px">
          <a href="#" id="authSwitch">Already have an account? Log in</a> ·
          <a href="#" id="forgotLink">Forgot your password?</a>
        </p>
      </div>

      <div class="card hidden" id="resetCard">
        <h2>Choose a new password</h2>
        <div class="error" id="resetError"></div>
        <div class="notice" id="resetNotice"></div>
        <form id="resetForm">
          <label for="resetPassword">New password</label>
          <input id="resetPassword" type="password" autocomplete="new-password" required>
          <button class="btn" style="width:100%;margin-top:14px" type="submit">Save new password</button>
        </form>
      </div>
    </div>"""

MADE = """    <h2 style="margin:28px 0 4px">Made for Canada — shown, not just said</h2>
    <p class="muted" style="margin-top:0">Canadian taxes are the whole point of VayloBooks. Here is exactly what an invoice and a GST/HST summary look like inside — sample figures from the live demo, calculated the same way the app will calculate yours.</p>
    <div class="samplegrid">
      <div class="samplecard">
        <span class="sampletag">Sample invoice</span>
        <h3>Maple Lane Bakery — Toronto, ON</h3>
        <p class="small muted" style="margin:0">Invoice INV-1001 · for Harbour Café</p>
        <table class="sample">
          <tr><td>Sourdough loaf × 40</td><td class="r">$340.00</td></tr>
          <tr><td>Butter croissants (box of 6) × 10</td><td class="r">$180.00</td></tr>
          <tr><td>Subtotal</td><td class="r">$520.00</td></tr>
          <tr><td>HST 13% (Ontario)</td><td class="r">$67.60</td></tr>
          <tr class="total"><td>Total</td><td class="r">$587.60</td></tr>
        </table>
      </div>
      <div class="samplecard">
        <span class="sampletag">Sample GST/HST summary</span>
        <h3>What the bakery owes this quarter</h3>
        <p class="small muted" style="margin:0">From the GST/HST report · current quarter</p>
        <table class="sample">
          <tr><td>HST collected on sales</td><td class="r">$191.75</td></tr>
          <tr><td>Less: HST paid on expenses &amp; bills (credits)</td><td class="r">− $147.68</td></tr>
          <tr class="total"><td>Net HST owing</td><td class="r">$44.07</td></tr>
        </table>
        <p class="small muted">Every province and territory is built in — GST, HST, PST and QST, split the way the CRA expects. Tap “Watch 2-Minute Demo” above to see these very numbers in the real app.</p>
      </div>
    </div>"""

FAQ = [
 ("What is VayloBooks?",
  "VayloBooks is simple accounting built for Canadian small businesses. It handles invoices, estimates, expenses, bills, customers and vendors, and it calculates GST/HST, PST and QST for you — for every province and territory. It is made to give you clean books and clear tax numbers without needing an accounting degree."),
 ("Is VayloBooks really free?",
  "Yes. VayloBooks is in early access, and every feature is free for everyone right now — no credit card and no trial clock. The plan for later follows the model Wave uses: the essentials (invoices, expenses, reports) stay free forever, and a Pro plan with power features will be offered for businesses that want more. We will tell you well in advance before anything moves behind Pro."),
 ("What should a Canadian invoice include?",
  "An invoice the CRA is happy with shows your business name, the invoice date, your customer's name, a clear description of the goods or services, the total amount, your GST/HST number if you are registered, and the tax amount shown clearly. VayloBooks invoices include all of these, with your business logo and payment terms, so your customers can claim their input tax credits without asking you for a corrected copy."),
 ("How does the GST/HST report work?",
  "Every invoice line carries the right tax for the province you choose — GST, HST, PST, QST, or your own custom rate. The GST/HST report then adds up the tax you collected on sales and subtracts the tax you paid on expenses and bills (your input tax credits). The number left over is what you remit to the CRA — or the refund you can expect."),
 ("I sell to customers in other provinces. Which tax rate do I charge?",
  "In most cases you charge the rate of your customer's province — the place of supply. VayloBooks lets you pick the tax on every line, including every province and territory's rate, so you can apply the right one for each customer instead of being stuck with only your home province's rate."),
 ("Can I import my bank statement?",
  "Yes. Download a CSV statement from your bank and import it into VayloBooks. You review each line before anything is saved, and possible duplicates are flagged for you, so your books stay clean and under your control."),
 ("Can I email an invoice to my customer?",
  "Yes. Send an invoice straight from VayloBooks and your customer gets an email with a secure link to view it — the link works for 30 days and they do not need an account. You can also print a clean copy of any invoice for paper records."),
 ("Is my data safe — and can I take it with me?",
  "Connections to VayloBooks are encrypted with HTTPS, and passwords are stored only as salted hashes — we cannot see yours. The service runs on Railway cloud servers in the US East region. And your books stay yours: at any time, from inside the app, you can download a transactions CSV or a full backup of everything."),
 ("Do I still need an accountant?",
  "VayloBooks keeps your books in order day to day and gives you a profit &amp; loss and a GST/HST report that tell you what to remit. It does not file your taxes for you — but your accountant will be glad you showed up with clean numbers."),
]

faq_html = "\n".join(
  f'      <details><summary>{q}</summary><p>{a}</p></details>' for q, a in FAQ)

NEW_LANDING = f"""  <section id="landing">
    <div class="hero">
      <div class="herogrid">
        <div>
          <p class="eyebrow">🍁 Made for Canada</p>
          <h1>Invoicing &amp; bookkeeping — with Canadian tax handled for you.</h1>
          <p>Send professional invoices, track expenses, and let VayloBooks calculate the GST/HST, PST and QST for all 13 provinces and territories, line by line. Know what you earned, what you owe, and what the CRA expects — at a glance.</p>
          <button class="btn vivid" onclick="startDemo()">▶ Watch 2-Minute Demo</button>
          <p class="truststrip">Free during early access · No credit card to start · Export your data anytime</p>
        </div>
{AUTH}
      </div>
    </div>

    <div class="features">
      <div class="card"><h3>📧 Invoices in minutes</h3><p class="muted">Professional invoices with the right tax for your province — GST, HST, PST, QST — calculated for you, line by line.</p></div>
      <div class="card"><h3>📝 Estimates that convert</h3><p class="muted">Quote the job first, then turn an accepted estimate into an invoice in one click — same numbers, no re-typing.</p></div>
      <div class="card"><h3>🧾 Expenses &amp; credits</h3><p class="muted">Track what you spend and the GST/HST you paid, so every input tax credit you are owed shows up at filing time.</p></div>
      <div class="card"><h3>📥 Bills &amp; vendors</h3><p class="muted">Record what you owe your suppliers and when it is due, so what you owe is as clear as what you are owed.</p></div>
      <div class="card"><h3>📊 Reports that make sense</h3><p class="muted">Profit &amp; loss and a GST/HST report that tells you exactly what to remit — or what refund to expect.</p></div>
      <div class="card"><h3>🏦 Import your bank statement</h3><p class="muted">Bring in a CSV from your bank, review each line before it saves, and let duplicates get flagged for you.</p></div>
    </div>

{MADE}

    <h2 style="margin:28px 0 10px">How it works</h2>
    <div class="steps3">
      <div class="card"><span class="stepnum">1</span><h3 style="margin:0 0 6px;color:var(--navy)">Create your free account</h3><p class="muted" style="margin:0">Email and a password, verify, and you are in. No credit card, no trial clock.</p></div>
      <div class="card"><span class="stepnum">2</span><h3 style="margin:0 0 6px;color:var(--navy)">Add your business</h3><p class="muted" style="margin:0">Your business name, province and GST/HST number — your tax rates are ready from that moment.</p></div>
      <div class="card"><span class="stepnum">3</span><h3 style="margin:0 0 6px;color:var(--navy)">Send your first invoice</h3><p class="muted" style="margin:0">Pick a customer, add your lines, and the tax is calculated for you. Email it straight from VayloBooks.</p></div>
    </div>

    <h2 style="margin:28px 0 4px">Simple pricing — free while we grow</h2>
    <p class="muted" style="margin-top:0">The essentials for running a small business are free. A Pro plan with power features comes later, for businesses that want more — and right now, in early access, <strong>everything is switched on for everyone, free</strong>.</p>
    <div class="features" style="margin:14px 0">
      <div class="card"><span class="sampletag">Free</span><h3>Free — forever</h3>
      <ul style="margin:8px 0 0;padding-left:20px"><li>Invoices &amp; estimates</li><li>Expenses &amp; bills</li><li>Customers &amp; vendors</li><li>Profit &amp; loss and GST/HST reports</li><li>CSV statement import</li><li>Dashboard</li></ul></div>
      <div class="card"><span class="sampletag">Coming soon</span><h3>Pro</h3>
      <ul style="margin:8px 0 0;padding-left:20px"><li>Recurring invoices</li><li>Email invoices straight to customers</li><li>Advanced reports — Snapshot &amp; Aged Receivables</li><li>Receipt photos attached to expenses</li><li>Multi-user &amp; accountant access, when it arrives</li><li>Priority support</li></ul>
      <p class="small muted">Pro pricing has not been set yet — it will be published on our <a href="#/pricing" onclick="return navTrust(event,'pricing')">Pricing page</a> before Pro launches. No surprises.</p></div>
    </div>

    <div style="overflow-x:auto">
    <table class="compare">
      <tr><th>Feature</th><th class="c">Free</th><th class="c">Pro (later)</th></tr>
      <tr><td>Invoices &amp; estimates</td><td class="c">✓</td><td class="c">✓</td></tr>
      <tr><td>Expenses &amp; bills</td><td class="c">✓</td><td class="c">✓</td></tr>
      <tr><td>Customers &amp; vendors</td><td class="c">✓</td><td class="c">✓</td></tr>
      <tr><td>Profit &amp; loss and GST/HST reports</td><td class="c">✓</td><td class="c">✓</td></tr>
      <tr><td>CSV statement import</td><td class="c">✓</td><td class="c">✓</td></tr>
      <tr><td>Dashboard</td><td class="c">✓</td><td class="c">✓</td></tr>
      <tr><td>Recurring invoices</td><td class="c">—</td><td class="c">✓</td></tr>
      <tr><td>Email invoices straight to customers</td><td class="c">—</td><td class="c">✓</td></tr>
      <tr><td>Advanced reports — Snapshot &amp; Aged Receivables</td><td class="c">—</td><td class="c">✓</td></tr>
      <tr><td>Receipt photos attached to expenses</td><td class="c">—</td><td class="c">✓</td></tr>
      <tr><td>Multi-user &amp; accountant access</td><td class="c">—</td><td class="c">✓</td></tr>
      <tr><td>Priority support</td><td class="c">—</td><td class="c">✓</td></tr>
    </table>
    </div>
    <p class="small muted">During early access, every feature above is available to everyone, free — including the Pro list.</p>

    <h2 style="margin:28px 0 10px">Frequently asked questions</h2>
    <div class="faq">
{faq_html}
    </div>

    <div class="ctaband">
      <h2>Your first invoice is about two minutes away.</h2>
      <p>Join free during early access — every feature included, no credit card.</p>
      <button class="btn vivid" onclick="showAuth('signup')">Create your free account</button>
      <button class="btn secondary" onclick="startDemo()">▶ Watch 2-Minute Demo</button>
    </div>

"""

start = src.index('  <section id="landing">')
end = src.index('    <footer class="sitefoot">')
src = src[:start] + NEW_LANDING + src[end:]

# ---- CSS additions (append to the v3 landing CSS block) ----
anchor = "  footer.sitefoot{border-top:1px solid var(--border);margin-top:34px;padding:20px 4px 8px;text-align:center}"
css = """  .herogrid{display:grid;grid-template-columns:1.05fr .95fr;gap:30px;align-items:start}
  .eyebrow{font-weight:800;letter-spacing:.08em;text-transform:uppercase;font-size:13px;color:var(--accent-vivid);margin:0 0 8px}
  .truststrip{margin-top:16px;font-size:14px;color:#9fb2d8}
  .hero .authwrap{max-width:none;margin:0}
  .steps3{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:14px}
  .steps3 .card{margin:0}
  .stepnum{display:inline-flex;width:30px;height:30px;border-radius:50%;background:var(--accent-vivid);color:#fff;font-weight:800;align-items:center;justify-content:center;margin-bottom:8px}
  table.compare{width:100%;border-collapse:collapse;background:#fff;border:1px solid var(--border);border-radius:var(--radius);overflow:hidden;margin-top:6px}
  table.compare th,table.compare td{padding:10px 12px;border-bottom:1px solid var(--border);text-align:left}
  table.compare th{background:#eef2fa;color:var(--navy)}
  table.compare td.c,table.compare th.c{text-align:center;white-space:nowrap}
  .faq details{background:#fff;border:1px solid var(--border);border-radius:12px;padding:14px 16px;margin-bottom:10px}
  .faq summary{font-weight:700;color:var(--navy);cursor:pointer}
  .faq p{margin:10px 0 2px;color:var(--muted)}
  .ctaband{background:linear-gradient(135deg,var(--navy) 0%,var(--navy2) 70%);color:#fff;border-radius:20px;padding:34px 30px;text-align:center;margin-top:30px}
  .ctaband h2{color:#fff;margin:0 0 8px;font-size:26px}
  .ctaband p{color:#c9d6ee;margin:0 0 16px}
  .authbtns{margin-left:auto;display:flex;gap:8px;align-items:center}
  .authbtns .btn{padding:8px 14px;font-size:15px}
  .btn.ghost{background:transparent;border:1.5px solid #fff;color:#fff}
  @media (max-width:860px){.herogrid{grid-template-columns:1fr}}
"""
assert src.count(anchor) == 1
src = src.replace(anchor, css + anchor)

# ---- header auth buttons after the logo anchor ----
old = '<a class="logo" href="/"><img class="logomark" src="/logo-mark.png" alt="">Vaylo<span>Books</span></a>'
new = old + """
  <div class="authbtns" id="authBtns">
    <button class="btn ghost" onclick="showAuth('login')">Log in</button>
    <button class="btn vivid" onclick="showAuth('signup')">Create free account</button>
  </div>"""
assert src.count(old) == 1
src = src.replace(old, new)

# ---- toggle authBtns with landing visibility ----
old = "  $('#landing').classList.add('hidden');\n  $('#app').classList.add('hidden');\n  $('#trustView').classList.remove('hidden');"
assert src.count(old) == 1
src = src.replace(old, "  $('#landing').classList.add('hidden');\n  $('#authBtns').classList.add('hidden');\n  $('#app').classList.add('hidden');\n  $('#trustView').classList.remove('hidden');")

old = "  if(ME) $('#app').classList.remove('hidden');\n  else $('#landing').classList.remove('hidden');"
assert src.count(old) == 1
src = src.replace(old, "  if(ME) $('#app').classList.remove('hidden');\n  else { $('#landing').classList.remove('hidden'); $('#authBtns').classList.remove('hidden'); }")

old = "  $('#landing').classList.add('hidden');\n  $('#trustView').classList.add('hidden');\n  $('#app').classList.remove('hidden');"
assert src.count(old) == 1
src = src.replace(old, "  $('#landing').classList.add('hidden');\n  $('#authBtns').classList.add('hidden');\n  $('#trustView').classList.add('hidden');\n  $('#app').classList.remove('hidden');")

# ---- FAQ JSON-LD in head ----
ld = {"@context": "https://schema.org", "@type": "FAQPage",
      "mainEntity": [{"@type": "Question", "name": q,
                      "acceptedAnswer": {"@type": "Answer", "text": a.replace('&amp;', '&')}}
                     for q, a in FAQ]}
old = '<meta property="og:image" content="https://vaylobooks.com/og-image.png">'
assert src.count(old) == 1
src = src.replace(old, old + '\n<script type="application/ld+json">' + json.dumps(ld, ensure_ascii=False) + '</script>')

open(P, 'w').write(src)
print('landing rebuilt, delta', len(src) - orig_len)
