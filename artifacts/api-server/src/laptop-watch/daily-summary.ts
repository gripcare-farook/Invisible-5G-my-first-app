import { pool } from "@workspace/db";
import { dailyWindow } from "./schedule";
import { deliverPending } from "./push";
const core = [
  "stealth64", "stealth5090",
  "vector32",
  "bestbuy32",
  "legion5080new",
  "legion5090new",
  "mac18",
];
export async function sendDailySummary(
  email: string,
  now = new Date(),
  send?: Parameters<typeof deliverPending>[0],
) {
  const window = dailyWindow(now);
  if (!window) return false;
  const client = await pool.connect();
  let created = false;
  try {
    await client.query("BEGIN");
    const owner = (
      await client.query(
        "SELECT id FROM users WHERE lower(email)=$1 AND is_active=true",
        [email],
      )
    ).rows[0];
    if (!owner) throw new Error("Summary owner missing");
    const claim = await client.query(
      "INSERT INTO lw_daily_summaries(user_id,report_date) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING user_id",
      [owner.id, window.date],
    );
    if (claim.rowCount) {
      const rows = (
        await client.query(
          `SELECT DISTINCT ON (source_key) * FROM lw_scan_results
        WHERE user_id=$1 AND checked_at>=$2 AND checked_at<$3 ORDER BY source_key,checked_at DESC,id DESC`,
          [owner.id, window.start, window.end],
        )
      ).rows;
      const successful = rows.filter((x) => x.status === "success");
      const failed = rows.filter((x) => x.status === "failed").length;
      const stale = rows.filter(
        (x) =>
          x.status === "stale" ||
          (x.status === "success" &&
            window.end.getTime() - new Date(x.verified_at).getTime() >
              6 * 3600000),
      ).length;
      const missing = core.filter(
        (id) => !successful.some((x) => x.listing === id),
      ).length;
      const deals = Number(
        (
          await client.query(
            `SELECT count(DISTINCT source_key)::int n FROM lw_scan_results
        WHERE user_id=$1 AND checked_at>=$2 AND checked_at<$3 AND status='success' AND matching=true`,
            [owner.id, window.start, window.end],
          )
        ).rows[0].n,
      );
      const badRuns = Number(
        (
          await client.query(
            `SELECT count(*)::int n FROM lw_runs WHERE started_at>=$1 AND started_at<$2 AND status<>'ok'`,
            [window.start, window.end],
          )
        ).rows[0].n,
      );
      const best = successful
        .filter(
          (x) =>
            x.stock === "in_stock" &&
            x.price_cents !== null &&
            window.end.getTime() - new Date(x.verified_at).getTime() <=
              6 * 3600000,
        )
        .sort((a, b) => a.price_cents - b.price_cents)[0];
      const warning = !rows.length || failed || stale || missing || badRuns;
      const headline = warning
        ? "Laptop Watch: WARNING — monitoring incomplete; no-deal conclusion unavailable."
        : deals
          ? "Laptop Watch: Monitoring completed. Matching deals were recorded."
          : "Laptop Watch: Monitoring completed. No deals matching your targets found today.";
      const message = `${headline} ${window.date}, 7 AM IST (previous 24 hours). Listings: ${successful.length} successful, ${failed} failed, ${stale} stale/incomplete, ${missing} core unverified; ${deals} matching. ${badRuns} incomplete/failed runs.${best ? ` Lowest-priced checked in-stock offer: ${best.catalog.name} ${best.catalog.specs}, $${(best.price_cents / 100).toFixed(2)}, ${best.catalog.retailer} (${best.matching ? "matching" : "not a qualifying deal"}). Recheck stock before buying.` : " No recent verified in-stock priced offer."}`;
      const alert = (
        await client.query(
          "INSERT INTO lw_alerts(user_id,message) VALUES($1,$2) RETURNING id",
          [owner.id, message],
        )
      ).rows[0];
      await client.query(
        "INSERT INTO notifications(user_id,type,message) VALUES($1,'laptop_watch',$2)",
        [owner.id, message],
      );
      // Honor the owner's existing push opt-out; never subscribe or change settings here.
      await client.query(
        `INSERT INTO lw_deliveries(alert_id,subscription_id) SELECT $1,s.id FROM lw_subscriptions s WHERE s.user_id=$2
        AND EXISTS(SELECT 1 FROM lw_follows WHERE user_id=$2 AND push_enabled=true)`,
        [alert.id, owner.id],
      );
      await client.query(
        "UPDATE lw_daily_summaries SET alert_id=$3 WHERE user_id=$1 AND report_date=$2",
        [owner.id, window.date, alert.id],
      );
      created = true;
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  // Also retry an already queued summary after a crash; the report-date claim prevents duplicates.
  await deliverPending(send, email);
  return created;
}
