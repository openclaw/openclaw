import { execFileSync, spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  collectDatabaseFirstNativeLegacyStoreViolations,
  collectDatabaseFirstLegacyStoreSourceFiles,
  collectDatabaseFirstLegacyStoreViolations,
} from "../../scripts/check-database-first-legacy-stores.mts";
import { createNativeTypeScriptParser } from "../../scripts/lib/native-typescript.mts";
import { createNestedGitEnv } from "../helpers/temp-repo.js";

const parser = createNativeTypeScriptParser();
afterAll(() => parser.close());

function parseFixture(content: string, fileName: string) {
  return [content, fileName, parser.parseSourceFile(fileName, content)] as const;
}

function violations(content: string, fileName: string) {
  return collectDatabaseFirstLegacyStoreViolations(...parseFixture(content, fileName));
}

type LegacyStoreViolations = ReturnType<typeof collectDatabaseFirstLegacyStoreViolations>;
type UnnamedViolationCase = {
  source: string;
  filename: string;
  expected: LegacyStoreViolations;
};

function filesystemWriteViolations(...lines: number[]): LegacyStoreViolations {
  return lines.map((line) => ({ kind: "legacy store filesystem write", line }));
}

function createSourceCase(source: string) {
  return (
    expected: LegacyStoreViolations = [],
    filename = "src/runtime/fixture.ts",
  ): UnnamedViolationCase => ({
    source,
    filename,
    expected,
  });
}

function sourceCase(source: TemplateStringsArray) {
  return createSourceCase(source.join(""));
}

function importedSourceCase(
  importStatement: string,
  prefix: readonly string[] = [],
  suffix: readonly string[] = [],
) {
  return (source: TemplateStringsArray) => {
    const body = source.join("");
    const closingIndent = /\n([\t ]*)$/.exec(body);
    if (!closingIndent) {
      throw new Error("Source fixtures must end with an indented closing line.");
    }

    // Restore each envelope at its original indentation so reported source lines stay identical.
    const indent = `${closingIndent[1]}  `;
    const renderLines = (lines: readonly string[]) =>
      lines.map((line) => `\n${indent}${line}`).join("");
    const restored = `${renderLines([importStatement, ...prefix])}${body.slice(
      0,
      closingIndent.index,
    )}${renderLines(suffix)}${body.slice(closingIndent.index)}`;
    return createSourceCase(restored);
  };
}

const filesystemImport = 'import { promises as fs } from "node:fs";';
const promisesImport = 'import fs from "node:fs/promises";';
const writeFileImport = 'import { writeFile } from "node:fs/promises";';
const privateStoreImport =
  'import { privateFileStore } from "openclaw/plugin-sdk/security-runtime";';

const fsCase = importedSourceCase(filesystemImport);
const fsPromisesCase = importedSourceCase(promisesImport);
const privateStoreCase = importedSourceCase(privateStoreImport);
const fsPathCase = importedSourceCase(filesystemImport, ['import path from "node:path";']);
const writeFileOptionsCase = importedSourceCase(writeFileImport, [
  "function persist(params: { filePath: string }) {",
  '  return writeFile(params.filePath, "{}\\n");',
  "}",
]);

async function collectFixtureSources(filenames: string[], roots: string[]) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-db-first-guard-"));
  try {
    for (const filename of filenames) {
      const filePath = path.join(root, filename);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, "export {};\n");
    }
    const files = await collectDatabaseFirstLegacyStoreSourceFiles(
      roots.map((entry) => path.join(root, entry)),
    );
    return files.map((file) => path.relative(root, file).replaceAll(path.sep, "/")).toSorted();
  } finally {
    await fs.rm(root, { force: true, recursive: true });
  }
}

describe("check-database-first-legacy-stores", () => {
  it("checks committed production changes and scans the full tree for analysis changes or unavailable diffs", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-legacy-store-diff-"));
    try {
      const env = {
        ...createNestedGitEnv(),
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.test",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.test",
      };
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
      const commit = (...files: string[]) => {
        git("add", "--all", "--", ...files);
        git("commit", "-qm", "fixture");
        return git("rev-parse", "HEAD");
      };
      const run = (base: string) =>
        spawnSync(
          "node",
          [
            "--preserve-symlinks-main",
            "--import",
            "./scripts/tsx.mjs",
            "scripts/check-database-first-legacy-stores.mts",
            "--base",
            base,
          ],
          { cwd: root, env, encoding: "utf8" },
        );
      const write = (file: string, destination: string) =>
        fs.writeFile(
          path.join(root, file),
          `import { writeFile } from "node:fs/promises";\nawait writeFile(${JSON.stringify(destination)}, "{}");\n`,
        );

      git("init", "-q");
      await fs.mkdir(path.join(root, "src"));
      for (const directory of ["scripts", "node_modules"]) {
        await fs.symlink(path.resolve(directory), path.join(root, directory), "junction");
      }
      await write("src/existing.ts", "sessions.json");
      await write("src/deleted.ts", "sessions.json");
      const base = commit("src");

      await fs.rm(path.join(root, "src/deleted.ts"));
      await write("src/change.test.ts", "sessions.json");
      await write("src/change.ts", "events.jsonl.zst");
      const allowed = commit("src");
      const scopedPass = run(base);
      expect(scopedPass.status, scopedPass.stderr).toBe(0);
      expect(scopedPass.stdout).toContain("1 changed production files");

      await write("src/change.ts", "events.jsonl");
      const beforeInputChange = commit("src/change.ts");
      const scopedFailure = run(allowed);
      expect(scopedFailure.status, scopedFailure.stderr).toBe(1);
      expect(scopedFailure.stderr).toContain("src/change.ts:2 legacy store filesystem write");
      expect(scopedFailure.stderr).not.toContain("src/existing.ts");

      await fs.writeFile(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      commit("pnpm-lock.yaml");
      for (const fullBase of [beforeInputChange, "missing-base", ""]) {
        const full = run(fullBase);
        expect(full.status, full.stderr).toBe(1);
        expect(full.stderr).toContain("src/existing.ts:2 legacy store filesystem write");
      }
    } finally {
      await fs.rm(root, { force: true, recursive: true });
    }
  });

  it("skips generated extension assets and dist bundles", async () => {
    expect(
      await collectFixtureSources(
        [
          "extensions/diffs/assets/viewer-runtime.js",
          "extensions/diffs/dist/assets/viewer-runtime.js",
          "extensions/diffs/src/runtime.js",
          "packages/plugin-sdk/dist/index.js",
          "packages/plugin-sdk/src/index.js",
        ],
        ["extensions", "packages"],
      ),
    ).toEqual(["extensions/diffs/src/runtime.js", "packages/plugin-sdk/src/index.js"]);
  });

  it("keeps legacy restart sentinel filesystem access in its sole migration owner", () => {
    const source = `
        import { readFile } from "node:fs/promises";
        import path from "node:path";
        const legacyFilename = "restart-sentinel.json";
      `;
    expect(violations(source, "src/infra/restart-sentinel.ts")).toEqual([
      { kind: "legacy restart sentinel filesystem import", line: 2 },
      { kind: "legacy restart sentinel filesystem import", line: 3 },
      { kind: "legacy restart sentinel reference", line: 4 },
    ]);
    expect(violations(source, "src/infra/state-migrations.restart-sentinel.ts")).toEqual([]);
  });

  it("keeps exec approvals legacy paths and stable URI identity in their exact owners", () => {
    const source = `
        import fs from "node:fs";
        const legacyFilename = "exec-approvals.json";
      `;
    expect(violations(source, "src/infra/exec-approvals-store.ts")).toEqual([
      { kind: "legacy exec approvals filesystem import", line: 2 },
      { kind: "legacy exec approvals reference", line: 3 },
    ]);
    expect(violations(source, "src/infra/state-migrations.exec-approvals.ts")).toEqual([]);
    expect(
      violations(
        'const EXEC_APPROVALS_FILE = "exec-approvals.json";',
        "src/infra/exec-approvals-config.ts",
      ),
    ).toEqual([]);
    expect(
      violations(
        'export const EXEC_APPROVALS_POLICY_URI = "oc://exec-approvals.json";',
        "extensions/policy/src/exec-approvals-uri.ts",
      ),
    ).toEqual([]);
    expect(
      violations(
        'const copied = "oc://exec-approvals.json";',
        "extensions/policy/src/doctor/copied-uri.ts",
      ),
    ).toEqual([{ kind: "legacy exec approvals reference", line: 1 }]);
  });

  it("preserves boundary family order and distinct duplicate policies in migration paths", () => {
    const content = String.raw`
      type ApprovalPath = "exec\x2dapprovals.json";
      const sentinels = ["restart-sentinel.json", "restart-sentinel.json"];
      type SentinelPath = "restart\x2dsentinel.json";
      const approvals = ["exec-approvals.json", "exec-approvals.json"];
    `;

    expect(
      collectDatabaseFirstLegacyStoreViolations(
        ...parseFixture(content, "src/commands/doctor/boundaries.ts"),
      ),
    ).toEqual([
      { kind: "legacy restart sentinel reference", line: 3 },
      { kind: "legacy restart sentinel reference", line: 4 },
      { kind: "legacy exec approvals reference", line: 2 },
      { kind: "legacy exec approvals reference", line: 5 },
      { kind: "legacy exec approvals reference", line: 5 },
    ]);
  });

  it("keeps transcript bridge markers out of runtime while permitting migration owners", () => {
    const source =
      'const transcriptLocator = "sqlite-transcript://legacy";\nconst dynamicLocator = `sqlite-transcript://${sessionId}`;';
    expect(violations(source, "src/runtime/fixture.ts")).toEqual([
      { kind: "legacy transcript bridge marker", line: 1 },
      { kind: "legacy transcript bridge marker", line: 2 },
    ]);
    expect(violations(source, "src/commands/doctor/fixture.ts")).toEqual([]);
    expect(
      violations('type Locator = "sqlite-transcript://legacy";', "src/runtime/fixture.ts"),
    ).toEqual([]);
  });

  // Legacy paths and literal propagation.
  it.each(
    Object.entries({
      "allows the CLI preflight to detect exact legacy restart sentinel inputs": sourceCase`
        import fs from "node:fs";
        [
          path.join(stateDir, "restart-sentinel.json"),
          path.join(stateDir, "restart-sentinel.json.doctor-importing"),
        ].some(fs.existsSync);
      `([], "src/cli/program/config-guard.ts"),
      "flags a shadowed filesystem import in CLI preflight detection": sourceCase`
        import fs from "node:fs";
        function detect(fs) {
          return [path.join(stateDir, "restart-sentinel.json")].some(fs.existsSync);
        }
      `(
        [{ kind: "legacy restart sentinel reference", line: 4 }],
        "src/cli/program/config-guard.ts",
      ),
      "flags direct legacy restart sentinel reads from the CLI preflight": sourceCase`
        await readFile(path.join(stateDir, "restart-sentinel.json"), "utf8");
        await readFile(path.join(stateDir, "restart-sentinel.json.doctor-importing"), "utf8");
      `(
        [
          { kind: "legacy restart sentinel reference", line: 2 },
          { kind: "legacy restart sentinel reference", line: 3 },
        ],
        "src/cli/program/config-guard.ts",
      ),
      "flags runtime writes to retired system-agent rescue approval stores": fsPathCase`
        await fs.writeFile(path.join(stateDir, "openclaw", "rescue-pending", \`\${key}.json\`), "{}\\n");
        await fs.writeFile(path.join(stateDir, "crestodian", "rescue-pending", "old.json"), "{}\\n");
      `(filesystemWriteViolations(4, 5), "src/system-agent/rescue-writer.ts"),
      "flags fs-safe factory aliases writing legacy paths": privateStoreCase`
        import * as fsSafe from "openclaw/plugin-sdk/security-runtime";
        const makePrivateStore = privateFileStore;
        const makeRoot = fsSafe.root;
        const { privateFileStore: makeFromNamespace } = fsSafe;
        await makePrivateStore(stateDir).writeJson("thread-bindings.json", {});
        await (await makeRoot(stateDir)).writeJson("plugin-binding-approvals.json", {});
        await makeFromNamespace(stateDir).writeJson("gateway-restart-intent.json", {});
      `(filesystemWriteViolations(7, 8, 9)),
      "flags fs-safe store root writes to legacy paths": privateStoreCase`
        const state = await privateFileStore(stateDir).root();
        await state.writeJson("thread-bindings.json", {});
        await (await privateFileStore(stateDir).root()).writeJson("plugin-binding-approvals.json", {});
      `(filesystemWriteViolations(4, 5)),
      "flags direct fs-safe package store writes to legacy paths": sourceCase`
        import { fileStore, jsonStore } from "@openclaw/fs-safe/store";
        await fileStore({ rootDir: stateDir }).writeJson("thread-bindings.json", {});
        const options = { filePath: "plugin-binding-approvals.json" };
        await jsonStore(options).write({});
        await jsonStore({ filePath: "gateway-restart-intent.json" }).update((current) => current ?? {});
      `(filesystemWriteViolations(3, 5, 6)),
      "flags fs-safe store object aliases writing legacy paths": privateStoreCase`
        const jsonBindings = privateFileStore(stateDir).json("plugin-binding-approvals.json");
        const stores = {
          state: privateFileStore(stateDir),
          bindings: jsonBindings,
        };
        await stores.state.writeJson("thread-bindings.json", {});
        await stores.bindings.write({});
        stores.state = customStore;
        stores.bindings = privateFileStore(stateDir).json("gateway-restart-intent.json");
        await stores.state.writeJson("thread-bindings.json", {});
        await stores.bindings.update((current) => current ?? {});
      `(filesystemWriteViolations(8, 9, 13)),
      "allows read-only fs open calls and flags write modes": fsPromisesCase`
        await fs.open("sessions.json");
        await fs.open("sessions.json", "r");
        await fs.open("sessions.json", "w");
      `(filesystemWriteViolations(5)),
      "allows fs copy calls reading from legacy store paths": fsPromisesCase`
        await fs.copyFile("sessions.json", "state/openclaw.sqlite.import");
      `(),
      "flags only the exact retired trajectory events filename": sourceCase`
        import { root } from "../infra/fs-safe.js";
        const archive = await root(outputDir);
        await archive.create("run/events.jsonl.zst", bytes);
        await archive.create("run/events.jsonl", bytes);
        await archive.create("run\\\\events.jsonl", bytes);
        await archive.create("events.jsonl", bytes);
      `(filesystemWriteViolations(5, 6, 7)),
      "flags bracketed fs writes": sourceCase`
        import fs from "node:fs";
        await fs["writeFile"]("sessions.json", "{}\\n");
        require("node:fs")["writeFileSync"]("sessions.json", "{}\\n");
      `(filesystemWriteViolations(3, 4)),
      "flags dynamic fs import write aliases": sourceCase`
        const { writeFile } = await import("node:fs/promises");
        const { promises } = await import("node:fs");
        await writeFile("sessions.json", "{}\\n");
        await promises.appendFile("cron/runs/job.jsonl", "{}\\n");
      `(filesystemWriteViolations(4, 5)),
      "flags dynamic fs import promise callback writes": sourceCase`
        await import("node:fs/promises").then((fs) =>
          fs.writeFile("sessions.json", "{}\\n"),
        );
      `(filesystemWriteViolations(3)),
      "flags legacy paths written through regular-file helpers": sourceCase`
        import { appendRegularFile as appendSafe } from "openclaw/plugin-sdk/security-runtime";
        const filePath = "session.trajectory.jsonl";
        await appendSafe({ filePath, content: "{}\\n" });
      `(filesystemWriteViolations(4)),
      "flags forwarded top-level helper object binding literal defaults": fsCase`
        function writePath({ path = "sessions.json" } = {}) {
          return fs.writeFile(path, "{}\\n");
        }
        function persist() {
          return writePath({});
        }
        await persist();
      `(filesystemWriteViolations(7)),
      "flags wrapper options forwarded to filePath helper objects": sourceCase`
        import { appendRegularFile, replaceFileAtomic } from "../infra/fs-safe.js";
        function append(options: { filePath: string; content: string }) {
          return appendRegularFile(options);
        }
        function replace(options: { filePath: string; content: string }) {
          return replaceFileAtomic(options);
        }
        append({ filePath: "sessions.json", content: "{}\\n" });
        replace({ filePath: "plugin-state/state.sqlite", content: "" });
      `(filesystemWriteViolations(9, 10)),

      // Object-backed wrapper discovery and alias tracking.
      "keeps fs-safe store aliases copied into their own descendant": privateStoreCase`
        const stores = { state: privateFileStore(stateDir) };
        stores.child = { ...stores };
        await stores.child.state.writeJson("thread-bindings.json", {});
      `(filesystemWriteViolations(5)),
      "keeps wrapper aliases copied into their own descendant": fsCase`
        const writer = {
          save(filePath) {
            return fs.writeFile(filePath, "");
          },
        };
        writer.child = { nested: writer };
        await writer.child.nested.save("sessions.json");
      `(filesystemWriteViolations(9)),
      "expands wrapper spread arguments from tuple bindings": writeFileOptionsCase`
        const args = [{ filePath: "sessions.json" }] as const;
        persist(...args);
      `(filesystemWriteViolations(7)),
      "merges object facts across conditional wrapper arguments": writeFileOptionsCase`
        persist(ready ? { filePath: "sessions.json" } : { filePath: currentPath });
      `(filesystemWriteViolations(6)),
      "preserves filesystem writer aliases beyond the fact alternative cap": {
        source: [
          'import { writeFile } from "node:fs/promises";',
          'function invoke(callback, filePath) { return callback(filePath, "{}\\n"); }',
          `invoke(${Array.from(
            { length: 32 },
            (_, index) => `condition${index} ? safe${index} : `,
          ).join("")}writeFile, "sessions.json");`,
        ].join("\n"),
        filename: "src/runtime/truncated-filesystem-writer-fact.ts",
        expected: filesystemWriteViolations(3),
      },
      "flags legacy paths written through injected fs handles": sourceCase`
        const storePath = "sessions.json";
        const params: { deps: { fs: typeof import("node:fs") } } = { deps };
        await params.deps.fs.promises.writeFile(storePath, "{}\\n");
      `(filesystemWriteViolations(4)),
    }),
  )("%s", (_name, { source, filename, expected }) => {
    expect(violations(source, filename)).toEqual(expected);
  });

  it("keeps legacy PortGuardian filenames inside the native migration owner", () => {
    const source = 'let path = root.appendingPathComponent("port-guard.json")\n';
    const check = (file: string) =>
      collectDatabaseFirstNativeLegacyStoreViolations(
        source,
        `apps/macos/Sources/OpenClaw/${file}.swift`,
      );
    expect(check("PortGuardian")).toEqual([
      { kind: "legacy PortGuardian file reference", line: 1 },
    ]);
    expect(check("PortGuardianRecordStore")).toEqual([]);
  });
});
