# P0 private attachment relay: staging only

This branch contains the relay HTTP API, storage migration, source-association validator hook and append-only comment coordinator, plus an opt-in Windows transport helper. It does not change the running Windows integration or register a ChatGPT MCP tool. No production binding, route, cron or secret is included. Do not enable live group capture or automatic TickTick writeback from this branch.

## Trust boundaries

- Use HTTPS on the verified custom hostname. Keep bucket private and configure the Worker binding as ATTACHMENTS. Bind a clean staging D1 and apply migrations in order, then bind an empty test R2 bucket. Give Dot a separate random ATTACHMENTS_DOT_TOKEN and set ATTACHMENTS_ALLOWED_GROUPS to a device-to-group-fingerprint JSON map. Without that map no group is authorized. Never paste secrets into chat or logs.
- Only the enrolled device token can upload; read/list/claim/ack are for the separate trusted Dot token. Upload POST returns a deterministic marker after verified hash, size, magic and committed object. Internal reservation is never listed. Exact source hints are mandatory; project/task from the device never constitutes confirmation of the task association.
- Run the existing scheduled entry point only in staging or configure a staging cron for expiry. Configure an 8-day R2 lifecycle rule scoped to tmp/. D1 stops new business reads at 7 days; active task leases prevent expiry cleanup while a final response may be in flight. The lifecycle also removes orphan generations after interrupted uploads. Disabling ATTACHMENTS_ENABLED stops uploads, not cleanup.

## HTTP actions

- POST /v1/attachments: PDF stream, content-type application/pdf, X-Attachment-{Chat,Message,Project,Task,Message-At,Sha256}, epoch seconds for message-at; identifiers are opaque printable ASCII. Only the existing local approved-cache resolver should supply campaign files; no new extraction, file deletion or access.
- GET /v1/attachments: pending records and verified cleanup work; attachment IDs, task/project IDs and stable markers only, never message bodies.
- POST /v1/attachments/:id/claim: exclusive by project/task, returns a five-minute lease.
- GET /v1/attachments/:id: lease in X-Attachment-Lease; no-store content; treat PDF as untrusted bytes and parse in an isolated process.
- POST /v1/attachments/:id/needs-confirm: JSON {lease}. A future review UI can handle these; no implicit reassignment or task creation.
- POST /v1/attachments/:id/begin-comment: JSON {lease}. An atomic, persistent reservation permits **one** external comment POST per attachment. Response {started:false} forbids submitting again.
- POST /v1/attachments/:id/verify: JSON {lease,projectId,taskId,marker,commentId}. The trusted caller must independently confirm the exact task association and read exactly one matching comment from that task. The HTTP server does not infer verification from a successful TickTick add response.
- POST /v1/attachments/:id/cleanup: only writeback_verified/cleaned; idempotent object deletion. No original/local file removal.
- Windows receives a retry result for transient failures. Queue integration must keep the existing cursor and jobs separate; 503 attachments_disabled skips without creating new retry work.

## Append-only TickTick integration

The user chose to post attachment summaries as comments on the same task, never overwrite its body. A live synthetic test added an Inbox comment, read back its own comment ID and marker, and verified the task body was unchanged. The comment and test task were removed. In a previous live test, TickTick accepted a stale etag on body updates, so the body path is not used.

Use the task-specific comment list and a whole-line marker. A network timeout or uncertain response never permits another POST once the attempt has been reserved: try to read back the exact marker, verify and delete only if visible. If it never appears, leave it unresolved and surface it for manual review; the original file remains untouched and the normal cloud retention policy still applies. A new worker retry, attachment reupload, or task lease expiry does not reset the reservation. A crash between reservation and the external call may require manual action rather than risk a duplicate. Do not use an adapter that retries non-idempotent POST automatically.

## Tests

Run npm test and (cd clients && python -m unittest -v). The Node tests use SQLite for D1 SQL execution, with an in-memory R2 adapter; they are not a live deployed worker or a Windows client acceptance. Verify the real custom MCP auth flow, Cloudflare staging binding, task-deadline ambiguity, and the approved writer before any production rollout.

## Windows transport acceptance

The physical Windows Wi-Fi upload to the temporary custom-domain route was accepted through native curl; the 609-byte synthetic PDF was read back exactly from private R2. Python urllib on the same machine returned Cloudflare 1010. The Windows client therefore uses native curl without inherited HTTP proxy settings, does not follow redirects, and supplies the credential via a per-process variable (curl 8.3+), not command arguments or disk. This doesn't disable TUN or change the OS routing table. The Windows production queue is not installed by this patch.

The optional ATTACHMENTS_PREVIEW_TOKEN is a separate read-only credential for the private MCP Site. It must not equal ATTACHMENTS_DOT_TOKEN or any device token. It can list attachments and preview pending PDFs without taking a write lease; it cannot claim, verify or delete.
