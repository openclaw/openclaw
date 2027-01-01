import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it } from "vitest";
import { prepareInternalGetReplyOptions } from "../auto-reply/reply/get-reply.types.js";
import { admitReplyTurn } from "../auto-reply/reply/reply-turn-admission.js";
import { withAdminIngress } from "../channels/message-access/operator-authority.test-support.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import type { GatewayOperatorRoleDefinition } from "../config/types.gateway.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { OperatorRefusalError } from "./operator-refusal.js";
import { captureQueuedOperatorRecoverySource } from "./operator-run-recovery-source.js";
import {
  admitPluginCommandRequester,
  captureGatewayOperatorContinuation,
  restoreGatewayOperatorSource,
  restoreGatewayQueuedOperatorRecovery,
  restoreScheduledAutomationOperator,
  restoreTalkConsultOperator,
  restoreWorkerProvisionOperator,
} from "./operator-run-recovery.js";
import {
  pairedOperator,
  persistDevices,
  recoveryFixture,
  type RecoveryFixture,
} from "./operator-run-recovery.test-support.js";

const scope = (scopes: GatewayOperatorRoleDefinition["scopes"]): GatewayOperatorRoleDefinition => ({
  scopes,
  agents: "*",
  sessions: { others: "none" },
});
const roles = {
  default: "reader",
  definitions: {
    writer: scope(["operator.read", "operator.write"]),
    sandboxWriter: { ...scope(["operator.read", "operator.write"]), sandbox: "required" },
    reader: scope(["operator.read"]),
    scheduler: scope(["operator.cron"]),
    talker: scope(["operator.read", "operator.talk"]),
  },
} satisfies NonNullable<NonNullable<OpenClawConfig["gateway"]>["roles"]>;
type Role = keyof typeof roles.definitions;
type Start = (
  fixture: RecoveryFixture,
) => Promise<{ authority: { scopes: readonly string[] }; release: () => void }>;

const queued = (fixture: RecoveryFixture) =>
  ({
    source: { kind: "gateway", snapshot: fixture.snapshot },
    agentId: fixture.target.agentId,
    context: fixture.context,
    assertCurrent: () => {},
  }) as const;
const chatStart: Start = (fixture) => restoreGatewayQueuedOperatorRecovery(queued(fixture));
const automationStart: Start = (fixture) => restoreScheduledAutomationOperator(queued(fixture));

const chatKinds: Array<[string, Start]> = [
  [
    "queued chat, /followup, collected batch and Goal successor",
    (fixture) =>
      restoreGatewayQueuedOperatorRecovery({
        ...queued(fixture),
        source: captureQueuedOperatorRecoverySource(fixture.sourceAuthority),
        liveAuthority: fixture.sourceAuthority,
      }),
  ],
  ["restart replay of a queued chat input", chatStart],
  [
    "plugin service session work accepted in a chat turn",
    (fixture) =>
      restoreGatewayOperatorSource({
        snapshot: fixture.snapshot,
        agentId: fixture.target.agentId,
        context: fixture.context,
        assertCurrent: () => {},
      }),
  ],
];

async function withRequester(
  email: string,
  role: Role,
  run: (fixture: RecoveryFixture, setRole: (next: Role) => void) => Promise<void>,
) {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const profile = ensureProfileForEmail(email);
    setUserProfileRole(profile.id, role);
    const fixture = await recoveryFixture(state.stateDir, profile.id, {
      config: { gateway: { roles } },
      scopes: [...roles.definitions[role].scopes],
    });
    await run(fixture, (next) => setUserProfileRole(profile.id, next));
  });
}

describe("scheduled plugin command requester", () => {
  const commandStart: Start = (fixture) => admitPluginCommandRequester(queued(fixture));

  it("keeps running after its device is removed and stops once the person may not run it", () =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const email = "plugin-command@example.test";
      const profile = ensureProfileForEmail(email);
      setUserProfileRole(profile.id, "scheduler");
      const signIn = (allowUsers: string[]): OpenClawConfig => ({
        gateway: {
          roles,
          auth: { mode: "trusted-proxy", trustedProxy: { userHeader: "x-user", allowUsers } },
        },
      });
      const fixture = await recoveryFixture(stateDir, profile.id, {
        config: signIn([email]),
        device: pairedOperator(),
        scopes: ["operator.cron"],
      });
      persistDevices(stateDir, [], "both");
      await expect(automationStart(fixture)).rejects.toThrow(OperatorRefusalError);
      const admitted = await commandStart(fixture);
      expect(admitted.authority.scopes).toEqual(["operator.cron"]);
      admitted.release();

      setUserProfileRole(profile.id, "writer");
      (await commandStart(fixture)).release();
      setUserProfileRole(profile.id, "reader");
      await expect(commandStart(fixture)).rejects.toMatchObject({ refusal: "role-denies" });

      setUserProfileRole(profile.id, "scheduler");
      fixture.setConfig(signIn(["someone-else@example.test"]));
      await expect(commandStart(fixture)).rejects.toMatchObject({
        refusal: "requester-access-ended",
      });
    }));

  it("keeps the permissions it was scheduled with on a Gateway without roles", () =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      const profile = ensureProfileForEmail("plugin-command@example.test");
      const fixture = await recoveryFixture(stateDir, profile.id, {
        device: pairedOperator(),
        scopes: ["operator.read", "operator.cron"],
      });
      persistDevices(stateDir, [], "both");
      const admitted = await commandStart(fixture);
      expect(admitted.authority.scopes.toSorted()).toEqual(["operator.cron", "operator.read"]);
      admitted.release();
    }));
});

describe("saved requester start grant", () => {
  it.each(
    chatKinds.flatMap(([kind, start]) => [
      [kind, "reader", start] as const,
      [kind, "scheduler", start] as const,
      [kind, "talker", start] as const,
    ]),
  )("refuses %s after the writer becomes %s", (_kind, role, start) =>
    withRequester("chat-start@example.test", "writer", async (fixture, setRole) => {
      (await start(fixture)).release();
      setRole(role);
      await expect(start(fixture)).rejects.toThrow(OperatorRefusalError);
    }),
  );

  it("starts a queued Talk consult for a read and talk creator", () =>
    withRequester("talk-start@example.test", "talker", async (fixture, setRole) => {
      const start = () =>
        restoreTalkConsultOperator({
          ...queued(fixture),
          source: captureQueuedOperatorRecoverySource(fixture.sourceAuthority),
          liveAuthority: fixture.sourceAuthority,
        });
      const admitted = await start();
      expect(admitted.authority.scopes).toEqual(["operator.read", "operator.talk"]);
      admitted.release();
      setRole("reader");
      await expect(start()).rejects.toThrow(OperatorRefusalError);
    }));

  it("admits cron agent turn and script for a cron-only creator", () =>
    withRequester("cron-creator@example.test", "scheduler", async (fixture) => {
      const admitted = await automationStart(fixture);
      try {
        expect(admitted.authority.scopes).toEqual(["operator.cron"]);
      } finally {
        admitted.release();
      }
    }));

  it("requires the live host-operation grant before a fresh allocation or command", () =>
    withRequester("host-start@example.test", "writer", async (fixture, setRole) => {
      const allocation = () =>
        restoreWorkerProvisionOperator({ ...queued(fixture), committed: false });
      const command = () =>
        restoreScheduledAutomationOperator({ ...queued(fixture), executionHost: "gateway" });
      (await allocation()).release();
      (await command()).release();
      setRole("scheduler");
      await expect(allocation()).rejects.toThrow(OperatorRefusalError);
      await expect(command()).rejects.toThrow(OperatorRefusalError);
      (await restoreWorkerProvisionOperator({ ...queued(fixture), committed: true })).release();
    }));

  it("refuses host commands when the requester now requires a sandbox", () =>
    withRequester("host-sandbox@example.test", "writer", async (fixture, setRole) => {
      const command = () =>
        restoreScheduledAutomationOperator({ ...queued(fixture), executionHost: "gateway" });
      (await command()).release();
      setRole("sandboxWriter");
      await expect(command()).rejects.toMatchObject({
        refusal: "automation-host-sandbox-required",
      });
      const scheduled = await automationStart(fixture);
      try {
        expect(scheduled.authority.scopes).toEqual(["operator.read", "operator.write"]);
      } finally {
        scheduled.release();
      }
    }));

  it("refuses cron agent turn, command and script after its creator becomes read-only", () =>
    withRequester("automation-reader@example.test", "writer", async (fixture, setRole) => {
      (await automationStart(fixture)).release();
      setRole("reader");
      await expect(automationStart(fixture)).rejects.toThrow(OperatorRefusalError);
    }));

  it("keeps the occurrence origin when a queued completion re-admits its requester", () =>
    withRequester("completion@example.test", "writer", async (fixture) => {
      const scheduled = await restoreScheduledAutomationOperator(queued(fixture));
      try {
        const completion = await restoreGatewayQueuedOperatorRecovery({
          ...queued(fixture),
          source: captureQueuedOperatorRecoverySource(scheduled.authority),
          liveAuthority: scheduled.authority,
        });
        try {
          expect(completion.authority.originStartGrant).toBe("operator.cron");
          expect(completion.authority.scopes).toEqual(scheduled.authority.scopes);
        } finally {
          completion.release();
        }
        const chat = await restoreGatewayQueuedOperatorRecovery(queued(fixture));
        try {
          expect(chat.authority.originStartGrant).toBeUndefined();
        } finally {
          chat.release();
        }
      } finally {
        scheduled.release();
      }
    }));

  it("keeps an in-run continuation of a requester made read-only", () =>
    withRequester("continuation@example.test", "writer", async (fixture, setRole) => {
      setRole("reader");
      const continuation = expectDefined(
        await captureGatewayOperatorContinuation({
          client: {
            ...fixture.client,
            internal: { ...fixture.client.internal, operatorRunAuthority: fixture.sourceAuthority },
          },
          context: fixture.context,
          agentId: fixture.target.agentId,
        }),
        "in-run continuation",
      );
      try {
        expect(continuation.authority.scopes).toEqual(["operator.read"]);
      } finally {
        continuation.release();
      }
    }));

  it("keeps a queued message from a read-only channel sender", () =>
    withAdminIngress(async ({ admins, activatePolicy, cfg, context, gateway }) => {
      const member = expectDefined(admins[0], "linked member");
      const channelRoles = expectDefined(cfg.gateway?.roles, "configured channel roles");
      await activatePolicy({
        roles: {
          ...channelRoles,
          definitions: {
            ...channelRoles.definitions,
            viewer: { scopes: ["operator.read"], agents: "*", sessions: { others: "view" } },
          },
        },
      });
      setUserProfileRole(member.profile.id, "viewer");
      const original = expectDefined(
        prepareInternalGetReplyOptions(undefined, await context(member.identity.senderId))
          ?.operatorAuthority,
        "verified channel sender authority",
      );
      const restored = await restoreGatewayQueuedOperatorRecovery({
        source: captureQueuedOperatorRecoverySource(original),
        context: gateway,
        assertCurrent: () => {},
      });
      try {
        expect(restored.authority.scopes).toEqual(["operator.read"]);
      } finally {
        restored.release();
      }
    }));

  it("admits a linked channel sender only to its allowed agent and sandboxed target", () =>
    withAdminIngress(async ({ admins, activatePolicy, cfg, context }) => {
      const member = expectDefined(admins[0], "linked member");
      const channelRoles = expectDefined(cfg.gateway?.roles, "configured roles");
      await activatePolicy({
        roles: {
          ...channelRoles,
          definitions: {
            ...channelRoles.definitions,
            isolated: {
              scopes: ["operator.write"],
              agents: ["main"],
              sessions: { others: "none" },
              sandbox: "required",
            },
          },
        },
      });
      setUserProfileRole(member.profile.id, "isolated");
      const operatorAuthority = expectDefined(
        prepareInternalGetReplyOptions(undefined, await context(member.identity.senderId))
          ?.operatorAuthority,
        "verified linked channel authority",
      );
      const attempt = async (agentId: string, sandbox?: "required") => {
        const sessionKey = `agent:${agentId}:channel-target-${sandbox ?? "host"}`;
        const sessionId = `${agentId}-${sandbox ?? "host"}`;
        const storePath = resolveSessionStorePathCore(undefined, { agentId });
        await replaceSessionEntry(
          { agentId, sessionKey, storePath },
          {
            sessionId,
            updatedAt: 1,
            ...(sandbox ? { sandbox } : {}),
            createdActor: { type: "human", source: "profile", id: member.profile.id },
          },
        );
        const admitted = await admitReplyTurn({
          agentId,
          sessionKey,
          sessionId,
          storePath,
          expectedSessionId: sessionId,
          kind: "visible",
          resetTriggered: false,
          operatorAuthority,
        });
        if (admitted.status === "owned") {
          admitted.operation.complete();
        }
        return admitted.status;
      };
      await expect(attempt("main")).rejects.toThrow("requires a sandboxed session");
      await expect(attempt("other", "required")).rejects.toThrow("does not include this agent");
      await expect(attempt("main", "required")).resolves.toBe("owned");
    }));
});
