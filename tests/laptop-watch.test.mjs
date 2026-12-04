import test from "node:test";
import assert from "node:assert/strict";
import { secureDatabaseUrl } from "../lib/db/src/connection.mjs";
import {
  dailyWindow,
  nextScheduledScan,
} from "../artifacts/api-server/src/laptop-watch/schedule.ts";
import { evaluateDeal } from "../artifacts/api-server/src/laptop-watch/decision.ts";
test("summary time is 7 AM IST; deployed schedule has an explicit end; TLS stays strict", () => {
  assert.equal(dailyWindow(new Date("2026-11-30T01:29:59Z")), null);
  assert.equal(
    dailyWindow(new Date("2026-11-30T01:30:00Z")).end.toISOString(),
    "2026-11-30T01:30:00.000Z",
  );
  assert.equal(nextScheduledScan(new Date("2026-11-30T22:00:00Z")), "2026-12-01T14:00:00.000Z");
  assert.equal(nextScheduledScan(new Date("2026-12-01T09:00:00Z")), "2026-12-01T14:00:00.000Z");
  assert.equal(nextScheduledScan(new Date("2026-12-01T22:00:00Z")), "2026-12-02T14:00:00.000Z");
  assert.equal(nextScheduledScan(new Date("2026-12-10T17:59:59Z")), "2026-12-10T18:00:00.000Z");
  assert.equal(nextScheduledScan(new Date("2026-12-10T18:00:00Z")), null);
  assert.equal(nextScheduledScan(new Date("2026-12-10T18:30:00Z")), null);
  const url = new URL(
    secureDatabaseUrl(
      "postgres://test:fake@db.neon.tech/db?sslmode=require&uselibpqcompat=true",
    ),
  );
  assert.equal(url.searchParams.get("sslmode"), "verify-full");
  assert.equal(url.searchParams.has("uselibpqcompat"), false);
});
test("matching unchanged target stays visible but skips repeat push; out of stock cannot match", () => {
  const p = {
    target_cents: 270000,
    drop_percent: 3,
    target_alert: true,
    drop_alert: true,
    low_alert: true,
    restock_alert: false,
  };
  const old = {
    price_cents: 280000,
    stock: "in_stock",
    condition: "new",
    seller: "B&H",
  };
  const deal = { ...old, price_cents: 269900 };
  assert.equal(evaluateDeal(deal, [old], p).matching, true);
  assert.ok(evaluateDeal(deal, [old], p).reasons.length);
  const repeat = evaluateDeal(deal, [deal, old], p);
  assert.equal(repeat.matching, true);
  assert.equal(repeat.reasons.length, 0);
  assert.match(repeat.reason, /Duplicate/);
  assert.equal(
    evaluateDeal({ ...deal, stock: "out_of_stock" }, [old], p).matching,
    false,
  );
});
import { readFileSync } from "node:fs";
import {
  parsePage,
  alertReasons,
} from "../artifacts/api-server/src/laptop-watch/rules.ts";
import { compareIndiaUsa } from "../artifacts/api-server/src/laptop-watch/cross-border.ts";
import { campaignConfig } from "../artifacts/api-server/src/laptop-watch/campaign.ts";
import {
  candidateUrl,
  discoverListing,
  searchCandidates,
  targetFor,
} from "../artifacts/api-server/src/laptop-watch/discovery.ts";
test("confirmed targets differ by installed RAM and MacBook has no fixed target", () => {
  for (const [specs, target] of [
    ["RTX 5090 · 32GB RAM · 1TB", 320000],
    ["RTX 5080 · 32GB RAM · 2TB", 270000],
    ["RTX 5090 · 64GB RAM · 2TB", 360000],
    ["RTX 5080 · 64GB RAM · 1TB", 310000],
    ["M5 Pro · 48GB RAM · 2TB", null],
  ])
    assert.equal(targetFor(specs), target);
  assert.throws(() => targetFor("RTX 5090 · 64GB RAM", '{"5090-64":-1}'));
});
test("discovery rejects desktops, wrong brands, RAM capacity claims, non-product and foreign URLs", async () => {
  const url = "https://www.bhphotovideo.com/c/product/123-REG/test.html";
  const page =
    '# Lenovo 16" Gaming Laptop\n\nMFR #TEST64\n\nKey Features\n- 64GB DDR5 RAM | 1TB M.2 NVMe SSD\n- NVIDIA GeForce RTX 5090\nShow More\n\n$3,100.00\n\nIn Stock\n\nChat\n';
  assert.equal(discoverListing(url, page).profile, "5090");
  assert.equal(discoverListing(url, page.replace("1TB", "2 x 2TB")), null);
  assert.match(
    discoverListing(url, page.replace("64GB", "32GB").replace("1TB", "2TB"))
      .specs,
    /32GB RAM · 2TB/,
  );
  for (const bad of [
    page.replace("Gaming Laptop", "Desktop with Laptop GPU"),
    page.replace("Lenovo", "UnknownBrand"),
    page.replace("64GB DDR5 RAM", "16GB DDR5 RAM, up to 64GB supported"),
    page.replace("1TB", "512GB"),
    page.replace("1TB", "4TB"),
  ])
    assert.equal(discoverListing(url, bad), null);
  assert.equal(
    candidateUrl("https://evil.example/c/product/123-REG/test.html"),
    null,
  );
  assert.equal(candidateUrl(url + "/reviews"), null);
  assert.equal(
    candidateUrl("http://www.bhphotovideo.com/c/product/123-REG/test.html"),
    null,
  );
  assert.deepEqual(
    await searchCandidates("laptop", async () =>
      Response.json({
        success: true,
        data: { web: [{ url }, { url }, { url: "https://evil.example" }] },
      }),
    ),
    [url],
  );
  const env = {
    LW_CAMPAIGN: "black-friday-2026",
    LW_DISCOVERY: "1",
    LW_LISTING_IDS: "msi,newegg16,mac18",
    LW_OWNER_EMAIL: "owner@test.local",
  };
  assert.equal(
    campaignConfig(env, new Date("2026-11-27T12:29:59Z")).active,
    true,
  );
  assert.equal(
    campaignConfig(env, new Date("2026-11-27T12:30:00Z")).active,
    false,
  );
});
test("holiday campaign includes seven core listings and ends at December 10 IST", () => {
  const env = {
    LW_CAMPAIGN: "holiday-2026",
    LW_OWNER_EMAIL: "owner@test.local",
  };
  assert.equal(
    campaignConfig(env, new Date("2026-11-29T05:00:00Z")).ids.length,
    7,
  );
  assert.equal(
    campaignConfig(env, new Date("2026-12-10T18:29:59Z")).active,
    true,
  );
  assert.equal(
    campaignConfig(env, new Date("2026-12-10T18:30:00Z")).active,
    false,
  );
});
test("temporary campaign runs only in the two approved overnight windows", () => {
  const env = {
    LW_CAMPAIGN: "black-friday-2026",
    LW_LISTING_IDS: "msi,newegg16,mac18",
    LW_OWNER_EMAIL: "owner@example.com",
  };
  for (const [time, active] of [
    ["2026-11-26T13:59:59Z", false],
    ["2026-11-26T14:00:00Z", true],
    ["2026-11-27T04:59:59Z", true],
    ["2026-11-27T05:00:00Z", false],
    ["2026-11-27T14:00:00Z", true],
    ["2026-11-28T04:59:59Z", true],
    ["2026-11-28T05:00:00Z", false],
    ["2027-11-26T14:00:00Z", false],
  ])
    assert.equal(campaignConfig(env, new Date(time)).active, active, time);
  assert.equal(campaignConfig({}), null);
  assert.throws(() => campaignConfig({ ...env, LW_OWNER_EMAIL: "" }));
  assert.throws(() =>
    campaignConfig({ ...env, LW_LISTING_IDS: "msi,msi,mac18" }),
  );
  assert.throws(() => campaignConfig({ ...env, LW_CAMPAIGN: "unknown" }));
});
const catalog = JSON.parse(
  readFileSync(
    new URL(
      "../artifacts/api-server/src/laptop-watch/catalog.json",
      import.meta.url,
    ),
  ),
);
const page = (id) =>
  JSON.parse(
    readFileSync(
      new URL(`./fixtures/laptop-watch/${id}.json`, import.meta.url),
    ),
  ).markdown;
for (const [id, price, stock] of [
  ["msi", 229900, "out_of_stock"],
  ["newegg16", 270500, "in_stock"],
  ["legion32", null, "discontinued"],
  ["bestbuy32", null, "out_of_stock"],
  ["vector64", null, "out_of_stock"],
  ["mac15", 309900, "in_stock"],
  ["mac18", 326900, "in_stock"],
  ["vector32", 269900, "in_stock"],
  ["stealth64", 309900, "in_stock"],
]) {
  test(`exact ${id} primary offer fixture`, () => {
    const result = parsePage(
      catalog.find((x) => x.id === id),
      page(id),
    );
    assert.equal(result.price_cents, price);
    assert.equal(result.stock, stock);
    if (id === "newegg16") assert.equal(result.seller, "CompDepot");
  });
}
test("reject blocked, wrong SKU and RAM", () => {
  assert.throws(() => parsePage(catalog[0], "Verify you are human"));
  assert.throws(() =>
    parsePage(
      catalog.find((x) => x.id === "mac18"),
      page("mac15"),
    ),
  );
  assert.throws(() =>
    parsePage(catalog[0], page("msi").replaceAll("16GB", "32GB")),
  );
});
test("GPU memory cannot masquerade as system RAM; SSD and GPU variants fail closed", () => {
  assert.throws(() =>
    parsePage(
      catalog[0],
      page("msi").replace("16GB (8Gx2) DDR5", "32GB (16Gx2) DDR5"),
    ),
  );
  assert.throws(() =>
    parsePage(catalog[0], page("msi").replaceAll("1TB", "2TB")),
  );
  assert.throws(() =>
    parsePage(
      catalog.find((x) => x.id === "mac15"),
      page("mac15").replaceAll("16-Core GPU", "20-Core GPU"),
    ),
  );
});
const offer = (
  price,
  stock = "in_stock",
  seller = "MSI US",
  condition = "new",
) => ({ price_cents: price, stock, seller, condition });
const pref = {
  target_cents: 240000,
  drop_percent: 3,
  target_alert: true,
  drop_alert: true,
  low_alert: true,
  restock_alert: true,
};
test("baseline and unchanged prices do not alert", () => {
  assert.deepEqual(alertReasons(offer(230000), [], pref), []);
  assert.deepEqual(alertReasons(offer(230000), [offer(230000)], pref), []);
});
test("target crossing, drop and historical low merge", () => {
  assert.deepEqual(alertReasons(offer(230000), [offer(250000)], pref), [
    "Target reached",
    "Price dropped 8.0%",
    "New low in our tracked history",
  ]);
});
test("restock includes current price and target status", () => {
  assert.match(
    alertReasons(offer(230000), [offer(230000, "out_of_stock")], pref).join(
      " ",
    ),
    /Back in stock.*2,300.00.*within target/,
  );
});
test("seller/condition change establishes baseline; non-new and unavailable cannot be deals", () => {
  for (const next of [
    offer(200000, "in_stock", "Other"),
    offer(200000, "in_stock", "MSI US", "non_new"),
    offer(200000, "unknown"),
    offer(200000, "out_of_stock"),
  ])
    assert.deepEqual(alertReasons(next, [offer(250000)], pref), []);
});
test("known stock survives unknown; historical low considers entire comparable history", () => {
  assert.match(
    alertReasons(
      offer(230000),
      [offer(230000, "unknown"), offer(230000, "out_of_stock")],
      pref,
    )[0],
    /Back in stock/,
  );
  assert.ok(
    !alertReasons(offer(230000), [offer(250000), offer(220000)], pref).includes(
      "New low in our tracked history",
    ),
  );
});

const indiaOffer = (overrides = {}) => ({
  sourceUrl: "https://shop.example.in/laptop",
  retailer: "India Shop",
  seller: "India Shop",
  regionalSku: "IN-SKU-1",
  configuration: { ram: "32GB", storage: "1TB", gpu: "RTX 5070" },
  configurationEvidenceUrl: "https://manufacturer.example/specs",
  condition: "new",
  purchasable: true,
  pricePaise: 20000000,
  checkedAt: new Date().toISOString(),
  warranty: "India warranty",
  ...overrides,
});
const costLine = (amountPaise, certainty = "confirmed") => ({
  amountPaise,
  certainty,
  sourceUrl: "https://source.example/cost",
  checkedAt: new Date().toISOString(),
  ...(certainty === "not_applicable"
    ? { note: "Confirmed not applicable" }
    : {}),
});
const costs = (overrides = {}) => ({
  productUsdCents: 100000,
  productCondition: "new",
  productWarranty: "US warranty only",
  productSourceUrl: "https://shop.example.com/laptop",
  productCheckedAt: new Date().toISOString(),
  salesTaxUsdCents: costLine(0),
  usShippingUsdCents: costLine(0, "not_applicable"),
  usdInrPaisePerUsd: 8000,
  exchangeRateSourceUrl: "https://fx.example/rate",
  exchangeRateCheckedAt: new Date().toISOString(),
  forexFeePaise: costLine(0),
  deliveryToIndiaPaise: costLine(0),
  customsAndDutiesPaise: costLine(0),
  otherAcquisitionPaise: costLine(0),
  ...overrides,
});
const compare = (offers, acquisitionCosts) =>
  compareIndiaUsa(
    { ram: "32GB", storage: "1TB", gpu: "RTX 5070" },
    offers,
    acquisitionCosts,
    60 * 60 * 1000,
  );
test("India-US 30% uses lowest comparable India total and complete US INR cost", () => {
  const result = compare(
    [
      indiaOffer({ pricePaise: 21000000 }),
      indiaOffer({ pricePaise: 20000000, retailer: "Cheaper India Shop" }),
    ],
    costs({
      salesTaxUsdCents: costLine(5000),
      usShippingUsdCents: costLine(2500),
      usdInrPaisePerUsd: 8000,
      forexFeePaise: costLine(100000),
      deliveryToIndiaPaise: costLine(500000),
      customsAndDutiesPaise: costLine(1000000),
    }),
  );
  assert.equal(result.indiaPricePaise, 20000000);
  assert.equal(result.usaTotalPaise, 10200000);
  assert.equal(result.savingsPercent, 49);
  assert.equal(result.meetsThirtyPercent, true);
  assert.equal(result.status, "confirmed");
});
test("estimated costs show estimated savings but never confirmed 30%", () => {
  const result = compare(
    [indiaOffer()],
    costs({
      deliveryToIndiaPaise: costLine(100000, "estimated"),
    }),
  );
  assert.equal(result.status, "estimated");
  assert.equal(result.meetsThirtyPercent, false);
  assert.equal(result.savingsPercent, 59.5);
});
test("unknown costs, non-comparable condition/SKU, and crossed-out prices cannot create 30% claim", () => {
  assert.equal(
    compare(
      [indiaOffer()],
      costs({
        customsAndDutiesPaise: {
          amountPaise: null,
          certainty: "unknown",
          sourceUrl: null,
          checkedAt: null,
        },
      }),
    ).status,
    "insufficient_data",
  );
  assert.equal(
    compare(
      [
        indiaOffer({
          configuration: { ram: "32GB", storage: "2TB", gpu: "RTX 5070" },
        }),
      ],
      costs(),
    ).status,
    "insufficient_data",
  );
  assert.equal(
    compare([indiaOffer({ condition: "open_box" })], costs()).status,
    "insufficient_data",
  );
  assert.equal(
    compare([indiaOffer({ purchasable: false })], costs()).status,
    "insufficient_data",
  );
});
test("explicitly non-applicable costs are allowed; savings below 30% stay below the rule", () => {
  const result = compare(
    [indiaOffer({ pricePaise: 10000000 })],
    costs({
      salesTaxUsdCents: costLine(0, "not_applicable"),
      usShippingUsdCents: costLine(0, "not_applicable"),
      deliveryToIndiaPaise: costLine(0, "not_applicable"),
      customsAndDutiesPaise: costLine(0, "not_applicable"),
    }),
  );
  assert.equal(result.savingsPercent, 20);
  assert.equal(result.meetsThirtyPercent, false);
});
test("stale India/US evidence and unsubstantiated zero customs cannot qualify", () => {
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  const staleIndia = compareIndiaUsa(
    { ram: "32GB", storage: "1TB", gpu: "RTX 5070" },
    [indiaOffer({ checkedAt: old })],
    costs(),
    60 * 60 * 1000,
  );
  assert.equal(staleIndia.status, "insufficient_data");

  const noCustomsEvidence = compare(
    [indiaOffer()],
    costs({
      customsAndDutiesPaise: {
        amountPaise: 0,
        certainty: "not_applicable",
        sourceUrl: null,
        checkedAt: null,
        note: "Assumed zero because a friend is carrying it",
      },
    }),
  );
  assert.equal(noCustomsEvidence.status, "insufficient_data");
});

// Retailer Cyber Week headers must not hide the exact product; replacements stay rejected.
test("B&H promotion heading cannot override primary product identity", () => {
  const item = catalog.find(x => x.id === "mac18");
  assert.equal(parsePage(item, "# Cyber Week\n\n" + page("mac18")).price_cents, parsePage(item, page("mac18")).price_cents);
  assert.throws(() => parsePage(item, page("mac18").replaceAll("Z1ML00050", "Z1ML0005A")), /SKU mismatch/);
});

test("replacement Lenovo SKUs retain exact identity and ignore struck-out list prices", () => {
  for (const [id, gpu, price] of [["legion5080new", "5080", 399900], ["legion5090new", "5090", 519900]]) {
    const item = catalog.find(x => x.id === id);
    const markdown = `# Lenovo 16" Legion Pro 7i Gaming Laptop\n\nMFR #${item.sku}\nKey Features\n32GB of DDR5 RAM | 2TB M.2 SSD Storage\nNVIDIA GeForce RTX ${gpu}\nShow More\nIn Stock\n$${(price/100).toFixed(2)}\n~~$5999.00~~\nChat\n`;
    assert.equal(parsePage(item, markdown).price_cents, price);
    assert.throws(() => parsePage(item, markdown.replace(item.sku, "OTHER-SKU")), /SKU mismatch/);
  }
});

 test("MSI 5090 core listing verifies exact factory 64GB SKU", () => {
  const item = catalog.find(x => x.id === "stealth5090");
  const fixture = page("stealth64").replaceAll("A3XWIG-009US", "A3XWJG-006US").replaceAll("5080", "5090");
  assert.equal(parsePage(item, fixture).stock, "in_stock");
  assert.throws(() => parsePage(item, page("stealth64")), /Product heading missing|SKU mismatch/);
  assert.ok(campaignConfig({ LW_CAMPAIGN: "holiday-2026", LW_OWNER_EMAIL: "owner@test.local" }, new Date("2026-12-04T00:00:00Z")).ids.includes(item.id));
});
