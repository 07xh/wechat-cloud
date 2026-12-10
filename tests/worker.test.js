import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
globalThis.crypto ||= webcrypto;

import worker, { constantTimeEqual, sha256Hex } from "../src/index.js";

class FakeDB {
  constructor() {
    this.devices = new Map();
    this.audits = [];
  }
  prepare(sql) {
    const db = this;
    return {
      bind(...values) {
        return {
          async first() {
            if (sql.includes("WHERE token_hash = ?")) {
              const row = [...db.devices.values()].find((d) => d.token_hash === values[0] && d.revoked_at === null);
              if (!row) return null;
              const { id, name, created_at, last_seen_at, revoked_at } = row;
              return { id, name, created_at, last_seen_at, revoked_at };
            }
            if (sql.includes("SELECT id FROM devices WHERE id = ?")) {
              const row = db.devices.get(values[0]);
              return row ? { id: row.id } : null;
            }
            return null;
          },
          async all() {
            if (sql.includes("FROM devices ORDER BY")) {
              return { results: [...db.devices.values()].map(({ id, name, created_at, last_seen_at, revoked_at }) => ({
                id, name, created_at, last_seen_at, revoked_at,
              })) };
            }
            if (sql.includes("FROM audit_events ORDER BY")) return { results: db.audits };
            return { results: [] };
          },
          async run() {
            if (sql.includes("INSERT INTO devices")) {
              const [id, name, token_hash, created_at, last_seen_at] = values;
              db.devices.set(id, { id, name, token_hash, created_at, last_seen_at, revoked_at: null });
              return { meta: { changes: 1 } };
            }
            if (sql.includes("UPDATE devices SET last_seen_at")) {
              const [last_seen_at, id] = values;
              const row = db.devices.get(id);
              if (row) row.last_seen_at = last_seen_at;
              return { meta: { changes: row ? 1 : 0 } };
            }
            if (sql.includes("UPDATE devices SET revoked_at")) {
              const [revoked_at, id] = values;
              const row = db.devices.get(id);
              if (!row || row.revoked_at !== null) return { meta: { changes: 0 } };
              row.revoked_at = revoked_at;
              return { meta: { changes: 1 } };
            }
            if (sql.includes("INSERT INTO audit_events")) {
              const [id, actor_type, actor_id, action, target_type, target_id, details_json, created_at] = values;
              db.audits.push({ id, actor_type, actor_id, action, target_type, target_id, details_json, created_at });
              return { meta: { changes: 1 } };
            }
            throw new Error("Unexpected SQL: " + sql);
          },
        };
      },
    };
  }
}

function makeEnv(overrides = {}) {
  return {
    DB: new FakeDB(),
    ENROLLMENT_SECRET: "enrollment-secret-for-tests-32-bytes-min",
    ADMIN_API_TOKEN: "administrator-secret-for-tests-32-bytes-min",
    CORS_ORIGINS: "https://console.example.test",
    ...overrides,
  };
}

async function call(path, options = {}, env = makeEnv()) {
  const response = await worker.fetch(new Request("https://wechat-cloud.test" + path, options), env);
  return { response, body: response.status === 204 ? null : await response.json() };
}

async function enroll(env) {
  return call("/v1/devices/enroll", {
    method: "POST",
    headers: { Authorization: "Bearer " + env.ENROLLMENT_SECRET, "Content-Type": "application/json" },
    body: JSON.stringify({ deviceName: "My Windows PC" }),
  }, env);
}

test("health endpoint is public and does not reveal bindings", async () => {
  const { response, body } = await call("/healthz");
  assert.equal(response.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.service, "wechat-cloud");
  assert.equal("database" in body, false);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.ok(response.headers.get("x-request-id"));
});

test("metadata lists only implemented P1 features", async () => {
  const { body } = await call("/v1/meta");
  assert.deepEqual(body.features, ["device-enrollment", "device-management", "audit-events"]);
});

test("CORS rejects unapproved origins and reflects only approved origins", async () => {
  const denied = await call("/healthz", { headers: { Origin: "https://bad.example.test" } });
  assert.equal(denied.response.status, 403);
  const allowed = await call("/healthz", { headers: { Origin: "https://console.example.test" } });
  assert.equal(allowed.response.headers.get("access-control-allow-origin"), "https://console.example.test");
});

test("constant-time comparison handles equal and unequal values", () => {
  assert.equal(constantTimeEqual("secret", "secret"), true);
  assert.equal(constantTimeEqual("secret", "different"), false);
});

test("enrollment stores a token digest, not the raw token", async () => {
  const env = makeEnv();
  const { response, body } = await enroll(env);
  assert.equal(response.status, 201);
  assert.equal(body.device.name, "My Windows PC");
  assert.ok(body.deviceToken.length >= 40);
  const stored = env.DB.devices.get(body.device.id);
  assert.equal(stored.token_hash, await sha256Hex(body.deviceToken));
  assert.notEqual(stored.token_hash, body.deviceToken);
  assert.equal(env.DB.audits[0].action, "device.enrolled");
});

test("wrong enrollment secret and invalid device names are rejected", async () => {
  const env = makeEnv();
  const wrong = await call("/v1/devices/enroll", {
    method: "POST",
    headers: { Authorization: "Bearer " + "x".repeat(48), "Content-Type": "application/json" },
    body: JSON.stringify({ deviceName: "PC" }),
  }, env);
  assert.equal(wrong.response.status, 401);

  const invalid = await call("/v1/devices/enroll", {
    method: "POST",
    headers: { Authorization: "Bearer " + env.ENROLLMENT_SECRET, "Content-Type": "application/json" },
    body: JSON.stringify({ deviceName: "" }),
  }, env);
  assert.equal(invalid.response.status, 400);
});

test("device can inspect itself, ping, and self-revoke", async () => {
  const env = makeEnv();
  const registered = await enroll(env);
  const token = registered.body.deviceToken;
  const me = await call("/v1/devices/me", { headers: { Authorization: "Bearer " + token } }, env);
  assert.equal(me.response.status, 200);
  assert.equal(me.body.device.id, registered.body.device.id);

  const ping = await call("/v1/devices/me/ping", { method: "POST", headers: { Authorization: "Bearer " + token } }, env);
  assert.equal(ping.response.status, 200);

  const revoked = await call("/v1/devices/me", { method: "DELETE", headers: { Authorization: "Bearer " + token } }, env);
  assert.equal(revoked.response.status, 200);
  const denied = await call("/v1/devices/me", { headers: { Authorization: "Bearer " + token } }, env);
  assert.equal(denied.response.status, 401);
});

test("administrator lists metadata and revokes a device", async () => {
  const env = makeEnv();
  const registered = await enroll(env);
  const adminHeaders = { Authorization: "Bearer " + env.ADMIN_API_TOKEN };
  const list = await call("/v1/admin/devices", { headers: adminHeaders }, env);
  assert.equal(list.response.status, 200);
  assert.equal(list.body.devices.length, 1);
  assert.equal("token_hash" in list.body.devices[0], false);
  assert.equal(JSON.stringify(list.body).includes(registered.body.deviceToken), false);

  const id = registered.body.device.id;
  const revoked = await call("/v1/admin/devices/" + id + "/revoke", { method: "POST", headers: adminHeaders }, env);
  assert.equal(revoked.response.status, 200);
  const denied = await call("/v1/devices/me", { headers: { Authorization: "Bearer " + registered.body.deviceToken } }, env);
  assert.equal(denied.response.status, 401);
});

test("admin audit endpoint returns metadata only", async () => {
  const env = makeEnv();
  await enroll(env);
  const result = await call("/v1/admin/audit", {
    headers: { Authorization: "Bearer " + env.ADMIN_API_TOKEN },
  }, env);
  assert.equal(result.response.status, 200);
  assert.equal(result.body.events[0].action, "device.enrolled");
});

test("missing storage fails closed and unknown routes return JSON errors", async () => {
  const noDb = await call("/v1/devices/enroll", {
    method: "POST",
    headers: { Authorization: "Bearer " + "x".repeat(48), "Content-Type": "application/json" },
    body: JSON.stringify({ deviceName: "PC" }),
  }, makeEnv({ DB: null }));
  assert.equal(noDb.response.status, 503);
  const missing = await call("/unknown");
  assert.equal(missing.response.status, 404);
  assert.equal(missing.body.error.code, "not_found");
});
