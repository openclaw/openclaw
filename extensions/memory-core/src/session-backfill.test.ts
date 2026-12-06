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
import { readSessionTranscriptEvents } from "openclaw/plugin-sdk/session-transcript-runtime";
import { closeOpenClawAgentDatabasesAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { awaitGateBeforeSettlement } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runMemorySessionBackfillCli } from "./cli-session-backfill.js";
import { getMemorySearchManager } from "./memory/index.js";
import { registerSessionBackfillGatewayMethods } from "./session-backfill-gateway.js";
import { executeSessionBackfillBatch, runSessionBackfill } from "./session-backfill.js";
import { readSessionIngestionState } from "./session-ingestion-state.js";
import { seedCanonicalTranscript, writeTranscript } from "./session-ingestion.test-support.js";
import { createMemoryCoreTestHarness, seedMemoryForgetTombstones } from "./test-helpers.js";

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
    const ingestion = await readSessionIngestionState(workspaceDir);
    expect(ingestion.files).not.toHaveProperty("main:sessions/main/forgotten");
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
    const run = () => runBackfill(workspaceDir, { apply: true });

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
    await expect(fs.stat(path.join(workspaceDir, "DREAMS.md"))).rejects.toMatchObject({
      code: "ENOENT",
    });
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

  it("imports overlapping live and archived turns once and rolls back their corpus rows", async () => {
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
    });
    expect(first.stagedEntries).toBe(3);
    const corpusPath = path.join(workspaceDir, "memory/.session-backfill/2026-03-01.md");
    const corpus = await fs.readFile(corpusPath, "utf8");
    expect(corpus.trimEnd().split("\n").toSorted()).toEqual([
      "[main/sessions/main/repeat#L2] User: The preferred editor is Nova",
      "[main/sessions/main/repeat#L3] User: The preferred editor is Nova",
      "[main/sessions/main/repeat.jsonl.deleted.2026-04-02T12-00-00.000Z#L1] User: The preferred editor is Nova",
    ]);

    const second = await runBackfill(workspaceDir, {
      apply: true,
    });
    expect(second.candidateCount).toBe(0);
    expect(second.stagedEntries).toBe(0);
    const { manager, error } = await getMemorySearchManager({
      agentId: "main",
      purpose: "cli",
      cfg: {
        agents: { entries: { main: { workspace: workspaceDir } } },
        memory: { search: { provider: "none", rememberAcrossConversations: false } },
      },
    });
    if (!manager) {
      throw new Error(error ?? "Memory index unavailable");
    }
    try {
      await manager.sync?.({ reason: "test", force: true });
      await expect(manager.search("preferred editor Nova")).resolves.toEqual([
        expect.objectContaining({
          source: "memory",
          path: "memory/.session-backfill/2026-03-01.md",
          snippet: expect.stringContaining(
            "[main/sessions/main/repeat#L2] User: The preferred editor is Nova",
          ),
        }),
      ]);
      const diaryPath = path.join(workspaceDir, "DREAMS.md");
      const diary = "# Existing diary\n\nKeep this entry.\n";
      await fs.writeFile(diaryPath, diary);
      const rollback = await runSessionBackfill({ agentId: "main", workspaceDir, rollback: true });
      expect(rollback.rollback).toEqual({ removedDiaryEntries: 0, removedStagedEntries: 3 });
      await expect(fs.readFile(diaryPath, "utf8")).resolves.toBe(diary);
      await manager.sync?.({ reason: "test", force: true });
      await expect(manager.search("preferred editor Nova")).resolves.toEqual([]);
    } finally {
      await manager.close?.();
    }
    await expect(fs.stat(corpusPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await runBackfill(workspaceDir, { apply: true })).candidateCount).toBe(3);
    expect(await fs.readFile(corpusPath, "utf8")).toBe(corpus);
  });
});
