import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { expect, it } from "vitest";
import { assertSandboxUpgradeProjectFiles } from "../../scripts/perf/sandbox-workspace-upgrade-integrity.mjs";
import { runNodeScript } from "../helpers/run-node-script.js";
import { createScriptTestHarness } from "./test-helpers.js";

const { createTempDir } = createScriptTestHarness();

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

it.runIf(process.platform === "linux" && process.getuid?.() !== 0)(
  "rejects a nonempty Docker daemon before either workload can change it",
  async () => {
    const directory = createTempDir("sandbox-docker-");
    const socket = path.join(directory, "docker.sock");
    const trace = path.join(directory, "trace");
    const archive = path.join(directory, "package.tgz");
    const digest = createHash("sha256").update("fixture").digest("hex");
    await fs.writeFile(archive, "fixture");
    await fs.writeFile(
      path.join(directory, "docker"),
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const operation = args.includes("info") ? "info" : args.includes("ps") ? "ps" : args[0];
fs.appendFileSync(process.env.BENCHMARK_TRACE, operation + "\\n");
if (process.env.DOCKER_CONTEXT) process.exit(70);
if (operation === "info") console.log(JSON.stringify({ ID: "fixture", DockerRootDir: process.env.BENCHMARK_ROOT }));
else if (operation === "ps") console.log("preexisting-container");
else process.exit(71);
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
      for (const [script, args] of [
        ["sandbox-workspace-upgrade-measure.mjs", ["--after-only"]],
        [
          "sandbox-native-admission-measure.mjs",
          ["--before", archive, "--backend", "docker", "--sandbox-image-archive", archive],
        ],
      ] as const) {
        await fs.writeFile(trace, "");
        const result = await runNodeScript(
          [path.join("scripts/perf", script), ...common, ...args],
          {
            PATH: `${directory}:${process.env.PATH}`,
            HOME: directory,
            TMPDIR: directory,
            DOCKER_HOST: `unix://${socket}`,
            DOCKER_CONTEXT: "unrelated",
            BENCHMARK_TRACE: trace,
            BENCHMARK_ROOT: directory,
          },
          15_000,
        );
        expect(result.error).toBeUndefined();
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain("Test engine must be empty");
        expect(await fs.readFile(trace, "utf8")).toBe("info\nps\n");
      }
    } finally {
      server.close();
      await once(server, "close");
    }
  },
);
