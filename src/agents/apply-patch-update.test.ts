import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createApplyPatchTool } from "./apply-patch.js";
import { applyPatch, createMemoryPatchSandbox } from "./apply-patch.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

async function runUpdate(initial: string, changes: string): Promise<string> {
  const dir = tempDirs.make("openclaw-apply-patch-update-");
  const file = path.join(dir, "source.txt");
  await fs.writeFile(file, initial);
  const input = `*** Begin Patch\n*** Update File: source.txt\n${changes}\n*** End Patch`;
  await createApplyPatchTool({ cwd: dir }).execute("test", { input }, undefined);
  return fs.readFile(file, "utf8");
}

it.each([
  [
    "changed/context CRLF",
    "top\r\n  block\r\n    old\r\n  end\r\ntail\r\n",
    "@@\n  block\n-    old\n+    new\n  end",
    "top\r\n  block\r\n    new\r\n  end\r\ntail\r\n",
  ],
  ["whole-file CRLF", "foo\r\nbar\r\n", "@@\n foo\n-bar\n+baz", "foo\r\nbaz\r\n"],
  ["inserted CRLF", "foo\r\nbar\r\n", "@@ foo\n+middle", "foo\r\nmiddle\r\nbar\r\n"],
  ["LF", "foo\nbar\n", "@@\n foo\n-bar\n+baz", "foo\nbaz\n"],
  ["empty file", "", "@@\n+first", "first\n"],
  [
    "context trailing whitespace",
    "head\na  \nb  \nold\ntail\n",
    "@@\n a\n b\n-old\n+new\n tail",
    "head\na  \nb  \nnew\ntail\n",
  ],
  [
    "fuzzy punctuation context",
    "It’s done\nold\n",
    "@@\n It's done\n-old\n+new",
    "It’s done\nnew\n",
  ],
  ...["\u2000", "\u2001"].map((space) => [
    `internal U+${space.charCodeAt(0).toString(16)} quad space`,
    `# wait${space}30 seconds\nold\n`,
    "@@\n # wait 30 seconds\n-old\n+new\u2000value\u2001",
    `# wait${space}30 seconds\nnew\u2000value\u2001\n`,
  ]),
  [
    "EOF replacement with fuzzy context",
    "head\nlast context  \nold\n",
    "@@\n last context\n-old\n+new\n*** End of File",
    "head\nlast context  \nnew\n",
  ],
  [
    "multiple chunks with repeated context",
    "anchor  \nold one\nmarker  \nanchor  \nold two\nmarker  \n",
    "@@\n anchor\n-old one\n+new one\n marker\n@@\n anchor\n-old two\n+new two\n marker",
    "anchor  \nnew one\nmarker  \nanchor  \nnew two\nmarker  \n",
  ],
  [
    "tab context with CRLF replacement",
    "\tcontext\r\nold\r\n",
    "@@\n    context\n-old\n+new",
    "\tcontext\r\nnew\r\n",
  ],
  [
    "mixed endings with fuzzy context",
    "before  \r\nold\nIt\u2019s after\r\n",
    "@@\n before\n-old\n+new\n It's after",
    "before  \r\nnew\nIt\u2019s after\r\n",
  ],
  ["mixed endings outside hunk", "a\r\nb\nc\r\n", "@@\n-b\n+new", "a\r\nnew\nc\r\n"],
  ["mixed endings within hunk", "a\r\nb\r\nc\n", "@@\n a\n-b\n+new\n c", "a\r\nnew\r\nc\n"],
  ["UTF-8 BOM", "\uFEFFheading\nkeep\n", "@@\n-heading\n+title\n keep", "\uFEFFtitle\nkeep\n"],
  ["missing final newline", "foo\nbar", "@@\n foo\n-bar\n+baz", "foo\nbaz"],
  [
    "unterminated line expansion",
    "head\r\nold",
    "@@\n head\n-old\n+one\n+two",
    "head\r\none\r\ntwo",
  ],
  ["unterminated final line deletion", "first\nlast", "@@\n first\n-last", "first\n"],
  ["context insertion", "a\nanchor  \nz\n", "@@ anchor\n+inserted", "a\nanchor  \ninserted\nz\n"],
  ["implicit blank context", "a\n\nz\n", " \n+inserted", "a\n\ninserted\nz\n"],
  ["implicit whitespace context", "a\n  \nz\n", "   \n+inserted", "a\n  \ninserted\nz\n"],
  ["separator before explicit hunk", "a\nz\n", " \n@@\n a\n+inserted", "a\ninserted\nz\n"],
  ["bare tab resets leading blank context", "a\n\nz\n", " \n\t\n+x", "a\n\nz\nx\n"],
  ["implicit blank context after bare tab", "a\n\nz\n", "\t\n \n+inserted", "a\n\ninserted\nz\n"],
  ["source-coordinate insertions", "a\nb\nc\n", "@@ a\n+x\n@@ b\n+y", "a\nx\nb\ny\nc\n"],
  ["EOF insertion", "line1\n", "@@\n+line2\n*** End of File", "line1\nline2\n"],
  ["unterminated EOF insertion", "line1", "@@\n+line2\n*** End of File", "line1\nline2"],
  ["trailing blank fallback", "a\n", "@@\n-a\n+b\n \n*** End of File", "b\n"],
  [
    "literal replacement in tab block",
    "def f():\n\tif x:\n\t\ta()\n\t\told\n\t\tb()\n\tend\n",
    "@@\n     if x:\n         a()\n-        old\n+        new\n         b()",
    "def f():\n\tif x:\n\t\ta()\n        new\n\t\tb()\n\tend\n",
  ],
  [
    "explicit indentation change",
    "def f():\n\tif x:\n\t\told\n",
    "@@\n     if x:\n-        old\n+    new",
    "def f():\n\tif x:\n    new\n",
  ],
])("preserves update bytes: %s", async (_case, initial, changes, expected) => {
  expect(await runUpdate(initial, changes)).toBe(expected);
});

it("rejects an implicit insertion when its blank context is missing", async () => {
  await expect(runUpdate("a\nz\n", " \n+inserted")).rejects.toThrow(
    /Failed to find expected lines/,
  );
});

it("reports an unexpected line directly when an invalid line follows leading spaces", async () => {
  await expect(runUpdate("a\n\nz\n", " \nfoo\n+x")).rejects.toThrow(
    /Unexpected line found in update hunk: 'foo'/,
  );
});

it("changes only the requested typography in a hunk with mixed context spellings", async () => {
  let seed = 164_742;
  const draw = (limit: number) => {
    seed = (seed * 48_271) % 2_147_483_647;
    return seed % limit;
  };
  const spaces = [" ", "\u2000", "\u2001", "\u2009"];
  for (let sample = 0; sample < 16; sample++) {
    const rows = Array.from({ length: 4 + draw(5) }, (_, index) => {
      const label = `Leg ${index}: 2`;
      const original = label + ["-", "–"][draw(2)] + "3" + spaces[draw(spaces.length)] + "km";
      const context = label + "—3" + spaces[draw(spaces.length)] + "km";
      const replacement = label + "‑3\u202fkm";
      return {
        original,
        context,
        replacement,
        edit: draw(2) === 0,
        ending: draw(2) ? "\r\n" : "\n",
      };
    });
    const source = `Distances\r\n${rows.map((row) => row.original + row.ending).join("")}Total`;
    const hunk = rows.flatMap((row) =>
      row.edit ? [`-${row.context}`, `+${row.replacement}`] : [` ${row.context}`],
    );
    const expected = rows.reduce(
      (text, row) => (row.edit ? text.replace(row.original, row.replacement) : text),
      source,
    );
    const memory = createMemoryPatchSandbox({ "source.txt": source });
    const patch = `*** Begin Patch\n*** Update File: source.txt\n@@\n${hunk.join("\n")}\n*** End Patch`;
    const updated = applyPatch(patch, memory.options).then(() =>
      memory.files.get("/sandbox/source.txt"),
    );
    await expect(updated, `sample ${sample}`).resolves.toBe(expected);
  }
});

it.each([
  ["update", ""],
  ["same-path move", "*** Move to: ./source.txt\n"],
])("preserves formatting without a write for a no-op %s", async (_case, move) => {
  const patch = `*** Begin Patch\n*** Update File: source.txt\n${move}@@\n foo\n-bar\n+bar\n*** End Patch`;
  for (const initial of ["foo\r\nbar\r\n", "foo\nbar"]) {
    const memory = createMemoryPatchSandbox({ "source.txt": initial });

    const result = await applyPatch(patch, memory.options);

    expect(result.content).toEqual([{ type: "text", text: "No changes made to source.txt." }]);
    expect(result.details.summary).toEqual({ added: [], modified: [], deleted: [] });
    expect(memory.files.get("/sandbox/source.txt")).toBe(initial);
    expect(memory.writeFile).not.toHaveBeenCalled();
  }
});

it.each([
  ["replacement", "@@\n-\n+total,12"],
  ["context insertion", "@@\n \n+total,12"],
  ["deletion", "@@\n-"],
  ["anchored replacement", "@@ anchor\n-\n+total,12"],
])("rejects a missing sole blank line for %s", async (_case, hunk) => {
  for (const initial of ["anchor\nbooks,12\n", "anchor\nbooks,12"]) {
    for (const eof of ["", "\n*** End of File"]) {
      const memory = createMemoryPatchSandbox({ "source.txt": initial });
      const patch = `*** Begin Patch\n*** Update File: source.txt\n${hunk}${eof}\n*** End Patch`;

      await expect(applyPatch(patch, memory.options)).rejects.toThrow(
        /Failed to find expected lines/,
      );
      expect(memory.writeFile).not.toHaveBeenCalled();
      expect(memory.files.get("/sandbox/source.txt")).toBe(initial);
    }
  }
});

it("applies a real deletion of the sole blank line", async () => {
  const memory = createMemoryPatchSandbox({ "source.txt": "\n" });
  const patch = "*** Begin Patch\n*** Update File: source.txt\n@@\n-\n*** End Patch";

  const result = await applyPatch(patch, memory.options);

  expect(result.details.summary.modified).toEqual(["source.txt"]);
  expect(memory.files.get("/sandbox/source.txt")).toBe("");
  expect(memory.writeFile).toHaveBeenCalledTimes(1);
});

it.each([
  [
    "mid-file deleted blank line",
    "const a = 1;\nconst b = 2;\n",
    "@@\n const a = 1;\n-\n+const x = 99;",
  ],
  [
    "mid-file trailing blank context line",
    "const a = 1;\nconst b = 2;\n",
    "@@\n-const a = 1;\n+const a = 2;\n ",
  ],
  [
    "EOF deleted blank line",
    "const a = 1;\n",
    "@@\n const a = 1;\n-\n+const x = 99;\n*** End of File",
  ],
  [
    "EOF blank context line without trailing newline",
    "const a = 1;",
    "@@\n-const a = 1;\n+const a = 2;\n \n*** End of File",
  ],
])("rejects missing trailing blank line for %s", async (_case, initial, hunk) => {
  const memory = createMemoryPatchSandbox({ "source.txt": initial });
  const patch = `*** Begin Patch\n*** Update File: source.txt\n${hunk}\n*** End Patch`;

  await expect(applyPatch(patch, memory.options)).rejects.toThrow(/Failed to find expected lines/);
  expect(memory.writeFile).not.toHaveBeenCalled();
  expect(memory.files.get("/sandbox/source.txt")).toBe(initial);
});

it("applies a hunk larger than the engine's call argument limit", async () => {
  const added = Array.from({ length: 200_000 }, (_, index) => `+line ${index}`);
  const output = await runUpdate("start\nend\n", ["@@", " start", ...added, " end"].join("\n"));
  const lines = output.split("\n");
  expect(lines).toHaveLength(200_003);
  expect(lines.at(1)).toBe("line 0");
  expect(lines.at(-2)).toBe("end");
});

it("keeps context-heavy large hunks linear", async () => {
  const count = 100_000;
  const initial = Array.from({ length: count }, (_, index) => `keep ${index}`);
  const changes = ["@@", ...initial.flatMap((line) => [` ${line}`, `+added ${line}`])].join("\n");
  const output = await runUpdate(`${initial.join("\n")}\n`, changes);
  const lines = output.split("\n");
  expect(lines).toHaveLength(count * 2 + 1);
  expect(lines.slice(0, 2)).toEqual(["keep 0", "added keep 0"]);
});
