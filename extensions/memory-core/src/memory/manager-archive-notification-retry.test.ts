import path from "node:path";
import * as memoryFoundation from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import type { SessionTranscriptCorpusEntry } from "openclaw/plugin-sdk/memory-core-host-engine-sessions";
import { captureRuntimeConfigAsyncReader } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SessionStartupCatchupHarness as Harness,
  cleanupSessionStartupCatchupFixtures,
} from "./manager-sync-ops.startup-catchup.test-support.js";

const warnings = vi.hoisted(() => vi.fn());
vi.mock("openclaw/plugin-sdk/memory-core-host-engine-foundation", async (original) => {
  const actual = await original<typeof memoryFoundation>();
  return {
    ...actual,
    createSubsystemLogger: (name: string) => {
      const logger = actual.createSubsystemLogger(name);
      return name === "memory" ? { ...logger, warn: warnings } : logger;
    },
  };
});

describe("archive notification retry", () => {
  let state: OpenClawTestState;
  let harness: Harness;
  let notify: Parameters<typeof memoryFoundation.onInternalSessionTranscriptUpdate>[0];
  let list: ReturnType<typeof observeArchiveListings>;

  beforeEach(async () => {
    state = await createOpenClawTestState({
      prefix: "archive-notification-",
      layout: "state-only",
    });
    await captureRuntimeConfigAsyncReader()();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    harness = await Harness.create([]);
    const subscribe = vi.spyOn(memoryFoundation, "onInternalSessionTranscriptUpdate");
    list = observeArchiveListings();
    harness.startTranscriptListener();
    notify = subscribe.mock.calls[0]![0];
    warnings.mockClear();
  });
  afterEach(async () => {
    harness.stopTranscriptListener();
    vi.restoreAllMocks();
    await cleanupSessionStartupCatchupFixtures(state);
  });
  async function advance() {
    await harness.waitForSessionSync();
    await vi.advanceTimersByTimeAsync(1000);
    await harness.waitForSessionSync();
  }

  function observeArchiveListings() {
    return vi.spyOn(harness, "listSessionCorpusEntries").mockImplementation(async (targets) =>
      (targets?.archiveFiles ?? []).map((sessionFile) => ({
        agentId: "main",
        sessionId: path.basename(sessionFile),
        sessionFile,
        artifactKind: "archive-artifact",
      })),
    );
  }

  it("bounds per-path attempts and warns once despite steady duplicate and unrelated traffic", async () => {
    const file = path.join(state.stateDir, "busy.jsonl");
    let attempts = 0;
    const lookup = list.getMockImplementation()!;
    list.mockImplementation(async (targets) => {
      if (targets?.archiveFiles?.includes(file)) {
        attempts++;
        if (attempts <= 8) {
          notify({ sessionFile: file });
          notify({ sessionFile: file, agentId: "other", lifecycleRevision: String(attempts) });
          notify({ sessionFile: path.join(state.stateDir, `other-${attempts}.jsonl`) });
        }
        throw new Error("controlled archive saturation");
      }
      return lookup(targets);
    });
    notify({ sessionFile: file });
    await advance();
    notify({ sessionFile: file });
    await advance();
    expect(attempts).toBe(2);
    expect(
      warnings.mock.calls.filter(([message]) =>
        String(message).includes("controlled archive saturation"),
      ),
    ).toHaveLength(1);
    list.mockImplementation(lookup).mockRejectedValueOnce(new Error("new revision busy"));
    notify({ sessionFile: file, lifecycleRevision: "next" });
    await advance();
    expect(harness.getPendingArchiveFiles()).toContain(file);
  });

  it("admits healthy archives after 1024 paths exhaust retries and evicts only the oldest tombstone", async () => {
    const files = Array.from({ length: 1024 }, (_, i) =>
      path.join(state.stateDir, `outage-${i}.jsonl`),
    );
    const lookup = list.getMockImplementation()!;
    const outage = new Error("archive worker unavailable");
    list.mockRejectedValue(outage);
    for (const sessionFile of files) {
      notify({ sessionFile });
    }
    await advance();
    expect(list).toHaveBeenCalledTimes(8);
    expect(warnings).toHaveBeenCalledTimes(files.length);

    list.mockClear().mockImplementation(lookup);
    const healthy = path.join(state.stateDir, "healthy.jsonl");
    notify({ sessionFile: files[0]! });
    notify({ sessionFile: healthy });
    await harness.waitForSessionSync();
    expect(list.mock.calls.map(([targets]) => targets?.archiveFiles)).toEqual([[healthy]]);
    expect(harness.getPendingArchiveFiles()).toContain(healthy);

    list.mockRejectedValueOnce(outage).mockRejectedValueOnce(outage);
    notify({ sessionFile: path.join(state.stateDir, "one-more-failure.jsonl") });
    await advance();
    list.mockClear();
    notify({ sessionFile: files[1]! });
    notify({ sessionFile: files[0]! });
    await harness.waitForSessionSync();
    expect(list.mock.calls.map(([targets]) => targets?.archiveFiles)).toEqual([[files[0]]]);
  });

  it("gives a write-once archive arriving during a failed listing its own retry", async () => {
    const held = Promise.withResolvers<SessionTranscriptCorpusEntry[]>();
    const first = path.join(state.stateDir, "first.jsonl");
    const late = path.join(state.stateDir, "late.jsonl.deleted.2026-08-01T11-00-00.000Z");
    list.mockReturnValueOnce(held.promise).mockRejectedValueOnce(new Error("busy again"));
    notify({ sessionFile: first });
    await Promise.resolve();
    notify({ sessionFile: late });
    held.reject(new Error("busy"));
    await advance();
    expect(
      list.mock.calls.filter(([targets]) => targets?.archiveFiles?.includes(late)),
    ).toHaveLength(2);
    expect(harness.getPendingArchiveFiles()).toEqual([late]);
  });

  it("flushes queued batches before retrying a failed full head slice", async () => {
    const held = Promise.withResolvers<SessionTranscriptCorpusEntry[]>();
    const files = Array.from({ length: 513 }, (_, i) =>
      path.join(state.stateDir, `queued-${i}.jsonl`),
    );
    list.mockReturnValueOnce(held.promise);
    for (const file of files) {
      notify({ sessionFile: file });
    }
    await Promise.resolve();
    held.reject(new Error("head busy"));
    await advance();
    expect(list.mock.calls[1]?.[0]?.archiveFiles).toEqual(files.slice(256, 512));
    expect(new Set(harness.getPendingArchiveFiles())).toEqual(new Set(files));
  });
});
