import { afterEach, describe, expect, it } from "vitest";
import type { ChatPendingInputsPage } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { sanitizeChatHistoryMessages } from "../../../../src/gateway/chat-display-projection.sanitize.ts";
import { operatorRefusalGuidance } from "../../../../src/gateway/operator-refusal.ts";
import { t } from "../../i18n/index.ts";
import { coalesceAgentRunFrames } from "./chat-agent-run-grouping.ts";
import {
  buildPendingInputItems,
  buildPendingInputQueueItems,
} from "./chat-pending-input-presentation.ts";
import { projectChatSystemNotice } from "./chat-system-notice.ts";
// @vitest-environment node
import { nativeMessage } from "./chat-thread-fixtures.test-support.ts";
import { createProps } from "./chat-thread.test-support.ts";
import { buildCachedChatItems, resetChatThreadState } from "./chat-thread.ts";
import { chatItemStartsDisplayTurn, chatItemStartsUserTurn } from "./chat-turn-boundary.ts";
import { rememberLiveTerminalRun } from "./terminal-message-identity.ts";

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
        expect(items).toMatchObject(
          stage === 1 ? canonicalOrder : [canonicalOrder[0], canonicalOrder[2], canonicalOrder[1]],
        );
        const notice = items.find((item) => item.kind === "notice");
        if (notice?.kind !== "notice") {
          throw new Error("Expected one system notice");
        }
        expect(notice.startsTurn).toBe(true);
        expect(notice.label).toBeUndefined();
        const framed = coalesceAgentRunFrames(items);
        expect(framed).toContain(notice);
        expect(framed.filter((item) => item.kind === "agent-run-frame")).toMatchObject([
          { runId: "run", boundaryId: "send:run", parts: [items[stage === 1 ? 2 : 1]] },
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
  const stopped = operatorRefusalGuidance("automation-gateway-secret-changed");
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

describe("model changes confirmed by the reply", () => {
  const modelChanges = (items: ReturnType<typeof render>) =>
    items.flatMap((item, index) => {
      if (item.kind !== "notice" || !item.modelChange) {
        return [];
      }
      const following = items[index + 1];
      const message = following?.kind === "group" ? following.messages[0]?.message : undefined;
      return [
        {
          ...item.modelChange,
          icon: item.icon,
          following: (message as { content?: unknown } | undefined)?.content,
        },
      ];
    });
  const input = (runId: string, timestamp: number, model?: string, steerTargetRunId?: string) =>
    nativeMessage("user", runId, timestamp, {
      id: `${runId}:input`,
      runId,
      steerTargetRunId,
      modelSelection: model && {
        provider: "fixture",
        model,
        previous: { provider: "fixture", model: "a" },
      },
    });
  const answer = (runId: string, timestamp: number, model: string, stopReason = "stop") => ({
    role: "assistant",
    content: `Reply from ${model}`,
    timestamp,
    __openclaw: { id: `${runId}:answer`, runId },
    provider: "fixture",
    model,
    stopReason,
  });
  const first = [input("first", 1), answer("first", 2, "a")];
  const active = [input("active", 3), answer("active", 5, "a")] as const;
  const next = input("next", 5, "b");
  const later = [input("later", 6, "b"), answer("later", 7, "b")];
  const reply = answer("next", 6, "b");
  const stopped = { ...reply, stopReason: "aborted" };
  const channel = {
    ...nativeMessage("user", "channel", 3, { id: "c" }),
    idempotencyKey: "channel-user:v1:x",
  };
  const forwarded = [
    {
      role: "assistant",
      content: "Forwarded",
      timestamp: 4,
      provenance: { kind: "inter_session", sourceTool: "sessions_send" },
    },
    answer("forwarded", 5, "b"),
  ];
  const change = (following: string, to = "b") => [
    { from: "fixture/a", to: `fixture/${to}`, icon: "brain", following },
  ];
  const fallback = {
    role: "assistant",
    provider: "openclaw",
    content: "Fallback",
    timestamp: 7,
    openclawDeliveryMirror: {
      kind: "model-fallback",
      runId: "next",
      fromModel: "fixture/a",
      toModel: "fixture/b",
    },
  };

  it.each([
    ["ordinary switch", [next, reply], change("next")],
    [
      "CLI and API routes for the same model are equivalent",
      [
        next,
        { ...reply, provider: "anthropic" },
        later[0],
        { ...later[1], provider: "claude-cli" },
        input("again", 8),
        { ...answer("again", 9, "b"), provider: "anthropic" },
      ],
      [{ from: "fixture/a", to: "anthropic/b", icon: "brain", following: "next" }],
    ],
    [
      "a changed CLI model keeps its recorded provider",
      [next, { ...reply, provider: "claude-cli" }],
      [{ from: "fixture/a", to: "claude-cli/b", icon: "brain", following: "next" }],
    ],
    [
      "accepted steer",
      [active[0], input("steer", 4, "b", "active"), active[1], ...later],
      change("later"),
    ],
    [
      "retargeted queue",
      [active[0], input("queued", 4, "b"), active[1], answer("queued", 6, "c")],
      change("queued", "c"),
    ],
    ["channel input keyed by its source", [channel, reply], change("channel")],
    [
      "an accepted steer binds a source-keyed channel input before its first reply",
      [channel, input("steer", 4, "b", "next"), reply],
      change("channel"),
    ],
    [
      "an accepted steer does not bind an unrelated queued input",
      [next, input("steer", 6, "b", "active"), answer("active", 7, "c"), answer("next", 8, "b")],
      [{ from: "fixture/c", to: "fixture/b", icon: "brain", following: "next" }],
    ],
    [
      "a Claude CLI tool result does not replace the channel prompt",
      [
        channel,
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "call", content: "done" }],
          timestamp: 4,
          __openclaw: { importedFrom: "claude-cli" },
        },
        { ...reply, api: "cli", provider: "claude-cli" },
      ],
      [{ from: "fixture/a", to: "claude-cli/b", icon: "brain", following: "channel" }],
    ],
    [
      "channel source key stored only in message metadata",
      [
        nativeMessage("user", "channel", 3, { id: "c", idempotencyKey: channel.idempotencyKey }),
        reply,
      ],
      change("channel"),
    ],
    ["a forwarded turn does not use up the change", [...forwarded, ...later], change("later")],
    [
      "a forwarded reply cannot answer an unanswered channel input",
      [channel, ...forwarded, ...later],
      change("later"),
    ],
    ["switch back before sending", [input("next", 5, "a"), answer("next", 6, "a")], []],
    ["stop before any reply", [next], []],
    ["aborted attempt", [next, stopped], []],
    ["failed attempt", [next, { ...reply, stopReason: "error" }], []],
    ["timed-out attempt", [next, { ...reply, stopReason: "timeout" }, ...later], change("later")],
    [
      "reloaded openclawAbort attempt",
      [next, { ...reply, openclawAbort: { aborted: true, runId: "next" } }, ...later],
      change("later"),
    ],
    [
      "interrupted row does not erase a prior tool step",
      [
        next,
        { ...reply, stopReason: "toolUse" },
        { ...reply, __openclaw: { id: "next:aborted", runId: "next" }, stopReason: "timeout" },
        ...later,
      ],
      change("next"),
    ],
    ["saved reply without a picker stamp", [input("next", 5), reply], change("next")],
    [
      "old reply without model metadata",
      [next, { ...reply, provider: undefined, model: undefined }],
      [],
    ],
    ["next turn after Stop", [next, stopped, ...later], change("later")],
    ["reset", [nativeMessage("system", "Reset", 3, { kind: "reset" }), next, reply], []],
    [
      "heartbeat model is not the preceding reply model",
      [{ ...answer("heartbeat", 4, "b"), __openclaw: { turnBoundary: true } }, next, reply],
      change("next"),
    ],
    [
      "late media cannot own a reply",
      [
        active[0],
        nativeMessage("user", "Late image", 4, { lateMedia: true }),
        answer("active", 5, "b"),
      ],
      change("active"),
    ],
    ["fallback explains its own route", [next, reply, fallback], []],
    [
      "legacy session-model-change row stays hidden after Stop",
      [
        {
          role: "custom",
          customType: "session-model-change",
          display: true,
          content: "Model changed from fixture/a to fixture/b.",
          details: { from: "fixture/a", to: "fixture/b" },
          timestamp: 4,
          __openclaw: { id: "legacy-stop" },
        },
        next,
        stopped,
      ],
      [],
    ],
    [
      "legacy session-model-change row does not duplicate a confirmed reply",
      [
        {
          role: "custom",
          customType: "session-model-change",
          display: true,
          content: "Model changed from fixture/a to fixture/b.",
          details: { from: "fixture/a", to: "fixture/b" },
          timestamp: 4,
          __openclaw: { id: "legacy-ok" },
        },
        next,
        reply,
      ],
      change("next"),
    ],
  ] as const)("%s", (_, tail, expected) => {
    resetChatThreadState();
    const items = render(sanitizeChatHistoryMessages([...first, ...tail]), []);
    expect(modelChanges(items)).toEqual(expected);
  });

  it("keeps live-aborted and handoff-bearing interrupted rows from confirming a switch", () => {
    const changes = (messages: unknown[]) => {
      resetChatThreadState();
      return modelChanges(render(messages, []));
    };
    const liveAborted = rememberLiveTerminalRun(
      {
        role: "assistant",
        content: [{ type: "text", text: "Partial" }],
        timestamp: 6,
        provider: "fixture",
        model: "b",
        __openclaw: { id: "next:live-aborted" },
      },
      "next",
      "aborted",
    );
    expect(changes([...first, next, liveAborted, ...later])).toEqual([
      { from: "fixture/a", to: "fixture/b", icon: "brain", following: "later" },
    ]);

    const liveAbortedHandoff = rememberLiveTerminalRun(
      {
        role: "assistant",
        content: [{ type: "text", text: "Partial" }],
        timestamp: 6,
        provider: "fixture",
        model: "b",
        __openclaw: {
          id: "next:live-handoff",
          runId: "next",
          contextHandoff: { previousModel: "fixture/a", omitted: 9 },
        },
      },
      "next",
      "aborted",
    );
    expect(changes([...first, next, liveAbortedHandoff, ...later])).toEqual([
      { from: "fixture/a", to: "fixture/b", icon: "brain", following: "later" },
    ]);

    const savedAbortedHandoff = {
      ...reply,
      openclawAbort: { aborted: true, runId: "next" },
      __openclaw: {
        id: "next:saved-handoff",
        runId: "next",
        contextHandoff: { previousModel: "fixture/a", omitted: 9 },
      },
    };
    expect(
      changes(sanitizeChatHistoryMessages([...first, next, savedAbortedHandoff, ...later])),
    ).toEqual([{ from: "fixture/a", to: "fixture/b", icon: "brain", following: "later" }]);

    const trailingLiveAborted = rememberLiveTerminalRun(
      {
        role: "assistant",
        content: [{ type: "text", text: "Partial" }],
        timestamp: 7,
        provider: "fixture",
        model: "b",
        __openclaw: { id: "next:trailing-aborted" },
      },
      "next",
      "aborted",
    );
    expect(
      changes([...first, next, { ...reply, stopReason: "toolUse" }, trailingLiveAborted, ...later]),
    ).toEqual([{ from: "fixture/a", to: "fixture/b", icon: "brain", following: "next" }]);
  });

  it("preserves a paged-out run model from an accepted steer without anchoring it", () => {
    const changes = (messages: unknown[]) => {
      resetChatThreadState();
      return modelChanges(render(sanitizeChatHistoryMessages(messages), []));
    };
    const steer = input("steer", 4, "b", "active");
    const queued = input("queued", 5, "b");
    expect(changes([steer, queued, answer("active", 6, "a"), answer("queued", 7, "b")])).toEqual(
      change("queued"),
    );
    expect(
      changes([
        answer("active", 3, "a", "error"),
        steer,
        queued,
        answer("active", 6, "a"),
        answer("queued", 7, "b"),
      ]),
    ).toEqual(change("queued"));
    expect(
      changes([steer, queued, answer("active", 6, "a", "aborted"), answer("queued", 7, "b")]),
    ).toEqual([]);
  });

  it.each([
    ["saved", "no progress", undefined, false],
    ["live", "no progress", undefined, false],
    ["saved", "hidden progress", false, false],
    ["live", "hidden progress", false, false],
    ["saved", "visible progress", true, false],
    ["live", "visible progress", true, false],
    ["saved", "hidden thought", undefined, false],
    ["live", "hidden thought", undefined, false],
    ["saved", "hidden thought after steer", undefined, false],
    ["live", "hidden thought after steer", undefined, false],
    ["saved", "shown thought", undefined, true],
    ["live", "shown thought", undefined, true],
    ["saved", "silent plugin input", undefined, false],
    ["live", "silent plugin input", undefined, false],
    ["saved", "visible media", undefined, false],
    ["live", "visible media", undefined, false],
    ["saved", "tool activity", undefined, false],
    ["live", "tool activity", undefined, false],
  ] as const)(
    "anchors a %s handoff in a paged-out run with %s",
    (source, variant, persistCommentary, showReasoning) => {
      const handoff = { previousModel: "fixture/x", omitted: 9 };
      const row = answer("active", 6, "a");
      const progressText = "Checking.";
      const thoughtContent = [{ type: "thinking", thinking: "Checking." }];
      const mediaContent = [{ type: "image", url: "/media/proof.png", mimeType: "image/png" }];
      const toolContent = [{ type: "toolCall", id: "call-1", name: "read", arguments: {} }];
      const progressRow = {
        role: "assistant",
        content: progressText,
        timestamp: 3,
        __openclaw: { id: "progress", runId: "active" },
        openclawStreamFallback: {
          source: "segment",
          itemId: "progress",
          replacementText: progressText,
        },
      };
      const thoughtRow = (timestamp: number) => ({
        role: "assistant",
        content: thoughtContent,
        timestamp,
        __openclaw: { id: "thought", runId: "active" },
      });
      const leadingByVariant: Record<typeof variant, unknown[]> = {
        "no progress": [],
        "hidden progress": [progressRow],
        "visible progress": [progressRow],
        "hidden thought": [thoughtRow(3)],
        "hidden thought after steer": [thoughtRow(4.5)],
        "shown thought": [thoughtRow(3)],
        "silent plugin input": [
          {
            role: "user",
            content: 'Browser sign-in returned tab {"target":"host","profile":"work"}.',
            timestamp: 3,
            provenance: { kind: "internal_system", sourceTool: "plugin" },
            __openclaw: { id: "plugin-in", idempotencyKey: "active:user" },
          },
        ],
        "visible media": [
          {
            role: "assistant",
            content: mediaContent,
            timestamp: 3,
            __openclaw: { id: "media", runId: "active" },
          },
        ],
        "tool activity": [
          {
            role: "assistant",
            content: toolContent,
            timestamp: 3,
            __openclaw: { id: "tool", runId: "active" },
          },
        ],
      };
      const leading = leadingByVariant[variant];
      const afterSteer = variant === "hidden thought after steer";
      const items = buildCachedChatItems(
        createProps({
          messages: sanitizeChatHistoryMessages([
            ...(afterSteer ? [] : leading),
            input("steer", 4, "b", "active"),
            ...(afterSteer ? leading : []),
            input("queued", 5, "b"),
            source === "saved"
              ? { ...row, __openclaw: { ...row["__openclaw"], contextHandoff: handoff } }
              : row,
            answer("queued", 7, "b"),
          ]),
          persistCommentary,
          showReasoning,
          liveContextHandoff:
            source === "live"
              ? { ...handoff, runId: "active", route: "fixture/a", sentAt: 4 }
              : undefined,
        }),
      );
      const anchoredBeforeLeading =
        variant === "visible progress" ||
        variant === "shown thought" ||
        variant === "visible media" ||
        variant === "tool activity";
      const following =
        variant === "visible progress"
          ? progressText
          : variant === "shown thought"
            ? thoughtContent
            : variant === "visible media"
              ? mediaContent
              : variant === "tool activity"
                ? toolContent
                : "Reply from a";
      const handoffChange = {
        from: "fixture/x",
        to: "fixture/a",
        icon: "arrowLeftRight",
        following,
      };
      const queuedChange = change("queued");
      expect(modelChanges(items)).toEqual(
        anchoredBeforeLeading ? [handoffChange, ...queuedChange] : [...queuedChange, handoffChange],
      );
    },
  );

  it.each([
    ["thought before steer (hidden)", "thought", false, false, false, false],
    ["thought before steer (shown)", "thought", false, true, false, false],
    ["thought after steer (hidden)", "thought", true, false, false, false],
    ["thought after steer (shown)", "thought", true, true, false, false],
    ["thought before steer + repeated saved", "thought", false, false, true, false],
    ["thought before steer + matching live", "thought", false, false, false, true],
    ["hidden progress before steer", "progress", false, false, false, false],
  ] as const)(
    "moves a saved handoff carried on a hidden row to the first surviving visible item: %s",
    (_label, kind, afterSteer, showReasoning, repeatSaved, withLive) => {
      resetChatThreadState();
      const handoff = { previousModel: "fixture/x", omitted: 9 };
      const thoughtContent = [{ type: "thinking", thinking: "Checking." }];
      const leading =
        kind === "progress"
          ? {
              role: "assistant",
              timestamp: 3,
              provider: "fixture",
              model: "a",
              stopReason: "stop",
              content: "Checking.",
              __openclaw: { id: "progress", runId: "active", contextHandoff: handoff },
              openclawStreamFallback: {
                source: "segment",
                itemId: "progress",
                replacementText: "Checking.",
              },
            }
          : {
              role: "assistant",
              timestamp: afterSteer ? 4.5 : 3,
              provider: "fixture",
              model: "a",
              stopReason: "stop",
              content: thoughtContent,
              __openclaw: { id: "thought", runId: "active", contextHandoff: handoff },
            };
      const row = answer("active", 6, "a");
      const items = buildCachedChatItems(
        createProps({
          messages: sanitizeChatHistoryMessages([
            ...(afterSteer ? [] : [leading]),
            input("steer", 4, "b", "active"),
            ...(afterSteer ? [leading] : []),
            input("queued", 5, "b"),
            repeatSaved
              ? { ...row, __openclaw: { ...row["__openclaw"], contextHandoff: handoff } }
              : row,
            answer("queued", 7, "b"),
          ]),
          persistCommentary: kind === "progress" ? false : undefined,
          showReasoning,
          liveContextHandoff: withLive
            ? {
                ...handoff,
                runId: "active",
                route: "fixture/a",
                reason: "rate_limit",
                sentAt: 4,
              }
            : undefined,
        }),
      );
      const handoffChange = {
        from: "fixture/x",
        to: "fixture/a",
        icon: "arrowLeftRight",
        following: showReasoning ? thoughtContent : "Reply from a",
      };
      expect(modelChanges(items)).toEqual(
        showReasoning ? [handoffChange, ...change("queued")] : [...change("queued"), handoffChange],
      );
      const handoffNotice = items.find(
        (item) => item.kind === "notice" && item.icon === "arrowLeftRight",
      );
      if (withLive) {
        expect(handoffNotice?.kind === "notice" ? handoffNotice.description : undefined).toMatch(
          /rate limit/i,
        );
      }
      if (kind === "progress") {
        const steerGroup = items.find(
          (item) =>
            item.kind === "group" &&
            item.messages.some(
              ({ message }) => (message as { content?: unknown }).content === "steer",
            ),
        );
        expect(steerGroup).toMatchObject({ kind: "group", startsActivityGroup: true });
      }
      const replyGroup = items.find(
        (item) =>
          item.kind === "group" &&
          item.messages.some(
            ({ message }) => (message as { content?: unknown }).content === "Reply from a",
          ),
      );
      expect(replyGroup).toMatchObject({ kind: "group", runId: "active" });
    },
  );

  it.each([
    { showReasoning: false, visibleAStep: true, hiddenC: false },
    { showReasoning: true, visibleAStep: true, hiddenC: false },
    { showReasoning: false, visibleAStep: false, hiddenC: false },
    { showReasoning: false, visibleAStep: false, hiddenC: true },
    { showReasoning: false, visibleAStep: false, hiddenC: true, returnToA: "saved" },
    { showReasoning: false, visibleAStep: false, hiddenC: true, returnToA: "mirror" },
  ])(
    "orders handoffs %# (reasoning=$showReasoning, visibleA=$visibleAStep, hiddenC=$hiddenC)",
    ({ showReasoning, visibleAStep, hiddenC, returnToA }) => {
      resetChatThreadState();
      const thought = [{ type: "thinking", thinking: "Checking." }];
      const toC = { previousModel: "fixture/a", omitted: 8 };
      const last = returnToA ? { previousModel: "fixture/c", omitted: 11 } : toC;
      const model = returnToA ? "a" : "c";
      const receipt = (timestamp: number, route: string, contextHandoff: typeof toC) => ({
        ...answer("active", timestamp, route),
        __openclaw: { id: `receipt-${timestamp}`, runId: "active", contextHandoff },
      });
      const mirror = {
        ...fallback,
        timestamp: 8,
        openclawDeliveryMirror: {
          ...fallback.openclawDeliveryMirror,
          runId: "active",
          fromModel: "fixture/c",
          toModel: "fixture/a",
          reason: "rate_limit",
        },
      };
      const items = buildCachedChatItems(
        createProps({
          messages: sanitizeChatHistoryMessages([
            {
              ...receipt(2, "a", { previousModel: "fixture/x", omitted: 7 }),
              content: thought,
            },
            ...(hiddenC ? [{ ...receipt(3, "c", toC), content: thought }] : []),
            input("steer", 4, "b", "active"),
            input("queued", 5, "b"),
            ...(visibleAStep ? [answer("active", 6, "a", "toolUse")] : []),
            ...(returnToA ? [{ ...receipt(6, model, last), content: thought }] : []),
            receipt(7, model, last),
            ...(returnToA === "mirror" ? [mirror] : []),
            answer("queued", 9, "b"),
          ]),
          showReasoning,
          liveContextHandoff: {
            ...last,
            runId: "active",
            route: `fixture/${model}`,
            reason: "rate_limit",
            sentAt: returnToA ? 6 : hiddenC ? 3 : 7,
          },
        }),
      );
      const opening = "Model changed from fixture/x to fixture/a.";
      const queued = [["steer"], `Model changed from fixture/${model} to fixture/b.`, ["queued"]];
      expect(
        items.flatMap<unknown>((item) => {
          if (item.kind === "group") {
            return [item.messages.map(({ message }) => (message as { content?: unknown }).content)];
          }
          if (item.kind !== "notice" && item.kind !== "divider") {
            return [];
          }
          return item.description ? [item.label, item.description] : [item.label];
        }),
      ).toEqual([
        ...(showReasoning ? [opening, [thought], ...queued] : [...queued, opening]),
        ...(visibleAStep ? [["Reply from a"]] : []),
        ...(returnToA ? ["Model changed from fixture/a to fixture/c."] : []),
        `Context handoff ${last.previousModel} → fixture/${model}`,
        "Reason: rate limit",
        [`Reply from ${model}`],
        ["Reply from b"],
      ]);
    },
  );

  it("drops a legacy session-model-change row even when details are missing", () => {
    resetChatThreadState();
    const legacy = {
      role: "custom",
      customType: "session-model-change",
      display: true,
      content: "Model changed from fixture/a to fixture/b.",
      timestamp: 4,
      __openclaw: { id: "legacy-raw" },
    };
    expect(
      render(sanitizeChatHistoryMessages([...first, legacy]), []).some(
        (item) => item.kind === "notice",
      ),
    ).toBe(false);
  });
});
