import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Learned skill files" });
suite.define(() => {
  it("keeps long file names inside the phone file list", async () => {
    await suite.withPage({ viewport: { width: 390, height: 844 } }, async ({ page }) => {
      const files = ["SKILL.md", "release_checklist_".repeat(5) + ".md"];
      await installMockGateway(page, {
        featureMethods: ["skills.workshop.list", "skills.workshop.changes", "skills.workshop.read"],
        methodResponses: {
          "skills.workshop.list": { skills: [{ name: "release", files }], archived: [] },
          "skills.workshop.read": { files, content: "Release checklist" },
        },
      });
      await page.goto(suite.server.baseUrl + "skills/workshop?skill=release");
      await page.getByRole("button", { name: "Files 1" }).click();
      const list = page.locator(".sw-files__list");
      expect(await list.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    });
  });
});
