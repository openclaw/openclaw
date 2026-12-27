import type { SystemAgentSetupActivateResult } from "../../../packages/gateway-protocol/src/index.js";
import { sanitizeTerminalText } from "../../../packages/terminal-core/src/safe-text.js";
import { resolveAgentEffectiveModelPrimary } from "../../agents/agent-scope.js";
import { splitTrailingAuthProfile } from "../../agents/model-ref-profile.js";
import { formatRecoveryCommand } from "../../cli/command-format.js";
import { requireSelectedConfigOwner } from "../../cli/config-cli-owner-patch.js";
import { throwExpectedCliError } from "../../cli/expected-cli-error.js";
import type { OwnerRequest } from "../../cli/local-state-owner.js";
import { readConfigFileSnapshot } from "../../config/config.js";
import {
  createInvalidConfigError,
  formatInvalidConfigDetails,
} from "../../config/io.invalid-config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { callGateway } from "../../gateway/call.js";
import type { RuntimeEnv } from "../../runtime.js";
import { toSavedAuthSetupKind } from "../../system-agent/setup-inference-core.js";
import { activateSetupInference } from "../../system-agent/setup-inference.js";
import { refreshRunningGatewayAuthState } from "./auth-refresh.js";
import { loadValidConfigSnapshotOrThrow, resolveModelsTargetAgent } from "./shared.js";

export async function activateSavedSignInOnGateway(
  opts: { profileId: string; agent?: string },
  runtime: RuntimeEnv,
  requestOwner: OwnerRequest,
): Promise<void> {
  await requireSelectedConfigOwner(requestOwner, process.env);
  const snapshot = await readConfigFileSnapshot({
    observe: false,
    isolateEnv: true,
    skipPluginValidation: true,
  });
  if (!snapshot.valid) {
    throw createInvalidConfigError(snapshot.path, formatInvalidConfigDetails(snapshot.issues));
  }
  const { agentId } = resolveModelsTargetAgent(snapshot.runtimeConfig, opts.agent, {
    kind: "mutation",
  });
  if (snapshot.runtimeConfig.gateway?.reload?.mode === "off") {
    throwExpectedCliError(
      `Automatic reload is off (gateway.reload.mode=off), so the running Gateway cannot apply this sign-in. Nothing was changed. Run ${formatRecoveryCommand("openclaw gateway stop")}, activate the sign-in again, then run ${formatRecoveryCommand("openclaw gateway start")}.`,
    );
  }
  const result = await requestOwner<SystemAgentSetupActivateResult>("openclaw.setup.activate", {
    kind: toSavedAuthSetupKind(opts.profileId.trim()),
    agentId,
    activationConfirmed: true,
  });
  if (!result.ok) {
    throw new Error(sanitizeTerminalText(result.error ?? "Could not activate the saved sign-in."));
  }
  for (const line of result.lines ?? []) {
    runtime.log(sanitizeTerminalText(line));
  }
  reportActivation(runtime, agentId, opts.profileId, !result.gatewayRestartRequired);
}

function reportActivation(
  runtime: RuntimeEnv,
  agentId: string,
  profileId: string,
  applied: boolean,
): void {
  runtime.log(
    applied
      ? `Saved sign-in activated for ${agentId}: ${profileId}`
      : `Sign-in verified and saved. The running connection could not be confirmed. Run \`${formatRecoveryCommand("openclaw gateway restart")}\` to apply the saved settings.`,
  );
}

export async function modelsAuthActivateCommand(
  opts: { profileId: string; agent?: string },
  runtime: RuntimeEnv,
): Promise<void> {
  const { runtimeConfig } = await loadValidConfigSnapshotOrThrow();
  const { agentId } = resolveModelsTargetAgent(runtimeConfig, opts.agent, { kind: "mutation" });
  const result = await activateSetupInference({
    kind: toSavedAuthSetupKind(opts.profileId.trim()),
    agentId,
    surface: "cli",
    activationConfirmed: true,
    runtime,
  });
  if (!result.ok) {
    throw new Error(result.error);
  }
  const refreshed = await refreshRunningGatewayAuthState(agentId, "update", runtime);
  for (const line of result.lines) {
    runtime.log(line);
  }
  let applied = false;
  if (refreshed === "refreshed") {
    try {
      const current = await callGateway<{
        config: OpenClawConfig;
        configRevisionHash: string;
        appliedConfigHash: string | null;
      }>({
        method: "config.get",
        params: {},
        timeoutMs: 3000,
        requireLocalBackendSharedAuth: true,
      });
      applied =
        current.configRevisionHash === current.appliedConfigHash &&
        splitTrailingAuthProfile(resolveAgentEffectiveModelPrimary(current.config, agentId) ?? "")
          .profile === opts.profileId.trim();
    } catch {}
  }
  reportActivation(runtime, agentId, opts.profileId, applied);
}
