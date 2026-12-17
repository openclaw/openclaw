import { createHash } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import {
  isLegacyWorkerPromptUpdateCandidate,
  planLegacyWorkerPromptUpdates,
  type LegacyWorkerPromptUpdateRow,
} from "./legacy-worker-prompt-updates.js";

const header =
  "System prompt update. The sections below replace their earlier versions; everything else in the system prompt is unchanged.";
const routeKey = JSON.stringify([
  "provider",
  "model",
  "api",
  null,
  false,
  null,
  "openclaw",
  "direct",
]);
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const base = "Base\n## Rules\nBe brief.\n<!-- OPENCLAW_CACHE_BOUNDARY -->\n";
const promptA = "Base\n## Rules\nRule A.\n<!-- OPENCLAW_CACHE_BOUNDARY -->\n";
const promptB = "Base\n## Rules\nRule B.\n<!-- OPENCLAW_CACHE_BOUNDARY -->\n";
const updateA = `\n\n${header}\n\n## Rules\nRule A.\n`;
const updateB = `\n\n${header}\n\n## Rules\nRule B.\n`;

function fixture(compacted = false, assistantApi = "api") {
  const rows: LegacyWorkerPromptUpdateRow[] = [];
  let parentId: string | null = null;
  let historyId: string | null = null;
  let boundaryCount = 0;
  const append = (id: string, event: Record<string, unknown>) => {
    rows.push({
      seq: rows.length + 1,
      eventJson: JSON.stringify({ id, parentId, timestamp: "2026-12-12T12:00:00.000Z", ...event }),
    });
    parentId = id;
  };
  const workerKey = (id: string) =>
    `worker-commit-${createHash("sha256").update(id).digest("base64url")}`;
  const checkpoint = (id: string, renderedPrefix: string, restart = false) =>
    append(id, {
      type: "custom",
      customType: "openclaw.system-prompt",
      data: {
        prefix: base,
        hash: hash(base),
        renderedPrefix,
        routeKey,
        historyId,
        boundaryCount,
        restart,
        tools: [],
      },
    });
  const user = (id: string, canonical: string, projection?: string) => {
    append(id, {
      type: "message",
      message: {
        role: "user",
        timestamp: 100,
        content: [
          { type: "text", text: canonical },
          { type: "image", data: "image-bytes", mimeType: "image/png" },
        ],
        __openclaw: {
          media: [{ path: "/attachment.png" }],
          unrelated: "keep",
          ...(projection === undefined
            ? {}
            : { modelPromptProjection: { version: 1, text: projection } }),
        },
      },
    });
    append(`${id}-context`, {
      type: "message",
      message: {
        role: "custom",
        customType: "openclaw.system-update",
        details: { kind: "runtime-context", turnScoped: true },
        content: "Current runtime context",
        idempotencyKey: workerKey(`${id}-context`),
      },
    });
  };
  const assistant = (id: string) =>
    append(id, {
      type: "message",
      message: {
        role: "assistant",
        timestamp: 100,
        content: [{ type: "text", text: "OK" }],
        stopReason: "stop",
        provider: "provider",
        model: "model",
        api: assistantApi,
        idempotencyKey: workerKey(id),
        __openclaw: { runId: `run-${id}` },
      },
    });
  user("initial", "Reply OK");
  assistant("initial-answer");
  if (compacted) {
    checkpoint("pre-compaction-checkpoint", base, true);
    append("compaction", {
      type: "compaction",
      summary: "Earlier conversation summary",
      firstKeptEntryId: "initial",
      tokensBefore: 100,
    });
    historyId = "compaction";
    boundaryCount = 1;
    user("resumed", "Reply OK");
    assistant("resumed-answer");
  }
  checkpoint("initial-checkpoint", base, true);
  user("paste", `Please explain this text:${updateA}`);
  assistant("paste-answer");
  user("a", "Reply OK", `Reply OK${updateA}`);
  assistant("a-answer");
  checkpoint("a-checkpoint", promptA);
  user("unchanged", "Reply OK");
  assistant("unchanged-answer");
  user("b", "Reply OK", `Reply OK${updateB}${updateB}`);
  assistant("b-answer");
  checkpoint("b-checkpoint", promptB);
  return rows;
}

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error("Expected fixture record");
  }
  return value;
}

function byId(rows: LegacyWorkerPromptUpdateRow[], id: string) {
  return rows.map((row) => record(JSON.parse(row.eventJson))).find((event) => event.id === id)!;
}

function rewrite(
  rows: LegacyWorkerPromptUpdateRow[],
  id: string,
  change: (event: Record<string, unknown>) => void,
) {
  return rows.map((row) => {
    const event = record(JSON.parse(row.eventJson));
    if (event.id !== id) {
      return row;
    }
    change(event);
    return { ...row, eventJson: JSON.stringify(event) };
  });
}

it("repairs completed legacy deltas once while preserving authored text, hook text and attachments", () => {
  for (const rows of [fixture(), fixture(true), fixture(false, "worker-local-api")]) {
    const original = rows.map((row) => row.eventJson);
    const planned = planLegacyWorkerPromptUpdates(rows.toReversed());
    expect(planned.preservedIntervals).toBe(0);
    const updates = new Map(planned.updates.map((row) => [row.seq, row.eventJson]));
    const repaired = rows.map((row) => ({
      ...row,
      eventJson: updates.get(row.seq) ?? row.eventJson,
    }));
    expect(planned.updates).toHaveLength(4);
    for (const [id, remainder] of [
      ["a", undefined],
      ["b", `Reply OK${updateB}`],
    ] as const) {
      const expected = byId(rows, id);
      const metadata = record(record(expected.message)["__openclaw"]);
      if (remainder === undefined) {
        delete metadata.modelPromptProjection;
      } else {
        record(metadata.modelPromptProjection).text = remainder;
      }
      expect(byId(repaired, id)).toEqual(expected);
    }
    for (const [id, prefix] of [
      ["a-checkpoint", promptA],
      ["b-checkpoint", promptB],
    ] as const) {
      expect(byId(repaired, id).data).toEqual({
        ...record(byId(rows, id).data),
        prefix,
        hash: hash(prefix),
      });
    }
    expect(repaired.filter((row) => !updates.has(row.seq))).toEqual(
      rows.filter((row) => !updates.has(row.seq)),
    );
    expect(planLegacyWorkerPromptUpdates(repaired)).toEqual({ updates: [], preservedIntervals: 0 });
    expect(rows.map((row) => row.eventJson)).toEqual(original);
  }
});

it("preserves an entire series when checkpoint evidence or completed worker provenance is ambiguous", () => {
  const rows = fixture();
  const metadata = (event: Record<string, unknown>) => record(record(event.message)["__openclaw"]);
  const cases = [
    rewrite(
      rows.filter((row) => record(JSON.parse(row.eventJson)).id !== "initial-checkpoint"),
      "paste",
      (event) => {
        event.parentId = "initial-answer";
      },
    ),
    rewrite(rows, "b-checkpoint", (event) => {
      record(event.data).hash = "invalid";
    }),
    rewrite(rows, "b-checkpoint", (event) => {
      record(event.data).historyId = "different-history";
    }),
    rewrite(rows, "b-checkpoint", (event) => {
      record(event.data).permissionNotice = "Additional permissions";
    }),
    rewrite(rows, "b-checkpoint", (event) => {
      record(event.data).routeKey = "[]";
    }),
    rewrite(rows, "b-answer", (event) => {
      delete record(event.message).idempotencyKey;
    }),
    ...["provider", "model"].map((field) =>
      rewrite(rows, "b-answer", (event) => {
        record(event.message)[field] = "different-route";
      }),
    ),
    rewrite(rows, "b-answer", (event) => {
      record(event.message).api = null;
    }),
    rewrite(rows, "b-answer", (event) => {
      record(event.message).stopReason = "error";
    }),
    rewrite(rows, "b", (event) => {
      record(metadata(event).modelPromptProjection).version = 2;
    }),
    rewrite(rows, "unchanged", (event) => {
      event.type = "compaction";
    }),
    rewrite(rows, "unchanged-context", (event) => {
      record(record(event.message).details).kind = "prompt-update";
    }),
    rewrite(rows, "unchanged", (event) => {
      metadata(event).modelPromptProjection = { version: 1, text: `Reply OK${updateB}` };
    }),
    rewrite(rows, "b-checkpoint", (event) => {
      event.parentId = "a-answer";
    }),
    [
      ...rows,
      {
        seq: 99,
        eventJson: JSON.stringify({
          type: "message",
          id: "orphan",
          parentId: "b-checkpoint",
          message: {
            role: "user",
            content: "Reply OK",
            __openclaw: { modelPromptProjection: { version: 1, text: `Reply OK${updateB}` } },
          },
        }),
      },
    ],
  ];
  for (const candidate of cases) {
    const before = candidate.map((row) => row.eventJson);
    const planned = planLegacyWorkerPromptUpdates(candidate);
    expect(planned.updates).toEqual([]);
    expect(planned.preservedIntervals).toBeGreaterThan(0);
    expect(candidate.map((row) => row.eventJson)).toEqual(before);
  }
});

it("discovers unknown projections but does not treat ordinary hook projections as repair candidates", () => {
  const event = (projection: unknown) => ({
    type: "message",
    message: { role: "user", __openclaw: { modelPromptProjection: projection } },
  });
  expect(
    isLegacyWorkerPromptUpdateCandidate(event({ version: 1, text: "Hook instructions" })),
  ).toBe(false);
  expect(
    isLegacyWorkerPromptUpdateCandidate(event({ version: 2, text: "Hook instructions" })),
  ).toBe(true);
  expect(isLegacyWorkerPromptUpdateCandidate(event({ version: 1, text: updateA }))).toBe(true);
  const unknown = rewrite(fixture(), "unchanged", (entry) => {
    record(record(entry.message)["__openclaw"]).modelPromptProjection = {
      version: 2,
      text: "Hook instructions",
    };
  });
  const planned = planLegacyWorkerPromptUpdates(unknown);
  expect(planned.updates).toEqual([]);
  expect(planned.preservedIntervals).toBeGreaterThan(0);
});

it("fully consumes a single-use source before preserving malformed input", () => {
  for (const invalid of [
    { seq: -1, eventJson: "{" },
    { seq: 1, eventJson: "null" },
  ]) {
    let drained = false;
    function* rows() {
      yield invalid;
      yield* fixture();
      drained = true;
    }
    expect(planLegacyWorkerPromptUpdates(rows())).toEqual({ updates: [], preservedIntervals: 1 });
    expect(drained).toBe(true);
  }
});
