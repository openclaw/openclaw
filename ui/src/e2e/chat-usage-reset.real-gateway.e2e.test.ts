import { readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { expect, it } from "vitest";
import type {
  CronAddResult,
  CronJob,
} from "../../../packages/gateway-protocol/src/schema/cron.types.js";
import { reserveTestPortListener } from "../../../src/test-utils/port-claims.js";
import type { OpenClawTestInstance } from "../../../test/helpers/openclaw-test-instance.js";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.js";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { navigateToControlUiSession } from "../test-helpers/control-ui-e2e-session-urls.ts";
import { waitForControlUiRoute } from "../test-helpers/control-ui-e2e.ts";
import { observeLayoutShifts } from "../test-helpers/control-ui-layout-shift.ts";
import {
  callGateway,
  connectChatGateway,
  createChatGatewayInstance,
} from "./chat-real-gateway.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.js";

let instance: OpenClawTestInstance;
let resetAt = 0;
let upstreamRequests = 0;
let toolRequested = false;
let unknownReset = false;
const requests: Array<{
  messages: Array<{ role: string; content?: unknown; tool_call_id?: string }>;
}> = [];
type ContractCase = {
  kind: "stop" | "input" | "failure";
  sessionKey: string;
  marker: string;
  checkpoint: string;
  wrote: boolean;
  continuationCalls: number;
  requests: Array<{ atMs: number; messages: unknown }>;
  job?: CronJob;
};
const contractCases = new Map<string, ContractCase>();
let contractResetAt = 0;
let holdingRequests = 0;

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
            if (JSON.stringify(input.messages).includes("[quota-holding-stop]")) {
              holdingRequests += 1;
              response.writeHead(200, { "content-type": "text/event-stream" });
              response.write(
                "data: " +
                  JSON.stringify({
                    id: "holding-response",
                    object: "chat.completion.chunk",
                    created: Math.floor(Date.now() / 1000),
                    model: "current",
                    choices: [
                      {
                        index: 0,
                        delta: { role: "assistant", content: "Waiting for Stop." },
                        finish_reason: null,
                      },
                    ],
                  }) +
                  "\n\n",
              );
              return;
            }
            const contractCase = [...contractCases.values()].find((entry) =>
              JSON.stringify(input.messages).includes(entry.marker),
            );
            if (contractCase) {
              contractCase.requests.push({ atMs: Date.now(), messages: input.messages });
              if (!contractCase.wrote) {
                contractCase.wrote = true;
                complete(
                  {
                    tool_calls: [
                      {
                        index: 0,
                        id: `checkpoint-${contractCase.kind}`,
                        type: "function",
                        function: {
                          name: "write",
                          arguments: JSON.stringify({
                            path: contractCase.checkpoint,
                            content: "checkpoint saved",
                          }),
                        },
                      },
                    ],
                  },
                  "tool_calls",
                );
              } else if (contractResetAt && Date.now() >= contractResetAt) {
                if (contractCase.kind === "failure") {
                  const continuationCount = input.messages.filter(
                    (message: { role: string; content?: unknown }) =>
                      message.role === "user" &&
                      JSON.stringify(message.content).includes(
                        "Continue from where you stopped. Check which actions already completed before retrying anything.",
                      ),
                  ).length;
                  if (continuationCount > contractCase.continuationCalls) {
                    contractCase.continuationCalls = continuationCount;
                    complete(
                      {
                        tool_calls: [
                          {
                            index: 0,
                            id: `attempt-${contractCase.continuationCalls}`,
                            type: "function",
                            function: {
                              name: "write",
                              arguments: JSON.stringify({
                                path: `${contractCase.checkpoint}.continuation`,
                                content: String(contractCase.continuationCalls),
                              }),
                            },
                          },
                        ],
                      },
                      "tool_calls",
                    );
                    return;
                  }
                  response.writeHead(503, { "content-type": "application/json" });
                  response.end(
                    JSON.stringify({
                      error: { message: "Server overloaded", type: "server_error" },
                    }),
                  );
                } else {
                  complete({ content: `Continuation completed for ${contractCase.kind}.` }, "stop");
                }
              } else {
                contractResetAt ||= Date.now() + 180_000;
                response.writeHead(429, {
                  "content-type": "application/json",
                  "retry-after": String(Math.ceil((contractResetAt - Date.now()) / 1000)),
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
              }
              return;
            }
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
    const fixtureProviders = [
      "fixture",
      "fixture-stop",
      "fixture-input",
      "fixture-failure",
      "fixture-holding",
    ];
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
      defaults: { modelPolicy: { allow: fixtureProviders.map((provider) => `${provider}/*`) } },
      config: {
        // Each independent scenario has its own synthetic provider quota, not a bypassed cooldown.
        models: {
          catalogRefresh: { enabled: false },
          providers: Object.fromEntries(
            fixtureProviders.map((provider) => [
              provider,
              {
                api: "openai-completions",
                apiKey: `synthetic-${provider}-key`,
                baseUrl: `http://127.0.0.1:${upstream.claim.port}/v1`,
                models: [{ id: "current", name: "Fixture model" }],
              },
            ]),
          ),
        },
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
  }, 600_000);
  it("cancels pending retries on Stop or accepted input and never schedules a failed continuation twice", async (test) => {
    contractCases.clear();
    contractResetAt = 0;
    for (const kind of ["stop", "input", "failure"] as const) {
      contractCases.set(kind, {
        kind,
        sessionKey: `agent:main:quota-${kind}`,
        marker: `[quota-proof:${kind}]`,
        checkpoint: path.join(instance.state.workspaceDir, `quota-${kind}-checkpoint.txt`),
        wrote: false,
        continuationCalls: 0,
        requests: [],
      });
    }
    let client = await connectChatGateway(instance, test.signal);
    type RecordedRun = {
      jobId: string;
      runId?: string;
      runAtMs?: number;
      ts: number;
      status?: string;
      nextRunAtMs?: number;
    };
    const listJobs = async () =>
      (
        await client.request<{ jobs: CronJob[] }>("cron.list", {
          includeDisabled: true,
          limit: 100,
        })
      ).jobs;
    const readRuns = async () =>
      (await client.request<{ entries: RecordedRun[] }>("cron.runs", { scope: "all", limit: 100 }))
        .entries;
    const runsFor = (entries: RecordedRun[], id: string) =>
      entries.filter((entry) => entry.jobId === id);
    const restart = async () => {
      await client.stopAndWait();
      await instance.stopGateway();
      await instance.startGateway();
      client = await connectChatGateway(instance, test.signal);
    };
    try {
      await suite.withPage(
        { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
        async ({ page }) => {
          const liveRuns: Array<{ sessionKey: string; runId: string }> = [];
          page.on("websocket", (socket) =>
            socket.on("framereceived", ({ payload }) => {
              const frame: {
                type?: string;
                event?: string;
                payload?: { sessionKey?: string; runId?: string; state?: string };
              } = JSON.parse(String(payload));
              if (
                frame.type === "event" &&
                (frame.event === "chat" || frame.event === "agent") &&
                frame.payload?.sessionKey &&
                frame.payload.runId
              ) {
                liveRuns.push({ sessionKey: frame.payload.sessionKey, runId: frame.payload.runId });
              }
            }),
          );
          const handoff = await instance.cli(["dashboard", "--json"]);
          expect(handoff.code, handoff.stderr).toBe(0);
          const { browserUrl }: { browserUrl: string } = JSON.parse(handoff.stdout);
          await page.goto(browserUrl);
          await waitForControlUiGatewayReady(page);
          for (const scenario of contractCases.values()) {
            await client.request("sessions.create", {
              key: scenario.sessionKey,
              agentId: "main",
              label: `Quota ${scenario.kind} proof`,
              model: `fixture-${scenario.kind}/current`,
            });
            await navigateToControlUiSession(page, scenario.sessionKey);
            const pane = page.locator("openclaw-chat-pane.chat-pane-cache__pane--active");
            const composer = pane.getByRole("textbox", { name: "Chat composer", exact: true });
            await composer.fill(
              `Write ${path.basename(scenario.checkpoint)} with checkpoint saved, then finish. ${scenario.marker}`,
            );
            await pane.getByRole("button", { name: "Send message", exact: true }).click();
            const failure = pane.locator(".chat-run-failure").last();
            const schedule = failure.getByRole("button", {
              name: "Try again at reset",
              exact: true,
            });
            await schedule.waitFor({ timeout: 90_000 });
            await schedule.click();
            await failure
              .getByRole("button", { name: "Cancel scheduled retry", exact: true })
              .waitFor();
            const matching = (await listJobs()).filter(
              (job) =>
                job.sessionTarget === `session:${scenario.sessionKey}` &&
                job.declarationKey?.startsWith("chat-retry:"),
            );
            expect(matching).toHaveLength(1);
            scenario.job = matching[0]!;
            expect(await readFile(scenario.checkpoint, "utf8")).toBe("checkpoint saved");
            if (scenario.kind === "input") {
              await composer.fill("This unsent draft must not cancel anything.");
            }
          }
          const stopped = contractCases.get("stop")!;
          const input = contractCases.get("input")!;
          const failed = contractCases.get("failure")!;
          const beforeInput = (await listJobs()).find((job) => job.id === input.job!.id);
          expect(beforeInput?.enabled).toBe(true);
          const unrelatedResult = await client.request<CronAddResult>("cron.add", {
            name: "Unrelated proof reminder",
            declarationKey: "proof:unrelated-reminder",
            agentId: "main",
            sessionKey: input.sessionKey,
            owner: { agentId: "main", sessionKey: input.sessionKey },
            enabled: true,
            schedule: { kind: "at", at: new Date(Date.now() + 3_600_000).toISOString() },
            sessionTarget: `session:${input.sessionKey}`,
            wakeMode: "now",
            payload: { kind: "agentTurn", message: "Unrelated reminder." },
            delivery: { mode: "none" },
          });
          const unrelated = "job" in unrelatedResult ? unrelatedResult.job : unrelatedResult;
          const holdingResult = await client.request<CronAddResult>("cron.add", {
            name: "Internal turn for exact Stop proof",
            declarationKey: "proof:holding-turn",
            agentId: "main",
            sessionKey: stopped.sessionKey,
            owner: { agentId: "main", sessionKey: stopped.sessionKey },
            enabled: true,
            deleteAfterRun: false,
            schedule: { kind: "at", at: new Date(Date.now() + 3_600_000).toISOString() },
            sessionTarget: `session:${stopped.sessionKey}`,
            wakeMode: "now",
            payload: {
              kind: "agentTurn",
              model: "fixture-holding/current",
              message: "[quota-holding-stop] Keep this internal turn open for Stop.",
            },
            delivery: { mode: "none" },
          });
          const holding = "job" in holdingResult ? holdingResult.job : holdingResult;
          await navigateToControlUiSession(page, stopped.sessionKey);
          const beforeInternalRuns = liveRuns.length;
          await client.request("cron.run", { id: holding.id, mode: "force" });
          await expect.poll(() => holdingRequests, { timeout: 30_000 }).toBeGreaterThan(0);
          const readRunId = () =>
            liveRuns.slice(beforeInternalRuns).find((run) => run.sessionKey === stopped.sessionKey)
              ?.runId;
          await expect.poll(readRunId).toEqual(expect.any(String));
          const internalRunId = readRunId();
          expect((await listJobs()).some((job) => job.id === stopped.job!.id)).toBe(true);
          const browserClosedAt = Date.now();
          await page.close();
          const stopResult = await client.request("chat.abort", {
            sessionKey: stopped.sessionKey,
            agentId: "main",
            runId: internalRunId,
            userInitiated: true,
          });
          expect(stopResult).toMatchObject({ aborted: true, runIds: [internalRunId] });
          const stoppedAt = Date.now();
          const afterStopIds = (await listJobs()).map((job) => job.id);
          console.info("[quota contract] Stop receipt", {
            stopResult,
            stoppedJobId: stopped.job!.id,
            remainingJobIds: afterStopIds,
          });
          expect(afterStopIds).not.toContain(stopped.job!.id);
          const inputResult = await client.request("chat.send", {
            sessionKey: input.sessionKey,
            agentId: "main",
            message: "This accepted human input replaces the pending retry.",
            idempotencyKey: "quota-contract-new-human-input",
          });
          const inputAt = Date.now();
          const afterInputIds = (await listJobs()).map((job) => job.id);
          console.info("[quota contract] accepted input receipt", {
            inputResult,
            cancelledJobId: input.job!.id,
            remainingJobIds: afterInputIds,
          });
          expect(afterInputIds).not.toContain(input.job!.id);
          expect(Date.now()).toBeLessThan(contractResetAt);
          await restart();
          const restartedBeforeResetAt = Date.now();
          expect(restartedBeforeResetAt).toBeLessThan(contractResetAt);
          const recovered = await listJobs();
          expect(
            recovered.some((job) => job.id === stopped.job!.id || job.id === input.job!.id),
          ).toBe(false);
          expect(recovered.find((job) => job.id === failed.job!.id)?.schedule).toEqual(
            failed.job!.schedule,
          );
          console.info("[quota contract] cancellation and pre-reset restart confirmed", {
            stoppedAt,
            inputAt,
            restartedBeforeResetAt,
            providerResetAt: contractResetAt,
          });
          const cancellation = {
            fixture: "Real Control UI and Gateway; provider HTTP responses are synthetic",
            providerResetAt: contractResetAt,
            browserClosedAt,
            stoppedAt,
            inputAt,
            stopResult,
            inputResult,
            internalRunId,
            holdingJobId: holding.id,
            pendingRetrySurvivedInternalInput: true,
            restartedBeforeResetAt,
            unsentDraftPreservedJob: beforeInput?.id,
            scheduledJobs: [...contractCases.values()].map((scenario) => ({
              kind: scenario.kind,
              job: scenario.job,
            })),
          };
          await writeFile(
            path.join(suite.artifactDir, "contract-cancellation.json"),
            JSON.stringify(cancellation, null, 2),
          );
          await expect
            .poll(
              async () => {
                const runs = await readRuns();
                await writeFile(
                  path.join(suite.artifactDir, "contract-runs.json"),
                  JSON.stringify(runs, null, 2),
                );
                return runsFor(runs, failed.job!.id).some((run) => run.status === "error");
              },
              { timeout: 300_000, interval: 1_000 },
            )
            .toBe(true);
          const first = runsFor(await readRuns(), failed.job!.id)[0]!;
          console.info("[quota contract] first scheduled continuation settled", first);
          expect(first.runId || first.runAtMs).toBeDefined();
          expect(first.runAtMs).toBeGreaterThanOrEqual(
            Date.parse(failed.job!.schedule.kind === "at" ? failed.job!.schedule.at : ""),
          );
          const continuationFile = `${failed.checkpoint}.continuation`;
          const continuationWrittenAt = (await stat(continuationFile)).mtimeMs;
          const consumed = await client.request<CronJob>("cron.get", { id: failed.job!.id });
          expect(consumed.enabled).toBe(false);
          expect(consumed.state.oneShotEnded).toBe(true);
          expect(consumed.state.nextRunAtMs).toBeUndefined();
          await restart();
          // Observe beyond the old scheduler's first 30-second whole-turn retry slot.
          const observedThrough = first.ts + 35_000;
          await new Promise((resolve) => {
            setTimeout(resolve, Math.max(0, observedThrough - Date.now()));
          });
          const afterRestart = await client.request<CronJob>("cron.get", { id: failed.job!.id });
          expect(afterRestart.enabled).toBe(false);
          expect(afterRestart.state.oneShotEnded).toBe(true);
          expect(afterRestart.state.nextRunAtMs).toBeUndefined();
          const runs = await readRuns();
          expect((await stat(continuationFile)).mtimeMs).toBe(continuationWrittenAt);
          expect(runsFor(runs, stopped.job!.id)).toHaveLength(0);
          expect(runsFor(runs, input.job!.id)).toHaveLength(0);
          expect(
            new Set(runsFor(runs, failed.job!.id).map((run) => run.runId ?? run.runAtMs)).size,
          ).toBe(1);
          const preserved = await client.request<CronJob>("cron.get", { id: unrelated.id });
          expect(preserved.enabled).toBe(true);
          expect(preserved.configRevision).toBe(unrelated.configRevision);
          await writeFile(
            path.join(suite.artifactDir, "contract-proof.json"),
            JSON.stringify(
              {
                ...cancellation,
                restartedAfterFailure: true,
                observedThrough: Date.now(),
                scenarios: [...contractCases.values()].map((scenario) => ({
                  kind: scenario.kind,
                  jobId: scenario.job!.id,
                  expectedResetAt: scenario.job!.schedule,
                  runs: runsFor(runs, scenario.job!.id),
                  providerRequestCount: scenario.requests.length,
                })),
                unrelated: { id: unrelated.id, preserved: true },
              },
              null,
              2,
            ),
          );
          await client.request("cron.remove", {
            id: unrelated.id,
            expectedConfigRevision: preserved.configRevision,
          });
          const held = await client.request<CronJob>("cron.get", { id: holding.id });
          await client.request("cron.remove", {
            id: holding.id,
            expectedConfigRevision: held.configRevision,
          });
        },
      );
    } finally {
      await writeFile(path.join(suite.artifactDir, "contract-gateway.log"), instance.logs());
      await writeFile(
        path.join(suite.artifactDir, "contract-provider-requests.json"),
        JSON.stringify([...contractCases.values()], null, 2),
      );
      await client.stopAndWait();
    }
  }, 600_000);
});
