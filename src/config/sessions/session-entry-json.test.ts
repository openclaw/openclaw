import { describe, expect, it } from "vitest";
import {
  admitCanonicalSessionEntry,
  parseCanonicalSqliteSessionEntry,
} from "./session-entry-json.js";
import { projectPublicSessionEntry } from "./session-entry-projection.js";
import { preserveGenerationPrivateFields } from "./session-entry-public-patch.js";
import { applySessionEntryWritePolicy } from "./session-entry-write-policy.js";

describe("persisted delegated operator sources", () => {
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
  });

  it("keeps pending setup private to the original session during public updates", () => {
    const entry = {
      sessionId: "session",
      lifecycleRevision: "original",
      updatedAt: 1,
      pendingWorktree: { titleSource: "checkout", setupConsent: "b".repeat(64) },
    };
    const patch = {
      label: "Renamed",
      pendingWorktree: { titleSource: "copied", setupConsent: "a".repeat(64) },
    };
    const publicEntry = projectPublicSessionEntry(entry);
    expect(preserveGenerationPrivateFields(publicEntry, patch).pendingWorktree).toBeUndefined();
    expect(preserveGenerationPrivateFields(entry, patch).pendingWorktree).toEqual(
      entry.pendingWorktree,
    );
    for (const change of [{ sessionId: "next" }, { lifecycleRevision: "next" }]) {
      expect(
        preserveGenerationPrivateFields(entry, { ...patch, ...change }).pendingWorktree,
      ).toBeUndefined();
    }
  });

  it("retains a named restart Stop only on its private killed turn", () => {
    const entry = admitCanonicalSessionEntry({
      sessionId: "session",
      lifecycleRevision: "current",
      updatedAt: 1,
      status: "killed",
      abortedLastRun: true,
      lastRunId: "named",
      namedRestartStopRunId: "named",
    });
    expect(entry).toMatchObject({ namedRestartStopRunId: "named" });
    expect(projectPublicSessionEntry(entry)).not.toHaveProperty("namedRestartStopRunId");
    expect(preserveGenerationPrivateFields(entry, { label: "Updated" })).toMatchObject({
      namedRestartStopRunId: "named",
    });
    for (const next of [
      entry,
      { ...entry, archivedAt: 2 },
      { ...entry, lastRunId: "other" },
      { ...entry, activeWriterRunId: "other" },
      { ...entry, sessionId: "other" },
      { ...entry, lifecycleRevision: "other" },
      { ...entry, lifecycleRunId: "next" },
      { ...entry, abortedLastRun: false },
      { ...entry, resumeAfterRestart: { sourceRunId: "next" } },
    ]) {
      const written = applySessionEntryWritePolicy(
        "main",
        "agent:main:session",
        next,
        { ...next },
        entry,
        {},
      ).entry;
      expect(written.namedRestartStopRunId).toBe(next === entry ? "named" : undefined);
    }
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
      pendingDeliveryNotice: {
        createdAt: 1,
        context: { channel: "telegram", to: "chat-1" },
        intentId: "legacy-intent",
        state: "owed",
      },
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
