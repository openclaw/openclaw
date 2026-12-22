import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import { expect as expectBrowser } from "playwright/test";
import { afterEach, expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { openChatDetails } from "./chat-details.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { sessionPerson } from "./session-ownership-fixtures.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Control UI session People" });
let activePage: Page | undefined;

suite.define(() => {
  afterEach(async () => {
    if (activePage) {
      await suite.closeBrowserContext(activePage.context());
      activePage = undefined;
    }
  });

  it.each(["self-only", "another-owner", "multiple-people"] as const)(
    "renders People from the serialized owner-excluded descriptor: %s",
    async (scenario) => {
      const self = sessionPerson("profile-ada", "Ada Owner");
      const other = sessionPerson("profile-bob", "Bob Collaborator");
      const actor = scenario === "another-owner" ? other : self;
      const row = {
        key: "agent:main:ada",
        sessionId: "synthetic-personal-planning",
        kind: "direct",
        label: "Personal planning",
        updatedAt: 1,
        workspaceReadDisabledReason: null,
        owner: { actor },
        createdActor: actor,
        ...(scenario === "self-only"
          ? {
              worktree: { id: "planning", repoRoot: "/workspace/plans", branch: "weekly-plan" },
            }
          : {}),
        ...(scenario === "multiple-people"
          ? { participants: [other], expandedParticipants: [other], participantCount: 1 }
          : {}),
      };
      const descriptor = { session: row };
      if (scenario !== "multiple-people") {
        expect(descriptor.session).not.toHaveProperty("participants");
        expect(descriptor.session).not.toHaveProperty("expandedParticipants");
        expect(descriptor.session).not.toHaveProperty("participantCount");
      }
      const context = await suite.newBrowserContext({
        reducedMotion: "reduce",
        viewport: { width: 1200, height: 800 },
      });
      const page = await context.newPage();
      activePage = page;
      const gateway = await installMockGateway(page, {
        sessionKey: row.key,
        historyMessages: [{ role: "assistant", content: [{ type: "text", text: "Ready." }] }],
        presenceUsers: [{ self: true, id: self.id, identity: self.identity, name: self.label }],
        methodResponses: {
          "sessions.list": {
            count: 1,
            owners: [actor],
            sessions: [{ ...row, label: "Loading personal planning" }],
            defaults: {},
            path: "",
            ts: 1,
          },
          "sessions.describe": descriptor,
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, row.key));
      await expectBrowser(
        page.getByText("Personal planning", { exact: true }).filter({ visible: true }).first(),
      ).toBeVisible();
      const details = await openChatDetails(page);
      await expect
        .poll(async () => (await gateway.getRequests("sessions.describe")).length)
        .toBeGreaterThan(0);
      const frame = await takeControlUiScreenshotFrame(page, details, [], {
        animations: "disabled",
      });
      await writeFile(path.join(suite.artifactDir, `owner-only-people-${scenario}.png`), frame.png);
      await expectBrowser(details.locator('[data-details-group="people"]')).toHaveCount(
        scenario === "self-only" ? 0 : 1,
      );
    },
  );
  it("keeps the ranked message breakdown separate from the participant roster", async () => {
    const [owner, ...others] = ["Alex", "Blair", "Casey", "Devon"].map((name) =>
      sessionPerson(name.toLowerCase(), name),
    );
    const row = {
      key: "agent:main:dashboard:participant-example",
      sessionId: "session-team-example",
      kind: "direct",
      label: "Plugin review",
      updatedAt: 1,
      workspaceReadDisabledReason: null,
      owner: { actor: owner },
      createdActor: owner,
      participants: others,
      expandedParticipants: others,
      participantCount: others.length,
      worktree: { id: "review", repoRoot: "/workspace/openclaw", branch: "openclaw/plugin-review" },
    };
    const context = await suite.newBrowserContext({
      reducedMotion: "reduce",
      colorScheme: "dark",
      deviceScaleFactor: 2,
      viewport: { width: 1340, height: 860 },
    });
    const page = await context.newPage();
    activePage = page;
    const gateway = await installMockGateway(page, {
      sessionKey: row.key,
      historyMessages: [{ role: "assistant", content: [{ type: "text", text: "Ready." }] }],
      presenceUsers: [{ self: true, id: owner!.id, identity: owner!.identity, name: owner!.label }],
      methodResponses: {
        "sessions.list": {
          count: 1,
          owners: [owner, ...others],
          people: [owner!, ...others].map(({ identity, label }) => ({
            identity,
            label,
            sessionCount: 1,
          })),
          sessions: [row],
          defaults: {},
          path: "",
          ts: 1,
        },
        "sessions.describe": {
          session: row,
          participantMessageCounts: { alex: 3, blair: 20, casey: 3, devon: 30 },
        },
      },
    });
    await page.goto(controlUiSessionUrl(suite.server.baseUrl, row.key));
    const details = await openChatDetails(page);
    const people = details.locator('[data-details-group="people"]');
    await expectBrowser(people).toBeVisible();
    const capture = async (name: string) => {
      const frame = await takeControlUiScreenshotFrame(page, details, [], {
        animations: "disabled",
      });
      await writeFile(path.join(suite.artifactDir, `${name}.png`), frame.png);
    };
    const counter = people.getByRole("button", { name: "56 user messages" });
    await expectBrowser(counter).toBeVisible();
    const title = people.getByText("Participants", { exact: true });
    await expectBrowser(title).toBeVisible();
    await capture("participants-rest");
    const preview = page.getByRole("dialog", { name: "56 user messages" });
    await counter.hover();
    await expectBrowser(preview.getByRole("listitem")).toHaveText([
      /Devon.*30 messages/,
      /Blair.*20 messages/,
      /Alex.*3 messages/,
      /Casey.*3 messages/,
    ]);
    await expectBrowser(preview.locator("a,button,[tabindex]")).toHaveCount(0);
    await capture("participants-hover");
    await page.keyboard.press("Escape");
    await expectBrowser(preview).toBeHidden();
    await page.mouse.move(10, 10);
    await counter.hover();
    await preview.getByText("Devon", { exact: true }).click();
    await expectBrowser(people.locator("summary")).toHaveAttribute("aria-expanded", "false");
    await expectBrowser(preview).toBeVisible();
    await preview.hover();
    await page.mouse.move(10, 10);
    await expectBrowser(preview).toBeHidden();
    await counter.click();
    await expectBrowser(preview).toBeVisible();
    await expectBrowser(people.locator("summary")).toHaveAttribute("aria-expanded", "false");
    await page.keyboard.press("Escape");
    await expectBrowser(preview).toBeHidden();
    await counter.press("Enter");
    await expectBrowser(preview).toBeVisible();
    await page.keyboard.press("Escape");
    await expectBrowser(preview).toBeHidden();
    await title.click();
    await expectBrowser(people.getByRole("link")).toHaveCount(4);
    await expectBrowser(people.getByText("Owner", { exact: true })).toBeVisible();
    await expectBrowser(people.getByRole("listitem").first()).toHaveText(/Alex.*Owner/);
    await capture("participants-roster");
    const updated = { ...row, updatedAt: 2, lastRunId: "next-run" };
    await gateway.setMethodResponse("sessions.describe", {
      session: updated,
      participantMessageCounts: { alex: 4, blair: 20, casey: 3, devon: 30 },
    });
    await gateway.emitGatewayEvent("sessions.changed", {
      sessionKey: row.key,
      agentId: "main",
      sessionId: row.sessionId,
      reason: "run",
      ts: 2,
      session: updated,
      ancestorSessions: [],
    });
    await expectBrowser(people.getByRole("button", { name: "57 user messages" })).toBeVisible();
    await people.getByRole("link", { name: "Devon" }).click();
    await expectBrowser(page).toHaveURL(/\/activity\/devon$/);
    await expectBrowser(page.locator('[data-activity-identity="devon"]')).toBeVisible();
  });
});
