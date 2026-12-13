// The option lists reviewers pick from: "Changes Made" options and the one-click "Quick notes".
// Managed on the admin page, stored in the same Neon Postgres database (DATABASE_URL).
//
//   GET  /api/options -> { changes: [...], notes: [...], locked }
//
//   POST /api/options  (admin; send the passcode in the x-admin-key header)
//        { kind: "changes" | "notes", list: ["...", ...] }  -> replaces that list (order is kept)
//        Answers with the full, updated { changes, notes }.
//
// Past reviews are never changed: removing or renaming an option only affects new choices.
// Uses the same passcode as /api/links (ADMIN_KEY, or EDIT_KEY if that is not set).
import { neon } from "@neondatabase/serverless";

const sql = process.env.DATABASE_URL ? neon(process.env.DATABASE_URL) : null;

// The lists the reviewer page had built in; used to fill the table the first time.
const DEFAULTS = {
  changes: ["Added sources", "Standardized dates", "Added birth date", "Standardized birthdate", "standardized birth place",
    "standardized death place", "Standardized burial vitals", "Attached record hints", "Merged duplicates", "Fixed relationships",
    "Added family members", "Added parents", "Added grandparents", "Added siblings", "Added spouse", "Added children",
    "Added 1 child", "Added 1 sibling", "Added a death place", "Added a father", "Added a grandson", "Added a husband",
    "Added a wife", "Added ancestors", "Added date and place of birth", "Added date and place of marriage", "Added death date",
    "Added death info", "Added grandchild", "Added grandchildren", "Added marriage record", "Added mother",
    "Connected to the large tree", "Added vitals", "Merged PID", "None", "Standardized marriage information",
    "Standardized marriage date", "Standardized marriage place", "Standardized vital information"],
  notes: [
    "I left record hints on (children) because it is already attached to someone else in Family Tree",
    "I tried searching PID's parents names on third-party sites but can't find any information to make further connection",
    "I tried searching PID and PID's parents on third-party sites, found similar names but didn't share the same vital information.",
    "I left 1 record on (mother) because it is attached to someone else in Family Tree"
  ]
};
// Saved change text is cut at 120 characters by /api/data, so options can't be longer than that.
const LIMITS = { changes: { len: 120, count: 200, name: "Changes Made option" }, notes: { len: 500, count: 50, name: "Quick note" } };

let tableReady;
function ensureTable() {
  tableReady ??= (async () => {
    await sql`CREATE TABLE IF NOT EXISTS review_options (
      kind       text PRIMARY KEY,
      list       jsonb NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now()
    )`;
    for (const kind of Object.keys(DEFAULTS))
      await sql`INSERT INTO review_options (kind, list) VALUES (${kind}, ${JSON.stringify(DEFAULTS[kind])}::jsonb) ON CONFLICT (kind) DO NOTHING`;
  })().catch(err => { tableReady = undefined; throw err; });
  return tableReady;
}

async function allOptions() {
  const out = { changes: [...DEFAULTS.changes], notes: [...DEFAULTS.notes] };
  for (const r of await sql`SELECT kind, list FROM review_options`) if (r.kind in out && Array.isArray(r.list)) out[r.kind] = r.list;
  return out;
}

// Trims each entry and checks it. Returns { list } or { error }.
function cleanList(kind, list) {
  const lim = LIMITS[kind];
  if (!Array.isArray(list)) return { error: "The list is missing" };
  if (list.length > lim.count) return { error: `Too many options (at most ${lim.count})` };
  // Reviewers must tick at least one change to submit, so that list can't be emptied.
  if (kind === "changes" && !list.length) return { error: "Keep at least one Changes Made option" };
  const out = [], seen = new Set();
  for (const raw of list) {
    if (typeof raw !== "string") return { error: "Every option must be text" };
    const t = raw.replace(/\s+/g, " ").trim();
    if (!t) return { error: `A ${lim.name} can't be empty` };
    if (t.length > lim.len) return { error: `A ${lim.name} can be at most ${lim.len} characters` };
    if (seen.has(t.toLowerCase())) return { error: `"${t}" is in the list twice` };
    seen.add(t.toLowerCase()); out.push(t);
  }
  return { list: out };
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (!sql) return res.status(503).json({ error: "Database is not connected" });
  const key = process.env.ADMIN_KEY || process.env.EDIT_KEY || "";

  try {
    await ensureTable();

    if (req.method === "GET") return res.status(200).json({ ...(await allOptions()), locked: !!key });

    if (req.method === "POST") {
      if (key && req.headers["x-admin-key"] !== key) return res.status(401).json({ error: "Admin passcode required" });
      let body = req.body;
      if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = null; } }
      const kind = body?.kind;
      if (!(kind in LIMITS)) return res.status(400).json({ error: "Unknown list" });
      const { list, error } = cleanList(kind, body.list);
      if (error) return res.status(400).json({ error });
      await sql`INSERT INTO review_options (kind, list, updated_at) VALUES (${kind}, ${JSON.stringify(list)}::jsonb, now())
        ON CONFLICT (kind) DO UPDATE SET list = EXCLUDED.list, updated_at = now()`;
      return res.status(200).json({ ok: true, ...(await allOptions()) });
    }

    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "Method not allowed" });
  } catch (err) {
    console.error("api/options failed:", err);
    return res.status(500).json({ error: "Database error" });
  }
}
