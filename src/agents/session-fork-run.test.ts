import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { setReplyPayloadMetadata } from "../auto-reply/reply-payload.js";
import * as conversationRegistry from "../config/sessions/conversation-registry.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import type { SessionSourceAssertion } from "../config/sessions/session-source-authority.js";
import * as contextReader from "../config/sessions/session-transcript-read-worker-runtime.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { buildCatalogModel } from "../plugin-sdk/provider-catalog.test-support.js";
import * as cliBackends from "../plugins/cli-backends.runtime.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import { recordSessionParticipantBestEffort } from "../sessions/session-participant-recording.js";
import { closeOpenClawAgentDatabasesForTest } from "../state/openclaw-agent-db.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { readRunExecutionGrant } from "./admitted-run-context.js";
import { createTestOperatorAuthority } from "./admitted-run-context.test-support.js";
import { modelConfig } from "./context-config.test-support.js";
import { listSessionForkTools } from "./embedded-agent-runner/session-fork-request.js";
import { buildSystemPromptRouteKey } from "./embedded-agent-runner/session-prompt-state.js";
import * as embeddedAgent from "./embedded-agent.js";
import { registerAgentHarness } from "./harness/registry.js";
import { assertSessionForkRunSucceeded } from "./session-fork-result.js";
import { forkSessionLatestTurn, prepareSessionFork, runSessionFork } from "./session-fork-run.js";
import { prepareSessionForkContext } from "./sessions/session-fork-context.js";
import { withSessionState } from "./sessions/session-manager-fixtures.test-support.js";
import { SessionManager } from "./sessions/session-manager.js";
import { makeAgentAssistantMessage } from "./test-helpers/agent-message-fixtures.js";
import { createMcpStubTool, createStubTool } from "./test-helpers/agent-tool-stubs.js";

let state: OpenClawTestState;
const model = { provider: "openai", model: "gpt-test" };
const tools = ["skill_workshop"];

beforeEach(async () => {
  state = await createOpenClawTestState({ layout: "state-only" });
});
afterEach(async () => {
  closeOpenClawAgentDatabasesForTest();
  await state.cleanup();
});

async function groupSession() {
  const source = {
    agentId: "main",
    sessionId: "group-session",
    sessionKey: "agent:main:whatsapp:group:team",
    storePath: path.join(state.root, "sessions.json"),
  };
  await upsertSessionEntryCore(source, {
    sessionId: source.sessionId,
    updatedAt: 1,
  });
  return source;
}

const groupTools = (deny: string[]): OpenClawConfig => ({
  channels: { whatsapp: { groups: { team: { tools: { deny } } } } },
});

it("admits a fork only when the source group's policy exposes every fork tool", async () => {
  const source = await groupSession();
  const fork = (config: OpenClawConfig) =>
    prepareSessionFork({ config, source, tools, model, workspaceDir: state.workspaceDir });

  await expect(fork(groupTools(["exec"]))).resolves.toEqual({
    workspaceDir: state.workspaceDir,
    tools,
  });
  await expect(fork(groupTools(["skill_workshop"]))).resolves.toBeUndefined();
});

it("adds only the optional tools the source policy allows", async () => {
  const source = await groupSession();

  await expect(
    prepareSessionFork({
      config: groupTools(["read"]),
      source,
      tools: [],
      optionalTools: ["read", "ls"],
      model,
      workspaceDir: state.workspaceDir,
    }),
  ).resolves.toEqual({ workspaceDir: state.workspaceDir, tools: ["ls"], optionalTools: ["ls"] });
});

it("applies wildcard sender restrictions although a fork has no sender", async () => {
  const source = await groupSession();
  const config: OpenClawConfig = {
    tools: { toolsBySender: { "*": { deny: ["skill_workshop"] } } },
  };

  await expect(
    prepareSessionFork({ config, source, tools, model, workspaceDir: state.workspaceDir }),
  ).resolves.toBeUndefined();
});

it("refuses a model only a plugin agent runtime serves, and keeps provider models", async () => {
  const source = await groupSession();
  setActivePluginRegistry(createEmptyPluginRegistry());
  onTestFinished(resetPluginRuntimeStateForTest);
  registerAgentHarness({
    id: "acp-antigravity",
    label: "Antigravity",
    supports: ({ provider }) =>
      provider === "acp-antigravity" ? { supported: true, priority: 100 } : { supported: false },
    runAttempt: vi.fn(),
  });
  const fork = (forkModel: { provider: string; model: string }, config: OpenClawConfig = {}) =>
    prepareSessionFork({
      config,
      source,
      tools,
      model: forkModel,
      workspaceDir: state.workspaceDir,
    });

  const chat = { provider: "acp-antigravity", model: "gemini-4-neon" };
  const runtimeOnly = "acp-antigravity/gemini-4-neon runs only in the Antigravity agent runtime";
  await expect(fork(chat)).rejects.toThrow(runtimeOnly);
  const configured = (baseUrl: string) => ({
    models: { providers: { [chat.provider]: { baseUrl, models: [] } } },
  });
  await expect(fork(chat, configured(""))).rejects.toThrow(runtimeOnly);
  await expect(fork(chat, configured("http://127.0.0.1:1"))).resolves.toEqual({
    workspaceDir: state.workspaceDir,
    tools,
  });
  await expect(fork(model)).resolves.toEqual({ workspaceDir: state.workspaceDir, tools });
});

it("forks on the caller's current model with the session's selected auth profile", async () => {
  await withSessionState("current-model-fork", async ({ scope }) => {
    const entry = {
      sessionId: scope.sessionId,
      updatedAt: 1,
      providerOverride: "openai",
      modelOverride: "gpt-stored",
      authProfileOverride: "openai:work",
    };
    await upsertSessionEntryCore(scope, entry);
    const manager = SessionManager.open(scope);
    await manager.appendMessageAsync({ role: "user", content: "hello", timestamp: 100 });
    await manager.appendMessageAsync({
      role: "assistant",
      content: [{ type: "text", text: "ok" }],
      api: "openai-responses",
      provider: "openai",
      model: "gpt-turn",
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: 200,
    });
    const spy = vi.spyOn(embeddedAgent, "runEmbeddedAgent").mockResolvedValue({
      payloads: [{ text: "answer" }],
      meta: {
        durationMs: 1,
        agentMeta: { sessionId: "fork", provider: "openai", model: "gpt-channel" },
      },
    });
    onTestFinished(() => spy.mockRestore());
    const fork = (runId: string, auth?: { profileId?: string; source?: "auto" | "user" }) =>
      forkSessionLatestTurn({
        cfg: {},
        agentId: scope.agentId,
        owner: "btw",
        session: {
          key: scope.sessionKey,
          storePath: scope.storePath,
          sessionId: scope.sessionId,
          entry,
        },
        prompt: "what changed?",
        tools: [],
        currentModel: { provider: "openai", model: "gpt-channel", ...(auth ? { auth } : {}) },
        operatorAuthority: undefined,
        runId,
        timeoutMs: 30_000,
        abortSignal: new AbortController().signal,
        assertCurrent: () => {},
        run: (work) => work(),
        onSettled: (outcome) => outcome,
      });
    expect((await fork("current-model-fork-run")).status).toBe("settled");
    expect(spy.mock.calls[0]?.[0]).toMatchObject({
      provider: "openai",
      model: "gpt-channel",
      authProfileId: "openai:work",
    });

    await fork("resolved-auth-fork-run", { profileId: "openai:primary", source: "auto" });
    expect(spy.mock.calls[1]?.[0]).toMatchObject({
      authProfileId: "openai:primary",
      authProfileIdSource: "auto",
    });
    await fork("resolved-no-auth-fork-run", {});
    expect(spy.mock.calls[2]?.[0]?.authProfileId).toBeUndefined();
  });
});

describe("model ref a session fork takes its settings from", () => {
  const sonnet = "claude-sonnet-5-5";
  it.each([
    { name: "a chat's own ref", chat: "anthropic", turn: "claude-cli", expected: "anthropic" },
    { name: "a legacy chat's ref", chat: "claude-cli", turn: "claude-cli", expected: "claude-cli" },
    {
      name: "unset for a selected ref",
      chat: "claude-cli",
      turn: "claude-cli",
      select: "anthropic",
      expected: undefined,
    },
    {
      name: "unset for a selected legacy ref",
      chat: "anthropic",
      turn: "claude-cli",
      select: "claude-cli",
      expected: undefined,
    },
    {
      name: "unset for a turn from before a switch to another model",
      chat: "claude-cli",
      chatModel: "claude-opus-5-5",
      turn: "claude-cli",
      expected: undefined,
    },
    {
      name: "unset for a turn from before a switch to the same model elsewhere",
      chat: "proxy",
      turn: "claude-cli",
      expected: undefined,
    },
    {
      name: "unset for another provider's turn after a switch to the CLI",
      chat: "anthropic",
      turn: "proxy",
      expected: undefined,
    },
  ])("is $name", async ({ chat, chatModel, turn, select, expected }) => {
    onTestFinished(() => void vi.restoreAllMocks());
    vi.spyOn(cliBackends, "resolveRuntimeCliBackends").mockReturnValue([
      {
        id: "claude-cli",
        modelProvider: "anthropic",
        pluginId: "anthropic",
        subscriptionAuthDispatch: true,
        config: { command: "claude" },
      },
    ]);
    const run = vi.spyOn(embeddedAgent, "runEmbeddedAgent").mockResolvedValue({
      payloads: [{ text: "answer" }],
      meta: { durationMs: 1, agentMeta: { sessionId: "fork", provider: turn, model: sonnet } },
    });
    await withSessionState("fork-model-ref", async ({ scope }) => {
      const entry = {
        sessionId: scope.sessionId,
        updatedAt: 1,
        providerOverride: chat,
        modelOverride: chatModel ?? sonnet,
      };
      await upsertSessionEntryCore(scope, entry);
      const manager = SessionManager.open(scope);
      await manager.appendMessageAsync({ role: "user", content: "hello", timestamp: 100 });
      await manager.appendMessageAsync(
        makeAgentAssistantMessage({
          provider: turn,
          model: sonnet,
          content: [{ type: "text", text: "ok" }],
        }),
      );
      await forkSessionLatestTurn({
        cfg: {
          models: {
            providers: {
              proxy: { baseUrl: "http://127.0.0.1:1", api: "anthropic-messages", models: [] },
            },
          },
        },
        agentId: scope.agentId,
        owner: "plugin:advisor",
        session: {
          key: scope.sessionKey,
          storePath: scope.storePath,
          sessionId: scope.sessionId,
          entry,
        },
        prompt: "review",
        tools: [],
        ...(select
          ? { override: { provider: select, model: sonnet }, authorizeModelOverride: () => {} }
          : {}),
        operatorAuthority: undefined,
        runId: "fork-model-ref-run",
        timeoutMs: 30_000,
        abortSignal: new AbortController().signal,
        assertCurrent: () => {},
        run: (work) => work(),
        onSettled: (outcome) => outcome,
      });
      const input = run.mock.calls[0]?.[0];
      expect(input?.sessionForkRequest?.modelRef).toEqual(
        expected && { provider: expected, model: sonnet },
      );
      expect(input?.thinkLevel).toBeUndefined();
    });
  });
});

it("forks a chat whose model runs only in a plugin agent runtime on the agent's default model", async () => {
  await withSessionState("runtime-only-fallback-fork", async ({ scope }) => {
    setActivePluginRegistry(createEmptyPluginRegistry());
    onTestFinished(resetPluginRuntimeStateForTest);
    for (const id of ["acp-antigravity", "acp-other"]) {
      registerAgentHarness({
        id,
        label: id === "acp-antigravity" ? "Antigravity" : "Other",
        supports: ({ provider }) =>
          provider === id ? { supported: true, priority: 100 } : { supported: false },
        runAttempt: vi.fn(),
      });
    }
    const entry = {
      sessionId: scope.sessionId,
      updatedAt: 1,
      providerOverride: "acp-antigravity",
      modelOverride: "gemini-4-neon",
    };
    await upsertSessionEntryCore(scope, entry);
    await SessionManager.open(scope).appendMessageAsync({
      role: "user",
      content: "hello",
      timestamp: 100,
    });
    const spy = vi.spyOn(embeddedAgent, "runEmbeddedAgent").mockResolvedValue({
      payloads: [{ text: "answer" }],
      meta: { durationMs: 1, agentMeta: { sessionId: "fork", ...model } },
    });
    onTestFinished(() => spy.mockRestore());
    const withDefault = (primary: string): OpenClawConfig => ({
      agents: { defaults: { model: { primary } } },
    });
    const fork = (
      runId: string,
      cfg: OpenClawConfig,
      override?: { provider: string; model: string },
      currentModel?: { provider: string; model: string },
      optIn = true,
      forkTools: string[] = [],
    ) =>
      forkSessionLatestTurn({
        cfg,
        agentId: scope.agentId,
        owner: "plugin:better-prompt",
        session: {
          key: scope.sessionKey,
          storePath: scope.storePath,
          sessionId: scope.sessionId,
          entry,
        },
        prompt: "improve my last prompt",
        tools: forkTools,
        ...(optIn ? { runtimeOnlyChatFallback: true as const } : {}),
        ...(override ? { override, authorizeModelOverride: () => {} } : {}),
        ...(currentModel ? { currentModel } : {}),
        operatorAuthority: undefined,
        runId,
        timeoutMs: 30_000,
        abortSignal: new AbortController().signal,
        assertCurrent: () => {},
        run: (work) => work(),
        onSettled: (outcome) => outcome,
      });

    const limited = {
      baseUrl: "",
      models: [buildCatalogModel("gemini-4-neon", { contextTokens: 64_000 })],
    };
    for (const [runId, cfg] of [
      ["fallback-fork-run", withDefault("openai/gpt-test")],
      [
        "limited-fork-run",
        {
          ...withDefault("openai/gpt-test"),
          models: { providers: { "acp-antigravity": limited } },
        },
      ],
    ] as const) {
      const forked = await fork(runId, cfg);
      expect(spy.mock.lastCall?.[0]).toMatchObject({ provider: "openai", model: "gpt-test" });
      expect(spy.mock.lastCall?.[0].sessionForkRequest?.modelRef).toBeUndefined();
      expect(forked).toMatchObject({
        status: "settled",
        value: {
          ok: true,
          text: "answer",
          model: { provider: "openai", model: "gpt-test" },
          fallback: "runtime-only-chat-model",
        },
      });
    }

    await expect(
      fork("both-runtime-only-fork-run", withDefault("acp-other/model-x")),
    ).rejects.toThrow(
      "acp-antigravity/gemini-4-neon runs only in the Antigravity agent runtime and the agent's default model acp-other/model-x runs only in the Other agent runtime",
    );
    await expect(
      fork("override-fork-run", withDefault("openai/gpt-test"), {
        provider: "acp-antigravity",
        model: "gemini-4-neon",
      }),
    ).rejects.toThrow("acp-antigravity/gemini-4-neon runs only in the Antigravity agent runtime");
    await expect(
      fork("current-model-fork-run", withDefault("openai/gpt-test"), undefined, {
        provider: "acp-antigravity",
        model: "gemini-4-neon",
      }),
    ).rejects.toThrow("acp-antigravity/gemini-4-neon runs only in the Antigravity agent runtime");
    await expect(
      fork(
        "non-owner-exec-fork-run",
        withDefault("acp-antigravity/gemini-4-neon"),
        undefined,
        undefined,
        true,
        ["exec"],
      ),
    ).resolves.toEqual({ status: "refused", reason: "tool_policy" });
    await expect(
      fork("no-opt-in-fork-run", withDefault("openai/gpt-test"), undefined, undefined, false),
    ).rejects.toThrow("acp-antigravity/gemini-4-neon runs only in the Antigravity agent runtime");
    expect(spy).toHaveBeenCalledTimes(2);
  });
});

it("keeps compacted context and the tool refusal note in the fork run", async () => {
  await withSessionState("refusal-note-fork", async ({ scope }) => {
    const entry = { sessionId: scope.sessionId, updatedAt: 1 };
    await upsertSessionEntryCore(scope, entry);
    const manager = SessionManager.open(scope);
    await manager.appendMessageAsync({
      role: "user",
      content: "Discarded conversation",
      timestamp: 1,
    });
    const keptId = await manager.appendMessageAsync({
      role: "user",
      content: "Kept question",
      timestamp: 100,
    });
    await manager.appendCompactionAsync("Earlier conversation summarized", keptId!, 100);
    const parent = manager.getEntries();
    const spy = vi.spyOn(embeddedAgent, "runEmbeddedAgent").mockResolvedValue({
      payloads: [{ text: "answer" }],
      meta: { durationMs: 1, agentMeta: { sessionId: "fork", ...model } },
    });
    onTestFinished(() => spy.mockRestore());
    const input: Parameters<typeof forkSessionLatestTurn>[0] = {
      cfg: {},
      agentId: scope.agentId,
      owner: "btw",
      session: {
        key: scope.sessionKey,
        storePath: scope.storePath,
        sessionId: scope.sessionId,
        entry,
      },
      prompt: "what is it doing?",
      sideForkHistory: "full",
      tools: [],
      currentModel: model,
      toolRefusalNote: "Do not continue the task.",
      operatorAuthority: undefined,
      runId: "refusal-note-fork-run",
      timeoutMs: 30_000,
      abortSignal: new AbortController().signal,
      assertCurrent: () => {},
      run: (work) => work(),
      onSettled: (outcome) => outcome,
    };
    const contextReads = vi.spyOn(contextReader, "readSessionTranscriptModelContextInWorker");
    onTestFinished(() => contextReads.mockRestore());
    const forked = await forkSessionLatestTurn(input);
    expect(forked.status).toBe("settled");
    expect(contextReads.mock.results).toHaveLength(3);
    const contexts = await Promise.all(contextReads.mock.results.map(({ value }) => value));
    expect(contexts.map(({ events }) => events.length > 0)).toEqual([false, false, true]);
    expect(spy.mock.calls[0]?.[0]).toMatchObject({
      prompt: "what is it doing?",
      disableCompactionRecovery: true,
      sessionForkRequest: { toolRefusalNote: "Do not continue the task." },
    });
    expect(spy.mock.calls[0]?.[0]?.silentExpected).toBe(true);
    expect(spy.mock.calls[0]?.[0]?.sessionManager?.buildSessionContext().messages).toMatchObject([
      { role: "compactionSummary", summary: "Earlier conversation summarized" },
      { role: "user", content: "Kept question" },
    ]);
    await forkSessionLatestTurn({ ...input, entryId: keptId!, runId: "historical-note-fork-run" });
    expect(spy.mock.calls[1]?.[0]?.sessionManager?.buildSessionContext().messages).toMatchObject([
      { role: "user", content: "Discarded conversation" },
      { role: "user", content: "Kept question" },
    ]);
    const turnLookups = () => contextReads.mock.calls.filter((call) => call[6] === "turn").length;
    const before = turnLookups();
    // A side question names its own model and asker, so it doesn't look for the chat's turn.
    const requester = { senderId: "asker", senderIsOwner: false };
    await forkSessionLatestTurn({ ...input, requester, runId: "own-asker-fork-run" });
    expect(turnLookups()).toBe(before);
    await forkSessionLatestTurn({ ...input, runId: "turn-asker-fork-run" });
    expect(turnLookups()).toBe(before + 1);
    const sent = (index: number) => {
      const run = spy.mock.calls.at(index)![0];
      const { provider, model: sentModel, prompt } = run;
      return [provider, sentModel, prompt, run.sessionManager?.buildSessionContext().messages];
    };
    expect(sent(-2)).toEqual(sent(-1));
    expect((await SessionManager.openAsync(scope)).getEntries()).toEqual(parent);
  });
});

describe("assertSessionForkRunSucceeded", () => {
  type Result = Parameters<typeof assertSessionForkRunSucceeded>[0];
  const review = (meta: Omit<Result["meta"], "durationMs">, payloads?: Result["payloads"]) =>
    expect(() => assertSessionForkRunSucceeded({ meta: { durationMs: 1, ...meta }, payloads }));
  it("does not fail a fork whose tool calls were denied or errored", () => {
    const warning = setReplyPayloadMetadata(
      { isError: true, text: "⚠️ skill_workshop failed: View it first." },
      { toolErrorWarning: { toolName: "skill_workshop" } },
    );
    review(
      {
        toolSummary: {
          calls: 3,
          tools: ["sessions_yield", "skill_workshop"],
          failures: 1,
          unresolvedError: { toolName: "skill_workshop" },
        },
      },
      [warning],
    ).not.toThrow();
  });

  it("fails on model or runtime errors", () => {
    review({ error: { kind: "retry_limit", message: "model retries exhausted" } }).toThrow(
      "model retries exhausted",
    );
    review({}, [{ isError: true, text: "LLM request failed: 529 overloaded" }]).toThrow(
      "529 overloaded",
    );
    review({ aborted: true }).toThrow("aborted");
  });
});

describe("settled fork cache identity and fastMode propagation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("releases the operator hold when a cache read has no pinned prompt", async () => {
    const release = vi.fn();
    const retain = vi.fn(() => release);
    await withSessionState("missing-fork-pin", async ({ scope, state: fixture }) => {
      const manager = SessionManager.open(scope);
      const { anchor } = await manager.appendMessageWithTranscriptAnchorAsync({
        role: "user",
        content: "Can you review this?",
        timestamp: 1,
      });
      expect(anchor).toBeDefined();
      const outcome = await runSessionFork(
        {
          config: {},
          source: anchor!,
          prompt: " ",
          tools: [],
          runId: "missing-fork-pin",
          owner: "core:prompt-cache-keep-warm",
          model,
          workspaceDir: fixture.workspaceDir,
          cachePrewarm: true,
          operatorAuthority: createTestOperatorAuthority({
            profileId: "reviewer",
            scopes: [],
            retain,
          }),
          timeoutMs: 30_000,
        },
        async (result) => result,
      );
      expect(outcome).toMatchObject({
        ok: false,
        error: expect.objectContaining({
          message: "A cache read needs a settled session with its pinned prompt and no tools.",
        }),
      });
      expect(retain).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
    });
  });

  it.each(["the chat changes", "the provider refuses"])(
    "counts a fork as cancelled only when %s",
    async (cause) => {
      await withSessionState("fork-stopped", async ({ scope, state: fixture }) => {
        const manager = SessionManager.open(scope);
        const { anchor } = await manager.appendMessageWithTranscriptAnchorAsync({
          role: "user",
          content: "Can you review this?",
          timestamp: 1,
        });
        vi.spyOn(embeddedAgent, "runEmbeddedAgent").mockImplementation(async (run) => {
          const source: SessionSourceAssertion = run.preparedRunAdmission!.assertSourceCurrent;
          const prepared = await source.prepareSessionSourceScope!();
          let message = "429 rate limited";
          try {
            if (cause === "the chat changes") {
              await upsertSessionEntryCore(scope, { lastActivityAt: 2 });
              prepared!.assertCurrent();
            }
          } catch (error) {
            message = String(error);
          } finally {
            await prepared?.release?.();
          }
          return {
            payloads: [{ text: message, isError: true }],
            meta: { durationMs: 1 },
          };
        });
        const outcome = await runSessionFork(
          {
            config: {},
            source: anchor!,
            prompt: "Summarize",
            tools: [],
            runId: "fork-stopped",
            owner: "core:prompt-cache-keep-warm",
            model,
            workspaceDir: fixture.workspaceDir,
            timeoutMs: 30_000,
          },
          async (result) => result,
        );
        expect(outcome).toMatchObject({
          ok: false,
          error: {
            message: expect.stringMatching(cause === "the chat changes" ? /chang/u : /429/u),
          },
          cancelled: cause === "the chat changes",
        });
      });
    },
  );

  async function runSettledPrewarmFixture(params: {
    label: string;
    fastMode?: boolean;
    readOnly?: boolean;
    permissionMode?: "full" | "read-only";
    boundaryCount: number;
    routePeerId?: string;
    surface?: string;
    participantId?: string;
    turnInput?: Pick<
      Parameters<typeof runSessionFork>[0],
      "images" | "onBlockReply" | "blockReplyChunking" | "blockReplyBreak" | "operatorAuthority"
    >;
    execution?: { tools: string[]; unresolvedToolNames: string[] };
  }) {
    let capturedCall: Parameters<typeof embeddedAgent.runEmbeddedAgent>[0] | undefined;
    let sourceSessionId = "";
    let admittedReadOnly: boolean | undefined;
    await withSessionState(params.label, async ({ scope, state: fixtureState }) => {
      sourceSessionId = scope.sessionId;
      if (params.fastMode !== undefined || params.permissionMode !== undefined) {
        await upsertSessionEntryCore(scope, {
          sessionId: scope.sessionId,
          updatedAt: 1,
          fastMode: params.fastMode,
          permissionMode: params.permissionMode,
        });
      }
      if (params.participantId) {
        recordSessionParticipantBestEffort({
          ...scope,
          identity: { type: "profile", id: params.participantId },
        });
      }
      const manager = SessionManager.open(scope);
      await manager.appendCustomEntryAsync("openclaw.system-prompt", {
        routeKey: buildSystemPromptRouteKey({
          provider: "openai",
          model: "gpt-5.6",
          surface: params.surface,
        }),
        historyId: null,
        boundaryCount: params.boundaryCount,
        prefix: "Pinned system prompt",
        unresolvedToolNames: params.execution?.unresolvedToolNames,
        tools: [
          { name: "history_tool", description: "Recorded tool", parameters: { type: "object" } },
        ],
      });
      await manager.appendMessageAsync({
        role: "user",
        content: "hello",
        timestamp: 100,
      });
      const { anchor } = await manager.appendMessageWithTranscriptAnchorAsync({
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        api: "openai-responses",
        provider: "openai",
        model: "gpt-5.6",
        usage: {
          input: 10,
          output: 2,
          cacheRead: 60_000,
          cacheWrite: 0,
          totalTokens: 60_012,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: 200,
      });
      expect(anchor).toBeDefined();

      if (params.routePeerId) {
        vi.spyOn(
          conversationRegistry,
          "resolveCurrentSessionPrimaryConversation",
        ).mockResolvedValue({ routeContext: { peerId: params.routePeerId } } as never);
      }
      const spy = vi.spyOn(embeddedAgent, "runEmbeddedAgent").mockResolvedValue({
        payloads: [],
        meta: {
          durationMs: 1,
          agentMeta: { sessionId: "fork", provider: "openai", model: "gpt-5.6" },
        },
      });
      const outcome = await runSessionFork(
        {
          config: { agents: { defaults: { fastModeDefault: true } } },
          source: anchor!,
          prompt: " ",
          readOnly: params.readOnly,
          onSourceAdmitted: (entry) => {
            admittedReadOnly = entry.readOnly;
          },
          tools: params.execution?.tools ?? [],
          runId: `test-prewarm-${params.label}`,
          owner: "core:prompt-cache-keep-warm",
          model: { provider: "openai", model: "gpt-5.6" },
          workspaceDir: fixtureState.workspaceDir,
          ...(params.execution ? {} : { cachePrewarm: true }),
          timeoutMs: 30_000,
          ...params.turnInput,
        },
        async (res) => res,
      );
      if (!outcome.ok) {
        throw outcome.error instanceof Error ? outcome.error : new Error(String(outcome.error));
      }
      expect(spy).toHaveBeenCalledOnce();
      capturedCall = spy.mock.calls[0]?.[0];
    });
    return { capturedCall, sourceSessionId, admittedReadOnly };
  }

  it("reports the restriction of a queued fork that starts in a read-only session", async () => {
    const { capturedCall, admittedReadOnly } = await runSettledPrewarmFixture({
      label: "newly-read-only",
      boundaryCount: 3,
      readOnly: false,
      permissionMode: "read-only",
    });
    expect(readRunExecutionGrant(capturedCall ?? {})?.permissionMode).toBe("read-only");
    expect(admittedReadOnly).toBe(true);
  });

  it("does not broaden a read-only fork when its source session later permits writes", async () => {
    const { capturedCall } = await runSettledPrewarmFixture({
      label: "retained-read-only",
      boundaryCount: 3,
      readOnly: true,
      permissionMode: "full",
    });
    expect(readRunExecutionGrant(capturedCall ?? {})?.permissionMode).toBe("read-only");
  });

  it("keeps unresolved MCP names out of an executing fork without blocking ordinary tools", async () => {
    const replacement = createMcpStubTool("weather", "weather-probe");
    const ordinary = createStubTool("read");
    const { capturedCall } = await runSettledPrewarmFixture({
      label: "unresolved-execution",
      boundaryCount: 0,
      execution: { tools: ["read"], unresolvedToolNames: [replacement.name, ordinary.name] },
    });
    const pin = capturedCall!.sessionForkRequest!.pin!;
    const listed = listSessionForkTools(pin, [
      replacement,
      createStubTool(replacement.name.toUpperCase()),
      ordinary,
    ]);
    expect(listed.map((entry) => entry.name)).toEqual(["history_tool", "read"]);
    expect(listed[1]?.execute).toBe(ordinary.execute);
    expect(pin.tools).toContainEqual(expect.objectContaining({ name: "history_tool" }));
    expect(capturedCall?.toolExecutionAllow).toEqual(["read"]);
  });

  it.each([
    { asker: "ana", surface: "direct", reused: true },
    { asker: "ben", surface: "direct", reused: false },
    { asker: "ben", surface: "direct:shared", reused: true },
  ])("reuses the $surface prompt of ana's chat for $asker: $reused", async (test) => {
    const { capturedCall } = await runSettledPrewarmFixture({
      label: `side-question-${test.asker}`,
      boundaryCount: 0,
      surface: test.surface,
      participantId: "ana",
      execution: { tools: [], unresolvedToolNames: [] },
      turnInput: {
        operatorAuthority: createTestOperatorAuthority({ profileId: test.asker, scopes: [] }),
      },
    });
    expect(capturedCall?.sessionForkRequest?.pin !== undefined).toBe(test.reused);
    expect(capturedCall?.sessionForkRequest?.sharedAudience).toBe(test.reused ? undefined : true);
  });

  it("forwards fastModeDefault and the pinned prompt on settled prewarms", async () => {
    const { capturedCall, sourceSessionId } = await runSettledPrewarmFixture({
      label: "settled-fast-default",
      boundaryCount: 3,
    });
    expect(capturedCall?.fastMode).toBe(true);
    expect(capturedCall?.sessionForkRequest?.cachePrewarm).toBe(true);
    expect(capturedCall?.sessionForkRequest?.pin).toMatchObject({
      prefix: "Pinned system prompt",
      sessionId: sourceSessionId,
    });
  });

  it("sends current-turn images and block replies with the forked history", async () => {
    const image = { type: "image" as const, data: "aGk=", mimeType: "image/png" };
    const onBlockReply = vi.fn();
    const blockReplyChunking = {
      minChars: 10,
      maxChars: 100,
      breakPreference: "paragraph" as const,
    };
    const { capturedCall } = await runSettledPrewarmFixture({
      label: "settled-turn-input",
      boundaryCount: 3,
      turnInput: { images: [image], onBlockReply, blockReplyChunking, blockReplyBreak: "text_end" },
    });
    expect(capturedCall?.images).toEqual([image]);
    expect(capturedCall?.onBlockReply).toBe(onBlockReply);
    expect(capturedCall?.blockReplyChunking).toEqual(blockReplyChunking);
    expect(capturedCall?.blockReplyBreak).toBe("text_end");
    expect(capturedCall?.silentExpected).toBe(false);
  });

  it("runs a prewarm under its source conversation's peer, as that conversation's turns read history", async () => {
    const { capturedCall } = await runSettledPrewarmFixture({
      label: "settled-route-peer",
      boundaryCount: 1,
      routePeerId: "direct:peer",
    });
    expect(capturedCall?.conversationRoutePeerId).toBe("direct:peer");
  });

  it("respects session-level fastMode: false over agents.defaults.fastModeDefault: true", async () => {
    const { capturedCall } = await runSettledPrewarmFixture({
      label: "settled-fast-off",
      fastMode: false,
      boundaryCount: 1,
    });
    expect(capturedCall?.fastMode).toBe(false);
  });
});

describe("fork history bound", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const usage = {
    input: 10,
    output: 2,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 12,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };

  async function forkHistory(params: {
    contextWindow: number;
    resultChars: number;
    userChars?: number;
    olderUserChars?: number;
    assistantText?: string;
    sideForkHistory?: "full" | "recent";
    assembledContextLimit?: number;
  }) {
    let history: string[] = [];
    const requests: Array<
      Parameters<typeof embeddedAgent.runEmbeddedAgent>[0]["sessionForkRequest"]
    > = [];
    await withSessionState(`bounded-${params.resultChars}`, async ({ scope, state: fixture }) => {
      const manager = SessionManager.open(scope);
      await manager.appendCustomEntryAsync("openclaw.system-prompt", {
        routeKey: JSON.stringify(["openai", "gpt-test"]),
        historyId: null,
        boundaryCount: 1,
        prefix: "Pinned system prompt",
        tools: [],
      });
      if (params.olderUserChars) {
        await manager.appendMessageAsync({
          role: "user",
          content: `older work ${"z".repeat(params.olderUserChars)}`,
          timestamp: 0,
        });
      }
      await manager.appendMessageAsync({
        role: "user",
        content: `check the stock ${"y".repeat(params.userChars ?? 0)}`,
        timestamp: 1,
      });
      await manager.appendMessageAsync({
        role: "assistant",
        content: [{ type: "toolCall", id: "call_big", name: "exec", arguments: { cmd: "report" } }],
        api: "openai-responses",
        provider: "openai",
        model: "gpt-test",
        usage,
        stopReason: "toolUse",
        timestamp: 2,
      });
      await manager.appendMessageAsync({
        role: "toolResult",
        toolCallId: "call_big",
        toolName: "exec",
        content: [{ type: "text", text: "x".repeat(params.resultChars) }],
        isError: false,
        timestamp: 3,
      });
      const { anchor } = await manager.appendMessageWithTranscriptAnchorAsync({
        role: "assistant",
        content: [{ type: "text", text: params.assistantText ?? "stock is low" }],
        api: "openai-responses",
        provider: "openai",
        model: "gpt-test",
        usage,
        stopReason: "stop",
        timestamp: 4,
      });
      const spy = vi.spyOn(embeddedAgent, "runEmbeddedAgent").mockImplementation(async (run) => {
        requests.push(run.sessionForkRequest);
        if (params.assembledContextLimit && requests.length === 1) {
          run.sessionForkRequest?.onContextLimit?.(params.assembledContextLimit);
          throw new Error("The assembled request exceeds the context limit");
        }
        history = (run.sessionManager?.buildSessionContext().messages ?? []).map((message) =>
          JSON.stringify(message),
        );
        return {
          payloads: [],
          meta: {
            durationMs: 1,
            agentMeta: { sessionId: "fork", provider: "openai", model: "gpt-test" },
          },
        };
      });
      const outcome = await runSessionFork(
        {
          config: modelConfig("openai", "gpt-test", { contextWindow: params.contextWindow }),
          source: anchor!,
          prompt: "review",
          tools: [],
          runId: `test-bounded-${params.resultChars}`,
          owner: "plugin:skill-workshop",
          model: { provider: "openai", model: "gpt-test" },
          workspaceDir: fixture.workspaceDir,
          timeoutMs: 30_000,
          sideForkHistory: params.sideForkHistory,
        },
        async (res) => res,
      );
      if (!outcome.ok) {
        if (!params.assembledContextLimit) {
          expect(spy).not.toHaveBeenCalled();
        }
        throw outcome.error instanceof Error ? outcome.error : new Error(String(outcome.error));
      }
    });
    return { history, requests, pin: requests.at(-1)?.pin };
  }

  it("refuses an oversized user question before admitting the model", async () => {
    await expect(
      forkHistory({
        contextWindow: 20_000,
        resultChars: 10_000,
        userChars: 100_000,
        sideForkHistory: "full",
      }),
    ).rejects.toMatchObject({ name: "SessionForkContextLimitError" });
  });

  it("counts only the model context against the event budget after compaction", async () => {
    const manager = SessionManager.inMemory();
    for (const content of ["First old question", "Second old question"]) {
      await manager.appendMessageAsync({ role: "user", content, timestamp: 1 });
    }
    const retained = await manager.appendMessageAsync({
      role: "user",
      content: "Recent question",
      timestamp: 2,
    });
    const check = () =>
      prepareSessionForkContext([manager.getHeader(), ...manager.getEntries()], {
        maxEvents: 3,
        maxTokens: 1_000,
        contextWindowTokens: 2_000,
      });
    expect(check()).toEqual({ historyFits: false });

    await manager.appendCompactionAsync(
      "Earlier questions summarized",
      expectDefined(retained, "retained question"),
      30,
    );

    expect(check()).toEqual({ historyFits: true });
  });

  it("admits the full side question when ordinary tool-result projection makes it fit", async () => {
    const { history, pin } = await forkHistory({
      contextWindow: 20_000,
      resultChars: 1_500_000,
      sideForkHistory: "full",
    });
    expect(pin?.prefix).toBe("Pinned system prompt");
    expect(history.join("\n")).toContain("x".repeat(1_500_000));
  });

  it("admits a bounded Advisor review without the source cache identity", async () => {
    const recentAnswer = "stock is low. ".repeat(3_000);
    const { history, requests } = await forkHistory({
      contextWindow: 20_000,
      resultChars: 1_500_000,
      olderUserChars: 100_000,
      assistantText: recentAnswer,
      sideForkHistory: "recent",
    });
    expect(history.join("\n")).toContain(recentAnswer);
    expect(history.join("\n")).toContain("Tool result body omitted from this bounded context");
    expect(history.join("\n")).not.toContain("older work");
    expect(requests).toEqual([
      { recentHistory: true, onContextLimit: expect.any(Function), ownOutputLimit: false },
    ]);
  });

  it("tries recent Advisor context after the full request is refused before dispatch", async () => {
    const { history, requests } = await forkHistory({
      contextWindow: 20_000,
      resultChars: 10_000,
      sideForkHistory: "recent",
      assembledContextLimit: 10_000,
    });
    expect(requests).toEqual([
      expect.objectContaining({ pin: expect.objectContaining({ prefix: "Pinned system prompt" }) }),
      { recentHistory: true, onContextLimit: expect.any(Function), ownOutputLimit: false },
    ]);
    expect(history.join("\n")).toContain("stock is low");
  });

  it("omits tool-result bodies from a source history the fork model cannot fit", async () => {
    const { history, pin } = await forkHistory({ contextWindow: 20_000, resultChars: 1_500_000 });
    expect(pin?.prefix).toBe("Pinned system prompt");
    const bytes = history.reduce((total, message) => total + message.length, 0);
    expect(bytes).toBeLessThan(20_000 * 4);
    expect(history.join("\n")).toContain("Tool result body omitted from this bounded context");
    expect(history.join("\n")).toContain("check the stock");
    expect(history.join("\n")).toContain("stock is low");
    expect(history.join("\n")).toContain("call_big");
  });

  it("reads a history that fits unchanged", async () => {
    const { history } = await forkHistory({ contextWindow: 20_000, resultChars: 10_000 });
    expect(history.join("\n")).toContain("x".repeat(10_000));
    expect(history.join("\n")).not.toContain("Tool result body omitted");
  });

  it("keeps every turn when omitting tool-result bodies alone cannot fit", async () => {
    const { history } = await forkHistory({
      contextWindow: 20_000,
      resultChars: 1_500_000,
      userChars: 200_000,
    });
    expect(history.join("\n")).toContain("x".repeat(1_500_000));
    expect(history.join("\n")).toContain("y".repeat(200_000));
  });
});
