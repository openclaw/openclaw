import assert from "node:assert/strict";
import { expect, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { withPluginRuntimeRegistryScope } from "../plugins/runtime/gateway-request-scope.js";
import type { OpenClawPluginApi } from "../plugins/types.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { createDeferredWorkTracker } from "../shared/async-work-scope.test-support.js";
import { createDeferredCore } from "../shared/deferred.js";
import { activeSessions } from "../transcripts/capture-startup.js";
import type {
  TranscriptOccupancyWatchRequest,
  TranscriptSourceProvider,
  TranscriptStartRequest,
} from "../transcripts/provider-types.js";
import type { RecoveryFixtureFactory } from "./server-plugin-reload.recovery.test-support.js";
import {
  installGatewayStartupModuleMocks,
  installGatewaySubagentModuleLoad,
} from "./server-startup-module-mocks.test-support.js";
import { startGatewayPostAttachRuntime } from "./server-startup-post-attach.js";
import { createPreparedReadinessFixture } from "./server/readiness.test-support.js";

async function startTranscriptReloadFixtureSidecars(
  fixture: Pick<
    Awaited<ReturnType<RecoveryFixtureFactory>>,
    "runtime" | "getConfig" | "registryOwner" | "owner"
  >,
  workspaceDir: string,
  log: Parameters<typeof startGatewayPostAttachRuntime>[0]["logHooks"],
  cleanups: Array<() => Promise<void>>,
  waitForPostReadyWork?: () => Promise<void>,
) {
  const { runtime, getConfig, registryOwner, owner } = fixture;
  const idle = async () => {};
  const startupWork = new AsyncWorkScope();
  const startupModuleRestorers: Array<() => void> = [];
  const sidecars = runtime.runtimeState.gatewayLifetimeSidecars;
  cleanups.push(async () => {
    try {
      startupWork.beginClose();
      await sidecars.stop().catch(() => {});
      await runtime.runtimeState.postReadySidecars.stop().catch(() => {});
      await startupWork.drain();
    } finally {
      startupModuleRestorers.toReversed().forEach((restore) => restore());
    }
  });
  await installGatewaySubagentModuleLoad(idle, idle, startupModuleRestorers);
  const config = getConfig();
  installGatewayStartupModuleMocks(
    {
      logGatewayStartup: () => {},
      refreshLatestUpdateRestartSentinel: async () => null,
      createGatewayUpdateCheck: () => ({
        initialize: async () => ({
          root: null,
          status: { root: null, installKind: "unknown", packageManager: "unknown" },
          installReceipt: null,
        }),
        start: () => {},
        stop: idle,
      }),
      warmSystemCa: idle,
    },
    startupModuleRestorers,
  );
  const startup = await startGatewayPostAttachRuntime({
    scheduler: runtime.scheduler,
    minimalTestGateway: false,
    cfgAtStart: config,
    getConfig,
    getReadiness: createPreparedReadinessFixture(() => ({
      ready: true,
      coreReady: true,
      failing: [],
      uptimeMs: 0,
    })),
    port: 0,
    log,
    isNixMode: false,
    broadcastToConnIds: vi.fn(),
    getClientConnIds: () => new Set(),
    gatewayPluginConfigAtStart: config,
    activationSourceConfig: config,
    pluginManifestRecords: [],
    pluginRegistry: registryOwner.registry,
    defaultWorkspaceDir: workspaceDir,
    deps: {},
    startChannels: idle,
    resolveGatewayContext: () => undefined,
    logHooks: log,
    logChannels: log,
    unlockStartupMethods: () => {},
    waitForPostReadyWork,
    isClosing: () => startupWork.isClosing,
    getCurrentPluginRegistry: () => registryOwner.registry,
    shouldStartPluginServices: () =>
      owner.currentServices() === null && owner.getReloadStatus() === undefined,
    onPostReadySidecars: runtime.runtimeState.postReadySidecars.publish,
    onGatewayLifetimeSidecars: sidecars.publish,
    unregisterConnectionDependentSidecar: vi.fn(),
    trackStartupWork: createDeferredWorkTracker(startupWork),
  });
  cleanups.push(() => startup.stopGatewayUpdateCheck());
  return sidecars;
}

function registerTranscriptFixture(api: OpenClawPluginApi, owner: "first" | "sibling") {
  const watches: TranscriptOccupancyWatchRequest[] = [];
  const captures: TranscriptStartRequest[] = [];
  let nextCapture = createDeferredCore();
  const unwatch = vi.fn();
  const stop = vi.fn<NonNullable<TranscriptSourceProvider["stop"]>>(async ({ sessionId }) => ({
    ok: true,
    sessionId,
  }));
  api.registerTranscriptSourceProvider({
    id: `${owner}-capture`,
    aliases: [`${owner}-room`, ...(owner === "first" ? ["sibling-capture"] : [])],
    name: owner,
    sourceKinds: ["live-audio"],
    watchOccupancy: async (request) => {
      watches.push(request);
      request.onOccupied();
      return { ok: true, value: { stop: unwatch } };
    },
    start: async (request) => {
      captures.push(request);
      nextCapture.resolve();
      nextCapture = createDeferredCore();
      return { ok: true, session: request.session };
    },
    stop,
  });
  const waitForCapture = async (count: number, signal: AbortSignal) => {
    while (captures.length < count) {
      await racePromiseWithAbortSignal(nextCapture.promise, signal);
    }
  };
  return {
    watches,
    captures,
    unwatch,
    stop,
    waitForCapture,
    getActiveCaptureForChannel(source: { guildId: string; channelId: string }) {
      // Concurrent startup can deliver captures in a different order than their config entries.
      const request = captures.find(
        ({ session }) =>
          session.source.guildId === source.guildId &&
          session.source.channelId === source.channelId,
      );
      assert(request);
      const capture = activeSessions.get(request.session.sessionId);
      assert(capture);
      expect(capture.phase).toBe("active");
      return capture;
    },
    async waitForActiveCapture(count: number, signal: AbortSignal) {
      // Gateway readiness precedes deferred capture startup and its session write.
      await waitForCapture(count, signal);
      await vi.waitFor(() => {
        expect(captures).toHaveLength(count);
        expect(activeSessions.get(captures[count - 1]!.session.sessionId)?.phase).toBe("active");
      });
      return captures[count - 1]!;
    },
  };
}

function createTranscriptFixtures() {
  const providers = {
    first: [] as ReturnType<typeof registerTranscriptFixture>[],
    sibling: [] as ReturnType<typeof registerTranscriptFixture>[],
  };
  return {
    providers,
    register: (api: OpenClawPluginApi, owner: "first" | "sibling") => {
      providers[owner].push(registerTranscriptFixture(api, owner));
    },
  };
}

type TranscriptProvider = ReturnType<typeof registerTranscriptFixture>;

export async function createTranscriptRecoveryFixture(
  {
    createRecoveryFixture,
    log,
    cleanups,
  }: {
    createRecoveryFixture: RecoveryFixtureFactory;
    log: Parameters<typeof startTranscriptReloadFixtureSidecars>[2];
    cleanups: Array<() => Promise<void>>;
  },
  stateDir: string,
  config: OpenClawConfig,
  options: NonNullable<Parameters<RecoveryFixtureFactory>[0]> & {
    ready?: Promise<void>;
    onlySibling?: boolean;
  } = {},
) {
  const { ready, onlySibling, ...fixtureOptions } = options;
  const { providers, register } = createTranscriptFixtures();
  const fixture = await createRecoveryFixture({
    config,
    abortOnCandidateStart: false,
    register: (api, owner) => {
      if (!onlySibling || owner === "sibling") {
        register(api, owner);
      }
    },
    ...fixtureOptions,
  });
  const sidecars = await withPluginRuntimeRegistryScope(fixture.registryOwner.registry, () =>
    startTranscriptReloadFixtureSidecars(
      fixture,
      stateDir,
      log,
      cleanups,
      ready ? () => ready : undefined,
    ),
  );
  return {
    fixture,
    sidecars,
    providers,
    first: providers.first[0]!,
    sibling: providers.sibling[0]!,
  };
}

export function expectWatch(
  provider: TranscriptProvider,
  config: OpenClawConfig,
  channelId: string,
  index = -1,
) {
  const watch = provider.watches.at(index);
  expect([watch?.cfg, watch?.source.channelId]).toEqual([config, channelId]);
}

export async function stopTranscripts(
  sidecars: Awaited<ReturnType<typeof createTranscriptRecoveryFixture>>["sidecars"],
  sibling: TranscriptProvider,
) {
  await sidecars.stop();
  expect(activeSessions.size).toBe(0);
  expect(sibling.unwatch).toHaveBeenCalledOnce();
}
