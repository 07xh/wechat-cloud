# Architecture and security boundaries

## Service ownership

This repository owns its runtime, D1 schema, credentials, API contract, deployment configuration and device-control protocol. It does not import or query any school-system database and does not require a school application to be online.

## Components

- **Windows local reader**: reads and decrypts only the user's selected local WeChat data, applies local rules, and sends task records directly to the user's TickTick MCP connection.
- **Cloudflare Worker**: public HTTPS entry point; validates browser origin, device/admin credentials, request sizes and API contracts. It does not receive task content.
- **D1**: stores device registry, one-time pairing-code digests, selected group roster metadata, control policy, sync status and audit metadata.
- **Cloudflare Secrets**: stores the owner-only \`ADMIN_API_TOKEN\`; device tokens are stored only as SHA-256 digests in D1.
- **MCP**: not required for ChatGPT to manage Cloudflare resources. A separate MCP adapter is not part of the current implementation plan.

## Authentication and pairing

1. The owner configures a high-entropy \`ADMIN_API_TOKEN\` as a Cloudflare Worker Secret.
2. The owner uses the admin API to issue a 256-bit random pairing code with a 5–30 minute lifetime.
3. Only the SHA-256 digest is stored in D1; the raw code is returned once.
4. The local reader exchanges the code for a random device ID (\`wxd_...\`) and device token (\`wxu_...\`).
5. Only the SHA-256 digest of the device token is stored. The raw token is returned once and stored locally using Windows DPAPI.
6. The owner can revoke a device. Revocation immediately invalidates subsequent device requests.

## Independent device control

The local reader polls \`POST /v1/devices/me/control\` with its opaque HMAC group roster. The Worker returns a versioned schedule and filtering policy. The owner can update policy or request a one-time run through admin routes. The local reader reports only coarse state and per-group counts.

Control policy includes allowed weekdays/time window, polling interval, disabled group keys, manually assigned sender roles, user scope rules and local filter phrases. Policy updates use monotonically increasing revisions; the device reports which revision it applied. A run request is claimed once and cannot be repeatedly issued while pending.

## Data minimization

The cloud control plane does not receive:
- WeChat message bodies, sender message content or message IDs;
- contact lists, phone numbers, media, files or attachments;
- raw WeChat database files, decryption keys or local HMAC keys;
- TickTick task titles, task bodies, deadlines or task IDs.

The cloud control plane may receive:
- device name and last-contact time;
- user-selected group display labels and opaque HMAC group keys;
- schedule and rule configuration explicitly saved by the owner;
- run state, timestamps, client version and per-group counts.

A future message-sync feature would require a separate design review, explicit user opt-in, selected-chat allowlist, exact field contract, retention period, deletion endpoint and tests using synthetic fixtures before any personal data is used.

## Operational controls

- No wildcard CORS.
- No credentials in source control.
- No secret values in responses or logs.
- Responses use \`Cache-Control: no-store\`.
- Audit records contain action metadata, never message content.
- No send-message, auto-reply, bulk messaging or client impersonation features.
