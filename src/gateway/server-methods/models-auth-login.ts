import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import {
  GATEWAY_CLIENT_CAPS,
  hasGatewayClientCap,
} from "../../../packages/gateway-protocol/src/client-info.js";
import {
  ErrorCodes,
  errorShape,
  validateSystemAgentSetupAuthStartParams,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  resolveAmbientOwnerAgentId,
  resolveNativeModelPrimary,
} from "../../agents/agent-scope-config.js";
import { resolveAgentDir, resolveDefaultAgentId } from "../../agents/agent-scope.js";
import { resolveAuthProfileMetadata } from "../../agents/auth-profiles/identity.js";
import {
  loadAuthProfileStoreWithoutExternalProfilesAsync,
  resolvePersistedAuthProfileOwnerAgentDirAsync,
} from "../../agents/auth-profiles/store-runtime.js";
import { hasRejectedSetupSignIn } from "../../agents/auth-profiles/usage-state.js";
import { runModelsAuthLoginFlowForGateway } from "../../commands/models/auth.js";
import { normalizeAgentModelRefForConfig } from "../../config/model-input.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { resolveManifestDeclaredProviderAuthChoices } from "../../plugins/provider-auth-choices.js";
import {
  formatProviderLoginChoiceRef,
  groupedApiKeyChoices,
  isProviderCliLoginChoiceStartable,
  isProviderLoginChoiceStartable,
} from "../../plugins/provider-login-options.js";
import { createNonExitingRuntime } from "../../runtime.js";
import { ProviderCredentialsSavedError } from "../../shared/provider-auth-result.js";
import { toSavedAuthSetupKind } from "../../system-agent/setup-inference-core.js";
import { promptCheckSavedFreeSignIn } from "../../wizard/saved-free-sign-in.js";
import { WizardSession } from "../../wizard/session.js";
import { refreshModelAuthStateAfterMutation } from "../model-auth-refresh.js";
import { createProviderBrowserAuthSession } from "../provider-browser-auth.js";
import { createProviderAuthNodes } from "../server-plugins.js";
import {
  captureLocalStateMutationGuard,
  localStateOwnerChangedError,
} from "./local-state-owner.js";
import { buildModelsListResult } from "./models-list-result.js";
import { startGatewayWizard } from "./setup-admission.js";
import { resolveSystemAgentSessionOwnerKey } from "./system-agent-session-owner.js";
import {
  admitProviderSignIn,
  runSetupActivation,
  startSetupActivationWizard,
} from "./system-agent-setup-wizard.js";
import type { GatewayRequestHandlers } from "./types.js";
import { defineValidatedGatewayHandler } from "./validation.js";

export const modelsAuthLoginHandlers: GatewayRequestHandlers = {
  "models.authLogin": defineValidatedGatewayHandler(
    "models.authLogin",
    validateSystemAgentSetupAuthStartParams,
    async (options) => {
      const { params, respond, context, client } = options;
      if (!client || !client.connect.scopes?.includes("operator.admin")) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "Provider login requires an administrator connection.",
          ),
        );
        return;
      }
      const offerAccountName = hasGatewayClientCap(
        client.connect.caps,
        GATEWAY_CLIENT_CAPS.OPTIONAL_AUTH_ACCOUNT_NAME,
      );
      let assertOwner: (() => void) | undefined;
      if (params.expectedOwnerId) {
        try {
          const expectedOwnerId = params.expectedOwnerId;
          assertOwner = () => captureLocalStateMutationGuard(expectedOwnerId, options)();
          assertOwner();
        } catch (error) {
          respond(false, undefined, localStateOwnerChangedError(error));
          return;
        }
      }
      const resolveChoice = () => {
        const choices = resolveManifestDeclaredProviderAuthChoices({
          config: context.getRuntimeConfig(),
          includeUntrustedWorkspacePlugins: false,
          includeWorkspacePlugins: false,
        });
        const matches = choices.filter(
          (entry) => formatProviderLoginChoiceRef(entry) === params.authChoice,
        );
        const entry = matches.length === 1 ? matches[0] : undefined;
        if (!entry) {
          return undefined;
        }
        const startable = params.expectedOwnerId
          ? isProviderCliLoginChoiceStartable(entry)
          : isProviderLoginChoiceStartable(entry) || groupedApiKeyChoices(choices).has(entry);
        return startable ? entry : undefined;
      };
      const choice = resolveChoice();
      if (!choice) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "That provider login is no longer available. Refresh Models and choose an available sign-in option.",
          ),
        );
        return;
      }
      const assertLoginCurrent = () => {
        assertOwner?.();
        const current = resolveChoice();
        if (
          !current ||
          current.pluginId !== choice.pluginId ||
          current.providerId !== choice.providerId ||
          current.methodId !== choice.methodId
        ) {
          throw new Error("That provider login is no longer available.");
        }
      };
      const resolveFirstModel = async (profileId: string, signInModel: string | undefined) => {
        const config = context.getRuntimeConfig();
        const agentId = params.agentId ?? resolveDefaultAgentId(config);
        if (resolveNativeModelPrimary(config, agentId)) {
          return undefined;
        }
        const provider = normalizeProviderId(choice.providerId);
        const { models } = await buildModelsListResult({
          source: { kind: "gateway", context },
          agentId,
          waitForCatalogRefresh: true,
          params: { agentId, provider: choice.providerId, refresh: true },
        });
        if (resolveNativeModelPrimary(context.getRuntimeConfig(), agentId)) {
          return undefined;
        }
        const usable = models
          .filter(
            (model) =>
              normalizeProviderId(model.provider) === provider &&
              model.available === true &&
              model.manualSelectionAllowed !== false,
          )
          .map((model) => ({
            model,
            ref: model.id.startsWith(`${model.provider}/`)
              ? model.id
              : `${model.provider}/${model.id}`,
          }));
        const recommended = signInModel && normalizeAgentModelRefForConfig(signInModel);
        const first =
          usable.find(({ ref }) => normalizeAgentModelRefForConfig(ref) === recommended) ??
          usable.find(({ model }) => model.recommended === true) ??
          usable[0];
        if (!first) {
          context.logGateway.info(
            `${choice.choiceLabel}: sign-in saved; the account lists no available model to select`,
          );
        }
        return first
          ? {
              kind: toSavedAuthSetupKind(profileId),
              ...(params.agentId ? { agentId: params.agentId } : {}),
              modelRef: first.ref,
              selectModel: true,
            }
          : undefined;
      };
      const ownerKey = resolveSystemAgentSessionOwnerKey({ client });
      if (choice.appGuidedAuth && choice.credentialOnly !== true && !choice.onboardingFree) {
        await startSetupActivationWizard({
          request: options,
          sessionId: params.sessionId,
          ownerKey,
          isLocalClient: client.internal?.isLocalClient === true,
          assertCurrent: assertLoginCurrent,
          activation: {
            kind: "provider-auth",
            authChoice: choice.choiceId,
            agentId: params.agentId,
            selectModel: params.selectModel === true,
          },
          timeoutMs: 25 * 60_000,
        });
        return;
      }
      await startGatewayWizard({
        request: options,
        sessionId: params.sessionId,
        assertCurrent: assertLoginCurrent,
        ...(ownerKey
          ? {
              admit: (create: () => WizardSession, assertCurrent: () => void) =>
                admitProviderSignIn(
                  { sessionId: params.sessionId, ownerKey, starter: client, context },
                  create,
                  assertCurrent,
                ),
            }
          : {}),
        createSession: (assertCurrent) =>
          new WizardSession(
            async (prompter, signal, runner) => {
              if (!params.expectedOwnerId && choice.appGuidedSecret && !choice.credentialOnly) {
                const apiKey = await prompter.text({
                  message: choice.choiceLabel,
                  sensitive: true,
                });
                assertCurrent();
                await runSetupActivation({
                  activation: {
                    kind: "api-key",
                    authChoice: choice.choiceId,
                    apiKey,
                    agentId: params.agentId,
                    selectModel: params.selectModel === true,
                    requireUnconfiguredPrimary: params.selectModel,
                  },
                  prompter,
                  signal,
                  runnerSession: runner,
                  assertCurrent,
                });
                return;
              }
              const runtime = createNonExitingRuntime();
              const openUrl = async (url: string) => {
                assertFlowCurrent();
                await prompter.openUrl?.(url);
                assertFlowCurrent();
              };
              const browser = client.browserOrigin
                ? createProviderBrowserAuthSession({
                    signal,
                    openUrl,
                    browserOrigin: client.browserOrigin,
                    authPolicy: client.authPolicy,
                    onRefusal: (failure) =>
                      runner.pushProgress(
                        failure.message,
                        undefined,
                        failure.message,
                        failure.reason,
                      ),
                  })
                : undefined;
              const assertFlowCurrent = () => {
                signal.throwIfAborted();
                assertCurrent();
                browser?.assertCurrent();
              };
              if (choice.onboardingFree) {
                // Setup keeps this account apart from existing ones and remembers its free model.
                // Starting again can check that account instead of saving another one.
                const config = context.getRuntimeConfig();
                const agentDir = resolveAgentDir(
                  config,
                  resolveAmbientOwnerAgentId(config, params.agentId),
                );
                const store = await loadAuthProfileStoreWithoutExternalProfilesAsync(agentDir);
                const pending = Object.entries(store.profiles)
                  .filter(
                    ([, { setup }]) =>
                      setup?.authChoice === choice.choiceId && setup.pluginId === choice.pluginId,
                  )
                  .map(([profileId]) => profileId);
                // Inherited accounts are listed last, so this agent's own newest one goes first.
                let newest = pending.at(-1);
                for (const profileId of pending.toReversed()) {
                  if (
                    await resolvePersistedAuthProfileOwnerAgentDirAsync({ agentDir, profileId })
                  ) {
                    newest = profileId;
                    break;
                  }
                }
                const saved = newest && !hasRejectedSetupSignIn(store, newest) ? newest : undefined;
                try {
                  const { displayName, email } = resolveAuthProfileMetadata({
                    cfg: config,
                    store,
                    profileId: saved ?? "",
                  });
                  const checkSaved =
                    saved !== undefined &&
                    (await promptCheckSavedFreeSignIn(prompter, {
                      provider: choice.groupLabel ?? choice.choiceLabel,
                      account: displayName ?? email,
                    }));
                  await runSetupActivation({
                    activation: {
                      ...(checkSaved
                        ? { kind: toSavedAuthSetupKind(saved) }
                        : { kind: "provider-auth", authChoice: choice.choiceId }),
                      agentId: params.agentId,
                      // Only the free model makes this start free, so it is always selected.
                      selectModel: true,
                      requireUnconfiguredPrimary: true,
                    },
                    isLocalClient: client.internal?.isLocalClient === true,
                    browser,
                    prompter,
                    signal,
                    runnerSession: runner,
                    assertCurrent,
                  });
                } finally {
                  browser?.close();
                }
                return;
              }
              let result: Awaited<ReturnType<typeof runModelsAuthLoginFlowForGateway>>;
              try {
                result = await runModelsAuthLoginFlowForGateway(
                  {
                    provider: choice.providerId,
                    method: choice.methodId,
                    ownerPluginId: choice.pluginId,
                    credentialOnly: true,
                    agent: params.agentId,
                    config: context.getRuntimeConfig(),
                    runtime,
                    prompter,
                    signal: browser?.signal ?? signal,
                    isRemote: !params.expectedOwnerId,
                    openUrl,
                    nodes: createProviderAuthNodes(),
                    browserAuthorization: browser?.available ? browser.authorize : undefined,
                    assertCurrent: assertFlowCurrent,
                    beforePersistentEffect: () => {
                      assertFlowCurrent();
                      runner.lockCancellationForPreparation();
                    },
                    refreshAfterLogin: (agentId) =>
                      refreshModelAuthStateAfterMutation(context.getRuntimeConfig, agentId),
                  },
                  offerAccountName,
                );
                if (result.profiles.length === 0) {
                  throw new Error(`${choice.choiceLabel} did not return a credential profile.`);
                }
              } finally {
                browser?.close();
              }
              if (result.modelAccess && !result.modelAccess.applied) {
                throw new ProviderCredentialsSavedError(
                  "Your sign-in and model access were saved, but OpenClaw has not confirmed that model access is active. Close this dialog. Open Settings and select Apply changes.",
                );
              }
              if (result.authRefresh !== "refreshed") {
                throw new ProviderCredentialsSavedError(
                  "Your sign-in was saved, but the connection update could not be confirmed. Close this dialog and reopen Models to check it.",
                );
              }
              const profileId = result.profiles[0]?.profileId;
              const activation =
                params.selectModel === true && profileId
                  ? await racePromiseWithAbortSignal(() => {
                      runner.finishPreparation();
                      return resolveFirstModel(profileId, result.defaultModel);
                    }, signal)
                  : undefined;
              if (activation) {
                try {
                  await runSetupActivation({
                    activation: { ...activation, requireUnconfiguredPrimary: true },
                    isLocalClient: client.internal?.isLocalClient === true,
                    prompter,
                    signal,
                    runnerSession: runner,
                    assertCurrent,
                  });
                } catch (error) {
                  signal.throwIfAborted();
                  throw new ProviderCredentialsSavedError(formatErrorMessage(error), {
                    cause: error,
                  });
                }
              }
            },
            { timeoutMs: 25 * 60_000 },
          ),
      });
    },
  ),
};
