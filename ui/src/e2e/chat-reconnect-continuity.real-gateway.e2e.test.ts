import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Locator, Page, WebSocketRoute } from "playwright";
import { expect, it, vi } from "vitest";
import type { OpenClawTestInstance } from "../../../test/helpers/openclaw-test-instance.ts";
import { createDeferred } from "../../../test/helpers/promise.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.js";
import { GatewaySessionRowEvents } from "../api/gateway-session-row-events.ts";
import {
  waitForControlUiGatewayReady,
  waitForControlUiGatewayReconnecting,
} from "../test-helpers/control-ui-e2e-readiness.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { ControlUiWebSocketFrames } from "../test-helpers/control-ui-websocket-frames.ts";
import { selectChatModel } from "../test-helpers/select-picker-e2e.ts";
import { startScrollInferenceFixture } from "./chat-collaborator-scroll.real-gateway.test-support.ts";
import { exactButton, requireString } from "./chat-flow.test-support.ts";
import { chatControls, assertServedUi } from "./chat-lifecycle.test-support.ts";
import { readOutboxQueue } from "./chat-outbox-payloads.test-support.ts";
import { connectChatGateway, createChatGatewayInstance } from "./chat-real-gateway.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

const sessionKey = "agent:main:reconnect-continuity";
const firstPrompt = "Stream through a browser reconnect.";
const opening = "The first streamed section is visible. ";
const offlineTail = "The second section arrived while the browser was offline.";
const followUpPrompt = "Confirm the next turn is clean.";
const followUpReply = "The follow-up completed exactly once.";

type HistoryPayload = {
  inFlightRun?: { runId?: string; text?: string } | null;
  messages?: Array<{ role?: string }>;
};
type Frame = {
  connection: number;
  type?: string;
  id?: string;
  method?: string;
  event?: string;
  ok?: boolean;
  params?: Record<string, unknown>;
  payload?: HistoryPayload & {
    initialHistory?: { ok?: boolean; payload?: HistoryPayload };
    sessionKey?: string;
    phase?: string;
    session?: { unread?: boolean; lastReadAt?: number };
  };
};

let instance: OpenClawTestInstance;
let client: Awaited<ReturnType<typeof connectChatGateway>>;
let provider: Awaited<ReturnType<typeof startScrollInferenceFixture>>;

const suite = createControlUiE2eSuite({
  name: "Control UI real Gateway reconnect continuity",
  startServerBeforeBrowser: true,
  resources: {
    async run(signal) {
      client = await connectChatGateway(instance, signal);
    },
    async close() {
      await client?.stopAndWait();
    },
    retainedState: () => instance.stateDir,
  },
  async startServer() {
    provider = await startScrollInferenceFixture();
    const close = () =>
      runQaGatewayFixture(
        async () => instance?.cleanup(),
        () => provider.close(),
      );
    try {
      instance = await createChatGatewayInstance({
        name: "control-ui-reconnect-continuity",
        provider: "reconnect",
        identity: "Reconnect fixture",
        model: "echo",
        apiKey: "synthetic-fixture-key",
        baseUrl: `http://127.0.0.1:${provider.port}/v1`,
        models: [
          { id: "echo", name: "Reconnect fixture" },
          { id: "notes", name: "Notes" },
        ],
        agents: { ownership: "explicit" },
      });
      await instance.startGateway();
      return { baseUrl: `http://127.0.0.1:${instance.port}/`, close };
    } catch (error) {
      return await runQaGatewayFixture(async (): Promise<never> => {
        throw error;
      }, close);
    }
  },
});

const occurrences = (value: string, marker: string) => value.split(marker).length - 1;

async function controlBrowserLink(page: Page, interruptModelChange = false) {
  const sent: Frame[] = [];
  const received: Frame[] = [];
  const gate = createDeferred();
  let current: { socket: WebSocketRoute; server: WebSocketRoute } | undefined;
  let offline = false;
  let connections = 0;
  let modelPatchId: string | undefined;
  const origin = new URL(suite.server.baseUrl);
  origin.protocol = "ws:";
  await page.routeWebSocket(origin.origin + "/**", async (socket) => {
    const connection = ++connections;
    if (offline) {
      await gate.promise;
    }
    const server = socket.connectToServer();
    const observedFrames = new ControlUiWebSocketFrames();
    const sessionRows = new GatewaySessionRowEvents();
    current = { socket, server };
    socket.onMessage((message) => {
      observedFrames.sent(message);
      const frame: Frame = JSON.parse(message.toString());
      if (interruptModelChange && frame.method === "sessions.patch" && frame.params?.model) {
        modelPatchId = frame.id;
      }
      sent.push({ ...frame, connection });
      server.send(message);
    });
    server.onMessage((message) => {
      const observed = observedFrames.received(message);
      if (!observed?.complete) {
        socket.send(message);
        return;
      }
      const frame: Frame = JSON.parse(observed.text);
      const { event } = sessionRows.project({ ...frame, event: frame.event ?? "" });
      received.push({ ...event, connection });
      if (!frame.id || frame.id !== modelPatchId) {
        socket.send(message);
      }
    });
  });
  const response = (id: string | undefined, connection?: number) =>
    id
      ? received.find(
          (frame) => frame.id === id && (!connection || frame.connection === connection),
        )
      : undefined;
  return {
    sent,
    received,
    response,
    modelChangeAcknowledged: () => response(modelPatchId)?.ok,
    get connections() {
      return connections;
    },
    async disconnect() {
      if (!current) {
        throw new Error("No browser socket");
      }
      offline = true;
      const { server, socket } = current;
      const loss = { code: 3999, reason: "fixture browser link loss" };
      await server.close(loss);
      await socket.close(loss);
    },
    reconnect: () => gate.resolve(),
  };
}

suite.define(() => {
  it("reconstructs one streamed turn after browser socket loss, then aborts and follows up cleanly", async () => {
    const mobile = { ...createControlUiE2eContextOptions(), viewport: { width: 390, height: 844 } };
    await suite.withPage(mobile, async ({ page }) => {
      for (let index = 0; index < 100; index++) {
        await client.request("sessions.create", {
          key: `agent:main:drawer-${index}`,
          label: `Drawer fixture ${index}`,
        });
      }
      await client.request("sessions.create", {
        key: sessionKey,
        agentId: "main",
        label: "Reconnect",
      });
      const readHistory = () =>
        client.request<NonNullable<Frame["payload"]>>("chat.history", { sessionKey });
      const url = new URL("/chat/main/reconnect-continuity", suite.server.baseUrl);
      url.hash = new URLSearchParams({ token: instance.gatewayToken }).toString();

      await page.addInitScript(
        (key) => localStorage.setItem(key, '{"dismissedAtMs":1770000000000}'),
        "openclaw:control-ui:community-invite",
      );
      const link = await controlBrowserLink(page);
      const { sent, response } = link;
      const request = (method: string) => sent.find((frame) => frame.method === method);
      const ack = { type: "res", ok: true };
      const assistants = page.locator(".chat-group.assistant");
      const partial = assistants.filter({ hasText: opening.trim() });
      const assistant = (text: string) => assistants.getByText(text, { exact: true });
      const user = (text: string) => page.locator(".chat-group.user", { hasText: text });
      const expectPartial = async () => {
        expect(await partial.count()).toBe(1);
        const text = (await partial.textContent()) ?? "";
        expect(occurrences(text, opening.trim())).toBe(1);
        expect(occurrences(text, offlineTail)).toBe(1);
        const transcript = (await assistants.allTextContents()).join("\n");
        expect(occurrences(transcript, offlineTail)).toBe(1);
      };
      await page.goto(url.href);
      await waitForControlUiGatewayReady(page);
      const composer = page.getByRole("textbox", { name: "Chat composer", exact: true });
      const firstTurn = provider.plan();
      await composer.fill(firstPrompt);
      await exactButton(page, "Send message").click();
      await expect.poll(() => request("chat.send")?.id).toEqual(expect.any(String));
      const firstSend = request("chat.send");
      await expect.poll(() => response(firstSend?.id, 1)).toMatchObject(ack);
      await expect.poll(provider.requests, { timeout: 15_000 }).toBe(firstTurn.index);
      await firstTurn.append(opening);
      await assistant(opening.trim()).waitFor();

      const runId = requireString(firstSend?.params?.idempotencyKey, "first chat.send run ID");
      expect(link.connections).toBe(1);
      await link.disconnect();
      await waitForControlUiGatewayReconnecting(page);

      await firstTurn.append(offlineTail);
      await expect
        .poll(async () => (await readHistory()).inFlightRun, { timeout: 15_000 })
        .toMatchObject({ runId, text: opening + offlineTail });
      link.reconnect();
      await expect.poll(() => link.connections).toBe(2);
      await waitForControlUiGatewayReady(page);

      await expect.poll(async () => (await partial.textContent()) ?? "").toContain(offlineTail);
      await expectPartial();
      expect(await user(firstPrompt).count()).toBe(1);

      const historyRequest = sent.find(
        (frame) =>
          frame.connection === 2 &&
          frame.type === "req" &&
          ((["chat.startup", "chat.history"].includes(frame.method ?? "") &&
            frame.params?.sessionKey === sessionKey) ||
            (frame.method === "sessions.messages.subscribe" &&
              frame.params?.key === sessionKey &&
              frame.params.initialHistory !== undefined)),
      );
      expect(historyRequest?.id).toEqual(expect.any(String));
      const historyResponse = response(historyRequest?.id, 2);
      expect(historyResponse).toMatchObject({ type: "res", ok: true });
      const history =
        historyRequest?.method === "sessions.messages.subscribe"
          ? historyResponse?.payload?.initialHistory
          : { ok: historyResponse?.ok, payload: historyResponse?.payload };
      expect(history).toMatchObject({
        ok: true,
        payload: { inFlightRun: { runId, text: opening + offlineTail } },
      });

      const stop = exactButton(page, "Stop");
      await stop.waitFor({ state: "visible" });
      await stop.click();
      const aborts = () =>
        sent.filter(
          (frame) =>
            frame.method === "sessions.abort" &&
            frame.params?.key === sessionKey &&
            frame.params?.runId === undefined,
        );
      await expect.poll(() => aborts().length).toBe(1);
      await expect.poll(() => response(aborts()[0]?.id)).toMatchObject(ack);
      await stop.waitFor({ state: "detached" });

      await vi.waitFor(
        async () => {
          const abortedHistory = await readHistory();
          expect(abortedHistory.inFlightRun ?? null).toBeNull();
          const partials = abortedHistory.messages?.filter(({ role }) => role === "assistant");
          expect(partials).toHaveLength(1);
          expect(partials?.[0]).toMatchObject({
            content: [{ type: "text", text: opening + offlineTail }],
            idempotencyKey: `${runId}:assistant`,
            openclawAbort: { aborted: true, origin: "rpc", runId },
          });
        },
        { timeout: 15_000 },
      );

      const followUpTurn = provider.plan();
      await composer.fill(followUpPrompt);
      await exactButton(page, "Send message").click();
      await expect.poll(provider.requests, { timeout: 15_000 }).toBe(followUpTurn.index);
      await stop.waitFor({ state: "visible" });
      await followUpTurn.append(followUpReply);
      await followUpTurn.finish();
      await stop.waitFor({ state: "detached" });
      await vi.waitFor(
        async () => {
          const completedHistory = await readHistory();
          expect(completedHistory.inFlightRun ?? null).toBeNull();
          expect(
            completedHistory.messages?.filter(({ role }) => role === "assistant"),
          ).toMatchObject([
            { content: [{ type: "text", text: opening + offlineTail }] },
            { content: [{ type: "text", text: followUpReply }] },
          ]);
        },
        { timeout: 15_000 },
      );
      await assistant(followUpReply).waitFor();

      const canonical = () =>
        sent.filter(
          ({ method, params }) =>
            method === "sessions.list" &&
            params?.rowMode === "sidebar" &&
            params.source === "sidebar" &&
            params.agentId === "main" &&
            !params.ownerId &&
            !params.involvingMe &&
            !params.spawnedBy &&
            !params.archived,
        );
      console.info(
        "closed drawer reads",
        canonical().map(({ connection, id, params }) => {
          const payload = response(id)?.payload;
          return {
            connection,
            conditional: typeof params?.ifRowsRevision === "string",
            responseJsonBytes: payload ? Buffer.byteLength(JSON.stringify(payload)) : null,
            unchanged: payload && "rowsUnchanged" in payload && payload.rowsUnchanged === true,
            delta: payload && "rowsDelta" in payload,
          };
        }),
      );
      await expect
        .poll(
          async () => {
            const { session } = await client.request<{
              session?: { unread?: boolean; lastReadAt?: number };
            }>("sessions.describe", { key: sessionKey });
            const changes = link.received.filter(
              ({ connection, event, payload }) =>
                connection === 2 &&
                event === "sessions.changed" &&
                payload?.sessionKey === sessionKey,
            );
            return {
              lifecycle: changes.findLast(({ payload }) =>
                ["start", "end"].includes(payload?.phase ?? ""),
              )?.payload?.phase,
              unread: session?.unread,
              browserHasRead: changes.some(
                ({ payload }) =>
                  payload?.session?.unread === false &&
                  payload.session.lastReadAt === session?.lastReadAt,
              ),
            };
          },
          {
            timeout: 15_000,
            message: "follow-up turn read in the browser before the drawer opens",
          },
        )
        .toEqual({ lifecycle: "end", unread: false, browserHasRead: true });
      expect(
        canonical().map(({ connection }) => connection),
        "canonical reads on boot and authenticated reconnect with the drawer closed",
      ).toEqual([]);
      const openDrawer = exactButton(page, "Expand sidebar");
      await openDrawer.click();
      const drawer = page.getByRole("dialog", { name: "Navigation", exact: true });
      await drawer.locator("[data-session-key]").first().waitFor();
      await expect.poll(() => response(canonical()[0]?.id)).toMatchObject(ack);
      const closeDrawer = async () => {
        await page.locator(".shell-nav-backdrop").click({ position: { x: 388, y: 420 } });
        await drawer.waitFor({ state: "hidden" });
      };
      await closeDrawer();
      await openDrawer.click();
      await drawer.locator("[data-session-key]").first().waitFor();
      expect(canonical()).toHaveLength(1);
      await closeDrawer();
      await page.reload();
      await waitForControlUiGatewayReady(page);
      await assistant(followUpReply).waitFor();
      expect(await user(firstPrompt).count()).toBe(1);
      expect(await user(followUpPrompt).count()).toBe(1);
      await expectPartial();
      const groups = await page.locator(".chat-group").evaluateAll((elements) =>
        elements.map((group) => ({
          assistant: group.classList.contains("assistant"),
          user: group.classList.contains("user"),
          text: group.textContent ?? "",
        })),
      );
      expect(groups).toEqual([
        { assistant: false, user: true, text: expect.stringContaining(firstPrompt) },
        { assistant: true, user: false, text: expect.stringContaining(opening.trim()) },
        { assistant: false, user: true, text: expect.stringContaining(followUpPrompt) },
        { assistant: true, user: false, text: expect.stringContaining(followUpReply) },
      ]);
      expect(groups.at(-1)?.text).not.toContain(offlineTail);
      expect(canonical()).toHaveLength(1);
      await page.setViewportSize({ width: 1280, height: 844 });
      await expect.poll(() => response(canonical()[1]?.id)).toMatchObject(ack);
      expect(canonical()).toHaveLength(2);
      const transcript = groups.flatMap((row) => (row.assistant ? [row.text] : [])).join("\n");
      expect(occurrences(transcript, followUpReply)).toBe(1);
      expect([aborts().length, provider.requests() - firstTurn.index + 1]).toEqual([1, 2]);
      expect(provider.failures).toEqual([]);
      console.info(
        "[proof:chat/reconnect-continuity]",
        JSON.stringify({
          aborts: aborts().length,
          providerCalls: provider.requests() - firstTurn.index + 1,
          partialCopies: occurrences(transcript, offlineTail),
          followUpCopies: occurrences(transcript, followUpReply),
        }),
      );
    });
  }, 120_000);

  it("chat/stop-reconnect: keeps browser follow-ups paused through offline Stop until Retry and Resume", async () => {
    const key = "agent:main:stop-reconnect";
    const selected = "Review the revised agenda.";
    const sibling = "Then send me the action items.";
    const active = "Draft a meeting summary.";
    const partial = "I am drafting the summary.";
    const replied = "The agenda is ready.";
    const last = "Here are your action items.";
    const dir = process.env.OPENCLAW_CAPTURE_UI_PROOF === "1" ? suite.artifactDir : undefined;
    const viewport = { width: 1280, height: 900 };
    await client.request("sessions.create", { key, agentId: "main", label: "Meeting notes" });
    await suite.withPage(
      {
        ...createControlUiE2eContextOptions(),
        viewport,
        ...(dir ? { recordVideo: { dir, size: viewport } } : {}),
      },
      async ({ page }) => {
        const { pane, composer, send, stop } = chatControls(page);
        const assistant = (text: string) =>
          pane.locator(".chat-group.assistant").getByText(text, { exact: true });
        const capture = async (name: string, ...content: Locator[]) => {
          if (dir) {
            const frame = await takeControlUiScreenshotFrame(page, pane, content, {
              animations: "disabled",
            });
            await writeFile(path.join(dir, name + ".png"), frame.png);
          }
        };
        const url = new URL("/settings/appearance", suite.server.baseUrl);
        url.hash = new URLSearchParams({ token: instance.gatewayToken }).toString();
        await page.goto(url.href);
        await waitForControlUiGatewayReady(page);
        await page.locator("[data-settings-follow-up-mode]").selectOption("queue");
        const link = await controlBrowserLink(page, true);
        const requests = (method: string) => link.sent.filter((frame) => frame.method === method);
        const prompts = () => requests("chat.send").map((frame) => frame.params?.message);
        try {
          await page.goto(new URL("/chat/main/stop-reconnect", suite.server.baseUrl).href);
          await waitForControlUiGatewayReady(page);
          await composer.waitFor();
          await assertServedUi(page, suite.server.baseUrl);
          await selectChatModel(pane, "reconnect/notes");
          await expect.poll(link.modelChangeAcknowledged).toBe(true);
          await composer.fill(selected);
          await send.click();
          await expect
            .poll(() => readOutboxQueue(page))
            .toMatchObject([{ text: selected, sendAttempts: 0 }]);
          await page.reload();
          await waitForControlUiGatewayReady(page);
          const retry = pane.getByRole("button", { name: "Retry queued message", exact: true });
          await retry.waitFor();
          await capture("interrupted", retry);
          const original = provider.plan();
          await composer.fill(active);
          await send.click();
          await expect.poll(provider.requests, { timeout: 15_000 }).toBe(original.index);
          await original.append(partial);
          await assistant(partial).waitFor();
          await link.disconnect();
          await waitForControlUiGatewayReconnecting(page);
          await composer.fill(sibling);
          await exactButton(page, "Queue message").click();
          const row = pane.locator(".chat-queue__item", { hasText: sibling });
          await row.waitFor();
          expect(prompts()).toEqual([active]);
          const runId = requireString(
            requests("chat.send")[0]?.params?.idempotencyKey,
            "active turn",
          );
          await capture("queued", row, stop);
          await stop.press("Enter");
          const paused = pane.getByText("Queue paused", { exact: true });
          await paused.waitFor();
          expect(requests("sessions.abort")).toHaveLength(0);
          await capture("offline", paused);
          link.reconnect();
          await waitForControlUiGatewayReady(page);
          await expect
            .poll(() => requests("sessions.abort")[0]?.params)
            .toEqual({ key, runId, pauseQueued: true, userInitiated: true });
          await expect.poll(() => link.response(requests("sessions.abort")[0]?.id)?.ok).toBe(true);
          await stop.waitFor({ state: "hidden" });
          await paused.waitFor();
          await row.waitFor();
          expect(prompts()).toEqual([active]);
          expect(provider.requests()).toBe(original.index);
          await capture("paused", paused, retry, row);
          const deliver = async (action: Locator, answer: string) => {
            const turn = provider.plan();
            await action.click();
            await expect.poll(provider.requests, { timeout: 15_000 }).toBe(turn.index);
            await turn.append(answer);
            await turn.finish();
            await assistant(answer).waitFor();
            await stop.waitFor({ state: "hidden" });
          };
          await deliver(retry, replied);
          await paused.waitFor();
          await row.waitFor();
          expect(prompts()).toEqual([active, selected]);
          await capture("retried", paused, row);
          await deliver(
            pane.locator(".chat-queue").getByRole("button", { name: "Resume", exact: true }),
            last,
          );
          await page.reload();
          await waitForControlUiGatewayReady(page);
          await assistant(last).waitFor();
          expect(prompts()).toEqual([active, selected, sibling]);
          expect(requests("chat.abort")).toHaveLength(0);
          expect(provider.failures).toEqual([]);
          const summary = {
            aborts: requests("sessions.abort").length,
            sends: prompts().length,
            providerCalls: provider.requests() - original.index + 1,
            partialCopies: await assistant(partial).count(),
            remaining: (await readOutboxQueue(page)).length,
          };
          expect(summary).toEqual({
            aborts: 1,
            sends: 3,
            providerCalls: 3,
            partialCopies: 1,
            remaining: 0,
          });
          const transcript = await pane.locator(".chat-group.user").allTextContents();
          expect(transcript).toEqual(
            [active, selected, sibling].map((prompt) => expect.stringContaining(prompt)),
          );
          expect(await assistant(replied).count()).toBe(1);
          await capture("complete", assistant(last));
          if (dir) {
            const rpc = link.sent
              .filter(({ method }) => method === "chat.send" || method === "sessions.abort")
              .map(({ method, connection, params, id }) => ({
                method,
                connection,
                message: params?.message,
                ok: link.response(id)?.ok,
              }));
            await writeFile(
              path.join(dir, "proof.json"),
              JSON.stringify({ ...summary, rpc, transcript }, null, 2) + "\n",
            );
          }
          console.info("[proof:chat/stop-reconnect]", JSON.stringify(summary));
        } finally {
          link.reconnect();
        }
      },
      async ({ page, context }) => {
        const video = page.video();
        await suite.closeBrowserContext(context);
        if (dir) {
          await video?.saveAs(path.join(dir, "stop-reconnect.webm"));
        }
      },
    );
  }, 120_000);
});
