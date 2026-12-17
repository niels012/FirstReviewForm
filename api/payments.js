// Payments the admin has already made to the reviewer, so the payments page can show what is still owed.
// Stored in the same Neon Postgres database as the answers (DATABASE_URL).
//
//   GET  /api/payments -> { payments: [{ id, amount, paidOn, note, createdAt }] }
//   POST /api/payments (admin; send the passcode in the x-admin-key header)
//        { action: "add", amount, paidOn, note }  -> records a payment (amount in pesos, paidOn "YYYY-MM-DD" optional)
//        { action: "delete", id }                 -> removes a payment recorded by mistake
//        Every POST answers with the full, updated { payments }.
//
// Same passcode as the links: ADMIN_KEY, or EDIT_KEY if that is not set. If neither is set, anyone can change payments.
import { neon } from "@neondatabase/serverless";

const sql = process.env.DATABASE_URL ? neon(process.env.DATABASE_URL) : null;

const MAX_AMOUNT = 1000000;
const MAX_NOTE = 200;

let tableReady;
function ensureTable() {
  tableReady ??= sql`CREATE TABLE IF NOT EXISTS reviewer_payments (
    id         serial PRIMARY KEY,
    amount     numeric(12,2) NOT NULL CHECK (amount > 0),
    paid_on    date NOT NULL DEFAULT current_date,
    note       text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now()
  )`.catch(err => { tableReady = undefined; throw err; });
  return tableReady;
}

// "YYYY-MM-DD" that is a real date.
function isDate(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

async function allPayments() {
  const rows = await sql`SELECT id, amount::text AS amount, to_char(paid_on, 'YYYY-MM-DD') AS paid_on, note, created_at
    FROM reviewer_payments ORDER BY paid_on DESC, id DESC`;
  return rows.map(r => ({ id: r.id, amount: Number(r.amount), paidOn: r.paid_on, note: r.note,
    createdAt: new Date(r.created_at).getTime() }));
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (!sql) return res.status(503).json({ error: "Database is not connected" });
  const key = process.env.ADMIN_KEY || process.env.EDIT_KEY || "";

  try {
    await ensureTable();

    if (req.method === "GET") return res.status(200).json({ payments: await allPayments() });

    if (req.method === "POST") {
      if (key && req.headers["x-admin-key"] !== key) return res.status(401).json({ error: "Admin passcode required" });

      let body = req.body;
      if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = null; } }
      const action = body?.action;

      if (action === "add") {
        // Accept "1500", "1,500" or 1500; round to centavos.
        const amount = Math.round(Number(String(body.amount ?? "").replace(/,/g, "")) * 100) / 100;
        if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: "Enter an amount greater than 0" });
        if (amount > MAX_AMOUNT) return res.status(400).json({ error: "That amount is too large" });
        const paidOn = body.paidOn == null || body.paidOn === "" ? new Date().toISOString().slice(0, 10) : body.paidOn;
        if (!isDate(paidOn)) return res.status(400).json({ error: "Pick a valid date" });
        const note = typeof body.note === "string" ? body.note.trim().slice(0, MAX_NOTE) : "";
        await sql`INSERT INTO reviewer_payments (amount, paid_on, note) VALUES (${amount}, ${paidOn}::date, ${note})`;
        return res.status(200).json({ ok: true, payments: await allPayments() });
      }

      if (action === "delete") {
        const id = Number(body.id);
        if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Nothing to remove" });
        await sql`DELETE FROM reviewer_payments WHERE id = ${id}`;
        return res.status(200).json({ ok: true, payments: await allPayments() });
      }

      return res.status(400).json({ error: "Unknown action" });
    }

    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "Method not allowed" });
  } catch (err) {
    console.error("api/payments failed:", err);
    return res.status(500).json({ error: "Database error" });
  }
}
