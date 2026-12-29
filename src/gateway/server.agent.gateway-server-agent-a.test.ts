import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { configFor, modelDefinition } from "../agents/model-auth.fixtures.test-support.js";
import { resetPreparedModelCatalogStateForTest } from "../agents/prepared-model-runtime.test-support.js";
import { callGatewayFromCliWithTransport } from "../cli/gateway-rpc.js";
import { listSessionPendingInputs } from "../config/sessions/session-accessor.js";
import { createAbortError, racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { getAgentRunContext } from "../infra/agent-run-registry.js";
import { storeDeviceAuthToken } from "../infra/device-auth-store.js";
import { getPairedDevice } from "../infra/device-pairing.js";
import * as mediaStore from "../media/store.js";
import {
  captureGatewayRootWorkReleaseObserver,
  getActiveGatewayRootWorkCount,
} from "../process/gateway-work-admission.js";
import * as sessionLifecycle from "../sessions/session-controller.lifecycle.js";
import { withEnvAsync } from "../test-utils/env.js";
import {
  observeGatewayRunExecution,
  waitForAgentCommandCall,
} from "./agent-command.test-helpers.js";
import { openTrackedWs, pairDeviceIdentity } from "./device-authz.test-helpers.js";
import { resolveEventNotificationIntent } from "./notification-intent.js";
import { captureNotificationRunFacts } from "./notification-run-facts.js";
import { dispatchGatewayMethodInProcess } from "./server-plugin-in-process-dispatch.js";
import { setRegistry } from "./server.agent.gateway-server-agent.mocks.js";
import { createRegistry } from "./server.e2e-registry-helpers.js";
import { loadSessionEntryAsync } from "./session-entry-load.test-support.js";
import { readSessionMessagesAsync } from "./session-transcript-readers.js";
import { installConnectedSessionStoreGatewaySuite } from "./test-helpers.connected-session-store.js";
import {
  agentCommandMock,
  connectReq,
  installGatewayTestHooks,
  prepareGatewayReplyRuntimeForTest,
  rpcReq,
  testState,
  writeSessionStore,
} from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

const gatewaySuite = installConnectedSessionStoreGatewaySuite("openclaw-gw-session-", {
  client: { id: "gateway-client", version: "1.0.0", platform: "test", mode: "backend" },
});

const BASE_IMAGE_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X3mIAAAAASUVORK5CYII=";

const modelFixture = (id: string, name: string, input: Array<"text" | "image">) => ({
  id,
  name,
  input,
});
const TEXT_ONLY_AGENT_MODEL = modelFixture("deepseek-v4-pro", "DeepSeek V4 Pro", ["text"]);
const VISION_AGENT_MODEL = modelFixture("gemma4:31b", "Gemma 4 31B", ["text", "image"]);

async function setTestSessionStore(
  entries: Record<string, Record<string, unknown>>,
  agentId?: string,
) {
  testState.sessionStorePath = gatewaySuite.sessionStorePath;
  await writeSessionStore({ entries, agentId });
}
const sessionEntry = (sessionId: string) => ({ sessionId, updatedAt: Date.now() });
const sessionTarget = (sessionId: string, sessionKey: string) => ({
  agentId: "main",
  sessionId,
  sessionKey,
  storePath: gatewaySuite.sessionStorePath,
});
const agentRequest = (idempotencyKey: string, fields: Record<string, unknown>) =>
  rpcReq(gatewaySuite.ws, "agent", { message: "hi", idempotencyKey, ...fields });
async function acceptedAgent(idempotencyKey: string, fields: Record<string, unknown>) {
  const response = await agentRequest(idempotencyKey, fields);
  expect(response.ok, JSON.stringify(response)).toBe(true);
  return waitForAgentCommandCall(idempotencyKey);
}
async function rejectedAgent(
  idempotencyKey: string,
  fields: Record<string, unknown>,
  error: Record<string, unknown>,
) {
  const response = await agentRequest(idempotencyKey, fields);
  expect(response).toMatchObject({ ok: false, error });
  expect(agentCommandMock).not.toHaveBeenCalled();
  return response;
}
async function setVisionModel(models = [VISION_AGENT_MODEL]) {
  testState.agentConfig = { model: { primary: "ollama-cloud/gemma4:31b" } };
  await setGatewayModelCatalogForTest(models);
}
async function setExplicitOwnership() {
  testState.agentsConfig = { ownership: "explicit", entries: { ops: {}, research: {} } };
  const { clearRuntimeConfigSnapshot } = await import("../config/io.js");
  clearRuntimeConfigSnapshot();
}

async function setGatewayModelCatalogForTest(
  models: ReturnType<typeof modelFixture>[],
): Promise<void> {
  testState.sessionStorePath = gatewaySuite.sessionStorePath;
  await resetPreparedModelCatalogStateForTest();
  const [
    { refreshPreparedModelRuntimeSnapshots },
    { clearRuntimeConfigSnapshot, getRuntimeConfig, writeConfigFile },
  ] = await Promise.all([import("../agents/prepared-model-runtime.js"), import("../config/io.js")]);
  await writeConfigFile(
    configFor("ollama-cloud", "https://ollama-cloud.example.test/v1", {
      models: models.map((model) =>
        modelDefinition(model.id, { ...model, reasoning: false, contextWindow: 128_000 }),
      ),
    }),
  );
  clearRuntimeConfigSnapshot();
  await refreshPreparedModelRuntimeSnapshots(getRuntimeConfig(), { gatewayLifecycle: true });
}

const baseImageAttachment = () => ({
  mimeType: "image/png",
  fileName: "tiny.png",
  content: BASE_IMAGE_PNG,
});

const offloadedImageAttachment = () => ({
  ...baseImageAttachment(),
  fileName: "large.png",
  content: Buffer.concat([Buffer.from(BASE_IMAGE_PNG, "base64"), Buffer.alloc(2_000_001)]).toString(
    "base64",
  ),
});

async function listInboundMedia(): Promise<Set<string>> {
  const entries = await fs.readdir(path.join(mediaStore.getMediaDir(), "inbound")).catch(() => []);
  return new Set(entries);
}

async function expectNoNewInboundMedia(before: Set<string>): Promise<void> {
  await vi.waitFor(async () => {
    const after = await listInboundMedia();
    expect([...after].filter((entry) => !before.has(entry))).toEqual([]);
  });
}

const defaultRegistry = createRegistry([]);

describe("gateway server agent", () => {
  beforeEach(() => setRegistry(defaultRegistry));

  test("agent resolves a bare key through configured fixed-store ownership", async () => {
    testState.agentConfig = { sessionStore: { agentId: "ops" } };
    await setExplicitOwnership();
    await setTestSessionStore({ global: sessionEntry("sess-ops-global") }, "ops");

    let admittedOwner: { sessionKey?: string; agentId?: string } | undefined;
    agentCommandMock.mockImplementationOnce(async () => {
      const admitted = getAgentRunContext("idem-agent-owned-global");
      admittedOwner = { sessionKey: admitted?.sessionKey, agentId: admitted?.agentId };
      return { payloads: [], meta: { durationMs: 0, terminalReply: { disposition: "empty" } } };
    });
    const call = await acceptedAgent("idem-agent-owned-global", {
      sessionKey: "global",
      sourceReplyDeliveryMode: "message_tool_only",
    });
    expect(admittedOwner).toEqual({ sessionKey: "global", agentId: "ops" });
    expect(call).toMatchObject({
      agentId: "ops",
      sessionKey: "global",
      sessionId: "sess-ops-global",
      sourceReplyDeliveryMode: "message_tool_only",
    });
  });

  test("admits a fresh direct launch after a missed continuation link, not a bare run ID", async () => {
    const { reserveTaskLaunch } =
      await import("../agents/subagents/spawn/subagent-launch-budget.js");
    const { clearRuntimeConfigSnapshot, getRuntimeConfig } = await import("../config/io.js");
    const key = "agent:main:dashboard:direct-user";
    const target = sessionTarget("direct-parent", key);
    testState.agentConfig = { subagents: { maxLaunchesPerTask: 1 } };
    clearRuntimeConfigSnapshot();
    await setTestSessionStore({
      [key]: {
        ...sessionEntry(target.sessionId),
        $subagentLaunchHistoryPruned: "untracked-turn",
        $subagentTaskLaunches: [{ taskId: "original", updatedAt: Date.now(), requests: ["spent"] }],
      },
    });
    await prepareGatewayReplyRuntimeForTest({ force: true });
    expect(getRuntimeConfig().agents?.defaults?.subagents?.maxLaunchesPerTask).toBe(1);
    const reserve = async (turnId: string, requestId = "launch") =>
      reserveTaskLaunch({
        ...target,
        turnId,
        requestId,
        limit: 1,
        entry: (await loadSessionEntryAsync(key, { agentId: target.agentId })).entry,
      });
    const untracked = { error: expect.stringContaining("cannot safely track this continuation") };
    expect(await reserve("not-admitted")).toEqual(untracked);
    const wake = "announce:requester-settle:missed";
    await acceptedAgent(wake, {
      sessionKey: key,
      deliver: false,
      inputProvenance: {
        kind: "inter_session",
        sourceTool: "subagent_settle",
        sourceSessionKey: "agent:main:subagent:finished",
      },
    });
    expect(await reserve(wake)).toEqual(untracked);
    const id = "independent-direct-user";
    const call = await acceptedAgent(id, { sessionKey: key, deliver: false });
    expect(call).toMatchObject({ runId: id, sessionKey: key, sessionId: target.sessionId });
    const slot = await reserve(id);
    expect(slot).toMatchObject({ origin: { taskId: id, sessionId: target.sessionId } });
    if ("error" in slot) {
      throw new Error(slot.error);
    }
    slot.dispatch();
    expect(await agentRequest(id, { sessionKey: key, deliver: false })).toMatchObject({ ok: true });
    expect(agentCommandMock.mock.calls.filter(([options]) => options.runId === id)).toHaveLength(1);
    expect(await reserve(id)).toEqual({ error: expect.stringContaining("already reserved") });
    expect(await reserve(id, "next")).toEqual({
      error: expect.stringContaining("maxLaunchesPerTask (1/1)"),
    });
    expect(await reserve("original")).toEqual({
      error: expect.stringContaining("maxLaunchesPerTask (1/1)"),
    });
    expect(await reserve("still-not-admitted")).toEqual(untracked);
  });

  test("allows the first launch on a resumed direct turn after ordinary history pruning", async () => {
    const { prepareLaunchTurn, reserveTaskLaunch } =
      await import("../agents/subagents/spawn/subagent-launch-budget.js");
    const { clearRuntimeConfigSnapshot } = await import("../config/io.js");
    const key = "agent:main:dashboard:direct-resume";
    const target = sessionTarget("resumed-parent", key);
    testState.agentConfig = { subagents: { maxLaunchesPerTask: 1 } };
    clearRuntimeConfigSnapshot();
    await setTestSessionStore({
      [key]: {
        ...sessionEntry(target.sessionId),
        $subagentLaunchHistoryPruned: true,
        $subagentTaskLaunches: [{ taskId: "earlier", updatedAt: Date.now(), requests: ["spent"] }],
      },
    });
    await prepareGatewayReplyRuntimeForTest({ force: true });
    const read = async () => (await loadSessionEntryAsync(key, { agentId: target.agentId })).entry;
    const launch = async (turnId: string, requestId = "call") =>
      reserveTaskLaunch({ ...target, turnId, requestId, entry: await read(), limit: 1 });
    const runId = "direct-before-yield";
    const paths = await import("../config/sessions/session-store-path.js");
    using prepare = vi.spyOn(paths, "preparePhysicalSessionStorePath");
    const admitted = await acceptedAgent(runId, { sessionKey: key, deliver: false });
    expect(admitted).toMatchObject({ runId, sessionId: target.sessionId, sessionKey: key });
    const before = (await read())?.$subagentTaskLaunches?.find((row) => row.taskId === runId);
    expect(before?.requests).toEqual([]);
    const lookups = () => prepare.mock.calls.filter(([scope]) => scope.sessionKey === key).length;
    expect(lookups()).toBe(0);
    await prepareLaunchTurn({ ...target, runId: "wake" }, runId);
    expect(lookups()).toBe(1);
    const first = await launch("wake");
    expect(first).toMatchObject({ origin: { taskId: runId } });
    if ("error" in first) {
      throw new Error(first.error);
    }
    first.dispatch();
    expect(await launch("wake")).toEqual({ error: expect.stringContaining("already reserved") });
    await prepareLaunchTurn({ ...target, runId: "next-wake" }, "wake");
    expect(await launch("next-wake")).toEqual({
      error: expect.stringContaining("maxLaunchesPerTask (1/1)"),
    });
    await prepareLaunchTurn({ ...target, runId: "orphan-wake" }, "unknown");
    expect(await launch("orphan-wake")).toEqual({
      error: expect.stringContaining("could not verify"),
    });
    expect(
      (await read())?.$subagentTaskLaunches?.map((row) => [row.taskId, row.requests.length]),
    ).toEqual([
      ["earlier", 1],
      [runId, 1],
    ]);
  });

  test("funds the first launch forwarded by a resumed direct turn with unpruned history", async () => {
    const { prepareLaunchTurn, reserveTaskLaunch } =
      await import("../agents/subagents/spawn/subagent-launch-budget.js");
    const { createSessionsSendTool } = await import("../agents/tools/sessions-send-tool.js");
    const { clearRuntimeConfigSnapshot, getRuntimeConfig } = await import("../config/io.js");
    const key = "agent:main:dashboard:forward";
    const parent = sessionTarget("parent", key);
    const child = sessionTarget("idle-child", "agent:main:subagent:kept");
    const source = { agentId: parent.agentId, sessionKey: key, sessionId: parent.sessionId };
    testState.agentConfig = { subagents: { maxLaunchesPerTask: 1 } };
    clearRuntimeConfigSnapshot();
    await setTestSessionStore({
      [key]: {
        ...sessionEntry(parent.sessionId),
        $subagentTaskLaunches: [{ taskId: "older", updatedAt: Date.now(), requests: ["spent"] }],
      },
      [child.sessionKey]: {
        ...sessionEntry(child.sessionId),
        parentSessionKey: key,
        parentSessionId: parent.sessionId,
        spawnedBy: key,
        spawnDepth: 1,
        $subagentLaunchTurns: ["older", "expired"].map((taskId) => ({
          runId: taskId + "-child",
          origin: { ...source, taskId },
          updatedAt: Date.now(),
        })),
      },
    });
    await prepareGatewayReplyRuntimeForTest({ force: true });
    const read = async (sessionKey: string) =>
      (await loadSessionEntryAsync(sessionKey, { agentId: parent.agentId })).entry;
    const direct = "fresh-direct";
    await acceptedAgent(direct, { sessionKey: key, deliver: false });
    const initial = await read(key);
    expect(initial?.$subagentLaunchHistoryPruned).toBeUndefined();
    const resume = "exec-resume";
    await prepareLaunchTurn({ ...parent, runId: resume }, direct);
    const callGateway = vi
      .fn()
      .mockResolvedValueOnce({ key: child.sessionKey, agentId: child.agentId })
      .mockResolvedValueOnce({ status: "accepted", runId: "followup" });
    const result = await createSessionsSendTool({
      config: getRuntimeConfig(),
      agentId: parent.agentId,
      agentSessionKey: key,
      agentSessionId: parent.sessionId,
      requesterTurnRunId: resume,
      expectedTargetSessionId: child.sessionId,
      expectedTargetStorePath: child.storePath,
      completionOwner: "caller",
      idempotencyKey: "followup",
      callGateway,
    }).execute("forward", {
      sessionKey: child.sessionKey,
      message: "delegate",
      mode: "followup",
      timeoutSeconds: 0,
    });
    expect(result.details).toMatchObject({ status: "accepted", runId: "followup" });
    expect(callGateway).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "agent",
        params: expect.objectContaining({
          sessionKey: child.sessionKey,
          idempotencyKey: "followup",
        }),
      }),
    );
    const attempt = async (turnId: string, requestId = "leaf") =>
      reserveTaskLaunch({
        ...child,
        turnId,
        requestId,
        limit: 1,
        entry: await read(child.sessionKey),
      });
    const first = await attempt("followup");
    expect(first).toMatchObject({ origin: { ...source, taskId: direct } });
    if ("error" in first) {
      throw new Error(first.error);
    }
    first.dispatch();
    expect(initial?.$subagentTaskLaunches?.find((row) => row.taskId === direct)?.requests).toEqual(
      [],
    );
    expect(await attempt("followup")).toEqual({
      error: expect.stringContaining("already reserved"),
    });
    const capped = { error: expect.stringContaining("maxLaunchesPerTask (1/1)") };
    expect(await attempt("followup", "extra")).toEqual(capped);
    expect(await attempt("older-child")).toEqual(capped);
    expect(await attempt("expired-child")).toEqual({
      error: expect.stringContaining("could not verify"),
    });
    expect(
      (await read(key))?.$subagentTaskLaunches?.map((row) => [row.taskId, row.requests.length]),
    ).toEqual([
      ["older", 1],
      [direct, 1],
    ]);
    expect((await read(child.sessionKey))?.$subagentTaskLaunches).toBeUndefined();
  });

  test("leaves a fresh direct launch budget untouched when the limit is unset", async () => {
    const key = "agent:main:dashboard:limit-unset";
    const spent = [{ taskId: "original", updatedAt: Date.now(), requests: ["spent"] }];
    await setTestSessionStore({
      [key]: {
        ...sessionEntry("no-limit"),
        $subagentLaunchHistoryPruned: "untracked-turn",
        $subagentTaskLaunches: spent,
      },
    });
    const { getRuntimeConfig } = await import("../config/io.js");
    expect(getRuntimeConfig().agents?.defaults?.subagents?.maxLaunchesPerTask).toBeUndefined();
    await acceptedAgent("no-limit-direct", { sessionKey: key, deliver: false });
    const after = await loadSessionEntryAsync(key, { agentId: "main" });
    expect(after.entry?.$subagentTaskLaunches).toEqual(spent);
  });

  test.each([
    { name: "hidden helper", key: "subagent", fields: { deliver: false }, alert: "none" },
    {
      name: "hidden helper on the subagent lane",
      key: "subagent",
      fields: { lane: "subagent", deliver: false },
      alert: "none",
    },
    {
      name: "helper that answers in its own thread",
      key: "subagent",
      fields: { deliver: true, bestEffortDeliver: true },
      alert: "agent-finished",
    },
    {
      name: "helper started as its own chat",
      key: "dashboard",
      fields: { deliver: false, sessionEffects: "visible" },
      alert: "agent-finished",
    },
    {
      name: "message written in a helper's chat",
      key: "subagent",
      fields: { deliver: false },
      ordinary: true,
      alert: "agent-finished",
    },
  ])("completion alert for a $name: $alert", async ({ name, key, fields, ordinary, alert }) => {
    await prepareGatewayReplyRuntimeForTest();
    await setTestSessionStore({});
    const runId = `idem-alert-${name.replace(/[^a-z]+/g, "-")}`;
    const sessionKey = `agent:main:${key}:${runId}`;
    let category = "run not started";
    agentCommandMock.mockImplementationOnce(async () => {
      const intent = resolveEventNotificationIntent(
        "chat",
        {
          state: "final",
          runId,
          sessionKey,
          message: { role: "assistant", content: [{ type: "text", text: "Final answer." }] },
        },
        {
          agentId: "main",
          sessionKeys: [sessionKey],
          notificationRun: captureNotificationRunFacts(runId),
        },
      );
      category = intent?.category ?? "none";
      return { payloads: [], meta: { durationMs: 0, terminalReply: { disposition: "empty" } } };
    });
    const { kernel } = gatewaySuite;
    await kernel.connectionWork.track(() =>
      dispatchGatewayMethodInProcess(
        "agent",
        { sessionKey, message: "task", idempotencyKey: runId, ...fields },
        {
          ...(ordinary ? {} : { agentRunTracking: "native_subagent" as const }),
          resolveGatewayContext: kernel.gatewayRequestContext.resolveGatewayContext,
        },
      ),
    );
    await waitForAgentCommandCall(runId);
    expect(category).toBe(alert);
  });

  test("agent rejects an ownerless bare key before session preparation", async () => {
    await setExplicitOwnership();
    await rejectedAgent(
      "idem-agent-ownerless-global",
      { sessionKey: "global" },
      { code: "INVALID_REQUEST", message: expect.stringContaining("has no explicit owner") },
    );
  });

  test.each(["missing", "expired", "requested", "internal"] as const)(
    "agent keeps its effect-bound session identity for a %s turn",
    async (kind) => {
      const runId = `agent-bound-identity-${kind}`;
      const sessionKey = `agent:main:bound-identity-${kind}`;
      const expiredAt = Date.now() - 120_000;
      testState.sessionConfig = { reset: { mode: "idle", idleMinutes: 1 } };
      const execution = await observeGatewayRunExecution({ method: "agent", runId });
      try {
        await setTestSessionStore(
          kind === "expired"
            ? {
                [sessionKey]: {
                  sessionId: "expired-predecessor",
                  lifecycleRevision: "expired-lifecycle",
                  updatedAt: expiredAt,
                  sessionStartedAt: expiredAt,
                  lastInteractionAt: expiredAt,
                },
              }
            : {},
        );
        agentCommandMock.mockImplementationOnce(async () => ({
          payloads: [],
          meta: { durationMs: 0, terminalReply: { disposition: "empty" } },
        }));
        const command = await acceptedAgent(runId, {
          message: "keep the admitted identity",
          sessionKey,
          ...(kind === "requested" ? { sessionId: "requested-session" } : {}),
          ...(kind === "internal" ? { sessionEffects: "internal" } : {}),
        });
        await execution.waitForCompletion(runId);
        const boundSessionId = vi
          .mocked(sessionLifecycle.beginSessionEffect)
          .mock.calls.flatMap(([params]) =>
            params.sourceInput?.protocolRunId === runId && "target" in params
              ? [params.target.incarnation]
              : [],
          )[0];
        expect(boundSessionId).toEqual(expect.any(String));
        expect(boundSessionId).not.toBe("");
        expect(command.sessionId).toBe(boundSessionId);
        const stored = await loadSessionEntryAsync(sessionKey, { agentId: "main" });
        if (kind === "internal") {
          expect(stored.entry).toBeUndefined();
        } else {
          expect(stored.entry?.sessionId).toBe(boundSessionId);
        }
        if (kind === "expired") {
          expect(boundSessionId).toBe("expired-predecessor");
          expect(stored.entry?.lifecycleRevision).toEqual(expect.any(String));
          expect(stored.entry?.lifecycleRevision).not.toBe("expired-lifecycle");
        } else if (kind === "requested") {
          expect(boundSessionId).toBe("requested-session");
        }
      } finally {
        await execution.restore();
      }
    },
  );

  test("discards sessionless offloaded media without a transcript owner", async ({
    onTestFinished,
    signal,
  }) => {
    await setVisionModel();
    const rootReleased = createDeferred<"settled" | "reset">();
    vi.mocked(agentCommandMock).mockImplementationOnce(async () => {
      const observeRelease = expectDefined(
        captureGatewayRootWorkReleaseObserver(),
        "sessionless agent root",
      );
      onTestFinished(observeRelease(rootReleased.resolve));
    });
    const inboundBefore = await listInboundMedia();
    const runId = "sessionless-media-success";
    const attachments = [
      { ...offloadedImageAttachment(), fileName: "large-a.png" },
      baseImageAttachment(),
      { ...offloadedImageAttachment(), fileName: "large-b.png" },
    ];
    const res = await agentRequest(runId, {
      message: "inspect media",
      groupId: "group-sessionless-media",
      groupChannel: "discord",
      attachments,
    });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    const outcome = await rpcReq(gatewaySuite.ws, "agent.wait", { runId, timeoutMs: 2_000 });
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ ok: true, payload: { status: "ok" } });
    const call = await waitForAgentCommandCall(runId);
    expect(call.sessionKey).toBeUndefined();
    expect(call.media).toHaveLength(2);
    expect(call.images).toHaveLength(1);
    expect(await withinTest(rootReleased.promise, signal)).toBe("settled");
    await expectNoNewInboundMedia(inboundBefore);
  });

  test.each(["completion", "abort"] as const)(
    "prompt-suppressed %s discards each managed offload once without a transcript row",
    async (outcome) => {
      await setVisionModel();
      await setTestSessionStore({ main: sessionEntry("aborted-media-session") });
      if (outcome === "abort") {
        vi.mocked(agentCommandMock).mockImplementationOnce((rawOpts) =>
          racePromiseWithAbortSignal(
            new Promise<void>(() => {}),
            (rawOpts as { abortSignal?: AbortSignal }).abortSignal,
            () => createAbortError("forced provider abort"),
          ),
        );
      } else {
        vi.mocked(agentCommandMock).mockImplementationOnce(async () => {});
      }
      using deleteSpy = vi.spyOn(mediaStore, "deleteMediaBuffer");
      const inboundBefore = await listInboundMedia();
      const runId = `prompt-suppressed-media-${outcome}`;
      const call = await acceptedAgent(runId, {
        message: `${outcome} after admission`,
        sessionKey: "main",
        suppressPromptPersistence: true,
        attachments: [offloadedImageAttachment()],
      });
      if (outcome === "abort") {
        const abortRes = await rpcReq(gatewaySuite.ws, "chat.abort", {
          sessionKey: call.sessionKey,
          runId,
        });
        expect(abortRes.ok, JSON.stringify(abortRes)).toBe(true);
      }
      await vi.waitFor(() => expect(getActiveGatewayRootWorkCount()).toBe(0));
      await expectNoNewInboundMedia(inboundBefore);
      await expect(
        readSessionMessagesAsync(sessionTarget("aborted-media-session", String(call.sessionKey)), {
          mode: "full",
          reason: "prompt-suppressed media leak reproduction",
        }),
      ).resolves.toEqual([]);

      const mediaRef = (call.media as Array<{ url: string }>)[0]?.url;
      const mediaId = mediaRef?.split("/").at(-1);
      expect(mediaId).toBeTruthy();
      expect(
        deleteSpy.mock.calls.filter(([id, subdir]) => id === mediaId && subdir === "inbound"),
      ).toHaveLength(1);
    },
  );

  test.each([
    { grant: "operator.admin", stamped: true },
    { grant: "operator.write", stamped: true },
    { grant: "operator.write", stamped: false },
  ])("gateway call agent with $grant and explicit origin=$stamped", async ({ grant, stamped }) => {
    const runId = `cli-origin-${grant}-${stamped}`;
    const sessionKey = `agent:main:${runId}`;
    await setTestSessionStore({ [sessionKey]: sessionEntry(runId) });
    const { identity } = await pairDeviceIdentity({
      name: runId,
      role: "operator",
      clientId: "cli",
      clientMode: "cli",
      scopes: [grant],
    });
    await prepareGatewayReplyRuntimeForTest({ force: true });
    const token = (await getPairedDevice(identity.deviceId))?.tokens?.operator;
    if (!token) {
      throw new Error("expected paired CLI device token");
    }
    await storeDeviceAuthToken({ deviceId: identity.deviceId, ...token });
    const provenance = stamped ? { kind: "external_user" } : undefined;
    const request = withEnvAsync({ OPENCLAW_SHELL: undefined }, () =>
      callGatewayFromCliWithTransport(
        "agent",
        {
          port: String(gatewaySuite.port),
          expectUrl: `ws://127.0.0.1:${gatewaySuite.port}`,
          config: { gateway: { auth: { mode: "token" } } },
          json: true,
        },
        { sessionKey, message: runId, idempotencyKey: runId, inputProvenance: provenance },
        { sharedStateMode: "read-only", deviceIdentity: identity },
      ),
    );
    const denied = stamped && grant === "operator.write";
    if (denied) {
      await expect(request).rejects.toThrow(
        /system provenance fields require admin scope|device token scope mismatch/u,
      );
    } else {
      await expect(request).resolves.toMatchObject({ status: "accepted" });
      const final = await rpcReq(gatewaySuite.ws, "agent.wait", { runId, timeoutMs: 2_000 });
      expect(final).toMatchObject({ ok: true, payload: { status: "ok" } });
    }
    const { items } = await listSessionPendingInputs(sessionTarget(runId, sessionKey));
    const expectedInputs = denied ? [] : [[runId, provenance]];
    expect(agentCommandMock.mock.calls.map(([opts]) => [opts.runId, opts.inputProvenance])).toEqual(
      expectedInputs,
    );
    expect(items.map((item) => [item.runId, item.message.provenance])).toEqual(expectedInputs);
  });

  test("agent rejects unknown reply channel", async () => {
    const inboundBefore = await listInboundMedia();
    await rejectedAgent(
      "idem-agent-reply-unknown",
      { replyChannel: "unknown-channel", attachments: [offloadedImageAttachment()] },
      { message: expect.stringContaining("unknown channel") },
    );
    await expectNoNewInboundMedia(inboundBefore);
  });

  test("agent retains image offload facts beside the claim-check line", async () => {
    await setVisionModel([TEXT_ONLY_AGENT_MODEL, VISION_AGENT_MODEL]);
    const inboundBefore = await listInboundMedia();
    await setTestSessionStore({ main: sessionEntry("sess-main-offloaded-media") });
    const call = await acceptedAgent("idem-agent-offloaded-media", {
      message: "what is in the image?",
      sessionKey: "main",
      attachments: [offloadedImageAttachment()],
    });

    const media = call.media as
      | Array<{ path?: string; url?: string; contentType?: string }>
      | undefined;
    expect(call.images).toEqual([]);
    expect(media).toHaveLength(1);
    expect(media?.[0]).toMatchObject({
      contentType: "image/png",
      path: expect.stringMatching(/\/media\/inbound\//),
      url: expect.stringMatching(/^media:\/\/inbound\//),
    });
    expect(call.message).toBe(`what is in the image?\n[media attached: ${media?.[0]?.url}]`);
    await expect(fs.stat(media?.[0]?.path ?? "")).resolves.toMatchObject({
      isFile: expect.any(Function),
    });
    const pending = await listSessionPendingInputs(
      sessionTarget("sess-main-offloaded-media", String(call.sessionKey)),
    );
    expect(pending.items).toHaveLength(1);
    expect(pending.items[0]?.message["__openclaw"]?.media).toEqual(
      expect.arrayContaining([expect.objectContaining({ url: media?.[0]?.url })]),
    );
    const inboundAfter = await listInboundMedia();
    expect([...inboundAfter].filter((entry) => !inboundBefore.has(entry))).toHaveLength(1);
  });

  test("agent validates first image attachment against per-agent model for fresh sessions", async () => {
    testState.agentConfig = { model: { primary: "ollama-cloud/deepseek-v4-pro" } };
    testState.agentsConfig = {
      entries: {
        main: {},
        vision: { model: "ollama-cloud/gemma4:31b" },
      },
    };
    await setGatewayModelCatalogForTest([TEXT_ONLY_AGENT_MODEL, VISION_AGENT_MODEL]);

    await setTestSessionStore({ main: sessionEntry("sess-vision-fresh-image") }, "vision");
    const call = await acceptedAgent("idem-agent-vision-first-image", {
      message: "what is in the image?",
      agentId: "vision",
      sessionKey: "agent:vision:main",
      attachments: [baseImageAttachment()],
    });

    expect(call.sessionKey).toBe("agent:vision:main");
    expect(call.images).toEqual([
      expect.objectContaining({ type: "image", mimeType: "image/png", data: BASE_IMAGE_PNG }),
    ]);
  });

  test("agent errors when delivery requested and no last channel exists", async () => {
    testState.allowFrom = ["+1555"];
    await setVisionModel();
    await setTestSessionStore({ main: sessionEntry("sess-main-missing-provider") });
    const inboundBefore = await listInboundMedia();
    const res = await rejectedAgent(
      "idem-agent-missing-provider",
      {
        sessionKey: "main",
        deliver: true,
        bestEffortDeliver: false,
        attachments: [offloadedImageAttachment()],
      },
      { code: "INVALID_REQUEST", message: expect.stringContaining("Channel is required") },
    );
    expect(res.error?.message).not.toMatch(/^Error:/u);
    await expectNoNewInboundMedia(inboundBefore);
  });

  test.each([
    ["gateway-client", "backend"],
    ["cli", "cli"],
  ] as const)(
    "remote write-scoped %s/%s device cannot hide its prompt or stamp its origin",
    async (clientId, mode) => {
      const { readConfigFileSnapshot, writeConfigFile } = await import("../config/io.js");
      const previousConfig = (await readConfigFileSnapshot()).sourceConfig;
      await writeConfigFile({
        ...previousConfig,
        gateway: { ...previousConfig.gateway, trustedProxies: ["127.0.0.1"] },
      });
      try {
        await setTestSessionStore({ main: sessionEntry(`remote-write-${mode}-session`) });
        const device = await pairDeviceIdentity({
          name: `remote-write-${mode}`,
          role: "operator",
          scopes: ["operator.write"],
          clientId,
          clientMode: mode,
          platform: "test",
        });
        const deviceToken = (await getPairedDevice(device.identity.deviceId))?.tokens?.operator
          ?.token;
        expect(deviceToken).toBeTypeOf("string");
        const ws = await openTrackedWs(gatewaySuite.port, {
          "x-forwarded-for": "203.0.113.50",
          "x-forwarded-proto": "https",
        });
        try {
          const hello = await connectReq(ws, {
            skipDefaultAuth: true,
            client: { id: clientId, version: "1.0.0", platform: "test", mode },
            deviceIdentityPath: device.identityPath,
            deviceToken,
            scopes: ["operator.write"],
          });
          expect(hello.ok, JSON.stringify(hello)).toBe(true);
          const hidden = await rpcReq(ws, "agent", {
            message: "steer without a transcript row",
            sessionKey: "main",
            idempotencyKey: `remote-write-hidden-${mode}`,
            suppressPromptPersistence: true,
          });
          expect(hidden).toMatchObject({
            ok: false,
            error: {
              message: "internal session-effect controls are reserved for backend callers.",
            },
          });
          const stamped = await rpcReq(ws, "agent", {
            message: "a claimed direct request",
            sessionKey: "main",
            idempotencyKey: `remote-write-stamped-${mode}`,
            inputProvenance: { kind: "external_user" },
          });
          expect(stamped).toMatchObject({
            ok: false,
            error: {
              code: "INVALID_REQUEST",
              message: "system provenance fields require admin scope",
            },
          });
          const visibleRunId = `remote-write-visible-${mode}`;
          const visible = await rpcReq(ws, "agent", {
            message: "an ordinary turn",
            sessionKey: "main",
            idempotencyKey: visibleRunId,
          });
          expect(visible.ok, JSON.stringify(visible)).toBe(true);
          await waitForAgentCommandCall(visibleRunId);
          await vi.waitFor(() => expect(getActiveGatewayRootWorkCount()).toBe(0));
        } finally {
          ws.close();
        }
      } finally {
        await writeConfigFile(previousConfig);
      }
    },
  );
});
