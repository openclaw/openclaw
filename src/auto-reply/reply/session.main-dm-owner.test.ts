import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { recordInboundSession } from "../../channels/session.js";
import type { OpenClawConfig } from "../../config/config.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import {
  initSessionState,
  readSessionStore as readSessionStoreFast,
  writeSessionStore as writeSessionStoreFast,
} from "./test/session.test-support.js";
const dirs = useSessionStoreTempDirs(afterAll, "main-dm-owner-");
function makeStorePath() {
  return path.join(dirs.make(), "sessions.json");
}
describe("initSessionState main DM owner pin", () => {
  it("keeps the owner's main route when a non-owner DM shares the pinned main session", async () => {
    const storePath = makeStorePath();
    const cfg = { session: { store: storePath } } as OpenClawConfig;
    const sessionKey = "agent:main:main";
    const ownerRoute = { channel: "slack", to: "user:U1", accountId: "default" };
    await writeSessionStoreFast(storePath, {
      [sessionKey]: {
        sessionId: "sess-main-dm-owner-pin",
        updatedAt: Date.now(),
        deliveryContext: ownerRoute,
      },
    });
    const ctx = {
      Body: "hello from a paired user",
      SessionKey: sessionKey,
      ChatType: "direct",
      Provider: "slack",
      Surface: "slack",
      OriginatingChannel: "slack",
      OriginatingTo: "user:U2",
      From: "slack:U2",
      To: "user:U2",
      AccountId: "default",
    };

    await recordInboundSession({
      storePath,
      sessionKey,
      ctx,
      updateLastRoute: {
        sessionKey,
        channel: "slack",
        to: "user:U2",
        accountId: "default",
        mainDmOwnerPin: { ownerRecipient: "u1", senderRecipient: "u2" },
      },
      onRecordError: (err) => {
        throw err;
      },
    });
    expect(readSessionStoreFast(storePath)[sessionKey]?.deliveryContext).toEqual(ownerRoute);

    const result = await initSessionState({ ctx, cfg, pinnedMainDmRouteSessionKey: sessionKey });
    for (const entry of [result.sessionEntry, readSessionStoreFast(storePath)[sessionKey]]) {
      expect(entry?.deliveryContext).toEqual(ownerRoute);
    }
  });

  it("keeps the owner's main route when a non-owner DM rolls the main session over", async () => {
    const storePath = makeStorePath();
    const sessionKey = "agent:main:main";
    const ownerRoute = { channel: "slack", to: "user:U1", accountId: "default" };
    const staleAt = Date.now() - 2 * 60 * 60 * 1000;
    await writeSessionStoreFast(storePath, {
      [sessionKey]: {
        sessionId: "sess-main-dm-owner-pin-old",
        updatedAt: staleAt,
        sessionStartedAt: staleAt,
        lastInteractionAt: staleAt,
        deliveryContext: ownerRoute,
      },
    });

    const result = await initSessionState({
      cfg: { session: { store: storePath, reset: { mode: "idle", idleMinutes: 1 } } },
      ctx: {
        Body: "hello from a paired user",
        SessionKey: sessionKey,
        ChatType: "direct",
        Provider: "slack",
        OriginatingChannel: "slack",
        OriginatingTo: "user:U2",
        To: "user:U2",
        AccountId: "default",
      },
      pinnedMainDmRouteSessionKey: sessionKey,
    });
    expect(result.isNewSession).toBe(true);
    for (const entry of [result.sessionEntry, readSessionStoreFast(storePath)[sessionKey]]) {
      expect(entry?.deliveryContext).toEqual(ownerRoute);
    }
  });
});
