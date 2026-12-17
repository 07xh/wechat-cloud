export class ControlError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

const initialPolicy = {
  enabled: true,
  days: [0, 1, 2, 3, 4, 5, 6],
  start: 420,
  end: 1380,
  interval: 15,
  disabledGroups: [],
  senderRoles: [],
  scope: {
    school: "", campus: "", grade: "", major: "", class: "",
    ownRoles: [], excludePhrases: [],
  },
  rules: {
    extraHomework: [], extraExam: [], extraSignup: [], extraActivity: [],
    ignorePhrases: [], associationSeconds: 180, duplicateWindowDays: 7,
  },
};

const roles = new Set(["teacher", "class_rep", "monitor", "student", "other"]);
const deviceIdPattern = /^wxd_[A-Za-z0-9_-]{24}$/;
const groupIdPattern = /^[A-Za-z0-9_-]{43}$/;
const reportStates = new Set(["paused", "local_off", "waiting", "running", "complete", "read_error", "upload_error"]);
const fail = (code, status = 422) => { throw new ControlError(status, code); };
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const unique = (values) => new Set(values).size === values.length;
const fields = (value, keys) => value && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const hasControls = (value) => [...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
const changed = (result) => (result?.meta?.changes ?? 0) === 1;

function textList(value, maxItems, maxLength) {
  if (!Array.isArray(value) || value.length > maxItems ||
      !value.every((item) => typeof item === "string" && item.trim().length > 0 &&
        item.trim().length <= maxLength && item === item.trim() && !hasControls(item)) ||
      !unique(value.map((item) => item.toLocaleLowerCase()))) fail("invalid_policy");
  return [...value];
}

function validateSenderRoles(value) {
  if (!Array.isArray(value) || value.length > 100) fail("invalid_policy");
  const seen = new Set();
  return value.map((item) => {
    if (!fields(item, ["groupKey", "senderName", "role"]) ||
        typeof item.groupKey !== "string" || !groupIdPattern.test(item.groupKey) ||
        typeof item.senderName !== "string" || !item.senderName.trim() ||
        item.senderName.length > 80 || item.senderName !== item.senderName.trim() ||
        hasControls(item.senderName) || !roles.has(item.role)) fail("invalid_policy");
    const key = item.groupKey + "|" + item.senderName.toLocaleLowerCase();
    if (seen.has(key)) fail("invalid_policy");
    seen.add(key);
    return { groupKey: item.groupKey, senderName: item.senderName, role: item.role };
  });
}

function validateScope(value) {
  const keys = ["school", "campus", "grade", "major", "class", "ownRoles", "excludePhrases"];
  if (!fields(value, keys)) fail("invalid_policy");
  for (const key of ["school", "campus", "grade", "major", "class"]) {
    const item = value[key];
    if (typeof item !== "string" || item !== item.trim() || item.length > 80 || hasControls(item)) {
      fail("invalid_policy");
    }
  }
  return {
    school: value.school, campus: value.campus, grade: value.grade, major: value.major, class: value.class,
    ownRoles: textList(value.ownRoles, 20, 40),
    excludePhrases: textList(value.excludePhrases, 40, 80),
  };
}

function validateRules(value) {
  const keys = ["extraHomework", "extraExam", "extraSignup", "extraActivity", "ignorePhrases",
    "associationSeconds", "duplicateWindowDays"];
  if (!fields(value, keys) || ![60, 120, 180, 300].includes(value.associationSeconds) ||
      ![3, 7, 14].includes(value.duplicateWindowDays)) fail("invalid_policy");
  return {
    extraHomework: textList(value.extraHomework, 40, 48),
    extraExam: textList(value.extraExam, 40, 48),
    extraSignup: textList(value.extraSignup, 40, 48),
    extraActivity: textList(value.extraActivity, 40, 48),
    ignorePhrases: textList(value.ignorePhrases, 40, 80),
    associationSeconds: value.associationSeconds,
    duplicateWindowDays: value.duplicateWindowDays,
  };
}

export function validatePolicy(value) {
  const keys = Object.keys(initialPolicy);
  if (!fields(value, keys) || typeof value.enabled !== "boolean" ||
      !Array.isArray(value.days) || value.days.length < 1 || value.days.length > 7 ||
      !unique(value.days) || !value.days.every((day) => integer(day, 0, 6)) ||
      !integer(value.start, 0, 1425) || !integer(value.end, 0, 1425) || value.start > value.end ||
      value.start % 15 !== 0 || value.end % 15 !== 0 ||
      ![15, 30, 45, 60, 90, 120].includes(value.interval) ||
      !Array.isArray(value.disabledGroups) || value.disabledGroups.length > 36 ||
      !unique(value.disabledGroups) ||
      !value.disabledGroups.every((key) => typeof key === "string" && groupIdPattern.test(key))) {
    fail("invalid_policy");
  }
  return {
    enabled: value.enabled,
    days: [...value.days].sort(),
    start: value.start,
    end: value.end,
    interval: value.interval,
    disabledGroups: [...value.disabledGroups].sort(),
    senderRoles: validateSenderRoles(value.senderRoles),
    scope: validateScope(value.scope),
    rules: validateRules(value.rules),
  };
}

function validateGroups(groups) {
  if (!Array.isArray(groups) || groups.length < 1 || groups.length > 36 ||
      !groups.every((row) => fields(row, ["key", "label"]) &&
        typeof row.key === "string" && groupIdPattern.test(row.key) &&
        typeof row.label === "string" && row.label.length >= 1 && row.label.length <= 80 &&
        !hasControls(row.label)) ||
      !unique(groups.map((row) => row.key))) fail("invalid_groups");
  return groups.map(({ key, label }) => ({ key, label })).sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
}

function parseJson(value, fallback) {
  try {
    const parsed = JSON.parse(value);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function readControl(db, id) {
  return db.prepare(
    "SELECT c.*, d.name AS device_name FROM device_controls c " +
    "JOIN devices d ON d.id = c.device_id WHERE c.device_id = ? AND d.revoked_at IS NULL LIMIT 1"
  ).bind(id).first();
}

function policyOf(row) {
  const raw = parseJson(row.policy_json, {});
  return {
    ...initialPolicy,
    ...raw,
    senderRoles: Array.isArray(raw.senderRoles) ? raw.senderRoles : [],
    scope: { ...initialPolicy.scope, ...(raw.scope && typeof raw.scope === "object" ? raw.scope : {}) },
    rules: { ...initialPolicy.rules, ...(raw.rules && typeof raw.rules === "object" ? raw.rules : {}) },
  };
}

function groupsOf(row) {
  return parseJson(row.groups_json, []);
}

function historyOf(row) {
  const history = parseJson(row.last_run_json, []);
  return Array.isArray(history) ? history : [];
}

function ownerView(row) {
  const history = historyOf(row);
  return {
    id: row.device_id,
    name: row.device_name,
    revision: row.revision,
    policy: policyOf(row),
    groups: groupsOf(row),
    appliedRevision: row.applied_revision,
    state: row.device_state,
    lastContactAt: row.last_contact_at,
    lastRun: history[0] ?? null,
    history,
    groupMetrics: parseJson(row.group_metrics_json, {}),
    waitingForRun: row.requested_run > row.claimed_run,
  };
}

export async function listControls(db) {
  const result = await db.prepare(
    "SELECT c.*, d.name AS device_name FROM device_controls c " +
    "JOIN devices d ON d.id = c.device_id WHERE d.revoked_at IS NULL " +
    "ORDER BY c.last_contact_at DESC LIMIT 100"
  ).bind().all();
  return (result.results ?? []).map(ownerView);
}

export async function saveControl(db, id, input) {
  if (typeof id !== "string" || !deviceIdPattern.test(id) ||
      !input || typeof input !== "object" || Array.isArray(input) ||
      !integer(input.revision, 1, Number.MAX_SAFE_INTEGER)) fail("invalid_policy");

  const row = await readControl(db, id);
  if (!row) fail("device_not_managed", 404);
  if (row.revision !== input.revision) fail("policy_changed", 409);

  if (fields(input, ["revision", "run"]) && input.run === true) {
    const policy = policyOf(row);
    const groups = groupsOf(row);
    if (!policy.enabled || groups.every((group) => policy.disabledGroups.includes(group.key))) {
      fail("device_paused", 409);
    }
    if (row.requested_run === row.claimed_run) {
      const result = await db.prepare(
        "UPDATE device_controls SET requested_run = requested_run + 1 " +
        "WHERE device_id = ? AND revision = ? AND requested_run = claimed_run"
      ).bind(id, input.revision).run();
      if (!changed(result)) fail("policy_changed", 409);
    }
    const current = await readControl(db, id);
    return { control: ownerView(current), action: "control.run_requested" };
  }

  if (!fields(input, ["revision", "policy"])) fail("invalid_policy");
  const policy = validatePolicy(input.policy);
  const groups = new Set(groupsOf(row).map((group) => group.key));
  if (policy.disabledGroups.some((key) => !groups.has(key)) ||
      policy.senderRoles.some((item) => !groups.has(item.groupKey))) fail("invalid_groups", 409);

  const paused = !policy.enabled || [...groups].every((key) => policy.disabledGroups.includes(key));
  const policyJson = JSON.stringify(policy);
  const baseSql = "UPDATE device_controls SET policy_json = ?, revision = revision + 1";
  const where = " WHERE device_id = ? AND revision = ? AND groups_json = ?";
  let clearedPendingRun = false;
  if (!paused) {
    const result = await db.prepare(baseSql + where)
      .bind(policyJson, id, input.revision, row.groups_json).run();
    if (!changed(result)) fail("policy_changed", 409);
  } else {
    let snapshot = row;
    const maxAttempts = 3;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      // Compare counters in the same statement that clears them. A run request
      // and a device claim can change counters without changing revision.
      const result = await db.prepare(baseSql + ", claimed_run = requested_run" + where +
        " AND requested_run = ? AND claimed_run = ?")
        .bind(policyJson, id, input.revision, row.groups_json, snapshot.requested_run, snapshot.claimed_run).run();
      if (changed(result)) {
        clearedPendingRun = snapshot.requested_run > snapshot.claimed_run;
        break;
      }
      if (attempt === maxAttempts - 1) fail("policy_changed", 409);
      snapshot = await readControl(db, id);
      if (!snapshot || snapshot.revision !== input.revision || snapshot.groups_json !== row.groups_json) {
        fail("policy_changed", 409);
      }
    }
  }
  const current = await readControl(db, id);
  return { control: ownerView(current), action: "control.policy_updated", clearedPendingRun };
}

export async function pollControl(db, device, groups, now = new Date().toISOString()) {
  const roster = JSON.stringify(validateGroups(groups));
  await db.prepare(
    "INSERT INTO device_controls " +
    "(device_id, revision, policy_json, groups_json, requested_run, claimed_run, applied_revision, device_state, last_contact_at, last_run_json, group_metrics_json) " +
    "SELECT id, 1, ?, ?, 0, 0, 0, NULL, ?, NULL, '{}' FROM devices WHERE id = ? AND revoked_at IS NULL " +
    "ON CONFLICT(device_id) DO UPDATE SET " +
    // Older rows were not canonicalized. Compare their key/label pairs only
    // when the encoded rosters differ, then rewrite the old encoding in place.
    "revision = CASE " +
    "WHEN device_controls.groups_json = excluded.groups_json THEN device_controls.revision " +
    "WHEN json_valid(device_controls.groups_json) = 0 THEN device_controls.revision + 1 " +
    "WHEN json_type(device_controls.groups_json) != 'array' " +
    "OR json_array_length(device_controls.groups_json) != json_array_length(excluded.groups_json) " +
    "OR EXISTS (SELECT 1 FROM json_each(excluded.groups_json) AS fresh " +
    "WHERE NOT EXISTS (SELECT 1 FROM json_each(device_controls.groups_json) AS old " +
    "WHERE json_extract(device_controls.groups_json, old.fullkey || '.key') = json_extract(fresh.value, '$.key') " +
    "AND json_extract(device_controls.groups_json, old.fullkey || '.label') = json_extract(fresh.value, '$.label'))) " +
    "THEN device_controls.revision + 1 ELSE device_controls.revision END, " +
    "groups_json = excluded.groups_json, " +
    "last_contact_at = excluded.last_contact_at"
  ).bind(JSON.stringify(initialPolicy), roster, now, device.id).run();

  const row = await readControl(db, device.id);
  if (!row) fail("device_unauthorized", 401);

  const keys = new Set(groups.map((group) => group.key));
  const policy = policyOf(row);
  policy.disabledGroups = policy.disabledGroups.filter((key) => keys.has(key));
  policy.senderRoles = policy.senderRoles.filter((item) => keys.has(item.groupKey));
  return {
    revision: row.revision,
    policy,
    request: row.requested_run > row.claimed_run ? row.requested_run : 0,
  };
}

export async function reportControl(db, device, input, now = new Date().toISOString()) {
  if (!fields(input, ["op", "revision", "state", "request", "counts"]) ||
      input.op !== "report" || !integer(input.revision, 1, Number.MAX_SAFE_INTEGER) ||
      !reportStates.has(input.state) || !integer(input.request, 0, Number.MAX_SAFE_INTEGER) ||
      !input.counts || typeof input.counts !== "object" || Array.isArray(input.counts)) {
    fail("invalid_report");
  }

  const row = await readControl(db, device.id);
  if (!row) fail("device_not_managed", 404);
  if (row.revision !== input.revision) fail("policy_changed", 409);
  if (input.request && (input.state !== "running" ||
      row.requested_run !== input.request || input.request <= row.claimed_run)) {
    fail("request_changed", 409);
  }

  const groupKeys = new Set(groupsOf(row).map((group) => group.key));
  const counts = Object.entries(input.counts);
  if ((input.state !== "complete" && counts.length) ||
      counts.some(([key, count]) => !groupKeys.has(key) || !integer(count, 0, 1500))) {
    fail("invalid_report");
  }

  const metrics = Object.fromEntries(
    Object.entries(parseJson(row.group_metrics_json, {})).filter(([key]) => groupKeys.has(key)),
  );
  for (const [key, count] of counts) metrics[key] = { at: now, count };

  const finished = ["complete", "read_error", "upload_error"].includes(input.state);
  const lastRun = finished
    ? JSON.stringify([{ state: input.state, at: now, count: counts.reduce((sum, [, count]) => sum + count, 0) },
      ...historyOf(row)].slice(0, 12))
    : row.last_run_json;
  const applied = input.state === "local_off" ? row.applied_revision : input.revision;

  const result = await db.prepare(
    "UPDATE device_controls SET applied_revision = ?, device_state = ?, claimed_run = ?, " +
    "last_contact_at = ?, last_run_json = ?, group_metrics_json = ? " +
    "WHERE device_id = ? AND revision = ? AND claimed_run = ? AND groups_json = ?"
  ).bind(
    applied, input.state, input.request || row.claimed_run, now, lastRun, JSON.stringify(metrics),
    device.id, input.revision, row.claimed_run, row.groups_json,
  ).run();
  if (!changed(result)) fail("policy_changed", 409);

  if (finished) {
    await db.prepare(
      "INSERT INTO audit_events (id, actor_type, actor_id, action, target_type, target_id, details_json, created_at) " +
      "VALUES (?, 'device', ?, 'control.reported', 'device', ?, ?, ?)"
    ).bind(
      crypto.randomUUID(), device.id, device.id,
      JSON.stringify({ state: input.state, count: counts.reduce((sum, [, count]) => sum + count, 0) }),
      now,
    ).run();
  }
  return { acknowledged: true };
}
