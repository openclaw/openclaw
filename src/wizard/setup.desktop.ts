import { hostname } from "node:os";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { formatCliCommand } from "../cli/command-format.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { WizardPrompter } from "./prompts.js";
import { readSetupConfigAuthority, writeWizardConfigFile } from "./setup.shared.js";

const provider = "cua-computer";

export type DesktopSetupScope = { signal: AbortSignal; assertCurrent(): void };
export type DesktopSetupRuntime = {
  testGatewayDesktop(options: DesktopSetupScope & { update(message: string): void }): Promise<
    | {
        verified: true;
        sawWindow: boolean;
        clickedField: boolean;
        typed: boolean;
        readBack: boolean;
      }
    | { verified: false; nextStep: string }
  >;
  stopGatewayDesktop(scope: DesktopSetupScope): Promise<void>;
};

async function loadDesktopRuntime() {
  const { loadBundledPluginPublicArtifactModuleSync } =
    await import("../plugins/public-surface-loader.js");
  return loadBundledPluginPublicArtifactModuleSync<DesktopSetupRuntime>({
    dirName: provider,
    artifactBasename: "runtime-api.js",
  });
}

function usesManagedDesktop(config: OpenClawConfig) {
  const desktop = config.desktop?.host;
  return desktop?.enabled && desktop.managed && desktop.port === undefined;
}

async function readDesktopTarget(
  configPath: string,
  enabled: boolean | undefined,
  scope?: DesktopSetupScope,
) {
  const { snapshot, assertCurrent } = await readSetupConfigAuthority();
  const current = snapshot.sourceConfig;
  if (
    !snapshot.valid ||
    snapshot.path !== configPath ||
    current.gateway?.mode === "remote" ||
    current.plugins?.entries?.[provider]?.enabled !== enabled ||
    usesManagedDesktop(current)
  ) {
    return undefined;
  }
  const effects: DesktopSetupScope = {
    signal: scope?.signal ?? new AbortController().signal,
    assertCurrent() {
      scope?.assertCurrent();
      assertCurrent();
    },
  };
  return {
    current,
    effects,
    async save(next: OpenClawConfig) {
      effects.assertCurrent();
      const committed = await writeWizardConfigFile(next, {
        baseSnapshot: snapshot,
        mergeBase: current,
        allowConfigSizeDrop: false,
        writeOptions: { assertConfigPathForWrite: scope?.assertCurrent },
      });
      return committed.nextConfig;
    },
  };
}

export async function setupGatewayDesktop(params: {
  config: OpenClawConfig;
  configPath: string;
  prompter: WizardPrompter;
  agentId?: string;
  manage?: boolean;
  scope?: DesktopSetupScope;
}): Promise<OpenClawConfig> {
  const { config, prompter, manage, scope } = params;
  const enabled = config.plugins?.entries?.[provider]?.enabled;
  const host = terminalText`${hostname()}`;
  const title = `Gateway desktop: ${host}`;
  const resume = formatCliCommand("openclaw configure --section desktop");
  if (config.gateway?.mode === "remote") {
    if (manage) {
      await prompter.note(
        `Run ${resume} on the computer that runs the Gateway, not this client.`,
        "Remote Gateway",
      );
    }
    return config;
  }
  if (!manage && enabled !== undefined) {
    return config;
  }
  if (usesManagedDesktop(config)) {
    if (manage) {
      await prompter.note(
        "This Gateway uses a managed desktop. It has not been switched to your signed-in desktop.",
        title,
      );
    }
    return config;
  }
  await prompter.note(
    [
      `Agents with the computer tool can see private content on ${host}, open apps, click and type, even from chat on another device.`,
      "Setup runs a helper at login. Stay at that computer to approve permissions and let OpenClaw click and type in a temporary test window.",
      `To retry or turn this off later, run ${resume} on ${host}.`,
    ].join("\n"),
    title,
  );
  const choice = await prompter.select({
    message: enabled
      ? "Desktop control is enabled. What would you like to do?"
      : "Allow OpenClaw to see and control this computer?",
    initialValue: "skip",
    options: enabled
      ? [
          { value: "skip", label: "Keep current settings" },
          { value: "test", label: "Check permissions and test again" },
          { value: "off", label: "Turn off Gateway desktop control" },
        ]
      : [
          { value: "skip", label: "Skip for now" },
          { value: "allow", label: `Allow and test on ${host}` },
        ],
  });
  const off = enabled === true && choice === "off";
  if (!off && choice !== (enabled ? "test" : "allow")) {
    return config;
  }
  const target = await readDesktopTarget(params.configPath, enabled, scope);
  if (!target) {
    await prompter.note(`Gateway settings changed. Review them and run ${resume} again.`, title);
    return config;
  }
  const { current, effects, save } = target;
  if (off) {
    const { setPluginEnabledInConfig } = await import("../plugins/toggle-config.js");
    const saved = await save(setPluginEnabledInConfig(current, provider, false));
    let message = "Desktop control is disabled in Gateway settings. OS permissions are unchanged.";
    try {
      const runtime = await loadDesktopRuntime();
      const cleanup = await readDesktopTarget(params.configPath, false, scope);
      if (!cleanup) {
        throw new Error("Desktop settings changed");
      }
      cleanup.effects.assertCurrent();
      await runtime.stopGatewayDesktop(cleanup.effects);
    } catch {
      scope?.assertCurrent();
      message =
        "Desktop control was disabled in settings, but helper shutdown was not confirmed. Check the login helper and restart the Gateway.";
    }
    await prompter.note(message, title);
    return saved;
  }
  const { enablePluginInConfig } = await import("../plugins/enable.js");
  const plugin = enablePluginInConfig(current, provider);
  if (!plugin.enabled) {
    await prompter.note(
      `Desktop control is blocked: ${plugin.reason}. Review the Gateway plugin policy.`,
      title,
    );
    return config;
  }
  const { resolveEffectiveToolPolicy } = await import("../agents/agent-tools.policy.js");
  const { isToolAllowedByPolicies } = await import("../agents/tool-policy-match.js");
  const { mergeAlsoAllowPolicy, resolveToolProfilePolicy } =
    await import("../agents/tool-policy.js");
  const policy = resolveEffectiveToolPolicy({ config: current, agentId: params.agentId });
  if (
    !isToolAllowedByPolicies("computer", [
      policy.globalPolicy,
      policy.agentPolicy,
      mergeAlsoAllowPolicy(resolveToolProfilePolicy(policy.profile), policy.profileAlsoAllow),
    ])
  ) {
    await prompter.note(
      "The agent’s tool policy excludes computer. Review the profile and tool restrictions before retrying. No permissions changed.",
      title,
    );
    return config;
  }
  for (;;) {
    const progress = prompter.progress(`Checking desktop access on ${host}…`);
    let failure: string | undefined;
    try {
      const runtime = await loadDesktopRuntime();
      effects.assertCurrent();
      const result = await runtime.testGatewayDesktop({
        ...effects,
        update: (step) => progress.update(terminalText`${host}: ${step}`),
      });
      if (!result.verified) {
        failure = terminalText`${result.nextStep}` || "The desktop test did not finish.";
      } else if (
        result.verified !== true ||
        result.sawWindow !== true ||
        result.clickedField !== true ||
        result.typed !== true ||
        result.readBack !== true
      ) {
        failure =
          "The test could not verify seeing, clicking, typing and reading back text. Keep the desktop unlocked and retry.";
      }
    } catch {
      effects.assertCurrent();
      failure =
        "Could not run the desktop test. Check the OpenClaw installation and sign in to the graphical desktop.";
    } finally {
      progress.stop();
    }
    effects.assertCurrent();
    if (!failure) {
      const saved = enabled ? config : await save(plugin.config);
      await prompter.note(
        `Desktop test passed on ${host}. Ask an agent with vision and the computer tool to use the Gateway desktop.`,
        title,
      );
      return saved;
    }
    await prompter.note(
      `${failure}\n${enabled ? "Existing settings are unchanged." : "Desktop control was not enabled."}`,
      title,
    );
    if (
      (await prompter.select({
        message: `Retry on ${host}?`,
        initialValue: "skip",
        options: [
          { value: "skip", label: "Finish without another test" },
          { value: "retry", label: "Retry" },
        ],
      })) !== "retry"
    ) {
      return config;
    }
  }
}
