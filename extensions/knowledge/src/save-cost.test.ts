import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { GitUnavailable, type GitHistory } from "./git-history.js";
import { SqliteIdentityStore } from "./identity-store.js";
import { PublicationFiles } from "./publication-files.js";
import { KnowledgeStorage } from "./storage.js";
import { StoreRuntime } from "./store-runtime.js";
import { createVault, plainAccess, useTestTempDirs } from "./test-support.js";

const reads = vi.hoisted(() => ({ text: [] as string[], approvals: 0 }));
vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
}));
vi.mock("./model.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./model.js")>();
  return {
    ...actual,
    approvedRecall: (value: unknown) => {
      reads.approvals++;
      return actual.approvedRecall(value);
    },
  };
});
vi.mock("./files.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./files.js")>();
  return {
    ...actual,
    readText: (...args: Parameters<typeof actual.readText>) => {
      reads.text.push(args[1]);
      return actual.readText(...args);
    },
  };
});

const tempDirs = useTestTempDirs();
const noGit = {
  checkpoint() {
    throw new GitUnavailable("Isolated save-cost test");
  },
} as unknown as GitHistory;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function fixture() {
  const f = await createVault(tempDirs.make("knowledge-save-cost-"));
  const storage = new KnowledgeStorage(
      f.config,
      new SqliteIdentityStore(f.config.statePath),
      undefined,
      noGit,
    ),
    access = plainAccess();
  const remember = (texts: string[]) =>
    storage.remember(
      {
        requestId: randomUUID(),
        attribution: "user in test session, 2026-11-09",
        excerpt: "User: these are the facts.",
        items: texts.map((text) => ({ text, kind: "fact" as const, infer_subject: false })),
      },
      access,
      "agent",
    );
  return { ...f, storage, access, remember };
}

// Saving one claim must not reread or rehash records it did not change.
it("a one-claim save reuses settled records instead of rereading the vault", async () => {
  const { storage, access, remember } = await fixture();
  const existing = await remember(Array.from({ length: 12 }, (_, n) => `Existing fact ${n}.`));
  const paths = new Set(existing.receipt!.items!.map((i) => `private/${i.path}`));
  // Every existing file is older than the racy window, so its stamp is trusted.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 10_000);
  await storage.run(access, (vault) => vault.scan());
  reads.text.length = 0;
  const read = vi.spyOn(PublicationFiles.prototype, "read");
  const saved = await remember(["One new fact."]);
  expect(saved.receipt!.state).toBe("published");
  expect(reads.text.filter((p) => p.endsWith(".md"))).toStrictEqual([]);
  expect(read.mock.calls.map(([p]) => p).filter((p) => paths.has(p))).toStrictEqual([]);
});

it("reuses the catalog validated by a page save and sees an external duplicate on the next read", async () => {
  const { root, config, storage, access } = await fixture();
  const save = (title: string) =>
    storage.save(
      {
        requestId: randomUUID(),
        expectedVaultId: config.vaultId,
        type: "note",
        title,
        body: "A synthetic note.",
      },
      access,
      "agent",
    );
  expect((await save("Seed page")).state).toBe("published");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 10_000);
  const catalog = () => storage.run(access, (vault) => vault.list({}));
  await catalog();
  vi.setSystemTime(Date.now() + 10_000);
  const savedAt = new Date().toISOString();
  const saved = await save("Synthetic page");
  expect(saved.state).toBe("published");
  vi.setSystemTime(Date.now() + 10_000);
  const afterSave = await catalog();
  expect(afterSave.freshness.scannedAt).toBe(savedAt);
  const published = afterSave.records.find((item) => item.id === saved.id);
  if (!published) {
    throw new Error("Published page missing from the catalog.");
  }
  fs.copyFileSync(
    path.join(root, "private", published.path),
    path.join(root, "private", "duplicate.md"),
  );
  const afterEdit = await catalog();
  expect(afterEdit.freshness.scannedAt).not.toBe(savedAt);
  expect(afterEdit.records.map((record) => record.id)).not.toContain(saved.id);
});

it("overlapping project recalls share one cold parse and stat unchanged files once per warm lookup", async () => {
  const { root, config, storage, access } = await fixture();
  const saved = await storage.remember(
    {
      requestId: randomUUID(),
      attribution: "User in test session",
      excerpt: "User: use the release procedure and keep the migration reversible.",
      items: ["Use the release procedure.", "Keep the migration reversible."].map((text) => ({
        text,
        kind: "fact",
        origin: "user_belief",
        infer_subject: false,
      })),
    },
    access,
    "agent",
  );
  const paths = new Set(
    saved.receipt!.items!.map((item) => path.join(fs.realpathSync(root), "private", item.path)),
  );
  const item = saved.receipt!.items![0]!;
  await storage.recall(
    {
      requestId: randomUUID(),
      id: item.id,
      expectedRevision: item.revision,
      expectedHash: item.hash,
      set: { summary: "Use the release procedure.", projects: ["project-a"] },
    },
    access,
    "agent",
  );
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 10_000);
  const request = { kind: "project" as const, limit: 48 };
  const cold = new KnowledgeStorage(
    config,
    new SqliteIdentityStore(config.statePath),
    undefined,
    noGit,
  );
  const runtime = new StoreRuntime(config);
  const recordInodes = new Set<number | bigint>(
    [...paths].map((file) => fs.lstatSync(file, { bigint: true }).ino),
  );
  const stat = vi.spyOn(fs, "lstatSync");
  const descriptorStat = vi.spyOn(fs, "fstatSync");
  reads.approvals = 0;
  const recall = () =>
    runtime.enqueue(access.assertCurrent, () => cold.memoryCandidates(request, access));
  const [before, overlapping] = await Promise.all([recall(), recall()]);
  expect(before.records).toHaveLength(1);
  expect(overlapping).toEqual(before);
  expect(reads.approvals).toBe(paths.size);
  if (process.platform !== "win32") {
    for (const file of paths) {
      expect(stat.mock.calls.filter(([name]) => name === file)).toHaveLength(4);
    }
    expect(
      descriptorStat.mock.results.filter(
        (result) => result.type === "return" && recordInodes.has(result.value.ino),
      ),
    ).toHaveLength(paths.size);
  }
  stat.mockClear();
  reads.approvals = 0;
  expect(await recall()).toEqual(before);
  expect(reads.approvals).toBe(0);
  for (const file of paths) {
    expect(stat.mock.calls.filter(([name]) => name === file)).toHaveLength(1);
  }
  const approved = path.join(fs.realpathSync(root), "private", item.path);
  const changed = [...paths].find((file) => file !== approved)!;
  fs.appendFileSync(changed, "\nAn external edit to the other fact.\n");
  stat.mockClear();
  reads.text.length = 0;
  expect(await recall()).toEqual(before);
  expect(stat.mock.calls.filter(([name]) => name === approved)).toHaveLength(2);
  expect(reads.text).not.toContain(item.path);
  expect(reads.approvals).toBe(1);
});

// Overlay validation shares the parse cache; a descriptor it supplies must not
// stand in for an unsafe copy on disk in later scans.
it("an overlay-supplied source descriptor never masks an unsafe one on disk", async () => {
  const { root, storage, access, remember } = await fixture();
  const saved = await remember(["A fact citing its excerpt."]);
  const id = saved.items[0]!.id;
  const sources = path.join(root, "private/artifacts/sources");
  const name = fs.readdirSync(sources).find((n) => n.endsWith(".json"))!;
  const raw = fs.readFileSync(path.join(sources, name), "utf8");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 10_000);
  const valid = async (overlay?: { artifacts: Record<string, string> }) =>
    (await storage.run(access, (vault) => vault.scan(overlay))).records.find((r) => r.id === id)
      ?.valid ?? false;
  expect(await valid()).toBe(true);
  // A second hard link makes guarded descriptor reads reject the file.
  fs.linkSync(path.join(sources, name), path.join(root, "descriptor-backup.json"));
  expect(await valid()).toBe(false);
  expect(await valid({ artifacts: { [`artifacts/sources/${name}`]: raw } })).toBe(true);
  expect(await valid()).toBe(false);
});
