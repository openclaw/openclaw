import { describe, expect, it } from "vitest";
import { parseJsonc } from "../jsonc/parse.js";
import { parseJsonl } from "../jsonl/parse.js";
import { parseOcPath } from "../oc-path.js";
import { parseMd } from "../parse.js";
import { REDACTED_SENTINEL } from "../sentinel.js";
import { resolveOcPath, setOcPath, type OcAst } from "../universal.js";
import { parseYaml } from "../yaml/parse.js";

function resolve(ast: OcAst, uri: string) {
  return resolveOcPath(ast, parseOcPath(uri));
}

function edit(ast: OcAst, uri: string, value: string, options?: Parameters<typeof setOcPath>[3]) {
  return setOcPath(ast, parseOcPath(uri), value, options);
}

function expectEditError(ast: OcAst, uri: string, value: string, reason: string) {
  const before = structuredClone(ast);
  expect(() => edit(ast, uri, value)).toThrow(expect.objectContaining({ reason }));
  expect(ast).toEqual(before);
}

function expectLeaf(match: ReturnType<typeof resolve>, valueText: string, leafType = "string") {
  expect(match).toMatchObject({ kind: "leaf", leafType, valueText });
}

describe("resolveOcPath", () => {
  it.each([
    ["Markdown", () => parseMd("---\nname: github\n---\n\n## Boundaries\n\n- enabled: true\n")],
    ["JSONC", () => parseJsonc('{ "enabled": true }')],
    ["JSONL", () => parseJsonl('{"enabled":true}\n')],
    ["YAML", () => parseYaml("enabled: true\n")],
  ])("preserves file-root identity and unresolved results for %s", (_kind, parse) => {
    const ast = parse();
    const root = resolve(ast, "oc://X");
    expect(root).toMatchObject({ kind: "root", line: 1 });
    expect(root?.kind === "root" && root.ast).toBe(ast);
    expect(resolve(ast, "oc://X/missing")).toBeNull();
  });

  it("keeps a wrapped prose item addressable when a later line contains a colon", () => {
    const ast = parseMd("## Tools\n- Install dependencies\n  Note: first\n  second\n");
    expect(resolve(ast, "oc://X.md/tools/install-dependencies-note-first-second")).toMatchObject({
      kind: "node",
      descriptor: "md-item",
    });
  });

  it.each([
    [
      parseJsonc('{"n":null}'),
      "oc://config/n",
      { kind: "leaf", leafType: "null", valueText: "null" },
    ],
    [parseJsonc('{"arr":[1]}'), "oc://config/arr", { kind: "node", descriptor: "jsonc-array" }],
    [parseJsonl('{"event":"start"}\n'), "oc://log/L1", { kind: "node", descriptor: "jsonl-line" }],
  ])("resolves the value at %s %s", (ast, uri, expected) => {
    expect(resolve(ast, uri)).toMatchObject(expected);
  });

  it.each([
    [parseMd("## Tools\n"), "oc://X.md/tools/+", "md-section"],
    [parseMd("## Tools\n"), "oc://X.md/+", "md-file"],
    [parseMd("---\nname: x\n---\n"), "oc://X.md/[frontmatter]/+description", "md-frontmatter"],
    [parseJsonl(""), "oc://log/+", "jsonl-file"],
    [parseJsonc("{}"), "oc://config/+key", "jsonc-object"],
    [parseJsonc("[]"), "oc://config/+0", "jsonc-array"],
    [parseYaml("{}\n"), "oc://config/+key", "yaml-map"],
    [parseYaml("[]\n"), "oc://config/+0", "yaml-seq"],
  ])("resolves insertion target %s %s", (ast, uri, container) => {
    expect(resolve(ast, uri)).toMatchObject({ kind: "insertion-point", container });
  });

  it.each([
    [parseJsonc('{ "k": 42 }'), "oc://config/k/+"],
    [parseMd("## Tools\n"), "oc://X.md/+heading"],
    [parseMd("## Tools\n"), "oc://X.md/tools/+item"],
    [parseMd("## Tools\n"), "oc://X.md/[frontmatter]/+"],
    [parseMd("## Tools\n"), "oc://X.md/[frontmatter]/+invalid.key"],
    [parseJsonc("{}"), "oc://config/+"],
    [parseJsonc("[]"), "oc://config/+key"],
    [parseYaml("{}\n"), "oc://config/+"],
    [parseYaml("[]\n"), "oc://config/+key"],
    [parseJsonl('{"event":"start"}\n'), "oc://log/+event"],
    [parseJsonl('{"event":"start"}\n'), "oc://log/+0"],
    [parseJsonl('{"event":"start"}\n'), "oc://log/L1/+"],
    [parseMd("---\nname: x\n---\n"), "oc://X.md/[frontmatter]/name/absent"],
    [parseMd("---\nname: x\n---\n"), "oc://X.md/[frontmatter]/name/+added"],
  ])("returns null for an invalid target at %s %s", (ast, uri) => {
    expect(resolve(ast, uri)).toBeNull();
  });
  it("preserves source line lookup for numeric map keys", () => {
    const ast = parseYaml("name: x\n1: one\n");
    const m = resolve(ast, "oc://workflow.yaml/1");
    expect(m).toMatchObject({ kind: "leaf", leafType: "string", valueText: "one", line: 2 });
  });
});

describe("setOcPath", () => {
  it.each([
    ['{"é":true,"e\\u0301":true}', "e\u0301", "false", '{"é":true,"e\\u0301":false}', false],
    [
      '{"a":{"b":{"c":{"d":{"e":{"k":"deny"}}}}}}',
      "a/b/c/d/e/k",
      "allowlist",
      '{"a":{"b":{"c":{"d":{"e":{"k":"allowlist"}}}}}}',
      false,
    ],
    [
      '{"token":"old"}',
      "token",
      '{"source":"file","id":"/test"}',
      '{"token":{"source":"file","id":"/test"}}',
      true,
    ],
    [
      '{"plugins":{}}',
      "plugins.+gitlab",
      '{"token":"xyz","enabled":true}',
      '{"plugins":{"gitlab":{"token":"xyz","enabled":true}}}',
      false,
    ],
    ['{"items":[1,2]}', "items.+", "3", '{"items":[1,2,3]}', false],
    ['{"items":[1,3]}', "items.+1", "2", '{"items":[1,2,3]}', false],
  ])("edits JSONC %s at %s", (raw, path, value, expected, valueJson) => {
    const result = edit(parseJsonc(raw), "oc://openclaw.json/" + path, value, { valueJson });
    expect(JSON.parse(result.raw)).toEqual(JSON.parse(expected));
  });

  it.each([
    [parseJsonc('{"id":1}'), "oc://config/id", "9007199254740993"],
    [parseJsonc('{"id":1}'), "oc://config/id", "-9007199254740993"],
    [parseJsonc('{"id":1}'), "oc://config/id", "1000000000000000128"],
    [parseJsonc('{"id":1}'), "oc://config/id", "9007199254740993.0"],
    [parseJsonc('{"id":1}'), "oc://config/id", "1e-999"],
    [parseJsonl(""), "oc://log/+", '{"id":9007199254740991.000000000000000000001}'],
    [parseJsonl(""), "oc://log/+", '{"id":9.007199254740993e15}'],
    [parseJsonl(""), "oc://log/+", '{"id":9007199254740992.000000000000000000001}'],
    [parseJsonc('{"id":1}'), "oc://config/+event", '{"ids":[9007199254740993]}'],
    [parseJsonl('{"id":1}\n'), "oc://log/L1/id", "9007199254740993"],
    [parseJsonl('{"id":1}\n'), "oc://log/L1", '{"id":9007199254740993}'],
    [parseJsonl(""), "oc://log/+", '{"id":9007199254740993}'],
  ])("refuses a rounded integer at %s %s", (ast, uri, value) => {
    expectEditError(ast, uri, value, "parse-error");
  });

  it("accepts integer digits that survive JSON serialization", () => {
    const ast = parseJsonc('{"id":1}');
    expect(edit(ast, "oc://config/id", "1000000000000000100").raw).toContain("1000000000000000100");
  });

  it("checks integer literals in JSON replacements without changing strings", () => {
    const ast = parseJsonc('{"id":1}');
    const options = { valueJson: true };
    expect(() => edit(ast, "oc://config/id", "9007199254740993", options)).toThrow(
      expect.objectContaining({ reason: "parse-error" }),
    );
    expect(JSON.parse(edit(ast, "oc://config/id", '"9007199254740993"', options).raw)).toEqual({
      id: "9007199254740993",
    });
  });

  it.each([
    { value: "9007199254740992", expected: 9007199254740992 },
    { value: "9.007199254740992e15", expected: 9007199254740992 },
    { value: "0x20000000000000", expected: 9007199254740992 },
    { value: "1e21", expected: 1e21 },
    { value: "0", expected: 0 },
    { value: "1e2", expected: 100 },
    { value: "-0.0e-1", expected: 0 },
    { value: "1.25", expected: 1.25 },
    { value: "0x10", expected: 16 },
    { value: "1.", expected: 1 },
    { value: " 2 ", expected: 2 },
  ])("coerces nonblank numeric input $value", ({ value, expected }) => {
    const ast = parseJsonc('{"k":3}');
    expect(JSON.parse(edit(ast, "oc://config/k", value).raw)).toEqual({ k: expected });
  });

  it.each([
    [parseJsonc('{"k":1}'), "oc://config/k", "not-a-number", "parse-error"],
    [parseJsonc('{"k":true}'), "oc://config/k", "maybe", "parse-error"],
    [parseJsonl('{"event":"start"}\n'), "oc://log/L1", "not json", "parse-error"],
    [parseMd("---\nname: x\n---\n"), "oc://X.md/[frontmatter]/+name", "y", "type-mismatch"],
    [parseMd("---\nname: x\n---\n"), "oc://X.md/[frontmatter]/+9name", "y", "not-writable"],
    [parseMd("---\nname: x\n---\n"), "oc://X.md/[frontmatter]/+name.dot", "y", "not-writable"],
    [parseMd("---\nname: x\n---\n"), "oc://X.md/[frontmatter]/+café", "y", "not-writable"],
    [parseMd("---\nname: x\n---\n"), "oc://X.md/[frontmatter]/name/absent", "y", "unresolved"],
    [parseMd("---\nname: x\n---\n"), "oc://X.md/[frontmatter]/name/+added", "y", "not-writable"],
    [parseJsonc('{"plugins":{"github":"x"}}'), "oc://config/plugins/+github", '"y"', "unresolved"],
    [parseJsonc('{"items":[1,2]}'), "oc://config/items/+abc", "3", "type-mismatch"],
    [parseJsonl(""), "oc://log/+", "not json", "parse-error"],
    [parseJsonl('{"a":1}\n'), "oc://log/L1/+", "{}", "not-writable"],
    [parseJsonc("{}"), "oc://config/missing", "v", "unresolved"],
  ])("rejects invalid edit at %s %s with %s (%s)", expectEditError);

  it.each([
    [parseJsonc('{ "limit": 1 }'), "oc://openclaw.json/limit", "1e999", "parse-error"],
    [parseYaml("name: x\n"), "oc://X.yaml/name", "{}", "not-writable"],
    [parseMd("---\nname: x\n---\n"), "oc://X.md/[frontmatter]/name", "{}", "not-writable"],
  ])("rejects invalid JSON-value replacement at %s %s", (ast, uri, value, reason) => {
    const replace = () => edit(ast, uri, value, { valueJson: true });
    expect(replace).toThrow(expect.objectContaining({ reason }));
  });
  it.each(["description:\n", "description:\n  "])(
    "does not expose an empty inserted value as an editable field: %j",
    (value) => {
      const ast = parseMd("## Tools\n## Other\n- keep: stable\n");
      const inserted = edit(ast, "oc://X.md/tools/+", value);
      const field = "oc://X.md/tools/description/description";
      expect(resolve(inserted, field)).toBeNull();
      expectEditError(inserted, field, "updated", "no-item-kv");
      expect(inserted.raw).toContain("## Other\n- keep: stable\n");
    },
  );

  it.each(["\n", "\r\n"])("edits a wrapped field immediately after insertion with %j", (eol) => {
    const raw = "## Tools\n- keep: stable\n## Other\n- sibling: unchanged\n".replaceAll("\n", eol);
    const ast = parseMd(raw);
    const inserted = edit(ast, "oc://X.md/tools/+", "description: first line\n  second line");
    const field = "oc://X.md/tools/description/description";
    expectLeaf(resolve(inserted, field), "first line\n  second line");
    const edited = edit(inserted, field, "updated");
    const expected =
      "## Tools\n- keep: stable\n- description: updated\n## Other\n- sibling: unchanged\n";
    expect(edited.raw).toBe(expected.replaceAll("\n", eol));
    expectLeaf(resolve(parseMd(edited.raw), field), "updated");
    expect(ast.raw).toBe(raw);
  });

  it("refuses sentinel-bearing Markdown insertion values", () => {
    const uri = "oc://X.md/tools/+";
    const md = parseMd("## Tools\n- keep: stable\n");
    const before = structuredClone(md);
    for (const value of [REDACTED_SENTINEL, `before${REDACTED_SENTINEL}after`]) {
      expect(() => edit(md, uri, value)).toThrow(
        `emit refused to write "${REDACTED_SENTINEL}" sentinel literal at ${uri}`,
      );
      expect(md).toEqual(before);
    }
    const result = edit(md, `oc://X.md/[frontmatter]/+${REDACTED_SENTINEL}`, "safe");
    expect(result.raw).toBe(`---\n${REDACTED_SENTINEL}: safe\n---\n## Tools\n- keep: stable\n`);
  });

  it.each([
    ["section", "## Existing\n", "oc://X.md/+", "New Section", "## Existing\n\n## New Section\n"],
    [
      "frontmatter",
      "\uFEFF## Existing\r\n* keep: literal",
      "oc://X.md/[frontmatter]/+_Name-9",
      "x",
      "\uFEFF---\r\n_Name-9: x\r\n---\r\n## Existing\r\n* keep: literal",
    ],
    [
      "empty frontmatter",
      "\uFEFF---\r\n# keep\r\n---\r\n## Existing",
      "oc://X.md/[frontmatter]/+name",
      "x",
      "\uFEFF---\r\n# keep\r\nname: x\r\n---\r\n## Existing",
    ],
  ])("preserves output and input AST when inserting a %s", (_kind, raw, path, value, expected) => {
    const md = parseMd(raw);
    const before = structuredClone(md);
    const result = edit(md, path, value);
    expect(result.kind).toBe("md");
    expect(result.raw).toBe(expected);
    if (path.includes("[frontmatter]")) {
      expectLeaf(resolve(parseMd(result.raw), path.replace("/+", "/")), value);
    }
    expect(md).toEqual(before);
  });

  it.each([
    [parseMd("---\nn: x\n---\n"), "oc://X.md/[frontmatter]/n", "new", "---\nn: new\n---\n"],
    [parseJsonc('{"k":1}'), "oc://config/k", "99", '{"k":99}'],
    [parseJsonl('{"a":1}\n'), "oc://log/L1/a", "99", '{"a":99}\n'],
    [parseJsonl('{"a":1}\n'), "oc://log/L1", '{"event":"replaced"}', '{"event":"replaced"}\n'],
    [
      parseJsonl('{"event":"start"}\n'),
      "oc://log/+",
      '{"event":"step","n":1}',
      '{"event":"start"}\n{"event":"step","n":1}\n',
    ],
  ])("writes expected bytes without mutating %s at %s", (ast, uri, value, expected) => {
    const before = JSON.stringify(ast);
    expect(edit(ast, uri, value).raw).toBe(expected);
    expect(JSON.stringify(ast)).toBe(before);
  });
});
