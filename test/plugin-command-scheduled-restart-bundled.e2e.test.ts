import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { withDistArtifactOwnership } from "../scripts/lib/dist-artifact-ownership.mts";
import {
  createOpenAiResponsesModelConfig,
  startOpenAiResponsesModelServer,
} from "./helpers/openai-responses-model-fixture.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";
import { createScheduledRestartConnector } from "./plugin-command-scheduled-restart.test-support.js";

const PLUGIN_ID = "scheduled-restart-bundled-proof";
const MODEL = "scheduled-restart-bundled-model";
const SESSION_KEY = "agent:main:scheduled-restart-bundled";
const EVERY_MS = 20_000;
const MAX_RUNS = 2;
const repoRoot = path.resolve(import.meta.dirname, "..");

type Tick = { pid: number; label: string; module: string };

async function linkTree(from: string, to: string): Promise<void> {
  await fs.mkdir(to, { recursive: true });
  const entries = await fs.readdir(from, { withFileTypes: true });
  const results = await Promise.allSettled(
    entries.map(async (entry) => {
      const source = path.join(from, entry.name);
      const target = path.join(to, entry.name);
      if (entry.isDirectory()) {
        await linkTree(source, target);
      } else if (entry.isSymbolicLink()) {
        await fs.symlink(await fs.readlink(source), target);
      } else {
        await fs.link(source, target).catch((error: unknown) => {
          const code = error instanceof Error ? Reflect.get(error, "code") : undefined;
          if (code !== "EXDEV" && code !== "EPERM") {
            throw error;
          }
          return fs.copyFile(source, target);
        });
      }
    }),
  );
  for (const result of results) {
    if (result.status === "rejected") {
      throw result.reason;
    }
  }
}

async function replaceFile(file: string, content: string) {
  await fs.rm(file, { force: true });
  await fs.writeFile(file, content);
}

async function stagePackage(root: string, tickFile: string, signal: AbortSignal) {
  const packageRoot = path.join(root, "openclaw");
  await withDistArtifactOwnership(
    repoRoot,
    async () => {
      for (const output of ["dist", "dist-runtime"]) {
        await linkTree(path.join(repoRoot, output), path.join(packageRoot, output));
      }
      await fs.copyFile(
        path.join(repoRoot, "package.json"),
        path.join(packageRoot, "package.json"),
      );
    },
    signal,
  );
  for (const entry of await fs.readdir(repoRoot)) {
    if (
      entry === "node_modules" ||
      entry === "docs" ||
      entry === "skills" ||
      entry === "custodian-skills" ||
      entry === "patches" ||
      entry === "scripts" ||
      entry.endsWith(".mjs")
    ) {
      await fs.symlink(path.join(repoRoot, entry), path.join(packageRoot, entry));
    }
  }
  const buildInfoPath = path.join(packageRoot, "dist", "build-info.json");
  const buildInfo = JSON.parse(await fs.readFile(buildInfoPath, "utf8")) as Record<string, unknown>;
  await replaceFile(buildInfoPath, JSON.stringify(buildInfo));
  for (const output of ["dist", "dist-runtime"]) {
    const pluginDir = path.join(packageRoot, output, "extensions", PLUGIN_ID);
    await fs.mkdir(pluginDir);
    await fs.writeFile(
      path.join(pluginDir, "package.json"),
      JSON.stringify({
        name: "@openclaw/" + PLUGIN_ID,
        version: "1.0.0",
        private: true,
        type: "module",
        openclaw: { extensions: ["./index.js"] },
      }),
    );
    await fs.writeFile(
      path.join(pluginDir, "openclaw.plugin.json"),
      JSON.stringify({
        id: PLUGIN_ID,
        activation: { onStartup: true },
        contracts: {
          commandRuntimeCapabilities: ["subagents", "scheduledTurns"],
          sessionScheduledTurns: ["requester-command"],
        },
        configSchema: { type: "object", additionalProperties: false },
      }),
    );
    await fs.writeFile(path.join(pluginDir, "index.js"), pluginSource(tickFile));
  }
  return {
    packageRoot,
    rebuild: () =>
      replaceFile(
        buildInfoPath,
        JSON.stringify({ ...buildInfo, commit: "f".repeat(40), builtAt: new Date().toISOString() }),
      ),
    restoreBuild: () => replaceFile(buildInfoPath, JSON.stringify(buildInfo)),
  };
}

function pluginSource(tickFile: string) {
  return `import fs from "node:fs";
export default {
  id: ${JSON.stringify(PLUGIN_ID)},
  register(api) {
    api.registerCommand({
      name: "bundled-schedule",
      description: "Schedule bounded proof ticks",
      requireAuth: true,
      acceptsArgs: true,
      runtimeCapabilities: ["subagents", "scheduledTurns"],
      handler: async (ctx) => {
        const schedules = ctx.runtimeContext?.scheduledTurns;
        if (!schedules) return { text: "UNAVAILABLE" };
        try {
          const accepted = await schedules.schedule({
            requestId: "proof-" + ctx.args,
            command: "bundled-tick",
            args: ctx.args,
            schedule: { kind: "every", everyMs: ${EVERY_MS} },
            deadlineAtMs: Date.now() + 10 * 60_000,
            maxRuns: ${MAX_RUNS},
          });
          return { text: "SCHEDULED " + accepted.jobId + " " + accepted.survivesRestart };
        } catch (error) {
          return { text: "REFUSED " + String(error && error.message) };
        }
      },
    });
    api.registerCommand({
      name: "bundled-tick",
      description: "Record one proof tick",
      requireAuth: true,
      acceptsArgs: true,
      runtimeCapabilities: ["subagents"],
      handler: async (ctx) => {
        fs.appendFileSync(${JSON.stringify(tickFile)}, JSON.stringify({ pid: process.pid, label: ctx.args, module: import.meta.url }) + "\\n");
        return { text: "TICK " + ctx.args };
      },
    });
  },
};
`;
}

it.skipIf(process.platform === "win32")(
  "resumes a core-bundled plugin's schedule on the same build and ends it on another build",
  { timeout: 600_000 },
  async ({ signal }) => {
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "plugin-scheduled-restart-bundled-")),
    );
    onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
    const tickFile = path.join(root, "ticks.jsonl");
    const pkg = await stagePackage(root, tickFile, signal);
    const modelRequests: unknown[] = [];
    const server = await startOpenAiResponsesModelServer({
      modelId: MODEL,
      bindError: "scheduled restart model fixture did not bind",
      onRequest: async (request, response) => {
        modelRequests.push(request.url);
        response.writeHead(500).end();
      },
    });
    onTestFinished(() => server.close());
    const config = createOpenAiResponsesModelConfig({
      baseUrl: server.baseUrl,
      providerId: MODEL,
      modelId: MODEL,
      reasoning: false,
      toolProfile: "minimal",
    });
    config.plugins = {
      allow: [PLUGIN_ID],
      entries: { [PLUGIN_ID]: { enabled: true } },
      slots: { memory: "none" },
    };
    config.tools = {
      profile: "minimal",
      alsoAllow: ["automations", "sessions_spawn", "agents_wait"],
      codeMode: false,
      toolSearch: false,
    };
    config.cron = { enabled: true };
    const instance = await createOpenClawTestInstance({
      name: "plugin-scheduled-restart-bundled",
      cwd: pkg.packageRoot,
      entrypoint: [path.join(pkg.packageRoot, "dist", "index.js")],
      config,
      env: {
        OPENCLAW_SKIP_PROVIDERS: undefined,
        OPENCLAW_SKIP_CRON: undefined,
        OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
        OPENCLAW_BUNDLED_PLUGINS_DIR: undefined,
      },
      startTimeoutMs: 300_000,
    });
    onTestFinished(() => instance.cleanup());

    const connect = createScheduledRestartConnector(instance, SESSION_KEY, "/bundled-schedule");
    const readTicks = async (): Promise<Tick[]> => {
      const text = await fs.readFile(tickFile, "utf8").catch(() => "");
      return text
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Tick);
    };
    const ticksFor = async (label: string) =>
      (await readTicks()).filter((tick) => tick.label === label);

    const restart = async (
      gateway: Awaited<ReturnType<typeof connect>>,
      whileDown?: () => Promise<unknown>,
    ) => {
      await gateway.client.stopAndWait();
      await instance.stopGateway();
      await whileDown?.();
      await instance.startGateway();
      return await connect();
    };
    const expectRetiredWithoutRunning = async (
      gateway: Awaited<ReturnType<typeof connect>>,
      id: string,
      label: string,
    ) => {
      await gateway.client.request("cron.run", { id, mode: "force" });
      await vi.waitFor(
        async () =>
          expect(await gateway.job(id), instance.logs()).toMatchObject({ enabled: false }),
        { timeout: 60_000, interval: 200 },
      );
      expect(await ticksFor(label)).toEqual([]);
    };

    try {
      await instance.startGateway();
      let gateway = await connect();
      await gateway.client.request("sessions.create", { key: SESSION_KEY, agentId: "main" });

      const resumed = await gateway.schedule("same-build");
      await vi.waitFor(async () => expect(await ticksFor("same-build")).toHaveLength(1), {
        timeout: 60_000,
        interval: 100,
      });
      const [first] = await ticksFor("same-build");
      expect(first!.module).toContain(pkg.packageRoot + "/dist");
      expect(first!.module).toContain("/extensions/" + PLUGIN_ID + "/");
      await vi.waitFor(
        async () =>
          expect(await gateway.job(resumed), instance.logs()).toMatchObject({
            state: { lastRunStatus: "ok" },
          }),
        { timeout: 30_000, interval: 100 },
      );
      await gateway.client.stopAndWait();
      await instance.crashGateway();
      await instance.startGateway();
      gateway = await connect();
      await vi.waitFor(
        async () =>
          expect(
            await ticksFor("same-build"),
            JSON.stringify(await gateway.job(resumed)),
          ).toHaveLength(MAX_RUNS),
        { timeout: 240_000, interval: 500 },
      );
      expect((await ticksFor("same-build"))[1]!.pid).not.toBe(first!.pid);
      await vi.waitFor(
        async () => expect(await gateway.job(resumed)).toMatchObject({ enabled: false }),
        { timeout: 30_000, interval: 200 },
      );

      const upgraded = await gateway.schedule("changed-build");
      gateway = await restart(gateway, () => pkg.rebuild());
      await expectRetiredWithoutRunning(gateway, upgraded, "changed-build");

      const disabled = await gateway.schedule("plugin-disabled");
      const written = JSON.parse(await fs.readFile(instance.configPath, "utf8")) as typeof config;
      gateway = await restart(gateway, () =>
        instance.state.writeConfig({
          ...written,
          plugins: { ...written.plugins, entries: { [PLUGIN_ID]: { enabled: false } } },
        }),
      );
      await expectRetiredWithoutRunning(gateway, disabled, "plugin-disabled");

      gateway = await restart(gateway, async () => {
        await pkg.restoreBuild();
        await instance.state.writeConfig(written);
      });
      for (const [id, label] of [
        [upgraded, "changed-build"],
        [disabled, "plugin-disabled"],
      ] as const) {
        await expect(
          gateway.client.request("cron.run", { id, mode: "force" }),
        ).resolves.toMatchObject({ ran: false });
        expect(await gateway.job(id)).toMatchObject({ enabled: false });
        expect(await ticksFor(label)).toEqual([]);
      }
      expect(await ticksFor("same-build")).toHaveLength(MAX_RUNS);
      expect(modelRequests).toEqual([]);
      await gateway.client.stopAndWait();
    } catch (error) {
      throw new Error(String(error) + "\n" + instance.logs(), { cause: error });
    }
  },
);
