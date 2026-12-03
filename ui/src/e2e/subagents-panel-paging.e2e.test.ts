import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import type { GatewaySessionRow } from "../api/types.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { openChatSidePanelType } from "./chat-side-panel.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Subagents panel paging" });

suite.define(() => {
  it("shows older working agents before finished history and reads only the inspected child", async () => {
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
        const children = Array.from({ length: 4_115 }, (_, i): GatewaySessionRow => {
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
            activeRunIds: running ? [`run-${i}`] : [],
            updatedAt: now - i,
          };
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
        expect(
          (await gateway.getRequests("sessions.list", finishedQuery)).map((r) => r.params),
        ).toEqual([expect.objectContaining({ limit: 10 })]);

        await gateway.resolveDeferred("sessions.list", undefined, { match: finishedQuery });
        const done = panel.locator(".subagents-desktop__row[data-group=done]");
        await expect.poll(() => done.count()).toBe(10);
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
        const historyKeys = async () =>
          (await gateway.getRequests("chat.history")).flatMap((r) => {
            const params = r.params as { sessionKey?: string } | undefined;
            return params?.sessionKey?.startsWith("agent:main:subagent:")
              ? [params.sessionKey]
              : [];
          });
        const beforeInspection = await historyKeys();
        expect(beforeInspection).toEqual([]);
        await working.first().locator(".subagents-desktop__open").click();
        await expect.poll(historyKeys).toContain(firstWorking.key);
        expect(new Set(await historyKeys())).toEqual(new Set([firstWorking.key]));
        await writeFile(
          path.join(suite.artifactDir, "panel-paging.json"),
          JSON.stringify(
            {
              children: children.length,
              working: 16,
              firstPaintMs,
              finishedPages: pages,
              historyBeforeInspection: beforeInspection.length,
              inspectedChild: firstWorking.key,
            },
            null,
            2,
          ),
        );
      },
    );
  });
});
