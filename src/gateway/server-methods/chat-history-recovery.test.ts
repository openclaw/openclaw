import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import type { EmbeddedAgentQueueHandle } from "../../agents/embedded-agent-runner/run-state.js";
import {
  detachActiveEmbeddedRun,
  attachActiveEmbeddedRun,
} from "../../agents/embedded-agent-runner/runs.js";
import { withPluginRuntimeGatewayContextResolver } from "../../plugins/runtime/gateway-request-scope.js";
import { beginSessionControllerSourceInjection } from "../../sessions/session-controller.mailbox.js";
import { registerRpcSource } from "../../sessions/session-controller.rpc-sources.js";
import { projectInFlightRunSnapshot } from "../chat-inflight-snapshot.js";
import { selectInFlightRun } from "../chat-inflight-snapshot.runtime.js";
import { createChatRunState } from "../server-chat-state.js";
import { createRpcSourceForTest } from "../test-helpers.rpc-source.js";
import { broadcastChatDelta } from "./chat-broadcast.js";
import { captureHistoryRunCut, selectEmbeddedAgentRecoveryRun } from "./chat-history-recovery.js";
import { registerActiveRpcSourceForTest } from "./rpc-source-fixtures.test-support.js";
import type { GatewayContextResolver } from "./types.js";

it("retries history when a buffered command reply retires", async () => {
  const sessionKey = "agent:main:empty-handoff";
  const storePath = "/synthetic/empty-handoff.sqlite";
  const chatRunState = createChatRunState();
  const scope = {
    chatRunState,
    storePath,
    requestedSessionKey: sessionKey,
    canonicalSessionKey: sessionKey,
    agentId: "main",
  };
  await registerActiveRpcSourceForTest(
    "starting",
    { controlUiVisible: true },
    {
      sessionKey,
      agentId: "main",
      storeScope: storePath,
    },
  );
  broadcastChatDelta({
    context: {
      chatRunState,
      agentRunSeq: new Map(),
      broadcast: vi.fn(),
      nodeSendToSession: vi.fn(),
    },
    runId: "starting",
    sessionKey,
    text: "Command reply",
    isCurrent: () => true,
  });
  const pending = captureHistoryRunCut(scope);
  chatRunState.clearRun("starting");
  expect(pending(undefined)).toBe("run-changed");
});

it("names the running announce turn, not a queued follow-up or a pending steer", async () => {
  const sessionKey = "agent:main:queued-behind-announce";
  const sessionId = "queued-behind-announce-session";
  const storePath = "/synthetic/queued-behind-announce.sqlite";
  const target = { sessionKey, sessionId, agentId: "main", storeScope: storePath };
  const announce = await registerActiveRpcSourceForTest(
    "announce:v1:helper",
    { kind: "agent" },
    target,
  );
  const handle: EmbeddedAgentQueueHandle = {
    runId: "announce:v1:helper",
    startedAtMs: 1_700_000_000_000,
    abort: vi.fn(),
    isAborted: () => false,
    isCompacting: () => false,
    isStreaming: () => false,
    queueMessage: async () => undefined,
  };
  attachActiveEmbeddedRun(
    sessionId,
    handle,
    sessionKey,
    undefined,
    "main",
    expectDefined(announce.input.claim?.operation, "running announce turn"),
  );
  try {
    registerRpcSource(
      "queued-followup",
      createRpcSourceForTest(
        { controlUiVisible: true },
        { ...target, runId: "queued-followup", phase: "waiting", accepted: true },
      ),
    );
    const cut = captureHistoryRunCut({
      chatRunState: createChatRunState(),
      storePath,
      requestedSessionKey: sessionKey,
      canonicalSessionKey: sessionKey,
      agentId: "main",
    });
    expect(cut(undefined)).toMatchObject({ runId: "announce:v1:helper" });
    const steer = createRpcSourceForTest(
      { controlUiVisible: true },
      { ...target, runId: "pending-steer", accepted: true },
    );
    registerRpcSource("pending-steer", steer);
    expect(cut(undefined)).toMatchObject({ runId: "announce:v1:helper" });
    const injection = beginSessionControllerSourceInjection(steer.input);
    try {
      expect(cut(undefined)).toMatchObject({ runId: "announce:v1:helper" });
    } finally {
      injection.finish(false);
    }
  } finally {
    detachActiveEmbeddedRun(sessionId, handle);
  }
});

it("keeps naming a claimed turn while it waits for global capacity", async () => {
  const sessionKey = "agent:main:global-lane-wait";
  const storePath = "/synthetic/global-lane-wait.sqlite";
  const source = await registerActiveRpcSourceForTest(
    "global-lane-turn",
    { controlUiVisible: true },
    { sessionKey, agentId: "main", storeScope: storePath },
  );
  expectDefined(source.input.claim?.operation, "claimed turn").markWaitingForGlobalLane();
  expect(
    selectInFlightRun({
      storePath,
      requestedSessionKey: sessionKey,
      canonicalSessionKey: sessionKey,
      agentId: "main",
    }),
  ).toMatchObject({ runId: "global-lane-turn" });
});

it.each(["native", "quiet-native", "rpc"] as const)(
  "%s history adopts its logical store through prepared physical scope and keeps Gateway isolation",
  async (kind) => {
    const localGateway: GatewayContextResolver = () => undefined;
    const otherGateway: GatewayContextResolver = () => undefined;
    const sessionKey = "agent:main:history-scope";
    const sessionId = "history-scope-session";
    const physicalStore = "/synthetic/history-scope/local.sqlite";
    const paths = new Map([
      ["/synthetic/history-scope/local.json", physicalStore],
      ["/synthetic/history-scope/other-gateway.json", physicalStore],
      ["/synthetic/history-scope/foreign.json", "/synthetic/history-scope/foreign.sqlite"],
    ]);
    const handles: EmbeddedAgentQueueHandle[] = [];
    const chatRunState = createChatRunState();
    const register = async (name: string, gateway: GatewayContextResolver) => {
      const runId = name === "local" ? `${kind}-local` : `${kind}-z-${name}`;
      const source = await withPluginRuntimeGatewayContextResolver(gateway, () =>
        registerActiveRpcSourceForTest(
          runId,
          {
            controlUiVisible: kind === "rpc",
            ...(kind === "quiet-native" ? { projectSessionActive: false } : {}),
          },
          {
            sessionKey,
            sessionId,
            agentId: "main",
            storeScope: `/synthetic/history-scope/${name}.json`,
          },
        ),
      );
      chatRunState.getOrCreate(runId).buffer = `${name} partial`;
      if (kind !== "rpc") {
        const handle: EmbeddedAgentQueueHandle = {
          runId,
          startedAtMs: 1_700_000_000_000,
          abort: vi.fn(),
          isAborted: () => false,
          isCompacting: () => false,
          isStreaming: () => true,
          queueMessage: async () => undefined,
        };
        handles.push(handle);
        attachActiveEmbeddedRun(
          sessionId,
          handle,
          sessionKey,
          undefined,
          "main",
          expectDefined(source.input.claim?.operation, "admitted native turn"),
        );
      }
    };
    try {
      await register("local", localGateway);
      await register("foreign", localGateway);
      await register("other-gateway", otherGateway);
      const params = {
        storePath: physicalStore,
        physicalPaths: (locator: string) => [paths.get(locator) ?? locator],
        resolveGatewayContext: localGateway,
        chatRunState,
        requestedSessionKey: sessionKey,
        canonicalSessionKey: sessionKey,
        sessionId,
        agentId: "main",
        defaultAgentId: "main",
      };
      const resolve = kind !== "rpc" ? selectEmbeddedAgentRecoveryRun : selectInFlightRun;
      if (kind === "quiet-native") {
        expect(resolve(params)).toBeUndefined();
      } else {
        const selected = expectDefined(resolve(params), "selected recovery run");
        expect(projectInFlightRunSnapshot({ chatRunState, ...selected })).toMatchObject({
          runId: `${kind}-local`,
          text: "local partial",
        });
      }
      expect(resolve({ ...params, physicalPaths: undefined })).toBeUndefined();
      expect(resolve({ ...params, resolveGatewayContext: undefined })).toBeUndefined();
      expect(
        resolve({ ...params, storePath: "/synthetic/history-scope/missing.sqlite" }),
      ).toBeUndefined();
    } finally {
      for (const handle of handles) {
        detachActiveEmbeddedRun(sessionId, handle);
      }
    }
  },
);
