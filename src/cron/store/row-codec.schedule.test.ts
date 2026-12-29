import { expect, it } from "vitest";
import { resolveCronJobConfigRevision } from "../config-revision.js";
import {
  cronRequesterExecutionRevisionJob,
  hashCronJobConfigRevision,
} from "../definition-hash.js";
import { makeCronJob } from "../delivery.test-helpers.js";
import { resolveCronOperatorExecutionRevision } from "../service/jobs-tool-policy.js";
import { stampSkillReferenceSemantics } from "../skill-reference-semantics.js";
import { makeCronStreamSandboxTarget } from "../stream-sandbox.test-support.js";
import type { CronSchedule } from "../types.js";
import {
  loadedCronStoreFromRows,
  projectCronJobThroughStorageCodec as project,
  rowToCronJob,
} from "./row-codec.js";

const stream: CronSchedule = {
  kind: "stream",
  command: ["node", "events.mjs"],
  cwd: "/repo",
  mode: "match",
  match: "^ready:",
  batchMs: 100,
  maxBatchBytes: 2_048,
};
const operator = { profileId: "profile-ada", scopes: ["operator.write"], assignedRole: null };
const target = makeCronStreamSandboxTarget();

function decode(job: Record<string, unknown> & { id: string }) {
  return rowToCronJob(
    { job_id: job.id, state_json: "{}", updated_at: 1, runtime_updated_at_ms: 1 },
    job,
  );
}

it.each([
  ["missing target", undefined],
  ["unsupported backend", { ...target, backendId: "ssh" }],
  ["missing session identity", { ...target, sessionId: "" }],
  [
    "missing grant observation",
    { ...target, operatorSource: { kind: "gateway", snapshot: operator } },
  ],
  [
    "malformed grant",
    { ...target, operatorSource: { kind: "gateway", snapshot: { ...operator, grant: {} } } },
  ],
])("rejects a persisted sandbox stream with %s", (_, streamSandbox) => {
  expect(
    decode({ ...makeCronJob({}), schedule: { ...stream, kind: "sandbox-stream" }, streamSandbox }),
  ).toBeNull();
});

it("requires the persisted sandbox discriminator and preserves the private target", () => {
  const job = { ...makeCronJob({ schedule: structuredClone(stream) }), streamSandbox: target };
  expect(decode(job)).toBeNull();
  expect(decode({ ...job, schedule: { ...job.schedule, kind: "sandbox-stream" } })).toMatchObject({
    schedule: job.schedule,
    streamSandbox: target,
  });
  const projected = project(job);
  expect(projected.streamSandbox).toEqual(target);
  expect(projected.streamSandbox).not.toBe(target);
  expect(projected.streamSandbox?.operatorSource).not.toBe(target.operatorSource);
});

it("round-trips a paced stream without aliasing input config or runtime state", () => {
  const triggerState = { cursor: { position: 7 }, items: ["first"] };
  const input = makeCronJob({
    schedule: structuredClone(stream),
    pacing: { min: "15m", max: "4h" },
    state: { lastStatus: "ok", triggerState, nextRunAtMs: 123_000 },
  });
  const before = structuredClone(input);
  const projected = project(input);

  expect(projected.schedule).toStrictEqual(stream);
  expect(projected.pacing).toStrictEqual(input.pacing);
  expect(projected.state).toStrictEqual({ ...input.state, lastRunStatus: "ok" });
  expect(input).toStrictEqual(before);
  expect(Object.is(projected.schedule, input.schedule)).toBe(false);
  expect(Object.is(projected.pacing, input.pacing)).toBe(false);
  expect(Object.is(projected.state, input.state)).toBe(false);
  expect(Object.is(projected.state.triggerState, triggerState)).toBe(false);
  triggerState.cursor.position = 9;
  triggerState.items.push("second");
  expect(projected.state.triggerState).toStrictEqual(before.state.triggerState);
});

it("quarantines malformed native process authority rather than dropping its private fence", () => {
  const native = {
    ...makeCronJob({ schedule: structuredClone(stream) }),
    streamOperatorSource: {},
  };
  expect(decode(native)).toBeNull();
});

it.each([
  ["stale marker", stampSkillReferenceSemantics("old prompt")],
  ["legacy bare marker", "explicit-v1"],
  ["non-string marker", 42],
  ["null marker", null],
])("drops a %s on the SQLite read path", (_name, skillReferenceSemantics) => {
  const job = {
    ...makeCronJob({ payload: { kind: "agentTurn", message: "replaced prompt" } }),
    skillReferenceSemantics,
  };
  expect(decode(job)).not.toHaveProperty("skillReferenceSemantics");
});

it("keeps a message-bound marker and drops markers on non-agent payloads on read", () => {
  const marker = stampSkillReferenceSemantics("hello");
  expect(decode({ ...makeCronJob({}), skillReferenceSemantics: marker })).toMatchObject({
    skillReferenceSemantics: marker,
  });
  const system = {
    ...makeCronJob({ payload: { kind: "systemEvent", text: "hello" } }),
    skillReferenceSemantics: marker,
  };
  expect(decode(system)).not.toHaveProperty("skillReferenceSemantics");
});

it("drops a stale marker from loaded config jobs as well as runtime jobs", () => {
  const job = {
    ...makeCronJob({ payload: { kind: "agentTurn", message: "replaced prompt" } }),
    skillReferenceSemantics: stampSkillReferenceSemantics("old prompt"),
  };
  const loaded = loadedCronStoreFromRows([
    {
      job_id: job.id,
      job_json: JSON.stringify(job),
      state_json: "{}",
      updated_at: 1,
      runtime_updated_at_ms: 1,
      schedule_identity: null,
      declaration_key: null,
      name: job.name,
      enabled: 1,
      agent_id: null,
      sort_order: 0,
      payload_kind: "agentTurn",
    },
  ]);
  expect(loaded.store.jobs[0]).not.toHaveProperty("skillReferenceSemantics");
  expect(loaded.configJobs[0]).not.toHaveProperty("skillReferenceSemantics");
});

it("rewrites operator-source and review revisions sealed with a stale marker on read", () => {
  const staleMarker = stampSkillReferenceSemantics("old prompt");
  const base = makeCronJob({
    payload: { kind: "agentTurn", message: "replaced prompt" },
  });
  const executionProjected = project({
    ...(cronRequesterExecutionRevisionJob(base, true) as typeof base),
    updatedAtMs: 0,
    state: {},
  });
  const legacyExecutionRevision = hashCronJobConfigRevision(executionProjected, {
    value: staleMarker,
  });
  const withOperatorSource = {
    ...base,
    operatorSource: {
      source: { kind: "gateway", snapshot: operator },
      executionRevision: legacyExecutionRevision,
    },
  };
  const decodedOnce = rowToCronJob(
    { job_id: base.id, state_json: "{}", updated_at: 1, runtime_updated_at_ms: 1 },
    { ...withOperatorSource, skillReferenceSemantics: staleMarker },
  )!;
  const legacyProjected = project({
    ...decodedOnce,
    operatorSource: {
      ...decodedOnce.operatorSource!,
      executionRevision: legacyExecutionRevision,
    },
    updatedAtMs: 0,
    state: {},
  }) as Record<string, unknown>;
  const legacyConfigRevision = hashCronJobConfigRevision(legacyProjected, {
    value: staleMarker,
  });
  const decoded = rowToCronJob(
    {
      job_id: base.id,
      state_json: JSON.stringify({
        review: { reviewedAtMs: 1, configRevision: legacyConfigRevision },
      }),
      updated_at: 1,
      runtime_updated_at_ms: 1,
    },
    { ...withOperatorSource, skillReferenceSemantics: staleMarker },
  );
  expect(decoded).not.toHaveProperty("skillReferenceSemantics");
  expect(decoded?.operatorSource?.executionRevision).toBe(
    resolveCronOperatorExecutionRevision(decoded!),
  );
  expect(decoded?.operatorSource?.executionRevision).not.toBe(legacyExecutionRevision);
  expect(decoded?.state.review?.configRevision).toBe(resolveCronJobConfigRevision(decoded!));
});
