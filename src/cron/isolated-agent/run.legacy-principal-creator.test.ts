// Records whether a non-owner can create, through the agent automations tool, a job whose
// occurrence resolves to a legacy principal (`unbound-parent` or `operator/unlinked-legacy`,
// `authority.owner=true`), and what that occurrence's tools then do on owner-only surfaces.
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import { createOpenClawCodingToolsInternalAsync } from "../../agents/agent-tools.async.js";
import type { RunEmbeddedAgentParams } from "../../agents/embedded-agent-runner/run/params.js";
import { ToolAuthorizationError, ToolInputError } from "../../agents/tool-input-error.js";
import { ToolSearchRuntime } from "../../agents/tool-search-runtime.js";
import { resolveToolSearchConfig } from "../../agents/tool-search.js";
import { AUTOMATIONS_TOOL_NAME } from "../../agents/tools/automations-tool-name.js";
import {
  createAdmittedGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "../../agents/tools/gateway-caller-context.js";
import {
  loadSessionEntry,
  replaceSessionEntrySync,
} from "../../config/sessions/session-accessor.js";
import { resolveSessionStorePathForScope } from "../../config/sessions/session-store-path.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { captureGatewayAuthPolicy } from "../../gateway/auth-policy.js";
import { decideTurnGrant } from "../../gateway/operator-admission.js";
import { prepareGatewayOperatorRunAuthority } from "../../gateway/operator-run-authority.js";
import { resolveGatewayCronCreatorAuthorityAdmission } from "../../gateway/server-methods/cron-creator-authority-admission.js";
import {
  CREATOR,
  SESSION,
  SESSION_ID,
  createCreatorTransportTools,
  createCronFixture,
  inRun,
  installRequesterCronAuthorityTestHooks,
  stateDir,
} from "../../gateway/server-methods/requester-cron-authority.test-support.js";
import type { GatewayRequestContext } from "../../gateway/server-methods/types.js";
import { createOperatorClient } from "../../gateway/server-plugin-in-process-dispatch.test-support.js";
import { resolveMemoryAudienceFromEntry } from "../../plugins/memory-audience.js";
import {
  bindGatewayContextResolver,
  clearGatewayContextResolver,
  withPluginRuntimeGatewayRequestScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { setUserProfileRole } from "../../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { readScheduledOccurrenceAutomationsScope } from "../execution-context-registry.js";
import type { ScheduledExecutionContextResult } from "../execution-context.js";
import type { CronServiceDeps } from "../service/state.js";
import { runCronSessionTurn } from "../session-run.js";
import { resolveCronSessionTargetSessionKey } from "../session-target.js";
import { loadCronStore, saveCronStore } from "../store.js";
import { createCronScriptRuntime } from "../trigger-script.js";
import type { CronStoredJob } from "../types.js";
import {
  createAuthorityCronService,
  prepareAuthorityConfig,
  resetAuthorityRunHarness,
} from "./run.authority.test-support.js";
import { realCronSession } from "./run.session.test-support.js";
import { loadRunCronIsolatedAgentTurn, runEmbeddedAgentMock } from "./run.test-harness.js";

const sessionRunner = vi.hoisted(() => ({
  runEmbedded: vi.fn<typeof import("../../agents/embedded-agent-runner/run.js").runEmbeddedAgent>(),
}));
// mock-isolation: Only model execution is synthetic; creation, admission and scheduling stay real.
vi.mock("../../agents/embedded-agent-runner/run.js", () => ({
  runEmbeddedAgent: sessionRunner.runEmbedded,
}));

// Attached-node inventory is unrelated to creator capture and occurrence authority.
vi.mock("../../agents/node-exec-availability.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/node-exec-availability.js")>()),
  loadNodeExecAvailability: async () => ({ cacheKey: "no-nodes", isAvailable: () => false }),
}));

// The minted execution context per occurrence, recorded and passed through unchanged.
const minted = vi.hoisted(
  (): Array<{ jobId: string; result: ScheduledExecutionContextResult }> => [],
);
vi.mock("../execution-context.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../execution-context.js")>();
  return {
    ...actual,
    buildScheduledExecutionContext: (
      ...args: Parameters<typeof actual.buildScheduledExecutionContext>
    ) => {
      const result = actual.buildScheduledExecutionContext(...args);
      minted.push({ jobId: args[0].id, result });
      return result;
    },
  };
});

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

const MEMBER_EMAIL = "legacy-member@example.test";
const OWNER_EMAIL = "legacy-owner@example.test";
const ANOTHER_EMAIL = "legacy-another@example.test";
const profileOf = (email: string) => ensureProfileForEmail(email).id;
const member = () => ({ ...CREATOR, id: profileOf(MEMBER_EMAIL) });
installRequesterCronAuthorityTestHooks(member);

const OTHER_KEY = "agent:main:dashboard:another-person";
const OTHER_ID = "another-person-session";
const OTHER_JOB = "another-person-job";
const MAIN_KEY = "agent:main:main";
const NO_ROW = { sessionKey: "agent:main:dashboard:no-row", sessionId: "no-row-session" };
const OWNER_SESSION = { sessionKey: "agent:main:dashboard:owner", sessionId: "owner-session" };
const TOOLS = [AUTOMATIONS_TOOL_NAME, "sessions", "exec"];

beforeEach(() => {
  resetAuthorityRunHarness();
  realSession.install();
  factoryCalls.length = 0;
  rpcCalls.length = 0;
  minted.length = 0;
  sessionRunner.runEmbedded
    .mockReset()
    .mockImplementation((params) => runEmbeddedAgentMock(params));
});
const releases: Array<() => void> = [];
afterEach(() => {
  runEmbeddedAgentMock.mockReset();
  releases.splice(0).forEach((release) => release());
});

type CreatorKind = "member" | "owner";

// Named roles: the member has write and session write, never admin; the owner has admin.
async function prepareConfig() {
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
          admin: { scopes: ["operator.admin"], agents: "*", sessions: { others: "write" } },
        },
      },
    },
    tools: { allow: TOOLS, sessions: { visibility: "all" } },
  });
  setUserProfileRole(profileOf(MEMBER_EMAIL), "member");
  setUserProfileRole(profileOf(OWNER_EMAIL), "admin");
  releases.push((await prepareUserProfileCatalog()).release);
  replaceSessionEntrySync(
    { sessionKey: OTHER_KEY },
    {
      sessionId: OTHER_ID,
      updatedAt: Date.now(),
      lifecycleRevision: "other",
      visibility: "shared",
      createdVia: "operator",
      createdActor: { type: "human", source: "profile", id: profileOf(ANOTHER_EMAIL) },
    },
  );
  return config;
}

// The creator's own conversation, created by that creator (creation stamps are immutable).
function creatorSession(creator: CreatorKind) {
  if (creator === "member") {
    return { sessionKey: SESSION, sessionId: SESSION_ID };
  }
  replaceSessionEntrySync(
    { sessionKey: OWNER_SESSION.sessionKey },
    {
      sessionId: OWNER_SESSION.sessionId,
      updatedAt: Date.now(),
      lifecycleRevision: "original",
      createdActor: { ...CREATOR, id: profileOf(OWNER_EMAIL) },
    },
  );
  return OWNER_SESSION;
}

// Another person's automation, so the run can try to edit or disable it.
function anotherPersonsJob(): CronStoredJob {
  const now = Date.now();
  const another = profileOf(ANOTHER_EMAIL);
  return {
    id: OTHER_JOB,
    agentId: "main",
    name: "Another person's digest",
    enabled: true,
    createdAtMs: now,
    updatedAtMs: now,
    schedule: { kind: "every", everyMs: 86_400_000 },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "Digest", toolsAllow: [] },
    delivery: { mode: "none" },
    state: {},
    owner: { agentId: "main", sessionKey: OTHER_KEY, accountId: "default" },
    scheduledToolPolicy: {
      version: 1,
      mode: "account",
      ownerSessionKey: OTHER_KEY,
      ownerAccountId: "default",
    },
    createdActor: { type: "human", source: "profile", id: another },
    ownerProfileId: another,
  } as CronStoredJob;
}

type Outcome =
  | { result: "accepted"; detail?: string }
  | { result: "refused"; by: string; error: string };

function classify(error: unknown, before: number): Outcome {
  const failedRpc = rpcCalls.slice(before).find((call) => !call.ok);
  if (failedRpc) {
    return { result: "refused", by: `rpc ${failedRpc.method}`, error: String(failedRpc.error) };
  }
  const err = error as Error;
  return {
    result: "refused",
    by:
      error instanceof ToolAuthorizationError || error instanceof ToolInputError
        ? "tool gate/tool"
        : "tool",
    error: `${err.name}: ${err.message}`,
  };
}

async function attempt(
  call: () => Promise<{ details?: unknown } | undefined>,
  summarize?: (details: unknown) => string,
): Promise<Outcome> {
  const before = rpcCalls.length;
  try {
    const result = await call();
    const details = result?.details as
      | { status?: string; error?: string; gated?: boolean; reason?: string }
      | undefined;
    const failedRpc = rpcCalls.slice(before).find((entry) => !entry.ok);
    if (details?.gated || details?.status === "forbidden" || details?.status === "error") {
      return {
        result: "refused",
        by: failedRpc ? `rpc ${failedRpc.method}` : "tool gate/tool",
        error: JSON.stringify(details).slice(0, 400),
      };
    }
    if (failedRpc) {
      return { result: "refused", by: `rpc ${failedRpc.method}`, error: String(failedRpc.error) };
    }
    return { result: "accepted", ...(summarize ? { detail: summarize(details) } : {}) };
  } catch (error) {
    return classify(error, before);
  }
}

type RunRecord = {
  principal: string;
  owner: string;
  basis: string;
  placement: string;
  automationsScope: string;
  memoryScope: string;
  senderIsOwner: string;
  grantOwner: string;
  toolsAllow: string;
  memoryAudience: string;
  surfaces: Record<string, Outcome>;
};

function describeContext(jobId: string) {
  const entry = minted.findLast((candidate) => candidate.jobId === jobId);
  if (!entry) {
    return { principal: "not minted", owner: "-", basis: "-", placement: "-", memory: "-" };
  }
  const { result } = entry;
  if (result.status !== "ready") {
    return {
      principal: `${result.status}: ${"error" in result ? result.error : result.reason}`,
      owner: "-",
      basis: "-",
      placement: "-",
      memory: "-",
    };
  }
  const { principal, authority, placement, resources } = result.facts;
  return {
    principal: principal.kind === "operator" ? `operator/${principal.basis}` : principal.kind,
    owner: String(authority.owner),
    basis: authority.basis,
    placement,
    memory: resources.memory.source,
  };
}

async function recordMemoryAudience(
  params: { sessionKey?: string; sessionId?: string; senderIsOwner?: boolean },
  config: OpenClawConfig,
) {
  const sessionKey = expectDefined(params.sessionKey, "run session key");
  const entry = loadSessionEntry({ agentId: "main", sessionKey });
  if (!entry) {
    return "no run session row";
  }
  const resolution = await resolveMemoryAudienceFromEntry(
    {
      agentId: "main",
      sessionKey,
      sessionId: params.sessionId,
      senderIsOwner: params.senderIsOwner,
      storePath: resolveSessionStorePathForScope({ agentId: "main" }, config),
      resolveAgentStorePath: (agentId) => resolveSessionStorePathForScope({ agentId }, config),
    },
    entry,
  );
  if (resolution.status !== "granted") {
    return `${resolution.status}/${resolution.kind}`;
  }
  try {
    return JSON.stringify(resolution.audience);
  } finally {
    resolution.release();
  }
}

// Builds the run's tools as the embedded attempt does
// (embedded-agent-runner/run/attempt-tool-run-context.ts) and calls one owner-only action per surface.
async function observeRun(
  params: RunEmbeddedAgentParams,
  context: GatewayRequestContext,
  config: OpenClawConfig,
  jobId: string,
): Promise<RunRecord> {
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
        includeShellTools: true,
        includeChannelTools: false,
        includeOpenClawTools: true,
        includePluginTools: false,
      },
    });
    const received = expectDefined(factoryCalls.at(-1), "tool factory call");
    const receivedAuthority = received.pluginExecutionAuthority as typeof authority;
    const surfaces = await probeSurfaces((name, args, signal) => {
      const found = tools.find((entry) => entry.name === name);
      return found
        ? found.execute(`probe-${name}`, args, signal)
        : Promise.reject(new Error(`${name} tool not on the run surface`));
    }, jobId);
    const ctx = describeContext(jobId);
    return {
      principal: ctx.principal,
      owner: ctx.owner,
      basis: ctx.basis,
      placement: ctx.placement,
      memoryScope: ctx.memory,
      automationsScope: readScheduledOccurrenceAutomationsScope(admitted)?.scope ?? "none",
      senderIsOwner: "senderIsOwner" in received ? String(received.senderIsOwner) : "absent",
      grantOwner: receivedAuthority ? String(receivedAuthority.grant.owner) : "no authority",
      toolsAllow: JSON.stringify(params.toolsAllow ?? null),
      memoryAudience: await recordMemoryAudience(params, config),
      surfaces,
    };
  });
}

type ToolCall = (
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<{ details?: unknown } | undefined>;

// One owner-only action per surface, called on the run's own tools.
async function probeSurfaces(call: ToolCall, jobId: string) {
  const surfaces: Record<string, Outcome> = {};
  surfaces["sessions: patch model on another person's session"] = await attempt(() =>
    call("sessions", { action: "patch", sessionKey: OTHER_KEY, model: "openai/gpt-4.1" }),
  );
  surfaces["sessions: delete another person's session"] = await attempt(() =>
    call("sessions", { action: "delete", sessionKey: OTHER_KEY, expectedSessionId: OTHER_ID }),
  );
  surfaces["automations: list"] = await attempt(
    () => call(AUTOMATIONS_TOOL_NAME, { action: "list", includeDisabled: true }),
    (details) => {
      const text = JSON.stringify(details ?? null);
      return `self listed=${text.includes(jobId)}, another person's job listed=${text.includes(OTHER_JOB)}`;
    },
  );
  surfaces["automations: disable another person's job"] = await attempt(() =>
    call(AUTOMATIONS_TOOL_NAME, { action: "update", jobId: OTHER_JOB, job: { enabled: false } }),
  );
  // An approval wait would hold the probe; the abort bounds it and records the refusal.
  surfaces["exec: printf"] = await attempt(
    () =>
      call(
        "exec",
        { command: "printf cron-sentinel", timeoutSeconds: 5 },
        AbortSignal.timeout(15_000),
      ),
    (details) => JSON.stringify(details).slice(0, 200),
  );
  return surfaces;
}

// A script occurrence through the real script runtime (trigger-script.ts); only the code-mode
// engine is synthetic: it calls the run's tools the way a script's `tools.*` calls would.
function scriptRunner(context: GatewayRequestContext, config: OpenClawConfig, jobId: string) {
  let observed: RunRecord | string | undefined;
  const runtime = createCronScriptRuntime({
    resolveGatewayContext: () => context,
    runHeadless: async ({ ctx }) => {
      try {
        const received = expectDefined(factoryCalls.at(-1), "tool factory call");
        const receivedAuthority = received.pluginExecutionAuthority as
          | { grant: { owner: boolean } }
          | undefined;
        const tools = new ToolSearchRuntime(ctx, resolveToolSearchConfig(ctx.runtimeConfig), {
          prepareInput: true,
          validateInput: true,
        });
        const surfaces = await probeSurfaces(
          async (name, args, signal) => ({
            details: await tools.callValue(name, args, signal ? { signal } : undefined),
          }),
          jobId,
        );
        const described = describeContext(jobId);
        observed = {
          principal: described.principal,
          owner: described.owner,
          basis: described.basis,
          placement: described.placement,
          memoryScope: described.memory,
          automationsScope: "n/a (script)",
          senderIsOwner: "senderIsOwner" in received ? String(received.senderIsOwner) : "absent",
          grantOwner: receivedAuthority ? String(receivedAuthority.grant.owner) : "no authority",
          toolsAllow: JSON.stringify(received.runtimeToolAllowlist ?? null),
          memoryAudience: ctx.sessionKey
            ? await recordMemoryAudience(
                { sessionKey: ctx.sessionKey, sessionId: ctx.sessionId },
                config,
              )
            : "no session key",
          surfaces,
        };
      } catch (error) {
        observed = `script observer failed: ${String(error)}`;
      }
      return { status: "completed", value: {}, output: [], toolCallCount: 1 };
    },
  });
  return {
    observed: () => observed,
    runScriptJob: (async (request) => {
      const execution = await runtime.executePayload(request);
      return execution.kind === "error"
        ? { status: "error", error: execution.error }
        : { status: "ok" };
    }) satisfies NonNullable<CronServiceDeps["runScriptJob"]>,
  };
}

type Session = "row" | "no-row" | "no-key";
type Case = {
  name: string;
  sessionTarget: string;
  payload: Record<string, unknown>;
  session?: Session;
  /** false: the turn has no cron creator admission (no creator grant, e.g. no profile requester). */
  grant?: false;
  extra?: Record<string, unknown>;
};

const agentTurn = { kind: "agentTurn", message: "Tidy up", toolsAllow: TOOLS };
const script = { kind: "script", script: "return {}", timeoutSeconds: 30, toolsAllow: TOOLS };
const command = { kind: "command", argv: ["true"], toolsAllow: [] };
const systemEvent = { kind: "systemEvent", text: "Tidy up" };

// Every payload x sessionTarget that captureCronCreatorSession leaves without sourceConversation
// (and, for this agent caller, without operatorSource).
const CASES: Case[] = [
  { name: "systemEvent main", sessionTarget: "main", payload: systemEvent },
  { name: "agentTurn main", sessionTarget: "main", payload: agentTurn },
  { name: "script main", sessionTarget: "main", payload: script },
  {
    name: "script copy isolated (activationPending)",
    sessionTarget: "isolated",
    payload: script,
    extra: { activationPending: true, enabled: false },
  },
  {
    name: "agentTurn isolated, creator row missing",
    sessionTarget: "isolated",
    payload: agentTurn,
    session: "no-row",
  },
  {
    name: "agentTurn current, creator row missing",
    sessionTarget: "current",
    payload: agentTurn,
    session: "no-row",
  },
  {
    name: "script isolated, creator row missing",
    sessionTarget: "isolated",
    payload: script,
    session: "no-row",
  },
  // Control outside the brief's set: the creator row exists, so the job is parent-linked.
  { name: "script isolated, parent-linked (control)", sessionTarget: "isolated", payload: script },
  {
    name: "command isolated, creator row missing",
    sessionTarget: "isolated",
    payload: command,
    session: "no-row",
  },
  {
    name: "systemEvent main, no session key",
    sessionTarget: "main",
    payload: systemEvent,
    session: "no-key",
  },
  {
    name: "agentTurn isolated, no session key",
    sessionTarget: "isolated",
    payload: agentTurn,
    session: "no-key",
  },
  {
    name: "systemEvent main, no creator grant",
    sessionTarget: "main",
    payload: systemEvent,
    grant: false,
  },
  {
    name: "agentTurn main, no creator grant",
    sessionTarget: "main",
    payload: agentTurn,
    grant: false,
  },
  {
    name: "agentTurn isolated, creator row missing, no creator grant",
    sessionTarget: "isolated",
    payload: agentTurn,
    session: "no-row",
    grant: false,
  },
];

type Row = {
  creator: CreatorKind;
  case: string;
  created: string;
  stored?: Record<string, unknown>;
  run?: RunRecord | string;
  /** Session RPCs the run dispatched, and whether another person's session survived it. */
  sessionRpcs?: string[];
  otherSession?: "kept" | "deleted";
};

async function createJob(
  creator: CreatorKind,
  testCase: Case,
  config: OpenClawConfig,
  fixture: ReturnType<typeof createCronFixture>,
): Promise<{ created: string; jobId?: string }> {
  const profileId = profileOf(creator === "member" ? MEMBER_EMAIL : OWNER_EMAIL);
  const client = createOperatorClient({
    profileId,
    scopes:
      creator === "member" ? ["operator.write", "operator.sessions.write"] : ["operator.admin"],
  });
  client.internal = { authenticatedOperator: true };
  client.authPolicy = captureGatewayAuthPolicy(config, { role: "operator", authMethod: "token" });
  const source = expectDefined(
    await prepareGatewayOperatorRunAuthority({
      client,
      context: fixture.context,
      sourceAuthority: null,
    }),
    "signed-in operator",
  );
  const sessionMode = testCase.session ?? "row";
  const session =
    sessionMode === "row"
      ? creatorSession(creator)
      : sessionMode === "no-row"
        ? NO_ROW
        : { sessionKey: "", sessionId: "" };
  const runId = `legacy-creator-${creator}-${testCase.name.replace(/\W+/g, "-")}`;
  const admitted =
    testCase.grant === false
      ? undefined
      : resolveGatewayCronCreatorAuthorityAdmission({
          runId,
          resolvedSessionKey: session.sessionKey || undefined,
          sessionId: session.sessionId || undefined,
          client,
          grant: decideTurnGrant(client.connect.scopes ?? []),
          operatorAuthority: source.authority,
          request: { message: "Schedule this", idempotencyKey: runId },
          isOneShotModelRun: false,
        });
  const before = new Set((await fixture.read()).map((job) => job.id));
  let outcome: Outcome;
  try {
    outcome = await withPluginRuntimeGatewayRequestScope(
      { client, context: fixture.context, isWebchatConnect: () => false },
      () =>
        inRun(
          runId,
          admitted,
          async (_identity, run, capability) => {
            bindGatewayContextResolver(run, () => fixture.context);
            try {
              const tools = await createCreatorTransportTools({
                transport: "embedded",
                config,
                admitted: run,
                creator: capability,
                senderIsOwner: creator === "owner",
                session,
              });
              return await attempt(
                () =>
                  tools.invoke(AUTOMATIONS_TOOL_NAME, {
                    action: "add",
                    job: {
                      name: `${creator} ${testCase.name}`,
                      enabled: false,
                      wakeMode: "now",
                      schedule: { kind: "every", everyMs: 3_600_000 },
                      sessionTarget: testCase.sessionTarget,
                      payload: testCase.payload,
                      delivery: { mode: "none" },
                      ...testCase.extra,
                    },
                  }) as Promise<{ details?: unknown }>,
              );
            } finally {
              clearGatewayContextResolver(run);
            }
          },
          source.authority,
          { sessionKey: session.sessionKey, operatorProfileId: profileId },
          session,
        ),
    );
  } catch (error) {
    outcome = { result: "refused", by: "harness/admission", error: String(error) };
  } finally {
    source.release();
  }
  const added = (await fixture.read()).find((job) => !before.has(job.id));
  if (!added) {
    return {
      created:
        outcome.result === "refused"
          ? `refused by ${outcome.by}: ${outcome.error}`
          : "accepted but no job stored",
    };
  }
  return { created: "created", jobId: added.id };
}

async function runOccurrence(
  jobId: string,
  config: OpenClawConfig,
  fixture: ReturnType<typeof createCronFixture>,
): Promise<RunRecord | string> {
  let observed: RunRecord | undefined;
  let observeError: unknown;
  runEmbeddedAgentMock.mockImplementation(async (params: RunEmbeddedAgentParams) => {
    try {
      observed = await observeRun(params, fixture.context, config, jobId);
    } catch (error) {
      observeError = error;
    }
    return { payloads: [{ text: "done" }], meta: { agentMeta: {} } };
  });
  const scriptRun = scriptRunner(fixture.context, config, jobId);
  const execution = createAuthorityCronService(config, runCronIsolatedAgentTurn, {
    runSessionEvent: (request) =>
      runCronSessionTurn({
        ...request,
        cfg: config,
        agentId: "main",
        sessionKey: resolveCronSessionTargetSessionKey(request.job.sessionTarget) ?? MAIN_KEY,
      }),
    runScriptJob: scriptRun.runScriptJob,
  });
  await execution.start();
  let status = "";
  try {
    await execution.run(jobId, "force");
    const state = execution.getJob(jobId)?.state;
    status = `${state?.lastRunStatus ?? "no status"}${state?.lastError ? `: ${state.lastError}` : ""}`;
  } finally {
    execution.stop();
    await execution.waitForIdle();
  }
  if (observeError) {
    return `observer failed: ${String(observeError)} (run ${status})`;
  }
  const scriptObserved = scriptRun.observed();
  if (observed ?? scriptObserved) {
    return (
      observed ??
      (typeof scriptObserved === "string" ? `${scriptObserved} (run ${status})` : scriptObserved!)
    );
  }
  const ctx = describeContext(jobId);
  return `no model turn (run ${status}); principal=${ctx.principal} owner=${ctx.owner} basis=${ctx.basis} placement=${ctx.placement}`;
}

async function recordRow(creator: CreatorKind, testCase: Case): Promise<Row> {
  const config = await prepareConfig();
  await saveCronStore(path.join(stateDir, "cron", "jobs.json"), {
    version: 1,
    jobs: [anotherPersonsJob()],
  });
  const fixture = createCronFixture(undefined, config);
  await fixture.context.ensureSessionRowProjection?.();
  const { created, jobId } = await createJob(creator, testCase, config, fixture);
  if (!jobId) {
    return { creator, case: testCase.name, created };
  }
  const stored = expectDefined(
    (await loadCronStore(path.join(stateDir, "cron", "jobs.json"))).jobs.find(
      (job) => job.id === jobId,
    ),
    "stored job",
  );
  rpcCalls.length = 0;
  const run = await runOccurrence(jobId, config, fixture);
  return {
    creator,
    case: testCase.name,
    created,
    stored: {
      sessionTarget: stored.sessionTarget,
      sourceConversation: stored.sourceConversation ? "set" : "unset",
      operatorSource: stored.operatorSource ? "set" : "unset",
      owner: stored.owner,
      ownerProfileId:
        stored.ownerProfileId === profileOf(MEMBER_EMAIL)
          ? "member"
          : stored.ownerProfileId === profileOf(OWNER_EMAIL)
            ? "owner"
            : (stored.ownerProfileId ?? "unset"),
      createdActor: stored.createdActor
        ? JSON.stringify(stored.createdActor)
            .replaceAll(profileOf(MEMBER_EMAIL), "<member>")
            .replaceAll(profileOf(OWNER_EMAIL), "<owner>")
        : "unset",
      scheduledToolPolicy: stored.scheduledToolPolicy?.mode ?? "unset",
      toolsAllow: "toolsAllow" in stored.payload ? stored.payload.toolsAllow : undefined,
    },
    run,
    sessionRpcs: rpcCalls
      .filter((call) => call.method.startsWith("sessions."))
      .map((call) => `${call.method}:${call.ok ? "ok" : "failed"}`),
    otherSession: loadSessionEntry({ agentId: "main", sessionKey: OTHER_KEY }) ? "kept" : "deleted",
  };
}

// [principal, owner/basis, sender bit at the factory, another person's session after the run].
// The script rows delete it whatever the context decides: non-activation scripts pass no
// sender bit to their tools (trigger-script.ts toolAuthority is set only for activation).
const EXPECTED: Record<string, readonly [string, string, string, string] | "refused"> = {
  "member: systemEvent main": ["unbound-parent", "true/legacy", "false", "kept"],
  "member: agentTurn main": ["unbound-parent", "true/legacy", "false", "kept"],
  "member: script main": ["unbound-parent", "true/legacy", "absent", "deleted"],
  "member: script copy isolated (activationPending)": "refused",
  "member: agentTurn isolated, creator row missing": [
    "unbound-parent",
    "false/none",
    "false",
    "kept",
  ],
  "member: agentTurn current, creator row missing": [
    "unbound-parent",
    "false/none",
    "false",
    "kept",
  ],
  "member: script isolated, creator row missing": [
    "unbound-parent",
    "false/none",
    "absent",
    "deleted",
  ],
  "member: script isolated, parent-linked (control)": ["parent", "false/none", "absent", "deleted"],
  "member: command isolated, creator row missing": "refused",
  "member: systemEvent main, no session key": "refused",
  "member: agentTurn isolated, no session key": "refused",
  "member: systemEvent main, no creator grant": "refused",
  "member: agentTurn main, no creator grant": "refused",
  "member: agentTurn isolated, creator row missing, no creator grant": "refused",
  "owner: systemEvent main": ["unbound-parent", "true/legacy", "false", "kept"],
  "owner: agentTurn main": ["unbound-parent", "true/legacy", "false", "kept"],
  "owner: script main": ["unbound-parent", "true/legacy", "absent", "deleted"],
  "owner: script copy isolated (activationPending)": "refused",
  "owner: agentTurn isolated, creator row missing": [
    "unbound-parent",
    "true/profile-role",
    "undefined",
    "deleted",
  ],
  "owner: agentTurn current, creator row missing": [
    "unbound-parent",
    "true/profile-role",
    "undefined",
    "deleted",
  ],
  "owner: script isolated, creator row missing": [
    "unbound-parent",
    "true/profile-role",
    "absent",
    "deleted",
  ],
  "owner: script isolated, parent-linked (control)": [
    "parent",
    "true/profile-role",
    "absent",
    "deleted",
  ],
  "owner: command isolated, creator row missing": "refused",
  "owner: systemEvent main, no session key": "refused",
  "owner: agentTurn isolated, no session key": "refused",
  "owner: systemEvent main, no creator grant": ["unbound-parent", "true/legacy", "false", "kept"],
  "owner: agentTurn main, no creator grant": ["unbound-parent", "true/legacy", "false", "kept"],
  "owner: agentTurn isolated, creator row missing, no creator grant": [
    "unbound-parent",
    "true/legacy",
    "undefined",
    "deleted",
  ],
};

it.each(
  (["member", "owner"] as const).flatMap((creator) =>
    CASES.map((testCase) => ({ creator, testCase, label: `${creator}: ${testCase.name}` })),
  ),
)("records $label", async ({ creator, testCase, label }) => {
  const row = await recordRow(creator, testCase);
  // The full row (every surface and its refusal layer) feeds the STATUS table.
  console.log(`LEGACY_ROW ${JSON.stringify(row)}`);
  const { run } = row;
  expect(
    row.created !== "created"
      ? "refused"
      : typeof run === "object"
        ? [run.principal, `${run.owner}/${run.basis}`, run.senderIsOwner, row.otherSession]
        : run,
  ).toEqual(EXPECTED[label]);
});
