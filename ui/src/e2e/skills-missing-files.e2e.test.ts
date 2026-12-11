import { expect, it } from "vitest";
import { defaultControlUiFeatureMethods } from "../test-helpers/control-ui-e2e-defaults.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Skills with missing files" });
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
    missingFiles: { count: 3, first: { target: "./templates/brief.md", line: 6 } },
  }),
  skill("Meeting notes", "Writes tidy notes and action items from a call.", "📝"),
  skill("Slide deck", "Builds a short slide deck from an outline.", "🎞️", {
    source: "openclaw-managed",
    missingFiles: { count: 1, first: { target: "./themes/dark.css", line: 9 } },
  }),
  skill("Translate", "Translates text while keeping names and formatting.", "🌐"),
  skill("Weekly report", "Collects the week's finished work into a short report.", "📊"),
];

suite.define(() => {
  it("shows missing-file warnings on rows, the skill page and filter, but not the shelf", () =>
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
      expect(await shelf.locator("strong").textContent()).toMatch(/Installed skills \(5\)/i);
      expect(await shelf.textContent()).not.toMatch(/missing files/i);

      await shelf.click();
      const row = page.locator("article.plugin-catalog-row", { hasText: "Diagram maker" });
      await row.waitFor();
      expect(await row.locator(".settings-status").textContent()).toBe("Missing files");

      await page.getByRole("link", { name: "Open Diagram maker details", exact: true }).click();
      const header = page.locator(".skill-page__byline");
      await header.waitFor();
      expect(await header.textContent()).toContain("Missing files");
      const notice = page.locator(".callout", {
        hasText:
          "Line 6 of SKILL.md refers to ./templates/brief.md, which OpenClaw can’t find. Other unresolved references: 2",
      });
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
          "My Diagram maker skill (/synthetic/workspace/skills/diagram-maker/SKILL.md) refers to files that aren't there. Point each reference to a file that exists, or remove it.",
        );
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      await page.goto(suite.server.baseUrl + "chat/main");
      await expect.poll(() => composer.inputValue()).toBe(draft);

      await page.goto(suite.server.baseUrl + "settings/skills?agent=main");
      await page.getByText("Agent & workspace", { exact: true }).click();
      const select = page.locator("select.skills-toolbar__status");
      await select.waitFor();
      await select.selectOption("missing-files");
      await page.locator(".skill-inventory-row", { hasText: "Slide deck" }).waitFor();
      const rows = page.locator(".skill-inventory-row .skill-inventory-row__name");
      expect(await rows.allTextContents()).toEqual(["Diagram maker", "Slide deck"]);
      expect(await select.locator("option:checked").textContent()).toBe("Missing files 2");

      await page.goto(suite.server.baseUrl + "skills");
      await shelf.click();
      await page.getByRole("link", { name: "Open Slide deck details", exact: true }).click();
      await page
        .locator(".callout", {
          hasText: "Line 9 of SKILL.md refers to ./themes/dark.css, which OpenClaw can’t find.",
        })
        .waitFor();
      expect(await page.getByRole("button", { name: "Fix in chat", exact: true }).count()).toBe(0);
    }));
});
