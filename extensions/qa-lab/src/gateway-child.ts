import { spawn } from "node:child_process";
import { writeSync } from "node:fs";
import path from "node:path";
import { Duplex, Readable } from "node:stream";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { closeQaRuntimeStores } from "openclaw/plugin-sdk/qa-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { runQaGatewayCliCommand } from "./gateway-child-command.js";
import { QaGatewayChildLifecycle, type QaGatewayStopOptions } from "./gateway-child-lifecycle.js";
import {
  createQaGatewayChildLogAccess,
  formatQaGatewayProcessBoundaryStartupFailure,
  monitorQaGatewayChildFailure,
  throwQaGatewayChildFailure,
  type QaChildFailure,
} from "./gateway-child-process.js";
import {
  needsQaGatewayMigrationRestart,
  waitForGatewayListening,
  waitForGatewayReady,
  waitForQaGatewayRestartBoundary,
} from "./gateway-child-readiness.js";
import {
  prepareQaGatewayChild,
  type QaGatewayChildParams,
  type QaHealthyChildSnapshot,
  type QaGatewayChildStateMutationContext,
} from "./gateway-child-setup.js";
import { startQaGatewayRpcClient } from "./gateway-rpc-client.js";
import { readProcessTreeCpuMs, readProcessTreeRssBytes } from "./process-tree-cpu.js";

export type { QaGatewayChildCommand } from "./gateway-child-command.js";
export type { QaGatewayStopResult, QaGatewayStopOptions } from "./gateway-child-lifecycle.js";
export type {
  QaGatewayChildListeningContext,
  QaHealthyChildSnapshot,
} from "./gateway-child-setup.js";
export type { QaCliBackendAuthMode } from "./providers/env.js";
export type QaGatewayChild = Awaited<ReturnType<typeof startOwnedGatewayChild>>;

const QA_GATEWAY_CHILD_LOG_MAX_PENDING_BYTES = 4 * 1024 * 1024;

export function createQaGatewayChild() {
  const lifetime = new QaGatewayChildLifecycle();
  let started = false;
  return {
    start(params: QaGatewayChildParams) {
      if (started) {
        throw new Error("qa gateway child startup already requested");
      }
      started = true;
      lifetime.repoRoot = params.repoRoot;
      lifetime.onProcessSpawn = params.onProcessSpawn;
      return lifetime.run(() => startOwnedGatewayChild(params, lifetime));
    },
    stop: (opts?: QaGatewayStopOptions) => lifetime.stop(opts),
  };
}

async function startOwnedGatewayChild(
  params: QaGatewayChildParams,
  lifetime: QaGatewayChildLifecycle,
) {
  const setup = await prepareQaGatewayChild(params, lifetime);
  const {
    output,
    logs,
    stdoutLog,
    stderrLog,
    nodeExecPath,
    gatewayCwd,
    cliArgsPrefix,
    workspaceDir,
    stateDir,
    tempRoot,
    configPath,
    gatewayToken,
  } = setup;
  const acceptedUpdateRunIds: string[] = [];
  let active!: ReturnType<QaGatewayChildLifecycle["register"]>;
  let getChildFailure: (() => QaChildFailure | null) | undefined;
  const requireRpcClient = () => {
    if (!lifetime.rpcClient) {
      throw new Error("qa gateway rpc client is not ready");
    }
    return lifetime.rpcClient;
  };
  const throwActiveChildFailure = () => {
    lifetime.assertOpen();
    throwQaGatewayChildFailure(getChildFailure, logs);
  };
  const stopAttempt = async (startupError?: unknown) => {
    const result = await lifetime.stopProcess();
    const errors = [...result.errors];
    try {
      await lifetime.rpcClient?.stop();
    } catch (error) {
      errors.push(error);
    }
    lifetime.rpcClient = null;
    if (errors.length) {
      throw new AggregateError(
        startupError === undefined ? errors : [startupError, ...errors],
        "qa gateway attempt cleanup failed",
        { cause: startupError },
      );
    }
  };
  const launchReady = async (initial: boolean, attempt = 1) => {
    lifetime.assertOpen();
    const gatewayArgs = setup.buildGatewayArgs();
    const capture = params.providerMode === "mock-openai" ? params.storageHttp : undefined;
    const launchEnv = { ...launch.env };
    delete launchEnv.OPENCLAW_QA_ORIGINAL_POST;
    if (capture)
      launchEnv.OPENCLAW_QA_ORIGINAL_POST = JSON.stringify({
        invocation: capture.invocation,
        nonce: capture.nonce,
        port: capture.port,
        parentPid: process.pid,
      });
    const writer = params.storageWriter;
    let sinkFd: number | undefined;
    if (writer) {
      const entry = path.join(params.repoRoot, "dist", "index.js");
      if (
        !capture ||
        process.platform !== "linux" ||
        !initial ||
        attempt !== 1 ||
        lifetime.controller ||
        nodeExecPath !== process.execPath ||
        gatewayArgs[2] !== entry ||
        gatewayArgs[3] !== "gateway" ||
        gatewayArgs[4] !== "run" ||
        params.runtimePreloads?.length ||
        params.command?.argsSuffix?.length ||
        params.command?.processBoundary ||
        launchEnv.OPENCLAW_BUILD_PRIVATE_QA !== "1" ||
        launchEnv.OPENCLAW_NO_RESPAWN !== "1" ||
        capture.invocation !== writer.attempt ||
        capture.nonce !== writer.nonce
      )
        throw new Error("SR-01 requires direct mock Gateway plus original HTTP capture");
      sinkFd = await writer.prepareSink();
      lifetime.assertOpen();
      if (!Number.isSafeInteger(sinkFd) || sinkFd < 3) throw new Error("unqualified SR-01 sink");
      launchEnv.OPENCLAW_QA_STORAGE_OWNER = String(process.pid);
      launchEnv.TSX_DISABLE_CACHE = "1";
    }
    const healthy = params.healthyAnswer;
    if (healthy) {
      if (
        writer ||
        capture ||
        params.providerMode !== "mock-openai" ||
        !initial ||
        attempt !== 1 ||
        process.platform !== "linux" ||
        lifetime.controller ||
        nodeExecPath !== process.execPath ||
        gatewayArgs[2] !== path.join(params.repoRoot, "dist/index.js") ||
        gatewayArgs[3] !== "gateway" ||
        gatewayArgs[4] !== "run" ||
        params.runtimePreloads?.length ||
        params.command?.argsSuffix?.length ||
        params.command?.processBoundary ||
        launchEnv.OPENCLAW_BUILD_PRIVATE_QA !== "1" ||
        launchEnv.OPENCLAW_NO_RESPAWN !== "1"
      )
        throw new Error("unsupported healthy writer attachment");
      launchEnv.OPENCLAW_QA_HEALTHY_ANSWER = JSON.stringify({
        parent: process.pid,
        attempt: healthy.attempt,
        key: healthy.key,
        digest: healthy.digest,
      });
    }
    const prepared = lifetime.controller
      ? await lifetime.controller.prepare({ args: gatewayArgs, cwd: gatewayCwd, env: launchEnv })
      : null;
    lifetime.assertOpen();
    try {
      writeSync(2, '[qa-bootstrap] {"command":"gateway","event":"spawn"}\n');
    } catch {}
    const env = prepared?.env ?? launchEnv;
    const stdio: ["pipe", "pipe", "pipe", ...("pipe" | number)[]] = ["pipe", "pipe", "pipe"];
    if (capture && env.OPENCLAW_QA_ORIGINAL_POST === launchEnv.OPENCLAW_QA_ORIGINAL_POST)
      stdio.push("pipe");
    if (healthy) stdio.push("pipe");
    if (writer) {
      if (stdio.length !== 4 || sinkFd === undefined) throw new Error("missing SR-01 descriptors");
      stdio.push("pipe", sinkFd);
    }
    const child = spawn(nodeExecPath, gatewayArgs, {
      cwd: gatewayCwd,
      env,
      detached: process.platform !== "win32",
      stdio,
    });
    const owned = (active = lifetime.register(child, prepared));
    getChildFailure = monitorQaGatewayChildFailure(
      child,
      output,
      () => owned.ready && !lifetime.signal.aborted && owned.settlement === undefined,
    );
    active.checkFailure = () => throwQaGatewayChildFailure(getChildFailure, logs);
    if (healthy) {
      // Registration, error and close listeners share one synchronous stack, before any attach check.
      let nativeError: Error | null = null;
      let close: QaHealthyChildSnapshot["close"] = null;
      let attachment: QaHealthyChildSnapshot["attachment"] = "pending";
      const registeredPid = child.pid ?? null;
      child.on("error", (error) => {
        nativeError ??= error;
      });
      child.once("close", (code, signal) => {
        close = { code, signal };
      });
      const snapshot = (): QaHealthyChildSnapshot => ({
        pid: registeredPid,
        nativeError,
        attachment,
        close,
        stopResult: owned.stopResult
          ? { process: owned.stopResult.process, errors: owned.stopResult.errors.length }
          : null,
      });
      healthy.registered(snapshot);
      try {
        if (!child.pid) {
          attachment = "missing-pid";
          throw new Error("healthy writer child has no PID");
        }
        const pipe = child.stdio[3];
        if (!(pipe instanceof Duplex)) {
          attachment = "missing-pipe";
          throw new Error("healthy writer control pipe unavailable");
        }
        healthy.attach(child.pid, pipe);
        attachment = "attached";
      } catch (checkError) {
        if (attachment === "pending") attachment = "attach-threw";
        // The lifecycle already owns the exact child and bounded tree-stop + close wait.
        // Observe the native error even if it arrives after the immediate attachment failure.
        const stopped = await lifetime.stopProcess(owned);
        const actual = snapshot().nativeError;
        throw new AggregateError(
          [...(actual ? [actual] : []), checkError, ...stopped.errors],
          "healthy writer startup incomplete",
          { cause: actual ?? checkError },
        );
      }
    }
    if (writer) {
      const channel = child.stdio[4];
      if (!child.pid || !(channel instanceof Duplex))
        throw new Error("SR-01 private control unavailable");
      try {
        writer.attach(child.pid, launch.gatewayPort, channel, lifetime.signal, () =>
          lifetime.stopProcess(owned),
        );
      } catch {
        channel.destroy();
        writer.lost();
        throw new Error("SR-01 attach failed");
      }
      child.once("exit", writer.lost);
      child.once("error", writer.lost);
    }
    if (capture) {
      const pipe = child.stdio[3];
      try {
        if (child.pid && pipe instanceof Readable) capture.attach(child.pid, pipe);
        else capture.lost();
      } catch {
        if (pipe instanceof Readable) pipe.resume();
        try {
          capture.lost();
        } catch {
          /* optional evidence is unavailable */
        }
      }
    }
    for (const [stream, label, log] of [
      [child.stdout, "stdout", stdoutLog],
      [child.stderr, "stderr", stderrLog],
    ] as const) {
      if (!stream) throw new Error("Missing QA gateway output pipe");
      stream.on("data", (buffer: Buffer) => {
        output.push(label, buffer);
        if (log.writableLength + buffer.byteLength > QA_GATEWAY_CHILD_LOG_MAX_PENDING_BYTES) {
          stream.destroy(
            new Error(
              `${label} log backlog exceeded ${QA_GATEWAY_CHILD_LOG_MAX_PENDING_BYTES} bytes`,
            ),
          );
          return;
        }
        log.write(buffer);
      });
    }
    try {
      if (prepared && lifetime.controller) {
        active.identity = await lifetime.controller.accept({ child, prepared });
        lifetime.assertOpen();
        await lifetime.controller.signal(active.identity, "SIGCONT");
      }
    } catch (error) {
      throw new Error(formatQaGatewayProcessBoundaryStartupFailure(error, logs()), {
        cause: error,
      });
    }
    lifetime.assertOpen();
    const health = { baseUrl: launch.baseUrl, logs, child, getChildFailure, timeoutMs: 120_000 };
    if (initial) {
      await waitForGatewayListening(health);
      lifetime.assertOpen();
      await params.onListening?.({
        attempt,
        baseUrl: launch.baseUrl,
        wsUrl: launch.wsUrl,
        token: gatewayToken,
        configPath,
        runtimeEnv: launch.env,
        logs,
      });
    }
    if (!initial || !params.allowUnhealthyStartup) {
      await waitForGatewayReady(health);
    }
    lifetime.assertOpen();
    lifetime.rpcClient = await startQaGatewayRpcClient({
      wsUrl: launch.wsUrl,
      token: gatewayToken,
      password: params.rpcPassword,
      logs,
      onEvent: params.onGatewayEvent,
    });
    await lifetime.rpcClient.request("config.get", {}, { timeoutMs: 30_000 });
    throwActiveChildFailure();
    if (active.identity && lifetime.controller) {
      await lifetime.controller.markReady(active.identity);
    }
    lifetime.assertOpen();
    active.ready = true;
  };
  const launch = await setup.prepareAttempt();
  const attemptLogMark = output.mark();
  try {
    await launchReady(true);
  } catch (error) {
    const attemptLogs = output.readRedactedSince(attemptLogMark);
    if (
      params.storageWriter ||
      params.healthyAnswer ||
      !needsQaGatewayMigrationRestart(attemptLogs.trim() ? attemptLogs : formatErrorMessage(error))
    ) {
      throw error;
    }
    await stopAttempt(error);
    const retryBuffer = Buffer.from(
      `[qa-lab] gateway child startup attempt 1/2 completed plugin migration convergence; restarting once with the same state, config, and port ${launch.gatewayPort}\n`,
    );
    output.push("internal", retryBuffer);
    stdoutLog.write(retryBuffer);
    await launchReady(true, 2);
  }
  const { cfg, baseUrl, wsUrl, env: runningEnv } = launch;
  const signalActiveProcess = async (signal: NodeJS.Signals) => {
    if (active.identity && lifetime.controller) {
      if (signal !== "SIGUSR2" && signal !== "SIGQUIT") {
        throw new Error(`unsupported verified gateway signal: ${signal}`);
      }
      await lifetime.controller.signal(active.identity, signal);
      return;
    }
    if (!active.child.pid) {
      throw new Error("qa gateway child has no pid");
    }
    process.kill(active.child.pid, signal);
  };

  return {
    cfg,
    baseUrl,
    wsUrl,
    get acceptedUpdateRunIds(): readonly string[] {
      return acceptedUpdateRunIds.slice();
    },
    get evidenceIdentity() {
      return lifetime.rpcClient?.evidenceIdentity ?? null;
    },
    get pid() {
      return active.identity?.pid ?? active.child.pid ?? null;
    },
    getProcessCpuMs: () => readProcessTreeCpuMs(active.identity?.pid ?? active.child.pid ?? null),
    getProcessRssBytes: () => {
      const rootPid = active.identity?.pid ?? active.child.pid ?? null;
      return readProcessTreeRssBytes(rootPid, (reason) => {
        try {
          writeSync(2, `[qa-rss] at=${new Date().toISOString()} rootPid=${rootPid} ${reason}\n`);
        } catch {}
      });
    },
    token: gatewayToken,
    workspaceDir,
    tempRoot,
    configPath,
    runtimeEnv: runningEnv,
    readUpdateTrial: lifetime.controller
      ? (options?: { deadlineMs?: number }) =>
          requireRpcClient().request("qa-lab.update.trial", {}, options)
      : undefined,
    cliCommand: params.command
      ? { executablePath: nodeExecPath, argsPrefix: [...cliArgsPrefix], cwd: gatewayCwd }
      : undefined,
    logs,
    ...createQaGatewayChildLogAccess(output),
    runCli(args: readonly string[]) {
      throwActiveChildFailure();
      return runQaGatewayCliCommand({
        lifetime,
        executablePath: nodeExecPath,
        argsPrefix: cliArgsPrefix,
        args,
        cwd: gatewayCwd,
        env: runningEnv,
      });
    },
    async signalProcess(signal: NodeJS.Signals) {
      if (params.storageWriter || params.healthyAnswer) throw new Error("no SR-01 restart");
      throwActiveChildFailure();
      await signalActiveProcess(signal);
    },
    async restart(signal: NodeJS.Signals = "SIGUSR2") {
      if (params.storageWriter || params.healthyAnswer) throw new Error("no SR-01 restart");
      throwActiveChildFailure();
      const restartLogMark = output.mark();
      await signalActiveProcess(signal);
      if (signal === "SIGUSR2") {
        await waitForQaGatewayRestartBoundary({
          readLogsSince: (mark) => output.readSince(mark),
          mark: restartLogMark,
        });
        await waitForGatewayReady({
          baseUrl,
          logs,
          child: active.child,
          getChildFailure,
          timeoutMs: 120_000,
        });
      }
    },
    restartAfterStateMutation(
      mutateState: (context: QaGatewayChildStateMutationContext) => Promise<void>,
    ) {
      return lifetime.run(async () => {
        if (params.storageWriter || params.healthyAnswer)
          throw new Error("no SR-01 process replacement");
        await stopAttempt();
        await mutateState({ configPath, runtimeEnv: runningEnv, stateDir, tempRoot });
        await closeQaRuntimeStores(tempRoot);
        const replacementLogMark = output.mark();
        try {
          await launchReady(false);
        } catch (error) {
          if (
            !needsQaGatewayMigrationRestart(
              [output.readRedactedSince(replacementLogMark), formatErrorMessage(error)].join("\n"),
            )
          ) {
            throw error;
          }
          await stopAttempt(error);
          const retryBuffer = Buffer.from(
            "[qa-lab] replacement gateway completed plugin migration convergence; restarting once with the same state, config, and port\n",
          );
          output.push("internal", retryBuffer);
          stdoutLog.write(retryBuffer);
          await launchReady(false);
        }
      });
    },
    async call(
      method: string,
      rpcParams?: unknown,
      opts?: { deadlineMs?: number; expectFinal?: boolean; timeoutMs?: number },
    ) {
      throwActiveChildFailure();
      try {
        const client = requireRpcClient();
        // Only the opt-in exact selector. S is in the request, NOT in SessionsResolveCandidate.
        const resolving =
          params.storageWriter &&
          method === "sessions.resolve" &&
          isRecord(rpcParams) &&
          Object.keys(rpcParams).length === 2 &&
          Object.hasOwn(rpcParams, "agentId") &&
          Object.hasOwn(rpcParams, "sessionId") &&
          rpcParams.agentId === "qa" &&
          typeof rpcParams.sessionId === "string"
            ? Object.freeze({ agentId: "qa" as const, sessionId: rpcParams.sessionId })
            : undefined;
        const original = active;
        const boot = resolving ? client.evidenceIdentity?.bootSequence : undefined;
        const response = await client.request(method, resolving ?? rpcParams, opts);
        if (resolving && params.storageWriter) {
          if (
            original !== active ||
            !original.child.pid ||
            lifetime.rpcClient !== client ||
            boot === undefined ||
            client.evidenceIdentity?.bootSequence !== boot
          )
            params.storageWriter.lost();
          else
            try {
              params.storageWriter.resolved(original.child.pid, resolving, response);
            } catch {
              params.storageWriter.lost();
            }
        }
        if (
          method === "sessions.create" &&
          params.storageWriter &&
          active.child.pid &&
          (rpcParams === undefined ||
            (isRecord(rpcParams) &&
              Object.keys(rpcParams).every((k) =>
                ["key", "agentId", "label", "title", "titleSource"].includes(k),
              )))
        ) {
          try {
            params.storageWriter.created(active.child.pid, response);
          } catch {
            params.storageWriter.lost();
          }
        }
        if (method === "update.run" && isRecord(response) && response.ok === true) {
          if (typeof response.runId !== "string" || !response.runId) {
            throw new Error("Gateway accepted an update without a run ID");
          }
          acceptedUpdateRunIds.push(response.runId);
        }
        return response;
      } catch (error) {
        throwActiveChildFailure();
        throw error;
      }
    },
    async stop(opts?: QaGatewayStopOptions) {
      const result = await lifetime.stop(opts);
      if (result.errors.length) {
        throw new AggregateError(
          result.errors,
          `qa gateway child cleanup failed: ${result.errors.map(formatErrorMessage).join("; ")}`,
        );
      }
    },
  };
}
