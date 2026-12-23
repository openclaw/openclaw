import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { storedChatOutboxScopeKey } from "../lib/chat/outbox-store-scope.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { rasterizeProofAnnotations } from "../test-helpers/proof-annotations.ts";
import {
  dispatchOpenAiTalkEvent,
  installOpenAiTalkFixture,
  videoTalkCatalog,
} from "./browser-talk-start-stop.fixtures.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { catalog } from "./native-plugin-ui.test-support.ts";
import { waitForCommittedComposerDraft } from "./settle.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Plugin dock context attachment",
  browserLaunchOptions: {
    args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
  },
});
const pageOptions = { locale: "en-US", viewport: { width: 1280, height: 860 } };
const card = { page: "proof", title: "Welcome email", detail: { cardId: "card-1" } };
const replacementCard = { ...card, title: "Replacement email", detail: { cardId: "card-2" } };
const pluginModule = (sessionKey: string) => `export default {
  id: "ui-fixture",
  activate(host) {
    host.ui.registerPage({id: "proof", label: "UI fixture", mount(container, context) {
      for (const [label, reference] of [["Open card", ${JSON.stringify(card)}], ["Open replacement card", ${JSON.stringify(replacementCard)}]]) {
        const open = document.createElement("button");
        open.textContent = label;
        open.onclick = () => context.host.dock.openSession({
          sessionKey: ${JSON.stringify(sessionKey)}, agentId: "main", label: "Card chat", context: reference,
        });
        container.append(open);
      }
    }});
  },
};`;

const gatewayOptions = {
  featureMethods: [
    ...defaultControlUiFeatureMethods,
    "plugins.controlUi.list",
    "plugins.controlUi.report",
  ],
  methodResponses: {
    "plugins.controlUi.list": catalog("one"),
    "plugins.controlUi.report": { ok: true },
  },
};

suite.define(() => {
  it("sends the plugin reference once through browser Realtime Talk and restores a refused handoff", async () => {
    await suite.withPage(
      { locale: "en-US", viewport: { width: 1280, height: 860 }, permissions: ["microphone"] },
      async ({ page }) => {
        const gateway = await installMockGateway(page, {
          ...gatewayOptions,
          deferredMethods: ["talk.client.toolCall"],
          methodResponses: {
            ...gatewayOptions.methodResponses,
            "talk.catalog": videoTalkCatalog("openai"),
            "talk.client.create": {
              provider: "openai",
              transport: "webrtc",
              clientSecret: "synthetic-key",
              voiceSessionId: "voice-context-proof",
            },
          },
        });
        await installOpenAiTalkFixture(page);
        await page.route("**/__openclaw__/plugins/control-ui/ui-fixture/*/index.js", (route) =>
          route.fulfill({
            status: 200,
            contentType: "text/javascript",
            body: pluginModule("agent:main:main"),
          }),
        );
        await page.goto(`${suite.server.baseUrl}plugin?plugin=ui-fixture&id=proof`);
        await page.getByRole("button", { name: "Open card", exact: true }).click();
        const dock = page.locator("openclaw-assistant-panel");
        const chip = dock.locator(".chat-attachment-thumb", { hasText: card.title });
        await chip.waitFor();
        const talk = dock.getByRole("button", { name: "Tap to talk", exact: true });
        await expect.poll(() => talk.isEnabled()).toBe(true);
        await talk.click();
        await gateway.waitForRequest("talk.client.create");
        await expect
          .poll(() =>
            page.evaluate(() =>
              Boolean(
                (
                  window as Window & {
                    openclawVideoTalkE2e?: { peer: { remoteDescription: unknown } };
                  }
                ).openclawVideoTalkE2e?.peer.remoteDescription,
              ),
            ),
          )
          .toBe(true);
        let sequence = 0;
        const speak = async () => {
          const id = String(++sequence);
          const before = (await gateway.getRequests("talk.client.toolCall")).length;
          await dispatchOpenAiTalkEvent(page, {
            type: "input_audio_buffer.speech_started",
            item_id: id,
          });
          await dispatchOpenAiTalkEvent(page, {
            type: "input_audio_buffer.committed",
            item_id: id,
          });
          await dispatchOpenAiTalkEvent(page, {
            type: "conversation.item.input_audio_transcription.completed",
            item_id: id,
            transcript: "Draft a reply to the attached item.",
          });
          await dispatchOpenAiTalkEvent(page, { type: "response.created", response: { id } });
          await dispatchOpenAiTalkEvent(page, {
            type: "response.done",
            response: {
              id,
              status: "completed",
              output: [
                {
                  type: "function_call",
                  call_id: id,
                  name: "openclaw_agent_consult",
                  arguments: JSON.stringify({ question: "Draft a reply to the attached item." }),
                },
              ],
            },
          });
          return (await gateway.waitForRequest("talk.client.toolCall", { after: before })).params;
        };
        expect(await speak()).toMatchObject({ workContext: card });
        await chip.waitFor({ state: "detached" });
        await gateway.rejectDeferred("talk.client.toolCall", {
          code: "INVALID_REQUEST",
          message: "Synthetic refusal",
        });
        await chip.waitFor();
        await gateway.deferNext("talk.client.toolCall");
        expect(await speak()).toMatchObject({ workContext: card });
        await chip.waitFor({ state: "detached" });
        await gateway.resolveDeferred("talk.client.toolCall", {
          runId: "voice-reference-run",
          agentId: "main",
          agentSessionKey: "agent:main:main",
          idempotencyKey: "voice-reference-run",
        });
        await gateway.emitGatewayEvent("chat", {
          runId: "voice-reference-run",
          sessionKey: "agent:main:main",
          state: "final",
          message: { role: "assistant", content: [{ type: "text", text: "Reply prepared." }] },
        });
        expect(await speak()).not.toHaveProperty("workContext");
        await page.getByRole("button", { name: "Open card", exact: true }).click();
        await chip.getByRole("button", { name: `Remove ${card.title}`, exact: true }).click();
        expect(await speak()).not.toHaveProperty("workContext");
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        await page.getByRole("button", { name: "Open card", exact: true }).click();
        await chip.waitFor();
        await gateway.deferNext("talk.client.toolCall");
        expect(await speak()).toMatchObject({ workContext: card });
        const refusedCallId = String(sequence);
        await chip.waitFor({ state: "detached" });
        await page.getByRole("button", { name: "Open replacement card", exact: true }).click();
        const replacement = dock.locator(".chat-attachment-thumb", {
          hasText: replacementCard.title,
        });
        await replacement.waitFor();
        await replacement
          .getByRole("button", { name: `Remove ${replacementCard.title}`, exact: true })
          .press("Enter");
        await replacement.waitFor({ state: "detached" });
        await gateway.rejectDeferred("talk.client.toolCall", {
          code: "INVALID_REQUEST",
          message: "Consult refused after replacing and removing the reference",
        });
        await page.waitForFunction((callId) => {
          const sent = (
            window as Window & {
              openclawVideoTalkE2e?: {
                peer: { channel: { sent: { type: string; item?: { call_id?: string } }[] } };
              };
            }
          ).openclawVideoTalkE2e?.peer.channel.sent;
          return sent?.some(
            (event) => event.type === "conversation.item.create" && event.item?.call_id === callId,
          );
        }, refusedCallId);
        expect(await speak()).not.toHaveProperty("workContext");
        expect(await dock.locator(".chat-attachment-thumb").count()).toBe(0);
        const composer = dock.locator(".agent-chat__input");
        for (const width of [1280, 400]) {
          const frame = await takeControlUiScreenshotFrame(page, composer, [], {
            animations: "disabled",
            viewport: { width, height: 860 },
          });
          await writeFile(
            path.join(suite.artifactDir, `removed-replacement-${width}.png`),
            frame.png,
          );
        }
        await page.setViewportSize(pageOptions.viewport);
        await page.getByRole("button", { name: "Open card", exact: true }).click();
        await chip.waitFor();
        await gateway.deferNext("talk.client.toolCall");
        expect(await speak()).toMatchObject({ workContext: card });
        await chip.waitFor({ state: "detached" });
        await dock.getByRole("button", { name: "Stop voice input", exact: true }).click();
        await gateway.rejectDeferred("talk.client.toolCall", {
          code: "INVALID_REQUEST",
          message: "Consult refused after End Talk",
        });
        await chip.waitFor();
      },
    );
  });

  it("attaches a plugin reference to the dock composer for one accepted send", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        ...gatewayOptions,
        deferredMethods: ["chat.send"],
      });
      await page.route("**/__openclaw__/plugins/control-ui/ui-fixture/*/index.js", (route) =>
        route.fulfill({
          status: 200,
          contentType: "text/javascript",
          body: pluginModule("agent:main:main"),
        }),
      );
      await page.goto(`${suite.server.baseUrl}plugin?plugin=ui-fixture&id=proof`);
      const dock = page.locator("openclaw-assistant-panel");
      const composer = dock.locator(".agent-chat__input");
      const textarea = composer.locator("textarea").first();
      await page.getByRole("button", { name: "Talk to your Home agent", exact: true }).click();
      await textarea.waitFor();
      await page.getByRole("button", { name: "Open card", exact: true }).click();
      const chip = composer.locator(".chat-attachment-thumb", { hasText: card.title });
      await chip.waitFor();
      expect(await textarea.evaluate((element) => document.activeElement === element)).toBe(true);
      expect(await dock.getByText("Working on:").count()).toBe(0);
      expect(await chip.locator(".chat-attachment-preview-icon svg").count()).toBe(1);
      const frame = await takeControlUiScreenshotFrame(page, composer, [chip], {
        elements: [chip],
        animations: "disabled",
      });
      await writeFile(path.join(suite.artifactDir, "after-clean.png"), frame.png);
      await writeFile(
        path.join(suite.artifactDir, "after-annotated.png"),
        await rasterizeProofAnnotations(suite.browser, {
          viewport: page.viewportSize()!,
          scale: await page.evaluate(() => window.devicePixelRatio),
          image: frame.png,
          annotations: [
            {
              kind: "outline",
              rect: frame.elements[0]!.bounds,
              text: "Card attached for the next message",
              labelAt: { x: frame.elements[0]!.bounds.x, y: frame.elements[0]!.bounds.y - 70 },
              color: "#2563EB",
            },
          ],
        }),
      );

      const send = dock.getByRole("button", { name: "Send message", exact: true });
      expect((await send.isVisible()) && (await send.isEnabled())).toBe(false);
      const sendAndWait = async (text: string, submit = () => send.click()) => {
        const count = (await gateway.getRequests("chat.send")).length;
        await textarea.fill(text);
        await submit();
        return (await gateway.waitForRequest("chat.send", { after: count })).params;
      };
      expect(await sendAndWait("Draft a reply", () => textarea.press("Enter"))).toMatchObject({
        message: "Draft a reply",
        workContext: card,
      });
      await chip.waitFor({ state: "detached" });
      expect(await textarea.inputValue()).toBe("");
      await gateway.rejectDeferred("chat.send", { code: "INVALID_REQUEST", message: "Refused." });
      const retried = (await gateway.getRequests("chat.send")).length;
      await dock.getByText("Retry", { exact: true }).click();
      expect((await gateway.waitForRequest("chat.send", { after: retried })).params).toMatchObject({
        message: "Draft a reply",
        workContext: card,
      });
      expect(await sendAndWait("Thanks")).not.toHaveProperty("workContext");
      await page.getByRole("button", { name: "Open card", exact: true }).click();
      await chip.getByRole("button", { name: `Remove ${card.title}`, exact: true }).click();
      await chip.waitFor({ state: "detached" });
      expect(await sendAndWait("Without the card")).not.toHaveProperty("workContext");
    });
  });

  it("adds the reference to a saved dock draft after a reload", async () => {
    await suite.withPage(pageOptions, async ({ page }) => {
      await installMockGateway(page, gatewayOptions);
      await page.route("**/__openclaw__/plugins/control-ui/ui-fixture/*/index.js", (route) =>
        route.fulfill({
          status: 200,
          contentType: "text/javascript",
          body: pluginModule("agent:main:card"),
        }),
      );
      const pluginUrl = `${suite.server.baseUrl}plugin?plugin=ui-fixture&id=proof`;
      const openCard = () => page.getByRole("button", { name: "Open card", exact: true }).click();
      const dock = page.locator("openclaw-assistant-panel");
      const chips = dock.locator(".agent-chat__input .chat-attachment-thumb");
      await page.goto(pluginUrl);
      await openCard();
      await chips.filter({ hasText: card.title }).waitFor();
      await dock.locator(".agent-chat__file-input").setInputFiles({
        name: "brief.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("Saved with the draft."),
      });
      const scopeKey = `chat:v3:${storedChatOutboxScopeKey({ sessionKey: "agent:main:card", agentId: "main" })}`;
      await waitForCommittedComposerDraft(page, scopeKey, "", [card.title, "brief.txt"]);
      await page.goto(pluginUrl);
      await openCard();
      await chips.filter({ hasText: card.title }).waitFor();
      await chips.filter({ hasText: "brief.txt" }).waitFor();
      expect(await chips.count()).toBe(2);
      await waitForCommittedComposerDraft(page, scopeKey, "", ["brief.txt", card.title]);
    });
  });
});
