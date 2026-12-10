import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { ensureUserProfilesSchema } from "../../state/user-profiles-schema.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { agentWaitHandler } from "../server-methods/agent.js";
import { createGatewayRequestContext } from "../server-request-context.js";
import { makeContextParams } from "../server-request-context.test-support.js";
import { roleClient, rolePolicyConfig } from "../session-sharing.test-utils.js";
import { setGatewayDedupeEntry } from "./agent-job.js";

it("returns a completed run's payloads only to a caller that can read the session's history", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = rolePolicyConfig();
    setRuntimeConfigSnapshot(cfg);
    ensureUserProfilesSchema({});
    const catalog = await prepareUserProfileCatalog();
    using _ = { [Symbol.dispose]: catalog.release };
    const owner = roleClient("none", "payloads-owner");
    // A writer of others' sessions passes agent.wait's run check, but cannot read a draft session
    // someone else created.
    const other = roleClient("write", "payloads-other");
    const session = {
      sessionKey: "agent:main:payloads-draft",
      sessionId: "payloads-draft-session",
      agentId: "main",
      lifecycleGeneration: getAgentEventLifecycleGeneration(),
    };
    await upsertSessionEntryCore(
      { agentId: session.agentId, sessionKey: session.sessionKey },
      {
        sessionId: session.sessionId,
        updatedAt: Date.now(),
        visibility: "draft",
        createdActor: {
          type: "human",
          source: "profile",
          id: expectDefined(owner.authenticatedUserProfile, "owner profile").profileId,
        },
      },
    );
    const context = createGatewayRequestContext(makeContextParams());
    context.getRuntimeConfig = () => cfg;
    const runId = "payloads-run";
    setGatewayDedupeEntry({
      dedupe: new Map(),
      key: `agent:${runId}`,
      entry: {
        ts: Date.now(),
        ok: true,
        payload: { runId, status: "ok", result: { payloads: [{ text: "Draft reply." }] } },
      },
      session,
    });
    const wait = async (client: typeof owner) => {
      const respond = vi.fn();
      await agentWaitHandler({
        req: { type: "req", id: runId, method: "agent.wait" },
        params: { runId, timeoutMs: 0 },
        respond,
        context,
        client,
        isWebchatConnect: () => true,
      });
      return respond.mock.calls[0];
    };

    const [ownerOk, ownerResult] = expectDefined(await wait(owner), "owner reply");
    expect(ownerOk).toBe(true);
    expect(ownerResult).toMatchObject({ status: "ok", payloads: [{ text: "Draft reply." }] });

    const [otherOk, otherResult] = expectDefined(await wait(other), "other reply");
    expect(otherOk).toBe(true);
    expect(otherResult).toMatchObject({ status: "ok" });
    expect(otherResult.payloads).toBeUndefined();

    // A readable session that replaces the draft at the same key does not open the draft's reply.
    await upsertSessionEntryCore(
      { agentId: session.agentId, sessionKey: session.sessionKey },
      { sessionId: "payloads-replacement-session", updatedAt: Date.now(), visibility: "shared" },
    );
    const [, replacedResult] = expectDefined(await wait(other), "reply after replacement");
    expect(replacedResult).toMatchObject({ status: "ok" });
    expect(replacedResult.payloads).toBeUndefined();
  });
});
