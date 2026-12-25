import type { Page, Locator } from "playwright";
import { expect, it } from "vitest";
import { defaultControlUiFeatureMethods } from "../test-helpers/control-ui-e2e.ts";
import {
  captureUiProof,
  createChatFlowE2eSuite,
  expectRequestCountStable,
  installMockGateway,
} from "./chat-flow.test-support.ts";

const suite = createChatFlowE2eSuite();
const people = [
  { profileId: "harper", displayName: "Harper", online: true },
  { profileId: "henry", displayName: "Henry", online: false },
];

function withMentions(
  options: {
    route?: "chat" | "new";
    deferred?: boolean;
    reducedMotion?: "reduce";
    viewport?: { width: number; height: number };
  },
  run: (fixture: {
    page: Page;
    input: Locator;
    rawValue: Locator;
    menu: Locator;
    gateway: Awaited<ReturnType<typeof installMockGateway>>;
  }) => Promise<void>,
) {
  const {
    route = "chat",
    deferred = false,
    reducedMotion,
    viewport = { width: 1440, height: 900 },
  } = options;
  return suite.withPage({ viewport, colorScheme: "dark", reducedMotion }, async ({ page }) => {
    const gateway = await installMockGateway(page, {
      featureMethods: [...defaultControlUiFeatureMethods, "users.mentionable"],
      presenceUsers: [
        { self: true, id: "sender", identity: { type: "profile", id: "sender" }, name: "Sender" },
      ],
      ...(deferred
        ? { deferredMethods: ["users.mentionable"] }
        : { methodResponses: { "users.mentionable": { users: people, truncated: false } } }),
    });
    await page.goto(`${suite.server.baseUrl}${route}`, { waitUntil: "domcontentloaded" });
    const composer = page.locator(
      route === "chat" ? ".agent-chat__composer-combobox" : ".new-session-page__composer",
    );
    const input = composer.getByRole("textbox");
    const rawValue = composer.locator("textarea");
    const menu = page.getByRole("listbox", { name: "Mention a person" });
    await run({ page, input, rawValue, menu, gateway });
  });
}

suite.define(() => {
  it.each(["active", "already open", "in name", "refocused", "past end", "deleted"] as const)(
    "restores only an active mention after reconnecting: %s",
    async (mode) => {
      await withMentions({}, async ({ page, input, rawValue, menu, gateway }) => {
        await input.waitFor();
        if (mode === "already open") {
          await input.pressSequentially("@h");
          await menu.getByRole("option").nth(1).waitFor();
        }
        const before = (await gateway.getRequests("users.mentionable")).length;
        await gateway.setOnline(false);
        await page.waitForFunction(
          () => window.openclawControlUi?.snapshot().gatewayPhase === "reconnecting",
        );
        if (mode === "deleted") {
          await input.fill("Ask @Harper ");
        } else if (mode === "past end") {
          await input.fill("the project plan");
          await input.press(process.platform === "darwin" ? "Meta+ArrowUp" : "Control+Home");
        }
        await input.pressSequentially(mode === "already open" ? "a" : "@");
        if (mode === "in name") {
          await input.pressSequentially("ha name");
          for (const key of Array.from("a name", () => "ArrowLeft")) {
            await input.press(key);
          }
        } else if (mode === "deleted") {
          await input.press("Backspace");
          expect(await rawValue.inputValue()).toBe("Ask @Harper ");
        } else if (mode === "refocused") {
          await input.blur();
          await input.focus();
        } else if (mode === "past end") {
          await input.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
        }
        await gateway.setOnline(true);
        await page.waitForFunction(
          () => window.openclawControlUi?.snapshot().gatewayPhase === "connected",
        );
        if (mode === "active" || mode === "already open" || mode === "in name") {
          await expect.poll(() => menu.getByRole("option").count()).toBe(2);
          const lookups = await gateway.getRequests("users.mentionable");
          expect(lookups).toHaveLength(before + 1);
          if (mode === "already open") {
            expect(lookups.at(-1)).toMatchObject({ params: { query: "ha" } });
          }
          await menu.getByRole("option").first().click();
          expect(await rawValue.inputValue()).toBe("@Harper ");
        } else {
          await expectRequestCountStable(gateway, "users.mentionable", 0);
          expect(await menu.isVisible()).toBe(false);
          expect(await input.isEditable()).toBe(true);
        }
      });
    },
  );

  for (const route of ["chat", "new"] as const) {
    it(route + " mentions a person after literal backticks in prose", async () => {
      await withMentions({ route }, async ({ page, input, rawValue, menu, gateway }) => {
        const prefix =
          "When using ``` in the input field, the code block is clipped. Please fix. cc ";
        await input.fill(prefix);
        await input.pressSequentially("@ha");
        await expect.poll(() => menu.getByRole("option").count()).toBe(2);
        expect(await gateway.waitForRequest("users.mentionable")).toMatchObject({
          params: { query: "ha" },
        });
        await captureUiProof(suite, page, "literal-backticks", `${route}-picker.png`);
        await menu.getByRole("option").first().click();
        expect(await rawValue.inputValue()).toBe(prefix + "@Harper ");
        const mention = input.locator(".chat-composer-mention");
        expect(await mention.textContent()).toContain("Harper");
        expect(await mention.getAttribute("data-profile-id")).toBe("harper");
      });
    });
    it.each(["prose", "caret"] as const)(
      route + " dismisses a mention on %s and ignores stale results",
      async (mode) => {
        const deferred = mode === "prose";
        await withMentions(
          { route, deferred },
          async ({ page, input, rawValue, menu, gateway }) => {
            await input.waitFor();
            await page.clock.install();
            const prefix = "Please review ";
            const suffix = "the project plan";
            if (!deferred) {
              await input.fill(prefix + suffix);
              await input.press(process.platform === "darwin" ? "Meta+ArrowUp" : "Control+Home");
              for (const key of Array.from(prefix, () => "ArrowRight")) {
                await input.press(key);
              }
            }
            await input.pressSequentially("@");
            await page.clock.fastForward(150);
            await (deferred ? menu : menu.getByRole("option").nth(1)).waitFor();
            expect(await gateway.waitForRequest("users.mentionable")).toMatchObject({
              params: { query: "" },
            });
            await input.press(
              deferred ? "Space" : process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End",
            );
            await menu.waitFor({ state: "detached" });
            await input.pressSequentially(deferred ? "please review" : " with next steps");
            if (deferred) {
              await gateway.resolveDeferred("users.mentionable", {
                users: people,
                truncated: false,
              });
            }
            await page.clock.fastForward(500);
            expect(await gateway.getRequests("users.mentionable")).toHaveLength(1);
            expect(await menu.count()).toBe(0);
            const expected = deferred
              ? "@ please review"
              : prefix + "@" + suffix + " with next steps";
            expect(await rawValue.inputValue()).toBe(expected);
            if (deferred) {
              await input.press("Shift+Enter");
              expect(await rawValue.inputValue()).toBe(expected + "\n");
            }
            expect(await input.locator(".chat-composer-mention").count()).toBe(0);
          },
        );
      },
    );
  }

  it("searches refined queries on the server and reuses exact results on backspace", async () => {
    await withMentions({}, async ({ input, rawValue, menu, gateway }) => {
      await input.fill("@h");
      await expect.poll(() => menu.getByRole("option").count()).toBe(2);
      await gateway.setMethodResponse("users.mentionable", {
        users: people.slice(0, 1),
        truncated: false,
      });
      await input.press("a");
      await expect.poll(() => menu.getByRole("option").count()).toBe(1);
      expect(await menu.textContent()).toContain("Harper");
      expect(await menu.textContent()).not.toContain("Henry");
      await input.press("Backspace");
      await expect.poll(() => menu.getByRole("option").count()).toBe(2);
      await expectRequestCountStable(gateway, "users.mentionable", 2);
      await input.press("ArrowDown");
      await input.press("Enter");
      expect(await rawValue.inputValue()).toBe("@Henry ");
    });
  });

  it("shows the full access notice in a narrow composer", async () => {
    await withMentions(
      { deferred: true, viewport: { width: 390, height: 844 } },
      async ({ input, menu, gateway }) => {
        await input.fill("@ha");
        await gateway.waitForRequest("users.mentionable");
        await gateway.rejectDeferred("users.mentionable", {
          code: "FORBIDDEN",
          message: "Synthetic access refusal",
        });
        const status = menu.getByRole("status").locator(".oc-menu-heading__label");
        await expect
          .poll(() => status.textContent())
          .toContain("Sign in or ask an admin for help.");
        expect(
          await status.evaluate((label) => label.scrollWidth - label.clientWidth),
        ).toBeLessThanOrEqual(1);
      },
    );
  });

  it("reserves three person rows while loading and respects reduced motion", async () => {
    await withMentions(
      { deferred: true, reducedMotion: "reduce" },
      async ({ input, menu, gateway }) => {
        await input.fill("@ha");
        await gateway.waitForRequest("users.mentionable");
        expect(await menu.textContent()).toContain("Mention a person");
        expect(await menu.textContent()).not.toContain("Loading people");
        expect(await menu.locator(".mention-menu__loading").count()).toBe(3);
        expect(await menu.getByRole("option").count()).toBe(0);
        expect(
          await menu.evaluate((element) => {
            const currentSkeleton = element.querySelector(".mention-menu__loading .skeleton");
            return currentSkeleton
              ? getComputedStyle(currentSkeleton, "::after").animationName
              : null;
          }),
        ).toBe("none");
        const loading = await menu.boundingBox();
        await gateway.resolveDeferred("users.mentionable", {
          users: [...people, { profileId: "hazel", displayName: "Hazel", online: false }],
          truncated: false,
        });
        await expect.poll(() => menu.getByRole("option").count()).toBe(3);
        const ready = await menu.boundingBox();
        expect(loading).not.toBeNull();
        expect(ready).not.toBeNull();
        expect(ready!.height).toBeCloseTo(loading!.height, 1);
        expect(ready!.y).toBeCloseTo(loading!.y, 1);
      },
    );
  });
});
