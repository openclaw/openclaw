import fs from "node:fs/promises";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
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
  clearRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { normalizeSessionDeliveryState } from "openclaw/plugin-sdk/session-store-runtime";
import { closeOpenClawAgentDatabasesAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { awaitGateBeforeSettlement } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runMemorySessionBackfillCli } from "./cli-session-backfill.js";
import {
  readMemoryCoreWorkspaceEntries,
  writeMemoryCoreWorkspaceEntry,
  writeMemoryCoreWorkspaceEntries,
  SESSION_BACKFILL_REWIND_NAMESPACE,
} from "./memory-core-state.js";
import { withMemoryWorkspaceLock } from "./memory-workspace-lock.js";
import { registerSessionBackfillGatewayMethods } from "./session-backfill-gateway.js";
import * as ingestionState from "./session-backfill-state.js";
import { executeSessionBackfillBatch, runSessionBackfill } from "./session-backfill.js";
import { releasedSessionMessageHash } from "./session-ingestion.js";
import {
  seedCanonicalTranscript,
  withoutHostSessionAdmissionReads,
  writeTranscript,
} from "./session-ingestion.test-support.js";
import { createMemoryCoreTestHarness, seedMemoryForgetTombstones } from "./test-helpers.js";

vi.mock("openclaw/plugin-sdk/memory-core-host-engine-sessions", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("openclaw/plugin-sdk/memory-core-host-engine-sessions")>();
  return { ...actual, streamSessionEntry: vi.fn(actual.streamSessionEntry) };
});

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

function gatewayBackfill(workspaceDir: string, connectionSignal?: AbortSignal) {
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
  return async (method: string, input: Record<string, unknown>) => {
    const respond = vi.fn<GatewayRequestHandlerOptions["respond"]>();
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
  };
}

async function runGatewayApplyCli(workspaceDir: string, connectionSignal?: AbortSignal) {
  const call = gatewayBackfill(workspaceDir, connectionSignal);
  vi.mocked(runWithLocalStateOwner<unknown>).mockImplementation(async ({ method, params }) => {
    const input =
      typeof params === "function"
        ? await params(new AbortController().signal, async () => {
            throw new Error("Unexpected nested owner request in backfill fixture");
          })
        : params;
    return call(method, input);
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
  await captureRuntimeConfigAsyncReader()();
  return workspaceDir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  clearRuntimeConfigSnapshot();
});

it("settles both checkpoint writes before a failed backfill releases the workspace", async () => {
  const memoryState = await import("./memory-core-state.js");
  const workspace = "isolated-backfill-checkpoint";
  const release = createDeferred<void>();
  const failure = new Error("File checkpoint failed");
  using writes = vi
    .spyOn(memoryState, "writeMemoryCoreWorkspaceEntries")
    .mockImplementation(({ namespace }) =>
      namespace === memoryState.SESSION_BACKFILL_FILES_NAMESPACE
        ? Promise.reject(failure)
        : release.promise,
    );
  const settled = vi.fn();
  const checkpoint = withMemoryWorkspaceLock(workspace, () =>
    ingestionState.writeSessionIngestionState(workspace, {
      version: 3,
      files: {},
      seenMessages: {},
    }),
  ).then(settled, settled);
  const entered = vi.fn(async () => {});
  const next = withMemoryWorkspaceLock(workspace, entered);
  try {
    await nextTurn();
    expect(writes).toHaveBeenCalledWith(
      expect.objectContaining({ namespace: memoryState.SESSION_BACKFILL_SEEN_NAMESPACE }),
    );
    expect(settled).not.toHaveBeenCalled();
    expect(entered).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    await Promise.all([checkpoint, next]);
  }
  expect(settled).toHaveBeenCalledExactlyOnceWith(failure);
  expect(entered).toHaveBeenCalledOnce();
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
    const ingestion = await ingestionState.readSessionIngestionState(workspaceDir);
    expect(ingestion.files).not.toHaveProperty("main:sessions/main/forgotten");
  });

  it("honors admission exclusions during import", async () => {
    const workspaceDir = await createIsolatedWorkspace("admission-import-");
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
        apply: true,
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

  it("distinguishes old nightly hashes from ambiguous manual staging receipts", async () => {
    const workspaceDir = await createIsolatedWorkspace("legacy-nightly-");
    const content = "My weekly meeting is Thursday.";
    await seedOwner("staged", content);
    const scope = "main:staged";
    const stateKey = "main:sessions/main/staged";
    const snippet = `User: ${content}`;
    const hash = releasedSessionMessageHash(
      scope,
      Date.parse("2026-02-01T10:00:00.000Z"),
      2,
      snippet,
    );
    await ingestionState.writeSessionIngestionState(workspaceDir, {
      version: 3,
      files: {},
      seenMessages: { [scope]: [hash] },
    });
    const dir = path.join(workspaceDir, "memory/.dreams/session-corpus");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, "2026-02-01.txt"),
      `[main/sessions/main/staged#L2] ${snippet}\n`,
    );
    expect((await runBackfill(workspaceDir)).candidateCount).toBe(1);
    await writeMemoryCoreWorkspaceEntry({
      workspaceDir,
      namespace: SESSION_BACKFILL_REWIND_NAMESPACE,
      key: "manual",
      value: { version: 1, candidates: [{ scope, stateKey, hash, contentIndex: 0 }] },
    });
    expect(await runBackfill(workspaceDir)).toMatchObject({
      candidateCount: 0,
      legacyProgress: [{ count: 1 }],
    });
    await fs.unlink(path.join(dir, "2026-02-01.txt"));
    expect((await runBackfill(workspaceDir)).candidateCount).toBe(1);
    expect((await runBackfill(workspaceDir, { apply: true })).stagedEntries).toBe(1);
    expect((await runBackfill(workspaceDir)).candidateCount).toBe(0);
  });

  it.each(["manual", "nightly"])(
    "recovers %s staging without repeating imports or readmitting forgotten sources",
    async (source) => {
      const workspaceDir = await createIsolatedWorkspace("staged-only-");
      await seedOwner("staged", "My weekly meeting is Thursday.");
      await seedOwner("forgotten", "This note should stay forgotten.");
      const file = path.join(workspaceDir, "memory/session-backfill/main/2026-02-01.md");
      expect((await runBackfill(workspaceDir, { apply: true })).stagedEntries).toBe(2);
      const state = await ingestionState.readSessionIngestionState(workspaceDir);
      for (const cursor of Object.values(state.files)) {
        delete cursor.markdown;
      }
      await ingestionState.writeSessionIngestionState(workspaceDir, state);
      const store = { workspaceDir, namespace: SESSION_BACKFILL_REWIND_NAMESPACE };
      if (source === "nightly") {
        await writeMemoryCoreWorkspaceEntries({ ...store, entries: [] });
      }
      const entries = await readMemoryCoreWorkspaceEntries<{
        agentId?: string;
        version: 1;
        applied: true;
        candidates: unknown[];
      }>(store);
      for (const { key, value } of entries) {
        delete value.agentId;
        await writeMemoryCoreWorkspaceEntry({ ...store, key, value });
      }
      await fs.unlink(file);
      seedMemoryForgetTombstones({ agentId: "main", sessionIds: ["forgotten"] });
      expect((await runBackfill(workspaceDir)).candidateCount).toBe(1);
      expect(
        (await runBackfill(workspaceDir, { rollback: true })).rollback?.removedStagedEntries,
      ).toBe(0);
      expect((await runBackfill(workspaceDir, { apply: true })).stagedEntries).toBe(1);
      expect(await fs.readFile(file, "utf8")).toContain("My weekly meeting is Thursday.");
      expect(await fs.readFile(file, "utf8")).not.toContain("This note should stay forgotten.");
      expect((await runBackfill(workspaceDir, { apply: true })).candidateCount).toBe(0);
      expect(
        (await runBackfill(workspaceDir, { rollback: true })).rollback?.removedStagedEntries,
      ).toBe(1);
      expect((await runBackfill(workspaceDir)).candidateCount).toBe(1);
    },
  );

  it("reports unavailable transcripts instead of completing the import and allows retry", async () => {
    const workspaceDir = await createIsolatedWorkspace("unavailable-");
    await seedOwner("retry", "My meeting preference is Tuesday.");
    vi.mocked(streamSessionEntry).mockResolvedValueOnce(null);
    await expect(runBackfill(workspaceDir, { apply: true })).rejects.toThrow(/transcript.*retry/i);
    expect((await runBackfill(workspaceDir, { apply: true })).stagedEntries).toBe(1);
    expect((await runBackfill(workspaceDir)).candidateCount).toBe(0);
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

  it("keeps the released CLI preview JSON at the Gateway boundary", async () => {
    const workspaceDir = await createIsolatedWorkspace("released-preview-");
    await seedOwner("preview", "My weekly meeting is Thursday.");
    const call = gatewayBackfill(workspaceDir);
    expect(
      await call("memory.sessionBackfill.preview.owner", { agentId: "main", cliResult: true }),
    ).toMatchObject({
      execution: {
        result: { candidateCount: 1, rem: false, writtenDiaryEntries: 0, replacedDiaryEntries: 0 },
      },
    });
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
    const imported = await fs.readFile(
      path.join(workspaceDir, "memory/session-backfill/main/2026-01-01.md"),
      "utf8",
    );
    expect(imported.match(/Durable cursor note/g)).toHaveLength(99);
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

  it("restores an existing empty file and removes only the file created by the import", async () => {
    const workspaceDir = await createIsolatedWorkspace("empty-file-");
    await seedCanonicalTranscript("empty-file", [
      ownerMessage("I have a morning meeting.", "2026-02-01T10:00:00.000Z"),
      ownerMessage("I have an evening meeting.", "2026-02-02T19:00:00.000Z"),
    ]);
    const dir = path.join(workspaceDir, "memory/session-backfill/main");
    const existing = path.join(dir, "2026-02-01.md");
    const created = path.join(dir, "2026-02-02.md");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(existing, "");
    await fs.chmod(existing, 0o640);
    const mode = (await fs.stat(existing)).mode;
    expect((await runBackfill(workspaceDir, { apply: true })).stagedEntries).toBe(2);
    expect(
      (await runBackfill(workspaceDir, { rollback: true })).rollback?.removedStagedEntries,
    ).toBe(2);
    expect(await fs.readFile(existing, "utf8")).toBe("");
    expect((await fs.stat(existing)).mode).toBe(mode);
    await expect(fs.stat(created)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([false, true])(
    "rewinds a later archive copy after selective rollback (incremental: %s)",
    async (incremental) => {
      const workspaceDir = await createIsolatedWorkspace("copy-rewind-");
      await seedCanonicalTranscript("copied", []);
      const dir = resolveSessionTranscriptsDirForAgent("main");
      const original = path.join(dir, "copied.jsonl.reset.2026-02-02T12-00-00.000Z");
      const copy = path.join(dir, "copied.jsonl.deleted.2026-02-02T12-00-00.000Z");
      const messages = [
        ownerMessage("Meet on Tuesday."),
        ownerMessage("Restore the second excerpt."),
      ];
      await writeTranscript(original, messages);
      const apply = () => runBackfill(workspaceDir, { apply: true });
      expect((await apply()).stagedEntries).toBe(2);
      if (incremental) {
        await writeTranscript(copy, messages.slice(0, 1));
        expect((await apply()).stagedEntries).toBe(0);
      }
      await fs.copyFile(original, copy);
      expect((await apply()).stagedEntries).toBe(0);
      const file = path.join(workspaceDir, "memory/session-backfill/main/2026-02-01.md");
      await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("Tuesday", "Thursday"));
      await fs.unlink(original);
      expect(
        (await runBackfill(workspaceDir, { rollback: true })).rollback?.removedStagedEntries,
      ).toBe(1);
      expect((await apply()).days[0]?.topCandidates).toEqual(["User: Restore the second excerpt."]);
      expect(await fs.readFile(file, "utf8")).toContain("Meet on Thursday.");
    },
  );

  it("recovers pending excerpts after a correction, source reorder and timezone change", async () => {
    const workspaceDir = await createIsolatedWorkspace("publication-recovery-");
    await seedCanonicalTranscript("partial", [
      ownerMessage("Unchanged midnight excerpt.", "2026-02-01T00:30:00.000Z"),
      ownerMessage("Meet on Tuesday."),
    ]);
    const archive = path.join(
      resolveSessionTranscriptsDirForAgent("main"),
      "partial.jsonl.reset.2026-02-02T12-00-00.000Z",
    );
    await writeTranscript(archive, [ownerMessage("Archived meeting on Tuesday.")]);
    const file = path.join(workspaceDir, "memory/session-backfill/main/2026-02-01.md");
    const workspaceState = await import("./memory-core-state.js");
    const write = workspaceState.writeMemoryCoreWorkspaceEntry;
    using failure = vi
      .spyOn(workspaceState, "writeMemoryCoreWorkspaceEntry")
      .mockImplementation(async (params) => {
        if (
          params.namespace === SESSION_BACKFILL_REWIND_NAMESPACE &&
          typeof params.value === "object" &&
          params.value &&
          "applied" in params.value
        ) {
          throw new Error("Interrupted applied receipt");
        }
        await write(params);
      });
    await expect(runBackfill(workspaceDir, { apply: true })).rejects.toThrow(
      "Interrupted applied receipt",
    );
    failure.mockRestore();
    // The same archived entry now sorts ahead of the copy that supplied the published citation.
    await fs.copyFile(archive, archive.replace(".reset.", ".deleted."));
    const original = await fs.readFile(file, "utf8");
    expect(original).toContain(path.basename(archive));
    const corrected = original.replaceAll("Tuesday", "Thursday");
    await fs.writeFile(file, corrected);
    const retry = await runBackfill(workspaceDir, { apply: true, timezone: "America/Los_Angeles" });
    expect(retry.stagedEntries).toBe(0);
    expect(await fs.readFile(file, "utf8")).toBe(corrected);
    expect((await runBackfill(workspaceDir)).candidateCount).toBe(0);
    expect(
      (await runBackfill(workspaceDir, { rollback: true })).rollback?.removedStagedEntries,
    ).toBe(1);
    expect(await fs.readFile(file, "utf8")).toBe(corrected.split("\n\n").slice(1).join("\n\n"));
    expect((await runBackfill(workspaceDir)).days[0]?.topCandidates).toEqual([
      "User: Unchanged midnight excerpt.",
    ]);
  });

  it.each([null, "", "A handwritten note.\r\n"])(
    "settles an interrupted rollback over %j without replaying retained edits",
    async (original) => {
      const workspaceDir = await createIsolatedWorkspace("rollback-recovery-");
      await seedCanonicalTranscript("partial", [
        ownerMessage("Restore this removed entry.", "2026-02-01T10:00:00.000Z"),
        ownerMessage("Restore another removed entry.", "2026-02-02T09:00:00.000Z"),
        ownerMessage("Meet on Tuesday.", "2026-02-02T10:00:00.000Z"),
      ]);
      const dir = path.join(workspaceDir, "memory/session-backfill/main");
      const first = path.join(dir, "2026-02-01.md");
      const corrected = path.join(dir, "2026-02-02.md");
      if (original !== null) {
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(first, original);
      }
      await runBackfill(workspaceDir, { apply: true });
      const edited = (await fs.readFile(corrected, "utf8")).replace("Tuesday", "Thursday");
      await fs.writeFile(corrected, edited);
      using checkpoint = vi
        .spyOn(ingestionState, "writeSessionIngestionState")
        .mockRejectedValueOnce(new Error("Interrupted after publication"));
      await expect(runBackfill(workspaceDir, { rollback: true })).rejects.toThrow(
        "Interrupted after publication",
      );
      const kept = await fs.readFile(corrected, "utf8");
      expect(kept).toContain("Meet on Thursday.");
      expect(kept).not.toContain("Restore another removed entry.");
      expect(checkpoint).toHaveBeenCalledOnce();
      expect(
        (await runBackfill(workspaceDir, { rollback: true })).rollback?.removedStagedEntries,
      ).toBe(0);
      expect((await runBackfill(workspaceDir)).candidateCount).toBe(2);
      expect((await runBackfill(workspaceDir, { apply: true })).stagedEntries).toBe(2);
      expect(await fs.readFile(first, "utf8")).toContain("Restore this removed entry.");
      const replayed = await fs.readFile(corrected, "utf8");
      expect(replayed.endsWith(kept)).toBe(true);
      expect(replayed).not.toContain("Tuesday");
      expect(
        (await runBackfill(workspaceDir, { rollback: true })).rollback?.removedStagedEntries,
      ).toBe(2);
      expect(await fs.readFile(corrected, "utf8")).toBe(kept);
      if (original === null) {
        await expect(fs.stat(first)).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        expect(await fs.readFile(first, "utf8")).toBe(original);
      }
    },
  );

  it("does not spend the rollback receipt on a fenced copy before the original", async () => {
    const workspaceDir = await createIsolatedWorkspace("fenced-copy-");
    await seedOwner("copied", "I have a morning meeting.");
    const file = path.join(workspaceDir, "memory/session-backfill/main/2026-02-01.md");
    await runBackfill(workspaceDir, { apply: true });
    const original = await fs.readFile(file, "utf8");
    const example = "```md\n" + original + "```\n\n";
    await fs.writeFile(file, example + original);
    expect(
      (await runBackfill(workspaceDir, { rollback: true })).rollback?.removedStagedEntries,
    ).toBe(1);
    expect(await fs.readFile(file, "utf8")).toBe(example);
    expect((await runBackfill(workspaceDir)).candidateCount).toBe(0);
  });

  it("rolls back only unchanged imported excerpts and rewinds only the importing agent", async () => {
    const workspaceDir = await createIsolatedWorkspace("manual-import-");
    await seedCanonicalTranscript("manual-import", [
      ownerMessage("Remove the first imported excerpt."),
      ownerMessage("Meet on Tuesday."),
      ownerMessage("Keep this excerpt with an added paragraph."),
      ownerMessage("Keep the unindented continuation."),
      ownerMessage("Keep the fenced example."),
      ownerMessage("Keep the quoted example."),
      ownerMessage("Keep the inline correction."),
      ownerMessage("Original without marker."),
      ownerMessage("Remove this imported excerpt."),
    ]);
    const file = path.join(workspaceDir, "memory/session-backfill/main/2026-02-01.md");
    await fs.mkdir(path.dirname(file), { recursive: true });
    const authored = "My handwritten note.\r\nNo final newline";
    await fs.writeFile(file, authored);
    expect((await runBackfill(workspaceDir)).candidateCount).toBe(9);
    expect(await fs.readFile(file, "utf8")).toBe(authored);
    expect((await runBackfill(workspaceDir, { apply: true })).stagedEntries).toBe(9);
    const output = await fs.readFile(file, "utf8");
    expect(output).toContain("Remove this imported excerpt.");
    expect(output.endsWith("\n\n" + authored)).toBe(true);
    expect((await runBackfill(workspaceDir, { apply: true })).candidateCount).toBe(0);
    expect(await fs.readFile(file, "utf8")).toBe(output);
    await runSessionBackfill({ workspaceDir, agentId: "other", rollback: true });
    expect(await fs.readFile(file, "utf8")).toBe(output);
    await fs.writeFile(
      file,
      output
        .replace("Meet on Tuesday.", "Meet on Thursday.")
        .replace(/^.*Keep the quoted example\..*$/mu, "> $&\n>   Quoted continuation.")
        .replace(/^.*Original without marker\..*$/mu, "- Corrected without marker.")
        .replace(/^.*Keep the inline correction\..*$/mu, "$& Extra clarification.")
        .replace(/^.*Keep the fenced example\..*$/mu, "```md\n$&\n```")
        .replace(/Remove this imported excerpt\.[^\n]*/u, "$&\n<div>Keep this note.</div>")
        .replace(/Keep the unindented continuation\.[^\n]*/u, "$&\nMore context.")
        .replace(
          /Keep this excerpt with an added paragraph\.[^\n]*/u,
          "$&\n  My continuation.\n\n  A second paragraph.",
        ),
    );
    expect(
      (await runBackfill(workspaceDir, { rollback: true })).rollback?.removedStagedEntries,
    ).toBe(2);
    const kept = await fs.readFile(file, "utf8");
    expect(kept).toContain("Meet on Thursday.");
    expect(kept).toContain("Extra clarification.");
    expect(kept).toMatch(/> - [^\n]*Keep the quoted example\.[^\n]*\n> {3}Quoted continuation\./u);
    expect(kept).toContain("Corrected without marker.");
    expect(kept).not.toContain("Remove the first imported excerpt.");
    expect(kept).toMatch(/```md\n[^\n]*Keep the fenced example\.[^\n]*\n```/u);
    expect(kept).toContain("Keep the unindented continuation.");
    expect(kept).toContain("More context.");
    expect(kept).toContain("Keep this excerpt with an added paragraph.");
    expect(kept).toContain("  My continuation.\n\n  A second paragraph.");
    expect(kept.endsWith(authored)).toBe(true);
    expect(kept).not.toContain("Remove this imported excerpt.");
    expect(kept).toContain("<div>Keep this note.</div>");
    expect(
      (await runBackfill(workspaceDir, { rollback: true })).rollback?.removedStagedEntries,
    ).toBe(0);
    const preview = await runBackfill(workspaceDir);
    expect(preview.candidateCount).toBe(2);
    expect(preview.days[0]?.topCandidates).toEqual([
      "User: Remove the first imported excerpt.",
      "User: Remove this imported excerpt.",
    ]);
    expect((await runBackfill(workspaceDir, { apply: true })).stagedEntries).toBe(2);
    const reapplied = await fs.readFile(file, "utf8");
    expect(reapplied.endsWith(kept)).toBe(true);
    expect(reapplied).not.toContain("Meet on Tuesday.");
    expect(reapplied).not.toContain("Original without marker.");
    expect((await runBackfill(workspaceDir)).candidateCount).toBe(0);
    expect(
      (await runBackfill(workspaceDir, { rollback: true })).rollback?.removedStagedEntries,
    ).toBe(2);
    expect(await fs.readFile(file, "utf8")).toBe(kept);
    await expect(fs.stat(path.join(workspaceDir, "DREAMS.md"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});
