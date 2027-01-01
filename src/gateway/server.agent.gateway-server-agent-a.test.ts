import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { configFor, modelDefinition } from "../agents/model-auth.fixtures.test-support.js";
import { resetPreparedModelCatalogStateForTest } from "../agents/prepared-model-runtime.test-support.js";
import {
  promoteFollowupYield,
  SessionFollowupCompletion,
  withFollowupSuccessor,
} from "../agents/subagents/completion/session-followup-completion.js";
import type { FollowupCompletionRequest } from "../agents/subagents/completion/session-followup-completion.types.js";
import type { SubagentRunRecord } from "../agents/subagents/registry/subagent-registry.types.js";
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
import { INTERNAL_PROVENANCE_SOURCE_CHANNEL } from "../sessions/input-provenance.js";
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

  test.each([
    {
      name: "helper its parent continues with sessions_send",
      spawned: true,
      inputProvenance: {
        kind: "inter_session",
        sourceTool: "sessions_send",
        sourceSessionKey: "agent:main:main",
      },
      alert: "none",
    },
    {
      name: "helper woken when its own helpers settle",
      spawned: true,
      inputProvenance: {
        kind: "inter_session",
        sourceChannel: INTERNAL_PROVENANCE_SOURCE_CHANNEL,
        sourceTool: "subagent_announce",
      },
      wakesItself: true,
      alert: "none",
    },
    {
      name: "helper started as its own chat, written to by its parent",
      spawned: true,
      dashboard: true,
      inputProvenance: {
        kind: "inter_session",
        sourceTool: "sessions_send",
        sourceSessionKey: "agent:main:main",
        sourceRelation: "parent",
      },
      alert: "agent-finished",
    },
    {
      name: "helper's chat answering a person's approved command",
      spawned: true,
      inputProvenance: { kind: "inter_session", sourceTool: "exec_approval_followup" },
      wakesItself: true,
      alert: "agent-finished",
    },
    {
      name: "person writing in a helper's chat",
      spawned: true,
      inputProvenance: { kind: "external_user" },
      alert: "agent-finished",
    },
    {
      name: "helper's chat with no recorded provenance",
      spawned: true,
      inputProvenance: undefined,
      alert: "agent-finished",
    },
    {
      name: "chat no agent spawned, written to by another session",
      spawned: false,
      inputProvenance: { kind: "inter_session", sourceTool: "sessions_send" },
      alert: "agent-finished",
    },
  ])(
    "completion alert for a continued $name: $alert",
    async ({ name, spawned, dashboard, inputProvenance, wakesItself, alert }) => {
      await prepareGatewayReplyRuntimeForTest();
      const runId = `idem-continued-${name.replace(/[^a-z]+/g, "-")}`;
      const sessionKey = `agent:main:${dashboard ? "dashboard" : "subagent"}:${runId}`;
      await setTestSessionStore({
        [sessionKey]: {
          ...sessionEntry(`sess-${runId}`),
          ...(spawned
            ? {
                spawnedBy: "agent:main:main",
                completionOwnerSessionKey: "agent:main:main",
                spawnDepth: 1,
                ...(dashboard ? { createdVia: "spawn" as const } : {}),
              }
            : {}),
        },
      });
      let category = "run not started";
      agentCommandMock.mockImplementationOnce(async () => {
        const intent = resolveEventNotificationIntent(
          "chat",
          {
            state: "final",
            runId,
            sessionKey,
            message: { role: "assistant", content: [{ type: "text", text: "Next step done." }] },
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
          {
            sessionKey,
            message: "next step",
            idempotencyKey: runId,
            deliver: false,
            ...(inputProvenance
              ? {
                  inputProvenance: {
                    ...inputProvenance,
                    ...(wakesItself ? { sourceSessionKey: sessionKey } : {}),
                  },
                }
              : {}),
          },
          { resolveGatewayContext: kernel.gatewayRequestContext.resolveGatewayContext },
        ),
      );
      await waitForAgentCommandCall(runId);
      expect(category).toBe(alert);
    },
  );

  test.for([
    { name: "a person's request it yielded on", person: true, alert: "agent-finished" },
    { name: "its parent's request it yielded on", person: false, alert: "none" },
  ])(
    "completion alert for a helper's settle wake that answers $name: $alert",
    async ({ person, alert }, { onTestFinished }) => {
      await prepareGatewayReplyRuntimeForTest();
      const runId = "idem-settle-answers-" + (person ? "person" : "parent");
      const sessionKey = "agent:main:subagent:" + runId;
      const yieldedRunId = runId + "-yielded";
      await setTestSessionStore({
        [sessionKey]: {
          ...sessionEntry("sess-" + runId),
          spawnedBy: "agent:main:main",
          completionOwnerSessionKey: "agent:main:main",
          spawnDepth: 1,
        },
      });
      const custody = new AbortController();
      const request: FollowupCompletionRequest = {
        runId: yieldedRunId,
        targetSessionKey: sessionKey,
        custody: {
          signal: custody.signal,
          assertCurrent: () => custody.signal.throwIfAborted(),
          release: () => undefined,
        },
        ...(person ? { getSourceReplyDeliveryMode: () => "automatic" as const } : {}),
      };
      const owner = SessionFollowupCompletion.bind(request);
      onTestFinished(() => owner.close());
      const child = {
        runId: runId + "-child",
        childSessionKey: sessionKey + ":subagent:child",
        requesterSessionKey: sessionKey,
        requesterAgentId: "main",
        createdAt: Date.now(),
        requesterSettleWake: { rearmGeneration: 1 },
      } as unknown as SubagentRunRecord;
      owner.markAccepted(yieldedRunId);
      promoteFollowupYield({
        requesterTurnRunId: yieldedRunId,
        entries: [child],
        rearmGeneration: 1,
      });
      await owner.settle(yieldedRunId, {
        status: "ok",
        yielded: true,
        terminalReply: { disposition: "empty" },
      });
      owner.finishExecution(yieldedRunId);
      const successor = owner.successor([child], runId, () => undefined);
      let category = "run not started";
      agentCommandMock.mockImplementationOnce(async () => {
        const intent = resolveEventNotificationIntent(
          "chat",
          {
            state: "final",
            runId,
            sessionKey,
            message: {
              role: "assistant",
              content: [{ type: "text", text: "Here is the answer." }],
            },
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
      await withFollowupSuccessor(successor, () =>
        kernel.connectionWork.track(() =>
          dispatchGatewayMethodInProcess(
            "agent",
            {
              sessionKey,
              message: "Your helpers finished.",
              idempotencyKey: runId,
              deliver: false,
              inputProvenance: {
                kind: "inter_session",
                sourceChannel: INTERNAL_PROVENANCE_SOURCE_CHANNEL,
                sourceTool: "subagent_settle",
                sourceSessionKey: sessionKey,
              },
            },
            { resolveGatewayContext: kernel.gatewayRequestContext.resolveGatewayContext },
          ),
        ),
      );
      await waitForAgentCommandCall(runId);
      expect(category).toBe(alert);
    },
  );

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
