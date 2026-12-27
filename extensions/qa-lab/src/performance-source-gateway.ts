import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { createQaGatewayChild } from "./gateway-child.js";
import { readQaSourceTransport } from "./performance-source-transport.js";
import { runQaScenarioCommandLifecycle } from "./test-file-scenario-command-lifecycle.js";

export class QaSourceCleanupError extends AggregateError {}

export async function withQaSourceGateway<T>(
  targetRoot: string,
  outputDir: string,
  operation: (
    gateway: Awaited<ReturnType<ReturnType<typeof createQaGatewayChild>["start"]>>,
  ) => Promise<T>,
  options: { startupTimeoutMs?: number } = {},
) {
  const lifetime = createQaGatewayChild();
  const transport = readQaSourceTransport();
  const runtimeId = randomUUID();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let gateway: Awaited<ReturnType<typeof lifetime.start>> | undefined;
  let completed: { value: T } | undefined;
  const errors: unknown[] = [];
  let cleanupFailed = false;
  const startupTimeoutMs =
    options.startupTimeoutMs ?? resolveTimeoutMs("plugin.qa-lab.source-gateway-start", 120_000);
  const deadlineMs = Date.now() + startupTimeoutMs;
  try {
    gateway = await Promise.race([
      lifetime
        .start({
          repoRoot: targetRoot,
          command: {
            executablePath: transport ? transport.gatewayProxy[0] : process.execPath,
            argsPrefix: [
              ...(transport ? transport.gatewayProxy.slice(1) : []),
              path.join(targetRoot, "dist/index.js"),
            ],
            cwd: targetRoot,
            usePackagedPlugins: true,
          },
          providerMode: "mock-openai",
          transportBaseUrl: "http://127.0.0.1:1",
          controlUiEnabled: false,
          runtimeEnvPatch: {
            OPENCLAW_QA_SOURCE_RUNTIME_ID: runtimeId,
            OPENCLAW_SKIP_CHANNELS: "1",
            OPENCLAW_SKIP_CRON: "1",
            OPENCLAW_TEST_FAST: undefined,
          },
          mutateConfig: (cfg) => ({
            ...cfg,
            browser: { enabled: false },
            update: { checkOnStart: false },
            models: {
              ...cfg.models,
              catalogRefresh: { ...cfg.models?.catalogRefresh, enabled: false },
            },
            gateway: {
              ...cfg.gateway,
              mode: "local",
              bind: "loopback",
              controlUi: { enabled: false },
              tailscale: { mode: "off" },
            },
            plugins: { enabled: true, entries: { browser: { enabled: false } } },
          }),
        })
        .then(async (ready) => {
          gateway = ready;
          await ready.call(
            "health",
            {},
            {
              timeoutMs: resolveTimeoutMs("plugin.qa-lab.source-health", 30_000, ready.cfg),
              deadlineMs,
            },
          );
          return ready;
        }),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () =>
            reject(new Error("source Gateway exceeded its shared HTTP/WebSocket startup budget")),
          startupTimeoutMs,
        );
      }),
    ]);
    clearTimeout(timeout);
    completed = { value: await operation(gateway) };
  } catch (error) {
    errors.push(error);
  }
  clearTimeout(timeout);
  try {
    if (gateway) {
      await fs.writeFile(path.join(outputDir, "cli-gateway.log"), gateway.logs());
    }
  } catch (error) {
    errors.push(error);
  }
  try {
    const stopped = await lifetime.stop();
    if (stopped.process === "unconfirmed" || stopped.errors.length) {
      cleanupFailed = true;
      errors.push(...stopped.errors);
      if (!stopped.errors.length) {
        errors.push(new Error("source Gateway process remains alive"));
      }
    }
  } catch (error) {
    cleanupFailed = true;
    errors.push(error);
  }
  if (transport) {
    try {
      const [command, ...args] = transport.cleanupProxy;
      const cleanup = await runQaScenarioCommandLifecycle({
        command,
        args: [...args, runtimeId],
        cwd: targetRoot,
        env: { PATH: process.env.PATH },
        timeoutMs: resolveTimeoutMs("plugin.qa-lab.source-gateway-cleanup", 30_000, gateway?.cfg),
      });
      if (cleanup.exitCode || cleanup.failureMessage) {
        throw new Error(
          `source Gateway SUT cleanup failed: ${cleanup.failureMessage ?? cleanup.stderr}`,
        );
      }
    } catch (error) {
      cleanupFailed = true;
      errors.push(error);
    }
  }
  if (cleanupFailed) {
    throw new QaSourceCleanupError(errors, "source Gateway cleanup unconfirmed");
  }
  if (errors.length > 1) {
    throw new AggregateError(errors, "source Gateway execution failed");
  }
  if (errors.length) {
    throw errors[0];
  }
  if (!completed) {
    throw new Error("source Gateway operation did not complete");
  }
  return completed.value;
}
