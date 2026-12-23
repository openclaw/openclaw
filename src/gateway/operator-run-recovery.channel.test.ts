import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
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
import { GatewayOperatorAccessUnavailableError } from "../infra/operator-authority-error.js";
import { resolvePendingInputEndCause } from "../sessions/user-turn-transcript-processing.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { changeCanonicalUserChannelIdentity } from "../state/user-channel-identity-operations.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { ensureOpenClawIdUserProfile } from "../state/user-profile-openclaw-id.worker.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { setOpenClawIdMemberAccountLookup } from "./openclaw-id/tunnel-principal.js";
import { admitScheduledRequesterGrant } from "./operator-admission.js";
import { decodeQueuedOperatorRecoverySource } from "./operator-run-recovery-source.codec.js";
import { captureQueuedOperatorRecoverySource } from "./operator-run-recovery-source.js";
import { restoreGatewayQueuedOperatorRecovery } from "./operator-run-recovery.js";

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

it("does not deliver a follow-up for a person whose sign-in ended or cannot be checked", () =>
  withAdminIngress(async ({ cfg }) => {
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    setRuntimeConfigSnapshot({ ...cfg, gateway: { openclawId: { enabled: true } } });
    const { id: profileId } = ensureOpenClawIdUserProfile({ accountId: "acct", email: null }, {});
    const sessionKey = "agent:main:follow-up";
    await replaceSessionEntry({ sessionKey }, { sessionId: "follow-up", updatedAt: 1 });
    const deliver = async () => {
      const target = await captureSessionEventTargetForHost("main", sessionKey, {
        scheduledRequester: { kind: "profile", profileId },
      });
      (await prepareSessionEventTargetForHost(target)).release();
    };
    try {
      await expect(deliver()).rejects.toBeInstanceOf(GatewayOperatorAccessUnavailableError);
      setOpenClawIdMemberAccountLookup((account) => account === "acct");
      await deliver();
      setOpenClawIdMemberAccountLookup(() => false);
      await expect(deliver()).rejects.toMatchObject({ refusal: "sign-in-ended" });
    } finally {
      setOpenClawIdMemberAccountLookup(undefined);
    }
  }));

it.each(["unlink", "reassign"] as const)(
  "refuses persisted channel member recovery after %s",
  (change) =>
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
      await writeFile(queuedPath, JSON.stringify(captureQueuedOperatorRecoverySource(original)));
      retire();
      await closeOpenClawStateDatabaseByPathAsync(resolveOpenClawStateSqlitePath(state.env));
      const source = decodeQueuedOperatorRecoverySource(
        JSON.parse(await readFile(queuedPath, "utf8")),
      );
      const restore = () =>
        restoreGatewayQueuedOperatorRecovery({
          source,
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
