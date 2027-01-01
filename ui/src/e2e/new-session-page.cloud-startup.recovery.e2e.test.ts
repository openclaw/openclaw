import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import type { SessionPlacementRecovery } from "../lib/sessions/session-placement-recovery.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { pauseVirtualClock } from "../test-helpers/control-ui-e2e.ts";
import { openChatModelPicker } from "../test-helpers/select-picker-e2e.ts";
import {
  createStandardCloudProfile,
  createActiveSessionPlacement,
} from "../test-helpers/session-placement.ts";
import { createControlUiE2eContextOptions } from "./control-ui-e2e-suite.test-support.ts";
import { createPageOpener } from "./new-session-page.scenario.test-support.ts";
import {
  captureUiProofEnabled,
  controlUiSessionPath,
  controlUiSessionUrl,
  createCloudAgentsListResponse,
  createNewSessionPageE2eSuite,
  createdSessionListResult,
  expectPastedPngImage,
  installMockGateway,
  ONE_PIXEL_PNG_B64,
  pastePng,
  openEnvironmentPicker,
  pollCount,
  pollEnabled,
  pollDisabled,
  pollLocatorText,
  pollValue,
  pollAttribute,
  replaceGatewayClient,
  waitForCommittedChatRoute,
  waitForGatewayRecoveryScope,
} from "./new-session-page.test-support.ts";
import {
  personalModelScenario,
  environmentProfiles,
  unavailableError,
  expectRequest,
  sessionList,
} from "./new-session-shard.test-support.ts";
import {
  cloudWorkspaceResponses,
  disableComposerStorage,
  expectNoRequests,
  openCloudDraft,
  saveRecovery,
} from "./new-session-startup-family.test-support.ts";

const suite = createNewSessionPageE2eSuite();

function activePlacement(id: string, remoteWorkspaceDir: string) {
  return createActiveSessionPlacement({
    updatedAtMs: 2,
    stateChangedAtMs: 2,
    environmentId: `worker-${id}`,
    workspaceBaseManifestRef: `manifest-${id}`,
    remoteWorkspaceDir,
  });
}

function readRecovery(page: Page) {
  return page.evaluate(() => {
    const row = [...Object.entries(localStorage), ...Object.entries(sessionStorage)].find(([key]) =>
      key.startsWith("openclaw.new-session.session-placement-recovery.v1:"),
    );
    return row ? (JSON.parse(row[1]) as SessionPlacementRecovery) : null;
  });
}

suite.define(() => {
  const openPage = createPageOpener(suite);
  it("shows the worker diagnostic when recovering a failed cloud first turn", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const sessionKey = "agent:cloud:failed-first-turn";
      const messageId = "failed-first-turn";
      const message = "Review the worker startup logs";
      const diagnostic = "Provider could not allocate the requested environment";
      const sessions = createdSessionListResult(sessionKey);
      const session = {
        ...sessions.sessions[0],
        sessionId: "session-failed-first-turn",
        placement: {
          ...activePlacement("failed-first-turn", "/workspace/cloud-proof"),
          state: "failed",
          recoveryError: diagnostic,
        },
      };
      const gateway = await installMockGateway(page, {
        defaultAgentId: "cloud",
        workspaceGit: true,
        methodResponses: {
          "agents.list": createCloudAgentsListResponse(),
          "sessions.list": { ...sessions, sessions: [session] },
          "sessions.describe": { session },
          "sessions.reclaim": { ok: true },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      await waitForGatewayRecoveryScope(page);
      const { recovery } = await saveRecovery(page, {
        sessionKey,
        messageId,
        message,
        agentId: "cloud",
        target: { kind: "profile", profileId: "aws" },
        phase: "dispatching",
      });
      await page.reload();
      await waitForCommittedChatRoute(page);
      const initialTurn = page.locator(".chat-group.user", { hasText: message });
      const retry = initialTurn.getByRole("button", { name: "Retry queued message" });
      await retry.waitFor({ state: "visible" });
      await pollLocatorText(initialTurn.locator(".chat-send-status")).toContain("Not sent");
      const alert = page.getByRole("alert").filter({ hasText: "Session setup needs attention" });
      await alert.waitFor({ state: "visible" });
      await alert.locator("summary").click();
      const details = alert.locator(".lazy-view-error__detail");
      await details.waitFor({ state: "visible" });
      const composer = page.locator(".agent-chat__composer-combobox textarea");
      await pollDisabled(composer).toBe(false);
      await composer.fill("Follow-up retained while worker recovery needs attention");
      await expectRequest(gateway, "sessions.reclaim", { key: sessionKey, agentId: "cloud" });
      if (captureUiProofEnabled) {
        const frame = await takeControlUiScreenshotFrame(
          page,
          page.locator("openclaw-chat-page"),
          [initialTurn, details, composer],
          { animations: "disabled", viewport: { width: 1280, height: 900 } },
        );
        await writeFile(path.join(suite.artifactDir, "failed-first-turn-recovery.png"), frame.png);
      }
      await pollLocatorText(details).toContain(diagnostic);
      expect(await readRecovery(page)).toMatchObject({
        ...recovery,
        phase: "paused",
        reason: "not-sent",
        error: diagnostic,
      });
      expect(await initialTurn.count()).toBe(1);
      expect(await composer.inputValue()).toBe(
        "Follow-up retained while worker recovery needs attention",
      );
      expect(await gateway.getRequests("sessions.reclaim")).toHaveLength(1);
      await expectNoRequests(
        gateway,
        "sessions.create",
        "sessions.dispatch",
        "chat.send",
        "sessions.delete",
      );
    });
  });

  it("retries a saved unsent cloud turn on its already-active worker", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const sessionKey = "agent:cloud:late-active-retry";
      const sessionId = "session-late-active-retry";
      const messageId = "late-active-first-turn";
      const message = "Continue the saved cloud task";
      const diagnostic =
        "Device setup was still in progress at the last check. Your message hasn’t been sent. Retry checks setup first.";
      const placement = activePlacement("late-active-retry", "/workspace/cloud-proof");
      const sessions = createdSessionListResult(sessionKey);
      const session = { ...sessions.sessions[0], sessionId, placement };
      const gateway = await installMockGateway(page, {
        defaultAgentId: "cloud",
        workspaceGit: true,
        methodResponses: {
          "agents.list": createCloudAgentsListResponse(),
          "sessions.list": { ...sessions, sessions: [session] },
          "sessions.describe": { session },
          "sessions.dispatch": {
            __mockError: {
              code: "INVALID_REQUEST",
              message: "session cannot dispatch from placement active",
            },
          },
          "chat.send": { runId: messageId, status: "started" },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      const composer = page.locator(".agent-chat__composer-combobox textarea");
      await pollDisabled(composer).toBe(false);
      await waitForGatewayRecoveryScope(page);
      const { storageKey } = await saveRecovery(page, {
        sessionKey,
        messageId,
        message,
        agentId: "cloud",
        target: { kind: "profile", profileId: "aws" },
        phase: "paused",
        reason: "not-sent",
        error: diagnostic,
      });
      await page.reload();
      await waitForCommittedChatRoute(page);
      const initialTurn = page.locator(".chat-group.user", { hasText: message });
      const retry = initialTurn.getByRole("button", { name: "Retry queued message" });
      await retry.waitFor({ state: "visible" });
      await pollLocatorText(initialTurn.locator(".chat-send-status")).toContain("Not sent");
      const alert = page.getByRole("alert").filter({ hasText: diagnostic });
      await alert.waitFor({ state: "visible" });
      await pollLocatorText(alert).toContain("Session setup needs attention");
      expect(await alert.textContent()).not.toContain("Couldn’t start this session");
      expect(await composer.isDisabled()).toBe(false);
      await composer.fill("Follow-up waiting for startup recovery");
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);

      await retry.click();
      await expectRequest(gateway, "chat.send", {
        sessionKey,
        sessionId,
        expectedLeafEntryId: null,
        agentId: "cloud",
        message,
        idempotencyKey: messageId,
      });
      await expect
        .poll(() =>
          page.evaluate(
            (key) => localStorage.getItem(key) ?? sessionStorage.getItem(key),
            storageKey,
          ),
        )
        .toBeNull();
      await pollCount(alert).toBe(0);
      await pollCount(retry).toBe(0);
      await pollDisabled(composer).toBe(false);
      expect(await composer.inputValue()).toBe("Follow-up waiting for startup recovery");
      await composer.fill("Follow-up after recovery");
      expect(await composer.inputValue()).toBe("Follow-up after recovery");
      expect(await initialTurn.count()).toBe(1);
      expect(await gateway.getRequests("chat.send")).toHaveLength(1);
      await expectNoRequests(gateway, "sessions.create", "sessions.dispatch", "sessions.reclaim");
    });
  });

  it("retries an ambiguous cloud create with the same account, session key and machine class", async () => {
    const page = await openPage(createControlUiE2eContextOptions());
    const draft = page.locator(".new-session-page__message");
    const start = page.getByRole("button", { name: "Start session" });
    const where = page.locator("#new-session-where-trigger");
    const message = "recover the cloud create";
    const account = {
      authProfileId: "personal:person-a:openai:one",
      provider: "openai",
      label: "Test Person · Personal account",
      authType: "api_key",
      selected: false,
    };
    const model = {
      id: "gpt-5.6-luna",
      provider: "openai",
      name: "Luna",
      reasoning: true,
      effectiveFastMode: true,
    };
    const personal = personalModelScenario(model, account, { commands: [] });
    const agents = createCloudAgentsListResponse();
    const gateway = await installMockGateway(page, {
      deferredMethods: ["sessions.create"],
      ...personal,
      workspaceGit: true,
      methodResponses: {
        ...personal.methodResponses,
        "agents.list": {
          ...agents,
          agents: [
            {
              ...agents.agents[0],
              model: { primary: "openai/gpt-5.6-luna" },
            },
          ],
        },
        "environments.list": {
          environments: [],
          profiles: [createStandardCloudProfile()],
        },
        "worktrees.branches": cloudWorkspaceResponses()["worktrees.branches"],
        "chat.send": { runId: "run-create-recovery", status: "started" },
      },
    });
    await page.goto(`${suite.server.baseUrl}new`);
    await gateway.waitForRequest("environments.list");
    await openEnvironmentPicker(page);
    await page.locator('[data-value="cloud:aws"]').click();
    await page.locator('[data-value="machine:fast"]').click();
    await pollAttribute(where, "data-machine-class").toBe("fast");
    await draft.fill(message);
    await pastePng(draft);
    await expectPastedPngImage(page.getByRole("img", { name: "pixel.png" }));
    await openChatModelPicker(page);
    const picker = page.locator("[data-chat-account-selection]");
    await picker.locator(".chat-controls__account-trigger").click();
    await picker.locator(`[data-chat-account-option="account:${account.authProfileId}"]`).click();
    await pollAttribute(start, "aria-disabled").toBe("false");
    await page.keyboard.press("Escape");
    await page.locator('[data-chat-thinking-select="true"]').click();
    const fastMode = page.locator('[data-chat-speed-option="on"]');
    await pollAttribute(fastMode, "aria-checked").toBe("true");
    await page.locator('[data-chat-speed-option="off"]').click();
    await pollAttribute(fastMode, "aria-checked").toBe("false");
    await page.keyboard.press("Escape");
    await start.click();
    const firstCreate = await gateway.waitForRequest("sessions.create");
    expect(firstCreate.params).toMatchObject({
      fastMode: false,
      model: `openai/gpt-5.6-luna@${account.authProfileId}`,
    });
    const firstKey = (firstCreate.params as { key?: string }).key;
    if (!firstKey) {
      throw new Error("expected the first recovery create to include a session key");
    }
    expect(firstKey).toMatch(/^agent:cloud:dashboard:/);

    await gateway.setMethodResponse("environments.list", environmentProfiles("aws"));
    await page.reload();
    await gateway.waitForRequest("environments.list");
    await pollValue(draft).toBe(message);
    await pollLocatorText(
      page.locator("#new-session-where-trigger .new-session-page__trigger-label"),
    ).toBe("aws");
    expect(await where.getAttribute("data-machine-class")).toBe("fast");
    await gateway.waitForRequest("models.list");

    await pollAttribute(start, "aria-disabled").toBe("false");
    await start.click();
    const retryCreate = await gateway.waitForRequest("sessions.create");
    expect(retryCreate.params).toMatchObject({
      key: firstKey,
      message: "",
      worktree: true,
      fastMode: false,
      model: `openai/gpt-5.6-luna@${account.authProfileId}`,
    });
    expect(await gateway.getRequests("sessions.dispatch")).toHaveLength(0);
    await gateway.deferNext("sessions.dispatch");
    await gateway.resolveDeferred("sessions.create", {
      key: firstKey,
      sessionId: `session:${firstKey}`,
    });

    await expectRequest(gateway, "sessions.dispatch", {
      key: firstKey,
      agentId: "cloud",
      profileId: "aws",
      machineClass: "fast",
    });
    expect(await gateway.getRequests("chat.send")).toHaveLength(0);
    await gateway.resolveDeferred("sessions.dispatch");
    await expectRequest(gateway, "chat.send", {
      sessionKey: firstKey,
      sessionId: `session:${firstKey}`,
      expectedLeafEntryId: null,
      agentId: "cloud",
      message,
      attachments: [{ fileName: "pixel.png", content: ONE_PIXEL_PNG_B64 }],
    });
    expect(await gateway.getRequests("sessions.create")).toHaveLength(1);
    expect(await gateway.getRequests("sessions.dispatch")).toHaveLength(1);
    expect(await gateway.getRequests("chat.send")).toHaveLength(1);
    expect(await gateway.getRequests("users.selectModelAccount")).toHaveLength(0);
    await page.waitForURL((url) => url.pathname === controlUiSessionPath(firstKey), {
      timeout: 30_000,
    });
  });

  it.each([
    { name: "successful replacement", cleanupError: undefined, replacement: true },
    { name: "failed replacement", cleanupError: "cleanup unavailable", replacement: true },
    { name: "failed original", cleanupError: "cleanup unavailable", replacement: false },
  ])(
    "preserves the current cloud task after $name late cleanup",
    async ({ cleanupError, replacement }) => {
      const viewport = { height: 900, width: 1_280 };
      const page = await openPage({
        locale: "en-US",
        serviceWorkers: "block",
        ...(replacement ? { viewport } : {}),
      });
      const message = "restart this interrupted cloud task";
      const gateway = await installMockGateway(page, {
        deferredMethods: replacement ? ["sessions.create"] : ["sessions.create", "sessions.delete"],
        workspaceGit: true,
        methodResponses: {
          ...cloudWorkspaceResponses(),
          "sessions.patch": { ok: true },
          ...(replacement
            ? {
                "sessions.delete": { deleted: true },
                "chat.send": { runId: "run-replacement-create", status: "started" },
              }
            : {}),
        },
      });
      await openCloudDraft(
        page,
        suite.server.baseUrl,
        gateway,
        ".oc-popover.new-session-page__where-popover",
      );
      const composer = page.locator(".new-session-page__message");
      await composer.fill(message);
      const start = page.getByRole("button", { name: "Start session" });
      await start.click();
      const firstCreate = await gateway.waitForRequest("sessions.create");
      const abandonedKey = String((firstCreate.params as { key?: string }).key);
      const staged = replacement ? null : await readRecovery(page);

      await page.evaluate(() => {
        history.pushState(null, "", "new?agent=cloud");
        dispatchEvent(new PopStateEvent("popstate"));
      });
      if (!replacement) {
        await gateway.resolveDeferred("sessions.create", {
          key: abandonedKey,
          sessionId: "session-late-cloud-create",
        });
        const archive = await gateway.waitForRequest("sessions.patch");
        expect(archive.params).toMatchObject({
          key: abandonedKey,
          agentId: "cloud",
          archived: true,
          expectedSessionId: "session-late-cloud-create",
        });
        await gateway.waitForRequest("sessions.delete");
        await gateway.rejectDeferred("sessions.delete", unavailableError("cleanup unavailable"));
        await expect
          .poll(async () =>
            (await gateway.getRequests("sessions.patch")).some(
              (request) => (request.params as { archived?: unknown }).archived === false,
            ),
          )
          .toBe(true);

        await pollLocatorText(
          page.locator(".new-session-page__error").filter({ hasText: "cleanup unavailable" }),
        ).toContain("cleanup unavailable");
        if (!staged) {
          throw new Error("Expected the original recovery identity");
        }
        expect(await readRecovery(page)).toMatchObject({
          sessionKey: abandonedKey,
          messageId: staged.messageId,
          message,
          target: staged.target,
          agentId: staged.agentId,
        });
        const connects = (await gateway.getRequests("connect")).length;
        await gateway.closeLatest(1006, "test reconnect");
        await gateway.waitForRequest("connect", { after: connects });
        await page.goto(new URL(controlUiSessionPath(abandonedKey), suite.server.baseUrl).href);
        await page.getByText("Not sent", { exact: true }).waitFor({ timeout: 30_000 });
        await expect
          .poll(async () => ({
            phase: (await readRecovery(page))?.phase,
            dispatches: (await gateway.getRequests("sessions.dispatch")).length,
            sends: (await gateway.getRequests("chat.send")).length,
          }))
          .toEqual({ phase: "paused", dispatches: 0, sends: 0 });
        return;
      }
      const interrupted = page.getByRole("alert").filter({ hasText: "interrupted" });
      await interrupted.waitFor();
      await pollDisabled(composer).toBe(true);
      await pollDisabled(start).toBe(true);
      const reset = interrupted.getByRole("button", { name: "Reset", exact: true });
      expect(await reset.count()).toBe(1);
      await reset.click();

      await pollCount(interrupted).toBe(0);
      await pollEnabled(composer).toBe(true);
      await pollValue(composer).toBe(message);
      await pollEnabled(start).toBe(true);
      expect(await readRecovery(page)).toBeNull();

      const previousCreateCount = (await gateway.getRequests("sessions.create")).length;
      await gateway.deferNext("sessions.create");
      await start.click();
      const nextCreate = await gateway.waitForRequest("sessions.create", {
        after: previousCreateCount,
      });
      const nextKey = String((nextCreate.params as { key?: string }).key);
      expect(nextKey).not.toBe(abandonedKey);
      const nextRecovery = await readRecovery(page);
      expect(nextRecovery).toMatchObject({
        sessionKey: nextKey,
        message,
        phase: "creating",
        target: { kind: "profile", profileId: "aws" },
      });

      await gateway.deferNext("sessions.delete");
      await gateway.resolveDeferred("sessions.create", {
        key: abandonedKey,
        sessionId: "session-abandoned-create",
      });
      const deleted = await gateway.waitForRequest("sessions.delete");
      expect(deleted.params).toMatchObject({
        key: abandonedKey,
        archivedOnly: true,
        expectedSessionId: "session-abandoned-create",
      });
      if (cleanupError) {
        await gateway.rejectDeferred("sessions.delete", {
          code: "UNAVAILABLE",
          message: cleanupError,
        });
        await page
          .getByRole("alert")
          .filter({ hasText: cleanupError })
          .waitFor({ state: "visible" });
      } else {
        await gateway.resolveDeferred("sessions.delete", { deleted: true });
      }
      const pendingPrompt = page.locator(".new-session-page__starting .chat-group.user");
      await pendingPrompt.waitFor({ state: "visible" });
      await pollLocatorText(pendingPrompt).toContain(message);
      await pollLocatorText(
        page.locator(".new-session-page__starting .chat-working-indicator"),
      ).toContain("Starting");
      expect(await composer.count()).toBe(0);
      await expect
        .poll(() => readRecovery(page))
        .toMatchObject({
          sessionKey: nextKey,
          messageId: nextRecovery?.messageId,
          message,
          phase: "creating",
        });

      await gateway.resolveDeferred("sessions.create", {
        key: nextKey,
        sessionId: `session:${nextKey}`,
      });
      await expectRequest(gateway, "sessions.dispatch", {
        key: nextKey,
        agentId: "cloud",
        profileId: "aws",
      });
      await expectRequest(gateway, "chat.send", {
        sessionKey: nextKey,
        sessionId: `session:${nextKey}`,
        expectedLeafEntryId: null,
        agentId: "cloud",
        message,
      });
      await page.waitForURL((url) => url.pathname === controlUiSessionPath(nextKey), {
        timeout: 30_000,
      });
    },
  );

  it("resends a pending cloud turn with the same key when composer storage is unavailable", async () => {
    const page = await openPage(createControlUiE2eContextOptions());
    await page.clock.install();
    const sessionKey = "agent:cloud:storage-recovery";
    const message = "keep this cloud recovery task";
    const gateway = await installMockGateway(page, {
      deferredMethods: ["chat.send"],
      workspaceGit: true,
      methodResponses: {
        ...cloudWorkspaceResponses(),
        "sessions.create": { key: sessionKey, sessionId: "session-storage-recovery" },
        "sessions.dispatch": {
          ok: true,
          key: sessionKey,
          sessionId: "session-storage-recovery",
          placement: activePlacement("storage-recovery", "/workspace"),
        },
        "sessions.list": sessionList({
          key: sessionKey,
          sessionId: "session-storage-recovery",
          kind: "direct",
          updatedAt: Date.now(),
        }),
        "chat.history": {
          messages: [],
          sessionId: "session-storage-recovery",
          sessionInfo: { hasActiveRun: false, key: sessionKey, status: "done" },
        },
      },
    });
    await openCloudDraft(
      page,
      suite.server.baseUrl,
      gateway,
      ".oc-popover.new-session-page__where-popover",
    );
    await disableComposerStorage(page);
    await page.locator(".new-session-page__message").fill(message);
    await pastePng(page.locator(".new-session-page__message"));
    await page.getByRole("button", { name: "Start session" }).click();
    const firstSend = await gateway.waitForRequest("chat.send");
    expect(firstSend.params).toMatchObject({
      sessionKey,
      sessionId: "session-storage-recovery",
      expectedLeafEntryId: null,
    });
    await waitForCommittedChatRoute(page);
    const retainedTurn = page.locator(".chat-group.user", { hasText: message });
    await retainedTurn.waitFor({ state: "visible" });
    await gateway.deferNext("chat.send");
    await pauseVirtualClock(page);
    await gateway.rejectDeferred("chat.send", unavailableError("send outcome unknown"));
    await page.clock.runFor(400);

    await pollLocatorText(retainedTurn.locator(".chat-send-status")).toContain("Restoring…");
    await pollCount(retainedTurn.locator("time, .chat-send-status button")).toBe(0);
    expect(new URL(page.url()).pathname).toBe(controlUiSessionPath(sessionKey));
    expect(await readRecovery(page)).toMatchObject({
      phase: "sending",
      sessionId: "session-storage-recovery",
      messageId: (firstSend.params as { idempotencyKey: string }).idempotencyKey,
      sessionKey,
      message,
      attachments: [{ fileName: "pixel.png", content: ONE_PIXEL_PNG_B64 }],
      target: { kind: "profile", profileId: "aws" },
    });
    expect(await gateway.getRequests("chat.send")).toHaveLength(1);
    await replaceGatewayClient(page);
    await page.clock.resume();
    const replay = await gateway.waitForRequest("chat.send", { after: 1 });
    expect(replay.params).toEqual(firstSend.params);
    await pollCount(retainedTurn.locator(".chat-send-status")).toBe(0);
    await pollCount(retainedTurn.locator("time")).toBe(1);
    await expectPastedPngImage(retainedTurn.locator("img.chat-message-image"));
    const followUp = page.locator(".agent-chat__composer-combobox textarea");
    await pollDisabled(followUp).toBe(false);
    await followUp.fill("Unsent follow-up while delivery is pending");
    expect(await gateway.getRequests("chat.send")).toHaveLength(2);
    await gateway.resolveDeferred("chat.send", {
      runId: (firstSend.params as { idempotencyKey: string }).idempotencyKey,
      status: "ok",
    });
    await expect.poll(() => readRecovery(page)).toBeNull();
    await pollCount(retainedTurn.locator(".chat-send-status")).toBe(0);
    expect(await gateway.getRequests("sessions.create")).toHaveLength(1);
    expect(await gateway.getRequests("chat.send")).toHaveLength(2);
    expect(await gateway.getRequests("sessions.dispatch")).toHaveLength(1);
    expect(await gateway.getRequests("sessions.reclaim")).toHaveLength(0);
  });
});
