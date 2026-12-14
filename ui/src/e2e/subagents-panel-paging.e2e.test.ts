import { writeFile } from "node:fs/promises";
import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import type { GatewaySessionRow } from "../api/types.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import type { ControlUiSessionFixture } from "../test-helpers/control-ui-session-fixtures.ts";
import { createTeamScaleChildActivity } from "../test-helpers/control-ui-team-scale-child-activity.ts";
import { openChatDetails } from "./chat-details.test-support.ts";
import { openChatSidePanelType } from "./chat-side-panel.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Subagents panel paging" });

suite.define(() => {
  it("shows older working agents before the finished preview and fetches another page on demand", async () => {
    await suite.withPage(
      { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      async ({ page }) => {
        const parent = {
          key: "agent:main:review-workspace",
          sessionId: "review-workspace",
          kind: "direct",
          label: "Workspace review",
        } satisfies GatewaySessionRow;
        const now = Date.now();
        const children = Array.from({ length: 4_115 }, (_, i) => {
          // The sixteen working agents are older than every finished one.
          const running = i >= 4_099;
          return {
            key: `agent:main:subagent:review-${i}`,
            sessionId: `review-${i}`,
            agentId: "main",
            kind: "direct",
            classification: "subagent",
            spawnedBy: parent.key,
            label: running ? `Review workspace change ${i - 4_098}` : `Completed review ${i + 1}`,
            status: running ? "running" : "done",
            hasActiveRun: running,
            hasActiveSubagentRun: running,
            activeRunIds: running ? [`run-${i}`] : [],
            updatedAt: now - i,
          } satisfies GatewaySessionRow;
        });
        const firstWorking = children[4_099]!;
        const gateway = await installMockGateway(page, {
          sessionKey: parent.key,
          sessions: [parent, firstWorking],
          historyMessages: [{ role: "assistant", content: "Workspace review is in progress." }],
          sessionTranscripts: {
            [firstWorking.key]: {
              messages: [{ role: "assistant", content: "Checking the workspace changes." }],
            },
          },
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, parent.key));
        const pane = page.locator(".chat-pane-cache__pane--active");
        await pane.locator(".chat-thread[role=log] .chat-group").first().waitFor();
        await gateway.setMethodResponse("sessions.list", {
          cases: [
            {
              match: { spawnedBy: parent.key },
              response: {
                ts: now,
                path: "",
                count: children.length,
                totalCount: children.length,
                defaults: { contextTokens: null, model: null, modelProvider: null },
                sessions: children,
              },
            },
          ],
        });

        const finishedQuery = { spawnedBy: parent.key, subagentView: "finished" };
        const after = await gateway.deferNext("sessions.list", finishedQuery);
        const started = await page.evaluate(() => performance.now());
        await openChatSidePanelType(page, "Subagents");
        const panel = pane.locator("openclaw-chat-subagents-panel .subagents-desktop");
        const working = panel.locator(".subagents-desktop__row[data-group=active]");
        await gateway.waitForRequest("sessions.list", { match: finishedQuery, after });
        await working.first().waitFor();
        const firstPaintMs = Math.round((await page.evaluate(() => performance.now())) - started);
        expect(await working.count()).toBe(16);
        expect(await panel.locator(".subagents-desktop__row[data-group=done]").count()).toBe(0);
        const frame = await takeControlUiScreenshotFrame(page, panel, [working.first()], {
          elements: [panel],
          animations: "disabled",
        });
        await writeFile(path.join(suite.artifactDir, "working-before-finished.png"), frame.png);
        await writeFile(
          path.join(suite.artifactDir, "working-before-finished-panel.png"),
          frame.elements[0]!.png,
        );
        await gateway.resolveDeferred("sessions.list", undefined, { match: finishedQuery });
        const done = panel.locator(".subagents-desktop__row[data-group=done]");
        await expect.poll(() => done.count()).toBe(10);
        const panelReads = (await gateway.getRequests("sessions.list")).flatMap(({ params }) => {
          const query = asOptionalRecord(params);
          return query?.subagentView === "working" || query?.subagentView === "finished"
            ? [query]
            : [];
        });
        expect(panelReads).toEqual([
          expect.objectContaining({ spawnedBy: parent.key, subagentView: "working", limit: 100 }),
          expect.objectContaining({ spawnedBy: parent.key, subagentView: "finished", limit: 10 }),
        ]);
        const more = panel.locator(".subagents-desktop__more");
        await more.click();
        await expect.poll(() => done.count()).toBe(20);
        const pages = (await gateway.getRequests("sessions.list", finishedQuery)).map(
          (r) => r.params,
        );
        expect(pages).toEqual([
          expect.objectContaining({ limit: 10 }),
          expect.objectContaining({ limit: 10, offset: 10 }),
        ]);
        await writeFile(
          path.join(suite.artifactDir, "panel-paging.json"),
          JSON.stringify(
            {
              children: children.length,
              working: 16,
              firstPaintMs,
              panelReadsBeforeMore: panelReads.length,
              finishedPages: pages,
            },
            null,
            2,
          ),
        );
      },
    );
  });

  it.each([
    { width: 390, height: 844, touch: true, blurRetry: false },
    { width: 1440, height: 900, touch: false, blurRetry: false },
    { width: 1440, height: 900, touch: false, blurRetry: true },
  ])(
    "settles finished roster retry focus at $width (moved=$blurRetry)",
    async ({ width, height, touch, blurRetry }) => {
      await suite.withPage(
        { viewport: { width, height }, isMobile: touch, hasTouch: touch },
        async ({ page }) => {
          const parent = {
            key: "agent:main:main",
            sessionId: "finished-review-parent",
            kind: "direct",
            label: "Workspace review",
          } satisfies GatewaySessionRow;
          const children: ControlUiSessionFixture[] = createTeamScaleChildActivity(
            parent,
            Date.now(),
            21,
          );
          for (const child of children) {
            child.classification = "subagent";
          }
          const message = "The workspace reviews are ready.";
          const gateway = await installMockGateway(page, {
            sessionKey: parent.key,
            sessions: [parent, ...children],
            historyMessages: [{ role: "assistant", content: message }],
          });
          await page.goto(new URL("chat", suite.server.baseUrl).href);
          const pane = page.locator(".chat-pane-cache__pane--active");
          const transcript = pane.getByText(message, { exact: true });
          await transcript.waitFor({ state: "visible" });
          const details = await openChatDetails(page);
          const enter = details
            .locator('[data-details-group="subagents"]')
            .getByRole("button", { name: /All subagents|View all/i })
            .first();
          await (touch ? enter.tap() : enter.click());
          const roster = pane.locator(
            touch ? ".chat-subagents-mobile:visible" : ".subagents-desktop__content:visible",
          );
          const rows = roster.locator(
            touch ? ".chat-subagents-mobile__open" : ".subagents-desktop__open",
          );
          await expect.poll(() => rows.count()).toBe(10);
          const more = roster.getByRole("button", {
            name: "Show more finished agents",
            exact: true,
          });
          const query = { spawnedBy: parent.key, subagentView: "finished", offset: 10, limit: 10 };
          const first = await gateway.deferNext("sessions.list", query);
          await (touch ? more.tap() : more.click());
          const pageRead = await gateway.waitForRequest("sessions.list", {
            match: query,
            after: first,
          });
          expect(await more.isDisabled()).toBe(true);
          await gateway.rejectDeferred(
            "sessions.list",
            {
              code: "UNAVAILABLE",
              message: "Finished roster page interrupted",
              retryable: true,
            },
            { match: query },
          );
          const retry = roster
            .getByRole("alert")
            .getByRole("button", { name: "Retry", exact: true });
          await retry.waitFor();
          expect(await rows.count()).toBe(10);
          const after = await gateway.deferNext("sessions.list", query);
          await retry.press("Enter");
          const retryRead = await gateway.waitForRequest("sessions.list", { match: query, after });
          expect(retryRead.params).toEqual(pageRead.params);
          expect(await retry.evaluate((button) => document.activeElement === button)).toBe(true);
          if (blurRetry) {
            await retry.blur();
            expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
          }
          await gateway.resolveDeferred("sessions.list", undefined, { match: query });
          await expect.poll(() => rows.count()).toBe(20);
          await retry.waitFor({ state: "detached" });
          if (blurRetry) {
            expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
          } else {
            await expect
              .poll(() => roster.evaluate((element) => document.activeElement === element))
              .toBe(true);
          }
          expect(await gateway.getRequests("sessions.list", query)).toHaveLength(2);
        },
      );
    },
  );
});
