import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, vi } from "vitest";
import { CronAgentSelectionRequiredError } from "../cron/agent-id.js";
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
import { createPluginHookCronService } from "./service-cron.js";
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

it.each(["service stop", "scheduler replacement"] as const)(
  "rejects reads and writes queued before %s without changing stored rows",
  async (retirement) => {
    const original = await createScheduler();
    const replacement = await createScheduler();
    const job = await original.cron.add({ ...createJob(), enabled: true });
    let current = original.cron;
    const { context, handle, service } = await startService(() => current);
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
    expect((await results).map((result) => result.status)).toEqual(Array(7).fill("rejected"));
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

it("keeps the stored skill marker out of plugin-facing job responses", async () => {
  const { cron } = await createScheduler();
  const { service } = await startService(() => cron);
  const input = {
    declarationKey: "test-plugin:skill-job",
    name: "Skill job",
    description: family.ownerPluginTag,
    enabled: false,
    schedule: { kind: "cron" as const, expr: "0 2 * * *" },
    sessionTarget: "isolated" as const,
    wakeMode: "now" as const,
    payload: { kind: "agentTurn" as const, message: "Run $manual-skill." },
    state: { queuedAtMs: 1_700_000_000_000, runningReceiptId: "receipt-1" },
  };
  const added = (await service.add(input)) as Record<string, unknown>;
  expect(added).not.toHaveProperty("skillReferenceSemantics");
  expect(added.created).toBe(true);
  expect(added.job).not.toHaveProperty("skillReferenceSemantics");
  const jobId = added.id as string;
  const updated = (await service.update(jobId, {
    payload: { kind: "agentTurn", message: "Run $manual-skill now." },
  } as unknown as Parameters<typeof service.update>[1])) as Record<string, unknown>;
  expect(updated).not.toHaveProperty("skillReferenceSemantics");
  expect(updated.payload).toMatchObject({ message: "Run $manual-skill now." });
  const listed = await service.list({ includeDisabled: true });
  expect(listed[0]).not.toHaveProperty("skillReferenceSemantics");
  expect(listed[0]?.state).toMatchObject({
    queuedAtMs: 1_700_000_000_000,
    runningReceiptId: "receipt-1",
  });

  const hookCron = createPluginHookCronService(
    cron as unknown as Parameters<typeof createPluginHookCronService>[0],
  );
  expect(
    createPluginHookCronService(
      cron as unknown as Parameters<typeof createPluginHookCronService>[0],
    ),
  ).toBe(hookCron);
  const hookListed = await hookCron.list({ includeDisabled: true });
  expect(hookListed[0]).not.toHaveProperty("skillReferenceSemantics");
  const hookAdded = (await hookCron.add({
    ...input,
    declarationKey: "test-plugin:skill-job-2",
    name: "Skill job 2",
  } as unknown as Parameters<typeof hookCron.add>[0])) as Record<string, unknown>;
  expect(hookAdded).not.toHaveProperty("skillReferenceSemantics");
  expect(hookAdded.job).not.toHaveProperty("skillReferenceSemantics");
  const hookUpdated = (await hookCron.update(hookAdded.id as string, {
    payload: { kind: "agentTurn", message: "Run $manual-skill again." },
  } as unknown as Parameters<typeof hookCron.update>[1])) as Record<string, unknown>;
  expect(hookUpdated).not.toHaveProperty("skillReferenceSemantics");
});
