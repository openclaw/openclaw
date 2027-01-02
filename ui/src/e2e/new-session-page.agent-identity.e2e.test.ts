import type { BrowserContextOptions, Page } from "playwright";
import { expect, it } from "vitest";
import { createPageOpener } from "./new-session-page.scenario.test-support.ts";
import {
  createNewSessionPageE2eSuite,
  installMockGateway,
  pollLocatorText,
  pollCount,
  pollValue,
  pollDisabled,
  pollAttribute,
} from "./new-session-page.test-support.ts";

const suite = createNewSessionPageE2eSuite();
const longName = "Deployment Safety and Release Verification Agent";

const agentsList = {
  agents: [
    { id: "main", workspace: "/home/operator/pacino", workspaceGit: true },
    { id: "research", workspace: "/home/operator/research", workspaceGit: true },
    { id: "release", workspace: "/home/operator/release", workspaceGit: true },
  ],
  defaultId: "main",
  mainKey: "main",
  scope: "agent",
};

const agentIdentities = {
  cases: (
    [
      ["main", "🎬", "Pacino", "workspace"],
      ["research", "A", "Assistant", "default"],
      ["release", "R", longName, "agent"],
    ] as const
  ).map(([agentId, avatar, name, nameSource]) => ({
    match: { agentId },
    response: { agentId, avatar, avatarStatus: "none", name, nameSource },
  })),
};

const CONTEXT: BrowserContextOptions = {
  locale: "en-US",
  serviceWorkers: "block",
  viewport: { height: 900, width: 1440 },
};

async function setTheme(page: Page, mode: "dark" | "light") {
  await page.emulateMedia({ colorScheme: mode });
  await page.evaluate((nextMode) => {
    const root = document.documentElement;
    root.dataset.themeMode = nextMode;
    root.dataset.themeResolved = nextMode;
    root.style.colorScheme = nextMode;
  }, mode);
}

suite.define(() => {
  const openPage = createPageOpener(suite);
  async function identityPage(options: Parameters<typeof installMockGateway>[1] = {}) {
    const page = await openPage(CONTEXT);
    const gateway = await installMockGateway(page, {
      defaultAgentId: "main",
      ...options,
      methodResponses: {
        "agent.identity.get": agentIdentities,
        "agents.list": agentsList,
        ...options.methodResponses,
      },
    });
    const picker = page.locator(".new-session-page__select--agent openclaw-agent-select");
    return { page, gateway, picker };
  }
  it("rescales the agent arc without synchronously reading its width during model search", async () => {
    const models = [{ id: "astr-one", name: "Astr One", provider: "example" }];
    const { page } = await identityPage({ models, methodResponses: { "models.list": { models } } });
    await page.addInitScript(() => {
      const readWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth")?.get;
      if (!readWidth) {
        throw new Error("Missing offsetWidth getter");
      }
      Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
        configurable: true,
        get(this: HTMLElement) {
          if (this.classList.contains("agent-arc")) {
            document.documentElement.setAttribute("data-arc-width-read", "true");
          }
          return readWidth.call(this);
        },
      });
    });
    await page.goto(`${suite.server.baseUrl}new?agent=main`);
    const arc = page.locator(".agent-arc");
    const neighbor = arc.locator('[data-off="1"]');
    const displacement = () =>
      neighbor.evaluate((face) => new DOMMatrix(getComputedStyle(face).transform).m41);
    await page.locator('[data-chat-model-select="true"]').click();
    const search = page.locator('[data-chat-model-search="true"]');
    await search.fill("astr");
    await page.locator('[data-chat-model-option="example/astr-one"]').first().waitFor();
    await arc.evaluate((element) => {
      element.style.width = "96px";
    });
    await expect.poll(displacement).toBe(12);
    await arc.evaluate((element) => {
      element.style.width = "48px";
    });
    await expect.poll(displacement).toBe(6);
    await search.fill("");
    await search.press("Escape");
    await search.waitFor({ state: "hidden" });
    expect(await page.locator("html").getAttribute("data-arc-width-read")).toBeNull();
  });

  it("drops a pending skill completion after an agent switch", async () => {
    const { page, gateway, picker } = await identityPage({
      deferredMethods: ["commands.list"],
      featureMethods: [
        "chat.metadata",
        "chat.startup",
        "commands.list",
        "sessions.create",
        "sessions.dispatch",
      ],
      methodResponses: {
        "chat.metadata": { models: [] },
      },
    });
    await page.goto(`${suite.server.baseUrl}new?agent=main`);
    await gateway.waitForRequest("agent.identity.get");
    const composer = page.locator(".new-session-page__composer textarea");
    await composer.fill("$");
    await composer.press("End");
    await composer.dispatchEvent("select");
    await gateway.waitForRequest("commands.list");

    await picker.evaluate((element) => {
      (element as HTMLElement & { onSelect: (agentId: string) => void }).onSelect("research");
    });
    await gateway.resolveDeferred("commands.list", {
      commands: [
        {
          name: "main_only",
          source: "skill",
          skillReferenceable: true,
          skillModelVisible: true,
        },
      ],
    });

    await pollLocatorText(picker.locator(".agent-select__label")).toBe("research");
    await pollCount(page.getByRole("listbox", { name: "Skill references" })).toBe(0);
    await pollValue(composer).toBe("$");
  });

  it.each(["dark", "light"] as const)(
    "uses resolved identity in the New Session hero and picker in %s mode",
    async (theme) => {
      const page = await openPage(CONTEXT);
      const gateway = await installMockGateway(page, {
        defaultAgentId: "main",
        methodResponses: { "agent.identity.get": agentIdentities, "agents.list": agentsList },
      });
      const picker = page.locator(".new-session-page__select--agent openclaw-agent-select");
      await setTheme(page, theme);
      await page.goto(`${suite.server.baseUrl}new?agent=main`);
      await gateway.waitForRequest("agent.identity.get");

      const hero = page.locator(".agent-chat__welcome h2");
      const sidebar = page.locator("openclaw-app-sidebar");
      await pollLocatorText(sidebar.locator(".sidebar-agent-card__name")).toContain("Pacino");
      await hero.waitFor();
      const welcomeEmoji = page.locator('.agent-arc__face[data-off="0"] .identity-avatar__text');
      await pollAttribute(welcomeEmoji, "data-avatar").toBe("🎬");
      await expect
        .poll(() => welcomeEmoji.evaluate((element) => getComputedStyle(element).fontSize))
        .toBe("51.84px");
      await picker.locator(".agent-select__label").waitFor();
      await page.waitForLoadState("networkidle");
      expect(await gateway.getRequests("agent.identity.get")).toMatchObject([
        { params: { agentId: "main" } },
      ]);
      await page.locator(".agent-arc__hit").click();
      await pollAttribute(picker.locator(".agent-select__trigger"), "aria-expanded").toBe("true");
      await pollLocatorText(hero).toBe("Pacino");
      await pollLocatorText(picker.locator(".agent-select__label")).toBe("Pacino");
      const selectedAgent = picker.locator(
        ".agent-select__option[data-agent-option][data-selected]",
      );
      await pollLocatorText(selectedAgent).toContain("Pacino");
      await expect
        .poll(() =>
          selectedAgent.evaluate(
            (element) =>
              document.activeElement?.getAttribute("aria-activedescendant") === element.id,
          ),
        )
        .toBe(true);
      const unnamedAgent = picker.getByRole("option", {
        name: "research",
        exact: true,
      });
      await pollLocatorText(unnamedAgent).toContain("research");
      const longNameAgent = picker.getByRole("option", { name: longName, exact: true });
      await pollLocatorText(longNameAgent).toContain(longName);
      await longNameAgent.hover();

      await unnamedAgent.click();
      await pollAttribute(page.locator('.agent-arc__face[data-off="0"]'), "data-agent-id").toBe(
        "research",
      );
      await pollLocatorText(hero).toBe("research");
      await pollLocatorText(picker.locator(".agent-select__label")).toBe("research");
      await picker.evaluate((element) => {
        (element as HTMLElement & { disabled: boolean }).disabled = true;
      });
      await pollDisabled(picker.locator(".agent-select__trigger")).toBe(true);
    },
  );
});
