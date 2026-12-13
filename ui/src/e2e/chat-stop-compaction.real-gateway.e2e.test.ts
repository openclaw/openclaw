import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import { expect, it } from "vitest";
import { reserveTestPortListener } from "../../../src/test-utils/port-claims.js";
import { isCompactionSummaryRequest } from "../../../test/helpers/compaction-summary-request.ts";
import { writeOpenAiResponsesText } from "../../../test/helpers/openai-responses-sse.ts";
import type { OpenClawTestInstance } from "../../../test/helpers/openclaw-test-instance.ts";
import { createDeferred, withinTest } from "../../../test/helpers/promise.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e.ts";
import { createBackgroundWorkInstance } from "./background-work.real-gateway.test-support.ts";
import { assertServedUi, chatControls, pairFixture } from "./chat-lifecycle.test-support.ts";
import { callGateway } from "./chat-real-gateway.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

const sessionKey = "agent:main:stop-compaction";

/** Chat turns answer at once; the compaction summary request stays open until the client leaves. */
async function startCompactionProvider() {
  const held = createDeferred();
  const closed = createDeferred();
  const failure = createDeferred<never>();
  void failure.promise.catch(() => {});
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
          const chunks: Buffer[] = [];
          request.on("data", (chunk: Buffer) => chunks.push(chunk));
          await once(request, "end");
          if (!isCompactionSummaryRequest(Buffer.concat(chunks).toString("utf8"))) {
            writeOpenAiResponsesText(response, { text: "Done.", messageId: "m", responseId: "r" });
            return;
          }
          response.on("close", () => closed.resolve());
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.flushHeaders();
          held.resolve();
        })().catch((error: unknown) => {
          failure.reject(error);
          response.destroy();
        });
      }),
  });
  return {
    port: reserved.claim.port,
    held: (signal: AbortSignal) =>
      withinTest(Promise.race([held.promise, failure.promise]), signal),
    closed: (signal: AbortSignal) => withinTest(closed.promise, signal),
    async stop() {
      await runQaGatewayFixture(
        async () => {
          reserved.listener.closeAllConnections();
          await reserved.releaseListener();
        },
        () => reserved.claim.release(),
      );
    },
  };
}

let instance: OpenClawTestInstance;
let provider: Awaited<ReturnType<typeof startCompactionProvider>>;
const suite = createControlUiE2eSuite({
  name: "Composer Stop ends a manual compaction through a real Gateway",
  startServerBeforeBrowser: true,
  async startServer() {
    await fs.access("dist/control-ui/index.html");
    provider = await startCompactionProvider();
    const cleanup = () =>
      runQaGatewayFixture(
        () => instance?.cleanup(),
        () => provider.stop(),
      );
    try {
      instance = await createBackgroundWorkInstance(provider.port);
      await instance.startGateway();
      return { baseUrl: `http://127.0.0.1:${instance.port}/`, close: cleanup };
    } catch (error) {
      return runQaGatewayFixture(async () => {
        throw error;
      }, cleanup);
    }
  },
});

suite.define(() => {
  it(
    "stops /compact from the composer and says it stopped, not failed",
    (test) =>
      suite.runScenario(test, {
        retainedState: () => instance.stateDir,
        run: (signal) =>
          suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
            await callGateway(instance, "sessions.create", {
              key: sessionKey,
              agentId: "main",
              label: "Stopped compaction",
            });
            await pairFixture(page, instance);
            await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
            await waitForControlUiGatewayReady(page);
            const { pane, composer, send, stop } = chatControls(page);
            await composer.waitFor();
            await assertServedUi(page, suite.server.baseUrl);
            const replies = pane
              .locator(".chat-group.assistant .chat-bubble")
              .getByText("Done.", { exact: true });
            for (const [index, turn] of ["one", "two", "three"].entries()) {
              await composer.fill(`Seed ${turn} ${"x".repeat(2_000)}`);
              await send.click();
              await expect.poll(() => replies.count()).toBe(index + 1);
            }

            await composer.fill("/compact");
            await send.click();
            await provider.held(signal);
            await stop.click();
            await provider.closed(signal);
            await pane.getByText("Stopped before compaction finished.").waitFor();
            await stop.waitFor({ state: "hidden" });
            expect(await pane.getByText("Couldn’t compact this session").count()).toBe(0);
          }),
      }),
    180000,
  );
});
