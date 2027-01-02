import path from "node:path";
import { decodeMountInfoPath } from "@openclaw/normalization-core/mountinfo-path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { isAbortError } from "../../infra/abort-signal.js";
import { isPathInside } from "../../infra/path-guards.js";
import { splitSandboxBindSpec } from "./bind-spec.js";
import { execContainer, type SandboxContainerEngine } from "./container-engine.js";
import {
  parseInspectedSandboxMounts,
  sharedSourcesOverlapWorkspace,
  resolveDockerSourceNamespace,
  translateSandboxMountSources,
  type InspectedSandboxMount,
} from "./docker-mount-source.js";
import { getSandboxHostPathPolicyKey } from "./host-paths.js";
import type { SandboxMountPlan, SandboxMountPlanInput } from "./mount-plan.prepare.js";
import { isPathInsideContainerRoot } from "./path-utils.js";
import { readPrivateSandboxRoots } from "./registry.js";
import type { SandboxRegistryEntry, SandboxBrowserRegistryEntry } from "./registry.types.js";
import { matchesSandboxWorkspaceRoot, resolveSandboxWorkspaceDir } from "./shared.js";
import { normalizeMountContainerPath } from "./workspace-mounts.js";

export type { SandboxMountPlan } from "./mount-plan.prepare.js";

export async function prepareSandboxMountPlan(
  params: Omit<SandboxMountPlanInput, "namespace"> & {
    engine: SandboxContainerEngine;
    assertCurrent?: () => void;
  },
): Promise<SandboxMountPlan> {
  const { engine, assertCurrent, ...input } = params;
  const namespace = await resolveDockerSourceNamespace(engine);
  const { prepareSandboxMounts } = await import("../../skills/runtime/refresh.js");
  return await prepareSandboxMounts(
    { ...input, namespace },
    assertCurrent,
    engine.stateGuard?.stateOwnerPath,
  );
}

export async function sharedSandboxSourcesOverlapPrivateRoots(
  sources: readonly string[],
  cfg: { workspaceRoot: string; additionalWorkspaceRoots?: readonly string[] },
) {
  return sharedSourcesOverlapWorkspace(
    sources,
    resolveSandboxWorkspaceDir(cfg.workspaceRoot, "shared"),
    true,
    "local",
    await readPrivateSandboxRoots(cfg.additionalWorkspaceRoots),
  );
}

export async function assertSharedSandboxMountPlan(
  params: {
    scopeKey: string;
    workspaceDir: string;
    cfg: Pick<SandboxMountPlanInput, "workspaceAccess"> & {
      additionalWorkspaceRoots?: readonly string[];
    };
  },
  engine: SandboxContainerEngine,
  plan: SandboxMountPlan,
  retained?: readonly InspectedSandboxMount[],
  previous?: SandboxRegistryEntry | SandboxBrowserRegistryEntry | null,
) {
  if (previous?.dockerDaemonId && !previous.backendTarget && !previous.instanceId) {
    if (
      params.scopeKey !== "shared" ||
      params.cfg.workspaceAccess !== "rw" ||
      !previous.workspaceDir ||
      !retained ||
      !(await matchesSandboxWorkspaceRoot(previous.workspaceDir, [params.workspaceDir])) ||
      (await compareSandboxMountPlan({
        engine,
        containerName: previous.containerName,
        plan,
        mounts: retained,
      })) !== "match"
    ) {
      throw new Error(
        "Cannot verify the original Docker workspace. Restore the original container and mounts before retrying.",
      );
    }
  }
  if (params.scopeKey !== "shared" || params.cfg.workspaceAccess === "rw") {
    return;
  }
  const sources = plan.binds.flatMap((bind) => splitSandboxBindSpec(bind)?.host ?? []);
  for (const mount of retained ?? []) {
    if (mount.type === "bind") {
      sources.push(mount.source);
    }
  }
  if (
    await sharedSourcesOverlapWorkspace(
      sources,
      params.workspaceDir,
      true,
      (await resolveDockerSourceNamespace(engine)) ?? "local",
      await readPrivateSandboxRoots(params.cfg.additionalWorkspaceRoots),
    )
  ) {
    throw new Error(
      "A shared sandbox mount overlaps private workspaces. Keep workspaceRoot outside the agent workspace and shared binds. Back up any runtime-only files before recreating an existing sandbox.",
    );
  }
}

function mountInspectionSignal(parent?: AbortSignal) {
  const deadline = AbortSignal.timeout(resolveTimeoutMs("sandbox.mount-inspect", 5_000));
  return parent ? AbortSignal.any([parent, deadline]) : deadline;
}

async function inspectSandboxMounts(params: {
  engine: SandboxContainerEngine;
  containerName: string;
  signal?: AbortSignal;
}) {
  const inspected = await execContainer(
    params.engine,
    [
      "inspect",
      "--format",
      '{"Mounts":{{json .Mounts}},"Tmpfs":{{json .HostConfig.Tmpfs}}}',
      params.containerName,
    ],
    { signal: mountInspectionSignal(params.signal) },
  );
  const data: unknown = JSON.parse(inspected.stdout);
  if (!isRecord(data)) {
    throw new Error("Container inspect did not return mount metadata.");
  }
  return parseInspectedSandboxMounts(data.Mounts, data.Tmpfs);
}

type ContainerMountInfo = {
  id: string;
  parent: string;
  destination: string;
  backing: string;
  writable: boolean;
};

export async function resolveSandboxContainerOnlyMounts(params: {
  engine: SandboxContainerEngine;
  containerName: string;
  assertCurrent?: () => void;
  mounts?: readonly InspectedSandboxMount[];
}): Promise<string[]> {
  params.assertCurrent?.();
  const inspected = params.mounts ?? (await inspectSandboxMounts(params));
  params.assertCurrent?.();
  const deadline = mountInspectionSignal();
  const { stdout } = await execContainer(
    params.engine,
    ["exec", params.containerName, "cat", "/proc/self/mountinfo"],
    { signal: deadline },
  ).catch((error: unknown) => {
    if (deadline.aborted && isAbortError(error)) {
      throw new Error("Sandbox container mount inspection timed out.", { cause: error });
    }
    throw error;
  });
  const entries = new Map<string, ContainerMountInfo>();
  for (const line of stdout.split("\n")) {
    if (!line) {
      continue;
    }
    const separator = line.indexOf(" - ");
    const [id, parent, device, root, destination, options] = line.slice(0, separator).split(" ");
    if (separator < 0 || !id || !parent || !device || !root || !destination || !options) {
      throw new Error("Container mountinfo returned an invalid mount entry.");
    }
    entries.set(id, {
      id,
      parent,
      destination: decodeMountInfoPath(destination),
      backing: `${device}\0${decodeMountInfoPath(root)}`,
      writable: options.split(",").includes("rw"),
    });
  }
  if (entries.size === 0) {
    throw new Error("Container mountinfo did not return a mount table.");
  }
  const byDestination = new Map<string, ContainerMountInfo[]>();
  const byParent = new Map<string, ContainerMountInfo[]>();
  const covered = new Set<string>();
  for (const entry of entries.values()) {
    const group = byDestination.get(entry.destination) ?? [];
    group.push(entry);
    byDestination.set(entry.destination, group);
    const siblings = byParent.get(entry.parent) ?? [];
    siblings.push(entry);
    byParent.set(entry.parent, siblings);
    if (entries.get(entry.parent)?.destination === entry.destination && entry.parent !== entry.id) {
      covered.add(entry.parent);
    }
  }
  const visible = (entry: ContainerMountInfo) => {
    const visited = new Set<string>();
    for (let current = entry; !visited.has(current.id);) {
      visited.add(current.id);
      const parent = entries.get(current.parent);
      if (!parent || parent.id === current.id) {
        return true;
      }
      if (parent.destination !== current.destination && covered.has(parent.id)) {
        return false;
      }
      if (
        byParent
          .get(current.parent)
          ?.some(
            (sibling) =>
              sibling.id !== parent.id &&
              sibling.destination !== current.destination &&
              isPathInsideContainerRoot(sibling.destination, current.destination),
          )
      ) {
        return false;
      }
      current = parent;
    }
    return false;
  };
  const masks = new Set(byDestination.keys());
  for (const mount of inspected) {
    const group = byDestination.get(mount.destination) ?? [];
    const tops = group.filter((entry) => !covered.has(entry.id) && visible(entry));
    const top = tops[0];
    if (
      mount.type === "bind" &&
      tops.length === 1 &&
      top &&
      top.writable === mount.writable &&
      group.every((entry) => entry.backing === top.backing)
    ) {
      masks.delete(mount.destination);
    } else {
      masks.add(mount.destination);
    }
  }
  return [...masks];
}

export async function compareSandboxMountPlan(params: {
  engine: SandboxContainerEngine;
  containerName: string;
  plan: SandboxMountPlan;
  signal?: AbortSignal;
  mounts?: readonly InspectedSandboxMount[];
}): Promise<"match" | "protected-mounts-added" | "changed"> {
  const actual = params.mounts ?? (await inspectSandboxMounts(params));
  const expected = new Map(
    params.plan.binds.flatMap((bind) => {
      const parsed = splitSandboxBindSpec(bind);
      if (!parsed) {
        return [];
      }
      return [[normalizeMountContainerPath(parsed.container), parsed]] as const;
    }),
  );
  const coversBind = (destination: string) =>
    [...expected.keys()].some((root) => isPathInside(root, destination));
  const expectedTmpfs = new Map(
    params.plan.tmpfs
      .filter((mount) => coversBind(mount.containerPath))
      .map((mount) => [mount.containerPath, mount]),
  );
  const managed = actual.filter(
    (mount) =>
      mount.type === "bind" ||
      expected.has(mount.destination) ||
      (mount.type === "tmpfs" && coversBind(mount.destination)),
  );
  const mountMatches = (mount: (typeof actual)[number]) => {
    if (mount.type === "tmpfs") {
      const tmpfs = expectedTmpfs.get(mount.destination);
      return tmpfs !== undefined && mount.writable === !tmpfs.readOnly;
    }
    const bind = expected.get(mount.destination);
    return (
      bind !== undefined &&
      mount.type === "bind" &&
      getSandboxHostPathPolicyKey(mount.source) === getSandboxHostPathPolicyKey(bind.host) &&
      mount.writable === !bind.options.split(",").includes("ro")
    );
  };
  const matches =
    managed.length === expected.size + expectedTmpfs.size && managed.every(mountMatches);
  if (matches) {
    return "match";
  }
  const actualTargets = new Set(actual.map((mount) => mount.destination));
  const added = [...params.plan.protectedTargets, ...(params.plan.pinnedAncestors ?? [])].filter(
    (target) => !actualTargets.has(target),
  );
  return actual.every((mount) => mount.type === "bind" || mount.type === "tmpfs") &&
    managed.length + added.length === expected.size + expectedTmpfs.size &&
    managed.every(mountMatches)
    ? "protected-mounts-added"
    : "changed";
}

export async function sandboxContainerShowsWorkspacePaths(params: {
  engine: SandboxContainerEngine;
  containerName: string;
  workspaceDir: string;
  containerRoot: string;
  targets: readonly string[];
  assertCurrent: () => void;
}): Promise<boolean> {
  params.assertCurrent();
  const identity = await execContainer(
    params.engine,
    ["inspect", "-f", "{{.Id}} {{.State.Running}} {{.State.Paused}}", params.containerName],
    { signal: mountInspectionSignal() },
  );
  params.assertCurrent();
  const [id, running, paused] = identity.stdout.trim().split(/\s+/u);
  if (
    !id ||
    !/^[a-f0-9]{64}$/u.test(id) ||
    !["true", "false"].includes(running ?? "") ||
    paused !== "false"
  ) {
    return false;
  }
  const selected = { ...params, containerName: id };
  const namespace = await resolveDockerSourceNamespace(params.engine);
  params.assertCurrent();
  const planned = namespace
    ? translateSandboxMountSources({
        source: params.workspaceDir,
        containerPath: params.containerRoot,
        allowedRoots: [params.workspaceDir],
        mounts: namespace,
        readOnly: true,
        shadowedTargets: [],
      })
    : [
        {
          hostPath: params.workspaceDir,
          containerPath: normalizeMountContainerPath(params.containerRoot),
        },
      ];
  const actual = await inspectSandboxMounts(selected);
  params.assertCurrent();
  const masks = running === "true" ? await resolveSandboxContainerOnlyMounts(selected) : [];
  params.assertCurrent();
  return params.targets.every((input) => {
    const target = normalizeMountContainerPath(input);
    const covering = actual
      .filter((mount) => isPathInsideContainerRoot(mount.destination, target))
      .toSorted((a, b) => b.destination.length - a.destination.length)[0];
    const expected =
      covering === undefined
        ? undefined
        : planned
            .filter((mount) => isPathInsideContainerRoot(mount.containerPath, covering.destination))
            .toSorted((a, b) => b.containerPath.length - a.containerPath.length)
            .map((mount) => ({
              hostPath: path.posix.join(
                mount.hostPath,
                path.posix.relative(mount.containerPath, covering.destination),
              ),
            }))[0];
    return (
      covering?.type === "bind" &&
      expected !== undefined &&
      getSandboxHostPathPolicyKey(covering.source) ===
        getSandboxHostPathPolicyKey(expected.hostPath) &&
      !masks.some(
        (mask) =>
          isPathInsideContainerRoot(mask, target) && mask.length >= covering.destination.length,
      )
    );
  });
}
