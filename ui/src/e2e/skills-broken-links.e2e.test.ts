import { expect, it } from "vitest";
import { defaultControlUiFeatureMethods } from "../test-helpers/control-ui-e2e-defaults.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Skills with broken links" });
const none = { bins: [], anyBins: [], env: [], config: [], os: [] };
const skill = (name: string, description: string, emoji: string, extra = {}) => {
  const key = name.toLowerCase().replaceAll(" ", "-");
  return {
    name,
    description,
    emoji,
    source: "openclaw-workspace",
    bundled: false,
    filePath: `/synthetic/workspace/skills/${key}/SKILL.md`,
    baseDir: `/synthetic/workspace/skills/${key}`,
    skillKey: key,
    always: false,
    disabled: false,
    blockedByAllowlist: false,
    blockedByAgentFilter: false,
    eligible: true,
    platformIncompatible: false,
    modelVisible: true,
    userInvocable: true,
    commandVisible: true,
    requirements: none,
    missing: none,
    configChecks: [],
    install: [],
    ...extra,
  };
};
const skills = [
  skill("Diagram maker", "Turns a plain description into a flow chart.", "📐", {
    missingFiles: true,
  }),
  skill("Meeting notes", "Writes tidy notes and action items from a call.", "📝"),
  skill("Slide deck", "Builds a short slide deck from an outline.", "🎞️", { missingFiles: true }),
  skill("Translate", "Translates text while keeping names and formatting.", "🌐"),
  skill("Weekly report", "Collects the week's finished work into a short report.", "📊"),
];

suite.define(() => {
  it("names skills with broken links on the shelf, rows, skill page and filter", () =>
    suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        featureMethods: [...defaultControlUiFeatureMethods, "skills.update", "skills.install"],
        operatorScopes: ["operator.read", "operator.write", "operator.admin"],
        methodResponses: {
          "skills.status": {
            workspaceDir: "/synthetic/workspace",
            managedSkillsDir: "/synthetic/skills",
            skills,
          },
          "skills.search": { results: [] },
          "skills.library.list": {
            entries: [],
            profileId: "profile-a",
            multipleProfiles: false,
            defaultTarget: "personal",
            canManageWorkspace: false,
            defaultSelectionLimit: 64,
          },
        },
      });
      const composer = page.locator(
        ".chat-pane-cache__pane--active .agent-chat__composer-combobox textarea",
      );
      const draft = "Keep my weekly report notes";
      await page.goto(suite.server.baseUrl + "chat/main");
      await composer.fill(draft);
      await page.goto(suite.server.baseUrl + "skills");
      const shelf = page.locator(".skill-installed-shelf");
      await shelf.waitFor();
      expect(await shelf.textContent()).toContain("2 with broken links");

      await shelf.click();
      const row = page.locator("article.plugin-catalog-row", { hasText: "Diagram maker" });
      await row.waitFor();
      expect(await row.locator(".settings-status").getAttribute("aria-label")).toBe("Broken links");

      await page.getByRole("link", { name: "Open Diagram maker details", exact: true }).click();
      const header = page.locator(".skill-page__byline");
      await header.waitFor();
      expect(await header.textContent()).toContain("Broken links");
      const notice = page.locator(".callout", { hasText: "point to files that don't exist" });
      await notice.waitFor();
      const fix = notice.getByRole("button", { name: "Fix in chat", exact: true });
      await gateway.setOperatorScopes(["operator.read"]);
      await gateway.closeLatest();
      await page
        .getByText("You need admin access to change this skill.", { exact: true })
        .waitFor();
      expect(await fix.count()).toBe(0);
      await gateway.setOperatorScopes(["operator.read", "operator.write", "operator.admin"]);
      await gateway.closeLatest();
      await fix.click();
      await expect
        .poll(() => composer.inputValue())
        .toBe(
          "Fix the broken links in my Diagram maker skill (/synthetic/workspace/skills/diagram-maker/SKILL.md). Point each link to a file that exists, or remove it.",
        );
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      await page.goto(suite.server.baseUrl + "chat/main");
      await expect.poll(() => composer.inputValue()).toBe(draft);

      await page.goto(suite.server.baseUrl + "settings/skills?agent=main");
      await page.getByText("Agent & workspace", { exact: true }).click();
      const select = page.locator("select.skills-toolbar__status");
      await select.waitFor();
      await select.selectOption("broken-links");
      await page.locator(".skill-inventory-row", { hasText: "Slide deck" }).waitFor();
      const rows = page.locator(".skill-inventory-row .skill-inventory-row__name");
      expect(await rows.allTextContents()).toEqual(["Diagram maker", "Slide deck"]);
      expect(await select.locator("option:checked").textContent()).toBe("Broken links 2");
    }));
});
