import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createAgentPatchedSessionModelRunGuard } from "../../../agents/session-model-auto-revert.js";
import { hashConfigRaw } from "../../../config/io.read-helpers.js";
import {
  readClaim,
  seedClaim,
} from "../../../config/sessions/legacy-main-session-migration.test-support.js";
import {
  loadSessionEntry,
  replaceSessionEntry,
} from "../../../config/sessions/session-accessor.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { makeCronJob } from "../../../cron/delivery.test-helpers.js";
import { loadCronJobsStore, saveCronJobsStore } from "../../../cron/store.js";
import { runInitialConfigWriteHealth } from "../../../flows/doctor-health-contribution-runners.config.js";
import { runCodexSessionRouteHealth } from "../../../flows/doctor-health-contribution-runners.state.js";
import type { DoctorHealthFlowContext } from "../../../flows/doctor-health-contribution-types.js";
import { acquireGatewayStateOwner } from "../../../infra/gateway-state-owner.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "../../../state/openclaw-agent-db.js";
import { createOpenClawDatabaseMaintenanceScope } from "../../../state/openclaw-state-db-async-lifecycle.js";
import { openOpenClawStateDatabase } from "../../../state/openclaw-state-db.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../../test-utils/openclaw-test-state.js";
import { createDoctorPrompter } from "../../doctor-prompter.js";
import { createTestModelDefinition } from "../../test-runtime-config-helpers.js";
import {
  listDeferredProviderRenameStores,
  maybeRepairCodexSessionRoutes,
} from "./codex-route-session-repair.js";
import { migrateLegacyOpenAICodexProvider } from "./legacy-config-migrations.runtime.models.codex.js";
import { maybeRepairProviderRenameCronJobs } from "./provider-rename-state.js";
import {
  applyProviderRenames,
  planProviderRenames,
  type ProviderRename,
} from "./provider-rename.js";

const renames: readonly ProviderRename[] = [
  { from: "ollama", to: "ollama-cloud", baseUrl: "https://ollama.com" },
];

function sourceConfig(): OpenClawConfig {
  return {
    plugins: { enabled: false },
    agents: { entries: { main: {} } },
    models: {
      providers: {
        ollama: {
          baseUrl: "https://ollama.com",
          api: "ollama",
          apiKey: { source: "env", provider: "default", id: "OLLAMA_API_KEY" },
          models: ["previous", "override", "origin"].map((id) => createTestModelDefinition(id)),
        },
      },
    },
  };
}

async function fixture(state: OpenClawTestState, cfg = sourceConfig()) {
  await state.writeConfig(cfg);
  const scope = (id: string) => ({
    storePath: path.join(state.sessionsDir(), "sessions.json"),
    sessionKey: `agent:main:${id}`,
    env: state.env,
  });
  const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
  const options = { repair: true, nonInteractive: true };
  return {
    cfg,
    scope,
    readConfig: async (file = state.configPath) => JSON.parse(await fs.readFile(file, "utf8")),
    readSession: (id: string) => loadSessionEntry(scope(id)),
    writeSession: (id: string, fields: Partial<SessionEntry>) =>
      replaceSessionEntry(scope(id), { sessionId: id, updatedAt: 1, ...fields }),
    cron: {
      path: (partition = "cron") => state.statePath(partition, "jobs.json"),
      write: (job: ReturnType<typeof makeCronJob>, partition = "cron") =>
        saveCronJobsStore(state.statePath(partition, "jobs.json"), { version: 1, jobs: [job] }),
    },
    context: (
      configResult: Omit<DoctorHealthFlowContext["configResult"], "cfg"> = {},
      config = cfg,
    ): DoctorHealthFlowContext => ({
      cfg: config,
      cfgForPersistence: structuredClone(config),
      configResult: { cfg: config, providerRenames: renames, ...configResult },
      configPath: state.configPath,
      sourceConfigValid: true,
      env: state.env,
      runtime,
      options,
      prompter: createDoctorPrompter({ runtime, options }),
    }),
  };
}

function selection(provider: string, model: string, override = model) {
  return { modelProvider: provider, model, providerOverride: provider, modelOverride: override };
}

function repaired(before: SessionEntry | null | undefined, changes: Partial<SessionEntry>) {
  return { ...before, updatedAt: expect.any(Number), ...changes };
}

describe("persisted provider rename", () => {
  const skippedPublication = [
    { name: "readonly config", env: { OPENCLAW_CONFIG_READONLY: "1" } },
    {
      name: "legacy update handoff",
      env: {
        OPENCLAW_UPDATE_IN_PROGRESS: "1",
        OPENCLAW_UPDATE_PARENT_SUPPORTS_DOCTOR_CONFIG_WRITE: "0",
      },
    },
  ];
  it.each(skippedPublication)("does not rename sessions for $name", async ({ env }) => {
    await withOpenClawTestState({ label: "provider-rename-unpublished", env }, async (state) => {
      const { cfg: source, readSession, writeSession, context } = await fixture(state);
      const configBefore = await fs.readFile(state.configPath);
      await writeSession("unpublished", selection("ollama", "model:cloud", "fallback:cloud"));
      const before = readSession("unpublished");
      const ctx = context(
        { shouldWriteConfig: true, providerRenames: renames },
        applyProviderRenames(source, renames).config,
      );
      ctx.cfgForPersistence = source;
      await runInitialConfigWriteHealth(ctx);
      expect(ctx.configResultWriteCommitted).not.toBe(true);
      await runCodexSessionRouteHealth(ctx);
      expect(readSession("unpublished")).toEqual(before);
      expect(await fs.readFile(state.configPath)).toEqual(configBefore);
    });
  });

  it.each([
    ...skippedPublication.map(({ name, env }) => ({ name, env, expectedProvider: "codex" })),
    { name: "published config", env: {}, expectedProvider: "openai" },
  ])("keeps saved Codex routes aligned with $name", async ({ env, expectedProvider }) => {
    await withOpenClawTestState({ label: "codex-provider-publication", env }, async (state) => {
      const selectedModel = "example-provider/selected-model";
      const defaultModel = "example-provider/default-model";
      const { cfg, context, readConfig, readSession, writeSession } = await fixture(state, {
        plugins: { enabled: false },
        agents: { entries: { main: {} }, defaults: { model: `codex/${defaultModel}` } },
        models: {
          providers: {
            codex: {
              baseUrl: "https://models.example.invalid/v1",
              api: "openai-responses",
              models: [
                createTestModelDefinition(defaultModel),
                createTestModelDefinition(selectedModel),
              ],
            },
          },
        },
      });
      await writeSession("selected", {
        ...selection("codex", selectedModel),
        modelOverrideSource: "user",
      });
      await writeSession("legacy", selection("openai-codex", defaultModel));

      const candidate = structuredClone(cfg);
      migrateLegacyOpenAICodexProvider(candidate, []);
      candidate.agents = { entries: { main: {} }, defaults: { model: `openai/${defaultModel}` } };
      const ctx = context(
        {
          shouldWriteConfig: true,
          providerRenames: [],
          referenceSource: { authored: cfg, resolved: cfg, parsed: cfg },
          confirmedConfigSource: {
            path: state.configPath,
            hash: hashConfigRaw(await fs.readFile(state.configPath, "utf8")),
          },
        },
        candidate,
      );
      await runInitialConfigWriteHealth(ctx);
      expect(Object.keys((await readConfig()).models.providers)).toEqual([expectedProvider]);
      await runCodexSessionRouteHealth(ctx);

      expect(readSession("selected")).toMatchObject({
        ...selection(expectedProvider, selectedModel),
        modelOverrideSource: "user",
      });
      expect(readSession("legacy")).toMatchObject(selection("openai", defaultModel));
    });
  });

  it.each([
    { name: "defers", formerProvider: "ollama" },
    { name: "does not defer", formerProvider: "custom" },
  ])(
    "$name the rename when a former directory with an outdated key uses $formerProvider",
    async ({ formerProvider }) => {
      await withOpenClawTestState({ label: "provider-rename-deferred" }, async (state) => {
        const cfg = sourceConfig();
        cfg.models!.providers!.ollama!.apiKey = "${OLLAMA_API_KEY}";
        const { context, cron, readConfig, readSession, writeSession } = await fixture(state, cfg);
        await writeSession("current", selection("ollama", "previous"));
        await cron.write(
          makeCronJob({
            id: "rename",
            payload: { kind: "agentTurn", message: "run", model: "ollama/previous" },
          }),
        );
        const former = path.join(state.agentDir("former"), "openclaw-agent.sqlite");
        const claims = ["agent:main:retained", "legacy-main-conflict-1"].map((key) => ({
          databaseAgentId: "main",
          databasePath: former,
          key,
        }));
        for (const claim of claims) {
          seedClaim({
            ...claim,
            entry: { sessionId: claim.key, updatedAt: 1, ...selection(formerProvider, "previous") },
          });
        }
        const formerBefore = claims.map(readClaim);
        const sessionBefore = readSession("current");
        const resolved = structuredClone(cfg);
        resolved.models!.providers!.ollama!.apiKey = "resolved-test-value";
        const candidate = structuredClone(resolved);
        candidate.gateway = { port: 19_001 };
        const run = async () => {
          const ctx = context(
            {
              shouldWriteConfig: true,
              referenceSource: { authored: cfg, resolved, parsed: cfg },
              confirmedConfigSource: {
                path: state.configPath,
                hash: hashConfigRaw(await fs.readFile(state.configPath, "utf8")),
              },
            },
            candidate,
          );
          const db = openOpenClawStateDatabase();
          const owner = acquireGatewayStateOwner({ databasePath: db.path });
          const maintenance = createOpenClawDatabaseMaintenanceScope({
            schemaMaintenance: true,
            assertOwnerCurrent: owner.assertCurrent,
            assertDatabaseAccess: owner.assertDatabaseAccess,
          });
          try {
            await maintenance.run(async () => {
              await runInitialConfigWriteHealth(ctx);
            });
          } finally {
            await maintenance.close();
            owner.release();
          }
          return ctx;
        };

        const deferred = formerProvider === "ollama";
        const ctx = await run();
        const provider = deferred ? "ollama" : "ollama-cloud";
        const saved = await readConfig();
        expect(saved.gateway).toEqual({ port: 19_001 });
        expect(saved.models.providers).toEqual({
          [provider]: { ...cfg.models!.providers!.ollama, apiKey: "${OLLAMA_API_KEY}" },
        });
        expect((await loadCronJobsStore(cron.path())).jobs[0]?.payload).toMatchObject({
          model: `${provider}/previous`,
        });
        expect(claims.map(readClaim)).toEqual(formerBefore);
        expect(ctx.configResult.providerRenames).toBeUndefined();
        expect(ctx.updateWarnings ?? []).toEqual(deferred ? [expect.stringContaining(former)] : []);
        if (deferred) {
          expect(readSession("current")).toEqual(sessionBefore);
          await closeOpenClawAgentDatabasesAsync(state.root);
          await fs.rename(state.agentDir("former"), path.join(state.root, "former-backup"));
          expect((await run()).updateWarnings ?? []).toEqual([]);
          expect(Object.keys((await readConfig()).models.providers)).toEqual(["ollama-cloud"]);
          expect(readSession("current")).toMatchObject({ modelProvider: "ollama-cloud" });
        } else {
          expect(readSession("current")).toMatchObject({ modelProvider: provider });
        }
      });
    },
  );

  it("reports an invalid row in a former directory instead of outdated keys", async () => {
    await withOpenClawTestState({ label: "provider-rename-invalid-row" }, async (state) => {
      const { cfg } = await fixture(state, sourceConfig());
      const former = {
        databaseAgentId: "main",
        databasePath: path.join(state.agentDir("former"), "openclaw-agent.sqlite"),
      };
      for (const key of ["agent:main:retained", "agent:main:mismatched"]) {
        seedClaim({
          ...former,
          key,
          entry: { sessionId: key, updatedAt: 1, ...selection("ollama", "previous") },
        });
      }
      openOpenClawAgentDatabase({ agentId: "main", path: former.databasePath })
        .db.prepare("UPDATE session_nodes SET parent_session_key = ? WHERE session_key = ?")
        .run("agent:main:retained", "agent:main:mismatched");
      const invalid = "invalid persisted session row requires repair for agent:main:mismatched";

      await expect(
        listDeferredProviderRenameStores({ cfg, env: state.env, providerRenames: renames }),
      ).rejects.toThrow(invalid);
      const unusedRename = {
        cfg,
        env: state.env,
        providerRenames: [{ ...renames[0]!, from: "custom" }],
      };
      await expect(listDeferredProviderRenameStores(unusedRename)).rejects.toThrow(invalid);
      const renameOnly = await maybeRepairCodexSessionRoutes({
        ...unusedRename,
        providerRenameOnly: true,
        shouldRepair: true,
      });
      expect(renameOnly.warnings).toEqual([expect.stringContaining(invalid)]);
      const { warnings } = await maybeRepairCodexSessionRoutes({
        cfg,
        env: state.env,
        shouldRepair: true,
      });
      expect(warnings.join("\n")).toContain(invalid);
      expect(warnings.join("\n")).not.toContain("outdated session keys");

      seedClaim({
        ...former,
        key: "aaa-legacy",
        entry: { sessionId: "aaa-legacy", updatedAt: 1, ...selection("ollama", "previous") },
      });
      await expect(
        listDeferredProviderRenameStores({ cfg, env: state.env, providerRenames: renames }),
      ).rejects.toThrow(invalid);
      const mixed = await maybeRepairCodexSessionRoutes({
        cfg,
        env: state.env,
        shouldRepair: true,
      });
      expect(mixed.warnings.join("\n")).toContain(invalid);
      expect(mixed.warnings.join("\n")).not.toContain("outdated session keys");
    });
  });

  it("keeps the provider name everywhere when a former directory has an invalid row on another provider", async () => {
    await withOpenClawTestState({ label: "provider-rename-invalid-other" }, async (state) => {
      const cfg = sourceConfig();
      const { context, cron, readConfig, readSession, writeSession } = await fixture(state, cfg);
      await writeSession("current", selection("ollama", "previous"));
      await cron.write(
        makeCronJob({
          id: "rename",
          payload: { kind: "agentTurn", message: "run", model: "ollama/previous" },
        }),
      );
      const former = {
        databaseAgentId: "main",
        databasePath: path.join(state.agentDir("former"), "openclaw-agent.sqlite"),
      };
      for (const key of ["agent:main:retained", "agent:main:mismatched"]) {
        seedClaim({
          ...former,
          key,
          entry: { sessionId: key, updatedAt: 1, ...selection("custom", "previous") },
        });
      }
      openOpenClawAgentDatabase({ agentId: "main", path: former.databasePath })
        .db.prepare("UPDATE session_nodes SET parent_session_key = ? WHERE session_key = ?")
        .run("agent:main:retained", "agent:main:mismatched");
      const configBefore = await readConfig();
      const sessionBefore = readSession("current");

      const failure = await runInitialConfigWriteHealth(context()).then(
        () => "",
        (error: unknown) => String(error),
      );
      expect(failure).toContain(
        `invalid persisted session row requires repair for agent:main:mismatched in ${former.databasePath}`,
      );
      expect(failure).toContain("restore the database from a verified backup");
      expect(failure).not.toContain("stop the Gateway and run openclaw doctor --fix");
      expect(await readConfig()).toEqual(configBefore);
      expect(readSession("current")).toEqual(sessionBefore);
      expect((await loadCronJobsStore(cron.path())).jobs[0]?.payload).toMatchObject({
        model: "ollama/previous",
      });
    });
  });

  it("repairs all cron partitions under the state owner, retries config-last, then leaves later local selections alone", async () => {
    await withOpenClawTestState({ label: "provider-rename-resume" }, async (state) => {
      const f = await fixture(state);
      const { cfg: source, readSession, writeSession, context, readConfig, cron } = f;
      await writeSession("resume", { modelProvider: "ollama", model: "previous" });
      const sessionBefore = readSession("resume");
      const cronJob = makeCronJob({
        id: "rename",
        payload: {
          kind: "agentTurn",
          message: "Do not rewrite ollama/message",
          model: "ollama/model:cloud@ollama:saved-profile",
          fallbacks: ["ollama/fallback", "custom/unchanged"],
        },
        state: { lastRunAtMs: 123, lastRunStatus: "ok" },
      });
      for (const [partition, enabled] of [
        ["cron", true],
        ["inactive-cron", false],
      ] as const) {
        await cron.write({ ...cronJob, enabled }, partition);
      }
      const activeRenames = planProviderRenames(source, renames);
      const args = { renames: activeRenames, env: state.env };
      const db = openOpenClawStateDatabase();
      const owner = acquireGatewayStateOwner({ databasePath: db.path });
      const maintenance = createOpenClawDatabaseMaintenanceScope({
        schemaMaintenance: true,
        assertOwnerCurrent: owner.assertCurrent,
        assertDatabaseAccess: owner.assertDatabaseAccess,
      });
      try {
        await maintenance.run(async () => {
          const result = await maybeRepairProviderRenameCronJobs(args);
          expect(result.warnings).toEqual([]);
          expect(result.changes.join("\n")).toContain("2 persisted cron job(s)");
          for (const partition of ["cron", "inactive-cron"]) {
            const store = await loadCronJobsStore(cron.path(partition));
            expect(store.jobs[0]).toMatchObject({
              enabled: partition === "cron",
              payload: {
                ...cronJob.payload,
                model: "ollama-cloud/model:cloud",
                fallbacks: ["ollama-cloud/fallback", "custom/unchanged"],
              },
              state: cronJob.state,
            });
          }
          await maybeRepairCodexSessionRoutes({
            cfg: source,
            providerRenames: activeRenames,
            providerRenameOnly: true,
            env: state.env,
            shouldRepair: true,
          });
          expect(readSession("resume")).toEqual(
            repaired(sessionBefore, { modelProvider: "ollama-cloud" }),
          );
          expect(await readConfig()).toEqual(source);
          await runInitialConfigWriteHealth(
            context({
              providerRenames: activeRenames,
              confirmedConfigSource: {
                path: state.configPath,
                hash: hashConfigRaw(await fs.readFile(state.configPath, "utf8")),
              },
            }),
          );
          const published = await readConfig();
          expect(published.models.providers).toEqual({
            "ollama-cloud": source.models!.providers!.ollama,
          });
          expect(await readConfig(`${state.configPath}.bak`)).toEqual(source);
          const local = {
            ...published,
            agents: { entries: { main: {} }, defaults: { model: "ollama/local-model" } },
          };
          await state.writeConfig(local);
          await writeSession("resume", {
            sessionId: "new-local",
            modelProvider: "ollama",
            model: "local-model",
          });
          const localJob = makeCronJob({
            id: "new-local",
            payload: { kind: "agentTurn", message: "local", model: "ollama/local-model" },
          });
          await cron.write(localJob);
          const laterPlans = planProviderRenames(local, renames);
          expect(laterPlans).toEqual([]);
          await runInitialConfigWriteHealth(context({ providerRenames: laterPlans }, local));
          expect(readSession("resume")?.modelProvider).toBe("ollama");
          expect((await loadCronJobsStore(cron.path())).jobs[0]?.payload).toEqual(localJob.payload);
        });
      } finally {
        await maintenance.close();
        owner.release();
      }
    });
  });

  it("repairs session pairs and fallback snapshots through the batch owner before a failed selection rolls back", async () => {
    await withOpenClawTestState({ label: "provider-rename-sessions" }, async (state) => {
      const { cfg, scope, readSession, writeSession } = await fixture(
        state,
        applyProviderRenames(sourceConfig(), renames).config,
      );
      const marker = {
        prevProvider: "ollama",
        prevModel: "previous",
        prevProviderOverride: "ollama",
        prevModelOverride: "ollama/override",
        prevModelOverrideSource: "auto" as const,
        prevModelOverrideFallbackOriginProvider: "ollama",
        prevModelOverrideFallbackOriginModel: "origin",
        prevAuthProfileOverride: "custom:saved",
        prevAuthProfileOverrideSource: "user" as const,
        prevThinkingLevel: "high",
        prevContextWindow: "8192",
        ts: 123,
        source: "agent-patch" as const,
      };
      const entries: Record<string, Partial<SessionEntry>> = {
        paired: {
          ...selection("ollama", "model:cloud", "other:cloud@ollama:account"),
          agentRuntimeOverride: "openclaw",
          authProfileOverride: "ollama:account",
          authProfileOverrideSource: "user",
          modelOverrideSource: "user",
        },
        full: selection("ollama", "ollama/model:cloud", "ollama/other:cloud@ollama:account"),
        unscoped: { model: "ollama/model:cloud" },
        custom: selection("custom", "ollama/model:cloud", "ollama/other:cloud"),
        rollback: {
          ...selection("custom", "failed"),
          modelOverrideSource: "auto",
          modelOverrideFallbackOriginProvider: "ollama",
          modelOverrideFallbackOriginModel: "origin",
          modelFallback: marker,
          authProfileOverride: "custom:current",
          agentRuntimeOverride: "openclaw",
        },
      };
      for (const [id, entry] of Object.entries(entries)) {
        await writeSession(id, entry);
      }
      const readEntries = () =>
        Object.fromEntries(Object.keys(entries).map((id) => [id, readSession(id)]));
      const before = readEntries();
      const args = { cfg, env: state.env, providerRenames: renames, providerRenameOnly: true };
      expect(
        (await maybeRepairCodexSessionRoutes({ ...args, shouldRepair: true })).changes[0],
      ).toContain("in 4 sessions across ");
      const changes: Record<string, Partial<SessionEntry>> = {
        paired: selection("ollama-cloud", "model:cloud", "other:cloud"),
        full: selection("ollama-cloud", "ollama-cloud/model:cloud", "ollama-cloud/other:cloud"),
        unscoped: { model: "ollama-cloud/model:cloud" },
        rollback: {
          modelOverrideFallbackOriginProvider: "ollama-cloud",
          modelFallback: {
            ...marker,
            prevProvider: "ollama-cloud",
            prevProviderOverride: "ollama-cloud",
            prevModelOverride: "ollama-cloud/override",
            prevModelOverrideFallbackOriginProvider: "ollama-cloud",
          },
        },
      };
      expect(readEntries()).toEqual(
        Object.fromEntries(
          Object.entries(before).map(([id, entry]) => [
            id,
            changes[id] ? repaired(entry, changes[id]) : entry,
          ]),
        ),
      );
      const guard = await createAgentPatchedSessionModelRunGuard({
        cfg,
        ...scope("rollback"),
        agentId: "main",
        onError: (error) => {
          throw error;
        },
      });
      await guard.fail(new Error("selected model does not exist"), "model_not_found");
      expect(readSession("rollback")).toMatchObject({
        ...selection("ollama-cloud", "previous", "ollama-cloud/override"),
        modelOverrideSource: "auto",
        modelOverrideFallbackOriginProvider: "ollama-cloud",
        modelOverrideFallbackOriginModel: "origin",
        authProfileOverride: "custom:saved",
        authProfileOverrideSource: "user",
        thinkingLevel: "high",
        contextWindow: "8192",
        agentRuntimeOverride: "openclaw",
      });
      expect(readSession("rollback")?.modelFallback).toBeUndefined();
    });
  });
});
