import crypto from "node:crypto";
import path from "node:path";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import {
  SYSTEM_RUN_EXECUTION_CONTEXT_CAPABILITY,
  type SystemRunExecutionContext,
} from "../../packages/gateway-protocol/src/system-run-execution-context.js";
import { isGatewayCredentialsRequiredError } from "../gateway/call.js";
import { isGatewayRpcUnavailableError } from "../gateway/transport-error.js";
import {
  describeInterpreterInlineEval,
  type InterpreterInlineEvalHit,
} from "../infra/command-analysis/inline-eval.js";
import {
  detectInlineEvalInSegments,
  segmentsForInspection,
} from "../infra/command-analysis/risks.js";
import { isSystemRunShellBuiltin } from "../infra/command-carriers.js";
import { formatErrorMessage } from "../infra/errors.js";
import { hasExactCommandDurableExecApproval } from "../infra/exec-approvals-allow-always.js";
import {
  type ExecApprovalsFile,
  type ExecAllowlistEntry,
  type ExecAsk,
  type ExecCommandSegment,
  type AllowAlwaysPersistenceDecision,
  type ExecSecurity,
  type SystemRunApprovalPlan,
  buildCwdBoundHashedArgPattern,
  countObsoleteGeneratedExecApprovalRules,
  evaluateShellAllowlistWithAuthorization,
  execApprovalRenewalHint,
  requiresExecApprovalRenewal,
  hasDurableExecApproval,
  hasNodeCommandAllowAlwaysMarker,
  matchesWindowsDispatchScript,
  matchesWindowsPowerShellScriptRule,
  minSecurity,
  resolveExecApprovalsFromFile,
  resolveAllowAlwaysPersistenceDecision,
  resolveAllowAlwaysPatternCoverage,
} from "../infra/exec-approvals.js";
import {
  hasLauncherParent,
  installedNodeLauncherName,
  matchesCwdBoundArgPattern,
  preparedLauncherBinding,
  sandboxProfileOperand,
  type ShellLauncher,
} from "../infra/exec-command-resolution.js";
import { isWindowsShellWrapperAllowlistBlocked } from "../infra/exec-policy.js";
import {
  hasPosixShellStartupBeforeInlineCommand,
  isBlockedShellWrapperCommand,
  resolveShellWrapperTransportArgv,
} from "../infra/exec-wrapper-resolution.js";
import { NODE_SYSTEM_RUN_ALLOWLIST_CAPABILITY } from "../infra/node-commands.js";
import { buildNodeShellCommand, isWindowsNodePlatform } from "../infra/node-shell.js";
import { buildExecRoutingEnv } from "../infra/openclaw-exec-env.js";
import {
  isReusableMacTarget,
  isStaticMacShellPayload,
  parsePreparedSystemRunPayload,
  type NodeAllowAlwaysCoverage,
  type PreparedRunExecPolicy,
} from "../infra/system-run-approval-context.js";
import {
  extractShellCommandFromArgv,
  resolveSystemRunCommandRequest,
} from "../infra/system-run-command.js";
import { hasLiteralShellWords } from "../infra/system-run-shell-file-operand.js";
import { resolveEligibleNodeFromList } from "../shared/node-resolve.js";
import { matchesDeniedSshNode } from "../shared/ssh-nodes.js";
import { resolveNodeAutoApprovalEligibility } from "./bash-tools.exec-host-node-approval-eligibility.js";
import {
  formatNodeInvokeFailureToolResult,
  invokeNodeSystemRun,
} from "./bash-tools.exec-host-node-failure.js";
import { resolveCurrentSshMachine } from "./bash-tools.exec-host-node-policy.js";
import type { ExecuteNodeHostCommandParams } from "./bash-tools.exec-host-node.types.js";
import { execDeniedError } from "./bash-tools.exec-host-shared.js";
import { appendExecTimeoutRetryGuidance, renderExecUpdateText } from "./bash-tools.exec-output.js";
import type { ExecToolDetails } from "./bash-tools.exec-result.types.js";
import { resolveNodeExecTimeouts, resolveNodePrepareTimeoutMs } from "./exec-tool-timeout.js";
import type { AgentToolResult } from "./runtime/index.js";
import type { ExecMachine } from "./ssh-machine-credentials.js";
import { callGatewayTool } from "./tools/gateway.js";
import { listNodes, resolveNodeIdFromList } from "./tools/nodes-utils.js";

type NodeExecutionTarget = {
  machine?: ExecMachine;
  nodeId: string;
  platform?: string | null;
  argv: string[];
  env: Record<string, string> | undefined;
  executionContext?: SystemRunExecutionContext;
  supportsSystemRunPrepare: boolean;
  supportsNodeAllowlist?: boolean;
};

type PreparedNodeRun = {
  plan: SystemRunApprovalPlan;
  legacyRelativeCwd?: boolean;
  argv: string[];
  rawCommand: string;
  cwd: string | undefined;
  agentId: string | undefined;
  sessionKey: string | undefined;
  execPolicy?: PreparedRunExecPolicy;
  allowAlwaysCoverage?: NodeAllowAlwaysCoverage;
  execHost?: "app";
  unverifiedCompanion?: boolean;
  appSupportsCallerAllowlist?: boolean;
  companionRetryHint?: string;
  companionProbeMs?: number;
};

type NodeApprovalAnalysis = {
  analysisOk: boolean;
  unverifiedLegacyLauncher?: "env" | "nice";
  unverifiedLauncherParent?: boolean;
  allowlistSatisfied: boolean;
  remoteAllowlistSatisfied: boolean;
  durableApprovalSatisfied: boolean;
  nodeApprovalPolicyKnown: boolean;
  renewalHint?: string;
  nodeSecurity?: ExecSecurity;
  nodeAsk?: ExecAsk;
  inlineEvalHit: InterpreterInlineEvalHit | null;
  autoReviewBlockedByShellStartup: boolean;
  unboundExecutableLookup: boolean;
  autoReviewEligibility: ReturnType<typeof resolveNodeAutoApprovalEligibility>;
  autoReviewArgv?: string[];
  allowAlwaysPersistence: AllowAlwaysPersistenceDecision;
};

type NodePolicyCommandEval = {
  command: string;
  cwd: string | undefined;
  allowlistEval: Awaited<ReturnType<typeof evaluateShellAllowlistWithAuthorization>>;
};

function coversWindowsDispatch(segment: ExecCommandSegment | undefined, prepared: PreparedNodeRun) {
  const resolution = segment?.resolution;
  const { cwd, allowAlwaysCoverage: coverage } = prepared;
  if (
    !cwd ||
    cwd !== prepared.plan.cwd ||
    !path.win32.isAbsolute(cwd) ||
    !segment ||
    !resolution?.dispatch ||
    resolution.policyBlocked ||
    !resolution.effectiveArgv ||
    !coverage?.complete ||
    coverage.patterns.length !== resolution.dispatch.length + 1
  ) {
    return false;
  }
  const chain = [
    ...resolution.dispatch,
    { ...resolution.execution, argv: resolution.effectiveArgv },
  ];
  return chain.every((entry, index) => {
    const { rawExecutable, argv } = entry;
    const rule = coverage.patterns[index];
    if (!rule || !path.win32.isAbsolute(rule.pattern)) {
      return false;
    }
    if (
      index === chain.length - 1 &&
      matchesWindowsDispatchScript(segment, prepared.argv, cwd, coverage.patterns)
    ) {
      const operand = prepared.plan.mutableFileOperand;
      return operand?.argvIndex === 4 && operand.path === rule.pattern;
    }
    const bare = path.win32.basename(rawExecutable) === rawExecutable;
    const invocation = bare ? rawExecutable : path.win32.resolve(cwd, rawExecutable);
    const requested = invocation.toLowerCase();
    const selected = (
      bare ? path.win32.basename(rule.pattern) : rule.pattern.replaceAll("/", "\\")
    ).toLowerCase();
    if (rule.argPattern === buildCwdBoundHashedArgPattern(argv, cwd, "win32")) {
      return selected === requested || selected === requested + ".exe";
    }
    return (
      !bare &&
      rule.argPattern ===
        buildCwdBoundHashedArgPattern(argv, cwd, "win32", {
          ...entry,
          resolvedPath: invocation,
          resolvedRealPath: rule.pattern,
        })
    );
  });
}

function resolveNodeDispatch(
  launchers: ShellLauncher[],
  prepared: PreparedNodeRun,
  cwd: string | undefined,
  platform?: string | null,
) {
  const coverage = prepared.allowAlwaysCoverage;
  const resolved = new Map<string, ShellLauncher>();
  let reusable = true;
  const claims = coverage?.dispatch;
  if (claims && claims.length !== launchers.length) {
    return null;
  }
  for (const [index, launcher] of launchers.entries()) {
    const { rawExecutable, argv } = launcher;
    const claim = claims?.[index];
    const parent = hasLauncherParent(rawExecutable);
    const fileProfile = sandboxProfileOperand(argv) !== undefined;
    if ((parent || fileProfile) && !claim) {
      return null;
    }
    const absolute = path.posix.isAbsolute(rawExecutable);
    const invocation =
      claim?.invocation ?? (absolute ? rawExecutable : `/usr/bin/${rawExecutable}`);
    const target = claim?.target ?? invocation;
    const selected = { ...launcher, resolvedPath: invocation, resolvedRealPath: target };
    if (claim) {
      if (!cwd || !path.posix.isAbsolute(cwd) || cwd !== prepared.plan.cwd) {
        return null;
      }
      const explicitPath = rawExecutable.includes("/");
      const requested = explicitPath ? path.posix.resolve(cwd, rawExecutable) : rawExecutable;
      const reported = explicitPath ? invocation : path.posix.basename(invocation);
      if (reported !== requested) {
        return null;
      }
      const matchesBinding = (position: ShellLauncher) =>
        claim.binding ===
        preparedLauncherBinding(prepared.argv, cwd, index, position, parent ? target : undefined);
      if (fileProfile) {
        selected.profileArgPattern = coverage?.patterns.find(
          (entry) =>
            entry.pattern === target &&
            entry.argPattern &&
            matchesBinding({ ...selected, profileArgPattern: entry.argPattern }),
        )?.argPattern;
        if (!selected.profileArgPattern) {
          return null;
        }
      } else if (!matchesBinding(selected)) {
        return null;
      }
    }
    const covered =
      cwd &&
      coverage?.complete &&
      coverage.patterns.some(
        (entry) =>
          entry.pattern === target &&
          matchesCwdBoundArgPattern(
            entry,
            selected.profileArgPattern ??
              buildCwdBoundHashedArgPattern(argv, cwd, platform, selected),
          ),
      );
    if (!covered && !((claim || absolute) && installedNodeLauncherName(selected) === "env")) {
      if (!claim) {
        return null;
      }
      reusable = false;
    }
    const key = JSON.stringify(argv);
    const prior = resolved.get(key);
    if (prior && (prior.resolvedPath !== invocation || prior.resolvedRealPath !== target)) {
      return null;
    }
    resolved.set(key, selected);
  }
  return { resolved, reusable };
}

function preparedMacTarget(entry: NodePolicyCommandEval, prepared: PreparedNodeRun) {
  const coverage = prepared.allowAlwaysCoverage;
  const plan = entry.allowlistEval.authorizationPlan;
  const candidate =
    plan?.ok && plan.groups.length === 1 ? plan.groups[0]?.candidates[0] : undefined;
  const segment = candidate?.sourceSegment;
  const argv = segment?.resolution?.effectiveArgv;
  if (
    prepared.execHost !== "app" ||
    prepared.unverifiedCompanion ||
    !entry.cwd ||
    candidate?.transport.kind !== "direct" ||
    entry.allowlistEval.segments.length !== 1 ||
    !segment ||
    !argv ||
    segment.resolution?.policyBlocked ||
    !hasLiteralShellWords(segment)
  ) {
    return undefined;
  }
  const args = buildCwdBoundHashedArgPattern(argv, entry.cwd, "darwin");
  return coverage?.patterns.find(
    (target) =>
      path.posix.isAbsolute(target.pattern) &&
      target.argPattern === args &&
      (path.posix.basename(target.pattern) === argv[0] ||
        (coverage.complete && prepared.plan.mutableFileOperand?.path === target.pattern)),
  );
}

function extractPreparedNodeShellPayload(argv: readonly string[]): string | null {
  const extracted = extractShellCommandFromArgv([...argv]);
  if (extracted) {
    return extracted;
  }
  const executable = argv[0]?.split(/[\\/]/).pop()?.toLowerCase();
  const flag = argv[1]?.trim();
  const payload = argv[2]?.trim();
  if (argv.length === 3 && executable === "sh" && flag === "-lc" && payload) {
    return payload;
  }
  return null;
}

export async function resolveNodeExecutionTarget(
  params: ExecuteNodeHostCommandParams,
): Promise<NodeExecutionTarget> {
  const nodes = await listNodes({}, params.signal, params.sshNodes).catch((err: unknown) => {
    if (
      params.signal?.aborted ||
      !(isGatewayCredentialsRequiredError(err) || isGatewayRpcUnavailableError(err))
    ) {
      throw err;
    }
    throw new Error(
      "exec host=node needs a reachable Gateway to list paired nodes, and this run cannot reach one. Omit node and host to run the command on the configured exec host (this machine unless that host is node), or tell the user to start the Gateway and pair a node.",
    );
  });
  const withSshAccess = (message: string) =>
    [message, params.missingSshAccess].filter(Boolean).join(" ");
  if (nodes.length === 0) {
    throw new Error(
      `exec host=node requires a paired node (none available). ${params.missingSshAccess ?? "This lasts until the operator pairs a device or sets up SSH access for this agent. Do not retry until a device is available."}`,
    );
  }
  const deniedSshNodes = params.deniedSshNodes ?? [];
  if (params.boundNode && matchesDeniedSshNode(nodes, deniedSshNodes, params.boundNode)) {
    throw new Error(
      withSshAccess(
        "The default node set for exec is an SSH machine this agent is not allowed to use. Ask an operator to allow it or change the default.",
      ),
    );
  }
  const resolvedBoundNodeId = params.boundNode
    ? resolveNodeIdFromList(nodes, params.boundNode)
    : undefined;
  let resolvedRequestedNodeId: string | undefined;
  if (params.requestedNode) {
    try {
      if (matchesDeniedSshNode(nodes, deniedSshNodes, params.requestedNode)) {
        throw new Error("unknown node");
      }
      resolvedRequestedNodeId = resolveNodeIdFromList(nodes, params.requestedNode);
    } catch (err) {
      throw new Error(
        withSshAccess(
          `requested node not found: ${params.requestedNode} (${formatErrorMessage(err)})${params.missingSshAccess ? "." : ""}`,
        ),
        { cause: err },
      );
    }
  }
  if (
    resolvedBoundNodeId &&
    resolvedRequestedNodeId &&
    resolvedBoundNodeId !== resolvedRequestedNodeId
  ) {
    throw new Error(
      `exec node not allowed (bound to ${resolvedBoundNodeId}, requested resolved to ${resolvedRequestedNodeId})`,
    );
  }
  // A placed command runs through the placement sandbox, so its device only
  // needs to review it; ordinary host=node commands run through system.run.
  const placed = params.placementDispatch !== undefined;
  const required = placed ? "system.run.prepare" : "system.run";
  const nodeInfo = resolveEligibleNodeFromList(
    nodes,
    resolvedBoundNodeId ?? resolvedRequestedNodeId,
    (node) =>
      (node.nodeId.startsWith("ssh:")
        ? !placed && Boolean(resolvedBoundNodeId || resolvedRequestedNodeId)
        : node.connected === true) && node.commands?.includes(required) === true,
    {
      ineligibleExact: (query, eligibleIds) =>
        placed
          ? nodes.some(
              (node) =>
                node.connected === true &&
                node.nodeId === (resolvedBoundNodeId ?? resolvedRequestedNodeId),
            )
            ? `exec on this device needs its command review (system.run.prepare), which ${query} doesn't allow. Ask the device's admin to allow command review (system.run.prepare) for it.`
            : `exec on this device needs it connected, and ${query} isn't connected. Reconnect the device, then retry.`
          : `exec host=node requires a connected node that supports system.run (${query} is not eligible; eligible node ids: ${eligibleIds}).`,
      nameResolveFailed: (reason, eligibleIds) =>
        `${reason} (eligible connected system.run node ids: ${eligibleIds})`,
      noneEligible: () => {
        const ssh = nodes.filter(
          (node) => node.nodeId.startsWith("ssh:") && node.commands?.includes("system.run"),
        );
        return ssh.length
          ? `SSH requires an explicit node. Set node to one of: ${ssh.map((node) => node.nodeId).join(", ")}.`
          : withSshAccess(
              "exec host=node requires a connected node that supports system.run (none available). This lasts until a node reconnects, so retrying will not help. Run the command on another exec host if the task allows it, or tell the user to start or reconnect the companion app or node host.",
            );
      },
      multipleEligible: (eligible) =>
        `exec host=node requires a node when multiple executable nodes are connected: ${eligible
          .map((node) => (node.displayName ? `${node.nodeId} (${node.displayName})` : node.nodeId))
          .join(", ")}. Set exec.node, tools.exec.node, or /exec node=...`,
    },
  );
  if (nodeInfo.nodeId.startsWith("ssh:")) {
    const name = nodeInfo.displayName;
    const settings =
      name && params.sshNodes && Object.hasOwn(params.sshNodes, name)
        ? params.sshNodes[name]
        : undefined;
    if (!name || !settings) {
      throw new Error("SSH node unavailable.");
    }
    if (params.pty || Object.keys(params.requestedEnv ?? {}).length) {
      throw new Error("SSH nodes support foreground commands without env or pty.");
    }
    return {
      nodeId: nodeInfo.nodeId,
      machine: { name, settings },
      argv: params.workdir
        ? ["/bin/sh", "-c", 'cd "$1" && exec /bin/sh -c "$2"', "sh", params.workdir, params.command]
        : ["/bin/sh", "-c", params.command],
      env: undefined,
      platform: "linux",
      supportsSystemRunPrepare: false,
    };
  }
  const executionContext = nodeInfo.caps?.includes(SYSTEM_RUN_EXECUTION_CONTEXT_CAPABILITY)
    ? params.executionContext
    : undefined;

  return {
    nodeId: nodeInfo.nodeId,
    platform: nodeInfo.platform,
    argv: buildNodeShellCommand(params.command, nodeInfo.platform),
    env:
      !executionContext && params.executionContext
        ? { ...params.requestedEnv, ...buildExecRoutingEnv(params.executionContext) }
        : params.requestedEnv
          ? { ...params.requestedEnv }
          : undefined,
    executionContext,
    supportsSystemRunPrepare: nodeInfo.commands?.includes("system.run.prepare") === true,
    supportsNodeAllowlist: nodeInfo.caps?.includes(NODE_SYSTEM_RUN_ALLOWLIST_CAPABILITY),
  };
}

export function buildNodeSystemRunInvoke(params: {
  target: NodeExecutionTarget;
  prepared: PreparedNodeRun;
  request: ExecuteNodeHostCommandParams;
  approved?: boolean;
  approvalDecision?: "allow-once" | "allow-always" | null;
  approvalSource?: "ask-fallback";
  requireNodeAllowlist: boolean;
  runId?: string;
  suppressNotifyOnExit?: boolean;
}): Pick<Parameters<typeof invokeNodeSystemRun>[0], "invoke" | "invokeWaitMs"> {
  const { prepared, request } = params;
  const mayCheckSavedName =
    !params.approvalDecision && prepared.execPolicy?.security === "allowlist";
  const { runTimeoutMs, invokeDeadlineMs, invokeWaitMs, companionInvokeReserveMs } =
    resolveNodeExecTimeouts(
      request.timeoutSec,
      request.defaultTimeoutSec,
      prepared.execHost,
      params.requireNodeAllowlist || params.approvalDecision === "allow-always" || mayCheckSavedName
        ? prepared.companionProbeMs
        : undefined,
    );
  const machine = params.target.machine;
  if (machine) {
    const invoke = async () => {
      const { runSshMachineCommand } = await import("./bash-tools.exec-ssh.js");
      return runSshMachineCommand({
        machine: resolveCurrentSshMachine({ machine, agentId: request.agentId }),
        argv: prepared.argv,
        timeoutMs: runTimeoutMs,
        signal: request.signal,
      });
    };
    return { invoke, invokeWaitMs };
  }
  const runId = params.runId ?? crypto.randomUUID();
  if (params.requireNodeAllowlist) {
    const deniedReason = !params.target.supportsNodeAllowlist
      ? "Update the node and Gateway to enforce the caller's allowlist, then retry."
      : prepared.execHost === "app" && !prepared.appSupportsCallerAllowlist
        ? (prepared.companionRetryHint ??
          "Update the macOS companion app to enforce the caller's allowlist, then prepare the command again.")
        : undefined;
    if (deniedReason) {
      throw execDeniedError(`exec denied: ${deniedReason}`, { deniedReason });
    }
  }
  const invoke = {
    nodeId: params.target.nodeId,
    command: "system.run",
    timeoutMs: invokeDeadlineMs,
    params: {
      command: prepared.argv,
      rawCommand: prepared.rawCommand,
      systemRunPlan:
        params.requireNodeAllowlist && !params.approvalSource
          ? { allowlist: prepared.plan }
          : prepared.plan,
      ...(prepared.cwd != null ? { cwd: prepared.cwd } : {}),
      env: params.target.env,
      executionContext: params.target.executionContext,
      ...(request.pty === true ? { pty: true } : {}),
      timeoutMs: runTimeoutMs,
      ...(companionInvokeReserveMs !== undefined ? { companionInvokeReserveMs } : {}),
      agentId: prepared.agentId,
      sessionKey: prepared.sessionKey,
      ...(request.turnSourceChannel != null
        ? { turnSourceChannel: request.turnSourceChannel }
        : {}),
      ...(request.turnSourceTo != null ? { turnSourceTo: request.turnSourceTo } : {}),
      ...(request.turnSourceAccountId != null
        ? { turnSourceAccountId: request.turnSourceAccountId }
        : {}),
      ...(request.turnSourceThreadId != null
        ? { turnSourceThreadId: request.turnSourceThreadId }
        : {}),
      approved: params.approved,
      approvalDecision: params.approvalDecision ?? undefined,
      approvalSource:
        params.requireNodeAllowlist && params.approvalSource
          ? "ask-fallback-allowlist"
          : params.approvalSource,
      runId,
      suppressNotifyOnExit:
        params.suppressNotifyOnExit === true || request.notifyOnExit === false ? true : undefined,
    },
    idempotencyKey: crypto.randomUUID(),
  };
  return { invoke, invokeWaitMs };
}

export async function dispatchNodeSystemRun(params: {
  request: ExecuteNodeHostCommandParams;
  target: NodeExecutionTarget;
  invoke: Parameters<typeof invokeNodeSystemRun>[0]["invoke"];
  invokeWaitMs: number;
  scopes?: Parameters<typeof invokeNodeSystemRun>[0]["scopes"];
}): Promise<AgentToolResult<ExecToolDetails>> {
  const startedAt = Date.now();
  params.request.signal?.throwIfAborted();
  const result = await invokeNodeSystemRun({
    invokeWaitMs: params.invokeWaitMs,
    invoke: params.invoke,
    scopes: params.scopes,
    signal: params.request.signal,
  });
  const warnings = [...params.request.warnings, ...(params.request.foregroundWarnings ?? [])];
  if (!result.ok) {
    return formatNodeInvokeFailureToolResult({
      failure: result.failure,
      nodeId: params.target.nodeId,
      command: params.request.command,
      startedAt,
      cwd: params.request.workdir,
      warnings,
    });
  }
  const payloadObj = asNullableRecord(asNullableRecord(result.raw)?.payload) ?? {};
  if (result.ptyWarning) {
    warnings.push(result.ptyWarning);
  }
  const stdout = typeof payloadObj.stdout === "string" ? payloadObj.stdout : "";
  const stderr = typeof payloadObj.stderr === "string" ? payloadObj.stderr : "";
  const errorText = typeof payloadObj.error === "string" ? payloadObj.error : "";
  const success = typeof payloadObj.success === "boolean" ? payloadObj.success : false;
  const exitCode = typeof payloadObj.exitCode === "number" ? payloadObj.exitCode : null;
  const timedOut = payloadObj.timedOut === true;
  const outcomeNote = timedOut
    ? appendExecTimeoutRetryGuidance("Command timed out.", "overall-timeout")
    : !success && exitCode !== null && exitCode !== 0
      ? `(Command exited with code ${exitCode})`
      : "";
  const output = [stdout, stderr, errorText, outcomeNote].filter(Boolean).join("\n");
  const label = params.target.machine
    ? `Execution host: SSH machine ${params.target.machine.name}\nCommand output:`
    : `Node: ${params.target.nodeId}`;
  return {
    content: [
      {
        type: "text",
        text: `${label}\n${renderExecUpdateText({ tailText: output, warnings })}`,
      },
    ],
    details: {
      status: success ? "completed" : "failed",
      exitCode,
      durationMs: Date.now() - startedAt,
      aggregated: output,
      nodeId: params.target.nodeId,
      ...(timedOut ? { timedOut: true } : {}),
      cwd: params.request.workdir,
      ...(warnings.length ? { warningText: warnings.join("\n") } : {}),
    } satisfies ExecToolDetails,
  };
}

export const INVALID_NODE_PREPARE_RESPONSE =
  "invalid system.run.prepare response: verify the command and working directory on the node, then prepare again.";

export async function prepareNodeSystemRun(params: {
  request: ExecuteNodeHostCommandParams;
  target: NodeExecutionTarget;
}): Promise<PreparedNodeRun> {
  if (params.target.machine) {
    const { agentId, sessionKey, workdir: cwd, command: rawCommand } = params.request;
    const { argv } = params.target;
    return {
      plan: {
        argv,
        commandText: rawCommand,
        cwd: cwd ?? null,
        agentId: agentId ?? null,
        sessionKey: sessionKey ?? null,
      },
      argv,
      rawCommand,
      cwd,
      agentId,
      sessionKey,
    };
  }
  if (!params.target.supportsSystemRunPrepare) {
    throw new Error("exec denied: node approval requires system.run.prepare support");
  }

  const reviewEnv =
    params.request.placementDispatch && params.target.env
      ? Object.fromEntries(
          Object.entries(params.target.env).filter(
            ([key]) => key.toUpperCase() !== "PYTHONPLATLIBDIR",
          ),
        )
      : params.target.env;
  const prepareTimeoutMs = resolveNodePrepareTimeoutMs();
  const prepareRaw = await callGatewayTool(
    "node.invoke",
    { timeoutMs: prepareTimeoutMs },
    {
      nodeId: params.target.nodeId,
      command: "system.run.prepare",
      timeoutMs: prepareTimeoutMs,
      params: {
        command: params.target.argv,
        security: params.request.security,
        ask: params.request.ask,
        rawCommand: params.request.command,
        ...(params.request.workdir != null ? { cwd: params.request.workdir } : {}),
        ...(reviewEnv !== undefined ? { env: reviewEnv } : {}),
        executionContext: params.target.executionContext,
        ...(params.request.strictInlineEval === true ? { strictInlineEval: true } : {}),
        agentId: params.request.agentId,
        sessionKey: params.request.sessionKey,
      },
      idempotencyKey: crypto.randomUUID(),
    },
    { signal: params.request.signal },
  );
  const prepared = parsePreparedSystemRunPayload(prepareRaw?.payload, params.target.argv, {
    ...params.request,
    nodeId: params.target.nodeId,
    windows: isWindowsNodePlatform(params.target.platform),
  });
  if (!prepared) {
    throw new Error(INVALID_NODE_PREPARE_RESPONSE);
  }
  return {
    execHost: prepared.execHost,
    unverifiedCompanion: prepared.execHost === "app" && !prepared.appSupportsCwdArgvV2,
    appSupportsCallerAllowlist: prepared.appSupportsCallerAllowlist,
    companionRetryHint: prepared.companionRetryHint,
    companionProbeMs: prepared.execHost === "app" ? prepareTimeoutMs : undefined,
    plan: prepared.plan,
    legacyRelativeCwd: prepared.legacyRelativeCwd,
    argv: prepared.plan.argv,
    rawCommand: prepared.plan.commandText,
    cwd: prepared.plan.cwd ?? params.request.workdir,
    agentId: prepared.plan.agentId ?? params.request.agentId,
    sessionKey: prepared.plan.sessionKey ?? params.request.sessionKey,
    ...(prepared.execPolicy ? { execPolicy: prepared.execPolicy } : {}),
    allowAlwaysCoverage: prepared.allowAlwaysCoverage,
  };
}

export async function analyzeNodeApprovalRequirement(params: {
  request: ExecuteNodeHostCommandParams;
  target: NodeExecutionTarget;
  prepared: PreparedNodeRun;
  hostSecurity: ExecSecurity;
  hostAsk: ExecAsk;
}): Promise<NodeApprovalAnalysis> {
  const approvalCommand = params.prepared.rawCommand;
  const approvalCwd = params.prepared.cwd ?? params.request.workdir;
  const analysisEnv = { ...params.target.env, PATH: "", Path: "" };
  const unresolvedDispatch = new Map<string, ShellLauncher>();
  const evaluateCommand = (
    command: string,
    cwd: string | undefined,
    allowlist: ExecAllowlistEntry[] = [],
    remoteAbsolutePaths = false,
    preparedDispatch?: ReadonlyMap<string, ShellLauncher>,
  ) =>
    evaluateShellAllowlistWithAuthorization({
      command,
      allowlist,
      safeBins: new Set(),
      cwd,
      env: analysisEnv,
      unknownInheritedEnv: params.hostSecurity === "allowlist",
      platform: params.target.platform,
      remoteAbsolutePaths,
      preparedDispatch: preparedDispatch ?? unresolvedDispatch,
      trustedSafeBinDirs: params.request.trustedSafeBinDirs,
    });
  const baseAllowlistEval = await evaluateCommand(approvalCommand, approvalCwd);
  const bindingCommandEvals: NodePolicyCommandEval[] = [
    {
      command: approvalCommand,
      cwd: approvalCwd,
      allowlistEval: baseAllowlistEval,
    },
  ];
  const addCommandEval = async (
    entries: NodePolicyCommandEval[],
    command: string | null | undefined,
    cwd: string | undefined,
  ) => {
    const normalizedCommand = command?.trim();
    if (!normalizedCommand) {
      return;
    }
    if (entries.some((entry) => entry.command.trim() === normalizedCommand && entry.cwd === cwd)) {
      return;
    }
    entries.push({
      command: normalizedCommand,
      cwd,
      allowlistEval: await evaluateCommand(normalizedCommand, cwd),
    });
  };
  const preparedCommand = resolveSystemRunCommandRequest({
    command: params.prepared.argv,
    rawCommand: params.prepared.rawCommand,
  });
  const preparedShellPayload =
    extractPreparedNodeShellPayload(params.prepared.argv) ??
    (preparedCommand.ok ? preparedCommand.shellPayload : null);
  await addCommandEval(bindingCommandEvals, preparedShellPayload, approvalCwd);
  const autoReviewBindingCommand = preparedShellPayload?.trim() || approvalCommand;
  const autoReviewBindingEval =
    bindingCommandEvals.find(
      (entry) =>
        entry.command.trim() === autoReviewBindingCommand.trim() && entry.cwd === approvalCwd,
    )?.allowlistEval ?? baseAllowlistEval;
  // The prepared shell is transport. Its analyzed payload determines whether
  // the starting directory is trustworthy, including any nested wrappers.
  const transport = buildNodeShellCommand(params.request.command, params.target.platform);
  const sameArgv =
    transport.length === params.prepared.argv.length &&
    transport.every((arg, index) => arg === params.prepared.argv[index]);
  const isNodeTransport =
    !params.target.machine && preparedShellPayload === params.request.command && sameArgv;
  const windows = isWindowsNodePlatform(params.target.platform);
  const uncertainCwd = isNodeTransport
    ? autoReviewBindingEval.uncertainCwd === true
    : bindingCommandEvals.some((entry) => entry.allowlistEval.uncertainCwd);
  const policyCommandEvals = [...bindingCommandEvals];
  await addCommandEval(policyCommandEvals, params.prepared.plan.commandPreview, approvalCwd);
  await addCommandEval(policyCommandEvals, params.request.command, params.request.workdir);
  const dispatch = policyCommandEvals.flatMap(({ allowlistEval }) =>
    allowlistEval.segments.flatMap(({ resolution }) => resolution?.dispatch ?? []),
  );
  const transportArgv =
    resolveShellWrapperTransportArgv(params.prepared.argv) ?? params.prepared.argv;
  if (
    !params.target.machine &&
    !sameArgv &&
    (dispatch.length || transportArgv.length !== params.prepared.argv.length)
  ) {
    throw new Error(
      "The node changed the requested wrapper command. OpenClaw stopped before execution.",
    );
  }
  const preparedDispatch =
    isNodeTransport && !windows
      ? resolveNodeDispatch(
          autoReviewBindingEval.segments.flatMap(({ resolution }) => resolution?.dispatch ?? []),
          params.prepared,
          approvalCwd,
          params.target.platform,
        )
      : undefined;
  const windowsDispatch = windows && isNodeTransport && dispatch.length > 0;
  const coversDispatch = windowsDispatch
    ? coversWindowsDispatch(autoReviewBindingEval.segments[0], params.prepared)
    : preparedDispatch !== null &&
      preparedDispatch?.reusable !== false &&
      dispatch.every(({ argv }) => preparedDispatch?.resolved.has(JSON.stringify(argv)));
  let analysisOk = baseAllowlistEval.analysisOk;
  let allowlistSatisfied = false;
  let remoteAllowlistSatisfied = false;
  let durableApprovalSatisfied = false;
  let nodeApprovalsFileKnown = false;
  let obsoleteGeneratedApprovalCount = 0;
  let renewalHint: string | undefined;
  const inlineEvalHit =
    params.request.strictInlineEval === true
      ? (policyCommandEvals
          .map((entry) => detectInlineEvalInSegments(entry.allowlistEval.segments))
          .find((hit) => hit !== null) ?? null)
      : null;
  if (inlineEvalHit) {
    params.request.warnings.push(
      `Warning: strict inline-eval mode requires reviewer or explicit approval for ${describeInterpreterInlineEval(
        inlineEvalHit,
      )}.`,
    );
  }
  if (params.target.machine) {
    return {
      analysisOk,
      allowlistSatisfied: false,
      remoteAllowlistSatisfied: false,
      durableApprovalSatisfied: false,
      nodeApprovalPolicyKnown: false,
      inlineEvalHit,
      autoReviewBlockedByShellStartup: false,
      unboundExecutableLookup: false,
      autoReviewEligibility: { eligible: false, reason: "SSH commands need one-time approval." },
      allowAlwaysPersistence: { kind: "one-shot", reasons: ["no-reusable-pattern"] },
    };
  }
  if (
    (params.hostAsk === "always" ||
      params.hostSecurity === "allowlist" ||
      params.prepared.execPolicy?.security === "allowlist" ||
      params.prepared.execPolicy?.ask === "always" ||
      params.request.autoReview === true) &&
    analysisOk &&
    !(preparedDispatch === null && params.prepared.allowAlwaysCoverage?.dispatch)
  ) {
    try {
      const snapshotRules = params.prepared.plan.policySnapshot?.allowlistRules;
      let allowlist = snapshotRules ? [...snapshotRules] : undefined;
      if (!allowlist) {
        const snapshot = await callGatewayTool<{ file?: ExecApprovalsFile }>(
          "exec.approvals.node.get",
          { timeoutMs: 10_000 },
          { nodeId: params.target.nodeId },
        );
        if (snapshot?.file && typeof snapshot.file === "object") {
          allowlist = resolveExecApprovalsFromFile({
            file: snapshot.file,
            agentId: params.prepared.agentId,
          }).allowlist;
        }
      }
      if (allowlist) {
        nodeApprovalsFileKnown = true;
        obsoleteGeneratedApprovalCount = countObsoleteGeneratedExecApprovalRules(allowlist);
        const allowlistEvals = await Promise.all(
          bindingCommandEvals.map(async (entry) => {
            const allowlistEligible =
              !preparedShellPayload || entry.command.trim() === preparedShellPayload.trim();
            const evidence = allowlistEligible ? preparedDispatch?.resolved : undefined;
            const allowlistEval = await evaluateCommand(
              entry.command,
              entry.cwd,
              allowlist,
              false,
              evidence,
            );
            const remoteMatch =
              allowlistEligible &&
              !allowlistEval.allowlistSatisfied &&
              params.hostSecurity === "full" &&
              params.prepared.execPolicy?.security === "allowlist" &&
              (await evaluateCommand(entry.command, entry.cwd, allowlist, true, evidence))
                .allowlistSatisfied;
            const exactDurableApprovalSatisfied = hasExactCommandDurableExecApproval({
              allowlist,
              commandText: uncertainCwd ? undefined : entry.command,
            });
            let nodeCommandDurableApprovalSatisfied = false;
            const normalizedCommand = params.prepared.rawCommand.trim();
            const preparedCoverage = params.prepared.allowAlwaysCoverage;
            const macTarget =
              allowlistEligible &&
              isNodeTransport &&
              !uncertainCwd &&
              snapshotRules &&
              params.target.platform === "darwin" &&
              allowlistEval.analysisOk
                ? preparedMacTarget(entry, params.prepared)
                : undefined;
            const savedMacCommand =
              macTarget &&
              preparedCoverage?.complete &&
              preparedCoverage.patterns.length === 1 &&
              params.prepared.execPolicy?.security === "allowlist";
            const grantedMacChild =
              macTarget &&
              params.prepared.execPolicy?.launcherSatisfied === true &&
              allowlist.some(
                (rule) =>
                  rule.pattern === macTarget.pattern &&
                  !rule.argPattern &&
                  rule.source !== "allow-always",
              );
            const savedWindowsScript =
              allowlistEligible &&
              isNodeTransport &&
              isWindowsNodePlatform(params.target.platform) &&
              params.prepared.execPolicy?.security === "allowlist" &&
              snapshotRules !== undefined &&
              preparedCoverage?.patterns.length === 1 &&
              preparedCoverage.patterns.every((rule) =>
                matchesWindowsPowerShellScriptRule(
                  allowlistEval.segments,
                  entry.cwd,
                  rule,
                  params.target.argv,
                  preparedCoverage.windowsScriptBinding,
                ),
              );
            if (
              !uncertainCwd &&
              coversDispatch &&
              normalizedCommand &&
              entry.allowlistEval.segments.length > 0 &&
              (savedMacCommand ||
                savedWindowsScript ||
                hasNodeCommandAllowAlwaysMarker({ allowlist, commandText: normalizedCommand }))
            ) {
              const matchingEntries = new Set<string>();
              for (const rule of allowlist) {
                if (
                  rule.source !== "allow-always" ||
                  requiresExecApprovalRenewal(rule, params.target.platform)
                ) {
                  continue;
                }
                matchingEntries.add(`${rule.pattern}\x00${rule.argPattern ?? ""}`);
              }
              const coverage =
                preparedCoverage ??
                (await resolveAllowAlwaysPatternCoverage({
                  segments: [...entry.allowlistEval.segments],
                  cwd: entry.cwd,
                  env: analysisEnv,
                  platform: params.target.platform,
                  strictInlineEval: params.request.strictInlineEval,
                }));
              const expectedPatterns = coverage.patterns.map(
                (pattern) => `${pattern.pattern}\x00${pattern.argPattern ?? ""}`,
              );
              nodeCommandDurableApprovalSatisfied =
                coverage.complete &&
                expectedPatterns.length > 0 &&
                expectedPatterns.every((pattern) => matchingEntries.has(pattern));
            }
            return {
              allowlistEligible,
              remoteMatch,
              grantedMacChild,
              exactDurableApprovalSatisfied,
              nodeCommandDurableApprovalSatisfied,
              allowlistEval,
              durableApprovalSatisfied: windowsDispatch
                ? exactDurableApprovalSatisfied
                : hasDurableExecApproval({
                    analysisOk: allowlistEval.analysisOk,
                    segmentAllowlistEntries: allowlistEval.segmentAllowlistEntries,
                    allowlist,
                    commandText: uncertainCwd ? undefined : entry.command,
                  }),
            };
          }),
        );
        durableApprovalSatisfied = allowlistEvals.some(
          (entry) =>
            (entry.durableApprovalSatisfied &&
              (entry.allowlistEligible || entry.exactDurableApprovalSatisfied)) ||
            entry.nodeCommandDurableApprovalSatisfied,
        );
        allowlistSatisfied = allowlistEvals.some(
          (entry) =>
            entry.allowlistEligible &&
            (entry.allowlistEval.allowlistSatisfied || entry.grantedMacChild),
        );
        remoteAllowlistSatisfied = allowlistEvals.some((entry) => entry.remoteMatch);
        analysisOk = allowlistEvals.some((entry) => entry.allowlistEval.analysisOk);
        if (!allowlistSatisfied && !remoteAllowlistSatisfied && !durableApprovalSatisfied) {
          renewalHint = execApprovalRenewalHint(allowlist, params.target.platform);
        }
      }
    } catch {}
  }
  const transportExecutable = normalizeLowercaseStringOrEmpty(
    path.win32.basename(transportArgv[0]?.trim() ?? ""),
  );
  if (
    isWindowsShellWrapperAllowlistBlocked({
      security: minSecurity(params.hostSecurity, params.prepared.execPolicy?.security ?? "full"),
      shellWrapperInvocation: preparedShellPayload !== null,
      isWindows: windows,
      cmdInvocation: transportExecutable === "cmd.exe" || transportExecutable === "cmd",
    })
  ) {
    analysisOk = false;
    allowlistSatisfied = false;
    remoteAllowlistSatisfied = false;
  }
  const [autoReviewSegment] = autoReviewBindingEval.segments;
  const autoReviewArgv =
    autoReviewBindingEval.segments.length === 1 &&
    autoReviewSegment !== undefined &&
    autoReviewSegment.resolution?.policyBlocked !== true &&
    !isBlockedShellWrapperCommand(autoReviewSegment.argv) &&
    (autoReviewSegment.raw === undefined ||
      autoReviewSegment.raw.trim() === autoReviewBindingCommand.trim())
      ? autoReviewSegment.argv
      : undefined;
  if (
    (params.hostSecurity === "allowlist" || params.prepared.execPolicy?.security === "allowlist") &&
    !allowlistSatisfied &&
    obsoleteGeneratedApprovalCount > 0
  ) {
    params.request.warnings.push(
      `${obsoleteGeneratedApprovalCount} older generated exec ${obsoleteGeneratedApprovalCount === 1 ? "rule is" : "rules are"} inactive for this agent on the node because they are not tied to a working directory. Run "openclaw doctor --fix" on the node, then rerun the workflow and choose "Always allow here".`,
    );
  }
  const autoReviewEligibility = resolveNodeAutoApprovalEligibility({
    argv: params.prepared.argv,
    shellPayload: preparedShellPayload,
    platform: params.target.platform,
    authorizationPlan: autoReviewBindingEval.authorizationPlan,
    segmentSatisfiedBy: autoReviewBindingEval.segmentSatisfiedBy,
  });
  const launcherSatisfied = params.prepared.execPolicy?.launcherSatisfied;
  const macPayload = params.prepared.execHost === "app" && preparedShellPayload;
  const macBuiltin =
    launcherSatisfied === undefined &&
    macPayload &&
    autoReviewBindingEval.segments.some((segment) =>
      isSystemRunShellBuiltin(
        (segment.sourceArgv ?? segment.argv)[0] ?? "",
        transportArgv[0] ?? "",
        true,
      ),
    );
  if (launcherSatisfied === false || macBuiltin) {
    allowlistSatisfied = false;
    remoteAllowlistSatisfied = false;
    durableApprovalSatisfied = false;
  }
  const inspection = segmentsForInspection(autoReviewBindingEval.segments);
  const oneShotLauncher =
    (params.prepared.execHost === "app" && isNodeTransport && dispatch.length > 0) ||
    (!coversDispatch && dispatch.some(({ argv }) => sandboxProfileOperand(argv) !== undefined)) ||
    (windowsDispatch && !coversDispatch);
  const coverage = params.prepared.allowAlwaysCoverage;
  const legacyLauncher =
    !windows &&
    preparedDispatch === null &&
    coverage?.complete &&
    !coverage.dispatch &&
    coverage.patterns.length === 1
      ? dispatch.find(({ rawExecutable }) => rawExecutable === "env" || rawExecutable === "nice")
          ?.rawExecutable
      : undefined;
  return {
    analysisOk,
    unverifiedLegacyLauncher:
      legacyLauncher === "env" || legacyLauncher === "nice" ? legacyLauncher : undefined,
    unverifiedLauncherParent:
      !windows &&
      preparedDispatch === null &&
      dispatch.some(({ rawExecutable }) => hasLauncherParent(rawExecutable)),
    allowlistSatisfied,
    remoteAllowlistSatisfied,
    durableApprovalSatisfied,
    renewalHint,
    nodeApprovalPolicyKnown: nodeApprovalsFileKnown && params.prepared.execPolicy !== undefined,
    nodeSecurity: params.prepared.execPolicy?.security,
    nodeAsk: params.prepared.execPolicy?.ask,
    inlineEvalHit,
    autoReviewBlockedByShellStartup: inspection.some((segment) =>
      hasPosixShellStartupBeforeInlineCommand(segment.argv),
    ),
    unboundExecutableLookup: inspection.some((segment) => segment.shellBinding === "changed-path"),
    autoReviewEligibility,
    allowAlwaysPersistence:
      params.prepared.legacyRelativeCwd ||
      oneShotLauncher ||
      ((launcherSatisfied !== undefined ||
        params.prepared.execHost === "app" ||
        hasPosixShellStartupBeforeInlineCommand(params.prepared.argv)) &&
        !params.prepared.unverifiedCompanion &&
        (!params.prepared.allowAlwaysCoverage?.complete ||
          macBuiltin ||
          (macPayload &&
            (!isStaticMacShellPayload(macPayload) ||
              !isReusableMacTarget(
                autoReviewBindingEval.segments[0]?.argv[0],
                params.prepared.allowAlwaysCoverage.patterns[0]?.pattern,
              )))))
        ? { kind: "one-shot", reasons: ["no-reusable-pattern"] }
        : await resolveAllowAlwaysPersistenceDecision({
            agentId: params.prepared.agentId,
            segments: baseAllowlistEval.segments,
            commandText: approvalCommand,
            cwd: approvalCwd,
            env: analysisEnv,
            platform: params.target.platform,
            strictInlineEval: params.request.strictInlineEval,
            authorizationPlan: baseAllowlistEval.authorizationPlan,
            runtimePayload: inlineEvalHit !== null,
            uncertainCwd,
            preparedCoverage:
              coversDispatch || !coverage ? coverage : { ...coverage, complete: false },
            unverifiedCompanion: params.prepared.unverifiedCompanion,
          }),
    autoReviewArgv,
  };
}
