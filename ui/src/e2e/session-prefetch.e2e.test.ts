import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import type { ChatPaneElement } from "../pages/chat/chat-pane-elements.ts";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { chatMessage } from "./chat-flow.test-support.ts";
import { expectTranscriptLayoutCommitted } from "./claude-sessions.test-support.ts";
import { createControlUiE2eContextOptions } from "./control-ui-e2e-suite.test-support.ts";
import { savedChatOpenedAt } from "./saved-chat.test-support.ts";
import {
  controlUiSessionUrl,
  createSessionManagementE2eSuite,
  installMockGateway,
  sessionsListResponse,
} from "./session-management.test-support.ts";

const suite = createSessionManagementE2eSuite();

suite.define(() => {
  it("opens the full prefetched history window without a refill jump after a roster refresh", async () => {
    const reportKey = "agent:main:weekly-report";
    const workKey = "agent:main:workspace";
    const report = createControlUiSessionRow(reportKey, "Weekly report", 1);
    const workspace = createControlUiSessionRow(workKey, "Workspace", 2);
    const reportMessages = Array.from({ length: 80 }, (_, index) =>
      chatMessage(
        index % 2 === 0 ? "user" : "assistant",
        `Report item ${index + 1}\n\n${"Synthetic weekly report detail. ".repeat(65)}`,
        { __openclaw: { id: `report-${index + 1}`, seq: index + 1 } },
      ),
    );
    const reportHistory = {
      completeSnapshot: true,
      hasMore: false,
      messages: reportMessages,
      sessionId: report.sessionId,
    };
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const gateway = await installMockGateway(page, {
        subscriptionInitialHistory: false,
        sessionKey: workKey,
        deferredMethods: ["chat.history"],
        methodResponses: { "sessions.list": sessionsListResponse([workspace, report]) },
        sessionTranscripts: {
          [workKey]: { messages: [{ role: "assistant", content: "Workspace ready." }] },
          [reportKey]: reportHistory,
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, reportKey));
      await expect.poll(() => savedChatOpenedAt(page, reportKey)).toBeGreaterThan(0);
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, workKey));
      await page.locator(".chat-thread-inner").getByText("Workspace ready.").waitFor();
      const requests = gateway.getRequests;
      expect(await requests("chat.startup")).toHaveLength(1);
      const reportTarget = { sessionKey: reportKey };
      const reportLink = page
        .locator(`openclaw-app-sidebar [data-session-key="${reportKey}"] a`)
        .first();
      const before = (await requests("sessions.list")).length;
      await gateway.setSessionsListResponse(
        sessionsListResponse([
          { ...workspace, label: "Workspace updated", updatedAt: 3 },
          { ...report, updatedAt: 4, lastActivityAt: 4 },
        ]),
      );
      await gateway.emitGatewayEvent("sessions.changed", {
        sessionKey: workKey,
        reason: "update",
        updatedAt: 3,
      });
      await expect
        .poll(async () => (await requests("sessions.list")).length)
        .toBeGreaterThan(before);
      await expect
        .poll(() =>
          page.locator(`openclaw-app-sidebar [data-session-key="${workKey}"]`).textContent(),
        )
        .toContain("Workspace updated");
      await expect.poll(async () => (await requests("chat.history", reportTarget)).length).toBe(1);
      expect(await requests("chat.startup")).toHaveLength(1);
      const warmRequest = (await requests("chat.history", reportTarget))[0]!;
      const { limit, maxBytes } = warmRequest.params as { limit: number; maxBytes: number };
      const warmMessages: typeof reportMessages = [];
      for (const message of reportMessages.toReversed().slice(0, limit)) {
        if (Buffer.byteLength(JSON.stringify([message, ...warmMessages])) > maxBytes) {
          break;
        }
        warmMessages.unshift(message);
      }
      await gateway.resolveDeferred("chat.history", {
        ...reportHistory,
        messages: warmMessages,
        hasMore: warmMessages.length < reportMessages.length,
        ...(warmMessages.length < reportMessages.length ? { olderCursor: "older-report" } : {}),
        nextOffset: warmMessages.length,
      });
      const emptyReport = { messages: [], sessionId: report.sessionId };
      await gateway.setMethodResponse("chat.history", emptyReport);
      await gateway.setMethodResponse("chat.startup", emptyReport);
      await gateway.deferNext("chat.history", reportTarget);
      await gateway.deferNext("chat.startup", reportTarget);
      await reportLink.click();
      const pane = page.locator('openclaw-chat-pane[aria-hidden="false"]');
      const thread = pane.locator(".chat-thread");
      await pane.getByText(/^Report item 80\b/).waitFor();
      await expectTranscriptLayoutCommitted(thread);
      await thread.evaluate((element) => {
        element.scrollTop = 0;
      });
      if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
        const directory = createControlUiE2eArtifactDir("session-prefetch-window");
        const frame = await takeControlUiScreenshotFrame(
          page,
          thread,
          [thread.locator(".chat-text").first()],
          { animations: "disabled" },
        );
        await writeFile(path.join(directory, "opened-history.png"), frame.png);
      }
      const first = pane.getByText(/^Report item 1\b/).first();
      await first.waitFor();
      const anchorBefore = await first.boundingBox();
      expect((await requests("chat.startup", reportTarget)).length).toBeGreaterThan(0);
      await gateway.resolveDeferred("chat.startup", reportHistory);
      await expect
        .poll(() => pane.evaluate((element: ChatPaneElement) => element.transcriptLoading))
        .toBe(false);
      await expectTranscriptLayoutCommitted(thread);
      await expect.poll(async () => (await first.boundingBox())?.y).toBe(anchorBefore?.y);
      expect(
        await requests("chat.history", { ...reportTarget, cursor: "older-report" }),
      ).toHaveLength(0);
    });
  });

  it("shows a reply that finished in another chat as soon as that chat opens", async () => {
    const reportKey = "agent:main:weekly-report";
    const workKey = "agent:main:workspace";
    const notesKey = "agent:main:notes";
    const workspace = createControlUiSessionRow(workKey, "Workspace", 2);
    const notes = createControlUiSessionRow(notesKey, "Notes", 1);
    const report = {
      ...createControlUiSessionRow(reportKey, "Weekly report", 1),
      lastActivityAt: 1,
    };
    const entry = (seq: number, content: string) => ({
      ...chatMessage(seq % 2 ? "user" : "assistant", content),
      __openclaw: { id: `report-${seq}`, seq },
    });
    const stateRevision = { sessionInfo: "saved-session", pendingInputs: "none" };
    const notesHistory = {
      sessionId: notes.sessionId,
      sessionInfo: notes,
      stateRevision,
      messages: [{ role: "assistant", content: "Notes ready." }],
    };
    const savedHistory = {
      sessionId: report.sessionId,
      sessionInfo: report,
      stateRevision,
      messages: [entry(1, "Saved question"), entry(2, "Saved answer")],
      deltaCursor: "saved-cursor",
      completeSnapshot: true,
      hasMore: false,
    };
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const gateway = await installMockGateway(page, {
        sessionKey: workKey,
        methodResponses: { "sessions.list": sessionsListResponse([workspace, notes, report]) },
        sessionTranscripts: {
          [workKey]: { messages: [{ role: "assistant", content: "Workspace ready." }] },
          [notesKey]: notesHistory,
          [reportKey]: savedHistory,
        },
      });
      const pane = page.locator('openclaw-chat-pane[aria-hidden="false"]');
      const target = { sessionKey: reportKey };
      const link = page.locator(`openclaw-app-sidebar [data-session-key="${reportKey}"] a`).first();
      const reads = async () => (await gateway.getRequests("chat.history", target)).length;
      const listReport = async (...rows: object[]) => {
        const lists = (await gateway.getRequests("sessions.list")).length;
        await gateway.setSessionsListResponse(sessionsListResponse([workspace, ...rows]));
        await gateway.emitGatewayEvent("sessions.changed", { reason: "update" });
        await expect
          .poll(async () => (await gateway.getRequests("sessions.list")).length)
          .toBeGreaterThan(lists);
      };
      for (const [key, text] of [
        [reportKey, "Saved answer"],
        [notesKey, "Notes ready."],
        [workKey, "Workspace ready."],
      ] as const) {
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
        await pane.getByText(text).waitFor();
        await expect.poll(() => savedChatOpenedAt(page, key)).toBeGreaterThan(0);
      }
      const openedAt = (await savedChatOpenedAt(page, reportKey))!;
      const opened = await reads();

      const finished = { ...report, updatedAt: 5, lastActivityAt: 5 };
      await gateway.setMethodResponse("chat.history", {
        kind: "delta",
        sessionInfo: finished,
        stateRevision: { ...stateRevision, sessionInfo: "finished-session" },
        deltaCursor: "finished-cursor",
        messages: [entry(3, "New question"), entry(4, "Finished answer")].map((message) => ({
          message,
          messageId: message["__openclaw"].id,
          messageSeq: message["__openclaw"].seq,
        })),
      });
      await listReport(
        { ...finished, hasActiveRun: true, status: "running", label: "Report busy" },
        { ...notes, updatedAt: 5, lastActivityAt: 5 },
      );
      await link.getByText("Report busy").waitFor();
      await expect
        .poll(
          async () => (await gateway.getRequests("chat.history", { sessionKey: notesKey })).length,
        )
        .toBe(1);
      expect(await reads()).toBe(opened);

      await listReport({ ...finished, label: "Report done" });
      await expect.poll(reads).toBe(opened + 1);
      const refresh = (await gateway.getRequests("chat.history", target)).at(-1);
      expect(refresh!.params).toMatchObject({ cursor: "saved-cursor" });
      for (const method of ["chat.history", "chat.startup", "sessions.messages.subscribe"]) {
        await gateway.setMethodDelay(method, "forever");
      }
      await link.click();
      await expect
        .poll(async () =>
          (await pane.locator(".chat-thread .chat-text").allTextContents()).map((text) =>
            text.trim(),
          ),
        )
        .toEqual(["Saved question", "Saved answer", "New question", "Finished answer"]);
      expect(await reads()).toBe(opened + 1);
      await expect.poll(() => savedChatOpenedAt(page, reportKey)).toBeGreaterThan(openedAt);
    });
  });
});
