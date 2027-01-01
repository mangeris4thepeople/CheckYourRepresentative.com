// =============================================================================
// api/_seo/pages.js - data loading and HTML for the server-rendered public
// pages: the Congress directory, state delegations, member profiles, the
// bills index, and individual bill pages.
//
// Accuracy rules for everything printed here:
//   - Every number comes straight from a table the app already shows, and
//     is labeled with what it covers (session, cycle, "through" date).
//   - Nothing is inferred about a member. No grades, no scores, no
//     characterizations. The record and its source link, nothing else.
//   - Bill status always comes from the bills table (Congress.gov, synced
//     daily), never from a cached summary, which can be older.
//   - Bill pages print no AI-written text. What a bill does comes from the
//     official Congressional Research Service summary on Congress.gov,
//     fetched when the page renders, with its version, date and source link.
//
// House style: no em dashes or en dashes anywhere.
// =============================================================================
import { sql } from "../_db.js";
import { page } from "./layout.js";
import { sameMember } from "../_fec_crosswalk.js";
import {
  ORIGIN, SITE, STATES, esc, clean, clip, fitTitle, fitSentences, DESC_MAX, kebab, money, num, pct, fmtDate, isoDate, isoDateTime, yearOf,
  memberPath, memberSlug, memberTag, statePath, stateSlug, billPath, partyLetter, honorific,
  roleLine, seatLabel, billLabel, billKind, congressGovBillUrl, ordinal,
} from "./util.js";

const SESSION_LABEL = "2026 session of the 119th Congress";

// ---------- small render helpers ----------

function tag(m) { const p = partyLetter(m.party); return `<span class="tag ${p}">${esc(memberTag(m))}</span>`; }

function memberCard(m) {
  const att = pct(m.votes_cast, m.votes_total);
  const bits = [seatLabel(m), m.first_term_start ? `First took office ${yearOf(m.first_term_start)}` : null,
    att != null ? `${att}% of votes cast` : null].filter(Boolean);
  return `<a class="mcard" href="${memberPath(m)}">
<img src="${esc(m.photo_url || "/icons/mark-96.png")}" alt="${esc(m.full_name)}" width="54" height="66" loading="lazy">
<span><b>${esc(m.full_name)} ${tag(m)}</b><span>${esc(bits.join(" · "))}</span></span></a>`;
}

function possessive(name) { return /s$/i.test(name) ? `${name}'` : `${name}'s`; }

// "a U.S. Senator for Colorado" (one of two) but "the U.S. Representative for
// Colorado's 4th Congressional District" (the only one).
function roleWithArticle(m) { return `${m.chamber === "senate" ? "a" : "the"} ${roleLine(m)}`; }

function partyNoun(p) { return /^ind/i.test(p || "") ? `an ${p}` : `a ${p}`; }

function partyOrg(p) {
  if (/^dem/i.test(p || "")) return "Democratic Party";
  if (/^rep/i.test(p || "")) return "Republican Party";
  return null;
}

function byLastName(a, b) {
  return String(a.last_name || "").localeCompare(String(b.last_name || "")) ||
    String(a.first_name || "").localeCompare(String(b.first_name || ""));
}

function districtOrder(a, b) {
  return String(a.district || "").localeCompare(String(b.district || ""), "en", { numeric: true });
}

function cta(title, text, primaryHref, primaryLabel, secondHref, secondLabel) {
  return `<div class="cta"><div><strong>${esc(title)}</strong><p>${esc(text)}</p></div>
<div class="hero-actions" style="margin:0"><a class="btn btn-primary" href="${primaryHref}">${esc(primaryLabel)} <span aria-hidden="true">→</span></a>${
    secondHref ? `<a class="btn btn-ghost" href="${secondHref}">${esc(secondLabel)}</a>` : ""}</div></div>`;
}

// =============================================================================
// /congress - the full directory
// =============================================================================
export async function congressIndex() {
  const members = await sql`
    SELECT bioguide_id, full_name, first_name, last_name, chamber, state, district, party
    FROM rs_members WHERE active`;
  if (!members.length) return null;

  const senators = members.filter((m) => m.chamber === "senate").length;
  const house = members.length - senators;
  const byState = {};
  for (const m of members) (byState[m.state] ||= []).push(m);
  const codes = Object.keys(byState).filter((c) => STATES[c])
    .sort((a, b) => STATES[a].localeCompare(STATES[b]));

  const stateChips = codes.map((c) =>
    `<a href="${statePath(c)}">${esc(STATES[c])} <span class="meta">(${byState[c].length})</span></a>`).join("");

  const az = [...members].sort(byLastName).map((m) =>
    `<li><a href="${memberPath(m)}">${esc(m.last_name)}, ${esc(m.first_name)}</a> <span class="meta">${esc(memberTag(m))}</span></li>`).join("");

  const title = fitTitle(`All ${members.length} Members of Congress: Senators and Representatives`, `Find Your Member of Congress`);
  const description = fitSentences([
    `Every current member of Congress: ${senators} senators and ${house} House members.`,
    "Attendance, campaign money, donors and sponsored bills from public records.",
  ]);

  return page({
    title, description, path: "/congress", active: "congress",
    crumbs: [["Home", "/"], ["Congress", "/congress"]],
    schema: [{
      "@context": "https://schema.org", "@type": "CollectionPage",
      name: "Members of the United States Congress", url: `${ORIGIN}/congress`, description,
      isPartOf: { "@type": "WebSite", name: SITE, url: ORIGIN },
    }],
    hero: `<p class="kicker">119th Congress</p>
<h1>Find your member of Congress</h1>
<p class="lede">${num(members.length)} sitting members: ${senators} senators and ${house} House members, including delegates. Pick a state or a name to see attendance, campaign money, donors, committees and sponsored bills. Every figure links to its public source.</p>
<div class="hero-actions"><a class="btn btn-gold" href="/">Look up my district by address</a><a class="btn btn-light" href="/bills">Bills in Congress</a></div>`,
    body: `<section class="card"><h2>Browse by state</h2><p class="sub">${codes.length} states and territories send members to Congress.</p><div class="chips">${stateChips}</div></section>
<section class="card"><h2>Every member, A to Z</h2><p class="sub">Listed by last name with party and seat.</p><ul class="az">${az}</ul></section>
${cta("Do not know your district?", "Enter your address in the tool and it finds your representative and both senators.", "/", "Find my representative", "/how-it-works", "How it works")}`,
  });
}

// =============================================================================
// /congress/:state - one delegation
// =============================================================================
// Delegate and Resident Commissioner seats. Every sentence below is taken
// from the House Rules and Manual for the 119th Congress (Rule III, clause 3,
// sections 675 and 676, and Rule XVIII, clause 6(h), section 985), published
// by the Government Publishing Office. The Puerto Rico line states only the
// four-year term under the 1917 Act (48 U.S.C. 891); an earlier law first
// provided for a Resident Commissioner, so the page does not say the 1917
// Act established the office.
const HOUSE_MANUAL_RULE_III = "https://www.govinfo.gov/content/pkg/HMAN-119/pdf/HMAN-119-pg404.pdf";
const HOUSE_MANUAL_RULE_XVIII = "https://www.govinfo.gov/content/pkg/HMAN-119/pdf/HMAN-119-pg825.pdf";
const SEAT_OFFICE = {
  DC: "The office of Delegate from the District of Columbia was established by Public Law 91-405.",
  GU: "The office of Delegate from Guam was established by Public Law 92-271.",
  VI: "The office of Delegate from the Virgin Islands was established by Public Law 92-271.",
  AS: "The office of Delegate from American Samoa was established by Public Law 95-556 and was first filled by the general federal election of 1980.",
  MP: "The office of Delegate from the Commonwealth of the Northern Mariana Islands was established by Public Law 110-229.",
  PR: "The Resident Commissioner from Puerto Rico serves a four-year term under the Act of March 2, 1917 (48 U.S.C. 891).",
};

function seatRulesSection(code) {
  const office = SEAT_OFFICE[code];
  if (!office) return "";
  const pr = code === "PR";
  const role = pr ? "Resident Commissioner" : "Delegate";
  const floor = pr
    ? "The privileges of the floor with the right to debate were extended to Resident Commissioners in the 60th Congress."
    : "On the House floor a Delegate may debate and may make any motion that a Member may make except the motion to reconsider, but the law forbids a Delegate to vote in the House. A Delegate's rights in parliamentary matters are not limited to legislation affecting the Delegate's own territory.";
  return `<section class="card"><h2>How the ${role} seat works</h2>
<div class="prose"><p>${esc(office)}</p>
<p>Under House Rule III, each Delegate and the Resident Commissioner is elected to serve on standing committees in the same manner as Members and has the same powers and privileges in those committees as the other members of the committee.</p>
<p>${esc(floor)} Delegates and the Resident Commissioner are sworn in at the organization of the House, but the Clerk does not put them on the roll. They may not sign a discharge petition, because the majority of the House it requires is counted as 218 Members, not including Delegates or the Resident Commissioner.</p>
<p>In the Committee of the Whole House on the state of the Union, Rule III gives each Delegate and the Resident Commissioner the same powers and privileges as Members of the House. Under Rule XVIII, clause 6(h), whenever a recorded vote there is decided by a margin within which the votes of the Delegates and the Resident Commissioner were decisive, the Committee of the Whole rises and the Speaker puts the question to the House again.</p></div>
<p class="src">Sources: House Rules and Manual, 119th Congress, <a href="${HOUSE_MANUAL_RULE_III}" rel="noopener">Rule III, clause 3</a> and <a href="${HOUSE_MANUAL_RULE_XVIII}" rel="noopener">Rule XVIII, clause 6(h)</a> (Government Publishing Office).</p></section>`;
}

// House seats per state from the 2020 Census apportionment, U.S. Census
// Bureau Table 1 "Apportionment Population and Number of Representatives by
// State: 2020 Census" (435 in total). In force for the 2022 to 2030 elections.
const CENSUS_APPORTIONMENT_URL = "https://www.census.gov/data/tables/2020/dec/2020-apportionment-data.html";
const CONSTITUTION_ART1_SEC3_URL = "https://constitution.congress.gov/browse/article-1/section-3/";
export const HOUSE_SEATS_2020 = {
  AL: 7, AK: 1, AZ: 9, AR: 4, CA: 52, CO: 8, CT: 5, DE: 1, FL: 28, GA: 14,
  HI: 2, ID: 2, IL: 17, IN: 9, IA: 4, KS: 4, KY: 6, LA: 6, ME: 2, MD: 8,
  MA: 9, MI: 13, MN: 8, MS: 4, MO: 8, MT: 2, NE: 3, NV: 4, NH: 2, NJ: 12,
  NM: 3, NY: 26, NC: 14, ND: 1, OH: 15, OK: 5, OR: 6, PA: 17, RI: 2, SC: 7,
  SD: 1, TN: 9, TX: 38, UT: 4, VT: 1, VA: 11, WA: 10, WV: 2, WI: 8, WY: 1,
};

function listNames(ms) {
  const n = ms.map((m) => m.full_name);
  if (n.length <= 1) return n.join("");
  return `${n.slice(0, -1).join(", ")} and ${n[n.length - 1]}`;
}

// The questions people search about a state's delegation, answered from the
// Constitution, the Census apportionment table and the members listed on the
// page. States only; territories and DC have their own seat section.
export function stateFaq(code, name, sens, reps) {
  const seats = HOUSE_SEATS_2020[code];
  if (!seats) return [];
  const faq = [];
  // "Who are <State>'s senators and representatives": names straight from the
  // members listed on the page (Senate.gov roll and Clerk member list).
  const repNames = reps.map((m) => {
    const seat = seatLabel(m);
    if (seat === "At-Large District" || seats === 1) return `${m.full_name} (at large)`;
    return /District$/.test(seat) ? `${m.full_name} (${seat})` : m.full_name;
  });
  const listAll = (n) => n.length <= 1 ? n.join("") : `${n.slice(0, -1).join(", ")} and ${n[n.length - 1]}`;
  const whoBits = [];
  if (sens.length === 2) whoBits.push(`${possessive(name)} U.S. senators are ${listNames(sens)}.`);
  else if (sens.length) whoBits.push(`On the current Senate roll, ${possessive(name)} U.S. senator is ${listNames(sens)}.`);
  if (reps.length === 1) whoBits.push(`${possessive(name)} member of the U.S. House of Representatives is ${repNames[0]}.`);
  else if (reps.length) whoBits.push(`${possessive(name)} members of the U.S. House of Representatives are ${listAll(repNames)}.`);
  if (whoBits.length) faq.push([`Who are ${possessive(name)} senators and representatives?`, whoBits.join(" ")]);
  faq.push([`How many U.S. senators does ${name} have?`,
    `${name} has two seats in the U.S. Senate, as every state does under Article I, Section 3 of the Constitution.` +
    (sens.length === 2 ? ` They are ${listNames(sens)}.` : sens.length ? ` On the current Senate roll: ${listNames(sens)}.` : "")]);
  faq.push([`How many representatives does ${name} have in the U.S. House?`,
    `${name} has ${seats} ${seats === 1 ? "seat" : "seats"} in the U.S. House of Representatives under the apportionment based on the 2020 Census.` +
    (seats === 1 ? ` The seat represents the whole state (at large).` : "") +
    ` This page lists ${reps.length} House ${reps.length === 1 ? "member" : "members"} from the Clerk of the House member list.`]);
  const listed = sens.length + reps.length;
  faq.push([`How many members of Congress does ${name} have?`,
    `${name} has ${seats + 2} seats in Congress: two in the Senate and ${seats} in the House of Representatives.` +
    (listed !== seats + 2 ? ` This page lists ${listed} current ${listed === 1 ? "member" : "members"}.` : "")]);
  return faq;
}

export async function statePage(code) {
  const name = STATES[code];
  if (!name) return null;
  const members = await sql`
    SELECT m.bioguide_id, m.full_name, m.first_name, m.last_name, m.chamber, m.state, m.district,
           m.party, m.first_term_start, m.photo_url, s.votes_total, s.votes_cast
    FROM rs_members m LEFT JOIN rs_stats s ON s.bioguide_id = m.bioguide_id
    WHERE m.active AND m.state = ${code}`;
  if (!members.length) return null;

  const sens = members.filter((m) => m.chamber === "senate").sort(byLastName);
  const reps = members.filter((m) => m.chamber !== "senate").sort(districtOrder);
  const isState = sens.length > 0;

  const parts = [];
  if (sens.length) parts.push(`${sens.length} ${sens.length === 1 ? "senator" : "senators"}`);
  if (reps.length) parts.push(`${reps.length} House ${reps.length === 1 ? "member" : "members"}`);
  const title = isState
    ? fitTitle(`${name} Members of Congress: Senators and Representatives`, `${name} Senators and Representatives`, `${name} Members of Congress`)
    : fitTitle(`${name} Members of Congress: House Member`, `${name} Member of Congress`);
  const description = fitSentences([
    `${possessive(name)} delegation in the 119th Congress: ${parts.join(" and ")}.`,
    "Attendance, campaign money and donors from public records.",
    `Members: ${members.slice().sort(byLastName).slice(0, 6).map((m) => m.full_name).join(", ")}${members.length > 6 ? " and more" : ""}.`,
  ]);

  const path = statePath(code);
  const faq = isState ? stateFaq(code, name, sens, reps) : [];
  const faqSection = faq.length ? `<section class="card"><h2>Questions people ask about ${esc(possessive(name))} delegation</h2>
<dl class="faq">${faq.map(([q, a]) => `<dt>${esc(q)}</dt><dd>${esc(a)}</dd>`).join("")}</dl>
<p class="src">Sources: <a href="${CONSTITUTION_ART1_SEC3_URL}" rel="noopener">U.S. Constitution, Article I, Section 3</a> (Congress.gov); <a href="${CENSUS_APPORTIONMENT_URL}" rel="noopener">2020 Census apportionment results, Table 1</a> (U.S. Census Bureau); <a href="https://clerk.house.gov/Members" rel="noopener">Clerk of the House member list</a>.</p></section>` : "";
  const schema = [{
    "@context": "https://schema.org", "@type": "ItemList",
    name: `${name} members of Congress`, numberOfItems: members.length,
    itemListElement: [...sens, ...reps].map((m, i) => ({
      "@type": "ListItem", position: i + 1, name: m.full_name, url: ORIGIN + memberPath(m),
    })),
  }];
  if (faq.length) {
    schema.push({
      "@context": "https://schema.org", "@type": "FAQPage",
      mainEntity: faq.map(([q, a]) => ({
        "@type": "Question", name: q, acceptedAnswer: { "@type": "Answer", text: a },
      })),
    });
  }
  return page({
    title, description, path, active: "congress",
    crumbs: [["Home", "/"], ["Congress", "/congress"], [name, path]],
    schema,
    hero: `<p class="kicker">119th Congress</p>
<h1>${isState ? `${esc(name)} Senators and Representatives in Congress` : `${esc(name)} in Congress`}</h1>
<p class="lede">${esc(possessive(name))} delegation: ${esc(parts.join(" and "))}. Open any member for attendance, campaign money, donors, committees and sponsored bills.</p>
<div class="hero-actions"><a class="btn btn-gold" href="/">Find my district by address</a><a class="btn btn-light" href="/congress">All states</a></div>`,
    body: `${sens.length ? `<section class="card"><h2>U.S. Senators for ${esc(name)}</h2><p class="sub">Senators represent the whole state.</p><div class="grid g2">${sens.map(memberCard).join("")}</div></section>` : ""}
${reps.length ? `<section class="card"><h2>${isState ? `U.S. Representatives for ${esc(name)}` : `${esc(name)} in the U.S. House`}</h2><p class="sub">${isState ? "One member per congressional district." : "Territories and the District of Columbia send one non-voting member to the House."}</p><div class="grid g2">${reps.map(memberCard).join("")}</div></section>` : ""}
${isState ? "" : seatRulesSection(code)}
${faqSection}
<p class="note">Attendance shows roll call votes on file here for the ${SESSION_LABEL}. Sources: Congress.gov, the Clerk of the House and Senate.gov.</p>
${cta(`Live in ${name}?`, "Enter your address to confirm your district, then put your own position on the bills your members are voting on.", "/", "Find my representative", "/vote", "Vote on bills")}`,
  });
}

// =============================================================================
// /rep/:slug - one member
// =============================================================================
export async function loadMember(bioguide) {
  const rows = await sql`
    SELECT bioguide_id, full_name, first_name, last_name, chamber, state, district, party,
           first_term_start, term_start, term_end, phone, website, contact_form, photo_url, synced_at
    FROM rs_members WHERE bioguide_id = ${bioguide} AND active`;
  return rows[0] || null;
}

export async function memberPage(m) {
  const bio = m.bioguide_id;
  const safe = (p) => p.catch(() => []);
  const financeQ = m.chamber === "senate"
    ? sql`SELECT s.fec_candidate_id, t.cycle, t.receipts, t.disbursements, t.individual_contributions,
                 t.pac_contributions, t.cash_on_hand_end
          FROM senators s JOIN senator_finance_totals t ON t.fec_candidate_id = s.fec_candidate_id
          WHERE s.bioguide_id = ${bio} ORDER BY t.cycle DESC LIMIT 4`
    : sql`SELECT r.fec_candidate_id, t.cycle, t.receipts, t.disbursements, t.individual_contributions,
                 t.pac_contributions, t.cash_on_hand_end
          FROM representatives r JOIN rep_fec_totals t ON t.fec_candidate_id = r.fec_candidate_id
          WHERE r.district = ${m.district || ""} ORDER BY t.cycle DESC LIMIT 4`;

  // House campaign money is stored by district (representatives.district),
  // and that table is refreshed weekly, so after a seat changes hands it can
  // still name the previous member. 2026-12-03: /rep/mark-tedford-t000493
  // (OK-01, seated November 30, 2026) showed FEC H8OK01157, the House
  // committee of Kevin Hern, who left OK-01 for the Senate; Tedford's own FEC
  // id is H6OK01235 (congress-legislators id.fec, and FEC candidate search).
  // The money and donor sections show only when the district row names this
  // member; otherwise the page shows no campaign money until the syncs catch
  // up, rather than another person's.
  const seatQ = m.chamber === "senate"
    ? Promise.resolve([])
    : sql`SELECT name FROM representatives WHERE district = ${m.district || ""}`;

  const [statsRows, totalsRaw, donorsRaw, committees, bills, delegation, seatRows, positions] = await Promise.all([
    safe(sql`SELECT congress, votes_total, votes_cast, votes_missed, yes_votes, no_votes, present_votes,
                    last_vote_date, sponsored_total, updated_at
             FROM rs_stats WHERE bioguide_id = ${bio}`),
    safe(financeQ),
    safe(sql`SELECT cycle, bucket_type, bucket_label, total_amount, donor_count, source_url
             FROM rs_top_donors
             WHERE bioguide_id = ${bio}
               AND cycle = (SELECT max(cycle) FROM rs_top_donors WHERE bioguide_id = ${bio})
             ORDER BY total_amount DESC`),
    safe(sql`SELECT committee_name, subcommittee, role, rank FROM rs_committees
             WHERE bioguide_id = ${bio} ORDER BY committee_name, rank NULLS LAST`),
    safe(sql`SELECT posted_at, title, body, source_url FROM rs_wall_posts
             WHERE bioguide_id = ${bio} AND kind = 'sponsored-bill'
             ORDER BY posted_at DESC NULLS LAST LIMIT 6`),
    safe(sql`SELECT m.bioguide_id, m.full_name, m.first_name, m.last_name, m.chamber, m.state,
                    m.district, m.party, m.first_term_start, m.photo_url, s.votes_total, s.votes_cast
             FROM rs_members m LEFT JOIN rs_stats s ON s.bioguide_id = m.bioguide_id
             WHERE m.active AND m.state = ${m.state} AND m.bioguide_id <> ${bio}`),
    safe(seatQ),
    // Latest positions kept by the vote sync (rs_vote_positions, from
    // 2026-12-12 on). The table appears on the first sync run after that
    // change; until then this query fails and the section is left out.
    safe(sql`SELECT roll, vote_date, vote_cast, question, result, measure, source_url
             FROM rs_vote_positions
             WHERE bioguide_id = ${bio} AND chamber = ${m.chamber === "senate" ? "senate" : "house"}
             ORDER BY vote_date DESC NULLS LAST, roll DESC LIMIT 10`),
  ]);
  const seatHolder = seatRows[0]?.name;
  const moneyIsTheirs = m.chamber === "senate" || !seatHolder || sameMember(seatHolder, m.last_name);
  const totals = moneyIsTheirs ? totalsRaw : [];
  const donors = moneyIsTheirs ? donorsRaw : [];

  const stats = statsRows[0] && Number(statsRows[0].votes_total) > 0 ? statsRows[0] : null;
  const name = m.full_name;
  const stName = STATES[m.state] || m.state;
  const role = roleLine(m);
  const hon = honorific(m);
  const tagText = memberTag(m);
  const path = memberPath(m);
  const att = stats ? pct(stats.votes_cast, stats.votes_total) : null;
  const latest = totals[0] || null;
  // The FEC row can exist with amounts not yet filed. Unknown is not $0.
  const hasReceipts = !!latest && latest.receipts != null;
  const moneyCell = (v) => money(v) || "Not reported";
  const fecId = latest?.fec_candidate_id || null;
  const fecUrl = fecId ? `https://www.fec.gov/data/candidate/${encodeURIComponent(fecId)}/` : "https://www.fec.gov/data/";
  const bioguideUrl = `https://bioguide.congress.gov/search/bio/${bio}`;
  const congressUrl = `https://www.congress.gov/member/${kebab(name)}/${bio}`;

  // ---- committees: group subcommittees under their parent ----
  const commMap = new Map();
  for (const c of committees) {
    const key = c.committee_name;
    if (!key) continue;
    if (!commMap.has(key)) commMap.set(key, { name: key, role: null, subs: [] });
    const g = commMap.get(key);
    if (c.subcommittee) g.subs.push(c.role ? `${c.subcommittee} (${c.role})` : c.subcommittee);
    else if (c.role) g.role = c.role;
  }
  const comms = [...commMap.values()];

  // ---- donors ----
  const donorCycle = donors[0]?.cycle || null;
  const donorSource = donors.find((d) => d.source_url)?.source_url || fecUrl;
  const bySize = donors.filter((d) => d.bucket_type === "size");
  const byState = donors.filter((d) => d.bucket_type === "state").slice(0, 8);

  // ---- description and title ----
  // Whole sentences, most useful first; fitSentences keeps those that fit.
  const descBits = [`${hon} ${name} (${tagText}) is ${roleWithArticle(m)}.`];
  if (stats) descBits.push(`2026 roll calls on file: cast ${num(stats.votes_cast)} of ${num(stats.votes_total)} (${att}%).`);
  if (hasReceipts) descBits.push(`${latest.cycle} cycle receipts: ${money(latest.receipts)}.`);
  if (m.first_term_start) descBits.push(`First sworn in to Congress in ${yearOf(m.first_term_start)}.`);
  descBits.push("Donors, committees and sponsored bills from public records.");
  const description = fitSentences(descBits);
  const title = fitTitle(
    `${name} (${tagText}): Voting Record, Donors, Attendance`,
    `${name} (${tagText}): Voting Record and Donors`,
    `${name} (${tagText}) Voting Record`,
    `${name} Voting Record`,
  );

  // ---- FAQ (visible on the page and mirrored in structured data) ----
  const faq = [];
  faq.push([`Who is ${name}?`,
    `${name} is ${partyNoun(m.party)} serving as ${roleWithArticle(m)}.` +
    (m.first_term_start ? ` ${name} first took office in Congress on ${fmtDate(m.first_term_start)}.` : "") +
    (m.term_end ? ` The current term ends on ${fmtDate(m.term_end)}.` : "")]);
  if (stats) {
    // "<member> voting record": the totals the record section prints, as one answer.
    faq.push([`What is ${possessive(name)} voting record?`,
      `In the ${SESSION_LABEL}, roll call records on file here show ${name} voted yes ${num(stats.yes_votes)} times and no ${num(stats.no_votes)} times` +
      (Number(stats.present_votes) > 0 ? `, and was recorded as present ${num(stats.present_votes)} times` : "") +
      `, casting ${num(stats.votes_cast)} of ${num(stats.votes_total)} recorded votes and missing ${num(stats.votes_missed)}.` +
      ` Each roll call, with every member's vote, is published by ${m.chamber === "senate" ? "Senate.gov" : "the Clerk of the House"}.`]);
    faq.push([`How often does ${name} vote?`,
      `In the ${SESSION_LABEL}, ${name} cast ${num(stats.votes_cast)} of the ${num(stats.votes_total)} roll call votes on file here and missed ${num(stats.votes_missed)}, a participation rate of ${att}%.` +
      (stats.last_vote_date ? ` This count runs through ${fmtDate(stats.last_vote_date)}.` : "")]);
  }
  if (hasReceipts) {
    const from = [];
    if (latest.individual_contributions != null) from.push(`${money(latest.individual_contributions)} from individual contributors`);
    if (latest.pac_contributions != null) from.push(`${money(latest.pac_contributions)} from PACs and other committees`);
    faq.push([`How much money has ${possessive(name)} campaign raised?`,
      `Federal Election Commission filings for the ${latest.cycle} cycle show total receipts of ${money(latest.receipts)}` +
      (from.length ? `, including ${from.join(" and ")}` : "") + "." +
      (latest.cash_on_hand_end != null ? ` Ending cash on hand for that cycle is ${money(latest.cash_on_hand_end)}.` : "")]);
  }
  if (comms.length) {
    faq.push([`What committees does ${name} serve on?`,
      `${name} serves on ${comms.map((c) => c.role ? `the ${c.name} (${c.role})` : `the ${c.name}`).join("; ")}.`]);
  }
  if (m.phone || m.website) {
    faq.push([`How do I contact ${name}?`,
      [m.phone ? `The Washington office phone number is ${m.phone}.` : "",
        m.website ? `The official website is ${m.website}.` : ""].filter(Boolean).join(" ")]);
  }

  // ---- structured data ----
  const sameAs = [m.website, bioguideUrl, congressUrl, fecId ? fecUrl : null].filter(Boolean);
  const person = {
    "@type": "Person", "@id": `${ORIGIN}${path}#person`,
    name, givenName: m.first_name || undefined, familyName: m.last_name || undefined,
    jobTitle: role, image: m.photo_url || undefined, url: ORIGIN + path, sameAs,
    affiliation: partyOrg(m.party) ? { "@type": "Organization", name: partyOrg(m.party) } : undefined,
    worksFor: {
      "@type": "GovernmentOrganization",
      name: m.chamber === "senate" ? "United States Senate" : "United States House of Representatives",
    },
    telephone: m.phone || undefined,
  };
  const modified = isoDateTime(stats?.updated_at) || isoDateTime(m.synced_at);
  const schema = [{
    "@context": "https://schema.org", "@type": "ProfilePage",
    url: ORIGIN + path, name: title, description, dateModified: modified || undefined,
    isPartOf: { "@type": "WebSite", name: SITE, url: ORIGIN },
    mainEntity: person,
  }, {
    "@context": "https://schema.org", "@type": "FAQPage",
    mainEntity: faq.map(([q, a]) => ({
      "@type": "Question", name: q, acceptedAnswer: { "@type": "Answer", text: a },
    })),
  }];

  // ---- hero ----
  const pills = [
    `<span class="pill">${esc(m.party)}</span>`,
    m.first_term_start ? `<span class="pill">First took office ${yearOf(m.first_term_start)}</span>` : "",
    m.term_end ? `<span class="pill">Term ends ${esc(fmtDate(m.term_end))}</span>` : "",
  ].join("");
  const hero = `<div class="who">
${m.photo_url ? `<img src="${esc(m.photo_url)}" alt="Official portrait of ${esc(name)}" width="132" height="161">` : ""}
<div style="min-width:0;flex:1 1 320px">
<p class="kicker">${esc(m.chamber === "senate" ? "United States Senate" : "U.S. House of Representatives")} · ${esc(stName)}</p>
<h1>${esc(name)}</h1>
<p class="lede">${esc(role)}</p>
<div class="pills">${pills}</div>
<div class="hero-actions">
<a class="btn btn-gold" href="/report-card/${bio}">Open the full report card</a>
<a class="btn btn-light" href="/vote">Tell ${esc(hon)} ${esc(m.last_name)} where you stand</a>
</div></div></div>`;

  // ---- body sections ----
  const statCards = stats ? `<div class="grid g4">
<div class="card stat"><b>${att}%</b><span>Votes cast</span><div class="bar"><i style="width:${Math.max(0, Math.min(100, att))}%"></i></div></div>
<div class="card stat"><b>${num(stats.votes_cast)}</b><span>Of ${num(stats.votes_total)} roll calls</span><small>${num(stats.votes_missed)} missed</small></div>
<div class="card stat"><b>${num(stats.yes_votes)}</b><span>Yes votes</span><small>${num(stats.no_votes)} no${Number(stats.present_votes) > 0 ? `, ${num(stats.present_votes)} present` : ""}</small></div>
<div class="card stat"><b>${hasReceipts ? esc(money(latest.receipts)) : (m.first_term_start ? yearOf(m.first_term_start) : "")}</b><span>${hasReceipts ? `${latest.cycle} cycle receipts` : (m.first_term_start ? "First took office" : "")}</span>${hasReceipts ? "<small>FEC filings</small>" : ""}</div>
</div>` : "";

  const record = stats ? `<section class="card"><h2>${esc(possessive(name))} voting record and attendance</h2>
<p class="sub">Roll call votes on file here for the ${SESSION_LABEL}${stats.last_vote_date ? `, through ${esc(fmtDate(stats.last_vote_date))}` : ""}.</p>
<div class="prose"><p>${esc(hon)} ${esc(m.last_name)} cast <strong>${num(stats.votes_cast)}</strong> of <strong>${num(stats.votes_total)}</strong> recorded votes, a participation rate of <strong>${att}%</strong>, and missed ${num(stats.votes_missed)}. Of the votes cast, ${num(stats.yes_votes)} were yes and ${num(stats.no_votes)} were no${Number(stats.present_votes) > 0 ? `, with ${num(stats.present_votes)} recorded as present` : ""}.</p></div>
<p class="src">Source: ${m.chamber === "senate" ? `<a href="https://www.senate.gov/legislative/votes_new.htm" rel="noopener">Senate.gov roll call votes</a>` : `<a href="https://clerk.house.gov/Votes" rel="noopener">Clerk of the House roll call votes</a>`}. <a href="/roll-calls">See every roll call with every name attached</a>.</p></section>` : "";

  // Each position exactly as the roll call records it, with the official page.
  const latestVotes = positions.length ? `<section class="card"><h2>${esc(possessive(name))} latest roll call votes</h2>
<p class="sub">The ${positions.length === 1 ? "most recent roll call" : `${positions.length} most recent roll calls`} on file here, with ${esc(possessive(`${hon} ${m.last_name}`))} vote as the official record shows it.</p>
<div class="scroll"><table><thead><tr><th>Date</th><th>Roll call</th><th>Question</th><th>Measure</th><th>Result</th><th>Vote</th></tr></thead><tbody>
${positions.map((v) => `<tr><td>${esc(v.vote_date ? fmtDate(v.vote_date) : "")}</td><td><a href="${esc(v.source_url)}" rel="noopener">${esc(String(v.roll))}</a></td><td>${esc(v.question || "")}</td><td>${esc(v.measure || "")}</td><td>${esc(v.result || "")}</td><td><strong>${esc(v.vote_cast || "")}</strong></td></tr>`).join("")}
</tbody></table></div>
<p class="src">Source: ${m.chamber === "senate" ? "Senate.gov roll call votes" : "Clerk of the House roll call votes"}. Each roll call number links to the official record.</p></section>` : "";

  const moneySection = totals.length ? `<section class="card"><h2>Campaign money</h2>
<p class="sub">Totals on file with the Federal Election Commission for ${esc(possessive(name))} campaign, by two-year cycle.</p>
<div class="scroll"><table><thead><tr><th>Cycle</th><th class="n">Receipts</th><th class="n">Spent</th><th class="n">From individuals</th><th class="n">From PACs</th><th class="n">Cash on hand</th></tr></thead><tbody>
${totals.map((t) => `<tr><td><strong>${t.cycle}</strong></td><td class="n">${esc(moneyCell(t.receipts))}</td><td class="n">${esc(moneyCell(t.disbursements))}</td><td class="n">${esc(moneyCell(t.individual_contributions))}</td><td class="n">${esc(moneyCell(t.pac_contributions))}</td><td class="n">${esc(moneyCell(t.cash_on_hand_end))}</td></tr>`).join("")}
</tbody></table></div>
<p class="src">Source: <a href="${esc(fecUrl)}" rel="noopener">FEC candidate filings${fecId ? ` (${esc(fecId)})` : ""}</a>. <a href="/follow-the-money">Follow the money in the tool</a>.</p></section>` : "";

  const donorTable = (rows, head) => `<div class="scroll"><table><thead><tr><th>${head}</th><th class="n">Amount</th><th class="n">Donors</th></tr></thead><tbody>
${rows.map((d) => `<tr><td>${esc(d.bucket_type === "state" ? (STATES[d.bucket_label] || d.bucket_label) : d.bucket_label)}</td><td class="n">${esc(moneyCell(d.total_amount))}</td><td class="n">${d.donor_count != null ? num(d.donor_count) : ""}</td></tr>`).join("")}
</tbody></table></div>`;
  const donorSection = (bySize.length || byState.length) ? `<section class="card"><h2>Where the money comes from</h2>
<p class="sub">The FEC's own breakdown of individual contributions for the ${esc(donorCycle)} cycle.</p>
<div class="grid g2">
${bySize.length ? `<div><h3 style="margin-top:0">By contribution size</h3>${donorTable(bySize, "Size of gift")}</div>` : ""}
${byState.length ? `<div><h3 style="margin-top:0">By donor state${byState.length > 1 ? ` (top ${byState.length})` : ""}</h3>${donorTable(byState, "State")}</div>` : ""}
</div>
<p class="src">Source: <a href="${esc(donorSource)}" rel="noopener">FEC itemized and unitemized receipts</a>.</p></section>` : "";

  const commSection = comms.length ? `<section class="card"><h2>Committee assignments</h2>
<p class="sub">Where ${esc(hon)} ${esc(m.last_name)} sits in the 119th Congress.</p>
<ul class="list">${comms.map((c) => `<li><strong>${esc(c.name)}</strong>${c.role ? ` <span class="meta">(${esc(c.role)})</span>` : ""}${c.subs.length ? `<div class="meta">Subcommittees: ${esc(c.subs.join("; "))}</div>` : ""}</li>`).join("")}</ul></section>` : "";

  const billSection = bills.length ? `<section class="card"><h2>Bills ${esc(name)} sponsored recently</h2>
<p class="sub">${stats?.sponsored_total ? `${num(stats.sponsored_total)} bills and resolutions sponsored on record at Congress.gov. The most recent:` : "The most recent bills and resolutions on record at Congress.gov."}</p>
<ul class="list">${bills.map((b) => `<li><a href="${esc(b.source_url)}" rel="noopener"><strong>${esc(clean(b.body || b.title))}</strong></a><div class="meta">${esc(clean(b.title))}${b.posted_at ? ` · ${esc(fmtDate(b.posted_at))}` : ""}</div></li>`).join("")}</ul>
<p class="src">Source: <a href="${esc(congressUrl)}" rel="noopener">Congress.gov member record</a>. Titles are printed exactly as filed.</p></section>` : "";

  const contact = (m.phone || m.website) ? `<section class="card"><h2>Contact ${esc(hon)} ${esc(m.last_name)}</h2>
<ul class="list">
${m.phone ? `<li><strong>Washington office:</strong> <a href="tel:${esc(String(m.phone).replace(/[^0-9+]/g, ""))}">${esc(m.phone)}</a></li>` : ""}
${m.website ? `<li><strong>Official website:</strong> <a href="${esc(m.website)}" rel="noopener">${esc(String(m.website).replace(/^https?:\/\//, ""))}</a></li>` : ""}
${m.contact_form ? `<li><strong>Contact form:</strong> <a href="${esc(m.contact_form)}" rel="noopener">Send a message</a></li>` : ""}
<li><strong>Official biography:</strong> <a href="${esc(bioguideUrl)}" rel="noopener">Biographical Directory of the U.S. Congress</a></li>
</ul></section>` : "";

  const faqSection = `<section class="card"><h2>Questions people ask about ${esc(name)}</h2>
<dl class="faq">${faq.map(([q, a]) => `<dt>${esc(q)}</dt><dd>${esc(a)}</dd>`).join("")}</dl></section>`;

  const sens = delegation.filter((d) => d.chamber === "senate").sort(byLastName);
  const reps = delegation.filter((d) => d.chamber !== "senate").sort(districtOrder);
  const others = [...sens, ...reps];
  const more = others.length ? `<section class="card"><h2>More members from ${esc(stName)}</h2>
<p class="sub"><a href="${statePath(m.state)}">See the full ${esc(stName)} delegation</a></p>
<div class="grid g3">${others.slice(0, 12).map(memberCard).join("")}</div>
${others.length > 12 ? `<p class="src"><a href="${statePath(m.state)}">All ${others.length + 1} members from ${esc(stName)}</a></p>` : ""}</section>` : "";

  return page({
    title, description, path, active: "congress", ogType: "profile",
    crumbs: [["Home", "/"], ["Congress", "/congress"], [stName, statePath(m.state)], [name, path]],
    schema, hero,
    body: `${statCards}${record}${latestVotes}${moneySection}${donorSection}${commSection}${billSection}${contact}${faqSection}${more}
${cta(`Does ${hon} ${m.last_name} vote the way you would?`, "Read the bills in plain language, record your own position, and compare it with the roll call when the vote happens.", "/vote", "Vote on bills", `/know-your-rep/repspace/${bio}`, "RepSpace profile")}`,
  });
}

// =============================================================================
// /bills - index of bills with their own page
// =============================================================================
async function summarizedBills() {
  const rows = await sql`
    SELECT DISTINCT ON (b.id) b.id, b.type, b.number, b.congress, b.title, b.latest_action,
           b.action_date, s.headline, s.generated_at
    FROM bills b JOIN bill_summaries s ON s.bill_id = b.id
    WHERE s.cache_key LIKE 'v2:%'
    ORDER BY b.id, s.generated_at DESC`;
  return rows.sort((a, b) => String(isoDate(b.action_date) || "").localeCompare(String(isoDate(a.action_date) || "")));
}

// Official floor schedules, published by each chamber.
const HOUSE_FLOOR_URL = "https://docs.house.gov/floor/";
const SENATE_FLOOR_URL = "https://www.senate.gov/legislative/schedule/floor_schedule.htm";

export async function billsIndex() {
  const [rows, countRows] = await Promise.all([
    summarizedBills(),
    sql`SELECT count(*)::int AS n FROM bills WHERE is_active`.catch(() => [{ n: null }]),
  ]);
  const total = countRows[0]?.n;
  const title = fitTitle("Bills in Congress: Status and Official Summaries");
  const description = fitSentences([
    `${rows.length} bills in the 119th Congress with the latest action from Congress.gov, refreshed daily.`,
    "Bill pages show the official CRS summary where one is published.",
  ]);

  const items = rows.map((b) => `<li><a href="${billPath(b.id)}"><strong>${esc(billLabel(b))}: ${esc(clip(clean(b.title), 150))}</strong></a>
<div class="meta">Latest action${b.action_date ? ` (${esc(fmtDate(b.action_date))})` : ""}: ${esc(clip(clean(b.latest_action), 170))}</div></li>`).join("");

  // "This week": bills on this page whose latest Congress.gov action is dated
  // in the last 7 days. Nothing is inferred; the floor schedules themselves
  // are linked from the House and Senate, which publish them.
  const cutoff = isoDate(new Date(Date.now() - 6 * 86400000));
  const recent = rows.filter((b) => (isoDate(b.action_date) || "") >= cutoff);
  const recentList = recent.length
    ? `<ul class="list">${recent.map((b) => `<li><a href="${billPath(b.id)}"><strong>${esc(billLabel(b))}</strong></a>: ${esc(clip(clean(b.latest_action), 170))} (${esc(fmtDate(b.action_date))})</li>`).join("")}</ul>`
    : `<p>None of the bills with a page here has a new official action dated in the last 7 days.</p>`;
  const weekSection = `<section class="card"><h2>Bills with new action in Congress this week</h2>
<p class="sub">Bills with their own page here whose latest official action on Congress.gov is dated in the last 7 days.</p>
${recentList}
<p>The bills to be considered on the House floor each week are listed by the House on its official <a href="${HOUSE_FLOOR_URL}" rel="noopener">Bills This Week</a> page. The Senate publishes its <a href="${SENATE_FLOOR_URL}" rel="noopener">floor schedule</a> on senate.gov.</p></section>`;
  const faq = [
    ["Which bills are getting a vote in Congress this week?",
      `The House lists the bills scheduled for floor consideration each week on its official Bills This Week page (docs.house.gov/floor), and the Senate posts its floor schedule on senate.gov. On this page, ${recent.length === 1 ? "1 bill has" : `${recent.length} bills have`} a new official action dated in the last 7 days.`],
    ["Where does the status of each bill come from?",
      "Each status is the latest action recorded for the bill on Congress.gov, the official website for federal legislation, and it is refreshed daily."],
    ["How can I see how my representative voted on a bill?",
      "Member pages here list up to 10 of the member's most recent roll call votes on file, each linked to the official record from the Clerk of the House or senate.gov, and the Roll Calls page shows how every member voted on recent House and Senate roll calls."],
  ];
  const faqSection = `<section class="card"><h2>Questions people ask about bills in Congress</h2>
<dl class="faq">${faq.map(([q, a]) => `<dt>${esc(q)}</dt><dd>${esc(a)}</dd>`).join("")}</dl>
<p class="src">Sources: <a href="${HOUSE_FLOOR_URL}" rel="noopener">House of Representatives, Bills This Week</a>; <a href="${SENATE_FLOOR_URL}" rel="noopener">U.S. Senate floor schedule</a>; <a href="https://www.congress.gov/" rel="noopener">Congress.gov</a>.</p></section>`;

  return page({
    title, description, path: "/bills", active: "bills",
    crumbs: [["Home", "/"], ["Bills", "/bills"]],
    schema: [{
      "@context": "https://schema.org", "@type": "CollectionPage", name: "Bills in the 119th Congress",
      url: `${ORIGIN}/bills`, description, isPartOf: { "@type": "WebSite", name: SITE, url: ORIGIN },
    }, {
      "@context": "https://schema.org", "@type": "FAQPage",
      mainEntity: faq.map(([q, a]) => ({
        "@type": "Question", name: q, acceptedAnswer: { "@type": "Answer", text: a },
      })),
    }],
    hero: `<p class="kicker">119th Congress</p>
<h1>Bills in Congress</h1>
<p class="lede">Where each bill stands right now, from the official record.${total ? ` The tool tracks ${num(total)} active bills; ${rows.length} have their own page below.` : ""} Each page shows the official summary by the Congressional Research Service when Congress.gov has published one.</p>
<div class="hero-actions"><a class="btn btn-gold" href="/vote">Vote on bills</a><a class="btn btn-light" href="/?tab=allbills">Search every active bill</a></div>`,
    body: `${weekSection}
<section class="card"><h2>Bills with their own page</h2><p class="sub">Most recent action first. Status comes from Congress.gov and refreshes daily.</p><ul class="list">${items}</ul></section>
${faqSection}
${cta("Your position belongs on the record", "Support, oppose, or undecided: cast your position before the floor vote and see how your district lines up.", "/vote", "Vote on bills", "/accountability", "Accountability Matrix")}`,
  });
}

// =============================================================================
// /bill/:id - one bill
// =============================================================================

// The official summary written by the Congressional Research Service, from
// the Congress.gov API, newest version first. Returns { ok, summary } where
// ok is false when Congress.gov could not be reached (so the page never says
// "no summary" because of a network error) and summary is null when
// Congress.gov has none yet.
const CRS_CHAR_BUDGET = 1400;

function decodeEntities(t) {
  const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"', mdash: "\u2014", ndash: "\u2013", sect: "\u00a7", hellip: "..." };
  return t
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&([a-z]+);/gi, (m, n) => named[n.toLowerCase()] ?? m);
}

export function crsParagraphs(html) {
  const text = String(html || "")
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\/\s*(p|li|ul|ol|h\d|div)\s*>/gi, "\n")
    .replace(/<[^>]*>/g, "");
  return decodeEntities(text).split(/\n+/).map(clean).filter(Boolean);
}

// One read of the Congress.gov API for a bill. `tail` is "" for the bill
// record or "/summaries". Returns null when Congress.gov did not answer.
async function congressGovJson(b, tail) {
  const key = process.env.CONGRESS_API_KEY;
  if (!key) return null;
  const url = `https://api.congress.gov/v3/bill/${b.congress}/${b.type}/${b.number}${tail}?format=json&api_key=${encodeURIComponent(key)}`;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(4000) });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

// The sponsor exactly as Congress.gov prints it, for example
// "Sen. Fischer, Deb [R-NE]". Read from the bill record when the page
// renders, never from the cached AI row. Returns { ok, sponsor }.
// The same read also gives the plain facts of the record that the page
// prints under "<bill> on the record": introduced date, chamber of origin,
// the Congress.gov policy area, and the cosponsor and text version counts.
// Nothing here is computed or inferred; each value is a field of the
// Congress.gov bill record. The record's action count is not used: the API
// lists the same action once for each source feed (a new House bill shows
// "Introduced in House" twice), so it is not a count of distinct actions.
async function billSponsor(b) {
  const j = await congressGovJson(b, "");
  if (!j) return { ok: false, sponsor: "", sponsorIds: [], facts: null };
  const bill = j.bill || {};
  const sponsors = bill.sponsors || [];
  const names = sponsors.map((s) => clean(s?.fullName)).filter(Boolean);
  const count = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
  return {
    ok: true,
    sponsor: names.join("; "),
    sponsorIds: sponsors.map((s) => String(s?.bioguideId || "").toUpperCase()).filter((id) => /^[A-Z]\d{6}$/.test(id)),
    facts: {
      introduced: bill.introducedDate || null,
      chamber: clean(bill.originChamber),
      policyArea: clean(bill.policyArea?.name),
      cosponsors: count(bill.cosponsors?.count),
      textVersions: count(bill.textVersions?.count),
    },
  };
}

// Sponsors who are serving members get a link to their page on this site.
async function sponsorMembers(ids) {
  if (!ids.length) return [];
  return sql`SELECT bioguide_id, full_name FROM rs_members
             WHERE active AND bioguide_id = ANY(${ids})`.catch(() => []);
}

async function crsSummary(b) {
  try {
    const j = await congressGovJson(b, "/summaries");
    if (!j) return { ok: false, summary: null };
    const list = j.summaries || [];
    if (!list.length) return { ok: true, summary: null };
    const latest = list.slice().sort((x, y) =>
      String(x.actionDate || "").localeCompare(String(y.actionDate || "")) ||
      String(x.updateDate || "").localeCompare(String(y.updateDate || ""))).pop();
    const all = crsParagraphs(latest.text);
    if (!all.length) return { ok: true, summary: null };
    const paras = [];
    let used = 0;
    for (const para of all) {
      if (paras.length && used + para.length > CRS_CHAR_BUDGET) break;
      paras.push(used + para.length > CRS_CHAR_BUDGET ? clip(para, CRS_CHAR_BUDGET) : para);
      used += para.length;
    }
    const truncated = paras.length < all.length || paras[paras.length - 1] !== all[paras.length - 1];
    return { ok: true, summary: { paras, truncated, version: clean(latest.actionDesc), date: latest.actionDate } };
  } catch {
    return { ok: false, summary: null };
  }
}

export async function billPage(ref) {
  const rows = await sql`
    SELECT id, type, number, congress, title, policy_area, latest_action, action_date, synced_at
    FROM bills WHERE id = ${ref.id}`;
  const b = rows[0];
  if (!b) return null;

  // bill_summaries is read only to keep the same set of bill pages
  // indexable. Nothing stored in it is printed here: its fields (headline,
  // plain-language text, who it affects, likely impact, and the sponsor
  // string, which the AI model echoes back) passed through the model. The
  // sponsor and the summary both come straight from Congress.gov.
  const [sumRows, tallyRows, crs, spons] = await Promise.all([
    sql`SELECT 1 AS x FROM bill_summaries
        WHERE bill_id = ${ref.id} AND cache_key LIKE 'v2:%' LIMIT 1`.catch(() => []),
    sql`SELECT position, count(*)::int AS n FROM votes
        WHERE bill_id = ${ref.id} AND quarantined = FALSE GROUP BY position`.catch(() => []),
    crsSummary(b),
    billSponsor(b),
  ]);
  const sponsorRows = await sponsorMembers(spons.sponsorIds);

  const summarized = !!sumRows[0];
  const sponsor = spons.sponsor;
  const facts = spons.facts;

  const label = billLabel(b);
  const officialTitle = clean(b.title);
  const govUrl = congressGovBillUrl(b);
  const path = billPath(b.id);
  const cs = crs.summary;
  const title = fitTitle(`${label}: ${officialTitle}`);
  // The summary opens with the bill's short title as a heading, sometimes
  // punctuated differently from the title on file; the description should
  // start at the first paragraph that says what the bill does.
  const norm = (t) => String(t).toLowerCase().replace(/\[sic\]/g, "").replace(/[^a-z0-9]/g, "");
  const titleKey = norm(officialTitle).slice(0, 24);
  const lead = cs ? cs.paras.find((t) => t.length > 60 && !(titleKey && norm(t).startsWith(titleKey))) || "" : "";
  // Without a summary, the description gives the record: who introduced the
  // bill and when, then the latest action. The first set of whole sentences
  // that fits wins; if none fits, the old clipped form is used.
  const head = `${label}, ${officialTitle}.`;
  const intro = facts?.introduced && sponsor ? `Introduced ${fmtDate(facts.introduced)} by ${sponsor}.` : "";
  const endStop = (t) => (/[.!?]$/.test(t) ? t : `${t}.`);
  const latest = clean(b.latest_action)
    ? endStop(`Latest action${b.action_date ? ` (${fmtDate(b.action_date)})` : ""}: ${clean(b.latest_action)}`)
    : "";
  const recordDesc = [[head, intro, latest], [head, latest], [head, intro]]
    .map((parts) => parts.filter(Boolean).join(" "))
    .find((t) => t.length <= DESC_MAX) || clip(`${head} ${latest}`);
  const baseDesc = lead ? clip(`${label}, ${officialTitle}. ${lead}`) : recordDesc;
  // Short descriptions (under 110 characters) are filled out with whole
  // sentences from the same Congress.gov bill record, never with new claims.
  const extraDesc = [
    lead ? "" : intro,
    facts?.policyArea ? `Policy area: ${facts.policyArea}.` : "",
    facts?.cosponsors > 0 ? `Cosponsors: ${num(facts.cosponsors)}.` : "",
    "Bill record and status from Congress.gov.",
  ].filter((t) => t && !baseDesc.includes(t));
  const description = baseDesc.length < 110 ? fitSentences([baseDesc, ...extraDesc]) : baseDesc;

  const tally = { support: 0, oppose: 0, undecided: 0 };
  for (const r of tallyRows) if (r.position in tally) tally[r.position] = r.n;
  const tallyTotal = tally.support + tally.oppose + tally.undecided;

  const schema = [{
    "@context": "https://schema.org", "@type": "Legislation",
    name: officialTitle, legislationIdentifier: label, legislationType: billKind(b),
    legislationJurisdiction: { "@type": "Country", name: "United States" },
    url: ORIGIN + path, sameAs: govUrl, description,
    dateCreated: isoDate(facts?.introduced) || undefined,
    dateModified: isoDate(b.action_date) || undefined,
  }];

  const hero = `<p class="kicker">${esc(billKind(b))} · ${esc(ordinal(b.congress))} Congress</p>
<h1>${esc(label)}</h1>
<p class="lede">${esc(officialTitle)}</p>
<div class="hero-actions"><a class="btn btn-gold" href="/vote">Cast your position</a><a class="btn btn-light" href="${esc(govUrl)}" rel="noopener">Official text on Congress.gov</a></div>`;

  const status = `<section class="card"><h2>Where ${esc(label)} stands</h2>
<p class="sub">Latest action recorded by Congress.gov${b.action_date ? ` on ${esc(fmtDate(b.action_date))}` : ""}.</p>
<div class="prose"><p><strong>${esc(clean(b.latest_action) || "No action recorded yet.")}</strong></p></div>
${sponsor ? `<p class="meta" style="margin:10px 0 0"><strong>Sponsor:</strong> ${esc(sponsor)}${sponsorRows.length ? ` (${sponsorRows.map((m) => `<a href="${memberPath(m)}">${esc(clean(m.full_name))}&#39;s member page</a>`).join("; ")})` : ""}</p>` : ""}
<p class="src">Source: <a href="${esc(govUrl)}" rel="noopener">${esc(label)} on Congress.gov</a>, the official record.</p></section>`;

  // Plain fields of the Congress.gov bill record, each one a count or a
  // date shown as Congress.gov gives it.
  const plural = (n, one, many) => `${num(n)} ${n === 1 ? one : many}`;
  const factRows = facts ? [
    facts.introduced ? ["Introduced", esc(fmtDate(facts.introduced)), ""] : null,
    facts.chamber ? ["Chamber of origin", esc(facts.chamber), ""] : null,
    facts.policyArea ? ["Policy area (Congress.gov)", esc(facts.policyArea), ""] : null,
    facts.cosponsors != null ? ["Cosponsors", esc(plural(facts.cosponsors, "cosponsor", "cosponsors")), "/cosponsors"] : null,
    facts.textVersions != null ? ["Text versions", esc(plural(facts.textVersions, "version", "versions")), "/text"] : null,
  ].filter(Boolean) : [];
  const record = factRows.length ? `<section class="card"><h2>${esc(label)} on the record</h2>
<p class="sub">From the bill record on Congress.gov.</p>
<div class="scroll"><table><tbody>${factRows.map(([k, v, tab]) => `<tr><th scope="row">${esc(k)}</th><td>${tab ? `<a href="${esc(govUrl + tab)}" rel="noopener">${v}</a>` : v}</td></tr>`).join("")}</tbody></table></div>
<p class="src">Source: <a href="${esc(govUrl)}" rel="noopener">${esc(label)} on Congress.gov</a> (Congress.gov API bill record).</p></section>` : "";

  const summary = cs ? `<section class="card"><h2>What ${esc(label)} does: the official summary</h2>
<p class="sub">Written by the Congressional Research Service of the Library of Congress.${cs.version || cs.date ? ` Version: ${esc([cs.version, fmtDate(cs.date)].filter(Boolean).join(", "))}.` : ""}${cs.truncated ? " This is the opening of the summary." : ""}</p>
<div class="prose">${cs.paras.map((t) => `<p>${esc(t)}</p>`).join("")}</div>
<p class="src">Source: <a href="${esc(govUrl)}" rel="noopener">${cs.truncated ? "Full summary" : "Summary"} of ${esc(label)} on Congress.gov</a>.</p></section>`
    : `<section class="card"><h2>About ${esc(label)}</h2>
<div class="prose"><p>${esc(officialTitle)}</p><p>${crs.ok
      ? "Congress.gov has not published an official summary of this bill yet."
      : "The official summary could not be loaded just now."} <a href="${esc(govUrl)}" rel="noopener">Read the bill text and every action on Congress.gov</a>.</p></div></section>`;

  const tallySection = tallyTotal > 0 ? `<section class="card"><h2>What constituents here have said</h2>
<p class="sub">Positions recorded on this site for ${esc(label)}. This is not a scientific poll.</p>
<div class="grid g3">
<div class="card stat"><b>${num(tally.support)}</b><span>Support</span></div>
<div class="card stat"><b>${num(tally.oppose)}</b><span>Oppose</span></div>
<div class="card stat"><b>${num(tally.undecided)}</b><span>Undecided</span></div>
</div></section>` : "";

  return {
    indexable: summarized,
    // A failed Congress.gov call should not sit in the edge cache for hours.
    complete: crs.ok && spons.ok,
    html: page({
      title, description, path, active: "bills", ogType: "article",
      robots: summarized ? undefined : "noindex, follow",
      crumbs: [["Home", "/"], ["Bills", "/bills"], [label, path]],
      schema, hero,
      body: `${status}${summary}${record}${tallySection}
${cta("Tell your representative where you stand", "Record your position on this bill and compare it with the roll call when the vote happens.", "/vote", "Vote on bills", "/bills", "More bills")}`,
    }),
  };
}

// =============================================================================
// URL inventory shared by the sitemap and the IndexNow submitter
// =============================================================================
const STATIC_URLS = [
  ["/", "weekly", "1.0"], ["/congress", "weekly", "0.9"], ["/bills", "weekly", "0.9"],
  ["/vote", "weekly", "0.8"], ["/accountability", "weekly", "0.8"], ["/roll-calls", "weekly", "0.8"],
  ["/follow-the-money", "weekly", "0.8"], ["/constituents", "weekly", "0.5"],
  ["/about", "monthly", "0.6"], ["/how-it-works", "monthly", "0.6"], ["/benefits", "monthly", "0.5"],
  ["/tutorial", "monthly", "0.5"], ["/welcome", "monthly", "0.5"],
  ["/privacy", "yearly", "0.2"],
];

export async function urlInventory() {
  const [members, bills] = await Promise.all([
    sql`SELECT m.bioguide_id, m.full_name, m.state, m.synced_at, s.updated_at AS stats_at
        FROM rs_members m LEFT JOIN rs_stats s ON s.bioguide_id = m.bioguide_id
        WHERE m.active ORDER BY m.state, m.last_name`,
    summarizedBills().catch(() => []),
  ]);
  const today = isoDate(new Date());
  const latest = (dates) => dates.filter(Boolean).sort().pop() || null;
  const memberMod = (m) => isoDate(m.stats_at) || isoDate(m.synced_at) || today;
  const billMod = (b) =>
    // The page changes when Congress acts or when its breakdown is written,
    // whichever came later. Using only the action date hid bills summarized
    // after an IndexNow run from every later run.
    latest([isoDate(b.action_date), isoDate(b.generated_at)]) || today;
  // Index and state pages list member and bill data, so they change when the
  // newest of those changes, not on every request. They used to read today's
  // date on every fetch, which tells search engines nothing.
  const allMembersMod = latest(members.map(memberMod));
  const allBillsMod = latest(bills.map(billMod));
  const urls = STATIC_URLS.map(([p, freq, pri]) => ({
    loc: ORIGIN + p, changefreq: freq, priority: pri,
    lastmod: p === "/congress" ? allMembersMod : p === "/bills" ? allBillsMod : null,
  }));
  const states = [...new Set(members.map((m) => m.state))].filter((c) => STATES[c])
    .sort((a, b) => stateSlug(a).localeCompare(stateSlug(b)));
  for (const c of states) {
    urls.push({
      loc: ORIGIN + statePath(c), changefreq: "weekly", priority: "0.7",
      lastmod: latest(members.filter((m) => m.state === c).map(memberMod)) || today,
    });
  }
  for (const m of members) {
    urls.push({ loc: ORIGIN + `/rep/${memberSlug(m)}`, changefreq: "weekly", priority: "0.8", lastmod: memberMod(m) });
  }
  for (const b of bills) {
    urls.push({ loc: ORIGIN + billPath(b.id), changefreq: "weekly", priority: "0.6", lastmod: billMod(b) });
  }
  return urls;
}
