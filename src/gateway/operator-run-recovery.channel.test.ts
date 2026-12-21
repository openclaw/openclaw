import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import { captureScheduledOperatorSource } from "../agents/operator-run-recovery-source.js";
import { getCommandOwnerAuthority } from "../auto-reply/command-owner-authority.js";
import { prepareInternalGetReplyOptions } from "../auto-reply/reply/get-reply.types.js";
import {
  captureSessionEventTargetForHost,
  prepareSessionEventTargetForHost,
  readSessionEventTargetScheduledRequester,
} from "../auto-reply/reply/session-event-target.js";
import { withAdminIngress } from "../channels/message-access/operator-authority.test-support.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { readCronOperatorSnapshot } from "../cron/operator-source-snapshot.js";
import { GatewayOperatorAccessUnavailableError } from "../infra/operator-authority-error.js";
import { resolvePendingInputEndCause } from "../sessions/user-turn-transcript-processing.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { changeCanonicalUserChannelIdentity } from "../state/user-channel-identity-operations.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { admitScheduledRequesterGrant } from "./operator-admission.js";
import {
  decodeQueuedOperatorRecoverySource,
  decodeGatewayOperatorRecoverySource,
} from "./operator-run-recovery-source.codec.js";
import { captureQueuedOperatorRecoverySource } from "./operator-run-recovery-source.js";
import {
  restoreGatewayQueuedOperatorRecovery,
  restoreScheduledAutomationOperator,
} from "./operator-run-recovery.js";

it("preserves temporary linked requester unavailability only when recovering a script wake", () =>
  withAdminIngress(async ({ admins, activatePolicy, cfg }) => {
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    const { profile, identity } = expectDefined(admins[0], "linked requester");
    const roles = expectDefined(cfg.gateway?.roles, "linked requester roles");
    const admin = expectDefined(roles.definitions?.admin, "linked requester role");
    await activatePolicy({
      roles: {
        ...roles,
        definitions: {
          ...roles.definitions,
          admin: { ...admin, accessPolicyPlugin: "unavailable-test-policy" },
        },
      },
    });
    setRuntimeConfigSnapshot(cfg);
    const sessionKey = "agent:main:discord:channel:script-wake";
    await replaceSessionEntry({ sessionKey }, { sessionId: "script-wake", updatedAt: 1 });
    const requester = {
      kind: "channel",
      profileId: profile.id,
      requester: {
        version: 1,
        channel: identity.channelId,
        accountId: identity.accountId,
        senderId: identity.senderId,
      },
    } as const;
    await expect(admitScheduledRequesterGrant(cfg, "main", requester)).rejects.toMatchObject({
      refusal: "access-check-unavailable",
    });
    const capture = () =>
      captureSessionEventTargetForHost("main", sessionKey, { scheduledRequester: requester });
    const live = await capture();
    const lease = await prepareSessionEventTargetForHost(live);
    try {
      expect(readSessionEventTargetScheduledRequester(live)?.grant).toBeUndefined();
    } finally {
      lease.release();
    }
    const recovered = await capture();
    await expect(
      prepareSessionEventTargetForHost(recovered, { recoveringScriptWake: true }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof GatewayOperatorAccessUnavailableError &&
        resolvePendingInputEndCause(undefined, error) === undefined,
    );
    await activatePolicy({ roles });
    setRuntimeConfigSnapshot(cfg);
    const retried = await prepareSessionEventTargetForHost(recovered, {
      recoveringScriptWake: true,
    });
    try {
      expect(readSessionEventTargetScheduledRequester(recovered)?.gatewayAccessGrant).toBeNull();
    } finally {
      retried.release();
    }
  }));

it.each([
  ["queued", "unlink"],
  ["queued", "reassign"],
  ["scheduled", "unlink"],
  ["scheduled", "reassign"],
] as const)(
  "recovers a persisted %s channel member and fences final I/O after %s",
  (kind, change) =>
    withAdminIngress(async ({ admins, context, gateway, retire, state }) => {
      const member = expectDefined(admins[0], "linked member");
      setUserProfileRole(member.profile.id, "member");
      const turn = await context(member.identity.senderId);
      expect(getCommandOwnerAuthority(turn)?.operatorAuthority).toBeUndefined();
      const original = expectDefined(
        prepareInternalGetReplyOptions(undefined, turn)?.operatorAuthority,
        "verified channel member authority",
      );
      const queuedPath = path.join(state.stateDir, "queued-member.json");
      const captured = expectDefined(
        kind === "scheduled"
          ? captureScheduledOperatorSource({
              authority: original,
              agentId: "main",
              sessionKey: turn.SessionKey!,
              entry: { sessionId: "queued-member-session", updatedAt: 1 },
              sourceRunId: "member-create",
            })
          : captureQueuedOperatorRecoverySource(original),
        "captured channel member source",
      );
      expect(captured.kind).toBe("channel");
      if (kind === "scheduled") {
        expect(
          readCronOperatorSnapshot({
            operatorSource: {
              source: decodeGatewayOperatorRecoverySource(captured),
              executionRevision: "test",
            },
          }),
        ).toBeUndefined();
      }
      await writeFile(queuedPath, JSON.stringify(captured));
      retire();
      await closeOpenClawStateDatabaseByPathAsync(resolveOpenClawStateSqlitePath(state.env));
      const stored: unknown = JSON.parse(await readFile(queuedPath, "utf8"));
      const restore = () =>
        kind === "scheduled"
          ? (() => {
              const source = decodeGatewayOperatorRecoverySource(stored);
              return restoreScheduledAutomationOperator({
                source:
                  source.kind === "channel"
                    ? { kind: "channel", snapshot: source.snapshot }
                    : { kind: "gateway", snapshot: source.snapshot },
                agentId: source.agentId,
                context: gateway,
                assertCurrent: () => {},
              });
            })()
          : restoreGatewayQueuedOperatorRecovery({
              source: decodeQueuedOperatorRecoverySource(stored),
              context: gateway,
              assertCurrent: () => {},
            });
      const restored = await restore();
      try {
        expect(restored.authority).toMatchObject({
          profileId: member.profile.id,
          scopes: ["operator.read", "operator.write"],
        });
        await changeCanonicalUserChannelIdentity("unlink", member.profile.id, member.identity);
        if (change === "reassign") {
          const other = expectDefined(admins[1], "replacement owner");
          await changeCanonicalUserChannelIdentity("link", other.profile.id, member.identity);
        }
        await expect(restore()).rejects.toSatisfy(
          (error: unknown) => resolvePendingInputEndCause(undefined, error) === "revoked",
        );
      } finally {
        restored.release();
      }
    }),
);

it("refuses a scheduled channel source after its cron scope is removed", async () => {
  await withAdminIngress(async ({ admins, context, gateway, activatePolicy }) => {
    const member = expectDefined(admins[0], "linked member");
    setUserProfileRole(member.profile.id, "member");
    const turn = await context(member.identity.senderId);
    const original = expectDefined(
      prepareInternalGetReplyOptions(undefined, turn)?.operatorAuthority,
      "verified channel member authority",
    );
    const captured = expectDefined(
      captureScheduledOperatorSource({
        authority: original,
        agentId: "main",
        sessionKey: turn.SessionKey!,
        entry: { sessionId: "member-session", updatedAt: 1 },
        sourceRunId: "member-create",
      }),
      "captured source",
    );
    if (captured.kind !== "channel") {
      throw new Error("Expected the authenticated channel source");
    }
    const restore = () =>
      restoreScheduledAutomationOperator({
        source: { kind: "channel", snapshot: captured.snapshot },
        agentId: "main",
        context: gateway,
        assertCurrent: () => {},
      });
    const admitted = await restore();
    admitted.release();
    await activatePolicy({
      roles: {
        default: "member",
        definitions: {
          admin: { scopes: ["operator.admin"], agents: "*", sessions: { others: "write" } },
          member: { scopes: ["operator.read"], agents: "*", sessions: { others: "view" } },
        },
      },
    });
    await expect(restore()).rejects.toThrow();
  });
});
