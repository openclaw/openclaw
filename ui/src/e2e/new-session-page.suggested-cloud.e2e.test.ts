import { expect, it } from "vitest";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import {
  captureUiProof,
  createNewSessionPageE2eSuite,
  installMockGateway,
} from "./new-session-page.test-support.ts";

const suite = createNewSessionPageE2eSuite();

suite.define(() => {
  it("captures the unconfigured Cloud picker", async () => {
    await suite.withPage({ locale: "en-US" }, async ({ page }) => {
      const artifactDir = createControlUiE2eArtifactDir("suggested-cloud");
      const gateway = await installMockGateway(page, {
        methodResponses: { "environments.list": { environments: [], profiles: [] } },
      });
      await page.goto(`${suite.server.baseUrl}new`);
      await gateway.waitForRequest("environments.list");
      await page.locator("#new-session-where-trigger").click();
      const picker = page.locator(".oc-popover.new-session-page__where-popover");
      await picker.locator(".header-search__input").waitFor();
      expect(await picker.getByRole("button", { name: "Cloud", exact: true }).count()).toBe(0);
      await captureUiProof({ artifactDir }, page, "suggested-cloud-before.png", {
        surface: picker,
        content: [picker.locator(".header-search__input")],
      });
    });
  });
  it("sets up a Crabbox backend from the picker with the chosen machine", async () => {
    await suite.withPage({ locale: "en-US" }, async ({ page }) => {
      const artifactDir = createControlUiE2eArtifactDir("suggested-cloud");
      const machines = [
        { id: "tiny", label: "tiny", cpu: 2, memoryGb: 8, os: "linux", default: true },
        { id: "small", label: "small", cpu: 8, memoryGb: 16, os: "linux" },
        { id: "standard", label: "standard", cpu: 32, memoryGb: 64, os: "linux" },
      ];
      const operatingSystems = [
        { id: "linux", label: "Linux", default: true },
        { id: "macos", label: "macOS" },
      ];
      const aws = {
        id: "aws",
        providerId: "crabbox",
        providerDisplayId: "aws",
        machines,
        operatingSystems,
      };
      const suggestedProfiles = [
        aws,
        { id: "hetzner", providerId: "crabbox", providerDisplayId: "hetzner", machines },
        {
          id: "daytona",
          providerId: "crabbox",
          providerDisplayId: "daytona",
          unavailableReason: "Daytona configured snapshot is not active",
        },
      ];
      const profile = { ...aws, executionModes: ["worker-turn"] };
      const gateway = await installMockGateway(page, {
        featureMethods: ["environments.adoptSuggestedProfile"],
        deferredMethods: ["environments.adoptSuggestedProfile"],
        methodResponses: {
          "environments.list": { environments: [], profiles: [], suggestedProfiles },
        },
      });
      await page.goto(`${suite.server.baseUrl}new`);
      await gateway.waitForRequest("environments.list");
      await page.locator("#new-session-where-trigger").click();
      const picker = page.locator(".oc-popover.new-session-page__where-popover");
      const awsRow = picker.locator('[data-value="suggested-cloud:aws"]');
      await awsRow.waitFor();
      expect(await awsRow.locator('[data-provider-icon="aws"]').count()).toBe(1);
      expect(await awsRow.textContent()).toContain("AWS");
      expect(await picker.locator('[data-value="suggested-cloud:hetzner"]').count()).toBe(1);
      expect(
        await picker
          .locator('[data-value="suggested-cloud:daytona"]')
          .getAttribute("aria-disabled"),
      ).toBe("true");
      await captureUiProof({ artifactDir }, page, "suggested-cloud-after.png", {
        surface: picker,
        content: [awsRow],
      });
      await awsRow.click();
      const standard = page.locator('[data-value="machine:standard"]').first();
      await standard.waitFor();
      await captureUiProof({ artifactDir }, page, "suggested-cloud-machines.png", {
        surface: page.locator(".new-session-page__cloud-config-card").first(),
        content: [standard],
      });
      await standard.click();
      await gateway.waitForRequest("environments.adoptSuggestedProfile");
      expect(await gateway.getRequests("environments.adoptSuggestedProfile")).toEqual([
        expect.objectContaining({ params: { id: "aws", os: "linux", machine: "standard" } }),
      ]);
      expect(
        await page.locator("#new-session-where-trigger").getAttribute("data-cloud-profile"),
      ).toBeNull();
      expect(await gateway.getRequests("sessions.dispatch")).toEqual([]);
      await gateway.setMethodResponse("environments.list", {
        environments: [],
        profiles: [profile],
        suggestedProfiles: suggestedProfiles.slice(1),
      });
      await gateway.resolveDeferred("environments.adoptSuggestedProfile", { profile });
      await expect
        .poll(() => page.locator("#new-session-where-trigger").getAttribute("data-cloud-profile"))
        .toBe("aws");
      await expect
        .poll(() => page.locator("#new-session-where-trigger").textContent())
        .toContain("standard");
    });
  });
});
