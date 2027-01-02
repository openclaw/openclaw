import type { Command } from "commander";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { isConfigReadFailure } from "../config/io.invalid-config.js";
import { AUTO_MANAGED_CONFIG_META_PATHS } from "../config/io.meta.js";
import {
  formatConfigIssueLine,
  formatConfigIssueLines,
  normalizeConfigIssue,
  normalizeConfigIssues,
} from "../config/issue-format.js";
import {
  renderConfigValidationIssueLines,
  resolveConfigIssueLineInRaw,
} from "../config/issue-location.js";
import { formatConfigFilePath } from "../config/logging.js";
import {
  CONFIG_PATH,
  resolveConfigPath,
  resolveIsConfigReadOnly,
  resolveIsNixMode,
} from "../config/paths.js";
import { danger, success, warn } from "../globals.js";
import { getDatabaseEngineSelection } from "../infra/database-engine/context.js";
import { formatErrorMessage } from "../infra/errors.js";
import {
  ExitError,
  type RuntimeEnv,
  defaultRuntime,
  writeRuntimeJson,
  writeRuntimeStdout,
} from "../runtime.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { formatConcreteConfigPath, parseConcreteConfigPathTokens } from "../shared/dot-path.js";
import { withLiveStateReads } from "../state/artifact-preserving-state-reads.js";
import { shortenHomePath } from "../utils.js";
import { formatCliCommand, formatRecoveryCommand } from "./command-format.js";
import type {
  ConfigMutationOptions,
  ConfigPatchOptions,
  ConfigUnsetOptions,
} from "./config-cli-input.js";
import { getAtPath, isConfigSchemaPath, parseConfigSetPath } from "./config-cli-path.js";
import { resolveStoredAgentsEntryKey } from "./config-cli-roster.js";
import { isConfigMachineOutput, isConfigSetJsonParseOnly } from "./config-output-mode.js";
import type { ConfigSetOptions } from "./config-set-input.js";
import { formatCliJsonFailure } from "./failure-output.js";
import { formatDocsHelp } from "./help-format.js";
import { exitCliAfterOutput } from "./one-shot-exit.js";
import { collectOption } from "./program/helpers.js";
import { setCommandJsonMode } from "./program/json-mode.js";
import { quoteCliArg } from "./quote-cli-arg.js";

const CONFIG_ALLOW_EXEC_DESCRIPTION =
  "Dry-run only: allow exec SecretRef resolvability checks (may execute provider commands)";

const CONFIG_SET_DESCRIPTION = [
  "Set config values by path (value mode, ref/provider builder mode, or batch JSON mode).",
  "Examples:",
  formatCliCommand("openclaw config set gateway.port 19001 --strict-json"),
  formatCliCommand(
    "openclaw config set channels.discord.token --ref-provider default --ref-source env --ref-id DISCORD_BOT_TOKEN",
  ),
  formatCliCommand(
    "openclaw config set secrets.providers.vault --provider-source file --provider-path /etc/openclaw/secrets.json --provider-mode json",
  ),
  formatCliCommand("openclaw config set --batch-file ./config-set.batch.json --dry-run"),
].join("\n");

const CONFIG_PATCH_DESCRIPTION = [
  "Patch config from a JSON5 object in one validated write.",
  "Objects merge recursively, arrays/scalars replace, and null deletes a path.",
  "Examples:",
  formatCliCommand("openclaw config patch --file ./openclaw.patch.json5 --dry-run"),
  formatCliCommand("openclaw config patch --stdin"),
].join("\n");

type ConfigOperationParams = Parameters<
  typeof import("./config-cli-runner.js").runConfigOperations
>[0];
type ConfigMutationOwner = { method: string; target: string };

async function runConfigMutation(
  opts: {
    cliOptions: ConfigMutationOptions;
    runtime?: RuntimeEnv;
    throwOnError?: boolean;
    localStateOwner?: ConfigMutationOwner;
    preparationSignal?: AbortSignal;
  },
  prepare: () => Promise<Omit<ConfigOperationParams, "runtime" | "options">>,
  jsonOutput = Boolean(opts.cliOptions.json),
) {
  const runtime = opts.runtime ?? defaultRuntime;
  const { handleConfigMutationError, runConfigOperations } = await import("./config-cli-runner.js");
  let inputPrepared = false;
  try {
    opts.preparationSignal?.throwIfAborted();
    const prepared = await prepare();
    if (opts.preparationSignal?.aborted) {
      return;
    }
    inputPrepared = true;
    const databaseOnly =
      opts.localStateOwner !== undefined &&
      prepared.operations.length > 0 &&
      prepared.operations.every(({ setPath }) => setPath[0] === "database");
    const run = (commit?: ConfigOperationParams["commit"]) =>
      runConfigOperations({
        runtime,
        options: opts.cliOptions,
        ...prepared,
        ...(databaseOnly ? { databaseOnly: true } : {}),
        ...(commit ? { commit } : {}),
      });
    if (!opts.localStateOwner) {
      await run();
    } else if (opts.cliOptions.dryRun) {
      if (!databaseOnly && !getDatabaseEngineSelection()) {
        const { readConfigSnapshotForEngineSelection } =
          await import("../commands/config-preflight-snapshot.js");
        await readConfigSnapshotForEngineSelection();
      }
      await run();
    } else {
      const { runWithLocalStateOwner } = await import("./local-state-owner.js");
      const { target } = opts.localStateOwner;
      await runWithLocalStateOwner({
        ...opts.localStateOwner,
        params: {},
        ...(target === "config"
          ? {}
          : { recoveryCommand: `openclaw config get ${quoteCliArg(target)}` }),
        ...(prepared.operations.some(({ setPath }) => setPath[0] === "database")
          ? {
              onForeignOwner: "refuse" as const,
              onlineAlternative:
                "Database settings select the state database the running Gateway holds open, so they change only offline.",
            }
          : {
              onForeignOwner: async ({ env, requestOwner }) => {
                const { bindConfigOwner } = await import("./config-cli-owner-patch.js");
                await run(await bindConfigOwner(requestOwner, env));
              },
            }),
        ...(databaseOnly ? { databaseAccess: "none" } : { databaseEngine: "configured" }),
        runLocal: () => run(),
      });
    }
  } catch (err) {
    if (!inputPrepared && opts.preparationSignal?.aborted) {
      return;
    }
    if (opts.throwOnError) {
      throw err;
    }
    handleConfigMutationError({ err, runtime, options: opts.cliOptions, jsonOutput });
  }
}

export async function runConfigSet(opts: {
  path?: string;
  value?: string;
  cliOptions: ConfigSetOptions;
  runtime?: RuntimeEnv;
  beforePersistentApply?: () => void;
  throwOnError?: boolean;
  localStateOwner?: ConfigMutationOwner;
  onRuntimeApplication?: ConfigOperationParams["onRuntimeApplication"];
  onConfigWritten?: ConfigOperationParams["onConfigWritten"];
}) {
  return runConfigMutation(
    opts,
    async () => {
      const { buildConfigSetOperations } = await import("./config-cli-input.js");
      const { parseConfigSetCurrentExpectation } = await import("./config-set-input.js");
      const currentExpectation = parseConfigSetCurrentExpectation(opts.cliOptions);
      const operations = buildConfigSetOperations({
        path: opts.path,
        value: opts.value,
        opts: opts.cliOptions,
      });
      return {
        operations,
        successMode: "set",
        ...(opts.onRuntimeApplication ? { onRuntimeApplication: opts.onRuntimeApplication } : {}),
        ...(opts.onConfigWritten ? { onConfigWritten: opts.onConfigWritten } : {}),
        ...(currentExpectation ? { currentExpectation } : {}),
        ...(opts.beforePersistentApply
          ? { beforePersistentApply: opts.beforePersistentApply }
          : {}),
      };
    },
    Boolean(opts.cliOptions.dryRun && opts.cliOptions.json),
  );
}

export async function runConfigPatch(opts: {
  cliOptions: ConfigPatchOptions;
  runtime?: RuntimeEnv;
  localStateOwner?: ConfigMutationOwner;
}) {
  const signal = opts.cliOptions.stdin ? getAsyncWorkSignal() : undefined;
  return runConfigMutation({ ...opts, preparationSignal: signal }, async () => {
    const { configPatchModeError, readConfigPatchOperations } =
      await import("./config-cli-input.js");
    if (opts.cliOptions.allowExec && !opts.cliOptions.dryRun) {
      throw configPatchModeError("--allow-exec requires --dry-run.");
    }
    if (opts.cliOptions.json && !opts.cliOptions.dryRun) {
      throw configPatchModeError("--json requires --dry-run.");
    }
    return {
      operations: await readConfigPatchOperations(opts.cliOptions, (message) =>
        (opts.runtime ?? defaultRuntime).error(message),
      ),
      successMode: "patch",
    };
  });
}

export async function runConfigGet(opts: { path: string; json?: boolean; runtime?: RuntimeEnv }) {
  const runtime = opts.runtime ?? defaultRuntime;
  try {
    const parsedPath = parseConfigSetPath(opts.path);
    const { readConfigFileSnapshotWithPluginMetadata } = await import("../config/config.js");
    const { ensureValidConfigSnapshotForCli } = await import("./config-cli-validation.js");
    const needsPluginSchema = ["plugins", "channels", "agents"].includes(parsedPath[0] ?? "");
    const read = await withLiveStateReads(() =>
      readConfigFileSnapshotWithPluginMetadata({
        observe: false,
        completePluginMetadata: needsPluginSchema,
      }),
    );
    const { snapshot, pluginMetadataSnapshot } = read;
    ensureValidConfigSnapshotForCli(snapshot, runtime, { json: opts.json });
    if (needsPluginSchema && !pluginMetadataSnapshot) {
      throw new Error("Config plugin metadata unavailable; refusing to display config values.");
    }
    const { redactConfigObject } = await import("../config/redact-snapshot.js");
    const runtimeSchema =
      needsPluginSchema && pluginMetadataSnapshot
        ? (await import("../config/runtime-schema.js")).buildRuntimeConfigSchemaFromRegistry(
            pluginMetadataSnapshot.manifestRegistry,
            snapshot.sourceConfig,
          )
        : undefined;
    const uiHints =
      runtimeSchema?.uiHints ??
      (await import("../config/schema-base.js")).computeBaseConfigUiHints();
    const redacted = redactConfigObject(snapshot.config, uiHints);
    const res = getAtPath(redacted, resolveStoredAgentsEntryKey(redacted, parsedPath));
    if (res.outOfRange) {
      const { offset, index, length } = res.outOfRange;
      const arrayPath = formatConcreteConfigPath(parsedPath.slice(0, offset), redacted);
      const hint =
        length === 0
          ? "The array is empty."
          : length === 1
            ? "Use index 0."
            : `Use an index from 0 to ${length - 1}.`;
      throw new Error(`Index ${index} is out of range for config array ${arrayPath}. ${hint}`);
    }
    if (!res.found || res.value === undefined) {
      const schema =
        runtimeSchema?.schema ??
        (await import("../config/schema.js")).buildConfigSchemaCore().schema;
      const autoManaged = AUTO_MANAGED_CONFIG_META_PATHS.some(
        (managedPath) =>
          parsedPath.every((segment, index) => managedPath[index] === segment) ||
          managedPath.every((segment, index) => parsedPath[index] === segment),
      );
      const message = !isConfigSchemaPath(schema, parsedPath)
        ? `Unknown config path: ${opts.path}. Run ${formatCliCommand("openclaw config schema")} to inspect valid paths.`
        : `Config path is valid but unset: ${opts.path}. ${
            autoManaged
              ? "This path contains metadata managed automatically by OpenClaw on config writes; it cannot be authored with config set."
              : resolveIsConfigReadOnly()
                ? resolveIsNixMode()
                  ? "Set the value in your Nix source, rebuild your deployment, then rerun this command."
                  : "Set the value in your external deployment source, deploy the updated config, then rerun this command."
                : `The runtime default applies until you set an authored value with ${formatCliCommand(`openclaw config set ${quoteCliArg(opts.path)} <value>`)}.`
          }`;
      if (opts.json) {
        writeRuntimeJson(runtime, formatCliJsonFailure(message));
        exitCliAfterOutput(runtime, 1);
      }
      runtime.error(danger(terminalText`${message}`));
      exitCliAfterOutput(runtime, 1);
    }
    if (
      !opts.json &&
      (typeof res.value === "string" ||
        typeof res.value === "number" ||
        typeof res.value === "boolean")
    ) {
      writeRuntimeStdout(runtime, `${String(res.value)}\n`);
    } else {
      writeRuntimeJson(runtime, res.value);
    }
  } catch (err) {
    if (err instanceof ExitError) {
      throw err;
    }
    if (opts.json) {
      writeRuntimeJson(runtime, formatCliJsonFailure(err));
      exitCliAfterOutput(runtime, 1);
    }
    runtime.error(danger(terminalText`${formatErrorMessage(err)}`));
    exitCliAfterOutput(runtime, 1);
  }
}

export async function runConfigUnset(opts: {
  path: string;
  cliOptions?: ConfigUnsetOptions;
  runtime?: RuntimeEnv;
  beforePersistentApply?: () => void;
  localStateOwner?: ConfigMutationOwner;
}) {
  const cliOptions = opts.cliOptions ?? {};
  return runConfigMutation({ ...opts, cliOptions }, async () => {
    const { buildUnsetOperation } = await import("./config-cli-input.js");
    if (cliOptions.allowExec && !cliOptions.dryRun) {
      throw new Error("--allow-exec can only be used with --dry-run.");
    }
    if (cliOptions.json && !cliOptions.dryRun) {
      throw new Error("--json can only be used with --dry-run.");
    }
    const pathTokens = parseConcreteConfigPathTokens(opts.path);
    return {
      operations: [buildUnsetOperation(pathTokens.map(String), pathTokens)],
      successMode: "set",
      ...(opts.beforePersistentApply ? { beforePersistentApply: opts.beforePersistentApply } : {}),
    };
  });
}

export function registerConfigCli(program: Command) {
  const cmd = program
    .command("config")
    .description(
      "Non-interactive config helpers (get/set/patch/unset/file/schema/validate). Run without subcommand for guided setup.",
    )
    .addHelpText("after", () => formatDocsHelp("/cli/config"))
    .option(
      "--section <section>",
      "Configuration sections for guided setup (repeatable). Use with no subcommand.",
      collectOption,
      [] as string[],
    )
    .action(async (opts) => {
      const { configureCommandFromSectionsArg } = await import("../commands/configure.commands.js");
      await configureCommandFromSectionsArg(opts.section);
    });
  setCommandJsonMode(cmd, "output", ({ argv }) => isConfigMachineOutput(argv));

  cmd
    .command("get")
    .description("Get a config value by dot path")
    .argument("<path>", "Config path (dot or bracket notation)")
    .option("--json", "Output JSON", false)
    .action(async (path: string, opts) => {
      await runConfigGet({ path, json: Boolean(opts.json) });
    });

  setCommandJsonMode(cmd.command("set"), "parse-only", ({ argv }) => isConfigSetJsonParseOnly(argv))
    .description(CONFIG_SET_DESCRIPTION)
    .argument("[path]", "Config path (dot or bracket notation)")
    .argument("[value]", "Value (JSON/JSON5 or raw string)")
    .option("--strict-json", "Strict JSON parsing (error instead of raw string fallback)", false)
    .option(
      "--json",
      "Output JSON with --dry-run. Deprecated alias for --strict-json when parsing input.",
      false,
    )
    .option("--expect-current-absent", "Write only when the authored path is absent", false)
    .option(
      "--expect-current-json <json>",
      "Write only when the authored path exactly matches this strict JSON value",
    )
    .option(
      "--dry-run",
      "Validate changes without writing openclaw.json (checks run in builder/json/batch modes; exec SecretRefs are skipped unless --allow-exec is set)",
      false,
    )
    .option("--allow-exec", CONFIG_ALLOW_EXEC_DESCRIPTION, false)
    .option("--merge", "Merge object/map values instead of replacing the target path", false)
    .option(
      "--replace",
      "Allow full replacement of protected map/list paths such as agents.defaults.models",
      false,
    )
    .option("--ref-provider <alias>", "SecretRef builder: provider alias")
    .option("--ref-source <source>", "SecretRef builder: source (env|file|exec|store)")
    .option("--ref-id <id>", "SecretRef builder: ref id")
    .option("--provider-source <source>", "Provider builder: source (env|file|exec|store)")
    .option(
      "--provider-allowlist <envVar>",
      "Provider builder (env): allowlist entry (repeatable)",
      collectOption,
      [] as string[],
    )
    .option("--provider-path <path>", "Provider builder (file): path")
    .option("--provider-mode <mode>", "Provider builder (file): mode (singleValue|json)")
    .option("--provider-timeout-ms <ms>", "Provider builder (file|exec): timeout ms")
    .option("--provider-max-bytes <bytes>", "Provider builder (file): max bytes")
    .option("--provider-command <path>", "Provider builder (exec): absolute command path")
    .option(
      "--provider-arg <arg>",
      "Provider builder (exec): command arg (repeatable)",
      collectOption,
      [] as string[],
    )
    .option("--provider-no-output-timeout-ms <ms>", "Provider builder (exec): no-output timeout ms")
    .option("--provider-max-output-bytes <bytes>", "Provider builder (exec): max output bytes")
    .option("--provider-json-only", "Provider builder (exec): require JSON output", false)
    .option(
      "--provider-env <key=value>",
      "Provider builder (exec): env assignment (repeatable)",
      collectOption,
      [] as string[],
    )
    .option(
      "--provider-pass-env <envVar>",
      "Provider builder (exec): pass host env var (repeatable)",
      collectOption,
      [] as string[],
    )
    .option(
      "--provider-trusted-dir <path>",
      "Provider builder (exec): trusted directory (repeatable)",
      collectOption,
      [] as string[],
    )
    .option("--batch-json <json>", "Batch mode: JSON array of set operations")
    .option("--batch-file <path>", "Batch mode: read JSON array of set operations from file")
    .action(async (path: string | undefined, value: string | undefined, opts: ConfigSetOptions) => {
      await runConfigSet({
        path,
        value,
        cliOptions: opts,
        localStateOwner: { method: "config set", target: path ?? "config" },
      });
    });

  cmd
    .command("patch")
    .description(CONFIG_PATCH_DESCRIPTION)
    .option("--file <path>", "Read a JSON5 config patch object from file")
    .option("--stdin", "Read a JSON5 config patch object from stdin", false)
    .option(
      "--dry-run",
      "Validate changes without writing openclaw.json (checks schema and SecretRef resolvability; exec SecretRefs are skipped unless --allow-exec is set)",
      false,
    )
    .option("--allow-exec", CONFIG_ALLOW_EXEC_DESCRIPTION, false)
    .option("--json", "Output dry-run result as JSON", false)
    .option(
      "--replace-path <path>",
      "Replace the object or array at this dot/bracket path instead of recursively applying it (repeatable)",
      collectOption,
      [] as string[],
    )
    .action(async (opts: ConfigPatchOptions) => {
      await runConfigPatch({
        cliOptions: opts,
        localStateOwner: { method: "config patch", target: "config" },
      });
    });

  cmd
    .command("unset")
    .description("Remove a config value by dot path")
    .argument("<path>", "Config path (dot or bracket notation)")
    .option("--dry-run", "validate the removal without writing the config file")
    .option("--allow-exec", "allow exec SecretRef providers during --dry-run")
    .option("--json", "print dry-run result as JSON")
    .action(async (path: string, options: ConfigUnsetOptions) => {
      await runConfigUnset({
        path,
        cliOptions: options,
        localStateOwner: { method: "config unset", target: path },
      });
    });

  cmd
    .command("file")
    .description("Print the active config file path")
    .option("--json", "Output JSON", false)
    .action(async (opts: { json?: boolean; runtime?: RuntimeEnv }) => {
      const runtime = opts.runtime ?? defaultRuntime;
      try {
        const path = resolveConfigPath();
        if (opts.json) {
          writeRuntimeJson(runtime, { path });
          return;
        }
        writeRuntimeStdout(runtime, `${path}\n`);
      } catch (err) {
        runtime.error(danger(terminalText`${formatErrorMessage(err)}`));
        exitCliAfterOutput(runtime, 1);
      }
    });
  cmd
    .command("schema")
    .description("Print the JSON schema for openclaw.json")
    .option("--json", "Output JSON", false)
    .action(async (opts: { runtime?: RuntimeEnv } = {}) => {
      const runtime = opts.runtime ?? defaultRuntime;
      try {
        const { readBestEffortRuntimeConfigSchema } = await import("../config/runtime-schema.js");
        const schema = (await withLiveStateReads(readBestEffortRuntimeConfigSchema)).schema as {
          properties?: Record<string, unknown>;
        };
        writeRuntimeJson(runtime, {
          ...schema,
          properties: { $schema: { type: "string" }, ...schema.properties },
        });
      } catch (err) {
        runtime.error(danger(terminalText`Config schema error: ${formatErrorMessage(err)}`));
        exitCliAfterOutput(runtime, 1);
      }
    });
  cmd
    .command("validate")
    .description("Validate the current config against the schema without starting the gateway")
    .option("--json", "Output validation result as JSON", false)
    .action(async (opts) => {
      const json = Boolean(opts.json);
      const runtime = defaultRuntime;
      let outputPath = CONFIG_PATH ?? "openclaw.json";
      try {
        const { readConfigSnapshotForEngineSelection } =
          await import("../commands/config-preflight-snapshot.js");
        const { readConfigFileSnapshotWithPluginMetadata } = await import("../config/config.js");
        const { finishConfigValidationForCli } = await import("./config-cli-validation.js");
        const { formatInvalidConfigRepairHint } = await import("./config-recovery-hints.js");
        const snapshot = await withLiveStateReads(async () => {
          const selected = await readConfigSnapshotForEngineSelection();
          return isConfigReadFailure(selected) ||
            selected.issues.some((issue) => issue.errorCode === "CONFIG_SOURCE_INVALID")
            ? selected
            : await finishConfigValidationForCli(
                await readConfigFileSnapshotWithPluginMetadata({
                  observe: false,
                  prepareValidation: "strict",
                  completePluginMetadata: false,
                }),
              );
        });
        outputPath = snapshot.path;
        const shortPath = shortenHomePath(outputPath);
        if (!snapshot.exists) {
          if (json) {
            writeRuntimeJson(
              runtime,
              { ...formatCliJsonFailure("file not found"), valid: false, path: outputPath },
              0,
            );
          } else {
            runtime.error(danger(`Config file not found: ${formatConfigFilePath(outputPath)}`));
            runtime.error(
              `Create one with ${formatRecoveryCommand("openclaw onboard")} or run ${formatRecoveryCommand("openclaw doctor --fix")}.`,
            );
          }
          exitCliAfterOutput(runtime, 1);
        }
        if (!snapshot.valid) {
          if (json) {
            const issues = snapshot.issues.map((issue) => {
              const keys = issue.unknownSettings?.keys;
              const line = resolveConfigIssueLineInRaw(snapshot.raw, issue.pathSegments);
              return {
                ...normalizeConfigIssue(issue),
                ...(keys ? { code: "unrecognized_keys", keys } : {}),
                ...(line ? { file: outputPath, line } : {}),
              };
            });
            writeRuntimeJson(runtime, {
              ...formatCliJsonFailure(`OpenClaw config is invalid: ${shortPath}`),
              repairHint: formatInvalidConfigRepairHint(snapshot, "to repair, then retry."),
              valid: false,
              path: outputPath,
              issues,
            });
          } else {
            runtime.error(`Config needs correction: ${formatConfigFilePath(outputPath)}`);
            const lines = renderConfigValidationIssueLines(snapshot, (issue) => {
              const path = issue.path || "Top level";
              if (!issue.unknownSettings) {
                return formatConfigIssueLine({ ...issue, path }, "");
              }
              const { keys, pluginId } = issue.unknownSettings;
              const count =
                keys.length === 1 ? "1 unknown setting" : `${keys.length} unknown settings`;
              const message = pluginId ? `${count} for plugin ${pluginId}` : count;
              const heading = formatConfigIssueLine({ ...issue, path, message }, "");
              return [heading, ...keys.map((key) => terminalText`    ${JSON.stringify(key)}`)].join(
                "\n",
              );
            });
            for (const line of lines) {
              runtime.error(`  ${line}`);
            }
            runtime.error("");
            runtime.error(
              formatInvalidConfigRepairHint(snapshot, "to repair, or fix the keys above manually."),
            );
            runtime.error(
              `Run ${formatRecoveryCommand("openclaw config schema")} to inspect supported settings and values, then rerun ${formatRecoveryCommand("openclaw config validate")}.`,
            );
          }
          exitCliAfterOutput(runtime, 1);
        }
        const warnings = normalizeConfigIssues(snapshot.warnings);
        if (json) {
          writeRuntimeJson(runtime, { valid: true, path: outputPath, warnings }, 0);
        } else {
          runtime.log(success(`Config valid: ${formatConfigFilePath(outputPath)}`));
          if (warnings.length > 0) {
            runtime.log(warn(`${warnings.length} warning(s):`));
            for (const line of formatConfigIssueLines(warnings, warn("!"), {
              normalizeRoot: true,
            })) {
              runtime.log(`  ${line}`);
            }
          }
        }
      } catch (err) {
        if (err instanceof ExitError) {
          throw err;
        }
        if (json) {
          writeRuntimeJson(
            runtime,
            { ...formatCliJsonFailure(err), valid: false, path: outputPath },
            0,
          );
        } else {
          runtime.error(danger(terminalText`Config validation error: ${formatErrorMessage(err)}`));
        }
        exitCliAfterOutput(runtime, 1);
      }
    });
}
