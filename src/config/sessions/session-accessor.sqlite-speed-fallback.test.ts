import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { sessionManagerPrepareCurrentTurnReplay } from "../../agents/sessions/session-manager-current-turn.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { createSpeedFallbackNotifier } from "../../agents/speed-fallback-notice.js";
import {
  closeOpenClawAgentDatabaseByPathAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "../../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { setRuntimeConfigSnapshot } from "../runtime-snapshot.js";
import { resolveSessionStorePathCore } from "./paths.js";
import {
  loadSessionEntry,
  loadTranscriptEvents,
  upsertSessionEntryCore,
} from "./session-accessor.js";
import { replaceTranscriptEvents } from "./session-accessor.sqlite-transcript-write.test-support.js";
import { CURRENT_SESSION_VERSION } from "./version.js";

afterEach(() => {
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
});

it.each([false, true])(
  "keeps the current user replayable across a speed notice (display=%s)",
  async (display) => {
    const manager = SessionManager.inMemory();
    const userId = await manager.appendMessageAsync({
      role: "user",
      content: "Fixture prompt",
      timestamp: 1,
    });
    await manager.appendCustomMessageEntryAsync(
      "openclaw.speed-fallback",
      display ? "Using Standard." : "",
      display,
    );
    expect(manager.resolveCurrentTurnEntryId()).toBe(userId);
    const other = await manager.appendCustomMessageEntryAsync(
      "unrelated-notice",
      "A different report",
      true,
    );
    expect(manager.resolveCurrentTurnEntryId()).toBe(other);
  },
);

it("keeps a persisted current user replayable after notice hydration", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const scope = {
      agentId: "main",
      sessionKey: "agent:main:replay",
      sessionId: "replay",
      storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
    };
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    const manager = await SessionManager.openAsync(scope);
    const userId = await manager.appendMessageAsync({
      role: "user",
      content: "Fixture prompt",
      timestamp: 1,
    });
    const notify = createSpeedFallbackNotifier({
      scope,
      provider: "openai",
      model: "fixture",
      assertCurrent() {},
      notify() {},
    });
    expect(
      (await loadTranscriptEvents(scope))
        .map(asOptionalRecord)
        .filter((event) => event?.customType === "openclaw.speed-fallback"),
    ).toEqual([]);
    await manager.reloadPersistedTranscriptAsync();
    expect(manager.resolveCurrentTurnEntryId()).toBe(userId);
    const bounded = await SessionManager.openBoundedAsync(scope, { maxBytes: 4096, maxEvents: 10 });
    expect(
      (
        await bounded[sessionManagerPrepareCurrentTurnReplay](
          () => false,
          (entry) => entry?.id === userId,
        )
      )?.entryId,
    ).toBe(userId);
    await notify({
      provider: "openai",
      model: "fixture",
      requested: "ultrafast",
      selected: "standard",
      reason: "Catalog",
    });
    await manager.reloadPersistedTranscriptAsync();
    expect(manager.resolveCurrentTurnEntryId()).toBe(userId);
  });
});

it("shows the final downgrade once across turns and database reopen, then resets on a model change", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const scope = {
      agentId: "main",
      sessionKey: "agent:main:speed",
      sessionId: "speed",
      storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
    };
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    await replaceTranscriptEvents(scope, [
      { type: "session", id: scope.sessionId, version: CURRENT_SESSION_VERSION },
    ]);
    const notify = vi.fn();
    const assertCurrent = vi.fn();
    const prepare = (model = "speed-fixture") =>
      createSpeedFallbackNotifier({ scope, provider: "openai", model, assertCurrent, notify });
    const initial = prepare();
    const fallback = {
      provider: "openai",
      model: "speed-fixture",
      requested: "ultrafast",
      selected: "standard",
      reason: "The provider rejected priority.",
    } as const;
    await initial(fallback);
    await prepare()(fallback);
    await closeOpenClawAgentDatabaseByPathAsync(scope.storePath);
    await prepare()(fallback);
    expect(notify.mock.calls).toEqual([
      ["Ultrafast and Fast aren't available for speed-fixture; using Standard."],
    ]);

    await prepare("another-model")({ ...fallback, model: "another-model" });
    await prepare()(fallback);
    expect(notify).toHaveBeenCalledTimes(3);
    const events = (await loadTranscriptEvents(scope))
      .map(asOptionalRecord)
      .filter((event) => event?.customType === "openclaw.speed-fallback");
    expect(events.filter((event) => event?.display === true)).toHaveLength(3);
    expect(events.every((event) => event?.excludeFromContext === true)).toBe(true);
    expect(
      await SessionManager.readSessionContextAsync(scope, (messages) => Array.from(messages)),
    ).toEqual([]);
    await prepare()({ ...fallback, provider: "native-provider", model: "native-model" });
    await prepare()({ ...fallback, provider: "native-provider", model: "native-model" });
    expect(notify).toHaveBeenCalledTimes(4);
  });
});

it("does not fail the reply when a notice write is refused after the admitted session owner changes", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const scope = {
      agentId: "main",
      sessionKey: "agent:main:replaced",
      sessionId: "replaced",
      storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
    };
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    await replaceTranscriptEvents(scope, [
      { type: "session", id: scope.sessionId, version: CURRENT_SESSION_VERSION },
    ]);
    const entry = loadSessionEntry(scope);
    if (!entry) {
      throw new Error("Missing fixture session");
    }
    const notify = vi.fn();
    const fallback = createSpeedFallbackNotifier({
      scope: {
        ...scope,
        expectedOwner: {
          lifecycleRevision: entry.lifecycleRevision,
          activeWriterRunId: entry.activeWriterRunId,
        },
      },
      provider: "openai",
      model: "fixture",
      assertCurrent() {},
      notify,
    });
    await upsertSessionEntryCore(scope, { lifecycleRevision: "replacement" });
    await expect(
      fallback({
        provider: "openai",
        model: "fixture",
        requested: "fast",
        selected: "standard",
        reason: "Catalog",
      }),
    ).resolves.toBeUndefined();
    expect(notify).toHaveBeenCalledOnce();
    expect(
      (await loadTranscriptEvents(scope))
        .map(asOptionalRecord)
        .filter((event) => event?.customType === "openclaw.speed-fallback"),
    ).toEqual([]);
  });
});

it("can report a further downgrade but never repeats a higher tier notice on later turns", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const scope = {
      agentId: "main",
      sessionKey: "agent:main:further",
      sessionId: "further",
      storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
    };
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    await replaceTranscriptEvents(scope, [
      { type: "session", id: scope.sessionId, version: CURRENT_SESSION_VERSION },
    ]);
    const notify = vi.fn();
    const prepare = () =>
      createSpeedFallbackNotifier({
        scope,
        provider: "openai",
        model: "fixture",
        assertCurrent() {},
        notify,
      });
    const fallback = {
      provider: "openai",
      model: "fixture",
      requested: "ultrafast",
      selected: "fast",
      reason: "Catalog",
    } as const;
    await prepare()(fallback);
    await prepare()({ ...fallback, selected: "standard" });
    await prepare()(fallback);
    expect(notify.mock.calls.map(([text]) => text)).toEqual([
      "Ultrafast isn't available for fixture; using Fast.",
      "Ultrafast and Fast aren't available for fixture; using Standard.",
    ]);
  });
});
