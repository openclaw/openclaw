// Preserve module setup before modules that consume it.
// oxfmt-ignore
import { usePreparedModelRuntimeHarness } from "./prepared-model-runtime.test-harness.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { handleDirectiveOnly } from "../auto-reply/reply/directive-handling.impl.js";
import { parseInlineSessionDirectives } from "../auto-reply/reply/directive-handling.parse.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createGatewayUpdateLifecycle } from "../infra/update-check-lifecycle.js";
import { createGatewayUpdateCheck } from "../infra/update-startup-scheduler.js";
import * as pricing from "../model-catalog/pricing.js";
import {
  captureRemoteModelCatalogSnapshot,
  captureRemoteModelCatalogStartupSnapshot,
  prepareRemoteModelCatalogStartupSnapshot,
  type RemoteCatalogPublicationResult,
} from "../model-catalog/remote-overlay.js";
import { setRemoteModelCatalogOverlaySourcesForTest } from "../model-catalog/remote-overlay.test-support.js";
import * as remoteRefresh from "../model-catalog/remote-refresh.js";
import {
  bindPluginMetadataSnapshotCache,
  createPluginCache,
  getPluginCache,
  retirePluginCache,
  withPluginCache,
} from "../plugins/plugin-cache.js";
import * as pluginMetadata from "../plugins/plugin-metadata-snapshot.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { modelDefinition, providerConfig } from "./model-auth.fixtures.test-support.js";
import { harnessRegistry } from "./model-catalog-fixtures.test-support.js";
import * as catalogRuntime from "./model-catalog.runtime.js";
import type { ModelCatalogEntry } from "./model-catalog.types.js";
import { PreparedModelRuntimePublicationSupersededError } from "./prepared-model-runtime.errors.js";
import {
  applyRemoteModelCatalogUpdate,
  getPreparedModelRuntimeSnapshot,
  loadPublishedGatewayReplyDispatchRuntime,
  refreshPreparedModelRuntimeSnapshots as refresh,
  type PreparedModelRuntimeLease,
} from "./prepared-model-runtime.js";

const fixture = usePreparedModelRuntimeHarness(undefined, async () => {
  vi.restoreAllMocks();
});
const { mocks } = fixture;

vi.mock("./model-catalog.runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./model-catalog.runtime.js")>();
  return {
    ...actual,
    loadProviderScopedThinkingCatalog: vi.fn(actual.loadProviderScopedThinkingCatalog),
  };
});

const sourceUrl = "https://catalog.openclaw.ai/models/v2/catalog.json";
const stored = vi.fn();
const config: OpenClawConfig = {
  agents: { entries: { default: {}, other: {} }, defaults: { model: "custom/remote-200" } },
  ...providerConfig("custom", {
    baseUrl: "https://fixture.invalid",
    api: "openai-completions",
    models: [modelDefinition("remote-200", { reasoning: false })],
  }),
};
function bundle(generatedAt: number, url = sourceUrl) {
  return {
    source_url: url,
    bundle_json: JSON.stringify({
      schemaVersion: 1,
      sourceCommit: "fixture",
      generatedAt,
      providers: {
        custom: { models: [{ id: `remote-${generatedAt}`, name: `Remote ${generatedAt}` }] },
      },
      pricing: {
        [`custom/remote-${generatedAt}`]: { input: generatedAt, output: generatedAt * 2 },
      },
    }),
  };
}
/** A running Gateway serves the catalog published at startup (generation 200). */
async function startGateway(extraRows?: () => ModelCatalogEntry[]) {
  stored.mockReturnValue(bundle(200));
  setRemoteModelCatalogOverlaySourcesForTest({
    bundledGeneratedAt: () => 100,
    readStoredCatalog: stored,
  });
  await prepareRemoteModelCatalogStartupSnapshot();
  mocks.configuredAgentIds = ["default", "other"];
  const build = async () => {
    const entries = Object.values(captureRemoteModelCatalogSnapshot()?.providers ?? {}).flatMap(
      (provider) =>
        (provider.models ?? []).map((model) => ({
          id: model.id,
          provider: "custom",
          name: model.name ?? model.id,
        })),
    );
    entries.push(...(extraRows?.() ?? []));
    return { entries, routeVariants: entries };
  };
  mocks.buildPreparedModelCatalogSnapshot.mockImplementation(build);
  if (extraRows) {
    mocks.runPreparedModelCatalogWorker.mockImplementation(build);
  }
  await refresh(config, {
    allowGatewaySubagentBinding: true,
    gatewayLifecycle: true,
    catalogMode: "static",
  });
}
function holdPricing() {
  const entered = createDeferred();
  const release = createDeferred();
  const preparePricing = pricing.prepareModelPricingContext;
  vi.spyOn(pricing, "prepareModelPricingContext").mockImplementationOnce(async (...args) => {
    entered.resolve();
    await release.promise;
    return await preparePricing(...args);
  });
  return { entered: entered.promise, release: () => release.resolve() };
}
/** Admits a turn the way reply dispatch does: the runtime and its owner's lease together. */
async function replyDispatchAgent() {
  let lease: PreparedModelRuntimeLease | undefined;
  const runtime = await loadPublishedGatewayReplyDispatchRuntime({
    agentId: "default",
    onRuntimeLease: (admitted) => {
      lease = admitted;
    },
  });
  await lease?.[Symbol.asyncDispose]();
  return runtime?.agentId;
}
afterEach(() => setRemoteModelCatalogOverlaySourcesForTest());

describe("catalog source change on a running Gateway", () => {
  it.each(["keeps", "removes"])(
    "handles /model --runtime codex when publication %s the route",
    async (change) => {
      const row = { provider: "openai", id: "gpt-5.5", name: "GPT-5.5" };
      const model = `${row.provider}/${row.id}`;
      mocks.loadAgentRuntimePluginRegistryHandle.mockImplementation(() =>
        harnessRegistry("codex", {
          authBootstrap: "harness",
          readModelCatalogReadiness: () => ({ accountType: "oauth", authMode: "oauth" }),
        }),
      );
      await startGateway(() =>
        change === "removes" && captureRemoteModelCatalogSnapshot()?.generatedAt === 300
          ? []
          : [row],
      );
      const before = getPreparedModelRuntimeSnapshot(fixture.agentInput("default", config))!;
      // Hydration runs after runtime preparation, before the slash directive can mutate the session.
      vi.mocked(catalogRuntime.loadProviderScopedThinkingCatalog).mockImplementationOnce(
        async (params) => {
          stored.mockReturnValue(bundle(300));
          expect(await applyRemoteModelCatalogUpdate(() => config)).toBe("published");
          expect(before.isCurrent()).toBe(false);
          const { loadProviderScopedThinkingCatalog } = await import("./prepared-model-catalog.js");
          return await loadProviderScopedThinkingCatalog(params);
        },
      );
      const sessionKey = "agent:default:main";
      const sessionEntry: SessionEntry = { sessionId: "codex-selection", updatedAt: 1 };
      const sessionStore = { [sessionKey]: sessionEntry };
      const reply = await handleDirectiveOnly({
        cfg: config,
        agentId: "default",
        directives: parseInlineSessionDirectives(`/model ${model} --runtime codex`),
        sessionEntry,
        sessionStore,
        sessionKey,
        runtimePolicySessionKey: sessionKey,
        elevatedEnabled: false,
        elevatedAllowed: false,
        defaultProvider: "custom",
        defaultModel: "remote-200",
        provider: "custom",
        model: "remote-200",
        aliasIndex: { byAlias: new Map(), byKey: new Map() },
        allowedModelKeys: new Set([model]),
        allowedModelCatalog: [row],
        resetModelOverride: false,
        initialModelLabel: "custom/remote-200",
        formatModelSwitchEvent: (label) => `Model switched to ${label}.`,
      });
      expect(captureRemoteModelCatalogSnapshot()?.generatedAt, reply?.text).toBe(300);
      if (change === "removes") {
        expect(reply).toMatchObject({
          isError: true,
          text: expect.stringContaining('Runtime "codex" is not available'),
        });
        expect(sessionStore[sessionKey].agentRuntimeOverride).toBeUndefined();
      } else {
        expect(reply?.isError, reply?.text).not.toBe(true);
        expect(reply?.text).toContain(model);
        expect(sessionStore[sessionKey]).toMatchObject({
          providerOverride: row.provider,
          modelOverride: row.id,
          agentRuntimeOverride: "codex",
        });
      }
    },
  );

  it.each(["running", "queued"] as const)(
    "reacquires only the %s scoped native discovery after a compatible replacement",
    async (mode) => {
      const provider = "acp-kilocode";
      const blockerProvider = "acp-blocker";
      const stale = { provider, id: "retired", name: "Retired", nativeRuntime: provider };
      const next = { provider, id: "current", name: "Current", nativeRuntime: provider };
      const started = createDeferred();
      const blockerStarted = createDeferred();
      const releaseBlocker = createDeferred();
      const releaseOld = createDeferred();
      const releaseNew = createDeferred();
      let replacing = false;
      const discover = vi.fn(async () => {
        if (!replacing) {
          started.resolve();
          await releaseOld.promise;
          return [stale];
        }
        await releaseNew.promise;
        return [next];
      });
      const blocker = vi.fn(async () => {
        blockerStarted.resolve();
        await releaseBlocker.promise;
        return [];
      });
      const unrelated = vi.fn(async () => []);
      mocks.loadAgentRuntimePluginRegistryHandle.mockImplementation(() => {
        const registry = createEmptyPluginRegistry();
        for (const [id, loadModelCatalog, declared] of [
          [blockerProvider, blocker, true],
          [provider, discover, true],
          // Ordinary discovery can probe undeclared harnesses. Replay must not.
          ["acp-unrelated", unrelated, false],
        ] as const) {
          registry.agentHarnesses.push(
            ...harnessRegistry(id, {
              id,
              ...(declared ? { modelCatalogProviderIds: [id] } : {}),
              loadModelCatalog,
            }).agentHarnesses,
          );
        }
        return registry;
      });
      await startGateway();
      const input = fixture.agentInput("default", config);
      const original = getPreparedModelRuntimeSnapshot(input)!;
      const held =
        mode === "queued"
          ? original.loadNativeModelCatalog!({
              provider: blockerProvider,
              modelId: "held",
              runtime: blockerProvider,
            }).catch((error: unknown) => error)
          : undefined;
      let retired: Promise<unknown> | undefined;
      try {
        if (held) {
          await blockerStarted.promise;
        }
        retired = original.loadFullModelCatalog!({
          refresh: true,
          providerIds: [provider],
          wait: true,
        }).catch((error: unknown) => error);
        if (mode === "running") {
          await started.promise;
        } else {
          expect(original.readFullModelCatalog!()?.pendingProviders).toContain(blockerProvider);
          expect(discover).not.toHaveBeenCalled();
        }
        replacing = true;
        stored.mockReturnValue(bundle(300));
        expect(await applyRemoteModelCatalogUpdate(() => config)).toBe("published");
        const replacement = getPreparedModelRuntimeSnapshot(input)!;
        expect(replacement).not.toBe(original);
        expect(replacement.readFullModelCatalog!()?.pendingProviders).toEqual([provider]);
        // Settle the replacement while the old lookups remain held. Only passive reads observe it.
        await vi.waitFor(() => expect(discover).toHaveBeenCalledTimes(mode === "running" ? 2 : 1));
        releaseNew.resolve();
        await vi.waitFor(() => {
          const published = replacement.readFullModelCatalog!();
          expect(published?.entries).toContainEqual(expect.objectContaining(next));
          expect(published?.pendingProviders).toBeUndefined();
        });
        expect(unrelated).not.toHaveBeenCalled();
        expect(blocker).toHaveBeenCalledTimes(mode === "running" ? 0 : 1);
        releaseOld.resolve();
        releaseBlocker.resolve();
        expect(await retired).toBeInstanceOf(PreparedModelRuntimePublicationSupersededError);
        expect(replacement.readFullModelCatalog!()?.entries).not.toContainEqual(
          expect.objectContaining(stale),
        );
      } finally {
        releaseOld.resolve();
        releaseNew.resolve();
        releaseBlocker.resolve();
        await Promise.all([retired, held]);
      }
    },
  );

  const mirror = "https://catalog-mirror.example.test/models/v3/catalog.json";
  const changed: OpenClawConfig = {
    ...config,
    models: { ...config.models, catalogRefresh: { url: mirror } },
  };

  /** Starts the Gateway's catalog check owner, then changes its source inside a reload operation. */
  async function changeSourceDuringReload() {
    await startGateway();
    // Like the metadata loader, a snapshot belongs to the plugin inventory that read it.
    const metadata = await pluginMetadata.resolvePluginMetadataSnapshotAsync({ config });
    vi.spyOn(pluginMetadata, "resolvePluginMetadataSnapshotAsync").mockImplementation(async () => {
      const snapshot = { ...metadata };
      bindPluginMetadataSnapshotCache(snapshot, getPluginCache());
      return snapshot;
    });
    let current = config;
    vi.spyOn(remoteRefresh, "refreshRemoteModelCatalog").mockImplementation(async () => ({
      status: "updated",
      generatedAt: 300,
      providers: 1,
      models: 1,
    }));
    const clock = createGatewaySchedulerClock(Date.now());
    const lifecycle = createGatewayUpdateLifecycle(createTestGatewayScheduler(clock.clock));
    const adoptions: Promise<RemoteCatalogPublicationResult>[] = [];
    const check = createGatewayUpdateCheck({
      lifecycle,
      getConfig: () => current,
      log: { info: vi.fn() },
      isNixMode: false,
      applyRemoteCatalogUpdate: (signal) => {
        const adoption = applyRemoteModelCatalogUpdate(() => current, signal);
        adoptions.push(adoption);
        return adoption;
      },
    });
    check.start();
    await clock.advanceBy(0);
    expect(await adoptions[0]).toBe("unchanged");

    stored.mockReturnValue(bundle(300, mirror));
    current = changed;
    // A reload publishes config inside its plugin operation; that inventory retires when it ends.
    const operation = createPluginCache({ kind: "operation" });
    withPluginCache(operation, () => sessionChanges.emit({ all: true, scope: "config" }));
    return {
      clock,
      adoption: (index: number) => adoptions[index],
      endOperation: async () => await retirePluginCache(operation),
      stop: async () => {
        await check.stop();
        await lifecycle.stop();
      },
    };
  }

  it("adopts when the reload operation ends during the build", async () => {
    const gateway = await changeSourceDuringReload();
    try {
      const held = holdPricing();
      const check = gateway.clock.advanceBy(0);
      await held.entered;
      await gateway.endOperation();
      held.release();
      await check;

      expect(await gateway.adoption(1)).toBe("published");
      expect(captureRemoteModelCatalogStartupSnapshot()?.generatedAt).toBe(300);
    } finally {
      await gateway.stop();
    }
  });

  it("adopts when the reload operation ended before the check ran", async () => {
    const gateway = await changeSourceDuringReload();
    try {
      await gateway.endOperation();
      await gateway.clock.advanceBy(0);

      expect(await gateway.adoption(1)).toBe("published");
      expect(captureRemoteModelCatalogStartupSnapshot()?.generatedAt).toBe(300);
    } finally {
      await gateway.stop();
    }
  });

  it("keeps reply dispatch published after the reload operation ends", async () => {
    const gateway = await changeSourceDuringReload();
    try {
      await gateway.clock.advanceBy(0);
      expect(await gateway.adoption(1)).toBe("published");
      await gateway.endOperation();

      expect(await replyDispatchAgent()).toBe("default");
    } finally {
      await gateway.stop();
    }
  });

  it("keeps later scheduled checks working after the reload operation ends", async () => {
    const gateway = await changeSourceDuringReload();
    try {
      await gateway.clock.advanceBy(0);
      expect(await gateway.adoption(1)).toBe("published");
      await gateway.endOperation();

      stored.mockReturnValue(bundle(400, mirror));
      await gateway.clock.advanceBy(remoteRefresh.REMOTE_MODEL_CATALOG_TTL_MS);
      expect(await gateway.adoption(2)).toBe("published");
      expect(captureRemoteModelCatalogStartupSnapshot()?.generatedAt).toBe(400);
      expect(await replyDispatchAgent()).toBe("default");
    } finally {
      await gateway.stop();
    }
  });
});
