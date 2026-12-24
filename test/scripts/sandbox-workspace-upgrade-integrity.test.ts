import { execFileSync } from "node:child_process";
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
  "rejects occupied Docker daemons and isolates native package subprocesses",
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
    await fs.writeFile(
      path.join(directory, "docker"),
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const operation = args.includes("info") ? "info" : args.includes("ps") ? "ps" : args[0];
fs.appendFileSync(${JSON.stringify(trace)}, operation + "\\n");
if (process.env.DOCKER_CONTEXT) process.exit(70);
if (process.env.HOME.endsWith("/engine-home") && process.env.BENCHMARK_CREDENTIAL) process.exit(72);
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
      const result = await runNodeScript(
        ["scripts/perf/sandbox-native-admission-measure.mjs", ...common, ...native],
        environment,
        15_000,
      );
      expect(result.error).toBeUndefined();
      expect(result.stderr).toContain("fixture install stopped");
      expect(JSON.parse(await fs.readFile(npmEnvironment, "utf8"))).toEqual({
        archive: before,
        home: expect.stringMatching(/\/engine-home$/u),
        hasCredential: false,
        providerKey: "synthetic-local-provider",
      });
    } finally {
      server.close();
      await once(server, "close");
    }
  },
);
