import { execFileSync, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildReleasePreparationManifest,
  createReleasePrepareSteps,
  parseReleasePrepareArgs,
  readWorktreeState,
  runReleasePrepareSteps,
} from "../../scripts/release-prepare.ts";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const testNodeExecPath = resolveTestNodeExecPath();
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function prepareSteps(overrides: Partial<Parameters<typeof createReleasePrepareSteps>[0]> = {}) {
  return createReleasePrepareSteps({
    jobs: 4,
    mode: "shadow",
    rootDir: "/repo",
    version: "2026.7.2",
    ...overrides,
  });
}

describe("release preparation", () => {
  it("rejects ambiguous mode flags", () => {
    for (const [args, error] of [
      ["--check --check --unknown", "Use only one mode flag; received --check and --check."],
    ] as const) {
      expect(() => parseReleasePrepareArgs(args.split(" "))).toThrow(error);
    }
    expect(parseReleasePrepareArgs(["--jobs", "2", "--", "--jobs", "0x4"])).toMatchObject({
      jobs: 4,
      mode: "shadow",
    });
  });
  it("rejects alpha preparation before constructing write steps", () => {
    expect(() => prepareSteps({ version: "2026.9.24-alpha.1", mode: "write", jobs: 2 })).toThrow(
      "Alpha releases are retired;",
    );
  });

  it("builds the write cutover from atomic versioning and scoped preflight", () => {
    const version = "2026.7.2-beta.1";
    const steps = prepareSteps({ jobs: 6, mode: "write", version });

    expect(steps.map(({ args }) => args)).toEqual([
      `--import tsx scripts/release-version.ts --root /repo --version ${version} --write`.split(
        " ",
      ),
      "scripts/release-preflight.mjs --fix --scope version --jobs 6".split(" "),
    ]);
  });

  it("checks the assembled destination against its exact pre-batch tip", async () => {
    const rootDir = tempDirs.make("release-destination-");
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: rootDir, encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "user.name", "Release Test");
    git("config", "user.email", "test@example.invalid");
    writeFileSync(path.join(rootDir, "package.json"), '{"version":"2026.7.2"}');
    git("add", ".");
    git("commit", "-qm", "baseline");
    const base = git("rev-parse", "HEAD");
    const file = path.join(rootDir, "carry.ts");
    writeFileSync(file, "export const carry = 1;");
    const args = parseReleasePrepareArgs([
      "--version",
      "2026.7.2",
      "--root",
      rootDir,
      "--check",
      "--source-base",
      base,
    ]);
    git("add", ".");
    git("commit", "-qm", "carry");
    const head = git("rev-parse", "HEAD");
    const state = await readWorktreeState(rootDir);
    expect(() => createReleasePrepareSteps(args, { head, status: " M carry.ts" })).toThrow(/clean/);
    const steps = createReleasePrepareSteps(args, state);
    expect(steps.at(-1)?.args).toEqual([
      "scripts/check-changed.mjs",
      "--base",
      base,
      "--head",
      head,
    ]);
    const results = runReleasePrepareSteps({
      cwd: rootDir,
      mode: args.mode,
      steps,
      runStep: (step) => (step.id === "destination-source" ? 1 : 0),
    });
    expect(
      buildReleasePreparationManifest({
        before: state,
        after: state,
        mode: args.mode,
        version: "2026.7.2",
        steps: results,
      }).status,
    ).toBe("failed");
    expect(() => createReleasePrepareSteps({ ...args, sourceBase: head }, state)).toThrow(
      /ancestor/,
    );
    expect(() => createReleasePrepareSteps({ ...args, mode: "write" })).toThrow(/--check/);
  });

  it("stops after a failed prerequisite and records the blocked step", () => {
    const results = runReleasePrepareSteps({
      cwd: "/repo",
      mode: "check",
      runStep: () => 1,
      steps: prepareSteps({ mode: "check" }),
    });

    expect(results.map((result) => result.status)).toEqual(["failed", "skipped"]);
  });

  it("streams large JSON-mode child output to stderr without buffering", () => {
    const childScript = [
      'const output = "child stdout begin\\n" + "x".repeat(2 * 1024 * 1024) + "\\nchild stdout end\\n";',
      "process.stdout.write(output, () => {",
      '  process.stderr.write("child stderr sentinel\\n", () => process.exit(23));',
      "});",
    ].join("");
    const harness = `
      import { runReleasePrepareStep } from ${JSON.stringify(new URL("../../scripts/release-prepare.ts", import.meta.url).href)};
      const status = runReleasePrepareStep(
        { args: ["-e", ${JSON.stringify(childScript)}], command: process.execPath, id: "release-version", name: "JSON child" },
        process.cwd(),
        { json: true },
      );
      process.exitCode = status;
    `;
    const result = spawnSync(
      testNodeExecPath,
      ["--import", "tsx", "--input-type=module", "-e", harness],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    expect(result.error).toBeUndefined();
    expect(result).toMatchObject({ status: 23, stdout: "" });
    for (const text of ["child stdout begin", "child stdout end", "child stderr sentinel"]) {
      expect(result.stderr).toContain(text);
    }
    expect(Buffer.byteLength(result.stderr)).toBeGreaterThan(2 * 1024 * 1024);
  });
  it("binds the shadow plan to complete generated diffs beyond the former capture limit", async () => {
    const rootDir = tempDirs.make("openclaw-release-prepare-");
    const git = (args: string[]) => execFileSync("git", args, { cwd: rootDir });
    git(["init", "-q"]);
    git(["config", "user.email", "release-test@openclaw.invalid"]);
    git(["config", "user.name", "OpenClaw Release Test"]);
    writeFileSync(path.join(rootDir, "package.json"), '{"version":"2026.7.2"}\n');
    writeFileSync(path.join(rootDir, "generated.txt"), `${"a".repeat(33 * 1024 * 1024)}\n`);
    git(["add", "."]);
    git(["commit", "-q", "-m", "test fixture"]);
    const generated = "b".repeat(33 * 1024 * 1024);
    writeFileSync(path.join(rootDir, "generated.txt"), `${generated}\n`);

    const state = await readWorktreeState(rootDir);

    expect(state.changedFiles).toEqual(["generated.txt"]);
    expect(state.fingerprint).toMatch(/^[0-9a-f]{64}$/u);
    writeFileSync(path.join(rootDir, "generated.txt"), `${generated}changed-tail\n`);
    const changedTail = await readWorktreeState(rootDir);
    expect(changedTail.fingerprint).not.toBe(state.fingerprint);
    const steps = runReleasePrepareSteps({
      cwd: rootDir,
      mode: "shadow",
      steps: prepareSteps(),
    });
    const manifest = buildReleasePreparationManifest({
      after: changedTail,
      before: state,
      mode: "shadow",
      steps,
      version: "2026.7.2",
    });

    expect(manifest).toMatchObject({
      schemaVersion: 1,
      requestedVersion: "2026.7.2",
      mode: "shadow",
      status: "shadow",
      sourceHead: git(["rev-parse", "HEAD"]).toString().trim(),
      candidateFingerprint: changedTail.fingerprint,
    });
    expect(manifest.steps.map((step) => step.status)).toEqual(["planned", "planned"]);
  });
});
