// =============================================================================
// GET /api/sync-bills - cache refresh of every active bill in the 119th
// Congress into our own `bills` table.
//
// Congress.gov has no way to ask "give me bills this account has not voted
// on yet" since it knows nothing about our votes table. Walking its live,
// paginated list on every click and skipping voted ones in application code
// does not scale once someone has voted on a few hundred bills. So instead
// we mirror the whole active bill list into Postgres (this function, wired
// up as a daily cron in vercel.json), and the vote queue endpoints do a real
// NOT EXISTS join against votes at the database level.
//
// Two parts share one run's time budget:
//
//   1. Head refresh. Congress.gov's bill list sorted by updateDate, newest
//      first, is read page by page until it reaches bills last updated before
//      the previous complete head refresh (one day of overlap). Every bill
//      that gained an action, a title or a new record since then is stored
//      the same day. The date of the last complete head refresh is kept in
//      sync_state (bills_head_since).
//   2. Full pass. The rest of the budget continues a resumable walk over the
//      whole list (sorted by updateDate, oldest first) from a saved offset,
//      so bills the head refresh has not reached are stored too. The offset
//      is saved after every batch of pages, and every request has a timeout
//      inside the time left, so a slow Congress.gov page ends the run early
//      instead of running into the 60 second function cap.
//
// Why (2026-12-03): the old code asked for sort=latestAction, which
// Congress.gov does not support, so the list came back in its default order,
// and it saved its offset only at the very end. On 2026-11-30, 12-02 and
// 12-03 the run hit the 60 second cap ("Task timed out after 60 seconds" in
// the runtime log) before saving, so each run restarted from offset 8,500
// and the rest of the list was not refreshed. H.R. 3100 still read "Placed
// on the Union Calendar" (November 5, 2026) after Congress.gov recorded
// "Received in the Senate" on December 1, 2026, and bills introduced on
// December 1 (H.R. 11171 to 11183) were missing.
// =============================================================================
import { sql, hasDb } from "../_db.js";

const CONGRESS = 119;
const CONGRESS_API_KEY = process.env.CONGRESS_API_KEY;
const BILL_TYPES = ["hr", "s", "hjres", "sjres", "hres", "sres"];
const PAGE_SIZE = 250; // Congress.gov's max limit per request
const CONCURRENCY = 4; // parallel Congress.gov requests per batch in the full pass
const ACTIVE_SINCE = "2025-01-01"; // start of the 119th Congress, matches bills-list.js and digest.js
const HEAD_MAX_PAGES = 16; // 4,000 bills; a normal day is 1 to 3 pages
const HEAD_FIRST_PAGES = 4; // first run, before any head refresh date is saved
const TIME_BUDGET_MS = 48000; // leaves margin below the platform's 60 second cap
const MIN_LEFT_MS = 8000; // do not start a request with less than this left

export default async function handler(req, res) {
  if (!CONGRESS_API_KEY) return res.status(500).json({ error: "CONGRESS_API_KEY not set" });
  if (!hasDb) return res.status(500).json({ error: "no database configured" });

  const startedAt = Date.now();
  const left = () => TIME_BUDGET_MS - (Date.now() - startedAt);

  try {
    await ensureTables();
    const head = await refreshHead(left);
    const pass = left() > MIN_LEFT_MS
      ? await continuePass(left, head.total)
      : { stopped: "time", startedAtOffset: await getState("bills_sync_offset", 0), scanned: 0, stored: 0 };
    return res.status(200).json({ ok: true, head, pass, elapsedMs: Date.now() - startedAt });
  } catch (err) {
    return res.status(500).json({ error: "sync_failed", detail: String(err.message || err), elapsedMs: Date.now() - startedAt });
  }
}

function rowsFromPage(data) {
  const rows = [];
  for (const b of (data.bills || [])) {
    const type = String(b.type || "").toLowerCase();
    if (!BILL_TYPES.includes(type) || !b.number) continue;
    const actionDate = b.latestAction?.actionDate || null;
    if (!actionDate || actionDate < ACTIVE_SINCE) continue;
    rows.push({
      id: `${type}-${b.number}-${CONGRESS}`,
      type, number: String(b.number), congress: CONGRESS,
      title: b.title || `${b.type} ${b.number}`,
      policyArea: b.policyArea?.name || "",
      latestAction: b.latestAction?.text || "",
      actionDate,
      isActive: true,
    });
  }
  return rows;
}

function listPage(offset, sort, left) {
  return cg("/bill/" + CONGRESS, { sort, limit: PAGE_SIZE, offset }, left);
}

// Part 1: newest updates first, until the page reaches the previous head
// refresh date (minus one day). The new date is saved only when the walk got
// there, so a run cut short is picked up in full by the next one.
async function refreshHead(left) {
  const runDay = new Date().toISOString().slice(0, 10);
  const since = await getState("bills_head_since", null);
  const stopBefore = since ? dayBefore(since) : null;
  const maxPages = since ? HEAD_MAX_PAGES : HEAD_FIRST_PAGES;
  let pages = 0, scanned = 0, stored = 0, total = null, oldest = null;
  let stopped = "cap";

  while (pages < maxPages) {
    if (left() <= MIN_LEFT_MS) { stopped = "time"; break; }
    const data = await listPage(pages * PAGE_SIZE, "updateDate+desc", left);
    if (!data) { stopped = "timeout"; break; }
    total = data.pagination?.count ?? total;
    const bills = data.bills || [];
    pages++;
    scanned += bills.length;
    stored += await upsertBills(rowsFromPage(data));
    oldest = String(bills[bills.length - 1]?.updateDate || "").slice(0, 10) || oldest;
    if (bills.length < PAGE_SIZE) { stopped = "end-of-list"; break; }
    if (stopBefore && oldest && oldest < stopBefore) { stopped = "caught-up"; break; }
  }

  const complete = stopped === "caught-up" || stopped === "end-of-list" || (!since && stopped === "cap");
  if (complete) await setState("bills_head_since", runDay);
  return { since, pages, scanned, stored, oldestUpdate: oldest, stopped, saved: complete ? runDay : null, total };
}

// Part 2: the resumable full pass, oldest updates first.
async function continuePass(left, knownTotal) {
  const startOffset = await getState("bills_sync_offset", 0);
  let offset = startOffset;
  let total = knownTotal;
  let scanned = 0, stored = 0;
  let stopped = "time";

  while (left() > MIN_LEFT_MS) {
    const batch = [];
    for (let o = offset; batch.length < CONCURRENCY && (total == null || o < total); o += PAGE_SIZE) batch.push(o);
    if (!batch.length) break;
    const pages = await Promise.all(batch.map(o => listPage(o, "updateDate+asc", left).catch(() => null)));
    // Advance only over the pages that came back, in order, so a page that
    // failed or timed out is read again next time.
    let failed = false;
    for (const data of pages) {
      if (!data) { failed = true; break; }
      total = data.pagination?.count ?? total;
      scanned += (data.bills || []).length;
      stored += await upsertBills(rowsFromPage(data));
      offset += PAGE_SIZE;
    }
    const reachedEnd = total != null && offset >= total;
    await setState("bills_sync_offset", reachedEnd ? 0 : offset);
    if (reachedEnd) { stopped = "pass-complete"; offset = 0; break; }
    if (failed) { stopped = "timeout"; break; }
  }

  return { startedAtOffset: startOffset, resumeAtOffset: offset, total, scanned, stored, stopped };
}

function dayBefore(isoDay) {
  const d = new Date(isoDay + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

async function ensureTables() {
  await sql`
    CREATE TABLE IF NOT EXISTS bills (
      id            TEXT PRIMARY KEY,
      type          TEXT NOT NULL,
      number        TEXT NOT NULL,
      congress      INT NOT NULL,
      title         TEXT,
      policy_area   TEXT,
      latest_action TEXT,
      action_date   DATE,
      is_active     BOOLEAN NOT NULL DEFAULT TRUE,
      synced_at     TIMESTAMPTZ NOT NULL DEFAULT now()
    )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_bills_active_action ON bills (is_active, action_date DESC, id DESC)`;
  await sql`
    CREATE TABLE IF NOT EXISTS sync_state (
      key        TEXT PRIMARY KEY,
      value      TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`;
}

async function getState(key, dflt) {
  const rows = await sql`SELECT value FROM sync_state WHERE key = ${key}`;
  if (!rows.length) return dflt;
  if (typeof dflt === "number") {
    const n = parseInt(rows[0].value, 10);
    return Number.isFinite(n) && n >= 0 ? n : dflt;
  }
  return rows[0].value || dflt;
}

async function setState(key, value) {
  await sql`
    INSERT INTO sync_state (key, value, updated_at)
    VALUES (${key}, ${String(value)}, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
}

async function upsertBills(rows) {
  if (!rows.length) return 0;
  await sql.query(
    `INSERT INTO bills (id, type, number, congress, title, policy_area, latest_action, action_date, is_active, synced_at)
     SELECT *, now() FROM unnest(
       $1::text[], $2::text[], $3::text[], $4::int[],
       $5::text[], $6::text[], $7::text[], $8::date[], $9::bool[]
     ) AS t(id, type, number, congress, title, policy_area, latest_action, action_date, is_active)
     ON CONFLICT (id) DO UPDATE SET
       title = EXCLUDED.title,
       policy_area = EXCLUDED.policy_area,
       latest_action = EXCLUDED.latest_action,
       action_date = EXCLUDED.action_date,
       is_active = EXCLUDED.is_active,
       synced_at = now()`,
    [
      rows.map(r => r.id),
      rows.map(r => r.type),
      rows.map(r => r.number),
      rows.map(r => r.congress),
      rows.map(r => r.title),
      rows.map(r => r.policyArea),
      rows.map(r => r.latestAction),
      rows.map(r => r.actionDate),
      rows.map(r => r.isActive),
    ]
  );
  return rows.length;
}

// Returns null when the request cannot finish inside the time left, so the
// caller stops and saves what it has instead of running into the cap.
async function cg(path, params = {}, left = () => 15000) {
  const ms = Math.max(1000, Math.min(15000, left() - 4000));
  const { sort, ...rest } = params;
  const qs = new URLSearchParams({ format: "json", api_key: CONGRESS_API_KEY, ...rest });
  // Congress.gov wants a literal "+" in sort values (updateDate+desc).
  const url = `https://api.congress.gov/v3${path}?${qs}${sort ? `&sort=${sort}` : ""}`;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(ms) });
    if (!r.ok) throw new Error(`congress ${r.status} on ${path}`);
    return await r.json();
  } catch (err) {
    if (err && (err.name === "TimeoutError" || err.name === "AbortError")) return null;
    throw err;
  }
}
