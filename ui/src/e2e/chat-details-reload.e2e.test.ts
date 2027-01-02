import { writeFile } from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { waitForLayoutSettled } from "../pages/chat/chat-layout.browser.test-support.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  controlUiSessionUrl,
  installMockGateway,
  controlUiBundledSettingsStorageKey,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiTeamScaleFixture } from "../test-helpers/control-ui-team-scale-fixture.ts";
import { openChatDetails } from "./chat-details.test-support.ts";
import { dashboardLayout } from "./chat-layout-fixtures.test-support.ts";
import { controlUiE2eBuiltModuleRequest } from "./control-ui-built-module.test-support.ts";
import {
  createControlUiE2eSuite,
  holdModuleResponse,
} from "./control-ui-e2e-suite.test-support.ts";
import { sessionsListResponse } from "./session-management.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Details progress warm reload" });
suite.define(() => {
  it("marks the saved progress card offline after a Gateway disconnect", async () => {
    await suite.withPage(
      { viewport: { width: 1600, height: 900 }, locale: "en-US", reducedMotion: "reduce" },
      async ({ page }) => {
        const fixture = createControlUiTeamScaleFixture({
          baseUrl: suite.server.baseUrl,
          transcriptMessages: 15,
          paneChromeFacts: true,
          detailsSessionFacts: true,
          detailsSubagentActivity: 1,
          liveRun: true,
        });
        const sessionKey = fixture.selectedSessionKey;
        const selected = fixture.scenario.sessions!.find((row) => row.key === sessionKey)!;
        Object.assign(selected, {
          startedAt: Date.now() - 1_000,
          status: "running",
          hasActiveRun: true,
        });
        await page.addInitScript(
          ({ key, settings }) => {
            for (const [name, value] of Object.entries(settings.sidebarPrefs)) {
              localStorage.setItem(name, value);
            }
            localStorage.setItem(key, JSON.stringify(settings));
          },
          {
            key: controlUiBundledSettingsStorageKey(suite.server.baseUrl),
            settings: {
              sessionKey,
              sidebarPrefs: fixture.paneChromeSettings,
              sidebarSessionLayouts: {
                [sessionKey]: dashboardLayout("side-panel-column", "dashboard", false),
              },
            },
          },
        );
        const gateway = await installMockGateway(page, fixture.scenario, {
          requestHandlers: {
            "cron.list": (params) => fixture.listCronJobs(isRecord(params) ? params : {}),
          },
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        const details = await openChatDetails(page);
        const progress = details.locator('[data-progress-card-placement="details"]');
        await progress.getByText("Synthetic project verification is in progress.").waitFor();
        await expect
          .poll(() => progress.locator(".session-run-spinner").count())
          .toBeGreaterThan(0);
        await page.waitForFunction((targetKey) => {
          const pane = document.querySelector(".chat-pane-cache__pane--active");
          const cache = pane && Reflect.get(pane, "state")?.chatMessagesBySession;
          return Boolean(
            cache &&
            [...cache].find(([key]) => key.endsWith(`\u0000${targetKey}`))?.[1].snapshot?.details
              ?.progress,
          );
        }, sessionKey);
        await gateway.setOnline(false);
        await page.waitForFunction(
          () => window.openclawControlUi?.snapshot().gatewayPhase === "reconnecting",
        );
        const frame = await takeControlUiScreenshotFrame(page, details, [progress], {
          animations: "disabled",
        });
        await writeFile(path.join(suite.artifactDir, "offline-progress.png"), frame.png);
        await expect.poll(() => progress.textContent()).toContain("Not connected to the Gateway");
        expect(await progress.locator(".session-run-spinner").count()).toBe(0);
        expect(await progress.textContent()).toContain("Validate cold-load rendering");
        await gateway.setOnline(true);
        await page.waitForFunction(
          () => window.openclawControlUi?.snapshot().gatewayPhase === "connected",
        );
        await expect
          .poll(() => progress.locator(".session-run-spinner").count())
          .toBeGreaterThan(0);
        await page.evaluate(() => {
          Object.defineProperty(document, "visibilityState", {
            configurable: true,
            value: "hidden",
          });
          document.dispatchEvent(new Event("visibilitychange"));
        });
        try {
          await gateway.setOnline(false);
          await page.waitForFunction(
            () => window.openclawControlUi?.snapshot().gatewayPhase === "reconnecting",
          );
          expect(await progress.textContent()).not.toContain("Not connected to the Gateway");
          expect(await progress.locator(".session-run-spinner").count()).toBeGreaterThan(0);
        } finally {
          await gateway.setOnline(true);
          await page.evaluate(() => {
            Reflect.deleteProperty(document, "visibilityState");
            document.dispatchEvent(new Event("visibilitychange"));
          });
        }
      },
    );
  });

  it("discovers a running process before opening Details without mounting another reader", async () => {
    await suite.withPage({ viewport: { width: 1120, height: 900 } }, async ({ page }) => {
      const sessionKey = "agent:main:details-process-discovery";
      const sessionId = "details-process-discovery";
      const gateway = await installMockGateway(page, {
        sessionKey,
        sessions: [{ key: sessionKey, sessionId, kind: "direct", updatedAt: 1 }],
        featureMethods: [
          "chat.history",
          "chat.metadata",
          "chat.startup",
          "sessions.processes.list",
        ],
        methodResponses: {
          "sessions.processes.list": {
            sessionId,
            processes: [
              {
                processId: "verify",
                instanceId: "verify-1",
                name: "Synthetic verifier",
                status: "running",
                startedAt: 1,
                tail: "ready",
                truncated: false,
                canStop: true,
              },
            ],
            truncated: false,
          },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      const scope = page.locator(".chat-pane-cache__pane--active");
      const trigger = scope.locator(".chat-details-toggle");
      await trigger.waitFor();
      expect(await trigger.getAttribute("aria-expanded")).toBe("false");
      expect(await scope.locator(".chat-details-session").count()).toBe(0);
      const target = { key: sessionKey };
      const before = await gateway.getRequests("sessions.processes.list", target);
      expect(before).toHaveLength(1);
      const details = await openChatDetails(scope);
      await details
        .locator('[data-details-group="processes"]')
        .getByText("Synthetic verifier")
        .waitFor();
      expect(await gateway.getRequests("sessions.processes.list", target)).toEqual(before);
    });
  });

  it.each([
    { face: "chat", archived: false, delayedEnvironment: false, closedDetails: false },
    { face: "dashboard", archived: false, delayedEnvironment: false, closedDetails: false },
    { face: "chat", archived: true, delayedEnvironment: false, closedDetails: false },
    { face: "chat", archived: false, delayedEnvironment: true, closedDetails: false },
    { face: "dashboard", archived: false, delayedEnvironment: false, closedDetails: true },
  ] as const)(
    "restores final Details geometry on $face (archived=$archived, delayedEnvironment=$delayedEnvironment, closedDetails=$closedDetails) until live facts differ",
    async ({ face, archived, delayedEnvironment, closedDetails }) => {
      await suite.withPage(
        { viewport: { width: closedDetails ? 1720 : 2200, height: 1180 }, serviceWorkers: "block" },
        async ({ page }) => {
          const fixture = createControlUiTeamScaleFixture({
            baseUrl: suite.server.baseUrl,
            transcriptMessages: 15,
            paneChromeFacts: true,
            detailsSessionFacts: true,
            detailsSubagentActivity: face === "chat" && !archived ? 1 : 0,
          });
          const sessionKey = fixture.selectedSessionKey;
          const selectedSession = fixture.scenario.sessions!.find((row) => row.key === sessionKey)!;
          await page.addInitScript(
            ({ key, settings }) => {
              for (const [name, value] of Object.entries(settings.sidebarPrefs)) {
                localStorage.setItem(name, value);
              }
              if (!localStorage.getItem(key)) {
                localStorage.setItem(key, JSON.stringify(settings));
              }
            },
            {
              key: controlUiBundledSettingsStorageKey(suite.server.baseUrl),
              settings: {
                sessionKey,
                sidebarPrefs: fixture.paneChromeSettings,
                sidebarSessionLayouts: {
                  [sessionKey]: dashboardLayout("side-panel-column", "dashboard", false),
                },
              },
            },
          );
          await page.route("**/__openclaw__/**", (route) => {
            const asset = fixture.assets.get(new URL(route.request().url()).pathname);
            return asset ? route.fulfill(asset) : route.fallback();
          });
          const gateway = await installMockGateway(
            page,
            {
              ...fixture.scenario,
              featureMethods: [...fixture.scenario.featureMethods!, "sessions.processes.list"],
              methodResponses: {
                ...fixture.scenario.methodResponses,
                "sessions.processes.list": {
                  sessionId: selectedSession.sessionId,
                  processes: archived
                    ? []
                    : [
                        {
                          processId: "verification",
                          instanceId: "verification-1",
                          name: "Synthetic verifier",
                          status: "running",
                          startedAt: 1,
                          tail: "ready",
                          truncated: false,
                          canStop: true,
                        },
                      ],
                  truncated: false,
                },
              },
              deferredMethods: ["connect"],
            },
            {
              requestHandlers: {
                "cron.list": (params) => fixture.listCronJobs(isRecord(params) ? params : {}),
              },
            },
          );
          await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey, face));
          await gateway.waitForRequest("connect");
          await gateway.resolveDeferred("connect");
          const details = await openChatDetails(page);
          const progress = details.locator('[data-progress-card-placement="details"]');
          await progress.getByText("Synthetic project verification is in progress.").waitFor();
          await page.waitForFunction(
            ({ sessionKey: targetKey, wide }) => {
              const pane = document.querySelector(".chat-pane-cache__pane--active");
              const cache = pane && Reflect.get(pane, "state")?.chatMessagesBySession;
              const snapshot =
                cache &&
                [...cache].find(([key]) => key.endsWith(`\u0000${targetKey}`))?.[1].snapshot;
              return (
                snapshot?.details?.docking?.wide === wide &&
                snapshot.details.subagents &&
                snapshot.details.automations
              );
            },
            { sessionKey, wide: !closedDetails },
          );
          if (archived) {
            const archivedSession = { ...selectedSession, archived: true };
            for (const method of ["chat.startup", "chat.history"] as const) {
              const history = fixture.scenario.methodResponses?.[method];
              if (!isRecord(history) || !Array.isArray(history.cases)) {
                throw new Error(`Expected case-based ${method} fixture`);
              }
              const cases: unknown[] = [...history.cases];
              for (const [index, entry] of cases.entries()) {
                if (
                  isRecord(entry) &&
                  isRecord(entry.response) &&
                  isRecord(entry.response.sessionInfo) &&
                  entry.response.sessionInfo.key === sessionKey
                ) {
                  cases[index] = {
                    ...entry,
                    response: { ...entry.response, sessionInfo: archivedSession },
                  };
                }
              }
              await gateway.setMethodResponse(method, { ...history, cases });
            }
            await gateway.setSessionsListResponse(
              sessionsListResponse(
                fixture.scenario.sessions!.map((row) =>
                  row.key === sessionKey ? archivedSession : row,
                ),
              ),
            );
            await gateway.emitGatewayEvent("sessions.changed", {
              ...archivedSession,
              reason: "patch",
              sessionKey,
            });
            await progress.waitFor({ state: "hidden" });
            await page.waitForFunction(() => {
              const pane = document.querySelector(".chat-pane-cache__pane--active");
              const cache = pane && Reflect.get(pane, "state")?.chatMessagesBySession;
              return (
                cache &&
                [...cache.values()].some(
                  ({ snapshot }) =>
                    snapshot.sessionState?.archived === true && snapshot.progressCard,
                )
              );
            });
          }
          const loaded = archived ? null : await progress.textContent();
          await details.getByText("feature/verification", { exact: true }).waitFor();
          if (!archived) {
            await details.locator('[data-details-group="processes"]').waitFor();
          }
          await page.evaluate(() => document.fonts.ready.then(() => undefined));
          await waitForLayoutSettled(page, '.chat-details [data-details-group="environment"]');
          const environmentHeight = (await details
            .locator('[data-details-group="environment"]')
            .boundingBox())!.height;
          await page.evaluate(async () => {
            await Reflect.get(
              document.querySelector(".chat-pane-cache__pane--active")!,
              "sessionSnapshotStore",
            ).flush();
          });
          await page.addInitScript(() => {
            const dockFlips: string[] = [];
            new MutationObserver((records) => {
              for (const record of records) {
                if (
                  record.target instanceof Element &&
                  record.target.matches(".chat-details--docked") &&
                  record.attributeName === "class" &&
                  record.oldValue?.split(" ").includes("chat-details") &&
                  !record.oldValue.split(" ").includes("chat-details--docked")
                ) {
                  dockFlips.push(record.oldValue);
                }
              }
            }).observe(document, {
              attributes: true,
              attributeFilter: ["class"],
              attributeOldValue: true,
              subtree: true,
            });
            Reflect.set(window, "detailsDockFlips", dockFlips);
            const frames: Array<{
              details: boolean;
              environment: string | null;
              progress: string | null;
              sections: Array<{ id: string; top: number; height: number }>;
            }> = [];
            const visibility = { checkOpacity: true, visibilityProperty: true };
            const sample = () => {
              const pane = document.querySelector(".chat-pane-cache__pane--active");
              const panel = pane?.querySelector(".chat-details");
              const session = panel?.querySelector("section.chat-details-session");
              if (pane?.querySelector(".chat-pane__header")?.checkVisibility(visibility)) {
                const top = panel?.getBoundingClientRect().top ?? 0;
                frames.push({
                  details: Boolean(session?.checkVisibility(visibility)),
                  environment:
                    panel?.querySelector(".chat-environment__branch-name")?.textContent ?? null,
                  progress:
                    panel?.querySelector('[data-progress-card-placement="details"]')?.textContent ??
                    null,
                  sections: [
                    ...(panel?.querySelectorAll(
                      "section.chat-details-session, [data-details-group], [data-progress-card-placement='details']",
                    ) ?? []),
                  ].map((section) => {
                    const box = section.getBoundingClientRect();
                    return {
                      id:
                        section.getAttribute("data-details-group") ??
                        section.getAttribute("data-progress-card-placement") ??
                        "session",
                      top: box.top - top,
                      height: box.height,
                    };
                  }),
                });
              }
              requestAnimationFrame(sample);
            };
            Reflect.set(window, "progressReloadFrames", frames);
            requestAnimationFrame(sample);
          });
          if (delayedEnvironment) {
            await page.addInitScript(() => {
              Object.defineProperty(window, "navigation", { value: undefined });
            });
          }
          const [environmentModule, compositionModule] = delayedEnvironment
            ? await Promise.all(
                [
                  "ui/src/pages/chat/components/chat-details-environment-body.tsx",
                  "ui/src/pages/chat/components/chat-details-session.tsx",
                ].map((source) => holdModuleResponse(page, controlUiE2eBuiltModuleRequest(source))),
              )
            : [];
          const requestedComposition: string[] = [];
          const compositionRequest = controlUiE2eBuiltModuleRequest(
            "ui/src/pages/chat/components/chat-details-session.tsx",
          );
          if (closedDetails) {
            page.on("request", (request) => {
              if (compositionRequest.test(request.url())) {
                requestedComposition.push(request.url());
              }
            });
          }
          await page.reload({ waitUntil: "domcontentloaded" });
          if (closedDetails) {
            await gateway.waitForRequest("connect");
            await gateway.resolveDeferred("connect");
            await page.locator(".chat-pane-cache__pane--active .chat-pane__header").waitFor();
            await page.evaluate(async () => {
              await new Promise((resolve) => {
                requestAnimationFrame(() => requestAnimationFrame(resolve));
              });
            });
            await page
              .locator(".chat-pane-cache__pane--active .chat-details:not([data-open])")
              .waitFor({ state: "attached" });
            expect(requestedComposition).toEqual([]);
            await openChatDetails(page);
            await details.getByText("feature/verification", { exact: true }).waitFor();
            expect(requestedComposition).toHaveLength(1);
            return;
          }
          if (environmentModule && compositionModule) {
            await compositionModule.request;
            compositionModule.release();
            await environmentModule.request;
            await page.evaluate(
              () =>
                new Promise((resolve) => {
                  requestAnimationFrame(() => requestAnimationFrame(resolve));
                }),
            );
            expect(
              await page.locator(".chat-pane-cache__pane--active .chat-pane__header").count(),
            ).toBe(0);
            environmentModule.release();
          }
          await gateway.waitForRequest("connect");
          await details.locator("section.chat-details-session").waitFor();
          if (archived) {
            expect(await progress.count()).toBe(0);
          }
          if (!archived) {
            await progress.getByText("Synthetic project verification is in progress.").waitFor();
            expect(await details.locator(".chat-details-processes__stop").count()).toBe(0);
            if (face === "chat" && process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
              const capture = await takeControlUiScreenshotFrame(page, details, [], {
                elements: [details],
              });
              await writeFile(
                path.join(suite.artifactDir, "active-warm-details.png"),
                capture.elements[0]!.png,
              );
            }
          }
          if (!delayedEnvironment) {
            await gateway.resolveDeferred("connect");
          }
          await details.getByText("feature/verification", { exact: true }).waitFor();
          if (!archived) {
            await details.locator('[data-details-group="processes"]').waitFor();
          }
          await page.waitForFunction(() => {
            const panel = document.querySelector(".chat-pane-cache__pane--active .chat-details");
            return (
              panel &&
              !panel
                .getAnimations({ subtree: true })
                .some(
                  (animation) =>
                    animation.playState === "running" &&
                    animation.effect?.getTiming().iterations !== Infinity,
                )
            );
          });
          const frames = await page.evaluate(async () => {
            await new Promise(requestAnimationFrame);
            return Reflect.get(window, "progressReloadFrames") as Array<{
              details: boolean;
              environment: string | null;
              progress: string | null;
              sections: Array<{ id: string; top: number; height: number }>;
            }>;
          });
          expect(frames.length).toBeGreaterThan(1);
          expect(await page.evaluate(() => Reflect.get(window, "detailsDockFlips"))).toEqual([]);
          expect(frames[0]!.details).toBe(true);
          expect(frames[0]!.environment).toBe("feature/verification");
          expect(
            Math.abs(
              frames[0]!.sections.find((section) => section.id === "environment")!.height -
                environmentHeight,
            ),
            `Cached Environment height ${environmentHeight}; first populated frame ${JSON.stringify(frames[0]!.sections)}`,
          ).toBeLessThanOrEqual(1);
          expect(frames[0]!.sections.some((section) => section.id === "automations")).toBe(true);
          const settled = frames.at(-1)!.sections;
          for (const frame of frames) {
            expect(frame.sections.map((section) => section.id)).toEqual(
              settled.map((section) => section.id),
            );
            frame.sections.forEach((section, index) => {
              expect(
                Math.abs(section.height - settled[index]!.height),
                section.id,
              ).toBeLessThanOrEqual(1);
              expect(Math.abs(section.top - settled[index]!.top), section.id).toBeLessThanOrEqual(
                1,
              );
            });
          }
          expect(new Set(frames.map((frame) => frame.progress))).toEqual(new Set([loaded]));
          if (delayedEnvironment) {
            await gateway.resolveDeferred("connect");
            return;
          }
          if (!archived && face === "chat") {
            await details.locator(".chat-details-processes__stop").waitFor();
            await gateway.deferNext("sessions.processes.list");
            await gateway.emitGatewayEvent("sessions.processes.changed", { sessionKey });
            await gateway.rejectDeferred("sessions.processes.list", {
              code: "FORBIDDEN",
              message: "Process access removed",
            });
            await details.getByRole("alert").getByText("Process access removed").waitFor();
            expect(await details.locator('[data-details-group="processes"]').count()).toBe(0);
            await gateway.deferNext("sessions.processes.list");
            await page.evaluate(() => {
              Object.defineProperty(document, "visibilityState", {
                configurable: true,
                value: "hidden",
              });
              document.dispatchEvent(new Event("visibilitychange"));
              Object.defineProperty(document, "visibilityState", {
                configurable: true,
                value: "visible",
              });
              document.dispatchEvent(new Event("visibilitychange"));
            });
            await gateway.waitForRequest("sessions.processes.list");
            await details.getByRole("alert").getByText("Process access removed").waitFor();
            expect(await details.locator('[data-details-group="processes"]').count()).toBe(0);
            await page.evaluate(() => {
              Reflect.deleteProperty(document, "visibilityState");
              document.dispatchEvent(new Event("visibilitychange"));
            });
            await gateway.resolveDeferred("sessions.processes.list");
            await details.locator(".chat-details-processes__stop").waitFor();
            await gateway.setMethodResponse("sessions.processes.list", {
              sessionId: selectedSession.sessionId,
              processes: [],
              truncated: false,
            });
            await gateway.emitGatewayEvent("sessions.processes.changed", { sessionKey });
            await page.waitForFunction(() => {
              const pane = document.querySelector(".chat-pane-cache__pane--active");
              const cache = pane && Reflect.get(pane, "state")?.chatMessagesBySession;
              return (
                cache &&
                [...cache.values()].some(({ snapshot }) => snapshot.details?.processes?.total === 0)
              );
            });
            expect(await details.locator('[data-details-group="processes"]').count()).toBe(0);
          }
          if (archived) {
            return;
          }
          await gateway.setMethodResponse("progressCard.get", {
            card: {
              sessionKey,
              revision: 2,
              updatedAt: Date.now(),
              steps: [{ step: "The live plan changed", status: "completed" }],
            },
          });
          await gateway.emitGatewayEvent("progressCard.changed", { sessionKey, revision: 2 });
          await progress
            .getByText("The live plan changed")
            .filter({ visible: true })
            .first()
            .waitFor();
        },
      );
    },
  );
});
