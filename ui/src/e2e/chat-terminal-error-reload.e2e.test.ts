import { expect, it } from "vitest";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Terminal failure after active-run reload" });
const sessionKey = "agent:main:main";
const answer = "The fix is published and verified.";
function message(
  role: string,
  content: string,
  timestamp: number,
  metadata: Record<string, unknown>,
) {
  return { role, content, timestamp, __openclaw: metadata };
}

suite.define(() => {
  it.each([
    {
      name: "visible internal-result notice",
      suppressed: false,
      reloadActive: false,
      nativeGuidance: undefined,
    },
    {
      name: "suppressed internal-result notice",
      suppressed: true,
      reloadActive: false,
      nativeGuidance: undefined,
    },
    {
      name: "failure after active-run reload",
      suppressed: undefined,
      reloadActive: true,
      nativeGuidance: undefined,
    },
    {
      name: "native shutdown guidance after active-run reload",
      suppressed: undefined,
      reloadActive: true,
      nativeGuidance:
        "The previous conversation process did not confirm shutdown; the conversation was preserved. Wait a moment, then try again in this conversation.",
    },
    {
      name: "a pre-write handoff timeout after active-run reload",
      suppressed: undefined,
      reloadActive: true,
      nativeGuidance:
        "Codex couldn't confirm that the previous turn had closed. Wait a moment, then continue in this chat.",
    },
  ])("preserves $name", async ({ suppressed, reloadActive, nativeGuidance }) => {
    await suite.withPage({ viewport: { width: 1160, height: 850 } }, async ({ page }) => {
      const runId = reloadActive ? "reloaded-run" : "followup-run";
      const now = Date.now();
      const viewer = {
        id: "riley",
        name: "Riley",
        identity: { type: "profile" as const, id: "riley" },
      };
      const messages = reloadActive
        ? [
            message("user", "Summarize the project status.", now - 2, {
              id: "input",
              senderId: viewer.id,
              senderIdentity: viewer.identity,
              seq: 1,
              runId,
              idempotencyKey: runId + ":user",
            }),
          ]
        : [
            message("user", "Publish the verified fix.", now - 3, {
              id: "request",
              seq: 1,
              runId: "user-run",
            }),
            message("assistant", answer, now - 2, { id: "answer", seq: 2, runId: "user-run" }),
          ];
      const active = {
        key: sessionKey,
        sessionId: reloadActive ? "reloaded-session" : "notice-policy-session",
        kind: "direct",
        updatedAt: now,
        status: "running",
        hasActiveRun: true,
        activeRunIds: [runId],
      };
      const history = {
        sessionId: active.sessionId,
        sessionInfo: active,
        messages,
        inFlightRun: { runId, text: "", events: [] },
      };
      const gateway = await installMockGateway(page, {
        sessionKey,
        sessions: [active],
        presenceUsers: [{ ...viewer, self: true }],
        methodResponses: {
          "chat.history": history,
          ...(reloadActive ? { "chat.startup": history } : {}),
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      const stop = page.getByRole("button", { name: "Stop", exact: true });
      const failure = page.locator(".chat-run-failure");
      const draft = page.locator(".agent-chat__input textarea");
      await stop.waitFor();
      if (reloadActive) {
        await page.reload();
        await stop.waitFor();
        if (nativeGuidance) {
          await gateway.emitGatewayEvent("chat", {
            sessionKey,
            runId,
            state: "status",
            phase: "waiting_for_state",
          });
          await page.getByText("Temporarily busy—waiting", { exact: true }).first().waitFor();
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        }
        await draft.fill("Keep this unsent draft");
      }
      const summary = nativeGuidance ?? "No answer was returned. Ask again if you still need one.";
      const attachment = page.locator(".chat-attachment-thumb").filter({ hasText: "outline.txt" });
      if (nativeGuidance) {
        await page.locator(".agent-chat__file-input").setInputFiles({
          name: "outline.txt",
          mimeType: "text/plain",
          buffer: Buffer.from("A draft outline"),
        });
        await attachment.waitFor();
        await stop.waitFor();
      }
      const noticePolicy = suppressed === undefined ? {} : { suppressErrorNotice: suppressed };
      const failed = {
        ...active,
        status: "failed",
        hasActiveRun: false,
        activeRunIds: [],
        lastRunId: runId,
        lastRunError: summary,
        endedAt: now + 1,
        updatedAt: now + 1,
        ...noticePolicy,
      };
      const notice = {
        role: "custom",
        customType: "run-failed-before-reply",
        content: summary,
        ...(reloadActive
          ? { timestamp: now + 1 }
          : { display: !suppressed, excludeFromContext: true }),
        details: { runId, error: summary },
        ...(!suppressed
          ? {
              openclawRunError: {
                runId,
                summary,
                ...(nativeGuidance
                  ? { summaryAsTitle: true, presentation: { title: summary } }
                  : {}),
              },
            }
          : {}),
        __openclaw: { id: "failure", seq: reloadActive ? 2 : 3, runId },
      };
      const settled = {
        sessionId: active.sessionId,
        sessionInfo: failed,
        messages: suppressed ? messages : [...messages, notice],
      };
      await gateway.setMethodResponse("chat.history", settled);
      await gateway.setMethodResponse("chat.startup", settled);
      await gateway.setSessionsListResponse({
        sessions: [failed],
        count: 1,
        path: "",
        ts: now + 1,
      });
      await gateway.emitGatewayEvent("chat", {
        sessionKey,
        runId,
        state: "error",
        errorMessage: summary,
        ...noticePolicy,
      });
      await gateway.emitGatewayEvent("sessions.changed", {
        sessionKey,
        runId,
        phase: "error",
        ts: now + 1,
        session: failed,
        ...failed,
      });
      await expect.poll(() => stop.count()).toBe(0);
      const expectNotice = async () => {
        await expect.poll(() => failure.count()).toBe(suppressed ? 0 : 1);
        if (suppressed) {
          expect(await page.getByText(summary, { exact: false }).count()).toBe(0);
        }
      };
      await expectNotice();
      if (reloadActive) {
        const retry = page.getByRole("button", { name: "Try again", exact: true });
        if (nativeGuidance) {
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
          const notice = page
            .locator("openclaw-chat-run-failure-notice")
            .locator(".chat-run-failure");
          const guidance = notice.locator(".chat-run-failure__description");
          const copyText = page.getByRole("button", { name: "Copy message text", exact: true });
          await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
            origin: new URL(suite.server.baseUrl).origin,
          });
          const copyAndCheck = async () => {
            await guidance.waitFor();
            expect(await guidance.textContent()).toBe(summary);
            expect(await notice.locator(".chat-run-failure__title").textContent()).toBe(
              "Couldn’t finish this reply",
            );
            expect(await notice.locator("details, .chat-run-failure__details").count()).toBe(0);
            expect(await notice.getByRole("button").count()).toBe(0);
            expect(await retry.count()).toBe(0);
            expect(await copyText.count()).toBe(0);
            await attachment.waitFor();
            expect(await draft.inputValue()).toBe("Keep this unsent draft");
            await page.evaluate(() => navigator.clipboard.writeText(""));
            await page
              .locator(".chat-group.user")
              .getByText("Summarize the project status.", { exact: true })
              .hover();
            await page.getByRole("button", { name: "Copy as markdown", exact: true }).click();
            await expect
              .poll(() => page.evaluate(() => navigator.clipboard.readText()))
              .toBe("Summarize the project status.");
            expect(await draft.inputValue()).toBe("Keep this unsent draft");
            await attachment.waitFor();
          };
          await copyAndCheck();
          await page.reload();
          await copyAndCheck();
          const next = message("user", "New turn in the same chat.", now + 2, {
            id: "new-input",
            seq: 3,
            idempotencyKey: "new-run:user",
            senderId: viewer.id,
            senderIdentity: viewer.identity,
          });
          const superseded = { ...settled, messages: [...settled.messages, next] };
          await gateway.setMethodResponse("chat.history", superseded);
          await gateway.setMethodResponse("chat.startup", superseded);
          await page.reload();
          await page.getByText("New turn in the same chat.", { exact: true }).waitFor();
          expect(await copyText.count()).toBe(0);
          expect(await draft.inputValue()).toBe("Keep this unsent draft");
          await attachment.waitFor();
          expect(await retry.count()).toBe(0);
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
          expect(await gateway.getRequests("sessions.reset")).toHaveLength(0);
          return;
        }
        await retry.waitFor();
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        expect({
          errors: await page.locator(".chat-error").count(),
          draft: await draft.inputValue(),
        }).toEqual({ errors: 0, draft: "Keep this unsent draft" });
        await retry.click();
        const request = await gateway.waitForRequest("chat.send");
        expect(request.params).toMatchObject({
          sessionKey,
          message:
            "Continue from where you stopped. Check which actions already completed before retrying anything.",
        });
        expect(request.params).toMatchObject({ idempotencyKey: expect.stringMatching(/\S/) });
        expect(request.params).not.toMatchObject({ idempotencyKey: runId });
        expect(await draft.inputValue()).toBe("Keep this unsent draft");
        expect(await gateway.getRequests("chat.send")).toHaveLength(1);
        expect(await gateway.getRequests("sessions.reset")).toHaveLength(0);
      } else {
        await page.reload();
        await page.getByText(answer, { exact: true }).waitFor();
        await expectNotice();
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      }
    });
  });
});
