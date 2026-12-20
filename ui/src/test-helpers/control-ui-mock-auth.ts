import type { HelloOk } from "@openclaw/gateway-protocol";

export type ControlUiMockAuth = {
  deviceToken?: string | null;
  authMethod?: HelloOk["auth"]["method"];
  authMode?: HelloOk["snapshot"]["authMode"] | null;
  operatorScopes?: string[];
  roleAllowsAdmin?: boolean;
  operatorSessionCap?: HelloOk["auth"]["sessionCap"] | null;
  profileActivityViewerId?: string | null;
  omitConnectHelloAuth?: boolean;
};

export function normalizeControlUiMockAuth(scenario: ControlUiMockAuth) {
  return {
    deviceToken:
      scenario.deviceToken === null ? null : scenario.deviceToken?.trim() || "e2e-device-token",
    authMethod: scenario.authMethod ?? "token",
    authMode: scenario.authMode ?? null,
    omitConnectHelloAuth: scenario.omitConnectHelloAuth ?? false,
    operatorSessionCap: scenario.operatorSessionCap ?? null,
    profileActivityViewerId: scenario.profileActivityViewerId,
    roleAllowsAdmin: scenario.roleAllowsAdmin ?? true,
    operatorRolePolicy: {
      roleAllowsAdmin: scenario.roleAllowsAdmin ?? true,
      ...(scenario.operatorSessionCap ? { sessionCap: scenario.operatorSessionCap } : {}),
      ...(scenario.profileActivityViewerId !== undefined
        ? { profileActivityViewerId: scenario.profileActivityViewerId }
        : {}),
    },
    operatorScopes: scenario.operatorScopes ?? [
      "operator.admin",
      "operator.read",
      "operator.write",
      "operator.approvals",
      "operator.pairing",
    ],
  };
}
