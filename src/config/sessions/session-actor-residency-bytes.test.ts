import os from "node:os";
import v8 from "node:v8";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as hostMemory from "../../infra/host-memory.js";
import type { SessionActorStoredState } from "./session-actor-hydration.types.js";
import {
  estimateSessionActorStoredStateBytes,
  resolveSessionActorResidencyBudgetBytes,
} from "./session-actor-residency-bytes.js";
import { createSessionActorResidency } from "./session-actor-residency.worker.js";

const MIB = 1024 * 1024;
const GIB = 1024 ** 3;

function makeActorState(
  sessionKey: string,
  options: {
    labelBytes?: number;
    skillsPromptBytes?: number;
    transcriptRows?: number;
    shareEntryRef?: boolean;
  } = {},
): SessionActorStoredState {
  const entry = {
    sessionId: sessionKey,
    updatedAt: 1,
    ...(options.labelBytes ? { label: "x".repeat(options.labelBytes) } : {}),
    ...(options.skillsPromptBytes
      ? {
          skillsSnapshot: {
            prompt: "s".repeat(options.skillsPromptBytes),
            skills: [],
          },
        }
      : {}),
  };
  const entryJson = JSON.stringify({
    sessionId: entry.sessionId,
    updatedAt: entry.updatedAt,
    ...(entry.label ? { label: entry.label } : {}),
  });
  const entryForRow = options.shareEntryRef === false ? structuredClone(entry) : entry;
  const identities: SessionActorStoredState["transcript"]["identities"] = new Map();
  const active: SessionActorStoredState["transcript"]["active"] = new Map();
  const navigation: SessionActorStoredState["transcript"]["navigation"] = [];
  const rows = options.transcriptRows ?? 0;
  for (let seq = 0; seq < rows; seq++) {
    const eventId = `evt-${sessionKey}-${seq}`;
    identities.set(eventId, {
      session_id: sessionKey,
      event_id: eventId,
      seq,
      parent_id: seq === 0 ? null : `evt-${sessionKey}-${seq - 1}`,
      message_idempotency_key: null,
      event_type: "message",
      created_at: seq,
    });
    active.set(seq, {
      session_id: sessionKey,
      event_seq: seq,
      active_position: seq,
      context_eligible: 1,
      message_position: seq,
    });
    navigation.push({ seq, id: eventId, type: "message", parentId: null });
  }
  return {
    agentId: "main",
    path: "/tmp/agent.sqlite",
    hot: {
      target: {
        database: { kind: "memory", handle: "h", incarnation: "1" },
        sessionKey,
      },
      version: { epoch: "e1", sequence: 1 },
      writeToken: "w1",
      dependencySessionIds: [],
      entry,
      hasBoard: false,
      participants: [],
      members: [],
      hasUnconsumedInputs: false,
      completionKeys: [],
      transcript: {
        watermark: { generation: null, maxSeq: rows > 0 ? rows - 1 : null },
        version: { generation: null, rawSeq: rows > 0 ? rows - 1 : null, updatedAt: 1 },
        anchorsState: "resident",
        anchors: [],
        idempotency: [],
        modelContext: { kind: "resident", entries: [] },
      },
    },
    entryRows: new Map([
      [
        sessionKey,
        {
          entry: entryForRow,
          row: {
            current_session_id: sessionKey,
            entry_json: entryJson,
            session_key: sessionKey,
            updated_at: 1,
          },
        },
      ],
    ]),
    window: undefined,
    hasBoard: false,
    pendingInputs: new Map(),
    completions: new Map(),
    completionsComplete: true,
    transcript: {
      complete: true,
      coldArchive: undefined,
      projection: undefined,
      identities,
      active,
      navigation,
      payloads: new Map(),
      contextMetadata: undefined,
      contextStats: undefined,
    },
  };
}

describe("session actor residency budget and byte estimator", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("scales residency byte budget across host, cgroup, and worker heap limits", () => {
    const totalSpy = vi.spyOn(os, "totalmem");
    const limitSpy = vi.spyOn(hostMemory, "readProcessMemoryLimitBytes");
    const baseHeap = v8.getHeapStatistics();
    const heapSpy = vi.spyOn(v8, "getHeapStatistics");
    const heapStats = (heapSizeLimit: number): v8.HeapInfo => ({
      ...baseHeap,
      heap_size_limit: heapSizeLimit,
    });

    heapSpy.mockReturnValue(heapStats(4 * GIB));
    totalSpy.mockReturnValue(4 * GIB);
    limitSpy.mockReturnValue(0);
    expect(resolveSessionActorResidencyBudgetBytes()).toBe(8 * MIB);

    totalSpy.mockReturnValue(16 * GIB);
    limitSpy.mockReturnValue(0);
    expect(resolveSessionActorResidencyBudgetBytes()).toBe(32 * MIB);

    totalSpy.mockReturnValue(128 * GIB);
    limitSpy.mockReturnValue(0);
    expect(resolveSessionActorResidencyBudgetBytes()).toBe(64 * MIB);

    heapSpy.mockReturnValue(heapStats(512 * MIB));
    totalSpy.mockReturnValue(128 * GIB);
    limitSpy.mockReturnValue(0);
    expect(resolveSessionActorResidencyBudgetBytes()).toBe(32 * MIB);

    heapSpy.mockReturnValue(heapStats(4 * GIB));
    totalSpy.mockReturnValue(128 * GIB);
    limitSpy.mockReturnValue(4 * GIB);
    expect(resolveSessionActorResidencyBudgetBytes()).toBe(8 * MIB);

    totalSpy.mockReturnValue(128 * GIB);
    limitSpy.mockReturnValue(16 * GIB);
    expect(resolveSessionActorResidencyBudgetBytes()).toBe(32 * MIB);
  });

  it("estimates state size monotonically and deduplicates shared entry references", () => {
    const shared = makeActorState("agent:main:shared", {
      skillsPromptBytes: 512 * 1024,
      transcriptRows: 64,
      shareEntryRef: true,
    });
    const cloned = makeActorState("agent:main:cloned", {
      skillsPromptBytes: 512 * 1024,
      transcriptRows: 64,
      shareEntryRef: false,
    });
    const larger = makeActorState("agent:main:larger", {
      skillsPromptBytes: 1024 * 1024,
      transcriptRows: 64,
      shareEntryRef: true,
    });

    const sharedBytes = estimateSessionActorStoredStateBytes(shared);
    const clonedBytes = estimateSessionActorStoredStateBytes(cloned);
    const largerBytes = estimateSessionActorStoredStateBytes(larger);

    expect(sharedBytes).toBeGreaterThan(512 * 1024);
    expect(sharedBytes).toBeLessThan(768 * 1024);
    expect(clonedBytes).toBeGreaterThan(sharedBytes + 400 * 1024);
    expect(largerBytes).toBeGreaterThan(sharedBytes + 500 * 1024);
    shared.hot.entry!.skillsSnapshot!.prompt = "界".repeat(512 * 1024);
    expect(estimateSessionActorStoredStateBytes(shared)).toBeGreaterThanOrEqual(
      sharedBytes + 512 * 1024,
    );
  });

  it("retains 64 concurrent warm sessions under a 32 MiB budget without thrashing", () => {
    const residency = createSessionActorResidency({ maxResidentBytes: 32 * MIB });
    const keys = Array.from({ length: 64 }, (_, index) => `agent:main:warm-${index}`);
    for (const key of keys) {
      residency.remember(
        makeActorState(key, {
          skillsPromptBytes: 128 * 1024,
          transcriptRows: 128,
        }),
      );
    }
    for (const key of keys) {
      expect(residency.get(key)).toBeDefined();
    }
  });

  it("enforces bounded eviction under a tight byte budget while keeping one oversized resident", () => {
    const residency = createSessionActorResidency({ maxResidentBytes: MIB });
    const oversized = makeActorState("agent:main:oversized", {
      skillsPromptBytes: 2 * MIB,
    });
    const first = makeActorState("agent:main:first", { skillsPromptBytes: 600 * 1024 });
    const second = makeActorState("agent:main:second", { skillsPromptBytes: 600 * 1024 });

    residency.remember(oversized);
    residency.remember(first);
    residency.remember(second);

    expect(residency.get("agent:main:oversized")).toBe(oversized);
    expect(residency.get("agent:main:first")).toBeUndefined();
    expect(residency.get("agent:main:second")).toBe(second);
  });

  it("counts payloads beyond the recursive limit and terminates on deep cycles", () => {
    const actor = makeActorState("agent:main:deep-cycle");
    const leaf: Record<string, unknown> = {};
    let root = leaf;
    for (let i = 0; i < 10000; i++) {
      root = { child: root };
    }
    Object.assign(actor.hot.entry!, { metadata: root });
    const empty = estimateSessionActorStoredStateBytes(actor);
    leaf.payload = new Map([["data", new Set([["x".repeat(2 * MIB), new Uint8Array(1024)]])]]);
    const full = estimateSessionActorStoredStateBytes(actor);
    expect(full - empty).toBeGreaterThanOrEqual(2 * MIB + 1024);
    leaf.parent = root;
    expect(estimateSessionActorStoredStateBytes(actor) - full).toBeLessThan(128);
  });

  it("bounds deeply nested metadata without misclassifying small actors as oversized", () => {
    let nested: Record<string, unknown> = { leaf: "ok" };
    for (let depth = 0; depth < 30; depth++) {
      nested = { child: nested };
    }
    const deepA = makeActorState("agent:main:deep-a");
    const deepB = makeActorState("agent:main:deep-b");
    Object.assign(deepA.hot.entry!, { metadata: nested });
    Object.assign(deepB.hot.entry!, { metadata: structuredClone(nested) });

    expect(estimateSessionActorStoredStateBytes(deepA)).toBeLessThan(MIB);

    const residency = createSessionActorResidency({ maxResidentBytes: MIB });
    residency.remember(deepA);
    residency.remember(deepB);
    expect(residency.get("agent:main:deep-a")).toBe(deepA);
    expect(residency.get("agent:main:deep-b")).toBe(deepB);
  });
});
