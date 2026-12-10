# API contract (P1.1)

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

The expiry must be an integer from 5 to 30 minutes. The response includes a cryptographically random 256-bit pairing code. It is shown once; D1 stores only its SHA-256 digest. Each code can enroll exactly one device.

### POST /v1/devices/pair

Request:

\`\`\`json
{
  "pairingCode": "<one-time-code>",
  "deviceName": "My Windows PC"
}
\`\`\`

Returns a random device token once. The client should store it using Windows Credential Manager or another OS-protected credential store. Pairing is performed in a D1 transaction so concurrent attempts cannot both consume one code.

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

## Owner administration

- \`GET /v1/admin/devices\`: list device metadata, never token digests.
- \`POST /v1/admin/devices/{deviceId}/revoke\`: revoke a device.
- \`GET /v1/admin/sync-runs\`: list sync metadata across devices.
- \`GET /v1/admin/audit\`: list audit metadata.

All admin endpoints require \`ADMIN_API_TOKEN\`. If the secret is absent, they fail closed with HTTP 503.

## Data boundary

Sync-run records contain status, timestamps, client version, and an optional machine-readable error code only. They do not accept message bodies, contact lists, message identifiers, attachment contents, or raw WeChat databases. This API reports sync state; it does not yet synchronize WeChat content.

## Removed legacy behavior

The previous long-lived \`ENROLLMENT_SECRET\` endpoint (\`POST /v1/devices/enroll\`) is removed. New devices must use a short-lived, one-time pairing code issued by an administrator.
