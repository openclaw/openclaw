import { expect, it } from "vitest";
import { buildWidgetDocument } from "../../../src/canvas/wrap.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import { createRequireRecord } from "../../../test/helpers/record.js";
import { createBoardWidget } from "../lib/board/widget.test-support.ts";
import { isChatHistoryState } from "../lib/protocol-validators.generated/history-state.js";
import { selectChatLayoutAction } from "../test-helpers/chat-layout-menu.ts";
import {
  controlUiSessionUrl,
  defaultControlUiFeatureMethods,
  installMockGateway,
  navigateToControlUiSession,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { agentRoster } from "./agent-roster.test-support.ts";
import { useCanvasSandboxFixture } from "./canvas-sandbox.test-support.ts";
import { board as createBoardSnapshot } from "./chat-layout-fixtures.test-support.ts";
import {
  createControlUiE2eSuite,
  holdModuleResponse,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Dashboard deep-link first paint" });
const sessionKey = "agent:main:dashboard:12345678-90ab-4def-8234-567890abcdef";
const title = "Mission control";
const otherSessionKey = sessionKey.replace("agent:main:", "agent:other:");

suite.define(() => {
  const sandbox = useCanvasSandboxFixture();
  it.each(["mission-control-1234567890ab4def8234567890abcdef", "mission-control"])(
    "restores /dashboard/main/%s layout and admits content after current reads",
    async (reference) => {
      const delayTranscriptValidation =
        reference === "mission-control-1234567890ab4def8234567890abcdef";
      await suite.withPage(
        {
          viewport: { width: 1440, height: 900 },
          serviceWorkers: "block",
          permissions: ["local-network-access"],
        },
        async ({ page }) => {
          const documentRequested = createDeferred();
          const documentRelease = createDeferred();
          const configRelease = createDeferred();
          let reloading = false;
          let boardDocumentRequests = 0;
          let widgetHtml = buildWidgetDocument(title, "<h1>All systems ready</h1>");
          await page.route("**/__openclaw__/board/**", async (route) => {
            if (reloading) {
              boardDocumentRequests += 1;
              documentRequested.resolve();
              await documentRelease.promise;
            }
            await route.fulfill({ status: 200, contentType: "text/html", body: widgetHtml });
          });
          const row = {
            ...createControlUiSessionRow(sessionKey, title, 1),
            boardFace: "dashboard",
          };
          const board = createBoardSnapshot(sessionKey, [
            createBoardWidget({
              name: "mission",
              title,
              sizeW: 12,
              sizeH: 8,
              frameUrl: `${new URL(suite.server.baseUrl).origin}/__openclaw__/board/${encodeURIComponent(sessionKey)}/mission/index.html?bt=synthetic-ticket`,
              viewTicket: "synthetic-ticket",
              viewTicketTtlMs: 1_200_000,
              viewGeneration: "0123456789abcdef0123456789abcdef",
              sandboxUrl: sandbox(widgetHtml).sandboxUrl,
              sandboxPort: sandbox(widgetHtml).sandboxPort,
            }),
          ]);
          const currentBriefing = "Updated mission briefing.";
          const neighbors = ["atlas", "landing", "orbit"].map((key) =>
            createControlUiSessionRow(`agent:main:${key}`, key, 1),
          );
          const gateway = await installMockGateway(page, {
            sessionKey,
            subscriptionInitialHistory: false,
            authMethod: "trusted-proxy",
            authMode: "trusted-proxy",
            presenceUsers: [{ id: "fixture-operator", self: true, name: "Fixture operator" }],
            heldMethods: ["connect", "board.get"],
            featureMethods: [...defaultControlUiFeatureMethods, "board.get"],
            sessions: [row, ...neighbors, { ...row, key: otherSessionKey, label: "Other mission" }],
            historyMessages: [{ role: "assistant", content: "Synthetic mission briefing." }],
            methodResponses: {
              ...(delayTranscriptValidation
                ? {
                    "chat.startup": {
                      sessionId: row.sessionId,
                      sessionInfo: { key: sessionKey, sessionId: row.sessionId, kind: "direct" },
                      messages: [{ role: "assistant", content: "Synthetic mission briefing." }],
                      stateRevision: {
                        sessionInfo: "mission-session-v1",
                        commands: "mission-commands-v1",
                      },
                      metadata: { commands: [], models: [] },
                    },
                  }
                : {}),
              "sessions.resolve": {
                cases: [
                  {
                    match: {
                      reference: { key: "agent:main:mission-control", slug: "mission-control" },
                      agentId: "main",
                    },
                    response: {
                      ok: true,
                      key: sessionKey,
                      agentId: "main",
                      boardFace: "dashboard",
                      displayName: title,
                    },
                  },
                ],
              },
              "agents.list": agentRoster({ main: "Main", other: "Other" }, "main", "per-sender"),
              "board.get": board,
            },
          });
          await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey, "dashboard"));
          await gateway.waitForRequest("connect");
          await gateway.resolveDeferred("connect");
          await page.getByText("Synthetic mission briefing.", { exact: true }).waitFor();
          await page.locator(".chat-pane__session-title-text", { hasText: title }).waitFor();
          await gateway.waitForRequest("board.get");
          await page.locator("[data-panel-skeleton=board] .skeleton").first().waitFor();
          await gateway.resolveDeferred("board.get");
          await page
            .frameLocator(".board-widget__frame")
            .frameLocator("iframe")
            .getByText("All systems ready")
            .waitFor();
          await selectChatLayoutAction(page, /^Swap /);
          await expect
            .poll(() =>
              page
                .locator("openclaw-board-view")
                .evaluate((view) => view.closest("[data-region]")?.getAttribute("data-region")),
            )
            .toBe("main");
          const readSnapshots = () =>
            page.evaluate(async () => {
              const boot = Object.keys(localStorage).some((key) =>
                key.startsWith("openclaw.control.bootRecord.v1:"),
              );
              if (
                !(await indexedDB.databases()).some((db) => db.name === "openclaw-chat-snapshots")
              ) {
                return { boot, sidebar: false, snapshots: [] };
              }
              return new Promise<{ boot: boolean; sidebar: boolean; snapshots: unknown[] }>(
                (resolve, reject) => {
                  const open = indexedDB.open("openclaw-chat-snapshots");
                  open.addEventListener("error", () =>
                    reject(open.error ?? new Error("Boot snapshot open failed")),
                  );
                  open.addEventListener("success", () => {
                    const db = open.result;
                    const transaction = db.transaction(
                      ["sidebarSnapshots", "snapshots"],
                      "readonly",
                    );
                    const sidebar = transaction.objectStore("sidebarSnapshots").count();
                    const snapshots: IDBRequest<unknown[]> = transaction
                      .objectStore("snapshots")
                      .getAll();
                    transaction.addEventListener("complete", () => {
                      db.close();
                      resolve({ boot, sidebar: sidebar.result > 0, snapshots: snapshots.result });
                    });
                  });
                },
              );
            });
          const waitForSnapshot = (revision: number) =>
            expect.poll(readSnapshots).toEqual({
              boot: true,
              sidebar: true,
              snapshots: expect.arrayContaining([
                expect.objectContaining({
                  sessionKey: expect.stringMatching(new RegExp(`\u0000${sessionKey}$`)),
                  snapshot: expect.objectContaining({
                    messages: expect.arrayContaining([
                      expect.objectContaining({
                        role: "assistant",
                        content: revision === 1 ? "Synthetic mission briefing." : currentBriefing,
                      }),
                    ]),
                    board: expect.objectContaining({
                      snapshot: expect.objectContaining({ revision }),
                    }),
                    ...(delayTranscriptValidation ? { historyState: expect.any(Object) } : {}),
                  }),
                }),
              ]),
            });
          await waitForSnapshot(1);
          if (delayTranscriptValidation) {
            const record = createRequireRecord("record", "expected-object-value");
            const saved = (await readSnapshots()).snapshots
              .map(record)
              .find(
                (value) =>
                  typeof value.sessionKey === "string" &&
                  value.sessionKey.endsWith(`\u0000${sessionKey}`),
              );
            expect(isChatHistoryState(record(saved?.snapshot).historyState)).toBe(true);
          }
          await page.addInitScript(() => {
            let graceTime = 0;
            const settleGrace = () => {
              for (const animation of document.getAnimations()) {
                const effect = animation.effect;
                if (
                  effect instanceof KeyframeEffect &&
                  effect.target instanceof Element &&
                  effect.target.closest("openclaw-panel-loading-skeleton") &&
                  effect.getKeyframes().some((frame) => frame.visibility !== undefined)
                ) {
                  animation.pause();
                  animation.currentTime = graceTime;
                }
              }
            };
            new MutationObserver(settleGrace).observe(document, { childList: true, subtree: true });
            Reflect.set(window, "setPanelGraceTime", (value: number) => {
              graceTime = value;
              settleGrace();
            });
            const frames: Array<{
              title: string;
              cached: boolean;
              empty: boolean;
              board: boolean;
              shimmers: number;
              boardRegion: string | null;
              transcript: boolean;
              transcriptRegion: string | null;
            }> = [];
            Reflect.set(window, "dashboardPaints", frames);
            const observe = () => {
              settleGrace();
              const pane = document.querySelector(".chat-pane-cache__pane--visible");
              const heading = pane?.querySelector(".chat-pane__session-title-text");
              if (heading) {
                const boardSkeleton = pane?.querySelector("[data-panel-skeleton=board]");
                const bounds = boardSkeleton?.getBoundingClientRect();
                const transcript = pane?.querySelector(".chat-thread");
                frames.push({
                  title: heading.textContent?.trim() ?? "",
                  cached: Boolean(pane?.querySelector('[data-cached-session="true"]')),
                  empty: Boolean(pane?.querySelector(".agent-chat__empty")),
                  board: Boolean(bounds && bounds.width > 0 && bounds.height > 0),
                  shimmers: [
                    ...pane!.querySelectorAll("openclaw-panel-loading-skeleton .skeleton"),
                  ].filter((node) => {
                    const box = node.getBoundingClientRect();
                    return (
                      node.checkVisibility({ visibilityProperty: true, checkOpacity: true }) &&
                      box.bottom > 0 &&
                      box.top < innerHeight &&
                      box.width > 0
                    );
                  }).length,
                  boardRegion:
                    boardSkeleton?.closest("[data-region]")?.getAttribute("data-region") ?? null,
                  transcript:
                    transcript?.textContent?.includes("Synthetic mission briefing.") ?? false,
                  transcriptRegion:
                    transcript?.closest("[data-region]")?.getAttribute("data-region") ?? null,
                });
              }
              if (frames.length < 120) {
                nextPaint = requestAnimationFrame(observe);
              }
            };
            let nextPaint = requestAnimationFrame(observe);
            Reflect.set(window, "resumeDashboardPaints", () => {
              cancelAnimationFrame(nextPaint);
              frames.length = 0;
              nextPaint = requestAnimationFrame(observe);
            });
          });
          await page.route("**/control-ui-config.json", async (route) => {
            await configRelease.promise;
            await route.fallback();
          });
          const historyValidator = delayTranscriptValidation
            ? await holdModuleResponse(page, /\/assets\/history-state-[^/]+\.js(?:\?.*)?$/u)
            : undefined;
          const boardRenderer = delayTranscriptValidation
            ? await holdModuleResponse(page, /\/assets\/board-view-[^/]+\.js(?:\?.*)?$/u)
            : undefined;
          await gateway.setOnline(false);
          reloading = true;
          try {
            await page.goto(`${suite.server.baseUrl}dashboard/main/${reference}`, {
              waitUntil: "domcontentloaded",
            });
            const saved = page.getByText("Synthetic mission briefing.", { exact: true });
            const skeleton = page.locator("[data-panel-skeleton=board]");
            const frame = page.locator(".board-widget__frame");
            await page.locator(".lazy-view-state--route .loading-skeleton").first().waitFor();
            expect(await saved.count()).toBe(0);
            expect(await page.title()).not.toContain(title);
            expect(await frame.count()).toBe(0);
            expect(boardDocumentRequests).toBe(0);
            expect(await gateway.getRequests("board.get")).toHaveLength(0);
            expect(await gateway.getRequests("connect")).toHaveLength(0);
            if (historyValidator) {
              expect(historyValidator.requests()).toBe(0);
              historyValidator.release();
            }
            await gateway.setMethodResponse("chat.startup", {
              cases: [
                {
                  match: { sessionKey },
                  response: {
                    sessionId: row.sessionId,
                    sessionInfo: row,
                    messages: [{ role: "assistant", content: currentBriefing }],
                  },
                },
              ],
            });
            await gateway.deferNext("chat.startup");
            await gateway.setOnline(true);
            await gateway.waitForRequest("connect");
            expect(await saved.count()).toBe(0);
            await gateway.resolveDeferred("connect");
            await gateway.waitForRequest("chat.startup");
            await gateway.waitForRequest("board.get");
            await skeleton.waitFor();
            await page.locator(".chat-pane__session-title-text", { hasText: title }).waitFor();
            await page.waitForFunction(
              (name) => Reflect.get(window, "dashboardPaints").at(-1)?.title === name,
              title,
            );
            expect(await saved.count()).toBe(0);
            const layout = {
              empty: false,
              board: true,
              boardRegion: "main",
              transcriptRegion: "side",
            };
            const frames = await page.evaluate(() => Reflect.get(window, "dashboardPaints"));
            expect(frames.length).toBeGreaterThan(0);
            for (const paint of frames) {
              expect(paint).toMatchObject({ ...layout, cached: false, transcript: false });
              expect(["New session", title]).toContain(paint.title);
            }
            await gateway.resolveDeferred("chat.startup");
            await page
              .locator(".chat-thread-inner")
              .getByText(currentBriefing, { exact: true })
              .waitFor();
            expect(await saved.count()).toBe(0);
            expect(await page.locator("[data-panel-skeleton=chat]").count()).toBe(0);
            if (boardRenderer) {
              await boardRenderer.request;
              expect(await page.locator(".board-widget__frame").count()).toBe(0);
              boardRenderer.release();
            }
            expect(await frame.count()).toBe(0);
            await gateway.resolveDeferred("board.get");
            await frame.waitFor({ state: "attached" });
            const warmFrame = await frame.elementHandle();
            await expect.poll(() => boardDocumentRequests).toBe(1);
            await documentRequested.promise;
            expect(await gateway.getRequests("board.get")).toHaveLength(1);
            expect(await skeleton.count()).toBe(1);
            expect(
              await skeleton
                .locator(".board-grid")
                .evaluate((grid) => getComputedStyle(grid).gridAutoRows),
            ).toBe("56px");
            documentRelease.resolve();
            await page
              .frameLocator(".board-widget__frame")
              .frameLocator("iframe")
              .getByText("All systems ready")
              .waitFor();
            await skeleton.waitFor({ state: "detached" });
            await expect
              .poll(() => page.locator("openclaw-panel-loading-skeleton .skeleton:visible").count())
              .toBe(0);
            const reconnectAfter = await gateway.deferNext("connect");
            const boardAfter = await gateway.deferNext("board.get");
            await gateway.setOnline(false);
            await page.locator(".chat-pane__connection-state").waitFor({ state: "visible" });
            await gateway.setOnline(true);
            await gateway.waitForRequest("connect", { after: reconnectAfter });
            await gateway.resolveDeferred("connect");
            await gateway.waitForRequest("board.get", { after: boardAfter });
            await gateway.resolveDeferred("board.get");
            await page.locator(".chat-pane__connection-state").waitFor({ state: "hidden" });
            await page.evaluate(
              () =>
                new Promise<void>((resolve) => {
                  requestAnimationFrame(() => resolve());
                }),
            );
            expect(
              await frame.evaluate((current, expected) => current === expected, warmFrame),
            ).toBe(true);
            expect(boardDocumentRequests).toBe(1);

            configRelease.resolve();
            for (const neighbor of neighbors) {
              await navigateToControlUiSession(page, neighbor.key);
            }
            const sidebar = page.locator(
              `aside.sidebar [data-session-key="${sessionKey}"] a.sidebar-recent-session__link`,
            );
            const match = { sessionKey };
            const beforeReturn = await gateway.deferNext("board.get", match);
            await page.evaluate(() => Reflect.get(window, "resumeDashboardPaints")());
            await sidebar.click();
            await gateway.waitForRequest("board.get", { after: beforeReturn, match });
            const cached = page.locator(
              '.chat-pane-cache__pane--visible [data-cached-session="true"]',
            );
            const returningBoard = cached.locator("[data-panel-skeleton=board]");
            await returningBoard.waitFor();
            await cached
              .locator(".chat-thread-inner")
              .getByText(currentBriefing, { exact: true })
              .waitFor();
            await page.evaluate(() => Reflect.get(window, "setPanelGraceTime")(199));
            expect(await returningBoard.locator(".skeleton").first().isVisible()).toBe(false);
            const returning = await page.evaluate(() =>
              Reflect.get(window, "dashboardPaints").filter(
                (paint: { cached: boolean }) => paint.cached,
              ),
            );
            expect(returning.length).toBeGreaterThan(0);
            for (const paint of returning) {
              expect(paint).toMatchObject({ ...layout, title, shimmers: 0 });
            }
            if (!delayTranscriptValidation) {
              await page.evaluate(() => Reflect.get(window, "setPanelGraceTime")(200));
              expect(await returningBoard.locator(".skeleton").first().isVisible()).toBe(true);
            }
            await gateway.resolveDeferred("board.get", board, { match });
            await page
              .frameLocator(".board-widget__frame")
              .frameLocator("iframe")
              .getByText("All systems ready")
              .waitFor();
            await returningBoard.waitFor({ state: "detached" });
            if (delayTranscriptValidation) {
              expect(
                await page.evaluate(() =>
                  Reflect.get(window, "dashboardPaints").every(
                    (paint: { cached: boolean; shimmers: number }) =>
                      !paint.cached || paint.shimmers === 0,
                  ),
                ),
              ).toBe(true);
            }
            if (reference === "mission-control") {
              const pendingBoard = {
                ...board,
                revision: 2,
                widgets: [{ ...board.widgets[0]!, revision: 2, grantState: "pending" }],
              };
              const beforePending = await gateway.deferNext("board.get", match);
              await gateway.emitGatewayEvent("board.changed", { sessionKey });
              await gateway.waitForRequest("board.get", { after: beforePending, match });
              await gateway.resolveDeferred("board.get", pendingBoard, { match });
              await page.locator('[data-test-id="board-pending"]').waitFor();
              await waitForSnapshot(2);
              const beforePendingReload = boardDocumentRequests;
              await page.reload({ waitUntil: "domcontentloaded" });
              await gateway.waitForRequest("connect");
              expect(await page.locator('[data-test-id="board-pending"]').count()).toBe(0);
              expect(await gateway.getRequests("board.get")).toHaveLength(0);
              await gateway.resolveDeferred("connect");
              await gateway.waitForRequest("board.get");
              await gateway.resolveDeferred("board.get", pendingBoard, { match });
              await page.locator('[data-test-id="board-pending"]').waitFor();
              expect(await frame.count()).toBe(0);
              expect(boardDocumentRequests).toBe(beforePendingReload);
              expect(await gateway.getRequests("board.get")).toHaveLength(1);

              await page.goto(
                controlUiSessionUrl(suite.server.baseUrl, otherSessionKey, "dashboard"),
                {
                  waitUntil: "domcontentloaded",
                },
              );
              await gateway.waitForRequest("connect");
              await gateway.resolveDeferred("connect");
              await page.locator("[data-panel-skeleton=board]").waitFor();
              expect(await page.locator('[data-test-id="board-pending"]').count()).toBe(0);
              expect(await frame.count()).toBe(0);
              expect(boardDocumentRequests).toBe(beforePendingReload);
            } else {
              const changedBoard = {
                ...board,
                revision: 2,
                widgets: [{ ...board.widgets[0]!, revision: 2 }],
              };
              widgetHtml = buildWidgetDocument(title, "<h1>Updated mission ready</h1>");
              const beforeChanged = await gateway.deferNext("board.get", match);
              await gateway.emitGatewayEvent("board.changed", { sessionKey });
              await gateway.waitForRequest("board.get", { after: beforeChanged, match });
              await gateway.resolveDeferred("board.get", changedBoard, { match });
              await page
                .frameLocator(".board-widget__frame")
                .frameLocator("iframe")
                .getByText("Updated mission ready")
                .waitFor();

              const beforeRemoved = await gateway.deferNext("board.get", match);
              await gateway.emitGatewayEvent("board.changed", { sessionKey });
              await gateway.waitForRequest("board.get", { after: beforeRemoved, match });
              await gateway.resolveDeferred(
                "board.get",
                { ...board, revision: 3, widgets: [] },
                { match },
              );
              await frame.waitFor({ state: "detached" });

              const beforeRestored = await gateway.deferNext("board.get", match);
              await gateway.emitGatewayEvent("board.changed", { sessionKey });
              await gateway.waitForRequest("board.get", { after: beforeRestored, match });
              await gateway.resolveDeferred("board.get", changedBoard, { match });
              await page
                .frameLocator(".board-widget__frame")
                .frameLocator("iframe")
                .getByText("Updated mission ready")
                .waitFor();
              const reconnectFrame = await frame.elementHandle();
              const beforeReconnect = await gateway.deferNext("connect");
              const beforeRevalidate = await gateway.deferNext("board.get", match);
              await gateway.setOnline(false);
              await gateway.setOnline(true);
              await gateway.waitForRequest("connect", { after: beforeReconnect });
              expect(
                await frame.evaluate((current, expected) => current === expected, reconnectFrame),
              ).toBe(true);
              await gateway.resolveDeferred("connect");
              await gateway.waitForRequest("board.get", { after: beforeRevalidate, match });
              await gateway.rejectDeferred(
                "board.get",
                {
                  code: "FORBIDDEN",
                  message: "Dashboard access removed",
                },
                { match },
              );
              await frame.waitFor({ state: "detached" });
            }
          } finally {
            historyValidator?.release();
            boardRenderer?.release();
            documentRelease.resolve();
            configRelease.resolve();
          }
        },
      );
    },
  );
});
