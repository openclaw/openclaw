import type { PluginDependencyPlan } from "../../../../packages/gateway-protocol/src/schema/plugin-dependency-plan.js";
import type {
  PluginsSkillsReadParams,
  PluginsSkillsReadResult,
} from "../../../../packages/gateway-protocol/src/schema/plugin-skills.js";
import { pluginCatalogIdFromRouteSuffix } from "../../../../packages/plugin-package-contract/src/catalog-route.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { formatUiError } from "../format-error.ts";
import { createGatewayConnectionLifecycle } from "../gateway-connection-lifecycle.ts";
import { t } from "../reactive/i18n.ts";
import type { PluginInstallRequest } from "./index.ts";

export type PluginDependency = {
  id: string;
  name: string;
  bins: string[];
  installed: boolean;
  blocked?: string;
  description?: string;
} & (
  | { kind?: "cli"; source: PluginsSkillsReadParams; digest: string; installId?: string }
  | {
      kind: "plugin";
      catalogId?: string;
      request?: PluginInstallRequest;
      runtimeIds?: readonly string[];
    }
  | { kind: "blocked" }
  | { kind: "skill-cli"; skillName: string; installId: string }
);

export function cliDependencyRows(
  dependencies: Pick<
    NonNullable<PluginsSkillsReadResult["dependencies"]>,
    "binaries" | "installers"
  >,
  origin:
    | { source: PluginsSkillsReadParams; digest: string }
    | { skillName: string; skillKey: string },
): PluginDependency[] {
  const plugin = "source" in origin;
  const covered = new Set<string>();
  const rows: PluginDependency[] = [];
  for (const installer of dependencies.installers) {
    const binaries = dependencies.binaries.filter((bin) => installer.bins.includes(bin.name));
    if (!binaries.length || binaries.every((bin) => covered.has(bin.name))) {
      continue;
    }
    binaries.forEach((bin) => covered.add(bin.name));
    rows.push({
      id: installer.recipeDigest
        ? "cli:" + installer.recipeDigest
        : JSON.stringify(
            plugin ? [origin.source, installer.id, origin.digest] : [origin.skillKey, installer.id],
          ),
      name: installer.specifier ?? installer.label,
      description: plugin
        ? installer.kind + " · " + binaries.map((bin) => bin.name).join(", ")
        : undefined,
      bins: plugin
        ? binaries.map((bin) => bin.name)
        : installer.bins.filter((bin) => binaries.some((binary) => binary.name === bin)),
      installed: binaries.every((bin) => bin.installed),
      blocked: installer.ready
        ? undefined
        : t("chat.clawhub.installerMissing", { name: installer.reason ?? installer.kind }),
      ...(plugin ? origin : { kind: "skill-cli", skillName: origin.skillName }),
      installId: installer.id,
    });
  }
  for (const binary of dependencies.binaries) {
    if (!covered.has(binary.name)) {
      rows.push({
        id: plugin ? JSON.stringify([origin.source, binary.name]) : "missing:" + binary.name,
        name: binary.name,
        bins: [binary.name],
        installed: binary.installed,
        blocked: binary.installed ? undefined : t("chat.clawhub.noInstaller"),
        ...(plugin ? origin : { kind: "blocked" }),
      });
    }
  }
  return rows;
}

export function mergePluginDependencies(rows: readonly PluginDependency[]): PluginDependency[] {
  const merged = new Map<string, PluginDependency>();
  const packages = new Map<string, { version?: string; id?: string }>();
  const identities = new Map<string, { packageName: string; version?: string }>();
  for (const row of rows) {
    const previous = merged.get(row.id);
    if (row.kind === "plugin" && row.request?.source === "clawhub") {
      const request = row.request;
      const previousPackage = packages.get(request.packageName);
      const ownerConflict =
        previous?.kind === "plugin" &&
        previous.request?.source === "clawhub" &&
        previous.request.packageName !== request.packageName;
      const runtimeIds = row.runtimeIds ?? [request.expectedPluginId ?? row.id];
      const runtimeConflict = runtimeIds.find((id) => {
        const provider = identities.get(id.toLowerCase());
        return (
          provider &&
          (provider.packageName !== request.packageName || provider.version !== request.version)
        );
      });
      if (
        ownerConflict ||
        runtimeConflict ||
        (previousPackage &&
          (previousPackage.version !== request.version ||
            previousPackage.id !== request.expectedPluginId))
      ) {
        const name = runtimeConflict ?? request.packageName;
        const id = "conflict:" + name;
        merged.set(id, {
          kind: "blocked",
          id,
          name,
          bins: [],
          installed: false,
          blocked: t("chat.clawhub.dependencyVersionConflict", { name }),
        });
      }
      packages.set(request.packageName, { version: request.version, id: request.expectedPluginId });
      for (const id of runtimeIds) {
        identities.set(id.toLowerCase(), {
          packageName: request.packageName,
          version: request.version,
        });
      }
    }
    if (!previous) {
      merged.set(row.id, row);
    } else if (
      row.kind !== "plugin" &&
      row.kind !== "blocked" &&
      previous.kind !== "plugin" &&
      previous.kind !== "blocked"
    ) {
      merged.set(row.id, {
        ...(previous.installed && !row.installed ? row : previous),
        installed: previous.installed && row.installed,
        bins: [...new Set([...previous.bins, ...row.bins])],
      });
    }
  }
  return [...merged.values()];
}

export type DependencyInstallProgress = {
  reviewedRows: readonly PluginDependency[];
  running: boolean;
  active?: string;
  completed: ReadonlySet<string>;
  error?: string;
  warnings: string[];
};

const owners = new WeakMap<ApplicationGateway, PluginDependencyOperations>();
export function pluginDependencyOperations(gateway: ApplicationGateway) {
  let owner = owners.get(gateway);
  if (!owner) {
    owner = new PluginDependencyOperations(gateway);
    owners.set(gateway, owner);
  }
  return owner;
}

class PluginDependencyOperations {
  readonly progress = new Map<string, DependencyInstallProgress>();
  private readonly pending = new Map<string, Promise<boolean>>();
  private readonly listeners = new Set<() => void>();
  private readonly connection;

  constructor(gateway: ApplicationGateway) {
    this.connection = createGatewayConnectionLifecycle(gateway.snapshot);
    gateway.subscribe((snapshot) => {
      if (this.connection.transition(snapshot)) {
        this.progress.clear();
        this.pending.clear();
        this.publish();
      }
    });
  }

  subscribe(notify: () => void) {
    this.listeners.add(notify);
    return () => this.listeners.delete(notify);
  }

  private publish() {
    this.listeners.forEach((notify) => notify());
  }

  run(
    key: string,
    rows: readonly PluginDependency[],
    agentId?: string,
    installPlugin?: (
      row: Extract<PluginDependency, { kind: "plugin" }>,
    ) => Promise<{ warnings?: string[] }>,
  ): Promise<boolean> {
    const pending = this.pending.get(key);
    if (pending) {
      return pending;
    }
    const scope = this.connection.capture();
    if (!scope || rows.some((row) => !row.installed && row.blocked)) {
      return Promise.resolve(false);
    }
    const previous = this.progress.get(key);
    const retained = previous?.reviewedRows === rows ? previous.completed : undefined;
    const progress: DependencyInstallProgress = {
      reviewedRows: rows,
      running: true,
      completed: new Set(
        rows.filter((row) => row.installed || retained?.has(row.id)).map((row) => row.id),
      ),
      warnings: [],
    };
    this.progress.set(key, progress);
    this.publish();
    const publish = () => {
      if (this.connection.isCurrent(scope) && this.progress.get(key) === progress) {
        this.publish();
      }
    };
    const run = async () => {
      try {
        for (const row of rows) {
          if (progress.completed.has(row.id)) {
            continue;
          }
          if (!this.connection.isCurrent(scope)) {
            return false;
          }
          progress.active = row.id;
          publish();
          if (row.kind === "blocked") {
            throw new Error(row.blocked);
          }
          if (row.kind === "plugin") {
            if (!row.request || !installPlugin) {
              throw new Error(t("chat.clawhub.dependenciesUnavailable"));
            }
            const result = await installPlugin(row);
            progress.warnings.push(...(result.warnings ?? []));
          } else {
            const result = await scope.client.request<{
              ok: boolean;
              message: string;
              warnings?: string[];
            }>("skills.install", {
              ...(row.kind === "skill-cli"
                ? { name: row.skillName, installId: row.installId }
                : {
                    source: "plugin",
                    plugin: row.source,
                    installId: row.installId,
                    digest: row.digest,
                  }),
              ...(agentId ? { agentId } : {}),
            });
            if (!result.ok) {
              throw new Error(result.message);
            }
            progress.warnings.push(...(result.warnings ?? []));
          }
          progress.completed = new Set([...progress.completed, row.id]);
          publish();
        }
        return this.connection.isCurrent(scope);
      } catch (error) {
        progress.error = formatUiError(error);
        return false;
      } finally {
        progress.running = false;
        progress.active = undefined;
        publish();
      }
    };
    const promise = run().finally(() => {
      if (this.pending.get(key) === promise) {
        this.pending.delete(key);
      }
    });
    this.pending.set(key, promise);
    return promise;
  }
}

export function pluginDependencyRow(
  dependency: Pick<
    PluginDependencyPlan["plugins"][number],
    "id" | "ref" | "version" | "name" | "installed" | "runtimeIds"
  >,
): Extract<PluginDependency, { kind: "plugin" }> {
  const catalogId = dependency.ref
    ? pluginCatalogIdFromRouteSuffix(dependency.ref.replace(/^@/u, ""))
    : undefined;
  return {
    kind: "plugin",
    id: "plugin:" + dependency.id,
    name: dependency.name,
    bins: [],
    description: dependency.ref ? dependency.ref + "@" + dependency.version : dependency.id,
    installed: dependency.installed,
    runtimeIds: dependency.runtimeIds,
    catalogId: catalogId ?? undefined,
    request:
      dependency.ref && dependency.version
        ? {
            source: "clawhub",
            packageName: dependency.ref,
            version: dependency.version,
            expectedPluginId: dependency.id,
          }
        : undefined,
  };
}

export async function readPluginDependencies(
  client: GatewayBrowserClient,
  catalogId: string,
  version: string,
  skills: readonly { name: string }[],
  signal: AbortSignal,
  plan?: PluginDependencyPlan,
  installedPluginId?: string,
) {
  const rows: PluginDependency[] = [];
  for (const dependency of plan?.plugins ?? []) {
    signal.throwIfAborted();
    const row = pluginDependencyRow(dependency);
    if (row.catalogId && dependency.version && dependency.skills.length) {
      rows.push(
        ...(await readPluginDependencies(
          client,
          row.catalogId,
          dependency.version,
          dependency.skills,
          signal,
          undefined,
          dependency.installed ? (dependency.installedPluginId ?? dependency.id) : undefined,
        )),
      );
    }
    rows.push(row);
  }
  for (const blocker of plan?.blockers ?? []) {
    rows.push({
      kind: "blocked",
      id: "blocked:" + JSON.stringify(blocker.path),
      name: blocker.path.at(-1) ?? catalogId,
      bins: [],
      installed: false,
      blocked: blocker.message,
      description: blocker.path.join(" → "),
    });
  }
  for (const skill of skills) {
    signal.throwIfAborted();
    const source: PluginsSkillsReadParams = installedPluginId
      ? { source: "installed", pluginId: installedPluginId, version, skillName: skill.name }
      : { source: "catalog", catalogId, version, skillName: skill.name };
    const result = await client.request<PluginsSkillsReadResult>(
      "plugins.skills.read",
      { ...source, dependencies: true },
      { signal },
    );
    if (!result.dependencies) {
      throw new Error(t("chat.clawhub.dependenciesUnavailable"));
    }
    rows.push(
      ...cliDependencyRows(result.dependencies, { source, digest: result.dependencies.digest }),
    );
  }
  return mergePluginDependencies(rows);
}
