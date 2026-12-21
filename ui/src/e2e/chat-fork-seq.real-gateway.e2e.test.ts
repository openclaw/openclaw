import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import type { Page } from "playwright-core";
import { describe, expect, it } from "vitest";
import { ensureGatewayOwnerProfile } from "../../../src/state/user-profiles.js";
import { reserveTestPortListener } from "../../../src/test-utils/port-claims.js";
import { writeOpenAiResponsesText } from "../../../test/helpers/openai-responses-sse.ts";
import type { OpenClawTestInstance } from "../../../test/helpers/openclaw-test-instance.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e.ts";
import { assertServedUi, chatControls, pairFixture } from "./chat-lifecycle.test-support.ts";
import { callGateway, createChatGatewayInstance } from "./chat-real-gateway.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const answers: Record<string, string> = {
  "Plan A": "Plan A ready.",
  "Plan B": "Plan B ready.",
  "Plan C": "Plan C ready.",
};
const markers = ["Plan A", "Plan A ready.", "Plan B", "Plan B ready.", "Plan C", "Plan C ready."];

function lastPrompt(input: unknown): string {
  const items = Array.isArray(input) ? (input as Record<string, unknown>[]) : [];
  const text = items
    .filter((item) => item.role === "user")
    .map((item) => JSON.stringify(item.content))
    .join("\n");
  const found = Object.keys(answers)
    .map((key) => ({ key, at: text.lastIndexOf(key) }))
    .filter(({ at }) => at >= 0)
    .toSorted((left, right) => right.at - left.at)[0];
  return found?.key ?? text;
}

async function startProvider() {
  const prompts: string[] = [];
  const reserved = await reserveTestPortListener({
    offsets: [0],
    createListener: () =>
      createServer((request, response) => {
        void (async () => {
          if (request.method !== "POST" || request.url !== "/v1/responses") {
            request.resume();
            response.writeHead(404).end();
            return;
          }
          const body = JSON.parse((await buffer(request)).toString()) as { input?: unknown };
          const prompt = lastPrompt(body.input);
          prompts.push(prompt);
          writeOpenAiResponsesText(response, {
            text: answers[prompt] ?? "Unexpected prompt.",
            messageId: `message_${prompts.length}`,
            responseId: `response_${prompts.length}`,
          });
        })().catch(() => response.destroy());
      }),
  });
  return {
    port: reserved.claim.port,
    prompts,
    async close() {
      reserved.listener.closeAllConnections();
      await reserved.releaseListener();
      await reserved.claim.release();
    },
  };
}

type LiveFrame = { messageId?: string; messageSeq?: number; seq?: number; positioned: boolean };

async function captureMessageFrames(page: Page, port: number) {
  const frames: LiveFrame[] = [];
  await page.routeWebSocket(`ws://127.0.0.1:${port}/**`, (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      const frame = JSON.parse(message.toString()) as {
        type?: string;
        event?: string;
        payload?: Record<string, unknown>;
      };
      if (frame.type === "event" && frame.event === "session.message" && frame.payload) {
        const meta = (
          frame.payload.message as Record<string, Record<string, unknown>> | undefined
        )?.["__openclaw"];
        frames.push({
          messageId: frame.payload.messageId as string | undefined,
          messageSeq: frame.payload.messageSeq as number | undefined,
          seq: meta?.seq as number | undefined,
          positioned: meta?.transcriptPosition !== undefined,
        });
      }
      socket.send(message);
    });
  });
  return frames;
}

async function watchRenderedOrder(page: Page) {
  await page.addInitScript((names: string[]) => {
    const snapshots: string[][] = [];
    (globalThis as { forkOrderSnapshots?: string[][] }).forkOrderSnapshots = snapshots;
    const record = () => {
      const pane = document.querySelector("openclaw-chat-pane.chat-pane-cache__pane--active");
      if (!pane) {
        return;
      }
      const texts: string[] = [];
      for (const group of pane.querySelectorAll(".chat-group")) {
        const text = (group.textContent ?? "").trim();
        const match = names
          .filter((name) => text.includes(name))
          .toSorted((left, right) => right.length - left.length)[0];
        if (match) {
          texts.push(match);
        }
      }
      const last = snapshots.at(-1);
      if (!last || last.join("\n") !== texts.join("\n")) {
        snapshots.push(texts);
      }
    };
    new MutationObserver(record).observe(document, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  }, markers);
  return async () =>
    (await page.evaluate(
      () => (globalThis as { forkOrderSnapshots?: string[][] }).forkOrderSnapshots ?? [],
    )) as string[][];
}

type HistoryMessage = { content?: unknown; ["__openclaw"]?: { id?: string; seq?: number } };

async function readHistory(instance: OpenClawTestInstance, sessionKey: string) {
  return (
    JSON.parse(await callGateway(instance, "chat.history", { sessionKey, limit: 50 })) as {
      messages: HistoryMessage[];
    }
  ).messages;
}

function marker(message: HistoryMessage): string | undefined {
  const text = JSON.stringify(message.content);
  return markers
    .filter((name) => text.includes(name))
    .toSorted((left, right) => right.length - left.length)[0];
}

function isOrderedLike(snapshot: string[], expected: string[]): boolean {
  let cursor = 0;
  for (const text of snapshot) {
    const at = expected.indexOf(text, cursor);
    if (at < 0) {
      return false;
    }
    cursor = at + 1;
  }
  return true;
}

describe("edit and regenerate publication order through a real Gateway", () => {
  let instance: OpenClawTestInstance;
  let provider: Awaited<ReturnType<typeof startProvider>>;
  const suite = createControlUiE2eSuite({
    name: "Chat fork seq real Gateway",
    startServerBeforeBrowser: true,
    async startServer() {
      provider = await startProvider();
      const close = () =>
        runQaGatewayFixture(
          () => instance?.cleanup(),
          () => provider.close(),
        );
      try {
        instance = await createChatGatewayInstance({
          name: "chat-fork-seq",
          provider: "fork-fixture",
          identity: "Project assistant",
          model: "local",
          apiKey: "synthetic-fork-fixture-key",
          baseUrl: `http://127.0.0.1:${provider.port}/v1`,
          models: [{ id: "local", name: "Local synthetic inference" }],
          config: {
            update: { checkOnStart: false },
            tools: { profile: "minimal", codeMode: false, toolSearch: false },
          },
        });
        ensureGatewayOwnerProfile("Synthetic Viewer", { env: instance.env });
        await instance.startGateway();
        return { baseUrl: `http://127.0.0.1:${instance.port}/`, close };
      } catch (error) {
        return runQaGatewayFixture(async (): Promise<never> => {
          throw error;
        }, close);
      }
    },
  });

  suite.define(() => {
    it("places edited and regenerated turns where history puts them", (test) =>
      suite.runScenario(test, {
        retainedState: () => instance.stateDir,
        run: () =>
          suite.withPage(
            { viewport: { width: 1280, height: 900 }, locale: "en-US", serviceWorkers: "block" },
            async ({ page }) => {
              const frames = await captureMessageFrames(page, instance.port);
              const snapshots = await watchRenderedOrder(page);
              const sessionKey = "agent:main:fork-seq";
              await page.addInitScript(() =>
                localStorage.setItem(
                  "openclaw:control-ui:community-invite:v3",
                  JSON.stringify({ dismissedAtMs: 1770000000000 }),
                ),
              );
              await callGateway(instance, "sessions.create", {
                key: sessionKey,
                agentId: "main",
                label: "Plans",
              });
              await pairFixture(page, instance);
              await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
              await waitForControlUiGatewayReady(page);
              await assertServedUi(page, suite.server.baseUrl);
              const { pane, composer, send, stop } = chatControls(page);
              const turn = async (prompt: string) => {
                await composer.fill(prompt);
                await send.click();
                await pane
                  .getByRole("paragraph")
                  .filter({ hasText: answers[prompt] })
                  .last()
                  .waitFor();
                await stop.waitFor({ state: "detached" });
              };
              const entryId = async (text: string) => {
                const found = (await readHistory(instance, sessionKey)).findLast(
                  (message) => marker(message) === text,
                );
                expect(found?.["__openclaw"]?.id, `history entry for ${text}`).toBeTruthy();
                return found!["__openclaw"]!.id!;
              };
              const settle = async (stage: string, expected: string[]) => {
                await expect
                  .poll(
                    async () =>
                      (await readHistory(instance, sessionKey))
                        .map(marker)
                        .filter((text): text is string => text !== undefined),
                    { timeout: 15_000 },
                  )
                  .toEqual(expected);
                const history = await readHistory(instance, sessionKey);
                await expect
                  .poll(async () => (await snapshots()).at(-1), { timeout: 15_000 })
                  .toEqual(expected);
                await page.screenshot({ path: path.join(suite.artifactDir, `${stage}.png`) });
                return history.map((message) => ({
                  text: marker(message),
                  id: message["__openclaw"]?.id,
                  seq: message["__openclaw"]?.seq,
                }));
              };

              await turn("Plan A");
              await turn("Plan B");
              const before = frames.length;
              await callGateway(instance, "sessions.rewind", {
                sessionKey,
                entryId: await entryId("Plan B"),
              });
              await turn("Plan C");
              const edited = await settle("edit", [
                "Plan A",
                "Plan A ready.",
                "Plan C",
                "Plan C ready.",
              ]);
              const editFrames = frames.slice(before);

              const beforeRegenerate = frames.length;
              await callGateway(instance, "sessions.rewind", {
                sessionKey,
                entryId: await entryId("Plan C"),
              });
              await turn("Plan C");
              const regenerated = await settle("regenerate", [
                "Plan A",
                "Plan A ready.",
                "Plan C",
                "Plan C ready.",
              ]);
              const regenerateFrames = frames.slice(beforeRegenerate);

              const allSnapshots = await snapshots();
              const misordered = allSnapshots.filter(
                (snapshot) =>
                  !isOrderedLike(snapshot, [
                    "Plan A",
                    "Plan A ready.",
                    "Plan B",
                    "Plan B ready.",
                  ]) &&
                  !isOrderedLike(snapshot, ["Plan A", "Plan A ready.", "Plan C", "Plan C ready."]),
              );
              await writeFile(
                path.join(suite.artifactDir, "fork-seq.json"),
                JSON.stringify(
                  { edited, regenerated, editFrames, regenerateFrames, allSnapshots, misordered },
                  null,
                  2,
                ),
              );
              console.log(
                `FORKSEQ ${JSON.stringify({ edited, regenerated, editFrames, regenerateFrames, misordered })}`,
              );
              expect(misordered).toEqual([]);
              for (const [settled, live] of [
                [edited, editFrames],
                [regenerated, regenerateFrames],
              ] as const) {
                expect(settled.map((entry) => entry.seq)).toEqual(
                  settled.map((_, index) => settled[0]!.seq! + index),
                );
                for (const entry of settled.slice(2)) {
                  const published = live.filter((frame) => frame.messageId === entry.id);
                  expect(published.length, `live frame for ${entry.text}`).toBeGreaterThan(0);
                  for (const frame of published) {
                    for (const seq of [frame.messageSeq, frame.seq]) {
                      if (seq !== undefined) {
                        expect(seq, `live seq for ${entry.text}`).toBe(entry.seq);
                      }
                    }
                  }
                  expect(
                    published.some((frame) => frame.messageSeq !== undefined),
                    `a live seq for ${entry.text}`,
                  ).toBe(true);
                }
                const reply = settled.at(-1)!;
                expect(live.findLast((frame) => frame.messageId === reply.id)).toMatchObject({
                  messageSeq: reply.seq,
                  positioned: true,
                });
              }
            },
          ),
      }));
  });
});
