// =============================================================================
// store.js - last good copy of every public page, kept outside the database.
//
// In December 2026 the database hit its monthly compute limit and every
// member, state, and bill page, plus the sitemap, returned an error for days.
// Each finished page is now saved in Vercel's Runtime Cache:
//   - younger than FRESH_MS and built by this deployment: served as is,
//     without waking the database
//   - older, or from an earlier deployment: rebuilt, and used only if the
//     database cannot answer
// Any cache failure is ignored, so the pages never depend on it.
// =============================================================================
import { getCache } from "@vercel/functions";

const KEEP_S = 30 * 86400;
const FRESH_MS = 20 * 3600 * 1000;
const BUILD = process.env.VERCEL_GIT_COMMIT_SHA || "dev";
const keyFor = (name) => `cyr-seo:${process.env.VERCEL_ENV || "dev"}:${name}`;

export async function readCopy(name) {
  try {
    const c = await getCache().get(keyFor(name));
    return c && c.body ? c : null;
  } catch { return null; }
}

export async function saveCopy(name, type, body) {
  try {
    await getCache().set(keyFor(name), { type, body, at: Date.now(), build: BUILD }, { ttl: KEEP_S });
  } catch { /* best effort */ }
}

export const isFresh = (c, freshMs = FRESH_MS) =>
  !!c && c.build === BUILD && Date.now() - c.at < freshMs;
