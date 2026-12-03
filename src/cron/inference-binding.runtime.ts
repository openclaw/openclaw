import { resolveAgentConfig } from "../agents/agent-scope.js";
import {
  AuthProfileAuthorizationError,
  type AuthProfileAuthorization,
} from "../agents/auth-profiles/authorization-contract.js";
import { captureAuthProfileAuthorization } from "../agents/auth-profiles/authorization.js";
import { resolveSessionAuthSelection } from "../agents/auth-profiles/session-override.js";
import { ensureAuthProfileStoreAsync } from "../agents/auth-profiles/store-runtime.js";
import {
  cliBackendAcceptsAuthProfileForwarding,
  resolveCliExecutionAuthSelection,
} from "../agents/cli-execution-auth.js";
import { resolveAgentHarnessSelectionDecision } from "../agents/harness/selection-decision.js";
import { resolveProviderModelAuthPolicy } from "../agents/model-auth-policy.js";
import { resolveCliRuntimeExecutionProvider } from "../agents/model-runtime-aliases.js";
import { isCliProvider } from "../agents/model-selection-cli.js";
import { isConfiguredKeyAuthSource } from "../agents/provider-model-auth-source-plan.js";
import { prepareAgentRuntimeAuth } from "../agents/runtime-plan/prepare-auth.js";
import { resolveSessionRuntimeOverrideForProvider } from "../agents/session-runtime-compat.js";
import { resolveEffectiveAgentRuntime } from "../agents/thinking-runtime.js";
import { getCliSessionBinding } from "../config/sessions/cli-session-binding.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { workerInferencePlacement } from "../gateway/worker-environments/inference-placement.js";
import type { CronInferenceBinding } from "./inference-binding.js";
import { resolveCronCandidateExecution } from "./isolated-agent/candidate-execution.js";
import {
  resolveCronModelSelection,
  resolveCronModelSelectionOwner,
} from "./isolated-agent/model-selection.js";

/** Capture a current owner; null means a validated configured-key or native CLI selection. */
export async function captureCronInferenceBinding(params: {
  cfg: OpenClawConfig;
  agentId: string;
  model?: string;
  isGmailHook?: boolean;
  sessionEntry?: SessionEntry;
  executionSessionEntry?: Pick<
    SessionEntry,
    "modelOverride" | "providerOverride" | "cliSessionBindings" | "cliSessionIds"
  >;
  /**
   * The entry the cron session takes its runtime override from: the target row of a
   * `session:` job, or what a `current` job carries from its creating conversation.
   */
  runtimeSessionEntry?: Pick<SessionEntry, "agentRuntimeOverride">;
  /** Existing stored-account edits retain this runtime; native adoption must also work without it. */
  recordedRuntime?: string;
  authorizeProfile?: (profileId: string, inherited: boolean) => Promise<(() => void) | undefined>;
  retainAuthorization?: (authority: AuthProfileAuthorization) => void;
}): Promise<CronInferenceBinding | null | undefined> {
  const owner = await resolveCronModelSelectionOwner({
    cfg: params.cfg,
    agentId: params.agentId,
    requiredAgentId: params.agentId,
  });
  const { config: cfg, agentId, agentDir, workspaceDir } = owner;
  const model = await resolveCronModelSelection({
    cfg,
    owner,
    agentConfigOverride: resolveAgentConfig(cfg, agentId),
    agentId,
    agentDir,
    workspaceDir,
    payloadModel: params.model,
    // Only a persistent execution target supplies model overrides; creator auth stays separate.
    sessionEntry: params.executionSessionEntry ?? {},
    isGmailHook: params.isGmailHook === true,
  });
  if (!model.ok) {
    throw new Error(model.error);
  }
  // The account follows the config's runtime policy, so a job binds the account it always has.
  const cliExecutionProvider = resolveCliRuntimeExecutionProvider({
    cfg,
    agentId,
    provider: model.provider,
    modelId: model.model,
    authProfileId: model.configuredProfileId,
  });
  const resolveExecution = (runtimeEntry: typeof params.runtimeSessionEntry) =>
    resolveCronCandidateExecution(
      {
        cfg,
        agentId,
        provider: model.provider,
        model: model.model,
        sessionRuntimeOverride: resolveSessionRuntimeOverrideForProvider({
          provider: model.provider,
          entry: runtimeEntry,
          cfg,
        }),
        sessionEntry: runtimeEntry,
        authProfileId: model.configuredProfileId,
      },
      { isCliProvider, resolveEffectiveAgentRuntime },
    );
  // Backends that never forward a stored profile own their login; nothing here can bind it.
  if (
    cliExecutionProvider &&
    !cliBackendAcceptsAuthProfileForwarding({
      provider: cliExecutionProvider,
      config: cfg,
      agentId,
    })
  ) {
    return undefined;
  }
  // A temporary creator model does not change the model an unpinned job will run.
  const creatorProvider =
    params.sessionEntry?.providerOverride ?? params.sessionEntry?.modelProvider;
  const creatorSession =
    creatorProvider && creatorProvider !== model.provider ? undefined : params.sessionEntry;
  let selection: Awaited<ReturnType<typeof resolveSessionAuthSelection>>;
  if (cliExecutionProvider) {
    // Record the account the CLI backend forwards, not a separate inferred owner.
    const selectedProfileId = model.configuredProfileId ?? creatorSession?.authProfileOverride;
    // A persistent execution target continues its own conversation, so capture reads the same
    // canonical CLI binding its chat turns use (including legacy cliSessionIds-only rows) and
    // auto-selection must not bind a different account. Detached targets start a fresh session
    // with no binding, so they keep ordinary capture: the forwarded stored account must be
    // recorded or every run refuses it.
    const sessionBinding = getCliSessionBinding(params.executionSessionEntry, cliExecutionProvider);
    const selected = await resolveCliExecutionAuthSelection({
      cliExecutionProvider,
      authProfileProvider: model.provider,
      config: cfg,
      agentDir,
      selected: selectedProfileId
        ? {
            authProfileId: selectedProfileId,
            authProfileIdSource:
              model.configuredProfileId ||
              creatorSession?.authProfileOverrideSource === "user" ||
              creatorSession?.authProfileOverrideSource === "user-link"
                ? "user"
                : "auto",
          }
        : undefined,
      sessionBinding,
    });
    if (selected?.kind === "native" && model.configuredProfileId) {
      // Clearing the binding also releases its runtime pin. Validate the session the next
      // run will actually inherit, not the pin that this transition removes.
      const { runtime, executionProvider, cliExecution } = resolveExecution(
        params.runtimeSessionEntry,
      );
      if (
        !cliExecution ||
        executionProvider !== cliExecutionProvider ||
        runtime !== cliExecutionProvider
      ) {
        throw new Error(
          `The selected native account is unavailable on automation runtime ${runtime}.`,
        );
      }
      if (params.recordedRuntime && params.recordedRuntime !== runtime) {
        throw new Error(
          `The automation runs on runtime ${params.recordedRuntime}, which is unavailable for this account; the edit would move it to runtime ${runtime}.`,
        );
      }
      return null;
    }
    if (selected?.kind !== "stored") {
      return undefined;
    }
    selection = {
      profileId: selected.profileId,
      source: model.configuredProfileId ? "user" : "auto",
      routeRequirement: undefined,
    };
  } else {
    selection = await resolveSessionAuthSelection({
      cfg,
      agentId,
      agentDir,
      provider: model.provider,
      modelId: model.model,
      configuredProfileId: model.configuredProfileId ?? creatorSession?.authProfileOverride,
      sessionEntry: model.configuredProfileId ? undefined : creatorSession,
      isNewSession: false,
    });
  }
  const requiredProfileId = cfg.cloudWorkers?.requiredProfile;
  const requiredProfile = requiredProfileId
    ? cfg.cloudWorkers?.profiles?.[requiredProfileId]
    : undefined;
  if (
    !selection &&
    requiredProfile &&
    workerInferencePlacement({
      providerId: requiredProfile.provider,
      profileSnapshot: requiredProfile,
    }) === "worker"
  ) {
    // Required worker inference owns its credentials; do not capture an ambient host account.
    return undefined;
  }
  const store = await ensureAuthProfileStoreAsync(agentDir, {
    profileId: selection?.profileId,
    allowKeychainPrompt: false,
    config: cfg,
  });
  if (!selection) {
    // With no compatible creator account, use the same route-aware planner as a fresh run.
    const harness = resolveAgentHarnessSelectionDecision({
      provider: model.provider,
      modelId: model.model,
      config: cfg,
      agentId,
    });
    const [attempt] = prepareAgentRuntimeAuth({
      provider: model.provider,
      modelId: model.model,
      config: cfg,
      agentId,
      agentDir,
      authProfileStore: store,
      harnessId: harness.selectedHarnessId,
      harnessRuntime: harness.selectedHarnessId,
      harnessAuthBootstrap: harness.harness?.authBootstrap,
    }).attempts;
    if (attempt?.kind !== "profile") {
      // A configured key keeps the job unbound, the same rule its runs follow.
      const source = attempt?.plan.credentialSource;
      if (isConfiguredKeyAuthSource(source)) {
        const { runtime } = resolveExecution(params.runtimeSessionEntry);
        if (params.recordedRuntime && params.recordedRuntime !== runtime) {
          throw new Error(
            `The automation runs on runtime ${params.recordedRuntime}, which is unavailable for this account; the edit would move it to runtime ${runtime}.`,
          );
        }
        return null;
      }
      if (source?.kind === "direct") {
        throw new Error(
          "Automation requires a stored inference account or a key in the environment or provider config. Select an account with model@profile.",
        );
      }
      return undefined;
    }
    selection = {
      profileId: attempt.profileId,
      source: attempt.plan.forwardedAuthProfileSource ?? "auto",
      routeRequirement: attempt.plan.modelRoute?.authRequirement,
    };
  }
  const assertSelectionCurrent = await params.authorizeProfile?.(
    selection.profileId,
    !model.configuredProfileId && selection.profileId === creatorSession?.authProfileOverride,
  );
  const credential = store.profiles[selection.profileId];
  if (!credential) {
    throw new Error("Automation requires an available stored inference account.");
  }
  const authRequirement =
    selection.routeRequirement ??
    resolveProviderModelAuthPolicy({
      provider: model.provider,
      mode: credential.type,
      authFlow: credential.type === "oauth" ? credential.authFlow : undefined,
    }).authRequirement;
  if (!authRequirement) {
    throw new Error("Automation requires a supported stored inference authentication route.");
  }
  // Stored-account edits preserve their captured runtime; new jobs follow the target session.
  const { runtime } = resolveExecution(
    params.recordedRuntime
      ? { agentRuntimeOverride: params.recordedRuntime }
      : params.runtimeSessionEntry,
  );
  const authority = await captureAuthProfileAuthorization({
    profileId: selection.profileId,
    agentDir,
    cfg,
    assertCurrent: assertSelectionCurrent ?? (() => {}),
  });
  let retained = false;
  try {
    authority.assertCurrent();
    params.retainAuthorization?.(authority);
    retained = params.retainAuthorization !== undefined;
    return {
      version: 1,
      provider: model.provider,
      profileId: selection.profileId,
      authorizationId: authority.authorizationId,
      authRequirement,
      runtime,
      source:
        model.configuredProfileId ||
        creatorSession?.authProfileOverrideSource === "user" ||
        creatorSession?.authProfileOverrideSource === "user-link" ||
        (!creatorSession?.authProfileOverride && selection.source === "user")
          ? "user"
          : "auto",
    };
  } finally {
    if (!retained) {
      authority.dispose();
    }
  }
}

/**
 * Reacquire the recorded account's current owner, including its live revocation checks. A
 * profile signed in again keeps the job: its new authorization serves the run. Returns nothing
 * when the profile is gone (removed, signed out, or expired with nothing to refresh): the run
 * then selects its account the way a chat turn does. Other refusals, such as a state database
 * lifecycle change, can pass at the next occurrence and are thrown.
 */
export async function acquireCronInferenceAuthorization(params: {
  binding: CronInferenceBinding;
  cfg: OpenClawConfig;
  agentDir: string;
}): Promise<AuthProfileAuthorization | undefined> {
  let authority: AuthProfileAuthorization | undefined;
  try {
    authority = await captureAuthProfileAuthorization({
      profileId: params.binding.profileId,
      agentDir: params.agentDir,
      cfg: params.cfg,
      assertCurrent() {},
    });
    authority.assertCurrent();
    return authority;
  } catch (error) {
    authority?.dispose();
    if (error instanceof AuthProfileAuthorizationError && error.accountGone) {
      return undefined;
    }
    // The shared owner names its retired error for MCP callers; say what an automation lost.
    if (
      error instanceof AuthProfileAuthorizationError &&
      error.code === "MCP_AUTHORIZATION_RETIRED"
    ) {
      throw new Error(
        `Automation could not confirm account ${params.binding.profileId}. The next run checks it again.`,
        { cause: error },
      );
    }
    throw error;
  }
}
