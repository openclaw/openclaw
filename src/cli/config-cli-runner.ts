import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { resolveManagedUnsetPathsForWrite } from "../config/config-path-mutation.js";
import { assertConfigWriteAllowedInCurrentMode } from "../config/config-write-guard.js";
import { replaceConfigFile, type ConfigReplaceResult } from "../config/config.js";
import { getDeferredPluginMigrationConfigFacts } from "../config/deferred-plugin-migration-config.js";
import { AUTO_MANAGED_CONFIG_META_PATHS } from "../config/io.meta.js";
import { coerceConfig } from "../config/io.read-helpers.js";
import type { ConfigWriteOptions } from "../config/io.types.js";
import {
  ConfigWritePostCommitError,
  isConfigValidationFailedError,
} from "../config/io.write-errors.js";
import { prepareConfigWriteValues } from "../config/io.write-prepare.js";
import { prepareConfigWriteTopology } from "../config/io.write-topology.js";
import { ConfigMutationConflictError } from "../config/mutation-conflict.js";
import { resolveConfigPath, resolveGatewayPort } from "../config/paths.js";
import { REDACTED_SENTINEL, restoreRedactedValues } from "../config/redact-snapshot.js";
import {
  attachRuntimeConfigWriteApplication,
  createRuntimeConfigWriteApplication,
  type RuntimeConfigWriteApplicationStatus,
  type RuntimeConfigActivationIssue,
  type RuntimeConfigWriteFeedback,
} from "../config/runtime-write-application.js";
import type { ConfigSchemaResponse } from "../config/schema.js";
import { findSkillWorkshopPolicyWriteRefusal } from "../config/skill-workshop-plugin-migration.js";
import type { OpenClawConfig } from "../config/types.js";
import { visitConfigValueTree } from "../config/value-tree.js";
import { diffConfigPaths } from "../gateway/config-diff.js";
import { buildGatewayReloadPlan } from "../gateway/config-reload-plan.js";
import { resolveGatewayReloadSettings } from "../gateway/config-reload-settings.js";
import { danger, info } from "../globals.js";
import { formatErrorMessage } from "../infra/errors.js";
import { redactToolDetail } from "../logging/redact.js";
import { withoutFileLogging } from "../logging/state.js";
import { captureGatewayRootWorkAdmissionContinuationScope } from "../process/gateway-work-admission.js";
import type { RuntimeEnv } from "../runtime.js";
import { ExitError, writeRuntimeJson } from "../runtime.js";
import { dedupeByKey } from "../shared/dedupe-by-key.js";
import { toDotPath } from "../shared/dot-path.js";
import { parseConfigPathArrayIndex } from "../shared/path-array-index.js";
import { formatCliCommand, formatRecoveryCommand } from "./command-format.js";
import type { ConfigMutationOptions, ConfigSetOperation } from "./config-cli-input.js";
import {
  normalizeConfigMutationExplicitSetPath,
  normalizeConfigMutationModelRefs,
  shouldNormalizeConfigMutationProviderCatalogs,
} from "./config-cli-model-normalization.js";
import {
  assertNonDestructiveReplacement,
  formatConfigSetPath,
  formatConfigUnsetMissingPathMessage,
  getAtPath,
  mergeAtPath,
  setAtPath,
  type JsonSchemaRecord,
  type PathSegment,
  unsetAtPath,
} from "./config-cli-path.js";
import { ConfigMutationAgentRoster } from "./config-cli-roster.js";
import {
  assertStrictConfigForMutation,
  loadValidConfigForWrite,
  validateConfigMutation,
} from "./config-cli-validation.js";
import {
  ConfigSetDryRunValidationError,
  printConfigDryRunResult,
  type ConfigSetDryRunResult,
} from "./config-set-dryrun.js";
import type { ConfigSetCurrentExpectation } from "./config-set-input.js";
import { formatCliJsonFailure } from "./failure-output.js";
import { exitCliAfterOutput } from "./one-shot-exit.js";

const GATEWAY_AUTH_MODE_PATH: PathSegment[] = ["gateway", "auth", "mode"];
const PLUGIN_INSTALL_RECORD_PATH_PREFIX: PathSegment[] = ["plugins", "installs"];

function pathStartsWith(path: readonly PathSegment[], prefix: readonly PathSegment[]): boolean {
  return prefix.every((segment, index) => path[index] === segment);
}

function pathEquals(path: readonly PathSegment[], expected: readonly PathSegment[]): boolean {
  return (
    path.length === expected.length && path.every((segment, index) => segment === expected[index])
  );
}

function remapSuppliedPathsAfterDelete(
  paths: PathSegment[][],
  deletedPath: PathSegment[],
  arrayIndex: number | undefined,
): PathSegment[][] {
  const parent = deletedPath.slice(0, -1);
  return paths.flatMap((path) => {
    if (pathStartsWith(path, deletedPath)) {
      return [];
    }
    if (arrayIndex === undefined || path.length <= parent.length || !pathStartsWith(path, parent)) {
      return [path];
    }
    const segment = path[parent.length];
    const index = segment === undefined ? undefined : parseConfigPathArrayIndex(segment);
    return index !== undefined && index > arrayIndex
      ? [[...parent, String(index - 1), ...path.slice(parent.length + 1)]]
      : [path];
  });
}

function collectChangedLeafPaths(value: unknown, prefix: string): string[] {
  if (!isRecord(value)) {
    return [prefix];
  }
  const entries = Object.entries(value);
  return entries.length === 0
    ? [prefix]
    : entries.flatMap(([key, child]) =>
        collectChangedLeafPaths(child, prefix ? `${prefix}.${key}` : key),
      );
}

function formatSetupApplication(
  status: RuntimeConfigWriteApplicationStatus,
  issue?: RuntimeConfigActivationIssue,
): string {
  if (issue && status === "restart-pending") {
    return issue === "startup-auth-override"
      ? "Saved. A Gateway restart is pending. The saved credential will remain inactive if the startup override stays in place. Verify access before switching clients."
      : "Saved. A Gateway restart is pending. Activation of the changed settings is not confirmed. Check the active configuration after restart.";
  }
  if (issue) {
    const message =
      issue === "startup-auth-override"
        ? "Saved. The Gateway still uses its startup credential instead of the saved credential. Update or remove the startup override and verify access before switching clients."
        : "Saved. The Gateway processed the update, but activation of the changed settings is not confirmed. Check the active configuration.";
    return status === "applied-restart-required"
      ? message + " A recovery restart is also required."
      : message;
  }
  if (typeof status === "object") {
    return `Saved; waiting to apply. ${status.reason} ${status.appliesWhen}`;
  }
  switch (status) {
    case "applied":
      return "Saved. The Gateway processed the configuration update.";
    case "source-accepted-reload-off":
      return "Saved. The Gateway accepted the configuration source. Automatic reload is off.";
    case "superseded":
      return "Saved, then superseded by a later change. Check the current settings before making another edit.";
    case "restart-pending":
      return "Saved; waiting for the Gateway to restart to apply.";
    case "applied-restart-required":
      return "Saved. The Gateway processed the update, but a recovery restart is required.";
    default:
      return `Saved; runtime application is not confirmed (${status}). Inspect the Gateway's active configuration before retrying.`;
  }
}

export async function runConfigOperations(params: {
  runtime: RuntimeEnv;
  operations: ConfigSetOperation[];
  options: ConfigMutationOptions;
  successMode: "set" | "patch";
  currentExpectation?: ConfigSetCurrentExpectation;
  beforePersistentApply?: () => void;
  databaseOnly?: true;
  onRuntimeApplication?: (status: RuntimeConfigWriteFeedback) => void;
  onConfigWritten?: (result: ConfigReplaceResult) => void;
  commit?: (
    change: { previous: OpenClawConfig; next: OpenClawConfig },
    replaceObjectPaths: PathSegment[][],
  ) => Promise<{ hint?: string; warnings: readonly string[] }>;
}) {
  const { runtime, operations, options } = params;
  if (
    operations.some(({ requestedPath }) =>
      pathStartsWith(requestedPath, PLUGIN_INSTALL_RECORD_PATH_PREFIX),
    )
  ) {
    throw new Error(
      [
        "plugins.installs is managed by the plugin index and cannot be edited with config set.",
        "",
        "Use plugin commands instead:",
        `  ${formatCliCommand("openclaw plugins install <spec>")}`,
        `  ${formatCliCommand("openclaw plugins update <plugin-id>")}`,
        `  ${formatCliCommand("openclaw plugins uninstall <plugin-id>")}`,
      ].join("\n"),
    );
  }
  const autoManagedMerge = options.merge;
  const autoManagedMatches: PathSegment[][] = [];
  for (const operation of operations) {
    const direct = AUTO_MANAGED_CONFIG_META_PATHS.some((path) =>
      pathStartsWith(operation.requestedPath, path),
    );
    if (direct) {
      autoManagedMatches.push(operation.requestedPath);
      continue;
    }
    const mergesValue =
      operation.mutation !== "delete" &&
      (operation.mutation === "merge" || (autoManagedMerge && operation.mutation !== "replace"));
    for (const managedPath of AUTO_MANAGED_CONFIG_META_PATHS) {
      const childPath = managedPath.slice(operation.requestedPath.length);
      if (
        operation.requestedPath.length < managedPath.length &&
        pathStartsWith(managedPath, operation.requestedPath) &&
        (!mergesValue || getAtPath(operation.value, childPath).value !== undefined)
      ) {
        autoManagedMatches.push([...managedPath]);
      }
    }
  }
  const autoManagedTargets = dedupeByKey(autoManagedMatches, toDotPath);
  if (autoManagedTargets.length > 0) {
    const subject = autoManagedTargets.map(toDotPath).join(", ");
    throw new Error(
      [
        `${subject} is auto-managed by OpenClaw and cannot be edited; the value would be overwritten on the next config write.`,
        "",
        "These fields are stamped on every config write to record the OpenClaw version and timestamp that produced the file.",
      ].join("\n"),
    );
  }
  const mutationStart = await loadValidConfigForWrite(runtime, {
    ...(params.databaseOnly ? { databaseOnly: true } : {}),
    ...(options.dryRun && options.json ? { dryRunJson: true } : {}),
  });
  const { snapshot } = mutationStart;
  const currentExpectation = params.currentExpectation;
  let assertCurrentExpectation: (() => void) | undefined;
  if (currentExpectation) {
    const expectationOperation = operations[0];
    if (!expectationOperation) {
      throw new Error("conditional config set requires one resolved operation");
    }
    assertCurrentExpectation = () => {
      const current = getAtPath(snapshot.resolved, expectationOperation.setPath);
      const matches =
        currentExpectation.kind === "absent"
          ? !current.found
          : current.found && isDeepStrictEqual(current.value, currentExpectation.value);
      if (!matches) {
        throw new ConfigMutationConflictError(
          "conditional config set expectation did not match the authored config",
          { retryable: false },
        );
      }
    };
  }
  const next = structuredClone(snapshot.resolved) as Record<string, unknown>;
  const modelNormalizationOptions = {
    pluginMetadataSnapshot: mutationStart.writeOptions.basePluginMetadataSnapshot,
    env: mutationStart.writeOptions.envSnapshotForRestore,
  };
  let currentConfig = params.databaseOnly
    ? snapshot.resolved
    : await normalizeConfigMutationModelRefs(snapshot.resolved, {
        ...modelNormalizationOptions,
        normalizeProviderCatalogs: false,
      });
  let mutationSchema: Promise<ConfigSchemaResponse | undefined> | undefined;
  const getMutationSchema = () =>
    (mutationSchema ??= import("../config/runtime-schema.js")
      .then(({ readBestEffortRuntimeConfigSchema }) =>
        readBestEffortRuntimeConfigSchema({
          snapshot,
          pluginMetadataSnapshot: mutationStart.writeOptions.basePluginMetadataSnapshot,
        }),
      )
      .catch(() => undefined));
  const roster = new ConfigMutationAgentRoster(
    next,
    snapshot.sourceConfigBeforeMigrations,
    params.successMode === "patch" ? operations : [],
  );
  let unsetPaths: PathSegment[][] = [];
  const allowedAgentRosterRemovals: string[] = [];
  let explicitSetPaths: PathSegment[][] = [];
  let suppliedValuePaths: PathSegment[][] = [];
  const appliedOperations: ConfigSetOperation[] = [];
  const recordOperation = (operation: ConfigSetOperation): PathSegment[] => {
    const writePath = roster.writePath(operation.setPath);
    const renamesAgent =
      operation.setPath[1] === "list" &&
      writePath[1] === "entries" &&
      writePath.length === 4 &&
      writePath[3] === "id";
    const setPath = normalizeConfigMutationExplicitSetPath(
      renamesAgent ? writePath.slice(0, 3) : writePath,
    );
    appliedOperations.push({ ...operation, setPath });
    return writePath;
  };
  for (const operation of operations) {
    const merge =
      operation.mutation === "merge" || (options.merge && operation.mutation !== "replace");
    roster.prepare(operation, Boolean(merge));
    if (
      currentExpectation &&
      !pathEquals(operation.requestedPath, roster.writePath(operation.setPath))
    ) {
      throw new Error("conditional config set requires a direct, non-redirected config path");
    }
    if (operation.mutation === "delete") {
      const writePath = recordOperation(operation);
      const deletesCanonicalAgent =
        operation.setPath.length === 3 &&
        operation.setPath[0] === "agents" &&
        operation.setPath[1] === "list" &&
        writePath[1] === "entries";
      const deletedSegment = operation.setPath.at(-1);
      const unsetResult = unsetAtPath(next, operation.setPath);
      if (!unsetResult.removed && operation.inputMode === "unset") {
        const requestedPath = formatConfigSetPath(operation.requestedPath, operation.pathTokens);
        const runtimeOnly = getAtPath(snapshot.runtimeConfig, operation.setPath).found;
        const message = formatConfigUnsetMissingPathMessage({ path: requestedPath, runtimeOnly });
        if (options.dryRun && options.json) {
          throw new ConfigSetDryRunValidationError({
            ok: false,
            operations: 1,
            configPath: snapshot.path,
            inputModes: ["unset"],
            checks: { schema: false, resolvability: false, resolvabilityComplete: false },
            refsChecked: 0,
            skippedExecRefs: 0,
            errors: [
              {
                kind: "missing-path",
                message: runtimeOnly
                  ? message
                  : `Config path not found: ${requestedPath}. Nothing was changed.`,
              },
            ],
          });
        }
        if (!options.dryRun) {
          assertStrictConfigForMutation(
            currentConfig,
            mutationStart.writeOptions.basePluginMetadataSnapshot,
            getDeferredPluginMigrationConfigFacts(snapshot.sourceConfig),
            params.databaseOnly,
          );
        }
        throw new Error(message);
      }
      if (!unsetResult.removed || unsetResult.leafContainer !== "array") {
        unsetPaths.push(writePath);
      }
      if (unsetResult.removed) {
        if (writePath.length === 3 && writePath[0] === "agents" && writePath[1] === "entries") {
          allowedAgentRosterRemovals.push(String(writePath[2]));
        }
        const arrayIndex =
          unsetResult.leafContainer === "array" &&
          !deletesCanonicalAgent &&
          deletedSegment !== undefined
            ? parseConfigPathArrayIndex(deletedSegment)
            : undefined;
        suppliedValuePaths = remapSuppliedPathsAfterDelete(
          suppliedValuePaths,
          writePath,
          arrayIndex,
        );
        explicitSetPaths = remapSuppliedPathsAfterDelete(explicitSetPaths, writePath, arrayIndex);
        for (const applied of appliedOperations) {
          const [survivingPath] = remapSuppliedPathsAfterDelete(
            [applied.setPath],
            writePath,
            arrayIndex,
          );
          if (survivingPath) {
            applied.setPath = survivingPath;
          }
        }
      }
      continue;
    }
    const needsMutationSchema =
      !params.databaseOnly &&
      params.successMode !== "patch" &&
      operation.setPath.some(
        (segment, index) =>
          index > 0 &&
          parseConfigPathArrayIndex(segment) !== undefined &&
          typeof operation.pathTokens?.[index] !== "number" &&
          !operation.quotedNumericSegments?.has(index),
      );
    const schema = needsMutationSchema ? (await getMutationSchema())?.schema : undefined;
    const pathOptions = {
      numericObjectKeys: params.successMode === "patch",
      pathTokens: operation.pathTokens,
      quotedNumericSegments: operation.quotedNumericSegments,
      schema: schema as JsonSchemaRecord | undefined,
      command: params.successMode,
    };
    let suppliedPaths: PathSegment[][];
    if (merge) {
      suppliedPaths = mergeAtPath(next, operation.setPath, operation.value, pathOptions);
    } else {
      assertNonDestructiveReplacement({
        root: next,
        path: operation.setPath,
        value: operation.value,
        allowReplace: options.replace || operation.mutation === "replace",
        command: params.successMode,
      });
      setAtPath(next, operation.setPath, operation.value, pathOptions);
      suppliedPaths = [operation.setPath];
    }
    for (const path of suppliedPaths) {
      suppliedValuePaths.push(roster.writePath(path));
    }
    explicitSetPaths.push(recordOperation(operation));
  }
  roster.finish();
  unsetPaths = unsetPaths.filter((path) => !getAtPath(next, path).found);
  const removedGatewayAuthPaths: string[] = [];
  const touchedMode = operations.some(({ requestedPath }) =>
    pathEquals(requestedPath, GATEWAY_AUTH_MODE_PATH),
  );
  const gateway = next.gateway;
  if (touchedMode && isRecord(gateway)) {
    const auth = gateway.auth;
    if (isRecord(auth)) {
      const mode = typeof auth.mode === "string" ? auth.mode.trim() : "";
      const remove = (key: "token" | "password") => {
        if (Object.hasOwn(auth, key)) {
          delete auth[key];
          removedGatewayAuthPaths.push(`gateway.auth.${key}`);
        }
      };
      if (mode === "token") {
        remove("password");
      } else if (mode === "password") {
        remove("token");
      } else if (mode === "trusted-proxy") {
        remove("token");
        remove("password");
      }
    }
  }
  let hasRedactedValues = false;
  visitConfigValueTree(next, (candidate) => {
    hasRedactedValues ||= candidate === REDACTED_SENTINEL;
    return !hasRedactedValues;
  });
  let nextConfig = coerceConfig(next);
  if (hasRedactedValues) {
    const restored = restoreRedactedValues(
      next,
      snapshot.resolved,
      (await getMutationSchema())?.uiHints,
    );
    if (!restored.ok) {
      throw new Error(restored.humanReadableMessage ?? "Cannot restore redacted config values.");
    }
    nextConfig = coerceConfig(restored.result);
  }
  const normalizeProviderCatalogs =
    !params.databaseOnly &&
    shouldNormalizeConfigMutationProviderCatalogs({
      before: snapshot.resolved,
      after: nextConfig,
      touchedPaths: appliedOperations.map(({ setPath }) => setPath),
      env: modelNormalizationOptions.env,
    });
  if (normalizeProviderCatalogs) {
    currentConfig = await normalizeConfigMutationModelRefs(
      snapshot.resolved,
      modelNormalizationOptions,
    );
  }
  if (!params.databaseOnly) {
    nextConfig = await normalizeConfigMutationModelRefs(nextConfig, {
      ...modelNormalizationOptions,
      normalizeProviderCatalogs,
    });
  }
  const normalizedExplicitSetPaths = explicitSetPaths.map(normalizeConfigMutationExplicitSetPath);
  const resolutionEnv = mutationStart.writeOptions.envSnapshotForRestore ?? process.env;
  const preparedValues = prepareConfigWriteValues({
    snapshot,
    nextConfig,
    explicitSetPaths: suppliedValuePaths.map(normalizeConfigMutationExplicitSetPath),
    env: resolutionEnv,
  });
  const authoredNextConfig = preparedValues.authoredConfig;
  const preparedPreviousValues = prepareConfigWriteValues({
    snapshot,
    nextConfig: currentConfig,
    env: resolutionEnv,
  });
  const authoredPreviousConfig = preparedPreviousValues.authoredConfig;
  let modelValidation = {
    config: authoredNextConfig,
    previousConfig: authoredPreviousConfig,
    env: preparedValues.resolutionEnv,
    previousEnv: preparedPreviousValues.resolutionEnv,
  };
  if (options.dryRun) {
    const topology = await prepareConfigWriteTopology({
      snapshot,
      pluginMetadataSnapshot: mutationStart.writeOptions.basePluginMetadataSnapshot,
      nextConfig: authoredNextConfig,
      options: { explicitSetPaths: normalizedExplicitSetPaths },
      unsetPaths: resolveManagedUnsetPathsForWrite(unsetPaths),
      env: resolutionEnv,
    });
    nextConfig = topology.nextConfig;
    modelValidation = {
      config: topology.authoredConfig,
      previousConfig: authoredPreviousConfig,
      env: topology.resolutionEnv,
      previousEnv: preparedPreviousValues.resolutionEnv,
    };
  }
  const workshopPolicyRefusal = findSkillWorkshopPolicyWriteRefusal({
    previousConfig: authoredPreviousConfig,
    nextConfig: authoredNextConfig,
    writesPlugins: appliedOperations.some(({ setPath }) => setPath[0] === "plugins"),
  });
  if (workshopPolicyRefusal) {
    throw new Error(workshopPolicyRefusal);
  }
  const validation = await validateConfigMutation({
    config: nextConfig,
    modelValidation,
    previousConfig: currentConfig,
    operations: appliedOperations,
    options,
    configPath: snapshot.path,
    unchanged:
      params.successMode === "set" &&
      isDeepStrictEqual(currentConfig, nextConfig) &&
      isDeepStrictEqual(authoredPreviousConfig, authoredNextConfig),
    pluginMetadataSnapshot: mutationStart.writeOptions.basePluginMetadataSnapshot,
    deferredPluginMigrations: getDeferredPluginMigrationConfigFacts(snapshot.sourceConfig),
    databaseOnly: params.databaseOnly,
  });
  if (validation.kind === "dry-run") {
    printConfigDryRunResult(validation.result, runtime, options.json);
    return;
  }
  if (validation.kind === "unchanged") {
    assertCurrentExpectation?.();
    runtime.log(info("No change"));
    return;
  }

  let committedHint: string | undefined;
  let runtimeApplication: RuntimeConfigWriteApplicationStatus | undefined;
  if (params.commit) {
    assertConfigWriteAllowedInCurrentMode({ configPath: snapshot.path });
    assertCurrentExpectation?.();
    params.beforePersistentApply?.();
    const { prepareConfigOwnerChange } = await import("./config-cli-owner-patch.js");
    const change = await prepareConfigOwnerChange({
      snapshot,
      pluginMetadataSnapshot: mutationStart.writeOptions.basePluginMetadataSnapshot,
      previous: authoredPreviousConfig,
      next: authoredNextConfig,
      explicitSetPaths: normalizedExplicitSetPaths,
      unsetPaths: resolveManagedUnsetPathsForWrite(unsetPaths),
      env: resolutionEnv,
    });
    const replaceObjectPaths = appliedOperations
      .filter(
        ({ mutation, value }) => (options.replace || mutation === "replace") && isRecord(value),
      )
      .map(({ setPath }) => setPath);
    const committed = await params.commit(change, replaceObjectPaths);
    committedHint = committed.hint;
    for (const warning of committed.warnings) {
      runtime.error(warning);
    }
    if (change.clearedSessionStoreOwner) {
      runtime.error(
        "Cleared agents.defaults.sessionStore.agentId because session.store changed. Set that owner path explicitly to assign the destination store's owner.",
      );
    }
  } else {
    const application = params.onRuntimeApplication
      ? createRuntimeConfigWriteApplication(
          captureGatewayRootWorkAdmissionContinuationScope()?.run,
          {
            allowDeferredAcknowledgement: true,
            allowSourceAcceptance: true,
          },
        )
      : undefined;
    const committed = await replaceConfigFile({
      sourceConfig: authoredNextConfig,
      snapshot,
      ...(snapshot.hash !== undefined ? { baseHash: snapshot.hash } : {}),
      writeOptions: attachRuntimeConfigWriteApplication<ConfigWriteOptions>(
        {
          ...mutationStart.writeOptions,
          auditOrigin: "cli",
          ...(assertCurrentExpectation || params.beforePersistentApply
            ? {
                assertConfigPathForWrite: () => {
                  mutationStart.writeOptions.assertConfigPathForWrite?.();
                  assertCurrentExpectation?.();
                  params.beforePersistentApply?.();
                },
              }
            : {}),
          ...(unsetPaths.length > 0 ? { unsetPaths } : {}),
          ...(allowedAgentRosterRemovals.length > 0 ? { allowedAgentRosterRemovals } : {}),
          ...(normalizedExplicitSetPaths.length > 0
            ? { explicitSetPaths: normalizedExplicitSetPaths }
            : {}),
        },
        application,
      ),
    });
    params.onConfigWritten?.(committed);
    if (application) {
      if (committed.persistedSourceConfig) {
        currentConfig = committed.snapshot.sourceConfig;
        nextConfig = committed.persistedSourceConfig;
      }
      const outcome = application.claimed ? await application.result : "unclaimed";
      const status =
        typeof outcome === "object"
          ? {
              ...outcome,
              reason: redactToolDetail(outcome.reason),
              appliesWhen: redactToolDetail(outcome.appliesWhen),
            }
          : outcome;
      runtimeApplication = status;
      params.onRuntimeApplication?.(
        status === "applied" ? (application.activationIssue ?? status) : status,
      );
      committedHint = formatSetupApplication(status, application.activationIssue);
    }
  }
  if (removedGatewayAuthPaths.length > 0) {
    runtime.log(
      info(
        terminalText`Removed inactive ${removedGatewayAuthPaths.join(", ")} for gateway.auth.mode=${nextConfig.gateway?.auth?.mode ?? "<unset>"}.`,
      ),
    );
  }
  const requestedPaths = runtimeApplication
    ? []
    : operations.map(({ requestedPath }) => toDotPath(requestedPath));
  const actualPaths = diffConfigPaths(currentConfig, nextConfig);
  const expanded = new Set<string>();
  for (const actualPath of actualPaths) {
    const descendants = requestedPaths.filter(
      (requested) => requested !== actualPath && requested.startsWith(`${actualPath}.`),
    );
    if (descendants.length > 0) {
      descendants.forEach((path) => expanded.add(path));
      continue;
    }
    const path = actualPath === "<root>" ? [] : actualPath.split(".");
    const beforeValue = getAtPath(currentConfig, path);
    const afterValue = getAtPath(nextConfig, path);
    const changedValue = beforeValue.found && !afterValue.found ? beforeValue : afterValue;
    const paths =
      beforeValue.found !== afterValue.found
        ? collectChangedLeafPaths(changedValue.value, actualPath)
        : [actualPath];
    paths.forEach((entry) => expanded.add(entry));
  }
  const paths = [...expanded].filter(
    (path) =>
      !runtimeApplication ||
      !AUTO_MANAGED_CONFIG_META_PATHS.some((entry) => entry.join(".") === path),
  );
  let hint = committedHint ?? "No gateway restart needed.";
  const portChanged = nextConfig.gateway?.port !== currentConfig.gateway?.port;
  const unconfirmedApplication =
    runtimeApplication === "failed" ||
    runtimeApplication === "unclaimed" ||
    runtimeApplication === "stopped";
  const acceptedOff = runtimeApplication === "source-accepted-reload-off";
  if ((!committedHint || unconfirmedApplication || acceptedOff) && paths.length > 0) {
    const plan = buildGatewayReloadPlan(paths, { candidateConfig: nextConfig });
    const reloadOff = acceptedOff || resolveGatewayReloadSettings(nextConfig).mode === "off";
    let recoveryHint: string | undefined;
    if (portChanged || plan.restartGateway || (plan.hotReasons.length > 0 && reloadOff)) {
      recoveryHint =
        runtimeApplication === "unclaimed" || runtimeApplication === "stopped"
          ? "Start or restart the gateway to apply."
          : "Restart the gateway to apply.";
    } else if (plan.hotReasons.length > 0 && !committedHint) {
      recoveryHint = "Change will apply without restarting the gateway.";
    } else if (reloadOff && paths.some((path) => path !== "gateway.reload.mode")) {
      recoveryHint = acceptedOff
        ? "Restart the gateway if it uses the changed settings."
        : "Automatic reload is off. Restart the gateway if it uses the changed settings.";
    }
    if (recoveryHint) {
      hint = committedHint ? `${committedHint} ${recoveryHint}` : recoveryHint;
    }
  }
  if (
    portChanged &&
    (!committedHint || (runtimeApplication && runtimeApplication !== "superseded"))
  ) {
    const port = resolveGatewayPort(nextConfig, {
      OPENCLAW_PROFILE: process.env.OPENCLAW_PROFILE,
    });
    const command = formatRecoveryCommand(`openclaw gateway install --force --port ${port}`);
    hint += ` For an OpenClaw-installed service, preserve its credentials and run \`${command}\` instead with the service's environment.`;
    const activePort = resolveGatewayPort(nextConfig);
    if (activePort !== port) {
      hint += ` OPENCLAW_GATEWAY_PORT currently selects port ${activePort}; set it to ${port} for the CLI and Gateway, inside any target container.`;
    }
  }
  if (params.successMode === "set" && operations.length === 1) {
    const operation = operations[0];
    const action = operation?.mutation === "delete" ? "Removed" : "Updated";
    const requestedPath = formatConfigSetPath(
      operation?.requestedPath ?? [],
      operation?.pathTokens,
      nextConfig,
    );
    runtime.log(info(terminalText`${action} ${requestedPath}. ${hint}`));
  } else if (params.successMode === "set") {
    runtime.log(info(terminalText`Updated ${operations.length} config paths. ${hint}`));
  } else {
    runtime.log(info(terminalText`Applied ${operations.length} config update(s). ${hint}`));
  }
}

export function handleConfigMutationError(params: {
  err: unknown;
  runtime: RuntimeEnv;
  options: ConfigMutationOptions;
  jsonOutput: boolean;
}) {
  if (params.err instanceof ExitError) {
    throw params.err;
  }
  const conflict = params.err instanceof ConfigMutationConflictError ? params.err : undefined;
  const detail = formatErrorMessage(params.err);
  let message = detail;
  if (conflict) {
    message = conflict.retryable
      ? `The config file changed while this command was writing (${detail}), so nothing was changed. Re-run the same command to pick up the new file and try again.`
      : `Config change declined (${detail}). No settings were saved. Review the current config and any conditional expectations before retrying.`;
  }
  if (params.options.dryRun && params.options.json) {
    if (params.err instanceof ConfigSetDryRunValidationError) {
      writeRuntimeJson(params.runtime, params.err.result);
      exitCliAfterOutput(params.runtime, 1);
    }
    const result: ConfigSetDryRunResult = {
      ok: false,
      operations: 0,
      configPath: resolveConfigPath(),
      inputModes: [],
      checks: { schema: false, resolvability: false, resolvabilityComplete: false },
      refsChecked: 0,
      skippedExecRefs: 0,
      errors: [{ kind: conflict ? "conflict" : "schema", message }],
    };
    writeRuntimeJson(params.runtime, result);
    params.runtime.error(danger(terminalText`${message}`));
    exitCliAfterOutput(params.runtime, 1);
  }
  if (params.jsonOutput) {
    writeRuntimeJson(params.runtime, formatCliJsonFailure(message));
  }
  if (isConfigValidationFailedError(params.err)) {
    withoutFileLogging(() => {
      params.runtime.error("Config change declined. No settings were saved.");
      params.runtime.error(terminalText`${message}`);
      params.runtime.error(
        `Correct the setting above and retry. Run ${formatCliCommand("openclaw config schema")} to inspect supported settings and values.`,
      );
    });
  } else {
    params.runtime.error(
      danger(
        params.err instanceof ConfigSetDryRunValidationError ||
          params.err instanceof ConfigWritePostCommitError
          ? params.err.humanOutput
          : terminalText`${message}`,
      ),
    );
  }
  exitCliAfterOutput(params.runtime, 1);
}
