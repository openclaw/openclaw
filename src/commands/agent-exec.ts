import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseStrictNonNegativeInteger } from "@openclaw/normalization-core/number-coercion";
import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { findAgentRunTerminalOutcome } from "../agents/agent-run-terminal-error.js";
import { createAgentToolExecutionBudget } from "../agents/agent-tool-source-execution-guard.js";
import {
  recordAgentCleanupFailure,
  createAgentCleanupScope,
} from "../agents/run-cleanup-timeout.js";
import { createSkillExposureReceiptCollector } from "../agents/skill-exposure-receipt.js";
import { isExecutionIdentityCollectionEnabled } from "../audit/audit-config.js";
import { formatErrorMessage } from "../infra/errors.js";
import {
  getInstallationTarget,
  LOCAL_INSTALLATION_TARGET_UNSUPPORTED,
} from "../infra/installation-target-context.js";
import { applyProcessEnvKeys } from "../infra/process-env.js";
import { writeRuntimeJson, writeRuntimeStdout, type RuntimeEnv } from "../runtime.js";
import {
  applyExecConfigOverrides,
  buildExecRunConfig,
  resolveAgentExecPrompt,
  resolveExecBaseConfig,
  type AgentExecCliOptions,
} from "./agent-exec-input.js";
import { classifyAgentExecResult, type AgentExecEnvelope } from "./agent-exec-result.js";

type AgentExecCommandResult = {
  envelope: AgentExecEnvelope;
  exitCode: 0 | 1 | 2;
  toolCalls: number;
};

function normalizeCodeMode(
  value: AgentExecCliOptions["codeMode"],
): false | "auto" | true | undefined {
  if (value === undefined) {
    return undefined;
  }
  const modes = { direct: false, auto: "auto", code: true } as const;
  if (typeof value === "string" && Object.hasOwn(modes, value)) {
    return modes[value];
  }
  throw new Error("--code-mode must be one of direct, auto, code.");
}

async function requireDirectory(value: string, label: string): Promise<string> {
  const resolved = path.resolve(value);
  let stat;
  try {
    stat = await fs.stat(resolved);
  } catch (error) {
    throw new Error(`${label} does not exist: ${resolved}`, { cause: error });
  }
  if (!stat.isDirectory()) {
    throw new Error(`${label} is not a directory: ${resolved}`);
  }
  return resolved;
}

function isStructuredTimeoutError(error: unknown): boolean {
  if (findAgentRunTerminalOutcome(error)?.status === "timeout") {
    return true;
  }
  let candidate = error;
  for (let depth = 0; depth < 4; depth += 1) {
    const record = asOptionalObjectRecord(candidate);
    if (!record) {
      return false;
    }
    if (
      record.name === "TimeoutError" ||
      record.code === "ETIMEDOUT" ||
      record.reason === "timeout"
    ) {
      return true;
    }
    candidate = record.cause;
  }
  return false;
}

/** Run one isolated embedded agent turn and project its stable CLI result. */
export async function agentExecCommand(
  positionalMessage: string | undefined,
  opts: AgentExecCliOptions,
  runtime: RuntimeEnv,
): Promise<AgentExecCommandResult> {
  const sessionId = randomUUID();
  const runId = opts.skillExposureReceipt === true && opts.json === true ? randomUUID() : undefined;
  const skillExposure = runId ? createSkillExposureReceiptCollector(runId) : undefined;
  const abortController = new AbortController();
  const signal = abortController.signal;
  const toolBudget = createAgentToolExecutionBudget({
    signal,
    abort: (reason) => abortController.abort(reason),
  });
  const resultForEnvelope = (envelope: AgentExecEnvelope): AgentExecCommandResult => ({
    envelope,
    exitCode: envelope.status === "ok" ? 0 : envelope.status === "timeout" ? 2 : 1,
    toolCalls: toolBudget.toolCalls,
  });
  let commandResult: AgentExecCommandResult;
  const runtimeCleanup = createAgentCleanupScope();
  let temporaryStateDir: string | undefined;
  let restoreEnvironment: (() => void) | undefined;
  let restoreConfigEnvironment: (() => void) | undefined;
  let restoreOverrideEnvironment: (() => void) | undefined;
  let restoreRuntimeConfigSnapshot: (() => void) | undefined;
  let runtimePaths: typeof import("../config/paths.js") | undefined;
  let configIo: typeof import("../config/io.js") | undefined;
  let temporaryDatabaseScope:
    | import("../state/openclaw-state-db-async-lifecycle.js").OpenClawDatabaseMaintenanceScope
    | undefined;
  let abortSignal = signal;
  let signalBridge:
    | ReturnType<(typeof import("../infra/process-signal-bridge.js"))["createProcessSignalBridge"]>
    | undefined;
  try {
    signal.throwIfAborted();
    if (opts.skillExposureReceipt === true && opts.json !== true) {
      throw new Error("--skill-exposure-receipt requires --json.");
    }
    const codeModeOverride = normalizeCodeMode(opts.codeMode);
    const prompt = await resolveAgentExecPrompt(positionalMessage, opts.messageFile);
    const cwd = await requireDirectory(opts.cwd ?? process.cwd(), "Working directory");
    const { createProcessSignalBridge } = await import("../infra/process-signal-bridge.js");
    // Admit cancellation before creating state so signals unwind temporary runs too.
    signalBridge = createProcessSignalBridge();
    abortSignal = AbortSignal.any([signal, signalBridge.signal]);
    const stateDir = opts.stateDir
      ? await requireDirectory(opts.stateDir, "State directory")
      : await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-agent-exec-"));
    // Cleanup owns only the temporary state directory, never the caller's --state-dir.
    temporaryStateDir = opts.stateDir ? undefined : stateDir;
    configIo = await import("../config/io.js");
    const previousRuntimeConfigSnapshot = configIo.getRuntimeConfigSnapshot();
    const previousRuntimeConfigSourceSnapshot = configIo.getRuntimeConfigSourceSnapshot();
    const snapshotIo = configIo;
    restoreRuntimeConfigSnapshot = () => {
      if (previousRuntimeConfigSnapshot) {
        snapshotIo.setRuntimeConfigSnapshot(
          previousRuntimeConfigSnapshot,
          previousRuntimeConfigSourceSnapshot ?? undefined,
        );
      } else {
        snapshotIo.clearRuntimeConfigSnapshot();
      }
    };
    // Load before redirecting state, then undo its env/shell imports so later runs
    // cannot inherit these credentials. The loader rolls back its own failed loads.
    const { restoreEnvChangesIfUnchanged, snapshotEnv } = configIo;
    const envBeforeConfigLoad = snapshotEnv(process.env);
    const loadedConfig = await resolveExecBaseConfig(opts);
    const envAfterConfigLoad = snapshotEnv(process.env);
    restoreConfigEnvironment = () =>
      restoreEnvChangesIfUnchanged({
        env: process.env,
        before: envBeforeConfigLoad,
        after: envAfterConfigLoad,
      });
    const baseConfig = await applyExecConfigOverrides(loadedConfig, opts.configOverride);
    if (opts.configOverride?.length) {
      const { prepareConfigRuntimeEnv } = await import("../config/config-env-vars.js");
      restoreOverrideEnvironment = prepareConfigRuntimeEnv({
        previousConfig: loadedConfig,
        nextConfig: baseConfig,
      }).publish();
    }
    const runConfig = buildExecRunConfig({ base: baseConfig, cwd, opts });
    const runSourceConfig = buildExecRunConfig({
      base: snapshotIo.projectConfigOntoRuntimeSourceSnapshot(baseConfig),
      cwd,
      opts,
    });
    if (temporaryStateDir || opts.isolated) {
      // Throwaway state must never create stores in the operator's PostgreSQL namespaces.
      runConfig.database = { engine: "sqlite" };
      runSourceConfig.database = runConfig.database;
    }
    // Plugin discovery and its index keep the operator's roots after state moves.
    const inheritInstalledPlugins = opts.isolated !== true && opts.authEnvOnly !== true;
    const pluginInstallContext = inheritInstalledPlugins
      ? await import("../plugins/install-root-context.js")
      : undefined;
    const pluginInstallRoots = pluginInstallContext?.resolvePluginInstallRoots();
    // Without --timeout the run's deadline owner resolves agents.defaults.timeoutSeconds.
    if (opts.timeout !== undefined && parseStrictNonNegativeInteger(opts.timeout) === undefined) {
      throw new Error("--timeout must be a non-negative integer in seconds.");
    }
    const fallbacks = (opts.fallback ?? []).map((value) => value.trim()).filter(Boolean);
    if (fallbacks.length > 0 && !opts.model?.trim()) {
      throw new Error("--fallback requires --model so the primary model is explicit.");
    }
    const { resolveAgentDir, resolveAmbientOwnerAgentId } =
      await import("../agents/agent-scope-config.js");
    // Credentials follow the inherited agentDir, which runConfig strips for isolation.
    // Resolve their owner before redirecting state so default paths also stay real.
    const execAgentId = resolveAmbientOwnerAgentId(baseConfig, undefined, {
      surface: "agent exec",
      hint: "Set agents.defaults.systemAgent.agentId.",
    });
    if (getInstallationTarget()) {
      const [{ resolveSandboxConfigForAgent }, { resolveExecToolConfig }] = await Promise.all([
        import("../agents/sandbox/config.js"),
        import("../agents/lazy-exec-tool.js"),
      ]);
      const execHost = resolveExecToolConfig({ cfg: runConfig, agentId: execAgentId }).host;
      // Exec creates a fresh explicit (non-main) session. Preserve its configured
      // isolation instead of launching a fixer against a remote or sandbox copy.
      if (
        resolveSandboxConfigForAgent(runConfig, execAgentId).mode !== "off" ||
        execHost === "node" ||
        execHost === "sandbox"
      ) {
        throw new Error(LOCAL_INSTALLATION_TARGET_UNSUPPORTED);
      }
    }
    // Auth, session keys, and SQLite ownership must share one resolved owner.
    // Splitting these paths can select an agent's store but emit a `main` key.
    const storedAuthAgentDir = resolveAgentDir(baseConfig, execAgentId);
    runtimePaths = await import("../config/paths.js");
    const storedAuthStateDir = runtimePaths.resolveStateDir();
    const previous = {
      OPENCLAW_STATE_DIR: process.env.OPENCLAW_STATE_DIR,
      OPENCLAW_CONFIG_PATH: process.env.OPENCLAW_CONFIG_PATH,
      OPENCLAW_WORKSPACE_DIR: process.env.OPENCLAW_WORKSPACE_DIR,
    };
    // The published runtime snapshot owns config while state/workspace paths are redirected.
    process.env.OPENCLAW_STATE_DIR = stateDir;
    delete process.env.OPENCLAW_CONFIG_PATH;
    process.env.OPENCLAW_WORKSPACE_DIR = cwd;
    restoreEnvironment = () => applyProcessEnvKeys(Object.keys(previous), previous);
    runtimePaths.pinRuntimePaths();
    if (temporaryStateDir) {
      const { createOpenClawDatabaseMaintenanceScope } =
        await import("../state/openclaw-state-db-async-lifecycle.js");
      // Temporary runs own their resources without borrowing maintenance schema authority.
      temporaryDatabaseScope = createOpenClawDatabaseMaintenanceScope();
    }
    const [{ resolveDatabaseEngineSelection }, { installDatabaseEngineSelection }] =
      await Promise.all([
        import("../infra/database-engine/config.js"),
        import("../infra/database-engine/context.js"),
      ]);
    installDatabaseEngineSelection(await resolveDatabaseEngineSelection(runConfig));
    // Publish in memory; a temporary config file would expose resolved provider keys to tools.
    snapshotIo.setRuntimeConfigSnapshot(runConfig, runSourceConfig);
    const [
      { withAuthProfileStoreAgentDir, withEnvOnlyAuthProfileStore },
      { withHostExecInheritedEnvOmitted },
      { listKnownProviderAuthEnvVarNamesCore },
      { agentCommand },
    ] = await Promise.all([
      import("../agents/auth-profiles.js"),
      import("../infra/host-env-security.js"),
      import("../secrets/provider-env-vars.js"),
      import("./agent.js"),
    ]);
    let fallbackExhausted = false;
    let resultErrorPayload: string | true | undefined;
    const silentRuntime: RuntimeEnv = {
      log: () => {},
      error: (...args) => runtime.error(...args),
      exit: (code, exitOpts) => runtime.exit(code, exitOpts),
    };
    const invoke = async () => {
      abortSignal.throwIfAborted();
      return await agentCommand(
        {
          message: prompt,
          sessionId,
          ...(runId ? { runId } : {}),
          agentId: execAgentId,
          workspaceDir: cwd,
          cwd,
          model: opts.model,
          codeModeOverride,
          thinking: opts.thinking,
          timeout: opts.timeout,
          modelFallbacksOverride: fallbacks.length > 0 ? fallbacks : undefined,
          cleanupBundleMcpOnRunEnd: true,
          cleanupMemoryOnRunEnd: Boolean(temporaryStateDir),
          cleanupCliLiveSessionOnRunEnd: true,
          oneShotCliRun: true,
          operatorDirectRoot: true,
          abortSignal,
          onModelFallbackExhausted: () => {
            fallbackExhausted = true;
          },
          onResultErrorPayload: (message?: string) => {
            resultErrorPayload = message ?? true;
          },
          ...(skillExposure
            ? {
                skillExposure,
                onAgentToolResult: skillExposure.onAgentToolResult,
                onActiveModelSelected: skillExposure.modelSelected,
              }
            : {}),
        },
        silentRuntime,
      );
    };
    const runWithPluginInstallRoots = () =>
      pluginInstallContext && pluginInstallRoots
        ? pluginInstallContext.withPluginInstallRoots(pluginInstallRoots, invoke)
        : invoke();
    const runWithAuthScope = () =>
      opts.authEnvOnly === true
        ? withEnvOnlyAuthProfileStore(runWithPluginInstallRoots)
        : withAuthProfileStoreAgentDir(
            storedAuthAgentDir,
            storedAuthStateDir,
            runWithPluginInstallRoots,
          );
    const run = async () => {
      let stopLocalAuditWriter: (() => Promise<void>) | undefined;
      if (isExecutionIdentityCollectionEnabled(runConfig)) {
        try {
          stopLocalAuditWriter = (
            await import("./agent-local-audit.js")
          ).startAgentLocalAuditWriter(runConfig, { stateDir });
        } catch {
          // Admission emits a bounded warning if the direct-process writer is unavailable.
        }
      }
      try {
        return await toolBudget.run(() =>
          withHostExecInheritedEnvOmitted(
            listKnownProviderAuthEnvVarNamesCore({ env: process.env }),
            runWithAuthScope,
          ),
        );
      } finally {
        await stopLocalAuditWriter?.().catch(() => undefined);
      }
    };
    const { runWithLocalStateOwner } = await import("../cli/local-state-owner.js");
    // A caller's --state-dir is shared state: a running Gateway owns it.
    const result = await runtimeCleanup.run(() =>
      temporaryDatabaseScope
        ? temporaryDatabaseScope.run(run)
        : runWithLocalStateOwner({
            method: "agent exec --state-dir",
            params: {},
            target: "agent state",
            onForeignOwner: "refuse",
            onlineAlternative: "Omit --state-dir to use isolated temporary state.",
            signal: abortSignal,
            runLocal: run,
          }),
    );
    signal.throwIfAborted();
    if (!result) {
      throw new Error("Agent run returned no result");
    }
    const envelope = classifyAgentExecResult(result, fallbackExhausted, resultErrorPayload);
    if (!envelope.sessionId) {
      envelope.sessionId = sessionId;
    }
    commandResult = resultForEnvelope(envelope);
  } catch (error) {
    const status = isStructuredTimeoutError(error) ? "timeout" : "error";
    commandResult = resultForEnvelope({
      ok: false,
      status,
      final: "",
      payloads: [],
      model: null,
      provider: null,
      sessionId,
      error: {
        message: formatErrorMessage(error),
        kind: status === "timeout" ? "timeout" : "exception",
      },
    });
  }

  let cleanupError: unknown =
    runtimeCleanup.outcome === "uncertain"
      ? new Error(
          "Agent runtime cleanup did not settle; state ownership retained until this process exits",
        )
      : undefined;
  const recordCleanupError = (error: unknown) => {
    cleanupError = error;
  };
  if (!cleanupError && temporaryDatabaseScope) {
    const { waitForLocalBackgroundWork } = await import("../cli/local-state-owner.js");
    await waitForLocalBackgroundWork(abortSignal);
  }
  // Delayed worker registration can outlive its lexical maintenance scope. Drain the
  // exact temporary owners before the scope closes and the filesystem root is removed.
  if (!cleanupError && temporaryStateDir) {
    const { closeOpenClawAgentDatabasesAsync } =
      await import("../state/openclaw-agent-db-lifecycle.js");
    await closeOpenClawAgentDatabasesAsync(temporaryStateDir).catch(recordCleanupError);
  }
  if (!cleanupError && temporaryStateDir) {
    const [{ closeOpenClawStateDatabaseByPathAsync }, { resolveOpenClawStateSqlitePath }] =
      await Promise.all([
        import("../state/openclaw-state-db-cache.js"),
        import("../state/openclaw-state-db.paths.js"),
      ]);
    const temporaryStatePath = resolveOpenClawStateSqlitePath({
      ...process.env,
      OPENCLAW_STATE_DIR: temporaryStateDir,
    });
    await closeOpenClawStateDatabaseByPathAsync(temporaryStatePath).catch(recordCleanupError);
  }
  if (!cleanupError) {
    await temporaryDatabaseScope?.close().catch(recordCleanupError);
  }
  const runCleanupStep = (step: () => void) => {
    try {
      step();
    } catch (error) {
      cleanupError ??= error;
    }
  };
  runCleanupStep(() => restoreEnvironment?.());
  runCleanupStep(() => restoreOverrideEnvironment?.());
  runCleanupStep(() => restoreConfigEnvironment?.());
  runCleanupStep(() => configIo?.clearConfigCache());
  runCleanupStep(() =>
    restoreRuntimeConfigSnapshot
      ? restoreRuntimeConfigSnapshot()
      : configIo?.clearRuntimeConfigSnapshot(),
  );
  runCleanupStep(() => runtimePaths?.pinRuntimePaths());
  if (temporaryStateDir && !cleanupError) {
    try {
      await fs.rm(temporaryStateDir, { recursive: true, force: true });
    } catch (error) {
      cleanupError ??= error;
    }
  }
  if (cleanupError) {
    recordAgentCleanupFailure();
    const cleanupFailure = new Error(
      `Agent exec cleanup failed: ${formatErrorMessage(cleanupError)}`,
    );
    if (commandResult.envelope.ok) {
      commandResult = resultForEnvelope({
        ...commandResult.envelope,
        ok: false,
        status: "error",
        error: { message: cleanupFailure.message, kind: "cleanup" },
      });
    } else {
      runtime.error(cleanupFailure.message);
    }
  }

  if (skillExposure) {
    Object.assign(commandResult.envelope, skillExposure.finish(cleanupError === undefined));
  }
  const receivedSignal = signalBridge?.getReceivedSignal();
  signalBridge?.dispose();
  if (receivedSignal) {
    runtime.exit(receivedSignal === "SIGINT" ? 130 : 143, { resetStream: process.stderr });
    return commandResult;
  }

  const envelope = commandResult.envelope;
  const json = opts.json === true;
  if (json) {
    writeRuntimeJson(runtime, envelope);
  } else if (envelope.final) {
    writeRuntimeStdout(runtime, envelope.final);
  }
  if (!envelope.ok && envelope.error) {
    runtime.error(envelope.error.message);
  }
  return commandResult;
}
