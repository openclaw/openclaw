import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import {
  appendTranscriptMessage,
  loadSessionEntryReadOnly,
  loadTranscriptEventsSync,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { emitAgentEvent } from "../../infra/agent-events.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { createTestAdmittedRunContext } from "../admitted-run-context.test-support.js";
import * as cliAuthEpoch from "../cli-auth-epoch.js";
import * as cliExecutionAuth from "../cli-execution-auth.js";
import { buildCliMcpGrantContext } from "../cli-runner/mcp-grant-context.js";
import { loadCliSessionHistoryMessages } from "../cli-runner/session-history.js";
import { isCliNativeToolCallable } from "../cli-runner/tool-policy.js";
import type { RunCliAgentParams } from "../cli-runner/types.js";
import { createEnteredGate } from "../entered-gate.test-support.js";
import { prepareCandidateModelProfile } from "../model-profile-selection.js";
import { SessionManager } from "../sessions/index.js";
import {
  makeAgentAssistantMessage,
  makeAgentUserMessage,
} from "../test-helpers/agent-message-fixtures.js";
import { resolveEmbeddedCliBackendDispatchEligibility } from "./cli-backend-dispatch-eligibility.js";
import { runEmbeddedAgentViaCliBackendIfEligible } from "./cli-backend-dispatch.js";
import type { EmbeddedAgentRunResult } from "./types.js";

const ensureAuthProfileStore = vi.hoisted(() => vi.fn());
const resolveAuthProfileOrder = vi.hoisted(() => vi.fn());
const resolveModelAuthMode = vi.hoisted(() => vi.fn());
const resolveRuntimeCliBackends = vi.hoisted(() => vi.fn());
const resolveCliRuntimeExecutionProvider = vi.hoisted(() => vi.fn());
const runCliAgent = vi.hoisted(() => vi.fn());
const retireSessionMcpRuntime = vi.hoisted(() => vi.fn());
const readSessionEntryReadOnlyInWorker = vi.hoisted(() => vi.fn());
const claudeCliSessionTranscriptHasContent = vi.hoisted(() => vi.fn());
const tempDirs = useSessionStoreTempDirs(afterAll, "cli-dispatch-history-");

// mock-isolation: Dispatch eligibility uses fixture auth modes without host credential discovery.
vi.mock("../model-auth.js", () => ({
  ensureAuthProfileStore,
  ensureAuthProfileStoreAsync: ensureAuthProfileStore,
  resolveAuthProfileOrder,
  resolveModelAuthMode,
}));
vi.mock("../model-runtime-aliases.js", () => ({
  resolveCliRuntimeExecutionProvider,
}));
vi.mock("../../plugins/cli-backends.runtime.js", () => ({
  resolveRuntimeCliBackends,
}));
vi.mock("../cli-runner.runtime.js", () => ({
  runCliAgent,
}));
vi.mock("../agent-bundle-mcp-tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent-bundle-mcp-tools.js")>()),
  retireSessionMcpRuntime,
}));
vi.mock("../command/attempt-execution.helpers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../command/attempt-execution.helpers.js")>()),
  claudeCliSessionTranscriptHasContent,
}));
vi.mock("../../config/sessions/session-entry-read-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/sessions/session-entry-read-runtime.js")>()),
  readSessionEntryReadOnlyInWorker,
}));
const loadProviderScopedThinkingCatalog = vi.hoisted(() => vi.fn());
vi.mock("../model-catalog.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../model-catalog.runtime.js")>()),
  loadProviderScopedThinkingCatalog,
}));
const transcriptRecorder = vi.hoisted(() => ({
  noteToolResultTaint: vi.fn(),
  noteToolEvent: vi.fn(),
  noteAssistantText: vi.fn(),
  flushAssistantSnapshot: vi.fn(),
  finalize: vi.fn(async () => undefined),
}));
const createCliDispatchTranscriptRecorder = vi.hoisted(() =>
  vi.fn<typeof import("./cli-backend-dispatch-transcript.js").createCliDispatchTranscriptRecorder>(
    () => transcriptRecorder,
  ),
);
vi.mock("./cli-backend-dispatch-transcript.js", () => ({
  createCliDispatchTranscriptRecorder,
}));

type CliDispatchParams = Parameters<typeof runEmbeddedAgentViaCliBackendIfEligible>[0];

function baseRunParams(overrides: Partial<CliDispatchParams> = {}): CliDispatchParams {
  const runId = overrides.runId ?? "run-cli-dispatch-test";
  return {
    admittedRunContext: createTestAdmittedRunContext(runId),
    sessionId: "recall-session",
    sessionKey: "agent:main:recall",
    sessionTarget: {
      agentId: "main",
      sessionId: overrides.sessionId ?? "recall-session",
      sessionKey: overrides.sessionKey ?? "agent:main:recall",
      storePath: "/tmp/recall/openclaw-agent.sqlite",
    },
    sessionFile: "/tmp/recall/session.jsonl",
    workspaceDir: "/tmp/recall/workspace",
    prompt: "recall prompt",
    provider: "claude-cli",
    model: "claude-opus-4-8",
    timeoutMs: 30_000,
    runId,
    cliBackendDispatch: "subscription-auth" as const,
    toolsAllow: ["memory_search"],
    ...overrides,
  };
}

function cliRunResult(meta: Partial<EmbeddedAgentRunResult["meta"]> = {}): EmbeddedAgentRunResult {
  return {
    payloads: [{ text: "recall summary" }],
    meta: meta as EmbeddedAgentRunResult["meta"],
  } as EmbeddedAgentRunResult;
}

const sonnetFork = (provider: string) => ({
  modelRef: { provider, model: "claude-sonnet-5-5" },
  ownOutputLimit: false,
});
const runDispatch = (overrides: Partial<CliDispatchParams> = {}) =>
  runEmbeddedAgentViaCliBackendIfEligible(baseRunParams(overrides));
const profiles = {
  "anthropic:claude-cli": { type: "oauth", provider: "claude-cli" },
  "anthropic:api": { type: "api_key", provider: "anthropic" },
};
const sessionTargetFor = (storePath: string) => ({
  agentId: "main",
  sessionId: "recall-session",
  sessionKey: "agent:main:recall",
  storePath,
});
async function useActualRecorder() {
  const { createCliDispatchTranscriptRecorder: create } = await vi.importActual<
    typeof import("./cli-backend-dispatch-transcript.js")
  >("./cli-backend-dispatch-transcript.js");
  createCliDispatchTranscriptRecorder.mockImplementationOnce(create);
}
function emitTool(runId: string, data: Record<string, unknown>) {
  emitAgentEvent({ runId, stream: "tool", data });
}

beforeEach(() => {
  ensureAuthProfileStore.mockReset();
  resolveAuthProfileOrder.mockReset();
  resolveModelAuthMode.mockReset();
  resolveRuntimeCliBackends.mockReset();
  runCliAgent.mockReset();
  retireSessionMcpRuntime.mockReset();
  resolveCliRuntimeExecutionProvider.mockReset();
  ensureAuthProfileStore.mockReturnValue({ profiles: {} });
  resolveAuthProfileOrder.mockReturnValue([]);
  resolveModelAuthMode.mockReturnValue("oauth");
  resolveRuntimeCliBackends.mockReturnValue([
    { id: "claude-cli", subscriptionAuthDispatch: true },
    { id: "google-gemini-cli" },
  ]);
  resolveCliRuntimeExecutionProvider.mockReturnValue(undefined);
  retireSessionMcpRuntime.mockResolvedValue(true);
  runCliAgent.mockResolvedValue(cliRunResult());
  loadProviderScopedThinkingCatalog.mockReset().mockResolvedValue([]);
  transcriptRecorder.noteToolEvent.mockReset();
  transcriptRecorder.noteAssistantText.mockReset();
  transcriptRecorder.flushAssistantSnapshot.mockReset();
  transcriptRecorder.finalize.mockClear();
  createCliDispatchTranscriptRecorder.mockClear();
});

describe("resolveEmbeddedCliBackendDispatchEligibility", () => {
  it.each([
    ["anthropic:api", "anthropic:claude-cli", undefined],
    ["anthropic:claude-cli", "anthropic:api", { provider: "claude-cli" }],
    ["anthropic:missing", "anthropic:api", undefined],
  ] as const)("honors pinned %s ahead of ordered %s", (authProfileId, first, expected) => {
    ensureAuthProfileStore.mockReturnValue({ profiles });
    resolveAuthProfileOrder.mockReturnValue([first, authProfileId]);
    expect(
      resolveEmbeddedCliBackendDispatchEligibility({ provider: "claude-cli", authProfileId }),
    ).toEqual(expected);
    expect(resolveModelAuthMode).not.toHaveBeenCalled();
  });

  it("forwards the pinned auth profile into runtime resolution", () => {
    resolveCliRuntimeExecutionProvider.mockReturnValue("claude-cli");
    ensureAuthProfileStore.mockReturnValue({
      profiles: { "anthropic:claude-cli": { type: "oauth", provider: "claude-cli" } },
    });
    expect(
      resolveEmbeddedCliBackendDispatchEligibility({
        provider: "anthropic",
        model: "claude-opus-4-8",
        agentId: "main",
        authProfileId: "anthropic:claude-cli",
      }),
    ).toEqual({ provider: "claude-cli" });
    expect(resolveCliRuntimeExecutionProvider).toHaveBeenCalledWith(
      expect.objectContaining({ authProfileId: "anthropic:claude-cli" }),
    );
  });
});

describe("runEmbeddedAgentViaCliBackendIfEligible gate", () => {
  it("returns undefined without the opt-in", async () => {
    expect(await runDispatch({ cliBackendDispatch: undefined })).toBeUndefined();
    expect(resolveModelAuthMode).not.toHaveBeenCalled();
    expect(runCliAgent).not.toHaveBeenCalled();
  });

  it("keeps message-tool-only source replies on the embedded delivery owner", async () => {
    expect(
      await runDispatch({
        sourceReplyDeliveryMode: "message_tool_only",
        toolsAllow: ["message"],
        messageChannel: "telegram",
        currentChannelId: "telegram:source-chat",
      }),
    ).toBeUndefined();
    expect(runCliAgent).not.toHaveBeenCalled();
  });

  it("dispatches claude-cli runs with subscription (oauth) credentials", async () => {
    expect(
      await runDispatch({ agentDir: "/agents/main", workspaceDir: "/workspace" }),
    ).toBeDefined();
    expect(ensureAuthProfileStore).toHaveBeenCalledWith("/agents/main", expect.anything());
    expect(resolveModelAuthMode).toHaveBeenCalledWith(
      "claude-cli",
      undefined,
      expect.anything(),
      expect.objectContaining({ workspaceDir: "/workspace" }),
    );
    expect(runCliAgent.mock.calls[0]?.[0]).toMatchObject({ provider: "claude-cli" });
  });

  it("dispatches when no credential mode resolves for the passthrough", async () => {
    resolveModelAuthMode.mockReturnValue(undefined);
    expect(await runDispatch()).toBeDefined();
    expect(runCliAgent).toHaveBeenCalledTimes(1);
  });

  it("dispatches when the credential store is unreadable", async () => {
    ensureAuthProfileStore.mockImplementation(() => {
      throw new Error("store unreadable");
    });
    expect(await runDispatch()).toBeDefined();
    expect(runCliAgent).toHaveBeenCalledTimes(1);
  });

  it.each(["api-key", "mixed", "aws-sdk"] as const)(
    "keeps the passthrough when the auth mode is %s",
    async (mode) => {
      resolveModelAuthMode.mockReturnValue(mode);
      expect(await runDispatch()).toBeUndefined();
      expect(runCliAgent).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["anthropic:claude-cli", "anthropic:api", true],
    ["anthropic:api", "anthropic:claude-cli", false],
  ] as const)("uses ordered profile %s in a mixed store", async (first, second, dispatches) => {
    ensureAuthProfileStore.mockReturnValue({ profiles });
    resolveAuthProfileOrder.mockReturnValue([first, second]);
    resolveModelAuthMode.mockReturnValue("mixed");
    const result = await runDispatch();
    expect(result !== undefined).toBe(dispatches);
    expect(runCliAgent).toHaveBeenCalledTimes(dispatches ? 1 : 0);
    expect(resolveModelAuthMode).not.toHaveBeenCalled();
  });

  it.each([undefined, "raw", "resolved"] as const)(
    "dispatches canonical refs through claude-cli with %s logical route resolution",
    async (requestedRouteResolution) => {
      resolveCliRuntimeExecutionProvider.mockReturnValue("claude-cli");
      expect(
        await runDispatch({
          provider: "anthropic",
          model: "claude-opus-4-8",
          agentId: "main",
          requestedRouteResolution,
        }),
      ).toBeDefined();
      expect(resolveCliRuntimeExecutionProvider).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: "anthropic",
          agentId: "main",
          modelId: "claude-opus-4-8",
        }),
      );
      const dispatched = runCliAgent.mock.calls[0]?.[0];
      expect(dispatched).toMatchObject({ provider: "claude-cli" });
      expect(dispatched.requesterModel).toEqual(
        requestedRouteResolution === "resolved"
          ? { provider: "anthropic", model: "claude-opus-4-8" }
          : undefined,
      );
    },
  );

  it("keeps the passthrough for canonical refs without a claude-cli runtime", async () => {
    resolveCliRuntimeExecutionProvider.mockReturnValue(undefined);
    expect(await runDispatch({ provider: "anthropic", model: "claude-opus-4-8" })).toBeUndefined();
    resolveCliRuntimeExecutionProvider.mockReturnValue("google-gemini-cli");
    expect(
      await runDispatch({ provider: "google", model: "gemini-3.1-pro-preview" }),
    ).toBeUndefined();
    expect(runCliAgent).not.toHaveBeenCalled();
  });

  it("keeps the passthrough for other CLI runtimes until verified", async () => {
    expect(await runDispatch({ provider: "google-gemini-cli" })).toBeUndefined();
    expect(resolveModelAuthMode).not.toHaveBeenCalled();
  });

  it("keeps the passthrough without a caller-owned session file", async () => {
    expect(await runDispatch({ sessionFile: undefined })).toBeUndefined();
  });

  it("keeps the passthrough when no claude-cli backend is registered", async () => {
    resolveRuntimeCliBackends.mockReturnValue([]);
    expect(await runDispatch()).toBeUndefined();
  });
});

describe("runEmbeddedAgentViaCliBackendIfEligible execution", () => {
  it.each([
    { source: "auto", bound: false, expectedProfile: undefined },
    { source: "auto", bound: true, expectedProfile: undefined },
    { source: "user", bound: false, expectedProfile: "anthropic:api" },
  ] as const)(
    "keeps the selected CLI account ($source, bound: $bound)",
    async ({ source, bound, expectedProfile }) => {
      const store = {
        version: 1,
        profiles: {
          "anthropic:api": {
            type: "api_key" as const,
            provider: "anthropic",
            key: "synthetic-key",
          },
          ...(bound
            ? {
                "anthropic:subscription": {
                  type: "token" as const,
                  provider: "anthropic",
                  token: "synthetic-token",
                },
              }
            : {}),
        },
      };
      using selection = vi
        .spyOn(cliExecutionAuth, "resolveCliExecutionAuthProfileId")
        .mockImplementation(async (params) => {
          const selected = cliExecutionAuth.selectCliExecutionAuthProfile({ ...params, store });
          return selected?.kind === "stored" ? selected.profileId : undefined;
        });
      resolveRuntimeCliBackends.mockReturnValue([
        {
          id: "claude-cli",
          modelProvider: "anthropic",
          subscriptionAuthDispatch: true,
          config: { command: "claude", forkArg: "--fork-session", resumeAtArg: "--resume-at" },
        },
      ]);
      resolveModelAuthMode.mockReturnValue("api-key");
      readSessionEntryReadOnlyInWorker.mockResolvedValue({
        sessionId: "source-session",
        updatedAt: 1,
        ...(bound ? { cliSessionBindings: { "claude-cli": { sessionId: "native-source" } } } : {}),
      });
      await runDispatch({
        provider: "anthropic",
        selectedCliBackend: "claude-cli",
        config: {},
        agentDir: "/fixture/agent",
        authProfileId: "anthropic:api",
        authProfileIdSource: source,
        sandboxSessionKey: "agent:main:source",
        sessionManager: SessionManager.inMemory("/fixture/workspace"),
        toolExecutionAllow: [],
      });
      expect(selection).toHaveBeenCalledOnce();
      expect(runCliAgent).toHaveBeenCalledOnce();
      expect(runCliAgent.mock.calls[0]?.[0]).toMatchObject({
        provider: "claude-cli",
        authProfileId: expectedProfile,
      });
    },
  );

  it.each([
    { automatic: false, runtime: "embedded" },
    { automatic: true, runtime: "embedded" },
    { automatic: false, runtime: "claude-cli" },
  ])(
    "passes the original selection to final CLI preparation (%j)",
    async ({ automatic, runtime }) => {
      const config = {
        agents: {
          defaults: { modelProfile: "openclaw/gpt-5" },
          entries: { main: { modelProfile: automatic ? "auto" : undefined } },
        },
      };
      const selected = prepareCandidateModelProfile({
        config,
        agentId: "main",
        provider: "anthropic",
        modelId: "claude-opus-4-8",
        wireModelId: "claude-opus-4-8",
        runtime,
      });
      resolveCliRuntimeExecutionProvider.mockReturnValue("claude-cli");

      await runDispatch({
        config,
        agentId: "main",
        provider: "anthropic",
        preparedModelProfile: selected,
        extraSystemPrompt: "Caller instructions stay.",
      });

      const dispatched = runCliAgent.mock.calls[0]?.[0];
      expect(dispatched).toMatchObject({
        provider: "claude-cli",
        model: "claude-opus-4-8",
        extraSystemPrompt: "Caller instructions stay.",
        preparedModelProfile: {
          selection: selected.selection,
          modelProfile: {
            resolved: {
              profileId: automatic ? "openclaw/base" : "openclaw/gpt-5",
              context: {
                providerId: "anthropic",
                canonicalModelId: "claude-opus-4-8",
                wireModelId: "claude-opus-4-8",
                runtime,
              },
            },
          },
        },
      });
      expect(dispatched.preparedModelProfile).toBe(selected);
    },
  );

  it("preserves omitted and explicitly deferred profiles across dispatch", async () => {
    await runDispatch();
    expect(runCliAgent.mock.calls[0]?.[0]).not.toHaveProperty("preparedModelProfile");
    await runDispatch({ preparedModelProfile: undefined });
    expect(runCliAgent.mock.calls[1]?.[0]).toHaveProperty("preparedModelProfile", undefined);
  });

  it("reads and mirrors the dispatched turn in the selected custom SQLite store", async () => {
    setRuntimeConfigSnapshot({});
    onTestFinished(clearRuntimeConfigSnapshot);
    const dir = tempDirs.make();
    const sessionTarget = sessionTargetFor(path.join(dir, "openclaw-agent.sqlite"));
    await upsertSessionEntryCore(sessionTarget, {
      sessionId: sessionTarget.sessionId,
      updatedAt: 1,
    });
    await appendTranscriptMessage(sessionTarget, {
      message: { role: "user", content: "persisted prior context", timestamp: 1 },
      cwd: dir,
    });
    await useActualRecorder();
    runCliAgent.mockImplementationOnce(async (cliParams: RunCliAgentParams) => {
      expect
        .soft(await loadCliSessionHistoryMessages({ sessionTarget: cliParams.sessionTarget }))
        .toEqual(
          expect.arrayContaining([expect.objectContaining({ content: "persisted prior context" })]),
        );
      return cliRunResult();
    });

    await runDispatch({ sessionTarget, workspaceDir: dir });

    expect(loadTranscriptEventsSync(sessionTarget)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: expect.objectContaining({
            role: "user",
            content: [{ type: "text", text: "recall prompt" }],
          }),
        }),
        expect.objectContaining({
          message: expect.objectContaining({
            role: "assistant",
            content: [{ type: "text", text: "recall summary" }],
          }),
        }),
      ]),
    );
  });

  it("maps the embedded run onto a one-shot restricted CLI run", async () => {
    const sessionTarget = sessionTargetFor("/tmp/recall/custom/openclaw-agent.sqlite");
    const params = baseRunParams({
      sessionTarget,
      toolsAllow: ["memory_search", "memory_get", "notes_retrieve_context"],
      fastMode: "auto",
      fastModeStartedAtMs: 1000,
      fastModeAutoOnSeconds: 15,
      authProfileId: "selected-subscription-profile",
    });

    const result = await runEmbeddedAgentViaCliBackendIfEligible(params);

    expect(result?.payloads?.[0]?.text).toBe("recall summary");
    expect(runCliAgent).toHaveBeenCalledTimes(1);
    const cliParams = runCliAgent.mock.calls[0]?.[0];
    expect(cliParams?.sessionTarget).toBe(sessionTarget);
    expect(cliParams).toMatchObject({
      provider: "claude-cli",
      model: "claude-opus-4-8",
      sessionFile: "/tmp/recall/session.jsonl",
      timeoutMs: 30_000,
      runTimeoutOverrideMs: 30_000,
      fastMode: "auto",
      fastModeStartedAtMs: 1000,
      fastModeAutoOnSeconds: 15,
      authProfileId: "selected-subscription-profile",
      disableCliLiveSession: true,
      cleanupCliLiveSessionOnRunEnd: true,
      requireExplicitMessageTarget: true,
      cliToolAvailability: {
        native: [],
        openClaw: ["memory_search", "memory_get", "notes_retrieve_context"],
      },
    });
    expect(cliParams).not.toHaveProperty("toolsAllow");
  });

  it("forwards authoritative group type through embedded-to-CLI dispatch for opaque keys", async () => {
    const chatType = "group";
    await runEmbeddedAgentViaCliBackendIfEligible(
      baseRunParams({
        sessionKey: "agent:main:opaque:binding",
        chatType,
      }),
    );

    expect(runCliAgent.mock.calls[0]?.[0]).toMatchObject({
      sessionKey: "agent:main:opaque:binding",
      chatType,
    });
  });

  it.each([
    ["a mixed wildcard allowlist", { toolsAllow: ["memory_search", "*"] }],
    ["no allowlist", { toolsAllow: undefined }],
    ["disableTools", { disableTools: true }],
    ["a raw model run", { modelRun: true }],
    ["a plugin tool grant", { runtimePluginToolGrant: { pluginId: "p", toolNames: ["p_note"] } }],
    ["a caller output cap", { streamParams: { maxTokens: 512 } }],
    ["a message-tool-only reply", { sourceReplyDeliveryMode: "message_tool_only" }],
    ["a run without the dispatch opt-in", { cliBackendDispatch: undefined }],
    ["a provider without a CLI backend", { provider: "proxy" }],
  ] as const)("refuses dispatch for %s", async (_label, overrides) => {
    const run = {
      sessionForkRequest: { ...sonnetFork("anthropic"), ownOutputLimit: true },
      ...overrides,
    } as Partial<CliDispatchParams>;
    expect(await runDispatch(run)).toBeUndefined();
    expect(run.thinkLevel).toBeUndefined();
    expect(loadProviderScopedThinkingCatalog).not.toHaveBeenCalled();
    expect(runCliAgent).not.toHaveBeenCalled();
  });

  it.each(["api-key", "mixed", "aws-sdk"])(
    "leaves a fork's level unset for %s auth",
    async (mode) => {
      resolveModelAuthMode.mockReturnValue(mode);
      expect(await runDispatch({ sessionForkRequest: sonnetFork("anthropic") })).toBeUndefined();
      expect(loadProviderScopedThinkingCatalog).not.toHaveBeenCalled();
    },
  );

  it.each([
    { name: "the model default", expected: "high" },
    { name: "a level the native menu offers", menu: { high: null }, expected: "medium" },
    {
      name: "a configured level the native menu lacks, lowered",
      menu: { max: null, xhigh: null, high: null },
      levels: true,
      ref: "claude-cli",
      expected: "medium",
    },
    { name: "its ref's setting", levels: true, expected: "low" },
    { name: "a legacy ref's setting", ref: "claude-cli", levels: true, expected: "max" },
    {
      name: "a session level the native menu lacks, lowered",
      menu: { max: null, xhigh: null, high: null },
      session: "xhigh" as const,
      expected: "medium",
    },
    { name: "the session's level", levels: true, session: "xhigh" as const, expected: "xhigh" },
    { name: "no level outside a fork", levels: true, ref: null, expected: undefined },
  ])("runs a dispatched fork at $name", async ({ menu, levels, ref, session, expected }) => {
    const model = "claude-sonnet-5-5";
    loadProviderScopedThinkingCatalog.mockImplementation(async ({ provider }) => [
      { provider, id: model, name: model, reasoning: true, thinkingLevelMap: menu },
    ]);
    await runDispatch({
      agentId: "main",
      model,
      thinkLevel: session,
      sessionForkRequest: ref === null ? undefined : sonnetFork(ref ?? "anthropic"),
      config: {
        agents: {
          defaults: {
            models: levels
              ? {
                  [`anthropic/${model}`]: { params: { thinking: "low" } },
                  [`claude-cli/${model}`]: { params: { thinking: "max" } },
                }
              : {},
          },
        },
      },
    });
    expect(runCliAgent.mock.calls[0]?.[0].thinkLevel).toBe(expected);
  });

  it("runs a session fork on the subscription CLI under its source session's policy", async () => {
    readSessionEntryReadOnlyInWorker.mockResolvedValue({
      sessionId: "source-session",
      updatedAt: 1,
      permissionMode: "read-only",
      sessionRoot: "/tmp/recall/source-root",
    });
    const sessionManager = SessionManager.inMemory("/tmp/recall/workspace");
    await runDispatch({
      sessionFile: undefined,
      sessionManager,
      sessionKey: "agent:main:internal-session-effects:fork",
      sandboxSessionKey: "agent:main:source",
      sessionReadScopeKey: "agent:main:source",
      toolsAllow: undefined,
      toolExecutionAllow: ["read", "ls"],
      senderIsOwner: false,
      inputProvenance: { kind: "internal_system", sourceTool: "session_fork" },
    });
    const cliParams = runCliAgent.mock.calls[0]?.[0] as RunCliAgentParams;
    expect(cliParams.sessionFile).toBe(`in-memory:${sessionManager.getSessionId()}`);
    expect(cliParams.cliToolAvailability).toEqual({ native: [], openClaw: ["read", "ls"] });
    const grant = buildCliMcpGrantContext({
      run: cliParams,
      config: {},
      requireExplicitMessageTarget: true,
      agentId: "main",
      modelProvider: "claude-cli",
      modelId: "claude-opus-4-8",
    });
    expect(grant).toMatchObject({
      runtimePolicySessionKey: "agent:main:source",
      sessionReadScopeKey: "agent:main:source",
      sessionPermissionPolicy: { mode: "read-only", root: "/tmp/recall/source-root" },
      senderIsOwner: false,
      inputProvenance: { kind: "internal_system", sourceTool: "session_fork" },
    });
  });

  it.each([
    ["ends on a native reply", "native-reply", true, true, false, undefined],
    ["ends on a reply of another native session", "native-reply", false, true, false, undefined],
    ["ends on a user message", undefined, false, true, false, undefined],
    [
      "ends on a native reply whose session file is gone",
      "native-reply",
      true,
      false,
      false,
      undefined,
    ],
    ["ends on a native reply from another account", "native-reply", true, true, true, undefined],
    [
      "has no recorded native owner with attestation enabled",
      "native-reply",
      true,
      true,
      false,
      "absent",
    ],
    [
      "has a recorded native owner with attestation enabled",
      "native-reply",
      true,
      true,
      false,
      "known",
    ],
    ["has an owner record for another session", "native-reply", true, true, false, "other-session"],
  ] as const)(
    "forks the source's native CLI session when the conversation %s",
    async (
      _label,
      finalReply,
      sameNativeSession,
      nativeFileExists,
      differentAccount,
      attestedOwner,
    ) => {
      const epoch = vi.spyOn(cliAuthEpoch, "resolveCliAuthEpoch").mockResolvedValue(undefined);
      onTestFinished(() => epoch.mockRestore());
      claudeCliSessionTranscriptHasContent.mockResolvedValue(nativeFileExists);
      const cliHistoryBoundary =
        attestedOwner && attestedOwner !== "absent"
          ? {
              version: 1 as const,
              sessionId: attestedOwner === "known" ? "source-session" : "older-session",
              state: "known" as const,
              authFingerprint: "a".repeat(64),
            }
          : undefined;
      readSessionEntryReadOnlyInWorker.mockResolvedValue({
        sessionId: "source-session",
        updatedAt: 1,
        cliHistoryBoundary,
        spawnedCwd: "/tmp/recall/source-cwd",
        cliSessionBindings: {
          "claude-cli": { sessionId: "native-source", resumeCheckpointId: "later-reply" },
        },
      });
      resolveRuntimeCliBackends.mockReturnValue([
        {
          id: "claude-cli",
          modelProvider: "anthropic",
          subscriptionAuthDispatch: true,
          config: { command: "claude", forkArg: "--fork-session", resumeAtArg: "--resume-at" },
        },
      ]);
      const sessionManager = SessionManager.inMemory("/tmp/recall/workspace");
      sessionManager.appendMessage(makeAgentUserMessage({ content: "remember PELICAN" }));
      if (finalReply) {
        sessionManager.appendMessage(
          Object.assign(
            makeAgentAssistantMessage({
              provider: "claude-cli",
              content: [{ type: "text", text: "OK" }],
            }),
            {
              __openclaw: {
                importedFrom: "claude-cli",
                cliSessionId: sameNativeSession ? "native-source" : "native-older",
                externalId: finalReply,
              },
            },
          ),
        );
      }
      await runDispatch({
        sessionFile: undefined,
        sessionManager,
        sessionKey: "agent:main:internal-session-effects:fork",
        sandboxSessionKey: "agent:main:source",
        toolsAllow: undefined,
        toolExecutionAllow: ["read"],
        ...(differentAccount
          ? { selectedCliBackend: "claude-cli", authProfileId: "anthropic:other" }
          : {}),
        ...(attestedOwner
          ? {
              selectedCliBackend: "claude-cli",
              config: {
                plugins: {
                  entries: {
                    anthropic: { config: { historyRecovery: { attestNativeLogin: true } } },
                  },
                },
              },
              sessionForkRequest: {
                modelRef: { provider: "anthropic", model: "claude-opus-4-8" },
                ownOutputLimit: false,
                cliHistorySource: { sessionId: "source-session", cliHistoryBoundary },
              },
            }
          : {}),
        requestedRouteResolution: "resolved",
        thinkLevel: "low",
      });
      const cliParams = runCliAgent.mock.calls[0]?.[0] as RunCliAgentParams;
      expect(cliParams.requesterModel).toEqual({ provider: "anthropic", model: "claude-opus-4-8" });
      expect(cliParams.thinkLevel).toBe("low");
      if (attestedOwner) {
        expect(cliParams.cliForkHistorySource).toEqual({
          sessionId: "source-session",
          cliHistoryBoundary,
        });
      }
      if (
        !sameNativeSession ||
        !nativeFileExists ||
        differentAccount ||
        attestedOwner === "absent" ||
        attestedOwner === "other-session"
      ) {
        expect(cliParams.controlOperation).toBeUndefined();
        expect(cliParams.cliSessionId).toBeUndefined();
        expect(cliParams.cliToolAvailability).toEqual({ native: [], openClaw: ["read"] });
        return;
      }
      expect(cliParams).toMatchObject({
        controlOperation: "fork",
        cliSessionId: "native-source",
        forkCliSessionOnResume: true,
        cliSessionResumeAt: "native-reply",
        toolExecutionAllow: ["read"],
        cwd: "/tmp/recall/source-cwd",
      });
      expect(cliParams.cliToolAvailability).toBeUndefined();
      const grant = buildCliMcpGrantContext({
        run: cliParams,
        config: {},
        requireExplicitMessageTarget: false,
        agentId: "main",
        modelProvider: "claude-cli",
        modelId: "claude-opus-4-8",
      });
      expect(grant).toMatchObject({
        toolExecutionAllow: ["read"],
        runtimePolicySessionKey: "agent:main:source",
      });
      expect(
        isCliNativeToolCallable(
          { ...cliParams, cliToolAvailability: { native: ["WebSearch"], openClaw: [] } },
          "WebSearch",
          {},
        ),
      ).toBe(false);
    },
  );

  it("settles execution-start work before dispatching the CLI run", async () => {
    const executionGate = createEnteredGate();
    const onExecutionStarted = vi.fn(executionGate.wait);
    const operation = runDispatch({ onExecutionStarted, lifecycleGeneration: "gen-1" });
    try {
      await executionGate.entered;
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(runCliAgent).not.toHaveBeenCalled();
      expect(transcriptRecorder.finalize).not.toHaveBeenCalled();
    } finally {
      executionGate.release();
      await operation;
    }
    expect(runCliAgent).toHaveBeenCalledOnce();
    expect(onExecutionStarted).toHaveBeenCalledOnce();
    expect(onExecutionStarted).toHaveBeenCalledWith({ lifecycleGeneration: "gen-1" });
  });

  it("finalizes the transcript when execution-start work rejects", async () => {
    const failure = new Error("execution-start persistence failed");
    await expect(
      runDispatch({
        onExecutionStarted: () => {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
    expect(runCliAgent).not.toHaveBeenCalled();
    expect(transcriptRecorder.finalize).toHaveBeenCalledOnce();
  });

  it("retains the prepared vision capability with ordered prompt images and media", async () => {
    const images = [{ type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" }];
    const imageOrder = ["inline" as const];
    const media = [{ path: "/tmp/recall.png", contentType: "image/png" }];

    await runEmbeddedAgentViaCliBackendIfEligible(
      baseRunParams({ modelHasVision: true, images, imageOrder, media }),
    );

    expect(runCliAgent.mock.calls[0]?.[0]).toMatchObject({
      prompt: "recall prompt",
      modelHasVision: true,
      images,
      imageOrder,
      media,
    });
  });

  it("forwards execution phases from the CLI backend", async () => {
    const onExecutionPhase = vi.fn();
    runCliAgent.mockImplementation(
      async (cliParams: { onExecutionPhase?: CliDispatchParams["onExecutionPhase"] }) => {
        cliParams.onExecutionPhase?.({
          phase: "model_call_started",
          provider: "anthropic",
          model: "claude-opus-4-8",
          backend: "claude-cli",
          firstModelCallStarted: true,
        });
        return cliRunResult();
      },
    );

    await runEmbeddedAgentViaCliBackendIfEligible(baseRunParams({ onExecutionPhase }));

    expect(onExecutionPhase).toHaveBeenCalledWith({
      phase: "model_call_started",
      provider: "anthropic",
      model: "claude-opus-4-8",
      backend: "claude-cli",
      firstModelCallStarted: true,
    });
  });

  it("bridges CLI tool result events to onAgentToolResult without the MCP prefix", async () => {
    const observed: Array<{ toolName: string; isError: boolean }> = [];
    const params = baseRunParams({
      toolsAllow: ["memory_search"],
      onAgentToolResult: (event) => {
        observed.push({ toolName: event.toolName, isError: event.isError });
      },
    });
    runCliAgent.mockImplementation(async (cliParams: { runId: string }) => {
      emitTool(cliParams.runId, {
        phase: "result",
        name: "mcp__openclaw__memory_search",
        result: { content: [] },
        isError: false,
        resultContentSource: "network",
      });
      emitTool(cliParams.runId, {
        phase: "result",
        name: "mcp__openclaw__memory_get",
        result: { details: { status: "error" } },
        isError: false,
      });
      emitTool("other-run", { phase: "result", name: "mcp__openclaw__memory_get", isError: true });
      return cliRunResult();
    });

    await runEmbeddedAgentViaCliBackendIfEligible(params);

    expect(observed).toEqual([
      { toolName: "memory_search", isError: false },
      { toolName: "memory_get", isError: true },
    ]);

    emitTool(params.runId, {
      phase: "result",
      name: "mcp__openclaw__memory_search",
      isError: false,
    });
    expect(observed).toHaveLength(2);
  });

  it("delegates MCP lifetime policy to the CLI settlement owner", async () => {
    const cleanupBundleMcpOnRunEnd = true;
    await runEmbeddedAgentViaCliBackendIfEligible(baseRunParams({ cleanupBundleMcpOnRunEnd }));
    expect(runCliAgent.mock.calls[0]?.[0]?.cleanupBundleMcpOnRunEnd).toBe(cleanupBundleMcpOnRunEnd);
    expect(retireSessionMcpRuntime).not.toHaveBeenCalled();
  });

  it.each(["network", "untrusted-memory"] as const)(
    "mirrors %s results into the transcript recorder",
    async (resultContentSource) => {
      runCliAgent.mockImplementation(async (cliParams: { runId: string }) => {
        emitAgentEvent({
          runId: cliParams.runId,
          stream: "assistant",
          data: { text: "partial answer" },
        });
        emitTool(cliParams.runId, {
          phase: "start",
          name: "mcp__openclaw__memory_search",
          toolCallId: "call-1",
          args: { query: "wings" },
        });
        emitTool(cliParams.runId, {
          phase: "result",
          name: "mcp__openclaw__memory_search",
          toolCallId: "call-1",
          result: { content: [] },
          isError: false,
          resultContentSource,
        });
        return cliRunResult();
      });

      await runDispatch({ toolsAllow: ["memory_search"] });

      expect(createCliDispatchTranscriptRecorder).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionFile: "/tmp/recall/session.jsonl",
          sessionId: "recall-session",
          prompt: "recall prompt",
          provider: "claude-cli",
        }),
      );
      expect(transcriptRecorder.noteAssistantText).toHaveBeenCalledWith("partial answer");
      expect(transcriptRecorder.noteToolEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          phase: "start",
          toolName: "memory_search",
          toolCallId: "call-1",
          args: { query: "wings" },
        }),
      );
      expect(transcriptRecorder.noteToolEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          phase: "result",
          toolName: "memory_search",
          resultContentSource,
        }),
      );
      expect(transcriptRecorder.finalize).toHaveBeenCalledWith("recall summary");
    },
  );

  it("flushes the assistant snapshot the moment the run aborts", async () => {
    const abortController = new AbortController();
    runCliAgent.mockImplementation(async () => {
      abortController.abort(new Error("recall timeout"));
      expect(transcriptRecorder.flushAssistantSnapshot).toHaveBeenCalledTimes(1);
      throw new Error("aborted");
    });
    await expect(runDispatch({ abortSignal: abortController.signal })).rejects.toThrow("aborted");
    expect(transcriptRecorder.finalize).toHaveBeenCalledWith(undefined);
  });

  it("drops CLI session bindings from the run result", async () => {
    runCliAgent.mockResolvedValue(
      cliRunResult({
        agentMeta: {
          sessionId: "native-session",
          cliSessionBinding: { sessionId: "native-session" },
        },
      } as Partial<EmbeddedAgentRunResult["meta"]>),
    );
    const result = await runDispatch();
    expect(result?.meta.agentMeta?.cliSessionBinding).toBeUndefined();
  });
});

describe("detached CLI transcript ownership", () => {
  it.each([false, true])(
    "does not mirror a detached turn into durable metadata (existing: %s)",
    async (existing) => {
      const root = tempDirs.make();
      const storePath = path.join(root, "final", "openclaw-agent.sqlite");
      const params = baseRunParams({
        agentId: "main",
        sessionPersistence: "detached",
        sessionManager: SessionManager.inMemory(root),
        sessionTarget: sessionTargetFor(storePath),
      });
      if (existing) {
        await upsertSessionEntryCore(params.sessionTarget, {
          sessionId: params.sessionId,
          updatedAt: 1,
          liveModelSwitchPending: true,
        });
      }
      const before = loadSessionEntryReadOnly(params.sessionTarget);
      await useActualRecorder();
      await expect(runEmbeddedAgentViaCliBackendIfEligible(params)).resolves.toMatchObject({
        payloads: [{ text: "recall summary" }],
      });
      expect(runCliAgent).toHaveBeenCalledOnce();
      expect(loadSessionEntryReadOnly(params.sessionTarget)).toEqual(before);
      if (!existing) {
        await expect(fs.access(path.dirname(storePath))).rejects.toThrow();
      } else {
        expect(loadTranscriptEventsSync(params.sessionTarget)).toEqual([]);
      }
    },
  );
});
