CREATE TABLE IF NOT EXISTS pairing_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  consumed_at TEXT,
  consumed_by_device_id TEXT,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_pairing_codes_created_at
  ON pairing_codes (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_pairing_codes_expiry
  ON pairing_codes (expires_at, consumed_at, revoked_at);

CREATE TABLE IF NOT EXISTS sync_runs (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id),
  status TEXT NOT NULL CHECK (status IN ('running', 'success', 'failed', 'cancelled')),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  client_version TEXT,
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sync_runs_device_started
  ON sync_runs (device_id, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_sync_runs_started
  ON sync_runs (started_at DESC);
