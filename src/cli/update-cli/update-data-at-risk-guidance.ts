import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveGatewayService, type GatewayService } from "../../daemon/service.js";
import {
  verifyUpdateStateConsistency,
  type UpdateStateVerification,
} from "../../infra/update-data-at-risk.js";
import {
  dataAtRiskVerifiedStep,
  listUnverifiedDataAtRisk,
} from "../../infra/update-run-data-at-risk.js";
import { listUpdateRunsAsync, recordUpdateRunStep } from "../../infra/update-run-ledger.js";
import { defaultRuntime } from "../../runtime.js";
import { formatCliCommand } from "../command-format.js";
import { confirmGatewayReachable } from "../daemon-cli/restart-health-probe.js";
import {
  readGatewayServiceStateForUpdate,
  resolveUpdatedGatewayRestartPort,
} from "./update-command-service-plan.js";

export type ObservedGateway = { running?: boolean; version?: string };

export async function observeGatewayForGuidance(params: {
  service: GatewayService;
  env: NodeJS.ProcessEnv;
  config?: OpenClawConfig;
  timeoutMs?: number;
}): Promise<ObservedGateway> {
  try {
    const state = await readGatewayServiceStateForUpdate(
      params.service,
      params.env,
      params.timeoutMs,
    );
    if (!state.running) {
      return state.runtime?.status === "stopped" ? { running: false } : {};
    }
    const port = await resolveUpdatedGatewayRestartPort({
      config: params.config,
      serviceEnv: state.env,
      serviceCommand: state.command,
    });
    const reachability = await confirmGatewayReachable({
      port,
      config: params.config,
      env: state.env,
      timeoutMs: Math.min(
        params.timeoutMs ?? Infinity,
        resolveTimeoutMs("cli.update-data-at-risk-guidance", 3_000, params.config, params.env),
      ),
    }).catch(() => undefined);
    return { running: true, version: reachability?.gatewayVersion ?? undefined };
  } catch {
    return {};
  }
}

function describeGateway(gateway: ObservedGateway): string {
  if (gateway.running === true) {
    return gateway.version
      ? `The Gateway is running and serving OpenClaw ${gateway.version}.`
      : "The Gateway is running.";
  }
  return gateway.running === false
    ? "The Gateway is stopped."
    : "The Gateway state could not be read.";
}

type Marks = readonly { runId: string; mark: string }[];

function describeMarks(marks: Marks): string {
  const [newest] = marks;
  const earlier = marks.length - 1;
  return `Update ${newest?.runId} recorded data at risk (${newest?.mark})${earlier ? ` and ${earlier} earlier update${earlier === 1 ? "" : "s"} did too` : ""}`;
}

export function formatDataAtRiskResolved(params: {
  marks: Marks;
  verification: Extract<UpdateStateVerification, { status: "consistent" }>;
}): string {
  return `${describeMarks(params.marks)}; verification found the ${params.verification.detail}, so ${params.marks.length === 1 ? "that mark is" : "those marks are"} resolved.`;
}

export function formatDataAtRiskNextSteps(
  verification: Exclude<UpdateStateVerification, { status: "consistent" }>,
  env: NodeJS.ProcessEnv,
): string {
  return `Run \`${formatCliCommand("openclaw triage", env)}\` for an agent with the recorded facts, or by hand: ${verification.nextAction}`;
}

export function formatDataAtRiskRefusal(params: {
  marks: Marks;
  verification: Exclude<UpdateStateVerification, { status: "consistent" }>;
  gateway: ObservedGateway;
  outcome: string;
}): string {
  const { verification } = params;
  const finding =
    verification.status === "unverifiable"
      ? `Could not verify: ${verification.detail}.`
      : `Found: ${verification.detail}.`;
  return `${describeMarks(params.marks)}. ${describeGateway(params.gateway)} ${params.outcome} ${finding}`;
}

export async function verifyRecordedDataAtRiskBeforeUpdate(
  env: NodeJS.ProcessEnv,
  timeoutMs: number | undefined,
): Promise<((runId: string) => void) | undefined> {
  const marks = listUnverifiedDataAtRisk(
    await listUpdateRunsAsync({ limit: 100 }, { env }, { current: true }),
  );
  if (marks.length === 0) {
    return undefined;
  }
  const verification = await verifyUpdateStateConsistency({
    env,
    formatCommand: (command) => formatCliCommand(command, env),
    marks,
  });
  if (verification.status === "consistent") {
    const detail = formatDataAtRiskResolved({ marks, verification });
    defaultRuntime.error(detail);
    return (runId) => {
      for (const marked of marks) {
        recordUpdateRunStep(
          runId,
          {
            step: dataAtRiskVerifiedStep(marked.runId),
            status: "completed",
            endedAtMs: Date.now(),
            detail,
          },
          { env },
        );
      }
    };
  }
  const continues =
    !verification.leftoversUnchecked &&
    (verification.status === "unverifiable" || verification.newerState === true);
  const refusal = formatDataAtRiskRefusal({
    marks,
    verification,
    gateway: await observeGatewayForGuidance({ service: resolveGatewayService(), env, timeoutMs }),
    outcome: continues
      ? "The update continues; its own checks still guard activation."
      : `The update changed nothing. ${formatDataAtRiskNextSteps(verification, env)}`,
  });
  if (continues) {
    defaultRuntime.error(`Warning: ${refusal}`);
    return undefined;
  }
  return (runId) => {
    recordUpdateRunStep(
      runId,
      {
        step: "data-at-risk verification",
        status: "failed",
        endedAtMs: Date.now(),
        detail: refusal,
      },
      { env },
    );
    throw new Error(refusal);
  };
}
