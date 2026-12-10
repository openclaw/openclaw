// Records which sender bit and operator grant a non-owner requester's scheduled run hands
// the tool factory, per placement, and what the produced sessions tool then does through the
// in-process Gateway's real handlers.
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import { createOpenClawCodingToolsInternalAsync } from "../../agents/agent-tools.async.js";
import type { RunEmbeddedAgentParams } from "../../agents/embedded-agent-runner/run/params.js";
import { resolveSandboxToolPolicyForAgent } from "../../agents/sandbox/tool-policy.js";
import { ToolAuthorizationError, ToolInputError } from "../../agents/tool-input-error.js";
import {
  createAdmittedGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "../../agents/tools/gateway-caller-context.js";
import { prepareSandboxSessionTools } from "../../agents/tools/sessions-operator-authority.js";
import {
  loadSessionEntry,
  replaceSessionEntrySync,
} from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  CREATOR,
  SESSION,
  SESSION_ID,
  createCronFixture,
  installRequesterCronAuthorityTestHooks,
  stateDir,
} from "../../gateway/server-methods/requester-cron-authority.test-support.js";
import type { GatewayRequestContext } from "../../gateway/server-methods/types.js";
import { bindGatewayContextResolver } from "../../plugins/runtime/gateway-request-scope.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { setUserProfileRole } from "../../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { admitEventOccurrence } from "../event-occurrence-admission.js";
import {
  readScheduledOccurrenceAutomationsScope,
  readScheduledSenderBit,
} from "../execution-context-registry.js";
import { runCronSessionTurn } from "../session-run.js";
import { resolveCronSessionTargetSessionKey } from "../session-target.js";
import { saveCronStore } from "../store.js";
import type { CronJob, CronStoredJob } from "../types.js";
import {
  createAuthorityCronService,
  prepareAuthorityConfig,
  resetAuthorityRunHarness,
} from "./run.authority.test-support.js";
import { realCronSession } from "./run.session.test-support.js";
import {
  loadRunCronIsolatedAgentTurn,
  makeCronSession,
  resolveCronSessionMock,
  runEmbeddedAgentMock,
} from "./run.test-harness.js";

const sessionRunner = vi.hoisted(() => ({
  runEmbedded: vi.fn<typeof import("../../agents/embedded-agent-runner/run.js").runEmbeddedAgent>(),
}));
// mock-isolation: Only model execution is synthetic; session admission and cron scheduling stay real.
vi.mock("../../agents/embedded-agent-runner/run.js", () => ({
  runEmbeddedAgent: sessionRunner.runEmbedded,
}));

// The options the real tool factory receives, recorded and passed through unchanged.
const factoryCalls = vi.hoisted((): Array<Record<string, unknown>> => []);
vi.mock("../../agents/openclaw-tools.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/openclaw-tools.js")>();
  return {
    ...actual,
    createOpenClawToolsWithPreparation: (
      ...args: Parameters<typeof actual.createOpenClawToolsWithPreparation>
    ) => {
      factoryCalls.push({ ...args[0] });
      return actual.createOpenClawToolsWithPreparation(...args);
    },
  };
});

// Every in-process Gateway RPC the tools dispatch, with the real handler's answer.
const rpcCalls = vi.hoisted((): Array<{ method: string; ok: boolean; error?: string }> => []);
vi.mock("../../gateway/server-plugin-in-process-dispatch.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../gateway/server-plugin-in-process-dispatch.js")>();
  return {
    ...actual,
    dispatchGatewayMethodInProcess: async (
      ...args: Parameters<typeof actual.dispatchGatewayMethodInProcess>
    ) => {
      const [method] = args;
      try {
        const result = await actual.dispatchGatewayMethodInProcess(...args);
        rpcCalls.push({ method, ok: true });
        return result;
      } catch (error) {
        rpcCalls.push({ method, ok: false, error: String(error) });
        throw error;
      }
    },
  };
});

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();
const realSession = await realCronSession();
await Promise.all([
  import("../../auto-reply/dispatch.js"),
  import("../../auto-reply/reply/get-reply-from-config.runtime.js").then((runtime) =>
    runtime.prewarmConfigDrivenReplyRuntime(),
  ),
]);

const MEMBER_EMAIL = "scheduled-member@example.test";
const member = () => ({ ...CREATOR, id: ensureProfileForEmail(MEMBER_EMAIL).id });
installRequesterCronAuthorityTestHooks(member);

const OTHER_KEY = "agent:main:dashboard:another-person";
const OTHER_ID = "another-person-session";
const MAIN_KEY = "agent:main:main";

beforeEach(() => {
  resetAuthorityRunHarness();
  realSession.install();
  factoryCalls.length = 0;
  rpcCalls.length = 0;
  sessionRunner.runEmbedded
    .mockReset()
    .mockImplementation((params) => runEmbeddedAgentMock(params));
});
const releases: Array<() => void> = [];
afterEach(() => {
  runEmbeddedAgentMock.mockReset();
  releases.splice(0).forEach((release) => release());
});

// A non-owner member role with session write, on a Gateway that enforces named roles.
async function memberConfig(overrides: Partial<OpenClawConfig> = {}) {
  const config = await prepareAuthorityConfig({
    gateway: {
      roles: {
        default: "member",
        definitions: {
          member: {
            sessions: { others: "write" },
            agents: "*",
            scopes: [
              "operator.read",
              "operator.write",
              "operator.sessions.write",
              "operator.approvals",
              "operator.questions",
              "operator.talk",
            ],
          },
        },
      },
    },
    tools: { sessions: { visibility: "all" } },
    ...overrides,
  });
  setUserProfileRole(member().id, "member");
  releases.push((await prepareUserProfileCatalog()).release);
  replaceSessionEntrySync(
    { sessionKey: OTHER_KEY },
    {
      sessionId: OTHER_ID,
      updatedAt: Date.now(),
      lifecycleRevision: "other",
      visibility: "shared",
      createdVia: "operator",
      createdActor: { type: "human", source: "profile", id: "another-person" },
    },
  );
  return config;
}

function memberJob(sessionTarget: CronStoredJob["sessionTarget"]): CronStoredJob {
  const now = Date.now();
  return {
    id: "member-job",
    agentId: "main",
    name: "Member session tidy",
    enabled: true,
    createdAtMs: now,
    updatedAtMs: now,
    schedule: { kind: "every", everyMs: 3_600_000 },
    sessionTarget,
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "Tidy my sessions" },
    delivery: { mode: "none" },
    state: {},
    sourceConversation: { sessionKey: SESSION, sessionId: SESSION_ID },
    scheduledToolPolicy: { mode: "account", ownerSessionKey: SESSION, ownerAccountId: "default" },
    createdActor: member(),
  } as CronStoredJob;
}

type ActionOutcome =
  | { result: "accepted" }
  | { result: "refused"; by: "tool" | "rpc"; error: string; rpc?: string };

type Observation = {
  contextSenderBit: string;
  automationsScope: string;
  senderIsOwner: string;
  grantOwner: string;
  sandbox: { renameOnly: boolean; sessionsAllowed: boolean };
  actions: Record<string, ActionOutcome>;
};

const ACTIONS: ReadonlyArray<[string, Record<string, unknown>]> = [
  ["group_set", { action: "group_set", names: ["Ops", "Personal"] }],
  ["patch targets", { action: "patch", targets: [{ sessionKey: OTHER_KEY }], group: "Ops" }],
  ["patch model", { action: "patch", sessionKey: OTHER_KEY, model: "openai/gpt-4.1" }],
  [
    "assign_owner",
    { action: "assign_owner", sessionKey: OTHER_KEY, ownerType: "human", ownerId: "unused" },
  ],
  ["group_delete", { action: "group_delete", name: "Ops" }],
  ["delete", { action: "delete", sessionKey: OTHER_KEY, expectedSessionId: OTHER_ID }],
];

// Builds the run's tools the way the embedded attempt does
// (embedded-agent-runner/run/attempt-tool-run-context.ts:94-121) and calls the sessions tool.
async function observeRun(
  params: RunEmbeddedAgentParams,
  context: GatewayRequestContext,
): Promise<Observation> {
  // The model-call lifecycle the session-event owner waits for before it counts the turn started.
  params.onExecutionPhase?.({ phase: "model_call_started" });
  await params.onExecutionStarted?.();
  await params.onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
  const admitted = await expectDefined(params.preparedRunAdmission, "run admission").admit(
    "gateway",
    params.runId,
  );
  bindGatewayContextResolver(admitted, () => context);
  const authority = readRunOperatorAuthority({ admittedRunContext: admitted });
  const caller = createAdmittedGatewayToolCallerIdentity({
    admittedRunContext: admitted,
    agentId: "main",
    sessionKey: params.sessionKey,
  });
  factoryCalls.length = 0;
  return await withGatewayToolCallerIdentity(caller, async () => {
    const tools = await createOpenClawCodingToolsInternalAsync({
      config: params.config,
      agentId: "main",
      sessionKey: params.sessionKey,
      sessionId: params.sessionId,
      runId: params.runId,
      operationalRunInstance: admitted.operationalRunInstance,
      workspaceDir: params.workspaceDir,
      cwd: params.cwd,
      runtimeToolAllowlist: params.toolsAllow,
      scheduledToolPolicy: params.scheduledToolPolicy,
      trigger: params.trigger,
      jobId: params.jobId,
      senderIsOwner: params.senderIsOwner,
      pluginExecutionAuthority: authority,
      toolConstructionPlan: {
        includeBaseCodingTools: false,
        includeShellTools: false,
        includeChannelTools: false,
        includeOpenClawTools: true,
        includePluginTools: false,
      },
    });
    const received = expectDefined(factoryCalls.at(-1), "tool factory call");
    const receivedAuthority = received.pluginExecutionAuthority as typeof authority;
    const sandboxPolicy = resolveSandboxToolPolicyForAgent(params.config, "main");
    const sandbox = prepareSandboxSessionTools({
      policy: sandboxPolicy,
      senderIsOwner: received.senderIsOwner as boolean | undefined,
      authority: receivedAuthority,
    });
    const sessions = expectDefined(
      tools.find((tool) => tool.name === "sessions"),
      "sessions tool",
    );
    const actions: Record<string, ActionOutcome> = {};
    for (const [name, args] of ACTIONS) {
      const before = rpcCalls.length;
      try {
        const result = await sessions.execute(`member-${name}`, {
          ...args,
          ...(name === "assign_owner" ? { ownerId: member().id } : {}),
        });
        const details = result.details as { status?: string; error?: string; gated?: boolean };
        const failedRpc = rpcCalls.slice(before).find((call) => !call.ok);
        actions[name] =
          details?.gated || details?.status === "forbidden"
            ? { result: "refused", by: "tool", error: JSON.stringify(details) }
            : failedRpc
              ? {
                  result: "refused",
                  by: "rpc",
                  error: JSON.stringify(details),
                  rpc: failedRpc.method,
                }
              : { result: "accepted" };
      } catch (error) {
        const failedRpc = rpcCalls.slice(before).find((call) => !call.ok);
        actions[name] = {
          result: "refused",
          by:
            !failedRpc &&
            (error instanceof ToolAuthorizationError || error instanceof ToolInputError)
              ? "tool"
              : "rpc",
          error: `${(error as Error).name}: ${(error as Error).message}`,
          ...(failedRpc ? { rpc: failedRpc.method } : {}),
        };
      }
    }
    return {
      contextSenderBit: JSON.stringify(readScheduledSenderBit(admitted) ?? null),
      automationsScope: readScheduledOccurrenceAutomationsScope(admitted)?.scope ?? "none",
      senderIsOwner: "senderIsOwner" in received ? String(received.senderIsOwner) : "absent",
      grantOwner: receivedAuthority ? String(receivedAuthority.grant.owner) : "no authority",
      sandbox: {
        renameOnly: sandbox.renameOnly,
        sessionsAllowed: sandbox.policy?.allow?.includes("sessions") ?? false,
      },
      actions,
    };
  });
}

async function runScheduled(sessionTarget: CronStoredJob["sessionTarget"]) {
  const config = await memberConfig();
  const fixture = createCronFixture(undefined, config);
  await fixture.context.ensureSessionRowProjection?.();
  await saveCronStore(path.join(stateDir, "cron", "jobs.json"), {
    version: 1,
    jobs: [memberJob(sessionTarget)],
  });
  let observed: Observation | undefined;
  runEmbeddedAgentMock.mockImplementation(async (params: RunEmbeddedAgentParams) => {
    observed = await observeRun(params, fixture.context);
    return { payloads: [{ text: "done" }], meta: { agentMeta: {} } };
  });
  const execution = createAuthorityCronService(config, runCronIsolatedAgentTurn, {
    runSessionEvent: (request) =>
      runCronSessionTurn({
        ...request,
        cfg: config,
        agentId: "main",
        sessionKey: resolveCronSessionTargetSessionKey(request.job.sessionTarget) ?? MAIN_KEY,
      }),
  });
  await execution.start();
  try {
    await execution.run("member-job", "force");
    const state = execution.getJob("member-job")?.state;
    expect(state?.lastRunStatus, state?.lastError).toBe("ok");
  } finally {
    execution.stop();
    await execution.waitForIdle();
  }
  return { observed: expectDefined(observed, "run observation"), fixture };
}

// Mirrors the job built for an HTTP hook turn (gateway/server/hooks.ts).
async function runIngress() {
  const storePath = path.join(stateDir, "agents", "main", "sessions", "sessions.json");
  const config = await memberConfig({ session: { store: storePath } });
  resolveCronSessionMock.mockReturnValue(makeCronSession({ storePath }));
  const fixture = createCronFixture(undefined, config);
  await fixture.context.ensureSessionRowProjection?.();
  const now = Date.now();
  const job: CronJob = {
    id: "hook-turn-job",
    agentId: "main",
    name: "Hook turn",
    enabled: true,
    createdAtMs: now,
    updatedAtMs: now,
    schedule: { kind: "at", at: new Date(now).toISOString() },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "Summarize", externalContentSource: "webhook" },
    delivery: { mode: "none" },
    state: { nextRunAtMs: now },
  };
  let observed: Observation | undefined;
  runEmbeddedAgentMock.mockImplementation(async (params: RunEmbeddedAgentParams) => {
    observed = await observeRun(params, fixture.context);
    return { payloads: [{ text: "done" }], meta: { agentMeta: {} } };
  });
  await runCronIsolatedAgentTurn({
    cfg: config,
    deps: {},
    occurrence: await admitEventOccurrence({
      cfg: config,
      job,
      agentId: "main",
      ingressBoundary: "gateway.hooks.agent",
    }),
    job,
    trigger: "event",
    deliveryAttemptFence: null,
    message: "Summarize",
    sessionKey: "hook:in-session-sender-bit",
    agentId: "main",
  });
  return { observed: expectDefined(observed, "run observation") };
}

const REFUSED_BY_TOOL = {
  result: "refused",
  by: "tool",
  error: "ToolAuthorizationError: Only assign_owner is available to non-owner callers",
} as const;

// A scheduled run without a stored operator source carries no operator authority, so the
// sessions tool's non-owner surface is assignment only; no action reaches its Gateway RPC.
const NON_OWNER_SURFACE = {
  senderIsOwner: "false",
  grantOwner: "no authority",
  sandbox: { renameOnly: false, sessionsAllowed: false },
  actions: {
    group_set: REFUSED_BY_TOOL,
    "patch targets": REFUSED_BY_TOOL,
    "patch model": REFUSED_BY_TOOL,
    assign_owner: { result: "accepted" },
    group_delete: REFUSED_BY_TOOL,
    delete: REFUSED_BY_TOOL,
  },
};

it.each([
  // The context leaves in-session runs to the session turn's own command-owner check
  // (execution-context-registry.ts:190), which decides false for a scheduled session event.
  { name: "in-session main", target: "main", contextSenderBit: "null" },
  { name: "in-session session:<key>", target: `session:${SESSION}`, contextSenderBit: "null" },
  // Control: a child run takes false from its context.
  { name: "child control", target: "isolated", contextSenderBit: '{"senderIsOwner":false}' },
] as const)(
  "a non-owner requester's $name run reaches the tool factory as a non-owner",
  async ({ target, contextSenderBit }) => {
    const { observed } = await runScheduled(target);
    expect(observed).toEqual({
      contextSenderBit,
      // A parent-linked requester whose role is not owner gets only its own automation.
      automationsScope: "self",
      ...NON_OWNER_SURFACE,
    });
    expect(
      rpcCalls.filter(
        (call) =>
          call.method.startsWith("sessions.groups.") ||
          call.method === "sessions.patch" ||
          call.method === "sessions.patchMany" ||
          call.method === "sessions.delete",
      ),
    ).toEqual([]);
    const entry = loadSessionEntry({ agentId: "main", sessionKey: OTHER_KEY });
    expect(entry).toMatchObject({
      sessionId: OTHER_ID,
      owner: {
        actor: { type: "human", id: member().id },
        assignedBy: { type: "agent", id: "main" },
      },
    });
    expect(entry?.owner).not.toHaveProperty("sourceProfileId");
  },
);

// Hook turns keep the senderless system surface by design (no sender bit, no operator).
it("an event-triggered hook turn keeps the senderless sessions surface", async () => {
  const { observed } = await runIngress();
  expect(observed).toEqual({
    contextSenderBit: "null",
    automationsScope: "none",
    senderIsOwner: "undefined",
    grantOwner: "no authority",
    sandbox: { renameOnly: false, sessionsAllowed: false },
    actions: {
      group_set: { result: "accepted" },
      "patch targets": { result: "accepted" },
      "patch model": { result: "accepted" },
      assign_owner: { result: "accepted" },
      // This fixture's Gateway context has no session row projection; a live Gateway has one.
      group_delete: {
        result: "refused",
        by: "rpc",
        error: "Error: Session group membership is unavailable during Gateway startup",
        rpc: "sessions.groups.delete",
      },
      delete: { result: "accepted" },
    },
  });
  expect(loadSessionEntry({ agentId: "main", sessionKey: OTHER_KEY })).toBeUndefined();
});
