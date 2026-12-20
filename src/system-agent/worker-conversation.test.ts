import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as embedded from "../agents/embedded-agent.js";
import type { SandboxContext } from "../agents/sandbox/types.js";
import {
  installSessionPlacementAdmissionProvider,
  type PreparedSessionPlacementSandbox,
  type SessionPlacementAdmissionProvider,
  type SessionPlacementSandboxParams,
} from "../agents/session-placement-admission.js";
import * as config from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as selection from "../setup-inference/inference-route.js";
import { runSystemAgentWorkerConversation } from "./worker-conversation.js";

const cfg: OpenClawConfig = { cloudWorkers: { requiredProfile: "native" } };
const target = {
  sessionId: "worker-session",
  sessionKey: "agent:openclaw:incognito-worker-session",
  agentId: "openclaw",
  sessionFile: "/synthetic/worker-session",
  sessionTarget: {
    sessionId: "worker-session",
    sessionKey: "agent:openclaw:incognito-worker-session",
    agentId: "openclaw",
    storePath: "/synthetic/store",
  },
};
const worker = { target, assertCanStart: vi.fn() };
const route = {
  runner: "embedded" as const,
  sourceConfig: cfg,
  runConfig: cfg,
  provider: "openai",
  model: "fixture",
  modelLabel: "fixture",
  agentId: "main",
  agentDir: "/synthetic/agent",
};
let dispose: () => void;
const nodeSandbox = { backendId: "node", workspaceDir: "/remote/workspace" } as SandboxContext;
const released = vi.fn();
const prepareSandbox = vi.fn(
  async (_params: SessionPlacementSandboxParams): Promise<PreparedSessionPlacementSandbox> => ({
    sandbox: nodeSandbox,
    assertCurrent: () => {},
    [Symbol.dispose]: released,
  }),
);
beforeEach(() => {
  vi.spyOn(config, "getRuntimeConfig").mockReturnValue(cfg);
  vi.spyOn(selection, "resolveSystemAgentConfiguredRouteFromConfig").mockResolvedValue(route);
  vi.spyOn(embedded, "runEmbeddedAgent").mockResolvedValue({
    meta: { durationMs: 1, finalAssistantVisibleText: "worker reply" },
  });
  const provider: SessionPlacementAdmissionProvider & { prepareSandbox: typeof prepareSandbox } = {
    withRequiredSession: async (identity, run) => {
      expect(identity).toMatchObject(target);
      return await run(() => {});
    },
    prepareSandbox,
    executeTurn: vi.fn(),
    executeLocalTurn: vi.fn(),
    assertCompactionSuccessorAllowed: vi.fn(),
  };
  dispose = installSessionPlacementAdmissionProvider(provider);
});
afterEach(() => {
  dispose();
  prepareSandbox.mockClear();
  released.mockClear();
  vi.restoreAllMocks();
});

it.each([undefined, "How do I update the Gateway?"])(
  "runs a tool-free Gateway turn with the required node as its sandbox for %s",
  async (message) => {
    await expect(runSystemAgentWorkerConversation({ worker, message })).resolves.toBe(
      "worker reply",
    );
    const [run] = expectDefined(vi.mocked(embedded.runEmbeddedAgent).mock.calls[0], "worker run");
    expect(run).toMatchObject({
      ...target,
      model: route.model,
      modelRun: true,
      modelSelectionLocked: true,
      modelFallbacksOverride: [],
      disableTools: true,
      toolsAllow: [],
      toolExecutionAllow: [],
      allowAuthProfileFallback: false,
    });
    expect(run).not.toHaveProperty("systemAgentTool");
    expect(run).not.toHaveProperty("inference");
    expect(prepareSandbox).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: target.sessionId, sessionKey: target.sessionKey }),
    );
    expect(released).toHaveBeenCalledOnce();
    expect(run.prompt).toContain(message ?? "Welcome the user");
    expect(run.prompt).toContain("cannot inspect the Gateway");
  },
);

it("refuses before inference when the required node isn't this session's sandbox", async () => {
  prepareSandbox.mockResolvedValueOnce({
    sandbox: null,
    assertCurrent: () => {},
    [Symbol.dispose]: released,
  });
  await expect(runSystemAgentWorkerConversation({ worker })).rejects.toThrow(
    "connected as this session's sandbox",
  );
  expect(released).toHaveBeenCalledOnce();
  expect(embedded.runEmbeddedAgent).not.toHaveBeenCalled();
});

it("uses the pinned Gateway account for Gateway inference", async () => {
  vi.mocked(selection.resolveSystemAgentConfiguredRouteFromConfig).mockResolvedValue({
    ...route,
    authProfileId: "selected",
  });
  await expect(runSystemAgentWorkerConversation({ worker })).resolves.toBe("worker reply");
  expect(vi.mocked(embedded.runEmbeddedAgent).mock.lastCall?.[0]).toMatchObject({
    authProfileId: "selected",
    authProfileIdSource: "user",
  });
});

it("uses the configured setup owner when the Gateway has several agents", async () => {
  const configWithOwner: OpenClawConfig = {
    ...cfg,
    agents: {
      defaults: { systemAgent: { agentId: "setup" } },
      entries: { other: {}, setup: { model: "openai/fixture" } },
    },
  };
  vi.mocked(config.getRuntimeConfig).mockReturnValue(configWithOwner);
  vi.mocked(selection.resolveSystemAgentConfiguredRouteFromConfig).mockRestore();
  await expect(runSystemAgentWorkerConversation({ worker })).resolves.toBe("worker reply");
  expect(vi.mocked(embedded.runEmbeddedAgent).mock.lastCall?.[0].model).toBe("fixture");
});

it("surfaces a terminal worker error even with partial text", async () => {
  vi.mocked(embedded.runEmbeddedAgent).mockResolvedValue({
    meta: { durationMs: 1, finalAssistantVisibleText: "partial" },
    payloads: [{ isError: true, text: "worker unavailable" }],
  });
  await expect(runSystemAgentWorkerConversation({ worker })).rejects.toThrow("worker unavailable");
});

it("honors an explicit cancellation even if the worker returns an answer", async () => {
  const controller = new AbortController();
  vi.mocked(embedded.runEmbeddedAgent).mockImplementationOnce(async ({ abortSignal }) => {
    expect(abortSignal).toBe(controller.signal);
    controller.abort(new Error("worker request cancelled"));
    return { meta: { durationMs: 1, finalAssistantVisibleText: "late answer" } };
  });
  await expect(
    runSystemAgentWorkerConversation({
      worker: { ...worker, signal: controller.signal },
      message: "Help",
    }),
  ).rejects.toThrow("worker request cancelled");
});
