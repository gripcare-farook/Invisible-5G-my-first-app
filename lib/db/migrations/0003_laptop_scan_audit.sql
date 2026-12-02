BEGIN;
CREATE TABLE IF NOT EXISTS lw_scan_results (
 id serial PRIMARY KEY, run_id integer NOT NULL REFERENCES lw_runs(id), user_id integer NOT NULL REFERENCES users(id),
 source_key text NOT NULL, listing text REFERENCES lw_listings(id), catalog jsonb NOT NULL,
 checked_at timestamptz NOT NULL DEFAULT now(), verified_at timestamptz,
 status text NOT NULL CHECK(status IN ('success','failed','stale')), reason text NOT NULL,
 price_cents integer, previous_cents integer, target_cents integer, change_percent numeric,
 stock text, matching boolean, notification_reason text NOT NULL DEFAULT 'Check not completed',
 alert_id integer REFERENCES lw_alerts(id), UNIQUE(run_id,user_id,source_key)
);
CREATE INDEX IF NOT EXISTS lw_scan_user_time ON lw_scan_results(user_id,checked_at DESC);
CREATE TABLE IF NOT EXISTS lw_daily_summaries (
 user_id integer NOT NULL REFERENCES users(id), report_date date NOT NULL,
 alert_id integer REFERENCES lw_alerts(id), created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(user_id,report_date)
);
ALTER TABLE lw_alerts ADD COLUMN IF NOT EXISTS product_url text;
ALTER TABLE lw_deliveries ADD COLUMN IF NOT EXISTS last_attempt_at timestamptz;
COMMIT;
