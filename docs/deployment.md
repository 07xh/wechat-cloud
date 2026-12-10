# Cloudflare deployment

P1 includes the Worker and migration source. An isolated Cloudflare D1 test database named `wechat-cloud-dev` has been provisioned in APAC; its non-secret ID is bound only to the `dev` environment. No production database or credentials are used.

## Current isolated test deployment

- Worker: `wechat-cloud-dev`
- Public endpoint: `https://wechat-cloud-dev.3267597860.workers.dev`
- D1 database: `wechat-cloud-dev` (APAC)
- D1 binding: `DB`
- Workers.dev: enabled; Preview URLs: disabled
- Secrets: `ENROLLMENT_SECRET` and `ADMIN_API_TOKEN` are not configured yet. Protected routes intentionally fail closed until those are provisioned.

The Cloudflare API confirms that the Worker upload succeeded and the D1 binding and workers.dev setting are present. An independent HTTP request to the public endpoint has not yet been verified in this session. No WeChat content has been uploaded.

## Prerequisites

- Node.js 22+
- Cloudflare Workers and D1 permissions
- Wrangler authenticated in the operator's local environment

## Provision the isolated test database

The test D1 database and binding are already configured in `wrangler.toml`. The initial schema has been applied and verified. For a fresh account, create the database first and replace the binding ID before continuing.

Apply migrations to the remote test database:

```bash
npx wrangler@4 d1 migrations apply wechat-cloud-dev --remote --env dev
```

## Configure secrets

Generate two independent high-entropy values locally. Do not paste them into chat or commit them.

```bash
npx wrangler@4 secret put ENROLLMENT_SECRET --env dev
npx wrangler@4 secret put ADMIN_API_TOKEN --env dev
```

## Deploy and verify

```bash
npm test
npm run check
npm run deploy:dev
```

Verify health and metadata return HTTP 200, enrollment fails without the enrollment secret, a test device can enroll and ping, the owner can revoke it, and the revoked token receives HTTP 401.

Do not bind production data or use a real WeChat account for the first deployment test.
