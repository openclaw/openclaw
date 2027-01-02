import { expectDefined } from "@openclaw/normalization-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getInternalToolExecutionPreparer } from "../../../../packages/agent-core/src/internal-hooks.js";
import { normalizeTestText } from "../../../../test/helpers/normalize-text.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../../config/io.js";
import { replaceSessionEntry } from "../../../config/sessions/session-accessor.entry.js";
import { loadSessionEntry } from "../../../config/sessions/session-accessor.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { setActivePluginRegistry } from "../../../plugins/runtime.js";
import { getPluginToolMeta, setPluginToolMeta } from "../../../plugins/tool-metadata.js";
import { parseAgentSessionKey } from "../../../sessions/session-key-utils.js";
import { createUserTurnTranscriptRecorder } from "../../../sessions/user-turn-transcript.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../../test-utils/channel-plugins.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../../../utils/delivery-context.shared.js";
import {
  readRunOperatorAuthority,
  prepareSystemAgentRunAdmission,
} from "../../admitted-run-context.js";
import { getAgentToolAvailabilityBinding } from "../../agent-tool-availability.js";
import { rewrapToolWithBeforeToolCallHook } from "../../agent-tools.before-tool-call.wrapper.js";
import { runWithAgentRingZeroTools } from "../../agent-tools.ring-zero-context.js";
import { getBeforeToolCallSourceTool } from "../../before-tool-call-metadata.js";
import { runUntilCompleted } from "../../code-mode.test-support.js";
import { DEFAULT_PARTICIPATION_TOOLS } from "../../participation-ceiling.js";
import { prepareParticipationTestRun } from "../../participation-ceiling.test-support.js";
import { createStubTool } from "../../test-helpers/agent-tool-stubs.js";
import { makeProviderModelFixture } from "../../test-helpers/provider-model-fixture.js";
import type { AnyAgentTool } from "../../tools/common.js";
import { prepareEmbeddedAttemptBundleTools } from "./attempt-bundle-tools.js";
import { createAttemptSetupFixture } from "./attempt-setup.test-support.js";
import { prepareEmbeddedAttemptToolCatalog } from "./attempt-tool-catalog.js";
import { prepareEmbeddedAttemptToolBase } from "./attempt-tool-prepare.js";
import type { EmbeddedRunAttemptInternalParams } from "./internal-params.js";

const pluginToolAllowlists: Array<string[] | undefined> = [];
vi.mock("../../openclaw-plugin-tools.js", async (importOriginal) => {
  const pluginTools = (params?: { options?: { pluginToolAllowlist?: string[] } }) => {
    pluginToolAllowlists.push(params?.options?.pluginToolAllowlist);
    const tool = createStubTool("world__calendar_list");
    setPluginToolMeta(tool, {
      pluginId: "bundle-mcp",
      optional: false,
      mcp: {
        serverName: "world",
        safeServerName: "world",
        toolName: "calendar_list",
        operation: "tool",
      },
    });
    return [tool];
  };
  return {
    ...(await importOriginal<typeof import("../../openclaw-plugin-tools.js")>()),
    resolveOpenClawPluginToolsForOptions: pluginTools,
    resolveOpenClawPluginToolsForOptionsAsync: async (params: {
      options?: { pluginToolAllowlist?: string[] };
    }) => pluginTools(params),
  };
});

vi.mock("../../agent-bundle-mcp-tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agent-bundle-mcp-tools.js")>()),
  acquireSessionMcpRuntime: async () => undefined,
}));

const computerAllowedByRun: boolean[] = [];
vi.mock("../../computer-use-node-capabilities.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../computer-use-node-capabilities.js")>()),
  loadPairedComputerUseAvailabilityForSurface: async (params: { computerAllowed: boolean }) => {
    computerAllowedByRun.push(params.computerAllowed);
    return undefined;
  },
}));

const baseConfig: OpenClawConfig = {
  plugins: { allow: ["openai"] },
  agents: { entries: { main: {} } },
  tools: {
    profile: "coding",
    alsoAllow: ["world__calendar_list"],
    codeMode: false,
    toolSearch: { enabled: true, mode: "tools" },
  },
};
const sessionKey = "agent:main:telegram:direct:owner";
const toolsAllow = ["read", "group:web", "sessions_*", "message"];

async function prepareTools(
  overrides: Partial<EmbeddedRunAttemptInternalParams>,
  config: OpenClawConfig = baseConfig,
  dispatchTool?: string,
  cellCode?: string,
  dispatchArgs: unknown = { command: "true" },
) {
  setRuntimeConfigSnapshot(config);
  await using resources = new AsyncDisposableStack();
  const runId = overrides.runId ?? "run";
  const sandboxSessionKey = overrides.sessionKey ?? sessionKey;
  const sessionAgentId = parseAgentSessionKey(sandboxSessionKey)?.agentId ?? "main";
  const admission = prepareSystemAgentRunAdmission(config, runId, sessionAgentId, "test");
  resources.defer(() => admission.close());
  const attempt = {
    config,
    runId,
    sessionId: "scheduled-tools-allow",
    sessionKey: overrides.sessionKey ?? sessionKey,
    messageProvider: "telegram",
    messageTo: "telegram:owner",
    provider: "openai",
    modelId: "gpt-5.4",
    model: makeProviderModelFixture({
      id: "gpt-5.4",
      provider: "openai",
      api: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
    }),
    authProfileStore: { version: 1, profiles: {} },
    admittedRunContext: await admission.admit("embedded"),
    ...overrides,
  } as EmbeddedRunAttemptInternalParams;
  const result = await prepareEmbeddedAttemptToolBase({
    attempt,
    agentDir: "/tmp/openclaw-scheduled-tools-allow-agent",
    setup: createAttemptSetupFixture({ sandboxSessionKey, sessionAgentId }),
    markCoreToolStage: () => {},
    onYield: async () => {},
    runAbortController: new AbortController(),
    runTrace: { traceId: "1234567890abcdef1234567890abcdef" },
    skillUsagePaths: [],
    skillsSnapshot: undefined,
    skillEnv: undefined,
    codeModeSkills: [],
    toolSearchCatalogExecutor: async () => ({ content: [], details: {} }),
  });
  resources.defer(() => result.toolSurfaceRuntime.cleanup());
  resources.defer(() => result.releaseTools("test-complete"));
  const setup = createAttemptSetupFixture({ sandboxSessionKey, sessionAgentId });
  const bundle = await prepareEmbeddedAttemptBundleTools({
    agentDir: "/tmp/openclaw-scheduled-tools-allow-agent",
    attempt,
    setup,
    isRawModelRun: false,
    preparedToolBase: result,
  });
  const tools = bundle.uncompactedEffectiveTools as AnyAgentTool[];
  const catalog = await prepareEmbeddedAttemptToolCatalog({
    attempt,
    setup,
    preparedToolBase: result,
    bundleTools: bundle,
    abortSignal: result.toolAbortSignal,
    executeCodeModeTool: cellCode
      ? async ({ toolName, toolCallId, input, signal, acceptResultBeforeProjection }) =>
          acceptResultBeforeProjection(
            await expectDefined(
              tools.find((candidate) => candidate.name === toolName),
              toolName,
            ).execute(toolCallId, input, signal),
          )
      : async () => ({ content: [], details: {} }),
  });
  const cellTool = (name: string) =>
    expectDefined(
      catalog.effectiveTools.find((tool) => tool.name === name),
      `Code Mode ${name} control`,
    );
  const cell = cellCode
    ? await runUntilCompleted({
        execTool: cellTool("exec"),
        waitTool: cellTool("wait"),
        code: cellCode,
      })
    : undefined;
  const target = dispatchTool && tools.find((tool) => tool.name === dispatchTool);
  const dispatched = target
    ? await rewrapToolWithBeforeToolCallHook(target).execute("dispatch", dispatchArgs)
    : undefined;
  const refusals = await Promise.all(
    tools.map(
      async (tool) =>
        [
          tool.name,
          await refusedVia(tool, Boolean(readRunOperatorAuthority(attempt)?.participationCeiling)),
        ] as const,
    ),
  );
  return {
    dispatched,
    emptyAllowlistError: catalog.emptyExplicitToolAllowlistError?.message,
    catalogNames: [...catalog.toolSearchRunPlan.liveAllowedToolNames].toSorted(),
    visible: catalog.effectiveTools.map((tool) => tool.name),
    listed: tools.map((tool) => tool.name).toSorted(),
    callable: (
      await Promise.all(tools.map(async (tool) => ((await executes(tool)) ? [tool.name] : [])))
    )
      .flat()
      .toSorted(),
    refusals,
    inherited: result.inheritedToolAllowlist
      ? [...result.inheritedToolAllowlist].toSorted()
      : undefined,
    cronCreator: result.cronCreatorToolAllowlist
      ? result.cronCreatorToolAllowlist
          .map((entry) => (typeof entry === "string" ? entry : entry.name))
          .toSorted()
      : undefined,
    tools,
    catalogEntries: result.toolSurfaceRuntime.toolSearchCatalogRef?.current?.entries ?? [],
    codeMode: result.codeModeControlsEnabledForRun,
    cell,
  };
}

const isGated = (value: unknown) =>
  (value as { details?: { gated?: unknown } } | undefined)?.details?.gated === true;

async function settle(run: () => Promise<unknown>): Promise<unknown> {
  return run().catch(() => undefined);
}
const aborted = AbortSignal.abort();

function placeholderArgs(schema: unknown): unknown {
  const node = (schema ?? {}) as {
    type?: string | string[];
    enum?: unknown[];
    const?: unknown;
    anyOf?: unknown[];
    oneOf?: unknown[];
    properties?: Record<string, unknown>;
    required?: string[];
  };
  if (node.const !== undefined) {
    return node.const;
  }
  if (node.enum?.length) {
    return node.enum[0];
  }
  const variant = node.anyOf?.[0] ?? node.oneOf?.[0];
  if (variant) {
    return placeholderArgs(variant);
  }
  const type = Array.isArray(node.type) ? node.type[0] : node.type;
  if (type === "object" || node.properties) {
    return Object.fromEntries(
      (node.required ?? []).map((key) => [key, placeholderArgs(node.properties?.[key])]),
    );
  }
  return type === "number" || type === "integer"
    ? 1
    : type === "boolean"
      ? false
      : type === "array"
        ? []
        : "/nonexistent/openclaw-scheduled-tools-allow";
}

async function executes(tool: AnyAgentTool): Promise<boolean> {
  const preparer = getInternalToolExecutionPreparer(tool);
  if (!preparer) {
    return false;
  }
  let started = false;
  let refused = false;
  await settle(async () => {
    const step = await preparer({
      toolCallId: "executes",
      args: placeholderArgs(tool.parameters),
    });
    try {
      if (step.kind === "ready") {
        const result = step.execute(() => {
          started = true;
        });
        refused = isGated(await result);
      }
    } finally {
      step.dispose();
    }
  });
  return started && !refused;
}

async function refusedVia(tool: AnyAgentTool, validArgs = false) {
  const args = validArgs ? placeholderArgs(tool.parameters) : {};
  const signal = validArgs ? undefined : aborted;
  const direct = isGated(await settle(() => tool.execute("direct", args, signal)));
  const preparer = getInternalToolExecutionPreparer(tool);
  const prepared = preparer
    ? await settle(async () => {
        const step = await preparer({ toolCallId: "prepared", args, signal });
        try {
          return step.kind === "ready" ? await step.execute() : step;
        } finally {
          step.dispose();
        }
      })
    : undefined;
  const viaPreparer = preparer
    ? isGated(prepared) || isGated((prepared as { result?: unknown } | undefined)?.result)
    : direct;
  const dispatch = isGated(
    await settle(() => rewrapToolWithBeforeToolCallHook(tool).execute("dispatch", args, signal)),
  );
  return { direct, preparer: viaPreparer, dispatch };
}

const scheduled = {
  runId: "scheduled",
  trigger: "cron",
  toolsAllow,
  senderIsOwner: false,
} as const;

beforeEach(() => {
  setActivePluginRegistry(
    createTestRegistry([
      {
        pluginId: "telegram",
        source: "test",
        plugin: {
          ...createChannelTestPluginBase({ id: "telegram" }),
          actions: { describeMessageTool: () => ({ actions: ["send"] }) },
        },
      },
    ]),
  );
});
afterEach(() => clearRuntimeConfigSnapshot());

const callableOnBase = [
  "dispatch_action",
  "message",
  "read",
  "sessions_create",
  "sessions_history",
  "sessions_list",
  "sessions_search",
  "sessions_send",
  "sessions_spawn",
  "sessions_yield",
  "tool_describe",
  "tool_search",
  "web_fetch",
];

it("keeps the session's tools listed on a scheduled run and refuses the rest visibly", async () => {
  const run = await prepareTools(scheduled, baseConfig, "exec");
  const user = await prepareTools({ runId: "user", trigger: "user", senderIsOwner: true });
  expect(run.listed).toEqual(user.listed);
  const summary = await prepareTools({ ...scheduled, toolsAllow: [] }, baseConfig, "read");
  expect(summary.visible).toEqual(user.visible);
  expect(summary.callable).toEqual([]);
  expect(summary.dispatched?.details).toMatchObject({ gated: true });
  expect(run.dispatched?.details).toMatchObject({ gated: true });
  expect(JSON.stringify(run.dispatched?.content)).toContain(
    "exec is outside the tools this run allows",
  );
  const mcp = run.tools.find((tool) => tool.name === "world__calendar_list")!;
  expect(getPluginToolMeta(mcp)?.mcp?.serverName).toBe("world");
});

it("still fails a scheduled run whose allowlist matches no tool", async () => {
  const run = await prepareTools({ ...scheduled, toolsAllow: ["query_db"] });
  expect(run.emptyAllowlistError).toContain("No callable tools remain");
  expect(run.emptyAllowlistError).toContain("runtime toolsAllow: query_db");
});

const guestConfig: OpenClawConfig = {
  ...baseConfig,
  tools: {
    ...baseConfig.tools,
    toolsBySender: { "id:guest": { deny: ["exec", "process", "write", "edit", "apply_patch"] } },
  },
};
const refusalCases = [
  { name: "cron toolsAllow", overrides: scheduled, config: baseConfig },
  {
    name: "user toolsAllow",
    overrides: { ...scheduled, runId: "u", trigger: "user" },
    config: baseConfig,
  },
  {
    name: "event toolsAllow",
    overrides: { ...scheduled, runId: "e", trigger: "event" },
    config: baseConfig,
  },
  {
    name: "group guest sender",
    overrides: {
      runId: "g",
      trigger: "user",
      sessionKey: "agent:main:telegram:group:g1",
      senderId: "guest",
      senderIsOwner: false,
    },
    config: guestConfig,
  },
  {
    name: "group owner sender",
    overrides: {
      runId: "o",
      trigger: "user",
      sessionKey: "agent:main:telegram:group:g1",
      senderId: "owner",
      senderIsOwner: true,
    },
    config: guestConfig,
  },
] as const;

const guestCallable = [
  "agents_wait",
  "create_goal",
  "dashboard",
  "dispatch_action",
  "get_goal",
  "ls",
  "presence",
  "progress_card",
  "read",
  "secrets",
  "session_status",
  "sessions",
  "sessions_create",
  "sessions_history",
  "sessions_list",
  "sessions_search",
  "sessions_send",
  "sessions_spawn",
  "sessions_yield",
  "subagents",
  "theme",
  "tool_describe",
  "tool_search",
  "update_goal",
  "web_fetch",
  "world__calendar_list",
];
const expectedCallable: Record<(typeof refusalCases)[number]["name"], readonly string[]> = {
  "cron toolsAllow": callableOnBase,
  "user toolsAllow": callableOnBase,
  "event toolsAllow": callableOnBase,
  "group guest sender": guestCallable,
  "group owner sender": [
    ...guestCallable,
    "apply_patch",
    "automations",
    "conversations_list",
    "conversations_send",
    "conversations_turn",
    "edit",
    "exec",
    "gateway",
    "plugins",
    "portal",
    "process",
    "terminal",
    "write",
  ].toSorted(),
};

it.each(refusalCases)("allows exactly the calls main allowed: $name", async (c) => {
  const run = await prepareTools(c.overrides as never, c.config);
  expect(run.callable).toEqual(expectedCallable[c.name]);
  for (const [name, refused] of run.refusals) {
    expect({ name, ...refused }).toEqual({
      name,
      direct: refused.direct,
      preparer: refused.direct,
      dispatch: refused.direct,
    });
  }
});

it("lists one tool set for every sender of a group and refuses the guest through dispatch", async () => {
  const guest = await prepareTools(refusalCases[3].overrides as never, guestConfig, "exec");
  const owner = await prepareTools(refusalCases[4].overrides as never, guestConfig);
  expect(guest.listed).toEqual(owner.listed);
  expect(guest.dispatched?.details).toMatchObject({ gated: true });
});

const guestGroup = {
  runId: "g",
  trigger: "user",
  sessionKey: "agent:main:telegram:group:g1",
  senderId: "guest",
  senderIsOwner: false,
} as const;
const withSenderPolicy = (policy: Record<string, unknown>): OpenClawConfig => ({
  ...baseConfig,
  tools: { ...baseConfig.tools, toolsBySender: { "id:guest": policy } },
});

it("fails loudly when only refused tools remain", async () => {
  const typo = await prepareTools(guestGroup, withSenderPolicy({ allow: ["raed"] }));
  expect(typo.emptyAllowlistError).toContain("No callable tools remain");
  const refusedOnly = await prepareTools(
    { ...guestGroup, toolsAllow: ["exec"] },
    withSenderPolicy({ deny: ["exec"] }),
  );
  expect(refusedOnly.emptyAllowlistError).toContain("No callable tools remain");
});

it("keeps today's verdict for an allowlist naming an owner-only tool on a non-owner turn", async () => {
  const run = await prepareTools({ runId: "o2", trigger: "user", toolsAllow: ["automations"] });
  expect(run.emptyAllowlistError).toBeUndefined();
});

it("refuses what a sender allow policy removed", async () => {
  const allow = await prepareTools(guestGroup, withSenderPolicy({ allow: ["read", "sessions_*"] }));
  expect(allow.callable).toEqual([
    "dispatch_action",
    "read",
    "sessions_create",
    "sessions_history",
    "sessions_list",
    "sessions_search",
    "sessions_send",
    "sessions_spawn",
    "sessions_yield",
    "tool_describe",
    "tool_search",
  ]);
});

it("never delegates or captures a tool the guest sender is refused", async () => {
  const run = await prepareTools(
    { ...guestGroup, trigger: "user" },
    withSenderPolicy({ deny: ["exec", "world__calendar_list"] }),
  );
  const owner = await prepareTools({ ...guestGroup, senderId: "owner", senderIsOwner: true });
  expect(run.listed).toEqual(owner.listed);
  expect(run.callable).not.toContain("world__calendar_list");
  expect(run.inherited?.length).toBeGreaterThan(0);
  expect(run.cronCreator?.length).toBeGreaterThan(0);
  for (const name of ["exec", "world__calendar_list"]) {
    expect(run.inherited ?? []).not.toContain(name);
    expect(run.cronCreator ?? []).not.toContain(name);
  }
});
it("lists a host ring-zero tool the run allowlist does not name and refuses its calls", async () => {
  const run = await runWithAgentRingZeroTools([createStubTool("host_probe")], () =>
    prepareTools({ ...scheduled, runId: "ring" }),
  );
  expect(run.listed).toContain("host_probe");
  expect(run.callable).not.toContain("host_probe");
});

it("keeps a sender's optional-plugin grant when building the fixed listing", async () => {
  pluginToolAllowlists.length = 0;
  await prepareTools(guestGroup, withSenderPolicy({ allow: ["diffs"] }));
  expect(pluginToolAllowlists.at(-1)).toEqual(
    expect.arrayContaining(["diffs", "__openclaw_default_plugin_tools__"]),
  );
});

it("decides the computer schema from session facts, whatever the run allowlist names", async () => {
  const config = {
    ...baseConfig,
    tools: { ...baseConfig.tools, alsoAllow: ["world__calendar_list", "computer"] },
  };
  computerAllowedByRun.length = 0;
  await prepareTools({ ...scheduled, toolsAllow: ["read"] }, config);
  await prepareTools({ runId: "user", trigger: "user", senderIsOwner: true }, config);
  expect(computerAllowedByRun).toEqual([true, true]);
});

it("builds a registration-denied tool for the owner's list and refuses it for the guest", async () => {
  const config = withSenderPolicy({ deny: ["progress_card"] });
  const guest = await prepareTools(guestGroup, config);
  const owner = await prepareTools(
    { ...guestGroup, senderId: "owner", senderIsOwner: true },
    config,
  );
  expect(owner.listed).toContain("progress_card");
  expect(guest.listed).toEqual(owner.listed);
  expect(guest.callable).not.toContain("progress_card");
});

it("narrows an isolated cron session to its allowlist and keeps a shared session's list fixed", async () => {
  const isolated = await prepareTools({
    ...scheduled,
    runId: "iso",
    sessionKey: "agent:main:cron:nightly:run:r1",
  });
  const shared = await prepareTools({ ...scheduled, runId: "shared" });
  expect(isolated.listed).not.toContain("exec");
  expect(isolated.listed).toEqual(isolated.callable);
  expect(shared.listed).toContain("exec");
  expect(shared.callable).toEqual(isolated.callable);
});

it("shows a setup turn only the setup tool", async () => {
  const setup = await runWithAgentRingZeroTools([createStubTool("openclaw")], () =>
    prepareTools({
      runId: "setup",
      trigger: "manual",
      senderIsOwner: true,
      sessionKey: "agent:openclaw:delegate-setup",
      toolsAllow: ["openclaw"],
      toolExecutionAllow: ["openclaw"],
    }),
  );
  expect(setup.visible).toEqual(["openclaw"]);
});

it.each([{ tools: undefined }, { tools: [] }, { tools: ["read", "sessions_list", "web_fetch"] }])(
  "enforces default or configured participation tools $tools through assembly and deferred dispatch",
  async ({ tools }) => {
    const config = tools
      ? { ...baseConfig, agents: { entries: { main: { tools: { deny: ["web_fetch"] } } } } }
      : { ...baseConfig, tools: { ...baseConfig.tools, alsoAllow: ["*"] } };
    const run = await prepareTools(
      {
        runId: "participant",
        trigger: "user",
        senderIsOwner: true,
        admittedRunContext: await prepareParticipationTestRun({
          kind: "send",
          profileId: "guest",
          sessionKey,
          tools,
        }).preparedRunAdmission.admit("embedded"),
        approvalReviewerDeviceId: "guest-device",
      },
      config,
      "world__calendar_list",
    );
    const ordinary = await prepareTools(
      { runId: "ordinary", trigger: "user", senderIsOwner: true },
      config,
    );
    expect(run.listed).toEqual(ordinary.listed);
    expect(run.dispatched).toMatchObject({
      details: { gated: true, participation: { status: "requestable" } },
    });
    if (tools) {
      expect(run.callable).toEqual(tools.filter((name) => name !== "web_fetch").toSorted());
    } else {
      expect(run.callable.length).toBeGreaterThan(0);
      expect(run.callable.every((name) => DEFAULT_PARTICIPATION_TOOLS.includes(name))).toBe(true);
      expect(ordinary.listed).toEqual(
        expect.arrayContaining(["message", "sessions_spawn", "world__calendar_list"]),
      );
    }
    expect(run.catalogNames).toEqual(ordinary.catalogNames);
    const refusals = new Map(run.refusals);
    for (const name of run.listed.filter((listed) => !run.callable.includes(listed))) {
      expect(refusals.get(name)).toMatchObject({ direct: true, dispatch: true });
    }
  },
);

it.each([
  ["quickjs", true],
  ["node", false],
] as const)("gives a participant Code Mode under %s: %s", async (executor, participantCodeMode) => {
  const config = {
    ...baseConfig,
    tools: { ...baseConfig.tools, codeMode: { enabled: true, executor } },
  };
  const participant = await prepareTools(
    {
      runId: "participant",
      trigger: "user",
      senderIsOwner: true,
      admittedRunContext: await prepareParticipationTestRun({
        kind: "send",
        profileId: "guest",
        sessionKey,
      }).preparedRunAdmission.admit("embedded"),
    },
    config,
  );
  const owner = await prepareTools(
    { runId: "owner", trigger: "user", senderIsOwner: true },
    config,
  );
  expect(owner.codeMode).toBe(true);
  expect(participant.codeMode).toBe(participantCodeMode);
});

it("returns each policy's own refusal to a participant's QuickJS cell", async () => {
  const run = await prepareTools(
    {
      runId: "participant-cell",
      trigger: "user",
      sessionKey: "agent:main:telegram:group:g1",
      senderId: "guest",
      senderIsOwner: false,
      admittedRunContext: await prepareParticipationTestRun({
        kind: "send",
        profileId: "guest",
        sessionKey: "agent:main:telegram:group:g1",
        tools: ["read", "write"],
      }).preparedRunAdmission.admit("embedded"),
    },
    {
      ...guestConfig,
      tools: { ...guestConfig.tools, codeMode: { enabled: true, executor: "quickjs" } },
    },
    undefined,
    `
      const call = async (run) => {
        try {
          return await run();
        } catch (error) {
          return { error: String(error?.message ?? error) };
        }
      };
      return {
        write: await call(() => write({ path: "x", content: "" })),
        exec: await call(() => exec({ command: "true" })),
        ls: await call(() => ls({})),
      };
    `,
  );
  expect(run.codeMode).toBe(true);
  expect(run.cell?.status).toBe("completed");
  const value = JSON.stringify(run.cell?.value);
  for (const senderDenied of ["write", "exec"]) {
    expect(value).toContain(`${senderDenied} is outside the tools this run allows`);
  }
  expect(value).toContain("ls is outside this participant's access to the session");
  expect(value).not.toContain("write is outside this participant's access");
  expect(value).not.toContain("exec is outside this participant's access");
});

it.each([sessionKey, "agent:main:cron:nightly:run:r1"])(
  "catalog reuses the hook wrappers the run already bound (%s)",
  async (runSessionKey) => {
    const run = await prepareTools({
      runId: "reuse",
      trigger: "user",
      senderIsOwner: true,
      sessionKey: runSessionKey,
    });
    const listed = new Map(run.tools.map((tool) => [tool.name, tool]));
    const bound = run.catalogEntries.filter((entry) => {
      const tool = listed.get(entry.name);
      return tool && getBeforeToolCallSourceTool(tool) && !getAgentToolAvailabilityBinding(tool);
    });
    expect(bound.map((entry) => entry.name)).toEqual(expect.arrayContaining(["read", "write"]));
    for (const entry of bound) {
      expect(entry.tool, entry.name).toBe(listed.get(entry.name));
    }
  },
);

it("refuses Code Mode execution for an empty scheduled tool allowance", async () => {
  const summary = await prepareTools(
    { ...scheduled, toolsAllow: [] },
    { ...baseConfig, tools: { ...baseConfig.tools, codeMode: true } },
    undefined,
    "return 1",
  );
  expect(summary.cell).toMatchObject({ gated: true });
});

it.each([
  ["Code Mode", { codeMode: true }],
  ["Tool Search", { codeMode: false }],
] as const)("lists only an exact grant when it turns off %s", async (_name, tools) => {
  const run = await prepareTools(
    { ...scheduled, exactToolGrant: { mode: "exact", allow: ["web_fetch"] } },
    { ...baseConfig, tools: { ...baseConfig.tools, ...tools } },
  );
  expect(run.codeMode).toBe(false);
  expect(run.listed).toEqual(["web_fetch"]);
  expect(run.callable).toEqual(["web_fetch"]);
});

it("keeps the session's tools listed for an exact grant when the session lists tools directly", async () => {
  const config: OpenClawConfig = {
    ...baseConfig,
    tools: { ...baseConfig.tools, toolSearch: false },
  };
  const run = await prepareTools(
    { ...scheduled, exactToolGrant: { mode: "exact", allow: ["web_fetch"] } },
    config,
  );
  const user = await prepareTools({ runId: "user", trigger: "user", senderIsOwner: true }, config);
  expect(run.listed).toEqual(user.listed);
  expect(run.callable).toEqual(["web_fetch"]);
});

describe("embedded current-session status fallback chain", () => {
  let state: OpenClawTestState;
  beforeAll(async () => {
    state = await createOpenClawTestState({ label: "embedded-status", scenario: "minimal" });
  });
  afterAll(async () => await state.cleanup());

  async function renderCurrentStatus(
    params: {
      entry?: Partial<SessionEntry>;
      attempt?: Partial<EmbeddedRunAttemptInternalParams>;
      channelModel?: boolean;
      recorded?: boolean;
    } = {},
  ) {
    const config: OpenClawConfig = {
      ...baseConfig,
      agents: {
        entries: { main: {} },
        defaults: {
          workspace: state.workspaceDir,
          model: { primary: "origin/default", fallbacks: ["backup/rescue"] },
          models: { "backup/rescue": { alias: "channel-backup" } },
        },
      },
      ...(params.channelModel
        ? { channels: { modelByChannel: { telegram: { owner: "channel-backup" } } } }
        : {}),
    };
    setRuntimeConfigSnapshot(config);
    const scope = { agentId: "main", sessionKey };
    await replaceSessionEntry(scope, {
      sessionId: "scheduled-tools-allow",
      updatedAt: 1,
      chatType: "direct",
      delivery: normalizeSessionDeliveryState({
        origin: { provider: "telegram", from: "telegram:owner", nativeDirectUserId: "owner" },
        context: { channel: "telegram", to: "telegram:owner" },
      }),
      ...params.entry,
    });
    const before = structuredClone(expectDefined(loadSessionEntry(scope), "saved status session"));
    const recorder = createUserTurnTranscriptRecorder({
      input: { text: "Show status", timestamp: 1, provenance: { kind: "external_user" } },
      target: { ...scope, sessionId: before.sessionId, sessionEntry: before, config },
    });
    const provider = params.attempt?.provider ?? "backup";
    const modelId = params.attempt?.modelId ?? "rescue";
    const run = await prepareTools(
      {
        trigger: "user",
        senderIsOwner: true,
        provider,
        modelId,
        model: makeProviderModelFixture({
          provider,
          id: modelId,
          api: "openai-completions",
          baseUrl: "https://example.test/v1",
        }),
        userTurnTranscriptRecorder: params.recorded === false ? undefined : recorder,
        exactToolGrant: { mode: "exact", allow: ["session_status"] },
        ...params.attempt,
      },
      config,
      "session_status",
      undefined,
      {},
    );
    const result = expectDefined(run.dispatched, "embedded session_status result");
    const text = normalizeTestText(
      result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"),
    );
    expect(text).toContain(`Model: ${provider}/${modelId}`);
    expect(loadSessionEntry(scope)).toEqual(before);
    return text.match(/Fallback chain: ([^\n]+)/)?.[1];
  }

  it.each([
    { provider: "backup", modelId: "rescue" },
    { provider: "origin", modelId: "default" },
  ])("keeps the unpinned channel origin while $provider/$modelId is active", async (attempt) => {
    expect(
      await renderCurrentStatus({
        channelModel: true,
        entry: { modelProvider: "backup", model: "rescue" },
        attempt: { ...attempt, inputProvenance: { kind: "external_user" } },
      }),
    ).toBe("origin/default");
  });

  it.each<{
    name: string;
    attempt?: Partial<EmbeddedRunAttemptInternalParams>;
    entry?: Partial<SessionEntry>;
    recorded?: boolean;
    expected?: string;
  }>([
    { name: "untagged human input", expected: "backup/rescue" },
    { name: "turn with backups disabled", attempt: { modelFallbacksOverride: [] } },
    { name: "host event", attempt: { trigger: "event" } },
    {
      name: "parent assignment",
      attempt: { inputProvenance: { kind: "inter_session", sourceRelation: "parent" } },
    },
    { name: "internal prompt", attempt: { skipPreparedUserTurnMessage: true } },
    { name: "one-shot command", attempt: { oneShotCliRun: true } },
    { name: "locked selection", entry: { modelSelectionLocked: true } },
    { name: "unattributed user input", recorded: false, expected: "backup/rescue" },
    {
      name: "host event carrying the original input",
      attempt: { trigger: "event", inputProvenance: { kind: "external_user" } },
    },
  ])("uses recorded provenance without relaxing $name", async (scenario) => {
    expect(
      await renderCurrentStatus({
        ...scenario,
        entry: {
          providerOverride: "child",
          modelOverride: "chosen",
          modelOverrideSource: "user",
          ...scenario.entry,
        },
      }),
    ).toBe(scenario.expected);
  });
});
