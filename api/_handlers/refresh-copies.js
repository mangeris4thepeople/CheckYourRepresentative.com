// =============================================================================
// /api/cron?op=refresh-copies - rebuilds the saved copy of every public page.
//
// Runs every 10 minutes but does the work once a day, after the data syncs
// finish, and once after each deployment. The rest of the time it reads one
// cache entry and stops, without touching the database. Doing the rebuild in
// one burst lets the database sleep between bursts (see api/_seo/store.js).
//
// A run stops after RUN_MS and the next one continues from the saved cursor.
// =============================================================================
import seo from "../seo.js";
import reps from "../reps.js";
import repspace from "../repspace.js";
import bills from "../bills.js";
import { urlInventory } from "../_seo/pages.js";
import { flushVisits } from "./metrics.js";
import { BUILD, readValue, saveValue } from "../_seo/store.js";

const RUN_MS = 45 * 1000;
const PARALLEL = 8;
const DUE_UTC_MINUTE = 15 * 60 + 20; // the last daily job runs at 15:15 UTC

export function lastDue(now = Date.now()) {
  const d = new Date(now);
  const today = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) + DUE_UTC_MINUTE * 60000;
  return now >= today ? today : today - 86400000;
}

// Calls a route in process. `rebuild` is a property of this object, so no
// outside request can set it.
async function build(handler, query) {
  let code = 200;
  const res = {
    setHeader: () => res, status: (c) => { code = c; return res; },
    send: () => res, json: () => res,
  };
  try { await handler({ method: "GET", headers: {}, query, rebuild: true }, res); } catch { code = 500; }
  return code;
}

function jobsFor(urls) {
  const jobs = [[seo, { op: "sitemap" }], [bills, { op: "pulse" }], [bills, { op: "stats" }]];
  const ids = [];
  for (const u of urls) {
    const [, section, id] = new URL(u.loc).pathname.split("/");
    if (section === "congress") jobs.push([seo, id ? { op: "state", state: id } : { op: "congress" }]);
    else if (section === "bills") jobs.push([seo, { op: "bills" }]);
    else if (section === "bill") jobs.push([seo, { op: "bill", id }]);
    else if (section === "rep") {
      jobs.push([seo, { op: "member", slug: id }]);
      ids.push(id.slice(-7).toUpperCase());
    }
  }
  for (const bioguide of ids) {
    jobs.push([reps, { op: "report-card", bioguide }], [repspace, { op: "profile", bioguide }]);
  }
  return jobs;
}

export default async function handler(req, res) {
  const due = lastDue();
  const state = await readValue("refresh-state");
  const same = state && state.build === BUILD && state.due === due;
  if (same && state.done) return res.status(200).json({ ok: true, skipped: "up_to_date" });

  const started = Date.now();
  try {
    if (!same) await flushVisits();
    const jobs = jobsFor(await urlInventory());
    let cursor = same ? state.cursor : 0;
    let failed = 0;
    while (cursor < jobs.length && Date.now() - started < RUN_MS) {
      const codes = await Promise.all(jobs.slice(cursor, cursor + PARALLEL).map(([h, q]) => build(h, q)));
      const bad = codes.filter((c) => c >= 500).length;
      // A whole batch failing means the database is out: stop and retry later.
      if (bad === codes.length) throw new Error("batch failed");
      failed += bad;
      cursor += codes.length;
    }
    const done = cursor >= jobs.length;
    await saveValue("refresh-state", { build: BUILD, due, cursor, done });
    return res.status(200).json({ ok: true, done, built: cursor, total: jobs.length, failed, ms: Date.now() - started });
  } catch (err) {
    return res.status(500).json({ error: "refresh_failed", detail: String(err.message || err).slice(0, 200) });
  }
}
