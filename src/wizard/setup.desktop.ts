import { hostname } from "node:os";
import type {
  DesktopAction,
  DesktopPermissionId,
  DesktopTestResult,
} from "../../packages/gateway-protocol/src/schema/computer.js";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import type { ModelRef } from "../agents/model-ref-shared.js";
import { assertConfigWriteAllowedInCurrentMode } from "../config/config-write-guard.js";
import { resolveIsConfigReadOnly } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatUserCliCommand } from "../daemon/durable-service-entrypoint.js";
import { hasManagedComputerOverride } from "../gateway/desktop/computer-target.js";
import type { ComputerUseCapabilityDescriptor } from "../plugins/computer-use-contract.js";
import { pluginEnablementBlockReason } from "../plugins/config-state.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import type { WizardPrompter } from "./prompts.js";
import type { DesktopCommitOutcome } from "./session.js";
import { readSetupConfigAuthority, writeWizardConfigFile } from "./setup.shared.js";

const provider = "cua-computer";

export type DesktopSetupScope = {
  enterDesktopPrompts?: () => Disposable;
  onTest?: (target: OpenClawConfig, path: string, result: DesktopTestResult) => void;
  canOffer?: () => boolean;
  signal: AbortSignal;
  assertCurrent: () => void;
  onApprovalChanged?: (configPath: string) => void;
  onDesktopCommit?: (
    result: Promise<boolean | undefined>,
    outcome: DesktopCommitOutcome,
    recovery: string,
    notice?: string,
  ) => void;
};
const permissionGuidance: Record<DesktopPermissionId, string> = {
  accessibility:
    "On the Gateway Mac, open System Settings → Privacy & Security → Accessibility and turn on OpenClaw Gateway Desktop.",
  eventPosting:
    "On the Gateway Mac, open System Settings → Privacy & Security → Accessibility and give OpenClaw Gateway Desktop full access for mouse and keyboard control (Event Posting).",
  screenRecording:
    "On the Gateway Mac, open System Settings → Privacy & Security → Screen & System Audio Recording (Screen Recording on older Macs) and turn on OpenClaw Gateway Desktop.",
};
const checkGuidance = new Map([
  ["provider", "Check that the bundled computer provider is installed and available."],
  ["unsupported", "The driver cannot target the test field safely. Update OpenClaw and retry."],
  [
    "window",
    "Unlock the desktop and keep the test window visible. On Linux install Python 3 with ctypes and GTK 3, and enable the desktop session's AT-SPI accessibility service.",
  ],
  [
    "capture",
    "Allow screen capture and accessibility access to the test window. When you retry, keep the test window visible on the primary display. On Linux check the desktop session’s AT-SPI accessibility service.",
  ],
  ["click", "Allow pointer input and keep the test window active."],
  ["focus", "The test field did not receive focus. Keep the desktop unlocked and retry."],
  ["type", "Check text input and accessibility permissions and retry."],
  [
    "readback",
    "OpenClaw could not verify the entered text. Keep the test window active and retry.",
  ],
  ["cleanup", "The test did not close cleanly. Close the test window before retrying."],
  ["timeout", "The test timed out. Unlock the desktop and retry."],
  ["cancelled", "The test was interrupted. Check the desktop session and retry."],
]);

async function usesBundledMcp(config: OpenClawConfig, agentId: string, model?: ModelRef) {
  if (!model) {
    return false;
  }
  const { resolveCliRuntimeExecutionProvider } = await import("../agents/model-runtime-aliases.js");
  const runtime = resolveCliRuntimeExecutionProvider({
    cfg: config,
    agentId,
    provider: model.provider,
    modelId: model.model,
  });
  if (!runtime) {
    return false;
  }
  const { resolveCliBackendConfig } = await import("../agents/cli-backends.js");
  return resolveCliBackendConfig(runtime, config, { agentId })?.bundleMcp === true;
}

async function gatewayAllowsComputer(
  config: OpenClawConfig,
  bundledMcp: boolean,
  checked?: ComputerUseCapabilityDescriptor,
) {
  if (!checked && !config.tools?.gatewayPolicy) {
    return true;
  }
  const { applyGatewayToolPolicy, isGatewayToolAllowedWithoutAction } =
    await import("../agents/gateway-tool-policy.js");
  if (config.tools?.gatewayPolicy && isGatewayToolAllowedWithoutAction("computer", config)) {
    return false;
  }
  const { availableComputerActions, COMPUTER_TOOL_ACTIONS, createComputerToolSchema } =
    await import("../agents/tools/computer-tool-schema.js");
  const actions = availableComputerActions(
    checked?.actions ??
      (await import("../plugins/computer-use-contract.js")).COMPUTER_USE_V2_ACTION_NAMES,
    !bundledMcp,
  );
  const { canStartCuaExecution } = await import("../agents/tools/computer-tool-request.js");
  const starters = actions.filter(canStartCuaExecution);
  const allows = (candidates: typeof actions, allowTakeControl: boolean) => {
    const parameters = createComputerToolSchema(candidates, "paired", allowTakeControl);
    return applyGatewayToolPolicy([{ name: "computer", parameters }], config).length > 0;
  };
  return (
    (!bundledMcp || checked !== undefined || allows(COMPUTER_TOOL_ACTIONS, true)) &&
    starters.length > 0 &&
    allows(starters, config.desktop?.host?.enabled === true)
  );
}

async function resolveDesktopModel(cfg: OpenClawConfig, agentId: string) {
  const { resolveDefaultModelForAgent } = await import("../agents/model-selection-config.js");
  const primary = resolveDefaultModelForAgent({ cfg, agentId });
  if (!primary) {
    return { issue: terminalText`No model is configured for ${agentId}.` };
  }
  const { resolveAgentWorkspaceDir } = await import("../agents/agent-scope.js");
  const workspaceDir = resolveAgentWorkspaceDir(cfg, agentId);
  const { loadManifestModelCatalog } = await import("../agents/model-catalog.js");
  const { createModelVisibilityPolicy, RUNTIME_MODEL_VISIBILITY_NORMALIZATION } =
    await import("../agents/model-visibility-policy.js");
  const visibility = createModelVisibilityPolicy({
    cfg,
    agentId,
    defaultProvider: primary.provider,
    defaultModel: primary,
    catalog: loadManifestModelCatalog({ config: cfg, workspaceDir }),
    ...RUNTIME_MODEL_VISIBILITY_NORMALIZATION,
  });
  const { ToolAuthorizationError } = await import("../agents/tool-input-error.js");
  let model;
  try {
    model = visibility.resolveSelection({ ...primary, routeResolution: "resolved" });
  } catch (error) {
    if (!(error instanceof ToolAuthorizationError)) {
      throw error;
    }
  }
  if (!model) {
    return {
      issue: terminalText`The model for ${agentId} is blocked by modelPolicy.allow and no allowed fallback was selected.`,
    };
  }
  const { resolveStaticToolInventoryRuntimeModelContext } =
    await import("../agents/tools-effective-inventory.js");
  const { runtimeModel } = resolveStaticToolInventoryRuntimeModelContext({
    cfg,
    agentId,
    workspaceDir,
    modelProvider: model.provider,
    modelId: model.model,
  });
  const { findModelInCatalog, modelSupportsInput } =
    await import("../agents/model-catalog-lookup.js");
  const { supportsModelTools } = await import("../agents/model-tool-support.js");
  const capabilities =
    runtimeModel ?? findModelInCatalog(visibility.catalog, model.provider, model.model);
  const selected = terminalText`${agentId}’s model (${model.provider}/${model.model})`;
  if (!capabilities || !modelSupportsInput(capabilities, "image")) {
    return {
      model,
      issue: capabilities?.input
        ? `${selected} does not support image input.`
        : `OpenClaw could not verify image input for ${selected}.`,
    };
  }
  return {
    model,
    issue: !supportsModelTools(capabilities) ? `${selected} does not support tools.` : undefined,
  };
}

async function readDesktopTarget(
  configPath: string,
  config: OpenClawConfig,
  recovery: string,
  scope?: DesktopSetupScope,
) {
  const { snapshot, assertCurrent } = await readSetupConfigAuthority();
  const current = snapshot.sourceConfig;
  if (
    !snapshot.valid ||
    snapshot.path !== configPath ||
    current.gateway?.mode === "remote" ||
    current.plugins?.entries?.[provider]?.enabled !==
      config.plugins?.entries?.[provider]?.enabled ||
    current.desktop?.computer !== config.desktop?.computer ||
    hasManagedComputerOverride(current) !== hasManagedComputerOverride(config)
  ) {
    return undefined;
  }
  const signal = scope?.signal ?? getAsyncWorkSignal() ?? new AbortController().signal;
  const assertSetupCurrent = () => {
    signal.throwIfAborted();
    scope?.assertCurrent();
  };
  const effects: DesktopSetupScope = {
    signal,
    assertCurrent() {
      assertSetupCurrent();
      assertCurrent();
    },
  };
  let receipt: Promise<boolean | undefined> | undefined;
  return {
    current,
    effects,
    approvalCommitted: () => receipt,
    save: async (next: OpenClawConfig, binding: string | null, cleanupOnly = false) => {
      const { saveComputerConsent } = await import("../gateway/desktop/computer-consent.js");
      let published: Awaited<ReturnType<typeof writeWizardConfigFile>> | undefined;
      const saved = await saveComputerConsent(
        configPath,
        binding,
        {
          signal,
          assertCurrent: assertSetupCurrent,
          onCommitting: (result) => {
            receipt = result;
            void result.then((committed) => {
              if (committed !== false) {
                scope?.onApprovalChanged?.(configPath);
              }
            });
            if (binding !== null) {
              scope?.onDesktopCommit?.(result, "saved", recovery);
            } else if (cleanupOnly) {
              scope?.onDesktopCommit?.(
                result,
                current.desktop?.computer === "off" ? "off" : "cleared",
                recovery,
                desktopOffNotice(current, true),
              );
            }
          },
        },
        async (computer, beforeCommit) => {
          effects.assertCurrent();
          if (computer === "off" && cleanupOnly) {
            await beforeCommit?.();
            return current;
          }
          const off =
            computer === "off" && scope?.onDesktopCommit
              ? createDeferredCore<boolean | undefined>()
              : undefined;
          const incomplete = () => off?.resolve(undefined);
          let unsubscribe: (() => void) | undefined;
          try {
            const committed = await writeWizardConfigFile(
              { ...next, desktop: { ...current.desktop, computer } },
              {
                baseSnapshot: snapshot,
                mergeBase: current,
                allowConfigSizeDrop: false,
                writeOptions: {
                  assertConfigPathForWrite: assertSetupCurrent,
                  beforeCommit: off
                    ? async () => {
                        const { registerRuntimeConfigWriteListener } =
                          await import("../config/runtime-snapshot.js");
                        assertSetupCurrent();
                        signal.addEventListener("abort", incomplete, { once: true });
                        scope?.onDesktopCommit?.(
                          off.promise,
                          "off",
                          recovery,
                          desktopOffNotice(next),
                        );
                        await beforeCommit?.();
                        assertSetupCurrent();
                        unsubscribe = registerRuntimeConfigWriteListener((event) => {
                          if (
                            event.configPath === configPath &&
                            event.sourceConfig.desktop?.computer === "off"
                          ) {
                            off.resolve(true);
                          }
                        });
                      }
                    : beforeCommit,
                },
              },
            );
            published = committed;
            if (committed.nextConfig.desktop?.computer === "off") {
              off?.resolve(true);
            }
            return committed.nextConfig;
          } finally {
            unsubscribe?.();
            signal.removeEventListener("abort", incomplete);
            incomplete();
          }
        },
      ).catch(async (error: unknown) => {
        if (
          binding !== null &&
          published?.persistedHash &&
          (!receipt || (await receipt) === false)
        ) {
          const latest = await readSetupConfigAuthority();
          if (
            latest.snapshot.valid &&
            latest.snapshot.path === configPath &&
            latest.snapshot.hash === published.persistedHash
          ) {
            await writeWizardConfigFile(current, {
              baseSnapshot: latest.snapshot,
              baseHash: published.persistedHash,
              mergeBase: published.persistedSourceConfig ?? published.nextConfig,
              allowConfigSizeDrop: true,
            });
          }
        }
        throw error;
      });
      assertSetupCurrent();
      return saved;
    },
  };
}

function desktopOffNotice(saved: OpenClawConfig, retryOff = false) {
  return [
    retryOff
      ? "Cleared the previous desktop approval. The saved setting is Off."
      : "Saved Gateway desktop control as Off.",
    saved.gateway?.reload?.mode === "off"
      ? "Automatic reload is off. Restart the Gateway to stop desktop control."
      : "A running Gateway may still have access until it reloads these settings.",
    "Cloud and paired computers are unchanged. OS permissions are unchanged.",
  ].join(" ");
}

export async function setupGatewayDesktop(params: {
  config: OpenClawConfig;
  configPath: string;
  prompter: WizardPrompter;
  agentId?: string;
  resolveAgentId?: (current: OpenClawConfig) => Promise<string | null | undefined>;
  manage?: boolean;
  action?: DesktopAction;
  scope?: DesktopSetupScope;
}): Promise<OpenClawConfig> {
  const { config, prompter, manage, scope } = params;
  const enabled = config.plugins?.entries?.[provider]?.enabled;
  const selection = config.desktop?.computer;
  const host = terminalText`${hostname()}`;
  const title = `Gateway desktop: ${host}`;
  const resume = params.action
    ? "Settings → Gateway → Computer Control"
    : await formatUserCliCommand("configure --section desktop");
  if (config.gateway?.mode === "remote") {
    if (manage) {
      await prompter.note(
        `Run ${resume} on the computer that runs the Gateway, not this client.`,
        "Remote Gateway",
      );
    }
    return config;
  }
  const blocked = pluginEnablementBlockReason(config.plugins, provider);
  if (!manage && (enabled !== undefined || selection || blocked)) {
    return config;
  }
  using _ = scope?.enterDesktopPrompts?.();
  const managed = hasManagedComputerOverride(config);
  const manual = Boolean(process.env.OPENCLAW_CUA_DRIVER_ENDPOINT);
  const managedOnly = managed && (!selection || selection === "off");
  let retryOff = false;
  if (manage && (selection === "off" || (!selection && (manual || managed || enabled !== true)))) {
    const { hasStoredComputerConsent } = await import("../gateway/desktop/computer-consent.js");
    retryOff = await hasStoredComputerConsent(params.configPath);
  }
  const canTurnOff =
    retryOff || (selection !== "off" && (enabled === true || selection !== undefined));
  const revocationOnly = manual || managedOnly || (blocked && !params.action);
  if (manual) {
    await prompter.note(
      "A manual driver is configured. Clearing local approval does not stop the external driver.",
      title,
    );
    if (
      !manage ||
      (params.action && params.action !== "off") ||
      (!retryOff && (!selection || selection === "off"))
    ) {
      return config;
    }
  } else if (managedOnly) {
    if (manage) {
      await prompter.note(
        "This Gateway uses a managed desktop. It has not been switched to your signed-in desktop.",
        title,
      );
    }
    if (!retryOff) {
      return config;
    }
  } else if (blocked && !params.action) {
    await prompter.note(`Desktop control: ${blocked}. Review the Gateway plugin policy.`, title);
    if (!canTurnOff) {
      return config;
    }
  } else if (params.action === "off") {
    const effect = retryOff
      ? `This will clear the previous desktop approval for this Gateway profile on ${host}.`
      : `Turning off desktop control will revoke this Gateway profile’s access to the desktop on ${host}.`;
    await prompter.note(`${effect} No new system permissions are needed.`, title);
  } else {
    await prompter.note(
      [
        `Agents with the computer tool can see private content on ${host}, open apps, click and type, even from chat on another device.`,
        "OpenClaw starts a helper when needed. Stay at that computer to approve permissions and let OpenClaw click and enter text in a temporary test window.",
        params.action
          ? "You can retry or turn off access in Settings → Gateway → Computer Control."
          : `To retry or turn this off later, run ${resume} on ${host}.`,
      ].join("\n"),
      title,
    );
  }
  const managing = enabled && selection !== "off";
  const offOption = {
    value: "off",
    label: manual
      ? "Revoke local desktop access"
      : retryOff
        ? "Finish clearing the previous desktop approval"
        : "Turn off Gateway desktop control",
  };
  const requested = params.action;
  if (requested === "off" && !canTurnOff) {
    await prompter.note("No local desktop approval needs clearing.", title);
    return config;
  }
  const requestedChoice = requested === "setup" ? "allow" : requested;
  const choice = requested
    ? await prompter.select({
        message:
          requested === "off"
            ? manual || retryOff
              ? "Clear the previous approval for this computer’s signed-in desktop?"
              : "Turn off Gateway desktop control on this computer?"
            : requested === "repair"
              ? "Repair the signed desktop helper and test access? The previous helper will be kept."
              : requested === "test"
                ? "Test the saved desktop approval?"
                : "Allow OpenClaw to see and control this computer?",
        initialValue: "skip",
        options: [
          { value: "skip", label: "Skip for now" },
          requested === "off"
            ? offOption
            : {
                value: requestedChoice,
                label:
                  requested === "repair"
                    ? "Repair and test"
                    : requested === "test"
                      ? "Test desktop access"
                      : `Allow and test on ${host}`,
              },
        ],
      })
    : await prompter.select({
        message:
          manual || managedOnly
            ? "Clear the previous approval for this computer’s signed-in desktop?"
            : managing
              ? "How should this Gateway use the signed-in desktop?"
              : "Allow OpenClaw to see and control this computer?",
        initialValue: "skip",
        options: revocationOnly
          ? [{ value: "skip", label: "Keep current settings" }, offOption]
          : managing
            ? [
                { value: "skip", label: "Keep current settings" },
                { value: "test", label: `Allow and test the signed-in desktop on ${host}` },
                offOption,
              ]
            : [
                { value: "skip", label: "Skip for now" },
                { value: "allow", label: `Allow and test on ${host}` },
                ...(canTurnOff ? [offOption] : []),
              ],
      });
  if (requested && choice !== requestedChoice) {
    return config;
  }
  const off = choice === "off" && canTurnOff;
  if (!off && (revocationOnly || (!requested && choice !== (managing ? "test" : "allow")))) {
    return config;
  }
  const target = await readDesktopTarget(params.configPath, config, resume, scope);
  if (!target) {
    await prompter.note(`Gateway settings changed. Review them and run ${resume} again.`, title);
    return config;
  }
  const { current, effects, save } = target;
  const recordTest = (result: Omit<DesktopTestResult, "atMs">, tested = current) =>
    scope?.onTest?.(tested, params.configPath, { ...result, atMs: Date.now() });
  if (off) {
    const saved = await save(current, null, retryOff);
    if (manual) {
      await prompter.note(
        "Cleared the previous local approval. The external driver is unchanged.",
        title,
      );
      return saved;
    }
    if (retryOff && !selection && !managed) {
      await prompter.note("Cleared the previous desktop approval.", title);
      return saved;
    }
    if (managedOnly) {
      await prompter.note(
        "Cleared the previous local approval. The managed desktop is unchanged.",
        title,
      );
      return saved;
    }
    await prompter.note(desktopOffNotice(saved, retryOff), title);
    return saved;
  }
  if (hasManagedComputerOverride(current) || process.env.OPENCLAW_CUA_DRIVER_ENDPOINT) {
    await prompter.note(
      "A managed desktop or manual driver endpoint is selected. Remove that override before testing the signed-in desktop.",
      title,
    );
    return config;
  }
  const { computerBinding, hasComputerConsent } =
    await import("../gateway/desktop/computer-consent.js");
  const { enablePluginInConfig } = await import("../plugins/enable.js");
  const plugin = enablePluginInConfig(current, provider);
  if (!plugin.enabled) {
    recordTest({ outcome: "failed", step: "policy" });
    await prompter.note(
      `Desktop control: ${plugin.reason}. Review the Gateway plugin policy.`,
      title,
    );
    return config;
  }
  const { resolveEffectiveToolPolicy } = await import("../agents/agent-tools.policy.js");
  const { isToolAllowedByPolicies } = await import("../agents/tool-policy-match.js");
  const { mergeAlsoAllowPolicy, resolveToolProfilePolicy } =
    await import("../agents/tool-policy.js");
  const { resolveConfiguredAgentId, resolveSessionAgentId } =
    await import("../agents/agent-scope-config.js");
  const selected = params.agentId ?? (await params.resolveAgentId?.(current));
  if (selected === null) {
    return config;
  }
  effects.assertCurrent();
  const agentId = resolveConfiguredAgentId(
    current,
    resolveSessionAgentId({ config: current, agentId: selected }),
  );
  const { resolveCanonicalMainSessionKey } = await import("../config/sessions/main-session-key.js");
  const { resolveSandboxRuntimeStatusAsync } = await import("../agents/sandbox/runtime-status.js");
  const sessionKey = resolveCanonicalMainSessionKey({
    agentId,
    mainKey: current.session?.mainKey,
    sessionScope: current.session?.scope,
  });
  const sandbox = await resolveSandboxRuntimeStatusAsync({ cfg: current, agentId, sessionKey });
  const { model, issue: modelIssue } = await resolveDesktopModel(current, agentId);
  const bundledMcp = await usesBundledMcp(current, agentId, model);
  const policyDenied =
    "The agent’s tool policy excludes computer. Review the profile, sandbox and tool restrictions before retrying. No permissions changed.";
  const policy = resolveEffectiveToolPolicy({
    config: current,
    agentId,
    modelProvider: model?.provider,
    modelId: model?.model,
  });
  if (
    !isToolAllowedByPolicies("computer", [
      policy.globalPolicy,
      policy.globalProviderPolicy,
      policy.agentPolicy,
      policy.agentProviderPolicy,
      sandbox.sandboxed ? sandbox.toolPolicy : undefined,
      mergeAlsoAllowPolicy(resolveToolProfilePolicy(policy.profile), policy.profileAlsoAllow),
      mergeAlsoAllowPolicy(
        resolveToolProfilePolicy(policy.providerProfile),
        policy.providerProfileAlsoAllow,
      ),
    ]) ||
    !(await gatewayAllowsComputer(current, bundledMcp))
  ) {
    recordTest({
      outcome: "failed",
      step: "policy",
    });
    await prompter.note(policyDenied, title);
    return config;
  }
  if (modelIssue) {
    recordTest({
      outcome: "failed",
      step: "model",
    });
    if (params.action) {
      await prompter.note(
        "Choose a permitted model with vision and tool support in Model Setup, then retry. No desktop settings changed.",
        title,
      );
      return config;
    }
    const configure = await formatUserCliCommand("configure --section model");
    await prompter.note(
      `${modelIssue} The computer tool needs to see screenshots. Run ${configure} to choose a model that accepts images and supports tools for this agent, then retry with ${resume}. No desktop settings changed.`,
      title,
    );
    return config;
  }
  const { resolveBundledDesktopProvider } = await import("../gateway/desktop/computer-provider.js");
  const isApproved = () =>
    managing && selection && hasComputerConsent(selection, params.configPath);
  const retest = requested === "test" || requested === "repair";
  const requireConsent = async () => {
    effects.assertCurrent();
    if (!managing || !selection) {
      throw new Error("Desktop approval required");
    }
    const { captureComputerConsent } = await import("../gateway/desktop/computer-consent.js");
    let approved: boolean;
    try {
      const read = await captureComputerConsent(selection, params.configPath);
      approved = read ? await read(effects.signal) : false;
    } catch (error) {
      effects.assertCurrent();
      recordTest({
        outcome: "failed",
        step: "identity",
      });
      throw error;
    }
    if (!approved) {
      effects.assertCurrent();
      recordTest({
        outcome: "failed",
        step: "approval",
      });
      throw new Error("Desktop approval required");
    }
    effects.assertCurrent();
  };
  let repairPending = requested === "repair";
  for (;;) {
    if (retest) {
      await requireConsent();
    }
    if (resolveIsConfigReadOnly() && !(await isApproved())) {
      assertConfigWriteAllowedInCurrentMode({ configPath: params.configPath });
    }
    if (!(await resolveBundledDesktopProvider(plugin.config))) {
      await prompter.note(
        "Desktop setup requires the bundled cua-computer provider. Check plugin load paths and installed overrides before retrying.",
        title,
      );
      return config;
    }

    if (repairPending) {
      if (process.platform !== "darwin" || resolveIsConfigReadOnly()) {
        throw new Error("Desktop repair unavailable");
      }
      const { inspectMacGatewayDesktop, repairMacGatewayDesktop, macHelperPreparationGuidance } =
        await import("../gateway/desktop/mac-gateway-desktop.js");
      effects.assertCurrent();
      try {
        if ((await inspectMacGatewayDesktop(effects)) !== "verified") {
          await repairMacGatewayDesktop({ ...effects, repairConfirmed: true, requireConsent });
        }
      } catch (error) {
        effects.assertCurrent();
        const advice = macHelperPreparationGuidance(error);
        if (advice) {
          await requireConsent();
          await prompter.note(advice, title);
        }
        throw error;
      }
      repairPending = false;
      await requireConsent();
    }
    const progress = prompter.progress(`Checking desktop access on ${host}…`);
    let failure: string | undefined;
    let checked: ComputerUseCapabilityDescriptor | undefined;
    let binding: string | null = null;
    try {
      effects.assertCurrent();
      binding = await computerBinding();
      if (!binding) {
        throw new Error(
          "COMPUTER_DRIVER_UNAVAILABLE: Could not verify this computer and account. Sign in locally and retry.",
        );
      }
      const { checkNativeGatewayDesktop } = await import("../gateway/desktop/computer-process.js");
      effects.assertCurrent();
      checked = await checkNativeGatewayDesktop({
        ...effects,
        update: (step, permission) =>
          progress.update(
            params.action
              ? permission
                ? permissionGuidance[permission]
                : `Checking desktop access on ${host}…`
              : terminalText`${host}: ${step}`,
          ),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      const step = /^DESKTOP_CHECK_FAILED:([a-z]+)$/u.exec(message)?.[1];
      const reason = error instanceof Error && "reason" in error ? error.reason : undefined;
      const permission =
        reason === "accessibility" || reason === "screenRecording" || reason === "eventPosting"
          ? reason
          : undefined;
      recordTest({
        outcome: effects.signal.aborted || step === "cancelled" ? "cancelled" : "failed",
        step: permission ?? (step && checkGuidance.has(step) ? step : "provider"),
      });
      effects.assertCurrent();
      const hostedMac =
        process.platform === "darwin" && Boolean(params.action || scope?.onDesktopCommit);
      if (hostedMac && !step) {
        const { macHelperPreparationGuidance } =
          await import("../gateway/desktop/mac-gateway-desktop.js");
        failure = macHelperPreparationGuidance(error);
      } else if (params.action && process.platform === "linux" && !step) {
        const { linuxLockGuidance } = await import("../gateway/desktop/native-computer-launch.js");
        failure = linuxLockGuidance(message);
      }
      if (reason === "cached") {
        const { cachedHelperGuidance } = await import("../gateway/desktop/mac-gateway-desktop.js");
        failure =
          params.action && !resolveIsConfigReadOnly() && (await isApproved())
            ? "Could not verify the installed desktop helper. Finish without another test, then choose Repair in Settings → Gateway → Computer Control on the Gateway Mac. The previous helper will be kept."
            : cachedHelperGuidance();
      } else {
        failure ??=
          (params.action &&
            reason === "windowsCleanupUnconfirmed" &&
            "Could not confirm Windows desktop cleanup. Verify that the previous desktop helper has stopped, then restart the Gateway. If you cannot verify this, restart Windows instead.") ||
          ((params.action || hostedMac) && permission && permissionGuidance[permission]) ||
          (params.action &&
            process.platform === "linux" &&
            (step === "window" || step === "capture" || !step) &&
            "Sign in to an X11 (Xorg) desktop on the Gateway computer. Wayland is not supported. Unlock the screen and keep the test window visible on the main display. If it still fails, ask your administrator to check desktop accessibility and the test window requirements.") ||
          (step && checkGuidance.get(step)) ||
          (!params.action &&
            !hostedMac &&
            message.startsWith("COMPUTER_DRIVER_UNAVAILABLE: ") &&
            terminalText`${message.slice("COMPUTER_DRIVER_UNAVAILABLE: ".length)}`) ||
          (process.platform === "darwin"
            ? "Check the signed OpenClaw Gateway Desktop helper, Accessibility and Screen Recording on this Mac."
            : "Could not run the desktop test. Check the OpenClaw installation and sign in to the graphical desktop.");
      }
    } finally {
      progress.stop();
    }
    effects.assertCurrent();
    if (!failure && binding && checked) {
      if (!(await gatewayAllowsComputer(current, bundledMcp, checked))) {
        recordTest({
          outcome: "failed",
          step: "policy",
        });
        await prompter.note(
          params.action
            ? "No permitted action can start desktop control. Review the Gateway tool policy. No new approval was saved."
            : terminalText`No supported computer action is available for the selected agent to start. Ask the Gateway administrator to review permitted actions in tools.gatewayPolicy. Retry with ${resume}. No new OpenClaw approval was saved. Any OS permissions you granted still apply.`,
          title,
        );
        return config;
      }
      effects.assertCurrent();
      const confirmed = await isApproved();
      if (retest && !confirmed) {
        throw new Error("Desktop approval changed");
      }
      effects.assertCurrent();
      const reportSaved = async (error: unknown): Promise<never> => {
        if (!scope?.onDesktopCommit && (await target.approvalCommitted())) {
          await prompter.note(
            `Gateway desktop access was saved. Run ${resume} on ${host} and choose Turn off Gateway desktop control to revoke it.`,
            title,
          );
        }
        throw error;
      };
      const saved = confirmed ? current : await save(plugin.config, binding).catch(reportSaved);
      recordTest({ outcome: "passed" }, saved);
      if (!confirmed && params.action && scope?.onDesktopCommit) {
        return saved;
      }
      const message = [
        `Desktop test passed on ${host}.`,
        process.platform === "linux"
          ? params.action
            ? "OpenClaw saw the test window, clicked it and used accessibility tools to enter and read text. This did not test physical keystrokes."
            : "Capture, click and accessibility text entry/readback were verified; keyboard events were not tested."
          : undefined,
        confirmed
          ? undefined
          : saved.gateway?.reload?.mode === "off"
            ? "Automatic reload is off. Restart the Gateway if it’s already running."
            : "If the Gateway is already running, wait for it to apply the new settings.",
        "Ask an agent with vision and the computer tool to use the Gateway desktop.",
      ]
        .filter(Boolean)
        .join(" ");
      if (confirmed || !scope?.onDesktopCommit) {
        await prompter.note(message, title).catch(reportSaved);
      }
      if (!confirmed) {
        const action = await prompter
          .select({
            message: scope?.onDesktopCommit
              ? "Gateway desktop access was saved. " + message
              : "Gateway desktop access was saved.",
            initialValue: "continue",
            options: [{ value: "continue", label: "Continue setup" }, offOption],
          })
          .catch(reportSaved);
        if (action === "off") {
          const updated = await readDesktopTarget(params.configPath, saved, resume, scope);
          if (!updated) {
            throw new Error(`Gateway settings changed. Run ${resume} to review desktop access.`);
          }
          const disabled = await updated.save(updated.current, null);
          await prompter.note(desktopOffNotice(disabled), title);
          return disabled;
        }
      }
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
