import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { installDistArtifactScripts } from "./dist-artifact-fixture.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const consumer = "src/state/consumer.ts";
const coreConfig = "config/tsconfig/oxlint.core.json";
const output = ".artifacts/kysely/openclaw-state-db.generated.ts";

function createLintFixture() {
  const root = tempDirs.make("oxlint-kysely-");
  const file = (name: string) => path.join(root, name);
  fs.mkdirSync(file(".git"));
  installDistArtifactScripts(root, ["run-oxlint.mjs", "run-oxlint.mts", "run-oxlint-shards.mts"], {
    compiler: false,
    dependencies: "tsx @openclaw/fs-safe json5 p-map kysely oxlint oxlint-tsgolint".split(" "),
  });
  fs.symlinkSync(
    path.resolve("node_modules/.bin"),
    file("node_modules/.bin"),
    process.platform === "win32" ? "junction" : "dir",
  );
  const write = (name: string, content: string) => {
    fs.mkdirSync(path.dirname(file(name)), { recursive: true });
    fs.writeFileSync(file(name), content);
  };
  const schema = "CREATE TABLE records (title TEXT NOT NULL);";
  for (const [name, contents] of Object.entries({
    "package.json": '{"type":"module"}',
    "tsconfig.json": '{"compilerOptions":{"strict":true,"types":[],"module":"nodenext"}}',
    [coreConfig]: '{"extends":"../../tsconfig.json"}',
    "test/tsconfig/tsconfig.test.root.json": '{"extends":"../../tsconfig.json"}',
    ".oxlintrc.json":
      '{"plugins":["typescript"],"categories":{"correctness":"off"},"rules":{"typescript/no-redundant-type-constituents":"error"}}',
    "src/state/openclaw-state-schema.sql": schema,
    "src/state/openclaw-state-db.generated.ts":
      'export type * from "../../.artifacts/kysely/openclaw-state-db.generated.js";',
    [consumer]:
      'import type { DB } from "./openclaw-state-db.generated.js"; export type Row = DB["records"] | null;',
  })) {
    write(name, contents);
  }
  for (const name of ["tooling", "scripts", "other", "e2e"]) {
    write(
      `test/tsconfig/tsconfig.test.root.${name}.json`,
      '{"extends":"./tsconfig.test.root.json"}',
    );
  }
  return {
    write,
    exists: (name: string) => fs.existsSync(file(name)),
    read: (name: string) => fs.readFileSync(file(name), "utf8"),
    run: (args: string[], env: NodeJS.ProcessEnv = {}) =>
      spawnSync(process.execPath, args, {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          CI: "false",
          OPENCLAW_LINT_TOOL: "oxlint",
          GITHUB_ACTIONS: "false",
          OPENCLAW_CI_STATIC_EVIDENCE: "0",
          OPENCLAW_OXLINT_SKIP_PREPARE: "0",
          ...env,
        },
      }),
  };
}

const direct = ["scripts/run-oxlint.mjs", "--tsconfig", coreConfig, consumer];
const striped = [
  "--import",
  "./scripts/tsx.mjs",
  "scripts/run-oxlint-shards.mts",
  "--only=core",
  "--split-core",
  "--core-stripe=1/5",
  "--files-json",
  JSON.stringify([consumer]),
  "--threads=1",
];

describe("typed lint Kysely prerequisites", () => {
  it("names the recovery step when plugin boundary preparation fails", () => {
    const fixture = createLintFixture();
    fixture.write("scripts/prepare-extension-package-boundary-artifacts.mts", "process.exit(3);");
    const result = fixture.run(["scripts/run-oxlint.mjs", consumer]);
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toMatch(/failed.*3/u);
    expect(result.stderr).toContain("If deps changed, run pnpm install");
  });

  it.each([
    { name: "striped", args: striped },
    { name: "direct", args: direct },
    { name: "invalid direct", args: direct, invalid: true },
    { name: "invalid striped", args: striped, invalid: true },
    ...["tooling", "scripts", "other", "e2e"].map((name) => ({
      name: `root ${name}`,
      args: [
        "scripts/run-oxlint.mjs",
        "--tsconfig",
        `test/tsconfig/tsconfig.test.root.${name}.json`,
        consumer,
      ],
    })),
  ])(
    "requires valid prepared declarations for $name core lint without plugin artifacts",
    ({ args, invalid = false }) => {
      const fixture = createLintFixture();
      if (invalid) {
        fixture.write("src/state/openclaw-state-schema.sql", "not valid SQL");
        fixture.write(consumer, "export const valid = true;\n");
      }
      const result = fixture.run(args);
      expect(result.status, result.stdout + result.stderr).toBe(invalid ? 1 : 0);
      if (invalid) {
        expect(result.stdout + result.stderr).toContain("syntax error");
        expect(fixture.exists(".artifacts/kysely")).toBe(false);
        return;
      }
      expect(fixture.exists(output)).toBe(true);
      expect(fixture.exists(".artifacts/extension-package-boundary")).toBe(false);
    },
  );

  it.each([false, true])(
    "prepares one owned SDK batch before extension lint (preparation failure=%s)",
    (failPreparation) => {
      const fixture = createLintFixture();
      fixture.write(
        "extensions/tsconfig.json",
        '{"extends":"../tsconfig.json","include":["**/*.ts"]}',
      );
      fixture.write(
        "scripts/prepare-extension-package-boundary-artifacts.mts",
        `
import { appendFileSync, existsSync } from "node:fs";
if (!existsSync(".artifacts/dist-artifacts.lock/owner.json")) throw new Error("missing artifact owner");
appendFileSync("preparations.txt", "prepared\\n");
if (${failPreparation}) process.exitCode = 3;
`,
      );
      for (let index = 0; index < 16; index++) {
        const name = `plugin-${String(index).padStart(2, "0")}`;
        fixture.write(
          `extensions/${name}/index.ts`,
          index === 0 || index === 8
            ? 'export type Broken = string | "redundant";\n'
            : "export const valid = true;\n",
        );
      }
      const result = fixture.run(
        [
          "--import",
          "./scripts/tsx.mjs",
          "scripts/run-oxlint-shards.mts",
          "--only=extensions",
          "--extension-stripe=1/2",
          "--extension-stripe=2/2",
          "--threads=1",
        ],
        { OPENCLAW_LOCAL_CHECK: "0" },
      );
      expect(result.status, result.stdout + result.stderr).toBe(failPreparation ? 3 : 1);
      expect(fixture.read("preparations.txt")).toBe("prepared\n");
      for (const file of ["extensions/plugin-00/index.ts", "extensions/plugin-08/index.ts"]) {
        if (failPreparation) {
          expect(result.stdout + result.stderr).not.toContain(file);
        } else {
          expect(result.stdout + result.stderr).toContain(file);
        }
      }
      expect(fixture.exists(".artifacts/dist-artifacts.lock/owner.json")).toBe(false);
    },
  );

  it.each(["unjoined", "child-orphan"])("stops the batch after a child retains %s", (marker) => {
    const fixture = createLintFixture();
    fixture.write("extensions/tsconfig.json", '{"extends":"../tsconfig.json"}');
    fixture.write("scripts/prepare-extension-package-boundary-artifacts.mts", "export {};\n");
    fixture.write(
      "scripts/run-oxlint.mts",
      `
export { shouldPrepareOxlintArtifacts, shouldPrepareExtensionPackageBoundaryArtifacts } from ${JSON.stringify(pathToFileURL(path.resolve("scripts/run-oxlint.mts")).href)};
import { appendFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  appendFileSync("lint-calls.txt", "ran\\n");
  writeFileSync(".artifacts/dist-artifacts.lock/${marker}", "cleanup not verified");
  process.exitCode = 1;
}
`,
    );
    for (let index = 0; index < 16; index++) {
      fixture.write(`extensions/plugin-${String(index).padStart(2, "0")}/index.ts`, "export {};\n");
    }
    const result = fixture.run(
      [
        "--import",
        "./scripts/tsx.mjs",
        "scripts/run-oxlint-shards.mts",
        "--only=extensions",
        "--extension-stripe=1/2",
        "--extension-stripe=2/2",
        "--threads=1",
      ],
      { OPENCLAW_LOCAL_CHECK: "0" },
    );
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(fixture.read("lint-calls.txt")).toBe("ran\n");
    expect(result.stderr).toContain("child cleanup unverified");
    expect(fixture.exists(".artifacts/dist-artifacts.lock/owner.json")).toBe(true);
    expect(fixture.exists(`.artifacts/dist-artifacts.lock/${marker}`)).toBe(true);
  });

  it("keeps the inherited artifact claim while running a combined batch", () => {
    const fixture = createLintFixture();
    fixture.write("extensions/tsconfig.json", '{"extends":"../tsconfig.json"}');
    fixture.write("scripts/prepare-extension-package-boundary-artifacts.mts", "export {};\n");
    fixture.write(
      "scripts/run-oxlint.mts",
      `
export { shouldPrepareOxlintArtifacts, shouldPrepareExtensionPackageBoundaryArtifacts } from ${JSON.stringify(pathToFileURL(path.resolve("scripts/run-oxlint.mts")).href)};
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
if (process.argv[1] === fileURLToPath(import.meta.url)) appendFileSync("lint-calls.txt", "ran\\n");
`,
    );
    for (let index = 0; index < 16; index++) {
      fixture.write(`extensions/plugin-${String(index).padStart(2, "0")}/index.ts`, "export {};\n");
    }
    fixture.write(
      "invoke.mts",
      `import { main } from "./scripts/run-oxlint-shards.mts";
process.exitCode = await main(["--only=extensions", "--extension-stripe=1/2", "--extension-stripe=2/2", "--threads=1"]);`,
    );
    const result = fixture.run(
      [
        "--import",
        "./scripts/tsx.mjs",
        "--input-type=module",
        "-e",
        `
import { resolve } from "node:path";
import { runDistArtifactChild } from "./scripts/lib/dist-artifact-ownership.mts";
process.exitCode = await runDistArtifactChild(process.cwd(), resolve("invoke.mts"));
`,
      ],
      { OPENCLAW_LOCAL_CHECK: "0" },
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(fixture.read("lint-calls.txt")).toBe("ran\nran\n");
    expect(fixture.exists(".artifacts/dist-artifacts.lock/owner.json")).toBe(false);
  });

  it("leaves preparation to skip-prepare callers and skips syntax-only and metadata commands", () => {
    const fixture = createLintFixture();
    const skipped = fixture.run(direct, { OPENCLAW_OXLINT_SKIP_PREPARE: "1" });
    expect(skipped.status, skipped.stdout + skipped.stderr).toBe(1);
    expect(skipped.stdout).toContain("no-redundant-type-constituents");
    for (const args of [
      ["scripts/run-oxlint.mjs", "--version"],
      [...direct, "--openclaw-focused-config"],
      [...striped, "--openclaw-focused-config"],
    ]) {
      const result = fixture.run(args);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(fixture.exists(output)).toBe(false);
    }
  });
});
