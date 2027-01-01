import type { Page } from "playwright";
import { expect, it } from "vitest";
import { CONTROL_UI_BOOTSTRAP_CONFIG_PATH } from "../../../src/gateway/control-ui-contract.js";
import {
  createControlUiMockBootstrapConfig,
  createControlUiMockGatewayInitScript,
  installMockGateway,
  waitForControlUiRoute,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { waitForTranscriptScrollIdle } from "./chat-flow.test-support.ts";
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
    // Keep the intended destination above the other hit when the palette ranks this session.
    "sessions.search": { results: [hit(earlier[1]!), { ...hit(earlier[0]!), score: 1 }] },
    "chat.startup": tail,
    "chat.history": {
      cases: [
        {
          match: { cursor: tail.olderCursor },
          response: {
            messages: earlier,
            sessionId,
            hasMore: false,
            totalMessages: tail.totalMessages,
          },
        },
        { response: tail },
      ],
    },
  },
};
const renamableSession = createControlUiSessionRow(
  "agent:main:dashboard:12345678-90ab-cdef-1234-567890abcdef",
  "Field trip planning",
  time,
  { sessionId },
);
const selectedMessagePath =
  "chat/main/field-trip-planning-12345678?message=budget-decision-17&transcript=field-notes-november#hit=entry";
const renamedPath = "/chat/main/final-expenses-12345678";
async function stageTitleChange(page: Page, pathname = renamedPath) {
  await page.evaluate((path) => {
    history.replaceState(history.state, "", path + location.search + location.hash);
  }, pathname);
}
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
    expect(await gw.getRequests("chat.history", { cursor: tail.olderCursor })).toHaveLength(1);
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
  it.each(["search", "inline", "replacement", "rename", "late rename"])(
    "reveals the %s selection after Retry Earlier loads the older page",
    async (source) => {
      const context = await suite.newBrowserContext({
        viewport,
        colorScheme: "light",
        serviceWorkers: "block",
      });
      const page = await context.newPage();
      const older = scenario.methodResponses["chat.history"].cases[0]!.response;
      const selected = earlier[1]!;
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
      const match = { cursor: tail.olderCursor };
      const renaming = source === "rename" || source === "late rename";
      const session = renaming ? renamableSession : row;
      const gw = await installMockGateway(page, {
        ...scenario,
        sessionKey: session.key,
        sessions: [session],
        historyMessages: retryTail.messages,
        deferredRequests: source === "late rename" ? [{ method: "chat.history", match }] : [],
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
      const notifyTitle = (displayName: string) =>
        gw.emitGatewayEvent("sessions.changed", {
          sessionKey: session.key,
          reason: "title",
          session: { ...session, displayName, updatedAt: Date.now() },
        });
      const rename = async (displayName: string, pathname: string) => {
        const { search, hash } = new URL(page.url());
        await notifyTitle(displayName);
        await waitForControlUiRoute(page, { routeId: "chat", pathname, search, hash });
      };
      const tripPath = "/chat/main/trip-expenses-12345678";
      const pane = page.locator(".chat-pane-cache__pane--active");
      const retry = pane.getByRole("button", { name: "Retry earlier messages", exact: true });
      if (renaming) {
        await page.goto(suite.server.baseUrl + selectedMessagePath);
        if (source === "late rename") {
          await gw.waitForRequest("chat.history", { match });
          await stageTitleChange(page, tripPath);
          await gw.rejectDeferred(
            "chat.history",
            { code: "UNAVAILABLE", message: "Earlier history is temporarily unavailable." },
            { match },
          );
          await retry.waitFor();
          await waitForTranscriptScrollIdle(pane.locator(".chat-thread"));
          await notifyTitle("Trip expenses");
          await page.evaluate(() => window.dispatchEvent(new PopStateEvent("popstate")));
          const { search, hash } = new URL(page.url());
          await waitForControlUiRoute(page, { routeId: "chat", pathname: tripPath, search, hash });
        }
      } else if (source !== "search") {
        await page.goto(suite.server.baseUrl + "chat/main/field-planning");
        await page
          .locator('[data-entry-id="budget-reply"] .chat-reply-attribution--inline')
          .getByRole("button")
          .click();
      } else {
        await page.goto(suite.server.baseUrl + "sessions");
        const after = await gw.deferNext("chat.history", match);
        await (await results(page, "sessions")).filter({ hasText: selected.content }).click();
        await gw.waitForRequest("chat.history", { match, after });
        await page.evaluate(() => history.replaceState(history.state, "", "#hit=entry&line=9"));
        await gw.rejectDeferred(
          "chat.history",
          { code: "UNAVAILABLE", message: "Earlier history is temporarily unavailable." },
          { match },
        );
      }
      const target = pane.locator('[data-entry-id="budget-decision-17"]');
      await retry.waitFor();
      expect(await target.count()).toBe(0);
      await retry.getByText("Couldn’t load earlier messages. Try again.").waitFor();
      await expect
        .poll(() =>
          retry.evaluate((button) => {
            const box = button.getBoundingClientRect();
            const thread = button.closest(".chat-thread")!.getBoundingClientRect();
            return box.top >= thread.top && box.bottom <= thread.bottom;
          }),
        )
        .toBe(true);
      await waitForTranscriptScrollIdle(pane.locator(".chat-thread"));
      expect(await gw.getRequests("chat.history", match)).toHaveLength(1);
      if (source === "search") {
        await page.evaluate(() => window.dispatchEvent(new PopStateEvent("popstate")));
        await expect
          .poll(() =>
            page.evaluate(() => window.openclawControlUi?.snapshot().route?.resolvedLocation?.hash),
          )
          .toBe("#hit=entry&line=9");
        await waitForTranscriptScrollIdle(pane.locator(".chat-thread"));
        expect(await gw.getRequests("chat.history", match)).toHaveLength(1);
        expect(await retry.isEnabled()).toBe(true);
      }
      if (source === "rename") {
        await rename("Trip expenses", tripPath);
        await waitForTranscriptScrollIdle(pane.locator(".chat-thread"));
        expect(await gw.getRequests("chat.history", match)).toHaveLength(1);
        expect(await retry.isEnabled()).toBe(true);
      }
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
      const highlighted = await page.evaluateHandle(() => {
        const ids = new Set<string>();
        const marker = "chat-bubble--reply-target";
        new MutationObserver((records) => {
          for (const { target: node, oldValue } of records) {
            if (
              node instanceof HTMLElement &&
              node.classList.contains(marker) &&
              !oldValue?.split(/\s+/u).includes(marker)
            ) {
              ids.add(node.dataset.entryId ?? "");
            }
          }
        }).observe(document.body, {
          subtree: true,
          attributeFilter: ["class"],
          attributeOldValue: true,
        });
        return ids;
      });
      const failedAttempts = await gw.deferNext("chat.history", match);
      expect(failedAttempts).toBeGreaterThan(0);

      await retry.click({ timeout: 5_000 });
      await gw.waitForRequest("chat.history", { match, after: failedAttempts });
      if (source === "rename") {
        await rename("Final expenses", renamedPath);
        await page.evaluate(() => history.replaceState(history.state, "", "#hit=entry&line=17"));
      } else if (source === "late rename") {
        await stageTitleChange(page);
      }
      const estimate = {
        ...selected,
        content: "The first estimate was $240.",
        openclawStreamFallback: { source: "segment", itemId: "estimate", startLine: 3, endLine: 8 },
      };
      const response =
        source === "rename"
          ? { ...older, messages: [earlier[0]!, estimate, selected, earlier[2]!] }
          : older;
      await gw.resolveDeferred("chat.history", response, { match });
      await pane.locator(".chat-history-boundary").waitFor({ state: "hidden" });
      if (source === "late rename") {
        await waitForTranscriptScrollIdle(pane.locator(".chat-thread"));
        await notifyTitle("Final expenses");
        await page.evaluate(() => window.dispatchEvent(new PopStateEvent("popstate")));
      }
      expect(await gw.getRequests("chat.history", match)).toHaveLength(failedAttempts + 1);
      const selectedEntry = `[data-entry-id="${expected["__openclaw"].id}"]`;
      await pane
        .locator(
          source === "replacement" ? selectedEntry : `${selectedEntry}.chat-bubble--reply-target`,
        )
        .getByText(expected.content, { exact: true })
        .waitFor({ timeout: 5_000 });
      if (source === "rename") {
        await pane.getByText(estimate.content, { exact: true }).waitFor();
        expect(
          await pane
            .locator(".chat-bubble--reply-target")
            .getByText(estimate.content, { exact: true })
            .count(),
        ).toBe(0);
      }
      const revealed = pane.locator(selectedEntry).filter({ hasText: expected.content });
      await expect
        .poll(() =>
          revealed.evaluate((element) => {
            const box = element.getBoundingClientRect();
            const thread = element.closest(".chat-thread")!.getBoundingClientRect();
            return box.top >= thread.top && box.bottom <= thread.bottom;
          }),
        )
        .toBe(true);
      if (renaming) {
        expect(new URL(page.url()).pathname).toBe(renamedPath);
      }
      await expect
        .poll(() => {
          const url = new URL(page.url());
          return [url.searchParams.get("message"), url.searchParams.get("transcript"), url.hash];
        })
        .toEqual([null, null, ""]);
      expect(await highlighted.evaluate((ids) => [...ids])).toEqual(
        source === "replacement" ? [] : [expected["__openclaw"].id],
      );
    },
  );
  it.each(["stable title", "delayed rename"])(
    "opens the same message ID in another transcript while Retry is visible (%s)",
    async (timing) => {
      const renaming = timing === "delayed rename";
      const session = renaming ? renamableSession : row;
      const context = await suite.newBrowserContext({ viewport, serviceWorkers: "block" });
      const page = await context.newPage();
      const selected = earlier[1]!;
      const archived = { ...selected, content: "The earlier plan allowed $360." };
      const anchor = { messageId: selected["__openclaw"].id, sessionId: previousId };
      const match = { cursor: tail.olderCursor };
      const first = {
        ...selected,
        content: "The first estimate was $240.",
        openclawStreamFallback: { source: "segment", itemId: "estimate", startLine: 3, endLine: 8 },
      };
      const response = { messages: [first, archived], sessionId: previousId, sessionInfo: session };
      const gw = await installMockGateway(page, {
        ...scenario,
        sessionKey: session.key,
        sessions: [session],
        methodResponses: {
          ...scenario.methodResponses,
          "chat.history": {
            cases: [
              { match: anchor, response },
              {
                match,
                response: { __mockError: { code: "UNAVAILABLE", message: "History unavailable." } },
              },
              { response: tail },
            ],
          },
        },
      });
      if (renaming) {
        await page.goto(suite.server.baseUrl + selectedMessagePath);
      } else {
        await page.goto(suite.server.baseUrl + "sessions");
        await (await results(page, "sessions")).filter({ hasText: selected.content }).click();
      }
      await page.getByRole("button", { name: "Retry earlier messages", exact: true }).waitFor();
      await waitForTranscriptScrollIdle(
        page.locator(".chat-pane-cache__pane--active .chat-thread"),
      );
      const route = new URL(page.url());
      expect(route.searchParams.get("message")).toBe(anchor.messageId);
      expect(route.searchParams.get("transcript")).toBe(sessionId);
      expect(route.hash).toBe("#hit=entry");
      const after = await gw.deferNext("chat.history", anchor);
      await page.evaluate((transcript) => {
        const destination = new URL(location.href);
        destination.searchParams.set("transcript", transcript);
        history.pushState(null, "", destination);
        window.dispatchEvent(new PopStateEvent("popstate"));
      }, previousId);
      await gw.waitForRequest("chat.history", { match: anchor, after });
      await page.evaluate(() => history.replaceState(history.state, "", "#hit=entry&line=9"));
      if (renaming) {
        await stageTitleChange(page);
      }
      const heldResponse = renaming
        ? { ...response, messages: [{ ...archived, content: "Superseded estimate." }] }
        : response;
      await gw.resolveDeferred("chat.history", heldResponse, { match: anchor });
      if (renaming) {
        await waitForTranscriptScrollIdle(
          page.locator(".chat-pane-cache__pane--active .chat-thread"),
        );
        expect(await gw.getRequests("chat.history", anchor)).toHaveLength(1);
        expect(await page.getByText("Superseded estimate.", { exact: true }).count()).toBe(0);
        await gw.emitGatewayEvent("sessions.changed", {
          sessionKey: session.key,
          reason: "title",
          session: { ...session, displayName: "Final expenses", updatedAt: Date.now() },
        });
        await page.evaluate(() => window.dispatchEvent(new PopStateEvent("popstate")));
      }
      await page
        .locator(".sidebar-markdown-reader")
        .getByText(archived.content, { exact: true })
        .waitFor({ timeout: 5_000 });
      expect(await page.locator(".sidebar-markdown-reader").getByText(first.content).count()).toBe(
        0,
      );
      expect(
        await page.locator(".chat-thread").getByText(archived.content, { exact: true }).count(),
      ).toBe(0);
      await expect
        .poll(() => {
          const current = new URL(page.url());
          return [
            current.searchParams.get("message"),
            current.searchParams.get("transcript"),
            current.hash,
          ];
        })
        .toEqual([null, null, ""]);
      expect(await gw.getRequests("chat.history", anchor)).toHaveLength(renaming ? 2 : 1);
      expect(await gw.getRequests("chat.history", match)).toHaveLength(1);
      if (renaming) {
        expect(new URL(page.url()).pathname).toBe(renamedPath);
      }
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
  it.each(["loaded", "outside", "previous"])("opens a %s original in Review", async (location) => {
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
    await installMockGateway(page, {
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
  });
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
              match: { cursor: tail.olderCursor },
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
        expect(await gw.getRequests("chat.history", { cursor: tail.olderCursor })).toHaveLength(1);
      }
      expect(await gw.getRequests("chat.send")).toHaveLength(0);
    },
  );
});
