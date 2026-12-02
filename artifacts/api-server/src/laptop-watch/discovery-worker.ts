import { pool } from "@workspace/db";
import { randomUUID } from "node:crypto";
import { catalog, seedCatalog, recordObservation } from "./store";
import { retrieve } from "./worker";
import { parsePage } from "./rules";
import {
  discoverListing,
  profiles,
  searchCandidates,
  targetFor,
} from "./discovery";
import { campaignConfig } from "./campaign";
import { deliverPending } from "./push";
import { planScan, failScan } from "./scan-audit";

export async function runDiscoveryChecks(email: string) {
  if (
    !process.env.DATABASE_URL ||
    new URL(process.env.DATABASE_URL).hostname.includes("-pooler")
  )
    throw new Error("Cron requires a direct database connection");
  const client = await pool.connect();
  let locked = false;
  let run: number | undefined;
  try {
    locked = (
      await client.query("SELECT pg_try_advisory_lock(716042) AS locked")
    ).rows[0].locked;
    if (!locked) return;
    await seedCatalog();
    // Small durable queue, not a new catalog service. No scraped text or secrets are stored here.
    await client.query(`CREATE TABLE IF NOT EXISTS lw_discovery_state (id text PRIMARY KEY, searched_at timestamptz, checked_at timestamptz);
      CREATE TABLE IF NOT EXISTS lw_candidates (url text PRIMARY KEY, checked_at timestamptz, discovered_at timestamptz NOT NULL DEFAULT now(), last_status text)`);
    await client.query(
      "ALTER TABLE lw_discovery_state ADD COLUMN IF NOT EXISTS reserved_credits integer NOT NULL DEFAULT 0",
    );
    const owner = (
      await client.query(
        "SELECT id FROM users WHERE lower(email)=$1 AND is_active=true",
        [email],
      )
    ).rows[0];
    if (!owner) throw new Error("Owner account missing");
    const state = (
      await client.query(
        "SELECT * FROM lw_discovery_state WHERE id='holiday-2026'",
      )
    ).rows[0];
    if (
      state?.checked_at &&
      Date.now() - new Date(state.checked_at).getTime() < 55 * 60000
    )
      return;
    await client.query(
      "INSERT INTO lw_discovery_state(id,checked_at) VALUES('holiday-2026',now()) ON CONFLICT(id) DO UPDATE SET checked_at=now()",
    );
    await client.query(
      "UPDATE lw_runs SET status='interrupted',finished_at=now() WHERE status='running'",
    );
    run = (
      await client.query(
        "INSERT INTO lw_runs(status) VALUES('running') RETURNING id",
      )
    ).rows[0].id;
    // Reserve two basic credits per request (including the scrape retry); never replenish automatically.
    const reserve = async () =>
      Boolean(
        (
          await client.query(
            "UPDATE lw_discovery_state SET reserved_credits=reserved_credits+2 WHERE id='holiday-2026' AND reserved_credits+2<=600 RETURNING id",
          )
        ).rowCount,
      );
    let exhausted = false;
    let failures = 0;
    if (
      !state?.searched_at ||
      Date.now() - new Date(state.searched_at).getTime() >= 24 * 60 * 60000
    ) {
      // Claim search window before requests so failures/restarts cannot cause a costly search loop.
      await client.query(
        "UPDATE lw_discovery_state SET searched_at=now() WHERE id='holiday-2026'",
      );
      for (const profile of profiles) {
        if (!campaignConfig(process.env)?.active) break;
        if (!(await reserve())) {
          exhausted = true;
          break;
        }
        try {
          for (const url of await searchCandidates(profile.query))
            await client.query(
              "INSERT INTO lw_candidates(url) VALUES($1) ON CONFLICT DO NOTHING",
              [url],
            );
        } catch {
          failures++;
          console.warn("Retailer discovery failed; existing offers retained.");
        }
      }
    }
    // Six explicit offers hourly; two discovered candidates rotate. Search is B&H-only, not whole-market coverage.
    const seeds = catalog.filter((x) =>
      [
        "stealth64",
        "vector32",
        "bestbuy32",
        "legion32",
        "mac15",
        "mac18",
      ].includes(x.id),
    );
    const candidates = (
      await client.query(
        "SELECT url FROM lw_candidates WHERE url<>ALL($1::text[]) AND (last_status IS NULL OR last_status<>'configuration_not_verified') ORDER BY checked_at ASC NULLS FIRST,discovered_at LIMIT 2",
        [seeds.map((x) => x.url)],
      )
    ).rows;
    const sources = [
      ...seeds.map((item) => ({ url: item.url, item })),
      ...candidates.map((x) => ({ url: x.url, item: null })),
    ];
    for (const source of sources)
      await planScan(
        { runId: run!, userId: owner.id, sourceKey: source.url },
        source.item ?? {
          name: "Unverified discovery candidate",
          retailer: "B&H",
          url: source.url,
        },
      );
    for (const source of sources) {
      const scan = { runId: run!, userId: owner.id, sourceKey: source.url };
      if (!campaignConfig(process.env)?.active) break;
      if (!(await reserve())) {
        exhausted = true;
        break;
      }
      let id = source.item?.id;
      try {
        const markdown = await retrieve(source.url);
        const item = source.item ?? discoverListing(source.url, markdown);
        if (!item) {
          failures++;
          await failScan(
            scan,
            "Exact laptop configuration could not be verified; candidate rejected",
          );
          await client.query(
            "UPDATE lw_candidates SET checked_at=now(),last_status='configuration_not_verified' WHERE url=$1",
            [source.url],
          );
          continue;
        }
        id = item.id;
        const target = targetFor(item.specs);
        await client.query(
          "INSERT INTO lw_listings(id,catalog) VALUES($1,$2) ON CONFLICT(id) DO NOTHING",
          [
            item.id,
            JSON.stringify({
              ...item,
              monitoring: "Hourly core offer or rotating discovered candidate",
            }),
          ],
        );
        // Opt in only the explicitly authorized owner. Existing preferences are preserved.
        await client.query(
          `INSERT INTO lw_follows(user_id,listing,target_cents,drop_percent,push_enabled,target_alert,drop_alert,low_alert,restock_alert)
          VALUES($1,$2,$3,3,true,$4,$4,true,false) ON CONFLICT(user_id,listing) DO NOTHING`,
          [owner.id, item.id, target, target !== null],
        );
        await recordObservation(
          item.id,
          parsePage(item, markdown),
          randomUUID(),
          new Date(),
          false,
          email,
          true,
          scan,
        );
        await client.query(
          "UPDATE lw_candidates SET checked_at=now(),last_status='verified' WHERE url=$1",
          [source.url],
        );
      } catch {
        failures++;
        await failScan(
          scan,
          "Retailer retrieval or exact offer validation failed; previous observation retained",
        );
        if (id)
          await client.query(
            "INSERT INTO lw_checks(listing,status,message) VALUES($1,'error','Offer verification failed; previous observation retained')",
            [id],
          );
        await client.query(
          "UPDATE lw_candidates SET checked_at=now(),last_status='verification_failed' WHERE url=$1",
          [source.url],
        );
      }
      await deliverPending(undefined, email);
    }
    const incomplete = Number(
      (
        await client.query(
          "SELECT count(*)::int n FROM lw_scan_results WHERE run_id=$1 AND status='stale'",
          [run],
        )
      ).rows[0].n,
    );
    await client.query(
      "UPDATE lw_runs SET finished_at=now(),status=$2,failures=$3 WHERE id=$1",
      [
        run,
        exhausted
          ? "budget_exhausted"
          : failures || incomplete
            ? "partial_failure"
            : "ok",
        failures,
      ],
    );
    console.log(
      `Configuration checks completed; ${failures} failed checks. Daily discovery; six core offers and up to two rotating candidates hourly. Budget exhausted: ${exhausted}.`,
    );
    await deliverPending(undefined, email);
    if (failures) process.exitCode = 1;
  } catch (error) {
    if (run)
      await client.query(
        "UPDATE lw_runs SET finished_at=now(),status='failed',failures=failures+1 WHERE id=$1",
        [run],
      );
    throw error;
  } finally {
    if (locked) await client.query("SELECT pg_advisory_unlock(716042)");
    client.release();
  }
}
