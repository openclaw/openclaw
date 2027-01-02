import { expect, it } from "vitest";
import { createDueIsolatedJob } from "../../../test/helpers/cron/service-regression-fixtures.js";
import { participationAllowsTool } from "../../agents/participation-ceiling.js";
import { PLUGIN_COMMAND_SCHEDULE_MESSAGE } from "../plugin-command-schedule.types.js";
import { resolveCronRunAdmissionSource } from "../run-authority.js";
import { resolveCronRunToolsAllow } from "../tools-allow.js";
import type { CronStoredJob, CronToolsAllowExecTarget } from "../types.js";
import {
  applyCronSaver,
  cronJobMessageActionAuthorityInputsEqual,
  reconcileCronChannelRequesterAuthority,
  reconcileToolsAllowAuthority,
} from "./jobs-tool-policy.js";

function toolJob(toolsAllow: readonly string[] | undefined): CronStoredJob {
  return {
    ...createDueIsolatedJob({ id: "job-1", nowMs: 1, nextRunAtMs: 1 }),
    payload: { kind: "script", script: "return {}", toolsAllow: toolsAllow?.slice() },
  };
}

it.each([
  ["command", { kind: "command", argv: ["true"] }, true],
  ["plugin command", { kind: "agentTurn", message: PLUGIN_COMMAND_SCHEDULE_MESSAGE }, false],
  ["reminder", { kind: "systemEvent", text: "Stretch" }, true],
] as const)("saves the sender unless the tool policy already does: %s", (_name, payload, kept) => {
  const job = { ...toolJob(undefined), payload: structuredClone(payload) } as CronStoredJob;
  const channelRequester = {
    version: 1,
    channel: "telegram",
    accountId: "default",
    senderId: "42",
  } as const;
  applyCronSaver({ job, saver: { profileId: "gateway-owner", channelRequester } });
  expect(job.toolsAllowProvenance?.channelRequester).toEqual(kept ? channelRequester : undefined);
});

it.each(["operator", "owned", "external-content", "unknown", "external"])(
  "preserves only existing operator admission during reconciliation: %s",
  (scenario) => {
    const previous: CronStoredJob = {
      ...toolJob(["read"]),
      payload: { kind: "agentTurn", message: "work", toolsAllow: ["read"] },
      scheduledToolPolicy: { version: 1, mode: "trusted" },
      toolsAllowProvenance: {
        version: 1,
        source: "final-executable-surface",
        callerOrigin:
          scenario === "unknown"
            ? { kind: "unknown" }
            : scenario === "external"
              ? { kind: "external", channel: "discord" }
              : { kind: "local" },
      },
    };
    const job = structuredClone(previous);
    job.displayName = "Renamed";
    if (scenario === "owned") {
      job.owner = { sessionKey: "agent:main:owner", accountId: "work" };
    }
    if (job.payload.kind === "agentTurn") {
      job.payload.model = "provider/model-b";
      if (scenario === "external-content") {
        job.payload.externalContentSource = "gmail";
      }
    }
    reconcileCronChannelRequesterAuthority({ job, previousJob: previous });
    expect(resolveCronRunAdmissionSource(job)).toBe(
      scenario === "operator" ? "operator-schedule" : "requester-schedule",
    );
    expect(job.toolsAllowProvenance?.channelRequester).toBeUndefined();
    if (scenario === "operator") {
      expect(job.toolsAllowProvenance?.callerOrigin).toEqual({ kind: "local" });
    }
  },
);

const gateway = { version: 1, host: "gateway" } satisfies CronToolsAllowExecTarget;
const pinned = { ...gateway, ask: "always" } satisfies CronToolsAllowExecTarget;
it.each([
  ["stamps explicit exec", ["exec", "read"], undefined, true, pinned, pinned],
  ["pins wildcard exec", ["*"], undefined, true, pinned, pinned],
  ["excludes non-exec caps", ["read"], undefined, true, gateway, undefined],
  ["clears rewritten caps without capture", ["exec"], pinned, true, undefined, undefined],
  ["preserves untouched caps", ["exec"], pinned, false, undefined, pinned],
  ["drops removed caps", undefined, gateway, false, gateway, undefined],
] as const)("exec pin: %s", (_name, cap, previous, explicit, captured, expected) => {
  const job = toolJob(cap);
  if (previous) {
    job.toolsAllowExecTarget = structuredClone(previous);
    job.toolsAllowExecTargetRequirement = {
      version: 1,
      target: structuredClone(previous),
      grantIndex: 0,
    };
  }
  reconcileToolsAllowAuthority({
    job,
    previouslyUsedToolRuntime: true,
    explicitlyMutatesToolsAllow: explicit,
    toolsAllowExecTarget: captured ? structuredClone(captured) : undefined,
  });
  expect([job.toolsAllowExecTarget, job.toolsAllowExecTargetRequirement]).toEqual([
    expected,
    expected ? { version: 1, target: expected, grantIndex: 0 } : undefined,
  ]);
});

it("binds a recorded caller origin to executable inputs but not display metadata", () => {
  const job = {
    ...toolJob(["message"]),
    payload: { kind: "agentTurn", message: "read", toolsAllow: ["message"] },
    owner: { sessionKey: "agent:main:local", accountId: "work" },
    scheduledToolPolicy: {
      version: 1,
      mode: "account",
      ownerSessionKey: "agent:main:local",
      ownerAccountId: "work",
    },
    toolsAllowProvenance: {
      version: 1,
      source: "authenticated-requester",
      callerOrigin: { kind: "local" },
    },
  } satisfies CronStoredJob;

  expect(
    cronJobMessageActionAuthorityInputsEqual(job, {
      ...job,
      description: "display only",
      displayName: "Readable name",
    }),
  ).toBe(true);
  expect(
    cronJobMessageActionAuthorityInputsEqual(job, {
      ...job,
      payload: { ...job.payload, message: "read something else" },
    }),
  ).toBe(false);
});
it.each(["trusted", "account"] as const)(
  "invalidates %s message authority when an edit target is removed",
  (mode) => {
    const job: CronStoredJob = {
      ...toolJob(["message"]),
      payload: { kind: "agentTurn", message: "update existing messages", toolsAllow: ["message"] },
      owner: { sessionKey: "agent:main:telegram:group:-1001:topic:1", accountId: "default" },
      scheduledToolPolicy:
        mode === "trusted"
          ? { version: 1, mode }
          : {
              version: 1,
              mode,
              ownerSessionKey: "agent:main:telegram:group:-1001:topic:1",
              ownerAccountId: "default",
            },
      messageEditTargets: [
        {
          channel: "telegram",
          accountId: "default",
          target: "-1001:topic:1",
          messageId: "42",
        },
      ],
    };
    expect(cronJobMessageActionAuthorityInputsEqual(job, { ...job, messageEditTargets: [] })).toBe(
      false,
    );
    expect(cronJobMessageActionAuthorityInputsEqual(job, { ...job, displayName: "Renamed" })).toBe(
      true,
    );
  },
);

it("uses its owner's tools instead of a stale automatic tool snapshot", () => {
  const job = toolJob(["read"]);
  job.payload = { kind: "agentTurn", message: "post", toolsAllow: ["read"] };
  job.scheduledToolPolicy = { version: 1, mode: "trusted" };
  expect(resolveCronRunToolsAllow(job)).toEqual(["read"]);

  Object.assign(job.payload, { toolsAllowIsDefault: true });
  expect(resolveCronRunToolsAllow(job)).toEqual(["*"]);
});

const lineage = { v: 2, clawId: "claw", generation: "g1" } as const;
const throughOpenClawId = {
  profileId: "alice",
  accessSource: { kind: "openclaw-id" as const, lineage },
};

it.each([
  ["a person", { profileId: "alice" }, { kind: "gateway" }],
  ["an OpenClaw ID", throughOpenClawId, { kind: "openclaw-id", lineage }],
  ["nobody known", undefined, { kind: "gateway", unsigned: true }],
] as const)("records how a new automation was signed in: %s", (_name, saver, expected) => {
  const job = toolJob(["read"]);
  applyCronSaver({ job, saver: saver && structuredClone(saver) });
  expect(job.accessSource).toEqual(expected);
});

it("changes an older automation's sign-in record only for a new owner or a sign-in", () => {
  const previousJob: CronStoredJob = { ...toolJob(["read"]), ownerProfileId: "alice" };
  const edited = (
    saver: Parameters<typeof applyCronSaver>[0]["saver"],
    ownerProfileId = "alice",
  ) => {
    const job: CronStoredJob = {
      ...structuredClone(previousJob),
      ownerProfileId,
      payload: { kind: "script", script: "return { edited: true }", toolsAllow: ["read"] },
    };
    applyCronSaver({ job, previousJob, saver });
    return job.accessSource;
  };
  expect(edited({ profileId: "alice", unsigned: true })).toBeUndefined();
  expect(edited({ profileId: "alice" })).toEqual({ kind: "gateway" });
  expect(edited(structuredClone(throughOpenClawId))).toEqual({ kind: "openclaw-id", lineage });
  expect(edited({ profileId: "bob" }, "bob")).toEqual({ kind: "gateway" });
});

it("records whether the last change to the task came with a sign-in", () => {
  const save = (unsigned: boolean, previousJob?: CronStoredJob, edit = "return 1") => {
    const job: CronStoredJob = {
      ...structuredClone(previousJob ?? toolJob(["read"])),
      payload: { kind: "script", script: edit, toolsAllow: ["read"] },
    };
    applyCronSaver({ job, previousJob, saver: { profileId: "alice", unsigned } });
    return job;
  };
  const signed = save(false);
  const unsigned = save(true);
  expect(signed.accessSource).toEqual({ kind: "gateway" });
  expect(unsigned.accessSource).toEqual({ kind: "gateway", unsigned: true });
  expect(save(true, signed).accessSource).toEqual({ kind: "gateway" });
  expect(save(true, signed, "return 2").accessSource).toEqual({ kind: "gateway", unsigned: true });
  expect(save(false, unsigned, "return 2").accessSource).toEqual({ kind: "gateway" });

  const unattributed = toolJob(["read"]);
  applyCronSaver({ job: unattributed, saver: undefined });
  expect(unattributed.accessSource).toEqual({ kind: "gateway", unsigned: true });
  const handedOver: CronStoredJob = {
    ...structuredClone(signed),
    ownerProfileId: "bob",
    ownerTransferPending: true,
    accessSource: { kind: "gateway", unsigned: true },
  };
  expect(() =>
    applyCronSaver({
      job: structuredClone(handedOver),
      previousJob: signed,
      saver: { profileId: "alice" },
    }),
  ).toThrow("Automations can't be handed over any more.");
  const accepted = structuredClone(handedOver);
  applyCronSaver({ job: accepted, previousJob: handedOver, saver: { profileId: "bob" } });
  expect(accepted.accessSource).toEqual({ kind: "gateway" });

  const { accessSource: _accessSource, ...older } = signed;
  expect(save(true, older, "return 2").accessSource).toBeUndefined();
  expect(save(false, older, "return 2").accessSource).toEqual({ kind: "gateway" });
});

it("keeps a guest's automation within the invitation it was saved under", () => {
  const invitation = (
    tools: string[],
    sessionKey = "agent:main:invited",
  ): NonNullable<CronStoredJob["guestLimit"]> => ({
    kind: "send",
    profileId: "guest",
    sessionKey,
    tools,
    permission: "read-only",
    source: {
      agentId: "main",
      sessionId: "session",
      lifecycleRevision: null,
      creatorProfileId: "alice",
      root: "/workspace",
    },
  });
  const allowed = (limit: CronStoredJob["guestLimit"]) =>
    limit && ["read", "exec", "write"].filter((tool) => participationAllowsTool(limit, tool));
  const created = toolJob(["read"]);
  applyCronSaver({
    job: created,
    saver: { profileId: "guest", guestLimit: invitation(["read", "exec"]) },
  });
  expect(created).toMatchObject({
    ownerProfileId: "guest",
    guestLimit: { sessionKey: "agent:main:invited", tools: ["read", "exec"] },
  });

  const edited = (
    saver: Parameters<typeof applyCronSaver>[0]["saver"],
    change: Partial<CronStoredJob> = {
      payload: { kind: "script", script: "return { edited: true }", toolsAllow: ["read"] },
    },
  ) => {
    const job: CronStoredJob = { ...structuredClone(created), ...change };
    applyCronSaver({ job, previousJob: created, saver });
    return job.guestLimit;
  };
  expect(allowed(edited({ profileId: "guest", guestLimit: invitation(["read"]) }))).toEqual([
    "read",
  ]);
  expect(
    allowed(edited({ profileId: "guest", guestLimit: invitation(["read", "exec", "write"]) })),
  ).toEqual(["read", "exec"]);
  expect(
    edited({ profileId: "guest", guestLimit: invitation(["write"], "agent:main:other") }),
  ).toEqual(created.guestLimit);
  expect(edited(undefined)).toEqual(created.guestLimit);
  expect(edited({ profileId: "guest" }, { description: "Renamed" })).toEqual(created.guestLimit);
  expect(edited({ profileId: "alice" }, { ownerProfileId: "alice" })).toBeUndefined();
});
