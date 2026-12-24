// =============================================================================
// api/reps.js - consolidated router for the Follow the Money / Know Your Rep
// read endpoints (representatives, senators, NGOs, Social Security).
// See api/bills.js for why this router pattern exists.
// =============================================================================
import representativeDetail from "./_handlers/representative-detail.js";
import representativesList from "./_handlers/representatives-list.js";
import senatorDetail from "./_handlers/senator-detail.js";
import senatorsList from "./_handlers/senators-list.js";
import ngoDetail from "./_handlers/ngo-detail.js";
import ngos from "./_handlers/ngos.js";
import ngoMoneyLoop from "./_handlers/ngo-money-loop.js";
import { crosswalkList, crosswalkReview } from "./_handlers/crosswalk-review.js";
import socialSecurityDetail from "./_handlers/social-security-detail.js";
import snap from "./_handlers/snap.js";
import medicaid from "./_handlers/medicaid.js";
import moneyMap from "./_handlers/money-map.js";
import reportCard from "./_handlers/report-card.js";
import { withCopy } from "./_seo/store.js";

const OPS = {
  "representative-detail": representativeDetail,
  "representatives-list": representativesList,
  "senator-detail": senatorDetail,
  "senators-list": senatorsList,
  "ngo-detail": ngoDetail,
  "ngos": ngos,
  "ngo-money-loop": ngoMoneyLoop,
  "crosswalk-list": crosswalkList,
  "crosswalk-review": crosswalkReview,
  "social-security-detail": socialSecurityDetail,
  "snap-national": snap,
  "snap-state-detail": snap,
  "medicaid-national": medicaid,
  "medicaid-state-detail": medicaid,
  "money-map": moneyMap,
  // By member id only; the daily batch keeps these copies current.
  "report-card": withCopy(reportCard, {
    nameFor: (req) => /^[A-Z]\d{6}$/.test(String(req.query.bioguide || ""))
      ? `report-card:${req.query.bioguide}` : null,
    isGood: (b) => b.ready === true,
  }),
};

export default async function handler(req, res) {
  const fn = OPS[req.query.op];
  if (!fn) return res.status(404).json({ error: "unknown operation" });
  return fn(req, res);
}
