import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import type { GatewayClient } from "../src/gateway/client.js";
import type { SessionsListResult } from "../src/gateway/session-utils.types.js";
import { buildMockOpenAiResponsesProvider } from "../src/gateway/test-openai-responses-model.js";
import { reserveTestPortListener } from "../src/test-utils/port-claims.js";
import {
  restartEnv,
  connectRestartClient,
  restartProviderServer,
  restartToolNames,
  writeRestartJsonText,
  restartModelConfig,
  writeRestartToolCall,
} from "./gateway-restart.test-support.js";
import { GATEWAY_RESTART_TEST_KILL_MS } from "./helpers/gateway-restart-budget.js";
import { writeOpenAiResponsesText } from "./helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";
import { createDeferred, withinTest } from "./helpers/promise.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";

const KEY = "agent:main:idle-permission-notice";
const FIRST = "PERMISSION_FIRST_TURN: read AGENTS.md, then finish.";
const SECOND = "PERMISSION_SECOND_TURN: finish without tools.";
const FIRST_DONE = "PERMISSION_FIRST_FINISHED";
const SECOND_DONE = "PERMISSION_SECOND_FINISHED";
const ARTIFACTS = path.resolve(".openclaw/tmp/idle-permission-repro");

it.skipIf(process.platform === "win32")(
  "sends current permission guidance after an idle mode change",
  { timeout: 180_000 },
  async ({ signal }) => {
    await mkdir(ARTIFACTS, { recursive: true });
    const ready = createDeferred();
    const release = createDeferred();
    const failed = createDeferred<never>();
    void failed.promise.catch(() => {});
    const requests: Array<{ phase: string; body: Record<string, unknown> }> = [];
    let phase = "guarded-active";
    let issued = false;
    let ordinal = 0;
    const reservation = await reserveTestPortListener({
      offsets: [0],
      signal,
      createListener: () =>
        restartProviderServer(
          failed,
          async (request, response, body) => {
            expect(request.url).toBe("/v1/responses");
            const tools = restartToolNames(body);
            const input = JSON.stringify(body.input);
            const call = ++ordinal;
            const text = (value: string) => {
              if (body.stream === false) {
                writeRestartJsonText(response, value, `permission_${call}`);
              } else {
                writeOpenAiResponsesText(response, {
                  text: value,
                  messageId: `msg_permission_${call}`,
                  responseId: `resp_permission_${call}`,
                });
              }
            };
            if (!input.includes(FIRST)) {
              text("Synthetic permission probe");
              return;
            }
            requests.push({ phase, body });
            await writeFile(
              path.join(ARTIFACTS, "requests.json"),
              JSON.stringify(requests, null, 2),
            );
            if (!issued) {
              ready.resolve();
              await withinTest(release.promise, signal);
              if (response.destroyed) {
                return;
              }
              issued = true;
              const args = { path: "AGENTS.md" };
              const name = tools.includes("read") ? "read" : "dispatch_action";
              expect(tools).toContain(name);
              writeRestartToolCall(
                response,
                "permission",
                name,
                name === "read" ? args : { id: "read", args },
                call,
              );
              return;
            }
            text(input.includes(SECOND) ? SECOND_DONE : FIRST_DONE);
          },
          { ignoreAborted: true },
        ),
    });
    const model = buildMockOpenAiResponsesProvider(`http://127.0.0.1:${reservation.claim.port}/v1`);
    const noProxy = [process.env.no_proxy ?? process.env.NO_PROXY, "127.0.0.1", "localhost", "::1"]
      .filter(Boolean)
      .join(",");
    const instance = await createOpenClawTestInstance({
      name: "gateway-idle-permission-notice",
      signal,
      startTimeoutMs: 120_000,
      stopTimeoutMs: 10_000,
      gracefulShutdownTimeoutMs: GATEWAY_RESTART_TEST_KILL_MS,
      env: { NO_PROXY: noProxy, no_proxy: noProxy, ...restartEnv, OPENCLAW_NO_RESPAWN: "1" },
    });
    let client: GatewayClient | undefined;
    const race = <T>(promise: Promise<T>) =>
      withinTest(Promise.race([promise, failed.promise]), signal);
    const snapshot = async () => {
      const sessions = await client!.request<SessionsListResult>("sessions.list", {
        agentId: "main",
      });
      return sessions.sessions.find((row) => row.key === KEY);
    };
    const finish = async (marker: string, mode: string) =>
      race(
        vi.waitFor(
          async () => {
            const history = await client!.request("chat.history", { sessionKey: KEY });
            expect(JSON.stringify(history)).toContain(marker);
            expect(await snapshot()).toMatchObject({ hasActiveRun: false, permissionMode: mode });
          },
          { timeout: 30_000 },
        ),
      );
    await runQaGatewayFixture(
      async () => {
        await instance.state.writeConfig({
          update: { checkOnStart: false },
          browser: { enabled: false },
          discovery: { mdns: { mode: "off" } },
          ...(process.env.HTTPS_PROXY ? { proxy: { proxyUrl: process.env.HTTPS_PROXY } } : {}),
          ...restartModelConfig(
            model,
            instance.state.workspaceDir,
            {},
            { catalogRefresh: { enabled: false } },
          ),
          gateway: {
            mode: "local",
            controlUi: { enabled: false },
            bind: "loopback",
            port: instance.port,
            auth: { mode: "token", token: instance.gatewayToken },
          },
        });
        await instance.startGateway();
        client = await connectRestartClient(instance, { mode: "backend" }, signal);
        await client.request("sessions.create", {
          key: KEY,
          agentId: "main",
          permissionMode: "guarded",
        });
        await client.request(
          "chat.send",
          { sessionKey: KEY, message: FIRST, idempotencyKey: "permission-first" },
          { expectFinal: false },
        );
        await race(ready.promise);
        expect(await snapshot()).toMatchObject({ hasActiveRun: true, permissionMode: "guarded" });
        await client.request("sessions.patch", { key: KEY, permissionMode: "workspace" });
        phase = "workspace-live-change";
        release.resolve();
        await finish(FIRST_DONE, "workspace");
        await client.request("sessions.patch", { key: KEY, permissionMode: "guarded" });
        expect(await snapshot()).toMatchObject({ hasActiveRun: false, permissionMode: "guarded" });
        phase = "guarded-idle-change";
        await client.request(
          "chat.send",
          { sessionKey: KEY, message: SECOND, idempotencyKey: "permission-second" },
          { expectFinal: false },
        );
        await finish(SECOND_DONE, "guarded");
        const summary = requests.map(({ phase: requestPhase, body }) => {
          const input = Array.isArray(body.input) ? body.input : [];
          const system = JSON.stringify([
            body.instructions,
            ...input.filter(
              (entry) =>
                entry &&
                typeof entry === "object" &&
                ["system", "developer"].includes(String((entry as Record<string, unknown>).role)),
            ),
          ]);
          const history = JSON.stringify(
            input.filter(
              (entry) =>
                !entry ||
                typeof entry !== "object" ||
                !["system", "developer"].includes(String((entry as Record<string, unknown>).role)),
            ),
          );
          const digest = (value: unknown) =>
            createHash("sha256")
              .update(JSON.stringify(value) ?? "")
              .digest("hex");
          return {
            phase: requestPhase,
            systemHash: digest(system),
            toolsHash: digest(body.tools),
            toolCount: restartToolNames(body).length,
            previousResponseId: body.previous_response_id,
            systemHasWorkspaceNotice: /(?:permissions to|permission mode is) workspace/.test(
              system,
            ),
            historyHasWorkspaceNotice: /(?:permissions to|permission mode is) workspace/.test(
              history,
            ),
            systemHasGuardedNotice: /(?:permissions to|permission mode is) guarded/.test(system),
            historyHasGuardedNotice: /(?:permissions to|permission mode is) guarded/.test(history),
            latestMode: [
              ...history.matchAll(/(?:permissions to|permission mode is) (workspace|guarded)/g),
            ].at(-1)?.[1],
          };
        });
        await writeFile(path.join(ARTIFACTS, "summary.json"), JSON.stringify(summary, null, 2));
        await writeFile(
          path.join(ARTIFACTS, "history.json"),
          JSON.stringify(await client.request("chat.history", { sessionKey: KEY }), null, 2),
        );
        console.log("PERMISSION_REQUEST_SUMMARY", JSON.stringify(summary));
        expect(summary.some((request) => request.historyHasWorkspaceNotice)).toBe(true);
        expect(summary.at(-1)?.phase).toBe("guarded-idle-change");
        expect(summary.at(-1)?.latestMode).toBe("guarded");
        expect(new Set(summary.map((request) => request.systemHash)).size).toBe(1);
        expect(new Set(summary.map((request) => request.toolsHash)).size).toBe(1);
      },
      async () => {
        await writeFile(path.join(ARTIFACTS, "gateway.log"), instance.logs());
        release.resolve();
        await client?.stopAndWait();
      },
      () => instance.cleanup(),
      async () => {
        reservation.listener.closeAllConnections();
        await reservation.releaseListener();
        await reservation.claim.release();
      },
    );
  },
);
