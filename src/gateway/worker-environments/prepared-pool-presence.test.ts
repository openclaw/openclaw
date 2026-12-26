import { afterEach, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement } from "../../../test/helpers/promise.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { makeClient } from "../server-broadcast.test-helpers.js";
import { startWorkerHumanPresence } from "../server/client-human-presence.js";
import { GatewayClientRegistry } from "../server/client-registry.js";
import {
  invalidateGatewayPolicyClient,
  registerGatewayPolicyResponse,
} from "../server/ws-policy-close.js";
import type { PreparedPoolPresenceDemand } from "./prepared-pool-presence.types.js";
import {
  PREPARATION_KEY,
  PROJECT_KEY,
  PRESENCE_REPOSITORY as repository,
  presenceDemand as persistedDemand,
  usePreparedPoolFixture,
  type PoolOptions,
} from "./prepared-pool.test-support.js";
import { readWorkerProjectSnapshot } from "./project-preparation.js";
import type { RepositoryWorkerProjectSnapshot } from "./repository-project-source.schema.js";
import type { WorkerEnvironmentRecord } from "./store.js";

const switches = vi.hoisted(() => ({ portals: true, nodes: true }));
vi.mock(import("../../infra/gateway-subsystems.js"), async (original) => ({
  ...(await original()),
  gatewaySubsystems: switches,
}));
afterEach(() => {
  switches.nodes = true;
});

const fixture = usePreparedPoolFixture();
afterEach(clearRuntimeConfigSnapshot);

const projectReserves = (key: string) =>
  fixture
    .reserves()
    .filter((record) => readWorkerProjectSnapshot(record.profileSnapshot.project)?.key === key);
const stored = (records: WorkerEnvironmentRecord[]) =>
  records.map((record) => fixture.store.get(record.environmentId));
const environmentIds = (records: WorkerEnvironmentRecord[]) =>
  records.map((record) => record.environmentId);

function presencePool(
  initial: PreparedPoolPresenceDemand | undefined,
  executionMode: "worker-turn" | "remote-exec",
  overrides: Partial<PoolOptions> = {},
) {
  let persisted = initial;
  let currentRepository = repository;
  let preparationKey = PREPARATION_KEY;
  let sourceEnabled = true;
  const write = vi.fn<NonNullable<PoolOptions["presenceDemandStore"]>["write"]>(
    async (value, assertCurrent) => {
      assertCurrent();
      persisted = value ?? undefined;
      return persisted;
    },
  );
  fixture.config.cloudWorkers!.preparedPool = { maxTotal: 3 };
  fixture.developmentProfile.readyWorkers = 3;
  const prepareIntent = vi.fn<PoolOptions["prepareIntent"]>(async (_profileId, options) => {
    const project = options.projectRepository ?? currentRepository;
    const { executionMode: _defaultExecutionMode, ...profile } = fixture.profile(
      PROJECT_KEY,
      preparationKey,
      undefined,
      project,
    );
    const profileSnapshot = {
      ...profile,
      ...(options.executionMode ? { executionMode: options.executionMode } : {}),
    };
    return { providerId: fixture.provider.id, profileSnapshot };
  });
  const owner = fixture.pool({
    prepareIntent,
    resolveHumanPresenceDemand: () =>
      sourceEnabled
        ? {
            profileId: "development",
            executionMode,
            repository: { agentId: "main", url: currentRepository.source.url, ref: "main" },
          }
        : undefined,
    presenceDemandStore: { read: async () => persisted, write },
    ...overrides,
  });
  return {
    owner,
    prepareIntent,
    write,
    read: () => persisted,
    setRepository: (project: RepositoryWorkerProjectSnapshot) => {
      currentRepository = project;
    },
    setPreparationKey: (key: string) => {
      preparationKey = key;
    },
    disableSource: () => {
      sourceEnabled = false;
    },
  };
}

it("keeps admitted presence preparation valid while the next maintenance admission waits", async () => {
  const preparing = fixture.gate();
  const admitting = fixture.gate();
  const checked = createDeferredCore();
  const effect = vi.fn();
  const failures: unknown[] = [];
  let first = true;
  const presence = presencePool(undefined, "worker-turn", {
    reconcile: async (_record, _signal, before) => {
      if (!first) {
        return;
      }
      first = false;
      preparing.entered.resolve();
      await preparing.release.promise;
      try {
        before();
        effect();
      } catch (error) {
        failures.push(error);
      } finally {
        checked.resolve();
      }
    },
  });
  fixture.developmentProfile.readyWorkers = 1;
  const initial = presence.owner.setHumanPresence(true);
  let maintenance: Promise<void> | undefined;
  try {
    await preparing.entered.promise;
    const prepare = presence.prepareIntent.getMockImplementation()!;
    presence.prepareIntent.mockImplementationOnce(async (...args) => {
      admitting.entered.resolve();
      await admitting.release.promise;
      return prepare(...args);
    });
    maintenance = fixture.schedule(presence.owner);
    await admitting.entered.promise;
    preparing.release.resolve();
    await checked.promise;
    expect(failures).toEqual([]);
    expect(effect).toHaveBeenCalledOnce();
  } finally {
    preparing.release.resolve();
    admitting.release.resolve();
    await Promise.all([initial, maintenance]);
  }
});

it.each(["admission", "effect"] as const)(
  "fences presence %s before a held policy response closes the last browser",
  async (boundary) => {
    const { entered, release } = fixture.gate();
    const effect = vi.fn();
    const warn = vi.fn();
    let hold = false;
    const presence = presencePool(undefined, "worker-turn", {
      warn,
      reconcile: async (record, _signal, beforeReconcile) => {
        if (record.destroyRequestedAtMs !== null || !hold) {
          return;
        }
        entered.resolve();
        await release.promise;
        beforeReconcile();
        effect(record.environmentId);
      },
    });
    const { client, socket } = makeClient("presence-browser", "operator", [
      "operator.sessions.write",
    ]);
    client.connect.minProtocol = 1;
    client.connect.maxProtocol = 1;
    Object.assign(client.socket, {
      send: vi.fn(),
      terminate: vi.fn(),
      on: vi.fn(),
      off: vi.fn(),
      once: vi.fn(),
    });
    client.connect.client = {
      id: "openclaw-control-ui",
      version: "test",
      platform: "test",
      mode: "webchat",
    };
    client.authenticatedUserId = "presence-person";
    client.internal = { authenticatedControlUi: true };
    const clients = new GatewayClientRegistry([client]);
    const sidecars: Array<{ stop: () => void }> = [];
    await startWorkerHumanPresence({
      clients,
      service: presence.owner,
      log: { warn: vi.fn() },
      registerSidecar: (sidecar) => sidecars.push(sidecar),
    });
    const ready = await fixture.readyReserves();
    const active = await fixture.attach(ready[0]!);
    fixture.nowMs = 3_000;
    hold = boundary === "effect";
    if (boundary === "admission") {
      const ensure = fixture.store.ensurePreparedIntent.bind(fixture.store);
      vi.spyOn(fixture.store, "ensurePreparedIntent").mockImplementationOnce(async (request) => {
        entered.resolve();
        await release.promise;
        return ensure(request);
      });
    }
    const response = registerGatewayPolicyResponse("config.patch", client, vi.fn())!;
    response.hold();
    const running = fixture.schedule(presence.owner);
    const settled = running.catch(() => {});
    try {
      await entered.promise;
      invalidateGatewayPolicyClient(client, {
        reason: "test revocation",
        code: 1008,
        message: "revoked",
      });
      expect(socket.close).not.toHaveBeenCalled();
      expect(clients.has(client)).toBe(true);
      release.resolve();
      await settled;
      hold = false;
      await fixture.schedule(presence.owner);
      expect(effect).not.toHaveBeenCalled();
      if (boundary === "effect") {
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining("Prepared capacity presence demand ended."),
        );
      }
      expect(fixture.reserves()).toHaveLength(boundary === "admission" ? 3 : 4);
      expect(presence.read()?.retireAtMs).toBe(903_000);
      expect(fixture.store.get(active.environmentId)).toEqual(active);
      expect(stored(ready.slice(1))).toEqual(ready.slice(1));
    } finally {
      release.resolve();
      await settled;
      sidecars.forEach((sidecar) => sidecar.stop());
      response.finish();
    }
  },
);

it("cleans unrelated expiry and refills a healthy sibling before held presence admission", async () => {
  const healthyKey = "2".repeat(64);
  const progressed = createDeferredCore();
  const expiredAgain = createDeferredCore();
  const presenceExpired = createDeferredCore();
  const presence = presencePool(undefined, "worker-turn", {
    reconcile: async (record, _signal, beforeReconcile) => {
      beforeReconcile();
      if (readWorkerProjectSnapshot(record.profileSnapshot.project)?.key === healthyKey) {
        progressed.resolve();
      }
      if (record.environmentId === "expired-again" && record.destroyRequestedAtMs !== null) {
        expiredAgain.resolve();
      }
      if (
        readWorkerProjectSnapshot(record.profileSnapshot.project)?.key === PROJECT_KEY &&
        record.destroyRequestedAtMs !== null
      ) {
        presenceExpired.resolve();
      }
    },
  });
  await presence.owner.setHumanPresence(true);
  const ready = await fixture.readyReserves();
  await fixture.destroy(ready[0]!);
  const expired = await fixture.readySeed("expired-other", {
    reserve: true,
    projectKey: "1".repeat(64),
  });
  fixture.nowMs = 1_500;
  await fixture.attachSeed("healthy-source", { projectKey: healthyKey });
  fixture.nowMs = 2_000;
  fixture.config.cloudWorkers!.preparedPool!.maxTotal = 8;
  const { entered, release } = fixture.gate();
  const prepare = presence.prepareIntent.getMockImplementation()!;
  presence.prepareIntent.mockClear();
  const expectSingleAdmission = () =>
    expect(
      presence.prepareIntent.mock.calls.filter(([, options]) => !options.projectPath),
    ).toHaveLength(1);
  presence.prepareIntent.mockImplementation(async (_profileId, options) => {
    if (options.projectPath) {
      return fixture.intent(healthyKey);
    }
    entered.resolve();
    await release.promise;
    throw new Error("Presence repository unavailable");
  });
  const running = fixture.schedule(presence.owner);
  const settled = running.catch(() => {});
  try {
    await entered.promise;
    await awaitGateBeforeSettlement(progressed.promise, running, "Healthy refill did not progress");
    expect(fixture.store.get(expired.environmentId)?.destroyRequestedAtMs).toBe(2_000);
    expect(projectReserves(healthyKey)).toHaveLength(3);
    expect(stored(ready.slice(1))).toEqual(ready.slice(1));
    expect(projectReserves(PROJECT_KEY)).toHaveLength(3);
    await fixture.readySeed("expired-again", {
      reserve: true,
      projectKey: "3".repeat(64),
      expiresAtMs: 2_100,
    });
    fixture.nowMs = 2_100;
    const repeated = fixture.schedule(presence.owner).catch(() => {});
    await awaitGateBeforeSettlement(
      expiredAgain.promise,
      repeated,
      "Later cleanup did not progress",
    );
    expectSingleAdmission();
    expect(fixture.store.get("expired-again")?.destroyRequestedAtMs).toBe(2_100);
    const departure = presence.owner.setHumanPresence(false).catch(() => {});
    fixture.operations.add(departure);
    fixture.nowMs = 902_100;
    const retiring = fixture.schedule(presence.owner).catch(() => {});
    await awaitGateBeforeSettlement(
      presenceExpired.promise,
      retiring,
      "Departure grace did not expire during held admission",
    );
    expect(stored(ready.slice(1)).map((record) => record?.destroyRequestedAtMs)).toEqual([
      902_100, 902_100,
    ]);
    expectSingleAdmission();
  } finally {
    release.resolve();
    await settled;
    presence.prepareIntent.mockImplementation(prepare);
  }
});

it.each(["changed", "removed"])(
  "clears persisted demand when its repository is %s",
  async (change) => {
    const info = vi.fn();
    const presence = presencePool(persistedDemand(), "remote-exec", { info });
    const oldReserve = await fixture.readySeed("previous-repository-reserve", {
      reserve: true,
      repository,
      expiresAtMs: Number.MAX_SAFE_INTEGER,
    });
    if (change === "changed") {
      const url = "https://github.com/acme/other-repo.git";
      presence.setRepository({ ...repository, source: { ...repository.source, url } });
      fixture.config.gateway = { github: { host: new URL(url).hostname } };
      setRuntimeConfigSnapshot(fixture.config);
    } else {
      presence.disableSource();
    }
    await presence.owner.setHumanPresence(false);
    expect(presence.write).toHaveBeenCalledWith(null, expect.any(Function));
    expect(presence.read()).toBeUndefined();
    expect(fixture.store.get(oldReserve.environmentId)?.destroyRequestedAtMs).toBe(1_000);
    expect(info).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(
        "lease=lease:previous-repository-reserve): reason=presence-demand-superseded-or-removed",
      ),
    );
  },
);

it("pauses node refills without refreshing or discarding an existing idle reserve", async () => {
  fixture.provider.requiresNodeEnrollment = true;
  const refreshIdle = vi.fn<NonNullable<PoolOptions["refreshIdle"]>>(async () => {});
  const prepareRetention = vi.fn(async () => ({ isCurrent: () => true }));
  const presence = presencePool(undefined, "worker-turn", { refreshIdle, prepareRetention });
  fixture.developmentProfile.readyWorkers = 1;
  await presence.owner.setHumanPresence(true);
  const ready = await fixture.readyReserves();
  expect(ready).toHaveLength(1);
  presence.setRepository({ ...repository, baseCommit: "f".repeat(40) });
  fixture.developmentProfile.readyWorkers = 2;
  presence.prepareIntent.mockClear();
  prepareRetention.mockClear();
  presence.write.mockClear();
  const reserve = vi.spyOn(fixture.store, "ensurePreparedIntent");
  switches.nodes = false;
  for (let i = 0; i < 2; i++) {
    fixture.nowMs += 61_000;
    await fixture.schedule(presence.owner);
  }
  expect(presence.prepareIntent).not.toHaveBeenCalled();
  expect(prepareRetention).not.toHaveBeenCalled();
  expect(presence.write).not.toHaveBeenCalled();
  expect(reserve).not.toHaveBeenCalled();
  expect(refreshIdle).not.toHaveBeenCalled();
  expect(fixture.reserves()).toEqual(ready);
  switches.nodes = true;
  await fixture.schedule(presence.owner);
  expect(refreshIdle).toHaveBeenCalledTimes(1);
  expect(fixture.reserves()).toHaveLength(2);
});

it("retires a paused node reserve at the persisted presence grace boundary after restart", async () => {
  fixture.provider.requiresNodeEnrollment = true;
  const active = presencePool(undefined, "worker-turn");
  fixture.developmentProfile.readyWorkers = 1;
  await active.owner.setHumanPresence(true);
  const [idle] = await fixture.readyReserves();
  expect(idle!.preparation?.expiresAtMs).toBe(Number.MAX_SAFE_INTEGER);
  const persisted = active.read()!;
  await fixture.reopenStore();
  switches.nodes = false;
  const reconcile = vi.fn<PoolOptions["reconcile"]>(async () => {});
  const prepareRetention = vi.fn(async () => ({ isCurrent: () => true }));
  const refreshIdle = vi.fn<NonNullable<PoolOptions["refreshIdle"]>>(async () => {});
  const restarted = presencePool(persisted, "worker-turn", {
    reconcile,
    prepareRetention,
    refreshIdle,
  });
  fixture.nowMs = persisted.lastPresentAtMs + 15 * 60_000 - 1;
  await fixture.schedule(restarted.owner);
  expect(fixture.store.get(idle!.environmentId)).toEqual(idle);
  fixture.nowMs++;
  await fixture.schedule(restarted.owner);
  expect(reconcile).toHaveBeenCalledTimes(1);
  expect(reconcile.mock.calls[0]?.[0]).toMatchObject({
    environmentId: idle!.environmentId,
    destroyRequestedAtMs: fixture.nowMs,
  });
  expect(restarted.prepareIntent).not.toHaveBeenCalled();
  expect(prepareRetention).not.toHaveBeenCalled();
  expect(refreshIdle).not.toHaveBeenCalled();
});

it("still reconciles expired node reserves without planning replacements", async () => {
  fixture.provider.requiresNodeEnrollment = true;
  switches.nodes = false;
  const expired = await fixture.readySeed("expired", {
    reserve: true,
    expiresAtMs: fixture.nowMs + 1,
  });
  fixture.nowMs += 2;
  const reconcile = vi.fn<PoolOptions["reconcile"]>(async () => {});
  const presence = presencePool(undefined, "worker-turn", { reconcile });
  await presence.owner.setHumanPresence(true);
  expect(reconcile).toHaveBeenCalledTimes(1);
  expect(reconcile.mock.calls[0]?.[0]).toMatchObject({
    environmentId: expired.environmentId,
    destroyRequestedAtMs: fixture.nowMs,
  });
  expect(presence.prepareIntent).not.toHaveBeenCalled();
});

it("keeps independent provider demand active with nodes disabled", async () => {
  switches.nodes = false;
  const presence = presencePool(undefined, "remote-exec");
  await presence.owner.setHumanPresence(true);
  expect(fixture.reserves()).toHaveLength(3);
});

it("refreshes unclaimed reserves when presence resolves a newer compatible commit", async () => {
  const refreshIdle = vi.fn<NonNullable<PoolOptions["refreshIdle"]>>(async () => {});
  const presence = presencePool(undefined, "worker-turn", { refreshIdle });
  await presence.owner.setHumanPresence(true);
  const ready = await fixture.readyReserves();
  const nextRepository = { ...repository, baseCommit: "f".repeat(40) };
  presence.setRepository(nextRepository);
  fixture.nowMs = 61_000;

  await fixture.schedule(presence.owner);

  expect(presence.read()?.project.baseCommit).toBe(nextRepository.baseCommit);
  expect(fixture.reserves().map((record) => record.environmentId)).toEqual(environmentIds(ready));
  expect(stored(ready).every((record) => record?.destroyRequestedAtMs === null)).toBe(true);
  expect(refreshIdle).toHaveBeenCalledTimes(3);
  for (const [record, intent] of refreshIdle.mock.calls) {
    expect(record).toMatchObject({ state: "ready", preparation: { consumedAtMs: null } });
    expect(intent).toMatchObject({
      profileSnapshot: { project: { baseCommit: nextRepository.baseCommit } },
    });
  }
});

it("keeps advancing presence heads exact and coalesces refresh while the reserve is unavailable", async () => {
  fixture.provider.refreshPreparedProject = vi.fn(async () => {});
  const gate = fixture.gate();
  let hold = false;
  const refreshIdle = vi.fn<NonNullable<PoolOptions["refreshIdle"]>>(
    async (record, intent, assertCurrent) => {
      const input = {
        environmentId: record.environmentId,
        ownerEpoch: record.ownerEpoch,
        preparationKey: PREPARATION_KEY,
        profileSnapshot: intent.profileSnapshot,
        assertCurrent,
      };
      const refreshing = await fixture.store.refreshIdlePreparedProject({
        ...input,
        phase: "begin",
      });
      if (!refreshing) {
        return;
      }
      if (hold) {
        gate.entered.resolve();
        await gate.release.promise;
      }
      await fixture.store.refreshIdlePreparedProject({ ...input, phase: "complete" });
    },
  );
  const presence = presencePool(undefined, "worker-turn", {
    refreshIdle,
    reconcile: async (record, _signal, before) => {
      before();
      if (record.state === "requested") {
        await fixture.ready(record);
      }
    },
  });
  fixture.developmentProfile.readyWorkers = 1;
  fixture.config.cloudWorkers!.preparedPool = { maxTotal: 1 };
  await presence.owner.setHumanPresence(true);
  const outcomes: string[] = [];
  let foregroundMs = 0;
  for (const commit of ["e", "f", "a", "b", "c", "d"]) {
    presence.setRepository({ ...repository, baseCommit: commit.repeat(40) });
    fixture.nowMs += 60_000;
    await fixture.schedule(presence.owner);
    const calls = refreshIdle.mock.calls.length;
    await fixture.schedule(presence.owner);
    expect(refreshIdle).toHaveBeenCalledTimes(calls);
    const intent = await presence.prepareIntent("development", {
      repository: {
        agentId: "main",
        url: repository.source.url,
        ref: "main",
      },
      executionMode: "worker-turn",
    });
    const candidate = presence.owner.candidates(intent)[0]!;
    const exact =
      readWorkerProjectSnapshot(candidate.profileSnapshot.project)?.baseCommit ===
      commit.repeat(40);
    outcomes.push(exact ? "exact" : "refresh");
    if (!exact) {
      foregroundMs += 53_000;
    }
    await fixture.attach(candidate);
    await presence.owner.maintain(candidate.environmentId, intent);
  }
  console.log(JSON.stringify({ scenario: "advancing-presence", outcomes, foregroundMs }));
  expect(outcomes).toEqual(Array(6).fill("exact"));
  expect(foregroundMs).toBe(0);

  presence.setRepository({ ...repository, baseCommit: "e".repeat(40) });
  fixture.nowMs += 60_000;
  hold = true;
  const first = fixture.schedule(presence.owner);
  await awaitGateBeforeSettlement(
    gate.entered.promise,
    first,
    "Presence did not refresh the advanced head",
  );
  const calls = refreshIdle.mock.calls.length;
  const second = fixture.schedule(presence.owner);
  expect(
    presence.owner.candidates({
      providerId: fixture.provider.id,
      profileSnapshot: fixture.profile(PROJECT_KEY, PREPARATION_KEY, undefined, repository),
    }),
  ).toEqual([]);
  gate.release.resolve();
  await Promise.all([first, second]);
  expect(refreshIdle).toHaveBeenCalledTimes(calls);
});

it("retires unused incompatible reserves after a recipe change and claims the new generation", async () => {
  fixture.provider.resolvePreparedIdleTimeoutMs = () => 300_000;
  const presence = presencePool(undefined, "worker-turn");
  await presence.owner.setHumanPresence(true);
  const old = await fixture.readyReserves();
  const active = await fixture.attach(old[0]!);
  const nextRepository = { ...repository, baseCommit: "f".repeat(40) };
  presence.setRepository(nextRepository);

  fixture.nowMs = 60_999;
  await fixture.schedule(presence.owner);
  expect(presence.read()?.project.baseCommit).toBe(repository.baseCommit);
  expect(stored(old.slice(1)).every((record) => record?.destroyRequestedAtMs === null)).toBe(true);

  fixture.nowMs = 61_000;
  presence.setPreparationKey("e".repeat(64));
  await fixture.schedule(presence.owner);
  expect(presence.read()).toMatchObject({
    project: { baseCommit: nextRepository.baseCommit },
    preparationKey: "e".repeat(64),
  });
  expect(fixture.store.get(active.environmentId)).toMatchObject({
    state: "attached",
    destroyRequestedAtMs: null,
  });
  const obsolete = fixture.reserves().filter((record) => record.preparation?.consumedAtMs === null);
  for (const record of obsolete) {
    expect(record.destroyRequestedAtMs).toBe(61_000);
    if (record.state === "requested") {
      await fixture.store.transition({
        environmentId: record.environmentId,
        from: "requested",
        to: "failed",
        patch: { lastError: "fixture cancelled unused allocation" },
      });
    } else {
      await fixture.destroy(record);
    }
  }
  await fixture.schedule(presence.owner);
  const next = fixture.reserves().filter((record) => record.preparation?.key === "e".repeat(64));
  expect(next).toHaveLength(3);
  const ready = await Promise.all(next.map((record) => fixture.ready(record)));
  const intent = await presence.prepareIntent("development", {
    projectRepository: nextRepository,
    executionMode: "worker-turn",
  });
  expect(environmentIds(presence.owner.candidates(intent))).toEqual(environmentIds(ready));
  const claimed = await fixture.attach(ready[0]!);
  expect(claimed).toMatchObject({
    environmentId: ready[0]!.environmentId,
    preparation: { consumedAtMs: 61_000 },
  });
  expect(environmentIds(presence.owner.candidates(intent))).not.toContain(claimed.environmentId);
  presence.setPreparationKey(PREPARATION_KEY);
  const staleIntent = await presence.prepareIntent("development", {
    projectRepository: repository,
  });
  expect(presence.owner.candidates(staleIntent)).toEqual([]);
});
