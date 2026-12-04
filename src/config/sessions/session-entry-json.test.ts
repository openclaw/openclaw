import { describe, expect, it } from "vitest";
import {
  admitCanonicalSessionEntry,
  parseCanonicalSqliteSessionEntry,
} from "./session-entry-json.js";
import { projectPublicSessionEntry } from "./session-entry-projection.js";
import { preserveGenerationPrivateFields } from "./session-entry-public-patch.js";
import { applySessionEntryWritePolicy } from "./session-entry-write-policy.js";
import type { SessionLifecycleRestartRequester } from "./session-run-lifecycle-projection.js";
import type { InternalSessionEntry } from "./types.js";

describe("persisted lifecycle requester custody", () => {
  const requester = {
    runId: "run",
    sessionId: "session",
    sourceInputId: "input",
    sourceRunId: "run",
    operatorSource: null,
  } satisfies SessionLifecycleRestartRequester;
  const read = (lifecycleRestartRequester: unknown) =>
    parseCanonicalSqliteSessionEntry({
      entry_json: JSON.stringify({
        sessionId: "session",
        updatedAt: 1,
        lifecycleRunId: "run",
        lifecycleRestartRequester,
      }),
    });

  it("reads the full input and session IDs accepted by the canonical writer", () => {
    const runId = "run-" + "x".repeat(4097);
    const sessionId = "session-" + "x".repeat(4097);
    const saved = {
      runId,
      sessionId,
      sourceInputId: "input-" + "x".repeat(4097),
      sourceRunId: runId,
      operatorSource: null,
    } satisfies SessionLifecycleRestartRequester;
    const entry = {
      sessionId,
      updatedAt: 1,
      lifecycleRunId: runId,
      lifecycleRestartRequester: saved,
    };
    const written = applySessionEntryWritePolicy(
      "main",
      "agent:main:session",
      entry,
      { ...entry },
      undefined,
      {},
    ).entry;
    expect(
      parseCanonicalSqliteSessionEntry({ entry_json: JSON.stringify(written) })
        ?.lifecycleRestartRequester,
    ).toEqual(saved);
  });

  it.each([
    null,
    {},
    { ...requester, runId: "" },
    { ...requester, sessionId: 1 },
    { ...requester, sourceInputId: "" },
    { ...requester, sourceRunId: "other" },
    { ...requester, operatorSource: undefined },
    { ...requester, operatorSource: { kind: "gateway" } },
    { ...requester, extra: true },
  ])("rejects malformed stored custody before typed metadata (%#)", (value) => {
    expect(() => read(value)).toThrow(/lifecycle restart requester|operator recovery source/);
  });

  it("keeps recorded and verified system custody private", () => {
    for (const operatorSource of [null, { kind: "unavailable", reason: "no-source" } as const]) {
      const saved = { ...requester, operatorSource };
      const entry = read(saved)!;
      expect(entry.lifecycleRestartRequester).toEqual(saved);
      expect(projectPublicSessionEntry(entry)).not.toHaveProperty("lifecycleRestartRequester");
      expect(preserveGenerationPrivateFields(entry, { label: "Renamed" })).toMatchObject({
        label: "Renamed",
        lifecycleRestartRequester: saved,
      });
    }
    expect(read(undefined)).not.toHaveProperty("lifecycleRestartRequester");
  });

  it("retains only the current incarnation's exact nonterminal run", () => {
    const previous: InternalSessionEntry = {
      sessionId: "session",
      lifecycleRevision: "incarnation",
      updatedAt: 1,
      lifecycleRunId: "run",
      lifecycleRestartRequester: requester,
    };
    const { lifecycleRestartRequester: _requester, ...withoutRequester } = previous;
    const successor = { ...requester, runId: "next", sourceRunId: "next" };
    const cases: Array<{
      name: string;
      next: InternalSessionEntry;
      expected?: SessionLifecycleRestartRequester;
    }> = [
      { name: "same-run bookkeeping", next: withoutRequester, expected: requester },
      { name: "explicit clear", next: { ...previous, lifecycleRestartRequester: undefined } },
      { name: "stale successor", next: { ...previous, lifecycleRunId: "next" } },
      {
        name: "new successor custody",
        next: { ...previous, lifecycleRunId: "next", lifecycleRestartRequester: successor },
        expected: successor,
      },
      { name: "terminal", next: { ...previous, lifecycleRunId: undefined, status: "done" } },
      { name: "terminal with stale run", next: { ...previous, status: "failed" } },
      { name: "rotated session", next: { ...previous, sessionId: "other" } },
      { name: "rotated revision", next: { ...previous, lifecycleRevision: "other" } },
      { name: "archive", next: { ...previous, archivedAt: 2 } },
      { name: "incognito", next: { ...previous, incognito: true } },
    ];
    for (const test of cases) {
      const written = applySessionEntryWritePolicy(
        "main",
        "agent:main:session",
        test.next,
        { ...test.next },
        previous,
        {},
      ).entry;
      expect(written.lifecycleRestartRequester, test.name).toEqual(test.expected);
    }
    expect(
      applySessionEntryWritePolicy(
        "main",
        "agent:main:session",
        previous,
        { ...previous },
        undefined,
        {},
      ).entry.lifecycleRestartRequester,
    ).toEqual(requester);
  });
});

describe("persisted delegated operator sources", () => {
  it("retires an accepted-input restart source when admission selects another input", () => {
    const marker = { sourceInputId: "accepted", operatorSource: { kind: "unavailable" } as const };
    const previous = {
      sessionId: "session",
      updatedAt: 1,
      lifecycleRunId: "accepted",
      resumeAfterRestart: marker,
    };
    for (const runId of ["accepted", "successor"]) {
      const next = { ...previous, lifecycleRunId: runId };
      const written = applySessionEntryWritePolicy(
        "main",
        "agent:main:session",
        next,
        { ...next },
        previous,
        {},
      ).entry;
      expect(written.resumeAfterRestart).toEqual(runId === "accepted" ? marker : undefined);
    }
  });
  const read = (delegatedOperatorSource: unknown) =>
    parseCanonicalSqliteSessionEntry({
      entry_json: JSON.stringify({ sessionId: "child", updatedAt: 1, delegatedOperatorSource }),
    });
  it.each([
    null,
    {},
    { kind: "gateway" },
    { kind: "unavailable", extra: true },
    { kind: "unavailable", reason: "invalid" },
  ])("rejects malformed bindings before typed metadata (%#)", (value) => {
    expect(() => read(value)).toThrow(/operator recovery source/);
  });
  it("retains explicit unavailable bindings and leaves ordinary entries unbound", () => {
    expect(read({ kind: "unavailable", reason: "no-source" })?.delegatedOperatorSource).toEqual({
      kind: "unavailable",
      reason: "no-source",
    });
    expect(read(undefined)).not.toHaveProperty("delegatedOperatorSource");
  });
});

describe("canonical session numeric metadata", () => {
  it.each([
    { field: "spawnDepth", value: "2" },
    { field: "inputTokens", value: "12" },
    { field: "queueCap", value: false },
    { field: "runtimeMs", value: null },
  ])("rejects malformed $field before publishing a session entry", ({ field, value }) => {
    expect(() =>
      parseCanonicalSqliteSessionEntry({
        current_session_id: "session",
        entry_json: JSON.stringify({ sessionId: "session", updatedAt: 1, [field]: value }),
      }),
    ).toThrow(`Session field "${field}" must be a finite number`);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects non-finite in-memory metadata %s at unknown admission",
    (estimatedCostUsd) => {
      expect(() =>
        admitCanonicalSessionEntry({ sessionId: "session", updatedAt: 1, estimatedCostUsd }),
      ).toThrow('Session field "estimatedCostUsd" must be a finite number');
    },
  );

  it("returns admitted numeric fields for persisted JSON reads", () => {
    const entry = parseCanonicalSqliteSessionEntry({
      current_session_id: "session",
      updated_at: 1,
      entry_json: JSON.stringify({
        sessionId: "session",
        updatedAt: 1,
        spawnDepth: 2,
        inputTokens: 0,
        sessionFile: "retired.jsonl",
        titleRefinement: {
          sessionId: "session",
          generatedName: "Release planning",
          remainingMessages: 1,
        },
        extension: { untouched: true },
      }),
    });

    expect(entry).toEqual({
      sessionId: "session",
      updatedAt: 1,
      spawnDepth: 2,
      inputTokens: 0,
      extension: { untouched: true },
    });
    expect((entry?.spawnDepth ?? 0) + 1).toBe(3);
  });

  it("preserves zero, fractional numeric metadata, and optional field presence", () => {
    const projected = admitCanonicalSessionEntry({
      sessionId: "session",
      updatedAt: 1,
      spawnDepth: 0,
      estimatedCostUsd: 0.25,
      runtimeMs: undefined,
    });

    expect(projected.spawnDepth).toBe(0);
    expect(projected.estimatedCostUsd).toBe(0.25);
    expect(Object.hasOwn(projected, "runtimeMs")).toBe(true);
    expect(Object.hasOwn(projected, "queueCap")).toBe(false);
    expect((projected.spawnDepth ?? 0) + 1).toBe(1);
  });

  it("preserves extension payloads while normalizing existing retired fields", () => {
    const extension = { custom: { count: "not a canonical numeric field" } };
    const projected = admitCanonicalSessionEntry({
      sessionId: "session",
      updatedAt: 1,
      spawnDepth: 2,
      extension,
      sessionFile: "retired.jsonl",
      snoozedUntil: "invalid legacy snooze",
      snoozedAt: "invalid legacy snooze",
    });

    expect(projected).toMatchObject({ sessionId: "session", spawnDepth: 2, extension });
    expect(projected).not.toHaveProperty("sessionFile");
    expect(projected).not.toHaveProperty("snoozedUntil");
    expect(projected).not.toHaveProperty("snoozedAt");
    expect((projected.spawnDepth ?? 0) + 1).toBe(3);
  });

  it("keeps a graceful resume marker private and scoped to its current incarnation", () => {
    const resumeAfterRestart = {};
    const entry = admitCanonicalSessionEntry({
      sessionId: "session",
      lifecycleRevision: "incarnation",
      updatedAt: 1,
      resumeAfterRestart,
      lifecycleRestartScope: "token-a",
      mainRestartRecovery: { cycleId: "upgrade", revision: 1, executionIdentity: "retired" },
      restartRecoveryOperatorSource: { snapshot: { obsolete: true } },
      pendingExecNotifications: { obsolete: {} },
    });
    expect(entry).toEqual({
      sessionId: "session",
      lifecycleRevision: "incarnation",
      updatedAt: 1,
      resumeAfterRestart,
      lifecycleRestartScope: "token-a",
      mainRestartRecovery: { cycleId: "upgrade" },
    });
    const publicEntry = projectPublicSessionEntry(entry);
    expect(publicEntry).not.toHaveProperty("resumeAfterRestart");
    expect(publicEntry).not.toHaveProperty("lifecycleRestartScope");
    expect(publicEntry).not.toHaveProperty("mainRestartRecovery");
    expect(preserveGenerationPrivateFields(entry, { label: "Renamed" })).toMatchObject({
      label: "Renamed",
      resumeAfterRestart,
      lifecycleRestartScope: "token-a",
    });
    for (const next of [
      publicEntry,
      { ...publicEntry, resumeAfterRestart: undefined },
      { ...entry, sessionId: "replacement" },
      { ...entry, lifecycleRevision: "replacement" },
      { ...entry, archivedAt: 2 },
    ]) {
      const written = applySessionEntryWritePolicy(
        "main",
        "agent:main:session",
        next,
        { ...next },
        entry,
        {},
      ).entry;
      expect(written.mainRestartRecovery).toBeUndefined();
      expect(written.lifecycleRestartScope).toBe(
        next.sessionId === entry.sessionId &&
          next.lifecycleRevision === entry.lifecycleRevision &&
          !("archivedAt" in next)
          ? "token-a"
          : undefined,
      );
      expect(written.resumeAfterRestart).toEqual(
        next === publicEntry ? resumeAfterRestart : undefined,
      );
    }
  });
});
