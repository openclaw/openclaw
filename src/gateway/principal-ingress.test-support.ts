import { expectDefined } from "@openclaw/normalization-core";
import { expect, vi } from "vitest";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveGatewayAuthForConfig } from "./auth-resolve.js";
import * as operatorCapture from "./operator-run-authority.js";
import { createGatewayControlUiIngressFactory } from "./remote-control-ui-ingress.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

export async function captureRealIngressOperator(params: {
  context: GatewayRequestContext;
  config: OpenClawConfig;
  profileId: string;
  scopes: string[];
}) {
  const lifetime = new AbortController();
  const factory = principalIngressFactory(params.context, lifetime.signal, "mcp-relay");
  const grant = {
    audienceId: "continuation-grant",
    recoveryId: "0",
    principal: { kind: "person" as const, profileId: params.profileId },
    operatorScopeCeiling: params.scopes,
    signal: lifetime.signal,
    assertCurrent: () => lifetime.signal.throwIfAborted(),
  };
  await factory.registerPrincipalRecovery?.(async (audienceId) =>
    audienceId === grant.audienceId ? grant : undefined,
  );
  const capture = operatorCapture.prepareGatewayOperatorRunAuthority;
  let retained: { authority: AdmittedRunOperatorAuthority; release(): void } | undefined;
  const observe = vi
    .spyOn(operatorCapture, "prepareGatewayOperatorRunAuthority")
    .mockImplementation(async (input) => {
      const result = await capture(input);
      if (input.client?.internal?.remoteIngressPrincipal && result) {
        expect(input.client.authPolicy).toBeUndefined();
        const release = result.authority.retain?.();
        retained = {
          authority: result.authority,
          release: () => {
            release?.();
            lifetime.abort();
          },
        };
      }
      return result;
    });
  try {
    const binding = await factory.bindPrincipal(grant);
    await binding.request("voicewake.get", {});
    const source = expectDefined(retained, "source captured by real ingress RPC");
    expect(source.authority.recoverySnapshot?.sourceIngress).toBe("principal");
    return source;
  } catch (error) {
    retained?.release();
    lifetime.abort();
    throw error;
  } finally {
    observe.mockRestore();
  }
}

export function principalGatewayPolicy(
  allowlisted = false,
): NonNullable<OpenClawConfig["gateway"]> {
  return {
    roles: {
      default: "writer",
      definitions: {
        writer: {
          scopes: ["operator.read", "operator.write"],
          agents: "*",
          sessions: { others: "none" },
        },
      },
    },
    auth: {
      mode: "trusted-proxy",
      token: "principal-policy-test-token",
      trustedProxy: {
        userHeader: "cf-access-authenticated-user-email",
        requiredHeaders: ["cf-access-jwt-assertion"],
        ...(allowlisted ? { allowUsers: ["scheduled-operator@example.test"] } : {}),
      },
    },
  };
}

function principalIngressFactory(
  context: GatewayRequestContext,
  signal: AbortSignal,
  pluginId: string,
) {
  const getConfig = () => context.getCommittedRuntimeConfig?.() ?? context.getRuntimeConfig();
  return createGatewayControlUiIngressFactory({
    pluginId,
    signal,
    assertCurrent: () => signal.throwIfAborted(),
    host: {
      signal,
      admissionSignal: signal,
      controlUiBasePath: "",
      getRuntimeConfig: getConfig,
      getResolvedAuth: () => resolveGatewayAuthForConfig({ config: getConfig(), env: {} }),
      resolveGatewayContext: () => context,
      handleRequest: async () => {
        throw new Error("This proof uses principal RPC, not HTTP presentation.");
      },
      handleSandboxRequest: async () => {
        throw new Error("This proof uses principal RPC, not sandbox presentation.");
      },
      handleUpgrade: async () => {
        throw new Error("This proof uses principal RPC, not WebSocket presentation.");
      },
    },
  });
}
