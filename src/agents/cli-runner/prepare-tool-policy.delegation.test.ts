import { expect, it } from "vitest";
import { intersectSessionEventToolsAllow } from "../../auto-reply/reply/session-event-target.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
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
    [],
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

it.each([
  { config: { tools: { deny: ["web_search"] } } },
  { toolExecutionAllow: ["read"] },
  { toolOverrides: { webSearch: false } },
])(
  "keeps native delegated execution inside conversation denials and caps: %j",
  async (restriction) => {
    await expect(
      resolveCliRuntimeToolPolicy(
        makeInput(
          {
            skipsTurnPreparation: true,
            projectNativeToolAuthority: () => ["web_search"],
            params: {
              ...restriction,
              executionMode: "native-tool",
              cliToolAvailability: { native: ["WebSearch"], openClaw: [] },
            },
          },
          ordinary,
        ),
      ),
    ).rejects.toThrow(/conversation policy/);
  },
);

it("runs only the admitted native operation while retaining intersected caps", async () => {
  const request = makeInput(
    {
      skipsTurnPreparation: true,
      projectNativeToolAuthority: () => ["web_search"],
      params: {
        executionMode: "native-tool",
        config: { tools: { fs: { workspaceOnly: true } } },
        cliToolAvailability: { native: ["WebSearch"], openClaw: [] },
        toolExecutionAllow: ["web_search"],
      },
    },
    ordinary,
  );
  const result = await resolveCliRuntimeToolPolicy(request);
  expect(result.params.cliToolAvailability?.native).toEqual(["WebSearch"]);
  const backend = { ...createClaudeMcpCliBackend(), id: request.backendId, bundleMcp: true };
  const admission = {
    harness: cliRuntimeExecutionMetadata(backend, { nativeTools: result.nativeExecutionTools }),
    cfg: result.params.config ?? {},
    agentId: request.policyAgentId,
    sessionKey: request.policySessionKey!,
    entry: result.params.sessionEntry ?? session,
  };
  expect(resolveAgentHarnessSessionExecutionRestriction(admission)).toBeUndefined();
  expect(
    resolveAgentHarnessSessionExecutionRestriction({
      ...admission,
      entry: { ...admission.entry, sandbox: "required" },
    })?.reason,
  ).toBe("sandbox-required");
  request.params.toolExecutionAllow = attachToolAllowlistIntersection(
    ["web_search", "read"],
    [["web_search", "read"], ["read"]],
  );
  await expect(resolveCliRuntimeToolPolicy(request)).rejects.toThrow(/conversation policy/);
});
