import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { access, chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, IncomingMessage, type ClientRequest } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { Socket } from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { toErrorObject as toLintErrorObject } from "@openclaw/normalization-core/error-coercion";
import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanPackedOpenClawTarballs } from "../../scripts/lib/packed-openclaw-tarballs.mts";
import { resolveNpmRunner } from "../../scripts/npm-runner.mts";
import {
  assertExpectedSha256ForTest,
  cleanupPackageSourceWorktreeForTest,
  downloadUrl,
  findSingleTarballForTest,
  loadTrustedPackageSource,
  main,
  moveNewestPackedTarballForTest,
  parseArgs,
  readArtifactPackageCandidateMetadata,
  resolveNpmPackageCandidatePackRunner,
  runCommandForTest,
  validateOpenClawPackageSpec,
} from "../../scripts/resolve-openclaw-package-candidate.mts";
import { packToArchive } from "../../src/plugins/test-helpers/archive-fixtures.js";
import { reserveTestPortListener } from "../../src/test-utils/port-claims.js";
import { killPidIfAlive } from "../../src/test-utils/process-tree.js";
import {
  fixturePidBeforeSettlement,
  fixtureReceiptClientSource,
  openFixtureReceiptChannel,
  type FixtureReceiptChannel,
} from "../helpers/fixture-receipts.js";
import { isProcessAlive } from "../helpers/process-wait.js";
import { startProcessWatchdogFixture } from "../helpers/process-watchdog.js";
import { createDeferred, withinTest } from "../helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createRegistrySource, sha256, VERSION } from "./prepublish-plugin-registry.fixture.js";

vi.mock("node:https", () => ({ request: vi.fn() }));

beforeEach(() => {
  vi.mocked(httpsRequest)
    .mockReset()
    .mockImplementation(() => {
      throw new Error("unexpected package download request");
    });
});

const autoTempDirs = useAutoCleanupTempDirTracker((cleanup) => {
  beforeEach(({ onTestFinished }) => onTestFinished(cleanup));
});
let receipts: FixtureReceiptChannel;
beforeAll(async () => {
  receipts = await openFixtureReceiptChannel();
});
afterAll(async () => {
  await receipts.close();
});

async function waitForFixtureExit(pid: number, signal: AbortSignal) {
  while (isProcessAlive(pid)) {
    await delay(5, undefined, { signal }).catch((error: unknown) => {
      throw new Error(`process still alive: ${pid}`, { cause: error });
    });
  }
}

const trustedPackageSource = {
  allowPrivateNetwork: true,
  hosts: ["packages.internal"],
  id: "enterprise-artifactory",
  pathPrefixes: ["/artifactory/openclaw/"],
  ports: [8443],
  redirectHosts: ["packages.internal"],
};

type LookupAddress = { address: string; family: number };

function lookupAddresses(addresses: LookupAddress[]) {
  return async () => addresses;
}

function packageResponse(
  bytes: Uint8Array | null = new Uint8Array(),
  statusCode = 200,
  headers: IncomingMessage["headers"] = {},
) {
  const response = new IncomingMessage(new Socket());
  response.statusCode = statusCode;
  response.headers = headers;
  if (bytes !== null) {
    response.push(bytes);
    response.complete = true;
    response.push(null);
  }
  return response;
}

function mockPackageRequests(
  respond: (url: URL, options: RequestOptions) => IncomingMessage | undefined,
) {
  vi.mocked(httpsRequest).mockImplementation(((
    url: URL,
    options: RequestOptions,
    callback: (response: IncomingMessage) => void,
  ) => {
    const request = new EventEmitter() as ClientRequest;
    request.end = () => {
      const response = respond(url, options);
      const abort = () => {
        const error = Object.assign(new Error("The operation was aborted"), {
          name: "AbortError",
          code: "ABORT_ERR",
        });
        request.emit("error", error);
        response?.destroy(error);
      };
      options.signal?.addEventListener("abort", abort, { once: true });
      response?.once("close", () => options.signal?.removeEventListener("abort", abort));
      if (response) {
        callback(response);
      }
      return request;
    };
    return request;
  }) as typeof httpsRequest);
}

async function missing(file: string): Promise<boolean> {
  return await access(file).then(
    () => false,
    () => true,
  );
}

async function createPackageTarball(
  dir: string,
  buildInfo?: string | { commit: string },
  version = "2026.8.1",
): Promise<string> {
  const root = path.join(dir, "package");
  await mkdir(path.join(root, "dist"), { recursive: true });
  await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "openclaw", version }));
  if (buildInfo !== undefined) {
    await writeFile(
      path.join(root, "dist", "build-info.json"),
      typeof buildInfo === "string" ? buildInfo : JSON.stringify(buildInfo),
    );
  }
  return await packToArchive({
    pkgDir: root,
    outDir: dir,
    outName: "openclaw.tgz",
  });
}

async function createArtifactFixture(
  prefix: string,
  {
    buildInfo,
    packageSourceSha,
    version,
  }: { buildInfo?: string | { commit: string }; packageSourceSha?: string; version?: string },
) {
  const dir = autoTempDirs.make(prefix);
  const artifactDir = path.join(dir, "artifact");
  const binDir = path.join(dir, "bin");
  const gitLog = path.join(dir, "git.log");
  const nodeLog = path.join(dir, "node.log");
  await mkdir(artifactDir);
  await mkdir(binDir);
  await createPackageTarball(artifactDir, buildInfo, version);
  if (packageSourceSha !== undefined) {
    await writeFile(
      path.join(artifactDir, "package-candidate.json"),
      JSON.stringify({ packageSourceSha }),
    );
  }
  await writeFile(
    path.join(binDir, "git"),
    `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_GIT_LOG"
exit 99
`,
  );
  await writeFile(
    path.join(binDir, "node"),
    `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_NODE_LOG"
exit 0
`,
  );
  await chmod(path.join(binDir, "git"), 0o755);
  await chmod(path.join(binDir, "node"), 0o755);
  return {
    artifactDir,
    args: ["--source", "artifact", "--artifact-dir", artifactDir],
    binDir,
    dir,
    gitLog,
    nodeLog,
    registryDir: path.join(dir, "registry"),
  };
}

async function withArtifactFixtureCommands<T>(
  fixture: Awaited<ReturnType<typeof createArtifactFixture>>,
  run: () => Promise<T>,
): Promise<T> {
  const previousPath = process.env.PATH;
  process.env.FAKE_GIT_LOG = fixture.gitLog;
  process.env.FAKE_NODE_LOG = fixture.nodeLog;
  process.env.PATH = `${fixture.binDir}:${previousPath}`;
  try {
    return await run();
  } finally {
    process.env.PATH = previousPath;
    delete process.env.FAKE_GIT_LOG;
    delete process.env.FAKE_NODE_LOG;
  }
}

describe("resolve-openclaw-package-candidate", () => {
  it("preflights package-acceptance ref candidates before dependency installation", () => {
    const script = readFileSync("scripts/resolve-openclaw-package-candidate.mts", "utf8");
    const refPackageBuild = script.slice(
      script.indexOf('if (options.source === "ref")'),
      script.indexOf('} else if (options.source === "npm")'),
    );
    const workflow = readFileSync(".github/workflows/package-acceptance.yml", "utf8");

    expect(workflow).toContain('--source "$SOURCE"');
    expect(workflow).toContain("PACKAGE_REF: ${{ inputs.package_ref }}");
    expect(refPackageBuild).toContain("validatePackageSourceDir(packageSource.sourceDir");
    expect(refPackageBuild.indexOf("validatePackageSourceDir")).toBeLessThan(
      refPackageBuild.indexOf("installPackageSourceDeps"),
    );
    expect(refPackageBuild).toContain('"scripts/package-openclaw-for-docker.mjs"');
    expect(refPackageBuild).toContain('"--allow-unreleased-changelog"');
  });

  it("accepts only OpenClaw release package specs for npm candidates", () => {
    for (const spec of [
      "openclaw@beta",
      "openclaw@extended-stable",
      "openclaw@latest",
      "openclaw@2026.4.27",
      "openclaw@2026.4.27-1",
      "openclaw@2026.4.27-beta.2",
      "openclaw@2026.4.27-alpha.2",
    ]) {
      expect(validateOpenClawPackageSpec(spec), spec).toBeUndefined();
    }

    expect(() => validateOpenClawPackageSpec("openclaw@alpha")).toThrow(
      "Alpha releases are retired;",
    );
    for (const spec of [
      "@evil/openclaw@1.0.0",
      "openclaw@canary",
      "openclaw@2026.04.27",
      "openclaw@npm:other-package",
      "openclaw@file:../other-package.tgz",
    ]) {
      expect(() => validateOpenClawPackageSpec(spec), spec).toThrow(
        "package_spec must be openclaw@beta",
      );
    }
  });

  it("rejects package candidate output names that escape the output directory", () => {
    for (const outputName of [
      "../openclaw-current.tgz",
      "nested/openclaw-current.tgz",
      "openclaw-current.zip",
      ".openclaw-current.tgz",
    ]) {
      expect(() => parseArgs(["--output-name", outputName])).toThrow(
        `--output-name must be a tarball filename, not a path: ${outputName}`,
      );
    }

    expect(parseArgs(["--output-name", "openclaw-current.tar.gz"]).outputName).toBe(
      "openclaw-current.tar.gz",
    );
  });

  it("downloads a fresh OpenClaw candidate without changing other package cooldowns", async () => {
    const dir = autoTempDirs.make("openclaw-package-cooldown-");
    const outputDir = path.join(dir, "output");
    await mkdir(outputDir);
    const tarball = await readFile(await createPackageTarball(path.join(dir, "source")));
    const publishedAt = new Date().toISOString();
    const registry = await reserveTestPortListener({
      offsets: [0],
      createListener: () =>
        createServer((request, response) => {
          if (request.url?.endsWith(".tgz")) {
            response.end(tarball);
            return;
          }
          const name = request.url === "/openclaw" ? "openclaw" : "unrelated-package";
          response.setHeader("content-type", "application/json");
          response.end(
            JSON.stringify({
              name,
              "dist-tags": { latest: "2026.8.1" },
              time: { "2026.8.1": publishedAt },
              versions: {
                "2026.8.1": {
                  name,
                  version: "2026.8.1",
                  dist: { tarball: "http://" + request.headers.host + "/package.tgz" },
                },
              },
            }),
          );
        }),
    });
    try {
      const address = registry.listener.address();
      if (!address || typeof address === "string") {
        throw new Error("Expected TCP registry");
      }
      const env = {
        ...process.env,
        npm_config_registry: "http://127.0.0.1:" + address.port,
        npm_config_cache: path.join(dir, "cache"),
        npm_config_min_release_age: "7",
        npm_config_fetch_retries: "0",
      };
      const runner = resolveNpmPackageCandidatePackRunner("openclaw@2026.8.1", outputDir);
      await runCommandForTest(runner.command, runner.args, { capture: true, env });
      await expect(readFile(path.join(outputDir, "openclaw-2026.8.1.tgz"))).resolves.toEqual(
        tarball,
      );
      const unrelated = resolveNpmRunner({
        npmArgs: [
          "pack",
          "unrelated-package@2026.8.1",
          "--ignore-scripts",
          "--pack-destination",
          outputDir,
        ],
      });
      await expect(
        runCommandForTest(unrelated.command, unrelated.args, { capture: true, env }),
      ).rejects.toThrow("ETARGET");
    } finally {
      try {
        await registry.releaseListener();
      } finally {
        await registry.claim.release();
      }
    }
  });

  it("keeps the first packed identity when a moving npm tag changes", async () => {
    const dir = autoTempDirs.make("openclaw-package-moving-tag-");
    const binDir = path.join(dir, "bin");
    const outputDir = path.join(dir, "output");
    const firstTarball = await createPackageTarball(path.join(dir, "first"), undefined, "2026.8.1");
    const secondTarball = await createPackageTarball(
      path.join(dir, "second"),
      undefined,
      "2026.9.1",
    );
    const countPath = path.join(dir, "pack-count");
    await mkdir(binDir);
    await writeFile(
      path.join(binDir, "npm"),
      `#!/bin/sh
set -e
count="$(cat "$FAKE_PACK_COUNT" 2>/dev/null || printf 0)"
count=$((count + 1))
printf '%s' "$count" > "$FAKE_PACK_COUNT"
source="$FAKE_FIRST_TARBALL"
version=2026.8.1
if [ "$count" -gt 1 ]; then
  source="$FAKE_SECOND_TARBALL"
  version=2026.9.1
fi
cp "$source" "$FAKE_PACK_OUTPUT/openclaw-$version.tgz"
printf '[{"filename":"openclaw-%s.tgz"}]\\n' "$version"
`,
    );
    await chmod(path.join(binDir, "npm"), 0o755);
    await mkdir(outputDir);
    const runner = resolveNpmPackageCandidatePackRunner("openclaw@beta", outputDir, {
      env: {
        ...process.env,
        FAKE_FIRST_TARBALL: firstTarball,
        FAKE_PACK_COUNT: countPath,
        FAKE_PACK_OUTPUT: outputDir,
        FAKE_SECOND_TARBALL: secondTarball,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
      },
      execPath: path.join(binDir, "node"),
      existsSync: () => false,
      platform: process.platform,
    });

    const packOutput = await runCommandForTest(runner.command, runner.args, {
      capture: true,
      env: runner.env,
      timeoutMs: Number.MAX_SAFE_INTEGER,
      killAfterMs: Number.MAX_SAFE_INTEGER,
    });
    const candidate = await moveNewestPackedTarballForTest(
      outputDir,
      packOutput,
      "openclaw-current.tgz",
    );
    const packageJson = await new Promise<string>((resolve, reject) => {
      execFile("tar", ["-xOf", candidate, "package/package.json"], (error, stdout) => {
        if (error) {
          reject(toLintErrorObject(error, "Non-Error rejection"));
          return;
        }
        resolve(stdout);
      });
    });

    expect(JSON.parse(packageJson)).toMatchObject({ name: "openclaw", version: "2026.8.1" });
    await expect(readFile(countPath, "utf8")).resolves.toBe("1");
  });

  it("reads npm 12 name-keyed package candidate filenames", async () => {
    const dir = autoTempDirs.make("openclaw-package-npm-pack-");
    await writeFile(path.join(dir, "openclaw-2026.6.17.tgz"), "package");

    await expect(
      moveNewestPackedTarballForTest(
        dir,
        JSON.stringify({ openclaw: { filename: "openclaw-2026.6.17.tgz" } }),
        "openclaw-current.tgz",
      ),
    ).resolves.toBe(path.join(dir, "openclaw-current.tgz"));
  });

  it("rejects path-like npm pack filenames instead of renaming outside the output directory", async () => {
    const dir = autoTempDirs.make("openclaw-package-npm-pack-");

    const unsafeFilenames = [
      "../openclaw-2026.6.17.tgz",
      "nested/openclaw-2026.6.17.tgz",
      "nested\\openclaw-2026.6.17.tgz",
      "/tmp/openclaw-2026.6.17.tgz",
      "C:\\temp\\openclaw-2026.6.17.tgz",
      "openclaw-2026.6.17.tar.gz",
    ];

    for (const filename of unsafeFilenames) {
      await expect(
        moveNewestPackedTarballForTest(dir, JSON.stringify([{ filename }]), "openclaw-current.tgz"),
      ).rejects.toThrow("npm pack reported unsafe OpenClaw tarball filename");
    }
  });

  it("rejects unsafe text npm pack filenames instead of using loose stdout fallback", async () => {
    const dir = autoTempDirs.make("openclaw-package-npm-pack-");
    await writeFile(path.join(dir, "openclaw-2026.6.17.tgz"), "safe fallback");

    for (const filename of ["../openclaw-2026.6.17.tgz", "C:openclaw-2026.6.17.tgz"]) {
      await expect(
        moveNewestPackedTarballForTest(
          dir,
          ["npm notice", filename].join("\n"),
          "openclaw-current.tgz",
        ),
      ).rejects.toThrow("npm pack reported unsafe OpenClaw tarball filename");
    }
  });

  it("cleans stale package tarballs before npm fallback scanning", async () => {
    const dir = autoTempDirs.make("openclaw-package-npm-pack-stale-");
    await writeFile(path.join(dir, "openclaw-9999.1.1.tgz"), "stale");
    await writeFile(path.join(dir, "openclaw-C:evil.tgz"), "unsafe");

    await cleanPackedOpenClawTarballs(dir);
    await writeFile(path.join(dir, "openclaw-2026.6.17.tgz"), "current");

    await expect(
      moveNewestPackedTarballForTest(dir, "npm notice\n", "openclaw-current.tgz"),
    ).resolves.toBe(path.join(dir, "openclaw-current.tgz"));
    await expect(missing(path.join(dir, "openclaw-9999.1.1.tgz"))).resolves.toBe(true);
    await expect(readFile(path.join(dir, "openclaw-C:evil.tgz"), "utf8")).resolves.toBe("unsafe");
    await expect(readFile(path.join(dir, "openclaw-current.tgz"), "utf8")).resolves.toBe("current");
  });

  it("bounds captured command stderr tails on failures", async () => {
    await expect(
      runCommandForTest(
        process.execPath,
        [
          "-e",
          [
            "const fs = require('node:fs');",
            "fs.writeSync(2, 'old ' + 'x'.repeat(9 * 1024 * 1024));",
            "fs.writeSync(2, 'recent failure');",
            "process.exit(7);",
          ].join(""),
        ],
        { capture: true },
      ),
    ).rejects.toThrow(
      /failed with 7\n\[output truncated \d+ chars; showing tail\][\s\S]*recent failure/u,
    );
  });

  it("rejects truncated captured stdout instead of parsing partial command output", async () => {
    await expect(
      runCommandForTest(
        process.execPath,
        ["-e", "require('node:fs').writeSync(1, 'x'.repeat(9 * 1024 * 1024));"],
        { capture: true },
      ),
    ).rejects.toThrow(/produced more than \d+ captured stdout chars/u);
  });

  it.for([
    {
      name: "kills timed-out package runner process groups",
      kind: "forced",
      timeoutMs: 500,
      killAfterMs: 25,
      cleanupDelayMs: 0,
    },
    {
      name: "clamps oversized package runner kill grace before scheduling",
      kind: "grace",
      timeoutMs: 500,
      killAfterMs: Number.MAX_SAFE_INTEGER,
      cleanupDelayMs: 75,
    },
    {
      name: "rejects timed-out package runner commands when descendants exit cleanly",
      kind: "clean",
      timeoutMs: 250,
      killAfterMs: 250,
      cleanupDelayMs: 25,
    },
  ])(
    "$name",
    async ({ kind, timeoutMs, killAfterMs, cleanupDelayMs }, { signal, onTestFinished }) => {
      if (process.platform === "win32") {
        return;
      }
      const dir = autoTempDirs.make(`openclaw-package-runner-${kind}-`);
      const childPidPath = path.join(dir, "child.pid");
      const cleanupPath = path.join(dir, "child.cleanup");
      const childScript = [
        fixtureReceiptClientSource(receipts.endpoint),
        "import fs from 'node:fs';",
        kind === "forced"
          ? "process.on('SIGTERM', () => {});"
          : `process.on('SIGTERM', () => { setTimeout(() => { fs.writeFileSync(${JSON.stringify(cleanupPath)}, 'clean'); process.exit(0); }, ${cleanupDelayMs}); });`,
        "setInterval(() => {}, 1000);",
        `fs.writeFileSync(${JSON.stringify(childPidPath)}, String(process.pid));`,
        `sendReceipt(${JSON.stringify(childPidPath)}, 'ready');`,
      ].join("\n");
      const parentScript = [
        "const { spawn } = require('node:child_process');",
        ...(kind === "clean" ? ["process.on('SIGTERM', () => process.exit(0));"] : []),
        `spawn(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(childScript)}], { stdio: 'ignore' });`,
        "setInterval(() => {}, 1000);",
      ].join("\n");
      const args =
        kind === "grace" ? ["--input-type=module", "-e", childScript] : ["-e", parentScript];
      let command!: ReturnType<typeof runCommandForTest>;
      const releaseAndWait = startProcessWatchdogFixture(() =>
        expect(
          (command = runCommandForTest(process.execPath, args, { killAfterMs, timeoutMs })),
        ).rejects.toThrow(new RegExp(`timed out after ${timeoutMs}ms`, "u")),
      );
      const killSpy = kind === "forced" ? vi.spyOn(process, "kill") : undefined;
      let childPid: number | undefined;
      let cleanupPending: Promise<void> | undefined;
      const cleanup = () =>
        (cleanupPending ??= (async () => {
          try {
            await releaseAndWait();
          } finally {
            killSpy?.mockRestore();
            if (childPid !== undefined) {
              killPidIfAlive(childPid);
              await waitForFixtureExit(childPid, signal);
            }
          }
        })());
      onTestFinished(cleanup);
      try {
        childPid = await withinTest(
          fixturePidBeforeSettlement(receipts, childPidPath, command),
          signal,
        );
        if (kind === "forced") {
          expect(isProcessAlive(childPid)).toBe(true);
        }
        await withinTest(releaseAndWait(), signal);
        if (kind === "forced") {
          expect(killSpy).toHaveBeenCalledWith(expect.any(Number), "SIGKILL");
        } else {
          expect(readFileSync(cleanupPath, "utf8")).toBe("clean");
        }
        if (kind === "grace") {
          expect(isProcessAlive(childPid)).toBe(false);
        } else {
          await waitForFixtureExit(childPid, signal);
        }
      } finally {
        await cleanup();
      }
    },
  );

  it("forwards external termination to package runner process groups", async ({
    signal,
    onTestFinished,
  }) => {
    if (process.platform === "win32") {
      return;
    }

    const dir = autoTempDirs.make("openclaw-package-runner-signal-");
    const childPidPath = path.join(dir, "child.pid");
    const killPath = path.join(dir, "child.kill");
    const scriptUrl = pathToFileURL(
      path.resolve("scripts/resolve-openclaw-package-candidate.mts"),
    ).href;
    const childScript = [
      fixtureReceiptClientSource(receipts.endpoint),
      "import fs from 'node:fs';",
      "process.on('SIGTERM', () => {});",
      "setInterval(() => {}, 1000);",
      `fs.writeFileSync(${JSON.stringify(childPidPath)}, String(process.pid));`,
      `sendReceipt(${JSON.stringify(childPidPath)}, 'ready');`,
    ].join("\n");
    const parentScript = [
      "const { spawn } = require('node:child_process');",
      `spawn(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(childScript)}], { stdio: 'ignore' });`,
      "setInterval(() => {}, 1000);",
    ].join("\n");
    const runnerScript = [
      "import fs from 'node:fs';",
      "const kill = process.kill.bind(process);",
      "process.kill = (pid, signal) => {",
      "  const result = kill(pid, signal);",
      `  if (signal === 'SIGKILL') fs.writeFileSync(${JSON.stringify(killPath)}, signal);`,
      "  return result;",
      "};",
      `const { runCommandForTest } = await import(${JSON.stringify(scriptUrl)});`,
      `await runCommandForTest(process.execPath, ['-e', ${JSON.stringify(parentScript)}], { timeoutMs: 60000 });`,
    ].join("\n");
    const runner = spawn(process.execPath, ["--input-type=module", "-e", runnerScript], {
      cwd: process.cwd(),
      stdio: ["ignore", "ignore", "pipe"],
    });
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        runner.once("error", reject);
        runner.once("close", (code, exitSignal) => resolve({ code, signal: exitSignal }));
      },
    );
    let childPid: number | undefined;
    let cleanupPending: Promise<void> | undefined;
    const cleanup = () =>
      (cleanupPending ??= (async () => {
        try {
          if (runner.pid && isProcessAlive(runner.pid)) {
            runner.kill("SIGTERM");
            try {
              await closed;
            } finally {
              if (isProcessAlive(runner.pid)) {
                runner.kill("SIGKILL");
                await closed;
              }
            }
          }
        } finally {
          if (childPid !== undefined) {
            killPidIfAlive(childPid);
            await waitForFixtureExit(childPid, signal);
          }
        }
      })());
    onTestFinished(cleanup);
    try {
      childPid = await withinTest(
        fixturePidBeforeSettlement(receipts, childPidPath, closed),
        signal,
      );
      expect(isProcessAlive(childPid)).toBe(true);
      runner.kill("SIGTERM");
      await expect(withinTest(closed, signal)).resolves.toEqual({ signal: null, code: 143 });
      expect(readFileSync(killPath, "utf8")).toBe("SIGKILL");
      await waitForFixtureExit(childPid, signal);
    } finally {
      await cleanup();
    }
  });

  it("fails successful ref candidates when package source worktree cleanup fails", async () => {
    await expect(
      cleanupPackageSourceWorktreeForTest("/tmp/openclaw-package-source-stuck", {
        runImpl: async () => {
          throw new Error("worktree remove denied");
        },
      }),
    ).rejects.toThrow("worktree remove denied");
  });

  it("preserves original ref candidate failures when worktree cleanup also fails", async () => {
    const warnings: string[] = [];

    await expect(
      cleanupPackageSourceWorktreeForTest("/tmp/openclaw-package-source-stuck", {
        consoleError: (message: string) => warnings.push(message),
        resolveError: new Error("package build failed"),
        runImpl: async () => {
          throw new Error("worktree remove denied");
        },
      }),
    ).resolves.toBeUndefined();
    expect(warnings).toEqual([
      "warning: failed to remove temporary package source worktree /tmp/openclaw-package-source-stuck: worktree remove denied",
    ]);
  });

  it("loads named trusted package URL source policies", async () => {
    const dir = autoTempDirs.make("openclaw-trusted-package-source-");
    const policy = path.join(dir, "trusted-sources.json");
    await writeFile(
      policy,
      JSON.stringify({
        schemaVersion: 1,
        sources: {
          "enterprise-artifactory": {
            allowPrivateNetwork: true,
            hosts: ["packages.internal"],
            pathPrefixes: ["/artifactory/openclaw/"],
            ports: [443, 8443],
            redirectHosts: ["packages.internal", "mirror.internal"],
          },
        },
      }),
    );

    await expect(loadTrustedPackageSource("enterprise-artifactory", policy)).resolves.toEqual({
      allowPrivateNetwork: true,
      auth: undefined,
      hosts: ["packages.internal"],
      id: "enterprise-artifactory",
      pathPrefixes: ["/artifactory/openclaw/"],
      ports: [443, 8443],
      redirectHosts: ["packages.internal", "mirror.internal"],
    });
    await expect(loadTrustedPackageSource("missing", policy)).rejects.toThrow(
      "Unknown trusted package source: missing",
    );
  });

  it("rejects loose trusted package source port values", async () => {
    const dir = autoTempDirs.make("openclaw-trusted-package-source-");
    const policy = path.join(dir, "trusted-sources.json");
    const ports = [
      ["exponent", "1e3"],
      ["fractional", 443.5],
      ["hex", "0x1bb"],
    ] as const;
    await writeFile(
      policy,
      JSON.stringify({
        schemaVersion: 1,
        sources: Object.fromEntries(
          ports.map(([name, port]) => [
            name,
            {
              hosts: ["packages.example"],
              pathPrefixes: ["/openclaw/"],
              ports: [port],
            },
          ]),
        ),
      }),
    );
    for (const [name] of ports) {
      await expect(loadTrustedPackageSource(name, policy)).rejects.toThrow(
        `trusted package source ${name} has invalid ports`,
      );
    }
  });

  it("rejects unsafe package_url downloads before requesting private targets", async () => {
    const target = path.join(autoTempDirs.make("openclaw-package-download-"), "openclaw.tgz");
    for (const [url, address, family, error] of [
      ["http://packages.example/openclaw.tgz", "93.184.216.34", 4, "package_url must use https"],
      [
        "https://user@packages.example/openclaw.tgz",
        "93.184.216.34",
        4,
        "package_url must not include credentials",
      ],
      ["https://localhost/openclaw.tgz", "127.0.0.1", 4, /private\/internal\/special-use/iu],
      [
        "https://packages.example/openclaw.tgz",
        "10.0.0.8",
        4,
        /resolves to private\/internal\/special-use/iu,
      ],
      [
        "https://packages.example/openclaw.tgz",
        "64:ff9b::a9fe:a9fe",
        6,
        /resolves to private\/internal\/special-use/iu,
      ],
    ] as const) {
      await expect(
        downloadUrl(url, target, {
          lookupHost: lookupAddresses([{ address, family }]),
        }),
      ).rejects.toThrow(error);
    }
    expect(httpsRequest).not.toHaveBeenCalled();
  });

  it("allows private package_url downloads only through an explicit trusted source policy", async () => {
    const target = path.join(autoTempDirs.make("openclaw-package-download-"), "openclaw.tgz");
    const url = "https://packages.internal:8443/artifactory/openclaw/openclaw.tgz";
    const pinnedLookup = createDeferred<unknown>();
    mockPackageRequests((requestedUrl, options) => {
      expect(requestedUrl.toString()).toBe(url);
      options.lookup!(requestedUrl.hostname, { all: true }, (error, addresses) => {
        if (error) {
          pinnedLookup.reject(error);
        } else {
          pinnedLookup.resolve(addresses);
        }
      });
      return packageResponse(new Uint8Array([4, 5, 6]), 200, { "content-length": "3" });
    });
    const options = {
      lookupHost: lookupAddresses([{ address: "203.0.113.8", family: 4 }]),
      maxBytes: 3,
      trustedSource: trustedPackageSource,
    };
    await downloadUrl(url, target, options);
    await expect(pinnedLookup.promise).resolves.toEqual([{ address: "203.0.113.8", family: 4 }]);
    await expect(readFile(target)).resolves.toEqual(Buffer.from([4, 5, 6]));
    await expect(
      downloadUrl("https://evil.internal:8443/artifactory/openclaw/openclaw.tgz", target, options),
    ).rejects.toThrow("is not allowed by trusted package source enterprise-artifactory");
    await expect(
      downloadUrl("https://packages.internal:8443/other/openclaw.tgz", target, options),
    ).rejects.toThrow("path is not allowed by trusted package source enterprise-artifactory");
    expect(httpsRequest).toHaveBeenCalledTimes(1);
  });

  it("matches trusted package_url path prefixes on path segment boundaries", async () => {
    const target = path.join(autoTempDirs.make("openclaw-package-download-"), "openclaw.tgz");
    mockPackageRequests(() => packageResponse(new Uint8Array([1, 2, 3])));
    const options = {
      lookupHost: lookupAddresses([{ address: "203.0.113.8", family: 4 }]),
      maxBytes: 3,
      trustedSource: { ...trustedPackageSource, pathPrefixes: ["/artifactory/openclaw"] },
    };
    await downloadUrl(
      "https://packages.internal:8443/artifactory/openclaw/pkg.tgz",
      target,
      options,
    );
    await expect(
      downloadUrl(
        "https://packages.internal:8443/artifactory/openclaw-malicious/pkg.tgz",
        target,
        options,
      ),
    ).rejects.toThrow("path is not allowed by trusted package source enterprise-artifactory");
    expect(httpsRequest).toHaveBeenCalledTimes(1);
  });

  it("keeps trusted package_url redirects inside the named source policy", async () => {
    const target = path.join(autoTempDirs.make("openclaw-package-download-"), "openclaw.tgz");
    mockPackageRequests(() =>
      packageResponse(undefined, 302, {
        location: "https://metadata.internal:8443/artifactory/openclaw/pwn.tgz",
      }),
    );
    await expect(
      downloadUrl("https://packages.internal:8443/artifactory/openclaw/openclaw.tgz", target, {
        lookupHost: lookupAddresses([{ address: "10.0.0.8", family: 4 }]),
        trustedSource: trustedPackageSource,
      }),
    ).rejects.toThrow("is not allowed by trusted package source enterprise-artifactory");
    expect(httpsRequest).toHaveBeenCalledTimes(1);
  });

  it("does not forward trusted package auth headers to redirect hosts", async () => {
    const target = path.join(autoTempDirs.make("openclaw-package-download-"), "openclaw.tgz");
    const previousToken = process.env.OPENCLAW_TRUSTED_PACKAGE_TOKEN;
    process.env.OPENCLAW_TRUSTED_PACKAGE_TOKEN = "token-123";
    const requestHeaders: Array<RequestOptions["headers"]> = [];
    mockPackageRequests((_url, options) => {
      requestHeaders.push(options.headers);
      return requestHeaders.length === 1
        ? packageResponse(undefined, 302, {
            location: "https://mirror.internal:8443/artifactory/openclaw/openclaw.tgz",
          })
        : packageResponse(new Uint8Array([4, 5, 6]), 200, { "content-length": "3" });
    });
    try {
      await downloadUrl(
        "https://packages.internal:8443/artifactory/openclaw/openclaw.tgz",
        target,
        {
          lookupHost: lookupAddresses([{ address: "10.0.0.8", family: 4 }]),
          maxBytes: 3,
          trustedSource: {
            ...trustedPackageSource,
            auth: { type: "bearer" },
            redirectHosts: ["packages.internal", "mirror.internal"],
          },
        },
      );
    } finally {
      if (previousToken === undefined) {
        delete process.env.OPENCLAW_TRUSTED_PACKAGE_TOKEN;
      } else {
        process.env.OPENCLAW_TRUSTED_PACKAGE_TOKEN = previousToken;
      }
    }
    expect(requestHeaders).toEqual([{ authorization: "Bearer token-123" }, undefined]);
    await expect(readFile(target)).resolves.toEqual(Buffer.from([4, 5, 6]));
  });

  it("validates redirects for package_url downloads", async () => {
    const target = path.join(autoTempDirs.make("openclaw-package-download-"), "openclaw.tgz");
    mockPackageRequests(() =>
      packageResponse(undefined, 302, {
        location: "https://169.254.169.254/latest/meta-data",
      }),
    );
    await expect(
      downloadUrl("https://packages.example/openclaw.tgz", target, {
        lookupHost: lookupAddresses([{ address: "93.184.216.34", family: 4 }]),
      }),
    ).rejects.toThrow(/private\/internal\/special-use/iu);
    expect(httpsRequest).toHaveBeenCalledTimes(1);
  });

  it("destroys redirect response bodies before following the next hop", async () => {
    const target = path.join(autoTempDirs.make("openclaw-package-download-"), "openclaw.tgz");
    const responses: IncomingMessage[] = [];
    mockPackageRequests(() => {
      expect(responses.every((response) => response.destroyed)).toBe(true);
      const response = packageResponse(null, 302, {
        location: "https://packages.example/redirected.tgz",
      });
      responses.push(response);
      return response;
    });
    await expect(
      downloadUrl("https://packages.example/openclaw.tgz", target, {
        lookupHost: lookupAddresses([{ address: "93.184.216.34", family: 4 }]),
      }),
    ).rejects.toThrow("package_url exceeded 5 redirects");
    expect(responses).toHaveLength(6);
    expect(responses.every((response) => response.destroyed)).toBe(true);
  });

  it.each([
    ["HTTP error", 500, {}, /failed to download package_url: HTTP 500/u],
    [
      "declared oversize",
      200,
      { "content-length": String(1024 * 1024 * 100) },
      /exceeds maximum download size/u,
    ],
    [
      "unsafe decimal content-length",
      200,
      { "content-length": "9007199254740993" },
      /exceeds maximum download size/u,
    ],
  ])("destroys %s response bodies without reading", async (_name, status, headers, error) => {
    const target = path.join(autoTempDirs.make("openclaw-package-download-"), "openclaw.tgz");
    const response = packageResponse(null, status, headers);
    const read = vi.spyOn(response, Symbol.asyncIterator);
    mockPackageRequests(() => response);
    await expect(
      downloadUrl("https://packages.example/openclaw.tgz", target, {
        lookupHost: lookupAddresses([{ address: "93.184.216.34", family: 4 }]),
        maxBytes: 1024,
      }),
    ).rejects.toThrow(error);
    expect(read).not.toHaveBeenCalled();
    expect(response.destroyed).toBe(true);
    await expect(missing(target)).resolves.toBe(true);
    await expect(missing(`${target}.tmp`)).resolves.toBe(true);
  });

  it("bounds package_url downloads and writes completed files atomically", async () => {
    const target = path.join(autoTempDirs.make("openclaw-package-download-"), "openclaw.tgz");
    mockPackageRequests(() =>
      packageResponse(new Uint8Array([1, 2, 3, 4]), 200, {
        "content-length": "4",
      }),
    );
    const options = {
      lookupHost: lookupAddresses([{ address: "93.184.216.34", family: 4 }]),
      maxBytes: 3,
    };
    await expect(
      downloadUrl("https://packages.example/openclaw.tgz", target, options),
    ).rejects.toThrow("package_url exceeds maximum download size");
    await expect(missing(target)).resolves.toBe(true);
    await expect(missing(`${target}.tmp`)).resolves.toBe(true);
    mockPackageRequests(() =>
      packageResponse(new Uint8Array([1, 2, 3]), 200, {
        "content-length": "3",
      }),
    );
    await downloadUrl("https://packages.example/openclaw.tgz", target, options);
    await expect(readFile(target)).resolves.toEqual(Buffer.from([1, 2, 3]));
    await expect(missing(`${target}.tmp`)).resolves.toBe(true);
  });

  it("clamps oversized package_url download timers before scheduling", async () => {
    const target = path.join(autoTempDirs.make("openclaw-package-download-"), "openclaw.tgz");
    const scheduled = vi.spyOn(globalThis, "setTimeout");
    mockPackageRequests(() => packageResponse(new Uint8Array([1, 2, 3])));
    try {
      await downloadUrl("https://packages.example/openclaw.tgz", target, {
        lookupHost: lookupAddresses([{ address: "93.184.216.34", family: 4 }]),
        maxBytes: 3,
        timeoutMs: Number.MAX_SAFE_INTEGER,
      });
      expect(scheduled).toHaveBeenCalledWith(expect.any(Function), MAX_TIMER_TIMEOUT_MS);
      await expect(readFile(target)).resolves.toEqual(Buffer.from([1, 2, 3]));
      await expect(missing(`${target}.tmp`)).resolves.toBe(true);
    } finally {
      scheduled.mockRestore();
    }
  });

  it.each(["headers", "body"])("times out stalled package_url response %s", async (phase) => {
    const target = path.join(
      autoTempDirs.make("openclaw-package-download-timeout-"),
      "openclaw.tgz",
    );
    const response = packageResponse(null);
    const started = createDeferred();
    const iterate = response[Symbol.asyncIterator].bind(response);
    vi.spyOn(response, Symbol.asyncIterator).mockImplementation(() => {
      started.resolve();
      return iterate();
    });
    mockPackageRequests(() => {
      if (phase === "headers") {
        started.resolve();
        return undefined;
      }
      return response;
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = expect(
        downloadUrl("https://packages.example/openclaw.tgz", target, {
          lookupHost: lookupAddresses([{ address: "93.184.216.34", family: 4 }]),
          timeoutMs: 25,
        }),
      ).rejects.toThrow(
        "package_url download timed out after 25ms: https://packages.example/openclaw.tgz",
      );
      await started.promise;
      await vi.advanceTimersByTimeAsync(25);
      await pending;
      if (phase === "body") {
        expect(response.destroyed).toBe(true);
      }
      expect(vi.getTimerCount()).toBe(0);
      await expect(missing(target)).resolves.toBe(true);
      await expect(missing(`${target}.tmp`)).resolves.toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("streams non-decimal package_url content-length values through the download cap", async () => {
    const target = path.join(autoTempDirs.make("openclaw-package-download-"), "openclaw.tgz");
    const response = packageResponse(new Uint8Array([1, 2, 3, 4]), 200, {
      "content-length": "1e3",
    });
    const read = vi.spyOn(response, Symbol.asyncIterator);
    mockPackageRequests(() => response);
    await expect(
      downloadUrl("https://packages.example/openclaw.tgz", target, {
        lookupHost: lookupAddresses([{ address: "93.184.216.34", family: 4 }]),
        maxBytes: 3,
      }),
    ).rejects.toThrow("package_url exceeds maximum download size");
    expect(read).toHaveBeenCalled();
    expect(response.destroyed).toBe(true);
    await expect(missing(target)).resolves.toBe(true);
    await expect(missing(`${target}.tmp`)).resolves.toBe(true);
  });

  it("binds both frozen ref checks and emits the shared registry receipt on qualified import", async () => {
    const source = createRegistrySource(autoTempDirs.make("openclaw-ref-source-"), [
      "@openclaw/codex",
    ]);
    const sha = source.sourceSha;
    const fixture = await createArtifactFixture("openclaw-ref-", {
      buildInfo: { commit: sha },
      version: VERSION,
    });
    await writeFile(
      path.join(fixture.binDir, "git"),
      `#!/bin/sh
set -e
export PATH="\${PATH#*:}"
case "$1" in
  fetch|merge-base) exit 0 ;;
  rev-parse) git -C "$FIXTURE_SOURCE" rev-parse HEAD ;;
  worktree)
    git -C "$FIXTURE_SOURCE" "$@"
    if [ "$2" = add ]; then
      printf '## ${VERSION}\\n\\n- Verify the selected source for Docker package builds.\\n' > "$4/CHANGELOG.md"
    fi ;;
  *) exec git "$@" ;;
esac
`,
    );
    await writeFile(path.join(fixture.binDir, "pnpm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await writeFile(
      path.join(fixture.binDir, "node"),
      `#!/bin/sh
printf '%s %s\\n' "$PWD" "$*" >> "$FAKE_NODE_LOG"
if [ "$1" = scripts/package-openclaw-for-docker.mjs ]; then
  while [ "$1" != --output-dir ]; do shift || exit 1; done
  cp "${fixture.artifactDir}/openclaw.tgz" "$2/openclaw-current.tgz"
fi
`,
    );
    vi.stubEnv("RUNNER_TEMP", fixture.dir);
    vi.stubEnv("FIXTURE_SOURCE", source.repoRoot);
    try {
      await withArtifactFixtureCommands(fixture, async () => {
        const packed = path.join(fixture.dir, "output");
        const args = ["--source", "ref", "--output-dir", packed, "--package-ref"];
        await expect(main([...args, "b".repeat(40)])).rejects.toThrow("differs from the selected");
        expect(await missing(fixture.nodeLog)).toBe(true);
        await main([...args, sha]);
        const [pack, verify = ""] = (await readFile(fixture.nodeLog, "utf8")).trim().split("\n");
        expect(pack).toContain(`--qualification-source-sha ${sha}`);
        expect(verify).toContain(`--qualification-source-sha=${sha}`);
        expect(pack).toContain(`--source-dir ${verify.split(" ")[0]} `);

        const output = path.join(fixture.dir, "github-output");
        await main([
          "--source",
          "artifact",
          "--artifact-dir",
          packed,
          "--output-dir",
          path.join(fixture.dir, "qualified"),
          "--package-sha256",
          sha256(path.join(packed, "openclaw-current.tgz")),
          "--qualification-source-sha",
          sha,
          "--qualification-version",
          VERSION,
          "--plugin-registry-output-dir",
          fixture.registryDir,
          "--required-plugin-packages-json",
          '["@openclaw/codex"]',
          "--github-output",
          output,
        ]);
        const manifest = sha256(path.join(fixture.registryDir, "prepublish-plugin-registry.json"));
        expect(await readFile(output, "utf8")).toContain(
          `plugin_registry_manifest_sha256=${manifest}\n`,
        );
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("only forwards the selected qualification commit after authenticating the artifact", async () => {
    const sha = "a".repeat(40);
    const fixture = await createArtifactFixture("openclaw-qualified-", {
      buildInfo: { commit: sha },
    });
    const digest = createHash("sha256")
      .update(await readFile(path.join(fixture.artifactDir, "openclaw.tgz")))
      .digest("hex");
    const args = [...fixture.args, "--output-dir", path.join(fixture.dir, "output")];
    const qualified = [...args, "--qualification-source-sha", sha];
    await withArtifactFixtureCommands(fixture, async () => {
      await expect(main(qualified)).rejects.toThrow("SHA-256");
      await expect(main([...qualified, "--package-sha256", "0".repeat(64)])).rejects.toThrow(
        "SHA-256 mismatch",
      );
      await expect(
        main([...args, "--qualification-source-sha", "b".repeat(40), "--package-sha256", digest]),
      ).rejects.toThrow("build commit differs");
      const registry = [
        ...qualified,
        "--package-sha256",
        digest,
        "--plugin-registry-output-dir",
        fixture.registryDir,
      ];
      await expect(main(registry)).rejects.toThrow("--qualification-version");
      expect(await missing(fixture.nodeLog)).toBe(true);
      await main([...args, "--package-sha256", digest]);
      expect(await readFile(fixture.nodeLog, "utf8")).not.toContain("--qualification");
      await expect(main([...registry, "--qualification-version", "wrong"])).rejects.toThrow(
        "differs from the declared version",
      );
      expect(await missing(fixture.gitLog)).toBe(true);
      await main([...qualified, "--package-sha256", digest]);
      expect(await readFile(fixture.nodeLog, "utf8")).toContain(
        `--qualification-artifact=${sha}:${digest}`,
      );
    });
    expect(await missing(fixture.gitLog)).toBe(true);
  });

  it("rejects artifact provenance mismatches before registry side effects", async () => {
    const metadataSha = "66ce632b9b7c5c7fdd3e66c739687d51638ad6e2";
    const buildInfoSha = "77df743c0c8d6d80ee4f77d84a798e62749be7f3";
    const fixture = await createArtifactFixture("openclaw-artifact-provenance-mismatch-", {
      buildInfo: { commit: buildInfoSha.toUpperCase() },
      packageSourceSha: metadataSha.toUpperCase(),
    });

    await withArtifactFixtureCommands(fixture, async () => {
      await expect(
        main([
          ...fixture.args,
          "--output-dir",
          path.join(fixture.dir, "output"),
          "--plugin-registry-output-dir",
          fixture.registryDir,
          "--required-plugin-packages-json",
          '["@openclaw/codex"]',
        ]),
      ).rejects.toThrow(
        `artifact packageSourceSha ${metadataSha} does not match package build-info commit ${buildInfoSha}`,
      );
    });
    await expect(missing(fixture.gitLog)).resolves.toBe(true);
    await expect(missing(fixture.registryDir)).resolves.toBe(true);
  });

  it("uses normalized artifact build-info provenance when metadata is absent", async () => {
    const sourceSha = "66ce632b9b7c5c7fdd3e66c739687d51638ad6e2";
    const fixture = await createArtifactFixture("openclaw-artifact-build-info-fallback-", {
      buildInfo: { commit: sourceSha.toUpperCase() },
    });
    const metadataPath = path.join(fixture.dir, "resolved.json");

    await withArtifactFixtureCommands(fixture, async () => {
      await main([
        ...fixture.args,
        "--output-dir",
        path.join(fixture.dir, "output"),
        "--metadata",
        metadataPath,
      ]);
    });

    const metadata = JSON.parse(await readFile(metadataPath, "utf8")) as Record<string, unknown>;
    expect(metadata.packageSourceSha).toBe(sourceSha);
    expect(metadata.packageTrustedReason).toBe("package-build-info");
  });

  it("requires artifact build-info only when preparing a registry", async () => {
    const sourceSha = "66ce632b9b7c5c7fdd3e66c739687d51638ad6e2";
    const fixture = await createArtifactFixture("openclaw-artifact-missing-build-info-", {
      packageSourceSha: sourceSha,
    });
    const metadataPath = path.join(fixture.dir, "resolved.json");

    await withArtifactFixtureCommands(fixture, async () => {
      await main([
        ...fixture.args,
        "--output-dir",
        path.join(fixture.dir, "output-without-registry"),
        "--metadata",
        metadataPath,
      ]);
      await expect(
        main([
          ...fixture.args,
          "--output-dir",
          path.join(fixture.dir, "output-with-registry"),
          "--plugin-registry-output-dir",
          fixture.registryDir,
          "--required-plugin-packages-json",
          '["@openclaw/codex"]',
        ]),
      ).rejects.toThrow(
        "source=artifact requires a valid package build-info commit for prerelease plugin registry creation",
      );
    });

    const metadata = JSON.parse(await readFile(metadataPath, "utf8")) as Record<string, unknown>;
    expect(metadata.packageSourceSha).toBe(sourceSha);
    await expect(missing(fixture.gitLog)).resolves.toBe(true);
    await expect(missing(fixture.registryDir)).resolves.toBe(true);
  });

  it("rejects malformed artifact build-info before package validation", async () => {
    const fixture = await createArtifactFixture("openclaw-artifact-malformed-build-info-", {
      buildInfo: "{not-json",
      packageSourceSha: "66ce632b9b7c5c7fdd3e66c739687d51638ad6e2",
    });

    await withArtifactFixtureCommands(fixture, async () => {
      await expect(
        main([...fixture.args, "--output-dir", path.join(fixture.dir, "output")]),
      ).rejects.toBeInstanceOf(SyntaxError);
    });
    await expect(missing(fixture.nodeLog)).resolves.toBe(true);
  });

  it("validates the normalized artifact source SHA before registry preparation", async () => {
    const sourceSha = "66ce632b9b7c5c7fdd3e66c739687d51638ad6e2";
    const fixture = await createArtifactFixture("openclaw-artifact-registry-source-", {
      buildInfo: { commit: sourceSha },
      packageSourceSha: sourceSha.toUpperCase(),
    });
    const fakeGit = path.join(fixture.binDir, "git");
    await writeFile(
      fakeGit,
      `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_GIT_LOG"
case "$1" in
  fetch) exit 0 ;;
  rev-parse) printf '%s\\n' "$FAKE_SOURCE_SHA" ;;
  merge-base) exit 1 ;;
  tag | for-each-ref) exit 0 ;;
  *) exit 99 ;;
esac
`,
    );
    await chmod(fakeGit, 0o755);

    process.env.FAKE_SOURCE_SHA = sourceSha;
    try {
      await withArtifactFixtureCommands(fixture, async () => {
        await expect(
          main([
            ...fixture.args,
            "--output-dir",
            path.join(fixture.dir, "output"),
            "--plugin-registry-output-dir",
            fixture.registryDir,
            "--required-plugin-packages-json",
            '["@openclaw/codex"]',
          ]),
        ).rejects.toThrow(
          `package_ref ${sourceSha} resolved to ${sourceSha}, which is not reachable from an OpenClaw branch or release tag`,
        );
      });
    } finally {
      delete process.env.FAKE_SOURCE_SHA;
    }
    await expect(readFile(fixture.gitLog, "utf8")).resolves.toContain(
      `rev-parse --verify ${sourceSha}^{commit}`,
    );
  });

  it("normalizes whitespace-only artifact package source SHAs to absent", async () => {
    const dir = autoTempDirs.make("openclaw-package-candidate-empty-sha-");
    await writeFile(
      path.join(dir, "package-candidate.json"),
      JSON.stringify({
        packageSourceSha: " \r\n ",
      }),
    );

    await expect(readArtifactPackageCandidateMetadata(dir)).resolves.toEqual({
      packageSourceSha: "",
    });
  });

  it("rejects malformed artifact package source SHAs", async () => {
    const dir = autoTempDirs.make("openclaw-package-candidate-bad-sha-");
    await writeFile(
      path.join(dir, "package-candidate.json"),
      JSON.stringify({
        packageSourceSha: "66ce632b9b7c5c7fdd3e66c739687d51638ad6e2\r\nsource=main",
      }),
    );

    await expect(readArtifactPackageCandidateMetadata(dir)).rejects.toThrow(
      "artifact package-candidate.json packageSourceSha must be a 40-character commit SHA",
    );
  });

  it("accepts uppercase package artifact SHA-256 metadata", async () => {
    const dir = autoTempDirs.make("openclaw-package-sha-");
    const file = path.join(dir, "openclaw.tgz");
    await writeFile(file, "openclaw package bytes");
    const digest = "ae0b98d18c80dbf9447fa48560a139195595db2d337ad33421ca2183b0dd3e99";

    await expect(assertExpectedSha256ForTest(file, digest.toUpperCase())).resolves.toBe(digest);
  });

  it("rejects source artifact scans that exceed the filesystem entry limit", async () => {
    const dir = autoTempDirs.make("openclaw-package-artifact-scan-");
    const maxEntries = 3;

    for (let index = 0; index <= maxEntries; index += 1) {
      await writeFile(path.join(dir, `not-a-package-${index}.txt`), "x");
    }

    await expect(findSingleTarballForTest(dir, maxEntries)).rejects.toThrow(
      `source=artifact scan exceeded ${maxEntries} filesystem entries`,
    );
  });

  it("rejects source artifact directories with multiple tarballs", async () => {
    const dir = autoTempDirs.make("openclaw-package-artifact-duplicates-");

    await writeFile(path.join(dir, "openclaw-a.tgz"), "a");
    await writeFile(path.join(dir, "nested.tar.gz"), "b");

    const error = await findSingleTarballForTest(dir).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("source=artifact requires exactly one .tgz");
    expect(message).toContain("nested.tar.gz");
    expect(message).toContain("openclaw-a.tgz");
    expect(message).not.toContain(path.join(dir, "nested.tar.gz"));
    expect(message).not.toContain(path.join(dir, "openclaw-a.tgz"));
  });
});
