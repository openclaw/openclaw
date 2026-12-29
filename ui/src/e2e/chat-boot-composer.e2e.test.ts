import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Page } from "playwright";
import { assert, expect, it } from "vitest";
import { makeBootRecord } from "../app/bootstrap.test-support.ts";
import {
  controlUiBundledGatewayUrl,
  controlUiSessionUrl,
  createControlUiMockBootstrapConfig,
  installControlUiMockBootstrapDocument,
  installMockGateway,
  type MockGatewayWindow,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { seedChatSettings, splitColumns } from "./chat-layout-fixtures.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Control UI boot composer" });
const sessionKey = "agent:main:boot-composer";
const viewport = { width: 1280, height: 800 };
const landscapeViewport = { width: 932, height: 430 };
const phoneOptions = {
  isMobile: true,
  hasTouch: true,
  userAgent:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
};

async function bootGateway(
  page: Page,
  heldMethods: string[],
  viewer?: string,
  user = viewer,
  paired = false,
) {
  if (viewer) {
    await installControlUiMockBootstrapDocument(
      page,
      createControlUiMockBootstrapConfig({ bootstrapPreferences: { profileId: viewer } }),
    );
  }
  return installMockGateway(page, {
    sessionKey,
    authMethod: paired ? "device-token" : "token",
    presenceUsers: user && !heldMethods.includes("users.self") ? [{ id: user, self: true }] : [],
    sessions: [{ key: sessionKey, kind: "direct", sessionId: "boot-composer-session" }],
    historyMessages: [{ role: "assistant", content: "Earlier reply", timestamp: 1 }],
    heldMethods,
    awaitInitialRoster: false,
  });
}

async function seedDraftOwner(page: Page, owner: string | null, sameScope = false) {
  await page.addInitScript(
    (record) => {
      localStorage.setItem(
        "openclaw.control.bootRecord.v1:" + record.scope,
        JSON.stringify(record),
      );
    },
    makeBootRecord(controlUiBundledGatewayUrl(suite.server.baseUrl), {
      authMethod: "trusted-proxy",
      credential: "",
      profileId: owner,
      recoveryScope: sameScope ? "e2e-recovery-scope" : "previous-scope",
    }),
  );
}

const storedDrafts = (page: Page) =>
  page.evaluate(() =>
    JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)]),
  );

async function leaveAndReturn(page: Page) {
  await page.goto(`${suite.server.baseUrl}favicon.svg`);
  await page.goBack({ waitUntil: "domcontentloaded" });
}

async function connect(gateway: Awaited<ReturnType<typeof installMockGateway>>) {
  await gateway.waitForRequest("connect");
  await gateway.resolveDeferred("connect");
}

suite.define(() => {
  it("expands the clipped cold connection recovery instruction beside the phone draft", async () => {
    await suite.withPage(
      { viewport: { width: 390, height: 844 }, hasTouch: true },
      async ({ page }) => {
        const recoveryKey = "agent:main:thread:boot-recovery";
        const session = { key: recoveryKey, kind: "direct" as const, sessionId: "boot-recovery" };
        const earlierReply = "The conversation is ready.";
        const gateway = await installMockGateway(page, {
          sessionKey: recoveryKey,
          authMethod: "token",
          authMode: "token",
          heldMethods: ["connect"],
          awaitInitialRoster: false,
          presenceUsers: [{ id: "boot-recovery-user", self: true }],
          sessions: [session],
          subscriptionInitialHistory: false,
          methodResponses: {
            "chat.startup": {
              sessionInfo: session,
              sessionId: session.sessionId,
              messages: [{ role: "assistant", content: earlierReply }],
              hasMore: false,
              deltaCursor: "boot-recovery-cursor",
              metadata: { models: [] },
            },
          },
        });
        await page.goto(
          controlUiSessionUrl(suite.server.baseUrl, recoveryKey) + "#token=test-token",
        );
        await gateway.waitForRequest("connect");
        const instruction = "Finishing connection recovery. Try sending again when it is ready.";
        const notice = page.getByRole("alert").filter({ hasText: instruction });
        const text = notice.locator(".agent-chat__composer-status-text");
        await text.waitFor();
        const draft = "Keep this draft while Chat reconnects";
        const composer = page.locator(".agent-chat__composer-combobox textarea");
        await composer.tap();
        await page.keyboard.type(draft);
        expect(await composer.inputValue()).toBe(draft);
        await page.evaluate(() => document.fonts.ready);
        const toggle = notice.getByRole("button", { name: "Show more" });
        await toggle.waitFor();
        expect(await toggle.getAttribute("aria-expanded")).toBe("false");
        expect(await text.textContent()).toBe(instruction);
        const clippedWidth = await text.evaluate(
          (element) => element.scrollWidth - element.clientWidth,
        );

        await text.tap();
        const collapse = notice.getByRole("button", { name: "Show less" });
        await collapse.waitFor();
        expect(await collapse.getAttribute("aria-expanded")).toBe("true");
        const expandedWidth = await text.evaluate(
          (element) => element.scrollWidth - element.clientWidth,
        );
        const composerBox = await composer.boundingBox();
        expect(await composer.evaluate((element) => document.activeElement === element)).toBe(true);

        await collapse.focus();
        await page.keyboard.press("Enter");
        await toggle.waitFor();
        await page.keyboard.press("Space");
        await collapse.waitFor();
        await composer.focus();

        await gateway.resolveDeferred("connect");
        await page.getByText(earlierReply, { exact: true }).waitFor();
        await notice.waitFor({ state: "hidden" });
        expect(await composer.inputValue()).toBe(draft);
        expect(await composer.evaluate((element) => document.activeElement === element)).toBe(true);
        expect(await gateway.getRequests("chat.send")).toEqual([]);
        expect(clippedWidth).toBeGreaterThan(1);
        expect(expandedWidth).toBeLessThanOrEqual(1);
        expect(composerBox!.y + composerBox!.height).toBeLessThanOrEqual(844);
      },
    );
  });

  async function manualDraft(
    queued: boolean,
    source: "document" | "protected" | "unknown",
    user: string,
    outcome: "send" | "review" | "discard",
    unavailable?: string,
  ) {
    await suite.withPage({ viewport }, async ({ page }) => {
      const gateway = await bootGateway(
        page,
        ["connect", "sessions.resolve", ...(unavailable ? ["users.self"] : [])],
        source === "document" ? "reader" : undefined,
        user,
        source === "protected",
      );
      if (source === "protected") {
        await seedDraftOwner(page, "reader");
      }
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      const boot = page.locator("#openclaw-boot-composer");
      const draft = "Review this note after signing in";
      await boot.fill(draft);
      if (queued) {
        await boot.press("Enter");
      }
      await gateway.waitForRequest("connect");
      await gateway.rejectDeferred("connect", {
        code: "UNAUTHORIZED",
        message: "Gateway token required",
        details: { code: "AUTH_TOKEN_MISSING" },
      });
      await page.locator("openclaw-login-gate").waitFor();
      await gateway.deferNext("connect");
      await page.getByLabel("Gateway secret", { exact: true }).fill("synthetic-gateway-secret");
      await page.getByRole("button", { name: "Connect", exact: true }).click();
      const signIn = await gateway.waitForRequest("connect", { after: 1 });
      expect(signIn.params).toMatchObject({
        auth: { token: "synthetic-gateway-secret", password: "synthetic-gateway-secret" },
      });
      expect(await gateway.getRequests("chat.send")).toEqual([]);
      await gateway.resolveDeferred("connect");
      if (unavailable) {
        await gateway.waitForRequest("users.self");
        expect(await gateway.getRequests("chat.send")).toEqual([]);
        await gateway.rejectDeferred("users.self", {
          code: unavailable,
          message: "Profile unavailable",
        });
      }
      await gateway.waitForRequest("sessions.resolve");
      expect(await gateway.getRequests("chat.send")).toEqual([]);
      await gateway.resolveDeferred("sessions.resolve");
      const composer = page.locator(".agent-chat__composer-combobox textarea");
      await composer.waitFor();
      if (outcome === "send") {
        await gateway.waitForRequest("chat.send");
      }
      await expect.poll(() => composer.inputValue()).toBe(outcome === "review" ? draft : "");
      expect(await gateway.getRequests("chat.send")).toMatchObject(
        outcome === "send" ? [{ params: { sessionKey, message: draft } }] : [],
      );
    });
  }

  it.each([false, true])(
    "keeps an unknown-owner draft after manual sign-in (queued: %s)",
    (queued) => manualDraft(queued, "unknown", "reader", "review"),
  );

  it.each(["document", "protected"] as const)(
    "restores unsent text after manual sign-in matches the %s owner",
    (source) => manualDraft(false, source, "reader", "review"),
  );
  it.each(["document", "protected"] as const)(
    "sends once after manual sign-in matches the %s owner",
    (source) => manualDraft(true, source, "reader", "send"),
  );
  it.each(["document", "protected"] as const)(
    "discards queued text after manual sign-in changes the %s owner",
    (source) => manualDraft(true, source, "other", "discard"),
  );

  it.each(["FORBIDDEN", "INVALID_REQUEST"])(
    "keeps a document owner's draft out of an unconfirmed account after %s",
    (code) => manualDraft(true, "document", "other", "discard", code),
  );

  it("accepts typing before the Gateway and route are ready, then sends Enter once", async () => {
    await suite.withPage({ viewport }, async ({ page }) => {
      const gateway = await bootGateway(page, ["connect", "sessions.resolve"], "reader");
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey), {
        waitUntil: "domcontentloaded",
      });
      const boot = page.locator("#openclaw-boot-composer");
      await boot.waitFor({ state: "visible" });
      expect(await boot.evaluate((el) => el === document.activeElement)).toBe(false);
      const routeFrame = page.locator(".lazy-view-state--route #openclaw-boot-composer");
      await routeFrame.waitFor({ state: "visible" });
      await boot.click();
      await page.locator(".loading-skeleton__composer").first().waitFor({ state: "visible" });
      expect(await page.locator(".connect-splash__status").count()).toBe(0);
      await page.keyboard.type("Ship the boot ");

      await gateway.waitForRequest("connect");
      await gateway.resolveDeferred("connect");
      await page.keyboard.type("composer");
      await page.keyboard.press("Enter");
      expect(await routeFrame.inputValue()).toBe("Ship the boot composer");
      expect(await routeFrame.getAttribute("data-submit-queued")).toBe("");
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);

      await gateway.waitForRequest("sessions.resolve");
      await gateway.resolveDeferred("sessions.resolve");
      const send = await gateway.waitForRequest("chat.send");
      expect(send.params).toMatchObject({ sessionKey, message: "Ship the boot composer" });
      const composer = page.locator(".agent-chat__composer-combobox textarea");
      await expect.poll(() => composer.inputValue()).toBe("");
      expect(await page.locator("#openclaw-boot-composer").count()).toBe(0);
      expect(await composer.evaluate((el) => el === document.activeElement)).toBe(true);
      expect(await gateway.getRequests("chat.send")).toHaveLength(1);
    });
  });

  it("retires an empty startup field when a different account connects before the chat opens", async () => {
    await suite.withPage({ viewport }, async ({ page }) => {
      const gateway = await bootGateway(page, ["connect", "sessions.resolve"], "reader", "other");
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      const boot = page.locator("#openclaw-boot-composer");
      expect(await boot.inputValue()).toBe("");
      await connect(gateway);
      await gateway.waitForRequest("sessions.resolve");
      expect(await boot.count()).toBe(0);
      await gateway.resolveDeferred("sessions.resolve");
      const editor = page.locator(".agent-chat__composer-combobox textarea");
      await editor.fill("New account's note");
      expect(await editor.inputValue()).toBe("New account's note");
      expect(await gateway.getRequests("chat.send")).toEqual([]);
    });
  });

  it.each([
    { action: "Enter", viewer: "reader", user: "other", outcome: "discard" },
    { action: "Enter", viewer: "reader", user: "other", outcome: "discard", delayed: true },
    { action: "Enter", viewer: "reader", user: "reader", outcome: "send", delayed: true },
    { action: "Queue send", viewer: "reader", user: "other", outcome: "discard" },
    { action: "Enter", viewer: undefined, user: "reader", outcome: "review" },
    { action: "Queue send", viewer: undefined, user: "reader", outcome: "review" },
    { action: "Queue send", viewer: "reader", user: "reader", outcome: "send" },
    {
      action: "queue with stale cache",
      viewer: "reader",
      owner: "previous",
      user: "reader",
      outcome: "send",
    },
    { action: "Enter", owner: "reader", user: "reader", outcome: "send" },
    { action: "Enter", owner: null, user: "reader", sameScope: true, outcome: "review" },
    {
      action: "Enter",
      owner: "reader",
      user: "other",
      outcome: "discard",
      delayed: true,
      denied: true,
    },
    { action: "Queue send", owner: "reader", user: "reader", outcome: "send", delayed: true },
    { action: "Queue send", owner: "reader", user: "other", outcome: "discard", delayed: true },
    {
      action: "Queue send",
      owner: "reader",
      user: "other",
      outcome: "discard",
      delayed: true,
      sameScope: true,
    },
    {
      action: "Queue send",
      owner: "reader",
      user: "reader",
      outcome: "review",
      delayed: true,
      sameScope: true,
      denied: true,
    },
    { action: "start during pairing", viewer: "reader", user: "reader", outcome: "send" },
    { action: "cancel", viewer: "reader", user: "reader", outcome: "review" },
    { action: "edit", viewer: "reader", user: "reader", outcome: "review" },
  ])(
    "cold pairing: $action as $viewer, saved $owner, connected as $user → $outcome (delayed: $delayed, same scope: $sameScope)",
    async ({ action, viewer, owner, user, outcome, delayed, sameScope, denied }) => {
      await suite.withPage({ viewport }, async ({ page }) => {
        const held = ["connect", "sessions.resolve"];
        if (delayed) {
          held.push("users.self");
        }
        const gateway = await bootGateway(page, held, viewer, user, owner !== undefined && !viewer);
        if (owner !== undefined) {
          await seedDraftOwner(page, owner, sameScope);
        }
        const boot = page.locator("#openclaw-boot-composer");
        const draft = "Review the itinerary";
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        if (action !== "start during pairing") {
          await boot.fill(draft);
        }
        if (action === "Enter") {
          await boot.press("Enter");
        }
        const { params } = await gateway.waitForRequest("connect");
        assert(isRecord(params) && isRecord(params.device) && typeof params.device.id === "string");
        const pair = { requestId: "pairing", deviceId: params.device.id };
        await gateway.rejectDeferred("connect", {
          code: "NOT_PAIRED",
          message: "Pairing required",
          details: {
            ...pair,
            code: "PAIRING_REQUIRED",
            waitForResolution: true,
            pauseReconnect: false,
          },
        });
        const button = (name: string) => page.getByRole("button", { name, exact: true });
        if (action === "start during pairing") {
          await button("Check now").waitFor();
          expect(await button("Queue send").count()).toBe(1);
          expect(await button("Queue send").isDisabled()).toBe(true);
          await boot.fill(draft);
        }
        if (action !== "Enter") {
          await button("Queue send").click();
        }
        await button("Cancel queued send").waitFor();
        if (action === "cancel") {
          await button("Cancel queued send").click();
        } else if (action === "edit") {
          await boot.fill("New itinerary");
        }
        expect(await gateway.getRequests("chat.send")).toEqual([]);
        await gateway.deferNext("connect");
        await gateway.emitGatewayEvent("device.pair.resolved", {
          ...pair,
          decision: "approved",
          ts: Date.now(),
        });
        await gateway.waitForRequest("connect", { after: 1 });
        await gateway.resolveDeferred("connect");
        await gateway.waitForRequest("sessions.resolve");
        expect(await gateway.getRequests("chat.send")).toEqual([]);
        if (owner && outcome === "send") {
          expect(await boot.count()).toBe(1);
          expect(await boot.inputValue()).toBe(draft);
        }
        if (outcome === "discard" && !delayed) {
          expect(await boot.count()).toBe(0);
        }
        await gateway.resolveDeferred("sessions.resolve");
        if (delayed) {
          await gateway.waitForRequest("users.self");
          expect(await boot.inputValue()).toBe(draft);
          expect(await gateway.getRequests("chat.send")).toEqual([]);
          if (denied) {
            await gateway.rejectDeferred("users.self", {
              code: "FORBIDDEN",
              message: "Profile unavailable",
            });
          } else {
            await gateway.resolveDeferred("users.self", {
              profile: { id: user, displayName: user, emails: [], updatedAt: 1 },
            });
          }
        }
        const composer = page.locator(".agent-chat__composer-combobox textarea");
        await composer.waitFor();
        const text = action === "edit" ? "New itinerary" : draft;
        if (outcome === "send") {
          await gateway.waitForRequest("chat.send");
        }
        await expect.poll(() => composer.inputValue()).toBe(outcome === "review" ? text : "");
        expect(await gateway.getRequests("chat.send")).toMatchObject(
          outcome === "send" ? [{ params: { sessionKey, message: draft } }] : [],
        );
        if (outcome === "review") {
          await composer.press("Enter");
          await gateway.waitForRequest("chat.send");
          expect(await gateway.getRequests("chat.send")).toMatchObject([
            { params: { sessionKey, message: text } },
          ]);
        }
      });
    },
  );

  it.each([
    { name: "desktop", options: { viewport, isMobile: false } },
    { name: "phone", options: { ...phoneOptions, viewport: { width: 390, height: 844 } } },
    { name: "phone landscape", options: { ...phoneOptions, viewport: landscapeViewport } },
    { name: "small phone", options: { ...phoneOptions, viewport: { width: 568, height: 320 } } },
    ...["connect", "sessions.resolve"].map((pendingScrollAt) => ({
      name: `phone landscape, pending scroll at ${pendingScrollAt}`,
      options: { ...phoneOptions, viewport: landscapeViewport },
      pendingScrollAt,
    })),
  ])(
    "keeps an unsent draft, its focus and its frame still when the session opens ($name)",
    async (scenario) => {
      const { options } = scenario;
      const pendingScrollAt = "pendingScrollAt" in scenario ? scenario.pendingScrollAt : null;
      const heldMethod = pendingScrollAt ?? "connect";
      await suite.withPage(options, async ({ page }) => {
        const gateway = await bootGateway(page, [heldMethod]);
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey), {
          waitUntil: "domcontentloaded",
        });
        await page.locator("#openclaw-boot-shell").waitFor({ state: "detached" });
        const boot = page.locator("#openclaw-boot-composer");
        await boot.waitFor({ state: "visible" });
        expect(await boot.evaluate((el) => el === document.activeElement)).toBe(false);
        if (options.isMobile) {
          await boot.tap();
        } else {
          await boot.click();
        }
        await expect.poll(() => boot.evaluate((el) => el === document.activeElement)).toBe(true);
        const text =
          options.isMobile && options.viewport.width > options.viewport.height
            ? "First line\nSecond line\nThird line\nFourth line"
            : "Draft, not yet sent, long enough to wrap onto another line of the composer";
        await page.keyboard.type(text);
        await page.keyboard.press(options.isMobile ? "Enter" : "Shift+Enter");
        await page.keyboard.type("second line");
        for (let index = 0; index < "line".length; index += 1) {
          await page.keyboard.press("ArrowLeft");
        }
        const geometry = (selector: string) =>
          page.locator(selector).evaluate((element) => {
            const box = element.getBoundingClientRect();
            const editor = element.querySelector("textarea")!;
            const style = getComputedStyle(editor);
            const origin = editor.getBoundingClientRect();
            return [
              box.x,
              box.y,
              box.width,
              box.height,
              origin.x + Number.parseFloat(style.paddingLeft) - editor.scrollLeft,
              origin.y + Number.parseFloat(style.paddingTop) - editor.scrollTop,
              editor.scrollTop,
            ].map(Math.round);
          });
        const before = await geometry(".loading-skeleton__composer:has(#openclaw-boot-composer)");
        await gateway.waitForRequest(heldMethod);
        if (pendingScrollAt) {
          expect(before[6]).toBeGreaterThan(0);
          await boot.evaluate(async (element) => {
            await new Promise<void>((resolve) => {
              element.addEventListener("scroll", () => resolve(), { once: true });
              element.scrollTop = 0;
            });
          });
        }
        await page.evaluate(
          ({ heldMethod: method, scrollTop }) => {
            if (scrollTop !== null) {
              document.getElementById("openclaw-boot-composer")!.scrollTop = scrollTop;
            }
            const frames: string[] = [];
            Reflect.set(window, "__bootComposerFrames", frames);
            const sample = () => {
              const editors = document.querySelectorAll(
                "#openclaw-boot-composer, .agent-chat__composer-combobox textarea",
              );
              const editor = editors[0] as HTMLTextAreaElement | undefined;
              const host = editor?.closest(".loading-skeleton__composer, .agent-chat__input");
              const box = host?.getBoundingClientRect();
              frames.push(
                editors.length === 1 && box
                  ? JSON.stringify([
                      ...[box.x, box.y, box.width, box.height, editor!.scrollTop].map(Math.round),
                      editor!.value.length,
                    ])
                  : `editors:${editors.length}`,
              );
              if (frames.length < 90) {
                requestAnimationFrame(sample);
              }
            };
            requestAnimationFrame(sample);
            (window as MockGatewayWindow).openclawControlUiE2eGateway!.resolveDeferred(method);
          },
          { heldMethod, scrollTop: pendingScrollAt ? before[6]! : null },
        );
        const composer = page.locator(".agent-chat__composer-combobox textarea");
        const draft = `${text}\nsecond line`;
        await expect.poll(() => composer.inputValue()).toBe(draft);
        expect(await geometry(".agent-chat__input")).toEqual(before);
        await page.waitForFunction(
          () => (Reflect.get(window, "__bootComposerFrames") as string[]).length >= 90,
        );
        const frames = new Set(
          (await page.evaluate(() => Reflect.get(window, "__bootComposerFrames"))) as string[],
        );
        expect([...frames]).toEqual([
          JSON.stringify([...before.slice(0, 4), before[6], draft.length]),
        ]);
        expect(await composer.evaluate((el) => el === document.activeElement)).toBe(true);
        await page.keyboard.type("!");
        expect(await composer.inputValue()).toBe(`${text}\nsecond !line`);
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      });
    },
  );

  it("keeps one copy of an untouched restored draft and both texts once it is edited", async () => {
    await suite.withPage(
      { ...phoneOptions, viewport: { width: 390, height: 844 } },
      async ({ page }) => {
        const gateway = await bootGateway(page, ["connect"]);
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey), {
          waitUntil: "domcontentloaded",
        });
        await connect(gateway);
        const boot = page.locator("#openclaw-boot-composer");
        const composer = page.locator(".agent-chat__composer-combobox textarea");
        await composer.tap();
        await boot.waitFor({ state: "detached" });
        await page.keyboard.type("Buy oat milk");
        await expect.poll(() => storedDrafts(page)).toContain("Buy oat milk");

        for (let reopening = 0; reopening < 2; reopening += 1) {
          await leaveAndReturn(page);
          expect(await boot.inputValue()).toBe("Buy oat milk");
          await connect(gateway);
          await boot.waitFor({ state: "detached" });
          await expect.poll(() => composer.inputValue()).toBe("Buy oat milk");
        }

        await leaveAndReturn(page);
        expect(await boot.inputValue()).toBe("Buy oat milk");
        await boot.tap();
        await page.keyboard.press("End");
        await page.keyboard.type(" and eggs");
        await connect(gateway);
        await boot.waitFor({ state: "detached" });
        await expect.poll(() => composer.inputValue()).toBe("Buy oat milk\nBuy oat milk and eggs");
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      },
    );
  });

  it("keeps both texts when an older history entry restores a different draft", async () => {
    await suite.withPage({ viewport }, async ({ page }) => {
      await bootGateway(page, []);
      const chatUrl = controlUiSessionUrl(suite.server.baseUrl, sessionKey);
      const composer = page.locator(".agent-chat__composer-combobox textarea");
      await page.goto(chatUrl);
      await composer.fill("Buy oat milk and eggs");
      await expect.poll(() => storedDrafts(page)).toContain("Buy oat milk and eggs");
      await page.goto(`${suite.server.baseUrl}favicon.svg`);
      await page.goto(chatUrl);
      await expect.poll(() => composer.inputValue()).toBe("Buy oat milk and eggs");
      await composer.fill("Buy oat milk");
      await expect.poll(() => storedDrafts(page)).not.toContain("Buy oat milk and eggs");

      await page.goBack();
      await page.goBack({ waitUntil: "domcontentloaded" });
      await expect.poll(() => composer.inputValue()).toBe("Buy oat milk\nBuy oat milk and eggs");
    });
  });

  it("keeps each split pane's draft in its own chat when the browser restores the page", async () => {
    await suite.withPage({ viewport: { width: 1600, height: 900 } }, async ({ page }) => {
      const rows = ["alpha", "beta"].map((name, index) =>
        createControlUiSessionRow(`agent:main:${name}`, name, index + 1),
      );
      await seedChatSettings(page, suite.server.baseUrl, {
        chatSplitLayout: splitColumns(rows, 1),
      });
      const gateway = await installMockGateway(page, {
        sessionKey: rows[1]!.key,
        sessions: rows,
        heldMethods: ["connect"],
        awaitInitialRoster: false,
      });
      await page.goto(`${suite.server.baseUrl}chat/main/beta`, { waitUntil: "domcontentloaded" });
      await connect(gateway);
      const composers = page.locator(
        'openclaw-chat-pane[aria-hidden="false"] .agent-chat__composer-combobox textarea',
      );
      await expect.poll(() => composers.count()).toBe(2);
      await composers.nth(0).fill("For alpha");
      await composers.nth(1).fill("For beta");
      await expect
        .poll(() => storedDrafts(page))
        .toMatch(/For alpha.*For beta|For beta.*For alpha/u);

      await leaveAndReturn(page);
      expect(await page.locator("#openclaw-boot-composer").inputValue()).toBe("For beta");
      await connect(gateway);
      await expect.poll(() => composers.count()).toBe(2);
      await page.locator("#openclaw-boot-composer").waitFor({ state: "detached" });
      await expect
        .poll(() =>
          composers.evaluateAll((nodes) =>
            nodes.map((node) => (node as HTMLTextAreaElement).value),
          ),
        )
        .toEqual(["For alpha", "For beta"]);
    });
  });

  it("leaves another chat's draft behind when the browser restores the chat opened after it", async () => {
    await suite.withPage({ viewport }, async ({ page }) => {
      const rows = ["alpha", "beta"].map((name, index) =>
        createControlUiSessionRow(`agent:main:${name}`, name, index + 1),
      );
      const gateway = await installMockGateway(page, {
        sessionKey: rows[0]!.key,
        sessions: rows,
        heldMethods: ["connect"],
        awaitInitialRoster: false,
      });
      await page.goto(`${suite.server.baseUrl}chat/main/alpha`, { waitUntil: "domcontentloaded" });
      await connect(gateway);
      const composer = page.locator(
        'openclaw-chat-pane[aria-hidden="false"] .agent-chat__composer-combobox textarea',
      );
      await composer.fill("For alpha");
      await expect.poll(() => storedDrafts(page)).toContain("For alpha");
      await page.locator('a[href$="/chat/main/beta"]').first().click();
      await page.waitForURL("**/chat/main/beta");
      await expect.poll(() => composer.inputValue()).toBe("");
      await composer.fill("For beta");
      await expect.poll(() => storedDrafts(page)).toContain("For beta");

      await leaveAndReturn(page);
      expect(await page.locator("#openclaw-boot-composer").inputValue()).toBe("For beta");
      await connect(gateway);
      await composer.waitFor({ state: "visible" });
      await page.locator("#openclaw-boot-composer").waitFor({ state: "detached" });
      await expect.poll(() => composer.inputValue()).toBe("For beta");
      await page.locator('a[href$="/chat/main/alpha"]').first().click();
      await expect.poll(() => composer.inputValue()).toBe("For alpha");
    });
  });

  it("drops an empty early composer when the route cannot open", async () => {
    await suite.withPage({ viewport }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        mainSessionKey: "agent:main:main",
        heldMethods: ["connect"],
        awaitInitialRoster: false,
      });
      await page.goto(`${suite.server.baseUrl}chat/main/deadbeef`, {
        waitUntil: "domcontentloaded",
      });
      await page.locator("#openclaw-boot-composer").waitFor({ state: "visible" });
      await gateway.waitForRequest("connect");
      await gateway.resolveDeferred("connect");
      await page.locator(".session-route-not-found").waitFor({ state: "visible" });
      expect(await page.locator("#openclaw-boot-composer").count()).toBe(0);
    });
  });

  it("never sends early input to a session the route cannot open", async () => {
    await suite.withPage({ viewport }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        mainSessionKey: "agent:main:main",
        heldMethods: ["connect"],
        awaitInitialRoster: false,
      });
      await page.goto(`${suite.server.baseUrl}chat/main/deadbeef`, {
        waitUntil: "domcontentloaded",
      });
      await page.locator("#openclaw-boot-composer").click();
      const original = await page.locator("#openclaw-boot-composer").elementHandle();
      await page.keyboard.type("Send this only if the session opens");
      await page.keyboard.press("Enter");
      await gateway.waitForRequest("connect");
      await gateway.resolveDeferred("connect");
      const missing = page.locator(".session-route-not-found");
      await missing.waitFor({ state: "visible" });
      const retained = page.locator("#openclaw-boot-composer");
      await retained.waitFor({ state: "visible" });
      const [frameWidth, contentWidth] = await retained.evaluate((element) => {
        const frame = element.closest(".lazy-view-state--route")!.getBoundingClientRect();
        const content = element.closest<HTMLElement>(".content--chat")!;
        const style = getComputedStyle(content);
        return [
          frame.width,
          content.clientWidth -
            Number.parseFloat(style.paddingLeft) -
            Number.parseFloat(style.paddingRight),
        ];
      });
      expect(frameWidth).toBeCloseTo(contentWidth, 0);
      expect(await original?.evaluate((element) => element.isConnected)).toBe(true);
      expect(await retained.inputValue()).toBe("Send this only if the session opens");
      expect(
        await retained.evaluate(async (element) => {
          let intercepted = 0;
          for (let frame = 0; frame < 120; frame += 1) {
            await new Promise(requestAnimationFrame);
            const box = element.getBoundingClientRect();
            if (
              document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) !== element
            ) {
              intercepted += 1;
            }
          }
          return intercepted;
        }),
      ).toBe(0);
      await retained.fill("");
      expect(await retained.inputValue()).toBe("");
      await retained.fill("Still only for the original session");
      await missing.getByRole("button", { name: "Go to main session" }).click();
      const composer = page.locator(".agent-chat__composer-combobox textarea");
      await composer.waitFor({ state: "visible" });
      expect(await composer.inputValue()).toBe("");
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    });
  });
});
