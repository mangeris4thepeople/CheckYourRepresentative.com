// =============================================================================
// GET /api/cron?op=sync-repspace-activity - RepSpace vote stats + wall posts.
//
// Daily incremental crawl, three chunks under one time budget:
//   1. House roll calls: walks forward from a cursor through the official
//      roll call XML on clerk.house.gov (Congress.gov's house-vote endpoint is
//      the fallback, see readHouseRoll), and accumulates per member counters
//      into rs_stats. A vote by a member the roster has not seated yet is kept
//      in rs_house_held and counted once the roster seats them (see
//      HOUSE_HELD_SEED).
//   2. Senate roll calls: same, from the official senate.gov XML. Each
//      senator in the XML is matched by the LIS member id that senate.gov
//      prints, mapped to a bioguide id through the public congress-legislators
//      dataset (id.lis). State plus accent-free last name is a fallback only
//      for a senator the dataset has no LIS id for yet. A row whose LIS id
//      belongs to someone else is never matched by name, so a former senator's
//      votes cannot land on a successor with the same last name. If the
//      dataset cannot be read, the Senate crawl waits for the next run.
//      Matching by last name alone missed Sen. Ben Ray Lujan (senate.gov
//      writes "Lujan", our record "Luján"), so his page showed no attendance.
//   3. Wall posts: for the members whose wall is stalest, pulls their most
//      recently sponsored legislation from Congress.gov. Titles verbatim,
//      source_url on every row (enforced NOT NULL by the schema). Nothing
//      is ever paraphrased into a member's mouth.
//
// Cursors live in rs_state, so each run picks up where the last stopped and
// the crawl fits Vercel's 60 second function cap no matter how far behind it
// is. The cursor is saved after every roll call, so a run cut off mid-crawl
// never counts a vote twice. Manual runs can push harder:
// ?houseVotes=20&senateVotes=200&walls=40.
//
// Senate recount (2026-11-29): the Senate crawl read 6 roll calls a day and
// fell behind; on 2026-11-29 it stood at vote 102 of the session (April 23,
// 2026) while senate.gov listed 279. The Senate cursor moved to a new key
// (SENATE_CURSOR_VERSION). The first run that finds no row for that key zeroes
// the Senate vote counters once and recounts the session from vote 1 with LIS
// matching, up to SENATE_DEFAULT_VOTES a run, so every senator is counted the
// same way. Pages state the date the count runs through while it catches up.
//
// Vote positions (2026-12-12): each crawl also keeps every seated member's
// position on each roll call it counts in rs_vote_positions (the vote as the
// roll call records it, with the question, result and measure the same
// source prints, and the official roll call page). Member pages list the
// latest 10. Rows start with the first roll call crawled after this change;
// earlier roll calls are counted in rs_stats but have no stored position.
// Writing positions can never stop or repeat the count: the insert ignores
// rows it already has, and a failed insert is logged in the response
// (positionErrors) while the counters and cursor go on as before.
//
// House source (2026-12-16): the House count stood at roll call 333 (December
// 1, 2026) while the Clerk listed 364. Congress.gov took 18 to 19 seconds to
// answer for one roll call, over the 15 second limit in timedFetch, so every
// run stopped at "timeout". The crawl now reads the Clerk's own XML, which
// carries the same rows (checked on roll calls 333 and 334), and the daily cap
// is 40 roll calls so a busy week does not leave the count behind.
//
// Requires CONGRESS_API_KEY. Reached only through api/cron.js (CRON_SECRET).
// =============================================================================
import { sql, hasDb } from "../_db.js";
import { ensureSchema } from "./sync-repspace.js";

const CONGRESS_API_KEY = process.env.CONGRESS_API_KEY;
const CONGRESS = 119;
const SESSION = 2;
// The Clerk files roll calls by session year (a session can run into early
// January of the next year), so the year comes from the session, not the vote date.
const SESSION_YEAR = 1789 + 2 * (CONGRESS - 1) + SESSION - 1; // 2026
const TIME_BUDGET_MS = 40_000;
const HOUSE_DEFAULT_VOTES = 40;
const SENATE_DEFAULT_VOTES = 100;
const SENATE_MAX_VOTES = 300;
const SENATE_CURSOR_VERSION = "lis";
const LEGISLATORS_URL = "https://unitedstates.github.io/congress-legislators/legislators-current.json";
const CLERK_HEADERS = { "User-Agent": "CheckYourRepresentative.com civic education (info@checkyourrepresentative.com)" };
const SENATE_HEADERS = { "User-Agent": "CheckYourRepresentative.com civic education (info@checkyourrepresentative.com)" };

export default async function handler(req, res) {
  if (!hasDb) return res.status(500).json({ error: "no database configured" });
  if (!CONGRESS_API_KEY) return res.status(500).json({ error: "CONGRESS_API_KEY not set" });

  const startedAt = Date.now();
  const left = () => TIME_BUDGET_MS - (Date.now() - startedAt);

  try {
    await ensureSchema();
    const members = await loadMembers();

    const houseCap = cap(req.query.houseVotes, HOUSE_DEFAULT_VOTES);
    const senateCap = cap(req.query.senateVotes, SENATE_DEFAULT_VOTES, SENATE_MAX_VOTES);
    const wallCap = cap(req.query.walls, 20);

    // The Senate goes first. On 2026-12-01 two House votes used the whole
    // time budget and the Senate catch-up read nothing (processed 0, cursor
    // 200 of 279) with no reason logged. The runs of 2026-11-29 and 11-30
    // each read 100 Senate votes inside the budget, and once caught up the
    // Senate crawl costs one request (it stops at the first missing vote).
    // Each crawl now reports why it stopped. A Senate failure is held until
    // the House crawl and the walls have run, then reported as before (500).
    let senate;
    try {
      senate = await crawlSenateVotes(members, senateCap, left);
    } catch (err) {
      senate = { processed: 0, stopped: "error", error: String(err.message || err) };
    }
    const house = left() > 8000 ? await crawlHouseVotes(members, houseCap, left) : { processed: 0, stopped: "time" };
    const walls = left() > 5000 ? await crawlWalls(members, wallCap, left) : { members: 0, posts: 0 };
    const elapsedMs = Date.now() - startedAt;

    if (senate.stopped === "error") {
      return res.status(500).json({ error: "sync_repspace_activity_failed", detail: senate.error, house, walls, elapsedMs });
    }
    return res.status(200).json({ ok: true, senate, house, walls, elapsedMs });
  } catch (err) {
    return res.status(500).json({ error: "sync_repspace_activity_failed", detail: String(err.message || err) });
  }
}

function cap(v, dflt, max = 50) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(0, n)) : dflt;
}

// Accent-free, lower case: senate.gov writes "Lujan" where our record has "Luján".
function foldName(s) {
  return String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
}

// LIS member id (senate.gov's own senator id, "S409") to bioguide id, from the
// public congress-legislators dataset. Only active senators on file here are
// kept. An empty map means the dataset could not be read; the Senate crawl
// then skips the run (see crawlSenateVotes).
//
// `pending` holds the senators the dataset lists whom the roster has not
// seated yet (the roster sync runs once a day), by LIS id, or by state and
// last name when the dataset has no LIS id for them. The Senate crawl waits at
// a roll call such a senator voted in, so their first votes are not passed
// over (2026-12-02: Kevin Hern, LIS S442, is on Senate votes 280 to 282 of
// November 30 and December 1, 2026 while the roster still had him in the House).
async function loadLisMap(byId) {
  const out = new Map();
  out.pending = new Set();
  try {
    const r = await fetch(LEGISLATORS_URL, { headers: { "User-Agent": "CheckYourRepresentative/1.0 (checkyourrepresentative.com)" } });
    if (!r.ok) return out;
    for (const p of await r.json()) {
      const lis = p.id?.lis;
      const bio = p.id?.bioguide;
      if (!bio) continue;
      if (byId.get(bio)?.chamber === "senate") { if (lis) out.set(lis, bio); continue; }
      const term = (p.terms || [])[(p.terms || []).length - 1];
      if (term?.type === "sen") out.pending.add(lis || `${term.state}|${foldName(p.name?.last)}`);
    }
  } catch {}
  return out;
}

async function loadMembers() {
  const rows = await sql`
    SELECT bioguide_id, chamber, state, last_name FROM rs_members WHERE active`;
  const byId = new Map();
  const senateByStateLast = new Map();
  for (const r of rows) {
    byId.set(r.bioguide_id, r);
    if (r.chamber === "senate") {
      // Senate XML carries names, not bioguide ids. state+last name is
      // unique in the current Senate; an ambiguous key gets dropped rather
      // than guessed.
      const key = `${r.state}|${foldName(r.last_name)}`;
      senateByStateLast.set(key, senateByStateLast.has(key) ? null : r.bioguide_id);
    }
  }
  return { byId, senateByStateLast };
}

// ---- cursors ----

async function hasCursor(key) {
  const r = await sql`SELECT 1 FROM rs_state WHERE key = ${key}`;
  return r.length > 0;
}

async function getCursor(key) {
  const r = await sql`SELECT value FROM rs_state WHERE key = ${key}`;
  return r.length ? parseInt(r[0].value, 10) || 0 : 0;
}

async function setCursor(key, value) {
  await sql`
    INSERT INTO rs_state (key, value, updated_at) VALUES (${key}, ${String(value)}, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
}

// ---- house ----

// Held House votes (2026-12-03). A House roll call can carry a member the
// roster has not seated yet: the roster publishes only members on the Clerk's
// member file, which can lag a swearing-in by weeks. Those rows used to be
// dropped, and the cursor moved past them for good. Rep. Mark Tedford
// (T000493, OK-01) voted on Clerk roll calls 328 to 331 (November 30 and
// December 1, 2026) while the roster did not list him, so his page would have
// started its count at roll call 332. Such rows are now kept in
// rs_house_held, the vote as the roll call records it, and are added to the
// member's counters on the first run after the roster seats them as a House
// member. Rows for anyone never seated are dropped after 180 days.
//
// HOUSE_HELD_SEED replays the roll calls that were passed over before this
// table existed, once (the rs_state key is written after the rows are kept).
// Source: https://clerk.house.gov/evs/2026/roll328.xml to roll331.xml, and
// the sync log of 2026-12-02 (house processed 2, cursor 331, unmatchedRows 2).
const HOUSE_HELD_SEED = { key: "house_119_2_held_seed_t000493", ids: ["T000493"], rolls: [328, 329, 330, 331] };

async function ensureHeldTable() {
  await sql`
    CREATE TABLE IF NOT EXISTS rs_house_held (
      bioguide_id TEXT NOT NULL,
      roll        INT NOT NULL,
      vote_cast   TEXT,
      vote_date   DATE,
      held_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (bioguide_id, roll)
    )`;
}

async function holdVotes(rows) {
  if (!rows.length) return;
  await sql.query(
    `INSERT INTO rs_house_held (bioguide_id, roll, vote_cast, vote_date)
     SELECT * FROM unnest($1::text[], $2::int[], $3::text[], $4::date[])
     ON CONFLICT (bioguide_id, roll) DO NOTHING`,
    [rows.map(r => r.id), rows.map(r => r.roll), rows.map(r => r.voteCast), rows.map(r => r.voteDate)],
  );
}

// One time: read the seed roll calls and keep the seed members' rows. If any
// roll call cannot be read, nothing is kept and the next run tries again.
async function seedHeldVotes(left) {
  if (await hasCursor(HOUSE_HELD_SEED.key)) return 0;
  const rows = [];
  for (const roll of HOUSE_HELD_SEED.rolls) {
    if (left() <= 10000) return 0;
    const url = `https://api.congress.gov/v3/house-vote/${CONGRESS}/${SESSION}/${roll}/members?format=json&limit=450&api_key=${CONGRESS_API_KEY}`;
    const r = await timedFetch(url, {}, left);
    if (!r || !r.ok) return 0;
    const meta = JSON.parse(r.body).houseRollCallVoteMemberVotes || {};
    const voteDate = (meta.startDate || "").slice(0, 10) || null;
    for (const m of meta.results || []) {
      const id = m.bioguideID || m.bioguideId;
      if (HOUSE_HELD_SEED.ids.includes(id)) rows.push({ id, roll, voteCast: m.voteCast || "", voteDate });
    }
  }
  await holdVotes(rows);
  await setCursor(HOUSE_HELD_SEED.key, 1);
  return rows.length;
}

// Count the held rows of members the roster now seats in the House. The
// delete and the counter update are one SQL statement, so they commit or fail
// together: a vote is never counted twice and never lost. The vote_cast
// classification matches addDelta below.
async function releaseHeldVotes() {
  const rows = await sql`
    WITH released AS (
      DELETE FROM rs_house_held h USING rs_members m
      WHERE m.bioguide_id = h.bioguide_id AND m.active AND m.chamber = 'house'
      RETURNING h.bioguide_id, lower(coalesce(h.vote_cast, '')) AS v, h.vote_date
    ), classed AS (
      SELECT bioguide_id, vote_date,
        CASE WHEN v LIKE 'yea%' OR v LIKE 'aye%' OR v = 'yes' OR v LIKE 'guilty%' THEN 'yes'
             WHEN v LIKE 'nay%' OR v = 'no' OR v LIKE 'not guilty%' THEN 'no'
             WHEN v LIKE 'present%' THEN 'present'
             ELSE 'missed' END AS k
      FROM released
    ), agg AS (
      SELECT bioguide_id, count(*)::int AS total,
        count(*) FILTER (WHERE k <> 'missed')::int AS cast_n,
        count(*) FILTER (WHERE k = 'missed')::int AS missed,
        count(*) FILTER (WHERE k = 'yes')::int AS yes_n,
        count(*) FILTER (WHERE k = 'no')::int AS no_n,
        count(*) FILTER (WHERE k = 'present')::int AS present_n,
        max(vote_date) AS last_date
      FROM classed GROUP BY bioguide_id
    ), up AS (
      INSERT INTO rs_stats (bioguide_id, congress, votes_total, votes_cast, votes_missed,
                            yes_votes, no_votes, present_votes, last_vote_date)
      SELECT bioguide_id, ${CONGRESS}, total, cast_n, missed, yes_n, no_n, present_n, last_date FROM agg
      ON CONFLICT (bioguide_id) DO UPDATE SET
        congress = EXCLUDED.congress,
        votes_total = rs_stats.votes_total + EXCLUDED.votes_total,
        votes_cast = rs_stats.votes_cast + EXCLUDED.votes_cast,
        votes_missed = rs_stats.votes_missed + EXCLUDED.votes_missed,
        yes_votes = rs_stats.yes_votes + EXCLUDED.yes_votes,
        no_votes = rs_stats.no_votes + EXCLUDED.no_votes,
        present_votes = rs_stats.present_votes + EXCLUDED.present_votes,
        last_vote_date = GREATEST(COALESCE(EXCLUDED.last_vote_date, rs_stats.last_vote_date), rs_stats.last_vote_date),
        updated_at = now()
      RETURNING bioguide_id
    )
    SELECT agg.bioguide_id, agg.total FROM agg JOIN up USING (bioguide_id)`;
  await sql`DELETE FROM rs_house_held WHERE held_at < now() - interval '180 days'`;
  return { released: rows.reduce((n, r) => n + Number(r.total), 0), members: rows.map(r => r.bioguide_id) };
}

// One House roll call as { results: [{ id, voteCast }], voteDate, question,
// result, measure, source }, or { stopped } when there is nothing to count.
// The Clerk's XML is read first. Congress.gov is asked only when the Clerk
// does not answer or answers with an error status.
async function readHouseRoll(roll, left) {
  const url = `https://clerk.house.gov/evs/${SESSION_YEAR}/roll${String(roll).padStart(3, "0")}.xml`;
  let r = null;
  try { r = await timedFetch(url, { headers: CLERK_HEADERS }, left); } catch {}
  if (r && r.status === 404) return { stopped: "caught-up" };
  if (r && r.ok) return parseClerkRoll(r.body, roll);
  return readHouseRollFromCongress(roll, left);
}

// The Clerk answers a roll call that does not exist yet with a short error
// document (200, no rollcall-vote element), not a 404. A file whose roll
// call, congress or session is not the one asked for, or whose member rows do
// not add up to its own printed totals, is not counted: the cursor stays and
// the next run reads it again.
export function parseClerkRoll(xml, roll) {
  if (!xml.includes("<rollcall-vote>")) return { stopped: "caught-up" };
  if (parseInt(tag(xml, "rollcall-num"), 10) !== roll || parseInt(tag(xml, "congress"), 10) !== CONGRESS ||
      parseInt(tag(xml, "session"), 10) !== SESSION) return { stopped: "unexpected-file" };
  const results = (xml.match(/<recorded-vote>[\s\S]*?<\/recorded-vote>/g) || []).map(b => ({
    id: (b.match(/<legislator[^>]*\sname-id="([A-Z]\d{6})"/) || [])[1] || null,
    voteCast: decode(tag(b, "vote")),
  }));
  const totals = tag(xml, "totals-by-vote");
  const printed = ["yea-total", "nay-total", "present-total", "not-voting-total"]
    .reduce((n, t) => n + (parseInt(tag(totals, t), 10) || 0), 0);
  if (results.length === 0 || (totals && printed !== results.length)) return { stopped: "incomplete-file" };
  return {
    source: "clerk",
    results,
    voteDate: parseClerkDate(tag(xml, "action-date")),
    question: decode(tag(xml, "vote-question")) || null,
    result: decode(tag(xml, "vote-result")) || null,
    measure: clerkMeasure(decode(tag(xml, "legis-num"))),
  };
}

// "H R 185" to "HR 185", "H CON RES 12" to "HCONRES 12": the form Congress.gov
// uses and the earlier rows carry. "QUORUM", "JOURNAL" and the like name no
// measure.
function clerkMeasure(s) {
  const m = String(s || "").trim().match(/^((?:H|S)(?: (?:R|RES|J RES|CON RES))?) (\d+)$/);
  return m ? `${m[1].replace(/ /g, "")} ${m[2]}` : null;
}

// "2-Dec-2026" to "2026-12-02".
function parseClerkDate(s) {
  const m = String(s || "").match(/^(\d{1,2})-([A-Z][a-z]{2})-(\d{4})$/);
  const month = m ? ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"].indexOf(m[2]) + 1 : 0;
  return month ? `${m[3]}-${String(month).padStart(2, "0")}-${m[1].padStart(2, "0")}` : null;
}

async function readHouseRollFromCongress(roll, left) {
  const url = `https://api.congress.gov/v3/house-vote/${CONGRESS}/${SESSION}/${roll}/members?format=json&limit=450&api_key=${CONGRESS_API_KEY}`;
  const r = await timedFetch(url, {}, left);
  if (!r) return { stopped: "timeout" };
  if (r.status === 404) return { stopped: "caught-up" }; // no such roll call yet
  if (!r.ok) throw new Error(`congress.gov ${r.status} on house vote ${roll}`);
  const meta = JSON.parse(r.body).houseRollCallVoteMemberVotes || {};
  const results = (meta.results || []).map(m => ({ id: m.bioguideID || m.bioguideId || null, voteCast: m.voteCast || "" }));
  if (results.length === 0) return { stopped: "caught-up" };
  return {
    source: "congress",
    results,
    voteDate: (meta.startDate || "").slice(0, 10) || null,
    question: meta.voteQuestion || null,
    result: meta.result || null,
    measure: meta.legislationType && meta.legislationNumber ? `${meta.legislationType} ${meta.legislationNumber}` : null,
  };
}

async function crawlHouseVotes(members, maxVotes, left) {
  const cursorKey = `house_${CONGRESS}_${SESSION}`;
  await ensureHeldTable();
  const seeded = await seedHeldVotes(left);
  const held = await releaseHeldVotes();
  let cursor = await getCursor(cursorKey);
  let processed = 0;
  let stopped = "cap";
  let positionErrors = 0;
  const skipped = [];
  const sources = { clerk: 0, congress: 0 };

  while (processed < maxVotes) {
    if (left() <= 8000) { stopped = "time"; break; }
    const next = cursor + 1;
    const read = await readHouseRoll(next, left);
    if (read.stopped) { stopped = read.stopped; break; }
    const { results, voteDate } = read;
    sources[read.source]++;

    const deltas = new Map();
    const hold = [];
    const positions = [];
    const houseRoll = {
      chamber: "house", roll: next, voteDate,
      question: read.question,
      result: read.result,
      measure: read.measure,
      sourceUrl: `https://clerk.house.gov/Votes/${SESSION_YEAR}${next}`,
    };
    for (const m of results) {
      // Both sources carry the bioguide id; fall back to nothing rather
      // than a name guess, House last names collide too often.
      const id = m.id;
      if (!id) { skipped.push(next); continue; }
      // Not seated in the House on the roster yet: keep the vote for later
      // (see HOUSE_HELD_SEED above) instead of dropping it.
      if (members.byId.get(id)?.chamber !== "house") {
        skipped.push(next);
        hold.push({ id, roll: next, voteCast: m.voteCast || "", voteDate });
        continue;
      }
      addDelta(deltas, id, m.voteCast, voteDate);
      positions.push({ ...houseRoll, id, voteCast: m.voteCast || "" });
    }
    positionErrors += await keepPositions(positions);
    await applyDeltas(deltas);
    await holdVotes(hold);
    cursor = next;
    await setCursor(cursorKey, cursor);
    processed++;
  }

  return { processed, cursor, stopped, sources, positionErrors, unmatchedRows: skipped.length, heldSeeded: seeded, heldReleased: held.released, heldMembers: held.members };
}

// ---- senate ----

async function crawlSenateVotes(members, maxVotes, left) {
  const cursorKey = `senate_${CONGRESS}_${SESSION}_${SENATE_CURSOR_VERSION}`;
  // Without the LIS map a row could only be matched by name, and a name cannot
  // tell a senator from a predecessor with the same last name in the same
  // state. Skip this run instead: nothing is zeroed and the cursor stays put,
  // so the next run reads the same votes with the map.
  const lisMap = await loadLisMap(members.byId);
  if (lisMap.size === 0) {
    return { processed: 0, cursor: await getCursor(cursorKey), recount: false, lisIds: 0, skipped: "congress-legislators LIS ids unavailable" };
  }
  const hasLisId = new Set(lisMap.values());
  const recount = !(await hasCursor(cursorKey));
  if (recount) {
    // One time: zero the Senate counters and recount the session from vote 1.
    // The cursor row is written in the same step, so this never repeats.
    await sql`
      UPDATE rs_stats SET votes_total = 0, votes_cast = 0, votes_missed = 0,
        yes_votes = 0, no_votes = 0, present_votes = 0, last_vote_date = NULL, updated_at = now()
      WHERE bioguide_id IN (SELECT bioguide_id FROM rs_members WHERE chamber = 'senate')`;
    await setCursor(cursorKey, 0);
  }
  let cursor = await getCursor(cursorKey);
  let processed = 0;
  let unmatched = 0;
  let byLis = 0;
  let byName = 0;
  let stopped = "cap";
  let positionErrors = 0;

  while (processed < maxVotes) {
    if (left() <= 8000) { stopped = "time"; break; }
    const next = cursor + 1;
    const padded = String(next).padStart(5, "0");
    const url = `https://www.senate.gov/legislative/LIS/roll_call_votes/vote${CONGRESS}${SESSION}/vote_${CONGRESS}_${SESSION}_${padded}.xml`;
    const r = await timedFetch(url, { headers: SENATE_HEADERS }, left);
    if (!r) { stopped = "timeout"; break; }
    if (r.status === 404) { stopped = "caught-up"; break; }
    if (!r.ok) throw new Error(`senate.gov ${r.status} on vote ${next}`);
    const xml = r.body;
    const blocks = xml.match(/<member>[\s\S]*?<\/member>/g) || [];
    // senate.gov answers a roll call that does not exist yet with its "roll
    // call vote not available" page (200, no member rows), not a 404.
    if (blocks.length === 0) { stopped = "caught-up"; break; }

    // A senator on this roll call is not on the roster yet: wait for the
    // roster sync rather than count the vote without them.
    if (lisMap.pending.size && blocks.some(b => lisMap.pending.has(tag(b, "lis_member_id")) ||
        lisMap.pending.has(`${tag(b, "state")}|${foldName(decode(tag(b, "last_name")))}`))) {
      stopped = "roster-behind";
      break;
    }

    const deltas = new Map();
    const positions = [];
    const voteDate = parseSenateDate(tag(xml, "vote_date"));
    const senateRoll = {
      chamber: "senate", roll: next, voteDate,
      question: decode(tag(xml, "question")) || decode(tag(xml, "vote_question_text")) || null,
      result: decode(tag(xml, "vote_result")) || null,
      measure: decode(tag(xml, "document_name")) || null,
      sourceUrl: url.replace(/\.xml$/, ".htm"),
    };
    for (const b of blocks) {
      // A senator who has left the Senate is not active here and stays
      // unmatched: their votes are not credited to anyone else. The name
      // fallback applies only to a senator with no LIS id in the dataset; if
      // the senator found by name has one, this row's different LIS id means
      // the row is another person.
      let id = lisMap.get(tag(b, "lis_member_id")) || null;
      if (id) byLis++;
      else {
        const named = members.senateByStateLast.get(`${tag(b, "state")}|${foldName(decode(tag(b, "last_name")))}`) || null;
        if (named && !hasLisId.has(named)) { id = named; byName++; }
      }
      if (!id) { unmatched++; continue; }
      addDelta(deltas, id, tag(b, "vote_cast"), voteDate);
      positions.push({ ...senateRoll, id, voteCast: decode(tag(b, "vote_cast")) });
    }
    positionErrors += await keepPositions(positions);
    await applyDeltas(deltas);
    cursor = next;
    await setCursor(cursorKey, cursor);
    processed++;
  }

  return { processed, cursor, stopped, positionErrors, recount, lisIds: lisMap.size, matchedByLis: byLis, matchedByName: byName, unmatchedRows: unmatched };
}

// A fetch that cannot finish inside the time left, headers or body, returns
// null instead of running into the 60 second function cap; the caller stops
// that crawl and the cursor stays on the last vote fully counted. The body is
// read here, under the same timeout, and returned as text.
async function timedFetch(url, opts, left) {
  const ms = Math.max(1000, Math.min(15000, left() - 5000));
  try {
    const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(ms) });
    return { ok: r.ok, status: r.status, body: await r.text() };
  } catch (err) {
    if (err && (err.name === "TimeoutError" || err.name === "AbortError")) return null;
    throw err;
  }
}

// senate.gov dates look like "January 3, 2026, 12:00 PM"; keep just the date.
function parseSenateDate(s) {
  const d = new Date((s || "").split(",").slice(0, 2).join(","));
  return isNaN(d) ? null : d.toISOString().slice(0, 10);
}

// ---- shared counter logic ----

function addDelta(deltas, id, voteCast, voteDate) {
  const d = deltas.get(id) || { total: 0, cast: 0, missed: 0, yes: 0, no: 0, present: 0, date: voteDate };
  d.total++;
  const s = (voteCast || "").toLowerCase();
  if (s.startsWith("yea") || s.startsWith("aye") || s === "yes" || s.startsWith("guilty")) { d.cast++; d.yes++; }
  else if (s.startsWith("nay") || s === "no" || s.startsWith("not guilty")) { d.cast++; d.no++; }
  else if (s.startsWith("present")) { d.cast++; d.present++; }
  else d.missed++;
  if (voteDate) d.date = voteDate;
  deltas.set(id, d);
}

// ---- vote positions (see the header note of 2026-12-12) ----

let positionsTableReady = false;

async function ensurePositionsTable() {
  if (positionsTableReady) return;
  await sql`
    CREATE TABLE IF NOT EXISTS rs_vote_positions (
      bioguide_id TEXT NOT NULL,
      chamber     TEXT NOT NULL,
      congress    INT NOT NULL,
      session     INT NOT NULL,
      roll        INT NOT NULL,
      vote_date   DATE,
      vote_cast   TEXT,
      question    TEXT,
      result      TEXT,
      measure     TEXT,
      source_url  TEXT NOT NULL,
      kept_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (bioguide_id, chamber, congress, session, roll)
    )`;
  await sql`CREATE INDEX IF NOT EXISTS rs_vote_positions_member_idx
            ON rs_vote_positions (bioguide_id, vote_date DESC, roll DESC)`;
  positionsTableReady = true;
}

// Returns 0 when the rows are kept (or were already there), 1 on failure.
// Never throws: positions are a list for readers, the counters are the record.
async function keepPositions(rows) {
  if (!rows.length) return 0;
  try {
    await ensurePositionsTable();
    await sql.query(
      `INSERT INTO rs_vote_positions (bioguide_id, chamber, congress, session, roll, vote_date,
                                      vote_cast, question, result, measure, source_url)
       SELECT u.id, u.chamber, $1::int, $2::int, u.roll, u.vote_date, u.vote_cast, u.question, u.result, u.measure, u.source_url
       FROM unnest($3::text[], $4::text[], $5::int[], $6::date[], $7::text[], $8::text[], $9::text[], $10::text[], $11::text[])
            AS u(id, chamber, roll, vote_date, vote_cast, question, result, measure, source_url)
       ON CONFLICT (bioguide_id, chamber, congress, session, roll) DO NOTHING`,
      [CONGRESS, SESSION,
        rows.map(r => r.id), rows.map(r => r.chamber), rows.map(r => r.roll), rows.map(r => r.voteDate),
        rows.map(r => r.voteCast), rows.map(r => r.question), rows.map(r => r.result),
        rows.map(r => r.measure), rows.map(r => r.sourceUrl)],
    );
    return 0;
  } catch (err) {
    console.error("rs_vote_positions insert failed:", err);
    return 1;
  }
}

async function applyDeltas(deltas) {
  const rows = [...deltas.entries()];
  for (let i = 0; i < rows.length; i += 100) {
    const batch = rows.slice(i, i + 100);
    const params = [];
    const tuples = batch.map(([id, d]) => {
      params.push(id, CONGRESS, d.total, d.cast, d.missed, d.yes, d.no, d.present, d.date);
      const base = params.length - 9;
      return `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8},$${base + 9})`;
    });
    // EXCLUDED carries this run's deltas; the conflict arm accumulates them
    // onto the standing counters.
    await sql.query(
      `INSERT INTO rs_stats (bioguide_id, congress, votes_total, votes_cast, votes_missed,
                             yes_votes, no_votes, present_votes, last_vote_date)
       VALUES ${tuples.join(",")}
       ON CONFLICT (bioguide_id) DO UPDATE SET
         congress = EXCLUDED.congress,
         votes_total = rs_stats.votes_total + EXCLUDED.votes_total,
         votes_cast = rs_stats.votes_cast + EXCLUDED.votes_cast,
         votes_missed = rs_stats.votes_missed + EXCLUDED.votes_missed,
         yes_votes = rs_stats.yes_votes + EXCLUDED.yes_votes,
         no_votes = rs_stats.no_votes + EXCLUDED.no_votes,
         present_votes = rs_stats.present_votes + EXCLUDED.present_votes,
         last_vote_date = GREATEST(COALESCE(EXCLUDED.last_vote_date, rs_stats.last_vote_date), rs_stats.last_vote_date),
         updated_at = now()`,
      params,
    );
  }
}

// ---- wall posts ----

const BILL_SLUGS = {
  HR: "house-bill", S: "senate-bill", HRES: "house-resolution", SRES: "senate-resolution",
  HJRES: "house-joint-resolution", SJRES: "senate-joint-resolution",
  HCONRES: "house-concurrent-resolution", SCONRES: "senate-concurrent-resolution",
};

function ordinal(n) {
  const rem = n % 100;
  if (rem >= 11 && rem <= 13) return `${n}th`;
  return `${n}${["th", "st", "nd", "rd"][Math.min(n % 10, 4)] || "th"}`;
}

async function crawlWalls(members, maxMembers, left) {
  const stale = await sql`
    SELECT bioguide_id FROM rs_members WHERE active
    ORDER BY wall_synced_at ASC NULLS FIRST, bioguide_id ASC LIMIT ${maxMembers}`;

  let posts = 0;
  let done = 0;
  for (const { bioguide_id } of stale) {
    if (left() < 6000) break;
    const url = `https://api.congress.gov/v3/member/${bioguide_id}/sponsored-legislation?format=json&limit=6&api_key=${CONGRESS_API_KEY}`;
    const r = await timedFetch(url, {}, left);
    if (!r) break; // too slow today; this member stays first in line
    if (!r.ok) {
      // A member with no sponsored legislation record is fine; only stop on
      // hard failures so one bad id cannot wedge the crawl forever.
      if (r.status !== 404) throw new Error(`congress.gov ${r.status} on member ${bioguide_id}`);
    } else {
      const data = JSON.parse(r.body);
      for (const bill of data.sponsoredLegislation || []) {
        const slug = BILL_SLUGS[(bill.type || "").replace(/\./g, "").toUpperCase()];
        if (!slug || !bill.number || !bill.congress || !bill.title) continue;
        const sourceUrl = `https://www.congress.gov/bill/${ordinal(bill.congress)}-congress/${slug}/${bill.number}`;
        await sql`
          INSERT INTO rs_wall_posts (bioguide_id, posted_at, kind, title, body, source_url)
          VALUES (${bioguide_id}, ${bill.introducedDate || null}, 'sponsored-bill',
                  ${`Introduced ${bill.type} ${bill.number}`}, ${bill.title}, ${sourceUrl})
          ON CONFLICT (bioguide_id, kind, source_url) DO UPDATE SET
            title = EXCLUDED.title, body = EXCLUDED.body, posted_at = EXCLUDED.posted_at`;
        posts++;
      }
    }
    await sql`UPDATE rs_members SET wall_synced_at = now() WHERE bioguide_id = ${bioguide_id}`;
    done++;
  }
  return { members: done, posts };
}

// ---- xml helpers (same shapes rollcall.js parses) ----
function tag(src, name) {
  const m = src.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
  return m ? m[1].trim() : "";
}
function decode(s) {
  return (s || "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'");
}
