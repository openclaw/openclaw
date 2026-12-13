import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, onTestFailed } from "vitest";
import { closeOpenClawAgentDatabasesForTest } from "../../../../src/state/openclaw-agent-db.js";
import { loadBundledPluginFacade } from "../../../../src/test-utils/bundled-plugin-public-surface.js";
import {
  GATEWAY_CLIENT_MODES,
  GATEWAY_CLIENT_NAMES,
} from "../../../../src/utils/message-channel.js";
import { acquireGatewayTestClient } from "../../../helpers/gateway-client.js";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../helpers/openclaw-test-instance.js";
import { runCodexAuthDoctorMigrationProof } from "./codex-auth-product-proof.test-support.js";

const SESSION_KEY = "agent:main:main";
const STEER = "Continue with the reviewed plan.";
const REPLACED_THREAD = "replaced-native-thread";
const ORIGIN = "https://control.example.test";
type AppServerMessage = { method?: string; params?: { threadId?: string } };
type Session = {
  sessionId: string;
  status?: string;
  lastRunError?: string;
  providerReview?: { id: string; canContinue: boolean };
};
let instance: OpenClawTestInstance | undefined;

afterEach(async () => {
  closeOpenClawAgentDatabasesForTest();
  await instance?.cleanup();
  instance = undefined;
});

it(
  "resets agent:main:main paused on a review whose native thread was replaced",
  {
    timeout: 180_000,
  },
  async () => {
    const { CODEX_APP_SERVER_VERSION } = await loadBundledPluginFacade<{
      CODEX_APP_SERVER_VERSION: string;
    }>({ pluginId: "codex", artifactBasename: "test-api.js" });
    const nativeRuntime = { agentRuntime: { id: "codex" } };
    instance = await createOpenClawTestInstance({
      name: "qa-codex-provider-review-reset",
      env: {
        OPENCLAW_QA_CODEX_APP_SERVER_VERSION: CODEX_APP_SERVER_VERSION,
        OPENCLAW_QA_CODEX_FAILURE_KIND: "misalignment",
        OPENCLAW_QA_CODEX_MISALIGNMENT_STEER: STEER,
        OPENCLAW_SKIP_PROVIDERS: undefined,
        OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
      },
      config: {
        gateway: { controlUi: { allowedOrigins: [ORIGIN] } },
        plugins: {
          enabled: true,
          allow: ["codex"],
          entries: {
            codex: {
              enabled: true,
              config: {
                appServer: {
                  mode: "yolo",
                  command: process.execPath,
                  args: [
                    fileURLToPath(
                      new URL("./codex-refusal-app-server.fixture.mjs", import.meta.url),
                    ),
                  ],
                  requestTimeoutMs: 60_000,
                  cyberFailover: { mode: "off" },
                },
              },
            },
          },
        },
        agents: {
          defaults: {
            model: { primary: "openai/gpt-5.4", fallbacks: [] },
            models: { "openai/gpt-5.4": nativeRuntime },
            workspace: "~/workspace",
            skipBootstrap: true,
            timeoutSeconds: 60,
            sandbox: { mode: "off" },
          },
        },
      },
    });
    const currentInstance = instance;
    onTestFailed(() => console.error(currentInstance.logs()));
    const requestLog = instance.state.path("codex-refusal-app-server.jsonl");
    instance.env.OPENCLAW_QA_CODEX_REFUSAL_APP_SERVER_LOG = requestLog;
    await runCodexAuthDoctorMigrationProof(instance, {
      accountId: "qa-codex-review-reset",
      oauthAccess: "synthetic-codex-review-reset-oauth",
      shape: "oauth-only",
    });
    await instance.startGateway();
    const connect = () =>
      acquireGatewayTestClient(
        {
          url: `ws://127.0.0.1:${instance!.port}`,
          connectChallengeTimeoutMs: 0,
          token: instance!.gatewayToken,
          clientName: GATEWAY_CLIENT_NAMES.CONTROL_UI,
          clientDisplayName: "provider-review-reset",
          clientVersion: "1.0.0",
          platform: "test",
          mode: GATEWAY_CLIENT_MODES.WEBCHAT,
          origin: ORIGIN,
        },
        {
          timeoutMs: 30_000,
          timeoutMessage: "control client hello timed out",
          closeMessage: "gateway closed",
        },
      );
    let client = await connect();
    const turnStarts = async () =>
      (await fs.readFile(requestLog, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as AppServerMessage)
        .filter((entry) => entry.method === "turn/start");
    const describe = async () =>
      (await client.request<{ session: Session }>("sessions.describe", { key: SESSION_KEY }))
        .session;
    const waitRun = (runId: string) =>
      client.request<{ status?: string }>(
        "agent.wait",
        { runId, timeoutMs: 60_000 },
        { timeoutMs: 65_000 },
      );
    const send = async (message: string) => {
      const started = await client.request<{ runId: string }>("chat.send", {
        sessionKey: SESSION_KEY,
        message,
        deliver: false,
        idempotencyKey: randomUUID(),
      });
      return (await waitRun(started.runId)).status;
    };
    try {
      expect(await send("Exercise the synthetic provider pause.")).toBe("error");
      const paused = await describe();
      expect(paused.providerReview).toMatchObject({ canContinue: true });
      const [reviewedTurn] = await turnStarts();
      const reviewedThread = reviewedTurn!.params!.threadId!;

      // An earlier failed attempt left the stored binding on a different native thread.
      client.stop();
      await instance.stopGateway();
      const db = new DatabaseSync(path.join(instance.stateDir, "state", "openclaw.sqlite"));
      try {
        const replaced = db
          .prepare(
            "UPDATE plugin_state_entries SET value_json = replace(value_json, ?, ?) WHERE plugin_id = 'codex' AND value_json LIKE ?",
          )
          .run(reviewedThread, REPLACED_THREAD, `%${reviewedThread}%`);
        expect(replaced.changes).toBeGreaterThan(0);
      } finally {
        db.close();
      }
      await instance.startGateway();
      client = await connect();

      const continued = await client.request<{ runId: string }>(
        "sessions.providerReview.continue",
        {
          sessionKey: SESSION_KEY,
          sessionId: paused.sessionId,
          reviewId: paused.providerReview!.id,
          idempotencyKey: randomUUID(),
        },
      );
      expect((await waitRun(continued.runId)).status).toBe("error");
      const failed = await describe();
      expect(failed.providerReview).toMatchObject({ id: paused.providerReview!.id });
      expect(failed.lastRunError).toBe(
        "This chat's Codex thread isn't the one the provider reviewed. Reset the chat (Reset chat in the review dialog, or /reset in a chat channel).",
      );
      expect(await turnStarts()).toHaveLength(1);

      const reset = await client.request<{ ok: boolean; entry?: { sessionId: string } }>(
        "sessions.reset",
        { key: SESSION_KEY },
      );
      expect(reset.ok).toBe(true);
      // The reset sends nothing to the provider.
      expect(await turnStarts()).toHaveLength(1);
      const fresh = await describe();
      expect(fresh.providerReview).toBeUndefined();

      expect(await send("Complete this ordinary later turn.")).toBe("ok");
      expect(await turnStarts()).toHaveLength(2);
      expect((await turnStarts())[1]!.params!.threadId).not.toBe(REPLACED_THREAD);
    } finally {
      client.stop();
    }
  },
);
