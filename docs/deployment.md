# Cloudflare deployment

P1 includes the Worker and migration source, but intentionally contains no real Cloudflare account ID or credentials. The isolated test environment is provisioned after code review.

## Prerequisites

- Node.js 22+
- Cloudflare Workers and D1 permissions
- Wrangler authenticated in the operator's local environment

## Provision the isolated test database

1. Create a D1 database named \`wechat-cloud-dev\`.
2. Add its returned database ID under \`[[env.dev.d1_databases]]\` in \`wrangler.toml\`:

\`\`\`toml
[[env.dev.d1_databases]]
binding = "DB"
database_name = "wechat-cloud-dev"
database_id = "REPLACE_WITH_THE_TEST_DATABASE_ID"
\`\`\`

3. Apply migrations to the remote test database:

\`\`\`bash
npx wrangler@4 d1 migrations apply wechat-cloud-dev --remote --env dev
\`\`\`

## Configure secrets

Generate two independent high-entropy values locally. Do not paste them into chat or commit them.

\`\`\`bash
npx wrangler@4 secret put ENROLLMENT_SECRET --env dev
npx wrangler@4 secret put ADMIN_API_TOKEN --env dev
\`\`\`

## Deploy and verify

\`\`\`bash
npm test
npm run check
npm run deploy:dev
\`\`\`

Verify health and metadata return HTTP 200, enrollment fails without the enrollment secret, a test device can enroll and ping, the owner can revoke it, and the revoked token receives HTTP 401.

Do not bind production data or use a real WeChat account for the first deployment test.
