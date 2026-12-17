import path from "node:path";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { chatSessionListResponse, installMockGateway } from "./chat-flow.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Activity session feed membership" });

suite.define(() => {
  it("requests the filtered feed on entry, search, and refresh while preserving normal conversations", async () => {
    await suite.withPage(
      { viewport: { width: 1440, height: 1000 }, colorScheme: "light", locale: "en-US" },
      async ({ page }) => {
        const parent = {
          key: "agent:main:planning",
          kind: "direct" as const,
          label: "Subagent speed options and selection",
          hasAutomation: true,
          updatedAt: Date.now(),
        };
        const child = {
          key: "agent:main:subagent:review",
          kind: "direct" as const,
          label: "Subagent: Verify release checks",
          spawnedBy: parent.key,
          updatedAt: Date.now(),
        };
        const automation = {
          key: "agent:main:daily",
          kind: "direct" as const,
          createdVia: "cron" as const,
          label: "Subagent digest",
          hasActiveRun: true,
          updatedAt: Date.now(),
        };
        const publication = {
          key: "agent:main:dashboard:publication-task",
          kind: "direct" as const,
          label: "GitHub publication",
          classification: "github-publication" as const,
          parentSessionKey: parent.key,
          updatedAt: Date.now(),
        };
        const gateway = await installMockGateway(page, {
          sessionKey: parent.key,
          methodResponses: {
            "sessions.list": {
              cases: [
                {
                  match: { excludeSubagents: true, excludeSystem: true, excludeCron: true },
                  response: chatSessionListResponse([parent]),
                },
                {
                  match: { excludeSubagents: true },
                  response: chatSessionListResponse([publication, automation, parent]),
                },
                { response: chatSessionListResponse([publication, child, automation, parent]) },
              ],
            },
          },
        });
        await page.goto(`${suite.server.baseUrl}activity?type=all`);
        const rows = page.locator("[data-activity-session]");
        await page.locator(`[data-activity-session="${parent.key}"]`).waitFor();
        await page
          .locator("main.content")
          .screenshot({ path: path.join(suite.artifactDir, "activity-sessions.png") });
        await expect.poll(() => rows.count()).toBe(1);
        expect(await rows.textContent()).toContain(parent.label);

        const activityRequests = async () =>
          (await gateway.getRequests("sessions.list"))
            .map((request) => asNullableRecord(request.params))
            .filter((params) => params?.source === "activity");

        await page.locator("openclaw-activity-page").getByRole("searchbox").fill("Subagent");
        await expect
          .poll(async () =>
            (await activityRequests()).some(
              (params) => params?.search === "Subagent" && params?.excludeSubagents === true,
            ),
          )
          .toBe(true);
        expect((await activityRequests()).some((params) => params?.activeOnly === true)).toBe(true);
        const beforeRefresh = (await activityRequests()).length;
        await gateway.emitGatewayEvent("sessions.changed", {
          sessionKey: child.key,
          reason: "update",
        });
        await expect
          .poll(async () => (await activityRequests()).length)
          .toBeGreaterThan(beforeRefresh);
        await expect.poll(() => rows.count()).toBe(1);
        expect(await rows.textContent()).toContain(parent.label);
        expect(
          (await activityRequests()).every(
            (params) =>
              params?.excludeSubagents === true &&
              params.excludeSystem === true &&
              params.excludeCron === true,
          ),
        ).toBe(true);
      },
    );
  });
});
