import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { assert, expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  controlUiSessionUrl,
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { loginOption } from "../test-helpers/model-providers.ts";
import { agentRoster } from "./agent-roster.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Structured failed replies" });
const runId = "failed-run";
const partial = "I found three items worth reviewing.";
const fixtures = {
  inline: { title: "OpenClaw couldn’t finish this reply.", details: "Synthetic inline diagnostic" },
  fallback: { title: "Couldn’t finish this reply" },
  savedLogin: {
    title: "This saved login isn't available.",
    description:
      "Choose another login under Models in the OpenClaw app or run `openclaw configure`.",
  },
  overloaded: {
    title: "The AI service is busy.",
    description: "The model provider is handling more requests than it can serve right now.",
    recoveries: ["retry", "choose_model"],
  },
  temporarySignIn: {
    title: "OpenClaw couldn't check your sign-in.",
    description: "Wait a moment, then try again.",
    recoveries: ["retry"],
  },
  card: {
    title: "Sign-in failed",
    description: "OpenClaw couldn’t sign in to OpenAI.",
    recoveries: ["open_models"],
    details: "Synthetic card diagnostic",
  },
};
const stage = process.env.OPENCLAW_FAILED_REPLY_PROOF_STAGE;
const proofDir = process.env.OPENCLAW_FAILED_REPLY_PROOF_DIR;

suite.define(() => {
  it("signs in to Claude Code from Chat without opening a terminal or resending work", async () => {
    await suite.withPage({ locale: "en-US" }, async ({ context, page }) => {
      const sessionKey = "agent:writer:main";
      const title = "Claude Code needs you to sign in again.";
      const description =
        "Run claude auth login on the computer running OpenClaw. Use the same user account and Claude configuration as OpenClaw, then try again.";
      const summary = title + "\n\n" + description;
      const privateUrl = "https://claude.com/cai/oauth/authorize?state=synthetic-private-state";
      const privateCode = "synthetic-private-code";
      const step = {
        done: false,
        status: "running",
        step: {
          id: "code",
          type: "text",
          executor: "client",
          sensitive: true,
          externalUrl: privateUrl,
        },
      };
      await context.route("https://claude.com/**", (route) =>
        route.fulfill({ contentType: "text/html", body: "Synthetic approval page" }),
      );
      const gateway = await installMockGateway(page, {
        sessionKey,
        operatorScopes: ["operator.admin"],
        featureCapabilities: ["claude-code-browser-login-v1"],
        featureMethods: [
          ...defaultControlUiFeatureMethods.filter((m) => !m.startsWith("terminal.")),
          "models.authLogin",
        ],
        sessions: [
          {
            key: sessionKey,
            sessionId: "writer-session",
            status: "failed",
            endedAt: 3,
            lastReadAt: 4,
            lastRunId: runId,
            lastRunError: summary,
            execNode: "retained-node",
          },
        ],
        methodResponses: {
          "agents.list": agentRoster({ main: "Main", writer: "Writer" }, "main", "agent"),
          "models.authLogin": { done: false, status: "running" },
          "wizard.next": step,
          "wizard.cancel": { status: "cancelled" },
          "wizard.status": { status: "cancelled" },
        },
        historyMessages: [
          {
            role: "user",
            content: "Review the example project.",
            timestamp: 1,
            __openclaw: { id: "input", seq: 1 },
          },
          {
            role: "custom",
            customType: "run-failed-before-reply",
            content: summary,
            display: true,
            timestamp: 3,
            openclawRunError: {
              runId,
              summary,
              summaryAsTitle: true,
              presentation: { title, description },
              cause: { provider: "claude-cli", failoverReason: "auth" },
            },
            __openclaw: { id: "failure", seq: 2, runId },
          },
        ],
      });
      const expectNoSideEffects = async () => {
        for (const method of [
          "terminal.open",
          "terminal.input",
          "terminal.attach",
          "sessions.catalog.startTerminal",
          "models.authSetApiKey",
          "config.patch",
          "sessions.patch",
          "chat.send",
        ]) {
          expect(await gateway.getRequests(method), method).toHaveLength(0);
        }
      };
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      const row = page.locator('[data-run-failure="failed-run"]');
      await row.getByText(title, { exact: true }).waitFor();
      const signIn = row.getByRole("button", { name: "Sign in to Claude Code" });
      await signIn.waitFor();
      const capture = async (name: string) => {
        if (proofDir) {
          await mkdir(proofDir, { recursive: true });
          await page.screenshot({
            path: path.join(proofDir, `claude-browser-${name}.png`),
            animations: "disabled",
          });
        }
      };
      await capture("card");
      const popup = page.waitForEvent("popup");
      await signIn.click();
      const approval = await popup;
      await approval.getByText("Synthetic approval page").waitFor();
      expect(approval.url()).toBe(privateUrl);
      const start = await gateway.waitForRequest("models.authLogin");
      expect(start.params).toEqual({
        agentId: "writer",
        authChoice: "anthropic/anthropic-cli",
        sessionId: expect.any(String),
      });
      const dialog = page.locator(".model-setup-wizard");
      const field = dialog.getByLabel("Sign-in code", { exact: true });
      expect(await field.getAttribute("type")).toBe("password");
      await field.waitFor();
      await capture("private-dialog");
      await field.fill(privateCode);
      expect(await signIn.isDisabled()).toBe(true);
      expect(await row.locator("a, input, .model-setup-wizard").count()).toBe(0);
      expect(await row.innerHTML()).not.toMatch(/synthetic-private-(code|state)/);
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
      await dialog.waitFor({ state: "detached" });
      expect(await gateway.getRequests("wizard.cancel")).toHaveLength(1);
      await expectNoSideEffects();
      await page.reload();
      await signIn.waitFor();
      expect(await dialog.count()).toBe(0);
      expect(await row.innerHTML()).not.toMatch(/synthetic-private-(code|state)/);
      expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toMatch(
        /synthetic-private-(code|state)/,
      );
      // Block scripted popups; the same private URL remains usable on a direct click in the modal.
      const nativeOpen = await page.evaluateHandle(() => window.open);
      await page.evaluate(() => {
        window.open = () => null;
      });
      await signIn.evaluate((button) => {
        if (!(button instanceof HTMLButtonElement)) {
          throw new Error("Expected the sign-in button");
        }
        button.click();
        button.click();
      });
      await field.waitFor();
      expect(await field.inputValue()).toBe("");
      await page.evaluate((open) => {
        window.open = open;
      }, nativeOpen);
      const reopened = page.waitForEvent("popup");
      await dialog.getByRole("button", { name: "Open sign-in page" }).click();
      const manualApproval = await reopened;
      await manualApproval.getByText("Synthetic approval page").waitFor();
      expect(manualApproval.url()).toBe(privateUrl);
      const starts = await gateway.getRequests("models.authLogin");
      expect(starts).toHaveLength(1);
      await field.fill(privateCode);
      await gateway.deferNext("wizard.next", { answer: { stepId: "code", value: privateCode } });
      await dialog.locator('button[type="submit"]').click();
      const submitted = await gateway.waitForRequest("wizard.next", {
        match: { answer: { stepId: "code", value: privateCode } },
      });
      const params = starts[0]?.params;
      assert(params && typeof params === "object" && "sessionId" in params);
      expect(submitted.params).toEqual({
        sessionId: params.sessionId,
        answer: { stepId: "code", value: privateCode },
      });
      await gateway.resolveDeferred("wizard.next", { done: true, status: "done" });
      const retry = dialog.getByRole("button", { name: "Try again" });
      await retry.waitFor();
      await capture("done");
      await expectNoSideEffects();
      await retry.click();
      expect((await gateway.waitForRequest("chat.send")).params).toMatchObject({
        idempotencyKey: `retry:${runId}`,
      });
      await dialog.waitFor({ state: "detached" });
    });
  });
  it.each([
    ["inline", 1280],
    ["fallback", 320, "touch"],
    ["overloaded", 340, "touch"],
    ["overloaded", 320, "mouse"],
    ["savedLogin", 1280],
    ["savedLogin", 320],
    ["temporarySignIn", 1280],
    ["card", 1280],
    ["card", 320],
    ["cardRefresh", 1280],
    ["cardRefresh", 320],
  ] as const)("shows %s after partial output at %ipx", async (...[scenario, width, pointer]) => {
    const holdAuthRefresh = scenario === "cardRefresh";
    const kind = holdAuthRefresh ? "card" : scenario;
    await suite.withPage(
      {
        locale: "en-US",
        colorScheme: "dark",
        hasTouch: pointer === "touch",
        viewport: { width, height: 900 },
      },
      async ({ page }) => {
        const sessionKey = kind === "card" ? "agent:writer:main" : "agent:main:main";
        const notice = fixtures[kind];
        const summary =
          kind === "savedLogin"
            ? `${fixtures.savedLogin.title} ${fixtures.savedLogin.description}`
            : "Synthetic failure summary: do not show in chat.";
        const historyMessages = [
          {
            role: "user",
            content: "Review the example project.",
            timestamp: 1,
            __openclaw: { id: "input", seq: 1 },
          },
          {
            role: "assistant",
            content: [{ type: "text", text: partial }],
            timestamp: 2,
            __openclaw: { id: "partial", seq: 2 },
          },
          {
            role: "custom",
            customType: "run-failed-before-reply",
            content: summary,
            display: true,
            timestamp: 3,
            openclawRunError: {
              runId,
              summary,
              ...(kind !== "fallback" ? { presentation: notice } : {}),
              ...(kind === "card" ? { cause: { provider: "openai", failoverReason: "auth" } } : {}),
            },
            __openclaw: { id: "failure", seq: 3, runId },
          },
        ];
        const gateway = await installMockGateway(page, {
          sessionKey,
          ...(kind === "card"
            ? {
                featureMethods: [...defaultControlUiFeatureMethods, "models.authStatus"],
                operatorScopes: ["operator.read"],
              }
            : {}),
          agentModel: "openai/gpt-4.1",
          methodResponses: {
            "agents.list": agentRoster({ main: "Main", writer: "Writer" }, "main", "agent"),
            "models.authStatus": {
              ts: 1,
              providers: [
                { provider: "openai", displayName: "OpenAI", status: "missing", profiles: [] },
              ],
              providerCapabilities: [
                {
                  provider: "openai",
                  apiKeySupported: false,
                  quickApiKeySetup: false,
                  loginOptions: [loginOption("example-login", "openai", "OpenAI sign-in", "oauth")],
                },
              ],
            },
          },
          models: [
            {
              id: "gpt-4.1",
              name: "GPT-4.1",
              provider: "openai",
              providerName: "OpenAI",
              available: true,
            },
          ],
          sessions: [
            {
              key: sessionKey,
              sessionId: "main",
              status: "failed",
              // The failure is already read; a settings click must not change the session.
              endedAt: 3,
              lastReadAt: 4,
              lastRunId: runId,
              lastRunError: summary,
              model: "gpt-4.1",
              modelProvider: "openai",
            },
          ],
          historyMessages,
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        const row = page.locator('[data-run-failure="failed-run"]');
        await row.waitFor();
        const assistant = page.getByText(partial, { exact: true });
        await assistant.waitFor();
        const before = stage === "before";
        if (!before) {
          await row.getByText(notice.title, { exact: true }).waitFor();
          expect(await row.count()).toBe(1);
          expect(await page.locator(".chat-error--reply").count()).toBe(0);
          expect(await row.textContent()).not.toContain("Synthetic");
          expect(
            await row.locator("details, summary, [popover], [aria-controls], [tabindex]").count(),
          ).toBe(0);
          const icon = row.locator(".chat-run-failure__heading svg");
          expect(await icon.count()).toBe(1);
          expect(await icon.isVisible()).toBe(true);
          expect(await icon.getAttribute("aria-hidden")).toBe("true");
          expect(await row.locator(".chat-run-failure__actions svg").count()).toBe(0);
          if (kind === "card") {
            expect(await row.locator(".chat-run-failure__description").textContent()).toBe(
              fixtures.card.description,
            );
            const action = row.getByRole("button", { name: "Open Models", exact: true });
            expect(
              await action.evaluate((node) => node.matches("button[type=button].btn.primary")),
            ).toBe(true);
            expect(await row.locator("a[href]").count()).toBe(0);
            expect(await row.getByRole("button").count()).toBe(1);
          } else if (kind === "overloaded") {
            expect(await row.getByRole("button").allTextContents()).toEqual([
              "Choose another model",
              "Try again",
            ]);
          } else if (kind === "fallback") {
            const retry = row.getByRole("button", { name: "Try again", exact: true });
            expect(await retry.evaluate((node) => node.matches(".btn.primary"))).toBe(true);
            expect(await row.getByRole("button").count()).toBe(1);
          } else if (kind === "savedLogin") {
            const description = row.locator(".chat-run-failure__description");
            expect(await description.textContent()).toBe(
              "Choose another login under Models in the OpenClaw app or run openclaw configure.",
            );
            expect(await description.locator("code").textContent()).toBe("openclaw configure");
            expect(await row.locator(".chat-run-failure--card").count()).toBe(1);
            expect(await row.getByRole("button").count()).toBe(0);
            expect(await row.getByRole("link").count()).toBe(0);
          } else if (kind === "temporarySignIn") {
            expect(await row.locator(".chat-run-failure__description").textContent()).toBe(
              fixtures.temporarySignIn.description,
            );
            expect(await row.getByRole("button").count()).toBe(1);
            expect(await row.getByRole("link").count()).toBe(0);
          } else {
            expect(await row.getByRole("button").count()).toBe(0);
            expect(await row.locator(".chat-run-failure--card").count()).toBe(0);
          }
          if (pointer) {
            const retry = row.getByRole("button", { name: "Try again", exact: true });
            const available = await row
              .locator(".chat-run-failure__actions")
              .evaluate((group) => group.getBoundingClientRect().width);
            const box = await retry.boundingBox();
            assert(box);
            if (pointer === "touch") {
              expect(box.height).toBeGreaterThanOrEqual(44);
              expect(box.width).toBeLessThan(available);
            } else {
              expect(box.width).toBe(available);
            }
          }
          expect(await row.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
        }
        if (proofDir) {
          await mkdir(proofDir, { recursive: true });
          const frame = await takeControlUiScreenshotFrame(
            page,
            page.locator(".shell"),
            [row, assistant],
            {
              animations: "disabled",
              elements: [row, assistant],
            },
          );
          await writeFile(
            path.join(proofDir, (stage ?? "after") + "-" + kind + "-" + width + ".png"),
            frame.png,
          );
        }
        if (!before && kind === "card") {
          const action = row.getByRole("button", { name: "Open Models", exact: true });
          const writer = { agentId: "writer" };
          if (holdAuthRefresh) {
            await gateway.waitForRequest("models.authStatus", { match: writer });
            const after = (await gateway.getRequests("models.authStatus", writer)).length;
            await gateway.deferNext("models.authStatus", writer);
            await gateway.emitGatewayEvent("chat.metadata.changed", {
              ...writer,
              authChanged: true,
            });
            await gateway.waitForRequest("models.authStatus", { match: writer, after });
          }
          await action.focus();
          await action.press(width === 1280 ? "Enter" : "Space");
          if (holdAuthRefresh) {
            await gateway.resolveDeferred("models.authStatus", undefined, { match: writer });
          }
          await page.getByText("Accounts for Writer", { exact: false }).first().waitFor();
          const provider = page.locator('[id="providers.openai"]');
          await provider.waitFor();
          const focused = provider.and(page.locator("[data-settings-arrival]"));
          if (holdAuthRefresh && proofDir) {
            await focused.waitFor({ timeout: 1500 }).catch(() => {});
          } else {
            await focused.waitFor();
          }
          const reads = await gateway.getRequests("models.authStatus");
          expect(reads.at(-1)?.params).toMatchObject({ agentId: "writer" });
          if (proofDir) {
            const frame = await takeControlUiScreenshotFrame(
              page,
              page.locator(".shell"),
              [provider],
              {
                animations: "disabled",
              },
            );
            await writeFile(
              path.join(
                proofDir,
                (stage ?? "after") +
                  (holdAuthRefresh ? "-refresh" : "") +
                  "-destination-" +
                  width +
                  ".png",
              ),
              frame.png,
            );
          }
          expect(await provider.evaluate((element) => element === document.activeElement)).toBe(
            true,
          );
          for (const method of [
            "models.authLogin",
            "models.authSetApiKey",
            "config.patch",
            "sessions.patch",
          ]) {
            expect(await gateway.getRequests(method), method).toHaveLength(0);
          }
        }
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        if (kind === "temporarySignIn") {
          await row.getByRole("button", { name: "Try again", exact: true }).click();
          expect(await gateway.waitForRequest("chat.send")).toMatchObject({
            params: { idempotencyKey: `retry:${runId}` },
          });
          expect(await gateway.getRequests("chat.send")).toHaveLength(1);
        }
        if (
          !stage &&
          (kind === "inline" || ((kind === "card" || kind === "savedLogin") && width === 320))
        ) {
          const newer = "A later accepted request.";
          const settled = {
            key: sessionKey,
            sessionId: "main",
            status: "done",
            lastRunId: "later-run",
            endedAt: 5,
          };
          await gateway.setSessionsListResponse({ sessions: [settled] });
          await gateway.setMethodResponse("chat.history", {
            sessionInfo: settled,
            messages: [
              ...historyMessages,
              {
                role: "user",
                content: newer,
                timestamp: 4,
                __openclaw: { id: "later-input", seq: 4, runId: "later-run" },
              },
            ],
          });
          if (kind === "card") {
            await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
          } else {
            await page.reload();
          }
          await page.getByText(newer, { exact: true }).waitFor();
          await assistant.waitFor();
          if (kind === "inline") {
            await row.getByText(notice.title, { exact: true }).waitFor();
            expect(await row.locator(".chat-run-failure--card").count()).toBe(0);
          } else {
            await row.waitFor({ state: "detached" });
          }
        }
      },
    );
  });
});
