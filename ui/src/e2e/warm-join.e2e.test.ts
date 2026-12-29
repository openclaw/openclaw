import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { persistColdLoadWarmState } from "../../../scripts/lib/control-ui-bench-warm-state.ts";
import { installPaneChromeProbe } from "../../../scripts/lib/control-ui-pane-chrome-probe.ts";
import { installWarmReloadBrowserProbe } from "../../../scripts/perf/warm-reload-browser-probe.ts";
import type { ChatMessageCache } from "../pages/chat/session-message-cache.ts";
import {
  controlUiBundledSettingsStorageKey,
  controlUiSessionUrl,
  installMockGateway,
  pauseVirtualClock,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiTeamScaleFixture } from "../test-helpers/control-ui-team-scale-fixture.ts";
import { openChatDetails } from "./chat-details.test-support.ts";
import { controlUiE2eBuiltModuleRequest } from "./control-ui-built-module.test-support.ts";
import {
  createControlUiE2eSuite,
  holdModuleResponse,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Warm cached page visibility join" });
const viewport = { width: 1720, height: 1180 };

type Surface = {
  skeleton: boolean;
  sidebar: boolean;
  transcript: boolean;
  details: boolean;
  routeError: boolean;
};

function installVisibleSurfaceProbe() {
  const samples: Surface[] = [];
  const read = (): Surface => {
    const visible = (selector: string) =>
      [...document.querySelectorAll(selector)].some((element) =>
        element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }),
      );
    return {
      skeleton: visible(".loading-skeleton, .connect-splash__sidebar"),
      sidebar: visible("openclaw-app-sidebar [data-session-key]"),
      transcript: visible(".chat-virtual-row .chat-text"),
      details: ["subagents", "outputs", "automations"].every((section) =>
        visible(`.chat-details [data-details-group="${section}"]`),
      ),
      routeError: visible('.lazy-view-error[role="alert"]'),
    };
  };
  Reflect.set(window, "warmJoinSurface", { samples, read });
  const sample = () => {
    const surface = read();
    if (Object.values(surface).some(Boolean)) {
      samples.push(surface);
    }
    requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);
}

async function readSurface(page: Page): Promise<Surface> {
  return page.evaluate(() => Reflect.get(window, "warmJoinSurface").read());
}

async function releaseModule(page: Page, module: Awaited<ReturnType<typeof holdModuleResponse>>) {
  const response = page.waitForResponse(await module.request);
  module.release();
  await response;
}

async function readNextFrame(
  page: Page,
): Promise<{ surface: Surface; now: number; composerVisible: boolean }> {
  await page.evaluate(() => {
    Reflect.set(window, "warmJoinNextFrame", null);
    requestAnimationFrame(() =>
      Reflect.set(window, "warmJoinNextFrame", {
        surface: Reflect.get(window, "warmJoinSurface").read() as Surface,
        now: performance.now(),
        composerVisible:
          document
            .querySelector("#openclaw-boot-composer")
            ?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) ?? false,
      }),
    );
  });
  await page.clock.runFor(17);
  return page.evaluate(() => Reflect.get(window, "warmJoinNextFrame"));
}

async function prepareWarmPage(page: Page, holdConfirmation = false) {
  const fixture = createControlUiTeamScaleFixture({
    baseUrl: suite.server.baseUrl,
    transcriptMessages: 240,
    paneChromeFacts: true,
    detailsSessionFacts: true,
  });
  await page.addInitScript(
    ({ key, settings, sidebarPrefs }) => {
      for (const [name, value] of Object.entries(sidebarPrefs)) {
        localStorage.setItem(name, value);
      }
      if (!localStorage.getItem(key)) {
        localStorage.setItem(key, JSON.stringify(settings));
      }
    },
    {
      key: controlUiBundledSettingsStorageKey(suite.server.baseUrl),
      settings: { sessionKey: fixture.selectedSessionKey, sidebarAgentsMode: "roster" },
      sidebarPrefs: fixture.paneChromeSettings,
    },
  );
  await page.route("**/__openclaw__/**", (route) => {
    const asset = fixture.assets.get(new URL(route.request().url()).pathname);
    return asset ? route.fulfill(asset) : route.fallback();
  });
  const deferredMethods = holdConfirmation ? ["connect"] : [];
  const gateway = await installMockGateway(
    page,
    { ...fixture.scenario, awaitInitialRoster: false, deferredMethods },
    {
      requestHandlers: {
        "cron.list": (params) => fixture.listCronJobs(isRecord(params) ? params : {}),
      },
    },
  );
  await page.goto(controlUiSessionUrl(suite.server.baseUrl, fixture.selectedSessionKey, "chat"));
  await gateway.waitForRequest("connect");
  if (holdConfirmation) {
    await gateway.resolveDeferred("connect");
  }
  const pane = page.locator(".chat-pane-cache__pane--active");
  await pane.locator(".chat-virtual-row .chat-text").first().waitFor();
  await openChatDetails(page);
  await pane.locator('.chat-details [data-details-group="automations"]').waitFor();
  await pane.locator(".chat-details-subagents__summary").waitFor();
  await page.waitForFunction(
    ({ sessionKey, width }) => {
      const host = document.querySelector(".chat-pane-cache__pane--active");
      const state = host && Reflect.get(host, "state");
      const cache: ChatMessageCache | undefined = state?.chatMessagesBySession;
      const entry = cache && [...cache].find(([key]) => key.endsWith(`\u0000${sessionKey}`));
      const details = entry?.[1].snapshot.details;
      return (
        details?.docking?.wide &&
        JSON.parse(details.docking.layout)[0] === width &&
        details.automations &&
        details.subagents?.total === 18
      );
    },
    { sessionKey: fixture.selectedSessionKey, width: viewport.width },
  );
  await page.locator('aside.sidebar[data-snapshot-saved="true"]').waitFor();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const warm = await page.evaluate(persistColdLoadWarmState, {
    sessionKey: fixture.selectedSessionKey,
    sidebarView: "sessions",
  } satisfies Parameters<typeof persistColdLoadWarmState>[0]);
  const saved = warm.storage.records.snapshots.find((record) =>
    record.sessionKey.endsWith(`\u0000${fixture.selectedSessionKey}`),
  );
  expect(saved).toMatchObject({
    snapshot: {
      details: {
        docking: { wide: true, layout: expect.stringMatching(/^\[1720(?:,|\])/u) },
        automations: { rows: expect.any(Array) },
        subagents: { total: 18 },
      },
    },
  });
  expect(saved?.snapshot.details?.subagents?.rows).toHaveLength(4);
  expect(
    saved?.snapshot.details?.subagents?.counts.reduce((total, count) => total + count.count, 0),
  ).toBe(18);
  await expect
    .poll(
      () =>
        page.evaluate(() =>
          Object.keys(localStorage).some((key) =>
            key.startsWith("openclaw.control.bootRecord.v1:"),
          ),
        ),
      { timeout: 5_000 },
    )
    .toBe(true);
  await page.addInitScript({
    content: `globalThis.__name = (fn) => fn; Reflect.set(window, "__paneChrome", (${installPaneChromeProbe.toString()})()); (${installWarmReloadBrowserProbe.toString()})("chat");`,
  });
  await page.addInitScript(installVisibleSurfaceProbe);
  await page.clock.install();
  await pauseVirtualClock(page);
  return gateway;
}

function expectComplete(surface: Surface) {
  expect(surface).toEqual({
    skeleton: false,
    sidebar: true,
    transcript: true,
    details: true,
    routeError: false,
  });
}

suite.define(() => {
  it("hides the saved chat until account confirmation on a fresh navigation", async () => {
    await suite.withPage({ viewport, serviceWorkers: "block" }, async ({ page }) => {
      const gateway = await prepareWarmPage(page, true);
      const saved = "Private draft for this account";
      await page.locator(".agent-chat__composer-combobox textarea").fill(saved);
      await page.clock.runFor(300);
      const details = await holdModuleResponse(
        page,
        controlUiE2eBuiltModuleRequest("ui/src/pages/chat/components/chat-details-session.tsx"),
      );
      try {
        await page.goto(page.url(), { waitUntil: "domcontentloaded" });
        await details.request;
        await page.clock.runFor(500);
        await gateway.waitForRequest("connect");
        const samples: Surface[] = await page.evaluate(
          () => Reflect.get(window, "warmJoinSurface").samples,
        );
        expect(samples.length).toBeGreaterThan(0);
        for (const { skeleton, ...content } of samples) {
          expect(skeleton).toBe(true);
          expect(Object.values(content)).not.toContain(true);
        }
        expect(await page.locator("#openclaw-boot-composer").inputValue()).toBe("");
        await gateway.resolveDeferred("connect");
        await page.clock.runFor(200);
        await page.locator(".chat-virtual-row .chat-text").first().waitFor();
        expect(await readSurface(page)).toMatchObject({ transcript: true, details: false });
        const composer = page.locator(".agent-chat__composer-combobox textarea");
        await expect.poll(() => composer.inputValue()).toBe(saved);
        await composer.fill("Keep this draft while Details loads");
        await releaseModule(page, details);
        await page.clock.runFor(300);
        expectComplete(await readSurface(page));
        expect(await composer.inputValue()).toBe("Keep this draft while Details loads");
      } finally {
        details.release();
      }
    });
  });

  it("reveals cached sidebar, transcript and Details together after independent commits", async () => {
    await suite.withPage({ viewport, serviceWorkers: "block" }, async ({ page }) => {
      const gateway = await prepareWarmPage(page, true);
      const pane = await holdModuleResponse(
        page,
        controlUiE2eBuiltModuleRequest("ui/src/pages/chat/route-entry.ts"),
      );
      const sidebar = await holdModuleResponse(
        page,
        controlUiE2eBuiltModuleRequest("ui/src/components/sidebar-agent-roster.tsx"),
      );
      try {
        await page.reload({ waitUntil: "domcontentloaded" });
        await pane.request;
        await page.clock.runFor(100);
        await gateway.waitForRequest("connect");
        await gateway.deferNext("sessions.list");
        await gateway.resolveDeferred("connect");
        await page.clock.runFor(50);
        await sidebar.request;
        await releaseModule(page, pane);
        await page.clock.runFor(100);
        await page.locator(".chat-virtual-row").first().waitFor({ state: "attached" });
        expect(await readSurface(page)).toEqual({
          skeleton: false,
          sidebar: false,
          transcript: false,
          details: false,
          routeError: false,
        });
        await releaseModule(page, sidebar);
        await page.clock.runFor(150);
        expectComplete(await readSurface(page));
        expect(await page.evaluate(() => performance.now())).toBeLessThan(450);
        const samples: Surface[] = await page.evaluate(
          () => Reflect.get(window, "warmJoinSurface").samples,
        );
        expect(samples.length).toBeGreaterThan(0);
        for (const surface of samples) {
          expectComplete(surface);
        }
        const probe = await page.evaluate(() => Reflect.get(window, "__warmReloadProof"));
        expect(probe.firstTranscriptDomMs).not.toBeNull();
        expect(probe.firstDetailsDomMs).not.toBeNull();
        expect(await page.locator('aside.sidebar[data-snapshot-state="cached"]').count()).toBe(1);
        const subscription = await gateway.waitForRequest("sessions.messages.subscribe");
        expect(subscription.params).toHaveProperty("initialHistory.cursor", expect.any(String));
        await gateway.resolveDeferred("sessions.list");
      } finally {
        pane.release();
        sidebar.release();
      }
    });
  });

  it("reveals the usable critical skeleton at the deadline, then hands off its draft", async () => {
    await suite.withPage({ viewport, serviceWorkers: "block" }, async ({ page }) => {
      await prepareWarmPage(page);
      const pane = await holdModuleResponse(
        page,
        controlUiE2eBuiltModuleRequest("ui/src/pages/chat/route-entry.ts"),
      );
      try {
        await page.reload({ waitUntil: "domcontentloaded" });
        await pane.request;
        await page.clock.runFor(449);
        expect((await readSurface(page)).skeleton).toBe(false);
        expect((await readNextFrame(page)).surface.skeleton).toBe(true);
        expect((await readSurface(page)).transcript).toBe(false);
        const boot = page.locator("#openclaw-boot-composer");
        expect(
          await boot.evaluate((element) =>
            element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }),
          ),
        ).toBe(true);
        await boot.fill("Synthetic draft typed in the deadline fallback");
        await releaseModule(page, pane);
        await page.clock.runFor(400);
        expectComplete(await readSurface(page));
        expect(await page.locator(".agent-chat__composer-combobox textarea").inputValue()).toBe(
          "Synthetic draft typed in the deadline fallback",
        );
        expect(await page.locator("#openclaw-boot-composer").count()).toBe(0);
      } finally {
        pane.release();
      }
    });
  });

  it("reveals the deadline skeleton in the first frame when timeout delivery is stalled", async () => {
    await suite.withPage({ viewport, serviceWorkers: "block" }, async ({ page }) => {
      await prepareWarmPage(page);
      await page.addInitScript(() => {
        window.setTimeout = new Proxy(window.setTimeout, {
          apply(schedule, receiver, args) {
            if (
              args[1] === 450 &&
              document.documentElement?.getAttribute("data-openclaw-warm-frame") === "holding"
            ) {
              args[0] = () => {};
            }
            return Reflect.apply(schedule, receiver, args);
          },
        });
      });
      const pane = await holdModuleResponse(
        page,
        controlUiE2eBuiltModuleRequest("ui/src/pages/chat/route-entry.ts"),
      );
      try {
        await page.reload({ waitUntil: "domcontentloaded" });
        await pane.request;
        await page.clock.runFor(449);
        expect((await readSurface(page)).skeleton).toBe(false);
        const frame = await readNextFrame(page);
        expect(frame.now).toBeGreaterThanOrEqual(450);
        expect(frame.surface.skeleton).toBe(true);
        expect(frame.surface.transcript).toBe(false);
        expect(frame.composerVisible).toBe(true);
        await releaseModule(page, pane);
        await page.clock.runFor(400);
        expectComplete(await readSurface(page));
      } finally {
        pane.release();
      }
    });
  });

  it("shows a route failure before the fallback deadline", async () => {
    await suite.withPage({ viewport, serviceWorkers: "block" }, async ({ page }) => {
      const gateway = await prepareWarmPage(page, true);
      await page.route(
        controlUiE2eBuiltModuleRequest("ui/src/pages/chat/route-entry.ts"),
        (route) =>
          route.fulfill({
            status: 200,
            contentType: "text/javascript",
            body: 'throw new Error("Synthetic warm route failure");',
          }),
      );
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.clock.runFor(100);
      await gateway.waitForRequest("connect");
      const error = page.locator('.lazy-view-error[role="alert"]');
      await error.waitFor();
      expect(await page.locator(".shell").count()).toBe(0);
      expect(await page.evaluate(() => performance.now())).toBeLessThan(450);
      expect(await error.getByRole("button").isEnabled()).toBe(true);
      expect(await error.textContent()).not.toContain("Synthetic warm route failure");
      await gateway.resolveDeferred("connect");
      await page.clock.runFor(100);
      expect((await readSurface(page)).routeError).toBe(true);
      expect((await readSurface(page)).transcript).toBe(false);
    });
  });

  it("releases a missing sidebar cache before a pending pane or the deadline", async () => {
    await suite.withPage({ viewport, serviceWorkers: "block" }, async ({ page }) => {
      await prepareWarmPage(page);
      const cleared = await page.evaluate(async () => {
        const database = await new Promise<IDBDatabase>((resolve, reject) => {
          const open = indexedDB.open("openclaw-chat-snapshots");
          open.addEventListener("success", () => resolve(open.result), { once: true });
          open.addEventListener(
            "error",
            () => reject(open.error ?? new Error("Synthetic snapshot database open failed")),
            { once: true },
          );
        });
        try {
          const transaction = database.transaction("sidebarSnapshots", "readwrite");
          const store = transaction.objectStore("sidebarSnapshots");
          const count = store.count();
          store.clear();
          await new Promise<void>((resolve, reject) => {
            transaction.addEventListener("complete", () => resolve(), { once: true });
            const failed = () =>
              reject(transaction.error ?? new Error("Synthetic snapshot transaction failed"));
            transaction.addEventListener("abort", failed, { once: true });
            transaction.addEventListener("error", failed, { once: true });
          });
          return count.result;
        } finally {
          database.close();
        }
      });
      expect(cleared).toBeGreaterThan(0);
      const pane = await holdModuleResponse(
        page,
        controlUiE2eBuiltModuleRequest("ui/src/pages/chat/route-entry.ts"),
      );
      try {
        await page.reload({ waitUntil: "domcontentloaded" });
        await pane.request;
        await page.clock.runFor(100);
        expect((await readSurface(page)).skeleton).toBe(true);
        expect((await readSurface(page)).transcript).toBe(false);
      } finally {
        pane.release();
      }
    });
  });
});
