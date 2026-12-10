import type { Page } from "playwright";
import { expect, it } from "vitest";
import { CONTROL_UI_BOOTSTRAP_CONFIG_PATH } from "../../../src/gateway/control-ui-contract.js";
import {
  CHAT_HISTORY_REQUEST_MAX_BYTES,
  CHAT_HISTORY_TOOL_RESULT_MAX_CHARS,
} from "../pages/chat/chat-history-request-params.ts";
import {
  createControlUiMockBootstrapConfig,
  createControlUiMockGatewayInitScript,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Message search destinations",
  trackBrowserContexts: true,
});
const key = "agent:main:field-planning";
const sessionId = "field-notes-november";
const previousId = "earlier-field-notes";
const time = Date.parse("2026-11-23T12:00:00Z");
const row = createControlUiSessionRow(key, "Field trip planning", time, { sessionId });
const entry = (id: string, seq: number, content: string, role = "assistant") => ({
  role,
  content,
  timestamp: time + seq * 60000,
  __openclaw: { id, seq },
});
const earlier = [
  entry("budget-question", 16, "What travel budget should we use for the field trip?", "user"),
  entry("budget-decision-17", 17, "Travel budget approved: reserve $480 for the field trip."),
  entry("packing-list", 18, "Can we split the packing list by vehicle?", "user"),
];
const updates = [
  "The vans are booked for Friday.",
  "Please check the field kits before departure.",
  "The updated itinerary is ready for review.",
  "The pickup point is the north entrance.",
  "I added a second water stop to the route.",
  "The equipment checklist is complete.",
];
const later = Array.from({ length: 32 }, (_, i) =>
  entry(`field-note-${i}`, i + 19, updates[i % updates.length]!, i % 2 ? "assistant" : "user"),
);
const tail = {
  messages: later,
  sessionId,
  hasMore: true,
  nextOffset: later.length,
  olderCursor: "earlier-field-notes",
  totalMessages: later.length + earlier.length,
};
const hit = ({ __openclaw: identity, role, timestamp, content }: (typeof earlier)[number]) => ({
  sessionKey: key,
  sessionId,
  messageId: identity.id,
  role,
  timestamp,
  snippet: content,
  score: 3,
});
const scenario = {
  sessionKey: key,
  sessions: [row],
  historyMessages: later,
  methodResponses: {
    "sessions.search": { results: [hit(earlier[1]!), hit(earlier[0]!)] },
    "chat.startup": tail,
    "chat.history": {
      cases: [
        ...earlier.map((message) => {
          const { __openclaw: identity } = message;
          return {
            match: { messageId: identity.id, sessionId, limit: 1 },
            response: {
              messages: [message],
              sessionId,
              historyOrigin: "current",
              hasMore: false,
              totalMessages: tail.totalMessages,
            },
          };
        }),
        { response: tail },
      ],
    },
  },
};
const viewport = { width: 1180, height: 760 };
async function results(page: Page, source: string) {
  if (source === "sessions") {
    const search = page.getByRole("search", { name: "Search chats" });
    await search.getByRole("button", { name: "Search chats" }).click();
    const input = search.getByRole("searchbox");
    await input.fill("travel budget");
    await input.press("Enter");
    return page.locator(".sessions-transcript-search__result");
  }
  await page.keyboard.press("ControlOrMeta+k");
  const palette = page.locator("openclaw-command-palette");
  await palette.locator(".cmd-palette__input").fill("travel budget");
  return palette.getByRole("option");
}
suite.define(() => {
  it.each(["dashboard", "apps"])(
    "reveals a loaded reply original without leaving %s",
    async (face) => {
      const context = await suite.newBrowserContext({ viewport, colorScheme: "light" });
      const page = await context.newPage();
      const original = earlier[1]!;
      const messages = [
        original,
        ...later,
        {
          ...entry("budget-reply", 51, "I will reserve the vans within that budget.", "user"),
          __openclaw: {
            id: "budget-reply",
            seq: 51,
            replyToId: original["__openclaw"].id,
            replyToMessage: { ok: true, message: original },
          },
        },
      ];
      await installMockGateway(page, {
        sessionKey: key,
        sessions: [{ ...row, boardFace: "dashboard" }],
        historyMessages: messages,
        featureMethods: ["board.get", "chat.startup", "mcp.app.discover", "mcp.app.launch"],
        methodResponses: {
          "chat.startup": { messages, sessionId, hasMore: false },
          "mcp.app.discover": {
            servers: [
              {
                serverName: "docs",
                label: "Docs",
                entrypoints: [
                  {
                    toolName: "open",
                    title: "Guide",
                    resourceUri: "ui://docs/guide",
                    entrypoint: { type: "global" },
                  },
                ],
              },
            ],
          },
          "mcp.app.launch": { toolResult: { content: [] } },
          "board.get": {
            revision: 1,
            sessionKey: key,
            tabs: [{ tabId: "main", title: "Field trip planning", position: 0, chatDock: "right" }],
            widgets: [],
          },
        },
      });
      const destination = new URL(
        face === "apps" ? "apps?server=docs&tool=open" : "dashboard/main/field-planning",
        suite.server.baseUrl,
      );
      await page.goto(destination.href);
      const pane = page.locator(
        face === "apps" ? ".mcp-app-conversation" : ".chat-pane-cache__pane--active",
      );
      await pane
        .locator('[data-entry-id="budget-reply"] .chat-reply-attribution--inline')
        .getByRole("button")
        .click();
      const target = pane.locator('[data-entry-id="budget-decision-17"].chat-bubble--reply-target');
      await target.waitFor();
      await expect
        .poll(() =>
          target.evaluate((element) => {
            const box = element.getBoundingClientRect();
            const thread = element.closest(".chat-thread")!.getBoundingClientRect();
            return box.top >= thread.top && box.bottom <= thread.bottom;
          }),
        )
        .toBe(true);
      await expect.poll(() => page.url()).toBe(destination.href);
    },
  );
  it.each(["sessions", "palette"])("opens the older message from %s", async (source) => {
    const context = await suite.newBrowserContext({
      viewport,
      colorScheme: "light",
      serviceWorkers: "block",
    });
    const page = await context.newPage();
    const gw = await installMockGateway(page, scenario);
    await page.goto(suite.server.baseUrl + "sessions");
    const matches = await results(page, source);
    const match = matches.filter({ hasText: "Travel budget approved" });
    await match.waitFor();
    const href = await match.getAttribute("href");
    expect(new URL(href!, suite.server.baseUrl).searchParams.get("message")).toBe(
      "budget-decision-17",
    );
    await match.click();
    const pane = page.locator(".chat-pane-cache__pane--active");
    const older = pane.locator('[data-entry-id="budget-decision-17"]');
    await older.getByText(earlier[1]!.content, { exact: true }).waitFor();
    const navigation = await gw.getRequests("chat.history", {
      messageId: "budget-decision-17",
      sessionId,
      limit: 1,
    });
    expect(navigation).toHaveLength(1);
    expect(navigation[0]?.params).toMatchObject({
      maxBytes: CHAT_HISTORY_REQUEST_MAX_BYTES,
      toolResultMaxChars: CHAT_HISTORY_TOOL_RESULT_MAX_CHARS,
    });
    expect(navigation[0]?.params).not.toHaveProperty("cursor");
    expect(navigation[0]?.params).not.toHaveProperty("offset");
    await pane.locator('[data-entry-id="budget-decision-17"].chat-bubble--reply-target').waitFor();
    if (source === "sessions") {
      await context.grantPermissions(["clipboard-read", "clipboard-write"], {
        origin: new URL(suite.server.baseUrl).origin,
      });
      await older.click({ button: "right" });
      await page
        .locator(".chat-reply-context-menu")
        .getByRole("menuitem", { name: "Copy as markdown", exact: true })
        .click();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(earlier[1]!.content);
      await gw.setMethodResponse("sessions.search", { results: [hit(earlier[0]!)] });
      const second = (await results(page, "palette")).filter({ hasText: earlier[0]!.content });
      await second.click();
      await pane.locator('[data-entry-id="budget-question"].chat-bubble--reply-target').waitFor();
    }
    expect(await gw.getRequests("chat.send")).toHaveLength(0);
  });
  it.each(["search", "inline", "replacement"])(
    "reveals the %s selection after Retry Earlier loads the older page",
    async (source) => {
      const context = await suite.newBrowserContext({
        viewport,
        colorScheme: "light",
        serviceWorkers: "block",
      });
      const page = await context.newPage();
      const selected = earlier[1]!;
      const older = { messages: [selected], sessionId, historyOrigin: "current", hasMore: false };
      const reply = {
        ...entry("budget-reply", 51, "I will reserve the vans within that budget.", "user"),
        __openclaw: {
          id: "budget-reply",
          seq: 51,
          replyToId: selected["__openclaw"].id,
          replyToMessage: { ok: true, message: selected },
        },
      };
      const retryTail = {
        ...tail,
        messages: later
          .map((message, index) =>
            index === 2 && source === "replacement"
              ? {
                  ...message,
                  __openclaw: {
                    ...message["__openclaw"],
                    replyToId: later[1]!["__openclaw"].id,
                    replyToMessage: { ok: true, message: later[1]! },
                  },
                }
              : message,
          )
          .concat(reply),
        totalMessages: tail.totalMessages + 1,
      };
      const match = { messageId: selected["__openclaw"].id, sessionId, limit: 1 };
      const gw = await installMockGateway(page, {
        ...scenario,
        historyMessages: retryTail.messages,
        methodResponses: {
          ...scenario.methodResponses,
          "chat.startup": retryTail,
          "chat.history": {
            cases: [
              {
                match,
                response: {
                  __mockError: {
                    code: "UNAVAILABLE",
                    message: "Earlier history is temporarily unavailable.",
                  },
                },
              },
              { response: retryTail },
            ],
          },
        },
      });
      if (source !== "search") {
        await page.goto(suite.server.baseUrl + "chat/main/field-planning");
        await page
          .locator('[data-entry-id="budget-reply"] .chat-reply-attribution--inline')
          .getByRole("button")
          .click();
      } else {
        await page.goto(suite.server.baseUrl + "sessions");
        await (await results(page, "sessions")).filter({ hasText: selected.content }).click();
      }
      const pane = page.locator(".chat-pane-cache__pane--active");
      const target = pane.locator('[data-entry-id="budget-decision-17"]');
      const retry = pane.getByRole("button", { name: "Retry earlier messages", exact: true });
      await retry.waitFor();
      expect(await target.count()).toBe(0);
      await retry.getByText("Earlier history is temporarily unavailable.").waitFor();
      await expect
        .poll(() =>
          retry.evaluate((button) => {
            const box = button.getBoundingClientRect();
            const thread = button.closest(".chat-thread")!.getBoundingClientRect();
            return box.top >= thread.top && box.bottom <= thread.bottom;
          }),
        )
        .toBe(true);
      expect(await pane.getByText("Couldn’t open the original message.").count()).toBe(0);
      const expected = source === "replacement" ? later[1]! : selected;
      if (source === "replacement") {
        await pane
          .locator('[data-entry-id="field-note-2"] .chat-reply-attribution--inline')
          .getByRole("button")
          .click();
        await pane.locator('[data-entry-id="field-note-1"].chat-bubble--reply-target').waitFor();
        await expect.poll(() => new URL(page.url()).searchParams.get("message")).toBeNull();
      }
      expect(await gw.getRequests("chat.history", match)).not.toHaveLength(0);
      const retryMatch = source === "replacement" ? { cursor: tail.olderCursor } : match;
      const previousAttempts = await gw.deferNext("chat.history", retryMatch);

      await retry.click({ timeout: 5_000 });
      await gw.waitForRequest("chat.history", { match: retryMatch, after: previousAttempts });
      await gw.resolveDeferred("chat.history", older, { match: retryMatch });
      await pane.locator(".chat-history-boundary").waitFor({ state: "hidden" });
      expect(await gw.getRequests("chat.history", retryMatch)).toHaveLength(previousAttempts + 1);
      const revealed = pane.locator(
        `[data-entry-id="${expected["__openclaw"].id}"].chat-bubble--reply-target`,
      );
      await revealed.getByText(expected.content, { exact: true }).waitFor({ timeout: 5_000 });
      await expect
        .poll(() =>
          revealed.evaluate((element) => {
            const box = element.getBoundingClientRect();
            const thread = element.closest(".chat-thread")!.getBoundingClientRect();
            return box.top >= thread.top && box.bottom <= thread.bottom;
          }),
        )
        .toBe(true);
      await expect
        .poll(() => {
          const url = new URL(page.url());
          return [url.searchParams.get("message"), url.searchParams.get("transcript"), url.hash];
        })
        .toEqual([null, null, ""]);
    },
  );
  it("preserves the opener and locates the chosen message in a real new tab", async () => {
    const context = await suite.newBrowserContext({ viewport, serviceWorkers: "block" });
    const dashboardScenario = { ...scenario, sessions: [{ ...row, boardFace: "dashboard" }] };
    await context.route("**" + CONTROL_UI_BOOTSTRAP_CONFIG_PATH, (r) =>
      r.fulfill({ json: createControlUiMockBootstrapConfig(dashboardScenario) }),
    );
    await context.addInitScript({
      content: createControlUiMockGatewayInitScript(dashboardScenario),
    });
    const page = await context.newPage();
    await page.goto(suite.server.baseUrl + "sessions");
    await page.getByRole("search", { name: "Search chats" }).waitFor();
    const match = (await results(page, "palette")).filter({ hasText: earlier[1]!.content });
    await match.waitFor();
    const src = page.url();
    const popup = context.waitForEvent("page");
    await match.click({ button: "middle" });
    const next = await popup;
    await next.bringToFront();
    const target = next.locator('[data-entry-id="budget-decision-17"]');
    await target.locator(".chat-text").getByText(earlier[1]!.content, { exact: true }).waitFor();
    await expect
      .poll(() =>
        target.evaluate((element) => {
          const box = element.getBoundingClientRect();
          const thread = element.closest(".chat-thread")!.getBoundingClientRect();
          return box.top >= thread.top && box.bottom <= thread.bottom;
        }),
      )
      .toBe(true);
    await page.bringToFront();
    expect(page.url()).toBe(src);
    expect(await match.isVisible()).toBe(true);
    await page.locator(".cmd-palette__input").fill("Field trip planning");
    const title = page.getByRole("option").filter({ hasText: "Field trip planning" });
    await expect.poll(() => title.getAttribute("href")).toBe("/dashboard/main/field-planning");
  });
  it.each(
    [sessionId, previousId].flatMap((transcript) =>
      (["historical", undefined] as const).map((historyOrigin) => ({ transcript, historyOrigin })),
    ),
  )(
    "opens an original from $transcript in Review (origin=$historyOrigin)",
    async ({ transcript, historyOrigin }) => {
      const context = await suite.newBrowserContext({ viewport, serviceWorkers: "block" });
      const page = await context.newPage();
      const original = earlier[1]!;
      const matched = {
        ...hit(original),
        sessionId: transcript,
        snippet: "Travel budget approved",
      };
      const anchor = { messageId: matched.messageId, sessionId: transcript };
      const preview =
        transcript === previousId
          ? {
              ...original,
              content: "Travel budget approved: …",
              __openclaw: { ...original["__openclaw"], truncated: true, reason: "display-cap" },
            }
          : original;
      const current = {
        messages:
          transcript === sessionId ? later : [entry(matched.messageId, 1, "New budget"), ...later],
        sessionId,
        hasMore: false,
      };
      const gw = await installMockGateway(page, {
        ...scenario,
        methodResponses: {
          "sessions.search": { results: [matched] },
          "chat.startup": current,
          "chat.history": {
            cases: [
              {
                match: { ...anchor, limit: 1 },
                response: {
                  messages: [preview],
                  sessionId: transcript,
                  sessionInfo: row,
                  ...(historyOrigin ? { historyOrigin } : {}),
                },
              },
              { response: current },
            ],
          },
          "chat.message.get": {
            cases: [{ match: anchor, response: { ok: true, message: original } }],
          },
        },
      });
      await page.goto(suite.server.baseUrl + "sessions");
      await (await results(page, "sessions")).filter({ hasText: matched.snippet }).click();
      await page
        .locator(".sidebar-markdown-reader")
        .getByText(original.content, { exact: true })
        .waitFor();
      expect(await page.locator(".chat-thread").getByText(original.content).count()).toBe(0);
      expect(await gw.getRequests("chat.message.get", anchor)).toHaveLength(
        transcript === previousId ? 1 : 0,
      );
      expect(
        await gw.getRequests("chat.history", {
          messageId: matched.messageId,
          sessionId: transcript,
          limit: 1,
        }),
      ).toHaveLength(1);
    },
  );
  it.each(["loaded"])(
    "opens an already-%s clipped current original in Review",
    async (location) => {
      const transcript = location === "previous" ? previousId : sessionId;
      const context = await suite.newBrowserContext({ viewport, serviceWorkers: "block" });
      const page = await context.newPage();
      const original = earlier[location === "loaded" ? 0 : 1]!;
      const matched = {
        ...hit(original),
        sessionId: transcript,
        snippet: original.content,
      };
      const anchor = { messageId: matched.messageId, sessionId: transcript };
      const preview =
        location !== "outside"
          ? {
              ...original,
              content: "Travel …",
              __openclaw: { ...original["__openclaw"], truncated: true, reason: "display-cap" },
            }
          : original;
      const current = {
        messages:
          location === "loaded"
            ? [preview, ...later]
            : transcript === sessionId
              ? later
              : [entry(matched.messageId, 1, "New budget"), ...later],
        sessionId,
        hasMore: false,
      };
      const gw = await installMockGateway(page, {
        ...scenario,
        methodResponses: {
          "sessions.search": { results: [matched] },
          "chat.startup": current,
          "chat.history": {
            cases: [
              {
                match: anchor,
                response: { messages: [preview], sessionId: transcript, sessionInfo: row },
              },
              { response: current },
            ],
          },
          "chat.message.get": {
            cases: [{ match: anchor, response: { ok: true, message: original } }],
          },
        },
      });
      await page.goto(suite.server.baseUrl + "sessions");
      await (await results(page, "sessions")).filter({ hasText: matched.snippet }).click();
      await page
        .locator(".sidebar-markdown-reader")
        .getByText(original.content, { exact: true })
        .waitFor();
      expect(await page.locator(".chat-thread").getByText(original.content).count()).toBe(0);
      expect(await gw.getRequests("chat.message.get", anchor)).toHaveLength(1);
      expect(await gw.getRequests("chat.history", { ...anchor, limit: 1 })).toHaveLength(0);
    },
  );
  it.each(["missing", "denied", "replaced"])(
    "does not reveal a substitute when the result is %s",
    async (kind) => {
      const context = await suite.newBrowserContext({ viewport, serviceWorkers: "block" });
      const page = await context.newPage();
      const gw = await installMockGateway(page, scenario);
      await page.goto(suite.server.baseUrl + "sessions");
      const matched = hit(earlier[1]!);
      if (kind === "missing") {
        matched.messageId = "removed-entry";
      }
      if (kind === "replaced") {
        matched.sessionId = "old-transcript";
        await gw.setMethodResponse("chat.history", {
          sessionId: matched.sessionId,
          messages: earlier,
          sessionInfo: { ...row, sessionId: "replacement" },
        });
      }
      await gw.setMethodResponse("sessions.search", { results: [matched] });
      if (kind === "denied") {
        await gw.setMethodResponse("chat.history", {
          cases: [
            {
              match: { messageId: matched.messageId, sessionId, limit: 1 },
              response: {
                __mockError: { code: "FORBIDDEN", message: "Cannot read the earlier history." },
              },
            },
            { response: tail },
          ],
        });
      }
      const match = (await results(page, "sessions")).filter({ hasText: matched.snippet });
      await match.click();
      await page
        .getByText("Couldn’t open the original message.", { exact: false })
        .first()
        .waitFor();
      expect(await page.locator(".chat-bubble--reply-target").count()).toBe(0);
      if (kind === "denied") {
        expect(
          await gw.getRequests("chat.history", {
            messageId: matched.messageId,
            sessionId,
            limit: 1,
          }),
        ).toHaveLength(1);
      }
      expect(await gw.getRequests("chat.send")).toHaveLength(0);
    },
  );
});
