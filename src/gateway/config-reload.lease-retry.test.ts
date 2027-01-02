import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { observeSqliteReadSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
import * as configJournal from "../config/config-journal-snapshot.js";
import * as configAudit from "../config/io.audit.js";
import { registerRuntimeConfigWriteListener } from "../config/runtime-snapshot.js";
import {
  attachRuntimeConfigWriteApplication,
  createRuntimeConfigWriteApplication,
  publishRuntimeConfigWrite,
} from "../config/runtime-write-application.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as pluginLifecycleLease from "../plugins/plugin-lifecycle-lease.js";
import { getAsyncWorkSignal, trackAsyncWork } from "../shared/async-work-scope.js";
import {
  OpenClawStateLeaseAcquisitionError,
  OpenClawStateLeaseError,
} from "../state/openclaw-state-lease-error.js";
import {
  closeTestConfigReloaders,
  createConfigReloadTestClock,
  createReloaderHarness,
  flushReload,
  getOnlyHotReloadCall,
  makeSnapshot,
  makeWrite,
  makeZeroDebounceHookWrite,
  prepareConfigReloadTest,
  waitForReloadState,
} from "./config-reload.test-support.js";
import { configReloadFailureLine } from "./test-helpers.assertions.js";

beforeEach((context) => {
  prepareConfigReloadTest(context);
  vi.useFakeTimers();
  vi.spyOn(configAudit, "appendConfigAuditRecord").mockResolvedValue(undefined);
  vi.spyOn(configJournal, "readLatestConfigSnapshotAuditRecordAsync").mockResolvedValue(null);
  vi.spyOn(configJournal, "upsertConfigSnapshotAuditRecordAsync").mockResolvedValue(null);
});

afterEach(async () => {
  await closeTestConfigReloaders();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function unavailableError(
  reason: "lifecycle-busy" | "sqlite-busy" | "storage-error" = "lifecycle-busy",
) {
  return new OpenClawStateLeaseAcquisitionError("plugin lifecycle lease", {
    kind: "store-unavailable",
    reason,
  });
}

async function readyHarness(
  hash: string,
  options: Parameters<typeof createReloaderHarness>[1] = {},
) {
  const write = makeZeroDebounceHookWrite(hash);
  const harness = createReloaderHarness(async () => write.snapshot, options);
  await harness.reloader.ready;
  const admit = (overrides: Partial<typeof write> = {}) => {
    const application = createRuntimeConfigWriteApplication();
    harness.emitWrite(attachRuntimeConfigWriteApplication({ ...write, ...overrides }, application));
    return application;
  };
  return { ...harness, write, admit };
}

async function admittedWrite(hash: string) {
  const onConfigCandidateFailed = vi.fn();
  const harness = await readyHarness(hash, { onConfigCandidateFailed });
  const application = harness.admit();
  const settled = vi.fn();
  void application.result.then(settled);
  return { ...harness, application, settled, onConfigCandidateFailed };
}

it("keeps config observation and application free of main-thread lease reads", async () => {
  const { requireNodeSqlite } = await import("../infra/node-sqlite.js");
  const reads = observeSqliteReadSql(requireNodeSqlite().StatementSync.prototype);
  const withLease = pluginLifecycleLease.withPluginLifecycleLeaseAsync;
  vi.spyOn(pluginLifecycleLease, "withPluginLifecycleLeaseAsync").mockImplementation(
    (options, run) =>
      withLease(options, (lease) => {
        reads.queries.length = 0;
        return run(lease);
      }),
  );
  const leaseReads = () => reads.queries.filter((sql) => /from "state_leases"/i.test(sql)).length;
  const checkpoints: number[] = [];
  const snapshot = makeZeroDebounceHookWrite("observation-lease").snapshot;
  const harness = createReloaderHarness(
    async () => {
      checkpoints.push(leaseReads());
      return snapshot;
    },
    {
      readPluginInstallRecords: async () => {
        checkpoints.push(leaseReads());
        return {};
      },
    },
  );
  await harness.reloader.ready;
  checkpoints.length = 0;
  harness.watcher.emit("change");
  await flushReload(harness.reloader);

  expect(checkpoints).toEqual([0, 0]);
  expect(harness.onHotReload).toHaveBeenCalledOnce();
  expect(harness.onConfigAccepted).toHaveBeenCalledOnce();
  reads.restore();
});

it("settles the saved write if the lease expires before reload starts", async () => {
  const harness = await admittedWrite("expired-admission");
  const withLease = pluginLifecycleLease.withPluginLifecycleLeaseAsync;
  vi.spyOn(pluginLifecycleLease, "withPluginLifecycleLeaseAsync").mockImplementationOnce(
    (options, run) =>
      withLease({ ...options, leaseMs: 1_000 }, (lease) => {
        vi.setSystemTime(vi.getRealSystemTime() + 60_000);
        return run(lease);
      }),
  );
  await flushReload(harness.reloader);
  expect(harness.log.error).toHaveBeenCalledWith(expect.stringContaining("lease"));
  expect(harness.onHotReload).not.toHaveBeenCalled();
  expect(harness.settled).toHaveBeenCalledExactlyOnceWith("failed");

  vi.setSystemTime(vi.getRealSystemTime());
  harness.watcher.emit("change");
  await flushReload(harness.reloader);
  expect(harness.onHotReload).toHaveBeenCalledOnce();
  expect(harness.settled).toHaveBeenCalledExactlyOnceWith("failed");
});

it("rejects a lease that expires during observation before applying the config", async () => {
  const withLease = pluginLifecycleLease.withPluginLifecycleLeaseAsync;
  vi.spyOn(pluginLifecycleLease, "withPluginLifecycleLeaseAsync").mockImplementation(
    (options, run) => withLease({ ...options, leaseMs: 1_000 }, run),
  );
  let expire = false;
  const snapshot = makeZeroDebounceHookWrite("expired-observation").snapshot;
  const readPluginInstallRecords = vi.fn(async () => ({}));
  const harness = createReloaderHarness(
    async () => {
      if (expire) {
        vi.setSystemTime(vi.getRealSystemTime() + 60_000);
      }
      return snapshot;
    },
    { readPluginInstallRecords },
  );
  await harness.reloader.ready;
  readPluginInstallRecords.mockClear();
  expire = true;
  harness.watcher.emit("change");
  await flushReload(harness.reloader);

  expect(readPluginInstallRecords).not.toHaveBeenCalled();
  expect(harness.onHotReload).not.toHaveBeenCalled();
  expect(harness.onConfigAccepted).not.toHaveBeenCalled();
  expect(harness.log.error).toHaveBeenCalledWith(expect.stringContaining("lease"));
});

it("coalesces config writes after a delayed Gateway scheduler wake", async () => {
  const { clock, scheduler } = createConfigReloadTestClock();
  const harness = await readyHarness("delayed-wake", { scheduler });
  harness.emitWrite(harness.write);
  harness.emitWrite({ ...harness.write, revision: 2 });
  await clock.advanceBy(60_000);
  expect(harness.onHotReload).toHaveBeenCalledOnce();
  expect(harness.onConfigAccepted).toHaveBeenCalledOnce();
  await clock.advanceBy(60_000);
  expect(harness.onHotReload).toHaveBeenCalledOnce();
});

it.each([false, true])(
  "settles a canonical reread by whether it preserves the saved change (%s)",
  async (preserved) => {
    const initial = { gateway: { reload: {} }, ui: { prefs: { locale: "en" } } };
    const written = { ...initial, ui: { prefs: { locale: "fr" } } };
    const observed = {
      ...written,
      ui: { prefs: { locale: preserved ? "fr" : "de" } },
      logging: { level: "warn" as const },
    };
    const persistedHash = "canonical-reread";
    const snapshot = makeSnapshot({ config: observed, hash: persistedHash });
    const harness = createReloaderHarness(async () => snapshot, { initialConfig: initial });
    await harness.reloader.ready;
    const application = createRuntimeConfigWriteApplication();
    const unsubscribe = registerRuntimeConfigWriteListener((write) => harness.emitWrite(write));
    try {
      publishRuntimeConfigWrite({
        configPath: snapshot.path,
        snapshot,
        previousSourceConfig: initial,
        writtenSourceConfig: written,
        sourceConfig: observed,
        runtimeConfig: observed,
        persistedHash,
        deferRuntimeActivation: true,
        preparedCandidates: new Map(),
        writeOptions: attachRuntimeConfigWriteApplication({}, application),
      });
      await flushReload(harness.reloader);

      expect(harness.onConfigAccepted.mock.calls[0]?.[0]).toEqual(observed);
      await expect(application.result).resolves.toBe(preserved ? "applied" : "superseded");
    } finally {
      unsubscribe();
    }
  },
);

it.each(["restart", "held", "recovery", "off"] as const)(
  "discards an overwritten port receipt before %s feedback but processes the canonical edit",
  async (caseName) => {
    const initial = { gateway: { port: 18789 } };
    const written = { gateway: { port: 19001 } };
    const observed: OpenClawConfig =
      caseName === "recovery"
        ? { ...initial, hooks: { enabled: true } }
        : { gateway: { port: 19002, ...(caseName === "off" ? { reload: { mode: "off" } } : {}) } };
    const write = makeWrite(observed, "external-port");
    const harness = createReloaderHarness(async () => write.snapshot, {
      initialConfig: initial,
      onHotReload: async () => "applied-restart-required",
    });
    await harness.reloader.ready;
    if (caseName === "held") {
      const withLease = pluginLifecycleLease.withPluginLifecycleLeaseAsync;
      vi.spyOn(pluginLifecycleLease, "withPluginLifecycleLeaseAsync").mockImplementationOnce(
        (options, run) => {
          assert.isDefined(options.onHeld);
          options.onHeld(5_000);
          return withLease(options, run);
        },
      );
    }
    const application = createRuntimeConfigWriteApplication(undefined, {
      allowDeferredAcknowledgement: true,
      allowSourceAcceptance: true,
    });
    const unsubscribe = registerRuntimeConfigWriteListener((event) => harness.emitWrite(event));
    try {
      publishRuntimeConfigWrite({
        ...write,
        previousSourceConfig: initial,
        writtenSourceConfig: written,
        deferRuntimeActivation: true,
        preparedCandidates: new Map(),
        writeOptions: attachRuntimeConfigWriteApplication({}, application),
      });
      await flushReload(harness.reloader);
      expect(harness.onConfigAccepted.mock.calls[0]?.[2]).toEqual(observed);
      expect(harness.onRestart).toHaveBeenCalledTimes(
        caseName === "restart" || caseName === "held" ? 1 : 0,
      );
      await expect(application.result).resolves.toBe("superseded");
    } finally {
      unsubscribe();
    }
  },
);

it.each([
  "merge",
  "overwrite",
  "strict",
  "no evidence",
  "none",
  "restart",
  "reject",
  "stop",
] as const)("settles each reload-off receipt with its own evidence: %s", async (kind) => {
  const initial: OpenClawConfig = { gateway: { reload: { mode: "hybrid" } } };
  const off: OpenClawConfig = { gateway: { reload: { mode: "off" } } };
  const next: OpenClawConfig = {
    ...(kind === "overwrite" ? initial : off),
    logging: { level: "debug" },
  };
  const write = makeWrite(next, "later", { revision: 2 });
  const harness = createReloaderHarness(async () => write.snapshot, { initialConfig: initial });
  await harness.reloader.ready;
  const first = createRuntimeConfigWriteApplication(undefined, { allowSourceAcceptance: true });
  first.recordConfigChange(initial, off);
  const inherited =
    kind === "restart" ? { mode: "restart" as const, reason: "explicit" } : undefined;
  harness.emitWrite(
    attachRuntimeConfigWriteApplication(makeWrite(off, "first", { afterWrite: inherited }), first),
  );
  const second = createRuntimeConfigWriteApplication(undefined, {
    allowDeferredAcknowledgement: true,
    allowSourceAcceptance: kind !== "strict",
  });
  if (kind !== "no evidence" && kind !== "none") {
    second.recordConfigChange(off, next);
  }
  if (kind === "none") {
    write.afterWrite = { mode: "none", reason: "writer handles activation" };
  }
  if (kind === "reject") {
    harness.onConfigAccepted.mockRejectedValueOnce(new Error("rejected"));
  }
  harness.emitWrite(attachRuntimeConfigWriteApplication(write, second));
  if (kind === "stop") {
    await harness.reloader.stop();
  } else {
    await flushReload(harness.reloader);
  }
  const accepted = "source-accepted-reload-off";
  const expected = {
    merge: [accepted, accepted],
    overwrite: ["superseded", "applied"],
    strict: [accepted, "failed"],
    "no evidence": [accepted, "failed"],
    none: ["failed", "failed"],
    restart: ["failed", "failed"],
    reject: ["failed", "failed"],
    stop: ["stopped", "stopped"],
  };
  await expect(Promise.all([first.result, second.result])).resolves.toEqual(expected[kind]);
  if (kind !== "overwrite") {
    expect(harness.onConfigRevisionApplied).not.toHaveBeenCalled();
    expect(harness.onHotReload).not.toHaveBeenCalled();
    expect(harness.onRestart).not.toHaveBeenCalled();
  }
});

it.each([
  { name: "fixed startup token", startup: true, input: "fixed", expected: "startup-auth-override" },
  { name: "startup reference", startup: true, input: "other", expected: "startup-auth-override" },
  {
    name: "same id under a different provider",
    startup: true,
    input: "provider",
    expected: "startup-auth-override",
  },
  { name: "same reference selected", startup: true, input: "same", expected: undefined },
  { name: "ordinary rotation", startup: false, input: "same", expected: undefined },
  { name: "equivalent default alias", startup: true, input: "alias", expected: undefined },
  { name: "different runtime input", startup: false, input: "other", expected: "unconfirmed" },
  { name: "inactive credential", startup: false, input: "inactive", expected: "unconfirmed" },
] as const)(
  "binds $name to the committed input of each write",
  async ({ startup, input, expected }) => {
    const token = { source: "env", provider: "default", id: "TEST_NEXT" } as const;
    const initial: OpenClawConfig = {
      gateway: { auth: { mode: "token", token: { ...token, id: "TEST_PREVIOUS" } } },
    };
    const written: OpenClawConfig = { gateway: { auth: { mode: "token", token } } };
    const merged = { ...written, logging: { level: "debug" as const } };
    const selected =
      input === "fixed"
        ? "fixture"
        : input === "other"
          ? { ...token, id: "TEST_OTHER" }
          : input === "provider"
            ? { ...token, provider: "fixture" }
            : input === "alias"
              ? "${TEST_NEXT}"
              : token;
    const sourceConfig: OpenClawConfig = {
      ...merged,
      gateway: { auth: { mode: "token", token: selected } },
    };
    const write = makeWrite(merged, "merged-auth", { revision: 2 });
    const harness = createReloaderHarness(async () => write.snapshot, {
      initialConfig: initial,
      onHotReload: async (plan, _next, owner) => {
        owner.markRuntimeCommitted(
          { ...merged, gateway: { auth: { mode: "token", token: "fixture" } } },
          plan,
          {
            sourceConfig,
            auth: input === "inactive" ? undefined : { key: "token", startup },
          },
        );
        return "applied";
      },
    });
    await harness.reloader.ready;
    const auth = createRuntimeConfigWriteApplication();
    const logging = createRuntimeConfigWriteApplication();
    auth.recordConfigChange(initial, written);
    logging.recordConfigChange(written, merged);
    harness.emitWrite(attachRuntimeConfigWriteApplication(makeWrite(written, "first-auth"), auth));
    harness.emitWrite(attachRuntimeConfigWriteApplication(write, logging));
    await flushReload(harness.reloader);
    expect(harness.onHotReload).toHaveBeenCalledTimes(1);
    await expect(logging.result).resolves.toBe("applied");
    expect(logging.activationIssue).toBeUndefined();
    await expect(auth.result).resolves.toBe("applied");
    expect(auth.activationIssue).toBe(expected);
  },
);

it.each(["hybrid", "off", "recovery"] as const)(
  "does not confirm a Setup reload switch masked by an override during %s",
  async (scenario) => {
    const recovery = scenario === "recovery";
    const mode = recovery ? "hybrid" : scenario;
    const initial: OpenClawConfig = { gateway: { reload: { mode } } };
    const written: OpenClawConfig = {
      gateway: { reload: { mode: mode === "hybrid" ? "off" : "hybrid" } },
    };
    if (recovery) {
      written.hooks = { enabled: true };
    }
    const write = makeWrite(written, "masked-mode");
    const harness = createReloaderHarness(async () => write.snapshot, {
      initialConfig: initial,
      prepareConfigCandidate: async ({ sourceConfig }) => {
        const effective = { ...sourceConfig, gateway: initial.gateway };
        return { runtimeConfig: effective, compareConfig: sourceConfig };
      },
      onHotReload: async () => "applied-restart-required",
    });
    await harness.reloader.ready;
    const application = createRuntimeConfigWriteApplication(undefined, {
      allowSourceAcceptance: true,
    });
    application.recordConfigChange(initial, written);
    harness.emitWrite(attachRuntimeConfigWriteApplication(write, application));
    await flushReload(harness.reloader);
    expect(harness.onConfigAccepted.mock.calls[0]?.[2]).toEqual(written);
    expect(harness.onReloadEnabledChange).toHaveBeenLastCalledWith(mode === "hybrid");
    expect(harness.onHotReload).toHaveBeenCalledTimes(recovery ? 1 : 0);
    expect(harness.onRestart).not.toHaveBeenCalled();
    await expect(application.result).resolves.toBe(
      mode === "off"
        ? "source-accepted-reload-off"
        : recovery
          ? "applied-restart-required"
          : "applied",
    );
    expect(application.activationIssue).toBe(mode === "off" ? undefined : "unconfirmed");
  },
);

it("applies an automatic write after the same source was accepted without runtime application", async () => {
  const initialConfig = { gateway: { reload: {} } };
  const harness = await readyHarness("source-only-follow-up", { initialConfig });
  harness.emitWrite({
    ...harness.write,
    afterWrite: { mode: "none", reason: "source owner handles follow-up" },
  });
  await flushReload(harness.reloader);
  expect(harness.onHotReload).not.toHaveBeenCalled();
  expect(harness.onEffectiveConfigUnchanged).not.toHaveBeenCalled();
  expect(harness.onConfigAccepted.mock.calls.at(-1)?.[3]).toEqual({ runtimeApplied: false });

  const application = harness.admit({
    revision: 2,
    preparedCandidate: { runtimeConfig: initialConfig, compareConfig: initialConfig },
  });
  await flushReload(harness.reloader);

  await expect(application.result).resolves.toBe("applied");
  expect(harness.onEffectiveConfigUnchanged).toHaveBeenCalledOnce();
  expect(harness.onConfigAccepted.mock.calls.at(-1)?.[3]).toEqual({
    runtimeApplied: true,
    publishSource: expect.any(Function),
  });
});

it("joins an admitted reload when its Gateway scheduler stops", async () => {
  const { clock, scheduler } = createConfigReloadTestClock();
  const started = createDeferred();
  const release = createDeferred();
  const releaseChild = createDeferred();
  let workSignal: AbortSignal | undefined;
  const harness = await readyHarness("scheduler-close", {
    scheduler,
    onHotReload: async () => {
      workSignal = getAsyncWorkSignal();
      void trackAsyncWork(() => releaseChild.promise);
      started.resolve();
      await release.promise;
      return "applied";
    },
  });
  harness.emitWrite(harness.write);
  const waking = clock.advanceBy(0);
  let closing: Promise<void> | undefined;
  try {
    await started.promise;
    expect(workSignal).toBeDefined();
    let closed = false;
    closing = scheduler.stop().then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);
    release.resolve();
    await flushReload(harness.reloader);
    expect(harness.onConfigAccepted).toHaveBeenCalledOnce();
    expect(harness.reloader.isReloading()).toBe(false);
    expect(closed).toBe(false);
    releaseChild.resolve();
    await closing;
    expect(closed).toBe(true);
  } finally {
    release.resolve();
    releaseChild.resolve();
    await Promise.all([waking, closing]);
  }
});

it.each([
  { source: "file", reason: "lifecycle-busy" },
  { source: "file", reason: "sqlite-busy" },
  { source: "write", reason: "lifecycle-busy" },
] as const)(
  "retries $source reload after $reason without another event",
  async ({ source, reason }) => {
    const acquire = vi
      .spyOn(pluginLifecycleLease, "withPluginLifecycleLeaseAsync")
      .mockRejectedValueOnce(unavailableError(reason));
    const harness = await readyHarness("lease-retry");

    if (source === "write") {
      harness.emitWrite(harness.write);
    } else {
      harness.watcher.emit("change");
    }
    await flushReload(harness.reloader);
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(harness.onHotReload).not.toHaveBeenCalled();
    expect(harness.onConfigAccepted).not.toHaveBeenCalled();

    await flushReload(harness.reloader, 250);
    expect(acquire).toHaveBeenCalledTimes(2);
    expect(harness.onHotReload).toHaveBeenCalledOnce();
    expect(harness.onConfigApplied.mock.calls[0]?.[1]).toEqual(harness.write.runtimeConfig);
    expect(harness.onConfigAccepted).toHaveBeenCalledOnce();
    expect(harness.log.error).not.toHaveBeenCalled();
    await flushReload(harness.reloader, 10_000);
    expect(acquire).toHaveBeenCalledTimes(2);
  },
);

it("settles an exhausted admission receipt and retries a later observation with a fresh budget", async () => {
  const withLease = pluginLifecycleLease.withPluginLifecycleLeaseAsync;
  const acquire = vi
    .spyOn(pluginLifecycleLease, "withPluginLifecycleLeaseAsync")
    .mockRejectedValue(unavailableError());
  const harness = await admittedWrite("backoff");
  const { settled } = harness;
  await flushReload(harness.reloader);

  for (const delayMs of [250, 500, 1000, 2000, 4000, 5000]) {
    expect(harness.onConfigCandidateFailed).not.toHaveBeenCalled();
    const attempts = acquire.mock.calls.length;
    await flushReload(harness.reloader, delayMs - 1);
    expect(acquire).toHaveBeenCalledTimes(attempts);
    await flushReload(harness.reloader, 1);
    expect(acquire).toHaveBeenCalledTimes(attempts + 1);
    expect(harness.onHotReload).not.toHaveBeenCalled();
  }
  expect(settled).toHaveBeenCalledExactlyOnceWith("failed");
  expect(harness.onConfigCandidateFailed).toHaveBeenCalledExactlyOnceWith("backoff");
  const exhaustedAttempts = acquire.mock.calls.length;
  await flushReload(harness.reloader, 10_000);
  expect(acquire).toHaveBeenCalledTimes(exhaustedAttempts);
  acquire.mockImplementation(withLease);
  harness.watcher.emit("change");
  await flushReload(harness.reloader);
  expect(harness.onHotReload).toHaveBeenCalledOnce();
  expect(settled).toHaveBeenCalledExactlyOnceWith("failed");

  acquire.mockRejectedValueOnce(unavailableError());
  harness.watcher.emit("change");
  await flushReload(harness.reloader);
  const attempts = acquire.mock.calls.length;
  await flushReload(harness.reloader, 250);
  expect(acquire).toHaveBeenCalledTimes(attempts + 1);
  expect(harness.onConfigAccepted).toHaveBeenCalledTimes(2);
});

it("cancels a pending admission retry on shutdown without applying or leaking timers", async () => {
  const acquire = vi
    .spyOn(pluginLifecycleLease, "withPluginLifecycleLeaseAsync")
    .mockRejectedValueOnce(unavailableError());
  const { clock, scheduler } = createConfigReloadTestClock();
  const harness = await readyHarness("shutdown", { scheduler });
  const application = harness.admit();
  await clock.advanceBy(0);
  expect(clock.armedAtMs).toBe(scheduler.now() + 250);

  await harness.reloader.stop();
  await expect(application.result).resolves.toBe("stopped");
  expect(clock.armedAtMs).toBeNull();
  await clock.advanceBy(10_000);
  expect(acquire).toHaveBeenCalledTimes(1);
  expect(harness.onHotReload).not.toHaveBeenCalled();
  expect(harness.onConfigApplied).not.toHaveBeenCalled();
  expect(harness.reloader.isReloading()).toBe(false);
  expect(harness.watcher.close).toHaveBeenCalledOnce();
});

const nonRetryableErrors = [
  unavailableError("storage-error"),
  new OpenClawStateLeaseAcquisitionError("plugin lifecycle lease", {
    kind: "aborted",
    reason: "caller-signal",
    elapsedMs: 0,
  }),
  new OpenClawStateLeaseError("lease lost", { code: "OPENCLAW_STATE_LEASE_LOST" }),
  new Error("store unavailable (lifecycle-busy)"),
];

it.each([
  ...nonRetryableErrors.map((error) => ({ error, entered: false })),
  { error: unavailableError(), entered: true },
])("does not retry $error after callback entry: $entered", async ({ error, entered }) => {
  const withLease = pluginLifecycleLease.withPluginLifecycleLeaseAsync;
  const acquire = vi.spyOn(pluginLifecycleLease, "withPluginLifecycleLeaseAsync");
  if (entered) {
    acquire.mockImplementationOnce((options, run) =>
      withLease(options, async (lease) => {
        await run(lease);
        throw error;
      }),
    );
  } else {
    acquire.mockRejectedValueOnce(error);
  }
  const harness = await admittedWrite("permanent-failure");
  const { settled } = harness;
  await flushReload(harness.reloader);
  await flushReload(harness.reloader, 10_000);
  expect(acquire).toHaveBeenCalledTimes(1);
  expect(harness.onHotReload).toHaveBeenCalledTimes(entered ? 1 : 0);
  expect(harness.log.error).toHaveBeenCalledWith(
    configReloadFailureLine(`config reload failed: ${String(error)}`),
  );
  expect(settled).toHaveBeenCalledExactlyOnceWith(entered ? "applied" : "failed");
});

it.each([
  { mode: "hybrid", appliesWhen: "processed automatically", reloads: 1 },
  {
    mode: "off",
    appliesWhen: "settings requiring runtime activation remain pending until a Gateway restart",
    reloads: 0,
  },
] as const)(
  "describes how a write held by the lease becomes live in $mode mode",
  async ({ mode, appliesWhen, reloads }) => {
    const withLease = pluginLifecycleLease.withPluginLifecycleLeaseAsync;
    const release = createDeferred();
    const held = createDeferred<(elapsedMs: number) => void>();
    vi.spyOn(pluginLifecycleLease, "withPluginLifecycleLeaseAsync").mockImplementationOnce(
      async (options, run) => {
        assert.isDefined(options.onHeld);
        held.resolve(options.onHeld);
        await release.promise;
        return await withLease(options, run);
      },
    );
    const initial: OpenClawConfig = { gateway: { reload: { mode } } };
    const write = makeWrite({ ...initial, hooks: { enabled: true } }, `held-${mode}`);
    const harness = createReloaderHarness(async () => write.snapshot, { initialConfig: initial });
    await harness.reloader.ready;
    const application = createRuntimeConfigWriteApplication(undefined, {
      allowDeferredAcknowledgement: true,
      allowSourceAcceptance: true,
    });
    application.recordConfigChange(initial, write.sourceConfig);
    const claim = vi.spyOn(application, "claim");
    const settled = vi.fn();
    void application.result.then(settled);
    harness.emitWrite(attachRuntimeConfigWriteApplication(write, application));
    await vi.advanceTimersByTimeAsync(0);
    try {
      const onHeld = await held.promise;
      onHeld(4_999);
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).not.toHaveBeenCalled();
      const issued = claim.mock.results[0];
      assert(issued?.type === "return" && issued.value);
      const final = vi.spyOn(issued.value, "settle");
      onHeld(5_000);
      await expect(application.result).resolves.toMatchObject({
        status: "deferred",
        appliesWhen: expect.stringContaining(appliesWhen),
      });
      const receipt = await application.result;
      assert(typeof receipt === "object");
      onHeld(8_000);
      expect(issued.value.acknowledgeDeferred).toBeUndefined();
      expect(issued.value.isCarriedBy?.(write.sourceConfig)).toBe(true);
      expect(final).not.toHaveBeenCalled();
      release.resolve();
      await flushReload(harness.reloader);
      expect(final).toHaveBeenCalledTimes(1);
      expect(final.mock.calls[0]?.[0]).toBe(
        mode === "off" ? "source-accepted-reload-off" : "applied",
      );
      expect(issued.value.isCarriedBy?.(write.sourceConfig)).toBe(false);
      expect(await application.result).toBe(receipt);
      expect(receipt.appliesWhen).toContain("No retry is needed.");
      expect(receipt.appliesWhen).not.toContain("Restart the Gateway to apply the saved change");
    } finally {
      release.resolve();
    }
    expect(harness.onConfigAccepted).toHaveBeenCalledOnce();
    expect(harness.onHotReload).toHaveBeenCalledTimes(reloads);
  },
);

it("settles a superseded write while lease admission is still pending", async ({ signal }) => {
  const lease = createDeferred<never>();
  const entered = createDeferred();
  vi.spyOn(pluginLifecycleLease, "withPluginLifecycleLeaseAsync").mockImplementationOnce(() => {
    entered.resolve();
    return lease.promise;
  });
  const harness = await admittedWrite("superseded");
  const { application } = harness;
  await vi.advanceTimersByTimeAsync(0);
  await entered.promise;
  const replacement = harness.admit({ revision: 2 });
  try {
    await expect(withinTest(application.result, signal)).resolves.toBe("superseded");
  } finally {
    lease.reject(new Error("admission failed"));
  }
  await flushReload(harness.reloader);
  await harness.reloader.stop();
  await expect(application.result).resolves.toBe("superseded");
  await expect(replacement.result).resolves.toBe("failed");
});

it("applies a leased plugin change while startup reconciles a config edit", async ({ signal }) => {
  vi.useRealTimers();
  const startupConfig: OpenClawConfig = { gateway: { reload: {} } };
  let diskConfig: OpenClawConfig = { ...startupConfig, logging: { level: "debug" } };
  const startupEdit = diskConfig;
  const preparation = createDeferred();
  const runtime = { operationId: "startup-plugin-reload", generation: 9, pluginIds: ["notes"] };
  const harness = createReloaderHarness(
    async () => makeSnapshot({ config: diskConfig, hash: "disk" }),
    {
      initialConfig: startupConfig,
      prepareConfigCandidate: async ({ runtimeConfig, sourceConfig }) => {
        await preparation.promise;
        return { runtimeConfig, compareConfig: sourceConfig };
      },
      onHotReload: async (plan, config, ownership) => {
        ownership.markRuntimeCommitted(config, plan);
        return { status: "applied", runtime };
      },
    },
  );
  const startWatcher = harness.watcher.adapter.start.getMockImplementation();
  harness.watcher.adapter.start.mockImplementationOnce(async () => {
    await startWatcher?.();
    harness.watcher.emit("ready");
  });
  try {
    await pluginLifecycleLease.withPluginLifecycleLeaseAsync({}, async () => {
      const application = harness.reloader.applyPluginLifecycleChange({
        config: startupEdit,
        pluginIds: ["notes"],
        reason: "reload",
      });
      preparation.resolve();
      await expect(withinTest(application, signal)).resolves.toEqual(runtime);
    });
    await withinTest(harness.reloader.ready, signal);
    await waitForReloadState(() => !harness.reloader.isReloading());

    const [plan, appliedConfig] = getOnlyHotReloadCall(harness);
    expect(plan.pluginLifecycle?.pluginIds).toEqual(["notes"]);
    expect(plan.changedPaths).toEqual(["logging"]);
    expect(appliedConfig).toEqual(startupEdit);

    diskConfig = { ...startupConfig, logging: { level: "warn" } };
    harness.watcher.emit("change");
    await waitForReloadState(() =>
      harness.onConfigAccepted.mock.calls.some(([config]) => config.logging?.level === "warn"),
    );
  } finally {
    preparation.resolve();
    await harness.reloader.stop();
  }
});
