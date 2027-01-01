import { expect, it } from "vitest";
import {
  controlUiSessionUrl,
  installMockGateway,
  pauseVirtualClock,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { chatMessage } from "./chat-flow.test-support.ts";
import { getInitialHistoryRequests } from "./chat-initial-history.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { savedChatOpenedAt } from "./saved-chat.test-support.ts";
import { sessionsListResponse } from "./session-management.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI chat session prefetch gating",
  startServerBeforeBrowser: true,
  trackBrowserContexts: true,
});

const MAIN_SESSION_KEY = "agent:main:main";
const WARM_SESSION_KEY = "agent:main:warm-later";
const CLOCK_START = Date.UTC(2026, 8, 3, 12, 0, 0);

function transcript(text: string, seq: number) {
  const message = chatMessage("assistant", text, {
    timestamp: CLOCK_START - 60_000 + seq,
    __openclaw: { id: `msg-${seq}`, seq },
  });
  return { messages: [message] };
}

suite.define(() => {
  it("keeps queued warm-ups off the socket while the presented transcript reloads", async () => {
    const context = await suite.newBrowserContext({
      locale: "en-US",
      serviceWorkers: "block",
      viewport: { width: 1280, height: 900 },
    });
    const page = await context.newPage();
    await page.clock.install({ time: CLOCK_START });
    const mainSession = createControlUiSessionRow(MAIN_SESSION_KEY, "Main", CLOCK_START - 1_000);
    const gateway = await installMockGateway(page, {
      deferredMethods: ["chat.history"],
      historyMessages: [],
      sessions: [
        mainSession,
        createControlUiSessionRow(WARM_SESSION_KEY, "Warm later", CLOCK_START - 2_000),
      ],
      sessionTranscripts: {
        [MAIN_SESSION_KEY]: transcript("Main transcript", 1),
        [WARM_SESSION_KEY]: transcript("Warm transcript", 2),
      },
    });
    const resolveForeground = (text: string) =>
      gateway.resolveDeferred("chat.history", {
        ...transcript(text, 6),
        sessionId: mainSession.sessionId,
      });
    const historyRequestCount = async (sessionKey: string) =>
      (await gateway.getRequests("chat.history")).filter(
        ({ params }) => (params as { sessionKey?: string } | undefined)?.sessionKey === sessionKey,
      ).length;
    await page.goto(controlUiSessionUrl(suite.server.baseUrl, WARM_SESSION_KEY));
    await expect.poll(() => savedChatOpenedAt(page, WARM_SESSION_KEY)).toBeGreaterThan(0);
    await page.goto(controlUiSessionUrl(suite.server.baseUrl, MAIN_SESSION_KEY));
    await gateway.waitForRequest("sessions.messages.subscribe", {
      match: { key: MAIN_SESSION_KEY },
    });
    await page.locator(".chat-bubble", { hasText: "Main transcript" }).first().waitFor();
    await gateway.setSessionsListResponse(
      sessionsListResponse([
        mainSession,
        createControlUiSessionRow(WARM_SESSION_KEY, "Warm later", CLOCK_START + 60_000),
      ]),
    );
    await gateway.emitGatewayEvent("sessions.changed", { reason: "update" });
    await expect.poll(() => historyRequestCount(WARM_SESSION_KEY)).toBe(1);
    expect(await getInitialHistoryRequests(gateway)).toHaveLength(1);

    await gateway.deferNext("chat.history", { sessionKey: MAIN_SESSION_KEY });
    await gateway.emitGatewayEvent("session.message", {
      sessionKey: MAIN_SESSION_KEY,
      session: mainSession,
      message: {
        role: "user",
        content: [{ type: "text", text: "Peer message arrived." }],
        __openclaw: { id: "peer-message", seq: 5 },
      },
      messageId: "peer-message",
      messageSeq: 5,
    });
    await expect.poll(() => historyRequestCount(MAIN_SESSION_KEY)).toBe(1);
    await gateway.rejectDeferred("chat.history", { code: "UNAVAILABLE", message: "warm later" });
    await gateway.deferNext("chat.history", { sessionKey: MAIN_SESSION_KEY });

    await pauseVirtualClock(page);
    await page.clock.runFor(35_000);
    expect(await historyRequestCount(MAIN_SESSION_KEY)).toBe(2);
    await resolveForeground("Retired foreground response");
    await page.clock.runFor(1);
    expect(await page.getByText("Retired foreground response", { exact: true }).count()).toBe(0);
    expect(await historyRequestCount(WARM_SESSION_KEY)).toBe(1);

    await resolveForeground("Main transcript reloaded");
    await page.locator(".chat-bubble", { hasText: "Main transcript reloaded" }).first().waitFor();
    await page.clock.runFor(35_000);
    await expect.poll(() => historyRequestCount(WARM_SESSION_KEY)).toBe(2);
  });
});
