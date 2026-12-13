import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { Page, WebSocketRoute } from "playwright";
import { expect, it } from "vitest";
import { appendTranscriptMessages } from "../../../src/config/sessions/session-accessor.ts";
import { promptCacheHitRate } from "../../../src/shared/prompt-cache-hit-rate.js";
import { reserveTestPortListener } from "../../../src/test-utils/port-claims.js";
import {
  writeOpenAiResponsesSse,
  writeOpenAiResponsesText,
} from "../../../test/helpers/openai-responses-sse.ts";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../test/helpers/openclaw-test-instance.ts";
import { createDeferred } from "../../../test/helpers/promise.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e.ts";
import { assertServedUi, chatControls, pairFixture } from "./chat-lifecycle.test-support.ts";
import { connectChatGateway } from "./chat-real-gateway.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const viewport = { width: 1280, height: 900 };
const outDir = () => process.env.RING_ARTIFACT_DIR || suite.artifactDir;
const samples = Math.max(1, Number(process.env.RING_SAMPLES ?? 1));
const historyPairs = Number(process.env.RING_HISTORY_PAIRS ?? 1500);
const sessions = [
  { key: "agent:main:ring-alpha", label: "Ring alpha", pairs: historyPairs },
  // A shorter history gives the second session a visibly different total.
  { key: "agent:main:ring-beta", label: "Ring beta", pairs: Math.ceil(historyPairs / 2) },
] as const;

type Step =
  | { kind: "text"; text: string; input: number }
  | { kind: "exec"; command: string; input: number }
  | { kind: "hold"; release: Promise<void>; next: Step };

/** Each model request takes the next scripted step; an empty script answers briefly. */
async function startScriptedProvider() {
  const script: Step[] = [];
  let requests = 0;
  const write = async (response: import("node:http").ServerResponse, step: Step) => {
    const n = requests;
    if (step.kind === "hold") {
      await step.release;
      await write(response, step.next);
      return;
    }
    const usage = {
      input_tokens: step.input,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 400,
      total_tokens: step.input + 400,
    };
    if (step.kind === "text") {
      writeOpenAiResponsesText(response, {
        text: step.text,
        messageId: `msg_${n}`,
        responseId: `resp_${n}`,
        usage,
      });
      return;
    }
    const item = {
      type: "function_call",
      id: `fc_${n}`,
      call_id: `call_${n}`,
      name: "exec",
      arguments: JSON.stringify({ command: step.command, host: "gateway" }),
    };
    writeOpenAiResponsesSse(response, [
      { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
      {
        type: "response.function_call_arguments.done",
        output_index: 0,
        item_id: item.id,
        arguments: item.arguments,
      },
      { type: "response.output_item.done", output_index: 0, item },
      {
        type: "response.completed",
        response: { id: `resp_${n}`, status: "completed", output: [item], usage },
      },
    ]);
  };
  const reserved = await reserveTestPortListener({
    offsets: [0],
    createListener: () =>
      createServer((request, response) => {
        void (async () => {
          if (request.method !== "POST" || request.url !== "/v1/responses") {
            request.resume();
            response.writeHead(404).end();
            return;
          }
          request.resume();
          await once(request, "end");
          requests += 1;
          await write(response, script.shift() ?? { kind: "text", text: "Done.", input: 30_000 });
        })().catch(() => response.destroy());
      }),
  });
  return {
    port: reserved.claim.port as number,
    script,
    async stop() {
      await runQaGatewayFixture(
        async () => {
          reserved.listener.closeAllConnections();
          await reserved.releaseListener();
        },
        () => reserved.claim.release(),
      );
    },
  };
}

type UsageFrame = { id: string; at: number; key?: string; index: number };
/** Passes, holds or fails `sessions.usage` at the socket; everything else is untouched. */
async function controlUsage(page: Page) {
  const state = {
    mode: "pass" as "pass" | "hold" | "fail",
    // Scales lifetime cost in delivered responses so a refreshed total is visibly new.
    costScale: 1,
    // Requests from this index on are priced double, so their totals differ from earlier ones.
    doubledFrom: Infinity,
    held: [] as Array<{ id: string; key?: string; deliver: () => void }>,
    requests: [] as UsageFrame[],
    responses: [] as Array<
      UsageFrame & {
        ok: boolean;
        ms: number;
        contextWeight?: string;
        computing?: boolean;
        totalCost: number | null;
        cacheHitRate: number | null;
        // Some usage lacks a price, so even a complete total is shown as a lower bound.
        lowerBound: boolean;
        partial: boolean;
      }
    >,
  };
  const sent = new Map<string, UsageFrame>();
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket(/.*/, (socket) => {
    sockets.push(socket);
    const server = socket.connectToServer();
    socket.onMessage((data) => {
      const frame = asOptionalRecord(JSON.parse(String(data)));
      if (frame?.method === "sessions.usage" && typeof frame.id === "string") {
        const params = asOptionalRecord(frame.params);
        const request = {
          id: frame.id,
          at: Date.now(),
          key: typeof params?.key === "string" ? params.key : undefined,
          index: state.requests.length,
        };
        sent.set(frame.id, request);
        state.requests.push(request);
        if (state.mode === "fail") {
          socket.send(
            JSON.stringify({
              type: "res",
              id: frame.id,
              ok: false,
              error: { code: "UNAVAILABLE", message: "Usage is busy", retryable: true },
            }),
          );
          state.responses.push({
            ...request,
            ok: false,
            ms: 0,
            totalCost: null,
            cacheHitRate: null,
            lowerBound: false,
            partial: false,
          });
          return;
        }
      }
      server.send(data);
    });
    server.onMessage((data) => {
      const frame = asOptionalRecord(JSON.parse(String(data)));
      const request = typeof frame?.id === "string" ? sent.get(frame.id) : undefined;
      if (frame?.type === "res" && request) {
        const deliver = () => {
          const payload = asOptionalRecord(frame.payload);
          const scale = state.costScale * (request.index >= state.doubledFrom ? 2 : 1);
          if (scale !== 1 && Array.isArray(payload?.sessions)) {
            for (const row of payload.sessions) {
              const usage = asOptionalRecord(asOptionalRecord(row)?.usage);
              if (usage && typeof usage.totalCost === "number") {
                usage.totalCost *= scale;
              }
            }
            socket.send(JSON.stringify(frame));
          } else {
            socket.send(data);
          }
          const row = (asOptionalRecord(frame.payload)?.sessions as unknown[] | undefined)
            ?.map((entry) => asOptionalRecord(entry))
            .find((entry) => entry?.key === request.key);
          state.responses.push({
            ...request,
            ok: frame.ok === true,
            ms: Date.now() - request.at,
            contextWeight:
              row?.contextWeight === undefined
                ? "omitted"
                : row.contextWeight === null
                  ? "null"
                  : "present",
            computing: row?.computing === true,
            partial:
              asOptionalRecord(frame.payload)?.partial !== undefined ||
              ((asOptionalRecord(asOptionalRecord(frame.payload)?.cacheStatus)?.status as
                | string
                | undefined) ?? "fresh") !== "fresh",
            lowerBound: Number(asOptionalRecord(row?.usage)?.missingCostEntries ?? 0) > 0,
            totalCost: (() => {
              const cost = asOptionalRecord(row?.usage)?.totalCost;
              return typeof cost === "number" ? cost : null;
            })(),
            cacheHitRate: (() => {
              const counts = asOptionalRecord(row?.usage);
              const read = (name: string) => {
                const value = counts?.[name];
                return typeof value === "number" ? value : undefined;
              };
              const input = read("input");
              const cacheRead = read("cacheRead");
              const cacheWrite = read("cacheWrite");
              return input === undefined || cacheRead === undefined || cacheWrite === undefined
                ? null
                : promptCacheHitRate({
                    input,
                    cacheRead,
                    cacheWrite,
                    cacheUnmeasuredInput: read("cacheUnmeasuredInput"),
                  });
            })(),
          });
        };
        if (state.mode === "hold") {
          state.held.push({ id: request.id, key: request.key, deliver });
        } else {
          deliver();
        }
        return;
      }
      socket.send(data);
    });
  });
  return {
    state,
    async drop() {
      await Promise.all(sockets.splice(0).map((socket) => socket.close({ code: 1012 })));
      await expect.poll(() => sockets.length, { timeout: 30_000 }).toBeGreaterThan(0);
    },
    releaseOne(key: string) {
      const index = state.held.findIndex((entry) => entry.key === key);
      const entry = index >= 0 ? state.held.splice(index, 1)[0] : undefined;
      entry?.deliver();
      return entry?.id;
    },
    release() {
      state.mode = "pass";
      for (const entry of state.held.splice(0)) {
        entry.deliver();
      }
    },
  };
}

const marks = {
  popover: ".context-usage__popover",
  header: ".context-usage__popover .context-usage__context-value",
  skeleton: ".context-usage__popover .context-usage__report-skeleton",
  breakdown: ".context-usage__popover .chat-context__legend",
  sessionTotal: ".context-usage__popover [data-chat-session-cost] > *",
  usageTable: ".context-usage__popover .context-usage__usage",
} as const;

/** Times each section from the ring click with a mutation observer, independent of polling. */
function installRingProbe(selectors: Record<string, string>) {
  type Probe = { t0?: number; marks: Record<string, number> };
  const probe: Probe = { marks: {} };
  Reflect.set(window, "__ringProbe", probe);
  const visible = (selector: string) =>
    [...document.querySelectorAll(selector)].some((element) => {
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    });
  const sample = () => {
    if (probe.t0 === undefined) {
      return;
    }
    for (const [name, selector] of Object.entries(selectors)) {
      if (probe.marks[name] === undefined && visible(selector)) {
        probe.marks[name] = Math.round(performance.now() - probe.t0);
      }
    }
  };
  document.addEventListener(
    "click",
    (event) => {
      if (event.target instanceof Element && event.target.closest(".context-ring")) {
        probe.t0 = performance.now();
        probe.marks = {};
        queueMicrotask(sample);
      }
    },
    true,
  );
  const start = () =>
    new MutationObserver(sample).observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
  if (document.documentElement) {
    start();
  } else {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  }
}

const readMarks = (page: Page) =>
  page.evaluate(() => ({
    ...(Reflect.get(window, "__ringProbe") as { marks: Record<string, number> }).marks,
  }));
const ring = (page: Page) => chatControls(page).pane.locator(".context-ring");
const popover = (page: Page) => page.locator(".context-usage__popover").filter({ visible: true });
const firstPaint = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((done) => {
        requestAnimationFrame(() => requestAnimationFrame(() => done()));
      }),
  );

let instance: OpenClawTestInstance;
let provider: Awaited<ReturnType<typeof startScriptedProvider>>;
let client: Awaited<ReturnType<typeof connectChatGateway>>;
const suite = createControlUiE2eSuite({
  name: "Composer context ring through a real Gateway",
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
    await fs.access("dist/control-ui/index.html");
    provider = await startScriptedProvider();
    const cleanup = () =>
      runQaGatewayFixture(
        () => instance?.cleanup(),
        () => provider.stop(),
      );
    try {
      instance = await createOpenClawTestInstance({
        name: "context-ring",
        env: { OPENCLAW_TEST_MINIMAL_GATEWAY: undefined, VITEST: undefined },
        config: {
          update: { checkOnStart: false },
          gateway: { controlUi: { enabled: true } },
          cron: { enabled: false },
          tools: {
            profile: "full",
            codeMode: false,
            toolSearch: false,
            exec: { host: "gateway", mode: "full" },
          },
          agents: {
            defaults: {
              workspace: "${OPENCLAW_WORKSPACE_DIR}",
              model: "ring-fixture/long",
              modelPolicy: { allow: ["ring-fixture/*"] },
            },
            entries: { main: { identity: { name: "Context ring fixture" } } },
          },
          models: {
            catalogRefresh: { enabled: false },
            providers: {
              "ring-fixture": {
                api: "openai-responses",
                apiKey: "synthetic-ring-fixture-key",
                baseUrl: `http://127.0.0.1:${provider.port}/v1`,
                models: [
                  { id: "long", name: "Long context", contextWindow: 1_000_000, maxTokens: 8_192 },
                ],
              },
            },
          },
          plugins: { allow: [] },
        },
      });
      instance.env.OPENCLAW_WORKSPACE_DIR = instance.state.path("public-workspace");
      await instance.startGateway();
      return { baseUrl: `http://127.0.0.1:${instance.port}/`, close: cleanup };
    } catch (error) {
      return runQaGatewayFixture(async () => {
        throw error;
      }, cleanup);
    }
  },
});

/** A long prior history gives the lifetime total real summarization work. */
async function seedSession(key: string, label: string, pairs: number) {
  const { sessionId } = await client.request<{ sessionId: string }>("sessions.create", {
    key,
    agentId: "main",
    label,
  });
  const at = Date.now() - pairs * 60_000;
  await appendTranscriptMessages(
    { agentId: "main", sessionKey: key, sessionId, env: instance.env },
    {
      messages: Array.from({ length: pairs }, (_, i) => [
        {
          message: {
            role: "user",
            content: [{ type: "text", text: `Earlier question ${i + 1}` }],
            timestamp: at + i * 60_000,
          },
        },
        {
          message: {
            role: "assistant",
            content: [{ type: "text", text: `Earlier answer ${i + 1}` }],
            api: "openai-responses",
            provider: "ring-fixture",
            model: "long",
            stopReason: "stop",
            timestamp: at + i * 60_000 + 1_000,
            usage: {
              input: 1_000,
              output: 200,
              cacheRead: 20_000,
              cacheWrite: 0,
              totalTokens: 21_200,
              cost: { input: 0.003, output: 0.003, cacheRead: 0.006, cacheWrite: 0, total: 0.012 },
            },
          },
        },
      ]).flat(),
    },
  );
  return sessionId;
}

async function openSession(page: Page, key: string) {
  await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
  await waitForControlUiGatewayReady(page);
  await ring(page).waitFor();
}

async function openRing(page: Page) {
  await ring(page).click();
  await popover(page).waitFor();
}

async function closeRing(page: Page) {
  await ring(page).click();
  await popover(page).waitFor({ state: "hidden" });
}

const totalText = (page: Page) => popover(page).locator("[data-chat-session-cost]").textContent();
// The session row's cells follow the header order; the cache rate stays withheld ("—") and the
// cost carries a lower-bound marker until a complete reply for the current token count lands.
const sessionCell = async (page: Page, column: "Cache" | "Cost") => {
  const headers = await popover(page)
    .locator('[role="table"] [role="columnheader"]')
    .allTextContents();
  const index = headers.findIndex((header) => header.trim() === column) - 1;
  if (index < 0) {
    return `missing ${column} column: ${headers.join("|")}`;
  }
  return (
    (
      await popover(page).locator('[data-chat-session-cost] [role="cell"]').nth(index).textContent()
    )?.trim() ?? ""
  );
};
const settledRate = /^\d+\.\d{2}%$/;
// The fixture's seeded history includes unpriced usage, so totals may carry the `≥` marker.
const amount = (cell: string) => cell.replace(/^≥ /, "");
const displayedUsd = (cell: string) =>
  /^\$[\d,]+\.\d+$/.test(amount(cell)) ? Number(amount(cell).slice(1).replaceAll(",", "")) : null;

async function settle(page: Page, timeout = 30_000) {
  await popover(page).locator(".chat-context__legend").waitFor({ timeout });
  await popover(page).locator("[data-chat-session-cost]").waitFor({ timeout });
}

suite.define(() => {
  it(
    "measures the composer ring's context and usage sections",
    async () => {
      const results: Array<Record<string, unknown>> = [];
      const record = (entry: Record<string, unknown>) => {
        results.push(entry);
        console.log(`[ring] ${JSON.stringify(entry)}`);
      };
      const shot = (page: Page, name: string) =>
        page.screenshot({ path: path.join(outDir(), `${name}.png`) });
      for (const session of sessions) {
        await seedSession(session.key, session.label, session.pairs);
        // One real turn stores the prompt report the breakdown presents.
        provider.script.push({ kind: "text", text: `Ready in ${session.label}.`, input: 30_000 });
        await client.request("chat.send", {
          sessionKey: session.key,
          message: "Get ready.",
          idempotencyKey: `ready-${session.key}`,
        });
        await expect
          .poll(
            async () => {
              const history = await client.request<{ messages: unknown[] }>("chat.history", {
                sessionKey: session.key,
                limit: 4,
              });
              const last = asOptionalRecord(history.messages.at(-1));
              return last?.role === "assistant" && !JSON.stringify(last.content).includes("Earlier")
                ? JSON.stringify({ stop: last.stopReason, error: last.errorMessage })
                : "pending";
            },
            { timeout: 60_000 },
          )
          .toBe(JSON.stringify({ stop: "stop" }));
      }
      await expect
        .poll(
          async () => {
            const result = await client.request<{
              sessions: Array<{ key: string; hasContextWeight?: boolean; computing?: boolean }>;
            }>("sessions.usage", { range: "all", timeZone: "utc", key: sessions[0].key });
            const row = result.sessions.find((entry) => entry.key === sessions[0].key);
            return Boolean(row?.hasContextWeight) && !row?.computing;
          },
          { timeout: 60_000 },
        )
        .toBe(true);

      for (let sample = 0; sample < samples; sample += 1) {
        const context = await suite.newBrowserContext({
          viewport,
          colorScheme: "light",
          reducedMotion: "reduce",
          serviceWorkers: "block",
        });
        const page = await context.newPage();
        await pairFixture(page, instance);
        await page.addInitScript(installRingProbe, marks);
        const usage = await controlUsage(page);
        const [alpha, beta] = sessions;
        const measure = async (scenario: string, act: () => Promise<void>) => {
          const before = usage.state.requests.length;
          const started = Date.now();
          await act();
          record({
            sample,
            scenario,
            marks: await readMarks(page),
            usageRequests: usage.state.requests.length - before,
            usageMs: usage.state.responses.slice(-1)[0]?.ms,
            wallMs: Date.now() - started,
          });
        };

        await openSession(page, alpha.key);
        await assertServedUi(page, suite.server.baseUrl);
        await measure("cold-open", async () => {
          await openRing(page);
          await firstPaint(page);
          if (sample === 0) {
            await shot(page, "cold-first-paint");
          }
          await settle(page);
          if (sample === 0) {
            await shot(page, "cold-settled");
          }
        });

        await closeRing(page);
        await measure("warm-reopen", async () => {
          await openRing(page);
          await settle(page);
          await page.waitForTimeout(500);
        });
        const alphaTotal = await totalText(page);
        const alphaCost = await sessionCell(page, "Cost");
        expect(displayedUsd(alphaCost)).not.toBeNull();
        await closeRing(page);

        await measure("reload-reopen", async () => {
          await openSession(page, alpha.key);
          await openRing(page);
          await settle(page);
        });
        await closeRing(page);

        await openSession(page, alpha.key);
        usage.state.mode = "hold";
        await measure("delayed-usage", async () => {
          await openRing(page);
          await page.waitForTimeout(1_500);
          if (sample === 0) {
            await shot(page, "delayed-usage-first-paint");
          }
          record({
            sample,
            scenario: "delayed-usage-before-response",
            marks: await readMarks(page),
          });
          usage.release();
          await settle(page);
        });
        await closeRing(page);

        await openSession(page, alpha.key);
        usage.state.mode = "fail";
        await measure("failure-retry", async () => {
          await openRing(page);
          await expect.poll(() => usage.state.responses.some((entry) => !entry.ok)).toBe(true);
          await page.waitForTimeout(300);
          if (sample === 0) {
            await shot(page, "failure-first-paint");
          }
          record({ sample, scenario: "failure-before-retry", marks: await readMarks(page) });
          usage.state.mode = "pass";
          await settle(page, 60_000);
        });
        await closeRing(page);

        await measure("session-switch", async () => {
          await page
            .locator(`openclaw-app-sidebar [data-session-key="${beta.key}"]`)
            .first()
            .click();
          await expect.poll(() => new URL(page.url()).pathname).toContain("ring-beta");
          await ring(page).waitFor();
          await openRing(page);
          await settle(page);
          if (sample === 0) {
            await shot(page, "session-switch-settled");
          }
          const requested = usage.state.requests.at(-1)?.key;
          expect(requested).toBe(beta.key);
          expect(await totalText(page)).not.toBe(alphaTotal);
        });
        await closeRing(page);

        // Known values must paint while the refreshed usage read is still pending. Spend may have
        // changed while the session was not observed, so the known cost is only a lower bound.
        let knownCost = alphaCost;
        const heldOpen = async (scenario: string, refreshes: boolean, act: () => Promise<void>) => {
          const prior = new Set(usage.state.held.map(({ id }) => id));
          usage.state.mode = "hold";
          await measure(scenario, async () => {
            await act();
            await openRing(page);
            await firstPaint(page);
            if (refreshes) {
              await expect
                .poll(
                  () =>
                    usage.state.held.filter(({ id, key }) => key === alpha.key && !prior.has(id))
                      .length,
                  { timeout: 30_000 },
                )
                .toBeGreaterThan(0);
            }
            await popover(page).locator(".chat-context__legend").waitFor({ timeout: 2_000 });
            if (refreshes) {
              expect(await sessionCell(page, "Cost")).toBe(`≥ ${amount(knownCost)}`);
              expect(await sessionCell(page, "Cache")).toBe("—");
            } else {
              // A retained pane keeps its accepted read, so it may still show it as exact.
              expect([knownCost, `≥ ${amount(knownCost)}`]).toContain(
                await sessionCell(page, "Cost"),
              );
            }
            if (sample === 0) {
              await shot(page, `${scenario}-held`);
            }
            record({
              sample,
              scenario: `${scenario}-held`,
              marks: await readMarks(page),
              pending: usage.state.held.length,
            });
            if (refreshes) {
              usage.state.costScale += 1;
              usage.release();
              await expect
                .poll(() => sessionCell(page, "Cache"), { timeout: 30_000 })
                .toMatch(settledRate);
              expect(amount(await sessionCell(page, "Cost"))).not.toBe(amount(knownCost));
              knownCost = await sessionCell(page, "Cost");
            }
          });
          usage.release();
          await closeRing(page);
        };
        await heldOpen("return-remount", false, async () => {
          await page
            .locator(`openclaw-app-sidebar [data-session-key="${alpha.key}"]`)
            .first()
            .click();
          await expect.poll(() => new URL(page.url()).pathname).toContain("ring-alpha");
          await ring(page).waitFor();
        });
        await heldOpen("reconnect-reopen", true, async () => {
          await usage.drop();
          await waitForControlUiGatewayReady(page);
          await ring(page).waitFor();
        });

        await openSession(page, alpha.key);
        {
          // Tokens advance only once the first usage read is in flight.
          const advance = createDeferred();
          const gate = createDeferred();
          const finalStep = createDeferred();
          provider.script.push(
            { kind: "exec", command: "echo step-1", input: 40_000 },
            {
              kind: "hold",
              release: advance.promise,
              next: { kind: "exec", command: "echo step-2", input: 50_000 },
            },
            {
              kind: "hold",
              release: gate.promise,
              next: { kind: "exec", command: "echo step-3", input: 60_000 },
            },
            {
              kind: "hold",
              release: finalStep.promise,
              next: { kind: "text", text: "All steps finished.", input: 70_000 },
            },
          );
          const header = () => popover(page).locator(".context-usage__context-value").textContent();
          const before = usage.state.requests.length;
          const { composer, send } = chatControls(page);
          await composer.fill(`Run the steps ${sample}.`);
          await send.click();
          await chatControls(page).stop.waitFor();
          // The first read stays in flight while the run moves the token count.
          usage.state.mode = "hold";
          const alphaRequests = () =>
            usage.state.requests.filter((request) => request.key === alpha.key).length;
          const alphaBefore = alphaRequests();
          await openRing(page);
          const opened = await header();
          const heldForAlpha = () => usage.state.held.filter((entry) => entry.key === alpha.key);
          await expect.poll(() => heldForAlpha().length, { timeout: 30_000 }).toBeGreaterThan(0);
          advance.resolve();
          await expect.poll(header, { timeout: 30_000 }).not.toBe(opened);
          const moved = await header();
          if (sample === 0) {
            await shot(page, "run-drift-held");
          }
          // Both mounted consumers share one read across the token change; any follow-up stays held.
          expect(alphaRequests()).toBe(alphaBefore + 1);
          record({
            sample,
            scenario: "run-drift-held",
            held: usage.state.held.map((entry) => [entry.id, entry.key ?? null]),
          });
          expect(heldForAlpha()).toHaveLength(1);
          const released = Date.now();
          const releasedId = usage.releaseOne(alpha.key);
          // Its release starts exactly one coalesced follow-up while the next step stays gated.
          await expect.poll(alphaRequests).toBe(alphaBefore + 2);
          await page.waitForTimeout(1_000);
          expect(alphaRequests()).toBe(alphaBefore + 2);
          const delivered = usage.state.responses.findLast(
            (response) => response.key === alpha.key,
          );
          const breakdownAfterRelease = await popover(page)
            .locator(".chat-context__legend")
            .waitFor({ timeout: 10_000 })
            .then(
              () => Date.now() - released,
              () => null,
            );
          expect(
            breakdownAfterRelease,
            JSON.stringify({ releasedId, delivered, held: usage.state.held.map(({ id }) => id) }),
          ).not.toBeNull();
          if (sample === 0) {
            await shot(page, "run-drift-released");
          }
          record({
            sample,
            scenario: "run-drift",
            opened,
            moved,
            breakdownAfterReleaseMs: breakdownAfterRelease,
            releasedId,
            deliveredId: delivered?.id,
            deliveredContextWeight: delivered?.contextWeight,
            deliveredComputing: delivered?.computing,
            usageRequestsBeforeBreakdown: usage.state.requests.length - before,
            runActive: await chatControls(page).stop.isVisible(),
          });
          const provisional = {
            cache: await sessionCell(page, "Cache"),
            cost: await sessionCell(page, "Cost"),
          };
          expect(provisional.cache).toBe("—");
          expect(provisional.cost).toMatch(/^≥ \$/);
          usage.state.costScale += 1;
          gate.resolve();
          // The last model step is held, so the final count cannot exist before this boundary.
          // The ring shows the latest model call's prompt plus its 400 output tokens.
          const finalCount = /^70\.4k \//;
          const intermediate = await header();
          expect(intermediate).not.toMatch(finalCount);
          // Record in the page when the ring first shows the final count; the read for that count
          // is requested in the same update, so an earlier read can only be for an older count.
          await page.evaluate((source) => {
            const pattern = new RegExp(source);
            const observer = new MutationObserver(() => {
              const shown = document.querySelectorAll(
                ".context-usage__popover .context-usage__context-value",
              );
              if ([...shown].some((value) => pattern.test(value.textContent ?? ""))) {
                Reflect.set(window, "__ringFinalCountAt", Date.now());
                observer.disconnect();
              }
            });
            observer.observe(document.body, {
              subtree: true,
              childList: true,
              characterData: true,
            });
          }, finalCount.source);
          const finalBoundary = usage.state.requests.length;
          usage.state.doubledFrom = finalBoundary;
          finalStep.resolve();
          await chatControls(page).stop.waitFor({ state: "hidden", timeout: 60_000 });
          await expect.poll(header, { timeout: 30_000 }).toMatch(finalCount);
          const finalHeader = await header();
          const finalCountAt = await page.evaluate(() => {
            const at = Reflect.get(window, "__ringFinalCountAt");
            return typeof at === "number" ? at : null;
          });
          expect(finalCountAt).not.toBeNull();
          usage.release();
          await settle(page);
          // The settled figures must come from a complete reply to the newest read requested after
          // the boundary, while the ring stays on the final count.
          const settled = () => {
            const last = usage.state.requests
              .slice(finalBoundary)
              .findLast((request) => request.key === alpha.key);
            const reply =
              // The observer runs as a microtask after the flush that sends the read, so allow
              // a few milliseconds; an older count's read precedes the final paint by far more.
              last && last.at >= (finalCountAt ?? Infinity) - 50
                ? usage.state.responses.find((response) => response.id === last.id)
                : undefined;
            return reply?.ok && !reply.computing && !reply.partial && reply.totalCost !== null
              ? reply
              : undefined;
          };
          const shownRate = (cell: string) =>
            settledRate.test(cell) ? Number(cell.slice(0, -1)) / 100 : null;
          await expect
            .poll(
              async () => {
                const expected = settled();
                const cell = await sessionCell(page, "Cost");
                const shown = displayedUsd(cell);
                const rate = shownRate(await sessionCell(page, "Cache"));
                return (
                  cell.startsWith("≥ ") === expected?.lowerBound &&
                  (await header()) === finalHeader &&
                  expected !== undefined &&
                  expected.totalCost !== null &&
                  expected.cacheHitRate !== null &&
                  shown !== null &&
                  rate !== null &&
                  Math.abs(shown - expected.totalCost) < 0.01 &&
                  Math.abs(rate - expected.cacheHitRate) < 0.0001
                );
              },
              { timeout: 90_000 },
            )
            .toBe(true);
          // The shown amount is the final reply's, not one an earlier reply could also explain.
          const shownCost = displayedUsd(await sessionCell(page, "Cost"));
          const earlier = usage.state.responses
            .filter((response) => response.key === alpha.key && response.index < finalBoundary)
            .map((response) => response.totalCost);
          expect(
            earlier.filter(
              (cost) => cost !== null && shownCost !== null && Math.abs(cost - shownCost) < 0.01,
            ),
          ).toEqual([]);
          usage.state.doubledFrom = Infinity;
          record({
            sample,
            scenario: "run-drift-settled",
            provisional,
            settled: {
              cache: await sessionCell(page, "Cache"),
              cost: await sessionCell(page, "Cost"),
            },
            intermediate,
            finalHeader,
            finalCountAt,
            finalBoundary,
            settledReply: settled(),
            usageRequests: usage.state.requests.length - before,
            header: await header(),
          });
        }
        await suite.closeBrowserContext(context);
      }
      await fs.writeFile(
        path.join(outDir(), "ring-measurements.json"),
        JSON.stringify(results, null, 2),
      );
    },
    samples * 180_000 + 120_000,
  );
});
