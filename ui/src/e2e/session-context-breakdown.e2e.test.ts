import path from "node:path";
import { expect, it } from "vitest";
import type { SessionSystemPromptReport } from "../../../src/config/sessions/session-system-prompt-report.js";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { waitForControlUiFrameLayout } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  controlUiSessionUrl,
  defaultControlUiFeatureMethods,
  installMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { closeChatDetails, openChatDetails } from "./chat-details.test-support.ts";
import { dockChatSidePanel } from "./chat-side-panel.test-support.ts";
import { controlUiE2eBuiltModuleRequest } from "./control-ui-built-module.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({ name: "Sidebar context breakdown" });
const sessionKey = "agent:main:context-breakdown";
const workspaceFile = (
  filePath: string,
  rootPath: string,
  kind: "agent-workspace" | "execution-project",
  chars: number,
) => ({
  name: filePath.split("/").at(-1)!,
  path: filePath,
  origin: { kind, rootPath },
  missing: false,
  rawChars: chars,
  injectedChars: chars,
  truncated: false,
});
const report: SessionSystemPromptReport = {
  source: "run",
  generatedAt: 1,
  sessionId: "context-instance",
  sessionKey,
  workspaceDir: "/projects/openclaw",
  systemPrompt: { chars: 40000, projectContextChars: 16000, nonProjectContextChars: 24000 },
  injectedWorkspaceFiles: [
    workspaceFile("/workspace/AGENTS.md", "/workspace", "agent-workspace", 12000),
    workspaceFile("/workspace/USER.md", "/workspace", "agent-workspace", 2000),
    workspaceFile("/projects/openclaw/AGENTS.md", "/projects/openclaw", "execution-project", 2000),
  ],
  skills: {
    promptChars: 8000,
    entries: Array.from({ length: 98 }, (_, index) => ({
      name: index === 0 ? "code-review" : `project-skill-${index + 1}`,
      blockChars: index < 62 ? 82 : 81,
    })),
  },
  tools: {
    listChars: 0,
    schemaChars: 12000,
    entries: [
      { name: "exec", source: "openclaw", summaryChars: 800, schemaChars: 8000 },
      {
        name: "read_docs",
        source: "mcp",
        serverName: "Docs",
        summaryChars: 100,
        schemaChars: 4000,
      },
    ],
    deferred: {
      schemaChars: 30000,
      entries: [{ name: "search_docs", source: "mcp", serverName: "Docs", schemaChars: 30000 }],
    },
  },
};

suite.define(() => {
  it("opens a report-only context inspector from the composer without implying zero occupancy", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 1000 } }, async ({ page }) => {
      const gateway = await installMockGateway(page, {
        featureMethods: [...defaultControlUiFeatureMethods, "sessions.usage"],
        sessionKey,
        sessions: [
          {
            key: sessionKey,
            sessionId: "context-instance",
            kind: "direct",
            label: "Context breakdown",
            model: "demo-model",
            modelProvider: "example",
          },
        ],
        agentModel: "example/demo-model",
        historyMessages: [{ role: "assistant", content: "A context report is available." }],
        methodResponses: {
          "sessions.usage": {
            sessions: [{ key: sessionKey, sessionId: "context-instance", contextWeight: report }],
          },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      await gateway.waitForRequest("sessions.messages.subscribe");
      const trigger = page.locator(".context-ring").filter({ visible: true });
      await trigger.click();
      expect(await trigger.locator(".context-ring__track").getAttribute("stroke-dasharray")).toBe(
        "2 2",
      );
      expect(await trigger.locator(".context-ring__fill").count()).toBe(0);
      const summary = page.locator(".context-usage__popover").filter({ visible: true });
      await summary
        .getByRole("status")
        .getByText("Context-window usage is unavailable for this run.")
        .waitFor();
      expect(await summary.getByRole("button", { name: "Compact", exact: true }).count()).toBe(0);
      expect(await gateway.getRequests("sessions.usage")).toHaveLength(0);
      const artifacts = createControlUiE2eArtifactDir("composer-report-only-context");
      await summary.screenshot({ path: path.join(artifacts, "composer.png") });

      await summary.getByRole("button", { name: "View context", exact: true }).click();
      const inspector = page.locator("openclaw-chat-context-panel .chat-context-panel");
      await inspector.getByText("Messages & other", { exact: true }).waitFor();
      expect(await inspector.getByRole("meter").count()).toBe(0);
      expect(await gateway.getRequests("sessions.usage")).toHaveLength(1);
      await inspector.screenshot({ path: path.join(artifacts, "inspector.png") });
    });
  });

  it("compacts from the composer popover and shows the result without closing it", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 1000 } }, async ({ page }) => {
      const session = {
        key: sessionKey,
        sessionId: "context-instance",
        kind: "direct" as const,
        label: "Context breakdown",
        model: "demo-model",
        modelProvider: "example",
        contextTokens: 100000,
        totalTokens: 95000,
        totalTokensFresh: true,
      };
      const gateway = await installMockGateway(page, {
        sessionKey,
        sessions: [session],
        agentModel: "example/demo-model",
        models: [
          { id: "demo-model", provider: "example", name: "Demo model", contextWindow: 100000 },
        ],
        historyMessages: [{ role: "assistant", content: "Ready when you are." }],
        methodResponses: {
          "sessions.usage": {
            sessions: [{ key: sessionKey, sessionId: "context-instance", contextWeight: report }],
          },
        },
      });
      const breakdown = Promise.withResolvers<void>();
      await page.route(/\/chat-context-breakdown(?:-[^/]+\.js|\.tsx)(?:\?.*)?$/, async (route) => {
        await breakdown.promise;
        await route.continue();
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      await gateway.waitForRequest("sessions.messages.subscribe");
      const draft = page
        .locator(".agent-chat__composer-combobox > textarea")
        .filter({ visible: true });
      await draft.fill("Keep this unsent draft");
      await page.locator(".context-ring").filter({ visible: true }).click();
      const summary = page.locator(".context-usage__popover").filter({ visible: true });
      const compactButton = summary.locator(".context-usage__actions .chat-context__compact");
      await summary.getByRole("button", { name: "Compact", exact: true }).waitFor();
      expect(await compactButton.getAttribute("class")).not.toContain(
        "chat-context__compact--high",
      );

      const beforeCompact = await gateway.deferNext("sessions.compact", { key: sessionKey });
      await compactButton.click();
      const compact = await gateway.waitForRequest("sessions.compact", {
        after: beforeCompact,
        match: { key: sessionKey },
      });
      expect(compact.params).toMatchObject({ key: sessionKey });
      const compacting = summary.getByRole("button", { name: "Compacting", exact: true });
      await compacting.waitFor();
      expect(await compacting.isDisabled()).toBe(true);
      expect(await draft.inputValue()).toBe("Keep this unsent draft");
      breakdown.resolve();
      await summary.getByText("Messages & other", { exact: true }).waitFor();
      expect(await compactButton.getAttribute("aria-busy")).toBe("true");
      expect(await compactButton.isDisabled()).toBe(true);

      const compacted = { ...session, totalTokens: 21000, updatedAt: 2 };
      await gateway.setSessionsListResponse({ sessions: [compacted] });
      await gateway.resolveDeferred(
        "sessions.compact",
        { ok: true, compacted: true },
        { match: { key: sessionKey } },
      );
      await gateway.emitGatewayEvent("sessions.changed", {
        ...compacted,
        sessionKey,
        reason: "compact",
      });
      await expect
        .poll(() => summary.locator(".context-usage__context-value").textContent())
        .toContain("21%");
      await summary.getByRole("button", { name: "Compact", exact: true }).waitFor();
      expect(await summary.isVisible()).toBe(true);
      expect(await draft.inputValue()).toBe("Keep this unsent draft");
    });
  });

  it("separates the latest run's cost from the session's lifetime total", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 1000 } }, async ({ page }) => {
      const session = {
        key: sessionKey,
        sessionId: "context-instance",
        kind: "direct" as const,
        label: "Context breakdown",
        model: "demo-model",
        modelProvider: "example",
        contextTokens: 1000000,
        totalTokens: 534677,
        totalTokensFresh: true,
        inputTokens: 4,
        outputTokens: 9,
        estimatedCostUsd: 0.116,
      };
      const usageRow = (totalCost: number, extra: object = {}) => ({
        key: sessionKey,
        sessionId: "context-instance",
        contextWeight: report,
        usage: {
          totalCost,
          missingCostEntries: 0,
          input: 40_000,
          output: 55_000,
          cacheRead: 8_800_000,
          cacheWrite: 160_000,
        },
        ...extra,
      });
      const gateway = await installMockGateway(page, {
        featureMethods: [...defaultControlUiFeatureMethods, "sessions.usage"],
        sessionKey,
        sessions: [session],
        agentModel: "example/demo-model",
        models: [
          { id: "demo-model", provider: "example", name: "Demo model", contextWindow: 1000000 },
        ],
        historyMessages: [
          { role: "user", content: "Summarize the plan." },
          {
            role: "assistant",
            content: [{ type: "toolCall", id: "call-1", name: "read", arguments: {} }],
            usage: { input: 3, output: 4, cacheRead: 260_000, cacheWrite: 2_000 },
            cost: { input: 0.02, output: 0.01, cacheRead: 0.02, cacheWrite: 0.001 },
          },
          {
            role: "toolResult",
            toolCallId: "call-1",
            toolName: "read",
            content: [{ type: "text", text: "ok" }],
          },
          {
            role: "assistant",
            content: "Ready when you are.",
            usage: { input: 1, output: 5, cacheRead: 270_000, cacheWrite: 0 },
            cost: { input: 0.025, output: 0.02, cacheRead: 0.02, cacheWrite: 0 },
          },
        ],
        methodResponses: { "sessions.usage": { sessions: [usageRow(99.14)] } },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      await gateway.waitForRequest("sessions.messages.subscribe");
      await page.locator(".context-ring").filter({ visible: true }).click();
      const summary = page.locator(".context-usage__popover").filter({ visible: true });
      const total = summary.locator('[data-chat-session-cost="true"]');
      await total.waitFor();
      await summary.screenshot({
        path: path.join(createControlUiE2eArtifactDir("session-total-cost"), "popover.png"),
      });
      const latest = summary.locator('[data-chat-usage-row="run"]');
      expect(await latest.textContent()).toMatch(/Latest run\s*99\.62%\s*\$0\.116/);
      const costBreakdown = latest.locator('[role="cell"][title]');
      const costTitle = await costBreakdown.getAttribute("title");
      for (const amount of ["$0.045", "$0.03", "$0.04", "$0.001"]) {
        expect(costTitle).toContain(amount);
      }
      expect(await latest.locator('[role="rowheader"]').getAttribute("title")).toBe(
        "In (excluding reported cache) 4 · Out 9",
      );
      await expect.poll(() => total.textContent()).toMatch(/Session total\s*97\.77%\s*\$99\.14/);
      expect(await total.locator('[role="rowheader"]').getAttribute("title")).toBe(
        "In 40k · Out 55k",
      );
      const request = await gateway.waitForRequest("sessions.usage");
      expect(request.params).toMatchObject({ key: sessionKey, range: "all", groupBy: "instance" });
      expect(request.params).not.toHaveProperty("startDate");

      await gateway.setMethodResponse("sessions.usage", {
        sessions: [usageRow(99.31, { computing: true })],
      });
      const next = { ...session, totalTokens: 536000, estimatedCostUsd: 0.17, updatedAt: 2 };
      await gateway.setSessionsListResponse({ sessions: [next] });
      await gateway.emitGatewayEvent("sessions.changed", { ...next, sessionKey });
      await expect.poll(() => total.textContent()).toMatch(/≥\s*\$99\.31/);
      expect(await latest.textContent()).toContain("$0.17");
      expect(await costBreakdown.count()).toBe(0);
    });
  });

  it("keeps each usage row on one line with an unpriced run and a large session total", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 1000 } }, async ({ page }) => {
      const session = {
        key: sessionKey,
        sessionId: "context-instance",
        kind: "direct" as const,
        label: "Context breakdown",
        model: "demo-model",
        modelProvider: "example",
        contextTokens: 258_400,
        totalTokens: 482_500,
        totalTokensFresh: true,
        inputTokens: 10,
        outputTokens: 10_400,
        promptCacheExpiresAt: Date.now() + 26 * 3_600_000,
      };
      const gateway = await installMockGateway(page, {
        featureMethods: [...defaultControlUiFeatureMethods, "sessions.usage"],
        sessionKey,
        sessions: [session],
        agentModel: "example/demo-model",
        models: [
          { id: "demo-model", provider: "example", name: "Demo model", contextWindow: 258_400 },
        ],
        historyMessages: [
          { role: "user", content: "Keep going." },
          {
            role: "assistant",
            content: "Done.",
            usage: { input: 10, output: 10_400, cacheRead: 90, cacheWrite: 0 },
          },
        ],
        methodResponses: {
          "sessions.usage": {
            sessions: [
              {
                key: sessionKey,
                sessionId: "context-instance",
                contextWeight: report,
                usage: {
                  totalCost: 3_585.73,
                  missingCostEntries: 12,
                  input: 8_650_000,
                  cacheRead: 91_350_000,
                  cacheWrite: 0,
                },
              },
            ],
          },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      await gateway.waitForRequest("sessions.messages.subscribe");
      await page.locator(".context-ring").filter({ visible: true }).click();
      const summary = page.locator(".context-usage__popover").filter({ visible: true });
      const total = summary.locator('[data-chat-session-cost="true"]');
      await total.waitFor();
      await summary.screenshot({
        path: path.join(createControlUiE2eArtifactDir("usage-rows-one-line"), "popover.png"),
      });
      const run = summary.locator('[data-chat-usage-row="run"]');
      expect(await run.textContent()).toMatch(/Latest run\s*90\.00%\s*—/);
      expect(await run.locator('[role="rowheader"]').getAttribute("title")).toBe(
        "In (excluding reported cache) 10 · Out 10.4k",
      );
      expect(await total.textContent()).toMatch(/Session total\s*91\.35%\s*≥ \$3,585\.73/);
      const cacheRow = summary.locator('[data-chat-usage-row="prompt-cache"]');
      expect(await cacheRow.textContent()).toMatch(/^Prompt cache\s*warm until \S/);
      const usage = summary.locator(".context-usage__usage");
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await waitForControlUiFrameLayout([usage]);
      const [runCells, totalCells, cacheCells] = await usage.evaluate((element) => {
        const cells = (selector: string) =>
          Array.from(element.querySelector(selector)!.children, (node) => {
            const box = node.getBoundingClientRect();
            return { top: Math.round(box.top), right: Math.round(box.right), height: box.height };
          });
        return [
          cells('[data-chat-usage-row="run"]'),
          cells('[data-chat-session-cost="true"]'),
          cells('[data-chat-usage-row="prompt-cache"]'),
        ] as const;
      });
      for (const row of [runCells, totalCells]) {
        expect(new Set(row.map((cell) => cell.top)).size).toBe(1);
        expect(Math.max(...row.map((cell) => cell.height))).toBe(24);
      }
      expect(runCells.slice(1).map((cell) => cell.right)).toEqual(
        totalCells.slice(1).map((cell) => cell.right),
      );
      expect(cacheCells.at(-1)!.right).toBe(totalCells.at(-1)!.right);
      const cacheColumnSlack = await usage.evaluate((table) => {
        const column = [
          ...table.querySelectorAll(
            ".context-usage__usage-row > :nth-child(2):not(.context-usage__cache)",
          ),
        ];
        const textWidth = (node: Element) => {
          const range = document.createRange();
          range.selectNodeContents(node);
          return range.getBoundingClientRect().width;
        };
        return column.at(-1)!.getBoundingClientRect().width - Math.max(...column.map(textWidth));
      });
      expect(cacheColumnSlack).toBeLessThan(1);
      await page.getByRole("button", { name: "View context", exact: true }).click();
      const latest = page.locator(".chat-context-page__latest");
      await expect
        .poll(() => latest.textContent())
        .toMatch(/Latest run\s*In \(excluding reported cache\)\s+10\s*·\s*Out\s+10\.4k$/);
      await latest.screenshot({
        path: path.join(
          createControlUiE2eArtifactDir("context-input-measured-cache"),
          "latest.png",
        ),
      });
    });
  });

  it("keeps the session cache rate when the latest run has no cache split", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 1000 } }, async ({ page }) => {
      const session = {
        key: sessionKey,
        sessionId: "context-instance",
        kind: "direct" as const,
        label: "Context breakdown",
        model: "demo-model",
        modelProvider: "example",
        contextTokens: 100_000,
        totalTokens: 20_000,
        totalTokensFresh: true,
        inputTokens: 1_000,
        outputTokens: 10,
        estimatedCostUsd: 0.01,
      };
      const gateway = await installMockGateway(page, {
        featureMethods: [...defaultControlUiFeatureMethods, "sessions.usage"],
        sessionKey,
        sessions: [session],
        agentModel: "example/demo-model",
        models: [
          { id: "demo-model", provider: "example", name: "Demo model", contextWindow: 100_000 },
        ],
        historyMessages: [
          { role: "user", content: "Hi." },
          {
            role: "assistant",
            content: "Hello.",
            usage: {
              input: 1_000,
              output: 10,
              cacheRead: 0,
              cacheWrite: 0,
              cacheTelemetry: { state: "unavailable" },
            },
          },
        ],
        methodResponses: {
          "sessions.usage": {
            sessions: [
              {
                key: sessionKey,
                sessionId: "context-instance",
                contextWeight: report,
                usage: {
                  totalCost: 1.5,
                  missingCostEntries: 0,
                  input: 2_000,
                  output: 40,
                  cacheRead: 3_000,
                  cacheWrite: 0,
                  cacheUnmeasuredInput: 1_000,
                },
              },
            ],
          },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      await gateway.waitForRequest("sessions.messages.subscribe");
      await page.locator(".context-ring").filter({ visible: true }).click();
      const summary = page.locator(".context-usage__popover").filter({ visible: true });
      const total = summary.locator('[data-chat-session-cost="true"]');
      await total.waitFor();
      expect(await total.textContent()).toMatch(/Session total\s*75\.00%\s*\$1\.50/);
      expect(await summary.locator('[data-chat-usage-row="run"]').textContent()).toMatch(
        /Latest run\s*—\s*\$0\.01/,
      );
      await page.getByRole("button", { name: "View context", exact: true }).click();
      const latest = page.locator(".chat-context-page__latest");
      await expect
        .poll(() => latest.textContent())
        .toMatch(/Latest run\s*In \(excluding reported cache\)\s+1k\s*·\s*Out\s+10$/);
      await latest.screenshot({
        path: path.join(
          createControlUiE2eArtifactDir("context-input-unmeasured-cache"),
          "latest.png",
        ),
      });
    });
  });

  it("opens Messages & other into the steps that grew the context", async () => {
    await suite.withPage({ viewport: { width: 1440, height: 1000 } }, async ({ page }) => {
      const call = (id: string, name: string, args: Record<string, string>) => ({
        type: "toolCall",
        id,
        name,
        arguments: args,
      });
      const step = (promptTokens: number, content: unknown) => ({
        role: "assistant",
        content,
        usage: {
          input: promptTokens,
          output: 0,
          contextUsage: { state: "available", promptTokens, totalTokens: promptTokens },
        },
      });
      const result = (toolCallId: string, toolName: string) => ({
        role: "toolResult",
        toolCallId,
        toolName,
        content: [{ type: "text", text: "Loaded." }],
      });
      await installMockGateway(page, {
        featureMethods: [...defaultControlUiFeatureMethods, "sessions.usage"],
        sessionKey,
        sessions: [
          {
            key: sessionKey,
            sessionId: "context-instance",
            kind: "direct",
            label: "Support ticket review",
            model: "demo-model",
            modelProvider: "example",
            contextTokens: 100000,
            totalTokens: 50000,
            totalTokensFresh: true,
          },
        ],
        agentModel: "example/demo-model",
        models: [
          { id: "demo-model", provider: "example", name: "Demo model", contextWindow: 100000 },
        ],
        historyMessages: [
          { role: "user", content: "Check the release status." },
          step(9000, [call("status", "exec", { command: "git status" })]),
          result("status", "exec"),
          step(9500, "The tree is clean."),
          { role: "user", content: "Draft replies to the three most upset customers." },
          step(12000, [call("tickets", "read", { path: "exports/tickets-q3.csv" })]),
          result("tickets", "read"),
          step(30400, [
            call("refunds", "web_fetch", { url: "https://help.example.com/refunds" }),
            call("delays", "web_fetch", { url: "https://help.example.com/shipping-delays" }),
          ]),
          result("refunds", "web_fetch"),
          result("delays", "web_fetch"),
          step(39200, "Here are the drafts. I have not sent anything."),
        ],
        methodResponses: {
          "sessions.usage": {
            sessions: [{ key: sessionKey, sessionId: "context-instance", contextWeight: report }],
          },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      await page.locator(".context-ring").filter({ visible: true }).click();
      await page.getByRole("button", { name: "View context", exact: true }).click();
      const context = page.locator("openclaw-chat-context-panel .chat-context-panel");
      await context.locator('[data-context-category="messages"]').click();
      const steps = context.locator('[data-context-section="messages"]');
      await steps.getByText("Since your last message", { exact: true }).waitFor();
      expect(await steps.locator(".chat-context__entry").allInnerTexts()).toEqual([
        "Read tickets-q3.csv\n18.4k",
        "Fetched https://help.example.com/refunds and 1 more\n8.8k",
        "Ran git status\n500",
      ]);
      await steps.getByText("Earlier in this chat", { exact: true }).waitFor();
      await page
        .locator(".chat-activity-group__summary", { hasText: "Read files, fetched pages" })
        .click();
      await page
        .locator(".chat-tool-row", { hasText: "tickets-q3.csv" })
        .click({ position: { x: 6, y: 10 } });
      await page.getByText("Added ~18.4k to the context", { exact: false }).waitFor();
    });
  });

  it.each([
    { width: 1440, height: 1000, mode: "dark" as const },
    { width: 390, height: 844, mode: "light" as const },
  ])("shows a scoped, non-overlapping breakdown ($width px)", async ({ width, height, mode }) => {
    await suite.withPage({ viewport: { width, height }, colorScheme: mode }, async ({ page }) => {
      const breakdownModule = controlUiE2eBuiltModuleRequest(
        "ui/src/pages/chat/components/chat-context-breakdown.tsx",
      );
      const breakdownRequests: string[] = [];
      page.on("request", (request) => {
        if (breakdownModule.test(request.url())) {
          breakdownRequests.push(request.url());
        }
      });
      const gateway = await installMockGateway(page, {
        featureMethods: [...defaultControlUiFeatureMethods, "sessions.usage"],
        sessionKey,
        sessions: [
          {
            key: sessionKey,
            sessionId: "context-instance",
            kind: "direct",
            label: "Context breakdown",
            worktree: {
              id: "context-breakdown",
              branch: "feature/context-breakdown",
              repoRoot: "/workspace/openclaw",
            },
            model: "demo-model",
            modelProvider: "example",
            contextTokens: 100000,
            totalTokens: 50000,
            totalTokensFresh: true,
          },
        ],
        agentModel: "example/demo-model",
        models: [
          { id: "demo-model", provider: "example", name: "Demo model", contextWindow: 100000 },
        ],
        historyMessages: [
          {
            role: "assistant",
            content:
              "The context inspector separates conversation, workspace memory, skills, and tools.",
          },
        ],
        methodResponses: {
          "sessions.compact": { ok: true, compacted: true },
          "sessions.usage": {
            sessions: [{ key: sessionKey, sessionId: "context-instance", contextWeight: report }],
          },
          "cron.list": {
            jobs: [],
            snapshotRevision: "empty",
            offset: 0,
            limit: 50,
            total: 0,
            hasMore: false,
            nextOffset: null,
          },
        },
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      await gateway.waitForRequest("sessions.messages.subscribe");
      const details = await openChatDetails(page);
      expect(
        await page
          .locator(".context-usage__popover, openclaw-chat-context-panel")
          .filter({ visible: true })
          .count(),
      ).toBe(0);
      expect(await gateway.getRequests("sessions.usage")).toHaveLength(0);
      expect(
        await details
          .locator('[data-details-group="context"], [data-details-destination="context"]')
          .count(),
      ).toBe(0);
      await closeChatDetails(page);
      if (width <= 900) {
        await page
          .locator(".agent-chat__composer-combobox > textarea")
          .filter({ visible: true })
          .click();
      }
      await page.locator(".context-ring").filter({ visible: true }).click();
      const summary = page.locator(".context-usage__popover").filter({ visible: true });
      await summary.locator('[data-context-category="files"]').waitFor();
      expect(await summary.locator("[data-context-category]").count()).toBe(5);
      expect(await summary.getByRole("button", { name: "Refresh", exact: true }).count()).toBe(0);
      expect(await summary.getByRole("button", { name: "Compact", exact: true }).count()).toBe(1);
      expect(await summary.locator("button[data-context-category]").count()).toBe(0);
      const summarySegments = await summary
        .locator(".chat-context__segment")
        .evaluateAll((segments) => segments.map((segment) => segment.getAttribute("style")));
      expect(summarySegments).toHaveLength(5);
      await summary.getByRole("button", { name: "View context", exact: true }).click();
      await summary.waitFor({ state: "hidden" });
      const panel = page.locator("openclaw-chat-context-panel");
      const context = panel.locator(".chat-context-panel");
      await context.locator('[data-context-category="files"]').click();
      await context
        .locator('[data-context-section="files"] .chat-context__entry')
        .first()
        .waitFor();
      expect(await context.getByRole("meter").getAttribute("aria-valuenow")).toBe("50000");
      expect(await context.getByRole("meter").getAttribute("aria-valuemax")).toBe("100000");
      expect(
        await context
          .locator(".chat-context__segment")
          .evaluateAll((segments) => segments.map((segment) => segment.getAttribute("style"))),
      ).toEqual(summarySegments);
      expect((await gateway.getRequests("sessions.usage")).length).toBe(1);
      expect(await context.getByRole("button", { name: "Back", exact: true }).count()).toBe(0);
      expect(breakdownRequests).toHaveLength(1);
      const request = await gateway.waitForRequest("sessions.usage");
      expect(request.params).toMatchObject({
        key: sessionKey,
        includeContextWeight: true,
        limit: 1,
      });
      await expect
        .poll(() => context.locator('[data-context-category="system"]').textContent())
        .toContain("4k");
      await expect
        .poll(() => context.locator('[data-context-category="messages"]').textContent())
        .toContain("36.8k");
      await context.locator('[title="/workspace/AGENTS.md"]').waitFor();
      expect(
        await context.locator('[data-context-section="files"] .chat-context__entry').count(),
      ).toBe(3);
      await context.getByText("Agent workspace", { exact: true }).waitFor();
      await context.getByText("Project · openclaw", { exact: true }).waitFor();
      await context.locator('[title="/projects/openclaw/AGENTS.md"]').waitFor();
      await context.locator('[data-context-details="deferred"]').waitFor();
      await context.getByRole("button", { name: "Compact", exact: true }).waitFor();
      await context.locator('[title="/workspace/AGENTS.md"]').scrollIntoViewIfNeeded();
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await waitForControlUiFrameLayout([context]);
      expect(await context.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
        true,
      );
      await context.locator('[data-context-category="tools"]').click();
      expect(await context.locator('[data-context-section="files"]').count()).toBe(0);
      await context.getByText("System tools", { exact: true }).waitFor();
      await context
        .locator('[data-context-section="tools"]')
        .getByText("MCP tools · Docs", { exact: true })
        .waitFor();
      await context.locator('[data-context-category="skills"]').click();
      expect(await context.locator('[data-context-section="tools"]').count()).toBe(0);
      expect(
        await context.locator('[data-context-section="skills"] .chat-context__entry').count(),
      ).toBe(8);
      await context.getByRole("button", { name: "Show all 98", exact: true }).click();
      expect(
        await context.locator('[data-context-section="skills"] .chat-context__entry').count(),
      ).toBe(98);
      expect(
        await context
          .locator(".chat-context__accordion")
          .evaluateAll((lists) =>
            lists.every((list) => !["auto", "scroll"].includes(getComputedStyle(list).overflowY)),
          ),
      ).toBe(true);
      const finalSkill = context.getByText("project-skill-98", { exact: true });
      const header = context.locator(".chat-context-page__header");
      await waitForControlUiFrameLayout([context]);
      const headerTop = (await header.boundingBox())!.y;
      await finalSkill.scrollIntoViewIfNeeded();
      expect((await header.boundingBox())!.y).toBeCloseTo(headerTop, 0);
      expect(await finalSkill.isVisible()).toBe(true);
      expect(
        await context
          .locator(".chat-context-panel__scroll")
          .evaluate((element) => element.scrollTop),
      ).toBeGreaterThan(0);
      if (width > 900) {
        const sideHeader = page.locator('[data-region-header="side"]');
        await sideHeader.getByRole("button", { name: "New tab", exact: true }).click();
        await page.locator(".side-panel-launcher").waitFor();
        await sideHeader.getByRole("button", { name: "Close New tab", exact: true }).click();
        await finalSkill.waitFor();
        expect(
          await finalSkill.evaluate((element) => {
            const row = element.getBoundingClientRect();
            const viewport = element
              .closest(".chat-context-panel__scroll")!
              .getBoundingClientRect();
            return row.top >= viewport.top && row.bottom <= viewport.bottom;
          }),
        ).toBe(true);
      }
      await context.locator('[data-context-details="deferred"]').click();
      await context.getByText("search_docs", { exact: true }).waitFor();
      expect(await context.locator('[data-context-category="tools"]').textContent()).toContain(
        "3.2k",
      );
      if (width > 900) {
        const draft = page.locator(
          'openclaw-chat-pane[aria-hidden="false"] .agent-chat__composer-combobox > textarea',
        );
        await draft.fill("Keep this unsent draft");
        const beforeCompact = await gateway.deferNext("sessions.compact", { key: sessionKey });
        const compactButton = context.getByRole("button", { name: "Compact", exact: true });
        await compactButton.click();
        const compact = await gateway.waitForRequest("sessions.compact", {
          after: beforeCompact,
          match: { key: sessionKey },
        });
        expect(compact.params).toMatchObject({ key: sessionKey });
        const compacting = context.getByRole("button", { name: "Compacting", exact: true });
        await compacting.waitFor();
        expect(await compacting.isDisabled()).toBe(true);
        expect(await draft.inputValue()).toBe("Keep this unsent draft");
        await gateway.resolveDeferred(
          "sessions.compact",
          { ok: true, compacted: true },
          { match: { key: sessionKey } },
        );
        await compactButton.waitFor();
        expect(await draft.inputValue()).toBe("Keep this unsent draft");
        await gateway.setMethodResponse("sessions.usage", { sessions: [] });
        const refreshButton = context.getByRole("button", { name: "Refresh", exact: true });
        await refreshButton.click();
        await context.getByText("No matching context report.", { exact: false }).waitFor();
        expect(await context.getByRole("meter").getAttribute("aria-valuenow")).toBe("50000");
        expect(await context.getByRole("meter").getAttribute("aria-valuemax")).toBe("100000");
        expect(await context.locator("[data-context-category]").count()).toBe(0);
        expect(await refreshButton.isEnabled()).toBe(true);
        expect(await compactButton.isEnabled()).toBe(true);
        const nativeReport: SessionSystemPromptReport = {
          ...report,
          injectedWorkspaceFiles: [
            {
              name: "AGENTS.md",
              path: "/workspace/AGENTS.md",
              missing: false,
              rawChars: 16000,
              injectionStatus: "native_unverified",
              injectedChars: null,
              truncated: null,
            },
          ],
        };
        await gateway.setMethodResponse("sessions.usage", {
          sessions: [
            { key: sessionKey, sessionId: "context-instance", contextWeight: nativeReport },
          ],
        });
        await gateway.emitGatewayEvent("sessions.changed", {
          sessionKey,
          key: sessionKey,
          sessionId: "context-instance",
          reason: "patch",
          model: "demo-model",
          modelProvider: "example",
          contextTokens: 100000,
          totalTokens: 50001,
          totalTokensFresh: true,
          updatedAt: 2,
        });
        await context.locator('[data-context-category="files"]').click();
        await context
          .locator('[data-context-section="files"] .chat-context__entry')
          .first()
          .waitFor();
        await context.locator('[title="Unverified"]').first().waitFor();
        await expect
          .poll(() => context.locator('[data-context-category="messages"]').textContent())
          .toContain("—");
        await page.setViewportSize({ width: 1440, height: 450 });
        await dockChatSidePanel(page, "bottom");
        await page.locator(".sidebar-region").evaluate(async (element) => {
          const animations = element
            .getAnimations({ subtree: true })
            .filter(
              (animation) =>
                animation.playState === "running" &&
                Number.isFinite(animation.effect?.getComputedTiming().endTime),
            );
          await Promise.all(
            animations.map((animation) => animation.finished.catch(() => undefined)),
          );
        });
        expect((await panel.boundingBox())!.height).toBeLessThanOrEqual(320);
        const deferred = context.locator('[data-context-details="deferred"]');
        await deferred.scrollIntoViewIfNeeded();
        const panelBounds = (await panel.boundingBox())!;
        const rowBounds = (await deferred.boundingBox())!;
        expect(rowBounds.y).toBeGreaterThanOrEqual(panelBounds.y);
        expect(rowBounds.y + rowBounds.height).toBeLessThanOrEqual(
          panelBounds.y + panelBounds.height,
        );
        expect((await header.boundingBox())!.y).toBeLessThan(panelBounds.y);
        await deferred.click();
        await context.getByText("search_docs", { exact: true }).waitFor();
      }
    });
  });
});
