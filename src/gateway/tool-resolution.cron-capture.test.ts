import assert from "node:assert/strict";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createTestAdmittedRunContext } from "../agents/admitted-run-context.test-support.js";
import {
  gateAgentToolExecution,
  markAgentToolExecutionUnavailable,
} from "../agents/agent-tool-availability.js";
import { copyAgentToolMetadata } from "../agents/agent-tool-metadata.js";
import { persistAuthProfileBatch } from "../agents/auth-profiles/upsert-with-lock.js";
import { resolveExecTarget } from "../agents/bash-tools.exec-target.js";
import { buildCliMcpGrantContext } from "../agents/cli-runner/mcp-grant-context.js";
import {
  prepareCliMcpGrant,
  prepareCliMcpToolProjection,
} from "../agents/cli-runner/prepare-mcp.js";
import * as pluginTools from "../agents/openclaw-plugin-tools.js";
import * as openClawTools from "../agents/openclaw-tools.js";
import { resolveScheduledToolPolicyContext } from "../agents/scheduled-tool-policy.js";
import { prepareAgentToolSurfacePresentation } from "../agents/tool-surface-model-plan.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { withGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import {
  clearRuntimeConfigSnapshot,
  setAppliedRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { loadCronStore } from "../cron/store.js";
import {
  claimAgentRunDelegatedAuthority,
  clearAgentRunContext,
  registerAgentRunContext,
  releaseAgentRunDelegatedAuthority,
  validateAgentRunDelegatedAuthority,
} from "../infra/agent-run-registry.js";
import { setPluginToolMeta } from "../plugins/tool-metadata.js";
import { cleanupSessionStateForTest } from "../test-utils/session-state-cleanup.js";
import { createAgentRuntimeApprovalAuthorityValidator } from "./agent-runtime-approval-authority.js";
import { revokeMcpLoopbackClientGrant } from "./mcp-grant-store.js";
import * as mcp from "./mcp-http-request.test-support.js";
import {
  resolveMcpLoopbackPolicyTools,
  resolveMcpLoopbackScopedTools,
} from "./mcp-http.runtime.js";
import { useLoopbackServerForTest } from "./mcp-http.test-support.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { createRequestGatewayMethodRegistry } from "./server-methods.js";
import { createReadService } from "./server-methods/cron-read.test-support.js";
import * as toolAuthority from "./tool-resolution-authority.js";
import { resolveGatewayScopedTools } from "./tool-resolution.js";

const SESSION = "agent:main:main";
const RUN = "cli-cron-capture";
const makeTool = (name: string, execute: AnyAgentTool["execute"]): AnyAgentTool => ({
  name,
  label: name,
  description: "Fixture tool",
  parameters: { type: "object" },
  execute,
});
function findTool<T extends { name: string }>(tools: readonly T[], name: string): T {
  return expectDefined(
    tools.find((tool) => tool.name === name),
    name,
  );
}
const emptyResult = async () => ({ content: [], details: {} });

const tempDirs = createTempDirTracker();

afterEach(async () => {
  vi.restoreAllMocks();
  try {
    for (const stateDir of tempDirs.dirs) {
      await cleanupSessionStateForTest({ stateDir });
    }
    tempDirs.cleanup();
  } finally {
    clearRuntimeConfigSnapshot();
    vi.unstubAllEnvs();
  }
});

it("keeps standalone plugin tools fenced by their original live grant", async () => {
  const root = tempDirs.make("openclaw-plugin-grant-");
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  const cfg: OpenClawConfig = { tools: { allow: ["probe"] }, plugins: { enabled: false } };
  setRuntimeConfigSnapshot(cfg);
  let current = true;
  const effect = vi.fn();
  vi.spyOn(pluginTools, "resolveOpenClawPluginToolsForOptionsAsync").mockImplementation(
    async ({ options }) => {
      const assertCurrent = expectDefined(options?.assertInvocationCurrent, "grant guard");
      return [
        makeTool("probe", async () => {
          assertCurrent();
          effect();
          return emptyResult();
        }),
      ];
    },
  );
  const { tools } = await resolveMcpLoopbackScopedTools({
    cfg,
    context: { sessionKey: SESSION, senderIsOwner: true, toolsAllow: ["probe"] },
    isGrantCurrent: () => current,
  });
  const tool = findTool(tools, "probe");
  await tool.execute("allowed", {});
  expect(effect).toHaveBeenCalledOnce();
  current = false;
  await expect(tool.execute("revoked", {})).rejects.toThrow("grant is no longer active");
  expect(effect).toHaveBeenCalledOnce();
});

it("captures only callable plugin authority while retaining offered definitions", async () => {
  const callable = makeTool("callable_plugin", vi.fn(emptyResult));
  const refused = makeTool("refused_plugin", vi.fn(emptyResult));
  for (const tool of [callable, refused]) {
    setPluginToolMeta(tool, { pluginId: "fixture", optional: false });
  }
  const createTools = vi
    .spyOn(openClawTools, "createOpenClawToolsAsync")
    .mockResolvedValue([
      callable,
      markAgentToolExecutionUnavailable(
        copyAgentToolMetadata(refused, gateAgentToolExecution(refused, "Unavailable this turn")),
      ),
    ]);
  const cfg: OpenClawConfig = {
    tools: { allow: ["callable_plugin", "refused_plugin"] },
    plugins: { enabled: false },
  };
  setRuntimeConfigSnapshot(cfg);

  const scoped = await resolveGatewayScopedTools({
    cfg,
    sessionKey: SESSION,
    surface: "loopback",
    senderIsOwner: true,
  });
  const options = expectDefined(createTools.mock.calls[0]?.[0], "tool options");
  expect(scoped.tools.map((tool) => tool.name)).toEqual(["callable_plugin", "refused_plugin"]);
  expect(options.inheritedToolAllowlist).toEqual(["callable_plugin"]);
  expect(options.cronCreatorToolAllowlist).toEqual([
    { name: "callable_plugin", pluginId: "fixture" },
  ]);
  scoped.captureFinalToolAllowlists?.(new Set(["callable_plugin", "refused_plugin"]));
  expect(options.cronCreatorToolAllowlist).toEqual([
    { name: "callable_plugin", pluginId: "fixture" },
  ]);
  expect(options.cronCreatorToolAllowlistCaptureRef?.value).toEqual({
    version: 1,
    source: "final-executable-surface",
  });
});

it.each([false, true])(
  "retains only required native delivery tools (required=%s)",
  async (required) => {
    const root = tempDirs.make("openclaw-native-delivery-");
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    const cfg: OpenClawConfig = {
      agents: { defaults: { workspace: root, experimental: { localModelLean: true } } },
      plugins: { enabled: false },
    };
    setRuntimeConfigSnapshot(cfg);
    vi.spyOn(openClawTools, "createOpenClawToolsAsync").mockImplementation(async () => [
      makeTool("message", emptyResult),
      makeTool("tts", emptyResult),
    ]);
    const resolve = (overrides?: string[]) =>
      resolveGatewayScopedTools({
        cfg,
        sessionKey: SESSION,
        surface: "loopback",
        senderIsOwner: true,
        sourceReplyDeliveryMode: required ? "message_tool_only" : undefined,
        localModelLeanPreserveToolNames: overrides,
      });
    expect((await resolve([])).tools.map((t) => t.name)).toEqual(required ? ["message"] : []);
    expect((await resolve()).tools.map((t) => t.name)).toEqual(["message", "tts"]);
  },
);

describe("native loopback Lean policy", () => {
  const runtime = useLoopbackServerForTest();
  it.each(
    [false, true].flatMap((catalog) =>
      ["lean", "allow", "deny", "inherited", "off", "runtime", "wildcard"].map((policy) => ({
        catalog,
        policy,
      })),
    ),
  )(
    "enforces $policy policy across projection and calls (catalog=$catalog)",
    async ({ catalog, policy }) => {
      const root = tempDirs.make("openclaw-native-tools-");
      vi.stubEnv("OPENCLAW_STATE_DIR", root);
      const names = ["web_fetch", "automations"];
      const allowed = ["allow", "off", "runtime"].includes(policy);
      // The wildcard also projects the native coding tools, but it never opts back into scheduling.
      const expected =
        policy === "wildcard"
          ? ["web_fetch", "ls", "read", "edit", "write", "apply_patch", "exec", "process"]
          : allowed
            ? names
            : ["web_fetch"];
      const cfg: OpenClawConfig = {
        agents: {
          defaults: { workspace: root, experimental: { localModelLean: policy === "off" } },
          entries: {
            main: {},
            scoped: {
              experimental: { localModelLean: policy !== "off" },
              ...(["allow", "deny"].includes(policy)
                ? {
                    tools: {
                      allow: names,
                      ...(policy === "deny" ? { deny: ["automations"] } : {}),
                    },
                  }
                : {}),
            },
          },
        },
        plugins: { enabled: false },
      };
      await setAppliedRuntimeConfigSnapshot(cfg, cfg);
      const effect = vi.fn(emptyResult);
      const createTools = vi
        .spyOn(openClawTools, "createOpenClawToolsAsync")
        .mockImplementation(async () => [
          makeTool("web_fetch", emptyResult),
          makeTool("automations", effect),
        ]);
      if (policy === "inherited") {
        const original = toolAuthority.resolveGatewayRequesterToolPolicies;
        vi.spyOn(toolAuthority, "resolveGatewayRequesterToolPolicies").mockImplementation(
          async (...args) => ({
            ...(await original(...args)),
            inheritedToolPolicy: { allow: names },
          }),
        );
      }
      const runId = `lean-${policy}-${catalog}`;
      const admission = mcp.prepareAdmission(runId, "native-tools", { cfg });
      using resources = new DisposableStack();
      resources.defer(() => admission.close());
      const run = {
        runId,
        agentId: "main",
        sessionKey: SESSION,
        sessionId: runId,
        runtimePolicySessionKey: "agent:scoped:main",
        senderIsOwner: true,
        sessionFile: "unused.jsonl",
        workspaceDir: root,
        prompt: "fixture",
        provider: "fixture",
        model: "fixture",
        timeoutMs: 5000,
        config: cfg,
        admittedRunContext: await admission.admit("embedded"),
      };
      const runtimeToolsAllowPolicy =
        policy === "runtime" ? names : policy === "wildcard" ? ["*"] : undefined;
      const context = buildCliMcpGrantContext({
        run,
        config: cfg,
        agentId: "main",
        runtimePolicyAgentId: "scoped",
        modelProvider: run.provider,
        modelId: run.model,
        requireExplicitMessageTarget: false,
        explicitToolsAllow: runtimeToolsAllowPolicy,
      });
      if (catalog) {
        context.toolSurfacePresentation = prepareAgentToolSurfacePresentation({
          config: cfg,
          agentId: "main",
          toolsEnabled: true,
          forceDirectMessageTool: false,
          codeModeOverride: false,
          isRawModelRun: false,
        });
        expect(context.toolSurfacePresentation.toolSearch.enabled).toBe(true);
      }
      const projected = await prepareCliMcpToolProjection(run, {
        agentId: "main",
        context,
        resources,
        policyAgentId: "scoped",
        policySessionKey: run.runtimePolicySessionKey,
        scope: { cfg },
        forGrant: async () => ({}),
        runtimeToolsAllowPolicy,
        resolvePolicyTools: resolveMcpLoopbackPolicyTools,
        resolveScopedTools: resolveMcpLoopbackScopedTools,
      });
      expect(projected.tools.map((t) => t.name)).toEqual(expected);
      const grant = expectDefined(
        prepareCliMcpGrant(projected.params, {
          context,
          tools: projected.tools,
          hostOwnedTools: [],
          runtimeToolsAllowPolicy,
          promptBuildRestrictsTools: false,
          nativeAuthorityAllowed: false,
          projectNativeToolAuthority: undefined,
        }).mcpGrant,
        "grant",
      );
      expect(grant.context.toolsAllowCatalogOnly).toBe(policy === "runtime" ? undefined : true);
      const listener = runtime();
      const active = mcp.captureGrant(
        { ...grant, runtimeOwnerToken: listener.ownerToken },
        runId,
        (token) => resources.defer(() => revokeMcpLoopbackClientGrant(token)),
      );
      const call = (name: string) =>
        mcp
          .request(
            listener,
            catalog ? mcp.toolCall("dispatch_action", { id: name, args: {} }) : mcp.toolCall(name),
            active,
          )
          .then(mcp.json);
      expect(await call("web_fetch")).toMatchObject({ result: { isError: false } });
      expect(await call("automations")).toMatchObject({ result: { isError: !allowed } });
      expect(effect).toHaveBeenCalledTimes(allowed ? 1 : 0);
      const opts = expectDefined(createTools.mock.calls.at(-1)?.[0], "bound tools");
      expect(opts.inheritedToolAllowlist).toEqual(
        ["allow", "deny", "inherited", "runtime"].includes(policy) ? expected : [],
      );
    },
  );
});

it.each(["inherited", "finite", "schema-filtered", "denied", "excluded"] as const)(
  "persists the %s creator authority",
  async (scenario) => {
    const unreadableSchema = scenario === "schema-filtered";
    const nativeExec = !unreadableSchema;
    const toolsAllow = scenario === "finite" ? ["exec"] : undefined;
    const nativeRestriction =
      scenario === "denied" ? "deny" : scenario === "excluded" ? "allow" : undefined;
    const root = tempDirs.make("openclaw-cli-cron-capture-");
    const storePath = path.join(root, "cron", "jobs.json");
    const cfg: OpenClawConfig = {
      agents: {
        entries: { main: {} },
        defaults: { model: "openai/gpt-4.1", sandbox: { mode: "non-main" } },
      },
      tools: {
        allow: [
          "automations",
          ...(nativeRestriction === "allow" ? [] : ["exec"]),
          ...(!nativeExec ? ["sessions_list"] : []),
          ...(unreadableSchema ? ["unreadable_plugin"] : []),
        ],
        ...(nativeRestriction === "deny" ? { deny: ["exec"] } : {}),
        exec: { host: "auto" },
      },
      plugins: { enabled: false },
    };
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    await persistAuthProfileBatch({
      stateDir: root,
      profiles: [
        {
          profileId: "openai:fixture",
          credential: { type: "api_key", provider: "openai", key: "synthetic-key" },
        },
      ],
    });
    setRuntimeConfigSnapshot(cfg);
    if (unreadableSchema) {
      const tool = makeTool("unreadable_plugin", vi.fn(emptyResult));
      Object.defineProperty(tool.parameters, "properties", {
        enumerable: true,
        get: () => {
          throw new Error("plugin schema is unavailable");
        },
      });
      vi.spyOn(pluginTools, "resolveOpenClawPluginToolsForOptionsAsync").mockResolvedValue([tool]);
    }
    const cron = createReadService({
      storePath,
      cronEnabled: false,
      defaultAgentId: "main",
      enqueueSystemEvent: vi.fn(),
      runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
    });
    const context = createDirectChatContext({
      cron,
      cronStorePath: storePath,
      getGatewayMethodRegistry: () => createRequestGatewayMethodRegistry(),
      validateAgentRuntimeApprovalAuthority: createAgentRuntimeApprovalAuthorityValidator(),
    });
    const { operationalRunInstance } = createTestAdmittedRunContext(RUN);
    const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
    registerAgentRunContext(RUN, { agentId: "main", sessionKey: SESSION });
    try {
      await withGatewayToolCallerIdentity(
        {
          agentId: "main",
          sessionKey: SESSION,
          turnSourceLocal: true,
          turnSourceAccountId: "default",
          operationalRunInstance,
          approvalAuthority: authority,
          receiptAuthority: () => {
            if (!validateAgentRunDelegatedAuthority(authority)) {
              throw new Error("agent tool caller authority is no longer active");
            }
          },
          gatewayContextResolver: () => context,
        },
        async () => {
          const scoped = await resolveMcpLoopbackScopedTools({
            cfg,
            context: {
              sessionKey: SESSION,
              runId: RUN,
              accountId: "default",
              senderIsOwner: true,
              ...(!nativeExec
                ? {
                    toolsAllow: ["automations", ...(unreadableSchema ? ["unreadable_plugin"] : [])],
                  }
                : {}),
              nativeCronCreatorToolAllowlist: nativeExec ? ["exec"] : [],
            },
          });
          expect(scoped.toolSchema.map((tool) => tool.name)).toEqual(["automations"]);
          await findTool(scoped.tools, "automations").execute("create", {
            action: "add",
            job: {
              name: "Read the Gateway input",
              enabled: false,
              schedule: { kind: "every", everyMs: 60_000 },
              sessionTarget: "isolated",
              payload: {
                kind: "agentTurn",
                message: "Read the input on the Gateway host.",
                ...(toolsAllow ? { toolsAllow } : {}),
              },
              delivery: { mode: "none" },
            },
          });
        },
      );
      const stored = expectDefined((await loadCronStore(storePath)).jobs[0], "persisted job");
      assert(stored.payload.kind === "agentTurn");
      const policy = resolveScheduledToolPolicyContext({
        toolsAllow: stored.payload.toolsAllow,
        scheduledToolPolicy: stored.scheduledToolPolicy,
        callerOrigin: stored.toolsAllowProvenance?.callerOrigin,
        execTarget: stored.toolsAllowExecTarget,
      });
      const capturesNativeExec = nativeExec && !nativeRestriction;
      expect(stored.payload.toolsAllow).toEqual(toolsAllow ?? ["*"]);
      expect(stored.toolsAllowExecTarget).toEqual(
        capturesNativeExec ? { version: 1, host: "gateway" } : undefined,
      );
      if (capturesNativeExec) {
        expect(
          resolveExecTarget({
            configuredTarget: policy?.execTarget?.host ?? cfg.tools?.exec?.host,
            elevatedRequested: false,
            sandboxAvailable: true,
          }).effectiveHost,
        ).toBe("gateway");
      }
      expect(stored.scheduledToolPolicy).toEqual({
        version: 1,
        mode: "account",
        ownerSessionKey: SESSION,
        ownerAccountId: "default",
      });
    } finally {
      cron.stop();
      releaseAgentRunDelegatedAuthority(authority);
      clearAgentRunContext(RUN);
    }
  },
);
