import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import {
  LOCAL_GIT_WORKSPACE_RESPONSES,
  captureUiProof,
  captureUiProofEnabled,
  createNewSessionPageE2eSuite,
  createdSessionListResult,
  installMockGateway,
  openEnvironmentPicker,
} from "./new-session-page.test-support.ts";

const suite = createNewSessionPageE2eSuite();

suite.define(() => {
  it.each(["smaller", "configured", "explicit"])(
    "dispatches the displayed %s machine instead of delegating a different size",
    async (choice) => {
      await suite.withPage(
        { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
        async ({ page }) => {
          const sessionKey = "agent:main:cloud-size";
          const gateway = await installMockGateway(page, {
            operatorScopes: ["operator.admin", "operator.read", "operator.write"],
            workspaceGit: true,
            deferredMethods: ["sessions.dispatch"],
            methodResponses: {
              ...LOCAL_GIT_WORKSPACE_RESPONSES,
              "environments.list": {
                environments: [],
                profiles: [
                  {
                    id: "aws",
                    providerId: "crabbox",
                    operatingSystems: [{ id: "linux", label: "Linux", default: true }],
                    machines: [
                      {
                        id: "standard",
                        label: "Standard production-validation runner",
                        os: "linux",
                        cpu: 192,
                        memoryGb: 1536,
                        default: choice === "configured",
                      },
                      { id: "small", label: "Small", os: "linux", cpu: 8, memoryGb: 16 },
                    ],
                  },
                ],
              },
              "sessions.create": { key: sessionKey },
              "sessions.list": createdSessionListResult(sessionKey),
            },
          });

          await page.goto(`${suite.server.baseUrl}new`);
          await gateway.waitForRequest("environments.list");
          await openEnvironmentPicker(page);
          const picker = page.locator(".oc-popover.new-session-page__where-popover");
          await picker.getByRole("button", { name: "aws", exact: true }).click();
          const machineClass = choice === "smaller" ? "small" : "standard";
          if (choice === "explicit") {
            await picker.locator('[data-value="machine:standard"]').click();
          }
          const selected = picker.locator(`[data-value="machine:${machineClass}"]`);
          await captureUiProof(suite, page, `selected-cloud-size-${choice}.png`, {
            surface: picker.locator(".new-session-page__cloud-configuration"),
            content: [selected],
          });
          await expect.poll(() => selected.getAttribute("aria-pressed")).toBe("true");
          if (choice === "configured") {
            const panelRight = await picker
              .getByRole("region", { name: "aws" })
              .evaluate((panel) => panel.getBoundingClientRect().right);
            const overflow = await selected
              .getByText("192 vCPU · 1536 GB")
              .evaluate(
                (label, right) =>
                  Math.max(
                    label.scrollWidth - label.clientWidth,
                    label.getBoundingClientRect().right - right,
                  ),
                panelRight,
              );
            expect(overflow).toBeLessThanOrEqual(1);
          }
          await page.keyboard.press("Escape");
          await page.locator(".new-session-page__message").fill("Use the size shown in the picker");
          await page.getByRole("button", { name: "Start session" }).click();
          const dispatch = await gateway.waitForRequest("sessions.dispatch");
          if (captureUiProofEnabled) {
            await writeFile(
              path.join(suite.artifactDir, `dispatch-${choice}.json`),
              JSON.stringify(dispatch.params, null, 2),
            );
          }
          expect(dispatch.params).toEqual({
            key: sessionKey,
            agentId: "main",
            profileId: "aws",
            os: "linux",
            machineClass,
          });
        },
      );
    },
  );
});
