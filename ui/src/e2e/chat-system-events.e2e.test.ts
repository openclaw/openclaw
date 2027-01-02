import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "System event disclosure",
  startServerBeforeBrowser: true,
});
const pageOptions = { viewport: { width: 1100, height: 900 }, colorScheme: "light" as const };
const timestamp = Date.UTC(2026, 9, 16, 10);
const promptText = "Please prepare a short launch checklist.";
const answerText =
  "The checklist is ready: confirm the release, review the rollout, and share the announcement.";
const warningText =
  "Two progress updates could not be delivered. Review the retained updates before continuing.";
const connectedText = "The workspace connection is available again.";
function message(role: string, content: string, id: string) {
  return { role, content, timestamp, __openclaw: { id } };
}
function recovery(id: string, text: string) {
  return {
    ...message("user", text, id),
    provenance: { kind: "internal_system", sourceTool: "restart-sentinel" },
  };
}
function fallback(id: string, restored = false) {
  return {
    ...message("assistant", "", id),
    openclawDeliveryMirror: {
      kind: "model-fallback",
      runId: "demo-run",
      fromModel: restored ? "Backup" : "Primary",
      toModel: restored ? "Primary" : "Backup",
      ...(restored ? { phase: "restored" } : { reason: "capacity" }),
    },
  };
}
const events = [
  recovery("recovery-1", "A connection was interrupted."),
  fallback("fallback-1"),
  recovery("delivery-1", warningText),
  recovery("recovery-2", connectedText),
  fallback("fallback-2", true),
  recovery("recovery-3", "Recovery checks finished. Your conversation is ready."),
];
const history = [
  message("user", promptText, "user-1"),
  ...events,
  message("assistant", answerText, "assistant-1"),
];

const viewer = {
  id: "profile-morgan",
  name: "Morgan Lee",
  identity: { type: "profile" as const, id: "profile-morgan" },
};
function serverNotice(customType: string, content: string, id: string) {
  return { ...message("custom", content, id), customType, display: true };
}
const serverNoticeScenarios = [
  {
    name: "completion-notices",
    notices: [
      serverNotice(
        "subagent-completion-notice",
        'Task "Fix the parser" finished, but its result couldn\'t reach this chat because the AI service reached its usage limit. Send a message to continue.',
        "task-finished",
      ),
      serverNotice(
        "subagent-completion-notice",
        'Task "Fix the parser" needs your input. Its message couldn\'t be delivered here. Send a message to continue.',
        "task-waiting",
      ),
    ],
  },
  {
    name: "system-notes",
    notices: [
      serverNotice(
        "openclaw.system-note",
        "System note: model example/broken failed; reverted to example/steady.",
        "model-revert",
      ),
      serverNotice(
        "openclaw.system-note",
        "System note: 1 image attachment could not be loaded; their image contents are unavailable. Tell the user and ask them to resend the image; do not claim inspection.",
        "image-failure",
      ),
      serverNotice(
        "openclaw.system-note",
        "A Codex subagent finished with status completed, but its result couldn't be delivered to this chat, and OpenClaw has stopped trying. Its result is in the subagent's Codex thread history (thread 019b2d7e-synthetic, turn turn-synthetic; child session key: codex-thread:019b2d7e-synthetic).",
        "codex-undelivered",
      ),
      serverNotice(
        "openclaw.system-note",
        "I did not deliver a background task's result. The access of the person who started it has ended. Ask them or a Gateway admin to restore that access, then start the task again.",
        "restart-refusal",
      ),
    ],
  },
  {
    name: "unrecognized-notice",
    notices: [
      serverNotice(
        "example.future-notice",
        "The nightly export finished with 2 warnings.",
        "future-notice",
      ),
    ],
  },
];

suite.define(() => {
  it("opens a saved helper update without sending or repeating the task", async () => {
    const child = "agent:main:subagent:sample-result";
    const parent = "agent:main:main";
    await suite.withPage(pageOptions, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        sessionKey: parent,
        sessions: [
          {
            key: parent,
            sessionId: "report",
            kind: "direct",
            label: "Film edit",
            childSessions: [child],
            updatedAt: timestamp,
          },
          {
            key: child,
            sessionId: "plates",
            kind: "direct",
            label: "Motion clips",
            parentSessionKey: parent,
            spawnedBy: parent,
            updatedAt: timestamp,
          },
        ],
        sessionTranscripts: {
          [child]: {
            messages: [message("assistant", "All seven clips are ready.", "task-answer")],
          },
        },
        historyMessages: [
          message("user", "Prepare the clips for the edit.", "task-prompt"),
          ...["first", "second", "third"].map((runId) =>
            Object.assign(serverNotice("subagent-completion-notice", "Task update saved.", runId), {
              details: {
                waiting: false,
                childSessionKey: child,
                completions: [
                  { runId, sessionKey: child, label: "Motion clips", outcome: "failed" },
                ],
              },
            }),
          ),
        ],
      });
      await page.goto(suite.server.baseUrl + "chat");
      const thread = page.locator(".chat-thread");
      await thread.getByText("Prepare the clips for the edit.", { exact: true }).waitFor();
      const helper = thread.getByRole("button", { name: "Motion clips" });
      await helper.waitFor();
      expect(await helper.count()).toBe(1);
      expect(await thread.textContent()).toContain("failed 3 times");
      expect(await thread.textContent()).not.toContain("Task update saved.");
      if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
        for (const width of [1280, 390]) {
          await page.setViewportSize({ width, height: 844 });
          await helper.waitFor();
          await page.screenshot({
            path: path.join(suite.artifactDir, `helper-${width}.png`),
            animations: "disabled",
          });
        }
      }
      expect(await thread.textContent()).not.toMatch(
        /Produce seven|sign in to the AI service|Work only/,
      );
      await page.reload();
      await helper.click({ timeout: 5000 });
      await expect.poll(() => page.url(), { timeout: 8000 }).toContain("sample-result");
      await page
        .getByText("All seven clips are ready.", { exact: true })
        .waitFor({ timeout: 8000 });
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    });
  });

  it.each([false, true])(
    "appends events without losing disclosure state (grouped=%s)",
    async (grouped) => {
      await suite.withPage(
        grouped ? { viewport: pageOptions.viewport } : pageOptions,
        async ({ page }) => {
          const initial = grouped ? history.slice(0, -1) : [history[0]!, events[2]!];
          const gateway = await installMockGateway(page, { historyMessages: initial });
          await page.goto(suite.server.baseUrl + "chat");
          const disclosure = page.locator(".chat-system-events");
          const summary = disclosure.locator("summary");
          const warning = page.locator(".chat-thread").getByText(warningText, { exact: true });
          if (grouped) {
            await summary.click();
            await expect.poll(() => disclosure.locator(".chat-notice").count()).toBe(4);
          } else {
            await page.getByText(promptText, { exact: true }).waitFor();
            await warning.waitFor();
            expect(await disclosure.count()).toBe(0);
            expect(await warning.isVisible()).toBe(true);
            await page.reload();
            await warning.waitFor();
            expect(await disclosure.count()).toBe(0);
          }
          const messageId = grouped ? "recovery-4" : "recovery-next";
          const appended = recovery(
            messageId,
            grouped ? "A new recovery event arrived." : connectedText,
          );
          await gateway.setHistoryMessages([...initial, appended]);
          await gateway.emitGatewayEvent("session.message", {
            sessionKey: "agent:main:main",
            message: appended,
            messageId,
            messageSeq: grouped ? 9 : 3,
            ...(grouped
              ? {
                  session: {
                    key: "agent:main:main",
                    kind: "direct",
                    status: "done",
                    updatedAt: timestamp + 1,
                  },
                }
              : {}),
          });
          await expect
            .poll(() => summary.textContent())
            .toContain(grouped ? "7 system events" : "2 system events");
          if (grouped) {
            expect(await disclosure.getAttribute("open")).not.toBeNull();
          } else {
            expect(await disclosure.getAttribute("open")).toBeNull();
            await summary.click();
            await warning.waitFor();
            expect(await warning.isVisible()).toBe(true);
          }
          expect(await disclosure.getByText(appended.content, { exact: true }).isVisible()).toBe(
            true,
          );
          if (grouped) {
            await page.keyboard.press("ControlOrMeta+f");
            await page
              .getByRole("textbox", { name: "Search loaded messages", exact: true })
              .fill("workspace connection");
            await expect.poll(() => disclosure.count()).toBe(0);
            await expect
              .poll(() => page.getByText(connectedText, { exact: true }).isVisible())
              .toBe(true);
          }
        },
      );
    },
  );

  it("shows a continuing fallback once without collapsing the commands between receipts", async () => {
    const commands = [
      "git status --short",
      "git diff --stat",
      "git diff --check",
      "git log -1 --oneline",
    ];
    const trail = commands.flatMap((command, i) => {
      const id = "check-" + i;
      return [
        fallback("receipt-" + i),
        {
          ...message("assistant", "", "call-" + i),
          content: [{ type: "toolCall", id, name: "exec", arguments: { command } }],
        },
        {
          ...message("toolResult", "Check completed.", "result-" + i),
          toolCallId: id,
          toolName: "exec",
          isError: false,
        },
      ];
    });
    await suite.withPage(pageOptions, async ({ page }) => {
      await installMockGateway(page, {
        historyMessages: [history[0]!, ...trail, fallback("last"), history.at(-1)!],
      });
      await page.goto(suite.server.baseUrl + "chat");
      const thread = page.locator(".chat-thread");
      const notice = thread.locator(".chat-divider").filter({
        has: page.getByRole("separator", { name: "Model fallback: Primary → Backup", exact: true }),
      });
      for (const reload of [false, true]) {
        if (reload) {
          await page.reload();
        }
        await thread.getByText(answerText, { exact: true }).waitFor();
        expect(await notice.count()).toBe(1);
        expect(await notice.getByText("Reason: capacity", { exact: true }).isVisible()).toBe(true);
        for (const command of commands) {
          expect(await thread.getByText(command, { exact: true }).isVisible()).toBe(true);
        }
      }
    });
  });

  it("shows failures separately from quiet notices and keeps unknown notices visible", async () => {
    const prompt = {
      ...history[0]!,
      __openclaw: {
        id: "user-1",
        senderId: viewer.id,
        senderIdentity: viewer.identity,
        senderName: viewer.name,
      },
    };
    type Notices = Array<ReturnType<typeof serverNotice>>;
    const withNotices = (
      notices: Notices,
      run: (thread: Locator, last: Locator, page: Page) => Promise<void>,
    ) =>
      suite.withPage(
        { ...pageOptions, viewport: { ...pageOptions.viewport, height: 1400 } },
        async ({ page }) => {
          await installMockGateway(page, {
            historyMessages: [prompt, history.at(-1)!, ...notices],
            presenceUsers: [{ ...viewer, self: true }],
          });
          await page.goto(suite.server.baseUrl + "chat");
          const thread = page.locator(".chat-thread");
          const last = thread.locator(".chat-notice, .chat-run-failure").last();
          await last.waitFor();
          await run(thread, last, page);
        },
      );
    if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
      for (const scenario of serverNoticeScenarios) {
        await withNotices(scenario.notices, async (thread, last, page) => {
          for (const viewport of [
            { name: "desktop", width: 1280, height: 900 },
            { name: "mobile", width: 390, height: 844 },
          ]) {
            const frame = await takeControlUiScreenshotFrame(page, thread, [last], {
              animations: "disabled",
              viewport,
            });
            await writeFile(
              path.join(suite.artifactDir, `${scenario.name}-${viewport.name}.png`),
              frame.png,
            );
          }
        });
      }
    }
    const notices = serverNoticeScenarios.flatMap((scenario) => scenario.notices);
    notices.push(
      serverNotice(
        "cloud-workspace-history-note",
        'These files exceed the 64 MiB limit and stayed in the sandbox.\n\n- "clips/video.mp4"\n- "mix \\"B\\".wav"\n- "draft/video.mp4"\n- "music/intro.wav"',
        "skipped-files",
      ),
    );
    await withNotices(notices, async (thread) => {
      const failures = thread.locator("openclaw-chat-run-failure-notice");
      await thread.getByText("A task needs your input.", { exact: true }).waitFor();
      expect(await thread.textContent()).not.toContain("Task update saved.");
      expect(await thread.textContent()).not.toContain("Fix the parser");
      expect(await thread.getByRole("button", { name: "View update" }).count()).toBe(0);
      await failures.getByText("Some files were too large to save", { exact: true }).waitFor();
      await expect.poll(() => failures.count()).toBe(4);
      expect(await failures.locator("button").count()).toBe(0);
      const files = failures.getByLabel("Some files were too large to save");
      expect(await files.isVisible()).toBe(false);
      await failures.locator("summary", { hasText: "Show details" }).press("Enter");
      await expect.poll(() => files.isVisible()).toBe(true);
      expect(await files.textContent()).toBe(
        'clips/video.mp4\nmix "B".wav\ndraft/video.mp4\nintro.wav',
      );
      const text = await thread.textContent();
      expect(text).toContain("needs your input");
      expect(text).toContain("Send the missing images again.");
      expect(text).toContain("Open the helper’s chat in Codex");
      expect(text).toContain("Ask an admin to restore it");
      expect(text).toContain("switched back to the previous model");
      expect(text).toContain("The nightly export finished with 2 warnings.");
      expect(text).not.toMatch(/System note:|Tell the user|child session key|turn-synthetic/u);
      expect(await thread.locator(".chat-notice .chat-divider__title").count()).toBe(0);
      expect(await thread.locator(".chat-group.other").count()).toBe(0);
    });
  });

  it("keeps a custom preview image alongside its caption", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      const caption = "Export preview";
      const imageData =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=";
      await installMockGateway(page, {
        historyMessages: [
          {
            ...serverNotice("example.preview", caption, "preview"),
            content: [
              { type: "text", text: caption },
              { type: "image", data: imageData, mimeType: "image/png" },
            ],
          },
        ],
      });
      await page.goto(suite.server.baseUrl + "chat");
      const thread = page.locator(".chat-thread");
      await thread.getByText(caption, { exact: true }).waitFor();
      expect(
        await thread
          .locator(`img.chat-message-image[src="data:image/png;base64,${imageData}"]`)
          .count(),
      ).toBe(1);
    });
  });

  it("keeps operational history quiet, readable, keyboard accessible and responsive", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      await installMockGateway(page, { historyMessages: history });
      await page.goto(suite.server.baseUrl + "chat");
      const disclosure = page.locator(".chat-system-events");
      const summary = disclosure.locator("summary");
      await summary.waitFor();
      expect(await summary.textContent()).toContain("6 system events");
      expect(await disclosure.getAttribute("open")).toBeNull();
      expect(await disclosure.locator(".chat-notice").count()).toBe(0);
      const prompt = page.getByText(promptText, { exact: true });
      const answer = page.getByText(answerText, { exact: true });
      await answer.waitFor();
      expect(await prompt.isVisible()).toBe(true);
      const expectCenteredSummary = async () => {
        const geometry = await summary.evaluate((element) => {
          const summaryRect = element.getBoundingClientRect();
          const labelRect = element
            .querySelector(".chat-system-events__label")!
            .getBoundingClientRect();
          const lines = Array.from(element.querySelectorAll(".chat-system-events__line"));
          return {
            offset: labelRect.left + labelRect.width / 2 - summaryRect.left - summaryRect.width / 2,
            lineWidths: lines.map((line) => line.getBoundingClientRect().width),
          };
        });
        expect(Math.abs(geometry.offset)).toBeLessThan(1);
        expect(geometry.lineWidths).toHaveLength(2);
        expect(Math.abs(geometry.lineWidths[0]! - geometry.lineWidths[1]!)).toBeLessThan(1);
      };
      await expectCenteredSummary();
      await summary.focus();
      await page.keyboard.press("Enter");
      await expect.poll(() => disclosure.locator(".chat-notice").count()).toBe(4);
      expect(await disclosure.getAttribute("open")).not.toBeNull();
      const contents = await disclosure
        .locator(".chat-system-events__body > [data-chat-row-key]")
        .allTextContents();
      expect(contents.map((text) => text.replace(/\s+/gu, " ").trim())).toEqual([
        "A connection was interrupted.",
        "Model fallback: Primary → BackupReason: capacity",
        warningText,
        "The workspace connection is available again.",
        "Returned to selected model: Backup → Primary",
        "Recovery checks finished. Your conversation is ready.",
      ]);
      await summary.focus();
      await page.keyboard.press("Space");
      await expect.poll(() => disclosure.getAttribute("open")).toBeNull();
      await page.setViewportSize({ width: 390, height: 844 });
      await summary.scrollIntoViewIfNeeded();
      expect(await summary.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
        true,
      );
      await expectCenteredSummary();
    });
  });
});
