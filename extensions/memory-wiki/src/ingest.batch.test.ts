import fs from "node:fs/promises";
import path from "node:path";
import { Command } from "commander";
import { withFileLock } from "openclaw/plugin-sdk/file-lock";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerWikiCli } from "./cli.js";
import * as compileModule from "./compile.js";
import type { ResolvedMemoryWikiConfig } from "./config.js";
import {
  ingestMemoryWikiSource,
  ingestMemoryWikiSources,
  parseMemoryWikiIngestBatch,
} from "./ingest.js";
import * as mutationModule from "./mutation-coordinator.js";
import { createMemoryWikiTestHarness } from "./test-helpers.js";

const { createTempDir, createVault } = createMemoryWikiTestHarness();

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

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

    // The second writer queues behind the batch and counts the pages it finds on its turn.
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
    // Another process has no place in this one's queue: it only retries the lock file.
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
    expect(batch.failed?.inputPath).toBe(items[1]?.inputPath);
    expect(batch.staleIndexError).toEqual(new Error("file lock timeout"));
  });

  it("parses batch lists, skipping blanks and comments", () => {
    expect(
      parseMemoryWikiIngestBatch(
        "# comment\n/a/one.md\tOne Title\n\n/b/two.md\r\n  # indented comment\n/c/three.md\tTitle\twith tab\n",
      ),
    ).toEqual([
      { inputPath: "/a/one.md", title: "One Title" },
      { inputPath: "/b/two.md" },
      { inputPath: "/c/three.md", title: "Title\twith tab" },
    ]);
    expect(() => parseMemoryWikiIngestBatch("\tonly title")).toThrow(/no path/);
  });
});

describe("wiki ingest --batch", () => {
  async function setUp(names: string[]) {
    const rootDir = await createTempDir("memory-wiki-ingest-batch-cli-");
    const { config } = await createVault({ rootDir: path.join(rootDir, "vault") });
    for (const name of names.filter((entry) => entry !== "missing")) {
      await fs.writeFile(path.join(rootDir, `${name}.txt`), `body of ${name}\n`, "utf8");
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
      "Saved and indexed 1 of 2 listed sources, in list order.",
    );
    expect(process.exitCode).toBe(1);
  });

  it("says the indexes are out of date when the compile fails too", async () => {
    const { config, list } = await setUp(["good", "missing"]);
    vi.spyOn(compileModule, "compileMemoryWikiVault").mockRejectedValue(new Error("disk full"));

    await expect(runWikiIngest(config, ["--batch", list])).rejects.toThrow(
      /stopped at .*missing\.txt[\s\S]*Saved 1 of 2 .*not recompiled: disk full\n.*`openclaw wiki compile`/,
    );
  });

  it("says every page was saved when only the compile fails", async () => {
    const { config, list } = await setUp(["good", "also-good"]);
    vi.spyOn(compileModule, "compileMemoryWikiVault").mockRejectedValue(new Error("disk full"));

    await expect(runWikiIngest(config, ["--batch", list])).rejects.toThrow(
      /^Saved 2 of 2 listed sources, but the vault was not recompiled: disk full/,
    );
  });

  it("rejects --batch together with a path", async () => {
    const { config, list } = await setUp(["good"]);

    await expect(runWikiIngest(config, ["x.md", "--batch", list])).rejects.toThrow(
      /cannot be combined/,
    );
  });
});
