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
  it.each(["smaller", "configured", "explicit", "single"])(
    "dispatches the displayed %s machine instead of delegating a different size",
    async (choice) => {
      await suite.withPage(
        {
          locale: "en-US",
          serviceWorkers: "block",
          viewport:
            choice === "configured" || choice === "single"
              ? { width: 390, height: 844 }
              : { width: 1280, height: 900 },
        },
        async ({ page }) => {
          const sessionKey = "agent:main:cloud-size";
          const standard = {
            id: "standard",
            label: "Standard production-validation runner",
            os: "linux",
            cpu: 192,
            memoryGb: 1536,
            default: choice === "configured",
          };
          const small = {
            id: "small",
            label: "Memory-optimized validation runner",
            os: "linux",
            cpu: 96,
            memoryGb: 768,
          };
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
                    machines: choice === "single" ? [standard] : [standard, small],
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
          const configuration = picker.locator(".new-session-page__cloud-configuration");
          // DOM text stays intact even when the picker paints an ellipsis over the RAM value.
          const capacities =
            choice === "single"
              ? ["192 vCPU · 1536 GB"]
              : ["192 vCPU · 1536 GB", "96 vCPU · 768 GB"];
          for (const capacity of capacities) {
            const label = configuration.getByText(capacity, { exact: true });
            const overflow = await label.evaluate((node) => {
              const range = document.createRange();
              range.selectNodeContents(node);
              const text = range.getBoundingClientRect();
              const box = node.getBoundingClientRect();
              const panel = node
                .closest(".new-session-page__cloud-configuration")!
                .getBoundingClientRect();
              return Math.max(
                Math.max(0, panel.left, box.left) - text.left,
                text.right - Math.min(panel.right, box.right, innerWidth),
              );
            });
            expect(overflow, capacity).toBeLessThanOrEqual(0.5);
          }
          if (choice !== "single") {
            await expect.poll(() => selected.getAttribute("aria-pressed")).toBe("true");
            const check = selected.locator(".session-menu__check svg");
            expect(
              await check.evaluate((svg) => {
                const { x, y, width, height } = svg.getBoundingClientRect();
                return svg
                  .closest("button")
                  ?.contains(document.elementFromPoint(x + width / 2, y + height / 2));
              }),
            ).toBe(true);
          }
          expect(
            await configuration.evaluate((panel) => panel.scrollWidth - panel.clientWidth),
          ).toBe(0);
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
