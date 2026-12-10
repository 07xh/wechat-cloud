# Cloudflare deployment

The isolated test environment uses Worker `wechat-cloud-dev` and D1 database `wechat-cloud-dev` in APAC. Wrangler binds D1 as `DB` only in the `dev` environment. No production database is used.

## Current isolated test deployment

- Worker: `wechat-cloud-dev`
- Public endpoint: `https://wechat-cloud-dev.3267597860.workers.dev`
- D1 database: `wechat-cloud-dev` (APAC)
- D1 binding: `DB`
- Workers.dev: enabled; Preview URLs: disabled
- Worker API: `0.3.0` (uploaded through Cloudflare API; external HTTP smoke test not yet verified).
- D1 migrations: `0001`, `0002`, and `0003` applied; tables and indexes verified.
- Secret `ADMIN_API_TOKEN`: not configured. Admin routes intentionally fail closed until it is provisioned.

No WeChat content is uploaded by the current release. The current D1 counts are zero devices, zero pairing codes, zero sync runs, zero control records, and zero audit events.

## Prerequisites

- Node.js 22+
- Cloudflare Workers and D1 permissions
- Wrangler authenticated in the operator's local environment

## Current API release

The Worker is deployed as `wechat-cloud-dev` with `src/index.js` and `src/control.js`, and its D1 binding points to the isolated test database. The latest API version is `0.3.0`. Cloudflare API settings confirm the binding; a public HTTP smoke test has not yet been independently verified.

## Apply migrations

Apply pending migrations to the remote test database:

```bash
npx wrangler@4 d1 migrations apply wechat-cloud-dev --remote --env dev
```

## Configure the administrator credential

Generate a high-entropy value locally and configure it as a Cloudflare Worker Secret. Do not paste it into chat or commit it.

```bash
npx wrangler@4 secret put ADMIN_API_TOKEN --env dev
```

The administrator credential is separate from all device tokens. Rotate it if it is exposed.

## Deploy and verify

```bash
npm test
npm run check
npm run deploy:dev
```

Verify:
- `GET /healthz` and `GET /v1/meta` return HTTP 200.
- Admin endpoints return HTTP 503 until `ADMIN_API_TOKEN` is configured.
- An administrator can create a pairing code.
- The code can be used once and only once.
- A revoked or expired code cannot enroll a device.
- A device can inspect itself, ping, and report sync-run status.
- The owner can revoke a device; its next authenticated request returns HTTP 401.
- D1 stores code/token digests only, never raw credentials.

Do not use a real WeChat account or upload message content for the first pairing test.
