/** Loads plugin CLI registrations lazily for the command tree and plugin-owned subcommands. */
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import type { CliPluginInvocationResources } from "../cli/plugin-invocation-resources.js";
import { collectUniqueCommandDescriptors } from "../cli/program/command-descriptor-utils.js";
import { getCliPluginInvocationResources } from "../cli/runtime-cleanup-scope.js";
import { cloneEnvWithPlatformSemantics } from "../config/config-env-vars.js";
import { getRuntimeConfig } from "../config/config.js";
import { resolveStateDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  getDatabaseEngineSelection,
  installDatabaseEngineSelection,
} from "../infra/database-engine/context.js";
import { listDatabaseEngineStores } from "../infra/database-engine/registry.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveManifestActivationPluginIds } from "./activation-planner.js";
import { resolvePluginActivationSourceConfig } from "./activation-source-config.js";
import { bindPluginCliProgram } from "./cli-callback-binding.js";
import { pluginCliGatewayNodesRuntime } from "./cli-gateway-nodes-runtime.js";
import { withPluginCliServiceScheduler } from "./cli-service-scheduler.js";
import { resolvePluginControlPlaneWorkspace } from "./control-plane-workspace.js";
import { readPluginDoctorContracts } from "./doctor-contract-registry.js";
import type { PluginLoadOptions } from "./loader.js";
import {
  acquirePluginRegistryForInspection,
  loadOpenClawPluginCliRegistry,
  loadPluginRegistryHandle,
} from "./loader.js";
import { createPluginCache, withPluginCache } from "./plugin-cache.js";
import { getPluginValueInstance } from "./plugin-instance-scope.js";
import {
  resolvePluginMetadataEnvFingerprint,
  resolvePluginMetadataSnapshot,
} from "./plugin-metadata-snapshot.js";
import {
  isPluginStateEngineUnavailable,
  withConfiguredPluginStateEngine,
} from "./plugin-state-database-engine.js";
import { createEmptyPluginRegistry } from "./registry-empty.js";
import type { PluginRegistry } from "./registry.js";
import { degradedPluginMatchesRoot, findActiveDegradedPlugin } from "./runtime-degraded-state.js";
import {
  buildPluginRuntimeLoadOptions,
  type PluginRuntimeLoadContext,
} from "./runtime/load-context.js";
import { resolvePluginRuntimeLoadContext } from "./runtime/load-context.resolve.js";
import type { OpenClawPluginCliContext, OpenClawPluginCliRootCommandDescriptor } from "./types.js";

export type PluginCliLoaderOptions = Pick<PluginLoadOptions, "pluginSdkResolution">;

/** Public CLI loader options passed from command bootstrap surfaces. */
export type PluginCliPublicLoadParams = {
  cfg?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  loaderOptions?: PluginCliLoaderOptions;
  primaryCommand?: string;
  session?: PluginCliLoadSession;
};

export type PluginCliCommandGroupEntry = {
  pluginId: string;
  parentPath: readonly string[];
  placeholders: readonly OpenClawPluginCliRootCommandDescriptor[];
  names: readonly string[];
  register: (program: OpenClawPluginCliContext["program"]) => Promise<void>;
};

const log = createSubsystemLogger("plugins/cli-registry-loader");

type PreparedPluginCliLoad = {
  context: PluginRuntimeLoadContext;
  assertCurrent: () => void;
  withCache: <T>(run: () => T) => T;
  resources?: CliPluginInvocationResources;
  metadataRegistry?: Promise<PluginRegistry>;
  entries?: Promise<PluginCliCommandGroupEntry[]>;
};

export type PluginCliLoadSession = ReturnType<typeof createPluginCliLoadSession>;

/** Invocation authority closes before actions; its package generation lives through them. */
export function createPluginCliLoadSession(
  cache = createPluginCache(),
  ownership: { resources?: CliPluginInvocationResources } = {
    resources: getCliPluginInvocationResources(),
  },
) {
  const { resources } = ownership;
  const withCache = <T>(run: () => T): T => withPluginCache(cache, run);
  let closed = false;
  let current:
    | {
        key: string;
        env: NodeJS.ProcessEnv;
        sdk?: PluginCliLoaderOptions["pluginSdkResolution"];
        prepared: PreparedPluginCliLoad;
      }
    | undefined;
  const assertOpen = () => {
    if (closed) {
      throw new Error("Plugin CLI preparation is closed; start a new registration operation.");
    }
  };
  return {
    resources,
    withCache,
    readConfig: async <T>(read: () => Promise<T>): Promise<T> => {
      assertOpen();
      const result = await withCache(read);
      assertOpen();
      return result;
    },
    close: () => {
      closed = true;
      current = undefined;
    },
    resolve: (params: PluginCliPublicLoadParams): PreparedPluginCliLoad =>
      withCache(() => {
        assertOpen();
        const config = params.cfg ?? getRuntimeConfig();
        const activationSourceConfig = resolvePluginActivationSourceConfig({ config });
        const env = params.env ?? process.env;
        const key = stableStringify([
          config,
          activationSourceConfig,
          env,
          resolvePluginControlPlaneWorkspace({ config, env }),
          resolvePluginMetadataEnvFingerprint(env),
          resolveStateDir(env),
          params.primaryCommand,
        ]);
        const sdk = params.loaderOptions?.pluginSdkResolution;
        // Equal values permit package reuse, but raw/source identities retain private provenance.
        if (
          current?.key === key &&
          current.env === env &&
          current.sdk === sdk &&
          current.prepared.context.rawConfig === config &&
          current.prepared.context.activationSourceConfig === activationSourceConfig
        ) {
          return current.prepared;
        }
        const preparedEnv = cloneEnvWithPlatformSemantics(env);
        const { workspaceDir } = resolvePluginControlPlaneWorkspace({ config, env: preparedEnv });
        // An omitted execution owner means shared roots, not the validation union. Supplying
        // this original snapshot also keeps runtime/load-context's Gateway default unchanged.
        const metadataSnapshot = resolvePluginMetadataSnapshot({
          config,
          env: preparedEnv,
          workspaceDir,
          allowCurrent: false,
        });
        const context = resolvePluginRuntimeLoadContext({
          config,
          activationSourceConfig,
          env: preparedEnv,
          workspaceDir,
          metadataSnapshot,
        });
        const prepared: PreparedPluginCliLoad = {
          context,
          withCache,
          resources,
          // Metadata stays captured for this preparation; invocation closure still gates use.
          assertCurrent: assertOpen,
        };
        current = { key, sdk, env, prepared };
        return prepared;
      }),
  };
}

function withPreparedPluginCliLoad<T>(
  params: PluginCliPublicLoadParams,
  run: (prepared: PreparedPluginCliLoad) => Promise<T>,
): Promise<T> {
  const session = params.session ?? createPluginCliLoadSession();
  const config = params.cfg ?? getRuntimeConfig();
  return withConfiguredPluginStateEngine(
    {
      config,
      env: params.env,
      prepareMachineState: true,
      allowUnavailableMetadataOnly: true,
      withCache: session.withCache,
    },
    () => run(session.resolve({ ...params, cfg: config })),
  );
}

function resolvePrimaryCommandManifestPluginIds(
  context: PluginRuntimeLoadContext,
  primaryCommand: string | undefined,
): string[] | undefined {
  const normalizedPrimary = normalizeLowercaseStringOrEmpty(primaryCommand);
  if (!normalizedPrimary) {
    return undefined;
  }
  return resolveManifestActivationPluginIds({
    trigger: {
      kind: "command",
      command: normalizedPrimary,
    },
    config: context.activationSourceConfig,
    workspaceDir: context.workspaceDir,
    env: context.env,
    manifestRecords: context.manifestRegistry?.plugins,
  });
}

function pluginCliRegistrarOwnsRoot(
  entry: PluginRegistry["cliRegistrars"][number],
  primaryCommand: string,
): boolean {
  const parentPath = entry.parentPath ?? [];
  const roots =
    parentPath.length > 0
      ? [parentPath[0]]
      : [...entry.commands, ...entry.descriptors.map((descriptor) => descriptor.name)];
  return roots.includes(primaryCommand);
}

async function resolvePrimaryCommandPluginIds(
  prepared: PreparedPluginCliLoad,
  primaryCommand: string | undefined,
  loaderOptions?: PluginCliLoaderOptions,
): Promise<string[] | undefined> {
  const { context } = prepared;
  const normalizedPrimary = normalizeLowercaseStringOrEmpty(primaryCommand);
  if (!normalizedPrimary) {
    return undefined;
  }
  const manifestPluginIds = resolvePrimaryCommandManifestPluginIds(context, normalizedPrimary);
  if (manifestPluginIds && manifestPluginIds.length > 0) {
    return manifestPluginIds;
  }
  const registry = await loadPluginCliMetadataRegistryWithContext(
    prepared,
    normalizedPrimary,
    loaderOptions,
  );
  return uniqueStrings(
    registry.cliRegistrars
      .filter((entry) => pluginCliRegistrarOwnsRoot(entry, normalizedPrimary))
      .map((entry) => entry.pluginId),
  );
}

async function loadPluginCliMetadataRegistryWithContext(
  prepared: PreparedPluginCliLoad,
  primaryCommand?: string,
  loaderOptions?: PluginCliLoaderOptions,
): Promise<PluginRegistry> {
  let onlyPluginIds = resolvePrimaryCommandManifestPluginIds(prepared.context, primaryCommand);
  if (onlyPluginIds?.length === 0) {
    // Declared CLI roots are complete; only undeclared legacy registrars need discovery.
    onlyPluginIds = (prepared.context.manifestRegistry?.plugins ?? [])
      .filter((plugin) => plugin.cliCommands === undefined)
      .map((plugin) => plugin.id);
  }
  prepared.assertCurrent();
  if (onlyPluginIds?.length === 0 || isPluginStateEngineUnavailable()) {
    return createEmptyPluginRegistry();
  }
  const registry = await (prepared.metadataRegistry ??= prepared.withCache(() => {
    const options = buildPluginRuntimeLoadOptions(prepared.context, {
      ...loaderOptions,
      // The prepared record owns reuse; process caching can retain another generation's registrars.
      cache: false,
      ...(onlyPluginIds && onlyPluginIds.length > 0 ? { onlyPluginIds } : {}),
    });
    return prepared.resources
      ? prepared.resources.acquire(() =>
          acquirePluginRegistryForInspection({ ...options, mode: "cli-metadata" }),
        )
      : loadOpenClawPluginCliRegistry(options);
  }));
  return prepared.withCache(() => appendPluginRecoveryCliRegistrars(prepared, registry));
}

/** Recovery uses Doctor's selected source, never the withheld runtime or metadata entrypoint. */
async function appendPluginRecoveryCliRegistrars(
  prepared: PreparedPluginCliLoad,
  registry: PluginRegistry,
): Promise<PluginRegistry> {
  const { context } = prepared;
  for (const record of registry.plugins) {
    if (
      !record.enabled ||
      !registry.diagnostics.some(
        (diagnostic) =>
          diagnostic.pluginId === record.id && diagnostic.code === "plugin-state-migration",
      )
    ) {
      continue;
    }
    const manifest = context.manifestRegistry?.plugins.find(
      (candidate) =>
        candidate.id === record.id &&
        candidate.source === record.source &&
        candidate.rootDir === record.rootDir,
    );
    const paths = manifest?.doctorContract?.recoveryCli;
    if (!manifest || !paths?.length) {
      continue;
    }
    // The migration gate precedes quarantine in runtime loading; recovery must honor both.
    const degraded = findActiveDegradedPlugin(record.id);
    if (degraded && degradedPluginMatchesRoot(degraded, manifest.rootDir)) {
      continue;
    }
    const register = await readPluginDoctorContracts({
      config: context.config,
      env: context.env,
      manifestRegistry: { plugins: [manifest], diagnostics: [] },
      surface: "recoveryCli",
      assertCurrent: prepared.assertCurrent,
    });
    prepared.assertCurrent();
    if (!register) {
      continue;
    }
    const instance = getPluginValueInstance(register);
    if (!instance) {
      throw new Error(`Plugin ${record.id} recovery CLI has no prepared source owner`);
    }
    for (const descriptor of manifest.cliCommands ?? []) {
      const subtrees = paths.filter((segments) => segments[0] === descriptor.name);
      if (
        !subtrees.length ||
        registry.cliRegistrars.some((entry) => pluginCliRegistrarOwnsRoot(entry, descriptor.name))
      ) {
        continue;
      }
      registry.cliRegistrars.push({
        pluginId: record.id,
        source: record.source,
        rootDir: record.rootDir,
        parentPath: [],
        commands: [descriptor.name],
        descriptors: [descriptor],
        register: async ({ program, config }) => {
          const [{ createPluginDoctorStateMigrationContext }, { toPluginCommandFailure }] =
            await Promise.all([
              import("../infra/state-migrations.plugin-doctor-context.js"),
              import("../cli/failure-output.js"),
            ]);
          const { openPluginStateKeyedStore } = createPluginDoctorStateMigrationContext({
            pluginId: record.id,
            config,
            env: context.env,
          });
          const root = program.command(descriptor.name).description(descriptor.description);
          for (const commandPath of subtrees) {
            let target = root;
            for (const segment of commandPath.slice(1)) {
              target =
                target.commands.find((child) => child.name() === segment) ??
                target.command(segment);
            }
            await instance.run(() =>
              withPluginCliServiceScheduler(instance, () => {
                bindPluginCliProgram(target, toPluginCommandFailure);
                return register({
                  program: target,
                  parentPath: commandPath,
                  config,
                  env: context.env,
                  stateDir: resolveStateDir(context.env),
                  context: { openPluginStateKeyedStore },
                });
              }),
            );
          }
        },
      });
    }
  }
  return registry;
}

async function loadPluginCliCommandRegistryWithContext(params: {
  prepared: PreparedPluginCliLoad;
  primaryCommand?: string;
  loaderOptions?: PluginCliLoaderOptions;
}): Promise<PluginRegistry> {
  const { context } = params.prepared;
  let onlyPluginIds: string[] | undefined;
  try {
    onlyPluginIds = await resolvePrimaryCommandPluginIds(
      params.prepared,
      params.primaryCommand,
      params.loaderOptions,
    );
  } catch {
    onlyPluginIds = resolvePrimaryCommandManifestPluginIds(context, params.primaryCommand);
  }
  params.prepared.assertCurrent();
  if (onlyPluginIds && onlyPluginIds.length === 0) {
    return createEmptyPluginRegistry();
  }
  // Database families need their boot choice before registration can open a store.
  // Unrelated CLI commands retain their independent credential requirements.
  if (
    isPluginStateEngineUnavailable() ||
    listDatabaseEngineStores().some(
      ({ id, postgres }) => postgres && (!onlyPluginIds || onlyPluginIds.includes(id)),
    )
  ) {
    const { resolveDatabaseEngineSelection } = await import("../infra/database-engine/config.js");
    installDatabaseEngineSelection(
      getDatabaseEngineSelection() ??
        (await resolveDatabaseEngineSelection(context.config, context.env)),
    );
  }
  const options = buildPluginRuntimeLoadOptions(context, {
    ...params.loaderOptions,
    ...(onlyPluginIds && onlyPluginIds.length > 0 ? { onlyPluginIds } : {}),
    cache: false,
    channelPluginLoadIntent: "full",
    runtimeOptions: { nodes: pluginCliGatewayNodesRuntime },
  });
  const resources = params.prepared.resources;
  const registry = await params.prepared.withCache(async () =>
    resources
      ? resources.acquire(() => acquirePluginRegistryForInspection(options))
      : getDatabaseEngineSelection()?.effectiveEngines.state === "postgres"
        ? (await import("./loader.js")).loadOpenClawPluginsAsync({ ...options, activate: false })
        : loadPluginRegistryHandle(options),
  );
  return params.prepared.withCache(() =>
    appendPluginRecoveryCliRegistrars(params.prepared, registry),
  );
}

export async function loadPluginCliDescriptors(
  params: Omit<PluginCliPublicLoadParams, "loaderOptions">,
): Promise<OpenClawPluginCliRootCommandDescriptor[]> {
  try {
    return await withPreparedPluginCliLoad(params, async (prepared) => {
      const registry = await loadPluginCliMetadataRegistryWithContext(
        prepared,
        params.primaryCommand,
      );
      return collectUniqueCommandDescriptors(
        registry.cliRegistrars
          .filter((entry) => (entry.parentPath ?? []).length === 0)
          .map((entry) => entry.descriptors),
      );
    });
  } catch (error) {
    // A total load failure removes plugin commands from help/dispatch; keep it visible.
    log.warn(`plugin CLI descriptor load failed: ${String(error)}`);
    return [];
  }
}

export async function loadPluginCliRegistrationEntriesWithDefaults(
  params: PluginCliPublicLoadParams,
  mode: "runtime" | "metadata" = "runtime",
): Promise<PluginCliCommandGroupEntry[]> {
  return await withPreparedPluginCliLoad(params, async (prepared) => {
    const buildEntries = (registry: PluginRegistry): PluginCliCommandGroupEntry[] => {
      const primary = mode === "metadata" && normalizeLowercaseStringOrEmpty(params.primaryCommand);
      // Metadata discovery can include unrelated legacy roots without manifest ownership.
      const registrars = primary
        ? registry.cliRegistrars.filter((entry) => pluginCliRegistrarOwnsRoot(entry, primary))
        : registry.cliRegistrars;
      const { config, workspaceDir, logger } = prepared.context;
      return registrars.map((entry) => ({
        pluginId: entry.pluginId,
        parentPath: entry.parentPath ?? [],
        placeholders: entry.descriptors,
        names: entry.commands,
        register: async (program) => {
          prepared.assertCurrent();
          const register = () =>
            prepared.withCache(() =>
              entry.register({
                program,
                parentPath: entry.parentPath ?? [],
                config,
                workspaceDir,
                logger,
              }),
            );
          await (prepared.resources ? prepared.resources.run(register) : register());
        },
      }));
    };
    return mode === "metadata"
      ? buildEntries(
          await loadPluginCliMetadataRegistryWithContext(
            prepared,
            params.primaryCommand,
            params.loaderOptions,
          ),
        )
      : await (prepared.entries ??= loadPluginCliCommandRegistryWithContext({
          prepared,
          primaryCommand: params.primaryCommand,
          loaderOptions: params.loaderOptions,
        }).then(buildEntries));
  });
}

export async function resolvePluginCliRootOwnerIds(
  params: Omit<PluginCliPublicLoadParams, "loaderOptions">,
): Promise<string[] | null> {
  const primaryCommand = normalizeLowercaseStringOrEmpty(params.primaryCommand);
  if (!primaryCommand) {
    return null;
  }
  return await withPreparedPluginCliLoad(params, async (prepared) => {
    const ownerIds = await resolvePrimaryCommandPluginIds(prepared, primaryCommand);
    return ownerIds ?? null;
  });
}
