import type { DesktopAction } from "../../../packages/gateway-protocol/src/schema/computer.js";
import { resolveOnboardingSetupTarget } from "../../commands/onboard-agent-target.js";
import { desktopPrompter } from "../../wizard/desktop-prompter.js";
import { WizardCancelledError, type WizardPrompter } from "../../wizard/prompts.js";
import { setupGatewayDesktop, type DesktopSetupScope } from "../../wizard/setup.desktop.js";
import { readSetupConfigAuthority } from "../../wizard/setup.shared.js";
import type { GatewayComputerService } from "./computer-service.js";

export async function runGatewayDesktopWizard(
  action: DesktopAction,
  service: GatewayComputerService,
  prompter: WizardPrompter,
  scope: DesktopSetupScope,
) {
  try {
    scope.assertCurrent();
    const { snapshot } = await readSetupConfigAuthority();
    scope.assertCurrent();
    if (!snapshot.valid) {
      throw new Error("Invalid Gateway settings");
    }
    const config = snapshot.sourceConfig;
    await setupGatewayDesktop({
      config,
      configPath: snapshot.path,
      manage: true,
      scope,
      action,
      prompter: desktopPrompter(prompter, scope.signal),
      resolveAgentId: async () => resolveOnboardingSetupTarget(config).agentId,
      onTest: (target, test) => service.desktopTests.record(target, snapshot.path, test),
    });
  } catch (error) {
    if (error instanceof WizardCancelledError) {
      throw error;
    }
    throw new Error(
      scope.signal.aborted
        ? "Desktop setup stopped. Refresh desktop status."
        : "Desktop setup could not complete. Check the Gateway settings and refresh desktop status.",
      { cause: error },
    );
  }
}
