import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import { createTestOperatorAuthority } from "../agents/admitted-run-context.test-support.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import {
  addSessionMember,
  setSessionMemberAccess,
} from "../config/sessions/session-sharing-store.native.js";
import { prepareSessionSourceAuthority } from "../config/sessions/session-source-authority.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { prepareGatewayOperatorSessionRun } from "./operator-session-run.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { prepareSessionPrincipalRunAuthority } from "./session-sharing-authorization-async.js";
import { roleClient, rolePolicyConfig } from "./session-sharing.test-utils.js";

it("follows newly installed command sources while refusing an obsolete prepared source", async () => {
  let current: {
    abortSignal?: AbortSignal;
    assertSourceCurrent?: () => void;
  } = { assertSourceCurrent() {} };
  const run = prepareGatewayOperatorSessionRun({
    authority: createTestOperatorAuthority({
      profileId: "synthetic-operator",
      scopes: ["operator.write"],
    }),
    cfg: {},
    agentId: "main",
    sessionKey: "agent:main:command-source",
    currentSource: () => current,
  });
  const prepared = await prepareSessionSourceAuthority(run.assertCurrent);
  try {
    const revoked = new Error("completion source closed");
    current = {
      assertSourceCurrent() {
        throw revoked;
      },
    };
    expect(() => run.assertCurrent()).toThrow(revoked);
    expect(() => prepared.assertCurrent()).toThrow(
      expect.objectContaining({ code: "SESSION_WORK_START_CHANGED" }),
    );

    const abort = new AbortController();
    const cancelled = new Error("command cancelled");
    current = { ...current, abortSignal: abort.signal };
    abort.abort(cancelled);
    expect(() => run.assertCurrent()).toThrow(cancelled);
    expect(() => prepared.assertCurrent()).toThrow(cancelled);
  } finally {
    await prepared.release?.();
  }
});

it("denies a queued result after send access becomes read-only on the same transcript", async () => {
  await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    const cfg = rolePolicyConfig();
    const policy = expectDefined(cfg.gateway?.roles?.definitions.invited, "invited role");
    policy.sessions.maxInvitedAccess = "send";
    policy.scopes = ["operator.sessions.read", "operator.sessions.write"];
    setRuntimeConfigSnapshot(cfg);
    const profileId = roleClient("invited", "queued-result").authenticatedUserProfile!.profileId;
    const scope = { agentId: "main", sessionKey: "agent:main:queued-result" };
    await upsertSessionEntryCore(scope, {
      sessionId: "same-transcript",
      visibility: "read-only",
      createdActor: { type: "human", source: "profile", id: "creator" },
      updatedAt: 1,
    });
    addSessionMember(scope, { identityId: profileId, addedBy: "creator", access: "send" });
    const authority = createTestOperatorAuthority({
      profileId,
      scopes: ["operator.sessions.read", "operator.sessions.write"],
      readCurrentRoleFacts: () => ({ assignedRole: "invited", policy }),
    });
    const context = createDirectChatContext({ getRuntimeConfig: () => cfg });
    const prepare = () =>
      prepareSessionPrincipalRunAuthority({
        ...scope,
        sessionId: "same-transcript",
        profileId,
        context,
        preserveRecordedSource: true,
        requireCurrentSessionAccess: true,
        restored: { authority, release: () => {} },
      });
    const queued = await prepare();
    try {
      queued.assertCurrent();
      setSessionMemberAccess(scope, { identityId: profileId, access: "read" });
      expect(() => queued.assertCurrent()).toThrow();
      await expect(prepare()).rejects.toThrow();
    } finally {
      queued.release();
    }
  });
});
