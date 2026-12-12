import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runNodeScript } from "../../../test/helpers/run-node-script.js";
import { observeSqliteReadSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import * as skillPaths from "../../agents/utils/paths.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import * as boundaryFileRead from "../../infra/boundary-file-read.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { resolveRuntimeWorkerUrl } from "../../infra/runtime-worker-url.js";
import { WorkerTaskPool } from "../../infra/worker-task-pool.js";
import { setGatewayPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata-snapshot.js";
import { clearCurrentPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata-state.js";
import { writePersistedInstalledPluginIndex } from "../../plugins/installed-plugin-index-store-write.js";
import { loadInstalledPluginIndex } from "../../plugins/installed-plugin-index.js";
import { createPluginCache, withPluginCache } from "../../plugins/plugin-cache.js";
import { clearPluginMetadataLifecycleCaches } from "../../plugins/plugin-metadata-lifecycle.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { writeRegistryPackagePlugin } from "../../plugins/test-helpers/plugin-registry-snapshot.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db.js";
import { pinConfigDir } from "../../utils.js";
import * as pluginSkills from "../loading/plugin-skills.js";
import { mergeSkillRecords } from "../loading/skill-precedence.js";
import { resolveSkillDiscoveryLimits } from "../loading/skill-root-discovery.js";
import type { WorkspaceSkillSource } from "../loading/workspace-skill-sources.types.js";
import { writeSkill } from "../test-support/e2e-test-helpers.js";
import type { SkillEntry } from "../types.js";
import {
  captureSkillsDiscoveryEnvironment,
  type SkillsDiscoveryInput,
  type SkillsDiscoveryOutput,
} from "./discovery-worker-contract.js";
import { captureSkillsSourcePlanInput } from "./discovery-worker-input.js";
import { closeSkillsWatchers, refreshSkillsDiscovery } from "./refresh.js";

const worker = vi.hoisted(() =>
  vi.fn<(input: unknown) => SkillsDiscoveryOutput | Promise<SkillsDiscoveryOutput>>(),
);
vi.mock("../../infra/worker-task-server.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/worker-task-server.js")>()),
  serveWorkerTasks: (handler: (input: unknown) => SkillsDiscoveryOutput) =>
    worker.mockImplementation(handler),
}));
import "./discovery.worker.js";

type ScanRequest = Extract<SkillsDiscoveryInput, { kind: "scan" }>["requests"][number];
const request = (key: string, selection: ScanRequest["selection"]): ScanRequest => ({
  key,
  environment: captureSkillsDiscoveryEnvironment(),
  selection,
});
const write = (dir: string, name: string, description: string) =>
  writeSkill({ dir: path.join(dir, name), name, description });
const localFact = (index: number) => [`local-${index}`, `Workspace ${index}`] as const;
async function scan(requests: ScanRequest[]) {
  const result = await worker({
    kind: "scan",
    nativeMode: "auto",
    path: process.env.PATH,
    requests,
  });
  if (result.kind !== "scan") {
    throw new Error("Expected scan results");
  }
  return result.results;
}
const facts = ({ skill }: SkillEntry) => [skill.name, skill.description] as const;
function selected(
  workspaceDir: string,
  roots: WorkspaceSkillSource[],
  limits = resolveSkillDiscoveryLimits(),
  key = workspaceDir,
) {
  const sourcePlan = { workspaceDir, roots, managedSkillsDir: roots[0]!.dir, pluginSkillRoots: [] };
  return request(key, { kind: "selected", request: { sourcePlan, limits, additionalBins: [] } });
}
async function workspaces(root: string) {
  const dirs = [path.join(root, "first"), path.join(root, "second")];
  for (const [index, dir] of dirs.entries()) {
    await write(path.join(dir, "skills"), `local-${index}`, `Workspace ${index}`);
  }
  return dirs;
}

const temporary = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await closeSkillsWatchers(true);
    vi.restoreAllMocks();
    vi.useRealTimers();
    clearCurrentPluginMetadataSnapshot();
    clearPluginMetadataLifecycleCaches();
    await closeOpenClawStateDatabaseAsync();
    vi.unstubAllEnvs();
    pinConfigDir();
    cleanup();
  }),
);

it("refreshes every agent from admitted metadata without inventory fallback in a private scope", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const root = temporary.make("skills-refresh-metadata-");
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "1");
  vi.stubEnv("OPENCLAW_BUNDLED_SKILLS_DIR", path.join(root, "bundled"));
  pinConfigDir();
  const pluginRoot = path.join(root, "plugin");
  const workspaceDirs = [path.join(root, "first"), path.join(root, "second")];
  const pluginMetadataSnapshot = createPluginMetadataSnapshotFixture({
    plugins: [
      { id: "fixture", origin: "config", rootDir: pluginRoot, skills: ["guide"] },
      { id: "acpx", origin: "config", rootDir: pluginRoot, skills: ["acp"] },
    ],
  });
  for (const name of ["guide", "acp"]) {
    await writeSkill({ dir: path.join(pluginRoot, name), name, description: name });
  }
  for (const [index, workspaceDir] of workspaceDirs.entries()) {
    await writeSkill({
      dir: path.join(workspaceDir, "skills", `local-${index}`),
      name: `local-${index}`,
      description: `Workspace ${index}`,
    });
  }
  // Only replace the thread transport; refresh and the worker execute their real owners.
  vi.spyOn(WorkerTaskPool.prototype, "run").mockImplementation(async (input) =>
    worker(structuredClone(input)),
  );
  const fallback = vi.spyOn(pluginSkills, "resolvePluginSkillRoots");
  for (const enabled of [true, false]) {
    const config: OpenClawConfig = {
      agents: {
        entries: {
          main: { workspace: workspaceDirs[0] },
          second: { workspace: workspaceDirs[1] },
        },
      },
      plugins: { entries: { fixture: { enabled }, acpx: { enabled: true } } },
      acp: { enabled: false },
    };
    const params = { config, reason: "config-change" as const, pluginMetadataSnapshot };
    worker.mockClear();
    await withPluginCache(createPluginCache(), () => refreshSkillsDiscovery(params));
    expect(fallback.mock.calls.length).toBe(0);
    expect(worker.mock.calls.length).toBe(1);
    const result: SkillsDiscoveryOutput = await worker.mock.results[0]!.value;
    expect(result.kind).toBe("scan");
    if (result.kind !== "scan") {
      throw new Error("Expected scan results");
    }
    expect(
      result.results.map(({ key, sources }) =>
        mergeSkillRecords(sources.entries, key)
          .map(({ skill }) => skill.name)
          .toSorted(),
      ),
    ).toEqual(
      workspaceDirs.map((_, index) => [...(enabled ? ["guide"] : []), `local-${index}`].toSorted()),
    );
  }
});

it.each(["standalone", "gateway"])(
  "%s discovery shares plugin inventory across workspaces and follows owner publication",
  async (owner) => {
    const root = temporary.make("skills-scan-inventory-");
    const stateDir = path.join(root, "state");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "1");
    pinConfigDir();
    const pluginRoot = path.join(root, "plugin");
    const dirs = await workspaces(root);
    const config: OpenClawConfig = {
      plugins: { load: { paths: [pluginRoot] }, entries: { fixture: { enabled: true } } },
    };
    const planning = {
      config,
      bundledSkillsDir: "",
      managedSkillsDir: path.join(stateDir, "skills"),
      pluginSkillsDir: path.join(stateDir, "plugin-skills"),
    };
    writeRegistryPackagePlugin(pluginRoot, { pluginId: "fixture" });
    const publishPlugin = async (name: string) => {
      await write(pluginRoot, name, "Original");
      await fs.writeFile(
        path.join(pluginRoot, "openclaw.plugin.json"),
        JSON.stringify({ id: "fixture", configSchema: { type: "object" }, skills: [name] }),
      );
      const index = withPluginCache(createPluginCache(), () =>
        loadInstalledPluginIndex({ config, env: process.env }),
      );
      await writePersistedInstalledPluginIndex(index, { env: process.env });
      if (owner === "gateway") {
        setGatewayPluginMetadataSnapshot(
          createPluginMetadataSnapshotFixture({
            plugins: [{ id: "fixture", origin: "config", rootDir: pluginRoot, skills: [name] }],
          }),
          { config },
        );
      }
    };
    const assertInventory = async (pluginName: string, description: string) => {
      const observed = observeSqliteReadSql(requireNodeSqlite().StatementSync.prototype);
      try {
        const requests = dirs.map((workspaceDir) =>
          request(workspaceDir, {
            kind: "planned",
            plan: { input: captureSkillsSourcePlanInput(workspaceDir, planning) },
            request: { limits: resolveSkillDiscoveryLimits(), additionalBins: [] },
          }),
        );
        const results = await scan(structuredClone(requests));
        const expected = dirs.map((_, index) =>
          [localFact(index), [pluginName, description] as const].toSorted((a, b) =>
            a[0].localeCompare(b[0]),
          ),
        );
        expect(
          results.map(({ key, sources }) =>
            mergeSkillRecords(sources.entries, key)
              .map(facts)
              .toSorted((a, b) => a[0].localeCompare(b[0])),
          ),
        ).toEqual(expected);
        expect(
          observed.queries.filter((sql) =>
            /^select "state_key", "value_json" from "config_machine_state"/i.test(sql),
          ),
        ).toHaveLength(owner === "gateway" ? 0 : 1);
      } finally {
        observed.restore();
      }
    };
    await publishPlugin("original");
    await assertInventory("original", "Original");
    await write(pluginRoot, "original", "Edited");
    await assertInventory("original", "Edited");
    await publishPlugin("successor");
    await assertInventory("successor", "Original");
  },
);

it("keeps worker fingerprint and plugin skill paths stable when a generated link is toggled", async () => {
  const root = temporary.make("skills-scan-plugin-link-stability-");
  const stateDir = path.join(root, "state");
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "1");
  pinConfigDir();
  const workspaceDir = path.join(root, "workspace");
  const pluginRoot = path.join(root, "acpx");
  const skillDir = path.join(pluginRoot, "skills", "acp-router");
  await fs.mkdir(workspaceDir, { recursive: true });
  await write(path.join(pluginRoot, "skills"), "acp-router", "ACP router");
  const config: OpenClawConfig = {
    acp: { enabled: true },
    plugins: { entries: { acpx: { enabled: true } } },
  };
  const pluginMetadataSnapshot = createPluginMetadataSnapshotFixture({
    plugins: [{ id: "acpx", origin: "config", rootDir: pluginRoot, skills: ["./skills"] }],
  });
  const pluginSkillsDir = path.join(stateDir, "plugin-skills");
  const linkPath = path.join(pluginSkillsDir, "acp-router");
  const symlinkType = process.platform === "win32" ? "junction" : "dir";
  const scanOnce = async () => {
    const planInput = {
      workspaceDir,
      environment: captureSkillsDiscoveryEnvironment(),
      options: {
        config,
        bundledSkillsDir: "",
        managedSkillsDir: path.join(stateDir, "skills"),
      },
      acpRuntimeAvailable: true,
      pluginContributions: pluginSkills.capturePluginSkillContributions({
        metadataSnapshot: pluginMetadataSnapshot,
        config,
        acpRuntimeAvailable: true,
      }),
    };
    const [result] = await scan([
      request(workspaceDir, {
        kind: "planned",
        plan: { input: planInput },
        request: { limits: resolveSkillDiscoveryLimits(), additionalBins: [] },
      }),
    ]);
    const winner = mergeSkillRecords(result!.sources.entries, workspaceDir, false).find(
      ({ skill }) => skill.name === "acp-router",
    );
    return {
      fingerprint: result!.fingerprint,
      syncedContentDigest: result!.syncedContentDigest,
      winner,
    };
  };

  const withLink = await scanOnce();
  expect(fsSync.readlinkSync(linkPath)).toBe(skillDir);
  expect(withLink.winner).toBeDefined();

  // Another process publishes without acpx and removes the generated link while worker memo stays warm.
  pluginSkills.resolvePluginSkillRootsFromContributions({
    contributions: [],
    pluginSkillsDir,
  });
  await expect(fs.lstat(linkPath)).rejects.toMatchObject({ code: "ENOENT" });

  const withoutLink = await scanOnce();
  await expect(fs.lstat(linkPath)).rejects.toMatchObject({ code: "ENOENT" });
  expect(withoutLink.winner?.skill.filePath).toBe(withLink.winner?.skill.filePath);
  expect(withoutLink.winner?.skill.baseDir).toBe(withLink.winner?.skill.baseDir);
  expect(withoutLink.winner?.skill.discoveryRoot).toEqual(withLink.winner?.skill.discoveryRoot);
  expect(withoutLink.fingerprint).toBe(withLink.fingerprint);
  expect(withoutLink.syncedContentDigest).toBe(withLink.syncedContentDigest);

  fsSync.symlinkSync(skillDir, linkPath, symlinkType);
  const withRecreatedLink = await scanOnce();
  expect(withRecreatedLink.winner?.skill.filePath).toBe(withLink.winner?.skill.filePath);
  expect(withRecreatedLink.fingerprint).toBe(withLink.fingerprint);
  expect(withRecreatedLink.syncedContentDigest).toBe(withLink.syncedContentDigest);
});

it("reads deferred plugin files once while choosing different names for each workspace", async () => {
  const root = temporary.make("skills-scan-deferred-");
  const shared = path.join(root, "shared");
  await write(shared, "aaa-helper", "Helper");
  const requests: ScanRequest[] = [];
  for (const name of ["red-guide", "blue-guide"]) {
    const workspaceDir = path.join(root, name);
    await write(shared, name, "Shared");
    await write(workspaceDir, name, "Local copy");
    const roots = [workspaceDir, shared].map((dir) => ({
      dir,
      source: "openclaw-extra",
      tier: "extra" as const,
    }));
    requests.push(
      request(name, {
        kind: "selected",
        request: {
          sourcePlan: {
            workspaceDir,
            managedSkillsDir: workspaceDir,
            roots,
            pluginSkillRoots: [shared, workspaceDir].map((dir) => ({ dir, rejectHardlinks: true })),
          },
          limits: { ...resolveSkillDiscoveryLimits(), maxSkillsLoadedPerSource: 1 },
          additionalBins: [],
        },
      }),
    );
  }
  const red = path.join(shared, "red-guide", "SKILL.md");
  const stamp = new Date("2020-01-01T00:00:00Z");
  await fs.utimes(red, stamp, stamp);
  const opened = vi.spyOn(boundaryFileRead, "openRootFileSync");
  const results = await scan(requests);
  expect(
    results.map(({ sources }) =>
      mergeSkillRecords(sources.entries, root, false)
        .filter(({ skill }) => skill.name !== "aaa-helper")
        .map(facts),
    ),
  ).toEqual([[["red-guide", "Shared"]], [["blue-guide", "Shared"]]]);
  const blue = path.join(shared, "blue-guide", "SKILL.md");
  expect(opened.mock.calls.filter(([params]) => params.absolutePath === blue)).toHaveLength(1);
  opened.mockClear();
  await scan([requests[1]!]);
  expect(opened.mock.calls.filter(([params]) => params.absolutePath === red)).toHaveLength(0);

  // Same size and mtime, different file and declared name.
  const replacement = `${red}.new`;
  await fs.writeFile(
    replacement,
    (await fs.readFile(red, "utf8")).replace("red-guide", "blue-guide").replace("Shared", "Moved"),
  );
  await fs.utimes(replacement, stamp, stamp);
  await fs.rename(replacement, red);
  const [refreshed] = await scan([requests[1]!]);
  const winners = mergeSkillRecords(refreshed!.sources.entries, root, false);
  expect(winners.find(({ skill }) => skill.name === "blue-guide")?.skill.description).toBe("Moved");
});

it("reads shared skill roots once per scan while retaining workspace entries and fresh content", async () => {
  const root = temporary.make("skills-scan-shared-roots-");
  const sharedDir = path.join(root, "shared");
  const sharedFile = path.join(sharedDir, "guide", "SKILL.md");
  const dirs = await workspaces(root);
  const requests = dirs.map((workspaceDir, index) =>
    selected(workspaceDir, [
      { dir: sharedDir, source: "openclaw-managed", tier: "managed", order: index + 1 },
      { dir: path.join(workspaceDir, "skills"), source: "openclaw-workspace", tier: "workspace" },
    ]),
  );
  const opened = vi.spyOn(boundaryFileRead, "openRootFileSync");
  for (const description of ["Original", "Edited"]) {
    await write(sharedDir, "guide", description);
    opened.mockClear();
    const results = await scan(requests);
    const expected = dirs.map((_, index) => [
      ["guide", description, index + 1],
      [...localFact(index), undefined],
    ]);
    expect(
      results.map(({ sources }) =>
        sources.entries.map((entry) => [...facts(entry), entry.sourceOrder]),
      ),
    ).toEqual(expected);
    expect(opened.mock.calls.filter(([params]) => params.absolutePath === sharedFile)).toHaveLength(
      1,
    );
  }
});

it("keeps shared-root file limits and hardlink policies separate within a scan", async () => {
  const root = temporary.make("skills-scan-root-policy-");
  const sharedDir = path.join(root, "shared");
  await write(sharedDir, "guide", "Guide");
  await write(sharedDir, "linked", "Linked");
  await fs.link(path.join(sharedDir, "linked", "SKILL.md"), path.join(root, "other-link.md"));
  const policies = [
    [false, 256_000],
    [false, 1],
    [true, 256_000],
  ] as const;
  const results = await scan(
    policies.map(([rejectHardlinks, maxSkillFileBytes], index) =>
      selected(
        root,
        [{ dir: sharedDir, source: "openclaw-managed", tier: "managed", rejectHardlinks }],
        { ...resolveSkillDiscoveryLimits(), maxSkillFileBytes },
        String(index),
      ),
    ),
  );
  expect(results.map(({ sources }) => sources.entries.map(({ skill }) => skill.name))).toEqual([
    ["guide", "linked"],
    [],
    ["guide"],
  ]);
});

it("fingerprints precedence winners without resolving paths for discarded collision reports", async () => {
  const root = temporary.make("skills-scan-collisions-");
  const managed = path.join(root, "managed");
  const workspace = path.join(root, "skills");
  const execution = path.join(root, "execution");
  await write(managed, "guide", "Managed");
  await write(workspace, "guide", "Workspace");
  await write(path.join(execution, ".agents", "skills"), "extra", "Project extra");
  await write(path.join(execution, "skills"), "extra", "Execution extra");
  await write(path.join(execution, "skills"), "guide", "Execution guide");
  const input = selected(root, [
    { dir: managed, source: "openclaw-managed", tier: "managed" },
    { dir: workspace, source: "openclaw-workspace", tier: "workspace" },
  ]);
  input.selection.request.executionWorkspaceDir = execution;
  const canonicalize = vi.spyOn(skillPaths, "canonicalizePath");
  const [result] = await scan([input]);
  expect(result!.sources.entries.map(facts)).toEqual([
    ["guide", "Managed"],
    ["guide", "Workspace"],
  ]);
  const winner = result!.sources.entries[1]!;
  const extra = result!.sources.executionEntries.find(
    ({ skill }) => skill.description === "Execution extra",
  )!;
  expect(extra).toBeDefined();
  expect(result!.fingerprint).toBe(
    sha256Hex(JSON.stringify([[winner, extra], result!.sources.runtime])),
  );
  expect(canonicalize).not.toHaveBeenCalled();
});

it("preserves programmatic native policy across filesystem worker reuse", async () => {
  const runtimeUrl = (name: string) =>
    resolveRuntimeWorkerUrl({
      currentModuleUrl: import.meta.url,
      sourceWorkerName: name,
      distWorkerPath: `legacy-finalizer/src/skills/runtime/${name}.js`,
    });
  const refreshUrl = runtimeUrl("refresh");
  const result = await runNodeScript(
    (workerArgv) => [
      ...workerArgv(refreshUrl).slice(0, -1),
      "--input-type=module",
      "--eval",
      `
      import assert from "node:assert/strict";
      import fs from "node:fs/promises";
      import path from "node:path";
      import { configureFsSafeNative } from "@openclaw/fs-safe/config";
      import { FsSafeError } from "@openclaw/fs-safe/errors";
      const refresh = await import(process.argv[1]);
      const { getTrackedWorkerLifecycleSnapshot } = await import(process.argv[2]);
      const directory = process.argv[3];
      const source = path.join(directory, "source");
      await fs.mkdir(source);
      await fs.writeFile(path.join(source, "same.txt"), "same");
      configureFsSafeNative({ mode: "off" });
      const prepared = await refresh.syncSkillsFilesystem(
        { operation: "prepare", directory: path.join(directory, "target") }, undefined, () => {});
      const run = () => refresh.syncSkillsFilesystem({ operation: "copy", source,
        destination: path.join(prepared.target.directory, "skill"), target: prepared.target,
        reconcile: true }, undefined, () => {});
      try {
        for (const mode of ["off", "require", "off"]) {
          configureFsSafeNative({ mode });
          if (mode === "require") await assert.rejects(run, error =>
            error instanceof FsSafeError && error.code === "helper-unavailable");
          else await run();
        }
        assert.equal(getTrackedWorkerLifecycleSnapshot().workerLifecycle.find(
          entry => entry.script === "discovery.worker.js").started, 1);
      } finally {
        await refresh.closeSkillsWatchers(true);
      }
      `,
      refreshUrl.href,
      runtimeUrl("../../infra/worker-cpu").href,
      temporary.make("skills-native-policy-"),
    ],
    { ...process.env, NODE_OPTIONS: "--no-addons", FS_SAFE_NATIVE_MODE: "auto" },
    15_000,
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
});
