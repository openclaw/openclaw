import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { PreparedModelRuntimePublicationSupersededError } from "../../agents/prepared-model-runtime.errors.js";
import { acquireAgentRunPreparedModelRuntime } from "../../agents/prepared-model-runtime.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import {
  getRpcSourceExpiresAt,
  type RpcSourceRef,
} from "../../sessions/session-controller.rpc-sources.js";
import { rpcSourceTesting } from "../../sessions/session-lifecycle-admission.test-support.js";
import { trackAsyncWork } from "../../shared/async-work-scope.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import {
  forgetActiveSessionForShutdown,
  listActiveSessionsForShutdown,
} from "../active-sessions-shutdown-tracker.js";
import * as agentHandlerHelpers from "../agent-turn/agent-handler-helpers.js";
import * as agentTurnService from "../agent-turn/agent-turn-service.js";
import * as sessionProject from "./session-create-project.js";

const configMocks = vi.hoisted(() => ({
  storePath: "",
  workspaceDir: "",
  getRuntimeConfig: () => ({
    agents: {
      defaults: {
        model: { primary: "anthropic/claude-opus-4-6" },
        workspace: configMocks.workspaceDir,
      },
    },
    session: { mainKey: "main", store: configMocks.storePath },
  }),
}));

const agentCommandFromIngress = vi.hoisted(() => vi.fn(async () => ({ ok: true })));
const preparedRuntimeMocks = vi.hoisted(() => ({
  captured: vi.fn(),
  acquired: vi.fn(),
  releaseDispatch: vi.fn(async () => {}),
  releaseSelected: vi.fn(async () => {}),
}));

// mock-isolation: Exercise ingress admission without executing agent commands.
vi.mock("../../commands/agent.js", () => ({
  agentCommandFromGatewayIngress: agentCommandFromIngress,
  agentCommandFromIngress,
}));

vi.mock("../../agents/prepared-model-runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/prepared-model-runtime.js")>();
  const { getPreparedModelRuntimeBorrowedSnapshot } =
    await import("../../agents/prepared-model-runtime-generation-scope.js");
  return {
    ...actual,
    acquireAgentRunPreparedModelRuntime: vi.fn(async (input, options) => {
      preparedRuntimeMocks.acquired(
        getPreparedModelRuntimeBorrowedSnapshot(options.selectedPluginGeneration),
        preparedRuntimeMocks.releaseDispatch.mock.calls.length,
      );
      return {
        run: <T>(run: () => T): T => run(),
        [Symbol.asyncDispose]: preparedRuntimeMocks.releaseSelected,
        snapshot: input,
        pluginGeneration: options.selectedPluginGeneration,
      };
    }),
    async loadPublishedGatewayReplyDispatchRuntime({
      agentId,
      onRuntimeLease,
    }: {
      agentId: string;
      onRuntimeLease?: (lease: unknown) => void;
    }) {
      const runtime = {
        agentId,
        agentDir: configMocks.workspaceDir,
        config: configMocks.getRuntimeConfig(),
        pluginGeneration: { pluginMetadataSnapshot: {}, remoteCatalog: null },
        workspaceDir: configMocks.workspaceDir,
      };
      const snapshot = {
        ...runtime,
        metadataSnapshot: runtime.pluginGeneration.pluginMetadataSnapshot,
      };
      preparedRuntimeMocks.captured(snapshot);
      onRuntimeLease?.({
        snapshot,
        pluginGeneration: runtime.pluginGeneration,
        run: <T>(run: () => T): T => run(),
        [Symbol.asyncDispose]: preparedRuntimeMocks.releaseDispatch,
      });
      return runtime;
    },
  };
});

// mock-isolation: The ingress fixture does not need the process runtime singleton.
vi.mock("../../runtime.js", () => ({ defaultRuntime: {} }));

import { agentRunHandler } from "./agent-run-handler.js";

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-agent-create-event-");

beforeEach(async () => {
  configMocks.workspaceDir = sessionDirs.make();
  configMocks.storePath = path.join(configMocks.workspaceDir, "sessions.json");
  setRuntimeConfigSnapshot(configMocks.getRuntimeConfig());
  agentCommandFromIngress.mockClear();
  Object.values(preparedRuntimeMocks).forEach((mock) => mock.mockReset());
  vi.mocked(acquireAgentRunPreparedModelRuntime).mockReset();
  await fs.writeFile(configMocks.storePath, "{}\n", "utf8");
});

afterEach(() => {
  clearRuntimeConfigSnapshot();
  for (const entry of listActiveSessionsForShutdown()) {
    forgetActiveSessionForShutdown(entry.sessionId);
  }
  vi.restoreAllMocks();
});

it.each<{
  preparation: string;
  sourceTool?: "subagent_announce" | "subagent_settle";
  hostCompletion?: boolean;
  nativeChild?: boolean;
  superseded?: number;
  otherError?: boolean;
  releaseFails?: boolean;
  attempts: number;
  accepted: boolean;
}>([
  { preparation: "immediate", attempts: 1, accepted: true },
  { preparation: "deferred workspace", attempts: 1, accepted: true },
  { preparation: "superseded catalog", superseded: 1, attempts: 1, accepted: false },
  {
    preparation: "native child retry",
    nativeChild: true,
    superseded: 2,
    attempts: 3,
    accepted: true,
  },
  {
    preparation: "exhausted child",
    nativeChild: true,
    superseded: 3,
    attempts: 3,
    accepted: false,
  },
  {
    preparation: "unverified child failure",
    nativeChild: true,
    otherError: true,
    attempts: 1,
    accepted: false,
  },
  {
    preparation: "announce retry",
    sourceTool: "subagent_announce",
    hostCompletion: true,
    superseded: 2,
    attempts: 3,
    accepted: true,
  },
  {
    preparation: "settle retry",
    sourceTool: "subagent_settle",
    hostCompletion: true,
    superseded: 2,
    attempts: 3,
    accepted: true,
  },
  {
    preparation: "uncorrelated announce",
    sourceTool: "subagent_announce",
    superseded: 1,
    attempts: 1,
    accepted: false,
  },
  {
    preparation: "exhausted announce",
    sourceTool: "subagent_announce",
    hostCompletion: true,
    superseded: 3,
    attempts: 3,
    accepted: false,
  },
  {
    preparation: "other failure",
    sourceTool: "subagent_announce",
    hostCompletion: true,
    otherError: true,
    attempts: 1,
    accepted: false,
  },
  {
    preparation: "failed release",
    sourceTool: "subagent_announce",
    hostCompletion: true,
    superseded: 1,
    releaseFails: true,
    attempts: 1,
    accepted: false,
  },
])(
  "settles runtime custody with $preparation preparation",
  async ({
    preparation,
    sourceTool,
    hostCompletion,
    nativeChild,
    superseded = 0,
    otherError,
    releaseFails,
    attempts,
    accepted,
  }) => {
    const caseId = preparation.replaceAll(" ", "-");
    const sessionKey = sourceTool ? "agent:main:main" : `agent:main:subagent:create-test-${caseId}`;
    const runId = `idem-agent-create-event-${caseId}`;
    if (sourceTool) {
      await replaceSessionEntry(
        { agentId: "main", sessionKey, storePath: configMocks.storePath },
        { sessionId: "completion-parent-session", updatedAt: Date.now() },
      );
    }
    vi.spyOn(agentHandlerHelpers, "canPrepareAgentSessionWorktree").mockReturnValue(
      preparation === "deferred workspace",
    );
    vi.spyOn(sessionProject, "prepareSessionWorkspaceForRun").mockResolvedValue(undefined);
    const acquire = vi.mocked(acquireAgentRunPreparedModelRuntime);
    for (let refusal = 0; refusal < superseded; refusal += 1) {
      acquire.mockRejectedValueOnce(new PreparedModelRuntimePublicationSupersededError());
    }
    if (otherError) {
      acquire.mockRejectedValueOnce(
        new Error("Model runtime changed before this turn started. Retry the request."),
      );
    }
    const childSessionKey = "agent:main:subagent:completion-source";
    if (hostCompletion) {
      const createService = agentTurnService.createAgentTurnService;
      vi.spyOn(agentTurnService, "createAgentTurnService").mockImplementation((...args) => {
        const service = createService(...args);
        const start = service.startTurn;
        service.startTurn = (request) =>
          start({
            ...request,
            subagentCompletions: [{ runId: "completed-child-run", sessionKey: childSessionKey }],
          });
        return service;
      });
    }
    const broadcastToConnIds = vi.fn();
    const respond = vi.fn();
    let execution: Promise<unknown> | undefined;
    let source: RpcSourceRef | undefined;
    let deadline: number | undefined;
    let released = 0;
    preparedRuntimeMocks.releaseDispatch.mockImplementation(async () => {
      await Promise.resolve();
      released += 1;
      if (releaseFails) {
        throw new PreparedModelRuntimePublicationSupersededError("lease disposal failed");
      }
    });
    preparedRuntimeMocks.captured.mockImplementation(() => {
      const current = rpcSourceTesting.get(runId);
      expect(current).toBeDefined();
      source ??= current;
      deadline ??= source && getRpcSourceExpiresAt(source);
      expect(deadline).toBeTypeOf("number");
      expect(current).toBe(source);
      expect(current && getRpcSourceExpiresAt(current)).toBe(deadline);
      expect(current?.input.phase).toBe("preparing");
      expect(released).toBe(preparedRuntimeMocks.captured.mock.calls.length - 1);
      expect(respond).not.toHaveBeenCalled();
      expect(agentCommandFromIngress).not.toHaveBeenCalled();
    });

    await agentRunHandler({
      params: {
        message: "hi",
        sessionKey,
        idempotencyKey: runId,
        ...(nativeChild ? { lane: "subagent" } : {}),
        ...(sourceTool
          ? {
              expectedExistingSessionId: "completion-parent-session",
              inputProvenance: {
                kind: "inter_session",
                sourceTool,
                sourceSessionKey: childSessionKey,
              },
            }
          : {}),
      },
      respond,
      context: {
        trackExecution: (work: () => Promise<void>) => (execution = trackAsyncWork(work)),
        dedupe: new Map(),
        deps: {} as never,
        logGateway: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as never,
        addChatRun: vi.fn(),
        registerToolEventRecipient: vi.fn(),
        getRuntimeConfig: configMocks.getRuntimeConfig,
        getSessionEventSubscriberConnIds: () => new Set(["conn-1"]),
        broadcastToConnIds,
      } as never,
      client:
        sourceTool || nativeChild
          ? {
              connect: {
                minProtocol: 1,
                maxProtocol: 1,
                client: {
                  id: "gateway-client",
                  version: "test",
                  platform: "test",
                  mode: "backend",
                },
                scopes: ["operator.write"],
              },
              internal: {
                syntheticClient: true,
                ...(nativeChild ? { agentRunTracking: "native_subagent" as const } : {}),
              },
            }
          : null,
      isWebchatConnect: () => false,
      req: { id: "req-agent-create-event" } as never,
    });

    const responseCall = respond.mock.calls[0];
    await execution;
    expect(preparedRuntimeMocks.captured).toHaveBeenCalledTimes(attempts);
    expect(acquire).toHaveBeenCalledTimes(attempts);
    expect(preparedRuntimeMocks.releaseDispatch).toHaveBeenCalledTimes(attempts);
    expect(preparedRuntimeMocks.releaseSelected).toHaveBeenCalledTimes(accepted ? 1 : 0);
    if (!accepted) {
      expect(responseCall?.[0]).toBe(false);
      expect(responseCall?.[2]).toMatchObject({
        code: "UNAVAILABLE",
        message: "Model runtime changed before this turn started. Retry the request.",
        ...(otherError ? {} : { retryable: true, retryAfterMs: 0 }),
      });
      expect(respond).toHaveBeenCalledOnce();
      expect(execution).toBeUndefined();
      expect(agentCommandFromIngress).not.toHaveBeenCalled();
      expect(rpcSourceTesting.has(runId)).toBe(false);
      return;
    }
    expect(responseCall).toEqual([
      true,
      expect.objectContaining({ status: "accepted", runId }),
      undefined,
      expect.objectContaining({ runId }),
    ]);
    expect(preparedRuntimeMocks.acquired).toHaveBeenCalledExactlyOnceWith(
      preparedRuntimeMocks.captured.mock.calls.at(-1)?.[0],
      attempts - 1,
    );
    expect(agentCommandFromIngress).toHaveBeenCalledOnce();
    expect(respond.mock.calls.filter(([, payload]) => payload?.status === "accepted")).toHaveLength(
      1,
    );
    if (sourceTool) {
      return;
    }
    await vi.waitFor(
      () => {
        expect(broadcastToConnIds.mock.calls[0]).toEqual([
          "sessions.changed",
          expect.objectContaining({ sessionKey, reason: "create" }),
          new Set(["conn-1"]),
          { agentId: "main", dropIfSlow: true, sessionEventSubscriptionKeys: [sessionKey] },
        ]);
      },
      { timeout: 2_000, interval: 5 },
    );
  },
);
