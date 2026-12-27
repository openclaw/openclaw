import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { buildFakeProvider } from "../../test/helpers/fake-model-transports.js";

export function beginPhase(name: string) {
  const start = performance.now();
  console.info(`[agent-exec] ${name} started`);
  return () =>
    console.info(`[agent-exec] ${name} ended after ${Math.round(performance.now() - start)} ms`);
}

export async function createAgentExecSandboxFixture(root: string, releaseCli?: string) {
  const cli = releaseCli ?? fileURLToPath(new URL("../../openclaw.mjs", import.meta.url));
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
  const env = (cleanupTimeoutMs: number): NodeJS.ProcessEnv => {
    const childEnv: NodeJS.ProcessEnv = {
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
    };
    if (!releaseCli) {
      return childEnv;
    }
    // The live worker selects the case. Its discovery overrides and preloads must
    // never select source plugins or test behavior for the public installer or CLI.
    for (const key of Object.keys(childEnv)) {
      if (/^(?:VITEST(?:_|$)|OPENCLAW_(?:LIVE_|TEST_|E2E_))/iu.test(key)) {
        delete childEnv[key];
      }
    }
    for (const key of [
      "LIVE",
      "NODE_OPTIONS",
      "OPENCLAW_BUNDLED_PLUGINS_DIR",
      "OPENCLAW_DISABLE_BUNDLED_PLUGINS",
      "OPENCLAW_PROMPT_CACHE_ASSERT",
      "OPENCLAW_STRICT_FAST_REPLY_CONFIG",
      "OPENCLAW_ALLOW_SLOW_REPLY_TESTS",
    ]) {
      delete childEnv[key];
    }
    return childEnv;
  };
  const launch = (phase: string, args: string[], input?: string, cleanupTimeoutMs = 5_000) => {
    const finish = beginPhase(phase);
    const running = promisify(execFile)(process.execPath, [cli, ...args], {
      cwd,
      timeout: 60_000,
      maxBuffer: 128_000,
      env: env(cleanupTimeoutMs),
    });
    void running.then(finish, finish);
    if (input !== undefined) {
      running.child.stdin!.end(input);
    }
    return running;
  };
  const installProvider = async (url: string) => {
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
    return provider;
  };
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
  return { cli, cwd, env, id, installProvider, launch, persistent, receipt, reviewArgs, temp };
}
