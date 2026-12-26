import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/io.js";
import { isAgentToolExecutionAvailable } from "./agent-tool-availability.js";
import { createOpenClawCodingTools, createOpenClawCodingToolsAsync } from "./agent-tools.js";
import { resolveEmbeddedAttemptToolConstructionPlan } from "./embedded-agent-runner/run/attempt-tool-construction-plan.js";
import { createOpenClawTools } from "./openclaw-tools.js";
import { createOpenClawOnlyToolConstructionPlan } from "./test-helpers/tool-construction-plan.js";
import * as gateway from "./tools/in-process-gateway.js";

const { logWarn } = vi.hoisted(() => ({ logWarn: vi.fn<(message: string) => void>() }));
vi.mock("../logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logger.js")>()),
  logWarn,
}));
vi.mock("./openclaw-plugin-tools.js", () => ({
  resolveOpenClawPluginToolsForOptions: () => [],
}));
beforeEach(() => setRuntimeConfigSnapshot({}));
afterEach(() => {
  clearRuntimeConfigSnapshot();
  vi.restoreAllMocks();
});

function widget(tools: ReturnType<typeof createOpenClawTools>) {
  return tools.find((candidate) => candidate.name === "show_widget");
}
function createWidget(options: Parameters<typeof createOpenClawTools>[0]) {
  return widget(createOpenClawTools(options));
}

function expectPinnedOnlySchema(tools: ReturnType<typeof createOpenClawTools>): void {
  expect(widget(tools)?.requiredClientCaps).toBeUndefined();
  expect(widget(tools)).toMatchObject({
    parameters: { required: expect.arrayContaining(["pin"]), properties: { pin: { const: true } } },
  });
}

it.each([undefined, "agent:main:cron:job:run:detached"])(
  "requires a persistent session for recovered authoring (%s)",
  (agentSessionKey) => {
    expect(createWidget({ agentSessionKey, pinnedWidgetAuthoring: true })).toBeUndefined();
  },
);

it("applies tool policy to recovered dashboard authoring", async () => {
  const options = {
    sessionKey: "agent:main:dashboard:recovered",
    pinnedWidgetAuthoring: true,
    toolConstructionPlan: createOpenClawOnlyToolConstructionPlan(),
  };
  expectPinnedOnlySchema(createOpenClawCodingTools(options));
  expectPinnedOnlySchema(await createOpenClawCodingToolsAsync({ ...options, clientCaps: [] }));
  for (const listingClientCaps of [[], ["tool-events"]]) {
    const listed = widget(createOpenClawCodingTools({ ...options, listingClientCaps }));
    expect(listed && isAgentToolExecutionAvailable(listed)).toBe(false);
  }
  const deniedTools = createOpenClawCodingTools({
    ...options,
    config: { tools: { deny: ["show_widget"] } },
  });
  expect(widget(deniedTools)).toBeUndefined();
});

it.each([
  {},
  {
    runtimeToolAllowlist: ["show_widget"],
    config: { tools: { deny: ["show_widget"] } },
  },
])("applies scheduled widget capability and deny policy: %j", (options) => {
  const listed = createWidget({
    agentSessionKey: "agent:main:dashboard:scheduled",
    gatewayCallerScheduled: true,
    ...options,
  });
  expect(listed && isAgentToolExecutionAvailable(listed)).toBe(false);
});

it("lets a server-authorized canvas cap select pinned widget authoring", () => {
  const toolsAllow = ["canvas"];
  const plan = resolveEmbeddedAttemptToolConstructionPlan({ toolsAllow });
  const tools = createOpenClawCodingTools({
    sessionKey: "agent:main:dashboard:scheduled",
    scheduledToolPolicy: { version: 1, mode: "trusted" },
    runtimeToolAllowlist: plan.runtimeToolAllowlist,
    includeCoreTools: plan.includeCoreTools,
    config: { tools: { allow: toolsAllow } },
    toolConstructionPlan: plan.codingToolConstructionPlan,
  });

  expectPinnedOnlySchema(tools);
});

it("keeps scheduled turns with a real inline client on the normal widget surface", () => {
  const tool = createWidget({
    agentSessionKey: "agent:main:dashboard:scheduled",
    gatewayCallerScheduled: true,
    runtimeToolAllowlist: ["show_widget"],
    clientCaps: ["inline-widgets"],
  });
  expect(tool).toMatchObject({ requiredClientCaps: ["inline-widgets"] });
  expect(tool?.parameters).not.toMatchObject({ required: expect.arrayContaining(["pin"]) });
});

it("pins from a recovered turn that keeps the session's inline widget catalog", async () => {
  const agentSessionKey = "agent:main:dashboard:recovered";
  const recorded = createWidget({ agentSessionKey, clientCaps: ["inline-widgets"] });
  const recovered = createWidget({
    agentSessionKey,
    listingClientCaps: ["inline-widgets"],
    clientCaps: [],
  });
  const scheduled = createWidget({
    agentSessionKey,
    listingClientCaps: ["inline-widgets"],
    clientCaps: [],
    gatewayCallerScheduled: true,
  });
  expect(scheduled?.requiredClientCaps).toEqual(["inline-widgets"]);
  expect(recovered?.parameters).toEqual(recorded?.parameters);
  expect(recovered?.description).toBe(recorded?.description);
  expect(
    widget(
      createOpenClawCodingTools({
        sessionKey: agentSessionKey,
        listingClientCaps: ["inline-widgets"],
        clientCaps: [],
        config: { tools: { deny: ["show_widget"] } },
        toolConstructionPlan: createOpenClawOnlyToolConstructionPlan(),
      }),
    ),
  ).toBeUndefined();
  const put = vi.spyOn(gateway, "callInProcessGatewayTool").mockResolvedValue({
    widgets: [{ name: "status", tabId: "main", grantState: "none" }],
    resolvedWidgetName: "status",
  });
  const call = { title: "Status", name: "status", widget_code: "<p>ready</p>" };

  const pinned = await recovered!.execute("pin-call", { ...call, pin: true });
  expect(put).toHaveBeenCalledWith(
    "board.widget.put",
    expect.objectContaining({ sessionKey: agentSessionKey, name: "status" }),
  );
  expect(pinned.content[0]).toMatchObject({ text: expect.stringContaining('"status":"pinned"') });
  await expect(recovered!.execute("inline-call", call)).rejects.toThrow(
    "no connected client can show inline widgets this turn; set pin=true",
  );
});

it.each([undefined, []] as Array<string[] | undefined>)(
  "pins scheduled widgets without borrowing remembered inline capability (current: %j)",
  (clientCaps) => {
    expectPinnedOnlySchema(
      createOpenClawTools({
        agentSessionKey: "agent:main:dashboard:scheduled",
        gatewayCallerScheduled: true,
        runtimeToolAllowlist: ["*"],
        listingClientCaps: ["inline-widgets"],
        clientCaps,
      }),
    );
  },
);

it.each([
  ["withheld for missing inline-widgets", {}, true],
  [
    "never built when the canvas host is disabled",
    { config: { plugins: { entries: { canvas: { config: { host: { enabled: false } } } } } } },
    false,
  ],
])("records show_widget for caps diagnostics only when %s", (_label, options, recorded) => {
  const clientCapsWithheldToolNames = new Set<string>();
  const tool = createWidget({ listingClientCaps: [], clientCapsWithheldToolNames, ...options });
  expect(tool).toBeUndefined();
  expect(clientCapsWithheldToolNames.has("show_widget")).toBe(recorded);
});

it.each([
  { agentId: "session", run: "telegram:direct:1", allow: ["canvas"], listed: true, warns: false },
  { agentId: "cron", run: "cron:job:run:1", allow: ["canvas"], listed: false, warns: false },
  {
    agentId: "cron-literal",
    run: "cron:job:run:1",
    allow: ["canvas", "show_widget"],
    listed: false,
    warns: true,
  },
  {
    agentId: "cron-host-disabled",
    run: "cron:job:run:1",
    allow: ["canvas"],
    plugins: { entries: { canvas: { config: { host: { enabled: false } } } } },
    listed: false,
    warns: true,
  },
])(
  "reports a canvas grant without inline widgets on $agentId: listed $listed, warns $warns",
  ({ agentId, run, allow, plugins, listed, warns }) => {
    logWarn.mockClear();
    const tools = createOpenClawCodingTools({
      agentId,
      sessionKey: `agent:${agentId}:${run}`,
      config: {
        plugins,
        agents: { entries: { [agentId]: { tools: { allow: ["group:openclaw", ...allow] } } } },
      },
      toolConstructionPlan: createOpenClawOnlyToolConstructionPlan(),
    });
    expect(widget(tools) !== undefined).toBe(listed);
    const warnings = logWarn.mock.calls
      .map(([message]) => message)
      .filter((message) => message.includes(`agents.${agentId}.tools.allow`));
    expect(warnings).toEqual([
      expect.stringContaining(warns ? "entries (canvas, show_widget)" : "entries (canvas)"),
    ]);
  },
);
