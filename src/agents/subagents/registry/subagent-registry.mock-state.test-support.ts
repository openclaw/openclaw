import type { Result } from "@openclaw/normalization-core/result";
import { vi } from "vitest";
import type {
  listSessionEntriesCore,
  loadSessionEntry,
  patchSessionEntryCore,
  SessionEntryReadScope,
} from "../../../config/sessions/session-accessor.js";
import type { applySessionEntryExactReplacements } from "../../../config/sessions/session-accessor.sqlite-replacement-projection.js";
import type { prepareLeaseFacts } from "../../../config/sessions/session-delivery-generation.js";
import type { captureSessionEntryCurrentRead } from "../../../config/sessions/session-entry-current-runtime.js";
import type { SessionEntryCurrentFacts } from "../../../config/sessions/session-entry-current.types.js";
import type { withSessionEntryReadOnlyInWorker } from "../../../config/sessions/session-entry-read-runtime.js";
import type { InternalSessionEntry as SessionEntry } from "../../../config/sessions/types.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import type { AgentEventPayload } from "../../../infra/agent-events.js";
import type {
  SessionIdentityMutation,
  SessionIdentityMutationListener,
} from "../../../sessions/session-lifecycle-events.js";
import { notifyListeners, registerListener } from "../../../shared/listeners.js";
import { loadAgentRuntimePluginRegistryHandle } from "../../runtime-plugins.test-support.js";
import type { MockSubagentRegistryRows } from "../../subagent-test-fixtures.test-helpers.js";
import type { SubagentAnnounceFlowOutcome } from "../announce/subagent-announce.js";
import type { restoreSubagentRunsFromDisk } from "./subagent-registry-persistence.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

const noop = () => {};
const snapshotRuns = (runs: Map<string, SubagentRunRecord>) => new Map(runs);

export function createSessionEntryReadMocks(sessionStore: Record<string, SessionEntry>) {
  return {
    readSessionEntryReadOnlyInWorker: vi.fn<
      typeof import("../../../config/sessions/session-entry-read-runtime.js").readSessionEntryReadOnlyInWorker
    >(async (scope, assertCurrent) => {
      assertCurrent?.();
      const entry = await Promise.resolve(sessionStore[scope.sessionKey]);
      assertCurrent?.();
      return entry;
    }),
    withSessionEntryReadOnlyInWorker: vi.fn<typeof withSessionEntryReadOnlyInWorker>(
      async (scope, assertCurrent, consume) => {
        assertCurrent();
        const result = await consume(
          { ok: true, value: sessionStore[scope.sessionKey] },
          { kind: "file", assertCurrent },
        );
        assertCurrent();
        return result;
      },
    ),
  };
}

export function createSubagentRegistryMockState() {
  const sessionIdentityMutationListeners = new Set<SessionIdentityMutationListener>();
  const mocks = {
    callGateway:
      vi.fn<
        (request: {
          method?: string;
          params?: Record<string, unknown>;
          scopes?: string[];
          timeoutMs?: number | null;
          onDispatch?: () => void;
        }) => Promise<Record<string, unknown>>
      >(),
    onAgentEvent: vi.fn<(_handler: (event: AgentEventPayload) => void) => typeof noop>(() => noop),
    getAgentRunContext: vi.fn<(_runId: string) => unknown>(() => undefined),
    hasLiveAgentRunContext: vi.fn<(_runId: string) => boolean>(() => false),
    getRuntimeConfig: vi.fn<() => OpenClawConfig>(() => ({
      agents: { defaults: { subagents: { archiveAfterMinutes: 0 } } },
      session: { mainKey: "main", scope: "per-sender" as const },
    })),
    entries: {} as Record<string, SessionEntry>,
    loadSessionEntry: vi.fn<typeof loadSessionEntry>(
      (scope): ReturnType<typeof loadSessionEntry> => mocks.entries[scope.sessionKey],
    ),
    readSessionCurrent: vi.fn<
      (scope: Pick<SessionEntryReadScope, "sessionKey">) => SessionEntryCurrentFacts | undefined
    >((scope): SessionEntryCurrentFacts | undefined => {
      const entry = mocks.entries[scope.sessionKey];
      return (
        entry && {
          sessionId: entry.sessionId,
          lifecycleRevision: entry.lifecycleRevision,
          lifecycleRunId: entry.lifecycleRunId,
          activeWriterRunId: entry.activeWriterRunId,
        }
      );
    }),
    applySessionEntryExactReplacements: vi.fn<typeof applySessionEntryExactReplacements>(
      async <T>(
        params: Parameters<typeof applySessionEntryExactReplacements<T>>[0],
      ): Promise<T> => {
        const entries = (params.sessionKeys ?? Object.keys(mocks.entries)).flatMap((sessionKey) => {
          const entry = mocks.entries[sessionKey];
          return entry ? [{ sessionKey, entry: structuredClone(entry) }] : [];
        });
        const selectedKeys = new Set(entries.map(({ sessionKey }) => sessionKey));
        const operation = await params.update(entries);
        const replacements = [...(operation.replacements ?? [])].filter(({ sessionKey }) =>
          selectedKeys.has(sessionKey),
        );
        if (replacements.length) {
          params.assertCommitAllowed?.();
          for (const { sessionKey, entry } of replacements) {
            mocks.entries[sessionKey] = entry;
          }
        }
        return operation.result;
      },
    ),
    listSessionEntriesCore: vi.fn<typeof listSessionEntriesCore>(
      (): ReturnType<typeof listSessionEntriesCore> =>
        Object.entries(mocks.entries).map(([sessionKey, entry]) => ({ sessionKey, entry })),
    ),
    patchSessionEntryCore: vi.fn<typeof patchSessionEntryCore>(
      async (scope, update, options = {}): ReturnType<typeof patchSessionEntryCore> => {
        const current = mocks.entries[scope.sessionKey];
        if (!current) {
          return null;
        }
        const patch = await update({ ...current }, { existingEntry: { ...current } });
        if (options.shouldCommit?.() === false) {
          return null;
        }
        options.assertCommitAllowed?.();
        if (!patch) {
          return current;
        }
        const next = options.replaceEntry ? (patch as SessionEntry) : { ...current, ...patch };
        mocks.entries[scope.sessionKey] = next;
        return next;
      },
    ),
    resolveAgentIdFromSessionKey: vi.fn(
      (sessionKey: string) => sessionKey.match(/^agent:([^:]+)/)?.[1] ?? "main",
    ),
    resolveStorePath: vi.fn(() => "/tmp/test-session-store.json"),
    emitSessionLifecycleEvent: vi.fn(),
    onSessionIdentityMutation: vi.fn((listener: SessionIdentityMutationListener) =>
      registerListener(sessionIdentityMutationListeners, listener),
    ),
    emitSessionIdentityMutation: vi.fn((mutation: SessionIdentityMutation) =>
      notifyListeners(sessionIdentityMutationListeners, mutation),
    ),
    persistRegistryRows: vi.fn<MockSubagentRegistryRows>(),
    restoreSubagentRunsFromDisk: vi.fn<typeof restoreSubagentRunsFromDisk>(async () => 0),
    getSubagentRunsSnapshotForRead: vi.fn(snapshotRuns),
    getSubagentRunsSnapshotForChildSession: vi.fn(snapshotRuns),
    captureSubagentCompletionReply: vi.fn(async () => "final completion reply"),
    cleanupBrowserSessionsForLifecycleEnd: vi.fn(async () => {}),
    runSubagentAnnounceFlow: vi.fn(async (): Promise<SubagentAnnounceFlowOutcome> => "delivered"),
    getGlobalHookRunner: vi.fn(() => null),
    ensureContextEnginesInitialized: vi.fn(),
    loadAgentRuntimePluginRegistryHandle,
    resolveContextEngine: vi.fn(),
    onSubagentEnded: vi.fn<
      (params: { childSessionKey?: string }, context?: unknown) => Promise<void>
    >(async () => {}),
    runSubagentEnded: vi.fn(async () => {}),
    removeInternalSessionEffectsSession: vi.fn(async () => {}),
    resolveAgentTimeoutMs: vi.fn(() => 1_000),
    dispatchRecoveryAgent: vi.fn(),
    lifecycleGeneration: "test-generation",
  };
  return Object.assign(mocks, {
    mockRestoredRuns: (createEntries: () => SubagentRunRecord[]) =>
      mocks.restoreSubagentRunsFromDisk.mockImplementation(async ({ runs }) => {
        const entries = createEntries();
        for (const entry of entries) {
          runs.set(entry.runId, entry);
        }
        return entries.length;
      }),
    sessionAccessors: {
      findTranscriptEvent: vi.fn(async () => undefined),
      listSessionEntriesCore: mocks.listSessionEntriesCore,
      listSessionEntriesReadOnly: mocks.listSessionEntriesCore,
      loadSessionEntry: mocks.loadSessionEntry,
      loadSessionEntryReadOnly: mocks.loadSessionEntry,
      patchSessionEntryCore: mocks.patchSessionEntryCore,
    },
    prepareLeaseFacts: (
      input: Parameters<typeof prepareLeaseFacts>[0],
    ): ReturnType<typeof prepareLeaseFacts> => {
      let active = true;
      const assertCurrent = () => {
        const entry = mocks.readSessionCurrent(input);
        if (
          !active ||
          (entry?.sessionId ?? null) !== input.sessionId ||
          (entry?.lifecycleRevision ?? null) !== input.lifecycleRevision
        ) {
          throw new Error("Registry fixture lost its original session generation.");
        }
      };
      assertCurrent();
      return Promise.resolve({
        assertCurrent,
        assertNativeTransactionCurrent: Object.assign(() => assertCurrent(), {
          nativeSource: true,
        }),
        readSessionSettings: () => {
          assertCurrent();
          const { permissionMode, toolOverrides } = mocks.entries[input.sessionKey] ?? {};
          return {
            sessionId: input.sessionId ?? "",
            lifecycleRevision: input.lifecycleRevision ?? undefined,
            permissionMode,
            toolOverrides,
          };
        },
        bindCreation: () => {
          throw new Error("Registry fixtures do not supply committed session creation receipts.");
        },
        isCreationAdopted: () => false,
        prepareRead: () => undefined,
        release: () => {
          active = false;
        },
      });
    },
    captureSessionEntryCurrentRead: (
      scope: Parameters<typeof captureSessionEntryCurrentRead>[0],
      owner: Parameters<typeof captureSessionEntryCurrentRead>[1],
    ): ReturnType<typeof captureSessionEntryCurrentRead> => {
      owner.assertCurrent();
      return {
        kind: "native",
        assertSourceCurrent: noop,
        readCurrent: () => mocks.readSessionCurrent(scope),
      };
    },
    withSessionEntryReadOnlyInWorker: async <T>(
      ...[scope, assertCurrent, consume]: Parameters<typeof withSessionEntryReadOnlyInWorker<T>>
    ): Promise<T> => {
      assertCurrent();
      let read: Result<SessionEntry | undefined, unknown>;
      try {
        read = { ok: true, value: mocks.loadSessionEntry(scope) };
      } catch (error) {
        read = { ok: false, error };
      }
      const result = await consume(read, { kind: "file", assertCurrent });
      assertCurrent();
      return result;
    },
  });
}
