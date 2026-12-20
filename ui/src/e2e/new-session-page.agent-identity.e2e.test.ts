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
  const longId = "support-customer-operations-finance-production-team-";
  const shortChoices = {
    ids: ["support-west", "support"],
    descriptions: ["support-west", "support"],
    query: "support",
    fragments: undefined,
  };
  const longChoices = {
    ids: [longId + "east", longId + "west"],
    descriptions: [`…-team-east · ${longId}east`, `…-team-west · ${longId}west`],
    query: "support-customer-operations",
    fragments: ["…-team-east", "…-team-west"],
  };
  const middleChoices = {
    ids: [
      "support-customer-operations-east-production-shared-finance",
      "support-customer-operations-west-production-shared-finance",
    ],
    descriptions: [
      "…tions-east-p… · support-customer-operations-east-production-shared-finance",
      "…tions-west-p… · support-customer-operations-west-production-shared-finance",
    ],
    query: "support-customer-operations",
    fragments: ["…tions-east", "…tions-west"],
  };
  const multipleChoices = [
    {
      group: "medium",
      prefix: "customer-support-prod-",
      suffixes: ["us", "uk"],
      selected: 0,
      selectedFragment: "us",
    },
    {
      group: "four",
      prefix: "customer-support-operations-production-",
      suffixes: [
        "billing-team-east",
        "billing-team-west",
        "finance-team-east",
        "finance-team-west",
      ],
      selected: 2,
      selectedFragment: "fina",
    },
    {
      group: "eight",
      prefix: "customer-support-production-",
      suffixes: [
        "a-core-bill-live-blue-region-east",
        "a-core-bill-live-blue-region-west",
        "b-core-bill-live-blue-region-east",
        "b-data-bill-live-blue-region-east",
        "b-data-paym-live-blue-region-east",
        "b-data-paym-test-blue-region-east",
        "b-data-paym-test-gold-region-east",
        "b-data-paym-test-gold-region-west",
      ],
      selected: 6,
      selectedFragment: "gold",
    },
    {
      group: "overlapping",
      prefix: "customer-support-production-",
      suffixes: [
        "bill-data-bill-live-data",
        "data-east-gold-gold-gold",
        "east-bill-data-bill-gold",
        "east-east-east-bill-data",
        "east-east-east-gold-bill",
        "gold-east-east-bill-live",
        "gold-east-live-live-bill",
        "live-gold-east-gold-east",
      ],
      selected: 0,
      selectedFragment: "bill",
    },
  ];
  it.each(
    [
      { width: 390, height: 844, touch: true },
      { width: 820, height: 1180, touch: true },
      { width: 1180, height: 820, touch: true },
      { width: 1440, height: 900, touch: false },
    ].flatMap((viewport) => multipleChoices.map((choices) => ({ viewport, choices }))),
  )(
    "identifies a selected agent among $choices.group similar IDs at $viewport.width px",
    async ({ viewport: { width, height, touch }, choices }) => {
      const ids = choices.suffixes.map((suffix) => choices.prefix + suffix);
      const page = await openPage({
        viewport: { width, height },
        hasTouch: touch,
        isMobile: touch,
        serviceWorkers: "block",
      });
      const gateway = await installMockGateway(page, {
        heldMethods: ["sessions.create"],
        methodResponses: {
          "agents.list": {
            agents: [
              { id: "main", name: "Mira", workspace: "/workspace/main" },
              ...ids.map((id) => ({ id, name: "Support", identity: { emoji: "🧭" } })),
            ],
            defaultId: "main",
            mainKey: "main",
            scope: "agent",
          },
        },
      });
      await page.goto(`${suite.server.baseUrl}new`);
      const trigger = page.locator(".new-session-page__select--agent .agent-select__trigger");
      await trigger.click();
      const options = ids.map((id) => page.getByRole("option", { name: new RegExp(id) }));
      for (const option of options) {
        await expect.poll(() => option.count()).toBe(1);
        expect(
          await option.locator(".agent-select__option-label").evaluate((label) => ({
            text: label.textContent,
            fits: label.scrollWidth <= label.clientWidth,
          })),
        ).toEqual({ text: "Support", fits: true });
      }
      const visibleIds = await Promise.all(
        options.map((option) =>
          option.evaluate((row) => {
            const badge = row.querySelector(".agent-select__badge");
            if (!badge?.firstChild) {
              return "";
            }
            if (badge.getBoundingClientRect().right > row.getBoundingClientRect().right) {
              return "";
            }
            const text = badge.textContent ?? "";
            const range = document.createRange();
            range.setStart(badge.firstChild, 0);
            let visible = "";
            for (let end = 1; end <= text.length; end++) {
              range.setEnd(badge.firstChild, end);
              if (range.getBoundingClientRect().right > badge.getBoundingClientRect().right) {
                break;
              }
              visible = text.slice(0, end);
            }
            return visible;
          }),
        ),
      );
      expect(new Set(visibleIds).size).toBe(ids.length);
      await options[choices.selected]!.click();
      await expect.poll(() => trigger.getAttribute("aria-label")).toContain(ids[choices.selected]);
      const badge = trigger.locator(".agent-select__badge");
      await expect.poll(() => badge.textContent()).toContain(choices.selectedFragment);
      const layout = await trigger.evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        const labelElement = element.querySelector(".agent-select__label")!;
        const label = labelElement.getBoundingClientRect();
        const badgeBounds = element.querySelector(".agent-select__badge")!.getBoundingClientRect();
        const chevron = element.querySelector(".agent-select__chevron")!.getBoundingClientRect();
        return {
          inside:
            badgeBounds.left >= bounds.left &&
            badgeBounds.right <= bounds.right &&
            badgeBounds.bottom <= bounds.bottom,
          inline: label.right <= badgeBounds.left && badgeBounds.right <= chevron.left,
          labelFits: labelElement.scrollWidth <= labelElement.clientWidth,
        };
      });
      expect(layout).toEqual({ inside: true, inline: true, labelFits: true });
      await page.locator(".new-session-page__message").fill("Support the release");
      await page.getByRole("button", { name: "Start session" }).click();
      expect((await gateway.waitForRequest("sessions.create")).params).toMatchObject({
        agentId: ids[choices.selected],
        message: "Support the release",
      });
    },
  );
  it.each([
    { width: 390, height: 844, touch: true, choices: shortChoices },
    { width: 820, height: 1180, touch: true, choices: shortChoices },
    { width: 1180, height: 820, touch: true, choices: shortChoices },
    { width: 1440, height: 900, touch: false, choices: shortChoices },
    { width: 390, height: 844, touch: true, choices: longChoices },
    { width: 1440, height: 900, touch: false, choices: longChoices },
    { width: 1440, height: 900, touch: false, choices: middleChoices },
  ])(
    "distinguishes identically named agents at $width px",
    async ({ width, height, touch, choices }) => {
      const page = await openPage({
        viewport: { width, height },
        hasTouch: touch,
        isMobile: touch,
        serviceWorkers: "block",
      });
      const gateway = await installMockGateway(page, {
        heldMethods: ["sessions.create"],
        methodResponses: {
          "agents.list": {
            agents: [
              { id: "main", name: "Mira", workspace: "/workspace/main" },
              ...choices.ids.map((id) => ({ id, name: "Support", identity: { emoji: "🧭" } })),
              ...Array.from({ length: 9 }, (_, index) => ({
                id: `agent-${index}`,
                name: `Agent ${index}`,
              })),
            ],
            defaultId: "main",
            mainKey: "main",
            scope: "agent",
          },
        },
      });
      await page.goto(`${suite.server.baseUrl}new`);
      const trigger = page.locator(".new-session-page__select--agent .agent-select__trigger");
      if (touch) {
        await trigger.tap();
      } else {
        await trigger.focus();
        await page.keyboard.press("Enter");
      }
      const search = page.locator("openclaw-agent-select input:visible, dialog input:visible");
      await search.fill(choices.query);
      const options = choices.descriptions.map((description, index) =>
        page.getByRole("option", {
          name: [
            "Support",
            description.includes(" · ") ? choices.ids[index] : undefined,
            description.split(" · ")[0],
          ]
            .filter(Boolean)
            .join(", "),
          exact: true,
        }),
      );
      for (const [index, option] of options.entries()) {
        await expect.poll(() => option.count()).toBe(1);
        const description = option.locator(".agent-select__option-description");
        const badge = option.locator(".agent-select__badge");
        if (choices.descriptions[index]!.includes(" · ")) {
          expect(await description.textContent()).toBe(choices.ids[index]);
        } else {
          expect(await description.count()).toBe(0);
        }
        expect(await badge.textContent()).toBe(choices.descriptions[index]!.split(" · ")[0]);
        const fragment = choices.fragments?.[index];
        if (fragment) {
          expect(
            await badge.evaluate((node, text) => {
              const content = node.firstChild;
              if (!content) {
                return false;
              }
              const range = document.createRange();
              range.setStart(content, 0);
              range.setEnd(content, text.length);
              return range.getBoundingClientRect().right <= node.getBoundingClientRect().right;
            }, fragment),
          ).toBe(true);
        }
      }
      const target = options[1]!;
      if (touch) {
        await target.tap();
      } else {
        await search.press("ArrowDown");
        await expect
          .poll(() => search.getAttribute("aria-activedescendant"))
          .toBe(await target.getAttribute("id"));
        await search.press("Enter");
      }
      await pollAttribute(page.locator('.agent-arc__face[data-off="0"]'), "data-agent-id").toBe(
        choices.ids[1],
      );
      await page.locator(".new-session-page__message").fill("Support the release");
      await page.getByRole("button", { name: "Start session" }).click();
      expect((await gateway.waitForRequest("sessions.create")).params).toMatchObject({
        agentId: choices.ids[1],
        message: "Support the release",
      });
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    },
  );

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
