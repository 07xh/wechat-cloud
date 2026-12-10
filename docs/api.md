# API contract (P1.2)

Protected endpoints require \`Authorization: Bearer <token>\`. JSON responses include a \`requestId\` and use \`Cache-Control: no-store\`.

## Public

- \`GET /healthz\`: service identity and version; no secret or database details.
- \`GET /v1/meta\`: API version and implemented feature list.
- \`POST /v1/devices/pair\`: exchange a one-time pairing code for an independent device token.

## Device pairing

### POST /v1/admin/pairing-codes

Requires \`ADMIN_API_TOKEN\`.

Request:

\`\`\`json
{ "expiresInMinutes": 10 }
\`\`\`

Expiry must be an integer from 5 to 30 minutes. The response includes a cryptographically random 256-bit pairing code. It is shown once; D1 stores only its SHA-256 digest. Each code can enroll exactly one device.

### POST /v1/devices/pair

Request:

\`\`\`json
{
  "pairingCode": "<one-time-code>",
  "deviceName": "My Windows PC"
}
\`\`\`

Returns a \`wxd_...\` device ID and a \`wxu_...\` device token once. The token is compatible with the existing Windows bridge format and should be stored using Windows DPAPI. Pairing uses a transactional D1 batch so concurrent attempts cannot both consume one code.

### GET /v1/admin/pairing-codes

Requires \`ADMIN_API_TOKEN\`. Returns pairing metadata and status, never the code or its digest.

### POST /v1/admin/pairing-codes/{pairingId}/revoke

Requires \`ADMIN_API_TOKEN\`. Revokes an unused, unexpired code.

## Device

- \`GET /v1/devices/me\`: authenticated device metadata.
- \`POST /v1/devices/me/ping\`: update last-seen timestamp.
- \`DELETE /v1/devices/me\`: revoke the current device token.
- \`POST /v1/devices/me/sync-runs\`: start a sync-status record; optional \`clientVersion\`.
- \`PATCH /v1/devices/me/sync-runs/{runId}\`: finish the device's own run with \`success\`, \`failed\`, or \`cancelled\`; optional machine-readable \`errorCode\`.
- \`GET /v1/devices/me/sync-runs\`: list recent sync metadata for this device.

### POST /v1/devices/me/control

Requires a device token. The same endpoint supports two strict request shapes.

Poll:

\`\`\`json
{
  "op": "poll",
  "groups": [
    { "key": "<43-character-local-HMAC>", "label": "用户选择的群显示名" }
  ]
}
\`\`\`

The Worker creates the initial default policy if this device has not polled before, updates the group roster and contact timestamp, then returns \`revision\`, \`policy\`, and a pending one-time run request number (or zero). Group keys must be opaque 43-character HMAC values; group labels are user-selected display labels.

Report:

\`\`\`json
{
  "op": "report",
  "revision": 1,
  "state": "running",
  "request": 0,
  "counts": {}
}
\`\`\`

Allowed states: \`paused\`, \`local_off\`, \`waiting\`, \`running\`, \`complete\`, \`read_error\`, \`upload_error\`. Counts are accepted only for \`complete\`, and each key must belong to the current device roster. No extra fields are accepted.

## Owner administration

All owner routes require \`ADMIN_API_TOKEN\`. If the secret is absent, they fail closed with HTTP 503.

- \`GET /v1/admin/devices\`: list device metadata, never token digests.
- \`POST /v1/admin/devices/{deviceId}/revoke\`: revoke a device.
- \`GET /v1/admin/controls\`: list devices with a control record, including current policy, group roster, last contact, run history and per-group counters.
- \`PATCH /v1/admin/devices/{deviceId}/control\`: update a policy or request one run.
- \`GET /v1/admin/sync-runs\`: list sync metadata across devices.
- \`GET /v1/admin/audit\`: list audit metadata.

Update policy:

\`\`\`json
{ "revision": 1, "policy": { "...": "full validated policy object" } }
\`\`\`

Request one run:

\`\`\`json
{ "revision": 1, "run": true }
\`\`\`

Updates use optimistic revision checks. A one-time run request is not duplicated while a previous request remains pending.

## Data boundary

The control plane stores device metadata, user-selected group labels, opaque local HMAC group keys, schedule/rule policy, run state, timestamps and per-group counts. It does not accept message bodies, contact lists, message identifiers, attachment contents, raw WeChat databases or TickTick task content. This API controls the local reader; it does not synchronize WeChat content.
