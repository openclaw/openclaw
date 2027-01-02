import fs from "node:fs/promises";
import path from "node:path";
import { replaceFileAtomic } from "openclaw/plugin-sdk/security-runtime";
import { describe, expect, it, vi } from "vitest";
import * as compiler from "./compile.js";
import { lintMemoryWikiVault } from "./lint.js";
import {
  renderWikiMarkdown,
  WIKI_RAW_SOURCE_MARKER,
  WIKI_RELATED_END_MARKER,
  WIKI_RELATED_START_MARKER,
} from "./markdown.js";
import { writeMemoryWikiSourceSyncState } from "./source-sync-state.js";
import { createMemoryWikiTestHarness } from "./test-helpers.js";
import * as vaultFiles from "./vault-page-write.js";

vi.mock("openclaw/plugin-sdk/security-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/security-runtime")>();
  return {
    ...actual,
    replaceFileAtomic: vi.fn(actual.replaceFileAtomic),
  };
});

const { createVault: createLintVault } = createMemoryWikiTestHarness();

function issueCodesForPath(
  result: Awaited<ReturnType<typeof lintMemoryWikiVault>>,
  pagePath: string,
): string[] {
  return result.issues
    .filter((issue) => issue.path === pagePath)
    .map((issue) => issue.code)
    .toSorted();
}

describe("lintMemoryWikiVault", () => {
  it("accepts unmanaged raw markdown source pages without page frontmatter", async () => {
    const { config, write } = await createLintVault();
    const raw = (title: string) =>
      `# ${title}\n\n${WIKI_RAW_SOURCE_MARKER}\n\nRaw source notes stay usable as source evidence.\n`;
    await write("sources/raw-alpha.md", raw("Raw Alpha Source"));
    await write(
      "sources/raw-native-frontmatter.md",
      `---\nid: note\n---\n\n${raw("Raw Native Frontmatter")}`,
    );
    await write(
      "sources/raw-native-frontmatter-copy.md",
      `---\nid: note\n---\n\n${raw("Raw Native Frontmatter Copy")}`,
    );

    const result = await lintMemoryWikiVault(config);

    const rawIssueCodes = issueCodesForPath(result, "sources/raw-alpha.md");
    expect(
      result.issuesByCategory.structure.filter((issue) => issue.path === "sources/raw-alpha.md"),
    ).toHaveLength(0);
    const nativeFrontmatterIssueCodes = issueCodesForPath(
      result,
      "sources/raw-native-frontmatter.md",
    );
    for (const codes of [rawIssueCodes, nativeFrontmatterIssueCodes]) {
      for (const code of ["missing-id", "missing-page-type", "stale-page"]) {
        expect(codes).not.toContain(code);
      }
    }
    expect(nativeFrontmatterIssueCodes).toContain("duplicate-id");
    expect(issueCodesForPath(result, "sources/raw-native-frontmatter-copy.md")).toContain(
      "duplicate-id",
    );
  });

  it.each([false, true])(
    "keeps malformed imported sources visible to structure lint (tracked truncation: %s)",
    async (tracked) => {
      const { config, write } = await createLintVault();
      const paths = ["sources/bridge.md", "sources/unsafe.md"] as const;
      if (tracked) {
        const body = `## Related\n${WIKI_RELATED_START_MARKER}\n- No related pages yet.\n${WIKI_RELATED_END_MARKER}\n`;
        for (const pagePath of paths) {
          await write(pagePath, body);
        }
        const entry = {
          sourcePath: "/tmp/input",
          sourceUpdatedAtMs: 1,
          sourceSize: 2,
          renderFingerprint: "tracked",
        };
        await writeMemoryWikiSourceSyncState(config.vault.path, {
          version: 1,
          entries: {
            bridge: { ...entry, group: "bridge", pagePath: paths[0] },
            unsafe: { ...entry, group: "unsafe-local", pagePath: paths[1] },
          },
        });
      } else {
        const notes = "## Notes\n<!-- openclaw:human:start -->\n<!-- openclaw:human:end -->";
        for (const [file, title, metadata] of [
          [
            paths[0],
            "Memory Bridge: Alpha",
            "Bridge Source\n- Workspace: `/tmp/workspace`\n- Relative path: `MEMORY.md`",
          ],
          [
            paths[1],
            "Unsafe Local Import: alpha.md",
            "Unsafe Local Source\n- Configured path: `/tmp/private`\n- Relative path: `alpha.md`",
          ],
        ] as const) {
          await write(file, `# ${title}\n\n## ${metadata}\n\n## Content\nalpha body\n\n${notes}`);
        }
      }
      const result = await lintMemoryWikiVault(config);
      for (const pagePath of paths) {
        expect(issueCodesForPath(result, pagePath)).toEqual(
          expect.arrayContaining(["missing-id", "missing-page-type"]),
        );
      }
    },
  );

  it.each([
    {
      name: "keeps path target matching case-sensitive",
      stem: "alpha-db",
      title: "Alpha Database",
      links: ["Alpha Database", "alpha-database", "syntheses/Alpha-DB", "Alpha-DB"],
      broken: ["syntheses/Alpha-DB", "Alpha-DB"],
    },
    {
      name: "preserves question marks in Obsidian title and slug wikilinks",
      stem: "roadmap",
      title: "Roadmap",
      links: [
        "Roadmap? v2",
        "roadmap? v2",
        "syntheses/roadmap?view=compact",
        "syntheses/roadmap.md?view=compact",
      ],
      broken: ["Roadmap? v2", "roadmap? v2"],
    },
  ])("$name", async ({ stem, title, links, broken }) => {
    const { config, page } = await createLintVault({
      config: { vault: { renderMode: "obsidian" } },
    });
    await page(
      "sources/links.md",
      { pageType: "source", id: "source.links", title: "Links" },
      "# Links\n\n" + links.map((target) => `[[${target}]]`).join("\n"),
    );
    await page(`syntheses/${stem}.md`, {
      pageType: "synthesis",
      id: `synthesis.${stem}`,
      title,
      sourceIds: ["source.links"],
    });
    const result = await lintMemoryWikiVault(config);
    expect(
      result.issues
        .filter((issue) => issue.code === "broken-wikilink")
        .map((issue) => issue.message),
    ).toEqual(broken.map((target) => `Broken wikilink target \`${target}\`.`));
  });

  it.each([
    ["[[Plan]]", "Plan!"],
    ["[[./Plan?rev=1]]", "Plan!"],
    ["[[./Plan?rev=1]]", "Plan?rev=1"],
    ["[[/Plan?rev=1]]", "Plan!"],
    ["[[Plan.md #Intro]]", "Plan MD"],
  ])("prefers the exact file over a title alias for %s", async (link, title) => {
    const { config, page, read } = await createLintVault();
    await page("entities/Plan.md", {
      pageType: "entity",
      id: "entity.schedule",
      title: "Schedule",
    });
    await page("entities/task.md", { pageType: "entity", id: "entity.task", title });
    await page(
      "sources/indexer.md",
      { pageType: "source", id: "source.indexer", title: "Indexer" },
      `# Indexer\n\n${link}\n`,
    );
    await lintMemoryWikiVault(config);
    expect(await read("entities/Plan.md")).toContain("Indexer");
    expect(await read("entities/task.md")).not.toContain("Indexer");
  });

  it
    .skipIf(process.platform === "win32")
    .each(["Roadmap? V2.md", "entities/Roadmap? V2.md", "entities/Roadmap? V2"])(
    "keeps a question mark in the exact wikilink %s",
    async (target) => {
      const { config, page, read } = await createLintVault();
      await page("entities/Roadmap.md", {
        pageType: "entity",
        id: "entity.overview",
        title: "Overview",
      });
      await page("entities/Roadmap? V2.md", {
        pageType: "entity",
        id: "entity.next",
        title: "Roadmap? V2",
      });
      await page(
        "sources/indexer.md",
        { pageType: "source", id: "source.indexer", title: "Indexer" },
        `# Indexer\n\n[[${target}]]\n`,
      );
      const result = await lintMemoryWikiVault(config);
      expect(issueCodesForPath(result, "sources/indexer.md")).not.toContain("broken-wikilink");
      expect(await read("entities/Roadmap? V2.md")).toContain("Indexer");
      expect(await read("entities/Roadmap.md")).not.toContain("Indexer");
    },
  );

  it("matches extensionless links to stored IDs ending in .md", async () => {
    const { config, page, read } = await createLintVault();
    await page("entities/milestone.md", {
      pageType: "entity",
      id: "entity.roadmap.md",
      title: "Milestone",
    });
    await page(
      "sources/indexer.md",
      { pageType: "source", id: "source.indexer", title: "Indexer" },
      "# Indexer\n\n[[ENTITY.ROADMAP]]\n",
    );
    const result = await lintMemoryWikiVault(config);
    expect(await read("entities/milestone.md")).toContain("Indexer");
    expect(issueCodesForPath(result, "sources/indexer.md")).not.toContain("broken-wikilink");
  });

  it.each(["Alpha-Database.md", "./Alpha-Database.md"])(
    "keeps the imported slug for %s after a case-only filename miss",
    async (link) => {
      const { config, page, read } = await createLintVault();
      await page("sources/imported.md", {
        pageType: "source",
        id: "source.imported",
        title: "Import",
        sourcePath: "inbox/docs/Alpha Database.md",
      });
      await page("entities/alpha-database.md", {
        pageType: "entity",
        id: "entity.archive",
        title: "Archive",
      });
      await page(
        "sources/indexer.md",
        { pageType: "source", id: "source.indexer", title: "Indexer" },
        "# Indexer\n\n[[" + link + "]]\n",
      );
      const result = await lintMemoryWikiVault(config);
      expect(issueCodesForPath(result, "sources/indexer.md")).not.toContain("broken-wikilink");
      expect(await read("entities/alpha-database.md")).not.toContain("Indexer");
    },
  );

  it.each([
    ["PLAN.md", "Plan!", "Plan."],
    ["PLAN.md", "Plan", "Plan"],
    ["PLAN", "Plan", "Plan"],
    ["PLAN", "Plan!", "Plan."],
    ["Plan", "Plan", "Plan", "Plan .md", "plan .md"],
    ["Plan", "Plan", "Plan", "Plan .md", "plan.md"],
    ["Plan", "Plan", "Plan", "Plan .md", "Plan  .md"],
    ["PLAN", "Plan", "Plan", "Plan .md", "plan .md"],
    ["PLAN", "Plan!", "Plan.", "Plan .md", "plan.md"],
    ["PLAN .md", "Plan", "Plan", "Plan.md", "plan .md"],
    ["PLAN.md", "Plan", "Plan", "Plan .md", "plan .md"],
  ])(
    "keeps %s off ambiguous files with title %s",
    async (link, title, otherTitle, first = "Plan.md", second = "plan.md") => {
      const entity = "entities/" + first;
      const concept = "concepts/" + second;
      const { config, page, read } = await createLintVault();
      await page(entity, { pageType: "entity", id: "entity.work", title });
      await page(concept, { pageType: "concept", id: "concept.plan", title });
      await page(
        "sources/indexer.md",
        { pageType: "source", id: "source.indexer", title: "Indexer" },
        "# Indexer\n\n[[" + link + "]]\n",
      );
      const result = await lintMemoryWikiVault(config);
      expect(issueCodesForPath(result, "sources/indexer.md")).toContain("broken-wikilink");
      expect(await read(entity)).not.toContain("Indexer");
      expect(await read(concept)).not.toContain("Indexer");

      await page("syntheses/spec.md", {
        pageType: "synthesis",
        id: "synthesis.spec",
        title: otherTitle,
      });
      const withTitle = await lintMemoryWikiVault(config);
      expect(issueCodesForPath(withTitle, "sources/indexer.md")).not.toContain("broken-wikilink");
      expect(await read("syntheses/spec.md")).toContain("Indexer");
      expect(await read(entity)).not.toContain("Indexer");
      expect(await read(concept)).not.toContain("Indexer");
    },
  );

  it.each([
    ["Alpha-Database", "Alpha Database", "Spec", "entities/alpha-database.md"],
    ["Alpha-Database.md", "Archive", "Alpha Database", "syntheses/spec.md"],
  ])(
    "keeps the unique title slug for %s with identical basenames",
    async (link, entityTitle, specTitle, target) => {
      const { config, page, read } = await createLintVault();
      await page("entities/alpha-database.md", {
        pageType: "entity",
        id: "entity.archive",
        title: entityTitle,
      });
      await page("concepts/alpha-database.md", {
        pageType: "concept",
        id: "concept.other",
        title: "Other",
      });
      await page("syntheses/spec.md", {
        pageType: "synthesis",
        id: "synthesis.spec",
        title: specTitle,
      });
      await page(
        "sources/indexer.md",
        { pageType: "source", id: "source.indexer", title: "Indexer" },
        `# Indexer\n\n[[${link}]]\n`,
      );
      const result = await lintMemoryWikiVault(config);
      expect(issueCodesForPath(result, "sources/indexer.md")).not.toContain("broken-wikilink");
      for (const file of ["entities/alpha-database.md", "syntheses/spec.md"]) {
        expect((await read(file)).includes("Indexer")).toBe(file === target);
      }
      expect(await read("concepts/alpha-database.md")).not.toContain("Indexer");
    },
  );

  it.skipIf(process.platform === "win32").each([
    ["./Roadmap? v2", "entities/Roadmap? V2.md", "Archive"],
    ["./Roadmap? v2.md", "entities/Roadmap? V2.md", "Archive"],
    ["Roadmap?V2#Next", "entities/roadmap?v2.md", "Archive"],
    ["Roadmap?V2#Next", "entities/roadmap?v2.md", "Roadmap?V2"],
  ])("keeps %s on the matching title when %s is titled %s", async (link, file, title) => {
    const { config, page, read } = await createLintVault();
    await page("entities/Roadmap.md", {
      pageType: "entity",
      id: "entity.overview",
      title: "Overview",
    });
    await page(file, {
      pageType: "entity",
      id: "entity.next",
      title,
    });
    await page("entities/milestone.md", {
      pageType: "entity",
      id: "entity.milestone",
      title: "Roadmap? V2",
    });
    await page(
      "sources/indexer.md",
      { pageType: "source", id: "source.indexer", title: "Indexer" },
      "# Indexer\n\n[[" + link + "]]\n",
    );
    const result = await lintMemoryWikiVault(config);
    expect(await read("entities/Roadmap.md")).not.toContain("Indexer");
    expect(await read(file)).not.toContain("Indexer");
    expect(await read("entities/milestone.md")).toContain("Indexer");
    expect(issueCodesForPath(result, "sources/indexer.md")).not.toContain("broken-wikilink");
  });

  it("keeps a title slug distinct from an explicitly linked dashboard", async () => {
    const { config, page, read } = await createLintVault();
    await page("entities/contradictions.md", {
      pageType: "entity",
      id: "entity.contradictions",
      title: "Contradictions!",
    });
    await page(
      "sources/indexer.md",
      { pageType: "source", id: "source.indexer", title: "Indexer" },
      "# Indexer\n\n[[CONTRADICTIONS.md]]\n[[reports/contradictions.md]]\n",
    );
    const result = await lintMemoryWikiVault(config);
    expect(await read("entities/contradictions.md")).toContain("Indexer");
    expect(issueCodesForPath(result, "sources/indexer.md")).not.toContain("broken-wikilink");
  });

  it("keeps a title backlink after lint creates a report with the same name", async () => {
    const { config, page, read } = await createLintVault();
    await page("entities/checklist.md", {
      pageType: "entity",
      id: "entity.checklist",
      title: "Lint",
    });
    await page(
      "sources/indexer.md",
      { pageType: "source", id: "source.indexer", title: "Indexer" },
      "# Indexer\n\n[[lint]]\n",
    );
    await lintMemoryWikiVault(config);
    expect(await read("entities/checklist.md")).toContain("Indexer");
    await lintMemoryWikiVault(config);
    expect(await read("entities/checklist.md")).toContain("Indexer");
  });

  it("matches declared aliases literally without accepting a different spelling by slug", async () => {
    const { config, page, read } = await createLintVault();
    await page("entities/calendar.md", {
      pageType: "entity",
      id: "entity.calendar",
      title: "Schedule",
      aliases: ["alpha-beta"],
    });
    await page(
      "sources/indexer.md",
      { pageType: "source", id: "source.indexer", title: "Indexer" },
      "# Indexer\n\n[[Alpha_Beta]]\n",
    );
    const result = await lintMemoryWikiVault(config);
    expect(issueCodesForPath(result, "sources/indexer.md")).toContain("broken-wikilink");
    expect(await read("entities/calendar.md")).not.toContain("Indexer");
  });

  it("keeps the case of qualified stems with spaces before the extension", async () => {
    const { config, page, read } = await createLintVault();
    await page("entities/Plan .md", { pageType: "entity", id: "entity.upper", title: "Upper" });
    await page("entities/plan.md", { pageType: "entity", id: "entity.lower", title: "Lower" });
    await page(
      "sources/indexer.md",
      { pageType: "source", id: "source.indexer", title: "Indexer" },
      "# Indexer\n\n[[entities/Plan]]\n",
    );
    const result = await lintMemoryWikiVault(config);
    expect(issueCodesForPath(result, "sources/indexer.md")).not.toContain("broken-wikilink");
    expect(await read("entities/Plan .md")).toContain("Indexer");
    expect(await read("entities/plan.md")).not.toContain("Indexer");
  });

  it.each(["?", "#"])("preserves literal %s in imported Markdown suffixes", async (mark) => {
    const { config, page } = await createLintVault();
    await page("sources/imported-note.md", {
      pageType: "source",
      id: "source.imported",
      sourcePath: "inbox/docs/Plan" + mark + "draft.md",
      title: "Draft",
    });
    const suffix = encodeURIComponent(mark) + "draft.md";
    await page(
      "entities/indexer.md",
      { pageType: "entity", id: "entity.indexer", title: "Indexer" },
      "# Indexer\n\n[Draft](../docs/Plan" + suffix + ") [Wrong](../docs/plan" + suffix + ")\n",
    );
    const result = await lintMemoryWikiVault(config);
    expect(
      result.issues
        .filter((issue) => issue.code === "broken-wikilink")
        .map((issue) => issue.message),
    ).toEqual([`Broken wikilink target \`docs/plan${mark}draft.md\`.`]);
  });

  it.each(["inbox/docs/plan.md", "inbox/docs/plan", "inbox/docs/plan .md"])(
    "validates imported path suffixes of %s with an optional extension",
    async (sourcePath) => {
      const { config, page } = await createLintVault();
      await page("sources/imported-note.md", {
        pageType: "source",
        id: "source.imported",
        sourcePath,
        title: "alpha",
      });
      await page(
        "entities/indexer.md",
        { pageType: "entity", id: "entity.indexer", title: "Indexer" },
        "# Indexer\n\n[[docs/plan]] [[docs/plan.md]] [[docs/Plan.md]]\n",
      );
      const result = await lintMemoryWikiVault(config);
      expect(
        result.issues
          .filter((issue) => issue.code === "broken-wikilink")
          .map((issue) => issue.message),
      ).toEqual(["Broken wikilink target `docs/Plan.md`."]);
    },
  );

  it("does not treat the hash in a stored title or alias as a link fragment", async () => {
    const { config, page, read } = await createLintVault();
    await page("entities/c-language.md", { pageType: "entity", id: "entity.c", title: "C" });
    await page("entities/csharp-language.md", {
      pageType: "entity",
      id: "entity.cs",
      title: "C#",
      aliases: ["C# language"],
    });
    await page(
      "sources/indexer.md",
      { pageType: "source", id: "source.indexer", title: "Indexer" },
      "# Indexer\n\n[[C#Intro]]\n",
    );
    await lintMemoryWikiVault(config);
    expect(await read("entities/c-language.md")).toContain("Indexer");
    expect(await read("entities/csharp-language.md")).not.toContain("Indexer");
  });

  it("checks which case-distinct folder a Markdown link opens", async ({ skip }) => {
    const { config, page, read, rootDir } = await createLintVault();
    const target = "entities/Notes/Plan.md";
    const sibling = "entities/notes/Plan.md";
    await page(target, { pageType: "entity", id: "entity.plan", title: "Schedule" });
    if (
      await fs.stat(path.join(rootDir, sibling)).then(
        () => true,
        () => false,
      )
    ) {
      skip("The vault must support case-distinct sibling folders");
    }
    await page(sibling, { pageType: "entity", id: "entity.other", title: "Other" });
    await page(
      "sources/indexer.md",
      { pageType: "source", id: "source.indexer", title: "Indexer" },
      "# Indexer\n\n[Plan](../entities/Notes/Plan.MD)\n",
    );
    const stat = vaultFiles.readWikiPageStat;
    const spy = vi
      .spyOn(vaultFiles, "readWikiPageStat")
      .mockImplementation((vault, file) =>
        stat(vault, file === "entities/Notes/Plan.MD" ? target : file),
      );
    try {
      const result = await lintMemoryWikiVault(config);
      expect(issueCodesForPath(result, "sources/indexer.md")).not.toContain("broken-wikilink");
      expect(await read(target)).toContain("Indexer");
      expect(await read(sibling)).not.toContain("Indexer");
    } finally {
      spy.mockRestore();
    }
  });

  it("uses vault case sensitivity for the Markdown extension", async () => {
    const { config, page, read } = await createLintVault();
    await page("entities/Plan.md", { pageType: "entity", id: "entity.plan", title: "Schedule" });
    await page(
      "sources/indexer.md",
      { pageType: "source", id: "source.indexer", title: "Indexer" },
      "# Indexer\n\n[Plan](../entities/Plan.MD)\n",
    );
    const opens = await read("entities/Plan.MD").then(
      () => true,
      () => false,
    );
    const result = await lintMemoryWikiVault(config);
    expect(issueCodesForPath(result, "sources/indexer.md").includes("broken-wikilink")).toBe(
      !opens,
    );
    expect((await read("entities/Plan.md")).includes("Indexer")).toBe(opens);
  });

  it.each([
    { title: "C++", aliases: [] },
    { title: "C++.md", aliases: [] },
    { title: "CPP", aliases: ["C++.md"] },
    { title: "CPP", aliases: ["C++"] },
  ])("prefers a literal match on $title over another page's slug", async ({ title, aliases }) => {
    const { config, page, read } = await createLintVault();
    await page("entities/cpp-language.md", {
      pageType: "entity",
      id: "entity.cpp",
      title,
      aliases,
    });
    await page("entities/c-language.md", { pageType: "entity", id: "entity.c", title: "C" });
    await page(
      "sources/indexer.md",
      { pageType: "source", id: "source.indexer", title: "Indexer" },
      "# Indexer\n\n[[C++]]\n",
    );
    await lintMemoryWikiVault(config);
    expect(await read("entities/cpp-language.md")).toContain("Indexer");
    expect(await read("entities/c-language.md")).not.toContain("Indexer");
  });

  it("preserves decoded punctuation in a Markdown filename", async () => {
    const { config, page, read } = await createLintVault();
    await page("entities/Plan.md", {
      pageType: "entity",
      id: "entity.schedule",
      title: "Schedule",
    });
    await page("entities/Plan#draft.md", {
      pageType: "entity",
      id: "entity.draft",
      title: "Draft",
    });
    await page(
      "sources/indexer.md",
      { pageType: "source", id: "source.indexer", title: "Indexer" },
      "# Indexer\n\n[Draft](../entities/Plan%23draft.md)\n",
    );
    const { pages } = await compiler.compileMemoryWikiVault(config);
    const indexer = pages.find((item) => item.relativePath === "sources/indexer.md");
    expect(indexer?.linkTargets).toContain("entities/Plan#draft.md");
    expect(indexer).not.toHaveProperty("markdownLinkStart");
    const result = await lintMemoryWikiVault(config);
    expect(issueCodesForPath(result, "sources/indexer.md")).not.toContain("broken-wikilink");
    expect(await read("entities/Plan#draft.md")).toContain("Indexer");
    expect(await read("entities/Plan.md")).not.toContain("Indexer");
  });

  it("keeps explicit filenames separate from title slugs", async () => {
    const { config, page, read } = await createLintVault();
    await page("entities/Plan.md", {
      pageType: "entity",
      id: "entity.schedule",
      title: "Schedule",
    });
    await page("entities/task.md", { pageType: "entity", id: "entity.task", title: "Plan!" });
    await page(
      "sources/indexer.md",
      { pageType: "source", id: "source.indexer", title: "Indexer" },
      "# Indexer\n\n[[Plan.md]]\n",
    );
    await lintMemoryWikiVault(config);
    expect(await read("entities/Plan.md")).toContain("Indexer");
    expect(await read("entities/task.md")).not.toContain("Indexer");
  });

  it.each([
    ["Alpha Database", "ALPHA_DATABASE", true],
    ["/alpha", "/alpha", true],
    ["/alpha", "alpha/", true],
    ["Quarterly Plan", "./Quarterly Plan", true],
    ["Unsafe Local Import: alpha.md", "Unsafe Local Import: alpha.md", true],
    ["Unsafe Local Import: alpha.md", "./Unsafe Local Import: alpha.md", true],
    ["Roadmap? v2", "./Roadmap? v2", true],
    ["Roadmap? V2", "./Roadmap? V2.md", true],
    ["Roadmap? V2", "Roadmap? V2.MD#Next", true],
    ["Roadmap? V2", "./folder/Roadmap? V2.md", false],
    ["Roadmap? V2", "./Roadmap?V2", true],
    ["Release #1", "release-1", true],
    ["Release #1", "./release-1", true],
    ["Folder Release 1", "./folder/release-1", false],
    ["Roadmap V2 Next", "./Roadmap?V2/Next", false],
    ["Planning Notes#Archive", "planning-notes#Review", false],
    ["Alpha Database", "Alpha-Database.md", true],
    ["Quarterly Plan", "Quarterly Plan.md", true],
    ["Quarterly Plan", "folder/Quarterly Plan.md", false],
    ["Plan!", "MILESTONE.md", false],
    ["Milestone", "MILESTONE.md", false],
  ] as const)("agrees with lint on the title slug for %s", async (title, link, valid) => {
    const { config, page, read } = await createLintVault();
    await page("entities/milestone.md", { pageType: "entity", id: "entity.target", title });
    await page(
      "sources/indexer.md",
      { pageType: "source", id: "source.indexer", title: "Indexer" },
      `# Indexer\n\n[[${link}]]\n`,
    );
    const result = await lintMemoryWikiVault(config);
    expect(issueCodesForPath(result, "sources/indexer.md").includes("broken-wikilink")).toBe(
      !valid,
    );
    expect((await read("entities/milestone.md")).includes("Indexer")).toBe(valid);
  });

  it.skipIf(process.platform === "win32").each([
    ["entities/Roadmap? v2.md", true],
    ["entities/Roadmap? v2", true],
    ["entities/Roadmap.md?view=compact", false],
  ] as const)("distinguishes a case mismatch from a query in %s", async (link, broken) => {
    const { config, page, read } = await createLintVault();
    await page("entities/Roadmap.md", {
      pageType: "entity",
      id: "entity.overview",
      title: "Overview",
    });
    await page("entities/Roadmap? V2.md", {
      pageType: "entity",
      id: "entity.next",
      title: "Roadmap? V2",
    });
    await page(
      "sources/indexer.md",
      { pageType: "source", id: "source.indexer", title: "Indexer" },
      `# Indexer\n\n[[${link}]]\n`,
    );
    const result = await lintMemoryWikiVault(config);
    expect(issueCodesForPath(result, "sources/indexer.md").includes("broken-wikilink")).toBe(
      broken,
    );
    expect((await read("entities/Roadmap.md")).includes("Indexer")).toBe(!broken);
    expect(await read("entities/Roadmap? V2.md")).not.toContain("Indexer");
  });

  it.skipIf(process.platform === "win32").each([
    ["Roadmap? V2", "roadmap? v2.md", "Archive", "milestone.md", "Roadmap? V2"],
    ["Roadmap? V2.md", "roadmap? v2.md", "Archive", "milestone.md", "Roadmap? V2"],
    ["Alpha-Database.md", "alpha-database.md", "Alpha Database", "", ""],
    ["Meeting Notes", "Meeting Notes .md", "Agenda", "", ""],
    ["Meeting Notes", "Meeting Notes .md", "Agenda", "Meeting Notes.md", "Exact"],
    ["Meeting Notes .md", "Meeting Notes .md", "Agenda", "", ""],
  ])(
    "resolves the single-name link %s for lint and backlinks",
    async (link, file, title, other, otherTitle) => {
      const { config, page, read } = await createLintVault();
      await page("entities/" + file, { pageType: "entity", id: "entity.first", title });
      if (other) {
        await page("entities/" + other, {
          pageType: "entity",
          id: "entity.second",
          title: otherTitle,
        });
      }
      await page(
        "sources/indexer.md",
        { pageType: "source", id: "source.indexer", title: "Indexer" },
        `# Indexer\n\n[[${link}]]\n`,
      );
      const result = await lintMemoryWikiVault(config);
      expect(issueCodesForPath(result, "sources/indexer.md")).not.toContain("broken-wikilink");
      expect(await read("entities/" + (other || file))).toContain("Indexer");
      if (other) {
        expect(await read("entities/" + file)).not.toContain("Indexer");
      }
    },
  );

  it("falls back to a title when another filename only matches by case", async () => {
    const { config, page, read } = await createLintVault();
    await page("entities/milestone.md", {
      pageType: "entity",
      id: "entity.milestone",
      title: "Quarterly Plan",
    });
    await page("entities/quarterly plan.md", {
      pageType: "entity",
      id: "entity.archive",
      title: "Archive",
    });
    await page(
      "sources/indexer.md",
      { pageType: "source", id: "source.indexer", title: "Indexer" },
      "# Indexer\n\n[[Quarterly Plan.md]]\n",
    );
    const result = await lintMemoryWikiVault(config);
    expect(issueCodesForPath(result, "sources/indexer.md")).not.toContain("broken-wikilink");
    expect(await read("entities/milestone.md")).toContain("Indexer");
    expect(await read("entities/quarterly plan.md")).not.toContain("Indexer");
  });

  it("keeps path case significant for backlinks while matching titles without regard to case", async () => {
    const { config, page, read } = await createLintVault();
    await page("entities/Plan.md", {
      pageType: "entity",
      id: "entity.work",
      title: "Project Notes",
    });
    for (const [name, link] of [
      ["Exact", "[Plan](../entities/Plan.md)"],
      ["Short", "[[Plan#Intro]]"],
      ["Title", "[[PROJECT NOTES]]"],
      ["MixedSlug", "[[Project-Notes]]"],
      ["UpperSlug", "[[PROJECT-NOTES]]"],
      ["WrongFile", "[Plan](../entities/plan.md)"],
      ["WrongLiteral", "[[PLAN.MD]]"],
      ["WrongFolder", "[[Entities/Plan]]"],
      ["WrongBase", "[[plan]]"],
    ] as const) {
      await page(
        `sources/${name}.md`,
        { pageType: "source", id: `source.${name}`, title: name },
        `# ${name}\n\n${link}\n`,
      );
    }

    const opens = await read("entities/plan.md").then(
      () => true,
      () => false,
    );
    const result = await lintMemoryWikiVault(config);
    expect(
      result.issues
        .filter((issue) => issue.code === "broken-wikilink")
        .map((issue) => issue.path)
        .toSorted(),
    ).toEqual([
      "sources/WrongBase.md",
      ...(opens ? [] : ["sources/WrongFile.md"]),
      "sources/WrongFolder.md",
      "sources/WrongLiteral.md",
    ]);
    const raw = await read("entities/Plan.md");
    const related = raw.split(WIKI_RELATED_START_MARKER)[1]?.split(WIKI_RELATED_END_MARKER)[0];
    expect(related).toContain("Exact");
    expect(related).toContain("Short");
    expect(related).toContain("Title");
    expect(related).toContain("MixedSlug");
    expect(related).toContain("UpperSlug");
    expect(related?.includes("WrongFile")).toBe(opens);
    expect(related).not.toMatch(/Wrong(?:Literal|Folder|Base)/);
  });

  it("resolves CommonMark and percent-encoded destinations for lint and backlinks", async () => {
    const { config, page, rootDir } = await createLintVault();
    const targets = ["plan.md", "plan(v2).md", "plan notes.md", "encoded notes.md"];
    for (const [index, target] of targets.entries()) {
      await page(`entities/${target}`, {
        pageType: "entity",
        id: `entity.plan-${index}`,
        title: `Plan ${index}`,
      });
    }
    await page(
      "sources/links.md",
      { pageType: "source", id: "source.links", title: "Links" },
      '# Links\n\n[Plan](../entities/plan.md "Project plan")\n' +
        "[Revision](../entities/plan(v2).md)\n" +
        "[Notes](<../entities/plan notes.md>)\n" +
        "[Encoded](../entities/encoded%20notes.md)\n\n<!-- [[missing-comment]] -->\n\\[[missing-escape]]\n",
    );

    const result = await lintMemoryWikiVault(config);

    expect(result.issues.filter((issue) => issue.code === "broken-wikilink")).toEqual([]);
    for (const target of targets) {
      const raw = await fs.readFile(path.join(rootDir, "entities", target), "utf8");
      const related = raw.split(WIKI_RELATED_START_MARKER)[1]?.split(WIKI_RELATED_END_MARKER)[0];
      expect(related).toContain("Referenced By");
      expect(related).toContain("Links");
    }
  });

  it("preserves literal percent escapes in native backlinks and reports", async () => {
    const { config, page, read } = await createLintVault();
    await page("entities/guide.md", { pageType: "entity", id: "entity.guide", title: "Guide" });
    for (const [index, name] of ["plan%20notes.md", "plan notes.md", "a%2Fb.md"].entries()) {
      await page(
        `entities/${name}`,
        { pageType: "entity", id: `entity.n${index}`, title: `Note ${index}` },
        "[Guide](guide.md)\n",
      );
    }

    const result = await lintMemoryWikiVault(config);
    const guide = await read("entities/guide.md");
    expect(guide).toContain("[Note 0](plan%2520notes.md)");
    expect(guide).toContain("[Note 1](<plan notes.md>)");
    expect(await read("reports/stale-pages.md")).toContain("[Note 2](../entities/a%252Fb.md)");
    expect(result.issues.filter((issue) => issue.code === "broken-wikilink")).toEqual([]);
  });

  it("keeps percent-escaped links distinct from literal percent-escape filenames", async () => {
    const { config, page, read } = await createLintVault({
      config: { vault: { renderMode: "obsidian" } },
    });
    let seed = 0x6a7941b9;
    const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
    const topics = ["café", "旅程", "budget", "design"];
    const kinds = ["notes", "résumé", "agenda", "review"];
    const names = Array.from({ length: 8 }, (_, index) => {
      const plain = `${index}-${topics[next() >>> 30]} ${kinds[next() >>> 30]}.md`;
      return { plain, literal: encodeURIComponent(plain) };
    });
    const readers = [
      { name: "plain", title: "Plain names" },
      { name: "literal", title: "Literal escape names" },
    ] as const;
    for (const { name, title } of readers) {
      const links = [];
      for (const [index, pair] of names.entries()) {
        const filename = pair[name];
        await page(`entities/${filename}`, {
          pageType: "entity",
          id: `entity.${name}-${index}`,
          title: `${title} ${index}`,
        });
        links.push(`[Notes](../entities/${encodeURIComponent(filename)})`);
      }
      await page(
        `sources/${name}.md`,
        { pageType: "source", id: `source.${name}`, title },
        `# ${title}\n\n${links.join("\n")}\n`,
      );
    }

    const result = await lintMemoryWikiVault(config);
    expect.soft(result.issues.filter((issue) => issue.code === "broken-wikilink")).toEqual([]);
    for (const pair of names) {
      for (const { name, title } of readers) {
        const filename = pair[name];
        const raw = await read(`entities/${filename}`);
        const related = raw.split(WIKI_RELATED_START_MARKER)[1]?.split(WIKI_RELATED_END_MARKER)[0];
        expect(related?.trim(), `[Notes](../entities/${encodeURIComponent(filename)})`).toBe(
          `### Referenced By\n\n- [[sources/${name}|${title}]]`,
        );
      }
    }
  });

  it("detects duplicate ids, provenance gaps, contradictions, and open questions", async () => {
    const { config, page, write } = await createLintVault({
      config: { vault: { renderMode: "obsidian" } },
    });

    const duplicate = renderWikiMarkdown({
      frontmatter: {
        pageType: "entity",
        id: "entity.alpha",
        title: "Alpha",
        contradictions: ["Conflicts with source.beta"],
        questions: ["Is Alpha still active?"],
        confidence: 0.2,
        claims: [
          {
            id: "claim.alpha.db",
            text: "Alpha uses PostgreSQL for production writes.",
            confidence: 0.2,
            evidence: [],
          },
        ],
      },
      body: "# Alpha\n\n[[missing-page]]\n",
    });
    await write("entities/alpha.md", duplicate);
    await write("concepts/alpha.md", duplicate);
    await page("sources/bridge-alpha.md", {
      pageType: "source",
      id: "source.bridge.alpha",
      title: "Bridge Alpha",
      sourceType: "memory-bridge",
    });
    await page("syntheses/alpha-db.md", {
      pageType: "synthesis",
      id: "synthesis.alpha.db",
      title: "Alpha Database",
      sourceIds: ["source.bridge.alpha"],
      updatedAt: "2025-10-01T00:00:00.000Z",
      claims: [
        {
          id: "claim.alpha.db",
          text: "Alpha uses MySQL for production writes.",
          status: "contested",
          confidence: 0.7,
          evidence: [
            {
              sourceId: "source.bridge.alpha",
              lines: "1-3",
              updatedAt: "2025-10-01T00:00:00.000Z",
            },
          ],
        },
      ],
    });

    const result = await lintMemoryWikiVault(config);

    expect(result.issues.map((issue) => issue.code)).toEqual(
      expect.arrayContaining([
        "duplicate-id",
        "missing-source-ids",
        "missing-import-provenance",
        "broken-wikilink",
        "contradiction-present",
        "claim-conflict",
        "open-question",
        "low-confidence",
        "claim-missing-evidence",
        "claim-low-confidence",
        "stale-page",
        "stale-claim",
      ]),
    );
    expect(result.issuesByCategory.contradictions.map((issue) => issue.code)).toContain(
      "claim-conflict",
    );
    expect(result.issuesByCategory["open-questions"].length).toBeGreaterThanOrEqual(2);
    expect(result.issuesByCategory.provenance.map((issue) => issue.code)).toEqual(
      expect.arrayContaining(["missing-import-provenance", "claim-missing-evidence"]),
    );
    const report = await fs.readFile(result.reportPath, "utf8");
    expect(report).toContain("<!-- openclaw:wiki:lint:start -->\n- Errors: 3\n- Warnings: 25");
    for (const [heading, detail] of [
      ["Errors", "Expected pageType `concept`, found `entity`."],
      ["Warnings", "Broken wikilink target `missing-page`."],
      ["Contradictions", "Claim cluster `claim.alpha.db` has competing variants across 3 pages."],
      ["Open Questions", "Page lists 1 open question."],
      ["Quality Follow-Up", "Claim `claim.alpha.db` is missing structured evidence."],
    ]) {
      const section = report.split(`### ${heading}\n`)[1]?.split("\n### ")[0];
      expect(section).toContain(detail);
      expect(section).toContain("`concepts/alpha.md`");
    }
    expect(report).toContain("<!-- openclaw:wiki:lint:end -->");
  });

  it("reports unparsable frontmatter as a lint issue instead of failing the whole vault (#96125)", async () => {
    const { config, write, page } = await createLintVault();
    await write(
      "syntheses/broken.md",
      [
        "---\npageType: synthesis\nid: synthesis.broken\nsourceIds:",
        '  - **MEMORY.md line 235**:"some quoted, value"',
        "---\n\n# Broken\n\nBody text.",
      ].join("\n"),
    );
    await page("syntheses/healthy.md", {
      pageType: "synthesis",
      id: "synthesis.healthy",
      title: "Healthy",
      sourceIds: ["source.alpha"],
    });

    const result = await lintMemoryWikiVault(config);

    expect(issueCodesForPath(result, "syntheses/broken.md")).toEqual(["invalid-frontmatter"]);
    expect(issueCodesForPath(result, "syntheses/healthy.md")).not.toContain("invalid-frontmatter");
    await expect(fs.readFile(result.reportPath, "utf8")).resolves.toContain(
      "Frontmatter failed to parse: Unexpected scalar",
    );
  });

  it("preserves report notes when the lint writer cannot read the existing report", async () => {
    const { config, page } = await createLintVault();
    const reportPath = await page(
      "reports/lint.md",
      { pageType: "report", id: "report.lint", title: "Lint Report" },
      "# Lint Report\n\n## Notes\nHuman notes must survive a failed read.\n",
    );
    const originalBytes = await fs.readFile(reportPath);
    const readError = Object.assign(new Error("injected report read failure"), { code: "EACCES" });
    const readFile = fs.readFile;
    const compile = compiler.compileMemoryWikiVault;
    let compiled = false;
    let injected = false;
    const readSpy = vi
      .spyOn(fs, "readFile")
      .mockImplementation(
        async (...args: Parameters<typeof fs.readFile>): ReturnType<typeof fs.readFile> => {
          if (compiled && args[0] === reportPath) {
            injected = true;
            throw readError;
          }
          return readFile(...args);
        },
      );
    const compileSpy = vi
      .spyOn(compiler, "compileMemoryWikiVault")
      .mockImplementationOnce(async (...args) => {
        const result = await compile(...args);
        compiled = true;
        return result;
      });
    try {
      await expect(lintMemoryWikiVault(config)).rejects.toBe(readError);
    } finally {
      readSpy.mockRestore();
      compileSpy.mockRestore();
    }

    expect(injected).toBe(true);
    expect(await fs.readFile(reportPath)).toEqual(originalBytes);
  });

  it("keeps the previous lint report when atomic publication fails", async () => {
    const { config, page } = await createLintVault();
    const reportPath = await page(
      "reports/lint.md",
      { pageType: "report", id: "report.lint", title: "Lint Report", status: "active" },
      "# Lint Report\n\nPrevious valid lint report.\n",
    );
    const reportsDir = path.dirname(reportPath);
    await fs.chmod(reportPath, 0o640);
    const previousBytes = await fs.readFile(reportPath);
    const actual = await vi.importActual<typeof import("openclaw/plugin-sdk/security-runtime")>(
      "openclaw/plugin-sdk/security-runtime",
    );
    const publicationError = Object.assign(new Error("injected lint report publication failure"), {
      code: "EIO",
    });
    vi.mocked(replaceFileAtomic).mockImplementationOnce((options) =>
      actual.replaceFileAtomic({
        ...options,
        beforeRename: async ({ tempPath }) => {
          await fs.writeFile(tempPath, "partial lint report", "utf8");
          throw publicationError;
        },
      }),
    );

    await expect(lintMemoryWikiVault(config)).rejects.toBe(publicationError);
    await expect(fs.readFile(reportPath)).resolves.toEqual(previousBytes);
    if (process.platform !== "win32") {
      expect((await fs.stat(reportPath)).mode & 0o777).toBe(0o640);
    }
    const lintPublicationFiles = (await fs.readdir(reportsDir)).filter(
      (entry) => entry === "lint.md" || entry.startsWith("lint.md.lint-report."),
    );
    expect(lintPublicationFiles).toEqual(["lint.md"]);
  });

  it.each([
    [
      "syntax-error",
      '---\npageType: report\nid: report.lint\nsourceIds:\n  - **MEMORY.md line 235**:"some quoted, value"\n---\n# Existing report',
      { message: expect.stringContaining("Unexpected scalar") },
    ],
    [
      "sequence-root",
      "---\n- pageType: report\n  id: report.lint\n---\n# Existing report",
      { message: expect.stringContaining("Wiki frontmatter must be a YAML mapping") },
    ],
    ["invalid UTF-8", Buffer.from([0xff]), { name: "WikiPageNotUtf8Error" }],
  ] as const)(
    "rejects a malformed lint report without changing its bytes (%s)",
    async (_name, content, error) => {
      const { config, write } = await createLintVault();
      const malformedReport = Buffer.from(content);
      const reportPath = await write("reports/lint.md", malformedReport);
      await expect(lintMemoryWikiVault(config)).rejects.toMatchObject(error);
      await expect(fs.readFile(reportPath)).resolves.toEqual(malformedReport);
    },
  );
});
