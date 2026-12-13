// The list of review links (FamilySearch Person IDs) and the weekday each one is assigned to.
// Stored in the same Neon Postgres database as the answers (DATABASE_URL).
//
//   GET  /api/links -> { links: [{ pid, date, seq, transferredAt }], locked }
//        date is "YYYY-MM-DD" (always Monday to Friday), or null when the link is not assigned yet.
//        The reviewer page shows every link that has a date (reviewers can work ahead); unassigned links stay hidden.
//
//   POST /api/links  (admin; send the passcode in the x-admin-key header)
//        { action: "check" }                                   -> checks the passcode
//        { action: "add",    pids: ["LDSW-8ZF", ...], date }   -> adds new links (date optional)
//        { action: "assign", items: [{ pid, date }, ...] }     -> sets each link's day (date null = unassign)
//        { action: "transfer", pids: [...], transferred }      -> marks links as transferred (false = clear it)
//        { action: "delete", pids: [...] }                     -> removes links (saved answers are kept)
//        Every POST answers with the full, updated { links }.
//
// Set an ADMIN_KEY environment variable in Vercel to require a passcode for changes
// (if it is not set, EDIT_KEY is used; if neither is set, anyone can make changes).
import { neon } from "@neondatabase/serverless";

const sql = process.env.DATABASE_URL ? neon(process.env.DATABASE_URL) : null;

const PID_RE = /^[A-Z0-9]{4}-[A-Z0-9]{3,4}$/;
const MAX_PER_REQUEST = 1000;
// The people that were hard-coded in the reviewer queue before links were managed here.
const SEED = ["LDSW-8ZF", "LFBL-D1C", "LXQG-J2N", "L6S9-ZR1", "L6R5-K48", "LFT1-LMN"];

// "YYYY-MM-DD" that is a real date and falls Monday to Friday.
function isWeekday(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return false;
  const wd = dt.getUTCDay();
  return wd >= 1 && wd <= 5;
}
function latestWeekday() {
  const d = new Date();
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}
const cleanPids = list => [...new Set((Array.isArray(list) ? list : [])
  .filter(x => typeof x === "string").map(x => x.trim().toUpperCase()).filter(x => PID_RE.test(x)))];

let tableReady;
function ensureTable() {
  tableReady ??= (async () => {
    const [{ exists }] = await sql`SELECT to_regclass('public.review_links') IS NOT NULL AS exists`;
    if (exists) {
      // Added later: when the admin marked the link as transferred (null = not transferred).
      await sql`ALTER TABLE review_links ADD COLUMN IF NOT EXISTS transferred_at timestamptz`;
      return;
    }
    await sql`CREATE TABLE IF NOT EXISTS review_links (
      pid            text PRIMARY KEY,
      assigned_on    date,
      seq            serial,
      added_at       timestamptz NOT NULL DEFAULT now(),
      transferred_at timestamptz
    )`;
    // First run: keep everyone who is already in the reviewer's queue, assigned to the latest weekday.
    let pids = [...SEED];
    try { pids.push(...(await sql`SELECT pid FROM review_answers ORDER BY pid`).map(r => r.pid)); } catch { /* no answers table yet */ }
    pids = cleanPids(pids);
    await sql`INSERT INTO review_links (pid, assigned_on)
      SELECT p, ${latestWeekday()}::date FROM unnest(${pids}::text[]) WITH ORDINALITY AS t(p, n) ORDER BY n
      ON CONFLICT (pid) DO NOTHING`;
  })().catch(err => { tableReady = undefined; throw err; });
  return tableReady;
}

async function allLinks() {
  const rows = await sql`SELECT pid, to_char(assigned_on, 'YYYY-MM-DD') AS date, seq, transferred_at
    FROM review_links ORDER BY assigned_on NULLS LAST, seq`;
  return rows.map(r => ({ pid: r.pid, date: r.date || null, seq: r.seq,
    transferredAt: r.transferred_at ? new Date(r.transferred_at).getTime() : null }));
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (!sql) return res.status(503).json({ error: "Database is not connected" });
  const key = process.env.ADMIN_KEY || process.env.EDIT_KEY || "";

  try {
    await ensureTable();

    if (req.method === "GET") return res.status(200).json({ links: await allLinks(), locked: !!key });

    if (req.method === "POST") {
      if (key && req.headers["x-admin-key"] !== key) return res.status(401).json({ error: "Admin passcode required" });

      let body = req.body;
      if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = null; } }
      const action = body?.action;

      if (action === "check") return res.status(200).json({ ok: true, links: await allLinks(), locked: !!key });

      if (action === "add") {
        const pids = cleanPids(body.pids);
        if (!pids.length) return res.status(400).json({ error: "No valid Person IDs" });
        if (pids.length > MAX_PER_REQUEST) return res.status(413).json({ error: "Too many links at once" });
        const date = body.date == null || body.date === "" ? null : body.date;
        if (date !== null && !isWeekday(date)) return res.status(400).json({ error: "Pick a weekday (Monday to Friday)" });
        const added = await sql`INSERT INTO review_links (pid, assigned_on)
          SELECT p, ${date}::date FROM unnest(${pids}::text[]) WITH ORDINALITY AS t(p, n) ORDER BY n
          ON CONFLICT (pid) DO NOTHING RETURNING pid`;
        return res.status(200).json({ ok: true, added: added.length, skipped: pids.length - added.length, links: await allLinks() });
      }

      if (action === "assign") {
        const items = (Array.isArray(body.items) ? body.items : [])
          .map(it => ({ pid: typeof it?.pid === "string" ? it.pid.trim().toUpperCase() : "", date: it?.date || null }))
          .filter(it => PID_RE.test(it.pid));
        if (!items.length) return res.status(400).json({ error: "Nothing to assign" });
        if (items.length > MAX_PER_REQUEST) return res.status(413).json({ error: "Too many links at once" });
        if (items.some(it => it.date !== null && !isWeekday(it.date)))
          return res.status(400).json({ error: "Links can only be assigned Monday to Friday" });
        await sql`UPDATE review_links AS r SET assigned_on = v.d
          FROM unnest(${items.map(i => i.pid)}::text[], ${items.map(i => i.date)}::date[]) AS v(pid, d)
          WHERE r.pid = v.pid`;
        return res.status(200).json({ ok: true, links: await allLinks() });
      }

      if (action === "transfer") {
        const pids = cleanPids(body.pids);
        if (!pids.length) return res.status(400).json({ error: "Nothing to update" });
        if (pids.length > MAX_PER_REQUEST) return res.status(413).json({ error: "Too many links at once" });
        if (body.transferred === false) {
          await sql`UPDATE review_links SET transferred_at = NULL WHERE pid = ANY(${pids}::text[])`;
        } else {
          // Only links whose review is Complete can be transferred.
          let complete = [];
          try {
            complete = (await sql`SELECT pid FROM review_answers
              WHERE pid = ANY(${pids}::text[]) AND data->>'review' = 'Complete'`).map(r => r.pid);
          } catch { /* no answers table yet: nothing is complete */ }
          const notDone = pids.filter(p => !complete.includes(p));
          if (notDone.length) return res.status(400).json({
            error: `Only completed reviews can be transferred (${notDone.join(", ")} ${notDone.length === 1 ? "isn't" : "aren't"} Complete).` });
          await sql`UPDATE review_links SET transferred_at = now() WHERE pid = ANY(${pids}::text[]) AND transferred_at IS NULL`;
        }
        return res.status(200).json({ ok: true, links: await allLinks() });
      }

      if (action === "delete") {
        const pids = cleanPids(body.pids);
        if (!pids.length) return res.status(400).json({ error: "Nothing to remove" });
        await sql`DELETE FROM review_links WHERE pid = ANY(${pids}::text[])`;
        return res.status(200).json({ ok: true, links: await allLinks() });
      }

      return res.status(400).json({ error: "Unknown action" });
    }

    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "Method not allowed" });
  } catch (err) {
    console.error("api/links failed:", err);
    return res.status(500).json({ error: "Database error" });
  }
}
