import path from "node:path";
// A scheduled script's tools take the sender bit its occurrence decides. A member's script must not
// reach owner-only tools that member's own turns cannot; owner scripts and scripts with no creator
// identity keep the owner surface. Jobs are created through the agent automations tool and run
// through the real cron service, script runtime, code-mode engine, tools and Gateway handlers.
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, vi } from "vitest";
import { createEmbeddedAgentRunnerOpenAiConfig } from "../agents/test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { AUTOMATIONS_TOOL_NAME } from "../agents/tools/automations-tool-name.js";
import { setRuntimeConfigSnapshot } from "../config/config.js";
import { loadSessionEntry, replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { captureGatewayAuthPolicy } from "../gateway/auth-policy.js";
import { decideTurnGrant } from "../gateway/operator-admission.js";
import { prepareGatewayOperatorRunAuthority } from "../gateway/operator-run-authority.js";
import { resolveGatewayCronCreatorAuthorityAdmission } from "../gateway/server-methods/cron-creator-authority-admission.js";
import {
  CREATOR,
  SESSION,
  SESSION_ID,
  createCreatorTransportTools,
  createCronFixture,
  inRun,
  installRequesterCronAuthorityTestHooks,
  stateDir,
} from "../gateway/server-methods/requester-cron-authority.test-support.js";
import { dispatchGatewayMethodInProcess } from "../gateway/server-plugin-in-process-dispatch.js";
import { createOperatorClient } from "../gateway/server-plugin-in-process-dispatch.test-support.js";
import {
  bindGatewayContextResolver,
  clearGatewayContextResolver,
  withPluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { admitScheduledOccurrence } from "./execution-context-admission.js";
import type { ScheduledExecutionContextResult } from "./execution-context.js";
import { CronService } from "./service.js";
import { createNoopLogger } from "./service.test-harness.js";
import { saveCronStore } from "./store.js";
import { createCronScriptRuntime } from "./trigger-script.js";
import type { CronStoredJob } from "./types.js";

// The minted execution context per occurrence, recorded and passed through unchanged.
const minted = vi.hoisted((): ScheduledExecutionContextResult[] => []);
vi.mock("./execution-context.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./execution-context.js")>();
  return {
    ...actual,
    buildScheduledExecutionContext: (
      ...args: Parameters<typeof actual.buildScheduledExecutionContext>
    ) => {
      const result = actual.buildScheduledExecutionContext(...args);
      minted.push(result);
      return result;
    },
  };
});

// Every in-process Gateway method the script's tools dispatched.
const dispatched = vi.hoisted((): string[] => []);
vi.mock("../gateway/server-plugin-in-process-dispatch.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../gateway/server-plugin-in-process-dispatch.js")>();
  return {
    ...actual,
    dispatchGatewayMethodInProcess: (
      ...args: Parameters<typeof actual.dispatchGatewayMethodInProcess>
    ) => {
      dispatched.push(args[0]);
      return actual.dispatchGatewayMethodInProcess(...args);
    },
  };
});

const MEMBER_EMAIL = "script-member@example.test";
const OWNER_EMAIL = "script-owner@example.test";
const profileOf = (email: string) => ensureProfileForEmail(email).id;
installRequesterCronAuthorityTestHooks(() => ({ ...CREATOR, id: profileOf(MEMBER_EMAIL) }));

const OTHER_KEY = "agent:main:dashboard:another-person";
const OTHER_ID = "another-person-session";
const NO_ROW = { sessionKey: "agent:main:dashboard:no-row", sessionId: "no-row-session" };
const OWNER_SESSION = { sessionKey: "agent:main:dashboard:owner", sessionId: "owner-session" };
const SESSIONS_SCRIPT = [
  `await sessions({ action: "patch", sessionKey: "${OTHER_KEY}", model: "openai/gpt-4.1" });`,
  `await sessions({ action: "delete", sessionKey: "${OTHER_KEY}", expectedSessionId: "${OTHER_ID}" });`,
  "return {};",
].join("\n");
// The tool's result becomes the run's error text, so a refused call is recorded either way.
const GATEWAY_SCRIPT = `throw new Error(JSON.stringify(await gateway({ action: "config.get" })));`;
const ACCEPTED = expect.arrayContaining(["sessions.patch", "sessions.delete"]);

const releases: Array<() => void> = [];
afterEach(() => {
  releases.splice(0).forEach((release) => release());
  minted.length = 0;
  dispatched.length = 0;
});

// Named roles: the member may only view other people's sessions and has no admin.
async function prepareConfig(namedRoles: boolean) {
  const config: OpenClawConfig = {
    models: createEmbeddedAgentRunnerOpenAiConfig(["gpt-4.1"]).models,
    agents: {
      defaults: { skipBootstrap: true, workspace: stateDir, model: "openai/gpt-4.1" },
      entries: { main: { workspace: stateDir } },
    },
    ...(namedRoles
      ? {
          gateway: {
            roles: {
              default: "member",
              definitions: {
                member: {
                  sessions: { others: "view" },
                  agents: "*",
                  scopes: ["operator.read", "operator.write", "operator.sessions.write"],
                },
                admin: { scopes: ["operator.admin"], agents: "*", sessions: { others: "write" } },
              },
            },
          },
        }
      : {}),
    tools: {
      allow: [AUTOMATIONS_TOOL_NAME, "sessions", "gateway"],
      sessions: { visibility: "all" },
    },
  };
  setRuntimeConfigSnapshot(config);
  if (namedRoles) {
    setUserProfileRole(profileOf(MEMBER_EMAIL), "member");
    setUserProfileRole(profileOf(OWNER_EMAIL), "admin");
  }
  releases.push((await prepareUserProfileCatalog()).release);
  replaceSessionEntrySync(
    { sessionKey: OTHER_KEY },
    {
      sessionId: OTHER_ID,
      updatedAt: Date.now(),
      lifecycleRevision: "other",
      visibility: "shared",
      createdVia: "operator",
      createdActor: { type: "human", source: "profile", id: profileOf("another@example.test") },
    },
  );
  return config;
}

type Creator = "member" | "owner";
type Case = {
  creator: Creator;
  sessionTarget: "main" | "isolated";
  /** "no-row": the creating turn's session has no row, so the job is not parent-linked. */
  session: "row" | "no-row";
  script: string;
  tool: "sessions" | "gateway";
};

// Creates the job as the creator's agent turn would, through the embedded automations tool.
// Control: a member's own sessions.patch on another person's session, under the member's client.
async function createJob(
  testCase: Case,
  config: OpenClawConfig,
  fixture: ReturnType<typeof createCronFixture>,
): Promise<{ jobId: string; direct?: string }> {
  const { creator } = testCase;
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
  const direct =
    creator === "member"
      ? await withPluginRuntimeGatewayRequestScope(
          { client, context: fixture.context, isWebchatConnect: () => false },
          () =>
            dispatchGatewayMethodInProcess("sessions.patch", {
              key: OTHER_KEY,
              model: "openai/gpt-4.1",
            }).then(
              () => "accepted",
              (error: unknown) => `refused: ${String(error)}`,
            ),
        )
      : undefined;
  let session = { sessionKey: SESSION, sessionId: SESSION_ID };
  if (testCase.session === "no-row") {
    session = NO_ROW;
  } else if (creator === "owner") {
    session = OWNER_SESSION;
    replaceSessionEntrySync(
      { sessionKey: session.sessionKey },
      {
        sessionId: session.sessionId,
        updatedAt: Date.now(),
        lifecycleRevision: "original",
        createdActor: { ...CREATOR, id: profileId },
      },
    );
  }
  const runId = `script-creator-${creator}`;
  const admitted = resolveGatewayCronCreatorAuthorityAdmission({
    runId,
    resolvedSessionKey: session.sessionKey,
    sessionId: session.sessionId,
    client,
    grant: decideTurnGrant(client.connect.scopes ?? []),
    operatorAuthority: source.authority,
    request: { message: "Schedule this", idempotencyKey: runId },
    isOneShotModelRun: false,
  });
  try {
    await withPluginRuntimeGatewayRequestScope(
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
              await tools.invoke(AUTOMATIONS_TOOL_NAME, {
                action: "add",
                job: {
                  name: `${creator} script`,
                  enabled: false,
                  wakeMode: "now",
                  schedule: { kind: "every", everyMs: 3_600_000 },
                  sessionTarget: testCase.sessionTarget,
                  payload: {
                    kind: "script",
                    script: testCase.script,
                    timeoutSeconds: 30,
                    toolsAllow: [testCase.tool],
                  },
                  delivery: { mode: "none" },
                },
              });
            } finally {
              clearGatewayContextResolver(run);
            }
          },
          source.authority,
          { sessionKey: session.sessionKey, operatorProfileId: profileId },
          session,
        ),
    );
  } finally {
    source.release();
  }
  return { jobId: expectDefined((await fixture.read()).at(0), "created job").id, direct };
}

// One forced occurrence through the real script runtime and code-mode engine.
async function runJob(
  jobId: string,
  config: OpenClawConfig,
  fixture: ReturnType<typeof createCronFixture>,
) {
  const runtime = createCronScriptRuntime({ resolveGatewayContext: () => fixture.context });
  const service = new CronService({
    scheduler: createTestGatewayScheduler(),
    storePath: path.join(stateDir, "cron", "jobs.json"),
    cronEnabled: true,
    defaultAgentId: "main",
    log: createNoopLogger(),
    enqueueSystemEvent: vi.fn(),
    admitScheduledOccurrence: ({ job }) =>
      admitScheduledOccurrence({ cfg: config, job, agentId: "main", trigger: "cron" }),
    runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
    runScriptJob: async (request) => {
      const execution = await runtime.executePayload(request);
      return execution.kind === "error"
        ? { status: "error", error: execution.error }
        : { status: "ok" };
    },
  });
  await service.start();
  try {
    await service.run(jobId, "force");
    const state = service.getJob(jobId)?.state;
    const context = minted.at(-1);
    return {
      authority:
        context?.status === "ready"
          ? `${context.facts.authority.owner}/${context.facts.authority.basis}`
          : String(context?.status),
      status: state?.lastRunStatus,
      lastError: state?.lastError,
      dispatched: [...dispatched],
      otherSession: loadSessionEntry({ agentId: "main", sessionKey: OTHER_KEY })
        ? "kept"
        : "deleted",
    };
  } finally {
    service.stop();
    await service.waitForIdle();
  }
}

const SESSIONS_REFUSED = "Only assign_owner is available to non-owner callers";
const DIRECT_REFUSED = "session is shared for this connection";
const ROWS: Array<{ name: string; testCase: Case; expected: Record<string, unknown> }> = [
  {
    name: "member script isolated, creator row missing: sessions refused",
    testCase: {
      creator: "member",
      sessionTarget: "isolated",
      session: "no-row",
      script: SESSIONS_SCRIPT,
      tool: "sessions",
    },
    expected: {
      authority: "false/none",
      status: "error",
      lastError: expect.stringContaining(SESSIONS_REFUSED),
      dispatched: [],
      otherSession: "kept",
      direct: expect.stringContaining(DIRECT_REFUSED),
    },
  },
  {
    name: "member script isolated, creator row missing: gateway refused",
    testCase: {
      creator: "member",
      sessionTarget: "isolated",
      session: "no-row",
      script: GATEWAY_SCRIPT,
      tool: "gateway",
    },
    expected: {
      authority: "false/none",
      status: "error",
      lastError: expect.stringContaining('"gated":true'),
      dispatched: [],
      otherSession: "kept",
      direct: expect.stringContaining(DIRECT_REFUSED),
    },
  },
  {
    name: "member script isolated, parent-linked: sessions refused",
    testCase: {
      creator: "member",
      sessionTarget: "isolated",
      session: "row",
      script: SESSIONS_SCRIPT,
      tool: "sessions",
    },
    expected: {
      authority: "false/none",
      status: "error",
      lastError: expect.stringContaining(SESSIONS_REFUSED),
      dispatched: [],
      otherSession: "kept",
      direct: expect.stringContaining(DIRECT_REFUSED),
    },
  },
  {
    name: "member script main: patching another person's session is refused by the member's role",
    testCase: {
      creator: "member",
      sessionTarget: "main",
      session: "row",
      script: SESSIONS_SCRIPT,
      tool: "sessions",
    },
    expected: {
      authority: "true/legacy",
      status: "error",
      lastError: expect.stringContaining(DIRECT_REFUSED),
      dispatched: ["sessions.patch"],
      otherSession: "kept",
      direct: expect.stringContaining(DIRECT_REFUSED),
    },
  },
  {
    name: "member script main: patching the member's own session is accepted",
    testCase: {
      creator: "member",
      sessionTarget: "main",
      session: "row",
      script: [
        `await sessions({ action: "patch", sessionKey: "${SESSION}", model: "openai/gpt-4.1" });`,
        "return {};",
      ].join("\n"),
      tool: "sessions",
    },
    expected: {
      authority: "true/legacy",
      status: "ok",
      lastError: undefined,
      dispatched: ["sessions.patch"],
      otherSession: "kept",
      direct: expect.stringContaining(DIRECT_REFUSED),
    },
  },
  {
    name: "owner script isolated: accepted",
    testCase: {
      creator: "owner",
      sessionTarget: "isolated",
      session: "no-row",
      script: SESSIONS_SCRIPT,
      tool: "sessions",
    },
    expected: {
      authority: "true/profile-role",
      status: "ok",
      lastError: undefined,
      dispatched: ACCEPTED,
      otherSession: "deleted",
    },
  },
  {
    name: "owner script main: accepted",
    testCase: {
      creator: "owner",
      sessionTarget: "main",
      session: "row",
      script: SESSIONS_SCRIPT,
      tool: "sessions",
    },
    expected: {
      authority: "true/legacy",
      status: "ok",
      lastError: undefined,
      dispatched: ACCEPTED,
      otherSession: "deleted",
    },
  },
];

it.each(ROWS)("$name", async ({ testCase, expected }) => {
  const config = await prepareConfig(true);
  const fixture = createCronFixture(undefined, config);
  await fixture.context.ensureSessionRowProjection?.();
  const { jobId, direct } = await createJob(testCase, config, fixture);
  dispatched.length = 0;
  const row = { ...(await runJob(jobId, config, fixture)), direct };
  console.log(`SCRIPT_SENDER_BIT_ROW ${JSON.stringify(row)}`);
  expect(row).toEqual(expected);
});

// A job written without creator identity (CLI or Gateway API before profiles) on a Gateway with no
// named roles keeps the owner surface: no lockout.
it("script with no creator identity, no named roles: accepted", async () => {
  const config = await prepareConfig(false);
  const fixture = createCronFixture(undefined, config);
  await fixture.context.ensureSessionRowProjection?.();
  const now = Date.now();
  await saveCronStore(path.join(stateDir, "cron", "jobs.json"), {
    version: 1,
    jobs: [
      {
        id: "no-creator-script",
        agentId: "main",
        name: "Tidy sessions",
        enabled: false,
        createdAtMs: now,
        updatedAtMs: now,
        schedule: { kind: "every", everyMs: 3_600_000 },
        sessionTarget: "isolated",
        wakeMode: "now",
        payload: {
          kind: "script",
          script: SESSIONS_SCRIPT,
          timeoutSeconds: 30,
          toolsAllow: ["sessions"],
        },
        delivery: { mode: "none" },
        state: {},
      } as CronStoredJob,
    ],
  });
  const row = await runJob("no-creator-script", config, fixture);
  console.log(`SCRIPT_SENDER_BIT_ROW ${JSON.stringify(row)}`);
  expect(row).toEqual({
    authority: "true/legacy",
    status: "ok",
    lastError: undefined,
    dispatched: ACCEPTED,
    otherSession: "deleted",
  });
});
