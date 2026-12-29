import { parseProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withConsoleSubsystemsSuppressed } from "../logging/console.js";
import type { RuntimeEnv } from "../runtime.js";
import type {
  SetupInferenceCandidate,
  SetupInferenceDetection,
  SetupInferenceFailureStatus,
} from "../system-agent/setup-inference.js";
import { t } from "../wizard/i18n/index.js";
import { runWizardStepWithBackFromFirstPrompt } from "../wizard/navigation-prompter.js";
import type { WizardPrompter } from "../wizard/prompts.js";
import { promptCheckSavedFreeSignIn } from "../wizard/saved-free-sign-in.js";
import { CORE_AUTH_CHOICE_OPTIONS, type AuthChoiceGroup } from "./auth-choice-options.static.js";

type ActivateSetupInference =
  typeof import("../system-agent/setup-inference.js").activateSetupInference;

const SETUP_FAILURE_REASON_KEYS: Record<SetupInferenceFailureStatus, string> = {
  auth: "wizard.guided.failureAuth",
  rate_limit: "wizard.guided.failureRateLimit",
  billing: "wizard.guided.failureBilling",
  timeout: "wizard.guided.failureTimeout",
  format: "wizard.guided.failureFormat",
  unavailable: "wizard.guided.failureUnavailable",
  unknown: "wizard.guided.failureUnknown",
};

export async function noteRecommendedInstalls(
  prompter: WizardPrompter,
  installs: SetupInferenceDetection["recommendedInstalls"],
): Promise<void> {
  if (installs.length === 0) {
    return;
  }
  await prompter.note(
    installs
      .map(({ label, hint, website }) =>
        t("wizard.guided.recommendedInstall", { label, hint, website }),
      )
      .join("\n"),
    t("wizard.guided.recommendedInstallsTitle"),
  );
}

type HowToStart = "subscription" | "free" | "api-key" | "local" | "skip";

async function promptHowToStart(
  prompter: WizardPrompter,
  detection: SetupInferenceDetection,
  freeProvider: string,
  initialValue: HowToStart | undefined,
): Promise<HowToStart> {
  return await prompter.select<HowToStart>({
    message: t("wizard.guided.howToStart"),
    options: [
      {
        value: "subscription",
        label: t("wizard.guided.howToStartSubscription"),
        hint: t("wizard.guided.howToStartSubscriptionHint"),
      },
      {
        value: "free",
        label: t("wizard.guided.howToStartFree"),
        hint: t("wizard.guided.howToStartFreeHint", { provider: freeProvider }),
      },
      { value: "api-key", label: t("wizard.guided.howToStartApiKey") },
      ...(detection.prepareOptions?.length
        ? [{ value: "local" as const, label: t("wizard.guided.howToStartLocal") }]
        : []),
      { value: "skip", label: t("wizard.guided.howToStartSkip") },
    ],
    ...(initialValue ? { initialValue } : {}),
  });
}

export async function runManualStage(params: {
  detection: SetupInferenceDetection;
  /** The free choice named on the command line. It answers the first question. */
  freeStart?: string;
  /** Finds the account an earlier free start saved. A remote Gateway asks about its own. */
  findSavedFreeStart?: (authChoice: string) => Promise<SetupInferenceCandidate["kind"] | undefined>;
  refreshSavedCandidates?: () => Promise<SetupInferenceCandidate[]>;
  config: OpenClawConfig;
  workspace: string;
  runtime: RuntimeEnv;
  prompter: WizardPrompter;
  activate: ActivateSetupInference;
}): Promise<string[] | null> {
  const { detection } = params;
  const candidatesByKind = new Map(detection.candidates.map((entry) => [entry.kind, entry]));
  // Saved sign-ins that can be retried with another model. A free one keeps its free model.
  const savedRetryKinds = new Set<SetupInferenceCandidate["kind"]>();
  const { promptAuthChoiceGrouped } = await import("./auth-choice-prompt.js");
  const freeOption = detection.authOptions.find(
    (option) => option.free && (!params.freeStart || option.id === params.freeStart),
  );
  const freeProvider = freeOption?.groupLabel ?? freeOption?.label ?? "";
  let startNow = params.freeStart !== undefined;
  let freeStartFailed = false;
  // Someone who declined the look around is only offered an account from this run.
  let mayReuse = params.refreshSavedCandidates !== undefined;
  let explainedFree = false;
  // An installed tool without a sign-in, a refused sign-in or a utility model cannot answer.
  let askHowToStart =
    freeOption !== undefined &&
    detection.candidates.every(
      ({ credentials, modelTarget }) => credentials === false || modelTarget === "utility",
    );
  while (true) {
    const candidates = Array.from(candidatesByKind.values());
    const detectedOptions = candidates.map((candidate) => ({
      value: `candidate:${candidate.kind}`,
      label: t("wizard.guided.tryCandidate", {
        label: candidate.label,
        detail: candidate.detail,
      }),
    }));
    const additionalGroups: AuthChoiceGroup[] = detectedOptions.length
      ? [
          {
            value: "detected-ai",
            label: t("wizard.guided.detectedGroupLabel"),
            hint: candidates.map((candidate) => candidate.label).join(", "),
            methodMessage: t("wizard.guided.detectedGroupPrompt"),
            options: detectedOptions,
          },
        ]
      : [];
    const pickProvider = (prompter: WizardPrompter, allowedChoices?: ReadonlySet<string>) =>
      promptAuthChoiceGrouped({
        prompter,
        includeSkip: true,
        assistantVisibleOnly: false,
        freeStart: freeOption?.id,
        additionalGroups,
        config: params.config,
        workspaceDir: params.workspace,
        ...(allowedChoices ? { allowedChoices } : {}),
      });
    let choice: string;
    if (startNow && freeOption) {
      startNow = false;
      choice = freeOption.id;
    } else if (askHowToStart && freeOption) {
      const start = await promptHowToStart(
        params.prompter,
        detection,
        freeProvider,
        freeStartFailed ? "free" : undefined,
      );
      if (start === "skip") {
        return null;
      }
      if (start === "free") {
        choice = freeOption.id;
      } else {
        const localChoices = new Set(detection.prepareOptions?.map((option) => option.id));
        if (start !== "api-key") {
          await noteRecommendedInstalls(
            params.prompter,
            detection.recommendedInstalls.filter(
              (install) => localChoices.has(install.id) === (start === "local"),
            ),
          );
        }
        const allowedChoices =
          start === "api-key"
            ? new Set([
                ...detection.manualProviders.map((option) => option.id),
                // Providers that ask for more than a key, such as an account ID.
                ...detection.authOptions
                  .filter((option) => option.kind === "install")
                  .map((option) => option.id),
                ...CORE_AUTH_CHOICE_OPTIONS.map((option) => option.value),
              ])
            : start === "local"
              ? localChoices
              : undefined;
        const picked = await runWizardStepWithBackFromFirstPrompt(
          params.prompter,
          async (stepPrompter) => await pickProvider(stepPrompter, allowedChoices),
        );
        if (picked.status === "back") {
          continue;
        }
        choice = picked.value;
      }
    } else {
      choice = await pickProvider(params.prompter);
    }

    if (choice === "skip") {
      return null;
    }
    // The provider list offers the free start too, and its limits apply there just the same.
    const startingFree = choice === freeOption?.id;
    const savedFreeStart =
      startingFree && mayReuse ? await params.findSavedFreeStart?.(choice) : undefined;
    let candidate:
      | (Pick<SetupInferenceCandidate, "kind"> & Partial<SetupInferenceCandidate>)
      | undefined =
      savedFreeStart &&
      (await promptCheckSavedFreeSignIn(params.prompter, { provider: freeProvider }))
        ? { kind: savedFreeStart }
        : undefined;
    if (startingFree && !candidate && !(savedFreeStart && explainedFree)) {
      await params.prompter.note(
        t("wizard.guided.freeStartDetails", { provider: freeProvider }),
        t("wizard.guided.freeStartTitle"),
      );
      explainedFree = true;
    }
    if (choice.startsWith("candidate:")) {
      const kind = choice.slice("candidate:".length);
      candidate = candidates.find((item) => item.kind === kind);
      if (!candidate) {
        continue;
      }
    }

    const presentedOption = [
      ...detection.manualProviders,
      ...detection.authOptions,
      ...(detection.prepareOptions ?? []),
    ].find((option) => option.id === choice);
    const modelTarget = candidate
      ? candidate.modelTarget
      : presentedOption
        ? presentedOption.modelTarget
        : (await import("../flows/provider-flow.js"))
            .resolveProviderSetupFlowContributions({
              config: params.config,
              workspaceDir: params.workspace,
            })
            .find((entry) => entry.option.value === choice)?.option.modelTarget;
    const ref =
      candidate?.modelRef && !candidate.modelTarget && savedRetryKinds.has(candidate.kind)
        ? parseProviderModelRef(splitTrailingAuthProfile(candidate.modelRef).model)
        : undefined;
    const outcome = await runWizardStepWithBackFromFirstPrompt(
      params.prompter,
      async (stepPrompter, lockBack) => {
        let modelRef = candidate?.modelRef;
        if (ref) {
          const modelId = await stepPrompter.text({
            message: t("wizard.guided.savedSignInModel", { provider: ref.provider }),
            initialValue: ref.model,
            validate: (value) => {
              if (!value.trim()) {
                return t("wizard.customProvider.modelIdRequired");
              }
              if (splitTrailingAuthProfile(ref.provider + "/" + value.trim()).profile) {
                return t("wizard.guided.savedSignInModelNoProfile");
              }
              return undefined;
            },
          });
          modelRef = ref.provider + "/" + modelId.trim();
        }
        return await withConsoleSubsystemsSuppressed(() =>
          params.activate({
            kind: candidate?.kind ?? "provider-auth",
            ...(modelTarget ? { modelTarget } : {}),
            ...(candidate ? { modelRef } : { authChoice: choice }),
            workspace: params.workspace,
            surface: "cli",
            runtime: params.runtime,
            prompter: stepPrompter,
            beforePersistentEffect: lockBack,
            ...(startingFree
              ? {
                  onCredentialSaved: () => {
                    mayReuse = true;
                  },
                }
              : {}),
          }),
        );
      },
    );
    if (outcome.status === "back") {
      continue;
    }
    const result = outcome.value;
    if (result.ok) {
      return [
        ...result.lines,
        t("wizard.guided.repliedIn", { seconds: (result.latencyMs / 1000).toFixed(1) }),
      ];
    }
    // A refused account needs a new sign-in, so another free try must not offer it again.
    if (startingFree && result.status === "auth") {
      mayReuse = false;
    }
    // Another free try looks up its own account, never an older one that may cost money.
    if (!startingFree && candidate?.kind.startsWith("saved-auth:")) {
      if (!candidate.free) {
        savedRetryKinds.add(candidate.kind);
      }
    } else if (!startingFree && !candidate && params.refreshSavedCandidates) {
      const saved = await params.refreshSavedCandidates();
      for (const entry of saved) {
        candidatesByKind.set(entry.kind, entry);
        if (!entry.free) {
          savedRetryKinds.add(entry.kind);
        }
      }
    }
    // A failed free start returns to the question; other failures keep the saved sign-in list.
    askHowToStart = startingFree;
    freeStartFailed = startingFree;
    const canChangeSavedModel = Array.from(candidatesByKind.values()).some(
      (entry) => savedRetryKinds.has(entry.kind) && !entry.modelTarget,
    );
    const { MODEL_NOT_FOUND_USER_TEXT } =
      await import("../agents/embedded-agent-helpers/error-text.js");
    await params.prompter.note(
      t("wizard.guided.testFailure", {
        label: (startingFree ? freeOption?.label : candidate?.label) ?? choice,
        reason: t(SETUP_FAILURE_REASON_KEYS[result.status]),
        detail: canChangeSavedModel
          ? result.error.replace(
              MODEL_NOT_FOUND_USER_TEXT,
              t("wizard.guided.savedSignInModelNotFound", {
                group: t("wizard.guided.detectedGroupLabel"),
              }),
            )
          : result.error,
      }),
      t("wizard.guided.aiAccessTitle"),
    );
    if (candidate?.kind === "existing-model") {
      await params.prompter.note(
        t("wizard.guided.existingModelKept"),
        t("wizard.guided.aiAccessTitle"),
      );
    }
  }
}
