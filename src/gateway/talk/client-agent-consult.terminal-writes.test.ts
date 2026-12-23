import { afterAll, afterEach, assert, beforeAll, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import * as runs from "../../agents/admitted-run-context.js";
import type { runEmbeddedAgent } from "../../agents/embedded-agent.js";
import { loadSessionEntry, replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { emitAgentEventIfCurrent } from "../../infra/agent-events.js";
import * as terminal from "../../infra/agent-run-terminal-writes.js";
import type { RealtimeVoiceBridgeCreateRequest } from "../../talk/provider-contexts.js";
import {
  REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
  type RealtimeVoiceAgentConsultRunner,
} from "../../talk/provider-types.js";
import { createOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createGatewayRequestContext } from "../server-request-context.js";
import { makeContextParams } from "../server-request-context.test-support.js";
import { sharingPolicyClient } from "../session-sharing.test-utils.js";
import type { TalkAgentConsultRequest } from "./client-agent-consult.types.js";
import { createConsultRunner } from "./client-gateway-control.agent-consult-fixture.test-support.js";
import { resolveTalkAgentConsultAuthority } from "./client-tool-authority.js";
import { createIdleRelayProvider, makeRelayTransport } from "./relay/index.test-support.js";
import { closeRelaySession } from "./relay/operations.js";
import { createTalkRealtimeRelaySession } from "./relay/session-create.js";
import { relaySessions } from "./relay/state.js";
import { resolveOwnedActiveTalkRunTarget } from "./run-ownership.js";
import { prepareTalkSessionTarget } from "./session-target.js";

const core = vi.hoisted(() => vi.fn<typeof runEmbeddedAgent>());
// mock-isolation: Exercise real Talk admission and terminal custody without starting a model runtime.
vi.mock("../../agents/embedded-agent.js", () => ({ runEmbeddedAgent: core }));

let state: Awaited<ReturnType<typeof createOpenClawTestState>>;
let config: OpenClawConfig;
beforeAll(async () => {
  state = await createOpenClawTestState({ scenario: "minimal", label: "talk-terminal-writes" });
  config = {
    agents: {
      defaults: {
        model: "anthropic/claude-opus-4-6",
        workspace: state.workspaceDir,
        skipBootstrap: true,
      },
    },
  };
  await state.writeConfig(config);
});
afterEach(() => core.mockReset());
afterAll(async () => state?.cleanup());

it("streams a spoken standalone update without consuming its final completion", async () => {
  const started = createDeferred();
  const publish = createDeferred();
  const published = createDeferred();
  const finish = createDeferred();
  core.mockImplementation(async (params) => {
    await runs.resolvePreparedRunAdmission({ ...params, runtimeKind: "embedded" });
    await params.userTurnTranscriptRecorder?.persistApproved();
    started.resolve();
    await publish.promise;
    assert(
      emitAgentEventIfCurrent({
        runId: params.runId,
        stream: "assistant",
        data: { itemId: "update", text: "Progress after speech", delta: "Progress after speech" },
      }),
    );
    assert(
      emitAgentEventIfCurrent({
        runId: params.runId,
        stream: "item",
        data: { kind: "tool", phase: "start", itemId: "next-tool", name: "read" },
      }),
    );
    published.resolve();
    await finish.promise;
    return { payloads: [{ text: "Original final" }], meta: { durationMs: 0 } };
  });
  type NativeRunner = RealtimeVoiceAgentConsultRunner & {
    adoptCompletionClaims?: () => void;
    claimAppend?: () => boolean;
    claimFailureAppend?: () => boolean;
  };
  const captured: { callbacks?: RealtimeVoiceBridgeCreateRequest; runner?: NativeRunner } = {};
  const provider = createIdleRelayProvider((request) => {
    captured.callbacks = request;
    captured.runner = request.runAgentConsult;
    captured.runner?.adoptCompletionClaims?.();
    return makeRelayTransport({
      connect: vi.fn(async () => {
        request.onReady?.();
      }),
    });
  });
  const client = sharingPolicyClient({ scopes: ["operator.read"] });
  assert(client.connId);
  const context = createGatewayRequestContext(makeContextParams());
  context.getRuntimeConfig = () => config;
  const session = createTalkRealtimeRelaySession({
    cfg: config,
    context,
    connId: client.connId,
    provider,
    providerConfig: {},
    instructions: "brief",
    tools: [],
    controlSource: "delegation",
    consultAuthority: resolveTalkAgentConsultAuthority(client),
    capabilities: {
      transports: ["gateway-relay"],
      inputAudioFormats: [REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ],
      outputAudioFormats: [REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ],
      handlesAgentConsult: true,
      supportsToolCalls: false,
      supportsBargeIn: false,
    },
    sessionTarget: await prepareTalkSessionTarget(config, "agent:main:talk-standalone"),
  });
  const { runner, callbacks } = captured;
  const relay = relaySessions.get(session.relaySessionId);
  assert(relay);
  let result: ReturnType<RealtimeVoiceAgentConsultRunner> | undefined;
  try {
    assert(runner?.adoptCompletionClaims && runner.claimAppend);
    const append = vi.fn(() => true);
    const request: TalkAgentConsultRequest = { prompt: "first task", requesterFinal: { append } };
    result = runner(request);
    await awaitGateBeforeSettlement(started.promise, result, "Standalone consult must start");
    expect(
      [...relay.activeAgentRuns.values()].map((run) => ({
        current: run.standalone?.isCurrent(),
        continuation: typeof run.standalone?.appendContinuation,
      })),
    ).toEqual([{ current: true, continuation: "function" }]);
    expect(
      resolveOwnedActiveTalkRunTarget({
        clientConnId: client.connId,
        sessionTarget: relay.sessionTarget,
        scope: { kind: "voice-session", voiceSessionId: relay.id },
      }),
      "standalone run is reachable from its voice session",
    ).not.toBeNull();
    expect(callbacks?.handleDelegationInput?.("What is the next update?", () => {})).toBe(
      "consult",
    );
    publish.resolve();
    await awaitGateBeforeSettlement(published.promise, result, "Standalone progress must publish");
    expect(append).toHaveBeenCalledExactlyOnceWith("Progress after speech", true);
    finish.resolve();
    await expect(result).resolves.toEqual({ text: "Original final" });
    expect(runner.claimAppend()).toBe(true);
    expect(runner.claimAppend()).toBe(false);
  } finally {
    publish.resolve();
    finish.resolve();
    await result?.catch(() => {});
    runner?.claimFailureAppend?.();
    await closeRelaySession(relay, "completed", { disposition: "abort" });
  }
});

it("refreshes browser Talk activity through accepted user-turn storage", async () => {
  const sessionTarget = await prepareTalkSessionTarget(config, "agent:main:talk-idle");
  const scope = { ...sessionTarget, sessionKey: sessionTarget.canonicalKey };
  const now = Date.now();
  const staleAt = now - 61 * 60_000;
  await replaceSessionEntry(scope, {
    sessionId: "talk-idle",
    updatedAt: staleAt,
    lastInteractionAt: staleAt,
  });
  core.mockImplementation(async (params) => {
    await runs.resolvePreparedRunAdmission({ ...params, runtimeKind: "embedded" });
    assert(params.userTurnTranscriptRecorder);
    await params.userTurnTranscriptRecorder.persistApproved();
    return { payloads: [{ text: "Answer" }], meta: { durationMs: 0 } };
  });
  using _ = vi.spyOn(Date, "now").mockReturnValue(now);
  const runner = createConsultRunner({ config, sessionTarget });
  await expect(runner.runPrompt({ prompt: "check" })).resolves.toEqual({ text: "Answer" });
  expect(loadSessionEntry(scope)).toMatchObject({ sessionId: "talk-idle", lastInteractionAt: now });
});

it.each([false, true])("drains writes; abort revokes authority (%s)", async (abort) => {
  const commit = createDeferred();
  const captured = createDeferred<{
    admitted: runs.AdmittedRunContext;
    writeContext: terminal.CapturedAgentRunTerminalWriteContext;
    persistence: Promise<void>;
  }>();
  core.mockImplementation(async (params) => {
    const admitted = await runs.resolvePreparedRunAdmission({ ...params, runtimeKind: "embedded" });
    const writeContext = terminal.captureAgentRunTerminalPersistence(params.runId).writeContext;
    assert(writeContext);
    const persistence = commit.promise.then(() => writeContext.run(() => {}));
    writeContext.track(persistence);
    captured.resolve({ admitted, writeContext, persistence });
    return { payloads: [{ text: "Answer" }], meta: { durationMs: 0 } };
  });
  const controller = new AbortController();
  const runner = createConsultRunner({
    config,
    sessionTarget: await prepareTalkSessionTarget(config, `agent:main:talk-terminal-${abort}`),
  });
  const settled = vi.fn();
  const run = runner.runPrompt({ prompt: "check", signal: controller.signal });
  void run.then(settled, settled);
  try {
    const { admitted, writeContext, persistence } = await awaitGateBeforeSettlement(
      captured.promise,
      run,
      "Talk must reach embedded execution",
    );
    await core.mock.results[0]?.value;
    if (abort) {
      controller.abort();
      expect(runs.getAdmittedRunDelegatedAuthority(admitted)).toBeUndefined();
    }
    expect(settled).not.toHaveBeenCalled();
    commit.resolve();
    await persistence;
    await (abort
      ? expect(run).rejects.toMatchObject({ name: "AbortError" })
      : expect(run).resolves.toEqual({ text: "Answer" }));
    expect(runs.getAdmittedRunDelegatedAuthority(admitted)).toBeUndefined();
    expect(() => writeContext.run(() => writeContext.assertCurrent())).toThrow(
      "Terminal write owner changed before commit",
    );
  } finally {
    commit.resolve();
    await run.catch(() => undefined);
  }
});
