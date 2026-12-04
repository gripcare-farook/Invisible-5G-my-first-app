// Approved cumulative allowance: original 600 + 350 through Dec 10. Never reset usage.
export async function reserveCredits(client: {
  query(sql: string): Promise<{ rowCount: number | null }>;
}) {
  // Two basic credits cover a scrape plus its possible retry.
  return Boolean((await client.query(
    "UPDATE lw_discovery_state SET reserved_credits=reserved_credits+2 WHERE id='holiday-2026' AND reserved_credits+2<=950 RETURNING id",
  )).rowCount);
}
