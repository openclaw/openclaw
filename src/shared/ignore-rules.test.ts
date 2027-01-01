import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { addIgnoreRules, type IgnoreMatcher } from "./ignore-rules.js";

const comment = (mib = 4) => `#${"x".repeat(mib * 1024 * 1024)}`;

function expectPaths(ig: IgnoreMatcher, ignored: string[], visible: string[] = []) {
  expect(ignored.map((pathname) => ig.ignores(pathname))).toEqual(ignored.map(() => true));
  expect(visible.map((pathname) => ig.ignores(pathname))).toEqual(visible.map(() => false));
}

const dirs = useAutoCleanupTempDirTracker(afterEach);
let tempDir: string;
const write = (content: string, name = ".gitignore", dir = tempDir) =>
  fs.writeFileSync(path.join(dir, name), content, "utf-8");
const scan = (dir = tempDir) => addIgnoreRules(dir, tempDir);
const mkdir = (...parts: string[]) => {
  const dir = path.join(tempDir, ...parts);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

beforeEach(() => {
  tempDir = dirs.make("openclaw-ignore-rules-");
});

it.each([
  ["/build\nkeep\n!/keep\n", "", ["build/", "s/keep"], ["s/build/", "keep"]],
  [`${comment(2)}\nx\n`, "", ["x"], ["other"]],
  ["a\n".repeat(10_000), "b\n".repeat(10_001), ["other"], []],
  ["a".repeat(16 * 1024 + 1), "", ["other"], []],
  [comment(), "!x\n!secret\n", ["x", "secret"], []],
] as const)("applies bounded ignore rules (%#)", (gitignore, ignore, ignored, visible) => {
  write(gitignore);
  if (ignore) {
    write(ignore, ".ignore");
  }
  expectPaths(scan(), [...ignored], [...visible]);
});

it("counts directory prefixes toward the compiled-pattern budget", () => {
  const first = "a".repeat(150);
  const second = "b".repeat(150);
  const nestedDir = mkdir(first, second);
  write("x\n".repeat(20_000), ".gitignore", nestedDir);
  expectPaths(scan(nestedDir), [`${first}/${second}`, `${first}/${second}/secret.txt`]);
});

it.each([".gitignore", ".ignore", ".fdignore"])(
  "preserves literal whitespace before hashes in root and nested %s rules",
  (filename) => {
    const nested = mkdir("nested");
    const rules = `\uFEFF#${"x".repeat(17_000)}\n #space/\n\t#tab/\n#comment/\n\\#escaped/\n`;
    write(rules, filename);
    write(rules, filename, nested);
    for (const [prefix, dir] of [
      ["", tempDir],
      ["nested/", nested],
    ]) {
      const ig = scan(dir);
      expectPaths(
        ig,
        [" #space/file", "\t#tab/file", "#escaped/file"].map((p) => prefix + p),
        ["visible/file", "#comment/file"].map((p) => prefix + p),
      );
    }
  },
);

it("treats fail-closed subtree paths literally", () => {
  const oversized = comment();
  const unusualNames = [
    "Private",
    "#private",
    "!private",
    "[private]",
    "locked",
    ...(process.platform === "win32" ? [] : ["private?docs", "private*docs"]),
  ];
  let ig = scan();

  for (const name of unusualNames) {
    const nestedDir = mkdir(name);
    write(oversized, ".gitignore", nestedDir);
    ig = addIgnoreRules(nestedDir, tempDir, ig);

    expectPaths(ig, [name, `${name}/secret.txt`, [name, "nested", "secret.txt"].join(path.sep)]);
  }

  expectPaths(ig, ["private/secret.txt"], ["public/secret.txt"]);
  if (process.platform !== "win32") {
    expect(ig.ignores("#private\\secret.txt")).toBe(false);
  }
  write("!locked/\n!locked/secret.txt\n");
  expect(addIgnoreRules(tempDir, tempDir, ig)).toBe(ig);
  expectPaths(ig, ["locked", "locked/secret.txt"]);
});

it("follows a chain of symlinks to the final regular .gitignore", () => {
  const realDir = dirs.make("openclaw-ignore-rules-real-");
  write("node_modules/\n", "real.gitignore", realDir);
  const linkA = path.join(realDir, "link-a");
  const linkB = path.join(realDir, "link-b");
  fs.symlinkSync(path.join(realDir, "real.gitignore"), linkA);
  fs.symlinkSync(linkA, linkB);
  fs.symlinkSync(linkB, path.join(tempDir, ".gitignore"));
  expect(scan().ignores("node_modules/foo")).toBe(true);
});

it.each([
  ["/", ""],
  ["/   ", ""],
  ["!", ""],
  ["!   ", ""],
  ["!/", "sub/\n"],
  ["!/   ", "sub/\n"],
] as const)("ignores empty pattern %j in root and nested rules", (empty, blockSub) => {
  const rules = "/dist\n*.md\n!keep.md\n\\ \n #space/\n";
  const sub = mkdir("sub");
  write(`${blockSub}${rules}${empty}\n`);
  write(`${blockSub ? "" : rules}${empty}\n`, ".gitignore", sub);
  const ig = addIgnoreRules(sub, tempDir, scan());
  const rootIgnored = ["dist/a", "a.md", " ", " #space/a"];
  const subIgnored = blockSub ? ["sub/", "sub/a"] : rootIgnored.map((p) => `sub/${p}`);
  const subVisible = blockSub ? [] : ["sub/", "sub/keep.md", "sub/visible"];
  expectPaths(ig, [...rootIgnored, ...subIgnored], ["keep.md", "visible", ...subVisible]);
});
