import path from "node:path";
import { restoreTerminalState } from "../../packages/terminal-core/src/restore.js";
import { formatRecoveryCommand } from "../cli/command-format.js";
import type { RuntimeEnv } from "../runtime.js";
import { t } from "../wizard/i18n/index.js";
import { WizardCancelledError } from "../wizard/prompts.js";
import type { OnboardOptions } from "./onboard-types.js";

export { isTerminalInteractive as hasInteractiveOnboardingTty } from "../cli/terminal-interactivity.js";

export function formatNonInteractiveOnboardingCommand(): string {
  return formatRecoveryCommand("openclaw onboard --non-interactive --accept-risk ...");
}

export function formatOnboardingTtyRequired(): string {
  return t("wizard.guided.ttyRequired", { command: formatNonInteractiveOnboardingCommand() });
}

export async function runInteractiveOnboarding(
  action: () => Promise<void>,
  runtime: RuntimeEnv,
): Promise<void> {
  let exitCode: number | null = null;
  try {
    await action();
  } catch (error) {
    if (error instanceof WizardCancelledError) {
      exitCode = 1;
      return;
    }
    throw error;
  } finally {
    restoreTerminalState("setup finish", { resumeStdinIfPaused: false });
    if (exitCode !== null) {
      runtime.exit(exitCode);
    }
  }
}

async function launchHatchTui({
  workspace,
  local,
  agentId,
  sessionKey,
}: Extract<GuidedOnboardingHandoff, { next: "hatch" }>): Promise<void> {
  const [{ launchTuiCli }, { DEFAULT_BOOTSTRAP_FILENAME }, fs, { readActiveGatewayLockIdentity }] =
    await Promise.all([
      import("../tui/tui-launch.js"),
      import("../agents/workspace.js"),
      import("node:fs"),
      import("../infra/gateway-lock.js"),
    ]);
  const hasBootstrap =
    !sessionKey && fs.existsSync(path.join(workspace, DEFAULT_BOOTSTRAP_FILENAME));
  const useLocal = local && !(await readActiveGatewayLockIdentity());
  restoreTerminalState("guided hatch tui", { resumeStdinIfPaused: false });
  try {
    await launchTuiCli({
      ...(useLocal ? { local: true } : {}),
      deliver: false,
      session: sessionKey ?? (agentId ? `agent:${agentId}:main` : undefined),
      ...(hasBootstrap ? { message: t("wizard.finalize.bootstrapHatchMessage") } : {}),
    });
  } finally {
    restoreTerminalState("post guided hatch tui", { resumeStdinIfPaused: false });
  }
}

export type GuidedOnboardingHandoff =
  | { next: "browser" }
  | { next: "foreground-gateway"; agentId?: string; firstRunChat: boolean }
  | { workspace: string; next: "hatch"; local: boolean; agentId?: string; sessionKey?: string }
  | { workspace: string; next: "chat"; agentName?: string };

export type GuidedOnboardingHandoffDeps = {
  onForegroundGatewayReady?: () => Promise<void>;
  runSystemAgentChat?: (
    workspace: string,
    runtime: RuntimeEnv,
    acceptRisk: boolean,
    agentName?: string,
  ) => Promise<void>;
};

export async function runGuidedOnboardingHandoff(
  handoff: GuidedOnboardingHandoff | null,
  opts: OnboardOptions,
  runtime: RuntimeEnv,
  deps: GuidedOnboardingHandoffDeps,
): Promise<void> {
  if (!handoff) {
    return;
  }
  if (handoff.next === "foreground-gateway") {
    const { runQuickstartForegroundGateway } = await import("./onboard-quickstart-host.js");
    await runQuickstartForegroundGateway({
      runtime,
      firstRunChat: handoff.firstRunChat,
      ...(deps.onForegroundGatewayReady ? { onReady: deps.onForegroundGatewayReady } : {}),
      ...(handoff.agentId ? { agentId: handoff.agentId } : {}),
      ...(opts.suppressGatewayTokenOutput ? { suppressTokenOutput: true } : {}),
    });
    return;
  }
  if (handoff.next === "hatch") {
    await launchHatchTui(handoff);
    return;
  }
  if (handoff.next === "browser") {
    return;
  }
  if (deps.runSystemAgentChat) {
    await deps.runSystemAgentChat(handoff.workspace, runtime, true, handoff.agentName);
  } else {
    const { runConversationalOnboarding } = await import("./onboard-interactive.js");
    await runConversationalOnboarding(
      {
        workspace: handoff.workspace,
        ...(handoff.agentName ? { agentName: handoff.agentName } : {}),
        acceptRisk: true,
      },
      runtime,
    );
  }
}
