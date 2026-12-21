import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "..");
const repoDocsPath = /(?<![\w./-])docs\/[\w./-]+\.mdx?\b/gu;

function listBundledSkillFiles(): string[] {
  return execFileSync(
    "git",
    ["ls-files", "-z", "--", "skills/**/*.md", "extensions/*/skills/**/*.md"],
    { cwd: repoRoot, encoding: "utf8" },
  )
    .split("\0")
    .filter(Boolean);
}

it("keeps bundled skills independent of repository docs paths", () => {
  const files = listBundledSkillFiles();
  expect(files.length).toBeGreaterThan(0);
  const offenders = files.flatMap((file) => {
    const source = fs.readFileSync(path.join(repoRoot, file), "utf8");
    return [...source.matchAll(repoDocsPath)].map((match) => `${file}: ${match[0]}`);
  });
  expect(offenders).toEqual([]);
});
