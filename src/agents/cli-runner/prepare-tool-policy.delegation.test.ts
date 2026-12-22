import { expect, it } from "vitest";
import { intersectSessionEventToolsAllow } from "../../auto-reply/reply/session-event-target.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { exactToolGrant, type ToolGrant } from "../../shared/tool-grant.js";
import { createClaudeMcpCliBackend } from "../cli-backends.test-support.js";
import { cliRuntimeExecutionMetadata } from "../cli-runtime-execution.js";
import { resolveAgentHarnessSessionExecutionRestriction } from "../harness/execution-environment.js";
import { buildSystemPromptReport } from "../system-prompt-report.js";
import { attachToolAllowlistIntersection } from "../tool-policy.js";
import { prepareCliMcpGrant } from "./prepare-mcp.js";
import { resolveCliRuntimeToolPolicy } from "./prepare-tool-policy.js";
import type { RunCliAgentParams } from "./types.js";

type Input = Parameters<typeof resolveCliRuntimeToolPolicy>[0];
type Tools = RunCliAgentParams["cliToolAvailability"];
type Overrides = Partial<Omit<Input, "params">> & { params?: Partial<RunCliAgentParams> };
const session = { sessionId: "coding", updatedAt: 1 };
const emptyTools = { native: [], openClaw: [] };
const nativeSelection = { native: ["Read"], openClaw: [] };
const base: Input = {
  params: {
    sessionId: "coding",
    sessionKey: "agent:coder:dashboard:coding",
    sessionFile: "fixture.jsonl",
    workspaceDir: "/workspace",
    prompt: "implement",
    provider: "fixture-cli",
    model: "fixture",
    runId: "fixture-run",
    timeoutMs: 1000,
    config: {
      agents: {
        entries: {
          intake: { subagents: { allowAgents: ["coder"], delegateToolsTo: ["coder"] } },
          coder: {},
        },
      },
    },
    sessionEntry: {
      ...session,
      spawnedBy: "agent:intake:main",
      spawnDepth: 1,
      inheritedToolPolicyVersion: 1,
      inheritedToolDeny: ["exec"],
      delegatedToolPolicy: {
        requesterSessionKey: "agent:intake:main",
        targetAgentId: "coder",
        deny: [],
        requesterDeny: ["exec"],
      },
    },
  },
  policyAgentId: "coder",
  policySessionKey: "agent:coder:dashboard:coding",
  backendId: "fixture-cli",
  bundleMcp: true,
  canEnforceExactToolAvailability: true,
  isSideQuestion: false,
  skipsTurnPreparation: false,
};
function makeInput({ params, ...overrides }: Overrides = {}, defaults = base): Input {
  return { ...defaults, ...overrides, params: { ...defaults.params, ...params } };
}
const workspace = makeInput({
  params: {
    sessionEntry: undefined,
    config: { tools: { fs: { workspaceOnly: true } } },
  },
});
const ordinary = makeInput({
  backendId: "claude-cli",
  params: { provider: "claude-cli", sessionEntry: session },
});
async function expectPolicy(request: Input, tools?: Tools, allow?: string[]) {
  const { params, runtimeToolsAllowPolicy } = await resolveCliRuntimeToolPolicy(request);
  expect([params.cliToolAvailability, runtimeToolsAllowPolicy]).toEqual([tools, allow]);
}

it.each([base, ordinary])("mediates delegated and ordinary Claude turns: %j", async (request) => {
  await expectPolicy(request, emptyTools, ["*"]);
});

it("refuses a backend that cannot enforce live delegated authority", async () => {
  await expect(
    resolveCliRuntimeToolPolicy(makeInput({ canEnforceExactToolAvailability: false })),
  ).rejects.toThrow("cannot enforce delegated execution tool policy");
});

it.each<Overrides>([
  { canEnforceExactToolAvailability: false },
  { bundleMcp: false },
  { params: { sessionEntry: { ...session, execHost: "node" } } },
])("refuses an unmediated workspace-only run: %j", async (overrides) => {
  await expect(resolveCliRuntimeToolPolicy(makeInput(overrides, workspace))).rejects.toThrow(
    "cannot enforce workspace-only tool policy",
  );
});

it("preserves an exact tool cap when replacing native tools", async () => {
  const request = makeInput(
    {
      params: { cliToolAvailability: { native: ["Read"], openClaw: ["message"] } },
      projectNativeToolAuthority: () => ["read"],
    },
    workspace,
  );
  await expectPolicy(request, { native: [], openClaw: ["message", "read"] });
});

it("keeps backend-enforced tool-free questions independent of the file tool policy", async () => {
  await expectPolicy(
    makeInput(
      {
        isSideQuestion: true,
        skipsTurnPreparation: true,
        sideQuestionToolMode: "disabled",
      },
      workspace,
    ),
  );
});

it.each<Overrides>([
  { backendId: "fixture-cli" },
  { bundleMcp: false },
  { canEnforceExactToolAvailability: false },
  { isSideQuestion: true },
  { skipsTurnPreparation: true },
  { params: { cliToolAvailability: nativeSelection } },
  { params: { sessionEntry: { ...session, execHost: "node" } } },
])("preserves the unmediated ordinary CLI surface: %j", async (overrides) => {
  await expectPolicy(makeInput(overrides, ordinary), overrides.params?.cliToolAvailability);
});

const managedNative = ["Agent", "Workflow"];
const completion: Partial<RunCliAgentParams> = {
  trustedInternalHandoff: {
    kind: "subagent-completion",
    sourceSessionKey: "agent:coder:subagent:child",
    targetSessionKey: "agent:coder:dashboard:coding",
    targetSessionId: "coding",
    provider: "claude-cli",
    model: "fixture",
  },
};
it("keeps observed MCP names literal on completion instead of expanding write or adding native tools", async () => {
  const openClaw = ["write", "project_lookup", "sessions_spawn"];
  const systemPromptReport = buildSystemPromptReport({
    source: "run",
    generatedAt: 1,
    bootstrapMaxChars: 0,
    systemPrompt: "",
    skillsPrompt: "",
    injectedWorkspaceFiles: [],
    tools: [...openClaw, "newly_listed"].map((name) => ({ name, parameters: { type: "object" } })),
  });
  const { params, runtimeToolsAllowPolicy } = await resolveCliRuntimeToolPolicy(
    makeInput({
      params: {
        ...completion,
        sessionEntry: { ...session, systemPromptReport },
        cliMcpStartup: { digest: "native", schemaHash: "source", implicit: true },
        cliToolAvailability: { native: [], openClaw },
      },
      resolveManagedNativeTools: () => ["Shell"],
    }),
  );
  expect(params.cliToolAvailability).toEqual({ native: [], openClaw });
  expect(runtimeToolsAllowPolicy).toBeUndefined();
  const { mcpGrant } = prepareCliMcpGrant(params, {
    context: { sessionKey: "agent:coder:dashboard:coding", senderIsOwner: false },
    tools: systemPromptReport.tools.entries,
    runtimeToolsAllowPolicy,
    promptBuildRestrictsTools: false,
    nativeAuthorityAllowed: false,
    projectNativeToolAuthority: undefined,
  });
  expect(mcpGrant?.context.toolsAllow).toEqual(openClaw);
});
function withManagedNative(overrides: Overrides, defaults = ordinary): Input {
  return makeInput(
    {
      resolveManagedNativeTools: ({ agentId }) => (agentId === "coder" ? managedNative : []),
      ...overrides,
    },
    defaults,
  );
}

it.each([
  {},
  { params: completion },
  { params: { toolsAllow: intersectSessionEventToolsAllow(["*"], ["*", "read"]) } },
])(
  "keeps the operator's managed native tools on ordinary and completion turns: %j",
  async (overrides) => {
    await expectPolicy(withManagedNative(overrides), { native: managedNative, openClaw: [] }, [
      "*",
    ]);
    const result = await resolveCliRuntimeToolPolicy(withManagedNative(overrides));
    expect(result.managedNativeTools).toEqual(managedNative);
  },
);

it.each<[string, Overrides, Input]>([
  [
    "a wildcard narrowed by a second policy",
    { params: { toolsAllow: attachToolAllowlistIntersection(["*"], [["*"], ["read"]]) } },
    ordinary,
  ],
  ["delegated execution", {}, base],
  ["workspace-only", { params: { config: { tools: { fs: { workspaceOnly: true } } } } }, ordinary],
  [
    "an optional sandbox",
    { params: { config: { agents: { defaults: { sandbox: { mode: "all" } } } } } },
    ordinary,
  ],
  [
    "guarded permissions",
    { params: { sessionEntry: { ...session, permissionMode: "guarded" } } },
    ordinary,
  ],
  ["node commands", { params: { config: { tools: { exec: { host: "node" } } } } }, ordinary],
  ["run node commands", { params: { execOverrides: { host: "node" } } }, ordinary],
  [
    "another CLI's node commands",
    { backendId: "fixture-cli", params: { execOverrides: { host: "node" } } },
    ordinary,
  ],
  ["a caller tool cap", { params: { ...completion, toolsAllow: ["read"] } }, ordinary],
])("drops managed native tools for %s", async (_name, overrides, defaults) => {
  const result = await resolveCliRuntimeToolPolicy(withManagedNative(overrides, defaults));
  expect(result.params.cliToolAvailability?.native).toEqual([]);
  expect(result.managedNativeTools).toEqual([]);
});

it("leaves node-placed Claude turns on their unmediated native surface", async () => {
  await expectPolicy(
    withManagedNative({ params: { sessionEntry: { ...session, execHost: "node" } } }),
    undefined,
  );
});

it.each<[string, Tools | undefined, { name: string }[], boolean]>([
  [
    "an explicit run without read",
    { native: [], openClaw: ["view_image"] },
    [{ name: "view_image" }],
    false,
  ],
  ["an ordinary catalog", undefined, [{ name: "view_image" }], true],
  [
    "a mediated read tool",
    { native: [], openClaw: ["view_image", "read"] },
    [{ name: "view_image" }, { name: "read" }],
    true,
  ],
  ["a native read tool", { native: ["Read"], openClaw: [] }, [], true],
  [
    "a native search tool without read",
    { native: ["WebSearch"], openClaw: ["view_image"] },
    [{ name: "view_image" }],
    false,
  ],
])("derives the admitted read decision for %s", (_label, cliToolAvailability, tools, expected) => {
  const { mcpGrant } = prepareCliMcpGrant(
    { ...ordinary.params, cliToolAvailability },
    {
      context: { sessionKey: "agent:coder:dashboard:coding", senderIsOwner: true },
      tools,
      runtimeToolsAllowPolicy: undefined,
      promptBuildRestrictsTools: false,
      nativeAuthorityAllowed: true,
      projectNativeToolAuthority: (names) =>
        names.flatMap((name) =>
          name === "Read" ? ["read"] : name === "WebSearch" ? ["web_search"] : [],
        ),
    },
  );
  expect(mcpGrant?.context.admittedReadAllowed).toBe(expected);
});

it("withholds admitted read after an exact CLI tool cap", async () => {
  const { params } = await resolveCliRuntimeToolPolicy(
    makeInput(
      {
        backendId: "claude-cli",
        params: {
          provider: "claude-cli",
          sessionEntry: session,
          toolsAllow: ["view_image"],
        },
      },
      ordinary,
    ),
  );
  expect(params.cliToolAvailability).toEqual({ native: [], openClaw: ["view_image"] });
  const { mcpGrant } = prepareCliMcpGrant(params, {
    context: { sessionKey: "agent:coder:dashboard:coding", senderIsOwner: true },
    tools: [{ name: "view_image" }],
    runtimeToolsAllowPolicy: undefined,
    promptBuildRestrictsTools: false,
    nativeAuthorityAllowed: true,
    projectNativeToolAuthority: (names) => (names.includes("Read") ? ["read"] : []),
  });
  expect(mcpGrant?.context.admittedReadAllowed).toBe(false);
});

it("keeps an ordinary catalog readable without native tool projection", () => {
  const { mcpGrant } = prepareCliMcpGrant(
    { ...ordinary.params, cliToolAvailability: undefined },
    {
      context: { sessionKey: "agent:coder:dashboard:coding", senderIsOwner: true },
      tools: [{ name: "view_image" }],
      runtimeToolsAllowPolicy: undefined,
      promptBuildRestrictsTools: false,
      nativeAuthorityAllowed: true,
      projectNativeToolAuthority: undefined,
    },
  );
  expect(mcpGrant?.context.admittedReadAllowed).toBe(true);
});

it("withholds admitted read for a nonempty native surface without a projector", () => {
  const { mcpGrant } = prepareCliMcpGrant(
    {
      ...ordinary.params,
      cliToolAvailability: { native: ["Read"], openClaw: ["view_image"] },
    },
    {
      context: { sessionKey: "agent:coder:dashboard:coding", senderIsOwner: true },
      tools: [{ name: "view_image" }],
      runtimeToolsAllowPolicy: undefined,
      promptBuildRestrictsTools: false,
      nativeAuthorityAllowed: true,
      projectNativeToolAuthority: undefined,
    },
  );
  expect(mcpGrant?.context.admittedReadAllowed).toBe(false);
});

it("narrows admitted read when observed native tools omit read", () => {
  const { mcpGrant, resolveAdmittedReadAllowed } = prepareCliMcpGrant(
    {
      ...ordinary.params,
      cliToolAvailability: { native: ["Read", "WebSearch"], openClaw: ["view_image"] },
    },
    {
      context: { sessionKey: "agent:coder:dashboard:coding", senderIsOwner: true },
      tools: [{ name: "view_image" }],
      runtimeToolsAllowPolicy: undefined,
      promptBuildRestrictsTools: false,
      nativeAuthorityAllowed: true,
      projectNativeToolAuthority: (names) =>
        names.flatMap((name) =>
          name === "Read" ? ["read"] : name === "WebSearch" ? ["web_search"] : [],
        ),
    },
  );
  expect(mcpGrant?.context.admittedReadAllowed).toBe(true);
  expect(resolveAdmittedReadAllowed(["read"])).toBe(true);
  expect(resolveAdmittedReadAllowed(["web_search"])).toBe(false);
});

it("withholds admitted read when native authority is not allowed", () => {
  const { mcpGrant } = prepareCliMcpGrant(
    { ...ordinary.params, cliToolAvailability: undefined },
    {
      context: { sessionKey: "agent:coder:dashboard:coding", senderIsOwner: true },
      tools: [{ name: "view_image" }],
      runtimeToolsAllowPolicy: undefined,
      promptBuildRestrictsTools: false,
      nativeAuthorityAllowed: false,
      projectNativeToolAuthority: undefined,
    },
  );
  expect(mcpGrant?.context.admittedReadAllowed).toBe(false);
});

it("offers a CLI run only the names of an exact cap", async () => {
  const offered = async (toolsAllow: ToolGrant) =>
    (
      await resolveCliRuntimeToolPolicy(
        makeInput({ params: { sessionEntry: undefined, toolsAllow } }),
      )
    ).params.cliToolAvailability?.openClaw;
  expect(await offered(["write"])).toEqual(["write", "apply_patch"]);
  expect(await offered(exactToolGrant(["write"]))).toEqual(["write"]);
});

const sandboxConfig: OpenClawConfig = {
  agents: { defaults: { sandbox: { mode: "all" } } },
  tools: { sandbox: { tools: { alsoAllow: ["group:web"] } } },
};
const sandboxSearch = makeInput(
  {
    params: { agentId: "coder", config: sandboxConfig },
    resolveManagedNativeTools: () => ["Agent", "Workflow", "WebSearch"],
  },
  ordinary,
);

it.each<[string, Overrides, string[], string?]>([
  ["optional sandbox", {}, ["WebSearch"]],
  [
    "full permissions",
    { params: { sessionEntry: { ...session, permissionMode: "full" } } },
    ["WebSearch"],
  ],
  [
    "guarded permissions",
    { params: { sessionEntry: { ...session, permissionMode: "guarded" } } },
    [],
  ],
  ["node commands", { params: { execOverrides: { host: "node" } } }, []],
  ["caller cap", { params: { toolsAllow: ["read", "web_search"] } }, []],
  ["another CLI", { backendId: "fixture-cli" }, []],
  ["side question", { isSideQuestion: true }, []],
  [
    "workspace-only",
    {
      params: {
        config: {
          ...sandboxConfig,
          tools: { ...sandboxConfig.tools, fs: { workspaceOnly: true } },
        },
      },
    },
    ["WebSearch"],
  ],
  [
    "required sandbox",
    { params: { sessionEntry: { ...session, sandbox: "required" } } },
    [],
    "sandbox-required",
  ],
  [
    "sandbox execution target",
    {
      params: {
        config: { ...sandboxConfig, tools: { ...sandboxConfig.tools, exec: { host: "sandbox" } } },
      },
    },
    [],
    "sandbox-required",
  ],
])(
  "preserves sandboxed CLI search and admission for %s",
  async (_name, overrides, native, reason) => {
    const request = makeInput(overrides, sandboxSearch);
    const result = await resolveCliRuntimeToolPolicy(request);
    expect(result.params.cliToolAvailability?.native).toEqual(native);
    const backend = { ...createClaudeMcpCliBackend(), id: request.backendId, bundleMcp: true };
    const restriction = resolveAgentHarnessSessionExecutionRestriction({
      harness: cliRuntimeExecutionMetadata(backend, {
        nativeTools: result.nativeExecutionTools,
      }),
      cfg: result.params.config ?? {},
      agentId: request.policyAgentId,
      sessionKey: request.policySessionKey!,
      entry: result.params.sessionEntry ?? session,
    });
    expect(restriction?.reason).toBe(reason);
  },
);

it.each([
  ["claude-cli", ["WebSearch"]],
  ["claude-cli", ["WebSearch", "Read"]],
  ["fixture-cli", ["WebSearch"]],
] as const)(
  "does not classify %s native tools %j as sandbox mediation",
  async (id, nativeTools) => {
    const result = await resolveCliRuntimeToolPolicy(
      makeInput(
        {
          backendId: id,
          params: { cliToolAvailability: { native: [...nativeTools], openClaw: [] } },
        },
        ordinary,
      ),
    );
    const backend = { ...createClaudeMcpCliBackend(), id, bundleMcp: true };
    expect(
      cliRuntimeExecutionMetadata(backend, { nativeTools: result.nativeExecutionTools })
        .toolExecutionMediated,
    ).toBe(false);
  },
);
