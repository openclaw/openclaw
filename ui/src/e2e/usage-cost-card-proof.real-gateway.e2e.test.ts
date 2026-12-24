import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import type { OpenClawTestInstance } from "../../../test/helpers/openclaw-test-instance.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.js";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e.ts";
import { chatControls, pairFixture } from "./chat-lifecycle.test-support.ts";
import {
  createChatGatewayFixture,
  createChatGatewayInstance,
} from "./chat-real-gateway.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const viewport = { width: 1280, height: 900 };
const foundationSessionKey = "agent:main:usage-cost-proof";
const convergeSessionKey = "agent:main:usage-converge-proof";
const SAME_THREAD_MESSAGE = "same-thread-probe-seven";

// Socket-double usage conditions. The held refresh response is answered with the
// agent-scoped aggregates only when the request actually carried the resolved
// agentId; without it the double answers as an all-agents read would, so a
// regression of the scoping fix changes the numbers on the card.
const AGENT_COST = 5;
const ALL_AGENTS_COST = 71;
const AGENT_TOKENS = 5_000;
const PARTIAL_CACHE = { status: "partial", cachedFiles: 0, pendingFiles: 2, staleFiles: 2 };
const FRESH_CACHE = { status: "fresh", cachedFiles: 3, pendingFiles: 0, staleFiles: 0 };
const CACHE_NOTE = "Usage totals may be incomplete (partial)";

function cardSnapshotFacts(text: string): Record<string, unknown> {
  const cardIndex = text.indexOf("Usage cost");
  const messageIndex = text.indexOf(SAME_THREAD_MESSAGE);
  return {
    cardVisible: cardIndex >= 0,
    cacheNoteVisible: text.includes(CACHE_NOTE),
    agentCostVisible: text.includes(`$${AGENT_COST.toFixed(2)}`),
    allAgentsCostVisible: text.includes(`$${ALL_AGENTS_COST.toFixed(2)}`),
    messageVisible: messageIndex >= 0,
    cardAboveMessage: cardIndex >= 0 && messageIndex >= 0 ? cardIndex < messageIndex : undefined,
  };
}

let instance: OpenClawTestInstance;
const { resources, getClient } = createChatGatewayFixture(() => instance);
const suite = createControlUiE2eSuite({
  name: "Usage cost card live proof",
  startServerBeforeBrowser: true,
  resources,
  async startServer() {
    instance = await createChatGatewayInstance({
      name: "usage-cost-proof",
      provider: "proof-model",
      identity: "Proof assistant",
      model: "proof",
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: "synthetic-unused-key",
      models: [{ id: "proof", name: "Proof model" }],
      entrypoint: ["dist/index.js"],
      config: { update: { checkOnStart: false }, browser: { enabled: false } },
    });
    try {
      await instance.startGateway();
      return {
        baseUrl: `http://127.0.0.1:${instance.port}/`,
        close: () => instance.cleanup(),
      };
    } catch (error) {
      return runQaGatewayFixture(
        async () => {
          throw error;
        },
        () => instance.cleanup(),
      );
    }
  },
});

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

// The Gateway prepares Control UI assets asynchronously after boot and answers
// 503 + Retry-After while they are not ready; the pairing CLI probes them and
// fails on a 503. Wait for the UI root to leave the preparing state first.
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

function tryParseFrame(message: string | Buffer): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(String(message));
    return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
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
      // Redacted trace: frame methods/ids/timings, request metadata, and derived
      // card facts only. No payloads, message content, URLs, credentials, or
      // session identifiers (everything is synthetic).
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
        frame: Record<string, unknown>;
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
      let releaseHeld: ((payload: Record<string, unknown>) => void) | null = null;
      const note = (line: string) => {
        log.push(`[+${elapsed()}ms] ${line}`);
        console.log(`[ws-proof] ${line}`);
      };

      try {
        await waitForControlUiAssetsReady(suite.server.baseUrl);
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
                    if (isWindow && commandSent) {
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
                        agentId: meta.params.agentId,
                        range: meta.params.range,
                        projection: meta.params.projection,
                        agentScope: meta.params.agentScope,
                      });
                      if (role === "command") {
                        // Answer the command's window read with a non-fresh cache so the
                        // card publishes as partial and schedules the background refresh.
                        const payload = asRecord(frame.payload);
                        note("rewriting command window read to partial cache");
                        ws.send(
                          JSON.stringify({
                            ...frame,
                            payload: { ...payload, cacheStatus: { ...PARTIAL_CACHE } },
                          }),
                        );
                        return;
                      }
                      // Hold the refresh's window read open; the test releases it later.
                      held.push({ id: String(frame.id), frame, params: meta.params });
                      note(`HELD refresh window read id=${String(frame.id).slice(0, 8)}`);
                      trace.push({
                        atMs: elapsed(),
                        dir: "gw>page",
                        kind: "res-held",
                        method: meta.method,
                        id: frame.id,
                      });
                      releaseHeld = (payload) => {
                        released = true;
                        releasedAtMs = elapsed();
                        note("releasing held refresh window read");
                        ws.send(JSON.stringify({ ...frame, payload }));
                      };
                      return;
                    }
                    if (meta.method === "chat.history") {
                      const payload = asRecord(frame.payload);
                      const list = Array.isArray(payload.messages) ? payload.messages : [];
                      note(`chat.history res count=${list.length}`);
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

            // 1. Submit /usage cost against the non-fresh (socket-double) cache.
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

            // The command's own window read was agent-scoped.
            expect(windowReads[0]?.role).toBe("command");
            expect(windowReads[0]?.agentId).toBe("main");
            expect(windowReads[0]?.projection).toBe("overview");

            // 2. The background refresh re-reads with the resolved agent (the scoping fix)
            // and its window response is held open.
            await expect.poll(() => held.length, { timeout: 60_000, interval: 500 }).toBe(1);
            expect(windowReads[1]?.role).toBe("refresh");
            expect(windowReads[1]?.agentId).toBe("main");
            expect(windowReads[1]?.projection).toBe("overview");
            note("refresh window read captured and held; agentId present");

            // 3. A same-thread message is delivered while the refresh read is still held.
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

            // 4. The send triggers a same-thread history reload; the partial card survives it.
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
            cardSnapshots.push({
              atMs: elapsed(),
              phase: "after-send-history-reload",
              facts: cardSnapshotFacts(afterReloadText),
            });
            note("card survived same-thread history reload after send");

            // 5. Release the held response: fresh cache + the requested agent's totals.
            const todayKey = new Date().toISOString().slice(0, 10);
            const heldParams = held[0]?.params ?? {};
            const cost = heldParams.agentId === "main" ? AGENT_COST : ALL_AGENTS_COST;
            const heldPayload = asRecord(held[0]?.frame.payload);
            releaseHeld?.({
              ...heldPayload,
              cacheStatus: { ...FRESH_CACHE },
              totals: { totalTokens: AGENT_TOKENS, totalCost: cost, missingCostEntries: 0 },
              aggregates: {
                ...asRecord(heldPayload.aggregates),
                costDaily: [
                  {
                    date: todayKey,
                    totalTokens: AGENT_TOKENS,
                    totalCost: cost,
                    missingCostEntries: 0,
                  },
                ],
              },
            });

            // 6. The one card updates in place: warning gone, agent-scoped totals shown.
            await expect
              .poll(
                async () => {
                  const text = await paneText();
                  return (
                    !text.includes("Usage totals may be incomplete") &&
                    text.includes(`Last 30 days: $${cost.toFixed(2)}`)
                  );
                },
                { timeout: 30_000, interval: 250 },
              )
              .toBe(true);
            const finalText = await paneText();
            expect(finalText.match(/Last 30 days:/g)?.length ?? 0).toBe(1);
            expect(finalText.includes(`$${ALL_AGENTS_COST.toFixed(2)}`)).toBe(false);
            expect(finalText.includes(SAME_THREAD_MESSAGE)).toBe(true);
            cardSnapshots.push({
              atMs: elapsed(),
              phase: "converged-in-place",
              facts: cardSnapshotFacts(finalText),
            });
            note(`card converged in place with agent-scoped cost $${cost.toFixed(2)}`);
            trace.push({
              atMs: elapsed(),
              phase: "card-converged",
              releasedAtMs,
              agentScopedCost: cost,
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
                agentScopedCost: AGENT_COST,
                allAgentsCost: ALL_AGENTS_COST,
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
            // Attempt a late release; it must not apply (socket gone / refresh cancelled on connection change).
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
                async () => {
                  const text = await paneText();
                  return (
                    text.includes("Usage totals may be incomplete") ||
                    text.includes(`Last 30 days: $${AGENT_COST.toFixed(2)}`)
                  );
                },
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
              `back on thread A: card note=${noteOnA} fresh=${freshOnA} (either acceptable), retryQueuedItems=${retryOnA}`,
            );
            expect(noteOnA || freshOnA).toBe(true);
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
});
