// =============================================================================
// store.js - last good copy of every public page, kept outside the database.
//
// The database plan allows about 13 awake hours a day, and any query wakes it
// for at least 5 minutes. In December 2026 steady crawler traffic kept it
// awake around the clock until it hit the monthly limit, and every member,
// state, and bill page returned an error for days.
//
// So finished pages and public JSON are saved in Vercel's Runtime Cache. One
// daily batch (api/_handlers/refresh-copies.js) rebuilds them after the data
// syncs, and requests are answered from the copy without a query:
//   - copy built by this deployment and inside its age limit: served as is
//   - older, or from an earlier deployment: rebuilt, and the old copy is used
//     only if the database cannot answer
//   - crawlers: served any copy up to a week old, whatever deployment built
//     it, so they can cause at most one database read per page per week
// Any cache failure is ignored, so the pages never depend on it.
// =============================================================================
import { getCache } from "@vercel/functions";

const KEEP_S = 30 * 86400;
const HOUR = 3600 * 1000;
// A little over a day, so copies outlast the wait for the next daily batch.
export const DAILY_MS = 30 * HOUR;
export const BUILD = process.env.VERCEL_GIT_COMMIT_SHA || "dev";
const keyFor = (name) => `cyr-seo:${process.env.VERCEL_ENV || "dev"}:${name}`;

// Crawlers get saved copies for a week. The reply is not stored at the edge,
// so a person never receives an older page that a crawler asked for.
const WEEK_MS = 7 * 24 * HOUR;
export const CRAWLER_CACHE = "private, no-store";
const CRAWLER = /bot|crawl|spider|slurp|archiver|externalhit|externalagent|scrapy|python|curl|wget|httpx|http-client|headless/i;
export const isCrawler = (req) => CRAWLER.test(String(req.headers?.["user-agent"] || ""));
export const crawlerCanUse = (req, c) => !!c && isCrawler(req) && Date.now() - c.at < WEEK_MS;

export async function readValue(name) {
  try { return (await getCache().get(keyFor(name))) || null; } catch { return null; }
}

export async function saveValue(name, value) {
  try { await getCache().set(keyFor(name), value, { ttl: KEEP_S }); } catch { /* best effort */ }
}

export async function readCopy(name) {
  const c = await readValue(name);
  return c && c.body ? c : null;
}

export const saveCopy = (name, type, body) =>
  saveValue(name, { type, body, at: Date.now(), build: BUILD });

export const isFresh = (c, freshMs = DAILY_MS) =>
  !!c && c.build === BUILD && Date.now() - c.at < freshMs;

// Wraps a public JSON handler with the same rules. nameFor(req) returns the
// copy's name, or null to run the handler untouched. isGood(body) guards
// handlers that answer 200 with empty numbers when the database is down.
export function withCopy(handler, { nameFor, isGood = () => true, freshMs = DAILY_MS }) {
  return async (req, res) => {
    const name = nameFor(req);
    if (!name) return handler(req, res);
    const copy = await readCopy(name);
    const send = (cacheControl) => {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Cache-Control", cacheControl);
      return res.status(200).json(JSON.parse(copy.body));
    };
    if (!req.rebuild && isFresh(copy, freshMs)) return send("s-maxage=1800, stale-while-revalidate=3600");
    if (!req.rebuild && crawlerCanUse(req, copy)) return send(CRAWLER_CACHE);

    // Run the handler against a recorder so a failure can fall back.
    let code = 200, body = null;
    const recorder = {
      setHeader: (k, v) => { res.setHeader(k, v); return recorder; },
      status: (c) => { code = c; return recorder; },
      json: (b) => { body = b; return recorder; },
    };
    await handler(req, recorder);
    if (code === 200 && body && isGood(body)) {
      await saveCopy(name, "application/json", JSON.stringify(body));
    } else if (copy && (code >= 500 || code === 200)) {
      return send("s-maxage=300");
    }
    return res.status(code).json(body);
  };
}
