import { upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { openOpenClawAgentDatabase } from "openclaw/plugin-sdk/sqlite-runtime";
import { describe, expect, it } from "vitest";
import { memoryForgetHarness, memoryIndexFixture } from "./memory-forget.suite.test-support.js";

describe("memory forget index scope", () => {
  const h = memoryForgetHarness();

  const chunkIds = () =>
    (
      openOpenClawAgentDatabase({ agentId: "main" })
        .db.prepare("SELECT id FROM memory_index_chunks ORDER BY id")
        .all() as Array<{ id: string }>
    ).map((row) => row.id);

  async function seedIndex(params: {
    bystanderKey?: string;
    bystanderOrigin?: string;
    bystanderKind?: string;
    targetKind?: string;
  }) {
    await h.seedSession("target");
    await upsertSessionEntry({
      agentId: "main",
      sessionKey: params.bystanderKey ?? "agent:main:bystander",
      entry: { sessionId: "bystander", updatedAt: 1_000 },
    });
    const index = memoryIndexFixture(openOpenClawAgentDatabase({ agentId: "main" }).db);
    index.chunk("target-chunk", "sessions/main/target.jsonl");
    index.provenance("target-chunk", "agent", params.targetKind);
    index.chunk("bystander-chunk", "sessions/main/bystander.jsonl");
    index.provenance("bystander-chunk", params.bystanderOrigin, params.bystanderKind);
  }

  it.each([
    ["interactive session", {}],
    ["cron session", { bystanderKind: "cron" }],
    ["heartbeat session", { bystanderKind: "heartbeat" }],
    ["chat with a system-origin chunk", { bystanderOrigin: "system" }],
    ["session with a cron-run key", { bystanderKey: "agent:main:cron:nightly:run:bystander" }],
  ])("leaves index rows of an unselected %s alone", async (_label, bystander) => {
    await seedIndex(bystander);

    const preview = await h.forget({ sessionIds: ["target"], dryRun: true });
    expect(preview.artifacts.indexChunks).toBe(1);

    await h.forget({ sessionIds: ["target"] });
    expect(chunkIds()).toEqual(["bystander-chunk"]);
  });

  it("still removes index rows of an unselected dreaming narrative", async () => {
    await seedIndex({ bystanderKey: "agent:main:dreaming-narrative-memory-core-v2-light-x" });

    const preview = await h.forget({ sessionIds: ["target"], dryRun: true });
    expect(preview.artifacts.indexChunks).toBe(2);

    await h.forget({ sessionIds: ["target"] });
    expect(chunkIds()).toEqual([]);
  });

  it("still removes index rows of a selected non-indexable session", async () => {
    await seedIndex({ targetKind: "cron", bystanderKind: "cron" });

    const preview = await h.forget({ sessionIds: ["target"], dryRun: true });
    expect(preview.artifacts.indexChunks).toBe(1);

    await h.forget({ sessionIds: ["target"] });
    expect(chunkIds()).toEqual(["bystander-chunk"]);
  });
});
