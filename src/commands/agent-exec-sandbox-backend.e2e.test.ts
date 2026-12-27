import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it } from "vitest";
import { buildFakeProvider, writeReply } from "../../test/helpers/fake-model-transports.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { readRegistry } from "../agents/sandbox/registry.js";
import { createDeferredCore } from "../shared/deferred.js";
import { isPidDefinitelyDead } from "../shared/pid-alive.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";

function beginPhase(name: string) {
  const start = performance.now();
  console.info(`[agent-exec] ${name} started`);
  return () =>
    console.info(`[agent-exec] ${name} ended after ${Math.round(performance.now() - start)} ms`);
}

const dirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(() => {
    const finish = beginPhase("fixture removal");
    try {
      cleanup();
    } finally {
      finish();
    }
  }),
);
const cli = fileURLToPath(new URL("../../openclaw.mjs", import.meta.url));

it("activates only the installed sandbox for a cold agent exec with no reviewer tools", async () => {
  const root = dirs.make("agent-exec-sandbox-");
  const plugin = path.join(root, "plugin");
  const state = path.join(root, "operator");
  const cwd = path.join(root, "review-workspace");
  const temp = path.join(root, "temp");
  const persistent = path.join(root, "persistent");
  await Promise.all([plugin, state, cwd, temp, persistent].map((dir) => fs.mkdir(dir)));
  const id = "Fixture-Sandbox";
  const receipt = path.join(root, "fixture-events");
  await fs.writeFile(
    path.join(plugin, "package.json"),
    JSON.stringify({
      name: "fixture-sandbox",
      version: "1.0.0",
      type: "module",
      openclaw: { extensions: ["./index.js"] },
    }),
  );
  await fs.writeFile(
    path.join(plugin, "openclaw.plugin.json"),
    JSON.stringify({
      id,
      activation: { onStartup: false, onConfigPaths: [`plugins.entries.${id}`] },
      configSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          durable: { type: "boolean" },
          failCleanup: { enum: ["error", "falsy"] },
          failRegistration: { type: "boolean" },
          slowDisposal: { type: "boolean" },
          parkedDisposal: { type: "boolean" },
        },
      },
    }),
  );
  await fs.writeFile(
    path.join(plugin, "index.js"),
    `
    import fs from "node:fs";
    import { registerSandboxBackend } from "openclaw/plugin-sdk/sandbox";
    export default { id: "${id}", register(api) {
      if (api.registrationMode !== "full") return;
      const record = (value) => fs.appendFileSync(${JSON.stringify(receipt)}, value + "\\n");
      record("activated");
      const unregister = registerSandboxBackend("${id}", {
        ...(api.pluginConfig?.durable ? {} : { capabilities: {runtimeLifetime: "command"} }),
        ...(api.pluginConfig?.durable ? { reserveRuntimeId() { record("reserved"); return "fixture"; } } : {}),
        factory: async ({cfg}) => {
        record("provisioned " + cfg.workspaceAccess);
        const unavailable = () => { throw new Error("The fixture provides no command access."); };
        return { id: "${id}", runtimeId: "fixture", runtimeLabel: "fixture", workdir: "/workspace",
          buildExecSpec: unavailable, runShellCommand: unavailable };
        },
      });
      api.lifecycle.registerRuntimeLifecycle({
        id: "release-backend",
        cleanup({reason}) { record("gateway cleanup " + reason); },
        dispose() {
          unregister(); record("released");
          if (api.pluginConfig?.failCleanup === "error") {
            record("rejected disposal " + process.pid);
            setInterval(() => {}, 30_000);
            throw new Error("fixture release failed");
          }
          if (api.pluginConfig?.failCleanup === "falsy") return Promise.reject(false);
          if (api.pluginConfig?.parkedDisposal) {
            record("parked disposal " + process.pid);
            return new Promise(() => { setInterval(() => {}, 30_000); });
          }
          if (api.pluginConfig?.slowDisposal) {
            return new Promise((resolve) => setTimeout(() => {
              record("slow disposal complete " + process.pid);
              resolve();
            }, 20_000));
          }
        },
      });
      if (api.pluginConfig?.failRegistration) {
        api.lifecycle.onDispose(() => {
          record("registration rollback " + Date.now() + " " + process.pid);
          return new Promise(() => { setInterval(() => {}, 30_000); });
        });
        throw new Error("fixture registration refused");
      }
    }};
  `,
  );
  const configFile = path.join(state, "openclaw.json");
  const launch = (phase: string, args: string[], input?: string, cleanupTimeoutMs = 5_000) => {
    const finish = beginPhase(phase);
    const running = promisify(execFile)(process.execPath, [cli, ...args], {
      cwd,
      timeout: 60_000,
      maxBuffer: 128_000,
      env: {
        ...process.env,
        NODE_ENV: undefined,
        VITEST: undefined,
        VITEST_POOL_ID: undefined,
        VITEST_WORKER_ID: undefined,
        OPENCLAW_AGENT_CLEANUP_TIMEOUT_MS: String(cleanupTimeoutMs),
        OPENCLAW_STATE_DIR: state,
        OPENCLAW_CONFIG_PATH: configFile,
        TMPDIR: temp,
        TEMP: temp,
        TMP: temp,
      },
    });
    void running.then(finish, finish);
    if (input !== undefined) {
      running.child.stdin!.end(input);
    }
    return running;
  };
  const requests: unknown[] = [];
  const prompt = 'Review without tools.\nPreserve "quotes" and spaces.';
  let receivedPrompt = false;
  let pendingModel: ReturnType<typeof createDeferredCore<void>> | undefined;
  let serverClosing: (() => void) | undefined;
  await withServer(
    (req, res) => {
      const finish = beginPhase("provider request");
      void text(req)
        .then((body) => {
          const request = JSON.parse(body);
          requests.push(request.tools ?? []);
          if (pendingModel) {
            pendingModel.resolve();
            return;
          }
          receivedPrompt ||= JSON.stringify(request.messages).includes(
            JSON.stringify(prompt).slice(1, -1),
          );
          writeReply(
            "openai-completions",
            res,
            { text: "restricted review complete" },
            requests.length,
          );
        })
        .catch((error: unknown) =>
          res.destroy(error instanceof Error ? error : new Error("Invalid fixture request")),
        )
        .finally(finish);
    },
    async (url) => {
      const provider = buildFakeProvider("openai-completions", url);
      await fs.writeFile(
        configFile,
        JSON.stringify({
          agents: {
            defaults: {
              model: { primary: provider.modelRef },
              models: { [provider.modelRef]: { agentRuntime: { id: "openclaw" } } },
              skipBootstrap: true,
              sandbox: { mode: "all", backend: id, workspaceAccess: "none" },
            },
          },
          models: { providers: { [provider.providerId]: provider.config } },
          tools: { deny: ["*"], toolSearch: false, codeMode: { enabled: false } },
        }),
      );
      await launch("plugin install", [
        "plugins",
        "install",
        "--link",
        "--force",
        "--accept-capabilities",
        plugin,
      ]);
      const reviewArgs = (...args: string[]) => [
        "agent",
        "exec",
        "Review without tools.",
        "--cwd",
        cwd,
        "--json",
        "--code-mode",
        "direct",
        ...args,
      ];
      const review = (phase: string, ...args: string[]) => launch(phase, reviewArgs(...args));
      const { stdout } = await launch(
        "cold restricted CLI",
        ["agent", "exec", "--message-file", "-", "--cwd", cwd, "--json", "--code-mode", "direct"],
        prompt,
      );
      expect(receivedPrompt).toBe(true);
      expect(
        stdout,
        `reviewer returned empty stdout after ${requests.length} model requests`,
      ).not.toBe("");
      expect(JSON.parse(stdout)).toMatchObject({
        ok: true,
        status: "ok",
        final: "restricted review complete",
      });
      expect(requests).toEqual([[]]);
      const events = await fs.readFile(receipt, "utf8");
      expect(events).toContain("provisioned none\n");
      expect(events.trimEnd()).toMatch(/released$/);
      expect(events).not.toContain("gateway cleanup");
      async function declinedProcess(phase: string, ...args: string[]) {
        const failure = await review(phase, ...args).then(
          () => {
            throw new Error("Expected agent exec to refuse");
          },
          (error: unknown) => error,
        );
        expect(failure).toMatchObject({
          code: 1,
          stdout: expect.any(String),
          stderr: expect.any(String),
        });
        return failure as { stdout: string; stderr: string };
      }
      const declined = async (phase: string, ...args: string[]) =>
        JSON.parse((await declinedProcess(phase, ...args)).stdout);
      const override = (cfg: unknown) => ["--config-override", JSON.stringify(cfg)];
      for (const [phase, policy, message] of [
        ["denied backend", { plugins: { deny: [id] } }, /sandbox backend.*not registered/i],
        [
          "missing backend",
          { agents: { defaults: { sandbox: { backend: "missing-backend" } } } },
          /installed operator plugin/i,
        ],
      ] as const) {
        expect(await declined(phase, ...override(policy))).toMatchObject({
          status: "error",
          error: { message: expect.stringMatching(message) },
        });
        expect(await fs.readFile(receipt, "utf8")).toBe(events);
        expect(requests).toEqual([[]]);
      }
      const pluginConfig = (config: {
        durable?: boolean;
        failCleanup?: "error" | "falsy";
        failRegistration?: boolean;
        slowDisposal?: boolean;
        parkedDisposal?: boolean;
      }) => override({ plugins: { entries: { [id]: { config } } } });
      expect(
        await declined("temporary durable backend", ...pluginConfig({ durable: true })),
      ).toMatchObject({
        status: "error",
        error: { message: expect.stringMatching(/Update the installed .* plugin.*--state-dir/u) },
      });
      const durableEvents = await fs.readFile(receipt, "utf8");
      expect(durableEvents.slice(events.length)).toBe("activated\nreleased\n");
      expect(requests).toEqual([[]]);
      expect(
        await declined(
          "canonical manifest mismatch",
          "--state-dir",
          persistent,
          ...override({
            agents: { defaults: { sandbox: { backend: id.toLowerCase() } } },
            plugins: { entries: { [id]: { config: { durable: true } } } },
          }),
        ),
      ).toMatchObject({ error: { message: expect.stringContaining("exact same manifest ID") } });
      expect(await fs.readFile(receipt, "utf8")).toBe(durableEvents);
      expect(requests).toEqual([[]]);
      const plain = await launch("durable backend", [
        "agent",
        "exec",
        prompt,
        "--cwd",
        cwd,
        "--code-mode",
        "direct",
        "--state-dir",
        persistent,
        ...pluginConfig({ durable: true }),
      ]);
      expect(plain.stdout.trimEnd()).toBe("restricted review complete");
      expect((await fs.readFile(receipt, "utf8")).slice(durableEvents.length)).toContain(
        "reserved\nprovisioned none\n",
      );
      const inspectRetained = async (dir: string) => {
        const env = { OPENCLAW_STATE_DIR: dir };
        const finish = beginPhase("SQLite registry read");
        const registry = await readRegistry({
          path: resolveOpenClawStateSqlitePath(env),
          env,
        }).finally(finish);
        expect(registry.entries).toEqual([
          expect.objectContaining({ backendId: id, containerName: "fixture" }),
        ]);
      };
      await inspectRetained(persistent);
      for (const [mode, message] of [
        ["error", "fixture release failed"],
        ["falsy", "Plugin inspection disposal failed"],
      ] as const) {
        expect(
          await declined(`disposal ${mode}`, ...pluginConfig({ failCleanup: mode })),
        ).toMatchObject({
          final: "restricted review complete",
          status: "error",
          error: { kind: "cleanup", message: expect.stringContaining(message) },
        });
      }
      const retained = (await fs.readdir(temp)).filter((name) =>
        name.startsWith("openclaw-agent-exec-"),
      );
      const rejected = (await fs.readFile(receipt, "utf8")).match(/^rejected disposal (\d+)$/m);
      expect(rejected).toBeTruthy();
      expect(isPidDefinitelyDead(Number(rejected![1]))).toBe(true);
      expect(retained).toHaveLength(2);
      for (const name of retained) {
        await inspectRetained(path.join(temp, name));
      }
      expect(requests).toEqual([[], [], [], []]);
      const previousEvents = await fs.readFile(receipt, "utf8");
      const failedRegistration = await declinedProcess(
        "registration rollback",
        ...pluginConfig({ failRegistration: true }),
      );
      const childExitedAt = Date.now();
      expect(JSON.parse(failedRegistration.stdout)).toMatchObject({
        status: "error",
        error: { message: expect.stringContaining("fixture registration refused") },
      });
      const rollbackDirs = (await fs.readdir(temp)).filter(
        (name) => name.startsWith("openclaw-agent-exec-") && !retained.includes(name),
      );
      expect(rollbackDirs).toHaveLength(1);
      expect(failedRegistration.stderr).toContain(
        `Retained state: ${path.join(temp, rollbackDirs[0]!)}`,
      );
      const rollbackEvents = (await fs.readFile(receipt, "utf8")).slice(previousEvents.length);
      const started = rollbackEvents.match(/^registration rollback (\d+) (\d+)$/m);
      expect(started).toBeTruthy();
      expect(childExitedAt - Number(started![1])).toBeLessThan(15_000);
      expect(isPidDefinitelyDead(Number(started![2]))).toBe(true);
      expect(rollbackEvents).not.toContain("rollback finished");
      expect(rollbackEvents).not.toContain("provisioned");
      expect(requests).toEqual([[], [], [], []]);
      pendingModel = createDeferredCore();
      try {
        const timeout = await review("model timeout", "--timeout", "1").then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(timeout).toMatchObject({ code: 2, signal: null, stdout: expect.any(String) });
        expect(JSON.parse((timeout as { stdout: string }).stdout)).toMatchObject({
          status: "timeout",
        });
        // Node's Windows child.kill terminates a process without delivering a console signal.
        // Use native POSIX signal delivery here. Windows application cancellation is exercised by MXC.
        if (process.platform !== "win32") {
          for (const [signal, code] of [
            ["SIGINT", 130],
            ["SIGTERM", 143],
          ] as const) {
            pendingModel = createDeferredCore();
            const beforeSignal = await fs.readFile(receipt, "utf8");
            const beforeState = await fs.readdir(temp);
            const parked = signal === "SIGTERM";
            const running = launch(
              `interrupted review ${signal}`,
              reviewArgs(
                ...pluginConfig(parked ? { parkedDisposal: true } : { slowDisposal: true }),
              ),
              undefined,
              parked ? 5_000 : 30_000,
            );
            const result = running.then(
              () => undefined,
              (error: unknown) => error,
            );
            await Promise.race([
              pendingModel.promise,
              result.then(() => {
                throw new Error("CLI exited before model admission");
              }),
            ]);
            expect(running.child.kill(signal)).toBe(true);
            const finish = beginPhase(`shutdown ${signal}`);
            const outcome = await result.finally(finish);
            expect(outcome).toMatchObject({ code, signal: null, stderr: expect.any(String) });
            const afterSignal = (await fs.readFile(receipt, "utf8")).slice(beforeSignal.length);
            const worker = afterSignal.match(
              parked ? /^parked disposal (\d+)$/m : /^slow disposal complete (\d+)$/m,
            );
            expect(worker).toBeTruthy();
            expect(isPidDefinitelyDead(Number(worker![1]))).toBe(true);
            if (parked) {
              const remains = (await fs.readdir(temp)).filter(
                (name) => name.startsWith("openclaw-agent-exec-") && !beforeState.includes(name),
              );
              expect(remains).toHaveLength(1);
              const stderr = (outcome as { stderr: string }).stderr;
              expect(stderr.split(`Retained state: ${path.join(temp, remains[0]!)}`)).toHaveLength(
                2,
              );
            }
          }
        }
      } finally {
        pendingModel = undefined;
        serverClosing = beginPhase("provider shutdown");
      }
    },
  ).finally(() => serverClosing?.());
}, 180_000);
