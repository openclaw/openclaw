import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { deferred } from "./deferred.test-helpers.js";
import { ingestMemoryWikiSource } from "./ingest.js";
import { withMemoryWikiVaultMutation } from "./mutation-coordinator.js";
import { createMemoryWikiTestHarness, observeKeyedQueueEnqueue } from "./test-helpers.js";

const { createTempDir, createVault } = createMemoryWikiTestHarness();
async function sourceFixture(filename = "meeting-notes.txt", content = "hello from source\n") {
  const rootDir = await createTempDir("memory-wiki-ingest-");
  const inputPath = path.join(rootDir, filename);
  const { config, read } = await createVault({ rootDir: path.join(rootDir, "vault") });
  await fs.writeFile(inputPath, content, "utf8");
  const ingest = () =>
    ingestMemoryWikiSource({ config, inputPath, nowMs: Date.UTC(2026, 3, 5, 12) });
  return { config, inputPath, ingest, read };
}

describe("ingestMemoryWikiSource", () => {
  it("preserves the imported page across invalid source files and retry", async () => {
    const content = "\uFEFFNotes: café, 東京, 🦞\n";
    const { config, inputPath, ingest, read } = await sourceFixture("meeting-notes.txt", content);
    const result = await ingest();
    expect(result).toMatchObject({
      pageId: "source.meeting-notes",
      pagePath: "sources/meeting-notes.md",
    });
    expect(result.indexUpdatedFiles.length).toBeGreaterThan(0);
    const pagePath = path.join(config.vault.path, result.pagePath);
    const original = await fs.readFile(pagePath);
    expect(original.toString("utf8")).toContain(content);
    expect(original.toString("utf8")).toContain(`## Content\n\`\`\`text\n${content}\n\`\`\``);
    expect(original.toString("utf8")).toContain(`- Bytes: ${Buffer.byteLength(content)}`);
    expect(original.toString("utf8")).toContain(
      `---\npageType: source\nid: source.meeting-notes\ntitle: meeting notes\nsourceType: local-file\nsourcePath: ${inputPath}\ningestedAt: 2026-04-05T12:00:00.000Z\nupdatedAt: 2026-04-05T12:00:00.000Z\nstatus: active\n---`,
    );
    await expect(read("index.md")).resolves.toContain("[meeting notes](sources/meeting-notes.md)");

    await fs.writeFile(inputPath, Buffer.concat([Buffer.alloc(4096, 0x61), Buffer.from([0])]));
    await expect(ingest()).rejects.toThrow(/binary file/);
    expect(await fs.readFile(pagePath)).toEqual(original);

    for (const bytes of [
      Buffer.from([0xff, 0x41]),
      Buffer.from([0xe2, 0x82]),
      Buffer.from([0xed, 0xa0, 0x80]),
      Buffer.concat([Buffer.from("valid UTF-8 café then Latin-1: "), Buffer.from([0xe9])]),
      undefined,
    ]) {
      await fs.rm(inputPath, { recursive: true });
      await (bytes ? fs.writeFile(inputPath, bytes) : fs.mkdir(inputPath));
      await expect(ingest()).rejects.toThrow(bytes ? /UTF-8/ : /regular.*file/);
      expect(await fs.readFile(pagePath)).toEqual(original);
      const actual = bytes ? fs.readFile(inputPath) : fs.readdir(inputPath);
      await expect(actual).resolves.toEqual(bytes ?? []);
    }
    await fs.rm(inputPath, { recursive: true });
    await fs.writeFile(inputPath, content, "utf8");
    expect((await ingest()).created).toBe(false);
    expect(await fs.readFile(pagePath, "utf8")).toContain(content);
  });

  it("ingests a source with many backtick runs without losing its content", async () => {
    const content = "`x".repeat(1_000_000) + "\n````\n";
    const { ingest, read } = await sourceFixture("backticks.txt", content);
    const result = await ingest();
    expect(result).toMatchObject({
      pagePath: "sources/backticks.md",
      bytes: 2_000_006,
      created: true,
    });
    expect(result.indexUpdatedFiles.length).toBeGreaterThan(0);
    const page = await read(result.pagePath);
    expect(page).toContain(
      ["## Content", "`````text", content, "`````", "", "## Notes"].join("\n"),
    );
    await expect(read("index.md")).resolves.toContain("[backticks](sources/backticks.md)");
  });

  it("queues behind a held vault mutation instead of writing mid-transaction", async () => {
    const { config, ingest: startIngest } = await sourceFixture();
    const pagePath = path.join(config.vault.path, "sources", "meeting-notes.md");
    const lockEntered = deferred();
    const releaseLock = deferred();
    const holder = withMemoryWikiVaultMutation(config.vault.path, async () => {
      lockEntered.resolve();
      await releaseLock.promise;
    });
    await lockEntered.promise;
    const ingestQueued = deferred();
    const enqueueSpy = observeKeyedQueueEnqueue(() => ingestQueued.resolve());
    let ingest: ReturnType<typeof ingestMemoryWikiSource> | undefined;
    try {
      ingest = startIngest();
      await ingestQueued.promise;
      await expect(fs.access(pagePath)).rejects.toThrow();

      releaseLock.resolve();
      const result = await ingest;
      await holder;
      expect(result.created).toBe(true);
      await expect(fs.readFile(pagePath, "utf8")).resolves.toContain("hello from source");
    } finally {
      releaseLock.resolve();
      enqueueSpy.mockRestore();
      await Promise.allSettled([holder, ...(ingest ? [ingest] : [])]);
    }
  });

  it("refuses to overwrite an ingested page from a different source until a distinct title is passed", async () => {
    const rootDir = await createTempDir("memory-wiki-ingest-collision-");
    const [dirA, dirB] = [path.join(rootDir, "project-a"), path.join(rootDir, "project-b")];
    await Promise.all([fs.mkdir(dirA, { recursive: true }), fs.mkdir(dirB, { recursive: true })]);
    const [fileA, fileB, fileATxt, fileOther] = [
      path.join(dirA, "notes.md"),
      path.join(dirB, "notes.md"),
      path.join(dirA, "notes.txt"),
      path.join(dirB, "release.md"),
    ];
    await Promise.all([
      fs.writeFile(fileA, "alpha source body\n", "utf8"),
      fs.writeFile(fileB, "beta source body\n", "utf8"),
      fs.writeFile(fileATxt, "txt source body\n", "utf8"),
      fs.writeFile(fileOther, "other file body\n", "utf8"),
    ]);
    const { config, read } = await createVault({ rootDir: path.join(rootDir, "vault") });
    const run = (inputPath: string, title?: string) =>
      ingestMemoryWikiSource({ config, inputPath, title, nowMs: Date.UTC(2026, 3, 5, 12) });

    expect(await run(fileA)).toMatchObject({ pagePath: "sources/notes.md", created: true });
    const originalPage = await read("sources/notes.md");
    const originalLog = await read(".openclaw-wiki/log.jsonl");

    for (const [inputPath, title] of [[fileB], [fileATxt], [fileOther, "notes"]] as const) {
      await expect(run(inputPath, title)).rejects.toThrow(
        /Refusing to overwrite existing wiki page sources\/notes\.md.*--title/,
      );
      expect(await read("sources/notes.md")).toBe(originalPage);
      expect(await read(".openclaw-wiki/log.jsonl")).toBe(originalLog);
    }

    expect(await run(fileB, "Project B Notes")).toMatchObject({
      pagePath: "sources/project-b-notes.md",
      created: true,
    });
    expect(await read("sources/notes.md")).toBe(originalPage);
    expect(await read("sources/project-b-notes.md")).toContain("beta source body");

    if (process.platform !== "win32") {
      const aliasPath = path.join(rootDir, "notes-alias.md");
      await fs.symlink(fileA, aliasPath);
      await fs.writeFile(fileA, "alpha refreshed via symlink\n", "utf8");
      expect((await run(aliasPath, "notes")).created).toBe(false);
      expect(await read("sources/notes.md")).toContain("alpha refreshed via symlink");
    }
  });

  it.each([
    ["manual markdown", "# Handcrafted Notes\n\nKeep me.\n"],
    ["empty file", ""],
    ["malformed frontmatter", "---\n: [unclosed\n---\n\nKeep me.\n"],
    [
      "bridge page",
      "---\npageType: source\nid: source.manual\ntitle: Manual\nsourceType: bridge\nsourcePath: /tmp/bridge.md\n---\n",
    ],
  ])(
    "refuses to overwrite a pre-existing %s at the target source path",
    async (_label, content) => {
      const rootDir = await createTempDir("memory-wiki-ingest-existing-");
      const inputPath = path.join(rootDir, "manual.md");
      await fs.writeFile(inputPath, "incoming local file\n", "utf8");
      const { config, read } = await createVault({
        rootDir: path.join(rootDir, "vault"),
        initialize: true,
      });
      await fs.writeFile(path.join(config.vault.path, "sources", "manual.md"), content, "utf8");

      await expect(
        ingestMemoryWikiSource({ config, inputPath, nowMs: Date.UTC(2026, 3, 5, 12) }),
      ).rejects.toThrow(
        /Refusing to overwrite existing wiki page sources\/manual\.md.*not a local-file/,
      );
      expect(await read("sources/manual.md")).toBe(content);
    },
  );

  it.skipIf(process.platform === "win32")(
    "preserves significant whitespace in sourcePath for same-file refresh and collision checks",
    async () => {
      const rootDir = await createTempDir("memory-wiki-ingest-ws-");
      const trailingSpaceFile = path.join(rootDir, "notes.md ");
      const trimmedFile = path.join(rootDir, "notes.md");
      await fs.writeFile(trailingSpaceFile, "trailing space v1\n", "utf8");
      await fs.writeFile(trimmedFile, "trimmed filename body\n", "utf8");
      const { config, read } = await createVault({ rootDir: path.join(rootDir, "vault") });

      expect(
        await ingestMemoryWikiSource({
          config,
          inputPath: trailingSpaceFile,
          title: "Notes",
          nowMs: Date.UTC(2026, 3, 5, 12),
        }),
      ).toMatchObject({ pagePath: "sources/notes.md", created: true });

      await fs.writeFile(trailingSpaceFile, "trailing space v2\n", "utf8");
      expect(
        await ingestMemoryWikiSource({
          config,
          inputPath: trailingSpaceFile,
          title: "Notes",
          nowMs: Date.UTC(2026, 3, 5, 13),
        }),
      ).toMatchObject({ pagePath: "sources/notes.md", created: false });
      const refreshedPage = await read("sources/notes.md");
      expect(refreshedPage).toContain("trailing space v2");

      await expect(
        ingestMemoryWikiSource({
          config,
          inputPath: trimmedFile,
          title: "Notes",
          nowMs: Date.UTC(2026, 3, 5, 14),
        }),
      ).rejects.toThrow(/Refusing to overwrite existing wiki page sources\/notes\.md.*--title/);
      expect(await read("sources/notes.md")).toBe(refreshedPage);
    },
  );
});
