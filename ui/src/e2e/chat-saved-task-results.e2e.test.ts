import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import type { SavedTaskResults } from "../../../src/shared/subagent-saved-results.js";
import { defaultControlUiFeatureMethods } from "../test-helpers/control-ui-e2e-defaults.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { rasterizeProofAnnotations } from "../test-helpers/proof-annotations.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Saved task results",
  startServerBeforeBrowser: true,
});
const key = "agent:main:main";
const sessionId = "task-results-session";
const statusId = "announce:subagent-status:parser-run:1";
const now = Date.UTC(2026, 11, 20, 12);
const method = "chat.tasks.resume";
const request = {
  role: "user",
  content: "Review the parser changes and check the documentation.",
  timestamp: now - 1000,
  __openclaw: { id: "request" },
};
function notice(reason: SavedTaskResults["reason"], question?: string) {
  return {
    role: "custom",
    customType: "subagent-completion-notice",
    display: true,
    timestamp: now,
    content:
      "Couldn't deliver automatic follow-ups from 2 helpers because the AI service reached its usage limit. Their statuses are saved for the next turn.",
    details: {
      runId: statusId,
      savedResults: makeSavedResults(reason, question),
    },
    __openclaw: { id: "saved-results" },
  };
}
function makeSavedResults(reason: SavedTaskResults["reason"], question?: string): SavedTaskResults {
  return {
    id: statusId,
    sessionId,
    reason,
    tasks: [
      {
        runId: "parser",
        sessionKey: "agent:main:subagent:parser",
        label: "Review parser changes",
        ...(question ? { question } : {}),
      },
      { runId: "docs", sessionKey: "agent:main:subagent:docs", label: "Check documentation" },
    ],
  };
}
const session = () => createControlUiSessionRow(key, "Parser review", now, { sessionId });

suite.define(() => {
  it.each([
    ["usage_limit", 1100, undefined],
    ["sign_in", 390, undefined],
    ["unknown", 1100, "Should the parser accept trailing commas?"],
    ["busy", 390, undefined],
  ] as const)("shows task-specific %s recovery at %s px", async (reason, width, question) => {
    await suite.withPage(
      { viewport: { width, height: 800 }, colorScheme: "light" },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          sessionKey: key,
          sessions: [session()],
          historyMessages: [request, notice(reason, question)],
          heldMethods: [method],
          featureMethods: [...defaultControlUiFeatureMethods, "models.authStatus"],
        });
        await page.goto(suite.server.baseUrl + "chat/main");
        const task = page.locator(".chat-saved-task-results");
        if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
          const visibleState = page
            .locator(".chat-thread")
            .getByText("Review parser changes", { exact: true })
            .or(
              page
                .locator(".chat-thread")
                .getByText(
                  "Couldn't deliver automatic follow-ups from 2 helpers because the AI service reached its usage limit",
                  { exact: true },
                ),
            )
            .first();
          await visibleState.waitFor();
          const frame = await takeControlUiScreenshotFrame(
            page,
            page.locator(".chat-thread"),
            [visibleState],
            {
              elements: [visibleState],
              animations: "disabled",
              viewport: { width, height: 800 },
            },
          );
          const name = reason + "-" + width;
          await writeFile(path.join(suite.artifactDir, name + ".png"), frame.png);
          const before = (await page.locator("openclaw-chat-run-failure-notice").count()) > 0;
          const rect = frame.elements[0]!.bounds;
          const annotated = await rasterizeProofAnnotations(suite.browser, {
            viewport: { width, height: 800 },
            scale: await page.evaluate(() => window.devicePixelRatio),
            image: frame.png,
            annotations: [
              {
                kind: "outline",
                rect,
                text: before ? "Delivery plumbing exposed" : "Task state and direct recovery",
                labelAt: { x: rect.x, y: rect.y + rect.height + 140 },
                color: "#925624",
              },
            ],
          });
          await writeFile(path.join(suite.artifactDir, name + "-annotated.png"), annotated);
        }
        await task.getByText("Review parser changes", { exact: true }).waitFor();
        await task.getByText("Check documentation", { exact: true }).waitFor();
        const button = task.getByRole("button", {
          name: "Continue from saved results: Review parser changes, Check documentation",
          exact: true,
        });
        if (!question) {
          await button.waitFor();
        }
        expect(await page.locator(".chat-thread").textContent()).not.toMatch(
          /Couldn't deliver|Send a message|automatic follow-ups/u,
        );
        if (question) {
          await task.getByText(question, { exact: true }).waitFor();
        }
        if (reason === "sign_in" || reason === "usage_limit") {
          await task.getByRole("button", { name: "Open Models", exact: true }).waitFor();
        }
        expect(await task.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
        if (question) {
          expect(await button.count()).toBe(0);
          return;
        }
        const composer = page.locator(".agent-chat__composer-combobox textarea");
        await composer.fill("Keep this draft.");
        await button.click();
        await gateway.waitForRequest(method);
        expect((await gateway.getRequests(method))[0]?.params).toEqual({
          sessionKey: key,
          agentId: "main",
          sessionId,
          statusId,
        });
        expect(await button.isDisabled()).toBe(true);
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        await gateway.resolveDeferred(method, {
          status: "started",
          runId: "saved-task-results:fixture",
        });
        await expect.poll(() => task.count()).toBe(0);
        expect(await composer.inputValue()).toBe("Keep this draft.");
        expect(await gateway.getRequests(method)).toHaveLength(1);
      },
    );
  });

  it("keeps refused recovery actionable", async () => {
    await suite.withPage({ viewport: { width: 1100, height: 800 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        sessionKey: key,
        sessions: [session()],
        historyMessages: [request, notice("unknown")],
        heldMethods: [method],
        featureMethods: [...defaultControlUiFeatureMethods, "models.authStatus"],
      });
      await page.goto(suite.server.baseUrl + "chat/main");
      const task = page.locator(".chat-saved-task-results");
      const button = task.getByRole("button", { name: /^Continue from saved results:/u });
      await button.click();
      await gateway.waitForRequest(method);
      await gateway.rejectDeferred(method, {
        code: "FORBIDDEN",
        message: "Restore access to this conversation before continuing.",
      });
      await task
        .getByRole("alert")
        .getByText("Restore access to this conversation before continuing.", { exact: true })
        .waitFor();
      expect(await button.isEnabled()).toBe(true);
      if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
        const frame = await takeControlUiScreenshotFrame(
          page,
          page.locator(".chat-thread"),
          [task],
          { animations: "disabled" },
        );
        await writeFile(path.join(suite.artifactDir, "refused-continuation.png"), frame.png);
      }
    });
  });

  it("does not hide recovery when a successful RPC response reports an aborted attempt", async () => {
    await suite.withPage({ viewport: { width: 1100, height: 800 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        sessionKey: key,
        sessions: [session()],
        historyMessages: [request, notice("unknown")],
        heldMethods: [method],
      });
      await page.goto(suite.server.baseUrl + "chat/main");
      const task = page.locator(".chat-saved-task-results");
      const button = task.getByRole("button", { name: /^Continue from saved results:/u });
      await button.click();
      await gateway.waitForRequest(method);
      await gateway.resolveDeferred(method, { status: "aborted", aborted: true });
      await task
        .getByRole("alert")
        .getByText(
          "The conversation did not continue. Check its latest status before trying again.",
          { exact: true },
        )
        .waitFor();
      expect(await button.isEnabled()).toBe(true);
      if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
        const frame = await takeControlUiScreenshotFrame(
          page,
          page.locator(".chat-thread"),
          [task],
          { animations: "disabled" },
        );
        await writeFile(path.join(suite.artifactDir, "aborted-continuation.png"), frame.png);
      }
    });
  });

  it("retries a confirmed pre-admission Stop with the existing server token", async () => {
    await suite.withPage({ viewport: { width: 1100, height: 800 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        sessionKey: key,
        sessions: [session()],
        historyMessages: [request, notice("unknown")],
        heldMethods: [method],
      });
      await page.goto(suite.server.baseUrl + "chat/main");
      const task = page.locator(".chat-saved-task-results");
      const button = task.getByRole("button", { name: /^Continue from saved results:/u });
      await button.click();
      await gateway.waitForRequest(method);
      const token = "11111111-1111-4111-8111-111111111111";
      await gateway.resolveDeferred(method, {
        status: "timeout",
        summary: "aborted",
        stopReason: "rpc",
        endedAt: now,
        runId: "saved-task-results:fixture",
        retryAbortedAttempt: token,
      });
      await task.getByRole("alert").waitFor();
      await gateway.deferNext(method);
      await button.click();
      await expect.poll(async () => (await gateway.getRequests(method)).length).toBe(2);
      expect((await gateway.getRequests(method))[1]!.params).toMatchObject({
        statusId,
        sessionId,
        retryAbortedAttempt: token,
      });
      await gateway.resolveDeferred(method, {
        status: "started",
        runId: "saved-task-results:fixture",
      });
      await expect.poll(() => task.count()).toBe(0);
    });
  });

  it("does not clear a sibling saved result when another result is resumed", async () => {
    await suite.withPage({ viewport: { width: 1100, height: 800 } }, async ({ page }) => {
      const first = notice("unknown");
      first.details.savedResults.tasks = first.details.savedResults.tasks.slice(0, 1);
      const second = notice("unknown");
      second.details.runId = "second-status";
      second.details.savedResults.id = "second-status";
      second.details.savedResults.tasks = second.details.savedResults.tasks.slice(1);
      second["__openclaw"].id = "second-notice";
      await installMockGateway(page, {
        sessionKey: key,
        sessions: [session()],
        historyMessages: [
          request,
          first,
          second,
          {
            role: "user",
            content: "Server-owned continuation.",
            timestamp: now + 1,
            provenance: {
              kind: "internal_system",
              sourceTool: "subagent_results_resume",
              runId: statusId,
            },
            __openclaw: { id: "resumed", runId: "selected-turn" },
          },
          {
            role: "assistant",
            content: "The selected review is complete.",
            stopReason: "stop",
            timestamp: now + 2,
            __openclaw: { id: "selected-answer", runId: "selected-turn" },
          },
        ],
      });
      await page.goto(suite.server.baseUrl + "chat/main");
      const task = page.locator(".chat-saved-task-results");
      await task.getByText("Check documentation", { exact: true }).waitFor();
      expect(await task.getByText("Review parser changes", { exact: true }).count()).toBe(0);
      await task
        .getByRole("button", {
          name: "Continue from saved results: Check documentation",
          exact: true,
        })
        .waitFor();
    });
  });

  it("retires a stopped question without losing a sibling result", async () => {
    await suite.withPage({ viewport: { width: 1100, height: 800 } }, async ({ page }) => {
      const question = "Should the parser accept trailing commas?";
      const waiting = notice("unknown", question);
      waiting.details.savedResults.tasks[0]!.resultRange = { start: 0, end: question.length };
      waiting.details.savedResults.tasks[1]!.resultRange = {
        start: question.length + 2,
        end: question.length + 20,
      };
      const stopped = notice("unknown");
      stopped.timestamp = now + 1;
      stopped.details.runId = stopped.details.savedResults.id = "stopped-report";
      stopped["__openclaw"].id = "stopped-notice";
      stopped.details.savedResults.tasks = stopped.details.savedResults.tasks.slice(0, 1);
      stopped.details.savedResults.tasks[0]!.stopped = true;
      const gateway = await installMockGateway(page, {
        sessionKey: key,
        sessions: [session()],
        heldMethods: [method],
        historyMessages: [request, waiting, stopped],
      });
      await page.goto(suite.server.baseUrl + "chat/main");
      const task = page.locator(".chat-saved-task-results");
      await task.getByLabel("Review parser changes stopped", { exact: true }).waitFor();
      expect(await task.getByText(question, { exact: true }).count()).toBe(0);
      await task.getByText("Check documentation", { exact: true }).waitFor();
      const button = task.getByRole("button", {
        name: "Continue from saved results: Check documentation",
        exact: true,
      });
      expect(await button.count()).toBe(1);
      await button.click();
      await gateway.waitForRequest(method);
      expect((await gateway.getRequests(method))[0]?.params).toMatchObject({ statusId });
      await gateway.resolveDeferred(method, { status: "started", runId: "sibling-turn" });
      await expect.poll(() => button.count()).toBe(0);
      await task.getByLabel("Review parser changes stopped", { exact: true }).waitFor();
    });
  });

  it("keeps older mixed batches readable without offering an unsafe continuation", async () => {
    await suite.withPage({ viewport: { width: 1100, height: 800 } }, async ({ page }) => {
      const saved = notice("unknown");
      saved.details.savedResults.tasks[0]!.stopped = true;
      saved.details.savedResults.tasks[1]!.canOpen = true;
      await installMockGateway(page, {
        sessionKey: key,
        sessions: [session()],
        historyMessages: [request, saved],
      });
      await page.goto(suite.server.baseUrl + "chat/main");
      const task = page.locator(".chat-saved-task-results");
      await task.getByText("Check documentation", { exact: true }).waitFor();
      await task.getByRole("button", { name: "View task", exact: true }).waitFor();
      expect(
        await task.getByRole("button", { name: /^Continue from saved results:/u }).count(),
      ).toBe(0);
    });
  });

  it("shows stopped tasks without offering continuation", async () => {
    await suite.withPage({ viewport: { width: 1100, height: 800 } }, async ({ page }) => {
      const saved = notice("unknown");
      for (const task of saved.details.savedResults.tasks) {
        task.stopped = true;
      }
      const gateway = await installMockGateway(page, {
        sessionKey: key,
        sessions: [session()],
        historyMessages: [request, saved],
      });
      await page.goto(suite.server.baseUrl + "chat/main");
      const task = page.locator(".chat-saved-task-results");
      await task.getByLabel("Review parser changes stopped", { exact: true }).waitFor();
      expect(
        await task.getByRole("button", { name: /^Continue from saved results:/u }).count(),
      ).toBe(0);
      expect(await gateway.getRequests(method)).toHaveLength(0);
      if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
        const frame = await takeControlUiScreenshotFrame(
          page,
          page.locator(".chat-thread"),
          [task],
          { animations: "disabled" },
        );
        await writeFile(path.join(suite.artifactDir, "stopped-tasks.png"), frame.png);
      }
    });
  });

  it("keeps recovery cleared when loading a consumed continuation from history", async () => {
    await suite.withPage({ viewport: { width: 1100, height: 800 } }, async ({ page }) => {
      await installMockGateway(page, {
        sessionKey: key,
        sessions: [session()],
        historyMessages: [
          request,
          notice("unknown"),
          {
            role: "user",
            content: "Server-owned continuation; never show this text.",
            timestamp: now + 1,
            provenance: {
              kind: "internal_system",
              sourceTool: "subagent_results_resume",
              runId: statusId,
            },
            __openclaw: { id: "resumed" },
          },
          {
            role: "assistant",
            content: "Both reviews are complete. The parser and documentation agree.",
            timestamp: now + 2,
            __openclaw: { id: "answer" },
          },
        ],
      });
      await page.goto(suite.server.baseUrl + "chat/main");
      const task = page.locator(".chat-saved-task-results");
      await page
        .getByText("Both reviews are complete. The parser and documentation agree.", {
          exact: true,
        })
        .waitFor();
      expect(await task.count()).toBe(0);
      expect(await page.locator(".chat-thread").textContent()).not.toContain(
        "Server-owned continuation",
      );
    });
  });

  it.each([undefined, "Should the parser accept trailing commas?"])(
    "keeps unresolved task state when a later input has no completed turn (question=%s)",
    async (question) => {
      await suite.withPage({ viewport: { width: 1100, height: 800 } }, async ({ page }) => {
        await installMockGateway(page, {
          sessionKey: key,
          sessions: [session()],
          historyMessages: [
            request,
            notice("unknown", question),
            {
              role: "user",
              content: "A later request that never ran.",
              timestamp: now + 1,
              __openclaw: { id: "cancelled-input", kind: "pending-send", state: "failed" },
            },
          ],
        });
        await page.goto(suite.server.baseUrl + "chat/main");
        const task = page.locator(".chat-saved-task-results");
        await task.getByText("Review parser changes", { exact: true }).waitFor();
        if (question) {
          await task.getByText(question, { exact: true }).waitFor();
        } else {
          await task.getByRole("button", { name: /^Continue from saved results:/u }).waitFor();
        }
      });
    },
  );

  it("retires only the report targeted by a completed direct reply", async () => {
    await suite.withPage({ viewport: { width: 1100, height: 800 } }, async ({ page }) => {
      await installMockGateway(page, {
        sessionKey: key,
        sessions: [session()],
        historyMessages: [
          request,
          notice("unknown"),
          {
            role: "user",
            content: "Please finish the response.",
            timestamp: now + 1,
            __openclaw: { id: "later-input", runId: "later-turn", replyToId: "saved-results" },
          },
          {
            role: "assistant",
            content: "Both saved reviews are complete.",
            stopReason: "stop",
            timestamp: now + 2,
            __openclaw: { id: "completed-reply", runId: "later-turn" },
          },
        ],
      });
      await page.goto(suite.server.baseUrl + "chat/main");
      await page.getByText("Both saved reviews are complete.", { exact: true }).waitFor();
      expect(await page.locator(".chat-saved-task-results").count()).toBe(0);
    });
  });

  it.each([undefined, "Should the parser accept trailing commas?"])(
    "keeps a saved task after an unrelated completed conversation turn (question=%s)",
    async (question) => {
      await suite.withPage({ viewport: { width: 1100, height: 800 } }, async ({ page }) => {
        await installMockGateway(page, {
          sessionKey: key,
          sessions: [session()],
          historyMessages: [
            request,
            notice("unknown", question),
            {
              role: "user",
              content: "What time is it?",
              timestamp: now + 1,
              __openclaw: { id: "time-input", runId: "time-turn" },
            },
            {
              role: "assistant",
              content: "It is noon.",
              stopReason: "stop",
              timestamp: now + 2,
              __openclaw: { id: "time-reply", runId: "time-turn" },
            },
          ],
        });
        await page.goto(suite.server.baseUrl + "chat/main");
        await page.getByText("It is noon.", { exact: true }).waitFor();
        const task = page.locator(".chat-saved-task-results");
        expect(await task.count()).toBe(1);
        if (question) {
          await task.getByText(question, { exact: true }).waitFor();
        } else {
          await task.getByRole("button", { name: /^Continue from saved results:/u }).waitFor();
        }
      });
    },
  );

  it("does not retire saved work for an unrelated delivered reply", async () => {
    await suite.withPage({ viewport: { width: 1100, height: 800 } }, async ({ page }) => {
      await installMockGateway(page, {
        sessionKey: key,
        sessions: [session()],
        historyMessages: [
          request,
          notice("unknown"),
          {
            role: "user",
            content: "A later request that never ran.",
            timestamp: now + 1,
            __openclaw: { id: "cancelled-input", runId: "cancelled-turn" },
          },
          {
            role: "assistant",
            content: "An unrelated update arrived.",
            stopReason: "stop",
            timestamp: now + 2,
            __openclaw: { id: "unrelated-reply", runId: "unrelated-turn" },
          },
        ],
      });
      await page.goto(suite.server.baseUrl + "chat/main");
      await page
        .locator(".chat-saved-task-results")
        .getByRole("button", { name: /^Continue from saved results:/u })
        .waitFor();
    });
  });

  it("opens the existing Models settings for sign-in recovery", async () => {
    await suite.withPage({ viewport: { width: 1100, height: 800 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        sessionKey: key,
        sessions: [session()],
        historyMessages: [request, notice("sign_in")],
        featureMethods: [...defaultControlUiFeatureMethods, "models.authStatus"],
      });
      await page.goto(suite.server.baseUrl + "chat/main");
      await page
        .locator(".chat-saved-task-results")
        .getByRole("button", { name: "Open Models", exact: true })
        .click();
      await expect.poll(() => new URL(page.url()).pathname).toBe("/settings/model-providers");
      expect(await gateway.getRequests(method)).toHaveLength(0);
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
        const frame = await takeControlUiScreenshotFrame(page, page.locator("body"), [], {
          animations: "disabled",
        });
        await writeFile(path.join(suite.artifactDir, "models-navigation.png"), frame.png);
      }
    });
  });

  it("opens a kept task without restarting it", async () => {
    await suite.withPage({ viewport: { width: 1100, height: 800 } }, async ({ page }) => {
      const saved = notice("unknown");
      saved.details.savedResults.tasks[0] = {
        ...saved.details.savedResults.tasks[0]!,
        canOpen: true,
      };
      const childKey = "agent:main:subagent:parser";
      const child = createControlUiSessionRow(childKey, "Review parser changes", now, {
        sessionId: "parser-child",
        spawnedBy: key,
        classification: "subagent",
        status: "done",
      });
      const gateway = await installMockGateway(page, {
        sessionKey: key,
        sessions: [session(), child],
        historyMessages: [request, saved],
        sessionTranscripts: {
          [childKey]: {
            messages: [
              {
                role: "assistant",
                content: "The parser review found no blocking issues.",
                timestamp: now,
                __openclaw: { id: "child-answer" },
              },
            ],
          },
        },
      });
      await page.goto(suite.server.baseUrl + "chat/main");
      await page
        .locator(".chat-saved-task-results")
        .getByRole("button", { name: "View task", exact: true })
        .click();
      await page
        .getByText("The parser review found no blocking issues.", { exact: true })
        .waitFor();
      expect(await gateway.getRequests(method)).toHaveLength(0);
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    });
  });

  it("does not offer continuation for a replaced session", async () => {
    await suite.withPage({ viewport: { width: 1100, height: 800 } }, async ({ page }) => {
      await installMockGateway(page, {
        sessionKey: key,
        sessions: [{ ...session(), sessionId: "new-incarnation" }],
        historyMessages: [request, notice("unknown")],
      });
      await page.goto(suite.server.baseUrl + "chat/main");
      const task = page.locator(".chat-saved-task-results");
      await task.getByText("Review parser changes", { exact: true }).waitFor();
      expect(
        await task.getByRole("button", { name: /^Continue from saved results:/u }).count(),
      ).toBe(0);
    });
  });
});
