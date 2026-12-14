import assert from "node:assert/strict";
import { expect, it } from "vitest";
import {
  validateCronAddParams,
  validateCronUpdateParams,
} from "../../packages/gateway-protocol/src/index.js";
import { DEFAULT_CRON_FORM } from "../../ui/src/lib/cron/editor-state.js";
import { jobToForm } from "../../ui/src/lib/cron/form.js";
import { buildCronPayload } from "../../ui/src/lib/cron/payload.js";
import { scheduledKnowledgeScribeBindings } from "../agents/knowledge-scribe-scope.js";
import { createInstalledSkillTools } from "../agents/tools/installed-skill-tools.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { cronJobReadView } from "./job-read-view.js";
import { normalizeCronJobCreate } from "./normalize.js";
import { getInvalidPersistedCronJobReason } from "./persisted-shape.js";
import {
  createCronStoreHarness,
  createNoopLogger,
  withCronServiceForTest,
} from "./service.test-harness.js";
import { loadCronJobsStoreWithConfigJobs, loadCronStore } from "./store.js";
import { stripJobRuntimeFields } from "./store/job-config-codec.js";

const { makeStorePath } = createCronStoreHarness({ prefix: "cron-access-" });
const input = () =>
  normalizeCronJobCreate({
    name: "Scheduled review",
    enabled: false,
    schedule: { kind: "every", everyMs: 60_000 },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "Review" },
    delivery: { mode: "none" },
  })!;

it("round-trips Access changes beside an existing job without rewriting its selection", async () => {
  await withCronServiceForTest(
    {
      makeStorePath,
      scheduler: createTestGatewayScheduler(),
      logger: createNoopLogger(),
      cronEnabled: false,
    },
    async ({ cron, state }) => {
      const legacy = await cron.add(input());
      const before = (await loadCronStore(state.deps.storePath)).jobs.find(
        (row) => row.id === legacy.id,
      );
      const job = await cron.add({ ...input(), cyberAccessProgram: "standard" });
      expect(await cron.run(job.id, "force")).toEqual({ ok: true, ran: true });
      expect(await cron.run(job.id, "force")).toEqual({ ok: true, ran: true });
      const encoded = stripJobRuntimeFields(cron.getJob(job.id)!);
      expect(encoded.payload).toMatchObject({ kind: "accessAgentTurn", message: "Review" });
      expect(getInvalidPersistedCronJobReason(encoded)).toBeNull();
      expect(getInvalidPersistedCronJobReason({ ...encoded, cyberAccessProgram: undefined })).toBe(
        "invalid-execution-policy",
      );
      expect(stripJobRuntimeFields(legacy).payload).toMatchObject({ kind: "agentTurn" });
      expect(cron.getJob(job.id)?.cyberAccessProgram).toBe("standard");
      const reload = async () => {
        const row = (await loadCronStore(state.deps.storePath)).jobs.find(
          (entry) => entry.id === job.id,
        );
        assert(row);
        return cronJobReadView(row);
      };
      expect((await reload()).cyberAccessProgram).toBe("standard");
      await cron.update(job.id, { name: "Renamed" });
      expect((await reload()).cyberAccessProgram).toBe("standard");
      for (const cyberAccessProgram of ["daybreak_blue", "daybreak_red"] as const) {
        await cron.update(job.id, { cyberAccessProgram });
        expect((await reload()).cyberAccessProgram).toBe(cyberAccessProgram);
      }
      await cron.update(job.id, { cyberAccessProgram: null });
      expect(await reload()).not.toHaveProperty("cyberAccessProgram");
      expect(stripJobRuntimeFields(cron.getJob(job.id)!).payload).toMatchObject({
        kind: "agentTurn",
      });
      expect(
        (await loadCronStore(state.deps.storePath)).jobs.find((row) => row.id === legacy.id),
      ).toEqual(before);
      await cron.remove(job.id);
      expect((await loadCronStore(state.deps.storePath)).jobs.map((row) => row.id)).toEqual([
        legacy.id,
      ]);

      const payload = {
        kind: "agentTurn" as const,
        message: "Review",
        toolsAllow: ["write"],
        toolsAllowExact: true,
      };
      const exact = await cron.add({ ...input(), cyberAccessProgram: "standard", payload });
      const restricted = {
        ...payload,
        toolsAllow: ["skills_read"],
        scribeReaders: { pluginId: "notes", skills: ["notes"] },
      };
      const independent = await cron.add({ ...input(), payload: restricted });
      const draft = await cron.add({
        ...input(),
        declarationKey: "knowledge:scribe:knowledge:p-notes",
        payload: restricted,
      });
      await expect(
        cron.update(draft.id, {
          payload: { kind: "agentTurn", toolsAllow: ["skills_read", "read"] },
        }),
      ).rejects.toThrow(/reader/i);
      const { configJobs, store } = await loadCronJobsStoreWithConfigJobs(state.deps.storePath);
      expect(configJobs.find((row) => row.id === draft.id)?.payload).toMatchObject({
        kind: "readerAgentTurn",
      });
      expect(store.jobs.find((row) => row.id === draft.id)?.payload).toEqual(restricted);
      expect(store.jobs.find((row) => row.id === independent.id)?.payload).toEqual(restricted);
      expect(configJobs.find((row) => row.id === exact.id)?.payload).toMatchObject({
        kind: "exactAgentTurn",
      });
      const row = store.jobs.find((entry) => entry.id === exact.id);
      assert(row);
      expect(cronJobReadView(row)).toMatchObject({ cyberAccessProgram: "standard", payload });
    },
  );
});

it("copies a source reader through fresh admission, reload, and skill execution", async () => {
  await withCronServiceForTest(
    {
      makeStorePath,
      scheduler: createTestGatewayScheduler(),
      logger: createNoopLogger(),
      cronEnabled: false,
    },
    async ({ cron, state }) => {
      const source = await cron.add({
        ...input(),
        declarationKey: "knowledge:scribe:knowledge:p-notes",
        payload: {
          kind: "agentTurn",
          message: "Read notes",
          toolsAllowExact: true,
          toolsAllow: ["skills_read"],
          scribeReaders: { pluginId: "notes", skills: ["notes"] },
        },
      });
      const before = structuredClone(cron.getJob(source.id));
      const form = jobToForm(cronJobReadView(source), DEFAULT_CRON_FORM);
      const create = normalizeCronJobCreate({
        ...input(),
        payload: buildCronPayload(form, source.payload, false),
      });
      assert(create);
      expect(validateCronAddParams(create)).toBe(true);
      const copy = await cron.add(create);
      expect(copy.id).not.toBe(source.id);
      expect(copy.declarationKey).toBeUndefined();
      const { configJobs, store } = await loadCronJobsStoreWithConfigJobs(state.deps.storePath);
      expect(configJobs.find((row) => row.id === copy.id)?.payload).toMatchObject({
        kind: "readerAgentTurn",
      });
      const reloaded = store.jobs.find((row) => row.id === copy.id);
      assert(reloaded);
      expect(reloaded.payload).toEqual(source.payload);
      const reader = createInstalledSkillTools(
        ["notes", "neighbor"].map((name) => ({
          name,
          description: name,
          pluginId: "notes",
          location: `/skills/${name}/SKILL.md`,
          source: { filePath: `/skills/${name}/SKILL.md`, readContent: `${name} instructions` },
        })),
        scheduledKnowledgeScribeBindings(reloaded),
      ).find((tool) => tool.name === "skills_read");
      assert(reader);
      await expect(reader.execute("approved", { name: "notes" })).resolves.toMatchObject({
        details: { content: "notes instructions" },
      });
      await expect(reader.execute("neighbor", { name: "neighbor" })).rejects.toThrow(
        "not approved",
      );
      expect(cron.getJob(source.id)).toEqual(before);
      expect(
        scheduledKnowledgeScribeBindings({
          declarationKey: source.declarationKey,
          payload: { kind: "agentTurn", message: "Legacy" },
        }),
      ).toEqual({ scribeReaders: { skills: [] } });
    },
  );
});

it("rejects invalid Access at the public mutation boundary and permits clearing", () => {
  expect(validateCronAddParams({ ...input(), cyberAccessProgram: "invalid" })).toBe(false);
  expect(validateCronUpdateParams({ id: "job", patch: { cyberAccessProgram: "invalid" } })).toBe(
    false,
  );
  expect(validateCronUpdateParams({ id: "job", patch: { cyberAccessProgram: null } })).toBe(true);
});
