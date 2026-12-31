/* @vitest-environment jsdom */

import { getByRole } from "@solidjs/testing-library";
import { expect, it, onTestFinished, vi } from "vitest";
import type { AgentActivityItem } from "../../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { projectAgentActivityItem } from "../../../../../src/agents/agent-activity-presentation.js";
import { projectAgentToolActivity } from "../../../../../src/infra/agent-activity-events.js";
import {
  WIDGET_PROMPT_EVENT,
  type WidgetPromptEventDetail,
} from "../../../components/mcp-app-pane-events.ts";
import { t } from "../../../i18n/index.ts";
import type { ToolCard } from "../../../lib/chat/chat-types.ts";
import type { DiffLine } from "../../../lib/chat/tool-call-diff.ts";
import {
  extractToolCardsCached,
  isToolCardError,
  resolveToolCardOutcome,
} from "../../../lib/chat/tool-cards.ts";
import { mountSolid as mountComponent } from "../../../test-helpers/solid-render.tsx";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { attachHistoryActivity } from "../chat-history-snapshot.ts";
import { inlineCommandPresentation } from "../chat-inline-command-presentation.ts";
import { agentEvent, createHost } from "../tool-stream.test-helpers.ts";
import { handleAgentEvent } from "../tool-stream.ts";
import { selectActivityHeadline } from "./chat-activity-headline-selection.ts";
import { ChatActivityHeadline } from "./chat-activity-headline.solid.tsx";
import { DiffBlock } from "./chat-diff-render.solid.tsx";
import { PreparedActivityRow } from "./chat-message-activity-operation.tsx";
import { createActivityGroupHarness } from "./chat-message-native.test-support.tsx";
import { createMessageEntry, createToolGroup } from "./chat-message.test-support.ts";
import { mountCard, mountPreview } from "./chat-tool-cards.test-support.tsx";
import { resolveToolOperationLabel } from "./chat-tool-operation-copy.ts";
import { settleToolBridges } from "./chat-tool-render.test-support.ts";

const canvas = { kind: "canvas", surface: "assistant_message", render: "url" } as const;

const query = (root: ParentNode | null | undefined, selector: string) =>
  root?.querySelector<HTMLElement>(selector) ?? null;
const textOf = (root: ParentNode, selector: string) => root.querySelector(selector)?.textContent;
const cardPart = (root: ParentNode, part: string) => query(root, `.chat-tool-card__${part}`);
const change = (path: string, diff: string, type = "update") => ({ path, kind: { type }, diff });
const patchCard = (args: ToolCard["args"], extra: Partial<ToolCard>): ToolCard => ({
  id: "patch",
  name: "apply_patch",
  args,
  ...extra,
});
const canvasPreview = (viewId: string) => ({
  ...canvas,
  viewId,
  url: `/__openclaw__/canvas/documents/${viewId}/index.html`,
});
function mountTool(
  name: string,
  card: Partial<ToolCard>,
  options?: Parameters<typeof mountCard>[1],
  container?: Parameters<typeof mountCard>[2],
) {
  return mountCard({ id: name, name, ...card }, options, container);
}

it.each(["image", "music", "video"])("labels an implicit %s generation call", async (kind) => {
  const container = await mountTool(
    `${kind}_generate`,
    { args: { prompt: "Private fixture prompt" }, live: true },
    { expanded: false, runActive: true },
  );
  expect(textOf(container, ".chat-tool-row__title")).toBe(`Generating ${kind}`);
});

it.each(["image", "music", "video"])(
  "distinguishes %s generation requests from generated media in direct and dispatched rows",
  async (kind) => {
    const name = `${kind}_generate`;
    const implicitArgs = { prompt: "Private fixture prompt" };
    const args = { ...implicitArgs, action: "generate" };
    const dispatchedArgs = { id: name, args: implicitArgs };
    const tool = { id: name, name, source: "openclaw" };
    const unit = kind === "music" ? "track" : kind;
    for (const [details, text, title] of [
      [
        { async: true, status: "started", taskId: "task-fixture" },
        `Background task started for ${kind} generation (task-fixture).`,
        `Requested ${kind} generation`,
      ],
      [
        { count: 1, attachments: [{ type: kind === "music" ? "audio" : kind, path: "/fixture" }] },
        `Generated 1 ${unit} with fixture/model.`,
        `Generated ${kind}`,
      ],
    ] as const) {
      const result = { content: [{ type: "text", text }] };
      const envelope = { tool, result: { ...result, details } };
      const outputText = JSON.stringify({ tool, result });
      for (const [toolName, card] of [
        [name, { args, details }],
        ["tool_call", { args: dispatchedArgs, details: envelope }],
        [name, { args, outputText: text }],
        ["tool_call", { args: dispatchedArgs, outputText }],
      ] as const) {
        const container = await mountTool(
          toolName,
          { ...card, completed: true },
          { expanded: false },
        );
        expect(textOf(container, ".chat-tool-row__title")).toBe(title);
      }
    }
  },
);

it("does not render MCP App previews on the tool surface", () => {
  const container = document.createElement("div");
  const preview = { ...canvas, viewId: "cv_app", mcpApp: { viewId: "cv_app" } } as const;
  mountPreview(preview, "chat_tool", { sessionKey: "agent:main:main" }, container);
  expect(container.querySelector("mcp-app-view")).toBeNull();
});

it("scans unnumbered diff lines once while rendering every row", () => {
  let numberReads = 0;
  const lines: DiffLine[] = Array.from({ length: 256 }, (_, index) => ({
    kind: "ctx",
    text: `line ${index}`,
    get lineNo() {
      numberReads += 1;
      return undefined;
    },
  }));
  const view = mountComponent(DiffBlock, { lines });
  onTestFinished(view.dispose);
  expect(view.container.querySelectorAll(".chat-diff__row")).toHaveLength(lines.length);
  expect(view.container.querySelector(".chat-diff__gutter")).toBeNull();
  expect(numberReads).toBeLessThanOrEqual(lines.length * 2);
});

it.each([
  [true, "Patch context did not match", undefined],
  [
    false,
    "Skipped to process an incoming message.",
    { status: "skipped", deniedReason: "steering" },
  ],
] as const)("prefers rejected edit output (%s)", async (isError, outputText, details) => {
  const container = await mountTool("edit", {
    args: { path: "src/a.ts", oldText: "before", newText: "after" },
    outputText,
    details,
    completed: true,
    isError,
  });

  const rawTab = query(container, '[role="tab"][data-tab-value="raw"]');
  await waitForSolid(() => expect(rawTab?.getAttribute("aria-selected")).toBe("true"));
  const rawBody = query(container, '[id$="-raw-panel"]');
  expect(rawBody?.hidden).toBe(false);
  expect(query(rawBody, "code")?.textContent).toBe(outputText);
  expect(query(container, ".chat-diff")).toBeNull();
  container.remove();
});

function mountPatchSummary(id: string, args: ToolCard["args"]) {
  const onOpenWorkspaceFile = vi.fn();
  const onToggleExpanded = vi.fn();
  const mounted = mountCard(patchCard(args, { id, completed: true }), {
    expanded: false,
    onOpenWorkspaceFile,
    onToggleExpanded,
  });
  return { mounted, onOpenWorkspaceFile, onToggleExpanded };
}

it("labels a completed Codex file creation from its recorded operation", async () => {
  const { mounted, onOpenWorkspaceFile, onToggleExpanded } = mountPatchSummary("msg:patch:add", {
    changes: [change("src/new.ts", "export const created = true;\n", "add")],
  });
  const container = await mounted;

  expect(textOf(container, ".chat-tool-row__verb")).toBe("Created");
  expect(textOf(container, ".chat-tool-row__file-link")?.trim()).toBe("new.ts");
  query(container, ".chat-tool-row__file-link")?.click();
  expect(onOpenWorkspaceFile).toHaveBeenCalledWith({ path: "src/new.ts" });
  expect(onToggleExpanded).not.toHaveBeenCalled();

  const toggle = getByRole(container, "button", {
    name: "Created new.ts",
    description: "",
    expanded: false,
  });
  expect(toggle).toBe(query(container, ".chat-tool-row__toggle"));
  toggle.focus();
  expect(document.activeElement).toBe(toggle);
  toggle.click();
  expect(onToggleExpanded).toHaveBeenCalledWith("msg:patch:add");
  expect(onOpenWorkspaceFile).toHaveBeenCalledOnce();
});

it.each([
  ["*** Update File: src/a.ts\n@@\n-old\n+new\n*** Add File: src/b.ts\n+added", "2 files"],
  ["*** Update File: src/old.ts\n*** Move to: src/new.ts\n@@\n-old\n+new", "old.ts → new.ts"],
  ["*** Delete File: src/gone.ts", "gone.ts"],
])("keeps patch summaries non-navigable: %s", async (body, target) => {
  const { mounted, onOpenWorkspaceFile, onToggleExpanded } = mountPatchSummary(
    `msg:patch:${target}`,
    { patch: `*** Begin Patch\n${body}\n*** End Patch` },
  );
  const container = await mounted;

  expect(query(container, ".chat-tool-row--file")).toBeNull();
  expect(textOf(container, ".chat-tool-row__target")).toBe(target);
  query(container, ".chat-tool-msg-summary")?.click();
  expect(onToggleExpanded).toHaveBeenCalledOnce();
  expect(onOpenWorkspaceFile).not.toHaveBeenCalled();
});

it("renders edit and write rows from their result outcome", async () => {
  const mutations = [
    [
      "edit",
      { path: "/repo/src/a.ts", oldText: "old", newText: "new" },
      { running: "Editing", succeeded: "Edited", neutral: "Edit" },
    ],
    [
      "write",
      { path: "/repo/src/b.ts", content: "new file\n" },
      { running: "Writing", succeeded: "Wrote", neutral: "Write" },
    ],
  ] as const;
  const live = { live: true, liveDiffStat: { added: 12, removed: 3 } };
  const states = [
    [live, true, "running", "Attempted changes", true, false],
    [{ completed: true }, false, "succeeded", "File changes", true, false],
    [{ completed: true, isError: true }, false, "neutral", "Attempted changes", false, true],
    [{}, false, "neutral", "Attempted changes", false, false],
    [{ completed: true, outputText: "" }, false, "succeeded", "File changes", true, false],
  ] as const;
  for (const [name, args, verbs] of mutations) {
    for (const [card, runActive, verb, label, hasStat, failed] of states) {
      const container = await mountTool(name, { args, ...card }, { runActive });
      expect(textOf(container, ".chat-tool-row__verb")).toBe(verbs[verb]);
      expect(query(container, ".chat-diff")?.getAttribute("aria-label")).toBe(label);
      expect(query(container, ".chat-diffstat") !== null).toBe(hasStat);
      if (failed) {
        expect(textOf(container, ".chat-tool-card__outcome")).toBe("failed");
      }
      expect(query(container, ".chat-tool-msg-summary--error")).toBeNull();
    }
  }
});

it.each([false, true])("reports clipboard failure=%s when copying a patch", async (failed) => {
  const feedback = failed ? "Couldn’t copy. Try again." : "Copied";
  const writeText = failed
    ? vi.fn().mockRejectedValue(new DOMException("Clipboard access denied", "NotAllowedError"))
    : vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const container = document.body.appendChild(document.createElement("div"));
  const onOpenSidebar = vi.fn();
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  await mountCard(
    patchCard(
      {
        changes: [
          change(
            "src/patch.ts",
            "--- a/src/patch.ts\n+++ b/src/patch.ts\n@@ -1 +1 @@\n-old patch\n+new patch\n",
          ),
        ],
      },
      { id: "copy", completed: true },
    ),
    { onOpenSidebar },
    container,
  );
  const copyButton = query(container, '.chat-tool-card__actions button[aria-label="Copy"]');
  expect(copyButton).toBeInstanceOf(HTMLButtonElement);
  copyButton!.click();
  await vi.waitFor(() => expect(copyButton!.getAttribute("aria-label")).toBe(feedback));
  expect(writeText).toHaveBeenCalledWith(expect.stringContaining("new patch"));
  const status = copyButton!.parentElement?.querySelector<HTMLElement>('[role="status"]');
  expect(status).toMatchObject({ textContent: feedback, hidden: false });
  const sidebarButton = query(
    container,
    `.chat-tool-card__actions button[aria-label="${t("chat.toolCards.openDetails")}"]`,
  );
  expect(sidebarButton).toBeInstanceOf(HTMLButtonElement);
  sidebarButton!.click();
  expect(onOpenSidebar).toHaveBeenCalledOnce();
});

it("keeps read ranges visible and opens the unmodified file path", async () => {
  const args = { path: "/repo/src/a.ts", offset: 40, limit: 20 };
  const onOpenWorkspaceFile = vi.fn();
  const container = await mountCard(
    { id: "msg:read:range", name: "read", args, inputText: JSON.stringify(args) },
    { onOpenWorkspaceFile },
  );

  const pathButton = query(container, ".chat-tool-card__detail-link");
  expect(pathButton).toBeInstanceOf(HTMLButtonElement);
  pathButton!.click();
  expect(onOpenWorkspaceFile).toHaveBeenCalledWith({ path: args.path });
  expect(textOf(container, ".chat-tool-row__verb")).toBe("Read");
  const rows = Array.from(container.querySelectorAll(".chat-tool-kv__row"));
  expect(
    rows.map((row) => [textOf(row, ".chat-tool-kv__key"), textOf(row, ".chat-tool-kv__value")]),
  ).toEqual([
    ["offset:", "40"],
    ["limit:", "20"],
  ]);
});

it("marks expanded raw block-art output so QR whitespace uses block-art rendering", async () => {
  const blockArt = "  ▄▄▄▄▄▄▄  \n  █ ▄▄▄ █  \n  █▄▄▄▄▄█  ";
  const container = await mountTool("canvas_render", {
    outputText: blockArt,
    preview: canvasPreview("qr_preview"),
  });

  const rawToggle = query(container, ".chat-tool-card__raw-toggle");
  const rawBody = query(container, ".chat-tool-card__raw-body");
  expect(cardPart(container, "preview-frame")).toBeNull();
  expect(rawToggle?.getAttribute("aria-expanded")).toBe("false");
  expect(rawBody?.hidden).toBe(true);
  rawToggle!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  await waitForSolid(() => {
    expect(rawToggle?.getAttribute("aria-expanded")).toBe("true");
    expect(rawBody?.hidden).toBe(false);
  });

  const code = query(container, "code.markdown-block-art");
  expect(code?.textContent).toBe(blockArt);
});

it("opens assistant-surface canvas payloads in the sidebar when explicitly requested", async () => {
  const onOpenSidebar = vi.fn();
  const preview = canvasPreview("cv_sidebar");
  const { url } = preview;
  const container = await mountTool(
    "canvas_render",
    {
      outputText: JSON.stringify({
        kind: "canvas",
        view: { backend: "canvas", id: "cv_sidebar", url },
        presentation: { target: "assistant_message" },
      }),
      preview,
    },
    { onOpenSidebar },
  );

  const sidebarButton = query(container, ".chat-tool-card__action-btn");
  expect(sidebarButton).toBeInstanceOf(HTMLButtonElement);
  sidebarButton!.click();

  expect(onOpenSidebar).toHaveBeenCalledWith(
    expect.objectContaining({
      kind: "canvas",
      docId: "cv_sidebar",
      entryUrl: url,
    }),
  );
});

it.each([
  ["failed", "failed"],
  ["blocked", "Blocked"],
  ["skipped", "Skipped"],
  [undefined, "Outcome unknown"],
] as const)("reconciles %s live/history outcomes", async (status, label) => {
  const item = projectAgentActivityItem({
    itemId: "collaboration-call",
    toolCallId: "collaboration-call",
    kind: "tool",
    name: "subagents",
    title: "Delegate task",
    phase: "end",
    ...(status ? { status } : { summary: "Outcome unknown" }),
  } satisfies AgentActivityItem);
  const host = createHost({ chatRunId: "run-outcome" });
  handleAgentEvent(host, agentEvent("run-outcome", 1, "item", item));
  const live = host.chatToolMessages[0];
  expect(live).toBeDefined();
  const saved = {
    role: "assistant",
    messageId: "stored-call",
    content: [
      {
        type: "toolCall",
        id: "collaboration-call",
        name: "subagents",
        arguments: { task: "Check the report" },
      },
    ],
  };
  const history = attachHistoryActivity({
    messages: [saved],
    activity: [{ messageId: "stored-call", items: [item] }],
  });
  const container = document.createElement("div");
  const view = createActivityGroupHarness(container);
  for (const [message, runActive] of [
    [live, true],
    [history.messages[0], false],
  ] as const) {
    const group = createToolGroup("outcome", [createMessageEntry("call", message)]);
    view.render([group], { showReasoning: false, runActive, isToolMessageExpanded: () => false });
    await settleToolBridges(container);
    view.render([group], {
      showReasoning: false,
      runActive,
      isToolMessageExpanded: () => true,
      isToolExpanded: () => true,
    });
    await settleToolBridges(container);
    expect(textOf(container, ".chat-tool-card__outcome")).toBe(label);
    expect(query(container, ".chat-tool-row--running")).toBeNull();
    const card = extractToolCardsCached(message)[0]!;
    expect([card.outputText, card.isError]).toEqual([undefined, undefined]);
    expect(card.completed === true).toBe(message === live);
  }
  expect(live).toMatchObject({ __openclawToolStreamResultReceived: false });
  expect(saved).not.toHaveProperty("activity");
});

const interruptedExecDetails = {
  status: "interrupted",
  reason: "user_steer",
  partialResult: { status: "running" },
};

it.each([
  { details: { status: "completed", exitCode: 2 }, isError: false, label: "Exit code 2" },
  { details: { status: "error", exitCode: 0 }, isError: true, label: "failed" },
  { details: { status: "error" }, isError: true, label: "failed" },
  { details: interruptedExecDetails, isError: true, label: "interrupted" },
  {
    details: { ...interruptedExecDetails, partialResult: { status: "running", exit_code: 1 } },
    isError: true,
    label: "failed",
  },
  {
    details: { ...interruptedExecDetails, partialResult: { status: "failed", exitCode: 7 } },
    isError: true,
    label: "failed",
  },
  {
    details: undefined,
    isError: true,
    label: "failed",
    stdout: JSON.stringify(interruptedExecDetails),
  },
])("shows the prepared command outcome $label in live and saved rows", async (scenario) => {
  const { details, isError, label } = scenario;
  const exitCode = details && "exitCode" in details ? details.exitCode : undefined;
  const host = createHost({ chatRunId: "command-run" });
  const args = { command: "check-report" };
  const stdout = scenario.stdout ?? "Validation report";
  const result = { content: [{ type: "text", text: stdout }], details };
  const tool = { toolCallId: "check", name: "exec" };
  const end = { phase: "result" as const, ...tool, isError, result };
  const activity = projectAgentToolActivity({ ...end, args });
  handleAgentEvent(host, agentEvent("command-run", 1, "tool", { phase: "start", ...tool, args }));
  handleAgentEvent(host, agentEvent("command-run", 2, "tool", end));
  handleAgentEvent(host, agentEvent("command-run", 3, "item", activity));

  const saved = {
    role: "assistant",
    messageId: "stored-check",
    content: [
      {
        type: "toolCall",
        id: tool.toolCallId,
        name: tool.name,
        arguments: args,
        ...(scenario.stdout ? { details: interruptedExecDetails } : {}),
      },
      { type: "toolResult", ...tool, ...result, isError },
    ],
  };
  const history = attachHistoryActivity({
    messages: [saved],
    activity: [{ messageId: saved.messageId, items: [activity] }],
  });
  const container = document.createElement("div");
  const interrupted = label === "interrupted";
  for (const [message, runActive] of [
    [host.chatToolMessages[0], true],
    [history.messages[0], false],
  ] as const) {
    const card = extractToolCardsCached(message)[0]!;
    expect(card).toMatchObject({ isError, completed: true, outputText: stdout });
    expect(card.exitCode).toBe(exitCode);
    expect(card.steeringInterrupted).toBe(interrupted ? true : undefined);
    if (interrupted) {
      expect(card.activity?.status).toBe("failed");
    }

    await mountCard(card, { messageKey: "result", runActive, expanded: false }, container);
    expect(textOf(container, ".chat-tool-msg-summary")).toContain(label);
    if (interrupted) {
      expect(query(container, ".chat-tool-failure")).toBeNull();
    }
    expect(textOf(container, ".chat-tool-row__prompt")).toBe(
      exitCode === undefined ? "Run" : "Ran",
    );
    await mountCard(card, { messageKey: "result", runActive }, container);
    expect(textOf(container, ".chat-tool-card__outcome")).toBe(label);
    expect(Boolean(query(container, ".chat-tool-card--error"))).toBe(!interrupted);
    expect(query(container, ".chat-tool-row--running")).toBeNull();
    expect(container.textContent).toContain(scenario.stdout ? "user_steer" : stdout);
    expect(container.textContent).toContain("check-report");
  }
});

it.each([
  { name: "exec", error: "user_steer", result: undefined, outcome: "interrupted" },
  { name: "exec", error: "Command failed", result: undefined, outcome: "failed" },
  { name: "write", error: "user_steer", result: undefined, outcome: "failed" },
  {
    name: "exec",
    error: "user_steer",
    result: { ...interruptedExecDetails, partialResult: { status: "failed", exitCode: 7 } },
    outcome: "failed",
  },
])(
  "labels a $name that ended with $error before its result arrives: $outcome",
  ({ name, error, result, outcome }) => {
    const host = createHost({ chatRunId: "command-run" });
    const tool = { toolCallId: "check", name };
    const activity = projectAgentToolActivity({
      ...tool,
      phase: "result",
      isError: true,
      args: { command: "check-report" },
      result: undefined,
    });
    handleAgentEvent(host, agentEvent("command-run", 1, "item", { ...activity, error }));
    if (result) {
      handleAgentEvent(
        host,
        agentEvent("command-run", 2, "tool", {
          phase: "result",
          ...tool,
          isError: true,
          result: { content: [{ type: "text", text: "Report" }], details: result },
        }),
      );
    }
    const card = extractToolCardsCached(host.chatToolMessages[0])[0]!;
    expect(resolveToolCardOutcome(card, true)).toBe(outcome);
    expect(isToolCardError(card)).toBe(outcome === "failed");
    const item = card.activity!;
    const headline = selectActivityHeadline([item], {
      preparedByCard: new Map([[card, item]]),
      label: resolveToolOperationLabel,
    });
    const view = mountComponent(ChatActivityHeadline, { activity: headline, summary: "" });
    onTestFinished(view.dispose);
    expect(textOf(view.container, ".chat-activity-group__outcome")).toBe(outcome);
    if (!result) {
      const row = mountComponent(PreparedActivityRow, { activity: item, options: {} });
      onTestFinished(row.dispose);
      expect(textOf(row.container, ".chat-tool-msg-summary")).toContain(outcome);
      expect(Boolean(query(row.container, ".chat-tool-failure"))).toBe(outcome === "failed");
    }
  },
);

it.each([
  { name: "write", args: { path: "/workspace/operation.json", content: "{}" } },
  { name: "progress_card", args: { markdown: "Preparing release" } },
  {
    name: "tool_call",
    args: { id: "web_search", args: { query: "OpenClaw release notes" } },
  },
])("shows skipped $name calls without claiming failure or success", async ({ name, args }) => {
  const container = document.createElement("div");
  const card: ToolCard = {
    id: "steering-skip",
    name,
    args,
    outputText: "Skipped to process an incoming message.",
    details: { status: "skipped", deniedReason: "steering" },
    isError: true,
    completed: true,
  };
  for (const expanded of [false, true]) {
    await mountCard(card, { expanded }, container);
    if (name === "tool_call") {
      expect(textOf(container, ".chat-tool-row__title")).toBe(
        "Search the web for “OpenClaw release notes”",
      );
    }
    expect(container.textContent?.toLowerCase()).toContain("skipped");
    expect(container.textContent).not.toMatch(/failed|Completed|updated|Tool error/);
    expect(query(container, ".chat-tool-card--error")).toBeNull();
  }
});

it("renders Tool Search like a direct call and retains the sidebar identity", async () => {
  const name = "web_search";
  const args = { query: "OpenClaw release notes", count: 5 };
  const input = { id: name, args };
  const card: ToolCard = {
    id: "search-release",
    callId: "search-release",
    name: "tool_call",
    args: input,
    inputText: JSON.stringify(input, null, 2),
    outputText: "Found the release notes.",
    completed: true,
  };
  const onOpenSidebar = vi.fn();
  for (const expanded of [false, true]) {
    const container = await mountCard(card, { expanded, onOpenSidebar });
    expect(textOf(container, ".chat-tool-row__title")).toBe(`Searched the web for “${args.query}”`);
    const direct = await mountCard(
      { ...card, name, args, inputText: JSON.stringify(args, null, 2) },
      { expanded, onOpenSidebar },
    );
    expect(textOf(container, ".chat-tool-msg-summary")).toBe(
      textOf(direct, ".chat-tool-msg-summary"),
    );
    expect(container.textContent).toBe(direct.textContent);
    expect(query(container, ".chat-tool-card")?.className).toBe(
      direct.querySelector(".chat-tool-card")?.className,
    );
    if (expanded) {
      expect(
        Array.from(container.querySelectorAll(".chat-tool-kv__row"), (row) => [
          textOf(row, ".chat-tool-kv__key"),
          textOf(row, ".chat-tool-kv__value"),
        ]),
      ).toEqual([
        ["query:", args.query],
        ["count:", "5"],
      ]);
      query(container, ".chat-tool-card__action-btn")?.click();
      expect(onOpenSidebar.mock.calls[0]?.[0].card).toBe(card);
    }
  }
  expect([card.name, card.args]).toEqual(["tool_call", { id: name, args }]);
});

const incompleteSearch = { itemId: "search", kind: "tool", title: "Search", phase: "end" } as const;
it.each([
  ["blocked", { activity: { ...incompleteSearch, status: "blocked" } }, "Blocked", "Blocked"],
  ["unknown", { activity: incompleteSearch }, "Outcome unknown", "Outcome unknown"],
  ["unrecorded", {}, "No result recorded", "No result available."],
] as const)(
  "keeps a long %s web search and its outcome in separate slots",
  async (state, card, collapsed, expanded) => {
    const args = { query: "OpenClaw release notes · " + "history ".repeat(12).trim(), count: 5 };
    const call =
      state === "unknown"
        ? { name: "tool_call", args: { id: "web_search", args } }
        : { name: "web_search", args };
    const search = { id: "long-search", ...card, ...call, inputText: JSON.stringify(call.args) };
    const inlineCommands = await inlineCommandPresentation();
    const container = await mountCard(search, { expanded: false, inlineCommands });
    const row = query(container, ".chat-tool-row")!;
    const title = `Search the web for “${args.query}”`;
    const slot = ":scope > .chat-activity-group__outcome";
    expect.soft(textOf(row, ".chat-tool-row__title")).toBe(title);
    expect(row.querySelectorAll(slot)).toHaveLength(1);
    expect(textOf(row, slot)).toBe(collapsed);
    expect(row.textContent).toBe(title + collapsed);
    expect(query(row, ".chat-command-trail__status")).toBeNull();
    if (state === "unrecorded") {
      await mountCard(search, { expanded: false, inlineCommands, interrupted: true }, container);
      expect(textOf(row, ".chat-tool-row__title")).toBe(title);
      expect(textOf(row, slot)).toBe("interrupted");
      expect(row.textContent).toBe(title + "interrupted");
    }
    await mountCard(search, { expanded: true, inlineCommands }, container);
    expect(textOf(row, ".chat-tool-row__title")).toBe(title);
    expect(row.textContent).toBe(title);
    expect(textOf(container, ".chat-tool-card__outcome")).toBe(expanded);
    expect(textOf(container, ".chat-tool-kv__value")).toBe(args.query);

    const grep = { id: "inline-search", name: "grep", args: { pattern: "release" }, ...card };
    const inline = await mountCard(grep, { expanded: false, inlineCommands });
    expect(textOf(inline, ".chat-command-trail__status")).toBe(collapsed);
    expect(query(inline, ".chat-activity-group__outcome")).toBeNull();
    await mountCard(grep, { expanded: true, inlineCommands }, inline);
    expect(query(inline, ".chat-command-trail__status")).toBeNull();
    expect(textOf(inline, ".chat-tool-card__outcome")).toBe(expanded);
  },
);

it("bounds the literal web search title without changing the expanded query", async () => {
  const prefix = "with <b>{query}</b> ";
  const padding = "a".repeat(118 - prefix.length);
  const args = { query: `  with\n<b>{query}</b>\u202e${padding}🦞 more  ` };
  const container = await mountTool("web_search", { args, inputText: JSON.stringify(args) });
  const title = query(container, ".chat-tool-row__title");
  expect(title?.textContent).toBe(`Search the web for “${prefix}${padding}…”`);
  expect(title?.querySelector("b")).toBeNull();
  expect(textOf(container, ".chat-tool-kv__value")).toBe(args.query);
});

it("keeps command progress neutral across the row, expanded body, and sidebar until completion", async () => {
  const name = "exec";
  const container = document.createElement("div");
  const onOpenSidebar = vi.fn();
  const card: ToolCard = {
    id: "progress",
    name,
    args: { command: "diagnostic" },
    outputText: '{"error":"progress sample"}',
    live: true,
    completed: false,
  };
  const show = async () => await mountCard(card, { runActive: true, onOpenSidebar }, container);
  await show();
  expect(query(container, ".chat-tool-row--running")).not.toBeNull();
  expect(query(container, ".chat-tool-card--error")).toBeNull();
  expect(query(container, ".chat-tool-failure")).toBeNull();
  expect(cardPart(container, "outcome")).toMatchObject({ textContent: "Running" });
  expect(container.textContent).toContain(card.outputText);
  expect(textOf(container, ".chat-tool-row__cmd")).toBe("diagnostic");
  cardPart(container, "action-btn")?.click();
  expect(onOpenSidebar).toHaveBeenCalledWith(
    expect.objectContaining({ kind: "tool-output", card }),
  );
  const sidebarCard = onOpenSidebar.mock.calls[0]?.[0].card;
  expect([sidebarCard.completed, sidebarCard.isError]).toEqual([false, undefined]);

  card.completed = true;
  card.isError = false;
  await show();
  expect(query(container, ".chat-tool-row--running")).toBeNull();
  expect(query(container, ".chat-tool-card--error")).toBeNull();
  expect(cardPart(container, "outcome")).toMatchObject({ textContent: "Completed" });
  card.isError = true;
  await show();
  expect(query(container, ".chat-tool-card--error")).not.toBeNull();
  expect(textOf(container, ".chat-tool-card__outcome")).toBe("failed");
});

it("keeps diagnostics inside expanded tool details", async () => {
  const diagnostic = "Cannot connect to the service";
  const output = JSON.stringify({ error: diagnostic });
  const outcome = "Exit code 1";

  const container = document.createElement("div");
  let expanded = false;
  const show = async () =>
    await mountTool(
      "exec",
      {
        id: "login-failure",
        isError: true,
        completed: true,
        args: { title: "Sign in to GitHub", command: "gh auth login" },
        outputText: output,
        exitCode: 1,
      },
      {
        messageKey: "login",
        expanded,
        onToggleExpanded: () => {
          expanded = !expanded;
          void show();
        },
      },
      container,
    );
  await show();
  expect(container.textContent).toContain("gh auth login");
  expect(container.textContent).not.toContain(diagnostic);
  expect(textOf(container, ".chat-tool-msg-summary")).toContain(outcome);
  expect(container.textContent).not.toContain(output);
  expect(container.textContent).not.toContain("Sign in to GitHub");
  expect(query(container, ".chat-tool-msg-body")).toBeNull();
  query(container, ".chat-tool-msg-summary")?.click();
  await settleToolBridges(container);
  expect(textOf(container, ".chat-tool-msg-body")).toContain(output);
  expect(textOf(container, ".chat-tool-card__outcome")).toBe(outcome);
  query(container, ".chat-tool-msg-summary")?.click();
  await settleToolBridges(container);
  expect(container.textContent).not.toContain(diagnostic);
});

it("renders a plain error detail when a failed tool has no output", async () => {
  const container = await mountTool("lookup", { isError: true });

  expect(cardPart(container, "status-badge")).toBeNull();
  expect(cardPart(container, "block-label")).toMatchObject({ textContent: "Tool error" });
  expect(cardPart(container, "block-content")).toMatchObject({
    textContent: "The tool failed without output.",
  });
});

function promptFixture(url: string, allowExternalEmbedUrls = false) {
  const container = document.createElement("div");
  document.body.append(container);
  mountPreview(
    { ...canvas, url },
    "chat_message",
    allowExternalEmbedUrls ? { allowExternalEmbedUrls } : {},
    container,
  );
  const frame = container.querySelector("iframe");
  expect(frame).not.toBeNull();
  expect(frame!.contentWindow).not.toBeNull();
  const received: string[] = [];
  container.addEventListener(WIDGET_PROMPT_EVENT, (event) => {
    received.push((event as CustomEvent<WidgetPromptEventDetail>).detail.text);
  });
  onTestFinished(() => {
    restoreActiveElement();
    container.remove();
  });
  return { frame: frame!, received };
}

function offerPromptPort(frame: HTMLIFrameElement): MessagePort {
  const channel = new MessageChannel();
  window.dispatchEvent(
    new MessageEvent("message", {
      data: { type: "openclaw:widget-prompt-offer" },
      origin: "null",
      source: frame.contentWindow,
      ports: [channel.port2],
    }),
  );
  return channel.port1;
}

function postPrompt(port: MessagePort, prompt: unknown) {
  port.postMessage({ type: "openclaw:widget-prompt", prompt });
}

async function flushPorts() {
  for (let index = 0; index < 5; index += 1) {
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  }
}

function emulateInteractableFrame(frame: HTMLIFrameElement) {
  (frame as HTMLIFrameElement & { checkVisibility: () => boolean }).checkVisibility = () => true;
  Object.defineProperty(document, "activeElement", { get: () => frame, configurable: true });
}

function restoreActiveElement() {
  delete (document as unknown as Record<string, unknown>).activeElement;
}

it("adopts the bridge's prompt port offer and enforces the prompt contract", async () => {
  const { frame, received } = promptFixture("/__openclaw__/canvas/documents/cv_prompt/index.html");
  const port = offerPromptPort(frame);
  const hostMessages: unknown[] = [];
  port.addEventListener("message", (event) => hostMessages.push(event.data));
  port.start();
  frame.dispatchEvent(new Event("load"));
  await flushPorts();
  expect(hostMessages).toContainEqual({ type: "openclaw:widget-prompt-host-ready" });
  emulateInteractableFrame(frame);
  postPrompt(port, "  Show details  ");
  await flushPorts();
  expect(received).toEqual(["Show details"]);
  for (const invalid of ["/approve", "!pwd", "   ", 42, "x".repeat(4_001)]) {
    postPrompt(port, invalid);
  }
  await flushPorts();
  expect(received).toEqual(["Show details"]);
  const lateOfferPort = offerPromptPort(frame);
  frame.dispatchEvent(new Event("load"));
  postPrompt(lateOfferPort, "From takeover");
  await flushPorts();
  expect(received).toEqual(["Show details"]);
  restoreActiveElement();
  postPrompt(port, "Auto send");
  await flushPorts();
  expect(received).toEqual(["Show details"]);
  emulateInteractableFrame(frame);
  for (let index = 2; index <= 12; index += 1) {
    postPrompt(port, `Prompt ${index}`);
  }
  await flushPorts();
  expect(received).toHaveLength(10);
  expect(received.at(-1)).toBe("Prompt 10");
});

it.each([
  ["adopts late internal offers", canvasPreview("cv_late_offer").url, false, ["Late but valid"]],
  ["rejects external embed offers", "https://canvas.example/widget", true, []],
] as const)("%s", async (_label, url, external, expected) => {
  const { frame, received } = promptFixture(url, external);
  if (!external) {
    frame.dispatchEvent(new Event("load"));
  }
  const port = offerPromptPort(frame);
  if (external) {
    frame.dispatchEvent(new Event("load"));
  }
  emulateInteractableFrame(frame);
  postPrompt(port, "Late but valid");
  await flushPorts();
  expect(received).toEqual(expected);
});

it("previews live command output without inferring completion and retains detail disclosure", async () => {
  const container = document.createElement("div");
  const onToggleExpanded = vi.fn();
  const card: ToolCard = {
    id: "trail-command",
    name: "exec",
    args: { command: "npm test", title: "Run tests" },
    outputText: "first\nsecond\nthird\nfourth\nfifth",
    live: true,
    completed: false,
    outputTruncated: true,
  };
  const options = {
    inlineCommands: await inlineCommandPresentation(),
    expanded: false,
    runActive: true,
    onToggleExpanded,
  };
  await mountCard(card, options, container);
  await waitForSolid(() => {
    expect(textOf(container, ".chat-tool-row__cmd")).toBe("npm test");
    expect(textOf(container, ".chat-tool-row__prompt")).toBe("Running");
  });
  expect(textOf(container, ".chat-command-trail__preview pre")).toBe("third\nfourth\nfifth");
  expect(container.textContent).not.toContain("Earlier output omitted");
  expect(container.textContent).toContain("Captured output is truncated");
  query(container, ".chat-command-trail__more")!.click();
  expect(onToggleExpanded).toHaveBeenCalledWith("trail-command");

  await mountCard({ ...card, outputText: `${card.outputText}\nsixth` }, options, container);
  expect(textOf(container, ".chat-command-trail__preview pre")).toBe("fourth\nfifth\nsixth");

  await mountCard({ ...card, outputText: `prefix😀${"x".repeat(593)}latest` }, options, container);
  const longPreview = textOf(container, ".chat-command-trail__preview pre")!;
  expect(longPreview).toBe(`${"x".repeat(593)}latest`);

  await mountCard({ ...card, outputText: "\nshort output" }, options, container);
  expect(textOf(container, ".chat-command-trail__preview pre")).toBe("\nshort output");
  expect(container.textContent).toContain("Captured output is truncated");

  await mountCard({ ...card, completed: true, isError: true, exitCode: 2 }, options, container);
  expect(textOf(container, ".chat-tool-failure")).toBe("Exit code 2");
  expect(textOf(container, ".chat-command-trail__status")).not.toBe("Completed");
  await mountCard(
    { ...card, completed: true, isError: false },
    { ...options, expanded: true },
    container,
  );
  expect(query(container, ".chat-command-trail__preview")).toBeNull();
  expect(container.textContent).toContain("fifth");
  await mountCard(card, { ...options, inlineCommands: undefined }, container);
  expect(query(container, ".chat-command-trail__preview")).toBeNull();
});

it("opens the original execution receipt without repeating it in the expanded child", async () => {
  const execution: ToolCard = {
    id: "execution",
    name: "exec",
    args: { code: "return await exec({command: 'npm test'})" },
    outputText: "Original wrapper receipt",
    completed: true,
  };
  const onOpenSidebar = vi.fn();
  const card = { args: { command: "npm test" }, outputText: "Tests passed", completed: true };
  const container = await mountTool("exec", card, { executionCards: [execution], onOpenSidebar });
  expect(container.textContent).toContain("Tests passed");
  expect(container.textContent).not.toContain("Original wrapper receipt");
  [...container.querySelectorAll("button")]
    .find((button) => button.textContent === "Execution details")!
    .click();
  expect(onOpenSidebar).toHaveBeenCalledWith(
    expect.objectContaining({ kind: "tool-output", card: execution }),
  );
});
