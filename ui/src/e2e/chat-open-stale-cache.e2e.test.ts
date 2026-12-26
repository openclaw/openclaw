import { writeFile } from "node:fs/promises";
import path from "node:path";
import { webkit, type Browser, type Page } from "playwright";
import { expect, it } from "vitest";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { getInitialHistoryRequests } from "./chat-initial-history.test-support.ts";
import { cachedRoute, openCachedRoute } from "./chat-snapshot-route.test-support.ts";
import { controlUiE2eBuiltModuleRequest } from "./control-ui-built-module.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
  holdModuleResponse,
} from "./control-ui-e2e-suite.test-support.ts";

// Opening a chat from its stored snapshot must not blank, replace or move what is on screen
// before the Gateway history commits, even when the stored cursor's generation has been rotated.
const HISTORY_LATENCY_MS = 400;
const OBSERVE_MS = HISTORY_LATENCY_MS * 8;
const home = "agent:main:dashboard:stale-open-home";
const cached = "agent:main:dashboard:stale-open-cached";
const now = Date.now();

function message(index: number) {
  return {
    role: index % 2 ? "assistant" : "user",
    content: `Cached thread line ${index + 1}: the deployment notes stay readable.`,
    timestamp: now - 3_600_000 + index * 1000,
    __openclaw: { id: `cached-${index}`, seq: index + 1 },
  };
}

const savedMessages = Array.from({ length: 40 }, (_, index) => message(index));
const currentMessages = Array.from({ length: 52 }, (_, index) => message(index));
const cachedSessionId = "stale-open-cached-session";

function historyPage(messages: typeof currentMessages, deltaCursor: string, limit?: number) {
  const window = limit ? messages.slice(-limit) : messages;
  return {
    messages: window,
    sessionId: cachedSessionId,
    deltaCursor,
    hasMore: window.length < messages.length,
    ...(window.length < messages.length ? { olderCursor: `older:${deltaCursor}` } : {}),
    nextOffset: window.length,
    totalMessages: messages.length,
  };
}

type OpenObservation = {
  blankFrames: number;
  firstPaintRows: number;
  firstPaintLastLine: number;
  framesBeforeCommit: number;
  remounted: string[];
  removed: string[];
  moved: string[];
};

async function observeOpen(page: Page, sessionKey: string, durationMs: number) {
  return page.evaluate(
    ({ target, duration }) =>
      new Promise<OpenObservation>((resolve) => {
        const result: OpenObservation = {
          blankFrames: 0,
          firstPaintRows: 0,
          firstPaintLastLine: 0,
          framesBeforeCommit: 0,
          remounted: [],
          removed: [],
          moved: [],
        };
        let first: Map<string, { element: Element; top: number }> | undefined;
        let committed = false;
        let clicked = false;
        const lineOf = (text: string | null | undefined) =>
          Number(/Cached thread line (\d+):/.exec(text ?? "")?.[1] ?? 0);
        // Prepared rows stay in the DOM at zero opacity or hidden; only count what a reader sees.
        const readable = (element: Element) => {
          for (let node: Element | null = element; node; node = node.parentElement) {
            const style = getComputedStyle(node);
            if (
              style.visibility === "hidden" ||
              style.display === "none" ||
              style.opacity === "0"
            ) {
              return false;
            }
          }
          return true;
        };
        const started = performance.now();
        const visibleRows = () => {
          const pane = document.querySelector<HTMLElement & { sessionKey?: string }>(
            ".chat-pane-cache__pane--visible",
          );
          if (!pane || pane.sessionKey !== target) {
            return null;
          }
          return [...pane.querySelectorAll("[data-virtual-row-key]")].filter((row) => {
            const rect = row.getBoundingClientRect();
            return (
              rect.height > 0 &&
              rect.bottom > 0 &&
              rect.top < innerHeight &&
              lineOf(row.textContent) > 0 &&
              readable(row)
            );
          });
        };
        const frame = () => {
          const rows = visibleRows();
          const state = Reflect.get(
            document.querySelector(".chat-pane-cache__pane--visible") ?? {},
            "state",
          ) as { chatMessages?: unknown[] } | null;
          clicked ||= rows !== null || location.href.includes(encodeURIComponent(target));
          // History has committed once the pane holds a message the stored snapshot never had.
          committed ||= (state?.chatMessages ?? []).some(
            (entry) => lineOf(JSON.stringify(entry)) > 40,
          );
          if (clicked && !committed) {
            result.framesBeforeCommit += 1;
          }
          if (clicked) {
            if (!rows?.length) {
              result.blankFrames += 1;
            } else if (!first) {
              first = new Map(
                rows.map((row) => [
                  row.getAttribute("data-virtual-row-key")!,
                  { element: row, top: row.getBoundingClientRect().top },
                ]),
              );
              result.firstPaintRows = first.size;
              result.firstPaintLastLine = Math.max(...rows.map((row) => lineOf(row.textContent)));
            } else {
              // After the history commit the view follows the new tail, so painted rows may
              // scroll out and unmount; only removal or movement before it breaks the rule.
              for (const [key, seen] of first) {
                const current = document.querySelector(
                  `.chat-pane-cache__pane--visible [data-virtual-row-key="${CSS.escape(key)}"]`,
                );
                if (!current) {
                  if (!committed) {
                    result.removed.push(key);
                  }
                } else if (current !== seen.element) {
                  result.remounted.push(key);
                } else if (
                  !committed &&
                  Math.abs(current.getBoundingClientRect().top - seen.top) > 1
                ) {
                  result.moved.push(key);
                }
              }
            }
          }
          if (performance.now() - started < duration) {
            requestAnimationFrame(frame);
            return;
          }
          result.remounted = [...new Set(result.remounted)];
          result.removed = [...new Set(result.removed)];
          result.moved = [...new Set(result.moved)];
          resolve(result);
        };
        requestAnimationFrame(frame);
      }),
    { target: sessionKey, duration: durationMs },
  );
}

let webkitBrowser: Browser;
const suite = createControlUiE2eSuite({
  name: "Stale cached chat open",
  resources: {
    async run() {
      webkitBrowser = await webkit.launch({ headless: true });
    },
    async close() {
      await webkitBrowser?.close();
    },
  },
});

async function openStaleCachedChat(page: Page) {
  const gateway = await installMockGateway(page, {
    sessionKey: home,
    sessions: [
      createControlUiSessionRow(home, "Home thread", now),
      createControlUiSessionRow(cached, "Deployment notes", now - 60_000, {
        sessionId: cachedSessionId,
      }),
    ],
    historyMessages: [{ role: "assistant", content: "Home thread is ready." }],
    methodResponses: {
      "chat.startup": {
        cases: [
          {
            match: { sessionKey: cached },
            response: historyPage(savedMessages, "generation-a"),
          },
        ],
      },
    },
  });
  await page.goto(controlUiSessionUrl(suite.server.baseUrl, cached));
  await page.getByText("Cached thread line 40:", { exact: false }).waitFor();
  // A real visit leaves measured row heights in the snapshot it saves.
  const cachedSnapshotKey = await page
    .waitForFunction((target) => {
      const pane = document.querySelector(".chat-pane-cache__pane--active");
      const cache: Map<string, { snapshot?: { widgetHeights?: object } }> | undefined =
        pane && Reflect.get(pane, "state")?.chatMessagesBySession;
      const entry = cache && [...cache].find(([key]) => key.endsWith(`\u0000${target}`));
      return entry && Object.keys(entry[1].snapshot?.widgetHeights ?? {}).length > 0
        ? entry[0]
        : "";
    }, cached)
    .then((key) => key.jsonValue());
  await page.evaluate(async () => {
    const pane = document.querySelector(".chat-pane-cache__pane--active");
    await Reflect.get(pane!, "sessionSnapshotStore").flush();
  });

  // The transcript was rewritten (generation rotated) and grew while the user was away.
  await gateway.setMethodResponse("chat.startup", {
    cases: [
      { match: { sessionKey: cached, cursor: "generation-a" }, response: { kind: "reset" } },
      {
        match: { sessionKey: cached, limit: 8 },
        response: historyPage(currentMessages, "generation-b", 8),
      },
      {
        match: { sessionKey: cached },
        response: historyPage(currentMessages, "generation-b", 80),
      },
    ],
  });
  await page.goto(controlUiSessionUrl(suite.server.baseUrl, home));
  await page.getByText("Home thread is ready.", { exact: true }).waitFor();
  await gateway.setMethodDelay("chat.history", "forever");
  // The opening read rides on the subscription, so both carry the history latency.
  await gateway.setMethodDelay("chat.startup", HISTORY_LATENCY_MS);
  await gateway.setMethodDelay("sessions.messages.subscribe", HISTORY_LATENCY_MS);

  const link = page.getByRole("link", { name: "Deployment notes" }).first();
  await link.hover();
  await page.evaluate(async (key) => {
    const pane = document.querySelector(".chat-pane-cache__pane--active");
    await Reflect.get(pane!, "sessionSnapshotStore").warm(key);
  }, cachedSnapshotKey);
  const observation = observeOpen(page, cached, OBSERVE_MS);
  await link.click();
  const result = await observation;
  console.log("STALE_CACHED_OPEN", JSON.stringify(result));

  // The first frame shows the stored tail, well before the rotated history commits.
  expect(result.firstPaintRows).toBeGreaterThan(0);
  expect(result.firstPaintLastLine).toBe(40);
  expect(result.framesBeforeCommit).toBeGreaterThan(1);
  // The stored cursor rides on the subscription; its reset forces a cursorless reread.
  const opening = await gateway.getRequests("sessions.messages.subscribe", { key: cached });
  expect(
    opening
      .map((request) => request.params as { initialHistory?: { cursor?: string } })
      .map((params) => params.initialHistory?.cursor),
  ).toContain("generation-a");
  const rereads = await gateway.getRequests("chat.startup", { sessionKey: cached });
  expect(rereads.map((request) => (request.params as { cursor?: string }).cursor)).toContain(
    undefined,
  );
  expect(result.blankFrames).toBe(0);
  expect(result.removed).toEqual([]);
  expect(result.remounted).toEqual([]);
  expect(result.moved).toEqual([]);
  await page.locator(".chat-pane-cache__pane--visible .chat-thread").hover();
  await page.mouse.wheel(0, 50_000);
  await expect
    .poll(() =>
      page.evaluate(
        (key) =>
          [...document.querySelectorAll(".chat-pane-cache__pane--visible")].some(
            (pane) =>
              Reflect.get(pane, "sessionKey") === key &&
              pane.textContent?.includes("Cached thread line 52:"),
          ),
        cached,
      ),
    )
    .toBe(true);
}

suite.define(() => {
  it("shows the composer on a fresh WebKit open and keeps the draft through cached sync", async () => {
    const context = await webkitBrowser.newContext(createControlUiE2eContextOptions());
    try {
      const { sessionKey, transcript, row } = cachedRoute;
      const first = await context.newPage();
      await openCachedRoute(first, suite.server.baseUrl);
      const url = first.url();
      await first.close();

      const page = await context.newPage();
      await page.clock.install();
      const gateway = await installMockGateway(page, {
        sessionKey,
        authMethod: "trusted-proxy",
        authMode: "trusted-proxy",
        sessions: [row],
        heldMethods: ["connect", "sessions.messages.subscribe"],
        historyMessages: [
          { role: "assistant", content: transcript },
          { role: "user", content: "New question" },
          { role: "assistant", content: "Live answer" },
        ],
      });
      const entry = await holdModuleResponse(
        page,
        controlUiE2eBuiltModuleRequest("ui/src/pages/chat/route-entry.ts"),
      );
      const draft = "Keep typing before sync";
      try {
        await page.addInitScript(() => {
          const sample = () => {
            const field = document.getElementById("openclaw-boot-composer");
            if (!field) {
              requestAnimationFrame(sample);
              return;
            }
            Reflect.set(
              window,
              "firstComposerVisible",
              field.checkVisibility({
                checkOpacity: true,
                checkVisibilityCSS: true,
              }),
            );
          };
          requestAnimationFrame(sample);
        });
        await page.goto(url, { waitUntil: "commit" });
        await entry.request;
        await page.waitForFunction(() => Reflect.has(window, "firstComposerVisible"));
        expect(await page.evaluate(() => Reflect.get(window, "firstComposerVisible"))).toBe(true);
        await page.locator("#openclaw-boot-composer").fill(draft);
      } finally {
        entry.release();
      }
      await gateway.waitForRequest("connect");
      const pane = page.locator(".chat-pane-cache__pane--active");
      const rows = () =>
        pane
          .locator(".chat-thread .chat-text")
          .evaluateAll((texts) =>
            texts
              .filter((text) =>
                text.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }),
              )
              .map((text) => text.textContent.trim()),
          );
      const composer = pane.locator(".agent-chat__composer-combobox textarea");
      const expectDraft = async (text: string) => {
        expect(
          await composer.evaluate((field) =>
            field.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }),
          ),
        ).toBe(true);
        expect(await composer.inputValue()).toBe(text);
        expect(await composer.isEditable()).toBe(true);
        expect(
          await page
            .locator(
              ".gateway-connection-view:visible, .connect-splash__status:visible, .agent-chat__composer-status-text:visible, .chat-pane__connection-state:visible",
            )
            .count(),
        ).toBe(0);
      };
      await expect.poll(rows).toEqual([transcript]);
      await expectDraft(draft);
      const edited = "Draft edited with the cached chat open";
      await composer.fill(edited);
      const send = pane.locator(".chat-send-btn--send");
      const announcement = page.locator(".shell > .sr-only[role=status]");
      const expectQuietSync = async (step: string) => {
        if (process.env.OPENCLAW_CAPTURE_UI_PROOF === "1") {
          const content = [pane.locator(".chat-thread .chat-text").last(), composer, send];
          const frame = await takeControlUiScreenshotFrame(page, page.locator("body"), content, {
            elements: content,
            animations: "disabled",
          });
          await writeFile(path.join(suite.artifactDir, step + ".png"), frame.png);
        }
        expect(await rows()).toEqual([transcript]);
        await expectDraft(edited);
        expect(await announcement.textContent()).toBe("");
        expect(await gateway.getRequests("chat.send")).toEqual([]);
      };
      await page.clock.fastForward(2_100);
      await expectQuietSync("opening");
      await page.evaluate(() => {
        const digest = crypto.subtle.digest.bind(crypto.subtle);
        crypto.subtle.digest = async (algorithm, data) => {
          if (new TextDecoder().decode(data) === "e2e-device-token") {
            crypto.subtle.digest = digest;
            await new Promise<void>((release) => {
              Reflect.set(window, "resumeVerification", release);
            });
          }
          return digest(algorithm, data);
        };
      });
      await gateway.resolveDeferred("connect");
      await page.waitForFunction(() => Reflect.has(window, "resumeVerification"));
      await expect.poll(() => send.isDisabled()).toBe(true);
      await expectQuietSync("verification");
      await page.evaluate(() => Reflect.get(window, "resumeVerification")());
      const opening = await gateway.waitForRequest("sessions.messages.subscribe", {
        match: { key: sessionKey },
      });
      expect(opening.params).toHaveProperty("initialHistory");
      expect(await getInitialHistoryRequests(gateway, sessionKey)).toHaveLength(1);
      expect(await rows()).toEqual([transcript]);
      await expectDraft(edited);
      await gateway.resolveDeferred("sessions.messages.subscribe");
      await expect.poll(rows).toEqual([transcript, "New question", "Live answer"]);
      expect(await getInitialHistoryRequests(gateway, sessionKey)).toHaveLength(1);
      await expectDraft(edited);
      expect(await gateway.getRequests("chat.send")).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it("paints the stored thread once and keeps it in place while rotated history catches up", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      await openStaleCachedChat(page);
    });
  });

  it("paints the stored thread once and keeps it in place in WebKit", async () => {
    const context = await webkitBrowser.newContext(createControlUiE2eContextOptions());
    try {
      await openStaleCachedChat(await context.newPage());
    } finally {
      await context.close();
    }
  });
});
