import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { setRuntimeConfigSnapshot } from "../../../src/config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../../src/config/types.openclaw.js";
import type { GatewayServer } from "../../../src/gateway/server-public.ts";
import { resetLogger, setLoggerOverride } from "../../../src/logging/logger.ts";
import type { SessionsUsageResult } from "../../../src/shared/usage-types.ts";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../../src/test-utils/openclaw-test-state.ts";
import { getFreePort } from "../../../src/test-utils/ports.ts";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import {
  controlUiE2eWaitTimeoutMs,
  waitForControlUiGatewayReady,
} from "../test-helpers/control-ui-e2e-readiness.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { deviceGatewayEnv } from "./device-gateway-env.test-support.ts";

let fixture: OpenClawTestState | undefined;
let gateway: Promise<GatewayServer> | undefined;
let port: number;
const suite = createControlUiE2eSuite({
  name: "Control UI usage sessions owner attribution",
  startServerBeforeBrowser: true,
  unavailableMessage: (executablePath) =>
    `Playwright Chromium is not available at ${executablePath}`,
  resources: {
    retainedState: () => fixture?.root,
    close: async () => {
      await (await gateway)?.close({ reason: "usage detail instance e2e cleanup" });
    },
    release: async () => {
      await fixture?.cleanup();
      resetLogger();
    },
    run: async (signal) => {
      port = await getFreePort();
      signal.throwIfAborted();
      const state = await createOpenClawTestState({
        label: "usage-detail-instance",
        env: { ...deviceGatewayEnv },
      });
      fixture = state;
      setLoggerOverride({
        file: state.path("gateway.log"),
        level: "silent",
        consoleLevel: "silent",
      });
      signal.throwIfAborted();
      await state.writeConfig({
        agents: {
          ownership: "explicit",
          defaults: { workspace: state.workspaceDir },
          entries: { main: {}, opus: {} },
        },
        gateway: {
          mode: "local",
          port,
          bind: "loopback",
          auth: { mode: "none" },
          controlUi: { enabled: false },
        },
        plugins: { enabled: false },
      });
      const { startGatewayServer } = await import("../../../src/gateway/server.js");
      const { ensureGatewayOwnerProfile } = await import("../../../src/state/user-profiles.js");
      ensureGatewayOwnerProfile("Usage Proof", { env: state.env });
      signal.throwIfAborted();
      gateway = startGatewayServer(port, {
        auth: { mode: "none" },
        bind: "loopback",
        controlUiEnabled: false,
        sidecarStartup: "defer",
      });
      await gateway;
      signal.throwIfAborted();
    },
  },
});

const captureUiProof = process.env.OPENCLAW_CAPTURE_UI_PROOF === "1";
const viewport = { height: 900, width: 1_440 };

const PROOF_SESSION_ID = "tg-dm-owner-attribution-proof";
const PROOF_STORE_KEY = "agent:main:telegram:dm";

async function capture(page: Page, name: string, proofSuite = suite) {
  if (!captureUiProof) {
    return;
  }
  expect(await page.locator(".community-invite-card").count()).toBe(0);
  await page.screenshot({
    animations: "disabled",
    fullPage: true,
    path: path.join(proofSuite.artifactDir, name),
  });
}

async function dragTimelineRange(page: Page, fraction: number) {
  const panel = page.locator(".session-detail-panel");
  const handle = panel.locator(".chart-handle-right");
  await handle.scrollIntoViewIfNeeded();
  const handleBox = await handle.boundingBox();
  const chartBox = await panel.locator(".timeseries-svg").boundingBox();
  if (!handleBox || !chartBox) {
    throw new Error("Timeline drag handles did not render");
  }
  const y = handleBox.y + handleBox.height / 2;
  const x = chartBox.x + (chartBox.width * (30 + 366 * fraction)) / 400;
  await page.mouse.move(handleBox.x + handleBox.width / 2, y);
  await page.mouse.down();
  const move = () => page.mouse.move(x, y, { steps: 8 });
  await move();
  return move;
}

async function requestGateway<T>(
  page: Page,
  methodName: string,
  requestParams: Record<string, unknown>,
) {
  return await evaluateControlUiContext(
    page,
    async (context, { method, params }) => {
      const client = context.gateway.snapshot.client;
      if (!client) {
        throw new Error("Usage proof has no connected Gateway client");
      }
      return await client.request<T>(method, params);
    },
    { method: methodName, params: requestParams },
  );
}

const ownerScenarios = [
  {
    resetCurrentSession: false,
    sessionId: PROOF_SESSION_ID,
    storeKey: PROOF_STORE_KEY,
    label:
      "Telegram DM: reconcile the platform invoices and share the itemized infrastructure costs with the delivery team",
  },
  {
    resetCurrentSession: true,
    sessionId: `${PROOF_SESSION_ID}-reset`,
    storeKey: `${PROOF_STORE_KEY}-reset`,
    label:
      "Telegram DM: review the delivery budget after restarting the session and confirm the infrastructure allocations",
  },
] as const;

let ownerFixture: OpenClawTestState | undefined;
let ownerGateway: Promise<GatewayServer> | undefined;
let ownerPort: number;
const ownerSuite = createControlUiE2eSuite({
  name: "Control UI usage sessions owner attribution",
  startServerBeforeBrowser: true,
  unavailableMessage: (executablePath) =>
    `Playwright Chromium is not available at ${executablePath}`,
  resources: {
    retainedState: () => ownerFixture?.root,
    close: async () => {
      const server = await ownerGateway;
      await server?.close({ reason: "usage sessions owner attribution e2e cleanup" });
    },
    release: async () => {
      await ownerFixture?.cleanup();
      resetLogger();
    },
    run: async (signal) => {
      ownerPort = await getFreePort();
      signal.throwIfAborted();
      const state = await createOpenClawTestState({
        label: "usage-sessions-owner-attribution",
        env: { ...deviceGatewayEnv },
      });
      ownerFixture = state;
      setLoggerOverride({
        file: state.path("gateway.log"),
        level: "silent",
        consoleLevel: "silent",
      });
      signal.throwIfAborted();

      const { startGatewayServer } = await import("../../../src/gateway/server.js");
      signal.throwIfAborted();
      const { persistSessionTranscriptTurn, upsertSessionEntryCore } =
        await import("../../../src/config/sessions/session-accessor.js");

      signal.throwIfAborted();
      const config: OpenClawConfig = {
        agents: {
          ownership: "explicit",
          defaults: { workspace: state.workspaceDir },
          entries: {
            main: { name: "Molty", workspace: state.workspaceDir },
            opus: { name: "Molty", workspace: state.workspaceDir },
          },
        },
        gateway: {
          mode: "local",
          port: ownerPort,
          bind: "loopback",
          auth: { mode: "none" },
          controlUi: { enabled: false },
        },
        plugins: { enabled: false },
        session: {
          store: path.join(state.stateDir, "agents", "{agentId}", "sessions", "sessions.json"),
        },
      };
      await state.writeConfig(config);
      setRuntimeConfigSnapshot(config);
      const { ensureGatewayOwnerProfile } = await import("../../../src/state/user-profiles.js");
      ensureGatewayOwnerProfile("Usage Proof", { env: state.env });

      for (const scenario of ownerScenarios) {
        for (const agentId of ["main", "opus"]) {
          signal.throwIfAborted();
          const scope = {
            agentId,
            sessionId: scenario.sessionId,
            sessionKey: agentId === "main" ? scenario.storeKey : `agent:opus:${scenario.sessionId}`,
            storePath: path.join(state.sessionsDir(agentId), "sessions.json"),
          };
          const now = Date.now();
          if (agentId === "main") {
            await upsertSessionEntryCore(scope, {
              sessionId: scenario.sessionId,
              label: scenario.label,
              updatedAt: now,
            });
          }
          signal.throwIfAborted();
          await persistSessionTranscriptTurn(scope, {
            cwd: state.workspaceDir,
            updateMode: "none",
            messages: [
              { message: { role: "user", content: `${agentId} turn`, timestamp: now }, now },
            ],
          });
        }

        signal.throwIfAborted();
        if (scenario.resetCurrentSession) {
          await upsertSessionEntryCore(
            {
              agentId: "main",
              sessionKey: scenario.storeKey,
              storePath: path.join(state.sessionsDir("main"), "sessions.json"),
            },
            {
              sessionId: "empty-current-session",
              label: scenario.label,
              updatedAt: Date.now(),
            },
          );
        }

        signal.throwIfAborted();
      }

      ownerGateway = startGatewayServer(ownerPort, {
        auth: { mode: "none" },
        bind: "loopback",
        controlUiEnabled: false,
        sidecarStartup: "defer",
      });
      await ownerGateway;
      signal.throwIfAborted();
    },
  },
});

ownerSuite.define(() => {
  it.for([false, true])(
    "keeps same-id owners separate with an empty current session: %s",
    async (resetCurrentSession) => {
      const scenario = resetCurrentSession ? ownerScenarios[1] : ownerScenarios[0];
      await ownerSuite.withPage(
        { locale: "en-US", serviceWorkers: "block", viewport: { ...viewport, width: 820 } },
        async ({ page }) => {
          const pageErrors: string[] = [];
          page.on("pageerror", (error) => pageErrors.push(String(error)));

          const gatewayUrl = new URL(`ws://127.0.0.1:${ownerPort}`).href;
          const nameLookups: string[] = [];
          page.on("websocket", (socket) => {
            if (socket.url() !== gatewayUrl) {
              return;
            }
            socket.on("framesent", ({ payload }) => {
              const frame: {
                type: string;
                method: string;
                params?: { key?: string; sessionId?: string; search?: string; label?: string };
              } = JSON.parse(payload.toString());
              const params = frame.params;
              if (
                frame.type === "req" &&
                [
                  "sessions.describe",
                  "sessions.get",
                  "sessions.resolve",
                  "sessions.list",
                  "sessions.usage",
                ].includes(frame.method) &&
                (params?.key === scenario.storeKey ||
                  params?.sessionId === scenario.sessionId ||
                  params?.search === scenario.storeKey ||
                  params?.label === scenario.label)
              ) {
                nameLookups.push(frame.method);
              }
            });
          });

          const url = new URL("settings/general", ownerSuite.server.baseUrl);
          url.searchParams.set("gatewayUrl", gatewayUrl);
          await page.goto(url.toString());
          const confirmation = page.locator("openclaw-gateway-url-confirmation");
          await confirmation.waitFor();
          await confirmation
            .getByRole("button", { name: `Switch to 127.0.0.1:${ownerPort}`, exact: true })
            .click();
          await waitForControlUiGatewayReady(page, controlUiE2eWaitTimeoutMs);
          await page.goto(new URL("usage", ownerSuite.server.baseUrl).toString());
          await waitForControlUiGatewayReady(page, controlUiE2eWaitTimeoutMs);
          const agentScope = page.locator(".agent-scope-control openclaw-agent-select");
          await agentScope.locator(".agent-select__trigger").click();
          await agentScope
            .locator(".agent-select__option[data-agent-option]")
            .filter({ hasText: "All agents" })
            .click();
          const otherRow = page.locator(".session-bar-row").filter({
            has: page.getByRole("button", {
              name: `agent:opus:${scenario.sessionId}`,
              exact: true,
            }),
          });
          await otherRow.waitFor();
          await expect.poll(() => otherRow.count()).toBe(1);
          await otherRow.scrollIntoViewIfNeeded();
          await capture(page, "01-other-owner.png", ownerSuite);

          const namedButton = page.getByRole("button", { name: scenario.label, exact: true });
          const row = page.locator(".session-bar-row").filter({ has: namedButton });
          await row.waitFor();
          await expect.poll(() => row.count()).toBe(1);
          await evaluateControlUiContext(page, async (app) => {
            const read = app.agents.listRead;
            if (!read) {
              throw new Error("Usage page has not requested the agent roster");
            }
            await read;
          });
          await page.mouse.move(0, 0);
          await row.scrollIntoViewIfNeeded();
          const title = namedButton.locator(".session-bar-title");
          expect(await title.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(
            true,
          );
          nameLookups.length = 0;
          await title.hover();
          await page.getByRole("tooltip", { name: scenario.label, exact: true }).waitFor();

          for (const [ownerRow, agentId] of [
            [row, "main"],
            [otherRow, "opus"],
          ] as const) {
            const chip = ownerRow.getByRole("img", {
              name: `Molty (agent:${agentId})`,
              exact: true,
            });
            await chip.waitFor({ state: "attached", timeout: controlUiE2eWaitTimeoutMs });
            await expect.poll(() => chip.getAttribute("data-agent-id")).toBe(agentId);
            await expect.poll(() => ownerRow.locator(".agent-row-chip").count()).toBe(1);
          }
          await expect.poll(() => page.locator(".session-bar-row").count()).toBe(4);

          expect(nameLookups).toEqual([]);
          await capture(page, "02-current-owner.png", ownerSuite);
          expect(pageErrors).toEqual([]);
        },
      );
    },
  );
});

suite.define(() => {
  it.for([1, 2])(
    "clears ranges after session recreation (%s points)",
    async (pointCount, context) => {
      const state = fixture;
      if (!state) {
        throw new Error("Usage detail Gateway fixture is not running");
      }
      const key = `agent:opus:usage-instance-proof-${pointCount}`;
      const originalLabel = `Original usage session ${pointCount}`;
      const replacementLabel = `Replacement usage session ${pointCount}`;
      let activeSessionId: string | undefined;
      const deleteSession = async (page: Page, sessionId: string) => {
        const deleted = await requestGateway<{ deleted: boolean }>(page, "sessions.delete", {
          key,
          agentId: "opus",
          expectedSessionId: sessionId,
          deleteTranscript: true,
        });
        expect(deleted.deleted).toBe(true);
      };
      await suite.runScenario(context, {
        run: async (signal) => {
          const { persistSessionTranscriptTurn } =
            await import("../../../src/config/sessions/session-accessor.js");
          await suite.withPage(
            { locale: "en-US", timezoneId: "UTC", serviceWorkers: "block", viewport },
            async ({ page }) => {
              const gatewayUrl = new URL(`ws://127.0.0.1:${port}`).href;
              const pageErrors: string[] = [];
              let pendingRequests = new Set<string>();
              const overviewRequests = new Map<string, Record<string, unknown>>();
              const observedOverviews: Array<{
                requestId: string;
                params: Record<string, unknown>;
                session?: { key: string; agentId?: string; sessionId?: string; tokens?: number };
              }> = [];
              let connections = 0;
              page.on("pageerror", (error) => pageErrors.push(String(error)));
              page.on("websocket", (socket) => {
                if (socket.url() !== gatewayUrl) {
                  return;
                }
                connections++;
                const pending = new Set<string>();
                pendingRequests = pending;
                socket.on("framesent", ({ payload }) => {
                  const frame: {
                    type: string;
                    id: string;
                    method?: string;
                    params?: Record<string, unknown>;
                  } = JSON.parse(payload.toString());
                  if (frame.type === "req") {
                    pending.add(frame.id);
                  }
                  if (
                    frame.type === "req" &&
                    frame.method === "sessions.usage" &&
                    frame.params &&
                    frame.params.key === undefined
                  ) {
                    overviewRequests.set(frame.id, frame.params);
                  }
                });
                socket.on("framereceived", ({ payload }) => {
                  const frame: {
                    type: string;
                    id: string;
                    ok?: boolean;
                    payload?: SessionsUsageResult;
                  } = JSON.parse(payload.toString());
                  if (frame.type === "res") {
                    pending.delete(frame.id);
                  }
                  const params = overviewRequests.get(frame.id);
                  if (frame.type !== "res" || !frame.ok || !params || !frame.payload) {
                    return;
                  }
                  const session = frame.payload.sessions.find((entry) => entry.key === key);
                  observedOverviews.push({
                    requestId: frame.id,
                    params,
                    ...(session
                      ? {
                          session: {
                            key: session.key,
                            agentId: session.agentId,
                            sessionId: session.sessionId,
                            tokens: session.usage?.totalTokens,
                          },
                        }
                      : {}),
                  });
                });
              });
              const url = new URL("settings/general", suite.server.baseUrl);
              url.searchParams.set("gatewayUrl", gatewayUrl);
              await page.goto(url.toString());
              await page
                .locator("openclaw-gateway-url-confirmation")
                .getByRole("button", { name: `Switch to 127.0.0.1:${port}`, exact: true })
                .click();
              await waitForControlUiGatewayReady(page);

              const date = new Date().toISOString().slice(0, 10);
              const timestamp = Date.parse(`${date}T12:00:00Z`);
              const createSession = async (label: string, tokens: number, timestamps: number[]) => {
                const created = await requestGateway<{
                  ok: boolean;
                  key: string;
                  sessionId: string;
                }>(page, "sessions.create", {
                  key,
                  agentId: "opus",
                  label,
                });
                expect(created.ok).toBe(true);
                expect(created.key).toBe(key);
                expect(created.sessionId).toBeTruthy();
                activeSessionId = created.sessionId;
                signal.throwIfAborted();
                await persistSessionTranscriptTurn(
                  {
                    agentId: "opus",
                    sessionKey: key,
                    sessionId: created.sessionId,
                    env: state.env,
                  },
                  {
                    cwd: state.workspaceDir,
                    updateMode: "none",
                    messages: timestamps.map((turnTimestamp, index) => ({
                      now: turnTimestamp,
                      message: {
                        role: "assistant",
                        content: [{ type: "text", text: `${label} reply ${index + 1}` }],
                        api: "openai-responses",
                        provider: "fixture",
                        model: "usage-proof",
                        stopReason: "stop",
                        timestamp: turnTimestamp,
                        usage: {
                          input: tokens,
                          output: 0,
                          cacheRead: 0,
                          cacheWrite: 0,
                          totalTokens: tokens,
                          cost: {
                            input: 0.01,
                            output: 0,
                            cacheRead: 0,
                            cacheWrite: 0,
                            total: 0.01,
                          },
                        },
                      },
                    })),
                  },
                );
                return created.sessionId;
              };
              const originalId = await createSession(originalLabel, 100, [
                timestamp,
                timestamp + 1_000,
              ]);
              await page.goto(new URL("usage", suite.server.baseUrl).toString());
              await waitForControlUiGatewayReady(page);
              const agentScope = page.locator(".agent-scope-control openclaw-agent-select");
              await agentScope.locator(".agent-select__trigger").click();
              await agentScope.locator('[data-agent-option][value="opus"]').click();
              const selected = page.getByRole("button", {
                name: originalLabel,
                exact: true,
              });
              await selected.click();
              const panel = page.locator(".session-detail-panel");
              const readDetails = async () => ({
                timeline: (await panel.locator(".timeseries-summary").allTextContents()).join("\n"),
                openConversation: await panel
                  .getByRole("link", { name: "Open conversation", exact: true })
                  .count(),
              });
              await expect.poll(readDetails).toEqual({
                timeline: expect.stringContaining("200"),
                openConversation: 1,
              });
              const initialOverview = observedOverviews.findLast(
                (overview) => overview.session?.sessionId === originalId,
              );
              if (!initialOverview) {
                throw new Error("The Usage page did not receive its original session overview");
              }
              const moveOriginalRange = await dragTimelineRange(page, 0.5);
              await panel.locator(".session-detail-indicator").waitFor({ state: "visible" });
              if (pointCount === 1) {
                await page.mouse.up();
              }
              await capture(page, "01-original-instance-details.png");
              const selectedConnections = connections;

              await deleteSession(page, originalId);
              activeSessionId = undefined;
              const replacementId = await createSession(
                replacementLabel,
                300,
                Array.from(
                  { length: pointCount },
                  (_, index) => timestamp + 60_000 + index * 1_000,
                ),
              );
              expect(replacementId).not.toBe(originalId);

              const overviewParams = initialOverview.params;
              await expect
                .poll(async () => {
                  const overview = await requestGateway<SessionsUsageResult>(
                    page,
                    "sessions.usage",
                    overviewParams,
                  );
                  const current = overview.sessions.find((session) => session.key === key);
                  return { sessionId: current?.sessionId, tokens: current?.usage?.totalTokens };
                })
                .toEqual({ sessionId: replacementId, tokens: pointCount * 300 });
              const focusOverviewStart = observedOverviews.length;

              // A wall-clock jump ages any outstanding RPC past the first-reply watchdog.
              await expect.poll(() => [...pendingRequests]).toEqual([]);
              const browserNow = await page.evaluate(() => Date.now());
              await page.clock.setFixedTime(new Date(browserNow + 310_000));
              await requestGateway(page, "health", {});
              await page.bringToFront();
              await page.evaluate(() => window.dispatchEvent(new Event("focus")));
              await expect
                .poll(() => panel.locator(".session-detail-title").textContent())
                .toContain(replacementLabel);
              await expect
                .poll(() => panel.locator(".session-detail-stats").textContent())
                .toContain(String(pointCount * 300));
              const selectedReplacement = page.locator(
                ".session-bar-row.selected .session-bar-selection",
              );
              expect(await selectedReplacement.count()).toBe(1);
              expect(await selectedReplacement.getAttribute("aria-pressed")).toBe("true");
              expect(await selectedReplacement.getAttribute("aria-label")).toBe(replacementLabel);
              await expect
                .poll(() =>
                  observedOverviews
                    .slice(focusOverviewStart)
                    .some((overview) => overview.session?.sessionId === replacementId),
                )
                .toBe(true);
              expect(connections).toBe(selectedConnections);
              if (pointCount === 2) {
                await moveOriginalRange();
                await page.mouse.up();
              }
              try {
                await expect.poll(readDetails).toEqual({
                  timeline: pointCount === 1 ? "" : expect.stringContaining("600"),
                  openConversation: 1,
                });
                expect(await panel.locator(".timeseries-summary__range").count()).toBe(0);
              } finally {
                await page.mouse.up();
                await capture(page, "02-replacement-instance-details.png");
                if (captureUiProof) {
                  await writeFile(
                    path.join(suite.artifactDir, "instance-replacement.json"),
                    JSON.stringify({
                      key,
                      agentId: "opus",
                      originalId,
                      replacementId,
                      pointCount,
                      selection: {
                        pressed: await selectedReplacement.getAttribute("aria-pressed"),
                        label: await selectedReplacement.getAttribute("aria-label"),
                      },
                      initialOverview,
                      focusOverviews: observedOverviews.slice(focusOverviewStart),
                      selectedConnections,
                      connections,
                      ...(await readDetails()),
                    }),
                  );
                }
              }
              if (pointCount === 2) {
                await dragTimelineRange(page, 0.25);
                await page.mouse.up();
                await expect
                  .poll(() =>
                    panel
                      .locator(".session-summary-card .session-summary-value")
                      .first()
                      .textContent(),
                  )
                  .toBe("1");
                await panel.getByRole("button", { name: "Reset", exact: true }).click();
                await expect
                  .poll(() =>
                    panel
                      .locator(".session-summary-card .session-summary-value")
                      .first()
                      .textContent(),
                  )
                  .toBe("2");
              }
              expect(connections).toBe(selectedConnections);
              expect(pageErrors).toEqual([]);
            },
            async ({ page }) => {
              if (activeSessionId) {
                await deleteSession(page, activeSessionId);
              }
            },
          );
        },
      });
    },
  );
});
