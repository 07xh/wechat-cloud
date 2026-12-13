CREATE TABLE IF NOT EXISTS wechat_attachments (
  id TEXT PRIMARY KEY,
  dedup_key TEXT NOT NULL UNIQUE,
  device_id TEXT NOT NULL REFERENCES devices(id),
  chat_id TEXT NOT NULL,
  msg_id TEXT NOT NULL,
  source_message_at INTEGER NOT NULL,
  file_sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes BETWEEN 5 AND 5242880),
  r2_key TEXT NOT NULL UNIQUE,
  ticktick_project_id TEXT NOT NULL,
  ticktick_task_id TEXT NOT NULL,
  marker TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('uploading','pending','needs_confirm','writeback_verified','cleaned','needs_reupload')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  upload_until INTEGER,
  comment_attempt_at INTEGER,
  verified_comment_id TEXT,
  verified_at INTEGER,
  cleaned_at INTEGER,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS idx_wechat_attachments_status_exp
  ON wechat_attachments(status, expires_at);
CREATE TABLE IF NOT EXISTS wechat_attachment_task_leases (
  task_id TEXT PRIMARY KEY,
  attachment_id TEXT NOT NULL REFERENCES wechat_attachments(id),
  lease TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL
);
