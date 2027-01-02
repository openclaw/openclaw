import { spawnSync } from "node:child_process";
/* oxlint-disable typescript/no-base-to-string -- fetch mock normalizes standard RequestInfo inputs for URL assertions. */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { crc32 } from "node:zlib";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  parsePublicationDiagnostic,
  parsePublicationRun,
} from "../../scripts/frv-publication-status.mts";
import {
  downloadClawHubBootstrapReadback,
  fetchJsonWithRetry,
  fetchStatusWithRetry,
  parseNpmViewFields,
  parseReleaseVerifyBetaArgs,
  resolveOpenClawNpmPostpublishVerifier,
  runNpmViewWithRetry,
  runReleaseVerifierCommand,
  validateClawHubBootstrapEvidence,
  verifyBetaRelease,
} from "../../scripts/lib/release-beta-verifier.ts";
import { verifyPreparedNpmRegistry } from "../../scripts/plugin-npm-prepared-release.mjs";
import { scriptProcessEntrypoints } from "../../scripts/script-process-runtime.test-support.js";
import {
  resolveRuntimeWorkerArgv,
  resolveRuntimeWorkerUrl,
} from "../../src/infra/runtime-worker-url.js";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { writePublishablePluginFixture } from "../helpers/publishable-plugin-fixture.js";
import { createTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = createTempDirTracker();
const testNodeExecPath = resolveTestNodeExecPath();
type CommandError = Error & {
  code?: string;
  signal?: NodeJS.Signals;
  status?: number;
  stderr?: string;
  stdout?: string;
};

function captureCommandError(run: () => unknown): CommandError {
  try {
    run();
  } catch (error) {
    return error as CommandError;
  }
  throw new Error("expected command to fail");
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function createStoredZip(files: Array<{ name: string; bytes: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let localOffset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, "utf8");
    const checksum = crc32(file.bytes);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(file.bytes.length, 18);
    local.writeUInt32LE(file.bytes.length, 22);
    local.writeUInt16LE(name.length, 26);
    localParts.push(local, name, file.bytes);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(file.bytes.length, 20);
    central.writeUInt32LE(file.bytes.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((0o100600 * 0x10000) >>> 0, 38);
    central.writeUInt32LE(localOffset, 42);
    centralParts.push(central, name);
    localOffset += local.length + name.length + file.bytes.length;
  }
  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...localParts, centralDirectory, end]);
}

afterEach(() => {
  tempDirs.cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("verifyBetaRelease workflow outcomes", () => {
  const version = "2026.5.10-beta.3";
  const notificationFailure = {
    name: "Notify Windows of published Gateway packages",
    status: "completed",
    conclusion: "failure",
  };

  function readDiagnostic(rootDir: string) {
    return JSON.parse(readFileSync(join(rootDir, "release-postpublish-diagnostics.json"), "utf8"));
  }

  function historicalFixture(conclusion: string, overrides: Record<string, unknown> = {}) {
    const originalRef = "release-publish/aaaaaaaaaaaa-123";
    const fixture = workflowFixture({ headBranch: originalRef, conclusion, attempt: 2 }, false);
    vi.stubEnv("OPENCLAW_NPM_EXPECTED_WORKFLOW_REF", `refs/tags/${originalRef}`);
    vi.stubEnv("OPENCLAW_NPM_EXPECTED_WORKFLOW_SHA", "a".repeat(40));
    vi.stubEnv("OPENCLAW_NPM_EXPECTED_RUN_ATTEMPT", "1");
    const original = JSON.parse(readFileSync(join(fixture.binDir, "run.json"), "utf8"));
    writeFileSync(
      join(fixture.binDir, "attempt.json"),
      JSON.stringify({
        ...original,
        databaseId: 44,
        attempt: 1,
        headSha: "a".repeat(40),
        conclusion: "success",
        url: "https://example.invalid/runs/44/attempts/1",
        ...overrides,
      }),
    );
    return fixture;
  }

  it.each([
    { label: "a later successful rerun", conclusion: "success", overrides: {} },
    { label: "a later failed rerun", conclusion: "failure", overrides: {} },
    {
      label: "an optional notification failure",
      conclusion: "failure",
      overrides: {
        jobs: [{ name: "publish_openclaw_npm", conclusion: "success" }, notificationFailure],
      },
    },
    {
      label: "delayed registry readback failure",
      conclusion: "success",
      overrides: {
        conclusion: "failure",
        jobs: [
          { name: "validate_publish_request", conclusion: "success" },
          {
            name: "publish_openclaw_npm",
            conclusion: "failure",
            steps: [
              { name: "Publish", conclusion: "success" },
              { name: "Verify extended-stable registry readback", conclusion: "failure" },
            ],
          },
        ],
      },
    },
  ])(
    "records the exact historical npm publisher after $label",
    async ({ conclusion, overrides }) => {
      const fixture = historicalFixture(conclusion, overrides);

      await verifyBetaRelease(fixture.args, { rootDir: fixture.rootDir });

      expect(
        JSON.parse(readFileSync(join(fixture.rootDir, "evidence.json"), "utf8")).workflowRuns,
      ).toEqual([
        expect.objectContaining({
          id: "44",
          runAttempt: 1,
          url: "https://example.invalid/runs/44/attempts/1",
        }),
      ]);
      expect(readDiagnostic(fixture.rootDir)).toMatchObject({
        children: {
          openclawNpm: { runAttempt: "1", conclusion: overrides.conclusion ?? "success" },
        },
      });
    },
  );

  it.each<[Record<string, unknown>, string | undefined]>([
    [{ attempt: 2 }, undefined],
    [{ databaseId: 45 }, undefined],
    [{ headSha: "b".repeat(40) }, undefined],
    [{ conclusion: "failure" }, undefined],
    [{ jobs: [{ name: "publish_openclaw_npm", conclusion: "failure" }] }, undefined],
    [
      {
        conclusion: "failure",
        jobs: [
          { name: "publish_openclaw_npm", conclusion: "success" },
          { name: "unrelated_failure", conclusion: "failure" },
        ],
      },
      "failed jobs: unrelated_failure",
    ],
  ])(
    "rejects changed or unsuccessful historical publisher evidence: %j",
    async (overrides, error) => {
      const fixture = historicalFixture("success", overrides);
      await expect(verifyBetaRelease(fixture.args, { rootDir: fixture.rootDir })).rejects.toThrow(
        error,
      );
      expect(existsSync(join(fixture.rootDir, "evidence.json"))).toBe(false);
    },
  );

  it("retains the original npm publisher when a recovery parent uses newer tooling", async () => {
    const originalRef = "release-publish/aaaaaaaaaaaa-123";
    const fixture = workflowFixture({ headBranch: originalRef }, false);
    vi.stubEnv("OPENCLAW_NPM_EXPECTED_WORKFLOW_REF", `refs/tags/${originalRef}`);

    await verifyBetaRelease(fixture.args, { rootDir: fixture.rootDir });

    expect(
      JSON.parse(readFileSync(join(fixture.rootDir, "evidence.json"), "utf8")).workflowRuns,
    ).toEqual([expect.objectContaining({ id: "44", label: "OpenClaw NPM Release" })]);
  });

  function workflowFixture(
    overrides: Record<string, unknown> = {},
    telegram = true,
    npmError?: string,
    npm: {
      version: string;
      distTag: string;
      tags: Record<string, Record<string, string>>;
      transientlyMissing?: string;
      npm12?: boolean;
      corePackages?: string[];
      dependencies?: Record<string, string>;
      emptyDistTags?: string;
      metadata?: Record<string, Record<string, string | null>>;
    } = {
      version,
      distTag: "beta",
      tags: { openclaw: { beta: version, latest: "2026.5.9" } },
    },
  ) {
    const rootDir = tempDirs.make("release-workflow-outcome-");
    const binDir = join(rootDir, "bin");
    mkdirSync(binDir);
    mkdirSync(join(rootDir, "extensions"));
    writeFileSync(
      join(rootDir, "package.json"),
      JSON.stringify({ version: npm.version, dependencies: npm.dependencies }),
    );
    writeFileSync(join(binDir, "npm.json"), JSON.stringify(npm));
    for (const name of npm.corePackages ?? []) {
      const directory = join(rootDir, "packages", name.slice("@openclaw/".length));
      mkdirSync(directory, { recursive: true });
      writeFileSync(
        join(directory, "package.json"),
        JSON.stringify({
          name,
          version: npm.version,
          openclaw: { release: { publishToNpm: true } },
        }),
      );
    }
    for (const name of Object.keys(npm.tags).filter((packageName) => packageName !== "openclaw")) {
      if (npm.corePackages?.includes(name)) {
        continue;
      }
      writePublishablePluginFixture(rootDir, {
        extensionId: name.slice("@openclaw/".length),
        packageName: name,
        version: npm.version,
        publishTo: "npm",
      });
    }
    const run = {
      workflowName: telegram ? "NPM Telegram Beta E2E" : "OpenClaw NPM Release",
      headBranch: "main",
      event: "workflow_dispatch",
      status: "completed",
      conclusion: "success",
      url: "https://example.invalid/runs/44",
      createdAt: "2026-07-10T00:00:00Z",
      updatedAt: "2026-07-10T00:02:00Z",
      jobs: [],
      ...overrides,
    };
    writeFileSync(join(binDir, "run.json"), JSON.stringify(run));
    const command = `#!${testNodeExecPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(path.join(path.dirname(process.argv[1]), "commands.jsonl"), JSON.stringify([path.basename(process.argv[1]), ...args]) + "\\n");
if (path.basename(process.argv[1]) === "npm" && args[0] === "view") {
  if (${JSON.stringify(npmError ?? "")}) {
    process.stderr.write(${JSON.stringify(npmError ?? "")});
    process.exit(7);
  }
  const failures = path.join(path.dirname(process.argv[1]), "npm-failures.json");
  if (fs.existsSync(failures)) {
    const failure = JSON.parse(fs.readFileSync(failures, "utf8"))[args[1]];
    if (failure) { process.stderr.write(failure); process.exit(9); }
  }
  const npm = JSON.parse(fs.readFileSync(path.join(path.dirname(process.argv[1]), "npm.json")));
  const print = (value) => console.log(JSON.stringify(npm.npm12 ? [value] : value));
  const name = Object.keys(npm.tags).find((name) => args[1] === name || args[1] === name + "@" + npm.version);
  if (!name) throw new Error("Unexpected npm package: " + args[1]);
  if (args[2] === "dist-tags") {
    if (npm.emptyDistTags === name) process.exit(0);
    const visible = path.join(path.dirname(process.argv[1]), "npm-visible");
    if (npm.transientlyMissing === name && !fs.existsSync(visible)) {
      fs.writeFileSync(visible, "ready");
      console.error("npm ERR! code E404");
      process.exit(1);
    }
    if (args[1] === name && !npm.tags[name].latest) process.exit(0);
    print(npm.tags[name]);
  } else {
    if (args[1] !== name + "@" + npm.version) throw new Error("Expected an exact npm version");
    print({version: npm.version, "dist-tags": npm.tags[name], "dist.integrity": "sha512-test", "dist.tarball": "https://example.invalid/package.tgz", ...npm.metadata?.[name]});
  }
} else if (args[0] === "run" && args[1] === "view" && args[2] === "44") {
  process.stdout.write(fs.readFileSync(path.join(path.dirname(process.argv[1]), args.includes("--attempt") ? "attempt.json" : "run.json")));
} else if (args[0] === "api" && args[1].endsWith("/actions/runs/34")) {
  process.stdout.write(fs.readFileSync(path.join(path.dirname(process.argv[1]), "bootstrap.json")));
} else if (args[0] === "api" && args[1].includes("/actions/runs/34/artifacts?")) {
  console.log(JSON.stringify({ artifacts: [] }));
} else {
  throw new Error("Unexpected release verifier command: " + args.join(" "));
}
`;
    for (const name of ["npm", "gh"]) {
      const file = join(binDir, name);
      writeFileSync(file, command);
      chmodSync(file, 0o755);
    }
    vi.stubEnv("PATH", `${binDir}:${process.env.PATH}`);
    const args = parseReleaseVerifyBetaArgs([
      npm.version,
      "--dist-tag",
      npm.distTag,
      "--skip-postpublish",
      "--skip-github-release",
      "--skip-clawhub",
      "--workflow-ref",
      "main",
      telegram ? "--npm-telegram-run" : "--openclaw-npm-run",
      "44",
      "--evidence-out",
      "evidence.json",
    ]);
    return { args, rootDir, binDir, npm };
  }

  function runCli(fixture: ReturnType<typeof workflowFixture>, extra: string[] = [], preload = "") {
    const timers = join(fixture.rootDir, "timers.mjs");
    writeFileSync(
      timers,
      `let now = Date.now(); Date.now = () => now; const delay = globalThis.setTimeout; globalThis.setTimeout = (fn, ms, ...args) => { now += ms; return delay(fn, 0, ...args); };\n${preload}`,
    );
    return spawnSync(
      testNodeExecPath,
      [
        ...resolveRuntimeWorkerArgv(
          resolveRuntimeWorkerUrl(scriptProcessEntrypoints.releaseVerifyBeta),
          testNodeExecPath,
        ).slice(0, -1),
        "--import",
        timers,
        ...resolveRuntimeWorkerArgv(
          resolveRuntimeWorkerUrl(scriptProcessEntrypoints.releaseVerifyBeta),
          testNodeExecPath,
        ).slice(-1),
        version,
        "--skip-postpublish",
        "--skip-github-release",
        "--skip-clawhub",
        "--openclaw-npm-run",
        "44",
        "--evidence-out",
        "evidence.json",
        ...extra,
      ],
      {
        cwd: fixture.rootDir,
        encoding: "utf8",
        timeout: 20_000,
        env: { PATH: `${fixture.binDir}:${process.env.PATH}` },
      },
    );
  }

  it.each(["missing", "conflicting", "exact"])(
    "requires the parent's qualified plugin bytes when registry metadata is healthy: %s",
    async (tarballState) => {
      const name = "@openclaw/demo";
      const fixture = workflowFixture({}, true, undefined, {
        version,
        distTag: "beta",
        tags: { openclaw: { beta: version }, [name]: { beta: version } },
      });
      const bytes = Buffer.from("qualified plugin bytes");
      const tarballPath = join(fixture.rootDir, "qualified.tgz");
      writeFileSync(tarballPath, bytes);
      const options = {
        rootDir: fixture.rootDir,
        pluginNpmReadback: {
          evidence: [],
          verify: async (packageName: string) => {
            await verifyPreparedNpmRegistry({
              packageName,
              version,
              publishTags: ["beta"],
              route: "npm-oidc",
              tarballPath,
              allowMissing: false,
              fetchImpl: async (url: string) => {
                if (url.endsWith(".tgz")) {
                  return tarballState === "missing"
                    ? new Response(null, { status: 404 })
                    : new Response(
                        tarballState === "conflicting" ? Buffer.alloc(bytes.length) : bytes,
                      );
                }
                return Response.json({
                  name,
                  "dist-tags": { beta: version },
                  versions: {
                    [version]: {
                      name,
                      version,
                      dist: {
                        integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
                        shasum: createHash("sha1").update(bytes).digest("hex"),
                        tarball: "https://registry.npmjs.org/@openclaw/demo/-/demo.tgz",
                      },
                    },
                  },
                });
              },
            });
            return { disposition: "published" as const };
          },
        },
      };
      const verification = verifyBetaRelease(fixture.args, options);
      if (tarballState === "exact") {
        await verification;
      } else {
        await expect(verification).rejects.toThrow(
          tarballState === "missing" ? "HTTP 404" : "bytes differ",
        );
      }
      expect(existsSync(join(fixture.rootDir, "evidence.json"))).toBe(tarballState === "exact");
    },
  );

  it("reports a superseded plugin readback as a warning line, not a failure", async () => {
    const fixture = workflowFixture({}, true, undefined, {
      version,
      distTag: "beta",
      tags: { openclaw: { beta: version }, "@openclaw/demo": { beta: version } },
    });
    const note = "@openclaw/demo@2026.9.6 superseded by 2026.9.7; dist-tag latest stays.";
    const lines = await verifyBetaRelease(fixture.args, {
      rootDir: fixture.rootDir,
      pluginNpmReadback: {
        evidence: [],
        verify: async () => ({ disposition: "published" as const, note }),
      },
    });
    expect(lines).toContain(`plugin npm WARN: ${note}`);
    expect(lines).toContain("plugin npm OK: 1");
    expect(lines.some((line) => line.startsWith("NPM Telegram Beta E2E OK:"))).toBe(true);
  });

  it.each(["E404", "ETARGET"])(
    "retains CLI diagnostics after core npm %s exhaustion without a success receipt",
    (code) => {
      const privateUrl = new URL("https://example.invalid/");
      privateUrl.username = "fixture-user";
      privateUrl.password = "fixture-password";
      privateUrl.searchParams.set("token", "fixture-token");
      const secret = `synthetic-secret /private/operator/token ${privateUrl.href}`;
      const fixture = workflowFixture({}, false, `${code}: ${secret}`);
      const result = runCli(fixture);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(code);
      expect(existsSync(join(fixture.rootDir, "evidence.json"))).toBe(false);
      const text = readFileSync(
        join(fixture.rootDir, "release-postpublish-diagnostics.json"),
        "utf8",
      );
      const diagnostic = JSON.parse(text);
      expect(diagnostic).toMatchObject({
        kind: "release-postpublish-diagnostics",
        verification: "failure",
        stages: {
          coreNpm: { state: "failure", error: { class: "registry-not-visible", status: 7 } },
          pluginNpm: { state: "unattempted" },
          openclawNpm: { state: "unattempted" },
        },
        children: { openclawNpm: { suppliedRunId: "44", runAttempt: null } },
      });
      expect(text).not.toMatch(/synthetic-secret|private\/operator|password|token=secret/u);
      const commands = readFileSync(join(fixture.binDir, "commands.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(commands).toHaveLength(360);
      expect(commands.every((args) => args[0] === "npm" && args[1] === "view")).toBe(true);
    },
  );

  it.each([true, false])("preserves CLI failure with writable diagnostics=%s", (writable) => {
    const fixture = workflowFixture({ conclusion: "failure" }, false);
    if (!writable) {
      mkdirSync(join(fixture.rootDir, "release-postpublish-diagnostics.json"));
    }
    const result = runCli(fixture);
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("OpenClaw NPM Release: run 44 is completed/failure");
    expect(existsSync(join(fixture.rootDir, "evidence.json"))).toBe(false);
    if (writable) {
      expect(readDiagnostic(fixture.rootDir)).toMatchObject({
        verification: "failure",
        stages: {
          coreNpm: { state: "success", publication: "observed" },
          openclawNpm: { state: "failure" },
          evidence: { state: "unattempted" },
        },
        children: { openclawNpm: { suppliedRunId: "44", runAttempt: null } },
      });
    } else {
      expect(result.stderr).toContain("diagnostics unavailable");
    }
  });

  it.each([true, false])(
    "retains only bound bootstrap attempts before later artifact failure (bound=%s)",
    (bound) => {
      const fixture = workflowFixture({}, false);
      const releaseSha = "a".repeat(40);
      writeFileSync(join(fixture.binDir, "git"), `#!/bin/sh\nprintf '%s\\n' '${releaseSha}'\n`, {
        mode: 0o755,
      });
      writeFileSync(
        join(fixture.binDir, "bootstrap.json"),
        JSON.stringify({
          id: bound ? 34 : 35,
          name: "Plugin ClawHub New",
          event: "workflow_dispatch",
          head_branch: "main",
          head_sha: "b".repeat(40),
          run_attempt: 3,
          path: ".github/workflows/plugin-clawhub-new.yml",
          status: "completed",
          conclusion: "success",
        }),
      );
      const result = runCli(fixture, [
        "--release-sha",
        releaseSha,
        "--plugin-clawhub-bootstrap-run",
        "34",
        "--clawhub-bootstrap-plugins",
        "@openclaw/example",
      ]);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(
        bound ? "must have exactly one clawhub-bootstrap-readback-34-3" : "run id is 35",
      );
      const diagnostic = readDiagnostic(fixture.rootDir);
      expect(diagnostic.stages.pluginClawHubBootstrap.state).toBe("failure");
      expect(diagnostic.children.pluginClawHubBootstrap).toMatchObject({
        suppliedRunId: "34",
        runAttempt: bound ? "3" : null,
        producerRunAttempt: null,
        status: bound ? "completed" : "unknown",
        conclusion: bound ? "success" : "unknown",
      });
      expect(existsSync(join(fixture.rootDir, "evidence.json"))).toBe(false);
    },
  );

  it.each(["npm", "clawhub"] as const)(
    "retains completed packages and later unattempted packages after %s fails",
    async (surface) => {
      const fixture = workflowFixture({}, false);
      for (const extensionId of ["first", "middle", "last"]) {
        writePublishablePluginFixture(fixture.rootDir, {
          version,
          extensionId,
          publishTo: "both",
        });
        fixture.npm.tags[`@openclaw/${extensionId}`] = { beta: version };
      }
      writeFileSync(join(fixture.binDir, "npm.json"), JSON.stringify(fixture.npm));
      if (surface === "npm") {
        writeFileSync(
          join(fixture.binDir, "npm-failures.json"),
          JSON.stringify({
            [`@openclaw/last@${version}`]: "EACCES: synthetic-secret",
          }),
        );
      } else {
        fixture.args.skipClawHub = false;
        vi.stubGlobal(
          "fetch",
          vi.fn(async (input: string) => {
            if (input.includes(encodeURIComponent("@openclaw/last"))) {
              return new Response("synthetic-secret", { status: 403 });
            }
            return Response.json({ package: { tags: { beta: version } } });
          }),
        );
      }
      await expect(verifyBetaRelease(fixture.args, { rootDir: fixture.rootDir })).rejects.toThrow();
      const diagnostic = readDiagnostic(fixture.rootDir);
      const stage = diagnostic.stages[surface === "npm" ? "pluginNpm" : "clawHub"];
      expect(stage.state).toBe("failure");
      expect(stage.packages).toMatchObject([
        { name: "@openclaw/first", state: "success", publication: "observed" },
        { name: "@openclaw/last", state: "failure", publication: "unknown" },
        { name: "@openclaw/middle", state: "unattempted", publication: "unknown" },
      ]);
      expect(diagnostic.stages.coreNpm.state).toBe("success");
      expect(diagnostic.stages.openclawNpm.state).toBe("unattempted");
      expect(existsSync(join(fixture.rootDir, "evidence.json"))).toBe(false);
    },
  );

  it("retains the last valid atomic diagnostic when updates and the verifier both fail", () => {
    const fixture = workflowFixture({}, false, "EACCES: primary-registry-denial");
    const result = runCli(
      fixture,
      [],
      `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const link = fs.linkSync;
fs.linkSync = (source, target) => {
  link(source, target);
  fs.copyFileSync(target, target + ".original");
};
fs.renameSync = () => { throw new Error("synthetic-secret update failure"); };
syncBuiltinESMExports();
`,
    );
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("primary-registry-denial");
    expect(result.stderr).toContain("diagnostics unavailable");
    expect(result.stderr).not.toContain("synthetic-secret");
    const diagnosticPath = join(fixture.rootDir, "release-postpublish-diagnostics.json");
    expect(readFileSync(diagnosticPath)).toEqual(readFileSync(`${diagnosticPath}.original`));
    expect(JSON.parse(readFileSync(diagnosticPath, "utf8")).verification).toBe("unattempted");
    expect(existsSync(join(fixture.rootDir, "evidence.json"))).toBe(false);
  });

  it.each(["stale", "unwritable"] as const)(
    "does not turn a %s success-output path into a successful CLI result",
    (mode) => {
      const fixture = workflowFixture({}, false);
      const evidencePath = join(fixture.rootDir, "evidence.json");
      if (mode === "stale") {
        writeFileSync(evidencePath, "previous invocation\n");
      } else {
        mkdirSync(evidencePath);
      }
      const result = runCli(fixture);
      expect(result.status, result.stderr).toBe(1);
      const diagnostic = readDiagnostic(fixture.rootDir);
      expect(diagnostic).toMatchObject({
        verification: "success",
        stages: { evidence: { state: "failure", error: { class: "evidence-write-failure" } } },
      });
      if (mode === "stale") {
        expect(readFileSync(evidencePath, "utf8")).toBe("previous invocation\n");
      }
    },
  );

  it("initializes bounded, redacted diagnostics before checkout verification", () => {
    const fixture = workflowFixture({}, false);
    writeFileSync(join(fixture.rootDir, "package.json"), JSON.stringify({ version: "2026.1.1" }));
    const names = Array.from({ length: 300 }, (_, i) => `@openclaw/plugin-${i}`);
    const result = runCli(fixture, [
      "--plugins",
      names.join(","),
      "--workflow-ref",
      "https://example.invalid/?token=synthetic-secret",
    ]);
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("package.json version is 2026.1.1");
    const text = readFileSync(
      join(fixture.rootDir, "release-postpublish-diagnostics.json"),
      "utf8",
    );
    const diagnostic = JSON.parse(text);
    expect(diagnostic).toMatchObject({
      verification: "failure",
      stages: { checkout: { state: "failure" }, coreNpm: { state: "unattempted" } },
    });
    expect(existsSync(join(fixture.binDir, "commands.jsonl"))).toBe(false);
    expect(diagnostic.selection.plugins).toHaveLength(256);
    expect(diagnostic.selection.pluginsTruncated).toBe(true);
    expect(diagnostic.selection.workflowRef).toBeNull();
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(128 * 1024);
    expect(text).not.toMatch(/password|token=|synthetic-secret/u);
  });

  describe("superseded companion readback", () => {
    const release = "2026.11.36";
    const ahead = "2026.11.37";
    const companion = "@openclaw/gateway-client";

    function readback(
      name: string,
      selector: string | undefined,
      distTag = "extended-stable",
      metadata?: Record<string, string | null>,
    ) {
      return workflowFixture({}, true, undefined, {
        version: release,
        distTag,
        corePackages: [companion],
        metadata: metadata && { [companion]: metadata },
        tags: {
          openclaw: { [distTag]: release },
          [companion]: { [distTag]: release },
          "@openclaw/demo": { [distTag]: release },
          [name]: selector === undefined ? {} : { [distTag]: selector },
        },
      });
    }

    it("accepts an exact published companion behind a newer extended-stable selector", async () => {
      const fixture = readback(companion, ahead);
      await verifyBetaRelease(fixture.args, { rootDir: fixture.rootDir });
      expect(existsSync(join(fixture.rootDir, "evidence.json"))).toBe(true);
    });

    it.each([
      ["version", ahead, "expected npm version"],
      ["dist.integrity", null, "npm dist.integrity missing"],
      ["dist.tarball", null, "npm dist.tarball missing"],
    ] as const)("still verifies the companion %s", async (field, value, message) => {
      const fixture = readback(companion, ahead, "extended-stable", { [field]: value });
      await expect(verifyBetaRelease(fixture.args, { rootDir: fixture.rootDir })).rejects.toThrow(
        `${companion}: ${message}`,
      );
      expect(existsSync(join(fixture.rootDir, "evidence.json"))).toBe(false);
    });

    it.each([
      { name: companion, selector: undefined, distTag: "extended-stable" },
      { name: companion, selector: "invalid", distTag: "extended-stable" },
      { name: companion, selector: ahead, distTag: "latest" },
      { name: "openclaw", selector: ahead, distTag: "extended-stable" },
      { name: "@openclaw/demo", selector: ahead, distTag: "extended-stable" },
    ])("rejects $name with $distTag pointing to $selector", async ({ name, selector, distTag }) => {
      const fixture = readback(name, selector, distTag);
      await expect(verifyBetaRelease(fixture.args, { rootDir: fixture.rootDir })).rejects.toThrow(
        `${name}: npm dist-tag ${distTag} points to ${selector ?? "<missing>"}`,
      );
      expect(existsSync(join(fixture.rootDir, "evidence.json"))).toBe(false);
    });
  });

  describe.each([
    { distTag: "latest", release: "2026.9.3" },
    { distTag: "extended-stable", release: "2026.8.36" },
  ])("$distTag publication", ({ distTag, release }) => {
    it("accepts missing or stale core and plugin beta tags", async () => {
      const published = { latest: "2026.9.3", [distTag]: release };
      const fixture = workflowFixture({}, true, undefined, {
        version: release,
        distTag,
        corePackages: ["@openclaw/gateway-client"],
        tags: {
          openclaw: { ...published, beta: "2026.9.1" },
          "@openclaw/gateway-client": { ...published, beta: "2026.9.1" },
          "@openclaw/demo": { ...published, beta: "2026.9.3-beta.1" },
          "@openclaw/other": published,
        },
      });

      const lines = await verifyBetaRelease(fixture.args, { rootDir: fixture.rootDir });
      expect(lines).toContain(`openclaw npm OK: ${release} (${distTag})`);
      expect(lines).toContain("plugin npm OK: 2");
    });

    it.each(["openclaw", "@openclaw/gateway-client", "@openclaw/demo"])(
      "still rejects stale publication selector for %s",
      async (name) => {
        const fixture = workflowFixture({}, true, undefined, {
          version: release,
          distTag,
          corePackages: ["@openclaw/gateway-client"],
          tags: {
            openclaw: { [distTag]: release },
            "@openclaw/gateway-client": { [distTag]: release },
            "@openclaw/demo": { [distTag]: release },
            [name]: { [distTag]: "2026.8.33" },
          },
        });
        await expect(verifyBetaRelease(fixture.args, { rootDir: fixture.rootDir })).rejects.toThrow(
          `${name}: npm dist-tag ${distTag} points to 2026.8.33`,
        );
        expect(existsSync(join(fixture.rootDir, "evidence.json"))).toBe(false);
      },
    );
  });

  it.each([
    { version: "2026.9.3", distTag: "beta", dependsOnAi: true },
    { version: "2026.8.33", distTag: "beta", dependsOnAi: false },
  ])(
    "verifies core beta floors with superseded or absent $distTag selectors",
    async ({ version: releaseVersion, distTag, dependsOnAi }) => {
      const corePackages = [
        "@openclaw/ai",
        "@openclaw/gateway-protocol",
        "@openclaw/gateway-client",
      ];
      const fixture = workflowFixture({}, true, undefined, {
        version: releaseVersion,
        distTag,
        corePackages,
        dependencies: dependsOnAi ? { "@openclaw/ai": releaseVersion } : {},
        tags: {
          openclaw: { [distTag]: releaseVersion },
          "@openclaw/ai": { latest: "2026.9.7", beta: dependsOnAi ? "2026.9.7" : "2026.9.3" },
          "@openclaw/gateway-protocol": { latest: "2026.9.7", beta: "2026.9.8-beta.1" },
          "@openclaw/gateway-client": { beta: "2026.9.8-beta.1" },
        },
      });

      const lines = await verifyBetaRelease(fixture.args, { rootDir: fixture.rootDir });
      expect(lines).toContain(`core npm beta floors OK: ${dependsOnAi ? 3 : 2}`);
      const commands: string[][] = readFileSync(join(fixture.binDir, "commands.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(
        commands.filter(
          ([command, , selector]) => command === "npm" && selector?.startsWith("@openclaw/"),
        ),
      ).toEqual(
        corePackages
          .filter((name) => dependsOnAi || name !== "@openclaw/ai")
          .map((name) => [
            "npm",
            "view",
            `${name}@${releaseVersion}`,
            "dist-tags",
            "--json",
            "--prefer-online",
          ]),
      );
    },
  );

  it.each([false, true])(
    "queries a beta-only plugin without latest (npm 12 and initial E404: %s)",
    async (transientlyMissing) => {
      vi.useFakeTimers();
      const beta = "2026.9.4-beta.1";
      const fixture = workflowFixture({}, true, undefined, {
        version: beta,
        distTag: "beta",
        npm12: transientlyMissing,
        tags: {
          openclaw: { latest: "2026.9.3", beta },
          "@openclaw/demo": { beta },
        },
        transientlyMissing: transientlyMissing ? "@openclaw/demo" : undefined,
      });

      const verified = expect(
        verifyBetaRelease(fixture.args, { rootDir: fixture.rootDir }),
      ).resolves.toContain("plugin npm OK: 1");
      await vi.advanceTimersByTimeAsync(10_000);
      await verified;

      const tagRead = JSON.stringify([
        "npm",
        "view",
        `@openclaw/demo@${beta}`,
        "dist-tags",
        "--json",
        "--prefer-online",
      ]);
      const commands = readFileSync(join(fixture.binDir, "commands.jsonl"), "utf8").split("\n");
      expect(commands.filter((command) => command === tagRead)).toHaveLength(
        transientlyMissing ? 2 : 1,
      );
    },
  );

  it("retains a core beta failure if later plugin verification is interrupted", () => {
    const fixture = workflowFixture({}, true, undefined, {
      version,
      distTag: "beta",
      tags: {
        openclaw: { beta: version, latest: "2026.5.10" },
        "@openclaw/demo": { beta: version },
      },
    });
    const result = runCli(
      fixture,
      [],
      `import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const exec = childProcess.execFileSync;
childProcess.execFileSync = (command, args, options) => {
  if (command === "npm" && args?.[1]?.startsWith("@openclaw/demo@")) process.exit(23);
  return exec(command, args, options);
};
syncBuiltinESMExports();`,
    );
    expect(result.status, result.stderr).toBe(23);
    const diagnostic: unknown = readDiagnostic(fixture.rootDir);
    expect(diagnostic).toMatchObject({
      verification: "failure",
      stages: {
        coreNpm: { state: "failure", publication: "observed" },
        pluginNpm: { state: "started" },
      },
    });
    expect(existsSync(join(fixture.rootDir, "evidence.json"))).toBe(false);
  });

  it.each([
    { coreStale: true, pluginStale: false },
    { coreStale: false, pluginStale: true },
    { coreStale: true, pluginStale: true },
  ])("retains publication facts when beta floors fail: %j", async ({ coreStale, pluginStale }) => {
    vi.stubEnv("GITHUB_RUN_ID", "");
    const beta = "2026.9.3-beta.1";
    const current = { beta, latest: "2026.9.2" };
    const stale = { beta, latest: "2026.9.3" };
    const fixture = workflowFixture({}, true, undefined, {
      version: beta,
      distTag: "beta",
      npm12: true,
      tags: {
        openclaw: coreStale ? stale : current,
        "@openclaw/a-plugin": pluginStale ? stale : current,
        "@openclaw/z-healthy": current,
      },
    });

    await expect(verifyBetaRelease(fixture.args, { rootDir: fixture.rootDir })).rejects.toThrow(
      "npm beta must be at or above latest",
    );
    const diagnostic: unknown = readDiagnostic(fixture.rootDir);
    expect(diagnostic).toMatchObject({
      verification: "failure",
      currentStage: coreStale ? "coreNpm" : "pluginNpm",
      stages: {
        coreNpm: {
          state: coreStale ? "failure" : "success",
          publication: "observed",
        },
        pluginNpm: {
          state: pluginStale ? "failure" : "success",
          packages: [
            {
              name: "@openclaw/a-plugin",
              state: pluginStale ? "failure" : "success",
              publication: "observed",
              error: pluginStale ? { class: "selector-mismatch" } : null,
            },
            {
              name: "@openclaw/z-healthy",
              state: "success",
              publication: "observed",
              error: null,
            },
          ],
        },
        evidence: { state: "unattempted" },
      },
    });
    expect(existsSync(join(fixture.rootDir, "evidence.json"))).toBe(false);
    const run = parsePublicationRun(
      {
        id: 44,
        run_attempt: 1,
        workflow_id: 2,
        repository: { full_name: "openclaw/openclaw" },
        head_sha: "a".repeat(40),
        head_branch: "main",
        path: ".github/workflows/openclaw-release-publish.yml",
        event: "workflow_dispatch",
        status: "completed",
        conclusion: "failure",
      },
      "openclaw/openclaw",
      "44",
    );
    expect(parsePublicationDiagnostic(diagnostic, run)).toBeNull();
  });

  it.each(["failure", "timed_out", "cancelled"])(
    "keeps notification %s optional",
    async (conclusion) => {
      const fixture = workflowFixture(
        {
          jobs: [
            { name: "publish_openclaw_npm", conclusion: "success" },
            { ...notificationFailure, conclusion },
          ],
        },
        false,
      );
      const warning = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await verifyBetaRelease(fixture.args, { rootDir: fixture.rootDir });
        expect(warning).toHaveBeenCalledWith(
          expect.stringContaining("optional Gateway publication notification"),
        );
        expect(readDiagnostic(fixture.rootDir)).toMatchObject({
          verification: "success",
          children: { openclawNpm: { failedJobCount: 1 } },
        });
      } finally {
        warning.mockRestore();
      }
    },
  );

  it.each<[boolean, Record<string, unknown>, string]>([
    [true, { conclusion: "failure" }, "NPM Telegram Beta E2E: run 44 is completed/failure"],
    [true, { jobs: [notificationFailure] }, "failed jobs: Notify Windows"],
    [
      false,
      { conclusion: "cancelled", jobs: [notificationFailure] },
      "OpenClaw NPM Release: run 44 is completed/cancelled",
    ],
    [
      false,
      {
        jobs: [notificationFailure, { name: "publish_openclaw_npm", conclusion: "failure" }],
      },
      "failed jobs: publish_openclaw_npm",
    ],
    [
      true,
      { status: "in_progress", conclusion: null },
      "NPM Telegram Beta E2E: run 44 is in_progress/<missing>",
    ],
    [
      true,
      { jobs: [{ name: "Run package Telegram E2E", conclusion: "failure" }] },
      "Run package Telegram E2E",
    ],
    [true, { conclusion: "failure", workflowName: "Other Workflow" }, "workflow is Other Workflow"],
    [true, { conclusion: "failure", event: "push" }, "event is push"],
    [true, { conclusion: "failure", headBranch: "untrusted" }, "branch is untrusted"],
    [
      false,
      { jobs: [{ name: "Publish package", conclusion: "failure" }] },
      "OpenClaw NPM Release: run 44 is",
    ],
  ])(
    "blocks invalid publication workflow evidence (Telegram=%s, run=%j)",
    async (telegram, run, error) => {
      const fixture = workflowFixture(run, telegram);
      await expect(verifyBetaRelease(fixture.args, { rootDir: fixture.rootDir })).rejects.toThrow(
        error,
      );
      expect(existsSync(join(fixture.rootDir, "evidence.json"))).toBe(false);
    },
  );
});

describe("parseReleaseVerifyBetaArgs", () => {
  it("defaults beta verification to the matching tag and repo", () => {
    expect(parseReleaseVerifyBetaArgs(["2026.5.10-beta.3"])).toEqual({
      version: "2026.5.10-beta.3",
      tag: "v2026.5.10-beta.3",
      distTag: "beta",
      repo: "openclaw/openclaw",
      registry: "https://clawhub.ai",
      releaseSha: undefined,
      workflowRef: undefined,
      clawHubWorkflowRef: undefined,
      pluginSelection: [],
      clawHubBootstrapPlugins: [],
      evidenceOut: undefined,
      postpublishVerifier: undefined,
      skipPostpublish: false,
      skipGitHubRelease: false,
      skipClawHub: false,
      rerunFailedClawHub: false,
      workflowRuns: {},
    });
  });

  it("only accepts the trusted tooling postpublish verifier override", () => {
    expect(resolveOpenClawNpmPostpublishVerifier("/tmp/release")).toBe(
      "/tmp/release/scripts/openclaw-npm-postpublish-verify.ts",
    );
    const trustedVerifier = resolve("scripts/openclaw-npm-postpublish-verify.ts");
    expect(resolveOpenClawNpmPostpublishVerifier("/tmp/release", trustedVerifier)).toBe(
      trustedVerifier,
    );
    expect(() =>
      resolveOpenClawNpmPostpublishVerifier("/tmp/release", "/tmp/untrusted-verifier.ts"),
    ).toThrow("must select the trusted tooling verifier");
    expect(() =>
      parseReleaseVerifyBetaArgs([
        "2026.5.10-beta.3",
        "--postpublish-verifier",
        trustedVerifier,
        "--skip-postpublish",
      ]),
    ).toThrow("cannot be combined");
  });

  it("requires exact target and package inputs for bootstrap run verification", () => {
    expect(() =>
      parseReleaseVerifyBetaArgs(["2026.5.10-beta.3", "--plugin-clawhub-bootstrap-run", "34"]),
    ).toThrow("--plugin-clawhub-bootstrap-run requires --release-sha");
    expect(() =>
      parseReleaseVerifyBetaArgs([
        "2026.5.10-beta.3",
        "--release-sha",
        "a".repeat(40),
        "--plugin-clawhub-bootstrap-run",
        "34",
      ]),
    ).toThrow("--plugin-clawhub-bootstrap-run requires --clawhub-bootstrap-plugins");
    expect(() =>
      parseReleaseVerifyBetaArgs([
        "2026.5.10-beta.3",
        "--clawhub-bootstrap-plugins",
        "@openclaw/plugin-b",
      ]),
    ).toThrow("--clawhub-bootstrap-plugins requires --plugin-clawhub-bootstrap-run");
  });
});

describe("validateClawHubBootstrapEvidence", () => {
  const clawhubToolchainIntegrity =
    "sha512-of1IHTV2ZLDJkwsnnhRvfpvoTv4uUqbCQZMkLZCKDcoOByLx5GY8vhr9rsGkQT6GQKzfU/NDeOUNOIz83ZtJaQ==";
  const currentLock = readFileSync(".github/release/clawhub-cli/package-lock.json");
  const clawhubToolchainSha256 = sha256(currentLock);
  const clawhubToolchainVersion = "0.28.0";
  const releaseSha = "a".repeat(40);
  const workflowSha = "b".repeat(40);
  const packageSha = "c".repeat(64);
  const readbackSha = "d".repeat(64);
  const run = {
    id: 34,
    name: "Plugin ClawHub New",
    event: "workflow_dispatch",
    head_branch: "main",
    head_sha: workflowSha,
    path: ".github/workflows/plugin-clawhub-new.yml@refs/heads/main",
    run_attempt: 2,
    status: "completed",
    conclusion: "success",
    html_url: "https://github.com/openclaw/openclaw/actions/runs/34",
    created_at: "2026-07-10T00:00:00Z",
    updated_at: "2026-07-10T00:02:00Z",
  };
  const workflowRun = {
    id: 34,
    head_branch: "main",
    head_sha: workflowSha,
  };
  const readbackArtifact = {
    id: 45,
    name: "clawhub-bootstrap-readback-34-2",
    digest: `sha256:${readbackSha}`,
    size_in_bytes: 1,
    expired: false,
    workflow_run: workflowRun,
  };
  const packageArtifact = {
    id: 46,
    name: `clawhub-bootstrap-${releaseSha.slice(0, 12)}-34-1`,
    digest: `sha256:${packageSha}`,
    expired: false,
    workflow_run: workflowRun,
  };
  const evidence = {
    schemaVersion: 2,
    repository: "openclaw/openclaw",
    targetSha: releaseSha,
    workflowSha,
    runId: "34",
    producerRunAttempt: "1",
    terminalRunAttempt: "2",
    artifactName: packageArtifact.name,
    artifactId: "46",
    artifactDigest: packageSha,
    clawhubToolchainIntegrity,
    clawhubToolchainSha256,
    clawhubToolchainVersion,
    requestedPlugins: ["@openclaw/meta"],
    verificationMode: "postpublish",
    packages: [
      {
        packageName: "@openclaw/meta",
        version: "2026.7.1-beta.3",
        expectedSha256: packageSha,
        expectedSize: 123,
        registrySha256: packageSha,
        registrySize: 123,
        npmIntegrity: "sha512-test",
        npmShasum: "1".repeat(40),
        artifactMetadata: {
          kind: "npm-pack",
          sha256: packageSha,
          size: 123,
          npmIntegrity: "sha512-test",
          npmShasum: "1".repeat(40),
          packageName: "@openclaw/meta",
          version: "2026.7.1-beta.3",
        },
      },
    ],
  };

  function validate(
    overrides: {
      run?: unknown;
      readbackArtifact?: unknown;
      packageArtifact?: unknown;
      readProducerLock?: (sha: string, repo: string) => Buffer;
      repo?: string;
      evidence?: unknown;
      expectedPackages?: string[];
    } = {},
  ) {
    return validateClawHubBootstrapEvidence({
      repo: overrides.repo ?? "openclaw/openclaw",
      runId: "34",
      releaseSha,
      expectedVersion: "2026.7.1-beta.3",
      expectedPackages: overrides.expectedPackages ?? ["@openclaw/meta"],
      run: overrides.run ?? run,
      readbackArtifact: overrides.readbackArtifact ?? readbackArtifact,
      readbackArchiveSha256: readbackSha,
      packageArtifact: overrides.packageArtifact ?? packageArtifact,
      readProducerLock: overrides.readProducerLock ?? (() => currentLock),
      evidence: overrides.evidence ?? evidence,
    });
  }

  it("binds the exact main run, attempt, target, package set, and artifact tuple", () => {
    expect(validate()).toMatchObject({
      id: "34",
      label: "Plugin ClawHub New",
      durationSeconds: 120,
      bootstrapEvidence: {
        targetSha: releaseSha,
        workflowSha,
        workflowPath: ".github/workflows/plugin-clawhub-new.yml",
        producerRunAttempt: "1",
        terminalRunAttempt: "2",
        readbackArtifactId: "45",
        readbackArtifactDigest: readbackSha,
        packageArtifactId: "46",
        packageArtifactDigest: packageSha,
        packageCount: 1,
        clawhubToolchainIntegrity,
        clawhubToolchainSha256,
        clawhubToolchainVersion,
      },
    });
  });

  it.each(["openclaw/openclaw", "example/openclaw-fork"])(
    "accepts an ordinary readback from %s after the verifier's ClawHub pin changes",
    (repo) => {
      const previousVersion = "0.27.0";
      const previousLock = Buffer.from(
        JSON.stringify({
          packages: {
            "node_modules/clawhub": {
              integrity: clawhubToolchainIntegrity,
              version: previousVersion,
            },
          },
        }),
      );
      const selectedRepositoryEvidence = { ...evidence, repository: repo };
      const previousToolchain = {
        ...selectedRepositoryEvidence,
        clawhubToolchainSha256: sha256(previousLock),
        clawhubToolchainVersion: previousVersion,
      };
      const readProducerLock = vi.fn(() => previousLock);

      expect(
        validate({ evidence: previousToolchain, readProducerLock, repo }).bootstrapEvidence,
      ).toMatchObject({
        clawhubToolchainSha256: previousToolchain.clawhubToolchainSha256,
        clawhubToolchainVersion: previousVersion,
      });
      expect(readProducerLock).toHaveBeenCalledExactlyOnceWith(workflowSha, repo);
      expect(() =>
        validate({ evidence: selectedRepositoryEvidence, readProducerLock, repo }),
      ).toThrow("clawhubToolchainSha256 mismatch");
    },
  );

  it("binds a fresh readback to the failed producer, parent and original pack", () => {
    const producerWorkflowSha = "e".repeat(40);
    const name = "plugin-clawhub-new.yml [v2026.7.1-beta.3] readback=32/1 parent=31/1";
    const artifactName = `clawhub-bootstrap-${releaseSha.slice(0, 12)}-32-1`;
    const lock = Buffer.from(
      JSON.stringify({
        packages: {
          "node_modules/clawhub": { integrity: clawhubToolchainIntegrity, version: "0.26.0" },
        },
      }),
    );
    const recovered = {
      readProducerLock: (sha: string, repo: string) => {
        expect(sha).toBe(producerWorkflowSha);
        expect(repo).toBe("openclaw/openclaw");
        return lock;
      },
      run: { ...run, name, display_title: name, run_attempt: 1 },
      readbackArtifact: { ...readbackArtifact, name: "clawhub-bootstrap-readback-34-1" },
      packageArtifact: {
        ...packageArtifact,
        name: artifactName,
        workflow_run: { ...workflowRun, id: 32, head_sha: producerWorkflowSha },
      },
      evidence: {
        ...evidence,
        schemaVersion: 3,
        clawhubToolchainSha256: sha256(lock),
        clawhubToolchainVersion: "0.26.0",
        terminalRunAttempt: "1",
        artifactName,
        producerRunId: "32",
        producerWorkflowSha,
        parent: "31/1",
        approvedWorkflowSha: "f".repeat(40),
      },
    };
    const tagged = {
      ...recovered,
      packageArtifact: {
        ...recovered.packageArtifact,
        workflow_run: {
          ...recovered.packageArtifact.workflow_run,
          head_branch: "release-publish/eeeeeeeeeeee-123",
        },
      },
    };
    expect(() => validate(tagged)).toThrow("approved SHA-pinned");
    expect(
      validate({
        ...tagged,
        evidence: { ...tagged.evidence, approvedWorkflowSha: producerWorkflowSha },
      }).bootstrapEvidence.clawhubToolchainSha256,
    ).toBe(sha256(lock));
    expect(() =>
      validate({ ...recovered, evidence: { ...recovered.evidence, clawhubToolchainSha256 } }),
    ).toThrow("clawhubToolchainSha256 mismatch");
    expect(() => validate({ ...recovered, readProducerLock: () => Buffer.from("{}") })).toThrow(
      "missing clawhub",
    );
    expect(validate(recovered).bootstrapEvidence).toMatchObject({
      producerRunId: "32",
      producerWorkflowSha,
      parent: "31/1",
    });
    expect(() =>
      validate({ ...recovered, evidence: { ...recovered.evidence, parent: "30/1" } }),
    ).toThrow("recovery tuple");
    expect(() =>
      validate({
        ...recovered,
        packageArtifact: { ...recovered.packageArtifact, workflow_run: workflowRun },
      }),
    ).toThrow("different workflow run");
    expect(() =>
      validate({ ...recovered, evidence: { ...recovered.evidence, schemaVersion: 2 } }),
    ).toThrow("schema or mode");
  });

  it("rejects drift in the immutable bootstrap publication binding", () => {
    const packageEvidence = expectDefined(
      evidence.packages[0],
      "first beta release package evidence",
    );
    const cases: [Parameters<typeof validate>[0], string][] = [
      [{ run: { ...run, head_branch: "release/2026.7.1" } }, "not dispatched from trusted main"],
      [
        { run: { ...run, path: ".github/workflows/not-plugin-clawhub-new.yml" } },
        "unexpected workflow path",
      ],
      [{ evidence: { ...evidence, targetSha: "e".repeat(40) } }, "target SHA mismatch"],
      [{ expectedPackages: ["@openclaw/other"] }, "requested package set mismatch"],
      [
        { readbackArtifact: { ...readbackArtifact, name: "clawhub-bootstrap-readback-34-1" } },
        "does not bind the run attempt",
      ],
      [
        { evidence: { ...evidence, terminalRunAttempt: "1" } },
        "readback evidence run tuple mismatch",
      ],
      [
        { evidence: { ...evidence, producerRunAttempt: "3" } },
        "producer attempt is newer than its terminal attempt",
      ],
      [
        {
          packageArtifact: {
            ...packageArtifact,
            name: `clawhub-bootstrap-${releaseSha.slice(0, 12)}-34-2`,
          },
          evidence: {
            ...evidence,
            artifactName: `clawhub-bootstrap-${releaseSha.slice(0, 12)}-34-2`,
          },
        },
        "package artifact name does not bind the target and attempt",
      ],
      [
        { packageArtifact: { ...packageArtifact, digest: `sha256:${"e".repeat(64)}` } },
        "package artifact digest mismatch",
      ],
      [
        {
          evidence: {
            ...evidence,
            packages: [
              {
                ...packageEvidence,
                artifactMetadata: {
                  ...packageEvidence.artifactMetadata,
                  npmIntegrity: "sha512-different",
                },
              },
            ],
          },
        },
        "artifact metadata does not match downloaded bytes",
      ],
      [
        { evidence: { ...evidence, clawhubToolchainSha256: "e".repeat(64) } },
        "clawhubToolchainSha256 mismatch",
      ],
    ];
    for (const [overrides, error] of cases) {
      expect(() => validate(overrides)).toThrow(error);
    }
  });
});

describe("downloadClawHubBootstrapReadback", () => {
  const workflowSha = "b".repeat(40);
  const run = {
    id: 34,
    name: "Plugin ClawHub New",
    event: "workflow_dispatch",
    head_branch: "main",
    head_sha: workflowSha,
    path: ".github/workflows/plugin-clawhub-new.yml@refs/heads/main",
    run_attempt: 2,
    status: "completed",
    conclusion: "success",
  };
  const workflowAttempt = {
    id: 34,
    run_attempt: 2,
    head_sha: workflowSha,
    head_branch: "main",
    event: "workflow_dispatch",
    path: ".github/workflows/plugin-clawhub-new.yml",
    status: "completed",
    conclusion: "success",
    repository: { full_name: "openclaw/openclaw" },
    head_repository: { full_name: "openclaw/openclaw" },
  };

  function createFixture(
    archive: Buffer,
    overrides: {
      artifactMetadata?: Record<string, unknown>;
      workflowAttempt?: Record<string, unknown>;
    } = {},
  ) {
    const readbackArtifact = {
      id: 45,
      name: "clawhub-bootstrap-readback-34-2",
      digest: `sha256:${sha256(archive)}`,
      size_in_bytes: archive.length,
      expired: false,
      workflow_run: {
        id: 34,
        head_branch: "main",
        head_sha: workflowSha,
      },
    };
    const artifactMetadata = {
      ...readbackArtifact,
      ...overrides.artifactMetadata,
    };
    const attemptMetadata = {
      ...workflowAttempt,
      ...overrides.workflowAttempt,
    };
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith("/actions/artifacts/45")) {
        return Response.json(artifactMetadata);
      }
      if (url.endsWith("/actions/runs/34/attempts/2")) {
        return Response.json(attemptMetadata);
      }
      if (url.endsWith("/actions/artifacts/45/zip")) {
        return new Response(archive as unknown as BodyInit, {
          headers: { "content-length": String(archive.length) },
        });
      }
      throw new Error(`unexpected request: ${url}`);
    });
    return { fetchImpl, readbackArtifact };
  }

  async function download(
    archive: Buffer,
    overrides?: Parameters<typeof createFixture>[1],
  ): Promise<{
    result: Awaited<ReturnType<typeof downloadClawHubBootstrapReadback>>;
    requests: number;
  }> {
    const fixture = createFixture(archive, overrides);
    const result = await downloadClawHubBootstrapReadback({
      repo: "openclaw/openclaw",
      runId: "34",
      run,
      readbackArtifact: fixture.readbackArtifact,
      token: "test-token",
      fetchImpl: fixture.fetchImpl,
      retryAttempts: 1,
      retryDelayMs: 1,
      timeoutMs: 1_000,
    });
    return { result, requests: fixture.fetchImpl.mock.calls.length };
  }

  it("downloads one exact readback file from the bound successful main attempt", async () => {
    const evidence = { schemaVersion: 2, targetSha: "a".repeat(40) };
    const archive = createStoredZip([
      {
        name: "clawhub-bootstrap-readback.json",
        bytes: Buffer.from(JSON.stringify(evidence)),
      },
    ]);

    await expect(download(archive)).resolves.toEqual({
      result: {
        value: evidence,
        archiveSha256: sha256(archive),
      },
      requests: 3,
    });
  });

  it("rejects stale live artifact and workflow-attempt metadata", async () => {
    const archive = createStoredZip([
      {
        name: "clawhub-bootstrap-readback.json",
        bytes: Buffer.from("{}"),
      },
    ]);

    await expect(
      download(archive, {
        artifactMetadata: { digest: `sha256:${"c".repeat(64)}` },
      }),
    ).rejects.toThrow("artifact metadata does not match the immutable publication tuple");
    await expect(
      download(archive, {
        workflowAttempt: { run_attempt: 1 },
      }),
    ).rejects.toThrow("workflow run does not match the immutable publication tuple");
  });

  it("rejects hostile or expanded readback inventories through the shared ZIP policy", async () => {
    const hostileArchives = [
      createStoredZip([{ name: "../clawhub-bootstrap-readback.json", bytes: Buffer.from("{}") }]),
      createStoredZip([
        { name: "clawhub-bootstrap-readback.json", bytes: Buffer.from("{}") },
        { name: "extra.json", bytes: Buffer.from("{}") },
      ]),
    ];

    for (const archive of hostileArchives) {
      await expect(download(archive)).rejects.toThrow(/(?:Unsafe ZIP entry|Actions artifact ZIP)/u);
    }
  });
});

describe("parseNpmViewFields", () => {
  it("accepts nested npm view JSON", () => {
    expect(
      parseNpmViewFields(
        JSON.stringify({
          version: "2026.5.10-beta.3",
          "dist-tags": { beta: "2026.5.10-beta.3" },
          dist: {
            integrity: "sha512-test",
            tarball: "https://registry.example/openclaw.tgz",
          },
        }),
        "beta",
      ),
    ).toEqual({
      version: "2026.5.10-beta.3",
      distTagVersion: "2026.5.10-beta.3",
      integrity: "sha512-test",
      tarball: "https://registry.example/openclaw.tgz",
    });
  });
});

describe("runNpmViewWithRetry", () => {
  it("retries transient registry failures with online metadata reads", async () => {
    const calls: string[][] = [];
    const delays: number[] = [];

    await expect(
      runNpmViewWithRetry(["view", "openclaw@2026.5.10-beta.3", "version", "--json"], {
        attempts: 3,
        delay: async (delayMs) => {
          delays.push(delayMs);
        },
        run: (args) => {
          calls.push(args);
          if (calls.length < 3) {
            throw Object.assign(new Error("npm registry has not propagated the release yet"), {
              code: "E404",
            });
          }
          return '"2026.5.10-beta.3"';
        },
      }),
    ).resolves.toBe('"2026.5.10-beta.3"');

    expect(calls).toHaveLength(3);
    expect(calls.every((args) => args.at(-1) === "--prefer-online")).toBe(true);
    expect(delays).toEqual([10000, 10000]);
  });

  it.each([
    { timeout: undefined, elapsed: 600_000, succeeds: true },
    { timeout: "25000", elapsed: 25_000, succeeds: false },
  ])(
    "honors the npm readback deadline (timeout=$timeout)",
    async ({ timeout, elapsed, succeeds }) => {
      vi.useFakeTimers();
      if (timeout !== undefined) {
        vi.stubEnv("OPENCLAW_NPM_READBACK_TIMEOUT_MS", timeout);
      }
      const started = Date.now();
      let reads = 0;
      const run = vi.fn(() => {
        reads += 1;
        if (!succeeds || Date.now() - started < elapsed) {
          throw Object.assign(new Error("not visible"), { code: "E404" });
        }
        return "2026.5.10";
      });
      const result = runNpmViewWithRetry(["view", "openclaw@2026.5.10", "version"], { run });
      const verified = succeeds
        ? expect(result).resolves.toBe("2026.5.10")
        : expect(result).rejects.toThrow("Retry readback, not publication.");
      await vi.advanceTimersByTimeAsync(elapsed);
      await verified;
      if (succeeds) {
        expect(reads).toBe(61);
      } else {
        expect(run).toHaveBeenCalledTimes(3);
      }
    },
  );

  it("fails a timed-out npm read after one attempt and reaps the child", async () => {
    const delay = vi.fn(async () => {});
    let calls = 0;
    let timeoutError: CommandError | undefined;
    const result = runNpmViewWithRetry(["view", "openclaw", "version"], {
      attempts: 3,
      delay,
      run: () => {
        calls += 1;
        try {
          return runReleaseVerifierCommand(
            testNodeExecPath,
            ["-e", "process.stdout.write(String(process.pid)); setInterval(() => {}, 1000)"],
            { timeoutMs: 5_000 },
          );
        } catch (error) {
          timeoutError = error as CommandError;
          throw error;
        }
      },
    });
    await expect(result).rejects.toMatchObject({ code: "ETIMEDOUT", signal: "SIGKILL" });
    expect(calls).toBe(1);
    expect(delay).not.toHaveBeenCalled();
    const observedTimeoutError = expectDefined(timeoutError, "timeout command error");
    const childPid = Number(observedTimeoutError.stdout?.trim());
    expect(Number.isInteger(childPid) && childPid > 0).toBe(true);
    expect(() => process.kill(childPid, 0)).toThrow();
  });
});

describe("runReleaseVerifierCommand", () => {
  it.each([
    { mode: "success", script: 'process.stdout.write("  release ready  \\n")', options: {} },
    {
      mode: "nonzero",
      script:
        'process.stdout.write("partial output"); process.stderr.write("failure detail"); process.exit(7)',
      options: {},
    },
    {
      mode: "buffer",
      script: 'process.stdout.write("x".repeat(4096))',
      options: { maxBufferBytes: 64 },
    },
  ])("preserves the bounded command result: $mode", ({ mode, script, options }) => {
    const run = () => runReleaseVerifierCommand(testNodeExecPath, ["-e", script], options);
    if (mode === "success") {
      expect(run()).toBe("release ready");
    } else {
      const error = captureCommandError(run);
      if (mode === "nonzero") {
        expect(error).toMatchObject({ status: 7 });
        expect(error.stdout).toContain("partial output");
        expect(error.stderr).toContain("failure detail");
      } else {
        expect(error.code).toBe("ENOBUFS");
        expect(error.stdout).toContain("x");
      }
    }
  });
});

describe("fetchStatusWithRetry", () => {
  it("cancels retryable and returned GET response bodies", async () => {
    vi.useFakeTimers();
    const canceled: string[] = [];
    const responses = [
      new Response(
        new ReadableStream<Uint8Array>({
          cancel() {
            canceled.push("retry");
          },
        }),
        { status: 500 },
      ),
      new Response(
        new ReadableStream<Uint8Array>({
          cancel() {
            canceled.push("final");
          },
        }),
        { status: 200 },
      ),
    ];
    const fetchImpl = vi.fn(async () => {
      const response = responses.shift();
      if (!response) {
        throw new Error("unexpected fetch call");
      }
      return response;
    });
    vi.stubGlobal("fetch", fetchImpl);

    const status = fetchStatusWithRetry("https://clawhub.test/api/v1/package", "GET");
    await vi.advanceTimersByTimeAsync(1000);

    await expect(status).resolves.toBe(200);
    expect(canceled).toEqual(["retry", "final"]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe("fetchJsonWithRetry", () => {
  it.each([
    "connection",
    "body",
    "rate limit",
    "invalid JSON",
    "client error",
    "TLS",
    "oversized",
    "streamed oversize",
  ])("recovers only transient reads: %s", async (mode) => {
    const delays: number[] = [];
    let requests = 0;
    let canceled = false;
    const result = fetchJsonWithRetry("https://clawhub.test/api/v1/package", {
      delay: async (delayMs) => {
        delays.push(delayMs);
      },
      fetchImpl: async () => {
        requests += 1;
        if (requests > 1) {
          return Response.json({ ok: true });
        }
        if (mode === "connection" || mode === "TLS") {
          throw new TypeError("fetch failed", {
            cause: { code: mode === "TLS" ? "CERT_HAS_EXPIRED" : "ECONNRESET" },
          });
        }
        if (mode === "body") {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.error(
                  new TypeError("terminated", { cause: { code: "UND_ERR_SOCKET" } }),
                );
              },
            }),
          );
        }
        if (mode === "invalid JSON") {
          return new Response("{invalid");
        }
        if (mode === "streamed oversize") {
          return new Response("x".repeat(1048577));
        }
        if (mode === "oversized") {
          return new Response("{}", { headers: { "content-length": "1048577" } });
        }
        return new Response(
          new ReadableStream<Uint8Array>({
            cancel() {
              canceled = true;
            },
          }),
          { status: mode === "client error" ? 403 : 429, headers: { "retry-after": "7" } },
        );
      },
    });
    if (["connection", "body", "rate limit"].includes(mode)) {
      await expect(result).resolves.toEqual({ ok: true });
      expect(requests).toBe(2);
      expect(delays).toEqual([mode === "rate limit" ? 7000 : 1000]);
      if (mode === "rate limit") {
        expect(canceled).toBe(true);
      }
    } else {
      await expect(result).rejects.toThrow(
        mode === "invalid JSON"
          ? "invalid JSON"
          : mode === "TLS"
            ? "fetch failed"
            : mode === "oversized" || mode === "streamed oversize"
              ? "exceeded 1048576 bytes"
              : "returned HTTP 403",
      );
      expect(requests).toBe(1);
      expect(delays).toEqual([]);
    }
  });

  it("retains the request deadline through a successful response's stalled body", async () => {
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(controller.signal);
    let canceled = false;
    try {
      const result = fetchJsonWithRetry("https://clawhub.test/api/v1/package", {
        fetchImpl: async (_url, init) => {
          expect(init?.signal).toBe(controller.signal);
          return new Response(
            new ReadableStream<Uint8Array>({
              start(stream) {
                stream.enqueue(new TextEncoder().encode('{"partial":'));
                queueMicrotask(() => controller.abort(new Error("ClawHub body stopped")));
              },
              cancel() {
                canceled = true;
              },
            }),
          );
        },
        delay: async () => {
          throw new Error("terminal abort must not retry");
        },
      });
      await expect(result).rejects.toThrow("ClawHub body stopped");
      expect(canceled).toBe(true);
    } finally {
      timeout.mockRestore();
    }
  });
});
