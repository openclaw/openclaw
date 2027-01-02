import fs from "node:fs";
import path from "node:path";
import { formatErrorStackWithMessage } from "@openclaw/normalization-core/error-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { z } from "zod";
import { validateSystemRunExecutionContext } from "../../packages/gateway-protocol/src/system-run-execution-context.js";
import {
  McpSdkCompatibilityError,
  toLegacyMcpCallToolResult,
} from "../agents/mcp-sdk-compatibility.js";
import { trustedCwdSegmentCount } from "../infra/exec-approvals-allowlist.js";
import { DEFAULT_ASK, DEFAULT_SECURITY } from "../infra/exec-approvals-config.js";
import {
  analyzeArgvCommand,
  createExecApprovalPolicySnapshot,
  ensureExecApprovalsSnapshot,
  evaluateShellAllowlistWithAuthorization,
  getLegacyExecApprovalsAgentError,
  matchesWindowsPowerShellScriptRule,
  minSecurity,
  maxAsk,
  normalizeExecApprovals,
  readExecApprovalsSnapshotAsync,
  redactExecApprovals,
  resolveAllowAlwaysPatternCoverage,
  resolveExecApprovalsFromFile,
  updateExecApprovals,
  type ExecAsk,
  type ExecAllowlistEntry,
  type ExecCommandSegment,
  type ExecApprovalsFile,
  type ExecApprovalsSnapshot,
  type ExecSecurity,
} from "../infra/exec-approvals.js";
import {
  hasLauncherParent,
  preparedLauncherBinding,
  resolveExecutableRealPath,
} from "../infra/exec-command-resolution.js";
import { readExecHostApprovalFormats } from "../infra/exec-host.js";
import { extractShellWrapperCommand } from "../infra/exec-wrapper-resolution.js";
import { isExecutableFile } from "../infra/executable-path.js";
import { listHostDirectories } from "../infra/host-directory-listing.js";
import { sanitizeHostExecEnv } from "../infra/host-env-security.js";
import {
  NODE_AGENT_CLI_CLAUDE_RUN_COMMAND,
  NODE_DEVICE_APPS_COMMAND,
  NODE_FS_LIST_DIR_COMMAND,
  NODE_MCP_TOOLS_CALL_COMMAND,
  NODE_TERMINAL_UPLOAD_COMMAND,
  NODE_WORKER_DESKTOP_COMPUTER_COMMAND,
} from "../infra/node-commands.js";
import { buildNodeShellCommand } from "../infra/node-shell.js";
import {
  isReusableMacTarget,
  isStaticMacShellPayload,
  macCompanionProbeFailure,
} from "../infra/system-run-approval-context.js";
import { requiresFullPowerShellArgv } from "../infra/system-run-command.js";
import { hasLiteralShellWords } from "../infra/system-run-shell-file-operand.js";
import { stageTerminalUpload } from "../infra/terminal-file-upload.js";
import { logWarn } from "../logger.js";
import { NODE_DESKTOP_STREAM_COMMAND } from "../shared/node-desktop-stream.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { createNodeInvokeResponder, type NodeHostClient } from "./client.js";
import { invokeNodeWorkerComputerCommand, type NodeWorkerComputer } from "./computer-command.js";
import { invokeNodeDesktopStream } from "./desktop-stream-command.js";
import {
  handleClaudeCliNodeInvoke,
  type NodeHostInvokeRuntime,
} from "./invoke-agent-cli-claude-handler.js";
import { invokeDeviceApps } from "./invoke-device-apps.js";
import { boundMcpToolResultPayload } from "./invoke-mcp-result.js";
import { decodeNodeInvokeParams as decodeParams } from "./invoke-payload.js";
import { withNodeHostPluginInvocation } from "./invoke-plugin-context.js";
import { runCommand } from "./invoke-run-command.js";
import { selectSystemRunShell } from "./invoke-system-run-allowlist.js";
import { buildSystemRunApprovalPlan } from "./invoke-system-run-plan.js";
import {
  handleSystemRunInvoke,
  mergeLauncherPatterns,
  prepareLauncherAccess,
  resolveEffectiveSystemRunExecPolicy,
} from "./invoke-system-run.js";
import type { NodeInvokeRequestPayload, SystemRunParams } from "./invoke-types.js";
import { NodeHostMcpError, type NodeHostMcpManager } from "./mcp.js";
import { buildNodeEventParams } from "./node-event-params.js";
import type { NodeWorkerBundleInstallerControl } from "./node-worker-bundle-installer.js";
import type { NodeWorkerMcpSession } from "./node-worker-mcp.js";
import { invokeNodeWorkerSupervisorCommand } from "./node-worker-supervisor-commands.js";
import type { NodeWorkerSupervisorControl } from "./node-worker-supervisor-contract.js";
import type { NodeWorkerWorkspaceRuntime } from "./node-worker-workspace.js";
import { invokeRegisteredNodeHostCommand as invokePlugin } from "./plugin-node-host.js";
import { preferMacAppExecHost } from "./runtime-manifest.js";
import type { SkillBinsProvider } from "./runtime-skill-bins.js";
import { resolveNodeHostedSkillDirectory } from "./skills.js";

const MCP_ERROR_MESSAGE_MAX_CHARS = 1_024;

const DEFAULT_NODE_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

type NodeHostPrivateInvokeRuntime = NodeHostInvokeRuntime & {
  canReportAbortedFailure?: (error: unknown) => boolean;
  flushPluginCommandIo?: () => Promise<void>;
  workerBundleInstaller?: NodeWorkerBundleInstallerControl;
  workerSupervisor?: NodeWorkerSupervisorControl;
  localMcp?: NodeWorkerMcpSession;
  workerWorkspace?: NodeWorkerWorkspaceRuntime;
  workerComputer?: NodeWorkerComputer;
};

type McpToolsCallParams = ReturnType<typeof decodeMcpToolsCallParams>;

type SystemExecApprovalsSetParams = {
  file: ExecApprovalsFile;
  baseHash?: string | null;
};

type SystemRunPrepareParams = Parameters<typeof buildSystemRunApprovalPlan>[0] & {
  security?: ExecSecurity;
  ask?: ExecAsk;
  env?: Record<string, string> | null;
  executionContext?: unknown;
  strictInlineEval?: unknown;
};

function resolveNodeSkillCwdParam<T extends { cwd?: unknown }>(params: T, nodeId: string): T {
  if (typeof params.cwd !== "string") {
    return params;
  }
  const resolved = resolveNodeHostedSkillDirectory(params.cwd, nodeId);
  return resolved ? { ...params, cwd: resolved } : params;
}

async function buildSystemRunAllowAlwaysCoverage(params: {
  boundArgv?: string[];
  argv: string[];
  allowlist: ExecAllowlistEntry[];
  rawCommand?: string | null;
  cwd: string | null | undefined;
  env: Record<string, string> | undefined;
  strictInlineEval?: boolean;
}) {
  const cwd = params.cwd ?? undefined;
  const shellWrapper = requiresFullPowerShellArgv(params.argv)
    ? undefined
    : extractShellWrapperCommand(params.argv, params.rawCommand);
  let segments: ExecCommandSegment[];
  let complete = true;
  if (shellWrapper?.isWrapper) {
    if (!shellWrapper.command) {
      return { complete: false, patterns: [] };
    }
    const windows = process.platform === "win32";
    const shellArgv = selectSystemRunShell(params.argv)?.shell ?? params.argv;
    const analysis = await evaluateShellAllowlistWithAuthorization({
      command: shellWrapper.command,
      shellArgv,
      transportArgv: params.argv,
      allowlist: windows ? params.allowlist : [],
      safeBins: new Set(),
      cwd,
      env: params.env,
      platform: process.platform,
    });
    if (!analysis.analysisOk) {
      return { complete: false, patterns: [] };
    }
    if (windows && !analysis.segments[0]?.resolution?.dispatch) {
      const transport = buildNodeShellCommand(shellWrapper.command, process.platform);
      const rule = analysis.segmentAllowlistEntries[0];
      const { windowsScriptBinding } = analysis;
      if (
        transport.length === params.argv.length &&
        transport.every((arg, index) => arg === params.argv[index]) &&
        analysis.allowlistSatisfied &&
        rule?.source === "allow-always" &&
        windowsScriptBinding &&
        matchesWindowsPowerShellScriptRule(
          analysis.segments,
          cwd,
          rule,
          transport,
          windowsScriptBinding,
        )
      ) {
        return {
          complete: true,
          windowsScriptBinding,
          patterns: [{ pattern: rule.pattern, argPattern: rule.argPattern }],
        };
      }
      return { complete: false, patterns: [] };
    }
    const candidates = analysis.authorizationPlan?.ok
      ? analysis.authorizationPlan.groups.flatMap((group) => group.candidates)
      : undefined;
    if (!windows && candidates) {
      if (trustedCwdSegmentCount(analysis.segments, shellArgv[0]) < analysis.segments.length) {
        return { complete: false, patterns: [] };
      }
      if (preferMacAppExecHost) {
        const [candidate] = candidates;
        const execution = candidate?.sourceSegment.resolution?.execution;
        complete =
          params.argv.length === 3 &&
          path.basename(params.argv[0] ?? "") === "sh" &&
          params.argv[1] === "-c" &&
          isStaticMacShellPayload(params.boundArgv?.[2] ?? shellWrapper.command) &&
          candidates.length === 1 &&
          candidate?.transport.kind === "direct" &&
          isReusableMacTarget(
            execution?.rawExecutable,
            execution?.resolvedPath,
            execution?.resolvedRealPath,
          ) &&
          !candidate.sourceSegment.resolution?.wrapperChain?.length &&
          hasLiteralShellWords(candidate.sourceSegment);
      }
    }
    segments = analysis.segments.filter(
      (_, index) => !candidates || candidates[index]?.allowAlways,
    );
    complete &&= segments.length === analysis.segments.length;
  } else {
    const analysis = await analyzeArgvCommand({ argv: params.argv, cwd, env: params.env });
    if (!analysis.ok) {
      return { complete: false, patterns: [] };
    }
    segments = analysis.segments;
  }
  const coverage = await resolveAllowAlwaysPatternCoverage({
    directNodeAllowlist: shellWrapper?.isWrapper ? undefined : params.allowlist,
    segments,
    transportArgv: params.argv,
    cwd,
    env: params.env,
    platform: process.platform,
    strictInlineEval: params.strictInlineEval,
  });
  const launchers = [
    ...(segments[0]?.resolution?.transport ?? []),
    ...segments.flatMap(({ resolution }) => resolution?.dispatch ?? []),
  ];
  const dispatch = [];
  if (cwd && process.platform !== "win32") {
    for (const [index, launcher] of launchers.entries()) {
      const { resolvedPath: invocation, resolvedRealPath: target, rawExecutable } = launcher;
      if (!invocation || !target) {
        break;
      }
      let rawTarget: string | undefined;
      if (hasLauncherParent(rawExecutable)) {
        const raw = rawExecutable.startsWith("/") ? rawExecutable : `${cwd}/${rawExecutable}`;
        rawTarget = await resolveExecutableRealPath(raw);
        if (rawTarget !== target) {
          throw new Error("Cannot verify the launcher path. Use its absolute path without '..'.");
        }
      }
      dispatch.push({
        invocation,
        target,
        binding: preparedLauncherBinding(params.argv, cwd, index, launcher, rawTarget),
      });
    }
  }
  return {
    ...coverage,
    complete: coverage.complete && complete,
    ...(dispatch.length && dispatch.length === launchers.length ? { dispatch } : {}),
  };
}

export type { NodeInvokeRequestPayload } from "./invoke-types.js";

function resolveExecSecurity(value?: string): ExecSecurity {
  return value === "deny" || value === "allowlist" || value === "full" ? value : DEFAULT_SECURITY;
}

function resolveExecAsk(value?: string): ExecAsk {
  return value === "off" || value === "on-miss" || value === "always" ? value : DEFAULT_ASK;
}

function requireExecApprovalsBaseHash(
  params: SystemExecApprovalsSetParams,
  snapshot: ExecApprovalsSnapshot,
) {
  const baseHash = typeof params.baseHash === "string" ? params.baseHash.trim() : "";
  if (!snapshot.exists) {
    if (baseHash && baseHash !== snapshot.hash) {
      throw new Error("INVALID_REQUEST: exec approvals changed; reload and retry");
    }
    return;
  }
  if (!snapshot.hash) {
    throw new Error("INVALID_REQUEST: exec approvals base hash unavailable; reload and retry");
  }
  if (!baseHash) {
    throw new Error("INVALID_REQUEST: exec approvals base hash required; reload and retry");
  }
  if (baseHash !== snapshot.hash) {
    throw new Error("INVALID_REQUEST: exec approvals changed; reload and retry");
  }
}

async function handleSystemWhich(rawBins: unknown[], env?: Record<string, string>) {
  const extensions =
    process.platform === "win32"
      ? (
          env?.PATHEXT ??
          env?.PathExt ??
          env?.Pathext ??
          process.env.PATHEXT ??
          process.env.PathExt ??
          ".EXE;.CMD;.BAT;.COM"
        )
          .split(";")
          .map((ext) => normalizeLowercaseStringOrEmpty(ext))
      : [""];
  const envPath =
    env?.PATH ?? env?.Path ?? process.env.PATH ?? process.env.Path ?? DEFAULT_NODE_PATH;
  const directories = envPath.split(path.delimiter).filter(Boolean);
  const found: Record<string, string> = {};
  bins: for (const bin of normalizeStringEntries(rawBins)) {
    if (bin.includes("/") || bin.includes("\\")) {
      continue;
    }
    for (const dir of directories) {
      for (const ext of extensions) {
        const candidate = path.join(dir, bin + ext);
        if (process.platform === "win32" ? fs.existsSync(candidate) : isExecutableFile(candidate)) {
          found[bin] = candidate;
          continue bins;
        }
      }
    }
  }
  return { bins: found };
}

function classifyExecApprovalsStorageError(err: unknown): "TIMEOUT" | "UNAVAILABLE" {
  const errorCode = err && typeof err === "object" && "code" in err ? err.code : null;
  return errorCode === "file_lock_timeout" ? "TIMEOUT" : "UNAVAILABLE";
}

function createNodeHostInvocationClient(
  client: NodeHostClient,
  signal: AbortSignal | undefined,
): NodeHostClient {
  if (!signal) {
    return client;
  }
  return {
    get serverCapabilities() {
      return client.serverCapabilities;
    },
    async request<T = Record<string, unknown>>(
      method: string,
      params?: unknown,
      opts?: Parameters<NodeHostClient["request"]>[2],
    ): Promise<T> {
      if (
        signal.aborted &&
        (method === "node.invoke.result" ||
          method === "node.invoke.progress" ||
          method === "node.event")
      ) {
        return {} as T;
      }
      return opts === undefined
        ? await client.request<T>(method, params)
        : await client.request<T>(method, params, opts);
    },
  };
}

export async function handleInvoke(
  frame: NodeInvokeRequestPayload,
  client: NodeHostClient,
  skillBins: SkillBinsProvider,
  mcpManager?: NodeHostMcpManager,
  runtime: NodeHostPrivateInvokeRuntime = {},
) {
  const invocationClient = createNodeHostInvocationClient(client, runtime.signal);
  try {
    const command = frame.command ?? "";
    const deadline =
      frame.timeoutMs && frame.timeoutMs > 0
        ? { at: performance.now() + frame.timeoutMs, timeoutMs: frame.timeoutMs }
        : undefined;
    const response = createNodeInvokeResponder(invocationClient, frame);
    if (
      (command === NODE_WORKER_DESKTOP_COMPUTER_COMMAND && !runtime.workerComputer) ||
      (runtime.workerComputer && (command === "screen.snapshot" || command === "computer.act"))
    ) {
      await response.error("UNAVAILABLE", "computer command is unavailable on this node transport");
      return;
    }
    const workerSupervisorResult = await invokeNodeWorkerSupervisorCommand({
      command,
      paramsJSON: frame.paramsJSON,
      bundleInstaller: runtime.workerBundleInstaller,
      supervisor: runtime.workerSupervisor,
      localMcp: runtime.localMcp,
      workspace: runtime.workerWorkspace,
      gatewayUrl: runtime.gatewayUrl,
      gatewayTlsFingerprint: runtime.gatewayTlsFingerprint,
      gatewayCloudflareAccess: runtime.gatewayCloudflareAccess,
      io: runtime.pluginCommandIo,
      signal: runtime.signal,
    });
    const result = workerSupervisorResult.handled
      ? workerSupervisorResult
      : command === NODE_DEVICE_APPS_COMMAND
        ? await invokeDeviceApps({
            paramsJSON: frame.paramsJSON,
            sharingEnabled: runtime.installedAppsSharingEnabled === true,
          })
        : undefined;
    if (result) {
      if (result.ok) {
        if (!runtime.signal?.aborted) {
          await runtime.flushPluginCommandIo?.();
        }
        await response.json(result.payload);
      } else {
        await response.error(result.code, result.message);
      }
      return;
    }
    if (command === NODE_DESKTOP_STREAM_COMMAND) {
      try {
        await invokeNodeDesktopStream({
          paramsJSON: frame.paramsJSON,
          gatewayUrl: runtime.gatewayUrl,
          gatewayTlsFingerprint: runtime.gatewayTlsFingerprint,
          gatewayCloudflareAccess: runtime.gatewayCloudflareAccess,
          config: runtime.desktopHostConfig,
          signal: runtime.signal,
          emitStatus: runtime.emitProgress,
        });
        await response.json({ status: "closed" });
      } catch (error) {
        await response.error(
          "UNAVAILABLE",
          error instanceof Error ? error.message : "desktop stream unavailable",
        );
      }
      return;
    }
    if (command === "system.execApprovals.get") {
      let includeResolvedDefaults = false;
      try {
        if (frame.paramsJSON != null) {
          const params = decodeParams<unknown>(frame.paramsJSON);
          if (
            !isRecord(params) ||
            (params.includeResolvedDefaults !== undefined &&
              typeof params.includeResolvedDefaults !== "boolean")
          ) {
            throw new Error("INVALID_REQUEST: includeResolvedDefaults must be boolean");
          }
          includeResolvedDefaults = params.includeResolvedDefaults === true;
        }
      } catch (err) {
        await response.invalid(err);
        return;
      }
      try {
        const snapshot = await ensureExecApprovalsSnapshot(() => runtime.signal?.throwIfAborted());
        const payload = {
          ...redactExecApprovals(snapshot),
          ...(includeResolvedDefaults
            ? { resolvedDefaults: resolveExecApprovalsFromFile({ file: snapshot.file }).defaults }
            : {}),
        };
        await response.json(payload);
      } catch (err) {
        await response.error(classifyExecApprovalsStorageError(err), String(err));
      }
      return;
    }

    if (command === "system.execApprovals.set") {
      const assertCurrent = () => runtime.signal?.throwIfAborted();
      let params: SystemExecApprovalsSetParams;
      let normalized: ExecApprovalsFile;
      try {
        params = decodeParams<SystemExecApprovalsSetParams>(frame.paramsJSON);
        if (!params.file || typeof params.file !== "object") {
          throw new Error("INVALID_REQUEST: exec approvals file required");
        }
        const legacyAgentError = getLegacyExecApprovalsAgentError(params.file);
        if (legacyAgentError) {
          await response.invalid(legacyAgentError);
          return;
        }
        normalized = normalizeExecApprovals(params.file);
      } catch (err) {
        await response.invalid(err);
        return;
      }

      let snapshot: ExecApprovalsSnapshot;
      let context: ReturnType<typeof captureOpenClawStateWorkerContext>;
      try {
        context = captureOpenClawStateWorkerContext();
        snapshot = await readExecApprovalsSnapshotAsync(context);
        assertCurrent();
      } catch (err) {
        await response.error(classifyExecApprovalsStorageError(err), String(err));
        return;
      }

      try {
        requireExecApprovalsBaseHash(params, snapshot);
      } catch (err) {
        await response.invalid(err);
        return;
      }

      let nextSnapshot: ExecApprovalsSnapshot | null;
      try {
        nextSnapshot = await updateExecApprovals(
          {
            baseHash: snapshot.hash,
            assertCurrent,
            update: { kind: "replace", file: normalized, preserveSocket: true },
          },
          context,
        );
      } catch (err) {
        await response.error(classifyExecApprovalsStorageError(err), String(err));
        return;
      }

      if (!nextSnapshot) {
        await response.error(
          "INVALID_REQUEST",
          "INVALID_REQUEST: exec approvals changed; reload and retry",
        );
        return;
      }

      context.admission.assertCurrent();
      assertCurrent();
      await response.json(redactExecApprovals(nextSnapshot));
      return;
    }

    if (
      command === "system.which" ||
      command === NODE_FS_LIST_DIR_COMMAND ||
      command === NODE_TERMINAL_UPLOAD_COMMAND
    ) {
      try {
        const params = decodeParams<Record<string, unknown>>(frame.paramsJSON);
        if (command === "system.which") {
          if (!Array.isArray(params.bins)) {
            throw new Error("INVALID_REQUEST: bins required");
          }
          const env = sanitizeHostExecEnv({ blockPathOverrides: true });
          const payload = await handleSystemWhich(params.bins, env);
          await response.json(payload);
        } else if (command === NODE_FS_LIST_DIR_COMMAND) {
          if (params.path !== undefined && typeof params.path !== "string") {
            throw new Error("INVALID_REQUEST: path must be a string");
          }
          await response.json(await listHostDirectories(params.path));
        } else {
          if (typeof params.name !== "string" || typeof params.contentBase64 !== "string") {
            throw new Error("INVALID_REQUEST: terminal upload name and content are required");
          }
          await response.json(
            await stageTerminalUpload({ name: params.name, contentBase64: params.contentBase64 }),
          );
        }
      } catch (error) {
        await response.invalid(error);
      }
      return;
    }

    if (command === NODE_MCP_TOOLS_CALL_COMMAND) {
      const signal = runtime.signal;
      if (!mcpManager) {
        await response.error("MCP_SERVER_UNAVAILABLE", "node host MCP is unavailable");
        return;
      }
      let params: McpToolsCallParams;
      try {
        params = decodeMcpToolsCallParams(frame.paramsJSON);
      } catch (error) {
        await response.invalid(error);
        return;
      }
      try {
        const mcpResult = await mcpManager.callMcpTool({
          ...params,
          timeoutMs: frame.timeoutMs ?? undefined,
          ...(signal ? { signal } : {}),
        });
        await response.send({
          ok: true,
          payload: boundMcpToolResultPayload(toLegacyMcpCallToolResult(mcpResult)),
        });
      } catch (error) {
        if (error instanceof NodeHostMcpError || error instanceof McpSdkCompatibilityError) {
          await response.error(error.code, error.message);
          return;
        }
        await response.error(
          "MCP_TOOL_ERROR",
          truncateUtf16Safe(String(error), MCP_ERROR_MESSAGE_MAX_CHARS),
        );
      }
      return;
    }

    if (command === NODE_AGENT_CLI_CLAUDE_RUN_COMMAND) {
      await handleClaudeCliNodeInvoke({
        frame,
        client: invocationClient,
        response,
        skillBins,
        runtime,
      });
      return;
    }
    try {
      const { pluginCommandIo: io, pluginCommandContext: context } = runtime;
      const pluginResult = await withNodeHostPluginInvocation(
        { context, sessionKey: frame.sessionKey, signal: runtime.signal },
        async (invokeContext) =>
          command === NODE_WORKER_DESKTOP_COMPUTER_COMMAND
            ? await invokeNodeWorkerComputerCommand({
                paramsJSON: frame.paramsJSON,
                computer: runtime.workerComputer!,
                serverCapabilities: invocationClient.serverCapabilities,
                invoke: (innerCommand, paramsJSON) =>
                  invokePlugin(innerCommand, paramsJSON, undefined, invokeContext),
              })
            : await invokePlugin(command, frame.paramsJSON, io, invokeContext),
      );
      if (pluginResult !== null) {
        await runtime.flushPluginCommandIo?.();
        await response.send({ ok: true, payloadJSON: pluginResult });
        return;
      }
    } catch (err) {
      const failureResponse = runtime.canReportAbortedFailure?.(err)
        ? createNodeInvokeResponder(client, frame)
        : response;
      await failureResponse.invalid(err);
      return;
    }

    if (command === "system.run.prepare") {
      try {
        const input = decodeParams<SystemRunPrepareParams>(frame.paramsJSON);
        const params = resolveNodeSkillCwdParam(input, frame.nodeId);
        if (
          params.executionContext !== undefined &&
          (preferMacAppExecHost || !validateSystemRunExecutionContext(params.executionContext))
        ) {
          throw new Error("executionContext invalid or unsupported");
        }
        const { getRuntimeConfig } = await import("../config/config.js");
        const execPolicy = await resolveEffectiveSystemRunExecPolicy({
          cfg: getRuntimeConfig(),
          agentId: normalizeOptionalString(params.agentId),
          requireSocket: preferMacAppExecHost,
        });
        const security = minSecurity(execPolicy.security, resolveExecSecurity(params.security));
        const ask = maxAsk(execPolicy.ask, resolveExecAsk(params.ask));
        const strictInlineEval =
          params.strictInlineEval === true ||
          execPolicy.agentExec?.strictInlineEval === true ||
          execPolicy.globalExec?.strictInlineEval === true;
        const bindApproval =
          params.security === undefined ||
          params.ask === undefined ||
          security !== "full" ||
          ask !== "off" ||
          strictInlineEval;
        const prepared = await buildSystemRunApprovalPlan(
          { ...params, ask },
          bindApproval,
          security === "allowlist" && ask !== "always" ? execPolicy.approvals.allowlist : undefined,
        );
        if (!prepared.ok) {
          await response.error(
            "INVALID_REQUEST",
            prepared.reason === "unsupported-command-shape"
              ? `${prepared.message}\nNo approval request was created for this attempt; this is not a user denial. Retry a supported single executable with an absolute path through the normal approval flow. This node approval path cannot bind script/interpreter payloads nested in its shell wrapper.`
              : prepared.message,
          );
          return;
        }
        const plan = {
          ...prepared.plan,
          policySnapshot: createExecApprovalPolicySnapshot({
            file: execPolicy.approvals.file,
            agentId: prepared.plan.agentId ?? undefined,
          }),
        };
        const coverage =
          bindApproval &&
          !prepared.delegatedBuiltin &&
          !prepared.unguardedLogin &&
          (!preferMacAppExecHost ||
            plan.policySnapshot.security === "allowlist" ||
            prepared.receivers?.length)
            ? await buildSystemRunAllowAlwaysCoverage({
                boundArgv: prepared.boundArgv,
                argv: prepared.plan.argv,
                allowlist:
                  execPolicy.security === "allowlist" ? execPolicy.approvals.allowlist : [],
                rawCommand: typeof params.rawCommand === "string" ? params.rawCommand : null,
                cwd: prepared.plan.cwd,
                env: prepared.env,
                strictInlineEval: params.strictInlineEval === true,
              })
            : { complete: false, patterns: [] };
        const { shellPayload } = prepared;
        const launcher = prepared.delegatedBuiltin
          ? null
          : prepared.receivers?.length && shellPayload
            ? await prepareLauncherAccess(
                { argv: plan.argv, cwd: plan.cwd ?? undefined, env: prepared.env, shellPayload },
                prepared,
                { ...execPolicy, security },
                skillBins,
                preferMacAppExecHost,
              )
            : undefined;
        const formats =
          preferMacAppExecHost && bindApproval
            ? await readExecHostApprovalFormats(execPolicy.approvals, runtime.signal, deadline)
            : undefined;
        const probeFailure = macCompanionProbeFailure(formats);
        const missingFileSupport =
          preferMacAppExecHost && prepared.reviewedFileRequirement && !formats?.reviewedFiles;
        const fullAccessOnMiss =
          params.security === "full" &&
          (params.ask === "off" || params.ask === "on-miss") &&
          security === "full" &&
          ask === "on-miss" &&
          !strictInlineEval;
        if (missingFileSupport && !fullAccessOnMiss) {
          const update =
            "Update the macOS companion app so it can verify the reviewed files, then retry the command.";
          await response.error(
            "UNAVAILABLE",
            probeFailure?.hint ??
              (prepared.reviewedFileRequirement === "directory"
                ? `${update} If only relative inputs depend on the working directory, you can also use equivalent absolute paths.`
                : update),
          );
          return;
        }
        if (missingFileSupport) {
          delete plan.mutableFileOperand;
        }
        await response.json({
          plan,
          ...(typeof input.cwd === "string" && input.cwd !== plan.cwd
            ? { cwdResolution: { requested: input.cwd, resolved: plan.cwd } }
            : {}),
          ...(preferMacAppExecHost
            ? {
                execHost: "app",
                ...(probeFailure?.flags ?? {
                  appSupportsCwdArgvV2: formats?.cwdArgvV2 === true,
                  appSupportsCallerAllowlist: formats?.callerAllowlist === true,
                }),
              }
            : {}),
          execPolicy: {
            security: execPolicy.security,
            ask: execPolicy.ask,
            ...(launcher !== undefined ? { launcherSatisfied: launcher?.satisfied ?? false } : {}),
          },
          allowAlwaysCoverage:
            launcher === undefined
              ? coverage
              : {
                  ...coverage,
                  complete:
                    !preferMacAppExecHost && coverage.complete && launcher?.reusable === true,
                  patterns: mergeLauncherPatterns(coverage.patterns, launcher?.patterns),
                },
        });
      } catch (err) {
        logWarn(
          `node host system.run.prepare failed: ${err instanceof Error ? formatErrorStackWithMessage(err) : String(err)}`,
        );
        await response.invalid(err);
      }
      return;
    }

    if (command !== "system.run") {
      await response.error("UNAVAILABLE", "command not supported");
      return;
    }

    let params: SystemRunParams;
    try {
      params = resolveNodeSkillCwdParam(
        decodeParams<SystemRunParams>(frame.paramsJSON),
        frame.nodeId,
      );
    } catch (err) {
      await response.invalid(err);
      return;
    }

    if (!Array.isArray(params.command) || params.command.length === 0) {
      await response.error("INVALID_REQUEST", "command required");
      return;
    }

    await handleSystemRunInvoke({
      params,
      skillBins,
      deadline,
      signal: runtime.signal,
      runCommand,
      sendNodeEvent: async (event, payload) => {
        try {
          await invocationClient.request("node.event", buildNodeEventParams(event, payload));
        } catch {}
      },
      sendInvokeResult: response.send,
      preferMacAppExecHost,
    });
  } catch (err) {
    logWarn(
      `node host invoke failed (command=${frame.command ?? "unknown"}, id=${frame.id}): ${String(err)}`,
    );
    await createNodeInvokeResponder(invocationClient, frame).error(
      "UNAVAILABLE",
      "node invocation failed",
    );
  }
}

function decodeMcpToolsCallParams(raw?: string | null) {
  const value = decodeParams<unknown>(raw);
  if (!isRecord(value)) {
    throw new Error("INVALID_REQUEST: MCP tool params must be an object");
  }
  const server = typeof value.server === "string" ? value.server.trim() : "";
  const tool = typeof value.tool === "string" ? value.tool.trim() : "";
  if (!server || !tool) {
    throw new Error("INVALID_REQUEST: server and tool required");
  }
  if (value.arguments !== undefined && !isRecord(value.arguments)) {
    throw new Error("INVALID_REQUEST: arguments must be an object");
  }
  const elicitationId = z.uuid().optional().parse(value.elicitationId);
  return {
    server,
    tool,
    ...(elicitationId ? { elicitationId } : {}),
    ...(value.arguments ? { arguments: value.arguments } : {}),
  };
}
