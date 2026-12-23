import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { fromMarkdown } from "mdast-util-from-markdown";
import { describe, expect, it } from "vitest";
import { parseWikiMarkdown, renderWikiMarkdown } from "./markdown.js";
import { importMemoryWikiOkfBundle } from "./okf.js";
import { searchMemoryWiki } from "./query.js";
import { createMemoryWikiTestHarness } from "./test-helpers.js";

const { createTempDir, createVault } = createMemoryWikiTestHarness();

const OKF_UNCHANGED_LINK_EXAMPLES = [
  "`[customers](/tables/customers.md)`",
  "```markdown\n[customers](/tables/customers.md)\n```",
  "    [customers](/tables/customers.md)",
  "> ```markdown\n> [customers](/tables/customers.md)\n> ```",
  "``\n[customers](/tables/customers.md)\n``",
  "- ```markdown\n  [customers](/tables/customers.md)\n  ```",
  "<!-- [example](/tables/customers.md) -->",
  "\\[example](/tables/customers.md)",
  "[reference][customers]\n\n[customers]: /tables/customers.md",
  "[Missing](missing(draft).md)",
  "[External](https://example.invalid/plan(draft).md)",
];

async function writeConcept(file: string, title: string, body: string, type = "BigQuery Table") {
  await fs.writeFile(file, renderWikiMarkdown({ frontmatter: { type, title }, body }), "utf8");
}

async function createImport(bundleName: string) {
  const rootDir = await createTempDir("memory-wiki-okf-");
  const bundlePath = path.join(rootDir, bundleName);
  await fs.mkdir(path.join(bundlePath, "tables"), { recursive: true });
  const { config } = await createVault({ rootDir: path.join(rootDir, "vault") });
  const run = (nowMs = Date.UTC(2026, 5, 12, 10, 0, 0)) =>
    importMemoryWikiOkfBundle({ config, bundlePath, nowMs });
  const page = (paths: string[], name?: string) => {
    if (!name) {
      expect(paths).toHaveLength(1);
    }
    const relativePath = name ? paths.find((entry) => entry.includes(name)) : paths[0];
    return path.join(config.vault.path, expectDefined(relativePath, "imported OKF page"));
  };
  const read = (file: string) => fs.readFile(file, "utf8");
  const write = (file: string, body: string, title = "Customers") =>
    writeConcept(path.join(bundlePath, file), title, body);
  return { rootDir, bundlePath, config, run, page, read, write };
}

async function writeOkfBundle(bundlePath: string) {
  await fs.mkdir(path.join(bundlePath, "metrics"), { recursive: true });
  const write = (relativePath: string, frontmatter: Record<string, unknown>, body: string) =>
    fs.writeFile(path.join(bundlePath, relativePath), renderWikiMarkdown({ frontmatter, body }));
  await write("index.md", { id: "sales-okf", okf_version: "0.1" }, "# Sales Bundle\n");
  await fs.writeFile(path.join(bundlePath, "log.md"), "# Directory Update Log\n", "utf8");
  await write(
    "tables/customers.md",
    {
      type: "BigQuery Table",
      title: "Customers",
      description: "Customer table.",
      resource: "https://console.cloud.google.com/bigquery?p=acme&d=sales&t=customers",
      tags: ["sales", "customers"],
      timestamp: "2026-05-28T00:00:00Z",
      producer_field: { owner: "data" },
    },
    "# Schema\n\nCustomer rows.\n",
  );
  await write(
    "tables/orders.md",
    {
      type: "BigQuery Table",
      title: "Orders",
      description: "One row per completed order.",
      tags: ["sales", "orders"],
    },
    [
      "# Schema",
      "Joined with [Customers](/tables/customers.md) and the [weekly metric](../metrics/weekly%20(active)%20users.md?view=compact#columns).",
      'Titled link to [Angle](<../metrics/weekly (active) users.md?x=1&amp;y=2#notes> "metric docs").',
      "[Encoded **draft** \\[v1\\]](../metrics/weekly%20(active)%20users.md)",
      "![Image](../metrics/weekly%20\\(active\\)%20users.md)",
      "[Multiline](\n<../metrics/weekly (active) users.md>\n'multiline title')",
      "[![Nested](../metrics/weekly%20(active)%20users.md)](../metrics/weekly%20(active)%20users.md)",
      ...OKF_UNCHANGED_LINK_EXAMPLES,
      "External citation stays as [BigQuery](https://cloud.google.com/bigquery).",
    ].join("\n\n"),
  );
  await write(
    "metrics/weekly (active) users.md",
    { type: "Metric", title: "Weekly Active Users" },
    "Computed from [orders](../tables/orders.md).\n",
  );
  await write("tables/draft.md", { title: "Draft" }, "Missing type.\n");
}

describe("importMemoryWikiOkfBundle", () => {
  it("imports searchable OKF concept pages that can round-trip into another vault", async () => {
    const { bundlePath, config, run, page, read } = await createImport("sales-okf");
    await writeOkfBundle(bundlePath);
    const result = await run();

    expect(result).toMatchObject({ okfVersion: "0.1", importedCount: 3, skippedCount: 1 });
    expect(result.warnings[0]).toMatchObject({ code: "missing-type", path: "tables/draft.md" });
    expect(result.pagePaths).toHaveLength(3);
    const repeat = await run(Date.UTC(2026, 5, 12, 10, 5));
    expect(repeat).toMatchObject({ importedCount: 3, updatedCount: 0 });

    const ordersPath = page(result.pagePaths, "orders");
    const orders = parseWikiMarkdown(await read(ordersPath));
    expect(orders.frontmatter).toMatchObject({
      pageType: "concept",
      sourceType: "okf",
      provenanceMode: "okf-import",
      sourceIds: [expect.stringMatching(/^source\.okf\.sales-okf$/)],
    });
    const customers = parseWikiMarkdown(await read(page(result.pagePaths, "customers")));
    expect(customers.frontmatter.okf).toHaveProperty("frontmatter.producer_field.owner", "data");
    expect(orders.frontmatter.relationships).toMatchObject(
      ["tables-customers", "metrics-weekly-active-users"].map((target) => ({
        targetPath: expect.stringMatching(new RegExp(`^concepts/okf-sales-okf-${target}-`)),
        kind: "okf-link",
      })),
    );
    const metricTarget = path.basename(page(result.pagePaths, "metrics-weekly-active-users"));
    const links = fromMarkdown(orders.body).children.flatMap((node) =>
      node.type === "paragraph"
        ? node.children.filter((child) => child.type === "link" || child.type === "image")
        : [],
    );
    expect(links.slice(0, 7).map((link) => [link.url, link.title])).toEqual([
      [path.basename(page(result.pagePaths, "customers")), null],
      [`${metricTarget}?view=compact#columns`, null],
      [`${metricTarget}?x=1&y=2#notes`, "metric docs"],
      [metricTarget, null],
      [metricTarget, null],
      [metricTarget, "multiline title"],
      [metricTarget, null],
    ]);
    expect(links[6]).toMatchObject({ children: [{ type: "image", url: metricTarget }] });
    expect(orders.body).toContain("[Encoded **draft** \\[v1\\]](");
    for (const example of OKF_UNCHANGED_LINK_EXAMPLES) {
      expect(orders.body).toContain(example);
    }
    expect(orders.body).toContain("https://cloud.google.com/bigquery");
    const searchResults = await searchMemoryWiki({
      config,
      query: "completed order",
      searchCorpus: "wiki",
    });
    expect(searchResults.map((searchResult) => searchResult.path)).toContain(
      path.relative(config.vault.path, ordersPath).split(path.sep).join("/"),
    );

    const exported = await createImport("exported-okf");
    await fs.cp(path.join(config.vault.path, "concepts"), exported.bundlePath, { recursive: true });
    const reimport = await exported.run(Date.UTC(2026, 5, 12, 11));
    expect(reimport).toMatchObject({ importedCount: 3, skippedCount: 0, warnings: [] });
    expect(orders.frontmatter.type).toBe("BigQuery Table");
  });

  it("prunes repository metadata and dependency subtrees", async () => {
    const { bundlePath, run } = await createImport("pruned-okf");
    for (const directory of ["tables", ".git", "node_modules"]) {
      await fs.mkdir(path.join(bundlePath, directory), { recursive: true });
      await writeConcept(path.join(bundlePath, directory, "included.md"), "Included", "Body.");
    }

    const result = await run();

    expect(result.importedCount).toBe(1);
    expect(result.pagePaths).toHaveLength(1);
  });

  it("caps generated concept filenames for long OKF concept paths", async () => {
    const { bundlePath, run, page, read } = await createImport("long-okf");
    const deepSegments = Array.from({ length: 40 }, (_, index) => `segment-${index}`);
    const deepDir = path.join(bundlePath, ...deepSegments);
    await fs.mkdir(deepDir, { recursive: true });
    await writeConcept(path.join(deepDir, "orders.md"), "Long Orders", "Long concept body.\n");

    const result = await run();

    expect(result.importedCount).toBe(1);
    const pagePath = page(result.pagePaths);
    const fileName = path.basename(pagePath);
    expect(Buffer.byteLength(fileName)).toBeLessThanOrEqual(255);
    await expect(read(pagePath)).resolves.toContain("Long concept body.");
  });

  it("detects body-only changes on timestamp-shaped markdown lines", async () => {
    const { run, page, read, write } = await createImport("body-timestamp-okf");
    await write("tables/events.md", "updatedAt: 2026-06-12\n", "Events");
    const first = await run();
    await write("tables/events.md", "updatedAt: 2026-06-13\n", "Events");

    const second = await run(Date.UTC(2026, 5, 13, 10, 0, 0));

    expect(second.updatedCount).toBe(1);
    await expect(read(page(first.pagePaths))).resolves.toContain("updatedAt: 2026-06-13");
  });

  it("refuses to write imported OKF concept pages through symlinks", async () => {
    const { rootDir, run, page, read, write } = await createImport("safe-okf");
    await write("tables/customers.md", "Original body.\n");
    const first = await run();
    const pageAbsolutePath = page(first.pagePaths);
    const externalTarget = path.join(rootDir, "outside.md");
    await fs.writeFile(externalTarget, "external target\n", "utf8");
    await fs.rm(pageAbsolutePath);
    await fs.symlink(externalTarget, pageAbsolutePath);
    await write("tables/customers.md", "Updated body.\n");

    await expect(run(Date.UTC(2026, 5, 12, 11, 0, 0))).rejects.toThrow("through symlink");
    await expect(read(externalTarget)).resolves.toBe("external target\n");
  });

  it("refuses to import OKF concept files through hardlinks", async () => {
    const { rootDir, bundlePath, run } = await createImport("hardlink-okf");
    const externalSource = path.join(rootDir, "outside.md");
    await writeConcept(externalSource, "Private", "private body\n");
    await fs.link(externalSource, path.join(bundlePath, "tables", "private.md"));

    const result = await run();

    expect(result).toMatchObject({ importedCount: 0, skippedCount: 1 });
    expect(result.warnings[0]).toMatchObject({
      code: "unreadable-entry",
      path: "tables/private.md",
    });
  });

  it("preserves generated human Notes across unchanged and changed producer imports", async () => {
    const { run, page, read, write } = await createImport("notes-okf");
    const start = "<!-- openclaw:human:start -->";
    const end = "<!-- openclaw:human:end -->";
    const emptyBlock = `${start}\n${end}`;
    const cases = ["\n", "\r\n"].flatMap((newline) =>
      [false, true].flatMap((openFence) =>
        [
          "  Keep café 🦊 and $& exactly.  ",
          "Repeated paragraph.\n\nRepeated paragraph.",
          `~~~markdown\n${emptyBlock}\n~~~\nAfter the fenced example.`,
          `${start}\nCopied marker example.\n${end}\nAfter the copied markers.`,
        ].map((note, index) => {
          const name = `case-${newline.length}-${Number(openFence)}-${index}`;
          return {
            name,
            humanBlock: [start, `Handwritten ${name}.`, ...note.split("\n"), end].join(newline),
            producer: (version: number) =>
              `Producer ${name} revision ${version}.\n~~~markdown\n${start}\nExample ${version}.\n${end}\n~~~` +
              (openFence ? "\n```sql\nSELECT 1" : ""),
          };
        }),
      ),
    );
    for (const sample of cases) {
      await write(`${sample.name}.md`, sample.producer(1), sample.name);
    }
    const first = await run();
    expect(first.importedCount).toBe(cases.length);
    for (const sample of cases) {
      const pagePath = page(first.pagePaths, sample.name);
      const raw = await read(pagePath);
      const slot = raw.lastIndexOf(emptyBlock);
      await fs.writeFile(
        pagePath,
        slot < 0
          ? `${raw}\n## Notes\n${sample.humanBlock}\n`
          : raw.slice(0, slot) + sample.humanBlock + raw.slice(slot + emptyBlock.length),
      );
    }
    const unchanged = await run(Date.UTC(2026, 5, 12, 11));
    expect(unchanged.pagePaths).toEqual(first.pagePaths);
    for (const sample of cases) {
      const raw = await read(page(first.pagePaths, sample.name));
      expect(raw.split(sample.humanBlock), sample.name).toHaveLength(2);
      await write(`${sample.name}.md`, sample.producer(2), sample.name);
    }
    const changed = await run(Date.UTC(2026, 5, 12, 12));
    expect(changed.pagePaths).toEqual(first.pagePaths);
    for (const sample of cases) {
      const raw = await read(page(first.pagePaths, sample.name));
      expect(raw.split(sample.humanBlock), sample.name).toHaveLength(2);
      expect(raw, sample.name).toContain(sample.producer(2));
      expect(raw, sample.name).not.toContain(`Producer ${sample.name} revision 1.`);
      expect(raw, sample.name).not.toContain("Example 1.");
    }
  });

  it.each(["Customer body.", "## Notes\nProducer-owned note."])(
    "adds a Notes slot when replacing a legacy producer body: %s",
    async (legacy) => {
      const { run, page, read, write } = await createImport("legacy-notes-okf");
      await write("customers.md", legacy);
      const first = await run();
      const pagePath = page(first.pagePaths);
      const { frontmatter } = parseWikiMarkdown(await read(pagePath));
      await fs.writeFile(pagePath, renderWikiMarkdown({ frontmatter, body: legacy }));
      await write("customers.md", "Updated producer body.");
      const changed = await run(Date.UTC(2026, 5, 12, 12));
      expect(changed.pagePaths).toEqual(first.pagePaths);
      const refreshed = await read(pagePath);
      expect(refreshed).toContain("Updated producer body.");
      expect(refreshed).toContain(
        "## Notes\n<!-- openclaw:human:start -->\n<!-- openclaw:human:end -->",
      );
      expect(refreshed).not.toContain(legacy);
    },
  );

  it("preserves imported concepts when malformed UTF-8 is mixed with valid input", async () => {
    const { bundlePath, run, page, read } = await createImport("encoding-okf");
    const conceptPath = path.join(bundlePath, "tables", "customers.md");
    await writeConcept(conceptPath, "Customers", "Original body.\n");
    await writeConcept(path.join(bundlePath, "valid.md"), "Valid", "Café 😀 literal \uFFFD\n");
    const first = await run();
    const pagePath = page(first.pagePaths, "customers");
    const original = await fs.readFile(pagePath);
    const malformed = Buffer.concat([
      Buffer.from("---\ntype: Concept\ntitle: Customers\n---\nBroken "),
      Buffer.from([0xc3, 0x28]),
    ]);
    await fs.writeFile(conceptPath, malformed);

    const result = await run();

    expect(result).toMatchObject({
      importedCount: 1,
      updatedCount: 0,
      removedCount: 0,
      skippedCount: 1,
    });
    expect(result.warnings).toEqual([
      expect.objectContaining({
        code: "unreadable-entry",
        path: "tables/customers.md",
        message: expect.stringContaining("UTF-8"),
      }),
    ]);
    await expect(fs.readFile(pagePath)).resolves.toEqual(original);
    await expect(fs.readFile(conceptPath)).resolves.toEqual(malformed);
    await expect(read(page(result.pagePaths))).resolves.toContain("Café 😀 literal \uFFFD");
  });

  it("keeps the bundle path when a dash-prefixed index key precedes the ID", async () => {
    const { bundlePath, run, page, read, write } = await createImport("sales");
    await write("orders.md", "Old rows.");
    const first = await run();
    const file = page(first.pagePaths);
    const original = await read(file);
    const { id, sourceIds } = parseWikiMarkdown(original).frontmatter;
    const end = "<!-- openclaw:human:end -->";
    await fs.writeFile(file, original.replace(end, "Keep this note.\n" + end));
    await fs.writeFile(
      path.join(bundlePath, "index.md"),
      "---\ntags: [x]\n---draft: true\nid: sales-okf\n---\n",
    );
    await write("orders.md", "New rows.");

    await expect(run()).resolves.toMatchObject({ pagePaths: first.pagePaths, updatedCount: 1 });
    const updated = parseWikiMarkdown(await read(file));
    expect(updated.frontmatter).toMatchObject({ id, sourceIds });
    expect(updated.body).toContain("New rows.");
    expect(updated.body).toContain("Keep this note.");
    await expect(run()).resolves.toMatchObject({ pagePaths: first.pagePaths, updatedCount: 0 });
  });

  it("rejects an unreadable root index without changing existing concept identities", async () => {
    const { bundlePath, config, run, page, read } = await createImport("invalid-index-okf");
    const indexPath = path.join(bundlePath, "index.md");
    const index = "---\nid: stable\n---\nBundle description.\n";
    await fs.writeFile(indexPath, index);
    const conceptPath = path.join(bundlePath, "tables", "customers.md");
    await writeConcept(conceptPath, "Customers", "Original body.\n");
    const first = await run();
    const pagesBefore = await fs.readdir(path.join(config.vault.path, "concepts"));
    const pagePath = page(first.pagePaths);
    const original = await fs.readFile(pagePath);
    await fs.writeFile(indexPath, Buffer.concat([Buffer.from(index), Buffer.from([0xff])]));
    await writeConcept(conceptPath, "Customers", "Updated body.\n");

    await expect(run()).rejects.toThrow(/index\.md.*UTF-8/);
    await expect(fs.readFile(pagePath)).resolves.toEqual(original);
    await expect(fs.readdir(path.join(config.vault.path, "concepts"))).resolves.toEqual(
      pagesBefore,
    );

    await fs.writeFile(indexPath, index);
    const recovered = await run();
    expect(recovered).toMatchObject({ importedCount: 1, updatedCount: 1, warnings: [] });
    expect(recovered.pagePaths).toEqual(first.pagePaths);
    await expect(read(pagePath)).resolves.toContain("Updated body.");
  });

  it("imports UTF-8 BOM OKF index and concept frontmatter without duplicating pages", async () => {
    const { bundlePath, config, run, page, read } = await createImport("bom-okf");
    const indexPath = path.join(bundlePath, "index.md");
    const index = '---\nid: sales-okf\nokf_version: "0.1"\n---\n# Sales\n';
    await fs.writeFile(indexPath, index);
    await writeConcept(path.join(bundlePath, "tables", "customers.md"), "Customers", "Rows.\n");
    const first = await run();
    const existing = page(first.pagePaths);
    await fs.writeFile(existing, "\uFEFF" + (await read(existing)));
    await fs.writeFile(indexPath, `\uFEFF${index.replace(/\n/g, "\r\n")}`);
    await fs.writeFile(
      path.join(bundlePath, "tables", "orders.md"),
      "\uFEFF---\r\ntype: BigQuery Table\r\ntitle: Orders\r\n---\r\n# Orders\r\n",
    );
    const second = await run(Date.UTC(2026, 5, 12, 11));
    expect(second).toMatchObject({
      okfVersion: "0.1",
      importedCount: 2,
      updatedCount: 0,
      skippedCount: 0,
      warnings: [],
    });
    expect(second.pagePaths).toContain(first.pagePaths[0]);
    const files = await fs.readdir(path.join(config.vault.path, "concepts"));
    expect(files.filter((f) => f !== "index.md")).toHaveLength(2);
  });

  it("preserves persisted fallback OKF page identity and Notes after BOM index upgrade", async () => {
    const { bundlePath, config, run, page, read, write } = await createImport("upgrade-bom-okf");
    await write("tables/customers.md", "Rows v1.\n");
    const preUpgrade = await run();
    const pagePath = page(preUpgrade.pagePaths);
    const originalRaw = await read(pagePath);
    const { frontmatter: beforeFm } = parseWikiMarkdown(originalRaw);
    const emptyBlock = "<!-- openclaw:human:start -->\n<!-- openclaw:human:end -->";
    await fs.writeFile(
      pagePath,
      originalRaw.replace(
        emptyBlock,
        "<!-- openclaw:human:start -->\nKeep upgrade note.\n<!-- openclaw:human:end -->",
      ),
    );
    await fs.writeFile(
      path.join(bundlePath, "index.md"),
      '\uFEFF---\nid: sales-okf\nokf_version: "0.1"\n---\n# Sales\n',
    );
    await write("tables/customers.md", "Rows v2.\n");

    const firstUpgraded = await run(Date.UTC(2026, 5, 12, 11));
    const secondUpgraded = await run(Date.UTC(2026, 5, 12, 12));

    expect(firstUpgraded).toMatchObject({
      okfVersion: "0.1",
      importedCount: 1,
      updatedCount: 1,
      removedCount: 0,
      pagePaths: preUpgrade.pagePaths,
    });
    expect(secondUpgraded).toMatchObject({
      okfVersion: "0.1",
      importedCount: 1,
      updatedCount: 0,
      removedCount: 0,
      pagePaths: preUpgrade.pagePaths,
    });
    const afterRaw = await read(pagePath);
    expect(afterRaw).toContain("Rows v2.");
    expect(afterRaw).toContain("Keep upgrade note.");
    expect(parseWikiMarkdown(afterRaw).frontmatter).toMatchObject({
      id: beforeFm.id,
      sourceIds: beforeFm.sourceIds,
      okf: expect.objectContaining({
        bundleKey: (beforeFm.okf as { bundleKey: string }).bundleKey,
      }),
    });
    const files = await fs.readdir(path.join(config.vault.path, "concepts"));
    expect(files.filter((f) => f !== "index.md")).toHaveLength(1);
  });

  it("keeps ordinary BOM-free producer IDs separate from earlier ID-less imports at the same path", async () => {
    const { bundlePath, config, run, page, read, write } = await createImport("reused-path-okf");
    await write("tables/customers.md", "Earlier customers.\n");
    await write("tables/legacy.md", "Earlier legacy.\n", "Legacy");
    const first = await run();
    const earlierCustomersPath = page(first.pagePaths, "customers");
    const earlierLegacyPath = page(first.pagePaths, "legacy");

    await fs.rm(path.join(bundlePath, "tables", "legacy.md"));
    await fs.writeFile(
      path.join(bundlePath, "index.md"),
      '---\nid: sales-okf\nokf_version: "0.1"\n---\n# Sales\n',
    );
    await write("tables/customers.md", "New sales customers.\n");

    const second = await run(Date.UTC(2026, 5, 12, 11));
    expect(second).toMatchObject({
      okfVersion: "0.1",
      importedCount: 1,
      updatedCount: 0,
      removedCount: 0,
      removedPagePaths: [],
    });
    expect(second.pagePaths[0]).toMatch(/^concepts\/okf-sales-okf-tables-customers-/);
    await expect(read(earlierCustomersPath)).resolves.toContain("Earlier customers.");
    await expect(read(earlierLegacyPath)).resolves.toContain("Earlier legacy.");
    await expect(read(page(second.pagePaths))).resolves.toContain("New sales customers.");
    const files = await fs.readdir(path.join(config.vault.path, "concepts"));
    expect(files.filter((f) => f !== "index.md")).toHaveLength(3);
  });
});
