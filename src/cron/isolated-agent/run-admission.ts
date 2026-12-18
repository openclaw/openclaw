import { AgentHarnessPreflightError } from "../../agents/harness/errors.js";
import { resolvePreparedSandboxRuntimeStatus } from "../../agents/sandbox/runtime-status.js";
import type { CronRuntimeAuthority } from "../runtime-authority.js";

export function resolveCliChildAbortSignal(
  runSignal: AbortSignal | undefined,
  parentSignal: AbortSignal | undefined,
): AbortSignal | undefined {
  if (!parentSignal) {
    return runSignal;
  }
  return runSignal ? AbortSignal.any([runSignal, parentSignal]) : parentSignal;
}

export function assertCronRuntimeAuthorityCandidate(params: {
  authority?: CronRuntimeAuthority;
  candidateRuntime: string;
  cliExecution: boolean;
}): void {
  const authority = params.authority;
  if (!authority) {
    return;
  }
  if (params.candidateRuntime !== authority.runtimeId || params.cliExecution) {
    throw new AgentHarnessPreflightError(
      `This automation carries ${authority.namespace} authority captured for the ${authority.runtimeId} runtime, but the selected execution runtime is ${params.candidateRuntime}. Restore that runtime and auth profile, or explicitly replace the automation's toolsAllow cap from an authenticated creator turn.`,
      {
        userMessage:
          "This automation needs its original connection and permissions. Ask its owner to restore the original connection or review and authorize the automation again.",
      },
    );
  }
}

export type CronSandboxPlacement = {
  sessionSandboxRequired?: boolean | undefined;
  sessionSandboxed: boolean;
};

export function resolveCronSandboxPlacement(
  params: Parameters<typeof resolvePreparedSandboxRuntimeStatus>[0] & {
    inheritedSandbox?: "required";
  },
): CronSandboxPlacement {
  const { inheritedSandbox, ...statusParams } = params;
  const status = resolvePreparedSandboxRuntimeStatus(statusParams);
  return {
    sessionSandboxRequired: status.sandboxRequired || inheritedSandbox === "required",
    sessionSandboxed: status.sandboxed,
  };
}

export function assertCronCandidateSandboxPlacement(params: {
  sessionSandboxRequired?: boolean | undefined;
  sessionSandboxed: boolean;
  cliExecution: boolean;
  executionProvider: string;
}): void {
  if (!params.cliExecution) {
    return;
  }
  if (!params.sessionSandboxed && !params.sessionSandboxRequired) {
    return;
  }
  throw new AgentHarnessPreflightError(
    `This automation belongs to a sandboxed session, but resolved execution provider ${params.executionProvider} runs on the host and cannot honor the sandbox. Override agents.entries.<id>.subagents.model, agents.defaults.subagents.model, or the automation payload model with an API-backed provider (and clear any pinned CLI runtime override), or change the agent's sandbox policy explicitly.`,
    {
      userMessage:
        "This automation needs a model that supports its sandbox. Edit the automation to select an API-backed model that supports the sandbox.",
    },
  );
}
