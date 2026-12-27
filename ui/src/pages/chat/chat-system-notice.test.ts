import { afterEach, describe, expect, it } from "vitest";
import type { ChatPendingInputsPage } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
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

describe("model changes follow the running turn and saved answers", () => {
  const prompt = (id: string, selected = "b", extra = {}) =>
    nativeMessage("user", id, 1, {
      id,
      idempotencyKey: id + ":user",
      modelSelection: {
        provider: "demo",
        model: selected,
        previous: { provider: "demo", model: "a" },
      },
      ...extra,
    });
  const answer = (model: string, extra = {}, metadata = {}) =>
    nativeMessage("assistant", model, 1, metadata, { provider: "demo", model, ...extra });
  const a = answer("a"),
    b = answer("b"),
    c = answer("c");
  const ask = prompt("ask"),
    next = prompt("next"),
    steer = prompt("steer", "b", { steerTargetRunId: "r" });
  const cli = answer("c", { provider: "claude-cli", api: "cli" });
  const fallback = (from = "b", to = "c", phase?: "restored", target = "demo/") => ({
    role: "assistant",
    provider: "openclaw",
    model: "delivery-mirror",
    api: "openclaw-transcript",
    timestamp: 1,
    content: "Switching",
    openclawDeliveryMirror: {
      kind: "model-fallback",
      runId: "r",
      fromModel: "demo/" + from,
      toModel: target + to,
      reason: "rate_limit",
      phase,
    },
  });
  const fail = answer(
    "b",
    { stopReason: "error" },
    { contextHandoff: { previousModel: "demo/a", omitted: 4 } },
  );
  const handoff = answer("c", {}, { contextHandoff: { previousModel: "demo/a", omitted: 2 } });
  const change = (at: number, from = "a", to = "b") => [
    at,
    "Model changed from demo/" + from + " to demo/" + to + ".",
    undefined,
  ];
  const backup = (at: number, from = "b") => [
    at,
    "Model fallback: demo/" + from + " → demo/c",
    "Reason: rate limit",
  ];
  const context = [1, "Context handoff demo/a → demo/c", "Reason: rate limit"];
  it.each([
    ["saved answer", [a, ask, b], [change(1)]],
    [
      "first tool step",
      [
        a,
        ask,
        answer("b", {
          stopReason: "toolUse",
          content: [{ type: "toolCall", id: "call", name: "read", arguments: {} }],
        }),
        b,
      ],
      [change(1)],
    ],
    ["steer", [a, steer, answer("a"), next, b], [change(3)]],
    ["start", [a, ask], [change(1)], { runId: "ask", model: "demo/b" }],
    ["steer while running", [a, ask, steer], [], { runId: "ask", model: "demo/a" }],
    ["queued behind A", [a, ask, next], [], { runId: "ask", model: "demo/a" }],
    [
      "queue starts on C",
      [a, ask, a, next],
      [change(3, "a", "c")],
      { runId: "next", model: "demo/c" },
    ],
    ["saved on expected B", [a, ask, b], [change(1)], { runId: "ask", model: "demo/b" }],
    ["saved on C instead", [a, ask, c], [change(1, "a", "c")], { runId: "ask", model: "demo/b" }],
    ["saved on A instead", [a, ask, a], [], { runId: "ask", model: "demo/b" }],
    ["live fallback", [a, ask, fallback(), c], [backup(1)], { runId: "ask", model: "demo/b" }],
    [
      "fallback awaiting answer",
      [a, ask, fallback()],
      [backup(1)],
      { runId: "ask", model: "demo/b" },
    ],
    ["reload during reply", [a, ask], [], { runId: "ask", model: undefined }],
    ["reload after reply", [a, ask, b], [change(1)]],
    ["error before answer", [a, ask, answer("b", { stopReason: "error" })], []],
    ["switch back", [a, steer, answer("a"), prompt("next", "a"), answer("a")], []],
    ["stop before answer", [a, ask], []],
    ["cut off", [a, ask, answer("b", { stopReason: "aborted" }), next, b], [change(3)]],
    ["retargeted queue", [a, ask, c], [change(1, "a", "c")]],
    ["failed handoff", [a, ask, fail], []],
    ["fallback first", [a, ask, fail, fallback(), c], [backup(1)]],
    ["fallback last", [a, ask, fail, c, fallback()], [backup(1)]],
    ["short history first", [a, ask, fail, fallback(), handoff], [context]],
    ["short history last", [a, ask, fail, handoff, fallback()], [context]],
    [
      "restoration",
      [c, ask, b, fallback("c", "b", "restored")],
      [[1, "Returned to selected model: demo/c → demo/b", "Reason: rate limit"]],
    ],
    [
      "different failed choice",
      [a, ask, fallback(), c, next, fallback("x"), answer("c")],
      [backup(1), backup(4, "x")],
    ],
    [
      "reuse after another answer",
      [a, ask, fallback(), c, next, answer("a"), prompt("last"), fallback(), answer("c")],
      [backup(1), change(4, "c", "a"), backup(7)],
    ],
    ["Claude CLI unchanged", [cli, ask], [], { runId: "ask", model: "anthropic/c" }],
    [
      "Gemini CLI unchanged",
      [answer("c", { provider: "google-gemini-cli", api: "cli" }), ask],
      [],
      { runId: "ask", model: "google/c" },
    ],
    [
      "saved Claude CLI reply with transcript marker",
      [a, ask, answer("c", { provider: "claude-cli", api: "cli" }, { importedFrom: "claude-cli" })],
      [[1, "Model changed from demo/a to anthropic/c.", undefined]],
    ],
    [
      "same model handed from API to CLI",
      [
        answer("c", { provider: "anthropic" }),
        ask,
        answer(
          "c",
          { provider: "claude-cli" },
          { contextHandoff: { previousModel: "anthropic/c", omitted: 2 } },
        ),
      ],
      [],
    ],
    [
      "fallback to a CLI model",
      [a, ask, cli, fallback("b", "c", undefined, "anthropic/")],
      [[1, "Model fallback: demo/b → anthropic/c", "Reason: rate limit"]],
    ],
    [
      "next turn while the selection is down",
      [a, ask, c, fallback(), next],
      [backup(1)],
      { runId: "next", model: "demo/b" },
    ],
    [
      "two backups in one turn",
      [a, ask, fallback("b", "d"), c, fallback("d")],
      [[1, "Model fallback: demo/b → demo/d", "Reason: rate limit"], backup(2, "d")],
    ],
    [
      "next turn after two backups",
      [a, ask, fallback("b", "d"), c, fallback("d"), next],
      [[1, "Model fallback: demo/b → demo/d", "Reason: rate limit"], backup(2, "d")],
      { runId: "next", model: "demo/b" },
    ],
    [
      "next turn after a stop with two backups",
      [
        a,
        ask,
        fallback("b", "d"),
        c,
        fallback("d"),
        next,
        fallback("b", "d"),
        answer("c", { stopReason: "aborted" }),
        prompt("last"),
      ],
      [
        [1, "Model fallback: demo/b → demo/d", "Reason: rate limit"],
        backup(2, "d"),
        [5, "Model fallback: demo/b → demo/d", "Reason: rate limit"],
      ],
      { runId: "last", model: "demo/b" },
    ],
    [
      "next turn after the second backup was stopped",
      [a, ask, fallback("b", "d"), c, next],
      [[1, "Model fallback: demo/b → demo/d", "Reason: rate limit"], change(2, "a", "c")],
      { runId: "next", model: "demo/b" },
    ],
    ["mid-turn switch", [a, ask, answer("a"), b], [change(3)]],
    ["partial page", [steer, b], []],
    ["heartbeat", [a, answer("b", {}, { turnBoundary: true }), c, next, answer("a")], []],
    ...["exec", "restart", "subagent"].map(
      (source) =>
        [
          source,
          [a, answer("b", {}, { turnBoundary: true, continuation: { source } })],
          [change(1)],
        ] as const,
    ),
    ["reset", [a, nativeMessage("system", "Reset", 1, { kind: "reset", id: "reset" }), ask, b], []],
    [
      "import and delivery",
      [
        a,
        answer("b", { api: "anthropic-messages" }, { importedFrom: "claude-cli" }),
        answer("mirror", { provider: "openclaw" }),
        next,
        answer("a"),
      ],
      [],
    ],
    ["dated response", [a, answer("a", { responseModel: "a-20261220" })], []],
    [
      "old notice",
      [
        a,
        {
          role: "custom",
          customType: "session-model-change",
          content: "changed",
          details: { from: "demo/a", to: "demo/b" },
        },
        ask,
        b,
      ],
      [change(1)],
    ],
  ] as const)("%s", (name, rows, expected, running?: { runId: string; model?: string }) => {
    const messages = rows.map((row, i) => ({ ...row, timestamp: i + 1 }));
    const items = buildCachedChatItems(
      createProps({
        messages,
        runId: running?.runId,
        runActive: Boolean(running),
        expectedModel: running?.model,
      }),
    );
    if (name === "steer") {
      expect(items[4]).toMatchObject({
        kind: "group",
        role: "user",
        messages: [{ message: { content: "next" } }],
      });
    }
    expect(
      items.flatMap((item, index) =>
        (item.kind === "notice" && item.modelChange) || (item.kind === "divider" && item.fallback)
          ? [[index, item.label, item.description]]
          : [],
      ),
    ).toEqual(expected);
  });
});
