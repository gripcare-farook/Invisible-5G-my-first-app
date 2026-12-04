import nodeTest, { before, after } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import express from "express";
import { testDb, pool } from "./laptop-test-db.mjs";
import router from "../artifacts/api-server/src/laptop-watch/routes.ts";
import { laptopBoundary } from "../artifacts/api-server/src/laptop-watch/access.ts";
import {
  seedCatalog,
  recordObservation,
  snapshot,
} from "../artifacts/api-server/src/laptop-watch/store.ts";
import {
  deliveryOutcome,
  validateSubscription,
  deliverPending,
} from "../artifacts/api-server/src/laptop-watch/push.ts";
import { retrieve } from "../artifacts/api-server/src/laptop-watch/worker.ts";
import { importHistory } from "../scripts/laptop-history.mjs";
import {
  planScan,
  failScan,
  scanHistory,
} from "../artifacts/api-server/src/laptop-watch/scan-audit.ts";
import { sendDailySummary } from "../artifacts/api-server/src/laptop-watch/daily-summary.ts";
let queue = Promise.resolve();
const test = (name, fn) =>
  nodeTest(name, async () => {
    const previous = queue;
    let release;
    queue = new Promise((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      await fn();
    } finally {
      release();
    }
  });
let server, origin;
const httpFetch = globalThis.fetch;
before(async () => {
  await testDb.exec(
    `CREATE TABLE users(id serial PRIMARY KEY,email text UNIQUE NOT NULL,name text NOT NULL,password_hash text NOT NULL,role text NOT NULL,is_active boolean DEFAULT true); CREATE TABLE notifications(id serial PRIMARY KEY,user_id integer REFERENCES users(id),type text,project_id text,message text);`,
  );
  for (const file of [
    "0001_laptop_watch.sql",
    "0002_laptop_manual_checks.sql",
    "0003_laptop_scan_audit.sql",
  ])
    await testDb.exec(await readFile(`lib/db/migrations/${file}`, "utf8"));
  await seedCatalog();
  await pool.query(
    "INSERT INTO users(email,name,password_hash,role) VALUES('owner@test.local','Owner','unused','admin'),('friend@test.local','Friend','unused','laptop_watch'),('other@test.local','Other','unused','laptop_watch')",
  );
  const app = express();
  app.use(express.json());
  // Test-only identity injection. Production uses signed, PostgreSQL-backed sessions.
  app.use((req, _res, next) => {
    const id = Number(req.get("x-user"));
    req.session = id
      ? { userId: id, userRole: id === 1 ? "admin" : "laptop_watch" }
      : {};
    next();
  });
  app.use(laptopBoundary);
  app.use("/laptop-watch", router);
  app.get("/projects", (_req, res) => res.json({ business: true }));
  app.use((_err, _req, res, _next) =>
    res.status(500).json({ message: "Failed" }),
  );
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  origin = `http://127.0.0.1:${server.address().port}`;
  process.env.APP_ORIGIN = origin;
});
after(async () => {
  await new Promise((r) => server.close(r));
  await testDb.close();
});

async function request(path, method = "GET", body, user = 1, source = origin) {
  return httpFetch(origin + path, {
    method,
    headers: {
      "x-user": String(user),
      "Content-Type": "application/json",
      Origin: source,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}
test("migration is repeatable and catalog contains exactly nine listings", async () => {
  for (const file of [
    "0001_laptop_watch.sql",
    "0002_laptop_manual_checks.sql",
    "0003_laptop_scan_audit.sql",
  ])
    await testDb.exec(await readFile(`lib/db/migrations/${file}`, "utf8"));
  assert.equal((await snapshot(1)).listings.length, 9);
});
test("manual observations are account-private and do not replace verified data or create deal alerts", async () => {
  const listing = "vector32";
  const alertCount = (
    await pool.query(
      "SELECT count(*)::int AS n FROM lw_alerts WHERE listing=$1",
      [listing],
    )
  ).rows[0].n;
  const preferences = {
    target_cents: null,
    drop_percent: 3,
    target_alert: true,
    drop_alert: true,
    low_alert: true,
    restock_alert: true,
    push_enabled: true,
  };
  assert.equal(
    (await request(`/laptop-watch/follows/${listing}`, "PUT", preferences, 2))
      .status,
    200,
  );
  assert.equal(
    (await request(`/laptop-watch/follows/${listing}`, "PUT", preferences, 3))
      .status,
    200,
  );
  assert.equal(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM lw_follows WHERE listing=$1 AND user_id=2",
        [listing],
      )
    ).rows[0].n,
    1,
  );
  await recordObservation(
    listing,
    {
      price_cents: 250000,
      stock: "in_stock",
      seller: "MSI US",
      condition: "new",
    },
    "verified-before-manual",
    new Date("2026-02-01"),
  );
  const manual = {
    price_cents: 100000,
    stock: "in_stock",
    seller: "MSI US",
    condition: "new",
    observed_at: new Date().toISOString(),
  };
  const manualResponse = await request(
    `/laptop-watch/listings/${listing}/manual-observations`,
    "POST",
    manual,
    2,
  );
  assert.equal(manualResponse.status, 201, await manualResponse.text());
  assert.equal(
    (
      await request(
        `/laptop-watch/listings/${listing}/manual-observations`,
        "POST",
        { ...manual, price_cents: 1 },
        2,
      )
    ).status,
    400,
  );
  const ownerItem = (await snapshot(2)).listings.find((x) => x.id === listing);
  const friendItem = (await snapshot(3)).listings.find((x) => x.id === listing);
  assert.equal(ownerItem.latest.price_cents, 250000);
  assert.equal(ownerItem.manual_observations[0].price_cents, 100000);
  assert.deepEqual(friendItem.manual_observations, []);
  assert.equal(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM lw_alerts WHERE listing=$1",
        [listing],
      )
    ).rows[0].n,
    alertCount,
  );
});
test("manual retries require a failed automatic check and are rate limited without clearing the previous offer", async () => {
  process.env.FIRECRAWL_API_KEY = "test-only";
  const listing = "stealth64";
  await pool.query(
    "INSERT INTO lw_checks(listing,status,message) VALUES($1,'error','Check failed')",
    [listing],
  );
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    Response.json({ success: true, data: { markdown: "unreadable" } });
  try {
    assert.equal(
      (await request(`/laptop-watch/listings/${listing}/check`, "POST")).status,
      502,
    );
    assert.equal(
      (await request(`/laptop-watch/listings/${listing}/check`, "POST")).status,
      429,
    );
    const item = (await snapshot(2)).listings.find((x) => x.id === listing);
    assert.equal(item.latest, null);
    assert.ok(item.failure_streak >= 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
test("anonymous, friend business access and cross-origin writes are denied", async () => {
  assert.equal((await request("/laptop-watch", "GET", null, 0)).status, 401);
  assert.equal((await request("/projects", "GET", null, 2)).status, 403);
  assert.equal(
    (await request("/laptop-watch/invites", "POST", {}, 2)).status,
    403,
  );
  assert.equal(
    (
      await request(
        "/laptop-watch/invites",
        "POST",
        {},
        1,
        "https://evil.example",
      )
    ).status,
    403,
  );
});
test("invite is single-use, expired and revoked invites fail, friends cannot create admins", async () => {
  const invite = await (await request("/laptop-watch/invites", "POST")).json();
  const body = {
    token: invite.path.split("#")[1],
    email: "new@test.local",
    name: "New",
    password: "long-test-password",
    role: "admin",
  };
  assert.equal(
    (await request("/laptop-watch/accept-invite", "POST", body, 0)).status,
    201,
  );
  assert.equal(
    (await pool.query("SELECT role FROM users WHERE email='new@test.local'"))
      .rows[0].role,
    "laptop_watch",
  );
  assert.equal(
    (
      await request(
        "/laptop-watch/accept-invite",
        "POST",
        { ...body, email: "again@test.local" },
        0,
      )
    ).status,
    400,
  );
  for (const state of ["expired", "revoked"]) {
    const i = await (await request("/laptop-watch/invites", "POST")).json();
    if (state === "expired")
      await pool.query(
        "UPDATE lw_invites SET expires_at=now()-interval '1 second' WHERE id=$1",
        [i.id],
      );
    else await request(`/laptop-watch/invites/${i.id}`, "DELETE");
    assert.equal(
      (
        await request(
          "/laptop-watch/accept-invite",
          "POST",
          { ...body, token: i.path.split("#")[1] },
          0,
        )
      ).status,
      400,
    );
  }
});
test("targets are account isolated; observation/alert/inbox inserts are atomic and deduplicated", async () => {
  const preferences = {
    target_cents: 240000,
    drop_percent: 3,
    target_alert: true,
    drop_alert: true,
    low_alert: true,
    restock_alert: true,
    push_enabled: true,
    user_id: 3,
  };
  assert.equal(
    (await request("/laptop-watch/follows/msi", "PUT", preferences, 2)).status,
    200,
  );
  assert.equal(
    (await snapshot(3)).listings.find((x) => x.id === "msi").follow,
    null,
  );
  const offer = {
    price_cents: 250000,
    stock: "in_stock",
    seller: "MSI US",
    condition: "new",
  };
  await recordObservation("msi", offer, "baseline", new Date("2026-01-01"));
  assert.equal((await pool.query("SELECT * FROM lw_alerts")).rows.length, 0);
  await recordObservation(
    "msi",
    { ...offer, price_cents: 230000 },
    "drop",
    new Date("2026-01-02"),
  );
  await recordObservation(
    "msi",
    { ...offer, price_cents: 230000 },
    "drop",
    new Date("2026-01-03"),
  );
  await recordObservation(
    "msi",
    { ...offer, price_cents: 230000 },
    "unchanged",
    new Date("2026-01-04"),
  );
  assert.equal((await pool.query("SELECT * FROM lw_alerts")).rows.length, 1);
  assert.equal(
    (await pool.query("SELECT * FROM notifications")).rows.length,
    1,
  );
  await pool.query(
    "INSERT INTO lw_checks(listing,status,message) VALUES('msi','error','blocked')",
  );
  const item = (await snapshot(2)).listings.find((x) => x.id === "msi");
  assert.equal(item.latest.price_cents, 230000);
  assert.equal(item.last_check.status, "error");
});
test("subscription ownership and SSRF rejection", async () => {
  const subscription = {
    endpoint: "https://fcm.googleapis.com/fcm/send/test",
    keys: { p256dh: "a".repeat(87), auth: "b".repeat(22) },
  };
  assert.equal(
    validateSubscription({
      ...subscription,
      endpoint: "http://127.0.0.1/private",
    }),
    false,
  );
  assert.equal(
    (await request("/laptop-watch/subscriptions", "POST", subscription, 2))
      .status,
    200,
  );
  assert.equal(
    (await request("/laptop-watch/subscriptions", "POST", subscription, 3))
      .status,
    409,
  );
  await request(
    "/laptop-watch/subscriptions",
    "DELETE",
    { endpoint: subscription.endpoint },
    3,
  );
  assert.equal(
    (await pool.query("SELECT * FROM lw_subscriptions")).rows.length,
    1,
  );
});
test("push outcomes have bounded retries and expired subscriptions are removed", async () => {
  assert.equal(deliveryOutcome(201, 1), "accepted");
  assert.equal(deliveryOutcome(429, 1), "retry");
  assert.equal(deliveryOutcome(500, 3), "failed");
  assert.equal(deliveryOutcome(410, 1), "expired");
  process.env.VAPID_PUBLIC_KEY = "test";
  process.env.VAPID_PRIVATE_KEY = "test";
  process.env.VAPID_SUBJECT = "mailto:test@example.com";
  await pool.query(
    "INSERT INTO lw_deliveries(alert_id,subscription_id) SELECT a.id,s.id FROM lw_alerts a JOIN lw_subscriptions s ON a.user_id=s.user_id",
  );
  await deliverPending(async () => {
    throw { statusCode: 503 };
  });
  assert.equal(
    (await pool.query("SELECT status FROM lw_deliveries")).rows[0].status,
    "retry",
  );
  await pool.query(
    "UPDATE lw_deliveries SET next_attempt_at=now()-interval '1 minute'",
  );
  await deliverPending(async () => {
    throw { statusCode: 410 };
  });
  assert.equal(
    (await pool.query("SELECT * FROM lw_subscriptions")).rows.length,
    0,
  );
});
test("test push targets the requesting browser subscription", async () => {
  const endpoint = "https://fcm.googleapis.com/fcm/send/current-browser";
  const otherEndpoint = "https://fcm.googleapis.com/fcm/send/other-browser";
  const keys = { p256dh: "a".repeat(87), auth: "b".repeat(22) };
  for (const [url, user] of [
    [endpoint, 2],
    [otherEndpoint, 2],
    [otherEndpoint + "-private", 3],
  ]) {
    assert.equal(
      (
        await request(
          "/laptop-watch/subscriptions",
          "POST",
          { endpoint: url, keys },
          user,
        )
      ).status,
      200,
    );
  }
  assert.equal(
    (
      await request(
        "/laptop-watch/test-push",
        "POST",
        { endpoint: otherEndpoint + "-private" },
        2,
      )
    ).status,
    400,
  );
  assert.equal(
    (await request("/laptop-watch/test-push", "POST", { endpoint }, 2)).status,
    200,
  );
  const { rows } = await pool.query(
    "SELECT s.endpoint FROM lw_deliveries d JOIN lw_alerts a ON a.id=d.alert_id JOIN lw_subscriptions s ON s.id=d.subscription_id WHERE a.user_id=2 AND a.listing IS NULL",
  );
  assert.deepEqual(rows, [{ endpoint }]);
});
test("retailer retrieval retries transient errors but rejects permanent failures", async () => {
  process.env.FIRECRAWL_API_KEY = "test-only";
  let calls = 0;
  assert.equal(
    await retrieve("https://example.com", async () => {
      calls++;
      return calls === 1
        ? new Response("", { status: 503 })
        : Response.json({ success: true, data: { markdown: "verified" } });
    }),
    "verified",
  );
  assert.equal(calls, 2);
  calls = 0;
  await assert.rejects(() =>
    retrieve("https://example.com", async () => {
      calls++;
      return new Response("", { status: 403 });
    }),
  );
  assert.equal(calls, 1);
  calls = 0;
  assert.equal(
    await retrieve("https://example.com", async () => {
      calls++;
      return calls === 1
        ? Response.json({
            success: true,
            data: { metadata: { statusCode: 503 } },
          })
        : Response.json({ success: true, data: { markdown: "verified" } });
    }),
    "verified",
  );
  assert.equal(calls, 2);
  await assert.rejects(
    () =>
      retrieve("https://example.com", async () =>
        Response.json({
          success: true,
          data: { metadata: { statusCode: 403 } },
        }),
      ),
    /Retailer returned HTTP 403/,
  );
});
test("campaign sends alerts only to its configured owner", async () => {
  await pool.query(
    "INSERT INTO lw_follows(user_id,listing,target_cents,drop_percent,push_enabled) VALUES(1,'stealth64',400000,5,true),(3,'stealth64',400000,5,true)",
  );
  const before = (await pool.query("SELECT * FROM lw_alerts")).rows.length;
  await recordObservation(
    "stealth64",
    {
      price_cents: 420000,
      stock: "in_stock",
      seller: "MSI US",
      condition: "new",
    },
    "campaign-baseline",
    new Date(Date.now() - 1000),
    false,
    "owner@test.local",
  );
  await recordObservation(
    "stealth64",
    {
      price_cents: 309900,
      stock: "in_stock",
      seller: "MSI US",
      condition: "new",
    },
    "campaign-owner-only",
    new Date(),
    false,
    "owner@test.local",
  );
  const alerts = (
    await pool.query("SELECT * FROM lw_alerts ORDER BY id")
  ).rows.slice(before);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].user_id, 1);
  let sent = 0;
  await deliverPending(async () => {
    sent++;
    return { statusCode: 201 };
  }, "nobody@test.local");
  assert.equal(sent, 0);
});
test("discovered listings support history and targets; initial target alerts are owner-only and unchanged prices stay quiet", async () => {
  const item = {
    ...JSON.parse(
      await readFile(
        "artifacts/api-server/src/laptop-watch/catalog.json",
        "utf8",
      ),
    )[0],
    id: "found-test",
    sku: "TEST5090",
    specs: "RTX 5090 · 32GB RAM · 2TB",
  };
  await pool.query("INSERT INTO lw_listings(id,catalog) VALUES($1,$2)", [
    item.id,
    JSON.stringify(item),
  ]);
  const prefs = {
    target_cents: 320000,
    drop_percent: 3,
    target_alert: true,
    drop_alert: true,
    low_alert: true,
    restock_alert: false,
    push_enabled: true,
  };
  assert.equal(
    (await request("/laptop-watch/follows/found-test", "PUT", prefs)).status,
    200,
  );
  const offer = {
    price_cents: 310000,
    stock: "in_stock",
    condition: "new",
    seller: "B&H",
  };
  await recordObservation(
    item.id,
    offer,
    "discovered-first",
    new Date("2026-11-29T10:00:00Z"),
    false,
    "owner@test.local",
    true,
  );
  await recordObservation(
    item.id,
    offer,
    "discovered-repeat",
    new Date("2026-11-29T11:00:00Z"),
    false,
    "owner@test.local",
    true,
  );
  const alerts = (
    await pool.query("SELECT * FROM lw_alerts WHERE listing=$1", [item.id])
  ).rows;
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].message, /New verified offer within target/);
  assert.equal(
    (await request("/laptop-watch/listings/found-test/history")).status,
    200,
  );
});
test("PC history import is idempotent, never creates alerts and preserves newer verified observations", async () => {
  const catalog = JSON.parse(
    await readFile(
      "artifacts/api-server/src/laptop-watch/catalog.json",
      "utf8",
    ),
  );
  const rows = [
    {
      listing: "msi",
      price_cents: 260000,
      stock: "in_stock",
      seller: "MSI US",
      condition: "new",
      checked_at: "2025-01-01T00:00:00Z",
    },
  ];
  const alerts = (await pool.query("SELECT * FROM lw_alerts")).rows.length;
  assert.equal(await importHistory(pool, rows, catalog), 1);
  assert.equal(await importHistory(pool, rows, catalog), 0);
  assert.equal(
    (await snapshot(2)).listings.find((x) => x.id === "msi").latest.price_cents,
    230000,
  );
  assert.equal(
    (await pool.query("SELECT * FROM lw_alerts")).rows.length,
    alerts,
  );
  await assert.rejects(() =>
    importHistory(pool, [{ ...rows[0], price_cents: 2 }], catalog),
  );
});

test("scan audit covers no deal, price drop, duplicate, failure, recovery and automatic push without production data", async () => {
  const item = {
    id: "audit-synthetic",
    name: "TEST Lenovo Laptop",
    sku: "TEST-AUDIT",
    specs: "RTX 5080 · 32GB RAM · 1TB",
    retailer: "B&H",
    url: "https://www.bhphotovideo.com/c/product/123-REG/test.html",
  };
  await pool.query("INSERT INTO lw_listings(id,catalog) VALUES($1,$2)", [
    item.id,
    JSON.stringify(item),
  ]);
  await pool.query(
    "INSERT INTO lw_follows(user_id,listing,target_cents,drop_percent) VALUES(1,$1,270000,3)",
    [item.id],
  );
  await pool.query(
    "INSERT INTO lw_subscriptions(user_id,endpoint,keys) VALUES(1,'https://fcm.googleapis.com/audit-only',$1)",
    [JSON.stringify({ p256dh: "A".repeat(87), auth: "B".repeat(22) })],
  );
  const run = (
    await pool.query(
      "INSERT INTO lw_runs(status) VALUES('running') RETURNING id",
    )
  ).rows[0].id;
  const offer = {
    price_cents: 280000,
    stock: "in_stock",
    condition: "new",
    seller: "B&H",
  };
  async function record(key, price, minute) {
    const ctx = { runId: run, userId: 1, sourceKey: key };
    await planScan(ctx, item);
    await recordObservation(
      item.id,
      { ...offer, price_cents: price },
      "audit-" + key,
      new Date(`2026-12-01T00:${minute}:00Z`),
      false,
      "owner@test.local",
      true,
      ctx,
    );
    return ctx;
  }
  await record("baseline", 280000, "01");
  await record("qualifies", 269900, "02");
  await record("duplicate", 269900, "03");
  const broken = { runId: run, userId: 1, sourceKey: "failure" };
  await planScan(broken, item);
  await failScan(broken, "Synthetic retailer timeout");
  await record("recovery", 260000, "04");
  const sent = [];
  await deliverPending(async (_sub, payload) => {
    sent.push(JSON.parse(payload));
    return { statusCode: 201 };
  }, "owner@test.local");
  assert.equal(sent.length, 2);
  assert.equal(sent[0].url, item.url);
  assert.match(sent[0].body, /32GB RAM/);
  assert.match(sent[0].body, /Target: \$2700/);
  const results = (await scanHistory(1)).filter((x) => x.run_id === run);
  assert.equal(
    results.find((x) => x.source_key === "baseline").matching,
    false,
  );
  assert.equal(
    results.find((x) => x.source_key === "qualifies").notification_status,
    "Sent",
  );
  assert.equal(
    results.find((x) => x.source_key === "duplicate").notification_status,
    "Skipped",
  );
  assert.equal(
    results.find((x) => x.source_key === "duplicate").matching,
    true,
  );
  assert.equal(
    results.find((x) => x.source_key === "failure").price_cents,
    null,
  );
  assert.equal(results.find((x) => x.source_key === "failure").matching, null);
  assert.equal(
    results.find((x) => x.source_key === "recovery").previous_cents,
    269900,
  );
  assert.equal((await scanHistory(2)).length, 0);
  await pool.query("DELETE FROM lw_subscriptions WHERE endpoint=$1", [
    "https://fcm.googleapis.com/audit-only",
  ]);
});

test("7 AM summary: no-run warning, no-deal success, idempotence and retry recovery; synthetic sender only", async () => {
  process.env.VAPID_PUBLIC_KEY = "test";
  process.env.VAPID_PRIVATE_KEY = "test";
  process.env.VAPID_SUBJECT = "mailto:test@example.com";
  const before = (
    await pool.query("SELECT count(*)::int n FROM lw_observations")
  ).rows[0].n;
  assert.equal(
    await sendDailySummary(
      "owner@test.local",
      new Date("2026-12-03T01:29:59Z"),
      async () => ({ statusCode: 201 }),
    ),
    false,
  );
  await pool.query(
    "INSERT INTO lw_subscriptions(user_id,endpoint,keys) VALUES(1,'https://fcm.googleapis.com/summary-only',$1)",
    [JSON.stringify({ p256dh: "A".repeat(87), auth: "B".repeat(22) })],
  );
  const messages = [];
  const sender = async (_sub, payload) => {
    messages.push(JSON.parse(payload).body);
    return { statusCode: 201 };
  };
  await sendDailySummary(
    "owner@test.local",
    new Date("2026-12-03T01:30:00Z"),
    sender,
  );
  assert.match(messages.at(-1), /WARNING/);
  assert.equal(
    await sendDailySummary(
      "owner@test.local",
      new Date("2026-12-03T01:31:00Z"),
      sender,
    ),
    false,
  );
  const run = (
    await pool.query(
      "INSERT INTO lw_runs(status,started_at,finished_at) VALUES('ok','2026-12-03T22:00:00Z','2026-12-03T22:01:00Z') RETURNING id",
    )
  ).rows[0].id;
  for (const id of [
    "stealth64",
    "vector32",
    "bestbuy32",
    "legion32",
    "mac15",
    "mac18",
  ])
    await pool.query(
      `INSERT INTO lw_scan_results(run_id,user_id,source_key,listing,catalog,status,reason,checked_at,verified_at,matching,stock)
    SELECT $1,1,id,id,catalog,'success','No rule matched','2026-12-03T22:01:00Z','2026-12-03T22:01:00Z',false,'in_stock' FROM lw_listings WHERE id=$2`,
      [run, id],
    );
  await sendDailySummary(
    "owner@test.local",
    new Date("2026-12-04T01:30:00Z"),
    async () => {
      throw { statusCode: 503 };
    },
  );
  await pool.query(
    "UPDATE lw_deliveries SET next_attempt_at=now()-interval '1 minute' WHERE status='retry'",
  );
  await sendDailySummary(
    "owner@test.local",
    new Date("2026-12-04T02:31:00Z"),
    sender,
  );
  assert.match(messages.at(-1), /No deals matching your targets found today/);
  assert.match(messages.at(-1), /6 successful/);
  assert.equal(
    (await pool.query("SELECT count(*)::int n FROM lw_observations")).rows[0].n,
    before,
  );
  await pool.query("DELETE FROM lw_subscriptions WHERE endpoint=$1", [
    "https://fcm.googleapis.com/summary-only",
  ]);
});
