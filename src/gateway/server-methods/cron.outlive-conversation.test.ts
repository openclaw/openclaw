import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCronTool } from "../../agents/tools/cron-tool.js";
import * as gatewayModule from "../../agents/tools/gateway.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { CronService } from "../../cron/service.js";
import { loadCronStore } from "../../cron/store.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { withLocalGatewayRequestScope } from "../local-request-context.js";
import { callCron, createReadService } from "./cron-read.test-support.js";
import type { GatewayRequestContext } from "./types.js";

afterEach(() => vi.restoreAllMocks());

const briefJob = {
  name: "Morning brief",
  enabled: false,
  schedule: { kind: "every", everyMs: 60_000 },
  sessionTarget: "main",
  wakeMode: "next-heartbeat",
  payload: { kind: "systemEvent", text: "Brief me" },
};

async function withCron(
  run: (fixture: {
    context: GatewayRequestContext;
    storePath: string;
    reload: () => GatewayRequestContext;
  }) => Promise<void>,
) {
  await withOpenClawTestState({ layout: "state-only" }, async (state) => {
    setRuntimeConfigSnapshot({});
    const storePath = path.join(state.root, "jobs.json");
    const services: CronService[] = [];
    const service = () => {
      const cron = createReadService({
        storePath,
        cronEnabled: false,
        defaultAgentId: "main",
        enqueueSystemEvent: vi.fn(),
        runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
      });
      services.push(cron);
      return cron;
    };
    try {
      await withLocalGatewayRequestScope({ deps: {}, getRuntimeConfig: () => ({}) }, async () => {
        const base = expectDefined(
          getPluginRuntimeGatewayRequestScope()?.context,
          "local Gateway context",
        );
        const contextFor = (cron: CronService) => ({ ...base, cron, cronStorePath: storePath });
        await run({
          context: contextFor(service()),
          storePath,
          reload: () => contextFor(service()),
        });
      });
    } finally {
      for (const cron of services) {
        cron.stop();
      }
    }
  });
}

async function reply(
  context: GatewayRequestContext,
  method: string,
  params: Record<string, unknown>,
) {
  const respond = await callCron(context, method, params);
  const [ok, payload, error] = expectDefined(respond.mock.calls[0], method + " response");
  expect(error).toBeUndefined();
  expect(ok).toBe(true);
  return payload as Record<string, unknown>;
}

async function listedJob(context: GatewayRequestContext, compact: boolean) {
  const page = await reply(context, "cron.list", {
    includeDisabled: true,
    includeDeliveryPreviews: false,
    ...(compact ? { compact: true } : {}),
  });
  return (page.jobs as Array<Record<string, unknown>>)[0];
}

describe("automation outlive-conversation opt-in", () => {
  it("round-trips through add, get, list, update and a store reload", async () => {
    await withCron(async ({ context, storePath, reload }) => {
      const added = await reply(context, "cron.add", { ...briefJob, outliveConversation: true });
      const id = added.id as string;
      expect(added.outliveConversation).toBe(true);
      expect((await reply(context, "cron.get", { id })).outliveConversation).toBe(true);
      expect((await listedJob(context, false))?.outliveConversation).toBe(true);
      expect((await listedJob(context, true))?.outliveConversation).toBe(true);
      const stored = await loadCronStore(storePath);
      expect(stored.jobs.find((job) => job.id === id)?.outliveConversation).toBe(true);
      expect((await reply(reload(), "cron.get", { id })).outliveConversation).toBe(true);

      const off = await reply(context, "cron.update", {
        id,
        patch: { outliveConversation: false },
      });
      expect(off).not.toHaveProperty("outliveConversation");
      expect(await reply(reload(), "cron.get", { id })).not.toHaveProperty("outliveConversation");

      await reply(context, "cron.update", { id, patch: { outliveConversation: true } });
      const cleared = await reply(context, "cron.update", {
        id,
        patch: { outliveConversation: false },
      });
      expect(cleared).not.toHaveProperty("outliveConversation");
      expect(await listedJob(context, true)).not.toHaveProperty("outliveConversation");
    });
  });

  it("stores nothing for an automation added without it, or with it off", async () => {
    await withCron(async ({ context }) => {
      const plain = await reply(context, "cron.add", briefJob);
      expect(plain).not.toHaveProperty("outliveConversation");
      const off = await reply(context, "cron.add", { ...briefJob, outliveConversation: false });
      expect(off).not.toHaveProperty("outliveConversation");
    });
  });

  it("refuses a value that is not a boolean", async () => {
    await withCron(async ({ context }) => {
      const respond = await callCron(context, "cron.add", {
        ...briefJob,
        outliveConversation: "yes",
      });
      const [ok, , error] = expectDefined(respond.mock.calls[0], "cron.add response");
      expect(ok).toBe(false);
      expect((error as { code?: string }).code).toBe("INVALID_REQUEST");
      expect(await listedJob(context, false)).toBeUndefined();
    });
  });

  it("does not change the run revision", async () => {
    await withCron(async ({ context }) => {
      const added = await reply(context, "cron.add", briefJob);
      const updated = await reply(context, "cron.update", {
        id: added.id,
        patch: { outliveConversation: true },
      });
      expect(updated.configRevision).toBeDefined();
      expect(updated.outliveConversation).toBe(true);
      const { resolveCronJobRunRevision } = await import("../../cron/service/jobs-tool-policy.js");
      const job = expectDefined(context.cron.getJob(added.id as string), "stored job");
      const { outliveConversation: _outlive, ...without } = job;
      expect(resolveCronJobRunRevision(job)).toBe(resolveCronJobRunRevision(without as typeof job));
    });
  });

  it("lets the automations tool set, read and clear it", async () => {
    await withCron(async ({ context }) => {
      vi.spyOn(gatewayModule, "callGatewayTool").mockImplementation(
        async <T>(method: string, _options: unknown, params: unknown) => {
          if (!isRecord(params)) {
            throw new Error("automations tool requests require object parameters");
          }
          const respond = await callCron(context, method, params);
          const [ok, payload, error] = expectDefined(respond.mock.calls[0], method + " response");
          if (!ok) {
            throw new Error(error?.message ?? method + " failed");
          }
          return payload as T;
        },
      );
      const tool = createCronTool();
      const added = await tool.execute("outlive-add", {
        action: "add",
        job: { ...briefJob, outliveConversation: true },
      });
      const id = expectDefined(
        isRecord(added.details) ? (added.details.id as string | undefined) : undefined,
        "added automation id",
      );
      expect(added.details).toMatchObject({ outliveConversation: true });
      const listed = await tool.execute("outlive-list", { action: "list", includeDisabled: true });
      expect(listed.details).toMatchObject({
        jobs: [expect.objectContaining({ id, outliveConversation: true })],
      });
      await tool.execute("outlive-update", {
        action: "update",
        id,
        job: { outliveConversation: false },
      });
      const got = await tool.execute("outlive-get", { action: "get", id });
      expect(got.details).not.toHaveProperty("outliveConversation");
    });
  });
});
