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
  recovery("recovery-1", "Gateway restarted. The conversation has been restored."),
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
  it("preserves the reader's choice when a system event group leaves the virtual window", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      const earlier = Array.from({ length: 24 }, (_, index) =>
        message(index % 2 ? "assistant" : "user", `Earlier message ${index}`, `earlier-${index}`),
      );
      await installMockGateway(page, { historyMessages: [...earlier, ...history] });
      await page.goto(suite.server.baseUrl + "chat");
      const disclosure = page.locator(".chat-system-events");
      const summary = disclosure.locator("summary");
      const warning = disclosure.getByText(warningText, { exact: true });
      const thread = page.locator(".chat-thread");
      for (const open of [true, false]) {
        await summary.click();
        await expect.poll(() => warning.isVisible()).toBe(open);
        await page.getByText(answerText, { exact: true }).click();
        await thread.evaluate((element) => (element.scrollTop = 0));
        await disclosure.waitFor({ state: "detached" });
        await thread.evaluate((element) => (element.scrollTop = element.scrollHeight));
        await summary.waitFor();
        expect(await warning.isVisible()).toBe(open);
      }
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

  it("shows server notices in SYSTEM rows, including types without their own renderer", async () => {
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
    // Each transcript needs its own page: a reload restores the mock Gateway's first history.
    const withNotices = (
      notices: Notices,
      run: (thread: Locator, last: Locator, page: Page) => Promise<void>,
    ) =>
      suite.withPage(pageOptions, async ({ page }) => {
        await installMockGateway(page, {
          historyMessages: [prompt, history.at(-1)!, ...notices],
          presenceUsers: [{ ...viewer, self: true }],
        });
        await page.goto(suite.server.baseUrl + "chat");
        const thread = page.locator(".chat-thread");
        const last = thread.getByText(notices.at(-1)!.content, { exact: true });
        await last.waitFor();
        await run(thread, last, page);
      });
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
    await withNotices(notices, async (thread) => {
      const rows = thread.locator(".chat-notice");
      await expect.poll(() => rows.count()).toBe(notices.length);
      expect(await rows.locator(".chat-divider__title").allTextContents()).toEqual(
        notices.map(() => "System"),
      );
      const bodies = await rows.locator(".chat-notice__body").allTextContents();
      expect(bodies.map((body) => body.trim())).toEqual(notices.map((entry) => entry.content));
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
        "System · Gateway restartedGateway restarted. The conversation has been restored.",
        "Model fallback: Primary → BackupReason: capacity",
        "System · Gateway restarted" + warningText,
        "System · Gateway restartedThe workspace connection is available again.",
        "Returned to selected model: Backup → Primary",
        "System · Gateway restartedRecovery checks finished. Your conversation is ready.",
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
