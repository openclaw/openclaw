import type { AgentMessage } from "openclaw/plugin-sdk/agent-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentContextPruningConfig } from "../../config/types.agent-defaults.js";
import { freezeJsonSnapshot } from "../../shared/immutable-data.js";
import { serializeCacheTtlToolResultProjections as snapshot } from "./cache-ttl-checkpoint.js";
import { appendAttemptCacheTtlIfNeeded } from "./run/attempt-thread-helpers.js";
import {
  clearEmbeddedSessionPromptStates,
  createToolResultPromptProjectionState as newState,
  retainEmbeddedSessionPromptState as retainState,
  type ToolResultPromptProjectionState,
} from "./session-prompt-state.js";
import {
  projectToolResultMessages,
  pruneExpiredCacheTtlToolResults,
  reconcileToolResultPromptProjectionState as reconcile,
  resolveCacheTtlPruningSettings,
  resolveCacheWriteToReadRatio,
  restoreCacheTtlToolResultProjections as restore,
  truncateOversizedToolResultsInMessages as truncate,
} from "./tool-result-truncation.js";

afterEach(() =>
  clearEmbeddedSessionPromptStates(["ordinary-turn-teardown", "cache-ttl-soft", "cache-ttl-hard"]),
);
const replayToolResultPromptProjections = (
  messages: AgentMessage[],
  state: ToolResultPromptProjectionState,
) => projectToolResultMessages({ messages, projectionState: newState(state) }).messages;
const NOW = 1_000_000;
const checkpoint = (data: unknown) => [{ type: "custom", customType: "openclaw.cache-ttl", data }];

function assistant(content: unknown = [{ type: "text", text: "assistant" }]): AgentMessage {
  return {
    role: "assistant",
    content,
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    timestamp: 1,
  } as AgentMessage;
}

function user(text: string): AgentMessage {
  return { role: "user", content: text, timestamp: 1 };
}

function tool(params: { id: string; text?: unknown; image?: boolean }): AgentMessage {
  return {
    role: "toolResult",
    toolCallId: params.id,
    toolName: "read",
    content: [
      ...(params.image ? [{ type: "image", data: "AA==", mimeType: "image/png" }] : []),
      { type: "text", text: params.text ?? "result" },
    ],
    details: { source: params.id },
    isError: params.id === "error",
    timestamp: 42,
  } as AgentMessage;
}

function prunableHistory(oldTools: AgentMessage[]): AgentMessage[] {
  return [
    user("first"),
    assistant(),
    ...oldTools,
    ...["second", "third", "fourth"].flatMap((text) => [user(text), assistant()]),
  ];
}

function addNewRound(history: AgentMessage[]): AgentMessage[] {
  return [
    ...history,
    assistant(),
    tool({ id: "new", text: "b".repeat(5_000) }),
    ...Array.from({ length: 3 }, () => assistant()),
  ];
}

function settings(config: AgentContextPruningConfig = { mode: "cache-ttl" }) {
  const resolved = resolveCacheTtlPruningSettings(config);
  if (!resolved) {
    throw new Error("expected cache-TTL settings");
  }
  return resolved;
}

type PruningOptions = Partial<
  Omit<Parameters<typeof pruneExpiredCacheTtlToolResults>[0], "messages">
>;
function project(messages: AgentMessage[], options: PruningOptions = {}): AgentMessage[] {
  return pruneExpiredCacheTtlToolResults({
    messages,
    settings: settings(),
    contextWindowTokens: 1_000,
    lastCacheTouchAt: NOW - 300_000,
    dropThinkingBlocksForEstimate: false,
    now: NOW,
    projectionState: newState(),
    pruneNewRounds: true,
    ...options,
  });
}

function toolText(messages: AgentMessage[], id: string): string {
  const message = messages.find(
    (candidate) => candidate.role === "toolResult" && candidate.toolCallId === id,
  );
  if (!message || message.role !== "toolResult") {
    throw new Error(`missing tool result ${id}`);
  }
  return message.content
    .flatMap((block) =>
      block.type === "text" && typeof block.text === "string" ? [block.text] : [],
    )
    .join("\n");
}

describe("cache-TTL tool-result projection", () => {
  it.each(["soft", "hard", "restored-hard", "restored-text"] as const)(
    "freezes owned %s content without reinspecting its descriptors",
    (mode) => {
      const state = newState();
      const key = "tool:old:42";
      const messages = prunableHistory(
        Array.from({ length: mode === "hard" ? 18 : 1 }, (_, index) =>
          tool({ id: index === 0 ? "old" : `old-${index}`, text: "x".repeat(6_000) }),
        ),
      );
      if (mode === "restored-hard") {
        restore(
          state,
          checkpoint({
            prunedToolResults: [{ key, mode: "hard", placeholder: "[restored]" }],
          }),
        );
      }
      using descriptors = vi.spyOn(Object, "getOwnPropertyDescriptor");
      if (mode === "restored-text") {
        restore(
          state,
          checkpoint({
            prunedToolResults: [],
            frozenToolResults: [{ key, sourceHash: "source", texts: ["first", "second"] }],
          }),
        );
      } else {
        project(messages, { projectionState: state });
      }
      const inspected = new Set(descriptors.mock.calls.map(([value]) => value));
      descriptors.mockRestore();
      const projection = state.replacements.get(key)!;
      const payload = projection.cacheTtl ? projection.content : projection.texts;
      expect(Object.isFrozen(payload)).toBe(true);
      expect(inspected.has(payload)).toBe(false);
      expect(Reflect.set(payload, "0", "rewritten")).toBe(false);
      expect(toolText(messages, "old")).toBe("x".repeat(6_000));
      const texts = projection.cacheTtl
        ? projection.content.map((block) => {
            expect(Object.isFrozen(block)).toBe(true);
            expect(inspected.has(block)).toBe(false);
            expect(Reflect.set(block, "text", "rewritten")).toBe(false);
            return block.type === "text" ? block.text : "";
          })
        : projection.texts;
      expect(texts).toEqual(
        mode === "restored-text"
          ? ["first", "second"]
          : [
              expect.stringContaining(
                mode === "restored-hard"
                  ? "[restored]"
                  : mode === "hard"
                    ? "content cleared"
                    : "Tool result trimmed",
              ),
            ],
      );
    },
  );

  it.each(["mutable", "shallow", "deep"])(
    "invalidates rewritten %s sources without losing another session's projection",
    (mode) => {
      const block = { type: "text" as const, text: "original".repeat(1_000) };
      let source = { ...tool({ id: "same" }), content: [block] };
      if (mode === "shallow") {
        Object.freeze(source.content);
        Object.freeze(source);
      } else if (mode === "deep") {
        freezeJsonSnapshot(source);
      }
      const state = newState();
      const other = newState();
      const otherMessages = [freezeJsonSnapshot(tool({ id: "same", text: "other".repeat(1_000) }))];
      const sent = truncate([source], 128_000, 500, 1_000, state).messages;
      const otherSent = truncate(otherMessages, 128_000, 500, 1_000, other).messages;
      reconcile([source], state);
      expect(replayToolResultPromptProjections([source], state)).toEqual(sent);
      if (mode === "deep") {
        source = freezeJsonSnapshot({ ...source, content: [{ type: "text", text: "rewritten" }] });
      } else {
        block.text = "rewritten";
      }
      reconcile([source], state);
      reconcile(otherMessages, other);
      expect(state.sourceHashByKey.size).toBe(0);
      expect(state.replacements.size).toBe(0);
      expect(replayToolResultPromptProjections([source], state)).toEqual([source]);
      expect(replayToolResultPromptProjections(otherMessages, other)).toEqual(otherSent);
    },
  );

  it.each(["cache-TTL", "aggregate"])(
    "replays %s bytes for a fork without pruning new results or changing parent state",
    (kind) => {
      const state = newState();
      const history = prunableHistory([
        tool({ id: "old", text: "a".repeat(100_000) }),
        tool({ id: "older", text: "c".repeat(100_000) }),
      ]);
      const sent =
        kind === "cache-TTL"
          ? project(history, { projectionState: state })
          : truncate(history, 128_000, 100_000, 1_000, state).messages;
      expect(toolText(sent, "old").length).toBeLessThan(100_000);
      const freshResult = tool({ id: "fresh", text: "b".repeat(100_000) });
      const before = structuredClone(state);

      expect(replayToolResultPromptProjections([...history, freshResult], state)).toEqual([
        ...sent,
        freshResult,
      ]);
      expect(state).toEqual(before);
      expect(toolText(history, "old")).toBe("a".repeat(100_000));
    },
  );

  it("preserves ordinary projected bytes across turn teardown and compaction", () => {
    const maxChars = 4_000;
    const sessionId = "ordinary-turn-teardown";

    using initialLease = retainState(sessionId);
    const state = initialLease.state.toolResults;
    const history: AgentMessage[] = [user("start")];
    let sent: AgentMessage[] = [];
    for (let batch = 0; batch < 3; batch++) {
      history.push(
        assistant(),
        tool({ id: `batch-${batch}`, text: `${batch}`.repeat(6_000), image: true }),
      );
      sent = truncate(history, 128_000, maxChars, 8_000, state).messages;
    }
    expect(sent.filter((message) => message.role === "toolResult")).toHaveLength(3);
    expect(toolText(sent, "batch-0")).toContain("chars omitted");
    expect(
      [0, 1, 2].reduce((sum, batch) => sum + toolText(sent, `batch-${batch}`).length, 0),
    ).toBeGreaterThan(8_000);
    const markerData = JSON.stringify(snapshot(state));
    const entries = checkpoint(JSON.parse(markerData));
    initialLease[Symbol.dispose]();
    using restoredLease = retainState(sessionId);
    const restored = restoredLease.state.toolResults;
    expect(restored).not.toBe(state);
    restore(restored, entries);
    expect(JSON.stringify(truncate(history, 128_000, maxChars, 8_000, restored).messages)).toBe(
      JSON.stringify(sent),
    );
    const compacted = [user("summary"), ...history.slice(-2)];
    reconcile(compacted, restored);
    expect(restored).toMatchObject({ frozen: { size: 1 }, replacements: { size: 1 } });
    const compactedSnapshot = snapshot(restored);
    expect(JSON.stringify(compactedSnapshot)).not.toContain("batch-0");
    const reopened = newState();
    restore(reopened, [{ ...entries[0], data: compactedSnapshot }]);
    expect(truncate(compacted, 128_000, maxChars, 8_000, reopened).messages).toEqual([
      user("summary"),
      ...sent.slice(-2),
    ]);
  });

  it.each(["soft", "hard"] as const)(
    "replays %s pruning after TTL refresh and restart, until compaction/reset",
    async (mode) => {
      const sessionId = `cache-ttl-${mode}`;
      clearEmbeddedSessionPromptStates([sessionId]);

      const messages = prunableHistory(
        Array.from({ length: mode === "hard" ? 18 : 1 }, (_, index) =>
          tool({ id: `tool-${index}`, text: `${index}:` + "x".repeat(6_000), image: true }),
        ),
      );
      using initialLease = retainState(sessionId);
      const state = initialLease.state.toolResults;
      truncate(messages, 1_000, 5_500, 100_000, state);
      let pruningRounds = 0;
      const options = { projectionState: state, onPruned: () => pruningRounds++ };
      const first = project(messages, options);
      expect(toolText(first, "tool-0")).toContain(
        mode === "hard" ? "content cleared" : "Tool result trimmed",
      );
      const second = project(messages, { ...options, lastCacheTouchAt: NOW });
      expect(second).toEqual(first);
      expect(pruningRounds).toBe(1);
      const sent = truncate(second, 1_000, 2_500, 100_000, state).messages;
      expect(truncate(messages, 1_000, 2_500, 100_000, state).messages).toEqual(sent);
      const entries: { type: string; customType: string; data: unknown }[] = [];
      const sessionManager = {
        getEntries: () => entries,
        appendCustomEntryAsync: async (customType: string, data: unknown) => {
          const serialized = JSON.stringify(data);
          entries.push({ type: "custom", customType, data: JSON.parse(serialized) });
        },
      };
      using _ = vi.spyOn(Date, "now").mockReturnValueOnce(NOW);
      await appendAttemptCacheTtlIfNeeded({
        sessionManager,
        config: { agents: { defaults: { contextPruning: { mode: "cache-ttl" } } } },
        provider: "anthropic",
        modelId: "claude-sonnet-4-6",
        timedOutDuringCompaction: false,
        compactionOccurredThisAttempt: false,
        isCacheTtlEligibleProvider: () => true,
        toolResultPromptProjectionState: state,
      });
      expect(entries.at(-1)?.data).toMatchObject({
        timestamp: NOW,
        prunedToolResults: expect.arrayContaining([
          expect.objectContaining({ key: expect.stringContaining("tool-0"), mode }),
        ]),
      });
      expect(JSON.stringify(entries.at(-1)?.data)).not.toContain("x".repeat(20));
      clearEmbeddedSessionPromptStates([sessionId]);
      using restartedLease = retainState(sessionId);
      const restarted = restartedLease.state.toolResults;
      restore(restarted, entries);
      const restored = project(messages, {
        projectionState: restarted,
        lastCacheTouchAt: NOW,
        onPruned: () => pruningRounds++,
      });
      expect(restored).toEqual(first);
      expect(pruningRounds).toBe(1);
      expect(truncate(restored, 1_000, 2_500, 100_000, restarted).messages).toEqual(sent);
      const compacted = [user("summary"), ...messages.slice(-4)];
      reconcile(compacted, restarted);
      expect(restarted.replacements.size).toBe(0);
      restore(restarted, entries);
      project(compacted, { projectionState: restarted, lastCacheTouchAt: NOW });
      expect(restarted).toMatchObject({
        replacements: { size: 0 },
        restoredCacheTtl: { size: 0 },
      });
      clearEmbeddedSessionPromptStates([sessionId]);
      using resetLease = retainState(sessionId);
      expect(resetLease.state.toolResults.replacements.size).toBe(0);
    },
  );

  it("keeps pruned bytes when a later result makes a tool identity ambiguous", () => {
    const messages = prunableHistory([tool({ id: "reused", text: "a".repeat(5_000) })]);
    const state = newState();
    const sent = project(messages, { projectionState: state });
    const entries = checkpoint(snapshot(state));
    const expanded = [...messages, tool({ id: "reused", text: "b".repeat(5_000) })];
    const continued = project(expanded, { projectionState: state, lastCacheTouchAt: NOW });
    expect(JSON.stringify(continued.slice(0, messages.length))).toBe(JSON.stringify(sent));
    const restarted = newState();
    restore(restarted, entries);
    const restored = project(expanded, { projectionState: restarted, lastCacheTouchAt: NOW });
    expect(JSON.stringify(restored)).toBe(JSON.stringify(continued));
  });

  it("preserves a restored soft projection with non-array content on later replay", () => {
    const state = newState();
    restore(state, checkpoint({ prunedToolResults: [{ key: "tool:old:42", mode: "soft" }] }));
    // SAFETY: older malformed plugin content is handled by the existing replay guard.
    const original = freezeJsonSnapshot({
      ...tool({ id: "old" }),
      content: null,
    }) as unknown as AgentMessage;
    truncate([original], 128_000, 5_000, 20_000, state);
    const result = truncate(
      [freezeJsonSnapshot({ ...original, content: [] }) as AgentMessage],
      128_000,
      5_000,
      20_000,
      state,
    );
    expect(result.messages[0]).toMatchObject({ role: "toolResult", content: null });
  });

  it.each(["server", "TTL"])(
    "gates new %s pruning rounds without undoing live or restored projections",
    (owner) => {
      const state = newState();
      const history = prunableHistory([tool({ id: "old", text: "a".repeat(5_000) })]);
      const first = project(history, { projectionState: state });
      const underThreshold = { contextWindowTokens: 100_000 };
      const entries = checkpoint(snapshot(state));
      const expanded = addNewRound(history);
      const gate =
        owner === "server"
          ? { pruneNewRounds: false }
          : { ...underThreshold, lastCacheTouchAt: NOW };
      const live = project(expanded, { projectionState: state, ...gate });
      expect(toolText(live, "old")).toBe(toolText(first, "old"));
      expect(toolText(live, "new")).toBe("b".repeat(5_000));
      if (owner === "server") {
        const restarted = newState();
        restore(restarted, entries);
        const restored = project(expanded, { projectionState: restarted, ...gate });
        expect(toolText(restored, "old")).toBe(toolText(first, "old"));
        expect(toolText(restored, "new")).toBe("b".repeat(5_000));
      } else {
        const crossed = project(expanded, { projectionState: state, lastCacheTouchAt: NOW });
        expect(toolText(crossed, "old")).toBe(toolText(first, "old"));
        expect(toolText(crossed, "new")).toContain("[Tool result trimmed:");
      }
    },
  );

  it.each([
    ["inside the TTL", NOW - 1_000],
    ["with no cache touch recorded", null],
  ])("opens a pruning round once context crosses the soft-trim ratio %s", (_name, touch) => {
    const history = prunableHistory([tool({ id: "old", text: "a".repeat(5_000) })]);
    const pruned = project(history, { lastCacheTouchAt: touch, now: NOW });
    expect(toolText(pruned, "old")).toContain("[Tool result trimmed:");
  });

  it("keeps a TTL-live session untouched while context stays under the soft-trim ratio", () => {
    const history = prunableHistory([tool({ id: "old", text: "a".repeat(5_000) })]);
    const result = project(history, {
      contextWindowTokens: 100_000,
      lastCacheTouchAt: NOW - 1_000,
    });
    expect(result).toBe(history);
  });

  it.each([
    ["inside the saved TTL", NOW - 1_000],
    ["with no cache touch recorded", null],
  ])("keeps a saved TTL as the delay and opens no round %s", (_name, touch) => {
    const history = prunableHistory([tool({ id: "old", text: "a".repeat(5_000) })]);
    const saved = settings({ mode: "cache-ttl", ttl: "5m" });
    expect(project(history, { settings: saved, lastCacheTouchAt: touch, now: NOW })).toBe(history);
  });

  it("opens a round once the saved TTL has elapsed and context crosses the soft-trim ratio", () => {
    const history = prunableHistory([tool({ id: "old", text: "a".repeat(5_000) })]);
    const saved = settings({ mode: "cache-ttl", ttl: "5m" });
    const pruned = project(history, {
      settings: saved,
      lastCacheTouchAt: NOW - 300_000,
      now: NOW,
    });
    expect(toolText(pruned, "old")).toContain("[Tool result trimmed:");
  });

  it("opens no round when the TTL is disabled", () => {
    const history = prunableHistory([tool({ id: "old", text: "a".repeat(5_000) })]);
    const off = { ...settings(), ttlMs: 0 };
    expect(project(history, { settings: off, lastCacheTouchAt: NOW - 1_000 })).toBe(history);
  });

  it("normalizes TTL, hard-clear, and deny-first tool matching once", () => {
    expect(resolveCacheTtlPruningSettings(undefined)).toBeUndefined();
    expect(resolveCacheTtlPruningSettings({ mode: "off" })).toBeUndefined();
    expect(settings({ mode: "cache-ttl", ttl: "invalid" }).ttlMs).toBe(300_000);
    expect(settings({ mode: "cache-ttl", ttl: "1h" }).ttlMs).toBe(3_600_000);
    expect(settings().ttlConfigured).toBe(false);
    expect(settings({ mode: "cache-ttl", ttl: "1h" }).ttlConfigured).toBe(true);
    expect(settings({ mode: "cache-ttl", ttl: "invalid" }).ttlConfigured).toBe(true);

    const configured = settings({
      mode: "cache-ttl",
      tools: { allow: ["READ*"], deny: ["read_secret"] },
      hardClear: { enabled: false, placeholder: "  custom  " },
    });
    expect(configured).toMatchObject({ hardClear: false, placeholder: "custom" });
    expect(configured.isToolPrunable("read_file")).toBe(true);
    expect(configured.isToolPrunable("READ_SECRET")).toBe(false);
    expect(configured.isToolPrunable("exec")).toBe(false);
    expect(settings().isToolPrunable("anything")).toBe(true);
  });

  it("replaces images and serializes malformed text before hard eligibility", () => {
    const malformed = { payload: "m".repeat(5_000) };
    const result = project(prunableHistory([tool({ id: "image", text: malformed, image: true })]), {
      contextWindowTokens: 4_000,
    });
    const text = toolText(result, "image");
    expect(text).toContain("[image removed during context pruning]");
    expect(text).toContain("[Tool result trimmed:");
  });

  it("drops old thinking only for pressure estimation", () => {
    const messages = prunableHistory([tool({ id: "thinking", text: "x".repeat(4_001) })]);
    messages[1] = assistant([
      { type: "thinking", thinking: "hidden", thinkingSignature: "s".repeat(40_000) },
      { type: "text", text: { malformed: "m".repeat(40_000) } },
      { type: "text", text: "done" },
    ]);
    expect(toolText(project(messages, { contextWindowTokens: 20_000 }), "thinking")).toContain(
      "[Tool result trimmed:",
    );
    expect(
      project(messages, { contextWindowTokens: 20_000, dropThinkingBlocksForEstimate: true }),
    ).toBe(messages);
  });

  it("preserves visible spill-file pointers on hard-clear and across checkpoint restore", () => {
    const fullSpillPath = "/tmp/openclaw-exec-full.log";
    const partialSpillPath = "/tmp/openclaw-exec-partial.log";
    const hiddenSpillPath = "/tmp/openclaw-exec-hidden.log";
    const makeSpillTool = (
      id: string,
      path: string,
      opts?: { visible?: boolean; truncated?: boolean; chars?: number },
    ): AgentMessage =>
      ({
        ...tool({
          id,
          text:
            opts?.visible === false
              ? "z".repeat(6_000)
              : `${"h".repeat(2_500)}\nFull output: ${path}\n${"t".repeat(2_500)}`,
        }),
        details: {
          spill: {
            path,
            ...(opts?.truncated ? { truncated: true } : {}),
            ...(opts?.chars !== undefined ? { chars: opts.chars } : {}),
          },
        },
      }) as AgentMessage;

    const state = newState();
    const messages = prunableHistory([
      makeSpillTool("spill-full", fullSpillPath),
      makeSpillTool("spill-partial", partialSpillPath, { truncated: true, chars: 12_345 }),
      makeSpillTool("spill-hidden", hiddenSpillPath, { visible: false }),
      ...Array.from({ length: 16 }, (_, index) =>
        tool({ id: `filler-${index}`, text: "x".repeat(6_000) }),
      ),
    ]);

    const pruned = project(messages, { projectionState: state });
    const fullText = toolText(pruned, "spill-full");
    expect(fullText).toContain("[Old tool result content cleared]");
    expect(fullText).toContain(`full output preserved — Full output: ${fullSpillPath}`);

    const partialText = toolText(pruned, "spill-partial");
    expect(partialText).toContain("[Old tool result content cleared]");
    expect(partialText).toContain(
      `partial output preserved — Full output: ${partialSpillPath} (first 12345 chars)`,
    );

    const hiddenText = toolText(pruned, "spill-hidden");
    expect(hiddenText).toBe("[Old tool result content cleared]");
    expect(hiddenText).not.toContain(hiddenSpillPath);

    // Checkpoint restore replays identical hard-cleared spill pointers across restarts.
    const restored = newState();
    restore(restored, checkpoint(snapshot(state)));
    const replayed = project(messages, { projectionState: restored, pruneNewRounds: false });
    expect(toolText(replayed, "spill-full")).toBe(fullText);
    expect(toolText(replayed, "spill-partial")).toBe(partialText);
    expect(toolText(replayed, "spill-hidden")).toBe(hiddenText);
  });

  it("preserves a middle-placed spill pointer when soft-pruning slices out the middle", () => {
    const spillPath = "/tmp/openclaw-exec-middle.log";
    const middleSpill: AgentMessage = {
      ...tool({
        id: "soft-middle",
        text: `${"a".repeat(2_000)}\n… [lines 40-180 folded — Full output: ${spillPath}]\n${"b".repeat(2_000)}`,
      }),
      details: { spill: { path: spillPath } },
    } as AgentMessage;

    const pruned = project(prunableHistory([middleSpill]), { contextWindowTokens: 2_000 });
    const text = toolText(pruned, "soft-middle");
    expect(text).toContain("[Tool result trimmed:");
    expect(text).toContain(`Full output: ${spillPath}`);
  });
});

describe("warm cache-busting tool-result eviction", () => {
  it("computes TTL-price-aware cacheWrite-to-cacheRead ratios per retention tier", () => {
    // Short retention uses configured cacheWrite (or input when cacheWrite is 0): 10x / 12.5x
    expect(
      resolveCacheWriteToReadRatio({
        cost: { input: 2.5, cacheRead: 0.25, cacheWrite: 0 },
        retention: "short",
      }),
    ).toBe(10);
    expect(
      resolveCacheWriteToReadRatio({
        cost: { input: 3, cacheRead: 0.3, cacheWrite: 3.75 },
        retention: "short",
      }),
    ).toBe(12.5);
    // Long retention accounts for the 2x extended-cache write tier: 20x
    expect(
      resolveCacheWriteToReadRatio({
        cost: { input: 2.5, cacheRead: 0.25, cacheWrite: 0 },
        retention: "long",
      }),
    ).toBe(20);
    expect(
      resolveCacheWriteToReadRatio({
        cost: { input: 3, cacheRead: 0.3, cacheWrite: 3.75 },
        retention: "long",
      }),
    ).toBe(20);
    // Disabled, undefined, or unpriced routes return undefined
    expect(
      resolveCacheWriteToReadRatio({
        cost: { input: 2.5, cacheRead: 0.25, cacheWrite: 0 },
        retention: "none",
      }),
    ).toBeUndefined();
    expect(
      resolveCacheWriteToReadRatio({
        cost: { input: 2.5, cacheRead: 0.25, cacheWrite: 0 },
        retention: undefined,
      }),
    ).toBeUndefined();
    expect(
      resolveCacheWriteToReadRatio({
        cost: { input: 0, cacheRead: 0, cacheWrite: 0 },
        retention: "short",
      }),
    ).toBeUndefined();
  });

  it("evicts dead tool results while cache is warm, preserves spill pointers, and stays warm on subsequent turns", () => {
    const spillPath = "/tmp/openclaw-warm-bust.log";
    const state = newState();
    const onPruned = vi.fn();
    const oldBigSpill: AgentMessage = {
      ...tool({
        id: "old-big",
        text: `${"x".repeat(52_000)}\nFull output: ${spillPath}`,
      }),
      details: { spill: { path: spillPath } },
    } as AgentMessage;
    const recent = [
      tool({ id: "recent-1", text: "r1".repeat(500) }),
      tool({ id: "recent-2", text: "r2".repeat(500) }),
      tool({ id: "recent-3", text: "r3".repeat(500) }),
    ];
    const messages: AgentMessage[] = [
      user("start"),
      assistant(),
      oldBigSpill,
      assistant(),
      recent[0]!,
      assistant(),
      recent[1]!,
      assistant(),
      recent[2]!,
    ];

    // Cache is warm (only 10s elapsed on a 5m TTL).
    const pruned = project(messages, {
      lastCacheTouchAt: NOW - 10_000,
      now: NOW,
      projectionState: state,
      cacheWriteToReadRatio: 10,
      onPruned,
    });
    expect(onPruned).toHaveBeenCalledTimes(1);
    const clearedText = toolText(pruned, "old-big");
    expect(clearedText).toContain("[Old tool result content cleared]");
    expect(clearedText).toContain(`full output preserved — Full output: ${spillPath}`);
    // Last 3 tool results remain untouched.
    expect(toolText(pruned, "recent-1")).toBe("r1".repeat(500));
    expect(toolText(pruned, "recent-2")).toBe("r2".repeat(500));
    expect(toolText(pruned, "recent-3")).toBe("r3".repeat(500));

    // Next turn in the same warm burst replays the frozen stub without busting again.
    const nextTurn = [...messages, assistant(), tool({ id: "recent-4", text: "r4".repeat(500) })];
    const replayed = project(nextTurn, {
      lastCacheTouchAt: NOW - 5_000,
      now: NOW + 5_000,
      projectionState: state,
      cacheWriteToReadRatio: 10,
      onPruned,
    });
    expect(onPruned).toHaveBeenCalledTimes(1);
    expect(toolText(replayed, "old-big")).toBe(clearedText);
  });

  it("scales eviction thresholds with cacheWriteToReadRatio (fires at 10x OpenAI, holds at 20x Anthropic 1h)", () => {
    const messages: AgentMessage[] = [
      user("start"),
      assistant(),
      tool({ id: "old-mid", text: "m".repeat(55_000) }),
      assistant(),
      tool({ id: "r1", text: "a".repeat(400) }),
      assistant(),
      tool({ id: "r2", text: "b".repeat(400) }),
      assistant(),
      tool({ id: "r3", text: "c".repeat(400) }),
    ];

    // At 20x (Anthropic 1h), minDeadChars is 96K -> 55K stays cached without busting.
    const onPruned20x = vi.fn();
    const kept20x = project(messages, {
      lastCacheTouchAt: NOW - 10_000,
      now: NOW,
      settings: settings({ mode: "cache-ttl", ttl: "5m" }),
      cacheWriteToReadRatio: 20,
      onPruned: onPruned20x,
    });
    expect(onPruned20x).not.toHaveBeenCalled();
    expect(toolText(kept20x, "old-mid")).toBe("m".repeat(55_000));

    // At 10x (OpenAI), minDeadChars is 48K and D/S >> 0.8 -> evicts cleanly.
    const onPruned10x = vi.fn();
    const evicted10x = project(messages, {
      lastCacheTouchAt: NOW - 10_000,
      now: NOW,
      settings: settings({ mode: "cache-ttl", ttl: "5m" }),
      cacheWriteToReadRatio: 10,
      onPruned: onPruned10x,
    });
    expect(onPruned10x).toHaveBeenCalledTimes(1);
    expect(toolText(evicted10x, "old-mid")).toContain("[Old tool result content cleared]");
  });

  it("picks the highest-D/S suffix to keep earlier large prefixes cached", () => {
    const messages: AgentMessage[] = [
      user("start"),
      assistant(),
      // Early small tool result followed by a huge assistant message we want to keep cached.
      tool({ id: "early-small", text: "e".repeat(3_000) }),
      assistant([{ type: "text", text: "A".repeat(80_000) }]),
      // Late heavy tool result that dominates the tail.
      tool({ id: "late-huge", text: "L".repeat(60_000) }),
      assistant(),
      tool({ id: "r1", text: "1".repeat(300) }),
      assistant(),
      tool({ id: "r2", text: "2".repeat(300) }),
      assistant(),
      tool({ id: "r3", text: "3".repeat(300) }),
    ];

    const onPruned = vi.fn();
    const pruned = project(messages, {
      lastCacheTouchAt: NOW - 10_000,
      now: NOW,
      cacheWriteToReadRatio: 10,
      onPruned,
    });
    expect(onPruned).toHaveBeenCalledTimes(1);
    // Early small tool result stays untouched so the 80K assistant turn stays in prefix cache!
    expect(toolText(pruned, "early-small")).toBe("e".repeat(3_000));
    expect(toolText(pruned, "late-huge")).toContain("[Old tool result content cleared]");
  });

  it("stays silent when ratio is omitted, hardClear is off, or tools are denied", () => {
    const messages: AgentMessage[] = [
      user("start"),
      assistant(),
      tool({ id: "old-big", text: "x".repeat(60_000) }),
      assistant(),
      tool({ id: "r1", text: "1".repeat(300) }),
      assistant(),
      tool({ id: "r2", text: "2".repeat(300) }),
      assistant(),
      tool({ id: "r3", text: "3".repeat(300) }),
    ];

    const noRatio = project(messages, {
      lastCacheTouchAt: NOW - 10_000,
      now: NOW,
      settings: settings({ mode: "cache-ttl", ttl: "5m" }),
    });
    expect(toolText(noRatio, "old-big")).toBe("x".repeat(60_000));

    const hardClearOff = project(messages, {
      lastCacheTouchAt: NOW - 10_000,
      now: NOW,
      settings: settings({ mode: "cache-ttl", ttl: "5m", hardClear: { enabled: false } }),
      cacheWriteToReadRatio: 10,
    });
    expect(toolText(hardClearOff, "old-big")).toBe("x".repeat(60_000));

    const denied = project(messages, {
      lastCacheTouchAt: NOW - 10_000,
      now: NOW,
      settings: settings({ mode: "cache-ttl", ttl: "5m", tools: { deny: ["read"] } }),
      cacheWriteToReadRatio: 10,
    });
    expect(toolText(denied, "old-big")).toBe("x".repeat(60_000));
  });

  it("protects the last three assistant turns even when a turn issues multiple parallel tool calls", () => {
    const messages: AgentMessage[] = [
      user("start"),
      assistant(),
      tool({ id: "recent-big", text: "b".repeat(60_000) }),
      // Only 1 assistant turn after recent-big, issuing 3 parallel tool calls:
      assistant(),
      tool({ id: "p1", text: "1".repeat(200) }),
      tool({ id: "p2", text: "2".repeat(200) }),
      tool({ id: "p3", text: "3".repeat(200) }),
    ];

    const onPruned = vi.fn();
    const pruned = project(messages, {
      lastCacheTouchAt: NOW - 10_000,
      now: NOW,
      cacheWriteToReadRatio: 10,
      onPruned,
    });
    expect(onPruned).not.toHaveBeenCalled();
    expect(toolText(pruned, "recent-big")).toBe("b".repeat(60_000));
  });
});
