import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { resolveRepoRoot } from "../../scripts/lib/repo-root.mjs";
import { collectFileViolations } from "../../scripts/lib/ts-guard-utils.mts";

describe("resolveRepoRoot", () => {
  it.each([
    "scripts/check-no-raw-channel-fetch.mts",
    "extensions/telegram/src/utils/hypothetical.mjs",
  ])("resolves the checkout from %s", (filePath) => {
    expect(resolveRepoRoot(pathToFileURL(path.resolve(filePath)).href)).toBe(path.resolve());
  });

  it("resolves an unpacked workspace without git metadata", () => {
    const root = mkdtempSync(path.join(tmpdir(), "openclaw-repo-root-"));
    try {
      mkdirSync(path.join(root, "scripts", "nested"), { recursive: true });
      writeFileSync(path.join(root, "package.json"), '{"name":"openclaw"}\n');
      writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages: []\n");

      expect(
        resolveRepoRoot(pathToFileURL(path.join(root, "scripts", "nested", "tool.mjs")).href),
      ).toBe(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("collectFileViolations", () => {
  it("filters source content before visiting retained files and accepts an empty batch", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "source-filter-"));
    try {
      writeFileSync(path.join(root, "keep.ts"), "export const observed = 1;");
      writeFileSync(path.join(root, "skip.ts"), "export const unrelated = 1;");
      const seen: string[] = [];
      const violations = await collectFileViolations({
        repoRoot: root,
        sourceRoots: [root],
        skipSource: (content) => !content.includes("observed"),
        findViolations: (_content, fileName, sourceFile) => {
          seen.push(path.basename(fileName));
          return [{ statements: sourceFile.statements.length }];
        },
      });
      expect(seen).toEqual(["keep.ts"]);
      expect(violations).toEqual([{ path: "keep.ts", statements: 1 }]);
      expect(
        await collectFileViolations({
          repoRoot: root,
          sourceRoots: [root],
          skipSource: () => true,
          findViolations: () => {
            throw new Error("filtered files must not reach the visitor");
          },
        }),
      ).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
