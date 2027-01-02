import { assert, describe, expect, it } from "vitest";
import { findOcPaths } from "../find.js";
import type { JsoncValue } from "../jsonc/ast.js";
import { parseJsonc } from "../jsonc/parse.js";
import { parseJsonl } from "../jsonl/parse.js";
import { formatOcPath, OcPathError, parseOcPath } from "../oc-path.js";
import { parseMd } from "../parse.js";
import { resolveOcPath, setOcPath, type OcAst } from "../universal.js";
import { parseYaml } from "../yaml/parse.js";

function find(ast: OcAst, uri: string) {
  const results = findOcPaths(ast, parseOcPath(uri));
  for (const { path, match } of results) {
    expect(resolveOcPath(ast, parseOcPath(formatOcPath(path)))).toEqual(match);
  }
  return results;
}

function leafValues(results: ReturnType<typeof findOcPaths>): string[] {
  return results.map(({ match }) => {
    assert(match.kind === "leaf", "Expected a leaf match");
    return match.valueText;
  });
}

function formattedPaths(results: ReturnType<typeof findOcPaths>): string[] {
  return results.map(({ path }) => formatOcPath(path));
}

function nestedValue(keys: string[], value: unknown = 1): unknown {
  return keys.reduceRight<unknown>((child, key) => ({ [key]: child }), value);
}

function* objectChain(root: JsoncValue | null) {
  for (let node = root; node?.kind === "object";) {
    const next: JsoncValue | null = node.entries[0]?.value ?? null;
    yield node;
    node = next;
  }
}

function limitPropertyReads<T extends object>(nodes: Iterable<T>, key: keyof T, budget: number) {
  let reads = 0;
  for (const node of nodes) {
    const value = node[key];
    Object.defineProperty(node, key, {
      get() {
        assert(++reads <= budget, "AST expansion exceeded the read budget");
        return value;
      },
    });
  }
}

describe.each([
  ["a.json", parseJsonc],
  ["a.yaml", parseYaml],
  ["a.jsonl/L1", parseJsonl],
] as const)("addressable mapping keys in %s", (file, parse) => {
  const prefix = "oc://" + file + "/";
  it("keeps addressable siblings of oversized and control keys", () => {
    const key = "漢" + "a".repeat(4096 - Buffer.byteLength(prefix + "漢"));
    const ast = parse(JSON.stringify({ [key + "x"]: 1, "bad\u0001key": 3, name: "Ada", [key]: 2 }));
    expect(formattedPaths(find(ast, prefix + "*"))).toEqual([prefix + "name", prefix + key]);
  });

  it("does not confuse a tab with a literal backslash", () => {
    const keys = parse(
      JSON.stringify({
        "a\tb": { enabled: true, name: "skip" },
        "a\\tb": { enabled: false, name: "literal" },
        ok: { enabled: true, name: "keep" },
      }),
    );
    expect(leafValues(find(keys, prefix + "*/name"))).toEqual(["literal", "keep"]);
    expect(leafValues(find(keys, prefix + "[enabled=true]/name"))).toEqual(["keep"]);
    expect(find(keys, prefix + "$first/name")).toEqual([]);
  });
});

describe("empty string keys", () => {
  it.each([
    ["f.json", parseJsonc, '{"":"first","":"old","keep":"unchanged"}', '""'],
    ["f.yaml", parseYaml, '"": old\nkeep: unchanged\n', '""'],
    ["f.jsonl/L1", parseJsonl, '{"":"first","":"old","keep":"unchanged"}\n', '""'],
    ["f.json", parseJsonc, '{"":{"value":"old"},"keep":"unchanged"}', '""/value'],
    ["f.yaml", parseYaml, '"":\n  value: old\nkeep: unchanged\n', '""/value'],
    ["f.jsonl/L1", parseJsonl, '{"":{"value":"old"},"keep":"unchanged"}\n', '""/value'],
  ])("finds, resolves, and edits empty keys in %s (case %#)", (file, parse, raw, suffix) => {
    const ast = parse(raw);
    const prefix = "oc://" + file;
    const results = find(ast, prefix + "/*");
    expect(formattedPaths(results)).toEqual([prefix + '/""', prefix + "/keep"]);
    const target = parseOcPath(prefix + "/" + suffix);
    expect(resolveOcPath(ast, target)).toMatchObject({ kind: "leaf", valueText: "old" });
    const edited = setOcPath(ast, target, "new");
    expect(edited.raw).toBe(raw.replace("old", "new"));
    expect(resolveOcPath(edited, target)).toMatchObject({ kind: "leaf", valueText: "new" });
    expect(resolveOcPath(edited, parseOcPath(prefix + "/keep"))).toMatchObject({
      kind: "leaf",
      valueText: "unchanged",
    });
    expect(ast.raw).toBe(raw);
  });

  it.each([
    { file: "f.json", parse: parseJsonc },
    { file: "f.yaml", parse: parseYaml },
    { file: "f.jsonl/L1", parse: parseJsonl },
  ])("does not treat an empty key as array index zero in $file", ({ file, parse }) => {
    const ast = parse('["unchanged"]\n');
    const target = parseOcPath("oc://" + file + '/""');
    expect(resolveOcPath(ast, target)).toBeNull();
    expect(() => setOcPath(ast, target, "new")).toThrow(
      expect.objectContaining({ reason: "unresolved" }),
    );
  });
});

describe("single-match wildcard guards", () => {
  const ast = parseJsonc('{"steps":[{"id":"a","command":"foo"}]}');

  it("rejects recursive patterns in resolve with an actionable error", () => {
    expect(() => resolveOcPath(ast, parseOcPath("oc://wf/**"))).toThrow(OcPathError);
    expect(() => resolveOcPath(ast, parseOcPath("oc://wf/**"))).toThrow(
      expect.objectContaining({
        name: "OcPathError",
        code: "OC_PATH_WILDCARD_IN_RESOLVE",
        message: expect.stringContaining("findOcPaths"),
      }),
    );
  });

  it("rejects wildcard writes with an actionable reason", () => {
    expect(() => setOcPath(ast, parseOcPath("oc://wf/steps/*/command"), "bar")).toThrow(
      expect.objectContaining({
        reason: "wildcard-not-allowed",
        detail: expect.stringContaining("findOcPaths"),
      }),
    );
  });
});

describe("findOcPaths — JSONC", () => {
  it("returns no matches for an unresolved concrete path", () => {
    expect(findOcPaths(parseJsonc('{"name":"x"}'), parseOcPath("oc://wf/missing"))).toEqual([]);
  });

  it.each([
    ['{"items":{"zeta.key":10,"alpha":20}}', "$first", '"zeta.key"', "10"],
    ['{"items":[10,20,30]}', "$last", "2", "30"],
  ])("concretizes positional paths in %s", (raw, position, key, value) => {
    const ast = parseJsonc(raw);
    const pattern = parseOcPath("oc://config/items/" + position);
    const out = findOcPaths(ast, pattern);
    expect(formattedPaths(out)).toEqual(["oc://config/items/" + key]);
    expect(leafValues(out)).toEqual([value]);
    expect(resolveOcPath(ast, pattern)).toMatchObject({ kind: "leaf", valueText: value });
  });

  it("matches zero sub-segments for a mid-path recursive wildcard", () => {
    const ast = parseJsonc('{"mcp":{"GITHUB_TOKEN":"t","nest":{"GITHUB_TOKEN":"u"}}}');
    const out = find(ast, "oc://f.json/mcp/**/GITHUB_TOKEN");
    expect(formattedPaths(out)).toEqual([
      "oc://f.json/mcp/GITHUB_TOKEN",
      "oc://f.json/mcp/nest/GITHUB_TOKEN",
    ]);
    expect(leafValues(out)).toEqual(["t", "u"]);
  });

  it("filters effective object members by boolean values and preserves leaf types", () => {
    const ast = parseJsonc(
      '{"plugins":{"github":{"enabled":false,"enabled":true},"slack":{"enabled":true},"slack":{"enabled":false},"jira":{"enabled":true}}}',
    );
    const out = find(ast, "oc://config/plugins/[enabled=true]/enabled");
    expect(out.map(({ path }) => path.item)).toEqual(["github", "jira"]);
    expect(out.map(({ match }) => match)).toEqual([
      { kind: "leaf", leafType: "boolean", valueText: "true", line: 1 },
      { kind: "leaf", leafType: "boolean", valueText: "true", line: 1 },
    ]);
  });

  const quoted = parseJsonc(
    '{\n  "models":{"vendor/model":{"alias":"one","contextWindow":1000000},"vendor/model.v2":{"alias":"two"},"plain":{"alias":"three"}}\n}\n',
  );

  it("preserves quoted literal keys while expanding a field union", () => {
    const out = find(quoted, 'oc://config/models/"vendor/model"/{alias,contextWindow}');
    expect(out.map(({ path }) => path.field)).toEqual(["alias", "contextWindow"]);
    expect(leafValues(out)).toEqual(["one", "1000000"]);
  });
});

describe("quoted union targets", () => {
  it.each([
    { key: "a,b", pattern: '{"a,b",plain}' },
    { key: 'a,,"b', pattern: '{"a,,\\"b",plain}' },
    { key: 'a,,"b', pattern: '{{"a,,\\"b",missing},plain}' },
    { key: "{a,,b}", pattern: '{"{a,,b}",plain}' },
  ])("keeps commas inside the quoted union key $key", ({ key, pattern }) => {
    const ast = parseJsonc(JSON.stringify({ [key]: "selected", plain: "sibling" }));
    const out = find(ast, "oc://f.json/" + pattern);
    expect(leafValues(out)).toEqual(["selected", "sibling"]);
  });

  it.each([
    { file: "f.json", parse: parseJsonc, raw: '{"a.b":1}' },
    { file: "f.yaml", parse: parseYaml, raw: "a.b: 1\n" },
  ])("resolves either ordering of literal key aliases in $file", ({ file, parse, raw }) => {
    const ast = parse(raw);
    const prefix = "oc://" + file;
    for (const union of ['{a.b,"a.b"}', '{"a.b",a.b}']) {
      const out = find(ast, prefix + "/" + union);
      expect(formattedPaths(out)).toEqual([prefix + '/"a.b"']);
      expect(leafValues(out)).toEqual(["1"]);
    }
  });
  it.each([
    { file: "f.json", parse: parseJsonc, raw: '{"*":1,"**":2,"a":3}' },
    { file: "f.yaml", parse: parseYaml, raw: '"*": 1\n"**": 2\na: 3\n' },
  ])("preserves explicit quotes in literal unions in $file", ({ file, parse, raw }) => {
    const ast = parse(raw);
    const prefix = "oc://" + file;
    const out = find(ast, prefix + '/{"*","**","a"}');
    expect(formattedPaths(out)).toEqual([prefix + '/"*"', prefix + '/"**"', prefix + '/"a"']);
    expect(leafValues(out)).toEqual(["1", "2", "3"]);
  });
});

describe("recursive wildcard targets", () => {
  it.each([
    { file: "f.json", parse: parseJsonc, raw: '{"a":{"b":1},"a.b":2}' },
    { file: "f.yaml", parse: parseYaml, raw: "a:\n  b: 1\na.b: 2\n" },
  ])("returns each target once across recursive slots in $file", ({ file, parse, raw }) => {
    const ast = parse(raw);
    const prefix = "oc://" + file;
    const out = find(ast, prefix + "/**/**/**");
    expect(formattedPaths(out)).toEqual([
      prefix,
      prefix + "/a",
      prefix + "/a.b",
      prefix + '/"a.b"',
    ]);
    expect(leafValues(out.filter(({ match }) => match.kind === "leaf"))).toEqual(["1", "2"]);
  });

  it("bounds AST expansion for repeated recursive wildcards", () => {
    const depth = 10;
    const value = nestedValue(Array.from({ length: depth }, (_, i) => "k" + i));
    const ast = parseJsonc(JSON.stringify(value));
    const pattern = parseOcPath("oc://f.json/" + Array(depth).fill("**").join("."));
    limitPropertyReads(objectChain(ast.root), "entries", 100 * (depth + 1) * depth);

    const out = findOcPaths(ast, pattern);
    expect(out).toHaveLength(depth + 1);
    expect(leafValues(out.filter(({ match }) => match.kind === "leaf"))).toEqual(["1"]);
  });
});

describe("findOcPaths — YAML", () => {
  it.each(["1", "true", "null"])("filters only the first entry at the address %s", (key) => {
    const ast = parseYaml(`${key}: {role: dev}\n"${key}": {role: ops}\nother: {role: ops}\n`);
    const ops = find(ast, "oc://teams.yaml/[role=ops]/role");
    expect(formattedPaths(ops)).toEqual(["oc://teams.yaml/other/role"]);
    expect(leafValues(find(ast, "oc://teams.yaml/[role=dev]/role"))).toEqual(["dev"]);
    expect(leafValues(find(ast, "oc://teams.yaml/*/role"))).toEqual(["dev", "ops"]);
  });
});

describe("findOcPaths — JSONL", () => {
  const ast = parseJsonl(
    '{"event":"start","userId":"u1"}\n{"event":"action","userId":"u1"}\n{"event":"end","userId":"u1"}\n',
  );

  it.each([
    ["*/**/**", ["oc://session/L1"], ["oc://session/L3"]],
    ["**/**/**", ["oc://session", "oc://session/L1"], ["oc://session/L3"]],
    ["{L1,$first,$last}/**/**", ["oc://session/L1"], ["oc://session/L3"]],
  ])("retains distinct physical-line targets for %s", (pattern, prefix, nextLine) => {
    const lineAst = parseJsonl('{"a":{"b":1},"a.b":2}\n\n{"a":{"b":1},"a.b":2}\n');
    const out = find(lineAst, "oc://session/" + pattern);
    expect(formattedPaths(out)).toEqual([
      ...prefix,
      "oc://session/L1/a",
      "oc://session/L1/a.b",
      'oc://session/L1/"a.b"',
      ...nextLine,
      "oc://session/L3/a",
      "oc://session/L3/a.b",
      'oc://session/L3/"a.b"',
    ]);
    const leaves = leafValues(out.filter(({ match }) => match.kind === "leaf"));
    expect(leaves).toEqual(["1", "2", "1", "2"]);
  });

  it("deduplicates quoted aliases within a line", () => {
    const lineAst = parseJsonl('{"a":{"b":1}}\n');
    for (const { union, paths } of [
      { union: '{a,"a"}', paths: ["oc://session/L1/a", "oc://session/L1/a/b"] },
      { union: '{"a",a}', paths: ['oc://session/L1/"a"', 'oc://session/L1/"a"/b'] },
    ]) {
      for (const suffix of ["", "/**"]) {
        const out = find(lineAst, "oc://session/L1/" + union + suffix);
        expect(formattedPaths(out)).toEqual(suffix ? paths : paths.slice(0, 1));
        if (suffix) {
          expect(leafValues(out.filter(({ match }) => match.kind === "leaf"))).toEqual(["1"]);
        }
      }
    }
  });

  it.each(["**/**/event", "**/event"])("keeps valid line addresses for %s", (pattern) => {
    const lineAst = parseJsonl('{"nest":{"event":"x"}}\n');
    const out = find(lineAst, "oc://session/" + pattern);
    expect(formattedPaths(out)).toEqual(["oc://session/L1/nest/event"]);
    expect(leafValues(out)).toEqual(["x"]);
  });

  it("bounds JSONL expansion across recursive slot partitions", () => {
    const depth = 32;
    const wildcardsPerSlot = 8;
    const value = nestedValue(Array.from({ length: depth }, (_, i) => "k" + i));
    const lineAst = parseJsonl(JSON.stringify(value) + "\n");
    const line = lineAst.lines[0];
    assert(line?.kind === "value", "Expected a parsed JSONL value line");
    limitPropertyReads(objectChain(line.value), "entries", 3 * (depth + 1) ** 2 * wildcardsPerSlot);
    const slot = Array(wildcardsPerSlot).fill("**").join(".");
    const out = find(lineAst, "oc://session/" + [slot, slot, slot].join("/"));
    expect(out).toHaveLength(depth + 2);
    expect(leafValues(out.filter(({ match }) => match.kind === "leaf"))).toEqual(["1"]);
  });

  it("expands a union of literal and positional line addresses", () => {
    const out = find(ast, "oc://session/{L2,$first,$last}/event");
    expect(leafValues(out)).toEqual(["action", "start", "end"]);
    expect(out.map(({ path }) => path.section)).toEqual(["L2", "L1", "L3"]);
  });

  it("filters value lines by a top-level field", () => {
    const out = find(ast, "oc://session/[event=action]/userId");
    expect(leafValues(out)).toEqual(["u1"]);
  });
});

describe("quoted segment validation", () => {
  it.each([
    [String.raw`oc://X/keys/"a\q"`, /Quoted segment must escape/],
    ['oc://X/"unterminated', /Unbalanced/],
  ])("rejects %s", (uri, error) => {
    expect(() => parseOcPath(uri)).toThrow(error);
  });
});

describe("numeric predicates", () => {
  const ast = parseJsonc(
    '{"models":[{"id":"medium","contextWindow":1000000,"maxTokens":128000},{"id":"large","contextWindow":1000000,"maxTokens":240000},{"id":"small","contextWindow":200000,"maxTokens":64000},{"id":"unknown","contextWindow":"unknown","maxTokens":"unknown"}]}',
  );

  it.each([
    ["maxTokens>128000", ["large"]],
    ["maxTokens>=128000", ["medium", "large"]],
    ["contextWindow<500000", ["small"]],
    ["contextWindow<=200000", ["small"]],
  ])("filters numeric leaves with %s", (predicate, expected) => {
    expect(leafValues(find(ast, "oc://config/models/[" + predicate + "]/id"))).toEqual(expected);
  });
});

describe("findOcPaths — Markdown", () => {
  const md = parseMd("## Tools\n\n- foo: a\n- foo: b\n- bar: c\n");

  it("quotes empty Markdown slugs in reusable expanded paths", () => {
    const raw = "## ???\n- !!!: old\n- plain: keep\n";
    const ast = parseMd(raw);
    const address = 'oc://notes.md/""/""/!!!';
    for (const pattern of [
      'oc://notes.md/""/""/*',
      'oc://notes.md/""/*/!!!',
      'oc://notes.md/*/""/!!!',
      "oc://notes.md/*/*/!!!",
    ]) {
      const out = find(ast, pattern);
      expect(formattedPaths(out)).toEqual([address]);
      expect(leafValues(out)).toEqual(["old"]);
      for (const { path } of out) {
        const concrete = parseOcPath(formatOcPath(path));
        expect(setOcPath(ast, concrete, "changed").raw).toBe(
          raw.replace("!!!: old", "!!!: changed"),
        );
      }
      expect(ast.raw).toBe(raw);
    }
  });

  it.each(["model name", "model.id", "a/b", 'say "hi"', "a\\b", "*", "**", "$last", "+"])(
    "keeps quoted Markdown field %s usable after expansion and formatting",
    (key) => {
      const raw = `## Settings\n- ${key}: old\n- plain: keep\n`;
      const ast = parseMd(raw);
      const address = `oc://notes.md/settings/#0/${JSON.stringify(key)}`;
      for (const field of ["*", JSON.stringify(key), `{${JSON.stringify(key)},absent}`]) {
        const out = find(ast, `oc://notes.md/settings/#0/${field}`);
        expect(formattedPaths(out)).toEqual([address]);
        expect(leafValues(out)).toEqual(["old"]);
      }
      const concrete = parseOcPath(address);
      expect(setOcPath(ast, concrete, "changed").raw).toBe(raw.replace("old", "changed"));
      expect(ast.raw).toBe(raw);
    },
  );

  it("decodes quoted Markdown containers without treating quoted selectors as syntax", () => {
    const raw = "---\nname: sample\n---\n## Settings\n- first: old\n- plain: keep\n";
    const ast = parseMd(raw);
    for (const address of [
      'oc://notes.md/"settings"/"plain"/plain',
      'oc://notes.md/"settings"/*/plain',
      'oc://notes.md/settings/"plain"/*',
      'oc://notes.md/{settings,"settings"}/plain/plain',
      'oc://notes.md/settings/{plain,"plain"}/plain',
      'oc://notes.md/settings/plain/{plain,"plain"}',
    ]) {
      expect(leafValues(find(ast, address))).toEqual(["keep"]);
    }
    expect(
      setOcPath(ast, parseOcPath('oc://notes.md/"settings"/"plain"/plain'), "changed").raw,
    ).toBe(raw.replace("plain: keep", "plain: changed"));
    const frontmatter = parseOcPath('oc://notes.md/[frontmatter]/"name"');
    expect(resolveOcPath(ast, frontmatter)).toMatchObject({ kind: "leaf", valueText: "sample" });
    expect(setOcPath(ast, frontmatter, "changed").raw).toBe(
      raw.replace("name: sample", "name: changed"),
    );
    const insertion = parseOcPath('oc://notes.md/"settings"/+');
    expect(resolveOcPath(ast, insertion)).toMatchObject({ kind: "insertion-point" });
    expect(setOcPath(ast, insertion, "extra: added").raw).toBe(raw + "- extra: added\n");
    expect(setOcPath(ast, parseOcPath("oc://notes.md/settings/$last/plain"), "changed").raw).toBe(
      raw.replace("plain: keep", "plain: changed"),
    );
    for (const selector of ["#0", "$first", "$last"]) {
      const address = parseOcPath(`oc://notes.md/settings/"${selector}"`);
      expect(resolveOcPath(ast, address)).toBeNull();
      expect(findOcPaths(ast, address)).toEqual([]);
    }
    expect(resolveOcPath(ast, parseOcPath('oc://notes.md/"[frontmatter]"/name'))).toBeNull();
    expect(ast.raw).toBe(raw);
  });

  it("finds and edits every section with a non-English heading", () => {
    const raw =
      "## 客服\n- 时间: 9-17\n- name: Anna\n\n## 会计\n- 时间: 10-12\n- name: Ben\n\n## Re\u0301sume\u0301\n- name: Cy\n";
    const ast = parseMd(raw);
    const out = find(ast, "oc://AGENTS.md/*/*/name");
    expect(formattedPaths(out)).toEqual([
      "oc://AGENTS.md/客服/name/name",
      "oc://AGENTS.md/会计/name/name",
      "oc://AGENTS.md/re\u0301sume\u0301/name/name",
    ]);
    expect(leafValues(out)).toEqual(["Anna", "Ben", "Cy"]);
    expect(leafValues(find(ast, "oc://AGENTS.md/会计/时间/时间"))).toEqual(["10-12"]);
    expect(setOcPath(ast, parseOcPath("oc://AGENTS.md/会计/name/name"), "Dan").raw).toBe(
      raw.replace("Ben", "Dan"),
    );
  });

  it.each([
    ["r\u00e9sum\u00e9", "R\u00e9sum\u00e9", "r-sum", "R Sum"],
    ["re\u0301sume\u0301", "Re\u0301sume\u0301", "re-sume", "Re Sume"],
    ["客服", "客服", '""', "???"],
  ])("keeps the released target of an address next to %s", (address, heading, released, other) => {
    const raw = `## ${heading}\n- name: Anna\n\n## ${other}\n- name: Ben\n`;
    const ast = parseMd(raw);
    for (const section of [released, address, address.normalize("NFC"), address.normalize("NFD")]) {
      const uri = `oc://notes.md/${section}/name/name`;
      expect(leafValues(find(ast, uri))).toEqual(["Anna"]);
      expect(setOcPath(ast, parseOcPath(uri), "Carl").raw).toBe(raw.replace("Anna", "Carl"));
    }
    expect(formattedPaths(find(ast, "oc://notes.md/*/*/name"))).toEqual([
      `oc://notes.md/${address}/name/name`,
    ]);
  });

  it("keeps the released target of an item address and lists the other item by position", () => {
    const raw = "## Tools\n- r\u00e9sum\u00e9: a\n- R Sum: b\n- 部署: c\n";
    const ast = parseMd(raw);
    expect(leafValues(find(ast, "oc://AGENTS.md/tools/r-sum/r\u00e9sum\u00e9"))).toEqual(["a"]);
    const out = find(ast, "oc://AGENTS.md/tools/*/*");
    expect(out.map(({ path }) => path.item)).toEqual(["r\u00e9sum\u00e9", "#1", "部署"]);
    expect(leafValues(out)).toEqual(["a", "b", "c"]);
  });

  it("lists sections and items whose Unicode addresses are equivalent", () => {
    const names = ["R\u00e9sum\u00e9", "Re\u0301sume\u0301"];
    const sections = parseMd(names.map((name, i) => `## ${name}\n- name: ${i}\n`).join("\n"));
    const foundSections = find(sections, "oc://notes.md/*/*/name");
    expect(foundSections.map(({ path }) => path.section)).toEqual([
      "r\u00e9sum\u00e9",
      "re\u0301sume\u0301",
    ]);
    expect(leafValues(foundSections)).toEqual(["0", "1"]);

    const items = parseMd(`## Tools\n${names.map((name, i) => `- ${name}: ${i}\n`).join("")}`);
    const foundItems = find(items, "oc://notes.md/tools/*/*");
    expect(foundItems.map(({ path }) => path.item)).toEqual([
      "r\u00e9sum\u00e9",
      "re\u0301sume\u0301",
    ]);
    expect(leafValues(foundItems)).toEqual(["0", "1"]);
  });

  it.each([false, true])("edits only the exact Unicode spelling (reversed: %s)", (reversed) => {
    const headings = ["## Résumé\n- name: Anna\n", "## Re\u0301sume\u0301\n- name: Ben\n"];
    const raw = (reversed ? headings.toReversed() : headings).join("\n");
    const ast = parseMd(raw);
    const set = (section: string) =>
      setOcPath(ast, parseOcPath("oc://notes.md/" + section + "/name/name"), "Carl").raw;
    expect(set("re\u0301sume\u0301")).toBe(raw.replace("Ben", "Carl"));
    expect(set("résumé")).toBe(raw.replace("Anna", "Carl"));
    expect(set("re-sume")).toBe(raw.replace("Ben", "Carl"));
    expect(set("r-sum")).toBe(raw.replace("Anna", "Carl"));
    expect(resolveOcPath(ast, parseOcPath("oc://notes.md/résume\u0301/name/name"))).toBeNull();
  });

  it("formats only resolved recursive Markdown targets", () => {
    const ast = parseMd("## Tools\n- __OPENCLAW_REDACTED__: example\n");
    expect(formattedPaths(find(ast, "oc://notes.md/tools/**"))).toEqual([
      "oc://notes.md/tools",
      "oc://notes.md/tools/openclaw-redacted",
    ]);
    expect(() => find(ast, "oc://notes.md/tools/*/*")).toThrow(/sentinel literal/);
  });

  it("uses an unambiguous NFC item slug when its ordinal exceeds the byte limit", () => {
    const section = "a".repeat(4074);
    const raw =
      "## " + section + "\n- 客服: Anna\n" + "- test: ignored\n".repeat(9) + "- α\u0301: Ben\n";
    const ast = parseMd(raw);
    const address = "oc://notes.md/" + section + "/ά/α\u0301";
    expect(formattedPaths(find(ast, "oc://notes.md/*/*/α\u0301"))).toEqual([address]);
    expect(setOcPath(ast, parseOcPath(address), "Carl").raw).toBe(raw.replace("Ben", "Carl"));
  });

  it("skips oversized frontmatter addresses without losing usable keys", () => {
    const raw = "---\n" + "a".repeat(4096) + ": Keep\nname: Ben\n---\n";
    const ast = parseMd(raw);
    const address = "oc://notes.md/[frontmatter]/name";
    expect(formattedPaths(find(ast, "oc://notes.md/[frontmatter]/*"))).toEqual([address]);
    expect(setOcPath(ast, parseOcPath(address), "Carl").raw).toBe(raw.replace("Ben", "Carl"));
  });

  it("uses the exact duplicate slug only for its own item when the ordinal is too long", () => {
    const section = "a".repeat(4074);
    const key = "e\u0301";
    const raw =
      "## " +
      section +
      "\n- e: Keep\n" +
      "- plain: ignore\n".repeat(99) +
      "- e\u0301: Ben\n- e\u0301: Cy\n";
    const ast = parseMd(raw);
    const address = "oc://notes.md/" + section + "/" + key + "/" + key;
    const out = find(ast, "oc://notes.md/*/*/" + key);
    expect(formattedPaths(out)).toEqual([address]);
    expect(leafValues(out)).toEqual(["Ben"]);
    expect(setOcPath(ast, parseOcPath(address), "Carl").raw).toBe(raw.replace("Ben", "Carl"));
  });

  it("prints one address for a target matched by its old and new address", () => {
    const ast = parseMd("## R\u00e9sum\u00e9\n- caf\u00e9: Anna\n");
    for (const pattern of [
      "oc://notes.md/{*,r-sum}/{*,caf}/*",
      "oc://notes.md/{r-sum,r\u00e9sum\u00e9}/{caf,caf\u00e9}/*",
    ]) {
      expect(formattedPaths(find(ast, pattern))).toEqual([
        "oc://notes.md/r\u00e9sum\u00e9/caf\u00e9/caf\u00e9",
      ]);
    }
  });

  it("lists each Markdown item once across slugs and ordinals", () => {
    const ast = parseMd("## Tools\n- 客服: Anna\n- 会计: Ben\n");
    for (const selector of ["{*,#0}", "{#0,*}", "{*,#1}"]) {
      expect(leafValues(find(ast, `oc://notes.md/tools/${selector}/*`))).toEqual(["Anna", "Ben"]);
    }
  });

  it("keeps expanded paths reusable within the byte limit", () => {
    const heading = "客".repeat(1360);
    const raw = `## ${heading}\n- name: Anna\n## Tools\n- name: Ben\n`;
    const ast = parseMd(raw);
    const out = find(ast, "oc://notes.md/*/*/name");
    expect(formattedPaths(out)).toEqual([
      'oc://notes.md/""/name/name',
      "oc://notes.md/tools/name/name",
    ]);
    expect(leafValues(out)).toEqual(["Anna", "Ben"]);
    expect(setOcPath(ast, parseOcPath('oc://notes.md/""/name/name'), "Carl").raw).toBe(
      raw.replace("Anna", "Carl"),
    );
  });

  it("never redirects an oversized Unicode section to a claimed alias", () => {
    const ast = parseMd(
      "## 客服\n- name: Anna\n## " + "计".repeat(1400) + "\n- name: Ben\n## Tools\n- name: Cy\n",
    );
    expect(leafValues(find(ast, "oc://notes.md/*/*/name"))).toEqual(["Anna", "Cy"]);
  });

  it("uses the shorter NFC section when another heading owns the ASCII alias", () => {
    const raw = "## 客服\n- name: Anna\n## " + "α\u0301".repeat(1100) + "\n- name: Ben\n";
    const ast = parseMd(raw);
    const out = find(ast, "oc://notes.md/*/*/name");
    const address = "oc://notes.md/" + "ά".repeat(1100) + "/name/name";
    expect(formattedPaths(out)).toEqual(["oc://notes.md/客服/name/name", address]);
    expect(setOcPath(ast, parseOcPath(address), "Carl").raw).toBe(raw.replace("Ben", "Carl"));
  });

  it("falls back to an ordinal when repeating an item key exceeds the byte limit", () => {
    const key = "会".repeat(700);
    const ast = parseMd("## Tools\n- " + key + ": Ben\n");
    const out = find(ast, "oc://notes.md/tools/*/*");
    expect(out.map(({ path }) => path.item)).toEqual(["#0"]);
    expect(leafValues(out)).toEqual(["Ben"]);
  });

  it("keeps a released item alias at the byte limit", () => {
    const key = "a" + "计".repeat(1359);
    const ast = parseMd("## T\n- " + key + ": Ben\n");
    const out = find(ast, "oc://notes.md/t/*/*");
    expect(formattedPaths(out)).toEqual(["oc://notes.md/t/a/" + key]);
    expect(leafValues(out)).toEqual(["Ben"]);
  });

  it("uses ordinals to distinguish duplicate slugs", () => {
    const out = find(md, 'oc://AGENTS.md/{tools,"tools"}/*/foo');
    expect(out.map(({ path }) => path.item)).toEqual(["#0", "#1"]);
    expect(leafValues(out)).toEqual(["a", "b"]);
  });

  it.each([
    [["{absent,*}", "{absent,[name=value]}", "{absent,{name,other}}"], true],
    [["{absent,**}.name", "name.{absent,**}"], true],
    [['{absent,"*","**"}', "{absent,[name=other]}"], false],
    [["{name,*}.absent", "{name,*}.{name,*}"], false],
    [[Array(32).fill("{**,{**}}").join(".") + ".name"], true],
    [["name.absent", "name.*", "*.absent", "**.absent"], false],
    [["{name,absent}.absent", "[name=value].absent"], false],
    [["name.**", "**.name", "**.**"], true],
    [["**.{name,absent}.**", "**.[name=value].**"], true],
  ] as const)("matches complete terminal field patterns %j", (fields, matches) => {
    const ast = parseMd("## Settings\n- name: value\n");
    for (const field of fields) {
      const out = find(ast, `oc://notes.md/settings/*/${field}`);
      expect(leafValues(out), field).toEqual(matches ? ["value"] : []);
    }
  });

  it("keeps item nodes when a recursive wildcard consumes the item slot", () => {
    const out = find(md, "oc://AGENTS.md/tools/**");
    expect(formattedPaths(out)).toEqual([
      "oc://AGENTS.md/tools",
      "oc://AGENTS.md/tools/#0",
      "oc://AGENTS.md/tools/#1",
      "oc://AGENTS.md/tools/bar",
    ]);
  });

  it("bounds Markdown expansion across repeated recursive wildcards", () => {
    const blockCount = 4;
    const itemsPerBlock = 8;
    const wildcardsPerSlot = 32;
    const raw = Array.from({ length: blockCount }, (_, block) => {
      const items = Array.from(
        { length: itemsPerBlock },
        (_item, item) => `- key-${item}: ${block * itemsPerBlock + item}`,
      );
      return `## Block ${block}\n\n${items.join("\n")}\n`;
    }).join("\n");
    const document = parseMd(raw);
    limitPropertyReads(document.blocks, "items", 20 * blockCount * wildcardsPerSlot * 3);
    const slot = Array(wildcardsPerSlot).fill("**").join(".");
    const out = find(document, "oc://tools.md/" + [slot, slot, slot].join("/"));
    expect(out).toHaveLength(1 + blockCount + 2 * blockCount * itemsPerBlock);
    expect(leafValues(out.filter(({ match }) => match.kind === "leaf"))).toEqual(
      Array.from({ length: blockCount * itemsPerBlock }, (_, index) => String(index)),
    );
  });

  it("rejects out-of-range ordinals", () => {
    expect(resolveOcPath(md, parseOcPath("oc://AGENTS.md/tools/#99/foo"))).toBeNull();
  });

  it("wraps a concrete item match without expansion", () => {
    const out = find(md, "oc://AGENTS.md/tools/bar");
    expect(formattedPaths(out)).toEqual(["oc://AGENTS.md/tools/bar"]);
    expect(out.map(({ match }) => match)).toEqual([
      { kind: "node", descriptor: "md-item", line: 5 },
    ]);
  });

  const repeatedFrontmatter = Array.from({ length: 12 }, () => "{**,{**}}").join(".");
  it.each([
    ["*", ["name", "role"], ["drafter", "writer"]],
    ["**", ["name", "role"], ["drafter", "writer"]],
    ['{missing,{name,"name"},role,*}', ["name", "role"], ["drafter", "writer"]],
    ["**.name", ["name"], ["drafter"]],
    ["*.absent", [], []],
    ["name.*", [], []],
    ["{name,role}.absent", [], []],
    ["name.**", ["name"], ["drafter"]],
    ["**.{missing,role}.**", ["role"], ["writer"]],
    ["{missing,**}.name", ["name"], ["drafter"]],
    ["name.{absent,**}", ["name"], ["drafter"]],
    ["**.**", ["name", "role"], ["drafter", "writer"]],
    ["**/role", ["role"], ["writer"]],
    [repeatedFrontmatter + ".name", ["name"], ["drafter"]],
  ])("finds bounded terminal frontmatter keys via %s", (key, keys, values) => {
    const ast = parseMd("---\nname: drafter\nrole: writer\n---\n");
    limitPropertyReads([ast], "frontmatter", 20);
    const out = find(ast, "oc://SOUL.md/[frontmatter]/" + key);
    expect(out.map(({ path }) => path.item)).toEqual(keys);
    expect(leafValues(out)).toEqual(values);
  });

  const predicates = parseMd(
    "## Boundaries\n\n- enabled: true\n- timeout: 5\n\n## Limits\n\n- enabled: false\n- max-tokens: 4096\n",
  );

  it.each([
    ["[enabled=true]/*/*", ["boundaries", "boundaries"], ["true", "5"]],
    ["limits/[enabled=false]/*", ["limits"], ["false"]],
    ["limits/max-tokens/[max-tokens=4096]", ["limits"], ["4096"]],
  ])("filters Markdown at %s", (suffix, sections, values) => {
    const out = find(predicates, "oc://X.md/" + suffix);
    expect(out.map(({ path }) => path.section)).toEqual(sections);
    expect(leafValues(out)).toEqual(values);
  });
});

describe.each([
  ["f.json", parseJsonc, "", [64, 65, 129, 192]],
  ["f.yaml", parseYaml, "", [64, 65, 129, 192]],
  ["events.jsonl", parseJsonl, "/L1", [64, 65, 128]],
])("deep recursive targets in %s", (file, parse, base, depths) => {
  const slots = base ? "**/**" : "**/**/**";
  it.each(depths)("round-trips every result at depth %i", (depth) => {
    const keys = Array.from({ length: depth }, (_, i) => (i === 63 ? "a.b" : "k"));
    const ast = parse(JSON.stringify(nestedValue(keys)) + (base ? "\n" : ""));
    const out = find(ast, "oc://" + file + base + "/" + slots + "?session=deep");
    expect(out).toHaveLength(depth + 1);
    expect(new Set(formattedPaths(out)).size).toBe(out.length);
    expect(leafValues(out.filter(({ match }) => match.kind === "leaf"))).toEqual(["1"]);
    for (const { path } of out) {
      expect(path.session).toBe("deep");
      if (base) {
        expect(path.section).toBe("L1");
      }
    }
  });
  it("preserves an already valid slot partition", () => {
    const middle = Array(base ? 63 : 64).fill("k");
    const end = base ? ".end" : "/end";
    const raw = JSON.stringify({ start: nestedValue(middle, { end: 1 }) });
    const ast = parse(raw + (base ? "\n" : ""));
    const prefix = "oc://" + file + base + "/start/";
    const out = find(ast, prefix + "**" + end);
    expect(formattedPaths(out)).toEqual([prefix + middle.join(".") + end]);
    expect(leafValues(out)).toEqual(["1"]);
  });
});
