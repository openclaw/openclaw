import type { OperatorRunRecoverySnapshot } from "../gateway/operator-run-recovery-source.codec.js";
import type { CronStreamSandboxTarget } from "./stream-sandbox-target.js";

export function makeCronStreamSandboxTarget(
  overrides: Partial<CronStreamSandboxTarget> = {},
): CronStreamSandboxTarget {
  return {
    version: 1,
    backendId: "docker",
    agentId: "main",
    sessionKey: "agent:main:watcher",
    sessionId: "creator-session",
    lifecycleRevision: "creator-generation",
    scopeKey: "agent:main:watcher",
    workspaceDir: "/sandbox/workspace",
    agentWorkspaceDir: "/agent/workspace",
    workspaceAccess: "rw",
    containerWorkdir: "/workspace",
    configLabel: "sandbox-config-v1",
    operatorSource: { kind: "gateway", snapshot: makeCronStreamOperatorSnapshot() },
    ...overrides,
  };
}

type HandshakeSnapshot = Extract<OperatorRunRecoverySnapshot, { authPolicy: unknown }>;

export function makeCronStreamOperatorSnapshot(
  overrides: Partial<HandshakeSnapshot> = {},
): HandshakeSnapshot {
  return {
    profileId: "profile-ada",
    scopes: ["operator.write"],
    assignedRole: null,
    githubLogin: null,
    grant: null,
    aliasBindingIds: [],
    authPolicy: {
      generation: "",
      grantGeneration: "fixture",
      role: "operator",
      authMethod: "trusted-proxy",
      verifiedIdentity: "sandbox-stream@example.test",
    },
    controlUiAdmin: false,
    localOperator: false,
    sourceIngress: "control-ui",
    ...overrides,
  };
}
