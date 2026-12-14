import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { takeControlUiViewportScreenshot } from "../test-helpers/control-ui-e2e-screenshot.ts";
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
  it.each(["active", "missing"] as const)(
    "retains the first prompt through a missing lookup until dispatch settles %s",
    async (outcome) => {
      const page = await openPage({
        locale: "en-US",
        serviceWorkers: "block",
        viewport: { width: 1280, height: 900 },
      });
      const sessionKey = "agent:cloud:first-send";
      const sessionId = "synthetic-first-send-session";
      const message = "Review the synthetic workspace once the cloud device is ready.";
      const list = createdSessionListResult(sessionKey);
      const session = { ...list.sessions[0], sessionId };
      const gateway = await installMockGateway(page, {
        defaultAgentId: "cloud",
        workspaceGit: true,
        featureMethods: ["sessions.create", "sessions.dispatch", "chat.startup", "chat.send"],
        deferredMethods: ["sessions.dispatch", "chat.send"],
        methodResponses: {
          "agents.list": createCloudAgentsListResponse(),
          "environments.list": {
            environments: [],
            profiles: [{ id: "aws", providerId: "crabbox" }],
          },
          "worktrees.branches": LOCAL_GIT_WORKSPACE_RESPONSES["worktrees.branches"],
          "sessions.create": { key: sessionKey, sessionId },
          "sessions.describe": { session: null },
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
      await page.getByRole("button", { name: "Start session", exact: true }).click();
      await gateway.waitForRequest("sessions.dispatch");
      await waitForCommittedChatRoute(page);
      const artifacts =
        process.env.OPENCLAW_CAPTURE_UI_PROOF === "1"
          ? createControlUiE2eArtifactDir(`cloud-first-send-${outcome}`)
          : undefined;
      const capture = async (name: string) => {
        if (artifacts) {
          await writeFile(
            path.join(artifacts, `${name}.png`),
            await takeControlUiViewportScreenshot(page, page.locator(".shell"), [
              page.locator(".chat-thread"),
            ]),
          );
          console.info(`[first-send proof] ${path.join(artifacts, `${name}.png`)}`);
        }
      };
      await capture("pending");
      await pollLocatorText(page.locator(".chat-group.user")).toContain(message);
      expect(await gateway.getRequests("chat.send")).toHaveLength(0);

      const active = {
        ...session,
        placement: { state: "active", environmentId: "synthetic-worker" },
      };
      if (outcome === "active") {
        await gateway.setMethodResponse("sessions.describe", { session: active });
        await gateway.setSessionsListResponse({ ...list, sessions: [active] });
      }
      await gateway.resolveDeferred(
        "sessions.dispatch",
        outcome === "active" ? { sessionId, placement: active.placement } : {},
      );
      if (outcome === "active") {
        const send = await gateway.waitForRequest("chat.send");
        expect(send.params).toMatchObject({ sessionKey, sessionId, message });
      } else {
        const alert = page.getByRole("alert").filter({ hasText: "Session setup needs attention" });
        await pollLocatorText(alert).toContain("placement draft session no longer exists");
        await page
          .locator(".chat-group.user")
          .getByRole("button", { name: "Retry queued message", exact: true })
          .waitFor();
        await capture("missing");
        await alert.locator("summary").click();
        await alert.locator(".lazy-view-error__detail").waitFor();
      }
      await capture(outcome === "missing" ? "missing-details" : outcome);
      await pollLocatorText(page.locator(".chat-group.user")).toContain(message);
      expect(await gateway.getRequests("chat.send")).toHaveLength(outcome === "active" ? 1 : 0);
      expect(await gateway.getRequests("sessions.create")).toHaveLength(1);
      expect(await gateway.getRequests("sessions.dispatch")).toHaveLength(1);
    },
  );
});
