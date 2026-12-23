import { unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { redactIdentifier } from "@openclaw/normalization-core/node-crypto";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  DEFAULT_COMPACTION_SETTINGS,
  prepareCompaction,
} from "../../../packages/agent-core/src/harness/compaction/compaction.js";
import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  loadSessionEntry,
  loadTranscriptEventsSync,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { onAgentRuntimeEvent, type AgentEventPayload } from "../../infra/agent-events.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { compactEmbeddedAgentSessionDirect as compactSession } from "../embedded-agent-runner/compact.js";
import { log } from "../embedded-agent-runner/logger.js";
import { readCompactionAccountingRecorder } from "../embedded-agent-runner/run/compaction-accounting-bridge.js";
import { resolveCompactionRetentionBudgetFromTokens } from "../sessions/compaction/request-budget.js";
import { estimateCompactionHistoryTokens } from "../sessions/context-token-pressure.js";
import { withSessionCompactionPersistenceAsync as persistCompaction } from "../sessions/session-compaction-persistence.js";
import { SessionManager } from "../sessions/session-manager.js";
import { makeAssistantMessageFixture } from "../test-helpers/assistant-message-fixtures.js";
import { prepareHarnessContextMedia } from "./context-media-runtime.js";
import type { AgentHarnessContextMediaRequest } from "./host-capability-types.js";
import { bindBoundedSeed } from "./host-seed.js";

// mock-isolation: Keep real transcript and atomic persistence, replacing only summary model execution.
vi.mock("../embedded-agent-runner/compact.js", () => ({
  compactEmbeddedAgentSessionDirect: vi.fn(),
}));

async function seedFixture(
  state: OpenClawTestState,
  sessionId: string,
  entry: Parameters<typeof upsertSessionEntryCore>[1] = {},
) {
  setRuntimeConfigSnapshot({});
  const target = {
    agentId: "main",
    sessionId,
    sessionKey: `agent:main:${sessionId}`,
    storePath: state.statePath("sessions.sqlite"),
  };
  await upsertSessionEntryCore(target, { sessionId, updatedAt: 1, ...entry });
  return {
    target,
    open: () => SessionManager.openAsync(target, state.workspaceDir),
    recorder: (text: string, timestamp: number, idempotencyKey: string) =>
      createUserTurnTranscriptRecorder({
        message: { ...makeUserMessage(text, timestamp), idempotencyKey },
        target: { ...target, sessionEntry: loadSessionEntry(target), cwd: state.workspaceDir },
      }),
    bind: (
      input: Parameters<typeof bindBoundedSeed>[0],
      signal?: AbortSignal,
      media?: Parameters<typeof bindBoundedSeed>[4],
    ) =>
      bindBoundedSeed(
        { sessionTarget: target, workspaceDir: state.workspaceDir, ...input },
        () => {},
        async (run) => run(),
        signal,
        media,
      ),
  };
}

const assistant = (text: string) =>
  makeAssistantMessageFixture({ content: [{ type: "text", text }] });
const appendUser = async (manager: SessionManager, text: string, timestamp: number) =>
  expectDefined(await manager.appendMessageAsync(makeUserMessage(text, timestamp)), "seed turn");
const seedConfig = (maxActiveTranscriptBytes: number | string, enabled?: boolean) => ({
  agents: { defaults: { compaction: { maxActiveTranscriptBytes, enabled } } },
});

const allowance = {
  oldBytes: 1000,
  maxBytes: 8192,
  contextTokens: 128,
  requestTokens: 128,
  expectedBytes: 512,
};
type SeedCase = Partial<typeof allowance> & {
  name: string;
  summary?: string;
  expected?: number;
  revoke?: boolean;
  replaceWriter?: boolean;
  decline?: boolean;
  oversizedSummary?: boolean;
  oversizedTail?: boolean;
  details?: { qualityDegraded?: true; summaryRefused?: true };
  observerFailure?: "throws" | "rejects";
  abortAt?: "start" | "summary";
  summaryThrows?: boolean;
};

const generatedSummary = "covered old discussion; recent request";
it.each<SeedCase>([
  { name: "small history", oldBytes: 20, expected: 0 },
  { name: "unsummarized history", oversizedTail: true },
  { name: "declined summary", summary: "existing", decline: true, oversizedTail: true },
  { ...allowance, name: "narrow delivery allowance", contextTokens: 1024 },
  { ...allowance, name: "larger allowance cannot widen host", requestTokens: 1024 },
  { ...allowance, name: "invalid allowance is ignored", requestTokens: Infinity },
  { ...allowance, name: "oversized summary is bounded again", oversizedSummary: true },
  { name: "omitted existing summary", summary: "summary ".repeat(1024), expected: 0 },
  { name: "unsummarized retained tail", summary: "older prefix covered" },
  { name: "revoked source", revoke: true },
  { name: "replaced writer", replaceWriter: true },
  { name: "degraded summary", details: { qualityDegraded: true } },
  { name: "refused summary", details: { summaryRefused: true } },
  { name: "throwing observer", observerFailure: "throws" },
  { name: "rejecting observer", observerFailure: "rejects" },
  { name: "cancelled start", abortAt: "start", expected: 0 },
  { name: "cancelled summary", abortAt: "summary" },
  { name: "throwing summary", summaryThrows: true },
])(
  "prepares a bounded seed for $name",
  ({
    name,
    oldBytes = 4096,
    summary,
    expected = 1,
    revoke,
    replaceWriter,
    decline,
    maxBytes = 1024,
    contextTokens,
    requestTokens,
    expectedBytes = maxBytes,
    oversizedSummary,
    oversizedTail,
    details,
    observerFailure,
    abortAt,
    summaryThrows,
  }) =>
    withOpenClawTestState({ label: "native-seed" }, async (state) => {
      const fixture = await seedFixture(state, "seed", {
        agentHarnessId: "codex",
        modelSelectionLocked: true,
        activeWriterRunId: "seed-writer",
        transcriptByteCompactionLatch: { activeBytes: 4096, maxBytes: 1024, sessionId: "seed" },
      });
      const { target } = fixture;
      let manager = await fixture.open();
      const old = await appendUser(manager, "old".repeat(oldBytes), 1);
      const recent = await appendUser(manager, "recent request", 2);
      if (oversizedTail) {
        await manager.appendMessageAsync(assistant(`TAIL_EVIDENCE ${"tail".repeat(50_000)}`));
      }
      if (summary) {
        await manager.appendCompactionAsync(
          summary,
          name === "unsummarized retained tail" ? old : recent,
          2048,
        );
      }
      const recorder = fixture.recorder("pending", 3, "seed:pending");
      await recorder.persistApproved();
      manager = await fixture.open();
      const originalEvents = loadTranscriptEventsSync(target);
      const assertCurrent = vi.fn();
      const source = new AbortController();
      const events: Record<string, unknown>[] = [];
      let startSettled = false;
      const onAgentEvent: NonNullable<Parameters<typeof bindBoundedSeed>[0]["onAgentEvent"]> = (
        event,
      ) => {
        events.push(event.data);
        if (abortAt === "start" && event.data.phase === "start") {
          source.abort(new Error("seed cancelled"));
        }
        if (observerFailure === "throws") {
          throw new Error("observer down");
        }
        if (observerFailure === "rejects") {
          return Promise.reject(new Error("observer down"));
        }
        return Promise.resolve().then(() => {
          startSettled = true;
        });
      };
      const compact = vi.mocked(compactSession).mockReset();
      compact.mockImplementationOnce(async (params, persist) => {
        expect(events).toEqual([{ phase: "start" }]);
        if (!observerFailure) {
          expect(startSettled).toBe(true);
        }
        if (summaryThrows) {
          throw new Error("summary failed");
        }
        if (abortAt === "summary") {
          source.abort(new Error("seed cancelled"));
        }
        if (decline) {
          return { ok: false, compacted: false, reason: "fixture declines compaction" };
        }
        if (revoke) {
          assertCurrent.mockImplementation(() => {
            throw new Error("native binding revoked");
          });
        }
        if (replaceWriter) {
          await upsertSessionEntryCore(target, { activeWriterRunId: "replacement-writer" });
        }
        const constraints = readCompactionAccountingRecorder(params.contextEngineRuntimeContext);
        const budget = constraints?.requestBudget;
        const result = prepareCompaction(
          manager.getBranch(),
          DEFAULT_COMPACTION_SETTINGS,
          "unresolved",
          {
            requestBoundary: constraints?.pendingUserEntryId
              ? { entryId: constraints.pendingUserEntryId, preserve: true }
              : undefined,
            budget: budget
              ? {
                  ...resolveCompactionRetentionBudgetFromTokens(budget, 0),
                  estimateTokens: (message: AgentMessage) =>
                    estimateCompactionHistoryTokens([message], budget),
                }
              : undefined,
          },
        );
        const prepared = expectDefined(result.ok ? result.value : undefined, "prepared compaction");
        expect(
          JSON.stringify([...prepared.messagesToSummarize, ...prepared.turnPrefixMessages]),
        ).toContain(oversizedTail ? "TAIL_EVIDENCE" : "recent request");
        await persistCompaction(manager, persist, () =>
          manager.appendCompactionAsync(
            oversizedSummary ? "generated".repeat(1000) : generatedSummary,
            prepared.firstKeptEntryId,
            2048,
          ),
        );
        return {
          ok: true,
          compacted: true,
          result: {
            summary: generatedSummary,
            firstKeptEntryId: prepared.firstKeptEntryId,
            tokensBefore: 2048,
            details: { readFiles: [], modifiedFiles: [], ...details },
          },
        };
      });
      const maybePrepare = fixture.bind({
        sessionTarget: { ...target, expectedWriterRunId: "seed-writer" },
        contextTokenBudget: contextTokens,
        config: seedConfig(maxBytes),
        userTurnTranscriptRecorder: recorder,
        onAgentEvent,
        abortSignal: source.signal,
      })?.prepareBoundedSeed;
      const prepare = expectDefined(maybePrepare, "missing seed capability");
      const result = prepare({ assertCurrent, tokenBudget: requestTokens });
      if (revoke || replaceWriter || abortAt || summaryThrows) {
        await expect(result).rejects.toThrow(
          revoke
            ? "native binding revoked"
            : abortAt
              ? "seed cancelled"
              : summaryThrows
                ? "summary failed"
                : /writer|claim|changed/i,
        );
        expect(loadTranscriptEventsSync(target)).toEqual(originalEvents);
      } else {
        const seed = await result;
        expect(Buffer.byteLength(JSON.stringify(seed))).toBeLessThanOrEqual(expectedBytes);
        if (!expected && !oversizedTail) {
          expect(seed).toContainEqual(makeUserMessage("recent request", 2));
        }
        if (expected && !decline) {
          expect(seed.filter((message) => message.role === "compactionSummary")).toEqual(
            oversizedSummary
              ? []
              : expect.arrayContaining([expect.objectContaining({ summary: generatedSummary })]),
          );
          expect(loadSessionEntry(target)?.compactionCount).toBe(1);
          expect(loadSessionEntry(target)?.transcriptByteCompactionLatch).toBeUndefined();
        }
        if (decline) {
          expect(loadTranscriptEventsSync(target)).toEqual(originalEvents);
          expect(JSON.stringify(seed)).toContain("Older history outside that window is omitted");
          expect(seed).toContainEqual(
            expect.objectContaining({ role: "compactionSummary", summary }),
          );
        }
        expect(loadTranscriptEventsSync(target)).toEqual(expect.arrayContaining(originalEvents));
        if (name === "narrow delivery allowance") {
          const delivered = events.length;
          await prepare({ assertCurrent, tokenBudget: requestTokens });
          expect(events).toHaveLength(delivered);
        }
      }
      expect(events.filter((event) => event.phase !== "context_bounded")).toEqual(
        revoke || abortAt
          ? [{ phase: "start" }]
          : expected
            ? [
                { phase: "start" },
                {
                  phase: "end",
                  completed: !decline && !replaceWriter && !summaryThrows,
                  ...details,
                },
              ]
            : [],
      );
      expect(compact).toHaveBeenCalledTimes(expected);
    }),
);

it("keeps the original compaction allowance when history tools are available", () =>
  withOpenClawTestState({ label: "recovery-allowance" }, async (state) => {
    const fixture = await seedFixture(state, "recovery-allowance", { activeWriterRunId: "writer" });
    const manager = await fixture.open();
    await appendUser(manager, "old".repeat(2000), 1);
    await appendUser(manager, "recent request", 2);
    const windows: number[] = [];
    vi.mocked(compactSession)
      .mockReset()
      .mockImplementation(async (params) => {
        const recorder = readCompactionAccountingRecorder(params.contextEngineRuntimeContext);
        windows.push(expectDefined(recorder?.requestBudget?.contextWindow, "window"));
        return { ok: false, compacted: false, reason: "fixture declines compaction" };
      });
    const prepare = expectDefined(
      fixture.bind({ config: seedConfig(1024) })?.prepareBoundedSeed,
      "seed",
    );
    const ordinary = await prepare({ assertCurrent: () => {} });
    const onRecoveryGuidance = vi.fn();
    const guided = await prepare({
      assertCurrent: () => {},
      availableTools: new Set(["sessions_search", "sessions_history"]),
      onRecoveryGuidance,
    });
    expect(onRecoveryGuidance).toHaveBeenCalledExactlyOnceWith("bounded", 1024);
    expect(guided).toEqual(ordinary);
    expect(windows).toHaveLength(2);
    expect(windows[1]).toBe(windows[0]);
  }));

it("guides only the model on bounded same-topic recovery without losing the summary or recent turn", () =>
  withOpenClawTestState({ label: "history-recovery" }, async (state) => {
    const fixture = await seedFixture(state, "history-recovery");
    const manager = await fixture.open();
    await appendUser(manager, "Sunday dinner", 1);
    const first = await appendUser(manager, "old".repeat(900), 2);
    await appendUser(manager, "recent request", 3);
    await manager.appendCompactionAsync("last good summary", first, 1000);
    const events: unknown[] = [];
    const onRecoveryGuidance = vi.fn();
    const prepare = expectDefined(
      fixture.bind({
        config: seedConfig(1024, false),
        onAgentEvent: (event) => {
          events.push(event.data);
        },
      })?.prepareBoundedSeed,
      "bounded seed",
    );
    const seed = await prepare({
      assertCurrent: () => {},
      availableTools: new Set(["sessions_search", "sessions_history"]),
      onRecoveryGuidance,
    });
    expect(Buffer.byteLength(JSON.stringify(seed))).toBeLessThanOrEqual(1024);
    expect(JSON.stringify(seed)).not.toContain("sessions_search");
    expect(seed).toContainEqual(expect.objectContaining({ summary: "last good summary" }));
    expect(seed).toContainEqual(makeUserMessage("recent request", 3));
    expect(events).toContainEqual({
      phase: "context_bounded",
      message: expect.stringContaining("resend"),
    });
    expect(JSON.stringify(events)).not.toContain("sessions_search");
    expect(onRecoveryGuidance).toHaveBeenCalledExactlyOnceWith("bounded", 1024);
    const guidedEvents = [...events];
    events.length = 0;
    onRecoveryGuidance.mockClear();
    const limited = await prepare({
      assertCurrent: () => {},
      availableTools: new Set(["sessions_search"]),
      onRecoveryGuidance,
    });
    expect(JSON.stringify(limited)).not.toContain("sessions_search");
    expect(onRecoveryGuidance).not.toHaveBeenCalled();
    expect(seed.slice(1)).toEqual(limited.slice(1));
    expect(events).toEqual(guidedEvents);
  }));

it("does not cause compaction when guidance cannot fit beside retained turns", () =>
  withOpenClawTestState({ label: "recovery-no-extra-compaction" }, async (state) => {
    const fixture = await seedFixture(state, "recovery-no-extra-compaction");
    const manager = await fixture.open();
    await appendUser(manager, "old".repeat(1400), 1);
    const recent = await appendUser(manager, "retained detail ".repeat(25), 2);
    await manager.appendCompactionAsync("summary ".repeat(1024), recent, 2048);
    await appendUser(manager, "latest request", 3);
    const events: unknown[] = [];
    const prepare = expectDefined(
      fixture.bind({
        config: seedConfig(1024),
        onAgentEvent: (event) => {
          events.push(event.data);
        },
      })?.prepareBoundedSeed,
      "bounded seed",
    );
    vi.mocked(compactSession).mockReset();
    const ordinary = await prepare({ assertCurrent: () => {} });
    const ordinaryEvents = [...events];
    events.length = 0;
    const guided = await prepare({
      assertCurrent: () => {},
      availableTools: new Set(["sessions_search", "sessions_history"]),
    });
    expect(guided).toEqual(ordinary);
    expect(events).toEqual(ordinaryEvents);
    expect(compactSession).not.toHaveBeenCalled();
  }));

it.each([false, true])("signals recovery for a saved checkpoint only (%s)", (checkpoint) =>
  withOpenClawTestState({ label: "stored-checkpoint-guidance" }, async (state) => {
    const fixture = await seedFixture(state, "stored-checkpoint");
    const manager = await fixture.open();
    const first = await appendUser(manager, "original question", 1);
    if (checkpoint) {
      await manager.appendCompactionAsync("older saved checkpoint", first, 100);
    }
    await appendUser(manager, "recent request", 2);
    const prepare = expectDefined(
      fixture.bind({ config: seedConfig(8192, false) })?.prepareBoundedSeed,
      "seed",
    );
    const onRecoveryGuidance = vi.fn();
    const seed = await prepare({
      assertCurrent: () => {},
      availableTools: new Set(["sessions_search", "sessions_history"]),
      onRecoveryGuidance,
    });
    expect(JSON.stringify(seed)).toContain("recent request");
    if (checkpoint) {
      expect(JSON.stringify(seed)).toContain("older saved checkpoint");
      expect(onRecoveryGuidance).toHaveBeenCalledExactlyOnceWith("checkpoint", 8192);
    } else {
      expect(onRecoveryGuidance).not.toHaveBeenCalled();
    }
  }),
);

it("does not add checkpoint guidance when restored attachment text fills its allowance", () =>
  withOpenClawTestState({ label: "checkpoint-media-guidance" }, async (state) => {
    const fixture = await seedFixture(state, "checkpoint-media");
    const manager = await fixture.open();
    const first = await appendUser(manager, "original question", 1);
    await manager.appendCompactionAsync("older saved checkpoint", first, 100);
    await appendUser(manager, "recent request", 2);
    const prepare = expectDefined(
      fixture.bind({ config: seedConfig(8192, false), contextTokenBudget: 2048 }, undefined, {
        capabilities: {
          prepareContextMedia: async ({ message }) => ({
            text: message.role === "user" ? "x".repeat(7700) : undefined,
            images: [],
          }),
        },
      })?.prepareBoundedSeed,
      "media seed",
    );
    const onRecoveryGuidance = vi.fn();
    const seed = await prepare({
      assertCurrent: () => {},
      availableTools: new Set(["sessions_search", "sessions_history"]),
      onRecoveryGuidance,
    });
    expect(JSON.stringify(seed)).toContain("older saved checkpoint");
    expect(JSON.stringify(seed)).toContain("recent request");
    expect(onRecoveryGuidance).not.toHaveBeenCalled();
  }));

it.each([false, true])("preserves the admitted task only for a refresh seed (%s)", (refresh) =>
  withOpenClawTestState({ label: "native-refresh-seed" }, async (state) => {
    const fixture = await seedFixture(state, "refresh");
    const manager = await fixture.open();
    await manager.appendMessageAsync(makeUserMessage("Earlier history".repeat(600), 1));
    const recorder = fixture.recorder("ORIGINAL_ADMITTED_TASK", 2, "refresh:user");
    const persisted = expectDefined(await recorder.persistApproved(), "persisted original task");
    const stale = assistant("stale persisted tail");
    const current = assistant("authoritative refresh handoff".repeat(600));
    const afterAdmission = await fixture.open();
    await afterAdmission.appendMessageAsync(stale);
    const maybePrepare = fixture.bind({
      config: seedConfig(8192, false),
      userTurnTranscriptRecorder: recorder,
      ...(refresh ? { pluginRuntimeRefreshMessages: [persisted.message, current] } : {}),
    })?.prepareBoundedSeed;
    const prepare = expectDefined(maybePrepare, "fixture has no seed capability");
    const seed = await prepare({ assertCurrent: () => {} });
    expect(JSON.stringify(seed)).toContain("Older history outside that window is omitted");
    expect(
      seed.filter(
        (message) => message.role === "user" && message.content === "ORIGINAL_ADMITTED_TASK",
      ),
    ).toHaveLength(refresh ? 1 : 0);
    if (refresh) {
      expect(seed).toContainEqual(current);
      expect(seed).not.toContainEqual(stale);
      await expect(prepare({ assertCurrent: () => {}, tokenBudget: 1024 })).rejects.toThrow(
        "Active native continuation exceeds the history delivery allowance",
      );
    }
  }),
);

it("keeps a retained image instead of adding advice to a full bounded seed", () =>
  withOpenClawTestState({ label: "bounded-image-guidance" }, async (state) => {
    const fixture = await seedFixture(state, "bounded-image-guidance");
    const manager = await fixture.open();
    await appendUser(manager, "old".repeat(4000), 1);
    await appendUser(manager, "latest photo", 2);
    const image = { type: "image" as const, mimeType: "image/png", data: "restored" };
    const bound = fixture.bind({ config: seedConfig(8500, false) }, undefined, {
      capabilities: { prepareContextMedia: async () => ({ images: [image] }) },
    });
    const prepare = expectDefined(bound?.prepareBoundedSeed, "seed");
    const ordinary = await prepare({ assertCurrent: () => {} });
    const onRecoveryGuidance = vi.fn();
    const guided = await prepare({
      assertCurrent: () => {},
      availableTools: new Set(["sessions_search", "sessions_history"]),
      onRecoveryGuidance,
    });
    expect(guided).toEqual(ordinary);
    expect(guided).toContainEqual(makeUserMessage("latest photo", 2));
    expect(onRecoveryGuidance).not.toHaveBeenCalled();
  }));

it("charges restored assistant images before selecting the bounded seed", () =>
  withOpenClawTestState({ label: "assistant-media-seed" }, async (state) => {
    const fixture = await seedFixture(state, "assistant-media");
    const manager = await fixture.open();
    await manager.appendMessageAsync(assistant("Saved badge"));
    await appendUser(manager, "Recent text", 2);
    const bound = fixture.bind(
      { config: seedConfig("20mb", false), contextTokenBudget: 2048 },
      undefined,
      {
        capabilities: {
          prepareContextMedia: async ({ message }) => ({
            images:
              message.role === "assistant"
                ? [{ type: "image", mimeType: "image/png", data: "prepared-image" }]
                : [],
          }),
        },
      },
    );
    const prepare = expectDefined(bound?.prepareBoundedSeed, "assistant media seed");
    const seed = await prepare({ assertCurrent: () => {} });
    expect(seed.some((message) => message.role === "assistant")).toBe(false);
    expect(JSON.stringify(seed)).toContain("Older history outside that window is omitted");
    expect(JSON.stringify(seed)).toContain("Recent text");
  }));

it("bounds restored image bytes even when their image-token estimates fit", () =>
  withOpenClawTestState({ label: "native-media-byte-seed" }, async (state) => {
    const fixture = await seedFixture(state, "media-bytes");
    const manager = await fixture.open();
    await appendUser(manager, "Earlier image question", 1);
    await appendUser(manager, "Recent text", 2);
    const before = loadTranscriptEventsSync(fixture.target);
    const bound = fixture.bind(
      { config: seedConfig("20mb", false), contextTokenBudget: 100_000 },
      undefined,
      {
        capabilities: {
          prepareContextMedia: async ({ message }) => ({
            images:
              message.role === "user" && message.content === "Earlier image question"
                ? Array.from({ length: 12 }, () => ({
                    type: "image" as const,
                    mimeType: "image/png",
                    data: Buffer.concat([
                      Buffer.from(
                        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
                        "base64",
                      ),
                      Buffer.alloc(75_000),
                    ]).toString("base64"),
                  }))
                : [],
          }),
        },
      },
    );
    const prepare = expectDefined(bound?.prepareBoundedSeed, "media byte seed");
    const seed = await prepare({ assertCurrent: () => {} });
    expect(
      seed.some(
        (message) => message.role === "user" && message.content === "Earlier image question",
      ),
    ).toBe(false);
    expect(JSON.stringify(seed)).toContain("Older history outside that window is omitted");
    expect(JSON.stringify(seed)).toContain("Recent text");
    expect(loadTranscriptEventsSync(fixture.target)).toEqual(before);
  }));

it.each([1, 2])("bounds restored images and reuses their prepared snapshot (%s)", (imageCount) =>
  withOpenClawTestState({ label: "native-media-seed" }, async (state) => {
    const fixture = await seedFixture(state, "media");
    const paths = Array.from({ length: imageCount }, (_, index) =>
      path.join(state.workspaceDir, `image-${index}.png`),
    );
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
      "base64",
    );
    await Promise.all(paths.map((file) => writeFile(file, png)));
    const manager = await fixture.open();
    const imageTurn: PersistedUserTurnMessage = {
      ...makeUserMessage("Stored image question", 1),
      __openclaw: {
        media: paths.map((file) => ({ path: file, contentType: "image/png", kind: "image" })),
      },
    };
    await manager.appendMessageAsync(imageTurn);
    const recent = await appendUser(manager, "Recent text", 2);
    const compact = vi.mocked(compactSession).mockReset();
    compact.mockImplementationOnce(async (_params, persist) => {
      await persistCompaction(manager, persist, () =>
        manager.appendCompactionAsync("Image question summarized", recent, 4000),
      );
      return { ok: true, compacted: true };
    });
    const restore = vi.fn((request: AgentHarnessContextMediaRequest) =>
      prepareHarnessContextMedia({
        ...request,
        workspaceDir: state.workspaceDir,
        modelInput: ["text", "image"],
        workspaceOnly: false,
        assertCurrent: () => {},
      }),
    );
    const media = { capabilities: { prepareContextMedia: restore } };
    const source = new AbortController();
    const bound = fixture.bind(
      {
        contextTokenBudget: 8192,
        config: seedConfig("20mb"),
      },
      source.signal,
      media,
    );
    const prepare = expectDefined(bound?.prepareBoundedSeed, "media seed capability");
    const seed = await prepare({
      assertCurrent: () => {},
      tokenBudget: imageCount === 1 ? 4096 : 2048,
    });
    const imageMessage = seed.find(
      (message) => message.role === "user" && message.content === "Stored image question",
    );
    if (imageCount === 2) {
      expect(imageMessage).toBeUndefined();
      expect(compact).toHaveBeenCalledOnce();
    } else {
      const fittingImage = expectDefined(imageMessage, "Fitting image turn was omitted");
      const calls = restore.mock.calls.length;
      await Promise.all(paths.map((file) => unlink(file)));
      const restoreFromSeed = bound?.prepareContextMedia ?? media.capabilities.prepareContextMedia;
      const prepared = await restoreFromSeed({ message: fittingImage, maxChars: 8192 });
      expect(prepared.images).toHaveLength(1);
      expect(restore).toHaveBeenCalledTimes(calls);
      expect(compact).not.toHaveBeenCalled();
      source.abort(new Error("seed source closed"));
      await expect(restoreFromSeed({ message: fittingImage, maxChars: 8192 })).rejects.toThrow(
        "seed source closed",
      );
      await expect(prepare({ assertCurrent: () => {} })).rejects.toThrow("seed source closed");
      expect(restore).toHaveBeenCalledTimes(calls);
    }
  }),
);

it.each(["throws", "rejects"] as const)(
  "logs omitted history and returns the bounded seed when the context observer %s",
  (failure) =>
    withOpenClawTestState({ label: "native-seed-observer" }, async (state) => {
      const fixture = await seedFixture(state, "observer");
      const manager = await fixture.open();
      await appendUser(manager, "old".repeat(1000), 1);
      await appendUser(manager, "recent request", 2);
      const runId = `seed-observer-${failure}`;
      const published: AgentEventPayload[] = [];
      onTestFinished(
        onAgentRuntimeEvent((event) => {
          if (event.runId === runId) {
            published.push(event);
          }
        }),
      );
      const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
      onTestFinished(() => warn.mockRestore());
      const source = new AbortController();
      const onAgentEvent = vi.fn(() => {
        if (failure === "throws") {
          throw new Error("observer down");
        }
        return Promise.reject(new Error("observer down"));
      });
      const prepare = expectDefined(
        fixture.bind({ config: seedConfig(1024, false), runId, onAgentEvent }, source.signal)
          ?.prepareBoundedSeed,
        "seed capability",
      );
      const seed = await prepare({ assertCurrent: () => {} });
      expect(JSON.stringify(seed)).toContain("Older history outside that window is omitted");
      expect(seed).toContainEqual(makeUserMessage("recent request", 2));
      expect(warn.mock.calls.filter(([line]) => line.startsWith("Older history omitted"))).toEqual([
        [
          `Older history omitted from new runtime thread: sessionId=observer sessionKey=${redactIdentifier(fixture.target.sessionKey)}`,
        ],
      ]);
      expect(onAgentEvent).toHaveBeenCalledOnce();
      expect(onAgentEvent).toHaveBeenCalledWith({
        stream: "compaction",
        data: {
          phase: "context_bounded",
          message: expect.stringContaining("Older history outside that window is omitted"),
        },
      });
      expect(published).toMatchObject([
        {
          runId,
          sessionKey: fixture.target.sessionKey,
          stream: "compaction",
          data: {
            phase: "context_bounded",
            message: expect.stringContaining("Older history outside that window is omitted"),
          },
        },
      ]);
      source.abort(new Error("seed source closed"));
      await expect(prepare({ assertCurrent: () => {} })).rejects.toThrow("seed source closed");
      expect(published).toHaveLength(1);
    }),
);
