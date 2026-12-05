import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { InternalSessionEntry, SessionEntry } from "../../config/sessions.js";
import {
  listSessionEntriesCore,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { clearSessionStoreCacheForTest } from "../../config/sessions/store-writer-state.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { testing as cliBackendsTesting } from "../cli-backends.test-support.js";
import type { RunCliAgentParams } from "../cli-runner/types.js";
import {
  cliRuntimeConfig,
  makeCliResult,
  makeRunAgentAttemptParams,
  makeSessionEntry,
} from "./attempt-execution.cli.test-support.js";
import { canClearCliSessionEntryForFreshRetry } from "./attempt-execution.helpers.js";
import { runAgentAttempt } from "./attempt-execution.js";

const runCliAgentMock = vi.hoisted(() => vi.fn());
const hasClaudeSessionMock = vi.hoisted(() => vi.fn(() => true));

vi.mock("../cli-runner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cli-runner.js")>()),
  runCliAgent: runCliAgentMock,
}));

vi.mock("../cli-runner/cli-live-session-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cli-runner/cli-live-session-registry.js")>()),
  getCliLiveSessionGeneration: vi.fn(() => undefined),
  hasCliLiveSession: hasClaudeSessionMock,
}));

vi.mock("../model-selection.js", async () => ({
  ...(await vi.importActual<typeof import("../model-selection.js")>("../model-selection.js")),
  isCliProvider: (provider: string, _cfg?: OpenClawConfig) =>
    ["claude-cli", "codex-cli", "google-gemini-cli"].includes(provider.trim().toLowerCase()),
  normalizeProviderId: (provider: string) => provider.trim().toLowerCase(),
}));

vi.mock("../model-runtime-aliases.js", async (importOriginal) => {
  const { createCliRuntimeExecutionProviderMock } =
    await import("./attempt-execution.model-runtime.test-support.js");
  return {
    ...(await importOriginal<typeof import("../model-runtime-aliases.js")>()),
    resolveCliRuntimeExecutionProvider: createCliRuntimeExecutionProviderMock(),
  };
});

describe("CLI fresh-retry session clear (#208264)", () => {
  let state: Awaited<ReturnType<typeof createOpenClawTestState>>;
  let storePath: string;

  beforeAll(async () => {
    state = await createOpenClawTestState({ label: "cli-fresh-retry" });
    storePath = path.join(state.stateDir, "sessions.json");
  });

  afterAll(() => state.cleanup());

  beforeEach(() => {
    setRuntimeConfigSnapshot(cliRuntimeConfig());
    runCliAgentMock.mockReset();
    hasClaudeSessionMock.mockReset().mockReturnValue(true);
    clearSessionStoreCacheForTest();
  });

  afterEach(() => {
    clearRuntimeConfigSnapshot();
    cliBackendsTesting.resetDepsForTest();
    clearSessionStoreCacheForTest();
  });

  function makeBoundEntry(sessionId: string, cliSessionId: string): InternalSessionEntry {
    return makeSessionEntry(sessionId, {
      cliSessionBindings: {
        "claude-cli": { sessionId: cliSessionId, authProfileId: "anthropic:claude-cli" },
      },
      cliSessionIds: { "claude-cli": cliSessionId },
    });
  }

  function readSessionStore(): Record<string, SessionEntry> {
    return Object.fromEntries(
      listSessionEntriesCore({ storePath }).map((row) => [row.sessionKey, row.entry]),
    );
  }

  async function runCliAttempt(params: {
    sessionKey: string;
    sessionId: string;
    runId: string;
    sessionEntry: SessionEntry;
    sessionStore: Record<string, SessionEntry>;
  }) {
    const prepared = makeRunAgentAttemptParams({
      cfg: cliRuntimeConfig(),
      providerOverride: "claude-cli",
      modelOverride: "opus",
      sessionKey: params.sessionKey,
      sessionId: params.sessionId,
      sessionFile: params.sessionKey,
      runId: params.runId,
      sessionEntry: params.sessionEntry,
      sessionStore: params.sessionStore,
      storePath,
      workspaceDir: state.stateDir,
      agentDir: state.agentDir(),
    });
    setRuntimeConfigSnapshot(prepared.cfg);
    return await runAgentAttempt(prepared);
  }

  it("clears the failed binding for fresh retry when the store activeWriterRunId advanced past the cached entry", async () => {
    const sessionKey = "agent:main:direct:cli-fresh-retry-stale-writer";
    const cliSessionId = "expired-native-session";
    const baseEntry = makeBoundEntry("session-fresh-retry-stale-writer", cliSessionId);
    const staleCachedEntry: InternalSessionEntry = {
      ...baseEntry,
      lifecycleRevision: "rev-1",
      activeWriterRunId: "prior-run",
    };
    const currentRunId = "current-admitted-run";
    const liveStoreEntry: InternalSessionEntry = {
      ...staleCachedEntry,
      activeWriterRunId: currentRunId,
    };
    await replaceSessionEntry({ sessionKey, storePath }, liveStoreEntry);
    const sessionStore: Record<string, SessionEntry> = { [sessionKey]: staleCachedEntry };

    runCliAgentMock.mockImplementationOnce(async (runArgs: RunCliAgentParams) => {
      await expect(
        runArgs.onBeforeFreshCliSessionRetry?.({
          sessionId: cliSessionId,
          reason: "session_expired",
        }),
      ).resolves.toBe(true);
      return makeCliResult("recovered after fresh retry", "fresh-native-session");
    });

    await runCliAttempt({
      sessionKey,
      sessionId: baseEntry.sessionId,
      runId: currentRunId,
      sessionEntry: staleCachedEntry,
      sessionStore,
    });

    expect(readSessionStore()[sessionKey]?.cliSessionBindings?.["claude-cli"]?.sessionId).toBe(
      "fresh-native-session",
    );
  });

  it("refuses fresh-retry clear when an unrelated activeWriterRunId owns the live store entry", async () => {
    const sessionKey = "agent:main:direct:cli-fresh-retry-other-writer";
    const cliSessionId = "expired-native-session";
    const baseEntry = makeBoundEntry("session-fresh-retry-other-writer", cliSessionId);
    const staleCachedEntry: InternalSessionEntry = {
      ...baseEntry,
      lifecycleRevision: "rev-1",
      activeWriterRunId: "prior-run",
    };
    const otherWriterEntry: InternalSessionEntry = {
      ...staleCachedEntry,
      activeWriterRunId: "other-concurrent-run",
    };
    await replaceSessionEntry({ sessionKey, storePath }, staleCachedEntry);
    const sessionStore: Record<string, SessionEntry> = { [sessionKey]: staleCachedEntry };

    runCliAgentMock.mockImplementationOnce(async (runArgs: RunCliAgentParams) => {
      await replaceSessionEntry({ sessionKey, storePath }, otherWriterEntry);
      await expect(
        runArgs.onBeforeFreshCliSessionRetry?.({
          sessionId: cliSessionId,
          reason: "session_expired",
        }),
      ).resolves.toBe(false);
      return makeCliResult("kept binding", cliSessionId);
    });

    await runCliAttempt({
      sessionKey,
      sessionId: baseEntry.sessionId,
      runId: "current-admitted-run",
      sessionEntry: staleCachedEntry,
      sessionStore,
    });

    expect(readSessionStore()[sessionKey]?.cliSessionBindings?.["claude-cli"]?.sessionId).toBe(
      cliSessionId,
    );
  });

  it("rejects mismatched sessionId or lifecycleRevision in canClearCliSessionEntryForFreshRetry", () => {
    const cachedEntry: InternalSessionEntry = {
      ...makeBoundEntry("session-1", "native-1"),
      lifecycleRevision: "rev-1",
      activeWriterRunId: "run-1",
    };

    expect(
      canClearCliSessionEntryForFreshRetry({
        currentEntry: { ...cachedEntry, lifecycleRevision: "rev-2" },
        cachedEntry,
        expectedSessionId: "session-1",
        runId: "run-1",
        provider: "claude-cli",
        expectedCliSessionId: "native-1",
      }),
    ).toBe(false);

    expect(
      canClearCliSessionEntryForFreshRetry({
        currentEntry: { ...cachedEntry, sessionId: "session-2" },
        cachedEntry,
        expectedSessionId: "session-1",
        runId: "run-1",
        provider: "claude-cli",
        expectedCliSessionId: "native-1",
      }),
    ).toBe(false);
  });
});
