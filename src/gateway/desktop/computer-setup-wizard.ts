import type { DesktopAction } from "../../../packages/gateway-protocol/src/schema/computer.js";
import {
  listAgentIds,
  tryResolveAmbientOwnerAgentId,
  tryResolveLegacyCompatibilityAgentId,
} from "../../agents/agent-scope-config.js";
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
    const prompts = desktopPrompter(prompter, scope.signal);
    await setupGatewayDesktop({
      config,
      configPath: snapshot.path,
      manage: true,
      scope,
      action,
      prompter: prompts,
      resolveAgentId: async (current) => {
        const owner =
          current.agents?.ownership === "explicit"
            ? tryResolveAmbientOwnerAgentId(current)
            : tryResolveLegacyCompatibilityAgentId(current);
        if (owner) {
          return owner;
        }
        const ids = listAgentIds(current);
        if (ids.length <= 1) {
          return ids[0];
        }
        const choice = await prompts.select({
          message:
            "Which agent should OpenClaw check for desktop readiness? This choice does not limit desktop approval to that agent.",
          initialValue: "skip",
          options: [
            { value: "skip", label: "Skip for now" },
            ...ids.map((id) => ({ value: `agent:${id}`, label: id })),
          ],
        });
        return ids.find((id) => choice === `agent:${id}`) ?? null;
      },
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
