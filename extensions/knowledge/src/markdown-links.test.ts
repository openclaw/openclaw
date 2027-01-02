import { beforeEach, expect, it, vi } from "vitest";
import { connections } from "./connections.js";
import { linkSpans, markdown, resolveLinks } from "./markdown-links.js";
import { effectiveRecord } from "./merge.js";
import type { Envelope, LoadedRecord } from "./model.js";
import { recordPath } from "./record-path.js";
import { afterTest, useTestTempDirs } from "./test-support.js";
import type { ScanResult } from "./vault.js";

const tempDirs = useTestTempDirs();
beforeEach(() => afterTest(() => vi.restoreAllMocks()));
const record = (
  id: string,
  title: string,
  path: string,
  body = "",
  extra: Partial<Envelope> = {},
): LoadedRecord => ({
  id,
  title,
  path,
  body,
  raw: body,
  hash: body,
  kind: "page",
  type: "person",
  valid: true,
  lifecycle: "active",
  revision: 1,
  metadata: { aliases: [], lifecycle: "active", ...extra } as Envelope,
});

it("skips link parsing until a record has local-link syntax", () => {
  const lexer = vi.spyOn(markdown, "lexer");
  const source = record("source", "Source", "source.md");
  for (const body of [
    "Plain text about people/alex.md and Unicode é.",
    '<https://example.com/alex.md> https://example.com/alex.md <a href="alex.md">Alex</a> &#91;Alex&#93;',
  ]) {
    source.body = body;
    expect(resolveLinks(source, [])).toEqual([]);
  }
  expect(lexer).not.toHaveBeenCalled();
  source.body = "[[Alex]] [Alex](alex.md)";
  expect(resolveLinks(source, []).map(({ href }) => href)).toEqual(["#wiki=Alex", "alex.md"]);
  expect(lexer).toHaveBeenCalledOnce();
});

it("keeps a live record's link parse warm across unrelated document churn", () => {
  const source = record("live", "Live", "people/live.md", "[[live cache owner]]");
  const candidates = [source];
  resolveLinks(source, candidates);
  for (let index = 0; index < 20_001; index++) {
    resolveLinks(record(`other-${index}`, "Other", "people/other.md", `churn ${index}`), []);
  }
  const lexer = vi.spyOn(markdown, "lexer");
  resolveLinks({ ...source }, candidates);
  expect(lexer).not.toHaveBeenCalled();
  source.body = "[[changed cache owner]]";
  expect(resolveLinks(source, candidates)).toEqual([
    { href: "#wiki=changed%20cache%20owner", status: "missing" },
  ]);
  expect(lexer).toHaveBeenCalledOnce();
});

it("shares link extraction with merged projections before their first parse", () => {
  const source = record("source", "Source", "people/source.md", "[[Target]]", {
    dependencies: ["old-target"],
  });
  const target = record("target", "Target", "people/target.md");
  const redirects = new Map([["old-target", "target"]]);
  const candidates = [target];
  const lexer = vi.spyOn(markdown, "lexer");
  expect(resolveLinks(effectiveRecord(source, redirects), candidates)).toEqual([
    { href: "#wiki=Target", status: "resolved", id: "target" },
  ]);
  resolveLinks(effectiveRecord(source, redirects), candidates);
  resolveLinks(source, candidates);
  expect(lexer).toHaveBeenCalledOnce();
  const projection = effectiveRecord(source, redirects);
  expect(resolveLinks({ ...projection, body: "[[Changed]]" }, candidates)).toEqual([
    { href: "#wiki=Changed", status: "missing" },
  ]);
  expect(resolveLinks(source, candidates)).toEqual([
    { href: "#wiki=Target", status: "resolved", id: "target" },
  ]);
});

it("revalidates unsettled files while reusing links only for unchanged bytes", async () => {
  const { cp, readFile, writeFile } = await import("node:fs/promises");
  const { SampleVault } = await import("./vault.js");
  const { sampleVaultRoot } = await import("./plugin-files.js");
  const root = tempDirs.make("knowledge-unsettled-links-");
  await cp(sampleVaultRoot(), root, { recursive: true });
  const cache: import("./vault.js").ScanCache = {};
  const vault = new SampleVault(root, { visibility: "sample" }, false, undefined, cache);
  vi.spyOn(Date, "now").mockReturnValue(0);
  const lexer = vi.spyOn(markdown, "lexer");
  const first = await vault.scan();
  lexer.mockClear();
  expect(await vault.scan()).not.toBe(first);
  expect(lexer).not.toHaveBeenCalled();
  const file = root + "/people/alex-rivera.md";
  await writeFile(file, (await readFile(file, "utf8")) + "\n[[New missing target]]\n");
  const changed = await vault.scan();
  expect(changed.issues.some((issue) => issue.message.includes("New%20missing%20target"))).toBe(
    true,
  );
  expect(lexer).toHaveBeenCalledOnce();
});

it("Markdown tokenization excludes code, escapes, HTML, images and generated backlinks", () => {
  const body =
    '[Alex](../people/alex.md) [[Alex|A]]\n\n`[[Code]]`\n\n```md\n[[Fence]]\n```\n\n    [[Indent]]\n\n\\[[Escape]]\n\n<a href="people/html.md">HTML</a> ![image](people/image.md)\n\n<!-- backlinks:start -->\n[[Generated]]\n<!-- backlinks:end -->\n\n[ref][person]\n\n[person]: people/alex.md';
  expect(
    resolveLinks(record("source", "Source", "source.md", body), []).map(({ href }) => href),
  ).toStrictEqual(["../people/alex.md", "#wiki=Alex", "people/alex.md"]);
});
it("keeps a nonbreaking-space line inside an underlined heading", () => {
  expect(markdown.parse("first\n\u00a0\nlast\n---")).toBe("<h2>first\n\u00a0\nlast</h2>\n");
});

it("keeps text after a nested list in its enclosing tight item", () => {
  expect(markdown.parse("- -\n  foo")).toBe("<ul>\n<li><ul>\n<li></li>\n</ul>\nfoo</li>\n</ul>\n");
});

it("ignores image-alt links while retaining visible links in containers", () => {
  const body = [
    "> ![alt [[Hidden wiki]]](image.png) [[Quoted]]",
    "",
    "- ![alt [Hidden](hidden.md)](image.png) [Listed](listed.md)",
    "",
    "| Links |",
    "| --- |",
    "| ![alt [[Hidden cell]]](image.png) [[Cell]] |",
  ].join("\n");
  const rendered = markdown.parse(body);
  const expected = ["#wiki=Quoted", "listed.md", "#wiki=Cell"];
  expect(
    resolveLinks(record("source", "Source", "source.md", body), []).map(({ href }) => href),
  ).toStrictEqual(expected);
  expect(linkSpans(body).map(({ href }) => href)).toStrictEqual(expected);
  expect(rendered).not.toMatch(/<a href="(?:#wiki=Hidden|hidden\.md)/);
  expect(markdown.parse(body)).toBe(rendered);
});

it("comments are invisible while code examples and other HTML stay escaped", () => {
  const source =
    "Before <!-- project: path:/private/workspace --> after\n\n<!-- hidden\n[[Secret]]\n-->\n\n`<!-- inline example -->`\n\n```html\n<!-- fenced example -->\n```\n\n&lt;!-- escaped example --&gt;\n\n<script>unsafe()</script>";
  const rendered = markdown.parse(source);
  expect(rendered).not.toMatch(/private\/workspace|hidden|Secret/);
  expect(rendered).toMatch(/Before {2}after/);
  expect(rendered).toMatch(/&lt;!-- inline example --&gt;/);
  expect(rendered).toMatch(/&lt;!-- fenced example --&gt;/);
  expect(rendered).toMatch(/&lt;!-- escaped example --&gt;/);
  expect(rendered).toMatch(/&lt;script&gt;unsafe/);
  expect(
    resolveLinks(record("source", "Source", "source.md", source), []).map(({ href }) => href),
  ).toStrictEqual([]);
});

it("backlink markers inside code do not suppress subsequent authored links", () => {
  expect(
    resolveLinks(
      record("source", "Source", "source.md", "```html\n<!-- backlinks:start -->\n```\n\n[[Alex]]"),
      [],
    ).map(({ href }) => href),
  ).toStrictEqual(["#wiki=Alex"]);
});
it("links in one block longer than the regexp backtracking cap are still found", () => {
  const lines = "Capacity needle paragraph with Unicode é.\n".repeat(120_000);
  expect(
    resolveLinks(
      record(
        "source",
        "Source",
        "source.md",
        `[[Start]]\n${lines}see [end](end.md) and\n\`[[code]]\``,
      ),
      [],
    ).map(({ href }) => href),
  ).toStrictEqual(["#wiki=Start", "end.md"]);
});
it("current path, title, alias and old ID paths resolve; ambiguity never chooses an arbitrary target", () => {
  const alex = record("a", "Alex Rivera", "people/alex-rivera.md", "", { aliases: ["Alex"] }),
    other = record("b", "Blair", "people/blair.md");
  const source = record(
    "s",
    "Meeting",
    "meetings/team.md",
    "[[Alex]] [[people/alex-rivera#Notes|Alex]] [old](../people/a.md) [new](../people/alex-rivera.md) [[Missing]]",
  );
  expect(resolveLinks(source, [alex, other, source]).map((l) => l.id ?? l.status)).toStrictEqual([
    "a",
    "a",
    "a",
    "a",
    "missing",
  ]);
  other.metadata.aliases = ["Alex"];
  expect(resolveLinks(source, [alex, other])[0]!.status).toBe("ambiguous");
  expect(resolveLinks(source, [other])[1]!.status).toBe("missing");
  alex.path = "people/renamed.md";
  expect(resolveLinks(source, [alex])[2]!.id).toBe("a");
});
it("derived backlinks deduplicate passages, reflect edits, exclude unavailable records and do not replace relationships", () => {
  const a = record("a", "Alex", "people/alex.md"),
    s = record(
      "s",
      "Meeting",
      "meetings/team.md",
      "[[Alex]] [[Alex#Note]] [Alex](../people/alex.md)",
    );
  const edge = {
    ...record("edge", "Works with", "relationships/works.md"),
    kind: "relationship",
    metadata: { lifecycle: "active", from: "a", to: "s", label: "works_with" } as Envelope,
  };
  const hidden = record("h", "Hidden", "people/hidden.md", "[[Alex]]", { record_class: "fixture" });
  const data: ScanResult = {
    recall: new Map(),
    records: [a, s, edge, hidden],
    ontology: null,
    sources: [],
    issues: [],
    verifiedOccurrenceExcerpts: new Map(),
    checkedAt: "",
  };
  const c = connections(data, { id: "a" });
  expect(c.connections.filter((r) => r.direction === "backlinks").length).toBe(1);
  expect(c.connections.filter((r) => r.direction === "outgoing").length).toBe(1);
  expect(connections(data, { id: "s", direction: "links" }).connections[0]).toMatchObject({
    id: "a",
  });
  expect(connections(data, { id: "a" }, new Set(["s"])).total).toBe(0);
  s.body = "No longer linked.";
  expect(connections(data, { id: "a", direction: "backlinks" }).total).toBe(0);
  expect(connections(data, { id: "a", direction: "outgoing" }).total).toBe(1);
});
it("unsafe or external destinations never resolve as local records", () => {
  const a = record("a", "Alex", "people/alex.md");
  const s = record(
    "s",
    "Meeting",
    "meetings/team.md",
    "[web](https://example.com/a.md) [file](file:///a.md) [[javascript:alert(1)]] [[../outside]] [bad](%ZZ.md)",
  );
  const links = resolveLinks(s, [a]);
  expect(links.length).toBe(3);
  expect(links.every((l) => l.status === "missing")).toBeTruthy();
});
it("descriptive filenames are safe, Unicode-aware and collision preserving", () => {
  expect(recordPath("people/", "Josh Lehman", "12345678-aaaa", () => false)).toBe(
    "people/josh-lehman.md",
  );
  expect(
    recordPath(
      "claims/",
      "Ship the release!",
      "12345678-aaaa",
      (p) => p === "claims/ship-the-release.md",
    ),
  ).toBe("claims/ship-the-release-12345678.md");
  expect(recordPath("people/", "../A / B", "12345678", () => false)).toBe("people/a-b.md");
  expect(!recordPath("people/", "東京", "12345678", () => false).includes("untitled")).toBeTruthy();
});

it("real scans expose scoped link resolutions and diagnostics without invalidating authored pages; renames rebuild navigation", async () => {
  const { cp, readFile, writeFile, rename } = await import("node:fs/promises");
  const { SampleVault } = await import("./vault.js");
  const { sampleVaultRoot } = await import("./plugin-files.js");
  const { inspectRecord } = await import("./inspection.js");
  const root = tempDirs.make("knowledge-links-");
  await cp(sampleVaultRoot(), root, { recursive: true });
  const file = root + "/people/alex-rivera.md";
  const before = await readFile(file, "utf8");
  await writeFile(
    root + "/people/alex-rivera#v2.md",
    before.replaceAll("sample_person_alex", "sample_person_hash").replaceAll("Alex", "Hashed"),
  );
  const appended =
    "\n[[Missing page]] [self](alex-rivera.md) [hash](alex-rivera%23v2.md) [hash-fragment](alex-rivera%23v2.md#Details)\n";
  await writeFile(file, before + appended);
  const vault = new SampleVault(root),
    detail = await inspectRecord(vault, { id: "sample_person_alex" });
  expect(detail.record!.valid).toBeTruthy();
  expect(detail.links!.some((l) => l.status === "missing")).toBeTruthy();
  expect(detail.issues.some((i) => i.code === "missing-link")).toBeTruthy();
  expect(detail.links!.some((l) => l.id === "sample_person_alex")).toBeTruthy();
  expect(detail.links!.filter((l) => l.href.startsWith("alex-rivera%23")).map((l) => l.id)).toEqual(
    ["sample_person_hash", "sample_person_hash"],
  );
  expect(
    connections(await vault.scan(), { id: "sample_person_hash", direction: "backlinks" }).total,
  ).toBe(1);
  await rename(file, root + "/people/alex-renamed.md");
  const changed = await inspectRecord(vault, { id: "sample_person_alex" });
  expect(changed.record!.path).toBe("people/alex-renamed.md");
  expect(changed.links!.find((l) => l.href === "alex-rivera.md")!.status).toBe("missing");
});
