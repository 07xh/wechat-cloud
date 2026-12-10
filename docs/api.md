# API contract (P1)

Protected endpoints require \`Authorization: Bearer <token>\`. JSON responses include a \`requestId\`.

## Public

- \`GET /healthz\`: service identity and version; no secret or database details.
- \`GET /v1/meta\`: API version and implemented feature list.

## Enrollment

### POST /v1/devices/enroll

Requires the owner-configured \`ENROLLMENT_SECRET\` as bearer token.

Request:

\`\`\`json
{ "deviceName": "My Windows PC" }
\`\`\`

Returns device metadata and \`deviceToken\`. The token is shown once; it cannot be recovered from D1.

## Device

- \`GET /v1/devices/me\`: authenticated device metadata.
- \`POST /v1/devices/me/ping\`: update last-seen timestamp.
- \`DELETE /v1/devices/me\`: revoke the current device token.

## Owner administration

- \`GET /v1/admin/devices\`: requires \`ADMIN_API_TOKEN\`; returns at most 100 device metadata rows, never token digests.
- \`GET /v1/admin/audit\`: requires \`ADMIN_API_TOKEN\`; returns at most 100 audit metadata rows.
- \`POST /v1/admin/devices/{deviceId}/revoke\`: revoke a device and record an audit event.

## Not implemented in P1

- Message or attachment upload/download.
- Search of WeChat conversations.
- MCP protocol endpoint.
- User registration, public multi-tenant accounts, or shared access.
