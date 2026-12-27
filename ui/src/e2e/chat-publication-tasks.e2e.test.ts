import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import type { GatewaySessionRow } from "../api/types.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { controlUiSessionUrl, installMockGateway } from "../test-helpers/control-ui-e2e.ts";
import {
  personalAccount,
  personalGeneration,
  publicationMethods,
  publicationOptions,
  sharedPublisher,
} from "./chat-github-publication.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Chat publication tasks" });
const parentKey = "agent:main:dashboard:publication-parent";

function publicationTask(index: number, status: "published" | "failed" | "needs_confirmation") {
  const branch = `openclaw/change-${index}`;
  const requestId = `8c698e8a-bdc7-4927-a0f2-${String(index).padStart(12, "0")}`;
  const row = {
    key: `agent:main:dashboard:publication-${index}`,
    sessionId: `publication-${index}`,
    kind: "direct",
    classification: "github-publication",
    createdSurface: "github-publication",
    parentSessionKey: parentKey,
    spawnedBy: parentKey,
    status: "done",
    hasActiveRun: false,
    updatedAt: Date.now(),
    worktree: { id: `worktree-${index}`, branch, repoRoot: "/synthetic/repository" },
  } satisfies GatewaySessionRow;
  const repository = "synthetic/publication-demo";
  const options =
    status === "needs_confirmation"
      ? {
          pendingPersonal: {
            result: {
              requestId,
              publisher: { source: "personal", ...personalAccount },
              status,
              message: "Review the publication.",
            },
            confirmation: {
              account: personalAccount,
              generation: personalGeneration,
              requestDigest: "a".repeat(64),
              pushRepository: repository,
              repository,
              branch,
              baseBranch: "main",
              sourceHeadCommit: "1".repeat(40),
              workspaceTree: "3".repeat(40),
            },
          },
        }
      : {
          latestShared: {
            result: {
              requestId,
              publisher: sharedPublisher,
              status,
              ...(status === "published"
                ? {
                    url: `https://github.com/${repository}/pull/${index}`,
                    repository,
                    branch,
                    headCommit: "1".repeat(40),
                  }
                : {
                    code: "push_rejected",
                    message: "GitHub rejected the push.",
                    nextAction: "Update the branch and publish again.",
                  }),
            },
            confirmation: null,
          },
        };
  return { row, options: { ...publicationOptions, ...options } };
}

suite.define(() => {
  it("shows only unfinished publications, named and capped", async () => {
    await suite.withPage(
      { viewport: { width: 1180, height: 1000 }, locale: "en-US", serviceWorkers: "block" },
      async ({ page }) => {
        const tasks = [
          ...Array.from({ length: 17 }, (_, index) => publicationTask(index + 1, "published")),
          ...Array.from({ length: 4 }, (_, index) => publicationTask(index + 18, "failed")),
          publicationTask(22, "needs_confirmation"),
        ];
        const parent = {
          key: parentKey,
          sessionId: "publication-parent",
          kind: "direct",
          label: "Publish the fixes",
          status: "done",
          hasActiveRun: false,
          updatedAt: Date.now(),
          childSessions: tasks.map(({ row }) => row.key),
        } satisfies GatewaySessionRow;
        await installMockGateway(page, {
          sessionKey: parentKey,
          sessions: [parent, ...tasks.map(({ row }) => row)],
          communityInvite: false,
          featureMethods: publicationMethods,
          historyMessages: [{ role: "assistant", content: "The fixes are published." }],
          methodResponses: {
            "sessions.github.options": {
              cases: [
                ...tasks.map(({ row, options }) => ({
                  match: { sessionKey: row.key },
                  response: options,
                })),
                { match: { sessionKey: parentKey }, response: publicationOptions },
              ],
            },
          },
        });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, parentKey));

        const rows = page.locator("[data-publication-task]");
        const confirm = page.getByRole("button", { name: "Publish as @alice-tools" });
        await confirm.waitFor();
        const capture = async (name: string) => {
          if (process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR) {
            const composer = page.locator(".agent-chat__input");
            const body = page.locator("body");
            const frame = await takeControlUiScreenshotFrame(page, body, [composer], {
              animations: "disabled",
            });
            await writeFile(path.join(suite.artifactDir, name), frame.png);
          }
        };
        await capture("publication-tasks.png");
        await expect.poll(() => rows.count()).toBe(3);
        expect(await rows.locator(".chat-pr__branch").allTextContents()).toEqual([
          "openclaw/change-22",
          "openclaw/change-18",
          "openclaw/change-19",
        ]);
        await page.getByRole("button", { name: "+2 more", exact: true }).click();
        await expect.poll(() => rows.count()).toBe(5);
        expect(await rows.getByRole("link", { name: "Open PR" }).count()).toBe(0);
        await page.getByRole("button", { name: "Show less", exact: true }).click();
        await expect.poll(() => rows.count()).toBe(3);
        await page.setViewportSize({ width: 390, height: 844 });
        await page.getByText("openclaw/change-18", { exact: true }).waitFor();
        await capture("publication-tasks-mobile.png");
      },
    );
  });
});
