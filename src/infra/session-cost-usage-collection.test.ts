import fs from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import {
  resolveUsageCostTranscriptFiles,
  type UsageCostCollectionAccess,
} from "./session-cost-usage-collection.js";

afterEach(() => vi.restoreAllMocks());

const access: UsageCostCollectionAccess = {
  listSqliteMetadataStores: () => [],
  resolveSqliteStorePath: (_agentId, storePath) => storePath,
  readSqliteArchives: async () => [],
  listSqliteInstances: async () => [],
  readSqliteStats: async () => [],
};

it("treats a removed selected transcript as absent", async () => {
  vi.spyOn(fs.promises, "stat").mockRejectedValueOnce(
    Object.assign(new Error("missing"), { code: "ENOENT" }),
  );
  await expect(
    resolveUsageCostTranscriptFiles(["/synthetic/removed.jsonl"], access),
  ).resolves.toEqual([undefined]);
});

it.each(["EACCES", "EIO", "ENOTDIR"])(
  "preserves a selected transcript storage failure (%s)",
  async (code) => {
    const error = Object.assign(new Error(code), { code });
    vi.spyOn(fs.promises, "stat").mockRejectedValueOnce(error);
    await expect(
      resolveUsageCostTranscriptFiles(["/synthetic/unreadable.jsonl"], access),
    ).rejects.toBe(error);
  },
);
