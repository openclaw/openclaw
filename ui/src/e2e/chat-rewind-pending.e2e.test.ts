import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import type { SessionGoal } from "../../../packages/gateway-protocol/src/schema/sessions-goal.ts";
import { createSessionGoalFixture } from "../../../src/gateway/session-goal.test-support.js";
import {
  controlUiSessionUrl,
  installMockGateway,
  navigateToControlUiSession,
} from "../test-helpers/control-ui-e2e.ts";
import {
  FAKE_MEDIA_LAUNCH_OPTIONS,
  installTalkBrowserFixtures,
} from "./browser-talk-start-stop.fixtures.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI chat rewind while the response is pending",
  browserLaunchOptions: FAKE_MEDIA_LAUNCH_OPTIONS,
  startServerBeforeBrowser: true,
  unavailableMessage: (executablePath) => `Playwright Chromium is unavailable at ${executablePath}`,
});

const ONE_PIXEL_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/woAAn8B9FD5fHAAAAAASUVORK5CYII=";
const earlierText = "Compare these two synthetic charts.";
const firstText = "Start a synthetic conversation.";
const rewoundSession = "agent:main:rewound-chat";
const otherSessions = ["second", "third", "fourth"].map((name) => `agent:main:${name}-chat`);
const otherSession = otherSessions[0]!;

const dictationResponses = {
  "talk.catalog": {
    transcription: { ready: true, providers: [] },
    realtime: { providers: [] },
    speech: { providers: [] },
    modes: [],
    transports: [],
    brains: [],
  },
  "talk.session.create": {
    sessionId: "rewind-dictation",
    transcriptionSessionId: "rewind-dictation",
    audio: { inputEncoding: "g711_ulaw", inputSampleRateHz: 8000 },
  },
};

const isUncovered = (target: Locator) =>
  target.evaluate((element) => {
    const { left, top, width, height } = element.getBoundingClientRect();
    return [0.1, 0.5, 0.9].every((share) =>
      element.contains(document.elementFromPoint(left + width * share, top + height / 2)),
    );
  });

async function openChatWithHeldRewind(
  page: Page,
  options: {
    maxPayload?: number;
    goal?: SessionGoal;
    beforeRewind?: () => Promise<void>;
    afterConfirm?: () => Promise<void>;
    methodResponses?: Record<string, unknown>;
  } = {},
) {
  const prefix = [
    { role: "user", content: firstText, __openclaw: { id: "rewind-first", seq: 1 } },
    {
      role: "assistant",
      content: "Synthetic conversation before the selected turn.",
      __openclaw: { id: "rewind-prefix", seq: 2 },
    },
  ];
  const gateway = await installMockGateway(page, {
    ...(options.maxPayload ? { maxPayload: options.maxPayload } : {}),
    historyMessages: [
      ...prefix,
      { role: "user", content: earlierText, __openclaw: { id: "rewind-user", seq: 3 } },
      {
        role: "assistant",
        content: "Synthetic answer after the selected turn.",
        __openclaw: { id: "rewind-answer", seq: 4 },
      },
    ],
    methodResponses: {
      ...options.methodResponses,
      "sessions.list": {
        count: 1 + otherSessions.length,
        defaults: { contextTokens: null, model: "gpt-5.5", modelProvider: "openai" },
        path: "",
        sessions: [
          {
            key: rewoundSession,
            kind: "direct",
            updatedAt: 2,
            ...(options.goal ? { goal: options.goal, sessionId: "rewound-goal-session" } : {}),
          },
          ...otherSessions.map((key) => ({ key, kind: "direct", updatedAt: 1 })),
        ],
        ts: Date.now(),
      },
    },
    sessionKey: rewoundSession,
  });
  await page.goto(controlUiSessionUrl(suite.server.baseUrl, rewoundSession));
  const pane = page.locator('openclaw-chat-pane[aria-hidden="false"]');
  const message = pane.locator(".chat-bubble").filter({ hasText: earlierText });
  const rewind = async (target: Locator) => {
    await target.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Rewind to here", exact: true }).click();
    await page
      .locator(".chat-confirm-popover")
      .getByRole("button", { name: "Rewind", exact: true })
      .click();
  };
  await options.beforeRewind?.();
  await gateway.deferNext("sessions.rewind");
  await rewind(message);
  await options.afterConfirm?.();
  await gateway.waitForRequest("sessions.rewind");
  return {
    composer: pane.locator(".agent-chat__composer-combobox textarea"),
    gateway,
    images: pane.locator(".chat-attachment-thumb img"),
    firstMessage: pane.locator(".chat-bubble").filter({ hasText: firstText }),
    offer: page.getByRole("button", { name: "Add to draft", exact: true }),
    progress: page.getByText("Rewinding…", { exact: true }),
    rewind,
    finish: async (messageShown = true) => {
      await gateway.setHistoryMessages(prefix);
      await gateway.resolveDeferred("sessions.rewind", {
        editorText: earlierText,
        editorAttachments: ["first.png", "second.png"].map((fileName) => ({
          type: "image",
          mimeType: "image/png",
          fileName,
          data: ONE_PIXEL_PNG_B64,
        })),
      });
      if (messageShown) {
        await expect.poll(() => message.count()).toBe(0);
      }
    },
  };
}

suite.define(() => {
  it("shows that a slow rewind is running and restores the message", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const chat = await openChatWithHeldRewind(page);
      await chat.progress.waitFor();
      await chat.finish();
      await expect.poll(() => chat.composer.inputValue()).toBe(earlierText);
      await expect.poll(() => chat.images.count()).toBe(2);
      await expect.poll(() => chat.progress.count()).toBe(0);
      expect(await chat.offer.count()).toBe(0);
    });
  });

  it("keeps text typed while the rewind code is still loading", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const loading = Promise.withResolvers<void>();
      let requested = 0;
      await page.route(/chat-rewind-recovery-[^/]*\.js/u, async (route) => {
        requested += 1;
        await loading.promise;
        await route.continue();
      });
      const chat = await openChatWithHeldRewind(page, {
        afterConfirm: async () => {
          await expect.poll(() => requested).toBe(1);
          await page
            .locator(
              'openclaw-chat-pane[aria-hidden="false"] .agent-chat__composer-combobox textarea',
            )
            .fill("N");
          loading.resolve();
        },
      });
      await chat.finish();
      await chat.offer.click();
      await expect.poll(() => chat.composer.inputValue()).toBe(`N\n\n${earlierText}`);
      await expect.poll(() => chat.images.count()).toBe(2);
    });
  });

  it.each(["rejected", "restored"] as const)(
    "offers the earlier message only when a newer rewind is not restored: %s",
    async (newer) => {
      await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
        const chat = await openChatWithHeldRewind(page);
        await chat.gateway.deferNext("sessions.rewind");
        await chat.rewind(chat.firstMessage);
        await expect
          .poll(async () => (await chat.gateway.getRequests("sessions.rewind")).length)
          .toBe(2);
        await chat.finish();
        expect(await chat.offer.count()).toBe(0);
        if (newer === "restored") {
          await chat.gateway.resolveDeferred("sessions.rewind", { editorText: firstText });
          await expect.poll(() => chat.composer.inputValue()).toBe(firstText);
          expect(await chat.offer.count()).toBe(0);
          return;
        }
        await chat.gateway.rejectDeferred("sessions.rewind", {
          code: "UNAVAILABLE",
          message: "Synthetic rewind failure.",
        });
        await chat.offer.click();
        await expect.poll(() => chat.composer.inputValue()).toBe(earlierText);
        await expect.poll(() => chat.images.count()).toBe(2);
      });
    },
  );

  it("offers the message back when the user typed while the rewind was pending", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const chat = await openChatWithHeldRewind(page);
      await chat.composer.fill("N");
      await chat.finish();
      expect(await chat.composer.inputValue()).toBe("N");
      expect(await chat.images.count()).toBe(0);
      const offer = await chat.offer.boundingBox();
      const composer = await chat.composer.boundingBox();
      expect(offer!.y + offer!.height).toBeLessThan(composer!.y);

      await navigateToControlUiSession(page, otherSession);
      await expect.poll(() => chat.offer.count()).toBe(0);
      expect(await chat.composer.inputValue()).toBe("");

      await navigateToControlUiSession(page, rewoundSession);
      await chat.offer.click();
      await expect.poll(() => chat.composer.inputValue()).toBe(`N\n\n${earlierText}`);
      await expect.poll(() => chat.images.count()).toBe(2);
      await expect.poll(() => chat.offer.count()).toBe(0);
    });
  });

  it.each(["rejected", "restored"] as const)(
    "replaces a visible offer while a later slow rewind runs: %s",
    async (later) => {
      await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
        const chat = await openChatWithHeldRewind(page);
        await chat.composer.fill("N");
        await chat.finish();
        await chat.offer.waitFor();
        await chat.gateway.deferNext("sessions.rewind");
        await chat.rewind(chat.firstMessage);
        await chat.progress.waitFor();
        await expect.poll(() => chat.offer.count()).toBe(0);
        if (later === "restored") {
          await chat.gateway.resolveDeferred("sessions.rewind", { editorText: firstText });
          await expect.poll(() => chat.composer.inputValue()).toBe(firstText);
          await expect.poll(() => chat.progress.count()).toBe(0);
          expect(await chat.offer.count()).toBe(0);
          return;
        }
        await chat.gateway.rejectDeferred("sessions.rewind", {
          code: "UNAVAILABLE",
          message: "Synthetic rewind failure.",
        });
        await chat.offer.waitFor();
        const error = page.getByText("Synthetic rewind failure.");
        for (const viewport of [
          { width: 1280, height: 800 },
          { width: 390, height: 844 },
        ]) {
          await page.setViewportSize(viewport);
          await expect.poll(() => isUncovered(error)).toBe(true);
          await expect.poll(() => isUncovered(chat.offer)).toBe(true);
        }
        await chat.offer.click();
        await expect.poll(() => chat.composer.inputValue()).toBe(`N\n\n${earlierText}`);
        await expect.poll(() => chat.images.count()).toBe(2);
      });
    },
  );

  it.each([
    { finished: "before", draft: "N" },
    { finished: "after", draft: "N" },
    { finished: "away", draft: "" },
    { finished: "after", draft: "" },
  ])(
    'keeps the message when the rewind finishes $finished visiting three other chats (draft "$draft")',
    async ({ finished, draft }) => {
      await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
        const chat = await openChatWithHeldRewind(page);
        if (draft) {
          await chat.composer.fill(draft);
        }
        if (finished === "before") {
          await chat.finish();
          await chat.offer.waitFor();
        }
        const original = await page
          .locator('openclaw-chat-pane[aria-hidden="false"]')
          .elementHandle();
        for (const session of otherSessions) {
          await navigateToControlUiSession(page, session);
          await expect.poll(() => chat.composer.inputValue()).toBe("");
          await expect.poll(() => chat.offer.count()).toBe(0);
        }
        await expect.poll(() => original!.evaluate((pane) => pane.isConnected)).toBe(false);
        if (finished === "away") {
          await chat.finish(false);
        }
        await navigateToControlUiSession(page, rewoundSession);
        await expect.poll(() => chat.composer.inputValue()).toBe(draft);
        if (finished === "after") {
          await chat.finish(false);
        }
        await chat.offer.click();
        await expect
          .poll(() => chat.composer.inputValue())
          .toBe([draft, earlierText].filter(Boolean).join("\n\n"));
        await expect.poll(() => chat.images.count()).toBe(2);
      });
    },
  );

  it("keeps a newer offer when an older history refresh finishes", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const chat = await openChatWithHeldRewind(page);
      await chat.gateway.deferNext("chat.history");
      await chat.finish(false);
      await expect.poll(() => chat.composer.inputValue()).toBe(earlierText);
      await chat.gateway.deferNext("sessions.rewind");
      await chat.rewind(chat.firstMessage);
      await expect
        .poll(async () => (await chat.gateway.getRequests("sessions.rewind")).length)
        .toBe(2);
      await chat.composer.fill("N");
      await chat.gateway.resolveDeferred("sessions.rewind", { editorText: firstText });
      await chat.offer.waitFor();
      await chat.gateway.resolveDeferred("chat.history", { messages: [], sessionId: "rewound" });
      await page.waitForTimeout(300);
      await chat.offer.click();
      await expect.poll(() => chat.composer.inputValue()).toBe(`N\n\n${firstText}`);
    });
  });

  it.each(["visible", "pending", "hidden"] as const)(
    "drops the offer when the conversation is cleared: %s",
    async (when) => {
      await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
        const chat = await openChatWithHeldRewind(page);
        await chat.composer.fill("N");
        if (when !== "pending") {
          await chat.finish();
          await chat.offer.waitFor();
        }
        if (when === "hidden") {
          await navigateToControlUiSession(page, otherSession);
          await expect.poll(() => chat.offer.count()).toBe(0);
        }
        await chat.gateway.emitGatewayEvent("sessions.changed", {
          sessionKey: otherSessions[1],
          reason: "reset",
          ts: Date.now(),
        });
        if (when === "visible") {
          await page.waitForTimeout(200);
          expect(await chat.offer.count()).toBe(1);
        }
        await chat.gateway.emitGatewayEvent("sessions.changed", {
          sessionKey: rewoundSession,
          reason: "reset",
          ts: Date.now(),
        });
        if (when === "pending") {
          await chat.finish(false);
        }
        if (when === "hidden") {
          await navigateToControlUiSession(page, rewoundSession);
        }
        await expect.poll(() => chat.composer.inputValue()).toBe("N");
        await expect.poll(() => chat.offer.count()).toBe(0);
        await page.waitForTimeout(300);
        expect(await chat.offer.count()).toBe(0);
      });
    },
  );

  it.each(["visible", "pending", "hidden"] as const)(
    "drops the offer when the connection ends: %s",
    async (when) => {
      await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
        const chat = await openChatWithHeldRewind(page);
        await chat.composer.fill("N");
        if (when !== "pending") {
          await chat.finish();
          await chat.offer.waitFor();
        }
        if (when === "hidden") {
          await navigateToControlUiSession(page, otherSession);
          await expect.poll(() => chat.offer.count()).toBe(0);
        }
        const connects = (await chat.gateway.getRequests("connect")).length;
        await chat.gateway.closeLatest();
        await expect
          .poll(async () => (await chat.gateway.getRequests("connect")).length)
          .toBeGreaterThan(connects);
        if (when === "pending") {
          await chat.finish(false);
        }
        if (when === "hidden") {
          await navigateToControlUiSession(page, rewoundSession);
        }
        await expect.poll(() => chat.composer.inputValue()).toBe("N");
        await page.waitForTimeout(500);
        expect(await chat.offer.count()).toBe(0);
      });
    },
  );

  it.each(["visible", "pending", "hidden"] as const)(
    "drops only a cleared conversation’s offer when its row can’t be prepared: %s",
    async (when) => {
      await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
        const chat = await openChatWithHeldRewind(page);
        await chat.composer.fill("N");
        if (when !== "pending") {
          await chat.finish();
          await chat.offer.waitFor();
        }
        const unnamedUpdate = () =>
          chat.gateway.emitGatewayEvent("sessions.changed", { reason: "update", ts: Date.now() });
        await chat.gateway.emitGatewayEvent("socket.drain", {
          sessionKey: otherSession,
          agentId: "main",
          reason: "reset",
          ts: Date.now(),
        });
        await unnamedUpdate();
        await page.waitForTimeout(300);
        if (when === "visible") {
          expect(await chat.offer.count()).toBe(1);
        }
        if (when === "hidden") {
          await navigateToControlUiSession(page, otherSession);
          await expect.poll(() => chat.offer.count()).toBe(0);
          await navigateToControlUiSession(page, rewoundSession);
          await chat.offer.waitFor();
          await navigateToControlUiSession(page, otherSession);
          await expect.poll(() => chat.offer.count()).toBe(0);
        }
        await chat.gateway.emitGatewayEvent("socket.drain", {
          sessionKey: rewoundSession,
          agentId: "main",
          reason: "reset",
          ts: Date.now(),
        });
        await unnamedUpdate();
        if (when === "pending") {
          await chat.finish(false);
        }
        if (when === "hidden") {
          await navigateToControlUiSession(page, rewoundSession);
        }
        await expect.poll(() => chat.composer.inputValue()).toBe("N");
        await expect.poll(() => chat.offer.count()).toBe(0);
        await page.waitForTimeout(300);
        expect(await chat.offer.count()).toBe(0);
      });
    },
  );

  it("holds the offer back while a goal is being edited", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const objective = "Verify the sample deployment";
      const chat = await openChatWithHeldRewind(page, {
        goal: createSessionGoalFixture("rewind-goal", objective, { status: "paused" }),
      });
      await chat.composer.fill("N");
      await page.getByRole("button", { name: "Edit goal", exact: true }).click();
      await expect.poll(() => chat.composer.inputValue()).toBe(objective);
      await chat.finish();
      await page.waitForTimeout(300);
      expect(await chat.offer.count()).toBe(0);
      await page.getByRole("button", { name: "Cancel goal entry", exact: true }).click();
      await expect.poll(() => chat.composer.inputValue()).toBe("N");
      await chat.offer.click();
      await expect.poll(() => chat.composer.inputValue()).toBe(`N\n\n${earlierText}`);
    });
  });

  it("keeps a goal edit that was open before the rewind", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const objective = "Verify the sample deployment";
      const chat = await openChatWithHeldRewind(page, {
        goal: createSessionGoalFixture("rewind-goal", objective, { status: "paused" }),
        beforeRewind: async () => {
          const editor = page.locator(
            'openclaw-chat-pane[aria-hidden="false"] .agent-chat__composer-combobox textarea',
          );
          await page.getByRole("button", { name: "Edit goal", exact: true }).click();
          await expect.poll(() => editor.inputValue()).toBe(objective);
          await editor.fill(`${objective} twice`);
        },
      });
      await chat.finish();
      await page.waitForTimeout(300);
      expect(await chat.composer.inputValue()).toBe(`${objective} twice`);
      expect(await chat.images.count()).toBe(0);
      expect(await chat.offer.count()).toBe(0);
      await page.getByRole("button", { name: "Cancel goal entry", exact: true }).click();
      await chat.offer.click();
      await expect.poll(() => chat.composer.inputValue()).toBe(earlierText);
      await expect.poll(() => chat.images.count()).toBe(2);
    });
  });

  it("keeps dictation that was running before the rewind", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      await installTalkBrowserFixtures(page, "dictation");
      const stop = page.getByRole("button", { name: "Stop and keep text", exact: true });
      const chat = await openChatWithHeldRewind(page, {
        methodResponses: dictationResponses,
        beforeRewind: async () => {
          await page.getByRole("button", { name: "Dictation", exact: true }).click();
          await stop.waitFor();
        },
      });
      await chat.finish();
      await page.waitForTimeout(300);
      expect(await chat.images.count()).toBe(0);
      expect(await chat.offer.count()).toBe(0);
      await stop.click();
      for (const event of [
        { type: "transcript", text: "spoken", final: true },
        { type: "close", reason: "completed" },
      ]) {
        await chat.gateway.emitGatewayEvent("talk.event", {
          transcriptionSessionId: "rewind-dictation",
          ...event,
        });
      }
      await expect.poll(() => chat.composer.inputValue()).toBe("spoken");
      await chat.offer.click();
      await expect.poll(() => chat.composer.inputValue()).toBe(`spoken\n\n${earlierText}`);
    });
  });

  it.each(["committed", "still open"] as const)(
    "keeps an input-method edit that is open when the rewind finishes: %s",
    async (edit) => {
      await suite.withPage(createControlUiE2eContextOptions(), async ({ context, page }) => {
        const chat = await openChatWithHeldRewind(page);
        await chat.composer.focus();
        const cdp = await context.newCDPSession(page);
        await cdp.send("Input.imeSetComposition", {
          text: "にほん",
          selectionStart: 3,
          selectionEnd: 3,
        });
        await chat.finish();
        await chat.offer.waitFor();
        expect(await chat.composer.inputValue()).toBe("にほん");
        expect(await chat.images.count()).toBe(0);
        if (edit === "committed") {
          await cdp.send("Input.insertText", { text: "日本" });
        }
        const typed = edit === "committed" ? "日本" : "にほん";
        expect(await chat.composer.inputValue()).toBe(typed);
        await chat.offer.click();
        await expect.poll(() => chat.composer.inputValue()).toBe(`${typed}\n\n${earlierText}`);
        await expect.poll(() => chat.images.count()).toBe(2);
        await expect.poll(() => chat.offer.count()).toBe(0);
      });
    },
  );

  it("holds the offer back while the conversation is archived", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const chat = await openChatWithHeldRewind(page);
      await chat.composer.fill("N");
      await chat.finish();
      await chat.offer.waitFor();
      const setArchived = async (archived: boolean) => {
        const row = {
          ...(await chat.gateway.getSessionRow(rewoundSession)),
          archived,
          updatedAt: archived ? 3 : 4,
        };
        await chat.gateway.setSessionsListResponse({ sessions: [row] });
        await chat.gateway.emitGatewayEvent("sessions.changed", {
          ...row,
          agentId: "main",
          sessionKey: rewoundSession,
          reason: "patch",
        });
      };
      const banner = page.locator(
        'openclaw-chat-pane[aria-hidden="false"] .agent-chat__disabled-banner',
      );
      await setArchived(true);
      await banner.waitFor();
      await expect.poll(() => chat.offer.count()).toBe(0);
      await setArchived(false);
      await banner.waitFor({ state: "detached" });
      await chat.offer.click();
      await expect.poll(() => chat.composer.inputValue()).toContain(earlierText);
      await expect.poll(() => chat.images.count()).toBe(2);
    });
  });

  it("holds the offer back during dictation", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      await installTalkBrowserFixtures(page, "dictation");
      const chat = await openChatWithHeldRewind(page, { methodResponses: dictationResponses });
      await chat.composer.fill("N");
      await chat.finish();
      await chat.offer.waitFor();
      await page.getByRole("button", { name: "Dictation", exact: true }).click();
      await chat.gateway.waitForRequest("talk.session.create");
      await expect.poll(() => chat.offer.count()).toBe(0);
      await page.getByRole("button", { name: "Stop and keep text", exact: true }).click();
      await chat.gateway.emitGatewayEvent("talk.event", {
        transcriptionSessionId: "rewind-dictation",
        type: "transcript",
        text: "spoken",
        final: true,
      });
      await chat.gateway.emitGatewayEvent("talk.event", {
        transcriptionSessionId: "rewind-dictation",
        type: "close",
        reason: "completed",
      });
      await expect.poll(() => chat.composer.inputValue()).toMatch(/^N\s+spoken$/);
      await chat.offer.click();
      await expect.poll(() => chat.composer.inputValue()).toMatch(/spoken\n\n/);
      await expect.poll(() => chat.composer.inputValue()).toContain(earlierText);
    });
  });

  it("brings the offer back when dictation is cancelled", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      await installTalkBrowserFixtures(page, "dictation");
      const chat = await openChatWithHeldRewind(page, { methodResponses: dictationResponses });
      await chat.composer.fill("N");
      const refreshes = (await chat.gateway.getRequests("chat.history")).length;
      await chat.finish();
      await chat.offer.waitFor();
      await expect
        .poll(async () => (await chat.gateway.getRequests("chat.history")).length)
        .toBeGreaterThan(refreshes);
      await page.getByRole("button", { name: "Dictation", exact: true }).click();
      await page.getByRole("button", { name: "Stop and keep text", exact: true }).waitFor();
      await expect.poll(() => chat.offer.count()).toBe(0);
      await chat.gateway.waitForRequest("talk.session.appendAudio");
      await page.waitForTimeout(500);
      await page.keyboard.press("Escape");
      await chat.offer.waitFor({ timeout: 1_000 });
      await chat.offer.click();
      await expect.poll(() => chat.composer.inputValue()).toBe(`N\n\n${earlierText}`);
    });
  });

  it.each([earlierText, undefined])(
    "releases an older offer’s files when a newer offer needs the space: %s",
    async (editorText) => {
      await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
        const chat = await openChatWithHeldRewind(page);
        const image = Buffer.concat([Buffer.from(ONE_PIXEL_PNG_B64, "base64"), Buffer.alloc(3e6)]);
        const editorAttachments = ["a", "b", "c", "d", "e"].map((name) => ({
          type: "image",
          mimeType: "image/png",
          fileName: `${name}.png`,
          data: image.toString("base64"),
        }));
        await chat.composer.fill("N");
        await chat.gateway.resolveDeferred("sessions.rewind", { editorText, editorAttachments });
        await chat.offer.waitFor();
        await navigateToControlUiSession(page, otherSession);
        await expect.poll(() => chat.offer.count()).toBe(0);
        await chat.gateway.deferNext("sessions.rewind");
        await chat.rewind(chat.firstMessage);
        await chat.composer.fill("M");
        await chat.gateway.resolveDeferred("sessions.rewind", {
          editorText: firstText,
          editorAttachments,
        });
        await chat.offer.click();
        await expect.poll(() => chat.composer.inputValue()).toBe(`M\n\n${firstText}`);
        await expect.poll(() => chat.images.count()).toBe(5);
        await navigateToControlUiSession(page, rewoundSession);
        if (editorText) {
          await chat.offer.click();
          await expect.poll(() => chat.composer.inputValue()).toBe(`N\n\n${editorText}`);
          await page.getByText("An attachment could not be loaded.", { exact: false }).waitFor();
        } else {
          const guidance = page
            .locator(".app-toast")
            .filter({ hasText: "Open Versions to find it." });
          await guidance.waitFor();
          expect(await chat.offer.count()).toBe(0);
          await guidance.getByRole("button", { name: "Dismiss", exact: true }).click();
          await expect.poll(() => guidance.count()).toBe(0);
          expect(await chat.composer.inputValue()).toBe("N");
        }
        expect(await chat.images.count()).toBe(0);
      });
    },
  );

  it("keeps the offer when its images don’t fit beside the draft’s attachments", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const chat = await openChatWithHeldRewind(page, { maxPayload: 256 * 1024 + 400 });
      await chat.composer.fill("N");
      await page
        .locator(".agent-chat__file-input")
        .first()
        .setInputFiles({
          name: "notes.pdf",
          mimeType: "application/pdf",
          buffer: Buffer.alloc(200, "a"),
        });
      const attached = page.locator(".chat-attachments-preview").getByText("notes.pdf");
      await attached.waitFor();
      await chat.finish();
      await chat.offer.click();
      const tooLarge = page.getByText("these attachments are over the size limit");
      await tooLarge.waitFor();
      await navigateToControlUiSession(page, otherSession);
      await expect.poll(() => tooLarge.count()).toBe(0);
      await navigateToControlUiSession(page, rewoundSession);
      await chat.offer.waitFor();
      await attached.waitFor();
      expect(await chat.composer.inputValue()).toBe("N");
      expect(await chat.images.count()).toBe(0);
      await page
        .getByRole("button", { name: /^Remove (attachment|notes\.pdf)$/ })
        .first()
        .click();
      await expect.poll(() => attached.count()).toBe(0);
      await chat.offer.click();
      await expect.poll(() => chat.composer.inputValue()).toBe(`N\n\n${earlierText}`);
      await expect.poll(() => chat.images.count()).toBe(2);
    });
  });

  it("adds text to a draft whose restored files are already over the send limit", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const chat = await openChatWithHeldRewind(page, { maxPayload: 256 * 1024 + 100 });
      await chat.finish();
      await expect.poll(() => chat.composer.inputValue()).toBe(earlierText);
      await expect.poll(() => chat.images.count()).toBe(2);
      await chat.gateway.deferNext("sessions.rewind");
      await chat.rewind(chat.firstMessage);
      await expect
        .poll(async () => (await chat.gateway.getRequests("sessions.rewind")).length)
        .toBe(2);
      await chat.composer.fill("N");
      await chat.gateway.resolveDeferred("sessions.rewind", { editorText: firstText });
      await chat.offer.click();
      await expect.poll(() => chat.composer.inputValue()).toBe(`N\n\n${firstText}`);
      expect(await chat.images.count()).toBe(2);
      await expect.poll(() => chat.offer.count()).toBe(0);
    });
  });

  it("keeps trailing spaces in the draft when adding the message", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const chat = await openChatWithHeldRewind(page);
      await chat.composer.fill("A hard break  ");
      await chat.finish();
      await chat.offer.click();
      await expect.poll(() => chat.composer.inputValue()).toBe(`A hard break  \n\n${earlierText}`);
    });
  });

  it("drops the earlier message when the offer is dismissed", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const chat = await openChatWithHeldRewind(page);
      await chat.composer.fill("N");
      await chat.finish();
      await chat.offer.waitFor();
      await page
        .locator(".app-toast")
        .filter({ has: chat.offer })
        .getByRole("button", { name: "Dismiss", exact: true })
        .click();
      await expect.poll(() => chat.offer.count()).toBe(0);
      await navigateToControlUiSession(page, otherSession);
      await navigateToControlUiSession(page, rewoundSession);
      await expect.poll(() => chat.composer.inputValue()).toBe("N");
      expect(await chat.offer.count()).toBe(0);
    });
  });

  it("points to Versions when the message has left the current version", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const chat = await openChatWithHeldRewind(page);
      await chat.gateway.rejectDeferred("sessions.rewind", {
        code: "INVALID_REQUEST",
        message: "message entry is not on the active path: rewind-user",
        details: { reason: "off-active-path" },
      });
      await page.getByText("Open Versions to find it.", { exact: false }).first().waitFor();
      expect(await page.getByText("not on the active path", { exact: false }).count()).toBe(0);
    });
  });
});
