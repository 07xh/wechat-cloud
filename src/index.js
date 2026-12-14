import { resourcePage, listResources } from "./resources.js";
import { AttachmentError, attachmentRoute, expireAttachments } from "./attachments.js";
import { ControlError, listControls, saveControl, pollControl, reportControl } from "./control.js";

const encoder = new TextEncoder();
const MAX_JSON_BYTES = 8 * 1024;
const VERSION = "0.3.0";
const DEFAULT_PAIRING_MINUTES = 10;
const MAX_PAIRING_MINUTES = 30;

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function responseHeaders(request, env, requestId) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Request-Id": requestId,
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "600",
  };
  const origin = request.headers.get("Origin");
  const allowed = String(env.CORS_ORIGINS || "").split(",").map((v) => v.trim()).filter(Boolean);
  if (origin && allowed.includes(origin)) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

function json(request, env, requestId, payload, status = 200) {
  return new Response(JSON.stringify({ ...payload, requestId }), {
    status,
    headers: responseHeaders(request, env, requestId),
  });
}

function assertOrigin(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return;
  const allowed = String(env.CORS_ORIGINS || "").split(",").map((v) => v.trim()).filter(Boolean);
  if (!allowed.includes(origin)) {
    throw new HttpError(403, "origin_not_allowed", "This browser origin is not allowed.");
  }
}

function dbFor(env) {
  if (!env.DB) throw new HttpError(503, "storage_not_configured", "The service database is not configured.");
  return env.DB;
}

function bearer(request) {
  const match = /^Bearer ([^\s]{32,4096})$/.exec(request.headers.get("Authorization") || "");
  if (!match) throw new HttpError(401, "unauthorized", "A valid bearer token is required.");
  return match[1];
}

export function constantTimeEqual(left, right) {
  const a = encoder.encode(String(left));
  const b = encoder.encode(String(right));
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    diff |= (a[i] || 0) ^ (b[i] || 0);
  }
  return diff === 0;
}

export async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function base64url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function randomSecret() {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

function newDeviceId() {
  return "wxd_" + base64url(crypto.getRandomValues(new Uint8Array(18)));
}

function newDeviceToken() {
  return "wxu_" + randomSecret();
}

async function readJson(request) {
  const contentType = (request.headers.get("Content-Type") || "").toLowerCase();
  if (!contentType.startsWith("application/json")) {
    throw new HttpError(415, "json_required", "Content-Type must be application/json.");
  }
  if (Number(request.headers.get("Content-Length") || 0) > MAX_JSON_BYTES) {
    throw new HttpError(413, "body_too_large", "The request body exceeds the allowed size.");
  }
  const raw = await request.text();
  if (encoder.encode(raw).byteLength > MAX_JSON_BYTES) {
    throw new HttpError(413, "body_too_large", "The request body exceeds the allowed size.");
  }
  try {
    const body = JSON.parse(raw);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new HttpError(400, "invalid_json_shape", "The JSON body must be an object.");
    }
    return body;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "invalid_json", "The request body is not valid JSON.");
  }
}

function deviceName(value) {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new HttpError(400, "invalid_device_name", "deviceName must contain 1 to 80 printable characters.");
  }
  return name;
}

function limitFrom(url, fallback = 50) {
  const raw = url.searchParams.get("limit");
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 100) {
    throw new HttpError(400, "invalid_limit", "limit must be an integer from 1 to 100.");
  }
  return value;
}

function assertOnlyKeys(body, allowed) {
  const unknown = Object.keys(body).filter((key) => !allowed.includes(key));
  if (unknown.length) {
    throw new HttpError(400, "unexpected_fields", "The request contains unsupported fields.");
  }
}

async function audit(db, actorType, actorId, action, targetType, targetId, details = {}) {
  await db.prepare(
    "INSERT INTO audit_events (id, actor_type, actor_id, action, target_type, target_id, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  ).bind(
    crypto.randomUUID(), actorType, actorId || null, action, targetType, targetId || null,
    JSON.stringify(details), new Date().toISOString(),
  ).run();
}

async function requireAdmin(request, env) {
  if (!env.ADMIN_API_TOKEN) {
    throw new HttpError(503, "admin_not_configured", "The administrator credential is not configured.");
  }
  if (!constantTimeEqual(bearer(request), env.ADMIN_API_TOKEN)) {
    throw new HttpError(401, "unauthorized", "The administrator credential is invalid.");
  }
}

async function requireDevice(request, env) {
  const db = dbFor(env);
  const tokenHash = await sha256Hex(bearer(request));
  const device = await db.prepare(
    "SELECT id, name, created_at, last_seen_at, revoked_at FROM devices WHERE token_hash = ? AND revoked_at IS NULL LIMIT 1"
  ).bind(tokenHash).first();
  if (!device) throw new HttpError(401, "device_unauthorized", "The device credential is invalid or revoked.");
  await db.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?")
    .bind(new Date().toISOString(), device.id).run();
  return device;
}

async function createPairingCode(request, env, requestId) {
  await requireAdmin(request, env);
  const db = dbFor(env);
  const body = await readJson(request);
  assertOnlyKeys(body, ["expiresInMinutes"]);
  const minutes = body.expiresInMinutes === undefined ? DEFAULT_PAIRING_MINUTES : Number(body.expiresInMinutes);
  if (!Number.isInteger(minutes) || minutes < 5 || minutes > MAX_PAIRING_MINUTES) {
    throw new HttpError(400, "invalid_expiry", "expiresInMinutes must be an integer from 5 to 30.");
  }

  const id = crypto.randomUUID();
  const code = randomSecret();
  const now = new Date();
  const createdAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + minutes * 60_000).toISOString();

  await db.prepare(
    "INSERT INTO pairing_codes (id, code_hash, created_at, expires_at, created_by, consumed_at, consumed_by_device_id, revoked_at) VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL)"
  ).bind(id, await sha256Hex(code), createdAt, expiresAt, "owner").run();
  await audit(db, "admin", "owner", "pairing_code.created", "pairing_code", id, { expiresAt });

  return json(request, env, requestId, {
    ok: true,
    pairing: { id, createdAt, expiresAt },
    pairingCode: code,
    tokenNotice: "This pairing code is shown once, expires automatically, and can enroll only one device.",
  }, 201);
}

async function listPairingCodes(request, env, requestId, url) {
  await requireAdmin(request, env);
  const result = await dbFor(env).prepare(
    "SELECT id, created_at, expires_at, consumed_at, revoked_at FROM pairing_codes ORDER BY created_at DESC LIMIT ?"
  ).bind(limitFrom(url)).all();
  const now = new Date().toISOString();
  const codes = (result.results || []).map((row) => ({
    ...row,
    status: row.revoked_at ? "revoked" : row.consumed_at ? "consumed" : row.expires_at <= now ? "expired" : "active",
  }));
  return json(request, env, requestId, { ok: true, pairingCodes: codes });
}

async function revokePairingCode(request, env, requestId, id) {
  await requireAdmin(request, env);
  const db = dbFor(env);
  const now = new Date().toISOString();
  const result = await db.prepare(
    "UPDATE pairing_codes SET revoked_at = ? WHERE id = ? AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ?"
  ).bind(now, id, now).run();
  if (!result.meta || result.meta.changes === 0) {
    const existing = await db.prepare("SELECT id FROM pairing_codes WHERE id = ? LIMIT 1").bind(id).first();
    if (!existing) throw new HttpError(404, "pairing_code_not_found", "The pairing code does not exist.");
    throw new HttpError(409, "pairing_code_not_active", "The pairing code is already consumed, revoked, or expired.");
  }
  await audit(db, "admin", "owner", "pairing_code.revoked", "pairing_code", id);
  return json(request, env, requestId, { ok: true, pairingCodeId: id, revokedAt: now });
}

async function pairDevice(request, env, requestId) {
  const db = dbFor(env);
  const body = await readJson(request);
  assertOnlyKeys(body, ["pairingCode", "deviceName"]);
  const name = deviceName(body.deviceName);
  const code = typeof body.pairingCode === "string" ? body.pairingCode.trim() : "";
  if (!/^[A-Za-z0-9_-]{43}$/.test(code)) {
    throw new HttpError(401, "pairing_code_invalid", "The pairing code is invalid, expired, or already used.");
  }

  const now = new Date().toISOString();
  const id = newDeviceId();
  const token = newDeviceToken();
  const codeHash = await sha256Hex(code);
  const tokenHash = await sha256Hex(token);

  // D1 batch runs these statements transactionally. The random device ID is
  // also the consumption marker, so concurrent attempts cannot both enroll.
  const results = await db.batch([
    db.prepare(
      "UPDATE pairing_codes SET consumed_at = ?, consumed_by_device_id = ? WHERE code_hash = ? AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ?"
    ).bind(now, id, codeHash, now),
    db.prepare(
      "INSERT INTO devices (id, name, token_hash, created_at, last_seen_at, revoked_at) SELECT ?, ?, ?, ?, ?, NULL WHERE EXISTS (SELECT 1 FROM pairing_codes WHERE code_hash = ? AND consumed_at = ? AND consumed_by_device_id = ? AND revoked_at IS NULL AND expires_at > ?)"
    ).bind(id, name, tokenHash, now, now, codeHash, now, id, now),
    db.prepare(
      "INSERT INTO audit_events (id, actor_type, actor_id, action, target_type, target_id, details_json, created_at) SELECT ?, 'device', ?, 'device.paired', 'device', ?, ?, ? WHERE EXISTS (SELECT 1 FROM devices WHERE id = ?)"
    ).bind(crypto.randomUUID(), id, id, JSON.stringify({ deviceName: name }), now, id),
  ]);

  if (!results[0]?.meta || results[0].meta.changes !== 1 || !results[1]?.meta || results[1].meta.changes !== 1) {
    throw new HttpError(401, "pairing_code_invalid", "The pairing code is invalid, expired, or already used.");
  }

  return json(request, env, requestId, {
    ok: true,
    device: { id, name, createdAt: now },
    deviceToken: token,
    tokenNotice: "This device token is shown once. Store it in the operating system's protected credential store.",
  }, 201);
}

async function listDevices(request, env, requestId) {
  await requireAdmin(request, env);
  const result = await dbFor(env).prepare(
    "SELECT id, name, created_at, last_seen_at, revoked_at FROM devices ORDER BY created_at DESC LIMIT ?"
  ).bind(limitFrom(new URL(request.url), 100)).all();
  return json(request, env, requestId, { ok: true, devices: result.results || [] });
}

async function listAudit(request, env, requestId) {
  await requireAdmin(request, env);
  const result = await dbFor(env).prepare(
    "SELECT id, actor_type, actor_id, action, target_type, target_id, details_json, created_at FROM audit_events ORDER BY created_at DESC LIMIT ?"
  ).bind(limitFrom(new URL(request.url), 100)).all();
  return json(request, env, requestId, { ok: true, events: result.results || [] });
}

async function listSyncRuns(request, env, requestId, url, deviceId = null) {
  if (deviceId === null) await requireAdmin(request, env);
  const db = dbFor(env);
  const limit = limitFrom(url, 50);
  const result = deviceId === null
    ? await db.prepare(
      "SELECT id, device_id, status, started_at, finished_at, client_version, error_code, created_at FROM sync_runs ORDER BY started_at DESC LIMIT ?"
    ).bind(limit).all()
    : await db.prepare(
      "SELECT id, status, started_at, finished_at, client_version, error_code, created_at FROM sync_runs WHERE device_id = ? ORDER BY started_at DESC LIMIT ?"
    ).bind(deviceId, limit).all();
  return json(request, env, requestId, { ok: true, syncRuns: result.results || [] });
}

async function startSyncRun(request, env, requestId) {
  const db = dbFor(env);
  const device = await requireDevice(request, env);
  const body = await readJson(request);
  assertOnlyKeys(body, ["clientVersion"]);
  const clientVersion = body.clientVersion === undefined ? null : body.clientVersion;
  if (clientVersion !== null && (typeof clientVersion !== "string" || !/^[A-Za-z0-9._+-]{1,40}$/.test(clientVersion))) {
    throw new HttpError(400, "invalid_client_version", "clientVersion must be 1 to 40 safe version characters.");
  }
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await db.prepare(
    "INSERT INTO sync_runs (id, device_id, status, started_at, finished_at, client_version, error_code, created_at, updated_at) VALUES (?, ?, 'running', ?, NULL, ?, NULL, ?, ?)"
  ).bind(id, device.id, now, clientVersion, now, now).run();
  await audit(db, "device", device.id, "sync.started", "sync_run", id, { clientVersion });
  return json(request, env, requestId, {
    ok: true,
    syncRun: { id, status: "running", startedAt: now, clientVersion },
  }, 201);
}

async function finishSyncRun(request, env, requestId, runId) {
  const db = dbFor(env);
  const device = await requireDevice(request, env);
  const body = await readJson(request);
  assertOnlyKeys(body, ["status", "errorCode"]);
  const status = body.status;
  if (!["success", "failed", "cancelled"].includes(status)) {
    throw new HttpError(400, "invalid_sync_status", "status must be success, failed, or cancelled.");
  }
  const errorCode = body.errorCode === undefined ? null : body.errorCode;
  if (errorCode !== null && (typeof errorCode !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(errorCode))) {
    throw new HttpError(400, "invalid_error_code", "errorCode must be a short lowercase machine-readable code.");
  }
  if (status !== "failed" && errorCode !== null) {
    throw new HttpError(400, "unexpected_error_code", "errorCode is only accepted when status is failed.");
  }

  const now = new Date().toISOString();
  const result = await db.prepare(
    "UPDATE sync_runs SET status = ?, finished_at = ?, error_code = ?, updated_at = ? WHERE id = ? AND device_id = ? AND status = 'running'"
  ).bind(status, now, errorCode, now, runId, device.id).run();
  if (!result.meta || result.meta.changes !== 1) {
    const existing = await db.prepare("SELECT id, status FROM sync_runs WHERE id = ? AND device_id = ? LIMIT 1")
      .bind(runId, device.id).first();
    if (!existing) throw new HttpError(404, "sync_run_not_found", "The sync run does not exist for this device.");
    throw new HttpError(409, "sync_run_already_finished", "The sync run is already finished.");
  }
  await audit(db, "device", device.id, "sync.finished", "sync_run", runId, { status, errorCode });
  return json(request, env, requestId, { ok: true, syncRun: { id: runId, status, finishedAt: now, errorCode } });
}

async function revokeDevice(request, env, requestId, id) {
  await requireAdmin(request, env);
  const db = dbFor(env);
  const now = new Date().toISOString();
  const result = await db.prepare(
    "UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL"
  ).bind(now, id).run();
  if (!result.meta || result.meta.changes === 0) {
    const existing = await db.prepare("SELECT id FROM devices WHERE id = ? LIMIT 1").bind(id).first();
    if (!existing) throw new HttpError(404, "device_not_found", "The device does not exist.");
    throw new HttpError(409, "device_already_revoked", "The device has already been revoked.");
  }
  await audit(db, "admin", "owner", "device.revoked", "device", id);
  return json(request, env, requestId, { ok: true, deviceId: id, revokedAt: now });
}

async function deviceSelf(request, env, requestId, method) {
  const db = dbFor(env);
  const device = await requireDevice(request, env);
  if (method === "DELETE") {
    const now = new Date().toISOString();
    await db.prepare("UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
      .bind(now, device.id).run();
    await audit(db, "device", device.id, "device.self_revoked", "device", device.id);
    return json(request, env, requestId, { ok: true, deviceId: device.id, revokedAt: now });
  }
  if (method === "POST") {
    return json(request, env, requestId, {
      ok: true, device: { id: device.id, name: device.name }, checkedAt: new Date().toISOString(),
    });
  }
  return json(request, env, requestId, { ok: true, device });
}

export async function handleRequest(request, env) {
  const requestId = crypto.randomUUID();
  try {
    assertOrigin(request, env);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: responseHeaders(request, env, requestId) });
    }
    const path = new URL(request.url).pathname;
    const method = request.method;

    if ((method === "GET" || method === "HEAD") && path === "/") {
      return new Response(null, {
        status: 302,
        headers: { Location: "/resources", "Cache-Control": "no-store" },
      });
    }
    if (method === "GET" && ["/resources", "/resources/"].includes(path)) return resourcePage();
    if (method === "GET" && path === "/v1/resources") {
      return json(request, env, requestId, await listResources(request, env, { bearer, constantTimeEqual, dbFor }));
    }

    if (path === "/v1/attachments" || path.startsWith("/v1/attachments/")) {
      const result = await attachmentRoute(request, env, { bearer, constantTimeEqual, dbFor, requireDevice });
      if (result.body) {
        const headers = responseHeaders(request, env, requestId);
        headers["Content-Type"] = "application/pdf";
        headers["Content-Length"] = String(result.size);
        if (result.sha256) headers["X-Attachment-SHA256"] = result.sha256;
        headers["Content-Disposition"] = 'attachment; filename="attachment.pdf"';
        return new Response(result.body, { headers });
      }
      return json(request, env, requestId, result.payload, result.status);
    }

    if (method === "GET" && path === "/healthz") {
      return json(request, env, requestId, { ok: true, service: "wechat-cloud", version: VERSION });
    }
    if (method === "GET" && path === "/v1/meta") {
      return json(request, env, requestId, {
        ok: true, apiVersion: "v1", service: "wechat-cloud", version: VERSION,
        features: ["one-time-device-pairing", "device-management", "sync-metadata", "remote-control-policy", "audit-events"],
      });
    }
    if (method === "POST" && path === "/v1/devices/pair") return await pairDevice(request, env, requestId);
    if (method === "POST" && path === "/v1/devices/me/control") {
      const db = dbFor(env);
      const device = await requireDevice(request, env);
      const body = await readJson(request);
      if (body.op === "poll") {
        assertOnlyKeys(body, ["op", "groups"]);
        return json(request, env, requestId, await pollControl(db, device, body.groups));
      }
      if (body.op === "report") {
        return json(request, env, requestId, await reportControl(db, device, body));
      }
      throw new HttpError(422, "invalid_operation", "The requested control operation is not supported.");
    }
    if (method === "GET" && path === "/v1/admin/controls") {
      await requireAdmin(request, env);
      return json(request, env, requestId, { ok: true, controls: await listControls(dbFor(env)) });
    }
    const controlMatch = /^\/v1\/admin\/devices\/(wxd_[A-Za-z0-9_-]{24})\/control$/.exec(path);
    if (method === "PATCH" && controlMatch) {
      await requireAdmin(request, env);
      const db = dbFor(env);
      const result = await saveControl(db, controlMatch[1], await readJson(request));
      await audit(db, "admin", "owner", result.action, "device", controlMatch[1], {
        revision: result.control.revision,
      });
      return json(request, env, requestId, { ok: true, control: result.control });
    }
    if (path === "/v1/devices/me" && ["GET", "DELETE"].includes(method)) {
      return await deviceSelf(request, env, requestId, method);
    }
    if (method === "POST" && path === "/v1/devices/me/ping") {
      return await deviceSelf(request, env, requestId, "POST");
    }
    if (path === "/v1/devices/me/sync-runs" && method === "POST") return await startSyncRun(request, env, requestId);
    if (path === "/v1/devices/me/sync-runs" && method === "GET") {
      const device = await requireDevice(request, env);
      return await listSyncRuns(request, env, requestId, new URL(request.url), device.id);
    }
    const finishMatch = /^\/v1\/devices\/me\/sync-runs\/([0-9a-f-]{36})$/i.exec(path);
    if (finishMatch && method === "PATCH") return await finishSyncRun(request, env, requestId, finishMatch[1]);

    if (method === "POST" && path === "/v1/admin/pairing-codes") return await createPairingCode(request, env, requestId);
    if (method === "GET" && path === "/v1/admin/pairing-codes") {
      return await listPairingCodes(request, env, requestId, new URL(request.url));
    }
    const revokePairingMatch = /^\/v1\/admin\/pairing-codes\/([0-9a-f-]{36})\/revoke$/i.exec(path);
    if (revokePairingMatch && method === "POST") {
      return await revokePairingCode(request, env, requestId, revokePairingMatch[1]);
    }
    if (method === "GET" && path === "/v1/admin/devices") return await listDevices(request, env, requestId);
    if (method === "GET" && path === "/v1/admin/audit") return await listAudit(request, env, requestId);
    if (method === "GET" && path === "/v1/admin/sync-runs") {
      return await listSyncRuns(request, env, requestId, new URL(request.url));
    }
    const revokeDeviceMatch = /^\/v1\/admin\/devices\/([A-Za-z0-9_-]{1,128})\/revoke$/i.exec(path);
    if (revokeDeviceMatch && method === "POST") {
      return await revokeDevice(request, env, requestId, revokeDeviceMatch[1]);
    }

    throw new HttpError(404, "not_found", "The requested endpoint does not exist.");
  } catch (error) {
    const knownError = error instanceof HttpError || error instanceof ControlError || error instanceof AttachmentError;
    const status = knownError ? error.status : 500;
    const code = knownError ? error.code : "internal_error";
    const message = knownError ? error.message : "The request could not be completed.";
    return json(request, env, requestId, { ok: false, error: { code, message } }, status);
  }
}

export default { fetch: handleRequest, scheduled(_controller, env, ctx) { ctx.waitUntil(expireAttachments(env)); } };
