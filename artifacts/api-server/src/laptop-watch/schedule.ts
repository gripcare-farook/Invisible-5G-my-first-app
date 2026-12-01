// Mirrors the READ-ONLY verified Render schedule. Change only with an approved scheduler change.
export function nextScheduledScan(now = new Date()) {
  for (let day = 1; day <= 10; day++)
    for (const hour of [6, 7, 8, 9, 14, 15, 16, 17, 18, 19, 20, 21, 22]) {
      const date = new Date(Date.UTC(2026, 11, day, hour));
      // Render's command skips invocations from midnight IST on December 11.
      if (date >= new Date("2026-12-10T18:30:00Z")) return null;
      if (date > now) return date.toISOString();
    }
  return null;
}
// Latest completed reporting window ends at 07:00 IST. Early invocations never send early.
export function dailyWindow(now = new Date()) {
  const local = new Date(now.getTime() + 330 * 60000);
  if (local.getUTCHours() < 7) return null;
  const date = local.toISOString().slice(0, 10);
  const end = new Date(date + "T01:30:00Z");
  return { date, end, start: new Date(end.getTime() - 86400000) };
}
