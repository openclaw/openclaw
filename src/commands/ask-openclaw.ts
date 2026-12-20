import { randomUUID } from "node:crypto";
import { requestExitAfterOneShotOutput } from "../cli/one-shot-exit.js";
import { formatErrorMessage } from "../infra/errors.js";
import { withConsoleSubsystemsSuppressed } from "../logging/console.js";
import { defaultRuntime, writeRuntimeJson, type RuntimeEnv } from "../runtime.js";
import type { OnboardOptions } from "./onboard-types.js";

export type AskOpenClawOptions = {
  message?: string;
  json?: boolean;
  interactive?: boolean;
  /**
   * Opens the session with a setup request. "start" runs guided onboarding when inference is not
   * working; "after-setup" is the handoff from that onboarding and fails instead of looping.
   */
  onboarding?: "start" | "after-setup";
};

function onboardingMessage(options: Pick<OnboardOptions, "workspace" | "agentName">): string {
  return [
    "I just set up OpenClaw. Help me finish setting it up.",
    ...(options.workspace ? [`Use the workspace ${options.workspace}.`] : []),
    ...(options.agentName ? [`Name my first agent ${options.agentName}.`] : []),
  ].join(" ");
}

function fail(opts: AskOpenClawOptions, runtime: RuntimeEnv, message: string, extra = {}): void {
  if (opts.json) {
    writeRuntimeJson(runtime, { ok: false, error: message, ...extra });
  } else {
    runtime.error(message);
  }
  if (!requestExitAfterOneShotOutput(runtime, 1)) {
    runtime.exit(1);
  }
}

/**
 * `openclaw setup` once OpenClaw is configured: Ask OpenClaw is an ordinary session on the
 * ambient agent. Without working inference it starts guided onboarding instead.
 */
export async function runAskOpenClaw(
  opts: AskOpenClawOptions = {},
  runtime: RuntimeEnv = defaultRuntime,
  onboardingOptions: Pick<OnboardOptions, "workspace" | "agentName" | "acceptRisk"> = {},
): Promise<void> {
  const message = opts.message?.trim();
  const oneShot = Boolean(opts.json || message || opts.interactive === false);
  if (!oneShot && !(process.stdin.isTTY && process.stdout.isTTY)) {
    runtime.error("OpenClaw needs an interactive TTY. Use --message for one command.");
    runtime.exit(1);
    return;
  }
  const { captureRuntimeConfigAsyncReader } = await import("../config/io.js");
  let inference: Awaited<
    ReturnType<typeof import("../setup-inference/setup-inference.js").verifySetupInference>
  >;
  try {
    await captureRuntimeConfigAsyncReader()();
    const { activateStandaloneSetupSecrets } =
      await import("../setup-inference/standalone-secrets-runtime.js");
    await activateStandaloneSetupSecrets();
    const { verifySetupInference } = await import("../setup-inference/setup-inference.js");
    inference = await withConsoleSubsystemsSuppressed(() => verifySetupInference({ runtime }));
  } catch (error) {
    if (!oneShot) {
      throw error;
    }
    return fail(opts, runtime, formatErrorMessage(error));
  }

  if (!inference.ok) {
    if (oneShot || opts.onboarding === "after-setup") {
      return fail(
        opts,
        runtime,
        `OpenClaw requires working inference: ${inference.error}. Run \`openclaw onboard\` to connect and live-test AI first.`,
        { status: inference.status },
      );
    }
    runtime.log("OpenClaw requires working inference. Starting guided AI setup…");
    const { runGuidedOnboarding } = await import("./onboard-guided.js");
    await runGuidedOnboarding(onboardingOptions, runtime, { handoffMode: "chat" });
    return;
  }

  if (!message && oneShot) {
    const { statusCommand } = await import("./status.command.js");
    await statusCommand({ json: opts.json }, runtime);
    return;
  }
  const { resolveAmbientOwnerAgentId } = await import("../agents/agent-scope-config.js");
  const { resolveAgentEffectiveModelPrimary } = await import("../agents/agent-scope.js");
  const config = await captureRuntimeConfigAsyncReader()();
  const agentId = resolveAmbientOwnerAgentId(config);
  // A verified utility model handles setup tasks only; chats need the agent's primary model.
  if (!resolveAgentEffectiveModelPrimary(config, agentId)) {
    return fail(
      opts,
      runtime,
      "OpenClaw needs a primary model for chats. Run `openclaw models set <provider/model>` or `openclaw onboard`.",
    );
  }
  const sessionKey = `agent:${agentId}:openclaw-${randomUUID()}`;
  const { launchTui, resolveBareRootLaunchTarget } =
    await import("../cli/run-main-launch-target.js");
  const resolved = await resolveBareRootLaunchTarget();
  // Inference was verified above, so pending onboarding still answers through the local agent.
  const target =
    resolved.kind === "onboarding" && !resolved.classic
      ? ({ kind: "tui", local: true } as const)
      : resolved;
  if (target.kind !== "tui") {
    return fail(
      opts,
      runtime,
      "OpenClaw could not reach a Gateway or a local model. Run `openclaw onboard`.",
    );
  }
  if (message) {
    const { agentCliCommand } = await import("./agent-via-gateway.js");
    await agentCliCommand(
      {
        message,
        agent: agentId,
        sessionKey,
        json: opts.json,
        // A stopped local Gateway must not block a one-shot request: answer in this process.
        local: target.local || (target.unreachable && !target.configuredRemote) || undefined,
      },
      runtime,
    );
    requestExitAfterOneShotOutput(runtime);
    return;
  }
  await launchTui(target, {
    session: sessionKey,
    ...(opts.onboarding ? { message: onboardingMessage(onboardingOptions) } : {}),
  });
}
