import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, vi } from "vitest";
import { CronAgentSelectionRequiredError } from "../cron/agent-id.js";
import { CronJobConfigRevisionConflictError } from "../cron/config-revision.js";
import { CronService } from "../cron/service.js";
import { createCronStoreHarness, createNoopLogger } from "../cron/service.test-harness.js";
import { loadCronStore } from "../cron/store.js";
import { getGatewayProcessInstanceId } from "../gateway/process-instance.js";
import { createDeferredCore } from "../shared/deferred.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { resolveRuntimeServiceBuildId } from "../version.js";
import {
  createRegistry,
  startPluginServices,
  type PluginServicesHandle,
} from "./services.test-support.js";
import type { OpenClawPluginServiceContext } from "./types.js";

const { makeStorePath } = createCronStoreHarness({ prefix: "plugin-service-cron-" });
const handles = new Set<PluginServicesHandle>();
const schedulers = new Set<CronService>();
const family = {
  declarationKey: "test-plugin:maintenance",
  name: "Plugin maintenance",
  ownerPluginTag: "[managed-by=test-plugin]",
};

afterEach(async () => {
  await Promise.all([...handles].map((handle) => handle.stop()));
  handles.clear();
  for (const cron of schedulers) {
    cron.stop();
  }
  schedulers.clear();
});

async function createScheduler() {
  const { storePath } = await makeStorePath();
  const cron = new CronService({
    scheduler: createTestGatewayScheduler(),
    nowMs: () => Date.now(),
    storePath,
    cronEnabled: false,
    log: createNoopLogger(),
    enqueueSystemEvent: vi.fn(),
    runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
  });
  schedulers.add(cron);
  return { cron, storePath };
}

function capturingRegistry(
  pluginId: string,
  id = "maintenance",
  origin: Parameters<typeof createRegistry>[2] = "workspace",
) {
  let context: OpenClawPluginServiceContext | undefined;
  const registry = createRegistry(
    [
      {
        id,
        start: (started) => {
          context = started;
        },
      },
    ],
    pluginId,
    origin,
  );
  return { registry, getContext: () => expectDefined(context, "started service context") };
}

async function startService(getCronService: () => CronService) {
  const { registry, getContext } = capturingRegistry("test-plugin");
  const handle = await startPluginServices({ registry, config: {}, getCronService });
  handles.add(handle);
  const context = getContext();
  return { context, handle, service: expectDefined(context.getCron?.(), "Gateway scheduler") };
}

function createJob(name = family.name) {
  return {
    declarationKey: family.declarationKey,
    name,
    description: family.ownerPluginTag,
    enabled: false,
    schedule: { kind: "cron" as const, expr: "0 2 * * *" },
    sessionTarget: "main" as const,
    wakeMode: "now" as const,
    payload: { kind: "systemEvent" as const, text: "maintenance" },
  };
}

it("preserves the cron owner's error object through the service handle", async () => {
  const { cron } = await createScheduler();
  const error = new CronAgentSelectionRequiredError();
  vi.spyOn(cron, "add").mockRejectedValueOnce(error);
  const { service } = await startService(() => cron);

  await expect(service.add(createJob())).rejects.toBe(error);
});

it("keeps one handle per scheduler and reconciles through a successor service", async () => {
  const { cron } = await createScheduler();
  const first = await startService(() => cron);
  const { service } = first;
  expect(first.context.getCron?.()).toBe(service);
  const isEnabled = expectDefined(service.isEnabled, "scheduler enabled observation");
  expect(await isEnabled()).toBe(false);
  await service.add(createJob());
  await first.handle.stop();
  expect(() => first.context.getCron?.()).toThrow("no longer active");
  await Promise.all(
    [
      service.list(),
      isEnabled(),
      expectDefined(service.enqueueRun, "service run admission")("retained", "if-enabled"),
    ].map((read) => expect(read).rejects.toThrow("no longer active")),
  );

  const { service: successor } = await startService(() => cron);
  const job = expectDefined(
    (await successor.list({ includeDisabled: true }))[0],
    "managed plugin job",
  );
  expect(job).toMatchObject({ declarationKey: family.declarationKey });
  await successor.update(job.id, { schedule: { kind: "cron", expr: "0 3 * * *" } });
  expect(await successor.list({ includeDisabled: true })).toMatchObject([
    { id: job.id, schedule: { expr: "0 3 * * *" } },
  ]);
});

it("reads and conditionally updates one exact Cron job by its public config revision", async () => {
  const { cron } = await createScheduler();
  const { service } = await startService(() => cron);
  const getWithRevision = expectDefined(service.getWithRevision, "revision-aware Cron read");
  const updateWithRevision = expectDefined(
    service.updateWithRevision,
    "revision-aware Cron update",
  );
  const id = "4727ac26-ec0b-45c7-9f54-df3bf5e2e855";
  const { declarationKey: _declarationKey, ...declaration } = createJob();
  await expect(getWithRevision(id)).resolves.toBeUndefined();
  await service.add({ ...declaration, id });
  const first = expectDefined(await getWithRevision(id), "exact job");
  if (first.payload.kind !== "systemEvent") {
    throw new Error("Expected a system event fixture");
  }
  first.payload.text = "Local snapshot change";
  await expect(getWithRevision(id)).resolves.toMatchObject({
    payload: { text: declaration.payload.text },
    configRevision: first.configRevision,
  });

  const second = await updateWithRevision(id, { name: "Updated job" }, first.configRevision);
  expect(second).toMatchObject({ id, name: "Updated job" });
  expect(second.configRevision).not.toBe(first.configRevision);
  await expect(
    updateWithRevision(id, { name: "Stale update" }, first.configRevision),
  ).rejects.toBeInstanceOf(CronJobConfigRevisionConflictError);
  await expect(getWithRevision(id)).resolves.toEqual(second);
});

it("rejects a declaration key on an exact service create without changing the existing job", async () => {
  const { cron } = await createScheduler();
  const { service } = await startService(() => cron);
  const declared = createJob();
  await service.add(declared);
  const existing = expectDefined(
    (await service.list({ includeDisabled: true }))[0],
    "declared job",
  );
  await expect(
    service.add({
      ...declared,
      name: "Must not replace the declaration",
      id: "4827ac26-ec0b-45c7-9f54-df3bf5e2e855",
    }),
  ).rejects.toThrow("cannot combine an exact id with a declaration key");
  expect(await cron.readJob(existing.id)).toMatchObject({ id: existing.id, name: declared.name });
});

it.each(["service stop", "scheduler replacement"] as const)(
  "rejects reads and writes queued before %s without changing stored rows",
  async (retirement) => {
    const original = await createScheduler();
    const replacement = await createScheduler();
    const job = await original.cron.add({ ...createJob(), enabled: true });
    let current = original.cron;
    const { context, handle, service } = await startService(() => current);
    const getWithRevision = expectDefined(service.getWithRevision, "revision-aware Cron read");
    const updateWithRevision = expectDefined(
      service.updateWithRevision,
      "revision-aware Cron update",
    );
    const currentJob = expectDefined(await getWithRevision(job.id), "exact job");
    const entered = createDeferredCore();
    const release = createDeferredCore();
    const blocker = original.cron.updateWithPrecondition(job.id, {}, async () => {
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
    const queued = [
      expectDefined(service.isEnabled, "scheduler enabled observation")(),
      service.list({ includeDisabled: true }),
      service.add({ ...createJob("late addition"), declarationKey: "test-plugin:late" }),
      service.update(job.id, { name: "late update" }),
      getWithRevision(job.id),
      updateWithRevision(job.id, { name: "late conditional update" }, currentJob.configRevision),
      service.remove(job.id),
      service.removeStaleJobFamily(family),
      expectDefined(service.enqueueRun, "service run admission")(job.id, "if-enabled"),
    ];
    const results = Promise.allSettled(queued);
    let stopping: ReturnType<PluginServicesHandle["stop"]> | undefined;
    try {
      if (retirement === "scheduler replacement") {
        current = replacement.cron;
        expect(context.getCron?.()).not.toBe(service);
      } else {
        stopping = handle.stop();
        expect(() => context.getCron?.()).toThrow("stopping");
      }
    } finally {
      release.resolve();
      await stopping;
      await blocker;
      await results;
    }
    expect((await results).map((result) => result.status)).toEqual(Array(9).fill("rejected"));
    expect((await loadCronStore(original.storePath)).jobs).toMatchObject([
      { id: job.id, name: family.name },
    ]);
    expect((await loadCronStore(replacement.storePath)).jobs).toHaveLength(0);
  },
);

it("shares the canonical runtime identity only while the exporter lease is active", async () => {
  const { registry, getContext } = capturingRegistry(
    "diagnostics-prometheus",
    "diagnostics-prometheus",
    "bundled",
  );
  const handle = await startPluginServices({
    registry,
    config: {},
    onHandle: (issued) => handles.add(issued),
  });
  const readIdentity = getContext().internalDiagnostics?.getRuntimeIdentity;
  const buildId = resolveRuntimeServiceBuildId();
  expect(readIdentity?.()).toEqual({
    processInstanceId: getGatewayProcessInstanceId(),
    ...(buildId ? { buildId } : {}),
  });
  await handle.stop();
  expect(() => readIdentity?.()).toThrow("no longer active");
});
