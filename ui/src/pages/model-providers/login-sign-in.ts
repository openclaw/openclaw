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
import { findFreeStart, type LoginChoice } from "./login-providers.ts";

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
  let authProviderLabel: string | undefined;
  let free = false;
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
    authProviderLabel = kind === "secret" ? undefined : selected.groupLabel;
    free = selected.free === true;
    const selectModel = allowSetup && (kind !== "secret" || selected.requiresSetup === true);
    mode = selected.requiresSetup ? (selectModel ? "activate" : "access") : "auth";
    const { id, label, brandId } = selected;
    const title =
      free || (kind === "secret" && selected.requiresSetup)
        ? (selected.groupLabel ?? label)
        : label;
    lastSignIn = {
      selectModel,
      restart: () => {
        runner.prepareSignIn(kind, title, brandId);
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
    const freeStart = findFreeStart(authStatus);
    const selected =
      freeStart?.id === recovery.authChoice
        ? freeStart
        : host
            .loginProviders(undefined, authStatus)
            .flatMap((group) => group.choices)
            .find((choice) => choice.id === recovery.authChoice);
    if (selected) {
      adopt(selected, allowSetup);
    } else {
      lastSignIn = undefined;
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
    /** Absent after a reload that no longer lists the sign-in's provider. */
    get restart() {
      return lastSignIn?.restart;
    },
    get mode() {
      return mode;
    },
    set mode(next: "auth" | "activate" | "access") {
      mode = next;
    },
    get authProviderId() {
      return authProviderId;
    },
    get authProviderLabel() {
      return authProviderLabel;
    },
    /** The sign-in promised a free model. */
    get free() {
      return free;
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
      authProviderLabel = undefined;
      free = false;
      startStatus = undefined;
    },
  };
}
