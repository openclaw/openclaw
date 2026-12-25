/* @vitest-environment jsdom */

import { flush } from "solid-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentActivityItem } from "../../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { projectAgentToolActivity } from "../../../../../src/infra/agent-activity-events.js";
import { inlineCommandPresentation } from "../chat-inline-command-presentation.ts";
import { buildChatItems } from "../chat-thread-build.ts";
import { createProps } from "../chat-thread.test-support.ts";
import { createActivityGroupHarness } from "./chat-message-native.test-support.tsx";
import {
  createAssistantMessage,
  createMessageEntry,
  createToolCall,
  createToolGroup,
  createToolResultBlock,
  createToolResultMessage,
} from "./chat-message.test-support.ts";
import { settleToolBridges } from "./chat-tool-render.test-support.ts";
import { projectTranscriptActivity } from "./chat-transcript-activity.ts";

let container: HTMLDivElement;
let activityRoot: ReturnType<typeof createActivityGroupHarness>;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
  container = document.createElement("div");
  activityRoot = createActivityGroupHarness(container);
});
afterEach(() => {
  activityRoot.unmount();
  container.remove();
  vi.useRealTimers();
});

async function renderActivityFixture(...args: Parameters<typeof activityRoot.render>) {
  if (!container.isConnected) {
    document.body.append(container);
  }
  activityRoot.render(...args);
  await settleToolBridges(container);
}

function advanceTimersByTime(ms: number) {
  vi.advanceTimersByTime(ms);
  flush();
}

function expectAfter(ms: number, expected: string) {
  advanceTimersByTime(ms);
  expect(label()).toBe(expected);
}

function toolActivity(
  name: string,
  args: Record<string, unknown>,
  isError = false,
  toolCallId = name,
) {
  return projectAgentToolActivity({
    toolCallId,
    name,
    args,
    phase: isError ? "result" : "start",
    isError,
  });
}

function label() {
  return query("label")?.textContent;
}

function query(part: string) {
  return container.querySelector<HTMLElement>(`.chat-activity-group__${part}`);
}

it.each([
  [{ status: "error", targetDisposition: "not_accepted" }, "1 sent · 1 failed"],
  [{ status: "blocked", deniedReason: "plugin-before-tool-call" }, "1 sent · 1 failed"],
  [{ status: "error", error: "The connection closed." }, "1 sent · 1 unconfirmed"],
  [{ status: "error", middlewareError: true }, "1 sent · 1 unconfirmed"],
  [{ status: "error", selfHold: { acceptance: "uncertain" } }, "1 sent · 1 unconfirmed"],
  [{ status: "queued" }, "1 sent · 1 queued"],
  [{ status: "started", retained: { acceptance: "not_accepted" } }, "1 sent · 1 deferred"],
  [{ status: "timeout", sentBeforeError: true }, "2 sent · Reply timed out"],
  [
    { status: "error", sentBeforeError: true, targetDisposition: "queued" },
    "2 sent · Reply unavailable",
  ],
  [{ status: "accepted", replyWait: { status: "unavailable" } }, "2 sent · Reply unavailable"],
  [{ status: "ok" }, "Sent 2 messages"],
] as const)(
  "summarizes delivery without putting task titles in the group (%j)",
  async (receipt, expected) => {
    const send = (id: string) =>
      createToolCall(id, "sessions_send", {
        label: `Review the Gateway configuration flow and saved connection state on ${id}`,
        message: "The release notes are ready.",
      });
    const messages = [
      createAssistantMessage([send("iOS"), send("macOS")]),
      createToolResultMessage("iOS", "sessions_send", '{"status":"ok"}'),
      createToolResultMessage("macOS", "sessions_send", JSON.stringify(receipt), {
        isError: ["error", "timeout", "blocked"].includes(receipt.status),
      }),
    ];
    const groups = buildChatItems(createProps({ messages })).filter(
      (item) => item.kind === "group",
    );
    await renderActivityFixture(groups, { showToolCalls: true, showReasoning: false });
    expect(query("summary")?.textContent?.trim()).toBe(expected);
  },
);

it.each([
  ["dispatch_action", "accepted", "Sent message"],
  ["toolName", "queued", "Message queued"],
  ["tool_name", "error", "Delivery unconfirmed"],
] as const)(
  "recovers the %s delivery receipt from history without the original call",
  async (field, status, expected) => {
    const details = { status };
    const output =
      field === "dispatch_action"
        ? createToolResultMessage("send", field, "…", {
            details: { tool: { name: "sessions_send" }, result: { details } },
          })
        : createAssistantMessage([
            {
              type: "toolResult",
              toolCallId: "send",
              [field]: "sessions_send",
              details,
              isError: status === "error",
              content: "…",
            },
          ]);
    const messages = [
      output,
      createAssistantMessage([createToolCall("read", "read", { path: "release.md" })]),
      createToolResultMessage("read", "read", "Release notes", { isError: false }),
    ];
    const groups = buildChatItems(createProps({ messages })).filter(
      (item) => item.kind === "group",
    );
    await renderActivityFixture(groups, { showToolCalls: true, showReasoning: false });
    expect(query("summary")?.textContent?.trim()).toBe(expected);
  },
);

it("keeps the latest workboard operation when only one entry has prepared activity", async () => {
  const create = entryGroup(
    "create",
    createToolResultMessage("create", "workboard_create", "Created", { isError: false }),
  );
  const complete = group("complete", [
    { ...prepared("complete", "completed"), name: "workboard_complete" },
  ]);
  await renderActivityFixture([create, complete], { showToolCalls: true, showReasoning: false });
  expect(label()).toBe("Completed workboard card");
  await renderActivityFixture([complete, create], { showToolCalls: true, showReasoning: false });
  expect(label()).toBe("Created workboard card");
});

it("keeps an unannotated send failure visible alongside a prepared read", async () => {
  const result = createToolResultMessage("send", "sessions_send", "…", {
    isError: true,
    details: { status: "forbidden" },
  });
  await renderActivityFixture(
    [group("read", [prepared("read", "completed")]), entryGroup("send", result)],
    { showToolCalls: true, showReasoning: false },
  );
  expect(query("summary")?.textContent?.trim()).toBe("Couldn’t send message");
});

it.each([
  [
    "knowledge_save_page",
    { id: "notes", revision: 2, hash: "3".repeat(64) },
    "Saved knowledge page",
  ],
  ["knowledge_save_page", { state: "conflict" }, "Knowledge update not applied"],
  ["knowledge_save_page", { state: "accepted" }, "Knowledge update pending"],
  ["knowledge_save_page", { status: "ok" }, "Knowledge update unconfirmed"],
  [
    "knowledge_remember",
    { receipt: null, items: [{ status: "duplicate" }] },
    "Knowledge already saved",
  ],
] as const)(
  "summarizes the publication receipt after a lookup (%s, %j)",
  async (name, result, expected) => {
    const entries = [
      createMessageEntry(
        "calls",
        createAssistantMessage([
          createToolCall("read", "knowledge_lookup", {}),
          createToolCall("save", name, {}),
        ]),
      ),
      createMessageEntry("read", createToolResultMessage("read", "knowledge_lookup", "Notes")),
      createMessageEntry("save", createToolResultMessage("save", name, JSON.stringify(result))),
    ];
    await renderActivityFixture([createToolGroup("publication", entries)], {
      showToolCalls: true,
      showReasoning: false,
    });
    expect(label()).toBe(expected);
  },
);

function entryGroup(
  key: string,
  message: Record<string, unknown>,
  options?: Parameters<typeof createToolGroup>[2],
) {
  return createToolGroup(key, [createMessageEntry(key + ":entry", message)], options);
}

function group(
  key: string,
  activity: AgentActivityItem[],
  runId = "active-run",
  args?: Record<string, unknown>,
) {
  return entryGroup(
    key,
    createAssistantMessage(
      activity.map((item) =>
        createToolCall(
          item.toolCallId!,
          item.name!,
          args ?? { path: `/repo/${item.toolCallId}.ts` },
        ),
      ),
      { runId, activity },
    ),
  );
}

function prepared(key: string, status: AgentActivityItem["status"] = "running"): AgentActivityItem {
  return {
    itemId: key,
    toolCallId: key,
    kind: "tool",
    name: "read",
    title: "Read " + key,
    phase: status === "running" ? "start" : "end",
    status,
  };
}

function nestedStep(childName: string, parent: AgentActivityItem, child: AgentActivityItem) {
  const runId = "active-run";
  return entryGroup(
    "current",
    createAssistantMessage(
      [
        createToolCall("parent", "exec", { title: parent.title, code: "// Build game" }, { runId }),
        createToolCall(
          "child",
          childName,
          childName === "write" ? { path: "index.html" } : { plan: [] },
          { runId, parentToolCallId: "parent" },
        ),
      ],
      { runId, activity: [parent, child] },
    ),
  );
}

it("paints the first live command and its outcome without waiting for detail imports", () => {
  document.body.append(container);
  const args = { command: "sleep 9 && echo SAMPLE_OK", node: "ssh:Lab" };
  const draw = (phase: "start" | "result") => {
    const activity = projectAgentToolActivity({
      toolCallId: "call",
      name: "exec",
      args,
      phase,
      isError: false,
    });
    activityRoot.render([group("current", [activity], "active-run", args)], liveOptions);
  };
  draw("start");
  advanceTimersByTime(200);
  const summary = query("summary");
  expect(summary?.closest("[hidden]")).toBeNull();
  expect(label()).toBe("SSH · Lab · Running sleep 9 && echo SAMPLE_OK");
  draw("result");
  expect(query("summary")).toBe(summary);
  expect(label()).toBe("SSH · Lab · Ran sleep 9 && echo SAMPLE_OK");
});

it.each([
  ["node_exec", { node: "ssh:Lab", command: "hostname" }, "start", "SSH · Lab · Running hostname"],
  ["exec", { title: "Inspect", code: "return null" }, "start", "Inspect"],
  ["web_search", { query: "new plugin APIs" }, "start", "Searching the web for “new plugin APIs”"],
  ["lookup_record", { query: "release notes" }, "start", "Lookup Record release notes"],
  ["exec", { title: "Inspect source", code: "return null" }, "result", "Inspect source"],
  ["exec", {}, "result", "Script execution"],
  ["session_status", {}, "result", "Checked chat status"],
] as const)("renders accessible %s activity", async (name, args, phase, expected) => {
  const activity = projectAgentToolActivity({
    toolCallId: "purpose",
    name,
    args,
    phase,
    ...(name === "session_status"
      ? { isError: false }
      : phase === "result"
        ? { status: "unknown" }
        : {}),
  });
  await renderActivityFixture([group("current", [activity], "active-run", args)], liveOptions);
  advanceTimersByTime(200);
  const summary = query("summary")!;
  const icon = summary.querySelector('.chat-activity-group__icon[role="img"]');
  expect(label()).toBe(expected);
  expect(icon?.getAttribute("aria-label")).toBe(name);
  expect(icon?.hasAttribute("title")).toBe(false);
  expect(icon?.querySelector("svg")).not.toBeNull();
  if (phase === "start") {
    expect(summary.textContent?.trim()).toBe(expected);
  }
});

it("renders the OpenClaw action with one uninterrupted claw outline", async () => {
  const activity = toolActivity("openclaw", {});
  await renderActivityFixture([group("current", [activity])], liveOptions);
  advanceTimersByTime(200);
  expect(label()).toBe("OpenClaw");
  const paths = query("icon")?.querySelectorAll("svg path");
  expect(paths).toHaveLength(1);
  const outline = paths?.[0]?.getAttribute("d") ?? "";
  expect(outline.match(/[Mm]/gu)).toHaveLength(1);
  expect(outline).toMatch(/[Zz]$/u);
});

it("shows a command once when its live activity group is expanded", async () => {
  const command = "pnpm test transcript";
  const activity = toolActivity("exec", { command });
  await renderActivityFixture([group("current", [activity], "active-run", { command })], {
    ...liveOptions,
    isToolMessageExpanded: () => true,
  });
  expect(query("summary")?.textContent).not.toContain(command);
  expect(container.textContent?.split(command)).toHaveLength(2);
});

it("keeps a failed check in the details while work continues and after the run ends", async () => {
  const args = { command: "pnpm test sidebar" };
  const groups = [group("current", [toolActivity("exec", args, true)], "active-run", args)];
  for (const runActive of [true, false]) {
    await renderActivityFixture(groups, { ...liveOptions, runActive });
    advanceTimersByTime(200);
    expect(query("summary")?.textContent?.trim()).toBe("Test run");
  }
  await renderActivityFixture(groups, {
    ...liveOptions,
    runActive: false,
    isToolMessageExpanded: () => true,
  });
  expect(container.textContent).toContain(args.command);
  expect(container.textContent).toMatch(/failed|error/i);
});

it("shows the recorded automation action without expanding the live activity group", async () => {
  const args = { action: "list" };
  const activity = projectAgentToolActivity({
    toolCallId: "list",
    name: "automations",
    args,
    phase: "result",
    isError: false,
  });
  const groups = [group("current", [activity], "active-run", args)];
  let expanded = false;
  const options = {
    ...liveOptions,
    isToolMessageExpanded: () => expanded,
    onToggleToolMessageExpanded: () => (expanded = !expanded),
  };

  await renderActivityFixture(groups, options);
  advanceTimersByTime(200);
  const summary = query("summary")!;
  expect(summary.getAttribute("aria-expanded")).toBe("false");
  expect(query("body")?.hidden).toBe(true);
  const closedLabel = label();

  summary.click();
  await renderActivityFixture(groups, options);
  expect(query("summary")?.getAttribute("aria-expanded")).toBe("true");
  expect(query("body")?.textContent).toContain("Listed automations");
  expect(closedLabel).toBe("Listed automations");
});

it.each([
  ["crabbox", { action: "create" }, "running", "Creating Crabbox"],
  ["browser", { action: "status" }, "completed", "Checked browser status"],
  ["file_fetch", {}, "failed", "Fetch file"],
  ["exec", { command: "git push" }, "failed", "git push"],
  ["message", { action: "send", dryRun: true }, "running", "Preview: Send message"],
] as const)(
  "uses the recorded %s action in the closed group (%j, %s)",
  async (name, args, status, expected) => {
    const running = status === "running";
    const activity = projectAgentToolActivity({
      toolCallId: "current-action",
      name,
      args,
      phase: running ? "start" : "result",
      status,
    });
    await renderActivityFixture(
      [
        entryGroup(
          "current",
          createAssistantMessage([createToolCall("current-action", name, args)], {
            runId: "active-run",
            activity: [activity],
            __openclawToolStreamLive: running,
          }),
        ),
      ],
      liveOptions,
    );
    expect(query("summary")?.getAttribute("aria-expanded")).toBe("false");
    expectAfter(200, expected);
    if (status === "failed") {
      expect(query("outcome")?.textContent).toMatch(/failed/i);
    }
  },
);

it.each([
  [
    "message",
    {
      ok: false,
      deliveryStatus: "partial_failed",
      sentBeforeError: true,
      messageDelivery: { status: "settled", partialDelivery: true },
    },
    true,
    "Message partially delivered",
  ],
  [
    "message",
    {
      deliveryStatus: "suppressed",
      suppressionReason: "adapter_returned_no_identity",
      sentBeforeError: true,
      messageDelivery: { status: "settled", partialDelivery: true },
    },
    true,
    "Delivery unconfirmed",
  ],
  ["message", { status: "error", middlewareError: true }, true, "Delivery unconfirmed"],
  [
    "sessions_send",
    { status: "error", targetDisposition: "not_accepted" },
    true,
    "Couldn’t send message",
  ],
  ["conversations_turn", { status: "queued" }, true, "Message queued"],
  ["conversations_send", {}, true, "Delivery unconfirmed"],
  ["conversations_turn", { status: "sent" }, true, "Sent · reply unavailable"],
  [
    "sessions_send",
    { status: "accepted", replyWait: { status: "unavailable" } },
    false,
    "Sent · reply unavailable",
  ],
  ["dispatch_action", { status: "timeout", sentBeforeError: true }, true, "Sent · reply timed out"],
] as const)(
  "shows the delivery outcome of %s while the parent run is still active (%j)",
  async (name, receipt, isError, expected) => {
    const destination = {
      sessionKey: "agent:main:dashboard:review",
      message: "Please check the release",
    };
    const dispatch = name === "dispatch_action";
    const args = dispatch
      ? { id: "openclaw:core:sessions_send", args: destination }
      : name === "message"
        ? { action: "send" }
        : destination;
    const item = projectAgentToolActivity({
      name,
      args,
      toolCallId: "turn",
      phase: "result",
      isError,
    });
    await renderActivityFixture(
      [
        ...(isError ? [group("reading", [prepared("read")])] : []),
        entryGroup(
          "current",
          createAssistantMessage(
            [
              createToolCall("turn", name, args),
              createToolResultBlock("turn", name, JSON.stringify(receipt), {
                isError,
                details: dispatch ? { status: "timed_out" } : receipt,
              }),
            ],
            { runId: "active-run", activity: [item] },
          ),
        ),
      ],
      liveOptions,
    );
    advanceTimersByTime(200);
    expect(query("summary")?.textContent?.trim()).toBe(expected);
  },
);

it.each([true, false])(
  "counts a blocked send with the delivered one (run active: %s)",
  async (runActive) => {
    const args = { label: "Ops", message: "Ready" };
    const receipts = { sent: { status: "ok" }, blocked: { status: "blocked" } };
    const calls = (["sent", "blocked"] as const).map((id) => {
      const isError = id === "blocked";
      const details = receipts[id];
      return {
        blocks: [
          createToolCall(id, "sessions_send", args),
          createToolResultBlock(id, "sessions_send", JSON.stringify(details), { isError, details }),
        ],
        activity: projectAgentToolActivity({
          toolCallId: id,
          name: "sessions_send",
          args,
          phase: "result",
          isError,
          status: isError ? "blocked" : undefined,
          result: { details },
        }),
      };
    });
    await renderActivityFixture(
      [
        entryGroup(
          "current",
          createAssistantMessage(
            calls.flatMap((call) => call.blocks),
            { runId: "active-run", activity: calls.map((call) => call.activity) },
          ),
        ),
      ],
      { ...liveOptions, runActive },
    );
    advanceTimersByTime(200);
    expect(query("summary")?.textContent?.trim()).toBe("1 sent · 1 failed");
  },
);

it("keeps the icon paired with the current action as the group settles", async () => {
  const exec = toolActivity("exec", { title: "Inspect source", code: "return null" });
  const search = toolActivity("web_search", { query: "API docs" });
  const args = { code: "return null", query: "API docs" };
  const draw = async (items: AgentActivityItem[], runActive = true) =>
    await renderActivityFixture([group("current", items, "active-run", args)], {
      ...liveOptions,
      runActive,
    });
  const icon = () => query("icon");
  await draw([exec]);
  advanceTimersByTime(200);
  expect(icon()?.getAttribute("aria-label")).toBe("exec");
  advanceTimersByTime(100);
  await draw([exec, search]);
  await settleToolBridges(container);
  expect(icon()?.getAttribute("aria-label")).toBe("exec");
  advanceTimersByTime(900);
  expect(label()).toBe("Searching the web for “API docs”");
  expect(icon()?.getAttribute("aria-label")).toBe("web_search");
  await draw([exec, search], false);
  expect(label()).toBe("Searching the web for “API docs”");
  expect(icon()?.getAttribute("aria-label")).toBe("web_search");
});

const liveOptions = {
  showToolCalls: true,
  showReasoning: false,
  runActive: true,
  activityRunId: "active-run",
};

it("preserves a pending headline deadline when inline presentation splits and rejoins work", async () => {
  const inline = await inlineCommandPresentation();
  const first = { ...prepared("write-a"), name: "write" };
  const second = { ...prepared("write-b"), name: "write" };
  const draw = (includeSecond: boolean, inlineCommands: boolean) =>
    renderActivityFixture(
      [
        group("command", [{ ...prepared("command", "completed"), name: "exec" }], "active-run", {
          command: "printf ready",
        }),
        group(
          "writes",
          includeSecond ? [{ ...first, status: "completed", phase: "end" }, second] : [first],
        ),
      ],
      { ...liveOptions, inlineCommands: inlineCommands ? inline : undefined },
    );
  await draw(false, false);
  expectAfter(200, "Writing write-a.ts");
  advanceTimersByTime(100);
  await draw(true, false);
  expect(label()).toBe("Wrote write-a.ts");
  advanceTimersByTime(150);
  await draw(true, true);
  expect(query("summary")?.closest<HTMLElement>(".chat-activity-group")?.hidden).toBe(false);
  expectAfter(749, "Wrote write-a.ts");
  expectAfter(1, "Writing write-b.ts");
});

it("keeps accessible disclosure identity while the current action advances", () => {
  let expanded = false;
  const onToggle = vi.fn();
  const draw = (activity: AgentActivityItem[]) =>
    activityRoot.render([group("current", activity)], {
      ...liveOptions,
      isToolMessageExpanded: () => expanded,
      onToggleToolMessageExpanded: onToggle,
    });
  draw([prepared("first")]);
  advanceTimersByTime(200);
  const [summary, body, headline] = [query("summary")!, query("body")!, query("label")!];
  expect(summary.getAttribute("aria-expanded")).toBe("false");
  expect(summary.getAttribute("aria-controls")).toBe(body.id);
  expect(body.hidden).toBe(true);
  summary.click();
  expect(onToggle).toHaveBeenCalledWith("activity:current", false);

  advanceTimersByTime(1_000);
  draw([prepared("first", "completed")]);
  expanded = true;
  draw([prepared("first", "completed"), prepared("next")]);
  expect(label()).toBe("Reading files");
  expect(summary.getAttribute("aria-expanded")).toBe("true");
  expect(body.hidden).toBe(false);
  expect(query("label")).toBe(headline);
  expanded = false;
  draw([prepared("first", "completed"), prepared("next", "completed")]);
  expect(label()).toBe("Read next.ts");
  expect(summary.getAttribute("aria-expanded")).toBe("false");
});

it("selects only visible activity from the matching run and newest eligible group", () => {
  const groups = [
    group("old", [prepared("history", "completed")], "old-run"),
    group("current", [
      prepared("current"),
      { ...prepared("hidden"), hideFromChannelProgress: true },
      { ...prepared("suppressed"), suppressChannelProgress: true },
    ]),
    group("peer", [prepared("peer")], "peer-run"),
  ];
  activityRoot.render(groups, { ...liveOptions, activityGroupKey: "current" });
  advanceTimersByTime(200);
  expect(label()).toBe("Reading current.ts");
  activityRoot.render(groups, { ...liveOptions, activityGroupKey: "newer-group" });
  expect(label()).toBe("Reading files");
  activityRoot.render(groups, { ...liveOptions, activityRunId: "absent-run" });
  expect(label()).toBe("Reading files");
  expectAfter(3_000, "Reading files");
});

it("settles an earlier activity headline only when narration follows in the same live run", () => {
  const activity = group("current", [prepared("current")]);
  const runId = "active-run";
  const user = (key: string, extra?: Record<string, unknown>) =>
    createToolGroup(key, [createMessageEntry(key, { role: "user", content: key, ...extra })], {
      role: "user",
    });
  const steer = user("steer", { __openclaw: { idempotencyKey: "steer", steerTargetRunId: runId } });
  const indicator = { kind: "reading-indicator" as const, key: "working", startedAt: 1, runId };
  const narration = {
    ...indicator,
    kind: "stream" as const,
    key: "n",
    text: "Next.",
    isStreaming: true,
  };
  const project = (items: Parameters<typeof projectTranscriptActivity>[0]) =>
    projectTranscriptActivity(items, { runId, runActive: true });
  const submitting = user("sending", {
    __openclaw: { kind: "pending-send", state: "sending", steerTargetRunId: runId },
  });
  expect(project([activity, submitting, indicator]).activityGroupKey).toBe("current");
  const waiting = user("waiting");
  const accepted = projectTranscriptActivity(
    [activity, waiting, indicator],
    { runId, runActive: true },
    () => ({
      id: "correction",
      runId: "steer",
      acceptedAt: 1,
      state: "queued",
      message: {},
      steerNow: { status: "blocked", tools: ["exec"] },
    }),
  );
  expect(accepted.activityGroupKey).toBe("current");
  const pending = project([activity, steer, indicator, user("queued")]);
  expect(pending.activityGroupKey).toBe("current");
  activityRoot.render([activity], { ...liveOptions, ...pending });
  advanceTimersByTime(200);
  expect(container.querySelector(".text-shimmer")).not.toBeNull();
  const after = project([activity, steer, narration]);
  expect(after.activityGroupKey).toBeNull();
  activityRoot.render([activity], { ...liveOptions, ...after });
  expect(container.querySelector(".text-shimmer")).toBeNull();
  expect(label()).toBe("Reading files");
});

it("uses the newest group's live card label without inheriting an earlier failure", async () => {
  const groups = [
    entryGroup(
      "live-first",
      createToolResultMessage("call-read", "read", JSON.stringify({ error: "failed" }), {
        isError: true,
        runId: "active-run",
        activity: [toolActivity("read", {}, true, "call-read")],
      }),
    ),
    entryGroup(
      "live-second",
      {
        role: "assistant",
        runId: "active-run",
        activity: [toolActivity("edit", { path: "/repo/src/a.ts" }, false, "call-edit")],
        __openclawToolStreamLive: true,
        __openclawToolStreamResultReceived: false,
        content: [
          {
            type: "tool_use",
            id: "call-edit",
            name: "edit",
            input: { path: "/repo/src/a.ts", oldText: "old", newText: "new" },
          },
        ],
      },
      { isStreaming: true },
    ),
  ];
  const opts = { ...liveOptions, showReasoning: true };

  await renderActivityFixture(groups, opts);
  advanceTimersByTime(200);
  const activitySummary = query("summary")!;
  expect(container.querySelector(".chat-activity-group.is-open")).toBeNull();
  expect(activitySummary.getAttribute("aria-expanded")).toBe("false");
  expect(activitySummary.getAttribute("aria-label")).toBeNull();
  expect(activitySummary.classList.contains("chat-activity-group__summary--error")).toBe(false);
  expect(label()).toBe("Editing a.ts");

  await renderActivityFixture(groups, { ...opts, runActive: false });
  expect(activitySummary.textContent?.replace(/\s+/gu, " ").trim()).toBe("Changing files");
});

it.each(["failed", "blocked"] as const)(
  "preserves a nested child's %s action and urgency",
  async (status) => {
    await renderActivityFixture([group("current", [prepared("first")])], liveOptions);
    advanceTimersByTime(200);
    const parent = { ...prepared("parent"), name: "exec", title: "Executed code" };
    const nested = nestedStep("write", parent, prepared("child", status));
    await renderActivityFixture([nested], liveOptions);
    expect(label()).toBe("Write index.html");
    const summary = query("summary")?.textContent;
    if (status === "blocked") {
      expect(summary).toContain("Has blocked activity");
    } else {
      expect(summary).toContain("failed");
    }
  },
);

it.each(["failed", "blocked"] as const)(
  "keeps the script's own %s outcome after a successful child step",
  async (status) => {
    const parent = { ...prepared("parent", status), name: "exec", title: "Build release notes" };
    await renderActivityFixture(
      [nestedStep("write", parent, { ...prepared("child", "completed"), name: "write" })],
      { ...liveOptions, runActive: false },
    );
    expect(query("summary")?.textContent).toMatch(
      status === "failed" ? /Script failed · Build release notes/ : /Script.*Has blocked activity/,
    );
  },
);

it("gates newly mounted live groups without hiding durable or urgent activity", async () => {
  const liveGroup = () => container.querySelector<HTMLElement>(".chat-activity-group");
  await renderActivityFixture([group("current", [prepared("durable")])], liveOptions);
  expect(liveGroup()?.hidden).toBe(true);
  advanceTimersByTime(199);
  expect(liveGroup()?.hidden).toBe(true);
  advanceTimersByTime(1);
  expect(liveGroup()?.hidden).toBe(false);
  expect(label()).toBe("Reading durable.ts");

  activityRoot.unmount();
  activityRoot = createActivityGroupHarness(container);
  await renderActivityFixture([group("urgent", [prepared("urgent", "failed")])], liveOptions);
  expect(liveGroup()?.hidden).toBe(false);
  expect(query("summary")?.textContent).toContain("failed");

  activityRoot.unmount();
  activityRoot = createActivityGroupHarness(container);
  const burst = [prepared("first")];
  activityRoot.render([group("burst", burst)], liveOptions);
  for (let index = 1; index <= 24; index++) {
    advanceTimersByTime(40);
    burst[burst.length - 1] = { ...burst.at(-1)!, status: "completed", phase: "end" };
    burst.push(prepared(`next-${index}`));
    activityRoot.render([group("burst", [...burst])], liveOptions);
    expect(liveGroup()?.hidden).toBe(true);
  }
  advanceTimersByTime(40);
  expect(liveGroup()?.hidden).toBe(false);
  expect(label()).toBe("Reading next-24.ts");
});

it("keeps routine-only execution containers hidden throughout the run", async () => {
  const step = (status: AgentActivityItem["status"]) =>
    nestedStep(
      "progress_card",
      { ...prepared("parent", status), name: "exec", title: "Executed code" },
      { ...prepared("child", "completed"), hideFromChannelProgress: true },
    );
  await renderActivityFixture([step("running")], liveOptions);
  expect(query("summary")).toBeNull();
  await renderActivityFixture([step("completed")], { ...liveOptions, runActive: false });
  expect(query("summary")).toBeNull();
  expect(container.querySelector(".chat-tool-row__title")).toBeNull();
});

it.each([false, true])(
  "refreshes a held operation when completion and the next start coexist (duplicate start: %s)",
  (duplicateStart) => {
    activityRoot.render([group("current", [prepared("first")])], liveOptions);
    advanceTimersByTime(200);
    advanceTimersByTime(200);
    const settled = [
      ...(duplicateStart ? [prepared("first")] : []),
      prepared("first", "completed"),
    ];
    if (duplicateStart) {
      activityRoot.render([group("current", settled)], liveOptions);
      expect(label()).toBe("Read first.ts");
    }
    activityRoot.render([group("current", [...settled, prepared("next")])], liveOptions);
    expect(container.querySelector(".text-shimmer")).toBeNull();
    expectAfter(799, "Read first.ts");
    advanceTimersByTime(1);
    expect(container.querySelector(".text-shimmer")?.textContent).toBe("Reading next.ts");
  },
);

it("coalesces fast completed calls without replaying a queue or delaying their outcomes", () => {
  const items = [prepared("first")];
  const draw = () => activityRoot.render([group("current", items)], liveOptions);
  draw();
  advanceTimersByTime(200);
  advanceTimersByTime(20);
  items[0] = prepared("first", "completed");
  draw();
  for (let index = 1; index <= 30; index++) {
    advanceTimersByTime(20);
    items.push(prepared(`fast-${index}`, "completed"));
    draw();
    expect(label()).toBe("Read first.ts");
  }
  advanceTimersByTime(380);
  expect(label()).toBe("Read fast-30.ts");
  for (let index = 31; index <= 52; index++) {
    advanceTimersByTime(50);
    items.push(prepared(`fast-${index}`, "completed"));
    draw();
  }
  expect(label()).not.toBe("Read fast-30.ts");
  expect(container.querySelector(".text-shimmer")).toBeNull();
  advanceTimersByTime(20);
  items.push(prepared("blocked", "blocked"));
  draw();
  expect(label()).toBe("Read blocked.ts");
  expect(query("summary")?.textContent).toContain("Has blocked activity");
});

it("keeps an expanded execution's disclosure and live label between child commands", () => {
  const draw = (parentStatus: AgentActivityItem["status"], second = false) => {
    const exec = (key: string, status?: AgentActivityItem["status"]) => ({
      ...prepared(key, status),
      name: "exec",
    });
    const children = [exec("first", "completed"), ...(second ? [exec("second")] : [])];
    const calls = children.map((child) =>
      createToolCall(
        child.toolCallId!,
        "exec",
        { command: `printf ${child.toolCallId}` },
        { runId: "active-run", parentToolCallId: "parent" },
      ),
    );
    const parent = createToolCall("parent", "exec", { code: "await first(); await second();" });
    const activity: AgentActivityItem[] = [
      exec("parent", parentStatus),
      ...children,
      {
        itemId: "fast-mode-auto:off",
        kind: "status",
        title: "Fast",
        phase: "update",
        status: "running",
      },
    ];
    activityRoot.render(
      [
        entryGroup(
          "current",
          createAssistantMessage([parent, ...calls], { runId: "active-run", activity }),
        ),
      ],
      { ...liveOptions, isToolMessageExpanded: () => true },
    );
    flush();
  };
  draw("running");
  const disclosure = query("summary");
  expect(label()).toBe("Running commands");
  draw("running", true);
  expect(query("summary")).toBe(disclosure);
  expect(label()).toBe("Running commands");
  draw("completed");
  expect(query("summary")).toBe(disclosure);
  expect(label()).toBe("Ran printf");
});

it("shows a fast mode change as a note without taking over the activity headline", async () => {
  const read = prepared("first");
  const fast: AgentActivityItem = {
    itemId: "fast-mode-auto:off",
    kind: "status",
    title: "Fast",
    phase: "update",
    status: "running",
    summary: "Fast: auto-off(63s>=60s)",
  };
  const message = createAssistantMessage(
    [createToolCall("first", "read", { path: "/repo/first.ts" })],
    { runId: "active-run", activity: [read, fast] },
  );
  await renderActivityFixture([entryGroup("current", message)], {
    ...liveOptions,
    isToolMessageExpanded: () => true,
  });
  advanceTimersByTime(200);
  expect(label()).toBe("Reading files");
  const note = container.querySelector(".chat-status-note");
  expect(note?.textContent?.trim()).toBe("Fast mode turned off for the rest of this run");
  expect(container.textContent).not.toContain("auto-off");
  expect(container.textContent).not.toContain("Running");

  const done = createAssistantMessage(
    [createToolCall("first", "read", { path: "/repo/first.ts" })],
    { runId: "active-run", activity: [prepared("first", "completed"), fast] },
  );
  await renderActivityFixture([entryGroup("current", done)], liveOptions);
  advanceTimersByTime(200);
  expect(label()).toBe("Read first.ts");

  await renderActivityFixture([entryGroup("current", done)], { ...liveOptions, runActive: false });
  expect(label()).toBe("Read files");
});

it.each([false, true])(
  "shows a fast mode change alone as a plain note, not an empty disclosure (bubble mode: %s)",
  async (bubbleMode) => {
    const fastOn: AgentActivityItem = {
      itemId: "fast-mode-auto:on",
      kind: "status",
      title: "Fast",
      phase: "update",
      status: "running",
      summary: "💨Fast: auto-on",
    };
    const message = createAssistantMessage([], { runId: "active-run", activity: [fastOn] });
    await renderActivityFixture([entryGroup("reset", message)], {
      ...liveOptions,
      runActive: false,
      bubbleMode,
    });
    expect(query("summary")).toBeNull();
    expect(container.querySelector(".chat-status-note")?.textContent?.trim()).toBe(
      "Fast mode is back on for the next run",
    );
  },
);
