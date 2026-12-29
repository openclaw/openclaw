import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { SESSION_TOTAL_TOKENS_VERSION, type SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { ensureContextEnginesInitialized } from "../../context-engine/init.js";
import { resolveContextEngine } from "../../context-engine/registry.js";
import { resetContextEngineRuntimeQuarantineForTests } from "../../context-engine/registry.test-support.js";
import type { ContextEngine } from "../../context-engine/types.js";
import { writeFixtureJson } from "../../plugins/loader-fixture-builders.test-support.js";
import { loadOpenClawPlugins } from "../../plugins/loader.js";
import {
  cleanupPluginLoaderFixturesForTest,
  EMPTY_PLUGIN_SCHEMA,
  makePluginLoaderTempDir,
  resetPluginLoaderTestStateForTest,
  useNoBundledPlugins,
  writePlugin,
} from "../../plugins/loader.test-fixtures.js";
import { clearPluginMetadataLifecycleCaches } from "../../plugins/plugin-metadata-lifecycle.js";
import { disposePluginRegistryInstances } from "../../plugins/runtime.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import { SessionManager } from "../sessions/session-manager.js";
import { runCliTurnCompactionLifecycle } from "./cli-compaction.js";

const ENGINE_ID = "maintaining-engine";
const factoryKey = Symbol.for("openclaw.test.maintainingEngineFactory");

afterEach(async () => {
  Reflect.deleteProperty(globalThis, factoryKey);
  await closeOpenClawAgentDatabasesAsync();
  await resetContextEngineRuntimeQuarantineForTests();
  resetPluginLoaderTestStateForTest();
  clearPluginMetadataLifecycleCaches();
  vi.unstubAllEnvs();
});
afterAll(cleanupPluginLoaderFixturesForTest);

async function setup(writesSummary: boolean) {
  useNoBundledPlugins();
  const workspaceDir = makePluginLoaderTempDir();
  vi.stubEnv("OPENCLAW_STATE_DIR", makePluginLoaderTempDir());
  const sessionKey = "agent:main:plugin-maintenance";
  const sessionId = "plugin-maintenance";
  const storePath = path.join(workspaceDir, "sessions.sqlite");
  const target = { agentId: "main", sessionId, sessionKey, storePath };
  const sessionEntry: SessionEntry = {
    sessionId,
    updatedAt: Date.now(),
    contextTokens: 10_000,
    totalTokens: 9_900,
    totalTokensFresh: true,
    totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
  };
  await replaceSessionEntry({ sessionKey, storePath }, sessionEntry);
  const seeded = await SessionManager.openAsync(target);
  await seeded.appendMessageAsync(makeUserMessage("old question", 1));
  const keptId = expectDefined(
    await seeded.appendMessageAsync(makeUserMessage("large kept question", 2)),
    "kept entry id",
  );

  const outcomes: string[] = [];
  const engine: ContextEngine = {
    info: { id: ENGINE_ID, name: "Maintaining Engine" },
    ingest: async () => ({ ingested: false }),
    assemble: async ({ messages }) => ({ messages, estimatedTokens: 0 }),
    compact: async () => {
      if (writesSummary) {
        const manager = await SessionManager.openAsync(target);
        await manager.appendCompactionAsync("engine summary", keptId, 9_900);
      }
      return {
        ok: true,
        compacted: true,
        result: { summary: "engine summary", tokensBefore: 9_900, tokensAfter: 100 },
      };
    },
    maintain: async ({ runtimeContext }) => {
      const rewrite = expectDefined(runtimeContext?.rewriteTranscriptEntries, "rewrite helper");
      try {
        const result = await rewrite({
          replacements: [{ entryId: keptId, message: makeUserMessage("short", 2) }],
        });
        outcomes.push(result.changed ? "rewritten" : `unchanged: ${result.reason}`);
        return result;
      } catch (error) {
        outcomes.push(error instanceof Error ? error.message : String(error));
        throw error;
      }
    },
  };
  Reflect.set(globalThis, factoryKey, () => engine);
  const plugin = writePlugin({
    id: ENGINE_ID,
    dir: path.join(workspaceDir, ENGINE_ID),
    filename: "index.cjs",
    body: `module.exports = { id: ${JSON.stringify(ENGINE_ID)}, register(api) {
  api.registerContextEngine(${JSON.stringify(ENGINE_ID)}, () =>
    globalThis[Symbol.for("openclaw.test.maintainingEngineFactory")]());
} };`,
  });
  writeFixtureJson(plugin.dir, "openclaw.plugin.json", {
    id: ENGINE_ID,
    kind: "context-engine",
    contextEngineIds: [ENGINE_ID],
    configSchema: EMPTY_PLUGIN_SCHEMA,
  });
  const cfg: OpenClawConfig = {
    plugins: {
      load: { paths: [plugin.file] },
      allow: [ENGINE_ID],
      slots: { memory: "none", contextEngine: ENGINE_ID },
    },
  };
  const registry = loadOpenClawPlugins({
    config: cfg,
    workspaceDir,
    cache: false,
    runtimeSideEffects: true,
  });
  await ensureContextEnginesInitialized();
  const readBranch = async () =>
    (await SessionManager.openAsync(target)).getBranch().map((entry) => {
      if (entry.type === "message" && entry.message.role === "user") {
        return entry.message.content;
      }
      return entry.type === "compaction" ? `summary: ${entry.summary}` : entry.type;
    });
  const run = () =>
    runCliTurnCompactionLifecycle(
      {
        cfg,
        sessionId,
        sessionKey,
        sessionEntry,
        sessionStore: { [sessionKey]: sessionEntry },
        storePath,
        sessionAgentId: "main",
        workspaceDir,
        agentDir: workspaceDir,
        provider: "test-provider",
        model: "test-model",
      },
      { sourceAuthority: { assertActive: () => {}, operatorAuthority: undefined } },
    );
  return { cfg, outcomes, readBranch, registry, run };
}

it.each([false, true])(
  "applies plugin maintenance after CLI compaction (engine wrote its summary to the transcript: %s)",
  async (writesSummary) => {
    const scenario = await setup(writesSummary);
    try {
      const entry = await scenario.run();
      expect(entry?.compactionCount).toBe(1);
      expect(scenario.outcomes).toEqual(["rewritten"]);
      expect(await scenario.readBranch()).toEqual([
        "old question",
        "short",
        ...(writesSummary ? ["summary: engine summary"] : []),
      ]);
    } finally {
      await disposePluginRegistryInstances(scenario.registry);
    }
  },
);

it("keeps the configured plugin engine selected after CLI compaction and maintenance", async () => {
  const scenario = await setup(true);
  try {
    await scenario.run();
    const next = await resolveContextEngine(scenario.cfg);
    try {
      expect(next.info.id).toBe(ENGINE_ID);
    } finally {
      await next.dispose?.();
    }
  } finally {
    await disposePluginRegistryInstances(scenario.registry);
  }
});
