import { describe, expect, it } from "vitest";
import { prepareChannelRunAdmission } from "../../auto-reply/reply/channel-run-admission.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  decideSessionExecutionGrant,
  readPolicyPermissionCeiling,
  readRunExecutionGrant,
} from "../admitted-run-context.js";
import { prepareAgentCommandExecutionIdentity } from "../agent-command-execution-identity.js";
import { prepareRunSessionPermissionPolicy } from "../session-permission-policy.js";
import { resolveSandboxRuntimeStatusAsync } from "./runtime-status.js";

const sessionKey = "agent:main:main";
const peerKey = "agent:main:telegram:default:direct:guest-peer";

it.each([
  {
    mode: "off" as const,
    sandbox: "required" as const,
    expected: {
      sandboxed: true,
      sandboxRequired: true,
      isolationSubject: { kind: "profile", profileId: "guest" },
    },
  },
  {
    mode: "off" as const,
    sandbox: undefined,
    expected: { sandboxed: false, sandboxRequired: false },
  },
  {
    mode: "non-main" as const,
    sandbox: undefined,
    expected: { sandboxed: true, sandboxRequired: false },
  },
])(
  "classifies a peer key over a $sandbox session in mode $mode",
  async ({ mode, sandbox, expected }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg: OpenClawConfig = { agents: { defaults: { sandbox: { mode } } } };
      setRuntimeConfigSnapshot(cfg);
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey },
        {
          sessionId: "main-session",
          updatedAt: 1,
          ...(sandbox ? { sandbox } : {}),
          createdActor: { type: "human", source: "profile", id: "guest" },
        },
      );
      expect(
        await resolveSandboxRuntimeStatusAsync({
          cfg,
          agentId: "main",
          sessionKey,
          classificationSessionKey: peerKey,
        }),
      ).toMatchObject(expected);
    });
  },
);

const permissionCells = [
  { permissionMode: undefined, sessionRoot: undefined },
  { permissionMode: "read-only", sessionRoot: undefined },
  { permissionMode: "guarded", sessionRoot: "/srv/project" },
  { permissionMode: "workspace", sessionRoot: "/srv/project" },
  { permissionMode: "full", sessionRoot: "/srv/project" },
] as const;

const admissionEntries = {
  "agent command": (entry: (typeof permissionCells)[number]) =>
    prepareAgentCommandExecutionIdentity({
      opts: { message: "hi" },
      prepared: {
        cfg: {},
        runId: "run-agent-command",
        sessionAgentId: "main",
        sessionId: "session",
        sessionEntry: { sessionId: "session", updatedAt: 1, ...entry },
      },
      ingress: { kind: "system", boundary: "test", state: "present" },
      lifecycleGeneration: "generation",
    }),
  "channel reply": (entry: (typeof permissionCells)[number]) =>
    prepareChannelRunAdmission({
      cfg: {},
      runId: "run-channel-reply",
      agentId: "main",
      ingressKind: "channel",
      boundary: "test",
      executionGrant: decideSessionExecutionGrant(entry),
    }),
};

describe.each(Object.entries(admissionEntries))("%s admission", (_entry, prepare) => {
  it.each(permissionCells)(
    "fixes mode $permissionMode and root $sessionRoot on the admitted run",
    async (cell) => {
      const prepared = prepare(cell);
      try {
        const admitted = await prepared.admit("embedded");
        expect(readRunExecutionGrant({ preparedRunAdmission: prepared })).toEqual(cell);
        expect(readRunExecutionGrant({ admittedRunContext: admitted })).toEqual(cell);
      } finally {
        prepared.close();
      }
    },
  );
});

it.each([
  { sender: "read-only", target: undefined, ceiling: "read-only" },
  { sender: "read-only", target: "full", ceiling: "read-only" },
  { sender: "workspace", target: "full", ceiling: "workspace" },
  { sender: "guarded", target: "full", ceiling: "guarded" },
  { sender: "guarded", target: "workspace", ceiling: "guarded" },
  { sender: "workspace", target: "workspace", ceiling: undefined },
  { sender: "guarded", target: "guarded", ceiling: undefined },
  { sender: "workspace", target: "read-only", ceiling: undefined },
  { sender: "read-only", target: "read-only", ceiling: undefined },
  { sender: "full", target: "read-only", ceiling: undefined },
  { sender: undefined, target: "full", ceiling: undefined },
] as const)(
  "runs a $sender sender's request in a $target target under ceiling $ceiling",
  async ({ sender, target, ceiling }) => {
    const grant = decideSessionExecutionGrant({
      permissionMode: target,
      senderPermissionMode: sender,
    });
    expect(grant.permissionMode).toBe(target);
    expect(grant.permissionCeiling).toBe(ceiling);
    // Calls run under the sender's own mode; the prompt keeps the target's.
    const policy = await prepareRunSessionPermissionPolicy({
      root: "/workspace",
      mode: target,
      permissionCeiling: readPolicyPermissionCeiling({ executionGrant: grant }),
      agentId: "main",
      sandboxAvailable: false,
    });
    const callMode = { "read-only": target, workspace: "guarded", guarded: "guarded" } as const;
    expect(policy?.mode).toBe(ceiling ? callMode[ceiling] : target);
  },
);
