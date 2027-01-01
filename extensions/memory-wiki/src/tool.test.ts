import fs from "node:fs/promises";
import path from "node:path";
import {
  resolveToolResultBudget,
  toolResultFitsBudget,
} from "openclaw/plugin-sdk/text-utility-runtime";
import { describe, expect, it } from "vitest";
import { lintMemoryWikiVault } from "./lint.js";
import { parseWikiMarkdown } from "./markdown.js";
import { createMemoryWikiTestHarness } from "./test-helpers.js";
import { createWikiApplyTool, createWikiGetTool, createWikiLintTool } from "./tool.js";

describe("memory-wiki tools", () => {
  const harness = createMemoryWikiTestHarness();

  it("rejects non-object wiki_apply arguments without throwing a TypeError", async () => {
    const { config } = await harness.createVault({ initialize: true });
    const tool = createWikiApplyTool(config);

    for (const input of [null, undefined]) {
      await expect(tool.execute("malformed", input)).rejects.toThrow(
        'wiki mutation op must be one of "create_synthesis", "update_metadata"',
      );
    }
  });

  const assertCompleteResult = (text: string) => {
    if (!toolResultFitsBudget(text, resolveToolResultBudget(65_536))) {
      throw new Error("Too long");
    }
  };

  it.each([
    { lines: 201, blank: false, fromLine: undefined, lineCount: undefined, next: 201 },
    { lines: 201, blank: true, fromLine: undefined, lineCount: 1, next: 2 },
    { lines: 199, blank: false, fromLine: undefined, lineCount: undefined, next: undefined },
    { lines: 200, blank: false, fromLine: undefined, lineCount: undefined, next: undefined },
    { lines: 201, blank: false, fromLine: 201, lineCount: undefined, next: undefined },
  ])("discloses local wiki continuation in model text (%j)", async (input) => {
    const vault = await harness.createVault({
      initialize: true,
      config: { search: { backend: "local", corpus: "wiki" } },
    });
    const lines = Array.from({ length: input.lines }, (_, index) => `row ${index + 1}`);
    if (input.blank) {
      lines[0] = "";
    }
    await vault.write("reports/page.md", lines.join("\n"));
    const result = await createWikiGetTool(vault.config, undefined, {
      assertCompleteResult,
    }).execute("read", {
      lookup: "reports/page.md",
      fromLine: input.fromLine,
      lineCount: input.lineCount,
    });
    const text = result.content
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("\n");
    expect(result.details).toMatchObject({ found: true, truncated: input.next !== undefined });
    if (input.next !== undefined) {
      const page = lines.slice(0, input.next - 1).join("\n");
      expect(text).toBe(
        `${page}\n\n[More content available. Use fromLine=${input.next} to continue.]`,
      );
    } else {
      expect(text).toBe(input.fromLine === 201 ? "row 201" : lines.join("\n"));
    }
  });

  it.each([15_930, 15_980, 16_000, 16_001])(
    "preserves a %i-character slice before adding any hint",
    async (size) => {
      const vault = await harness.createVault({
        initialize: true,
        config: { search: { backend: "local", corpus: "wiki" } },
      });
      const text = "x".repeat(size);
      const lookup = "reports/page.md";
      await vault.write(lookup, text + "\nnext");
      const tool = createWikiGetTool(vault.config, undefined, { assertCompleteResult });
      const result = await tool.execute("read", { lookup, lineCount: 1 });
      const hint = "\n\n[More content available. Use fromLine=2 to continue.]";
      expect(result.content).toEqual([
        { type: "text", text: size === 15_930 ? text + hint : text },
      ]);
      expect(result.details).toMatchObject({ truncated: true, lineCount: 1 });
    },
  );

  it("walks the entire wiki page from the visible hints and keeps the slice when no budget is available", async () => {
    const vault = await harness.createVault({
      initialize: true,
      config: { search: { backend: "local", corpus: "wiki" } },
    });
    const lookup = "reports/page.md";
    const lines = Array.from({ length: 407 }, (_, index) => `row ${index + 1}`);
    await vault.write(lookup, lines.join("\n"));
    const plain = await createWikiGetTool(vault.config).execute("plain", { lookup });
    expect(plain.content).toEqual([{ type: "text", text: lines.slice(0, 200).join("\n") }]);
    const tool = createWikiGetTool(vault.config, undefined, { assertCompleteResult });
    const seen: string[] = [];
    let fromLine = 1;
    for (const next of [201, 401, undefined]) {
      const result = await tool.execute("read", { lookup, fromLine });
      const text = result.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n");
      const match = /\n\n\[More content available\. Use fromLine=(\d+) to continue\.\]$/.exec(text);
      expect(match ? Number(match[1]) : undefined).toBe(next);
      seen.push(...text.slice(0, match?.index).split("\n"));
      if (match) {
        fromLine = Number(match[1]);
      }
    }
    expect(seen).toEqual(lines);
  });

  async function createApplyFixture() {
    const { config, write } = await harness.createVault({ initialize: true });
    const original =
      "---\npageType: entity\nid: entity.alpha\ntitle: Alpha\nstatus: active\nupdatedAt: 2026-01-01T00:00:00.000Z\n---\n\n# Alpha\n\nKeep this human note.\n";
    const pagePath = await write("entities/alpha.md", original);
    return { tool: createWikiApplyTool(config), pagePath, original };
  }

  it("applies supported metadata operation update_metadata", async () => {
    const { tool, pagePath } = await createApplyFixture();
    const result = await tool.execute("valid-operation", {
      op: "update_metadata",
      lookup: "entity.alpha",
      status: "review",
    });
    const page = parseWikiMarkdown(await fs.readFile(pagePath, "utf8"));

    expect(result.details).toMatchObject({ changed: true, operation: "update_metadata" });
    expect(page.frontmatter.status).toBe("review");
    expect(page.body).toContain("Keep this human note.");
  });

  it("refuses wiki_apply in a private session and leaves the page unchanged", async () => {
    const { rootDir, config } = await harness.createVault({ initialize: true });
    const pagePath = path.join(rootDir, "entities", "alpha.md");
    const original =
      "---\npageType: entity\nid: entity.alpha\ntitle: Alpha\nstatus: active\n---\n\n# Alpha\n";
    await fs.writeFile(pagePath, original, "utf8");
    const tool = createWikiApplyTool(config, undefined, { privateSession: true });
    const result = await tool.execute("private-apply", {
      op: "update_metadata",
      lookup: "entity.alpha",
      status: "review",
    });

    expect(result.details).toEqual({ status: "blocked" });
    expect(await fs.readFile(pagePath, "utf8")).toBe(original);
  });

  it("preserves and discloses generated metadata-list replacements", async () => {
    const { tool, pagePath } = await createApplyFixture();
    const original = parseWikiMarkdown(await fs.readFile(pagePath, "utf8"));
    const keys = ["claims", "questions", "contradictions", "sourceIds"] as const;
    const expected: Record<(typeof keys)[number], unknown[]> = {
      claims: Array.from({ length: 17 }, (_, index) => ({ text: `Fact ${index}`, evidence: [] })),
      questions: ["Question A", "Question B", "Question C"],
      contradictions: ["Conflict A", "Conflict B", "Conflict C", "Conflict D"],
      sourceIds: ["source.a", "source.b", "source.c", "source.d", "source.e"],
    };
    await fs.writeFile(
      pagePath,
      `---\n${Object.entries({ ...original.frontmatter, ...expected })
        .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
        .join("\n")}\n---\n${original.body}`,
    );
    const allFields = (1 << keys.length) - 1;
    const subsets = [
      allFields,
      ...Array.from({ length: allFields }, (_, index) => index),
      allFields,
    ];
    for (const [step, subset] of subsets.entries()) {
      const replacement: Partial<typeof expected> = {};
      const changes: Partial<Record<(typeof keys)[number], { before: number; after: number }>> = {};
      for (const [bit, key] of keys.entries()) {
        if ((subset & (1 << bit)) === 0) {
          continue;
        }
        const length = step === subsets.length - 1 ? 0 : (subset + bit + 1) % 3;
        const values = Array.from({ length }, (_, index) =>
          key === "claims"
            ? { text: `Fact ${step}.${index}`, evidence: [] }
            : `${key}.${step}.${index}`,
        );
        replacement[key] = values;
        changes[key] = { before: expected[key].length, after: values.length };
        expected[key] = values;
      }
      const result = await tool.execute(`metadata-${step}`, {
        op: subset === 0 ? "metadata" : "update_metadata",
        lookup: "entity.alpha",
        status: step % 2 ? "review" : "active",
        ...replacement,
      });
      const context = `step=${step}, supplied=${subset}`;
      const summary = result.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n");
      if (subset === 0) {
        expect(result.details, context).not.toHaveProperty("metadataListChanges");
        expect(summary, context).not.toContain("Replaced metadata lists:");
      } else {
        expect(result.details, context).toHaveProperty("metadataListChanges", changes);
        expect(summary, context).toContain("Replaced metadata lists:");
      }
      const updated = parseWikiMarkdown(await fs.readFile(pagePath, "utf8"));
      for (const key of keys) {
        const counts = changes[key];
        if (counts) {
          expect(summary, context).toContain(`${key} ${counts.before} -> ${counts.after}`);
        } else {
          expect(summary, context).not.toContain(`${key} `);
        }
        if (key !== "sourceIds" && expected[key].length === 0) {
          expect(updated.frontmatter, context).not.toHaveProperty(key);
        } else {
          expect(updated.frontmatter[key], context).toEqual(expected[key]);
        }
      }
      expect(updated.body, context).toContain("Keep this human note.");
    }
  });

  it("keeps wiki pages unchanged for out-of-range claim confidence", async () => {
    const { tool, pagePath, original } = await createApplyFixture();

    await expect(
      tool.execute("invalid-claim-confidence", {
        op: "update_metadata",
        lookup: "entity.alpha",
        claims: [{ text: "Alpha fact", confidence: 999 }],
      }),
    ).rejects.toThrow("claims[0].confidence must be a number between 0 and 1; received 999.");
    await expect(fs.readFile(pagePath, "utf8")).resolves.toBe(original);
  });

  it("returns tool-safe relative report paths from wiki_lint", async () => {
    const { rootDir, config, write } = await harness.createVault({ initialize: true });
    await write(
      "syntheses/bad.md",
      "---\nid: synth-bad\npageType: synthesis\ntitle: Bad Page\n---\n\nThis links to [[Missing Page]].",
    );

    const result = await createWikiLintTool(config).execute("lint-call", {});
    const text = result.content.find((part) => part.type === "text")?.text ?? "";
    const details = result.details;

    expect(text).toContain("Report: reports/lint.md");
    expect(text).not.toContain(rootDir);
    expect(details).toMatchObject({
      reportPath: "reports/lint.md",
      issuesByCategory: {
        links: expect.arrayContaining([expect.objectContaining({ code: "broken-wikilink" })]),
      },
    });
    expect(details).not.toHaveProperty("vaultRoot");
    expect(JSON.stringify(details)).not.toContain(rootDir);

    const lintResult = await lintMemoryWikiVault(config);
    expect(path.isAbsolute(lintResult.reportPath)).toBe(true);
    expect(lintResult.reportPath).toContain(rootDir);
  });
});
