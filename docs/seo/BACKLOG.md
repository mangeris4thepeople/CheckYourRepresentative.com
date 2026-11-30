# CYR SEO backlog

Worked daily: Opus builds at 1:37 AM Mountain, Fable inspects, corrects and merges at 3:19 AM.
Source: full crawl of all 858 sitemap URLs on 2026-11-26. All returned 200. Zero mentions of the site owner or any campaign.

## Open

13. [P0 accuracy] Senate attendance. Found 2026-11-29: all 100 Senate pages counted roll calls only through vote 102 (April 23, 2026) of 279, because the sync read 6 Senate votes a day, and Sen. Ben Ray Luján had no attendance because senate.gov writes "Lujan". CODE DONE in PR #13: match by LIS member id, save the cursor after every vote, 100 Senate votes a run, one-time Senate recount under the new cursor key senate_119_2_lis. Fable review: a row whose LIS id is not an active senator is matched by name only when the senator found by name has no LIS id in the dataset, and the Senate crawl skips the run (`skipped` in the sync log, nothing zeroed, cursor unmoved) when the dataset cannot be read. Wall posts can lag for the 3 catch-up runs because the Senate crawl uses most of the time budget. Confirm after 3 runs of sync-repspace-activity (14:30 UTC daily): /rep/ben-ray-lujan-l000570 shows attendance, /rep/john-thune-t000250 runs past April 23, 2026, and the sync log shows `recount` true once, then false.
2. [P1 accuracy] CODE DONE 2026-11-28 (PR #12), CONFIRMED ON THE LIVE PAGES: House side 2026-11-29 (/rep/troy-e-nehls-n000026 links H0TX22302); Senate side 2026-11-30 (/rep/darline-graham-g000608 no longer shows or links S0SC00149 and has no FEC section until her own committee data is on file). Remaining: when FEC lists her own candidate id, confirm the page shows it. 10 member pages showed another person's FEC campaign money (audit table in docs/seo/log/2026-11-28.md), starting with /rep/darline-graham-g000608 under S0SC00149 (GRAHAM, LINDSEY O.). The finance syncs now check every stored FEC id against the public congress-legislators crosswalk and the FEC candidate record, replace ids that belong to someone else, and clear an id when the member has none of their own. The ids change on the first sync run after merge (House 08:00 UTC, Senate 09:00 UTC daily); the donor tables (rs_top_donors) rebuild on Mondays at 05:30 UTC. Next run: confirm that /rep/darline-graham-g000608 no longer shows S0SC00149, that the Troy Nehls page links H0TX22302, and read `crosswalk.updates` in the sync responses. A corrected member can show no FEC totals until the sync reaches them; that is expected, not a regression.
6. [P2 separation] A personal admin Gmail address is hard-coded in api/_handlers/daily-report.js, test-email.js and verify-congress.js in a public repo. Move to an ADMIN_EMAIL env var defaulting to info@checkyourrepresentative.com.
14. [P3 freshness] State page lastmod (PR #13) follows member stats dates, so a member seated or leaving between vote syncs does not move it. rs_members.synced_at is rewritten on every weekly refresh, so it cannot serve as a change date. Fix: record when a member row actually changes (or when the active set for a state changes) and include it. Raised by the Vercel review bot on PR #13.
15. [P2 content] Found 2026-11-30: with AI text removed (PR #14), bill pages with no CRS summary on Congress.gov show only the official title, status, sponsor and tally. Count them after merge and decide whether to noindex them until Congress.gov publishes a summary (the sitemap would then need to know which bills have one).
16. [P3 crawl] Found 2026-11-30: the Security Checkpoint now answers this crawler at about 6 pages a minute and 403 on the rest, so the daily crawl reached 174 of 863 URLs. Options: crawl the branch preview through a Vercel share link, or a rotating daily sample of the sitemap.
11. [P3 crawl] The Vercel Security Checkpoint challenges fast crawls from one IP (a 16-way crawl got 403 on 267 URLs; a Googlebot user agent got 200). Keep the daily crawl at 3 to 4 parallel requests with pauses.

## NEEDS DOUG (do not work these without his decision)

- The in-app voting tool (src/components/BillVotingQueue.jsx, fed by api/_handlers/digest.js) still shows "Who benefits if this passes" and "Who is worse off if this passes". Removing them changes the product.

## Done

1. DONE in PR #14 (with PR #11): bill pages and /bills print no AI-written text. The AI headline, "What it does", "Who it affects" and "What changes for most people" carried guesses and interpretation (examples in docs/seo/log/2026-11-30.md). Each bill page now shows the official CRS summary from the Congress.gov API with its version, date and source link, or says Congress.gov has none yet.
10. DONE in PR #14: the 6 delegate and Resident Commissioner pages carry a sourced section on how the seat works (House Rules and Manual, 119th Congress, Rule III, clause 3) and pass 250 words.
3. DONE in PR #13 (with PR #11): every title fits 60 characters, including the app routes in src/lib/seo.js and index.html.
4. DONE in PR #13 (with PR #11): every meta description fits 155 characters, including / and /roll-calls.
5. DONE in PR #13: checked against the database, member and bill lastmod already follow the data (the House last voted 2026-11-19; the July bills last moved in July). State pages, /congress and /bills read today's date on every fetch; they now use the newest date of the members or bills they list.

8. DECIDED BY DOUG 2026-11-26, DONE in branch seo/2026-11-26: footer and email disclaimer changed from "Paid for by We The People Inc." to "Published by We The People Inc." everywhere (We The People Inc. owns the site). Matches public/llms.txt.
9. DECIDED BY DOUG 2026-11-26, DONE in branch seo/2026-11-26: Merch removed. Deleted src/components/Merch.jsx and api/_handlers/checkout.js, removed the Merch tab, route, tutorial entry, route meta, prerendered page and sitemap entry, removed the /api/checkout rewrite, and added a permanent redirect from /merch to /.
- RESOLVED: Vercel Web Analytics, listed under NEEDS DOUG as off, has been collecting since 2026-11-28 (daily numbers in the log from 2026-11-29 on).
12. DONE 2026-11-28 (PR #12), was item 7: api/seo.js header comment uses the pattern /rep/<first>-<last>-<bioguide id> instead of one member's page.

## Keywords

Seed list; refine from Search Console data when available: how did my representative vote, who funds my congressman, check my representative, congressional voting record lookup, representative attendance record, missed votes congress, FEC donors by state for my representative, find my representative by address, roll call votes this week, plain English bill summary congress, plus "<member name> voting record" for the 10 members with the most pageviews.
