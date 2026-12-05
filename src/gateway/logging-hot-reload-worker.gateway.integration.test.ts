import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { getRuntimeConfig } from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { hasErrnoCode } from "../infra/errno.js";
import { SqliteWorkerBroker } from "../infra/sqlite-worker-broker.js";
import type { LoggingOperations } from "../infra/sqlite-worker-logging.test-support.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  createGatewayConfigPath,
  removeGatewayTempHome,
  setupGatewayTempHome,
} from "./gateway-temp-home.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

it(
  "updates one retained SQLite worker across accepted file reloads",
  { timeout: 240_000 },
  async () => {
    const options = kernelGatewayTestStateOptions("log-reload-worker");
    await withOpenClawTestState(
      {
        ...options,
        env: {
          ...options.env,
          OPENCLAW_TEST_FILE_LOG: "1",
          OPENCLAW_LOG_LEVEL: undefined,
          OPENCLAW_GATEWAY_URL: undefined,
          OPENCLAW_PROFILE: undefined,
          OPENCLAW_SUPERVISOR_MODE: undefined,
        },
      },
      async () => {
        const home = await setupGatewayTempHome({ prefix: "openclaw-log-reload-worker-" });
        const configPath = await createGatewayConfigPath(home.tempHome);
        const file = path.join(home.tempHome, "gateway-proof.log");
        const token = randomUUID();
        let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined;
        const cfg = {
          gateway: { mode: "local", auth: { mode: "token", token }, reload: { mode: "hybrid" } },
          agents: { defaults: { workspace: home.workspaceDir } },
          logging: { file, level: "debug", consoleLevel: "silent" },
          plugins: { enabled: false, slots: { memory: "none" } },
          update: { checkOnStart: false },
        } satisfies OpenClawConfig;
        const readLines = async () => {
          try {
            return (await readFile(file, "utf8")).split("\n").filter(Boolean);
          } catch (error) {
            if (hasErrnoCode(error, "ENOENT")) {
              return [];
            }
            throw error;
          }
        };
        const broker = new SqliteWorkerBroker();
        const accepted = (line: string) =>
          /config source revision \d+ accepted \(file\)/.test(line);
        try {
          gateway = await startGatewayWithClient({ cfg, configPath, token });
          await gateway.server.startupSettled;
          const databasePath = path.join(home.tempHome, "fixture.sqlite");
          await writeFile(databasePath, "");
          const worker = await broker.open<LoggingOperations>({
            moduleUrl: new URL("../infra/sqlite-worker-logging.test-support.ts", import.meta.url),
            databasePath,
            input: { correlateOperations: true },
          });
          if (!worker) {
            throw new Error("Expected fixture worker to open");
          }
          const phase = async (label: string) => {
            const result = await worker.execute({ type: "echo", input: label });
            expect(result.value).toBe(label);
            expect(result.threadId).toBeGreaterThan(0);
            console.log("PROOF worker acknowledged", JSON.stringify(result));
            return result.threadId;
          };
          const change = async (level: "info" | "debug") => {
            const offset = (await readLines()).length;
            await writeFile(
              configPath,
              JSON.stringify({ ...cfg, logging: { ...cfg.logging, level } }),
            );
            await expect
              .poll(() => getRuntimeConfig().logging?.level, {
                timeout: 12_000,
              })
              .toBe(level);
            let line: string | undefined;
            await expect
              .poll(
                async () => {
                  line = (await readLines()).slice(offset).find(accepted);
                  return Boolean(line);
                },
                { timeout: 8_000 },
              )
              .toBe(true);
            console.log(
              "PROOF reload",
              level,
              line?.replaceAll(/"hostname":"[^"]*"/g, '"hostname":"<redacted>"'),
            );
          };
          const before = await phase("debug-before");
          await change("info");
          expect(await phase("info-phase")).toBe(before);
          await change("debug");
          expect(await phase("debug-after")).toBe(before);
          // Closing drains the worker's queued file writes before checking absence.
          await worker.close();
          const messages = (await readFile(file, "utf8"))
            .trim()
            .split("\n")
            .map((line): { message: string } => JSON.parse(line))
            .map(({ message }) => message)
            .filter((message) => message.startsWith("worker fixture execute "));
          console.log("PROOF worker debug records", JSON.stringify(messages));
          expect(messages).toEqual([
            "worker fixture execute debug-before",
            "worker fixture execute debug-after",
          ]);
        } finally {
          try {
            await broker.close();
          } finally {
            try {
              if (gateway) {
                try {
                  await disconnectGatewayClient(gateway.client);
                } finally {
                  await gateway.server.close({ reason: "logging hot-reload proof complete" });
                }
                console.log("PROOF teardown gateway closed");
              }
            } finally {
              await removeGatewayTempHome(home.tempHome);
              home.envSnapshot.restore();
            }
          }
        }
      },
    );
  },
);
