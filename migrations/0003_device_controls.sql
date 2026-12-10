CREATE TABLE IF NOT EXISTS device_controls (
  device_id TEXT PRIMARY KEY REFERENCES devices(id),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  policy_json TEXT NOT NULL,
  groups_json TEXT NOT NULL,
  requested_run INTEGER NOT NULL DEFAULT 0 CHECK (requested_run >= 0),
  claimed_run INTEGER NOT NULL DEFAULT 0 CHECK (claimed_run >= 0),
  applied_revision INTEGER NOT NULL DEFAULT 0 CHECK (applied_revision >= 0),
  device_state TEXT,
  last_contact_at TEXT NOT NULL,
  last_run_json TEXT,
  group_metrics_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_device_controls_contact
  ON device_controls (last_contact_at DESC);
