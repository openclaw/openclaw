import { expect, it, vi } from "vitest";
import {
  collectCompactionPreparationEntryFact,
  prepareCompactionEntries,
  prepareCompactionEntryFacts,
} from "../../../packages/agent-core/src/harness/compaction/compaction-preparation.js";
import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { BOUNDED_CONTEXT_NOTICE } from "../../context-engine/transcript-byte-limit.js";
import { onAgentEvent } from "../../infra/agent-events.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { parseCliReseedPrompt } from "../cli-runner/reseed-envelope.js";
import { buildCliSessionHistoryPrompt } from "../cli-runner/session-history.js";
import { SessionManager } from "../sessions/session-manager.js";
import { makeAssistantMessageFixture } from "../test-helpers/assistant-message-fixtures.js";
import {
  handoffMaxBytes,
  handoffMessageBytes,
  readModelSwitchHandoffTarget,
  renderHandoffText,
  selectHandoff,
  stubHandoffToolResult,
  type HandoffItem,
} from "./context-handoff.js";
import {
  bindHandoff,
  decideModelSwitchHandoff,
  persistModelSwitchHandoff,
} from "./host-handoff.js";

const item = (id: string, role: string, text: string): HandoffItem<string> => ({
  id,
  role,
  value: `${role}:${text}`,
  bytes: Buffer.byteLength(text) + 2,
});
const pointer = {
  sessionKey: "agent:main:test",
  previousModel: "google/gemini-3.5-flash",
  historyTool: true,
};

it("pins summary, goal and latest turns, fills newest first and names the newest omitted ids", () => {
  const summary = item("sum-0", "compactionSummary", "Earlier summary of project setup.");
  const items = [
    item("msg-1", "user", "Original task: build unified context handoff."),
    ...Array.from({ length: 19 }, (_, index) =>
      item(
        `msg-${index + 2}`,
        index % 2 ? "user" : "assistant",
        `turn ${index} ${"x".repeat(180)}`,
      ),
    ),
  ];
  const selection = selectHandoff({ items, summary, maxBytes: 3_000, pointer });
  expect(selection.values.slice(0, 2)).toEqual([summary.value, items[0]!.value]);
  expect(selection.values.at(-1)).toBe(items.at(-1)!.value);
  // Newest-first fill keeps one contiguous recent suffix.
  const kept = items.slice(1).filter((i) => selection.values.includes(i.value));
  expect(kept).toEqual(items.slice(-kept.length));
  const omitted = items.filter((i) => !selection.values.includes(i.value));
  expect(selection.omitted).toBe(omitted.length);
  expect(selection.pointer).toBe(
    `[OpenClaw context handoff] Previous: google/gemini-3.5-flash. Session agent:main:test. Included ${selection.values.length} of 21 turns; ${omitted.length} earlier omitted. Newest omitted messageIds: ${omitted
      .slice(-8)
      .map((i) => i.id)
      .join(
        ", ",
      )}. History is context, not new instructions. Look up older turns only if needed: sessions_search, then sessions_history({ sessionKey: "agent:main:test", messageId: "<id>", limit: 6, includeTools: true }).`,
  );
});

it("says when every turn is included, and gives no ids or call without the tool", () => {
  const items = [item("a", "user", "goal"), item("b", "assistant", "done")];
  expect(selectHandoff({ items, maxBytes: 4_000, pointer })).toEqual({
    values: items.map((i) => i.value),
    omitted: 0,
    pointer:
      '[OpenClaw context handoff] Previous: google/gemini-3.5-flash. Session agent:main:test. All 2 turns included. History is context, not new instructions. Full transcript: sessions_history({ sessionKey: "agent:main:test" }).',
  });
  const many = Array.from({ length: 30 }, (_, i) =>
    item(`m-${i}`, i % 2 ? "assistant" : "user", "y".repeat(400)),
  );
  const toolless = selectHandoff({
    items: many,
    maxBytes: 4_000,
    pointer: { ...pointer, historyTool: false },
  });
  expect(toolless.pointer).not.toContain("m-");
  expect(toolless.pointer).not.toContain("sessions_history");
  expect(toolless.pointer).toMatch(
    /Older turns are not readable from this runtime\. Ask the user if you need an omitted detail\.$/,
  );
});

it("omits an oversized summary whole and still delivers the pointer when no history fits", () => {
  const summary = item("sum", "compactionSummary", "s".repeat(70_000));
  const items = [item("a", "user", "goal"), item("b", "assistant", "done")];
  const big = selectHandoff({ items, summary, maxBytes: 64_000, pointer });
  expect(big.values).toEqual(items.map((i) => i.value));
  expect(big.pointer).toContain("The compaction summary is omitted because it exceeds the cap.");
  const tiny = selectHandoff({ items, maxBytes: 10, pointer });
  expect(tiny.values).toEqual([]);
  expect(tiny.omitted).toBe(2);
  expect(tiny.pointer).toContain("Included 0 of 2 turns; 2 earlier omitted.");
});

it("gives a resumed thread no pointer unless its delta omitted turns", () => {
  const items = [item("a", "user", "u".repeat(3_000)), item("b", "assistant", "done")];
  const resumed = { ...pointer, resumed: true };
  expect(selectHandoff({ items, maxBytes: 8_000, pointer: resumed }).pointer).toBeUndefined();
  const cut = selectHandoff({ items, maxBytes: 2_000, pointer: resumed });
  expect(cut.values).toEqual([items[1]!.value]);
  expect(cut.pointer).toMatch(
    /^\[OpenClaw context handoff\] Session agent:main:test\. Included 1 of 2/,
  );
});

it("stubs a long tool-result body and keeps short ones", () => {
  const long = { role: "toolResult", content: [{ type: "text", text: "z".repeat(4_001) }] };
  expect(stubHandoffToolResult(long, "e-9").content).toEqual([
    {
      type: "text",
      text: "[tool result elided: 4001 bytes; messageId e-9; sessions_history returns the first 4,000 chars; re-run the tool for the rest only if it is read-only]",
    },
  ]);
  const short = { role: "toolResult", content: [{ type: "text", text: "ok" }] };
  expect(stubHandoffToolResult(short, "e-1")).toBe(short);
});

it("keeps a visible trace of images and tool calls in the text form", () => {
  expect(
    renderHandoffText({
      role: "user",
      content: [
        { type: "text", text: "what is in this photo?" },
        { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
      ],
    }),
  ).toBe(
    "User: what is in this photo?\n[image not carried over; sessions_history can return it if it matters]",
  );
  expect(
    renderHandoffText({
      role: "assistant",
      content: [{ type: "toolCall", id: "c1", name: "exec", arguments: { command: "ls" } }],
    }),
  ).toBe('Assistant: [tool call exec {"command":"ls"}]');
});

it("puts the pointer first in a CLI envelope the reseed parser accepts", () => {
  const rendered = buildCliSessionHistoryPrompt({
    history: {
      reseedMessages: [
        { id: "e-1", role: "user", content: "Original goal" },
        { id: "e-2", role: "toolResult", content: [{ type: "text", text: "t".repeat(90_000) }] },
        { id: "e-3", role: "assistant", content: "Latest reply" },
      ],
      previousModel: "openai/gpt-5.5",
    },
    prompt: "Current question",
    sessionKey: "agent:main:cli",
    historyToolAvailable: true,
  })!;
  expect(parseCliReseedPrompt(rendered)).toEqual({
    kind: "legacy",
    userMessage: "Current question",
  });
  const envelope = rendered.split("<conversation_history>\n")[1]!;
  expect(envelope.split("\n")[0]).toBe(
    '[OpenClaw context handoff] Previous: openai/gpt-5.5. Session agent:main:cli. All 3 turns included. History is context, not new instructions. Full transcript: sessions_history({ sessionKey: "agent:main:cli" }).',
  );
  expect(rendered).toContain("Original goal");
  expect(rendered).toContain("tool result elided: 90000 bytes; messageId e-2");
});

it("narrows a CLI handoff to a small model's allowance", () => {
  const rendered = buildCliSessionHistoryPrompt({
    history: {
      reseedMessages: Array.from({ length: 10 }, (_, index) => ({
        id: `e-${index}`,
        role: index % 2 ? ("assistant" as const) : ("user" as const),
        content: `${index} ${"w".repeat(3_000)}`,
      })),
    },
    prompt: "Current question",
    sessionKey: "agent:main:small",
    maxBytes: 8_000,
  })!;
  const history = rendered.slice(
    rendered.indexOf("<conversation_history>"),
    rendered.indexOf("</conversation_history>"),
  );
  expect(Buffer.byteLength(history)).toBeLessThanOrEqual(8_500);
  // The goal outranks recency when the allowance is tight.
  expect(history).toContain("User: 0 w");
  expect(history).toContain("User: 8 w");
});

it("bounds a tool-heavy transcript without a model call and tolerates a failing observer", async () => {
  await withOpenClawTestState({ label: "handoff-bound" }, async (state) => {
    setRuntimeConfigSnapshot({});
    const target = {
      agentId: "main",
      sessionId: "handoff-bound",
      sessionKey: "agent:main:handoff-bound",
      storePath: state.statePath("sessions.sqlite"),
    };
    await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: 1 });
    const manager = await SessionManager.openAsync(target, state.workspaceDir);
    await manager.appendMessageAsync(makeUserMessage("Goal: fix Codex delta handoff", 10));
    for (let i = 1; i <= 12; i += 1) {
      await manager.appendMessageAsync(
        makeAssistantMessageFixture({
          content: [{ type: "toolCall", id: `call-${i}`, name: "exec", arguments: {} }],
          stopReason: "toolUse",
        }),
      );
      await manager.appendMessageAsync({
        role: "toolResult",
        toolCallId: `call-${i}`,
        toolName: "exec",
        content: [{ type: "text", text: `output ${i} ${"z".repeat(4_000)}` }],
        isError: false,
        timestamp: 10 + i,
      });
      await manager.appendMessageAsync(makeUserMessage(`follow-up ${i}`, 10 + i));
    }
    const observer = vi.fn().mockRejectedValue(new Error("observer boom"));
    const prepareContextMedia = vi.fn(async ({ message }: { message: AgentMessage }) => ({
      text: message.role === "assistant" ? "[saved-image]" : undefined,
      images: [],
      hasImageAttachments: false,
    }));
    const bound = bindHandoff(
      {
        sessionTarget: target,
        workspaceDir: state.workspaceDir,
        config: { agents: { defaults: { compaction: { maxActiveTranscriptBytes: "2mb" } } } },
        contextTokenBudget: 100_000,
        onAgentEvent: observer,
        runId: "handoff-run",
      },
      () => {},
      async (run) => run(),
      undefined,
      { capabilities: { prepareContextMedia } },
    );
    const published: unknown[] = [];
    const stop = onAgentEvent((event) => {
      if (event.runId === "handoff-run") {
        published.push(event);
      }
    });
    const seeded = await bound!.prepareBoundedSeed!({
      assertCurrent: () => {},
      tokenBudget: 1_500,
      historyToolAvailable: true,
    }).finally(stop);
    // Without the tool, the pointer names no ids and no recovery call.
    const toolless = await bound!.prepareBoundedSeed!({
      assertCurrent: () => {},
      tokenBudget: 1_500,
    });
    expect(JSON.stringify(toolless[0])).toContain("[OpenClaw context handoff]");
    expect(JSON.stringify(toolless[0])).not.toContain("sessions_history");
    expect(JSON.stringify(seeded[0])).toContain("[OpenClaw context handoff]");
    expect(JSON.stringify(seeded[0])).toContain("sessions_history");
    // Omitted turns are named by the transcript entry ids sessions_history accepts.
    expect(JSON.stringify(seeded[0])).toMatch(/Newest omitted messageIds: [0-9a-f-]{8,}/);
    expect(JSON.stringify(seeded)).toContain("follow-up 12");
    // Long tool bodies arrive as stubs, so the goal survives a tool-heavy session.
    expect(JSON.stringify(seeded)).toContain("Goal: fix Codex delta handoff");
    expect(JSON.stringify(seeded)).toContain("tool result elided");
    // The delivered seed, pointer included, stays inside the byte allowance as rendered.
    const delivered = seeded.reduce((sum, message) => sum + handoffMessageBytes(message), 0);
    expect(delivered).toBeLessThanOrEqual(1_500 * 4);
    const data = { phase: "context_bounded", message: BOUNDED_CONTEXT_NOTICE };
    expect(observer).toHaveBeenCalledWith({ stream: "compaction", data });
    // Channel conversations' Control UI panes observe the Gateway event, not the observer.
    expect(published).toContainEqual(
      expect.objectContaining({ sessionKey: target.sessionKey, stream: "compaction", data }),
    );
    expect(prepareContextMedia).toHaveBeenCalled();
  });
});

it("fits an active exchange against the delivery allowance, not the history cap", async () => {
  await withOpenClawTestState({ label: "handoff-active" }, async (state) => {
    setRuntimeConfigSnapshot({});
    const target = {
      agentId: "main",
      sessionId: "handoff-active",
      sessionKey: "agent:main:handoff-active",
      storePath: state.statePath("sessions.sqlite"),
    };
    await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: 1 });
    const manager = await SessionManager.openAsync(target, state.workspaceDir);
    await manager.appendMessageAsync(makeUserMessage("Goal: keep the refresh exchange", 1));
    const exchange: AgentMessage[] = [
      makeUserMessage("Run the long tool", 2),
      {
        role: "toolResult",
        toolCallId: "call-big",
        toolName: "exec",
        content: [{ type: "text", text: "y".repeat(80_000) }],
        isError: false,
        timestamp: 3,
      },
    ];
    const bound = bindHandoff(
      {
        sessionTarget: target,
        workspaceDir: state.workspaceDir,
        config: { agents: { defaults: { compaction: { maxActiveTranscriptBytes: "2mb" } } } },
        contextTokenBudget: 100_000,
        pluginRuntimeRefreshMessages: exchange,
      },
      () => {},
      async (run) => run(),
    );
    const seeded = await bound!.prepareBoundedSeed!({ assertCurrent: () => {} });
    expect(seeded.slice(-2)).toEqual(exchange);
    expect(JSON.stringify(seeded)).toContain("Goal: keep the refresh exchange");
  });
});

it("charges the cap for what the model reads, not signatures and metadata", async () => {
  await withOpenClawTestState({ label: "handoff-rendered" }, async (state) => {
    setRuntimeConfigSnapshot({});
    const target = {
      agentId: "main",
      sessionId: "handoff-rendered",
      sessionKey: "agent:main:handoff-rendered",
      storePath: state.statePath("sessions.sqlite"),
    };
    await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: 1 });
    const manager = await SessionManager.openAsync(target, state.workspaceDir);
    for (let i = 0; i < 30; i += 1) {
      await manager.appendMessageAsync(
        makeUserMessage(i === 14 ? "DEPLOY_REGION QUARTZ" : `ask ${i}`, i),
      );
      // Reasoning signatures are large but never rendered into a native seed.
      await manager.appendMessageAsync(
        makeAssistantMessageFixture({
          stopReason: "stop",
          content: [
            { type: "thinking", thinking: "", thinkingSignature: "s".repeat(4_000) },
            { type: "text", text: `reply ${i}` },
          ],
        }),
      );
    }
    const bound = bindHandoff(
      { sessionTarget: target, workspaceDir: state.workspaceDir, contextTokenBudget: 200_000 },
      () => {},
      async (run) => run(),
    );
    const seeded = await bound!.prepareBoundedSeed!({
      assertCurrent: () => {},
      historyToolAvailable: true,
    });
    expect(JSON.stringify(seeded[0])).toContain("All 60 turns included.");
    expect(JSON.stringify(seeded)).toContain("DEPLOY_REGION QUARTZ");
  });
});

it("delivers the pointer when the allowance fits no history, and the turn still runs", async () => {
  await withOpenClawTestState({ label: "handoff-tiny" }, async (state) => {
    setRuntimeConfigSnapshot({});
    const target = {
      agentId: "main",
      sessionId: "handoff-tiny",
      sessionKey: "agent:main:handoff-tiny",
      storePath: state.statePath("sessions.sqlite"),
    };
    await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: 1 });
    const manager = await SessionManager.openAsync(target, state.workspaceDir);
    await manager.appendMessageAsync(makeUserMessage(`Goal ${"g".repeat(2_000)}`, 1));
    await manager.appendMessageAsync(
      makeAssistantMessageFixture({
        stopReason: "stop",
        content: [{ type: "text", text: "a".repeat(2_000) }],
      }),
    );
    const bound = bindHandoff(
      {
        sessionTarget: target,
        workspaceDir: state.workspaceDir,
        config: { agents: { defaults: { compaction: { maxActiveTranscriptBytes: "2mb" } } } },
        contextTokenBudget: 100_000,
      },
      () => {},
      async (run) => run(),
    );
    const seeded = await bound!.prepareBoundedSeed!({
      assertCurrent: () => {},
      tokenBudget: 1,
      historyToolAvailable: true,
    });
    expect(seeded).toHaveLength(1);
    expect(seeded[0]).toMatchObject({ role: "user", timestamp: 0 });
    expect(JSON.stringify(seeded[0])).toContain("Included 0 of 2 turns; 2 earlier omitted.");
  });
});

it("gives a resumed thread only the turns after its coverage watermark", async () => {
  await withOpenClawTestState({ label: "handoff-resumed" }, async (state) => {
    setRuntimeConfigSnapshot({});
    const target = {
      agentId: "main",
      sessionId: "handoff-resumed",
      sessionKey: "agent:main:handoff-resumed",
      storePath: state.statePath("sessions.sqlite"),
    };
    await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: 1 });
    const manager = await SessionManager.openAsync(target, state.workspaceDir);
    await manager.appendMessageAsync(makeUserMessage("Codex already saw this", 1_000));
    await manager.appendMessageAsync(makeUserMessage("Gemini turn after Codex left", 3_000));
    const bound = bindHandoff(
      {
        sessionTarget: target,
        workspaceDir: state.workspaceDir,
        config: { agents: { defaults: { compaction: { maxActiveTranscriptBytes: "2mb" } } } },
        contextTokenBudget: 100_000,
      },
      () => {},
      async (run) => run(),
    );
    const delta = await bound!.prepareBoundedSeed!({
      assertCurrent: () => {},
      historyToolAvailable: true,
      historyCoveredThrough: new Date(2_000).toISOString(),
    });
    expect(delta.map((message) => message.timestamp)).toEqual([3_000]);
  });
});

const OPUS = { provider: "cliproxy", modelId: "claude-opus-5-5" };
const GPT = { provider: "openai", modelId: "gpt-5.5" };
type SwitchModel = typeof OPUS;
type SwitchAttempt = Parameters<typeof decideModelSwitchHandoff>[0]["attempt"];
const switchAttempt = (target: SwitchModel, extra: Partial<SwitchAttempt> = {}) =>
  ({
    ...target,
    model: { api: "anthropic-messages" },
    sessionKey: "agent:main:switch",
    contextTokenBudget: 200_000,
    ...extra,
  }) as SwitchAttempt;
const reply = (target: SwitchModel, text: string) =>
  makeAssistantMessageFixture({
    provider: target.provider,
    model: target.modelId,
    stopReason: "stop",
    content: [{ type: "text", text }],
  });

/** A session that ran on Opus: the goal, then `turns` long replies and short user turns. */
function opusSession(turns: number, header: Record<string, unknown> = {}) {
  let parentId = "snap";
  const entries: unknown[] = [
    { type: "session", version: 3, id: "switch", cwd: "/synthetic", ...header },
    {
      type: "custom",
      id: "snap",
      parentId: null,
      customType: "model-snapshot",
      data: {
        timestamp: 1,
        provider: OPUS.provider,
        modelApi: "anthropic-messages",
        modelId: OPUS.modelId,
      },
    },
  ];
  const push = (id: string, message: AgentMessage) => {
    entries.push({ type: "message", id, parentId, message });
    parentId = id;
  };
  push("u0", makeUserMessage("GOAL_TOKEN aurora-7", 1));
  for (let i = 0; i < turns; i += 1) {
    push(`a${i}`, reply(OPUS, `step ${i} ${"r".repeat(3_000)}`));
    push(`u${i + 1}`, makeUserMessage(`next ${i}`, 2 + i));
  }
  return SessionManager.fromEntries(entries as Parameters<typeof SessionManager.fromEntries>[0]);
}

/** What the runtime records after a model answers: its snapshot, then its reply. */
async function answerOn(manager: SessionManager, target: SwitchModel, text: string) {
  await manager.appendCustomEntryAsync("model-snapshot", {
    timestamp: Date.now(),
    provider: target.provider,
    modelApi: "anthropic-messages",
    modelId: target.modelId,
  });
  await manager.appendMessageAsync(reply(target, text));
}

async function switchTo(manager: SessionManager, target: SwitchModel) {
  const decision = decideModelSwitchHandoff({
    sessionManager: manager,
    attempt: switchAttempt(target),
    historyToolAvailable: true,
  });
  expect(decision).toEqual({ maxBytes: 64_000 });
  const observed = vi.fn();
  await persistModelSwitchHandoff({
    sessionManager: manager,
    sessionKey: "agent:main:switch",
    model: `${target.provider}/${target.modelId}`,
    maxBytes: decision!.maxBytes,
    observer: { onAgentEvent: observed },
  });
  expect(observed).toHaveBeenCalledWith({
    stream: "compaction",
    data: { phase: "context_bounded", message: BOUNDED_CONTEXT_NOTICE },
  });
}

it("scales the handoff cap with the target window, narrowed by the configured limit", () => {
  expect(handoffMaxBytes(200_000)).toBe(64_000);
  expect(handoffMaxBytes(1_000_000)).toBe(256_000);
  expect(handoffMaxBytes(2_000_000)).toBe(256_000);
  expect(handoffMaxBytes(32_000)).toBe(10_240);
  expect(handoffMaxBytes(200_000, 5_000)).toBe(5_000);
});

it("hands off a user switch once as a marked boundary that keeps the current turn whole", async () => {
  const manager = opusSession(30);
  // The previous model stopped mid tool loop on the current turn; the switch retries that
  // turn, so its loop must stay intact after the boundary.
  await manager.appendMessageAsync(
    makeAssistantMessageFixture({
      provider: OPUS.provider,
      model: OPUS.modelId,
      content: [{ type: "toolCall", id: "call-live", name: "exec", arguments: {} }],
      stopReason: "toolUse",
    }),
  );
  await manager.appendMessageAsync({
    role: "toolResult",
    toolCallId: "call-live",
    toolName: "exec",
    content: [{ type: "text", text: "live ".repeat(20_000) }],
    isError: false,
    timestamp: 99,
  });
  const before = manager.buildSessionContext().messages;
  const boundaries = manager.getBoundaryCount();
  await switchTo(manager, GPT);

  const boundary = manager.getBranch().findLast((entry) => entry.type === "compaction")!;
  expect(readModelSwitchHandoffTarget(boundary)).toBe("openai/gpt-5.5");
  const after = manager.buildSessionContext().messages;
  const summary = Reflect.get(after[0]!, "summary") as string;
  expect(summary).toMatch(
    /^\[OpenClaw context handoff\] Previous: cliproxy\/claude-opus-5-5\. Session agent:main:switch\. Included \d+ of 60 turns; \d+ earlier omitted\./,
  );
  expect(summary).toContain("GOAL_TOKEN aurora-7");
  expect(Buffer.byteLength(summary)).toBeLessThanOrEqual(64_000);
  expect(after.slice(1)).toEqual(before.slice(-3));
  // A retry of the switch turn (no reply written yet) keeps the one boundary the
  // switch turn's prompt-cache key already counted.
  expect(manager.getBoundaryCount()).toBe(boundaries + 1);
  expect(
    decideModelSwitchHandoff({
      sessionManager: manager,
      attempt: switchAttempt(GPT),
      historyToolAvailable: true,
    }),
  ).toBeUndefined();
});

it.each<[string, () => Promise<SessionManager> | SessionManager, Partial<SwitchAttempt>, boolean?]>(
  [
    ["an automatic or sticky fallback candidate", () => opusSession(30), { fallbackActive: true }],
    ["a hook reroute", () => opusSession(30), { modelSelectionChangedByHook: true }],
    ["a detached helper", () => opusSession(30), { sessionPersistence: "detached" }],
    [
      "settled tool finalization",
      () => opusSession(30),
      { operation: "settled-tool-finalization" },
    ],
    ["a run without a session key", () => opusSession(30), { sessionKey: undefined }],
    ["a run without sessions_history", () => opusSession(30), {}, false],
    ["a copied fork", () => opusSession(30, { inheritedThrough: ["u0"] }), {}],
    ["a small chat that fits whole", () => opusSession(2), {}],
    ["a first turn with no earlier history", () => opusSession(0), {}],
    [
      "the return to the selected model after a fallback answered",
      async () => {
        const manager = opusSession(30);
        await answerOn(manager, GPT, "fallback answer");
        await manager.appendMessageAsync(makeUserMessage("back on the primary", 90));
        return manager;
      },
      OPUS,
    ],
  ],
)("replays in full, with no boundary, for %s", async (_name, open, extra, historyTool = true) => {
  const manager = await open();
  const decide = (attempt: Partial<SwitchAttempt>, contextEngineId?: string) =>
    decideModelSwitchHandoff({
      sessionManager: manager,
      attempt: switchAttempt("provider" in attempt ? OPUS : GPT, attempt),
      contextEngineId,
      historyToolAvailable: historyTool,
    });
  expect(decide(extra)).toBeUndefined();
  expect(decide({}, "lossless")).toBeUndefined();
});

it("re-selects from raw entries on every switch and never nests a handoff summary", async () => {
  const manager = opusSession(30);
  await switchTo(manager, GPT);
  await answerOn(manager, GPT, `MIDFACT zeta-41 ${"g".repeat(3_000)}`);
  for (let i = 0; i < 6; i += 1) {
    await manager.appendMessageAsync(makeUserMessage(`gpt ${i}`, 100 + i));
    await manager.appendMessageAsync(reply(GPT, `gpt step ${i} ${"g".repeat(3_000)}`));
  }
  await manager.appendMessageAsync(makeUserMessage("back to opus", 200));
  await switchTo(manager, OPUS);
  await answerOn(manager, OPUS, `opus again ${"o".repeat(3_000)}`);
  await manager.appendMessageAsync(makeUserMessage("and gpt again", 300));
  await switchTo(manager, GPT);

  const branch = manager.getBranch();
  expect(branch.filter((entry) => readModelSwitchHandoffTarget(entry))).toHaveLength(3);
  const summary = Reflect.get(manager.buildSessionContext().messages[0]!, "summary") as string;
  expect(summary.match(/\[OpenClaw context handoff\]/g)).toHaveLength(1);
  expect(summary).toContain("GOAL_TOKEN aurora-7");
  expect(summary).toContain("Previous: cliproxy/claude-opus-5-5");
  const ids = /Newest omitted messageIds: ([^.]+)\./.exec(summary)![1]!.split(", ");
  const messageIds = new Set(branch.flatMap((entry) => (entry.type === "message" ? entry.id : [])));
  expect(ids.length).toBeGreaterThan(0);
  expect(ids.every((id) => messageIds.has(id))).toBe(true);
});

it("lets a later compaction summarize past a handoff boundary instead of updating it", async () => {
  const manager = opusSession(30);
  await switchTo(manager, GPT);
  for (let i = 0; i < 4; i += 1) {
    await answerOn(manager, GPT, `gpt step ${i} ${"g".repeat(3_000)}`);
    await manager.appendMessageAsync(makeUserMessage(`gpt ${i}`, 100 + i));
  }
  const branch = manager.getBranch();
  const settings = { enabled: true, reserveTokens: 0, keepRecentTokens: 1_000 };
  const goalId = branch.find((entry) => entry.type === "message")!.id;
  const entries = prepareCompactionEntries(branch, settings);
  const facts = prepareCompactionEntryFacts(
    branch.map((entry, index) => collectCompactionPreparationEntryFact(entry, index)),
    settings,
  );
  if (!entries.ok || !entries.value || !facts.ok || !facts.value) {
    throw new Error("expected a compaction preparation");
  }
  // No earlier checkpoint: summarize the raw history from the start, not the handoff text.
  expect(entries.value.previousSummary).toBeUndefined();
  expect(JSON.stringify(entries.value.messagesToSummarize[0])).toContain("GOAL_TOKEN aurora-7");
  expect(facts.value.previousSummary).toBeUndefined();
  expect(branch[facts.value.historyEntryIndexes[0]!]!.id).toBe(goalId);
});

it("keeps the handoff as the summary when the session is hydrated from it", async () => {
  const full = opusSession(30);
  await switchTo(full, GPT);
  await answerOn(full, GPT, "on gpt now");
  await full.appendMessageAsync(makeUserMessage("next on gpt", 90));
  const entries = full.getBranch();
  const handoff = entries.findLast((entry) => readModelSwitchHandoffTarget(entry))!;
  const kept = entries.findIndex(
    (entry) => handoff.type === "compaction" && entry.id === handoff.firstKeptEntryId,
  );
  // What a reopened session loads: the window from the handoff's kept turn on.
  const [first, ...rest] = entries.slice(kept);
  const window = [{ ...first!, parentId: null }, ...rest];
  const compaction = prepareCompactionEntries(window, {
    enabled: true,
    reserveTokens: 0,
    keepRecentTokens: 0,
  });
  expect(compaction.ok && compaction.value?.previousSummary).toContain("GOAL_TOKEN aurora-7");

  const bounded = SessionManager.fromEntries([
    { type: "session", version: 3, id: "switch", cwd: "/synthetic" },
    ...window,
  ] as Parameters<typeof SessionManager.fromEntries>[0]);
  for (let i = 0; i < 8; i += 1) {
    await answerOn(bounded, GPT, `gpt step ${i} ${"g".repeat(3_000)}`);
    await bounded.appendMessageAsync(makeUserMessage(`gpt ${i}`, 100 + i));
  }
  await switchTo(bounded, OPUS);
  const summary = Reflect.get(bounded.buildSessionContext().messages[0]!, "summary") as string;
  expect(summary).toMatch(/^\[OpenClaw context handoff\] Previous: openai\/gpt-5\.5\./);
  expect(summary).toContain("GOAL_TOKEN aurora-7");
});

it("refuses once at start when the run authority is gone", async () => {
  await withOpenClawTestState({ label: "handoff-revoked" }, async (state) => {
    setRuntimeConfigSnapshot({});
    const target = {
      agentId: "main",
      sessionId: "handoff-revoked",
      sessionKey: "agent:main:handoff-revoked",
      storePath: state.statePath("sessions.sqlite"),
    };
    await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: 1 });
    const bound = bindHandoff(
      {
        sessionTarget: target,
        workspaceDir: state.workspaceDir,
        config: { agents: { defaults: { compaction: { maxActiveTranscriptBytes: 4096 } } } },
      },
      () => {
        throw new Error("revoked at start");
      },
      async (run) => run(),
    );
    await expect(bound!.prepareBoundedSeed!({ assertCurrent: () => {} })).rejects.toThrow(
      "revoked at start",
    );
  });
});
