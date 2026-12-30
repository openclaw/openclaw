import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { loadSessionEntry } from "../../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { captureGatewayDeviceRevocation } from "../../../gateway/device-revocation.js";
import { dispatchGatewayMethodInProcess } from "../../../gateway/server-plugin-in-process-dispatch.js";
import { sharingPolicyClient } from "../../../gateway/session-sharing.test-utils.js";
import { createTalkClientAgentConsultRunner } from "../../../gateway/talk/client-agent-consult.js";
import { retainTalkClientRunAuthority } from "../../../gateway/talk/client-run-authority.js";
import { resolveTalkAgentConsultAuthority } from "../../../gateway/talk/client-tool-authority.js";
import { prepareTalkSessionTarget } from "../../../gateway/talk/session-target.js";
import { getPluginRuntimeGatewayRequestScope } from "../../../plugins/runtime/gateway-request-scope.js";
import {
  getRpcSource,
  getRpcSourceIdentity,
} from "../../../sessions/session-controller.rpc-sources.js";
import { ensureProfileForEmail } from "../../../state/user-profiles.js";
import {
  createOrResumeClientVoiceSession,
  flushClientVoiceSessionWrites,
} from "../../../talk/client-voice-session.js";
import { clientVoiceSessionTesting } from "../../../talk/client-voice-session.test-support.js";
import {
  getAdmittedRunDelegatedAuthority,
  readAdmittedRunOperatorAuthority,
  resolvePreparedRunAdmission,
} from "../../admitted-run-context.js";
import type { EmbeddedAgentRunResult } from "../../embedded-agent.js";
import {
  createAdmittedGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "../../tools/gateway-caller-context.js";
import { createSessionsSpawnTool } from "../../tools/sessions-spawn-tool.js";
import { subagentRuns } from "../registry/subagent-registry-memory.js";
import {
  recordSpawnBoundaryFinal,
  type NativePluginSpawnTestOptions,
} from "./subagent-spawn.production-boundary.test-support.js";
import { testing as spawnTesting } from "./subagent-spawn.test-support.js";

type TalkSpawnCaseOptions = Omit<NativePluginSpawnTestOptions, "settleRootWork"> & {
  configure: (update: (config: OpenClawConfig) => OpenClawConfig) => Promise<void>;
};

async function runTalkSpawnBoundaryCase(
  options: TalkSpawnCaseOptions,
  change: "authorized" | "Gateway replaced",
) {
  const {
    createBoundParent,
    createBoundGateway,
    closeBoundGateway,
    waitForEmbeddedRun,
    runEmbeddedAgent,
    throwBoundFailures,
  } = options;
  await options.configure((config) => ({
    ...config,
    agents: {
      ...config.agents,
      defaults: { ...config.agents?.defaults, skipBootstrap: true },
    },
  }));
  const bound = await createBoundParent();
  const { parentSessionKey } = bound;
  bound.admission.close();
  bound.parent.cleanup();
  const { context, runtime } = await createBoundGateway(bound);
  const createFacade = vi.spyOn(context, "createAgentTurnFacade");
  const replacementFacade = vi.fn(
    (principal: Parameters<typeof runtime.createAgentTurnFacade>[0]) =>
      runtime.createAgentTurnFacade(principal),
  );
  const profile = ensureProfileForEmail("talk-spawn-operator@example.test");
  const scopes = ["operator.admin"];
  const client = sharingPolicyClient({
    user: profile.id,
    deviceId: "talk-spawn-caller",
    scopes,
  });
  const source = captureGatewayDeviceRevocation(
    context,
    { deviceId: "talk-spawn-caller", role: "operator" },
    () => true,
    new AbortController().signal,
    { isCurrent: () => true, subscribe: () => () => {}, dependencies: { client, context } },
  );
  const retained = await retainTalkClientRunAuthority({
    client,
    context,
    hasCurrentClientAuthority: source.isCurrent,
  });
  expect(retained.operatorAuthority).toMatchObject({ profileId: profile.id, scopes });
  retained.accept();
  const sessionTarget = await prepareTalkSessionTarget(bound.cfg, parentSessionKey);
  const voiceSessionId = await createOrResumeClientVoiceSession({
    agentId: "main",
    sessionKey: parentSessionKey,
    origin: "client",
    transcriptCapable: true,
  });
  await flushClientVoiceSessionWrites({ agentId: "main", voiceSessionId });
  const modelResult = createDeferred<EmbeddedAgentRunResult>();
  const childStarted = createDeferred();
  let childRunId: string | undefined;
  let childSessionKey: string | undefined;
  let dispatches = 0;
  spawnTesting.setDepsForTest({
    dispatchGatewayMethodInProcess: async <T>(
      method: string,
      params: Record<string, unknown>,
      dispatchOptions?: Parameters<typeof dispatchGatewayMethodInProcess>[2],
    ) => {
      if (method === "agent") {
        dispatches += 1;
        childSessionKey = String(params.sessionKey);
        childRunId = String(params.idempotencyKey);
        expect(
          loadSessionEntry({ storePath: bound.storePath, sessionKey: childSessionKey }),
        ).toMatchObject({ createdVia: "spawn", spawnedBy: parentSessionKey });
        if (change === "Gateway replaced") {
          bound.gatewayBinding.current = {
            ...context,
            createAgentTurnFacade: replacementFacade,
          };
        }
      }
      return await dispatchGatewayMethodInProcess<T>(method, params, dispatchOptions);
    },
  });
  runEmbeddedAgent.mockImplementation(async (params) => {
    try {
      const admitted = await resolvePreparedRunAdmission({
        runId: params.runId,
        runtimeKind: "embedded",
        admittedRunContext: params.admittedRunContext,
        preparedRunAdmission: params.preparedRunAdmission,
      });
      if (params.sessionKey !== parentSessionKey) {
        expect(admitted.operationalRunInstance.runId).toBe(childRunId);
        expect(getAdmittedRunDelegatedAuthority(admitted)).toBeDefined();
        const childSource = expectDefined(getRpcSource(params.runId), "admitted Talk child source");
        expect(getRpcSourceIdentity(childSource)).toMatchObject({ sessionKey: childSessionKey });
        expect(childSource.adapter).toMatchObject({
          operationalRunInstance: { runId: childRunId },
        });
        expect(params).toMatchObject({ provider: "custom", model: "test-model" });
        childStarted.resolve();
        const result = await modelResult.promise;
        await recordSpawnBoundaryFinal({
          storePath: bound.storePath,
          sessionKey: expectDefined(params.sessionKey, "child session"),
          runId: params.runId,
          text: "Talk child complete",
        });
        return result;
      }
      expect(admitted).not.toBe(bound.admitted);
      expect(admitted.operationalRunInstance.runId).toBe(params.runId);
      expect(getAdmittedRunDelegatedAuthority(admitted)).toBeDefined();
      const operatorAuthority = readAdmittedRunOperatorAuthority(admitted);
      expect(operatorAuthority).toMatchObject({ profileId: profile.id, scopes });
      expect(getPluginRuntimeGatewayRequestScope()?.context).toBeUndefined();
      expect(getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext).toBeUndefined();
      const caller = createAdmittedGatewayToolCallerIdentity({
        admittedRunContext: admitted,
        agentId: "main",
        sessionKey: parentSessionKey,
      });
      expect(caller?.operatorAuthority).toBe(operatorAuthority);
      const tool = createSessionsSpawnTool({
        config: bound.cfg,
        agentSessionKey: parentSessionKey,
        expectedParentSessionId: params.sessionId,
        requesterRunId: params.runId,
        requesterTurnRunId: params.runId,
      });
      const result = await withGatewayToolCallerIdentity(caller, () =>
        tool.execute!("talk-spawn", { task: "bounded Talk child", context: "isolated" }),
      );
      if (change === "authorized") {
        expect(result.details, JSON.stringify(result)).toMatchObject({
          status: "accepted",
          runId: childRunId,
          childSessionKey,
        });
        expect(createFacade).toHaveBeenCalledTimes(1);
        await waitForEmbeddedRun(
          bound,
          expectDefined(childRunId, "child run"),
          childStarted.promise,
          2,
        );
        expect(
          loadSessionEntry({ storePath: bound.storePath, sessionKey: childSessionKey! }),
        ).toMatchObject({ spawnedBy: parentSessionKey, spawnDepth: 2 });
      } else {
        expect(result.details, JSON.stringify(result)).toMatchObject({
          status: "error",
          error:
            "In-process gateway dispatch requires a gateway request scope or instance binding (method: agent).",
        });
        expect(createFacade).not.toHaveBeenCalled();
        expect(getRpcSource(expectDefined(childRunId, "rejected child run"))).toBeUndefined();
        expect(runEmbeddedAgent).toHaveBeenCalledTimes(1);
        expect(subagentRuns.has(childRunId!)).toBe(false);
      }
      expect(dispatches).toBe(1);
      expect(replacementFacade).not.toHaveBeenCalled();
      return {
        payloads: [{ text: "Talk consult complete" }],
        meta: {
          durationMs: 1,
          terminalReply: { disposition: "visible", text: "Talk consult complete" },
        },
      };
    } catch (error) {
      if (params.sessionKey !== parentSessionKey) {
        childStarted.reject(error);
      }
      throw error;
    }
  });
  const failures: unknown[] = [];
  try {
    const runner = createTalkClientAgentConsultRunner({
      config: bound.cfg,
      context,
      sessionTarget,
      authority: resolveTalkAgentConsultAuthority(client.connect.scopes, client),
      runAuthority: retained,
      getVoiceSessionId: () => voiceSessionId,
      initialItems: [],
    });
    await expect(runner.runArgs({ question: "Delegate bounded work" })).resolves.toEqual({
      text: "Talk consult complete",
    });
  } catch (error) {
    failures.push(error);
  } finally {
    modelResult.resolve({
      payloads: [{ text: "Talk child complete" }],
      meta: {
        durationMs: 1,
        terminalReply: { disposition: "visible", text: "Talk child complete" },
      },
    });
    spawnTesting.setDepsForTest();
    bound.gatewayBinding.current = context;
    createFacade.mockRestore();
    retained.release();
    source.release();
    await flushClientVoiceSessionWrites({ agentId: "main", voiceSessionId });
    clientVoiceSessionTesting.reset();
    failures.push(...(await closeBoundGateway(bound, runtime, childRunId)));
    throwBoundFailures(failures);
  }
}

export function registerTalkSpawnCases(options: TalkSpawnCaseOptions) {
  it.each(["authorized", "Gateway replaced"] as const)(
    "admits Talk consult children only on the consult's owning Gateway: %s",
    async (change) => {
      await runTalkSpawnBoundaryCase(options, change);
    },
  );
}
