import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT } from "../../../src/gateway/control-ui-contract.js";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { installMockGateway, pauseVirtualClock } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiSessionRow } from "../test-helpers/control-ui-session-fixtures.ts";
import { closeChatDetails, openChatDetails } from "./chat-details.test-support.ts";
import {
  publicationMethods,
  publicationOptions,
  waitForWatchedSessionKey,
} from "./chat-github-publication.test-support.ts";
import {
  activateChatHeaderPanelAction,
  openChatSidePanelType,
} from "./chat-side-panel.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Details Environment changes" });
const captureUiProof = process.env.OPENCLAW_CAPTURE_UI_PROOF === "1";

suite.define(() => {
  it.each([
    { width: 390, height: 844, back: true, fallback: false },
    { width: 1180, height: 820, back: false, fallback: true },
    { width: 1440, height: 900, back: false, fallback: false },
    { width: 1440, height: 900, back: false, fallback: false, sibling: true },
  ])(
    "returns focus after leaving Changes at $width px (sibling tab: $sibling)",
    async ({ width, height, back, fallback, sibling }) => {
      await suite.withPage(
        { viewport: { width, height }, hasTouch: back || fallback, reducedMotion: "reduce" },
        async ({ page }) => {
          const key = "agent:main:main";
          const branch = "observatory-review";
          const gateway = await installMockGateway(page, {
            featureMethods: ["chat.metadata", "chat.startup", "sessions.diff"],
            workspace: "/workspace/observatory",
            workspaceGit: true,
            sessions: [
              createControlUiSessionRow(key, "Observatory review", 1, {
                repository: { url: "https://github.com/example/observatory", branch },
              }),
            ],
            methodResponses: {
              "artifacts.list": {
                artifacts: [
                  {
                    id: "calibration-summary",
                    title: "Calibration summary.md",
                    type: "document",
                    mimeType: "text/markdown",
                    sizeBytes: 185,
                    download: { mode: "bytes" },
                  },
                ],
              },
              "sessions.diff": {
                sessionKey: key,
                branch,
                files: [{ path: "calibration.md", status: "modified", additions: 1, deletions: 0 }],
                additions: 1,
                deletions: 0,
              },
            },
          });
          await page.goto(suite.server.baseUrl + "chat");
          if (sibling) {
            await openChatSidePanelType(page, "Files");
            await page.getByRole("tab", { name: "Files", exact: true }).waitFor();
          }
          const details = await openChatDetails(page);
          const changes = back
            ? details.locator(".chat-environment-mobile").getByRole("button", { name: /^Changes/ })
            : details.getByRole("button", { name: "Show session changes", exact: true });
          const opener = await changes.elementHandle();
          const activate = async (control: typeof changes) => {
            if (back || fallback) {
              await control.tap();
            } else {
              await control.press("Enter");
            }
          };
          await activate(changes);
          const review = page.locator(".session-diff:visible");
          await review
            .getByRole("button", { name: "calibration.md — Modified", exact: true })
            .waitFor();
          await gateway.waitForRequest("sessions.diff", {
            match: { sessionKey: key, scope: "uncommitted", poll: true },
          });
          await activate(
            back
              ? page
                  .locator(".chat-mobile-host__local-back:visible")
                  .getByRole("button", { name: "Back", exact: true })
              : page
                  .getByRole("button", { name: "Close Review", exact: true })
                  .filter({ visible: true })
                  .first(),
          );
          await review.waitFor({ state: "hidden" });
          if (sibling) {
            const files = page.getByRole("tab", { name: "Files", exact: true });
            await expect
              .poll(() => files.evaluate((node) => document.activeElement === node))
              .toBe(true);
            await page.keyboard.press("Tab");
            const closeFiles = page.getByRole("button", { name: "Close Files", exact: true });
            await expect
              .poll(() => closeFiles.evaluate((node) => document.activeElement === node))
              .toBe(true);
          } else if (fallback) {
            await expect
              .poll(() =>
                page
                  .locator(".chat-details-toggle:visible")
                  .evaluate((node) => document.activeElement === node),
              )
              .toBe(true);
            await page.keyboard.press("Tab");
            await expect
              .poll(() =>
                page
                  .locator(".chat-pane__panels-toggle:visible")
                  .evaluate((node) => document.activeElement === node),
              )
              .toBe(true);
          } else {
            await expect
              .poll(() => opener!.evaluate((node) => document.activeElement === node))
              .toBe(true);
            await page.keyboard.press("Tab");
            const next = back
              ? details.getByRole("button", { name: /^Outputs/ })
              : details.locator('[data-details-group="outputs"] > summary');
            await expect
              .poll(() => next.evaluate((node) => document.activeElement === node))
              .toBe(true);
          }
        },
      );
    },
  );

  it("waits for a removed checkout to be restored before reading its changes", async () => {
    await suite.withPage({ viewport: { width: 1180, height: 800 } }, async ({ page }) => {
      const removed = createControlUiSessionRow("agent:main:main", "Workspace", 1, {
        worktree: { id: "workspace", branch: "topic", repoRoot: "/workspace/project" },
        worktreeState: "removed-snapshot",
      });
      const gateway = await installMockGateway(page, {
        featureMethods: ["chat.metadata", "chat.startup", "sessions.diff"],
        sessions: [removed],
        methodResponses: {
          "sessions.diff": { sessionKey: removed.key, additions: 0, deletions: 0, files: [] },
        },
      });
      await page.goto(suite.server.baseUrl + "chat");
      const notice = page.locator(".agent-chat__workspace-removed");
      await notice.waitFor();
      await openChatDetails(page);
      await activateChatHeaderPanelAction(page, "Show session changes");
      await page
        .locator(".review-unavailable")
        .getByText("This conversation’s workspace was removed.")
        .waitFor();
      expect(await gateway.getRequests("sessions.diff")).toHaveLength(0);
      expect(await gateway.getRequests("worktrees.restore")).toHaveLength(0);

      const ready = { ...removed, updatedAt: 2, worktreeState: "ready" };
      await gateway.setSessionsListResponse({ sessions: [ready] });
      await gateway.emitGatewayEvent("sessions.changed", {
        reason: "workspace",
        sessionKey: ready.key,
        sessionId: ready.sessionId,
        session: ready,
        updatedAt: ready.updatedAt,
      });
      await notice.waitFor({ state: "detached" });
      await page.locator(".session-diff").waitFor();
      await openChatDetails(page);
      await gateway.waitForRequest("sessions.diff", {
        match: { sessionKey: ready.key, scope: "uncommitted", summaryOnly: true },
      });
    });
  });

  it("explains host workspace restrictions without requesting a forbidden diff", async () => {
    await suite.withPage({ viewport: { width: 1180, height: 800 } }, async ({ page }) => {
      const reason =
        "Your operator role requires a sandboxed session. Ask the owner to share the files in your own session.";
      const gateway = await installMockGateway(page, {
        featureMethods: [...publicationMethods, "sessions.diff"],
        operatorScopes: ["operator.read", "operator.write"],
        workspace: "/workspace/project",
        workspaceGit: true,
        sessions: [
          createControlUiSessionRow("agent:main:main", "Shared host session", 1, {
            workspaceReadDisabledReason: reason,
          }),
        ],
        methodResponses: {
          "sessions.diff": { __mockError: { code: "FORBIDDEN", message: reason } },
        },
      });
      await page.goto(suite.server.baseUrl + "chat");
      await openChatSidePanelType(page, "Review");
      const panel = page.locator('[data-panel-slot="detail"]:not([hidden])');
      if (captureUiProof) {
        const frame = await takeControlUiScreenshotFrame(page, panel, [panel], {
          animations: "disabled",
        });
        await writeFile(path.join(suite.artifactDir, "restricted-workspace.png"), frame.png);
      }
      expect(await gateway.getRequests("sessions.diff")).toHaveLength(0);
      await panel.getByText(reason, { exact: true }).waitFor();
      expect(await panel.getByRole("button", { name: "Retry", exact: true }).count()).toBe(0);
    });
  });

  it.each(["published", "failed"] as const)(
    "shows local changes beside an existing PR after a %s publication",
    async (status) => {
      await suite.withPage(
        {
          viewport: { width: 1180, height: 800 },
          ...(captureUiProof ? { recordVideo: { dir: suite.artifactDir } } : {}),
        },
        async ({ page }) => {
          const branch = "feature/workspace-navigation";
          const publication = {
            requestId: "existing-pr-publication",
            status,
            publisher: publicationOptions.shared,
            ...(status === "published"
              ? {
                  repository: "example/workspace",
                  branch,
                  url: "https://github.com/example/workspace/pull/42",
                  headCommit: "a".repeat(40),
                }
              : {
                  code: "unavailable",
                  message: "The earlier publication failed.",
                  nextAction: "Check the existing pull request.",
                }),
          };
          const gateway = await installMockGateway(page, {
            featureMethods: [...publicationMethods, "sessions.diff"],
            workspace: "/workspace/openclaw",
            workspaceGit: true,
            historyMessages: [
              {
                role: "user",
                content: "Refine workspace navigation and keep the pull request up to date.",
              },
              {
                role: "assistant",
                content:
                  "The navigation pull request is open. I am adjusting the keyboard behavior and adding the remaining focus checks.",
              },
            ],
            sessions: [
              createControlUiSessionRow("agent:main:main", "Refine workspace navigation", 1, {
                repository: { url: "https://github.com/example/workspace", branch },
              }),
            ],
            methodResponses: {
              "sessions.github.options": {
                ...publicationOptions,
                latestShared: { result: publication, confirmation: null },
              },
              "sessions.diff": {
                sessionKey: "main",
                branch,
                baseRef: "HEAD",
                files: [
                  { path: "src/navigation.ts", status: "modified", additions: 18, deletions: 4 },
                ],
                additions: 18,
                deletions: 4,
              },
            },
          });
          await page.goto(suite.server.baseUrl + "chat");
          const details = await openChatDetails(page);
          const key = await waitForWatchedSessionKey(gateway);
          await gateway.waitForRequest("sessions.github.options");
          await gateway.waitForRequest("sessions.diff");
          // The Gateway omits branch publication facts when this checkout already
          // has a live PR, including a PR whose base is the fork's parent.
          await gateway.emitGatewayEvent(CONTROL_UI_SESSION_PULL_REQUESTS_CHANGED_EVENT, {
            sessions: {
              [key]: {
                status: "ready",
                rateLimited: false,
                repository: { owner: "example", repo: "workspace" },
                pullRequests: [
                  {
                    owner: "example",
                    repo: "workspace",
                    branch,
                    number: 42,
                    title: "Refine workspace navigation",
                    url: "https://github.com/example/workspace/pull/42",
                    state: "open",
                  },
                ],
              },
            },
          });
          const environment = details.locator('[data-details-group="environment"]');
          const pr = details
            .locator('a[href="https://github.com/example/workspace/pull/42"]')
            .first();
          await pr.waitFor();
          const frame = await takeControlUiScreenshotFrame(page, details, [pr, environment], {
            elements: [details],
            animations: "disabled",
          });
          if (captureUiProof) {
            await writeFile(path.join(suite.artifactDir, status + ".png"), frame.png);
          }
          // A failure stays visible with Retry beside the live PR; a published receipt does not.
          expect
            .soft(await environment.locator(".chat-pr__publication-actions").count())
            .toBe(status === "failed" ? 1 : 0);
          const changes = environment.locator(".chat-pr__diff");
          await expect.poll(() => changes.textContent()).toContain("+18");
          expect(await changes.textContent()).toContain("−4");
          await changes.click();
          const review = page.locator(".session-diff");
          await expect.poll(() => review.textContent()).toContain("navigation.ts");
          expect(
            await review
              .getByRole("button", { name: "Choose change scope", exact: true })
              .textContent(),
          ).toBe("Uncommitted");
          expect(await gateway.getRequests("sessions.github.publish")).toHaveLength(0);
        },
      );
    },
  );

  it("loads read-only Environment totals separately from Review patches and recovers retained counts", async () => {
    await suite.withPage({ viewport: { width: 1180, height: 800 } }, async ({ page }) => {
      await page.clock.install();
      const result = (additions: number, deletions: number) => ({
        sessionKey: "main",
        branch: "feature/workspace-navigation",
        baseRef: "HEAD",
        files: [{ path: "src/app.ts", status: "modified", additions, deletions }],
        additions,
        deletions,
      });
      const gateway = await installMockGateway(page, {
        featureMethods: ["chat.metadata", "chat.startup", "sessions.diff"],
        operatorScopes: ["operator.read"],
        workspace: "/workspace/openclaw",
        workspaceGit: true,
        sessions: [
          createControlUiSessionRow("agent:main:main", "Workspace", 1, {
            repository: {
              url: "https://github.com/example/workspace",
              branch: "feature/workspace-navigation",
            },
          }),
        ],
        methodResponses: { "sessions.diff": result(248, 61) },
      });
      const reads = () => gateway.getRequests("sessions.diff");
      const readCount = () => expect.poll(async () => (await reads()).length);
      await page.goto(suite.server.baseUrl + "chat");
      await page
        .getByText("Workspace", { exact: true })
        .filter({ visible: true })
        .first()
        .waitFor();
      expect(await reads()).toHaveLength(0);
      const details = await openChatDetails(page);
      const action = details.locator('[data-details-group="environment"] .chat-pr__diff');
      await readCount().toBe(1);
      await expect.poll(() => action.textContent()).toContain("+248");
      expect(await action.textContent()).toContain("−61");
      const summaryMatch = { scope: "uncommitted", summaryOnly: true };
      const initialParams = (await reads())[0]?.params;
      expect(initialParams).toMatchObject(summaryMatch);
      // SAFETY: the assertion above verifies the recorded request params object.
      const patchParams = { ...(initialParams as Record<string, unknown>) };
      delete patchParams.summaryOnly;
      expect(await page.locator(".session-diff").count()).toBe(0);

      await closeChatDetails(page);
      await pauseVirtualClock(page);
      await page.clock.fastForward(60_000);
      await gateway.deferNext("sessions.diff", summaryMatch);
      await page.clock.resume();
      await openChatDetails(page);
      await readCount().toBe(2);
      await gateway.rejectDeferred(
        "sessions.diff",
        { code: "UNAVAILABLE", message: "Checkout unavailable" },
        { match: summaryMatch },
      );
      expect(await action.textContent()).toContain("+248");
      expect(await action.textContent()).toContain("−61");

      await closeChatDetails(page);
      await pauseVirtualClock(page);
      await page.clock.fastForward(60_000);
      await gateway.deferNext("sessions.diff", summaryMatch);
      await page.clock.resume();
      await openChatDetails(page);
      await readCount().toBe(3);
      await gateway.deferNext("sessions.diff", patchParams, { exactParams: true });
      await action.click();
      const review = page.locator(".session-diff");
      await readCount().toBe(4);
      expect((await reads())[3]?.params).not.toHaveProperty("summaryOnly");
      await expect.poll(() => review.getAttribute("aria-busy")).toBe("true");

      // The older summary cannot complete Review or replace its retained counts.
      await gateway.resolveDeferred("sessions.diff", result(310, 72), { match: summaryMatch });
      await expect.poll(() => review.getAttribute("aria-busy")).toBe("true");
      expect(await action.textContent()).toContain("+248");
      expect(await action.textContent()).toContain("−61");
      expect(await review.textContent()).not.toContain("recovered navigation");

      const recovered = { ...result(12480, 1030), truncated: true };
      await gateway.resolveDeferred(
        "sessions.diff",
        {
          ...recovered,
          files: recovered.files.map((file) =>
            Object.assign({}, file, {
              patch: "@@ -1 +1 @@\n-old navigation\n+recovered navigation\n",
            }),
          ),
        },
        { match: patchParams, exactParams: true },
      );
      await expect.poll(() => review.getAttribute("aria-busy")).toBe("false");
      await expect.poll(() => action.textContent()).toContain("+12,480");
      expect(await action.textContent()).toContain("−1,030");
      expect(
        await action.getByLabel("This view doesn’t show all changes.", { exact: true }).count(),
      ).toBe(0);
      expect(
        await review
          .getByRole("button", { name: "Choose change scope", exact: true })
          .textContent(),
      ).toBe("Uncommitted");
      expect(await review.locator(".session-diff__filename").allTextContents()).toEqual(["app.ts"]);
      await review.locator(".session-diff__file-toggle").click();
      await expect.poll(() => review.textContent()).toContain("recovered navigation");
      await expect
        .poll(() => review.textContent())
        .toContain("This view doesn’t show all changes.");
      await expect
        .poll(() => review.locator(".chat-diff__row--add").textContent())
        .toContain("recovered navigation");
      expect(await reads()).toHaveLength(4);
      expect(await gateway.getRequests("sessions.diff", summaryMatch)).toHaveLength(3);
      expect(await gateway.getRequests("sessions.diff", { summaryOnly: true })).toHaveLength(3);
      expect(
        await gateway.getRequests("sessions.diff", patchParams, { exactParams: true }),
      ).toHaveLength(1);
      expect(await gateway.getRequests("sessions.diff", { scope: "all" })).toHaveLength(0);
      for (const method of [
        "sessions.files.list",
        "sessions.files.get",
        "sessions.files.set",
        "sessions.patch",
        "chat.send",
      ]) {
        expect(await gateway.getRequests(method)).toHaveLength(0);
      }
    });
  });
});
