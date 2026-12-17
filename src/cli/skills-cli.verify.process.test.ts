import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { withLoopbackTestServer } from "../commands/loopback-server.test-support.js";
import { resolveRuntimeWorkerArgv, resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { cliRecoveryEntrypoints } from "./cli-entrypoint.test-support.js";
import { runCliProcessChild } from "./cli-process-child.test-helpers.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("keeps saved credentials on the configured registry when skill metadata selects another", async () => {
  const root = tempDirs.make("openclaw-skill-registry-auth-");
  const workspace = path.join(root, "workspace");
  const skillDir = path.join(workspace, "skills", "weather");
  const configPath = path.join(root, "openclaw.json");
  const tokenPath = path.join(root, "clawhub.json");
  const token = "fixture-registry-token";
  const skill = "---\nname: weather\ndescription: Weather reports\n---\nReport the weather.\n";
  const sha256 = createHash("sha256").update(skill).digest("hex");
  const requests: Array<{ registry: string; path: string; authorization?: string }> = [];
  const registry = (name: string) =>
    createServer((request, response) => {
      requests.push({
        registry: name,
        path: request.url ?? "",
        authorization: request.headers.authorization,
      });
      response.writeHead(404);
      response.end("not found");
    });
  await fs.mkdir(path.join(skillDir, ".clawhub"), { recursive: true });
  await fs.mkdir(path.join(workspace, ".clawhub"));
  await fs.writeFile(path.join(skillDir, "SKILL.md"), skill);
  await fs.writeFile(configPath, JSON.stringify({ agents: { defaults: { workspace } } }));
  await fs.writeFile(tokenPath, JSON.stringify({ token }));
  await withLoopbackTestServer(registry("configured"), async (configuredPort) => {
    await withLoopbackTestServer(registry("recorded"), async (recordedPort) => {
      const configured = `http://127.0.0.1:${configuredPort}`;
      const recorded = `http://127.0.0.1:${recordedPort}`;
      const record = {
        registry: recorded,
        installedAt: 1750000000000,
        skillFile: { path: "SKILL.md", sha256 },
        fileTreeSha256: `sha256:${createHash("sha256")
          .update(JSON.stringify([{ path: "SKILL.md", type: "file", sha256 }]))
          .digest("hex")}`,
      };
      await fs.writeFile(
        path.join(skillDir, ".clawhub", "origin.json"),
        JSON.stringify({ version: 1, slug: "weather", installedVersion: "1.0.0", ...record }),
      );
      await fs.writeFile(
        path.join(workspace, ".clawhub", "lock.json"),
        JSON.stringify({ version: 1, skills: { weather: { version: "1.0.0", ...record } } }),
      );
      const run = async (args: string[], baseUrl = configured) => {
        const result = await runCliProcessChild({
          nodeArgs: [
            ...resolveRuntimeWorkerArgv(resolveRuntimeWorkerUrl(cliRecoveryEntrypoints.cli)),
            "skills",
            ...args,
          ],
          env: {
            PATH: process.env.PATH,
            ESBUILD_WORKER_THREADS: process.env.ESBUILD_WORKER_THREADS,
            HOME: root,
            USERPROFILE: root,
            NODE_DISABLE_COMPILE_CACHE: "1",
            OPENCLAW_NO_RESPAWN: "1",
            OPENCLAW_CONFIG_PATH: configPath,
            OPENCLAW_STATE_DIR: path.join(root, "state"),
            OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
            OPENCLAW_CLAWHUB_URL: baseUrl,
            CLAWHUB_CONFIG_PATH: tokenPath,
            NO_COLOR: "1",
          },
        });
        expect(result.signal, result.stderr).toBeNull();
      };
      await run(["verify", "@demo-owner/missing", "--version", "1.0.0"]);
      await run(["verify", "weather"]);
      await run(["update", "--all"]);
      await run(["verify", "weather"], recorded);
      await fs.writeFile(tokenPath, "{}");
      await run(["verify", "weather"], recorded);
      expect(requests).toEqual([
        {
          registry: "configured",
          path: "/api/v1/skills/missing/verify?version=1.0.0&ownerHandle=demo-owner",
          authorization: `Bearer ${token}`,
        },
        {
          registry: "recorded",
          path: "/api/v1/skills/weather/verify?version=1.0.0",
          authorization: undefined,
        },
        { registry: "recorded", path: "/api/v1/skills/weather/install", authorization: undefined },
        {
          registry: "recorded",
          path: "/api/v1/skills/weather/verify?version=1.0.0",
          authorization: `Bearer ${token}`,
        },
        {
          registry: "recorded",
          path: "/api/v1/skills/weather/verify?version=1.0.0",
          authorization: undefined,
        },
      ]);
    });
  });
});

it("drains complete scanner reports before a failed verification exits", async () => {
  const root = tempDirs.make("openclaw-verify-output-");
  const configPath = path.join(root, "openclaw.json");
  await fs.writeFile(configPath, JSON.stringify({ agents: { defaults: { workspace: root } } }));
  const scannerReports = {
    aig: {
      version: "2.1.0",
      runs: [{ results: [], properties: { upstreamDetails: { checks: ["completed"] } } }],
    },
    skillspector: {
      risk_assessment: { score: 0, recommendation: "CAUTION" },
      analysis_completeness: { is_complete: false, coverage_percent: 99.1 },
      components: Array.from({ length: 235 }, (_, index) => ({
        path: `references/service-${index}.md`,
        upstreamDetails: { context: "  report detail\n".repeat(5500) },
      })),
    },
  };
  const verification = {
    schema: "clawhub.skill.verify.v1",
    ok: false,
    decision: "fail",
    reasons: ["security.status_not_clean"],
    slug: "weather",
    publisherHandle: "demo-owner",
    version: "2.0.0",
    security: { status: "suspicious", scannerReports },
    provenance: null,
  };
  const body = JSON.stringify(verification);
  expect(Buffer.byteLength(body)).toBeGreaterThan(18 * 1024 * 1024);
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url ?? "");
    response.writeHead(200, { "content-type": "application/json" });
    response.end(body);
  });
  await withLoopbackTestServer(server, async (port) => {
    const result = await runCliProcessChild({
      nodeArgs: [
        ...resolveRuntimeWorkerArgv(resolveRuntimeWorkerUrl(cliRecoveryEntrypoints.cli)),
        "skills",
        "verify",
        "@demo-owner/weather",
        "--version",
        "2.0.0",
      ],
      env: {
        PATH: process.env.PATH,
        ESBUILD_WORKER_THREADS: process.env.ESBUILD_WORKER_THREADS,
        HOME: root,
        USERPROFILE: root,
        NODE_DISABLE_COMPILE_CACHE: "1",
        OPENCLAW_NO_RESPAWN: "1",
        OPENCLAW_CONFIG_PATH: configPath,
        OPENCLAW_STATE_DIR: path.join(root, "state"),
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
        OPENCLAW_CLAWHUB_URL: `http://127.0.0.1:${port}`,
        NO_COLOR: "1",
      },
    });
    expect(result.signal, result.stderr).toBeNull();
    expect(result.code, result.stderr).toBe(1);
    expect(JSON.parse(result.stdout)).toEqual({ ...verification, openclaw: expect.any(Object) });
    expect(requests).toEqual([
      "/api/v1/skills/weather/verify?version=2.0.0&ownerHandle=demo-owner",
    ]);
  });
});
