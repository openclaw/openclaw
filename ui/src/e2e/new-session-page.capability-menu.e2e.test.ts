import { expect, it } from "vitest";
import {
  createNewSessionPageE2eSuite,
  installMockGateway,
} from "./new-session-page.test-support.ts";

const suite = createNewSessionPageE2eSuite();
const draftAccess = {
  allowedSessionVisibilities: ["shared", "draft"],
  hasMultipleSessionSharingIdentities: true,
  operatorScopes: ["operator.read", "operator.write", "operator.admin"],
} satisfies NonNullable<Parameters<typeof installMockGateway>[1]>;
const config = {
  mcp: { servers: { github: { enabled: true, url: "https://mcp.example.test" } } },
  tools: { web: { search: { provider: "brave" } } },
};
const methodResponses = {
  "config.get": {
    raw: JSON.stringify(config),
    hash: "new-session-capabilities",
    sourceConfig: config,
    runtimeConfig: config,
    config,
  },
  "skills.status": {
    skills: [
      {
        name: "Release",
        skillKey: "release",
        disabled: false,
        blockedByAllowlist: false,
        missing: { anyBins: [], bins: [], env: [], config: [], os: [] },
      },
    ],
  },
  "sessions.create": { key: "agent:main:new-session-capabilities", runStarted: true },
};

suite.define(() => {
  it.each([
    [1280, 900],
    [390, 844],
  ])(
    "opens Plugins on a held click while returning from Skills at %i × %i",
    async (width, height) => {
      await suite.withPage({ viewport: { width, height } }, async ({ page }) => {
        const skills = Array.from({ length: 24 }, (_, index) => ({
          ...methodResponses["skills.status"].skills[0],
          name: `Skill ${index}`,
          skillKey: `skill-${index}`,
        }));
        await installMockGateway(page, {
          ...draftAccess,
          methodResponses: { ...methodResponses, "skills.status": { skills } },
        });
        await page.goto(`${suite.server.baseUrl}new`);
        await page.getByRole("switch", { name: /^Draft:/ }).click();
        const composer = page.locator(".new-session-page__composer");
        const menu = composer.locator(".agent-chat__capability-menu");
        const panel = menu.locator(".oc-menu");
        await composer.getByRole("button", { name: "Add attachment" }).click();
        await expect.poll(() => panel.getAttribute("data-phase")).toBe("open");
        const openSkills = menu.locator('[data-value="open-skills"]');
        await openSkills.waitFor();
        await panel.click({ trial: true });
        const rootHeight = await panel.evaluate(
          (element) => element.getBoundingClientRect().height,
        );
        await openSkills.click();
        await menu.locator('[data-value="skill:skill-0"]').waitFor();
        await expect
          .poll(() =>
            panel.evaluate(
              (element, initialHeight) =>
                element.getBoundingClientRect().height > initialHeight &&
                element.getAnimations().every((animation) => animation.playState === "finished"),
              rootHeight,
            ),
          )
          .toBe(true);
        await panel.evaluate((element) => {
          element.addEventListener("transitionrun", (event) => {
            if (event.target === element) {
              for (const animation of element.getAnimations()) {
                if (
                  animation instanceof CSSTransition &&
                  animation.transitionProperty === "height"
                ) {
                  animation.pause();
                  animation.currentTime = 0;
                }
              }
            }
          });
        });
        await menu.locator('[data-value="back"]').click();
        await expect
          .poll(() =>
            panel.evaluate((element) =>
              element.getAnimations().some((animation) => animation.playState === "paused"),
            ),
          )
          .toBe(true);
        const plugins = menu.locator('[data-value="open-connectors"]');
        await plugins.hover();
        await page.mouse.down();
        await panel.evaluate((element) =>
          element.getAnimations().forEach((animation) => animation.finish()),
        );
        await page.mouse.up();
        await expect.poll(() => menu.getAttribute("data-view")).toBe("connectors");
      });
    },
  );

  it.each([
    ["desktop", 1280, 900],
    ["mobile", 390, 844],
    ["atomic submission", 555, 1200],
  ] as const)("supports Draft capabilities on %s", async (mode, width, height) => {
    await suite.withPage({ viewport: { width, height } }, async ({ page }) => {
      const atomic = mode === "atomic submission";
      const gateway = await installMockGateway(
        page,
        atomic ? { ...draftAccess, methodResponses } : draftAccess,
      );
      await page.goto(`${suite.server.baseUrl}new`);
      const composer = page.locator(".new-session-page__composer");
      const menu = composer.locator(".agent-chat__capability-menu");
      const draft = page.getByRole("switch", { name: /^Draft:/ });
      await draft.waitFor({ state: "visible" });
      if (atomic) {
        await expect.poll(() => draft.getAttribute("aria-checked")).toBe("false");
        await draft.focus();
        await page.keyboard.press("Space");
        await expect.poll(() => draft.getAttribute("aria-checked")).toBe("true");
      } else {
        await draft.click();
        const toggle = page.locator(".new-session-page__draft-toggle");
        await expect.poll(() => toggle.getAttribute("aria-checked")).toBe("true");
        expect(await toggle.isVisible()).toBe(true);
        return;
      }
      await composer.getByRole("button", { name: "Add attachment" }).click();
      await menu.getByRole("menuitem", { name: /^Skills/ }).click();
      const release = menu.getByRole("menuitemcheckbox", { name: "Release" });
      await release.click();
      await menu.locator('[data-value="back"]').click();
      await menu.getByRole("menuitem", { name: /^Plugins/ }).click();
      await menu.getByRole("switch", { name: "github", exact: true }).click();
      await menu.locator('[data-value="back"]').click();
      await menu.getByRole("menuitemcheckbox", { name: "Web search" }).click();
      await page.locator(".new-session-page__message").fill("prepare the release");
      await composer.getByRole("button", { name: "Start session" }).click();
      expect((await gateway.waitForRequest("sessions.create")).params).toMatchObject({
        agentId: "main",
        message: "prepare the release",
        visibility: "draft",
        toolOverrides: {
          mcpServers: { github: false },
          skills: { release: false },
          webSearch: false,
        },
      });
      expect(await gateway.getRequests("sessions.create")).toHaveLength(1);
      expect(await gateway.getRequests("sessions.patch")).toHaveLength(0);
    });
  });
});
