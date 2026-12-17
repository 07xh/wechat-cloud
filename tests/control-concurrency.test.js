import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker, { sha256Hex } from "../src/index.js";
import { pollControl, reportControl, saveControl } from "../src/control.js";

const id = "wxd_" + "A".repeat(24);
const keyA = "A".repeat(43);
const keyB = "B".repeat(43);
const groupA = { key: keyA, label: "群A" };
const groupB = { key: keyB, label: "群B" };
const token = "test-only-" + "b".repeat(48);

async function fixture(t) {
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  for (const name of ["0001_init.sql", "0002_pairing_and_sync.sql", "0003_device_controls.sql"]) {
    sql.exec(readFileSync(new URL("../migrations/" + name, import.meta.url), "utf8"));
  }
  const stale = new Date(Date.now() - 3600_000).toISOString();
  sql.prepare("INSERT INTO devices (id, name, token_hash, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)")
    .run(id, "test-device", await sha256Hex(token), stale, stale);
  const hooks = {};
  const db = { prepare(query) {
    return { bind(...params) {
      return {
        async first() {
          const row = sql.prepare(query).get(...params) ?? null;
          await hooks.afterRead?.(query, row);
          return row;
        },
        async run() {
          await hooks.beforeWrite?.(query);
          const { changes } = sql.prepare(query).run(...params);
          hooks.afterWrite?.(query, changes);
          return { meta: { changes } };
        },
      };
    } };
  } };
  return { db, sql, hooks };
}

test("SQLite: property order and legacy group ordering cannot bump the revision", async (t) => {
  const { db, sql } = await fixture(t);
  const device = { id };
  const first = await pollControl(db, device, [groupA, groupB]);
  const swapped = await pollControl(db, device, [{ label: "群B", key: keyB }, { label: "群A", key: keyA }]);
  assert.equal(swapped.revision, first.revision);
  sql.prepare("UPDATE device_controls SET groups_json = ? WHERE device_id = ?")
    .run(JSON.stringify([{ label: "群B", key: keyB }, { label: "群A", key: keyA }]), id);
  const old = await pollControl(db, device, [groupA, groupB]);
  assert.equal(old.revision, first.revision);
  const renamed = await pollControl(db, device, [groupA, { ...groupB, label: "群B改名" }]);
  assert.equal(renamed.revision, first.revision + 1);
  const removed = await pollControl(db, device, [groupA]);
  assert.equal(removed.revision, renamed.revision + 1);
});

test("SQLite: pause records a run queued between reading and updating", async (t) => {
  const { db, hooks } = await fixture(t);
  const first = await pollControl(db, { id }, [groupA]);
  hooks.beforeWrite = async (query) => {
    if (query.includes("SET policy_json")) {
      hooks.beforeWrite = null;
      await saveControl(db, id, { revision: first.revision, run: true });
    }
  };
  const result = await saveControl(db, id, { revision: first.revision, policy: { ...first.policy, enabled: false } });
  assert.equal(result.control.waitingForRun, false);
  assert.equal(result.clearedPendingRun, true);
});

test("SQLite: pause does not record cancellation if the device claimed the run first", async (t) => {
  const { db, hooks } = await fixture(t);
  const first = await pollControl(db, { id }, [groupA]);
  await saveControl(db, id, { revision: first.revision, run: true });
  hooks.beforeWrite = async (query) => {
    if (query.includes("SET policy_json")) {
      hooks.beforeWrite = null;
      await reportControl(db, { id }, { op: "report", revision: first.revision, state: "running", request: 1, counts: {} });
    }
  };
  const result = await saveControl(db, id, { revision: first.revision, policy: { ...first.policy, enabled: false } });
  assert.equal(result.control.waitingForRun, false);
  assert.equal(result.clearedPendingRun, false);
});

test("SQLite: two simultaneous requests share one successful last-seen update", async (t) => {
  const { db, hooks } = await fixture(t);
  let reads = 0, writes = 0, release;
  const barrier = new Promise(resolve => { release = resolve; });
  hooks.afterRead = async (query) => {
    if (!query.includes("WHERE token_hash = ?")) return;
    if (++reads === 2) release();
    await barrier;
  };
  hooks.afterWrite = (query, changes) => {
    if (query.startsWith("UPDATE devices SET last_seen_at")) writes += changes;
  };
  const get = async () => {
    const res = await worker.fetch(new Request("https://wechat-cloud.test/v1/devices/me",
      { headers: { authorization: "Bearer " + token } }), { DB: db });
    assert.equal(res.status, 200);
    return (await res.json()).device.last_seen_at;
  };
  const timestamps = await Promise.all([get(), get()]);
  assert.equal(writes, 1);
  assert.equal(timestamps[0], timestamps[1]);
});
