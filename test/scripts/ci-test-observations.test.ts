import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { writeCiTestLaunchInputs } from "../../scripts/lib/ci-test-launch-inputs.mts";
import { createCiTestObservationCapture } from "../../scripts/lib/ci-test-observation-capture.mts";
import {
  collectTestObservations,
  compactTestObservations,
  decodeTestObservations,
  maxDependencyEdges,
} from "../../scripts/lib/ci-test-observations.mjs";

const context = {
  repository: "example/project",
  revision: "a".repeat(40),
  tree: "b".repeat(40),
  configDigest: "c".repeat(64),
  lockDigest: "d".repeat(64),
  environmentDigest: "e".repeat(64),
};
const file = { file: "src/example.test.ts", project: "unit", pool: "forks" };
function receipts(options: { skipped?: number; interrupted?: boolean; failed?: boolean } = {}) {
  const row = (kind: string, value: unknown) =>
    `[shard:unit] [vitest:${kind}] ${JSON.stringify(value)}`;
  return [
    row("inventory", {
      version: 1,
      dependencyRoot: "",
      invocation: "run-1",
      runtime: "bun",
      runtimeVersion: "1.4.4",
      platform: "linux",
      arch: "x64",
      files: [file],
    }),
    row("module", {
      ...file,
      observationFile: file.file,
      invocation: "run-1",
      state: options.failed ? "failed" : "passed",
      cases: {
        passed: 1,
        failed: Number(Boolean(options.failed)),
        skipped: options.skipped ?? 0,
        pending: 0,
      },
      diagnostic: { duration: 12 },
      error: "must not be copied",
    }),
    row("run", {
      invocation: "run-1",
      reason: options.interrupted ? "interrupted" : options.failed ? "failed" : "passed",
      files: 1,
      unhandledErrors: 0,
      elapsedMs: 100,
    }),
  ];
}
const dependencies = {
  version: 1,
  projects: { unit: { modules: ["src/example.ts"], files: { [file.file]: [0] } } },
};

describe("CI observation export", () => {
  it("freezes checkout and rename/deletion inputs without trusting the workflow SHA", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "ci-launch-inputs-"));
    const root = path.join(directory, "repo");
    mkdirSync(root);
    const git = (...args: string[]) => {
      const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim();
    };
    const commit = () => {
      git("add", ".");
      git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-qm",
        "fixture",
      );
    };
    try {
      git("init", "-q");
      writeFileSync(path.join(root, "before.ts"), "export const value = 1;");
      writeFileSync(path.join(root, "deleted.ts"), "export {};");
      commit();
      const base = git("rev-parse", "HEAD");
      renameSync(path.join(root, "before.ts"), path.join(root, "after\tname.ts"));
      rmSync(path.join(root, "deleted.ts"));
      commit();
      const options = {
        directory,
        repositoryRoot: root,
        runtime: "node",
        args: ["config.ts"],
        env: { CHECKOUT_BASE_SHA: base, GITHUB_SHA: "f".repeat(40) },
      };
      const read = () => JSON.parse(readFileSync(path.join(directory, "launch.json"), "utf8"));
      writeCiTestLaunchInputs(options);
      expect(read()).toMatchObject({
        source: {
          revision: git("rev-parse", "HEAD"),
          tree: git("rev-parse", "HEAD^{tree}"),
          clean: true,
        },
        comparison: {
          revision: base,
          changes: [
            { status: "R100", path: "after\tname.ts", previousPath: "before.ts" },
            { status: "D", path: "deleted.ts" },
          ],
        },
        fallbackReasons: ["no-prior-snapshot"],
      });
      writeFileSync(path.join(root, "untracked.ts"), "export {};");
      writeCiTestLaunchInputs(options);
      expect(read()).toMatchObject({
        source: { clean: false },
        fallbackReasons: ["no-prior-snapshot", "dirty-checkout"],
      });
      writeCiTestLaunchInputs({ ...options, env: {} });
      expect(read()).toMatchObject({
        comparison: null,
        fallbackReasons: expect.arrayContaining(["comparison-unavailable"]),
      });
      expect(readFileSync(path.join(directory, "launch.json"), "utf8")).not.toContain(directory);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    { failed: false, auditOnly: false },
    { failed: true, auditOnly: false },
    { failed: true, auditOnly: true },
  ])(
    "captures native outcomes without log contents (failed=$failed, audit=$auditOnly)",
    ({ failed, auditOnly }) => {
      const directory = mkdtempSync(path.join(tmpdir(), "ci-observation-capture-"));
      try {
        const cacheDirectory = path.join(directory, "vite");
        mkdirSync(cacheDirectory);
        writeFileSync(path.join(cacheDirectory, "dependencies.json"), JSON.stringify(dependencies));
        const configFile = path.join(directory, "vitest.config.ts");
        const includeFile = path.join(directory, "include.txt");
        const configuration = { pool: "forks", isolate: false };
        writeFileSync(configFile, "export default {};");
        writeFileSync(includeFile, file.file);
        writeCiTestLaunchInputs({
          directory,
          repositoryRoot: process.cwd(),
          runtime: "bun",
          args: [],
          env: {},
        });
        const launchHash = createHash("sha256")
          .update(readFileSync(path.join(directory, "launch.json")))
          .digest("hex");
        if (auditOnly) {
          expect(
            createCiTestObservationCapture({
              repositoryRoot: process.cwd(),
              cacheDirectory,
              configFiles: [path.join(directory, "companion.config.ts")],
              configuration,
              env: {
                OPENCLAW_VITEST_OBSERVATION_DIR: directory,
                OPENCLAW_VITEST_OBSERVATION_AUDIT_ONLY: "1",
                OPENCLAW_VITEST_OBSERVATION_AUDIT_CONFIG: path.relative(process.cwd(), configFile),
              },
            }),
          ).toBeUndefined();
        }
        const capture = createCiTestObservationCapture({
          repositoryRoot: process.cwd(),
          cacheDirectory,
          configFiles: [configFile],
          configuration,
          graphConfiguration: { files: [configFile], settings: configuration },
          env: {
            GITHUB_REPOSITORY: "example/project",
            GITHUB_RUN_ID: "100",
            GITHUB_RUN_ATTEMPT: "2",
            OPENCLAW_VITEST_OBSERVATION_DIR: directory,
            OPENCLAW_VITEST_INCLUDE_FILE: includeFile,
            OPENCLAW_VITEST_OBSERVATION_AUDIT_ONLY: auditOnly ? "1" : undefined,
            OPENCLAW_VITEST_OBSERVATION_AUDIT_CONFIG: auditOnly
              ? path.relative(process.cwd(), configFile)
              : undefined,
          },
        });
        expect(capture).toBeDefined();
        const [inventory, ...outcomes] = receipts({ failed });
        const first = /\[vitest:(\w+)\] (.*)/u.exec(inventory!)!;
        capture!.record(first[1]!, JSON.parse(first[2]!));
        const initial = JSON.parse(readFileSync(path.join(directory, "observations.json"), "utf8"));
        expect(initial.observations.invocations).toMatchObject([
          { complete: false, files: [{ outcome: "unknown", cases: null, dependencies: null }] },
        ]);
        expect(initial.preExecution.observations).toEqual(initial.observations);
        expect(initial.preExecution.launchInputs).toEqual({ sha256: launchHash });
        if (auditOnly) {
          expect(initial.preExecution.graphInputs).toBeNull();
          expect(initial.preExecution).not.toHaveProperty("decision");
        } else {
          expect(initial.preExecution.graphInputs).toMatchObject({
            version: 1,
            profile: "unit-fast",
          });
        }
        writeFileSync(configFile, "export default { changed: true };");
        writeFileSync(includeFile, "src/changed.test.ts");
        configuration.pool = "threads";
        writeFileSync(path.join(directory, "launch.json"), "changed after capture");
        for (const line of outcomes) {
          const match = /\[vitest:(\w+)\] (.*)/u.exec(line)!;
          capture!.record(match[1]!, JSON.parse(match[2]!));
        }
        const text = readFileSync(path.join(directory, "observations.json"), "utf8");
        expect(text).not.toContain("must not be copied");
        expect(text).not.toContain(directory);
        expect(text).not.toContain(process.cwd());
        expect(JSON.parse(text).preExecution).toEqual(initial.preExecution);
        expect(JSON.parse(text).observations.context).toEqual(initial.observations.context);
        expect(JSON.parse(text)).toMatchObject({
          source: { runId: "100", runAttempt: "2" },
          observations: {
            context: {
              repository: "example/project",
              revision: expect.stringMatching(/^[a-f0-9]{40}$/u),
            },
            invocations: [
              {
                complete: true,
                files: [
                  {
                    outcome: failed ? "failed" : "passed",
                    dependencies: auditOnly ? null : ["src/example.test.ts", "src/example.ts"],
                  },
                ],
              },
            ],
          },
        });
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it("separates membership from graph inputs without hiding semantic changes", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "ci-graph-inputs-"));
    try {
      const configFile = path.join(directory, "vitest.config.ts");
      const setupFile = path.join(directory, "setup.ts");
      const includeFile = path.join(directory, "include.txt");
      writeFileSync(configFile, "export default {};");
      writeFileSync(setupFile, "export {};");
      const settings = { pool: "threads", alias: { find: /^example$/u, replacement: "./a.ts" } };
      const capture = (name: string, graphSettings: unknown = settings, env = {}) => {
        const selected = `src/${name}.test.ts`;
        writeFileSync(includeFile, selected);
        const observer = createCiTestObservationCapture({
          repositoryRoot: process.cwd(),
          cacheDirectory: directory,
          configFiles: [configFile],
          configuration: { ...settings, include: [selected] },
          graphConfiguration: { files: [configFile, setupFile], settings: graphSettings },
          env: {
            OPENCLAW_VITEST_OBSERVATION_DIR: directory,
            OPENCLAW_VITEST_INCLUDE_FILE: includeFile,
            OPENCLAW_VITEST_POST_SHARD_INCLUDE_FILE: includeFile,
            ...env,
          },
        })!;
        observer.record("inventory", {
          version: 1,
          dependencyRoot: "",
          invocation: name,
          runtime: "node",
          runtimeVersion: process.version,
          platform: process.platform,
          arch: process.arch,
          files: [{ ...file, file: selected }],
        });
        return JSON.parse(readFileSync(path.join(directory, "observations.json"), "utf8"));
      };
      const first = capture("first");
      const second = capture("second");
      expect(second.observations.context.configDigest).not.toBe(
        first.observations.context.configDigest,
      );
      expect(second.observations.context.environmentDigest).not.toBe(
        first.observations.context.environmentDigest,
      );
      expect(second.preExecution.graphInputs).toEqual(first.preExecution.graphInputs);
      for (const changed of [
        capture("first", { ...settings, pool: "forks" }),
        capture("first", { ...settings, alias: { ...settings.alias, find: /^different$/u } }),
        capture("first", settings, { OPENCLAW_TEST_WORKERS: "2" }),
      ]) {
        expect(changed.preExecution.graphInputs).not.toEqual(first.preExecution.graphInputs);
      }
      writeFileSync(setupFile, "export const changed = true;");
      expect(capture("first").preExecution.graphInputs).not.toEqual(first.preExecution.graphInputs);
      writeFileSync(setupFile, "export {};");
      writeFileSync(configFile, "export default { changed: true };");
      expect(capture("first").preExecution.graphInputs).not.toEqual(first.preExecution.graphInputs);
      for (const invalid of [{ resolver: () => "unknown" }, new Map(), { timeout: Infinity }]) {
        const unsupported = capture("first", invalid);
        expect(unsupported.preExecution.graphInputs).toBeNull();
        expect(unsupported.observations.invocations[0].files[0].outcome).toBe("unknown");
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("keeps interrupted observations incomplete when native dependencies are missing", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "ci-observation-capture-"));
    try {
      const capture = createCiTestObservationCapture({
        repositoryRoot: process.cwd(),
        cacheDirectory: directory,
        configFiles: [],
        configuration: {},
        env: { OPENCLAW_VITEST_OBSERVATION_DIR: directory },
      });
      const events = receipts({ interrupted: true }).map((line) => {
        const match = /\[vitest:(\w+)\] (.*)/u.exec(line)!;
        return { kind: match[1]!, value: JSON.parse(match[2]!) };
      });
      events.forEach(({ kind, value }) => capture!.record(kind, value));
      const snapshot = readFileSync(path.join(directory, "observations.json"), "utf8");
      expect(JSON.parse(snapshot)).toMatchObject({
        observations: {
          invocations: [
            {
              complete: false,
              files: [{ complete: false, outcome: "unknown", dependencies: null }],
            },
          ],
        },
      });
      const unavailable = createCiTestObservationCapture({
        repositoryRoot: path.join(directory, "missing"),
        cacheDirectory: directory,
        configFiles: [],
        configuration: {},
        env: { OPENCLAW_VITEST_OBSERVATION_DIR: directory },
      });
      expect(() => unavailable!.record(events[0]!.kind, events[0]!.value)).not.toThrow();
      expect(readFileSync(path.join(directory, "observations.json"), "utf8")).toBe(snapshot);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    { fileCount: 789, moduleCount: 2235, prefix: "", compact: true },
    {
      fileCount: 2440,
      moduleCount: 700,
      prefix: `${"a".repeat(120)}/${"b".repeat(120)}/`,
      compact: true,
    },
    { fileCount: 328, moduleCount: 16509, prefix: "", compact: true, projected: true },
    {
      fileCount: 500,
      moduleCount: 16509,
      prefix: "",
      compact: true,
      projected: true,
      longDependencies: true,
    },
    {
      fileCount: 600,
      moduleCount: 16509,
      prefix: "",
      compact: true,
      projected: true,
      preserveNative: true,
      projectedFiles: 508,
    },
    {
      fileCount: 600,
      moduleCount: 16509,
      prefix: "",
      compact: false,
      projected: true,
      preserveNative: true,
      singleProjected: true,
    },
    {
      fileCount: 201,
      moduleCount: 16509,
      prefix: "a/",
      compact: true,
      projected: true,
      preserveNative: true,
      distinctNative: true,
    },
  ])(
    "bounds large dependency exports ($fileCount files, compact=$compact)",
    ({
      fileCount,
      moduleCount,
      prefix,
      compact,
      projected,
      longDependencies,
      preserveNative,
      singleProjected,
      distinctNative,
      projectedFiles,
    }) => {
      const directory = mkdtempSync(path.join(tmpdir(), "ci-observation-capture-"));
      try {
        const files = Array.from({ length: fileCount }, (_, index) => ({
          ...file,
          file: `src/${prefix}example-${index}.test.ts`,
        }));
        const modules = Array.from(
          { length: moduleCount },
          (_, index) => `src/shared/${"a".repeat(longDependencies ? 64 : 8)}/module-${index}.ts`,
        );
        writeFileSync(
          path.join(directory, "dependencies.json"),
          JSON.stringify({
            version: 1,
            projects: {
              unit: {
                modules: projected
                  ? [
                      ".artifacts/vitest-workers/run-current/dist/worker.js",
                      "src/native.ts",
                      ...files.map((_, index) => `src/z/native-${index}.ts`),
                    ]
                  : modules,
                files: {
                  ...Object.fromEntries(
                    files
                      .slice(0, -1)
                      .map((row, index) => [
                        row.file,
                        singleProjected && index > 0
                          ? [1]
                          : distinctNative
                            ? [0, index + 2]
                            : projected
                              ? [0]
                              : modules.map((_, i) => i),
                      ]),
                  ),
                  ...(preserveNative ? { [files.at(-1)!.file]: [1] } : {}),
                },
              },
            },
          }),
        );
        const capture = createCiTestObservationCapture({
          repositoryRoot: process.cwd(),
          cacheDirectory: directory,
          configFiles: [],
          configuration: {},
          env: { OPENCLAW_VITEST_OBSERVATION_DIR: directory },
        })!;
        const events = receipts().map((line) => {
          const match = /\[vitest:(\w+)\] (.*)/u.exec(line)!;
          return { kind: match[1]!, value: JSON.parse(match[2]!) };
        });
        capture.record("inventory", { ...events[0]!.value, files });
        const target = path.join(directory, "observations.json");
        const initial = JSON.parse(readFileSync(target, "utf8"));
        for (const [index, row] of files.entries()) {
          capture.record("module", {
            ...events[1]!.value,
            ...row,
            observationFile: row.file,
            state: index === 1 ? "failed" : "passed",
            cases: {
              passed: 1,
              failed: Number(index === 1),
              skipped: Number(index === 2),
              pending: 0,
            },
          });
        }
        capture.record(
          "run",
          { ...events[2]!.value, reason: "failed", files: files.length },
          projected
            ? {
                inputs: modules,
                outputs: [".artifacts/vitest-workers/run-current/dist/worker.js"],
              }
            : undefined,
        );
        const text = readFileSync(target, "utf8");
        const result = JSON.parse(text);
        expect(Buffer.byteLength(text)).toBeLessThanOrEqual(8 * 1024 * 1024);
        expect(result.preExecution).toEqual(initial.preExecution);
        expect(result.observations.version).toBe(compact ? 2 : 1);
        const decoded = decodeTestObservations(result.observations);
        if (compact && !longDependencies) {
          expect(Buffer.byteLength(JSON.stringify(decoded))).toBeGreaterThan(8 * 1024 * 1024);
        }
        if (longDependencies) {
          expect((fileCount - 1) * moduleCount * modules[0]!.length).toBeGreaterThan(
            512 * 1024 * 1024,
          );
        }
        const invocation = decoded.invocations[0]!;
        expect(invocation.elapsedMs).toBe(100);
        expect(invocation.files.map((row: { outcome: string }) => row.outcome)).toEqual(
          files.map((_, index) => (index === 1 ? "failed" : index === 2 ? "unknown" : "passed")),
        );
        for (const [index, row] of invocation.files.slice(0, -1).entries()) {
          if (row.dependencies === null) {
            expect(row).not.toHaveProperty("dependencySource");
          }
          if (singleProjected && index > 0) {
            expect(row.dependencies).toEqual([row.file, "src/native.ts"]);
          } else if (projectedFiles === undefined || index < projectedFiles) {
            expect(row.dependencies).toEqual(
              projected
                ? [
                    ...[row.file, ...(distinctNative ? [`src/z/native-${index}.ts`] : [])].toSorted(
                      (a, b) => a.localeCompare(b),
                    ),
                    ...modules.toSorted((a, b) => a.localeCompare(b)),
                  ]
                : [row.file, ...modules].toSorted((a, b) => a.localeCompare(b)),
            );
            expect(row.dependencyReason).toBeUndefined();
          } else {
            expect(row.dependencies).toBeNull();
            expect(row.dependencyReason).toBe("export-limit");
          }
        }
        if (projectedFiles !== undefined) {
          expect(
            invocation.files
              .slice(0, -1)
              .filter((row: { dependencies: string[] | null }) => row.dependencies !== null),
          ).toHaveLength(projectedFiles);
          expect(
            invocation.files.reduce(
              (total: number, row: { dependencies: string[] | null }) =>
                total + (row.dependencies?.length ?? 0),
              0,
            ),
          ).toBeLessThanOrEqual(maxDependencyEdges);
        }
        if (preserveNative) {
          expect(invocation.files.at(-1)?.dependencies).toEqual([
            files.at(-1)!.file,
            "src/native.ts",
          ]);
          expect(invocation.files.at(-1)?.dependencyReason).toBeUndefined();
        } else {
          expect(invocation.files.at(-1)?.dependencies).toBeNull();
          expect(invocation.files.at(-1)?.dependencyReason).toBe("file-unavailable");
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it.each([
    { native: false, extraBytes: 1 },
    { native: false, extraBytes: 1000 },
    { native: true, extraBytes: 1 },
  ])("drops optional reasons before evidence at the byte limit (%j)", ({ native, extraBytes }) => {
    const directory = mkdtempSync(path.join(tmpdir(), "ci-observation-capture-"));
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      const files = Array.from({ length: 100 }, (_, index) => ({
        ...file,
        file: `src/example-${index}.test.ts`,
      }));
      const events = receipts().map((line) => {
        const match = /\[vitest:(\w+)\] (.*)/u.exec(line)!;
        return { kind: match[1]!, value: JSON.parse(match[2]!) };
      });
      if (native) {
        writeFileSync(
          path.join(directory, "dependencies.json"),
          JSON.stringify({
            version: 1,
            projects: {
              unit: {
                modules: files.map((_, index) => `src/dependency-${index}.ts`),
                files: Object.fromEntries(
                  files.slice(0, -1).map((row, index) => [row.file, [index]]),
                ),
              },
            },
          }),
        );
      }
      const record = (job?: string) => {
        const capture = createCiTestObservationCapture({
          repositoryRoot: process.cwd(),
          cacheDirectory: directory,
          configFiles: [],
          configuration: {},
          env: { OPENCLAW_VITEST_OBSERVATION_DIR: directory, GITHUB_JOB: job },
        })!;
        capture.record("inventory", { ...events[0]!.value, files });
        const target = path.join(directory, "observations.json");
        const initial = JSON.parse(readFileSync(target, "utf8"));
        for (const row of files) {
          capture.record("module", { ...events[1]!.value, ...row, observationFile: row.file });
        }
        capture.record("run", { ...events[2]!.value, files: files.length });
        const text = readFileSync(target, "utf8");
        return { initial, text, result: JSON.parse(text) };
      };
      const baseline = record();
      const padding = 8 * 1024 * 1024 - Buffer.byteLength(baseline.text) + 2 + extraBytes;
      const { initial, text, result } = record("x".repeat(padding));
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(8 * 1024 * 1024);
      expect(result.preExecution).toEqual(initial.preExecution);
      const decoded = decodeTestObservations(result.observations);
      expect(decoded.invocations[0]!.files).toHaveLength(files.length);
      for (const [index, row] of decoded.invocations[0]!.files.entries()) {
        expect(row).toMatchObject({ complete: true, outcome: "passed" });
        expect(row.dependencies).toEqual(
          baseline.result.observations.invocations[0].files[index].dependencies,
        );
        expect(row.dependencyReason).toBeUndefined();
      }
    } finally {
      clock.mockRestore();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects malformed compact graphs without erasing unknown dependencies", () => {
    const original = collectTestObservations(receipts().join("\n"), context, dependencies);
    const compact = compactTestObservations(original);
    expect(decodeTestObservations(compact)).toEqual(original);
    expect(decodeTestObservations(original)).toBe(original);
    expect(
      decodeTestObservations(
        compactTestObservations(collectTestObservations(receipts().join("\n"), context)),
      ).invocations[0]?.files[0]?.dependencies,
    ).toBeNull();
    for (const invalid of [-1, 0.5, compact.dependencyPaths.length, "0", null]) {
      const changed = structuredClone(compact);
      Object.assign(changed.invocations[0]!.files[0]!, { dependencies: [invalid] });
      expect(() => decodeTestObservations(changed)).toThrow("Invalid dependency path index");
    }
    compact.dependencyPaths[0] = "../outside.ts";
    expect(() => decodeTestObservations(compact)).toThrow("Invalid dependency path table");
  });

  it("decodes shared dependency sets without accepting malformed references or prefixes", () => {
    const original = collectTestObservations(receipts().join("\n"), context, dependencies);
    const row = original.invocations[0]!.files[0]!;
    const dependencyCount = 100;
    const fileCount = 20;
    row.dependencies = Array.from(
      { length: dependencyCount },
      (_, index) => `src/${index}.ts`,
    ).toReversed();
    original.invocations[0]!.files = Array.from({ length: fileCount }, () => ({ ...row }));
    const stringify = vi.spyOn(JSON, "stringify");
    let compact;
    let listSerializations;
    try {
      compact = compactTestObservations(original);
      listSerializations = stringify.mock.calls.filter(
        ([value]) => Array.isArray(value) && value.every(Number.isSafeInteger),
      ).length;
    } finally {
      stringify.mockRestore();
    }
    expect(listSerializations).toBe(fileCount);
    expect(compact).toHaveProperty("dependencySets");
    for (const entry of compact.invocations[0]!.files) {
      expect(entry.dependencies).toBeNull();
    }
    const integer = vi.spyOn(Number, "isSafeInteger");
    let decoded;
    let integerChecks;
    try {
      decoded = decodeTestObservations(compact);
      integerChecks = integer.mock.calls.length;
    } finally {
      integer.mockRestore();
    }
    expect(integerChecks).toBeLessThanOrEqual(dependencyCount + 2 + fileCount);
    expect(decoded).toEqual(original);
    for (const dependencySet of [-1, 0.5, 1, "0"]) {
      const malformed = structuredClone(compact);
      Object.assign(malformed.invocations[0]!.files[0]!, { dependencySet });
      expect(() => decodeTestObservations(malformed)).toThrow("Invalid dependency set reference");
    }
    const sparseSet = [0, 0];
    sparseSet.length = 3;
    for (const encoded of [sparseSet, [1, 0], [0, 1], [0, 0, -1], [0, 0, 100], [0, 0, "0"]]) {
      expect(() => decodeTestObservations({ ...compact, dependencySets: [encoded] })).toThrow(
        "Invalid dependency set",
      );
    }
    expect(() =>
      decodeTestObservations({
        ...compact,
        dependencySets: [...compact.dependencySets, [0, 0, compact.dependencyPaths.length]],
      }),
    ).toThrow("Invalid dependency set");
    expect(() =>
      decodeTestObservations({
        ...compact,
        invocations: [
          { ...compact.invocations[0], files: Array(83887).fill(compact.invocations[0]!.files[0]) },
        ],
      }),
    ).toThrow("Dependency expansion exceeds limit");
  });

  it.each([
    { paths: 17, existing: "none", shared: false },
    { paths: 18, existing: "none", shared: false },
    { paths: 19, existing: "none", shared: true },
    { paths: 17, existing: "sets", shared: true },
    { paths: 17, existing: "reference", shared: true },
  ])(
    "keeps exact format choice for $paths paths and $existing metadata",
    ({ paths, existing, shared }) => {
      const original = collectTestObservations(receipts().join("\n"), context, dependencies);
      Object.assign(original.context, { annotation: 'escaped "quotes", \\ and Unicode 🌟' });
      const invocation = original.invocations[0]!;
      const row = invocation.files[0]!;
      row.dependencies = Array.from({ length: paths }, (_, index) => `src/${index}.ts`);
      if (existing === "sets") {
        Object.assign(original, { dependencySets: [] });
      }
      if (existing === "reference") {
        Object.assign(row, { dependencySet: 0 });
      }
      invocation.files = Array.from({ length: 3 }, () => ({ ...row }));
      const compact = compactTestObservations(original);
      expect(Object.hasOwn(compact, "dependencySets")).toBe(shared);
      for (const encodedFile of compact.invocations[0]!.files) {
        if (shared) {
          expect(encodedFile).toMatchObject({ dependencies: null, dependencySet: 0 });
        } else {
          expect(encodedFile.dependencies).toHaveLength(paths);
        }
      }
      if (existing === "none") {
        expect(decodeTestObservations(compact)).toEqual(original);
      }
    },
  );

  it("reports encoding sort work without counting unexecuted collection work", () => {
    const result = spawnSync(
      process.execPath,
      ["scripts/perf/ci-observation-collection-measure.mjs", "--scenario", "small", "--counts"],
      { encoding: "utf8", timeout: 10_000 },
    );
    expect(result.status, result.stderr).toBe(0);
    const measured = JSON.parse(result.stdout);
    expect(measured.samples).toHaveLength(1);
    expect(measured.samples[0]).not.toHaveProperty("sorts");
    expect(measured.samples[0]).not.toHaveProperty("collectionMs");
    expect(measured.samples[0]).not.toHaveProperty("collectionAndEncodingMs");
    expect(measured.samples[0].encoding.documentSerializations).toBe(1);
    expect(measured.samples[0].encoding.sorts).toBe(1);
    expect(measured.samples[0].encoding.sortComparisons).toBeGreaterThan(0);
  });

  it("rejects an empty benchmark input path before selecting a workload", () => {
    const result = spawnSync(
      process.execPath,
      ["scripts/perf/ci-observation-collection-measure.mjs", "--input="],
      { encoding: "utf8", timeout: 10_000 },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Input path must not be empty");
    expect(result.stdout).toBe("");
  });

  it("normalizes captured dependency sets independently of the selected encoder", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "ci-captured-observation-measure-"));
    try {
      const input = path.join(directory, "observations.json");
      const collector = path.join(directory, "collector.mjs");
      writeFileSync(
        input,
        JSON.stringify({
          observations: {
            version: 2,
            context,
            dependencyPaths: ["src/a.ts"],
            dependencySets: [[0, 0, 0]],
            invocations: [{ files: [{ dependencies: null, dependencySet: 0 }] }],
          },
        }),
      );
      writeFileSync(
        collector,
        `import assert from "node:assert/strict";
export function decodeTestObservations() { throw new Error("Selected decoder must not run"); }
export function compactTestObservations(observations) {
  assert.deepEqual(observations.invocations[0].files[0].dependencies, ["src/a.ts"]);
  return observations;
}
`,
      );
      const result = spawnSync(
        process.execPath,
        [
          "scripts/perf/ci-observation-collection-measure.mjs",
          "--input",
          input,
          "--collector",
          collector,
        ],
        { encoding: "utf8", timeout: 10_000 },
      );
      expect(result.status, result.stderr).toBe(0);
      const measured = JSON.parse(result.stdout);
      expect(measured.samples).toHaveLength(2);
      expect(measured.samples.every((sample: { edges: number }) => sample.edges === 1)).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("measures an empty captured inventory through the benchmark CLI", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "ci-empty-observation-measure-"));
    try {
      const input = path.join(directory, "observations.json");
      writeFileSync(
        input,
        JSON.stringify({ version: 2, context, dependencyPaths: [], invocations: [] }),
      );
      const result = spawnSync(
        process.execPath,
        ["scripts/perf/ci-observation-collection-measure.mjs", "--input", input],
        { encoding: "utf8", timeout: 10_000 },
      );
      expect(result.status, result.stderr).toBe(0);
      const measured = JSON.parse(result.stdout);
      expect(measured.samples).toHaveLength(2);
      expect(measured.samples.every((sample: { edges: number }) => sample.edges === 0)).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("preserves the incomplete snapshot when terminal receipts cannot be exported", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "ci-observation-capture-"));
    try {
      const capture = createCiTestObservationCapture({
        repositoryRoot: process.cwd(),
        cacheDirectory: directory,
        configFiles: [],
        configuration: {},
        env: { OPENCLAW_VITEST_OBSERVATION_DIR: directory },
      })!;
      const events = receipts().map((line) => {
        const match = /\[vitest:(\w+)\] (.*)/u.exec(line)!;
        return { kind: match[1]!, value: JSON.parse(match[2]!) };
      });
      capture.record(events[0]!.kind, events[0]!.value);
      const target = path.join(directory, "observations.json");
      const initial = readFileSync(target, "utf8");
      capture.record(events[1]!.kind, events[1]!.value);
      capture.record(events[1]!.kind, events[1]!.value);
      expect(() => capture.record(events[2]!.kind, events[2]!.value)).not.toThrow();
      expect(readFileSync(target, "utf8")).toBe(initial);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("exports through the operator command", () => {
    const root = mkdtempSync(path.join(tmpdir(), "ci-observations-"));
    try {
      writeFileSync(path.join(root, "run.log"), receipts().join("\n"));
      writeFileSync(path.join(root, "context.json"), JSON.stringify(context));
      const result = spawnSync(
        process.execPath,
        [
          "scripts/ci-test-observations.mjs",
          "--log",
          path.join(root, "run.log"),
          "--context",
          path.join(root, "context.json"),
          "--output",
          path.join(root, "observations.json"),
        ],
        { encoding: "utf8" },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(readFileSync(path.join(root, "observations.json"), "utf8"))).toMatchObject({
        context,
        invocations: [{ complete: true }],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("joins native outcomes and dependency identity without copying log contents", () => {
    const lines = receipts({ failed: true });
    lines.push(`[shard-failure:unit:tail] ${lines[1]}`);
    const report = collectTestObservations(lines.join("\n"), context, dependencies);
    expect(report.invocations[0]).toMatchObject({
      runtime: "bun",
      complete: true,
      elapsedMs: 100,
      files: [
        { ...file, complete: true, outcome: "failed", dependencies: [file.file, "src/example.ts"] },
      ],
    });
    expect(JSON.stringify(report)).not.toContain("must not be copied");
  });

  it.each(
    [receipts({ skipped: 1 }), receipts({ interrupted: true }), receipts().slice(0, 2)].map(
      (lines) => ({ lines }),
    ),
  )("does not turn filtered or incomplete execution into a negative label", ({ lines }) => {
    const report = collectTestObservations(lines.join("\n"), context, dependencies);
    expect(report.invocations[0]?.complete).toBe(false);
    expect(report.invocations[0]?.files[0]).toMatchObject({ complete: false, outcome: "unknown" });
  });

  it.each([1, 2])("joins setup dependencies and rejects ambiguous bindings in v%i", (version) => {
    const entry = (deps: number[]) => (version === 1 ? deps : { at: 1, deps });
    const graph = {
      version,
      projects: {
        unit: {
          modules: ["src/example.ts", "test/setup.ts"],
          files: { [file.file]: entry([0]) },
          globalSetup: entry([1]),
        },
      },
    };
    const log = receipts().join("\n");
    expect(
      collectTestObservations(log, context, graph).invocations[0]?.files[0]?.dependencies,
    ).toEqual([file.file, "src/example.ts", "test/setup.ts"]);
    const mixed = log + "\n" + log.replaceAll("run-1", "run-2").replaceAll('"bun"', '"node"');
    expect(
      collectTestObservations(mixed, context, graph).invocations.every(
        (run) =>
          run.files[0]?.dependencies === null &&
          run.files[0]?.dependencyReason === "ambiguous-runtime",
      ),
    ).toBe(true);
    graph.projects.unit.globalSetup = entry([99]);
    expect(
      collectTestObservations(log, context, graph).invocations[0]?.files[0]?.dependencies,
    ).toBeNull();
  });

  it("rebases native UI-root dependency paths onto the repository", () => {
    const log = receipts()
      .join("\n")
      .replaceAll(file.file, `ui/${file.file}`)
      .replace('"dependencyRoot":""', '"dependencyRoot":"ui"');
    const observation = collectTestObservations(log, context, dependencies).invocations[0]
      ?.files[0];
    expect(observation).toMatchObject({
      file: `ui/${file.file}`,
      dependencies: [`ui/${file.file}`, "ui/src/example.ts"],
      dependencySource: "vitest-module-graph",
    });
  });

  it.each([
    { record: undefined, reason: "record-unavailable" },
    { record: { version: 1, projects: {} }, reason: "project-unavailable" },
    { record: { version: 1, projects: [] }, reason: "invalid-record" },
    {
      record: { version: 1, projects: { unit: { modules: [], files: {} } } },
      reason: "file-unavailable",
    },
    {
      record: {
        version: 1,
        projects: { unit: { modules: [], files: { [file.file]: [99] } } },
      },
      reason: "invalid-record",
    },
    {
      record: {
        version: 2,
        projects: {
          unit: {
            modules: ["src/example.ts"],
            files: { [file.file]: { at: 1, deps: [0] } },
            globalSetup: {},
          },
        },
      },
      reason: "invalid-record",
    },
  ])("explains unavailable dependency evidence ($reason)", ({ record, reason }) => {
    const report = collectTestObservations(receipts().join("\n"), context, record);
    expect(report.invocations[0]?.files[0]).toMatchObject({
      complete: true,
      outcome: "passed",
      dependencies: null,
      dependencyReason: reason,
    });
    expect(report.invocations[0]?.files[0]).not.toHaveProperty("dependencySource");
  });

  it.each(["run-fresh", "run-cache-0"])(
    "keeps compiled %s dependency graphs unknown without losing outcomes",
    (generation) => {
      const graph = structuredClone(dependencies);
      graph.projects.unit.modules.push(
        `.artifacts/vitest-workers/${generation}/dist/infra/runtime-process-entrypoints.js`,
        "src/é.ts",
      );
      graph.projects.unit.files[file.file] = [0, 1, 2];
      const report = collectTestObservations(receipts().join("\n"), context, graph);
      expect(report.invocations[0]?.files[0]).toMatchObject({
        complete: true,
        outcome: "passed",
        dependencies: null,
        dependencyReason: "compiled-worker",
      });
      const projection = {
        inputs: [
          "src/worker.ts",
          "src/worker.sql",
          "src/optional-locale.json",
          "src/e\u0301.ts",
          "src/example.ts",
          "src/worker.ts",
        ],
        outputs: [graph.projects.unit.modules[1]],
      };
      const projected = collectTestObservations(receipts().join("\n"), context, graph, projection);
      expect(projected.invocations[0]?.files[0]).toMatchObject({
        complete: true,
        outcome: "passed",
        dependencies: [
          ...[file.file, "src/é.ts"].toSorted((a, b) => a.localeCompare(b)),
          ...new Set(projection.inputs.toSorted((a, b) => a.localeCompare(b))),
        ],
        dependencyReason: undefined,
        dependencySource: "vitest-with-compiler-build-inputs",
      });
      expect(decodeTestObservations(compactTestObservations(projected))).toEqual(projected);
      for (const invalid of [
        { ...projection, outputs: [".artifacts/vitest-workers/run-other/dist/worker.js"] },
        { ...projection, inputs: ["../outside.ts"] },
        { ...projection, inputs: [] },
      ]) {
        expect(
          collectTestObservations(receipts().join("\n"), context, graph, invalid).invocations[0]
            ?.files[0]?.dependencyReason,
        ).toBe("compiled-worker");
      }
      graph.projects.unit.modules[1] = "src/vitest-workers/worker.ts";
      expect(
        collectTestObservations(receipts().join("\n"), context, graph).invocations[0]?.files[0]
          ?.dependencies,
      ).toContain("src/vitest-workers/worker.ts");
    },
  );

  it("rejects duplicate outcomes and unsafe identities", () => {
    const lines = receipts();
    expect(() =>
      collectTestObservations([lines[0], lines[1], lines[1], lines[2]].join("\n"), context),
    ).toThrow("Duplicate outcome");
    expect(() =>
      collectTestObservations(lines.join("\n"), { ...context, tree: "unknown" }),
    ).toThrow("Invalid tree");
    expect(() =>
      collectTestObservations(
        lines.join("\n").replaceAll(file.file, "../private.test.ts"),
        context,
      ),
    ).toThrow("Invalid observation");
  });
});
