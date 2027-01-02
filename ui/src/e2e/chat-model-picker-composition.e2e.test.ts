import { expect as expectBrowser } from "playwright/test";
import { expect, it } from "vitest";
import { defaultControlUiFeatureMethods } from "../test-helpers/control-ui-e2e-defaults.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e.ts";
import { installMockGateway } from "./chat-flow.test-support.ts";
import {
  polledAttribute,
  polledCount,
  polledText,
  polledVisible,
} from "./chat-presentation.test-support.ts";
import { modelAuthStatus, modelPicker } from "./chat-runtime-fixtures.test-support.ts";
import { controlUiE2eBuiltModuleRequest } from "./control-ui-built-module.test-support.ts";
import {
  createControlUiE2eSuite,
  holdModuleResponse,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI mocked Gateway E2E",
  unavailableMessage: (executablePath) =>
    `Playwright Chromium is not installed or cannot start at ${executablePath}. Run \`pnpm --dir ui exec playwright install --with-deps chromium\`, set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH to a compatible browser, or set OPENCLAW_UI_E2E_ALLOW_MISSING_CHROMIUM=1 only when intentionally skipping this lane.`,
});
const accountLabel = "Sign in with ChatGPT";
const catalog = (
  models: { id: string; name: string; provider: string }[],
  authProfileId: string,
) => ({
  models,
  accountSelection: { kind: "shared", authProfileId, label: accountLabel },
});
const authStatus = (profileId: string, email: string) =>
  modelAuthStatus([{ profileId, type: "oauth", status: "ok", displayName: accountLabel, email }]);
const visualModelOrder = (picker: ReturnType<typeof modelPicker>["picker"]) =>
  picker
    .locator("[data-chat-model-option]:visible")
    .evaluateAll((rows) =>
      rows
        .toSorted((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
        .map((row) => row.getAttribute("data-chat-model-option")),
    );

const pickerPanel = () =>
  controlUiE2eBuiltModuleRequest("ui/src/pages/chat/components/chat-model-picker-panel.tsx");

suite.define(() => {
  it("keeps the first edits in model search while choices load", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 800 } }, async ({ page }) => {
      const panel = await holdModuleResponse(page, pickerPanel());
      const models = [{ id: "echo", name: "Echo", provider: "fixture" }];
      const gateway = await installMockGateway(page, {
        deferredMethods: ["models.list"],
        agentModel: "fixture/echo",
        models,
        methodResponses: {
          "models.list": { models, accountSelection: { kind: "automatic", label: "Automatic" } },
          "users.listModelAccounts": {
            profileId: "test-person",
            accounts: [
              {
                authProfileId: "fixture:alt",
                label: "Juniper",
                provider: "fixture",
                authType: "oauth",
                selected: false,
              },
            ],
            links: [],
          },
        },
      });
      await page.goto(new URL("chat", suite.server.baseUrl).href, {
        waitUntil: "domcontentloaded",
      });
      const { composer, trigger, search, option } = modelPicker(page);
      const draft = composer.locator("textarea").first();
      await draft.fill("one two");
      await draft.evaluate((input: HTMLTextAreaElement) => input.setSelectionRange(4, 4));
      try {
        await gateway.waitForRequest("models.list");
        await trigger.hover();
        await page.mouse.down();
        await gateway.resolveDeferred("models.list");
        await expectBrowser(trigger).toHaveAttribute("aria-label", /Echo/);
        await page.mouse.up();
        await page.keyboard.type("Juniper");
        expect(await draft.inputValue()).toBe("one two");
        await expectBrowser(search).toBeFocused();
        await expectBrowser(search).toHaveValue("Juniper");
        await panel.request;
        expect(await search.getAttribute("aria-expanded")).toBe("false");
        expect(await search.getAttribute("aria-controls")).toBeNull();
        await gateway.waitForRequest("users.listModelAccounts");
      } finally {
        panel.release();
      }
      const account = option("account:account:fixture:alt");
      await expectBrowser(account).toBeVisible();
      await expectBrowser(search).toHaveAttribute("aria-expanded", "true");
      const list = await account.evaluate((row) => row.closest('[role="listbox"]')?.id);
      expect((await search.getAttribute("aria-controls"))?.split(" ")).toContain(list);
      await expectBrowser(search).toBeFocused();
      await expectBrowser(search).toHaveValue("Juniper");
      expect(await gateway.getRequests("users.listModelAccounts")).toHaveLength(1);
      expect(await gateway.getRequests("sessions.patch")).toHaveLength(0);
      await page.keyboard.press("Enter");
      expect((await gateway.waitForRequest("sessions.patch")).params).toMatchObject({
        model: "fixture/echo@fixture:alt",
      });
    });
  });

  it("keeps search collapsed and editable when choices fail to load", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 800 } }, async ({ page }) => {
      await page.route(pickerPanel(), (route) => route.abort());
      await installMockGateway(page, {
        agentModel: "fixture/echo",
        models: [{ id: "echo", name: "Echo", provider: "fixture" }],
      });
      await page.goto(new URL("chat", suite.server.baseUrl).href);
      const { picker, trigger, search } = modelPicker(page);
      await trigger.click();
      await expectBrowser(picker.getByRole("alert")).toBeVisible();
      await expectBrowser(search).toBeFocused();
      await page.keyboard.type("Echo");
      await expectBrowser(search).toHaveValue("Echo");
      expect(await search.getAttribute("aria-expanded")).toBe("false");
      expect(await search.getAttribute("aria-controls")).toBeNull();
    });
  });

  it.each(["chat", "new"])("opens Saved accounts from the %s model picker", async (route) => {
    await suite.withPage({ viewport: { width: 1280, height: 800 } }, async ({ page }) => {
      const models = [{ id: "echo", name: "Echo", provider: "fixture" }];
      await installMockGateway(page, {
        agentModel: "fixture/echo",
        models,
        hasMultipleSessionSharingIdentities: true,
        presenceUsers: [{ id: "morgan", name: "Morgan Reed", self: true }],
        methodResponses: {
          "models.list": { models, accountSelection: { kind: "automatic", label: "Automatic" } },
          "users.listModelAccounts": { profileId: "morgan", accounts: [], links: [] },
        },
      });
      await page.goto(new URL(route, suite.server.baseUrl).href);
      await page.locator("[data-chat-model-select]:visible").click();
      await page.getByRole("button", { name: "Account", exact: true }).click();
      await page.getByRole("option", { name: "Manage saved accounts…" }).click();
      await expectBrowser(
        page.getByRole("button", { name: "Add account", exact: true }),
      ).toBeInViewport({ ratio: 1 });
    });
  });

  it("loads accounts independently of the catalog and only enables the picker when ready", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const models = [{ id: "shared-alpha", name: "OpenAI Standard", provider: "openai" }];
      const modelResult = {
        models,
        accountSelection: { kind: "automatic", label: "Automatic account selection" },
      };
      const gateway = await installMockGateway(page, {
        agentModel: "openai/shared-alpha",
        models,
        methodResponses: {
          "models.list": { models },
        },
      });
      await page.goto(new URL("chat", suite.server.baseUrl).href);
      const { picker, trigger } = modelPicker(page);
      await trigger.waitFor();
      await gateway.waitForRequest("models.list");
      const rpc = "users.listModelAccounts";
      const catalogReads = await gateway.deferNext("models.list");
      const accountReads = await gateway.deferNext(rpc, {});
      await gateway.emitGatewayEvent("chat.metadata.changed", { modelCatalogChanged: true });
      await gateway.waitForRequest("models.list", { after: catalogReads });
      expect(await gateway.getRequests(rpc)).toHaveLength(accountReads);
      await trigger.click();
      expect((await gateway.waitForRequest(rpc, { after: accountReads })).params).toEqual({});
      await gateway.resolveDeferred("models.list", modelResult);
      const accountToggle = picker.getByRole("button", { name: "Account", exact: true });
      await polledText(accountToggle).toContain("Account: Auto");
      await expect.poll(() => accountToggle.isDisabled()).toBe(true);
      await polledVisible(accountToggle.locator(".chat-controls__account-spinner")).toBe(true);
      const popover = picker.locator(".chat-controls__account-popover:popover-open");
      expect(await popover.isVisible()).toBe(false);
      const loadingWidth = await accountToggle.evaluate((button) => button.clientWidth);
      expect(await gateway.getRequests(rpc)).toHaveLength(accountReads + 1);
      await gateway.rejectDeferred(rpc, { message: "Saved accounts are temporarily unavailable" });
      await expect.poll(() => accountToggle.isEnabled()).toBe(true);
      await accountToggle.press("Enter");
      await polledText(popover.getByRole("alert")).toContain(
        "Saved accounts are temporarily unavailable",
      );
      const retryReads = await gateway.deferNext(rpc, {});
      await popover.getByRole("button", { name: "Retry", exact: true }).click();
      await gateway.waitForRequest(rpc, { after: retryReads });
      expect(await accountToggle.isEnabled()).toBe(true);
      await gateway.resolveDeferred(rpc, {
        profileId: "test-person",
        accounts: [
          {
            authProfileId: "openai:work",
            label: "Work account",
            provider: "openai",
            authType: "oauth",
            selected: false,
          },
        ],
        links: [],
      });
      await expect.poll(() => accountToggle.isEnabled()).toBe(true);
      await polledVisible(accountToggle.locator("svg")).toBe(true);
      expect(await accountToggle.evaluate((button) => button.clientWidth)).toBe(loadingWidth);
      const alternate = popover.getByRole("option", { name: "Work account" });
      await polledVisible(alternate).toBe(true);
      await accountToggle.click();
      await polledVisible(popover).toBe(false);
      await accountToggle.click();
      await polledVisible(alternate).toBe(true);
      expect(await gateway.getRequests(rpc)).toHaveLength(accountReads + 2);
    });
  });

  it("puts exact model searches ahead of favorites, and favorites and recommendations ahead of provider ties", async () => {
    await suite.withPage(
      { viewport: { width: 1280, height: 900 }, colorScheme: "light", reducedMotion: "reduce" },
      async ({ page }) => {
        const opus = "anthropic/claude-opus-5.5";
        const models = [
          { provider: "openai", id: "gpt-5.5", name: "GPT-5.5" },
          { provider: "openai", id: "gpt-5.5-pro", name: "GPT-5.5 Pro" },
          { provider: "openai", id: "gpt-5.5-2026-04-23", name: "GPT-5.5-2026-04-23" },
          { provider: "anthropic", id: "claude-opus-5.5", name: "Claude Opus 5.5" },
          {
            provider: "anthropic",
            id: "claude-sonnet-5.5",
            name: "Claude Sonnet 5.5",
            recommended: true,
          },
          { provider: "anthropic", id: "claude-haiku-5.5", name: "Claude Haiku 5.5" },
        ];
        const gateway = await installMockGateway(page, {
          agentModel: "openai/gpt-5.5",
          models,
          presenceUsers: [{ id: "synthetic-operator", self: true }],
          featureMethods: [...defaultControlUiFeatureMethods, "users.prefs.get", "users.prefs.set"],
          bootstrapPreferences: {
            profileId: "synthetic-operator",
            entries: { "ui.modelFavorites:main": [opus] },
          },
        });
        await page.goto(`${suite.server.baseUrl}chat`);
        const { picker, trigger, search, option } = modelPicker(page);
        await trigger.click();
        await picker.getByRole("tab", { name: "Favorites" }).waitFor();
        await search.fill("5.5");
        const visualOrder = () => visualModelOrder(picker);
        await expect.poll(async () => (await visualOrder()).length).toBe(models.length);
        expect(await visualOrder()).toEqual([
          opus,
          "anthropic/claude-sonnet-5.5",
          "openai/gpt-5.5",
          "openai/gpt-5.5-pro",
          "anthropic/claude-haiku-5.5",
          "openai/gpt-5.5-2026-04-23",
        ]);
        await search.fill("gpt-5.5");
        await expect.poll(async () => (await visualOrder())[0]).toBe("openai/gpt-5.5");
        await search.fill("openai/gpt-5.5-2026-04-23");
        await expect
          .poll(() => search.getAttribute("aria-activedescendant"))
          .toBe(await option("openai/gpt-5.5-2026-04-23").getAttribute("id"));
        await search.fill("5.5");
        await search.press("Enter");
        expect((await gateway.waitForRequest("sessions.patch")).params).toMatchObject({
          model: opus,
        });
      },
    );
  });

  it("selects the exact qualified model before another provider's favorited local ID", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const direct = "openai/gpt-5.5";
      const routed = "clawrouter/openai/gpt-5.5";
      const gateway = await installMockGateway(page, {
        agentModel: "openai/current",
        models: [
          { provider: "openai", id: "current", name: "Current" },
          { provider: "openai", id: "gpt-5.5", name: "GPT-5.5" },
          { provider: "clawrouter", id: direct, name: "GPT-5.5" },
        ],
        presenceUsers: [{ id: "synthetic-operator", self: true }],
        featureMethods: [...defaultControlUiFeatureMethods, "users.prefs.get", "users.prefs.set"],
        bootstrapPreferences: {
          profileId: "synthetic-operator",
          entries: { "ui.modelFavorites:main": [routed] },
        },
      });
      await page.goto(new URL("chat", suite.server.baseUrl).href);
      const { picker, trigger, search } = modelPicker(page);
      await trigger.click();
      await picker.getByRole("tab", { name: "Favorites" }).waitFor();
      await search.fill(direct);
      await expect.poll(() => visualModelOrder(picker)).toHaveLength(2);
      await search.press("Enter");
      expect((await gateway.waitForRequest("sessions.patch")).params).toMatchObject({
        model: direct,
      });
    });
  });

  it("finds an exact catalog name even when the provider heading shortens the model label", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const model = "minimax/MiniMax-M3.1-Flash";
      const gateway = await installMockGateway(page, {
        agentModel: "openai/current",
        models: [
          { provider: "openai", id: "current", name: "Current" },
          { provider: "minimax", id: "MiniMax-M3.1-Flash", name: "MiniMax M3.1 Flash" },
        ],
      });
      await page.goto(new URL("chat", suite.server.baseUrl).href);
      const { picker, trigger, search, option } = modelPicker(page);
      await trigger.click();
      await picker.getByRole("tab", { name: "MiniMax", exact: true }).click();
      await option(model).getByText("M3.1 Flash", { exact: true }).waitFor();
      const rowId = await option(model).getAttribute("id");
      for (const query of ["M3.1 Flash", "MiniMax M3.1 Flash"]) {
        await search.fill(query);
        await polledAttribute(search, "aria-activedescendant").toBe(rowId);
      }
      await search.press("Enter");
      expect((await gateway.waitForRequest("sessions.patch")).params).toMatchObject({ model });
    });
  });

  it("does not treat synthetic Default or pinned-current rows as catalog snapshot aliases", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const key = "agent:main:snapshot-alias-proof";
      const row = {
        key,
        sessionId: "synthetic-snapshot-alias",
        kind: "direct",
        model: "gpt-5.5-pro",
        modelProvider: "openai",
        modelOverrideSource: "user",
        updatedAt: 1,
      };
      const catalogIds = ["gpt-5.5-2026-04-23", "gpt-5.5-pro-20260423", "gpt-5.5-other"];
      await installMockGateway(page, {
        agentModel: "openai/gpt-5.5",
        sessionKey: key,
        sessionInfo: row,
        sessions: [row],
        models: catalogIds.map((id) => ({ provider: "openai", id, name: id })),
        methodResponses: {
          "sessions.list": {
            ts: 1,
            path: "",
            count: 1,
            defaults: { model: "gpt-5.5", modelProvider: "openai", contextTokens: 128_000 },
            sessions: [row],
          },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
      const { picker, trigger, search, option } = modelPicker(page);
      await trigger.click();
      await polledVisible(option("openai/gpt-5.5")).toBe(true);
      await polledVisible(option("openai/gpt-5.5-pro")).toBe(true);
      await search.fill("gpt-5.5-");
      const catalogRefs = catalogIds.map((id) => `openai/${id}`);
      await expect
        .poll(async () =>
          (await visualModelOrder(picker)).filter(
            (ref) => ref !== null && catalogRefs.includes(ref),
          ),
        )
        .toEqual(catalogRefs);
    });
  });

  it("refreshes the mounted composer's account identity after an auth publication", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const models = [{ id: "shared-alpha", name: "Shared Alpha", provider: "openai" }];
      const inventory = (authProfileId: string, label: string) => ({
        profileId: "test-person",
        accounts: [
          { authProfileId, label, provider: "openai", authType: "oauth", selected: false },
        ],
        links: [],
      });
      const gateway = await installMockGateway(page, {
        agentModel: "openai/shared-alpha",
        models,
        methodResponses: {
          "models.list": catalog(models, "openai:previous"),
          "models.authStatus": authStatus("openai:previous", "previous@example.test"),
          "users.listModelAccounts": inventory("openai:old-alternate", "Old alternate"),
        },
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      const { picker, trigger, search } = modelPicker(page);
      await trigger.click();
      await polledCount(picker.locator("[data-chat-model-provider-toggle]")).toBe(0);
      const accountToggle = picker.locator(".chat-controls__account-trigger");
      await polledText(accountToggle).toContain(accountLabel);
      await accountToggle.click();
      const account = picker.locator('[data-chat-account-option="current"]');
      await polledText(account).toContain("previous@example.test");
      const oldAlternate = picker.locator(
        '[data-chat-account-option="account:openai:old-alternate"]',
      );
      await polledVisible(oldAlternate).toBe(true);

      await gateway.setMethodResponse("models.list", catalog(models, "openai:replacement"));
      await gateway.setMethodResponse(
        "models.authStatus",
        authStatus("openai:replacement", "replacement@example.test"),
      );
      await gateway.setMethodResponse(
        "users.listModelAccounts",
        inventory("openai:new-alternate", "New alternate"),
      );
      const catalogReads = (await gateway.getRequests("models.list")).length;
      await gateway.emitGatewayEvent("chat.metadata.changed", {
        authChanged: true,
        modelCatalogChanged: true,
      });
      await gateway.waitForRequest("models.list", { after: catalogReads });
      if ((await accountToggle.getAttribute("aria-expanded")) !== "true") {
        await accountToggle.click();
      }
      await polledText(account).toContain("replacement@example.test");
      expect(await account.textContent()).not.toContain("previous@example.test");
      expect(await picker.getAttribute("open")).not.toBeNull();
      const newAlternate = picker.locator(
        '[data-chat-account-option="account:openai:new-alternate"]',
      );
      await polledVisible(newAlternate).toBe(true);
      await search.fill("Old alternate");
      await polledVisible(picker.locator("[data-chat-model-search-empty]")).toBe(true);
      expect(await oldAlternate.count()).toBe(0);
      await search.fill("New alternate");
      await polledVisible(newAlternate).toBe(true);
    });
  });

  it.each([
    { width: 1280, height: 900 },
    { width: 390, height: 844 },
  ])(
    "switches provider tabs and searches across all models at $width pixels",
    async ({ width, height }) => {
      await suite.withPage({ viewport: { width, height } }, async ({ page }) => {
        const models = [
          { id: "shared-alpha", name: "Shared Alpha", provider: "openai" },
          { id: "shared-beta", name: "Shared Beta", provider: "anthropic" },
        ];
        const gateway = await installMockGateway(page, {
          agentModel: "openai/shared-alpha",
          models,
          presenceUsers: [{ id: "synthetic-operator", self: true }],
          featureMethods: [...defaultControlUiFeatureMethods, "users.prefs.get", "users.prefs.set"],
          bootstrapPreferences: { profileId: "synthetic-operator", entries: {} },
          methodResponses: {
            "models.list": catalog(models, "openai:siwc"),
            "models.authStatus": authStatus("openai:siwc", "long-account-name+siwc@example.test"),
          },
        });
        await page.goto(`${suite.server.baseUrl}chat`);
        const { picker, trigger, search, option } = modelPicker(page);
        const alpha = option("openai/shared-alpha");
        const beta = option("anthropic/shared-beta");
        const openai = picker.locator('[data-chat-model-provider-toggle="openai"]');
        await page.locator(".agent-chat__composer-combobox textarea").click();
        await trigger.click();
        await polledCount(picker.locator("[data-chat-model-provider-toggle]")).toBe(2);
        const auth = picker.locator(
          '[data-chat-model-provider="openai"] .chat-controls__auth-meta',
        );
        await polledText(auth).toContain("long-account-name+siwc@example.test");
        const accountToggle = picker.locator(".chat-controls__account-trigger");
        await accountToggle.click();
        await auth.waitFor({ state: "visible" });
        await accountToggle.click();
        await openai.click({ trial: true });
        const star = alpha.locator("[data-chat-model-favorite]");
        await star.click();
        await polledAttribute(star, "aria-pressed").toBe("true");
        const favorites = picker.locator('[data-chat-model-provider-toggle="$favorites"]');
        const favoriteIconFill = () =>
          favorites.locator("svg").evaluate((icon) => getComputedStyle(icon).fill);
        await expect.poll(favoriteIconFill).not.toBe("none");
        await favorites.click();
        await expect.poll(favoriteIconFill).not.toBe("none");
        await search.press("Escape");
        await polledAttribute(picker, "open").toBeNull();
        await polledAttribute(search, "aria-expanded").toBe("false");
        await polledAttribute(search, "aria-controls").toBeNull();
        await trigger.click();
        await polledAttribute(favorites, "aria-selected").toBe("true");
        await openai.click();
        await polledVisible(alpha).toBe(true);
        await polledVisible(accountToggle).toBe(true);
        await accountToggle.click();
        await polledAttribute(accountToggle, "aria-expanded").toBe("true");
        await accountToggle.click();
        expect(await beta.isVisible()).toBe(false);
        expect(await openai.getAttribute("aria-selected")).toBe("true");
        await openai.focus();
        await page.keyboard.press("ArrowDown");
        await polledVisible(beta).toBe(true);
        await polledVisible(alpha).toBe(false);
        await page.keyboard.press("ArrowUp");
        await polledVisible(alpha).toBe(true);
        expect(await beta.isVisible()).toBe(false);
        await search.fill("shared");
        await polledVisible(beta).toBe(true);
        for (const query of ["shared-beta", "ANTHROPIC/SHARED-BETA"]) {
          await search.fill(query);
          expect({ beta: await beta.isVisible(), alpha: await alpha.isVisible() }).toEqual({
            beta: true,
            alpha: false,
          });
        }
        await search.press("ControlOrMeta+A");
        await search.press("Backspace");
        expect(await search.inputValue()).toBe("");
        await polledAttribute(openai, "aria-selected").toBe("true");
        expect(await alpha.isVisible()).toBe(true);
        expect(await beta.isVisible()).toBe(false);
        const anthropic = picker.locator('[data-chat-model-provider-toggle="anthropic"]');
        await anthropic.click();
        await polledVisible(alpha).toBe(false);
        await search.fill("shared");
        await search.press("Escape");
        expect(await search.inputValue()).toBe("");
        await polledAttribute(anthropic, "aria-selected").toBe("true");
        await search.press("Escape");
        await polledAttribute(picker, "open").toBeNull();
        await trigger.click();
        await polledVisible(alpha).toBe(true);
        expect(await openai.getAttribute("aria-selected")).toBe("true");
        expect(await search.inputValue()).toBe("");
        await search.fill("shared");
        if (width === 1280) {
          const highlighted = await search.getAttribute("aria-activedescendant");
          expect(highlighted).toBeTruthy();
          for (const composition of ["active", "keyCode229"]) {
            for (const key of ["Enter", "Escape"]) {
              const label = `${composition} ${key}`;
              const prevented = await search.evaluate(
                (input, args) => {
                  const event = new KeyboardEvent("keydown", {
                    key: args.key,
                    isComposing: args.composition === "active",
                    keyCode: args.composition === "keyCode229" ? 229 : 0,
                    bubbles: true,
                    cancelable: true,
                    composed: true,
                  });
                  input.dispatchEvent(event);
                  return event.defaultPrevented;
                },
                { key, composition },
              );
              expect(prevented, label).toBe(false);
              expect(await picker.getAttribute("open"), label).not.toBeNull();
              expect(await search.inputValue(), label).toBe("shared");
              expect(await search.getAttribute("aria-activedescendant"), label).toBe(highlighted);
              expect(await gateway.getRequests("sessions.patch"), label).toEqual([]);
            }
          }
        }
        await search.press("ArrowDown");
        await search.press("Enter");
        const patch = await gateway.waitForRequest("sessions.patch");
        expect(patch.params).toMatchObject({ model: "anthropic/shared-beta" });
        await polledAttribute(picker, "open").toBeNull();
        await trigger.click();
        await polledVisible(beta).toBe(true);
        expect(await alpha.isVisible()).toBe(false);
      });
    },
  );
});
