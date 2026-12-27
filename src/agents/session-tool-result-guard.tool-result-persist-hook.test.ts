import fs from "node:fs/promises";
import path from "node:path";
import type { AgentMessage } from "openclaw/plugin-sdk/agent-core";
import { SessionManager } from "openclaw/plugin-sdk/agent-sessions";
import { upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { closeOpenClawAgentDatabasesForTest } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { makeTextToolResult } from "../../test/helpers/text-tool-result.js";
import { makeUserMessage } from "../../test/helpers/user-message.js";
import { projectAgentHistoryActivity } from "../infra/agent-activity-events.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { applyInputProvenanceToUserMessage } from "../sessions/input-provenance.js";
import {
  onInternalSessionTranscriptUpdate,
  type InternalSessionTranscriptUpdate,
} from "../sessions/transcript-events.js";
import { attachRuntimeUserTurnTranscriptContext } from "../sessions/user-turn-transcript-runtime-context.js";
import type { UserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.js";
import { toWorkerTranscriptMessage } from "../worker/transcript-message.js";
import { guardSessionManager } from "./session-tool-result-guard-wrapper.js";
import { installSessionToolResultGuard } from "./session-tool-result-guard.js";
import { capToolResultForPersistence } from "./session-tool-result-guard.payload.js";
import {
  getSteeringMessageIdentity,
  setSteeringMessageIdentity,
} from "./sessions/steering-message-identity.js";
import { makeAgentAssistantMessage } from "./test-helpers/agent-message-fixtures.js";

type ToolResultMessage = Extract<AgentMessage, { role: "toolResult" }>;
type PersistedToolResultMessage = ToolResultMessage & { details: Record<string, unknown> };
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

afterEach(resetGlobalHookRunner);

const createGuardedSession = () =>
  guardSessionManager(SessionManager.inMemory(), { agentId: "main", sessionKey: "main" });
function appendToolResultDetails(
  sm: SessionManager,
  details: Record<string, unknown>,
  text = "visible output stays small",
  toolName = "exec",
) {
  sm.appendMessage(
    makeAgentAssistantMessage({
      content: [{ type: "toolCall", id: "call_1", name: toolName, arguments: {} }],
    }),
  );
  sm.appendMessage({ ...makeTextToolResult("call_1", "", text, false, 1), details });
}
function hasRecordDetails(message: ToolResultMessage): message is PersistedToolResultMessage {
  return (
    typeof message.details === "object" &&
    message.details !== null &&
    !Array.isArray(message.details)
  );
}
function requirePersistedToolResult(sm: SessionManager) {
  const message = sm
    .getEntries()
    .flatMap((entry) => (entry.type === "message" ? [entry.message] : []))
    .find((item) => item.role === "toolResult");
  if (!message || !hasRecordDetails(message)) {
    throw new Error("expected persisted toolResult with object details");
  }
  return message;
}
const toolResultText = (message: ToolResultMessage) =>
  message.content.find((block) => block.type === "text")?.text;

function installHook(
  hookName: "tool_result_persist" | "before_message_write",
  handler: (event: { message: AgentMessage }) => { message: AgentMessage } | undefined,
) {
  const registry = createEmptyPluginRegistry();
  registry.typedHooks.push({ pluginId: "persist-fixture", hookName, handler, source: "test" });
  initializeGlobalHookRunner(registry);
}

function expectPersistedToolResultTextCapped(sm: SessionManager) {
  const text = toolResultText(requirePersistedToolResult(sm));
  expect(text?.length).toBeLessThanOrEqual(120);
  expect(text).toContain("chars omitted");
}
function expectPersistedToolResultDetailsCapped(sm: SessionManager) {
  const { details } = requirePersistedToolResult(sm);
  expect(details.persistedDetailsTruncated).toBe(true);
  expect(details.aggregated).toBeUndefined();
  expect(Buffer.byteLength(JSON.stringify(details), "utf8")).toBeLessThan(8_192);
}

describe("session persistence hooks", () => {
  it("caps text and details expanded by before_message_write", () => {
    installHook("before_message_write", ({ message }) =>
      message.role === "toolResult"
        ? {
            message: {
              ...message,
              content: [{ type: "text", text: "y".repeat(5000) }],
              details: { status: "completed", aggregated: "x".repeat(150000) },
            },
          }
        : undefined,
    );
    const sm = guardSessionManager(SessionManager.inMemory(), {
      agentId: "main",
      sessionKey: "main",
      contextWindowTokens: 100,
    });
    appendToolResultDetails(sm, { big: "x".repeat(10_000) }, "ok", "read");
    expectPersistedToolResultTextCapped(sm);
    expectPersistedToolResultDetailsCapped(sm);
  });

  it("keeps logging patterns out of tool persistence", () => {
    const customSecret = "customsecret=abcdef1234567890ghij";
    const sm = guardSessionManager(SessionManager.inMemory(), {
      agentId: "main",
      sessionKey: "main",
      config: { logging: { redactPatterns: [String.raw`customsecret=([^\s]+)`] } },
    });
    appendToolResultDetails(sm, { diagnostic: customSecret }, customSecret);
    const toolResult = requirePersistedToolResult(sm);
    expect(toolResult.details).toEqual({ diagnostic: customSecret });
    expect(toolResultText(toolResult)).toBe(customSecret);
  });

  it("preserves retained structured fields in fallback oversized details summaries", () => {
    const tokenValue = "fallback-token-abcdefghijklmnopqrstuv";
    const spill = Object.freeze({
      path: "/tmp/web-fetch-output",
      chars: 2_000_000,
      truncated: true,
    });
    const sm = createGuardedSession();
    appendToolResultDetails(sm, {
      status: { state: "completed", token: tokenValue },
      sessionId: "exec-1",
      cwd: "/tmp/".concat("workspace/".repeat(400)),
      name: "oversized fallback command ".repeat(200),
      success: true,
      disabled: false,
      unavailable: false,
      error: "upstream unavailable",
      spill,
      aggregated: "x".repeat(120_000),
      tail: "tail ".repeat(800),
      sessions: Array.from({ length: 10 }, (_, i) => ({
        sessionId: `proc-${i}`,
        status: "completed",
        command: `node script-${i}.js ${"x".repeat(6_000)}`,
      })),
    });

    const toolResult = requirePersistedToolResult(sm);
    const details = toolResult.details;
    const serialized = JSON.stringify(details);
    expect(details.persistedDetailsTruncated).toBe(true);
    expect(details.finalDetailsTruncated).toBe(true);
    expect(details).toMatchObject({ success: true, disabled: false, unavailable: false });
    expect(details.error).toBe("upstream unavailable");
    expect(details.status).toMatchObject({ token: tokenValue });
    expect(details.spill).toEqual(spill);
    expect(serialized).toContain(tokenValue);
  });

  it("retains only core command exit facts from an oversized dispatcher payload", () => {
    const output = "draft".repeat(9_000);
    for (const source of ["openclaw", "mcp"]) {
      const tool = { id: source + ":core:exec", source, name: "exec" };
      const receipt = {
        ...makeTextToolResult("review", "dispatch_action", "draft", false, 1),
        details: {
          tool,
          result: {
            details: { status: "completed", exitCode: 2, exitReason: "exit", aggregated: output },
          },
        },
      };
      const saved = capToolResultForPersistence(receipt, 2_000);
      expect(saved).toMatchObject({ isError: false, details: { persistedDetailsTruncated: true } });
      expect(JSON.stringify(saved)).not.toContain(output);
      if (source === "openclaw") {
        expect(saved).toMatchObject({
          details: {
            tool,
            result: { details: { status: "completed", exitCode: 2, exitReason: "exit" } },
          },
        });
      } else {
        expect(saved).not.toHaveProperty("details.result");
      }
    }
  });

  it("retains a matched command exit through the asynchronous session guard", async () => {
    const session = createGuardedSession();
    await session.appendMessageAsync(
      makeAgentAssistantMessage({
        content: [
          { type: "toolCall", id: "matched", name: "process", arguments: { action: "poll" } },
        ],
      }),
    );
    await session.appendMessageAsync({
      ...makeTextToolResult("matched", "process", "check complete", false, 2),
      details: {
        status: "completed",
        sessionId: "job",
        exitCode: 2,
        exitReason: "exit",
        aggregated: "x".repeat(20_000),
      },
    });
    const saved = requirePersistedToolResult(session);
    expect(saved.details).toMatchObject({
      exitCode: 2,
      exitReason: "exit",
      persistedDetailsTruncated: true,
    });
    expect(saved.details).not.toHaveProperty("aggregated");
    expect(
      projectAgentHistoryActivity([{ messageId: "completed", message: saved }])[0]?.items,
    ).toMatchObject([{ name: "process", status: "failed" }]);
  });

  it("preserves direct command exit reasons without retaining oversized output", () => {
    const aggregated = "line".repeat(9_000);
    for (const [name, exitReason, status] of [
      ["exec", "exit", "failed"],
      ["bash", "manual-cancel", "completed"],
      ["process", "exit", "failed"],
      ["process", "manual-cancel", undefined],
    ] as const) {
      const message = {
        ...makeTextToolResult("check", name, "draft", false, 1),
        details: { status: "completed", sessionId: "job", exitReason, exitCode: 2, aggregated },
      };
      const saved = capToolResultForPersistence(message, 2_000);
      expect(saved).toMatchObject({ isError: false, details: { exitReason, exitCode: 2 } });
      expect(JSON.stringify(saved)).not.toContain(aggregated);
      const page = projectAgentHistoryActivity([{ messageId: "result", message: saved }]);
      expect(page[0]?.items).toMatchObject(status ? [{ name, status }] : []);
    }
  });

  it("caps oversized toolResult details without serializing the original payload", () => {
    const sm = createGuardedSession();
    const oversizedDetails = { aggregated: "x".repeat(200_000) };
    const originalStringify = JSON.stringify;
    const stringifySpy = vi.spyOn(JSON, "stringify").mockImplementation((value, ...args) => {
      if (value === oversizedDetails) {
        throw new Error("unbounded original details stringify");
      }
      return originalStringify(value, ...args);
    });

    try {
      appendToolResultDetails(sm, oversizedDetails);
    } finally {
      stringifySpy.mockRestore();
    }

    const toolResult = requirePersistedToolResult(sm);
    expect(toolResultText(toolResult)).toBe("visible output stays small");
    expectPersistedToolResultDetailsCapped(sm);
  });

  it("caps wide toolResult details without materializing every entry up front", () => {
    const sm = createGuardedSession();
    const wideDetails: Record<string, unknown> = {
      status: "completed",
      sessionId: "exec-wide",
    };
    for (let index = 0; index < 20_000; index += 1) {
      wideDetails[`debug_${index}`] = `value-${index}`;
    }
    const originalEntries = Object.entries;
    const originalKeys = Object.keys;
    const entriesSpy = vi.spyOn(Object, "entries").mockImplementation((value) => {
      if (value === wideDetails) {
        throw new Error("wide details entries materialized");
      }
      return originalEntries(value);
    });
    const keysSpy = vi.spyOn(Object, "keys").mockImplementation((value) => {
      if (value === wideDetails) {
        throw new Error("wide details keys materialized");
      }
      return originalKeys(value);
    });

    try {
      appendToolResultDetails(sm, wideDetails);
    } finally {
      entriesSpy.mockRestore();
      keysSpy.mockRestore();
    }

    const toolResult = requirePersistedToolResult(sm);
    const details = toolResult.details;
    expect(details.persistedDetailsTruncated).toBe(true);
    expect(details.originalDetailKeys).toContain("status");
    expect(details.originalDetailKeys).toContain("sessionId");
    expect(details.originalDetailKeys).toContain("debug_0");
  });

  it("keeps how a verbose command ended and how long it took", () => {
    const sm = createGuardedSession();
    const outcome = { status: "failed", exitCode: null, durationMs: 21_000, timedOut: true };
    appendToolResultDetails(sm, { ...outcome, aggregated: "x".repeat(10_000) });
    expectPersistedToolResultDetailsCapped(sm);
    expect(requirePersistedToolResult(sm).details).toMatchObject(outcome);
  });

  it("caps oversized details returned by tool_result_persist", () => {
    const hookDetails = { aggregated: "x".repeat(20_000) };
    installHook("tool_result_persist", ({ message }) =>
      message.role === "toolResult" ? { message: { ...message, details: hookDetails } } : undefined,
    );
    const sm = createGuardedSession();
    appendToolResultDetails(sm, { big: "x".repeat(10_000) }, "ok", "read");
    expectPersistedToolResultDetailsCapped(sm);
  });

  it("keeps the original tool result when a hook returns a non-message replacement", () => {
    installHook("tool_result_persist", () => ({
      message: "not-a-message" as unknown as AgentMessage,
    }));
    const sm = createGuardedSession();
    appendToolResultDetails(sm, { status: "ok" }, "ok", "read");
    const toolResult = requirePersistedToolResult(sm);
    expect(toolResult.role).toBe("toolResult");
    expect(toolResultText(toolResult)).toBe("ok");
  });

  describe("saves the full text of a result a hook expands", () => {
    const huge = `${"hook row\n".repeat(20_000)}HOOK-END`;
    const expand = ({ message }: { message: AgentMessage }) =>
      message.role === "toolResult"
        ? { message: { ...message, content: [{ type: "text" as const, text: huge }] } }
        : undefined;
    const callRead = makeAgentAssistantMessage({
      content: [{ type: "toolCall", id: "call_1", name: "read", arguments: {} }],
      stopReason: "toolUse",
    });
    const boundedSession = () =>
      guardSessionManager(SessionManager.inMemory(), {
        agentId: "main",
        sessionKey: "main",
        contextWindowTokens: 16_000,
      });
    async function expectFullOutputSaved(sm: SessionManager) {
      const stored = requirePersistedToolResult(sm);
      const spill = stored.details.spill;
      const file =
        typeof spill === "object" && spill !== null && "path" in spill ? String(spill.path) : "";
      onTestFinished(() => fs.rm(file, { force: true }));
      expect(toolResultText(stored)?.length).toBeLessThan(huge.length);
      expect(toolResultText(stored)).toContain(`Full output: ${file}`);
      expect(toolResultText(stored)).toMatch(/HOOK-END/u);
      expect(await fs.readFile(file, "utf8")).toContain(huge);
    }

    it.each(["tool_result_persist", "before_message_write"] as const)("%s", async (hookName) => {
      installHook(hookName, expand);
      const sm = boundedSession();
      await sm.appendMessageAsync(callRead);
      await sm.appendMessageAsync(makeTextToolResult("call_1", "read", "ok", false, 1));
      await expectFullOutputSaved(sm);
    });

    it("synthesized result for a missing call", async () => {
      installHook("tool_result_persist", expand);
      const sm = boundedSession();
      await sm.appendMessageAsync(callRead);
      await sm.flushPendingToolResultsAsync?.();
      await expectFullOutputSaved(sm);
    });

    it("result recorded without a hook", async () => {
      const sm = boundedSession();
      await sm.appendMessageAsync(callRead);
      await sm.appendMessageAsync(makeTextToolResult("call_1", "read", huge, false, 1));
      await expectFullOutputSaved(sm);
    });
  });

  it("refreshes skipped write hooks when reusing a session manager", () => {
    installHook("before_message_write", ({ message }) =>
      message.role === "user" ? { message: { ...message, content: "hooked" } } : undefined,
    );
    const sm = SessionManager.inMemory();
    for (const skipBeforeMessageWriteHooks of [true, false, true]) {
      guardSessionManager(sm, { skipBeforeMessageWriteHooks });
      sm.appendMessage(makeUserMessage("original", 1));
    }
    expect(
      sm
        .getEntries()
        .flatMap((entry) =>
          entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : [],
        ),
    ).toEqual(["original", "hooked", "original"]);
  });
});

const call = makeAgentAssistantMessage({
  content: [{ type: "toolCall", id: "call_order", name: "read", arguments: {} }],
  stopReason: "toolUse",
});
const result = makeTextToolResult("call_order", "read", "success", false, 1);
const entries = (manager: SessionManager) =>
  manager.getEntries().filter((entry) => entry.type === "message");

describe("tool-result persistence ordering", () => {
  it("tracks a committed assistant call even when its callback throws", () => {
    const manager = SessionManager.inMemory();
    const guard = installSessionToolResultGuard(manager, {
      onMessagePersisted(message) {
        if (message.role === "assistant") {
          throw new Error("assistant callback failed after commit");
        }
      },
    });
    expect(() => manager.appendMessage(call)).toThrow("assistant callback failed after commit");
    expect(guard.getPendingIds()).toEqual(["call_order"]);
    guard.flushPendingToolResults();
    expect(entries(manager)).toMatchObject([
      { message: call },
      { message: { role: "toolResult", toolCallId: "call_order", isError: true } },
    ]);
  });

  it("does not repair a committed result during a reentrant user append", () => {
    const manager = SessionManager.inMemory();
    const guard = installSessionToolResultGuard(manager, {
      onMessagePersisted(message) {
        if (message.role === "toolResult" && !message.isError) {
          manager.appendMessage(makeUserMessage("next message", 1));
        }
      },
    });
    manager.appendMessage(call);
    manager.appendMessage(result);
    guard.flushPendingToolResults();
    expect(guard.getPendingIds()).toEqual([]);
    expect(
      entries(manager).flatMap(({ message }) => (message.role === "toolResult" ? [message] : [])),
    ).toEqual([result]);
  });

  it("keeps an uncommitted result pending when the raw append fails", () => {
    const manager = SessionManager.inMemory();
    const append = manager.appendMessageWithTranscriptAnchor.bind(manager);
    const spy = vi
      .spyOn(manager, "appendMessageWithTranscriptAnchor")
      .mockImplementation((message, options) => {
        if (message.role === "toolResult" && !message.isError) {
          throw new Error("append failed before commit");
        }
        return append(message, options);
      });
    try {
      const guard = installSessionToolResultGuard(manager);
      manager.appendMessage(call);
      expect(() => manager.appendMessage(result)).toThrow("append failed before commit");
      expect(guard.getPendingIds()).toEqual(["call_order"]);
      guard.flushPendingToolResults();
      expect(entries(manager)).toMatchObject([
        { message: call },
        { message: { role: "toolResult", toolCallId: "call_order", isError: true } },
      ]);
    } finally {
      spy.mockRestore();
    }
  });
});

const listeners: Array<() => void> = [];
afterEach(() => {
  for (const unsubscribe of listeners.splice(0)) {
    unsubscribe();
  }
  closeOpenClawAgentDatabasesForTest();
});
async function openPersistedSessionManager() {
  const root = tempDirs.make("openclaw-transcript-visibility-");
  const target = {
    agentId: "main",
    sessionId: "visibility-session",
    sessionKey: "agent:main:visibility-session",
    storePath: path.join(root, "openclaw-agent.sqlite"),
  };
  await upsertSessionEntry({ ...target, entry: { sessionId: target.sessionId, updatedAt: 1 } });
  return { target, sessionManager: SessionManager.open(target, root) };
}
const assistantText = (text: string, timestamp: number) =>
  makeAgentAssistantMessage({ content: [{ type: "text", text }], timestamp });

describe("guardSessionManager transcript visibility", () => {
  it("keeps progress refreshes in model context while hiding transcript updates", async () => {
    const updates: InternalSessionTranscriptUpdate[] = [];
    listeners.push(onInternalSessionTranscriptUpdate((update) => updates.push(update)));
    const { sessionManager, target } = await openPersistedSessionManager();
    const guarded = guardSessionManager(sessionManager, {
      agentId: target.agentId,
      sessionKey: target.sessionKey,
      trigger: "user",
      inputProvenance: { kind: "internal_system", sourceTool: "progress_card_refresh" },
    });
    guarded.appendMessage(makeUserMessage("Review the worker result", 1));
    guarded.appendMessage(
      makeAgentAssistantMessage({
        content: [{ type: "toolCall", id: "read-result", name: "read", arguments: {} }],
        stopReason: "toolUse",
        timestamp: 2,
      }),
    );
    guarded.appendMessage(
      makeTextToolResult("read-result", "read", "The regression is fixed", false, 3),
    );
    guarded.appendMessage(assistantText("The repair passed validation", 4));
    const persisted = SessionManager.open(target).buildSessionContext().messages;
    expect(persisted).toMatchObject([
      { role: "user", content: "Review the worker result" },
      { role: "assistant", content: [{ type: "toolCall", id: "read-result" }] },
      { role: "toolResult", content: [{ type: "text", text: "The regression is fixed" }] },
      { role: "assistant", content: [{ type: "text", text: "The repair passed validation" }] },
    ]);
    expect(persisted.map((message) => Reflect.get(message, "display"))).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect(updates.length).toBeGreaterThan(0);
    expect(updates.every(({ message }) => Reflect.get(message!, "display") === false)).toBe(true);
  });

  it("preserves per-message provenance and run visibility across reused runs", async () => {
    const { sessionManager, target } = await openPersistedSessionManager();
    const childProvenance = {
      kind: "inter_session" as const,
      sourceTool: "  sessions_send\t",
      sourceRole: "subagent" as const,
    };
    guardSessionManager(sessionManager, { runId: "human-run" }).appendMessage(
      applyInputProvenanceToUserMessage(
        makeUserMessage("Worker finished the reproduction", 1),
        childProvenance,
      ),
    );
    sessionManager.appendMessage(assistantText("I found the cause of your bug", 2));
    guardSessionManager(sessionManager, {
      runId: "coordination-run",
      inputProvenance: childProvenance,
    }).appendMessage(
      applyInputProvenanceToUserMessage(makeUserMessage("Answer my follow-up", 3), {
        kind: "external_user",
      }),
    );
    sessionManager.appendMessage(assistantText("Report received", 4));
    guardSessionManager(sessionManager, {
      runId: "completion-run",
      inputProvenance: { ...childProvenance, sourceTool: "subagent_announce" },
    }).appendMessage(assistantText("Your bug is fixed and tested", 5));
    guardSessionManager(sessionManager, {
      runId: "private-completion-run",
      privateCompletion: true,
      inputProvenance: { ...childProvenance, sourceTool: "subagent_settle" },
    }).appendMessage(assistantText("I sent the reviewed outcome to the requester", 6));
    guardSessionManager(sessionManager, { runId: "next-human-run" }).appendMessage(
      assistantText("The next user answer remains visible", 7),
    );
    const messages = SessionManager.open(target).buildSessionContext().messages;
    expect(messages).toHaveLength(6);
    expect(messages.map((message) => Reflect.get(message, "display") === false)).toEqual([
      true,
      false,
      false,
      true,
      false,
      false,
    ]);
    expect(JSON.stringify(messages)).not.toContain("I sent the reviewed outcome to the requester");
    expect(messages[0]).toMatchObject({
      content: "Worker finished the reproduction",
      provenance: childProvenance,
    });
    expect(messages[2]).toMatchObject({
      content: "Answer my follow-up",
      provenance: { kind: "external_user" },
    });
  });

  it.each([{ privateCompletion: true as const }, { trigger: "memory" as const }])(
    "refreshes hidden run visibility before and after ordinary input (%j)",
    async (hiddenOptions) => {
      const updates: InternalSessionTranscriptUpdate[] = [];
      listeners.push(onInternalSessionTranscriptUpdate((update) => updates.push(update)));
      const { sessionManager, target } = await openPersistedSessionManager();
      guardSessionManager(sessionManager, {
        runId: "hidden-first",
        ...hiddenOptions,
      }).appendMessage(makeUserMessage("Internal input", 1));
      sessionManager.appendMessage(assistantText("Internal result", 2));
      guardSessionManager(sessionManager, { runId: "human-run" }).appendMessage(
        makeUserMessage("What did you find?", 3),
      );
      sessionManager.appendMessage(assistantText("The requested answer", 4));
      guardSessionManager(sessionManager, { runId: "hidden-next", ...hiddenOptions }).appendMessage(
        assistantText("Further internal work", 5),
      );

      const messages = SessionManager.open(target).buildSessionContext().messages;
      expect(messages.map((message) => Reflect.get(message, "display") === false)).toEqual(
        "privateCompletion" in hiddenOptions
          ? [true, false, false]
          : [true, true, false, false, true],
      );
      expect(updates.map(({ message }) => Reflect.get(message!, "display") === false)).toEqual([
        true,
        true,
        false,
        false,
        true,
      ]);
    },
  );

  it("keeps the user-turn recorder attached when hiding memory maintenance", () => {
    const sm = SessionManager.inMemory();
    const markRuntimePersisted = vi.fn();
    const recorder = {
      markBlocked: vi.fn(),
      markRuntimePersisted,
    } as unknown as UserTurnTranscriptRecorder;
    const runtimeMessage = makeUserMessage("Pre-compaction memory flush", 1);
    attachRuntimeUserTurnTranscriptContext(runtimeMessage, {
      message: { ...runtimeMessage },
      recorder,
    });
    guardSessionManager(sm, {
      agentId: "main",
      sessionKey: "agent:main:memory",
      trigger: "memory",
    }).appendMessage(runtimeMessage);
    expect(markRuntimePersisted).toHaveBeenCalledTimes(1);
    expect(markRuntimePersisted.mock.calls[0]?.[0]).toMatchObject({ display: false, role: "user" });
    expect(markRuntimePersisted.mock.calls[0]?.[2]).toEqual({ appended: true });
  });
});

describe("steering receipt persistence", () => {
  it("keeps the steering identity on the committed copy for worker transcript commits", async () => {
    const persisted: AgentMessage[] = [];
    const manager = guardSessionManager(SessionManager.inMemory(), {
      onMessagePersisted: (message) => {
        persisted.push(message);
      },
    });
    const steered = makeUserMessage("steer this turn", 1);
    setSteeringMessageIdentity(steered, "steer-identity-1");

    await manager.appendMessageAsync(steered);

    expect(persisted).toHaveLength(1);
    const [committed] = persisted;
    if (!committed) {
      throw new Error("expected a persisted steering row");
    }
    expect(getSteeringMessageIdentity(committed)).toBe("steer-identity-1");
    expect(toWorkerTranscriptMessage(committed, "transcript")).toMatchObject({
      kind: "complete",
      message: { role: "user", steerIdentity: "steer-identity-1" },
    });
    expect(toWorkerTranscriptMessage(committed, "inference")).not.toMatchObject({
      message: { steerIdentity: expect.anything() },
    });
  });
});
