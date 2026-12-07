import { readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { expect, it } from "vitest";
import type { CronJob } from "../../../packages/gateway-protocol/src/schema/cron.types.js";
import { reserveTestPortListener } from "../../../src/test-utils/port-claims.js";
import type { OpenClawTestInstance } from "../../../test/helpers/openclaw-test-instance.js";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.js";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { navigateToControlUiSession } from "../test-helpers/control-ui-e2e-session-urls.ts";
import { waitForControlUiRoute } from "../test-helpers/control-ui-e2e.ts";
import { observeLayoutShifts } from "../test-helpers/control-ui-layout-shift.ts";
import { callGateway, createChatGatewayInstance } from "./chat-real-gateway.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.js";

let instance: OpenClawTestInstance;
let resetAt = 0;
let upstreamRequests = 0;
let toolRequested = false;
let unknownReset = false;
const requests: Array<{
  messages: Array<{ role: string; content?: unknown; tool_call_id?: string }>;
}> = [];
const suite = createControlUiE2eSuite({
  name: "Schedule Try again after a usage limit in a real chat",
  startServerBeforeBrowser: true,
  async startServer() {
    const upstream = await reserveTestPortListener({
      offsets: [0],
      createListener: () =>
        createServer((request, response) => {
          void buffer(request).then((body) => {
            if (request.url === "/v1/models") {
              response.writeHead(200, { "content-type": "application/json" });
              response.end(JSON.stringify({ data: [{ id: "current" }] }));
              return;
            }
            upstreamRequests += 1;
            const input = JSON.parse(body.toString());
            requests.push(input);
            const complete = (delta: Record<string, unknown>, finish: string) => {
              response.writeHead(200, { "content-type": "text/event-stream" });
              const chunk = (part: Record<string, unknown>, finish_reason: string | null) =>
                "data: " +
                JSON.stringify({
                  id: "fixture-response",
                  object: "chat.completion.chunk",
                  created: Math.floor(Date.now() / 1000),
                  model: "current",
                  choices: [{ index: 0, delta: part, finish_reason }],
                }) +
                "\n\n";
              response.write(chunk({ role: "assistant", ...delta }, null));
              response.end(chunk({}, finish) + "data: [DONE]\n\n");
            };
            if (!toolRequested) {
              toolRequested = true;
              complete(
                {
                  tool_calls: [
                    {
                      index: 0,
                      id: "checkpoint-write",
                      type: "function",
                      function: {
                        name: "write",
                        arguments: JSON.stringify({
                          path: path.join(instance.state.workspaceDir, "report-checkpoint.txt"),
                          content: "checkpoint saved",
                        }),
                      },
                    },
                  ],
                },
                "tool_calls",
              );
              return;
            }
            if (resetAt && Date.now() >= resetAt && !unknownReset) {
              complete(
                {
                  content:
                    "I found the saved checkpoint and continued without repeating the write.",
                },
                "stop",
              );
              return;
            }
            resetAt ||= Date.now() + 180_000;
            response.writeHead(429, {
              "content-type": "application/json",
              ...(!unknownReset
                ? { "retry-after": String(Math.ceil((resetAt - Date.now()) / 1000)) }
                : {}),
            });
            response.end(
              JSON.stringify({
                error: {
                  message: "Usage limit reached. Please try again later.",
                  type: "usage_limit_reached",
                  code: "usage_limit_reached",
                },
              }),
            );
          });
        }),
    });
    instance = await createChatGatewayInstance({
      name: "chat-usage-reset",
      env: { OPENCLAW_SKIP_CRON: "0" },
      provider: "fixture",
      identity: "Assistant",
      model: "current",
      api: "openai-completions",
      apiKey: "synthetic-fixture-key",
      baseUrl: `http://127.0.0.1:${upstream.claim.port}/v1`,
      models: [{ id: "current", name: "Fixture model" }],
      config: {
        cron: { enabled: true },
        update: { checkOnStart: false },
        browser: { enabled: false },
      },
    });
    const close = async () => {
      try {
        await instance.cleanup();
      } finally {
        upstream.listener.closeAllConnections();
        await upstream.releaseListener();
        await upstream.claim.release();
      }
    };
    await instance.startGateway().catch(async (error: unknown) => {
      await close();
      throw error;
    });
    try {
      const cronStatus: { enabled: boolean } = JSON.parse(
        await callGateway(instance, "cron.status", {}),
      );
      expect(cronStatus.enabled).toBe(true);
    } catch (error) {
      await close();
      throw error;
    }
    return { baseUrl: `http://127.0.0.1:${instance.port}/`, close };
  },
});

suite.define(() => {
  it("offers a one-shot continuation only for a known reset", async () => {
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        const cancelRequests: Array<{ id?: unknown; expectedConfigRevision?: unknown }> = [];
        page.on("websocket", (socket) =>
          socket.on("framesent", ({ payload }) => {
            const packet = JSON.parse(String(payload));
            if (packet.type === "req" && packet.method === "cron.remove") {
              cancelRequests.push(packet.params);
            }
          }),
        );
        let handoff = await instance.cli(["dashboard", "--json"]);
        await expect
          .poll(
            async () => {
              if (handoff.code !== 0 && /still preparing/u.test(handoff.stderr)) {
                handoff = await instance.cli(["dashboard", "--json"]);
              }
              return /still preparing/u.test(handoff.stderr);
            },
            { timeout: 120_000, interval: 1_000 },
          )
          .toBe(false);
        expect(handoff.code, handoff.stderr).toBe(0);
        const { browserUrl }: { browserUrl: string } = JSON.parse(handoff.stdout);
        const url = new URL("chat", browserUrl);
        url.hash = new URL(browserUrl).hash;
        await page.goto(url.href);
        await waitForControlUiGatewayReady(page);
        await page
          .getByRole("textbox", { name: "Chat composer", exact: true })
          .fill("Write report-checkpoint.txt with checkpoint saved, then finish the report.");
        await page.getByRole("button", { name: "Send message", exact: true }).click();
        const failure = page.locator(".chat-run-failure").last();
        await failure.waitFor({ timeout: 90_000 });
        expect(upstreamRequests).toBeGreaterThan(1);
        expect(resetAt).toBeGreaterThan(0);
        const checkpoint = path.join(instance.state.workspaceDir, "report-checkpoint.txt");
        expect(await readFile(checkpoint, "utf8")).toBe("checkpoint saved");
        const writtenAt = (await stat(checkpoint)).mtimeMs;
        const stage = process.env.OPENCLAW_USAGE_RESET_BASELINE === "1" ? "before" : "after";
        const history: {
          messages: Array<{
            openclawRunError?: { runId: string; cause?: { rateLimitResetAt?: number } };
          }>;
        } = JSON.parse(
          await callGateway(instance, "chat.history", {
            sessionKey: "agent:main:main",
            agentId: "main",
          }),
        );
        const notices = history.messages.flatMap((message) =>
          message.openclawRunError ? [message.openclawRunError] : [],
        );
        await writeFile(
          path.join(suite.artifactDir, stage + "-failure-notices.json"),
          JSON.stringify({ resetAt, notices }, null, 2),
        );
        if (stage === "after") {
          expect(notices.at(-1)?.cause?.rateLimitResetAt).toBeGreaterThan(Date.now());
        }
        const schedule = failure.getByRole("button", { name: "Try again at reset", exact: true });
        if (stage === "after") {
          await schedule.waitFor();
        }
        const frame = await takeControlUiScreenshotFrame(page, failure, [failure], {
          animations: "disabled",
          elements: [failure],
        });
        await writeFile(path.join(suite.artifactDir, stage + "-clean.png"), frame.png);
        await writeFile(
          path.join(suite.artifactDir, stage + "-geometry.json"),
          JSON.stringify(
            {
              viewport: page.viewportSize(),
              elements: frame.elements.map(({ bounds, pixelBounds }) => ({ bounds, pixelBounds })),
              scale: await page.evaluate(() => window.devicePixelRatio),
            },
            null,
            2,
          ),
        );
        await writeFile(
          path.join(suite.artifactDir, "evidence.json"),
          JSON.stringify(
            {
              fixture:
                "Only provider HTTP responses are synthetic; real Gateway, chat, transcript and Control UI.",
              resetAt,
              upstreamRequests,
              stage,
            },
            null,
            2,
          ),
        );
        if (process.env.OPENCLAW_USAGE_RESET_STATE_PROOF === "1") {
          for (const width of [400, 820, 1280]) {
            // Fix the viewport before loading the app, not during responsive CSS activation.
            const layoutPage = await page.context().newPage();
            try {
              await layoutPage.setViewportSize({ width, height: 900 });
              const layoutHandoff = await instance.cli(["dashboard", "--json"]);
              expect(layoutHandoff.code, layoutHandoff.stderr).toBe(0);
              const layoutUrl: string = JSON.parse(layoutHandoff.stdout).browserUrl;
              const usage = new URL("usage", layoutUrl);
              usage.hash = new URL(layoutUrl).hash;
              await layoutPage.goto(usage.href);
              await waitForControlUiGatewayReady(layoutPage);
              await waitForControlUiRoute(layoutPage, { routeId: "usage" });
              const shifts = await observeLayoutShifts(layoutPage);
              try {
                await navigateToControlUiSession(layoutPage, "agent:main:main");
                const notice = layoutPage.locator(".chat-run-failure").last();
                await notice.getByRole("button", { name: "Try again", exact: true }).waitFor();
                if (stage === "after") {
                  await notice
                    .getByRole("button", { name: "Try again at reset", exact: true })
                    .waitFor();
                }
                await writeFile(
                  path.join(suite.artifactDir, `${stage}-${width}-clean.png`),
                  (
                    await takeControlUiScreenshotFrame(layoutPage, notice, [notice], {
                      animations: "disabled",
                    })
                  ).png,
                );
                const layout = await shifts.evaluate((probe) => probe.read());
                await writeFile(
                  path.join(suite.artifactDir, `${stage}-layout-${width}.json`),
                  JSON.stringify(layout),
                );
                expect.soft(layout.value, `Chat navigation layout shift at ${width}px`).toBe(0);
              } finally {
                await shifts.evaluate((probe) => probe.stop());
                await shifts.dispose();
              }
            } finally {
              await layoutPage.close();
            }
          }
        }
        if (stage === "before") {
          expect(await schedule.count()).toBe(0);
          return;
        }
        await schedule.click();
        const cancel = failure.getByRole("button", { name: "Cancel scheduled retry", exact: true });
        await cancel.waitFor();
        await writeFile(
          path.join(suite.artifactDir, "scheduled-clean.png"),
          (await takeControlUiScreenshotFrame(page, failure, [cancel], { animations: "disabled" }))
            .png,
        );
        const jobs = async () => {
          const inventory: { jobs: CronJob[] } = JSON.parse(
            await callGateway(instance, "cron.list", { includeDisabled: true }),
          );
          return {
            inventory: inventory.jobs,
            jobs: inventory.jobs.filter(
              (job) => job.declarationKey === `chat-retry:${notices.at(-1)?.runId}`,
            ),
          };
        };
        const created = await jobs();
        await writeFile(
          path.join(suite.artifactDir, "created-automations.json"),
          JSON.stringify(created.inventory, null, 2),
        );
        const saved = created.jobs;
        expect(saved).toHaveLength(1);
        expect(saved[0]?.schedule.kind).toBe("at");
        expect(saved[0]?.payload).toMatchObject({
          kind: "agentTurn",
          message:
            "Continue from where you stopped. Check which actions already completed before retrying anything.",
        });
        expect(saved[0]?.sessionTarget).toBe("session:agent:main:main");
        await cancel.click();
        await expect.poll(async () => (await jobs()).jobs.length).toBe(0);
        expect(saved[0]?.configRevision).toBeTypeOf("string");
        expect(cancelRequests).toContainEqual({
          id: saved[0]?.id,
          expectedConfigRevision: saved[0]?.configRevision,
        });
        if (process.env.OPENCLAW_USAGE_RESET_STATE_PROOF === "1") {
          // Keep real Gateway responses; reject only cron reads through its parameter validation.
          let rejectReads = true;
          await page.routeWebSocket("**", (socket) => {
            const server = socket.connectToServer();
            socket.onMessage((message) => {
              if (typeof message === "string") {
                const packet = JSON.parse(message);
                if (
                  rejectReads &&
                  packet.type === "req" &&
                  ["cron.list", "cron.status"].includes(packet.method)
                ) {
                  server.send(
                    JSON.stringify({ ...packet, params: { invalidProofParameter: true } }),
                  );
                  return;
                }
              }
              server.send(message);
            });
            server.onMessage((message) => socket.send(message));
          });
          await page.reload();
          await waitForControlUiGatewayReady(page);
          const retryRead = failure.getByRole("button", {
            name: "Couldn’t check scheduled retry. Try again.",
            exact: true,
          });
          await retryRead.waitFor({ timeout: 60_000 });
          await writeFile(
            path.join(suite.artifactDir, "read-error-clean.png"),
            (
              await takeControlUiScreenshotFrame(page, failure, [retryRead], {
                animations: "disabled",
              })
            ).png,
          );
          rejectReads = false;
          await retryRead.click();
          await schedule.waitFor();
        }
        await schedule.click();
        await cancel.waitFor();
        const scheduledId = (await jobs()).jobs[0]?.id;
        expect(scheduledId).toBeDefined();
        expect(Date.now()).toBeLessThan(resetAt);
        await instance.stopGateway();
        await instance.startGateway();
        await page.reload();
        await waitForControlUiGatewayReady(page);
        await cancel.waitFor({ timeout: 30_000 });
        expect((await jobs()).jobs[0]?.id).toBe(scheduledId);
        const completedReply = page.getByRole("paragraph").filter({
          hasText: /^I found the saved checkpoint and continued without repeating the write\.$/,
        });
        await completedReply.waitFor({ timeout: 240_000 });
        expect((await stat(checkpoint)).mtimeMs).toBe(writtenAt);
        await writeFile(
          path.join(suite.artifactDir, "provider-requests.json"),
          JSON.stringify(requests, null, 2),
        );
        const continuation = requests.at(-1)!;
        // Historical tool outcomes may be textualized by the provider transport.
        expect(
          continuation.messages.filter(
            (message) =>
              ["tool", "user"].includes(message.role) &&
              JSON.stringify(message.content).includes(
                `Successfully wrote 16 bytes to ${checkpoint}`,
              ),
          ),
        ).toHaveLength(1);
        expect(
          continuation.messages.filter(
            (message) =>
              message.role === "user" &&
              JSON.stringify(message.content).includes("Write report-checkpoint.txt"),
          ),
        ).toHaveLength(1);
        expect(JSON.stringify(continuation.messages)).toContain("Continue from where you stopped.");
        await expect.poll(async () => (await jobs()).jobs.length).toBe(0);
        await writeFile(
          path.join(suite.artifactDir, "continued-clean.png"),
          (
            await takeControlUiScreenshotFrame(
              page,
              page.locator(".chat-thread"),
              [completedReply],
              { animations: "disabled" },
            )
          ).png,
        );
        unknownReset = true;
        await page
          .getByRole("textbox", { name: "Chat composer", exact: true })
          .fill("Check the next report.");
        await page.getByRole("button", { name: "Send message", exact: true }).click();
        await expect
          .poll(() => page.locator(".chat-run-failure").count(), { timeout: 90_000 })
          .toBe(2);
        expect(
          await page
            .locator(".chat-run-failure")
            .last()
            .getByRole("button", { name: "Try again at reset", exact: true })
            .count(),
        ).toBe(0);
        await writeFile(
          path.join(suite.artifactDir, "evidence.json"),
          JSON.stringify(
            {
              fixture:
                "Protocol-level synthetic provider; real Gateway, browser, tool execution, cron persistence and session dispatch",
              resetAt,
              upstreamRequests,
              scheduledId,
              restart: true,
              readErrorProof:
                process.env.OPENCLAW_USAGE_RESET_STATE_PROOF === "1"
                  ? "Real Gateway parameter validation rejected deliberately invalid cron reads, then valid reads were restored. No fabricated RPC responses."
                  : undefined,
              cancelledJobRemoved: true,
              continuationSawCompletedTool: true,
              checkpointNotRewritten: true,
              unknownResetNotScheduled: true,
            },
            null,
            2,
          ),
        );
      },
    );
  }, 360_000);
});
