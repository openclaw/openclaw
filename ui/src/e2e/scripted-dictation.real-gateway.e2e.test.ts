import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../test/helpers/openclaw-test-instance.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e.ts";
import { chatControls, pairFixture } from "./chat-lifecycle.test-support.ts";
import { callGateway } from "./chat-real-gateway.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import cassette from "./fixtures/scripted-dictation/transcription.json" with { type: "json" };

const clip = fileURLToPath(new URL("./fixtures/scripted-dictation/check.wav", import.meta.url));
const live = process.env.OPENCLAW_DICTATION_LIVE === "1";
const model = "gpt-4o-transcribe";
const fixtureKey = "scripted-dictation-fixture";
const sessionKey = "agent:main:scripted-dictation";
let instance: OpenClawTestInstance;
let providerRequests = 0;

async function startReplay() {
  const server = createServer((req, res) => {
    void (async () => {
      if (
        req.method !== "POST" ||
        req.url !== "/v1/audio/transcriptions" ||
        req.headers.authorization !== `Bearer ${fixtureKey}`
      ) {
        res.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(chunk);
      }
      const form = await new Response(Buffer.concat(chunks), {
        headers: { "content-type": req.headers["content-type"] ?? "" },
      }).formData();
      const file = form.get("file");
      if (!(file instanceof File) || form.get("model") !== model) {
        res.writeHead(400).end();
        return;
      }
      const wav = Buffer.from(await file.arrayBuffer());
      let audibleSamples = 0;
      for (let offset = 44; offset + 1 < wav.length; offset += 2) {
        if (Math.abs(wav.readInt16LE(offset)) > 256) {
          audibleSamples++;
        }
      }
      // A reply must depend on speech-sized input, not just a request or silence.
      if (wav.toString("ascii", 0, 4) !== "RIFF" || audibleSamples < 400) {
        res.writeHead(422).end();
        return;
      }
      providerRequests++;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(cassette));
    })().catch(() => res.writeHead(400).end());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Dictation replay endpoint did not bind a TCP port");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

const suite = createControlUiE2eSuite({
  name: "Scripted Control UI dictation",
  startServerBeforeBrowser: true,
  browserLaunchOptions: {
    env: { ...process.env, OPENCLAW_DICTATION_OPENAI_API_KEY: undefined },
    args: [
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      `--use-file-for-fake-audio-capture=${clip}%noloop`,
    ],
  },
  async startServer() {
    const key = live ? process.env.OPENCLAW_DICTATION_OPENAI_API_KEY?.trim() : fixtureKey;
    if (!key) {
      throw new Error("Live dictation needs OPENCLAW_DICTATION_OPENAI_API_KEY");
    }
    const replay = live ? undefined : await startReplay();
    const close = async () => {
      try {
        await instance?.cleanup();
      } finally {
        await replay?.close();
      }
    };
    try {
      instance = await createOpenClawTestInstance({
        name: "scripted-dictation",
        entrypoint: ["dist/index.js"],
        env: {
          OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
          OPENCLAW_SKIP_PROVIDERS: undefined,
          OPENCLAW_NO_RESPAWN: "1",
          VITEST: undefined,
          OPENAI_API_KEY: key,
          OPENCLAW_DICTATION_OPENAI_API_KEY: undefined,
        },
        config: {
          gateway: { controlUi: { enabled: true } },
          discovery: { mdns: { mode: "off" } },
          update: { checkOnStart: false },
          models: {
            catalogRefresh: { enabled: false },
            ...(replay && {
              providers: {
                openai: {
                  baseUrl: replay.baseUrl,
                  request: { allowPrivateNetwork: true },
                  models: [],
                },
              },
            }),
          },
          plugins: { allow: ["openai"], slots: { memory: "none" } },
          tools: {
            media: { models: [{ provider: "openai", model, capabilities: ["audio"] }] },
          },
        },
      });
      await instance.startGateway();
      return { baseUrl: `http://127.0.0.1:${instance.port}/`, close };
    } catch (error) {
      await close();
      throw error;
    }
  },
});

suite.define(() => {
  it("inserts recorded speech into a draft, undoes it, and never sends", () =>
    suite.withPage({ permissions: ["microphone"], serviceWorkers: "block" }, async ({ page }) => {
      const wav = await readFile(clip);
      // Chromium consumes mono PCM16 at the fixture rate; Gateway audio is 8 kHz µ-law.
      const clipFrames = (wav.readUInt32LE(40) / 2 / wav.readUInt32LE(24)) * 8000;
      let audioBytes = 0;
      let sent = 0;
      page.on("websocket", (socket) => {
        socket.on("framesent", ({ payload }) => {
          if (typeof payload !== "string") {
            return;
          }
          const frame = JSON.parse(payload);
          if (frame.method === "talk.session.appendAudio") {
            audioBytes += Buffer.from(frame.params.audioBase64, "base64").length;
          } else if (frame.method === "chat.send" || frame.method === "sessions.dispatch") {
            sent++;
          }
        });
      });
      const draft = "Draft note:";
      await callGateway(instance, "sessions.create", { key: sessionKey, agentId: "main" });
      await pairFixture(page, instance);
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      await waitForControlUiGatewayReady(page);
      const { pane, composer } = chatControls(page);
      await composer.fill(draft);
      await composer.press("End");
      const microphone = pane.getByRole("button", { name: "Start voice input", exact: true });
      await microphone.hover();
      await page.mouse.down();
      try {
        await page.locator(".agent-chat__dictation-phase--listening").waitFor();
      } finally {
        await page.mouse.up();
      }
      await expect.poll(() => audioBytes).toBeGreaterThanOrEqual(clipFrames);
      await pane.getByRole("button", { name: "Stop and keep text", exact: true }).click();
      if (live) {
        const words = (text: string) => text.toLowerCase().match(/[a-z]+/gu);
        await expect
          .poll(async () => words(await composer.inputValue()))
          .toEqual(words(`${draft} ${cassette.text}`));
      } else {
        await expect.poll(() => composer.inputValue()).toBe(`${draft} ${cassette.text}`);
        expect(providerRequests).toBe(1);
      }
      await composer.press("ControlOrMeta+z");
      await expect.poll(() => composer.inputValue()).toBe(draft);
      expect(sent).toBe(0);
    }));
});
