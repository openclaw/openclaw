import { normalizeTrimmedStringList } from "../../packages/normalization-core/src/string-normalization.js";
import { isBlockedObjectKey } from "../infra/prototype-keys.js";
import {
  parsePluginDependencyReferences,
  type PluginDependencyReferences,
} from "./plugin-dependencies-contract.js";
import { normalizePluginPolicyId } from "./plugin-policy-id.js";

export type PluginDependencyNode = {
  id: string;
  ref: string;
  version: string;
  runtimeIds?: string[];
  requiresPlugins?: string[];
  pluginDependencies?: PluginDependencyReferences;
};

type InstalledPluginDependency = {
  id: string;
  ref?: string;
  version?: string;
  enabled: boolean;
};

type ResolvedPluginDependency = InstalledPluginDependency & {
  installed: boolean;
  installedPluginId?: string;
  runtimeIds?: string[];
  path: string[];
};

type PluginDependencyBlocker = { path: string[]; message: string };

export type PluginDependencyGraph = {
  plugins: ResolvedPluginDependency[];
  blockers: PluginDependencyBlocker[];
};

export type ResolvePluginDependencyGraphOptions = {
  root: PluginDependencyNode;
  installed: readonly InstalledPluginDependency[];
  load: (ref: string, version: string) => Promise<PluginDependencyNode>;
};

type DependencyState = {
  plugin: ResolvedPluginDependency;
  edges: string[];
};

export async function resolvePluginDependencyGraph({
  root,
  installed,
  load,
}: ResolvePluginDependencyGraphOptions): Promise<PluginDependencyGraph> {
  const blockers: PluginDependencyBlocker[] = [];
  const states = new Map<string, DependencyState>();
  const packages = new Map<
    string,
    { id: string; version?: string; path: string[]; runtimeIds?: string[] }
  >();
  const metadata = new Map<string, PluginDependencyNode>([[root.ref, root]]);
  const providers = new Map(
    (root.runtimeIds ?? [root.id]).map((id) => [normalizePluginPolicyId(id), root.ref]),
  );
  const installOwners = new Map([[normalizePluginPolicyId(root.id), root.ref]]);
  const rootKey =
    root.runtimeIds && !root.runtimeIds.includes(root.id)
      ? "\0root"
      : normalizePluginPolicyId(root.id);
  const legacy: { id: string; path: string[] }[] = [];
  const installedById = new Map<string, InstalledPluginDependency[]>();
  const installedByRef = new Map<string, InstalledPluginDependency[]>();
  for (const row of installed) {
    const id = normalizePluginPolicyId(row.id);
    installedById.set(id, [...(installedById.get(id) ?? []), row]);
    if (row.ref) {
      installedByRef.set(row.ref, [...(installedByRef.get(row.ref) ?? []), row]);
    }
  }
  const block = (path: string[], message: string) => {
    blockers.push({ path: [...path], message });
  };
  const reserve = (id: string, ref: string, version: string, path: string[]) => {
    const key = normalizePluginPolicyId(id);
    const existing = states.get(key);
    if (existing) {
      if (existing.plugin.ref !== ref || existing.plugin.version !== version) {
        block(path, `Conflicting identity or version for plugin ${id}`);
      }
      return undefined;
    }
    const owner = packages.get(ref);
    if (owner && (owner.version !== version || !(owner.runtimeIds ?? [owner.id]).includes(id))) {
      block(
        path,
        `Conflicting identity or version for package ${ref} (via ${owner.path.join(" -> ")})`,
      );
      return undefined;
    }
    if (path.length > 17) {
      block(path, "Plugin dependency graph exceeds the maximum depth of 16");
      return undefined;
    }
    if (states.size >= 32) {
      block(path, "Plugin dependency graph exceeds the maximum of 32 nodes");
      return undefined;
    }
    const rows = installedById.get(key) ?? [];
    const row = rows[0];
    if (rows.length > 1) {
      block(path, `Multiple installed plugins claim identity ${id}`);
    }
    if (row && (row.ref !== ref || row.version !== version)) {
      block(
        path,
        `Installed plugin ${id} does not match ${ref}@${version}; automatic upgrades are not allowed`,
      );
    }
    if (row && !row.enabled) {
      block(path, `Installed plugin ${id} is disabled; enable it explicitly`);
    }
    const state: DependencyState = {
      plugin: { id, ref, version, installed: Boolean(row), enabled: row?.enabled ?? false, path },
      edges: [],
    };
    states.set(key, state);
    if (!owner) {
      packages.set(ref, { id, version, path });
    }
    return state;
  };
  const visit = async (node: PluginDependencyNode, state: DependencyState) => {
    const path = state.plugin.path;
    let references: PluginDependencyReferences;
    let ids: string[];
    try {
      references = parsePluginDependencyReferences(node.pluginDependencies) ?? {};
      if (
        node.requiresPlugins !== undefined &&
        (!Array.isArray(node.requiresPlugins) ||
          node.requiresPlugins.length > 32 ||
          node.requiresPlugins.some((id) => typeof id !== "string"))
      ) {
        throw new Error("requiresPlugins must contain at most 32 plugin identities");
      }
      ids = [
        ...new Set([
          ...normalizeTrimmedStringList(node.requiresPlugins),
          ...Object.keys(references),
        ]),
      ];
      if (ids.length > 32 || ids.some((id) => id.length > 214 || isBlockedObjectKey(id))) {
        throw new Error("Plugin dependencies require at most 32 safe plugin identities");
      }
    } catch (error) {
      block(
        path,
        error instanceof Error ? error.message : "Invalid plugin dependency declarations",
      );
      return;
    }
    state.edges = ids;
    for (const id of ids) {
      const dependencyPath = [...path, id];
      const reference = Object.hasOwn(references, id) ? references[id] : undefined;
      if (!reference) {
        legacy.push({ id, path: dependencyPath });
        continue;
      }
      const child = reserve(id, reference.ref, reference.version, dependencyPath);
      if (!child) {
        continue;
      }
      try {
        const loaded =
          metadata.get(reference.ref) ?? (await load(reference.ref, reference.version));
        const runtimeIds = loaded.runtimeIds ?? [loaded.id];
        if (
          !runtimeIds.includes(id) ||
          loaded.ref !== reference.ref ||
          loaded.version !== reference.version
        ) {
          block(
            child.plugin.path,
            `Loaded plugin does not match declared identity ${id} (${reference.ref}@${reference.version})`,
          );
          continue;
        }
        metadata.set(reference.ref, loaded);
        packages.get(reference.ref)!.runtimeIds = runtimeIds;
        const installOwner = normalizePluginPolicyId(loaded.id);
        const existingOwner = installOwners.get(installOwner);
        if (existingOwner && existingOwner !== reference.ref) {
          block(dependencyPath, `Conflicting package installation identity ${loaded.id}`);
        } else {
          installOwners.set(installOwner, reference.ref);
        }
        for (const runtimeId of runtimeIds) {
          const key = normalizePluginPolicyId(runtimeId);
          const provider = providers.get(key);
          if (provider && provider !== reference.ref) {
            block(dependencyPath, `Conflicting identity or version for plugin ${runtimeId}`);
          } else {
            providers.set(key, reference.ref);
          }
        }
        const installedPackage = installedByRef.get(reference.ref) ?? [];
        for (const other of installedPackage) {
          if (!runtimeIds.includes(other.id)) {
            block(
              dependencyPath,
              `Installed package ${reference.ref} has a different runtime identity: ${other.id}`,
            );
          } else if (other.id !== id && other.version !== reference.version) {
            block(
              dependencyPath,
              `Installed plugin ${other.id} does not match ${reference.ref}@${reference.version}; automatic upgrades are not allowed`,
            );
          }
        }
        if (
          !child.plugin.installed &&
          installedPackage.some(
            (other) => runtimeIds.includes(other.id) && other.version === reference.version,
          )
        ) {
          block(
            dependencyPath,
            `Installed package ${reference.ref} is missing required runtime entry ${id}`,
          );
        }
        await visit(loaded, child);
      } catch {
        block(
          child.plugin.path,
          `Unable to load dependency metadata for ${reference.ref}@${reference.version}`,
        );
      }
    }
  };
  try {
    if (
      typeof root.id !== "string" ||
      !root.id ||
      root.id !== root.id.trim() ||
      root.id.length > 214 ||
      isBlockedObjectKey(root.id)
    ) {
      throw new Error("Root plugin identity must be safe and nonempty");
    }
    parsePluginDependencyReferences({ root: { ref: root.ref, version: root.version } });
  } catch (error) {
    block([root.id], error instanceof Error ? error.message : "Invalid root plugin");
    return { plugins: [], blockers };
  }
  const rootState: DependencyState = {
    plugin: {
      id: root.id,
      ref: root.ref,
      version: root.version,
      installed: false,
      enabled: false,
      path: [root.id],
    },
    edges: [],
  };
  states.set(rootKey, rootState);
  packages.set(root.ref, {
    id: root.id,
    version: root.version,
    path: [root.id],
    runtimeIds: root.runtimeIds,
  });
  await visit(root, rootState);
  for (const { id, path } of legacy) {
    const key = normalizePluginPolicyId(id);
    if (states.has(key)) {
      continue;
    }
    const rows = installedById.get(key) ?? [];
    const row = rows[0];
    if (!row) {
      block(path, `Missing package reference for required plugin ${id}`);
      continue;
    }
    if (rows.length > 1) {
      block(path, `Multiple installed plugins claim identity ${id}`);
    }
    if (!row.enabled) {
      block(path, `Installed plugin ${id} is disabled; enable it explicitly`);
    }
    if (states.size >= 32) {
      block(path, "Plugin dependency graph exceeds the maximum of 32 nodes");
      continue;
    }
    if (row.ref) {
      const owner = packages.get(row.ref);
      if (
        owner &&
        (!(owner.runtimeIds ?? [owner.id]).includes(id) || owner.version !== row.version)
      ) {
        block(
          path,
          `Conflicting identity or version for package ${row.ref} (via ${owner.path.join(" -> ")})`,
        );
      } else if (!owner) {
        packages.set(row.ref, { id, version: row.version, path });
      }
    }
    states.set(key, { plugin: { ...row, id, installed: true, path }, edges: [] });
  }
  const plugins: ResolvedPluginDependency[] = [];
  const emitted = new Set<string>([root.ref]);
  const active = new Set<string>();
  const completed = new Map<string, string[]>();
  const order = (id: string, path: string[]): string[] => {
    const key = normalizePluginPolicyId(id);
    if (active.has(key)) {
      block(path, `Plugin dependency cycle: ${path.join(" -> ")}`);
      return [];
    }
    const previous = completed.get(key);
    if (previous) {
      return previous;
    }
    const state = states.get(key);
    if (!state) {
      return [];
    }
    active.add(key);
    let longest = [state.plugin.id];
    for (const edge of state.edges) {
      const childPath = order(edge, [...path, edge]);
      if (childPath.length + 1 > longest.length) {
        longest = [id, ...childPath];
      }
    }
    active.delete(key);
    completed.set(key, longest);
    if (key !== rootKey && (!state.plugin.ref || !emitted.has(state.plugin.ref))) {
      const node = state.plugin.ref ? metadata.get(state.plugin.ref) : undefined;
      plugins.push({
        ...state.plugin,
        ...(node
          ? { id: node.id, ...(node.runtimeIds ? { runtimeIds: node.runtimeIds } : {}) }
          : {}),
        ...(state.plugin.installed && node && node.id !== state.plugin.id
          ? { installedPluginId: state.plugin.id }
          : {}),
      });
      if (state.plugin.ref) {
        emitted.add(state.plugin.ref);
      }
    }
    return longest;
  };
  const longest = order(rootKey, [root.id]);
  if (longest.length > 17) {
    block(longest, "Plugin dependency graph exceeds the maximum depth of 16");
  }
  return { plugins, blockers };
}
