import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import { CLI_FORK_HISTORY_REFUSAL } from "./cli-runner/history-boundary.js";
import { getRegisteredAgentHarness, registerAgentHarness } from "./harness/registry.js";
import type { AgentHarnessSideQuestionParamsV2 } from "./harness/types.js";

const sessionKey = "agent:main:dashboard:btw-in-progress";
const inProgressPrompt = "Run the migration and report the row count.";

const activePrompt = vi.hoisted(() => vi.fn<(key: string) => string | undefined>());
const forkLatestTurn = vi.hoisted(() => vi.fn());
const selectHarness = vi.hoisted(() => vi.fn(() => ({ id: "embedded", label: "Embedded" })));
const nativeOwnership = vi.hoisted(() => ({
  current: undefined as { modelRef: { provider: string; model: string } } | undefined,
}));
const cliExecutionProvider = vi.hoisted(() =>
  vi.fn<
    (
      params: Parameters<
        typeof import("./model-runtime-aliases.js").resolveCliRuntimeExecutionProvider
      >[0],
    ) => string | undefined
  >(() => undefined),
);
const cliBackends = vi.hoisted(() =>
  vi.fn<
    () => {
      id: string;
      modelProvider?: string;
      subscriptionAuthDispatch?: boolean;
      config?: { command: string };
    }[]
  >(() => []),
);
const sideAuthStore = vi.hoisted(() => ({
  version: 1,
  profiles: {} as Record<string, { provider: string; type: "api_key"; key: string }>,
}));
const sessionAuthSelection = vi.hoisted(() =>
  vi.fn<() => Promise<{ profileId: string; source: "auto" | "user" } | undefined>>(
    async () => undefined,
  ),
);

vi.mock("./model-runtime-aliases.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./model-runtime-aliases.js")>()),
  resolveCliRuntimeExecutionProvider: cliExecutionProvider,
}));
vi.mock("../plugins/cli-backends.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/cli-backends.runtime.js")>()),
  resolveRuntimeCliBackends: cliBackends,
}));
vi.mock("./auth-profiles/store-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles/store-runtime.js")>()),
  ensureAuthProfileStoreAsync: async () => sideAuthStore,
}));
vi.mock("./auth-profiles/session-override.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles/session-override.js")>()),
  resolveSessionAuthSelection: sessionAuthSelection,
}));

vi.mock("./embedded-agent-runner/runs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./embedded-agent-runner/runs.js")>()),
  getActiveEmbeddedRunPrompt: activePrompt,
}));
vi.mock("./session-fork-run.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-fork-run.js")>()),
  forkSessionLatestTurn: forkLatestTurn,
}));
vi.mock("./harness/runtime-plugin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./harness/runtime-plugin.js")>()),
  ensureSelectedAgentHarnessPlugin: async () => {},
}));
vi.mock("./harness/selection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./harness/selection.js")>()),
  selectAgentHarness: selectHarness,
  selectAgentHarnessForPreparedModelProviders: selectHarness,
}));
vi.mock("./session-side-fork-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-side-fork-runtime.js")>()),
  withSideForkPreparedRuntime: async (
    input: { config: OpenClawConfig; agentId: string; agentDir?: string; workspaceDir: string },
    run: (snapshot: unknown) => Promise<unknown>,
  ) =>
    await run({
      config: input.config,
      agentId: input.agentId,
      agentDir: input.agentDir,
      workspaceDir: input.workspaceDir,
      pluginRegistry: {},
    }),
  resolveRuntimeModel: async () => ({
    model: { provider: "fixture", id: "model", api: "openai-completions", baseUrl: "" },
    authProfileId: "fixture:primary",
    authProfileIdSource: "auto",
    runtimeAuthPreparation: { attempts: [] },
    authProfileStore: { version: 1, profiles: {} },
    ...(nativeOwnership.current ? { nativeOwnership: nativeOwnership.current } : {}),
  }),
  prepareSideForkHarnessToolPolicies: async () => ({}),
  resolveSideForkPreparedRuntimeAuth: async ({ model }: { model: unknown }) => ({
    plan: {},
    model,
  }),
  recordSideForkUsage: async () => {},
}));

const { createTestOperatorAuthority } = await import("./admitted-run-context.test-support.js");
const { runSessionSideFork, SideQuestionUnavailableError } = await import("./session-side-fork.js");
const { SessionForkNoContextError } = await import("./session-fork-run.js");

const sideQuestion = (
  cfg: OpenClawConfig = {},
  overrides: Pick<
    Parameters<typeof runSessionSideFork>[0],
    "operatorAuthority" | "assertCurrent" | "sideForkHistory"
  > &
    Partial<
      Pick<
        Parameters<typeof runSessionSideFork>[0],
        | "owner"
        | "prompt"
        | "optionalTools"
        | "provider"
        | "model"
        | "sessionEntry"
        | "explicitModel"
      >
    > = {},
) =>
  runSessionSideFork({
    owner: "btw",
    prompt: { sideQuestion: "what is it doing?" },
    tools: [],
    cfg,
    agentId: "main",
    agentDir: "/tmp/btw-in-progress/agent",
    provider: "fixture",
    model: "model",
    question: "what is it doing?",
    sessionEntry: { sessionId: "btw-in-progress", updatedAt: 1 },
    sessionKey,
    storePath: "/tmp/btw-in-progress/sessions.json",
    isNewSession: false,
    resolvedThinkLevel: "off",
    resolvedReasoningLevel: "off",
    ...overrides,
  });

describe("runSessionSideFork", () => {
  it("releases the operator hold when side question admission fails", async () => {
    const release = vi.fn();
    const retain = vi.fn(() => release);
    const expired = new Error("Source ended before admission");
    const runSideQuestion = vi.fn(async () => ({ text: "unexpected" }));
    const harness = { id: "fixture", label: "Fixture", runSideQuestion };
    selectHarness.mockReturnValueOnce(harness).mockReturnValueOnce(harness);
    try {
      await expect(
        sideQuestion(
          {},
          {
            operatorAuthority: createTestOperatorAuthority({
              profileId: "reviewer",
              scopes: [],
              retain,
            }),
            assertCurrent() {
              throw expired;
            },
          },
        ),
      ).rejects.toThrow(expired);
      expect(runSideQuestion).not.toHaveBeenCalled();
      expect(retain).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
    } finally {
      selectHarness.mockReset();
    }
  });

  it.each([
    [true, "deny"],
    [undefined, undefined],
  ] as const)(
    "denies a runtime's own tools for a side question in a private session (%s)",
    async (privateSession, toolCalls) => {
      const runSideQuestion = vi.fn(async (_params: AgentHarnessSideQuestionParamsV2) => ({
        text: "Answer.",
      }));
      setActivePluginRegistry(createEmptyPluginRegistry());
      onTestFinished(resetPluginRuntimeStateForTest);
      registerAgentHarness({
        id: "fixture",
        label: "Fixture",
        supports: () => ({ supported: true }),
        runAttempt: vi.fn(),
        runSideQuestion,
      });
      const { harness } = expectDefined(getRegisteredAgentHarness("fixture"), "fixture harness");
      selectHarness.mockReturnValueOnce(harness).mockReturnValueOnce(harness);
      try {
        await sideQuestion(
          {},
          {
            optionalTools: ["read"],
            sessionEntry: { sessionId: "btw-in-progress", updatedAt: 1, privateSession },
          },
        );
        expect(runSideQuestion).toHaveBeenCalledOnce();
        expect(runSideQuestion.mock.calls[0]?.[0].toolCalls).toBe(toolCalls);
      } finally {
        selectHarness.mockReset();
      }
    },
  );

  it("reads the running turn's prompt by session key and appends it after the question frame", async () => {
    activePrompt.mockImplementation((key) => (key === sessionKey ? inProgressPrompt : undefined));
    forkLatestTurn.mockResolvedValue({ status: "settled", value: { text: "It is migrating." } });

    await expect(sideQuestion()).resolves.toEqual({ text: "It is migrating." });

    expect(activePrompt).toHaveBeenCalledWith(sessionKey);
    expect(forkLatestTurn.mock.lastCall?.[0]?.sideForkHistory).toBe("full");
    const prompt: string = forkLatestTurn.mock.calls[0]?.[0]?.prompt;
    expect(prompt).toContain(`<in_progress_request>\n${inProgressPrompt}\n</in_progress_request>`);
    expect(prompt.indexOf("<in_progress_request>")).toBeLessThan(
      prompt.indexOf("what is it doing?"),
    );
  });

  it.each([undefined, "recent"] as const)(
    "passes the plugin fork history option %s through unchanged",
    async (sideForkHistory) => {
      forkLatestTurn.mockResolvedValueOnce({ status: "settled", value: { text: "Review." } });
      await sideQuestion(
        {},
        { owner: "plugin:reviewer", prompt: "Review the work.", sideForkHistory },
      );
      expect(forkLatestTurn.mock.lastCall?.[0]?.sideForkHistory).toBe(sideForkHistory);
    },
  );

  it("forks with the auth selection the runtime resolved, not the raw session override", async () => {
    activePrompt.mockReturnValue(undefined);
    forkLatestTurn.mockResolvedValue({ status: "settled", value: { text: "ok" } });

    await sideQuestion();

    expect(forkLatestTurn.mock.lastCall?.[0]?.currentModel).toEqual({
      provider: "fixture",
      model: "model",
      auth: { profileId: "fixture:primary", source: "auto" },
    });
  });

  it("keeps a read-only side question read-only in the embedded fork", async () => {
    forkLatestTurn.mockResolvedValueOnce({ status: "settled", value: { text: "Answer." } });

    await runSessionSideFork({
      owner: "side-chat",
      prompt: { sideQuestion: "what is it doing?" },
      tools: [],
      optionalTools: ["read"],
      readOnly: true,
      cfg: {},
      agentId: "main",
      agentDir: "/tmp/btw-in-progress/agent",
      provider: "fixture",
      model: "model",
      question: "what is it doing?",
      sessionEntry: { sessionId: "btw-in-progress", updatedAt: 1 },
      sessionKey,
      storePath: "/tmp/btw-in-progress/sessions.json",
      isNewSession: false,
      resolvedThinkLevel: "off",
      resolvedReasoningLevel: "off",
    });

    expect(forkLatestTurn.mock.lastCall?.[0]).toMatchObject({ readOnly: true });
  });

  it("refuses a picked model when the session's runtime keeps its own model", async () => {
    nativeOwnership.current = { modelRef: { provider: "codex", model: "native-model" } };
    const forksBefore = forkLatestTurn.mock.calls.length;
    try {
      const refused = await runSessionSideFork({
        owner: "side-chat",
        prompt: { sideQuestion: "what is it doing?" },
        tools: [],
        explicitModel: true,
        cfg: {},
        agentId: "main",
        agentDir: "/tmp/btw-in-progress/agent",
        provider: "fixture",
        model: "model",
        question: "what is it doing?",
        sessionEntry: { sessionId: "btw-in-progress", updatedAt: 1 },
        sessionKey,
        storePath: "/tmp/btw-in-progress/sessions.json",
        isNewSession: false,
        resolvedThinkLevel: "off",
        resolvedReasoningLevel: "off",
      }).catch((error: unknown) => error);

      expect(refused).toBeInstanceOf(SideQuestionUnavailableError);
      expect(refused).toMatchObject({ reason: "runtime-unsupported" });
      expect(forkLatestTurn.mock.calls.length).toBe(forksBefore);
    } finally {
      nativeOwnership.current = undefined;
    }
  });

  it("tells the user to ask again when the fork answers with no text", async () => {
    activePrompt.mockReturnValue(undefined);
    forkLatestTurn.mockImplementation(async (request) => ({
      status: "settled",
      value: await request.onSettled({ ok: true, text: "  " }, undefined),
    }));

    const failure = sideQuestion().catch((error: unknown) => error);
    await expect(failure).resolves.toBeInstanceOf(SideQuestionUnavailableError);
    await expect(failure).resolves.toMatchObject({
      message: "The side question produced no answer. Try asking again.",
    });
  });
  it("explains an account refusal only for side questions", async () => {
    const error = new Error(CLI_FORK_HISTORY_REFUSAL);
    forkLatestTurn.mockRejectedValue(error);
    await expect(sideQuestion()).rejects.toMatchObject({
      cause: error,
      userMessage: expect.stringContaining("Start a new chat"),
    });
    await expect(
      sideQuestion({}, { owner: "plugin:reviewer", prompt: "Review the work." }),
    ).rejects.toBe(error);
  });
  it("decides CLI eligibility with the session's selected auth profile", async () => {
    activePrompt.mockReturnValue(undefined);
    forkLatestTurn.mockResolvedValue({ status: "settled", value: { text: "ok" } });
    cliBackends.mockReturnValue([{ id: "fixture-cli" }]);
    cliExecutionProvider.mockImplementation(({ authProfileId }) =>
      authProfileId === "fixture:direct" ? undefined : "fixture-cli",
    );
    try {
      sessionAuthSelection.mockResolvedValue({ profileId: "fixture:direct", source: "user" });
      await expect(sideQuestion()).resolves.toEqual({ text: "ok" });

      sessionAuthSelection.mockResolvedValue({ profileId: "fixture-cli:sub", source: "user" });
      const failure = sideQuestion().catch((error: unknown) => error);
      await expect(failure).resolves.toBeInstanceOf(SideQuestionUnavailableError);
      await expect(failure).resolves.toMatchObject({
        message: expect.stringContaining("fixture-cli CLI backend"),
      });
    } finally {
      cliBackends.mockReturnValue([]);
      cliExecutionProvider.mockReturnValue(undefined);
      sessionAuthSelection.mockResolvedValue(undefined);
    }
  });

  it.each([
    { runtime: "config", account: "auto", expectedBackend: "claude-cli" },
    { runtime: "session", account: "auto", expectedBackend: "claude-cli" },
    { runtime: "session", account: "none", expectedBackend: "claude-cli" },
    { runtime: "direct", account: "user", expectedBackend: undefined },
    { runtime: "explicit-other", account: "auto", expectedBackend: undefined },
    { runtime: "explicit-same", account: "auto", expectedBackend: "claude-cli" },
  ] as const)(
    "keeps the selected route for $runtime runtime with $account account selection",
    async ({ runtime, account, expectedBackend }) => {
      const actual = await vi.importActual<typeof import("./model-runtime-aliases.js")>(
        "./model-runtime-aliases.js",
      );
      cliExecutionProvider.mockImplementation(actual.resolveCliRuntimeExecutionProvider);
      cliBackends.mockReturnValue([
        {
          id: "claude-cli",
          modelProvider: "anthropic",
          subscriptionAuthDispatch: true,
          config: { command: "claude" },
        },
      ]);
      sessionAuthSelection.mockResolvedValue(
        account === "none" ? undefined : { profileId: "anthropic:api", source: account },
      );
      forkLatestTurn.mockClear();
      forkLatestTurn.mockResolvedValue({ status: "settled", value: { text: "answer" } });
      const cfg: OpenClawConfig = {
        agents: {
          defaults: {
            models: {
              "anthropic/claude-opus-5-6": {
                agentRuntime: { id: runtime === "explicit-same" ? "openclaw" : "claude-cli" },
              },
              "anthropic/claude-sonnet-5-5": { agentRuntime: { id: "openclaw" } },
            },
          },
        },
      };
      if (runtime === "session") {
        cfg.agents = {};
      }
      try {
        await expect(
          sideQuestion(cfg, {
            provider: "anthropic",
            model: runtime === "explicit-other" ? "claude-sonnet-5-5" : "claude-opus-5-6",
            explicitModel:
              runtime === "explicit-other" || runtime === "explicit-same" ? true : undefined,
            sessionEntry: {
              sessionId: "fixture-session",
              updatedAt: 1,
              providerOverride: "anthropic",
              modelOverride: "claude-opus-5-6",
              ...(runtime === "config"
                ? {}
                : { agentRuntimeOverride: runtime === "direct" ? "openclaw" : "claude-cli" }),
            },
          }),
        ).resolves.toEqual({ text: "answer" });
        const selected = forkLatestTurn.mock.calls[0]?.[0].currentModel;
        expect(selected.cliBackend).toBe(expectedBackend);
        if (expectedBackend) {
          expect(selected.auth).toEqual({
            profileId: account === "none" ? undefined : "anthropic:api",
            source: account === "none" ? undefined : account,
          });
        }
      } finally {
        cliBackends.mockReturnValue([]);
        cliExecutionProvider.mockReturnValue(undefined);
        sessionAuthSelection.mockResolvedValue(undefined);
      }
    },
  );

  it.each([
    { source: "auto", provider: "openai", expected: undefined },
    { source: "user", provider: "openai", expected: undefined },
    { source: "user", provider: "anthropic", expected: "source:account" },
    { source: "user", provider: undefined, expected: "source:account" },
  ] as const)(
    "filters only the side question’s incompatible $source pin for $provider",
    async ({ source, provider, expected }) => {
      const entry = {
        sessionId: "source-session",
        updatedAt: 1,
        authProfileOverride: "source:account",
        authProfileOverrideSource: source,
        agentRuntimeOverride: "claude-cli",
      };
      const before = structuredClone(entry);
      sideAuthStore.profiles = provider
        ? { "source:account": { provider, type: "api_key", key: "synthetic" } }
        : {};
      sessionAuthSelection.mockResolvedValue({ profileId: "source:account", source });
      cliBackends.mockReturnValue([{ id: "claude-cli", subscriptionAuthDispatch: true }]);
      forkLatestTurn.mockResolvedValue({ status: "settled", value: { text: "answer" } });
      try {
        await expect(
          sideQuestion({}, { provider: "anthropic", sessionEntry: entry }),
        ).resolves.toEqual({ text: "answer" });
        expect(forkLatestTurn.mock.lastCall?.[0].currentModel).toMatchObject({
          cliBackend: "claude-cli",
          auth: { profileId: expected, source: expected ? source : undefined },
        });
        expect(entry).toEqual(before);
      } finally {
        sideAuthStore.profiles = {};
        sessionAuthSelection.mockResolvedValue(undefined);
        cliBackends.mockReturnValue([]);
      }
    },
  );

  it("uses the run-entry CLI alias when the provider is also registered directly", async () => {
    activePrompt.mockReturnValue(undefined);
    forkLatestTurn.mockResolvedValue({ status: "settled", value: { text: "ok" } });
    cliBackends.mockReturnValue([
      { id: "fixture-cli", subscriptionAuthDispatch: true },
      { id: "fixture", subscriptionAuthDispatch: true },
    ]);
    cliExecutionProvider.mockReturnValue("fixture-cli");
    try {
      await expect(sideQuestion()).resolves.toEqual({ text: "ok" });
      expect(forkLatestTurn.mock.lastCall?.[0].currentModel.cliBackend).toBe("fixture-cli");
    } finally {
      cliBackends.mockReturnValue([]);
      cliExecutionProvider.mockReturnValue(undefined);
    }
  });

  it("tells the user to wait for the first saved message when the chat has nothing saved", async () => {
    activePrompt.mockReturnValue(undefined);
    forkLatestTurn.mockRejectedValue(new SessionForkNoContextError("No active session context."));

    const failure = sideQuestion().catch((error: unknown) => error);
    await expect(failure).resolves.toBeInstanceOf(SideQuestionUnavailableError);
    await expect(failure).resolves.toMatchObject({
      message: expect.stringContaining("Wait until your first message is saved"),
    });
  });
});
