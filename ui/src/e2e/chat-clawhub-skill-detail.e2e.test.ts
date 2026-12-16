import { expect, it } from "vitest";
import { createReport, createSkill } from "../pages/skills/view.test-support.ts";
import { defaultControlUiFeatureMethods } from "../test-helpers/control-ui-e2e-defaults.ts";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { agentRoster } from "./agent-roster.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Chat ClawHub skill detail" });
const agentId = "research";
const registry = "https://clawhub.ai";
const slug = "field-notebook";
const ownerHandle = "fieldnotes";
const ref = "@" + ownerHandle + "/" + slug;
const name = "Field Notebook";
const workspaceSkill = createSkill({
  name,
  skillKey: slug,
  clawhub: {
    status: "linked",
    valid: true,
    registry,
    slug,
    ownerHandle,
    installedVersion: "1.2.3",
    installedAt: 123,
    originPath: "/synthetic/research/skills/field-notebook/.clawhub/origin.json",
    lockPath: "/synthetic/research/.clawhub/lock.json",
  },
});

suite.define(() => {
  it("keeps a preinstalled chat recommendation installed on its exact registry detail", () =>
    suite.withPage(
      { viewport: { width: 1280, height: 900 }, locale: "en-US" },
      async ({ page }) => {
        const sessionKey = "agent:research:main";
        const gateway = await installMockGateway(page, {
          sessionKey,
          sessionScope: "global",
          featureMethods: [
            ...defaultControlUiFeatureMethods,
            "skills.detail",
            "skills.status",
            "skills.install",
            "skills.update",
          ],
          historyMessages: [
            {
              role: "assistant",
              content: [
                {
                  type: "clawhub",
                  kind: "skill",
                  id: ref,
                  skillRef: ref,
                  registry,
                  name,
                  official: true,
                  installed: false,
                },
              ],
              timestamp: 1_780_000_000_000,
            },
          ],
          methodResponses: {
            "agents.list": agentRoster({ main: "Main", research: "Research" }, "main", "global"),
            "skills.status": {
              cases: [
                { match: { agentId }, response: createReport([workspaceSkill]) },
                { match: { agentId: "main" }, response: createReport([]) },
              ],
            },
            "skills.detail": {
              registry,
              skill: {
                slug,
                displayName: name,
                summary: "Collect citations and notes in one place.",
                isOfficial: true,
              },
              owner: { handle: ownerHandle },
            },
          },
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        const card = page.locator("openclaw-chat-clawhub-card");
        await card.getByText("Installed", { exact: true }).waitFor();
        const priorStatusReads = (await gateway.getRequests("skills.status")).length;
        await gateway.deferNext("skills.status");
        await gateway.deferNext("skills.library.list");
        await card.getByRole("button", { name: /Field Notebook/ }).click();
        await page.getByRole("heading", { name, exact: true }).waitFor();
        expect(new URL(page.url()).searchParams.get("agent")).toBe(agentId);
        expect(
          (
            await gateway.waitForRequest("skills.status", {
              after: priorStatusReads,
              match: { agentId },
            })
          ).params,
        ).toEqual({ agentId });
        expect(
          (await gateway.getRequests("skills.detail")).some(
            (request) => JSON.stringify(request.params) === JSON.stringify({ slug: ref }),
          ),
        ).toBe(true);
        expect(await gateway.getRequests("skills.install")).toHaveLength(0);
        expect(await gateway.getRequests("skills.update")).toHaveLength(0);
        const actions = page.locator(".skill-page .plugin-catalog-detail__actions");
        const loading = actions.getByRole("button", { name: "Loading…", exact: true });
        const retry = actions.getByRole("button", { name: "Retry", exact: true });
        await loading.waitFor();
        expect(await loading.isDisabled()).toBe(true);
        expect(await retry.isVisible()).toBe(false);
        await gateway.waitForRequest("skills.library.list");
        await gateway.rejectDeferred("skills.status", {
          message: "Inventory temporarily unavailable",
        });
        await gateway.resolveDeferred("skills.library.list");
        const unavailable = actions.getByRole("button", {
          name: "Installation status unavailable",
        });
        await unavailable.waitFor();
        expect(await unavailable.isDisabled()).toBe(true);
        expect(await retry.isVisible()).toBe(true);
        const retryBox = await retry.boundingBox();
        const retryReads = (await gateway.getRequests("skills.status")).length;
        await gateway.deferNext("skills.status");
        await retry.click();
        expect(
          (await gateway.waitForRequest("skills.status", { after: retryReads })).params,
        ).toEqual({
          agentId,
          refresh: true,
        });
        expect(await retry.getAttribute("aria-busy")).toBe("true");
        expect(await retry.boundingBox()).toEqual(retryBox);
        expect(await unavailable.isDisabled()).toBe(true);
        await gateway.resolveDeferred("skills.status", createReport([workspaceSkill]));
        const installed = actions.getByRole("button", { name: "Installed", exact: true });
        await installed.waitFor();
        expect(await installed.isDisabled()).toBe(true);
        expect(await retry.isVisible()).toBe(false);
        expect(await actions.getByRole("switch").count()).toBe(0);

        // The same recommendation in another agent's chat uses that agent's inventory.
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, "agent:main:main"));
        await card.getByRole("button", { name: "Install", exact: true }).waitFor();
        await gateway.deferNext("skills.library.list");
        await card.getByRole("button", { name: /Field Notebook/ }).click();
        expect(new URL(page.url()).searchParams.get("agent")).toBe("main");
        await gateway.waitForRequest("skills.library.list");
        await loading.waitFor();
        expect(await loading.isDisabled()).toBe(true);
        await gateway.resolveDeferred("skills.library.list");
        const add = actions.getByRole("button", { name: "Add Field Notebook", exact: true });
        await add.waitFor();
        await expect.poll(() => add.isEnabled()).toBe(true);
        expect(await installed.count()).toBe(0);
        expect(
          (await gateway.waitForRequest("skills.status", { match: { agentId: "main" } })).params,
        ).toEqual({ agentId: "main" });
        expect(await gateway.getRequests("skills.install")).toHaveLength(0);
        expect(await gateway.getRequests("skills.update")).toHaveLength(0);
      },
    ));
});
