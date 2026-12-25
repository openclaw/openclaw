import type { Page } from "playwright";
import { expect, it } from "vitest";
import type { ModelCatalogEntry } from "../api/types.ts";
import { nativeRuntime } from "../test-helpers/chat-model.ts";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import {
  createNewSessionPageE2eSuite,
  installMockGateway,
  openEnvironmentPicker,
  pollAttribute,
} from "./new-session-page.test-support.ts";
const suite = createNewSessionPageE2eSuite();
const desktop = { width: 1280, height: 900 };
const mobile = { width: 393, height: 852 };
async function withPage(
  viewport: { width: number; height: number },
  run: (page: Page) => Promise<void>,
) {
  const context = await suite.browser.newContext({ viewport, colorScheme: "dark" });
  try {
    await run(await context.newPage());
  } finally {
    await context.close();
  }
}
const trigger = (page: Page, name: string) => page.locator(`#new-session-${name}-trigger`);
function models(available = true, restoredLabel?: string): ModelCatalogEntry[] {
  const hosted: NonNullable<ModelCatalogEntry["agentRuntime"]> = {
    id: "agentsapi",
    source: "model",
    cloudPlacementSupported: false,
    workspaceEnvironment: {
      kind: "provider-hosted",
      label: restoredLabel ?? "OpenAI (Agents API)",
    },
  };
  const choice: NonNullable<ModelCatalogEntry["runtimeChoices"]>[number] = {
    available,
    agentRuntime: hosted,
    ...(available ? {} : { unavailableReason: "missing-auth" }),
  };
  const model: ModelCatalogEntry = {
    id: "gpt-5.5",
    name: "GPT-5.5",
    provider: "openai",
    available: true,
    agentRuntime: hosted,
    runtimeChoices: restoredLabel ? [] : [choice],
  };
  if (!restoredLabel) {
    model.agentRuntime = nativeRuntime();
  }
  return [model];
}
const responses = {
  "environments.list": {
    environments: [],
    profiles: ["aws", "daytona"].map((providerId) => ({
      id: providerId,
      providerId,
      trust: "disposable",
      executionModes: ["worker-turn"],
    })),
  },
  "worktrees.branches": {
    branches: [{ kind: "local", name: "main" }],
    defaultBranch: "main",
    headBranch: "main",
    repositoryStatus: "git",
  },
  "models.list": { models: models() },
  "sessions.create": { key: "agent:main:hosted-proof" },
};
suite.define(() => {
  it("pairs the hosted environment with its runtime and preserves local draft intent on return", () =>
    withPage(desktop, async (page) => {
      const gateway = await installMockGateway(page, {
        workspace: "/home/peter/openclaw",
        workspaceGit: true,
        featureMethods: [
          "chat.metadata",
          "chat.startup",
          "sessions.create",
          "sessions.dispatch",
          "environments.list",
          "projects.list",
          "worktrees.branches",
        ],
        methodResponses: responses,
      });
      await page.goto(suite.server.baseUrl + "new");
      await page.locator(".new-session-page__message").waitFor();
      await openEnvironmentPicker(page);
      const surface = page.locator(".oc-popover.new-session-page__where-popover");
      const option = surface.locator('[data-value="runtime:agentsapi"]');
      await option.waitFor();
      await surface.getByRole("searchbox").fill("Agents API");
      expect(await option.isVisible()).toBe(true);
      await option.focus();
      await page.keyboard.press("Enter");
      const where = trigger(page, "where");
      await pollAttribute(where, "data-hosted-runtime").toBe("agentsapi");
      await where.waitFor();
      expect(await where.textContent()).toContain("OpenAI (Agents API)");
      expect(await trigger(page, "project").count()).toBe(0);
      expect(await trigger(page, "checkout").count()).toBe(0);
      await openEnvironmentPicker(page);
      expect(await option.getAttribute("aria-pressed")).toBe("true");
      await surface.getByRole("searchbox").fill("");
      await surface.locator('[data-value="gateway"]').click();
      await pollAttribute(where, "data-hosted-runtime").toBeNull();
      await trigger(page, "project").waitFor();
      expect(await trigger(page, "project").textContent()).toContain("openclaw");
      await openEnvironmentPicker(page);
      await option.click();
      await page.locator(".new-session-page__message").fill("Calculate a small table");
      await page.getByRole("button", { name: "Start session" }).click();
      const create = await gateway.waitForRequest("sessions.create");
      expect(create.params).toMatchObject({
        agentId: "main",
        model: "openai/gpt-5.5",
        agentRuntime: "agentsapi",
        message: "Calculate a small table",
      });
      for (const key of [
        "cwd",
        "projectId",
        "projectGitUrl",
        "repository",
        "worktree",
        "worktreeSource",
        "catalogId",
      ]) {
        expect(create.params).not.toHaveProperty(key);
      }
      expect(await gateway.getRequests("sessions.dispatch")).toHaveLength(0);
    }));
  it("keeps loading and unavailable hosted choices honest on mobile", () =>
    withPage(mobile, async (page) => {
      const gateway = await installMockGateway(page, {
        workspace: "/home/peter/openclaw",
        deferredMethods: ["models.list"],
        methodResponses: responses,
      });
      await page.goto(suite.server.baseUrl + "new");
      await page.locator(".new-session-page__message").waitFor();
      await openEnvironmentPicker(page);
      const picker = page.locator(".oc-popover.new-session-page__where-popover");
      await picker.getByRole("searchbox").fill("Agents API");
      await picker.getByRole("status").waitFor();
      await gateway.resolveDeferred("models.list", { models: models(false) });
      const option = picker.locator('[data-value="runtime:agentsapi"]');
      await pollAttribute(option, "aria-disabled").toBe("true");
      await option.waitFor();
      expect(await option.getAttribute("aria-description")).toBe(
        "This hosted workspace isn’t available. Check its setup or choose another workspace. " +
          "Requires the enabled Agents API plugin, a compatible API-key model, and a hosted environment. " +
          "ChatGPT subscriptions are not supported.",
      );
      await option.focus();
      await page.keyboard.press("Enter");
      expect(await trigger(page, "where").getAttribute("data-hosted-runtime")).toBeNull();
      expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
    }));
  for (const [viewport, theme] of [
    [mobile, "dark"],
    [desktop, "light"],
  ] as const) {
    it(`scrolls hosted guidance without moving the Where picker at ${viewport.width}px`, () =>
      withPage(viewport, async (page) => {
        const catalog = models(false);
        const model = catalog[0]!;
        const choice = model.runtimeChoices![0]!;
        model.runtimeChoices = [
          {
            ...choice,
            agentRuntime: {
              ...choice.agentRuntime,
              id: "research",
              workspaceEnvironment: { kind: "provider-hosted", label: "Research workspace" },
            },
          },
          choice,
        ];
        await installMockGateway(page, {
          methodResponses: { ...responses, "models.list": { models: catalog } },
        });
        await page.goto(suite.server.baseUrl + "new");
        await page.locator(".new-session-page__message").waitFor();
        await evaluateControlUiContext(page, (context, mode) => context.theme.setMode(mode), theme);
        await openEnvironmentPicker(page);
        const picker = page.locator(".oc-popover.new-session-page__where-popover");
        const search = picker.getByRole("searchbox");
        const tip = picker.getByRole("tooltip");
        await picker.locator('[data-value="runtime:research"]').hover();
        await tip.waitFor();
        const short = await tip.boundingBox();
        const option = picker.locator('[data-value="runtime:agentsapi"]');
        await option.focus();
        await page.keyboard.press("Enter");
        const reason = picker.getByText(/ChatGPT subscriptions are not supported/);
        await reason.waitFor({ timeout: 4000 });
        const bounds = () =>
          Promise.all(
            [tip, picker, search, option, trigger(page, "where")].map((element) =>
              element.boundingBox(),
            ),
          );
        const before = await bounds();
        expect(before[0]).toMatchObject({ width: short!.width, height: short!.height });
        expect(
          await reason.evaluate(
            (el) =>
              el.scrollTop === 0 &&
              el.scrollHeight > el.clientHeight &&
              el.scrollWidth <= el.clientWidth,
          ),
        ).toBe(true);
        for (const box of before) {
          expect(box).not.toBeNull();
          expect(box!.x).toBeGreaterThanOrEqual(0);
          expect(box!.y).toBeGreaterThanOrEqual(0);
          expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width);
          expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height);
        }
        await page.keyboard.press("PageDown");
        expect(await reason.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
        await page.keyboard.press("End");
        await expect
          .poll(() =>
            reason.evaluate(
              (el) => el.scrollTop > 0 && el.scrollHeight - el.scrollTop <= el.clientHeight + 1,
            ),
          )
          .toBe(true);
        expect(await bounds()).toEqual(before);
        expect(
          await page.evaluate(
            () =>
              document.documentElement.scrollWidth <= innerWidth &&
              document.documentElement.scrollHeight <= innerHeight,
          ),
        ).toBe(true);
        await page.keyboard.press("Home");
        expect(await reason.evaluate((el) => el.scrollTop)).toBe(0);
        await page.keyboard.press("Escape");
        expect(await option.evaluate((el) => el === document.activeElement)).toBe(true);
        expect(await search.isVisible()).toBe(true);
      }));
  }
  it("restores the hosted environment from model preferences without exposing local projects", () =>
    withPage(mobile, async (page) => {
      const label = "OpenAI (Agents API) · Research and analysis workspace";
      await installMockGateway(page, {
        workspace: "/home/peter/openclaw",
        workspaceGit: true,
        methodResponses: { ...responses, "models.list": { models: models(true, label) } },
      });
      await page.goto(suite.server.baseUrl + "new");
      const where = trigger(page, "where");
      await pollAttribute(where, "data-hosted-runtime").toBe("agentsapi");
      await where.waitFor();
      expect(await trigger(page, "project").count()).toBe(0);
      expect(await where.getAttribute("aria-label")).toContain(label);
      await openEnvironmentPicker(page);
      expect(
        await page.locator('[data-value="runtime:agentsapi"]').getAttribute("aria-pressed"),
      ).toBe("true");
      const local = page.locator('[data-value="gateway"]');
      expect(await local.getAttribute("aria-disabled")).toBe("true");
      expect(await local.getAttribute("aria-description")).toBe(
        "Choose a model that can run outside a hosted workspace to use this option.",
      );
    }));
});
