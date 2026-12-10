import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { setReplyPayloadMetadata } from "../auto-reply/reply-payload.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import { closeOpenClawAgentDatabasesForTest } from "../state/openclaw-agent-db.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import * as embeddedAgent from "./embedded-agent.js";
import { registerAgentHarness } from "./harness/registry.js";
import { assertSessionForkRunSucceeded } from "./session-fork-result.js";
import { prepareSessionFork, runSessionFork } from "./session-fork-run.js";
import { withSessionState } from "./sessions/session-manager-fixtures.test-support.js";
import { SessionManager } from "./sessions/session-manager.js";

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
  });
  // The group comes from the source session key, not from a live turn.
  await expect(fork(groupTools(["skill_workshop"]))).resolves.toBeUndefined();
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
  // Shaped like an ACP agent harness: it owns its own provider id and nothing else.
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

  await expect(fork({ provider: "acp-antigravity", model: "gemini-4-neon" })).rejects.toThrow(
    "acp-antigravity/gemini-4-neon runs only in the Antigravity agent runtime",
  );
  // A provider config gives the built-in runtime a route, whatever the harness.
  await expect(
    fork(
      { provider: "acp-antigravity", model: "gemini-4-neon" },
      {
        models: { providers: { "acp-antigravity": { baseUrl: "http://127.0.0.1:1", models: [] } } },
      },
    ),
  ).resolves.toEqual({ workspaceDir: state.workspaceDir });
  await expect(fork(model)).resolves.toEqual({ workspaceDir: state.workspaceDir });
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

  async function runSettledPrewarmFixture(params: {
    label: string;
    fastMode?: boolean;
    readOnly?: boolean;
    permissionMode?: "full" | "read-only";
    boundaryCount: number;
  }) {
    let capturedCall: Parameters<typeof embeddedAgent.runEmbeddedAgent>[0] | undefined;
    let sourceSessionId = "";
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
      const manager = SessionManager.open(scope);
      await manager.appendCustomEntryAsync("openclaw.system-prompt", {
        routeKey: JSON.stringify(["openai", "gpt-5.6"]),
        historyId: null,
        boundaryCount: params.boundaryCount,
        prefix: "Pinned system prompt",
        tools: [],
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
          tools: [],
          runId: `test-prewarm-${params.label}`,
          owner: "core:prompt-cache-keep-warm",
          model: { provider: "openai", model: "gpt-5.6" },
          workspaceDir: fixtureState.workspaceDir,
          cachePrewarm: true,
          timeoutMs: 30_000,
        },
        async (res) => res,
      );
      if (!outcome.ok) {
        throw outcome.error instanceof Error ? outcome.error : new Error(String(outcome.error));
      }
      expect(spy).toHaveBeenCalledOnce();
      capturedCall = spy.mock.calls[0]?.[0];
    });
    return { capturedCall, sourceSessionId };
  }

  it("does not broaden a read-only fork when its source session later permits writes", async () => {
    const { capturedCall } = await runSettledPrewarmFixture({
      label: "retained-read-only",
      boundaryCount: 3,
      readOnly: true,
      permissionMode: "full",
    });
    expect(capturedCall?.permissionMode).toBe("read-only");
  });

  it("forwards fastModeDefault and authoritative pin boundaryCount/sessionId on settled prewarms", async () => {
    const { capturedCall, sourceSessionId } = await runSettledPrewarmFixture({
      label: "settled-fast-default",
      boundaryCount: 3,
    });
    expect(capturedCall?.fastMode).toBe(true);
    expect(capturedCall?.sessionForkRequest?.cachePrewarm).toBe(true);
    expect(capturedCall?.sessionForkRequest?.pin).toMatchObject({
      prefix: "Pinned system prompt",
      sessionId: sourceSessionId,
      boundaryCount: 3,
    });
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
