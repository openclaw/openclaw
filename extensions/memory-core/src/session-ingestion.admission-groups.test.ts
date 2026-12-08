import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  resolveAdmissionPolicy,
  sessionExclusionReasons,
  sessionIngestionSourceFromCorpus,
} from "./session-ingestion.js";

const metadata = vi.hoisted(() => ({ entries: [] as Array<Record<string, unknown>> }));
vi.mock("openclaw/plugin-sdk/memory-core-host-engine-sessions", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("openclaw/plugin-sdk/memory-core-host-engine-sessions")>();
  return {
    ...actual,
    loadMemorySessionMetadataBatchAsync: vi.fn(async () => metadata.entries),
  };
});

function source(sessionId: string) {
  const result = sessionIngestionSourceFromCorpus(
    {
      agentId: "main",
      artifactKind: "active-session",
      sessionFile: path.join(os.tmpdir(), `${sessionId}.jsonl.jsonl`),
      sessionId,
      sessionKey: `agent:main:${sessionId}`,
      sessionKind: "interactive",
    },
    "backfill",
  );
  if (!result) throw new Error(`no source for ${sessionId}`);
  return result;
}

describe("session admission: custom groups", () => {
  it("excludes only sessions whose group matches exactly", async () => {
    metadata.entries = [
      {
        agentId: "main",
        sessionId: "grouped",
        sessionKey: "agent:main:grouped",
        resolution: "live",
        group: "Private",
      },
      {
        agentId: "main",
        sessionId: "other",
        sessionKey: "agent:main:other",
        resolution: "live",
        group: "Private notes",
      },
    ];
    const policy = resolveAdmissionPolicy({
      memoryPolicy: { excludeSessions: { groups: [" Private "] } },
    });
    expect(policy?.groups).toEqual(["Private"]);
    const grouped = source("grouped");
    const other = source("other");

    const reasons = await sessionExclusionReasons([grouped, other], policy, new Set());

    expect(reasons).toEqual(new Map([[grouped, "group:Private"]]));
  });

  it("matches sessionIds before reading metadata, including archived sources", async () => {
    metadata.entries = [];
    const policy = resolveAdmissionPolicy({
      memoryPolicy: { excludeSessions: { sessionIds: ["archived-id", "agent:main:by-key"] } },
    });
    const archived = source("archived-id");
    const byKey = source("by-key");

    const reasons = await sessionExclusionReasons([archived, byKey], policy, new Set());

    expect(reasons).toEqual(
      new Map([
        [archived, "sessionId:archived-id"],
        [byKey, "sessionKey:agent:main:by-key"],
      ]),
    );
  });
});
