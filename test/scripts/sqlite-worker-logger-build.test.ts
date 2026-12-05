import { on, once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { MessageChannel, Worker } from "node:worker_threads";
import { build } from "tsdown";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const directories = useAutoCleanupTempDirTracker(afterEach);
async function loadFixtureConfigs() {
  const key = "OPENCLAW_BUILD_WORKER_DEPLOY_BUNDLE";
  const previous = process.env[key];
  process.env[key] = "1";
  try {
    const { default: config } = await import("../../tsdown.config.ts");
    return Array.isArray(config) ? config : [config];
  } finally {
    if (previous === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous;
    }
  }
}

function configFor(configs: Awaited<ReturnType<typeof loadFixtureConfigs>>, entry: string) {
  const config = configs.find(
    (candidate) => typeof candidate.entry === "object" && Object.hasOwn(candidate.entry, entry),
  );
  if (!config) {
    throw new Error(`Missing production build config for ${entry}`);
  }
  return config;
}

it.each([
  { entry: "infra/shared-worker-host.worker", writer: "logging/logger-file.worker", hosted: true },
  { entry: "worker/sqlite-store.worker", writer: "worker/file-log.worker", hosted: false },
])(
  "attributes a packaged error to its application caller in $entry",
  async ({ entry, writer, hosted }) => {
    const root = directories.make("sqlite-worker-logger-build-");
    // The lean build leaves runtime dependencies external, as in the installed package.
    await fs.symlink(path.resolve("node_modules"), path.join(root, "node_modules"), "junction");
    const outDir = path.join(root, "dist");
    const file = path.join(root, "worker.log");
    const forwarder = path.join(root, "excluded-forwarder.mjs");
    await fs.writeFile(
      forwarder,
      "export function forward(logger, marker) { logger.error(marker); }",
    );
    const configs = await loadFixtureConfigs();
    const config = configFor(configs, entry);
    const marker = "packaged SQLite caller probe";
    for (const [selected, probe] of [
      [config, true],
      [configFor(configs, writer), false],
    ] as const) {
      const { bundles } = await build({
        ...selected,
        config: false,
        clean: false,
        outDir,
        dts: false,
        sourcemap: false,
        logLevel: "silent",
        plugins: [
          // Exercise the packaged JS layout without staging native release assets.
          (Array.isArray(selected.plugins) ? selected.plugins.flat() : [selected.plugins]).map(
            (plugin) =>
              plugin &&
              typeof plugin === "object" &&
              "name" in plugin &&
              plugin.name === "openclaw:worker-deploy"
                ? { ...plugin, buildStart: undefined }
                : plugin,
          ),
          {
            name: "test-sqlite-logger-caller",
            transform(source, id) {
              if (
                !probe ||
                !id.replaceAll("\\", "/").endsWith("/src/infra/sqlite-store.worker.ts")
              ) {
                return;
              }
              return `${source.replace(
                "  const port = hostPort;",
                `  if (Boolean(endpoint) === ${hosted}) void emitPackagedSqliteError();
  const port = hostPort;`,
              )}
import { getLogger, setLoggerOverride } from "../logging/logger.js";
import { onInternalDiagnosticEvent, setDiagnosticsEnabledForProcess, waitForDiagnosticEventsDrained } from "../infra/diagnostic-events.js";
async function emitPackagedSqliteError() {
  const logger = getLogger();
  if (logger.settings.stack.capture !== "off" && logger.settings.stack.capture !== "auto") {
    throw new Error("Unexpected default metadata stack capture");
  }
  logger.error(${JSON.stringify(marker)});
  const { forward } = await import(process.env.OPENCLAW_TEST_LOG_FORWARDER);
  const filtered = logger.getSubLogger({
    stack: { capture: "full", internalFramePatterns: [/excluded-forwarder[.]mjs/u] },
  });
  const marker = "filtered packaged caller";
  let attached;
  let diagnostic;
  setDiagnosticsEnabledForProcess(true);
  const unsubscribe = onInternalDiagnosticEvent((event) => {
    if (event.type === "log.record" && event.message === marker) diagnostic = event.code;
  }, { include: ["log.record"] });
  filtered.attachTransport((record) => { if (record[0] === marker) attached = record._meta.path; });
  try {
    forward(filtered, marker);
    await waitForDiagnosticEventsDrained();
    parentPort.postMessage({ attached, diagnostic });
  } finally {
    unsubscribe();
  }
  const quiet = logger.getSubLogger({ stack: { capture: "off" } });
  quiet.error("explicit capture off error");
  quiet.fatal("explicit capture off fatal");
  setLoggerOverride({ level: "silent" });
  logger.error("hidden by worker override");
  await flushLogger();
  parentPort.postMessage(${JSON.stringify(marker)});
}`;
            },
          },
        ],
      });
      for (const bundle of bundles) {
        await bundle[Symbol.asyncDispose]();
      }
    }

    const extension = hosted ? ".js" : ".mjs";
    const { port1, port2 } = new MessageChannel();
    const settings = new MessageChannel();
    const worker = new Worker(path.join(outDir, entry + extension), {
      env: Object.fromEntries(
        Object.entries({
          ...process.env,
          TSLOG_SOURCE_MAPS: "off",
          NODE_ENV: "production",
          OPENCLAW_TEST_LOG_FORWARDER: pathToFileURL(forwarder).href,
        }).filter(([name]) => name !== "OPENCLAW_LOG_LEVEL"),
      ),
      ...(hosted
        ? {
            workerData: {
              sharedWorkerHost: true,
              control: port2,
              fileLogSettings: {
                port: settings.port2,
                settings: { level: "error", file, maxFileBytes: 1024 * 1024, rolling: false },
              },
            },
            transferList: [port2, settings.port2],
          }
        : {
            workerData: {
              fileLogSettings: {
                port: settings.port2,
                settings: { level: "error", file, maxFileBytes: 1024 * 1024, rolling: false },
              },
            },
            transferList: [settings.port2],
          }),
    });
    const carrier = new MessageChannel();
    const signal = AbortSignal.timeout(15_000);
    try {
      const messages = on(worker, "message", { signal });
      if (hosted) {
        const attached = once(port1, "message", { signal });
        port1.postMessage(
          {
            type: "attach",
            id: 1,
            kind: "sqlite-store",
            port: carrier.port2,
            workerData: {},
            ready: new SharedArrayBuffer(4),
          },
          [carrier.port2],
        );
        expect((await attached)[0]).toMatchObject({ type: "started", id: 1 });
      }
      let attribution;
      for await (const [message] of messages) {
        if (typeof message === "object" && message && "attached" in message) {
          attribution = message;
        }
        if (message === marker) {
          break;
        }
      }
      const lines = (await fs.readFile(file, "utf8")).trim().split("\n");
      expect(lines.join("\n")).not.toContain("hidden by worker override");
      const filtered = lines
        .map((line) => JSON.parse(line))
        .find((record) => record[0] === "filtered packaged caller");
      expect(filtered?._meta.path).toMatchObject({ method: "emitPackagedSqliteError" });
      expect(attribution).toEqual({
        attached: filtered._meta.path,
        diagnostic: {
          functionName: "emitPackagedSqliteError",
          line: Number(filtered._meta.path.fileLine),
        },
      });
      for (const severity of ["error", "fatal"]) {
        const suppressed = lines.filter((line) =>
          line.includes(`explicit capture off ${severity}`),
        );
        expect(suppressed.length).toBeGreaterThan(0);
        for (const record of suppressed) {
          expect(JSON.parse(record)._meta.path?.fileLine).toBeUndefined();
        }
      }
      const records = lines.filter((line) => line.includes(marker));
      expect(records.length).toBeGreaterThan(0);
      for (const record of records) {
        expect(JSON.parse(record)).toMatchObject({
          0: marker,
          // The build may inline the probe into the application entry function.
          _meta: {
            path: { method: expect.stringMatching(/emitPackagedSqliteError|startHostedWorker/) },
          },
        });
      }
    } finally {
      carrier.port1.close();
      carrier.port2.close();
      settings.port1.close();
      settings.port2.close();
      port1.close();
      port2.close();
      await worker.terminate();
    }
  },
  180_000,
);
