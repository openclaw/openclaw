import { describe, expect, it } from "vitest";
import { parseMd } from "../parse.js";

describe("parseMd", () => {
  it.each([
    ['"Hello world"', "Hello world"],
    [String.raw`"line\nnext\tcolumn"`, "line\nnext\tcolumn"],
    [String.raw`"\x41\u0042"`, "AB"],
    ["'don''t'", "don't"],
    [String.raw`"line\nnext" # comment`, "line\nnext"],
    ["'don''t' # comment", "don't"],
    [String.raw`"literal # hash" # comment`, "literal # hash"],
    [String.raw`"bad\qescape" # comment`, String.raw`"bad\qescape" # comment`],
    [String.raw`'C:\Tools\bin'`, String.raw`C:\Tools\bin`],
    [String.raw`"bad\qescape"`, String.raw`bad\qescape`],
    ...["\n 00123", "\n false", "\n null", "00123", "", "ready"].map((v) => [`${v} #`, v.trim()]),
    ["ready\n...", "ready"],
    ["|-\n  alpha\n  beta", "alpha\nbeta"],
    ["|\n  alpha\n  beta", "alpha\nbeta\n"],
    ["|+\n  alpha\n  beta\n", "alpha\nbeta\n\n"],
    [">-\n  alpha\n  beta", "alpha beta"],
    ['"alpha\n  beta"', "alpha beta", "inline"],
    ["'alpha\n  beta'", "alpha beta", "inline"],
    ["[alice,\n  bob]", "[alice,\n  bob]", "inline"],
    ["{name: alice,\n  role: admin}", "{name: alice,\n  role: admin}", "inline"],
    ['["a#b", bob] # note', '["a#b", bob]', "inline"],
    ["&team\u00a0east\n  - Alice", "&team\u00a0east", "inline"],
    ["&team\u00a0#east # reviewers\n  [Alice, Bob]", "&team\u00a0#east\n  [Alice, Bob]"],
    ["&ids # reviewers\n  - &team\u00a0east Alice", "&ids\n  - &team\u00a0east Alice"],
    ["# reviewers\n  - &team\u00a0east Alice", "- &team\u00a0east Alice", "inline"],
    ["# reviewers\n  - alice\n  - bob", "- alice\n- bob"],
    ["# workflow\n  build: fast\n  test: full", "build: fast\ntest: full"],
    ['# on call\n  ["a#b", bob] # note', '["a#b", bob]'],
    ["&ids # members\n  [*person, bob]", "&ids\n  [*person, bob]"],
    ["\n  # members\n  - *person", "# members\n- *person", "inline"],
    ["&ids\n  - alice", "&ids", "inline"],
    ["!!seq\n  - alice", "", "inline"],
    ["&ids # reviewers\n  - Alice", "&ids\n- Alice"],
    ["# reviewers\n# team\n  - Alice", "# team\n- Alice"],
    ["# reviewers\n  # team\n  - Alice", "# team\n- Alice"],
    ["&ids  !!seq # reviewers\n  [Alice, Bob]", "&ids  !!seq\n  [Alice, Bob]"],
    ["# reviewers\n  # team\n  [Alice, Bob]", "# team\n  [Alice, Bob]"],
    ["# reviewers\n- Alice\n- Bob", "- Alice\n- Bob"],
    ["&team\u00a0 # reviewers\n  [Alice, Bob]", "&team\u00a0\n  [Alice, Bob]"],
    ["# reviewers\n  [Alice, Bob\n]", "[Alice, Bob\n]"],
    ["# reviewers\n  {team: [Alice, Bob]\n}", "{team: [Alice, Bob]\n}"],
    ["&ids [alice, bob]", "&ids [alice, bob]", "inline"],
    ["!!seq [alice, bob]", "!!seq [alice, bob]", "inline"],
    ["alpha\n  beta", "alpha beta", "inline"],
    ["\n  - alice\n  - bob", "- alice\n- bob"],
    ["\n  nested:\n    a: 1\n    b: 2", "nested:\n  a: 1\n  b: 2"],
    ["\n  - *person", "- *person"],
    ...["ready#literal", "00123", "true", "123", "null", "[]", "{}", "---"].map((v) => [v, v]),
  ])("reads frontmatter %s without changing non-string spelling", (encoded, value, mode = "") => {
    for (const following of mode === "inline" ? ["quoted"] : ["quoted", "[unclosed"]) {
      const raw = `\uFEFF---\nprimary: &person alice\nnote: ${encoded}\nfollowing: ${following === "quoted" ? "'quoted'" : following}\n---\n`;
      const ast = parseMd(raw);
      expect(ast.frontmatter).toEqual([
        { key: "primary", value: "alice", line: 2 },
        { key: "note", value, line: 3 },
        { key: "following", value: following, line: encoded.split("\n").length + 3 },
      ]);
      expect(ast.raw).toBe(raw);
    }
  });
  it.each([
    ["  role: admin", "role: admin"],
    ["  - Alice", "- Alice"],
  ])("stops before a stray top-level sequence after %s", (field, value) => {
    expect(parseMd("---\nnote: # staff\n" + field + "\n- stray\n---\n").frontmatter).toEqual([
      { key: "note", value, line: 2 },
    ]);
  });

  it.each([
    ["\n  [Alice, Bob]\n]", "[ Alice, Bob ]"],
    ["# reviewers\n  &ids [Alice, Bob\n]", "&ids [Alice, Bob\n]"],
    ["# reviewers\n  !!map {team: Alice\n}", "!!map {team: Alice\n}"],
    ['&ids ["Alice # Bob",Carol]', '&ids ["Alice # Bob",Carol]'],
    ['!!seq ["Alice # Bob",Carol]', '!!seq ["Alice # Bob",Carol]'],
    ["# reviewers\n  [Alice, Bob]\n  ]", "[Alice, Bob]"],
    ["# reviewers\n  [Alice, Bob\n]\n]", "[Alice, Bob\n]"],
    ["# reviewers\n  [Alice, Bob\n]]", "[Alice, Bob\n]"],
    ['&ids ["Alice # Bob",\n  Carol]', '&ids ["Alice # Bob",\n  Carol]'],
    ['!!seq ["Alice # Bob",\n  Carol]', '!!seq ["Alice # Bob",\n  Carol]'],
    ["&ids [Alice,Carol] # team", "&ids [Alice,Carol] # team"],
    ['&ids ["Alice # Bob",\n  Carol] # team', '&ids ["Alice # Bob",\n  Carol] # team'],
  ])("recovers the flow value in %s beside malformed fields", (encoded, expected) => {
    const raw = `---\nowners: ${encoded}\nstatus: [unclosed\n---\n`;
    expect(parseMd(raw).frontmatter[0]?.value).toBe(expected);
  });

  it.each(["|-", ">-"])("isolates %s scalar content before a stray sequence", (header) => {
    const raw = `---\nnote: ${header}\n  # heading\n- stray\n---\n`;
    expect(parseMd(raw).frontmatter[0]?.value).toBe("# heading");
  });

  it("keeps a complete list when the next commented field is malformed", () => {
    const raw = "---\nowners:\n  [Alice, Bob]\n# Next field\n  status: [unclosed\n---\n";
    expect(parseMd(raw).frontmatter).toEqual([{ key: "owners", value: "[ Alice, Bob ]", line: 2 }]);
  });

  it.each(["", "# next\n"])(
    "keeps all list items before a malformed neighbor with %j",
    (separator) => {
      const raw = `---\nowners: # team\n  - Alice\n# keep\n  - Bob\n${separator}  status: [unclosed\n---\n`;
      expect(parseMd(raw).frontmatter[0]?.value).toBe("- Alice\n# keep\n- Bob");
    },
  );

  it("retries the original field when the partial map still has an unclosed list", () => {
    const raw =
      "---\nowners:\n  primary: Alice\n# More owners\n  backup: [Bob\n note: ready\n---\n";
    expect(parseMd(raw).frontmatter[0]?.value).toBe("primary: Alice");
  });

  it("keeps the fallback serialization of a flow list without a key-line comment", () => {
    const raw = "---\nowners:\n  [Alice, Bob] # team\nstatus: [unclosed\n---\n";
    expect(parseMd(raw).frontmatter[0]?.value).toBe("[ Alice, Bob ] # team");
  });

  it("reads nested flow collections through their outer delimiter across line endings", () => {
    let seed = 199739;
    const next = (limit: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor((seed / 2 ** 32) * limit);
    };
    const names = ["Café", "東京", "🌱", "Zürich"];
    const label = () => JSON.stringify(`${names[next(names.length)]} [#${next(10)}]`);

    for (let sample = 0; sample < 16; sample++) {
      let value = label();
      const depth = 2 + next(3);
      for (let level = 0; level < depth; level++) {
        const gap = [", ", ",\n  ", ", # group\n    "][next(3)];
        value =
          next(2) === 0
            ? `[${value}${gap}${label()}]`
            : `{name: ${label()}${gap}members: ${value}}`;
      }
      const lines = ["---", `group: ${value} # outside`, "following: done", "---"];
      for (const eol of ["\n", "\r\n", "\r"]) {
        const raw = lines.join("\n").replaceAll("\n", eol);
        expect(parseMd(raw).frontmatter, JSON.stringify(raw)).toEqual([
          { key: "group", value, line: 2 },
          { key: "following", value: "done", line: 2 + value.split("\n").length },
        ]);
      }
    }
  });

  it("derives the same slug for mixed underscores, punctuation, and hyphens", () => {
    const raw = "## Alpha_ ?_-Beta\u00a0__Gamma\n";
    const ast = parseMd(raw);
    expect(ast.blocks[0]?.slug).toBe("alpha-beta-gamma");
  });

  it("preserves BOM in raw but ignores it for parsing", () => {
    const raw = "﻿## Heading\n";
    expect(parseMd(raw)).toMatchObject({ raw, blocks: [{ heading: "Heading" }] });
  });
});
