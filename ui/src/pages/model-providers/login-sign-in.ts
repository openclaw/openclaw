import type { ModelAuthStatusProfile, ModelAuthStatusResult } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import {
  canonicalModelAuthProviderId,
  listEffectiveModelAuthProviders,
  loadModelAuthStatus,
} from "../../lib/model-auth.ts";
import { t } from "../../lib/reactive/i18n.ts";
import {
  clearFirstRunActivationReceipt,
  type FirstRunActivationReceipt,
  hasFirstRunActivationReceipt,
  persistFirstRunActivationReceipt,
  readFirstRunActivationReceipt,
} from "../model-setup/first-run-activation-receipt.ts";
import type {
  ModelSetupWizardRecovery,
  ModelSetupWizardResult,
  ModelSetupWizardStartMethod,
} from "../model-setup/state.ts";
import type {
  ModelSetupWizardCompletion,
  ModelSetupWizardRunner,
} from "../model-setup/wizard-runner.ts";
import { CLAUDE_SUBSCRIPTION_CHOICE, type LoginChoice } from "./login-providers.ts";

type LoginScope = {
  context: ApplicationContext;
  agentId: string | null;
  authStatus?: ModelAuthStatusResult | null;
};

export function createLoginSignIn(
  page: { getScope: () => LoginScope; canContinue: () => boolean },
  host: {
    runner: ModelSetupWizardRunner;
    run: (
      task: () => Promise<ModelSetupWizardCompletion | null>,
      settling?: boolean,
    ) => Promise<void>;
    reset: () => void;
    synchronizePresentation: () => void;
    allowSetup: () => boolean;
    loginProviders: (
      providers: undefined,
      authStatus: ModelAuthStatusResult | null,
    ) => Array<{ choices: LoginChoice[] }>;
  },
) {
  const { runner } = host;
  let mode: "auth" | "activate" | "access" = "auth";
  let authProviderId: string | undefined;
  let claudeSubscription = false;
  let authProviderLabel: string | undefined;
  let lastSignIn: { selectModel: boolean; restart: () => void } | undefined;
  let owner: { recoveryScope: string | null; agentId: string | null } | undefined;
  let record: FirstRunActivationReceipt | null = null;
  let restoring = false;
  let resumeAdmission: object | undefined;
  let startStatus: ModelAuthStatusResult | null | undefined;

  const receiptContext = ({ context, agentId }: LoginScope) => ({
    gateway: context.gateway,
    agentSelection: { state: { selectedId: agentId } },
  });

  function savedProfiles(status: ModelAuthStatusResult | null | undefined) {
    return status?.providers
      ? listEffectiveModelAuthProviders(status.providers).find(
          (provider) => provider.provider === authProviderId,
        )?.profiles
      : undefined;
  }

  const usable = (profile: ModelAuthStatusProfile) =>
    profile.status !== "missing" && profile.status !== "expired";

  const accountKey = (profile: ModelAuthStatusProfile) =>
    JSON.stringify([profile.profileId, profile.expiry?.at, usable(profile)]);

  function signedInProfile(
    before: ModelAuthStatusResult,
    after: ModelAuthStatusResult | null | undefined,
  ): ModelAuthStatusProfile | undefined {
    const started = new Set(savedProfiles(before)?.map(accountKey));
    return savedProfiles(after)?.find(
      (profile) => usable(profile) && !started.has(accountKey(profile)),
    );
  }

  function own(scope: LoginScope): void {
    owner = {
      recoveryScope: scope.context.gateway.snapshot.hello?.auth?.recoveryScope ?? null,
      agentId: scope.agentId,
    };
  }

  function observe(receipt: FirstRunActivationReceipt | null) {
    return (result: ModelSetupWizardResult) => {
      if (result.done) {
        clearFirstRunActivationReceipt(receipt);
      }
    };
  }

  function adopt(selected: LoginChoice, allowSetup: boolean): void {
    const kind = selected.kind;
    authProviderId = canonicalModelAuthProviderId(selected.authProvider);
    claudeSubscription = selected.id === CLAUDE_SUBSCRIPTION_CHOICE;
    authProviderLabel = claudeSubscription
      ? selected.label
      : kind === "secret"
        ? undefined
        : selected.groupLabel;
    const selectModel = allowSetup && !claudeSubscription && kind !== "secret";
    mode = selected.requiresSetup ? (selectModel ? "activate" : "access") : "auth";
    const { id, label, brandId } = selected;
    lastSignIn = {
      selectModel,
      restart: () => {
        runner.prepareSignIn(claudeSubscription ? "custom" : kind, label, brandId);
        void host.run(() =>
          runner.start(id, "models.authLogin", selectModel ? { selectModel } : {}),
        );
      },
    };
  }

  function onStart(
    method: ModelSetupWizardStartMethod,
    intent?: { kind: string; wizard?: ModelSetupWizardRecovery },
  ) {
    if (method !== "models.authLogin" || !intent?.wizard) {
      return undefined;
    }
    const scope = page.getScope();
    own(scope);
    startStatus = scope.authStatus;
    record = persistFirstRunActivationReceipt(receiptContext(scope), {
      kind: intent.kind,
      wizard: { ...intent.wizard, selectModel: lastSignIn?.selectModel },
    });
    return observe(record);
  }

  function synchronize(): void {
    host.synchronizePresentation();
    if (!owner || !runner.hasAdmittedSession) {
      reopen();
      return;
    }
    const { context, agentId } = page.getScope();
    const snapshot = context.gateway.snapshot;
    if (snapshot.phase !== "connected") {
      if (!runner.isSuspended) {
        runner.suspend(t("modelSetup.wizard.gatewayReconnecting"));
      }
      return;
    }
    if (!agentId) {
      return;
    }
    if (
      owner.agentId !== agentId ||
      (runner.isSuspended &&
        (!owner.recoveryScope ||
          owner.recoveryScope !== (snapshot.hello?.auth?.recoveryScope ?? null)))
    ) {
      runner.close({ retireOwner: true });
      host.reset();
      return;
    }
    if (runner.isSuspended && page.canContinue()) {
      resume();
    }
  }

  function resume(): void {
    if (resumeAdmission) {
      return;
    }
    const admission = {};
    resumeAdmission = admission;
    const release = () => {
      if (resumeAdmission === admission) {
        resumeAdmission = undefined;
      }
    };
    void host
      .run(() => {
        const completion = runner.resume();
        release();
        return completion;
      }, true)
      .then(() => {
        if (runner.state.phase === "error" && !runner.hasAdmittedSession) {
          clearFirstRunActivationReceipt(record);
        }
      })
      .finally(release);
  }

  function reopen(): void {
    if (
      restoring ||
      runner.state.phase !== "idle" ||
      !hasFirstRunActivationReceipt("provider-login")
    ) {
      return;
    }
    const { context, agentId } = page.getScope();
    if (context.gateway.snapshot.phase === "connected" && agentId) {
      restoring = true;
      void restore().finally(() => (restoring = false));
    }
  }

  async function restore(): Promise<void> {
    const scope = page.getScope();
    const { context, agentId } = scope;
    const client = context.gateway.snapshot.client;
    const receipt = readFirstRunActivationReceipt(receiptContext(scope));
    const recovery = receipt?.kind === "provider-login" ? receipt.wizard : undefined;
    if (!client || !agentId || !recovery) {
      return;
    }
    let authStatus = scope.authStatus ?? null;
    try {
      const [status] = await Promise.all([
        authStatus ?? loadModelAuthStatus(client, { agentId }),
        context.runtimeConfig.ensureLoaded(),
      ]);
      authStatus = status;
    } catch {}
    const current = page.getScope();
    if (
      runner.state.phase !== "idle" ||
      current.context.gateway.snapshot.client !== client ||
      current.agentId !== agentId ||
      !page.canContinue()
    ) {
      return;
    }
    const allowSetup = recovery.selectModel ?? host.allowSetup();
    const selected = host
      .loginProviders(undefined, authStatus)
      .flatMap((group) => group.choices)
      .find((choice) => choice.id === recovery.authChoice);
    if (selected) {
      adopt(selected, allowSetup);
    } else if (recovery.authChoice === CLAUDE_SUBSCRIPTION_CHOICE) {
      claudeSubscription = true;
      authProviderId = "anthropic";
      authProviderLabel = t("modelProviders.login.claudeSubscription");
      mode = "access";
    }
    own(scope);
    startStatus = authStatus;
    record = receipt;
    runner.restore(recovery, observe(receipt), "models.authLogin", {
      label: selected?.label,
      brandId: selected?.brandId,
    });
    resume();
  }

  return {
    onStart,
    synchronize,
    reopen,
    choose(selected: LoginChoice, allowSetup: boolean): void {
      adopt(selected, allowSetup);
      lastSignIn?.restart();
    },
    restart: () => lastSignIn?.restart(),
    get mode() {
      return mode;
    },
    set mode(next: "auth" | "activate" | "access") {
      mode = next;
    },
    get claudeSubscription() {
      return claudeSubscription;
    },
    get authProviderId() {
      return authProviderId;
    },
    get authProviderLabel() {
      return authProviderLabel;
    },
    get signedInEmail(): string | undefined {
      return startStatus
        ? signedInProfile(startStatus, page.getScope().authStatus)?.email
        : undefined;
    },
    get active(): boolean {
      return owner !== undefined && runner.hasAdmittedSession;
    },
    forget(): void {
      owner = undefined;
      mode = "auth";
      authProviderId = undefined;
      claudeSubscription = false;
      authProviderLabel = undefined;
      startStatus = undefined;
    },
  };
}
