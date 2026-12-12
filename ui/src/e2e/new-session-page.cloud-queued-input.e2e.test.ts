import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { takeControlUiViewportScreenshot } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { requireRecord, requireString } from "./chat-flow.test-support.ts";
import { createPageOpener } from "./new-session-page.scenario.test-support.ts";
import {
  createCloudAgentsListResponse,
  createNewSessionPageE2eSuite,
  createdSessionListResult,
  installMockGateway,
  LOCAL_GIT_WORKSPACE_RESPONSES,
  pollLocatorText,
  waitForCommittedChatRoute,
} from "./new-session-page.test-support.ts";

const suite = createNewSessionPageE2eSuite();
const openPage = createPageOpener(suite);

suite.define(() => {
  it.each(["active", "aborted", "failed"] as const)(
    "submits the first prompt during held dispatch and retains its %s outcome",
    async (outcome) => {
      const page = await openPage({
        locale: "en-US",
        serviceWorkers: "block",
        viewport: { width: 1280, height: 900 },
      });
      const sessionKey = "agent:cloud:instant-start";
      const sessionId = "synthetic-cloud-session";
      const message = "Review the synthetic workspace while the cloud device starts.";
      const list = createdSessionListResult(sessionKey);
      const session = {
        ...list.sessions[0],
        sessionId,
        placement: {
          state: "provisioning",
          environmentId: "synthetic-worker",
          generation: 1,
          startStatus: { mode: "snapshot" },
        },
      };
      const gateway = await installMockGateway(page, {
        defaultAgentId: "cloud",
        workspaceGit: true,
        featureMethods: [
          "sessions.create",
          "sessions.dispatch",
          "chat.startup",
          "chat.send",
          "chat.abort",
        ],
        deferredMethods: ["sessions.dispatch", "chat.send"],
        methodResponses: {
          "agents.list": createCloudAgentsListResponse(),
          "environments.list": {
            environments: [],
            profiles: [{ id: "aws", providerId: "crabbox" }],
          },
          "worktrees.branches": LOCAL_GIT_WORKSPACE_RESPONSES["worktrees.branches"],
          "sessions.create": { key: sessionKey, sessionId },
          "sessions.describe": { session },
          "sessions.list": { ...list, sessions: [session] },
        },
      });
      await page.goto(`${suite.server.baseUrl}new`);
      await gateway.waitForRequest("environments.list");
      await page.locator("#new-session-where-trigger").click();
      await page
        .locator(".oc-popover.new-session-page__where-popover")
        .getByRole("button", { name: "aws", exact: true })
        .click();
      await page.locator(".new-session-page__message").fill(message);
      const submittedAt = performance.now();
      await page.getByRole("button", { name: "Start session", exact: true }).click();
      await gateway.waitForRequest("sessions.dispatch");
      await waitForCommittedChatRoute(page);
      const working = page.locator('.chat-thread .chat-working-indicator[role="status"]');
      await working.waitFor();
      const artifacts =
        process.env.OPENCLAW_CAPTURE_UI_PROOF === "1"
          ? createControlUiE2eArtifactDir(`cloud-queued-input-${outcome}`)
          : undefined;
      const capture = async (name: string) => {
        if (!artifacts) {
          return;
        }
        await writeFile(
          path.join(artifacts, `${name}.png`),
          await takeControlUiViewportScreenshot(page, page.locator(".shell"), [working]),
        );
      };
      await capture("startup");
      const initial = await gateway.waitForRequest("chat.send");
      console.info(
        `[cloud-startup] first chat.send during held dispatch: ${Math.round(performance.now() - submittedAt)} ms`,
      );
      const runId = requireString(requireRecord(initial.params).idempotencyKey, "first run");
      expect(initial.params).toMatchObject({
        sessionKey,
        sessionId,
        message,
        expectedLeafEntryId: null,
      });
      await pollLocatorText(page.locator(".chat-group.user")).toContain(message);
      expect(await page.locator(".agent-chat__composer-combobox textarea").isDisabled()).toBe(
        false,
      );
      await gateway.resolveDeferred("chat.send", {
        runId,
        status: "started",
      });
      await page.getByRole("button", { name: "Stop", exact: true }).waitFor();
      await capture("accepted");
      if (outcome === "aborted") {
        await page.getByRole("button", { name: "Stop", exact: true }).click();
        const abort = await gateway.waitForRequest("chat.abort");
        expect(abort.params).toMatchObject({ sessionKey, runId, userInitiated: true });
        await pollLocatorText(page.locator(".agent-chat__run-status-announcement")).toContain(
          "Interrupted",
        );
      } else if (outcome === "failed") {
        const errorMessage =
          "Cloud device enrollment failed. Stop the cloud device, then retry your message.";
        await gateway.rejectDeferred("sessions.dispatch", {
          code: "UNAVAILABLE",
          message: errorMessage,
        });
        await gateway.emitGatewayEvent("chat", {
          sessionKey,
          runId,
          seq: 1,
          state: "error",
          errorMessage,
        });
        await pollLocatorText(page.getByRole("alert").filter({ hasText: errorMessage })).toContain(
          errorMessage,
        );
        await pollLocatorText(page.locator(".chat-group.user")).toContain(message);
        await page.getByRole("button", { name: "Stop", exact: true }).waitFor({ state: "hidden" });
        expect(await gateway.getRequests("chat.send")).toHaveLength(1);
        const failedSession = {
          ...session,
          status: "failed",
          hasActiveRun: false,
          placement: {
            state: "failed",
            environmentId: "synthetic-worker",
            generation: 1,
            recoveryError: errorMessage,
          },
        };
        const failedHistory = {
          sessionId,
          sessionInfo: failedSession,
          messages: [
            {
              role: "user",
              content: message,
              timestamp: Date.now(),
              __openclaw: { id: "synthetic-first-input", seq: 1, runId },
            },
          ],
          pendingInputs: { total: 0, queuedCount: 0, items: [] },
        };
        await gateway.setMethodResponse("chat.startup", failedHistory);
        await gateway.setMethodResponse("chat.history", failedHistory);
        await gateway.setMethodResponse("sessions.describe", { session: failedSession });
        await gateway.setSessionsListResponse({ ...list, sessions: [failedSession] });
        await page.reload();
        const failedPrompt = page.locator(".chat-group.user", { hasText: message });
        await failedPrompt.waitFor();
        await page.getByRole("alert").filter({ hasText: errorMessage }).waitFor();
        await working.waitFor({ state: "hidden" });
        expect(await failedPrompt.count()).toBe(1);
        if (artifacts) {
          await writeFile(
            path.join(artifacts, "failed-restored.png"),
            await takeControlUiViewportScreenshot(page, page.locator(".shell"), [failedPrompt]),
          );
        }
        expect(await gateway.getRequests("chat.send")).toHaveLength(0);
        return;
      }
      await gateway.resolveDeferred("sessions.dispatch", {
        sessionId,
        placement: { ...session.placement, state: "active" },
      });
      expect(await gateway.getRequests("chat.send")).toHaveLength(1);
    },
  );
});
