import path from "node:path";
import { formatCliCommand } from "../../cli/command-format.js";
import { root as openFsSafeRoot } from "../../infra/fs-safe.js";
import { isPathInside } from "../../infra/path-guards.js";
import { runWorkspaceFilesystemOperation } from "../workspace-filesystem.js";
import type { WorkspaceStateGuard } from "../workspace-state-store.worker-contract.js";
import {
  DOCKER_SANDBOX_ENGINE,
  execContainer,
  type SandboxContainerEngine,
} from "./container-engine.js";
import { containerState } from "./container-inspect.js";
import {
  resolveDockerSourceNamespace,
  translateSandboxMountSources,
} from "./docker-mount-source.js";
import {
  bindDockerPersistentTarget,
  captureDockerPersistentTarget,
  dockerPersistentTargetFromEngineTarget,
} from "./docker-persistent-target.js";
import {
  getSandboxHostPathPolicyKey,
  resolveSandboxHostPathViaExistingAncestor,
} from "./host-paths.js";
import {
  bindPodmanSandboxEngine,
  resolvePodmanSandboxRuntimeInfo,
  validateSandboxContainerEngineTarget,
} from "./podman-runtime.js";
import { readBrowserRegistry, readRegistry } from "./registry.js";
import type { SandboxConfig } from "./types.js";

/** A configured root may be an alias; a generated managed leaf may not. */
export async function prepareManagedSandboxWorkspaceDirectory(params: {
  cfg: SandboxConfig;
  rootDir: string;
  workspaceDir: string;
  guard?: WorkspaceStateGuard;
  assertCurrent?: () => void;
}): Promise<void> {
  const assertCurrent = () => {
    params.assertCurrent?.();
    params.guard?.assertHost?.();
  };
  assertCurrent();
  await runWorkspaceFilesystemOperation({ kind: "mkdir", dir: params.rootDir }, params.guard);
  assertCurrent();
  await assertLegacySharedWorkspaceRetired({ ...params, assertCurrent });
  const root = await openFsSafeRoot(params.rootDir, {
    mutationSymlinks: "reject",
    assertBeforeMutation: assertCurrent,
  });
  await root.mkdir(path.relative(params.rootDir, params.workspaceDir));
}

/**
 * Old shared containers mounted the namespace root, so changing future mount
 * selection cannot revoke their access. Preserve their data and writable layer
 * until the existing, exclusive runtime-recreation owner settles them.
 */
async function assertLegacySharedWorkspaceRetired(params: {
  cfg: SandboxConfig;
  rootDir: string;
  assertCurrent: () => void;
}): Promise<void> {
  const canonicalRoot = resolveSandboxHostPathViaExistingAncestor(params.rootDir);
  const [containers, browsers] = await Promise.all([readRegistry(), readBrowserRegistry()]);
  params.assertCurrent();
  // Registry workspace paths preserve original recovery custody across config
  // changes. Only the actual generation's mounts can exclude a recorded engine.
  const registered = [
    ...containers.entries.map((entry) => ({ kind: "container" as const, entry })),
    ...browsers.entries.map((entry) => ({ kind: "browser" as const, entry })),
  ].filter(({ entry }) => entry.sessionKey === "shared");
  const engines = new Map<
    string,
    { engine: SandboxContainerEngine; owners: Map<string, "container" | "browser"> }
  >();
  let currentDockerEngine: Promise<SandboxContainerEngine> | undefined;
  const resolveCurrentDockerEngine = () =>
    (currentDockerEngine ??= captureDockerPersistentTarget().then((target) =>
      target ? bindDockerPersistentTarget(target) : DOCKER_SANDBOX_ENGINE,
    ));
  const addEngine = (engine: SandboxContainerEngine, owner?: (typeof registered)[number]) => {
    const key = JSON.stringify([engine.id, engine.globalArgs ?? []]);
    let selected = engines.get(key);
    if (!selected) {
      selected = { engine, owners: new Map() };
      engines.set(key, selected);
    }
    if (owner) {
      selected.owners.set(owner.entry.containerName, owner.kind);
    }
  };
  for (const runtime of registered) {
    const backend = runtime.kind === "container" ? (runtime.entry.backendId ?? "docker") : "docker";
    if (backend !== "docker" && backend !== "podman") {
      continue;
    }
    const target = runtime.kind === "container" ? runtime.entry.backendTarget : undefined;
    let engine: SandboxContainerEngine;
    try {
      if (backend === "podman") {
        if (!target) {
          throw new Error("The shared Podman runtime has no recorded engine target.");
        }
        engine = bindPodmanSandboxEngine(target);
      } else {
        engine = target
          ? bindDockerPersistentTarget(dockerPersistentTargetFromEngineTarget(target))
          : await resolveCurrentDockerEngine();
      }
      await validateSandboxContainerEngineTarget(engine, target);
    } catch (cause) {
      const command = formatCliCommand(
        `openclaw sandbox recreate --runtime ${runtime.entry.containerName}${runtime.kind === "browser" ? " --browser" : ""}`,
      );
      throw new Error(
        `Cannot establish the workspace mounts of shared sandbox ${runtime.entry.containerName} before preparing ${params.rootDir}. ` +
          `Restore its original engine, preserve needed runtime work, and use ${command} if recreation is required.`,
        { cause },
      );
    }
    params.assertCurrent();
    addEngine(engine, runtime);
  }
  // Include unfinished allocations which reached the engine before registry
  // publication. They remain owned by their original state/deployment owner.
  if (params.cfg.backend === "docker") {
    addEngine(await resolveCurrentDockerEngine());
  } else if (params.cfg.backend === "podman") {
    const { target } = await resolvePodmanSandboxRuntimeInfo();
    addEngine(bindPodmanSandboxEngine(target));
  }
  params.assertCurrent();
  for (const { engine, owners } of engines.values()) {
    const namespace = await resolveDockerSourceNamespace(engine);
    const sources = namespace
      ? translateSandboxMountSources({
          source: params.rootDir,
          containerPath: "/workspace",
          allowedRoots: [params.rootDir],
          mounts: namespace,
          readOnly: false,
          shadowedTargets: [],
        }).map((mount) => mount.hostPath)
      : [canonicalRoot];
    const listed = await execContainer(engine, [
      "ps",
      "--all",
      "--no-trunc",
      "--format",
      "{{.ID}}\t{{.Names}}",
      "--filter",
      "label=openclaw.sandbox=1",
      "--filter",
      "label=openclaw.sessionKey=shared",
    ]);
    params.assertCurrent();
    for (const line of listed.stdout.trim().split(/\r?\n/u).filter(Boolean)) {
      const [id, name] = line.split("\t", 2);
      if (!id || !/^[a-f0-9]{64}$/u.test(id)) {
        throw new Error("Shared sandbox inventory returned an invalid runtime identity.");
      }
      const state = await containerState(engine, id, { strict: true });
      params.assertCurrent();
      // This immutable-generation label is emitted only by the canonical
      // creator after selecting the shared sibling layout or the configured
      // rw workspace. Broader binds on that generation are intentional sharing.
      // Historical registry paths can survive a workspaceRoot change and do
      // not establish this fact.
      if (!state.exists || state.sharedWorkspaceCutover) {
        continue;
      }
      // Browser images keep their image workdir, so inspect all writable mounts
      // rather than infer the legacy workspace from Config.WorkingDir.
      if (
        !state.mounts.some(
          (mount) =>
            mount.type === "bind" &&
            mount.writable &&
            sources.some((source) =>
              isPathInside(
                getSandboxHostPathPolicyKey(mount.source),
                getSandboxHostPathPolicyKey(source),
              ),
            ),
        )
      ) {
        continue;
      }
      // The physical ID is diagnostic evidence, never authority to remove a
      // different state owner's container. The native command selects a named
      // registry runtime and settles its persistent work under exclusive custody.
      const kind = name ? owners.get(name) : undefined;
      const hint = kind
        ? formatCliCommand(
            `openclaw sandbox recreate --runtime ${name}${kind === "browser" ? " --browser" : ""}`,
          )
        : "openclaw sandbox list --json";
      throw new Error(
        `Shared sandbox ${id} still has writable access to managed workspace root ${params.rootDir}. ` +
          `Existing data and runtime work were preserved. Stop the owning Gateway, recover any needed runtime files, and recreate only that runtime before retrying: ${hint}.`,
      );
    }
  }
}
