import { expectDefined } from "@openclaw/normalization-core";
import { afterAll, expect, it, vi } from "vitest";
import { createOperationalRunInstanceRef } from "../../agents/admitted-run-context.js";
import {
  createCronCreatorAuthorityCapability,
  runWithCronCreatorAuthorityCapability,
} from "../../agents/cron-creator-authority-context.js";
import { createParticipationTestAuthority } from "../../agents/participation-ceiling.test-support.js";
import {
  claimAgentRunDelegatedAuthority,
  resetAgentRunRegistryForTest,
} from "../../infra/agent-run-registry.js";
import { ensureCanonicalGatewayOwnerProfile } from "../../state/user-profile-writes.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import type { AgentRuntimeIdentity } from "../agent-runtime-identity-token.js";
import { decideTurnGrant } from "../operator-admission.js";
import { prepareGatewayOperatorRunAuthority } from "../operator-run-authority.js";
import type { AgentRunRequest } from "./agent-request-types.js";
import {
  resolveGatewayChatCronCreatorAuthorityAdmission,
  resolveGatewayCronCreatorAuthorityAdmission,
} from "./cron-creator-authority-admission.js";
import { admitChatCron, fixtureCronSource } from "./requester-cron-authority.test-support.js";
import type { GatewayClient } from "./shared-types.js";

const operationalRunInstance = createOperationalRunInstanceRef("run-local-operator-runtime");
const agentRuntimeIdentity: AgentRuntimeIdentity = {
  kind: "agentRuntime",
  agentId: "main",
  sessionKey: "agent:main:worker",
  operationalRunInstance,
  delegatedAuthority: { kind: "local", ...claimAgentRunDelegatedAuthority(operationalRunInstance) },
};

afterAll(resetAgentRunRegistryForTest);

function createClient(
  overrides: Partial<NonNullable<GatewayClient["internal"]>> = {},
  scopes = ["operator.admin"],
) {
  return {
    connect: { scopes },
    internal: { isLocalClient: true, ...overrides },
  } as unknown as GatewayClient;
}

function admitAgent({
  request,
  ...overrides
}: Partial<Omit<Parameters<typeof resolveGatewayCronCreatorAuthorityAdmission>[0], "request">> & {
  request?: Partial<AgentRunRequest>;
} = {}) {
  const client = "client" in overrides ? overrides.client : createClient();
  return resolveGatewayCronCreatorAuthorityAdmission({
    runId: "run-local-operator",
    resolvedSessionKey: "agent:main:main",
    client,
    operatorAuthority: client ? fixtureCronSource(client) : undefined,
    isOneShotModelRun: false,
    ...overrides,
    request: { message: "create an automation", idempotencyKey: "run-local-operator", ...request },
  });
}

it.each([null, createClient(), createClient({ syntheticClient: true })])(
  "does not mint from connection scopes without an admitted operator",
  (client) => {
    expect(admitAgent({ client, operatorAuthority: undefined })).toBeUndefined();
  },
);
type ChatParams = Parameters<typeof resolveGatewayChatCronCreatorAuthorityAdmission>[0];
function admitChat(o: Partial<ChatParams> = {}) {
  return admitChatCron(o.runId ?? "run-local-chat", o.client ?? createClient(), o);
}

it.each([
  ["owner", ["operator.admin"], { managementEntitlement: { source: "operator" } }],
  ["writer", ["operator.write"], {}],
] as const)("gives a subagent child its parent's %s automations grant", (_label, scopes, rest) => {
  const parent = createClient({}, [...scopes]);
  expect(
    admitAgent({
      client: createClient({ syntheticClient: true, agentRuntimeIdentity }),
      operatorAuthority: fixtureCronSource(parent),
      request: { lane: "subagent" },
    }),
  ).toEqual({
    runId: "run-local-operator",
    callerOrigin: { kind: "unknown" },
    callerScopedCreation: true,
    ...rest,
  });
});

it.each(["fresh", "restored", "incognito"])(
  "inherits only a live participant parent's creation grant (%s)",
  (origin) => {
    const profileId = "guest";
    const participant = (id: string) => ({
      ...createParticipationTestAuthority(
        { kind: "send", profileId: id, sessionKey: "agent:main:shared", tools: ["automations"] },
        ["operator.cron"],
      ),
      canonicalIdentity: { profileId: id },
    });
    const authority = participant(profileId);
    const parent = expectDefined(
      admitChat({
        runId: operationalRunInstance.runId,
        operatorAuthority: authority,
        hasRestoredCronContinuation: origin === "restored",
        isIncognitoEntry: origin === "incognito",
      }),
      "parent admission",
    );
    const scope = expectDefined(
      createCronCreatorAuthorityCapability(
        parent.runId,
        parent.callerOrigin,
        parent.managementEntitlement,
        undefined,
        undefined,
        parent.callerScopedCreation,
        parent,
      ),
      "parent scope",
    );
    const child = (grant = authority.grant, id = profileId) =>
      admitAgent({
        client: createClient({ syntheticClient: true, agentRuntimeIdentity }),
        operatorAuthority: { ...participant(id), grant },
        request: { lane: "subagent" },
      });
    runWithCronCreatorAuthorityCapability(scope, () => {
      expect(child()).toEqual({
        runId: "run-local-operator",
        callerOrigin: { kind: "unknown" },
        personalProfileId: profileId,
        personalEditsOnly: true,
        ...(origin === "fresh" ? { callerScopedCreation: true } : {}),
      });
      expect(child(decideTurnGrant([]))).toBeUndefined();
      expect(child(authority.grant, "other")).toBeUndefined();
    });
    expect(child()).toBeUndefined();
  },
);

it("keeps Incognito dashboard input separate from cron authority", () => {
  expect(admitChat({ isIncognitoEntry: true })).toBeUndefined();
});

it.each(["operator.read", "operator.sessions.write"])(
  "rejects a Control UI connection narrowed to %s",
  (scope) => {
    expect(admitChat({ client: createClient({ controlUiAdmin: true }, [scope]) })).toBeUndefined();
  },
);

it.each(["setup", "non-admin", "synthetic"] as const)(
  "admits automation creation only for an owner's Template setup: %s",
  (kind) => {
    const client = createClient(
      { isLocalClient: undefined, ...(kind === "synthetic" ? { syntheticClient: true } : {}) },
      kind === "non-admin" ? ["operator.write"] : ["operator.admin"],
    );
    const admission = admitChatCron("setup", client, {}, true);
    if (kind === "setup") {
      expect(admission).toMatchObject({
        callerScopedCreation: true,
        managementEntitlement: { source: "operator" },
      });
    } else {
      expect(admission).toBeUndefined();
    }
  },
);

it("keeps the request's invocation lifetime when it admits an authless local socket", async () => {
  await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    await ensureCanonicalGatewayOwnerProfile("Owner");
    const invocation = new AbortController();
    const release = vi.fn();
    const admitted = expectDefined(
      await prepareGatewayOperatorRunAuthority({
        client: {
          connect: { role: "operator", scopes: ["operator.admin"] },
          authPolicy: { authMethod: "none" },
          internal: { isLocalClient: true },
        } as never,
        context: { getRuntimeConfig: () => ({ gateway: { auth: { mode: "none" } } }) },
        invocationAuthority: {
          assertCurrent: () => invocation.signal.throwIfAborted(),
          signal: invocation.signal,
          release,
        },
      }),
      "local-host admission",
    );
    expect(admitted.authority).toMatchObject({
      profileId: "gateway-owner",
      grant: { automations: "manage" },
    });
    invocation.abort();
    expect(admitted.authority.signal?.aborted).toBe(true);
    admitted.release();
    expect(release).toHaveBeenCalledOnce();
  });
});
