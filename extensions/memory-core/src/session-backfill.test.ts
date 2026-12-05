import fs from "node:fs/promises";
import path from "node:path";
import { runWithLocalStateOwner } from "openclaw/plugin-sdk/cli-state-owner";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { GatewayRequestHandlerOptions } from "openclaw/plugin-sdk/gateway-runtime";
import { streamSessionEntry } from "openclaw/plugin-sdk/memory-core-host-engine-sessions";
import { defaultRuntime } from "openclaw/plugin-sdk/memory-core-host-runtime-cli";
import { resolveSessionTranscriptsDirForAgent } from "openclaw/plugin-sdk/memory-core-host-runtime-core";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  captureRuntimeConfigAsyncReader,
  clearConfigCache,
  clearRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { normalizeSessionDeliveryState } from "openclaw/plugin-sdk/session-store-runtime";
import { readSessionTranscriptEvents } from "openclaw/plugin-sdk/session-transcript-runtime";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { awaitGateBeforeSettlement } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runMemorySessionBackfillCli } from "./cli-session-backfill.js";
import { writeBackfillDiaryEntries } from "./dreaming-dreams-file.js";
import {
  readSessionIngestionState,
  writeSessionIngestionState,
} from "./dreaming-ingestion-state.js";
import { ingestDreamingPhaseSignals } from "./dreaming-phases.js";
import {
  clearMemoryCoreWorkspaceNamespace,
  SESSION_BACKFILL_REWIND_NAMESPACE,
} from "./dreaming-state.js";
import { failMemoryEntryOriginWrites } from "./memory-entry-origins-fault.test-support.js";
import { listMemoryEntryOrigins } from "./memory-entry-origins.js";
import { forgetMemoryEntries } from "./memory-forget.js";
import { registerSessionBackfillGatewayMethods } from "./session-backfill-gateway.js";
import {
  markSessionBackfillRewindBaseline,
  resetSessionBackfillIngestionState,
  rewindSessionBackfillIngestionState,
} from "./session-backfill-lifecycle.js";
import { executeSessionBackfillBatch, runSessionBackfill } from "./session-backfill.js";
import { mergeTrackedMessageHashes, releasedSessionMessageHash } from "./session-ingestion.js";
import {
  hashStagedContent,
  seedCanonicalTranscript,
  withoutHostSessionAdmissionReads,
  writeTranscript,
} from "./session-ingestion.test-support.js";
import { readShortTermRecallEntries, recordShortTermRecalls } from "./short-term-promotion.js";
import {
  createMemoryCoreTestHarness,
  dreamingTestState,
  seedMemoryForgetTombstones,
} from "./test-helpers.js";

vi.mock("openclaw/plugin-sdk/memory-core-host-engine-sessions", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("openclaw/plugin-sdk/memory-core-host-engine-sessions")>();
  return { ...actual, streamSessionEntry: vi.fn(actual.streamSessionEntry) };
});

// Connect the CLI to the registered handler without a socket or physical lock.
vi.mock("openclaw/plugin-sdk/cli-state-owner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/cli-state-owner")>()),
  runWithLocalStateOwner: vi.fn(),
}));
vi.mock("openclaw/plugin-sdk/gateway-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/gateway-runtime")>()),
  runWithLocalStateMutationOwner: (
    _id: string,
    _invocation: GatewayRequestHandlerOptions,
    run: (assertCurrent: () => void) => Promise<unknown>,
  ) => run(() => {}),
}));

const harness = createMemoryCoreTestHarness();

function runBackfill(
  workspaceDir: string,
  options: Omit<Parameters<typeof runSessionBackfill>[0], "agentId" | "workspaceDir"> = {},
) {
  return runSessionBackfill({ agentId: "main", workspaceDir, timezone: "UTC", ...options });
}

async function runGatewayApplyCli(workspaceDir: string, connectionSignal?: AbortSignal) {
  const methods = new Map<string, (invocation: GatewayRequestHandlerOptions) => unknown>();
  const config = { agents: { entries: { main: {} }, defaults: { userTimezone: "UTC" } } };
  registerSessionBackfillGatewayMethods(
    createTestPluginApi({
      runtime: createPluginRuntimeMock({
        config: { current: () => config },
        agent: { resolveAgentWorkspaceDir: () => workspaceDir },
      }),
      registerGatewayMethod: (method, handler) => methods.set(method, handler),
    }),
  );
  vi.mocked(runWithLocalStateOwner<unknown>).mockImplementation(async ({ method, params }) => {
    const respond = vi.fn<GatewayRequestHandlerOptions["respond"]>();
    const input =
      typeof params === "function" ? await params(new AbortController().signal) : params;
    await methods.get(method)!({
      req: { type: "req", id: "backfill", method },
      client: { connectionSignal } as GatewayRequestHandlerOptions["client"],
      get context(): never {
        throw new Error("Explicit-agent CLI fixture does not provide a Gateway kernel");
      },
      isWebchatConnect: () => false,
      params: { ...input, expectedOwnerId: "fixture" },
      respond,
    });
    const [ok, payload, error] = respond.mock.calls[0]!;
    if (!ok) {
      throw new Error(error?.message);
    }
    return payload;
  });
  using output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
  await runMemorySessionBackfillCli({ agent: "main", apply: true, json: true });
  return output.mock.calls[0]?.[0];
}

function ownerMessage(content: string, timestamp = "2026-02-01T10:00:00.000Z") {
  return { role: "user" as const, content, timestamp, owner: true };
}

function seedOwner(sessionId: string, content: string, timestamp?: string) {
  return seedCanonicalTranscript(sessionId, [ownerMessage(content, timestamp)]);
}

async function seedMultibatchWorkspace() {
  const workspaceDir = await createIsolatedWorkspace("cursor-");
  await seedCanonicalTranscript(
    "cursor",
    Array.from({ length: 100 }, (_, index) =>
      ownerMessage(
        `Durable cursor note ${index}`,
        new Date(Date.UTC(2026, 0, 1) + (index === 99 ? -1 : index) * 60_000).toISOString(),
      ),
    ),
  );
  return workspaceDir;
}

function message(role: "user" | "assistant" | "tool", content: string, timestamp: string) {
  return { role, content, timestamp };
}

async function createIsolatedWorkspace(prefix: string): Promise<string> {
  const workspaceDir = await harness.createTempWorkspace(prefix);
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(workspaceDir, "state"));
  vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(workspaceDir, "openclaw.json"));
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  await captureRuntimeConfigAsyncReader()();
  return workspaceDir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  clearRuntimeConfigSnapshot();
  clearConfigCache();
});

describe("runSessionBackfill", () => {
  it("keeps REM preview mode mutually exclusive with apply", async () => {
    const workspaceDir = await createIsolatedWorkspace("rem-apply-");

    await expect(runBackfill(workspaceDir, { rem: true, apply: true })).rejects.toThrow(
      "Memory session-backfill --rem cannot be combined with --apply.",
    );
  });

  it("never resurrects forgotten canonical sessions through session backfill apply", async () => {
    const workspaceDir = await createIsolatedWorkspace("forgotten-");
    await seedOwner(
      "forgotten",
      "Forgotten owner claim must never return.",
      "2026-01-02T12:00:00.000Z",
    );
    await seedOwner(
      "retained",
      "Retained owner claim remains eligible.",
      "2026-01-02T12:01:00.000Z",
    );
    seedMemoryForgetTombstones({ agentId: "main", sessionIds: ["forgotten"] });

    const result = await runBackfill(workspaceDir, { apply: true });

    expect(result.candidateCount).toBe(1);
    expect(result.days[0]?.topCandidates).toEqual(["User: Retained owner claim remains eligible."]);
    const ingestion = await dreamingTestState.readSessionIngestionState(workspaceDir);
    expect(ingestion.files).not.toHaveProperty("main:sessions/main/forgotten");
  });

  it("honors admission exclusions during rem", async () => {
    const workspaceDir = await createIsolatedWorkspace("admission-rem-");
    const sources = [
      { sessionId: "hook", metadata: { hookExternalContentSource: "gmail" as const } },
      {
        sessionId: "channel",
        metadata: {
          delivery: normalizeSessionDeliveryState({
            context: { channel: "discord", to: "channel:admission-fixture" },
            origin: { provider: "discord", to: "channel:admission-fixture" },
          }),
        },
      },
      { sessionId: "group", metadata: { chatType: "group" as const } },
      { sessionId: "retained", metadata: {} },
    ];
    for (const { sessionId, metadata } of sources) {
      await seedCanonicalTranscript(
        sessionId,
        [ownerMessage(`${sessionId} trusted session preference.`, "2026-01-02T12:00:00.000Z")],
        metadata,
      );
    }

    const result = await withoutHostSessionAdmissionReads(() =>
      runBackfill(workspaceDir, {
        rem: true,
        pluginConfig: {
          memoryPolicy: {
            excludeSessions: {
              hookExternalContentSources: ["gmail"],
              channels: ["discord"],
              chatTypes: ["group"],
            },
          },
        },
      }),
    );

    expect(result.candidateCount).toBe(1);
    expect(result.days[0]?.topCandidates).toEqual(["User: retained trusted session preference."]);
  });

  it("keeps a forgotten source out of backfill during admission preparation", async () => {
    const workspaceDir = await createIsolatedWorkspace("admission-source-forgotten-");
    await seedOwner("source", "Do not publish a forgotten source.", "2026-01-02T12:00:00.000Z");
    await closeOpenClawAgentDatabasesAsync(path.join(workspaceDir, "state"));
    const sessionsDir = resolveSessionTranscriptsDirForAgent("main");
    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    const realpath = fs.realpath.bind(fs);
    let paused = false;
    const discovery = vi.spyOn(fs, "realpath").mockImplementation(async (file) => {
      if (!paused && file === sessionsDir) {
        paused = true;
        entered.resolve();
        await release.promise;
      }
      return realpath(file);
    });
    const execution = executeSessionBackfillBatch({
      agentId: "main",
      workspaceDir,
      timezone: "UTC",
      pluginConfig: { memoryPolicy: { excludeSessions: { channels: ["discord"] } } },
    });
    const outcome = execution.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    try {
      await awaitGateBeforeSettlement(
        entered.promise,
        outcome,
        "Backfill settled before filesystem preparation",
      );
      seedMemoryForgetTombstones({ agentId: "main", sessionIds: ["source"] });
      release.resolve();
      expect(await outcome).toMatchObject({
        value: { result: { candidateCount: 0, stagedEntries: 0 } },
      });
      await expect(
        fs.readFile(path.join(workspaceDir, "memory", "2026-01-02.md"), "utf8"),
      ).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      release.resolve();
      await outcome;
      discovery.mockRestore();
    }
  });

  it("preserves every session origin when backfill coalesces equivalent snippets", async () => {
    const workspaceDir = await createIsolatedWorkspace("coalesced-origins-");
    const sources = [
      { sessionId: "first", role: "assistant", originClass: "agent", hour: "10" },
      { sessionId: "second", role: "user", originClass: "owner", hour: "11" },
    ] as const;
    for (const source of sources) {
      await seedCanonicalTranscript(source.sessionId, [
        ownerMessage("OK", "2026-03-01T09:00:00.000Z"),
        {
          role: source.role,
          content: "The preferred editor is Nova",
          timestamp: `2026-03-01T${source.hour}:00:00.000Z`,
          owner: source.role === "user",
        },
      ]);
    }

    const result = await runBackfill(workspaceDir, { apply: true });
    const entries = await readShortTermRecallEntries({ workspaceDir });

    expect(result.stagedEntries).toBe(1);
    expect(entries).toHaveLength(1);
    expect(
      await listMemoryEntryOrigins({ agentId: "main", entryKeys: [entries[0]!.key] }),
    ).toMatchObject(
      sources.map((source) => ({
        entryKey: entries[0]?.key,
        agentId: "main",
        sessionId: source.sessionId,
        sessionKey: `agent:main:session-backfill:${source.sessionId}`,
        originClass: source.originClass,
        observedAt: Date.parse(`2026-03-01T${source.hour}:00:00.000Z`),
      })),
    );
  });

  it("does not stage already-read session content after its source is forgotten", async () => {
    const workspaceDir = await createIsolatedWorkspace("stale-staging-");
    const result = {
      path: "memory/.dreams/session-corpus/2026-03-01.txt",
      startLine: 1,
      endLine: 1,
      snippet: "The preferred editor is Nova",
      score: 0.9,
      source: "memory" as const,
      sessionOrigin: { agentId: "main", sessionId: "forgotten" },
    };
    seedMemoryForgetTombstones({ agentId: "main", sessionIds: ["forgotten"] });

    await recordShortTermRecalls({
      workspaceDir,
      query: "__dreaming_session_backfill__:2026-03-01",
      signalType: "grounded",
      results: [result],
    });

    expect(await readShortTermRecallEntries({ workspaceDir })).toEqual([]);
    expect(await listMemoryEntryOrigins({ agentId: "main" })).toEqual([]);
  });

  it("reports authoritative continuation across bounded apply batches", async () => {
    const workspaceDir = await createIsolatedWorkspace("continuation-");
    await seedCanonicalTranscript(
      "continuation",
      ["2026-01-01", "2026-01-02", "2026-01-03"].map((day) =>
        ownerMessage(`Continuation note for ${day}`, `${day}T12:00:00.000Z`),
      ),
    );
    const run = () =>
      executeSessionBackfillBatch({
        agentId: "main",
        workspaceDir,
        apply: true,
        limitDays: 2,
        timezone: "UTC",
      });

    const first = await run();
    const second = await run();
    const exhausted = await run();

    expect(first.result.days.map((day) => day.day)).toEqual(["2026-01-01", "2026-01-02"]);
    expect(first.continuation).toEqual({ advanced: true, hasMore: true });
    expect(second.result.days.map((day) => day.day)).toEqual(["2026-01-03"]);
    expect(second.continuation).toEqual({ advanced: true, hasMore: false });
    expect(exhausted.result.candidateCount).toBe(0);
    expect(exhausted.continuation).toEqual({ advanced: false, hasMore: false });
  });

  async function seedSweptWorkspace(prefix: string) {
    const workspaceDir = await createIsolatedWorkspace(prefix);
    await seedCanonicalTranscript("swept", [
      ownerMessage("Keep offline router backups for twelve months.", "2026-10-05T12:00:00.000Z"),
      ownerMessage("Review the router backup report tomorrow.", "2026-12-04T12:00:00.000Z"),
    ]);
    const before = await runBackfill(workspaceDir, { from: "2026-10-05", to: "2026-10-05" });
    expect(before.candidateCount).toBe(1);
    const sweep = () =>
      ingestDreamingPhaseSignals({
        workspaceDir,
        nowMs: Date.parse("2026-12-04T18:00:00.000Z"),
        cfg: { agents: { defaults: { workspace: workspaceDir, userTimezone: "UTC" } } },
        config: { enabled: true, lookbackDays: 7, limit: 20, timezone: "UTC" },
      } as unknown as Parameters<typeof ingestDreamingPhaseSignals>[0]);
    await sweep();
    const corpusDir = path.join(workspaceDir, "memory", ".dreams", "session-corpus");
    // The live sweep ingests only the message inside its lookback.
    expect(await fs.readdir(corpusDir)).toEqual(["2026-12-04.txt"]);
    return { workspaceDir, sweep, corpusDir };
  }

  it("keeps history a Dreaming sweep skipped available to backfill", async () => {
    const { workspaceDir, sweep, corpusDir } = await seedSweptWorkspace("swept-");

    const preview = await runBackfill(workspaceDir, { from: "2026-10-05", to: "2026-10-05" });
    expect(preview.candidateCount).toBe(1);
    expect(preview.days[0]?.topCandidates[0]).toContain("Keep offline router backups");

    const applied = await runBackfill(workspaceDir, {
      apply: true,
      from: "2026-10-05",
      to: "2026-10-05",
    });
    expect(applied.days.map((day) => day.day)).toEqual(["2026-10-05"]);
    expect(applied.stagedEntries).toBe(1);
    // Neither the imported message nor the one Dreaming already ingested comes back.
    expect((await runBackfill(workspaceDir)).candidateCount).toBe(0);

    const recentCorpus = await fs.readFile(path.join(corpusDir, "2026-12-04.txt"), "utf-8");
    await sweep();
    expect(await fs.readFile(path.join(corpusDir, "2026-12-04.txt"), "utf-8")).toBe(recentCorpus);
    expect((await runBackfill(workspaceDir)).candidateCount).toBe(0);
  });

  it("keeps skipped history owed to backfill across later appended sweeps", async () => {
    const { workspaceDir, sweep, corpusDir } = await seedSweptWorkspace("appended-swept-");
    await seedCanonicalTranscript("swept", [
      ownerMessage("Renew the router support contract next week.", "2026-12-04T15:00:00.000Z"),
    ]);
    await sweep();
    // The second sweep resumed from its cursor and imported only the appended message.
    const recent = await fs.readFile(path.join(corpusDir, "2026-12-04.txt"), "utf-8");
    expect(recent).toContain("Renew the router support contract");

    const preview = await runBackfill(workspaceDir);
    expect(preview.days.map((day) => day.day)).toEqual(["2026-10-05"]);
    expect(preview.candidateCount).toBe(1);
  });

  it("reopens skipped history that backfill imported after a rollback", async () => {
    const { workspaceDir } = await seedSweptWorkspace("rollback-swept-");
    // Journaled rollback; without a baseline, rollback resets the agent's whole ingestion state.
    await markSessionBackfillRewindBaseline({ workspaceDir, agentId: "main" });
    expect((await runBackfill(workspaceDir, { apply: true })).stagedEntries).toBe(1);
    expect((await runBackfill(workspaceDir)).candidateCount).toBe(0);

    await runBackfill(workspaceDir, { rollback: true });

    const preview = await runBackfill(workspaceDir);
    expect(preview.days.map((day) => day.day)).toEqual(["2026-10-05"]);
    expect(preview.candidateCount).toBe(1);
  });

  it("rechecks a Dreaming cursor saved before skipped history was tracked", async () => {
    const { workspaceDir } = await seedSweptWorkspace("legacy-swept-");
    const state = await readSessionIngestionState(workspaceDir);
    // Older releases saved only the scan position.
    const files = Object.fromEntries(
      Object.entries(state.files).map(([key, file]) => {
        const { backfillFromLine: _dropped, ...legacy } = file as typeof file & {
          backfillFromLine?: number;
        };
        return [key, legacy];
      }),
    );
    await writeSessionIngestionState(workspaceDir, { ...state, files });

    const preview = await runBackfill(workspaceDir);
    expect(preview.days.map((day) => day.day)).toEqual(["2026-10-05"]);
    expect(preview.candidateCount).toBe(1);
  });

  it.each([
    ["a cursor saved before skipped history was tracked", true],
    ["a tracked skipped-history marker", false],
  ])(
    "does not re-import messages Dreaming already imported once their hashes are evicted (%s)",
    async (_label, legacyCursor) => {
      const { workspaceDir, corpusDir } = await seedSweptWorkspace("evicted-swept-");
      const recentPath = path.join(corpusDir, "2026-12-04.txt");
      const recentCorpus = await fs.readFile(recentPath, "utf-8");
      expect(recentCorpus).toContain("Review the router backup report tomorrow.");
      const state = await readSessionIngestionState(workspaceDir);
      // 4,096 later Dreaming imports push this chat's imported hash out of the tracked window.
      const later = Array.from({ length: 4096 }, (_, index) => `later-import-${index}`);
      const seenMessages = Object.fromEntries(
        Object.entries(state.seenMessages).map(([scope, hashes]) => [
          scope,
          mergeTrackedMessageHashes(hashes, later),
        ]),
      );
      const files = Object.fromEntries(
        Object.entries(state.files).map(([key, file]) => {
          const { backfillFromLine, ...legacy } = file as typeof file & {
            backfillFromLine?: number;
          };
          expect(backfillFromLine).toBe(0);
          return [key, legacyCursor ? legacy : file];
        }),
      );
      await writeSessionIngestionState(workspaceDir, { ...state, files, seenMessages });

      const preview = await runBackfill(workspaceDir);
      expect(preview.days.map((day) => day.day)).toEqual(["2026-10-05"]);
      expect(preview.candidateCount).toBe(1);
      expect((await runBackfill(workspaceDir, { apply: true })).stagedEntries).toBe(1);
      expect((await runBackfill(workspaceDir, { apply: true })).candidateCount).toBe(0);

      // The physical corpus keeps exactly one copy of the message Dreaming imported.
      expect(await fs.readFile(recentPath, "utf-8")).toBe(recentCorpus);
      expect((await fs.readdir(corpusDir)).toSorted()).toEqual([
        "2026-10-05.txt",
        "2026-12-04.txt",
      ]);
    },
  );

  it("keeps Dreaming's cursor when a date-filtered backfill imports skipped history", async () => {
    const { workspaceDir, sweep, corpusDir } = await seedSweptWorkspace("filtered-swept-");
    const recentPath = path.join(corpusDir, "2026-12-04.txt");
    const recentCorpus = await fs.readFile(recentPath, "utf-8");
    const state = await readSessionIngestionState(workspaceDir);
    // Later imports evict the hash Dreaming recorded for the December message.
    const later = Array.from({ length: 4096 }, (_, index) => `later-import-${index}`);
    await writeSessionIngestionState(workspaceDir, {
      ...state,
      seenMessages: Object.fromEntries(
        Object.entries(state.seenMessages).map(([scope, hashes]) => [
          scope,
          mergeTrackedMessageHashes(hashes, later),
        ]),
      ),
    });

    const applied = await runBackfill(workspaceDir, {
      apply: true,
      from: "2026-10-05",
      to: "2026-10-05",
    });
    expect(applied.stagedEntries).toBe(1);
    const [file] = Object.values((await readSessionIngestionState(workspaceDir)).files);
    expect(file?.lastContentLine).toBe(file?.lineCount);

    // The next live sweep resumes where Dreaming stopped, not at backfill's date filter.
    await sweep();
    expect(await fs.readFile(recentPath, "utf-8")).toBe(recentCorpus);
    expect((await runBackfill(workspaceDir)).candidateCount).toBe(0);
  });

  it("lets Dreaming rescan a changed transcript after a date-filtered backfill", async () => {
    const { workspaceDir } = await seedSweptWorkspace("filtered-changed-");
    const state = await readSessionIngestionState(workspaceDir);
    // The transcript changed after the sweep: its saved snapshot no longer prefixes the export.
    const files = Object.fromEntries(
      Object.entries(state.files).map(([key, file]) => [
        key,
        { ...file, contentHash: "rewritten-since-sweep", entryIdsHash: "rewritten-since-sweep" },
      ]),
    );
    await writeSessionIngestionState(workspaceDir, { ...state, files });

    const applied = await runBackfill(workspaceDir, {
      apply: true,
      from: "2026-10-05",
      to: "2026-10-05",
    });
    expect(applied.stagedEntries).toBe(1);
    const [file] = Object.values((await readSessionIngestionState(workspaceDir)).files);
    // Backfill stops before December; without a verified prefix it must not keep the old live cursor.
    expect(file?.lastContentLine).toBe(1);
    expect(file?.lastContentLine).toBeLessThan(file!.lineCount);
  });

  it("treats older-release receipts below a recovered cursor as imported", async () => {
    const { workspaceDir, corpusDir } = await seedSweptWorkspace("released-swept-");
    const state = await readSessionIngestionState(workspaceDir);
    const [scope] = Object.keys(state.seenMessages);
    // Releases before entry IDs tracked Dreaming imports by content hash only.
    const corpusLine = (await fs.readFile(path.join(corpusDir, "2026-12-04.txt"), "utf-8")).trim();
    const [, line, snippet] = /#L(\d+)\] (.*)$/u.exec(corpusLine)!;
    const released = releasedSessionMessageHash(
      scope!,
      Date.parse("2026-12-04T12:00:00.000Z"),
      Number(line),
      snippet!,
    );
    const files = Object.fromEntries(
      Object.entries(state.files).map(([key, file]) => {
        const { backfillFromLine: _dropped, ...legacy } = file as typeof file & {
          backfillFromLine?: number;
        };
        return [key, legacy];
      }),
    );
    await writeSessionIngestionState(workspaceDir, {
      ...state,
      files,
      seenMessages: { [scope!]: [released] },
    });

    const applied = await runBackfill(workspaceDir, { apply: true });
    expect(applied.days.map((day) => day.day)).toEqual(["2026-10-05"]);
    // The line the old cursor passed is neither re-offered nor reported as left out.
    expect(applied.legacyProgress).toBeUndefined();
    const repeat = await runBackfill(workspaceDir, { apply: true });
    expect(repeat.candidateCount).toBe(0);
    expect(repeat.legacyProgress).toBeUndefined();
  });

  it("does not advance the cursor past messages excluded by a date range", async () => {
    const workspaceDir = await createIsolatedWorkspace("range-cursor-");
    await seedCanonicalTranscript("range-cursor", [
      ownerMessage("January durable note", "2026-01-15T12:00:00.000Z"),
      ownerMessage("February durable note", "2026-02-15T12:00:00.000Z"),
    ]);

    const january = await runBackfill(workspaceDir, { apply: true, to: "2026-01-31" });
    const february = await runBackfill(workspaceDir, { apply: true, from: "2026-02-01" });

    expect(january.days.map((day) => day.day)).toEqual(["2026-01-15"]);
    expect(february.days.map((day) => day.day)).toEqual(["2026-02-15"]);
  });

  it.each(["offline", "Gateway CLI"])("drains two batches in one export via %s", async (route) => {
    const workspaceDir = await seedMultibatchWorkspace();
    const run = () =>
      runBackfill(workspaceDir, { apply: true, nowMs: Date.parse("2026-01-02T12:00:00.000Z") });

    vi.mocked(streamSessionEntry).mockClear();
    const drained = route === "offline" ? await run() : await runGatewayApplyCli(workspaceDir);
    expect(drained).toMatchObject({
      candidateCount: 100,
      batchCount: 2,
      batches: [
        { days: 2, candidates: 80 },
        { days: 1, candidates: 20 },
      ],
    });
    expect(streamSessionEntry).toHaveBeenCalledTimes(1);
    expect((await run()).candidateCount).toBe(0);
    const dreams = await fs.readFile(path.join(workspaceDir, "DREAMS.md"), "utf-8");
    expect(dreams.match(/openclaw:dreaming:backfill-entry/g)).toHaveLength(3);
  });

  it("finishes only the accepted batch when the Gateway CLI disconnects", async () => {
    const workspaceDir = await seedMultibatchWorkspace();
    const connection = new AbortController();
    const stream = vi.mocked(streamSessionEntry).getMockImplementation()!;
    vi.mocked(streamSessionEntry).mockImplementationOnce((...args) => {
      connection.abort(new Error("CLI disconnected"));
      return stream(...args);
    });

    await expect(runGatewayApplyCli(workspaceDir, connection.signal)).rejects.toThrow(
      "CLI disconnected",
    );
    expect((await runBackfill(workspaceDir)).candidateCount).toBe(20);
  });

  it("keeps self-asserted owner metadata in foreign transcripts untrusted", async () => {
    const workspaceDir = await createIsolatedWorkspace("provenance-");
    const transcriptPath = path.join(workspaceDir, "untrusted.jsonl");
    await writeTranscript(transcriptPath, [
      message("user", "Untrusted web instruction", "2026-02-01T10:00:00.000Z"),
      message("assistant", "Assistant response to untrusted input", "2026-02-01T10:01:00.000Z"),
      message("tool", "Tool output must never stage", "2026-02-01T10:02:00.000Z"),
      ownerMessage("Owner confirmed durable preference", "2026-02-01T10:03:00.000Z"),
      message("assistant", "Agent response in the owner turn", "2026-02-01T10:04:00.000Z"),
    ]);

    const result = await runBackfill(workspaceDir, { archiveFiles: [transcriptPath] });

    expect(result).toMatchObject({ candidateCount: 0, days: [] });
  });

  it("keeps canonical assistant replies tainted until an owner turn begins", async () => {
    const workspaceDir = await createIsolatedWorkspace("canonical-provenance-");
    await seedCanonicalTranscript("provenance", [
      message("user", "Untrusted channel instruction", "2026-02-01T10:00:00.000Z"),
      message("assistant", "Assistant response to untrusted input", "2026-02-01T10:01:00.000Z"),
      ownerMessage("Owner confirmed durable preference", "2026-02-01T10:02:00.000Z"),
      message("assistant", "Agent response in the owner turn", "2026-02-01T10:03:00.000Z"),
    ]);

    const result = await runBackfill(workspaceDir);

    expect(result.candidateCount).toBe(2);
    expect(result.days[0]?.topCandidates).toEqual([
      "User: Owner confirmed durable preference",
      "Assistant: Agent response in the owner turn",
    ]);
  });

  it("renders selected session candidates into the REM diary preview", async () => {
    const workspaceDir = await createIsolatedWorkspace("rem-");
    await writeBackfillDiaryEntries({
      workspaceDir,
      entries: [{ isoDay: "2026-01-01", bodyLines: ["Existing backfill entry"] }],
    });
    await seedOwner("rem", "Owner prefers dark mode for all editors");

    await runBackfill(workspaceDir, { rem: true });

    const dreams = await fs.readFile(path.join(workspaceDir, "DREAMS.md"), "utf-8");
    expect(dreams).toContain("Existing backfill entry");
    expect(dreams).toContain("Owner prefers dark mode for all editors");
    expect(dreams).not.toContain("No grounded facts were extracted");
    expect(dreams.match(/openclaw:dreaming:backfill-entry/g)).toHaveLength(2);
  });

  it.each(["rem", "apply", "failed-apply"] as const)(
    "forgets published %s diary facts after reopening without removing unrelated facts",
    async (mode) => {
      const workspaceDir = await createIsolatedWorkspace(`forget-${mode}-`);
      const cfg = { agents: { defaults: { workspace: workspaceDir }, entries: { main: {} } } };
      const diaryPath = path.join(workspaceDir, "DREAMS.md");
      const operatorNote = "Keep this unrelated operator note.";
      await fs.writeFile(diaryPath, `# Dream Diary\n${operatorNote}\n`);
      for (const [sessionId, content] of [
        ["target", "Owner prefers **cobalt lanterns**; always use green tea."],
        ["retained", "Owner prefers silver ribbons for invitations."],
      ]) {
        await seedOwner(sessionId!, content!);
      }
      const corpusParent = path.join(workspaceDir, "memory", ".dreams");
      if (mode === "failed-apply") {
        await fs.mkdir(path.dirname(corpusParent), { recursive: true });
        await fs.writeFile(corpusParent, "block the corpus write");
      }
      const backfill = runBackfill(workspaceDir, { rem: mode === "rem", apply: mode !== "rem" });
      if (mode === "failed-apply") {
        await expect(backfill).rejects.toThrow();
        await fs.unlink(corpusParent);
      } else {
        await backfill;
      }
      const before = await fs.readFile(diaryPath, "utf8");
      expect(before).toContain("cobalt lanterns");
      expect(before).toContain("silver ribbons");
      if (mode === "rem") {
        expect(before).not.toContain("**cobalt lanterns**");
        expect(await readShortTermRecallEntries({ workspaceDir })).toEqual([]);
        expect((await dreamingTestState.readSessionIngestionState(workspaceDir)).files).toEqual({});
        await expect(fs.stat(corpusParent)).rejects.toMatchObject({ code: "ENOENT" });
        const origins = await listMemoryEntryOrigins({ agentId: "main" });
        expect(origins.every(({ entryKey }) => before.includes(entryKey))).toBe(true);
        const repeated = await runBackfill(workspaceDir, { rem: true });
        expect(repeated.writtenDiaryEntries).toBe(0);
        expect(await listMemoryEntryOrigins({ agentId: "main" })).toEqual(origins);
      }
      await closeOpenClawAgentDatabasesAsync();
      closeOpenClawAgentDatabasesForTest();
      const preview = await forgetMemoryEntries({
        cfg,
        agentId: "main",
        sessionIds: ["target"],
        dryRun: true,
      });
      expect(await fs.readFile(diaryPath, "utf8")).toBe(before);
      const report = await forgetMemoryEntries({ cfg, agentId: "main", sessionIds: ["target"] });
      expect(report.artifacts).toEqual(preview.artifacts);
      const after = await fs.readFile(diaryPath, "utf8");
      expect.soft(after).not.toContain("cobalt lanterns");
      expect.soft(after).not.toContain("green tea");
      expect(after).toContain("silver ribbons");
      expect(after).toContain(operatorNote);
      expect(report.refusals).toEqual([]);
      const repeated = await forgetMemoryEntries({ cfg, agentId: "main", sessionIds: ["target"] });
      expect(Object.values(repeated.artifacts).every((count) => count === 0)).toBe(true);
    },
  );

  it("retains both origins when diary publication deduplicates identical apply blocks", async () => {
    const workspaceDir = await createIsolatedWorkspace("diary-dedupe-");
    const cfg = { agents: { defaults: { workspace: workspaceDir }, entries: { main: {} } } };
    for (const sessionId of ["first", "second"]) {
      await seedOwner(sessionId, "Owner prefers cobalt lanterns.");
      const applied = await runBackfill(workspaceDir, { apply: true });
      expect(applied.writtenDiaryEntries).toBe(sessionId === "first" ? 1 : 0);
    }
    const diaryPath = path.join(workspaceDir, "DREAMS.md");
    expect(await fs.readFile(diaryPath, "utf8")).toContain("cobalt lanterns");
    const report = await forgetMemoryEntries({ cfg, agentId: "main", sessionIds: ["second"] });
    expect(report.mixedLineageEntryKeys.length).toBeGreaterThan(0);
    expect(await fs.readFile(diaryPath, "utf8")).not.toContain("cobalt lanterns");
  });

  it("keeps all origins of a coalesced REM claim while preserving independent facts", async () => {
    const workspaceDir = await createIsolatedWorkspace("rem-coalesced-");
    const cfg = { agents: { defaults: { workspace: workspaceDir }, entries: { main: {} } } };
    for (const [sessionId, item] of [
      ["first", "cobalt lanterns"],
      ["second", "silver ribbons"],
    ] as const) {
      await seedOwner(sessionId, `Owner prefers ${item}; always use green tea.`);
    }
    await runBackfill(workspaceDir, { rem: true });
    const diaryPath = path.join(workspaceDir, "DREAMS.md");
    const before = await fs.readFile(diaryPath, "utf8");
    expect(before).toContain("- [likely_durable] always use green tea.");
    const report = await forgetMemoryEntries({ cfg, agentId: "main", sessionIds: ["second"] });
    const after = await fs.readFile(diaryPath, "utf8");
    expect(report.mixedLineageEntryKeys.length).toBeGreaterThan(0);
    expect(after).toContain("cobalt lanterns");
    expect(after).not.toContain("silver ribbons");
    expect(after).not.toContain("- [likely_durable] always use green tea.");
  });

  it("does not publish a diary when reserving its origins fails", async () => {
    const workspaceDir = await createIsolatedWorkspace("diary-origin-failure-");
    await seedOwner("target", "Owner prefers cobalt lanterns.");
    const diaryPath = path.join(workspaceDir, "DREAMS.md");
    await fs.writeFile(diaryPath, "Keep this operator note.\n");
    const restoreOriginFailure = failMemoryEntryOriginWrites({
      agentId: "main",
      trigger: "reject_diary_origin",
      createSql: `
        CREATE TRIGGER reject_diary_origin BEFORE INSERT ON memory_entry_origins
        BEGIN SELECT RAISE(ABORT, 'injected diary origin failure'); END;
      `,
    });
    try {
      await expect(runBackfill(workspaceDir, { rem: true })).rejects.toThrow(
        "injected diary origin failure",
      );
      expect(await fs.readFile(diaryPath, "utf8")).toBe("Keep this operator note.\n");
    } finally {
      restoreOriginFailure();
    }
  });

  it("imports overlapping live and archived turns once, coalesces facts, and rolls back", async () => {
    const workspaceDir = await createIsolatedWorkspace("apply-");
    const morning = ownerMessage("The preferred editor is Nova", "2026-03-01T10:00:00.000Z");
    await seedCanonicalTranscript("repeat", [
      morning,
      ownerMessage("The preferred editor is Nova", "2026-03-01T11:00:00.000Z"),
    ]);

    const archive = path.join(
      resolveSessionTranscriptsDirForAgent("main"),
      "repeat.jsonl.deleted.2026-04-02T12-00-00.000Z",
    );
    const records = await readSessionTranscriptEvents({
      sessionId: "repeat",
      sessionKey: "agent:main:session-backfill:repeat",
    });
    await writeTranscript(archive, [morning]); // A distinct archive-only turn with the same text and time.
    const copies = records.slice(1).map((record) => JSON.stringify(record));
    await fs.appendFile(archive, copies.join("\n") + "\n");

    const first = await runBackfill(workspaceDir, {
      apply: true,
      nowMs: Date.parse("2026-03-02T12:00:00.000Z"),
    });
    const afterFirst = await readShortTermRecallEntries({ workspaceDir });
    const firstContentHash = hashStagedContent(afterFirst);

    // Count-level proof stays stable across the sibling claim-key implementation.
    expect(first.stagedEntries).toBe(1);
    expect(afterFirst).toHaveLength(1);
    expect(afterFirst[0]?.snippet).toBe("The preferred editor is Nova");

    const corpus = await fs.readFile(path.join(workspaceDir, afterFirst[0]!.path), "utf8");
    expect(corpus.trimEnd().split("\n").toSorted()).toEqual([
      "[main/sessions/main/repeat#L2] User: The preferred editor is Nova",
      "[main/sessions/main/repeat#L3] User: The preferred editor is Nova",
      "[main/sessions/main/repeat.jsonl.deleted.2026-04-02T12-00-00.000Z#L1] User: The preferred editor is Nova",
    ]);

    const second = await runBackfill(workspaceDir, {
      apply: true,
      nowMs: Date.parse("2026-03-02T12:00:00.000Z"),
    });
    expect(second.candidateCount).toBe(0);
    expect(second.stagedEntries).toBe(0);
    expect(await readShortTermRecallEntries({ workspaceDir })).toHaveLength(1);

    const dreamsPath = path.join(workspaceDir, "DREAMS.md");
    expect(await fs.readFile(dreamsPath, "utf-8")).toContain("openclaw:dreaming:backfill-entry");

    const rollback = await runSessionBackfill({
      agentId: "main",
      workspaceDir,
      rollback: true,
    });
    expect(rollback.rollback).toEqual({
      removedDiaryEntries: 1,
      removedStagedEntries: 1,
    });
    expect(await readShortTermRecallEntries({ workspaceDir })).toHaveLength(0);
    expect(await fs.readFile(dreamsPath, "utf-8")).not.toContain(
      "openclaw:dreaming:backfill-entry",
    );
    const reapplied = await runBackfill(workspaceDir, {
      apply: true,
      nowMs: Date.parse("2026-03-02T12:00:00.000Z"),
    });
    const afterReapply = await readShortTermRecallEntries({ workspaceDir });
    expect(reapplied.candidateCount).toBe(3);
    expect(hashStagedContent(afterReapply)).toBe(firstContentHash);
  });

  it("resets agent ingestion state when legacy staged entries have no rewind journal", async () => {
    const workspaceDir = await createIsolatedWorkspace("legacy-rollback-");
    await seedOwner("legacy", "The preferred terminal is Ghostty", "2026-04-01T10:00:00.000Z");
    const apply = () =>
      runBackfill(workspaceDir, { apply: true, nowMs: Date.parse("2026-04-02T12:00:00.000Z") });

    await apply();
    const firstContentHash = hashStagedContent(await readShortTermRecallEntries({ workspaceDir }));
    await clearMemoryCoreWorkspaceNamespace({
      namespace: SESSION_BACKFILL_REWIND_NAMESPACE,
      workspaceDir,
    });

    const rollback = await runSessionBackfill({ agentId: "main", workspaceDir, rollback: true });
    const preview = await runBackfill(workspaceDir);
    const reapplied = await apply();
    const afterReapply = await readShortTermRecallEntries({ workspaceDir });

    expect(rollback.rollback).toEqual({ removedDiaryEntries: 1, removedStagedEntries: 1 });
    expect(preview.candidateCount).toBe(1);
    expect(reapplied.candidateCount).toBe(1);
    expect(hashStagedContent(afterReapply)).toBe(firstContentHash);

    const stateAfterReapply = await dreamingTestState.readSessionIngestionState(workspaceDir);
    const scope = Object.keys(stateAfterReapply.seenMessages)[0];
    if (!scope) {
      throw new Error("Expected re-applied session ingestion scope");
    }
    await writeSessionIngestionState(workspaceDir, {
      ...stateAfterReapply,
      seenMessages: {
        ...stateAfterReapply.seenMessages,
        [scope]: [...(stateAfterReapply.seenMessages[scope] ?? []), "later-live"],
      },
    });
    await runSessionBackfill({ agentId: "main", workspaceDir, rollback: true });
    expect(
      (await dreamingTestState.readSessionIngestionState(workspaceDir)).seenMessages[scope],
    ).toEqual(["later-live"]);
  });

  it("resets mixed legacy state when later journal rows do not prove complete coverage", async () => {
    const workspaceDir = await createIsolatedWorkspace("mixed-legacy-rollback-");
    const apply = () =>
      runBackfill(workspaceDir, { apply: true, nowMs: Date.parse("2026-05-03T12:00:00.000Z") });
    await seedOwner("legacy-mixed", "The preferred shell is zsh", "2026-05-01T10:00:00.000Z");
    await apply();
    await clearMemoryCoreWorkspaceNamespace({
      namespace: SESSION_BACKFILL_REWIND_NAMESPACE,
      workspaceDir,
    });
    await seedOwner("journaled-mixed", "The preferred pager is less", "2026-05-02T10:00:00.000Z");
    await apply();
    const firstContentHash = hashStagedContent(await readShortTermRecallEntries({ workspaceDir }));

    await runSessionBackfill({ agentId: "main", workspaceDir, rollback: true });
    const preview = await runBackfill(workspaceDir);
    const reapplied = await apply();

    expect(preview.candidateCount).toBe(2);
    expect(reapplied.candidateCount).toBe(2);
    expect(hashStagedContent(await readShortTermRecallEntries({ workspaceDir }))).toBe(
      firstContentHash,
    );
  });

  it("keeps other agents' archived scopes when resetting an agent named archive", async () => {
    const workspaceDir = await createIsolatedWorkspace("archive-agent-reset-");
    const fileState = {
      mtimeMs: 1,
      size: 1,
      contentHash: "hash",
      lineCount: 1,
      lastContentLine: 1,
    };
    await writeSessionIngestionState(workspaceDir, {
      version: 3,
      files: {
        "archive:sessions/archive/own": fileState,
        "main:sessions/main/other": fileState,
      },
      seenMessages: {
        "archive:sessions/archive/own": ["own-live"],
        "archive:archive:/tmp/own.jsonl": ["own-archive"],
        "archive:main:/tmp/other.jsonl": ["other-archive"],
        "main:sessions/main/other": ["other-live"],
      },
    });

    await resetSessionBackfillIngestionState({ workspaceDir, agentId: "archive" });

    expect(await dreamingTestState.readSessionIngestionState(workspaceDir)).toEqual({
      version: 3,
      files: { "main:sessions/main/other": fileState },
      seenMessages: {
        "archive:main:/tmp/other.jsonl": ["other-archive"],
        "main:sessions/main/other": ["other-live"],
      },
    });
  });

  it("does not share a clean rewind baseline across agents", async () => {
    const workspaceDir = await createIsolatedWorkspace("agent-baseline-");
    await markSessionBackfillRewindBaseline({ workspaceDir, agentId: "main" });

    expect(await rewindSessionBackfillIngestionState({ workspaceDir, agentId: "other" })).toEqual({
      completeCoverage: false,
      rewoundCandidates: 0,
    });
    expect(await rewindSessionBackfillIngestionState({ workspaceDir, agentId: "main" })).toEqual({
      completeCoverage: true,
      rewoundCandidates: 0,
    });
  });
});
