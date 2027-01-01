import type { Locator } from "playwright";
import { expect, it } from "vitest";
import { selectChatLayoutAction } from "../test-helpers/chat-layout-menu.ts";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { revealChatModelOption, selectChatModelOption } from "../test-helpers/select-picker-e2e.ts";
import { modelSessionList } from "./chat-runtime-fixtures.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Control UI model and effort controls" });

async function expectComposerControlsToFit(
  composers: Locator,
  { count = 1, minimumEffortWidth = 44, message = "composer controls fit" } = {},
) {
  await expect
    .poll(
      () =>
        composers.evaluateAll(
          (inputs, minimumWidth) =>
            inputs.map((input) => {
              const model = input.querySelector('[data-chat-model-select="true"]');
              const effort = input.querySelector('[data-chat-thinking-select="true"]');
              const actions = input.querySelector(".agent-chat__composer-actions");
              if (!model || !effort || !actions) {
                return null;
              }
              const composerBox = input.getBoundingClientRect();
              const modelBox = model.getBoundingClientRect();
              const effortBox = effort.getBoundingClientRect();
              const actionsBox = actions.getBoundingClientRect();
              const controls = [modelBox, effortBox, actionsBox];
              return {
                visible: [model, effort, actions].every((control) =>
                  control.checkVisibility({ visibilityProperty: true }),
                ),
                targetSizes:
                  controls.every((box) => box.width > 0 && box.height > 0) &&
                  effortBox.width >= minimumWidth,
                inside: controls.every(
                  (box) =>
                    box.left >= composerBox.left - 1 &&
                    box.right <= composerBox.right + 1 &&
                    box.top >= composerBox.top - 1 &&
                    box.bottom <= composerBox.bottom + 1,
                ),
                ordered:
                  modelBox.right <= effortBox.left + 1 &&
                  (Math.max(modelBox.right, effortBox.right) <= actionsBox.left + 1 ||
                    Math.max(modelBox.bottom, effortBox.bottom) <= actionsBox.top + 1),
                rectangles: [composerBox, ...controls].map((box) => box.toJSON()),
              };
            }),
          minimumEffortWidth,
        ),
      { message },
    )
    .toMatchObject(
      Array.from({ length: count }, () => ({
        visible: true,
        targetSizes: true,
        inside: true,
        ordered: true,
      })),
    );
}

suite.define(() => {
  it.each(["chat", "new"])(
    "opens setup directly from an empty automatic-account model control in /%s",
    async (route) => {
      await suite.withPage({ viewport: { width: 1240, height: 794 } }, async ({ page }) => {
        await installMockGateway(page, {
          agentModel: route === "new" ? "example/model-a" : null,
          models: [],
          presenceUsers: [{ id: "synthetic-operator", self: true }],
          methodResponses: {
            "models.list": {
              models: [],
              accountSelection: { kind: "automatic", label: "Automatic account selection" },
            },
          },
        });
        await page.goto(new URL(route, suite.server.baseUrl).href);
        const composer = page.locator(".agent-chat__input").first();
        const setup = composer.getByRole("button", { name: "Set up a model", exact: true });
        await setup.waitFor();
        expect(await composer.locator(".chat-controls__model-picker").count()).toBe(0);
        if (route === "chat") {
          await setup.click();
        } else {
          await setup.press("Enter");
        }
        await expect.poll(() => new URL(page.url()).pathname).toBe("/settings/model-providers");
        const search = page.locator("[data-models-catalog-search]");
        await expect
          .poll(() => search.evaluate((node) => node === document.activeElement))
          .toBe(true);
      });
    },
  );

  it.each(
    ["chat", "new"].flatMap((route) => [false, true].map((restricted) => ({ route, restricted }))),
  )(
    "does not declare a pending model catalog empty in /$route (restricted=$restricted)",
    async ({ route, restricted }) => {
      await suite.withPage(
        { viewport: { width: 1280, height: 900 }, locale: "en-US" },
        async ({ page }) => {
          const model = {
            id: "model-a",
            name: "Example Model",
            provider: "example",
            contextWindow: 128_000,
          };
          const modelSelectionPolicy = restricted ? { restricted: true } : undefined;
          const emptyLabel = restricted
            ? "No models are permitted by your admin."
            : "No models available";
          const gateway = await installMockGateway(page, {
            agentModel: "example/model-a",
            models: [],
            sessionInfo: { model: "model-a", modelProvider: "example" },
            methodResponses: {
              "models.list": { models: [], pendingProviders: ["example"], modelSelectionPolicy },
            },
          });
          await page.goto(new URL(route, suite.server.baseUrl).href);
          const trigger = page.locator("[data-chat-model-select]").first();
          await trigger.waitFor();
          await trigger.click();
          const picker = page.locator(".chat-controls__model-picker[open]").first();
          await picker.locator("[data-chat-model-search]").waitFor();
          const prematureLabel = await trigger.textContent();
          await gateway.setMethodResponse("models.list", { models: [model], modelSelectionPolicy });
          await gateway.emitGatewayEvent("chat.metadata.changed", {});
          await picker.locator('[data-chat-model-option="example/model-a"]').waitFor();
          await gateway.setMethodResponse("models.list", { models: [], modelSelectionPolicy });
          await gateway.emitGatewayEvent("chat.metadata.changed", {});
          if (restricted) {
            await expect.poll(() => trigger.textContent()).toContain(emptyLabel);
          } else {
            await page
              .locator(".agent-chat__input")
              .first()
              .getByRole("button", { name: "Set up a model", exact: true })
              .waitFor();
            expect(await picker.count()).toBe(0);
          }
          expect(prematureLabel).not.toContain(emptyLabel);
        },
      );
    },
  );
  it("hides the routed-model suffix and standard-only speed controls without changing the route", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const id = "anthropic/claude-opus-5-5";
      const name = "Claude Opus 5.5 via ClawRouter";
      await installMockGateway(page, {
        agentModel: `clawrouter/${id}`,
        models: [
          {
            id,
            name,
            alias: name,
            provider: "clawrouter",
            reasoning: true,
            thinkingLevels: ["low", "medium", "high", "xhigh", "max"].map((level) => ({
              id: level,
              label: level,
            })),
            supportsFastMode: false,
            serviceTiers: ["default"],
          },
        ],
        methodResponses: {
          "sessions.list": modelSessionList(
            {
              key: "agent:main:main",
              kind: "direct",
              model: id,
              modelProvider: "clawrouter",
              thinkingLevel: "medium",
              updatedAt: 1,
            },
            { model: id, modelProvider: "clawrouter" },
          ),
        },
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      const composer = page.locator(".agent-chat__input").first();
      const trigger = composer.locator("[data-chat-model-select]");
      await trigger.waitFor({ state: "visible" });
      const triggerLabel = trigger.locator(".chat-controls__inline-select-label");
      await expect.poll(() => triggerLabel.textContent()).toBe("Opus 5.5");
      await composer.screenshot({ path: `${suite.artifactDir}/clawrouter-model-label.png` });
      await trigger.click();
      const option = page.locator(`[data-chat-model-option="clawrouter/${id}"]`);
      await option.waitFor({ state: "visible" });
      expect(await option.textContent()).toContain("Claude Opus 5.5");
      expect(await option.textContent()).not.toContain("via ClawRouter");
      expect(await option.getAttribute("aria-selected")).toBe("true");
      await page.keyboard.press("Escape");
      await evaluateControlUiContext(page, async (app) => {
        const reconcile = app.sessions.captureReconcile();
        const { session } = await app.sessions.describe(
          { key: "agent:main:main", agentId: "main" },
          { refresh: true },
        );
        reconcile(session ?? undefined);
      });
      await composer.locator('[data-chat-thinking-select="true"]').click();
      await composer.locator("[data-chat-thinking-slider]").waitFor({ state: "visible" });
      expect(await composer.locator(".chat-controls__speed-panel").count()).toBe(0);
    });
  });

  it.each([
    { route: "chat", width: 1280 },
    { route: "new", width: 390 },
  ])(
    "distinguishes same-name models by their provider marks in /$route",
    async ({ route, width }) => {
      await suite.withPage({ viewport: { width, height: 844 } }, async ({ page }) => {
        const name = "Example Large";
        const direct = "anthropic/example-large";
        const routed = `clawrouter/${direct}`;
        await installMockGateway(page, {
          agentModel: routed,
          sessionInfo: { model: direct, modelProvider: "clawrouter" },
          models: [
            { id: direct, name, provider: "clawrouter" },
            { id: "example-large", name, provider: "anthropic" },
          ],
        });
        await page.goto(new URL(route, suite.server.baseUrl).href);
        const composer = page.locator(".agent-chat__input").first();
        const trigger = composer.locator("[data-chat-model-select]");
        for (const [provider, icon] of [
          ["ClawRouter", "clawrouter"],
          ["Anthropic", "claude"],
        ]) {
          if (provider === "Anthropic") {
            await trigger.click();
            await selectChatModelOption(page, direct);
          }
          await expect.poll(() => trigger.getAttribute("aria-label")).toContain(provider);
          const mark = trigger.locator(`[data-provider-icon="${icon}"]`);
          await mark.waitFor({ state: "visible" });
          expect(await trigger.locator(".chat-controls__inline-select-label").textContent()).toBe(
            name,
          );
          if (provider === "ClawRouter") {
            await composer.screenshot({ path: `${suite.artifactDir}/${route}-${icon}.png` });
          }
        }
      });
    },
  );

  it("keeps a large pending model catalog usable in /chat", async () => {
    const contextOptions = { viewport: { width: 1280, height: 900 }, hasTouch: true };
    await suite.withPage(contextOptions, async ({ page }) => {
      const models = Array.from({ length: 1_000 }, (_, index) => ({
        id: `model-${index}`,
        name: `Model ${String(index).padStart(4, "0")}`,
        provider: "example",
        contextWindow: 128_000,
      }));
      const gateway = await installMockGateway(page, {
        agentModel: "example/model-0",
        models,
        methodResponses: { "models.list": { models, pendingProviders: ["example"] } },
        sessionInfo: { model: "model-0", modelProvider: "example" },
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      const composer = page.locator(".agent-chat__input").first();
      const picker = composer.locator(".chat-controls__model-picker");
      const trigger = picker.locator("[data-chat-model-select]");
      await expect.poll(() => trigger.getAttribute("aria-disabled")).toBe("false");
      expect(await picker.locator("[data-chat-model-option]").count()).toBe(0);
      const textarea = composer.locator("textarea").first();
      await textarea.pressSequentially("catalog proof");
      expect(await textarea.inputValue()).toBe("catalog proof");
      await trigger.click();
      await expect.poll(() => picker.locator("[data-chat-model-option]").count()).toBe(9);
      expect(await picker.locator("[data-chat-model-catalog-state]").count()).toBe(0);
      const search = picker.locator("[data-chat-model-search]");
      await trigger.press("/");
      expect(await search.evaluate((input) => input === document.activeElement)).toBe(true);
      const requestsBeforeReopen = (await gateway.getRequests("models.list")).length;
      await trigger.click();
      await trigger.click();
      expect((await gateway.getRequests("models.list")).length).toBe(requestsBeforeReopen);
      await trigger.press("/");
      expect(await search.evaluate((input) => input === document.activeElement)).toBe(true);
      await search.pressSequentially("Model 0999");
      expect(await search.inputValue()).toBe("Model 0999");
      const result = picker.locator('[data-chat-model-option="example/model-999"]');
      await expect.poll(() => result.isVisible()).toBe(true);
      expect(await picker.locator("[data-chat-model-option]:visible").count()).toBe(1);
      expect(await result.isEnabled()).toBe(true);
      await search.clear();
      await trigger.focus();
      await page.emulateMedia({ reducedMotion: "reduce" });
      await search.pressSequentially("Model 0999");
      expect(await search.inputValue()).toBe("Model 0999");
      await expect.poll(() => result.isVisible()).toBe(true);
      expect(await picker.locator("[data-chat-model-option]:visible").count()).toBe(1);
      for (const request of await gateway.getRequests("models.list")) {
        expect(request.params).not.toHaveProperty("refresh", true);
      }
      await search.focus();
      await gateway.setMethodResponse("models.list", { models });
      await gateway.emitGatewayEvent("chat.metadata.changed", {});
      expect(await search.evaluate((input) => input === document.activeElement)).toBe(true);
      expect(await search.inputValue()).toBe("Model 0999");
      await search.press("ArrowDown");
      expect(await result.getAttribute("data-chat-model-highlighted")).not.toBeNull();
      expect(await picker.locator("[data-chat-model-catalog-state]").count()).toBe(0);
      expect(await picker.getAttribute("open")).not.toBeNull();
      await trigger.press("1");
      await expect.poll(() => trigger.textContent()).toContain("Model 0999");
      expect((await gateway.waitForRequest("sessions.patch")).params).toMatchObject({
        expectedSessionId: "session:agent:main:main",
        model: "example/model-999",
      });
      await page.emulateMedia({ reducedMotion: "no-preference" });
      const sessions = page.locator('[data-navigation-view="sessions"]');
      if ((await sessions.getAttribute("aria-pressed")) !== "true") {
        await sessions.click();
      }
      await expect.poll(() => sessions.getAttribute("aria-pressed")).toBe("true");
      const collapse = page
        .locator("openclaw-app-sidebar")
        .getByRole("button", { name: "Collapse sidebar", exact: true });
      const toggleSidebar = async () => {
        for (const pressed of ["false", "true"]) {
          await (pressed === "false" ? collapse : sessions).click();
          await expect.poll(() => sessions.getAttribute("aria-pressed")).toBe(pressed);
          await page.locator(".shell").evaluate(async (shell) => {
            await new Promise<void>((resolve) => {
              requestAnimationFrame(() => resolve());
            });
            await Promise.all(shell.getAnimations().map((animation) => animation.finished));
            await new Promise<void>((resolve) => {
              requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
            });
          });
        }
      };
      await toggleSidebar();
      const requestsBeforeToggle = (await gateway.getRequests("models.list")).length;
      await toggleSidebar();
      expect(await trigger.textContent()).toContain("Model 0999");
      expect((await gateway.getRequests("models.list")).length).toBe(requestsBeforeToggle);
    });
  });

  it.each(["pointer", "keyboard"])("changes only this chat's account (%s)", async (input) => {
    await suite.withPage(
      {
        viewport: { width: 393, height: 852 },
      },
      async ({ page }) => {
        const personal = {
          authProfileId: "openai:personal",
          provider: "openai",
          label: "Test Person · Personal workspace",
          authType: "oauth",
          selected: false,
        };
        const work = {
          ...personal,
          authProfileId: "openai:work",
          label: "Test Person · Work workspace",
          selected: true,
        };
        const models = [
          {
            id: "gpt-5.5",
            provider: "openai",
            name: "GPT-5.5",
            reasoning: false,
            thinkingLevels: [],
          },
        ];
        const sessionKey = "agent:main:main";
        const sessionList = modelSessionList(
          {
            key: sessionKey,
            kind: "direct",
            model: "gpt-5.5",
            modelProvider: "openai",
            updatedAt: 1,
          },
          { model: "gpt-5.5", modelProvider: "openai", contextTokens: 200_000 },
        );
        const gateway = await installMockGateway(page, {
          agentModel: "openai/gpt-5.5",
          models,
          deferredMethods: ["sessions.patch"],
          methodResponses: {
            "sessions.list": sessionList,
            "models.authStatus": {
              ts: 1,
              providers: [
                {
                  provider: "openai",
                  displayName: "OpenAI",
                  status: "ok",
                  profiles: [personal, work].map(({ authProfileId }) => ({
                    profileId: authProfileId,
                    type: "oauth",
                    status: "ok",
                    email: `${authProfileId.slice("openai:".length)}@example.com`,
                  })),
                  usage: { providerId: "openai", windows: [], plan: "ChatGPT Pro" },
                },
              ],
            },
            "models.list": {
              commands: [],
              models,
              accountSelection: {
                kind: "personal",
                label: personal.label,
                authProfileId: personal.authProfileId,
                source: "user",
              },
            },
            "users.listModelAccounts": {
              profileId: "test-person",
              accounts: Array.from({ length: 12 }, (_, index) => ({
                ...personal,
                authProfileId: "openai:extra-" + index,
                label: "Saved account " + index,
              })),
              nextCursor: "accounts-page-2",
              links: [{ provider: "openai", authProfileId: work.authProfileId, updatedAt: 1 }],
            },
          },
        });
        await page.goto(`${suite.server.baseUrl}chat`);
        const composer = page.locator(".agent-chat__input").first();
        const model = composer.locator('[data-chat-model-select="true"]');
        await expect.poll(() => model.getAttribute("aria-busy")).toBe("false");
        await composer.locator("textarea").click();
        await model.click();

        const picker = composer.locator(".chat-controls__model-picker");
        const trigger = picker.locator(".chat-controls__account-trigger");
        const currentOption = picker.locator('[data-chat-account-option="current"]');
        await expect.poll(() => trigger.textContent()).toContain(personal.label);
        for (const width of [320, 768, 1280]) {
          await page.setViewportSize({ width, height: 900 });

          await expect
            .poll(async () => {
              const box = await trigger.boundingBox();
              return Boolean(box && box.width > 0 && box.x >= 0 && box.x + box.width <= width + 1);
            })
            .toBe(true);
        }
        const rpc = "users.listModelAccounts";
        const popover = picker.locator(".chat-controls__account-popover");
        const manage = popover.locator('[data-chat-account-option="manage"]');
        const loading = popover.locator(".chat-controls__account-page-loader");
        await gateway.waitForRequest(rpc);
        await expect.poll(() => trigger.isEnabled()).toBe(true);
        const baseline = (await gateway.getRequests(rpc)).length;
        await gateway.deferNext(rpc, { cursor: "accounts-page-2" });
        await trigger.click();
        expect(await currentOption.textContent()).toContain("personal@example.com");
        expect(await currentOption.getAttribute("aria-selected")).toBe("true");
        expect(await picker.locator('[data-chat-account-option="more"]').count()).toBe(0);
        expect(await gateway.getRequests(rpc)).toHaveLength(baseline);
        if (input === "keyboard") {
          await manage.focus();
        } else {
          await currentOption.hover();
          await page.mouse.wheel(0, 2_000);
        }
        expect((await gateway.waitForRequest(rpc, { after: baseline })).params).toEqual({
          cursor: "accounts-page-2",
        });
        await expect.poll(() => loading.isVisible()).toBe(true);
        await expect.poll(() => popover.getAttribute("data-phase")).toBe("open");
        await expect
          .poll(() =>
            loading.evaluate((loader) => {
              const skeleton = loader.querySelector(".chat-controls__account-page-skeleton");
              if (!skeleton || getComputedStyle(skeleton).animationName !== "none") {
                return false;
              }
              const box = skeleton.getBoundingClientRect();
              return loader.contains(
                document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2),
              );
            }),
          )
          .toBe(true);
        // A moving popover can put separate boundingBox reads in different frames.
        const edges = await popover.evaluate((surface) => {
          const accounts = surface.querySelectorAll('[data-chat-account-option^="account:"]');
          const account = accounts.item(accounts.length - 1);
          const loader = surface.querySelector(".chat-controls__account-page-loader");
          const manageOption = surface.querySelector('[data-chat-account-option="manage"]');
          if (!account || !loader || !manageOption) {
            throw new Error("Expected the loader between the last account and Manage");
          }
          const accountBox = account.getBoundingClientRect();
          const loaderBox = loader.getBoundingClientRect();
          const manageBox = manageOption.getBoundingClientRect();
          if ([accountBox, loaderBox, manageBox].some((box) => !box.width || !box.height)) {
            throw new Error("Expected the last account, loader, and Manage to have rendered boxes");
          }
          return {
            top: loaderBox.top,
            bottom: loaderBox.bottom,
            accountBottom: accountBox.bottom,
            manageTop: manageBox.top,
          };
        });
        expect(edges.top).toBeGreaterThanOrEqual(edges.accountBottom - 1);
        expect(edges.bottom).toBeLessThanOrEqual(edges.manageTop + 1);
        expect(await currentOption.isVisible()).toBe(true);
        expect(await gateway.getRequests(rpc)).toHaveLength(baseline + 1);
        await gateway.deferNext(rpc, { cursor: "accounts-page-3" });
        await gateway.resolveDeferred(rpc, {
          profileId: "test-person",
          accounts: [work],
          nextCursor: "accounts-page-3",
          links: [],
        });
        if (input === "keyboard") {
          expect(await manage.evaluate((row) => row === document.activeElement)).toBe(true);
          await manage.scrollIntoViewIfNeeded();
        } else {
          await manage.hover();
          await page.mouse.wheel(0, 2_000);
        }
        expect((await gateway.waitForRequest(rpc, { after: baseline + 1 })).params).toEqual({
          cursor: "accounts-page-3",
        });
        await gateway.resolveDeferred(rpc, { profileId: "test-person", accounts: [], links: [] });
        await expect.poll(() => loading.isVisible()).toBe(false);
        expect(await gateway.getRequests(rpc)).toHaveLength(baseline + 2);
        const workOption = picker.locator(
          `[data-chat-account-option="account:${work.authProfileId}"]`,
        );
        await expect.poll(() => workOption.isVisible()).toBe(true);
        expect(await workOption.textContent()).toContain("work@example.com");
        await trigger.click();
        const search = composer.locator("[data-chat-model-search]");
        await search.fill("workspace");
        await expect.poll(() => workOption.isVisible()).toBe(true);
        if (input === "keyboard") {
          await workOption.press("Enter");
        } else {
          await workOption.hover();
          await page.mouse.down();
          const historyRequests = await gateway.deferNext("chat.history");
          await gateway.emitGatewayEvent("session.message", {
            sessionKey,
            session: await gateway.getSessionRow(sessionKey),
            message: { role: "user", content: [{ type: "text", text: "Peer message" }] },
          });
          await gateway.waitForRequest("chat.history", { after: historyRequests });
          await page.mouse.up();
        }
        const patch = await gateway.waitForRequest("sessions.patch");
        expect(patch.params).toEqual({
          expectedSessionId: `session:${sessionKey}`,
          key: sessionKey,
          model: `openai/gpt-5.5@${work.authProfileId}`,
        });
        if (input === "pointer") {
          await gateway.resolveDeferred("chat.history");
        }
        await expect.poll(() => currentOption.isVisible()).toBe(true);
        expect(await currentOption.textContent()).toContain(personal.label);
        expect(await currentOption.getAttribute("aria-selected")).toBe("true");
        expect(await search.isDisabled()).toBe(true);
        await gateway.resolveDeferred("sessions.patch");
        await gateway.setMethodResponse("sessions.list", sessionList);
        await gateway.setMethodResponse("models.list", {
          commands: [],
          models,
          accountSelection: {
            kind: "personal",
            label: work.label,
            authProfileId: work.authProfileId,
            source: "user",
          },
        });
        await gateway.emitGatewayEvent("chat.metadata.changed", {});
        await gateway.emitGatewayEvent("sessions.changed", {
          key: sessionKey,
          agentId: "main",
          reason: "patch",
        });
        await search.clear();
        await expect.poll(() => trigger.textContent()).toContain(work.label);
        await trigger.click();
        await expect.poll(() => currentOption.textContent()).toContain("work@example.com");
        expect(await gateway.getRequests("users.selectModelAccount")).toHaveLength(0);
        expect(await gateway.getRequests("users.unlinkAuthProfile")).toHaveLength(0);
      },
    );
  });

  it("shows shared Anthropic profiles when the personal account inventory is empty", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const currentId = "anthropic:current";
      const sharedIds = ["anthropic:shared-one", "anthropic:shared-two"] as const;
      const expiredId = "anthropic:expired";
      const currentBlockedId = "anthropic:blocked-current-model";
      const otherBlockedId = "anthropic:blocked-other-model";
      const authProfile = (
        profileId: string,
        status: "static" | "expired" = "static",
        blockedModel?: string,
      ) => ({
        profileId,
        type: "token" as const,
        status,
        source: "config" as const,
        displayName: "Anthropic account",
        ...(blockedModel
          ? { blockedUntil: Date.now() + 60_000, blockedScope: "model" as const, blockedModel }
          : {}),
      });
      const sessionKey = "agent:main:main";
      const models = [
        {
          id: "claude-sonnet-4",
          provider: "anthropic",
          name: "Claude Sonnet 4",
          reasoning: false,
          thinkingLevels: [],
        },
      ];
      const gateway = await installMockGateway(page, {
        agentModel: "anthropic/claude-sonnet-4",
        models,
        methodResponses: {
          "sessions.list": modelSessionList(
            {
              key: sessionKey,
              kind: "direct",
              model: "claude-sonnet-4",
              modelProvider: "anthropic",
              updatedAt: 1,
            },
            { model: "claude-sonnet-4", modelProvider: "anthropic", contextTokens: 200_000 },
          ),
          "models.authStatus": {
            ts: 1,
            providers: [
              {
                provider: "anthropic",
                displayName: "Anthropic",
                status: "ok",
                profiles: [
                  authProfile(currentId),
                  authProfile("anthropic:shared-one"),
                  authProfile("anthropic:shared-two"),
                  authProfile(expiredId, "expired"),
                  authProfile(currentBlockedId, "static", "claude-sonnet-4"),
                  authProfile(otherBlockedId, "static", "claude-opus-4"),
                ],
              },
            ],
          },
          "models.list": {
            commands: [],
            models,
            accountSelection: {
              kind: "shared",
              label: "Current Anthropic account",
              authProfileId: currentId,
              source: "user-link",
            },
          },
          "users.listModelAccounts": { profileId: "test-person", accounts: [], links: [] },
        },
      });
      await page.goto(`${suite.server.baseUrl}chat`);
      const composer = page.locator(".agent-chat__input").first();
      const model = composer.locator('[data-chat-model-select="true"]');
      await expect.poll(() => model.getAttribute("aria-busy")).toBe("false");
      await composer.locator("textarea").click();
      await model.click();

      const picker = composer.locator(".chat-controls__model-picker");
      const trigger = picker.locator(".chat-controls__account-trigger");
      await trigger.click();
      const sharedOption = (profileId: string) =>
        picker.locator(`[data-chat-account-option="account:${profileId}"]`);
      for (const profileId of sharedIds) {
        await expect.poll(() => sharedOption(profileId).isVisible()).toBe(true);
        await expect.poll(() => sharedOption(profileId).textContent()).toContain(profileId);
      }
      await expect.poll(() => sharedOption(expiredId).count()).toBe(0);
      await expect.poll(() => sharedOption(currentId).count()).toBe(0);
      await expect.poll(() => sharedOption(currentBlockedId).count()).toBe(0);
      await expect.poll(() => sharedOption(otherBlockedId).isVisible()).toBe(true);
      await expect
        .poll(() => picker.locator('[data-chat-account-option="current"]').count())
        .toBe(1);
      const patch = gateway.waitForRequest("sessions.patch");
      await sharedOption(sharedIds[0]).click();
      expect((await patch).params).toMatchObject({
        expectedSessionId: `session:${sessionKey}`,
        key: sessionKey,
        model: `anthropic/claude-sonnet-4@${sharedIds[0]}`,
      });
    });
  });

  it.each(["chat", "new"])(
    "keeps independent model and effort controls within the %s composer",
    async (route) => {
      await suite.withPage({ viewport: { width: 393, height: 852 } }, async ({ page }) => {
        const longName =
          "Long catalog display name for a model with a very large context window and detailed reasoning capabilities";
        const thinkingLevels = [
          { id: "low", label: "Low" },
          { id: "high", label: "High" },
        ];
        const gateway = await installMockGateway(page, {
          agentModel: "openai/gpt-5.6-luna",
          models: [
            {
              id: "gpt-5.6-luna",
              provider: "openai",
              name: longName,
              reasoning: true,
              thinkingLevels,
            },
            {
              id: "speed-only",
              provider: "openai",
              name: "Speed only",
              reasoning: false,
              thinkingLevels: [],
            },
            {
              id: "basic",
              provider: "example",
              name: "Basic",
              reasoning: false,
              thinkingLevels: [],
            },
          ],
          methodResponses: {
            "sessions.list": modelSessionList(
              {
                key: "agent:main:main",
                kind: "direct",
                model: "gpt-5.6-luna",
                modelProvider: "openai",
                updatedAt: 1,
                contextTokens: 200_000,
                totalTokens: 46_000,
                totalTokensFresh: true,
              },
              {
                model: "gpt-5.6-luna",
                modelProvider: "openai",
                thinkingDefault: "high",
                thinkingLevels,
                contextTokens: 200_000,
              },
            ),
          },
        });
        await page.goto(`${suite.server.baseUrl}${route}`);
        const composer = page.locator(".agent-chat__input").first();
        const model = composer.locator('[data-chat-model-select="true"]');
        const effort = composer.locator('[data-chat-thinking-select="true"]');
        await expect.poll(() => model.getAttribute("aria-label")).toContain(longName);
        await composer.locator("textarea").click();
        await expect.poll(() => effort.isVisible()).toBe(true);
        for (const width of [320, 375, 393, 430, 560, 768, 1280]) {
          await page.setViewportSize({ width, height: 900 });
          await composer.locator("textarea").click();
          await expectComposerControlsToFit(composer, {
            message: `nonoverlapping ${route} controls at ${width}px`,
          });
          const label = await model
            .locator(".chat-controls__inline-select-label")
            .evaluate((node) => ({
              content: node.textContent?.trim(),
              clipped: node.scrollWidth > node.clientWidth,
              overflow: getComputedStyle(node).overflow,
              textOverflow: getComputedStyle(node).textOverflow,
            }));
          expect(label).toEqual({
            content: longName,
            clipped: true,
            overflow: "hidden",
            textOverflow: "ellipsis",
          });
          expect(await model.getAttribute("aria-label")).toContain(longName);
          await model.click();
          const menu = composer.locator(".chat-controls__model-menu");
          await expect.poll(() => menu.isVisible()).toBe(true);
          expect(await menu.getByText(/^(?:Effort|Speed)$/).count()).toBe(0);
          expect(
            await menu.locator("[data-chat-thinking-slider], [data-chat-speed-option]").count(),
          ).toBe(0);
          await revealChatModelOption(composer, "openai/gpt-5.6-luna");
          await expect
            .poll(() => menu.getByRole("option", { name: new RegExp(longName) }).count())
            .toBe(1);
          await menu.locator("[data-chat-model-search]").fill("");
          await page.keyboard.press("Escape");
          await expect
            .poll(() => model.evaluate((node) => node === document.activeElement))
            .toBe(true);
        }
        await page.setViewportSize({ width: 393, height: 852 });
        await page.emulateMedia({ reducedMotion: "no-preference" });
        await composer.locator("textarea").click();
        await expect.poll(() => composer.getAttribute("data-composer-layout")).toBeNull();
        await composer.evaluate(async (input) => {
          await Promise.all(input.getAnimations().map((animation) => animation.finished));
        });
        const needle = effort.locator(".chat-controls__effort-gauge-needle");
        const needleAngle = () =>
          needle.evaluate((node) => {
            const matrix = new DOMMatrixReadOnly(getComputedStyle(node).transform);
            return Math.round((Math.atan2(matrix.b, matrix.a) * 180) / Math.PI);
          });
        await expect.poll(needleAngle).toBe(120);
        expect(
          await needle.evaluate((node) =>
            Number.parseFloat(getComputedStyle(node).transitionDuration),
          ),
        ).toBeGreaterThan(0);
        expect(await needle.evaluate((node) => node.namespaceURI)).toBe(
          "http://www.w3.org/2000/svg",
        );
        await effort.click();
        const slider = composer.locator('[data-chat-thinking-slider="true"]');
        await expect.poll(() => slider.isVisible()).toBe(true);
        await slider.press("Home");
        await expect.poll(() => effort.getAttribute("data-chat-thinking-value")).toBe("low");
        await expect.poll(needleAngle).toBe(-120);
        if (route === "chat") {
          expect((await gateway.waitForRequest("sessions.patch")).params).toMatchObject({
            key: "agent:main:main",
            thinkingLevel: "low",
          });
        }
        await page.emulateMedia({ reducedMotion: "reduce" });
        expect(await needle.evaluate((node) => getComputedStyle(node).transitionProperty)).toBe(
          "none",
        );
        await slider.press("End");
        await expect.poll(() => effort.getAttribute("data-chat-thinking-value")).toBe("high");
        expect(await needleAngle()).toBe(120);
        await slider.hover();
        const openTooltips = page.locator("openclaw-tooltip[open]");
        await expect.poll(() => openTooltips.count()).toBe(0);
        expect(await slider.evaluate((node) => node === document.activeElement)).toBe(true);
        await effort.hover();
        await expect.poll(() => openTooltips.count()).toBe(0);
        expect(await slider.isVisible()).toBe(true);
        expect(await slider.inputValue()).toBe("1");
        expect(await effort.getAttribute("data-chat-thinking-value")).toBe("high");
        expect(await slider.evaluate((node) => node === document.activeElement)).toBe(true);
        if (route === "chat") {
          await gateway.waitForRequest("sessions.patch", { match: { thinkingLevel: "high" } });
          const box = await slider.boundingBox();
          if (!box) {
            throw new Error("Compact effort slider must be visible");
          }
          const y = box.y + box.height / 2;
          const low = { thinkingLevel: "low" };
          const beforeClick = (await gateway.getRequests("sessions.patch", low)).length;
          await page.mouse.click(box.x + 8, y);
          await expect.poll(() => slider.getAttribute("aria-valuetext")).toBe("Low");
          expect(
            (
              await gateway.waitForRequest("sessions.patch", {
                after: beforeClick,
                match: low,
              })
            ).params,
          ).toMatchObject({ key: "agent:main:main", thinkingLevel: "low" });

          const high = { thinkingLevel: "high" };
          const beforeDrag = (await gateway.getRequests("sessions.patch", high)).length;
          await page.mouse.move(box.x + 8, y);
          await page.mouse.down();
          await page.mouse.move(box.x + box.width - 8, y, { steps: 12 });
          await page.mouse.up();
          await expect.poll(() => slider.getAttribute("aria-valuetext")).toBe("High");
          expect(
            (
              await gateway.waitForRequest("sessions.patch", {
                after: beforeDrag,
                match: high,
              })
            ).params,
          ).toMatchObject({ key: "agent:main:main", thinkingLevel: "high" });
        }
        await page.keyboard.press("Escape");
        await expect.poll(() => slider.isVisible()).toBe(false);
        await expect
          .poll(() => effort.evaluate((node) => node === document.activeElement))
          .toBe(true);
        if (route === "chat") {
          await page.setViewportSize({ width: 1180, height: 900 });
          await selectChatLayoutAction(page, "Open split view");
          const panes = page.locator(".chat-split-view__pane .agent-chat__input");
          await expect.poll(() => panes.count()).toBe(2);
          await expect
            .poll(() =>
              panes.evaluateAll((inputs) =>
                inputs.every((input) => input.getBoundingClientRect().width <= 480),
              ),
            )
            .toBe(true);
          await expectComposerControlsToFit(panes, { count: 2, minimumEffortWidth: 0 });
        }
        await model.click();
        await composer.locator("[data-chat-model-search]").fill("Speed only");
        await composer.locator('[data-chat-model-option="openai/speed-only"]').click();
        if (route === "chat") {
          await expect
            .poll(async () =>
              (await gateway.getRequests("sessions.patch")).map(({ params }) => params),
            )
            .toContainEqual({
              expectedSessionId: "session:agent:main:main",
              key: "agent:main:main",
              model: "openai/speed-only",
            });
        } else {
          await expect.poll(() => effort.count()).toBe(1);
          await expect.poll(() => effort.getAttribute("aria-label")).toBe("Speed: Standard");
          await effort.click();
          await expect
            .poll(() =>
              composer.locator('[data-chat-speed-option="on"]').getAttribute("aria-checked"),
            )
            .toBe("false");
          await model.click();
          await selectChatModelOption(composer, "example/basic");
          await expect.poll(() => effort.count()).toBe(0);
        }
      });
    },
  );
  it.each([
    { provider: "openai", reasoning: false, capability: "non-reasoning" },
    { provider: "example", reasoning: false, capability: "non-reasoning" },
    { provider: "metadata-fixture", reasoning: true, capability: "no-effort" },
  ])(
    "keeps $provider $capability capabilities reachable without a model-menu bridge",
    async ({ provider, reasoning }) => {
      await suite.withPage({ viewport: { width: 320, height: 852 } }, async ({ page }) => {
        const gateway = await installMockGateway(page, {
          agentModel: `${provider}/basic`,
          models: [
            {
              id: "basic",
              provider,
              name: "Basic",
              reasoning,
              thinkingLevels: [],
              thinkingDefault: "off",
            },
          ],
          methodResponses: {
            "sessions.list": modelSessionList(
              {
                key: "agent:main:main",
                kind: "direct",
                model: "basic",
                modelProvider: provider,
                thinkingLevels: [],
                thinkingDefault: "off",
                contextTokens: 200_000,
                totalTokens: 46_000,
                totalTokensFresh: true,
                updatedAt: 1,
              },
              {
                model: "basic",
                modelProvider: provider,
                thinkingLevels: [],
                thinkingDefault: "off",
                contextTokens: 200_000,
              },
            ),
          },
        });
        await page.goto(`${suite.server.baseUrl}chat`);
        const composer = page.locator(".agent-chat__input");
        const model = composer.locator('[data-chat-model-select="true"]');
        await expect.poll(() => model.getAttribute("aria-busy")).toBe("false");
        const effort = composer.locator('[data-chat-thinking-select="true"]');
        if (provider !== "openai") {
          await expect.poll(() => effort.count()).toBe(0);
          expect(
            (await gateway.getRequests("sessions.patch")).some(
              ({ params }) => params && Object.hasOwn(params, "thinkingLevel"),
            ),
          ).toBe(false);
          return;
        }
        await expect.poll(() => effort.getAttribute("aria-label")).toBe("Speed: Standard");
        await composer.locator("textarea").click();
        await expectComposerControlsToFit(composer);
        await effort.click();
        expect(await composer.locator("[data-chat-thinking-slider]").count()).toBe(0);
        await composer.getByRole("radio", { name: "Fast", exact: true }).click();
        expect((await gateway.waitForRequest("sessions.patch")).params).toMatchObject({
          key: "agent:main:main",
          fastMode: true,
        });
        await expect.poll(() => effort.getAttribute("aria-label")).toBe("Speed: Fast");
        await page.keyboard.press("Escape");
        await expect
          .poll(() => effort.evaluate((node) => node === document.activeElement))
          .toBe(true);
      });
    },
  );
});
