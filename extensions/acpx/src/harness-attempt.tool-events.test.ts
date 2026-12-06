import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  onAgentEvent,
  resetAgentEventsForTest,
  type AgentEventPayload,
  type AgentHarnessAttemptParamsV2,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { AuthStorage, ModelRegistry } from "openclaw/plugin-sdk/agent-sessions";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  createAgentHarnessHostCapabilitiesForTest,
  loadUserTurnTranscriptRecorderFactoryForTest,
  runInHarnessToolAuthorityForTest,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { resolveStorePath, upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { readVisibleSessionTranscriptMessageEntries } from "openclaw/plugin-sdk/session-transcript-runtime";
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, describe, expect, it } from "vitest";
import type { AcpRuntimeEvent, AcpRuntimeTurnResult } from "../runtime-api.js";
import { runAcpHarnessAttempt } from "./harness-attempt.js";
import type { CompleteAcpRuntime } from "./runtime-proxy.js";

type ScriptedTurnEvent = AcpRuntimeEvent & {
  locations?: Array<{ path?: string | null; line?: number | null }>;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: unknown[];
};

function createScriptedRuntime(
  onStartTurn: (turn: Parameters<CompleteAcpRuntime["startTurn"]>[0]) => {
    events: AsyncIterable<ScriptedTurnEvent>;
    result: Promise<AcpRuntimeTurnResult>;
  },
): {
  runtime: CompleteAcpRuntime;
  prompts: string[];
  setLastRequestId: (requestId: string | undefined) => void;
} {
  let lastRequestId: string | undefined;
  const prompts: string[] = [];
  const runtime: CompleteAcpRuntime = {
    async ensureSession(target) {
      return {
        backend: "acpx",
        sessionKey: target.sessionKey,
        runtimeSessionName: target.sessionKey,
        cwd: target.cwd,
      };
    },
    async getStatus({ handle }) {
      return {
        acpxRecordId: "rec-1",
        backendSessionId: handle.sessionKey,
        models: { currentModelId: "gemini-4-neon", availableModelIds: ["gemini-4-neon"] },
        lastRequestId,
      };
    },
    async setModel() {},
    async setMode() {},
    async setConfigOption() {
      return { configOptions: [] };
    },
    async getCapabilities() {
      return { controls: [] };
    },
    async doctor() {
      return { ok: true, message: "ok" };
    },
    async prepareFreshSession() {},
    async findSession() {
      return undefined;
    },
    async cancel() {},
    async close() {},
    async shutdown() {},
    async *runTurn(input) {
      yield* this.startTurn(input).events;
    },
    startTurn(input) {
      prompts.push(input.text);
      const scripted = onStartTurn(input);
      lastRequestId = input.requestId;
      return {
        requestId: input.requestId,
        promptStarted: Promise.resolve(),
        events: scripted.events,
        result: scripted.result,
        async cancel() {},
        async closeStream() {},
      };
    },
  };
  return {
    runtime,
    prompts,
    setLastRequestId: (value) => {
      lastRequestId = value;
    },
  };
}

async function createAttemptFixture(params: {
  stateDir: string;
  sessionsDir: string;
  workspaceDir: string;
  prompt: string;
  runId: string;
  sessionId?: string;
  onAgentEvent?: AgentHarnessAttemptParamsV2["onAgentEvent"];
}) {
  const sessionId = params.sessionId ?? "session-tool-events";
  const sessionKey = `agent:main:dashboard:${sessionId}`;
  const config = {
    session: { store: path.join(params.sessionsDir, "sessions.json") },
  };
  setRuntimeConfigSnapshot(config);
  const storePath = resolveStorePath(config.session.store, { agentId: "main" });
  const target = {
    agentId: "main",
    sessionKey,
    sessionId,
    storePath,
  };
  const entry = { sessionId, updatedAt: Date.now() };
  await upsertSessionEntry({ ...target, entry });

  const createRecorder = await loadUserTurnTranscriptRecorderFactoryForTest();
  const recorder = createRecorder({
    target: { ...target, sessionEntry: entry },
    input: { text: params.prompt, idempotencyKey: `${params.runId}:user` },
  });

  const authStorage = AuthStorage.inMemory();
  const attemptBase: Omit<AgentHarnessAttemptParamsV2, "hostCapabilities"> = {
    sessionId,
    sessionKey,
    sessionFile: `sqlite://${sessionId}`,
    agentId: "main",
    workspaceDir: params.workspaceDir,
    agentDir: params.stateDir,
    config,
    runId: params.runId,
    timeoutMs: 30_000,
    prompt: params.prompt,
    provider: "acp-antigravity",
    modelId: "gemini-4-neon",
    model: {
      id: "gemini-4-neon",
      name: "Gemini 4 Neon",
      api: "openai-completions",
      provider: "acp-antigravity",
      baseUrl: "",
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 16_384,
    },
    authStorage,
    authProfileStore: { version: 1, profiles: {} },
    modelRegistry: ModelRegistry.inMemory(authStorage),
    thinkLevel: "off",
    userTurnTranscriptRecorder: recorder,
    onAgentEvent: params.onAgentEvent,
  };

  const host = await createAgentHarnessHostCapabilitiesForTest({
    attempt: attemptBase,
    pluginId: "acpx",
  });

  return {
    target,
    config,
    input: {
      ...attemptBase,
      hostCapabilities: host.capabilities,
    } satisfies AgentHarnessAttemptParamsV2,
    close: host.close,
  };
}

afterEach(() => {
  clearRuntimeConfigSnapshot();
  resetAgentEventsForTest();
});

describe("runAcpHarnessAttempt tool events and transcript projection", () => {
  it("emits live tool/item events and persists paired toolCall/toolResult rows before the final assistant row", async () => {
    await withOpenClawTestState({ label: "acpx-tool-events" }, async (state) => {
      const liveGlobalEvents: AgentEventPayload[] = [];
      const unsubscribe = onAgentEvent((event) => {
        if (event.runId === runId) {
          liveGlobalEvents.push(event);
        }
      });
      const liveCallbackEvents: Array<{ stream: string; data: Record<string, unknown> }> = [];
      const runId = randomUUID();
      const fixture = await createAttemptFixture({
        stateDir: state.stateDir,
        sessionsDir: state.sessionsDir(),
        workspaceDir: state.workspaceDir,
        prompt: "Inspect pwd and search memory",
        runId,
        onAgentEvent: async (event) => {
          liveCallbackEvents.push(event);
        },
      });
      const { runtime, prompts } = createScriptedRuntime(() => ({
        events: (async function* () {
          yield {
            type: "tool_call",
            tag: "tool_call",
            toolCallId: "call_bash_1",
            kind: "execute",
            status: "in_progress",
            title: "pwd",
            rawInput: { CommandLine: "pwd" },
            text: "pwd (in_progress)",
          };
          yield {
            type: "tool_call",
            tag: "tool_call_update",
            toolCallId: "call_bash_1",
            status: "completed",
            rawOutput: { stdout: "/workspace\n", stderr: "" },
            text: "pwd (completed)",
          };
          yield {
            type: "tool_call",
            tag: "tool_call",
            toolCallId: "call_mcp_1",
            kind: "other",
            status: "in_progress",
            title: "MCP Tool memory_search",
            rawInput: {
              ServerName: "openclaw-memory",
              ToolName: "memory_search",
              Arguments: { query: "toolbox" },
            },
            text: "MCP Tool memory_search (in_progress)",
          };
          yield {
            type: "tool_call",
            tag: "tool_call_update",
            toolCallId: "call_mcp_1",
            status: "failed",
            rawOutput: { error: "index unavailable" },
            text: "MCP Tool memory_search (failed)",
          };
          yield {
            type: "text_delta",
            stream: "output",
            text: "Checked pwd; memory search failed.",
          };
        })(),
        result: Promise.resolve({ status: "completed", stopReason: "end_turn" }),
      }));

      try {
        const result = await runInHarnessToolAuthorityForTest(fixture.input, "acpx", (admitted) =>
          runAcpHarnessAttempt({
            input: admitted,
            runtime,
            agent: "antigravity",
            harnessId: "acp-antigravity",
            label: "Google Antigravity",
            command: ["agy", "acp"],
            generationSignal: new AbortController().signal,
          }),
        );

        expect(result.terminal).toEqual({ kind: "ok" });
        expect(prompts).toHaveLength(1);
        expect(result.toolMetas).toEqual([
          expect.objectContaining({ toolCallId: "call_bash_1", toolName: "bash", isError: false }),
          expect.objectContaining({
            toolCallId: "call_mcp_1",
            toolName: "openclaw-memory.memory_search",
            isError: true,
          }),
        ]);

        const toolEvents = liveGlobalEvents.filter((event) => event.stream === "tool");
        expect(toolEvents.map((event) => [event.data.phase, event.data.name])).toEqual([
          ["start", "bash"],
          ["result", "bash"],
          ["start", "openclaw-memory.memory_search"],
          ["result", "openclaw-memory.memory_search"],
        ]);
        expect(toolEvents[0]).toMatchObject({
          agentId: "main",
          sessionKey: fixture.target.sessionKey,
          sessionId: fixture.target.sessionId,
          data: { commandBearing: true, args: expect.objectContaining({ command: "pwd" }) },
        });
        expect(toolEvents[3]?.data).toMatchObject({
          status: "failed",
          isError: true,
        });

        const itemEvents = liveGlobalEvents.filter((event) => event.stream === "item");
        expect(
          itemEvents.map((event) => [event.data.phase, event.data.status, event.data.name]),
        ).toEqual([
          ["start", "running", "bash"],
          ["end", "completed", "bash"],
          ["start", "running", "openclaw-memory.memory_search"],
          ["end", "failed", "openclaw-memory.memory_search"],
        ]);
        expect(liveCallbackEvents.map((event) => event.stream)).toEqual(
          liveGlobalEvents.map((event) => event.stream),
        );

        const entries = await readVisibleSessionTranscriptMessageEntries(fixture.target);
        expect(
          entries.map((entry) => {
            if (entry.role === "assistant") {
              const firstBlock =
                "content" in entry.message && Array.isArray(entry.message.content)
                  ? entry.message.content[0]
                  : undefined;
              const blockType =
                firstBlock && typeof firstBlock === "object" && "type" in firstBlock
                  ? String(firstBlock.type)
                  : "text";
              return `assistant:${blockType}`;
            }
            return entry.role;
          }),
        ).toEqual([
          "user",
          "assistant:toolCall",
          "toolResult",
          "assistant:toolCall",
          "toolResult",
          "assistant:text",
        ]);
        expect(entries.at(-1)?.idempotencyKey).toBe(result.assistantTranscriptIdempotencyKey);
        expect(
          entries
            .slice(1, -1)
            .every(
              (entry) =>
                (Reflect.get(entry.message, "__openclaw") as { runId?: string } | undefined)
                  ?.runId === fixture.input.runId,
            ),
        ).toBe(true);
      } finally {
        unsubscribe();
        fixture.close();
      }
    });
  });

  it("reconciles pending tools across turns as unknown outcomes without replaying turn 1 tools on turn 2", async () => {
    await withOpenClawTestState({ label: "acpx-tool-multiturn" }, async (state) => {
      const sessionId = "session-multiturn";
      const run1 = randomUUID();
      const liveRun1Events: AgentEventPayload[] = [];
      const unsubscribeRun1 = onAgentEvent((event) => {
        if (event.runId === run1) {
          liveRun1Events.push(event);
        }
      });
      const fixture1 = await createAttemptFixture({
        stateDir: state.stateDir,
        sessionsDir: state.sessionsDir(),
        workspaceDir: state.workspaceDir,
        prompt: "Turn 1",
        runId: run1,
        sessionId,
      });
      const scripted = createScriptedRuntime((turn) => {
        if (turn.text.includes("Turn 1")) {
          return {
            events: (async function* () {
              yield {
                type: "tool_call",
                tag: "tool_call",
                toolCallId: "call_open",
                kind: "read",
                status: "in_progress",
                title: "File README.md",
                text: "File README.md",
              };
              yield { type: "text_delta", stream: "output", text: "Turn 1 complete." };
            })(),
            result: Promise.resolve({ status: "completed", stopReason: "end_turn" }),
          };
        }
        return {
          events: (async function* () {
            yield { type: "text_delta", stream: "output", text: "Turn 2 complete." };
          })(),
          result: Promise.resolve({ status: "completed", stopReason: "end_turn" }),
        };
      });

      let fixture1Closed = false;
      const closeFixture1 = () => {
        if (!fixture1Closed) {
          fixture1Closed = true;
          fixture1.close();
        }
      };

      try {
        const res1 = await runInHarnessToolAuthorityForTest(fixture1.input, "acpx", (admitted) =>
          runAcpHarnessAttempt({
            input: admitted,
            runtime: scripted.runtime,
            agent: "antigravity",
            harnessId: "acp-antigravity",
            label: "Google Antigravity",
            command: ["agy", "acp"],
            generationSignal: new AbortController().signal,
          }),
        );
        expect(res1.terminal).toEqual({ kind: "ok" });
        expect(res1.toolMetas).toEqual([
          expect.objectContaining({ toolCallId: "call_open", toolName: "read" }),
        ]);
        expect(res1.toolMetas[0]?.isError).toBeUndefined();
        const run1ItemEnd = liveRun1Events.find(
          (event) => event.stream === "item" && event.data.phase === "end",
        );
        expect(run1ItemEnd?.data).toMatchObject({
          toolCallId: "call_open",
          name: "read",
          phase: "end",
          summary: "Outcome unknown",
        });
        expect(run1ItemEnd?.data.status).toBeUndefined();
        const run1Entries = await readVisibleSessionTranscriptMessageEntries(fixture1.target);
        const openResultEntry = run1Entries.find((entry) => entry.role === "toolResult");
        expect(openResultEntry?.message).toMatchObject({
          role: "toolResult",
          toolCallId: "call_open",
          toolName: "read",
          isError: true,
          details: {
            status: "unknown",
            outcomeUnknown: true,
            reason: "missing_tool_result",
            openclawSyntheticMissingToolResult: true,
          },
          __openclaw: {
            toolOutput: {
              source: "execution",
              modelInput: "unverified",
              outcome: "unknown",
            },
          },
        });
        closeFixture1();

        const run2 = randomUUID();
        const fixture2 = await createAttemptFixture({
          stateDir: state.stateDir,
          sessionsDir: state.sessionsDir(),
          workspaceDir: state.workspaceDir,
          prompt: "Turn 2",
          runId: run2,
          sessionId,
        });
        try {
          const res2 = await runInHarnessToolAuthorityForTest(fixture2.input, "acpx", (admitted) =>
            runAcpHarnessAttempt({
              input: admitted,
              runtime: scripted.runtime,
              agent: "antigravity",
              harnessId: "acp-antigravity",
              label: "Google Antigravity",
              command: ["agy", "acp"],
              generationSignal: new AbortController().signal,
            }),
          );
          expect(res2.terminal).toEqual({ kind: "ok" });
          expect(scripted.prompts[1]).not.toContain("Conversation context before this turn:");
          expect(scripted.prompts[1]).not.toContain("call_open");
        } finally {
          fixture2.close();
        }
      } finally {
        unsubscribeRun1();
        closeFixture1();
      }
    });
  });

  it("persists observed terminal tool pairs when the enclosing ACP turn fails without replaying them on the next turn", async () => {
    await withOpenClawTestState({ label: "acpx-tool-failed-turn" }, async (state) => {
      const sessionId = "session-failed-turn";
      const run1 = randomUUID();
      const liveEvents: AgentEventPayload[] = [];
      const unsubscribe = onAgentEvent((event) => {
        if (event.runId === run1) {
          liveEvents.push(event);
        }
      });
      const fixture1 = await createAttemptFixture({
        stateDir: state.stateDir,
        sessionsDir: state.sessionsDir(),
        workspaceDir: state.workspaceDir,
        prompt: "Run pwd before crashing",
        runId: run1,
        sessionId,
      });
      const scripted = createScriptedRuntime((turn) => {
        if (turn.text.includes("Run pwd before crashing")) {
          return {
            events: (async function* () {
              yield {
                type: "tool_call",
                tag: "tool_call",
                toolCallId: "call_done",
                kind: "execute",
                status: "in_progress",
                title: "pwd",
                rawInput: { CommandLine: "pwd" },
                text: "pwd (in_progress)",
              };
              yield {
                type: "tool_call",
                tag: "tool_call_update",
                toolCallId: "call_done",
                status: "completed",
                rawOutput: { stdout: "/workspace\n", stderr: "" },
                text: "pwd (completed)",
              };
              yield {
                type: "tool_call",
                tag: "tool_call",
                toolCallId: "call_inflight",
                kind: "read",
                status: "in_progress",
                title: "File notes.md",
                text: "File notes.md",
              };
            })(),
            result: Promise.resolve({
              status: "failed",
              error: { code: "RUNTIME_ERROR", message: "backend disconnected" },
            }),
          };
        }
        return {
          events: (async function* () {
            yield { type: "text_delta", stream: "output", text: "Recovered on turn 2." };
          })(),
          result: Promise.resolve({ status: "completed", stopReason: "end_turn" }),
        };
      });

      let fixture1Closed = false;
      const closeFixture1 = () => {
        if (!fixture1Closed) {
          fixture1Closed = true;
          fixture1.close();
        }
      };

      try {
        const res1 = await runInHarnessToolAuthorityForTest(fixture1.input, "acpx", (admitted) =>
          runAcpHarnessAttempt({
            input: admitted,
            runtime: scripted.runtime,
            agent: "antigravity",
            harnessId: "acp-antigravity",
            label: "Google Antigravity",
            command: ["agy", "acp"],
            generationSignal: new AbortController().signal,
          }),
        );
        expect(res1.terminal.kind).toBe("failed");
        expect(res1.itemLifecycle).toEqual({
          startedCount: 2,
          completedCount: 1,
          activeCount: 0,
        });

        const inflightItemEnd = liveEvents.find(
          (event) =>
            event.stream === "item" &&
            event.data.phase === "end" &&
            event.data.toolCallId === "call_inflight",
        );
        expect(inflightItemEnd?.data).toMatchObject({
          toolCallId: "call_inflight",
          name: "read",
          phase: "end",
          summary: "Outcome unknown",
        });
        expect(inflightItemEnd?.data.status).toBeUndefined();

        const entriesAfterFailure = await readVisibleSessionTranscriptMessageEntries(
          fixture1.target,
        );
        expect(entriesAfterFailure.map((entry) => entry.role)).toEqual([
          "user",
          "assistant",
          "toolResult",
        ]);
        expect(entriesAfterFailure[1]?.message).toMatchObject({
          role: "assistant",
          content: [{ type: "toolCall", id: "call_done", name: "bash" }],
        });
        expect(entriesAfterFailure[2]?.message).toMatchObject({
          role: "toolResult",
          toolCallId: "call_done",
          toolName: "bash",
          isError: false,
          content: [{ type: "text", text: "/workspace\n" }],
        });
        expect(res1.messagesSnapshot.map((message) => message.role)).toEqual([
          "user",
          "assistant",
          "toolResult",
        ]);
        closeFixture1();

        const run2 = randomUUID();
        const fixture2 = await createAttemptFixture({
          stateDir: state.stateDir,
          sessionsDir: state.sessionsDir(),
          workspaceDir: state.workspaceDir,
          prompt: "Continue after failure",
          runId: run2,
          sessionId,
        });
        try {
          const res2 = await runInHarnessToolAuthorityForTest(fixture2.input, "acpx", (admitted) =>
            runAcpHarnessAttempt({
              input: admitted,
              runtime: scripted.runtime,
              agent: "antigravity",
              harnessId: "acp-antigravity",
              label: "Google Antigravity",
              command: ["agy", "acp"],
              generationSignal: new AbortController().signal,
            }),
          );
          expect(res2.terminal).toEqual({ kind: "ok" });
          expect(scripted.prompts[1]).not.toContain("Conversation context before this turn:");
          expect(scripted.prompts[1]).not.toContain("call_done");
        } finally {
          fixture2.close();
        }
      } finally {
        unsubscribe();
        closeFixture1();
      }
    });
  });

  it("fences tool events and commits no partial tool rows when host authority is revoked", async () => {
    await withOpenClawTestState({ label: "acpx-tool-revoked" }, async (state) => {
      const runId = randomUUID();
      const fixture = await createAttemptFixture({
        stateDir: state.stateDir,
        sessionsDir: state.sessionsDir(),
        workspaceDir: state.workspaceDir,
        prompt: "Revoke mid-turn",
        runId,
      });
      const events: AgentEventPayload[] = [];
      const unsubscribe = onAgentEvent((event) => {
        if (event.runId === runId && event.stream === "tool") {
          events.push(event);
        }
      });
      const gate = createDeferred<void>();
      const { runtime } = createScriptedRuntime(() => ({
        events: (async function* () {
          yield {
            type: "tool_call",
            tag: "tool_call",
            toolCallId: "call_revoked",
            kind: "execute",
            status: "in_progress",
            title: "pwd",
            rawInput: { CommandLine: "pwd" },
            text: "pwd",
          };
          await gate.promise;
          yield {
            type: "tool_call",
            tag: "tool_call_update",
            toolCallId: "call_revoked",
            status: "completed",
            rawOutput: { stdout: "/tmp" },
            text: "completed",
          };
        })(),
        result: gate.promise.then(() => ({ status: "completed", stopReason: "end_turn" })),
      }));

      try {
        const attempt = runInHarnessToolAuthorityForTest(fixture.input, "acpx", (admitted) =>
          runAcpHarnessAttempt({
            input: admitted,
            runtime,
            agent: "antigravity",
            harnessId: "acp-antigravity",
            label: "Google Antigravity",
            command: ["agy", "acp"],
            generationSignal: new AbortController().signal,
          }),
        );
        await expect.poll(() => events.length).toBe(1);
        fixture.close();
        gate.resolve();
        const result = await attempt;
        expect(result.terminal.kind).toBe("failed");
        expect(events).toHaveLength(1);
        const entries = await readVisibleSessionTranscriptMessageEntries(fixture.target);
        expect(entries.map((entry) => entry.role)).toEqual(["user"]);
      } finally {
        gate.resolve();
        unsubscribe();
        fixture.close();
      }
    });
  });

  it("commits no observed terminal tool rows after host authority is revoked before turn failure", async () => {
    await withOpenClawTestState({ label: "acpx-tool-revoked-completed" }, async (state) => {
      const runId = randomUUID();
      const fixture = await createAttemptFixture({
        stateDir: state.stateDir,
        sessionsDir: state.sessionsDir(),
        workspaceDir: state.workspaceDir,
        prompt: "Revoke after tool completes",
        runId,
      });
      const events: AgentEventPayload[] = [];
      const unsubscribe = onAgentEvent((event) => {
        if (event.runId === runId && event.stream === "tool") {
          events.push(event);
        }
      });
      const gate = createDeferred<void>();
      const { runtime } = createScriptedRuntime(() => ({
        events: (async function* () {
          yield {
            type: "tool_call",
            tag: "tool_call",
            toolCallId: "call_done_before_revoke",
            kind: "execute",
            status: "completed",
            title: "pwd",
            rawInput: { CommandLine: "pwd" },
            rawOutput: { stdout: "/workspace\n" },
            text: "pwd (completed)",
          };
          await gate.promise;
        })(),
        result: gate.promise.then(() => ({
          status: "failed" as const,
          error: { code: "RUNTIME_ERROR", message: "failed after revoke" },
        })),
      }));

      try {
        const attempt = runInHarnessToolAuthorityForTest(fixture.input, "acpx", (admitted) =>
          runAcpHarnessAttempt({
            input: admitted,
            runtime,
            agent: "antigravity",
            harnessId: "acp-antigravity",
            label: "Google Antigravity",
            command: ["agy", "acp"],
            generationSignal: new AbortController().signal,
          }),
        );
        await expect.poll(() => events.length).toBe(2);
        fixture.close();
        gate.resolve();
        const result = await attempt;
        expect(result.terminal.kind).toBe("failed");
        const entries = await readVisibleSessionTranscriptMessageEntries(fixture.target);
        expect(entries.map((entry) => entry.role)).toEqual(["user"]);
      } finally {
        gate.resolve();
        unsubscribe();
        fixture.close();
      }
    });
  });
});
