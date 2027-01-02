import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { hasOperatorBoundary } from "../../gateway/operator-role-policy.js";
import {
  GatewayOperatorAccessDeniedError,
  GatewayRequestAuthorityExpiredError,
} from "../../infra/operator-authority-error.js";
import { operatorScopeSatisfied } from "../../shared/operator-scope-compat.js";
import { withPluginRuntimeGatewayRequestScope } from "./gateway-request-scope.js";
import type {
  GatewayRequestAuthorityV1,
  PluginRuntimeGatewayRequestScope,
} from "./gateway-request-scope.types.js";

type RequestGuards = {
  assertCurrent(requiredGrantPluginId?: string): void;
  revalidate?: () => Promise<void>;
  withSessionManagement: NonNullable<GatewayRequestAuthorityV1["withSessionManagement"]>;
};
type RequestLease = { current?: RequestGuards };

function bindGuards(lease: RequestLease) {
  const assertCurrent = (requiredGrantPluginId?: string) => {
    if (!lease.current) {
      throw new GatewayRequestAuthorityExpiredError();
    }
    lease.current.assertCurrent(requiredGrantPluginId);
  };
  return {
    assertCurrent,
    withSessionManagement<T>(
      target: Readonly<{ sessionKey: string; sessionId: string }>,
      use: (assertSessionCurrent: () => void) => T,
    ) {
      const current = lease.current;
      if (!current) {
        throw new GatewayRequestAuthorityExpiredError();
      }
      return current.withSessionManagement(target, use);
    },
    async revalidate(requiredGrantPluginId?: string) {
      assertCurrent(requiredGrantPluginId);
      if (lease.current?.revalidate) {
        await lease.current.revalidate();
        assertCurrent(requiredGrantPluginId);
      }
    },
  };
}

/** A retained projection must release its transport and original grant at handler settlement. */
export async function withPluginGatewayRequestAuthority<T>(
  scope: PluginRuntimeGatewayRequestScope,
  run: () => T,
  admission?: { personProfileId?: string; assertCurrent(): void },
): Promise<Awaited<T>> {
  const client = scope.client;
  if (!admission || !client) {
    return await withPluginRuntimeGatewayRequestScope(
      { ...scope, parentHttpRequestAuthority: undefined, readRequestAuthority: undefined },
      run,
    );
  }
  const attributionProfileId = client.authenticatedUserProfile?.profileId;
  const access = client.internal?.operatorAccessAuthority;
  const context = scope.context;
  const scopes = Object.freeze([...(client.connect.scopes ?? [])]);
  const canManageSession = operatorScopeSatisfied("operator.write", scopes);
  const config =
    scope.context?.getCommittedRuntimeConfig?.() ?? scope.context?.getRuntimeConfig?.();
  const lease: RequestLease = {
    current: {
      revalidate: scope.revalidate,
      async withSessionManagement<Result>(
        { sessionKey, sessionId }: Readonly<{ sessionKey: string; sessionId: string }>,
        use: (assertSessionCurrent: () => void) => Result,
      ): Promise<Awaited<Result>> {
        if (!canManageSession || !context || !sessionKey || !sessionId) {
          throw new GatewayOperatorAccessDeniedError();
        }
        const assertCurrent = () => {
          if (!lease.current) {
            throw new GatewayRequestAuthorityExpiredError();
          }
          lease.current.assertCurrent();
        };
        assertCurrent();
        const { prepareGatewaySessionAccessAuthority } =
          await import("../../gateway/session-access-authority.js");
        const { authority } = await prepareGatewaySessionAccessAuthority({
          policy: { mode: "write" },
          requestParams: { sessionKey },
          client,
          context,
          ownSessionOnly: false,
          assertInvocationCurrent: assertCurrent,
        });
        try {
          if (
            authority.target.sessionKey !== sessionKey ||
            authority.target.sessionId !== sessionId
          ) {
            throw new GatewayOperatorAccessDeniedError();
          }
          authority.assertCurrent();
          return await use(authority.assertCurrent);
        } finally {
          authority.release();
        }
      },
      assertCurrent(requiredGrantPluginId) {
        if (
          client.invalidated ||
          client.connectionSignal?.aborted ||
          client.authenticatedUserProfile?.profileId !== attributionProfileId
        ) {
          throw new GatewayRequestAuthorityExpiredError();
        }
        admission.assertCurrent();
        if (requiredGrantPluginId !== undefined) {
          if (!access || requiredGrantPluginId !== access.requiredPolicyPlugin) {
            throw new GatewayOperatorAccessDeniedError("access-record-inactive");
          }
        }
      },
    },
  };
  const authority: GatewayRequestAuthorityV1 = Object.freeze({
    scopes,
    clientIp: client.clientIp,
    attributionProfileId,
    personProfileId:
      admission.personProfileId === attributionProfileId &&
      attributionProfileId !== GATEWAY_OWNER_PROFILE_ID
        ? admission.personProfileId
        : undefined,
    requiredGrantPluginId: access?.requiredPolicyPlugin,
    ...(config ? { requiresSessionReadTarget: hasOperatorBoundary(client, config) } : {}),
    ...bindGuards(lease),
  });
  try {
    return await withPluginRuntimeGatewayRequestScope(
      {
        ...scope,
        parentHttpRequestAuthority: undefined,
        readRequestAuthority: (source) =>
          lease.current && source === client ? authority : undefined,
      },
      run,
    );
  } finally {
    lease.current = undefined;
  }
}
