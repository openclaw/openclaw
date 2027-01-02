import { afterEach, describe, expect, it } from "vitest";
import type { ChatPendingInputsPage } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { operatorRefusalGuidance } from "../../../../src/gateway/operator-refusal.ts";
import { messageSubagentCompletions } from "../../../../src/shared/subagent-completion.js";
import { t } from "../../i18n/index.ts";
import { chatItemGroups, coalesceAgentRunFrames } from "./chat-agent-run-grouping.ts";
import {
  buildPendingInputItems,
  buildPendingInputQueueItems,
} from "./chat-pending-input-presentation.ts";
import { subagentCompletionText } from "./chat-spawned-subagent.ts";
import { projectChatSystemNotice } from "./chat-system-notice.ts";
// @vitest-environment node
import { nativeMessage } from "./chat-thread-fixtures.test-support.ts";
import { createProps } from "./chat-thread.test-support.ts";
import { buildCachedChatItems, resetChatThreadState } from "./chat-thread.ts";
import { chatItemStartsDisplayTurn, chatItemStartsUserTurn } from "./chat-turn-boundary.ts";

const clients = [{ id: "cli", mode: "cli", displayName: "Release helper" }];
const baseMessage = nativeMessage("user", "[System] Continue the interrupted turn.", 1000, {
  id: "input-1",
  seq: 2,
  idempotencyKey: "run:user",
  transport: { clients },
});

function pending(
  message: object,
  state: ChatPendingInputsPage["items"][number]["state"] = "queued",
): ChatPendingInputsPage["items"] {
  return [
    {
      id: "input-1",
      runId: "run",
      acceptedAt: 1000,
      state,
      message: { ...message, __openclaw: { id: "pending:input-1", transport: { clients } } },
    },
  ];
}

function render(
  messages: unknown[],
  pendingInputs: ChatPendingInputsPage["items"],
  searchQuery = "",
) {
  return buildCachedChatItems(
    createProps({
      paneId: "notices",
      messages,
      pendingInputs,
      searchOpen: Boolean(searchQuery),
      searchQuery,
    }),
  );
}

it("suppresses the cancellation notice after user Stop without a message marker", () => {
  const inputs = pending({ role: "user", content: "Retained request" }, "cancelled");
  inputs[0]!.endCause = "user-stop";
  const items = render([], inputs);
  expect(items.filter((item) => item.kind === "notice")).toEqual([]);
  expect(items).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "group" })]));
});

it.each([
  ["delete", "This message did not run because the session was deleted."],
  ["reset", "This message did not run because the session was reset. Send it again if needed."],
  ["revoked", "This message did not run because access was revoked."],
  ["restart-unrecoverable", "The Gateway restarted before this message ran. Send it again."],
  ["overflow", "The queue was full, so this message did not run. Send it again."],
  ["policy-refused", "This message was blocked by a policy and did not run."],
  ["failed", "This message could not be started. Send it again."],
] as const)("projects readable cancellation copy for %s", (endCause, text) => {
  const items = projectChatSystemNotice(
    { kind: "message", key: "message", message: { role: "user", content: "Retained request" } },
    undefined,
    { status: "cancelled", key: "notice", timestamp: 1000, endCause, canResend: true },
  );
  expect(items.filter((item) => item.kind === "notice")).toEqual([
    { kind: "notice", key: "notice", timestamp: 1000, text },
  ]);
  expect(text).not.toContain(`(${endCause})`);
});

it.each([undefined, "future-cause", "toString"])(
  "keeps generic cancellation copy for %s",
  (endCause) => {
    const inputs = pending({ role: "user", content: "Retained request" }, "cancelled");
    inputs[0]!.endCause = endCause;
    expect(render([], inputs)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "notice", text: t("chat.pendingInputs.cancelled") }),
      ]),
    );
  },
);

afterEach(() => resetChatThreadState());

describe("system notices through pending-to-history promotion", () => {
  it.each([
    "Browser sign-in returned tab",
    "Browser sign-in completed. The user handed back tab",
    "Browser sign-in cancelled for",
  ])("keeps %s as a silent handoff in pending and saved chats", (prefix) => {
    const content = prefix + ' {"target":"host","profile":"work","targetId":"private-tab"}.';
    const message = {
      ...baseMessage,
      content,
      provenance: { kind: "internal_system", sourceTool: "plugin" },
    };
    const inputs = pending(message);
    const boundary = [{ kind: "notice", text: "", handoffBoundary: true }];
    expect(render([], inputs)).toMatchObject(boundary);
    expect(render([message], inputs)).toMatchObject(boundary);
    expect(render([{ ...baseMessage, content }], [])).toMatchObject([
      { kind: "group", role: "user" },
    ]);
    expect(message.content).toBe(content);
  });

  it.each(["restart-sentinel", undefined, " restart-sentinel "])(
    "preserves %s presentation, search and turn boundaries",
    (sourceTool) => {
      const text = "Two updates couldn’t be delivered.";
      const message = {
        ...baseMessage,
        content: "[System] " + text,
        provenance: { kind: "internal_system", sourceTool },
      };
      const inputs = pending(message);
      const before = { role: "user", content: "before", timestamp: 999 };
      const after = nativeMessage("assistant", "after", 1001, { runId: "run" });
      const stages = [
        [before, after],
        [before, message, after],
      ];
      for (const [stage, messages] of stages.entries()) {
        const items = render(messages, inputs);
        const canonicalOrder = [
          { kind: "group", role: "user", messages: [{ message: before }] },
          { kind: "notice", text, timestamp: 1000 },
          { kind: "group", role: "assistant", messages: [{ message: after }] },
        ];
        expect(items).toMatchObject(canonicalOrder);
        const notice = items.find((item) => item.kind === "notice");
        if (notice?.kind !== "notice") {
          throw new Error("Expected one system notice");
        }
        expect(notice.startsTurn).toBe(true);
        expect(notice.label).toBeUndefined();
        const framed = coalesceAgentRunFrames(items);
        expect(framed).toContain(notice);
        expect(framed.filter((item) => item.kind === "agent-run-frame")).toMatchObject([
          { runId: "run", boundaryId: "send:run", parts: [items[2]] },
        ]);
        expect(notice.boundaryId).toBe(stage === 1 ? "send:run" : undefined);
      }
      for (const messages of stages) {
        expect(render(messages, inputs, "after")).toMatchObject([
          { kind: "group", role: "assistant", messages: [{ message: after }] },
        ]);
      }
    },
  );

  it.each(["claude_cli_task_notification", "plugin:review-helper"])(
    "keeps %s between tool groups without starting a turn",
    (sourceTool) => {
      const call = (id: string) =>
        nativeMessage(
          "assistant",
          [{ type: "toolCall", id, name: "read", arguments: { path: `${id}.ts` } }],
          999,
          { runId: "same-run" },
        );
      const items = render(
        [
          call("before"),
          {
            ...baseMessage,
            content:
              sourceTool === "claude_cli_task_notification"
                ? "<task-notification><status>waiting</status><summary>Which folder?</summary></task-notification>"
                : "Check the folder.",
            provenance: { kind: "internal_system", sourceTool },
          },
          call("after"),
        ],
        [],
      );
      expect(items).toMatchObject([
        { kind: "group", role: "tool" },
        {
          kind: "notice",
          text:
            sourceTool === "claude_cli_task_notification" ? "Which folder?" : "Check the folder.",
        },
        { kind: "group", role: "tool" },
      ]);
      const notice = items[1]!;
      expect(chatItemStartsUserTurn(notice)).toBe(false);
      expect(chatItemStartsDisplayTurn(notice)).toBe(false);
    },
  );

  it("hides imported Claude context without removing the surrounding conversation", () => {
    const content = "This session is being continued from a previous conversation.";
    const before = { role: "user", content: "Continue the review.", timestamp: 999 };
    const after = { role: "assistant", content: "The review is complete.", timestamp: 1001 };
    const context = {
      role: "user",
      content,
      timestamp: 1000,
      provenance: { kind: "internal_system", sourceTool: "cli_harness_context" },
      __openclaw: {
        id: "context-1",
        importedFrom: "claude-cli",
        cliSessionId: "cli-1",
        externalId: "context-1",
      },
    };
    expect(render([before, context, after], [])).toMatchObject([
      { kind: "group", role: "user", messages: [{ message: before }] },
      { kind: "group", role: "assistant", messages: [{ message: after }] },
    ]);
    expect(render([before, context, after], [], content)).toEqual([]);
    const pasted = { role: "user", content, timestamp: 1002 };
    expect(render([pasted], [], content)).toMatchObject([
      { kind: "group", role: "user", messages: [{ message: pasted }] },
    ]);
    const tool = (id: string, timestamp: number) => ({
      role: "assistant",
      content: [{ type: "toolCall", id, name: "read", arguments: { path: "README.md" } }],
      timestamp,
      __openclaw: { runId: "same-run" },
    });
    expect(render([tool("before", 999), context, tool("after", 1001)], [])).toMatchObject([
      { kind: "group", role: "tool" },
      { kind: "group", role: "tool", startsActivityGroup: true },
    ]);
  });

  it("keeps a user's System prefix and sender attribution through promotion", () => {
    const inputs = pending(baseMessage);
    for (const consumed of [false, true]) {
      expect(render(consumed ? [baseMessage] : [], inputs)).toMatchObject([
        {
          kind: "group",
          role: "user",
          sourceClients: clients,
          messages: [{ message: consumed ? baseMessage : inputs[0]?.message }],
        },
      ]);
    }
  });
});

it("keeps repair instructions out of pending and saved chat while preserving quoted user text", () => {
  const message = {
    ...baseMessage,
    content: "Automation repair request from the scheduler. Private task payload.",
    provenance: { kind: "internal_system", sourceTool: "cron_failure_repair" },
  };
  expect(render([], pending(message))).toEqual([]);
  expect(render([message], [])).toEqual([]);
  expect(render([{ ...baseMessage, content: message.content }], [])).toMatchObject([
    { kind: "group", role: "user" },
  ]);
});

it("keeps ordinary automation output and presents marked alerts without a chat retry", () => {
  const message = {
    role: "assistant",
    provider: "openclaw",
    model: "automation-result",
    openclawAutomation: { kind: "cron", jobId: "inventory", runId: "run" },
    content:
      'Automation "Inventory check" failed 2 times in a row\nCause: automation script failed internally\nOpenClaw couldn\'t confirm whether a message was delivered.',
    timestamp: 1000,
  };
  const completion = { ...message, idempotencyKey: "cron-current-completion:inventory:1" };
  const missed = {
    ...completion,
    content:
      'Automation "Inventory check" did not start: model "local" was not found. Check automation history, resolve the cause, then run it again.',
  };
  expect(render([missed], [])).toMatchObject([
    { kind: "notice", failure: true, text: "“Inventory check” couldn’t start" },
  ]);
  const alert = { ...message, idempotencyKey: "cron-failure-alert:inventory:1" };
  expect(render([completion], [])).toMatchObject([{ kind: "group", role: "assistant" }]);
  expect(render([alert], [])).toMatchObject([
    {
      kind: "notice",
      failure: true,
      startsTurn: true,
      text: 'Automation "Inventory check" failed 2 times in a row',
      description: expect.stringContaining("confirm delivery"),
    },
  ]);
  const billing = {
    ...alert,
    content:
      'Automation "Daily digest" failed\nThe model provider reported a billing problem.\nAsk the provider account owner to check billing.\nThe scheduled message wasn\'t delivered.',
  };
  expect(render([billing], [])).toMatchObject([
    {
      description: expect.stringContaining(
        "check billing. The scheduled message wasn't delivered.",
      ),
    },
  ]);
  const stopped = operatorRefusalGuidance("automation-owner-removed");
  expect(
    render(
      [{ ...alert, content: `Automation "Daily digest" failed\nCause: refused\n${stopped}` }],
      [],
    ),
  ).toMatchObject([{ description: stopped }]);
  const incomplete = {
    ...alert,
    content: 'Automation "Daily digest" couldn’t complete these checks: replies_internal.',
  };
  const items = render([incomplete], []);
  expect(items).toMatchObject([
    { kind: "notice", failure: true, text: "“Daily digest” couldn’t finish all its checks" },
  ]);
  expect(JSON.stringify(items)).not.toContain("replies_internal");
  for (const [outcome, detail, guidance] of [
    ["failed", "Cause: automation script failed internally", "Open Automations to review the run."],
    ["failed", "Check automation history for details.", "Check automation history for details."],
    [
      "finished, but OpenClaw couldn’t deliver the result.",
      "Check automation history for details.",
      "The scheduled message didn’t arrive. Check the destination in Automations.",
    ],
    [
      "delivery failed",
      "Last error: private diagnostic",
      "The scheduled message didn’t arrive. Check the destination in Automations.",
    ],
  ]) {
    for (const footer of ["", "The failure alert couldn't be sent."]) {
      expect(
        render(
          [
            {
              ...alert,
              content: `Automation "Inventory check" ${outcome}\n${detail}\n${footer}`,
            },
          ],
          [],
        ),
      ).toMatchObject([{ description: [guidance, footer].filter(Boolean).join(" ") }]);
    }
  }
});

it("recognizes saved restart and automation notices in delivery mirrors", () => {
  const mirror = {
    role: "assistant",
    provider: "openclaw",
    model: "delivery-mirror",
    timestamp: 1000,
  };
  const automation = (content: string) => ({
    ...mirror,
    content,
    openclawDeliveryMirror: {
      kind: "plugin-notice",
      pluginId: "cron",
      type: "system-notice",
      data: {},
    },
  });
  const messages = [
    {
      ...mirror,
      idempotencyKey: "restart-sentinel-notice:main:1",
      content:
        "Gateway restart config-patch ok (config.patch)\nRecommended follow-up: run openclaw doctor",
    },
    automation(
      '⚠️ Automation "Health check" was auto-disabled after 3 consecutive schedule errors.\nRun `openclaw automations enable private-id`.',
    ),
    automation(
      'Automation "Health check" failed\nOpenClaw couldn’t sign in to the model provider.\nThis one-time run has ended.',
    ),
  ];
  const rows = render(messages, []);
  expect(JSON.stringify(rows)).not.toContain("private-id");
  expect(rows).toMatchObject([
    { kind: "notice", failure: true, text: "“Health check” is paused" },
    {
      kind: "notice",
      failure: true,
      description: expect.stringContaining("Models. This one-time run has ended."),
    },
  ]);
});

it.each(["restart-unrecoverable", "revoked"] as const)(
  "keeps automation output without resend controls (%s)",
  (endCause) => {
    const wake = (content: string) => ({
      role: "user",
      content,
      timestamp: 1000,
      provenance: { kind: "internal_system", sourceTool: "cron" },
    });
    const trigger = pending(wake("script job Garden check completed"))[0]!;
    expect(buildPendingInputQueueItems([{ ...trigger, queued: true }])).toEqual([]);
    const notices = (text: string) => {
      const inputs = pending(wake(text), "cancelled");
      inputs[0]!.endCause = endCause;
      return buildPendingInputItems(inputs, { canResend: true }).filter(
        (item) => item.kind === "notice" && (item.text || item.retiredPendingInput),
      );
    };
    expect(notices("script job Garden check completed")).toEqual([]);
    expect(notices("The tomatoes need watering.")).toMatchObject([
      { text: "The tomatoes need watering." },
    ]);
  },
);

it("keeps useful webhook text and hides technical triggers", () => {
  const hook = (content: string) => ({
    role: "user",
    content,
    timestamp: 1000,
    provenance: { kind: "internal_system", sourceTool: "hook" },
  });
  expect(render([hook("Ping"), hook("The invoice is overdue.")], [])).toMatchObject([
    { kind: "notice", text: "The invoice is overdue." },
  ]);
});

it("routes helper progress through activity while failures stay visible with tools hidden", () => {
  const task = (content: string) => ({
    role: "user",
    content,
    timestamp: 1000,
    provenance: { kind: "internal_system", sourceTool: "task" },
  });
  const progress = task("codex: The test run completed.");
  expect(render([progress], [])).toMatchObject([
    {
      kind: "group",
      role: "tool",
      messages: [
        {
          message: {
            activity: [{ kind: "helper-update", progressText: "The test run completed." }],
          },
        },
      ],
    },
  ]);
  const inputs = pending(progress, "cancelled");
  inputs[0]!.endCause = "restart-unrecoverable";
  const pendingItems = (showToolCalls: boolean) =>
    buildCachedChatItems(
      createProps({
        paneId: "pending-progress",
        pendingInputs: inputs,
        showToolCalls,
      }),
    );
  expect(pendingItems(true)).toMatchObject([{ kind: "group", role: "tool" }]);
  expect(
    pendingItems(false).some((item) =>
      item.kind === "notice" ? item.text || item.retiredPendingInput : item.kind === "group",
    ),
  ).toBe(false);
  const items = buildCachedChatItems(
    createProps({
      paneId: "quiet",
      messages: [progress, task("codex run failed: raw error")],
      showToolCalls: false,
    }),
  );
  expect(items).toMatchObject([
    { kind: "notice", failure: true, text: "A helper couldn’t finish its task" },
  ]);
  expect(JSON.stringify(items)).not.toContain("raw error");
  expect(render([], pending(task("codex run failed: raw error"), "cancelled"))).toMatchObject([
    { kind: "notice", failure: true, text: "A helper couldn’t finish its task" },
  ]);
});

it("collapses command output recovered after a restart and keeps it literal", () => {
  const output = "Exec completed (amber-at, code 0, 4m):\n# step 1\n* __init__ ok\n```done```";
  const items = render(
    [
      {
        role: "custom",
        customType: "legacy-owed-exec-result:input-1",
        content: `Command output recovered after restart. The agent didn't see this output, and no reply was started.\n\n${output}`,
        display: true,
        timestamp: 3000,
      },
    ],
    [],
  );
  expect(items).toMatchObject([
    {
      kind: "notice",
      label: "Command output recovered after restart",
      collapsedBody: true,
      text: `Command output recovered after restart. The agent didn't see this output, and no reply was started.\n\n\`\`\`\`text\n${output}\n\`\`\`\``,
    },
  ]);
});

describe("server notices without a dedicated renderer", () => {
  const custom = (customType: string, fields: Record<string, unknown> = {}) => ({
    kind: "message" as const,
    key: customType,
    message: {
      role: "custom",
      customType,
      content: `Notice from ${customType}.`,
      display: true,
      timestamp: 3000,
      ...fields,
    },
  });

  it("joins helper updates into one row per name", () => {
    const update = (index: number, details: Record<string, unknown>) => ({
      ...custom("subagent-completion-notice", { content: "Task update saved.", details }).message,
      timestamp: 3000 + index,
      __openclaw: { id: `update-${index}`, seq: index + 1 },
    });
    const rowTexts = (groups: ReturnType<typeof chatItemGroups>) =>
      groups.flatMap((group) =>
        group.messages.map(({ message }) =>
          subagentCompletionText(messageSubagentCompletions(message)),
        ),
      );
    const helper = (runId: string, label: string, outcome?: "failed") => ({
      waiting: false,
      completions: [{ runId, sessionKey: `agent:main:subagent:${label}`, label, outcome }],
    });
    const groups = render(
      [
        update(0, helper("one", "parser", "failed")),
        update(2, helper("two", "parser", "failed")),
        update(3, helper("three", "parser", "failed")),
        update(4, helper("three", "parser", "failed")),
        update(5, helper("four", "docs", "failed")),
        update(6, helper("five", "docs")),
      ],
      [],
    ).flatMap((item) => chatItemGroups(item));
    expect(rowTexts(groups)).toEqual(["docs finished\nparser failed 3 times\ndocs failed"]);

    const older = { waiting: false, childSessionKey: "agent:main:subagent:older" };
    const olderRows = render([update(0, older), update(1, older)], []);
    expect(rowTexts(olderRows.flatMap((item) => chatItemGroups(item)))).toEqual([
      "An agent sent an update 2 times",
    ]);

    const searched = render(
      [update(0, helper("one", "parser", "failed")), update(1, helper("two", "docs"))],
      [],
      "parser failed",
    );
    expect(rowTexts(searched.flatMap((item) => chatItemGroups(item)))).toEqual(["parser failed"]);

    const withoutTools = buildCachedChatItems(
      createProps({
        paneId: "no-tools",
        messages: [update(0, helper("one", "parser", "failed"))],
        showToolCalls: false,
      }),
    );
    expect(rowTexts(withoutTools.flatMap((item) => chatItemGroups(item)))).toEqual([
      "parser failed",
    ]);

    const [unknown] = render([update(0, { waiting: false })], []);
    expect(unknown).toMatchObject({ kind: "notice", text: "An agent sent an update" });

    const [waiting] = render([update(0, { waiting: true })], []);
    expect(waiting).toMatchObject({ kind: "notice", text: "A task needs your input." });
  });

  it("keeps unknown text visible without a sender or heading", () => {
    const message = custom("example.future-notice").message;
    const items = render([message], []);
    expect(items).toMatchObject([{ kind: "notice", text: message.content }]);
    expect(items[0]).not.toHaveProperty("label");
  });

  it.each([
    ["a failed run", custom("run-failed-before-reply", { details: { error: "boom" } })],
    ["a failed workspace recovery", custom("cloud-workspace-recovery-failed")],
    [
      "a workspace conflict",
      custom("cloud-workspace-conflict", {
        details: {
          paths: ["notes.txt"],
          stagedResultRef: "refs/openclaw/worker-results/synthetic-1",
          totalCount: 1,
        },
      }),
    ],
    [
      "nested tool activity",
      custom("openclaw.nested-tool.v1", {
        content: [{ type: "toolCall", id: "call-1", name: "exec", arguments: {} }],
      }),
    ],
    [
      "an image without text",
      custom("example.image", {
        content: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
      }),
    ],
  ])("leaves %s to its own renderer", (_name, item) => {
    expect(projectChatSystemNotice(item)).toEqual([item]);
  });
});

describe("plugin steering notices", () => {
  it.each([
    [{ pluginId: "release-helper", pluginName: "Release Helper" }, "Release Helper"],
    [{ pluginId: "review-helper" }, "review-helper"],
    [{ pluginId: "review-helper", pluginName: " " }, "review-helper"],
    [undefined, "review-helper"],
  ] as const)(
    "uses plugin attribution without starting an operator turn: %j",
    (pluginSteering, name) => {
      const before = { role: "user", content: "Review the patch.", timestamp: 999 };
      const steering = {
        ...baseMessage,
        content: "Check the rollback path before continuing.",
        provenance: {
          kind: "internal_system",
          sourceTool: `plugin:${pluginSteering?.pluginId ?? "review-helper"}`,
        },
        __openclaw: { ...baseMessage["__openclaw"], pluginSteering },
      };
      const after = nativeMessage("assistant", "The rollback path is safe.", 1001, {
        runId: "run",
      });

      const items = render([before, steering, after], []);
      expect(items).toMatchObject([
        { kind: "group", role: "user", messages: [{ message: before }] },
        {
          kind: "notice",
          icon: "compass",
          label: name,
          text: steering.content,
          timestamp: 1000,
          collapsedBody: true,
          showTimestamp: true,
        },
        { kind: "group", role: "assistant", messages: [{ message: after }] },
      ]);
      const notice = items.find((item) => item.kind === "notice");
      expect(notice).not.toHaveProperty("startsTurn");
      if (!notice) {
        throw new Error("Expected a plugin steering notice");
      }
      expect(chatItemStartsUserTurn(notice)).toBe(false);
      expect(chatItemStartsDisplayTurn(notice)).toBe(false);
      expect(coalesceAgentRunFrames(items)).toMatchObject([
        { kind: "group", role: "user" },
        { kind: "notice", label: name },
        { kind: "agent-run-frame", runId: "run", boundaryId: "send:run" },
      ]);
      expect(render([before, steering, after], [], "rollback")).toMatchObject([
        { kind: "notice", text: steering.content },
        { kind: "group", role: "assistant" },
      ]);
    },
  );

  it.each([
    { role: "user", provenance: { kind: "external_user", sourceTool: "plugin:review-helper" } },
    {
      role: "assistant",
      provenance: { kind: "internal_system", sourceTool: "plugin:review-helper" },
    },
  ])("does not treat unrelated plugin-tagged messages as steering: %j", (fields) => {
    const item = {
      kind: "message" as const,
      key: "not-steering",
      message: {
        ...baseMessage,
        ...fields,
        __openclaw: { pluginSteering: { pluginId: "review-helper", pluginName: "Review Helper" } },
      },
    };
    expect(projectChatSystemNotice(item)).toEqual([item]);
  });
});

describe("skill review notices", () => {
  const notice = (skills: unknown) => ({
    role: "assistant",
    content: [{ type: "text", text: "💾 Learned: updated `deploy-staging`." }],
    provider: "openclaw",
    model: "delivery-mirror",
    timestamp: 2000,
    openclawDeliveryMirror: {
      kind: "plugin-notice",
      pluginId: "skill-workshop",
      type: "skills-changed",
      data: {
        agentId: "main",
        runId: "skill-workshop-review:r1",
        skills,
      },
    },
    __openclaw: { id: "notice-1", seq: 3 },
  });
  const question = { role: "user", content: "deploy it", timestamp: 1000 };
  const answer = nativeMessage("assistant", "Deployed.", 1500, { runId: "run" });

  it.each([
    [{ idempotencyKey: "skill-workshop-notice:review" }, true],
    [{ __openclaw: { idempotencyKey: "skill-workshop-notice:review" } }, true],
    [{ idempotencyKey: "ordinary-delivery" }, false],
    [{ idempotencyKey: "skill-workshop-notice:" }, false],
    [{ idempotencyKey: "skill-workshop-notice:review", provider: "model-provider" }, false],
    [{ idempotencyKey: "skill-workshop-notice:review", model: "model-output" }, false],
    [{ idempotencyKey: "skill-workshop-notice:review", role: "user" }, false],
    [
      {
        idempotencyKey: "skill-workshop-notice:review",
        openclawDeliveryMirror: {
          kind: "skill-workshop-change",
          agentId: "main",
          runId: "review",
          skills: [{ name: "deploy-staging", action: "updated" }],
        },
      },
      true,
    ],
  ])("uses legacy notice provenance, not Learned text: %j", (fields, projected) => {
    const item = {
      kind: "message" as const,
      key: "legacy-notice",
      message: {
        role: "assistant",
        provider: "openclaw",
        model: "delivery-mirror",
        content: "💾 Learned: updated deploy-staging.",
        timestamp: 2000,
        ...fields,
      },
    };
    expect(projectChatSystemNotice(item)).toEqual(
      projected
        ? [{ kind: "notice", key: item.key, text: item.message.content, timestamp: 2000 }]
        : [item],
    );
  });

  it("renders a marked review notice natively and keeps malformed markers as text", () => {
    const skills = [{ name: "deploy-staging", action: "updated", summary: "rollback" }];
    expect(render([question, answer, notice(skills)], [])).toMatchObject([
      { kind: "group", role: "user" },
      { kind: "group", role: "assistant", messages: [{ message: answer }] },
      {
        kind: "notice",
        text: "",
        timestamp: 2000,
        skillChanges: {
          agentId: "main",
          runId: "skill-workshop-review:r1",
          skills,
        },
      },
    ]);

    const malformed = notice([{ name: "deploy-staging", action: "renamed" }]);
    const items = render([question, malformed], []);
    expect(items.some((item) => item.kind === "notice")).toBe(false);
    expect(items).toMatchObject([
      { kind: "group", role: "user" },
      { kind: "group", role: "assistant", messages: [{ message: malformed }] },
    ]);
  });
});

it("records only submitted model transitions and coalesces repeated queued selections", () => {
  const submitted = (id: string, model: string, previous = "a") =>
    nativeMessage("user", id, Number(id), {
      id,
      modelSelection: {
        provider: "fixture",
        model,
        previous: { provider: "fixture", model: previous },
      },
    });
  const labels = (messages: unknown[]) =>
    render(messages, []).flatMap((item) =>
      item.kind === "notice" && item.icon === "brain" ? [item.label] : [],
    );

  expect(labels([submitted("1", "a")])).toEqual([]);
  const before = {
    role: "assistant",
    provider: "fixture",
    model: "a",
    content: "Previous answer",
    timestamp: 0,
  };
  const first = submitted("2", "c");
  expect(labels([before, first])).toEqual(["Model changed from fixture/a to fixture/c."]);
  expect(labels([{ ...before, model: "fallback-b" }, submitted("2", "a")])).toEqual([]);
  const lateMedia = submitted("3", "a");
  const history = [
    before,
    first,
    { ...lateMedia, __openclaw: { ...lateMedia["__openclaw"], lateMedia: true } },
    submitted("5", "c"),
    submitted("6", "b"),
  ];
  expect(labels(history)).toEqual([
    "Model changed from fixture/a to fixture/c.",
    "Model changed from fixture/c to fixture/b.",
  ]);
  expect(labels([submitted("3", "c"), submitted("4", "c")])).toEqual([]);
});

it.each([
  ["accepted steer", "run", false, "b", 4],
  ["switch back", "run", false, "a", null],
  ["history starts at the steer", "run", true, "b", null],
  ["another pick after a steer at the start of history", "run", true, "c", null],
  ["queued as a normal prompt", undefined, false, "b", 2],
] as const)("places the model notice for %s", (_, target, truncated, model, expected) => {
  const a = { provider: "fixture", model: "a" };
  const b = { provider: "fixture", model: "b" };
  const history = [
    nativeMessage("user", "start", 1, { modelSelection: a }),
    nativeMessage("assistant", "working", 2, { runId: "run" }),
    nativeMessage("user", "follow-up", 3, {
      modelSelection: { ...b, previous: a },
      ...(target ? { steerTargetRunId: target } : {}),
    }),
    nativeMessage("assistant", "done", 4, { runId: target ?? "other" }),
    nativeMessage("user", "next", 5, { modelSelection: { ...b, model, previous: b } }),
  ];
  const items = render(truncated ? history.slice(2) : history, []);
  const notices = items.flatMap((item, index) => {
    const next = items[index + 1];
    return item.kind === "notice" && item.modelChange
      ? [[item.label, next?.kind === "group" && next.messages[0]?.message]]
      : [];
  });
  expect(notices).toEqual(
    expected === null ? [] : [["Model changed from fixture/a to fixture/b.", history[expected]]],
  );
});

it.each([undefined, "a", "b"])(
  "keeps the channel prompt's model when the steer selects %s",
  (model) => {
    const a = { provider: "fixture", model: "a" };
    const selection = model && { provider: "fixture", model };
    const next = nativeMessage("user", "next", 4, {
      modelSelection: { provider: "fixture", model: "b", previous: selection ?? a },
    });
    const items = render(
      [
        nativeMessage("user", "start", 1, {}),
        nativeMessage("user", "follow-up", 2, {
          steerTargetRunId: "run",
          ...(selection ? { modelSelection: { ...selection, previous: a } } : {}),
        }),
        nativeMessage("assistant", "done", 3, { runId: "run" }),
        next,
      ],
      [],
    );
    expect(items.flatMap((item) => (item.kind === "notice" ? [item.label] : []))).toEqual([
      "Model changed from fixture/a to fixture/b.",
    ]);
    const following = items[items.findIndex((item) => item.kind === "notice") + 1];
    expect(following?.kind === "group" && following.messages[0]?.message).toBe(next);
  },
);

it("waits for the original prompt when history starts at the second steer", () => {
  const a = { provider: "fixture", model: "a" };
  const b = { provider: "fixture", model: "b" };
  const c = { provider: "fixture", model: "c" };
  const history = [
    nativeMessage("user", "start", 1, { modelSelection: a }),
    nativeMessage("user", "first", 2, {
      steerTargetRunId: "run",
      modelSelection: { ...b, previous: a },
    }),
    nativeMessage("user", "second", 3, {
      steerTargetRunId: "run",
      modelSelection: { ...c, previous: b },
    }),
    nativeMessage("assistant", "done", 4, { runId: "run" }),
    nativeMessage("user", "next", 5, { modelSelection: { ...c, previous: c } }),
  ];
  expect(render(history.slice(2), []).some((item) => item.kind === "notice")).toBe(false);
  expect(
    render(history, []).flatMap((item) => (item.kind === "notice" ? [item.label] : [])),
  ).toEqual(["Model changed from fixture/a to fixture/c."]);
});

it("does not invent a model change without a previous selection", () => {
  const first = nativeMessage("user", "First input", 1, {
    id: "first",
    modelSelection: { provider: "fixture", model: "a" },
  });
  expect(render([first], []).some((item) => item.kind === "notice")).toBe(false);
});
