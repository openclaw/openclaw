import { expect, it } from "vitest";
import { installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { installTalkBrowserFixtures } from "./browser-talk-start-stop.fixtures.ts";
import { chatInputs, openSideDraft, sideDraftPane } from "./chat-side-fork.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Side chat draft dictation",
  browserLaunchOptions: {
    args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
  },
});

suite.define(() => {
  it("creates the Side chat and starts dictation there from the draft microphone", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 900 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        deferredMethods: ["talk.session.create"],
        methodResponses: {
          "talk.catalog": {
            transcription: { ready: true, providers: [] },
            realtime: { providers: [] },
            speech: { providers: [] },
            modes: [],
            transports: [],
            brains: [],
          },
          "talk.session.create": {
            sessionId: "dictation-test",
            transcriptionSessionId: "dictation-test",
            audio: { inputEncoding: "g711_ulaw", inputSampleRateHz: 8000 },
          },
        },
      });
      await installTalkBrowserFixtures(page, "dictation");
      await page.goto(`${suite.server.baseUrl}chat`);
      await openSideDraft(page);
      expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
      await sideDraftPane(page).locator(".chat-send-btn--voice").click();
      const create = await gateway.waitForRequest("sessions.create");
      expect(create.params).toMatchObject({ fork: true, surface: "side-chat" });
      expect(create.params).not.toHaveProperty("message");
      await expect.poll(() => sideDraftPane(page).count()).toBe(0);
      await expect.poll(() => chatInputs(page).count()).toBe(2);
      const dictation = await gateway.waitForRequest("talk.session.create");
      expect(dictation.params).toMatchObject({
        mode: "transcription",
        sessionKey: (create.params as { key?: unknown }).key,
      });
      expect(await gateway.getRequests("sessions.create")).toHaveLength(1);
    });
  });
});
