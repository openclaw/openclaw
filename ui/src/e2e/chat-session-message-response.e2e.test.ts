import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { projectChatDisplayMessagesWithState } from "../../../src/gateway/chat-display-projection.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { sessionMessageTurns } from "../test-helpers/session-message-turns.ts";
import {
  controlUiSessionUrl,
  createChatFlowE2eSuite,
  installMockGateway,
} from "./chat-flow.test-support.ts";

const suite = createChatFlowE2eSuite();

suite.define(() => {
  it.each([
    ["desktop", 1100],
    ["mobile", 390],
  ] as const)(
    "shows what the chat wrote about another session's message on %s",
    async (name, width) => {
      await suite.withPage(
        {
          locale: "en-US",
          serviceWorkers: "block",
          colorScheme: "dark",
          viewport: { width, height: 900 },
        },
        async ({ page }) => {
          const sessionKey = "agent:main:dashboard:session-message-response";
          const now = Date.now();
          const session = {
            key: sessionKey,
            sessionId: "session-message-response",
            kind: "direct",
            status: "done",
            hasActiveRun: false,
            activeRunIds: [],
            updatedAt: now,
          };
          const { messages, activity } = projectChatDisplayMessagesWithState(
            sessionMessageTurns(now - 60_000),
          );
          for (const message of messages) {
            if (message.senderSession) {
              Object.assign(message.senderSession, { label: "Release planning" });
            }
          }
          const history = {
            messages,
            activity,
            sessionId: session.sessionId,
            sessionInfo: session,
          };
          await installMockGateway(page, {
            sessionKey,
            sessionInfo: session,
            sessions: [session],
            methodResponses: { "chat.startup": history, "chat.history": history },
          });
          await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
          const pane = page.locator(".chat-pane-cache__pane--active");
          const response = pane.getByText("The stuck job came from my queue.", { exact: false });
          await response.waitFor({ state: "visible" });
          const unanswered = pane.getByText("Read · no response written", { exact: true });
          await unanswered.waitFor({ state: "visible" });
          expect(await unanswered.count()).toBe(1);
          const noticeBox = await pane
            .getByText("The disk is free again.", { exact: false })
            .boundingBox();
          const unansweredBox = await unanswered.boundingBox();
          expect(unansweredBox!.x).toBeLessThanOrEqual(noticeBox!.x);
          // Rows clip what is drawn outside them, which a visibility check does not notice.
          const unclipped = await unanswered.evaluate((element) => {
            const { left, top, bottom } = element.getBoundingClientRect();
            return [top + 1, bottom - 1].every((y) =>
              element.contains(document.elementFromPoint(left + 2, y)),
            );
          });
          expect(unclipped).toBe(true);
          expect(await pane.locator(".chat-activity-group").count()).toBe(1);
          expect(await pane.getByText("The background command finished.").count()).toBe(0);
          if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
            const frame = await takeControlUiScreenshotFrame(page, pane, [response, unanswered], {
              animations: "disabled",
            });
            await writeFile(
              path.join(suite.artifactDir, `session-message-response-${name}.png`),
              frame.png,
            );
          }
        },
      );
    },
  );
});
