import { writeFile } from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Page } from "playwright";
import { assert, expect, it } from "vitest";
import type { MockGatewayWindow } from "../test-helpers/control-ui-e2e-contract.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  controlUiSessionUrl,
  defaultControlUiFeatureMethods,
  installMockGateway,
  navigateToControlUiSession,
  pauseVirtualClock,
} from "../test-helpers/control-ui-e2e.ts";
import { openChatModelPicker, selectChatModelOption } from "../test-helpers/select-picker-e2e.ts";
import { advancePastPointerSendGuard } from "./chat-run-lifecycle.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Control UI retry and terminal failure" });
const sessionKey = "agent:main:main";
const summary = "⚠️ The AI service needs a short break. Please try again in a few minutes.";
const freeTierTitle = "You can use this model’s free tier only in the model provider’s own app.";
const freeTierCause = {
  provider: "openai",
  code: "free_tier_client_restricted",
  failoverReason: "billing",
};
const partial = "I found the relevant code. I’m checking the remaining call sites.";
const resumeText =
  "The Gateway restarted while you were working. Resume your work: check the current state of anything that was in progress (files, processes, subagents, external actions) before repeating it, then continue.";

type Gateway = Awaited<ReturnType<typeof installMockGateway>>;
type Payload = Record<string, unknown>;
const prompt = "Review the remaining call sites and summarize the changes.";
const textContent = (text: string) => [{ type: "text", text }];
function message(
  role: string,
  content: unknown,
  timestamp: number,
  [id, seq, runId]: [string, number, string],
  extra: Payload = {},
) {
  const identity = role === "user" ? { idempotencyKey: runId + ":user" } : { runId };
  return { role, content, timestamp, __openclaw: { id, seq, ...identity }, ...extra };
}
function chat(gateway: Gateway, runId: string, state: string, payload: Payload) {
  return gateway.emitGatewayEvent("chat", { sessionKey, runId, state, ...payload });
}
function paragraph(page: Page, text: string) {
  return page.locator(".chat-thread").getByRole("paragraph").filter({ hasText: text });
}
async function openRun(
  page: Page,
  installedGateway?: Gateway,
  activation: "click" | "tap" = "click",
) {
  const gateway = installedGateway ?? (await installMockGateway(page, { sessionKey }));
  await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
  await page.locator(".agent-chat__input textarea").fill(prompt);
  await page.getByRole("button", { name: "Send message" })[activation]();
  const send = await gateway.waitForRequest("chat.send");
  assert(isRecord(send.params) && typeof send.params.idempotencyKey === "string");
  return { gateway, runId: send.params.idempotencyKey };
}
async function receipt(
  gateway: Gateway,
  runId: string,
  entry: unknown,
  messageId: string,
  messageSeq: number,
) {
  await gateway.emitGatewayEvent("session.message", {
    sessionKey,
    runId,
    clientRunId: runId,
    message: entry,
    messageId,
    messageSeq,
    hasActiveRun: true,
    activeRunIds: [runId],
  });
}

suite.define(() => {
  it.each([
    { status: 500, title: "The AI service is having trouble." },
    { status: 408, title: "The request took too long." },
  ])(
    "preserves the Claude CLI failure reason live and from restored history ($status)",
    async ({ status, title }) => {
      await suite.withPage(
        { viewport: { width: 1280, height: 900 }, locale: "en-US" },
        async ({ page }) => {
          const { gateway, runId } = await openRun(page);
          const cause = { provider: "claude-cli", failoverReason: "timeout", httpStatus: status };
          const error =
            status === 500
              ? "API Error: 500 Internal server error."
              : "CLI produced no output and timed out.";
          const now = Date.now();
          const historyMessages = [
            message("user", prompt, now - 1, ["input", 1, runId]),
            message("custom", error, now, ["failure", 2, runId], {
              customType: "run-failed-before-reply",
              openclawRunError: { runId, summary: error, cause },
            }),
          ];
          await gateway.setHistoryMessages(historyMessages);
          await chat(gateway, runId, "error", { errorMessage: error, errorDetail: cause });
          const failure = page.locator(".chat-run-failure-row");
          await failure.waitFor();
          if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
            const capture = await takeControlUiScreenshotFrame(page, failure, [failure]);
            await writeFile(
              path.join(suite.artifactDir, `claude-error-${status}.png`),
              capture.png,
            );
          }
          await expect.poll(() => failure.textContent()).toContain(title);
          const restored = await page.context().newPage();
          await installMockGateway(restored, {
            sessionKey,
            sessions: [
              { key: sessionKey, status: "failed", lastRunId: runId, lastRunError: error },
            ],
            historyMessages,
          });
          await restored.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
          await expect
            .poll(() => restored.locator(".chat-run-failure-row").textContent())
            .toContain(title);
        },
      );
    },
  );

  it("keeps a failed reply dismissed after discarding a rejected memory-only send", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      await page.addInitScript(() => {
        const setLocalItem = localStorage.setItem.bind(localStorage);
        const setSessionItem = sessionStorage.setItem.bind(sessionStorage);
        Storage.prototype.setItem = function (key: string, value: string) {
          if (key.startsWith("openclaw.control.chatComposer.v4:")) {
            throw new DOMException("Synthetic outbox quota", "QuotaExceededError");
          }
          (this === localStorage ? setLocalItem : setSessionItem)(key, value);
        };
      });
      const runId = "before-volatile-discard";
      const now = Date.now();
      const gateway = await installMockGateway(page, {
        sessionKey,
        sessions: [{ key: sessionKey, status: "failed", lastRunId: runId, lastRunError: summary }],
        historyMessages: [
          message("user", prompt, now - 2, ["input", 1, runId]),
          message("assistant", partial, now - 1, ["partial", 2, runId]),
          message("custom", summary, now, ["failure", 3, runId], {
            customType: "run-failed-before-reply",
            openclawRunError: { runId, summary },
          }),
        ],
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      const failedReply = page.locator(".chat-run-failure-row");
      await failedReply.getByRole("button", { name: "Try again", exact: true }).waitFor();
      const draft = "Summarize the partial reply.";
      await gateway.deferNext("chat.send");
      await page.locator(".agent-chat__input textarea").fill(draft);
      await page.getByRole("button", { name: "Send message", exact: true }).click();
      expect(await gateway.waitForRequest("chat.send")).toMatchObject({
        params: { message: draft },
      });
      await failedReply.waitFor({ state: "detached" });
      await gateway.resolveDeferred("chat.send", {
        __mockError: { code: "INVALID_REQUEST", message: "Synthetic pre-admission rejection" },
      });
      const outgoing = page.locator('.chat-send-status[data-send-state="failed"]');
      await outgoing.getByText("Not sent", { exact: true }).waitFor();
      expect(await failedReply.count()).toBe(0);
      await outgoing.getByRole("button", { name: "Discard", exact: true }).click();
      await outgoing.waitFor({ state: "detached" });
      await paragraph(page, partial).waitFor();
      expect(await paragraph(page, draft).count()).toBe(0);
      expect(await gateway.getRequests("chat.send")).toHaveLength(1);
      await page.screenshot({
        path: path.join(suite.artifactDir, "volatile-discard.png"),
        clip: (await page.locator(".chat-thread").boundingBox()) ?? undefined,
        mask: [page.locator(".chat-avatar.user, .chat-group.user .chat-avatar-slot")],
        maskColor: "#f6f6f6",
        animations: "disabled",
      });
      expect(await failedReply.count()).toBe(0);
    });
  });
  it.each([false, true])(
    "recovers the failed-reply chunk without violating retirement: %s",
    async (retireBeforeLoad) => {
      await suite.withPage({ viewport: { width: 1160, height: 850 } }, async ({ page }) => {
        const now = Date.now();
        const runId = "chunk-recovery";
        const failedMessage = message("custom", summary, now, ["failure", 3, runId], {
          customType: "run-failed-before-reply",
          openclawRunError: { runId, summary },
        });
        const gateway = await installMockGateway(page, {
          sessionKey,
          sessions: [
            { key: sessionKey, status: "failed", lastRunId: runId, lastRunError: summary },
          ],
          historyMessages: [
            message("user", prompt, now - 2, ["input", 1, runId]),
            message("assistant", partial, now - 1, ["partial", 2, runId]),
            failedMessage,
          ],
        });
        const chunk = ({ pathname }: URL) =>
          pathname.startsWith("/assets/chat-failed-reply-") && pathname.endsWith(".js");
        let requests = 0;
        const release = Promise.withResolvers<void>();
        await page.route(chunk, async (route) => {
          requests += 1;
          if (requests === 1) {
            await route.abort("connectionreset");
          } else {
            await release.promise;
            await route.continue();
          }
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey), {
          waitUntil: "domcontentloaded",
        });
        const documentStart = await page.evaluate(() => performance.timeOrigin);
        await paragraph(page, partial).waitFor();
        const row = page.locator(".chat-run-failure-row");
        await row.getByRole("status").waitFor();
        const recovered = page.waitForResponse(
          (response) =>
            chunk(new URL(response.url())) &&
            response.ok() &&
            response.request().resourceType() === "script",
        );
        const card = page.locator(".chat-run-failure--card");
        const retry = card.getByRole("button", { name: "Try again", exact: true });
        try {
          await expect.poll(() => requests).toBe(2);
          expect(await card.count()).toBe(0);
          if (retireBeforeLoad) {
            await gateway.deferNext("chat.send");
            await page.locator(".agent-chat__input textarea").fill("Summarize the partial reply.");
            expect(await row.count()).toBe(1);
            await page.getByRole("button", { name: "Send message" }).click();
            expect(await gateway.waitForRequest("chat.send")).toMatchObject({
              params: { message: "Summarize the partial reply." },
            });
            await row.waitFor({ state: "detached" });
          }
        } finally {
          release.resolve();
        }
        await recovered;
        expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentStart);
        if (retireBeforeLoad) {
          await gateway.resolveDeferred("chat.send", {
            __mockError: { code: "INVALID_REQUEST", message: "Synthetic rejection" },
          });
          await page.locator('.chat-send-status[data-send-state="failed"]').waitFor();
          await paragraph(page, partial).waitFor();
          expect(await row.count()).toBe(0);
          expect(await page.locator(".chat-thread .lazy-view-error__action").count()).toBe(0);
          expect(await gateway.getRequests("chat.send")).toHaveLength(1);
          if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
            await page.screenshot({
              path: suite.artifactDir + "/failed-reply-chunk-retired.png",
              animations: "disabled",
            });
          }
          return;
        }
        await retry.waitFor();
        if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
          await page.screenshot({
            path: suite.artifactDir + "/failed-reply-chunk-recovered.png",
            animations: "disabled",
          });
        }
        expect(await retry.count()).toBe(1);
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        await retry.click();
        expect(await gateway.waitForRequest("chat.send")).toMatchObject({
          params: { idempotencyKey: "retry:" + runId },
        });
        await card.waitFor({ state: "detached" });
        await paragraph(page, partial).waitFor();
      });
    },
  );

  it.each([
    [1280, "ordinary"],
    [320, "ordinary"],
    [1280, "locked"],
    [320, "locked"],
    [1280, "invited"],
    [320, "invited"],
  ] as const)(
    "keeps retired text-only failures while the card loads at %i px (%s)",
    async (width, kind) => {
      await suite.withPage(
        { viewport: { width, height: 850 }, locale: "en-US" },
        async ({ page }) => {
          const freeTier = kind !== "ordinary";
          const now = Date.now();
          const inlineTitle = freeTier
            ? freeTierTitle
            : "This reply ended without an available recovery action.";
          const richTitle = "The model provider could not finish this reply.";
          const savedFailure = (runId: string, seq: number, presentation: Payload) =>
            message(
              "custom",
              "Private synthetic provider diagnostic",
              now + seq,
              [runId, seq, runId],
              {
                customType: "run-failed-before-reply",
                openclawRunError: {
                  runId,
                  summary: "Private synthetic provider diagnostic",
                  presentation,
                  ...(freeTier && runId === "deferred-inline" ? { cause: freeTierCause } : {}),
                },
              },
            );
          const latest = freeTier ? "deferred-inline" : "deferred-rich";
          const gateway = await installMockGateway(page, {
            sessionKey,
            ...(kind === "invited"
              ? {
                  operatorScopes: ["operator.sessions.read"],
                  featureMethods: [...defaultControlUiFeatureMethods, "models.authStatus"],
                }
              : {}),
            sessions: [
              {
                key: sessionKey,
                status: "failed",
                lastRunId: latest,
                lastRunError: freeTier ? inlineTitle : richTitle,
                ...(kind === "locked" ? { modelSelectionLocked: true } : {}),
                ...(kind === "invited"
                  ? { sharingRole: "member" as const, invitedAccess: "send" as const }
                  : {}),
              },
            ],
            historyMessages: [
              message("user", prompt, now, ["input", 1, latest]),
              message("assistant", partial, now + 1, ["partial", 2, latest]),
              savedFailure("deferred-inline", freeTier ? 4 : 3, { title: inlineTitle }),
              savedFailure("deferred-rich", freeTier ? 3 : 4, {
                title: richTitle,
                description: "Wait a moment, then try again.",
                recoveries: ["retry"],
              }),
            ].toSorted((a, b) => a.timestamp - b.timestamp),
          });
          const chunk = ({ pathname }: URL) =>
            pathname.startsWith("/assets/chat-failed-reply-") && pathname.endsWith(".js");
          const held = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          let requests = 0;
          let assetUnavailable = false;
          let failedAfterReload = 0;
          const unavailable = Promise.withResolvers<void>();
          const recovered = page.waitForResponse(
            (response) => chunk(new URL(response.url())) && response.ok(),
          );
          await page.route(chunk, async (route) => {
            if (assetUnavailable) {
              await route.abort("connectionreset");
              if (++failedAfterReload === 2) {
                unavailable.resolve();
              }
              return;
            }
            if (++requests === 1) {
              await route.abort("connectionreset");
              return;
            }
            held.resolve();
            await release.promise;
            await route.continue();
          });
          const thread = page.locator(".chat-thread");
          const row = (title: string) => thread.getByRole("status").filter({ hasText: title });
          const capture = async (stage: string) => {
            if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
              await page.screenshot({
                path:
                  suite.artifactDir +
                  (kind === "invited"
                    ? "/deferred-invited-free-tier-"
                    : freeTier
                      ? "/deferred-free-tier-"
                      : "/deferred-text-only-") +
                  width +
                  "-" +
                  stage +
                  ".png",
                animations: "disabled",
              });
            }
          };
          try {
            await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey), {
              waitUntil: "domcontentloaded",
            });
            await held.promise;
            await row(inlineTitle).waitFor();
            await row(richTitle).waitFor();
            expect(await thread.locator(".chat-run-failure--card").count()).toBe(0);
            if (kind === "invited") {
              await capture("before-send-asset-held");
            }
            await gateway.deferNext("chat.send");
            await page
              .locator(".agent-chat__input textarea")
              .fill("Summarize the saved partial reply.");
            expect(await row(inlineTitle).count()).toBe(1);
            expect(await row(richTitle).count()).toBe(1);
            await page.getByRole("button", { name: "Send message" }).click();
            await gateway.waitForRequest("chat.send");
            await row(richTitle).waitFor({ state: "detached" });
            expect(await thread.getByText(richTitle, { exact: true }).count()).toBe(0);
            await paragraph(page, partial).waitFor();
            await capture("pending-asset-held");
            expect.soft(await row(inlineTitle).count()).toBe(1);
            await gateway.resolveDeferred("chat.send", {
              __mockError: { code: "INVALID_REQUEST", message: "Synthetic rejection" },
            });
            await page.locator('.chat-send-status[data-send-state="failed"]').waitFor();
            await capture("rejected-asset-held");
            expect.soft(await row(inlineTitle).count()).toBe(1);
            expect(await row(richTitle).count()).toBe(0);
          } finally {
            release.resolve();
          }
          await recovered;
          const mounted = page.locator('[data-run-failure="deferred-inline"]');
          if (freeTier) {
            await capture("mounted-after-send");
          }
          await mounted
            .getByRole("status")
            .filter({ hasText: inlineTitle })
            .waitFor({ timeout: 2500 });
          expect(await mounted.getByRole("button").count()).toBe(0);
          expect(await row(richTitle).count()).toBe(0);
          await page.getByRole("button", { name: "Discard", exact: true }).click();
          expect(await gateway.getRequests("chat.send")).toHaveLength(1);
          await page.reload();
          await mounted.getByRole("status").filter({ hasText: inlineTitle }).waitFor();
          expect(await thread.getByText(richTitle, { exact: true }).count()).toBe(0);
          expect(await thread.getByText("Private synthetic provider diagnostic").count()).toBe(0);
          await paragraph(page, partial).waitFor();
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
          await capture("mounted-after-reload");

          assetUnavailable = true;
          await page.reload({ waitUntil: "domcontentloaded" });
          await unavailable.promise;
          await row(inlineTitle).waitFor();
          expect(await mounted.count()).toBe(0);
          expect(await thread.getByText(richTitle, { exact: true }).count()).toBe(0);
          expect(await thread.locator(".lazy-view-error__action").count()).toBe(0);
          await paragraph(page, partial).waitFor();
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
          await capture("reopened-without-asset");
        },
      );
    },
  );

  it.each([
    [1280, "snapshot"],
    [320, "snapshot"],
    [1280, "live"],
    [1280, "rich"],
    [1280, "unknown"],
    [1280, "private-snapshot"],
    [1280, "private-live"],
  ] as const)(
    "preserves only observed inline failures when remote history advances at %s px (%s)",
    async (width, kind) => {
      await suite.withPage(
        { viewport: { width, height: 850 }, locale: "en-US" },
        async ({ page }) => {
          const now = Date.now();
          const privateChat = kind.startsWith("private-");
          const key = privateChat ? "agent:main:dashboard:incognito-history-fixture" : sessionKey;
          const runId = "remote-history-failure";
          const remoteRun = "remote-history-send";
          const remoteText = "Please summarize the remaining work.";
          const row = {
            key,
            status: "failed",
            lastRunId: runId,
            lastRunError: freeTierTitle,
            ...(kind === "rich"
              ? { sharingRole: "owner", modelSelectionLocked: true }
              : { sharingRole: "member", invitedAccess: "send" }),
            modelProvider: "openai",
            model: "gpt-4.1",
          } as const;
          const history = [
            message("user", prompt, now, ["input", 1, runId]),
            message("assistant", partial, now + 1, ["partial", 2, runId]),
            message("custom", freeTierTitle, now + 2, ["failure", 3, runId], {
              customType: "run-failed-before-reply",
              openclawRunError: {
                runId,
                summary: freeTierTitle,
                presentation: { title: freeTierTitle },
                cause: freeTierCause,
              },
            }),
          ];
          const input = message("user", remoteText, now + 3, ["remote-input", 4, remoteRun]);
          const settled = [...history, input];
          const done = { ...row, status: "done", lastRunId: remoteRun, lastRunError: undefined };
          const readScopes = ["operator.sessions.read"];
          const gateway = await installMockGateway(page, {
            sessionKey: key,
            featureMethods: [...defaultControlUiFeatureMethods, "models.authStatus"],
            operatorScopes: kind === "rich" ? ["operator.read", "operator.write"] : readScopes,
            sessions: [kind === "unknown" ? done : row],
            historyMessages: kind === "unknown" ? settled : history,
          });
          const thread = page.locator(".chat-thread");
          const notice = thread.locator('[data-run-failure="remote-history-failure"]');
          const expected = kind === "rich" || kind === "unknown" ? 0 : 1;
          const expectedMarker = privateChat ? 0 : expected;
          const markerCount = () =>
            page.evaluate(
              ({ run, privateScope }) => {
                const marker = JSON.stringify(privateScope ? run : { runId: run, inline: true });
                return Object.keys(sessionStorage)
                  .filter((entry) => entry.startsWith("openclaw.control.chatComposer.v4:"))
                  .reduce(
                    (count, entry) =>
                      count + (sessionStorage.getItem(entry) ?? "").split(marker).length - 1,
                    0,
                  );
              },
              { run: runId, privateScope: privateChat },
            );
          const assertInline = async (where: string) => {
            await paragraph(page, partial).waitFor();
            const text = notice.getByText(freeTierTitle, { exact: true });
            if (expected) {
              await text.waitFor();
            }
            expect.soft(await text.count(), where).toBe(expected);
            expect(await notice.getByRole("button").count()).toBe(0);
            if (expectedMarker) {
              await expect.poll(markerCount, { message: where + " stored evidence" }).toBe(1);
            } else {
              expect(await markerCount(), where + " stored evidence").toBe(0);
            }
          };
          await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
          if (kind === "rich") {
            const action = notice.getByRole("button", { name: "Open Models", exact: true });
            await action.waitFor();
            await gateway.setOperatorScopes(readScopes);
            await gateway.closeLatest(1001, "Synthetic access change");
            await action.waitFor({ state: "detached" });
            await page.waitForFunction(
              () => window.openclawControlUi?.snapshot().gatewayPhase === "connected",
            );
          }
          if (kind !== "unknown") {
            await notice.getByRole("status").waitFor();
            expect(await notice.getByText(freeTierTitle, { exact: true }).count()).toBe(1);
            expect(await notice.getByRole("button").count()).toBe(0);
          }
          expect(await markerCount()).toBe(0);
          if (kind.endsWith("live")) {
            await gateway.emitGatewayEvent("session.message", {
              sessionKey: key,
              runId: remoteRun,
              message: input,
              messageId: "remote-input",
              messageSeq: 4,
            });
          } else if (kind !== "unknown") {
            await gateway.setHistoryMessages(settled);
            await gateway.setSessionRow(done);
            await gateway.closeLatest(1001, "Synthetic history catch-up");
          }
          await thread.getByText(remoteText, { exact: true }).waitFor();
          if (kind === "snapshot" && process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
            await page.screenshot({
              path: suite.artifactDir + "/remote-history-" + width + ".png",
              animations: "disabled",
            });
          }
          await assertInline("after remote history catch-up");
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
          const answer = "The remaining work is ready to review.";
          const updated = [
            ...settled,
            message("assistant", answer, now + 4, ["remote-reply", 5, remoteRun]),
          ];
          await gateway.setHistoryMessages(updated);
          await gateway.setSessionRow(done);
          await gateway.closeLatest(1001, "Synthetic repeated history catch-up");
          await paragraph(page, answer).waitFor();
          await assertInline("after a second history projection");
          await page.addInitScript(
            ({ messages, session, scopes }) => {
              document.addEventListener(
                "DOMContentLoaded",
                () => {
                  const mock = (window as MockGatewayWindow).openclawControlUiE2eGateway;
                  mock?.setOperatorScopes(scopes);
                  mock?.setHistoryMessages(messages);
                  mock?.setSessionRow(session);
                },
                { once: true },
              );
            },
            { messages: updated, session: done, scopes: readScopes },
          );
          await page.reload();
          await paragraph(page, answer).waitFor();
          if (privateChat) {
            await paragraph(page, partial).waitFor();
            expect(await notice.count()).toBe(0);
            expect(await markerCount()).toBe(0);
          } else {
            await assertInline("after browser reload");
          }
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        },
      );
    },
  );

  it.each([
    ["locked", false],
    ["locked", true],
    ["rich", false],
    ["rich", true],
    ["invited", false],
    ["invited", true],
    ["picker", false],
    ["continue", false],
  ] as const)(
    "preserves the pre-Send free-tier shape (%s, accepted: %s)",
    async (kind, accepted) => {
      await suite.withPage(
        { viewport: { width: 1280, height: 850 }, locale: "en-US" },
        async ({ page }) => {
          const rich = kind === "rich" || kind === "picker" || kind === "continue";
          const now = Date.now();
          const runId = "settled-free-tier";
          const text = "Summarize what remains.";
          const row = {
            key: sessionKey,
            status: "failed",
            lastRunId: runId,
            ...(kind === "invited"
              ? { sharingRole: "member", invitedAccess: "send" }
              : { sharingRole: "owner", modelSelectionLocked: kind !== "picker" }),
            modelProvider: kind === "continue" ? "anthropic" : "openai",
            model: kind === "continue" ? "claude-opus-4-6" : "gpt-4.1",
            lastRunError: freeTierTitle,
          } as const;
          const history = [
            message("user", prompt, now, ["input", 1, runId]),
            message("assistant", partial, now + 1, ["partial", 2, runId]),
            message("custom", freeTierTitle, now + 2, ["failure", 3, runId], {
              customType: "run-failed-before-reply",
              openclawRunError: {
                runId,
                summary: freeTierTitle,
                presentation: { title: freeTierTitle },
                cause: freeTierCause,
              },
            }),
          ];
          const sessionScopes =
            kind === "invited"
              ? ["operator.sessions.read"]
              : ["operator.sessions.read", "operator.sessions.write"];
          const gateway = await installMockGateway(page, {
            sessionKey,
            featureMethods: [...defaultControlUiFeatureMethods, "models.authStatus"],
            operatorScopes: kind === "rich" ? ["operator.read", "operator.write"] : sessionScopes,
            sessions: [row],
            historyMessages: history,
          });
          await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
          const thread = page.locator(".chat-thread");
          const notice = thread.locator('[data-run-failure="settled-free-tier"]');
          const inline = notice.getByRole("status").filter({ hasText: freeTierTitle });
          const openModels = notice.getByRole("button", { name: "Open Models", exact: true });
          if (kind === "rich") {
            await openModels.waitFor();
            await gateway.setOperatorScopes(sessionScopes);
            await gateway.closeLatest(1001, "Synthetic access change");
            await openModels.waitFor({ state: "detached" });
            await page.waitForFunction(
              () => window.openclawControlUi?.snapshot().gatewayPhase === "connected",
            );
          }
          if (kind === "picker" || kind === "continue") {
            const action = kind === "picker" ? "Choose another model" : "Continue";
            await notice.getByRole("button", { name: action, exact: true }).waitFor();
            expect(await notice.locator(".chat-run-failure--card").count()).toBe(1);
            expect(await notice.getByRole("button").count()).toBe(1);
          } else {
            await inline.waitFor();
            expect(await notice.locator(".chat-run-failure--card").count()).toBe(0);
            expect(await notice.getByRole("button").count()).toBe(0);
          }
          const assertRetired = async () => {
            await paragraph(page, partial).waitFor();
            if (rich) {
              expect(await thread.getByText(freeTierTitle, { exact: true }).count()).toBe(0);
              expect(await notice.count()).toBe(0);
            } else {
              await inline.waitFor();
              expect(await notice.getByRole("button").count()).toBe(0);
            }
          };
          await gateway.deferNext("chat.send");
          await page.locator(".agent-chat__input textarea").fill(text);
          await page.getByRole("button", { name: "Send message" }).click();
          const sent = await gateway.waitForRequest("chat.send");
          assert(isRecord(sent.params) && typeof sent.params.idempotencyKey === "string");
          const next = sent.params.idempotencyKey;
          await assertRetired();
          const settledHistory = accepted
            ? [
                ...history,
                message("user", text, now + 3, ["next", 4, next], {
                  __openclaw: { id: "next", seq: 4, idempotencyKey: next },
                }),
              ]
            : history;
          const settledRow = accepted ? { ...row, status: "done", lastRunId: next } : row;
          if (accepted) {
            await gateway.resolveDeferred("chat.send", { runId: next, status: "started" });
            const stop = page.getByRole("button", { name: "Stop", exact: true });
            await stop.waitFor();
            await gateway.setHistoryMessages(settledHistory);
            await gateway.setSessionRow(settledRow);
            await gateway.emitChatFinal({ runId: next, text: "The summary is ready." });
            await stop.waitFor({ state: "hidden" });
          } else {
            await gateway.resolveDeferred("chat.send", {
              __mockError: { code: "INVALID_REQUEST", message: "Synthetic rejection" },
            });
            const failure = page.locator('.chat-send-status[data-send-state="failed"]');
            await failure.waitFor();
            await assertRetired();
            await failure.getByRole("button", { name: "Discard", exact: true }).click();
            await failure.waitFor({ state: "hidden" });
          }
          await assertRetired();
          await page.addInitScript(
            ({ scopes, messages, session }) => {
              document.addEventListener(
                "DOMContentLoaded",
                () => {
                  const mock = (window as MockGatewayWindow).openclawControlUiE2eGateway;
                  mock?.setOperatorScopes(scopes);
                  mock?.setHistoryMessages(messages);
                  mock?.setSessionRow(session);
                },
                { once: true },
              );
            },
            { scopes: sessionScopes, messages: settledHistory, session: settledRow },
          );
          await page.reload();
          if (accepted) {
            await thread.getByText(text, { exact: true }).waitFor();
          }
          await assertRetired();
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        },
      );
    },
  );

  it("keeps recovery after a projected plugin event until a real same-chat send", async () => {
    await suite.withPage({ viewport: { width: 1160, height: 850 } }, async ({ page }) => {
      const now = Date.now();
      const runId = "failed-before-plugin-update";
      const pluginText = "The observatory plugin finished syncing its schedule.";
      const pluginEvent = {
        role: "user",
        content: pluginText,
        timestamp: now + 4,
        provenance: { kind: "internal_system", sourceTool: "plugin" },
        __openclaw: { id: "plugin", seq: 4 },
      };
      const messages = [
        message("user", prompt, now - 3, ["input", 1, runId]),
        message("assistant", partial, now - 2, ["partial", 2, runId]),
        message("custom", summary, now - 1, ["failure", 3, runId], {
          customType: "run-failed-before-reply",
          openclawRunError: { runId, summary },
        }),
      ];
      const gateway = await installMockGateway(page, {
        sessionKey,
        sessions: [
          {
            key: sessionKey,
            kind: "direct",
            updatedAt: now,
            status: "failed",
            lastRunId: runId,
            lastRunError: summary,
          },
        ],
        methodResponses: { "chat.history": { messages } },
      });
      const notice = page.locator(".chat-run-failure-row");
      const retry = notice.getByRole("button", { name: "Try again", exact: true });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      await retry.waitFor();
      await gateway.setMethodResponse("chat.history", { messages: [...messages, pluginEvent] });
      await page.reload();
      await paragraph(page, partial).waitFor();
      await retry.waitFor();
      expect(
        await page.locator(".chat-thread").getByText(pluginText, { exact: true }).count(),
      ).toBe(0);
      if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
        await page.screenshot({
          path: suite.artifactDir + "/projected-plugin-event.png",
          animations: "disabled",
        });
      }
      expect(await notice.count()).toBe(1);
      expect(await retry.count()).toBe(1);
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      const followup = "Please summarize what you found.";
      await page.locator(".agent-chat__input textarea").fill(followup);
      expect(await retry.count()).toBe(1);
      await gateway.deferNext("chat.send");
      await page.getByRole("button", { name: "Send message" }).click();
      const sent = await gateway.waitForRequest("chat.send");
      expect(sent.params).toMatchObject({ message: followup });
      await notice.waitFor({ state: "detached" });
      await paragraph(page, partial).waitFor();
      if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
        await page.screenshot({
          path: suite.artifactDir + "/after-real-send.png",
          animations: "disabled",
        });
      }
      await gateway.resolveDeferred("chat.send", {
        __mockError: { code: "INVALID_REQUEST", message: "Synthetic rejection" },
      });
      await page.locator('.chat-send-status[data-send-state="failed"]').waitFor();
      expect(await notice.count()).toBe(0);
    });
  });

  it.each([1280, 320])(
    "keeps older failure guidance until a real Send retires both cards (%i px)",
    async (width) => {
      await suite.withPage({ viewport: { width, height: 850 } }, async ({ page }) => {
        const now = Date.now();
        const title = "OpenClaw couldn’t check your sign-in.";
        const guidance = "Wait a moment, then try again.";
        const authRunId = "temporary-sign-in";
        const backgroundRunId = "background-failure";
        const laterRunId = "later-unrelated-failure";
        const failed = (runId: string) => ({
          key: sessionKey,
          kind: "direct",
          updatedAt: now,
          status: "failed",
          hasActiveRun: false,
          activeRunIds: [],
          lastRunId: runId,
        });
        const failure = (runId: string, seq: number, text: string, extra: Payload = {}) => ({
          ...message("custom", text, now + seq, [runId, seq, runId]),
          customType: "run-failed-before-reply",
          openclawRunError: { runId, summary: text, ...extra },
        });
        const auth = failure(authRunId, 3, title, {
          cause: { code: "auth_unavailable" },
          presentation: { title, description: guidance, recoveries: ["retry"] },
        });
        const background = failure(backgroundRunId, 4, "The background reply stopped.", {
          presentation: {
            title: "The background reply stopped.",
            description: "The background work did not finish.",
            recoveries: ["retry"],
          },
        });
        const history = [
          message("user", prompt, now + 1, ["input", 1, authRunId]),
          message("assistant", partial, now + 2, ["partial", 2, authRunId]),
          auth,
        ];
        const gateway = await installMockGateway(page, {
          sessionKey,
          sessions: [failed(authRunId)],
          methodResponses: { "chat.history": { messages: history } },
        });
        const row = (runId: string) => page.locator('[data-run-failure="' + runId + '"]');
        const retries = (runId: string) =>
          row(runId).getByRole("button", { name: "Try again", exact: true });
        const guidanceRow = row(authRunId).getByText(guidance, { exact: true });
        const rejected = page.locator('.chat-send-status[data-send-state="failed"]');
        const evidence = async (name: string) => {
          if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
            const frame = await takeControlUiScreenshotFrame(
              page,
              page.locator(".chat-thread"),
              [paragraph(page, partial)],
              { animations: "disabled" },
            );
            await writeFile(
              suite.artifactDir + "/visible-guidance-" + width + "-" + name + ".png",
              frame.png,
            );
          }
        };
        const emitFailure = async (runId: string, entry: typeof auth) => {
          await gateway.emitGatewayEvent("session.message", {
            sessionKey,
            runId,
            clientRunId: runId,
            message: entry,
            messageId: entry["__openclaw"].id,
            messageSeq: entry["__openclaw"].seq,
            hasActiveRun: false,
            activeRunIds: [],
          });
          await chat(gateway, runId, "error", { errorMessage: entry.openclawRunError.summary });
        };
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        await retries(authRunId).waitFor();
        await guidanceRow.waitFor();
        await paragraph(page, partial).waitFor();
        await evidence("initial");
        const combined = [...history, background];
        await gateway.setSessionsListResponse({ sessions: [failed(backgroundRunId)] });
        await gateway.setMethodResponse("chat.history", {
          messages: combined,
          sessionInfo: failed(backgroundRunId),
        });
        await emitFailure(backgroundRunId, background);
        await retries(backgroundRunId).waitFor();
        await row(authRunId).getByText(title, { exact: true }).waitFor();
        await evidence("background");
        expect
          .soft(await guidanceRow.count(), "older description after background failure")
          .toBe(1);
        expect(await retries(authRunId).count()).toBe(0);
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);

        const assertDismissed = async (stage: string) => {
          await paragraph(page, partial).waitFor();
          await evidence(stage);
          expect.soft(await row(authRunId).count(), stage).toBe(0);
          expect.soft(await row(backgroundRunId).count(), stage).toBe(0);
          const statuses = page
            .locator(".chat-thread")
            .getByRole("status")
            .filter({
              hasText: /OpenClaw couldn’t check your sign-in|The background reply stopped/,
            });
          expect.soft(await statuses.count(), stage).toBe(0);
        };
        const followup = "Please summarize what you found.";
        await page.locator(".agent-chat__input textarea").fill(followup);
        expect.soft(await guidanceRow.count(), "an unsent draft does not hide guidance").toBe(1);
        await gateway.deferNext("chat.send");
        await page.getByRole("button", { name: "Send message" }).click();
        expect(await gateway.waitForRequest("chat.send")).toMatchObject({
          params: { message: followup },
        });
        await paragraph(page, followup).waitFor();
        await assertDismissed("pending");
        await gateway.resolveDeferred("chat.send", {
          __mockError: { code: "INVALID_REQUEST", message: "Synthetic rejection" },
        });
        await rejected.getByText("Not sent", { exact: true }).waitFor();
        await assertDismissed("rejected");
        await rejected.getByRole("button", { name: "Discard", exact: true }).click();
        await rejected.waitFor({ state: "detached" });
        await assertDismissed("discarded");
        await page.reload();
        await page.locator(".agent-chat__input textarea").waitFor();
        await assertDismissed("reloaded");
        expect(await rejected.count()).toBe(0);
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);

        const later = failure(laterRunId, 5, "A later background reply stopped.");
        await gateway.setSessionsListResponse({ sessions: [failed(laterRunId)] });
        await gateway.setMethodResponse("chat.history", {
          messages: [...combined, later],
          sessionInfo: failed(laterRunId),
        });
        await emitFailure(laterRunId, later);
        await retries(laterRunId).waitFor();
        await assertDismissed("later-failure");
        expect.soft(await page.locator(".chat-run-failure-row").count()).toBe(1);
        const replay = {
          ...background,
          timestamp: now + 6,
          __openclaw: { ...background["__openclaw"], id: "replayed-background-receipt", seq: 6 },
        };
        await gateway.setMethodResponse("chat.history", {
          messages: [...combined, later, replay],
          sessionInfo: failed(laterRunId),
        });
        await page.reload();
        await retries(laterRunId).waitFor();
        await assertDismissed("later-failure-with-replay");
        expect(await page.locator(".chat-run-failure-row").count()).toBe(1);
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      });
    },
  );

  it("counts distinct identical terminal failures without counting receipt replay", async () => {
    await suite.withPage({ viewport: { width: 1160, height: 850 } }, async ({ page }) => {
      const now = Date.now();
      const failure = (runId: string, seq: number) =>
        message("custom", summary, now + seq, ["failure-" + seq, seq, runId], {
          customType: "run-failed-before-reply",
          openclawRunError: { runId, summary },
        });
      const reply = message("assistant", partial, now, ["partial", 1, "latest-failure"]);
      const latest = failure("latest-failure", 4);
      const replay = failure("latest-failure", 5);
      const gateway = await installMockGateway(page, {
        sessionKey,
        sessions: [
          {
            key: sessionKey,
            kind: "direct",
            updatedAt: now,
            status: "failed",
            lastRunId: "latest-failure",
            lastRunError: summary,
          },
        ],
        methodResponses: { "chat.history": { messages: [reply, latest, replay] } },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      const notice = page.locator(".chat-run-failure-row");
      const count = notice.locator(".chat-run-failure__repeat");
      const retry = notice.getByRole("button", { name: "Try again", exact: true });
      await retry.waitFor();
      expect(await notice.count()).toBe(1);
      expect(await count.count()).toBe(0);
      await gateway.setMethodResponse("chat.history", {
        messages: [
          reply,
          failure("earlier-failure", 2),
          failure("middle-failure", 3),
          latest,
          replay,
        ],
      });
      await page.reload();
      await notice.waitFor();
      await paragraph(page, partial).waitFor();
      await page.screenshot({
        path: suite.artifactDir + "/grouped-failure-count.png",
        animations: "disabled",
      });
      expect(await notice.count()).toBe(1);
      expect(await retry.count()).toBe(0);
      expect(await count.allTextContents()).toEqual(["· 3 times"]);
      await page.setViewportSize({ width: 320, height: 850 });
      expect(await notice.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    });
  });
  it.each(["rich", "inline"] as const)(
    "keeps Incognito %s retirement out of storage without losing submitted recovery",
    async (display) => {
      await suite.withPage({}, async ({ page }) => {
        const key = "agent:main:dashboard:incognito-failure-fixture";
        const runId = "synthetic-retired-private-failure";
        const inline = display === "inline";
        const title = inline ? freeTierTitle : "Couldn’t finish this reply";
        const now = Date.now();
        const gateway = await installMockGateway(page, {
          sessionKey: key,
          operatorScopes: inline ? ["operator.sessions.read"] : ["operator.read", "operator.write"],
          sessions: [
            {
              key,
              kind: "direct",
              status: "failed",
              lastRunId: runId,
              lastRunError: title,
              ...(inline ? { sharingRole: "member", invitedAccess: "send" } : {}),
            },
          ],
          historyMessages: [
            message("user", prompt, now - 3, ["input", 1, runId]),
            message("assistant", partial, now - 2, ["partial", 2, runId]),
            message("custom", title, now - 1, ["failure", 3, runId], {
              customType: "run-failed-before-reply",
              openclawRunError: inline
                ? { runId, summary: title, presentation: { title }, cause: freeTierCause }
                : { runId, summary: title },
            }),
          ],
          methodResponses: {
            "chat.send": {
              __mockError: { code: "INVALID_REQUEST", message: "Synthetic rejection" },
            },
          },
        });
        const storageFacts = () =>
          page.evaluate(
            ({ failedRun, chatKey }) => {
              const raw = Object.keys(sessionStorage)
                .filter((entry) => entry.startsWith("openclaw.control.chatComposer.v4:"))
                .map((entry) => sessionStorage.getItem(entry) ?? "");
              const retirement = raw.some((value) =>
                [failedRun, "legacy-private-hidden", "legacy-private-inline"].some((id) =>
                  value.includes(JSON.stringify(id)),
                ),
              );
              return {
                retirement,
                queued: raw.some(
                  (value) =>
                    value.includes(chatKey) && value.includes("A private submitted fixture"),
                ),
              };
            },
            { failedRun: runId, chatKey: key },
          );
        const notice = page.locator(".chat-run-failure-row").getByText(title, { exact: true });
        const rejected = page.locator('.chat-send-status[data-send-state="failed"]');
        const assertProjection = async () => {
          await paragraph(page, partial).waitFor();
          await notice.waitFor({ state: inline ? "visible" : "hidden" });
          expect(await page.locator(".chat-run-failure-row").getByRole("button").count()).toBe(0);
        };
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
        await notice.waitFor();
        await page.locator(".agent-chat__input textarea").fill("A private submitted fixture");
        await page.getByRole("button", { name: "Send message" }).click();
        await rejected.getByText("Not sent", { exact: true }).waitFor();
        await assertProjection();
        expect
          .soft(await storageFacts(), "private queued row")
          .toEqual({ retirement: false, queued: true });
        await page.evaluate((chatKey) => {
          const storeKey = Object.keys(sessionStorage).find(
            (entry) =>
              entry.startsWith("openclaw.control.chatComposer.v4:") &&
              sessionStorage.getItem(entry)?.includes(chatKey),
          );
          if (!storeKey) {
            throw new Error("Missing private submitted fixture");
          }
          const store = JSON.parse(sessionStorage.getItem(storeKey) ?? "{}");
          const scopeKey = Object.keys(store.sessions).find((entry) =>
            entry.startsWith(chatKey + "\u0000"),
          );
          if (!scopeKey) {
            throw new Error("Missing private queue scope");
          }
          store.retiredFailureRuns = {
            [scopeKey]: ["legacy-private-hidden", { runId: "legacy-private-inline", inline: true }],
          };
          sessionStorage.setItem(storeKey, JSON.stringify(store));
        }, key);
        await rejected.getByRole("button", { name: "Discard", exact: true }).click();
        await rejected.waitFor({ state: "detached" });
        await assertProjection();
        expect
          .soft(await storageFacts(), "private outbox after discard")
          .toEqual({ retirement: false, queued: false });
        expect(await gateway.getRequests("chat.send")).toHaveLength(1);
        await page.locator(".agent-chat__input textarea").fill("A private submitted fixture");
        await page.getByRole("button", { name: "Send message" }).click();
        await rejected.getByText("Not sent", { exact: true }).waitFor();
        await page.reload();
        await rejected.getByText("Not sent", { exact: true }).waitFor();
        expect(await storageFacts(), "private submitted recovery after reload").toEqual({
          retirement: false,
          queued: true,
        });
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      });
    },
  );

  it("keeps the first rejected and discarded failure dismissed after visiting 20 other chats", async () => {
    await suite.withPage({}, async ({ page }) => {
      const now = Date.now();
      const chats = Array.from({ length: 21 }, (_, index) => ({
        key: "agent:main:retirement-" + index,
        kind: "direct" as const,
        updatedAt: now,
        status: "failed" as const,
        lastRunId: "failed-" + index,
        lastRunError: summary,
      }));
      const gateway = await installMockGateway(page, {
        sessions: chats,
        sessionTranscripts: Object.fromEntries(
          chats.map(({ key, lastRunId }) => [
            key,
            {
              messages: [
                message("user", prompt, now - 3, ["input", 1, lastRunId]),
                message("assistant", partial, now - 2, ["partial", 2, lastRunId]),
                message("custom", summary, now - 1, ["failure", 3, lastRunId], {
                  customType: "run-failed-before-reply",
                  openclawRunError: { runId: lastRunId, summary },
                }),
              ],
            },
          ]),
        ),
        methodResponses: {
          "chat.send": { __mockError: { code: "INVALID_REQUEST", message: "Synthetic rejection" } },
        },
      });
      const failure = page.locator(".chat-run-failure-row");
      const draft = page.getByRole("textbox", { name: "Chat composer", exact: true });
      const rejected = page.locator('.chat-send-status[data-send-state="failed"]');
      // Keep the intervening chats in one document, but revisit the first from storage.
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, chats[0]!.key));
      for (const [index, { key }] of chats.entries()) {
        if (index > 0) {
          await navigateToControlUiSession(page, key);
        }
        await failure.locator(".chat-run-failure").waitFor();
        await draft.fill("A new request");
        await page.getByRole("button", { name: "Send message" }).click();
        await rejected.getByText("Not sent", { exact: true }).waitFor();
        const sends = await gateway.getRequests("chat.send");
        expect(sends).toHaveLength(index + 1);
        expect(sends[index]?.params).toMatchObject({ sessionKey: key, message: "A new request" });
        await rejected.getByRole("button", { name: "Discard", exact: true }).click();
        await rejected.waitFor({ state: "detached" });
        expect(await failure.count()).toBe(0);
      }
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, chats[0]!.key));
      await paragraph(page, partial).waitFor();
      expect(await failure.count()).toBe(0);
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    });
  });

  it("keeps a parked message queued while the pane can stop a scheduled retry", async () => {
    await suite.withPage({}, async ({ page }) => {
      const now = Date.now();
      const resetAt = now + 120_000;
      await page.clock.install({ time: now });
      const gateway = await installMockGateway(page, { sessionKey });
      await page.goto(suite.server.baseUrl + "settings/appearance");
      await page.locator("[data-settings-follow-up-mode]").selectOption("queue");
      const { runId } = await openRun(page, gateway);
      const composer = page.locator(".agent-chat__input textarea");
      const stop = page.getByRole("button", { name: "Stop", exact: true });
      const parked = "Keep this message queued.";
      const row = page.locator(".chat-queue__item").filter({ hasText: parked });
      const steer = row.getByRole("button", { name: /Steer/i });
      await stop.waitFor();
      await composer.fill(parked);
      await composer.press("Enter");
      await steer.waitFor({ state: "attached" });
      await gateway.setMethodDelay("sessions.abort", "forever");
      await advancePastPointerSendGuard(page);
      await stop.click();
      await page.getByText("Queue paused", { exact: true }).waitFor();
      const failedAt = await page.evaluate(() => Date.now());
      const failed = {
        key: sessionKey,
        kind: "direct",
        updatedAt: failedAt,
        status: "failed",
        lastRunId: runId,
      };
      await gateway.setSessionsListResponse({ sessions: [failed] });
      await gateway.setHistoryMessages([
        message("user", prompt, now, ["input", 1, runId]),
        message("custom", summary, failedAt, ["failure", 2, runId], {
          customType: "run-failed-before-reply",
          openclawRunError: {
            runId,
            summary,
            cause: { provider: "fixture", failoverReason: "rate_limit", rateLimitResetAt: resetAt },
          },
        }),
      ]);
      await chat(gateway, runId, "error", { errorMessage: summary });
      await gateway.setMethodDelay("sessions.abort", null);
      const offer = page.getByRole("button", { name: /^Try again at / });
      await offer.waitFor();
      await gateway.setMethodDelay("sessions.messages.subscribe", "forever");
      await offer.click();
      await page.getByText(/^Trying again at /).waitFor();
      expect.soft(await steer.count(), "Steer on an idle chat").toBe(0);
      await composer.press("Enter");
      await page.clock.runFor(250);
      expect(
        await gateway.getRequests("chat.send", { message: parked }),
        "parked sends after empty Enter",
      ).toHaveLength(0);
      await stop.click();
      await offer.waitFor();
      await stop.waitFor({ state: "hidden" });
      await offer.click();
      await page.getByText(/^Trying again at /).waitFor();
      await stop.waitFor();
      // Escape belongs to the open tooltip until the pointer leaves its trigger.
      await composer.hover();
      await page.getByRole("tooltip").waitFor({ state: "hidden" });
      await composer.press("Escape");
      await offer.waitFor();
      await gateway.setMethodDelay("sessions.messages.subscribe", null);
      await page.clock.fastForward(121_000);
      await page.clock.runFor(250);
      expect(await gateway.getRequests("chat.send"), "only the original request").toHaveLength(1);
      await row.waitFor();
      const card = page.locator(".chat-run-failure--card");
      const retry = card.getByRole("button", { name: "Try again", exact: true });
      await retry.waitFor();
      expect(await card.locator(".chat-run-failure__retry").allTextContents()).toEqual([
        "Try again",
      ]);
      expect(await card.getByRole("button", { name: /^Try again at / }).count()).toBe(0);
      expect(await retry.evaluate((button) => button.classList.contains("primary"))).toBe(true);
      await retry.click();
      await expect.poll(async () => (await gateway.getRequests("chat.send")).length).toBe(2);
      const [, sent] = await gateway.getRequests("chat.send");
      expect(sent).toMatchObject({ params: { idempotencyKey: "retry:" + runId } });
      expect(await gateway.getRequests("chat.send", { message: parked })).toHaveLength(0);
    });
  });

  it("opens model choices from a failed reply with the phone composer at rest", async () => {
    await suite.withPage(
      { viewport: { width: 360, height: 820 }, isMobile: true, hasTouch: true },
      async ({ page }) => {
        const runId = "limited-reply";
        const now = Date.now();
        const cause = { provider: "fixture", model: "example", failoverReason: "rate_limit" };
        const gateway = await installMockGateway(page, {
          sessionKey,
          sessions: [
            {
              key: sessionKey,
              status: "failed",
              lastRunId: runId,
              modelProvider: "fixture",
              model: "example",
            },
          ],
          models: [{ id: "example", name: "Example", provider: "fixture", available: true }],
          historyMessages: [
            message("user", prompt, now - 1, ["input", 1, runId]),
            message("custom", summary, now, ["failure", 2, runId], {
              customType: "run-failed-before-reply",
              openclawRunError: { runId, summary, cause },
            }),
          ],
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        await page.locator('[data-composer-resting="true"]').waitFor();
        await page.getByRole("button", { name: "Choose another model", exact: true }).tap();
        await page
          .locator(".chat-controls__model-menu [data-chat-model-option]:visible")
          .first()
          .waitFor();
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      },
    );
  });

  it.each([
    "automatic",
    "Claude automatic",
    "Claude late receipt",
    "return",
    "continue",
    "expire",
    "same provider",
    "no reset",
  ] as const)(
    "offers immediate recovery only on a confirmed replacement route during a limit: %s",
    async (finish) => {
      const options = {
        locale: "en-US",
        ...(finish === "Claude late receipt" && {
          viewport: { width: 390, height: 820 },
          hasTouch: true,
          isMobile: true,
        }),
      };
      await suite.withPage(options, async ({ page }) => {
        const now = Date.parse("2026-12-10T14:00:00Z");
        const resetAt = now + 30 * 60_000;
        const knownReset = finish !== "no reset";
        await page.clock.install({ time: now });
        const claude = finish === "Claude automatic" || finish === "Claude late receipt";
        const limited = {
          modelProvider: claude ? "anthropic" : "fixture",
          model: "example",
          ...(claude && { agentRuntime: { id: "claude-cli", source: "session" as const } }),
        };
        const sibling = { modelProvider: "fixture", model: "example-small" };
        const alternate = { modelProvider: "alternate", model: "replacement" };
        const row = { key: sessionKey, kind: "direct" as const, sessionId: "route-fixture" };
        const other = {
          key: "agent:main:other",
          kind: "direct" as const,
          sessionId: "other",
          updatedAt: now,
        };
        const background = finish === "return" ? [other] : [];
        const gateway = await installMockGateway(page, {
          sessionKey,
          agentModel: "fixture/default",
          sessions: [{ ...row, ...limited }, ...background],
          models: [
            { id: "default", name: "Default model", provider: "fixture", available: true },
            {
              id: limited.model,
              name: "Example",
              provider: limited.modelProvider,
              available: true,
            },
            {
              id: sibling.model,
              name: "Example Small",
              provider: sibling.modelProvider,
              available: true,
            },
            {
              id: alternate.model,
              name: "Replacement",
              provider: alternate.modelProvider,
              available: true,
            },
          ],
        });
        const { runId } = await openRun(
          page,
          gateway,
          finish === "Claude late receipt" ? "tap" : "click",
        );
        await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
        const cause = {
          provider: claude ? "claude-cli" : limited.modelProvider,
          ...(claude && { providerErrorCode: "claude_five_hour_limit" }),
          model: limited.model,
          failoverReason: "rate_limit",
          ...(knownReset ? { rateLimitResetAt: resetAt } : {}),
        };
        const failed = { ...row, updatedAt: now, status: "failed", lastRunId: runId };
        if (finish === "return") {
          await page
            .locator(
              `.sidebar-recent-session[data-session-key="${other.key}"] a.sidebar-recent-session__link`,
            )
            .click();
          await page
            .getByRole("button", { name: "Stop", exact: true })
            .waitFor({ state: "hidden" });
        }
        await gateway.setSessionsListResponse({
          sessions: [{ ...failed, ...limited }, ...background],
        });
        const historyMessages = [
          message("user", prompt, now - 2, ["input", 1, runId]),
          message("assistant", partial, now - 1, ["partial", 2, runId]),
          message("custom", summary, now, ["failure", 3, runId], {
            customType: "run-failed-before-reply",
            openclawRunError: { runId, summary, cause },
          }),
        ];
        const search = page.getByRole("textbox", { name: "Search loaded messages" });
        if (claude) {
          await page.locator(".agent-chat__input textarea").press("ControlOrMeta+f");
          await search.fill("unmatched example");
          await page
            .locator(".chat-thread")
            .getByText(prompt, { exact: true })
            .waitFor({ state: "hidden" });
          expect(await search.inputValue()).toBe("unmatched example");
        }
        await gateway.setHistoryMessages(claude ? historyMessages.slice(0, -1) : historyMessages);
        await chat(gateway, runId, "error", { errorMessage: summary, errorDetail: cause });
        const failure = page.locator(".chat-run-failure-row");
        const picker = failure.getByRole("button", { name: "Choose another model", exact: true });
        const offer = failure.getByRole("button", { name: /^Try again at / });
        const proceed = failure.getByRole("button", { name: "Continue", exact: true });
        const actions = failure.locator(".chat-run-failure__action");
        const scheduled = async () => {
          await offer.waitFor();
          expect(await actions.allTextContents()).toEqual([
            "Choose another model",
            expect.stringMatching(/^Try again at /),
          ]);
          expect(await offer.evaluate((button) => button.classList.contains("primary"))).toBe(true);
        };
        const onLimitedProvider = async () => {
          if (knownReset) {
            await scheduled();
          } else {
            await expect.poll(() => actions.allTextContents()).toEqual(["Choose another model"]);
          }
        };
        const select = async (model: typeof limited) => {
          const ref = model.modelProvider + "/" + model.model;
          const after = (await gateway.getRequests("sessions.patch")).length;
          await gateway.deferNext("sessions.patch");
          await selectChatModelOption(page, ref);
          await page.getByRole("button", { name: "Switch model", exact: true }).click();
          expect(await gateway.waitForRequest("sessions.patch", { after })).toMatchObject({
            params: { key: sessionKey, model: ref },
          });
          await proceed.waitFor({ state: "hidden" });
          expect(
            await failure.getByRole("button", { name: "Try again", exact: true }).count(),
          ).toBe(0);
          expect(await gateway.getRequests("chat.send")).toHaveLength(1);
          await gateway.setSessionsListResponse({ sessions: [{ ...failed, ...model }] });
          await gateway.resolveDeferred("sessions.patch");
          await expect
            .poll(() =>
              page
                .locator('[data-chat-model-select="true"]')
                .getAttribute("data-chat-select-value"),
            )
            .toBe(ref);
        };
        const cancel = failure.getByRole("button", { name: "Cancel", exact: true });
        if (finish === "return") {
          await page.goBack();
          await scheduled();
          await page.clock.fastForward(31 * 60_000);
          await failure.getByRole("button", { name: "Try again", exact: true }).waitFor();
          expect(await gateway.getRequests("chat.send")).toHaveLength(1);
          return;
        }
        if (knownReset) {
          await cancel.waitFor();
          expect(await actions.allTextContents()).toEqual(["Choose another model", "Cancel"]);
          if (claude) {
            await failure.getByText(/^Trying again at /).waitFor();
            const assertSearchRecovery = async () => {
              expect(await failure.count()).toBe(1);
              expect(
                await actions.evaluateAll((buttons) =>
                  buttons.every((button) => {
                    const rect = button.getBoundingClientRect();
                    return (
                      rect.left >= 0 &&
                      rect.right <= innerWidth &&
                      button.contains(
                        document.elementFromPoint(
                          rect.x + rect.width / 2,
                          rect.y + rect.height / 2,
                        ),
                      )
                    );
                  }),
                ),
              ).toBe(true);
              expect(
                await page
                  .locator(
                    ".chat-thread .chat-run-failure-row, .chat-footer .chat-run-failure-row, .chat-footer .chat-error",
                  )
                  .count(),
              ).toBe(0);
              expect(await search.evaluate((input) => input === document.activeElement)).toBe(true);
              expect(
                await page.getByText("No matches in the messages loaded so far.").isVisible(),
              ).toBe(true);
            };
            await assertSearchRecovery();
            if (finish === "Claude late receipt") {
              await gateway.setHistoryMessages(historyMessages);
              await gateway.emitGatewayEvent("session.message", {
                sessionKey,
                clientRunId: runId,
                message: historyMessages.at(-1),
                messageId: "failure",
                messageSeq: 3,
                hasActiveRun: false,
              });
              await page
                .locator('.chat-run-failure-row:not([data-chat-row-key^="fallback-run-error"])')
                .getByRole("button", { name: "Cancel", exact: true })
                .waitFor();
              await assertSearchRecovery();
              await search.fill("needs a short break");
              await assertSearchRecovery();
              await search.fill("relevant code");
              await page.locator(".chat-thread").getByText(partial, { exact: true }).waitFor();
              expect(await page.locator(".chat-thread .chat-run-failure-row").count()).toBe(0);
              expect(await failure.count()).toBe(1);
              expect(await search.evaluate((input) => input === document.activeElement)).toBe(true);
              await search.press("Escape");
              await page
                .locator(".chat-thread .chat-run-failure-row")
                .getByRole("button", { name: "Cancel", exact: true })
                .waitFor();
              expect(await failure.count()).toBe(1);
            }
          }
          if (finish === "automatic" || claude) {
            await page.clock.fastForward(29 * 60_000);
            expect(await gateway.getRequests("chat.send")).toHaveLength(1);
            await page.clock.fastForward(61_000);
            expect(await gateway.waitForRequest("chat.send", { after: 1 })).toMatchObject({
              params: {
                idempotencyKey: "retry:" + runId,
                message:
                  "Continue from where you stopped. Check which actions already completed before retrying anything.",
              },
            });
            await failure.waitFor({ state: "detached" });
            await page.clock.fastForward(30 * 60_000);
            expect(await gateway.getRequests("chat.send")).toHaveLength(2);
            return;
          }
          await picker.click();
        } else {
          await onLimitedProvider();
          await picker.click();
          await select(sibling);
          await onLimitedProvider();
          await picker.click();
        }
        const sameProvider = finish === "same provider";
        await select(sameProvider ? sibling : alternate);
        expect(await cancel.count()).toBe(0);
        if (knownReset && !sameProvider) {
          await proceed.waitFor();
        }
        if (finish !== "expire" && process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
          await failure.locator(".chat-run-failure__description").waitFor();
          const prefix = !knownReset
            ? "no-reset-"
            : sameProvider
              ? "same-provider-"
              : "confirmed-route-";
          for (const width of [1280, 320]) {
            const frame = await takeControlUiScreenshotFrame(page, failure, [failure], {
              viewport: { width, height: 900 },
              animations: "disabled",
            });
            await writeFile(path.join(suite.artifactDir, prefix + width + ".png"), frame.png);
          }
          await page.setViewportSize({ width: 1280, height: 900 });
        }
        const assertContinuation = async () => {
          expect(await gateway.waitForRequest("chat.send", { after: 1 })).toMatchObject({
            params: {
              idempotencyKey: "retry:" + runId,
              message:
                "Continue from where you stopped. Check which actions already completed before retrying anything.",
            },
          });
          await failure.waitFor({ state: "detached" });
          await paragraph(page, partial).waitFor();
          expect(await gateway.getRequests("chat.send")).toHaveLength(2);
        };
        if (sameProvider) {
          expect(await proceed.count()).toBe(0);
          await scheduled();
          expect(await gateway.getRequests("chat.send")).toHaveLength(1);
          await offer.click();
          await cancel.waitFor();
          await page.clock.fastForward(20 * 60_000);
          expect(await gateway.getRequests("chat.send")).toHaveLength(1);
          await gateway.deferNext("chat.send");
          await page.clock.fastForward(10 * 60_000 + 1_000);
          await assertContinuation();
          return;
        }
        await expect
          .poll(() => actions.allTextContents())
          .toEqual(["Choose another model", "Continue"]);
        expect(await proceed.evaluate((button) => button.classList.contains("primary"))).toBe(true);
        await picker.click();
        await select(limited);
        await onLimitedProvider();
        await picker.click();
        await select(alternate);
        await proceed.waitFor();
        let send = proceed;
        if (finish === "expire") {
          await page.clock.fastForward(30 * 60_000 + 1_000);
          send = failure.getByRole("button", { name: "Try again", exact: true });
          await send.waitFor();
          expect(await actions.allTextContents()).toEqual(["Choose another model", "Try again"]);
        }
        expect(await gateway.getRequests("chat.send")).toHaveLength(1);
        await gateway.deferNext("chat.send");
        await send.click();
        await assertContinuation();
        if (finish === "continue") {
          await gateway.resolveDeferred("chat.send", {
            runId: "retry:" + runId,
            status: "started",
          });
          await page.clock.fastForward(30 * 60_000 + 1_000);
          expect(await gateway.getRequests("chat.send")).toHaveLength(2);
        } else if (!knownReset) {
          await gateway.resolveDeferred("chat.send", {
            __mockError: {
              code: "INVALID_REQUEST",
              message: "Synthetic pre-admission rejection",
            },
          });
          const outgoing = page.locator('.chat-send-status[data-send-state="failed"]');
          await outgoing.getByText("Not sent", { exact: true }).waitFor();
          expect(await failure.count()).toBe(0);
          await outgoing.getByRole("button", { name: "Discard", exact: true }).click();
          await outgoing.waitFor({ state: "detached" });
          expect(await failure.count()).toBe(0);
          expect(await gateway.getRequests("chat.send")).toHaveLength(2);
          await gateway.setMethodResponse("chat.history", { messages: historyMessages });
          await page.reload();
          await paragraph(page, partial).waitFor();
          expect(await failure.count()).toBe(0);
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        }
      });
    },
  );

  it("keeps the described card while waiting and retires it when the timer sends", async () => {
    await suite.withPage({}, async ({ page }) => {
      await page.clock.install();
      const gateway = await installMockGateway(page, {
        sessionKey,
        agentModel: "fixture/example",
        models: [{ id: "example", name: "Example", provider: "fixture", available: true }],
      });
      const { runId } = await openRun(page, gateway);
      const now = await page.evaluate(() => Date.now());
      const resetAt = now + 120_000;
      const historyMessages = [
        message("user", prompt, now - 2, ["input", 1, runId]),
        message("assistant", partial, now - 1, ["partial", 2, runId]),
        message("custom", summary, now, ["failure", 3, runId], {
          customType: "run-failed-before-reply",
          openclawRunError: {
            runId,
            summary,
            cause: { provider: "fixture", failoverReason: "rate_limit", rateLimitResetAt: resetAt },
          },
        }),
      ];
      const failed = {
        key: sessionKey,
        kind: "direct",
        updatedAt: now,
        status: "failed",
        lastRunId: runId,
      };
      await gateway.setSessionsListResponse({ sessions: [failed] });
      await gateway.setHistoryMessages(historyMessages);
      await chat(gateway, runId, "error", { errorMessage: summary });
      const row = page.locator(".chat-run-failure-row");
      const card = row.locator(".chat-run-failure--card");
      const description = card.locator(".chat-run-failure__description");
      const offer = card.getByRole("button", { name: /^Try again at / });
      const cancel = card.getByRole("button", { name: "Cancel", exact: true });
      const draft = page.locator(".agent-chat__input textarea");
      const expectOffer = async () => {
        await offer.waitFor();
        expect(await card.locator(".chat-run-failure__action").allTextContents()).toEqual([
          "Choose another model",
          expect.stringMatching(/^Try again at /),
        ]);
        expect(await offer.evaluate((button) => button.classList.contains("primary"))).toBe(true);
      };
      await description.waitFor();
      await expect
        .poll(() => card.locator(".chat-run-failure__action").allTextContents())
        .toEqual(["Choose another model", "Cancel"]);
      if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
        await page.setViewportSize({ width: 1280, height: 900 });
        await card.screenshot({
          path: path.join(suite.artifactDir, "reset.png"),
          animations: "disabled",
        });
      }
      await card.getByText(/^Trying again at /).waitFor();
      await description.waitFor();
      await cancel.click();
      await expectOffer();
      await offer.click();
      await cancel.waitFor();
      await draft.fill("Keep this text as a draft.");
      await expectOffer();
      expect(await cancel.count()).toBe(0);
      await description.waitFor();
      expect(await gateway.getRequests("chat.send")).toHaveLength(1);
      await offer.click();
      await cancel.waitFor();
      await page.clock.fastForward(70_000);
      await page.clock.runFor(1_050);
      await card.getByText(/^Retrying in /).waitFor();
      await description.waitFor();
      await gateway.deferNext("chat.send");
      await page.clock.fastForward(53_000);
      await expect.poll(async () => (await gateway.getRequests("chat.send")).length).toBe(2);
      const [, sent] = await gateway.getRequests("chat.send");
      expect(sent).toMatchObject({
        params: {
          idempotencyKey: "retry:" + runId,
          message:
            "Continue from where you stopped. Check which actions already completed before retrying anything.",
        },
      });
      await row.waitFor({ state: "detached" });
      await paragraph(page, partial).waitFor();
      expect(await draft.inputValue()).toBe("Keep this text as a draft.");
      await gateway.resolveDeferred("chat.send", {
        __mockError: { code: "INVALID_REQUEST", message: "Synthetic scheduled send was rejected" },
      });
      const rejected = page.locator('.chat-send-status[data-send-state="failed"]');
      await rejected.getByText("Not sent", { exact: true }).waitFor();
      await row.waitFor({ state: "detached" });
      await rejected.getByRole("button", { name: "Discard", exact: true }).click();
      await rejected.waitFor({ state: "hidden" });
      await gateway.setMethodResponse("chat.history", {
        messages: historyMessages,
        sessionInfo: failed,
      });
      await page.reload();
      await paragraph(page, partial).waitFor();
      await row.waitFor({ state: "detached" });
      await page.clock.fastForward(121_000);
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    });
  });

  it("preserves restart partials and the ordinary resume input through reload", async () => {
    await suite.withPage({ viewport: { width: 1160, height: 850 } }, async ({ page }) => {
      const { gateway, runId } = await openRun(page);
      const successorRunId = "restart-recovery-successor";
      const now = Date.now();
      const historyMessages = [
        message("user", prompt, now - 3, ["restart-input", 1, runId]),
        message("assistant", textContent(partial), now - 2, ["restart-partial", 2, runId], {
          stopReason: "aborted",
        }),
        message(
          "user",
          "[System] " + resumeText,
          now - 1,
          ["restart-recovery-input", 3, successorRunId],
          { provenance: { kind: "internal_system", sourceTool: "system-event" } },
        ),
        message("assistant", textContent("The review is complete."), now, [
          "restart-final",
          4,
          successorRunId,
        ]),
      ];
      const thread = page.locator(".chat-thread");
      const partialOutput = thread.getByRole("paragraph").filter({ hasText: partial });
      await chat(gateway, runId, "delta", {
        seq: 1,
        message: { role: "assistant", content: textContent(partial) },
      });
      await partialOutput.waitFor();
      await gateway.setHistoryMessages(historyMessages.slice(0, 2));
      await receipt(gateway, runId, historyMessages[1], "restart-partial", 2);
      await chat(gateway, runId, "aborted", {
        stopReason: "restart",
        seq: 2,
        message: historyMessages[1],
      });
      await page.getByRole("button", { name: "Stop", exact: true }).waitFor({ state: "hidden" });
      expect(await partialOutput.count()).toBe(1);
      expect(await page.locator(".chat-run-failure, .chat-error").count()).toBe(0);

      await gateway.setHistoryMessages(historyMessages.slice(0, 3));
      await receipt(gateway, successorRunId, historyMessages[2], "restart-recovery-input", 3);
      const notice = thread.locator(".chat-notice", { hasText: resumeText });
      await notice.waitFor();
      expect(await notice.locator(".chat-notice__body").count()).toBe(1);
      expect(await notice.getAttribute("role")).toBeNull();
      expect(await notice.locator("button").count()).toBe(0);
      await chat(gateway, successorRunId, "delta", {
        seq: 1,
        message: historyMessages[3],
      });
      await gateway.setHistoryMessages(historyMessages);
      await chat(gateway, successorRunId, "final", {
        seq: 2,
        message: historyMessages[3],
      });
      const answer = thread.getByRole("paragraph").filter({ hasText: "The review is complete." });
      await answer.waitFor();
      expect(await partialOutput.count()).toBe(1);
      expect(await notice.count()).toBe(1);
      expect(await page.locator(".chat-run-failure, .chat-error").count()).toBe(0);
      expect(await gateway.getRequests("chat.send")).toHaveLength(1);

      await gateway.setMethodResponse("chat.history", { messages: historyMessages });
      await page.reload();
      await answer.waitFor();
      await notice.waitFor();
      expect(await partialOutput.count()).toBe(1);
      expect(await notice.locator(".chat-notice__body").count()).toBe(1);
      expect(await page.locator(".chat-run-failure, .chat-error").count()).toBe(0);
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    });
  });

  it("keeps recovery in the claw row and retires it when the run resumes", async () => {
    await suite.withPage({ viewport: { width: 1160, height: 850 } }, async ({ page }) => {
      await page.clock.install();
      const { gateway, runId } = await openRun(page);
      await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
      await pauseVirtualClock(page);
      const now = await page.evaluate(() => Date.now());
      await gateway.emitGatewayEvent("agent", {
        runId,
        sessionKey,
        stream: "run_status",
        seq: 10,
        ts: now,
        data: {
          phase: "retrying",
          message: "Rate limited. Retrying in 8 seconds (attempt 2/8).",
          retryAt: now + 8_000,
        },
      });
      const status = page.locator(".chat-working-indicator__status");
      await expect
        .poll(async () => {
          await page.clock.runFor(32);
          return status.textContent();
        })
        .toContain("Retrying in 8s");
      expect(await page.locator(".chat-run-failure, .chat-error").count()).toBe(0);
      expect(await status.locator(".chat-working-indicator__elapsed").count()).toBe(1);
      await page.clock.runFor(8_000);
      await expect.poll(() => status.textContent()).toContain("Retrying");
      await gateway.emitGatewayEvent("agent", {
        runId,
        sessionKey,
        stream: "lifecycle",
        seq: 11,
        ts: now + 8_000,
        data: {
          phase: "fallback_step",
          fallbackStepFromModel: "example/primary",
          fallbackStepToModel: "example/fallback",
          fallbackStepFinalOutcome: "next_fallback",
        },
      });
      await page.clock.runFor(32);
      await expect.poll(() => status.textContent()).toContain("Trying fallback model");
      const live = page.locator(".chat-pane-cache__pane--active .chat-transcript-announcement");
      const input = page.locator(".agent-chat__input textarea");
      const initial = await input.boundingBox();
      const announcements = await live.evaluateHandle((region) => {
        const updates: string[] = [];
        const observer = new MutationObserver(() => {
          if (region.textContent) {
            updates.push(region.textContent);
          }
        });
        observer.observe(region, { childList: true, characterData: true, subtree: true });
        return () => updates;
      });
      const label = "Trying fallback model: example/fallback";
      for (let seq = 12; seq < 18; seq++) {
        await gateway.emitGatewayEvent("agent", {
          runId,
          sessionKey,
          stream: "lifecycle",
          seq,
          ts: now + 8_000 + seq,
          data: {
            phase: "fallback",
            selectedProvider: "example",
            selectedModel: "primary",
            activeProvider: "example",
            activeModel: "fallback",
          },
        });
        await page.clock.runFor(64);
        expect(await status.textContent()).toContain(label);
        expect(await announcements.evaluate((read) => read())).toEqual([label]);
        expect(await input.boundingBox()).toEqual(initial);
      }
      await page.clock.runFor(15_000);
      expect(await status.textContent()).toContain(label);
      expect(await input.boundingBox()).toEqual(initial);
      await input.press("ControlOrMeta+f");
      const search = page.getByRole("textbox", { name: "Search loaded messages" });
      await search.waitFor();
      await search.press("Escape");
      await page.clock.runFor(128);
      expect(await search.count()).toBe(0);
      expect(await status.textContent()).toContain(label);
      expect(await announcements.evaluate((read) => read())).toEqual([label]);
      for (const [seq, phase, reason, wait] of [
        [18, "waiting_for_model", "slot", "Waiting for a free model slot"],
        [19, "waiting_for_model", "response", "Waiting for the local model to respond"],
        [20, "starting_model", undefined, "Waiting for a response"],
      ] as const) {
        await gateway.emitGatewayEvent("agent", {
          runId,
          sessionKey,
          stream: "run_status",
          seq,
          ts: now + 23_000 + seq,
          data: { phase, reason },
        });
        await page.clock.runFor(64);
        expect(await status.textContent()).toContain(`${wait}: example/fallback`);
        expect(await announcements.evaluate((read) => read())).toEqual([label]);
      }
      const saved = message(
        "assistant",
        "Trying a fallback model.",
        now + 24_000,
        ["switch-1", 2, runId],
        {
          openclawDeliveryMirror: {
            kind: "model-fallback",
            fromModel: "example/primary",
            toModel: "example/fallback",
            runId,
          },
        },
      );
      const history = [message("user", prompt, now, ["input", 1, runId]), saved];
      await gateway.setHistoryMessages(history);
      await receipt(gateway, runId, saved, "switch-1", 2);
      const divider = page.getByRole("separator", {
        name: "Model fallback: example/primary → example/fallback",
        exact: true,
      });
      await expect
        .poll(async () => {
          await page.clock.runFor(64);
          return divider.count();
        })
        .toBe(1);
      expect(await status.textContent()).toContain("Waiting for a response");
      expect((await status.allTextContents()).join(" ")).not.toContain("example/fallback");
      expect(await announcements.evaluate((read) => read())).toEqual([label]);
      expect(await input.boundingBox()).toEqual(initial);
      expect(await page.locator(".compaction-indicator--fallback").count()).toBe(0);
      await gateway.emitGatewayEvent("agent", {
        runId,
        sessionKey,
        stream: "assistant",
        seq: 21,
        ts: now + 24_001,
        data: { text: "Continuing the review." },
      });
      await page.clock.runFor(32);
      await expect.poll(() => status.count()).toBe(0);
      await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
      const answer = message("assistant", "The review is complete.", now + 24_002, [
        "answer",
        3,
        runId,
      ]);
      await gateway.setHistoryMessages([...history, answer]);
      await chat(gateway, runId, "final", { seq: 22, message: answer });
      await expect
        .poll(async () => {
          await page.clock.runFor(64);
          return paragraph(page, "The review is complete.").isVisible();
        })
        .toBe(true);
      expect(await page.locator(".chat-run-failure, .chat-error").count()).toBe(0);
    });
  });

  it.each([
    { reason: "server_error", recovery: "retry", action: "Try again" },
    { reason: "model_not_found", recovery: "choose_model", action: "Choose another model" },
  ])(
    "keeps a plugin rewrite and only the eligible $action live and after reload",
    async ({ reason, recovery, action }) => {
      await suite.withPage(
        { locale: "en-US", viewport: { width: 1280, height: 900 } },
        async ({ page }) => {
          const { gateway, runId } = await openRun(page);
          await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
          const updatedAt = Date.now();
          const sessionId = "plugin-rewrite-fixture";
          const title = "Please try this request again later.";
          const cause = { provider: "openai", failoverReason: reason };
          const messages = [
            message("user", prompt, updatedAt - 2, ["rewrite-input", 1, runId]),
            message("assistant", textContent(partial), updatedAt - 1, [
              "rewrite-partial",
              2,
              runId,
            ]),
            message("custom", title, updatedAt, ["rewrite-failure", 3, runId], {
              customType: "run-failed-before-reply",
              openclawRunError: {
                runId,
                summary: title,
                summaryAsTitle: true,
                cause,
                presentation: { title, recoveries: [recovery] },
              },
            }),
          ];
          const failed = {
            key: sessionKey,
            kind: "direct" as const,
            updatedAt,
            endedAt: updatedAt,
            status: "failed" as const,
            hasActiveRun: false,
            activeRunIds: [],
            lastRunId: runId,
            lastRunError: title,
          };
          await gateway.setSessionsListResponse({ sessions: [failed] });
          await gateway.setHistoryMessages(messages);
          await gateway.setMethodResponse("chat.history", {
            messages,
            sessionInfo: failed,
            sessionId,
          });
          await chat(gateway, runId, "error", { errorMessage: title, errorDetail: cause });
          const row = page.locator(".chat-run-failure-row");
          const actions = row.locator(".chat-run-failure__action");
          const actionButton = row.getByRole("button", { name: action, exact: true });
          await row.getByText(title, { exact: true }).waitFor();
          await actionButton.waitFor();
          expect(await actions.allTextContents()).toEqual([action]);
          expect(await gateway.getRequests("chat.send")).toHaveLength(1);
          await page.reload();
          await row.getByText(title, { exact: true }).waitFor();
          await paragraph(page, partial).waitFor();
          await actionButton.waitFor();
          if (reason === "server_error" && process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
            for (const width of [1280, 320]) {
              const frame = await takeControlUiScreenshotFrame(page, row, [row], {
                viewport: { width, height: 900 },
                animations: "disabled",
              });
              await writeFile(
                path.join(suite.artifactDir, "plugin-rewrite-" + width + ".png"),
                frame.png,
              );
            }
            await page.setViewportSize({ width: 1280, height: 900 });
          }
          expect(await actions.allTextContents()).toEqual([action]);
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
          expect(await row.locator(".chat-run-failure__description").textContent()).toBe(
            "An unexpected error stopped the reply before it was complete.",
          );
          if (reason !== "server_error") {
            return;
          }
          await gateway.deferNext("chat.send");
          await actionButton.click();
          expect(await gateway.waitForRequest("chat.send")).toMatchObject({
            params: { idempotencyKey: "retry:" + runId },
          });
          await row.waitFor({ state: "detached" });
          await gateway.resolveDeferred("chat.send", {
            __mockError: { code: "INVALID_REQUEST", message: "Synthetic rejection" },
          });
          await page.locator('.chat-send-status[data-send-state="failed"]').waitFor();
          expect(await gateway.getRequests("chat.send")).toHaveLength(1);
          await page.reload();
          await paragraph(page, partial).waitFor();
          expect(await row.count()).toBe(0);
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        },
      );
    },
  );

  it.each([
    { source: "composer", disposition: "retry" },
    { source: "recovery", disposition: "retry" },
    { source: "composer", disposition: "discard" },
  ] as const)(
    "retires the failure at the $source send, before Gateway acceptance, then $disposition",
    async ({ source, disposition }) => {
      await suite.withPage({ viewport: { width: 1160, height: 850 } }, async ({ page }) => {
        const now = Date.now();
        if (disposition === "discard") {
          await page.addInitScript(() => {
            Object.defineProperty(performance, "timeOrigin", {
              value: performance.timeOrigin + 5 * 60_000,
            });
          });
        }
        const { gateway, runId } = await openRun(page);
        const { sessionId } = await gateway.getSessionRow(sessionKey);
        assert(typeof sessionId === "string");
        await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
        const historyMessages = [
          message("user", prompt, now - 3, ["input", 1, runId]),
          message("assistant", partial, now - 2, ["partial", 2, runId]),
          message("custom", summary, now - 1, ["failure", 3, runId], {
            customType: "run-failed-before-reply",
            openclawRunError: { runId, summary },
          }),
        ];
        await gateway.setHistoryMessages(historyMessages.slice(0, 2));
        await receipt(gateway, runId, historyMessages[1], "partial", 2);
        await paragraph(page, partial).waitFor();
        expect(await page.locator(".chat-run-failure").count()).toBe(0);
        const failed = {
          key: sessionKey,
          sessionId,
          kind: "direct",
          updatedAt: now,
          endedAt: now,
          status: "failed",
          hasActiveRun: false,
          activeRunIds: [],
          lastRunId: runId,
          lastRunError: summary,
        };
        await gateway.setSessionsListResponse({ sessions: [failed] });
        // Failure receipts commit before chat.error; custom reports do not emit session.message.
        await gateway.setHistoryMessages(historyMessages);
        await chat(gateway, runId, "error", { errorMessage: summary });
        const notice = page.locator(".chat-run-failure");
        await notice.waitFor();
        expect(await page.locator(".chat-error").count()).toBe(0);
        expect(await notice.textContent()).not.toContain("⚠");
        await paragraph(page, partial).waitFor();
        const title = notice.getByText("Couldn’t finish this reply", { exact: true });
        await title.waitFor();
        expect(await notice.textContent()).not.toContain(summary.replace("⚠️ ", ""));
        expect(
          await notice.locator("details, [popover], [aria-controls], [tabindex]").count(),
        ).toBe(0);
        const retryButton = notice.getByRole("button", { name: "Try again", exact: true });
        expect(await retryButton.evaluate((node) => node.matches(".btn.primary"))).toBe(true);
        expect(await notice.getByRole("button").count()).toBe(1);
        await page.setViewportSize({ width: 393, height: 852 });
        await expect
          .poll(() => notice.evaluate((node) => node.scrollWidth <= node.clientWidth))
          .toBe(true);
        await page.setViewportSize({ width: 1160, height: 850 });
        // Persist the mock Gateway response, not just its current document state.
        await gateway.setMethodResponse("chat.history", {
          messages: historyMessages,
          sessionId,
          sessionInfo: failed,
        });
        await page.reload();
        await notice.waitFor();
        expect(await page.locator(".chat-error").count()).toBe(0);
        await openChatModelPicker(page);
        await expect
          .poll(() => page.locator(".chat-controls__model-picker").getAttribute("open"))
          .not.toBeNull();
        const modelSearch = page.locator("[data-chat-model-search]");
        await expect
          .poll(() => modelSearch.evaluate((node) => node === document.activeElement))
          .toBe(true);
        await page.keyboard.press("Escape");
        const draft = page.locator(".agent-chat__input textarea");
        const retryAction = notice.getByRole("button", { name: "Try again", exact: true });
        const description = notice.locator(".chat-run-failure__description");
        const failureRow = page.locator(".chat-run-failure-row");
        const failureSlot = await notice.evaluate((node) =>
          node.closest(".chat-virtual-row")?.getAttribute("data-virtual-row-key"),
        );
        assert(failureSlot);
        const oldSlot = page.locator(`[data-virtual-row-key=${JSON.stringify(failureSlot)}]`);
        const assertDismissed = async () => {
          await paragraph(page, partial).waitFor();
          await failureRow.waitFor({ state: "detached" });
          expect(await notice.count()).toBe(0);
          await expect
            .poll(() =>
              oldSlot.evaluateAll((rows) =>
                rows.every((row) => row.getBoundingClientRect().height === 0),
              ),
            )
            .toBe(true);
          expect(
            await page
              .getByRole("status")
              .filter({ hasText: "Couldn’t finish this reply" })
              .count(),
          ).toBe(0);
        };
        const draftText = "A new request for this chat";
        await draft.fill(draftText);
        await retryAction.waitFor();
        await description
          .getByText("An unexpected error stopped the reply before it was complete.")
          .waitFor();
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        await gateway.emitGatewayEvent("chat", {
          sessionKey: "agent:main:other-conversation",
          runId: "other-run",
          state: "status",
          phase: "waiting_for_model",
          seq: 1,
        });
        await retryAction.waitFor();
        await gateway.deferNext("chat.send");
        if (source === "recovery") {
          await retryAction.focus();
          await retryAction.press("Enter");
        } else {
          await page.getByRole("button", { name: "Send message" }).click();
        }
        const sent = await gateway.waitForRequest("chat.send");
        const nextText =
          source === "composer"
            ? draftText
            : "Continue from where you stopped. Check which actions already completed before retrying anything.";
        expect(sent.params).toMatchObject({ message: nextText });
        if (source === "recovery") {
          expect(await draft.inputValue()).toBe(draftText);
          await expect
            .poll(() => draft.evaluate((node) => node === document.activeElement))
            .toBe(true);
        }
        await paragraph(page, nextText).waitFor();
        await assertDismissed();
        await gateway.resolveDeferred("chat.send", {
          __mockError: { code: "INVALID_REQUEST", message: "Synthetic next send was rejected" },
        });
        const rejected = page.locator('.chat-send-status[data-send-state="failed"]');
        await rejected.getByText("Not sent", { exact: true }).waitFor();
        await assertDismissed();
        await page.reload();
        await rejected.getByText("Not sent", { exact: true }).waitFor();
        await assertDismissed();
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        if (disposition === "discard") {
          await rejected.getByRole("button", { name: "Discard", exact: true }).click();
          await rejected.waitFor({ state: "hidden" });
          await assertDismissed();
          await gateway.setOnline(false);
          await page.waitForFunction(
            () => window.openclawControlUi?.snapshot().gatewayPhase === "reconnecting",
          );
          await paragraph(page, partial).waitFor();
          await page.screenshot({
            path: suite.artifactDir + "/discarded-while-offline.png",
            animations: "disabled",
          });
          expect(await failureRow.count()).toBe(0);
          await assertDismissed();
          await gateway.setOnline(true);
          await page.waitForFunction(
            () => window.openclawControlUi?.snapshot().gatewayPhase === "connected",
          );
          await assertDismissed();
          await page.reload();
          await assertDismissed();
          expect(await paragraph(page, nextText).count()).toBe(0);
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);

          const laterText = "A later request accepted by the Gateway";
          await draft.fill(laterText);
          await page.getByRole("button", { name: "Send message" }).click();
          const later = await gateway.waitForRequest("chat.send", {
            match: { message: laterText },
          });
          assert(isRecord(later.params) && typeof later.params.idempotencyKey === "string");
          const laterRunId = later.params.idempotencyKey;
          await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
          const laterFailedAt = now + 60_000;
          const browserSendTime = await page.evaluate(
            () => performance.timeOrigin + performance.now(),
          );
          expect(browserSendTime).toBeGreaterThan(laterFailedAt);
          const laterFailed = {
            key: sessionKey,
            sessionId,
            kind: "direct",
            updatedAt: laterFailedAt,
            endedAt: laterFailedAt,
            status: "failed",
            lastRunId: laterRunId,
          };
          const laterHistory = [
            ...historyMessages,
            message("user", laterText, laterFailedAt - 1, ["later-input", 4, laterRunId], {
              __openclaw: { id: "later-input", seq: 4, idempotencyKey: laterRunId },
            }),
            message("custom", summary, laterFailedAt, ["later-failure", 5, laterRunId], {
              customType: "run-failed-before-reply",
              openclawRunError: { runId: laterRunId, summary },
            }),
          ];
          await gateway.setSessionsListResponse({ sessions: [laterFailed] });
          await gateway.setMethodResponse("chat.history", {
            messages: laterHistory,
            sessionId,
            sessionInfo: laterFailed,
          });
          await chat(gateway, laterRunId, "error", { errorMessage: summary });
          await page.reload();
          await paragraph(page, laterText).waitFor();
          await paragraph(page, partial).waitFor();
          await retryAction.waitFor();
          expect(await failureRow.count()).toBe(1);
          expect(await oldSlot.locator(".chat-run-failure-row").count()).toBe(0);
          return;
        }
        await gateway.deferNext("chat.send");
        await rejected.getByRole("button", { name: "Retry queued message", exact: true }).click();
        const retry = await gateway.waitForRequest("chat.send");
        expect(retry.params).toMatchObject({ message: nextText });
        assert(isRecord(retry.params) && typeof retry.params.idempotencyKey === "string");
        const nextRunId = retry.params.idempotencyKey;
        await gateway.resolveDeferred("chat.send", { runId: nextRunId, status: "started" });
        await assertDismissed();
        expect(await paragraph(page, "The next answer is complete.").count()).toBe(0);
        const settled = {
          key: sessionKey,
          sessionId,
          kind: "direct",
          updatedAt: now + 1,
          endedAt: now + 1,
          status: "done",
          hasActiveRun: false,
          activeRunIds: [],
          lastRunId: nextRunId,
        };
        await gateway.setSessionsListResponse({ sessions: [settled] });
        await gateway.setMethodResponse("chat.history", {
          sessionId,
          messages: [
            ...historyMessages,
            message("user", nextText, now + 1, ["new-input", 4, nextRunId]),
            message("assistant", "The next answer is complete.", now + 2, [
              "new-reply",
              5,
              nextRunId,
            ]),
          ],
          sessionInfo: settled,
        });
        await page.reload();
        await paragraph(page, "The next answer is complete.").waitFor();
        await assertDismissed();
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
      });
    },
  );
});
