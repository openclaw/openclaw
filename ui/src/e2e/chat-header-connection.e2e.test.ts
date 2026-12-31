import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { installPaneChromeProbe } from "../../../scripts/lib/control-ui-pane-chrome-probe.ts";
import { warmReloadProbe } from "../../../scripts/lib/control-ui-warm-reload-probe.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiTeamScaleFixture } from "../test-helpers/control-ui-team-scale-fixture.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Chat header connection feedback" });

suite.define(() => {
  it("loads Versions on demand and keeps loading, retry, and empty states visible", () =>
    suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const fixture = createControlUiTeamScaleFixture({
        baseUrl: suite.server.baseUrl,
        transcriptMessages: 4,
      });
      await page.route("**/__openclaw__/**", async (route) => {
        const asset = fixture.assets.get(new URL(route.request().url()).pathname);
        if (asset) {
          await route.fulfill({ status: 200, ...asset });
        } else {
          await route.fallback();
        }
      });
      const gateway = await installMockGateway(page, {
        ...fixture.scenario,
        heldMethods: ["sessions.branches.list"],
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, fixture.selectedSessionKey));
      await page.getByText("Project checkpoint 4", { exact: true }).first().waitFor();
      expect(await gateway.getRequests("sessions.branches.list")).toHaveLength(0);
      const pane = page.locator(".chat-pane-cache__pane--visible").first();
      await pane.locator(".chat-header-session-menu__trigger").click();
      const versions = pane.locator('[data-value="submenu:versions"]');
      await versions.waitFor();
      expect(await gateway.getRequests("sessions.branches.list")).toHaveLength(0);
      const capture = async (state: string, region: typeof versions) => {
        if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
          const frame = await takeControlUiScreenshotFrame(page, region, [region], {
            elements: [region],
            animations: "disabled",
          });
          await writeFile(path.join(suite.artifactDir, `versions-${state}.png`), frame.png);
          await writeFile(
            path.join(suite.artifactDir, `versions-${state}-bounds.json`),
            JSON.stringify(frame.elements.map(({ bounds }) => bounds)),
          );
        }
      };
      await capture("entry", versions.locator("xpath=ancestor::*[@role='menu'][1]"));
      await versions.click();
      await gateway.waitForRequest("sessions.branches.list");
      const panelId = await versions.getAttribute("aria-controls");
      expect(panelId).toBeTruthy();
      const panel = page.locator(`[id=${JSON.stringify(panelId)}]`);
      const status = panel.locator('[data-value="versions-status"]');
      await expect.poll(() => status.textContent()).toContain("Loading");
      expect(await gateway.getRequests("sessions.branches.list")).toHaveLength(1);
      await capture("loading", panel);
      await gateway.rejectDeferred("sessions.branches.list", {
        code: "UNAVAILABLE",
        message: "Versions unavailable. Retry.",
      });
      const error = panel.locator('[data-value="versions-error"]');
      await expect.poll(() => error.textContent()).toContain("Versions unavailable. Retry.");
      await capture("error", panel);
      await gateway.deferNext("sessions.branches.list");
      await panel.locator('[data-value="versions-retry"]').click();
      await expect
        .poll(async () => (await gateway.getRequests("sessions.branches.list")).length)
        .toBe(2);
      await gateway.resolveDeferred("sessions.branches.list", { branches: [] });
      await expect.poll(() => status.textContent()).toContain("No earlier versions yet.");
      expect(await versions.getAttribute("aria-expanded")).toBe("true");
      expect(await panel.isVisible()).toBe(true);
      expect(await gateway.getRequests("sessions.branches.list")).toHaveLength(2);
      await capture("empty", panel);
    }));

  it.each([
    { face: "chat", paired: false },
    { face: "dashboard", paired: false },
    { face: "chat", paired: true },
    { face: "dashboard", paired: true },
  ] as const)(
    "keeps cached $face header geometry through a slow or failed connection (paired=$paired)",
    async ({ face, paired }) => {
      await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
        const fixture = createControlUiTeamScaleFixture({
          baseUrl: suite.server.baseUrl,
          transcriptMessages: 4,
          archivedSession: true,
          offRosterSession: true,
          paneChromeFacts: true,
        });
        const sessionKey = fixture.selectedSessionKey;
        await page.addInitScript((entries) => {
          if (window !== window.top || location.protocol === "about:") {
            return;
          }
          for (const [key, value] of Object.entries(entries)) {
            if (localStorage.getItem(key) === null) {
              localStorage.setItem(key, value);
            }
          }
        }, fixture.paneChromeSettings);
        await page.route("**/__openclaw__/**", async (route) => {
          const asset = fixture.assets.get(new URL(route.request().url()).pathname);
          if (asset) {
            await route.fulfill({ status: 200, ...asset });
          } else {
            await route.fallback();
          }
        });
        const gateway = await installMockGateway(
          page,
          {
            ...fixture.scenario,
            ...(paired
              ? { authMethod: "device-token", authMode: "token", deviceToken: undefined }
              : {}),
            sessionArchiveFiltering: true,
            heldMethods: ["connect", "sessions.branches.list", "chat.history"],
            methodResponses: {
              ...fixture.scenario.methodResponses,
              "chat.startup": {
                messages: fixture.scenario.historyMessages,
                sessionInfo: fixture.scenario.sessionInfo,
                sessionId: fixture.scenario.sessionInfo!.sessionId,
                hasMore: true,
                olderCursor: "earlier-pane-history",
                totalMessages: 200,
              },
            },
          },
          {
            afterInitScript: `;globalThis.__name = (fn) => fn; globalThis.__paneChrome = (${installPaneChromeProbe.toString()})(); (${warmReloadProbe.toString()})({}, __paneChrome.sample);`,
          },
        );
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey, face));
        await gateway.waitForRequest("connect");
        await gateway.resolveDeferred("connect");
        const conversation = page.getByText("Project checkpoint 4", { exact: true }).first();
        await conversation.waitFor();
        expect(await gateway.getRequests("sessions.branches.list")).toHaveLength(0);
        await expect
          .poll(() =>
            page.evaluate(async () => {
              if (
                !(await indexedDB.databases()).some((db) => db.name === "openclaw-chat-snapshots")
              ) {
                return false;
              }
              const result = <T>(request: IDBRequest<T>) =>
                new Promise<T>((resolve, reject) => {
                  request.addEventListener("success", () => resolve(request.result));
                  request.addEventListener("error", () =>
                    reject(request.error ?? new Error("Snapshot request failed")),
                  );
                });
              const db = await result(indexedDB.open("openclaw-chat-snapshots"));
              try {
                return (
                  (await result(db.transaction("snapshots").objectStore("snapshots").count())) >
                    0 &&
                  Object.keys(localStorage).some((key) =>
                    key.startsWith("openclaw.control.bootRecord.v1:"),
                  )
                );
              } finally {
                db.close();
              }
            }),
          )
          .toBe(true);
        const header = page.locator(".chat-pane-cache__pane--visible .chat-pane__header").first();
        const status = header.locator(".chat-pane__connection");
        const geometry = () =>
          header
            .locator(
              ".chat-pane__header-trailing, .chat-pane__identity-actions, .chat-pane__crumbs, .chat-pane__session-title-text",
            )
            .evaluateAll((elements) =>
              elements.map((element) => {
                const { x, y, width, height } = element.getBoundingClientRect();
                return { x, y, width, height };
              }),
            );
        const footer = page
          .locator(".chat-pane-cache__pane--visible .chat-group.user .chat-group-footer__meta")
          .last();
        const footerGeometry = () =>
          footer.evaluate((element) => {
            const box = element.getBoundingClientRect();
            const row = element.closest(".chat-group")!.getBoundingClientRect();
            return [box.x - row.x, box.width, box.height];
          });
        await header.locator(".chat-pane__workspace-chip").waitFor();
        await header.locator(".session-color-dot").waitFor();
        await header.locator(".chat-header-session-menu__trigger").waitFor();
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        const settled = await geometry();
        const settledFooter = await footerGeometry();
        const boundary = page.locator(".chat-history-boundary__action").first();
        const finalBoundary = "Show earlierScroll up for earlier messages";
        expect.soft(await boundary.textContent()).toBe(finalBoundary);
        await page.evaluate(async () => {
          const pane = document.querySelector(".chat-pane-cache__pane--active")!;
          await Reflect.get(pane, "sessionSnapshotStore").flush();
        });
        const capture = async (name: string) => {
          if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
            const stage = paired ? `paired-${name}` : name;
            await page.screenshot({ path: path.join(suite.artifactDir, `${face}-${stage}.png`) });
          }
        };

        const bootTime = Date.now();
        await page.clock.install({ time: bootTime - 60_000 });
        await page.clock.pauseAt(bootTime);
        await page.reload({ waitUntil: "domcontentloaded" });
        await expect
          .poll(async () => {
            await page.clock.runFor(16);
            return (
              (await gateway.getRequests("connect")).length > 0 &&
              (await (paired ? conversation : page.locator("aside.sidebar")).isVisible())
            );
          })
          .toBe(true);
        expect(await status.count()).toBe(0);
        expect(await header.locator(".chat-header-session-menu__trigger").count()).toBe(0);
        if (!paired) {
          expect(await conversation.count()).toBe(0);
          expect(await header.count()).toBe(0);
          expect(await boundary.count()).toBe(0);
          await page.clock.fastForward(2_000);
          expect(await conversation.count()).toBe(0);
          expect(await header.count()).toBe(0);
          await gateway.deferNext("chat.startup");
          await gateway.setMethodDelay("sessions.list", "forever");
          await gateway.setMethodDelay("sessions.describe", "forever");
          await page.clock.resume();
          await gateway.resolveDeferred("connect");
          await conversation.waitFor();
        }
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        expect.soft(await boundary.textContent()).toBe(finalBoundary);
        await capture("boot");
        const before = await geometry();
        expect.soft(before).toEqual(settled);
        expect.soft(await footerGeometry()).toEqual(settledFooter);
        if (paired) {
          await page.clock.fastForward(2_000);
          await status.waitFor({ state: "visible" });
          expect.soft(await geometry()).toEqual(before);
          const placement = await status.evaluate((element) => {
            const indicator = element.getBoundingClientRect();
            const headerBounds = element.closest(".chat-pane__header")!.getBoundingClientRect();
            const hit = document.elementFromPoint(
              indicator.left + indicator.width / 2,
              indicator.top + indicator.height / 2,
            );
            const lanes = [
              ...element
                .closest(".chat-pane-cache__pane--visible")!
                .querySelectorAll(
                  ".chat-gutter-stack, .chat-main__conversation-column > .chat-topbar-notices",
                ),
            ].filter((lane) => lane.getClientRects().length > 0);
            return {
              belowHeader: indicator.top >= headerBounds.bottom,
              centerOffset: Math.round(
                Math.abs(
                  indicator.left +
                    indicator.width / 2 -
                    (headerBounds.left + headerBounds.width / 2),
                ),
              ),
              onTop: hit !== null && element.contains(hit),
              lanesBelow:
                lanes.length > 0 &&
                lanes.every(
                  (lane) =>
                    lane.getBoundingClientRect().top +
                      Number.parseFloat(getComputedStyle(lane).paddingTop) >=
                    indicator.bottom,
                ),
            };
          });
          expect(placement).toEqual({
            belowHeader: true,
            centerOffset: 0,
            onTop: true,
            lanesBelow: true,
          });
          expect(await status.locator(".chat-pane__connection-state").textContent()).toBe(
            "Connecting",
          );
          await capture("slow");
          await page.clock.resume();
          await gateway.resolveDeferred("connect");
        } else {
          await gateway.waitForRequest("sessions.messages.subscribe");
          await gateway.resolveDeferred("chat.startup");
          await gateway.setMethodDelay("sessions.describe", null);
          await gateway.setMethodDelay("sessions.list", null);
        }
        await status.waitFor({ state: "hidden" });
        await header.locator(".chat-header-session-menu__trigger").waitFor();
        expect.soft(await boundary.textContent()).toBe(finalBoundary);
        expect(await gateway.getRequests("sessions.branches.list")).toHaveLength(0);
        await header.locator(".chat-pane__session-title-button").waitFor();
        expect.soft(await geometry()).toEqual(before);
        expect.soft(await footerGeometry()).toEqual(settledFooter);
        expect.soft(await geometry()).toEqual(before);
        await capture("connected");
        const frames = await page.evaluate(
          () => Reflect.get(window, "__paneChrome").read(0).frames,
        );
        expect
          .soft([
            ...new Set(
              frames.flatMap((frame: { boundaryLabel: string | null }) =>
                frame.boundaryLabel === null ? [] : [frame.boundaryLabel],
              ),
            ),
          ])
          .toEqual([finalBoundary]);
        for (const region of [
          "headerTrailing",
          "headerIdentity",
          "identity",
          "sessionTitle",
          "ownFooter",
        ]) {
          const boxes: number[][] = frames.flatMap(
            (frame: { boxes: Record<string, number[] | null> }) =>
              frame.boxes[region] ? [frame.boxes[region]] : [],
          );
          expect(boxes.length).toBeGreaterThan(0);
          for (const box of boxes) {
            for (const axis of [0, 2]) {
              expect(Math.abs(box[axis]! - boxes[0]![axis]!)).toBeLessThanOrEqual(1);
            }
          }
        }

        await gateway.setOnline(false);
        await status.waitFor({ state: "visible" });
        expect(await conversation.isVisible()).toBe(true);
        expect.soft(await geometry()).toEqual(before);
        await capture("offline");
      });
    },
  );
});
