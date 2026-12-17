import { createHash } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import * as legacyWorkerPromptUpdates from "./legacy-worker-prompt-updates.js";

type LegacyWorkerPromptUpdateRow = legacyWorkerPromptUpdates.LegacyWorkerPromptUpdateRow;

const {
  applyLegacyWorkerPromptUpdate,
  isLegacyWorkerPromptUpdateCandidate,
  planLegacyWorkerPromptUpdates,
} = legacyWorkerPromptUpdates;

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
    const updates = new Map(planned.updates.map((update) => [update.seq, update]));
    const repaired = rows.map((row) => {
      const update = updates.get(row.seq);
      return update
        ? { ...row, eventJson: applyLegacyWorkerPromptUpdate(JSON.parse(row.eventJson), update) }
        : row;
    });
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

it.each([
  [false, "framed"],
  [true, "framed"],
  [false, "standalone"],
  [true, "standalone"],
] as const)(
  "preserves current updates across checkpoints (unchanged=%s, carrier=%s)",
  (unchanged, carrier) => {
    let rows = fixture();
    if (unchanged) {
      const after = rows.findIndex(
        (row) => record(JSON.parse(row.eventJson)).id === "unchanged-answer",
      );
      rows.splice(after + 1, 0, {
        seq: 99,
        eventJson: JSON.stringify({
          ...byId(rows, "a-checkpoint"),
          id: "repeated-checkpoint",
          parentId: "unchanged-answer",
        }),
      });
      rows = rewrite(rows, "b", (event) => {
        event.parentId = "repeated-checkpoint";
      });
      for (const [index, row] of rows.entries()) {
        row.seq = index + 1;
      }
    }
    rows = rewrite(rows, unchanged ? "unchanged-context" : "a-context", (event) => {
      Object.assign(record(event.message), {
        customType: carrier === "framed" ? "openclaw.runtime-context" : "openclaw.system-update",
        content: updateA.trimStart(),
        details:
          carrier === "framed"
            ? { fragments: [{ kind: "runtime-instruction", text: updateA.trimStart() }] }
            : { kind: "prompt-update" },
      });
    });
    const original = rows.map((row) => row.eventJson);
    const planned = planLegacyWorkerPromptUpdates(rows);
    expect(planned.updates).toEqual([]);
    expect(planned.preservedIntervals).toBeGreaterThan(0);
    expect(rows.map((row) => row.eventJson)).toEqual(original);
  },
);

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

it("reports unresolved projections in canonical-only series, including mixed histories", () => {
  for (const projection of [
    { version: 2, text: "Hook instructions" },
    { version: 1, text: null },
    { version: 1, text: "Hook instructions", extra: true },
    { version: 1, text: `Keep me${updateA}` },
  ]) {
    const rows = fixture();
    const first = rows.find(
      (row) => record(JSON.parse(row.eventJson)).id === "initial-checkpoint",
    )!;
    const canonical = [
      { ...first, eventJson: JSON.stringify({ ...JSON.parse(first.eventJson), parentId: null }) },
      {
        seq: 99,
        eventJson: JSON.stringify({
          type: "message",
          id: "unknown-projection",
          parentId: "initial-checkpoint",
          message: {
            role: "user",
            content: "Keep me",
            __openclaw: { modelPromptProjection: projection },
          },
        }),
      },
    ];
    const mixed = [
      ...rewrite(rows, "b", (event) => {
        record(record(record(event.message)["__openclaw"]).modelPromptProjection).text =
          `Reply OK${updateB}`;
      }),
      {
        seq: 98,
        eventJson: JSON.stringify({
          ...JSON.parse(first.eventJson),
          id: "canonical-restart",
          parentId: "b-checkpoint",
        }),
      },
      ...rewrite(canonical.slice(1), "unknown-projection", (event) => {
        event.parentId = "canonical-restart";
      }),
    ];
    for (const [history, updateCount] of [
      [canonical, 0],
      [mixed, 4],
    ] as const) {
      const original = history.map((row) => row.eventJson);
      const planned = planLegacyWorkerPromptUpdates(history);
      expect(planned.updates).toHaveLength(updateCount);
      expect(planned.updates.some((update) => update.seq >= 98)).toBe(false);
      expect(planned.preservedIntervals).toBeGreaterThan(0);
      expect(history.map((row) => row.eventJson)).toEqual(original);
    }
  }
});

it("repairs complete series before retirement without consuming unproven later projections", () => {
  const rows = rewrite(fixture(), "b", (event) => {
    record(record(record(event.message)["__openclaw"]).modelPromptProjection).text =
      `Reply OK${updateB}`;
  });
  const retirement = {
    seq: 99,
    eventJson: JSON.stringify({
      type: "custom",
      id: "retirement",
      parentId: "b-checkpoint",
      customType: "openclaw.system-prompt",
      data: { restart: true, routeKey },
    }),
  };
  const orphan = {
    seq: 100,
    eventJson: JSON.stringify({
      type: "message",
      id: "unproven-after-retirement",
      parentId: "retirement",
      message: {
        role: "user",
        content: "Reply OK",
        __openclaw: { modelPromptProjection: { version: 1, text: `Reply OK${updateA}` } },
      },
    }),
  };
  for (const tail of [[], [orphan]]) {
    const history = [...rows, retirement, ...tail];
    const original = history.map((row) => row.eventJson);
    const planned = planLegacyWorkerPromptUpdates(history);
    expect(planned.updates).toHaveLength(4);
    expect(planned.updates.every((update) => update.seq < retirement.seq)).toBe(true);
    expect(planned.preservedIntervals).toBe(tail.length);
    expect(history.map((row) => row.eventJson)).toEqual(original);
  }
  const malformed = rewrite([...rows, retirement], "retirement", (event) => {
    record(event.data).prefix = null;
  });
  expect(planLegacyWorkerPromptUpdates(malformed)).toEqual({
    updates: [],
    preservedIntervals: 1,
  });
});

it.each([
  {
    name: "adjacent cache and relocatable markers",
    previous: "Base\n## Rules\nOld.\n",
    current:
      "Base\n<!-- OPENCLAW_CACHE_BOUNDARY -->\n## Rules\n<!-- OPENCLAW-RELOCATABLE-BOUNDARY -->New.<!-- /OPENCLAW-RELOCATABLE-BOUNDARY -->\n",
    delta: "## Rules\nNew.\n",
  },
  {
    name: "section reorder",
    previous: "## One\nA\n## Two\nB\n",
    current: "## Two\nB\n## One\nA\n",
    delta:
      "Section order changed. The complete current system prompt below replaces all earlier sections and their order.\n\n## Two\nB\n## One\nA\n",
  },
  {
    name: "removed section",
    previous: "## One\nA\n## Two\nB\n",
    current: "## One\nA\n",
    delta: "## Two\n(removed)",
  },
  {
    name: "duplicate headings",
    previous: "## Rules\nA\n## Rules\nB\n",
    current: "## Rules\nA\n## Rules\nC\n",
    delta: "## Rules\nA\n## Rules\nC\n",
  },
])(
  "matches the published delta for $name without stripping the saved prefix",
  ({ previous, current, delta }) => {
    let rows = fixture();
    const afterA = rows.findIndex((row) => record(JSON.parse(row.eventJson)).id === "a-checkpoint");
    rows = rows.slice(0, afterA + 1);
    for (const [id, renderedPrefix] of [
      ["initial-checkpoint", previous],
      ["a-checkpoint", current],
    ] as const) {
      rows = rewrite(rows, id, (event) => {
        Object.assign(record(event.data), {
          prefix: previous,
          renderedPrefix,
          hash: hash(previous),
        });
      });
    }
    rows = rewrite(rows, "a", (event) => {
      record(record(record(event.message)["__openclaw"]).modelPromptProjection).text =
        `Reply OK\n\n${header}\n\n${delta}`;
    });
    const planned = planLegacyWorkerPromptUpdates(rows);
    expect(planned.preservedIntervals).toBe(0);
    expect(planned.updates).toHaveLength(2);
    const repaired = rows.map((row) => {
      const update = planned.updates.find((entry) => entry.seq === row.seq);
      return update
        ? { ...row, eventJson: applyLegacyWorkerPromptUpdate(JSON.parse(row.eventJson), update) }
        : row;
    });
    expect(
      record(record(byId(repaired, "a").message)["__openclaw"]).modelPromptProjection,
    ).toBeUndefined();
    expect(byId(repaired, "a-checkpoint").data).toEqual({
      ...record(byId(rows, "a-checkpoint").data),
      prefix: current,
      hash: hash(current),
    });
    expect(planLegacyWorkerPromptUpdates(repaired)).toEqual({ updates: [], preservedIntervals: 0 });
  },
);
