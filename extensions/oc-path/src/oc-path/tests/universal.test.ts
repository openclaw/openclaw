import { parse as parseJsoncValue } from "jsonc-parser/lib/esm/main.js";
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
  ])("resolves insertion target %s %s", (ast, uri, container) => {
    expect(resolve(ast, uri)).toMatchObject({ kind: "insertion-point", container });
  });

  it.each([
    [parseJsonc('{ "k": 42 }'), "oc://config/k/+"],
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

  const commentedJsonc = [
    "{",
    '  "items": [',
    '    { "id": "a" }, // first',
    "    // fallback",
    '    { "id": "b" } // second',
    "  ],",
    '  "plugins": {',
    '    "github": { "enabled": true } // vcs',
    "  }",
    "}",
    "",
  ];
  it.each([
    [
      "appended array item",
      "items/+",
      '{"id":"c"}',
      [4, 5, ['    { "id": "b" }, // second', "    {", '      "id": "c"', "    }"]],
    ],
    [
      "indexed array item",
      "items/+1",
      '{"id":"new"}',
      [3, 3, ["    {", '      "id": "new"', "    },"]],
    ],
    [
      "object key",
      "plugins/+slack",
      '{"enabled":false}',
      [
        7,
        8,
        [
          '    "github": { "enabled": true }, // vcs',
          '    "slack": {',
          '      "enabled": false',
          "    }",
        ],
      ],
    ],
  ] as const)(
    "keeps neighboring JSONC comments on their own entries when inserting an %s",
    (_kind, path, value, [from, to, lines]) => {
      const expected = commentedJsonc.toSpliced(from, to - from, ...lines).join("\n");
      const raw = commentedJsonc.join("\n");
      expect(edit(parseJsonc(raw), `oc://config.jsonc/${path}`, value).raw).toBe(expected);
    },
  );

  it.each([
    ["first", "items/+0", ["{", '  "items": [']],
    ["middle", "items/+1", ["{", '  "items": [', '    { "id": "z" },']],
  ] as const)(
    "inserts a %s JSONC array item above a block comment that contains //",
    (_position, path, head) => {
      const tail = [
        "    /* disabled old entries:",
        "    // legacy fallback */",
        '    { "id": "a" }',
      ];
      const raw = [...head, ...tail, "  ]", "}", ""].join("\n");
      for (const [value, entry] of [
        ['{"id":"new"}', ["    {", '      "id": "new"', "    },"]],
        ['{"glob":"src/**/*.ts"}', ["    {", '      "glob": "src/**/*.ts"', "    },"]],
      ] as const) {
        const result = edit(parseJsonc(raw), `oc://c.jsonc/${path}`, value);
        expect(result.raw).toBe([...head, ...entry, ...tail, "  ]", "}", ""].join("\n"));
        const items = parseJsoncValue(result.raw).items;
        expect(items).toHaveLength(head.length);
        expect(items.at(-2)).toEqual(JSON.parse(value));
        expect(items.at(-1)).toEqual({ id: "a" });
      }
    },
  );

  it.each([
    ["no comment follows the previous entry", "    1", ["    /* describes 2 */,"]],
    [
      "a line comment follows the previous entry",
      "    1 // describes 1",
      ["    /* describes 2 */,"],
    ],
    [
      "several comments sit above the comma",
      "    1 /* about 1 */ // describes 1",
      ["    // describes 2", "    /* more about 2 */ ,"],
    ],
  ] as const)(
    "keeps comments above a separator comma with the next entry when %s",
    (_name, previous, group) => {
      const raw = ["{", '  "items": [', previous, ...group, "    2", "  ]", "}", ""].join("\n");
      const result = edit(parseJsonc(raw), "oc://c.jsonc/items/+1", "3");
      expect(result.raw).toBe(
        [
          "{",
          '  "items": [',
          `${previous.replace(/^( {4}1)/, "$1,")}`,
          "    3",
          ...group,
          "    2",
          "  ]",
          "}",
          "",
        ].join("\n"),
      );
      expect(parseJsoncValue(result.raw).items).toEqual([1, 3, 2]);
    },
  );

  it("inserts after a separator comma on its own line, between the neighbouring comments", () => {
    const raw = '{\n  "items": [\n    1 // describes 1\n    ,\n    // describes 2\n    2\n  ]\n}\n';
    expect(edit(parseJsonc(raw), "oc://c.jsonc/items/+1", "3").raw).toBe(
      '{\n  "items": [\n    1 // describes 1\n    ,\n    3,\n    // describes 2\n    2\n  ]\n}\n',
    );
  });

  it.each([
    ["the separator has a line of its own", "    1\n    ,", " // describes 2"],
    [
      "a block comment ends on the separator line",
      "    1 /* describes 1\n    more */ ,",
      " // describes 2",
    ],
    [
      "a line comment ends the line above the separator",
      "    1 // describes 1\n    ,",
      " // describes 2",
    ],
    [
      "several comments follow the separator",
      "    1 // describes 1\n    ,",
      " /* about */ // describes 2",
    ],
    [
      "a block comment after the separator spans lines",
      "    1 // describes 1\n    ,",
      " /* describes 2\n       more */",
    ],
    [
      "a spanning block comment and a line comment follow the separator",
      "    1 // describes 1\n    ,",
      " /* describes 2\n       more */ // and more",
    ],
    [
      "a second block comment starts where a spanning one ends",
      "    1 /* about 1\n    continued */ /* still about 1 */,",
      " // describes 2",
    ],
    [
      "a line comment follows a spanning block comment before the separator",
      "    1 /* about 1\n    continued */ // still about 1\n    ,",
      " // describes 2",
    ],
  ] as const)(
    "keeps the comments after a separator on a later line with the next entry when %s",
    (_name, before, after) => {
      const raw = `{\n  "items": [\n${before}${after}\n    // more about 2\n    2\n  ]\n}\n`;
      expect(edit(parseJsonc(raw), "oc://c.jsonc/items/+1", "3").raw).toBe(
        `{\n  "items": [\n${before}\n    3,\n    ${after.trimStart()}\n    // more about 2\n    2\n  ]\n}\n`,
      );
    },
  );

  it.each(["\r", "\r\n"])("keeps comments on the right entries with %j line breaks", (eol) => {
    const lines = (text: string) => text.replaceAll("\n", eol);
    const leading = lines('{\n  "items": [\n    1, // about 1\n    // about 2\n    2\n  ]\n}\n');
    expect(edit(parseJsonc(leading), "oc://c.jsonc/items/+1", "3").raw).toBe(
      lines('{\n  "items": [\n    1, // about 1\n    3,\n    // about 2\n    2\n  ]\n}\n'),
    );
    const separator = lines(
      '{\n  "items": [\n    1 // describes 1\n    , // describes 2\n    2\n  ]\n}\n',
    );
    expect(edit(parseJsonc(separator), "oc://c.jsonc/items/+1", "3").raw).toBe(
      lines(
        '{\n  "items": [\n    1 // describes 1\n    ,\n    3,\n    // describes 2\n    2\n  ]\n}\n',
      ),
    );
  });

  it("keeps the comment after a bare CR above the entry it describes", () => {
    const raw = '{\n  "items": [\n    1, // about 1\r    // about 2\n    2\n  ]\n}\n';
    expect(edit(parseJsonc(raw), "oc://c.jsonc/items/+1", "3").raw).toBe(
      '{\n  "items": [\n    1, // about 1\r    3,\n    // about 2\n    2\n  ]\n}\n',
    );
  });

  it("still inserts when the next entry follows a spanning block comment on its last line", () => {
    const raw = '{\n  "items": [\n    1\n    , /* about 2\n       more */ 2\n  ]\n}\n';
    const result = edit(parseJsonc(raw), "oc://c.jsonc/items/+1", "3");
    expect(parseJsoncValue(result.raw).items).toEqual([1, 3, 2]);
    expect(result.raw).toContain("more */ 2");
  });

  it("still inserts when the next entry shares the separator line", () => {
    const raw = '{\n  "items": [\n    1\n    , /* about 2 */ 2\n  ]\n}\n';
    const result = edit(parseJsonc(raw), "oc://c.jsonc/items/+1", "3");
    expect(parseJsoncValue(result.raw).items).toEqual([1, 3, 2]);
    expect(result.raw).toContain("/* about 2 */ 2");
  });

  it("keeps a standalone block comment above the entry it describes", () => {
    const raw =
      '{\n  "items": [\n    { "id": "a" },\n    /* describes b */\n    { "id": "b" }\n  ]\n}\n';
    expect(edit(parseJsonc(raw), "oc://c.jsonc/items/+1", '{"id":"new"}').raw).toBe(
      '{\n  "items": [\n    { "id": "a" },\n    {\n      "id": "new"\n    },\n    /* describes b */\n    { "id": "b" }\n  ]\n}\n',
    );
  });

  it.each([
    [
      "a block comment that spans lines",
      ["/* why 1 is the default", "       continued */"],
      ["/* why 1 is the default", "       continued */"],
    ],
    ["a line comment", ["// why 1 is the default"], ["// why 1 is the default"]],
    ["a one-line block comment", ["/* why 1 */"], ["/* why 1 */"]],
    [
      "a block and a line comment",
      ["/* why 1 */ // and more", "    // still about 1"],
      ["/* why 1 */ // and more", "    // still about 1"],
    ],
  ] as const)(
    "keeps %s that starts on the opening bracket line with the first item",
    (_kind, comment, moved) => {
      const raw = ["{", `  "items": [ ${comment[0]}`, ...comment.slice(1), "    1", "  ]", "}", ""];
      const expected = [
        "{",
        '  "items": [',
        "    3,",
        `    ${moved[0]}`,
        ...moved.slice(1),
        "    1",
        "  ]",
        "}",
        "",
      ];
      for (const eol of ["\n", "\r\n"]) {
        const result = edit(parseJsonc(raw.join(eol)), "oc://c.jsonc/items/+0", "3");
        expect(result.raw).toBe(expected.join(eol));
      }
    },
  );

  it.each([
    [
      "a line comment",
      [
        '  "items": [ // Array entries are ordered by priority',
        "",
        "    // Default entry",
        "    1",
      ],
      [
        '  "items": [ // Array entries are ordered by priority',
        "",
        "    3,",
        "    // Default entry",
        "    1",
      ],
    ],
    [
      "a block comment",
      ['  "items": [ /* ordered by priority */', "", "    1"],
      ['  "items": [ /* ordered by priority */', "", "    3,", "    1"],
    ],
    [
      "two comment groups",
      ['  "items": [ // header', "    // more header", "", "    // Default entry", "    1"],
      [
        '  "items": [ // header',
        "    // more header",
        "",
        "    3,",
        "    // Default entry",
        "    1",
      ],
    ],
  ] as const)(
    "keeps %s on the opening bracket line when a blank line separates it from the first item",
    (_kind, body, expected) => {
      const wrap = (lines: readonly string[], eol: string) =>
        ["{", ...lines, "  ]", "}", ""].join(eol);
      for (const eol of ["\n", "\r\n"]) {
        const result = edit(parseJsonc(wrap(body, eol)), "oc://c.jsonc/items/+0", "3");
        expect(result.raw).toBe(wrap(expected, eol));
      }
    },
  );

  it.each([
    [
      "a comment above the next entry",
      ["    1", "    , // Remaining entries are optional", "", "    // Default fallback", "    2"],
      [
        "    1",
        "    , // Remaining entries are optional",
        "",
        "    3,",
        "    // Default fallback",
        "    2",
      ],
    ],
    [
      "no comment above the next entry",
      ["    1", "    , /* optional */", "", "    2"],
      ["    1", "    , /* optional */", "", "    3,", "    2"],
    ],
    [
      "a continuation comment before the blank line",
      [
        "    1",
        "    , // Remaining entries are optional",
        "    // In priority order",
        "",
        "    // Default fallback",
        "    2",
      ],
      [
        "    1",
        "    , // Remaining entries are optional",
        "    // In priority order",
        "",
        "    3,",
        "    // Default fallback",
        "    2",
      ],
    ],
    [
      "a continuation block before the blank line",
      ["    1", "    , // Remaining entries", "    /* are optional */", "", "    2"],
      ["    1", "    , // Remaining entries", "    /* are optional */", "", "    3,", "    2"],
    ],
    [
      "a block that starts before the comma",
      [
        "    1",
        "    /* Remaining entries are optional */, // In priority order",
        "",
        "    // Default fallback",
        "    2",
      ],
      [
        "    1",
        "    /* Remaining entries are optional */, // In priority order",
        "",
        "    3,",
        "    // Default fallback",
        "    2",
      ],
    ],
    [
      "only a block before the comma",
      [
        "    1",
        "    /* Remaining entries are optional */,",
        "",
        "    // Default fallback",
        "    2",
      ],
      [
        "    1",
        "    /* Remaining entries are optional */,",
        "",
        "    3,",
        "    // Default fallback",
        "    2",
      ],
    ],
    [
      "a multiline block that ends on the separator line",
      [
        "    1",
        "    /* Remaining entries",
        "    are optional */, // In priority order",
        "",
        "    // Default fallback",
        "    2",
      ],
      [
        "    1",
        "    /* Remaining entries",
        "    are optional */, // In priority order",
        "",
        "    3,",
        "    // Default fallback",
        "    2",
      ],
    ],
    [
      "a multiline block with a blank line inside it",
      [
        "    1",
        "    /* Remaining entries",
        "",
        "    are optional */, // In priority order",
        "",
        "    // Default fallback",
        "    2",
      ],
      [
        "    1",
        "    /* Remaining entries",
        "",
        "    are optional */, // In priority order",
        "",
        "    3,",
        "    // Default fallback",
        "    2",
      ],
    ],
    [
      "comment lines that lead into the separator line",
      [
        "    1",
        "    // Remaining entries",
        "    /* are optional */,",
        "",
        "    // Default fallback",
        "    2",
      ],
      [
        "    1",
        "    // Remaining entries",
        "    /* are optional */,",
        "",
        "    3,",
        "    // Default fallback",
        "    2",
      ],
    ],
  ] as const)(
    "keeps a separator-line comment detached by a blank line on the separator with %s",
    (_kind, body, expected) => {
      const wrap = (lines: readonly string[], eol: string) =>
        ["{", '  "items": [', ...lines, "  ]", "}", ""].join(eol);
      for (const eol of ["\n", "\r\n"]) {
        const result = edit(parseJsonc(wrap(body, eol)), "oc://c.jsonc/items/+1", "3");
        expect(result.raw).toBe(wrap(expected, eol));
      }
    },
  );

  it("puts an indexed item below a detached header and above the comment attached to the comma", () => {
    const wrap = (lines: readonly string[]) =>
      ["{", '  "items": [', ...lines, "  ]", "}", ""].join("\n");
    const body = [
      "    1",
      "    // Remaining entries are optional",
      "",
      "    /* Default fallback */,",
      "    2",
    ];
    expect(edit(parseJsonc(wrap(body)), "oc://c.jsonc/items/+1", "3").raw).toBe(
      wrap([
        "    1,",
        "    // Remaining entries are optional",
        "",
        "    3",
        "    /* Default fallback */,",
        "    2",
      ]),
    );
  });

  it("keeps the previous trailing comment when the displaced item has an inline block comment", () => {
    const wrap = (lines: readonly string[]) =>
      ["{", '  "items": [', ...lines, "  ]", "}", ""].join("\n");
    const body = ["    1, // describes 1", "    /* describes 2 */ 2"];
    expect(edit(parseJsonc(wrap(body)), "oc://c.jsonc/items/+1", "3").raw).toBe(
      wrap(["    1, // describes 1", "    3,", "    /* describes 2 */ 2"]),
    );
  });

  it("treats a blank line right before the separator comma as the end of the header", () => {
    const wrap = (lines: readonly string[]) =>
      ["{", '  "items": [', ...lines, "  ]", "}", ""].join("\n");
    const body = [
      "    1",
      "    // Remaining entries are optional",
      "",
      "    , /* Default fallback */",
      "    2",
    ];
    expect(edit(parseJsonc(wrap(body)), "oc://c.jsonc/items/+1", "3").raw).toBe(
      wrap([
        "    1",
        "    // Remaining entries are optional",
        "",
        "    ,",
        "    3,",
        "    /* Default fallback */",
        "    2",
      ]),
    );
  });

  it("puts an indexed item above a multiline block that ends on the displaced item's line", () => {
    const wrap = (lines: readonly string[]) =>
      ["{", '  "items": [', ...lines, "  ]", "}", ""].join("\n");
    const body = ["    1, // describes 1", "    /* describes 2", "    continued */ 2"];
    expect(edit(parseJsonc(wrap(body)), "oc://c.jsonc/items/+1", "3").raw).toBe(
      wrap(["    1, // describes 1", "    3,", "    /* describes 2", "    continued */ 2"]),
    );
  });

  it.each([
    [
      "an indexed insert after a separator line that opens the block",
      "items/+1",
      ["    1 // describes 1", "    , /* describes 2", "    continued */ 2"],
      ["    1 // describes 1", "    ,", "    3,", "    /* describes 2", "    continued */ 2"],
    ],
    [
      "an indexed insert after a same-line comma whose next block crosses lines",
      "items/+1",
      ["    1 /* describes 1 */, /* describes 2", "    continued */ 2"],
      ["    1 /* describes 1 */,", "    3,", "    /* describes 2", "    continued */ 2"],
    ],
    [
      "an indexed insert before an item that shares the comma line",
      "items/+1",
      ["    1 // describes 1", "    , /* describes 2 */ 2"],
      ["    1 // describes 1", "    ,", "    3,", "    /* describes 2 */ 2"],
    ],
    [
      "an indexed insert before a pre-comma block on the displaced item's line",
      "items/+1",
      ["    1 // describes 1", "    /* describes 2 */, 2"],
      ["    1, // describes 1", "    3", "    /* describes 2 */, 2"],
    ],
    [
      "an indexed insert after a same-line comma whose next block closes above the item",
      "items/+1",
      ["    1 /* describes 1 */, /* describes 2", "    continued */", "    2"],
      ["    1 /* describes 1 */,", "    3,", "    /* describes 2", "    continued */", "    2"],
    ],
    [
      "an indexed insert after a same-line comma whose comment run ends in a multiline block",
      "items/+1",
      [
        "    1 /* describes 1 */, /* fallback for 2 */ /* more about 2",
        "    continued */",
        "    2",
      ],
      [
        "    1 /* describes 1 */,",
        "    3,",
        "    /* fallback for 2 */ /* more about 2",
        "    continued */",
        "    2",
      ],
    ],
    [
      "an append after an item whose block starts on the previous item's line",
      "items/+",
      ["    1, /* fallback", "    continued */ 2 // describes 2"],
      ["    1, /* fallback", "    continued */ 2, // describes 2", "    3"],
    ],
  ] as const)("keeps trailing comments in place for %s", (_case, path, body, expected) => {
    const wrap = (lines: readonly string[]) =>
      ["{", '  "items": [', ...lines, "  ]", "}", ""].join("\n");
    expect(edit(parseJsonc(wrap(body)), `oc://c.jsonc/${path}`, "3").raw).toBe(wrap(expected));
  });

  it("puts a first item above an opening-bracket block that ends beside the old first item", () => {
    const raw = [
      "{",
      '  "items": [ /* why 1 is the default',
      "    continued */ 1",
      "  ]",
      "}",
      "",
    ].join("\n");
    expect(edit(parseJsonc(raw), "oc://c.jsonc/items/+0", "3").raw).toBe(
      [
        "{",
        '  "items": [',
        "    3,",
        "    /* why 1 is the default",
        "    continued */ 1",
        "  ]",
        "}",
        "",
      ].join("\n"),
    );
  });

  it("keeps an inline array with a leading block on the formatter path", () => {
    const raw = ["{", '  "items": [ /* first */ 1, 2]', "}", ""].join("\n");
    expect(edit(parseJsonc(raw), "oc://c.jsonc/items/+0", "3").raw).toBe(
      ["{", '  "items": [', "    3, /* first */", "    1,", "    2", "  ]", "}", ""].join("\n"),
    );
  });

  it("puts a first item above an opening-bracket block that ends at the end of the file", () => {
    const raw = ['{"items": [ /* default entry', "    continued */ 1]}"].join("\n");
    expect(edit(parseJsonc(raw), "oc://c.jsonc/items/+0", "3").raw).toBe(
      ['{"items": [', "    3,", "    /* default entry", "    continued */ 1]}"].join("\n"),
    );
  });

  it("moves an attached separator comment group down with the next entry", () => {
    const wrap = (lines: readonly string[]) =>
      ["{", '  "items": [', ...lines, "  ]", "}", ""].join("\n");
    const body = ["    1", "    , // describes 2", "    // more about 2", "    2"];
    expect(edit(parseJsonc(wrap(body)), "oc://c.jsonc/items/+1", "3").raw).toBe(
      wrap(["    1", "    ,", "    3,", "    // describes 2", "    // more about 2", "    2"]),
    );
  });

  it("keeps a long line of comments above the first item", () => {
    const line = `    ${Array.from({ length: 20000 }, () => "/*x*/").join(" ")}`;
    const raw = ["{", '  "items": [', line, "    1", "  ]", "}", ""].join("\n");
    expect(edit(parseJsonc(raw), "oc://c.jsonc/items/+0", "3").raw).toBe(
      ["{", '  "items": [', "    3,", line, "    1", "  ]", "}", ""].join("\n"),
    );
  });

  it("keeps a long comment group above the first item", () => {
    const comments = Array.from({ length: 2000 }, (_, index) => `    // note ${index}`);
    const raw = ["{", '  "items": [', ...comments, "    1", "  ]", "}", ""].join("\n");
    expect(edit(parseJsonc(raw), "oc://c.jsonc/items/+0", "3").raw).toBe(
      ["{", '  "items": [', "    3,", ...comments, "    1", "  ]", "}", ""].join("\n"),
    );
  });

  it.each([
    [
      "first",
      "items/+0",
      ["{", '  "items": ['],
      ["    /* disabled by default */ // waiting for SSO"],
    ],
    [
      "middle",
      "items/+1",
      ["{", '  "items": [', '    { "id": "z" }, /* old */ // keep with z'],
      ["    /* disabled by default */ // waiting for SSO"],
    ],
  ] as const)(
    "keeps a %s line of several comments above the entry it describes",
    (_position, path, head, comments) => {
      const tail = [...comments, '    { "id": "a" }', "  ]", "}", ""];
      const result = edit(
        parseJsonc([...head, ...tail].join("\n")),
        `oc://c.jsonc/${path}`,
        '{"id":"new"}',
      );
      expect(result.raw).toBe(
        [...head, "    {", '      "id": "new"', "    },", ...tail].join("\n"),
      );
    },
  );

  it.each([
    [
      "a block and a line comment",
      "1 /* old */ // keep with 1",
      "1, /* old */ // keep with 1",
      "2",
    ],
    ["two block comments", "1 /* a */ /* b */", "1, /* a */ /* b */", "2"],
    ["a trailing comma and two comments", "1, /* old */ // keep", "1, /* old */ // keep", "2,"],
    ["a comma after a block comment", "1 /* describes 1 */,", "1 /* describes 1 */,", "2,"],
    [
      "a block comment that continues on the next line",
      "1 /* describes 1\n       and more */",
      "1, /* describes 1\n       and more */",
      "2",
    ],
    [
      "a comment on the next line",
      "1\n    // about the next entry",
      "1,\n    2\n    // about the next entry",
      "",
    ],
  ])("keeps %s with the last entry when appending", (_case, last, kept, added) => {
    const raw = `{\n  "items": [\n    0,\n    ${last}\n  ]\n}\n`;
    const result = edit(parseJsonc(raw), "oc://config.jsonc/items/+", "2");
    const next = added ? `\n    ${added}` : "";
    expect(result.raw).toBe(`{\n  "items": [\n    0,\n    ${kept}${next}\n  ]\n}\n`);
    expect(parseJsoncValue(result.raw).items).toEqual([0, 1, 2]);
  });

  it.each([
    [
      "an array closed after a multi-line comment",
      '{\n  "items": [\n    0,\n    1 /* describes 1\n       more */]\n}\n',
      "items/+",
      '{\n  "items": [\n    0,\n    1, /* describes 1\n       more */\n    2\n  ]\n}\n',
    ],
    [
      "an array closed after a comment on the same line",
      '{\n  "items": [\n    0,\n    1 /* describes 1 */ ]\n}\n',
      "items/+",
      '{\n  "items": [\n    0,\n    1, /* describes 1 */\n    2\n  ]\n}\n',
    ],
    [
      "an object closed after a multi-line comment",
      '{\n  "plugins": {\n    "a": 1 /* about a\n       more */}\n}\n',
      "plugins/+b",
      '{\n  "plugins": {\n    "a": 1, /* about a\n       more */\n    "b": 2\n  }\n}\n',
    ],
    [
      "a file that ends at the closing brace",
      '{\n  "items": [\n    1 /* describes 1 */]}',
      "items/+",
      '{\n  "items": [\n    1, /* describes 1 */\n    2\n  ]}',
    ],
  ])("keeps comments with the last entry in %s", (_case, raw, path, expected) => {
    expect(edit(parseJsonc(raw), `oc://config.jsonc/${path}`, "2").raw).toBe(expected);
  });

  it("appends a JSONC array item after a CRLF trailing comment", () => {
    const raw = '{\r\n  "items": [\r\n    1 // one\r\n  ]\r\n}\r\n';
    expect(edit(parseJsonc(raw), "oc://config.jsonc/items/+", "2").raw).toBe(
      '{\r\n  "items": [\r\n    1, // one\r\n    2\r\n  ]\r\n}\r\n',
    );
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
