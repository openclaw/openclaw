import type { WizardPrompter } from "../../wizard/prompts.js";
import { WizardSession } from "../../wizard/session.js";
import type { createProviderBrowserAuthSession } from "../provider-browser-auth.js";
import {
  isWizardSessionUnwatched,
  keepWizardTerminalResult,
  noteWizardReader,
} from "../server-wizard-sessions.js";
import {
  createAdmittedWizardSession,
  startGatewayWizard,
  whenAdmittedWizardSessionSettled,
} from "./setup-admission.js";
import {
  activateGatewaySetupInference,
  createSystemAgentGatewayRuntime,
  waitForSavedSettings,
} from "./system-agent-execution.js";
import type { GatewayRequestContext, GatewayRequestOptions } from "./types.js";

type SetupActivation = Pick<
  Parameters<typeof activateGatewaySetupInference>[0],
  | "kind"
  | "agentId"
  | "modelRef"
  | "modelTarget"
  | "authChoice"
  | "apiKey"
  | "workspace"
  | "nativeSessionCatalogsEnabled"
  | "selectModel"
  | "requireUnconfiguredPrimary"
>;
type AuthWizardRequest = {
  ownerKey: string;
  sessionId: string;
  pending: boolean;
  session: Promise<WizardSession | undefined>;
  started?: WizardSession;
};
const authWizardRequests = new WeakMap<
  GatewayRequestContext["wizardSessions"],
  AuthWizardRequest
>();

export async function admitProviderSignIn(
  params: {
    sessionId: string;
    ownerKey: string;
    starter: GatewayRequestOptions["client"];
    context: GatewayRequestContext;
  },
  createSession: () => WizardSession,
  assertCurrent: () => void,
): Promise<WizardSession | undefined> {
  const { ownerKey } = params;
  const sessions = params.context.wizardSessions;
  const previous = authWizardRequests.get(sessions);
  if (
    previous &&
    (previous.pending ||
      (previous.ownerKey !== ownerKey &&
        !(previous.started && isWizardSessionUnwatched(previous.started))))
  ) {
    return undefined;
  }
  if (previous) {
    previous.pending = true;
    try {
      const predecessor = await previous.session;
      assertCurrent();
      if (predecessor) {
        if (predecessor.getStatus() === "running" && !predecessor.cancel()) {
          return undefined;
        }
        await whenAdmittedWizardSessionSettled(predecessor);
        params.context.purgeWizardSession(previous.sessionId);
      }
    } finally {
      previous.pending = false;
    }
  }
  const request: AuthWizardRequest = {
    ownerKey,
    sessionId: params.sessionId,
    pending: true,
    session: createAdmittedWizardSession(createSession),
  };
  authWizardRequests.set(sessions, request);
  const release = () => {
    if (authWizardRequests.get(sessions) === request) {
      authWizardRequests.delete(sessions);
    }
  };
  try {
    const session = await request.session;
    if (session) {
      request.started = session;
      noteWizardReader(session, params.starter);
      keepWizardTerminalResult(session);
      void whenAdmittedWizardSessionSettled(session).then(release, release);
    } else {
      release();
    }
    return session;
  } catch (error) {
    release();
    throw error;
  } finally {
    request.pending = false;
  }
}

export async function startSetupActivationWizard(params: {
  request: GatewayRequestOptions;
  sessionId: string;
  ownerKey?: string;
  isLocalClient?: boolean;
  assertCurrent?: () => void;
  activation: SetupActivation;
  /** Lets a repeated sign-in check an account that is already saved. */
  askForSaved?: (prompter: WizardPrompter) => Promise<SetupActivation["kind"] | undefined>;
  timeoutMs: number;
}) {
  const { context, client } = params.request;
  const { ownerKey } = params;
  await startGatewayWizard({
    request: params.request,
    sessionId: params.sessionId,
    assertCurrent: params.assertCurrent,
    ...(ownerKey && params.activation.kind === "provider-auth"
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
        async (prompter, signal, runnerSession) => {
          const savedKind = await params.askForSaved?.(prompter);
          const { authChoice: _authChoice, ...saved } = params.activation;
          await runSetupActivation({
            activation: savedKind ? { ...saved, kind: savedKind } : params.activation,
            isLocalClient: params.isLocalClient,
            prompter,
            signal,
            runnerSession,
            assertCurrent,
            waitForSettings: () => waitForSavedSettings(context, signal),
          });
        },
        { timeoutMs: params.timeoutMs },
      ),
  });
}

export async function runSetupActivation(params: {
  activation: SetupActivation;
  isLocalClient?: boolean;
  browser?: ReturnType<typeof createProviderBrowserAuthSession>;
  prompter: WizardPrompter;
  signal: AbortSignal;
  runnerSession: WizardSession;
  assertCurrent: () => void;
  waitForSettings?: () => Promise<void>;
}): Promise<string> {
  const { prompter, signal, runnerSession } = params;
  // The browser sign-in must stay valid until its account is saved. Its time limit does not
  // cover the model check and questions that follow.
  let signingIn = params.browser;
  const assertCurrent = () => {
    params.assertCurrent();
    signingIn?.assertCurrent();
  };
  const result = await activateGatewaySetupInference({
    ...params.activation,
    surface: "gateway",
    isRemoteProviderAuth: params.isLocalClient !== true,
    browserAuthorization: params.browser?.available ? params.browser.authorize : undefined,
    runtime: createSystemAgentGatewayRuntime(),
    prompter,
    signal,
    isCancelled: () => signal.aborted,
    assertCurrent,
    beforePersistentEffect: () => {
      assertCurrent();
      signingIn = undefined;
      runnerSession.lockCancellationForPreparation();
    },
    onPreparationComplete: () => {
      assertCurrent();
      runnerSession.finishPreparation();
    },
    onCommitStarted: () => {
      assertCurrent();
      runnerSession.lockCancellation();
    },
  });
  signal.throwIfAborted();
  if (!result.ok) {
    if (result.disposition === "rejected-before-promotion") {
      runnerSession.setActivationRejection(
        {
          disposition: result.disposition,
          status: result.status,
        },
        result.activationRecovery,
      );
    }
    throw new Error(result.error);
  }
  if (!result.gatewayRestartRequired) {
    await params.waitForSettings?.();
  }
  runnerSession.setModelActivation({
    modelRef: result.modelRef,
    ...(result.modelName ? { modelName: result.modelName } : {}),
    ...(result.modelTarget ? { modelTarget: result.modelTarget } : {}),
    ...(result.gatewayRestartRequired ? { gatewayRestartRequired: true } : {}),
  });
  return result.modelRef;
}
