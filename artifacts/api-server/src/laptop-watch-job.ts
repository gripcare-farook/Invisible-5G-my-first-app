import { pool } from "@workspace/db";
import { runChecks } from "./laptop-watch/worker";
import { sendDailySummary } from "./laptop-watch/daily-summary";
const job = process.argv.includes("--daily-summary")
  ? () => {
      const email = process.env.LW_OWNER_EMAIL?.trim().toLowerCase();
      if (!email) throw new Error("Summary owner required");
      return sendDailySummary(email);
    }
  : runChecks;
Promise.resolve()
  .then(async () => {
    await job();
  })
  .catch(() => {
    console.error(
      "Laptop Watch job failed; inspect monitoring status and server secrets.",
    );
    process.exitCode = 1;
  })
  .finally(() => pool.end());
