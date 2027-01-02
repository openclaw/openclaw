import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type {
  CronJob,
  CronRunLogEntry,
} from "../../../packages/gateway-protocol/src/schema/cron.types.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import type { ChatPageHost } from "../pages/chat/chat-state-host.ts";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e.ts";
import { observeBackgroundWorkRpc } from "./background-work.real-gateway.test-support.ts";
import { chatControls, assertServedUi, pairFixture } from "./chat-lifecycle.test-support.ts";
import { connectChatGateway, createChatGatewayInstance } from "./chat-real-gateway.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";
import {
  quietFixture as fixture,
  startQuietProvider,
} from "./quiet-automations.real-gateway.test-support.ts";
let instance: Awaited<ReturnType<typeof createChatGatewayInstance>>;
let client: Awaited<ReturnType<typeof connectChatGateway>>;
let provider: Awaited<ReturnType<typeof startQuietProvider>>;
const suite = createControlUiE2eSuite({
  name: "Automation-owned conversation queue",
  startServerBeforeBrowser: true,
  resources: {
    async run(signal) {
      client = await connectChatGateway(instance, signal);
    },
    async close() {
      await client?.stopAndWait();
    },
  },
  async startServer() {
    provider = await startQuietProvider({ queue: true });
    const cleanup = () =>
      runQaGatewayFixture(
        () => instance?.cleanup(),
        () => provider.stop(),
      );
    try {
      instance = await createChatGatewayInstance({
        name: "quiet-race",
        entrypoint: ["dist/index.js"],
        provider: "quiet-fixture",
        model: "agent",
        identity: "Test",
        baseUrl: `http://127.0.0.1:${provider.port}/v1`,
        apiKey: "fixture",
        models: [{ id: "agent", name: "Fixture", input: ["text", "image"] }],
        agents: { ownership: "explicit" },
        defaults: {
          workspace: "${OPENCLAW_WORKSPACE_DIR}",
          models: {
            "quiet-fixture/agent": { params: { transport: "sse", openaiWsWarmup: false } },
          },
        },
        config: {
          cron: { enabled: true },
          update: { checkOnStart: false },
          tools: { profile: "full", codeMode: false, toolSearch: false },
        },
      });
      instance.env.OPENCLAW_WORKSPACE_DIR = instance.state.path("workspace");
      instance.env.OPENCLAW_SKIP_CRON = "0";
      await instance.startGateway();
      return { baseUrl: `http://127.0.0.1:${instance.port}/`, close: cleanup };
    } catch (error) {
      return runQaGatewayFixture(async () => {
        throw error;
      }, cleanup);
    }
  },
});
suite.define(() => {
  it("keeps scheduled check results separate from an image question", async (test) => {
    await suite.runScenario(test, {
      retainedState: () => instance.stateDir,
      run: async (signal) => {
        try {
          const rpc = <T>(m: string, a: Record<string, unknown>) =>
            client.request<T>(m, a, { timeoutMs: 60000 });
          const send = (message: string, attachments: unknown[] = []) =>
            rpc<{ runId: string }>("chat.send", {
              sessionKey: fixture.key,
              message,
              attachments,
              idempotencyKey: randomUUID(),
            });
          const historyMessages = async () =>
            (
              await rpc<{ messages: { content: unknown }[] }>("chat.history", {
                sessionKey: fixture.key,
                limit: 40,
              })
            ).messages;
          const visible = (text: string) =>
            expect
              .poll(
                async () =>
                  (await historyMessages()).filter((m) => JSON.stringify(m.content)?.includes(text))
                    .length,
                { timeout: 45000, interval: 400 },
              )
              .toBe(1);
          await rpc("sessions.create", { key: fixture.key, agentId: "main", label: "Fixture" });
          const context = await suite.newBrowserContext({
            ...createControlUiE2eContextOptions(),
            viewport: { width: 1280, height: 900 },
          });
          const page = await context.newPage();
          const wire = observeBackgroundWorkRpc(page, signal);
          const proof =
            process.env.OPENCLAW_CAPTURE_UI_PROOF === "1"
              ? createControlUiE2eArtifactDir("automation-session-queue")
              : undefined;
          const capture = async (name: string) => {
            if (proof) {
              await page.screenshot({ path: `${proof}/${name}.png` });
            }
          };
          await pairFixture(page, instance);
          await page.goto(controlUiSessionUrl(suite.server.baseUrl, fixture.key));
          await waitForControlUiGatewayReady(page);
          await assertServedUi(page, suite.server.baseUrl);
          const { pane, composer, send: button, stop } = chatControls(page);
          await composer.fill("Watch release readiness.");
          await button.click();
          await visible(fixture.initial);
          const [job] = (await rpc<{ jobs: CronJob[] }>("cron.list", {})).jobs;
          expect(job?.delivery?.mode).toBe("announce");
          if (!job) {
            throw new Error("missing job");
          }
          const runs = async () =>
            (await rpc<{ entries: CronRunLogEntry[] }>("cron.runs", { id: job.id })).entries;
          const finish = async (n: number, status = "ok") => {
            provider.release();
            await expect
              .poll(async () => (await runs()).length, { timeout: 25000, interval: 350 })
              .toBe(n);
            const [r] = await runs();
            expect(r?.status).toBe(status);
            return r;
          };
          provider.next("blocked");
          await provider.waitStarted(signal);
          await finish(1);
          provider.next("no_change");
          await send("QUEUE_BEFORE");
          await visible("ANSWER_BEFORE");
          await provider.waitStarted(signal);
          expect(provider.currentCheck()).toContain(
            'Checks awaiting verification: ["warmer","draft"]',
          );
          const activeRun = () =>
            pane.evaluate(
              (element) => (element as HTMLElement & { state: ChatPageHost }).state.chatRunId,
            );
          const { runId } = await send("QUEUE_IMAGE", [
            {
              type: "image",
              mimeType: "image/png",
              fileName: "sample.png",
              content:
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
            },
          ]);
          const pending = async () => {
            const { pendingInputs } = await rpc<{
              pendingInputs?: {
                waitingFor?: string;
                items: { runId?: string; queued?: boolean }[];
              };
            }>("chat.history", { sessionKey: fixture.key });
            return {
              waitingFor: pendingInputs?.waitingFor,
              queued: pendingInputs?.items.find((input) => input.runId === runId)?.queued,
            };
          };
          await expect
            .poll(pending, { timeout: 9000 })
            .toMatchObject({ queued: true, waitingFor: "automation" });
          const queued = pane.getByText("Waiting for automation to finish", { exact: true });
          await queued.waitFor({ timeout: 12000 });
          expect(await pane.getByRole("button", { name: "Steer queued message" }).count()).toBe(0);
          await capture("queued");
          expect(await activeRun()).not.toBe(runId);
          await page.reload();
          await waitForControlUiGatewayReady(page);
          await queued.waitFor({ timeout: 12000 });
          expect(await activeRun()).not.toBe(runId);
          expect(await queued.count()).toBe(1);
          const { sessionId } = await rpc<{ sessionId: string }>("chat.history", {
            sessionKey: fixture.key,
          });
          expect(
            await rpc("chat.steerNow", {
              sessionKey: fixture.key,
              sessionId,
              runId,
              retryQueued: true,
            }),
          ).toMatchObject({ status: "queued", reason: "incompatible" });
          expect(await pending()).toMatchObject({ queued: true, waitingFor: "automation" });
          await rpc("sessions.patch", { key: fixture.key, elevatedLevel: "off" });
          await composer.fill("QUEUE_EXPLICIT");
          await pane.getByRole("button", { name: "Steer this reply", exact: true }).click();
          const explicit = await wire.waitFor(
            ({ request }) =>
              request.method === "chat.send" &&
              (request.params as { message?: string }).message === "QUEUE_EXPLICIT",
          );
          expect(explicit.request.params).toMatchObject({ queueMode: "steer" });
          expect(explicit.response.ok).toBe(true);
          await expect.poll(() => queued.count(), { timeout: 9000 }).toBe(2);
          expect(provider.answers).toEqual(["BEFORE"]);
          const r = await finish(2);
          expect(r?.result?.outcome).toBe("no_change");
          provider.next("progress");
          provider.release();
          await visible("ANSWER_IMAGE");
          await visible("ANSWER_EXPLICIT");
          await pane.getByText("ANSWER_IMAGE", { exact: true }).waitFor();
          await expect.poll(() => stop.count()).toBe(0);
          await expect.poll(() => queued.count()).toBe(0);
          await capture("answered");
          await send("QUEUE_AFTER");
          await visible("ANSWER_AFTER");
          await provider.waitStarted(signal);
          expect(provider.currentCheck()).toContain(fixture.prompt);
          expect(provider.currentCheck()).not.toContain("Checks awaiting verification:");
          await finish(3);
          provider.next("error");
          await visible(fixture.progress);
          await pane.getByText(fixture.progress, { exact: true }).first().waitFor();
          expect(await pane.getByText("ANSWER_IMAGE", { exact: true }).count()).toBe(1);
          const history = await historyMessages();
          expect(
            history.find((m) => JSON.stringify(m.content).includes("ANSWER_IMAGE")),
          ).toMatchObject({ __openclaw: { runId } });
          expect(
            history.find((m) => JSON.stringify(m.content).includes("ANSWER_EXPLICIT")),
          ).toMatchObject({
            __openclaw: {
              runId: (explicit.request.params as { idempotencyKey: string }).idempotencyKey,
            },
          });
          expect(JSON.stringify(history)).not.toContain("cron-failure-alert:");
          expect(provider.answers).toEqual(["BEFORE", "IMAGE", "EXPLICIT", "AFTER"]);
          await provider.waitStarted(signal);
          await finish(4, "error");
          expect(provider.answers).toEqual(["BEFORE", "IMAGE", "EXPLICIT", "AFTER"]);
        } finally {
          provider.release();
        }
      },
    });
  }, 180000);
});
