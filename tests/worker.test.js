import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
globalThis.crypto ||= webcrypto;

import worker, { constantTimeEqual, sha256Hex } from "../src/index.js";

class FakeDB {
  constructor() {
    this.devices = new Map();
    this.pairingCodes = new Map();
    this.syncRuns = new Map();
    this.controls = new Map();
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
            if (sql.includes("SELECT id FROM pairing_codes WHERE id = ?")) {
              const row = db.pairingCodes.get(values[0]);
              return row ? { id: row.id } : null;
            }
            if (sql.includes("SELECT id, status FROM sync_runs")) {
              const row = db.syncRuns.get(values[0]);
              return row && row.device_id === values[1] ? { id: row.id, status: row.status } : null;
            }
            if (sql.includes("FROM device_controls") && sql.includes("WHERE c.device_id")) {
              const row = db.controls.get(values[0]);
              const device = db.devices.get(values[0]);
              return row && device && !device.revoked_at ? { ...row, device_name: device.name } : null;
            }
            return null;
          },
          async all() {
            if (sql.includes("FROM devices ORDER BY")) {
              return { results: [...db.devices.values()].map(({ id, name, created_at, last_seen_at, revoked_at }) => ({
                id, name, created_at, last_seen_at, revoked_at,
              })) };
            }
            if (sql.includes("FROM pairing_codes ORDER BY")) {
              return { results: [...db.pairingCodes.values()].map(({ id, created_at, expires_at, consumed_at, revoked_at }) => ({
                id, created_at, expires_at, consumed_at, revoked_at,
              })) };
            }
            if (sql.includes("FROM sync_runs WHERE device_id")) {
              const [deviceId, limit] = values;
              return { results: [...db.syncRuns.values()].filter((r) => r.device_id === deviceId)
                .sort((a, b) => b.started_at.localeCompare(a.started_at)).slice(0, limit)
                .map(({ id, status, started_at, finished_at, client_version, error_code, created_at }) => ({
                  id, status, started_at, finished_at, client_version, error_code, created_at,
                })) };
            }
            if (sql.includes("FROM sync_runs ORDER BY")) {
              const [limit] = values;
              return { results: [...db.syncRuns.values()].sort((a, b) => b.started_at.localeCompare(a.started_at))
                .slice(0, limit).map(({ id, device_id, status, started_at, finished_at, client_version, error_code, created_at }) => ({
                  id, device_id, status, started_at, finished_at, client_version, error_code, created_at,
                })) };
            }
            if (sql.includes("FROM device_controls c")) {
              return { results: [...db.controls.values()].flatMap((row) => {
                const device = db.devices.get(row.device_id);
                return device && !device.revoked_at ? [{ ...row, device_name: device.name }] : [];
              }) };
            }
            if (sql.includes("FROM audit_events ORDER BY")) return { results: db.audits };
            return { results: [] };
          },
          async run() {
            if (sql.includes("INSERT INTO device_controls")) {
              const [policy_json, groups_json, last_contact_at, deviceId] = values;
              const device = db.devices.get(deviceId);
              if (!device || device.revoked_at) return { meta: { changes: 0 } };
              const existing = db.controls.get(deviceId);
              if (existing) {
                const pairs = (json) => JSON.parse(json).map(({ key, label }) => [key, label])
                  .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
                if (JSON.stringify(pairs(existing.groups_json)) !== JSON.stringify(pairs(groups_json))) {
                  existing.revision += 1;
                }
                existing.groups_json = groups_json;
                existing.last_contact_at = last_contact_at;
              } else {
                db.controls.set(deviceId, {
                  device_id: deviceId, revision: 1, policy_json, groups_json,
                  requested_run: 0, claimed_run: 0, applied_revision: 0,
                  device_state: null, last_contact_at, last_run_json: null, group_metrics_json: "{}",
                });
              }
              return { meta: { changes: 1 } };
            }
            if (sql.includes("UPDATE device_controls SET requested_run")) {
              const [deviceId, revision] = values;
              const row = db.controls.get(deviceId);
              if (!row || row.revision !== revision || row.requested_run !== row.claimed_run) return { meta: { changes: 0 } };
              row.requested_run += 1;
              return { meta: { changes: 1 } };
            }
            if (sql.includes("UPDATE device_controls SET policy_json")) {
              const [policy_json, deviceId, revision, groups_json, requestedRun, claimedRun] = values;
              const row = db.controls.get(deviceId);
              if (!row || row.revision !== revision || row.groups_json !== groups_json ||
                  (requestedRun !== undefined && (row.requested_run !== requestedRun || row.claimed_run !== claimedRun))) {
                return { meta: { changes: 0 } };
              }
              row.policy_json = policy_json;
              row.revision += 1;
              if (sql.includes("claimed_run = requested_run")) {
                row.claimed_run = row.requested_run;
              }
              return { meta: { changes: 1 } };
            }
            if (sql.includes("UPDATE device_controls SET applied_revision")) {
              const [applied_revision, device_state, claimed_run, last_contact_at, last_run_json, group_metrics_json,
                deviceId, revision, previousClaimed, groups_json] = values;
              const row = db.controls.get(deviceId);
              if (!row || row.revision !== revision || row.claimed_run !== previousClaimed || row.groups_json !== groups_json) {
                return { meta: { changes: 0 } };
              }
              Object.assign(row, { applied_revision, device_state, claimed_run, last_contact_at, last_run_json, group_metrics_json });
              return { meta: { changes: 1 } };
            }
            if (sql.includes("INSERT INTO pairing_codes")) {
              const [id, code_hash, created_at, expires_at, created_by] = values;
              db.pairingCodes.set(id, { id, code_hash, created_at, expires_at, created_by, consumed_at: null, consumed_by_device_id: null, revoked_at: null });
              return { meta: { changes: 1 } };
            }
            if (sql.includes("UPDATE pairing_codes SET revoked_at")) {
              const [revoked_at, id, now] = values;
              const row = db.pairingCodes.get(id);
              if (!row || row.consumed_at || row.revoked_at || row.expires_at <= now) return { meta: { changes: 0 } };
              row.revoked_at = revoked_at;
              return { meta: { changes: 1 } };
            }
            if (sql.includes("UPDATE pairing_codes SET consumed_at")) {
              const [consumed_at, deviceId, codeHash, now] = values;
              const row = [...db.pairingCodes.values()].find((p) => p.code_hash === codeHash);
              if (!row || row.consumed_at || row.revoked_at || row.expires_at <= now) return { meta: { changes: 0 } };
              row.consumed_at = consumed_at;
              row.consumed_by_device_id = deviceId;
              return { meta: { changes: 1 } };
            }
            if (sql.includes("INSERT INTO devices") && sql.includes("SELECT")) {
              const [id, name, token_hash, created_at, last_seen_at, codeHash, consumedAt, consumedBy, now] = values;
              const code = [...db.pairingCodes.values()].find((p) =>
                p.code_hash === codeHash && p.consumed_at === consumedAt &&
                p.consumed_by_device_id === consumedBy && !p.revoked_at && p.expires_at > now);
              if (!code) return { meta: { changes: 0 } };
              db.devices.set(id, { id, name, token_hash, created_at, last_seen_at, revoked_at: null });
              return { meta: { changes: 1 } };
            }
            if (sql.includes("INSERT INTO devices")) {
              const [id, name, token_hash, created_at, last_seen_at] = values;
              db.devices.set(id, { id, name, token_hash, created_at, last_seen_at, revoked_at: null });
              return { meta: { changes: 1 } };
            }
            if (sql.includes("INSERT INTO audit_events")) {
              if (sql.includes("SELECT") && sql.includes("WHERE EXISTS")) {
                const [id, actor_id, target_id, details_json, created_at, deviceId] = values;
                if (!db.devices.has(deviceId)) return { meta: { changes: 0 } };
                db.audits.push({ id, actor_type: "device", actor_id, action: "device.paired", target_type: "device", target_id, details_json, created_at });
                return { meta: { changes: 1 } };
              }
              const [id, actor_type, actor_id, action, target_type, target_id, details_json, created_at] = values;
              db.audits.push({ id, actor_type, actor_id, action, target_type, target_id, details_json, created_at });
              return { meta: { changes: 1 } };
            }
            if (sql.includes("INSERT INTO sync_runs")) {
              const [id, device_id, started_at, client_version, created_at, updated_at] = values;
              db.syncRuns.set(id, { id, device_id, status: "running", started_at, finished_at: null, client_version, error_code: null, created_at, updated_at });
              return { meta: { changes: 1 } };
            }
            if (sql.includes("UPDATE sync_runs SET status")) {
              const [status, finished_at, error_code, updated_at, id, deviceId] = values;
              const row = db.syncRuns.get(id);
              if (!row || row.device_id !== deviceId || row.status !== "running") return { meta: { changes: 0 } };
              Object.assign(row, { status, finished_at, error_code, updated_at });
              return { meta: { changes: 1 } };
            }
            if (sql.includes("UPDATE devices SET last_seen_at")) {
              const [last_seen_at, id, cutoff] = values;
              const row = db.devices.get(id);
              if (!row || row.revoked_at !== null) return { meta: { changes: 0 } };
              const previous = Date.parse(row.last_seen_at);
              if (Number.isFinite(previous) && (sql.includes(" <= ") ? previous > Date.parse(cutoff) : previous >= Date.parse(cutoff))) {
                return { meta: { changes: 0 } };
              }
              row.last_seen_at = last_seen_at;
              return { meta: { changes: 1 } };
            }
            if (sql.includes("UPDATE devices SET revoked_at")) {
              const [revoked_at, id] = values;
              const row = db.devices.get(id);
              if (!row || row.revoked_at !== null) return { meta: { changes: 0 } };
              row.revoked_at = revoked_at;
              return { meta: { changes: 1 } };
            }
            throw new Error("Unexpected SQL: " + sql);
          },
        };
      },
    };
  }

  async batch(statements) {
    const results = [];
    for (const statement of statements) results.push(await statement.run());
    return results;
  }
}

function makeEnv(overrides = {}) {
  return {
    DB: new FakeDB(),
    ADMIN_API_TOKEN: "administrator-secret-for-tests-32-bytes-min",
    CORS_ORIGINS: "https://console.example.test",
    ...overrides,
  };
}

async function call(path, options = {}, env = makeEnv()) {
  const response = await worker.fetch(new Request("https://wechat-cloud.test" + path, options), env);
  return { response, body: response.status === 204 ? null : await response.json() };
}

function adminHeaders(env) {
  return { Authorization: "Bearer " + env.ADMIN_API_TOKEN };
}

async function createPairing(env, expiresInMinutes = 10) {
  return call("/v1/admin/pairing-codes", {
    method: "POST",
    headers: { ...adminHeaders(env), "Content-Type": "application/json" },
    body: JSON.stringify({ expiresInMinutes }),
  }, env);
}

async function pair(env, pairingCode, name = "My Windows PC") {
  return call("/v1/devices/pair", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pairingCode, deviceName: name }),
  }, env);
}

test("health and metadata endpoints expose only implemented features", async () => {
  const { response, body } = await call("/healthz");
  assert.equal(response.status, 200);
  assert.equal(body.service, "wechat-cloud");
  assert.equal(response.headers.get("cache-control"), "no-store");
  const meta = await call("/v1/meta");
  assert.deepEqual(meta.body.features, ["one-time-device-pairing", "device-management", "sync-metadata", "remote-control-policy", "audit-events"]);
});

test("CORS rejects unapproved origins and reflects only approved origins", async () => {
  const denied = await call("/healthz", { headers: { Origin: "https://bad.example.test" } });
  assert.equal(denied.response.status, 403);
  const allowed = await call("/healthz", { headers: { Origin: "https://console.example.test" } });
  assert.equal(allowed.response.headers.get("access-control-allow-origin"), "https://console.example.test");
});

test("constant-time comparison and SHA-256 digest helpers work", async () => {
  assert.equal(constantTimeEqual("secret", "secret"), true);
  assert.equal(constantTimeEqual("secret", "different"), false);
  assert.equal((await sha256Hex("abc")).length, 64);
});

test("admin pairing code is random, short-lived, and only its digest is stored", async () => {
  const env = makeEnv();
  const created = await createPairing(env, 10);
  assert.equal(created.response.status, 201);
  assert.match(created.body.pairingCode, /^[A-Za-z0-9_-]{43}$/);
  const row = env.DB.pairingCodes.get(created.body.pairing.id);
  assert.equal(row.code_hash, await sha256Hex(created.body.pairingCode));
  assert.notEqual(row.code_hash, created.body.pairingCode);
  assert.ok(Date.parse(row.expires_at) - Date.parse(row.created_at) >= 9 * 60_000);
  assert.equal(env.DB.audits[0].action, "pairing_code.created");
});

test("pairing code can enroll one device once; token digest is stored", async () => {
  const env = makeEnv();
  const created = await createPairing(env);
  const code = created.body.pairingCode;
  const enrolled = await pair(env, code);
  assert.equal(enrolled.response.status, 201);
  assert.equal(enrolled.body.device.name, "My Windows PC");
  assert.ok(enrolled.body.deviceToken.length >= 40);
  assert.match(enrolled.body.device.id, /^wxd_[A-Za-z0-9_-]{24}$/);
  assert.match(enrolled.body.deviceToken, /^wxu_[A-Za-z0-9_-]{43}$/);
  const device = env.DB.devices.get(enrolled.body.device.id);
  assert.equal(device.token_hash, await sha256Hex(enrolled.body.deviceToken));
  assert.notEqual(device.token_hash, enrolled.body.deviceToken);
  const replay = await pair(env, code, "Second PC");
  assert.equal(replay.response.status, 401);
  assert.equal(env.DB.devices.size, 1);
});

test("concurrent attempts cannot consume one pairing code twice", async () => {
  const env = makeEnv();
  const created = await createPairing(env);
  const attempts = await Promise.all([
    pair(env, created.body.pairingCode, "Concurrent PC A"),
    pair(env, created.body.pairingCode, "Concurrent PC B"),
  ]);
  assert.equal(attempts.filter((item) => item.response.status === 201).length, 1);
  assert.equal(attempts.filter((item) => item.response.status === 401).length, 1);
  assert.equal(env.DB.devices.size, 1);
});

test("revoked and expired pairing codes cannot enroll devices", async () => {
  const env = makeEnv();
  const revoked = await createPairing(env);
  const revokeResult = await call("/v1/admin/pairing-codes/" + revoked.body.pairing.id + "/revoke", {
    method: "POST", headers: adminHeaders(env),
  }, env);
  assert.equal(revokeResult.response.status, 200);
  const denied = await pair(env, revoked.body.pairingCode);
  assert.equal(denied.response.status, 401);

  const expired = await createPairing(env);
  env.DB.pairingCodes.get(expired.body.pairing.id).expires_at = "2000-01-01T00:00:00.000Z";
  const expiredDenied = await pair(env, expired.body.pairingCode);
  assert.equal(expiredDenied.response.status, 401);
});

test("admin list never returns pairing code hashes or raw codes", async () => {
  const env = makeEnv();
  const created = await createPairing(env);
  const list = await call("/v1/admin/pairing-codes", { headers: adminHeaders(env) }, env);
  assert.equal(list.response.status, 200);
  assert.equal(list.body.pairingCodes.length, 1);
  assert.equal(list.body.pairingCodes[0].status, "active");
  assert.equal(JSON.stringify(list.body).includes(created.body.pairingCode), false);
  assert.equal("code_hash" in list.body.pairingCodes[0], false);
});

test("admin credentials are mandatory and missing configuration fails closed", async () => {
  const env = makeEnv({ ADMIN_API_TOKEN: undefined });
  const result = await call("/v1/admin/pairing-codes", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  }, env);
  assert.equal(result.response.status, 503);
});

test("device can inspect itself, ping, and revoke its own credential", async () => {
  const env = makeEnv();
  const created = await createPairing(env);
  const paired = await pair(env, created.body.pairingCode);
  const token = paired.body.deviceToken;
  const me = await call("/v1/devices/me", { headers: { Authorization: "Bearer " + token } }, env);
  assert.equal(me.response.status, 200);
  assert.equal(me.body.device.id, paired.body.device.id);
  const ping = await call("/v1/devices/me/ping", { method: "POST", headers: { Authorization: "Bearer " + token } }, env);
  assert.equal(ping.response.status, 200);
  const revoked = await call("/v1/devices/me", { method: "DELETE", headers: { Authorization: "Bearer " + token } }, env);
  assert.equal(revoked.response.status, 200);
  const denied = await call("/v1/devices/me", { headers: { Authorization: "Bearer " + token } }, env);
  assert.equal(denied.response.status, 401);
});

test("device can start and finish a sync run without sending content", async () => {
  const env = makeEnv();
  const created = await createPairing(env);
  const paired = await pair(env, created.body.pairingCode);
  const token = paired.body.deviceToken;
  const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
  const started = await call("/v1/devices/me/sync-runs", {
    method: "POST", headers, body: JSON.stringify({ clientVersion: "0.1.2" }),
  }, env);
  assert.equal(started.response.status, 201);
  const runId = started.body.syncRun.id;
  const finished = await call("/v1/devices/me/sync-runs/" + runId, {
    method: "PATCH", headers, body: JSON.stringify({ status: "success" }),
  }, env);
  assert.equal(finished.response.status, 200);
  assert.equal(finished.body.syncRun.status, "success");
  const ownRuns = await call("/v1/devices/me/sync-runs", { headers: { Authorization: "Bearer " + token } }, env);
  assert.equal(ownRuns.body.syncRuns.length, 1);
  assert.equal(ownRuns.body.syncRuns[0].client_version, "0.1.2");
  const adminRuns = await call("/v1/admin/sync-runs", { headers: adminHeaders(env) }, env);
  assert.equal(adminRuns.response.status, 200);
  assert.equal(adminRuns.body.syncRuns[0].device_id, paired.body.device.id);
});

test("a device cannot finish another device's sync run or finish twice", async () => {
  const env = makeEnv();
  const firstCode = await createPairing(env);
  const first = await pair(env, firstCode.body.pairingCode, "First PC");
  const secondCode = await createPairing(env);
  const second = await pair(env, secondCode.body.pairingCode, "Second PC");
  const start = await call("/v1/devices/me/sync-runs", {
    method: "POST",
    headers: { Authorization: "Bearer " + first.body.deviceToken, "Content-Type": "application/json" },
    body: "{}",
  }, env);
  const runId = start.body.syncRun.id;
  const crossDevice = await call("/v1/devices/me/sync-runs/" + runId, {
    method: "PATCH",
    headers: { Authorization: "Bearer " + second.body.deviceToken, "Content-Type": "application/json" },
    body: JSON.stringify({ status: "success" }),
  }, env);
  assert.equal(crossDevice.response.status, 404);
  const finish = await call("/v1/devices/me/sync-runs/" + runId, {
    method: "PATCH",
    headers: { Authorization: "Bearer " + first.body.deviceToken, "Content-Type": "application/json" },
    body: JSON.stringify({ status: "success" }),
  }, env);
  assert.equal(finish.response.status, 200);
  const replay = await call("/v1/devices/me/sync-runs/" + runId, {
    method: "PATCH",
    headers: { Authorization: "Bearer " + first.body.deviceToken, "Content-Type": "application/json" },
    body: JSON.stringify({ status: "failed", errorCode: "network_error" }),
  }, env);
  assert.equal(replay.response.status, 409);
});

test("device control poll initializes policy and admin can update it", async () => {
  const env = makeEnv();
  const code = await createPairing(env);
  const paired = await pair(env, code.body.pairingCode);
  const token = paired.body.deviceToken;
  const groupKey = "G".repeat(43);
  const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };

  const firstPoll = await call("/v1/devices/me/control", {
    method: "POST", headers,
    body: JSON.stringify({ op: "poll", groups: [{ key: groupKey, label: "课程群" }] }),
  }, env);
  assert.equal(firstPoll.response.status, 200);
  assert.equal(firstPoll.body.revision, 1);
  assert.equal(firstPoll.body.policy.enabled, true);

  const controls = await call("/v1/admin/controls", { headers: adminHeaders(env) }, env);
  assert.equal(controls.response.status, 200);
  assert.equal(controls.body.controls.length, 1);
  assert.equal(controls.body.controls[0].id, paired.body.device.id);

  const policy = structuredClone(firstPoll.body.policy);
  policy.interval = 30;
  const saved = await call("/v1/admin/devices/" + paired.body.device.id + "/control", {
    method: "PATCH",
    headers: { ...adminHeaders(env), "Content-Type": "application/json" },
    body: JSON.stringify({ revision: 1, policy }),
  }, env);
  assert.equal(saved.response.status, 200);
  assert.equal(saved.body.control.revision, 2);
  assert.equal(saved.body.control.policy.interval, 30);

  const secondPoll = await call("/v1/devices/me/control", {
    method: "POST", headers,
    body: JSON.stringify({ op: "poll", groups: [{ key: groupKey, label: "课程群" }] }),
  }, env);
  assert.equal(secondPoll.body.revision, 2);
  assert.equal(secondPoll.body.policy.interval, 30);
});

test("admin run request is claimed once and device reports metadata only", async () => {
  const env = makeEnv();
  const code = await createPairing(env);
  const paired = await pair(env, code.body.pairingCode);
  const token = paired.body.deviceToken;
  const id = paired.body.device.id;
  const groupKey = "R".repeat(43);
  const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };

  const poll = await call("/v1/devices/me/control", {
    method: "POST", headers,
    body: JSON.stringify({ op: "poll", groups: [{ key: groupKey, label: "课程群" }] }),
  }, env);
  const request = await call("/v1/admin/devices/" + id + "/control", {
    method: "PATCH",
    headers: { ...adminHeaders(env), "Content-Type": "application/json" },
    body: JSON.stringify({ revision: poll.body.revision, run: true }),
  }, env);
  assert.equal(request.response.status, 200);
  assert.equal(request.body.control.waitingForRun, true);

  const claimed = await call("/v1/devices/me/control", {
    method: "POST", headers,
    body: JSON.stringify({ op: "poll", groups: [{ key: groupKey, label: "课程群" }] }),
  }, env);
  assert.equal(claimed.body.request, 1);

  const running = await call("/v1/devices/me/control", {
    method: "POST", headers,
    body: JSON.stringify({ op: "report", revision: claimed.body.revision, state: "running", request: 1, counts: {} }),
  }, env);
  assert.equal(running.response.status, 200);

  const nextPoll = await call("/v1/devices/me/control", {
    method: "POST", headers,
    body: JSON.stringify({ op: "poll", groups: [{ key: groupKey, label: "课程群" }] }),
  }, env);
  assert.equal(nextPoll.body.request, 0);

  const completed = await call("/v1/devices/me/control", {
    method: "POST", headers,
    body: JSON.stringify({ op: "report", revision: nextPoll.body.revision, state: "complete", request: 0, counts: { [groupKey]: 3 } }),
  }, env);
  assert.equal(completed.response.status, 200);

  const view = await call("/v1/admin/controls", { headers: adminHeaders(env) }, env);
  assert.equal(view.body.controls[0].lastRun.state, "complete");
  assert.equal(view.body.controls[0].groupMetrics[groupKey].count, 3);
});

test("control API rejects unapproved groups, stale revisions, and content fields", async () => {
  const env = makeEnv();
  const code = await createPairing(env);
  const paired = await pair(env, code.body.pairingCode);
  const token = paired.body.deviceToken;
  const groupKey = "X".repeat(43);
  const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };

  const poll = await call("/v1/devices/me/control", {
    method: "POST", headers,
    body: JSON.stringify({ op: "poll", groups: [{ key: groupKey, label: "课程群" }] }),
  }, env);
  const invalid = await call("/v1/devices/me/control", {
    method: "POST", headers,
    body: JSON.stringify({ op: "poll", groups: [{ key: groupKey, label: "课程群" }], messages: ["no"] }),
  }, env);
  assert.equal(invalid.response.status, 400);

  const stale = await call("/v1/admin/devices/" + paired.body.device.id + "/control", {
    method: "PATCH",
    headers: { ...adminHeaders(env), "Content-Type": "application/json" },
    body: JSON.stringify({ revision: poll.body.revision + 1, run: true }),
  }, env);
  assert.equal(stale.response.status, 409);
});

test("group roster changes bump revision, while reordered identical rosters do not", async () => {
  const env = makeEnv();
  const code = await createPairing(env);
  const paired = await pair(env, code.body.pairingCode);
  const headers = { Authorization: "Bearer " + paired.body.deviceToken, "Content-Type": "application/json" };
  const keyA = "A".repeat(43);
  const keyB = "B".repeat(43);

  const first = await call("/v1/devices/me/control", {
    method: "POST", headers,
    body: JSON.stringify({ op: "poll", groups: [{ key: keyB, label: "群B" }, { key: keyA, label: "群A" }] }),
  }, env);
  assert.equal(first.body.revision, 1);

  const reordered = await call("/v1/devices/me/control", {
    method: "POST", headers,
    body: JSON.stringify({ op: "poll", groups: [{ key: keyA, label: "群A" }, { key: keyB, label: "群B" }] }),
  }, env);
  assert.equal(reordered.body.revision, 1);

  const renamed = await call("/v1/devices/me/control", {
    method: "POST", headers,
    body: JSON.stringify({ op: "poll", groups: [{ key: keyA, label: "群A-改名" }, { key: keyB, label: "群B" }] }),
  }, env);
  assert.equal(renamed.body.revision, 2);
});

test("policy update preserves pending run when active and clears it when paused", async () => {
  const env = makeEnv();
  const code = await createPairing(env);
  const paired = await pair(env, code.body.pairingCode);
  const id = paired.body.device.id;
  const groupKey = "P".repeat(43);
  const devHeaders = { Authorization: "Bearer " + paired.body.deviceToken, "Content-Type": "application/json" };
  const admHeaders = { ...adminHeaders(env), "Content-Type": "application/json" };

  const poll = await call("/v1/devices/me/control", {
    method: "POST", headers: devHeaders,
    body: JSON.stringify({ op: "poll", groups: [{ key: groupKey, label: "课程群" }] }),
  }, env);
  await call(`/v1/admin/devices/${id}/control`, {
    method: "PATCH", headers: admHeaders,
    body: JSON.stringify({ revision: 1, run: true }),
  }, env);

  const updatedActive = await call(`/v1/admin/devices/${id}/control`, {
    method: "PATCH", headers: admHeaders,
    body: JSON.stringify({ revision: 1, policy: { ...poll.body.policy, interval: 30 } }),
  }, env);
  assert.equal(updatedActive.response.status, 200);
  assert.equal(updatedActive.body.control.revision, 2);
  assert.equal(updatedActive.body.control.waitingForRun, true);

  const updatedPaused = await call(`/v1/admin/devices/${id}/control`, {
    method: "PATCH", headers: admHeaders,
    body: JSON.stringify({ revision: 2, policy: { ...updatedActive.body.control.policy, enabled: false } }),
  }, env);
  assert.equal(updatedPaused.response.status, 200);
  assert.equal(updatedPaused.body.control.revision, 3);
  assert.equal(updatedPaused.body.control.waitingForRun, false);
});

test("device last_seen_at writes are throttled except on explicit ping", async () => {
  const env = makeEnv();
  const code = await createPairing(env);
  const paired = await pair(env, code.body.pairingCode);
  const token = paired.body.deviceToken;
  const device = env.DB.devices.get(paired.body.device.id);

  const recentSeen = new Date(Date.now() - 10_000).toISOString();
  device.last_seen_at = recentSeen;
  await call("/v1/devices/me", { headers: { Authorization: "Bearer " + token } }, env);
  assert.equal(device.last_seen_at, recentSeen);

  await call("/v1/devices/me/ping", { method: "POST", headers: { Authorization: "Bearer " + token } }, env);
  assert.notEqual(device.last_seen_at, recentSeen);

  const staleSeen = "2026-01-01T00:00:00.000Z";
  device.last_seen_at = staleSeen;
  await call("/v1/devices/me", { headers: { Authorization: "Bearer " + token } }, env);
  assert.notEqual(device.last_seen_at, staleSeen);

  device.last_seen_at = staleSeen;
  await call("/v1/devices/me", { method: "DELETE", headers: { Authorization: "Bearer " + token } }, env);
  assert.equal(device.last_seen_at, staleSeen);
});

test("invalid input, legacy enrollment, and unknown routes fail closed", async () => {
  const env = makeEnv();
  const invalidPair = await pair(env, "short");
  assert.equal(invalidPair.response.status, 401);
  const legacy = await call("/v1/devices/enroll", { method: "POST" }, env);
  assert.equal(legacy.response.status, 404);
  const invalidTtl = await createPairing(env, 120);
  assert.equal(invalidTtl.response.status, 400);
  const unknown = await call("/unknown");
  assert.equal(unknown.response.status, 404);
});

test("sync API rejects message payloads and unknown fields", async () => {
  const env = makeEnv();
  const created = await createPairing(env);
  const paired = await pair(env, created.body.pairingCode);
  const result = await call("/v1/devices/me/sync-runs", {
    method: "POST",
    headers: { Authorization: "Bearer " + paired.body.deviceToken, "Content-Type": "application/json" },
    body: JSON.stringify({ clientVersion: "0.1.0", messages: [{ text: "must not be accepted" }] }),
  }, env);
  assert.equal(result.response.status, 400);
  assert.equal(result.body.error.code, "unexpected_fields");
  assert.equal(env.DB.syncRuns.size, 0);
});

test("missing storage fails closed", async () => {
  const env = makeEnv({ DB: null });
  const result = await call("/v1/devices/pair", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pairingCode: "A".repeat(43), deviceName: "PC" }),
  }, env);
  assert.equal(result.response.status, 503);
});
