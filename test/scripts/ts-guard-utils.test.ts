import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { findRepoRoot, resolveRepoRoot } from "../../scripts/lib/repo-root.mjs";

describe("resolveRepoRoot", () => {
  it.each([
    "scripts/check-no-raw-channel-fetch.mts",
    "extensions/telegram/src/utils/hypothetical.mjs",
  ])("resolves the checkout from %s", (filePath) => {
    expect(resolveRepoRoot(pathToFileURL(path.resolve(filePath)).href)).toBe(path.resolve());
  });

  it.each(["file", "directory"] as const)("uses the nearest workspace or .git %s", (marker) => {
    const outer = mkdtempSync(path.join(tmpdir(), "openclaw-nested-root-"));
    try {
      const workspace = path.join(outer, "workspace");
      const tools = path.join(workspace, "tools");
      const checkout = path.join(tools, "checkout #1");
      const scripts = path.join(checkout, "packages", "nested", "scripts");
      mkdirSync(scripts, { recursive: true });
      mkdirSync(path.join(outer, ".git", "worktrees", "fixture"), { recursive: true });
      writeFileSync(path.join(workspace, "package.json"), "{}\n");
      writeFileSync(path.join(workspace, "pnpm-workspace.yaml"), "packages: []\n");
      const gitPath = path.join(checkout, ".git");
      if (marker === "file") {
        writeFileSync(gitPath, "gitdir: ../../../.git/worktrees/fixture\n");
      } else {
        mkdirSync(gitPath);
      }

      expect(findRepoRoot(tools)).toBe(workspace);
      expect(resolveRepoRoot(pathToFileURL(path.join(tools, "tool.mjs")))).toBe(workspace);
      expect(findRepoRoot(checkout)).toBe(checkout);
      expect(findRepoRoot(scripts)).toBe(checkout);
      expect(resolveRepoRoot(pathToFileURL(path.join(scripts, "tool.mjs")))).toBe(checkout);
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });

  it("falls back two levels from the module directory when no checkout marker exists", () => {
    const outside = path.join(path.parse(tmpdir()).root, `openclaw-missing-${randomUUID()}`);
    const directory = path.join(outside, "one", "two", "three");
    expect(findRepoRoot(directory)).toBeUndefined();
    expect(resolveRepoRoot(pathToFileURL(path.join(directory, "tool.mjs")))).toBe(
      path.join(outside, "one"),
    );
  });

  it("resolves an unpacked workspace without git metadata", () => {
    const root = mkdtempSync(path.join(tmpdir(), "openclaw-repo-root-"));
    try {
      const pkg = path.join(root, "packages", "leaf");
      const scripts = path.join(pkg, "scripts");
      mkdirSync(scripts, { recursive: true });
      writeFileSync(path.join(pkg, "package.json"), "{}\n");
      writeFileSync(path.join(root, "packages", "pnpm-workspace.yaml"), "packages: []\n");
      writeFileSync(path.join(root, "package.json"), '{"name":"openclaw"}\n');
      writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages: []\n");

      expect(findRepoRoot(scripts)).toBe(root);
      expect(resolveRepoRoot(pathToFileURL(path.join(scripts, "tool.mjs")).href)).toBe(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
