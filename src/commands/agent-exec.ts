import { randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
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
  runOwnedAgentCleanup,
} from "../agents/run-cleanup-timeout.js";
import { isExecutionIdentityCollectionEnabled } from "../audit/audit-config.js";
import type { LocalWorkRetirement } from "../cli/local-state-owner.js";
import { reportAgentExecState, reportAgentExecCleanupDeadline } from "../cli/one-shot-exit.js";
import { formatErrorMessage, toErrorObject } from "../infra/errors.js";
import {
  getInstallationTarget,
  LOCAL_INSTALLATION_TARGET_UNSUPPORTED,
} from "../infra/installation-target-context.js";
import { applyProcessEnvKeys } from "../infra/process-env.js";
import { writeRuntimeJson, writeRuntimeStdout, type RuntimeEnv } from "../runtime.js";
import type { CaptureWitness } from "./agent-exec-capture-holder-qualification.js";
import {
  type CaptureHolder,
  markExecCaptureHolder,
  unverifiedCaptureHolder,
  markExecCleanup,
  targetClass,
  witnessExecCaptureRoot,
} from "./agent-exec-cleanup-qualification.js";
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

export async function agentExecCommand(
  positionalMessage: string | undefined,
  opts: AgentExecCliOptions,
  runtime: RuntimeEnv,
): Promise<AgentExecCommandResult> {
  return (await prepareAgentExecCommand(positionalMessage, opts, runtime))();
}

export async function prepareAgentExecCommand(
  positionalMessage: string | undefined,
  opts: AgentExecCliOptions,
  runtime: RuntimeEnv,
): Promise<(joinCliResources?: () => Promise<void>) => Promise<AgentExecCommandResult>> {
  const sessionId = randomUUID();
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
  let cleanupDeadline = 0;
  const runtimeCleanup = createAgentCleanupScope((deadline) => {
    cleanupDeadline = Math.max(cleanupDeadline, deadline);
    reportAgentExecCleanupDeadline(deadline);
  });
  let captureWitness: CaptureWitness | undefined;
  let allocatedRoot: Awaited<ReturnType<typeof witnessExecCaptureRoot>> | undefined;
  let captureResult: Promise<CaptureHolder | undefined> | undefined;
  let temporaryStateDir: string | undefined;
  let temporaryIdentity: BigIntStats | undefined;
  let sandboxCleanupError: Error | undefined;
  let retireSandbox: LocalWorkRetirement | undefined;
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
    const codeModeOverride = normalizeCodeMode(opts.codeMode);
    const prompt = await resolveAgentExecPrompt(positionalMessage, opts.messageFile);
    const cwd = await requireDirectory(opts.cwd ?? process.cwd(), "Working directory");
    const { createProcessSignalBridge } = await import("../infra/process-signal-bridge.js");
    signalBridge = createProcessSignalBridge();
    abortSignal = AbortSignal.any([signal, signalBridge.signal]);
    const stateDir = opts.stateDir
      ? await requireDirectory(opts.stateDir, "State directory")
      : await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-agent-exec-"));
    temporaryStateDir = opts.stateDir ? undefined : stateDir;
    if (temporaryStateDir) {
      temporaryIdentity = await fs.lstat(temporaryStateDir, { bigint: true });
      if (
        process.platform === "win32" &&
        /^[0-9a-f]{12}$/u.test(process.env.OPENCLAW_TEST_EXEC_CLEANUP_RECEIPT ?? "")
      ) {
        allocatedRoot = await witnessExecCaptureRoot(temporaryStateDir).catch(() => undefined);
      }
      await reportAgentExecState({ disposition: "temporary", directory: temporaryStateDir });
    }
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
      runConfig.database = { engine: "sqlite" };
      runSourceConfig.database = runConfig.database;
    }
    const inheritInstalledPlugins = opts.isolated !== true && opts.authEnvOnly !== true;
    const pluginInstallContext = inheritInstalledPlugins
      ? await import("../plugins/install-root-context.js")
      : undefined;
    const pluginInstallRoots = pluginInstallContext?.resolvePluginInstallRoots();
    if (opts.timeout !== undefined && parseStrictNonNegativeInteger(opts.timeout) === undefined) {
      throw new Error("--timeout must be a non-negative integer in seconds.");
    }
    const fallbacks = (opts.fallback ?? []).map((value) => value.trim()).filter(Boolean);
    if (fallbacks.length > 0 && !opts.model?.trim()) {
      throw new Error("--fallback requires --model so the primary model is explicit.");
    }
    const { resolveAgentDir, resolveAmbientOwnerAgentId } =
      await import("../agents/agent-scope-config.js");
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
      if (
        resolveSandboxConfigForAgent(runConfig, execAgentId).mode !== "off" ||
        execHost === "node" ||
        execHost === "sandbox"
      ) {
        throw new Error(LOCAL_INSTALLATION_TARGET_UNSUPPORTED);
      }
    }
    const storedAuthAgentDir = resolveAgentDir(baseConfig, execAgentId);
    runtimePaths = await import("../config/paths.js");
    const storedAuthStateDir = runtimePaths.resolveStateDir();
    const previous = {
      OPENCLAW_STATE_DIR: process.env.OPENCLAW_STATE_DIR,
      OPENCLAW_CONFIG_PATH: process.env.OPENCLAW_CONFIG_PATH,
      OPENCLAW_WORKSPACE_DIR: process.env.OPENCLAW_WORKSPACE_DIR,
    };
    process.env.OPENCLAW_STATE_DIR = stateDir;
    delete process.env.OPENCLAW_CONFIG_PATH;
    process.env.OPENCLAW_WORKSPACE_DIR = cwd;
    restoreEnvironment = () => applyProcessEnvKeys(Object.keys(previous), previous);
    runtimePaths.pinRuntimePaths();
    if (temporaryStateDir) {
      if (allocatedRoot) {
        const owned = allocatedRoot;
        captureWitness = await import("./agent-exec-capture-holder-qualification.js")
          .then((fixture) => fixture.observeExecCaptureHolder(owned))
          .catch(() => undefined);
        await captureWitness?.prepare();
      }
      const { createOpenClawDatabaseMaintenanceScope } =
        await import("../state/openclaw-state-db-async-lifecycle.js");
      temporaryDatabaseScope = createOpenClawDatabaseMaintenanceScope();
    }
    const [{ resolveDatabaseEngineSelection }, { installDatabaseEngineSelection }] =
      await Promise.all([
        import("../infra/database-engine/config.js"),
        import("../infra/database-engine/context.js"),
      ]);
    installDatabaseEngineSelection(await resolveDatabaseEngineSelection(runConfig));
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
        },
        silentRuntime,
      );
    };
    let stopLocalAuditWriter: (() => Promise<void>) | undefined;
    const invokeWithSandboxBackend = async () => {
      if (!inheritInstalledPlugins) {
        return invoke();
      }
      const { resolveSandboxConfigForAgent } = await import("../agents/sandbox/config.js");
      const { mode, backend } = resolveSandboxConfigForAgent(runConfig, execAgentId);
      const { CORE_SANDBOX_BACKEND_IDS } = await import("../agents/sandbox/config-contract.js");
      if (mode === "off" || CORE_SANDBOX_BACKEND_IDS.has(backend)) {
        return invoke();
      }
      const { withAgentExecSandboxBackend } = await import("./agent-exec-sandbox-backend.js");
      return withAgentExecSandboxBackend(
        {
          config: runConfig,
          workspaceDir: cwd,
          backend,
          stateDir,
          sessionId,
          temporaryState: Boolean(temporaryStateDir),
          signal: abortSignal,
          setRetirement: (retire) => {
            retireSandbox = async (disposeMcp) => {
              try {
                await retire(disposeMcp);
              } finally {
                await stopLocalAuditWriter?.().catch(() => undefined);
              }
            };
          },
          onCleanupError: (error) => {
            sandboxCleanupError = toErrorObject(error, "Sandbox backend cleanup failed");
            recordAgentCleanupFailure();
          },
        },
        invoke,
      );
    };
    const runWithPluginInstallRoots = () =>
      pluginInstallContext && pluginInstallRoots
        ? pluginInstallContext.withPluginInstallRoots(pluginInstallRoots, invokeWithSandboxBackend)
        : invokeWithSandboxBackend();
    const runWithAuthScope = () =>
      opts.authEnvOnly === true
        ? withEnvOnlyAuthProfileStore(runWithPluginInstallRoots)
        : withAuthProfileStoreAgentDir(
            storedAuthAgentDir,
            storedAuthStateDir,
            runWithPluginInstallRoots,
          );
    const run = async () => {
      if (isExecutionIdentityCollectionEnabled(runConfig)) {
        try {
          stopLocalAuditWriter = (
            await import("./agent-local-audit.js")
          ).startAgentLocalAuditWriter(runConfig, { stateDir });
        } catch {}
      }
      try {
        return await toolBudget.run(() =>
          withHostExecInheritedEnvOmitted(
            listKnownProviderAuthEnvVarNamesCore({ env: process.env }),
            runWithAuthScope,
          ),
        );
      } finally {
        if (!retireSandbox) {
          await stopLocalAuditWriter?.().catch(() => undefined);
        }
      }
    };
    const { runWithLocalStateOwner } = await import("../cli/local-state-owner.js");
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
            getLocalWorkRetirement: () => retireSandbox,
            runLocal: async () => {
              await reportAgentExecState({ disposition: "durable", directory: stateDir });
              return run();
            },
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

  if (
    temporaryDatabaseScope &&
    (retireSandbox || (!sandboxCleanupError && runtimeCleanup.outcome === "closed"))
  ) {
    const { waitForLocalBackgroundWork } = await import("../cli/local-state-owner.js");
    await runtimeCleanup.run(() => waitForLocalBackgroundWork(abortSignal, retireSandbox));
  }
  let cleanupError: unknown =
    sandboxCleanupError ??
    (runtimeCleanup.outcome === "uncertain"
      ? new Error(
          "Agent runtime cleanup did not settle; state ownership retained until this process exits",
        )
      : undefined);
  if (cleanupError) {
    markExecCleanup(sandboxCleanupError ? "sandbox" : "runtime", cleanupError, temporaryStateDir);
  }
  const recordCleanupError =
    (stage: "agent-db" | "state-db" | "database-scope") => (error: unknown) => {
      markExecCleanup(stage, error, temporaryStateDir);
      cleanupError = error;
    };
  if (!cleanupError && temporaryStateDir) {
    const { closeOpenClawAgentDatabasesAsync } =
      await import("../state/openclaw-agent-db-lifecycle.js");
    await closeOpenClawAgentDatabasesAsync(temporaryStateDir).catch(recordCleanupError("agent-db"));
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
    await closeOpenClawStateDatabaseByPathAsync(temporaryStatePath).catch(
      recordCleanupError("state-db"),
    );
  }
  if (!cleanupError) {
    await temporaryDatabaseScope?.close().catch(recordCleanupError("database-scope"));
  }
  const runCleanupStep = (step: () => void) => {
    try {
      step();
    } catch (error) {
      markExecCleanup("restore", error, temporaryStateDir);
      cleanupError ??= error;
    }
  };
  runCleanupStep(() => restoreEnvironment?.());
  runCleanupStep(() => restoreOverrideEnvironment?.());
  runCleanupStep(() => restoreConfigEnvironment?.());
  runCleanupStep(() =>
    restoreRuntimeConfigSnapshot
      ? restoreRuntimeConfigSnapshot()
      : configIo?.clearRuntimeConfigSnapshot(),
  );
  runCleanupStep(() => runtimePaths?.pinRuntimePaths());
  return async (joinCliResources) => {
    if (joinCliResources) {
      try {
        const { createSubsystemLogger } = await import("../logging/subsystem.js");
        await runtimeCleanup.run(() =>
          runOwnedAgentCleanup({
            sessionId,
            runId: sessionId,
            oneShotCliRun: true,
            settlement: "required",
            step: "CLI capture retirement",
            cleanup: joinCliResources,
            log: createSubsystemLogger("agent/exec"),
          }),
        );
      } catch (error) {
        cleanupError ??= error;
      }
    }
    if (temporaryStateDir && !cleanupError) {
      let removed = false;
      try {
        const current = await fs.lstat(temporaryStateDir, { bigint: true });
        if (
          !temporaryIdentity?.isDirectory() ||
          !current.isDirectory() ||
          current.ino === 0n ||
          (process.platform === "win32" && current.dev === 0n) ||
          temporaryIdentity.dev !== current.dev ||
          temporaryIdentity.ino !== current.ino ||
          temporaryIdentity.birthtimeNs !== current.birthtimeNs
        ) {
          throw new Error("Agent execution temporary directory was replaced; cleanup refused.");
        }
        captureWitness?.beforeRemoval();
        await fs.rm(temporaryStateDir, { recursive: true, force: true });
        removed = true;
        markExecCleanup("rm-done");
        await reportAgentExecState({ disposition: "removed" });
      } catch (error) {
        markExecCleanup(removed ? "removed-ack" : "rm", error, temporaryStateDir);
        cleanupError ??= error;
        const record = asOptionalObjectRecord(error);
        if (
          process.platform === "win32" &&
          !removed &&
          record?.code === "EBUSY" &&
          typeof record.path === "string" &&
          targetClass(temporaryStateDir, record.path) === "ordinary" &&
          /^[0-9a-f]{12}$/u.test(process.env.OPENCLAW_TEST_EXEC_CLEANUP_RECEIPT ?? "")
        ) {
          const file = record.path;
          // Start at the failing leaf while its worker is live. The supervisor's
          // retained-state acknowledgement below takes precedence over waiting for the probe.
          captureResult = (
            captureWitness?.inspect(file, cleanupDeadline, record.syscall) ??
            Promise.resolve(unverifiedCaptureHolder(file, record.syscall))
          ).catch(() => undefined);
        }
      }
    }
    const receivedSignal = signalBridge?.getReceivedSignal();
    if (cleanupError) {
      recordAgentCleanupFailure();
      // The standalone parent reports a cancelled invocation’s directory once, including
      // when its deadline prevents this worker from reaching the diagnostic below.
      const recovery =
        receivedSignal && temporaryStateDir
          ? reportAgentExecState({ disposition: "retained", directory: temporaryStateDir })
          : undefined;
      await recovery;
      const cleanupFailure = new Error(
        `Agent exec cleanup failed: ${formatErrorMessage(cleanupError)}` +
          (!recovery &&
          (sandboxCleanupError || receivedSignal || runtimeCleanup.outcome === "uncertain") &&
          temporaryStateDir
            ? ` Retained state: ${temporaryStateDir}`
            : ""),
      );
      if (!commandResult.envelope.ok || receivedSignal) {
        runtime.error(cleanupFailure.message);
      }
      if (commandResult.envelope.ok) {
        commandResult = resultForEnvelope({
          ...commandResult.envelope,
          ok: false,
          status: "error",
          error: { message: cleanupFailure.message, kind: "cleanup" },
        });
      }
    }

    const captureHolder = await captureResult;
    if (captureHolder) {
      markExecCaptureHolder(captureHolder);
    }
    captureWitness?.close();
    signalBridge?.dispose();
    markExecCleanup("cleanup-end");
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
  };
}
