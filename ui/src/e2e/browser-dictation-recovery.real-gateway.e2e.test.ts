import fs from "node:fs/promises";
import path from "node:path";
import { rawDataToString } from "@openclaw/gateway-client/websocket-data";
import { devices, type BrowserContext, type Page } from "playwright";
import { expect, it } from "vitest";
import WebSocket from "ws";
import type { OpenClawTestInstance } from "../../../test/helpers/openclaw-test-instance.ts";
import { createDeferred } from "../../../test/helpers/promise.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.js";
import {
  waitForControlUiGatewayReady,
  waitForControlUiGatewayReconnecting,
} from "../test-helpers/control-ui-e2e-readiness.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e.ts";
import { assertServedUi, chatControls, pairFixture } from "./chat-lifecycle.test-support.ts";
import { connectChatGateway, createChatGatewayInstance } from "./chat-real-gateway.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";
import { waitForCommittedComposerDraft } from "./settle.test-support.ts";

const transcript = "Please save these notes for the next planning meeting.";
let instance: OpenClawTestInstance;
let gateway: Awaited<ReturnType<typeof connectChatGateway>>;
let startedPath: string;
let releasePath: string;

const suite = createControlUiE2eSuite({
  name: "Control UI composer dictation recovery",
  startServerBeforeBrowser: true,
  browserLaunchOptions: {
    args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
  },
  resources: {
    async run(signal) {
      gateway = await connectChatGateway(instance, signal);
    },
    async close() {
      await gateway?.stopAndWait();
    },
    retainedState: () => instance.stateDir,
  },
  async startServer() {
    const fixture = path.resolve(suite.artifactDir, "transcriber.cjs");
    startedPath = path.resolve(suite.artifactDir, "transcription-started");
    releasePath = path.resolve(suite.artifactDir, "transcription-release");
    // Only speech recognition is a fixture: the microphone, transport, Gateway
    // relay, draft save, and browser reconnect all use their production paths.
    await fs.writeFile(
      fixture,
      [
        'const fs = require("node:fs");',
        'const assert = require("node:assert/strict");',
        "const wav = fs.readFileSync(process.argv[2]);",
        'assert.equal(wav.toString("ascii", 0, 4), "RIFF");',
        "assert.ok(wav.length > 1024);",
        "fs.writeFileSync(process.argv[3], String(wav.length));",
        "const wait = setInterval(() => {",
        "  if (!fs.existsSync(process.argv[4])) return;",
        "  clearInterval(wait);",
        "  console.log(process.argv[5]);",
        "}, 25);",
      ].join("\n"),
    );
    const close = async () => await instance?.cleanup();
    try {
      instance = await createChatGatewayInstance({
        name: "dictation-recovery",
        provider: "dictation-fixture",
        identity: "Dictation recovery fixture",
        model: "unused",
        baseUrl: "http://127.0.0.1:1/v1",
        apiKey: "synthetic-fixture-key",
        models: [{ id: "unused", name: "Unused fixture model" }],
        config: {
          tools: {
            media: {
              audio: { enabled: true },
              models: [
                {
                  type: "cli",
                  command: process.execPath,
                  args: [fixture, "{{AttachmentPath}}", startedPath, releasePath, transcript],
                  capabilities: ["audio"],
                },
              ],
            },
          },
        },
      });
      await instance.startGateway();
      return { baseUrl: instance.url.replace(/^ws/u, "http") + "/", close };
    } catch (error) {
      return await runQaGatewayFixture(async (): Promise<never> => {
        throw error;
      }, close);
    }
  },
});

async function observeAudio(context: BrowserContext) {
  const origin = new URL(suite.server.baseUrl);
  const wsOrigin = new URL(origin);
  wsOrigin.protocol = "ws:";
  const reconnect = createDeferred();
  let connected = 0;
  let acknowledgedAudio = 0;
  let recordingId: string | undefined;
  const recoveredIds = new Set<string | undefined>();
  let recoveryReads = 0;
  let sends = 0;
  let cut: (() => Promise<void>) | undefined;
  await context.routeWebSocket(wsOrigin.origin + "/**", async (socket) => {
    const connection = ++connected;
    if (connection > 1) {
      await reconnect.promise;
    }
    // Use a real socket for the Gateway endpoint so terminate() cuts the TCP
    // connection even when Playwright is holding the simulated browser route.
    const server = new WebSocket(socket.url(), { origin: origin.origin });
    const opened = createDeferred<boolean>();
    const closed = createDeferred();
    const appended = new Map<string, number>();
    let createId: string | undefined;
    server.once("open", () => opened.resolve(true));
    server.once("error", () => opened.resolve(false));
    server.once("close", () => {
      opened.resolve(false);
      closed.resolve();
      void socket.close({ code: 1012, reason: "fixture browser link loss" }).catch(() => {});
    });
    socket.onClose(() => server.terminate());
    socket.onMessage(async (message) => {
      const frame = JSON.parse(message.toString()) as {
        id?: string;
        method?: string;
        params?: { audioBase64?: string; recordingId?: string };
      };
      if (frame.id && frame.method === "talk.session.appendAudio" && frame.params?.audioBase64) {
        appended.set(frame.id, Buffer.from(frame.params.audioBase64, "base64").length);
      }
      if (frame.method === "talk.session.create") {
        createId = frame.id;
      }
      if (frame.method === "talk.dictation.recovery") {
        recoveryReads += 1;
        recoveredIds.add(frame.params?.recordingId);
      }
      if (frame.method === "chat.send") {
        sends += 1;
      }
      if ((await opened.promise) && server.readyState === WebSocket.OPEN) {
        server.send(message);
      }
    });
    server.on("message", (message) => {
      const text = rawDataToString(message);
      const frame = JSON.parse(text) as {
        type?: string;
        id?: string;
        ok?: boolean;
        payload?: { recoverDraft?: boolean; transcriptionSessionId?: string };
      };
      if (frame.type === "res" && frame.id) {
        if (frame.id === createId) {
          if (frame.ok && frame.payload?.recoverDraft) {
            recordingId = frame.payload.transcriptionSessionId;
          }
        }
        const bytes = appended.get(frame.id);
        if (frame.ok && bytes) {
          acknowledgedAudio += bytes;
        }
        appended.delete(frame.id);
      }
      socket.send(text);
    });
    if (connection === 1) {
      cut = async () => {
        server.terminate();
        await closed.promise;
      };
    }
  });
  return {
    acknowledgedAudio: () => acknowledgedAudio,
    recordingId: () => recordingId,
    recoveredIds: () => [...recoveredIds],
    recoveryReads: () => recoveryReads,
    sends: () => sends,
    cut: async () => {
      if (!cut) {
        throw new Error("No recording socket to interrupt");
      }
      await cut();
    },
    allowReconnect: () => reconnect.resolve(),
  };
}

async function attachChat(page: Page, url: string) {
  await page.goto(url);
  await waitForControlUiGatewayReady(page);
  const controls = chatControls(page);
  await controls.composer.waitFor();
  return controls;
}

suite.define(() => {
  it.each(["reconnect", "reopen", "reconnect with edits", "disconnect after Stop"] as const)(
    "restores buffered dictation without sending after %s",
    async (mode) => {
      await fs.rm(startedPath, { force: true });
      await fs.rm(releasePath, { force: true });
      const sessionKey = "agent:main:dictation-" + mode.replaceAll(" ", "-");
      await gateway.request("sessions.create", { key: sessionKey, agentId: "main" });
      await suite.withPage(
        {
          ...createControlUiE2eContextOptions(),
          ...devices["iPhone 15"],
          permissions: ["microphone"],
          colorScheme: "dark",
          deviceScaleFactor: 1,
        },
        async ({ page, context }) => {
          const link = controlUiSessionUrl(suite.server.baseUrl, sessionKey);
          await pairFixture(page, instance);
          await attachChat(page, link);
          await assertServedUi(page, suite.server.baseUrl);
          // Hook only the dictation run's socket, not the pairing/bootstrap connection.
          const transport = await observeAudio(context);
          await page.reload();
          await waitForControlUiGatewayReady(page);
          let active = page;
          const microphone = chatControls(page).pane.getByRole("button", {
            name: "Dictation",
            exact: true,
          });
          try {
            await microphone.tap();
            await expect.poll(transport.acknowledgedAudio).toBeGreaterThan(4_096);
            expect(transport.recordingId()).toEqual(expect.any(String));
            const { pane, composer } = chatControls(page);
            const stop = pane.getByRole("button", { name: "Stop and keep text", exact: true });
            await stop.waitFor();
            expect(await composer.inputValue()).toBe("");
            const waitForTranscriber = () =>
              expect
                .poll(async () => Number(await fs.readFile(startedPath, "utf8").catch(() => 0)))
                .toBeGreaterThan(1_024);
            if (mode === "disconnect after Stop") {
              await stop.tap();
              await waitForTranscriber();
            }
            if (mode === "reconnect" && process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
              await page.screenshot({
                path: path.join(suite.artifactDir, "dictation-recording.png"),
                animations: "disabled",
              });
            }
            await transport.cut();
            if (mode !== "reopen") {
              await waitForControlUiGatewayReconnecting(page);
              if (mode === "reconnect" && process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
                await pane
                  .getByText(/Dictation stopped because the Gateway disconnected/)
                  .waitFor();
                await page.screenshot({
                  path: path.join(suite.artifactDir, "dictation-disconnected.png"),
                  animations: "disabled",
                });
              }
            } else {
              await page.close();
            }
            // A new page must not be needed to start recognition. The test also
            // holds the final result so disconnect can hit an in-flight Stop.
            await waitForTranscriber();
            transport.allowReconnect();
            if (mode === "reopen") {
              active = await context.newPage();
              await attachChat(active, link);
            } else {
              await waitForControlUiGatewayReady(active);
            }
            const restoredComposer = chatControls(active).composer;
            expect(await restoredComposer.inputValue()).toBe("");
            const edited = mode === "reconnect with edits";
            const typed = "Notes I added while transcription was finishing.";
            if (edited) {
              await restoredComposer.fill(typed);
            }
            await fs.writeFile(releasePath, "release");
            if (edited) {
              const restoredPane = chatControls(active).pane;
              await restoredPane
                .getByText("Partial dictation recovered", { exact: true })
                .waitFor();
              const insert = restoredPane.getByRole("button", {
                name: "Insert",
                exact: true,
              });
              await insert.waitFor();
              expect(await restoredComposer.inputValue()).toBe(typed);
              if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
                await active.screenshot({
                  path: path.join(suite.artifactDir, "dictation-recovery-insert.png"),
                  animations: "disabled",
                });
              }
              await insert.tap();
            }
            const expected = edited ? typed + "\n\n" + transcript : transcript;
            await expect.poll(() => restoredComposer.inputValue()).toBe(expected);
            expect(transport.recoveredIds()).toEqual([transport.recordingId()]);
            expect(transport.sends()).toBe(0);
            if (mode === "reconnect" && process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
              await active.screenshot({
                path: path.join(suite.artifactDir, "dictation-recovered.png"),
                animations: "disabled",
              });
            }
            await active.reload();
            await waitForControlUiGatewayReady(active);
            await expect.poll(() => chatControls(active).composer.inputValue()).toBe(expected);
            if (mode === "reopen") {
              // The Gateway result is still readable, but clearing a committed
              // draft must not let the browser pick up the consumed ID again.
              const reads = transport.recoveryReads();
              const scope = `chat:v3:${sessionKey}\u0000agent:main`;
              await chatControls(active).composer.fill("");
              await waitForCommittedComposerDraft(active, scope, null, 0);
              await active.reload();
              await waitForControlUiGatewayReady(active);
              await waitForCommittedComposerDraft(active, scope, null, 0);
              expect(await chatControls(active).composer.inputValue()).toBe("");
              expect(transport.recoveryReads()).toBe(reads);
            }
            expect(transport.sends()).toBe(0);
          } finally {
            transport.allowReconnect();
            await fs.writeFile(releasePath, "release");
            if (active !== page) {
              await active.close();
            }
          }
        },
      );
    },
  );
});
