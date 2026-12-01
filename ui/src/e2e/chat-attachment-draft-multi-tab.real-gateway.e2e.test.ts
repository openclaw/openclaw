// Only inference is synthetic; the browser, draft storage, Gateway, and download are real.
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { chromium, type Page } from "playwright";
import { expect, it } from "vitest";
import { ensureGatewayOwnerProfile } from "../../../src/state/user-profiles.ts";
import { reserveTestPortListener } from "../../../src/test-utils/port-claims.ts";
import { writeOpenAiResponsesText } from "../../../test/helpers/openai-responses-sse.ts";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../test/helpers/openclaw-test-instance.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import { storedChatOutboxScopeKey } from "../lib/chat/outbox-store.ts";
import { pairControlUiPage } from "../test-helpers/control-ui-browser-pairing.ts";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { readControlUiE2eDownload } from "../test-helpers/control-ui-e2e-download.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e-session-urls.ts";
import { connectChatGateway, runGatewayCli } from "./chat-real-gateway.test-support.ts";
import { waitForCommittedComposerDraft } from "./settle.test-support.ts";

const shared = "agent:main:field-notes";
const other = "agent:main:equipment";
const discarded = "discarded-map.txt";
const isolated = "equipment-list.txt";
const filename = "field-notes.txt";
const bytes = Buffer.from("Field site alpha\r\nTemperature: 17°C\r\nSample 014\r\n");
const initial = "Draft for the field notes.";
const second = "Equipment draft stays in this conversation.";
const sendText = "Please acknowledge these field notes.";
const acknowledgement = "Field notes received.";
const active = (page: Page) => page.locator('openclaw-chat-pane[aria-hidden="false"]');
const composer = (page: Page) =>
  active(page).getByRole("textbox", { name: "Chat composer", exact: true });
const received = (page: Page) =>
  active(page).locator("p").filter({ hasText: acknowledgement }).first();
const thumbs = (page: Page) => active(page).locator(".chat-attachment-thumb");
const send = (page: Page) =>
  active(page).getByRole("button", { name: "Send message", exact: true });
const sidebar = (page: Page, key: string) =>
  page.locator('.sidebar-recent-session[data-session-key="' + key + '"]');

async function routeReady(page: Page, key: string) {
  await waitForControlUiGatewayReady(page);
  await page.waitForFunction((sessionKey) => {
    const state = window.openclawControlUi?.snapshot();
    return state?.routeReady && state.sessionKey === sessionKey;
  }, key);
  await composer(page).waitFor();
}

async function revisit(page: Page, key: string) {
  await sidebar(page, key).locator("a.sidebar-recent-session__link").click();
  await routeReady(page, key);
}

async function pick(page: Page, file: string) {
  await active(page).getByRole("button", { name: "Add attachment", exact: true }).click();
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.locator('.agent-chat__attach-menu-option[data-value="file"]').click(),
  ]);
  await chooser.setFiles(file);
  await thumbs(page).waitFor();
}

async function committed(page: Page, key: string, text: string | null, filenames: string[]) {
  const scopeKey = storedChatOutboxScopeKey({ sessionKey: key, agentId: "main" });
  await waitForCommittedComposerDraft(page, "chat:v3:" + scopeKey, text, filenames);
}

async function draft(page: Page) {
  return {
    text: await composer(page).inputValue(),
    files: await thumbs(page).locator(".chat-attachment-file__name").allTextContents(),
  };
}

it("refreshes attachment drafts across tabs without letting a sent draft submit twice", async () => {
  const proofRoot = process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR?.trim();
  const artifacts =
    proofRoot && createControlUiE2eArtifactDir("attachment-draft-multi-tab", proofRoot);
  const capture = async (page: Page, name: string) => {
    if (!artifacts) {
      return;
    }
    const frame = await takeControlUiScreenshotFrame(page, active(page), [composer(page)], {
      animations: "disabled",
    });
    await writeFile(path.join(artifacts, name + ".png"), frame.png);
  };
  const evidence: Record<string, unknown> = {};
  const submissions: { tab: string; id: string }[] = [];

  const modelCalls: { model: string; hasPrompt: boolean; hasFile: boolean }[] = [];
  const errors: string[] = [];
  const provider = await reserveTestPortListener({
    offsets: [0],
    createListener: () =>
      createServer((request, response) => {
        if (request.method !== "POST" || request.url !== "/v1/responses") {
          request.resume();
          response.writeHead(404).end();
          return;
        }
        void (async () => {
          try {
            const chunks: Buffer[] = [];
            for await (const chunk of request) {
              chunks.push(Buffer.from(chunk));
            }
            const raw = Buffer.concat(chunks).toString("utf8");
            const { model } = JSON.parse(raw) as { model: string };
            modelCalls.push({
              model,
              hasPrompt: raw.includes(sendText),
              hasFile: raw.includes("Sample 014"),
            });
            writeOpenAiResponsesText(response, {
              text: model === "echo" ? acknowledgement : "Field notes attachment proof",
              messageId: "message-" + modelCalls.length,
              responseId: "response-" + modelCalls.length,
            });
          } catch (error) {
            errors.push(String(error));
            response.writeHead(500).end();
          }
        })();
      }),
  });
  let instance: OpenClawTestInstance | undefined;
  let context: Awaited<ReturnType<typeof chromium.launchPersistentContext>> | undefined;
  let gateway: Awaited<ReturnType<typeof connectChatGateway>> | undefined;
  await runQaGatewayFixture(
    async () => {
      const owner = await createOpenClawTestInstance({
        name: "multitab-drafts",
        entrypoint: ["dist/index.js"],
        env: {
          OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
          VITEST: undefined,
          NO_PROXY: "127.0.0.1,localhost,::1",
          no_proxy: "127.0.0.1,localhost,::1",
        },
        config: {
          gateway: { controlUi: { enabled: true, communityInvite: false } },
          cron: { enabled: false },
          browser: { enabled: false },
          agents: {
            ownership: "explicit",
            defaults: {
              workspace: "${OPENCLAW_WORKSPACE_DIR}",
              model: "draft-fixture/echo",
              utilityModel: "draft-fixture/metadata",
              models: {
                "draft-fixture/echo": { params: { transport: "sse" } },
                "draft-fixture/metadata": { params: { transport: "sse" } },
              },
              modelPolicy: { allow: ["draft-fixture/*"] },
            },
            entries: { main: { identity: { name: "Field Notes Assistant" } } },
          },
          models: {
            catalogRefresh: { enabled: false },
            providers: {
              "draft-fixture": {
                api: "openai-responses",
                apiKey: "synthetic-local-draft-key",
                baseUrl: "http://127.0.0.1:" + provider.claim.port + "/v1",
                request: { allowPrivateNetwork: true },
                models: [
                  { id: "echo", name: "Field Notes" },
                  { id: "metadata", name: "Metadata" },
                ],
              },
            },
          },
          plugins: { allow: ["openai"] },
        },
      });
      instance = owner;
      owner.env.OPENCLAW_WORKSPACE_DIR = owner.state.path("public-workspace");
      const inputPath = (name: string) => owner.state.path(name);
      await Promise.all([
        writeFile(inputPath(discarded), "Discard this routing map.\n"),
        writeFile(inputPath(isolated), "Tripod\nNotebook\n"),
        writeFile(inputPath(filename), bytes),
      ]);
      ensureGatewayOwnerProfile("Field Tester", { env: owner.env });
      await owner.startGateway();
      const client = await connectChatGateway(owner, new AbortController().signal);
      gateway = client;
      for (const [key, label] of [
        [shared, "Field Notes"],
        [other, "Equipment"],
      ] as const) {
        expect((await client.request("sessions.create", { key, label, agentId: "main" })).ok).toBe(
          true,
        );
      }
      const baseUrl = "http://127.0.0.1:" + owner.port + "/";
      const sharedUrl = controlUiSessionUrl(baseUrl, shared);
      const browser = await chromium.launchPersistentContext(
        path.join(owner.state.root, "chromium-profile"),
        {
          locale: "en-US",
          serviceWorkers: "block",
          acceptDownloads: true,
          viewport: { width: 1440, height: 900 },
        },
      );
      context = browser;
      context.setDefaultTimeout(12_000);
      const a = browser.pages()[0] ?? (await browser.newPage());
      const b = await browser.newPage();
      const observe = (tab: string, page: Page) => {
        page.on("websocket", (socket) =>
          socket.on("framesent", ({ payload }) => {
            const frame = JSON.parse(payload.toString());
            if (frame.method === "chat.send") {
              submissions.push({ tab, id: frame.params.idempotencyKey });
            }
          }),
        );
      };
      observe("A", a);
      observe("B", b);
      await pairControlUiPage(a, (args) => runGatewayCli(owner, args));
      await a.goto(sharedUrl);
      await routeReady(a, shared);
      await b.goto(sharedUrl);
      await routeReady(b, shared);
      expect(await draft(b)).toEqual({ text: "", files: [] });
      await a.bringToFront();
      await composer(a).fill(initial);
      await pick(a, inputPath(discarded));
      await committed(a, shared, initial, [discarded]);

      await b.bringToFront();
      await revisit(b, other);
      expect(await draft(b)).toEqual({ text: "", files: [] });
      await composer(b).fill(second);
      await pick(b, inputPath(isolated));
      await committed(b, other, second, [isolated]);
      expect((await draft(a)).files).toEqual([discarded]);
      await revisit(b, shared);
      await expect
        .poll(() => draft(b), { timeout: 3_000 })
        .toEqual({ text: initial, files: [discarded] })
        .catch(() => {});
      evidence.sameSessionRestoredAfterRevisit = await draft(b);
      await capture(b, "01b-b-revisited-staged-draft");
      await b.reload();
      await routeReady(b, shared);
      await expect.poll(() => draft(b)).toEqual({ text: initial, files: [discarded] });

      await a.bringToFront();
      await active(a).locator(".chat-attachment-remove").click();
      await committed(a, shared, initial, []);
      await b.bringToFront();
      await revisit(b, other);
      await expect.poll(() => draft(b)).toEqual({ text: second, files: [isolated] });
      await revisit(b, shared);
      await expect
        .poll(() => draft(b), { timeout: 3_000 })
        .toEqual({ text: initial, files: [] })
        .catch(() => {});
      evidence.removalAfterRevisit = await draft(b);
      await capture(b, "01c-b-revisited-removed-attachment");
      await b.reload();
      await routeReady(b, shared);
      await expect.poll(() => draft(b)).toEqual({ text: initial, files: [] });
      expect(submissions).toEqual([]);

      await a.bringToFront();
      await composer(a).fill(sendText);
      await pick(a, inputPath(filename));
      await committed(a, shared, sendText, [filename]);
      await b.reload();
      await routeReady(b, shared);
      await expect.poll(() => draft(b)).toEqual({ text: sendText, files: [filename] });
      await a.bringToFront();
      await send(a).click();
      await received(a).waitFor();
      await committed(a, shared, null, []);
      expect(submissions[0]?.tab).toBe("A");
      expect(modelCalls.filter((call) => call.model === "echo")).toEqual([
        { model: "echo", hasPrompt: true, hasFile: true },
      ]);
      await b.bringToFront();
      await received(b).waitFor();
      evidence.sameOpenTabAfterSend = await draft(b);

      const downloadAction = { name: "Download " + filename, exact: true };
      const downloadLink = active(b)
        .getByRole("link", downloadAction)
        .or(active(b).getByRole("button", downloadAction));
      await downloadLink.focus();
      const [download] = await Promise.all([b.waitForEvent("download"), downloadLink.click()]);
      expect(new URL(download.url()).origin).toBe(new URL(baseUrl).origin);
      expect(download.suggestedFilename()).toBe(filename);
      expect(await readControlUiE2eDownload(download)).toEqual(bytes);
      if (artifacts) {
        await download.saveAs(path.join(artifacts, "downloaded-" + filename));
      }

      // Settle the real delivery before trying the ordinary send affordance on the other document.
      if (await send(b).isEnabled()) {
        await send(b).click();
        // Wait for either the safe draft clear or proof that this browser attempted a second send.
        await expect
          .poll(async () => submissions.length > 1 || (await draft(b)).files.length === 0)
          .toBe(true);
      }
      const probeHistory = async (key: string) => {
        const reply = await client.request("chat.history", { sessionKey: key, limit: 30 });
        const messages = reply.messages as Record<string, unknown>[];
        return messages
          .filter((message) => message.role === "user")
          .map((message) => ({
            identity: message["__openclaw"],
            content: message.content,
          }));
      };
      if (submissions.length > 1) {
        await expect.poll(async () => (await probeHistory(shared)).length).toBe(2);
      }
      evidence.afterSecondSendAction = await draft(b);
      await capture(b, "02b-b-after-stale-send-action");
      evidence.historyShared = await probeHistory(shared);
      expect.soft(evidence.historyShared).toMatchObject([
        {
          content: sendText,
          identity: {
            media: [{ fileName: filename, contentType: "text/plain", sizeBytes: bytes.length }],
          },
        },
      ]);
      evidence.historyOther = await probeHistory(other);
      expect(evidence.historyOther).toEqual([]);
      await b.reload();
      await routeReady(b, shared);
      await received(b).waitFor();
      await expect.poll(() => draft(b)).toEqual({ text: "", files: [] });
      evidence.afterSendReload = await draft(b);
      await capture(b, "03-b-reloaded-after-send");
      await revisit(b, other);
      await expect.poll(() => draft(b)).toEqual({ text: second, files: [isolated] });
      evidence.otherAfterSend = await draft(b);
      expect
        .soft(evidence.sameSessionRestoredAfterRevisit)
        .toEqual({ text: initial, files: [discarded] });
      expect.soft(evidence.removalAfterRevisit).toEqual({ text: initial, files: [] });
      expect(evidence.afterSecondSendAction).toEqual({ text: "", files: [] });
      expect(
        submissions,
        "A retired draft must not produce a second chat.send from B",
      ).toHaveLength(1);
      expect(modelCalls.filter((call) => call.model === "echo")).toHaveLength(1);
    },
    async () => {
      if (artifacts && instance) {
        await writeFile(
          path.join(artifacts, "observations.json"),
          JSON.stringify({ ...evidence, submissions, modelCalls, errors }, null, 2) + "\n",
        );
        const logs = instance
          .logs()
          .replaceAll(instance.gatewayToken, "[test-token]")
          .replaceAll(instance.hookToken, "[test-token]");
        await writeFile(path.join(artifacts, "gateway.log"), logs);
      }
    },
    () => context?.close(),
    () => gateway?.stopAndWait(),
    () => instance?.cleanup(),
    async () => {
      const shutdown = provider.releaseListener();
      provider.listener.closeAllConnections();
      await shutdown;
    },
    provider.claim.release,
  );
}, 150_000);
