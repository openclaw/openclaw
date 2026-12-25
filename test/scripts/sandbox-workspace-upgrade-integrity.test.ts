import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { expect, it } from "vitest";
import {
  assertSandboxUpgradeFilesResponse,
  assertSandboxUpgradeProjectFiles,
  getSandboxIdleEligibleNames,
  SANDBOX_IDLE_STOP_MS,
} from "../../scripts/perf/sandbox-workspace-upgrade-integrity.mjs";
import { runNodeScript } from "../helpers/run-node-script.js";
import { createScriptTestHarness } from "./test-helpers.js";

const { createTempDir } = createScriptTestHarness();

it("detects different idle-pruning eligibility across native benchmark arms", () => {
  const now = 2 * SANDBOX_IDLE_STOP_MS;
  const lastUsedAtMs = now - SANDBOX_IDLE_STOP_MS;
  const rows = [
    { containerName: "threshold", lastUsedAtMs },
    { containerName: "old", backendId: "podman", lastUsedAtMs: lastUsedAtMs - 1 },
    { containerName: "fresh", backendId: "docker", lastUsedAtMs: now },
    { containerName: "settled", lastUsedAtMs, idleStoppedAtLastUsedMs: lastUsedAtMs },
    { containerName: "pending", lastUsedAtMs, runtimeState: "pending" },
    { containerName: "other", lastUsedAtMs, backendId: "other" },
  ];
  expect(getSandboxIdleEligibleNames(rows, now)).toEqual(["old"]);
  expect(getSandboxIdleEligibleNames(rows, now + 1)).toEqual(["old", "threshold"]);
  expect(getSandboxIdleEligibleNames(rows, now + SANDBOX_IDLE_STOP_MS + 1)).toEqual([
    "fresh",
    "old",
    "threshold",
  ]);
});

it("rejects a timed Files response from the wrong workspace with matching contents", () => {
  const legacy = "/data/sandboxes";
  const prepared = `${legacy}/shared-a4d26868`;
  const file = { content: "shared-notes" };
  expect(() => assertSandboxUpgradeFilesResponse({ root: legacy, file }, prepared)).toThrow(
    "Files served a different workspace root",
  );
  expect(() => assertSandboxUpgradeFilesResponse({ root: prepared, file }, legacy)).toThrow(
    "Files served a different workspace root",
  );
  expect(() => assertSandboxUpgradeFilesResponse({ root: prepared, file }, prepared)).not.toThrow();
});

it("checks every generated project filename and payload", async () => {
  const directory = createTempDir("sandbox-upgrade-integrity-");
  for (let index = 0; index < 12; index++) {
    await fs.writeFile(path.join(directory, `file-${index}`), `value-${index}`);
  }
  await expect(assertSandboxUpgradeProjectFiles(directory, 12)).resolves.toBeUndefined();

  const first = path.join(directory, "file-0");
  await fs.writeFile(first, "");
  await expect(assertSandboxUpgradeProjectFiles(directory, 12)).rejects.toThrow("file-0");
  await fs.writeFile(first, "value-0");

  await fs.rename(first, path.join(directory, "unexpected"));
  await expect(assertSandboxUpgradeProjectFiles(directory, 12)).rejects.toThrow(
    "Project files changed",
  );
  await fs.rm(path.join(directory, "unexpected"));
  await expect(assertSandboxUpgradeProjectFiles(directory, 12)).rejects.toThrow(
    "Project files changed",
  );
});

it("counts health responses only after receiving their complete bodies", async () => {
  const server = createHttpServer((_request, response) => {
    response.writeHead(200, { "Content-Length": "100" });
    response.write("partial", () => response.socket?.end());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected a TCP server address");
  }
  const request = once(server, "request");
  const worker = new Worker(
    new URL("../../scripts/perf/sandbox-workspace-upgrade-health.mjs", import.meta.url),
    { workerData: { url: `http://127.0.0.1:${address.port}/healthz`, intervalMs: 10 } },
  );
  try {
    await once(worker, "message");
    await request;
    await once(server, "request");
    const completed = once(worker, "message");
    worker.postMessage("stop", []);
    const [result] = await completed;
    expect(result.type).toBe("complete");
    expect(result.samples.length).toBeGreaterThanOrEqual(2);
    for (const sample of result.samples) {
      expect(sample).toMatchObject({ status: 0, error: expect.any(String) });
    }
  } finally {
    await worker.terminate();
    server.closeAllConnections();
    server.close();
    await once(server, "close");
  }
});

it.runIf(process.platform === "linux" && process.getuid?.() !== 0)(
  "rejects occupied Docker daemons and isolates Docker and package subprocesses",
  async () => {
    const directory = createTempDir("sandbox-docker-");
    const socket = path.join(directory, "docker.sock");
    const trace = path.join(directory, "trace");
    const inventory = path.join(directory, "occupied");
    const before = path.join(directory, "before.tgz");
    const archive = path.join(directory, "after.tgz");
    const buildInfo = path.join(directory, "package", "dist", "build-info.json");
    await fs.mkdir(path.dirname(buildInfo), { recursive: true });
    for (const [file, commit] of [
      [before, "a"],
      [archive, "b"],
    ] as const) {
      await fs.writeFile(buildInfo, JSON.stringify({ commit: commit.repeat(40) }));
      execFileSync("tar", ["-czf", file, "-C", directory, "package"]);
    }
    const digest = createHash("sha256")
      .update(await fs.readFile(archive))
      .digest("hex");
    const beforeDigest = createHash("sha256")
      .update(await fs.readFile(before))
      .digest("hex");
    await fs.writeFile(inventory, "occupied");
    const callerConfig = path.join(directory, ".docker");
    await fs.mkdir(callerConfig);
    await fs.writeFile(
      path.join(callerConfig, "config.json"),
      JSON.stringify({
        proxies: { default: { httpProxy: "http://test-user:test-credential@proxy.invalid" } },
      }),
    );
    await fs.writeFile(
      path.join(directory, "docker"),
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const operation = args.includes("info") ? "info" : args.includes("ps") ? "ps" : args[0];
fs.appendFileSync(${JSON.stringify(trace)}, operation + "\\n");
if (process.env.DOCKER_CONTEXT) process.exit(70);
const config = process.env.DOCKER_CONFIG ?? require("node:path").join(process.env.HOME, ".docker");
if (fs.existsSync(require("node:path").join(config, "config.json"))) process.exit(73);
if (process.env.BENCHMARK_CREDENTIAL || process.env.NPM_TOKEN || process.env.HTTP_PROXY) process.exit(72);
if (operation === "info") console.log(JSON.stringify({ ID: "fixture", DockerRootDir: ${JSON.stringify(directory)} }));
else if (operation === "ps") { if (fs.existsSync(${JSON.stringify(inventory)})) console.log("preexisting-container"); }
else process.exit(71);
`,
      { mode: 0o755 },
    );
    const npmEnvironment = path.join(directory, "npm-environment.json");
    await fs.writeFile(
      path.join(directory, "npm"),
      `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv[2] === "--version") console.log("11.16.0");
else if (!process.argv.at(-1).startsWith("openclaw@")) {
  fs.writeFileSync(${JSON.stringify(npmEnvironment)}, JSON.stringify({
    archive: process.argv.at(-1),
    allowScripts: process.argv.find((arg) => arg.startsWith("--allow-scripts=")),
    home: process.env.HOME,
    hasCredential: Boolean(process.env.BENCHMARK_CREDENTIAL || process.env.NPM_TOKEN),
    providerKey: process.env.OPENAI_API_KEY,
  }));
  process.stderr.write("fixture install stopped\\n");
  process.exit(74);
}
`,
      { mode: 0o755 },
    );
    const server = createServer();
    server.listen(socket);
    try {
      await once(server, "listening");
      const common = [
        "--after",
        archive,
        "--after-sha256",
        digest,
        "--docker-daemon-id",
        "fixture",
        "--docker-data-root",
        directory,
        "--output",
        path.join(directory, "result.jsonl"),
      ];
      const native = [
        "--before",
        before,
        "--before-sha256",
        beforeDigest,
        "--backend",
        "docker",
        "--sandbox-image-archive",
        archive,
      ];
      const environment = {
        PATH: `${directory}:${process.env.PATH}`,
        HOME: directory,
        TMPDIR: directory,
        DOCKER_HOST: `unix://${socket}`,
        DOCKER_CONTEXT: "unrelated",
        DOCKER_CONFIG: callerConfig,
        HTTP_PROXY: "http://test-user:test-credential@proxy.invalid",
        BENCHMARK_CREDENTIAL: "test-credential",
        NPM_TOKEN: "test-registry-credential",
      };
      for (const [script, args] of [
        ["sandbox-workspace-upgrade-measure.mjs", ["--after-only"]],
        ["sandbox-native-admission-measure.mjs", native],
      ] as const) {
        await fs.writeFile(trace, "");
        const result = await runNodeScript(
          [path.join("scripts/perf", script), ...common, ...args],
          environment,
          15_000,
        );
        expect(result.error).toBeUndefined();
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain("Test engine must be empty");
        expect(await fs.readFile(trace, "utf8")).toBe("info\nps\n");
      }
      await fs.rm(inventory);
      await fs.writeFile(
        path.join(directory, "sudo"),
        "#!/bin/sh\necho 'fixture cleanup denied' >&2\nexit 75\n",
        { mode: 0o755 },
      );
      await fs.writeFile(trace, "");
      const cleanupDenied = await runNodeScript(
        ["scripts/perf/sandbox-workspace-upgrade-measure.mjs", ...common, "--after-only"],
        environment,
        15_000,
      );
      expect(cleanupDenied.error).toBeUndefined();
      expect(cleanupDenied.status).not.toBe(0);
      expect(cleanupDenied.stderr).toContain("fixture cleanup denied");
      expect(await fs.readFile(trace, "utf8")).toBe("info\nps\n");
      await expect(fs.stat(path.join(directory, "result.jsonl"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(
        (await fs.readdir(directory)).filter((entry) =>
          entry.startsWith("openclaw-sandbox-upgrade-measure-"),
        ),
      ).toEqual([]);
      const result = await runNodeScript(
        ["scripts/perf/sandbox-native-admission-measure.mjs", ...common, ...native],
        environment,
        15_000,
      );
      expect(result.error).toBeUndefined();
      expect(result.stderr).toContain("fixture install stopped");
      expect(JSON.parse(await fs.readFile(npmEnvironment, "utf8"))).toEqual({
        archive: before,
        allowScripts: `--allow-scripts=file:${before}`,
        home: expect.stringMatching(/\/engine-home$/u),
        hasCredential: false,
        providerKey: "synthetic-local-provider",
      });
      expect(
        (await fs.readdir(directory)).filter((entry) =>
          entry.startsWith("openclaw-native-admission-"),
        ),
      ).toEqual([]);
    } finally {
      server.close();
      await once(server, "close");
    }
  },
);
