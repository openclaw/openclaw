import "../../auth-profiles/external-auth.test-support.js";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { getProviderRequestAuth } from "../../../plugins/provider-auth-authority.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import * as refreshFence from "../../auth-profiles/oauth-refresh-fence.js";
import { loadPersistedAuthProfileStore } from "../../auth-profiles/persisted.js";
import * as modelAuth from "../../model-auth.js";
import {
  profileId,
  provider,
  withRequestFixture,
} from "./auth-controller.request-auth.test-support.js";
import { createRetryController } from "./failover-retry-controller.test-support.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

type Fixture = Parameters<Parameters<typeof withRequestFixture>[0]>[0];
type Outcome = { auth: { apiKey: string; assertCurrent(): void } } | { error: unknown };

function resolveCurrentProfile(fixture: Fixture) {
  return modelAuth.getApiKeyForModelCore({
    model: fixture.authState.models.effective,
    cfg: { plugins: { enabled: false } },
    profileId,
    lockedProfile: true,
    allowAuthProfileFallback: false,
    agentDir: fixture.agentDir,
  });
}

// A peer run sharing this account claims the refresh and holds its durable pending fence until
// `release`; `settle` is the refresh result the peer then publishes.
async function holdPeerRefresh(
  fixture: Fixture,
  settle = fixture.refresh.getMockImplementation()!,
  release = createDeferredCore(),
  beforeEnter?: Promise<void>,
) {
  const entered = createDeferredCore();
  fixture.refresh.mockImplementationOnce(async (credential) => {
    await beforeEnter;
    entered.resolve();
    await release.promise;
    return settle(credential);
  });
  vi.setSystemTime(fixture.credential.expires + 1);
  const peer = resolveCurrentProfile(fixture).catch((error: unknown) => ({ error }));
  await entered.promise;
  return { peer, release: () => release.resolve() };
}

// Callers initialize the controller first; a second initialization would queue on the peer's lock.
function requestAuth(fixture: Fixture): Promise<Outcome> {
  const capability = getProviderRequestAuth(fixture.authState.models.effective);
  if (!capability) {
    throw new Error("Missing request auth");
  }
  return capability.resolve({}).then(
    (auth) => ({ auth }),
    (error: unknown) => ({ error }),
  );
}

it("waits for a peer run's in-flight OAuth refresh instead of failing the request as unavailable", async () => {
  await withRequestFixture(async (fixture) => {
    await fixture.controller.initializeAuthProfile();
    const { peer, release } = await holdPeerRefresh(fixture);
    const outcome = requestAuth(fixture);
    await delay(50);
    release();
    await expect(peer).resolves.toMatchObject({ apiKey: "synthetic-access-after" });
    await expect(outcome).resolves.toMatchObject({ auth: { apiKey: "synthetic-access-after" } });
    expect(fixture.refresh).toHaveBeenCalledOnce();
  });
});

function createUsageRetry(fixture: Fixture) {
  return createRetryController({
    agentDir: fixture.agentDir,
    runtime: {
      provider,
      profileFailureStore: fixture.authStore,
      getApiKeyInfo: () => fixture.authState.apiKeyInfo,
    },
  });
}

it.each([false, true])(
  "attributes a child OAuth rejection (newer shared credential: %s)",
  async (newer) => {
    await withRequestFixture(
      async (fixture) => {
        const writeShared = (expires: number) =>
          fixture.state.writeAuthProfiles({
            version: 1,
            profiles: {
              [profileId]: { ...fixture.credential, access: "synthetic-shared", expires },
            },
          });
        await writeShared(fixture.credential.expires);
        await fixture.controller.initializeAuthProfile();
        await expect(requestAuth(fixture)).resolves.toMatchObject({
          auth: { apiKey: fixture.credential.access },
        });
        const retry = createUsageRetry(fixture);
        retry.observeAttempt({});
        if (newer) {
          await writeShared(fixture.credential.expires + 3_600_000);
          await expect(resolveCurrentProfile(fixture)).resolves.toMatchObject({
            apiKey: "synthetic-shared",
          });
        }
        await retry.maybeMarkAuthProfileFailure({ profileId, reason: "auth" });
        expect(
          loadPersistedAuthProfileStore(fixture.state.agentDir())?.usageStats?.[profileId]
            ?.cooldownReason,
        ).toBe(newer ? undefined : "auth");
      },
      { agentId: "child" },
    );
  },
);

it.each(["pending", "settled"] as const)(
  "attributes a late OAuth rejection while a peer refresh is %s",
  async (phase) => {
    await withRequestFixture(async (fixture) => {
      const retry = createUsageRetry(fixture);
      const rejectRequest = async () => {
        retry.observeAttempt({});
        await retry.maybeMarkAuthProfileFailure({ profileId, reason: "auth" });
        return loadPersistedAuthProfileStore(fixture.agentDir)?.usageStats?.[profileId]
          ?.cooldownReason;
      };
      await fixture.controller.initializeAuthProfile();
      await expect(requestAuth(fixture)).resolves.toMatchObject({
        auth: { apiKey: "synthetic-access-before" },
      });
      const { peer, release } = await holdPeerRefresh(fixture);
      if (phase === "pending") {
        const observing = createDeferredCore();
        const observe = refreshFence.observeOAuthRefreshFenceSettlement;
        vi.spyOn(refreshFence, "observeOAuthRefreshFenceSettlement").mockImplementation(
          (params) => {
            observing.resolve();
            return observe(params);
          },
        );
        const rejected = rejectRequest();
        try {
          expect
            .soft(
              await Promise.race([
                observing.promise.then(() => "waiting"),
                rejected.then(() => "recorded"),
              ]),
            )
            .toBe("waiting");
          expect
            .soft(
              loadPersistedAuthProfileStore(fixture.agentDir)?.usageStats?.[profileId]
                ?.cooldownReason,
            )
            .toBeUndefined();
        } finally {
          release();
          await peer;
        }
        expect(await rejected).toBeUndefined();
      } else {
        release();
        await peer;
        expect(await rejectRequest()).toBeUndefined();
      }
      await expect(requestAuth(fixture)).resolves.toMatchObject({
        auth: { apiKey: "synthetic-access-after" },
      });
      expect(await rejectRequest()).toBe("auth");
    });
  },
);

it("does not mask a peer refresh that fails while this request waits on it", async () => {
  await withRequestFixture(async (fixture) => {
    await fixture.controller.initializeAuthProfile();
    const { peer, release } = await holdPeerRefresh(fixture, async () => {
      throw new Error("synthetic refresh outage");
    });
    const outcome = requestAuth(fixture);
    await delay(50);
    release();
    await peer;
    // The failed claim stays a terminal fence; the waiting request ends instead of polling on.
    await expect(outcome).resolves.toMatchObject({ error: { code: "MCP_AUTHORIZATION_RETIRED" } });
  });
});

it("rejects a waiting request at closure before the peer refresh settles", async () => {
  await withRequestFixture(async (fixture) => {
    await fixture.controller.initializeAuthProfile();
    const { peer, release } = await holdPeerRefresh(fixture);
    const outcome = requestAuth(fixture);
    await delay(50);
    fixture.controller.stopRuntimeAuthRefreshTimer();
    await expect(outcome).resolves.toMatchObject({
      error: { message: expect.stringMatching(/closed/) },
    });
    release();
    await peer;
  });
});

it("resolves again instead of returning the token read before a peer publication", async () => {
  await withRequestFixture(async (fixture) => {
    await fixture.controller.initializeAuthProfile();
    let held: Awaited<ReturnType<typeof holdPeerRefresh>> | undefined;
    const lookup = modelAuth.getApiKeyForModelCore;
    const spy = vi.spyOn(modelAuth, "getApiKeyForModelCore");
    spy.mockImplementationOnce(async (params) => {
      const resolved = await lookup(params);
      held = await holdPeerRefresh(fixture);
      setTimeout(() => held?.release(), 50);
      return resolved;
    });
    const result = await requestAuth(fixture);
    await held?.peer;
    expect(result).toMatchObject({ auth: { apiKey: "synthetic-access-after" } });
    // Two request lookups around the peer's publication, plus the peer's own lookup.
    expect(spy).toHaveBeenCalledTimes(3);
  });
});

it.each([false, true])(
  "bounds peer refresh at the run deadline (preparing=%s)",
  async (preparing) => {
    // Date is frozen by the fixture, so every auth step gets the same one-second real budget.
    const getDeadline = () => ({ kind: "bounded" as const, deadlineAtMs: Date.now() + 1_000 });
    await withRequestFixture(
      async (fixture) => {
        await fixture.controller.initializeAuthProfile();
        let held: Awaited<ReturnType<typeof holdPeerRefresh>> | undefined;
        const peerAdmission = createDeferredCore();
        const beforeEnter = preparing ? peerAdmission.promise : undefined;
        const release = createDeferredCore();
        const lookup = modelAuth.getApiKeyForModelCore;
        vi.spyOn(modelAuth, "getApiKeyForModelCore").mockImplementationOnce(async (params) => {
          const resolved = await lookup(params);
          held = await holdPeerRefresh(fixture, undefined, release, beforeEnter);
          return resolved;
        });
        const outcome = requestAuth(fixture);
        try {
          const settledBeforePeer = await Promise.race([
            outcome,
            new Promise((resolve) => {
              setTimeout(() => resolve("still waiting"), 5_000);
            }),
          ]);
          expect(settledBeforePeer).toMatchObject({
            error: { message: expect.stringMatching(/timed out at the run deadline/) },
          });
        } finally {
          peerAdmission.resolve();
          // The auth deadline can settle before holdPeerRefresh returns its cleanup handle.
          release.resolve();
          await held?.peer;
        }
      },
      { getDeadline },
    );
  },
);
