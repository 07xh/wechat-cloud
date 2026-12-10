# Architecture and security boundaries

## Service ownership

This repository owns its runtime, D1 schema, credentials, API contract, deployment configuration, and future MCP adapter. It does not import or query any school-system database and does not require a school application to be online.

## Components

- **Local reader**: runs on the user's own Windows device. Reading, decryption, and initial filtering remain local.
- **Cloudflare Worker**: public HTTPS entry point; validates origin, device/admin credentials, request sizes, and API contracts.
- **D1**: stores the device registry and audit metadata only in P1.
- **R2**: not enabled in P1. Future object storage requires an explicit data contract, retention policy, deletion path, and encryption review.
- **MCP**: planned after the REST API is stable. It will expose narrow read/management tools, not a generic database or arbitrary HTTP proxy.

## Authentication

### Device enrollment

1. The owner configures a high-entropy \`ENROLLMENT_SECRET\` as a Cloudflare Secret.
2. The local client sends it in the Authorization bearer header to \`POST /v1/devices/enroll\`.
3. The Worker creates a device UUID and a cryptographically random device token.
4. Only the SHA-256 token digest is stored in D1.
5. The raw device token is returned once. The client must store it in the operating system's protected credential store.
6. The owner can revoke a device through the admin API. Revocation is immediate for subsequent requests.

### Administrator

The owner configures a separate high-entropy \`ADMIN_API_TOKEN\`. It must never be reused as an enrollment secret or device token. The P1 admin API can list devices, inspect audit metadata, and revoke devices; it cannot read WeChat content.

## Data minimization

P1 does not accept message bodies, contact lists, media, files, attachments, or raw WeChat database files. It stores only device metadata and audit events.

A later sync feature must:
- require explicit user opt-in and a selected-chat allowlist;
- define exact fields and purpose before implementation;
- exclude unrelated chats and unnecessary identifiers;
- define a retention period and user-triggered deletion;
- avoid logging payloads, tokens, or message content;
- be tested using synthetic fixtures before personal data is used.

## Operational controls

- No wildcard CORS.
- No credentials in source control.
- No secret values in responses or logs.
- Responses use \`Cache-Control: no-store\`.
- Audit records contain action metadata, never message content.
- No send-message, auto-reply, bulk messaging, or client impersonation features.
