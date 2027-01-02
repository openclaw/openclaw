import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import {
  waitForControlUiGatewayReady,
  waitForControlUiGatewayReconnecting,
} from "../test-helpers/control-ui-e2e-readiness.ts";
import { installMockGateway, type MockGatewayControls } from "../test-helpers/control-ui-e2e.ts";
import {
  expectDefined,
  expectRequestCountStable,
  requireRecord,
  requireString,
  waitForChatScrollIdle,
} from "./chat-flow.test-support.ts";
import { readOutboxQueue } from "./chat-outbox-payloads.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI chat send pending handoff",
});

type FrameSample = {
  t: number;
  present: boolean;
  rowKeys: string[];
  imageCount: number;
  loadedImageCount: number;
  bubbleVisible: boolean;
};

type SamplerWindow = Window & {
  openclawSendFrameSamples?: FrameSample[];
  openclawSendFrameSamplerStop?: () => void;
};

const PROBE_TEXT = "Flicker probe message 4242";
const IMAGE_PROBE_TEXT = "Image flicker probe message 4242";
const ONE_PIXEL_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/woAAn8B9FD5fHAAAAAASUVORK5CYII=";
const ONE_PIXEL_PNG_DATA_URL = `data:image/png;base64,${ONE_PIXEL_PNG_B64}`;
const USER_ECHO_ENTRY_ID = "pending-handoff-user-echo";

async function startFrameSampler(page: Page, probeText = PROBE_TEXT): Promise<void> {
  await page.evaluate((text) => {
    const win = window as SamplerWindow;
    const frames: FrameSample[] = [];
    win.openclawSendFrameSamples = frames;
    let running = true;
    win.openclawSendFrameSamplerStop = () => {
      running = false;
    };
    const sample = () => {
      if (!running) {
        return;
      }
      const rows = [...document.querySelectorAll<HTMLElement>("[data-virtual-row-key]")].filter(
        (row) => (row.textContent ?? "").includes(text),
      );
      const images = rows.flatMap((row) => [
        ...row.querySelectorAll<HTMLImageElement>(".chat-message-image"),
      ]);
      const bubble = rows[0]?.querySelector<HTMLElement>(".chat-bubble");
      const bounds = bubble?.getBoundingClientRect();
      const clip = bubble?.closest(".chat-thread-content")?.getBoundingClientRect();
      frames.push({
        t: performance.now(),
        present: rows.length > 0,
        rowKeys: rows.map((row) => row.dataset.virtualRowKey ?? ""),
        imageCount: images.length,
        loadedImageCount: images.filter(
          (image) => image.complete && image.naturalWidth > 0 && image.naturalHeight > 0,
        ).length,
        bubbleVisible: Boolean(
          bounds &&
          clip &&
          bounds.height > 0 &&
          bounds.top >= clip.top &&
          bounds.bottom <= clip.bottom &&
          bubble?.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
        ),
      });
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  }, probeText);
}

function readFrames(page: Page) {
  return page.evaluate(() => (window as SamplerWindow).openclawSendFrameSamples ?? []);
}

async function stopFrameSampler(page: Page): Promise<FrameSample[]> {
  return page.evaluate(() => {
    const win = window as SamplerWindow;
    win.openclawSendFrameSamplerStop?.();
    return win.openclawSendFrameSamples ?? [];
  });
}

function analyzeFrameContinuity(
  frames: FrameSample[],
  isHealthy: (frame: FrameSample) => boolean = (frame) => frame.present,
): string[] {
  const firstHealthy = frames.findIndex(isHealthy);
  expect(firstHealthy).toBeGreaterThanOrEqual(0);
  const continuityFrames = frames.slice(firstHealthy);
  expect(continuityFrames.filter((frame) => !isHealthy(frame))).toEqual([]);
  return continuityFrames.flatMap((frame) => frame.rowKeys);
}

function historyMessage<T extends { seq: number }>(
  role: "user" | "assistant",
  text: string,
  metadata: T,
  timestamp = Date.now(),
) {
  return { role, content: [{ type: "text", text }], timestamp, __openclaw: metadata };
}

const BASE_HISTORY = [historyMessage("assistant", "Ready.", { seq: 1 }, Date.now() - 5_000)];

async function emitSessionMessage(
  gateway: MockGatewayControls,
  message: Record<string, unknown>,
  messageId: string,
  messageSeq: number,
  activeRunIds: string[] = [],
  extra: Record<string, unknown> = {},
) {
  const hasActiveRun = activeRunIds.length > 0;
  await gateway.emitGatewayEvent("session.message", {
    sessionKey: "main",
    message,
    messageId,
    messageSeq,
    activeRunIds,
    hasActiveRun,
    session: {
      key: "main",
      kind: "direct",
      status: hasActiveRun ? "running" : "done",
      hasActiveRun,
      activeRunIds,
      updatedAt: Date.now(),
    },
    ...extra,
  });
}

type ChatSendParams = {
  attachments?: Array<{ content?: string; mimeType?: string }>;
  idempotencyKey?: string;
};

async function openChatAndSubmitProbe(
  page: Page,
  gateway: MockGatewayControls,
  opts: { attachImage?: boolean; deferSend?: boolean; probeText?: string } = {},
): Promise<{ runId: string; sendParams: ChatSendParams }> {
  const probeText = opts.probeText ?? PROBE_TEXT;
  await page.goto(`${suite.server?.baseUrl ?? ""}chat`);
  await page
    .locator(".chat-thread")
    .getByText("Ready.", { exact: true })
    .waitFor({ timeout: 10_000 });
  await gateway.waitForRequest("sessions.list");
  if (opts.attachImage) {
    await page.locator(".agent-chat__file-input").setInputFiles({
      name: "pixel.png",
      mimeType: "image/png",
      buffer: Buffer.from(ONE_PIXEL_PNG_B64, "base64"),
    });
    await page.locator(".chat-attachment-thumb").waitFor({ state: "visible" });
  }
  if (opts.deferSend) {
    await gateway.deferNext("chat.send");
  }
  await startFrameSampler(page, probeText);
  await page.locator(".agent-chat__input textarea").fill(probeText);
  await page.locator(".agent-chat__input textarea").press("Enter");
  const send = await gateway.waitForRequest("chat.send");
  const sendParams = send.params as ChatSendParams;
  const runId = sendParams.idempotencyKey ?? "";
  expect(runId).toBeTruthy();
  await page
    .locator("[data-virtual-row-key]")
    .getByText(probeText, { exact: true })
    .waitFor({ timeout: 10_000 });
  return { runId, sendParams };
}

async function finishRunAndSettle(
  page: Page,
  gateway: MockGatewayControls,
  runId: string,
  userEcho: { __openclaw: { id: string } },
  options?: { releaseHeldHistory: true },
): Promise<FrameSample[]> {
  const finalMessageId = "pending-handoff-final-1";
  const finalMessage = historyMessage(
    "assistant",
    "Run complete.",
    { id: finalMessageId, seq: 3 },
    Date.now() + 1,
  );
  await gateway.setHistoryMessages([...BASE_HISTORY, userEcho, finalMessage]);
  const historyRequestsBeforeTerminal = (await gateway.getRequests("chat.history")).length;
  await gateway.emitGatewayEvent("chat", {
    message: finalMessage,
    runId,
    sessionKey: "main",
    state: "final",
  });
  if (options?.releaseHeldHistory) {
    await gateway.waitForRequest("chat.history");
    await gateway.resolveDeferred("chat.history");
  }
  await page
    .locator(".chat-bubble")
    .getByText("Run complete.", { exact: true })
    .waitFor({ timeout: 10_000 });
  await emitSessionMessage(gateway, finalMessage, finalMessageId, 3, [], {
    clientRunId: runId,
  });
  await expect
    .poll(async () => (await gateway.getRequests("chat.history")).length, { timeout: 10_000 })
    .toBeGreaterThan(historyRequestsBeforeTerminal);
  await expect
    .poll(
      () => page.locator(`.chat-bubble[data-entry-id="${userEcho["__openclaw"].id}"]`).count(),
      {
        timeout: 10_000,
      },
    )
    .toBe(1);
  await page.waitForTimeout(500);
  return stopFrameSampler(page);
}

function userMessage(runId: string, text = PROBE_TEXT) {
  return historyMessage("user", text, { id: USER_ECHO_ENTRY_ID, idempotencyKey: runId, seq: 2 });
}

function captureProof(page: Page) {
  return async (filename: string) => {
    if (process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR?.trim()) {
      await page.screenshot({ path: path.join(suite.artifactDir, filename) });
    }
  };
}

function isHealthyImageFrame(frame: FrameSample): boolean {
  return frame.rowKeys.length === 1 && frame.imageCount === 1 && frame.loadedImageCount === 1;
}

suite.define(() => {
  it("retires only the local user when older history arrives beside a pending assistant fallback", async () => {
    const proofDir = process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR?.trim()
      ? suite.artifactDir
      : undefined;
    const sessionId = "pending-assistant-visual-session";
    const prompt = "land PR";
    const fallback = "The PR has landed. Its final response is awaiting history.";
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        const capture = captureProof(page);
        const ready = historyMessage(
          "assistant",
          "The PR is ready to land.",
          { id: "ready-to-land", seq: 119 },
          Date.now() - 20_000,
        );
        const gateway = await installMockGateway(page, {
          agentModel: "openai/gpt-5.5",
          presenceUsers: [],
          sessions: [{ key: "main", sessionId, label: "Pending assistant recovery" }],
          historyMessages: [ready],
        });
        await page.goto(`${suite.server.baseUrl}chat`);
        await page.getByText("The PR is ready to land.", { exact: true }).waitFor();
        await gateway.deferNext("chat.send");
        await page.getByRole("textbox", { name: "Chat composer", exact: true }).fill(prompt);
        await page.getByRole("button", { name: "Send message", exact: true }).click();
        const send = await gateway.waitForRequest("chat.send");
        const runId = (send.params as { idempotencyKey: string }).idempotencyKey;
        expect(runId).toBeTruthy();
        await gateway.resolveDeferred("chat.send", { runId, status: "started", messageSeq: 120 });
        const canonicalUser = historyMessage(
          "user",
          prompt,
          { id: "canonical-land-request", seq: 120, idempotencyKey: `${runId}:user` },
          Date.now() - 10_000,
        );
        const tail = historyMessage(
          "assistant",
          "All checks passed. Finishing the landing.",
          { id: "landing-checks", seq: 200 },
          Date.now() - 1000,
        );
        const session = {
          key: "main",
          sessionId,
          hasActiveRun: false,
          activeRunIds: [],
          status: "done",
        };
        const historyPage = {
          sessionId,
          sessionInfo: session,
          totalMessages: 200,
          thinkingLevel: null,
        };
        await gateway.setMethodResponse("chat.history", {
          cases: [
            {
              match: { cursor: "older-handoff" },
              response: {
                ...historyPage,
                messages: [ready, canonicalUser],
                hasMore: false,
              },
            },
            {
              match: {},
              response: {
                ...historyPage,
                messages: [tail],
                hasMore: true,
                nextOffset: 80,
                olderCursor: "older-handoff",
                inputReceipts: [],
              },
            },
          ],
        });
        await gateway.deferNext("chat.history", { cursor: "older-handoff" });
        await gateway.emitGatewayEvent("chat", {
          sessionKey: "main",
          runId,
          state: "delta",
          message: { role: "assistant", content: [{ type: "text", text: fallback }] },
        });
        await page.locator(".chat-bubble").getByText(fallback, { exact: true }).waitFor();
        await gateway.emitGatewayEvent("chat", { sessionKey: "main", runId, state: "final" });
        const pane = page.locator('openclaw-chat-pane[aria-hidden="false"]');
        const readQualification = () =>
          pane.evaluate((element) => {
            const state = (
              element as HTMLElement & { state: { chatMessages: Array<Record<string, unknown>> } }
            ).state;
            return state.chatMessages.map((message) => ({
              role: message.role,
              content: message.content,
              metadata: message["__openclaw"],
              fallback: message.openclawStreamFallback,
            }));
          });
        await expect.poll(readQualification).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              role: "user",
              metadata: { idempotencyKey: `${runId}:user` },
            }),
            expect.objectContaining({ role: "assistant", fallback: expect.any(Object) }),
          ]),
        );
        await page
          .getByText("All checks passed. Finishing the landing.", { exact: true })
          .waitFor();
        const before = await readQualification();
        const pendingUser = before.find((message) => message.role === "user");
        const pendingAssistant = before.find(
          (message) => message.role === "assistant" && message.fallback,
        );
        expect(pendingUser?.metadata).toEqual({ idempotencyKey: `${runId}:user` });
        expect(pendingAssistant?.metadata).toBeUndefined();
        expect(before.indexOf(pendingAssistant!)).toBe(before.indexOf(pendingUser!) + 1);
        await waitForChatScrollIdle(page);
        await capture("pending-assistant-before-history.png");

        const thread = pane.locator(".chat-thread");
        await thread.hover();
        await page.mouse.wheel(0, -1_000_000);
        await gateway.waitForRequest("chat.history", { match: { cursor: "older-handoff" } });
        await gateway.resolveDeferred("chat.history");
        await waitForChatScrollIdle(page);
        if (
          (await pane.locator('.chat-bubble[data-entry-id="canonical-land-request"]').count()) === 0
        ) {
          await page.mouse.wheel(0, -1_000_000);
        }
        await pane.locator('.chat-bubble[data-entry-id="canonical-land-request"]').waitFor();
        await waitForChatScrollIdle(page);
        const after = await readQualification();
        const bubbles = pane.locator(".chat-bubble");
        const userCount = await bubbles.getByText(prompt, { exact: true }).count();
        const fallbackCount = await bubbles.getByText(fallback, { exact: true }).count();
        await capture("pending-assistant-after-history.png");
        if (proofDir) {
          const proof = {
            before,
            after,
            userCount,
            fallbackCount,
            sends: (await gateway.getRequests("chat.send")).length,
          };
          await writeFile(
            path.join(proofDir, "pending-assistant-proof.json"),
            JSON.stringify(proof, null, 2) + "\n",
          );
        }
        expect(userCount).toBe(1);
        expect(fallbackCount).toBe(1);
        expect(after.filter((message) => message.role === "user")).toHaveLength(1);
        expect(await gateway.getRequests("chat.send")).toHaveLength(1);
      },
    );
  });

  it("does not recreate a consumed prompt outside the visible history page after reconnect", async () => {
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { height: 900, width: 1280 } },
      async ({ page }) => {
        const capture = captureProof(page);
        const sessionId = "consumed-prompt-session";
        const prompt = "land PR";
        const finalText = "Landed the PR. All focused checks passed.";
        const executionRunId = "recovered-execution";
        const gateway = await installMockGateway(page, {
          agentModel: "openai/gpt-5.5",
          historyMessages: BASE_HISTORY,
          sessions: [{ key: "main", sessionId, label: "Synthetic PR landing" }],
          heldRequests: [{ method: "chat.history", match: { cursor: "older-handoff" } }],
        });
        const { runId } = await openChatAndSubmitProbe(page, gateway, {
          deferSend: true,
          probeText: prompt,
        });
        await stopFrameSampler(page);
        await gateway.setOnline(false);
        await page
          .locator('.chat-send-status[data-send-state="waiting-reconnect"]')
          .getByText("Waiting for reconnect", { exact: true })
          .waitFor();

        const timestamp = Date.now() - 60_000;
        const userEcho = historyMessage(
          "user",
          prompt,
          {
            id: USER_ECHO_ENTRY_ID,
            idempotencyKey: `${runId}:user`,
            runId: executionRunId,
            seq: 489,
          },
          timestamp,
        );
        const checks = Array.from({ length: 57 }, (_, index) => {
          const seq = 490 + index * 2;
          const toolCallId = `synthetic-check-${index}`;
          return [
            {
              role: "assistant",
              content: [
                {
                  type: "toolCall",
                  id: toolCallId,
                  name: "exec",
                  arguments: { command: "pnpm check" },
                },
              ],
            },
            {
              role: "toolResult",
              toolCallId,
              toolName: "exec",
              content: [{ type: "text", text: "Focused check passed." }],
            },
          ].map((message, offset) =>
            Object.assign(message, {
              timestamp: timestamp + seq + offset,
              __openclaw: { id: `entry-${seq + offset}`, seq: seq + offset, runId: executionRunId },
            }),
          );
        }).flat();
        const finalMessage = historyMessage(
          "assistant",
          finalText,
          { id: "consumed-prompt-final", seq: 605, runId: executionRunId },
          timestamp + 605,
        );
        const history = [...BASE_HISTORY, userEcho, ...checks, finalMessage];
        const recent = history.slice(-80);
        const older = history.slice(0, -80);
        const sessionInfo = {
          key: "main",
          sessionId,
          status: "done",
          activeRunIds: [],
          hasActiveRun: false,
          lastRunId: executionRunId,
        };
        const response = {
          sessionId,
          sessionInfo,
          thinkingLevel: null,
          totalMessages: 605,
        };
        const latestPage = {
          ...response,
          messages: recent,
          hasMore: true,
          nextOffset: 80,
          olderCursor: "older-handoff",
        };
        await gateway.setMethodResponse("chat.startup", latestPage);
        await gateway.setMethodResponse("chat.history", {
          cases: [
            {
              match: { cursor: "older-handoff" },
              response: { ...response, messages: older, hasMore: false },
            },
            { match: {}, response: latestPage },
          ],
        });
        await gateway.setMethodResponse("chat.send", { runId, status: "ok", messageSeq: 489 });
        await gateway.setOnline(true);
        const replay = await gateway.waitForRequest("chat.send", { after: 1 });
        expect(replay.params).toMatchObject({ idempotencyKey: runId, message: prompt });
        const finalReply = page
          .locator(".chat-group.assistant .chat-bubble")
          .getByText(finalText, { exact: true });
        await finalReply.waitFor();
        await expect.poll(() => page.locator(".chat-send-status").count()).toBe(0);
        await emitSessionMessage(gateway, finalMessage, "consumed-prompt-final", 605, [], {
          sessionId,
          clientRunId: executionRunId,
          session: sessionInfo,
        });
        await waitForChatScrollIdle(page);
        await capture("consumed-prompt-latest-page.png");
        const userBubbles = page.locator(".chat-bubble").getByText(prompt, { exact: true });
        const latestPromptCount = await userBubbles.count();
        await gateway.waitForRequest("chat.history", { match: { cursor: "older-handoff" } });
        await gateway.resolveDeferred("chat.history", undefined, {
          match: { cursor: "older-handoff" },
        });
        await waitForChatScrollIdle(page);
        const thread = page.locator(".chat-pane-cache__pane--active .chat-thread");
        await thread.hover();
        await page.mouse.wheel(0, -1_000_000);
        await page.locator(`.chat-bubble[data-entry-id="${USER_ECHO_ENTRY_ID}"]`).waitFor();
        await waitForChatScrollIdle(page);
        await capture("consumed-prompt-loaded-history.png");
        expect(latestPromptCount).toBe(0);
        expect(await finalReply.count()).toBe(1);
        expect(await userBubbles.count()).toBe(1);
        expect(await page.locator(".chat-send-status").count()).toBe(0);
        expect(await page.getByRole("button", { name: "Stop", exact: true }).count()).toBe(0);
        expect(await gateway.getRequests("chat.send")).toHaveLength(2);
      },
    );
  });

  it("reconciles an accepted Interrupt after a socket closes before ACK without resending", async ({
    onTestFinished,
  }) => {
    const acknowledgment = Promise.withResolvers<unknown>();
    onTestFinished(() => acknowledgment.resolve({ status: "started", runId: "cleanup" }));
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { height: 900, width: 1280 } },
      async ({ page }) => {
        const sessionKey = "agent:main:main";
        const sessionId = "accepted-interrupt-session";
        const info = {
          key: sessionKey,
          kind: "direct",
          sessionId,
          queueMode: "interrupt",
          effectiveQueueMode: "interrupt",
          hasActiveRun: false,
          status: "done",
          activeLeafEntryId: "start",
          modelProvider: "openai",
          model: "gpt-4.1",
        };
        const seed = historyMessage("assistant", "Ready.", { id: "start", seq: 1 });
        const initial = { sessionInfo: info, sessionId, messages: [seed] };
        const acceptedSends: Array<{
          runId: string;
          message: unknown;
          receipt: { runId: string; state: "consumed"; consumedByEventId: string };
        }> = [];
        const gateway = await installMockGateway(
          page,
          {
            sessionKey,
            sessions: [info],
            historyMessages: [seed],
            methodResponses: { "chat.startup": initial, "chat.history": initial },
          },
          {
            requestHandlers: {
              "chat.send": (params) => {
                const request = requireRecord(params);
                const id = requireString(request.idempotencyKey, "Interrupt delivery");
                acceptedSends.push({
                  runId: id,
                  message: request.message,
                  receipt: { runId: id, state: "consumed", consumedByEventId: "accepted-input" },
                });
                return acknowledgment.promise;
              },
            },
          },
        );
        const composer = page.locator(".agent-chat__composer-combobox textarea");
        const send = page.getByRole("button", { name: "Send message", exact: true });
        const prompt = "Summarize the changes.";
        const draft = "Include the published totals.";
        const { runId } = await openChatAndSubmitProbe(page, gateway, {
          deferSend: true,
          probeText: prompt,
        });
        await stopFrameSampler(page);
        const active = { ...info, activeRunIds: [runId], hasActiveRun: true, status: "running" };
        await gateway.emitGatewayEvent("sessions.changed", {
          sessionKey,
          sessionId,
          hasActiveRun: true,
          session: active,
          reason: "send",
        });
        await gateway.resolveDeferred("chat.send", { runId, status: "started" });
        await page.getByRole("button", { name: "Stop", exact: true }).waitFor();

        const previousReads = (await gateway.getRequests("chat.history")).length;
        await gateway.deferNext("chat.history");
        await composer.fill(draft);
        await send.click();
        await gateway.waitForRequest("chat.history", { after: previousReads });
        const original = expectDefined((await readOutboxQueue(page))[0], "captured Interrupt");
        expect(original).toMatchObject({
          text: draft,
          sessionId,
          queueMode: "interrupt",
          offlineTarget: "captured",
          sendState: "held",
          sendAttempts: 0,
        });
        const user = historyMessage("user", prompt, {
          id: "input",
          idempotencyKey: `${runId}:user`,
          seq: 2,
        });
        const progress = {
          sessionId,
          sessionInfo: { ...active, activeLeafEntryId: "input" },
          messages: [seed, user],
        };
        await gateway.setMethodResponse("chat.startup", progress);
        await gateway.setMethodResponse("chat.history", progress);
        await gateway.setSessionsListResponse({ sessions: [active] });
        await gateway.resolveDeferred("chat.history", progress);
        const interrupt = await gateway.waitForRequest("chat.send", { after: 1 });
        expect(interrupt.params).toMatchObject({
          message: draft,
          idempotencyKey: original.sendRunId,
          queueMode: "interrupt",
          expectedSessionId: sessionId,
          expectedLeafEntryId: "input",
        });
        await expect.poll(() => acceptedSends.length).toBe(1);
        const accepted = expectDefined(acceptedSends[0], "accepted Interrupt");
        expect(accepted).toMatchObject({ runId: original.sendRunId, message: draft });
        expect(await readOutboxQueue(page)).toMatchObject([{ ...original, sendAttempts: 1 }]);
        expect(await gateway.getRequests("chat.send")).toHaveLength(2);

        await gateway.setOnline(false);
        await waitForControlUiGatewayReconnecting(page);
        acknowledgment.resolve({ runId: accepted.runId, status: "started" });
        await gateway.setOnline(true);
        await waitForControlUiGatewayReady(page);
        await expect
          .poll(() => readOutboxQueue(page))
          .toMatchObject([
            { id: original.id, sendRunId: accepted.runId, sendState: "held", sendAttempts: 1 },
          ]);
        await expectRequestCountStable(gateway, "chat.send", 2);

        const delivered = historyMessage("user", draft, {
          id: "accepted-input",
          idempotencyKey: `${accepted.runId}:user`,
          seq: 3,
        });
        await gateway.setMethodResponse("chat.history", {
          ...progress,
          messages: [...progress.messages, delivered],
          sessionInfo: {
            ...active,
            activeRunIds: [accepted.runId],
            activeLeafEntryId: "accepted-input",
          },
          inputReceipts: [accepted.receipt],
        });
        const readsBeforeRetry = (await gateway.getRequests("chat.history")).length;
        await page
          .locator(".chat-send-status[data-send-state=held] .chat-send-status__retry")
          .click();
        const lookup = await gateway.waitForRequest("chat.history", { after: readsBeforeRetry });
        expect(requireRecord(lookup.params).inputRunIds).toContain(accepted.runId);
        await expect.poll(() => readOutboxQueue(page)).toEqual([]);
        await expect
          .poll(() => page.locator(".chat-bubble").getByText(draft, { exact: true }).count())
          .toBe(1);
        await expectRequestCountStable(gateway, "chat.send", 2);
      },
    );
  });

  it("does not replay a retired user bubble after a later history page omits it", async () => {
    const proofDir = process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR?.trim()
      ? suite.artifactDir
      : undefined;
    await suite.withPage(
      {
        viewport: { height: 800, width: 1200 },
        ...(proofDir ? { recordVideo: { dir: proofDir } } : {}),
      },
      async ({ page }) => {
        const capture = captureProof(page);
        const gateway = await installMockGateway(page, { historyMessages: BASE_HISTORY });
        const { runId } = await openChatAndSubmitProbe(page, gateway);
        await capture("01-submitted.png");
        await finishRunAndSettle(page, gateway, runId, userMessage(runId));
        await capture("02-canonical.png");

        const laterMessage = historyMessage(
          "assistant",
          "Later history window.",
          { id: "later-window", seq: 4 },
          Date.now() + 2,
        );
        await gateway.setHistoryMessages([laterMessage]);
        const historyRequestsBefore = (await gateway.getRequests("chat.history")).length;
        await emitSessionMessage(gateway, laterMessage, "later-window", 4);
        await expect
          .poll(async () => (await gateway.getRequests("chat.history")).length)
          .toBeGreaterThan(historyRequestsBefore);
        await page
          .locator(".chat-bubble")
          .getByText("Later history window.", { exact: true })
          .waitFor();
        const probe = page.locator(".chat-bubble").getByText(PROBE_TEXT, { exact: true });
        await expect.poll(() => probe.count()).toBe(0);
        await capture("03-later-page.png");

        await startFrameSampler(page);
        await gateway.emitChatFinal({ runId, text: "Run complete." });
        await page.waitForTimeout(500);
        const frames = await stopFrameSampler(page);
        await capture("04-terminal-replay.png");
        expect(frames.length).toBeGreaterThan(0);
        expect(frames.filter((frame) => frame.present)).toEqual([]);
        expect(await probe.count()).toBe(0);
        expect(await gateway.getRequests("chat.send")).toHaveLength(1);
      },
    );
  });

  it.each(["queued image", "early session echo"] as const)(
    "keeps one submitted turn through the %s handoff",
    async (handoff) => {
      const image = handoff === "queued image";
      await suite.withPage({ viewport: { height: 800, width: 1200 } }, async ({ page }) => {
        const gateway = await installMockGateway(page, { historyMessages: BASE_HISTORY });
        const { runId, sendParams } = await openChatAndSubmitProbe(page, gateway, {
          attachImage: image,
          deferSend: true,
          probeText: image ? IMAGE_PROBE_TEXT : PROBE_TEXT,
        });
        const imageEntryId = `mock-user:${runId}`;
        const echo = userMessage(runId);
        if (image) {
          expect(sendParams.attachments?.[0]).toMatchObject({
            content: ONE_PIXEL_PNG_B64,
            mimeType: "image/png",
          });
          await expect
            .poll(async () => (await readFrames(page)).some(isHealthyImageFrame))
            .toBe(true);
          expect((await readFrames(page)).find((frame) => frame.present)?.bubbleVisible).toBe(true);
          await gateway.deferNext("chat.history");
        } else {
          await gateway.setHistoryMessages([...BASE_HISTORY, echo]);
          const historyCount = (await gateway.getRequests("chat.history")).length;
          await emitSessionMessage(gateway, echo, echo["__openclaw"].id, 2, [runId], {
            clientRunId: runId,
          });
          await page.locator(`.chat-bubble[data-entry-id="${USER_ECHO_ENTRY_ID}"]`).waitFor();
          expect(await gateway.getRequests("chat.history")).toHaveLength(historyCount);
        }
        await gateway.resolveDeferred("chat.send");
        if (image) {
          await page.locator(`.chat-bubble[data-entry-id="${imageEntryId}"]`).waitFor();
        }
        const userEcho = image
          ? {
              ...echo,
              timestamp: Date.now(),
              content: [
                { text: IMAGE_PROBE_TEXT, type: "text" },
                {
                  type: "image",
                  url: ONE_PIXEL_PNG_DATA_URL,
                  source: { type: "url", url: ONE_PIXEL_PNG_DATA_URL },
                },
              ],
              __openclaw: { ...echo["__openclaw"], id: imageEntryId, runId: "queued-execution" },
            }
          : echo;
        const frames = await finishRunAndSettle(
          page,
          gateway,
          runId,
          userEcho,
          image ? { releaseHeldHistory: true } : undefined,
        );
        expect(
          new Set(analyzeFrameContinuity(frames, image ? isHealthyImageFrame : undefined)).size,
        ).toBe(1);
        if (image) {
          const row = page.locator("[data-virtual-row-key]").filter({ hasText: IMAGE_PROBE_TEXT });
          expect(await row.getByText("Attached image", { exact: false }).count()).toBe(0);
        } else {
          expect(await page.locator(".chat-bubble--enter").count()).toBeLessThanOrEqual(1);
        }
      });
    },
  );
});
