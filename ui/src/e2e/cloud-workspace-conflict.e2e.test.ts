import type { Page } from "playwright";
import { expect, it } from "vitest";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { observeLayoutShifts } from "../test-helpers/control-ui-layout-shift.ts";
import { createDarkDesktopControlUiContextOptions } from "./control-ui-browser-options.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI cloud workspace conflict recovery",
  browserLaunchOptions: { headless: true },
  startServerBeforeBrowser: true,
  unavailableMessage: (executablePath) => `Playwright Chromium is unavailable at ${executablePath}`,
});
const sessionKey = "agent:main:conflict-proof";
const workerFailureDiagnostic = [
  "Worker provider rejected profile: node enrollment setup failed with exit code 1: provider reported lease destroyed",
  "<img src=x onerror=alert(1)>",
  `Trace: ${"diagnostic-segment/".repeat(100)}`,
  ...Array.from({ length: 30 }, (_, index) => `    at enroll (worker.ts:${index + 1}:1)`),
  "Final diagnostic line: enrollment did not complete.",
].join("\n");

const conflict = {
  paths: ["src/local.ts", "ui/src/app.ts"],
  stagedResultRef: "refs/openclaw/worker-results/claim-proof",
  totalCount: 2,
};

const pageOptions = createDarkDesktopControlUiContextOptions();
function sessionList(label: string, placement: Record<string, unknown>, now = Date.now()) {
  const model = { contextTokens: null, model: "gpt-5.5", modelProvider: "openai" };
  return {
    count: 1,
    defaults: model,
    path: "",
    ts: now,
    sessions: [
      {
        ...model,
        displayName: label,
        label,
        key: sessionKey,
        kind: "direct",
        hasActiveRun: false,
        status: "done",
        totalTokens: 0,
        updatedAt: now,
        placement: {
          createdAtMs: now - 10_000,
          updatedAtMs: now,
          stateChangedAtMs: now - 1_000,
          ...placement,
        },
      },
    ],
  };
}
function sessionsList(includeConflict: boolean, result = conflict) {
  return sessionList(includeConflict ? "Cloud conflict proof" : "Cloud conflict cleared", {
    state: "reclaimed",
    generation: 1,
    ...(includeConflict ? { workspaceResultConflict: result } : {}),
  });
}
function workerRecoverySessionsList(includeError: boolean, failedState = "failed") {
  const now = Date.now();
  return sessionList(
    "Cloud worker failure proof",
    {
      state: includeError ? failedState : "active",
      generation: 2,
      environmentId: "worker:lost-proof",
      activeOwnerEpoch: 4,
      ...(includeError
        ? {
            recoveryError: workerFailureDiagnostic,
            terminalReason:
              failedState === "failed" ? "stale terminal worker failure" : workerFailureDiagnostic,
            terminalAtMs: now,
          }
        : {}),
    },
    now,
  );
}

type History = NonNullable<Parameters<typeof installMockGateway>[1]>["historyMessages"];
const historyEvent = (customType: string, content: string, details?: unknown) => ({
  role: "custom",
  customType,
  content,
  details,
  timestamp: Date.now() - 500,
});
async function openSession(
  page: Page,
  historyMessages: History,
  roster = workerRecoverySessionsList(false),
) {
  const gateway = await installMockGateway(page, {
    historyMessages,
    methodResponses: { "sessions.list": roster },
    sessionKey,
  });
  expect((await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey)))?.status()).toBe(
    200,
  );
  return gateway;
}

suite.define(() => {
  it("keeps the composer and lower recovery actions reachable in short panes", async () => {
    const paths = Array.from({ length: 18 }, (_, i) => `src/example-${i + 1}.ts`);
    const result = { ...conflict, paths, totalCount: paths.length };
    await suite.withPage(
      { ...pageOptions, viewport: { width: 1280, height: 480 } },
      async ({ page }) => {
        await openSession(
          page,
          [historyEvent("cloud-workspace-conflict", "Workspace conflicts.", result)],
          sessionsList(true, result),
        );
        const region = page.locator(".chat-conversation-notices");
        const composer = page.locator(".chat-footer textarea");
        await region.locator("summary").first().click();
        for (const width of [1280, 390]) {
          await page.setViewportSize({ width, height: 480 });
          await expect
            .poll(() =>
              composer.evaluate((node) => {
                const rect = node.getBoundingClientRect();
                return rect.top >= 0 && rect.bottom <= innerHeight;
              }),
            )
            .toBe(true);
          const bottomAction = region
            .locator(".chat-workspace-conflict-path-actions button")
            .last();
          await bottomAction.scrollIntoViewIfNeeded();
          await bottomAction.click({ trial: true });
          await expect.poll(() => region.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
        }
        await composer.fill("Keep my draft");
        await region.getByRole("button", { name: "Dismiss workspace conflict notice" }).click();
        expect(await composer.inputValue()).toBe("Keep my draft");
      },
    );
  });

  it.each([
    [1280, 2],
    [390, 2],
    [1280, 7],
    [390, 7],
  ])(
    "keeps the chat still while card buttons load at %i px with %i files",
    async (width, count) => {
      const paths = Array.from({ length: count }, (_, i) => `src/example-${i + 1}.ts`);
      if (count > 5) {
        paths[0] = "src/line\nbreak.ts";
      }
      const stagedResultRef = "refs/openclaw/worker-results/2d47a263-5072-4caf-9aef-a300851ac701";
      await suite.withPage(
        { ...pageOptions, serviceWorkers: "block", viewport: { width, height: 1100 } },
        async ({ page }) => {
          const release = Promise.withResolvers<void>();
          await page.route(/chat-workspace-conflict-actions/u, async (route) => {
            await release.promise;
            await route.continue();
          });
          await openSession(
            page,
            [
              historyEvent("cloud-workspace-conflict", "Workspace conflicts.", {
                paths,
                stagedResultRef,
                totalCount: count,
              }),
              { role: "assistant", content: "Below the card", timestamp: Date.now() },
            ],
            sessionsList(false),
          );
          const card = page.locator(".chat-workspace-conflict-event");
          const below = page.getByText("Below the card", { exact: true });
          await card.getByText("src/example-2.ts", { exact: true }).waitFor();
          await below.waitFor();
          await page.waitForTimeout(500);
          expect(await card.getByRole("button").count()).toBe(0);
          const before = [await card.boundingBox(), await below.boundingBox()];
          const shifts = await observeLayoutShifts(page);
          release.resolve();
          await card.getByRole("button", { name: "Copy cloud inspect command" }).last().waitFor();
          await page.waitForTimeout(500);
          expect([await card.boundingBox(), await below.boundingBox()]).toEqual(before);
          expect((await shifts.evaluate((observer) => observer.read())).value).toBe(0);
        },
      );
    },
  );

  it("shows, dismisses, and reloads durable conflict recovery guidance", async () => {
    const options = { ...pageOptions, permissions: ["clipboard-read", "clipboard-write"] };
    await suite.withPage(options, async ({ page }) => {
      const gateway = await openSession(
        page,
        [historyEvent("cloud-workspace-conflict", "2 cloud conflicts.", conflict)],
        sessionsList(true),
      );

      const notice = page.locator(".chat-workspace-conflict-notice");
      const sessionRow = page.locator(`[data-session-key="${sessionKey}"]`);
      await notice.waitFor({ timeout: 10_000 });
      await sessionRow.locator('.session-row-badge--cloud[data-workspace-conflicts="2"]').waitFor();
      const historyCard = page.locator(".chat-workspace-conflict-event");
      expect(await historyCard.count()).toBe(0);
      expect(await notice.textContent()).toContain("2 cloud workspace conflicts");

      await page.setViewportSize({ width: 390, height: 844 });
      const recoveryRegion = page.locator(".chat-conversation-notices");
      expect(await recoveryRegion.locator(".chat-workspace-conflict-notice").count()).toBe(1);
      expect(await page.locator(".chat-footer .chat-workspace-conflict-notice").count()).toBe(0);
      const dismiss = notice.getByRole("button", { name: "Dismiss workspace conflict notice" });
      const { noticeBox, itemBoxes } = await notice.evaluate((node) => {
        const bounds = (element: Element) => {
          const { x, y, width, height } = element.getBoundingClientRect();
          return { x, y, width, height };
        };
        return {
          noticeBox: bounds(node),
          itemBoxes: [
            ".chat-composer-neighbor-card__copy strong",
            ".chat-composer-neighbor-card__copy > span",
            ".chat-error__dismiss",
          ].map((selector) => bounds(node.querySelector(selector)!)),
        };
      });
      for (const itemBox of itemBoxes) {
        expect(itemBox.x).toBeGreaterThanOrEqual(noticeBox.x);
        expect(itemBox.x + itemBox.width).toBeLessThanOrEqual(noticeBox.x + noticeBox.width);
        expect(itemBox.y).toBeGreaterThanOrEqual(noticeBox.y);
        expect(itemBox.y + itemBox.height).toBeLessThanOrEqual(noticeBox.y + noticeBox.height);
      }

      await notice.locator(".chat-workspace-conflict-notice__summary").click();
      await notice.locator(".chat-workspace-conflict-path-actions button").first().click();
      await expect
        .poll(() => page.evaluate(() => navigator.clipboard.readText()))
        .toBe("git show 'refs/openclaw/worker-results/claim-proof:src/local.ts'");

      await dismiss.click();
      await notice.waitFor({ state: "detached" });
      await historyCard.waitFor();
      await historyCard.getByRole("button", { name: "Copy cloud inspect command" }).nth(1).click();
      await expect
        .poll(() => page.evaluate(() => navigator.clipboard.readText()))
        .toBe("git show 'refs/openclaw/worker-results/claim-proof:ui/src/app.ts'");

      await page.setViewportSize({ width: 1440, height: 900 });
      await gateway.setSessionsListResponse(sessionsList(false));
      await page.reload();
      await page.locator(".chat-workspace-conflict-event").waitFor({ timeout: 10_000 });
      await sessionRow.getByText("Cloud conflict cleared", { exact: true }).waitFor();
      expect(await page.locator(".chat-workspace-conflict-notice").count()).toBe(0);
      expect(await sessionRow.locator(".session-row-badge--cloud").count()).toBe(0);
      await historyCard.getByRole("button", { name: "Copy take-cloud command" }).nth(1).waitFor();
    });
  });

  it("renders durable failure notices from transcript history", async () => {
    const notices = [
      {
        customType: "cloud-workspace-recovery-failed",
        content:
          "Cloud workspace recovery attempt failed: snapshot verification failed. OpenClaw preserved the result and will retry.",
      },
      {
        customType: "run-failed-before-reply",
        content: "This turn did not run: Cloud worker is unavailable. Choose another runner.",
      },
    ];
    await suite.withPage(pageOptions, async ({ page }) => {
      await openSession(
        page,
        notices.map(({ customType, content }) => historyEvent(customType, content)),
      );
      for (const { content } of notices) {
        await page
          .locator(".chat-group.other")
          .filter({ hasText: content })
          .waitFor({ timeout: 10_000 });
      }
      expect(await page.locator(".chat-group.assistant").count()).toBe(0);
      await page.reload();
      for (const { content } of notices) {
        const notice = page.locator(".chat-group.other").filter({ hasText: content });
        await notice.waitFor({ timeout: 10_000 });
        expect(await notice.count()).toBe(1);
        expect(await notice.locator(".chat-sender-name").textContent()).toBe("Error");
      }
    });
  });

  it.each(["failed", "reclaimed", "request"])(
    "preserves the full %s diagnostic on its owning error surface",
    async (failedState) => {
      await suite.withPage(
        { ...pageOptions, permissions: ["clipboard-read", "clipboard-write"] },
        async ({ page }) => {
          const gateway = await openSession(page, [
            {
              role: "assistant",
              content: [{ type: "text", text: "Remote work completed successfully." }],
              timestamp: Date.now() - 2_000,
            },
          ]);
          await page.getByText("Remote work completed successfully.").waitFor({ timeout: 10_000 });
          await expect.poll(() => page.getByRole("alert").allTextContents()).toEqual([]);

          if (failedState === "request") {
            await gateway.setMethodResponse("sessions.patch", {
              __mockError: { code: "UNAVAILABLE", message: workerFailureDiagnostic },
            });
            await page.locator(".chat-pane__session-title-button").click();
            const rename = page.locator(".chat-pane__session-title-input");
            await rename.fill("Rejected rename");
            await rename.press("Enter");
            await gateway.waitForRequest("sessions.patch");
          } else {
            await gateway.setSessionsListResponse(workerRecoverySessionsList(true, failedState));
            await page.reload();
          }
          const alert = page
            .getByRole("alert")
            .filter({ hasText: "provider reported lease destroyed" });
          await alert.waitFor({ timeout: 10_000 });
          expect(await alert.textContent()).toContain("provider reported lease destroyed");
          expect(await alert.textContent()).not.toContain("stale terminal worker failure");
          if (failedState !== "request") {
            const notice = page.locator(".chat-run-failure-row");
            const message = notice.getByText(workerFailureDiagnostic.split("\n")[0]!, {
              exact: true,
            });
            for (const width of [1440, 320]) {
              await page.setViewportSize({ width, height: width === 320 ? 568 : 900 });
              const details = await notice.locator(".chat-run-failure__details").textContent();
              expect(`${await message.textContent()}
${details}`).toBe(workerFailureDiagnostic);
              expect(
                await notice
                  .locator("img, details, [aria-expanded], .lazy-view-error__detail")
                  .count(),
              ).toBe(0);
              expect(await notice.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(
                true,
              );
            }
            expect(await gateway.getRequests("chat.send")).toHaveLength(0);
            return;
          }
          const toggle = alert.locator("summary");
          const copy = alert.getByRole("button", { name: "Copy error", exact: true });
          const diagnostic = alert.locator(".lazy-view-error__detail");
          const expected = workerFailureDiagnostic;
          expect(await toggle.count()).toBe(1);
          expect(await diagnostic.isVisible()).toBe(false);
          for (const width of [1440, 320]) {
            await page.setViewportSize({ width, height: width === 320 ? 568 : 900 });
            if (width === 320) {
              await expect
                .poll(() =>
                  page
                    .locator(".sidebar")
                    .evaluate(
                      (node) =>
                        !node.checkVisibility({ checkOpacity: true }) ||
                        node.getBoundingClientRect().right <= 0,
                    ),
                )
                .toBe(true);
            }
            await toggle.press("Enter");
            await diagnostic.waitFor({ state: "visible" });
            expect(await diagnostic.textContent()).toBe(expected);
            expect(await alert.locator("img").count()).toBe(0);
            const bounds = await diagnostic.evaluate((node) => {
              const box = node.getBoundingClientRect();
              return {
                edges: [box.left, innerWidth - box.right, box.top, innerHeight - box.bottom],
                overflowX: node.scrollWidth - node.clientWidth,
                overflowY: node.scrollHeight - node.clientHeight,
              };
            });
            expect(Math.min(...bounds.edges)).toBeGreaterThanOrEqual(0);
            expect(bounds.overflowX).toBeLessThanOrEqual(1);
            expect(bounds.overflowY).toBeGreaterThan(0);
            const focusOrder = [diagnostic, copy];
            for (const target of focusOrder) {
              await page.keyboard.press("Tab");
              expect(await target.evaluate((node) => node === document.activeElement)).toBe(true);
            }
            await page.keyboard.press("Shift+Tab");
            await page.keyboard.press("PageDown");
            await expect
              .poll(() => diagnostic.evaluate((node) => node.scrollTop))
              .toBeGreaterThan(0);
            expect(
              await diagnostic.evaluate((node) => {
                const range = document.createRange();
                range.selectNodeContents(node);
                const selection = window.getSelection();
                selection?.removeAllRanges();
                selection?.addRange(range);
                return selection?.toString();
              }),
            ).toBe(expected);
            await copy.press("Enter");
            await expect
              .poll(() => page.evaluate(() => navigator.clipboard.readText()))
              .toBe(expected);
            await diagnostic.evaluate((node) => {
              window.getSelection()?.removeAllRanges();
              node.scrollTop = node.scrollHeight;
            });
            await toggle.press("Space");
            await expect.poll(() => diagnostic.isVisible()).toBe(false);
            await alert
              .getByRole("button", { name: "Copy error", exact: true, includeHidden: true })
              .waitFor({ state: "attached" });
          }
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
          if (failedState === "request") {
            await alert.getByRole("button", { name: "Dismiss error" }).click();
            await alert.waitFor({ state: "detached" });
          }
        },
      );
    },
  );
});
