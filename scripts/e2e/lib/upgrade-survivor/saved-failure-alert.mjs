import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { readDatabase } from "./observations.mjs";

export async function seedSavedFailureAlert({ gateway, state, servicePidFile, writeJson }) {
  const owner = await gateway("saved-alert-owner", "sessions.create", {
    agentId: "main",
    key: "agent:main:saved-alert-upgrade",
  });
  assert(owner.ok && owner.key && owner.sessionId);
  assert.equal(owner.runStarted, false, "Fixture unexpectedly started inference");
  const ownerSessionKey = owner.key;
  const publicJob = (result) => {
    const job = result.job ?? result;
    assert(job.id, "Cron response omitted the job");
    assert.equal(Object.hasOwn(job, "directFailureAlert"), false, "Private alert intent leaked");
    return job;
  };
  const created = publicJob(
    await gateway("saved-alert-create", "cron.add", {
      name: "Published updater saved failure alert",
      agentId: "main",
      enabled: false,
      owner: { agentId: "main", sessionKey: ownerSessionKey },
      schedule: { kind: "every", everyMs: 86_400_000 },
      sessionTarget: "isolated",
      wakeMode: "now",
      payload: { kind: "agentTurn", message: "Disabled saved-alert upgrade fixture" },
      delivery: {
        mode: "announce",
        channel: "slack",
        to: "channel:C123456789",
        accountId: "reports",
      },
      failureAlert: { accountId: "alerts", after: 1, cooldownMs: 0 },
    }),
  );
  assert.equal(created.owner?.sessionKey, ownerSessionKey);
  const inspectOffline = (name) => {
    assert.equal(fs.existsSync(servicePidFile), false, "Stop the owned Gateway before reading");
    const snapshot = readDatabase(path.join(state, "state/openclaw.sqlite"), (db) => {
      const row = db.prepare("SELECT * FROM cron_jobs WHERE job_id = ?").get(created.id);
      assert(row, "The saved alert job disappeared");
      const order = db
        .prepare(
          "SELECT job_id FROM cron_jobs WHERE store_key = ? ORDER BY sort_order ASC, updated_at ASC, job_id ASC",
        )
        .all(row.store_key)
        .map((job) => job.job_id);
      return { row, order };
    });
    writeJson(name, snapshot.row);
    writeJson(name + "-order", snapshot.order);
    return snapshot;
  };
  const unchanged = (before, after) => {
    const columns = Object.keys(before.row).filter((key) => key !== "sort_order");
    assert.deepEqual(
      Object.fromEntries(columns.map((key) => [key, after.row[key]])),
      Object.fromEntries(columns.map((key) => [key, before.row[key]])),
      "Saved job definition or authorization changed",
    );
    assert.deepEqual(after.order, before.order, "Saved job order or membership changed");
  };
  let original;
  let definition;
  let moved;
  let movedPublic;
  let reloaded = false;
  return {
    captureOriginalOffline() {
      original = inspectOffline("saved-alert-before-update");
      definition = JSON.parse(original.row.job_json);
      assert.equal(Object.hasOwn(definition, "directFailureAlert"), false);
      assert.equal(definition.failureAlert.accountId, "alerts");
    },
    assertRetainedOffline() {
      unchanged(original, inspectOffline("saved-alert-after-roundtrip"));
    },
    async move() {
      const retained = publicJob(
        await gateway("saved-alert-after-update", "cron.get", { id: created.id }),
      );
      for (const key of [
        "owner",
        "agentId",
        "name",
        "enabled",
        "payload",
        "schedule",
        "delivery",
        "failureAlert",
      ]) {
        assert.deepEqual(retained[key], created[key], "The updater changed " + key);
      }
      movedPublic = publicJob(
        await gateway("saved-alert-move", "cron.update", {
          id: created.id,
          patch: {
            delivery: { channel: "telegram", to: "19098680", accountId: "reports" },
          },
        }),
      );
      assert.equal(movedPublic.delivery.channel, "telegram");
      assert.equal(movedPublic.delivery.to, "19098680");
      assert.equal(movedPublic.delivery.accountId, "reports");
      assert.deepEqual(movedPublic.failureAlert, { after: 1, cooldownMs: 0 });
    },
    captureMovedOffline() {
      moved = inspectOffline("saved-alert-after-move");
      const stored = JSON.parse(moved.row.job_json);
      assert.equal(
        stored.directFailureAlert,
        "failureAlert",
        "Report move lost explicit failure intent",
      );
      assert.equal(Object.hasOwn(stored.failureAlert, "accountId"), false);
      for (const key of ["owner", "agentId", "name", "enabled", "payload", "schedule"]) {
        assert.deepEqual(stored[key], definition[key], "Report move changed " + key);
      }
    },
    async afterRestart() {
      assert.deepEqual(
        publicJob(await gateway("saved-alert-reloaded", "cron.get", { id: created.id })),
        movedPublic,
        "Restart changed the public job definition",
      );
      reloaded = true;
    },
    assertPersistedOffline() {
      assert(reloaded, "Public reload proof did not complete");
      unchanged(moved, inspectOffline("saved-alert-after-restart"));
    },
  };
}
