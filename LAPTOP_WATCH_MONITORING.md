# Monitoring verification and proposed rollout

Production was inspected read-only on 2026-11-29. This branch is a proposal, not a deployment. No synthetic notifications were sent to subscribers.

## Verified production evidence

- Render cron `laptop-watch-black-friday` uses `deploy/black-friday-alerts`, commit `8a8d686`.
- Command: `node artifacts/api-server/dist/laptop-watch-job.mjs`.
- Actual UTC schedule: `0 6-9,14-22 29,30 11 *`. Last scheduled occurrence is December 1, 2026, 03:30 IST. The January campaign guard does NOT extend this scheduler.
- Six core listings: MSI Stealth 64GB/2TB, MSI Vector 32GB/1TB, Best Buy Lenovo 32GB/1TB, B&H Lenovo 32GB/2TB, and two exact MacBook Pro 14 M5 Pro 48GB/1TB CPU/GPU variants. Up to two B&H candidates rotate. This is not a whole-market search and does not guarantee a verified RTX 5090 offer.
- Latest inspected completed scan: November 29, 21:31:39 IST. Best Buy Lenovo was out of stock without a verified price; B&H Lenovo discontinued without a price; MacBook 15-core variant $3,099 out of stock; 18-core variant $3,099 in stock, unchanged; MSI Stealth $3,099 in stock, above its $2,900 target; MSI Vector $2,699 out of stock.
- These observations explain why those offers did not warrant a new target/drop alert. They do not prove the phone received every historical alert.
- Retrieval requests use Firecrawl `maxAge: 0`. A successful request still requires exact configuration, seller, condition, price and stock validation. Previously a rejected discovered configuration did not increment failures; this proposal corrects that.

## Changes

December 1 read-only recheck: Render now uses `0 6-9,14-22 1-10 12 *` with a command guard at `2026-12-10T18:30:00Z`. The dashboard mirror and description now match this existing configuration; this correction does not change the scheduler or credit budget. Last eligible worker start is December 10 at 23:30 IST. Later cron invocations skip the worker. Migration 0003 was rehearsed successfully on an isolated Neon child branch with existing observation, follow and subscription counts preserved. Production retains a six-hour restore window; application rollback leaves the additive schema in place.

Persist a planned row for each source before fetching. Interrupted/unattempted rows remain stale. Verification failures retain previous observations and have unknown deal status, never a fabricated No Deal. Successful rows capture the decision and target at scan time. Old scans are not backfilled.

Existing rule evaluator remains authoritative. Unchanged below-target offers remain Matching Deal in the audit, but do not repeatedly notify. New eligible drops, lows, target crossings and configured restocks retain existing behavior. Push payload includes exact configuration, retailer, verified USD price, target where set, verifiable change, and retailer link. Device attempts/outcomes are shown; provider acceptance is not handset-delivery confirmation.

The daily-summary command reads stored scan data only, with no Firecrawl requests. Its reporting window is the previous 24 hours ending at 07:00 IST. It warns about absent core checks, failed runs and stale results. A per-user/report-date transaction prevents duplicate summaries and the existing outbox handles retries. Existing opt-outs and subscriptions are preserved.

Remote PostgreSQL connections explicitly use `verify-full`; no certificate-verification bypass was found in the source. Local test databases remain isolated. Actual Neon connectivity must be checked during approved rollout.

## Approval-gated deployment steps

1. Review and approve this PR. Do not merge/deploy automatically. Web and cron branches must both receive the approved code.
2. Rehearse additive migration `0003_laptop_scan_audit.sql` on a non-production Neon branch. Back up production and run the existing migration script before deploying code that queries new columns.
3. Deploy approved web and worker builds, preserving all current secrets, user targets, subscriptions, existing hourly schedule and budget guards. The normal worker command stays unchanged.
4. A separate daily invocation is required for exact 07:00 IST: UTC cron `30 1 * * *`, command `node artifacts/api-server/dist/laptop-watch-job.mjs --daily-summary`. Use the same database, owner email and VAPID settings; no Firecrawl key is needed for this command. This service has NOT been created. Obtain approval for any additional Render cron charge before creation. An approved existing scheduler may invoke the same command instead.
5. Verify one real scheduled scan, persisted per-listing decisions, and a real daily summary. Never inject synthetic prices into production. Confirm on the user's phone separately from provider acceptance.
6. Approve an extension before the current hourly schedule expires; update `schedule.ts` alongside the real scheduler. Dashboard next-scan text mirrors the last verified configuration, not a live Render API query.

Rollback: revert application code first; leave additive tables/columns in place to preserve evidence. Do not delete price history, targets or subscriptions.

## Validation scope

Automated tests use isolated PGlite and mocked push delivery, never production PostgreSQL or real subscribers. They exercise no-deal scans, target drops, duplicate suppression, retrieval failure, recovery, delivery retries and daily summary timing/idempotence. Live production migration, the new daily scheduler and physical-phone delivery of the new payload remain approval-gated.

Reference: Render cron schedules are UTC and each separate cron service has a minimum charge: https://render.com/docs/cronjobs . PostgreSQL TLS behavior: https://node-postgres.com/features/ssl .

## December 4 approved bounded resumption

User authorized an additional 350 reservations: cumulative ceiling 950; existing reserved_credits remains untouched. Render schedule must be `0 14,18 1-10 12 *` (19:30 and 23:30 IST). Both command and campaign stop at 2026-12-10T18:30:00Z. No database migration or reset is required.

Paused core URLs: mac15 redirects to a different 64GB/2TB SKU; legion32 is discontinued. Their listings, targets and observations remain intact. New independent listings legion5080new (83F500MAUS) and legion5090new (83F500M8US) replace them in the six core slots, with existing RAM-specific target defaults. All new observations still require fresh Firecrawl retrieval and exact SKU/configuration validation. Daily search and two rotating candidates remain bounded by the same budget.

Validation: isolated parser/rule, budget and PostgreSQL integration tests, API/web builds and typechecks. Production smoke test uses one real scan, no synthetic deal alerts. Rollback application to cron 813abac / web 1d66a0b and retain all observations, subscriptions and usage counters. Never reset the cumulative counter on rollback.
