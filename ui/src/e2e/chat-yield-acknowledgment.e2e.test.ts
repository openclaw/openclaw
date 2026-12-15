import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import type { GatewaySessionRow } from "../api/types.ts";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  controlUiBundledSettingsStorageKey,
  controlUiSessionUrl,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { openChatDetails, closeChatDetails } from "./chat-details.test-support.ts";
import { textContent } from "./chat-flow.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import { recordedToolCall } from "./recorded-tool.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Chat yield acknowledgment" });

const REQUEST =
  "Update the docs site dependencies, the CLI dependencies and the CI action pins. Use a separate session for each, and check back when they’re ready to merge.";
const SHORT_ACK =
  "Started the docs dependency session. I’ll check back when it’s ready to merge or needs a decision from you.";
const LONG_ACK = [
  "The docs session stopped before changing anything: the lockfile on its branch is out of date, so I’ve told it to rebase onto `main` and regenerate `pnpm-lock.yaml`. Nothing has been pushed yet.",
  "Something to know before landing: the CLI update raises the minimum Node version. If that needs a release note, I’ll draft one rather than skip it.",
  "I also started sessions for the CLI and CI updates, and I’ll check back as each one is ready to merge.",
].join("\n\n");
const ANSWER =
  "The docs update is ready to merge: CI is green and the lockfile is regenerated on `7c1e2a9`. It’s waiting on your approval.";
const PRIVATE = "PRIVATE_CONTINUATION_CONTEXT";
const FIRST = "Docs site dependencies";
const SECOND = "CLI dependencies";
const THIRD = "CI action pins";

type Scenario = "one-waiting" | "three-waiting" | "resumed" | "background-job";

const parentKey = "agent:main:dependency-updates";
const runId = "parent-run";

type ChildFacts = Partial<
  Pick<
    GatewaySessionRow,
    | "status"
    | "hasActiveRun"
    | "activeRunIds"
    | "endedAt"
    | "agentStatus"
    | "subagentRunState"
    | "backgroundProcessCount"
  >
>;

function child(index: number, label: string, row: ChildFacts, now: number) {
  return {
    key: `agent:main:subagent:dependency-update-${index}`,
    sessionId: `dependency-update-${index}`,
    kind: "direct",
    classification: "subagent",
    label,
    parentSessionKey: parentKey,
    spawnedBy: parentKey,
    createdAt: now - 590_000 + index,
    startedAt: now - 590_000 + index,
    updatedAt: now - 1_000,
    ...row,
  } satisfies GatewaySessionRow;
}

function scenarioData(scenario: Scenario, now: number) {
  const yieldedAt = now - 572_000;
  const running: ChildFacts = {
    status: "running",
    hasActiveRun: true,
    activeRunIds: ["child-run"],
  };
  const done: ChildFacts = { status: "done", hasActiveRun: false, activeRunIds: [] };
  const resumed = scenario === "resumed";
  const needsInput: ChildFacts = {
    agentStatus: {
      note: "Needs a decision on the Node minimum",
      attention: "hand",
      expiresAt: now + 1_800_000,
    },
  };
  // Yielded on sessions_yield while its own background exec keeps running.
  const backgroundJob: ChildFacts = {
    ...done,
    endedAt: yieldedAt + 10_000,
    subagentRunState: "paused",
    backgroundProcessCount: 1,
  };
  const children = [
    child(
      1,
      FIRST,
      resumed
        ? { ...done, endedAt: now - 2_000 }
        : scenario === "background-job"
          ? backgroundJob
          : running,
      now,
    ),
    child(2, SECOND, { ...done, endedAt: now - 200_000, ...(!resumed && needsInput) }, now),
    child(3, THIRD, { ...done, endedAt: now - 350_000, subagentRunState: "paused" }, now),
  ].slice(0, scenario === "one-waiting" || scenario === "background-job" ? 1 : 3);
  const acknowledgment =
    scenario === "one-waiting" || scenario === "background-job" ? SHORT_ACK : LONG_ACK;
  const parent = {
    key: parentKey,
    sessionId: "dependency-updates",
    kind: "direct",
    label: "Dependency updates",
    status: "done",
    hasActiveRun: false,
    activeRunIds: [],
    hasActiveSubagentRun: !resumed,
    childSessions: children.map((row) => row.key),
    startedAt: resumed ? now - 1_500 : now - 600_000,
    endedAt: resumed ? now - 500 : yieldedAt,
    updatedAt: now - 500,
  } satisfies GatewaySessionRow;
  const spawns = children.flatMap((row, index) => [
    {
      ...recordedToolCall(`spawn-${index}`, "sessions_spawn", {
        label: row.label,
        task: `Review ${row.label}.`,
      }),
      timestamp: now - 590_000 + index * 10,
      __openclaw: { id: `spawn-call-${index}`, seq: 2 + index * 2, runId },
    },
    {
      role: "toolResult",
      toolCallId: `spawn-${index}`,
      toolName: "sessions_spawn",
      content: textContent(JSON.stringify({ status: "accepted", childSessionKey: row.key })),
      timestamp: now - 590_000 + index * 10 + 5,
      __openclaw: { id: `spawn-result-${index}`, seq: 3 + index * 2, runId },
    },
  ]);
  const history = [
    {
      role: "user",
      content: REQUEST,
      timestamp: now - 600_000,
      __openclaw: { id: "request", seq: 1, idempotencyKey: `${runId}:user` },
    },
    ...spawns,
    {
      ...recordedToolCall("handoff", "sessions_yield", { acknowledgment, message: PRIVATE }),
      stopReason: "toolUse",
      timestamp: yieldedAt - 1_000,
      __openclaw: { id: "yield-call", seq: 20, runId },
    },
    {
      role: "toolResult",
      toolCallId: "handoff",
      toolName: "sessions_yield",
      content: [
        ...textContent(JSON.stringify({ status: "yielded", acknowledgment })),
        ...(resumed ? textContent("The session will resume when its children finish.") : []),
      ],
      timestamp: yieldedAt,
      __openclaw: { id: "yield-result", seq: 21, runId },
    },
    ...(resumed
      ? [
          {
            role: "assistant",
            content: ANSWER,
            stopReason: "stop",
            timestamp: now - 1_000,
            __openclaw: { id: "answer", seq: 23, runId: "parent-resumed-run" },
          },
        ]
      : []),
  ];
  return { parent, children, history };
}

async function openScenario(page: Page, scenario: Scenario) {
  const now = Date.UTC(2026, 9, 27, 5, 30);
  await page.clock.setFixedTime(now);
  await page.addInitScript(
    ({ key }) => {
      localStorage.setItem(key, JSON.stringify({ themeMode: "light", navCollapsed: true }));
    },
    { key: controlUiBundledSettingsStorageKey(suite.server.baseUrl) },
  );
  const { parent, children, history } = scenarioData(scenario, now);
  const gateway = await installMockGateway(page, {
    sessionKey: parent.key,
    assistantName: "Roboclaw",
    sessions: [parent, ...children],
    historyMessages: history,
  });
  await page.goto(controlUiSessionUrl(suite.server.baseUrl, parent.key));
  const pane = page.locator(".chat-pane-cache__pane--active");
  const thread = pane.locator(".chat-thread");
  const prompt = thread.getByText(REQUEST, { exact: true });
  await prompt.waitFor();
  // The pane's own child query answers before the wait can name its sessions.
  await gateway.waitForRequest("sessions.list", { match: { spawnedBy: parent.key } });
  return { pane, thread, prompt };
}

/** Before/after proof only: set OPENCLAW_UI_E2E_ARTIFACT_DIR to keep the frames. */
async function capture(page: Page, scope: string, pane: Locator, targets: Locator[]) {
  const parent = process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR?.trim();
  if (!parent) {
    return;
  }
  const frame = await takeControlUiScreenshotFrame(page, pane, targets, {
    animations: "disabled",
  });
  const file = path.join(createControlUiE2eArtifactDir(scope, parent), `${scope}.png`);
  await writeFile(file, frame.png);
  console.log(`Screenshot: ${file}`);
}

async function childDetails(pane: Locator) {
  const details = await openChatDetails(pane);
  const group = details.locator('[data-details-group="subagents"]');
  const summary = group.locator(":scope > summary");
  if ((await summary.getAttribute("aria-expanded")) !== "true") {
    await summary.click();
  }
  return group.locator("button[data-subagent-session-key]");
}

const squash = (text: string | null) => text?.replace(/\s+/gu, " ").trim();

suite.define(() => {
  it("speaks a short acknowledgment and names the one session it waits on", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const { pane, thread, prompt } = await openScenario(page, "one-waiting");
      const ack = thread.getByText(SHORT_ACK, { exact: true });
      const wait = thread.locator(".chat-working-indicator__status");
      await ack.waitFor();
      await thread.locator(".chat-working-indicator").waitFor();
      await capture(page, "one-waiting", pane, [prompt, ack]);
      await thread.locator(".chat-group.assistant .chat-text").getByText(SHORT_ACK).waitFor();
      expect(await thread.locator(".chat-notice").count()).toBe(0);
      await expect.poll(async () => squash(await wait.textContent())).toBe("Waiting for subagents");
      expect(await wait.locator("button[aria-expanded]").count()).toBe(0);
      const rows = await childDetails(pane);
      await rows.getByText(FIRST, { exact: true }).waitFor();
      await closeChatDetails(pane);
      expect(await thread.textContent()).not.toContain(PRIVATE);
    });
  });

  it("keeps the parent waiting while a yielded child has a background job", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const { pane, thread, prompt } = await openScenario(page, "background-job");
      const ack = thread.getByText(SHORT_ACK, { exact: true });
      const wait = thread.locator(".chat-working-indicator__status");
      await ack.waitFor();
      await wait.waitFor();
      await capture(page, "background-job", pane, [prompt, ack, wait]);
      await expect.poll(async () => squash(await wait.textContent())).toBe("Waiting for subagents");
      const rows = await childDetails(pane);
      await rows.getByText(FIRST, { exact: true }).waitFor();
    });
  });

  it("speaks a long acknowledgment and lists the sessions it waits on", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const { pane, thread, prompt } = await openScenario(page, "three-waiting");
      const lastParagraph = thread.getByText("I also started sessions for the CLI and CI updates", {
        exact: false,
      });
      await lastParagraph.waitFor();
      await thread.locator(".chat-working-indicator").waitFor();
      await capture(page, "three-waiting", pane, [prompt, lastParagraph]);
      await thread
        .locator(".chat-group.assistant .chat-text p")
        .filter({ hasText: "Something to know before landing" })
        .waitFor();
      expect(await thread.locator(".chat-notice").count()).toBe(0);
      const wait = thread.locator(".chat-working-indicator__status");
      await wait.getByText("Waiting for subagents", { exact: true }).waitFor();
      const rows = await childDetails(pane);
      for (const name of [FIRST, SECOND, THIRD]) {
        await rows.getByText(name, { exact: true }).waitFor();
      }
      expect(await rows.count()).toBe(3);
      await closeChatDetails(pane);
    });
  });

  it("keeps an annotated yield acknowledgment after resume and folds the wait into a rule", async () => {
    await suite.withPage({ viewport: { width: 1280, height: 900 } }, async ({ page }) => {
      const { pane, thread, prompt } = await openScenario(page, "resumed");
      const answer = thread.getByText("The docs update is ready to merge", { exact: false });
      await answer.waitFor();
      expect(await thread.getByText("Interrupted", { exact: true }).count()).toBe(0);
      const rule = thread.locator(".chat-handoff-resume");
      const toggle = rule.locator("button[aria-expanded]");
      // Closed after resume; it opens to the sessions the handoff waited on.
      await toggle.waitFor();
      expect(await toggle.getAttribute("aria-expanded")).toBe("false");
      await toggle.click();
      await rule.locator("li").first().waitFor();
      await capture(page, "resumed", pane, [prompt, toggle, answer]);
      await page.setViewportSize({ width: 390, height: 844 });
      await expect
        .poll(() =>
          rule.evaluate((node) => {
            const list = node.querySelector("ul");
            if (!list) {
              return false;
            }
            const items = [list, ...list.querySelectorAll(".chat-handoff-sessions__status")];
            return (
              window.innerWidth === 390 &&
              items.length === 4 &&
              items.every((item) => {
                const { left, right, width, height } = item.getBoundingClientRect();
                return (
                  item.checkVisibility({ visibilityProperty: true, opacityProperty: true }) &&
                  width > 0 &&
                  height > 0 &&
                  left >= 0 &&
                  right <= window.innerWidth
                );
              })
            );
          }),
        )
        .toBe(true);
      await page.setViewportSize({ width: 1280, height: 900 });
      await thread
        .locator(".chat-group.assistant .chat-text p")
        .filter({ hasText: "Something to know before landing" })
        .waitFor();
      // oxlint-disable-next-line unicorn/prefer-dom-node-text-content -- Verify rendered label and duration casing.
      expect(squash(await toggle.innerText())).toBe("Resumed · 9m 32s later · 3 sessions");
      expect(await toggle.getAttribute("aria-expanded")).toBe("true");
      expect((await rule.locator("li").allTextContents()).map(squash)).toEqual([
        `${THIRD} Paused`,
        `${FIRST} Done`,
        `${SECOND} Done`,
      ]);
      // A remaining paused child does not keep an already resumed parent waiting.
      expect(await thread.getByText("Waiting for subagents", { exact: true }).count()).toBe(0);
      expect(await thread.locator(".chat-notice").count()).toBe(0);
      expect(await thread.textContent()).not.toContain(PRIVATE);
      // A listed child opens its own session in place.
      await rule.locator("li a", { hasText: SECOND }).click();
      await expect
        .poll(() => new URL(page.url()).pathname)
        .toBe("/chat/main/subagent/dependency-update-2");
      await expect
        .poll(() => pane.locator(".chat-pane__session-title-text").first().textContent())
        .toBe(SECOND);
    });
    await suite.withPage({ locale: "nl" }, async ({ page }) => {
      const { thread } = await openScenario(page, "resumed");
      const rule = thread.locator(".chat-handoff-resume__rule");
      // oxlint-disable-next-line unicorn/prefer-dom-node-text-content -- Verify rendered duration casing.
      expect(await rule.innerText()).toContain("9 m 32 s");
    });
  });
});
