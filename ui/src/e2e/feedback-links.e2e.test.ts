import { mkdir } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { SESSION_REFRESH_GUIDANCE } from "../../../src/shared/run-failure-notice.js";
import { waitForControlUiProofSurface } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI feedback links",
  startServerBeforeBrowser: true,
  unavailableMessage: (executablePath) => "Playwright Chromium is unavailable at " + executablePath,
});

suite.define(() => {
  it.each([1280, 820, 400])(
    "keeps one actionable transcript failure with delayed history at %ipx",
    async (width) => {
      await suite.withPage({ viewport: { width, height: 900 } }, async ({ page }) => {
        const sessionKey = "agent:main:main";
        const diagnostic = `${SESSION_REFRESH_GUIDANCE}\n\nDispatchSessionRefreshRequiredError: The conversation changed before dispatch.`;
        const draft = "Can you also pull out the action items?";
        const runId = "failed-run";
        const sessionId = "failed-session";
        const session = {
          key: sessionKey,
          sessionId,
          status: "failed",
          hasActiveRun: false,
          lastRunId: runId,
          lastRunError: diagnostic,
        };
        const messages = [
          {
            role: "user",
            content: "Check the example operation.",
            timestamp: 1,
            __openclaw: { id: "input", seq: 1, runId },
          },
        ];
        const gateway = await installMockGateway(page, {
          sessionKey,
          sessions: [session],
          historyMessages: messages,
        });
        await page.goto(new URL("/chat/main", suite.server.baseUrl).href);
        const notice = page.locator(".chat-run-failure-row");
        const guidance = notice.getByText(SESSION_REFRESH_GUIDANCE, { exact: true });
        const refresh = notice.getByRole("button", { name: "Refresh", exact: true });
        const assertSingleFailure = async () => {
          await waitForControlUiProofSurface(notice, [guidance, refresh]);
          expect(await notice.count()).toBe(1);
          expect(await guidance.textContent()).toBe(SESSION_REFRESH_GUIDANCE);
          expect(await page.locator(".agent-chat__composer-notices .chat-error").count()).toBe(0);
          expect(await notice.getByRole("button", { name: "Dismiss error" }).count()).toBe(0);
          expect(await notice.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
        };
        await assertSingleFailure();
        const input = page.locator(".agent-chat__input textarea");
        await input.fill(draft);
        const reads = (await gateway.getRequests("chat.history")).length;
        await refresh.click();
        await gateway.waitForRequest("chat.history", { after: reads });
        expect(await input.inputValue()).toBe(draft);
        await page.reload();
        await assertSingleFailure();
        expect(await input.inputValue()).toBe(draft);

        const audit = await page.evaluateHandle(() => {
          const counts: number[] = [];
          const observer = new MutationObserver(() => {
            const count = document.querySelectorAll(
              ".chat-run-failure-row, .agent-chat__composer-notices .chat-error",
            ).length;
            if (counts.at(-1) !== count) {
              counts.push(count);
            }
          });
          observer.observe(document.body, { subtree: true, childList: true });
          return { counts, observer };
        });
        const message = {
          role: "custom",
          customType: "run-failed-before-reply",
          display: true,
          content: diagnostic,
          timestamp: 2,
          __openclaw: { id: "failure", seq: 2, runId },
          openclawRunError: {
            runId,
            summary: diagnostic,
            summaryAsTitle: true,
            presentation: { title: SESSION_REFRESH_GUIDANCE, recoveries: ["refresh"] },
          },
        };
        await gateway.setHistoryMessages([...messages, message]);
        await gateway.emitGatewayEvent("session.message", {
          sessionKey,
          sessionId,
          message,
          messageId: "failure",
          messageSeq: 2,
          clientRunId: runId,
        });
        await notice.locator("[role=status]").waitFor();
        await assertSingleFailure();
        expect(
          await audit.evaluate(({ counts, observer }) => {
            observer.disconnect();
            return counts;
          }),
        ).toEqual([1]);
        await audit.dispose();
        expect(await input.inputValue()).toBe(draft);
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      });
    },
  );
  it("keeps feature suggestions in Help without offering a bug report", async () => {
    const context = await suite.browser.newContext(createControlUiE2eContextOptions());
    const page = await context.newPage();
    await installMockGateway(page);
    try {
      await page.goto(suite.server.baseUrl);
      await page.locator(".sidebar-identity-card").click();
      await page.getByRole("menuitem", { name: "Help", exact: true }).click();
      await page.getByRole("menuitem", { name: "Docs", exact: true }).waitFor({ state: "visible" });
      const proofDir = process.env.OPENCLAW_FEEDBACK_PROOF_DIR;
      if (proofDir) {
        await mkdir(proofDir, { recursive: true });
        await page.screenshot({
          path: path.join(proofDir, "help-menu.png"),
          animations: "disabled",
        });
      }
      expect(await page.getByRole("menuitem", { name: "Report a bug", exact: true }).count()).toBe(
        0,
      );
      await context.route("https://github.com/**", (route) =>
        route.fulfill({ body: "Issue form destination verified" }),
      );
      const popupPromise = page.waitForEvent("popup");
      await page.getByRole("menuitem", { name: "Suggest a feature", exact: true }).click();
      const popup = await popupPromise;
      await popup.waitForLoadState();
      const url = new URL(popup.url());
      expect(url.origin + url.pathname).toBe("https://github.com/openclaw/openclaw/issues/new");
      expect(Object.fromEntries(url.searchParams)).toEqual({
        template: "feature_request.yml",
        title: "[Feature]: Control UI: ",
      });
      expect(await popup.evaluate(() => window.opener)).toBeNull();
      expect(await popup.evaluate(() => document.referrer)).toBe("");
    } finally {
      await context.close();
    }
  });
  it("keeps connection recovery help without offering a bug report", async () => {
    const context = await suite.browser.newContext(createControlUiE2eContextOptions());
    const page = await context.newPage();
    await installMockGateway(page, {
      methodResponses: {
        connect: {
          __mockError: {
            code: "INVALID_REQUEST",
            message: "Synthetic connection failure. Private details must stay in the app.",
            details: { code: "AUTH_TOKEN_MISMATCH" },
          },
        },
      },
    });
    try {
      await page.goto(suite.server.baseUrl);
      const gate = page.locator(".login-gate");
      await gate.getByRole("link", { name: "Learn more", exact: true }).waitFor();
      expect(await gate.getByRole("link", { name: "Report a bug", exact: true }).count()).toBe(0);
      const proofDir = process.env.OPENCLAW_FEEDBACK_PROOF_DIR;
      if (proofDir) {
        await mkdir(proofDir, { recursive: true });
        await page.screenshot({
          path: path.join(proofDir, "connection-error.png"),
          animations: "disabled",
        });
      }
    } finally {
      await context.close();
    }
  });
});
