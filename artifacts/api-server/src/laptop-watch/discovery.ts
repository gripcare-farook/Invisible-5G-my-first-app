import { createHash } from "node:crypto";
import { parsePage, type Listing } from "./rules";

// Search finds candidates, never evidence. Only a fresh exact product page can qualify.
export const profiles = [
  { id: "5090", query: 'laptop "RTX 5090" ("32GB" OR "64GB")', target: 320000 },
  { id: "5080", query: 'laptop "RTX 5080" ("32GB" OR "64GB")', target: 270000 },
  {
    id: "mac",
    query: '"MacBook Pro" "14" "M5 Pro" "48GB" ("1TB" OR "2TB")',
    target: null,
  },
] as const;
export function targetFor(
  specs: string,
  raw = process.env.LW_TARGETS_JSON,
): number | null {
  const defaults: Record<string, number | null> = {
    "5090-32": 320000,
    "5080-32": 270000,
    "5090-64": 360000,
    "5080-64": 310000,
    mac: null,
  };
  const values = raw
    ? (JSON.parse(raw) as Record<string, number | null>)
    : defaults;
  const gpu = /RTX (5080|5090)\b/.exec(specs)?.[1];
  const ram = /\b(32|64)GB RAM\b/.exec(specs)?.[1];
  const key = gpu && ram ? `${gpu}-${ram}` : "mac";
  const target = values[key];
  if (key === "mac") return null;
  if (
    typeof target !== "number" ||
    !Number.isSafeInteger(target) ||
    target < 10000 ||
    target > 2000000
  )
    throw new Error("Invalid configured target");
  return target;
}
export function candidateUrl(raw: string): string | null {
  try {
    const u = new URL(raw);
    if (
      u.protocol !== "https:" ||
      u.username ||
      u.password ||
      u.port ||
      !["www.bhphotovideo.com", "bhphotovideo.com"].includes(u.hostname) ||
      !/^\/c\/product\/\d+-REG\/[^/]+\.html$/.test(u.pathname)
    )
      return null;
    u.hostname = "www.bhphotovideo.com";
    u.search = "";
    u.hash = "";
    return u.toString();
  } catch {
    return null;
  }
}
export function discoverListing(
  url: string,
  markdown: string,
): (Listing & { id: string; profile: string }) | null {
  const safe = candidateUrl(url);
  if (!safe) return null;
  const heading = /^# ([^\n]+)/m.exec(markdown);
  if (
    !heading ||
    !/\bLaptop\b|MacBook Pro/i.test(heading[1]!) ||
    /\bdesktop\b|\bmini\s*PC\b|\bNUC\b|graphics card|eGPU/i.test(heading[1]!) ||
    !/^(?:MSI|Dell|ASUS|Acer|Lenovo|Apple)\b/i.test(heading[1]!)
  )
    return null;
  const primary = markdown
    .slice(heading.index)
    .split(/\n(?:## |#### Recommended|Chat\n)/)[0]!;
  const sku = /MFR\s*#([A-Za-z0-9._-]+)/.exec(primary)?.[1];
  const features =
    /Key Features\s*\n([\s\S]*?)(?:Show\s+More|More Details)/i.exec(
      primary,
    )?.[1] ?? "";
  if (!sku || !features || /used|refurbished|open.box/i.test(heading[1]!))
    return null;
  const storage = /\b([1-9]\d*)\s*TB\b/.exec(features)?.[1];
  if (/\b[2-9]\s*[x×]\s*\d+\s*TB|\b\d+\s*TB\s*[x×]\s*[2-9]/i.test(features))
    return null;
  if (!storage || !["1", "2"].includes(storage)) return null;
  const gpu = /\bRTX\s+(5080|5090)\b/.exec(features)?.[1];
  const isMac =
    /MacBook Pro/i.test(heading[1]!) &&
    /\b14(?:\.2)?["″]/.test(heading[1]!) &&
    /M5\s+Pro/i.test(features) &&
    /48\s*GB\s+(?:Unified\s+)?(?:RAM|Memory)/i.test(features);
  const installedRam =
    /\b(32|64)\s*GB\s+(?:of\s+)?DDR\d(?:-\d+)?\s+(?:RAM|Memory)/i.exec(
      features,
    )?.[1];
  if (!isMac && (!gpu || !installedRam || /\bApple\b/i.test(heading[1]!)))
    return null;
  const cpuCores = /(\d+)[- ]Core CPU/i.exec(features)?.[1];
  const gpuCores = /(\d+)[- ]Core GPU/i.exec(features)?.[1];
  if (isMac && (!cpuCores || !gpuCores)) return null;
  const profile = isMac ? "mac" : gpu!;
  const ram = isMac ? "48" : installedRam!;
  const item = {
    id:
      "found-" +
      createHash("sha256")
        .update(safe + "|" + sku)
        .digest("hex")
        .slice(0, 20),
    name: heading[1]!,
    sku,
    retailer: "B&H",
    url: safe,
    profile,
    specs: `${isMac ? "M5 Pro" : "RTX " + gpu} · ${ram}GB RAM · ${storage}TB${isMac ? ` · ${cpuCores}-core CPU / ${gpuCores}-core GPU` : ""}`,
    identity: [sku],
    required: [ram + "GB", storage + "TB", isMac ? "M5 Pro" : "RTX " + gpu],
    note: "Discovered offer; exact configuration verified from the retailer product page. History covers only our saved checks.",
  };
  parsePage(item, markdown); // Reject missing/ambiguous primary offer before saving a candidate.
  return item;
}

export async function searchCandidates(
  query: string,
  fetcher = fetch,
): Promise<string[]> {
  const response = await fetcher("https://api.firecrawl.dev/v2/search", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.FIRECRAWL_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      query:
        query +
        ' (MSI OR Dell OR ASUS OR Acer OR Lenovo OR Apple) -desktop -NUC -"mini PC" site:bhphotovideo.com/c/product',
      limit: 5,
      sources: ["web"],
    }),
    signal: AbortSignal.timeout(45000),
  });
  if (!response.ok) throw new Error("Retailer discovery failed");
  const body = (await response.json()) as {
    success?: boolean;
    data?: { web?: { url?: string }[] };
  };
  if (!body.success || !Array.isArray(body.data?.web))
    throw new Error("Retailer discovery response invalid");
  return [
    ...new Set(
      body.data.web.flatMap((x) => {
        const url = candidateUrl(x.url ?? "");
        return url ? [url] : [];
      }),
    ),
  ];
}
