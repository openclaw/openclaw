// Read-only observations of work admitted by the installed Gateway. Never seed authority in SQL.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readDatabase } from "./observations.mjs";

const namespace = createHash("sha256")
  .update(JSON.stringify(["voice-call", "voicecall", "accepted-calls", 1]))
  .digest("hex");

function readRecords(database) {
  return readDatabase(database, (db) =>
    db
      .prepare("SELECT value_json FROM plugin_state_entries WHERE plugin_id = ? AND namespace = ?")
      .all("core:plugin-session-work", namespace)
      .map(({ value_json }) => JSON.parse(value_json)),
  );
}

export function listAcceptedCallIdentities(database) {
  return readRecords(database)
    .map((record) => record.identity)
    .toSorted((a, b) => a.callId.localeCompare(b.callId));
}

export function readAcceptedCallCustody(database, callId) {
  const records = readRecords(database);
  const matches = records.filter((record) => record.identity?.callId === callId);
  assert.equal(matches.length, 1, "Expected one genuine accepted-call record");
  const record = matches[0];
  assert.equal(record.version, 1);
  assert.equal(record.pluginId, "voice-call");
  assert.equal(record.serviceId, "voicecall");
  assert.equal(record.admission?.kind, "inherited-requester");
  assert(record.identity.placementOperationId && record.physicalStateIdentity);
  assert(record.target?.sessionId && record.target?.sessionKey);
  assert(record.obligations?.some((entry) => entry.kind === "placement"));
  return record;
}

export async function admitSurvivorCall({ call, database, label }) {
  const result = await call("voicecall.initiate", {
    to: "+15550006787",
    message: `Accepted-call survivor ${label}`,
    mode: "conversation",
    sessionKey: `agent:main:accepted-call-${label}`,
  });
  assert(result.success !== false && typeof result.callId === "string" && result.callId);
  return readAcceptedCallCustody(database, result.callId);
}

export function assertAcceptedCallPreserved(database, before) {
  const after = readAcceptedCallCustody(database, before.identity.callId);
  for (const key of [
    "identity",
    "physicalStateIdentity",
    "admission",
    "target",
    "acceptedAt",
    "expiresAt",
    "predecessor",
    "provider",
  ]) {
    assert.deepEqual(after[key], before[key], `Accepted call changed ${key}`);
  }
  for (const obligation of before.obligations) {
    assert(
      after.obligations.some((entry) => entry.id === obligation.id),
      "Accepted obligation disappeared",
    );
  }
  return after;
}
