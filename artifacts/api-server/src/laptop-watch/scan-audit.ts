import { pool } from "@workspace/db";

export type ScanContext = { runId: number; userId: number; sourceKey: string };
export async function planScan(
  context: ScanContext,
  item: Record<string, unknown>,
) {
  await pool.query(
    `INSERT INTO lw_scan_results(run_id,user_id,source_key,listing,catalog,status,reason,target_cents)
    VALUES($1,$2,$3,$4,$5,'stale','Planned check has not completed',
    (SELECT target_cents FROM lw_follows WHERE user_id=$2 AND listing=$4)) ON CONFLICT DO NOTHING`,
    [
      context.runId,
      context.userId,
      context.sourceKey,
      item.id ?? null,
      JSON.stringify(item),
    ],
  );
}
export async function failScan(context: ScanContext, reason: string) {
  await pool.query(
    `UPDATE lw_scan_results SET status='failed',checked_at=now(),reason=$4,
    notification_reason='Skipped: current offer could not be verified',matching=NULL
    WHERE run_id=$1 AND user_id=$2 AND source_key=$3`,
    [context.runId, context.userId, context.sourceKey, reason],
  );
}
export async function scanHistory(userId: number) {
  const { rows } = await pool.query(
    `SELECT s.*, coalesce(d.outcomes,'[]'::jsonb) AS deliveries,
    CASE WHEN s.alert_id IS NULL THEN 'Skipped'
      WHEN d.accepted>0 THEN 'Sent'
      WHEN d.pending>0 THEN 'Pending'
      WHEN d.failed>0 THEN 'Failed' ELSE 'Skipped' END AS notification_status
    FROM lw_scan_results s LEFT JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object('status',status,'attempts',attempts,'http_status',last_status,'last_attempt_at',last_attempt_at)) outcomes,
      count(*) FILTER(WHERE status='accepted') accepted,
      count(*) FILTER(WHERE status IN ('pending','retry')) pending,
      count(*) FILTER(WHERE status IN ('failed','expired')) failed
      FROM lw_deliveries WHERE alert_id=s.alert_id
    ) d ON true WHERE s.user_id=$1 ORDER BY s.run_id DESC,s.id DESC LIMIT 200`,
    [userId],
  );
  return rows;
}
