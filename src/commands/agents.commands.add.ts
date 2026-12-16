import fs from "node:fs/promises";
import path from "node:path";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import {
  checkAgentCreationGate,
  createAgent,
  validateAgentIdInput,
  type CreateAgentSuccess,
} from "../agents/agent-create.js";
import { loadAgentRole } from "../agents/agent-roles.js";
import {
  resolveAgentDir,
  resolveAgentWorkspaceDir,
  tryResolveLegacyCompatibilityAgentId,
} from "../agents/agent-scope.js";
import {
  buildPortableAuthProfileStoreForAgentCopy,
  type AuthProfileStore,
} from "../agents/auth-profiles.js";
import { resolveSharedMainAuthAgentDir } from "../agents/auth-profiles/shared-main-dir.js";
import {
  loadPersistedAuthProfileStoreFromRows,
  prepareAgentAuthProfileRowsRead,
} from "../agents/auth-profiles/sqlite-read.js";
import { resolveAuthProfileDatabasePath } from "../agents/auth-profiles/sqlite.js";
import { loadAuthProfileStoreWithoutExternalProfilesAsync } from "../agents/auth-profiles/store-runtime.js";
import { resolveModelRuntimePolicy } from "../agents/model-runtime-policy.js";
import { resolveDefaultModelForAgent } from "../agents/model-selection-config.js";
import { formatCliCommand } from "../cli/command-format.js";
import { throwExpectedCliError } from "../cli/expected-cli-error.js";
import { runWithLocalStateOwner } from "../cli/local-state-owner.js";
import { isTerminalInteractive } from "../cli/terminal-interactivity.js";
import { readConfigFileSnapshot, type OpenClawConfig } from "../config/config.js";
import { logConfigUpdated } from "../config/logging.js";
import { createChannelSetupHooks, setupChannels } from "../flows/channel-setup.js";
import { isMissingPathError } from "../infra/errno.js";
import {
  commitConfigWithPendingPluginInstalls,
  transformConfigWithPendingPluginInstalls,
} from "../plugins/install-record-commit.js";
import { withPluginLifecycleLease } from "../plugins/plugin-lifecycle-lease.js";
import { stageProviderAuthProfileBatch } from "../plugins/provider-auth-persistence.js";
import type { ProviderAuthProfile } from "../plugins/types.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { defaultRuntime as runtime, type RuntimeEnv, writeRuntimeJson } from "../runtime.js";
import { displayPath, resolveUserPath } from "../utils.js";
import { createClackPrompter } from "../wizard/clack-prompter.js";
import { WizardCancelledError } from "../wizard/prompts.js";
import { describeBinding, describeBindingConflict } from "./agents.binding-format.js";
import { applyAgentBindings, buildChannelBindings } from "./agents.bindings.js";
import { applyAgentConfig, listAgentEntries } from "./agents.config.js";
import { promptAuthChoiceGrouped } from "./auth-choice-prompt.js";
import { prepareAuthChoice } from "./auth-choice.apply.js";
import { warnIfModelConfigLooksOff } from "./auth-choice.model-check.js";
import { storeChannelSetupCredentials } from "./channels/plugin-config-persistence.js";
import { requireValidConfigForWrite } from "./config-validation.js";
import { inspectModelReference } from "./models/model-reference-validation.js";
import {
  ensureOnboardingAgentWorkspace,
  applyOnboardingUtilityModel,
  resolveOnboardingAgentTarget,
} from "./onboard-agent-target.js";
import type { ChannelChoice } from "./onboard-types.js";

type AgentsAddOptions = {
  name?: string;
  workspace?: string;
  role?: string;
  model?: string;
  agentDir?: string;
  bind?: string[];
  nonInteractive?: boolean;
  json?: boolean;
};

async function loadReadablePersistedAuthProfileStore(
  agentDir: string,
  agentId: string,
): Promise<AuthProfileStore | null> {
  const databasePath = resolveAuthProfileDatabasePath(agentDir);
  const reader = await prepareAgentAuthProfileRowsRead({
    databasePath,
    agentId,
    env: process.env,
    source: "canonical",
  });
  try {
    return loadPersistedAuthProfileStoreFromRows(await reader.read(), databasePath);
  } finally {
    await reader.dispose();
  }
}

function formatSkippedOAuthProfilesMessage(
  sourceAgentId: string,
  sourceIsInheritedMain: boolean,
): string {
  return sourceIsInheritedMain
    ? terminalText`OAuth profiles stay shared from "${sourceAgentId}" unless this agent signs in separately.`
    : terminalText`OAuth profiles were not copied from "${sourceAgentId}"; sign in separately for this agent.`;
}

async function missingAgentModelHint(params: {
  agentId: string;
  agentDir?: string;
  workspace: string;
  config?: OpenClawConfig;
}): Promise<string | undefined> {
  const { agentId, agentDir } = params;
  if (!agentDir) {
    return;
  }
  let cfg = params.config;
  if (!cfg) {
    const snapshot = await readConfigFileSnapshot({ observe: false, skipPluginValidation: true });
    if (!snapshot.valid || !snapshot.exists || !snapshot.config.agents?.entries?.[agentId]) {
      return;
    }
    cfg = snapshot.config;
  }
  const ref = resolveDefaultModelForAgent({ cfg, agentId, allowPluginNormalization: false });
  if (
    !ref ||
    resolveModelRuntimePolicy({ config: cfg, agentId, provider: ref.provider, modelId: ref.model })
      .policy?.id
  ) {
    return;
  }
  const inspection = inspectModelReference({ cfg, ref, workspaceDir: params.workspace });
  if (inspection.status !== "unknown-provider") {
    return;
  }
  try {
    await fs.access(path.join(agentDir, "models.json"));
    return;
  } catch (error) {
    if (!isMissingPathError(error)) {
      return;
    }
  }
  const list = formatCliCommand(`openclaw models list --agent ${agentId}`);
  return terminalText`Agent "${agentId}" may not be able to use "${inspection.ref}". Models in another agent's models.json stay local to that agent. Register the model under models.providers or choose a model from \`${list}\`.`;
}

export async function agentsAddCommand(
  opts: AgentsAddOptions,
  params?: { hasAutomationFlags?: boolean },
) {
  if (opts.role !== undefined) {
    try {
      await loadAgentRole(opts.role);
    } catch (error) {
      throwExpectedCliError(error instanceof Error ? error.message : String(error));
    }
  }
  const hasAutomationFlags = params?.hasAutomationFlags === true;
  const nonInteractive = opts.nonInteractive === true || hasAutomationFlags;
  const wizardOutput = opts.json ? process.stderr : process.stdout;
  if (!nonInteractive && !isTerminalInteractive(wizardOutput)) {
    throwExpectedCliError(
      `Agent creation needs an interactive TTY. Use \`${formatCliCommand("openclaw agents add <id> --non-interactive --workspace <dir>")}\` for automation.`,
    );
  }

  const workspaceFlag = opts.workspace?.trim();
  const nameInput = opts.name?.trim();

  if (nonInteractive) {
    if (!workspaceFlag && !opts.role) {
      throwExpectedCliError(
        `Non-interactive agent creation requires --workspace. Re-run ${formatCliCommand("openclaw agents add <id> --workspace <path>")} or omit flags to use the wizard.`,
      );
    }
    if (!nameInput) {
      throwExpectedCliError(
        `Agent name is required in non-interactive mode. Run ${formatCliCommand("openclaw agents add <id> --workspace <path>")}.`,
      );
    }
    const validation = validateAgentIdInput(nameInput);
    if (!validation.ok) {
      throwExpectedCliError(
        validation.reason === "reserved-id"
          ? `"${validation.agentId}" is reserved. Choose another name, or run ${formatCliCommand("openclaw agents list")} to inspect configured agents.`
          : validation.message,
      );
    }
    const agentId = validation.agentId;
    if (!opts.json && agentId !== nameInput) {
      runtime.log(terminalText`Normalized agent id to "${agentId}".`);
    }

    const created = await runWithLocalStateOwner<
      Pick<
        CreateAgentSuccess,
        "agentId" | "name" | "workspace" | "agentDir" | "model" | "bindingResult"
      > & { config?: OpenClawConfig }
    >({
      method: "agents.create",
      params: {
        name: nameInput,
        workspace: workspaceFlag,
        ...(opts.model ? { model: opts.model } : {}),
      },
      target: agentId,
      recoveryCommand: "openclaw agents list",
      ...(opts.role || opts.agentDir || opts.bind?.length
        ? { onForeignOwner: "refuse" as const }
        : {}),
      runLocal: ({ assertCurrent }) =>
        withPluginLifecycleLease({}, async () => {
          const result = await createAgent({
            name: nameInput,
            workspace: workspaceFlag,
            ...(opts.role ? { role: opts.role } : {}),
            ...(opts.agentDir ? { agentDir: opts.agentDir } : {}),
            ...(opts.model ? { model: opts.model } : {}),
            ...(opts.bind?.length ? { bindingSpecs: opts.bind } : {}),
            transformConfig: transformConfigWithPendingPluginInstalls,
            beforePersistentApply: assertCurrent,
          });
          if (result.status === "error") {
            throwExpectedCliError(
              result.reason === "reserved-id"
                ? `"${result.agentId}" is reserved. Choose another name, or run ${formatCliCommand("openclaw agents list")} to inspect configured agents.`
                : result.message,
            );
          }
          return result;
        }),
    });

    const { added = [], updated = [], skipped = [], conflicts = [] } = created.bindingResult ?? {};
    if (!opts.json) {
      logConfigUpdated(runtime);
    }

    const payload = {
      agentId: created.agentId,
      name: created.name,
      workspace: created.workspace,
      agentDir: created.agentDir,
      model: created.model,
      bindings: {
        added: added.map(describeBinding),
        updated: updated.map(describeBinding),
        skipped: skipped.map(describeBinding),
        conflicts: conflicts.map(describeBindingConflict),
      },
    };
    if (opts.json) {
      writeRuntimeJson(runtime, payload);
    } else {
      runtime.log(terminalText`Agent: ${agentId}`);
      runtime.log(`Workspace: ${displayPath(created.workspace)}`);
      runtime.log(`Agent dir: ${displayPath(created.agentDir)}`);
      if (created.model) {
        runtime.log(terminalText`Model: ${created.model}`);
      }
      const hint = await missingAgentModelHint(created).catch(() => undefined);
      if (hint) {
        runtime.error(hint);
      }
      if (conflicts.length > 0) {
        runtime.error(
          [
            "Skipped bindings already claimed by another agent:",
            ...payload.bindings.conflicts.map((description) => terminalText`- ${description}`),
          ].join("\n"),
        );
      }
    }
    if (conflicts.length > 0) {
      runtime.exit(1);
    }
    return;
  }

  await runWithLocalStateOwner({
    method: "agents.setup",
    params: {},
    target: nameInput ?? "interactive agent setup",
    onForeignOwner: "refuse",
    runLocal: () => runInteractiveAgentsAdd(opts, wizardOutput),
  });
}

async function runInteractiveAgentsAdd(opts: AgentsAddOptions, wizardOutput: NodeJS.WriteStream) {
  const writeSnapshot = await requireValidConfigForWrite(runtime);
  if (!writeSnapshot) {
    return;
  }
  const cfg = writeSnapshot.snapshot.sourceConfig;
  const nameInput = opts.name?.trim();
  const prompter = createClackPrompter(wizardOutput);
  const wizardRuntime: RuntimeEnv = opts.json
    ? { ...runtime, log: (...args) => runtime.error(...args) }
    : runtime;
  try {
    await prompter.intro("Add OpenClaw agent");
    const name =
      nameInput ??
      (await prompter.text({
        message: "Agent name",
        validate: (value) => {
          if (!value?.trim()) {
            return "Required";
          }
          const validation = validateAgentIdInput(value);
          if (!validation.ok) {
            return validation.reason === "reserved-id"
              ? terminalText`"${validation.agentId}" is reserved. Choose another name.`
              : terminalText`${validation.message}`;
          }
          return undefined;
        },
      }));

    const agentName = normalizeOptionalString(name) ?? "";
    const validation = validateAgentIdInput(agentName);
    if (!validation.ok) {
      if (validation.reason === "reserved-id") {
        await prompter.outro(
          terminalText`"${validation.agentId}" is reserved. Choose another name.`,
        );
        return;
      }
      await prompter.outro(terminalText`${validation.message}`);
      return;
    }
    const agentId = validation.agentId;
    if (agentName !== agentId) {
      await prompter.note(terminalText`Normalized id to "${agentId}".`, "Agent id");
    }

    const existingAgent = listAgentEntries(cfg).find(
      (agent) => normalizeAgentId(agent.id) === agentId,
    );
    if (existingAgent) {
      if (opts.role) {
        throwExpectedCliError(
          `Agent "${agentId}" already exists. Choose a new id to create an agent from a role.`,
        );
      }
      const shouldUpdate = await prompter.confirm({
        message: terminalText`Agent "${agentId}" already exists. Update it?`,
        initialValue: false,
      });
      if (!shouldUpdate) {
        await prompter.outro("No changes made.");
        return;
      }
    } else {
      const gateError = await checkAgentCreationGate(agentId);
      if (gateError) {
        await prompter.outro(terminalText`${gateError.message}`);
        return;
      }
    }

    const workspaceDefault = resolveAgentWorkspaceDir(cfg, agentId);
    const workspaceInput = await prompter.text({
      message: "Workspace directory",
      initialValue: workspaceDefault,
      validate: (value) => (value?.trim() ? undefined : "Required"),
    });
    const workspaceDir = resolveUserPath(
      normalizeOptionalString(workspaceInput) || workspaceDefault,
    );
    const agentDir = resolveAgentDir(cfg, agentId);

    let nextConfig = applyAgentConfig(cfg, {
      agentId,
      name: agentName,
      workspace: workspaceDir,
      agentDir,
    });
    const stagedAuthProfiles: Array<ProviderAuthProfile & { replaceExisting?: boolean }> = [];
    let stagedAuthOrder: AuthProfileStore["order"];
    let reportPortableAuthCopy: (() => Promise<void>) | undefined;

    const copySourceAgentId =
      tryResolveLegacyCompatibilityAgentId(cfg) ??
      (await prompter.select({
        message: "Copy auth profiles from another agent?",
        initialValue: "__skip__",
        options: [
          { value: "__skip__", label: "Skip copying auth profiles" },
          ...listAgentEntries(cfg)
            .map((agent) => normalizeAgentId(agent.id))
            .filter((id) => id !== agentId)
            .map((id) => ({ value: id, label: terminalText`${id}` })),
        ],
      }));
    if (copySourceAgentId !== "__skip__" && copySourceAgentId !== agentId) {
      const sourceAgentDir = resolveAgentDir(cfg, copySourceAgentId);
      const sourceAuthPath = resolveAuthProfileDatabasePath(sourceAgentDir);
      const destAuthPath = resolveAuthProfileDatabasePath(agentDir);
      const sharedMainAgentPath = resolveAuthProfileDatabasePath(resolveSharedMainAuthAgentDir());
      const sameAuthPath =
        normalizeLowercaseStringOrEmpty(path.resolve(sourceAuthPath)) ===
        normalizeLowercaseStringOrEmpty(path.resolve(destAuthPath));
      const sourceIsInheritedMain =
        normalizeLowercaseStringOrEmpty(path.resolve(sourceAuthPath)) ===
        normalizeLowercaseStringOrEmpty(path.resolve(sharedMainAgentPath));
      if (!sameAuthPath) {
        const sourceStore = sourceIsInheritedMain
          ? await loadAuthProfileStoreWithoutExternalProfilesAsync(sourceAgentDir)
          : await loadReadablePersistedAuthProfileStore(sourceAgentDir, copySourceAgentId);
        const destStore = await loadReadablePersistedAuthProfileStore(agentDir, agentId);
        const portable = sourceStore
          ? buildPortableAuthProfileStoreForAgentCopy(sourceStore)
          : undefined;
        const skippedOAuthProfiles =
          sourceStore && portable
            ? portable.skippedProfileIds.some(
                (profileId) => sourceStore.profiles[profileId]?.type === "oauth",
              )
            : false;
        if (
          sourceStore &&
          portable &&
          portable.copiedProfileIds.length > 0 &&
          Object.keys(destStore?.profiles ?? {}).length === 0
        ) {
          const shouldCopy = await prompter.confirm({
            message: terminalText`Copy portable auth profiles from "${copySourceAgentId}"?`,
            initialValue: false,
          });
          if (shouldCopy) {
            const copiedProfileIds = portable.copiedProfileIds;
            const copiedOAuthProfileIds = copiedProfileIds.filter(
              (profileId) => sourceStore.profiles[profileId]?.type === "oauth",
            );
            for (const [profileId, credential] of Object.entries(portable.store.profiles)) {
              stagedAuthProfiles.push({ profileId, credential, replaceExisting: false });
            }
            stagedAuthOrder = portable.store.order;
            reportPortableAuthCopy = async () => {
              const persisted = await loadReadablePersistedAuthProfileStore(agentDir, agentId);
              const persistedIds = new Set(Object.keys(persisted?.profiles ?? {}));
              const copiedCount = copiedProfileIds.filter((profileId) =>
                persistedIds.has(profileId),
              ).length;
              const skippedOAuth =
                skippedOAuthProfiles ||
                copiedOAuthProfileIds.some((profileId) => !persistedIds.has(profileId));
              const copied = copiedCount
                ? terminalText`Copied ${copiedCount} portable auth profile${copiedCount === 1 ? "" : "s"} from "${copySourceAgentId}".`
                : "";
              const skipped = skippedOAuth
                ? ` ${formatSkippedOAuthProfilesMessage(copySourceAgentId, sourceIsInheritedMain)}`
                : "";
              await prompter.note(`${copied}${skipped}`.trim(), "Auth profiles");
            };
          }
        } else if (skippedOAuthProfiles) {
          reportPortableAuthCopy = async () => {
            await prompter.note(
              formatSkippedOAuthProfilesMessage(copySourceAgentId, sourceIsInheritedMain),
              "Auth profiles",
            );
          };
        }
      }
    }

    const wantsAuth = await prompter.confirm({
      message: "Configure model/auth for this agent now?",
      initialValue: false,
    });
    if (wantsAuth) {
      while (true) {
        const authChoice = await promptAuthChoiceGrouped({
          prompter,
          includeSkip: true,
          config: nextConfig,
        });

        const authResult = await prepareAuthChoice({
          authChoice,
          config: nextConfig,
          prompter,
          runtime: wizardRuntime,
          agentDir,
          setDefaultModel: false,
          agentId,
        });
        nextConfig = authResult.config;
        if (authResult.retrySelection) {
          continue;
        }
        stagedAuthProfiles.push(...authResult.authProfiles);
        if (authResult.utilityModelOverride) {
          nextConfig = applyOnboardingUtilityModel(
            nextConfig,
            resolveOnboardingAgentTarget(nextConfig, agentId),
            authResult.utilityModelOverride,
          );
        }
        if (authResult.agentModelOverride) {
          nextConfig = applyAgentConfig(nextConfig, {
            agentId,
            model: authResult.agentModelOverride,
          });
        }
        break;
      }
    }

    const modelHint = await missingAgentModelHint({
      agentId,
      agentDir,
      workspace: workspaceDir,
      config: nextConfig,
    }).catch(() => undefined);
    if (modelHint) {
      await prompter.note(modelHint, "Model check");
    }
    await warnIfModelConfigLooksOff(nextConfig, prompter, {
      agentId,
      agentDir,
      pendingAuthProfiles: stagedAuthProfiles.map(({ profileId, credential }) => ({
        profileId,
        credential,
      })),
    });

    const channelSetup = createChannelSetupHooks({ runtime: wizardRuntime });
    let selection: ChannelChoice[] = [];
    const channelAccountIds: Partial<Record<ChannelChoice, string>> = {};
    const configBeforeChannels = nextConfig;
    nextConfig = await setupChannels(nextConfig, wizardRuntime, prompter, {
      workspaceDir,
      deferStatusUntilSelection: true,
      allowIMessageInstall: true,
      allowSignalInstall: true,
      onSelection: (value) => {
        selection = value;
      },
      promptAccountIds: true,
      onAccountId: (channel, accountId) => {
        channelAccountIds[channel] = accountId;
      },
      onPostWriteHook: channelSetup.onPostWriteHook,
    });

    if (selection.length > 0) {
      const wantsBindings = await prompter.confirm({
        message: "Route selected channels to this agent now? (bindings)",
        initialValue: false,
      });
      if (wantsBindings) {
        const desiredBindings = buildChannelBindings({
          agentId,
          selection,
          config: nextConfig,
          accountIds: channelAccountIds,
        });
        const result = applyAgentBindings(nextConfig, desiredBindings);
        nextConfig = result.config;
        if (result.conflicts.length > 0) {
          await prompter.note(
            [
              "Skipped bindings already claimed by another agent:",
              ...result.conflicts.map(
                (conflict) => terminalText`- ${describeBindingConflict(conflict)}`,
              ),
            ].join("\n"),
            "Routing bindings",
          );
        }
      } else {
        await prompter.note(
          [
            "Routing unchanged. Add bindings when you're ready.",
            "Docs: https://docs.openclaw.ai/concepts/multi-agent",
          ].join("\n"),
          "Routing",
        );
      }
    }

    nextConfig = await storeChannelSetupCredentials({
      cfg: nextConfig,
      previousConfig: configBeforeChannels,
    });
    const stagedEntry = existingAgent
      ? undefined
      : listAgentEntries(nextConfig).find(
          (candidate) => normalizeAgentId(candidate.id) === agentId,
        );
    const stagedAuthBatch =
      stagedAuthProfiles.length > 0
        ? {
            profiles: stagedAuthProfiles,
            ...(stagedAuthOrder ? { order: stagedAuthOrder } : {}),
            agentDir,
            config: nextConfig,
          }
        : undefined;

    let payload: { agentId: string; name: string; workspace: string; agentDir: string };
    if (existingAgent) {
      const target = resolveOnboardingAgentTarget(nextConfig, agentId);
      await ensureOnboardingAgentWorkspace(target, wizardRuntime, {
        skipBootstrap: Boolean(nextConfig.agents?.defaults?.skipBootstrap),
        skipOptionalBootstrapFiles: nextConfig.agents?.defaults?.skipOptionalBootstrapFiles,
      });
      const authPersistence = stagedAuthBatch
        ? await stageProviderAuthProfileBatch(stagedAuthBatch)
        : undefined;
      try {
        const committed = await commitConfigWithPendingPluginInstalls({
          sourceConfig: nextConfig,
          writeOptions: writeSnapshot.writeOptions,
          baseHash: writeSnapshot.snapshot.hash,
        });
        await channelSetup.runPostWriteHooks(committed.path);
      } catch (error) {
        await authPersistence?.rollback();
        throw error;
      }
      await authPersistence?.commit();
      payload = {
        agentId: target.agentId,
        name: agentName,
        workspace: target.workspaceDir,
        agentDir: target.agentDir,
      };
    } else {
      if (!stagedEntry) {
        throw new Error(`staged agent "${agentId}" is missing from config`);
      }
      const created = await withPluginLifecycleLease({}, async () => {
        return await createAgent({
          entry: { ...stagedEntry, id: agentId },
          ...(opts.role ? { role: opts.role } : {}),
          stagedConfig: { config: nextConfig, writeSnapshot },
          transformConfig: transformConfigWithPendingPluginInstalls,
          ...(stagedAuthBatch
            ? {
                prepareConfigCommit: async () =>
                  await stageProviderAuthProfileBatch(stagedAuthBatch),
              }
            : {}),
        });
      });
      if (created.status === "error") {
        await prompter.outro(terminalText`${created.message}`);
        return;
      }
      payload = {
        agentId: created.agentId,
        name: created.name,
        workspace: created.workspace,
        agentDir: created.agentDir,
      };
      await channelSetup.runPostWriteHooks(created.configPath);
    }
    await reportPortableAuthCopy?.();
    if (!opts.json) {
      logConfigUpdated(runtime);
    }
    if (opts.json) {
      writeRuntimeJson(runtime, payload);
    }
    await prompter.outro(
      modelHint
        ? terminalText`Agent "${agentId}" saved. Check the model before starting a chat.`
        : terminalText`Agent "${agentId}" ready.`,
    );
  } catch (err) {
    if (err instanceof WizardCancelledError) {
      runtime.exit(1);
      return;
    }
    throw err;
  }
}
