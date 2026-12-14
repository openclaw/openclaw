import { describe, expect, it, vi } from "vitest";
import {
  PREPARATION_KEY,
  PROJECT_KEY,
  PRESENCE_REPOSITORY,
  presenceDemand,
  usePreparedPoolFixture,
  type PoolOptions,
} from "./prepared-pool.test-support.js";
import { readWorkerProjectSnapshot } from "./project-preparation.js";
import type { RepositoryWorkerProjectSnapshot } from "./repository-project-source.schema.js";

describe("repository prepared worker reserves", () => {
  const fixture = usePreparedPoolFixture();
  it("retains a pinned repository with setup disabled without admission and refuses refill after access loss", async () => {
    const runSetupScript = false;
    const repository: RepositoryWorkerProjectSnapshot = {
      key: PROJECT_KEY,
      baseCommit: "d".repeat(40),
      source: {
        kind: "repository",
        url: "https://github.com/openclaw/prepared-fixture.git",
        repositoryId: "R_prepared_fixture",
        owner: {
          agent: { agentId: "main", provenance: null },
          identity: {
            source: "agent-override",
            profileId: `ghp_${"a".repeat(32)}`,
            accountId: 123,
          },
        },
      },
    };
    await fixture.teardown(
      await fixture.attach(
        await fixture.ready(
          await fixture.seed("repository-source", { repository, runSetupScript }),
        ),
      ),
    );
    await fixture.reopenStore();
    let accessible = true;
    const prepareIntent = vi.fn<PoolOptions["prepareIntent"]>(async (_profileId, options) => {
      expect(options).toEqual({
        projectRepository: repository,
        executionMode: "worker-turn",
        // This fixture has no executable recipe to authorize.
        setupAuthorized: false,
        runSetupScript,
        signal: fixture.abort.signal,
      });
      if (!accessible) {
        throw new Error("Repository access is no longer available");
      }
      return {
        providerId: fixture.provider.id,
        profileSnapshot: fixture.profile(
          PROJECT_KEY,
          PREPARATION_KEY,
          options.runSetupScript,
          options.projectRepository,
        ),
      };
    });
    await fixture.schedule(fixture.pool({ prepareIntent }));
    const reserve = await fixture.ready(fixture.reserves()[0]!);
    expect(reserve.profileSnapshot.project).toMatchObject(repository);
    expect(reserve.preparation).toMatchObject({ demandAtMs: 1_000, expiresAtMs: 2_000 });
    expect(prepareIntent).toHaveBeenCalledTimes(1);

    await fixture.reopenStore();
    accessible = false;
    fixture.nowMs = 1_100;
    const reconcile = vi.fn<PoolOptions["reconcile"]>(async () => {});
    await fixture.schedule(fixture.pool({ prepareIntent, reconcile }));
    expect(prepareIntent).toHaveBeenCalledTimes(1);
    expect(fixture.store.get(reserve.environmentId)).toEqual(reserve);
    expect(reconcile.mock.lastCall?.[0]).toMatchObject({ environmentId: reserve.environmentId });
    // Provider cleanup frees capacity without granting a session access to
    // retained private contents. Replacement still requires fresh admission.
    await fixture.destroy(fixture.store.get(reserve.environmentId)!);
    await fixture.schedule(fixture.pool({ prepareIntent, reconcile }));
    expect(prepareIntent).toHaveBeenCalledTimes(2);
    expect(fixture.reserves()).toHaveLength(1);
    expect(fixture.store.get(reserve.environmentId)).toMatchObject({
      state: "destroyed",
      destroyRequestedAtMs: 1_100,
      preparation: reserve.preparation,
    });
    expect(fixture.provider.notePreparedDemand).not.toHaveBeenCalled();
  });
  it.each([false, true])(
    "refills consumed reserves at the admitted commit before activation (presence=%s)",
    async (withPresence) => {
      const repository = PRESENCE_REPOSITORY;
      const source = await fixture.attachSeed("source", { repository });
      const initialReserve = await fixture.readySeed("reserve", { reserve: true, repository });
      fixture.provider.refreshPreparedProject = vi.fn(async () => {});
      let demand = withPresence ? presenceDemand() : undefined;
      const owner = fixture.pool({
        ...(withPresence
          ? {
              resolveHumanPresenceDemand: () => ({
                profileId: "development",
                executionMode: "worker-turn" as const,
                repository: { agentId: "main", url: repository.source.url, ref: "main" },
              }),
              presenceDemandStore: {
                read: async () => demand,
                write: async (value, assertCurrent) => {
                  assertCurrent();
                  demand = value ?? undefined;
                  return demand;
                },
              },
            }
          : {}),
        prepareIntent: async (_profileId, options) => ({
          providerId: fixture.provider.id,
          profileSnapshot: fixture.profile(
            PROJECT_KEY,
            PREPARATION_KEY,
            undefined,
            options.projectRepository ?? repository,
          ),
        }),
        reconcile: async (record, _signal, before) => {
          before();
          if (record.state === "requested") {
            await fixture.ready(record);
          }
        },
      });
      if (withPresence) {
        await owner.setHumanPresence(true);
      }
      const outcomes: string[] = [];
      for (const commit of ["e", "e", "f", "f", "a", "a"]) {
        fixture.nowMs += 10;
        const intent = {
          providerId: fixture.provider.id,
          profileSnapshot: fixture.profile(PROJECT_KEY, PREPARATION_KEY, undefined, {
            ...repository,
            baseCommit: commit.repeat(40),
          }),
        };
        const candidate = owner.candidates(intent)[0]!;
        expect(candidate).toBeDefined();
        outcomes.push(
          readWorkerProjectSnapshot(candidate.profileSnapshot.project)?.baseCommit ===
            commit.repeat(40)
            ? "exact"
            : "refresh",
        );
        await fixture.attach(candidate, "provisioning");
        // The claimed worker has not refreshed or activated. Refill uses the new
        // admitted commit, without advancing this session's still-pinned source.
        await owner.maintain(candidate.environmentId, intent);
        expect(fixture.store.get(candidate.environmentId)?.profileSnapshot).toEqual(
          candidate.profileSnapshot,
        );
      }
      expect(outcomes).toEqual(["refresh", "exact", "refresh", "exact", "refresh", "exact"]);
      expect(fixture.store.get(source.environmentId)).toEqual(source);
      expect(
        fixture.reserves().filter((record) => record.preparation?.consumedAtMs === null),
      ).toHaveLength(1);
      expect(fixture.store.get(initialReserve.environmentId)?.preparation?.expiresAtMs).toBe(2_000);
      const replacements = fixture
        .reserves()
        .filter((record) => record.environmentId !== initialReserve.environmentId);
      expect(replacements.map((record) => record.preparation?.expiresAtMs)).toEqual(
        Array(6).fill(withPresence ? Number.MAX_SAFE_INTEGER : 2_000),
      );
    },
  );
});
