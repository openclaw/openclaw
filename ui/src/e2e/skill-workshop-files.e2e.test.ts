import { expect, it } from "vitest";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Learned skill files" });
const name = "release-engineering-checklist";
const folder = "references/regional_release_operations_and_service_compatibility_validation";
const filename =
  "release_candidate_service_compatibility_verification_and_staged_rollout_checklist.md";
const filePath = folder + "/" + filename;
const files = ["SKILL.md", "references/checks.md", filePath];

suite.define(() => {
  it.each([
    { width: 390, height: 844 },
    { width: 1280, height: 900 },
  ])("keeps folder names and file choices inside the list at $width px", async (viewport) => {
    await suite.withPage({ viewport }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        featureMethods: [
          ...defaultControlUiFeatureMethods,
          "skills.workshop.list",
          "skills.workshop.changes",
          "skills.workshop.read",
        ],
        methodResponses: {
          "skills.workshop.list": {
            agentId: "main",
            mode: "propose",
            root: "/synthetic/workshop",
            skills: [
              {
                name,
                description: "Verify the release candidate.",
                files,
                sizeBytes: 240,
                updatedAtMs: 1795700000000,
                useCount: 1,
              },
            ],
            archived: [],
            drafts: [],
          },
          "skills.workshop.changes": { changes: [] },
          "skills.workshop.read": {
            files,
            filePath: "SKILL.md",
            name,
            content: "Review the release changes.",
          },
        },
      });
      await page.goto(suite.server.baseUrl + "skills/workshop");
      await page.getByRole("button", { name: new RegExp(name) }).click();
      await page.getByRole("button", { name: /^Files/ }).click();
      const choice = page.getByRole("button", { name: filename, exact: true });
      await choice.waitFor();
      const list = page.locator(".sw-files__list");
      expect(await list.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      await gateway.setMethodResponse("skills.workshop.read", {
        name,
        filePath,
        files,
        content: "Compare the rollout checklist.",
      });
      await choice.click();
      await page.getByText("Compare the rollout checklist.", { exact: true }).waitFor();
      expect(
        (await gateway.waitForRequest("skills.workshop.read", { match: { filePath } })).params
          .filePath,
      ).toBe(filePath);
    });
  });
});
