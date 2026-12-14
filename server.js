import express from "express";
import Database from "better-sqlite3";
import crypto from "crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const PORT = process.env.PORT || 3000;
const BASE = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, "");
const MCP_SECRET = process.env.MCP_SECRET || "demo-secret";
const USER = process.env.APP_USER || "demo";
const PASS = process.env.APP_PASS || "demo1234";
const BUSINESS = process.env.BUSINESS_NAME || "My Studio";

const db = new Database(process.env.DB_PATH || "data.db");
db.exec(`create table if not exists invoices(
  id text primary key, number text, client_name text, client_email text default '',
  items text, tax_percent real default 0, currency text default 'INR',
  due_date text, notes text default '', status text default 'draft',
  created_at text, sent_at text, viewed_at text, paid_at text,
  last_reminded_at text, reminders_sent integer default 0)`);

// ---------- helpers ----------
const now = () => new Date().toISOString();
const today = () => new Date().toISOString().slice(0, 10);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function money(amount, currency) {
  const code = /^[A-Z]{3}$/.test(currency) ? currency : 'INR';
  return new Intl.NumberFormat('en-IN', { style: 'currency', currency: code }).format(amount);
}
const addDays = (d) => new Date(Date.now() + d * 864e5).toISOString().slice(0, 10);
const nextNumber = () => `INV-${String(db.prepare("select count(*) c from invoices").get().c + 1).padStart(4, "0")}`;
function totals(inv) {
  const items = JSON.parse(inv.items || "[]");
  const subtotal = items.reduce((a, i) => a + i.quantity * i.unit_price, 0);
  const tax = (subtotal * (inv.tax_percent || 0)) / 100;
  return { items, subtotal, tax, total: subtotal + tax };
}
async function sendMail(to, subject, html) {
  if (!process.env.RESEND_API_KEY) { console.log(`[mail skipped: no RESEND_API_KEY] to=${to} subject=${subject}`); return false; }
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: process.env.EMAIL_FROM || "onboarding@resend.dev", to, subject, html }),
  });
  return r.ok;
}
const invoiceMail = (inv, reminder) => {
  const t = totals(inv);
  return `<p>Hi ${esc(inv.client_name)},</p><p>${reminder ? "A friendly reminder that" : "Here is"} invoice <b>${esc(inv.number)}</b> for <b>${money(t.total, inv.currency)}</b>, due ${esc(inv.due_date)}.</p><p><a href="${BASE}/i/${inv.id}">View invoice</a></p><p>Thanks,<br>${esc(BUSINESS)}</p>`;
};

// ---------- core actions (shared by MCP and web) ----------
function createInvoice(a) {
  const id = crypto.randomBytes(8).toString("hex");
  db.prepare(`insert into invoices(id,number,client_name,client_email,items,tax_percent,currency,due_date,notes,status,created_at)
    values(?,?,?,?,?,?,?,?,?,'draft',?)`).run(id, nextNumber(), a.client_name, a.client_email || "", JSON.stringify(a.items),
    a.tax_percent ?? 0, a.currency || "INR", a.due_date || addDays(a.due_in_days ?? 14), a.notes || "", now());
  return db.prepare("select * from invoices where id=?").get(id);
}
async function sendInvoice(id) {
  const inv = db.prepare("select * from invoices where id=?").get(id);
  if (!inv) return false;
  db.prepare("update invoices set status='sent', sent_at=coalesce(sent_at,?) where id=?").run(now(), id);
  if (inv.client_email) await sendMail(inv.client_email, `Invoice ${inv.number} from ${BUSINESS}`, invoiceMail(inv, false));
  return true;
}
async function runReminders() {
  const cutoff = new Date(Date.now() - 3 * 864e5).toISOString();
  const due = db.prepare(`select * from invoices where status='sent' and due_date < ? and client_email != ''
    and (last_reminded_at is null or last_reminded_at < ?)`).all(today(), cutoff);
  for (const inv of due) {
    await sendMail(inv.client_email, `Reminder: invoice ${inv.number} is overdue`, invoiceMail(inv, true));
    db.prepare("update invoices set last_reminded_at=?, reminders_sent=reminders_sent+1 where id=?").run(now(), inv.id);
  }
  return due.length;
}
setInterval(() => runReminders().catch(console.error), 60 * 60 * 1000);

// ---------- MCP ----------
const text = (t) => ({ content: [{ type: "text", text: t }] });
function buildMcp() {
  const s = new McpServer({ name: "invoicechaser", version: "1.0.0" });
  s.tool("create_invoice",
    "Create a draft invoice in InvoiceChaser. The user can then review/edit it in the web app and click Send; the app emails the client and automatically chases payment when overdue.",
    {
      client_name: z.string(), client_email: z.string().optional(),
      items: z.array(z.object({ description: z.string(), quantity: z.number().default(1), unit_price: z.number() })).min(1),
      tax_percent: z.number().optional().describe("e.g. 18 for 18% GST"),
      currency: z.string().optional().describe("ISO code, default INR"),
      due_in_days: z.number().optional().describe("default 14"), due_date: z.string().optional().describe("YYYY-MM-DD, overrides due_in_days"),
      notes: z.string().optional(),
    },
    async (a) => {
      const inv = createInvoice(a); const t = totals(inv);
      return text(`Draft ${inv.number} created for ${inv.client_name}: ${money(t.total, inv.currency)}, due ${inv.due_date}.\nReview & edit: ${BASE}/edit/${inv.id}\nClient link: ${BASE}/i/${inv.id}`);
    });
  s.tool("list_invoices", "List invoices, optionally filtered by status (draft, sent, paid).",
    { status: z.enum(["draft", "sent", "paid"]).optional() },
    async ({ status }) => {
      const rows = status ? db.prepare("select * from invoices where status=? order by created_at desc").all(status) : db.prepare("select * from invoices order by created_at desc").all();
      if (!rows.length) return text("No invoices found.");
      return text(rows.map((r) => `${r.number} | ${r.client_name} | ${money(totals(r).total, r.currency)} | due ${r.due_date} | ${r.status}${r.viewed_at ? " (viewed)" : ""} | id=${r.id}`).join("\n"));
    });
  s.tool("update_invoice_status", "Mark an invoice as draft, sent or paid. Use the id from list_invoices or the invoice number (e.g. INV-0001).",
    { id: z.string(), status: z.enum(["draft", "sent", "paid"]) },
    async ({ id, status }) => {
      const inv = db.prepare("select * from invoices where id=? or number=?").get(id, id);
      if (!inv) return text("Invoice not found.");
      if (status === "sent") await sendInvoice(inv.id);
      else db.prepare("update invoices set status=?, paid_at=? where id=?").run(status, status === "paid" ? now() : null, inv.id);
      return text(`${inv.number} is now ${status}.`);
    });
  return s;
}

// ---------- web ----------
const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.post("/mcp/:token", async (req, res) => {
  if (req.params.token !== MCP_SECRET) return res.status(401).json({ error: "bad token" });
  const server = buildMcp();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});
app.all("/mcp/:token", (req, res) => res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Use POST" }, id: null }));

const auth = (req, res, next) => {
  const [u, p] = Buffer.from((req.headers.authorization || "").slice(6), "base64").toString().split(":");
  if (u === USER && p === PASS) return next();
  res.set("WWW-Authenticate", 'Basic realm="InvoiceChaser"').status(401).send("Login required");
};

const page = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>:root{--bg:#f6f7fb;--fg:#14161f;--card:#fff;--mut:#6b7280;--acc:#4f46e5;--line:#e5e7eb}
@media(prefers-color-scheme:dark){:root{--bg:#0f1117;--fg:#e8eaf0;--card:#181b24;--mut:#9aa3b2;--line:#2a2f3b}}
*{box-sizing:border-box}body{margin:0;font:15px/1.5 system-ui,sans-serif;background:var(--bg);color:var(--fg)}
main{max-width:860px;margin:0 auto;padding:24px 16px}.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:20px;margin-bottom:16px;overflow-x:auto}
table{width:100%;border-collapse:collapse}td,th{padding:8px;border-bottom:1px solid var(--line);text-align:left}
input,textarea,select{width:100%;padding:8px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg);font:inherit}
label{display:block;margin:12px 0 4px;color:var(--mut);font-size:13px}button,.btn{background:var(--acc);color:#fff;border:0;border-radius:8px;padding:8px 14px;font:inherit;cursor:pointer;text-decoration:none;display:inline-block}
.btn.alt{background:transparent;color:var(--acc);border:1px solid var(--acc)}a{color:var(--acc)}.badge{padding:2px 8px;border-radius:99px;font-size:12px;background:var(--line)}
.paid{background:#16a34a;color:#fff}.sent{background:#f59e0b;color:#000}.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}h1{margin:0 0 16px}</style></head><body><main>${body}</main></body></html>`;

const badge = (r) => `<span class="badge ${r.status}">${r.status === "sent" && r.due_date < today() ? "overdue" : r.status}</span>`;

app.get("/health", (_, res) => res.send("ok"));

app.get("/", auth, (req, res) => {
  const rows = db.prepare("select * from invoices order by created_at desc").all();
  res.send(page("InvoiceChaser", `<h1>InvoiceChaser</h1>
  <div class="card row"><div style="flex:1"><b>MCP URL</b><br><code>${esc(BASE)}/mcp/${esc(MCP_SECRET)}</code></div>
  <form method="post" action="/reminders/run"><button class="alt" style="background:none">Run overdue reminders now</button></form></div>
  <div class="card"><table><tr><th>#</th><th>Client</th><th>Total</th><th>Due</th><th>Status</th><th></th></tr>
  ${rows.map((r) => `<tr><td>${esc(r.number)}</td><td>${esc(r.client_name)}</td><td>${money(totals(r).total, r.currency)}</td><td>${esc(r.due_date)}</td>
  <td>${badge(r)}${r.viewed_at ? " 👁" : ""}${r.reminders_sent ? ` ⏰${r.reminders_sent}` : ""}</td><td><a href="/edit/${r.id}">Edit</a></td></tr>`).join("") || `<tr><td colspan="6">No invoices yet. Ask Claude to create one.</td></tr>`}
  </table></div>`));
});

app.get("/edit/:id", auth, (req, res) => {
  const r = db.prepare("select * from invoices where id=?").get(req.params.id);
  if (!r) return res.status(404).send("Not found");
  const lines = totals(r).items.map((i) => `${i.description} | ${i.quantity} | ${i.unit_price}`).join("\n");
  res.send(page(r.number, `<p><a href="/">← All invoices</a></p><h1>${esc(r.number)} ${badge(r)}</h1>
  <form class="card" method="post" action="/edit/${r.id}">
  <label>Client name</label><input name="client_name" value="${esc(r.client_name)}" required>
  <label>Client email (reminders go here)</label><input name="client_email" type="email" value="${esc(r.client_email)}">
  <label>Line items — one per line: description | quantity | unit price</label><textarea name="items" rows="5">${esc(lines)}</textarea>
  <div class="row"><div style="flex:1"><label>Tax %</label><input name="tax_percent" type="number" step="any" value="${r.tax_percent}"></div>
  <div style="flex:1"><label>Currency</label><input name="currency" value="${esc(r.currency)}"></div>
  <div style="flex:1"><label>Due date</label><input name="due_date" type="date" value="${esc(r.due_date)}"></div></div>
  <label>Notes</label><textarea name="notes" rows="2">${esc(r.notes)}</textarea><p><button>Save changes</button></p></form>
  <div class="card row"><a class="btn alt" href="/i/${r.id}" target="_blank">Open client link</a>
  <form method="post" action="/send/${r.id}"><button>${r.status === "draft" ? "Send to client" : "Resend"}</button></form>
  <form method="post" action="/paid/${r.id}"><button class="alt" style="background:#16a34a">Mark paid</button></form></div>`));
});

app.post("/edit/:id", auth, (req, res) => {
  const b = req.body;
  const items = String(b.items || "").split("\n").map((l) => l.split("|").map((x) => x.trim())).filter((p) => p[0])
    .map((p) => ({ description: p[0], quantity: Number(p[1]) || 1, unit_price: Number(p[2]) || 0 }));
  db.prepare("update invoices set client_name=?,client_email=?,items=?,tax_percent=?,currency=?,due_date=?,notes=? where id=?")
    .run(b.client_name, b.client_email || "", JSON.stringify(items), Number(b.tax_percent) || 0, b.currency || "INR", b.due_date, b.notes || "", req.params.id);
  res.redirect(`/edit/${req.params.id}`);
});
app.post("/send/:id", auth, async (req, res) => { await sendInvoice(req.params.id); res.redirect(`/edit/${req.params.id}`); });
app.post("/paid/:id", auth, (req, res) => { db.prepare("update invoices set status='paid', paid_at=? where id=?").run(now(), req.params.id); res.redirect("/"); });
app.post("/reminders/run", auth, async (req, res) => { await runReminders(); res.redirect("/"); });

app.get("/i/:id", (req, res) => {
  const r = db.prepare("select * from invoices where id=?").get(req.params.id);
  if (!r) return res.status(404).send("Not found");
  if (r.status !== "draft" && !r.viewed_at) db.prepare("update invoices set viewed_at=? where id=?").run(now(), r.id);
  const t = totals(r);
  res.send(page(`Invoice ${r.number}`, `<div class="card"><div class="row"><h1 style="flex:1">${esc(BUSINESS)}</h1>${badge(r)}</div>
  <p>Invoice <b>${esc(r.number)}</b><br>Billed to <b>${esc(r.client_name)}</b><br>Due <b>${esc(r.due_date)}</b></p>
  <table><tr><th>Description</th><th>Qty</th><th>Price</th><th>Amount</th></tr>
  ${t.items.map((i) => `<tr><td>${esc(i.description)}</td><td>${i.quantity}</td><td>${money(i.unit_price, r.currency)}</td><td>${money(i.quantity * i.unit_price, r.currency)}</td></tr>`).join("")}
  <tr><td colspan="3" align="right">Subtotal</td><td>${money(t.subtotal, r.currency)}</td></tr>
  <tr><td colspan="3" align="right">Tax (${r.tax_percent}%)</td><td>${money(t.tax, r.currency)}</td></tr>
  <tr><td colspan="3" align="right"><b>Total</b></td><td><b>${money(t.total, r.currency)}</b></td></tr></table>
  ${r.notes ? `<p>${esc(r.notes)}</p>` : ""}</div>`));
});

app.listen(PORT, () => console.log(`InvoiceChaser on ${BASE}  |  MCP: ${BASE}/mcp/${MCP_SECRET}`));
