import { writeFile } from "node:fs/promises";
import path from "node:path";
import { withTimeout } from "@openclaw/fs-safe/advanced";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { type Page, webkit } from "playwright";
import { expect, it, onTestFinished } from "vitest";
import { persistColdLoadWarmState } from "../../../scripts/lib/control-ui-bench-warm-state.ts";
import {
  appendSessionTranscriptReport,
  appendTranscriptMessages,
  patchSessionEntryCore,
} from "../../../src/config/sessions/session-accessor.ts";
import { ensureGatewayOwnerProfile } from "../../../src/state/user-profiles.ts";
import type { OpenClawTestInstance } from "../../../test/helpers/openclaw-test-instance.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import {
  waitForControlUiGatewayReady,
  waitForControlUiGatewayReconnecting,
} from "../test-helpers/control-ui-e2e-readiness.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e.ts";
import { assertServedUi, chatControls, pairFixture } from "./chat-lifecycle.test-support.ts";
import { connectChatGateway, createChatGatewayInstance } from "./chat-real-gateway.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const sessionKey = "agent:main:completed-history-proof";
const viewport = { width: 1280, height: 900 };
const captureMedia = Boolean(process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR);
const prompt = "Compare the saved evidence.";
const reasoning = ["Check the first source.", "Compare the second source."] as const;
const commentary = "The first source is checked.";
const answer = "The saved evidence agrees.";
const draft = "Keep this unsent follow-up.";
const expectedIds = ["question", "reasoning-one", "commentary", "reasoning-two", "answer"];
const visibleOrder = [reasoning[0], commentary, reasoning[1], answer];
const text = (value: string) => ({ type: "text", text: value });
const messageId = (message: unknown) =>
  asOptionalRecord(asOptionalRecord(message)?.["__openclaw"])?.id;
let instance: OpenClawTestInstance;
let client: Awaited<ReturnType<typeof connectChatGateway>>;
let clientSignal: AbortSignal;
const suite = createControlUiE2eSuite({
  name: "Completed assistant history through a real Gateway",
  startServerBeforeBrowser: true,
  resources: {
    async run(signal) {
      clientSignal = signal;
      client = await connectChatGateway(instance, signal);
    },
    async close() {
      await client?.stopAndWait();
    },
  },
  async startServer() {
    instance = await createChatGatewayInstance({
      name: "completed-history",
      provider: "history-fixture",
      identity: "History assistant",
      model: "unused",
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: "synthetic-unused-key",
      models: [{ id: "unused", name: "Unused fixture model" }],
      entrypoint: ["dist/index.js"],
      config: { update: { checkOnStart: false }, browser: { enabled: false } },
    });
    try {
      ensureGatewayOwnerProfile("Synthetic viewer", { env: instance.env });
      await instance.startGateway();
      return { baseUrl: `http://127.0.0.1:${instance.port}/`, close: () => instance.cleanup() };
    } catch (error) {
      return runQaGatewayFixture(
        async () => {
          throw error;
        },
        () => instance.cleanup(),
      );
    }
  },
});

async function holdOlderHistory(page: Page, key: string, holdRefresh = false) {
  let heldId: string | undefined;
  let refreshId: string | undefined;
  const held = Promise.withResolvers<() => void>();
  const refresh = Promise.withResolvers<() => void>();
  await page.routeWebSocket("**/*", (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((data) => {
      const frame = asOptionalRecord(JSON.parse(data.toString()));
      const params = asOptionalRecord(frame?.params);
      if (
        !heldId &&
        frame?.method === "chat.history" &&
        typeof frame.id === "string" &&
        params?.sessionKey === key &&
        (params.cursor || (holdRefresh && params.messageId)) &&
        !params.knownState
      ) {
        heldId = frame.id;
      } else if (
        holdRefresh &&
        heldId &&
        !refreshId &&
        frame?.method === "chat.history" &&
        typeof frame.id === "string" &&
        params?.sessionKey === key &&
        params.knownState
      ) {
        refreshId = frame.id;
      }
      server.send(data);
    });
    server.onMessage((data) => {
      const frame = asOptionalRecord(JSON.parse(data.toString()));
      if (heldId && frame?.id === heldId && frame.type === "res" && frame.ok) {
        held.resolve(() => socket.send(data));
      } else if (refreshId && frame?.id === refreshId && frame.type === "res" && frame.ok) {
        refresh.resolve(() => socket.send(data));
      } else {
        socket.send(data);
      }
    });
  });
  return { received: held.promise, refreshReceived: refresh.promise };
}

suite.define(() => {
  it("shows a request error offline without losing the draft", async () => {
    const key = "agent:main:offline-request-error";
    const { sessionId } = await client.request<{ sessionId: string }>("sessions.create", {
      key,
      agentId: "main",
    });
    await appendTranscriptMessages(
      { agentId: "main", sessionKey: key, sessionId, env: instance.env },
      {
        messages: [
          {
            message: { role: "user", content: [text("Review the saved evidence.\n".repeat(600))] },
          },
        ],
      },
    );
    await suite.withPage(
      { viewport, colorScheme: "light", serviceWorkers: "block" },
      async ({ page }) => {
        await pairFixture(page, instance);
        await page.routeWebSocket("**/*", (socket) => {
          const server = socket.connectToServer();
          socket.onMessage((data) => {
            const frame = asOptionalRecord(JSON.parse(data.toString()));
            const params = asOptionalRecord(frame?.params);
            if (frame?.method === "chat.message.get" && params?.sessionKey === key) {
              server.send(
                JSON.stringify({ ...frame, params: { ...params, messageId: "missing" } }),
              );
            } else {
              server.send(data);
            }
          });
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
        await waitForControlUiGatewayReady(page);
        await page.locator(".chat-group.user").waitFor();
        const { pane, composer } = chatControls(page);
        await composer.fill(draft);
        await composer.press("Control+Home");
        await page.route("**/chat-notices-runtime-*.js*", (route) =>
          route.abort("internetdisconnected"),
        );
        await composer.press("ArrowUp");
        const topbar = pane.locator(".chat-topbar-notices:visible");
        const notice = topbar.getByRole("alert");
        await notice
          .getByText(
            "Some interface files could not be downloaded. Check your connection, then reload.",
            { exact: true },
          )
          .waitFor();
        await instance.stopGateway();
        try {
          await waitForControlUiGatewayReconnecting(page);
          expect(await topbar.locator(".lazy-view-error").count()).toBe(0);
          const dismiss = notice.getByRole("button", { name: "Dismiss error", exact: true });
          expect(await dismiss.evaluate((button) => getComputedStyle(button).opacity)).toBe("1");
          expect(await notice.locator(".app-toast__message").textContent()).toBe(
            "Couldn’t load the full prompt. Your draft is unchanged. Press ArrowUp to try again.",
          );
          const recoveryBox = await notice.boundingBox();
          const bubbleBox = await pane.locator(".chat-group.user .chat-bubble").boundingBox();
          expect(recoveryBox).not.toBeNull();
          expect(bubbleBox).not.toBeNull();
          expect(recoveryBox!.y + recoveryBox!.height).toBeLessThanOrEqual(bubbleBox!.y);
          expect(await composer.inputValue()).toBe(draft);
          await composer.fill("Keep editing offline.");
          expect(await composer.inputValue()).toBe("Keep editing offline.");
          await dismiss.click();
          await notice.waitFor({ state: "detached" });
        } finally {
          await client.stopAndWait();
          await instance.startGateway();
          client = await connectChatGateway(instance, clientSignal);
        }
      },
    );
  });
  it("returns to a reply original after a tail refresh interrupts older history", async () => {
    const key = "agent:main:reply-refresh-proof";
    const { sessionId } = await client.request<{ sessionId: string }>("sessions.create", {
      key,
      agentId: "main",
      label: "Field trip planning",
    });
    const original = "Travel budget approved: reserve $480 for the field trip.";
    const latest = "I will reserve the vans within that budget.";
    await appendTranscriptMessages(
      { agentId: "main", sessionKey: key, sessionId, env: instance.env },
      {
        messages: [
          { eventId: "trip-budget", message: { role: "user", content: [text(original)] } },
          ...Array.from({ length: 96 }, (_, i) => ({
            message: {
              role: i % 2 ? "assistant" : "user",
              content: [
                text("Field trip planning note " + (i + 1) + ": confirm the route and supplies."),
              ],
            },
          })),
          {
            eventId: "trip-reply",
            message: {
              role: "user",
              content: [text(latest)],
              __openclaw: { replyToId: "trip-budget" },
            },
          },
        ],
      },
    );
    const context = await suite.newBrowserContext({
      viewport,
      colorScheme: "light",
      reducedMotion: "reduce",
      serviceWorkers: "block",
    });
    const page = await context.newPage();
    await pairFixture(page, instance);
    const history = await holdOlderHistory(page, key, true);
    await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
    await waitForControlUiGatewayReady(page);
    await assertServedUi(page, suite.server.baseUrl);
    const { pane } = chatControls(page);
    await pane.getByText(latest, { exact: true }).waitFor();
    await pane
      .locator('[data-entry-id="trip-reply"] .chat-reply-attribution--inline')
      .getByRole("button")
      .click();
    const releaseOlder = await withTimeout(history.received, 10_000);
    expect(new URL(page.url()).searchParams.get("message")).toBe("trip-budget");
    await client.request("chat.inject", {
      sessionKey: key,
      message: "The route map is now ready.",
    });
    const releaseRefresh = await withTimeout(history.refreshReceived, 10_000);
    if (captureMedia) {
      await page.screenshot({
        path: path.join(suite.artifactDir, "reply-refresh-interrupted.png"),
      });
    }
    releaseRefresh();
    releaseOlder();
    const selected = pane.locator('[data-entry-id="trip-budget"].chat-bubble--reply-target');
    try {
      await selected.waitFor({ timeout: 5000 });
      await expect
        .poll(() =>
          selected.evaluate((el) => {
            const rect = el.getBoundingClientRect();
            const thread = el.closest(".chat-thread")!.getBoundingClientRect();
            return rect.top >= thread.top && rect.bottom <= thread.bottom;
          }),
        )
        .toBe(true);
      expect(new URL(page.url()).searchParams.has("message")).toBe(false);
    } finally {
      if (captureMedia) {
        const frame = await takeControlUiScreenshotFrame(
          page,
          pane,
          [pane.getByRole("textbox", { name: "Chat composer", exact: true })],
          { animations: "disabled" },
        );
        await writeFile(path.join(suite.artifactDir, "reply-refresh-after-retry.png"), frame.png);
      }
    }
  });

  it("recovers a newly completed turn when returning to the retained conversation", async () => {
    const key = "agent:main:retained-completion";
    const other = "agent:main:retained-neighbor";
    const runId = "workspace-check";
    const question = "Inspect the workspace.";
    const reply = "The workspace is clean.";
    const scope = { agentId: "main", sessionKey: key, env: instance.env };
    const { sessionId } = await client.request<{ sessionId: string }>("sessions.create", {
      key,
      agentId: "main",
      label: "Workspace check",
    });
    const neighbor = await client.request<{ sessionId: string }>("sessions.create", {
      key: other,
      agentId: "main",
      label: "Other conversation",
    });
    await appendTranscriptMessages(
      { ...scope, sessionId },
      {
        messages: [
          { eventId: "prompt", message: { role: "user", content: [text(question)] } },
          {
            eventId: "call",
            message: {
              role: "assistant",
              stopReason: "toolUse",
              content: [
                { type: "toolCall", name: "read", id: "check", arguments: { path: "README.md" } },
              ],
            },
          },
          {
            eventId: "result",
            message: {
              role: "toolResult",
              toolName: "read",
              toolCallId: "check",
              content: [text("Inspection complete.")],
            },
          },
        ],
      },
    );
    await appendTranscriptMessages(
      { ...scope, sessionKey: other, sessionId: neighbor.sessionId },
      {
        messages: [
          { eventId: "neighbor", message: { role: "user", content: [text("Another chat.")] } },
        ],
      },
    );
    await suite.withPage({ viewport, permissions: ["local-network-access"] }, async ({ page }) => {
      await pairFixture(page, instance);
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
      await waitForControlUiGatewayReady(page);
      await assertServedUi(page, suite.server.baseUrl);
      const visible = chatControls(page).pane;
      const select = (target: string) =>
        page.locator(`.sidebar-recent-session[data-session-key="${target}"] a`).click();
      await visible.getByText(question, { exact: true }).waitFor();
      await select(other);
      await visible.getByText("Another chat.", { exact: true }).waitFor();
      // A separate writer persists the turn. The Gateway publishes its roster row, not the message body.
      await appendTranscriptMessages(
        { ...scope, sessionId },
        {
          messages: [
            {
              eventId: "completed-answer",
              message: {
                role: "assistant",
                stopReason: "stop",
                content: [text(reply)],
                __openclaw: { runId },
              },
            },
          ],
        },
      );
      await patchSessionEntryCore(scope, () => ({
        status: "done",
        lastRunId: runId,
        endedAt: Date.now(),
      }));
      await client.request("sessions.patch", { key, label: "Completed check" });
      await page
        .locator(`.sidebar-recent-session[data-session-key="${key}"]`)
        .getByText("Completed check", { exact: true })
        .waitFor();
      await select(key);
      await visible
        .locator(".chat-bubble")
        .getByText(reply, { exact: true })
        .waitFor({ timeout: 5_000 });
    });
  });

  it.each([
    ["separate", "amber survey marker"],
    ["shared", "amber survey marker"],
    ["shared", "beta.toml"],
    ["shared", "parser marker"],
    ["shared", "parser 東京"],
  ] as const)("opens %s entries for %s", async (layout, query) => {
    const key = `agent:main:bridge-inspection-${layout}-${query.replace(/[^a-z]/g, "-")}`;
    const label = `East pier inspection (${layout}: ${query})`;
    const { sessionId } = await client.request<{ sessionId: string }>("sessions.create", {
      key,
      agentId: "main",
      label,
    });
    const selected = "I found the amber survey marker beside beta.toml in 西東京市.";
    const other = "The TOML parser accepted the beta settings.";
    const unrelated = "I checked the access road.";
    const final = "The east pier is ready for inspection.";
    const scope = { agentId: "main", sessionKey: key, sessionId, env: instance.env };
    const blocks = [other, selected, unrelated, final].map((value, index) => ({
      type: "text",
      text: value,
      textSignature: JSON.stringify({
        v: 1,
        id: "item-" + index,
        phase: value === final ? "final_answer" : "commentary",
      }),
    }));
    const entries = layout === "shared" ? [blocks] : blocks.map((block) => [block]);
    await appendTranscriptMessages(scope, {
      messages: [
        {
          message: {
            role: "user",
            content: [text("Check the inspection notes for the east pier.")],
          },
        },
        ...entries.map((content, index) => ({
          eventId: `part-${index}`,
          message: { role: "assistant", content, stopReason: "stop" },
        })),
      ],
    });
    if (query === "parser 東京") {
      // The paired browser opts in at connect; this ordinary RPC client did not.
      const { results } = await client.request<{
        results: { sessionKey: string; matchLines?: number[] }[];
      }>("sessions.search", { query, scope: { agentId: "main" } });
      const legacyHit = results.find((hit) => hit.sessionKey === key);
      expect(legacyHit).toBeDefined();
      expect(legacyHit).not.toHaveProperty("matchLines");
    }
    await suite.withPage(
      { viewport, colorScheme: "light", permissions: ["local-network-access"] },
      async ({ page }) => {
        await pairFixture(page, instance);
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
        await waitForControlUiGatewayReady(page);
        const { pane } = chatControls(page);
        await pane.getByText(selected, { exact: true }).waitFor();
        const toggleCommentary = async () => {
          await pane.locator(".chat-header-session-menu__trigger").click();
          await pane.getByRole("menuitem", { name: "View", exact: true }).hover();
          await pane.getByRole("menuitemcheckbox", { name: /Keep commentary/ }).click();
        };
        await toggleCommentary();
        await pane.getByText(selected, { exact: true }).waitFor({ state: "hidden" });
        await page.goto(new URL("sessions", suite.server.baseUrl).href);
        const search = page.getByRole("search", { name: "Search chats" });
        await search.getByRole("button", { name: "Search chats" }).click();
        const input = search.getByRole("searchbox");
        await input.fill(query);
        await input.press("Enter");
        await page
          .locator(".sessions-transcript-search__result")
          .filter({ hasText: label })
          .filter({ hasText: selected })
          .click();
        const split = query === "parser marker" || query === "parser 東京";
        const highlight = pane.locator(".chat-bubble--reply-target");
        await highlight.getByText(split ? other : selected, { exact: true }).waitFor();
        expect((await highlight.allTextContents()).map((value) => value.trim())).toEqual(
          split ? [other, selected] : [selected],
        );
        expect(await pane.getByText(selected, { exact: true }).isVisible()).toBe(true);
        expect(await pane.getByText(other, { exact: true }).isVisible()).toBe(split);
        expect(await pane.getByText(unrelated, { exact: true }).isVisible()).toBe(false);
        expect(await highlight.getByText(final, { exact: true }).isVisible()).toBe(false);
        expect(
          await page.getByText("Couldn’t open the original message.", { exact: true }).isVisible(),
        ).toBe(false);
        await page.reload();
        await pane.getByText(final, { exact: true }).waitFor();
        expect(await pane.getByText(selected, { exact: true }).isVisible()).toBe(false);
        await toggleCommentary();
        await pane.getByText(other, { exact: true }).waitFor();
      },
    );
  });

  it("shows the Find match when older history arrives late", async () => {
    const key = "agent:main:shoreline-inspection";
    const { sessionId } = await client.request<{ sessionId: string }>("sessions.create", {
      key,
      agentId: "main",
      label: "Shoreline inspection",
    });
    const query = "amber survey marker";
    const notes = Array.from(
      { length: 150 },
      (_, i) => `Station ${i + 1}: ${i === 74 ? query : "water level steady"}.`,
    ).join("\n\n");
    await appendTranscriptMessages(
      { agentId: "main", sessionKey: key, sessionId, env: instance.env },
      {
        messages: Array.from({ length: 98 }, (_, i) => ({
          message: {
            role: i % 2 ? "assistant" : "user",
            content: [
              text(
                i === 1
                  ? `<details>\n<summary>Field notes</summary>\n\n${notes}\n\n</details>`
                  : `Inspection update ${i + 1}.`,
              ),
            ],
          },
        })),
      },
    );
    await suite.withPage(
      { viewport: { width: 1280, height: 800 }, colorScheme: "light", serviceWorkers: "block" },
      async ({ page }) => {
        await pairFixture(page, instance);
        const history = await holdOlderHistory(page, key);
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
        await waitForControlUiGatewayReady(page);
        await assertServedUi(page, suite.server.baseUrl);
        const { pane } = chatControls(page);
        await pane.getByText("Inspection update 98.", { exact: true }).waitFor();
        await pane.locator(".agent-chat__composer-combobox textarea").press("ControlOrMeta+f");
        await pane.getByRole("textbox", { name: "Search loaded messages" }).fill(query);
        const release = await history.received;
        await page.evaluate(async () => {
          for (let i = 0; i < 150; i++) {
            await new Promise<number>((resolve) => {
              requestAnimationFrame(resolve);
            });
          }
        });
        release();
        const thread = pane.locator(".chat-thread");
        const match = thread.getByText("Station 75: amber survey marker.", { exact: true });
        await match.waitFor();
        try {
          await expect
            .poll(() =>
              thread.evaluate((el) => {
                const bounds = el.getBoundingClientRect();
                return Array.from(CSS.highlights.get("openclaw-chat-search") ?? [], (range) => {
                  const box = (range as Range).getBoundingClientRect();
                  return box.height > 0 && box.top >= bounds.top && box.bottom <= bounds.bottom;
                });
              }),
            )
            .toEqual([true]);
        } finally {
          if (captureMedia) {
            await page.screenshot({ path: path.join(suite.artifactDir, "late-find.png") });
          }
        }
      },
    );
  });

  it("reveals the second palette match in one entry while older history is loading", async () => {
    const key = "agent:main:harbor-survey";
    const { sessionId } = await client.request<{ sessionId: string }>("sessions.create", {
      key,
      agentId: "main",
      label: "Harbor survey",
    });
    const first = "The amber buoy is anchored at the north pier.";
    const second = "The cobalt beacon is visible from the harbor entrance.";
    const latest = "The harbor log is ready for handover.";
    const notes = Array.from({ length: 96 }, (_, i) => ({
      message: {
        role: i % 2 ? "assistant" : "user",
        content: [
          text(
            i === 95
              ? latest
              : "Survey station " +
                  (i + 1) +
                  (i % 2 ? ": inspection complete." : ": check the water level."),
          ),
        ],
      },
    }));
    await appendTranscriptMessages(
      { agentId: "main", sessionKey: key, sessionId, env: instance.env },
      {
        messages: [
          { message: { role: "user", content: [text("Inspect the harbor navigation marks.")] } },
          {
            eventId: "markers",
            message: {
              role: "assistant",
              stopReason: "stop",
              content: [first, second, "Both marks are in service."].map((value, i) => ({
                type: "text",
                text: value,
                textSignature: JSON.stringify({
                  v: 1,
                  id: "mark-" + i,
                  phase: i === 2 ? "final_answer" : "commentary",
                }),
              })),
            },
          },
          ...notes,
        ],
      },
    );
    const browser =
      process.env.OPENCLAW_CONTROL_UI_E2E_BROWSER === "webkit"
        ? await webkit.launch()
        : suite.browser;
    const context = await browser.newContext({
      viewport,
      colorScheme: "light",
      reducedMotion: "reduce",
      serviceWorkers: "block",
    });
    try {
      const page = await context.newPage();
      await pairFixture(page, instance);
      const history = await holdOlderHistory(page, key);
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
      await waitForControlUiGatewayReady(page);
      await assertServedUi(page, suite.server.baseUrl);
      const { pane } = chatControls(page);
      await pane.getByText(latest, { exact: true }).waitFor();
      const select = async (query: string) => {
        await page.keyboard.press("ControlOrMeta+k");
        const palette = page.locator(".cmd-palette");
        await palette.locator(".cmd-palette__input").fill(query);
        const result = palette.getByRole("option").filter({ hasText: query });
        await result.waitFor();
        const href = new URL((await result.getAttribute("href"))!, page.url());
        expect(href.searchParams.get("message")).toBe("markers");
        expect(href.searchParams.get("transcript")).toBe(sessionId);
        expect(href.hash).toMatch(/^#hit=entry&line=/u);
        await result.click();
        await page.waitForURL(href.href);
        return href;
      };
      const firstHit = await select("amber buoy");
      const release = await history.received;
      const secondHit = await select("cobalt beacon");
      expect(secondHit.pathname + secondHit.search).toBe(firstHit.pathname + firstHit.search);
      expect(secondHit.hash).not.toBe(firstHit.hash);
      release();
      const highlight = pane.locator(".chat-bubble--reply-target");
      try {
        const selected = highlight.getByText(second, { exact: true });
        await selected.waitFor({ timeout: 5000 });
        await expect
          .poll(() =>
            selected.evaluate((el) => {
              const rect = el.getBoundingClientRect();
              const thread = el.closest(".chat-thread")!.getBoundingClientRect();
              return rect.top >= thread.top && rect.bottom <= thread.bottom;
            }),
          )
          .toBe(true);
        expect(await highlight.getByText(first, { exact: true }).count()).toBe(0);
        expect(new URL(page.url()).searchParams.has("message")).toBe(false);
      } finally {
        if (captureMedia) {
          await page.screenshot({ path: path.join(suite.artifactDir, "second-palette-hit.png") });
        }
      }
    } finally {
      await context.close();
      if (browser !== suite.browser) {
        await browser.close();
      }
    }
  });

  it("keeps background delivery in work details without hiding a blocked reply", async () => {
    const key = "agent:main:dashboard:delivery-history";
    const { sessionId } = await client.request<{ sessionId: string }>("sessions.create", {
      key,
      agentId: "main",
      label: "Release notes review",
    });
    const scope = { agentId: "main", sessionKey: key, sessionId, env: instance.env };
    const append = (id: string, role: string, content: string) =>
      appendTranscriptMessages(scope, {
        messages: [
          { eventId: id, message: { role, content: [text(content)], __openclaw: { runId: id } } },
        ],
      });
    const report = (runId: string, content: string, childRunId?: string) =>
      appendSessionTranscriptReport(scope, {
        kind: "custom",
        customTypes: ["run-failed-before-reply"],
        selectReport: () => ({
          customType: "run-failed-before-reply",
          display: true,
          content,
          details: { runId, ...(childRunId ? { childRunId } : {}) },
        }),
      });
    await append("review", "user", "Which changes are in the release notes?");
    const findings = ["Composer layout is documented.", "Sidebar navigation is documented."];
    for (const [i, finding] of findings.entries()) {
      const child = "review-" + i;
      expect(
        (
          await report(
            "subagent-delivery-failure:" + child + ":1",
            "The child result couldn't be delivered to this conversation.\n\n" + finding,
            child,
          )
        ).ok,
      ).toBe(true);
    }
    const releaseSummary = "The release notes cover the composer layout and sidebar navigation.";
    await append("review-answer", "assistant", releaseSummary);
    await append("follow-up", "user", "Can you check the mobile changes too?");
    expect((await report("follow-up", "The AI service is temporarily unavailable.")).ok).toBe(true);
    await suite.withPage(
      { viewport, colorScheme: "dark", permissions: ["local-network-access"] },
      async ({ page }) => {
        await pairFixture(page, instance);
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
        await waitForControlUiGatewayReady(page);
        const { pane, composer } = chatControls(page);
        const reply = pane.getByText(releaseSummary, { exact: true });
        await reply.waitFor();
        const errors = pane.locator(".chat-run-failure__toggle");
        const blocked = pane.locator('[data-run-failure="follow-up"] .chat-run-failure__toggle');
        await blocked.waitFor();
        const capture = async (stage: string, selector: string) => {
          if (!captureMedia) {
            return;
          }
          const target = pane.locator(selector).first();
          const frame = await takeControlUiScreenshotFrame(page, pane, [target], {
            elements: [pane, target],
            animations: "disabled",
          });
          await writeFile(path.join(suite.artifactDir, stage + ".png"), frame.png);
          await writeFile(
            path.join(suite.artifactDir, stage + ".json"),
            JSON.stringify(frame.elements.map((e) => e.bounds)),
          );
        };
        await capture(
          "conversation",
          (await errors.count()) > 1
            ? ".chat-run-failure__toggle"
            : ".chat-activity-group__summary",
        );
        expect(await errors.count()).toBe(1);
        await composer.fill("Keep my follow-up draft");
        const work = pane.locator(".chat-activity-group__summary").first();
        await work.click();
        for (const finding of findings) {
          await pane.getByText(finding, { exact: false }).last().waitFor();
        }
        await capture("work-details", ".chat-tool-card__block-content");
        await work.click();
        await blocked.click();
        await pane
          .getByText("The AI service is temporarily unavailable.", { exact: true })
          .waitFor();
        await capture("blocked-reply", ".chat-run-failure__log");
        expect(await composer.inputValue()).toBe("Keep my follow-up draft");
        await page.reload();
        await blocked.waitFor();
        expect(await errors.count()).toBe(1);
        await reply.waitFor();
      },
    );
  });

  it("restores completed history on reload without empty replies or lost drafts", async () => {
    const created = await client.request<{ sessionId: string }>("sessions.create", {
      key: sessionKey,
      agentId: "main",
      label: "Saved evidence",
    });
    await client.request("sessions.patch", { key: sessionKey, reasoningLevel: "on" });
    const assistant = (content: unknown[], stopReason = "stop") => ({
      role: "assistant",
      content,
      stopReason,
      __openclaw: { runId: "saved-evidence" },
    });
    await appendTranscriptMessages(
      { agentId: "main", sessionKey, sessionId: created.sessionId, env: instance.env },
      {
        messages: [
          { eventId: "question", message: { role: "user", content: [text(prompt)] } },
          {
            eventId: "reasoning-one",
            message: assistant([{ type: "thinking", thinking: reasoning[0] }]),
          },
          {
            eventId: "commentary",
            message: assistant([
              {
                ...text(commentary),
                textSignature: JSON.stringify({ v: 1, id: "progress-item", phase: "commentary" }),
              },
            ]),
          },
          {
            eventId: "reasoning-two",
            message: assistant([{ type: "thinking", thinking: reasoning[1] }], "length"),
          },
          ...["stop", "length"].map((stopReason) => ({
            eventId: `empty-${stopReason}`,
            message: assistant([text(""), { type: "thinking", thinking: "" }], stopReason),
          })),
          { eventId: "answer", message: assistant([text(answer)]) },
        ],
      },
    );
    // Pair before recording so the single-use handoff stays outside proof media.
    const setup = await suite.newBrowserContext({
      viewport,
      permissions: ["local-network-access"],
    });
    await pairFixture(await setup.newPage(), instance);
    const storageState = await setup.storageState();
    await suite.closeBrowserContext(setup);
    await suite.withPage(
      {
        viewport,
        storageState,
        locale: "en-US",
        colorScheme: "light",
        serviceWorkers: "block",
        permissions: ["local-network-access"],
        ...(captureMedia ? { recordVideo: { dir: suite.artifactDir, size: viewport } } : {}),
      },
      async ({ page }) => {
        // Reuse the loading fixture's passive frame boundary, retaining only history facts.
        type HistoryRead = {
          cursor: boolean;
          completed: boolean;
          ok?: boolean;
          kind?: string;
          messageCount?: number;
          hasAnswer?: boolean;
        };
        const reads: HistoryRead[] = [];
        page.on("websocket", (socket) => {
          const pending = new Map<string, { read: HistoryRead; subscribed: boolean }>();
          socket.on("framesent", ({ payload }) => {
            const frame = asOptionalRecord(JSON.parse(String(payload)));
            const params = asOptionalRecord(frame?.params);
            const subscribed = frame?.method === "sessions.messages.subscribe";
            const history = subscribed
              ? asOptionalRecord(params?.initialHistory)
              : frame?.method === "chat.startup" || frame?.method === "chat.history"
                ? params
                : undefined;
            if (
              frame?.type !== "req" ||
              typeof frame.id !== "string" ||
              !history ||
              (subscribed ? params?.key : params?.sessionKey) !== sessionKey
            ) {
              return;
            }
            const read = { cursor: typeof history.cursor === "string", completed: false };
            reads.push(read);
            pending.set(frame.id, { read, subscribed });
          });
          socket.on("framereceived", ({ payload }) => {
            const frame = asOptionalRecord(JSON.parse(String(payload)));
            const selected =
              frame?.type === "res" && typeof frame.id === "string"
                ? pending.get(frame.id)
                : undefined;
            if (!selected || !frame) {
              return;
            }
            const body = asOptionalRecord(frame.payload);
            const initial = asOptionalRecord(body?.initialHistory);
            const history = selected.subscribed ? asOptionalRecord(initial?.payload) : body;
            const messages = Array.isArray(history?.messages) ? history.messages : undefined;
            Object.assign(selected.read, {
              completed: true,
              ok: frame.ok === true && (!selected.subscribed || initial?.ok === true),
              kind: typeof history?.kind === "string" ? history.kind : "window",
              messageCount: messages?.length,
              hasAnswer: messages?.some((message) => messageId(message) === "answer"),
            });
            pending.delete(String(frame.id));
          });
          socket.on("close", () => pending.clear());
        });
        const observations: Array<{
          phase: string;
          ids: unknown[];
          visible: string[];
          emptyBubbles: number;
          draft: string;
          reads: HistoryRead[];
        }> = [];
        onTestFinished(async () => {
          await writeFile(
            path.join(suite.artifactDir, "history-proof.json"),
            JSON.stringify({ observations, reads }, null, 2),
          );
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        await waitForControlUiGatewayReady(page);
        await assertServedUi(page, suite.server.baseUrl);
        const { pane, composer } = chatControls(page);
        const settle = async (after: number) => {
          await pane.getByText(answer, { exact: true }).waitFor();
          await expect.poll(() => reads.slice(after).some((read) => read.completed)).toBe(true);
          await expect
            .poll(() => pane.evaluate((element) => Reflect.get(element, "transcriptReady")))
            .toBe(true);
          await pane.evaluate((element) => Reflect.get(element, "updateComplete"));
          const work = pane.locator(".chat-work-group > .chat-activity-group__summary");
          if (await work.count()) {
            await work.hover();
            if ((await work.getAttribute("aria-expanded")) !== "true") {
              await work.click();
            }
            await expect.poll(() => work.getAttribute("aria-expanded")).toBe("true");
          }
        };
        const capture = async (phase: string, after: number, screenshot: boolean) => {
          await settle(after);
          const content = (await pane.textContent()) ?? "";
          const visible: string[] = [];
          for (const label of visibleOrder) {
            if (await pane.getByText(label, { exact: true }).isVisible()) {
              visible.push(label);
            }
          }
          if (screenshot && captureMedia) {
            const frame = await takeControlUiScreenshotFrame(
              page,
              pane,
              [pane.getByText(prompt, { exact: true }), pane.getByText(answer, { exact: true })],
              { animations: "disabled" },
            );
            await writeFile(path.join(suite.artifactDir, `${phase}.png`), frame.png);
          }
          const warmInput: Parameters<typeof persistColdLoadWarmState>[0] = {
            sessionKey,
            sidebarView: "sessions",
          };
          // Sidebar persistence has its own writer; transcript settlement does not flush it.
          await page
            .locator('aside.sidebar[data-snapshot-state="live"][data-snapshot-saved="true"]')
            .waitFor();
          const warm = await page.evaluate(persistColdLoadWarmState, warmInput);
          const record = warm.storage.records.snapshots.find((entry) =>
            entry.sessionKey.endsWith(`\u0000${sessionKey}`),
          );
          if (!record) {
            throw new Error("Selected scoped snapshot was not persisted");
          }
          observations.push({
            phase,
            ids: record.snapshot.messages.map(messageId),
            visible: visible.toSorted((a, b) => content.indexOf(a) - content.indexOf(b)),
            emptyBubbles: await pane.locator('.chat-bubble[data-entry-id^="empty-"]').count(),
            draft: await composer.inputValue(),
            reads: structuredClone(reads.slice(after)),
          });
          return record;
        };
        const current = await capture("cold", 0, true);
        expect(await pane.locator('.chat-bubble[data-entry-id="answer"]').count()).toBe(1);
        expect(typeof asOptionalRecord(current.snapshot)?.deltaCursor).toBe("string");
        await composer.fill(draft);
        await composer.press("Tab");
        const stale = {
          ...current,
          projectionVersion: 12,
          snapshot: {
            ...current.snapshot,
            messages: current.snapshot.messages.filter((message) =>
              ["question", "answer"].includes(String(messageId(message))),
            ),
          },
        };
        // Preserve the real scope/session/current cursor and replace only the affected rows.
        // Unload pagehide writers before replacing one snapshot; draft/outbox stores stay owned.
        const url = page.url();
        const resetUrl = new URL("/__control-ui-bench-warm-reset__", url).href;
        await page.route(resetUrl, (route) =>
          route.fulfill({ body: "", contentType: "text/html" }),
        );
        await page.mainFrame().goto(resetUrl);
        await page.unroute(resetUrl);
        await page.evaluate(async (record) => {
          const database = await new Promise<IDBDatabase>((resolve, reject) => {
            const request = indexedDB.open("openclaw-chat-snapshots");
            request.addEventListener("success", () => resolve(request.result));
            request.addEventListener("error", () =>
              reject(request.error ?? new Error("Snapshot open failed")),
            );
          });
          try {
            const transaction = database.transaction("snapshots", "readwrite");
            const complete = new Promise<void>((resolve, reject) => {
              transaction.addEventListener("complete", () => resolve());
              transaction.addEventListener("abort", () =>
                reject(transaction.error ?? new Error("Snapshot write failed")),
              );
            });
            transaction.objectStore("snapshots").put(record);
            await complete;
          } finally {
            database.close();
          }
        }, stale);
        const staleStart = reads.length;
        await page.goto(url);
        await waitForControlUiGatewayReady(page);
        await capture("warm-version12", staleStart, true);
        // A replacement snapshot must also survive an ordinary current-cursor reload.
        if (captureMedia) {
          await page.evaluate(() => {
            const cue = document.createElement("aside");
            cue.textContent = "Reload saved history";
            Object.assign(cue.style, {
              position: "fixed",
              right: "16px",
              top: "16px",
              zIndex: "2147483647",
              background: "#18202b",
              color: "white",
              padding: "8px 12px",
              font: "14px system-ui",
            });
            document.body.append(cue);
          });
          await page.waitForTimeout(700); // Readable cue after the settled capture.
        }
        const warmStart = reads.length;
        await page.reload();
        await waitForControlUiGatewayReady(page);
        await capture("warm-current", warmStart, false);
        if (captureMedia) {
          await page.waitForTimeout(700); // Keep the settled result legible.
        }
        for (const observation of observations) {
          expect(observation.ids, observation.phase).toEqual(expectedIds);
          expect(observation.visible, observation.phase).toEqual(visibleOrder);
          expect(observation.emptyBubbles, observation.phase).toBe(0);
          expect(observation.reads, observation.phase).toHaveLength(1);
          expect(observation.reads[0]?.ok, observation.phase).toBe(true);
          if (observation.phase !== "cold") {
            expect(observation.draft, observation.phase).toBe(draft);
          }
        }
        expect(observations[1]?.reads[0]?.cursor).toBe(false);
        expect(observations[1]?.reads[0]?.kind).toBe("window");
        expect(observations[2]?.reads[0]).toMatchObject({ cursor: true, kind: "delta" });
      },
      async ({ page, context }) => {
        const video = page.video();
        await suite.closeBrowserContext(context);
        if (captureMedia) {
          await video?.saveAs(path.join(suite.artifactDir, "history-reload.webm"));
        }
      },
    );
  });
});
