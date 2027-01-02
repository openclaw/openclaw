import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ExecSegmentSatisfiedBy } from "../infra/exec-approvals-allowlist.js";
import type { ExecAuthorizationPlan } from "../infra/exec-authorization-plan.js";
import { buildReviewedShellCommandFromPlan } from "../infra/exec-authorization-render.js";
import { resolveUnpinnedAutoApprovalEligibility } from "../infra/exec-auto-approval-eligibility.js";
import {
  prepareSystemRunMutableFileBinding,
  type SystemRunMutableFileBinding,
} from "../infra/system-run-approval-binding.js";
import {
  captureApprovedCwdSnapshot,
  type ApprovedCwdSnapshot,
} from "../infra/system-run-cwd-binding.js";
import { snapshotFileOperandAtPath } from "../infra/system-run-file-snapshot.js";
import { prepareOomScoreAdjustedSpawn } from "../process/linux-oom-score.js";
import { resolveGatewayExecApprovalDrift } from "./bash-tools.exec-approval-binding.js";
import type {
  PreparedGatewayLaunch,
  ProcessGatewayAllowlistParams,
} from "./bash-tools.exec-host-gateway.types.js";
import {
  execShellRuntimeEnv,
  prepareHostExecSpawn,
  resolveExecLaunchEnv,
} from "./bash-tools.exec-host-spawn.js";
import { usesShellSnapshot } from "./shell-snapshot.js";
import type { getShellConfig } from "./shell-utils.js";

export class GatewayLaunchBindingError extends Error {}

export type { PreparedGatewayLaunch };

type GatewayLaunchOptions = {
  shell: Awaited<ReturnType<typeof getShellConfig>> | undefined;
  plan?: ExecAuthorizationPlan | null;
  binding?: SystemRunMutableFileBinding;
  cwdSnapshot?: ApprovedCwdSnapshot;
  enforcedCommand?: string;
  segmentSatisfiedBy: readonly ExecSegmentSatisfiedBy[];
};

export function prepareGatewayLaunch(
  params: ProcessGatewayAllowlistParams,
  options: GatewayLaunchOptions,
) {
  return inspectGatewayLaunch(params, options, "restrict");
}

export async function previewGatewayLaunch(
  params: ProcessGatewayAllowlistParams,
  options: GatewayLaunchOptions,
) {
  const launch = await inspectGatewayLaunch(params, options, "observe");
  if (!launch) {
    return undefined;
  }
  const {
    command,
    spec: { cwd, env },
    contentBinding,
  } = launch;
  return { command, spec: { cwd, env }, contentBinding };
}

async function inspectGatewayLaunch(
  params: ProcessGatewayAllowlistParams,
  options: GatewayLaunchOptions,
  role: "restrict" | "observe",
): Promise<PreparedGatewayLaunch | undefined> {
  const { shell, plan } = options;
  if (
    !shell ||
    shell.commandTransport !== "argv" ||
    process.platform === "win32" ||
    !path.isAbsolute(shell.shell) ||
    !["sh", "dash", "bash"].includes(path.basename(shell.shell)) ||
    params.pty ||
    params.secretEgressBindings ||
    params.durable ||
    params.githubProfileDir ||
    !path.isAbsolute(params.workdir) ||
    !plan?.ok ||
    plan.groups.length !== 1 ||
    plan.operators.length ||
    usesShellSnapshot({
      enabled: options.enforcedCommand === undefined,
      shell: shell.shell,
      shellArgs: shell.args,
    })
  ) {
    return undefined;
  }
  const candidates = plan.groups[0]?.candidates;
  const candidate = candidates?.[0];
  if (candidates?.length !== 1 || candidate?.transport.kind !== "direct") {
    return undefined;
  }
  const segment = candidate.sourceSegment;
  const [executable] = segment.argv;
  if (
    !executable ||
    !path.isAbsolute(executable) ||
    segment.argv.join(" ") !== params.command ||
    !segment.argv.every((arg) => /^[a-zA-Z0-9_./:+-]+$/.test(arg))
  ) {
    return undefined;
  }
  const prepared = options.binding
    ? { ok: true as const, binding: options.binding }
    : await prepareSystemRunMutableFileBinding({
        command: { kind: "segments", segments: [segment] },
        cwd: params.workdir,
        env: params.env,
      });
  if (!prepared.ok) {
    return undefined;
  }
  const { binding } = prepared;
  const targets = binding.operands.filter((operand) => operand.executable === true);
  if (targets.length !== 1 || targets[0]?.invocationPath !== executable) {
    return undefined;
  }
  if (!resolveUnpinnedAutoApprovalEligibility({ authorizationPlan: plan, binding }).eligible) {
    return undefined;
  }
  const reviewed = buildReviewedShellCommandFromPlan({
    plan,
    binding,
    segmentSatisfiedBy: options.segmentSatisfiedBy,
  });
  if (
    !reviewed.ok ||
    (options.enforcedCommand !== undefined && options.enforcedCommand !== reviewed.command)
  ) {
    return undefined;
  }
  const captured = options.cwdSnapshot
    ? { ok: true as const, snapshot: options.cwdSnapshot }
    : await captureApprovedCwdSnapshot(params.workdir);
  if (!captured.ok) {
    return undefined;
  }
  const execCommand = role === "restrict" ? reviewed.command : options.enforcedCommand;
  const command = execCommand ?? params.command;
  const spec = await prepareHostExecSpawn({
    command: params.command,
    execCommand,
    workdir: params.workdir,
    env: execShellRuntimeEnv(params.env),
    shellPathBaseline: params.shellPathBaseline,
    pathPrepend: params.pathPrepend,
    usePty: false,
    shellConfig: shell,
  });
  const [launcherCommand] = spec.argv;
  if (!launcherCommand) {
    return undefined;
  }
  Object.freeze(spec.env);
  Object.freeze(spec.argv);
  Object.freeze(spec);
  const childInvocation = () =>
    prepareOomScoreAdjustedSpawn(launcherCommand, spec.argv.slice(1), { env: spec.env });
  const child = childInvocation();
  if (!isDeepStrictEqual(child.env, spec.env)) {
    return undefined;
  }
  const operands: SystemRunMutableFileBinding["operands"] = [];
  for (const operand of binding.operands) {
    if (operand.kind === "mutable") {
      operands.push(operand);
      continue;
    }
    const snapshot = await snapshotFileOperandAtPath({
      argvIndex: 0,
      filePath: operand.snapshot.path,
    });
    if (!snapshot.ok) {
      return undefined;
    }
    operands.push({ ...operand, kind: "mutable", snapshot: snapshot.snapshot });
  }
  for (const launcher of new Set([shell.shell, child.command])) {
    if (executable === launcher) {
      continue;
    }
    const snapshot = await snapshotFileOperandAtPath({ argvIndex: 0, filePath: launcher });
    if (!snapshot.ok) {
      return undefined;
    }
    operands.push({
      kind: "mutable",
      executable: true,
      literalArgv: true,
      invocationPath: launcher,
      argv: [launcher],
      snapshot: snapshot.snapshot,
    });
  }
  const contentBinding = { commands: binding.commands, operands };
  return {
    command,
    spec,
    binding,
    contentBinding,
    cwdSnapshot: captured.snapshot,
    reviewed,
    revalidate: async () => {
      const drift = await resolveGatewayExecApprovalDrift({
        binding: contentBinding,
        cwdSnapshot: captured.snapshot,
        cwd: spec.cwd,
        env: spec.env,
      });
      if (drift) {
        throw new GatewayLaunchBindingError(drift);
      }
      if (resolveExecLaunchEnv(spec.env, false) !== spec.env) {
        throw new GatewayLaunchBindingError(
          "Gateway launch environment no longer matches the prepared environment",
        );
      }
      if (!isDeepStrictEqual(child, childInvocation())) {
        throw new GatewayLaunchBindingError(
          "Gateway child invocation no longer matches the prepared invocation",
        );
      }
    },
  };
}
