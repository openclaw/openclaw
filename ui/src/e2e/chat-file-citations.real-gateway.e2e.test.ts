import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { text as readText } from "node:stream/consumers";
import { expect, it } from "vitest";
import { reserveTestPortListener } from "../../../src/test-utils/port-claims.js";
import { writeOpenAiResponsesText } from "../../../test/helpers/openai-responses-sse.ts";
import type { OpenClawTestInstance } from "../../../test/helpers/openclaw-test-instance.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { chatControls, pairFixture } from "./chat-lifecycle.test-support.ts";
import { createChatGatewayInstance } from "./chat-real-gateway.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

const prompt = "Add the stack entry, check the ops notes, and send me the export.";
const closing = "Here is the export you asked for:";
const fixtureKey = "synthetic-file-citation-key";
let instance: OpenClawTestInstance;
let reply = "";

const suite = createControlUiE2eSuite({
  name: "Inline file citations and a standalone download through a real Gateway",
  startServerBeforeBrowser: true,
  async startServer() {
    const provider = await reserveTestPortListener({
      offsets: [0],
      createListener: () =>
        createServer((request, response) => {
          const respond = async () => {
            const body = await readText(request);
            if (request.method !== "POST" || request.url !== "/v1/responses") {
              response.writeHead(404).end();
              return;
            }
            const title = body.includes("Generate a concise session title");
            writeOpenAiResponsesText(response, {
              text: title ? "File citations" : reply,
              messageId: title ? "citation-title-message" : "citation-message",
              responseId: title ? "citation-title-response" : "citation-response",
            });
          };
          void respond().catch((error: unknown) => {
            response.destroy(error instanceof Error ? error : new Error(String(error)));
          });
        }),
    });
    const cleanup = () =>
      runQaGatewayFixture(
        () => instance?.cleanup(),
        async () => {
          provider.listener.closeAllConnections();
          await provider.releaseListener();
        },
        () => provider.claim.release(),
      );
    try {
      instance = await createChatGatewayInstance({
        name: "file-citations",
        provider: "citation-fixture",
        identity: "Citation fixture",
        model: "echo",
        apiKey: fixtureKey,
        baseUrl: `http://127.0.0.1:${provider.claim.port}/v1`,
        models: [{ id: "echo", name: "Echo" }],
        defaults: { workspace: "${OPENCLAW_WORKSPACE_DIR}" },
      });
      const workspace = instance.state.path("citation-workspace");
      instance.env.OPENCLAW_WORKSPACE_DIR = workspace;
      await mkdir(workspace, { recursive: true });
      const file = (name: string) => `file://${path.join(workspace, name)}`;
      await writeFile(path.join(workspace, "stack.toml"), "[app]\nname = 'proof'\n");
      await writeFile(path.join(workspace, "OPS.md"), "# Ops\n");
      await writeFile(path.join(workspace, "export.csv"), "order,units\nA-1,40\n");
      reply = [
        `Added the entry to [stack.toml](${file("stack.toml")}) and checked [OPS.md](${file("OPS.md")}).`,
        closing,
        `[Download export.csv](${file("export.csv")})`,
      ].join("\n\n");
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
    "keeps inline citations in the reply and attaches only the standalone download",
    (test) =>
      suite.runScenario(test, {
        retainedState: () => instance.stateDir,
        run: () =>
          suite.withPage(
            { ...createControlUiE2eContextOptions(), viewport: { width: 1280, height: 900 } },
            async ({ page }) => {
              await pairFixture(page, instance);
              await page.goto(`${suite.server.baseUrl}new`);
              await waitForControlUiGatewayReady(page);
              await page.locator(".new-session-page__message").fill(prompt);
              await page.getByRole("button", { name: "Start session", exact: true }).click();
              const { pane } = chatControls(page);
              const bubble = pane
                .locator(".chat-group.assistant .chat-bubble")
                .filter({ hasText: closing })
                .last();
              await bubble.getByText(closing, { exact: true }).waitFor({ timeout: 60_000 });
              const cards = bubble.locator(".chat-assistant-attachment-card");
              await cards.filter({ hasText: "export.csv" }).first().waitFor({ timeout: 30_000 });

              const body = (await page.locator("body").textContent()) ?? "";
              for (const value of [instance.gatewayToken, instance.stateDir, fixtureKey]) {
                expect(body.includes(value)).toBe(false);
              }
              const frame = await takeControlUiScreenshotFrame(page, bubble, [bubble], {
                animations: "disabled",
                scrollTo: bubble,
                elements: [bubble],
              });
              await writeFile(path.join(suite.artifactDir, "file-citations.png"), frame.png);
              await writeFile(
                path.join(suite.artifactDir, "file-citations-message.png"),
                frame.elements[0]!.png,
              );

              const prose = bubble.locator(".chat-text p").filter({ hasText: "Added the entry" });
              await expect
                .poll(() => prose.textContent())
                .toBe("Added the entry to stack.toml and checked OPS.md.");
              expect(await prose.getByRole("link", { name: "stack.toml" }).count()).toBe(1);
              expect(await prose.getByRole("link", { name: "OPS.md" }).count()).toBe(1);
              expect(await bubble.textContent()).not.toContain("attachment allowlist");
              expect(await cards.count()).toBe(1);
              expect(await cards.filter({ hasText: "export.csv" }).count()).toBe(1);
            },
          ),
      }),
    240_000,
  );
});
