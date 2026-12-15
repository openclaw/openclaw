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
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, workKey));
      await page.locator(".chat-thread-inner").getByText("Workspace ready.").waitFor();
      const requests = gateway.getRequests;
      expect(await requests("chat.startup")).toHaveLength(1);
      const reportTarget = { sessionKey: reportKey };
      const reportLink = page
        .locator(`openclaw-app-sidebar [data-session-key="${reportKey}"] a`)
        .first();
      await reportLink.hover();
      await expect.poll(async () => (await requests("chat.history", reportTarget)).length).toBe(1);
      expect(await requests("chat.startup")).toHaveLength(1);
      const before = (await requests("sessions.list")).length;
      await gateway.setSessionsListResponse(
        sessionsListResponse([{ ...workspace, label: "Workspace updated", updatedAt: 3 }, report]),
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

  it.each(["first visit", "saved copy of a running chat", "longer saved copy"] as const)(
    "keeps every message when a preload lands before the opening reply: %s",
    async (visit) => {
      const running = visit === "saved copy of a running chat";
      // Without a cursor, both replies are pages that start after the oldest saved message.
      const longer = visit === "longer saved copy";
      const reportKey = "agent:main:weekly-report";
      const workKey = "agent:main:workspace";
      const workspace = createControlUiSessionRow(workKey, "Workspace", 2);
      const report = createControlUiSessionRow(reportKey, "Weekly report", 1);
      const entry = (seq: number, content: string) => ({
        ...chatMessage(seq % 2 ? "user" : "assistant", content),
        __openclaw: { id: `report-${seq}`, seq },
      });
      const saved = [entry(1, "Saved question"), entry(2, "Saved answer")];
      const preloaded = entry(3, "Preloaded question");
      const opened = entry(4, "Opening answer");
      const queued = {
        id: "follow-up",
        runId: "follow-up",
        acceptedAt: 1,
        state: "queued",
        queued: true,
        message: { role: "user", content: "Queued follow-up" },
      };
      const page = (messages: unknown[], deltaCursor: string, sessionInfo: object = report) => ({
        stateRevision: { sessionInfo: "report", pendingInputs: "queue" },
        pendingInputs: { items: [queued], total: 1, queuedCount: 1 },
        sessionId: report.sessionId,
        sessionInfo,
        messages,
        ...(longer ? {} : { deltaCursor }),
        completeSnapshot: true,
        hasMore: false,
        totalMessages: messages.length,
      });
      const tailPage = (messages: unknown[]) => ({
        ...page(messages.slice(1), "", report),
        completeSnapshot: false,
        hasMore: true,
        nextOffset: messages.length - 1,
        totalMessages: messages.length,
      });
      await suite.withPage(createControlUiE2eContextOptions(), async ({ page: tab }) => {
        const gateway = await installMockGateway(tab, {
          sessionKey: workKey,
          methodResponses: { "sessions.list": sessionsListResponse([workspace, report]) },
          sessionTranscripts: {
            [workKey]: { messages: [{ role: "assistant", content: "Workspace ready." }] },
            [reportKey]: page(saved, "saved-cursor"),
          },
        });

        const pane = tab.locator('openclaw-chat-pane[aria-hidden="false"]');
        const link = (key: string) =>
          tab.locator(`openclaw-app-sidebar [data-session-key="${key}"] a`).first();
        await tab.goto(controlUiSessionUrl(suite.server.baseUrl, workKey));
        await pane.getByText("Workspace ready.").waitFor();
        const row = { ...report, updatedAt: 5, lastActivityAt: Date.now() + 60_000 };
        const current = running ? { ...row, hasActiveRun: true, status: "running" } : row;
        if (visit !== "first visit") {
          await link(reportKey).click();
          await pane.getByText("Saved answer").waitFor();
          await expect
            .poll(() =>
              tab.evaluate(async (key) => {
                const name = "openclaw-chat-snapshots";
                if (!(await indexedDB.databases()).some((database) => database.name === name)) {
                  return false;
                }
                const result = <T>(request: IDBRequest<T>) =>
                  new Promise<T>((resolve, reject) => {
                    request.addEventListener("success", () => resolve(request.result));
                    request.addEventListener("error", () =>
                      reject(request.error ?? new Error("Snapshot request failed")),
                    );
                  });
                const database = await result(indexedDB.open(name));
                try {
                  const keys = await result(
                    database.transaction("snapshots").objectStore("snapshots").getAllKeys(),
                  );
                  return keys.some((stored) => typeof stored === "string" && stored.includes(key));
                } finally {
                  database.close();
                }
              }, reportKey),
            )
            .toBe(true);
          await link(workKey).click();
          await pane.getByText("Workspace ready.").waitFor();
          await gateway.setSessionsListResponse(sessionsListResponse([workspace, current]));
          // A reload drops the kept pane, leaving only the stored copy.
          await tab.reload();
          await pane.getByText("Workspace ready.").waitFor();
        }
        const reply = (messages: ReturnType<typeof entry>[], cursor: string) =>
          running
            ? {
                kind: "delta",
                sessionInfo: current,
                deltaCursor: cursor,
                messages: messages.slice(saved.length).map((message) => ({
                  message,
                  messageId: message["__openclaw"].id,
                  messageSeq: message["__openclaw"].seq,
                })),
              }
            : longer
              ? tailPage(messages)
              : page(messages, cursor, current);
        const target = { sessionKey: reportKey };
        const reads = (await gateway.getRequests("chat.history", target)).length;
        await gateway.deferNext("chat.history", target);
        await gateway.deferNext("sessions.messages.subscribe", { key: reportKey });
        await link(reportKey).hover();
        await expect
          .poll(async () => (await gateway.getRequests("chat.history", target)).length)
          .toBe(reads + 1);
        await link(reportKey).click();
        await gateway.waitForRequest("sessions.messages.subscribe", { match: { key: reportKey } });

        await gateway.resolveDeferred(
          "chat.history",
          reply([...saved, preloaded], "preload-cursor"),
        );
        if (longer) {
          // Hold any refetch of the oldest message, so losing it cannot be repaired unseen.
          await gateway.deferNext("chat.history", target);
        } else {
          await pane.getByText("Preloaded question").waitFor();
          await pane.locator(".chat-queue__text", { hasText: "Queued follow-up" }).waitFor();
          await pane.getByText("Updating…", { exact: true }).waitFor();
        }

        await gateway.setMethodResponse("chat.startup", {
          ...reply([...saved, preloaded, opened], "opening-cursor"),
          pendingInputs: { items: [], total: 0, queuedCount: 0 },
        });
        await gateway.resolveDeferred("sessions.messages.subscribe");
        await pane.getByText("Opening answer").waitFor();
        await expect
          .poll(async () =>
            (await pane.locator(".chat-thread .chat-text").allTextContents()).map((text) =>
              text.trim(),
            ),
          )
          .toEqual(["Saved question", "Saved answer", "Preloaded question", "Opening answer"]);
        await pane.getByText("Queued follow-up").waitFor({ state: "detached" });
        // The held opening reply is still used: no replacement history request.
        expect(await gateway.getRequests("chat.history", target)).toHaveLength(reads + 1);
        expect(await gateway.getRequests("chat.startup", target)).toEqual([]);
      });
    },
  );
});
