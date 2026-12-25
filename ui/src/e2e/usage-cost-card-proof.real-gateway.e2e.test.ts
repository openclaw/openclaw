import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import type { OpenClawTestInstance } from "../../../test/helpers/openclaw-test-instance.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.js";
import { CHAT_SNAPSHOT_PROJECTION_VERSION } from "../pages/chat/session-snapshot-record.ts";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e.ts";
import { chatControls, pairFixture } from "./chat-lifecycle.test-support.ts";
import {
  createChatGatewayFixture,
  createChatGatewayInstance,
} from "./chat-real-gateway.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import {
  PROOF_LARGE_MODEL,
  PROOF_SMALL_MODEL,
  startUsageCostProofProvider,
  usageCostProofModels,
  type UsageCostProofProvider,
} from "./usage-cost-proof-provider.test-support.ts";

const viewport = { width: 1280, height: 900 };
const foundationSessionKey = "agent:main:usage-cost-proof";
const convergeSessionKey = "agent:main:usage-converge-proof";
const SAME_THREAD_MESSAGE = "same-thread-probe-seven";

const AGENT_COST = 5;
const AGENT_TOKENS = 5_000;
const PARTIAL_CACHE = { status: "partial", cachedFiles: 0, pendingFiles: 2, staleFiles: 2 };
const FRESH_CACHE = { status: "fresh", cachedFiles: 3, pendingFiles: 0, staleFiles: 0 };
const CACHE_NOTE = "Usage totals may be incomplete (partial)";

function cardSnapshotFacts(text: string): Record<string, unknown> {
  const cardIndex = text.indexOf("Usage cost");
  const messageIndex = text.indexOf(SAME_THREAD_MESSAGE);
  const costMatch = /Last 30 days: \$([\d.]+)/.exec(text);
  return {
    cardVisible: cardIndex >= 0,
    cacheNoteVisible: text.includes(CACHE_NOTE),
    cardCost: costMatch ? Number(costMatch[1]) : null,
    messageVisible: messageIndex >= 0,
    cardAboveMessage: cardIndex >= 0 && messageIndex >= 0 ? cardIndex < messageIndex : undefined,
  };
}

let instance: OpenClawTestInstance;
let proofProvider: UsageCostProofProvider | undefined;
const { resources, getClient } = createChatGatewayFixture(() => instance);
const suite = createControlUiE2eSuite({
  name: "Usage cost card live proof",
  startServerBeforeBrowser: true,
  resources,
  async startServer() {
    proofProvider = await startUsageCostProofProvider();
    let gateway: OpenClawTestInstance | undefined;
    try {
      gateway = await createChatGatewayInstance({
        name: "usage-cost-proof",
        provider: "proof-model",
        identity: "Proof assistant",
        model: PROOF_LARGE_MODEL,
        baseUrl: `${proofProvider.origin}/v1`,
        apiKey: "synthetic-unused-key",
        models: usageCostProofModels,
        agents: {
          entries: {
            main: { identity: { name: "Proof assistant" } },
            "proof-other": { model: { primary: `proof-model/${PROOF_SMALL_MODEL}` } },
          },
        },
        entrypoint: ["dist/index.js"],
        config: { update: { checkOnStart: false }, browser: { enabled: false } },
      });
      instance = gateway;
      await gateway.startGateway();
      return {
        baseUrl: `http://127.0.0.1:${gateway.port}/`,
        close: async () => {
          await proofProvider?.stop();
          return gateway?.cleanup();
        },
      };
    } catch (error) {
      await proofProvider?.stop();
      return runQaGatewayFixture(
        async () => {
          throw error;
        },
        () => gateway?.cleanup(),
      );
    }
  },
});

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

async function waitForControlUiAssetsReady(baseUrl: string): Promise<void> {
  await expect
    .poll(
      async () => {
        try {
          const response = await fetch(baseUrl);
          return response.status !== 503;
        } catch {
          return false;
        }
      },
      { timeout: 180_000, interval: 1000 },
    )
    .toBe(true);
}

async function verifyServedControlUiBundle(baseUrl: string): Promise<string> {
  const indexHtml = await (await fetch(baseUrl)).text();
  const assetPath = /assets\/(index-[^"']+\.js)/.exec(indexHtml)?.[1];
  if (assetPath === undefined) {
    throw new Error("served Control UI index.html does not reference an index asset");
  }
  const servedAsset = await (await fetch(new URL(`assets/${assetPath}`, baseUrl))).text();
  const builtAsset = await readFile(path.join("dist", "control-ui", "assets", assetPath), "utf8");
  const digest = (value: string) => createHash("sha256").update(value).digest("hex");
  expect(digest(servedAsset)).toBe(digest(builtAsset));
  return assetPath;
}

function tryParseFrame(message: string | Buffer): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(String(message));
    return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function seedAgentUsage(sessionKey: string, idempotencyKey: string): Promise<void> {
  const client = getClient();
  const sent = await client.request<{ runId?: string }>("chat.send", {
    sessionKey,
    message: "usage seed turn",
    deliver: false,
    idempotencyKey,
  });
  if (sent?.runId) {
    await client.request(
      "agent.wait",
      { runId: sent.runId, timeoutMs: 60_000 },
      { timeoutMs: 65_000 },
    );
  }
}

async function readUsagePayload(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const client = getClient();
  const response = await client.request<Record<string, unknown>>("sessions.usage", {
    range: "30d",
    groupBy: "instance",
    mode: "specific",
    timeZone: "UTC",
    utcOffset: "UTC+0",
    projection: "overview",
    ...params,
  });
  return asRecord(response);
}

suite.define(() => {
  it("renders a usage cost card from the composer against a real Gateway", async () => {
    await getClient().request("sessions.create", {
      key: foundationSessionKey,
      agentId: "main",
      label: "Usage cost proof",
    });
    await waitForControlUiAssetsReady(suite.server.baseUrl);
    await suite.withPage({ locale: "en-US", timezoneId: "UTC", viewport }, async ({ page }) => {
      await pairFixture(page, instance);
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, foundationSessionKey));
      await waitForControlUiGatewayReady(page);
      const controls = chatControls(page);
      await controls.composer.fill("/usage cost");
      await controls.composer.press("Control+Enter");
      await controls.pane.getByText("Usage cost").first().waitFor({ timeout: 20_000 });
    });
  });

  it(
    "delivers a same-thread message while the cost refresh read is held, then converges the card in place with agent-scoped totals",
    { timeout: 240_000 },
    async () => {
      await getClient().request("sessions.create", {
        key: convergeSessionKey,
        agentId: "main",
        label: "Usage convergence proof",
      });
      const startedAt = Date.now();
      const elapsed = () => Date.now() - startedAt;
      const trace: Array<Record<string, unknown>> = [];
      const cardSnapshots: Array<{
        atMs: number;
        phase: string;
        facts: Record<string, unknown>;
      }> = [];
      const windowReads: Array<{
        role: "command" | "refresh" | "extra";
        atMs: number;
        agentId: unknown;
        range: unknown;
        projection: unknown;
        agentScope: unknown;
      }> = [];
      const usageRequests: Array<{ method: string; atMs: number; projection?: unknown }> = [];
      const held: Array<{
        id: string;
        raw: string | Buffer;
        params: Record<string, unknown>;
      }> = [];
      const chatSendDeliveries: Array<{ atMs: number; stillHeld: boolean; ok: boolean }> = [];
      const chatSendRequests: Array<{
        atMs: number;
        paramKeys: string[];
        deliver: unknown;
        hasMessage: boolean;
      }> = [];
      const log: string[] = [];
      let commandSent = false;
      let windowReadCount = 0;
      let released = false;
      let releasedAtMs: number | null = null;
      let releaseHeld: (() => void) | null = null;
      let lastHistoryLeafEntryId: string | null = null;
      let authoritativeHistorySeen = false;
      const note = (line: string) => {
        log.push(`[+${elapsed()}ms] ${line}`);
        console.log(`[ws-proof] ${line}`);
      };

      try {
        await waitForControlUiAssetsReady(suite.server.baseUrl);
        const servedAssetPath = await verifyServedControlUiBundle(suite.server.baseUrl);
        note(
          `served Control UI bundle verified against the fresh build (assets/${servedAssetPath})`,
        );
        trace.push({
          atMs: elapsed(),
          phase: "served-asset-verified",
          assetPath: `assets/${servedAssetPath}`,
        });
        await suite.withPage(
          { locale: "en-US", timezoneId: "UTC", viewport, serviceWorkers: "block" },
          async ({ page }) => {
            page.on("pageerror", (error) => {
              note(`page error: ${String(error).slice(0, 400)}`);
            });
            await page.routeWebSocket(
              (url) => String(url.port) === String(instance.port),
              (ws) => {
                const server = ws.connectToServer();
                const requests = new Map<
                  string,
                  { method: string; params: Record<string, unknown> }
                >();
                note("websocket routed");

                ws.onMessage((message) => {
                  const frame = tryParseFrame(message);
                  if (frame?.type === "req") {
                    const method = String(frame.method);
                    const params = asRecord(frame.params);
                    const id = typeof frame.id === "string" ? frame.id : undefined;
                    if (id !== undefined) {
                      requests.set(id, { method, params });
                    }
                    trace.push({
                      atMs: elapsed(),
                      dir: "page>gw",
                      kind: "req",
                      method,
                      id,
                    });
                    if (method === "sessions.usage") {
                      usageRequests.push({
                        method,
                        atMs: elapsed(),
                        projection: params.projection,
                      });
                      note(
                        `req sessions.usage id=${String(id).slice(0, 8)} range=${String(params.range)} projection=${String(params.projection)} agentId=${String(params.agentId)} agentScope=${String(params.agentScope)}`,
                      );
                      if (params.projection === "overview" && commandSent && id !== undefined) {
                        windowReadCount += 1;
                        const role =
                          windowReadCount === 1
                            ? "command"
                            : windowReadCount === 2
                              ? "refresh"
                              : "extra";
                        windowReads.push({
                          role,
                          atMs: elapsed(),
                          agentId: params.agentId,
                          range: params.range,
                          projection: params.projection,
                          agentScope: params.agentScope,
                        });
                        if (role === "refresh") {
                          held.push({ id, raw: message, params });
                          note(`HELD refresh window read request id=${String(id).slice(0, 8)}`);
                          trace.push({
                            atMs: elapsed(),
                            dir: "page>gw",
                            kind: "req-held",
                            method,
                            id,
                          });
                          releaseHeld = () => {
                            released = true;
                            releasedAtMs = elapsed();
                            note("releasing held refresh window read request");
                            server.send(message);
                          };
                          return;
                        }
                      }
                    } else if (method === "chat.send") {
                      const paramKeys = Object.keys(params).toSorted();
                      chatSendRequests.push({
                        atMs: elapsed(),
                        paramKeys,
                        deliver: params.deliver,
                        hasMessage: typeof params.message === "string",
                      });
                      note(`req chat.send keys=${paramKeys.join(",")} (message content omitted)`);
                    }
                  }
                  server.send(message);
                });

                server.onMessage((message) => {
                  const frame = tryParseFrame(message);
                  const meta = frame?.type === "res" ? requests.get(String(frame.id)) : undefined;
                  if (frame?.type === "res" && meta) {
                    const isUsage = meta.method === "sessions.usage";
                    const isWindow = isUsage && meta.params.projection === "overview";
                    trace.push({
                      atMs: elapsed(),
                      dir: "gw>page",
                      kind: "res",
                      method: meta.method,
                      id: frame.id,
                      ...(isUsage ? { usage: isWindow ? "window" : "lifetime" } : {}),
                    });
                    if (isUsage) {
                      note(
                        `res sessions.usage id=${String(frame.id).slice(0, 8)} ${isWindow ? "WINDOW" : "lifetime"} ok=${String(frame.ok)}`,
                      );
                    }
                    if (meta.method === "chat.history") {
                      const payload = asRecord(frame.payload);
                      const list = Array.isArray(payload.messages) ? payload.messages : [];
                      const sessionInfo = asRecord(payload.sessionInfo);
                      const rawLeaf = sessionInfo.activeLeafEntryId;
                      const hasActiveLeaf = typeof rawLeaf === "string" && rawLeaf.length > 0;
                      const leafAdvanced = hasActiveLeaf && rawLeaf !== lastHistoryLeafEntryId;
                      const isFullHistory = !Object.hasOwn(payload, "kind");
                      if (hasActiveLeaf) {
                        lastHistoryLeafEntryId = rawLeaf;
                      }
                      if (leafAdvanced && isFullHistory && commandSent && frame.ok === true) {
                        authoritativeHistorySeen = true;
                      }
                      trace.push({
                        atMs: elapsed(),
                        phase: "history-response",
                        count: list.length,
                        hasActiveLeaf,
                        leafAdvanced,
                        full: isFullHistory,
                        ok: frame.ok === true,
                      });
                      note(
                        `chat.history res count=${list.length} full=${isFullHistory} ok=${String(frame.ok === true)} hasActiveLeaf=${hasActiveLeaf} leafAdvanced=${leafAdvanced}`,
                      );
                      setTimeout(() => {
                        void chatControls(page)
                          .pane.textContent()
                          .then((text) => {
                            cardSnapshots.push({
                              atMs: elapsed(),
                              phase: "post-chat-history",
                              facts: cardSnapshotFacts(text ?? ""),
                            });
                          })
                          .catch(() => {});
                      }, 1000);
                    }
                    if (meta.method === "chat.send") {
                      chatSendDeliveries.push({
                        atMs: elapsed(),
                        stillHeld: held.length > 0 && !released,
                        ok: frame.ok === true,
                      });
                      note(
                        `chat.send res ok=${String(frame.ok)} (stillHeld=${held.length > 0 && !released})`,
                      );
                    }
                  } else if (frame?.type === "event") {
                    trace.push({
                      atMs: elapsed(),
                      dir: "gw>page",
                      kind: "event",
                      event: frame.event,
                    });
                  }
                  ws.send(message);
                });
              },
            );

            await pairFixture(page, instance);
            await page.goto(controlUiSessionUrl(suite.server.baseUrl, convergeSessionKey));
            await waitForControlUiGatewayReady(page);
            const controls = chatControls(page);
            const paneText = async () => (await controls.pane.textContent()) ?? "";

            await seedAgentUsage("agent:main:usage-seed", "usage-seed-main");
            await seedAgentUsage("agent:proof-other:usage-seed", "usage-seed-other");
            await seedAgentUsage("agent:main:usage-seed-2", "usage-seed-main-2");
            commandSent = true;
            await controls.composer.fill("/usage cost");
            await controls.composer.press("Control+Enter");
            await expect
              .poll(async () => (await paneText()).includes(CACHE_NOTE), {
                timeout: 30_000,
                interval: 250,
              })
              .toBe(true);
            note("partial card published (cache note visible)");
            cardSnapshots.push({
              atMs: elapsed(),
              phase: "partial-card-published",
              facts: cardSnapshotFacts(await paneText()),
            });

            expect(windowReads[0]?.role).toBe("command");
            expect(windowReads[0]?.agentId).toBe("main");
            expect(windowReads[0]?.projection).toBe("overview");

            await expect.poll(() => held.length, { timeout: 60_000, interval: 500 }).toBe(1);
            expect(windowReads[1]?.role).toBe("refresh");
            expect(windowReads[1]?.agentId).toBe("main");
            expect(windowReads[1]?.projection).toBe("overview");
            note("refresh window read captured and held; agentId present");

            await controls.composer.fill(SAME_THREAD_MESSAGE);
            await controls.send.click();
            await expect
              .poll(() => chatSendDeliveries.length, { timeout: 30_000, interval: 250 })
              .toBeGreaterThan(0);
            expect(chatSendDeliveries[0]?.ok).toBe(true);
            expect(chatSendDeliveries[0]?.stillHeld).toBe(true);
            expect(released).toBe(false);
            note("same-thread message delivered to Gateway while refresh read held");
            trace.push({
              atMs: elapsed(),
              phase: "message-delivered-before-release",
              stillHeld: true,
            });
            cardSnapshots.push({
              atMs: elapsed(),
              phase: "post-delivery",
              facts: cardSnapshotFacts(await paneText()),
            });

            await expect
              .poll(() => authoritativeHistorySeen, { timeout: 20_000, interval: 250 })
              .toBe(true);
            note("authoritative history response advanced the leaf on the same branch");

            await expect
              .poll(async () => (await paneText()).includes(SAME_THREAD_MESSAGE), {
                timeout: 20_000,
                interval: 250,
              })
              .toBe(true);
            const afterReloadText = await paneText();
            expect(afterReloadText.includes(CACHE_NOTE)).toBe(true);
            expect(afterReloadText.match(/Usage cost/g)?.length ?? 0).toBe(1);
            expect(afterReloadText.indexOf("Usage cost")).toBeLessThan(
              afterReloadText.indexOf(SAME_THREAD_MESSAGE),
            );
            trace.push({
              atMs: elapsed(),
              phase: "card-above-first-message-after-authoritative-history",
              cardAboveMessage: true,
            });
            cardSnapshots.push({
              atMs: elapsed(),
              phase: "after-send-history-reload",
              facts: cardSnapshotFacts(afterReloadText),
            });
            note("card survived same-thread history reload after send");

            await expect
              .poll(
                async () => {
                  await readUsagePayload({ agentId: "proof-other" });
                  const mainPayload = await readUsagePayload({ agentId: "main" });
                  const mainSessions = Array.isArray(mainPayload.sessions)
                    ? mainPayload.sessions
                    : [];
                  const converge = mainSessions.find(
                    (entry) => asRecord(entry).key === convergeSessionKey,
                  );
                  const convergeUsageRecord = converge
                    ? asRecord(asRecord(converge).usage)
                    : undefined;
                  const convergeCost =
                    convergeUsageRecord && typeof convergeUsageRecord.totalCost === "number"
                      ? convergeUsageRecord.totalCost
                      : 0;
                  const totals = asRecord(mainPayload.totals);
                  const totalCost = typeof totals.totalCost === "number" ? totals.totalCost : 0;
                  let sumSessionCost = 0;
                  for (const entry of mainSessions) {
                    const entryUsage = asRecord(asRecord(entry).usage);
                    if (typeof entryUsage.totalCost === "number") {
                      sumSessionCost += entryUsage.totalCost;
                    }
                  }
                  const allPayload = await readUsagePayload({ agentScope: "all" });
                  const allCacheStatus = asRecord(allPayload.cacheStatus).status;
                  return (
                    convergeCost > 0 &&
                    allCacheStatus === "fresh" &&
                    mainSessions.length > 0 &&
                    Math.abs(totalCost - sumSessionCost) < 0.005
                  );
                },
                { timeout: 20_000, interval: 400 },
              )
              .toBe(true);
            note("real usage settled: message run + second agent summarised");

            releaseHeld?.();

            await expect
              .poll(
                async () => {
                  const text = await paneText();
                  return (
                    !text.includes("Usage totals may be incomplete") &&
                    text.includes("Last 30 days: $")
                  );
                },
                { timeout: 60_000, interval: 250 },
              )
              .toBe(true);
            const finalText = await paneText();
            const cardCostMatch = /Last 30 days: \$([\d.]+)/.exec(finalText);
            const cardCost = cardCostMatch ? Number(cardCostMatch[1]) : Number.NaN;
            const finalMainPayload = await readUsagePayload({ agentId: "main" });
            const finalMainTotals = asRecord(finalMainPayload.totals);
            const finalMainCost =
              typeof finalMainTotals.totalCost === "number" ? finalMainTotals.totalCost : 0;
            const finalAllPayload = await readUsagePayload({ agentScope: "all" });
            const finalAllTotals = asRecord(finalAllPayload.totals);
            const finalAllCost =
              typeof finalAllTotals.totalCost === "number" ? finalAllTotals.totalCost : 0;
            expect(finalText.match(/Last 30 days:/g)?.length ?? 0).toBe(1);
            expect(cardCost).toBeCloseTo(finalMainCost, 2);
            expect(finalAllCost).toBeGreaterThan(finalMainCost);
            expect(finalText.includes(`$${finalAllCost.toFixed(2)}`)).toBe(false);
            expect(finalText.includes(SAME_THREAD_MESSAGE)).toBe(true);
            cardSnapshots.push({
              atMs: elapsed(),
              phase: "converged-in-place",
              facts: cardSnapshotFacts(finalText),
            });
            note(`card converged in place with real agent-scoped cost ${cardCost}`);
            trace.push({
              atMs: elapsed(),
              phase: "card-converged",
              releasedAtMs,
              cardCost,
              agentScopedCost: finalMainCost,
              allAgentsCost: finalAllCost,
            });
          },
        );
      } finally {
        const dir = createControlUiE2eArtifactDir("usage-cost-proof");
        await writeFile(
          path.join(dir, "trace-scenario-deliver-and-converge.json"),
          JSON.stringify(
            {
              redaction:
                "Synthetic gateway, session, and message content only; no credentials or real identifiers. " +
                "WebSocket frames are recorded as method/id/timing metadata; chat.send is recorded as parameter " +
                "keys only (no message content, session identifiers, or raw payloads); pane state is recorded as " +
                "derived booleans (no raw pane text); usage reads as agentId/range/projection metadata.",
              startedAt: new Date(startedAt).toISOString(),
              conditions: {
                cacheNote: CACHE_NOTE,
                usageSource: "real Gateway-computed totals from scripted priced completions",
              },
              state: { commandSent, windowReadCount, released, releasedAtMs },
              log,
              usageRequests,
              windowReads,
              chatSendDeliveries,
              chatSendRequests,
              events: trace,
              cardSnapshots,
            },
            null,
            2,
          ),
        );
        console.log(`[ws-proof] trace written; log lines: ${log.length}`);
      }
    },
  );

  it(
    "applies no late cost-card update after a disconnect following the first card",
    { timeout: 240_000 },
    async () => {
      const sessionKey = "agent:main:usage-disconnect-proof";
      let pushPublication: ((payload: Record<string, unknown>) => void) | null = null;
      await getClient().request("sessions.create", {
        key: sessionKey,
        agentId: "main",
        label: "Disconnect proof",
      });
      const startedAt = Date.now();
      const elapsed = () => Date.now() - startedAt;
      const log: string[] = [];
      const note = (line: string) => {
        log.push(`[+${elapsed()}ms] ${line}`);
        console.log(`[ws-proof] ${line}`);
      };
      const trace: Array<Record<string, unknown>> = [];
      const held: Array<{
        id: string;
        frame: Record<string, unknown>;
        params: Record<string, unknown>;
      }> = [];
      const routedSockets: Array<{ close: () => void }> = [];
      let commandSent = false;
      let windowReadCount = 0;
      let releaseHeld: ((payload: Record<string, unknown>) => void) | null = null;
      let pageErrors = 0;
      try {
        await waitForControlUiAssetsReady(suite.server.baseUrl);
        await suite.withPage(
          { locale: "en-US", timezoneId: "UTC", viewport, serviceWorkers: "block" },
          async ({ page }) => {
            page.on("pageerror", () => {
              pageErrors += 1;
            });
            await page.routeWebSocket(
              (url) => String(url.port) === String(instance.port),
              (ws) => {
                routedSockets.push(ws);
                const server = ws.connectToServer();
                pushPublication = (payload) => {
                  server.send(
                    JSON.stringify({ type: "event", event: "chat.metadata.changed", payload }),
                  );
                };
                const requests = new Map<
                  string,
                  { method: string; params: Record<string, unknown> }
                >();
                ws.onMessage((message) => {
                  const frame = tryParseFrame(message);
                  if (frame?.type === "req") {
                    const id = typeof frame.id === "string" ? frame.id : undefined;
                    if (id !== undefined) {
                      requests.set(id, {
                        method: String(frame.method),
                        params: asRecord(frame.params),
                      });
                    }
                  }
                  server.send(message);
                });
                server.onMessage((message) => {
                  const frame = tryParseFrame(message);
                  const meta = frame?.type === "res" ? requests.get(String(frame.id)) : undefined;
                  if (
                    frame?.type === "res" &&
                    meta?.method === "sessions.usage" &&
                    meta.params.projection === "overview" &&
                    commandSent
                  ) {
                    windowReadCount += 1;
                    if (windowReadCount === 1) {
                      ws.send(
                        JSON.stringify({
                          ...frame,
                          payload: {
                            ...asRecord(frame.payload),
                            cacheStatus: { ...PARTIAL_CACHE },
                          },
                        }),
                      );
                      return;
                    }
                    held.push({ id: String(frame.id), frame, params: meta.params });
                    note(`HELD refresh window read id=${String(frame.id).slice(0, 8)}`);
                    releaseHeld = (payload) => {
                      ws.send(JSON.stringify({ ...frame, payload }));
                    };
                    return;
                  }
                  ws.send(message);
                });
              },
            );
            await pairFixture(page, instance);
            await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
            await waitForControlUiGatewayReady(page);
            const controls = chatControls(page);
            const paneText = async () => (await controls.pane.textContent()) ?? "";

            commandSent = true;
            await controls.composer.fill("/usage cost");
            await controls.composer.press("Control+Enter");
            await expect
              .poll(async () => (await paneText()).includes(CACHE_NOTE), {
                timeout: 30_000,
                interval: 250,
              })
              .toBe(true);
            note("first (partial) card published");
            pushPublication?.({ agentId: "main", usageUpdatedAt: Date.now() });
            note("agent-scoped usage publication sent to drive the refresh read");
            await expect.poll(() => held.length, { timeout: 45_000, interval: 250 }).toBe(1);
            note("refresh read in flight and held; disconnecting the gateway socket now");

            for (const socket of routedSockets) {
              try {
                socket.close();
              } catch {
                note("socket already closed");
              }
            }
            note("gateway socket(s) closed; settling");
            await new Promise((resolve) => {
              setTimeout(resolve, 5_000);
            });
            try {
              releaseHeld?.({
                ...asRecord(held[0]?.frame.payload),
                cacheStatus: { ...FRESH_CACHE },
                totals: { totalTokens: AGENT_TOKENS, totalCost: AGENT_COST, missingCostEntries: 0 },
              });
            } catch {
              note("late release failed (socket gone) — expected");
            }
            await new Promise((resolve) => {
              setTimeout(resolve, 3_000);
            });

            const finalText = await paneText();
            const freshTotalsApplied = finalText.includes(
              `Last 30 days: $${AGENT_COST.toFixed(2)}`,
            );
            const noteStillPresent = finalText.includes("Usage totals may be incomplete");
            const retryItems = await controls.pane
              .getByRole("button", { name: "Retry queued message" })
              .count();
            note(
              `after disconnect+settle: freshTotalsApplied=${freshTotalsApplied} (expect false), noteStillPresent=${noteStillPresent}, retryQueuedItems=${retryItems} (expect 0), pageErrors=${pageErrors}`,
            );
            expect(freshTotalsApplied).toBe(false);
            expect(noteStillPresent).toBe(true);
            expect(retryItems).toBe(0);
            expect(pageErrors).toBe(0);
            trace.push({
              atMs: elapsed(),
              phase: "disconnect-proof",
              freshTotalsApplied,
              noteStillPresent,
              retryItems,
              pageErrors,
            });
          },
        );
      } finally {
        const dir = createControlUiE2eArtifactDir("usage-cost-proof");
        await writeFile(
          path.join(dir, "trace-scenario-disconnect.json"),
          JSON.stringify(
            { redaction: "synthetic only; no payloads/credentials", log, events: trace },
            null,
            2,
          ),
        );
      }
    },
  );

  it(
    "keeps the thread switch clean while a cost-refresh read is held, with no failed outbox items",
    { timeout: 240_000 },
    async () => {
      const sessionKeyA = "agent:main:usage-switch-proof";
      const sessionKeyB = "agent:main:thread-b-probe";
      let pushPublication: ((payload: Record<string, unknown>) => void) | null = null;
      await getClient().request("sessions.create", {
        key: sessionKeyA,
        agentId: "main",
        label: "Switch proof A",
      });
      await getClient().request("sessions.create", {
        key: sessionKeyB,
        agentId: "main",
        label: "Thread B probe",
      });
      const startedAt = Date.now();
      const elapsed = () => Date.now() - startedAt;
      const log: string[] = [];
      const note = (line: string) => {
        log.push(`[+${elapsed()}ms] ${line}`);
        console.log(`[ws-proof] ${line}`);
      };
      const trace: Array<Record<string, unknown>> = [];
      const held: Array<{
        id: string;
        frame: Record<string, unknown>;
        params: Record<string, unknown>;
      }> = [];
      let commandSent = false;
      let windowReadCount = 0;
      let releaseHeld: ((payload: Record<string, unknown>) => void) | null = null;
      let pageErrors = 0;
      try {
        await waitForControlUiAssetsReady(suite.server.baseUrl);
        await suite.withPage(
          { locale: "en-US", timezoneId: "UTC", viewport, serviceWorkers: "block" },
          async ({ page }) => {
            page.on("pageerror", () => {
              pageErrors += 1;
            });
            await page.routeWebSocket(
              (url) => String(url.port) === String(instance.port),
              (ws) => {
                const server = ws.connectToServer();
                pushPublication = (payload) => {
                  server.send(
                    JSON.stringify({ type: "event", event: "chat.metadata.changed", payload }),
                  );
                };
                const requests = new Map<
                  string,
                  { method: string; params: Record<string, unknown> }
                >();
                ws.onMessage((message) => {
                  const frame = tryParseFrame(message);
                  if (frame?.type === "req") {
                    const id = typeof frame.id === "string" ? frame.id : undefined;
                    if (id !== undefined) {
                      requests.set(id, {
                        method: String(frame.method),
                        params: asRecord(frame.params),
                      });
                    }
                  }
                  server.send(message);
                });
                server.onMessage((message) => {
                  const frame = tryParseFrame(message);
                  const meta = frame?.type === "res" ? requests.get(String(frame.id)) : undefined;
                  if (
                    frame?.type === "res" &&
                    meta?.method === "sessions.usage" &&
                    meta.params.projection === "overview" &&
                    commandSent
                  ) {
                    windowReadCount += 1;
                    if (windowReadCount === 1) {
                      ws.send(
                        JSON.stringify({
                          ...frame,
                          payload: {
                            ...asRecord(frame.payload),
                            cacheStatus: { ...PARTIAL_CACHE },
                          },
                        }),
                      );
                      return;
                    }
                    held.push({ id: String(frame.id), frame, params: meta.params });
                    note(`HELD refresh window read id=${String(frame.id).slice(0, 8)}`);
                    releaseHeld = (payload) => {
                      ws.send(JSON.stringify({ ...frame, payload }));
                    };
                    return;
                  }
                  ws.send(message);
                });
              },
            );
            await pairFixture(page, instance);
            await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKeyA));
            await waitForControlUiGatewayReady(page);
            const controls = chatControls(page);
            const paneText = async () => (await controls.pane.textContent()) ?? "";

            commandSent = true;
            await controls.composer.fill("/usage cost");
            await controls.composer.press("Control+Enter");
            await expect
              .poll(async () => (await paneText()).includes(CACHE_NOTE), {
                timeout: 30_000,
                interval: 250,
              })
              .toBe(true);
            note("partial card published on thread A");
            pushPublication?.({ agentId: "main", usageUpdatedAt: Date.now() });
            note("agent-scoped usage publication sent to drive the refresh read");
            await expect.poll(() => held.length, { timeout: 45_000, interval: 250 }).toBe(1);
            note("refresh read held; switching to thread B");

            const bItem = page.locator(
              `.sidebar-recent-session[data-session-key="${sessionKeyB}"] a`,
            );
            await expect
              .poll(() => bItem.count(), { timeout: 20_000, interval: 500 })
              .toBeGreaterThan(0);
            await bItem.click();
            await expect
              .poll(async () => (await paneText()).includes("Thread B probe"), {
                timeout: 15_000,
                interval: 250,
              })
              .toBe(true);
            note("switched to thread B while refresh read still held");

            releaseHeld?.({
              ...asRecord(held[0]?.frame.payload),
              cacheStatus: { ...FRESH_CACHE },
              totals: { totalTokens: AGENT_TOKENS, totalCost: AGENT_COST, missingCostEntries: 0 },
            });
            await new Promise((resolve) => {
              setTimeout(resolve, 2_000);
            });
            const retryOnB = await controls.pane
              .getByRole("button", { name: "Retry queued message" })
              .count();
            note(`released held response on thread B; retryQueuedItems=${retryOnB}`);
            const bTextAfterRelease = await paneText();
            const cardOnB = bTextAfterRelease.includes("Usage cost");
            note(`thread B after release: costCardVisible=${cardOnB} (expect false)`);
            expect(cardOnB).toBe(false);

            const aItem = page.locator(
              `.sidebar-recent-session[data-session-key="${sessionKeyA}"] a`,
            );
            await aItem.click();
            await expect
              .poll(
                async () => (await paneText()).includes(`Last 30 days: $${AGENT_COST.toFixed(2)}`),
                { timeout: 15_000, interval: 250 },
              )
              .toBe(true);
            const aText = await paneText();
            const noteOnA = aText.includes("Usage totals may be incomplete");
            const freshOnA = aText.includes(`Last 30 days: $${AGENT_COST.toFixed(2)}`);
            const retryOnA = await controls.pane
              .getByRole("button", { name: "Retry queued message" })
              .count();
            note(
              `back on thread A: card note=${noteOnA} fresh=${freshOnA}, retryQueuedItems=${retryOnA}`,
            );
            expect(freshOnA).toBe(true);
            expect(retryOnB).toBe(0);
            expect(retryOnA).toBe(0);
            expect(pageErrors).toBe(0);
            trace.push({
              atMs: elapsed(),
              phase: "thread-switch-proof",
              noteOnA,
              freshOnA,
              cardOnB,
              retryOnB,
              retryOnA,
              pageErrors,
            });
          },
        );
      } finally {
        const dir = createControlUiE2eArtifactDir("usage-cost-proof");
        await writeFile(
          path.join(dir, "trace-scenario-thread-switch.json"),
          JSON.stringify(
            { redaction: "synthetic only; no payloads/credentials", log, events: trace },
            null,
            2,
          ),
        );
      }
    },
  );

  it(
    "retires a version-19 snapshot through a Gateway history reload, restores a compatible snapshot, and excludes the usage card from writes",
    { timeout: 240_000 },
    async () => {
      const sessionKey = "agent:main:usage-upgrade-proof";
      await getClient().request("sessions.create", {
        key: sessionKey,
        agentId: "main",
        label: "Upgrade proof",
      });
      const startedAt = Date.now();
      const elapsed = () => Date.now() - startedAt;
      const log: string[] = [];
      const trace: Array<Record<string, unknown>> = [];
      const note = (line: string) => {
        log.push(`[+${elapsed()}ms] ${line}`);
        console.log(`[ws-proof] ${line}`);
      };
      const ROW_ONE = "upgrade-row-one";
      const ROW_TWO = "upgrade-row-two";
      const ROW_THREE = "upgrade-row-three";
      let releaseHeldHistory: (() => void) | null = null;
      let releaseHeldWindow: (() => void) | null = null;
      try {
        await waitForControlUiAssetsReady(suite.server.baseUrl);
        await suite.withPage(
          { locale: "en-US", timezoneId: "UTC", viewport, serviceWorkers: "block" },
          async ({ page }) => {
            let holdHistory = false;
            let partialCardPhase = false;
            let windowReadCount = 0;
            let heldHistoryCount = 0;
            let historyRequestsInHoldWindow = 0;
            await pairFixture(page, instance);
            await page.routeWebSocket(
              (url) => String(url.port) === String(instance.port),
              (ws) => {
                const server = ws.connectToServer();
                const requests = new Map<
                  string,
                  { method: string; params: Record<string, unknown> }
                >();
                ws.onMessage((message) => {
                  const frame = tryParseFrame(message);
                  if (frame?.type === "req") {
                    const method = String(frame.method);
                    const params = asRecord(frame.params);
                    const id = typeof frame.id === "string" ? frame.id : undefined;
                    if (id !== undefined) {
                      requests.set(id, { method, params });
                    }
                    if (holdHistory && (method === "chat.startup" || method === "chat.history")) {
                      historyRequestsInHoldWindow += 1;
                    }
                    if (
                      partialCardPhase &&
                      method === "sessions.usage" &&
                      params.projection === "overview" &&
                      id !== undefined
                    ) {
                      windowReadCount += 1;
                      if (windowReadCount >= 2) {
                        note(`HELD refresh window read request id=${id.slice(0, 8)}`);
                        trace.push({
                          atMs: elapsed(),
                          dir: "page>gw",
                          kind: "req-held",
                          method,
                          id,
                        });
                        releaseHeldWindow = () => {
                          note("releasing held refresh window read request");
                          server.send(message);
                          releaseHeldWindow = null;
                        };
                        return;
                      }
                    }
                  }
                  server.send(message);
                });
                server.onMessage((message) => {
                  const frame = tryParseFrame(message);
                  const meta = frame?.type === "res" ? requests.get(String(frame.id)) : undefined;
                  if (
                    holdHistory &&
                    frame?.type === "res" &&
                    (meta?.method === "chat.history" || meta?.method === "chat.startup")
                  ) {
                    if (meta.params.sessionKey === sessionKey) {
                      heldHistoryCount += 1;
                      note(
                        `HELD ${String(meta.method)} response id=${String(frame.id).slice(0, 8)}`,
                      );
                      trace.push({
                        atMs: elapsed(),
                        dir: "gw>page",
                        kind: "res-held",
                        method: String(meta.method),
                      });
                      releaseHeldHistory = () => {
                        note("releasing held chat.history response");
                        ws.send(message);
                        releaseHeldHistory = null;
                      };
                      return;
                    }
                  }
                  if (
                    partialCardPhase &&
                    frame?.type === "res" &&
                    meta?.method === "sessions.usage" &&
                    meta.params.projection === "overview" &&
                    windowReadCount === 1
                  ) {
                    const payload = asRecord(frame.payload);
                    note("substituting partial cacheStatus on the command window read");
                    trace.push({
                      atMs: elapsed(),
                      dir: "gw>page",
                      kind: "res-partial-substituted",
                      method: "sessions.usage",
                    });
                    ws.send(
                      JSON.stringify({
                        ...frame,
                        payload: { ...payload, cacheStatus: PARTIAL_CACHE },
                      }),
                    );
                    return;
                  }
                  ws.send(message);
                });
              },
            );
            await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
            await waitForControlUiGatewayReady(page);
            const controls = chatControls(page);
            const paneText = async () => (await controls.pane.textContent()) ?? "";

            const findSnapshotKey = (): Promise<string | null> =>
              page.evaluate(async (keySuffix: string) => {
                const database = await new Promise<IDBDatabase>((resolve, reject) => {
                  const request = indexedDB.open("openclaw-chat-snapshots");
                  request.onsuccess = () => resolve(request.result);
                  request.addEventListener("error", () =>
                    reject(request.error ?? new Error("IndexedDB request failed")),
                  );
                });
                try {
                  const transaction = database.transaction("snapshots", "readonly");
                  const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
                    const request = transaction.objectStore("snapshots").getAllKeys();
                    request.onsuccess = () => resolve(request.result);
                    request.addEventListener("error", () =>
                      reject(request.error ?? new Error("IndexedDB request failed")),
                    );
                  });
                  const match = keys.find((key) => String(key).endsWith(keySuffix));
                  return match === undefined ? null : String(match);
                } finally {
                  database.close();
                }
              }, sessionKey);

            const readSnapshotRecord = async (): Promise<Record<string, unknown> | null> => {
              const key = await findSnapshotKey();
              if (key === null) {
                return null;
              }
              return page.evaluate(async (recordKey: string) => {
                const database = await new Promise<IDBDatabase>((resolve, reject) => {
                  const request = indexedDB.open("openclaw-chat-snapshots");
                  request.onsuccess = () => resolve(request.result);
                  request.addEventListener("error", () =>
                    reject(request.error ?? new Error("IndexedDB request failed")),
                  );
                });
                try {
                  const transaction = database.transaction("snapshots", "readonly");
                  const record = await new Promise<Record<string, unknown> | undefined>(
                    (resolve, reject) => {
                      const request = transaction.objectStore("snapshots").get(recordKey);
                      request.onsuccess = () => resolve(request.result);
                      request.addEventListener("error", () =>
                        reject(request.error ?? new Error("IndexedDB request failed")),
                      );
                    },
                  );
                  return record ?? null;
                } finally {
                  database.close();
                }
              }, key);
            };

            const snapshotMessages = (record: Record<string, unknown>): unknown[] => {
              const snapshot = record.snapshot;
              if (snapshot === null || typeof snapshot !== "object" || !("messages" in snapshot)) {
                return [];
              }
              const messages = snapshot.messages;
              return Array.isArray(messages) ? messages : [];
            };

            const hasLocalPresentationCard = (messages: unknown[]): boolean =>
              messages.some((message) => {
                if (message === null || typeof message !== "object" || !("__openclaw" in message)) {
                  return false;
                }
                const openclaw = message["__openclaw"];
                return (
                  openclaw !== null &&
                  typeof openclaw === "object" &&
                  "localPresentation" in openclaw &&
                  openclaw.localPresentation === true
                );
              });

            await controls.composer.fill(ROW_ONE);
            await controls.send.click();
            await expect
              .poll(async () => (await paneText()).includes(ROW_ONE), {
                timeout: 30_000,
                interval: 250,
              })
              .toBe(true);
            await controls.composer.fill(ROW_TWO);
            await controls.send.click();
            await expect
              .poll(async () => (await paneText()).includes(ROW_TWO), {
                timeout: 30_000,
                interval: 250,
              })
              .toBe(true);
            await expect
              .poll(
                async () => {
                  const record = await readSnapshotRecord();
                  return (
                    record !== null &&
                    record.projectionVersion === CHAT_SNAPSHOT_PROJECTION_VERSION &&
                    snapshotMessages(record).length >= 2
                  );
                },
                {
                  timeout: 30_000,
                  interval: 500,
                },
              )
              .toBe(true);
            const compatibleRecord = (await readSnapshotRecord()) as Record<string, unknown>;
            note(
              `app wrote a compatible snapshot (version ${CHAT_SNAPSHOT_PROJECTION_VERSION}, ${snapshotMessages(compatibleRecord).length} rows)`,
            );
            trace.push({
              atMs: elapsed(),
              phase: "compatible-snapshot-written",
              projectionVersion: compatibleRecord.projectionVersion,
              rowCount: snapshotMessages(compatibleRecord).length,
            });

            const recordKey = await findSnapshotKey();
            if (recordKey === null) {
              throw new Error("snapshot record key missing before version-19 downgrade");
            }
            await page.evaluate(async (targetKey: string) => {
              const database = await new Promise<IDBDatabase>((resolve, reject) => {
                const request = indexedDB.open("openclaw-chat-snapshots");
                request.onsuccess = () => resolve(request.result);
                request.addEventListener("error", () =>
                  reject(request.error ?? new Error("IndexedDB request failed")),
                );
              });
              try {
                const transaction = database.transaction("snapshots", "readwrite");
                const store = transaction.objectStore("snapshots");
                const record = await new Promise<Record<string, unknown>>((resolve, reject) => {
                  const request = store.get(targetKey);
                  request.onsuccess = () => resolve(request.result);
                  request.addEventListener("error", () =>
                    reject(request.error ?? new Error("IndexedDB request failed")),
                  );
                });
                const snapshot = record.snapshot;
                if (
                  snapshot === null ||
                  typeof snapshot !== "object" ||
                  !("messages" in snapshot) ||
                  !Array.isArray(snapshot.messages)
                ) {
                  throw new Error("snapshot messages missing during downgrade");
                }
                const reversed: unknown[] = [];
                for (const message of snapshot.messages) {
                  reversed.unshift(message);
                }
                record.projectionVersion = 19;
                (snapshot as Record<string, unknown>).messages = reversed;
                await new Promise<void>((resolve, reject) => {
                  const request = store.put(record);
                  request.onsuccess = () => resolve();
                  request.addEventListener("error", () =>
                    reject(request.error ?? new Error("IndexedDB request failed")),
                  );
                });
                await new Promise<void>((resolve) => {
                  transaction.oncomplete = () => resolve();
                });
              } finally {
                database.close();
              }
            }, recordKey);
            note("downgraded the record to version 19 with reversed rows; reloading");
            trace.push({ atMs: elapsed(), phase: "version-19-record-seeded" });

            await page.reload();
            await waitForControlUiGatewayReady(page);

            await expect
              .poll(
                async () => {
                  const text = await paneText();
                  return text.includes(ROW_ONE) && text.includes(ROW_TWO);
                },
                {
                  timeout: 20_000,
                  interval: 250,
                },
              )
              .toBe(true);
            const afterReloadText = await paneText();
            const oneIndex = afterReloadText.indexOf(ROW_ONE);
            const twoIndex = afterReloadText.indexOf(ROW_TWO);
            expect(twoIndex).toBeGreaterThan(oneIndex);
            const postEvictionRecord = await readSnapshotRecord();
            const postEvictionVersion =
              postEvictionRecord === null ? null : postEvictionRecord.projectionVersion;
            expect(
              postEvictionVersion === null ||
                postEvictionVersion === CHAT_SNAPSHOT_PROJECTION_VERSION,
            ).toBe(true);
            note(
              `version-19 record retired (post-reload version=${postEvictionVersion ?? "absent"}); rows restored in order from Gateway history`,
            );
            trace.push({
              atMs: elapsed(),
              phase: "version-19-retired-history-reload",
              rowsInOrder: true,
              postReloadRecordVersion: postEvictionVersion,
            });

            await expect
              .poll(
                async () => {
                  const record = await readSnapshotRecord();
                  return (
                    record !== null && record.projectionVersion === CHAT_SNAPSHOT_PROJECTION_VERSION
                  );
                },
                {
                  timeout: 30_000,
                  interval: 500,
                },
              )
              .toBe(true);
            const restoredRecord = (await readSnapshotRecord()) as Record<string, unknown>;
            const savedAtBefore = restoredRecord.savedAt;
            holdHistory = true;
            await page.reload();
            await waitForControlUiGatewayReady(page);
            await expect
              .poll(
                async () => {
                  const text = await paneText();
                  return text.includes(ROW_ONE) && text.includes(ROW_TWO);
                },
                {
                  timeout: 20_000,
                  interval: 250,
                },
              )
              .toBe(true);
            await new Promise((resolve) => {
              setTimeout(resolve, 4_000);
            });
            const heldText = await paneText();
            expect(heldText.indexOf(ROW_TWO)).toBeGreaterThan(heldText.indexOf(ROW_ONE));
            note(
              `compatible snapshot restored rows in order (history requests in window: ${historyRequestsInHoldWindow}, held responses: ${heldHistoryCount})`,
            );
            trace.push({
              atMs: elapsed(),
              phase: "compatible-restored-under-held-history",
              rowsInOrderWhileHeld: true,
              historyRequestsInHoldWindow,
              heldHistoryResponses: heldHistoryCount,
            });
            holdHistory = false;
            releaseHeldHistory?.();
            await expect
              .poll(
                async () => {
                  const text = await paneText();
                  return text.includes(ROW_ONE) && text.includes(ROW_TWO);
                },
                {
                  timeout: 20_000,
                  interval: 250,
                },
              )
              .toBe(true);
            const restoredText = await paneText();
            expect(restoredText.indexOf(ROW_TWO)).toBeGreaterThan(restoredText.indexOf(ROW_ONE));
            const restoredRecordAfter = await readSnapshotRecord();
            expect(restoredRecordAfter).not.toBeNull();
            expect((restoredRecordAfter as Record<string, unknown>).projectionVersion).toBe(
              CHAT_SNAPSHOT_PROJECTION_VERSION,
            );
            note(
              `compatible version-${CHAT_SNAPSHOT_PROJECTION_VERSION} snapshot survived reload and restored rows in order`,
            );
            trace.push({
              atMs: elapsed(),
              phase: "compatible-snapshot-restored",
              recordSurvived: true,
              projectionVersion: CHAT_SNAPSHOT_PROJECTION_VERSION,
              savedAtAdvanced:
                (restoredRecordAfter as Record<string, unknown>).savedAt !== savedAtBefore,
              rowsInOrder: true,
            });

            partialCardPhase = true;
            await controls.composer.fill("/usage cost");
            await controls.composer.press("Control+Enter");
            await expect
              .poll(async () => (await paneText()).includes("Usage cost"), {
                timeout: 30_000,
                interval: 250,
              })
              .toBe(true);
            await expect
              .poll(async () => (await paneText()).includes(CACHE_NOTE), {
                timeout: 30_000,
                interval: 250,
              })
              .toBe(true);
            note("usage cost card is live in the pane and visibly partial");
            trace.push({
              atMs: elapsed(),
              phase: "partial-card-visible",
              visiblyPartial: true,
              heldWindowReads: windowReadCount >= 2 ? 1 : 0,
            });

            await controls.composer.fill(ROW_THREE);
            await controls.send.click();
            await expect
              .poll(async () => (await paneText()).includes(ROW_THREE), {
                timeout: 30_000,
                interval: 250,
              })
              .toBe(true);
            await expect
              .poll(
                async () => {
                  const record = await readSnapshotRecord();
                  return record !== null && JSON.stringify(record).includes(ROW_THREE);
                },
                {
                  timeout: 30_000,
                  interval: 500,
                },
              )
              .toBe(true);
            const finalRecord = (await readSnapshotRecord()) as Record<string, unknown>;
            const finalMessages = snapshotMessages(finalRecord);
            const cardExcluded = !hasLocalPresentationCard(finalMessages);
            expect(finalRecord.projectionVersion).toBe(CHAT_SNAPSHOT_PROJECTION_VERSION);
            expect(cardExcluded).toBe(true);
            const paneStillHasCard = (await paneText()).includes("Usage cost");
            expect(paneStillHasCard).toBe(true);
            note(
              `card excluded from the persisted write (${finalMessages.length} rows); card still live in pane`,
            );
            trace.push({
              atMs: elapsed(),
              phase: "card-excluded-from-write",
              projectionVersion: finalRecord.projectionVersion,
              cardExcludedFromSnapshot: cardExcluded,
              cardLiveInPane: paneStillHasCard,
              visiblyPartial: true,
              persistedRowCount: finalMessages.length,
            });
            releaseHeldWindow?.();
          },
        );
      } finally {
        const dir = createControlUiE2eArtifactDir("usage-cost-proof");
        await writeFile(
          path.join(dir, "trace-scenario-upgrade-compat.json"),
          JSON.stringify(
            { redaction: "synthetic only; no payloads/credentials", log, events: trace },
            null,
            2,
          ),
        );
      }
    },
  );
});
