import {
  mkdirSync,
  mkdtempSync,
  promises as fs,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { resolveRepoRoot } from "../../scripts/lib/repo-root.mjs";
import { collectTypeScriptFilesFromRoots } from "../../scripts/lib/ts-guard-utils.mts";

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

it.skipIf(process.platform === "win32").each([false, true])(
  "collects source files without stat calls for known child directories (tests=%s)",
  async (includeTests) => {
    const parent = mkdtempSync(path.join(tmpdir(), "openclaw-source-discovery-"));
    const root = path.join(parent, "source");
    const alias = path.join(parent, "alias");
    const standalone = path.join(parent, "standalone.ts");
    const missing = path.join(parent, "missing");
    const roots = [root, alias, standalone, missing];
    mkdirSync(path.join(root, "nested/deep"), { recursive: true });
    mkdirSync(path.join(root, "node_modules/pkg"), { recursive: true });
    mkdirSync(path.join(root, "skip"));
    mkdirSync(path.join(parent, "outside"));
    for (const file of [
      "plain.ts",
      "view.tsx",
      "drop.test.ts",
      "plain.js",
      "nested/deep/inside.ts",
      "node_modules/pkg/ignored.ts",
      "skip/ignored.ts",
    ]) {
      writeFileSync(path.join(root, file), "");
    }
    writeFileSync(standalone, "");
    writeFileSync(path.join(parent, "outside/ignored.ts"), "");
    symlinkSync(root, alias);
    symlinkSync(path.join(parent, "outside"), path.join(root, "linked"));
    const stat = vi.spyOn(fs, "stat");
    try {
      const files = await collectTypeScriptFilesFromRoots(roots, {
        includeTests,
        skipDirectories: ["skip"],
      });
      const relative = [
        "plain.ts",
        "view.tsx",
        "nested/deep/inside.ts",
        ...(includeTests ? ["drop.test.ts"] : []),
      ];
      expect(files.toSorted()).toEqual(
        [
          ...[root, alias].flatMap((directory) =>
            relative.map((file) => path.join(directory, file)),
          ),
          standalone,
        ].toSorted(),
      );
      expect(
        stat.mock.calls.map(([file]) => String(file)).filter((file) => file.startsWith(parent)),
      ).toEqual(roots);
    } finally {
      stat.mockRestore();
      rmSync(parent, { recursive: true, force: true });
    }
  },
);

it.each([
  { syscall: "scandir", entry: false, ignored: true },
  { syscall: "lstat", entry: true, ignored: false },
  { syscall: "scandir", entry: true, ignored: false },
])(
  "only ignores a missing scanned directory ($syscall, entry=$entry)",
  async ({ syscall, entry, ignored }) => {
    const root = mkdtempSync(path.join(tmpdir(), "openclaw-source-errors-"));
    const child = path.join(root, "child");
    mkdirSync(child);
    const sibling = path.join(root, "sibling.ts");
    writeFileSync(sibling, "");
    writeFileSync(path.join(child, "source.ts"), "");
    const error = Object.assign(new Error("File disappeared during discovery"), {
      code: "ENOENT",
      syscall,
      path: entry ? path.join(child, "entry.ts") : child,
    });
    const read = fs.readdir.bind(fs);
    const reader = vi.spyOn(fs, "readdir").mockImplementation((...args) => {
      if (args[0] === child) {
        return Promise.reject(error);
      }
      return read(...args);
    });
    try {
      const files = collectTypeScriptFilesFromRoots([root]);
      if (ignored) {
        await expect(files).resolves.toEqual([sibling]);
      } else {
        await expect(files).rejects.toBe(error);
      }
    } finally {
      reader.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
