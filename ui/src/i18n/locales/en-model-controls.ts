import { mergeCatalog } from "../lib/merge-catalog.ts";
import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enModelControls = {
  chat: {
    modelControls: {
      subscription: "Subscription",
      api: "API",
      nativeLogin: "Native login",
      default: "Default",
      defaultModel: "Default model",
      routes: {
        claudeCli: {
          label: "Claude CLI · native",
          detail:
            "Uses Claude CLI with its native login or selected account. API-key accounts have separate API charges.",
        },
        anthropicApi: {
          label: "API · OpenClaw",
          detail:
            "Uses the Anthropic API through OpenClaw. API charges are separate from Claude subscriptions.",
        },
        anthropicConfigured: {
          label: "Configured route",
          detail:
            "Uses the API or Claude CLI, depending on the runtime and account. Billing follows that account.",
        },
      },
      completionRoutes: {
        api: {
          label: "API · OpenClaw",
          detail:
            "Uses the provider’s API connection with OpenClaw’s runtime. API usage is billed to that provider account.",
        },
        cli: {
          label: "{runtime} · native",
          detail: "Uses {runtime} and its signed-in account. API-key accounts incur API charges.",
        },
        harness: {
          label: "{runtime}",
          detail: "Runs through the {runtime} agent runtime and the account it uses.",
        },
      },
      decisionLabel: "Decision model",
      decisionDisabled: "Disabled",
      decisionInherit: "Use global default · {model}",
      decisionUnavailable:
        "This decision model isn’t available. If you can edit this setting, choose another decision model or select Disabled.",
      effort: "Effort",
      fastMode: "Speed",
      speed: "Speed",
      standard: "Standard",
      daybreak: "Daybreak",
      daybreakBlueShort: "Blue",
      daybreakRedShort: "Red",
      daybreakBlue: "Daybreak Blue",
      daybreakRed: "Daybreak Red",
      access: "Access",
      daybreakRequired: "Required by this model",
      fast: "Fast",
      ultrafast: "Ultrafast",
      ultrafastUnavailable: "Ultrafast isn’t available for this model.",
      tierDowngrade: "A recent request used {served} instead of {requested}.",
      tierRejected: "A recent request didn’t confirm {requested} speed.",
      fastDeclined: "{provider} declined Fast ({reason}). Choose Fast to try again.",
      fastDeclinedUsageCredits:
        "{provider} declined Fast: usage credits are turned off for this account. Choose Fast to try again.",
      fastDeclinedFree:
        "{provider} declined Fast: this account has no plan or usage credits that include Fast. Choose Fast to try again.",
      fastDeclinedPreference:
        "{provider} declined Fast: the organization has turned Fast off. Choose Fast to try again.",
      fastDeclinedModelNotAllowed:
        "{provider} declined Fast: Fast isn't allowed for this model. Choose Fast to try again.",
      fastDeclinedNotFirstParty:
        "{provider} declined Fast: this provider doesn't offer Fast. Choose Fast to try again.",
      fastDeclinedDisabledByEnv:
        "{provider} declined Fast: Fast is disabled in this environment. Choose Fast to try again.",
      switchTitle: "Switch to {new}?",
      switchWarning:
        "Switching re-sends the whole conversation to {new} with your next message, which uses more tokens. Long conversations may be summarized.",
      switchConfirm: "Switch model",
      dontAskAgain: "Don’t ask again",
      searchModels: "Search models",
      noMatchingModels: "No models match your search",
      runsOn: "Runs on",
      cooldown: "Cooldown {time}",
      cooldownStatus: "Cooling down",
      configureModels: "Configure models",
      selectionScopeSession: "Applies to this session only.",
      selectionScopeAgent: "Changes the default for this agent.",
      selectionScopeGlobal: "Changes the default for all agents.",
      defaultWithModel: "Default ({model})",
      defaultWithLevel: "Default ({level})",
      contextWindowAria: "Context window: {state}",
      contextActiveAndMax: "{active} active · {maximum} max",
      chatOnly: "No tools",
      chatOnlyHelp: "No file, command, or browser access. Choose another model to use tools.",
      refreshingSettings: "Refreshing session settings…",
      thinkingPermissionDenied: "You need write access to this session to change Effort.",
      refreshingProviderModels: "Refreshing models for {providers}…",
      modelPending: "Model pending",
      modelsUnavailable: "Models unavailable",
      runtimeUnavailable: "This harness is unavailable for this model.",
      modelsRefreshFailed: "Couldn’t refresh the model list. Reopen the model picker to try again.",
      noModelsAvailable: "No models available",
      claudeCliNotReady: "These Claude CLI models aren’t available to select.",
      noPermittedModels: "No models are permitted by your admin.",
      selectionRequired: "Choose a model",
      restrictedModelsHelp: "Your admin chooses which models are available.",
      emptyModelsAction: "Manage models",
      providerModels: "{provider} models",
      allModels: "All models ({count})",
    },
    nativeRuntimeRecovery: {
      failed: "Couldn’t change this session’s execution permissions. Try again.\n{error}",
    },
    permissionControls: {
      label: "Permissions",
      help: "Choose what the agent can read, edit, and run in this session.",
      default: "Default",
      defaultWithMode: "Default ({mode})",
      changePermissionDenied: "You don’t have permission to change this session’s permissions.",
      updateFailed:
        "Couldn’t confirm the permissions change. Check the selection before trying again.",
      refreshFailed:
        "OpenClaw saved your permissions change but couldn’t refresh this session. Reload to see the saved permissions.",
      appliesNextTurn: "Applies from the next turn.",
      modes: {
        "read-only": {
          label: "Read only",
        },
        guarded: {
          label: "Ask me",
        },
        workspace: {
          label: "Auto-review",
        },
        full: {
          label: "Full access",
        },
      },
    },
  },
} satisfies TranslationMap;

export const registerModelControlsEnglish = Object.assign(
  () => {
    mergeCatalog(en, enModelControls);
  },
  { catalog: enModelControls },
);
