// @vitest-environment node
import { expect, it, test, vi } from "vitest";
import { contextBudgetStatusFixture } from "../../../../src/config/sessions/context-budget.test-support.js";
import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import { resolveChatThinkingSelectState } from "../chat/thinking.ts";
import {
  preserveCurrentSessionRow,
  reconcileRosterPresentationMetadata,
  reconcileSessionChanged,
  reconcileSessionHistory,
  reconcileSessionRow,
} from "./reconcile.ts";
import { sessionsResult } from "./session-capability.test-support.ts";
import * as sessionKeys from "./session-key.ts";

const key = "agent:main:main";
const identity = {
  modelProvider: "test-provider",
  model: "reasoning-model",
  agentRuntime: { id: "openclaw", source: "model" as const },
};
const thinkingLevels = ["max", "ultra"].map((id) => ({ id, label: id }));
function sessionRow(overrides: Partial<GatewaySessionRow> = {}): GatewaySessionRow {
  return { key, kind: "direct", updatedAt: 1, ...overrides };
}

const buildResult = (...sessions: SessionsListResult["sessions"]) => sessionsResult(sessions);

it("reads the global agent once for scope and once for both refresh lists", () => {
  const rows = Array.from({ length: 199 }, (_, i) => sessionRow({ key: `agent:main:${i}` }));
  const selected = sessionRow({ key: "global", kind: "global", agentId: "main" });
  const state = { agentId: "main", result: buildResult(...rows, selected) };
  const incoming = buildResult(...rows, { ...selected, agentId: "work" });
  let reads = 0;
  const snapshot = {
    sessionKey: "global",
    get assistantAgentId() {
      reads++;
      return "main";
    },
  };

  const next = preserveCurrentSessionRow(incoming, state, snapshot, true);
  expect(next.sessions.at(-1)).toBe(selected);
  expect(next.count).toBe(201);
  expect(reads).toBe(2);

  expect(preserveCurrentSessionRow(next, state, snapshot, true)).toBe(next);
  expect(reads).toBe(4);

  const empty = { agentId: "main", result: buildResult() };
  expect(preserveCurrentSessionRow(incoming, empty, snapshot, true)).toBe(incoming);
  expect(reads).toBe(4);
});

it("does not resolve unrelated row ownership while applying a targeted event", () => {
  const unrelated = sessionRow({ key: "agent:main:unrelated", sessionId: "unrelated" });
  const selected = sessionRow({ key: "agent:main:selected", sessionId: "selected" });
  const current = buildResult(unrelated, selected);
  const parse = vi.spyOn(sessionKeys, "parseAgentSessionKey");
  try {
    const next = reconcileSessionChanged(current, {
      sessionKey: selected.key,
      agentId: "main",
      sessionId: selected.sessionId,
      reason: "patch",
      label: "New label",
      updatedAt: 2,
    }).result;
    expect(next?.sessions.find((row) => row.key === selected.key)?.label).toBe("New label");
    expect(next?.sessions.find((row) => row.key === unrelated.key)).toBe(unrelated);
    expect(parse.mock.calls.filter(([parsedKey]) => parsedKey === unrelated.key)).toHaveLength(0);
  } finally {
    parse.mockRestore();
  }
});

it("skips incoming roster keys when the last matching rows have no presentation fields", () => {
  const row = sessionRow({ sessionId: "same" });
  const titled = { ...row, derivedTitle: "Earlier" };
  let reads = 0;
  const incoming = buildResult({
    ...row,
    get key() {
      reads += 1;
      return row.key;
    },
  });

  expect(reconcileRosterPresentationMetadata(incoming, buildResult(row))).toBe(incoming);
  expect(reconcileRosterPresentationMetadata(incoming, buildResult(titled, row))).toBe(incoming);
  expect(reads).toBe(0);

  const other = { ...titled, key: "agent:main:other" };
  const mixed = buildResult(titled, other, row);
  expect(reconcileRosterPresentationMetadata(incoming, mixed)).toBe(incoming);
  const restored = reconcileRosterPresentationMetadata(incoming, buildResult(row, titled));
  expect(restored?.sessions).toEqual([titled]);
});

it("resolves roster owners only when carrying presentation fields", () => {
  const row = sessionRow({ sessionId: "same", derivedTitle: "Current" });
  const incoming = buildResult(row);
  const previous = { ...row, derivedTitle: "Earlier" };
  using parse = vi.spyOn(sessionKeys, "parseAgentSessionKey");

  expect(reconcileRosterPresentationMetadata(incoming, buildResult(previous))).toBe(incoming);
  expect(parse).not.toHaveBeenCalled();

  const details = {
    lastMessagePreview: "Preview",
    lastAssistantMessage: { text: "Reply", timestamp: 1 },
  };
  const held = buildResult({ ...previous, ...details });
  const next = reconcileRosterPresentationMetadata(incoming, held);
  expect(next?.sessions).toEqual([{ ...row, ...details }]);
  expect(parse).toHaveBeenCalledTimes(2);
  expect(row.lastMessagePreview).toBeUndefined();
});

it("admits clean session rows without building field pairs", () => {
  const rows = Array.from({ length: 200 }, (_, index) =>
    sessionRow({ sessionId: String(index), label: "Task", snapshotAt: 1 }),
  );
  const incoming = new Set<unknown>(rows);
  using entries = vi.spyOn(Object, "entries");
  const reused = rows.every((row) => reconcileSessionRow(row, undefined).admittedRow === row);
  const paired = entries.mock.calls.filter(([value]) => incoming.has(value)).length;

  expect({ reused, paired }).toEqual({ reused: true, paired: 0 });
});

it("drops only undefined fields from a copy of a partial session row", () => {
  const row = sessionRow({ sessionId: "same", updatedAt: null, label: "", totalTokens: 0 });
  const partial = Object.freeze({
    ...row,
    derivedTitle: undefined,
    hasActiveRun: false,
    snapshotAt: undefined,
  });
  const admitted = reconcileSessionRow(partial, undefined).admittedRow;

  expect(admitted).toStrictEqual({ ...row, hasActiveRun: false });
});

it("reuses unchanged session rows without filtering snapshot keys", () => {
  const rows = Array.from({ length: 200 }, (_, index) =>
    sessionRow({ sessionId: String(index), label: "Task", snapshotAt: 1 }),
  );
  const compare = () => {
    using filter = vi.spyOn(Array.prototype, "filter");
    const reused = rows.every((row) => {
      const incoming = { ...row, snapshotAt: 2 };
      return reconcileSessionRow(incoming, row).row === row;
    });
    const copied = filter.mock.contexts.some(
      (keys) => Array.isArray(keys) && keys.includes("snapshotAt"),
    );
    return { reused, copied };
  };

  expect(compare()).toEqual({ reused: true, copied: false });
});

it("ignores a missing snapshot time without hiding a change in session fields", () => {
  const plain = sessionRow({ sessionId: "same", childSessions: ["child"] });
  const sampled = { ...plain, snapshotAt: 1 };
  const labeled = { ...plain, label: "Task" };

  expect(reconcileSessionRow(plain, sampled).row).toBe(sampled);
  expect(reconcileSessionRow(sampled, plain).row).toBe(plain);
  expect(reconcileSessionRow(labeled, sampled).row).toEqual(labeled);
  expect(reconcileSessionRow(sampled, labeled).row).toEqual(sampled);
});

it("compares unchanged history once and only confirms fields received", () => {
  const incoming = sessionRow({ sessionId: "same", label: "Task" });
  let reads = 0;
  const existing = {
    ...incoming,
    derivedTitle: "Title",
    get label() {
      reads += 1;
      return incoming.label;
    },
  };
  const current = buildResult(existing);
  const observe = vi.fn();
  const reconcile = (row: GatewaySessionRow) =>
    reconcileSessionHistory(current, row, undefined, {}, false, { observe });

  expect(reconcile({ ...incoming, derivedTitle: "Title" })).toBe(current);
  expect(reads).toBe(1);
  expect(observe).toHaveBeenCalledTimes(1);
  expect(observe.mock.calls[0]?.[0]).toBe(existing);

  expect(reconcile(incoming)).toBe(current);
  expect(observe).toHaveBeenCalledTimes(1);

  const projected = (row: GatewaySessionRow) =>
    reconcileSessionRow(row, existing, {}, { project: (accepted) => ({ ...accepted }), observe });
  expect(projected({ ...incoming, snapshotAt: 2 }).admittedRow).toMatchObject({
    derivedTitle: "Title",
    snapshotAt: 2,
  });
  expect(observe).toHaveBeenCalledTimes(1);
  expect(projected({ ...incoming, derivedTitle: "Title" }).admittedRow).toBe(existing);
  expect(observe).toHaveBeenCalledTimes(2);
});

it("replaces an unknown owner without donating another owner's presentation", () => {
  const row = sessionRow({ key: "unknown", kind: "unknown", sessionId: "shared-session" });
  const current = buildResult({
    ...row,
    agentId: "main",
    derivedTitle: "Main title",
    lastMessagePreview: "Main preview",
  });
  const incoming = { ...row, agentId: "work", updatedAt: 2 };
  expect(reconcileSessionHistory(current, incoming, undefined, { resultAgentId: "main" })).toBe(
    current,
  );
  const next = reconcileSessionHistory(current, incoming, undefined, {
    resultAgentId: "work",
  });
  expect(next?.sessions).toEqual([incoming]);
});

it.each([
  { name: "keeps an empty roster's own inherited thinking", agentId: "main" },
  { name: "accepts the same agent's updated defaults", agentId: "work" },
])("$name", ({ agentId }) => {
  const defaults: SessionsListResult["defaults"] = {
    ...identity,
    contextTokens: 128_000,
    thinkingDefault: "low",
    thinkingLevels: ["Low", "High"].map((label) => ({ id: label.toLowerCase(), label })),
  };
  const current = { ...buildResult(), defaults };
  const workDefaults = { ...defaults, thinkingDefault: "high" };
  const next = reconcileSessionHistory(
    current,
    {
      ...identity,
      key: "global",
      agentId: "work",
      kind: "global",
      sessionId: "work-session",
      updatedAt: 10,
    },
    workDefaults,
    { resultAgentId: agentId, selectedGlobalAgentId: "work" },
  );

  const ownAgent = agentId === "work";
  expect(
    resolveChatThinkingSelectState({ catalog: [], sessionKey: "global", sessionsResult: next })
      .inherited,
  ).toEqual({
    value: ownAgent ? "high" : "low",
    displayLabel: ownAgent ? "Inherited: High" : "Inherited: Low",
    named: true,
  });
  expect(next?.defaults).toEqual(ownAgent ? workDefaults : defaults);
  expect(next?.sessions.map((row) => row.sessionId)).toEqual(ownAgent ? ["work-session"] : []);
});

test("enrichment survives omitted fields but not explicit transcript clearing receipts", () => {
  const initial = buildResult(
    sessionRow({
      sessionId: "same-session",
      derivedTitle: "Task",
      lastMessagePreview: "Last message",
      lastAssistantMessage: { text: "Assistant reply", timestamp: 1 },
    }),
  );
  const event = {
    sessionKey: key,
    agentId: "main",
    reason: "transcript",
    session: sessionRow({ sessionId: "same-session", updatedAt: 2 }),
  };
  const omitted = reconcileSessionChanged(initial, event).result;
  expect(omitted?.sessions[0]?.lastAssistantMessage).toEqual({
    text: "Assistant reply",
    timestamp: 1,
  });
  const cleared = reconcileSessionChanged(omitted, {
    ...event,
    session: {
      ...event.session,
      updatedAt: 3,
      derivedTitle: null,
      lastMessagePreview: null,
      lastAssistantMessage: null,
    },
  }).result;
  expect(cleared?.sessions[0]?.derivedTitle).toBeUndefined();
  expect(cleared?.sessions[0]?.lastMessagePreview).toBeUndefined();
  expect(cleared?.sessions[0]?.lastAssistantMessage).toBeUndefined();
});

it("projects session changes without building field pairs", () => {
  const current = buildResult(sessionRow({ label: "Old", model: "old", thinkingDefault: "low" }));
  const event = {
    sessionKey: key,
    reason: "patch",
    label: null,
    derivedTitle: undefined,
    modelOverrideSource: null,
    model: "new",
    hasActiveRun: false,
  };
  const projected: (readonly string[])[] = [];
  using entries = vi.spyOn(Object, "entries");
  const next = reconcileSessionChanged(current, event, {}, (row, _previous, fields) => {
    projected.push(fields);
    return row;
  });
  const paired = entries.mock.calls.some(([value]) => Object.hasOwn(value, "model"));

  expect(paired).toBe(false);
  expect(projected).toEqual([
    [
      "label",
      "modelOverrideSource",
      "model",
      "hasActiveRun",
      "thinkingLevels",
      "thinkingOptions",
      "thinkingDefault",
    ],
  ]);
  expect(next.row).toStrictEqual(
    sessionRow({ model: "new", modelOverrideSource: null, hasActiveRun: false }),
  );
});

it("projects omitted snapshot fields in order without filtering the previous keys", () => {
  const previous = sessionRow({
    sessionId: "same",
    label: "Old",
    derivedTitle: "Kept",
    childSessions: ["child"],
  });
  const event = { session: sessionRow({ sessionId: "same" }), ancestorSessions: [] };
  const projected: (readonly string[])[] = [];
  const apply = (result: SessionsListResult | null) =>
    reconcileSessionChanged(result, event, {}, (row, _previous, fields) => {
      projected.push(fields);
      return row;
    });
  using filter = vi.spyOn(Array.prototype, "filter");
  const first = apply(buildResult(previous));
  const replay = apply(first.result);
  const copied = filter.mock.contexts.some(
    (keys) => Array.isArray(keys) && keys.includes("childSessions"),
  );

  expect(copied).toBe(false);
  const supplied = ["kind", "updatedAt", "sessionId", "childSessions"];
  expect(projected).toEqual([[...supplied, "label", "childSessions"], supplied]);
  expect(first.row).toEqual({ ...event.session, derivedTitle: "Kept" });
  expect(replay.result).toBe(first.result);
});

test("reconciling the same sessions.changed twice keeps result identity on the second pass", () => {
  const result = buildResult(sessionRow());
  const payload = {
    sessionKey: key,
    reason: "patch",
    catalogChanged: true,
    ts: 2,
    updatedAt: 2,
    label: "Renamed",
  };

  const first = reconcileSessionChanged(result, payload);
  expect(first).toMatchObject({
    applied: true,
    result: { ts: 2, sessions: [{ label: "Renamed" }] },
  });
  expect(first.result).not.toBe(result);
  expect(first.result?.sessions[0]).not.toHaveProperty("catalogChanged");

  const second = reconcileSessionChanged(first.result ?? null, payload);
  expect(second.result).toBe(first.result);
});

test("sessions.changed deletes every nested null tombstone, not a hand-kept list", () => {
  const fields = {
    toolOverrides: { profile: "coding" },
    contextBudgetStatus: contextBudgetStatusFixture(),
    agentStatus: { state: "needs_attention" },
    observerDigest: { headline: "Waiting" },
    controlOwnerSessionKey: "agent:main:owner",
    goal: "ship it",
  };
  const tombstones = Object.fromEntries(Object.keys(fields).map((field) => [field, null]));
  const previous = { modelOverrideSource: "user", workspaceReadDisabledReason: "denied" };
  const kept = { updatedAt: 2, modelOverrideSource: null, workspaceReadDisabledReason: null };
  const result = buildResult(sessionRow({ ...fields, ...previous } as never));

  const reconciled = reconcileSessionChanged(result, {
    sessionKey: key,
    reason: "patch",
    session: sessionRow({ ...tombstones, ...kept }),
  } as never);

  expect(reconciled.applied).toBe(true);
  const row = reconciled.result?.sessions[0] as Record<string, unknown> | undefined;
  for (const field of Object.keys(fields)) {
    expect(row?.[field], field).toBeUndefined();
  }
  expect(row).toMatchObject(kept);
});

test("sessions.changed preserves the owner facet when ownership is unchanged", () => {
  const createdActor = { type: "human" as const, id: "profile-ada", label: "Ada" };
  const result = buildResult(
    sessionRow({ kind: "global", createdActor, owner: { actor: createdActor } }),
  );
  result.owners = [createdActor];

  const reconciled = reconcileSessionChanged(result, {
    sessionKey: key,
    reason: "send",
    updatedAt: 2,
    createdActor,
    owner: { actor: createdActor },
  });

  expect(reconciled.result?.owners).toEqual([createdActor]);
});

it.each(["raw global", "main delete", "main update", "explicit global"])(
  "keeps event ownership scoped for %s",
  (mode) => {
    const global = mode.includes("global");
    const agentId = global ? "research" : "main";
    const activity = {
      status: "running",
      hasActiveRun: true,
      activeRunIds: [global ? "ops-run" : "main-run"],
    };
    const result = buildResult(
      sessionRow({
        key: global ? "global" : "main",
        kind: global ? "global" : "direct",
        status: "done",
        ...(global
          ? {
              owner: { actor: { type: "agent", id: "research", label: "Research" } },
              model: "research-model",
            }
          : {}),
      }),
    );
    const payload =
      mode === "main delete"
        ? { sessionKey: "main", reason: "delete", ts: 2 }
        : {
            sessionKey: global ? "global" : "main",
            updatedAt: 2,
            ...activity,
            ...(global
              ? {
                  reason: "updated",
                  owner: { actor: { type: "agent", id: "ops", label: "Ops" } },
                  model: "ops-model",
                }
              : {}),
            ...(mode === "explicit global" ? { agentId } : {}),
          };
    const changed = reconcileSessionChanged(result, payload, {
      resultAgentId: agentId,
      selectedGlobalAgentId: agentId,
    });
    const applied = mode !== "raw global" && mode !== "main delete";
    expect(changed.applied).toBe(applied);
    if (!applied) {
      expect(changed.result).toBe(result);
      if (global) {
        expect(changed.row).toBeUndefined();
      }
    } else {
      expect(changed.row).toMatchObject(
        global
          ? {
              owner: { actor: { id: "ops" } },
              model: "ops-model",
              status: "running",
              activeRunIds: ["ops-run"],
            }
          : { key: "main", status: "running", hasActiveRun: true, activeRunIds: ["main-run"] },
      );
      if (!global) {
        expect(changed.row).not.toHaveProperty("agentId");
      }
    }
  },
);

it.each([
  ["configured Off", "off", undefined, ["off", "medium"]],
  ["explicit Off", "medium", "off", ["off", "medium"]],
  ["an empty profile", undefined, undefined, []],
] as const)(
  "preserves %s when history omits thinking metadata",
  (_name, thinkingDefault, thinkingLevel, levels) => {
    const row = sessionRow({
      ...identity,
      sessionId: "s1",
      thinkingLevel,
    });
    const metadata = {
      ...(thinkingDefault === undefined ? {} : { thinkingDefault }),
      thinkingLevels: levels.map((id) => ({ id, label: id })),
      thinkingOptions: [...levels],
    };
    const current = {
      ...buildResult({ ...row, ...metadata }),
      defaults: { ...identity, ...metadata, contextTokens: null },
    };
    const next = reconcileSessionHistory(
      current,
      { ...row, updatedAt: 2 },
      { ...identity, contextTokens: null },
    );

    const thinking = resolveChatThinkingSelectState({
      catalog: [],
      sessionKey: row.key,
      sessionsResult: next,
    });
    expect(thinking.options.map((option) => option.value)).toEqual(levels);
    expect(next?.sessions[0]).toMatchObject(metadata);
    expect(next?.defaults).toMatchObject(metadata);
    expect(next?.sessions[0]?.thinkingDefault).toBe(thinkingDefault);
    expect(next?.defaults.thinkingDefault).toBe(thinkingDefault);
    expect(next?.sessions[0]?.thinkingLevel).toBe(thinkingLevel);
    expect(thinking.selection).toMatchObject({
      source: thinkingLevel === undefined ? "default" : "override",
      value: thinkingLevel ?? thinkingDefault ?? "",
    });
  },
);

it("does not let stale chat history overwrite a newer runtime switch", () => {
  const current = buildResult(
    sessionRow({
      kind: "global",
      updatedAt: 3,
      sessionId: "s1",
      modelProvider: "openai",
      model: "gpt-5.6-luna",
      agentRuntime: { id: "codex", source: "session-key" },
      thinkingLevels: [{ id: "max", label: "max" }],
    }),
  );

  const next = reconcileSessionHistory(
    current,
    {
      ...current.sessions[0]!,
      updatedAt: 2,
      agentRuntime: { id: "openclaw", source: "session-key" },
      thinkingLevels,
    },
    undefined,
  );

  expect(next).toBe(current);
});

it.each([false, true])("reconciles thinking metadata (clear override: %s)", (clear) => {
  const result = buildResult(
    sessionRow({
      kind: "global",
      sessionId: "s1",
      ...(clear
        ? { thinkingLevel: "ultra" }
        : {
            modelProvider: "openai",
            model: "gpt-5.6-sol",
            agentRuntime: { id: "codex", source: "model" as const },
            thinkingLevels,
            thinkingOptions: ["max", "ultra"],
          }),
    }),
  );
  const next = reconcileSessionChanged(result, {
    sessionKey: key,
    key,
    kind: "global",
    updatedAt: 2,
    sessionId: "s1",
    thinkingLevel: clear ? null : "ultra",
    ...(clear ? {} : { agentRuntime: { id: "codex", source: "model" } }),
  });
  expect(next.result?.sessions).toEqual([
    { ...result.sessions[0], updatedAt: 2, thinkingLevel: clear ? undefined : "ultra" },
  ]);
});

it("retains both opaque Matrix rows when the second conversation has older activity", () => {
  const first = sessionRow({ key: "agent:main:main:thread:$Ab", sessionId: "first", updatedAt: 3 });
  const second = sessionRow({
    key: "agent:main:main:thread:$ab",
    sessionId: "second",
    updatedAt: 2,
  });
  const current = buildResult(first);
  const inserted = reconcileSessionHistory(current, second, undefined);
  expect(inserted?.sessions).toEqual(expect.arrayContaining([first, second]));
  expect(inserted?.sessions).toHaveLength(2);
  const changed = reconcileSessionChanged(inserted ?? null, {
    sessionKey: second.key,
    reason: "patch",
    updatedAt: 4,
    label: "Second thread",
  }).result;
  expect(changed?.sessions.find((row) => row.key === first.key)).toBe(first);
  expect(changed?.sessions.find((row) => row.key === second.key)).toMatchObject({
    sessionId: "second",
    label: "Second thread",
    updatedAt: 4,
  });
});
