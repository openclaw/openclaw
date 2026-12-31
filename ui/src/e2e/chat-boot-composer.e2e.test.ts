import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Page } from "playwright";
import { assert, expect, it, onTestFinished } from "vitest";
import { CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE } from "../../../src/gateway/control-ui-bootstrap-contract.js";
import { escapeHtml } from "../../../src/shared/html-escape.js";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import {
  controlUiSessionUrl,
  createControlUiMockBootstrapConfig,
  installControlUiMockBootstrapDocument,
  installMockGateway,
  type MockGatewayControls,
  type MockGatewayWindow,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { seedChatSettings, splitColumns } from "./chat-layout-fixtures.test-support.ts";
import { twoFrames } from "./chat-presentation.test-support.ts";
import { controlUiE2eBuiltModuleRequest } from "./control-ui-built-module.test-support.ts";
import {
  createControlUiE2eSuite,
  holdModuleResponse,
} from "./control-ui-e2e-suite.test-support.ts";
import { waitForCommittedComposerDraft } from "./settle.test-support.ts";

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

const viewerConfig = () =>
  createControlUiMockBootstrapConfig({ bootstrapPreferences: { profileId: "demo" } });

async function bootGateway(
  page: Page,
  heldMethods: string[],
  identified = false,
  initialSessionKey = sessionKey,
) {
  if (identified) {
    await installControlUiMockBootstrapDocument(page, viewerConfig());
  }
  return installMockGateway(page, {
    sessionKey: initialSessionKey,
    presenceUsers:
      identified && !heldMethods.includes("users.self") ? [{ id: "demo", self: true }] : [],
    sessions: [
      { key: initialSessionKey, kind: "direct", sessionId: "boot-composer-session" },
      createControlUiSessionRow("agent:main:other", "Other chat", 1),
    ],
    historyMessages: [{ role: "assistant", content: "Earlier reply", timestamp: 1 }],
    heldMethods,
    awaitInitialRoster: false,
  });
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

async function enterBootDraft(page: Page, draft: string) {
  const boot = page.locator("#openclaw-boot-composer");
  await boot.fill(draft);
  await boot.press("Enter");
  const pane = page.locator('openclaw-chat-pane[aria-hidden="false"]');
  return { boot, pane, composer: pane.locator(".agent-chat__composer-combobox textarea") };
}

async function retryProfile(gateway: MockGatewayControls) {
  await gateway.deferNext("users.self");
  await gateway.rejectDeferred("users.self", {
    code: "UNAVAILABLE",
    message: "Profile unavailable",
    retryable: true,
  });
}

function expectDraftAccount(page: Page, account: "matched" | "unknown" | "changed") {
  return expect
    .poll(() => evaluateControlUiContext(page, (ctx) => ctx.bootDraftAccount))
    .toBe(account);
}

const draftSend = (message: string) => [{ params: { sessionKey, message } }];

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

  it.each([
    ["direct", "confirmed"],
    ["paired", "confirmed"],
    ["automatic", "confirmed"],
    ["manual", "confirmed"],
    ["direct", "match"],
    ["direct", "mismatch"],
    ["direct", "forbidden"],
    ["manual", "failed"],
    ["direct", "unknown"],
    ["manual", "match"],
    ["manual", "mismatch"],
    ["manual", "unknown"],
    ["automatic", "unknown"],
    ["direct", "edit"],
    ["direct", "clear"],
    ["direct", "retry-enter"],
    ["direct", "append"],
    ["direct", "append-mismatch"],
    ["direct", "back"],
    ["direct", "reload"],
    ["direct", "replace"],
    ["direct", "erase"],
    ["direct", "switch"],
    ["direct", "redirect"],
    ["paired", "match"],
    ["paired", "mismatch"],
    ["paired", "unknown"],
  ] as const)("hands off startup input on %s sign-in (%s)", async (mode, action) => {
    await suite.withPage({ viewport }, async ({ page }) => {
      await page.clock.install();
      const automatic = mode === "automatic";
      const base = automatic ? "https://demo.example.test/" : suite.server.baseUrl;
      if (automatic) {
        await page.route(base + "**", async (route) => {
          const url = route.request().url().replace(base, suite.server.baseUrl);
          const response = await route.fetch({ url });
          if (action === "unknown" || !route.request().isNavigationRequest()) {
            return route.fulfill({ response });
          }
          const config = escapeHtml(JSON.stringify(viewerConfig()));
          const html = `<html ${CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE}="${config}"`;
          await route.fulfill({ response, body: (await response.text()).replace("<html", html) });
        });
        await page.route(base + ".well-known/openclaw/browser-bootstrap", (route) =>
          route.fulfill({ json: { bootstrapToken: "demo-bootstrap", bootstrapProfile: "owner" } }),
        );
      }
      const gateway = await bootGateway(
        page,
        ["connect", "sessions.resolve", "users.self"],
        !automatic && action !== "unknown",
      );
      await page.goto(controlUiSessionUrl(base, sessionKey));
      if (action === "reload") {
        await page.reload();
      }
      const draft = "Review the itinerary";
      const { boot, pane, composer } = await enterBootDraft(page, draft);
      expect(await boot.getAttribute("data-submit-queued")).toBe("");
      const edited = action === "edit" || action === "reload";
      const earlyText = edited ? "New itinerary" : action === "clear" ? "" : draft;
      if (earlyText !== draft) {
        await boot.fill(earlyText);
        expect(await boot.getAttribute("data-submit-queued")).toBeNull();
      }
      const { params } = await gateway.waitForRequest("connect");
      if (mode === "paired") {
        assert(isRecord(params) && isRecord(params.device) && typeof params.device.id === "string");
        const pair = { requestId: "pairing", deviceId: params.device.id };
        await gateway.deferNext("connect");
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
        await page.getByRole("button", { name: "Check now" }).waitFor();
        expect(await boot.inputValue()).toBe(draft);
        await gateway.emitGatewayEvent("device.pair.resolved", {
          ...pair,
          decision: "approved",
          ts: Date.now(),
        });
        await gateway.waitForRequest("connect", { after: 1 });
      } else if (mode !== "direct") {
        await gateway.deferNext("connect");
        await gateway.rejectDeferred("connect", {
          code: "INVALID_REQUEST",
          message: "Gateway token required",
          details: { code: "AUTH_TOKEN_MISSING" },
        });
        if (!automatic) {
          await page.getByLabel("Gateway secret", { exact: true }).fill("demo-secret");
          await page.getByRole("button", { name: "Connect", exact: true }).click();
        }
        const retry = await gateway.waitForRequest("connect", { after: 1 });
        expect(retry.params).toMatchObject({
          auth: automatic ? { bootstrapToken: "demo-bootstrap" } : { token: "demo-secret" },
        });
      }
      await gateway.resolveDeferred("connect");
      await gateway.waitForRequest("users.self");
      const confirmed = action === "confirmed";
      if (!confirmed) {
        await retryProfile(gateway);
      }
      const switchChat = () =>
        evaluateControlUiContext(page, (ctx) =>
          ctx.replace("chat", { pathname: "/chat/main/other" }),
        );
      await gateway.waitForRequest("sessions.resolve");
      if (action === "retry-enter") {
        await expect.poll(() => boot.getAttribute("data-submit-queued")).toBeNull();
        expect(await boot.isEditable()).toBe(true);
        await boot.press("Enter");
        expect(await boot.getAttribute("data-submit-queued")).toBeNull();
        expect(await gateway.getRequests("chat.send")).toEqual([]);
      }
      if (action === "redirect") {
        await switchChat();
        await page.waitForURL("**/chat/main/other");
      }
      await gateway.resolveDeferred("sessions.resolve");
      await page.getByText("Earlier reply", { exact: true }).waitFor();
      if (!confirmed) {
        await page.clock.fastForward(30_000);
        await gateway.waitForRequest("users.self", { after: 1 });
      }
      expect(await gateway.getRequests("chat.send")).toEqual([]);
      expect(await composer.inputValue()).toBe(action === "redirect" ? "" : earlyText);
      if (action === "append" || action === "append-mismatch" || action === "back") {
        expect(await composer.evaluate((el) => el === document.activeElement)).toBe(true);
        await page.keyboard.type(" for Friday");
        expect(await composer.inputValue()).toBe(`${draft} for Friday`);
        await retryProfile(gateway);
        await page.clock.fastForward(60_000);
        await gateway.waitForRequest("users.self", { after: 2 });
        await page.keyboard.type(" morning");
        expect(await composer.inputValue()).toBe(`${draft} for Friday morning`);
        await composer.press("Enter");
        expect(
          await pane.evaluate(
            (el: HTMLElement & { state: { chatMessage: string } }) => el.state.chatMessage,
          ),
        ).toBe("");
        expect(await storedDrafts(page)).not.toContain(draft);
        expect(JSON.stringify(await gateway.getRequests())).not.toContain(draft);
        expect(await gateway.getRequests("chat.send")).toEqual([]);
        if (action === "back") {
          await leaveAndReturn(page);
          expect(await boot.inputValue()).toBe("");
          return;
        }
        if (action === "append-mismatch") {
          await composer.dispatchEvent("compositionstart");
        }
      }
      if (action === "switch") {
        await switchChat();
      }
      if (action === "switch" || action === "redirect") {
        await expect
          .poll(() => evaluateControlUiContext(page, (ctx) => ctx.gateway.snapshot.sessionKey))
          .toBe("agent:main:other");
        await composer.waitFor();
      }
      if (action === "replace" || action === "erase") {
        await composer.fill("Keep the new note");
        if (action === "erase") {
          await composer.fill("");
        }
      }
      if (action === "failed" || action === "forbidden") {
        await gateway.rejectDeferred("users.self", {
          code: action === "failed" ? "INVALID_REQUEST" : "FORBIDDEN",
          message: "Cannot confirm the viewer",
        });
        await expectDraftAccount(page, "unknown");
        expect(await boot.count()).toBe(0);
        expect(await composer.inputValue()).toBe("");
        expect(await gateway.getRequests("chat.send")).toEqual([]);
        return;
      }
      const id = action === "mismatch" || action === "append-mismatch" ? "demo-other" : "demo";
      await gateway.resolveDeferred("users.self", {
        profile: { id, displayName: id, emails: [], updatedAt: 1 },
      });
      await expect
        .poll(() => evaluateControlUiContext(page, (ctx) => ctx.gateway.snapshot.selfUser?.id))
        .toBe(id);
      if (confirmed) {
        await gateway.waitForRequest("chat.send");
      } else {
        await page.clock.fastForward(3_000);
      }
      const text =
        action === "replace"
          ? "Keep the new note"
          : action === "append"
            ? `${draft} for Friday morning`
            : edited || action === "unknown" || action === "match" || action === "retry-enter"
              ? earlyText
              : "";
      await expect.poll(() => composer.inputValue()).toBe(text);
      const sends = await gateway.getRequests("chat.send");
      expect(sends).toMatchObject(confirmed ? draftSend(draft) : []);
      if (action === "retry-enter") {
        await composer.press("Enter");
        await gateway.waitForRequest("chat.send");
        expect(await gateway.getRequests("chat.send")).toMatchObject(draftSend(draft));
      }
      if (action === "append-mismatch") {
        await composer.press("Control+z");
        expect(await composer.inputValue()).toBe("");
        expect(await storedDrafts(page)).not.toContain(draft);
      }
      if (automatic) {
        await page.unrouteAll({ behavior: "wait" });
      }
    });
  });

  it.each(["demo", "demo-other"])(
    "keeps first-paint edits private through a profile retry on reload (viewer: %s)",
    async (id) => {
      await suite.withPage({ viewport }, async ({ page }) => {
        await page.clock.install();
        const gateway = await bootGateway(
          page,
          ["connect", "sessions.resolve", "users.self"],
          true,
        );
        const profile = (viewer: string) => ({
          profile: { id: viewer, displayName: viewer, emails: [], updatedAt: 1 },
        });
        const changed = id !== "demo";
        const draft = "Check the itinerary";
        const url = controlUiSessionUrl(suite.server.baseUrl, sessionKey);
        await page.goto(changed ? url + "#token=test-token" : url);
        const saved = "Private notes from the previous sign-in";
        if (changed) {
          await connect(gateway);
          await gateway.waitForRequest("users.self");
          await gateway.resolveDeferred("users.self", profile("demo"));
          await gateway.waitForRequest("sessions.resolve");
          await gateway.resolveDeferred("sessions.resolve");
          await page.locator(".agent-chat__composer-combobox textarea").fill(saved);
          await waitForCommittedComposerDraft(
            page,
            `chat:v3:${sessionKey}\u0000agent:main`,
            saved,
            0,
          );
          await expect
            .poll(() =>
              page.evaluate(() =>
                Object.entries(localStorage)
                  .filter(([key]) => key.startsWith("openclaw.control.bootRecord.v1:"))
                  .map(([, raw]) => JSON.parse(raw)),
              ),
            )
            .toContainEqual(
              expect.objectContaining({ profileId: "demo", recoveryScope: "e2e-recovery-scope" }),
            );
          await page.addInitScript(
            ({ privateText, startup }) => {
              requestAnimationFrame(function sample() {
                const fields = [...document.querySelectorAll("textarea")];
                const shown = fields.some(
                  (field) =>
                    field.value.includes(privateText) ||
                    (field.id !== "openclaw-boot-composer" && field.value.includes(startup)),
                );
                Reflect.set(window, "privateDraftShown", shown);
                if (!shown) {
                  requestAnimationFrame(sample);
                }
              });
            },
            { privateText: saved, startup: draft },
          );
        }
        const hello = changed
          ? await evaluateControlUiContext(page, (ctx) => ctx.gateway.snapshot.hello)
          : null;
        const entry = await holdModuleResponse(
          page,
          controlUiE2eBuiltModuleRequest("ui/src/main.ts"),
        );
        onTestFinished(entry.release);
        await page.reload({ waitUntil: "commit" });
        await entry.request;
        expect(await page.locator("#openclaw-boot-composer").inputValue()).toBe("");
        const { boot, composer } = await enterBootDraft(page, draft);
        expect(await boot.getAttribute("data-submit-queued")).toBe("");
        expect(await gateway.getRequests("connect")).toEqual([]);
        entry.release();
        await gateway.waitForRequest("connect");
        if (changed) {
          assert(hello?.auth?.recoveryScope);
          await gateway.resolveDeferred("connect", {
            ...hello,
            auth: { ...hello.auth, recoveryScope: "other-account" },
          });
        } else {
          await gateway.resolveDeferred("connect");
        }
        await gateway.waitForRequest("users.self");
        await retryProfile(gateway);
        await gateway.waitForRequest("sessions.resolve");
        await gateway.resolveDeferred("sessions.resolve");
        await page.getByText("Earlier reply", { exact: true }).waitFor();
        await page.clock.fastForward(30_000);
        await gateway.waitForRequest("users.self", { after: 1 });
        if (changed) {
          expect(await composer.inputValue()).toBe("");
          expect(await page.evaluate(() => Reflect.get(window, "privateDraftShown"))).toBe(false);
        } else {
          expect(await composer.inputValue()).toBe(draft);
          await page.keyboard.type(" for Friday");
          expect(await composer.inputValue()).toBe(`${draft} for Friday`);
        }
        expect(await gateway.getRequests("chat.send")).toEqual([]);
        await gateway.resolveDeferred("users.self", profile(id));
        await expectDraftAccount(page, changed ? "changed" : "matched");
        await twoFrames(page);
        expect(await composer.inputValue()).toBe(changed ? "" : `${draft} for Friday`);
        if (changed) {
          expect(await page.evaluate(() => Reflect.get(window, "privateDraftShown"))).toBe(false);
        }
        expect(await gateway.getRequests("chat.send")).toEqual([]);
      });
    },
  );

  it.each(["continuous", "before handoff", "reconnect", "retry"] as const)(
    "keeps a startup command bound to its connection (%s)",
    async (mode) => {
      await suite.withPage({ viewport }, async ({ page }) => {
        await page.clock.install();
        const interrupted = mode !== "continuous";
        const route =
          mode === "before handoff"
            ? await holdModuleResponse(
                page,
                controlUiE2eBuiltModuleRequest("ui/src/pages/chat/route-entry.ts"),
              )
            : null;
        if (route) {
          onTestFinished(route.release);
        }
        const gateway = await bootGateway(page, ["connect", "users.self"], true);
        const draft = "/itinerary check the dates";
        const profile = { profile: { id: "demo", displayName: "Demo", emails: [], updatedAt: 1 } };
        const history = ["sessions.messages.subscribe", "chat.startup", "chat.history"];
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        const { boot, pane, composer } = await enterBootDraft(page, draft);
        const queued = pane.locator(".agent-chat__input--submit-queued");
        await gateway.waitForRequest("connect");
        for (const method of history) {
          await gateway.setMethodDelay(method, "forever");
        }
        await gateway.resolveDeferred("connect");
        await gateway.waitForRequest("users.self");
        await gateway.resolveDeferred("users.self", profile);
        await expectDraftAccount(page, "matched");
        if (route) {
          await route.request;
          expect(await boot.inputValue()).toBe(draft);
          expect(await boot.getAttribute("data-submit-queued")).toBe("");
        } else {
          await queued.waitFor();
          expect(await composer.inputValue()).toBe(draft);
          expect(await boot.count()).toBe(0);
        }
        expect(await gateway.getRequests("chat.send")).toEqual([]);
        if (interrupted) {
          await gateway.deferNext("connect");
          await gateway.deferNext("users.self");
          await gateway.closeLatest(4000, "Restart while history is pending");
          await gateway.waitForRequest("connect", { after: 1 });
          await gateway.resolveDeferred("connect");
          await gateway.waitForRequest("users.self", { after: 1 });
          if (mode === "retry") {
            await retryProfile(gateway);
            await page.clock.fastForward(30_000);
            await gateway.waitForRequest("users.self", { after: 2 });
          }
          const field = route ? boot : composer;
          expect(await field.inputValue()).toBe(draft);
          expect(await field.isEditable()).toBe(true);
          expect(await gateway.getRequests("chat.send")).toEqual([]);
          await gateway.resolveDeferred("users.self", profile);
          await expectDraftAccount(page, "matched");
          route?.release();
        }
        for (const method of history) {
          await gateway.setMethodDelay(method, null);
        }
        await page.getByText("Earlier reply", { exact: true }).waitFor();
        await expect.poll(() => queued.count()).toBe(0);
        if (interrupted) {
          expect(await gateway.getRequests("chat.send")).toEqual([]);
          expect(await composer.inputValue()).toBe(draft);
          expect(await composer.isEditable()).toBe(true);
          await composer.press("Enter");
        }
        await gateway.waitForRequest("chat.send");
        expect(await gateway.getRequests("chat.send")).toMatchObject(draftSend(draft));
      });
    },
  );

  it("retires queued startup input when the sidebar leaves an unresolved chat", async () => {
    await suite.withPage({ viewport }, async ({ page }) => {
      await page.clock.install();
      const gateway = await bootGateway(
        page,
        ["connect", "sessions.resolve"],
        true,
        "agent:main:12345678-1234-4321-8123-123456789abc",
      );
      await page.goto(`${suite.server.baseUrl}chat/main/itinerary-12345678`);
      const draft = "Only send to the original itinerary";
      const { boot, composer } = await enterBootDraft(page, draft);
      expect(await boot.getAttribute("data-submit-queued")).toBe("");
      await connect(gateway);
      await gateway.waitForRequest("sessions.resolve", { match: { shortId: "12345678" } });
      await evaluateControlUiContext(page, async (ctx) => {
        await ctx.sessions.refresh({ agentId: "main", force: true });
      });
      await page.getByRole("button", { name: "Sessions", exact: true }).click();
      const other = page.locator('a[href$="/chat/main/other"]').first();
      await other.waitFor();
      expect(new URL(page.url()).pathname).toBe("/chat/main/itinerary-12345678");
      expect(await page.locator("openclaw-chat-pane").count()).toBe(0);
      expect(await boot.inputValue()).toBe(draft);
      await expectDraftAccount(page, "matched");
      expect(await gateway.getRequests("chat.send")).toEqual([]);

      await other.click();
      await page.waitForURL("**/chat/main/other");
      await gateway.resolveDeferred("sessions.resolve");
      await page.getByText("Earlier reply", { exact: true }).waitFor();
      await composer.waitFor();
      await page.clock.fastForward(3_000);
      await twoFrames(page);
      expect(await composer.inputValue()).toBe("");
      expect(await gateway.getRequests("chat.send")).toEqual([]);
    });
  });

  it("accepts typing before the Gateway and route are ready, then sends Enter once", async () => {
    await suite.withPage({ viewport }, async ({ page }) => {
      const gateway = await bootGateway(page, ["connect", "sessions.resolve"], true);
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
