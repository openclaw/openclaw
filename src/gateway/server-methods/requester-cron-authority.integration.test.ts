import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import {
  resolveAdmittedRunActiveAssertion,
  type AdmittedRunOperatorAuthority,
} from "../../agents/admitted-run-context.js";
import { bindCronManagementGrant } from "../../agents/cron-creator-authority-context.js";
import { createTestCheckpoint } from "../../agents/entered-gate.test-support.js";
import * as hostFileWrite from "../../agents/host-file-write.js";
import { makeSettledChild } from "../../agents/subagents/announce/subagent-announce.requester-settle-wake.test-support.js";
import { subagentRuns } from "../../agents/subagents/registry/subagent-registry-memory.js";
import { mutateSubagentRuns } from "../../agents/subagents/registry/subagent-registry-persistence.js";
import { settleRequesterTurnAfterSessionSpawns } from "../../agents/subagents/registry/subagent-registry-requester-yield.js";
import {
  createRequesterInitialTransferFixture,
  markRequesterTurnYieldedWithAuthority,
} from "../../agents/subagents/registry/subagent-registry-requester-yield.test-support.js";
import {
  captureRequesterContinuationCaller,
  revokeRequesterCronAuthority,
} from "../../agents/subagents/requester-cron-authority.js";
import { AUTOMATIONS_TOOL_NAME } from "../../agents/tools/automations-tool-name.js";
import { withoutGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { setRuntimeConfigSnapshot } from "../../config/config.js";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { pluginCommandSchedule } from "../../cron/plugin-command-schedule.test-support.js";
import { PLUGIN_COMMAND_SCHEDULE_MESSAGE } from "../../cron/plugin-command-schedule.types.js";
import { resolveExecApprovalsPath } from "../../infra/exec-approvals-config.js";
import {
  bindGatewayContextResolver,
  clearGatewayContextResolver,
} from "../../plugins/runtime/gateway-request-scope.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { ensureCanonicalGatewayOwnerProfile } from "../../state/user-profile-writes.js";
import type { AgentRuntimeIdentity } from "../agent-runtime-identity-token.js";
import { captureAgentTurnPrincipal } from "../agent-turn/principal.js";
import { revokeMcpLoopbackClientGrant } from "../mcp-grant-store.js";
import { closeMcpLoopbackServer, ensureMcpLoopbackServer } from "../mcp-http.js";
import { prepareGatewayOperatorRunAuthority } from "../operator-run-authority.js";
import { recoveryFixture } from "../operator-run-recovery.test-support.js";
import { dispatchGatewayRequestInProcess } from "../server-in-process-dispatch.js";
import {
  coreGatewayHandlers,
  createRequestGatewayMethodRegistry,
  handleGatewayRequest,
} from "../server-methods.js";
import { createSyntheticPluginRuntimeClient } from "../server-plugin-runtime-client.js";
import {
  CREATOR,
  SESSION,
  SESSION_ID,
  cfg,
  stateDir,
  cron,
  admission,
  type RequesterRun,
  inRun,
  createCronFixture,
  type CreatorTransportTools,
  createCreatorTransportTools,
  installRequesterCronAuthorityTestHooks,
} from "./requester-cron-authority.test-support.js";
import type { RespondFn } from "./types.js";

vi.mock("../../agents/node-exec-availability.js", () => ({
  loadNodeExecAvailability: async () => ({ cacheKey: "no-nodes", isAvailable: () => false }),
}));

installRequesterCronAuthorityTestHooks();

async function withSuccessor<T>(
  admin: boolean | "channel-owner",
  run: RequesterRun<T>,
  personalProfileId?: string,
  operatorAuthority?: AdmittedRunOperatorAuthority,
) {
  const originalRunId = "original-requester";
  const requesterTurn = {
    requesterSessionKey: SESSION,
    requesterAgentId: "main",
    requesterTurnRunId: originalRunId,
  };
  const child = makeSettledChild({
    ...requesterTurn,
    runId: "settled-child",
    requesterSettleWake: undefined,
    completion: { required: true, resultText: "Maintenance review complete" },
  });
  subagentRuns.set(child.runId, child);
  const runs = subagentRuns;
  const transfer = createRequesterInitialTransferFixture(runs);
  const requester = createSyntheticPluginRuntimeClient({
    scopes: admin ? ["operator.admin"] : ["operator.write"],
  });
  requester.internal = admin === true ? { controlUiAdmin: true } : {};
  const admitted =
    admin === "channel-owner"
      ? {
          runId: originalRunId,
          callerOrigin: { kind: "unknown" as const },
          managementEntitlement: { source: "channel-owner" as const },
        }
      : admission(originalRunId, requester);
  if (admin === "channel-owner") {
    setRuntimeConfigSnapshot({ ...cfg, commands: { ownerAllowFrom: ["discord:owner-1"] } });
  }
  await inRun(
    originalRunId,
    admitted && { ...admitted, personalProfileId },
    () => markRequesterTurnYieldedWithAuthority({ ...requesterTurn, runs, transfer }),
    operatorAuthority,
  );
  await settleRequesterTurnAfterSessionSpawns({
    ...requesterTurn,
    requesterYielded: true,
    acceptedSessionSpawns: [
      {
        runId: child.runId,
        childSessionKey: child.childSessionKey,
        expectsCompletionMessage: true,
      },
    ],
    runs,
    transfer,
    schedule: () => {},
  });
  const runId = "successor-requester";
  return await captureRequesterContinuationCaller({
    requesterSessionKey: SESSION,
    requesterSessionId: SESSION_ID,
    requesterAgentId: "main",
    batch: [expectDefined(runs.get(child.runId), "published requester child")],
    rearmGeneration: runs.get(child.runId)?.requesterSettleWake?.rearmGeneration,
    runId,
    isCurrent: () => true,
  }).run(() =>
    inRun(
      runId,
      admission(runId, createSyntheticPluginRuntimeClient(), child.childSessionKey),
      async (identity, admittedRun, creator) => {
        expect(creator?.callerScopedCreation).toBeUndefined();
        if (admin) {
          const management = bindCronManagementGrant(runId);
          expect(management?.managementOnly).toBe(true);
          if (personalProfileId) {
            expect(management?.mint("cron.add")).toBeUndefined();
            expect(() => management?.mint("wake")).toThrow("management-only");
          } else {
            expect(() => management?.mint("cron.add")).toThrow("management-only");
          }
        }
        await mutateSubagentRuns(
          [child.runId],
          () => ({
            value: undefined,
            postimages: new Map([[child.runId, null]]),
          }),
          {
            runs,
            context: captureOpenClawStateWorkerContext(),
            assertCurrent: resolveAdmittedRunActiveAssertion(admittedRun),
          },
        );
        return await run(identity, admittedRun, creator);
      },
      operatorAuthority,
    ),
  );
}

async function withTransport(
  transport: "cli" | "embedded",
  config: OpenClawConfig,
  context: ReturnType<typeof createCronFixture>["context"],
  run: (tools: CreatorTransportTools) => Promise<void>,
) {
  if (transport === "cli") {
    await ensureMcpLoopbackServer();
  }
  try {
    await withSuccessor(true, async (_identity, admitted, capability) => {
      const creator = expectDefined(capability, "requester continuation capability");
      bindGatewayContextResolver(admitted, () => context);
      let tools: CreatorTransportTools | undefined;
      try {
        tools = await createCreatorTransportTools({
          transport,
          config,
          admitted,
          creator,
          senderIsOwner: true,
        });
        await run(tools);
      } finally {
        if (tools?.mcpCapture) {
          revokeMcpLoopbackClientGrant(tools.mcpCapture.token);
        }
        clearGatewayContextResolver(admitted);
      }
    });
  } finally {
    if (transport === "cli") {
      await closeMcpLoopbackServer();
    }
  }
}

async function createStoredJob(
  listConfiguredChannels: () => Promise<string[]> = async () => [],
  config: OpenClawConfig = cfg,
) {
  const { context, read } = createCronFixture(listConfiguredChannels, config);
  const job = await cron.add(
    {
      name: "Maintenance",
      enabled: false,
      schedule: { kind: "every", everyMs: 1_800_000 },
      sessionTarget: "isolated",
      agentId: "main",
      wakeMode: "next-heartbeat",
      payload: { kind: "agentTurn", message: "Check service health" },
      delivery: { mode: "none" },
      owner: { agentId: "main", sessionKey: "agent:main:telegram:dm:42", accountId: "telegram" },
    },
    {
      scheduledToolPolicy: { version: 1, mode: "trusted" },
      captureRuntimeAuthority: () => ({
        version: 1,
        runtimeId: "codex",
        namespace: "codex.apps",
        payload: { apps: [{ id: "calendar" }] },
      }),
    },
  );
  const before = await read();
  const runtimeAuthority = before[0]!.runtimeAuthority;
  expect(runtimeAuthority).toBeDefined();
  return {
    context,
    before,
    read,
    runtimeAuthority,
    readRuntimeAuthority: async () => (await read())[0]!.runtimeAuthority,
    update: (identity: AgentRuntimeIdentity) => updateWithGrantFor("cron.update", identity),
    updateWithGrantFor,
  };

  async function updateWithGrantFor(grantMethod: string, identity: AgentRuntimeIdentity) {
    const management = bindCronManagementGrant(identity.operationalRunInstance.runId);
    const client = createSyntheticPluginRuntimeClient({ scopes: ["operator.write"] });
    client.internal!.agentRuntimeIdentity = {
      ...identity,
      cronManagementGrant: management?.mint(grantMethod),
    };
    const respond = vi.fn<RespondFn>();
    const params = {
      id: job.id,
      patch: {
        name: "Reviewed maintenance",
        enabled: true,
        schedule: { kind: "every", everyMs: 3_600_000 },
        payload: { kind: "agentTurn", message: "Reviewed health check" },
        delivery: { mode: "none" },
      },
    };
    await handleGatewayRequest({
      req: { type: "req", id: "update", method: "cron.update", params },
      client,
      context,
      respond,
      isWebchatConnect: () => false,
    });
    return expectDefined(respond.mock.calls[0], "cron update response");
  }
}

const removable = ["embedded", "cli", "subagent", "unattributed", "edited", "setup"];
const protectedJobs = ["human", "narrowed", "offered", "transferred", "plugin"];
const cases = [...removable, ...protectedJobs, "elsewhere", "gates"];
it.each(cases)("schedule cleanup: %s", async (scenario) => {
  const name = AUTOMATIONS_TOOL_NAME;
  const config = { ...cfg, tools: { allow: [name] } };
  setRuntimeConfigSnapshot(config);
  const { context, read } = createCronFixture(undefined, config);
  const transport = scenario === "cli" ? "cli" : "embedded";
  const child = scenario === "subagent" ? "agent:main:subagent:child" : undefined;
  const parent = { agentId: "main", sessionKey: SESSION, sessionId: SESSION_ID };
  const updatedAt = Date.now();
  if (scenario === "setup") {
    const source = { packageName: "example" };
    const report = { failures: [], mcpServers: [] };
    const templateSetup = { source, report, requiredAutomationIds: ["watch"] };
    const entry = { sessionId: SESSION_ID, updatedAt, templateSetup, createdActor: CREATOR };
    replaceSessionEntrySync({ sessionKey: SESSION }, entry);
  }
  if (scenario === "unattributed") {
    replaceSessionEntrySync({ sessionKey: SESSION }, { sessionId: SESSION_ID, updatedAt });
  }
  if (child) {
    const policy = { inheritedToolPolicyVersion: 1 as const, inheritedToolAllow: [name] };
    const entry = { sessionId: "child", updatedAt, spawnedBy: SESSION, spawnDepth: 1, ...policy };
    replaceSessionEntrySync({ sessionKey: child }, entry);
  }
  if (transport === "cli") {
    await ensureMcpLoopbackServer();
    onTestFinished(() => closeMcpLoopbackServer());
  }
  const human = scenario === "human" || scenario === "narrowed";
  const elsewhere = scenario === "elsewhere";
  const scopes = [human ? "operator.write" : "operator.admin"];
  const client = createSyntheticPluginRuntimeClient({ scopes });
  client.internal = human ? {} : { controlUiAdmin: true };
  const schedule = { kind: "every", everyMs: 60_000 } as const;
  const payload = { kind: "agentTurn" as const, message: "Check", toolsAllow: [] };
  const delivery = { mode: "none" } as const;
  const declarationKey = ["setup", "human"].includes(scenario) ? "template:main:watch" : undefined;
  const spec = { name: "Watch", schedule, sessionTarget: "current", payload, delivery } as const;
  const job = { ...spec, declarationKey };
  if (human || elsewhere || scenario === "plugin") {
    const sessionKey = elsewhere ? "agent:main:other" : SESSION;
    const owner = { agentId: "main", sessionKey, accountId: "default" };
    const pluginCommand =
      scenario === "plugin" ? pluginCommandSchedule(updatedAt, { parent }) : undefined;
    const message = pluginCommand ? PLUGIN_COMMAND_SCHEDULE_MESSAGE : "Watch";
    const toolsAllow = pluginCommand?.toolsAllow;
    const input = { ...job, owner, enabled: true, wakeMode: "now" as const, sessionKey };
    await cron.add(
      { ...input, payload: { kind: "agentTurn", message, toolsAllow } },
      {
        createdActor: human ? CREATOR : { type: "agent", id: "main" },
        pluginCommand,
        scheduledToolPolicy: { version: 1, mode: "trusted" },
      },
    );
  }
  const invoke = (args: Record<string, unknown>, sourceTool?: string) => {
    const senderIsOwner = !sourceTool;
    const runId = senderIsOwner ? "creator" : "finished";
    const grant = senderIsOwner ? admission(runId, client) : undefined;
    const trigger = sourceTool === "user" ? "user" : sourceTool ? "event" : undefined;
    const event = { kind: "internal_system" as const, sourceTool, runId: "creator" };
    return inRun(runId, grant, async (_identity, admitted, creator) => {
      bindGatewayContextResolver(admitted, () => context);
      const base = { config, admitted, creator, senderIsOwner, transport } as const;
      let tools: CreatorTransportTools | undefined;
      try {
        tools = await createCreatorTransportTools({
          ...base,
          trigger,
          inputProvenance: trigger === "event" ? event : undefined,
          child: senderIsOwner ? undefined : child,
        });
        return await tools.invoke(name, args);
      } finally {
        if (tools?.mcpCapture) {
          revokeMcpLoopbackClientGrant(tools.mcpCapture.token);
        }
        clearGatewayContextResolver(admitted);
      }
    });
  };
  if (!human && !elsewhere && scenario !== "plugin") {
    await invoke({ action: "add", job });
  }
  const { id: jobId } = expectDefined((await read())[0], "scheduled job");
  if (declarationKey) {
    expect(cron.getJob(jobId)?.declarationKey).toBe(declarationKey);
  }
  if (scenario === "narrowed") {
    await invoke({ action: "update", jobId, job: { payload } });
    expect(cron.getJob(jobId)?.scheduledToolPolicy?.mode).toBe("account");
  }
  if (scenario === "edited") {
    await cron.update(jobId, { schedule: { ...schedule, everyMs: 120_000 } });
  }
  if (scenario === "transferred") {
    await cron.update(jobId, { enabled: false });
    await cron.update(jobId, { ownerProfileId: "recipient" });
    expect(cron.getJob(jobId)?.ownerProfileId).toBe("recipient");
  }
  if (scenario === "offered") {
    const remove = expectDefined(coreGatewayHandlers["cron.remove"], "remove");
    context.getGatewayMethodRegistry = () =>
      createRequestGatewayMethodRegistry({
        "cron.remove": async (request) => {
          await cron.update(jobId, {}, { offerOwnerProfileId: "recipient" });
          return remove(request);
        },
      });
  }
  const remove = { action: "remove", jobId };
  if (scenario === "gates") {
    const gated = { details: { gated: true } };
    for (const source of ["webhook", "cron", "user"]) {
      await expect(invoke(remove, source)).resolves.toMatchObject(gated);
    }
    for (const action of ["add", "update", "run"]) {
      await expect(invoke({ action, jobId, job }, "exec")).resolves.toMatchObject(gated);
    }
  } else {
    if (scenario === "subagent") {
      await expect(invoke({ action: "list" }, "exec")).resolves.toMatchObject({
        details: { jobs: [{ id: jobId }] },
      });
    }
    const result = invoke(remove, "exec");
    if (protectedJobs.includes(scenario)) {
      await expect(result).rejects.toThrow("created in this conversation");
    } else if (elsewhere) {
      await expect(result).rejects.toThrow("cron job not found");
    } else {
      await result;
    }
  }
  expect((await read()).map((j) => j.id)).toEqual(removable.includes(scenario) ? [] : [jobId]);
});

describe("requester continuation persisted automation management", () => {
  it("keeps scheduler notice reads scoped to the current conversation", async () => {
    const config: OpenClawConfig = { ...cfg, tools: { allow: [AUTOMATIONS_TOOL_NAME] } };
    setRuntimeConfigSnapshot(config);
    const fixture = createCronFixture(undefined, config);
    const addOwnedJob = (sessionKey: string, name: string) =>
      cron.add(
        {
          name,
          enabled: false,
          schedule: { kind: "every", everyMs: 60_000 },
          sessionTarget: "current",
          sessionKey,
          agentId: "main",
          wakeMode: "next-heartbeat",
          payload: { kind: "agentTurn", message: name, toolsAllow: [] },
          delivery: { mode: "none" },
          owner: { agentId: "main", sessionKey, accountId: "default" },
        },
        {
          scheduledToolPolicy: {
            version: 1,
            mode: "account",
            ownerSessionKey: sessionKey,
            ownerAccountId: "default",
          },
        },
      );
    const own = await addOwnedJob(SESSION, "Owned automation record");
    const foreign = await addOwnedJob("agent:main:another-conversation", "Private foreign record");
    const responses = vi.fn<RespondFn>();
    const get = expectDefined(coreGatewayHandlers["cron.get"], "cron.get handler");
    fixture.context.getGatewayMethodRegistry = () =>
      createRequestGatewayMethodRegistry({
        "cron.get": (options) =>
          get({
            ...options,
            respond: (...args) => {
              responses(...args);
              options.respond(...args);
            },
          }),
      });

    await inRun("automation-inspection", undefined, async (_identity, admitted) => {
      bindGatewayContextResolver(admitted, () => fixture.context);
      try {
        const tools = await createCreatorTransportTools({
          transport: "embedded",
          config,
          admitted,
          senderIsOwner: false,
          trigger: "event",
          inputProvenance: { kind: "internal_system", sourceTool: "cron" },
        });
        const inspect = (jobId: string) =>
          tools.invoke(AUTOMATIONS_TOOL_NAME, { action: "get", jobId });
        await expect(inspect(own.id)).resolves.toMatchObject({
          details: { id: own.id, name: own.name, enabled: false },
        });
        expect(responses).toHaveBeenLastCalledWith(
          true,
          expect.objectContaining({ id: own.id, name: own.name }),
          undefined,
        );
        await expect(inspect(foreign.id)).rejects.toThrow("cron job not found");
        expect(responses).toHaveBeenLastCalledWith(false, undefined, expect.anything());
      } finally {
        clearGatewayContextResolver(admitted);
      }
    });
  });

  it("rejects a socket stream request without its own exec policy", async () => {
    const fixture = createCronFixture();
    await inRun("socket-stream-policy", undefined, async (identity) => {
      const client = createSyntheticPluginRuntimeClient({ scopes: ["operator.admin"] });
      client.internal!.agentRuntimeIdentity = identity;
      const respond = vi.fn<RespondFn>();
      await withoutGatewayToolCallerIdentity(async () => {
        await handleGatewayRequest({
          req: {
            type: "req",
            id: "stream-policy",
            method: "cron.add",
            params: {
              name: "Unauthorized stream",
              enabled: true,
              schedule: { kind: "stream", command: ["synthetic-watcher"] },
              sessionTarget: "current",
              payload: { kind: "agentTurn", message: "Watch events", toolsAllow: ["read"] },
              delivery: { mode: "none" },
            },
          },
          client,
          context: fixture.context,
          respond,
          isWebchatConnect: () => false,
        });
      });
      const [ok, , error] = expectDefined(respond.mock.calls[0], "stream policy response");
      expect(ok).toBe(false);
      expect(error?.message).toContain("require the creator turn");
      expect(await fixture.read()).toEqual([]);
    });
  });

  it.each([false, true])(
    "creates a personal automation after a verified requester handoff (admin=%s)",
    async (admin) => {
      const config: OpenClawConfig = { ...cfg, tools: { allow: [AUTOMATIONS_TOOL_NAME] } };
      setRuntimeConfigSnapshot(config);
      const fixture = createCronFixture(undefined, config);
      await withSuccessor(
        admin,
        async (_identity, admitted, creator) => {
          bindGatewayContextResolver(admitted, () => fixture.context);
          try {
            const tools = await createCreatorTransportTools({
              transport: "embedded",
              config,
              admitted,
              creator,
              senderIsOwner: admin,
            });
            await tools.invoke(AUTOMATIONS_TOOL_NAME, { action: "plan", names: ["Replacement"] });
            await tools.invoke(AUTOMATIONS_TOOL_NAME, {
              action: "add",
              job: {
                name: "Replacement",
                enabled: false,
                schedule: { kind: "every", everyMs: 60000 },
                sessionTarget: "isolated",
                payload: { kind: "script", script: "return 1", toolsAllow: [] },
                delivery: { mode: "none" },
              },
            });
            expect(await fixture.read()).toMatchObject([
              {
                name: "Replacement",
                enabled: false,
                ownerProfileId: "fixture-operator",
                payload: { toolsAllow: [] },
              },
            ]);
          } finally {
            clearGatewayContextResolver(admitted);
          }
        },
        "fixture-operator",
      );
    },
  );

  it("blocks creation after requester handoff", async () => {
    const config: OpenClawConfig = { ...cfg, tools: { allow: [AUTOMATIONS_TOOL_NAME] } };
    setRuntimeConfigSnapshot(config);
    const fixture = createCronFixture(undefined, config);
    await withTransport("embedded", config, fixture.context, async (tools) => {
      await expect(
        tools.invoke(AUTOMATIONS_TOOL_NAME, {
          action: "add",
          job: {
            name: "Must not be created",
            schedule: { kind: "every", everyMs: 60_000 },
            sessionTarget: "current",
            payload: { kind: "agentTurn", message: "Check status", timeoutSeconds: 0 },
            delivery: { mode: "none" },
          },
        }),
      ).rejects.toThrow("This turn can only list, get, update, run, remove, or bind automations");
      expect(await fixture.read()).toEqual([]);
    });
  });
  it.each(["cli", "embedded"] as const)(
    "keeps %s file writes admitted after Cron revocation",
    { timeout: 30_000 },
    async (transport) => {
      const config: OpenClawConfig = {
        ...cfg,
        agents: { ...cfg.agents, defaults: { workspace: stateDir } },
        tools: { allow: [AUTOMATIONS_TOOL_NAME, "write"], fs: { workspaceOnly: false } },
      };
      setRuntimeConfigSnapshot(config);
      const fixture = await createStoredJob(undefined, config);
      await withTransport(transport, config, fixture.context, async (tools) => {
        const committedPath = path.join(stateDir, `committed-${transport}.txt`);
        const laterPath = path.join(stateDir, `continued-${transport}.txt`);
        const content = "Independent file work remains admitted.\n";
        const write = async (file: string) => {
          await tools.invoke("write", { path: file, content });
          expect(await readFile(file, "utf8")).toBe(content);
        };
        const originalWriteHostFile = hostFileWrite.writeHostFile;
        using _ = vi.spyOn(hostFileWrite, "writeHostFile").mockImplementation(async (...args) => {
          await originalWriteHostFile(...args);
          if (args[0] === committedPath) {
            revokeRequesterCronAuthority(SESSION);
          }
        });
        await write(committedPath);
        await write(laterPath);
        await expect(
          tools.invoke(AUTOMATIONS_TOOL_NAME, {
            action: "update",
            jobId: fixture.before[0]!.id,
            job: { name: "Must not persist after requester revocation" },
          }),
        ).rejects.toThrow(/Automation (caller authority is no longer active|admin grant)/i);
        expect(await fixture.read()).toEqual(fixture.before);
      });
    },
  );

  it.each([
    [true, "cron.update"],
    [false, "cron.update"],
    ["channel-owner", "cron.update"],
    ["channel-owner", "cron.remove"],
  ] as const)("requires admitted manager %s and matching grant %s", async (admin, grantMethod) => {
    const fixture = await createStoredJob();
    const [ok, result, error] = await withSuccessor(admin, (identity) =>
      fixture.updateWithGrantFor(grantMethod, identity),
    );
    const permitted = Boolean(admin) && grantMethod === "cron.update";
    expect(ok).toBe(permitted);
    if (permitted) {
      expect(result).toMatchObject({ name: "Reviewed maintenance", enabled: true });
      expect(await fixture.read()).toMatchObject([
        {
          name: "Reviewed maintenance",
          enabled: true,
          scheduledToolPolicy: { version: 1, mode: "trusted" },
          owner: fixture.before[0]!.owner,
          schedule: { kind: "every", everyMs: 3_600_000 },
          payload: { kind: "agentTurn", message: "Reviewed health check" },
        },
      ]);
      expect(await fixture.readRuntimeAuthority()).toEqual(fixture.runtimeAuthority);
    } else {
      expect(error).toMatchObject({
        code: "INVALID_REQUEST",
        message: expect.stringContaining(
          admin
            ? "Automation admin grant is missing, expired, or already used."
            : "Automation not found: " + fixture.before[0]!.id,
        ),
      });
      expect(await fixture.read()).toEqual(fixture.before);
    }
  });

  it.each(["fresh user turn", "session reset"])(
    "rejects %s during update validation",
    async (reason) => {
      const entered = createTestCheckpoint();
      const release = createDeferred();
      let hold = false;
      const fixture = await createStoredJob(async () => {
        if (hold) {
          entered.resolve();
          await release.promise;
        }
        return [];
      });
      hold = true;
      const update = withSuccessor(true, fixture.update);
      try {
        await entered.waitBefore(update, "Update returned before service validation");
        expect(await fixture.read()).toEqual(fixture.before);
        if (reason === "fresh user turn") {
          const requester = createSyntheticPluginRuntimeClient({ scopes: ["operator.write"] });
          requester.internal = {};
          admission("new-user-turn", requester);
        } else {
          replaceSessionEntrySync(
            { sessionKey: SESSION },
            { sessionId: SESSION_ID, updatedAt: 2, lifecycleRevision: "reset" },
          );
        }
      } finally {
        release.resolve();
        await update.catch(() => undefined);
      }
      const [ok, , error] = await update;
      expect({ ok, error }).toMatchObject({
        ok: false,
        error: {
          code: "INVALID_REQUEST",
          message: expect.stringContaining("Automation admin grant"),
        },
      });
      expect(await fixture.read()).toEqual(fixture.before);
    },
  );
});

describe("automation stream exec policy at persistence", () => {
  it.each([
    { action: "add", fullSession: false, pendingLegacyApprovals: false },
    { action: "add", fullSession: true, pendingLegacyApprovals: false },
    { action: "add", fullSession: true, pendingLegacyApprovals: true },
    { action: "management update", fullSession: false, pendingLegacyApprovals: false },
  ] as const)(
    "rechecks host policy for $action with explicit full session=$fullSession and pending legacy approvals=$pendingLegacyApprovals",
    async ({ action, fullSession, pendingLegacyApprovals }) => {
      const config: OpenClawConfig = {
        ...cfg,
        agents: {
          ...cfg.agents,
          defaults: { workspace: stateDir, sandbox: { mode: "off" } },
        },
        tools: {
          allow: [AUTOMATIONS_TOOL_NAME, "exec"],
          exec: { host: "gateway", security: "full", ask: "off" },
        },
        cron: { triggers: { enabled: true } },
      };
      setRuntimeConfigSnapshot(config);
      const entered = createDeferred();
      const release = createDeferred();
      let hold = false;
      let barrierCount = 0;
      const fixture = createCronFixture(async () => {
        if (hold) {
          barrierCount += 1;
          entered.resolve();
          await release.promise;
        }
        return [];
      }, config);
      const owner = await ensureCanonicalGatewayOwnerProfile("Stream policy owner");
      const requester = await recoveryFixture(stateDir, owner.id, {
        context: fixture.context,
        config,
        sessionKey: SESSION,
        sessionId: SESSION_ID,
        localOperator: true,
        sourceIngress: "internal",
      });
      const operator = requester.client;
      const liveRequester = expectDefined(
        await prepareGatewayOperatorRunAuthority({
          client: expectDefined(captureAgentTurnPrincipal(operator), "requester principal"),
          context: fixture.context,
          sourceAuthority: null,
        }),
        "live stream requester",
      );
      using _ = { [Symbol.dispose]: liveRequester.release };
      const rpc = <T>(method: string, params: unknown) =>
        withoutGatewayToolCallerIdentity(() =>
          dispatchGatewayRequestInProcess<T>(method, params, {
            client: operator,
            context: fixture.context,
            hasCurrentClientAuthority: () => true,
          }),
        );
      const setPolicy = async (security: "full" | "deny", ask: "off" | "always") => {
        const previous = await rpc<{ hash: string }>("exec.approvals.get", {});
        await rpc("exec.approvals.set", {
          baseHash: previous.hash,
          file: { version: 1, defaults: { security, ask } },
        });
        const current = await rpc<{ file: { defaults: { security: string; ask: string } } }>(
          "exec.approvals.get",
          {},
        );
        expect(current.file.defaults).toMatchObject({ security, ask });
      };
      const streamJob = (name: string) => ({
        name,
        enabled: true,
        schedule: {
          kind: "stream",
          command: [process.execPath, "-e", `process.stdout.write(${JSON.stringify(name)})`],
        },
        sessionTarget: "main",
        wakeMode: "next-heartbeat",
        payload: { kind: "systemEvent", text: "Synthetic stream policy test" },
      });
      await setPolicy("full", "off");
      const legacyApprovalsPath = resolveExecApprovalsPath();
      const legacyApprovalsBytes = JSON.stringify({
        version: 1,
        defaults: { security: "deny", ask: "always" },
      });
      if (pendingLegacyApprovals) {
        await writeFile(legacyApprovalsPath, legacyApprovalsBytes, { mode: 0o600 });
      }
      const stored =
        action === "management update"
          ? await rpc<{ id: string }>("cron.add", {
              ...streamJob("operator-created"),
              enabled: false,
            })
          : undefined;
      const exercise: RequesterRun<void> = async (_identity, admitted, creator) => {
        bindGatewayContextResolver(admitted, () => fixture.context);
        let pending: Promise<{ ok: boolean; error?: unknown }> | undefined;
        try {
          const tools = await createCreatorTransportTools({
            transport: "embedded",
            config,
            admitted,
            creator,
            senderIsOwner: true,
            ...(fullSession
              ? { sessionPermissionPolicy: { mode: "full" as const, root: stateDir } }
              : {}),
          });
          const invoke = (name: string) =>
            tools.invoke(AUTOMATIONS_TOOL_NAME, {
              action: stored ? "update" : "add",
              ...(stored ? { jobId: stored.id } : {}),
              job: streamJob(name),
            });
          await invoke("before-restriction");
          expect((await fixture.read()).map((job) => job.name)).toContain("before-restriction");
          if (stored) {
            await rpc("cron.update", { id: stored.id, patch: { enabled: false } });
          }
          const before = await fixture.read();
          hold = true;
          pending = invoke("during-restriction").then(
            () => ({ ok: true }),
            (error: unknown) => ({ ok: false, error }),
          );
          await Promise.race([
            entered.promise,
            pending.then(() => {
              throw new Error("Stream mutation settled before service validation");
            }),
          ]);
          await setPolicy("deny", "always");
          hold = false;
          release.resolve();
          const outcome = await pending;
          expect(barrierCount).toBe(1);
          if (fullSession) {
            expect(outcome).toEqual({ ok: true });
            await invoke("after-restriction");
            expect((await fixture.read()).map((job) => job.name)).toEqual([
              "before-restriction",
              "during-restriction",
              "after-restriction",
            ]);
          } else {
            expect(outcome.ok).toBe(false);
            expect(String(outcome.error)).toContain("Gateway exec authority");
            expect(await fixture.read()).toEqual(before);
            await expect(invoke("after-restriction")).rejects.toThrow("Gateway exec authority");
            expect(await fixture.read()).toEqual(before);
          }
        } finally {
          hold = false;
          release.resolve();
          await pending;
          clearGatewayContextResolver(admitted);
        }
      };
      if (stored) {
        await withSuccessor(true, exercise, undefined, liveRequester.authority);
      } else {
        const runId = "stream-policy-creator";
        await inRun(
          runId,
          expectDefined(admission(runId, operator), "local stream creator admission"),
          exercise,
          liveRequester.authority,
        );
      }
      if (pendingLegacyApprovals) {
        expect(await readFile(legacyApprovalsPath, "utf8")).toBe(legacyApprovalsBytes);
      }
    },
  );
});
