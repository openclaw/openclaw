import { expect, it, vi } from "vitest";
import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { BOUNDED_CONTEXT_NOTICE } from "../../context-engine/transcript-byte-limit.js";
import { onAgentEvent } from "../../infra/agent-events.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { parseCliReseedPrompt } from "../cli-runner/reseed-envelope.js";
import { prepareCliSessionHistoryInput } from "../cli-runner/session-history.js";
import { SessionManager } from "../sessions/session-manager.js";
import { makeAssistantMessageFixture } from "../test-helpers/assistant-message-fixtures.js";
import {
  handoffMaxBytes,
  handoffMessageBytes,
  renderHandoffText,
  selectHandoff,
  selectSwitchView,
  stubHandoffToolResult,
  type HandoffItem,
} from "./context-handoff.js";
import { bindHandoff } from "./host-handoff.js";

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

it("puts the pointer first in a CLI envelope the reseed parser accepts", async () => {
  const rendered = (await prepareCliSessionHistoryInput({
    workspaceDir: "/tmp",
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
  }))!.openClawHistoryPrompt;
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

it("narrows a CLI handoff to a small model's allowance", async () => {
  const rendered = (await prepareCliSessionHistoryInput({
    workspaceDir: "/tmp",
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
  }))!.openClawHistoryPrompt;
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

it("applies the caller's photo policy before charging restored pixels", async () => {
  await withOpenClawTestState({ label: "handoff-photos" }, async (state) => {
    setRuntimeConfigSnapshot({});
    const target = {
      agentId: "main",
      sessionId: "handoff-photos",
      sessionKey: "agent:main:handoff-photos",
      storePath: state.statePath("sessions.sqlite"),
    };
    await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: 1 });
    const manager = await SessionManager.openAsync(target, state.workspaceDir);
    await manager.appendMessageAsync(makeUserMessage("caption: the blueprint album", 10));
    await manager.appendMessageAsync(
      makeAssistantMessageFixture({ content: [{ type: "text", text: "noted the blueprint" }] }),
    );
    const photo = { type: "image" as const, data: "A".repeat(100_000), mimeType: "image/png" };
    const prepareContextMedia = vi.fn(async ({ message }: { message: AgentMessage }) =>
      JSON.stringify(message).includes("blueprint album")
        ? { images: [photo], imageOnly: true, hasImageAttachments: true }
        : { images: [] },
    );
    const bound = bindHandoff(
      {
        sessionTarget: target,
        workspaceDir: state.workspaceDir,
        config: {},
        contextTokenBudget: 1_000_000,
      },
      () => {},
      async (run) => run(),
      undefined,
      { capabilities: { prepareContextMedia } },
    );
    // A current photo omits older album pixels, so the caption fits without them.
    const seeded = await bound!.prepareBoundedSeed!({
      assertCurrent: () => {},
      imageHistory: "none",
    });
    const album = seeded.find((message) => JSON.stringify(message).includes("blueprint album"))!;
    expect(album).toBeDefined();
    expect((await bound!.prepareContextMedia!({ message: album, maxChars: 0 })).images).toEqual([]);
    // Without the policy the 100 KB album does not fit the handoff cap.
    const unpoliced = await bound!.prepareBoundedSeed!({ assertCurrent: () => {} });
    expect(JSON.stringify(unpoliced)).not.toContain("blueprint album");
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

it("scales the handoff cap with the target window, narrowed by the configured limit", () => {
  expect(handoffMaxBytes(200_000)).toBe(64_000);
  expect(handoffMaxBytes(1_000_000)).toBe(64_000);
  expect(handoffMaxBytes(2_000_000)).toBe(64_000);
  expect(handoffMaxBytes(32_000)).toBe(10_240);
  expect(handoffMaxBytes(200_000, 5_000)).toBe(5_000);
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

let clock = 1_000;
const userTurn = (text: string): AgentMessage => makeUserMessage(text, clock++);
const reply = (route: string, text: string, toolCall?: string): AgentMessage => {
  const [provider, model] = route.split("/") as [string, string];
  return makeAssistantMessageFixture({
    provider,
    model,
    stopReason: toolCall ? "toolUse" : "stop",
    errorMessage: undefined,
    timestamp: clock++,
    content: [
      { type: "text", text },
      ...(toolCall
        ? [{ type: "toolCall" as const, id: toolCall, name: "exec", arguments: { command: "ls" } }]
        : []),
    ],
  });
};
const toolResult = (toolCallId: string, text: string): AgentMessage => ({
  role: "toolResult",
  toolCallId,
  toolName: "exec",
  isError: false,
  content: [{ type: "text", text }],
  timestamp: clock++,
});
const exchange = (route: string, index: number, size = 3_000): AgentMessage[] => [
  userTurn(`question ${index}`),
  reply(route, `answer ${index} ${"a".repeat(size)}`),
];
// Synthetic replies write no cache tier, so the test policy defaults to 5 minutes.
const lifetime = (history: readonly AgentMessage[]) =>
  (Reflect.get(history.at(-1)!, "usage")?.cacheWrite1h ?? 0) > 0 ? 60 * 60_000 : 5 * 60_000;
const viewOf = (
  messages: AgentMessage[],
  route: string,
  pendingStart = messages.length,
  cacheLifetimeMs: (history: readonly AgentMessage[]) => number | undefined = lifetime,
) =>
  selectSwitchView({
    messages,
    pendingStart,
    route,
    maxBytes: 20_000,
    now: clock,
    cacheLifetimeMs,
    pointer: () => ({ sessionKey: "agent:main:switch", historyTool: true }),
    entryId: (message) => `id-${Reflect.get(message, "timestamp")}`,
  });
const A = "anthropic/opus";
const B = "openai/gpt";

it("replays a small history whole after a switch", () => {
  expect(viewOf([...exchange(A, 0), ...exchange(A, 1)], B)).toBeUndefined();
});

it("keeps one bounded, byte-stable prefix on the switched model's later turns", () => {
  const history = [
    userTurn("GOAL: ship the handoff"),
    ...Array.from({ length: 30 }, (_, index) => exchange(A, index)).flat(),
  ];
  const first = viewOf(history, B)!;
  expect(first.switched).toBe(true);
  expect(first.omitted).toBeGreaterThan(0);
  const head = first.messages[0]!;
  expect(JSON.stringify(head)).toContain(`Previous: ${A}.`);
  expect(JSON.stringify(first.messages[1])).toContain("GOAL: ship the handoff");
  const next = [...history, ...exchange(B, 100), ...exchange(B, 101)];
  const later = viewOf(next, B)!;
  expect(later.switched).toBe(false);
  expect(later.messages.slice(0, first.messages.length)).toEqual(first.messages);
  expect(later.messages.slice(first.messages.length)).toEqual(next.slice(history.length));
});

it("keeps a fallback's pending turn and completed tool call verbatim and stable", () => {
  const history = Array.from({ length: 30 }, (_, index) => exchange(A, index)).flat();
  // A ran a tool for the pending request, then failed; B takes the turn.
  const pending = [
    userTurn("PENDING: deploy once"),
    reply(A, "deploying", "call-1"),
    toolResult("call-1", "deployed"),
  ];
  const fallback = viewOf([...history, ...pending], B, history.length)!;
  expect(fallback.messages.slice(-3)).toEqual(pending);
  const pendingCopies = fallback.messages.filter((message) =>
    JSON.stringify(message).includes("PENDING: deploy once"),
  ).length;
  expect(pendingCopies).toBe(1);
  const sticky = viewOf([...history, ...pending, reply(B, "done"), ...exchange(B, 50)], B)!;
  expect(sticky.messages.slice(0, fallback.messages.length)).toEqual(fallback.messages);
});

it("never splits a tool call from its result", () => {
  const history = Array.from({ length: 12 }, (_, index) => [
    userTurn(`run ${index}`),
    reply(A, `calling ${index}`, `call-${index}`),
    toolResult(`call-${index}`, "r".repeat(2_500)),
    reply(A, `done ${index}`),
  ]).flat();
  const view = viewOf(history, B)!;
  const calls = new Set<string>();
  for (const message of view.messages) {
    if (message.role === "assistant") {
      for (const part of message.content) {
        if (part.type === "toolCall") {
          calls.add(part.id);
        }
      }
    }
    if (message.role === "toolResult") {
      expect(calls.has(message.toolCallId)).toBe(true);
      calls.delete(message.toolCallId);
    }
  }
  expect(calls.size).toBe(0);
});

it("reuses a returning model's prefix when the missed turns fit, and re-anchors when not", () => {
  const history = Array.from({ length: 30 }, (_, index) => exchange(A, index)).flat();
  const onB = [...history, ...exchange(B, 40), ...exchange(B, 41)];
  const bView = viewOf(onB, B)!;
  const backOnA = [...onB, ...exchange(A, 42)];
  // A read the whole context from its start, so its return replays it with B's turns.
  expect(viewOf(onB, A)).toBeUndefined();
  const onC = [...backOnA, ...exchange(B, 43)];
  // B's earlier run was followed by one A turn: B keeps its earlier prefix.
  expect(viewOf(onC, B)!.messages.slice(0, bView.messages.length)).toEqual(bView.messages);
  const longAway = [
    ...onB,
    ...Array.from({ length: 10 }, (_, index) => exchange(A, 60 + index)).flat(),
  ];
  const cold = viewOf(longAway, B)!;
  expect(cold.switched).toBe(true);
  expect(cold.messages[0]).not.toEqual(bView.messages[0]);
});

it("bounds a return after the returning model's cache expired, stable on its later turns", () => {
  const onA = Array.from({ length: 30 }, (_, index) => exchange(A, index)).flat();
  const onB = [...onA, ...exchange(B, 40)];
  clock += 10 * 60_000;
  // Ten minutes on B: A's 5-minute cache is gone, so A does not replay the whole context.
  const cold = viewOf(onB, A)!;
  expect(cold.switched).toBe(true);
  expect(cold.omitted).toBeGreaterThan(0);
  const returned = [...onB, ...exchange(A, 41)];
  const later = viewOf([...returned, ...exchange(A, 42)], A)!;
  expect(later.switched).toBe(false);
  expect(later.messages.slice(0, cold.messages.length)).toEqual(cold.messages);

  // A 1h cache written by A's last reply is still alive after the same ten minutes.
  const lastA = onA.at(-1)!;
  const hourCache = [
    ...onA.slice(0, -1),
    { ...lastA, usage: { ...Reflect.get(lastA, "usage"), cacheWrite1h: 1_000 } } as AgentMessage,
    ...onB.slice(onA.length),
  ];
  expect(viewOf(hourCache, A)).toBeUndefined();
  clock += 2 * 60 * 60_000;
  expect(viewOf(hourCache, A)?.switched).toBe(true);
});

it("treats a route without prompt caching as cold on return", () => {
  const onB = [
    ...Array.from({ length: 30 }, (_, index) => exchange(A, index)).flat(),
    ...exchange(B, 40),
  ];
  expect(viewOf(onB, A)).toBeUndefined();
  expect(viewOf(onB, A, onB.length, () => undefined)?.switched).toBe(true);
});

it("starts the returning model's cache clock at its last reply, not a later tool result", () => {
  const onA = Array.from({ length: 30 }, (_, index) => exchange(A, index)).flat();
  const call = reply(A, "running a long build", "call-long");
  clock += 10 * 60_000;
  const result = toolResult("call-long", "built");
  const onB = [...onA, userTurn("build it"), call, result, ...exchange(B, 40)];
  // A last read its cache when it asked for the tool, more than five minutes ago.
  expect(viewOf(onB, A)?.switched).toBe(true);
});

it("checks the returning model's cache when the fallback request is sent", () => {
  const onB = [
    ...Array.from({ length: 30 }, (_, index) => exchange(A, index)).flat(),
    ...exchange(B, 40),
  ];
  const pending = [userTurn("PENDING: retry on A")];
  // Admitted while A's cache was warm; B's retries delayed the fallback past its lifetime.
  expect(viewOf([...onB, ...pending], A, onB.length)).toBeUndefined();
  clock += 10 * 60_000;
  const delayed = viewOf([...onB, ...pending], A, onB.length)!;
  expect(delayed.switched).toBe(true);
  expect(delayed.messages.at(-1)).toEqual(pending[0]);
  // A's later turns repeat the cold decision from its first reply, not the current time.
  const answered = [...onB, ...pending, reply(A, "retried")];
  clock += 2 * 60 * 60_000;
  const later = viewOf([...answered, ...exchange(A, 41)], A)!;
  expect(later.messages.slice(0, delayed.messages.length - 1)).toEqual(
    delayed.messages.slice(0, -1),
  );
});

it.each([400_000, 800_000])("bounds a %d-token transcript on switch and cold return", (tokens) => {
  const maxBytes = handoffMaxBytes(1_000_000);
  // About 4 bytes per token, in 20 KB tool-heavy turns. Serialized bytes include message
  // metadata the cap does not charge.
  const history = Array.from({ length: Math.ceil((tokens * 4) / 20_000) }, (_, index) => [
    userTurn(`step ${index}`),
    reply(A, `running ${index}`, `call-${index}`),
    toolResult(`call-${index}`, "r".repeat(20_000)),
    reply(A, `done ${index}`),
  ]).flat();
  const view = (messages: AgentMessage[], route: string) =>
    selectSwitchView({
      messages,
      pendingStart: messages.length,
      route,
      maxBytes,
      now: clock,
      cacheLifetimeMs: lifetime,
      pointer: () => ({ sessionKey: "agent:main:switch", historyTool: true }),
      entryId: (message) => `id-${Reflect.get(message, "timestamp")}`,
    });
  const sentBytes = (messages: AgentMessage[]) => Buffer.byteLength(JSON.stringify(messages));
  expect(sentBytes(history)).toBeGreaterThan(tokens * 4);
  const switched = view(history, B)!;
  expect(sentBytes(switched.messages)).toBeLessThan(maxBytes * 1.5);
  const onB = [...history, ...exchange(B, 1)];
  // Warm return replays A's own context; a cold one stays bounded.
  expect(view(onB, A)).toBeUndefined();
  clock += 10 * 60_000;
  expect(sentBytes(view(onB, A)!.messages)).toBeLessThan(maxBytes * 1.5);
});

it("keeps each tool result with its call through pins and the fill boundary", () => {
  const items = [
    item("u-1", "user", "goal"),
    item("a-1", "assistant", "calling"),
    item("t-1", "toolResult", "x".repeat(400)),
    item("t-2", "toolResult", "y".repeat(400)),
    item("u-2", "user", "next"),
    item("a-2", "assistant", "calling again"),
    item("t-3", "toolResult", "z".repeat(900)),
  ];
  for (const maxBytes of [600, 1_200, 1_600, 2_200, 4_000]) {
    const { values } = selectHandoff({ items, maxBytes: maxBytes + 1_000, pointer });
    const has = (id: string) => values.includes(items.find((i) => i.id === id)!.value);
    expect(has("t-1")).toBe(has("a-1"));
    expect(has("t-2")).toBe(has("a-1"));
    expect(has("t-3")).toBe(has("a-2"));
  }
});

it("drops pointer ids instead of overrunning a tiny allowance", () => {
  const items = Array.from({ length: 12 }, (_, index) =>
    item(`message-id-${index}`, index % 2 ? "assistant" : "user", "w".repeat(200)),
  );
  const selection = selectHandoff({ items, maxBytes: 420, pointer });
  expect(selection.values).toEqual([]);
  expect(selection.pointer).not.toContain("message-id-");
  expect(Buffer.byteLength(selection.pointer!) + 1).toBeLessThanOrEqual(420);
});

it("reads a ready checkpoint and its kept turns instead of the history it summarized", () => {
  const history = [
    userTurn("GOAL: ship the handoff"),
    ...Array.from({ length: 30 }, (_, index) => exchange(A, index)).flat(),
  ];
  const keptStart = history.length - 6;
  const checkpoint = {
    summary: "CHECKPOINT: the middle decided on the blue rollout.",
    firstKeptEntryId: `id-${Reflect.get(history[keptStart]!, "timestamp")}`,
    tokensBefore: 30_000,
  };
  const view = (messages: AgentMessage[]) =>
    selectSwitchView({
      messages,
      pendingStart: messages.length,
      route: B,
      maxBytes: 20_000,
      now: clock,
      cacheLifetimeMs: lifetime,
      pointer: () => ({ sessionKey: "agent:main:switch", historyTool: true }),
      entryId: (message) => `id-${Reflect.get(message, "timestamp")}`,
      checkpoint: () => checkpoint,
    })!;
  const first = view(history);
  expect(first.messages[1]).toMatchObject({
    role: "compactionSummary",
    summary: checkpoint.summary,
  });
  expect(first.messages.slice(2)).toEqual(history.slice(keptStart));
  expect(JSON.stringify(first.messages)).not.toContain("GOAL: ship the handoff");
  // Later turns on the switched model keep the same prefix.
  const next = [...history, ...exchange(B, 100)];
  expect(view(next).messages.slice(0, first.messages.length)).toEqual(first.messages);
  // A summary that no longer names a turn in this history is not used.
  const unrelated = selectSwitchView({
    messages: history,
    pendingStart: history.length,
    route: B,
    maxBytes: 20_000,
    now: clock,
    cacheLifetimeMs: lifetime,
    pointer: () => ({ sessionKey: "agent:main:switch", historyTool: true }),
    entryId: (message) => `id-${Reflect.get(message, "timestamp")}`,
    checkpoint: () => ({ ...checkpoint, firstKeptEntryId: "missing" }),
  })!;
  expect(JSON.stringify(unrelated.messages)).not.toContain("CHECKPOINT");
});
