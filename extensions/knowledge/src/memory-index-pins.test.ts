import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { SqliteIdentityStore } from "./identity-store.js";
import { readMemoryIndex } from "./memory-index-hook.js";
import { memoryIndexFixture } from "./memory-index.test-support.js";
import { digest } from "./scan-primitives.js";
import { KnowledgeStorage } from "./storage.js";
import { afterTest, useTestTempDirs } from "./test-support.js";

const dirs = useTestTempDirs();
const ctx = {
  agentId: "main",
  sessionKey: "agent:main:index-test",
  sessionId: "index-session",
  promptCacheEpoch: "index-epoch",
  memoryAudience: { kind: "owner-private" as const, agentId: "main" },
};

it("drops a pinned title when its unlisted source is withdrawn", async () => {
  const f = await memoryIndexFixture(dirs);
  await f.put("index_source", { type: "source", title: "Unlisted source" });
  await f.put("index_summary", { title: "Dependent summary", dependencies: ["index_source"] });
  const read = (promptCacheEpoch = ctx.promptCacheEpoch) =>
    readMemoryIndex(f.stores, { ...ctx, promptCacheEpoch }, Date.now());
  const original = await read();
  expect(original).toContain("Dependent summary");
  expect(original).not.toContain("Unlisted source");
  await f.put("index_source", { type: "source", lifecycle: "withdrawn" });
  await f.runtime.client.call("catalog", f.access);
  expect(await read("fresh-epoch")).not.toContain("Dependent summary");
  expect(await read()).not.toContain("Dependent summary");
});

it("keeps pins on repeat scans and worker restart, then notices a separate publisher's ledger entry", async () => {
  const f = await memoryIndexFixture(dirs);
  await f.put("old_withdrawal", { lifecycle: "withdrawn" });
  const title = "Independent withdrawal target";
  const id = "external_target";
  await f.put(id, { title });
  const read = (asOf = Date.UTC(2026, 0, 4)) => readMemoryIndex(f.stores, ctx, asOf);
  const cacheOnly = { ...ctx, hookInvocation: { cacheOnly: true, assertActive() {} } };
  const scan = () => f.runtime.client.call("catalog", f.access);
  const original = await read(Date.UTC(2026, 0, 2));
  expect(original).toContain(title);
  await f.put("unrelated_edit", {
    title: "Unrelated edit",
    recorded_at: "2026-01-03T00:00:00Z",
    updated_at: "2026-01-03T00:00:00Z",
  });
  await scan();
  expect(await readMemoryIndex(f.stores, cacheOnly, Date.UTC(2026, 0, 4))).toBe(original);
  await f.runtime.client.close();
  await scan();
  expect(await readMemoryIndex(f.stores, cacheOnly, Date.UTC(2026, 0, 4))).toBe(original);

  await f.runtime.client.close();
  const store = new SqliteIdentityStore(f.runtime.config.statePath);
  afterTest(() => store.close());
  const publisher = new KnowledgeStorage(f.runtime.config, store);
  const hash = digest(await readFile(path.join(f.root, "private", `${id}.md`), "utf8"));
  expect(
    (
      await publisher.withdraw(
        {
          requestId: randomUUID(),
          id,
          expectedRevision: 1,
          expectedHash: hash,
          reason: "No longer valid",
        },
        f.access,
        "agent",
      )
    ).state,
  ).toBe("published");
  expect(await read()).toBe(original);
  await scan();
  const next = await read();
  expect(next).not.toContain(title);
  expect(next).not.toContain("Unrelated edit");
});
