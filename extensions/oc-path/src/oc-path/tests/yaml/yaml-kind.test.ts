import { describe, expect, it, vi } from "vitest";
import { isMap, type Scalar } from "yaml";
import { inferKind } from "../../dispatch.js";
import { findOcPaths } from "../../find.js";
import { parseOcPath } from "../../oc-path.js";
import { OcEmitSentinelError, REDACTED_SENTINEL } from "../../sentinel.js";
import { resolveOcPath, setOcPath } from "../../universal.js";
import { insertYamlOcPath, setYamlOcPath } from "../../yaml/edit.js";
import { parseYaml } from "../../yaml/parse.js";

const LOBSTER = "name: &name inbox-triage\nalias: *name\nsteps:\n  - id: fetch\n  - id: classify\n";
const MALFORMED = "key: value\n  bad indent: oops\n";
const path = (address: string) => parseOcPath(`oc://workflow.yaml/${address}`);
const set = (raw: string, address: string, value: string) =>
  setOcPath(parseYaml(raw), path(address), value);
const error = (reason: string) => expect.objectContaining({ reason });
const timestampSpelling = new Date("2001-12-15T00:00:00Z").toString();
const timestampRow = "2001-12-15: original";
const stringRow = `${JSON.stringify(timestampSpelling)}: untouched`;

describe("YAML", () => {
  it.each([
    { operation: "leaf replacement", address: "name", value: "updated" },
    { operation: "map insertion", address: "options/+enabled", value: "true" },
    { operation: "sequence append", address: "items/+", value: "2" },
    { operation: "indexed insertion", address: "items/+0", value: "2" },
  ])("preserves BOM, CRLF and numeric sources during $operation", ({ address, value }) => {
    const before =
      "\uFEFFid: 9007199254740993\r\nratio: 1.0000000000000001\r\nname: old\r\n" +
      "options: {}\r\nitems: [9007199254740995]\r\n";
    const ast = parseYaml(before);
    const result = setOcPath(ast, path(address), value);

    expect(result.raw.startsWith("\uFEFFid: 9007199254740993\r\n")).toBe(true);
    expect(result.raw).toContain("ratio: 1.0000000000000001\r\n");
    expect(result.raw).toContain("9007199254740995");
    expect(typeof parseYaml(result.raw).doc.get("id")).toBe("number");
    expect(ast.raw).toBe(before);
  });

  it("replaces the selected numeric source and keeps an unterminated source unterminated", () => {
    const raw = "untouched: 9007199254740993\nselected: 1.0000000000000001\n";
    expect(set(raw, "selected", "1").raw).toBe("untouched: 9007199254740993\nselected: 1\n");
    expect(set("name: old", "name", "new").raw).toBe("name: new");
    expect(parseYaml(set("name: old", "name", "new\n\n").raw).doc.get("name")).toBe("new\n\n");
    expect(set("count: 5\n", "count", "42").raw).toContain("count: 42");
  });

  it("changes only the selected value's bytes in a hand-formatted file", () => {
    const description = "word ".repeat(25).trim();
    const raw = [
      `description: ${description}`,
      "jobs:",
      "    build:",
      "        steps:",
      "        - run: make # build",
      "        - run: test",
      "",
      "",
      "tags: [ci, nightly]",
      "notes: >",
      "  first line",
      "  second line",
      "",
    ].join("\n");
    expect(set(raw, "jobs/build.steps.1.run", "make check").raw).toBe(
      raw.replace("- run: test", "- run: make check"),
    );
  });

  it("keeps the comment and newline when clearing a commented block scalar", () => {
    expect(set("name: |- # keep\n  old\n", "name", "").raw).toBe('name: "" # keep\n');
  });

  it("edits a value without warnings when the file has a collection key", () => {
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    try {
      const raw = "name: old\n? [build, nightly]\n: enabled\n";
      expect(set(raw, "name", "new").raw).toBe(raw.replace("old", "new"));
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("writes the exact value behind a numeric key shadowed by a string key", () => {
    const shadowed = set('outer:\n 1: |-\n   old\n "1": shadow\n', "outer/1", " leading");
    const outer = parseYaml(shadowed.raw).doc.get("outer", true);
    expect(isMap(outer) && outer.items.map((pair) => (pair.value as Scalar).value)).toEqual([
      " leading",
      "shadow",
    ]);
  });

  it.each([
    ["a long value under deeper indentation", "outer:\n    key: short\n    next: 1\n", "outer/key"],
    ["an alias-heavy document", `key: short\nbase: &b v\nrefs:\n${"  - *b\n".repeat(101)}`, "key"],
  ])("falls back to a full rendering for %s", (_case, raw, address) => {
    const value = "word ".repeat(25).trim();
    expect(parseYaml(set(raw, address, value).raw).doc.getIn(address.split("/"))).toBe(value);
  });
  it.each([
    [LOBSTER, "missing", "unresolved"],
    [MALFORMED, "key", "parse-error"],
    ["items: []\n", "items/$last", "unresolved"],
  ])("rejects direct edits of %s at %s: %s", (raw, address, reason) => {
    expect(() => setYamlOcPath(parseYaml(raw), path(address), "x")).toThrow(error(reason));
  });

  it("reports parse-error before inserting into a malformed document", () => {
    const ast = parseYaml(MALFORMED);
    const root = parseOcPath("oc://workflow.yaml");
    const insert = () => insertYamlOcPath(ast, root, { kind: "keyed", key: "next" }, "x");
    expect(insert).toThrow(error("parse-error"));
  });

  it.each([
    [LOBSTER, "steps/$first/id", "fetch-renamed", "id: fetch-renamed"],
    [LOBSTER, "steps/$last/id", "classify-renamed", "id: classify-renamed"],
    [LOBSTER, "alias", "renamed", "alias: renamed"],
    ["config:\n  a: 1\n  b: 2\n  c: 3\n", "config/$first", 99, "a: 99"],
    ["config:\n  a: 1\n  b: 2\n  c: 3\n", "config/$last", 99, "c: 99"],
  ])("edits %s at %s", (raw, address, value, expected) => {
    expect(setYamlOcPath(parseYaml(raw), path(address), value).raw).toContain(expected);
  });

  it.each(["x.yaml", "x.yml", "x.lobster"])("infers YAML for %s", (file) => {
    expect(inferKind(file)).toBe("yaml");
  });
  it.each([
    { text: "1", key: 1 },
    { text: "true", key: true },
    { text: "null", key: null },
  ])("edits a YAML map's native $text key", ({ text, key }) => {
    const result = set(`${text}: old\nuntouched: keep\n`, text, "updated");
    const written = parseYaml(result.raw).doc;
    expect(written.get(key)).toBe("updated");
    expect(written.get("untouched")).toBe("keep");
    expect(() => set(`${text}: old\n`, `+${text}`, "new")).toThrow(error("unresolved"));
  });

  it.each([
    [LOBSTER, "name", { kind: "leaf", valueText: "inbox-triage", leafType: "string" }],
    [LOBSTER, "alias", { kind: "leaf", valueText: "inbox-triage", leafType: "string" }],
    [LOBSTER, "steps.0", { kind: "node", descriptor: "yaml-map" }],
    ["name: inbox\n", "+owner", { kind: "insertion-point", container: "yaml-map" }],
    ["- a\n", "+", { kind: "insertion-point", container: "yaml-seq" }],
  ])("resolves %s at %s", (raw, address, expected) => {
    expect(resolveOcPath(parseYaml(raw), path(address))).toMatchObject(expected);
  });

  it("resolveOcPath rejects insertion under scalar root", () => {
    expect(resolveOcPath(parseYaml("hello\n"), path("+"))).toBeNull();
  });

  it.each([
    ["count: 5\n", "count", "abc", "parse-error"],
    ["config:\n  a: 1\n", "config/+a", "99", "unresolved"],
    ["config:\n  false: old\n", "config/+false", "new", "unresolved"],
  ])("rejects universal edits of %s at %s", (raw, address, value, reason) => {
    expect(() => set(raw, address, value)).toThrow(error(reason));
  });

  it.each([
    [[timestampRow], "original"],
    [[timestampRow, stringRow], "original"],
    [[stringRow, timestampRow], "untouched"],
  ] as const)("does not redirect edits after cloning: %s", (rows, valueText) => {
    const raw = `%YAML 1.1\n---\n${rows.join("\n")}\n`;
    const ast = parseYaml(raw);
    const targetPath = parseOcPath(`oc://x.yaml/${JSON.stringify(timestampSpelling)}`);
    expect(resolveOcPath(ast, targetPath)).toMatchObject({ valueText, line: 3 });
    if (valueText === "untouched") {
      const result = setOcPath(ast, targetPath, "updated");
      expect(result.raw).toBe(raw.replace(": untouched", ": updated"));
    } else {
      expect(() => setOcPath(ast, targetPath, "updated")).toThrow(error("unresolved"));
    }
    expect(ast.raw).toBe(raw);
  });

  it.each([
    ["items: []\n", "items/+", '"a"', "items: [ a ]"],
    ["true: old\n", "+false", "new", '"false": new'],
  ])("inserts into %s at %s", (raw, address, value, expected) => {
    expect(set(raw, address, value).raw).toContain(expected);
  });

  it.each([
    ["token: safe\n", "token", REDACTED_SENTINEL],
    ["items: []\n", "items/+", `{"token":"${REDACTED_SENTINEL}"}`],
    ["config:\n  safe: 1\n", `config/+${REDACTED_SENTINEL}`, "2"],
    ["items: []\n", "items/+", `{"${REDACTED_SENTINEL}":"2"}`],
  ])("rejects sentinel-bearing YAML before raw emit: %s at %s", (raw, address, value) => {
    expect(() => set(raw, address, value)).toThrow(OcEmitSentinelError);
  });
  it("stops recursive alias cycles without dropping the first edge", () => {
    const ast = parseYaml("root: &root\n  label: ok\n  self: *root\n");
    const matches = findOcPaths(ast, path("**/label"));
    expect(matches.map(({ path: p }) => p.section)).toEqual(["root", "root.self"]);
  });
});
