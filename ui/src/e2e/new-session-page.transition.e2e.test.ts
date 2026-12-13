import { Buffer } from "node:buffer";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { captureControlUiE2eFailureDiagnostics } from "../test-helpers/control-ui-e2e.ts";
import { confirmIme } from "./chat-flow.test-support.ts";
import { controlUiE2eBuiltModuleRequest } from "./control-ui-built-module.test-support.ts";
import { createControlUiE2eContextOptions } from "./control-ui-e2e-suite.test-support.ts";
import {
  createPageOpener,
  button,
  expectValue,
  waitForRequestCount,
  expectAttribute,
} from "./new-session-page.scenario.test-support.ts";
import {
  ONE_PIXEL_PNG_B64,
  LOCAL_GIT_WORKSPACE_RESPONSES,
  controlUiSessionPath,
  createNewSessionPageE2eSuite,
  createdSessionListResult,
  expectDecodedThumbnail,
  installMockGateway,
  pollLocatorText,
  waitForCommittedChatRoute,
} from "./new-session-page.test-support.ts";
import { sessionList } from "./new-session-shard.test-support.ts";
import { waitForMobileSidebarDrawerOpen } from "./session-management.test-support.ts";

const suite = createNewSessionPageE2eSuite();
const rosterMatch = { includeGlobal: true };
const SESSION_KEY = "agent:main:dashboard:0f403cb8-3920-4cf1-8eb7-79f2f00ce488";
const RUN_ID = "transition-proof-run";

type SessionTransitionFrames = {
  invalid: number;
  firstInvalid: {
    activeViewTransition: boolean;
    handoffCover: boolean;
    newSessionVisible: boolean;
    chatVisible: boolean;
  } | null;
  running: boolean;
  chatSurfaceReady: boolean;
};

function createdKey(params: unknown) {
  if (
    !params ||
    typeof params !== "object" ||
    !("key" in params) ||
    typeof params.key !== "string"
  ) {
    throw new Error("Expected a sessions.create key");
  }
  return params.key;
}

async function expectListedKeys(page: Page, keys: string[]) {
  for (const key of keys) {
    await expect
      .poll(() => page.locator(`.sidebar-recent-session[data-session-key="${key}"]`).count())
      .toBe(1);
  }
}

async function expectPlainJson(prompt: Locator, message: string) {
  const text = prompt.locator(".chat-text");
  await text.locator("pre code").waitFor({ state: "visible" });
  await pollLocatorText(text.locator("pre code")).toBe(message);
  // Human JSON stays literal: its only control is the wrap toggle, shown while a row soft-wraps.
  expect(await text.locator("button:not(.code-block-wrap), details").count()).toBe(0);
}

type CreateRecoveryCase = {
  width: number;
  content: "markdown" | "json";
};
async function assertCreateRecovery(page: Page, { width, content }: CreateRecoveryCase) {
  await page.setViewportSize({ width, height: 900 });
  const sessionKey = "agent:main:locked-new-session-draft";
  const submittedSummary = "keep this submitted draft atomic";
  const fileReference = "src/example.ts";
  const referencedSessionKey = "agent:main:referenced-preview";
  const markdownMessage = [
    `**${submittedSummary}**`,
    "",
    "| Item | State |",
    "| --- | --- |",
    "| Lobster | Ready |",
    "",
    `References: ${fileReference} and ${referencedSessionKey}.`,
    "",
    "[Documentation](https://example.com/guide)",
    "",
    `![Inline marker](data:image/png;base64,${ONE_PIXEL_PNG_B64})`,
  ].join("\n");
  const submittedMessage =
    content === "json"
      ? JSON.stringify({ task: submittedSummary, files: [fileReference] }, null, 2)
      : markdownMessage;
  const runId = "submitted-image-run";
  const imageFileName = "apple-touch-icon.png";
  const imageFile = path.join(process.cwd(), "ui/public", imageFileName);
  const imageContent = (await readFile(imageFile)).toString("base64");
  const gateway = await installMockGateway(page, {
    subscriptionInitialHistory: false,
    heldMethods: ["chat.startup"],
    workspaceGit: true,
    methodResponses: {
      ...LOCAL_GIT_WORKSPACE_RESPONSES,
      "sessions.list": sessionList(),
      "sessions.create": { key: sessionKey, runId, runStarted: true, messageSeq: 1 },
      "chat.startup": {
        messages: [],
        sessionId: "submitted-image-session",
        sessionInfo: {
          activeRunIds: [runId],
          hasActiveRun: true,
          key: sessionKey,
          status: "running",
        },
      },
    },
  });
  await page.goto(`${suite.server.baseUrl}new`);
  await page.locator(".new-session-page__message").waitFor();
  await gateway.deferNext("sessions.create");

  const message = page.locator(".new-session-page__message");
  const placeSelect = page.locator(".oc-popover.new-session-page__project-popover");
  const placeSummary = page.locator("#new-session-project-trigger");
  const startup = page.locator(".new-session-page__starting");
  const submittedPrompt = startup.locator(".chat-group.user");
  const announcement = page.locator(
    '.new-session-page:visible > [role="status"][aria-live="polite"], openclaw-pending-session-create:visible .chat-main__conversation > [role="status"][aria-live="polite"]',
  );
  const draftImage = page
    .locator(".chat-attachment-thumb")
    .getByRole("img", { name: imageFileName });

  await message.fill(submittedMessage);
  await page.locator(".agent-chat__photo-input").setInputFiles(imageFile);
  await expectDecodedThumbnail(draftImage);
  await page.locator(".agent-chat__file-input").setInputFiles({
    name: "notes.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("Pending attachment proof"),
  });
  await expect.poll(() => page.locator(".chat-attachment-thumb").count()).toBe(2);
  await placeSummary.click();
  expect(await placeSelect.evaluate((element) => element.matches(":popover-open"))).toBe(true);
  await button(page, "Start session").dblclick();

  const create = await gateway.waitForRequest("sessions.create");
  const submittedPayload = {
    message: submittedMessage,
    attachments: [
      {
        type: "image",
        mimeType: "image/png",
        fileName: imageFileName,
        content: imageContent,
      },
      {
        type: "file",
        mimeType: "text/plain",
        fileName: "notes.txt",
        content: Buffer.from("Pending attachment proof").toString("base64"),
      },
    ],
  };
  expect(create.params).toMatchObject(submittedPayload);
  await page.locator("openclaw-pending-session-create").waitFor();
  expect(new URL(page.url()).pathname).toBe("/new");
  expect(await page.locator("openclaw-chat-pane").count()).toBe(0);
  expect(await gateway.getRequests("chat.startup")).toHaveLength(0);
  await expect.poll(() => submittedPrompt.isVisible()).toBe(true);
  if (content === "json") {
    await expectPlainJson(submittedPrompt, submittedMessage);
  } else {
    const pendingMarkdown = submittedPrompt.locator(".chat-text");
    await pollLocatorText(pendingMarkdown.locator("strong")).toBe(submittedSummary);
    await pendingMarkdown.getByRole("cell", { name: "Ready", exact: true }).waitFor();
    await pollLocatorText(pendingMarkdown).toContain(fileReference);
    await pollLocatorText(pendingMarkdown).toContain(referencedSessionKey);
    expect(
      await pendingMarkdown.getByRole("link", { name: "Documentation" }).getAttribute("href"),
    ).toBe("https://example.com/guide");
    await pendingMarkdown.locator("img.markdown-inline-image").waitFor({ state: "visible" });
    expect(
      await pendingMarkdown
        .locator("button, [role=button], [data-file-path], [data-session-key]")
        .count(),
    ).toBe(0);
  }
  const attachmentCard = submittedPrompt.locator(".chat-assistant-attachment-card--compact");
  await attachmentCard.getByText("notes.txt", { exact: true }).waitFor();
  await expectDecodedThumbnail(submittedPrompt.locator("img.chat-message-image"));
  await pollLocatorText(startup.locator('.chat-working-indicator[role="status"]')).toContain(
    "Starting",
  );
  await pollLocatorText(announcement).toContain("Starting");
  expect(new URL(page.url()).pathname).toBe("/new");
  expect(await message.isVisible()).toBe(false);
  expect(await placeSelect.isVisible()).toBe(false);
  // The visible chat header now owns the titlebar, not a second draft-scroll inset.
  const pendingChat = page.locator("openclaw-pending-session-create");
  const header = width < 900 ? ".agent-chat__header--mobile" : ".chat-pane__header";
  expect(await pendingChat.locator(header).isVisible()).toBe(true);
  const followUpComposer = pendingChat.locator(".agent-chat__composer-combobox textarea");
  expect(await followUpComposer.isEnabled()).toBe(true);
  expect(await followUpComposer.inputValue()).toBe("");
  await followUpComposer.press("Enter");
  await followUpComposer.press("Control+Enter");
  expect(await gateway.getRequests("sessions.create")).toHaveLength(1);
  expect(await gateway.getRequests("chat.send")).toHaveLength(0);
  await submittedPrompt.locator(".chat-message-image-button").click();
  const attachmentViewer = page.locator("openclaw-image-lightbox");
  await expectDecodedThumbnail(attachmentViewer.locator("img.image"));
  expect(await attachmentViewer.locator("img.image").getAttribute("src")).toBe(
    `data:image/png;base64,${imageContent}`,
  );
  await page.keyboard.press("Escape");
  await attachmentViewer.waitFor({ state: "detached" });

  await gateway.rejectDeferred("sessions.create", {
    code: "UNAVAILABLE",
    message: "session creation unavailable",
  });
  await page.getByRole("alert").filter({ hasText: "session creation unavailable" }).waitFor();
  await expect.poll(() => message.isVisible()).toBe(true);
  await expect.poll(() => message.isDisabled()).toBe(false);
  expect(await startup.isVisible()).toBe(false);
  await expect.poll(async () => (await announcement.textContent())?.trim()).toBe("");
  expect(await message.inputValue()).toBe(submittedMessage);
  expect(await placeSummary.isDisabled()).toBe(false);
  await expectDecodedThumbnail(draftImage);

  await button(page, "Start session").click();
  await waitForRequestCount(gateway, 2, "sessions.create");
  const retry = (await gateway.getRequests("sessions.create")).at(-1);
  expect(retry?.params).toMatchObject(submittedPayload);
  await page.waitForURL((url) => url.pathname === controlUiSessionPath(sessionKey), {
    timeout: 30_000,
  });
  await gateway.waitForRequest("chat.startup");
  await waitForCommittedChatRoute(page);
  const acceptedPrompt = page.locator(".chat-group.user");
  await expect.poll(() => acceptedPrompt.count()).toBe(1);
  await pollLocatorText(acceptedPrompt).toContain(submittedSummary);
  if (content === "markdown") {
    const acceptedMarkdown = acceptedPrompt.locator(".chat-text");
    await acceptedMarkdown
      .locator(`a[data-file-path="${fileReference}"]`)
      .waitFor({ state: "visible" });
    await acceptedMarkdown
      .locator(`a[data-session-key="${referencedSessionKey}"]`)
      .waitFor({ state: "visible" });
    await button(acceptedMarkdown, "Open image Inline marker", true).waitFor({ state: "visible" });
  } else {
    await expectPlainJson(acceptedPrompt, submittedMessage);
  }
  await expectDecodedThumbnail(acceptedPrompt.locator("img.chat-message-image"));
  await gateway.resolveDeferred("chat.startup");
  await expect.poll(() => acceptedPrompt.count()).toBe(1);
  await expectDecodedThumbnail(acceptedPrompt.locator("img.chat-message-image"));
  expect(await gateway.getRequests("sessions.create")).toHaveLength(2);
  expect(await gateway.getRequests("chat.send")).toHaveLength(0);
}

suite.define(() => {
  const openPage = createPageOpener(suite);
  it.each([
    { label: "desktop", viewport: { height: 900, width: 1280 } },
    { label: "mobile", viewport: { height: 844, width: 390 } },
  ])("starts a draft in the background on $label", async ({ label, viewport }) => {
    const context = await suite.browser.newContext({
      locale: "en-US",
      serviceWorkers: "block",
      viewport,
    });
    const page = await context.newPage();
    const sessionKey = `agent:main:dashboard:background-${label}`;
    const runId = `run-background-${label}`;
    const gateway = await installMockGateway(page, {
      methodResponses: {
        "sessions.create": {
          key: sessionKey,
          entry: {
            model: "gpt-5.6-sol",
            modelProvider: "openai",
            sessionId: `session-background-${label}`,
            updatedAt: Date.now(),
          },
          runId,
          runStarted: true,
        },
      },
    });
    try {
      await page.goto(`${suite.server.baseUrl}new`);
      await gateway.deferNext("agent.wait");
      await gateway.deferNext("sessions.create");
      const composer = page.locator(".new-session-page__message");
      await composer.fill(`run this separately on ${label}`);
      await composer.press("Control+Enter");

      await expect(gateway.waitForRequest("sessions.create")).resolves.toMatchObject({
        params: { agentId: "main", message: `run this separately on ${label}` },
      });
      await expect.poll(() => new URL(page.url()).pathname).toBe("/new");
      // Admission must never replace the launcher with a fake transcript.
      expect(await page.locator(".new-session-page__starting").count()).toBe(0);
      await expectValue(composer, `run this separately on ${label}`);
      await gateway.resolveDeferred("sessions.create");
      await expectValue(composer, "");
      expect(await page.locator(".new-session-page__starting").count()).toBe(0);
      await expect
        .poll(() => composer.evaluate((element) => element === document.activeElement))
        .toBe(true);
      // Start the next draft without a click; the completed submission cannot take it back.
      await page.keyboard.type("Plan the next task");
      await expectValue(composer, "Plan the next task");
      await page.locator(".app-toast").getByText("Session started", { exact: true }).waitFor();
      if (label === "mobile") {
        expect(
          await page.locator(`.sidebar-recent-session[data-session-key="${sessionKey}"]`).count(),
        ).toBe(0);
        await button(page, "Expand sidebar", true).click();
        await waitForMobileSidebarDrawerOpen(page);
      }
      await expect
        .poll(() =>
          page.locator(`.sidebar-recent-session[data-session-key="${sessionKey}"]`).count(),
        )
        .toBe(1);
      if (label === "mobile") {
        expect(
          await page
            .locator(`.sidebar-recent-session[data-session-key="${sessionKey}"]`)
            .isVisible(),
        ).toBe(true);
        await page
          .locator(".shell-nav-backdrop")
          .click({ position: { x: viewport.width - 10, y: 100 } });
        await expect
          .poll(() => page.locator(".shell").getAttribute("class"))
          .not.toContain("shell--nav-drawer-open");
      }

      await expect(gateway.waitForRequest("agent.wait")).resolves.toMatchObject({
        params: { runId, timeoutMs: 30_000 },
      });
      if (label === "desktop") {
        await gateway.resolveDeferred("agent.wait", {
          endedAt: Date.now(),
          runId,
          status: "ok",
          yielded: true,
          stopReason: "end_turn",
        });
        await gateway.emitGatewayEvent("sessions.changed", { sessionKey, reason: "patch" });
        expect(
          await page.locator(".app-toast").getByRole("link", { name: "Open session" }).count(),
        ).toBe(0);
        await gateway.waitForRequest("sessions.describe", { match: { key: sessionKey } });
        await gateway.deferNext("agent.wait", { runId: "continued-run" });
        await gateway.emitGatewayEvent("sessions.changed", {
          sessionKey,
          agentId: "main",
          phase: "end",
          runId: "continued-run",
        });
        await gateway.waitForRequest("agent.wait", { match: { runId: "continued-run" } });
        await gateway.resolveDeferred("agent.wait", {
          runId: "continued-run",
          status: "ok",
          endedAt: Date.now(),
        });
      } else {
        await gateway.resolveDeferred("agent.wait", { endedAt: Date.now(), runId, status: "ok" });
      }
      const toast = page.locator(".app-toast");
      // A finished run shows only the session name and Open session.
      await toast
        .getByRole("link", { name: "Open session", exact: true })
        .waitFor({ timeout: 10_000 });
      expect(await page.locator(".new-session-page__starting").count()).toBe(0);
      await expectValue(composer, "Plan the next task");
      await toast.getByRole("link", { name: "Open session", exact: true }).click();
      await expect.poll(() => new URL(page.url()).pathname).toBe(controlUiSessionPath(sessionKey));
      await waitForCommittedChatRoute(page);
      await page.locator("openclaw-chat-page").waitFor();
    } finally {
      await context.close();
    }
  });

  it.each(["offline", "after reconnect"])(
    "notifies once when a resumed background run ends %s",
    async (timing) => {
      const page = await openPage(createControlUiE2eContextOptions());
      const sessionKey = "agent:main:dashboard:background-reconnect";
      const runId = "initial-run";
      const successor = "resumed-run";
      const completions: string[] = [];
      await page.exposeFunction(
        "captureNativeNotice",
        (message: { type: string; runId: string }) => {
          if (message.type === "background-session-completed") {
            completions.push(message.runId);
          }
        },
      );
      await page.addInitScript(() => {
        Object.defineProperty(window, "webkit", {
          value: {
            messageHandlers: {
              openclawNotifications: { postMessage: Reflect.get(window, "captureNativeNotice") },
            },
          },
        });
      });
      const gateway = await installMockGateway(page, {
        methodResponses: {
          "sessions.create": {
            key: sessionKey,
            entry: { sessionId: "reconnect-session", updatedAt: Date.now() },
            runId,
            runStarted: true,
          },
          "sessions.describe": { session: { key: sessionKey, lastRunId: runId } },
        },
      });
      await page.goto(`${suite.server.baseUrl}new`);
      await gateway.deferNext("agent.wait", { runId });
      const composer = page.locator(".new-session-page__message");
      await composer.fill("start a background task");
      await composer.press("Control+Enter");
      await gateway.waitForRequest("agent.wait", { match: { runId } });
      await gateway.resolveDeferred("agent.wait", {
        runId,
        status: "ok",
        yielded: true,
        endedAt: Date.now(),
      });
      await gateway.waitForRequest("sessions.describe", { match: { key: sessionKey } });
      const completion = page
        .locator(".app-toast")
        .getByRole("link", { name: "Open session", exact: true });
      const phase = () => page.evaluate(() => window.openclawControlUi?.snapshot().gatewayPhase);
      await gateway.setOnline(false);
      await expect.poll(phase).toBe("reconnecting");
      expect(await completion.count()).toBe(0);
      if (timing === "offline") {
        await gateway.setMethodResponse("sessions.describe", {
          session: { key: sessionKey, lastRunId: successor, endedAt: Date.now() },
        });
      }
      const end = { sessionKey, agentId: "main", phase: "end", runId: successor };
      await gateway.deferNext("agent.wait", { runId: successor });
      await gateway.setOnline(true);
      await expect.poll(phase).toBe("connected");
      if (timing === "after reconnect") {
        await gateway.emitGatewayEvent("sessions.changed", end);
      }
      await gateway.waitForRequest("agent.wait", { match: { runId: successor } });
      expect(await completion.count()).toBe(0);
      expect(completions).toEqual([]);
      await gateway.resolveDeferred("agent.wait", {
        runId: successor,
        status: "ok",
        endedAt: Date.now(),
      });
      await completion.waitFor();
      await gateway.emitGatewayEvent("sessions.changed", end);
      expect(await completion.count()).toBe(1);
      expect(completions).toEqual([successor]);
    },
  );

  it("creates sessions after deliberate Enter and retains them across reconnect", async () => {
    const page = await openPage(createControlUiE2eContextOptions());
    const gateway = await installMockGateway(page);
    await page.goto(`${suite.server.baseUrl}new`);
    const composer = page.locator(".new-session-page__message");
    await composer.fill("verify the default mock");
    const confirmationConsumed = await confirmIme(composer, "");
    expect(confirmationConsumed).toBe(false);
    expect(await gateway.getRequests("sessions.create")).toHaveLength(0);
    expect(await composer.inputValue()).toBe("verify the default mock");
    await composer.dispatchEvent("keyup", { key: "Enter" });
    await composer.press("Enter");
    await expect(gateway.waitForRequest("sessions.create")).resolves.toMatchObject({
      params: { agentId: "main", message: "verify the default mock" },
    });
    const firstKey = createdKey((await gateway.waitForRequest("sessions.create")).params);
    await expect.poll(() => new URL(page.url()).pathname).toBe(controlUiSessionPath(firstKey));
    await page.getByRole("link", { name: "New session" }).first().click();
    await expect.poll(() => new URL(page.url()).pathname).toBe("/new");
    await page.locator(".new-session-page__message").fill("verify another default mock");
    await page.locator(".new-session-page__message").press("Enter");
    await waitForRequestCount(gateway, 2, "sessions.create");
    expect((await gateway.getRequests("sessions.create")).at(-1)).toMatchObject({
      params: { agentId: "main", message: "verify another default mock" },
    });
    const secondKey = createdKey(
      (await gateway.waitForRequest("sessions.create", { after: 1 })).params,
    );
    await expect.poll(() => new URL(page.url()).pathname).toBe(controlUiSessionPath(secondKey));
    await expectListedKeys(page, [firstKey, secondKey]);
    await expect.poll(() => page.locator(".new-session-page__error").count()).toBe(0);
    const listRequestsBeforeReconnect = (await gateway.getRequests("sessions.list", rosterMatch))
      .length;
    await gateway.closeLatest(1006, "mock reconnect");
    await expect.poll(() => gateway.getSocketCount()).toBeGreaterThan(1);
    await expect
      .poll(async () => (await gateway.getRequests("sessions.list", rosterMatch)).length)
      .toBeGreaterThan(listRequestsBeforeReconnect);
    await expectListedKeys(page, [firstKey, secondKey]);
  });

  it("keeps the submitted preview and restores its thinking choice after a rejected edit", async () => {
    const page = await openPage(createControlUiE2eContextOptions());
    const thinkingLevels = ["off", "low", "medium", "high", "xhigh"].map((id) => ({
      id,
      label: id,
    }));
    const entry = {
      sessionId: "created-session",
      modelProvider: "openai",
      model: "gpt-5.6-sol",
      thinkingLevel: "xhigh",
      updatedAt: Date.now(),
    };
    const createdSessionList = createdSessionListResult(SESSION_KEY);
    createdSessionList.sessions = createdSessionList.sessions.map((row) => ({ ...row, ...entry }));
    let releaseChatModule!: () => void;
    let chatModuleRequested = false;
    const chatModuleBlocked = new Promise<void>((resolve) => {
      releaseChatModule = resolve;
    });
    await page.route(
      controlUiE2eBuiltModuleRequest("ui/src/pages/chat/route-entry.ts"),
      async (route) => {
        chatModuleRequested = true;
        await chatModuleBlocked;
        await route.continue();
      },
    );
    const gateway = await installMockGateway(page, {
      subscriptionInitialHistory: false,
      agentModel: "openai/gpt-5.6-sol",
      featureMethods: [
        "agent.wait",
        "chat.metadata",
        "chat.startup",
        "sessions.create",
        "sessions.dispatch",
        "sessions.patch",
      ],
      heldMethods: ["sessions.resolve"],
      models: [
        {
          id: "gpt-5.6-sol",
          name: "GPT-5.6 Sol",
          provider: "openai",
          reasoning: true,
          thinkingDefault: "high",
          thinkingLevels,
        },
      ],
      methodResponses: {
        "agents.list": {
          agents: [{ id: "main", thinkingLevels, thinkingDefault: "high" }],
          defaultId: "main",
          mainKey: "main",
          scope: "agent",
        },
        "sessions.create": {
          key: SESSION_KEY,
          entry,
          messageSeq: 1,
          runId: RUN_ID,
          runStarted: true,
        },
        "sessions.list": { ...createdSessionListResult(SESSION_KEY), count: 0, sessions: [] },
      },
    });
    try {
      await page.goto(`${suite.server.baseUrl}new`);
      const effortPicker = page.locator('[data-chat-thinking-select="true"]');
      await effortPicker.click();
      const thinkingSlider = page.locator('[data-chat-thinking-slider="true"]');
      const xhighIndex = await thinkingSlider.evaluate(
        (element) =>
          element.getAttribute("data-chat-thinking-values")?.split(",").indexOf("xhigh") ?? -1,
      );
      expect(xhighIndex).toBeGreaterThanOrEqual(0);
      await thinkingSlider.fill(String(xhighIndex));
      await expectAttribute(effortPicker, "data-chat-thinking-value", "xhigh");
      await page.keyboard.press("Escape");
      const message = page.locator(".new-session-page__message");
      const start = page.locator(".new-session-page__start-submit");
      await message.fill("keep progress moving");
      await expect.poll(() => start.isEnabled()).toBe(true);
      await gateway.waitForRequest("sessions.list", { match: rosterMatch });
      expect(
        await page.locator(`.sidebar-recent-session[data-session-key="${SESSION_KEY}"]`).count(),
      ).toBe(0);
      const listRequestsBeforeSubmit = (await gateway.getRequests("sessions.list", rosterMatch))
        .length;

      await gateway.deferNext("sessions.create");
      await gateway.deferNext("sessions.list", rosterMatch);
      await start.click();
      const create = await gateway.waitForRequest("sessions.create");
      expect(create.params).toMatchObject({ thinkingLevel: "xhigh" });
      const startup = page.locator(".new-session-page__starting");
      const submittedPrompt = startup.locator(".chat-group.user");
      await expect.poll(() => submittedPrompt.isVisible()).toBe(true);
      await pollLocatorText(submittedPrompt).toContain("keep progress moving");
      await pollLocatorText(startup.locator('.chat-working-indicator[role="status"]')).toContain(
        "Starting",
      );
      await gateway.resolveDeferred("sessions.create", {
        key: SESSION_KEY,
        entry,
        messageSeq: 1,
        runId: RUN_ID,
        runStarted: true,
      });
      await expect.poll(() => chatModuleRequested).toBe(true);

      expect(new URL(page.url()).pathname).toBe("/new");
      expect(await gateway.getRequests("chat.startup")).toHaveLength(0);
      expect(await gateway.getRequests("sessions.resolve")).toHaveLength(0);
      expect(await submittedPrompt.isVisible()).toBe(true);
      expect(await submittedPrompt.count()).toBe(1);

      // Keep either the submitted preview or Chat visible in every handoff frame.
      await page.evaluate(() => {
        const frames: SessionTransitionFrames = {
          invalid: 0,
          firstInvalid: null,
          running: true,
          chatSurfaceReady: false,
        };
        Reflect.set(globalThis, "__openclawSessionTransitionFrames", frames);
        const sample = () => {
          if (!frames.running) {
            return;
          }
          const outlet = document.querySelector("openclaw-router-outlet");
          const handoffCover = outlet?.classList.contains("session-route-handoff") === true;
          const newSessionVisible = Boolean(
            document.querySelector(".new-session-page__starting")?.getClientRects().length,
          );
          const composer = document.querySelector(".agent-chat__composer-combobox");
          const chatVisible = Boolean(composer?.getClientRects().length);
          if (
            document.activeViewTransition ||
            handoffCover ||
            (!newSessionVisible && !chatVisible)
          ) {
            frames.invalid += 1;
            frames.firstInvalid ??= {
              activeViewTransition: Boolean(document.activeViewTransition),
              handoffCover,
              newSessionVisible,
              chatVisible,
            };
          }
          frames.chatSurfaceReady ||= chatVisible;
          requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      });

      await gateway.deferNext("chat.startup");
      releaseChatModule();
      await gateway.waitForRequest("chat.startup");
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              (
                Reflect.get(
                  globalThis,
                  "__openclawSessionTransitionFrames",
                ) as SessionTransitionFrames
              ).chatSurfaceReady,
          ),
        )
        .toBe(true);
      await page.locator(".agent-chat__composer-combobox").waitFor();
      await expect
        .poll(() => page.getByText("keep progress moving", { exact: true }).count())
        .toBe(1);
      const chatEffortPicker = page
        .locator(".agent-chat__input")
        .locator('[data-chat-thinking-select="true"]');
      await expectAttribute(chatEffortPicker, "data-chat-thinking-value", "xhigh");
      await waitForCommittedChatRoute(page);
      expect(new URL(page.url()).pathname).toBe(controlUiSessionPath(SESSION_KEY));
      await waitForRequestCount(
        gateway,
        listRequestsBeforeSubmit + 1,
        "sessions.list",
        rosterMatch,
      );
      expect(await gateway.getRequests("sessions.resolve")).toHaveLength(0);
      const invalidFrames = await page.evaluate(() => {
        const frames = Reflect.get(
          globalThis,
          "__openclawSessionTransitionFrames",
        ) as SessionTransitionFrames;
        frames.running = false;
        return { invalid: frames.invalid, firstInvalid: frames.firstInvalid };
      });
      expect(invalidFrames.invalid, JSON.stringify(invalidFrames.firstInvalid)).toBe(0);
      await gateway.resolveDeferred("sessions.list", createdSessionList);
      await gateway.resolveDeferred("chat.startup");
      await waitForCommittedChatRoute(page);
      await page.locator("openclaw-chat-page").waitFor();
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              document.activeElement?.matches(".agent-chat__composer-combobox textarea") === true,
          ),
        )
        .toBe(true);
      await expect
        .poll(() => page.getByText("keep progress moving", { exact: true }).count())
        .toBe(1);
      await expectAttribute(chatEffortPicker, "data-chat-thinking-value", "xhigh");

      await gateway.deferNext("sessions.patch");
      await chatEffortPicker.click();
      const chatThinkingSlider = page.locator('[data-chat-thinking-slider="true"]');
      const lowIndex = await chatThinkingSlider.evaluate(
        (element) =>
          element.getAttribute("data-chat-thinking-values")?.split(",").indexOf("low") ?? -1,
      );
      expect(lowIndex).toBeGreaterThanOrEqual(0);
      await chatThinkingSlider.fill(String(lowIndex));
      const thinkingPatch = await gateway.waitForRequest("sessions.patch");
      expect(thinkingPatch.params).toMatchObject({ key: SESSION_KEY, thinkingLevel: "low" });
      await expectAttribute(chatEffortPicker, "data-chat-thinking-value", "low");
      await expectValue(chatThinkingSlider, String(lowIndex));

      await gateway.rejectDeferred("sessions.patch", {
        code: "INVALID_REQUEST",
        message: "Synthetic thinking update rejected",
      });
      await expectAttribute(chatEffortPicker, "data-chat-thinking-value", "xhigh");
      await expectValue(chatThinkingSlider, String(xhighIndex));
    } catch (error) {
      await captureControlUiE2eFailureDiagnostics(page, {
        error: error instanceof Error ? error : new Error(String(error)),
        label: "new-session-selected-effort-transition",
      });
      throw error;
    } finally {
      releaseChatModule();
      await page
        .evaluate(() => {
          const frames = Reflect.get(globalThis, "__openclawSessionTransitionFrames") as
            | SessionTransitionFrames
            | undefined;
          if (frames) {
            frames.running = false;
          }
        })
        .catch(() => undefined);
    }
  });
  it.each([
    { width: 1280, content: "markdown" },
    { width: 390, content: "json" },
  ] satisfies CreateRecoveryCase[])(
    "shows the submitted prompt before creation responds and restores it after failure ($width, $content)",
    async (scenario) => {
      await suite.withPage(
        {
          locale: "en-US",
          serviceWorkers: "block",
          viewport: { height: 900, width: 1280 },
        },
        ({ page }) => assertCreateRecovery(page, scenario),
      );
    },
  );
});
