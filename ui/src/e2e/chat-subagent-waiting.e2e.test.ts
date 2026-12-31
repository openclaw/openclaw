import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import type { GatewaySessionRow } from "../api/types.ts";
import { selectChatLayoutAction } from "../test-helpers/chat-layout-menu.ts";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  controlUiBundledSettingsStorageKey,
  controlUiSessionUrl,
  createControlUiMockBootstrapConfig,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import type { ControlUiSessionFixture } from "../test-helpers/control-ui-session-fixtures.ts";
import { closeChatDetails, openChatDetails } from "./chat-details.test-support.ts";
import { chatDelta, chatEvent, sendChat } from "./chat-flow-fixtures.test-support.ts";
import { requireString, textContent } from "./chat-flow.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { sessionsListResponse } from "./session-management.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Chat waiting on subagents" });

suite.define(() => {
  it("marks a yielded parent, not an idle parent with equally busy visible children", async () => {
    await suite.withPage(
      { locale: "en-US", viewport: { width: 1440, height: 900 } },
      async ({ page }) => {
        const now = Date.now();
        const parents = ["yielded", "idle"].map(
          (state) =>
            ({
              key: "agent:main:dashboard:" + state,
              sessionId: state,
              kind: "direct",
              label: state === "yielded" ? "Waiting parent" : "Idle parent",
              hasActiveRun: false,
              hasActiveSubagentRun: true,
              yieldWaitReasons: state === "yielded" ? ["children"] : undefined,
              childSessions: ["agent:main:dashboard:" + state + "-child"],
              updatedAt: now - 1_000,
              startedAt: now - 5_000,
              endedAt: now - 1_000,
            }) satisfies ControlUiSessionFixture,
        );
        const children: ControlUiSessionFixture[] = parents.map((parent) => ({
          key: parent.childSessions![0]!,
          sessionId: parent.sessionId + "-child",
          kind: "direct",
          label: parent.label + " worker",
          spawnedBy: parent.key,
          parentSessionKey: parent.key,
          hasActiveRun: true,
          status: "running",
          startedAt: now - 2_000,
          updatedAt: now,
        }));
        const parent = parents[0]!;
        await installMockGateway(page, {
          sessionKey: parent.key,
          sessions: [...parents, ...children],
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, parent.key));
        await page
          .locator(".chat-thread")
          .getByText("Waiting for subagents", { exact: true })
          .waitFor();
        const ring =
          ":scope > .sidebar-recent-session__link .sidebar-session-indicator .session-glyph__ring";
        for (const [index, row] of parents.entries()) {
          const toggle = page.locator(`[data-child-session-toggle="${row.key}"]`);
          const parentRing = page.locator(`[data-session-key="${row.key}"]`).locator(ring);
          const childRing = page
            .locator(`[data-session-key="${children[index]!.key}"]`)
            .locator(ring);
          await toggle.waitFor();
          if ((await toggle.getAttribute("aria-expanded")) === "true") {
            await toggle.click();
          }
          if (index === 0) {
            expect(await parentRing.getAttribute("aria-label")).toBe("Waiting for subagents");
          } else {
            expect(await parentRing.count()).toBe(0);
          }
          await toggle.click();
          await childRing.waitFor();
          expect(await childRing.getAttribute("aria-label")).toBe("Active run");
          expect(await parentRing.count()).toBe(index === 0 ? 1 : 0);
        }
      },
    );
  });

  it("shows native subagents in compact Details without reading child histories", async () => {
    const artifactParent = process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR?.trim();
    const artifactDir = artifactParent
      ? createControlUiE2eArtifactDir("subagent-details-native", artifactParent)
      : undefined;
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1000, height: 900 } },
      async ({ page }) => {
        const now = Date.now();
        await page.clock.setFixedTime(now);
        await page.addInitScript(
          ({ key }) => {
            localStorage.setItem(key, JSON.stringify({ themeMode: "dark", navCollapsed: true }));
          },
          { key: controlUiBundledSettingsStorageKey(suite.server.baseUrl) },
        );
        const parent = {
          key: "agent:main:dependency-update",
          sessionId: "dependency-update",
          kind: "direct",
          label: "Update dependencies",
          status: "running",
          hasActiveRun: true,
          activeRunIds: ["parent-run"],
          hasActiveSubagentRun: true,
          startedAt: now - 60_000,
        } satisfies GatewaySessionRow;
        const titles = [
          "Update Apple Android and Ruby dependencies",
          "Update Rust and Go dependencies",
          "Update standalone npm and CI dependency pins",
          "Migrate upgraded TypeScript native API imports",
        ];
        const children = titles.map(
          (label, index) =>
            ({
              key: "agent:main:dependency-" + index,
              sessionId: "dependency-" + index,
              kind: "direct",
              classification: "subagent",
              label,
              status: "running",
              hasActiveRun: true,
              activeRunIds: ["child-run-" + index],
              parentSessionKey: parent.key,
              spawnedBy: parent.key,
              createdAt: now - 50_000 + index,
              startedAt: now - 50_000 + index,
            }) satisfies GatewaySessionRow,
        );
        const gateway = await installMockGateway(page, {
          sessionKey: parent.key,
          sessions: [{ ...parent, childSessions: children.map((child) => child.key) }, ...children],
          historyMessages: [
            {
              role: "user",
              content: "Update the dependencies and verify compatibility.",
              timestamp: now - 60_000,
            },
            {
              role: "assistant",
              content: "I am checking each dependency group in parallel.",
              timestamp: now - 55_000,
              __openclaw: { id: "delegation", seq: 2, runId: "parent-run" },
            },
          ],
          inFlightRun: { runId: "parent-run", startedAt: parent.startedAt },
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, parent.key));
        const pane = page.locator(".chat-pane-cache__pane--active");
        const details = await openChatDetails(pane);
        const group = details.locator('[data-details-group="subagents"]');
        const summary = group.locator(":scope > summary");
        if ((await summary.getAttribute("aria-expanded")) !== "true") {
          await summary.click();
        }
        const activity = group.locator(".chat-details-subagents");
        const rows = activity.locator("button[data-subagent-session-key]");
        await expect.poll(() => rows.count()).toBe(4);
        for (const label of titles) {
          await rows.getByText(label, { exact: true }).waitFor();
        }
        const capture = async (name: string) => {
          if (!artifactDir) {
            return;
          }
          const frame = await takeControlUiScreenshotFrame(page, pane, [activity], {
            animations: "disabled",
          });
          await writeFile(path.join(artifactDir, name), frame.png);
        };
        await capture("initial-wide.png");
        expect(await activity.locator(".chat-reading-indicator").count()).toBe(0);
        expect(await pane.locator(".chat-thread .chat-subagent-activity").count()).toBe(0);
        await closeChatDetails(pane);
        for (const child of children) {
          expect(await gateway.getRequests("chat.history", { sessionKey: child.key })).toHaveLength(
            0,
          );
        }
      },
    );
  });

  it("keeps parent waits separate from child state through navigation, hydration and resumption", async () => {
    const artifactParent = process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR?.trim();
    const artifactDir = artifactParent
      ? createControlUiE2eArtifactDir("chat-subagent-waiting", artifactParent)
      : undefined;
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        const now = Date.now();
        await page.clock.setFixedTime(now);
        await page.addInitScript(
          ({ key }) => {
            localStorage.setItem(key, JSON.stringify({ themeMode: "light" }));
          },
          { key: controlUiBundledSettingsStorageKey(suite.server.baseUrl) },
        );
        const runId = "parent-delegation-run";
        const parent = {
          key: "agent:main:implementation-parent",
          sessionId: "implementation-parent",
          kind: "direct",
          label: "Build the implementation",
          status: "running",
          hasActiveRun: true,
          hasActiveSubagentRun: false,
          activeRunIds: [runId],
          startedAt: now - 10_000,
          updatedAt: now - 10_000,
        } satisfies GatewaySessionRow;
        const child = {
          key: "agent:main:implementation-child",
          sessionId: "implementation-child",
          kind: "direct",
          classification: "subagent",
          label: "Backend implementation",
          spawnedBy: parent.key,
          parentSessionKey: parent.key,
          status: "done",
          hasActiveRun: false,
          activeRunIds: [],
          updatedAt: now - 10_000,
        } satisfies GatewaySessionRow;
        const history = [
          {
            role: "user",
            content: "Implement the backend and report the result.",
            timestamp: now - 10_000,
            __openclaw: { id: "request", seq: 1, idempotencyKey: `${runId}:user` },
          },
          {
            role: "assistant",
            content: "I am delegating the backend implementation.",
            timestamp: now - 9_000,
            __openclaw: { id: "delegation", seq: 2, runId },
          },
          {
            role: "assistant",
            content: [
              {
                type: "toolCall",
                id: "launch",
                name: "sessions_spawn",
                arguments: {
                  label: "Backend implementation",
                  task: "Implement the backend. Reply with the result only.",
                },
              },
            ],
            timestamp: now - 8_500,
            __openclaw: { id: "launch-call", seq: 3, runId },
          },
          {
            role: "toolResult",
            toolCallId: "launch",
            toolName: "sessions_spawn",
            content: textContent(
              JSON.stringify({ status: "accepted", childSessionKey: child.key }, null, 2),
            ),
            timestamp: now - 8_400,
            __openclaw: { id: "launch-result", seq: 4, runId },
          },
        ];
        const gateway = await installMockGateway(page, {
          sessionKey: parent.key,
          sessions: [parent, child],
          historyMessages: history,
          inFlightRun: { runId, startedAt: parent.startedAt },
        });
        const snapshot = (
          row: GatewaySessionRow,
          offset: number,
          changes: Partial<GatewaySessionRow>,
        ): GatewaySessionRow => ({
          ...row,
          ...changes,
          updatedAt: now + offset,
          snapshotAt: now + offset,
        });
        const changeSession = async (
          session: GatewaySessionRow,
          ancestor: GatewaySessionRow | null,
          reason: "run-start" | "run-settled",
          siblings: GatewaySessionRow[] = [],
        ) => {
          await gateway.setSessionsListResponse(
            sessionsListResponse(ancestor ? [ancestor, session] : [session, ...siblings]),
          );
          await gateway.emitGatewayEvent("sessions.changed", {
            sessionKey: session.key,
            reason,
            ts: session.updatedAt,
            session,
            ancestorSessions: ancestor ? [ancestor] : [],
          });
        };
        const observeChild = (revision: number, offset: number, headline: string) =>
          gateway.emitGatewayEvent("session.observer", {
            sessionKey: child.key,
            agentId: "main",
            sessionId: child.sessionId,
            runId: "backend-run",
            revision,
            updatedAt: now + offset,
            health: "on-track",
            headline,
          });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, parent.key));
        await page
          .getByText("I am delegating the backend implementation.", { exact: true })
          .waitFor();
        const activePane = page.locator(".chat-pane-cache__pane--active");
        const screenshot = async (name: string, targets: ReturnType<typeof page.locator>[]) => {
          if (artifactDir) {
            const frame = await takeControlUiScreenshotFrame(page, activePane, targets, {
              animations: "disabled",
            });
            await writeFile(path.join(artifactDir, name), frame.png);
          }
        };
        const indicator = activePane.locator(".chat-working-indicator");
        await indicator.waitFor();
        expect(await indicator.textContent()).not.toContain("Waiting on subagents");

        const runningChild = snapshot(child, 0, {
          status: "running",
          hasActiveRun: true,
          activeRunIds: ["backend-run"],
          startedAt: now,
        });
        const delegatingParent = snapshot(parent, 0, {
          hasActiveSubagentRun: true,
          childSessions: [child.key],
        });
        await changeSession(runningChild, delegatingParent, "run-start");
        await indicator
          .locator(".chat-working-indicator__subagents")
          .getByText("1 subagent running", { exact: true })
          .waitFor();
        expect(await indicator.textContent()).not.toContain("Waiting on");
        const panel = activePane.locator("openclaw-chat-subagents-panel");
        const panelRow = panel.locator(`[data-session-key="${child.key}"]`);
        const closePanel = async () => {
          await activePane.getByRole("button", { name: "Close Subagents", exact: true }).click();
          await panel.waitFor({ state: "hidden" });
        };
        const childHistoryReads = () =>
          gateway.getRequests("chat.history", { sessionKey: child.key });
        expect(await panel.isVisible()).toBe(false);
        await selectChatLayoutAction(activePane, "Subagents");
        await panelRow.waitFor();
        expect(await childHistoryReads()).toHaveLength(0);
        await closePanel();
        const childReadsAfterClose = (await childHistoryReads()).length;
        await observeChild(1, 1, "Verifying the API response");
        expect(await childHistoryReads()).toHaveLength(childReadsAfterClose);
        expect(await activePane.locator(".chat-thread .chat-subagent-activity").count()).toBe(0);
        expect(await indicator.textContent()).not.toContain("Backend implementation");
        const launchRow = activePane.locator(".chat-tool-row--subagent");
        const launchName = launchRow.locator(".chat-tool-row__subagent-link");
        const launchState = launchRow.locator(".chat-tool-row__subagent-state");
        expect(await launchState.count()).toBe(0);
        await launchName.waitFor();
        expect((await launchName.textContent())?.trim()).toBe("Backend implementation");
        expect(await launchRow.textContent()).not.toContain("Reply with the result only");
        const runningCount = indicator.getByRole("button", {
          name: "1 subagent running",
          exact: true,
        });
        const panelTabHasFocus = () =>
          activePane
            .locator('[data-region-header="side"] .tabstrip-tab[active]')
            .first()
            .evaluate((element) => element.matches(":focus"));
        const countHasFocus = () => runningCount.evaluate((element) => element.matches(":focus"));
        await page.setViewportSize({ width: 390, height: 900 });
        await page.locator(".shell--mobile-nav").waitFor();
        await indicator.locator(".chat-working-indicator__subagents").waitFor();
        expect(
          await indicator.evaluate((element) => element.scrollWidth <= element.clientWidth),
        ).toBe(true);
        await activePane.locator(".sidebar-region--narrow").waitFor();
        await runningCount.click();
        await panelRow.waitFor();
        expect(await indicator.isVisible()).toBe(true);
        expect(await activePane.locator(".chat-mobile-host").getAttribute("data-mode")).toBe(
          "dock",
        );
        await expect.poll(countHasFocus).toBe(true);
        await panelRow.locator(".chat-subagents-mobile__open").click();
        const backToList = panel.getByRole("button", { name: "Back to Subagents", exact: true });
        await backToList.click();
        await panelRow.waitFor();
        await selectChatLayoutAction(activePane, "Minimize side panel");
        await indicator.waitFor();
        await panel.waitFor({ state: "hidden" });
        await expect.poll(countHasFocus).toBe(true);
        await runningCount.click();
        await panelRow.waitFor();
        await expect.poll(countHasFocus).toBe(true);
        await closePanel();
        await indicator.waitFor();
        await expect.poll(countHasFocus).toBe(true);
        await page.setViewportSize({ width: 1280, height: 900 });
        await page.locator(".shell:not(.shell--mobile-nav)").waitFor();
        await runningCount.click();
        await panelRow.waitFor();
        expect(await indicator.isVisible()).toBe(true);
        expect(await panelTabHasFocus()).toBe(false);
        await page.setViewportSize({ width: 390, height: 900 });
        await page.locator(".shell--mobile-nav").waitFor();
        await indicator.waitFor();
        await activePane.locator(".chat-mobile-host").waitFor({ state: "hidden" });
        await runningCount.click();
        await panelRow.waitFor();
        await page.setViewportSize({ width: 1280, height: 900 });
        await indicator.waitFor();
        await panelRow.waitFor();
        await closePanel();
        await page.setViewportSize({ width: 1280, height: 900 });
        await page.locator(".shell:not(.shell--mobile-nav)").waitFor();
        const reportUsage = (usageRunId: string, outputTokens: number, seq = 1) =>
          gateway.emitGatewayEvent("agent", {
            stream: "usage",
            runId: usageRunId,
            seq,
            sessionKey: parent.key,
            data: { outputTokens },
            ts: now,
          });
        const workingTokens = async () =>
          (await indicator.locator(".chat-working-indicator__tokens").textContent())?.trim();
        await reportUsage(runId, 4_100);
        await expect.poll(workingTokens).toBe("4.1k output tokens");
        await screenshot("working-light-1280.png", [indicator]);
        expect(await indicator.locator(".chat-reading-indicator").count()).toBe(1);
        const yieldCall = {
          role: "assistant",
          content: [
            { type: "text", text: "Backend work is now delegated." },
            { type: "toolCall", id: "handoff", name: "sessions_yield", arguments: {} },
          ],
          timestamp: now + 1,
          __openclaw: { id: "yield-call", seq: 5, runId },
        };
        const yieldResult = {
          role: "toolResult",
          toolCallId: "handoff",
          toolName: "sessions_yield",
          content: [{ type: "text", text: '{"status":"yielded"}' }],
          timestamp: now + 2,
          __openclaw: { id: "yield-result", seq: 6, runId },
        };
        const yieldedHistory = [...history, yieldCall, yieldResult];
        const waitingParent = snapshot(delegatingParent, 2, {
          hasActiveRun: false,
          activeRunIds: [],
          endedAt: now + 2,
          yieldWaitReasons: ["children"],
        });
        await gateway.setSessionsListResponse(sessionsListResponse([waitingParent, runningChild]));
        await gateway.setMethodResponse("chat.history", {
          messages: yieldedHistory,
          sessionId: parent.sessionId,
          sessionInfo: waitingParent,
          inFlightRun: null,
        });
        await gateway.emitGatewayEvent("session.message", {
          sessionKey: parent.key,
          message: yieldResult,
          messageId: "yield-result",
          messageSeq: 6,
          hasActiveRun: true,
          session: delegatingParent,
        });
        const historyReads = (await gateway.getRequests("chat.history")).length;
        await page.clock.setFixedTime(now + 63_000);
        await gateway.emitGatewayEvent(
          "chat",
          chatEvent(runId, parent.key, "final", { yielded: true }),
        );
        await gateway.waitForRequest("chat.history", { after: historyReads });
        await page
          .locator(".chat-thread p")
          .getByText("Backend work is now delegated.", { exact: true })
          .waitFor();
        const captureWaiting = async (mode: "light" | "dark", width: number) => {
          await page.setViewportSize({ width, height: 900 });
          await page.evaluate((themeMode) => {
            document.documentElement.dataset.themeMode = themeMode;
            document.documentElement.style.colorScheme = themeMode;
          }, mode);
          if (artifactDir) {
            await screenshot(`waiting-${mode}-${width}.png`, [
              indicator,
              activePane.locator(".agent-chat__composer-combobox"),
            ]);
          }
        };
        const waitingOn = indicator.getByText("Waiting for subagents", { exact: true });
        await waitingOn.waitFor();
        expect(await indicator.count()).toBe(1);
        expect(
          await indicator.locator(".chat-reading-indicator, openclaw-working-phrase").count(),
        ).toBe(0);
        expect(await activePane.locator(".agent-chat__composer-run-status--waiting").count()).toBe(
          0,
        );
        const turnTimer = indicator.locator(".chat-working-indicator__elapsed");
        expect(await turnTimer.count()).toBe(0);
        const childReadsWhileWaiting = (await childHistoryReads()).length;
        await observeChild(2, 63_001, "Running backend regression tests");
        expect(await childHistoryReads()).toHaveLength(childReadsWhileWaiting);
        expect(await activePane.locator(".chat-notice").count()).toBe(0);
        await captureWaiting("light", 1280);
        await captureWaiting("dark", 1280);
        await captureWaiting("dark", 390);
        expect(await childHistoryReads()).toHaveLength(childReadsWhileWaiting);
        expect(
          await indicator.evaluate((element) => element.scrollWidth <= element.clientWidth),
        ).toBe(true);
        await page.setViewportSize({ width: 1280, height: 900 });
        await changeSession(
          snapshot(runningChild, 63_001, {
            observerDigest: {
              agentId: "main",
              runId: "backend-run",
              revision: 2,
              updatedAt: now + 63_001,
              health: "on-track",
              headline: "Running backend regression tests",
            },
          }),
          waitingParent,
          "run-start",
        );
        const selectedTitle = activePane.locator(".chat-pane__session-title-text").first();
        const detailTitle = panel.locator(".subagents-desktop__child-name");
        await selectChatLayoutAction(activePane, "Subagents");
        await panelRow.waitFor();
        await expect
          .poll(() => panelRow.textContent())
          .toContain("Running backend regression tests");
        await panelRow.locator(".subagents-desktop__open").click();
        await expect.poll(() => detailTitle.textContent()).toBe("Backend implementation");
        expect(await selectedTitle.textContent()).toBe("Build the implementation");
        await backToList.click();
        await panelRow.waitFor();
        await closePanel();
        const childRosterQuery = { spawnedBy: parent.key, limit: 10_000 };
        await gateway.waitForRequest("sessions.list", { match: childRosterQuery });
        const childRosterReads = (await gateway.getRequests("sessions.list", childRosterQuery))
          .length;
        await gateway.deferNext("sessions.list", childRosterQuery);
        await page.locator(".sidebar-new-session").first().click();
        await indicator.waitFor({ state: "hidden" });
        await page.goBack();
        await expect.poll(() => selectedTitle.textContent()).toBe("Build the implementation");
        const waitLine = activePane.locator(".agent-chat__composer-run-status--waiting");
        await indicator.waitFor();
        await waitingOn.waitFor();
        expect(await waitLine.count()).toBe(0);
        await gateway.waitForRequest("sessions.list", {
          after: childRosterReads,
          match: childRosterQuery,
        });
        await gateway.resolveDeferred(
          "sessions.list",
          sessionsListResponse([
            {
              ...runningChild,
              label: "Backend implementation refreshed",
              updatedAt: now + 63_002,
              snapshotAt: now + 63_002,
            },
          ]),
        );
        await waitingOn.waitFor();
        const refreshedDetails = await openChatDetails(activePane);
        const refreshedGroup = refreshedDetails.locator('[data-details-group="subagents"]');
        if (
          (await refreshedGroup.locator(":scope > summary").getAttribute("aria-expanded")) !==
          "true"
        ) {
          await refreshedGroup.locator(":scope > summary").click();
        }
        await refreshedGroup
          .getByText("Backend implementation refreshed", { exact: true })
          .waitFor();
        await closeChatDetails(activePane);
        expect(await indicator.count()).toBe(1);
        expect(await turnTimer.count()).toBe(0);

        const settledChild = snapshot(runningChild, 64_000, {
          status: "done",
          hasActiveRun: false,
          activeRunIds: [],
        });
        const settledParent = snapshot(waitingParent, 64_000, {
          hasActiveSubagentRun: false,
          yieldWaitReasons: undefined,
        });
        await changeSession(settledChild, settledParent, "run-settled");
        await indicator.waitFor({ state: "detached" });
        const restartedChild = snapshot(runningChild, 64_500, {
          activeRunIds: ["backend-review-run"],
        });
        const waitingAgain = snapshot(settledParent, 64_500, {
          hasActiveSubagentRun: true,
          yieldWaitReasons: ["children"],
        });
        const childReads = (await gateway.getRequests("sessions.list", childRosterQuery)).length;
        await gateway.setSessionsListResponse(sessionsListResponse([waitingAgain, restartedChild]));
        await gateway.deferNext("sessions.list", childRosterQuery);
        await gateway.emitGatewayEvent("sessions.changed", {
          sessionKey: child.key,
          reason: "run-start",
          ts: now + 64_500,
          session: restartedChild,
          ancestorSessions: [waitingAgain],
        });
        await waitingOn.waitFor();
        expect(await indicator.count()).toBe(1);
        expect(await panel.isVisible()).toBe(false);
        await selectChatLayoutAction(activePane, "Subagents");
        await gateway.waitForRequest("sessions.list", {
          after: childReads,
          match: childRosterQuery,
        });
        await gateway.resolveDeferred("sessions.list", sessionsListResponse([restartedChild]));
        const resumedParent = snapshot(waitingAgain, 65_000, {
          hasActiveRun: true,
          activeRunIds: ["parent-resumed-run"],
          yieldWaitReasons: undefined,
          startedAt: now + 65_000,
        });
        await changeSession(resumedParent, null, "run-start", [restartedChild]);
        const block = activePane.locator(".chat-group.assistant", {
          hasText: "Backend work is now delegated.",
        });
        const requestClock = () =>
          block.locator(".chat-working-indicator").locator("openclaw-elapsed-time").textContent();
        await expect.poll(async () => (await requestClock())?.trim()).toBe("1m 13s");
        expect(await activePane.locator(".chat-group.assistant").count()).toBe(1);
        expect(await workingTokens()).toBe("4.1k output tokens");
        const answerText = "The backend is complete. I am reviewing the result.";
        await gateway.emitGatewayEvent("chat", {
          sessionKey: parent.key,
          runId: "parent-resumed-run",
          state: "delta",
          deltaText: answerText,
          message: { role: "assistant", content: answerText, timestamp: now + 65_000 },
        });
        await waitLine.waitFor({ state: "hidden" });
        await expect.poll(() => indicator.allTextContents()).toEqual(["1 subagent running"]);
        expect(await activePane.locator(".chat-reading-indicator").count()).toBe(0);
        const visibleAnswer = activePane
          .locator(".chat-text")
          .getByText(answerText, { exact: true });
        expect(await visibleAnswer.count()).toBe(1);
        expect(await activePane.locator(".chat-notice").count()).toBe(0);
        await gateway.emitGatewayEvent("agent", {
          sessionKey: parent.key,
          runId: "parent-resumed-run",
          seq: 2,
          stream: "assistant",
          ts: now + 65_500,
          data: { phase: "commentary", text: "Reviewing the delegated backend result." },
        });
        await indicator.waitFor();
        expect(await indicator.textContent()).not.toContain("Waiting on");
        await screenshot("resumed-dark-1280.png", [
          indicator,
          activePane.locator(".agent-chat__composer-combobox"),
        ]);
        await block.getByText(answerText, { exact: true }).waitFor();
        expect(await activePane.locator(".chat-group.assistant").count()).toBe(1);
        expect((await requestClock())?.trim()).toBe("1m 13s");
        await reportUsage("parent-resumed-run", 256, 3);
        await expect.poll(workingTokens).toBe("4.4k output tokens");

        const answer = {
          role: "assistant",
          content: answerText,
          stopReason: "stop",
          timestamp: now + 66_000,
          __openclaw: { id: "answer", seq: 7, runId: "parent-resumed-run" },
        };
        const finishedParent = snapshot(resumedParent, 67_000, {
          status: "done",
          hasActiveRun: false,
          hasActiveSubagentRun: false,
          activeRunIds: [],
          lastRunId: "parent-resumed-run",
          runtimeMs: 2_000,
          endedAt: now + 67_000,
        });
        const finishedChild = snapshot(settledChild, 67_000, {
          runtimeMs: 64_000,
        });
        await gateway.setSessionsListResponse(
          sessionsListResponse([finishedParent, finishedChild]),
        );
        await gateway.setMethodResponse("chat.history", {
          messages: [...yieldedHistory, answer],
          sessionId: parent.sessionId,
          sessionInfo: finishedParent,
          inFlightRun: null,
        });
        await gateway.emitGatewayEvent("chat", {
          sessionKey: parent.key,
          runId: "parent-resumed-run",
          state: "final",
          message: answer,
        });
        await gateway.emitGatewayEvent("sessions.changed", {
          sessionKey: parent.key,
          reason: "run-settled",
          ts: now + 67_000,
          session: finishedParent,
          ancestorSessions: [],
        });
        await gateway.emitGatewayEvent("sessions.changed", {
          sessionKey: child.key,
          reason: "run-settled",
          ts: now + 67_000,
          session: finishedChild,
          ancestorSessions: [finishedParent],
        });
        await block.getByText(answerText, { exact: true }).waitFor();
        expect(await activePane.locator(".chat-group.assistant").count()).toBe(1);
        await expect
          .poll(() => panelRow.locator(".subagents-desktop__elapsed").textContent())
          .toBe("1m 4s");
        expect(await launchState.count()).toBe(0);
        expect((await launchName.textContent())?.trim()).toBe("Backend implementation");
        expect(await launchRow.textContent()).not.toContain("Reply with the result only");
        await launchName.click();
        await expect.poll(() => detailTitle.textContent()).toBe("Backend implementation");
        expect(await selectedTitle.textContent()).toBe("Build the implementation");
      },
    );
  });

  it.each([
    { layout: "standard", bubbles: false },
    { layout: "speech-bubbles", bubbles: true },
  ])("keeps one visible subagent count until the child settles ($layout)", async (view) => {
    const artifactParent = process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR?.trim();
    const artifactDir = artifactParent
      ? createControlUiE2eArtifactDir(`chat-subagent-outlives-reply-${view.layout}`, artifactParent)
      : undefined;
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1000, height: 700 } },
      async ({ page }) => {
        const capture = async (name: string) => {
          if (artifactDir) {
            await page.screenshot({
              path: path.join(artifactDir, `${name}.png`),
              animations: "disabled",
            });
          }
        };
        const now = Date.now();
        await page.clock.setFixedTime(now);
        const runId = "upload-speed-run";
        const childKey = "agent:main:subagent:backup-prices";
        const parentAt = (offset: number, activeRunId?: string, childRunning = true) =>
          ({
            key: "agent:main:upload-speed",
            sessionId: "upload-speed",
            kind: "direct",
            label: "Check upload speed",
            status: activeRunId ? "running" : "done",
            hasActiveRun: Boolean(activeRunId),
            activeRunIds: activeRunId ? [activeRunId] : [],
            hasActiveSubagentRun: childRunning,
            childSessions: [childKey],
            startedAt: now - 5_000,
            endedAt: activeRunId ? undefined : now + offset,
            updatedAt: now + offset,
            snapshotAt: now + offset,
          }) satisfies GatewaySessionRow;
        const parent = parentAt(0, runId);
        const childAt = (offset: number, running: boolean) =>
          ({
            key: childKey,
            sessionId: "backup-prices",
            kind: "direct",
            classification: "subagent",
            label: "Compare backup prices",
            spawnedBy: parent.key,
            parentSessionKey: parent.key,
            status: running ? "running" : "done",
            hasActiveRun: running,
            activeRunIds: running ? ["backup-prices-run"] : [],
            startedAt: now - 4_000,
            endedAt: running ? undefined : now + offset,
            updatedAt: now + offset,
            snapshotAt: now + offset,
          }) satisfies GatewaySessionRow;
        const request = {
          role: "user",
          content: "Have a helper compare cloud backup prices while you check our upload speed.",
          timestamp: now - 5_000,
          __openclaw: { id: "request", seq: 1, idempotencyKey: `${runId}:user` },
        };
        const gateway = await installMockGateway(page, {
          sessionKey: parent.key,
          sessions: [parent, childAt(0, true)],
          historyMessages: [request],
          inFlightRun: { runId, startedAt: parent.startedAt },
        });
        if (view.bubbles) {
          await page.addInitScript(
            ({ key, session }) =>
              localStorage.setItem(key, JSON.stringify({ chatBubbleSessionKeys: [session] })),
            { key: controlUiBundledSettingsStorageKey(suite.server.baseUrl), session: parent.key },
          );
          await page.route("**/control-ui-config.json", (route) =>
            route.fulfill({
              json: { ...createControlUiMockBootstrapConfig(), chatBubblesEnabled: true },
            }),
          );
        }
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, parent.key));
        const pane = page.locator(".chat-pane-cache__pane--active");
        const counts = pane.getByText(/\d+ subagents? running/).filter({ visible: true });
        const working = pane.locator(
          view.bubbles ? ".chat-bubble-dots--working" : ".chat-reading-indicator",
        );
        const stop = pane.getByRole("button", { name: "Stop", exact: true });
        await working.waitFor();
        await stop.waitFor();
        await expect.poll(() => counts.allTextContents()).toEqual(["1 subagent running"]);

        const replyText = "Your upload speed is 40 Mbps. The price comparison is still running.";
        await gateway.emitGatewayEvent("chat", chatDelta(runId, replyText, parent.key));
        await pane.locator(".chat-text").getByText(replyText, { exact: true }).waitFor();
        await working.waitFor({ state: "detached" });
        await stop.waitFor();
        await expect.poll(() => counts.allTextContents()).toEqual(["1 subagent running"]);
        await capture("1-answer-started");
        const reply = {
          role: "assistant",
          content: replyText,
          stopReason: "stop",
          timestamp: now + 1_000,
          __openclaw: { id: "reply", seq: 2, runId },
        };
        const idleParent = parentAt(1_000);
        await gateway.setSessionsListResponse(
          sessionsListResponse([idleParent, childAt(1_000, true)]),
        );
        await gateway.setMethodResponse("chat.history", {
          messages: [request, reply],
          sessionId: parent.sessionId,
          sessionInfo: idleParent,
          inFlightRun: null,
        });
        await gateway.emitGatewayEvent(
          "chat",
          chatEvent(runId, parent.key, "final", { message: reply }),
        );
        await gateway.emitGatewayEvent("sessions.changed", {
          sessionKey: parent.key,
          reason: "run-settled",
          ts: idleParent.updatedAt,
          session: idleParent,
          ancestorSessions: [],
        });
        await pane.locator(".chat-text").getByText(replyText, { exact: true }).waitFor();
        await working.waitFor({ state: "detached" });
        await stop.waitFor({ state: "detached" });
        await expect.poll(() => counts.allTextContents()).toEqual(["1 subagent running"]);
        await capture("2-reply-ended");
        await pane.getByRole("button", { name: "1 subagent running", exact: true }).click();
        const panel = pane.locator("openclaw-chat-subagents-panel");
        await panel.locator(`[data-session-key="${childKey}"]`).waitFor();
        await capture("3-panel-open");
        await pane.getByRole("button", { name: "Close Subagents", exact: true }).click();
        await panel.waitFor({ state: "hidden" });

        await gateway.deferNext("chat.send");
        const send = await sendChat(page, gateway, "Any news on the prices?");
        await working.waitFor();
        await expect.poll(() => counts.allTextContents()).toEqual(["1 subagent running"]);
        const followUpRunId = requireString(send.idempotencyKey, "follow-up run");
        await gateway.resolveDeferred("chat.send", { runId: followUpRunId, status: "started" });
        await stop.waitFor();
        await expect.poll(() => counts.allTextContents()).toEqual(["1 subagent running"]);
        await capture("4-follow-up");
        const compaction = (seq: number, data: Record<string, unknown>) =>
          gateway.emitGatewayEvent("agent", {
            sessionKey: parent.key,
            runId: followUpRunId,
            seq,
            ts: now + 2_400,
            stream: "compaction",
            data,
          });
        await compaction(1, { phase: "start" });
        await pane.getByText("Compacting", { exact: true }).waitFor();
        await expect.poll(() => counts.allTextContents()).toEqual(["1 subagent running"]);
        await capture("5-follow-up-compacting");
        await compaction(2, { phase: "end", completed: true });
        await pane.getByText("Compacting", { exact: true }).waitFor({ state: "detached" });
        await expect.poll(() => counts.allTextContents()).toEqual(["1 subagent running"]);
        // Activity labels hold briefly, so the clock must run for the file read to replace the compaction.
        await page.clock.setSystemTime(now + 2_500);
        await gateway.emitGatewayEvent("session.tool", {
          sessionKey: parent.key,
          agentId: "main",
          runId: followUpRunId,
          seq: 3,
          ts: now + 2_500,
          stream: "tool",
          data: {
            phase: "start",
            toolCallId: "read-prices",
            name: "read",
            args: { path: "prices.md" },
          },
        });
        await pane
          .locator(".chat-activity-group__label--live")
          .filter({ hasText: "prices.md" })
          .waitFor();
        await expect.poll(() => counts.allTextContents()).toEqual(["1 subagent running"]);
        await capture("6-follow-up-tool");
        const followUpReply = {
          role: "assistant",
          content: "Not yet.",
          stopReason: "stop",
          timestamp: now + 3_000,
          __openclaw: { id: "follow-up-reply", seq: 4, runId: followUpRunId },
        };
        await gateway.setMethodResponse("chat.history", {
          messages: [
            request,
            reply,
            {
              role: "user",
              content: "Any news on the prices?",
              timestamp: now + 2_000,
              __openclaw: { id: "follow-up", seq: 3, idempotencyKey: `${followUpRunId}:user` },
            },
            followUpReply,
          ],
          sessionId: parent.sessionId,
          sessionInfo: parentAt(3_000),
          inFlightRun: null,
        });
        await gateway.emitGatewayEvent(
          "chat",
          chatEvent(followUpRunId, parent.key, "final", { message: followUpReply }),
        );
        await working.waitFor({ state: "detached" });
        await stop.waitFor({ state: "detached" });
        await expect.poll(() => counts.allTextContents()).toEqual(["1 subagent running"]);

        await capture("7-follow-up-ended");
        const finishedParent = parentAt(4_000, undefined, false);
        const finishedChild = childAt(4_000, false);
        await gateway.setSessionsListResponse(
          sessionsListResponse([finishedParent, finishedChild]),
        );
        await gateway.emitGatewayEvent("sessions.changed", {
          sessionKey: childKey,
          reason: "run-settled",
          ts: finishedChild.updatedAt,
          session: finishedChild,
          ancestorSessions: [finishedParent],
        });
        await counts.waitFor({ state: "detached" });
        await pane.locator(".chat-text").getByText("Not yet.", { exact: true }).waitFor();
        await capture("8-child-settled");
      },
    );
  });
});
