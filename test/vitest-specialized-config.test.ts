import fs from "node:fs";
import path from "node:path";
import { globSync } from "tinyglobby";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import type { TestUserConfig } from "vitest/config";
import { useAutoCleanupTempDirTracker } from "./helpers/temp-dir.js";
import { createE2EVitestConfig } from "./vitest/vitest.e2e.config.ts";
import liveConfig from "./vitest/vitest.live.config.ts";
import { tuiPtyTestFiles } from "./vitest/vitest.test-shards.mjs";
import { createToolingVitestConfig } from "./vitest/vitest.tooling.config.ts";
import { createTuiPtyVitestConfig } from "./vitest/vitest.tui-pty.config.ts";
import { createUiE2eVitestConfig } from "./vitest/vitest.ui-e2e.config.ts";

const candidateFiles = [
  "test/e2e/qa-lab/plugins/feishu-crabline.real-gateway.candidate.e2e.test.mts",
  "test/e2e/qa-lab/plugins/slack-crabline-roundtrip.candidate.e2e.test.mts",
];
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

function writeTestFiles(root: string, files: string[]): void {
  for (const file of files) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "");
  }
}

function discover(test: TestUserConfig | undefined, cwd: string): string[] {
  assert(test?.include, "Expected an explicit test inventory");
  return globSync(test.include, {
    cwd,
    dot: true,
    ignore: test.exclude,
    expandDirectories: false,
  }).toSorted();
}

describe("specialized Vitest discovery", () => {
  it.each(["directory", "explicit"])(
    "keeps candidate tests out of %s tooling selections",
    (selection) => {
      const root = tempDirs.make("openclaw-specialized-discovery-");
      const ordinary = ["test/ordinary.test.mts", "test/ordinary.test.ts"];
      const files = [
        ...ordinary,
        ...candidateFiles,
        "test/example.e2e.test.ts",
        "test/example.live.test.mts",
        "test/example.live.test.ts",
      ];
      writeTestFiles(root, files);
      const includeFile = path.join(root, "include.json");
      fs.writeFileSync(
        includeFile,
        JSON.stringify(selection === "directory" ? ["test/**/*.test.*"] : files),
      );
      const config = createToolingVitestConfig({ OPENCLAW_VITEST_INCLUDE_FILE: includeFile });

      expect(discover(config.test, root)).toEqual(ordinary);
    },
  );

  it("preserves dedicated E2E, live, and TUI inventories", () => {
    const root = tempDirs.make("openclaw-specialized-owners-");
    const tuiFile = tuiPtyTestFiles[0]!;
    writeTestFiles(root, ["test/example.e2e.test.ts", "test/example.live.test.ts", tuiFile]);
    const includeFile = path.join(root, "include.json");
    fs.writeFileSync(includeFile, JSON.stringify([tuiFile]));
    const tuiConfig = createTuiPtyVitestConfig({ OPENCLAW_VITEST_INCLUDE_FILE: includeFile });

    expect(discover(createE2EVitestConfig({}).test, root)).toEqual(["test/example.e2e.test.ts"]);
    expect(discover(liveConfig.test, root)).toEqual(["test/example.live.test.ts"]);
    expect(discover(tuiConfig.test, path.join(root, "src"))).toEqual([
      tuiFile.replace(/^src\//u, ""),
    ]);
  });

  it.each([
    "src/commands/**/*.e2e.test.ts",
    "src/commands/**/*.test.ts",
    "src/commands/**/*.test.*",
    "src/commands/*.e2e.test.ts",
  ])("keeps the E2E inventory inside an inherited nested scope: %s", (pattern) => {
    const root = tempDirs.make("openclaw-e2e-selection-");
    const selected = ["src/commands/example.e2e.test.ts", "src/commands/nested/other.e2e.test.ts"];
    writeTestFiles(root, [
      ...selected,
      "src/commands/ordinary.test.ts",
      "src/unrelated/outside.e2e.test.ts",
    ]);
    const includeFile = path.join(root, "include.json");
    fs.writeFileSync(includeFile, JSON.stringify([pattern]));
    const config = createE2EVitestConfig({ OPENCLAW_VITEST_INCLUDE_FILE: includeFile });
    expect(discover(config.test, root)).toEqual(pattern.includes("**") ? selected : [selected[0]]);
  });

  it.each(["**/*.e2e.test.ts", "src/gateway/*.test.ts"])(
    "matches literal E2E-owned files separately from globs: %s",
    (pattern) => {
      const root = tempDirs.make("openclaw-e2e-mixed-selection-");
      const ordinary = "src/gateway/gateway.test.ts";
      const gateway = "src/gateway/example.e2e.test.ts";
      const unrelated = "src/commands/other.e2e.test.ts";
      writeTestFiles(root, [ordinary, gateway, unrelated]);
      const includeFile = path.join(root, "include.json");
      fs.writeFileSync(includeFile, JSON.stringify([pattern]));
      const config = createE2EVitestConfig({ OPENCLAW_VITEST_INCLUDE_FILE: includeFile });
      expect(discover(config.test, root)).toEqual(
        (pattern.startsWith("**") ? [gateway, unrelated] : [ordinary, gateway]).toSorted(),
      );
    },
  );

  it.each(["src/commands/models*.test.ts", "src/commands/models.*.test.ts"])(
    "preserves basename prefixes in inherited E2E globs: %s",
    (pattern) => {
      const root = tempDirs.make("openclaw-e2e-prefix-selection-");
      const selected = [
        "src/commands/models.e2e.test.ts",
        "src/commands/models.list.e2e.test.ts",
        "src/commands/models.set.e2e.test.ts",
      ];
      writeTestFiles(root, [
        ...selected,
        "src/commands/models.ordinary.test.ts",
        "src/commands/unrelated.e2e.test.ts",
      ]);
      const includeFile = path.join(root, "include.json");
      fs.writeFileSync(includeFile, JSON.stringify([pattern]));
      const config = createE2EVitestConfig({ OPENCLAW_VITEST_INCLUDE_FILE: includeFile });
      expect(discover(config.test, root)).toEqual(selected);
    },
  );

  it("keeps an E2E match when another inherited scope is disjoint", () => {
    const root = tempDirs.make("openclaw-e2e-disjoint-selection-");
    const selected = "src/commands/models.set.e2e.test.ts";
    writeTestFiles(root, [selected, "src/commands/other.e2e.test.ts", "ui/src/example.test.ts"]);
    const includeFile = path.join(root, "include.json");
    fs.writeFileSync(includeFile, JSON.stringify([selected, "ui/src/*.test.ts"]));
    const config = createE2EVitestConfig({ OPENCLAW_VITEST_INCLUDE_FILE: includeFile });
    expect(discover(config.test, root)).toEqual([selected]);
  });

  it("preserves each Control UI E2E project inventory", () => {
    const root = tempDirs.make("openclaw-specialized-ui-");
    const files = [
      "ui/src/e2e/example.e2e.test.ts",
      "ui/src/e2e/board-fixture.e2e.test.ts",
      "ui/src/e2e/chat-stream-runtime-budgets.e2e.test.ts",
      "ui/src/e2e/agent-file-lifecycle.real-gateway.e2e.test.ts",
    ];
    writeTestFiles(root, files);
    const config = createUiE2eVitestConfig({}, ["node", "vitest", "run"]);

    expect(discover(config.test, root)).toEqual(files.toSorted());
    expect(
      config.test?.projects?.map((project) => {
        if (typeof project !== "object" || !("test" in project)) {
          throw new Error("Expected an inline Control UI project");
        }
        return { name: project.test?.name, files: discover(project.test, root) };
      }),
    ).toEqual([
      { name: "ui-e2e-bundled", files: [files[0]] },
      { name: "ui-e2e-standalone", files: [files[1]] },
      { name: "ui-e2e-serial", files: [files[2]] },
      { name: "ui-e2e-serial-standalone", files: [files[3]] },
    ]);
  });

  it("keeps candidate proof explicitly gated", async () => {
    vi.stubEnv("CRABLINE_CANDIDATE_ROOT", undefined);
    await expect(import("./vitest/vitest.crabline-candidate.config.ts")).rejects.toThrow(
      "CRABLINE_CANDIDATE_ROOT is required for the selected Crabline candidate",
    );
  });
});
