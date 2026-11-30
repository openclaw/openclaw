import { isDeepStrictEqual } from "node:util";
// Setup inference verification owns the shared verify/repair loop used by onboarding imports.
import { resolveAmbientOwnerAgentId } from "../agents/agent-scope-config.js";
import {
  resolveAgentDir,
  resolveAgentEffectiveModelPrimary,
  setAgentEffectiveModelPrimary,
} from "../agents/agent-scope.js";
import { withSetupCredentialAccess } from "../agents/auth-profiles/setup-access.js";
import { loadAuthProfileStoreWithoutExternalProfilesAsync } from "../agents/auth-profiles/store-runtime.js";
import type { AuthProfileCredential } from "../agents/auth-profiles/types.js";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import {
  requireDefaultModelForAgent,
  resolveDefaultModelForAgent,
} from "../agents/model-selection-config.js";
import { resolveOnboardingSetupTarget } from "../commands/onboard-agent-target.js";
import type { OnboardOptions } from "../commands/onboard-types.js";
import { applyImplicitAgentRosterDefaults } from "../config/implicit-agent-roster.js";
import { materializeRuntimeConfig } from "../config/materialize.js";
import { applyMergePatch, createMergePatch } from "../config/merge-patch.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withConsoleSubsystemsSuppressed } from "../logging/console.js";
import type { RuntimeEnv } from "../runtime.js";
import {
  resolveSystemAgentConfiguredRouteFromConfig,
  projectInferenceRoute,
} from "../system-agent/inference-route.js";
import { activateSavedSetupCredential } from "../system-agent/setup-inference-credential-access.js";
import { isSetupCredentialReplacement } from "../system-agent/setup-inference-credentials.js";
import {
  commitSetupInferenceActivation,
  type SetupInferenceConfigTarget,
} from "../system-agent/setup-inference-transition.js";
import { revalidateStableSetupInferenceOwner } from "../system-agent/setup-inference-turn.js";
import type { SystemAgentVerifiedInferenceBinding } from "../system-agent/verified-inference.js";
import { t } from "./i18n/index.js";
import type { WizardPrompter } from "./prompts.js";
import { runSetupModelAuthStep, type SetupModelAuthCandidate } from "./setup.model-auth.js";
import { readSetupConfigAuthority } from "./setup.shared.js";

export async function completeSetupModelAuth(params: {
  config: OpenClawConfig;
  baseConfig: OpenClawConfig;
  stagedCandidate?: SetupModelAuthCandidate;
  opts: OnboardOptions;
  prompter: WizardPrompter;
  runtime: RuntimeEnv;
  usedImportFlow: boolean;
  keepExistingModelConfig: boolean;
  importedInferenceVerified: boolean;
  configTarget: SetupInferenceConfigTarget;
  assertCurrent?: () => void;
  signal?: AbortSignal;
}): Promise<{ config: OpenClawConfig; verified: boolean; persisted: boolean }> {
  const { stagedCandidate, opts, baseConfig } = params;
  const replacementTarget = resolveOnboardingSetupTarget(baseConfig);
  let replacesCredential = false;
  for (const { credential } of stagedCandidate?.authProfiles ?? []) {
    if (
      await isSetupCredentialReplacement({
        provider: credential.provider,
        baseConfig,
        agentDir: replacementTarget.agentDir,
      })
    ) {
      replacesCredential = true;
      break;
    }
  }
  // The keep-model choice predates auth setup, distinguishing an imported route
  // from one selected normally after the import.
  if (
    replacesCredential ||
    (opts.nonInteractive !== true &&
      !params.importedInferenceVerified &&
      resolveAgentEffectiveModelPrimary(
        params.config,
        resolveAmbientOwnerAgentId(params.config),
      ) !== undefined &&
      ((params.usedImportFlow && params.keepExistingModelConfig) || opts.authChoice !== "skip"))
  ) {
    const verification = await offerLiveModelVerification({
      config: params.config,
      baseConfig,
      ...(stagedCandidate
        ? { initialCandidate: { ...stagedCandidate, config: params.config } }
        : {}),
      opts,
      prompter: params.prompter,
      runtime: params.runtime,
      configTarget: params.configTarget,
      required: params.usedImportFlow && params.keepExistingModelConfig,
      assertCurrent: params.assertCurrent,
      ...(params.signal ? { signal: params.signal } : {}),
    });
    let config = verification.config;
    if (!verification.verified && verification.attempted && stagedCandidate) {
      // Keep gateway/roster decisions while removing the unverified model/auth delta.
      const inversePatch = createMergePatch(stagedCandidate.config, baseConfig);
      // SAFETY: The inverse patch comes from typed configs and restores their model/auth fields.
      config = applyMergePatch(config, inversePatch) as OpenClawConfig;
    } else if (!verification.verified && stagedCandidate) {
      // Declining an optional probe still saves the user's first sign-in.
      await stagedCandidate.persistAuthProfiles();
    }
    return { config, verified: verification.verified, persisted: verification.persisted };
  }
  await stagedCandidate?.persistAuthProfiles();
  return { config: params.config, verified: false, persisted: false };
}

export async function offerLiveModelVerification(params: {
  config: OpenClawConfig;
  baseConfig?: OpenClawConfig;
  initialCandidate?: SetupModelAuthCandidate;
  opts: OnboardOptions;
  prompter: WizardPrompter;
  runtime: RuntimeEnv;
  agentDir?: string;
  stateDir?: string;
  configTarget: SetupInferenceConfigTarget;
  required?: boolean;
  assertCurrent?: () => void;
  signal?: AbortSignal;
}): Promise<{
  config: OpenClawConfig;
  attempted: boolean;
  persisted: boolean;
  verified: boolean;
  modelRef?: string;
}> {
  const assertCurrent =
    params.assertCurrent ??
    (params.opts.nonInteractive
      ? undefined
      : (
          await readSetupConfigAuthority(
            params.stateDir ? { ...process.env, OPENCLAW_STATE_DIR: params.stateDir } : undefined,
          )
        ).assertCurrent);
  const requiresCandidateVerification = (config: OpenClawConfig) => {
    const provider = resolveDefaultModelForAgent({ cfg: config })?.provider;
    return (
      params.opts.nonInteractive !== true &&
      provider !== undefined &&
      config.models?.providers?.[provider]?.localService !== undefined
    );
  };
  const agentDir =
    params.agentDir ?? resolveAgentDir(params.config, resolveAmbientOwnerAgentId(params.config));
  let replacesCredential = false;
  for (const { credential } of params.initialCandidate?.authProfiles ?? []) {
    if (
      await isSetupCredentialReplacement({
        provider: credential.provider,
        baseConfig: params.baseConfig ?? params.config,
        agentDir,
      })
    ) {
      replacesCredential = true;
      break;
    }
  }
  let required =
    params.required ||
    (params.initialCandidate !== undefined &&
      requiresCandidateVerification(params.initialCandidate.config));
  if (!required && !replacesCredential) {
    const shouldTest = await params.prompter.confirm({
      message: t("wizard.setup.testAiAccess"),
      initialValue: true,
    });
    if (!shouldTest) {
      return { config: params.config, attempted: false, persisted: false, verified: false };
    }
  }
  const inference = await import("../system-agent/setup-inference.js");
  let shouldPersistCandidate = params.initialCandidate !== undefined;
  let savedProfile: { profileId: string; credential: AuthProfileCredential } | undefined;
  let verifiedBinding: SystemAgentVerifiedInferenceBinding | undefined;
  let verifiedConfig: Awaited<ReturnType<SetupInferenceConfigTarget["read"]>> | undefined;
  const verify = async (candidate: SetupModelAuthCandidate) => {
    const progress = params.prompter.progress(t("wizard.setup.testAiProgress"));
    let result: Awaited<ReturnType<typeof inference.verifySetupInferenceConfig>>;
    try {
      // SAFETY: Canonical roster migration preserves typed config; this runtime view is never persisted.
      let config = applyImplicitAgentRosterDefaults(candidate.config) as OpenClawConfig;
      const agentId = resolveAmbientOwnerAgentId(config);
      if (candidate.authProfiles.length > 0) {
        const { saveSetupCredential, selectSetupCredential } =
          await import("../system-agent/setup-inference-credentials.js");
        const { projectSetupInferenceConfig } =
          await import("../system-agent/setup-model-selection.js");
        const model = requireDefaultModelForAgent({ cfg: config, agentId });
        const modelRef = `${model.provider}/${model.model}`;
        const profile = selectSetupCredential(candidate.authProfiles, modelRef, config);
        if (!profile) {
          throw new Error(`The selected provider did not return credentials for ${modelRef}.`);
        }
        const saved = await saveSetupCredential({
          profile,
          modelRef,
          config: candidate.config,
          baseConfig: params.baseConfig ?? params.config,
          agentDir: params.agentDir ?? resolveAgentDir(config, agentId),
          persistAuthProfiles: candidate.persistAuthProfiles,
        });
        candidate.config = projectSetupInferenceConfig({
          base: saved.config,
          prepared: saved.config,
          modelRef,
          agentId,
          profileId: saved.profile.profileId,
          credential: saved.profile.credential,
        });
        setAgentEffectiveModelPrimary(
          candidate.config,
          agentId,
          `${modelRef}@${saved.profile.profileId}`,
        );
        candidate.authProfiles = [];
        // SAFETY: Canonical roster migration preserves this typed config; this view is not persisted.
        config = applyImplicitAgentRosterDefaults(candidate.config) as OpenClawConfig;
      }
      const profileId = splitTrailingAuthProfile(
        resolveAgentEffectiveModelPrimary(config, agentId) ?? "",
      ).profile;
      const credential = profileId
        ? (await loadAuthProfileStoreWithoutExternalProfilesAsync(agentDir)).profiles[profileId]
        : undefined;
      savedProfile = profileId && credential ? { profileId, credential } : undefined;
      verifiedBinding = undefined;
      verifiedConfig = savedProfile?.credential.setup?.replacement
        ? await params.configTarget.read()
        : undefined;
      const runVerification = () =>
        withConsoleSubsystemsSuppressed(() =>
          inference.verifySetupInferenceConfig({
            config,
            agentId,
            runtime: params.runtime,
            candidateSetup: true,
            ...(savedProfile?.credential.setup?.replacement
              ? {
                  onVerifiedExecution: (binding: SystemAgentVerifiedInferenceBinding) => {
                    verifiedBinding = binding;
                  },
                }
              : {}),
            ...(params.agentDir ? { agentDir: params.agentDir } : {}),
            ...(params.signal ? { signal: params.signal } : {}),
          }),
        );
      result = profileId
        ? await withSetupCredentialAccess({ profileId, agentDir }, runVerification)
        : await runVerification();
      if (result.ok && profileId) {
        const verifiedCredential = (
          await loadAuthProfileStoreWithoutExternalProfilesAsync(agentDir)
        ).profiles[profileId];
        savedProfile = verifiedCredential
          ? { profileId, credential: verifiedCredential }
          : undefined;
      }
    } finally {
      progress.stop();
    }
    if (result.ok) {
      const success = t("wizard.setup.testAiSuccess", {
        seconds: (result.latencyMs / 1000).toFixed(1),
      });
      await params.prompter.note(
        result.warning ? `${success}\n\n${result.warning}` : success,
        t("wizard.setup.testAiTitle"),
      );
    } else {
      await params.prompter.note(
        t("wizard.setup.testAiFailure", { reason: result.error }),
        t("wizard.setup.testAiTitle"),
      );
    }
    return result;
  };

  let candidate: SetupModelAuthCandidate =
    params.initialCandidate ??
    ({
      config: params.config,
      authProfiles: [],
      persistAuthProfiles: async () => {},
    } satisfies SetupModelAuthCandidate);
  while (true) {
    const result = await verify(candidate);
    if (result.ok) {
      if (!shouldPersistCandidate) {
        return {
          config: params.config,
          attempted: true,
          persisted: false,
          verified: true,
          modelRef: result.modelRef,
        };
      }
      if (
        savedProfile?.credential.setup?.replacement &&
        (params.opts.nonInteractive ||
          !(await params.prompter.confirm({
            message: "Connection verified. Activate this saved sign-in?",
            initialValue: true,
          })))
      ) {
        await params.prompter.note(
          "Saved but inactive. Your current connection is unchanged. Choose the saved sign-in in Model Setup to activate it.",
        );
        return { config: params.config, attempted: true, persisted: false, verified: false };
      }
      const binding = verifiedBinding;
      const revalidateCredential = async (config: OpenClawConfig) => {
        if (!savedProfile?.credential.setup?.replacement || !binding) {
          return;
        }
        await withSetupCredentialAccess(
          { profileId: savedProfile.profileId, agentDir },
          async () => {
            const route = await resolveSystemAgentConfiguredRouteFromConfig(config);
            if (!route) {
              throw new Error(
                "The verified connection is no longer available. Test the saved sign-in again.",
              );
            }
            await revalidateStableSetupInferenceOwner({
              route: { ...route, agentDir },
              auth:
                binding.auth.proofKind === "runtime-owner"
                  ? {
                      ...binding.auth,
                      authFingerprint: undefined,
                      runtimeOwnerFingerprint: binding.auth.authFingerprint,
                    }
                  : binding.auth,
              stagedOwnerPluginArtifacts: binding,
            });
          },
        );
      };
      if (savedProfile?.credential.setup?.replacement) {
        if (
          !binding ||
          !isDeepStrictEqual((await params.configTarget.read()).config, verifiedConfig?.config)
        ) {
          throw new Error(
            "Connection settings changed or verification is incomplete. The saved sign-in is inactive; test it again.",
          );
        }
        await revalidateCredential(candidate.config);
      }
      // Saved model rows stay sparse; compare runtime defaults while retaining authored plugin policy.
      const projectRoute = (config: OpenClawConfig) =>
        projectInferenceRoute(materializeRuntimeConfig(config), undefined, {}, config);
      const config = await commitSetupInferenceActivation({
        config: candidate.config,
        configTarget: {
          ...params.configTarget,
          write: verifiedConfig?.write ?? params.configTarget.write,
        },
        assertCurrent: () => {},
        activate: async (_assertCurrent, committedConfig) => {
          if (savedProfile?.credential.setup?.replacement) {
            const latest = (await params.configTarget.read()).config;
            if (
              !isDeepStrictEqual(await projectRoute(latest), await projectRoute(committedConfig))
            ) {
              throw new Error(
                "The connection changed before activation. Test the saved sign-in again.",
              );
            }
            await revalidateCredential(latest);
          }
          return savedProfile?.credential.setup
            ? await activateSavedSetupCredential({
                ...savedProfile,
                agentDir,
                stateDir: params.stateDir,
              })
            : undefined;
        },
      });
      return {
        config,
        attempted: true,
        persisted: true,
        verified: true,
        modelRef: result.modelRef,
      };
    }
    if (params.opts.nonInteractive) {
      return { config: params.config, attempted: true, persisted: false, verified: false };
    }
    if (
      !required &&
      (await params.prompter.select({
        message: t("wizard.setup.testAiFailureChoice"),
        options: [
          { value: "fix", label: t("wizard.setup.testAiFix") },
          { value: "continue", label: t("wizard.setup.testAiContinue") },
        ],
      })) === "continue"
    ) {
      return { config: params.config, attempted: true, persisted: false, verified: false };
    }

    candidate = await runSetupModelAuthStep({
      config: params.config,
      stagedCandidate: candidate,
      opts: { ...params.opts, authChoice: undefined },
      prompter: params.prompter,
      runtime: params.runtime,
      assertCurrent,
      ...(params.signal ? { signal: params.signal } : {}),
      ...(params.agentDir ? { agentDir: params.agentDir } : {}),
      ...(params.stateDir ? { stateDir: params.stateDir } : {}),
    });
    shouldPersistCandidate = true;
    required ||= requiresCandidateVerification(candidate.config);
  }
}
