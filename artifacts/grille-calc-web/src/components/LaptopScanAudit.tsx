export type ScanResult = {
  id: number;
  run_id: number;
  source_key: string;
  checked_at: string;
  verified_at: string | null;
  catalog: { name: string; specs?: string; retailer: string; url: string };
  status: string;
  reason: string;
  price_cents: number | null;
  previous_cents: number | null;
  target_cents: number | null;
  change_percent: number | string | null;
  stock: string | null;
  matching: boolean | null;
  notification_status: string;
  notification_reason: string;
  deliveries: {
    status: string;
    attempts: number;
    http_status: number | null;
    last_attempt_at: string | null;
  }[];
};
const time = (s: string | null) =>
  s
    ? new Date(s).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) + " IST"
    : "Not verified";
const price = (n: number | null) =>
  n === null ? "Not verified" : `$${(n / 100).toFixed(2)}`;
export function LaptopScanAudit({
  rows,
  next,
}: {
  rows: ScanResult[];
  next: string | null;
}) {
  const latest = rows.filter((x) => x.run_id === rows[0]?.run_id);
  return (
    <section
      className="border rounded-lg p-4 space-y-3"
      aria-label="Detailed scan results"
    >
      <h2 className="font-semibold">Detailed scan results</h2>
      <p>
        Next configured scan:{" "}
        {next
          ? time(next)
          : "No future scan configured — schedule review required"}
      </p>
      <p>
        Latest scan: {latest.filter((x) => x.status === "success").length}{" "}
        checked · {latest.filter((x) => x.matching).length} matching deals ·{" "}
        {latest.filter((x) => x.status === "failed").length} failed ·{" "}
        {latest.filter((x) => x.status === "stale").length} incomplete/stale
      </p>
      <p className="text-xs">
        Sent means accepted by the push provider, not confirmed on your phone.
        Failed/incomplete scans cannot establish “No Deal”. Prices below belong
        to their scan time, not necessarily the current market.
      </p>
      {!rows.length && (
        <p>
          No detailed scans recorded yet. Earlier checks are not backfilled with
          invented decisions.
        </p>
      )}
      <div className="max-h-[36rem] overflow-auto space-y-3">
        {rows.map((row) => (
          <article
            key={row.id}
            className="border rounded p-3 text-sm space-y-1"
          >
            <h3 className="font-semibold">
              {row.catalog.name} ·{" "}
              {row.catalog.specs ?? "Configuration unverified"}
            </h3>
            <p>
              Scan #{row.run_id} · {time(row.checked_at)} ·{" "}
              {row.catalog.retailer}
            </p>
            <p>
              {row.status.toUpperCase()} ·{" "}
              {row.status !== "success"
                ? "Unknown deal status"
                : row.matching
                  ? "Matching Deal"
                  : "No Deal"}{" "}
              · {row.stock ?? "Stock unverified"}
            </p>
            <p>
              Verified price: {price(row.price_cents)} · Target:{" "}
              {row.target_cents === null
                ? "No fixed target"
                : price(row.target_cents)}{" "}
              · Previous: {price(row.previous_cents)} · Change:{" "}
              {row.change_percent === null
                ? "Not comparable"
                : Number(row.change_percent).toFixed(2) + "%"}
            </p>
            <p>
              Verified at: {time(row.verified_at)} · {row.reason}
            </p>
            <p>
              Notification: {row.notification_status} —{" "}
              {row.notification_reason}
            </p>
            {row.deliveries.map((d, i) => (
              <p key={i} className="text-xs">
                Device {i + 1}: {d.status}, {d.attempts} attempt(s), HTTP{" "}
                {d.http_status ?? "—"}, last attempt {time(d.last_attempt_at)}
              </p>
            ))}
            <a
              className="underline"
              href={row.catalog.url}
              target="_blank"
              rel="noopener noreferrer"
            >
              Exact retailer page
            </a>
          </article>
        ))}
      </div>
    </section>
  );
}
