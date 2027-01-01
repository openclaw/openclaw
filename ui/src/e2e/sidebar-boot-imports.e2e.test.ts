import { writeFile } from "node:fs/promises";
import path from "node:path";
import { asRecord } from "@openclaw/normalization-core/record-coerce";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import {
  controlUiBundledSettingsStorageKey,
  controlUiSessionUrl,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { createTeamScaleSidebarListOwner } from "../test-helpers/control-ui-sidebar-list-fixture.ts";
import { sidebarPresentationProbe } from "../test-helpers/control-ui-sidebar-presentation-probe.test-support.ts";
import {
  installSidebarCachedParitySettings,
  installTeamScaleSidebarPresentation,
} from "../test-helpers/control-ui-sidebar-presentation.test-support.ts";
import { createControlUiTeamScaleFixture } from "../test-helpers/control-ui-team-scale-fixture.ts";
import { expectNoSavedSidebarRows } from "./chat-initial-history.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Sidebar optional boot imports",
});

type SidebarReport = ReturnType<ReturnType<typeof sidebarPresentationProbe>["read"]>;

async function readLiveSidebar(page: Page): Promise<SidebarReport> {
  await page
    .locator('aside.sidebar[data-snapshot-state="live"][data-snapshot-saved="true"]')
    .locator(".sidebar-session-pagination:not(.sidebar-session-pagination--catalog) button")
    .first()
    .waitFor();
  const report: SidebarReport = await page.evaluate(async () => {
    const probe = Reflect.get(window, "__sidebarPresentation");
    await probe.nextFrame();
    return probe.read();
  });
  expect(report.frames.length).toBeGreaterThan(0);
  for (const frame of report.frames) {
    expect(frame.cached).toBe(false);
    expect(frame.scrollTop).toBe(0);
  }
  return report;
}

suite.define(() => {
  it.each([false, true])(
    "waits for live sidebar rows while a peer resolves its profile (hasTouch=%s)",
    async (hasTouch) => {
      const fixture = createControlUiTeamScaleFixture({
        baseUrl: suite.server.baseUrl,
        sidebarCachedParity: true,
      });
      const archived = fixture.scenario.sessions![1]!;
      archived.archived = true;
      const lists = createTeamScaleSidebarListOwner(fixture.sidebarListInput);
      await suite.withPage(
        { serviceWorkers: "block", viewport: { width: 1719, height: 1179 }, hasTouch },
        async ({ page, context }) => {
          await context.route("**/*", (route) => {
            const asset = fixture.assets.get(new URL(route.request().url()).pathname);
            return asset
              ? route.fulfill({ status: 200, body: asset.body, contentType: asset.contentType })
              : route.fallback();
          });
          await context.addInitScript(
            installSidebarCachedParitySettings,
            fixture.scenario.sessionGroups ?? [],
          );
          await context.addInitScript(() => {
            Reflect.set(
              window,
              "__sidebarPersisted",
              new Promise<void>((resolve) => {
                // oxlint-disable-next-line typescript/unbound-method -- each call preserves its native store receiver.
                const put = IDBObjectStore.prototype.put;
                IDBObjectStore.prototype.put = function (value, key) {
                  const request = put.call(this, value, key);
                  if (this.name === "sidebarSnapshots" && value.model) {
                    IDBObjectStore.prototype.put = put;
                    this.transaction.addEventListener("complete", () => resolve(), { once: true });
                  }
                  return request;
                };
              }),
            );
          });
          await context.addInitScript(
            ({ key, entries }) => {
              if (!localStorage.getItem(key)) {
                localStorage.setItem(
                  key,
                  JSON.stringify({
                    sidebarAgentsMode: "chip",
                    railShortcuts: entries,
                    navigationByProfile: { "team-person-001": { railShortcuts: entries } },
                  }),
                );
              }
            },
            {
              key: controlUiBundledSettingsStorageKey(suite.server.baseUrl),
              entries: fixture.sidebarEntries,
            },
          );
          const install = (target: typeof page, unresolved = false) =>
            installMockGateway(
              target,
              unresolved
                ? {
                    ...fixture.scenario,
                    presenceUsers: fixture.scenario.presenceUsers!.filter((user) => !user.self),
                    heldMethods: ["users.self"],
                  }
                : { ...fixture.scenario, heldMethods: ["connect"] },
              {
                afterInitScript: `(${sidebarPresentationProbe.toString()})(); (${installTeamScaleSidebarPresentation.toString()})(${JSON.stringify(fixture.sidebarPresentation)});`,
                requestHandlers: {
                  "sessions.list": (value) => {
                    const params = asRecord(value);
                    if (!params) {
                      throw new Error("sessions.list requires query parameters");
                    }
                    return lists.list(params).result;
                  },
                  "cron.list": (value) => fixture.listCronJobs(asRecord(value) ?? {}),
                },
              },
            );
          const gateway = await install(page);
          await page.goto(
            controlUiSessionUrl(suite.server.baseUrl, fixture.selectedSessionKey, "chat"),
          );
          await gateway.waitForRequest("connect");
          await gateway.resolveDeferred("connect");
          await page.locator('aside.sidebar[data-snapshot-saved="true"]').waitFor();
          await page.evaluate(() => Reflect.get(window, "__sidebarPersisted"));
          await page.locator(".sidebar-recent-session").nth(10).waitFor();
          expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(hasTouch);
          expect(
            await page
              .locator(".sidebar-shell__body")
              .evaluate((element) =>
                Number.parseFloat(
                  getComputedStyle(element).getPropertyValue("--sidebar-session-row-floor"),
                ),
              ),
          ).toBe(hasTouch ? 44 : 32);
          await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
          const peer = await context.newPage();
          const peerGateway = await install(peer, true);
          await peer.goto(controlUiSessionUrl(suite.server.baseUrl, archived.key, "chat"));
          await peerGateway.waitForRequest("users.self");
          await evaluateControlUiContext(peer, async (app) => {
            await app.agents.ensureList();
            await app.sessions.groupsLoad();
            if (app.gateway.snapshot.selfUser !== undefined) {
              throw new Error("The peer's profile must still be unresolved");
            }
          });
          await peer.evaluate(() => window.dispatchEvent(new Event("pagehide")));
          const saveScroll = (offset: number) =>
            page.evaluate(async (scrollTop) => {
              const scroller = document.querySelector<HTMLElement>(".sidebar-shell__body")!;
              scroller.scrollTop = scrollTop;
              scroller.dispatchEvent(new Event("scroll"));
              await new Promise<void>((resolve) => {
                requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
              });
              window.dispatchEvent(new Event("pagehide"));
              return scroller.scrollTop;
            }, offset);
          for (const face of ["chat", "dashboard"] as const) {
            await page.goto(
              controlUiSessionUrl(suite.server.baseUrl, fixture.selectedSessionKey, face),
            );
            await gateway.waitForRequest("connect");
            await gateway.resolveDeferred("connect");
            const original = (await readLiveSidebar(page)).frames.at(-1)!;
            expect(original.mountedRows.length).toBeGreaterThan(1);
            expect(original.rows.length).toBeGreaterThan(1);
            const inputOffset = 1400;
            expect(await saveScroll(inputOffset)).toBe(inputOffset);
            await page.reload();
            await gateway.waitForRequest("connect");
            const sidebar = page.locator("aside.sidebar");
            await sidebar.locator(".sidebar-footer-bar__home").waitFor();
            await page.evaluate(() => Reflect.get(window, "__sidebarPresentation").nextFrame());
            expect(
              await evaluateControlUiContext(page, (app) => app.gateway.snapshot.hello),
            ).toBeNull();
            expect(await sidebar.getAttribute("data-snapshot-state")).toBe("live");
            await expectNoSavedSidebarRows(page, fixture.selectedSessionKey);
            expect(await gateway.getRequests("sessions.list")).toEqual([]);
            await gateway.setMethodDelay("sessions.list", "forever");
            await gateway.setMethodDelay("sessions.describe", "forever");
            await gateway.deferNext("chat.startup");
            await gateway.resolveDeferred("connect");
            await gateway.waitForRequest("sessions.messages.subscribe", {
              match: { key: fixture.selectedSessionKey },
            });
            await page.evaluate(() => Reflect.get(window, "__sidebarPresentation").nextFrame());
            expect(
              await evaluateControlUiContext(page, (app) => ({
                ready: app.sessions.canonicalListReady,
                cached: app.sessions.presentation.resultCached,
                keys: app.sessions.presentation.result?.sessions.map((row) => row.key) ?? [],
              })),
            ).toEqual({ ready: false, cached: false, keys: [] });
            expect(await sidebar.getAttribute("data-snapshot-state")).toBe("live");
            await expectNoSavedSidebarRows(page, fixture.selectedSessionKey);
            expect(
              await page.locator(".sidebar-shell__body").evaluate((element) => element.scrollTop),
            ).toBe(0);
            expect(
              await evaluateControlUiContext(page, (app) => app.gateway.snapshot.selfUser?.id),
            ).toBe("team-person-001");
            const artifact = `${hasTouch ? "coarse" : "fine"}-${face}-${inputOffset}`;
            if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
              await page.locator("aside.sidebar").screenshot({
                path: path.join(suite.artifactDir, `${artifact}-awaiting-list.png`),
              });
            }
            const heldUntil = await page.evaluate(() => performance.now());
            await gateway.setMethodDelay("sessions.list", null);
            await gateway.setMethodDelay("sessions.describe", null);
            await gateway.resolveDeferred("chat.startup");
            const report = await readLiveSidebar(page);
            const waiting = report.frames.filter((frame) => frame.at <= heldUntil);
            expect(waiting.length).toBeGreaterThan(0);
            for (const frame of waiting) {
              for (const row of frame.mountedRows) {
                expect(row.key).toBe(fixture.selectedSessionKey);
              }
              for (const row of frame.rows) {
                expect(row.unread).toBe(0);
                expect(row.badges).toEqual([]);
              }
            }
            const live = report.frames.at(-1)!;
            for (const field of ["mountedRows", "rows"] as const) {
              expect(live[field].map((row) => row.key)).toEqual(
                original[field].map((row) => row.key),
              );
            }
            if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
              await writeFile(
                path.join(suite.artifactDir, `${artifact}-parity.json`),
                JSON.stringify(
                  { savedInputOffset: inputOffset, expectedOutputOffset: 0, original, ...report },
                  null,
                  2,
                ),
              );
              await page
                .locator("aside.sidebar")
                .screenshot({ path: path.join(suite.artifactDir, `${artifact}-live.png`) });
            }
          }
        },
      );
    },
  );

  it("loads the Inbox renderer on interaction while keeping its badge available at boot", async () => {
    await suite.withPage({ serviceWorkers: "block" }, async ({ page }) => {
      const panelRequests: string[] = [];
      page.on("request", (request) => {
        if (new URL(request.url()).pathname.includes("/sidebar-attention-panel.runtime-")) {
          panelRequests.push(request.url());
        }
      });
      await installMockGateway(page);
      await page.goto(`${suite.server.baseUrl}chat`);
      await page.locator(".agent-chat__composer-combobox textarea").waitFor();
      const inbox = page.locator(".sidebar-issues-button");
      await inbox.waitFor();
      expect(panelRequests).toHaveLength(0);
      await inbox.click();
      await page.locator(".sidebar-issues-panel").waitFor();
      expect(panelRequests).toHaveLength(1);
      expect(await inbox.getAttribute("aria-expanded")).toBe("true");
    });
  });
});
