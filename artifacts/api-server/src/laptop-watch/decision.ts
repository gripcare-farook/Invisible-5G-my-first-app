import { alertReasons, type Offer, type Preferences } from "./rules";

// Matching and notification eligibility differ: an unchanged target deal remains a deal.
export function evaluateDeal(
  offer: Offer,
  history: Offer[],
  p: Preferences,
  firstTarget = false,
) {
  const comparable = history.filter(
    (x) => x.seller === offer.seller && x.condition === offer.condition,
  );
  const previous =
    comparable.find((x) => x.price_cents !== null)?.price_cents ?? null;
  const reasons = alertReasons(offer, history, p);
  const available =
    offer.stock === "in_stock" &&
    offer.condition === "new" &&
    offer.price_cents !== null;
  const targetMatch =
    available &&
    p.target_alert &&
    p.target_cents !== null &&
    offer.price_cents! <= p.target_cents;
  if (firstTarget && !history.length && targetMatch)
    reasons.push(
      "New verified offer within target (no earlier tracked history)",
    );
  const change =
    previous && offer.price_cents !== null
      ? (100 * (offer.price_cents - previous)) / previous
      : null;
  const matching = Boolean(targetMatch || reasons.length);
  const reason = reasons.length
    ? reasons.join(" · ")
    : !available
      ? `Not a new in-stock offer (${offer.stock})`
      : targetMatch
        ? "Duplicate: target deal unchanged; no new alert event"
        : !previous
          ? "Baseline saved; no comparable earlier price"
          : "No enabled target/drop/history rule matched";
  return { previous, change, matching, reasons, reason };
}
