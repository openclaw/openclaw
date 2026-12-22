import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector/promises";
import { registerHooks } from "node:module";
import { loadavg, tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { getFreePort } from "../lib/gateway-bench-probes.ts";
import { BASE_GATEWAY_BENCH_CONFIG, createGatewayBenchEnv } from "../lib/gateway-bench-runtime.ts";
import { registerPerfOwnerReplacement } from "../lib/perf-owner-replacement.ts";

type WorkCounts = {
  registryReads: number;
  snapshotInputLoads: number;
  manifestRegistryLoads: number;
};

type PhaseMetrics = {
  wallMs: number;
  cpuMs: number;
  peakRssMb: number;
  counts: WorkCounts;
};

type ProfileHotFrame = {
  functionName: string;
  url: string;
  lineNumber: number;
  selfMs: number;
  totalMs: number;
};

type ArmSample = {
  arm: "baseline" | "candidate";
  sampleIndex: number;
  nodeVersion: string;
  hostLoadStart: number[];
  hostLoadEnd: number[];
  peakRssMb: number;
  totalCpuMs: number;
  coldBoot6Workspaces: PhaseMetrics;
  coldConfigWide6Scope: PhaseMetrics;
  warmWorkspaceReads6: PhaseMetrics;
  addSeventhWorkspaceGatewayPatch: PhaseMetrics;
  addSeventhWorkspaceScopeReload: PhaseMetrics;
  seventhWorkspaceFollowupRead: PhaseMetrics;
  ownerReloadFreshness: PhaseMetrics & {
    observedDescriptionBefore: string;
    observedDescriptionAfter: string;
    postOwnerReloadWarmCounts: WorkCounts;
  };
  profileTopFrames?: ProfileHotFrame[];
};

const WORKSPACE_COUNT = 6;
const COUNTERS_KEY = "__openclawWorkspaceMetaPerfCounts";

function getGlobalCounters(): WorkCounts {
  const holder = globalThis as Record<string, unknown>;
  let current = holder[COUNTERS_KEY] as WorkCounts | undefined;
  if (!current) {
    current = { registryReads: 0, snapshotInputLoads: 0, manifestRegistryLoads: 0 };
    holder[COUNTERS_KEY] = current;
  }
  return current;
}

function resetGlobalCounters(): void {
  const c = getGlobalCounters();
  c.registryReads = 0;
  c.snapshotInputLoads = 0;
  c.manifestRegistryLoads = 0;
}

function snapshotGlobalCounters(): WorkCounts {
  return { ...getGlobalCounters() };
}

function findFunctionBodyBrace(source: string, fnName: string): number {
  const match = new RegExp(`function\\s+${fnName}\\s*\\(`).exec(source);
  if (!match) {
    return -1;
  }
  let depth = 0;
  let i = source.indexOf("(", match.index);
  for (; i < source.length; i++) {
    const ch = source[i];
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        return source.indexOf("{", i + 1);
      }
    }
  }
  return -1;
}

function injectCounterAtFunctionEntry(
  source: string,
  fnName: string,
  counterField: keyof WorkCounts,
): { source: string; patched: boolean } {
  const braceIdx = findFunctionBodyBrace(source, fnName);
  if (braceIdx === -1) {
    return { source, patched: false };
  }
  return {
    source:
      source.slice(0, braceIdx + 1) +
      ` globalThis.${COUNTERS_KEY}.${counterField} += 1;` +
      source.slice(braceIdx + 1),
    patched: true,
  };
}

function installWorkCountHooks(): () => Record<string, boolean> {
  const inputUrl = new URL("../../src/plugins/plugin-metadata-snapshot-input.ts", import.meta.url)
    .href;
  const manifestUrl = new URL("../../src/plugins/manifest-registry-installed.ts", import.meta.url)
    .href;
  const registryUrl = new URL("../../src/plugins/plugin-registry-snapshot.ts", import.meta.url)
    .href;
  const hooked = {
    input: false,
    manifest: false,
    registry: false,
  };

  registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (url !== inputUrl && url !== manifestUrl && url !== registryUrl) {
        return result;
      }
      const source =
        typeof result.source === "string"
          ? result.source
          : result.source instanceof Uint8Array
            ? Buffer.from(result.source).toString("utf8")
            : result.source
              ? Buffer.from(
                  ArrayBuffer.isView(result.source)
                    ? new Uint8Array(
                        result.source.buffer,
                        result.source.byteOffset,
                        result.source.byteLength,
                      )
                    : new Uint8Array(result.source),
                ).toString("utf8")
              : "";
      let patched = source;
      if (url === inputUrl) {
        const res = injectCounterAtFunctionEntry(
          patched,
          "loadPluginMetadataSnapshotInput",
          "snapshotInputLoads",
        );
        patched = res.source;
        hooked.input = res.patched;
      } else if (url === manifestUrl) {
        const res = injectCounterAtFunctionEntry(
          patched,
          "loadPluginManifestRegistryForInstalledIndex",
          "manifestRegistryLoads",
        );
        patched = res.source;
        hooked.manifest = res.patched;
      } else if (url === registryUrl) {
        const res = injectCounterAtFunctionEntry(
          patched,
          "loadPluginRegistrySnapshotWithPreparedValidation",
          "registryReads",
        );
        patched = res.source;
        hooked.registry = res.patched;
      }
      return { ...result, source: patched, shortCircuit: true };
    },
  });

  return () => ({ ...hooked });
}

function writeWorkspacePlugin(
  wsDir: string,
  index: number,
  description: string,
): { pluginId: string; pluginDir: string } {
  const pluginId = `ws-plugin-${index}`;
  const pluginDir = path.join(wsDir, ".openclaw", "extensions", pluginId);
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    path.join(pluginDir, "openclaw.plugin.json"),
    JSON.stringify({
      id: pluginId,
      name: `Workspace Plugin ${index}`,
      description,
      version: "1.0.0",
      configSchema: {
        type: "object",
        properties: { revision: { type: "integer", minimum: 1 } },
        additionalProperties: false,
      },
    }),
  );
  writeFileSync(
    path.join(pluginDir, "index.cjs"),
    `module.exports = { id: ${JSON.stringify(pluginId)}, register() {} };\n`,
  );
  return { pluginId, pluginDir };
}

function summarizeCpuProfiles(
  profiles: Array<{
    nodes?: Array<{
      id: number;
      hitCount?: number;
      children?: number[];
      callFrame?: { functionName?: string; url?: string; lineNumber?: number };
    }>;
    samples?: number[];
    timeDeltas?: number[];
  }>,
  repoRoot: string,
): ProfileHotFrame[] {
  const agg = new Map<string, ProfileHotFrame>();
  for (const profile of profiles) {
    const nodes = profile.nodes ?? [];
    const samples = profile.samples ?? [];
    const deltas = profile.timeDeltas ?? [];
    const parentById = new Map<number, number>();
    for (const node of nodes) {
      for (const child of node.children ?? []) {
        parentById.set(child, node.id);
      }
    }
    const selfUs = new Map<number, number>();
    const totalUs = new Map<number, number>();
    for (let i = 0; i < samples.length; i++) {
      const id = samples[i]!;
      const dt = deltas[i] ?? 0;
      selfUs.set(id, (selfUs.get(id) ?? 0) + dt);
      const seen = new Set<number>();
      let cur: number | undefined = id;
      while (cur !== undefined && !seen.has(cur)) {
        seen.add(cur);
        totalUs.set(cur, (totalUs.get(cur) ?? 0) + dt);
        cur = parentById.get(cur);
      }
    }
    for (const node of nodes) {
      const rawUrl = node.callFrame?.url ?? "";
      if (!rawUrl || rawUrl.startsWith("node:") || rawUrl.includes("node_modules")) {
        continue;
      }
      const cleanUrl = rawUrl.startsWith("file://")
        ? path.relative(repoRoot, new URL(rawUrl).pathname)
        : rawUrl;
      if (cleanUrl.startsWith("..") || cleanUrl.startsWith("scripts/perf/")) {
        continue;
      }
      const fnName = node.callFrame?.functionName || "(anonymous)";
      const line = (node.callFrame?.lineNumber ?? 0) + 1;
      const key = `${fnName}@${cleanUrl}:${line}`;
      const existing = agg.get(key) ?? {
        functionName: fnName,
        url: cleanUrl,
        lineNumber: line,
        selfMs: 0,
        totalMs: 0,
      };
      existing.selfMs += (selfUs.get(node.id) ?? 0) / 1000;
      existing.totalMs += (totalUs.get(node.id) ?? 0) / 1000;
      agg.set(key, existing);
    }
  }
  const top = [...agg.values()]
    .filter((frame) => frame.totalMs > 0)
    .toSorted((a, b) => b.totalMs - a.totalMs || b.selfMs - a.selfMs)
    .slice(0, 10);
  for (const frame of top) {
    frame.selfMs = Number(frame.selfMs.toFixed(2));
    frame.totalMs = Number(frame.totalMs.toFixed(2));
  }
  return top;
}

function summarizeNumbers(values: number[]) {
  const sorted = [...values].toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  const p95Index = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return {
    median: Number(median.toFixed(2)),
    p95: Number(sorted[p95Index]!.toFixed(2)),
    min: Number(sorted[0]!.toFixed(2)),
    max: Number(sorted.at(-1)!.toFixed(2)),
  };
}

async function runSingleArm(options: {
  arm: "baseline" | "candidate";
  sampleIndex: number;
  ownerFile?: string;
  profile: boolean;
}): Promise<ArmSample> {
  getGlobalCounters();
  const ownerUrl = new URL("../../src/plugins/plugin-metadata-snapshot.ts", import.meta.url).href;
  const wasOwnerReplaced = registerPerfOwnerReplacement(ownerUrl, options.ownerFile);
  const getHookState = installWorkCountHooks();

  const repoRoot = path.resolve(new URL("../..", import.meta.url).pathname);
  const root = mkdtempSync(path.join(tmpdir(), `openclaw-ws-meta-gw-${options.arm}-`));
  for (const name of ["home", "tmp", "workspaces"]) {
    mkdirSync(path.join(root, name), { recursive: true });
  }
  const workspaces = Array.from({ length: WORKSPACE_COUNT + 1 }, (_, index) => {
    const dir = path.join(root, "workspaces", `ws-${index}`);
    mkdirSync(dir, { recursive: true });
    writeWorkspacePlugin(dir, index, `ws-plugin-${index}-v1`);
    return dir;
  });
  const sixWorkspaces = workspaces.slice(0, WORKSPACE_COUNT);
  const seventhWorkspace = workspaces[WORKSPACE_COUNT]!;
  const sixPluginIds = Array.from({ length: WORKSPACE_COUNT }, (_, i) => `ws-plugin-${i}`);
  const sevenPluginIds = [...sixPluginIds, `ws-plugin-${WORKSPACE_COUNT}`];

  const configPath = path.join(root, "openclaw.json");
  const port = await getFreePort();
  const token = "synthetic-workspace-metadata-cache-proof";
  process.env = createGatewayBenchEnv(path.join(root, "home"), configPath, {
    startupTrace: false,
    caseEnv: {
      OPENCLAW_STATE_DIR: root,
      OPENCLAW_SKIP_CHANNELS: "1",
      OPENCLAW_SKIP_CRON: "1",
      OPENCLAW_SKIP_CANVAS_HOST: "1",
      OPENCLAW_SKIP_PROVIDERS: "1",
      TMPDIR: path.join(root, "tmp"),
    },
  });

  const cfg = {
    ...BASE_GATEWAY_BENCH_CONFIG,
    logging: { file: path.join(root, "gateway.log"), level: "warn" },
    gateway: {
      ...BASE_GATEWAY_BENCH_CONFIG.gateway,
      port,
      auth: { mode: "token" as const, token },
      controlUi: { enabled: false, allowedOrigins: [`http://127.0.0.1:${port}`] },
    },
    agents: {
      ownership: "explicit" as const,
      defaults: {
        systemAgent: { agentId: "agent-0" },
        skipBootstrap: true,
        skills: [],
      },
      entries: Object.fromEntries(
        sixWorkspaces.map((workspace, index) => [`agent-${index}`, { workspace }]),
      ),
    },
    skills: { load: { watch: false } },
    cron: { enabled: false },
    plugins: {
      enabled: true,
      allow: sixPluginIds,
      slots: { memory: "none" },
      entries: {
        "ws-plugin-0": { enabled: true, config: { revision: 1 } },
      },
    },
  };
  writeFileSync(configPath, JSON.stringify(cfg));

  let peakRssBytes = process.memoryUsage().rss;
  let phasePeakRssBytes = peakRssBytes;
  const sampleRss = () => {
    const rss = process.memoryUsage().rss;
    if (rss > peakRssBytes) {
      peakRssBytes = rss;
    }
    if (rss > phasePeakRssBytes) {
      phasePeakRssBytes = rss;
    }
    return rss;
  };
  const rssTimer = setInterval(sampleRss, 25);
  rssTimer.unref();

  const hostLoadStart = loadavg();
  const totalCpuStart = process.cpuUsage();

  const { startGatewayServer } = await import("../../src/gateway/server.js");
  const { GatewayClient } = await import("../../src/gateway/client.js");
  const { getRuntimeConfig } = await import("../../src/config/io.js");
  const { resolveConfigWidePluginMetadataSnapshot, resolveConfigWidePluginMetadataSnapshotAsync } =
    await import("../../src/config/io.plugin-metadata.js");
  const { createPluginCache, withPluginCache } = await import("../../src/plugins/plugin-cache.js");
  const { resolvePluginMetadataSnapshot } =
    await import("../../src/plugins/plugin-metadata-snapshot.js");
  const { requestGatewayRestartWithSignalAdmission } = await import("../../src/infra/restart.js");

  assert(!options.ownerFile || wasOwnerReplaced(), "Baseline owner replacement did not load");

  const measurePhase = async <T>(
    fn: () => Promise<T> | T,
  ): Promise<{ value: T; metrics: PhaseMetrics }> => {
    resetGlobalCounters();
    phasePeakRssBytes = sampleRss();
    const cpuStart = process.cpuUsage();
    const start = performance.now();
    const value = await fn();
    const wallMs = performance.now() - start;
    const cpuDelta = process.cpuUsage(cpuStart);
    sampleRss();
    return {
      value,
      metrics: {
        wallMs: Number(wallMs.toFixed(2)),
        cpuMs: Number(((cpuDelta.user + cpuDelta.system) / 1000).toFixed(2)),
        peakRssMb: Number((phasePeakRssBytes / (1024 * 1024)).toFixed(2)),
        counts: snapshotGlobalCounters(),
      },
    };
  };

  let server: Awaited<ReturnType<typeof startGatewayServer>> | undefined;
  let client: InstanceType<typeof GatewayClient> | undefined;
  const inspector = new Session();
  if (options.profile) {
    inspector.connect();
  }

  try {
    const coldBoot = await measurePhase(async () => {
      server = await startGatewayServer(port, {
        bind: "loopback",
        controlUiEnabled: false,
        hotReloadRecovery: requestGatewayRestartWithSignalAdmission,
      });
      await server.startupSettled;
      const hello = Promise.withResolvers<void>();
      client = new GatewayClient({
        url: `ws://127.0.0.1:${port}`,
        token,
        origin: `http://127.0.0.1:${port}`,
        clientName: "openclaw-control-ui",
        mode: "webchat",
        platform: "web",
        scopes: ["operator.admin"],
        requestTimeoutMs: 120_000,
        onHelloOk: () => hello.resolve(),
        onConnectError: (error) => hello.reject(error),
      });
      client.start();
      await hello.promise;
      const configWide = resolveConfigWidePluginMetadataSnapshot({
        config: getRuntimeConfig(),
        env: process.env,
      });
      for (const id of sixPluginIds) {
        assert(configWide.byPluginId.has(id), `Expected ${id} in cold config-wide metadata`);
      }
    });

    const hookState = getHookState();
    assert(
      hookState.input && hookState.manifest && hookState.registry,
      `Work-count hooks did not all attach: ${JSON.stringify(hookState)}`,
    );

    const patchConfig = async (rawPatch: Record<string, unknown>) => {
      assert(client);
      const snap = await client.request<{ hash: string }>("config.get", {});
      return client.request("config.patch", {
        baseHash: snap.hash,
        raw: JSON.stringify(rawPatch),
      });
    };

    const until = async (predicate: () => boolean, label: string, timeoutMs = 60_000) => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate()) {
        assert(Date.now() < deadline, `Timed out waiting for: ${label}`);
        await delay(25);
      }
    };

    const warmScopeCache = createPluginCache();
    const coldConfigWide6Scope = await measurePhase(async () => {
      const snapshot = await withPluginCache(warmScopeCache, () =>
        resolveConfigWidePluginMetadataSnapshotAsync({
          config: getRuntimeConfig(),
          env: process.env,
          allowCurrent: false,
        }),
      );
      for (const id of sixPluginIds) {
        assert(snapshot.byPluginId.has(id), `Expected ${id} in cold 6-workspace scope snapshot`);
      }
    });

    const profiles: Array<Parameters<typeof summarizeCpuProfiles>[0][number]> = [];
    if (options.profile) {
      await inspector.post("Profiler.enable");
      await inspector.post("Profiler.start");
    }

    const warmReads = await measurePhase(() =>
      withPluginCache(warmScopeCache, () => {
        const runtimeCfg = getRuntimeConfig();
        for (let i = 0; i < sixWorkspaces.length; i++) {
          const snapshot = resolvePluginMetadataSnapshot({
            config: runtimeCfg,
            env: process.env,
            workspaceDir: sixWorkspaces[i],
            allowCurrent: false,
          });
          const plugin = snapshot.byPluginId.get(`ws-plugin-${i}`);
          assert.equal(plugin?.description, `ws-plugin-${i}-v1`);
        }
      }),
    );

    if (options.profile) {
      const { profile } = await inspector.post("Profiler.stop");
      profiles.push(profile);
    }

    const reloadScopeCache = createPluginCache();
    await withPluginCache(reloadScopeCache, () =>
      resolveConfigWidePluginMetadataSnapshotAsync({
        config: getRuntimeConfig(),
        env: process.env,
        allowCurrent: false,
      }),
    );

    const addSeventhGatewayPatch = await measurePhase(async () => {
      await patchConfig({
        agents: {
          entries: {
            [`agent-${WORKSPACE_COUNT}`]: { workspace: seventhWorkspace },
          },
        },
      });
      await until(
        () =>
          getRuntimeConfig().agents?.entries?.[`agent-${WORKSPACE_COUNT}`]?.workspace ===
          seventhWorkspace,
        "seventh workspace runtime config",
      );
    });

    if (options.profile) {
      await inspector.post("Profiler.start");
    }

    const addSeventhScopeReload = await measurePhase(async () => {
      const snapshot = await withPluginCache(reloadScopeCache, () =>
        resolveConfigWidePluginMetadataSnapshotAsync({
          config: getRuntimeConfig(),
          env: process.env,
          allowCurrent: false,
        }),
      );
      for (const id of sevenPluginIds) {
        assert(snapshot.byPluginId.has(id), `Expected ${id} after adding seventh workspace`);
      }
    });

    const seventhFollowup = await measurePhase(() =>
      withPluginCache(reloadScopeCache, () => {
        const snapshot = resolvePluginMetadataSnapshot({
          config: getRuntimeConfig(),
          env: process.env,
          workspaceDir: seventhWorkspace,
          allowCurrent: false,
        });
        const plugin = snapshot.byPluginId.get(`ws-plugin-${WORKSPACE_COUNT}`);
        assert.equal(plugin?.description, `ws-plugin-${WORKSPACE_COUNT}-v1`);
      }),
    );

    let profileTopFrames: ProfileHotFrame[] | undefined;
    if (options.profile) {
      const { profile } = await inspector.post("Profiler.stop");
      profiles.push(profile);
      profileTopFrames = summarizeCpuProfiles(profiles, repoRoot);
    }

    const observedDescriptionBefore =
      resolvePluginMetadataSnapshot({
        config: getRuntimeConfig(),
        env: process.env,
        workspaceDir: sixWorkspaces[0],
      }).byPluginId.get("ws-plugin-0")?.description ?? "";
    assert.equal(observedDescriptionBefore, "ws-plugin-0-v1");

    writeWorkspacePlugin(sixWorkspaces[0]!, 0, "ws-plugin-0-v2");

    const ownerReload = await measurePhase(async () => {
      await patchConfig({
        plugins: {
          entries: {
            "ws-plugin-0": { enabled: true, config: { revision: 2 } },
          },
        },
      });
      await until(
        () =>
          (getRuntimeConfig().plugins?.entries?.["ws-plugin-0"]?.config as { revision?: number })
            ?.revision === 2,
        "owner plugin reload revision 2",
      );
      const refreshed = resolvePluginMetadataSnapshot({
        config: structuredClone(getRuntimeConfig()),
        env: process.env,
        workspaceDir: sixWorkspaces[0],
      });
      const desc = refreshed.byPluginId.get("ws-plugin-0")?.description ?? "";
      assert.equal(desc, "ws-plugin-0-v2", "Owner reload must surface updated workspace metadata");
      return desc;
    });

    const postOwnerWarm = await measurePhase(() => {
      const snapshot = resolvePluginMetadataSnapshot({
        config: structuredClone(getRuntimeConfig()),
        env: process.env,
        workspaceDir: sixWorkspaces[1],
      });
      assert.equal(snapshot.byPluginId.get("ws-plugin-1")?.description, "ws-plugin-1-v1");
    });

    const totalCpuDelta = process.cpuUsage(totalCpuStart);
    const hostLoadEnd = loadavg();

    sampleRss();
    return {
      arm: options.arm,
      sampleIndex: options.sampleIndex,
      nodeVersion: process.version,
      hostLoadStart: hostLoadStart.map((v) => Number(v.toFixed(2))),
      hostLoadEnd: hostLoadEnd.map((v) => Number(v.toFixed(2))),
      peakRssMb: Number((peakRssBytes / (1024 * 1024)).toFixed(2)),
      totalCpuMs: Number(((totalCpuDelta.user + totalCpuDelta.system) / 1000).toFixed(2)),
      coldBoot6Workspaces: coldBoot.metrics,
      coldConfigWide6Scope: coldConfigWide6Scope.metrics,
      warmWorkspaceReads6: warmReads.metrics,
      addSeventhWorkspaceGatewayPatch: addSeventhGatewayPatch.metrics,
      addSeventhWorkspaceScopeReload: addSeventhScopeReload.metrics,
      seventhWorkspaceFollowupRead: seventhFollowup.metrics,
      ownerReloadFreshness: {
        ...ownerReload.metrics,
        observedDescriptionBefore,
        observedDescriptionAfter: ownerReload.value,
        postOwnerReloadWarmCounts: postOwnerWarm.metrics.counts,
      },
      ...(profileTopFrames ? { profileTopFrames } : {}),
    };
  } finally {
    clearInterval(rssTimer);
    if (options.profile) {
      inspector.disconnect();
    }
    client?.stop();
    if (server) {
      await server.close({ reason: "workspace metadata cache gateway proof finished" });
    }
    rmSync(root, { recursive: true, force: true });
  }
}

function summarizeArm(samples: ArmSample[]) {
  const summarizePhase = (pick: (sample: ArmSample) => PhaseMetrics) => ({
    wallMs: summarizeNumbers(samples.map((s) => pick(s).wallMs)),
    cpuMs: summarizeNumbers(samples.map((s) => pick(s).cpuMs)),
    peakRssMb: summarizeNumbers(samples.map((s) => pick(s).peakRssMb)),
    counts: {
      registryReads: summarizeNumbers(samples.map((s) => pick(s).counts.registryReads)),
      snapshotInputLoads: summarizeNumbers(samples.map((s) => pick(s).counts.snapshotInputLoads)),
      manifestRegistryLoads: summarizeNumbers(
        samples.map((s) => pick(s).counts.manifestRegistryLoads),
      ),
    },
  });

  return {
    samples: samples.length,
    totalCpuMs: summarizeNumbers(samples.map((s) => s.totalCpuMs)),
    peakRssMb: summarizeNumbers(samples.map((s) => s.peakRssMb)),
    coldBoot6Workspaces: summarizePhase((s) => s.coldBoot6Workspaces),
    coldConfigWide6Scope: summarizePhase((s) => s.coldConfigWide6Scope),
    warmWorkspaceReads6: summarizePhase((s) => s.warmWorkspaceReads6),
    addSeventhWorkspaceGatewayPatch: summarizePhase((s) => s.addSeventhWorkspaceGatewayPatch),
    addSeventhWorkspaceScopeReload: summarizePhase((s) => s.addSeventhWorkspaceScopeReload),
    seventhWorkspaceFollowupRead: summarizePhase((s) => s.seventhWorkspaceFollowupRead),
    ownerReloadFreshness: {
      ...summarizePhase((s) => s.ownerReloadFreshness),
      allObservedFreshAfterOwnerReload: samples.every(
        (s) =>
          s.ownerReloadFreshness.observedDescriptionBefore === "ws-plugin-0-v1" &&
          s.ownerReloadFreshness.observedDescriptionAfter === "ws-plugin-0-v2",
      ),
      postOwnerReloadWarmInputLoads: summarizeNumbers(
        samples.map((s) => s.ownerReloadFreshness.postOwnerReloadWarmCounts.snapshotInputLoads),
      ),
    },
    profileTopFrames: samples.findLast((s) => s.profileTopFrames)?.profileTopFrames ?? [],
  };
}

function runCompare(samplesCount: number, baselineRef: string): void {
  const repoRoot = path.resolve(new URL("../..", import.meta.url).pathname);
  const scriptPath = path.resolve(new URL(import.meta.url).pathname);
  const tmpDir = mkdtempSync(path.join(tmpdir(), "openclaw-ws-meta-compare-"));
  const baselineFile = path.join(tmpDir, "plugin-metadata-snapshot.baseline.ts");
  try {
    const gitShow = spawnSync(
      "git",
      ["show", `${baselineRef}:src/plugins/plugin-metadata-snapshot.ts`],
      { cwd: repoRoot, encoding: "utf8" },
    );
    assert.equal(
      gitShow.status,
      0,
      `Failed to read baseline file from ${baselineRef}: ${gitShow.stderr}`,
    );
    writeFileSync(baselineFile, gitShow.stdout, "utf8");

    const baselineSamples: ArmSample[] = [];
    const candidateSamples: ArmSample[] = [];
    const schedule: Array<{
      arm: "baseline" | "candidate";
      sampleIndex: number;
      profile: boolean;
    }> = [];
    for (let i = 0; i < samplesCount; i++) {
      const profile = i === samplesCount - 1;
      schedule.push({ arm: "baseline", sampleIndex: i + 1, profile });
      schedule.push({ arm: "candidate", sampleIndex: i + 1, profile });
    }

    for (const step of schedule) {
      const args = [
        "--import",
        "tsx",
        scriptPath,
        "--arm",
        step.arm,
        "--sample-index",
        String(step.sampleIndex),
        ...(step.arm === "baseline" ? ["--owner", baselineFile] : []),
        ...(step.profile ? ["--profile"] : []),
      ];
      const child = spawnSync(process.execPath, args, {
        cwd: repoRoot,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
      });
      if (child.status !== 0) {
        throw new Error(
          `Arm ${step.arm} sample ${step.sampleIndex} failed (exit ${child.status}):\n${child.stderr}\n${child.stdout}`,
        );
      }
      const markerLine = child.stdout
        .split("\n")
        .findLast((line) => line.startsWith("WS_META_SAMPLE "));
      assert(
        markerLine,
        `Missing WS_META_SAMPLE line for ${step.arm} sample ${step.sampleIndex}:\n${child.stdout}`,
      );
      const parsed = JSON.parse(markerLine.slice("WS_META_SAMPLE ".length)) as ArmSample;
      if (step.arm === "baseline") {
        baselineSamples.push(parsed);
      } else {
        candidateSamples.push(parsed);
      }
    }

    const headSha = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
    }).stdout.trim();
    const baselineSha = spawnSync("git", ["rev-parse", baselineRef], {
      cwd: repoRoot,
      encoding: "utf8",
    }).stdout.trim();

    console.log(
      JSON.stringify(
        {
          workload: path.relative(repoRoot, scriptPath),
          order: "ABAB interleaved",
          samplesPerArm: samplesCount,
          workspaces: WORKSPACE_COUNT,
          baselineRef,
          baselineSha,
          candidateSha: headSha,
          nodeVersion: process.version,
          hostLoadSummary: {
            baselineStarts: baselineSamples.map((s) => s.hostLoadStart[0]),
            candidateStarts: candidateSamples.map((s) => s.hostLoadStart[0]),
          },
          baseline: summarizeArm(baselineSamples),
          candidate: summarizeArm(candidateSamples),
          rawSamples: {
            baseline: baselineSamples,
            candidate: candidateSamples,
          },
        },
        null,
        2,
      ),
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

const { values } = parseArgs({
  options: {
    compare: { type: "boolean", default: false },
    samples: { type: "string", default: "5" },
    "baseline-ref": { type: "string", default: "origin/main" },
    arm: { type: "string", default: "candidate" },
    "sample-index": { type: "string", default: "1" },
    owner: { type: "string" },
    profile: { type: "boolean", default: false },
  },
});

if (values.compare) {
  const samples = Number(values.samples);
  assert(Number.isSafeInteger(samples) && samples >= 1 && samples <= 20);
  runCompare(samples, values["baseline-ref"]);
} else {
  assert(values.arm === "baseline" || values.arm === "candidate");
  const sampleIndex = Number(values["sample-index"]);
  assert(Number.isSafeInteger(sampleIndex) && sampleIndex >= 1);
  const sample = await runSingleArm({
    arm: values.arm,
    sampleIndex,
    ownerFile: values.owner ? path.resolve(values.owner) : undefined,
    profile: values.profile,
  });
  console.log("WS_META_SAMPLE", JSON.stringify(sample));
  process.exit(0);
}
