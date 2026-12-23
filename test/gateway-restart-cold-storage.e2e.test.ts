import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { createSessionColdStorageFixture } from "../src/config/sessions/session-cold-storage.test-support.js";
import type { GatewayClient } from "../src/gateway/client.js";
import { buildMockOpenAiResponsesProvider } from "../src/gateway/test-openai-responses-model.js";
import { writeGatewayRestartIntentSync } from "../src/infra/restart-intent.js";
import { assertSqliteIntegrity } from "../src/infra/sqlite-integrity.js";
import { resolveOpenClawAgentSqlitePath } from "../src/state/openclaw-agent-db.paths.js";
import { createNodeEvalArgs } from "../src/test-utils/node-process.js";
import { cleanupSessionStateForTest } from "../src/test-utils/session-state-cleanup.js";
import {
  connectRestartClient,
  restartModelConfig,
  restartResumeEnv,
  writeRestartJsonText,
} from "./gateway-restart.test-support.js";
import {
  closeHttpServer,
  listenLoopback,
  readRequestText,
} from "./helpers/gateway-integration-fixtures.js";
import { writeOpenAiResponsesText } from "./helpers/openai-responses-sse.js";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "./helpers/openclaw-test-instance.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";
import { runNodeScript } from "./helpers/run-node-script.js";
import { useAutoCleanupTempDirTracker } from "./helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

async function startGatewayWithMaintenance(instance: OpenClawTestInstance) {
  await instance.startGateway();
  await vi.waitFor(() => expect(instance.logs()).toContain("startup trace: memory.post-ready"), {
    timeout: 20_000,
  });
}

it.skipIf(process.platform === "win32")(
  "closes the databases after canceling a cold selection inside a native SQLite call",
  { timeout: 120_000 },
  async ({ signal }) => {
    const fixture = tempDirs.make("gateway-cold-storage-selection-");
    const flag = (name: string) => path.join(fixture, name);
    const preload = new URL("./fixtures/gateway-cold-storage-cursor.mjs", import.meta.url);
    const instance = await createOpenClawTestInstance({
      name: "gateway-restart-cold-selection",
      signal,
      gatewayCommandPrefix: process.platform === "linux" ? ["node"] : undefined,
      config: {
        plugins: { allow: [], slots: { memory: "none" } },
        browser: { enabled: false },
        gateway: { resources: { profile: "standard" } },
        update: { checkOnStart: false },
        session: {
          maintenance: {
            resetArchiveRetention: false,
            coldStorage: { enabled: false },
          },
        },
      },
      env: {
        ...restartResumeEnv,
        NODE_OPTIONS: `--import=${preload.href}`,
        GATEWAY_COLD_STORAGE_FIXTURE_DIR: fixture,
        GATEWAY_COLD_STORAGE_FIXTURE_SELECTION: "1",
        OPENCLAW_SKIP_CHANNELS: "1",
        OPENCLAW_GATEWAY_RESTART_TRACE: "1",
        OPENCLAW_GATEWAY_STARTUP_TRACE: "1",
      },
    });
    let client: GatewayClient | undefined;
    await runQaGatewayFixture(
      async () => {
        instance.state.applyEnv();
        const storePath = resolveOpenClawAgentSqlitePath({ agentId: "main", env: instance.env });
        const { database } = await createSessionColdStorageFixture(storePath);
        if (process.platform === "linux" && process.versions.bun) {
          await cleanupSessionStateForTest({
            stateDir: instance.stateDir,
            rootPath: instance.state.root,
          });
          const verification = await runNodeScript(
            [
              ...createNodeEvalArgs(
                `
                  const { openOpenClawAgentDatabase } = await import(${JSON.stringify(new URL("../src/state/openclaw-agent-db.ts", import.meta.url).href)});
                  const { openOpenClawStateDatabase } = await import(${JSON.stringify(new URL("../src/state/openclaw-state-db.ts", import.meta.url).href)});
                  const { assertSqliteIntegrity } = await import(${JSON.stringify(new URL("../src/infra/sqlite-integrity.ts", import.meta.url).href)});
                  const { cleanupSessionStateForTest } = await import(${JSON.stringify(new URL("../src/test-utils/session-state-cleanup.ts", import.meta.url).href)});
                  const database = openOpenClawAgentDatabase({ agentId: "main", path: process.argv[1] });
                  assertSqliteIntegrity(database.db, database.path);
                  const state = openOpenClawStateDatabase();
                  assertSqliteIntegrity(state.db, state.path);
                  await cleanupSessionStateForTest({ stateDir: process.env.OPENCLAW_STATE_DIR });
                  process.exit(0);
                `,
                { imports: [new URL("../scripts/tsx.mjs", import.meta.url).href] },
              ),
              storePath,
            ],
            instance.env,
            30_000,
            { signal },
          );
          expect(verification.status, verification.stderr).toBe(0);
        } else {
          assertSqliteIntegrity(database(), storePath);
        }
        await startGatewayWithMaintenance(instance);
        client = await connectRestartClient(instance, { sharedStateMode: "read-only" }, signal);
        const before = await client.request<{ hash: string }>("config.get", {});
        await client.request("config.patch", {
          baseHash: before.hash,
          raw: JSON.stringify({ session: { maintenance: { coldStorage: { enabled: true } } } }),
        });
        await client.request("sessions.storage.run", {});
        const selection = await vi.waitFor(
          async () => {
            expect(existsSync(flag("selection-entered")), instance.logs()).toBe(true);
            const receipt = JSON.parse(await readFile(flag("selection-entered"), "utf8")) as {
              pid: number;
              ppid: number;
            };
            expect(receipt.pid).toBeGreaterThan(0);
            return receipt;
          },
          { timeout: 20_000 },
        );
        await writeFile(flag("release"), "");
        const pid = instance.child?.pid;
        expect(pid).toBeDefined();
        if (process.platform === "linux") {
          const broker = /spawn broker ready pid=(\d+)/u.exec(instance.logs());
          expect(broker, instance.logs()).not.toBeNull();
          expect(selection.ppid).toBe(Number(broker?.[1]));
        }
        expect(
          writeGatewayRestartIntentSync({
            env: instance.env,
            targetPid: pid!,
            intent: { reason: "gateway.restart", force: true, waitMs: 1000 },
          }),
        ).toBe(true);
        const startedAt = performance.now();
        expect(process.kill(pid!, "SIGUSR2")).toBe(true);
        await vi.waitFor(
          () =>
            expect(instance.logs()).toMatch(
              /restart\.close\.periodic-maintenance\.session-cold-storage \d/u,
            ),
          { timeout: 2_000 },
        );
        expect(performance.now() - startedAt).toBeLessThan(2_000);
        expect(selection.pid).not.toBe(pid);
        expect(() => process.kill(selection.pid, 0)).toThrowError(
          expect.objectContaining({ code: "ESRCH" }),
        );
        expect(existsSync(flag("selection-returned"))).toBe(false);
        await vi.waitFor(
          () => {
            expect(existsSync(flag("openclaw-agent.sqlite.closed")), instance.logs()).toBe(true);
            expect(existsSync(flag("openclaw.sqlite.closed")), instance.logs()).toBe(true);
          },
          { timeout: 30_000 },
        );
        expect(existsSync(flag("selection-returned"))).toBe(false);
      },
      () => client?.stopAndWait(),
      () => instance.cleanup(),
      () => instance.state.restoreEnv(),
    );
  },
);

it.skipIf(process.platform === "win32")(
  "closes both databases after SIGUSR2 revokes an in-flight cold archive transaction",
  { timeout: 120_000 },
  async ({ signal, onTestFinished }) => {
    const fixture = tempDirs.make("gateway-cold-storage-transaction-");
    const flag = (name: string) => path.join(fixture, name);
    const preload = new URL("./fixtures/gateway-cold-storage-cursor.mjs", import.meta.url);
    const sessionKey = "agent:main:archive-restart";
    const message = "Keep this turn across the archive restart.";
    const result = "The turn resumed after archive cancellation.";
    let turnEntered = false;
    let responseId = 0;
    const provider = createServer((request, response) => {
      void (async () => {
        const body = asRecord(JSON.parse(await readRequestText(request)));
        const input = JSON.stringify(body.input);
        const id = String(++responseId);
        if (body.stream === false) {
          writeRestartJsonText(response, "Synthetic response", id);
        } else if (
          input?.includes(message) &&
          !input.includes("The Gateway restarted while you were working.")
        ) {
          response.writeHead(200, { "Content-Type": "text/event-stream" });
          response.write(": turn active\n\n");
          turnEntered = true;
        } else {
          writeOpenAiResponsesText(response, {
            text: input?.includes(message) ? result : "Synthetic response",
            responseId: `resp_${id}`,
            messageId: `msg_${id}`,
          });
        }
      })().catch((error: unknown) => {
        response.destroy(error instanceof Error ? error : undefined);
      });
    });
    onTestFinished(() => closeHttpServer(provider));
    const baseUrl = await listenLoopback(provider);
    const model = buildMockOpenAiResponsesProvider(`${baseUrl}/v1`);
    const instance = await createOpenClawTestInstance({
      name: "gateway-restart-cold-storage",
      signal,
      config: {
        ...restartModelConfig(model, undefined),
        gateway: { resources: { profile: "lean" } },
        plugins: { allow: ["openai"], slots: { memory: "none" } },
        update: { checkOnStart: false },
        browser: { enabled: false },
        session: {
          maintenance: {
            mode: "enforce",
            resetArchiveRetention: false,
            coldStorage: { enabled: false },
          },
        },
      },
      env: {
        ...restartResumeEnv,
        NODE_OPTIONS: `--import=${preload.href}`,
        GATEWAY_COLD_STORAGE_FIXTURE_DIR: fixture,
        OPENCLAW_SKIP_CHANNELS: "1",
        OPENCLAW_GATEWAY_RESTART_TRACE: "1",
        OPENCLAW_GATEWAY_STARTUP_TRACE: "1",
      },
    });
    let client: GatewayClient | undefined;
    await runQaGatewayFixture(
      async () => {
        instance.state.applyEnv();
        await createSessionColdStorageFixture(
          resolveOpenClawAgentSqlitePath({ agentId: "main", env: instance.env }),
        );
        await startGatewayWithMaintenance(instance);
        client = await connectRestartClient(instance, { sharedStateMode: "read-only" }, signal);
        await client.request("sessions.create", {
          key: sessionKey,
          agentId: "main",
          permissionMode: "full",
        });
        await client.request("chat.send", {
          sessionKey,
          message,
          idempotencyKey: "archive-restart-turn",
        });
        await vi.waitFor(() => expect(turnEntered, instance.logs()).toBe(true), {
          timeout: 20_000,
        });
        const before = await client.request<{ hash: string }>("config.get", {});
        await client.request("config.patch", {
          baseHash: before.hash,
          raw: JSON.stringify({ session: { maintenance: { coldStorage: { enabled: true } } } }),
        });
        await client.request("sessions.storage.run", {});
        await vi.waitFor(() => expect(existsSync(flag("entered")), instance.logs()).toBe(true), {
          timeout: 20_000,
        });
        const pid = instance.child?.pid;
        expect(pid).toBeDefined();
        expect(
          writeGatewayRestartIntentSync({
            env: instance.env,
            targetPid: pid!,
            intent: { reason: "gateway.restart", force: true, waitMs: 1000 },
          }),
        ).toBe(true);
        expect(process.kill(pid!, "SIGUSR2")).toBe(true);
        await vi.waitFor(
          () => expect(instance.logs()).toContain("restart.close.session-markers.begin"),
          { timeout: 10_000 },
        );
        await writeFile(flag("release"), "");
        await vi.waitFor(
          () => {
            expect(existsSync(flag("openclaw-agent.sqlite.closed")), instance.logs()).toBe(true);
            expect(existsSync(flag("openclaw.sqlite.closed")), instance.logs()).toBe(true);
          },
          { timeout: 30_000 },
        );
        expect(existsSync(flag("rolled-back"))).toBe(true);
        expect(existsSync(flag("continued"))).toBe(false);
        await vi.waitFor(
          async () => {
            const response = await fetch(`${instance.url.replace(/^ws/u, "http")}/readyz`);
            expect(response.status).toBe(200);
          },
          { timeout: 30_000 },
        );
        await client.stopAndWait();
        client = await connectRestartClient(instance, { sharedStateMode: "read-only" }, signal);
        await vi.waitFor(
          async () => {
            const history = await client?.request<{ messages: { role: string }[] }>(
              "chat.history",
              { sessionKey },
            );
            expect(
              history?.messages.filter(
                (entry) => entry.role === "user" && JSON.stringify(entry).includes(message),
              ),
            ).toHaveLength(1);
            expect(
              history?.messages.filter(
                (entry) => entry.role === "assistant" && JSON.stringify(entry).includes(result),
              ),
            ).toHaveLength(1);
          },
          { timeout: 30_000 },
        );
      },
      () => writeFile(flag("release"), ""),
      () => client?.stopAndWait(),
      () => instance.cleanup(),
      () => instance.state.restoreEnv(),
    );
  },
);
