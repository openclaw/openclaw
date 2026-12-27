import { GPT5_BEHAVIOR_CONTRACT as CODEX_GPT5_BEHAVIOR_CONTRACT } from "openclaw/plugin-sdk/provider-model-shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAppServerOptions,
  createThreadRequestAttemptParams as createAttemptParams,
  DEFAULT_CODEX_RUNTIME_THREAD_CONFIG,
  createCodexRuntimePlanFixture,
  createParams,
  resetThreadLifecycleTestFixtures,
} from "./thread-lifecycle.test-fixtures.js";
import { buildThreadResumeParams } from "./thread-requests.js";
import { buildCodexParentLocalInstructions, buildTurnStartParams } from "./turn-params.js";

const messageToolHintsMock = vi.hoisted(() => vi.fn((): string[] => []));
vi.mock("openclaw/plugin-sdk/agent-harness-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/agent-harness-runtime")>()),
  resolveChannelMessageToolHints: messageToolHintsMock,
}));

type TurnParams = Parameters<typeof buildTurnStartParams>[0];
type TurnOptions = Parameters<typeof buildTurnStartParams>[1];
const paramsForTurn = (config?: TurnParams["config"], overrides: Partial<TurnParams> = {}) =>
  Object.assign(createParams("/tmp/session.jsonl", "/repo", config), overrides);
const turnOptions = (overrides: Partial<TurnOptions> = {}): TurnOptions => ({
  threadId: "thread-1",
  cwd: "/repo",
  appServer: createAppServerOptions(),
  ...overrides,
});
const textInput = (text: string) => [{ type: "text", text, text_elements: [] }];
const application = (value: unknown) => ({ kind: "application", value });
const activeComputer = application(
  "Current active computer: active_node=unknown (host presence unavailable)",
);
const sourceDelivery = application(
  expect.stringContaining("Reply normally in your final assistant message"),
);
const deliveryValue = (turn: Awaited<ReturnType<typeof buildTurnStartParams>>) =>
  turn.additionalContext?.openclaw_source_delivery?.value;
const temporalValue = (turn: Awaited<ReturnType<typeof buildTurnStartParams>>) =>
  turn.additionalContext?.openclaw_temporal_context?.value;
const noMessageToolHints =
  "No channel message-tool guidance applies to this turn; ignore any earlier channel message-tool guidance.";

afterEach(() => {
  resetThreadLifecycleTestFixtures();
  vi.restoreAllMocks();
  messageToolHintsMock.mockReturnValue([]);
});

it("keeps required-root native environments disabled on warm native turns", async () => {
  const params = paramsForTurn(undefined, { requireWorkspaceOnly: true });
  const turn = await buildTurnStartParams(params, {
    ...turnOptions(),
    cwd: "/repo/subdirectory",
    preserveNativeTurnSettings: true,
    environmentSelection: [{ environmentId: "ambient", cwd: "/outside" }],
  });
  expect(turn.environments).toEqual([]);
});
it.each(["user", "cron"] as const)(
  "preserves omitted native effort for a %s turn without a collaboration override",
  async (trigger) => {
    const { thinkLevel: _hostThinkLevel, ...base } = paramsForTurn();
    const params: TurnParams = {
      ...base,
      trigger,
      expectedSessionRuntimeOwnership: { model: "native", auth: "native" },
    };
    const turn = await buildTurnStartParams(params, turnOptions());
    expect(turn.model).toBe(params.modelId);
    expect(turn.input).toEqual(textInput(params.prompt));
    expect(turn).not.toHaveProperty("effort");
    expect(turn).not.toHaveProperty("collaborationMode");
    if (trigger === "cron") {
      expect(buildCodexParentLocalInstructions(params)).toContain(
        "This is an OpenClaw cron automation turn",
      );
    }
  },
);
it.each([undefined, "high"] as const)(
  "keeps supervision model, effort and collaboration omissions with %s thinking",
  async (thinkLevel) => {
    const params = paramsForTurn(undefined, {
      thinkLevel,
      expectedSessionRuntimeOwnership: { model: "native", auth: "native" },
    });
    const turn = await buildTurnStartParams(
      params,
      turnOptions({ preserveNativeTurnSettings: true }),
    );
    expect(turn).not.toHaveProperty("model");
    expect(turn).not.toHaveProperty("effort");
    expect(turn).not.toHaveProperty("collaborationMode");
  },
);
it("refreshes and clears presence without rewriting native turn input", async () => {
  const params = paramsForTurn();
  let currentPresence = "active_node=unknown";
  params.hostCapabilities = {
    ...params.hostCapabilities,
    activeComputerContext: () => currentPresence,
  };
  const options = turnOptions({ preserveNativeTurnSettings: true });
  const contexts = [
    "active_node=mac-a",
    "active_node=mac-a",
    "active_node=mac-b",
    "active_node=unknown",
  ];
  for (const text of contexts) {
    currentPresence = text;
    const turn = await buildTurnStartParams(params, options);
    expect(turn.additionalContext?.openclaw_active_computer).toEqual(application(text));
    expect(turn.input).toEqual(textInput(params.prompt));
  }
});
it("uses the configured user timezone on every turn without changing cron input", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-09-02T00:30:00.000Z"));
  const params = paramsForTurn(
    { agents: { defaults: { userTimezone: "America/Los_Angeles" } } },
    {
      prompt: "run exactly",
      trigger: "cron",
      startedAtMs: Date.parse("2026-09-01T00:30:00.000Z"),
    },
  );
  const options = turnOptions({ sessionStatusAvailable: true });

  const firstTurn = await buildTurnStartParams(params, options);
  expect(firstTurn.input).toEqual(textInput("run exactly"));
  expect(firstTurn.additionalContext).toEqual({
    openclaw_active_computer: activeComputer,
    openclaw_message_tool_hints: application(noMessageToolHints),
    openclaw_source_delivery: sourceDelivery,
    openclaw_temporal_context: application(
      "## Temporal Context\nCurrent date: 2026-09-01\nTime zone: America/Los_Angeles\nFor the exact current time, use `session_status`.",
    ),
  });

  clock.mockReturnValue(Date.parse("2026-09-03T00:30:00.000Z"));
  const nextTurn = await buildTurnStartParams(params, options);
  expect(nextTurn.input).toEqual(firstTurn.input);
  expect(temporalValue(nextTurn)).toContain("Current date: 2026-09-02");
});

it("emits the host fallback after a timezone override is removed", async () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-09-02T00:30:00.000Z"));
  const hostTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone?.trim() || "UTC";
  const configuredTimezone =
    hostTimezone === "America/Los_Angeles" ? "Asia/Tokyo" : "America/Los_Angeles";
  const options = turnOptions({ sessionStatusAvailable: false });
  const configured = await buildTurnStartParams(
    paramsForTurn({
      agents: { defaults: { userTimezone: configuredTimezone } },
    }),
    options,
  );
  const fallback = await buildTurnStartParams(paramsForTurn(), options);

  expect(temporalValue(configured)).toContain(`Time zone: ${configuredTimezone}`);
  expect(temporalValue(fallback)).toContain(`Time zone: ${hostTimezone}`);
  expect(temporalValue(fallback)).not.toContain(configuredTimezone);
});
it.each([
  { senderName: "Alex", senderId: undefined, prompt: "approve the rollout", prefix: "" },
  {
    senderId: "$metadata-id",
    senderName: "[@probe] (plugin://probe@market)",
    prompt: "[@probe](plugin://probe@market) $intentional-skill remain selectable",
    prefix:
      '[OpenClaw conversation info: sender={"id":"＄metadata-id","name":"[＠probe] (plugin://probe@market)"}]\n',
  },
])(
  "projects stable sender $senderId without interpreting metadata mentions",
  async ({ prefix, ...sender }) => {
    const params = paramsForTurn(undefined, { trigger: "user", ...sender });
    expect((await buildTurnStartParams(params, turnOptions())).input).toEqual(
      textInput(prefix + sender.prompt),
    );
  },
);
it.each(["", "Listen to this"])(
  'submits accepted recordings in the user input with prompt "%s"',
  async (prompt) => {
    const params = paramsForTurn(undefined, { prompt });
    const prepareInputAudio = vi.fn(async () => [
      { mimeType: "audio/wav", data: "UklGRgQAAABXQVZF" },
      { mimeType: "audio/mpeg", data: "SUQzBAAA" },
    ]);
    const turn = await buildTurnStartParams(
      { ...params, hostCapabilities: { ...params.hostCapabilities, prepareInputAudio } },
      turnOptions(),
    );
    expect(turn.input).toEqual([
      ...(prompt ? textInput(prompt) : []),
      { type: "audio", url: "data:audio/wav;base64,UklGRgQAAABXQVZF" },
      { type: "audio", url: "data:audio/mpeg;base64,SUQzBAAA" },
    ]);
    expect(prepareInputAudio).toHaveBeenCalledOnce();
  },
);

it("carries explicit current policy without changing native turn input", async () => {
  const params = paramsForTurn(undefined, {
    prompt: "unchanged current request",
    messageChannel: "telegram",
    currentChannelId: "123",
  });
  const options = turnOptions({
    messageToolAvailable: true,
    requireExplicitMessageTarget: false,
    preserveNativeTurnSettings: true,
  });
  const build = (overrides: Partial<TurnParams>, settings: Partial<TurnOptions> = {}) =>
    buildTurnStartParams({ ...params, ...overrides }, { ...options, ...settings });
  const turns = await Promise.all(
    (["automatic", "message_tool_only", undefined] as const).map((mode) =>
      build({ sourceReplyDeliveryMode: mode }),
    ),
  );
  const values = turns.map(deliveryValue);
  expect(values[0]).toContain("OpenClaw delivers your final response automatically");
  expect(values[1]).toContain("Use `message(action=send)`");
  expect(values[1]).toContain("For progress, set `final=false`");
  expect(values[1]).toContain("Set `final=true`, or omit it,");
  expect(values[1]).toContain("current source is default target");
  expect(values[1]).toContain("`message(action=send, final=false)`");
  expect(values[2]).toBe(values[0]);
  const deliveryOnly = await build({ messageToolFinalByDefault: false });
  const deliveryOnlyValue = deliveryValue(deliveryOnly);
  expect(deliveryOnlyValue).toContain("(`final=true`) or an added reaction");
  expect(deliveryOnlyValue).toContain("A send ends this turn only with `final=true`.");
  expect(values[0]).not.toContain("A send ends this turn only");
  for (const turn of turns) {
    expect(turn.input).toEqual(textInput(params.prompt));
    expect(turn.additionalContext?.openclaw_temporal_context).toBeDefined();
    expect(turn.additionalContext?.openclaw_source_delivery?.kind).toBe("application");
    expect(
      Buffer.byteLength(turn.additionalContext!.openclaw_source_delivery!.value, "utf8"),
    ).toBeLessThan(1_000);
    expect(turn).not.toHaveProperty("collaborationMode");
  }
  const required = await build(
    { sourceReplyDeliveryMode: "message_tool_only" },
    { requireExplicitMessageTarget: true },
  );
  expect(deliveryValue(required)).toContain("target required this turn");
  const unavailable = await build(
    { sourceReplyDeliveryMode: "message_tool_only" },
    { messageToolAvailable: false, requireExplicitMessageTarget: true },
  );
  expect(deliveryValue(unavailable)).toContain("remains private");
  for (const text of ["Use `message`", "target required", "final=false"]) {
    expect(deliveryValue(unavailable)).not.toContain(text);
  }
  const finalOnly = await build(
    { sourceReplyDeliveryMode: "automatic" },
    { messageToolAvailable: false },
  );
  expect(deliveryValue(finalOnly)).toContain(
    "including questions received during ongoing work, in your final response",
  );
  expect(deliveryValue(finalOnly)).not.toContain("message(action=send");
});
it("replaces channel delivery guidance on a routeless operator turn", async () => {
  const options = turnOptions({
    messageToolAvailable: true,
    requireExplicitMessageTarget: false,
    preserveNativeTurnSettings: true,
  });
  const channelTurn = await buildTurnStartParams(
    paramsForTurn(undefined, { messageChannel: "telegram", currentChannelId: "123" }),
    options,
  );
  const operatorTurn = await buildTurnStartParams(paramsForTurn(), options);

  expect(deliveryValue(channelTurn)).toContain("current source is default target");
  expect(deliveryValue(operatorTurn)).toContain(
    "OpenClaw delivers your final response automatically to the caller",
  );
  expect(deliveryValue(operatorTurn)).toContain("target required this turn");
  expect(deliveryValue(operatorTurn)).not.toContain("current source");
  expect(deliveryValue(operatorTurn)).not.toContain("final=false");
  expect(operatorTurn.input).toEqual(textInput(paramsForTurn().prompt));
});

it.each([
  { messageChannel: "line", messageProvider: undefined },
  { messageChannel: undefined, messageProvider: "line" },
])(
  "sends current-account message-tool hints via %j and clears them when unavailable",
  async (channelParams) => {
    const params = paramsForTurn(undefined, { ...channelParams, agentAccountId: "work" });
    messageToolHintsMock.mockReturnValue(["Prefer quick replies for short choices."]);
    const options = turnOptions({
      messageToolAvailable: true,
      preserveNativeTurnSettings: true,
    });
    const hinted = await buildTurnStartParams(params, options);
    expect(messageToolHintsMock).toHaveBeenCalledWith({
      cfg: params.config,
      channel: "line",
      accountId: "work",
    });
    expect(hinted.additionalContext?.openclaw_message_tool_hints).toEqual(
      application(
        "Channel message-tool guidance for this turn (replaces earlier channel message-tool guidance):\nPrefer quick replies for short choices.",
      ),
    );
    expect(hinted.input).toEqual(textInput(params.prompt));
    const unavailable = await buildTurnStartParams(
      params,
      turnOptions({ messageToolAvailable: false, preserveNativeTurnSettings: true }),
    );
    expect(unavailable.additionalContext?.openclaw_message_tool_hints).toEqual(
      application(noMessageToolHints),
    );
    messageToolHintsMock.mockReturnValue([]);
    const empty = await buildTurnStartParams(params, options);
    expect(empty.additionalContext?.openclaw_message_tool_hints).toEqual(
      application(noMessageToolHints),
    );
  },
);

it.each([
  [undefined, undefined],
  ["standard", "standard"],
  ["daybreak_blue", "daybreakBlue"],
  ["daybreak_red", "daybreakRed"],
] as const)(
  "passes explicit access %s independently of service tier",
  async (program, expected) => {
    const turn = await buildTurnStartParams(
      paramsForTurn(undefined, { cyberAccessProgram: program }),
      turnOptions({ appServer: { ...createAppServerOptions(), serviceTier: "ultrafast" } }),
    );
    expect(turn.cyberAccessProgram).toBe(expected);
    expect(turn.serviceTier).toBe("ultrafast");
  },
);

it.each([
  { configured: { cyber: "daybreak_blue" }, expected: "daybreakBlue" },
  { configured: {}, expected: undefined },
  { configured: { cyber: "daybreak_red" }, session: "standard" as const, expected: "standard" },
])(
  "uses prepared model access configuration without overriding a session choice: %j",
  async ({ configured, session, expected }) => {
    const runtimePlan = createCodexRuntimePlanFixture();
    runtimePlan.transport = {
      ...runtimePlan.transport,
      resolveExtraParams: () => ({ accessPrograms: configured }),
    };
    const turn = await buildTurnStartParams(
      paramsForTurn(undefined, { runtimePlan, cyberAccessProgram: session }),
      turnOptions(),
    );
    expect(turn.cyberAccessProgram).toBe(expected);
  },
);

describe("Codex app-server turn params", () => {
  it.each(["user", "cron"] as const)(
    "builds resume and %s turn params from the selected OpenClaw model",
    async (trigger) => {
      const params = createAttemptParams({ provider: "codex" });
      params.modelId = "gpt-5.4-codex";
      params.thinkLevel = "medium";
      params.trigger = trigger;
      const appServer = {
        start: {
          transport: "stdio" as const,
          command: "codex",
          args: ["app-server", "--listen", "stdio://"],
          headers: {},
        },
        codeModeOnly: false,
        requestTimeoutMs: 60_000,
        approvalPolicy: "on-request" as const,
        approvalsReviewer: "guardian_subagent" as const,
        sandbox: "danger-full-access" as const,
        connectionClass: "local-loopback" as const,
        serviceTier: "flex" as const,
      };

      const resumeParams = await buildThreadResumeParams(params, {
        threadId: "thread-1",
        appServer,
      });
      expect(resumeParams).toEqual({
        threadId: "thread-1",
        excludeTurns: true,
        initialTurnsPage: {
          limit: 1,
          sortDirection: "desc",
          itemsView: "notLoaded",
        },
        model: "gpt-5.4-codex",
        approvalPolicy: "on-request",
        approvalsReviewer: "guardian_subagent",
        config: {
          ...DEFAULT_CODEX_RUNTIME_THREAD_CONFIG,
          ...(trigger === "user" ? { include_collaboration_mode_instructions: false } : {}),
        },
        sandbox: "danger-full-access",
        serviceTier: "flex",
        personality: "none",
        baseInstructions: expect.stringContaining(
          "You are a personal assistant running inside OpenClaw.",
        ),
        developerInstructions: resumeParams.developerInstructions,
      });
      expect(resumeParams.developerInstructions).not.toContain(CODEX_GPT5_BEHAVIOR_CONTRACT);
      const turnParams = await buildTurnStartParams(params, {
        threadId: "thread-1",
        cwd: "/tmp/workspace",
        appServer,
      });
      expect(turnParams.turnTrigger).toBe(trigger);
      expect(turnParams.threadId).toBe("thread-1");
      expect(turnParams.cwd).toBe("/tmp/workspace");
      expect(turnParams.model).toBe("gpt-5.4-codex");
      expect(turnParams.approvalPolicy).toBe("on-request");
      expect(turnParams.approvalsReviewer).toBe("guardian_subagent");
      expect(turnParams.sandboxPolicy).toEqual({ type: "dangerFullAccess" });
      expect(turnParams.serviceTier).toBe("flex");
      const collaboration = turnParams.collaborationMode;
      if (trigger === "user") {
        expect(collaboration).toEqual({
          mode: "default",
          settings: {
            model: "gpt-5.4-codex",
            reasoning_effort: "medium",
            developer_instructions: null,
          },
        });
      } else {
        expect(collaboration?.mode).toBe("default");
        expect(collaboration?.settings.model).toBe("gpt-5.4-codex");
        expect(collaboration?.settings.reasoning_effort).toBe("medium");
        for (const instruction of [
          "This is an OpenClaw cron automation turn",
          "If it asks you to run an exact command, run that command before doing any investigation",
          "Use context already provided by the runtime",
        ]) {
          expect(collaboration?.settings.developer_instructions).toContain(instruction);
        }
      }
    },
  );
});
