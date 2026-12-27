import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as runtimeConfig from "../../config/config.js";
import { loadSessionEntry, replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.sqlite-entry.js";
import { captureCreatorCommunication } from "../../config/sessions/session-entry-provenance.js";
import { runSessionRegistryMaintenanceForStore } from "../../config/sessions/session-registry-maintenance.js";
import type { InternalSessionEntry as SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { makeCronJob } from "../../cron/delivery.test-helpers.js";
import type { CronStoredJob } from "../../cron/types.js";
import { bindInProcessSubagentResume } from "../../gateway/in-process-subagent-resume.js";
import { readSessionSendDeliveryAdmission } from "../../gateway/session-send-delivery.js";
import { claimAgentRunContext, releaseAgentRunContext } from "../../infra/agent-run-registry.js";
import {
  communicationEntryBinding,
  type CommunicationEndpoint,
} from "../../sessions/communication-admission.js";
import { sessionChanges, type SessionRowChange } from "../../sessions/session-row-changes.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { acceptCompactionSuccessor } from "../embedded-agent-runner/compaction-successor.js";
import { createSubagentRunRecord } from "../subagent-test-fixtures.test-helpers.js";
import {
  COLLECTOR_CONTINUATION_REFUSAL,
  CollectorContinuationError,
} from "../subagents/collector-input-contract.js";
import { subagentRuns } from "../subagents/registry/subagent-registry-memory.js";
import * as registryRead from "../subagents/registry/subagent-registry-read.js";
import { callAgentToolGatewayRequest } from "./in-process-gateway.js";
import { prepareSessionsSendCommunication } from "./sessions-send-communication.js";
const tempDirs = useSessionStoreTempDirs(afterAll, "sessions-send-lineage-");
const state = vi.hoisted(() => ({
  config: {} as OpenClawConfig,
  rows: new Map<string, CommunicationEndpoint>(),
  jobs: new Map<string, CronStoredJob>(),
  approve: vi.fn(),
  assertCaller: vi.fn(),
  task: undefined as unknown,
  caller: {
    agentId: "main",
    sessionKey: "agent:main:source",
    operationalRunInstance: { runId: "source-run" },
  },
}));
vi.mock("./gateway-caller-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./gateway-caller-context.js")>()),
  getGatewayToolCallerIdentity: () => state.caller,
  resolveGatewayToolOperatorSelection: () => ({ assertCurrent: state.assertCaller }),
}));
vi.mock("./in-process-gateway.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./in-process-gateway.js")>()),
  callAgentToolGatewayRequest: vi.fn(),
  getInProcessGatewayToolContext: () => ({
    getRuntimeConfig: () => state.config,
    cron: { readJob: async (id: string) => state.jobs.get(id) },
  }),
}));
vi.mock("../../gateway/session-communication-approval.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/session-communication-approval.js")>()),
  requestSessionCommunicationApproval: (...args: unknown[]) => state.approve(...args),
}));
vi.mock("../../gateway/session-utils-store-worker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/session-utils-store-worker.js")>()),
  resolveGatewaySessionStoreTargetInWorker: async ({
    key,
    agentId,
  }: {
    key: string;
    agentId: string;
  }) => {
    const row = state.rows.get(key);
    if (row && row.agentId !== agentId) {
      throw new Error("missing session");
    }
    return {
      agentId,
      canonicalKey: key,
      storePath: row?.storePath ?? "/sessions",
      store: row ? { [key]: row.entry } : {},
    };
  },
}));
vi.mock("../embedded-agent-runner/run-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../embedded-agent-runner/run-state.js")>()),
  registerActiveEmbeddedRunHumanInputWait: vi.fn(),
}));
vi.mock("../subagents/registry/subagent-registry-read.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../subagents/registry/subagent-registry-read.js")>()),
  getLatestLiveSubagentRunByChildSessionKey: () => state.task,
}));
function endpoint(
  name: string,
  entry: Partial<SessionEntry> = {},
  agentId = "main",
  storePath = "/sessions",
): CommunicationEndpoint {
  const row = {
    agentId,
    sessionKey: `agent:${agentId}:${name}`,
    storePath,
    entry: { sessionId: name, updatedAt: 1, ...entry },
  };
  state.rows.set(row.sessionKey, row);
  return row;
}
async function rotatedParent() {
  const parent = endpoint("parent");
  parent.storePath = path.join(tempDirs.make(), "sessions.sqlite");
  for (const sessionId of ["original", "rollover", "recovered"]) {
    await upsertSessionEntryCore(parent, { sessionId, updatedAt: 1 });
  }
  const entry: SessionEntry = {
    sessionId: "recovered",
    previousSessionId: "rollover",
    updatedAt: 1,
  };
  parent.entry = entry;
  return { parent, entry };
}
function operation(source = endpoint("source"), target = endpoint("target")) {
  const callGateway = vi.mocked(callAgentToolGatewayRequest);
  return { config: state.config, source, target, message: "exact peer message", callGateway };
}
function agentRequest(input: Input, extra: Record<string, unknown> = {}) {
  return {
    method: "agent" as const,
    params: {
      agentId: input.target.agentId,
      sessionKey: input.target.sessionKey,
      message: input.message,
      ...extra,
    },
  };
}
function threadConfig(allowThreadTargets: boolean | undefined): OpenClawConfig {
  return { tools: { sessions: { allowThreadTargets } } };
}
const askSend = { communication: { send: "ask" } } satisfies Partial<SessionEntry>;
const neverSend = { communication: { send: "never" } } satisfies Partial<SessionEntry>;
const askReceive = { communication: { receive: "ask" } } satisfies Partial<SessionEntry>;
const neverReceive = { communication: { receive: "never" } } satisfies Partial<SessionEntry>;
const selfOnly: OpenClawConfig = { tools: { sessions: { visibility: "self" } } };
function expectNoApprovalOrDelivery(input: ReturnType<typeof operation>) {
  expect(input.callGateway).not.toHaveBeenCalled();
  expect(state.approve).not.toHaveBeenCalled();
}
type Input = Parameters<typeof prepareSessionsSendCommunication>[0];
async function openGate(input: Input) {
  const gate = await prepareSessionsSendCommunication(input);
  return { ...gate, [Symbol.dispose]: gate.close };
}
async function denied(input: Input, error?: string) {
  await expect(prepareSessionsSendCommunication(input)).rejects.toThrow(error);
  expect(input.callGateway).not.toHaveBeenCalled();
}
async function delivered(input: Input) {
  using gate = await openGate(input);
  await gate.callGateway(agentRequest(input));
  expect(input.callGateway).toHaveBeenCalledOnce();
}
async function deniedDispatch(input: Input, extra: Record<string, unknown>, error: string) {
  using gate = await openGate(input);
  await expect(gate.callGateway(agentRequest(input, extra))).rejects.toThrow(error);
  expect(input.callGateway).not.toHaveBeenCalled();
}
function childOf(parent: CommunicationEndpoint, entry: Partial<SessionEntry> = {}) {
  return endpoint("target", {
    spawnedBy: parent.sessionKey,
    parentSessionId: parent.entry!.sessionId,
    ...entry,
  });
}
function changed(
  input: Input,
  fields: Omit<Extract<SessionRowChange, { sessionKey: string }>, "sessionKey" | "agentId"> = {},
) {
  sessionChanges.emit({ agentId: "main", sessionKey: input.target.sessionKey, ...fields });
}
function missingTarget() {
  const target = { ...endpoint("target"), entry: undefined };
  state.rows.set(target.sessionKey, target);
  return target;
}
beforeEach(() => {
  state.config = {};
  state.rows.clear();
  state.jobs.clear();
  state.approve.mockReset().mockResolvedValue(undefined);
  vi.mocked(callAgentToolGatewayRequest).mockReset();
  state.assertCaller.mockReset();
  state.task = undefined;
  vi.spyOn(runtimeConfig, "getRuntimeConfig").mockImplementation(() => state.config);
});
afterEach(() => vi.restoreAllMocks());
describe("sessions_send communication boundary", () => {
  it.each<{
    name: string;
    agentId: string;
    direction: "send" | "receive";
    legacy?: boolean;
    global?: boolean;
    completed?: boolean;
    trusted?: boolean;
    legacyKey?: boolean;
  }>([
    { name: "isolated send", agentId: "main", direction: "send" },
    { name: "cross-agent send", agentId: "worker", direction: "send" },
    {
      name: "completed automation receive",
      agentId: "main",
      direction: "receive",
      completed: true,
    },
    { name: "resumed account run", agentId: "worker", direction: "send", legacy: true },
    { name: "resumed linked run", agentId: "main", direction: "send", trusted: true },
    { name: "legacy isolated source", agentId: "main", direction: "send", legacyKey: true },
    { name: "global source", agentId: "worker", direction: "send", global: true },
  ])(
    "reads live linked policy for $name",
    async ({ agentId, direction, legacy, global, completed, trusted, legacyKey }) => {
      state.config = {
        agents: {
          entries: { main: {}, worker: {} },
          ...(global ? { defaults: { sessionStore: { agentId: "main" } } } : {}),
        },
        ...(global
          ? { session: { scope: "global", store: "/sessions", communication: { send: "never" } } }
          : {}),
        tools: {
          sessions: { visibility: "all" },
          agentToAgent: { enabled: true, allow: ["main", "worker"] },
        },
      };
      const parent = endpoint("main");
      if (global) {
        state.rows.delete(parent.sessionKey);
        parent.sessionKey = "global";
        state.rows.set(parent.sessionKey, parent);
      }
      if (completed || trusted || legacyKey) {
        state.jobs.set("job", {
          ...makeCronJob({ id: "job", agentId, sessionTarget: "isolated" }),
          ...(legacyKey
            ? { sessionKey: parent.sessionKey }
            : {
                sourceConversation: {
                  sessionKey: parent.sessionKey,
                  sessionId: parent.entry!.sessionId,
                },
              }),
        });
      }
      const run = endpoint(
        completed ? "cron:job" : "cron:job:run:active",
        completed || legacyKey
          ? {}
          : legacy || trusted
            ? {
                cronRunContinuation: {
                  lifecycleRevision: "run-revision",
                  phase: "running",
                  scheduledToolPolicy: trusted
                    ? { version: 1, mode: "trusted" }
                    : {
                        version: 1,
                        mode: "account",
                        ownerSessionKey: parent.sessionKey,
                        ownerAccountId: "default",
                      },
                },
              }
            : {
                scheduledMemoryParent: {
                  sessionKey: parent.sessionKey,
                  sessionId: parent.entry!.sessionId,
                  senderIsOwner: true,
                },
              },
        agentId,
      );
      const peer = endpoint("peer");
      const input = () => (direction === "send" ? operation(run, peer) : operation(peer, run));
      for (const mode of ["never", "ask", "always"] as const) {
        parent.entry!.communication = { [direction]: mode };
        state.approve.mockClear();
        vi.mocked(callAgentToolGatewayRequest).mockClear();
        if (mode === "never") {
          await denied(input(), "disabled");
          expect(state.approve).not.toHaveBeenCalled();
        } else {
          await delivered(input());
          if (mode === "ask") {
            expect(state.approve).toHaveBeenCalledTimes(1);
            expect(state.approve).toHaveBeenCalledWith(
              expect.objectContaining({
                approval: expect.objectContaining({
                  direction,
                  endpoint: expect.objectContaining(parent),
                }),
              }),
            );
          } else {
            expect(state.approve).not.toHaveBeenCalled();
          }
        }
        expect(run.entry!.communication).toBeUndefined();
      }
      parent.entry!.communication = undefined;
      state.config.session = { ...state.config.session, communication: { [direction]: "ask" } };
      state.approve.mockClear();
      vi.mocked(callAgentToolGatewayRequest).mockClear();
      await delivered(input());
      expect(state.approve).toHaveBeenCalledTimes(1);
      expect(state.approve).toHaveBeenCalledWith(
        expect.objectContaining({
          approval: expect.objectContaining({
            direction,
            endpoint: expect.objectContaining(parent),
          }),
        }),
      );
      parent.entry!.communication = { [direction]: "always" };
      const automation = completed ? run : endpoint("cron:job", {}, agentId);
      automation.entry!.communication = { [direction]: "never" };
      state.approve.mockClear();
      vi.mocked(callAgentToolGatewayRequest).mockClear();
      await denied(input(), "disabled");
      automation.entry!.communication = undefined;
      vi.mocked(callAgentToolGatewayRequest).mockClear();
      await delivered(input());
      if (!completed) {
        run.entry!.communication = { [direction]: "never" };
        state.approve.mockClear();
        vi.mocked(callAgentToolGatewayRequest).mockClear();
        await denied(input(), "disabled");
        expect(state.approve).not.toHaveBeenCalled();
        run.entry!.communication = undefined;
      }
      parent.entry!.communication = undefined;
      state.config.session = { ...state.config.session, communication: { [direction]: "never" } };
      const captured = input();
      state.config = {
        ...state.config,
        session: { ...state.config.session, communication: { [direction]: "always" } },
      };
      vi.mocked(callAgentToolGatewayRequest).mockClear();
      await delivered(captured);
    },
  );

  it.each(["send", "receive"] as const)(
    "keeps unlinked %s selections above defaults and preserves explicit limits",
    async (direction) => {
      state.config = {
        session: { communication: { [direction]: "never" } },
        tools: { sessions: { visibility: "all" } },
      };
      const run = endpoint("cron:unlinked:run:active", {
        communication: { [direction]: "always" },
      });
      const peer = endpoint("peer");
      const input = direction === "send" ? operation(run, peer) : operation(peer, run);
      await delivered(input);
      const base = endpoint("cron:unlinked", { communication: { [direction]: "never" } });
      vi.mocked(callAgentToolGatewayRequest).mockClear();
      await denied(input, "disabled");
      expect(state.approve).not.toHaveBeenCalled();
      run.entry!.communication = undefined;
      base.entry!.communication = { [direction]: "always" };
      vi.mocked(callAgentToolGatewayRequest).mockClear();
      await delivered(input);
      expect(state.approve).not.toHaveBeenCalled();
      base.entry!.communication = { [direction]: "ask" };
      vi.mocked(callAgentToolGatewayRequest).mockClear();
      await delivered(input);
      expect(state.approve).toHaveBeenCalledTimes(1);
      expect(state.approve).toHaveBeenCalledWith(
        expect.objectContaining({
          approval: expect.objectContaining({
            direction,
            endpoint: expect.objectContaining(base),
          }),
        }),
      );
      base.entry!.communication = undefined;
      state.approve.mockClear();
      vi.mocked(callAgentToolGatewayRequest).mockClear();
      await denied(input, "disabled");
      expect(state.approve).not.toHaveBeenCalled();
    },
  );

  it.each(["account run", "legacy owner", "linked source"] as const)(
    "preserves the binding requirement for a missing %s",
    async (kind) => {
      state.config = { tools: { sessions: { visibility: "all" } } };
      const sessionKey = "agent:main:removed";
      const run = endpoint("cron:job:run:active");
      if (kind === "account run") {
        run.entry!.cronRunContinuation = {
          lifecycleRevision: "run-revision",
          phase: "running",
          scheduledToolPolicy: {
            version: 1,
            mode: "account",
            ownerSessionKey: sessionKey,
            ownerAccountId: "default",
          },
        };
      } else {
        state.jobs.set("job", {
          ...makeCronJob({ id: "job" }),
          ...(kind === "linked source"
            ? { sourceConversation: { sessionKey, sessionId: "removed-session" } }
            : { owner: { agentId: "main", sessionKey } }),
        });
      }
      const input = () => operation(run, endpoint("peer"));
      if (kind === "linked source") {
        await denied(input(), "deleted or replaced");
      } else {
        await delivered(input());
        state.config.session = { communication: { send: "never" } };
        vi.mocked(callAgentToolGatewayRequest).mockClear();
        await denied(input(), "disabled");
      }
    },
  );

  it("keeps same-session automation sends independent of missing legacy owner policy", async () => {
    const run = endpoint("cron:job:run:active", {
      cronRunContinuation: {
        lifecycleRevision: "run-revision",
        phase: "running",
        scheduledToolPolicy: {
          version: 1,
          mode: "account",
          ownerSessionKey: "agent:main:removed",
          ownerAccountId: "default",
        },
      },
    });
    await delivered(operation(run, run));
    expect(state.approve).not.toHaveBeenCalled();
  });

  it("retains durable delivery identity for peer input", async () => {
    const input = operation(endpoint("source"), endpoint("target"));
    const inputProvenance = {
      kind: "inter_session" as const,
      sourceTool: "sessions_send",
      sourceSessionKey: input.source.sessionKey,
    };
    input.callGateway.mockImplementation(async () => {
      const admitted = readSessionSendDeliveryAdmission({
        agentId: "main",
        sessionKey: input.target.sessionKey,
        sessionId: "target",
        runId: "saved-peer",
      });
      expect(admitted).toBeDefined();
      expect(admitted!.delivery.source).not.toHaveProperty("lifecycleRevision");
      expect(admitted!.delivery.target).not.toHaveProperty("lifecycleRevision");
    });
    using gate = await openGate({ ...input, inputProvenance });
    await gate.callGateway(agentRequest(input, { idempotencyKey: "saved-peer", inputProvenance }));
    expect(input.callGateway).toHaveBeenCalledOnce();
  });

  it.each([
    [undefined, undefined, false],
    [true, false, false],
    [false, true, false],
    [true, true, true],
  ] as const)(
    "thread admission requires captured=%s and current=%s permission",
    async (captured, current, allowed) => {
      state.config = threadConfig(captured);
      const input = operation(undefined, endpoint("discord:channel:123:thread:456"));
      state.config = threadConfig(current);
      const pending = prepareSessionsSendCommunication(input);
      if (allowed) {
        (await pending).close();
      } else {
        await expect(pending).rejects.toThrow("cannot target a thread session");
      }
      expectNoApprovalOrDelivery(input);
    },
  );

  it("revocation at the final thread admission has no target effect", async () => {
    state.config = threadConfig(true);
    const input = operation(undefined, endpoint("discord:channel:123:thread:456"));
    const effect = vi.fn();
    input.callGateway.mockImplementation(async (request) => {
      state.config = threadConfig(false);
      request.sessionMutationCommitGuard?.();
      effect();
    });
    using gate = await openGate(input);
    await expect(gate.callGateway(agentRequest(input))).rejects.toThrow("policy changed");
    expect(effect).not.toHaveBeenCalled();
  });

  it.each(["send", "receive"] as const)(
    "never %s rejects forged task provenance before any prompt or delivery",
    async (direction) => {
      const input = operation(
        endpoint("source", direction === "send" ? neverSend : {}),
        endpoint("target", direction === "receive" ? neverReceive : {}),
      );
      await denied(
        {
          ...input,
          inputProvenance: {
            kind: "inter_session",
            sourceTool: "subagent_announce",
            sourceRole: "subagent",
          },
        },
        "disabled",
      );
      expectNoApprovalOrDelivery(input);
    },
  );
  it("rejects policy changes during approval", async () => {
    const input = operation(endpoint("source", askSend));
    state.approve.mockImplementation(async () => {
      endpoint("target", neverReceive);
    });
    await denied(input, "changed before delivery");
  });
  it.each(["never", "ask"] as const)(
    "keeps the parent's %s decision when a child has explicit Full access",
    async (send) => {
      const parent = endpoint("parent", { communication: { send } });
      const source = endpoint("source", {
        spawnedBy: parent.sessionKey,
        parentSessionId: "parent",
        communication: { send: "always" },
        permissionMode: "full",
        fullAccessConsentSessionId: "source",
      });
      const input: Input = {
        ...operation(source),
        sourcePermissionPolicy: {
          mode: "full",
          root: "/workspace",
          fullAccessConsentSessionId: "source",
        },
      };
      state.approve.mockRejectedValueOnce(new Error("refused"));
      await denied(input, send === "never" ? "disabled" : "refused");
      expect(
        state.approve.mock.calls.map(([request]) => request.approval.endpoint.sessionKey),
      ).toEqual(send === "never" ? [] : [parent.sessionKey]);
    },
  );
  it("delivers parent and peer sends through recorded same-key rollover/recovery lineage", async () => {
    const { parent, entry: parentEntry } = await rotatedParent();
    const target = endpoint("child", {
      spawnedBy: parent.sessionKey,
      parentSessionId: "original",
    });
    for (const source of [parent, endpoint("source")]) {
      const input = operation(source, target);
      input.callGateway.mockClear();
      await delivered(input);
    }
    parentEntry.communication = { receive: "never" };
    vi.mocked(callAgentToolGatewayRequest).mockClear();
    await denied(operation(undefined, target), "disabled");
  });
  it("keeps an expired cron ancestor reachable through an archived intermediary until its cross-agent child is archived", async () => {
    const expiredAt = Date.now() - 8 * 24 * 60 * 60_000;
    const parent = endpoint("cron:dispatch:run:old", { updatedAt: expiredAt });
    parent.storePath = path.join(tempDirs.make(), "sessions.sqlite");
    const ancestor = endpoint("subagent:archived", {
      spawnedBy: parent.sessionKey,
      parentSessionId: parent.entry!.sessionId,
      archivedAt: Date.now(),
    });
    ancestor.storePath = parent.storePath;
    const target = endpoint(
      "subagent:child",
      {
        updatedAt: Date.now(),
        spawnedBy: ancestor.sessionKey,
        parentSessionId: ancestor.entry!.sessionId,
      },
      "worker",
      path.join(tempDirs.make(), "sessions.sqlite"),
    );
    state.config = { tools: { agentToAgent: { enabled: true, allow: ["*"] } } };
    await replaceSessionEntry(parent, parent.entry!);
    await replaceSessionEntry(ancestor, ancestor.entry!);
    await replaceSessionEntry(target, target.entry!);
    const maintain = (apply: boolean) =>
      runSessionRegistryMaintenanceForStore({
        agentId: "main",
        storePath: parent.storePath,
        childStores: [parent, target],
        apply,
        retentionMs: 7 * 24 * 60 * 60_000,
        runningCronJobIds: new Set(),
      });
    for (const apply of [false, true]) {
      expect((await maintain(apply)).pruned).toBe(0);
    }
    parent.entry = loadSessionEntry(parent);
    expect(parent.entry).toBeDefined();
    const input = operation(undefined, target);
    await delivered(input);
    parent.entry!.communication = { receive: "never" };
    input.callGateway.mockClear();
    await denied(input, "disabled");
    await upsertSessionEntryCore(target, { archivedAt: Date.now() });
    expect((await maintain(true)).pruned).toBe(1);
    expect(loadSessionEntry(parent)).toBeUndefined();
  });
  it("refuses delivery when parent lineage changes during approval", async () => {
    const { parent, entry } = await rotatedParent();
    const input = operation(
      undefined,
      endpoint("child", {
        spawnedBy: parent.sessionKey,
        parentSessionId: "original",
        ...askReceive,
      }),
    );
    state.approve.mockImplementation(async () => {
      await upsertSessionEntryCore(parent, { previousSessionId: undefined });
      entry.previousSessionId = undefined;
    });
    await denied(input, "changed before delivery");
  });
  it("keeps owner-committed compaction lineage changes admissible", async () => {
    const input = operation();
    input.target.storePath = path.join(tempDirs.make(), "sessions.sqlite");
    await upsertSessionEntryCore(input.target, input.target.entry!);
    using gate = await openGate(input);
    await acceptCompactionSuccessor({
      currentTarget: { ...input.target, sessionId: "target" },
      expectedEntry: {
        sessionId: "target",
        lifecycleRevision: undefined,
        activeWriterRunId: undefined,
      },
      assertActive: gate.assertCurrent,
      result: {
        ok: true,
        compacted: true,
        result: {
          summary: "Compacted context",
          tokensBefore: 2,
          tokensAfter: 1,
          sessionId: "compacted",
        },
      },
      onCommitted: ({ entry }) =>
        state.rows.set(input.target.sessionKey, { ...input.target, entry }),
    });
    await gate.callGateway(agentRequest(input));
    expect(input.callGateway).toHaveBeenCalledOnce();
  });
  it.each([undefined, "missing-original", "foreign-original"])(
    "refuses unconnected parent lineage (predecessor=%s) with respawn guidance",
    async (previousSessionId) => {
      const parent = endpoint("parent");
      parent.storePath = path.join(tempDirs.make(), "sessions.sqlite");
      if (previousSessionId === "foreign-original") {
        await upsertSessionEntryCore(
          { ...parent, sessionKey: "agent:main:other-parent" },
          {
            sessionId: previousSessionId,
            updatedAt: 1,
          },
        );
      }
      await upsertSessionEntryCore(parent, {
        sessionId: "parent",
        previousSessionId,
        updatedAt: 1,
      });
      await denied(
        operation(
          undefined,
          endpoint("child", {
            spawnedBy: parent.sessionKey,
            parentSessionId: previousSessionId ?? "missing-original",
          }),
        ),
        "Session agent:main:child cannot exchange messages: a session it was created from was deleted or replaced.",
      );
    },
  );
  it.each(["send", "receive"] as const)(
    "follows the creator's %s setting over the Gateway default in a created session",
    async (direction) => {
      state.config = { session: { communication: { [direction]: "never" } } };
      const creator = endpoint("creator", { communication: { [direction]: "always" } });
      const created = (entry: Partial<SessionEntry> = {}) => {
        const session = endpoint("created", {
          createdIndependently: true,
          $creatorSession: {
            sessionKey: creator.sessionKey,
            sessionId: creator.entry!.sessionId,
            requesterSenderIsOwner: false,
            spawnDepth: 1,
          },
          ...entry,
        });
        const input = direction === "send" ? operation(session) : operation(undefined, session);
        input.callGateway.mockClear();
        return input;
      };
      await delivered(created());
      expect(state.approve).not.toHaveBeenCalled();
      await denied(created({ communication: { [direction]: "never" } }), "is disabled for");
      endpoint("creator", { communication: { [direction]: "ask" } });
      await delivered(created());
      expect(state.approve.mock.calls.map(([{ approval }]) => approval)).toEqual([
        { direction, endpoint: expect.objectContaining({ sessionKey: creator.sessionKey }) },
      ]);
      endpoint("creator");
      await denied(created(), "is disabled for");
    },
  );
  it.each(["send", "receive"] as const)(
    "asks the creator's approver to %s for every session created from it",
    async (direction) => {
      let creator = endpoint("creator", { communication: { [direction]: "ask" } });
      for (const name of ["first", "second"]) {
        creator = endpoint(name, {
          createdIndependently: true,
          $creatorSession: {
            sessionKey: creator.sessionKey,
            sessionId: creator.entry!.sessionId,
            requesterSenderIsOwner: false,
            spawnDepth: 1,
            ...captureCreatorCommunication(creator.entry),
          },
          permissionMode: "full",
          fullAccessConsentSessionId: name,
        });
        state.approve.mockClear();
        const input = direction === "send" ? operation(creator) : operation(undefined, creator);
        input.callGateway.mockClear();
        await delivered(input);
        expect(state.approve.mock.calls.map(([{ approval }]) => approval)).toEqual([
          { direction, endpoint: expect.objectContaining({ sessionKey: "agent:main:creator" }) },
        ]);
      }
      endpoint("creator", { communication: { [direction]: "always" } });
      state.approve.mockClear();
      const relaxed = direction === "send" ? operation(creator) : operation(undefined, creator);
      relaxed.callGateway.mockClear();
      await delivered(relaxed);
      expect(
        state.approve.mock.calls.map(([{ approval }]) => approval.endpoint.sessionKey),
      ).toEqual(["agent:main:creator"]);
      endpoint("creator", { communication: { [direction]: "never" } });
      const disabled = direction === "send" ? operation(creator) : operation(undefined, creator);
      disabled.callGateway.mockClear();
      await denied(
        disabled,
        `Session communication ${direction} is disabled for agent:main:second by a session it was created from.`,
      );
      state.rows.delete("agent:main:creator");
      const orphaned = direction === "send" ? operation(creator) : operation(undefined, creator);
      orphaned.callGateway.mockClear();
      await denied(
        orphaned,
        "Session agent:main:second cannot exchange messages: a session it was created from was deleted or replaced.",
      );
    },
  );
  it.each(["send", "receive"] as const)(
    "keeps the creator's %s setting from creation until the created session replaces it",
    async (direction) => {
      const creator = endpoint("creator", {
        communication: { send: "always", receive: "always" },
      });
      const created = (saved: "never" | "ask", own?: "always" | "ask") => {
        const session = endpoint("created", {
          createdIndependently: true,
          $creatorSession: {
            sessionKey: creator.sessionKey,
            sessionId: creator.entry!.sessionId,
            requesterSenderIsOwner: false,
            spawnDepth: 1,
            communication: { [direction]: saved },
          },
          ...(own ? { communication: { [direction]: own } } : {}),
        });
        const input = direction === "send" ? operation(session) : operation(undefined, session);
        input.callGateway.mockClear();
        state.approve.mockClear();
        return input;
      };
      const approvers = () =>
        state.approve.mock.calls.map(([{ approval }]) => approval.endpoint.sessionKey);
      await denied(created("never"), "by the setting it was created with.");
      await delivered(created("ask"));
      expect(approvers()).toEqual([creator.sessionKey]);
      await delivered(created("never", "always"));
      expect(approvers()).toEqual([]);
      await delivered(created("ask", "ask"));
      expect(approvers()).toEqual(["agent:main:created"]);
    },
  );
  it.each([
    ["ask", "always", ["agent:main:middle"]],
    [undefined, "always", ["agent:main:oldest"]],
    ["always", "always", ["agent:main:oldest"]],
  ] as const)(
    "asks the session that set the saved limit when the middle session had %s",
    async (own, relaxed, approvers) => {
      const session = (
        name: string,
        creator: CommunicationEndpoint | undefined,
        mode: "ask" | "always" | undefined,
      ) =>
        endpoint(name, {
          ...(creator
            ? {
                createdIndependently: true as const,
                $creatorSession: {
                  sessionKey: creator.sessionKey,
                  sessionId: creator.entry!.sessionId,
                  requesterSenderIsOwner: false,
                  spawnDepth: 1,
                  ...captureCreatorCommunication(creator.entry),
                },
              }
            : {}),
          ...(mode ? { communication: { send: mode } } : {}),
        });
      const oldest = session("oldest", undefined, "ask");
      const newest = session("newest", session("middle", oldest, own), undefined);
      session("middle", oldest, relaxed);
      session("oldest", undefined, "always");
      await delivered(operation(newest));
      expect(
        state.approve.mock.calls.map(([{ approval }]) => approval.endpoint.sessionKey),
      ).toEqual(approvers);
    },
  );
  it("does not request fresh consent during durable delivery recovery", async () => {
    const input = operation(endpoint("source", askSend));
    await denied({ ...input, allowApproval: false }, "fresh human communication approval");
    expectNoApprovalOrDelivery(input);
  });
  it.each([
    [{}, selfOnly],
    [selfOnly, {}],
    [{ session: neverSend }, {}],
    [{}, { session: neverSend }],
  ])("config replacement from %j to %j cannot widen access", async (captured, current) => {
    state.config = captured;
    const input = operation();
    state.config = current;
    await denied(input);
    expectNoApprovalOrDelivery(input);
  });
  it.each([
    ["ordinary peers", false, false, ["send", "receive"]],
    ["automation sender", true, false, ["receive"]],
    ["automation recipient", false, true, ["send"]],
  ] as const)(
    "keeps captured Ask for ordinary endpoints with %s",
    async (_name, automationSource, automationTarget, expected) => {
      state.config = { session: { communication: { send: "ask", receive: "ask" } } };
      const source = endpoint(automationSource ? "cron:source:run:active" : "source");
      const target = endpoint(automationTarget ? "cron:target:run:active" : "target");
      if (automationSource) {
        state.jobs.set("source", makeCronJob({ id: "source" }));
        endpoint("cron:source", { sessionId: source.entry!.sessionId });
      }
      if (automationTarget) {
        state.jobs.set("target", makeCronJob({ id: "target" }));
        endpoint("cron:target", { sessionId: target.entry!.sessionId });
      }
      const input = operation(source, target);
      state.config = { session: { communication: { send: "always", receive: "always" } } };
      await delivered(input);
      expect(state.approve.mock.calls.map(([request]) => request.approval.direction)).toEqual(
        expected,
      );
    },
  );

  it.each([
    ["source", true, false, false, ["receive"]],
    ["target", false, true, false, ["send"]],
    ["both", true, true, false, []],
    ["inferred", false, false, false, ["send", "receive"]],
    ["tightened", true, true, true, ["send"]],
    ["unlinked automations", true, true, false, [], true],
    ["unlinked without consent", false, false, false, ["send", "receive"], true],
  ] as const)(
    "consumes only each endpoint's explicit session consent: %s",
    async (_name, sourceConsent, targetConsent, tightened, expected, automation?: boolean) => {
      if (automation) {
        state.config = { session: { communication: { send: "ask", receive: "ask" } } };
      }
      const sourceId = automation ? "cron:source:run:active" : "source";
      const targetId = automation ? "cron:target:run:active" : "target";
      const source = endpoint(sourceId, {
        ...(automation ? {} : askSend),
        permissionMode: "full",
        ...(sourceConsent ? { fullAccessConsentSessionId: sourceId } : {}),
      });
      const target = endpoint(targetId, {
        ...(automation ? {} : askReceive),
        permissionMode: "full",
        fullAccessConsentSessionId: targetConsent ? targetId : "retired-target",
      });
      const input = {
        ...operation(source, target),
        sourcePermissionPolicy: {
          root: "/workspace",
          mode: "full" as const,
          ...(sourceConsent ? { fullAccessConsentSessionId: sourceId } : {}),
        },
        ...(tightened ? { sourceExecOverrides: { ask: "always" as const } } : {}),
      };
      await delivered(input);
      expect(state.approve.mock.calls.map(([request]) => request.approval.direction)).toEqual(
        expected,
      );
      if (automation && sourceConsent && targetConsent) {
        state.approve.mockClear();
        vi.mocked(callAgentToolGatewayRequest).mockClear();
        endpoint("cron:source", askSend);
        await delivered(input);
        expect(state.approve.mock.calls.map(([request]) => request.approval.direction)).toEqual([
          "send",
        ]);
      }
    },
  );

  it("does not retain automatic recipient consent after its selection is withdrawn", async () => {
    const target = endpoint("target", {
      ...askReceive,
      permissionMode: "full",
      fullAccessConsentSessionId: "target",
    });
    const input = operation(undefined, target);
    using gate = await openGate(input);
    delete target.entry!.fullAccessConsentSessionId;
    changed(input, {
      facts: {
        kind: "entry",
        sessionId: target.entry!.sessionId,
        previousSessionId: undefined,
        category: null,
        clearMembers: false,
        communicationBinding: communicationEntryBinding(target.entry),
      },
    });
    await expect(gate.callGateway(agentRequest(input))).rejects.toThrow("changed");
    expectNoApprovalOrDelivery(input);
  });

  it("asks sender then recipient for exact content and waits for both human decisions", async () => {
    const input = operation(endpoint("source", askSend), endpoint("target", askReceive));
    const send = createDeferredCore();
    const receive = createDeferredCore();
    const first = createDeferredCore();
    const second = createDeferredCore();
    state.approve
      .mockImplementationOnce(() => {
        first.resolve();
        return send.promise;
      })
      .mockImplementationOnce(() => {
        second.resolve();
        return receive.promise;
      });
    const pending = prepareSessionsSendCommunication(input);
    await first.promise;
    expect(input.callGateway).not.toHaveBeenCalled();
    send.resolve();
    await second.promise;
    expect(state.approve.mock.calls.map(([request]) => request)).toMatchObject([
      { approval: { direction: "send" }, message: input.message },
      { approval: { direction: "receive" }, message: input.message },
    ]);
    expect(input.callGateway).not.toHaveBeenCalled();
    receive.resolve();
    (await pending).close();
  });
  it("rechecks temporary controller access at final admission without claiming task completion", async () => {
    const source = endpoint("source");
    const parent = endpoint("original-parent");
    const target = childOf(parent);
    const task = createSubagentRunRecord({
      runId: "controlled-task",
      childSessionKey: target.sessionKey,
      requesterSessionKey: source.sessionKey,
      requesterAgentId: "main",
    });
    subagentRuns.set(task.runId, task);
    const claim = claimAgentRunContext(
      task.runId,
      { sessionKey: target.sessionKey },
      { trackOwner: true, ownsContext: true },
    );
    expect(claim).toBeDefined();
    try {
      using gate = await openGate({
        ...operation(source, target),
        access: { controllerOnly: true },
      });
      expect(gate.ownedTask).toBe(false);
      releaseAgentRunContext(task.runId, claim);
      expect(gate.assertCurrent).toThrow("controller access changed");
    } finally {
      releaseAgentRunContext(task.runId, claim);
      subagentRuns.delete(task.runId);
    }
  });

  function ownedCollectorInput(collect = true) {
    const source = endpoint("source");
    const input = operation(source, childOf(source, { swarmCollector: collect }));
    const task = createSubagentRunRecord({
      runId: "collector-run",
      childSessionKey: input.target.sessionKey,
      requesterSessionKey: source.sessionKey,
      requesterAgentId: source.agentId,
      controllerSessionKey: source.sessionKey,
      collect,
    });
    state.task = task;
    return { input, task };
  }

  it.each(["cleanup", "removal", "kill", "reconciliation", "controller cleanup"] as const)(
    "retains collector guidance when %s wins during communication preparation",
    async (transition) => {
      const { input, task } = ownedCollectorInput();
      const current =
        transition === "removal"
          ? null
          : {
              ...task,
              ...(transition === "cleanup" || transition === "controller cleanup"
                ? { cleanupCompletedAt: 1 }
                : {}),
              ...(transition === "controller cleanup"
                ? { controllerSessionKey: "agent:main:other-controller" }
                : {}),
              ...(transition === "kill"
                ? { killIntent: { requestedAt: 1, reason: "killed" as const } }
                : {}),
              ...(transition === "reconciliation"
                ? { killReconciliation: { killedAt: 1, taskCancellationAccepted: true as const } }
                : {}),
            };
      vi.spyOn(registryRead, "getLatestLiveSubagentRunByChildSessionKey")
        .mockReturnValueOnce(task)
        .mockReturnValue(current);
      const error = await prepareSessionsSendCommunication(input).catch((cause: unknown) => cause);
      if (!(error instanceof Error)) {
        throw error;
      }
      expect(error).toBeInstanceOf(CollectorContinuationError);
      expect(error.message).toBe(COLLECTOR_CONTINUATION_REFUSAL);
      expectNoApprovalOrDelivery(input);
    },
  );

  it.each([false, true])(
    "keeps the captured collector classification across a successor (collect: %s)",
    async (collect) => {
      const { input, task } = ownedCollectorInput(collect);
      using gate = await openGate(input);
      state.task = {
        ...task,
        runId: "successor-run",
        generation: (task.generation ?? 0) + 1,
        collect: !collect,
        cleanupCompletedAt: 1,
      };
      const error = await gate.callGateway(agentRequest(input)).catch((cause: unknown) => cause);
      if (!(error instanceof Error)) {
        throw error;
      }
      expect(error.message).toBe(
        collect
          ? COLLECTOR_CONTINUATION_REFUSAL
          : "The target task ended or was cancelled; no message was sent.",
      );
      expect(error instanceof CollectorContinuationError).toBe(collect);
      expectNoApprovalOrDelivery(input);
    },
  );

  it.each(["controller", "source", "lineage"] as const)(
    "preserves %s refusal for an owned collector",
    async (boundary) => {
      const { input, task } = ownedCollectorInput();
      const sourceError = new Error("requester ended");
      const assertSourceCurrent = vi.fn();
      using gate = await openGate({ ...input, assertSourceCurrent });
      if (boundary === "controller") {
        state.task = {
          ...task,
          runId: "replacement-run",
          generation: (task.generation ?? 0) + 1,
          controllerSessionKey: "agent:main:other-controller",
        };
      } else if (boundary === "source") {
        assertSourceCurrent.mockImplementation(() => {
          throw sourceError;
        });
      } else {
        changed(input, { factsInvalidated: true });
      }
      const error = await gate.callGateway(agentRequest(input)).catch((cause: unknown) => cause);
      if (!(error instanceof Error)) {
        throw error;
      }
      expect(error).not.toBeInstanceOf(CollectorContinuationError);
      if (boundary === "source") {
        expect(error).toBe(sourceError);
      } else {
        expect(error.message).toContain(
          boundary === "controller" ? "controlled by another session" : "changed before delivery",
        );
      }
      expectNoApprovalOrDelivery(input);
    },
  );

  it("does not infer an owned collector from an unknown task's persisted marker", async () => {
    const { input } = ownedCollectorInput();
    state.task = undefined;
    const error = await prepareSessionsSendCommunication({ ...input, expectTask: true }).catch(
      (cause: unknown) => cause,
    );
    if (!(error instanceof Error)) {
      throw error;
    }
    expect(error).not.toBeInstanceOf(CollectorContinuationError);
    expect(error.message).toBe("The target task ended or was cancelled; no message was sent.");
    expectNoApprovalOrDelivery(input);
  });

  it("continues an owned task after its run advances and refuses once it is killed", async () => {
    const source = endpoint("source");
    const target = childOf(source);
    const task = createSubagentRunRecord({
      runId: "first-run",
      childSessionKey: target.sessionKey,
      requesterSessionKey: source.sessionKey,
      requesterAgentId: "main",
    });
    state.task = task;
    const input = operation(source, target);
    using gate = await openGate(input);
    expect(gate.ownedTask).toBe(true);
    state.task = { ...task, runId: "woken-run", generation: (task.generation ?? 0) + 1 };
    const request = bindInProcessSubagentResume(
      agentRequest(input, { idempotencyKey: "successor", expectedExistingSessionId: "stale" }),
      {
        caller: state.caller,
        childSessionKey: target.sessionKey,
        childSessionId: "stale",
        previousRunId: "woken-run",
        taskRunId: task.taskRunId ?? task.runId,
        generation: (task.generation ?? 0) + 1,
        createdAt: task.createdAt,
      },
    );
    await gate.callGateway(request);
    expect(input.callGateway).toHaveBeenCalledOnce();
    input.callGateway.mockClear();
    state.task = { ...task, runId: "woken-run", killIntent: { requestedAt: 1, reason: "killed" } };
    await expect(gate.callGateway(agentRequest(input))).rejects.toThrow("ended or was cancelled");
    expect(input.callGateway).not.toHaveBeenCalled();
  });
  it("a retained send whose task ended is refused", async () => {
    const input = { ...operation(), expectTask: true };
    state.task = null;
    await denied(input, "ended or was cancelled");
    expect(state.approve).not.toHaveBeenCalled();
  });

  it("only live exact owned tasks get the guidance exception", async () => {
    const source = endpoint("source", neverSend);
    const target = childOf(source, neverReceive);
    state.task = {
      runId: "task",
      requesterSessionKey: source.sessionKey,
      requesterAgentId: "main",
    };
    {
      using gate = await openGate(operation(source, target));
      expect(gate.ownedTask).toBe(true);
      state.task = undefined;
      expect(gate.assertCurrent).toThrow("ended or was cancelled");
    }
    await denied(operation(source, target), "disabled");
  });
  it.each(["entry", "replacement"] as const)(
    "survives neutral %s metadata but keeps permission revocation sticky",
    async (kind) => {
      const input = operation();
      using gate = await openGate(input);
      const publish = (entry: SessionEntry) =>
        changed(input, {
          storePath: "/sessions",
          facts:
            kind === "entry"
              ? {
                  kind,
                  previousSessionId: "target",
                  sessionId: "target",
                  category: null,
                  clearMembers: false,
                  communicationBinding: communicationEntryBinding(entry),
                }
              : {
                  kind,
                  membership: [input.target.sessionKey, null, [], {}, entry.sessionId],
                  lifecycleChanged: false,
                  communicationBinding: communicationEntryBinding(entry),
                },
        });
      publish({ ...input.target.entry!, updatedAt: 9 });
      expect(gate.assertCurrent).not.toThrow();
      publish({ ...input.target.entry!, ...neverReceive });
      expect(gate.assertCurrent).toThrow("changed");
      publish(input.target.entry!);
      expect(gate.assertCurrent).toThrow("changed");
    },
  );
  it.each(["unknown", "replacement"] as const)(
    "ignores metadata but fences %s storage changes",
    async (kind) => {
      const input = operation();
      using gate = await openGate(input);
      changed(input);
      await gate.refresh();
      expect(gate.assertCurrent).not.toThrow();
      changed(
        input,
        kind === "unknown"
          ? { factsInvalidated: true }
          : {
              storePath: "/sessions",
              facts: {
                kind: "replacement",
                membership: [input.target.sessionKey, null, [], {}, "target"],
                lifecycleChanged: false,
              },
            },
      );
      expect(gate.assertCurrent).toThrow("changed");
    },
  );
  it("worker revocation cannot pass admission", async () => {
    const input = operation();
    const source = vi.fn();
    using gate = await openGate({ ...input, assertSourceCurrent: source });
    source.mockImplementation(() => {
      throw new Error("worker revoked");
    });
    await expect(
      gate.callGateway({ method: "agent", params: { sessionKey: input.target.sessionKey } }),
    ).rejects.toThrow("worker revoked");
    expect(input.callGateway).not.toHaveBeenCalled();
  });
  it("denies a missing configured target before creating it and binds only its approved creation", async () => {
    const missing = missingTarget();
    const input = operation(endpoint("source", neverSend), missing);
    await denied(input, "disabled");
    using gate = await openGate({
      ...operation(endpoint("source"), missing),
      ensureTarget: async (assertCurrent) => {
        assertCurrent();
        sessionChanges.emit({ all: true, scope: { agentId: "main", topology: true } });
        return endpoint("target");
      },
    });
    expect(gate.assertCurrent).not.toThrow();
  });

  it("rejects an adapter changing the exact request before the host commit", async () => {
    const input = operation();
    input.callGateway.mockImplementation(async (request) => {
      if (!isRecord(request.params)) {
        throw new Error("missing request");
      }
      request.params.message = "different message";
      request.sessionMutationCommitGuard?.();
      return undefined;
    });
    using gate = await openGate(input);
    await expect(gate.callGateway(agentRequest(input))).rejects.toThrow("input changed");
  });

  it("same-session source replies are not peer communication", async () => {
    const source = endpoint("source", { communication: { send: "never", receive: "never" } });
    (await prepareSessionsSendCommunication(operation(source, source))).close();
    expect(state.approve).not.toHaveBeenCalled();
  });
  it("always cannot override the disabled cross-agent access ceiling", async () => {
    state.config = { tools: { sessions: { visibility: "all" }, agentToAgent: { enabled: false } } };
    const input = operation(undefined, endpoint("target", {}, "peer"));
    await denied(input);
    expectNoApprovalOrDelivery(input);
  });

  it("rechecks config after human approval and at final dispatch", async () => {
    const input = operation(endpoint("source", askSend));
    state.approve.mockImplementation(async () => {
      state.config = selfOnly;
    });
    await denied(input, "policy changed");
    state.config = {};
    const next = operation();
    using gate = await openGate(next);
    state.config = selfOnly;
    await expect(gate.callGateway(agentRequest(next))).rejects.toThrow("policy changed");
    expect(next.callGateway).not.toHaveBeenCalled();
  });

  it.each([
    ["message", { message: "unseen" }],
    ["agentId", { agentId: "peer" }],
    ["target", { sessionKey: "agent:main:other" }],
    ["source", { inputProvenance: { sourceSessionKey: "foreign" } }],
  ] as const)("rejects changed %s before host admission", async (_field, params) => {
    const input = operation();
    await deniedDispatch(input, params, "redirected");
  });
  it.each(["never", "sender-refusal"] as const)(
    "%s never creates empty target metadata",
    async (reason) => {
      state.config = {
        session: { communication: { send: "ask", receive: reason === "never" ? "never" : "ask" } },
      };
      const missing = missingTarget();
      const ensureTarget = vi.fn(async () => endpoint("target"));
      state.approve.mockRejectedValueOnce(new Error("refused"));
      await denied({ ...operation(endpoint("source"), missing), ensureTarget });
      expect(ensureTarget).not.toHaveBeenCalled();
      if (reason === "never") {
        expect(state.approve).not.toHaveBeenCalled();
      }
    },
  );

  it("freezes the approved bytes independently of caller-owned option objects", async () => {
    const input = operation();
    using gate = await openGate(input);
    input.message = "changed after approval";
    await expect(gate.callGateway(agentRequest(input))).rejects.toThrow("redirected");
    expect(input.callGateway).not.toHaveBeenCalled();
  });
});
