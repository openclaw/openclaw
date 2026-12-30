import fs from "node:fs/promises";
import path from "node:path";
import { __setFsSafeTestHooksForTest } from "@openclaw/fs-safe/test-hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { compileMemoryWikiVault } from "./compile.js";
import { loadMemoryWikiCompiledCache } from "./compiled-cache.js";
import { buildDigestCandidatePaths } from "./query-scoring.js";
import { getMemoryWikiPage, searchMemoryWiki } from "./query.js";
import { createMemoryWikiTestHarness } from "./test-helpers.js";

const { createVault } = createMemoryWikiTestHarness();

const chmodFaultUnavailable = process.platform === "win32" || process.getuid?.() === 0;

afterEach(() => {
  __setFsSafeTestHooksForTest(undefined);
  vi.restoreAllMocks();
});

function sortedPaths(results: Array<{ path?: string }>): string[] {
  return results
    .map((result) => result.path ?? "")
    .toSorted((left, right) => left.localeCompare(right));
}

function recordPageOpens() {
  const opened: string[] = [];
  __setFsSafeTestHooksForTest({
    beforeOpen: (filePath) => {
      if (filePath.endsWith(".md")) {
        opened.push(path.basename(filePath));
      }
    },
  });
  return opened;
}

async function createReadVault() {
  const vault = await createVault({
    initialize: true,
    config: { search: { backend: "local", corpus: "wiki" } },
  });
  const relativePath = "sources/alpha.md";
  const targetPath = await vault.page(
    relativePath,
    { pageType: "source", id: "source.alpha", title: "Alpha" },
    "# Alpha\n\nreadable line\n",
  );
  return {
    ...vault,
    targetPath,
    relativePath,
    get: (lookup: string, fromLine?: number, lineCount?: number) =>
      getMemoryWikiPage({ config: vault.config, lookup, fromLine, lineCount }),
    search: (query: string, maxResults?: number) =>
      searchMemoryWiki({ config: vault.config, query, maxResults }),
  };
}

describe("wiki query page reads", () => {
  it.each(["NFC", "NFD"] as const)(
    "matches canonically equivalent %s text in live pages and compiled metadata",
    async (form) => {
      const { page, config } = await createVault({
        initialize: true,
        config: {
          search: { backend: "local", corpus: "wiki" },
          render: { createDashboards: false },
        },
      });
      const search = (query: string) => searchMemoryWiki({ config, query });
      const text = "Café 한국어".normalize(form);
      const query = "한국어 CAFÉ".normalize(form === "NFC" ? "NFD" : "NFC");
      const paths = ["title", "alias", "claim", "body"].map((field) => `entities/${field}.md`);
      for (const field of ["title", "alias", "claim", "body"]) {
        await page(
          `entities/${field}.md`,
          {
            pageType: "entity",
            id: `entity.${field}`,
            title: field === "title" ? text : "Neutral",
            ...(field === "alias" ? { aliases: [text] } : {}),
            ...(field === "claim"
              ? { claims: [{ id: "claim.observation", text, status: "supported" }] }
              : {}),
          },
          `# Neutral\n\n${field === "body" ? text : "Ordinary context."}\n`,
        );
      }
      const live = await search(query);
      expect(sortedPaths(live)).toEqual(paths.toSorted());
      expect(live.find((result) => result.path === "entities/title.md")?.title).toBe(text);
      for (const field of ["claim", "body"]) {
        expect(live.find((result) => result.path === `entities/${field}.md`)?.snippet).toBe(text);
      }

      await compileMemoryWikiVault(config);
      const snapshot = await loadMemoryWikiCompiledCache(config);
      if (!snapshot) {
        throw new Error("Expected a compiled Wiki snapshot");
      }
      expect(
        buildDigestCandidatePaths({ snapshot, query, maxResults: 10, mode: "auto" }).toSorted(),
      ).toEqual(paths.filter((candidate) => candidate !== "entities/body.md").toSorted());
      await expect(search(query)).resolves.toEqual(live);
      await expect(search("Ordinary context")).resolves.toHaveLength(3);
      await expect(search("NeverRecordedNebula")).resolves.toEqual([]);
    },
  );

  it("shows the matching line in a search snippet after a carriage return", async () => {
    const { search, targetPath } = await createReadVault();
    await fs.writeFile(
      targetPath,
      "# Report\r" + "x".repeat(750) + "\rCopperleaf is ready.\rOther notes.",
    );
    expect(await search("Copperleaf")).toMatchObject([{ snippet: "Copperleaf is ready." }]);
  });

  it.each(["large", "hardlinked"] as const)(
    "keeps exact, basename and ID reads equivalent for a %s page",
    async (kind) => {
      const { rootDir, get, targetPath, relativePath } = await createReadVault();
      if (kind === "large") {
        await fs.appendFile(targetPath, ("x".repeat(1023) + "\n").repeat(16 * 1024));
      } else {
        await fs.link(targetPath, path.join(rootDir, "_attachments", "alpha-link.md"));
      }
      for (const lookup of [relativePath, "alpha", "source.alpha"]) {
        await expect(get(lookup, 4, 1)).resolves.toMatchObject({
          path: relativePath,
          content: "readable line",
        });
      }
    },
  );

  it.each([
    ["\r# Report\r\r", "status", "\r"],
    ["\r# Report\r", "status", "\r"],
    ["\r# Report\r\r", "id", "\r"],
    ["\r# Report\r\r", "title", "\r"],
    ["", "status", "\r\r# Report\r"],
  ])("keeps Markdown between CR thematic breaks (%j, %s, %j)", async (before, key, after) => {
    const { get, search, targetPath, relativePath } = await createReadVault();
    const text = key + ": Copperleaf is ready.";
    await fs.writeFile(targetPath, "---\r" + before + text + after + "\r---\r");
    await expect(get(relativePath)).resolves.toMatchObject({
      content: expect.stringContaining(text),
    });
    await expect(search("Copperleaf")).resolves.toMatchObject([
      { path: relativePath, snippet: text },
    ]);
  });

  it.each([
    "# Release handoff\rid: TICKET-417\rtitle: Ship checklist\rstatus: Copperleaf is ready.\r",
    "\rid: TICKET-417\rstatus: Copperleaf is ready.\r",
    "id: TICKET-417\rstatus: Copperleaf is ready.",
    "\rid: source.report\rstatus: Copperleaf is ready.\r",
    "\rid: TICKET-417\rpageType: source\rstatus: Copperleaf is ready.\r",
    "id: import-42",
    "id: import-42\r# Imported report\rtitle: Report\r\rstatus: active",
    "# Imported report\rid: import-42\rtitle: Report\r\rstatus: active",
    "# Imported\r# Metadata\rid: import-43",
    "# Imported\r# Metadata\rid: import-43\rpageType: source",
    "# Release handoff\rid: source.ticket-417\rtitle: Ship checklist\rstatus: Copperleaf is ready.",
    "\r# Metadata\r\rid: source.report\rtitle: Report\rstatus: active\r",
    "# Release handoff\r\rid: TICKET-417\rtitle: Ship checklist\rstatus: Copperleaf is ready.\r",
    "# Release handoff\r## Checklist\r\rid: TICKET-417\rtitle: Ship checklist\rstatus: Copperleaf is ready.\r",
    "# Release handoff\r\n\r\nid: TICKET-417\rtitle: Ship checklist\rstatus: Copperleaf is ready.\r",
    "\r\n# Release handoff\rid: TICKET-417\rtitle: Ship checklist\rstatus: Copperleaf is ready.\r",
    "\r# Release handoff\r\rid: TICKET-417\rtitle: Ship checklist\rstatus: Copperleaf is ready.\r",
    "\r# Notes\r\rid: source.imported\r",
    "# import\rstatus: active",
    "\r# Report\r\rtitle: Copperleaf\rstatus: ready\r",
  ])("keeps ambiguous CR sections in the body (%j)", async (section) => {
    const { get, targetPath, relativePath } = await createReadVault();
    const raw = "---\r" + section + "\r---\rBody";
    await fs.writeFile(targetPath, raw);
    await expect(get(relativePath)).resolves.toMatchObject({
      content: raw.replaceAll("\r\n", "\n").replaceAll("\r", "\n"),
    });
  });

  it.each([
    ["import-42", "id: import-42\rpageType: source"],
    ["source.imported", "id: source.imported"],
    ["person.alice", "id: person.alice\rpageType: person"],
  ])("looks up a CR wiki page without a title by ID %s", async (id, header) => {
    const { get, targetPath } = await createReadVault();
    await fs.writeFile(targetPath, "---\r" + header + "\r---\rBody");
    await expect(get(id)).resolves.toMatchObject({ content: "Body" });
  });

  it("reads an explicitly typed CR wiki page without an ID", async () => {
    const { get, targetPath, relativePath } = await createReadVault();
    await fs.writeFile(targetPath, "---\rpageType: source\rtitle: Alice\r---\r# Alice");
    await expect(get(relativePath)).resolves.toMatchObject({ title: "Alice", content: "# Alice" });
  });

  it("reads a CR wiki header with a custom ID and explicit page type", async () => {
    const { get, targetPath } = await createReadVault();
    await fs.writeFile(
      targetPath,
      "---\rid: import-42\rpageType: source\r# Imported report\rtitle: Report\r\rstatus: active\r---\rBody",
    );
    await expect(get("import-42")).resolves.toMatchObject({ title: "Report", content: "Body" });
  });

  it.each(["\n", "\r\n"])("reads a wiki header with a leading YAML comment (%j)", async (eol) => {
    const { get, targetPath, relativePath } = await createReadVault();
    await fs.writeFile(
      targetPath,
      "---\r\r# Metadata\r\rid: source.report\rtitle: Report\rstatus: active\r\r---\rBody".replaceAll(
        "\r",
        eol,
      ),
    );
    await expect(get(relativePath)).resolves.toMatchObject({ title: "Report", content: "Body" });
  });

  it.each(["\r\n", "\r", "\n"])(
    "reads IDs and claims after a dash-prefixed key with body-only snippets (%j)",
    async (eol) => {
      const { config, get, search, targetPath, relativePath } = await createReadVault();
      await fs.writeFile(
        targetPath,
        [
          "---",
          "tags: [example]",
          "---draft: true",
          "id: source.release",
          "title: Release checklist",
          "claims:",
          "  - id: claim.release",
          "    text: Ready to ship.",
          "---",
          eol === "\n" ? "# Release\rReady for review." : `# Release${eol}Ready for review.`,
        ].join(eol),
      );
      const page = { id: "source.release", title: "Release checklist", path: relativePath };
      await expect(get(page.id, 1, 1)).resolves.toMatchObject({
        ...page,
        content: "# Release",
        totalLines: 2,
      });
      await expect(search("example")).resolves.toMatchObject([{ ...page, snippet: "# Release" }]);
      await compileMemoryWikiVault(config);
      await expect(get("claim:claim.release")).resolves.toMatchObject(page);
    },
  );

  it("preserves compiled claim precedence over a matching canonical page path", async () => {
    const { page, config, get, relativePath } = await createReadVault();
    await page(
      "entities/claim-owner.md",
      {
        pageType: "entity",
        id: "entity.claim-owner",
        title: "Claim owner",
        claims: [{ id: relativePath, text: "A path-shaped claim ID.", status: "supported" }],
      },
      "# Claim owner\n\nClaim evidence.\n",
    );
    await compileMemoryWikiVault(config);
    await expect(get(relativePath)).resolves.toMatchObject({
      path: "entities/claim-owner.md",
      id: "entity.claim-owner",
    });
  });

  it("skips a compiled candidate replaced by directory state", async () => {
    const { rootDir, config, page, get, search, relativePath } = await createReadVault();
    const stalePath = path.join(rootDir, "entities", "stale.md");
    await page(
      "entities/stale.md",
      {
        pageType: "entity",
        title: "Alpha stale",
        claims: [{ id: "claim.stale", text: "Alpha evidence.", status: "supported" }],
      },
      "# Alpha stale\n",
    );
    await compileMemoryWikiVault(config);
    await fs.unlink(stalePath);
    await fs.mkdir(stalePath);
    const results = await search("Alpha");
    expect(results.some((result) => result.path === relativePath)).toBe(true);
    expect(results.some((result) => result.path === "entities/stale.md")).toBe(false);
    await expect(get("claim.stale")).resolves.toBeNull();
  });

  it("retains ID fallback when the canonical candidate is invalid", async () => {
    const { page, get, targetPath, relativePath } = await createReadVault();
    await fs.writeFile(targetPath, "---\npageType: [\n---\n");
    await page(
      "sources/fallback.md",
      { pageType: "source", id: relativePath, title: "Fallback" },
      "# Fallback\n",
    );
    await expect(get(relativePath)).resolves.toMatchObject({
      path: "sources/fallback.md",
    });
  });

  it.each(["exact", "search"] as const)(
    "rejects a compiled or exact page swapped outside the vault during %s reads",
    async (route) => {
      const { config, get, search, targetPath, relativePath } = await createReadVault();
      const outside = await createReadVault();
      await fs.writeFile(outside.targetPath, "# Alpha\n\noutside-vault marker\n");
      if (route === "search") {
        await compileMemoryWikiVault(config);
      }
      await fs.unlink(targetPath);
      await fs.symlink(outside.targetPath, targetPath);
      const read = route === "search" ? search("Alpha") : get(relativePath);

      await expect(read).rejects.toMatchObject({
        name: "FsSafeError",
        code: expect.stringMatching(/symlink|path-mismatch/u),
      });
    },
  );

  it("keeps whole-vault searches and id lookups off the calling thread (#166304)", async () => {
    const { page, get, search, relativePath } = await createReadVault();
    await page(
      "concepts/beta.md",
      { pageType: "concept", id: "concept.beta", title: "Beta" },
      "# Beta\n\nanother readable line\n",
    );
    const opened = recordPageOpens();

    const results = await search("readable line");
    expect(opened).toEqual([]);
    await expect(get("source.alpha")).resolves.toMatchObject({
      path: relativePath,
    });
    await expect(get("absent")).resolves.toBeNull();

    expect(sortedPaths(results)).toEqual(["concepts/beta.md", relativePath]);
    expect(opened).toEqual(["alpha.md"]);
  });

  it.skipIf(chmodFaultUnavailable)(
    "reads only compiled metadata candidates for distributed query tokens",
    async () => {
      const { rootDir, config, page, search, relativePath } = await createReadVault();
      await page(
        relativePath,
        {
          pageType: "source",
          id: "source.quartz",
          title: "Cobalt",
          aliases: ["amber"],
          questions: ["lantern"],
        },
        "# Cobalt\n\nSelected evidence.\n",
      );
      const unrelatedPath = path.join(rootDir, "sources", "unrelated.md");
      await page("sources/unrelated.md", { pageType: "source", title: "Unrelated" });
      const query = "cobalt quartz amber lantern";
      const liveResults = await search(query, 1);
      expect(liveResults[0]?.path).toBe(relativePath);
      await compileMemoryWikiVault(config);
      await fs.chmod(unrelatedPath, 0o000);

      try {
        await expect(search(query, 1)).resolves.toEqual(liveResults);
      } finally {
        await fs.chmod(unrelatedPath, 0o644);
      }
    },
  );

  it("backfills underfilled digest candidates from the rest of the vault", async () => {
    const { page, search, config, relativePath } = await createReadVault();
    await page(
      "sources/watch.md",
      { pageType: "source", id: "source.watch", title: "Watch", aliases: ["keeps watch"] },
      "# Watch\n\nNight shift.\n",
    );
    await page(
      "entities/keeper.md",
      { pageType: "entity", id: "entity.keeper", title: "Lantern Keeper" },
      "# Lantern Keeper\n\nKeeps the harbor ledger.\n",
    );
    await compileMemoryWikiVault(config);

    const results = await search("keeps", 10);

    expect(sortedPaths(results)).toEqual(["entities/keeper.md", "sources/watch.md"]);
    expect(results.map((result) => result.path)).not.toContain(relativePath);
  });
});
