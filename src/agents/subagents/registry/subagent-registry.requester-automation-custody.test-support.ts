import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, onTestFinished, vi } from "vitest";
import { spyOnScaledBackoffSleep } from "../../../../test/helpers/backoff-sleep.js";
import { buildSessionEventContext } from "../../../auto-reply/reply/session-event-context.js";
import * as handoff from "../../../auto-reply/reply/session-event-handoff.js";
import {
  readSessionEventTargetOperatorAuthority,
  readSessionEventTargetRuntimePolicySessionKey,
  readSessionEventTargetTurnSender,
} from "../../../auto-reply/reply/session-event-target.js";
import * as config from "../../../config/config.js";
import { upsertSessionEntryCore } from "../../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { captureAgentTurnPrincipal } from "../../../gateway/agent-turn/principal.js";
import {
  decideChannelOwnerPrincipal,
  decideTurnGrant,
  readCommandSenderAdmission,
} from "../../../gateway/operator-admission.js";
import {
  captureChannelOperatorRunAuthority,
  prepareGatewayOperatorRunAuthority,
} from "../../../gateway/operator-run-authority.js";
import {
  pairedOperator,
  recoveryFixture,
} from "../../../gateway/operator-run-recovery.test-support.js";
import { resolveGatewayChatCronCreatorAuthorityAdmission } from "../../../gateway/server-methods/cron-creator-authority-admission.js";
import { withOperatorToolGatewayAuthority } from "../../../gateway/server-plugin-in-process-dispatch.js";
import {
  createContext,
  createOperatorClient,
} from "../../../gateway/server-plugin-in-process-dispatch.test-support.js";
import {
  claimAgentRunDelegatedAuthority,
  clearAgentRunContext,
  registerAgentRunContext,
  releaseAgentRunDelegatedAuthority,
} from "../../../infra/agent-run-registry.js";
import {
  withPluginRuntimeGatewayContextResolver,
  withPluginRuntimeGatewayRequestScope,
} from "../../../plugins/runtime/gateway-request-scope.js";
import { ensureProfileForEmail } from "../../../state/user-profiles.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import type { AdmittedRunOperatorAuthority } from "../../admitted-run-context.js";
import { createTestAdmittedRunContext } from "../../admitted-run-context.test-support.js";
import {
  captureActiveCronManagementAuthority,
  createCronCreatorAuthorityCapability,
  runWithCronCreatorAuthorityCapability,
} from "../../cron-creator-authority-context.js";
import { withGatewayToolCallerIdentity } from "../../tools/gateway-caller-context.js";
import { deliverSubagentResult } from "../result.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { registerSubagentRun } from "./subagent-registry.js";
import type { RegistryRegistrationFixture } from "./subagent-registry.requester-completion.fixture.test-support.js";
import { resetSubagentRegistryForTests } from "./subagent-registry.test-helpers.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

type ParentTurn = {
  text: string;
  target: NonNullable<Parameters<typeof handoff.enqueueSessionEventForHost>[1]["expectedTarget"]>;
};
type ToolCaller = Parameters<typeof withGatewayToolCallerIdentity>[0];

/** The result is saved and its wake admitted for real; each turn stops before a model would run. */
export function watchParentTurns(duringTurn?: (turn: ParentTurn) => Promise<void> | void) {
  const turns: ParentTurn[] = [];
  const sleep = spyOnScaledBackoffSleep();
  const enqueue = vi
    .spyOn(handoff, "enqueueSessionEventForHost")
    .mockImplementation((text, { expectedTarget }) => {
      const turn = { text, target: expectDefined(expectedTarget, "admitted parent turn") };
      turns.push(turn);
      return {
        id: `parent-turn-${turns.length}`,
        cancel: () => false,
        accepted: Promise.resolve({ ok: true }),
        settled: Promise.resolve(duringTurn?.(turn)).then(() => ({
          status: "cancelled" as const,
          executionStarted: false,
          delivered: false,
        })),
      };
    });
  onTestFinished(() => {
    enqueue.mockRestore();
    sleep.restore();
  });
  return turns;
}

export function finishChild(draft: SubagentRunRecord, text: string) {
  draft.execution = { status: "terminal", endedAt: Date.now(), outcome: { status: "ok" } };
  draft.completion = {
    required: true,
    resultText: text,
    terminalReply: { disposition: "visible", text },
  };
  draft.delivery = { status: "pending" };
}

/** Starts the child from a turn that has this permission. */
export async function registerFromTurn(params: {
  context: ReturnType<typeof createContext>;
  authority: AdmittedRunOperatorAuthority;
  registration: Parameters<typeof registerSubagentRun>[0];
  caller?: Partial<ToolCaller>;
}) {
  const { context, authority, registration, caller } = params;
  const gatewayContextResolver = () => context;
  context.resolveGatewayContext = gatewayContextResolver;
  await withPluginRuntimeGatewayContextResolver(gatewayContextResolver, () =>
    withOperatorToolGatewayAuthority(
      {
        operatorRunAuthority: authority,
        operatorRoleActor: { kind: "system" },
        scopes: authority.scopes,
      },
      async () =>
        withGatewayToolCallerIdentity(
          {
            agentId: "main",
            sessionKey: registration.requesterSessionKey,
            operatorAuthority: authority,
            gatewayContextResolver,
            ...caller,
          },
          async () => {
            await registerSubagentRun({ ...registration, gatewayContextResolver });
          },
        ),
    ),
  );
}

export function channelOwnerAuthority(
  cfg: OpenClawConfig,
  sender: Parameters<typeof decideChannelOwnerPrincipal>[1],
) {
  return captureChannelOperatorRunAuthority({
    ...expectDefined(decideChannelOwnerPrincipal(cfg, sender), "configured channel owner"),
    getRuntimeConfig: () => cfg,
  });
}

export function registerRequesterAutomationCustodyTests({
  registration,
  updateRun,
}: RegistryRegistrationFixture) {
  const useConfig = <T extends OpenClawConfig>(cfg: T) => {
    config.setRuntimeConfigSnapshot(cfg);
    vi.mocked(config.getRuntimeConfig).mockReturnValue(cfg);
    return cfg;
  };

  it("wakes the parent with only the original requester's permission, not a later or unrelated one", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      useConfig({});
      const requester = ensureProfileForEmail("original-requester@example.test");
      const { client, context, target } = await recoveryFixture(stateDir, requester.id, {
        device: pairedOperator(),
      });
      const signedIn = expectDefined(
        await prepareGatewayOperatorRunAuthority({
          client: expectDefined(captureAgentTurnPrincipal(client), "signed-in requester"),
          context,
          sourceAuthority: null,
        }),
        "original requester source",
      );
      const { sessionKey, sessionId } = target;
      const requesterTurnRunId = "original-requester";
      const { operationalRunInstance } = createTestAdmittedRunContext(requesterTurnRunId);
      const delegated = claimAgentRunDelegatedAuthority(operationalRunInstance);
      registerAgentRunContext(requesterTurnRunId, { agentId: "main", sessionKey, sessionId });
      const capability = expectDefined(
        createCronCreatorAuthorityCapability(
          requesterTurnRunId,
          { kind: "unknown" },
          { source: "operator" },
        ),
        "original automation management capability",
      );
      const managesAutomations = () =>
        captureActiveCronManagementAuthority({
          runId: requesterTurnRunId,
          sessionKey,
          agentId: "main",
        }) !== undefined;
      const turnManagesAutomations: boolean[] = [];
      const turns = watchParentTurns(() => {
        turnManagesAutomations.push(managesAutomations());
      });
      const runId = "yielded-child";
      try {
        await runWithCronCreatorAuthorityCapability(capability, () =>
          registerFromTurn({
            context,
            authority: signedIn.authority,
            registration: registration(runId, {
              requesterSessionKey: sessionKey,
              requesterAgentId: "main",
              requesterTurnRunId,
            }),
            caller: { operationalRunInstance, approvalAuthority: delegated },
          }),
        );
        releaseAgentRunDelegatedAuthority(delegated);
        clearAgentRunContext(requesterTurnRunId);
        signedIn.release();
        expect(capability.active).toBe(false);

        const freshClient = createOperatorClient({
          profileId: requester.id,
          scopes: ["operator.admin", "operator.approvals"],
        });
        freshClient.internal = { controlUiAdmin: true };
        expect(
          resolveGatewayChatCronCreatorAuthorityAdmission({
            runId: "same-human-next-message",
            resolvedSessionKey: sessionKey,
            client: freshClient,
            grant: decideTurnGrant(freshClient.connect.scopes ?? []),
            hasExplicitOrigin: false,
            hasRestoredCronContinuation: false,
            isIncognito: false,
            isSystemGenerated: false,
            turnKind: "main",
            isDirectExternalUser: true,
          }),
        ).toMatchObject({ managementEntitlement: { source: "operator" } });
        await updateRun(runId, (draft) => {
          draft.requesterTurnYielded = true;
          finishChild(draft, "Original child result");
        });
        const unrelatedClient = createOperatorClient({
          profileName: "unrelated-ambient-operator",
          scopes: ["operator.admin", "operator.pairing"],
        });
        await withPluginRuntimeGatewayRequestScope(
          { context, client: unrelatedClient, isWebchatConnect: () => false },
          () => deliverSubagentResult(subagentRuns.get(runId)!),
        );

        expect(turns).toHaveLength(1);
        expect(turns[0]!.text).toContain("Original child result");
        const authority = readSessionEventTargetOperatorAuthority(turns[0]!.target);
        expect(authority?.profileId).toBe(requester.id);
        expect(authority?.scopes).toEqual(["operator.admin"]);
        expect(turnManagesAutomations).toEqual([false]);
      } finally {
        releaseAgentRunDelegatedAuthority(delegated);
        clearAgentRunContext(requesterTurnRunId);
        signedIn.release();
        await resetSubagentRegistryForTests({ persist: false });
      }
    });
  });

  const sender = { channelId: "imessage", accountId: "default", senderId: "+15550001111" };
  const deliverForOwner = async (
    storePath: string,
    caller: Partial<ToolCaller>,
    check: (turn: ParentTurn, cfg: OpenClawConfig) => void,
  ) => {
    const cfg = useConfig({
      session: { store: storePath },
      commands: { ownerAllowFrom: ["imessage:+15550001111"] },
    });
    const requesterSessionKey = "agent:main:main";
    const runId = "yielded-channel-child";
    await upsertSessionEntryCore(
      { storePath, sessionKey: requesterSessionKey, agentId: "main" },
      { sessionId: "yielded-channel-requester", updatedAt: 1 },
    );
    const turns = watchParentTurns();
    try {
      await registerFromTurn({
        context: createContext([], () => cfg),
        authority: channelOwnerAuthority(cfg, sender),
        registration: registration(runId, {
          requesterSessionKey,
          requesterAgentId: "main",
          requesterTurnRunId: "channel-requester",
        }),
        caller: {
          requesterOrigin: {
            sessionKey: requesterSessionKey,
            messageProvider: sender.channelId,
            accountId: sender.accountId,
            senderId: sender.senderId,
            senderE164: sender.senderId,
          },
          ...caller,
        },
      });
      await updateRun(runId, (draft) => {
        draft.requesterTurnYielded = true;
        finishChild(draft, "child result");
      });
      await deliverSubagentResult(subagentRuns.get(runId)!);
      expect(turns).toHaveLength(1);
      check(turns[0]!, cfg);
    } finally {
      await resetSubagentRegistryForTests({ persist: false });
    }
  };

  it("resumes an asserted channel owner's yielded turn as owner with its channel identity", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, (state) =>
      deliverForOwner(state.path("sessions.json"), {}, ({ text, target }, cfg) => {
        const admission = readCommandSenderAdmission(
          buildSessionEventContext({
            cfg,
            agentId: "main",
            sessionKey: "agent:main:main",
            text,
            options: { source: "exec" },
            occurrenceId: "yield-resume",
            target,
            assertCurrent() {},
          }),
          [],
          [],
        );
        expect(admission.grant.owner).toBe(true);
        expect(readSessionEventTargetTurnSender(target)).toMatchObject({
          messageProvider: "imessage",
          senderId: sender.senderId,
        });
      }),
    );
  });

  it("keeps the direct chat's own tool policy for the turn that reads the result", async () => {
    const runtimePolicySessionKey = "agent:main:imessage:default:direct:+15550001111";
    await withOpenClawTestState({ scenario: "minimal" }, (state) =>
      deliverForOwner(state.path("sessions.json"), { runtimePolicySessionKey }, ({ target }) => {
        expect(readSessionEventTargetRuntimePolicySessionKey(target)).toBe(runtimePolicySessionKey);
      }),
    );
  });
}
