import fs from "node:fs/promises";
import path from "node:path";
import { Command } from "commander";
import { AsyncWorkScope } from "openclaw/plugin-sdk/concurrency-runtime";
import { withFileLock } from "openclaw/plugin-sdk/file-lock";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as boundedWalkModule from "./bounded-walk.js";
import { registerWikiCli } from "./cli.js";
import * as compileModule from "./compile.js";
import { deactivateMemoryWikiCompiledCacheOwnersExcept } from "./compiled-cache.js";
import type { ResolvedMemoryWikiConfig } from "./config.js";
import {
  ingestMemoryWikiSource,
  ingestMemoryWikiSources,
  MEMORY_WIKI_BATCH_LEASE_MS,
  MEMORY_WIKI_BATCH_YIELD_MS,
  parseMemoryWikiIngestBatch,
} from "./ingest.js";
import * as ingestModule from "./ingest.js";
import * as logModule from "./log.js";
import * as mutationModule from "./mutation-coordinator.js";
import { createMemoryWikiTestHarness } from "./test-helpers.js";

const { createTempDir, createVault } = createMemoryWikiTestHarness();

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

function failLockRelease() {
  const takeLease = mutationModule.withMemoryWikiVaultMutation;
  vi.spyOn(mutationModule, "withMemoryWikiVaultMutation").mockImplementation(
    async (vaultPath, mutation) => {
      const value = await takeLease(vaultPath, mutation);
      if (mutation.name === "writeUnderLease") {
        throw new Error("unlock failed");
      }
      return value;
    },
  );
}

describe("ingestMemoryWikiSources", () => {
  const nowMs = Date.UTC(2026, 3, 5, 12, 0, 0);

  async function writeInputs(rootDir: string, names: string[]) {
    const paths: string[] = [];
    for (const name of names) {
      const inputPath = path.join(rootDir, `${name}.txt`);
      await fs.writeFile(inputPath, `body of ${name}\n`, "utf8");
      paths.push(inputPath);
    }
    return paths;
  }

  it("writes the same pages and indexes as one-at-a-time ingests, with one compile", async () => {
    const rootDir = await createTempDir("memory-wiki-ingest-batch-");
    const [a, b, c] = await writeInputs(rootDir, ["alpha", "beta", "gamma"]);
    const titles = ["Alpha Source", "Beta Source", undefined];
    const inputs = [a, b, c] as string[];
    const { config: sequential } = await createVault({ rootDir: path.join(rootDir, "seq") });
    const { config: batched } = await createVault({ rootDir: path.join(rootDir, "batch") });

    for (const [i, inputPath] of inputs.entries()) {
      await ingestMemoryWikiSource({
        config: sequential,
        inputPath,
        title: titles[i],
        nowMs,
      });
    }
    const compileSpy = vi.spyOn(compileModule, "compileMemoryWikiVault");
    const batch = await ingestMemoryWikiSources({
      config: batched,
      items: inputs.map((inputPath, i) => ({ inputPath, title: titles[i] })),
      nowMs,
    });
    expect(compileSpy).toHaveBeenCalledTimes(1);

    expect(batch.results.map((r) => r.pageId)).toEqual([
      "source.alpha-source",
      "source.beta-source",
      "source.gamma",
    ]);
    expect(batch.results.every((r) => r.created)).toBe(true);
    expect(batch.indexUpdatedFiles.length).toBeGreaterThan(0);
    for (const rel of [
      "sources/alpha-source.md",
      "sources/beta-source.md",
      "sources/gamma.md",
      "index.md",
      "sources/index.md",
    ]) {
      const want = (await fs.readFile(path.join(sequential.vault.path, rel), "utf8")).replaceAll(
        sequential.vault.path,
        "<vault>",
      );
      const got = (await fs.readFile(path.join(batched.vault.path, rel), "utf8")).replaceAll(
        batched.vault.path,
        "<vault>",
      );
      expect(got, rel).toBe(want);
    }
  });

  it("stops at the first failing file and compiles the pages written before it", async () => {
    const rootDir = await createTempDir("memory-wiki-ingest-batch-fail-");
    const [good, later] = (await writeInputs(rootDir, ["good", "later"])) as [string, string];
    const missing = path.join(rootDir, "missing.txt");
    const { config } = await createVault({ rootDir: path.join(rootDir, "vault") });

    const batch = await ingestMemoryWikiSources({
      config,
      items: [{ inputPath: good }, { inputPath: missing }, { inputPath: later }],
      nowMs,
    });

    expect(batch.results.map((r) => r.pageId)).toEqual(["source.good"]);
    expect(batch.failed?.inputPath).toBe(missing);
    expect(batch.staleIndexError).toBeUndefined();
    await expect(fs.readFile(path.join(config.vault.path, "index.md"), "utf8")).resolves.toContain(
      "[good](sources/good.md)",
    );
    await expect(fs.access(path.join(config.vault.path, "sources", "later.md"))).rejects.toThrow(
      /ENOENT/,
    );
  });

  it("lets a waiting writer in once the lease is used up, and not before", async () => {
    const rootDir = await createTempDir("memory-wiki-ingest-batch-lease-");
    const names = ["one", "two", "three"];
    const items = (await writeInputs(rootDir, names)).map((inputPath) => ({ inputPath }));

    async function pagesSeenByWaitingWriter(vaultDir: string, leaseMs?: number) {
      const { config } = await createVault({ rootDir: path.join(rootDir, vaultDir) });
      const batch = ingestMemoryWikiSources({ config, items, leaseMs, yieldMs: 10 });
      const seen = mutationModule.withMemoryWikiVaultMutation(config.vault.path, async () => {
        const pages = await fs.readdir(path.join(config.vault.path, "sources"));
        return pages.filter((page) => names.includes(path.basename(page, ".md"))).length;
      });
      expect((await batch).results).toHaveLength(names.length);
      return await seen;
    }

    await expect(pagesSeenByWaitingWriter("short", 0)).resolves.toBe(1);
    await expect(pagesSeenByWaitingWriter("default")).resolves.toBe(names.length);
  });

  it("pauses between leases long enough for another process to take the lock", async () => {
    const rootDir = await createTempDir("memory-wiki-ingest-batch-gap-");
    const items = (await writeInputs(rootDir, ["one", "two", "three"])).map((inputPath) => ({
      inputPath,
    }));
    const { config } = await createVault({ rootDir: path.join(rootDir, "vault") });
    const sources = path.join(config.vault.path, "sources");

    const batch = ingestMemoryWikiSources({ config, items, leaseMs: 0, yieldMs: 100 });
    await vi.waitFor(() => fs.access(path.join(sources, "one.md")), { interval: 5 });
    const written = await withFileLock(
      path.join(await fs.realpath(config.vault.path), ".openclaw-wiki", "mutation"),
      { retries: { retries: 500, factor: 1, minTimeout: 10, maxTimeout: 10 }, stale: 60_000 },
      async () => (await fs.readdir(sources)).filter((page) => page !== "index.md").length,
    );
    await batch;

    expect(written).toBeLessThan(items.length);
  });

  it("reports the written pages when the lease cannot be taken again", async () => {
    const rootDir = await createTempDir("memory-wiki-ingest-batch-relock-");
    const items = (await writeInputs(rootDir, ["one", "two"])).map((inputPath) => ({ inputPath }));
    const { config } = await createVault({ rootDir: path.join(rootDir, "vault") });
    const takeLease = mutationModule.withMemoryWikiVaultMutation;
    let leases = 0;
    vi.spyOn(mutationModule, "withMemoryWikiVaultMutation").mockImplementation(
      async (vaultPath, mutation) => {
        if (mutation.name === "writeUnderLease" && ++leases === 2) {
          throw new Error("file lock timeout");
        }
        return await takeLease(vaultPath, mutation);
      },
    );

    const batch = await ingestMemoryWikiSources({ config, items, leaseMs: 0, yieldMs: 1 });

    expect(batch.results.map((r) => r.pageId)).toEqual(["source.one"]);
    expect(batch.failed).toBeUndefined();
    expect(batch.vaultError).toEqual(new Error("file lock timeout"));
    expect(batch.unlockError).toBeUndefined();
    expect(batch.compileSkipped).toBe(true);
  });

  it("blames the lock, not the next file, when a release fails between leases", async () => {
    const rootDir = await createTempDir("memory-wiki-ingest-batch-yield-");
    const items = (await writeInputs(rootDir, ["one", "two"])).map((inputPath) => ({ inputPath }));
    const { config } = await createVault({ rootDir: path.join(rootDir, "vault") });
    const compileSpy = vi.spyOn(compileModule, "compileMemoryWikiVault");
    failLockRelease();

    const batch = await ingestMemoryWikiSources({ config, items, leaseMs: 0, yieldMs: 1 });

    expect(batch.results.map((r) => r.pageId)).toEqual(["source.one"]);
    expect(batch.failed).toBeUndefined();
    expect(batch.vaultError).toBeUndefined();
    expect(batch.unlockError).toEqual(new Error("unlock failed"));
    expect(batch.compileSkipped).toBe(true);
    expect(compileSpy).not.toHaveBeenCalled();
  });

  it("keeps the report of a finished batch when the lock cannot be released", async () => {
    const rootDir = await createTempDir("memory-wiki-ingest-batch-release-");
    const [good, later] = (await writeInputs(rootDir, ["good", "later"])) as [string, string];
    const missing = path.join(rootDir, "missing.txt");
    const { config } = await createVault({ rootDir: path.join(rootDir, "vault") });
    failLockRelease();

    const batch = await ingestMemoryWikiSources({
      config,
      items: [{ inputPath: good }, { inputPath: missing }, { inputPath: later }],
      nowMs,
    });

    expect(batch.results.map((r) => r.pageId)).toEqual(["source.good"]);
    expect(batch.failed?.inputPath).toBe(missing);
    expect(String(batch.failed?.error)).toContain("ENOENT");
    expect(batch.indexUpdatedFiles.length).toBeGreaterThan(0);
    expect(batch.staleIndexError).toBeUndefined();
    expect(batch.compileSkipped).toBeUndefined();
    expect(batch.unlockError).toEqual(new Error("unlock failed"));
  });

  it("yields longer than a waiting writer's retry interval, well inside its patience", () => {
    const { retries, minTimeout, maxTimeout } = mutationModule.MEMORY_WIKI_MUTATION_LOCK_RETRIES;

    expect(MEMORY_WIKI_BATCH_YIELD_MS).toBeGreaterThan(maxTimeout);
    expect(MEMORY_WIKI_BATCH_LEASE_MS).toBeLessThan(retries * minTimeout);
  });

  it("imports a listed path as written, trailing space included", async () => {
    const rootDir = await createTempDir("memory-wiki-ingest-batch-path-");
    await fs.writeFile(path.join(rootDir, "note.txt"), "plain\n", "utf8");
    const spaced = path.join(rootDir, "note.txt ");
    await fs.writeFile(spaced, "spaced\n", "utf8");
    const { config } = await createVault({ rootDir: path.join(rootDir, "vault") });

    const batch = await ingestMemoryWikiSources({
      config,
      items: parseMemoryWikiIngestBatch(`${spaced}\tNote\n`),
      nowMs,
    });

    expect(batch.results[0]?.sourcePath).toBe(spaced);
    await expect(
      fs.readFile(path.join(config.vault.path, "sources", "note.md"), "utf8"),
    ).resolves.toContain("spaced");
  });

  it("counts a page whose log entry failed as saved, and still compiles it", async () => {
    const rootDir = await createTempDir("memory-wiki-ingest-batch-log-");
    const inputs = await writeInputs(rootDir, ["first", "second", "third"]);
    const second = inputs[1] as string;
    const { config } = await createVault({ rootDir: path.join(rootDir, "vault") });
    const append = logModule.appendMemoryWikiLog;
    vi.spyOn(logModule, "appendMemoryWikiLog").mockImplementation(async (vaultRoot, entry) => {
      if (entry.type === "ingest" && entry.details?.inputPath === second) {
        throw new Error("log is read-only");
      }
      await append(vaultRoot, entry);
    });

    const batch = await ingestMemoryWikiSources({
      config,
      items: inputs.map((inputPath) => ({ inputPath })),
      nowMs,
    });

    expect(batch.results.map((r) => r.pageId)).toEqual(["source.first", "source.second"]);
    expect(batch.failed).toEqual({
      inputPath: second,
      error: new Error("log is read-only"),
      saved: true,
    });
    await expect(fs.readFile(path.join(config.vault.path, "index.md"), "utf8")).resolves.toContain(
      "[second](sources/second.md)",
    );
    await expect(ingestMemoryWikiSource({ config, inputPath: second, nowMs })).rejects.toThrow(
      "log is read-only",
    );
  });

  it("stops before sources/ holds more entries than compile can scan", async () => {
    const rootDir = await createTempDir("memory-wiki-ingest-batch-full-");
    const items = (await writeInputs(rootDir, ["one", "two"])).map((inputPath) => ({ inputPath }));
    const { config } = await createVault({ rootDir: path.join(rootDir, "vault") });

    const batch = await ingestMemoryWikiSources({ config, items, maxSourceEntries: 2 });

    expect(batch.results.map((r) => r.pageId)).toEqual(["source.one"]);
    expect(batch.failed?.inputPath).toBe(items[1]?.inputPath);
    expect(String(batch.failed?.error)).toContain("sources/ is full");
    expect(batch.staleIndexError).toBeUndefined();
    const again = await ingestMemoryWikiSources({
      config,
      items: items.slice(0, 1),
      maxSourceEntries: 2,
    });
    expect(again.failed).toBeUndefined();
    expect(again.results[0]?.created).toBe(false);
  });

  it("counts directory entries the way the compile walk charges them", async () => {
    const rootDir = await createTempDir("memory-wiki-ingest-batch-count-");
    const sources = path.join(rootDir, "sources");
    await fs.mkdir(path.join(sources, "nested"), { recursive: true });
    await fs.mkdir(path.join(rootDir, "elsewhere"));
    for (const file of ["sources/a.md", "sources/nested/b.md", "elsewhere/c.md"]) {
      await fs.writeFile(path.join(rootDir, file), "x", "utf8");
    }
    await fs.symlink(path.join(rootDir, "elsewhere"), path.join(sources, "linked-dir"));
    await fs.symlink(path.join(sources, "a.md"), path.join(sources, "linked.md"));

    const count = await boundedWalkModule.countMemoryWikiDirectoryEntries(rootDir, "sources");

    await expect(
      boundedWalkModule.walkMemoryWikiDirectory(rootDir, "sources", { maxEntries: count }),
    ).resolves.toBeDefined();
    await expect(
      boundedWalkModule.walkMemoryWikiDirectory(rootDir, "sources", { maxEntries: count - 1 }),
    ).rejects.toThrow(/budget exceeded/);
  });

  it("counts a symlink against the limit, as the compile walk does", async () => {
    const rootDir = await createTempDir("memory-wiki-ingest-batch-link-");
    const inputs = await writeInputs(rootDir, ["one", "two"]);
    const { config } = await createVault({
      rootDir: path.join(rootDir, "vault"),
      initialize: true,
    });
    await fs.symlink(inputs[0] as string, path.join(config.vault.path, "sources", "link.md"));

    const batch = await ingestMemoryWikiSources({
      config,
      items: inputs.map((inputPath) => ({ inputPath })),
      maxSourceEntries: 3,
    });

    expect(batch.results.map((r) => r.pageId)).toEqual(["source.one"]);
    expect(String(batch.failed?.error)).toContain("sources/ is full");
  });

  it("does not refresh a page when there is no room left for the index", async () => {
    const rootDir = await createTempDir("memory-wiki-ingest-batch-refresh-");
    const inputPath = (await writeInputs(rootDir, ["one"]))[0] as string;
    const { config } = await createVault({ rootDir: path.join(rootDir, "vault") });
    await ingestMemoryWikiSource({ config, inputPath, nowMs });
    const sources = path.join(config.vault.path, "sources");
    await fs.rm(path.join(sources, "index.md"));
    await fs.writeFile(path.join(sources, "filler.md"), "x", "utf8");
    const before = await fs.readFile(path.join(sources, "one.md"), "utf8");
    await fs.writeFile(inputPath, "new body\n", "utf8");
    const batch = { config, items: [{ inputPath }], maxSourceEntries: 2 };

    const full = await ingestMemoryWikiSources(batch);

    expect(full.results).toEqual([]);
    expect(String(full.failed?.error)).toContain("sources/ is full");
    await expect(fs.readFile(path.join(sources, "one.md"), "utf8")).resolves.toBe(before);

    await fs.rm(path.join(sources, "filler.md"));
    const freed = await ingestMemoryWikiSources(batch);

    expect(freed.failed).toBeUndefined();
    expect(freed.results[0]?.created).toBe(false);
    await expect(fs.readFile(path.join(sources, "one.md"), "utf8")).resolves.toContain("new body");
  });

  it("does not count a sources/ folder that leaves the vault, like the compile walk", async () => {
    const rootDir = await createTempDir("memory-wiki-ingest-batch-outside-");
    const vault = path.join(rootDir, "vault");
    await fs.mkdir(vault);
    await fs.mkdir(path.join(rootDir, "outside"));
    await fs.symlink(path.join(rootDir, "outside"), path.join(vault, "sources"));

    await expect(boundedWalkModule.walkMemoryWikiDirectory(vault, "sources")).rejects.toThrow();
    await expect(
      boundedWalkModule.countMemoryWikiDirectoryEntries(vault, "sources"),
    ).rejects.toThrow();
  });

  it("counts a missing folder as empty, and tells a walk past its limits from a full folder", async () => {
    const rootDir = await createTempDir("memory-wiki-ingest-batch-budget-");
    await writeInputs(rootDir, ["one", "two"]);
    await fs.mkdir(path.join(rootDir, "deep", "a", "b"), { recursive: true });

    await expect(
      boundedWalkModule.countMemoryWikiDirectoryEntries(rootDir, "missing"),
    ).resolves.toBe(0);
    await expect(
      boundedWalkModule.countMemoryWikiDirectoryEntries(rootDir, ".", { maxEntries: 1 }),
    ).rejects.toThrow(/budget exceeded.*flatten its folders/);
    await expect(
      boundedWalkModule.countMemoryWikiDirectoryEntries(rootDir, "deep", { maxDepth: 1 }),
    ).rejects.toThrow(/deep\/a\/b.*flatten its folders/);
  });

  it("names the remedy when sources/ is nested too deeply, before initialisation hits the limit", async () => {
    const rootDir = await createTempDir("memory-wiki-ingest-batch-deep-");
    const inputs = await writeInputs(rootDir, ["one"]);
    const { config } = await createVault({
      rootDir: path.join(rootDir, "vault"),
      initialize: true,
    });
    await compileModule.compileMemoryWikiVault(config);
    deactivateMemoryWikiCompiledCacheOwnersExcept(new Set());
    const deep = Array.from({ length: 130 }, () => "d");
    await fs.mkdir(path.join(config.vault.path, "sources", ...deep), { recursive: true });

    await expect(
      ingestMemoryWikiSources({ config, items: [{ inputPath: inputs[0] as string }] }),
    ).rejects.toThrow(/sources\/ is larger or deeper.*flatten its folders/);
  });

  it("parses batch lists, skipping blanks and comments", () => {
    expect(
      parseMemoryWikiIngestBatch(
        "\uFEFF/a/one.md\tOne Title\n# comment\n\n/b/two.md\r\n  #chapter.md\n/c/three.md \tTitle\twith tab\n",
      ),
    ).toEqual([
      { inputPath: "/a/one.md", title: "One Title" },
      { inputPath: "/b/two.md" },
      { inputPath: "  #chapter.md" },
      { inputPath: "/c/three.md ", title: "Title\twith tab" },
    ]);
    expect(() => parseMemoryWikiIngestBatch("\tonly title")).toThrow(/no path/);
  });
});

describe("wiki ingest --batch", () => {
  async function setUp(names: string[]) {
    const rootDir = await createTempDir("memory-wiki-ingest-batch-cli-");
    const { config } = await createVault({ rootDir: path.join(rootDir, "vault") });
    for (const name of names.filter((entry) => entry !== "missing")) {
      const file = path.join(rootDir, `${name}.txt`);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, `body of ${name}\n`, "utf8");
    }
    const list = path.join(rootDir, "list.tsv");
    await fs.writeFile(list, names.map((name) => path.join(rootDir, `${name}.txt`)).join("\n"));
    return { config, list };
  }

  async function runWikiIngest(config: ResolvedMemoryWikiConfig, args: string[]) {
    let stdout = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      stdout += String(chunk);
      return true;
    });
    const program = new Command().name("test").exitOverride();
    program.configureOutput({ writeErr: () => {}, writeOut: () => {} });
    registerWikiCli(program, { config });
    await program.parseAsync(["wiki", "ingest", ...args], { from: "user" });
    return stdout;
  }

  it("lists the saved pages under --json and exits 1 when a file fails", async () => {
    const { config, list } = await setUp(["good", "missing"]);

    const report = JSON.parse(await runWikiIngest(config, ["--batch", list, "--json"]));

    expect(report).toMatchObject({ ok: false, count: 1, results: [{ pageId: "source.good" }] });
    expect(report.error.message).toContain("missing.txt");
    expect(report.error.message).toContain(
      "Saved 1 of 2 listed sources, in list order, and recompiled the vault.",
    );
    expect(process.exitCode).toBe(1);
  });

  it("says the compile did not finish when it fails too", async () => {
    const { config, list } = await setUp(["good", "missing"]);
    vi.spyOn(compileModule, "compileMemoryWikiVault").mockRejectedValue(new Error("disk full"));

    await expect(runWikiIngest(config, ["--batch", list])).rejects.toThrow(
      /stopped at .*missing\.txt[\s\S]*Saved 1 of 2 .*compile did not finish: disk full\nAfter .*`openclaw wiki compile`/,
    );
  });

  it("says every page was saved when only the compile fails", async () => {
    const { config, list } = await setUp(["good", "also-good"]);
    vi.spyOn(compileModule, "compileMemoryWikiVault").mockRejectedValue(new Error("disk full"));

    await expect(runWikiIngest(config, ["--batch", list])).rejects.toThrow(
      /^Saved 2 of 2 listed sources, but the vault compile did not finish: disk full\n/,
    );
  });

  it("reports the saved pages and exits non-zero when only the lock release fails", async () => {
    const { config, list } = await setUp(["good", "also-good"]);
    failLockRelease();

    await expect(runWikiIngest(config, ["--batch", list])).rejects.toThrow(
      /^The vault lock could not be released: unlock failed\nSaved 2 of 2 listed sources, in list order, and recompiled the vault\.$/,
    );
  });

  it("counts the pages apart from the sources when two listed files share one", async () => {
    const { config, list } = await setUp(["a/notes", "b/notes"]);

    await expect(runWikiIngest(config, ["--batch", list])).resolves.toMatch(
      /^Ingested 2 sources into 1 page with one compile\./,
    );
  });

  it("counts the pages apart from the sources in a partial report too", async () => {
    const { config, list } = await setUp(["a/notes", "b/notes", "missing"]);

    await expect(runWikiIngest(config, ["--batch", list])).rejects.toThrow(
      /Saved 2 of 3 listed sources into 1 page, in list order, and recompiled the vault\./,
    );
  });

  it.each([
    [
      "the vault cannot be locked again",
      { vaultError: new Error("file lock timeout") },
      "Batch ingest stopped: file lock timeout",
    ],
    [
      "the lock cannot be released between two files",
      { unlockError: new Error("unlock failed") },
      "The vault lock could not be released: unlock failed",
    ],
  ])("says the vault was not recompiled when %s", async (_label, cause, firstLine) => {
    const { config, list } = await setUp(["good", "also-good"]);
    vi.spyOn(ingestModule, "ingestMemoryWikiSources").mockResolvedValue({
      results: [
        {
          sourcePath: "good.txt",
          pageId: "source.good",
          pagePath: "sources/good.md",
          title: "good",
          bytes: 1,
          created: true,
        },
      ],
      indexUpdatedFiles: [],
      compileSkipped: true,
      ...cause,
    });

    await expect(runWikiIngest(config, ["--batch", list])).rejects.toThrow(
      new Error(
        `${firstLine}\nSaved 1 of 2 listed sources, but the vault was not recompiled.\nAfter fixing the error, run \`openclaw wiki compile\`.`,
      ),
    );
  });

  it("stops writing and does not compile once the invocation is aborted", async () => {
    const { config, list } = await setUp(["one", "two"]);
    const work = new AsyncWorkScope();
    const append = logModule.appendMemoryWikiLog;
    vi.spyOn(logModule, "appendMemoryWikiLog").mockImplementation(async (vaultRoot, entry) => {
      await append(vaultRoot, entry);
      if (entry.type === "ingest") {
        work.beginClose();
      }
    });
    const compileSpy = vi.spyOn(compileModule, "compileMemoryWikiVault");

    await expect(work.run(() => runWikiIngest(config, ["--batch", list]))).rejects.toThrow();

    await expectNoPage(config, "two");
    expect(compileSpy).not.toHaveBeenCalled();
  });

  async function expectNoPage(config: ResolvedMemoryWikiConfig, name: string) {
    await expect(fs.access(path.join(config.vault.path, "sources", `${name}.md`))).rejects.toThrow(
      /ENOENT/,
    );
  }

  it("rejects --batch together with a path or --title, also when either is empty", async () => {
    const { config, list } = await setUp(["good"]);
    const source = path.join(path.dirname(list), "good.txt");

    for (const args of [
      ["x.md", "--batch", list],
      [source, "--batch", ""],
      ["--batch", list, "--title", ""],
    ]) {
      await expect(runWikiIngest(config, args)).rejects.toThrow(/cannot be combined/);
    }
    await expect(runWikiIngest(config, ["--batch", ""])).rejects.toThrow(/needs the path/);
    await expectNoPage(config, "good");
  });

  it("rejects a list that is not a regular UTF-8 file before writing anything", async () => {
    const { config, list } = await setUp(["good"]);
    const source = path.join(path.dirname(list), "good.txt");

    await expect(runWikiIngest(config, ["--batch", path.dirname(list)])).rejects.toThrow(
      /regular UTF-8 file/,
    );
    await fs.writeFile(
      list,
      Buffer.concat([Buffer.from(`${source}\n`), Buffer.from([0xff, 0x0a])]),
    );
    await expect(runWikiIngest(config, ["--batch", list])).rejects.toThrow(/must be valid UTF-8/);
    await expectNoPage(config, "good");
  });

  it("keeps terminal controls from the list's own name out of admission errors", async () => {
    const rootDir = await createTempDir("memory-wiki-ingest-batch-admit-");
    const { config } = await createVault({ rootDir: path.join(rootDir, "vault") });
    const escape = process.platform === "win32" ? "" : "\u001b";
    const hostile = path.join(rootDir, `list${escape}[31m\u202e.tsv`);
    const rejections: [string | Buffer | undefined, RegExp][] = [
      [undefined, /ENOENT/],
      [Buffer.from([0xff, 0x0a]), /must be valid UTF-8/],
      ["# nothing\n", /lists no files/],
    ];

    for (const [content, reason] of rejections) {
      if (content !== undefined) {
        await fs.writeFile(hostile, content);
      }
      const error = await runWikiIngest(config, ["--batch", hostile]).catch(
        (cause: unknown) => cause,
      );
      expect((error as Error).message).toMatch(reason);
      expect((error as Error).message).not.toContain("\u001b");
      expect((error as Error).message).not.toContain("\u202e");
    }
  });

  it("escapes display controls in --json output without changing the values", async () => {
    const rootDir = await createTempDir("memory-wiki-ingest-batch-json-");
    const { config } = await createVault({ rootDir: path.join(rootDir, "vault") });
    const source = path.join(rootDir, "note\u202e.txt");
    await fs.writeFile(source, "body\n", "utf8");
    const list = path.join(rootDir, "list.tsv");

    const title = "Title\u202e\u009b31m\u007f";

    for (const lines of [[`${source}\t${title}`], [`${source}\t${title}`, "missing.txt"]]) {
      await fs.writeFile(list, lines.join("\n"), "utf8");
      const stdout = await runWikiIngest(config, ["--batch", list, "--json"]);
      for (const control of ["\u202e", "\u009b", "\u007f"]) {
        expect(stdout).not.toContain(control);
      }
      expect(JSON.parse(stdout).results).toMatchObject([{ sourcePath: source, title }]);
    }
  });

  it("keeps terminal controls from a listed path out of the failure text", async () => {
    const { config, list } = await setUp(["good"]);
    await fs.writeFile(list, path.join(path.dirname(list), "evil\u001b[31m\u202e.txt"), "utf8");

    const error = await runWikiIngest(config, ["--batch", list]).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("evil");
    expect((error as Error).message).not.toContain("\u001b");
    expect((error as Error).message).not.toContain("\u202e");
  });

  it("keeps the reason and drops terminal controls when the first vault scan fails", async () => {
    const { config, list } = await setUp(["good"]);
    vi.spyOn(boundedWalkModule, "countMemoryWikiDirectoryEntries").mockRejectedValue(
      new Error("EACCES: permission denied, scandir 'sources/locked\u001b[31m\u202e'"),
    );

    const error = await runWikiIngest(config, ["--batch", list]).catch((cause: unknown) => cause);

    expect((error as Error).message).toContain("permission denied");
    expect((error as Error).message).not.toContain("\u001b");
    expect((error as Error).message).not.toContain("\u202e");
    await expectNoPage(config, "good");
  });

  it("names the agent's vault in the recovery command when the vault is per agent", async () => {
    const rootDir = await createTempDir("memory-wiki-ingest-batch-agent-");
    const { config } = await createVault({
      rootDir: path.join(rootDir, "vault"),
      config: { vault: { scope: "agent" } },
    });
    const source = path.join(rootDir, "good.txt");
    await fs.writeFile(source, "body\n", "utf8");
    const list = path.join(rootDir, "list.tsv");
    await fs.writeFile(list, source, "utf8");
    vi.spyOn(compileModule, "compileMemoryWikiVault").mockRejectedValue(new Error("disk full"));

    await expect(runWikiIngest(config, ["--batch", list])).rejects.toThrow(
      /`openclaw wiki compile --agent main`/,
    );
  });
});
