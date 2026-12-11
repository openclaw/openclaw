// A scheduled run with no operator source makes its Gateway calls as the system actor. Its
// creator's live role (scopes and `sessions.others`) must still cap those calls, as it caps the
// creator's own turns, while the actor stays system. Jobs run through the real cron service,
// occurrence admission, tool factory, in-process Gateway dispatch and session handlers.
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { createOpenClawCodingToolsInternalAsync } from "../../agents/agent-tools.async.js";
import type { RunEmbeddedAgentParams } from "../../agents/embedded-agent-runner/run/params.js";
import { AUTOMATIONS_TOOL_NAME } from "../../agents/tools/automations-tool-name.js";
import {
  createAdmittedGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "../../agents/tools/gateway-caller-context.js";
import {
  loadSessionEntry,
  replaceSessionEntrySync,
} from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { captureGatewayAuthPolicy } from "../../gateway/auth-policy.js";
import { resolveCurrentProjectGrant } from "../../gateway/operator-role-policy.js";
import { prepareGatewayOperatorRunAuthority } from "../../gateway/operator-run-authority.js";
import {
  CREATOR,
  SESSION,
  createCronFixture,
  inRun,
  installRequesterCronAuthorityTestHooks,
  stateDir,
} from "../../gateway/server-methods/requester-cron-authority.test-support.js";
import type { GatewayClient, GatewayRequestContext } from "../../gateway/server-methods/types.js";
import { createOperatorClient } from "../../gateway/server-plugin-in-process-dispatch.test-support.js";
import { bindSessionRowProjection } from "../../gateway/session-row-projection-access.js";
import { createSessionRowProjection } from "../../gateway/session-row-projection.js";
import {
  bindGatewayContextResolver,
  withPluginRuntimeGatewayRequestScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import { changeCanonicalUserChannelIdentity } from "../../state/user-channel-identity-operations.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { setUserProfileRole } from "../../state/user-profile-writes.worker.js";
import { ensureGatewayOwnerProfile, ensureProfileForEmail } from "../../state/user-profiles.js";
import { errorBackoffMs } from "../service/jobs-scheduling.js";
import { runCronSessionTurn } from "../session-run.js";
import { saveCronStore } from "../store.js";
import { readCronRunHistoryCandidates, readCronRunHistoryRecords } from "../store/read-only.js";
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
// mock-isolation: Only model execution is synthetic; admission, scheduling and dispatch stay real.
vi.mock("../../agents/embedded-agent-runner/run.js", () => ({
  runEmbeddedAgent: sessionRunner.runEmbedded,
}));

// Each in-process Gateway RPC, with the client its dispatch resolves, passed through unchanged.
const rpcCalls = vi.hoisted(
  (): Array<{ method: string; ok: boolean; error?: string; client?: unknown }> => [],
);
vi.mock("../../gateway/server-plugin-in-process-dispatch.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../gateway/server-plugin-in-process-dispatch.js")>();
  // vi.mock factories are hoisted above static imports.
  const authority = await import("../../gateway/server-plugin-in-process-authority.js");
  return {
    ...actual,
    dispatchGatewayMethodInProcess: async (
      ...args: Parameters<typeof actual.dispatchGatewayMethodInProcess>
    ) => {
      const [method, params, options] = args;
      const client = authority.resolveInProcessGatewayDispatch(method, params, options).client;
      try {
        const result = await actual.dispatchGatewayMethodInProcess(...args);
        rpcCalls.push({ method, ok: true, client });
        return result;
      } catch (error) {
        rpcCalls.push({ method, ok: false, error: String(error), client });
        throw error;
      }
    },
  };
});

// The next profile identity read for this id fails as a transient access check would.
const failIdentity = vi.hoisted(() => ({ profileId: undefined as string | undefined }));
// mock-isolation: one injected transient failure; every other identity read stays real.
vi.mock("../../state/user-profile-list.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/user-profile-list.js")>();
  const { GatewayOperatorAccessUnavailableError } =
    await import("../../infra/operator-authority-error.js");
  return {
    ...actual,
    prepareUserProfileIdentity: async (
      ...args: Parameters<typeof actual.prepareUserProfileIdentity>
    ) => {
      if (args[0] === failIdentity.profileId) {
        failIdentity.profileId = undefined;
        throw new GatewayOperatorAccessUnavailableError();
      }
      return await actual.prepareUserProfileIdentity(...args);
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

const MEMBER_EMAIL = "ceiling-member@example.test";
const ADMIN_EMAIL = "ceiling-admin@example.test";
const profileOf = (email: string) => ensureProfileForEmail(email).id;
const member = () => ({ ...CREATOR, id: profileOf(MEMBER_EMAIL) });
installRequesterCronAuthorityTestHooks(member);

const OTHER_KEY = "agent:main:dashboard:another-person";
const OTHER_ID = "another-person-session";
const MAIN_KEY = "agent:main:main";
const NO_ROW_KEY = "agent:main:dashboard:no-row";
const JOB_ID = "member-job";
const PREVIOUS_RUN_KEY = `agent:main:cron:${JOB_ID}:run:previous`;
const OTHER_JOB_ID = "another-person-job";

const releases: Array<() => void> = [];
beforeEach(() => {
  resetAuthorityRunHarness();
  realSession.install();
  rpcCalls.length = 0;
  failIdentity.profileId = undefined;
  sessionRunner.runEmbedded
    .mockReset()
    .mockImplementation((params) => runEmbeddedAgentMock(params));
});
afterEach(() => {
  runEmbeddedAgentMock.mockReset();
  releases.splice(0).forEach((release) => release());
});

// The member may not see other people's sessions and has no admin; admin has every scope.
async function prepareConfig(namedRoles = true) {
  const config = await prepareAuthorityConfig({
    channels: { discord: { accounts: { [CHANNEL_ACCOUNT]: { enabled: true } } } },
    ...(namedRoles
      ? {
          gateway: {
            roles: {
              default: "member",
              definitions: {
                member: {
                  sessions: { others: "none" },
                  agents: "*",
                  projects: ["member-project"],
                  scopes: [
                    "operator.read",
                    "operator.write",
                    "operator.sessions.write",
                    "operator.approvals",
                    "operator.questions",
                    "operator.talk",
                  ],
                },
                admin: { sessions: { others: "write" }, agents: "*", scopes: ["operator.admin"] },
                // Roles a member can be changed to after scheduling a job.
                "other-agent": {
                  sessions: { others: "none" },
                  agents: ["other"],
                  scopes: ["operator.read"],
                },
                "no-scopes": { sessions: { others: "none" }, agents: "*", scopes: [] },
              },
            },
          },
        }
      : {}),
    tools: { sessions: { visibility: "all" } },
  });
  if (namedRoles) {
    setUserProfileRole(profileOf(MEMBER_EMAIL), "member");
    setUserProfileRole(profileOf(ADMIN_EMAIL), "admin");
  }
  // The configured owner's profile row, as a Gateway with a signed-in owner has it.
  ensureGatewayOwnerProfile(null);
  releases.push((await prepareUserProfileCatalog()).release);
  for (const [sessionKey, sessionId, createdActor] of [
    [OTHER_KEY, OTHER_ID, { ...CREATOR, id: profileOf("another@example.test") }],
    // A cron run session written by an earlier run of the same job.
    [PREVIOUS_RUN_KEY, "previous-run-session", { type: "system" }],
  ] as const) {
    replaceSessionEntrySync(
      { sessionKey },
      {
        sessionId,
        updatedAt: Date.now(),
        lifecycleRevision: "original",
        visibility: "shared",
        createdVia: "operator",
        createdActor,
      },
    );
  }
  return config;
}

type Creator =
  | "member"
  | "admin"
  | "owner"
  | "removed"
  | "none"
  | "channel"
  | "linked-channel"
  | "legacy-channel";
const CHANNEL_ACCOUNT = "team";
const CHANNEL_SENDER = "100000000000000001";
const CHANNEL_IDENTITY = {
  channelId: "discord",
  accountId: CHANNEL_ACCOUNT,
  senderId: CHANNEL_SENDER,
} as const;
function job(sessionTarget: "main" | "isolated", creator: Creator): CronStoredJob {
  const now = Date.now();
  const id =
    creator === "member"
      ? member().id
      : creator === "admin" || creator === "linked-channel"
        ? profileOf(ADMIN_EMAIL)
        : creator === "owner"
          ? GATEWAY_OWNER_PROFILE_ID
          : "removed-person";
  const channelCreator = creator === "linked-channel" || creator === "legacy-channel";
  const ownerSessionKey = sessionTarget === "main" ? SESSION : NO_ROW_KEY;
  return {
    id: JOB_ID,
    agentId: "main",
    name: "Session tidy",
    enabled: true,
    createdAtMs: now,
    updatedAtMs: now,
    schedule: { kind: "every", everyMs: 3_600_000 },
    sessionTarget,
    wakeMode: "now",
    payload: {
      kind: "agentTurn",
      message: "Tidy my sessions",
      ...(channelCreator ? { toolsAllow: [] } : {}),
    },
    ...(channelCreator
      ? { owner: { sessionKey: ownerSessionKey, accountId: CHANNEL_ACCOUNT } }
      : {}),
    delivery: { mode: "none" },
    state: {},
    // No operator source and no source conversation: a key-only link, as agent-created
    // `main` jobs and detached jobs whose creating turn has no row are stored.
    scheduledToolPolicy: {
      mode: "account",
      ...(channelCreator ? { version: 1 } : {}),
      ownerSessionKey,
      ownerAccountId: channelCreator ? CHANNEL_ACCOUNT : "default",
    },
    ...(creator === "none" || creator === "channel"
      ? {}
      : channelCreator
        ? {
            createdActor: {
              type: "human",
              source: "channel",
              id: CHANNEL_SENDER,
              ...(creator === "linked-channel"
                ? { delegatedBy: { type: "human", source: "profile", id } }
                : {}),
            },
          }
        : { createdActor: { ...CREATOR, id }, ownerProfileId: id }),
    // A Discord sender without a linked profile, or an attributed linked sender.
    ...(creator === "channel" || channelCreator
      ? {
          toolsAllowProvenance: {
            version: 1,
            source: "authenticated-requester",
            ...(channelCreator ? { callerOrigin: { kind: "external", channel: "discord" } } : {}),
            channelRequester: {
              version: 1,
              channel: "discord",
              accountId: channelCreator ? CHANNEL_ACCOUNT : "default",
              senderId: channelCreator ? CHANNEL_SENDER : "100000000000000002",
            },
          },
        }
      : {}),
  } as CronStoredJob;
}

// Another person's disabled job on their own session; a run its role hides must not read it.
function otherJob(): CronStoredJob {
  const now = Date.now();
  return {
    id: OTHER_JOB_ID,
    agentId: "main",
    name: "Another person's digest",
    enabled: false,
    createdAtMs: now,
    updatedAtMs: now,
    schedule: { kind: "every", everyMs: 3_600_000 },
    sessionTarget: `session:${OTHER_KEY}`,
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "Digest" },
    delivery: { mode: "none" },
    state: {},
    createdActor: { ...CREATOR, id: profileOf("another@example.test") },
  } as CronStoredJob;
}

type Outcome = string;
function outcome(details: unknown, error?: string): Outcome {
  if (error) {
    return `refused: ${error}`;
  }
  const result = details as { status?: string; error?: string; messages?: unknown[] } | undefined;
  return result?.status && result.status !== "ok"
    ? `refused: ${result.status}`
    : `ok${result?.messages ? ` (${result.messages.length} messages)` : ""}`;
}

type Observation = Record<string, Outcome>;

async function observeRun(
  params: RunEmbeddedAgentParams,
  context: GatewayRequestContext,
  config: OpenClawConfig,
): Promise<Observation> {
  params.onExecutionPhase?.({ phase: "model_call_started" });
  await params.onExecutionStarted?.();
  await params.onAgentEvent?.({ stream: "lifecycle", data: { phase: "start" } });
  const admitted = await expectDefined(params.preparedRunAdmission, "run admission").admit(
    "gateway",
    params.runId,
  );
  bindGatewayContextResolver(admitted, () => context);
  const caller = createAdmittedGatewayToolCallerIdentity({
    admittedRunContext: admitted,
    agentId: "main",
    sessionKey: params.sessionKey,
  });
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
      toolConstructionPlan: {
        includeBaseCodingTools: false,
        includeShellTools: false,
        includeChannelTools: false,
        includeOpenClawTools: true,
        includePluginTools: false,
      },
    });
    const call = async (name: string, args: Record<string, unknown>) => {
      const tool = expectDefined(
        tools.find((entry) => entry.name === name),
        `${name} tool`,
      );
      try {
        return { details: (await tool.execute(`ceiling-${name}`, args)).details };
      } catch (error) {
        return { details: undefined, error: (error as Error).message };
      }
    };
    const history = async (sessionKey: string) => {
      const { details, error } = await call("sessions_history", { sessionKey });
      return outcome(details, error);
    };
    const list = await call("sessions_list", {});
    const listed = JSON.stringify(list.details ?? null);
    const send = await call("sessions_send", {
      sessionKey: SESSION,
      message: "result",
      timeoutSeconds: 0,
    });
    const sendRpc = rpcCalls.findLast((entry) => entry.method === "agent");
    const get = await call(AUTOMATIONS_TOOL_NAME, { action: "get", jobId: JOB_ID });
    const getOther = await call(AUTOMATIONS_TOOL_NAME, { action: "get", jobId: OTHER_JOB_ID });
    const automations = await call(AUTOMATIONS_TOOL_NAME, { action: "list" });
    const client = rpcCalls.findLast((entry) => entry.method === "sessions.list")?.client as
      | GatewayClient
      | undefined;
    return {
      "history: another person's session": await history(OTHER_KEY),
      "list: another person's session": listed.includes(OTHER_KEY) ? "listed" : "hidden",
      "history: own creator session": await history(SESSION),
      "list: call": outcome(list.details, list.error),
      "list: own creator session": listed.includes(SESSION) ? "listed" : "hidden",
      "list: creator-read note": listed.includes("Draft session") ? "shown" : "none",
      "send: own creator session": sendRpc
        ? `reached agent RPC${sendRpc.ok ? "" : `: ${sendRpc.error}`}`
        : outcome(send.details, send.error),
      "automations: get own job": outcome(get.details, get.error),
      "automations: get another person's job": outcome(getOther.details, getOther.error),
      "automations: list": JSON.stringify(automations.details ?? null).includes(JOB_ID)
        ? "own job listed"
        : outcome(automations.details, automations.error),
      "history: current": await history("current"),
      "history: a run session the requester did not create": await history(PREVIOUS_RUN_KEY),
      "current session creator": String(
        loadSessionEntry({
          agentId: "main",
          sessionKey: expectDefined(params.sessionKey, "run session key"),
        })?.createdActor?.type,
      ),
      "prepared sandbox": String(
        loadSessionEntry({
          agentId: "main",
          sessionKey: expectDefined(params.sessionKey, "run session key"),
        })?.sandbox ?? "none",
      ),
      "run client": JSON.stringify({
        actor: client?.internal?.operatorRoleActor?.kind ?? null,
        profile: client?.authenticatedUserProfile?.profileId ?? null,
        runAuthority: Boolean(client?.internal?.operatorRunAuthority),
        projectGrant: resolveCurrentProjectGrant(config, { client }) ?? null,
      }),
    };
  });
}

async function prepareJob(
  sessionTarget: "main" | "isolated",
  creator: Creator,
  roles = true,
  payload?: CronStoredJob["payload"],
) {
  const config = await prepareConfig(roles);
  if (creator === "linked-channel") {
    const adminRole = expectDefined(config.gateway?.roles?.definitions.admin, "admin role");
    adminRole.sandbox = "required";
    expect(
      await changeCanonicalUserChannelIdentity(
        "link",
        profileOf(ADMIN_EMAIL),
        CHANNEL_IDENTITY,
        {},
      ),
    ).toMatchObject({ kind: "linked" });
  }
  const fixture = createCronFixture(undefined, config);
  await fixture.context.ensureSessionRowProjection?.();
  const projection = await createSessionRowProjection({ cfg: config });
  await projection.ensureMaterialized();
  bindSessionRowProjection(fixture.context, () => projection);
  await saveCronStore(path.join(stateDir, "cron", "jobs.json"), {
    version: 1,
    jobs: [{ ...job(sessionTarget, creator), ...(payload ? { payload } : {}) }, otherJob()],
  });
  const scripts = createCronScriptRuntime({ resolveGatewayContext: () => fixture.context });
  const execution = createAuthorityCronService(config, runCronIsolatedAgentTurn, {
    runSessionEvent: (request) =>
      runCronSessionTurn({ ...request, cfg: config, agentId: "main", sessionKey: MAIN_KEY }),
    runScriptJob: async (request) => {
      const result = await scripts.executePayload(request);
      return result.kind === "error" ? { status: "error", error: result.error } : { status: "ok" };
    },
  });
  await execution.start();
  releases.push(() => execution.stop());
  // One forced occurrence through the real cron service.
  return async () => {
    let observed: Observation | undefined;
    runEmbeddedAgentMock.mockImplementation(async (params: RunEmbeddedAgentParams) => {
      observed = await observeRun(params, fixture.context, config);
      return { payloads: [{ text: "done" }], meta: { agentMeta: {} } };
    });
    await execution.run(JOB_ID, "force");
    await execution.waitForIdle();
    const stored = execution.getJob(JOB_ID);
    const storeKey = await execution.prepareStoreKey();
    const runs = await readCronRunHistoryCandidates(storeKey, JOB_ID);
    return {
      status: stored?.state.lastRunStatus,
      lastError: stored?.state.lastError,
      history: JSON.stringify(
        await readCronRunHistoryRecords(
          storeKey,
          runs.records.map((record) => record.id),
        ),
      ),
      enabled: stored?.enabled,
      consecutiveErrors: stored?.state.consecutiveErrors,
      otherSession: loadSessionEntry({ agentId: "main", sessionKey: OTHER_KEY })
        ? "kept"
        : "deleted",
      observed,
    };
  };
}

const NO_PERSON = JSON.stringify({
  actor: "system",
  profile: null,
  runAuthority: false,
  projectGrant: null,
});
const MEMBER_ROW = {
  "history: another person's session": expect.stringMatching(/^refused/),
  "list: another person's session": "hidden",
  "history: own creator session": expect.stringMatching(/^ok/),
  "send: own creator session": expect.stringMatching(/^reached agent RPC/),
  "automations: get own job": "ok",
  "automations: get another person's job": expect.stringMatching(/^refused/),
  "automations: list": "own job listed",
  // The run's own session row is stamped with the job's requester (run-session-state.ts).
  "history: current": expect.stringMatching(/^ok/),
  "current session creator": "human",
  "history: a run session the requester did not create": expect.stringMatching(/^refused/),
  "run client": NO_PERSON,
};
// Every row the member's role hides is visible to these runs, before and after the fix.
const UNCAPPED_ROW = {
  "history: another person's session": expect.stringMatching(/^ok/),
  "list: another person's session": "listed",
  "history: a run session the requester did not create": expect.stringMatching(/^ok/),
  "run client": expect.stringContaining('"actor":"system","profile":null,"runAuthority":false'),
};
// operator-refusal.ts "automation-owner-removed", from the preflight before occurrence admission.
const OWNER_REMOVED =
  "I did not run this automation. The automation's human owner no longer exists. Ask an administrator to select a new owner on the Automations page before running it again.";
// run-admission.ts wraps a refusal from occurrence admission; the cause carries the next step.
const admissionFailure = (cause: string) =>
  `Error: This automation's access could not be admitted (${cause}), so the run did not start.`;

// The own creator session's list row is recorded, not asserted: see STATUS (creator-read guard).
it.each(["main", "isolated"] as const)(
  "a member's %s run takes the member's role and stays a system caller",
  async (target) => {
    const row = await (await prepareJob(target, "member"))();
    console.log(`ROLE_CEILING_ROW member ${target} ${JSON.stringify(row)}`);
    expect(row).toMatchObject({ status: "ok", enabled: true });
    expect(row.observed).toMatchObject({ ...MEMBER_ROW, "list: call": "ok" });
  },
);

it.each([
  { name: "configured owner", creator: "owner", roles: true },
  { name: "admin profile", creator: "admin", roles: true },
  { name: "member without named roles", creator: "member", roles: false },
  { name: "no creator identity", creator: "none", roles: true },
  // Admission gives this requester no grant, as before: the run keeps its system calls.
  { name: "channel requester refused by admission", creator: "channel", roles: true },
] as const)("a $name job keeps its uncapped system calls", async ({ creator, roles }) => {
  const row = await (await prepareJob("isolated", creator, roles))();
  console.log(`ROLE_CEILING_ROW ${creator} roles=${roles} ${JSON.stringify(row)}`);
  expect(row).toMatchObject({ status: "ok", enabled: true });
  expect(row.observed).toMatchObject(UNCAPPED_ROW);
});

it("a demoted creator's next occurrence takes the new role", async () => {
  const run = await prepareJob("main", "admin");
  const before = await run();
  setUserProfileRole(profileOf(ADMIN_EMAIL), "member");
  const after = await run();
  console.log(`ROLE_CEILING_ROW demoted ${JSON.stringify({ before, after })}`);
  expect(before.observed).toMatchObject(UNCAPPED_ROW);
  expect(after).toMatchObject({ status: "ok", enabled: true });
  expect(after.observed).toMatchObject({
    "history: another person's session": expect.stringMatching(/^refused/),
    "list: another person's session": "hidden",
  });
});

it("a removed creator's occurrence keeps the preflight refusal and the job stays enabled", async () => {
  const row = await (await prepareJob("main", "removed"))();
  console.log(`ROLE_CEILING_ROW removed ${JSON.stringify(row)}`);
  expect(row).toMatchObject({ status: "error", enabled: true, observed: undefined });
  expect(row.lastError).toBe(OWNER_REMOVED);
  expect(row.history).toContain(OWNER_REMOVED);
});

it("runs an attributed ownerless channel automation through preparation, then fails closed after unlinking or reassignment", async () => {
  const run = await prepareJob("isolated", "linked-channel");
  const first = await run();
  console.log(`ROLE_CEILING_ROW linked-channel first ${JSON.stringify(first)}`);
  expect(first).toMatchObject({
    status: "ok",
    enabled: true,
    observed: { "prepared sandbox": "required" },
  });

  expect(
    await changeCanonicalUserChannelIdentity(
      "unlink",
      profileOf(ADMIN_EMAIL),
      CHANNEL_IDENTITY,
      {},
    ),
  ).toMatchObject({ kind: "unlinked" });
  const unlinked = await run();
  expect(unlinked).toMatchObject({ status: "error", enabled: true, observed: undefined });
  expect(unlinked.lastError).toContain("The access of the person who started it has ended");
  expect(unlinked.history).toContain("The access of the person who started it has ended");

  expect(
    await changeCanonicalUserChannelIdentity("link", profileOf(MEMBER_EMAIL), CHANNEL_IDENTITY, {}),
  ).toMatchObject({ kind: "linked" });
  const reassigned = await run();
  expect(reassigned).toMatchObject({ status: "error", enabled: true, observed: undefined });
  expect(reassigned.lastError).toContain("The access of the person who started it has ended");
  expect(reassigned.history).toContain("The access of the person who started it has ended");
});

it("refuses an unattributed channel automation when roles are enabled and runs it when roles are disabled", async () => {
  const refusedRun = await prepareJob("isolated", "legacy-channel", true);
  const refused = await refusedRun();
  expect(refused).toMatchObject({ status: "error", enabled: true, observed: undefined });
  expect(refused.lastError).toContain("does not record a verified channel creator profile");
  expect(refused.lastError).toContain(
    "select an owner on the Automations page, or recreate the automation from a linked chat",
  );
  expect(refused.history).toContain(
    "select an owner on the Automations page, or recreate the automation from a linked chat",
  );

  const rolesDisabledRun = await prepareJob("isolated", "legacy-channel", false);
  const allowed = await rolesDisabledRun();
  expect(allowed).toMatchObject({
    status: "ok",
    enabled: true,
    observed: { "prepared sandbox": "none" },
  });
});

// A refusal after the preflight fails that occurrence with its own text; the run never starts
// uncapped, and the job stays enabled for the next occurrence.
it.each([
  [
    "other-agent",
    'I did not start a session for agent "main". Your role on this Gateway does not include this agent. Choose an allowed agent, or ask a Gateway admin to add it to your role.',
  ],
  [
    "no-scopes",
    "I did not start this request. Your role on this Gateway does not allow it. Ask a Gateway admin to do it, or to add the permission to your role.",
  ],
])("a creator changed to the %s role is refused at the next occurrence", async (role, cause) => {
  const run = await prepareJob("main", "member");
  setUserProfileRole(profileOf(MEMBER_EMAIL), role);
  const row = await run();
  console.log(`ROLE_CEILING_ROW refused ${role} ${JSON.stringify(row)}`);
  expect(row).toMatchObject({ status: "error", enabled: true, observed: undefined });
  expect(row.lastError).toBe(admissionFailure(cause));
  expect(row.history).toContain(JSON.stringify(admissionFailure(cause)).slice(1, -1));
});

it("a transient access failure refuses one occurrence and the next one admits fresh", async () => {
  const run = await prepareJob("main", "member");
  failIdentity.profileId = profileOf(MEMBER_EMAIL);
  const failed = await run();
  const next = await run();
  const backoffSeconds = errorBackoffMs(failed.consecutiveErrors ?? 0) / 1000;
  console.log(`ROLE_CEILING_ROW transient ${JSON.stringify({ failed, backoffSeconds, next })}`);
  const error = admissionFailure("Gateway access policy is unavailable; retry the operation.");
  expect(failed).toMatchObject({ status: "error", enabled: true, observed: undefined });
  expect(failed.lastError).toBe(error);
  expect(failed.history).toContain(error);
  expect(backoffSeconds).toBe(30);
  expect(next).toMatchObject({ status: "ok", enabled: true, consecutiveErrors: 0 });
  expect(next.observed).toMatchObject({ ...MEMBER_ROW, "list: call": "ok" });
});

it("a member's main-session script cannot delete another person's session", async () => {
  const row = await (
    await prepareJob("main", "member", true, {
      kind: "script",
      script: `await sessions({ action: "delete", sessionKey: "${OTHER_KEY}", expectedSessionId: "${OTHER_ID}" });\nreturn {};`,
      timeoutSeconds: 30,
      toolsAllow: ["sessions"],
    })
  )();
  console.log(`ROLE_CEILING_ROW member script main ${JSON.stringify(row)}`);
  expect(row).toMatchObject({ status: "error", enabled: true, otherSession: "kept" });
});

// Control: the member's own interactive turn is refused the same read, before and after the fix.
it("a member's interactive turn cannot read another person's session", async () => {
  const config = await prepareConfig();
  const fixture = createCronFixture(undefined, config);
  await fixture.context.ensureSessionRowProjection?.();
  const client = createOperatorClient({
    profileId: member().id,
    scopes: ["operator.read", "operator.write", "operator.sessions.write"],
  });
  client.internal = { authenticatedOperator: true };
  client.authPolicy = captureGatewayAuthPolicy(config, { role: "operator", authMethod: "token" });
  const source = expectDefined(
    await prepareGatewayOperatorRunAuthority({
      client,
      context: fixture.context,
      sourceAuthority: null,
    }),
    "signed-in member",
  );
  releases.push(source.release);
  const result = await withPluginRuntimeGatewayRequestScope(
    { client, context: fixture.context, isWebchatConnect: () => false },
    () =>
      inRun(
        "member-interactive-turn",
        undefined,
        async (_identity, run) => {
          bindGatewayContextResolver(run, () => fixture.context);
          const caller = createAdmittedGatewayToolCallerIdentity({
            admittedRunContext: run,
            agentId: "main",
            sessionKey: SESSION,
          });
          return await withGatewayToolCallerIdentity(caller, async () => {
            const tools = await createOpenClawCodingToolsInternalAsync({
              config,
              agentId: "main",
              sessionKey: SESSION,
              runId: "member-interactive-turn",
              operationalRunInstance: run.operationalRunInstance,
              workspaceDir: stateDir,
              senderIsOwner: false,
              toolConstructionPlan: {
                includeBaseCodingTools: false,
                includeShellTools: false,
                includeChannelTools: false,
                includeOpenClawTools: true,
                includePluginTools: false,
              },
            });
            const invoke = async (name: string, args: Record<string, unknown>) => {
              const tool = expectDefined(
                tools.find((entry) => entry.name === name),
                `${name} tool`,
              );
              try {
                return { details: (await tool.execute("member-turn", args)).details };
              } catch (error) {
                return { details: undefined, error: (error as Error).message };
              }
            };
            const history = await invoke("sessions_history", { sessionKey: OTHER_KEY });
            const listed = JSON.stringify((await invoke("sessions_list", {})).details ?? null);
            return {
              "history: another person's session": outcome(history.details, history.error),
              "list: own creator session": listed.includes(SESSION) ? "listed" : "hidden",
            };
          });
        },
        source.authority,
      ),
  );
  console.log(`ROLE_CEILING_ROW member interactive ${JSON.stringify(result)}`);
  expect(result["history: another person's session"]).toMatch(/^refused/);
});
