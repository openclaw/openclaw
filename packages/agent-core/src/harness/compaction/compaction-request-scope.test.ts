import { describe, expect, it } from "vitest";
import type { AgentMessage } from "../../types.js";
import {
  buildSessionContext,
  collectSessionContextEntryFact,
  iterateSessionContextEntryFacts,
} from "../session/session.js";
import type { SessionTreeEntry } from "../types.js";
import {
  collectCompactionPreparationEntryFact,
  prepareCompactionEntryFacts,
} from "./compaction-preparation.js";
import { prepareCompaction, estimateTokens } from "./compaction.js";
import {
  createContextUsage,
  createMessageEntry as messageEntry,
} from "./compaction.test-support.js";
import {
  assistant as assistantMessage,
  toolResult,
  toolCall,
  user,
} from "./shard-fixtures.test-support.js";
import { compactionEntry } from "./summary-capture.test-support.js";

const settings = { enabled: true, reserveTokens: 1_000, keepRecentTokens: 1 };
const assistant = (text: string, timestamp: number): AgentMessage =>
  assistantMessage(text, { model: "summary-model", usage: createContextUsage(1), timestamp });

function prepare(entries: SessionTreeEntry[], pendingEntryId?: string) {
  const result = prepareCompaction(
    entries,
    settings,
    "unresolved",
    pendingEntryId ? { requestBoundary: { entryId: pendingEntryId, preserve: false } } : undefined,
  );
  if (!result.ok || !result.value) {
    throw new Error("expected compactable history");
  }
  return result.value;
}

describe("manual compaction requests", () => {
  it("preserves a prior pending request when fallback has no authoritative replacement", () => {
    const request = "Review the patch; do not deploy it.";
    const entries: SessionTreeEntry[] = [
      messageEntry(assistant("Prior retained work", 1), 0),
      compactionEntry(
        1,
        `## Latest unresolved user request\n${JSON.stringify(request)}\n\nPrior work continues.`,
        "entry-0",
        {
          id: "prior-compaction",
          tokensBefore: 100,
          details: { readFiles: [], modifiedFiles: [], latestUnresolvedUserRequest: request },
        },
      ),
      messageEntry(assistant("Still working.", 3), 2),
      messageEntry(assistant("Still working after a tool result.", 4), 3),
    ];
    const prepared = prepareCompaction(entries, settings);
    if (!prepared.ok || !prepared.value) {
      throw new Error("expected compactable history");
    }
    expect(prepared.value.latestUnresolvedUserRequest).toBeUndefined();
  });
});

describe("run-owned compaction requests", () => {
  it("attributes a split internal run without reviving completed human work", () => {
    const source = "Inspect the worker artifact; do not publish it.";
    const entries = [
      messageEntry(user("Completed human task", 1), 0),
      messageEntry(assistant("Completed.", 2), 1),
      messageEntry(Object.assign(user(source, 3), { provenance: { kind: "inter_session" } }), 2),
      messageEntry(assistant("The internal task is still running.", 4), 3),
    ];
    const preparation = prepare(entries);
    expect(preparation.requestSelection).toEqual({ state: "none" });
    expect(preparation.latestUnresolvedUserRequest).toBeUndefined();
    expect(preparation.isSplitTurn).toBe(true);
  });

  it("keeps the admitted human request across later internal updates", () => {
    const request = "Review the patch; do not deploy it.";
    const entries = [
      messageEntry(user("Completed earlier task", 1), 0),
      messageEntry(assistant("Completed.", 2), 1),
      messageEntry(user(request, 3), 2),
      messageEntry(assistant("Review started.", 4), 3),
      messageEntry(
        Object.assign(user("Worker update", 5), {
          provenance: { kind: "inter_session" },
        }),
        4,
      ),
      messageEntry(assistant("Review continues.", 6), 5),
    ];
    expect(prepare(entries, "entry-2")).toMatchObject({
      requestSelection: { state: "unresolved", request },
      latestUnresolvedUserRequest: request,
    });
  });

  it("does not carry a prior checkpoint's pending ask into a new internal run", () => {
    const entries: SessionTreeEntry[] = [
      messageEntry(assistant("Prior retained work", 1), 0),
      compactionEntry(
        1,
        'Generated recovery context.\n\n## Pending user asks\n- Old human ask\n\n## Decisions\nPrior work completed.\n\n## Latest unresolved user request\n"Old human ask"\n\n',
        "entry-0",
        {
          id: "prior-compaction",
          tokensBefore: 100,
          details: {
            readFiles: [],
            modifiedFiles: [],
            latestUnresolvedUserRequest: "Old human ask",
          },
        },
      ),
      messageEntry(
        Object.assign(user("Independent cron task", 3), {
          provenance: { kind: "internal_system" },
        }),
        2,
      ),
      messageEntry(assistant("Working on cron.", 4), 3),
    ];
    const preparation = prepare(entries);
    expect(preparation.requestSelection).toEqual({ state: "none" });
    expect(preparation.latestUnresolvedUserRequest).toBeUndefined();
  });
});

it("prepares detached source indexes with reset retention, exact usage and unchanged file outcomes", () => {
  const payload = "DISCARDED_BODY".repeat(10_000);
  const entries: SessionTreeEntry[] = [
    {
      type: "custom",
      id: "invalid",
      parentId: null,
      timestamp: new Date(0).toISOString(),
      customType: "openclaw.background-result-placement",
      data: {},
    },
    messageEntry(user("old request"), 0),
    messageEntry(
      assistantMessage([
        {
          type: "toolCall",
          id: "write",
          name: "write",
          arguments: { path: "/output", body: payload },
        },
      ]),
      1,
    ),
    messageEntry(
      toolResult(payload, { toolCallId: "write", toolName: "write", details: { changed: false } }),
      2,
    ),
    {
      type: "reset",
      id: "reset",
      parentId: "entry-2",
      timestamp: new Date(0).toISOString(),
      reason: "new",
      firstKeptEntryId: "entry-0",
    },
    messageEntry(user("new request " + "中𠀀".repeat(2000)), 3),
    messageEntry(assistant("working", 4), 4),
  ];
  const facts = structuredClone(
    entries.map((entry, index) => collectCompactionPreparationEntryFact(entry, index + 100)),
  );
  entries.length = 0;
  expect(JSON.stringify(facts)).not.toContain("DISCARDED_BODY");
  const result = prepareCompactionEntryFacts(facts, settings, "unresolved");
  expect(result.ok).toBe(true);
  if (!result.ok || !result.value) {
    throw new Error("expected fact preparation");
  }
  expect(result.value).toMatchObject({
    firstKeptEntryId: "entry-3",
    firstKeptEntryIndex: 5,
    historyEntryIndexes: [101, 102, 103],
    turnPrefixEntryIndexes: [],
    tokensBefore: 1,
    isSplitTurn: false,
    fileOps: { read: new Set(), written: new Set(), edited: new Set() },
  });
  expect(result.value.latestUnresolvedUserRequest?.length).toBeLessThanOrEqual(800);
  expect(result.value.latestUnresolvedUserRequest).toContain("new request");
  expect(result.value.requestSelection).toEqual({
    state: "unresolved",
    request: result.value.latestUnresolvedUserRequest,
  });
  expect(() =>
    prepareCompactionEntryFacts([...facts.slice(0, 1), ...facts.slice(-1)], settings),
  ).toThrow("Invalid background result placement marker");
});

it.each([
  "complete",
  "running",
  "async",
  "async-next",
  "placed",
  "native",
  "error",
  "duplicate",
  "unpaired",
  "aborted",
  "late",
  "unknown",
  "old",
  "foreign",
  "positive",
])("keeps uncertain tool groups and reads the %s checkpoint", (kind) => {
  const first = {
    ...toolCall("read", {}, "one"),
    ...(kind.startsWith("async") ? { async: true as const } : {}),
  };
  const entries: SessionTreeEntry[] = [
    messageEntry(user("Original request"), 0),
    messageEntry(assistantMessage([first], { stopReason: "toolUse", responseId: "first" }), 1),
    messageEntry(
      toolResult("outcome", {
        toolCallId: "one",
        isError: kind === "error",
        details: kind === "running" ? { status: "running" } : {},
      }),
      2,
    ),
    messageEntry(user("Hold delivery"), 3),
    messageEntry(
      assistantMessage([toolCall("read", {}, kind === "duplicate" ? "one" : "two")], {
        stopReason: kind === "aborted" ? "aborted" : "toolUse",
        responseId: kind === "async" ? "first" : "second",
        api: kind === "native" ? "cli" : "test-api",
      }),
      4,
    ),
    messageEntry(
      toolResult([{ type: "image", data: "AA==", mimeType: "image/png" }], { toolCallId: "two" }),
      5,
    ),
  ];
  if (kind === "unpaired") {
    entries.splice(2, 1);
  }
  if (kind === "placed") {
    entries.push({
      ...messageEntry(
        Object.assign(
          assistantMessage("background", { provider: "openclaw", model: "automation-result" }),
          { excludeFromContext: true, openclawModelPlacement: "pending" },
        ),
        6,
      ),
      id: "pending",
    });
    entries.push({
      type: "custom",
      id: "placement",
      parentId: "pending",
      timestamp: new Date(0).toISOString(),
      customType: "openclaw.background-result-placement",
      data: { afterEntryId: "entry-5", resultEntryIds: ["pending"] },
    });
  }
  if (kind === "late") {
    entries.push(messageEntry(toolResult("late", { toolCallId: "one" }), 6));
  }
  const constraints = {
    requestBoundary: { entryId: "entry-0", preserve: true, summarizeConsumed: kind !== "positive" },
  };
  const budget = { ...settings, keepRecentTokens: kind === "positive" ? 20_000 : 0 };
  const result = prepareCompaction(entries, budget, "unresolved", constraints);
  const sources = entries.map(collectCompactionPreparationEntryFact);
  const facts = prepareCompactionEntryFacts(sources, budget, "unresolved", constraints);
  expect(facts.ok).toBe(result.ok);
  if (!result.ok || !facts.ok) {
    throw new Error("Unexpected preparation failure");
  }
  expect(facts.value?.details).toEqual(result.value?.details);
  const checkpoint = compactionEntry(7, "summary", "entry-0", {
    details:
      kind === "old"
        ? {}
        : {
            consumedBeforeEntryId:
              kind === "foreign" ? "other-branch" : kind === "unknown" ? 42 : "entry-4",
          },
  });
  const path = [...entries, checkpoint];
  const selected = Array.from(
    iterateSessionContextEntryFacts(path.map(collectSessionContextEntryFact)),
  ).map(({ entry }) => entry.id);
  const drops = kind === "complete" || kind === "positive" || kind === "async-next";
  expect(selected.includes("entry-1")).toBe(!drops);
  expect(selected.includes("entry-2")).toBe(kind !== "unpaired" && !drops);
  expect(selected).toContain("entry-0");
  expect(selected).toContain("entry-3");
  expect(buildSessionContext(path).messages).toContainEqual(
    expect.objectContaining({
      role: "toolResult",
      content: [{ type: "image", data: "AA==", mimeType: "image/png" }],
    }),
  );
  if (kind === "complete") {
    expect(result.value?.messagesToSummarize).toEqual(
      entries.slice(1, 3).map((e) => (e.type === "message" ? e.message : undefined)),
    );
  }
  if (kind === "positive") {
    expect(result.value?.details).toBeUndefined();
  }
});

it.each([1, 1000, 20000])(
  "keeps consumed exchanges out after a later ordinary cut (%s)",
  (keepRecentTokens) => {
    const entries: SessionTreeEntry[] = [
      messageEntry(user("Original request " + "x".repeat(90000)), 0),
    ];
    for (let i = 0; i < 4; i++) {
      entries.push(
        messageEntry(
          assistantMessage([toolCall("read", {}, "call-" + i)], { stopReason: "toolUse" }),
          entries.length,
        ),
      );
      entries.push(
        messageEntry(
          toolResult("RESULT-" + i + " x".repeat(800), {
            toolCallId: "call-" + i,
            details: i === 0 ? { status: "running" } : {},
          }),
          entries.length,
        ),
      );
    }
    entries.push(
      compactionEntry(entries.length, "first summary", "entry-0", {
        details: { readFiles: [], modifiedFiles: [], consumedBeforeEntryId: "entry-7" },
      }),
    );
    entries.push(messageEntry(assistantMessage("latest answer"), entries.length));
    const result = prepareCompaction(entries, { ...settings, keepRecentTokens }, undefined, {
      budget: { maxTokens: 10000, reserveTokens: 1000, estimateTokens },
    });
    expect(result.ok).toBe(true);
    if (!result.ok || !result.value) {
      throw new Error("Expected a later checkpoint");
    }
    const preparation = result.value;
    expect(
      JSON.stringify([...preparation.messagesToSummarize, ...preparation.turnPrefixMessages]),
    ).not.toMatch(/RESULT-[12]/);
    const next = [
      ...entries,
      compactionEntry(entries.length, "second summary", preparation.firstKeptEntryId, {
        details: { readFiles: [], modifiedFiles: [], ...preparation.details },
      }),
    ];
    expect(JSON.stringify(buildSessionContext(next).messages)).not.toMatch(/RESULT-[12]/);
  },
);
