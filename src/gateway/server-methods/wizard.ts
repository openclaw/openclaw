import { randomUUID } from "node:crypto";
import {
  ErrorCodes,
  errorShape,
  GatewayErrorDetailCodes,
  validateWizardCancelParams,
  validateWizardNextParams,
  validateWizardPrivateSetupViewerParams,
  validateWizardStartParams,
  validateWizardStatusParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/users.js";
import type { ChannelSetupOperatorProfile } from "../../commands/channels/add-wizard.js";
import type { OnboardOptions } from "../../commands/onboard-types.js";
import { createPluginCache, withPluginCache } from "../../plugins/plugin-cache.js";
import { runOutsidePluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { createNonExitingRuntime, ExitError, type RuntimeEnv } from "../../runtime.js";
import { prepareUserProfileRoleAuthority } from "../../state/user-channel-identity-operations.js";
import type { WizardPrompter } from "../../wizard/prompts.js";
import {
  sanitizeWizardStepForClient,
  WizardSession,
  type WizardStep,
} from "../../wizard/session.js";
import { resolveSetupViewer } from "../desktop/setup-viewer.js";
import { resolveGatewayOperatorRoleActor } from "../operator-role-policy.js";
import {
  canAccessWizardSession,
  holdWizardTerminalResult,
  noteWizardReader,
  takeWizardTerminalResult,
} from "../server-wizard-sessions.js";
import { formatForLog } from "../ws-log.js";
import { startGatewayWizard, whenAdmittedWizardSessionSettled } from "./setup-admission.js";
import type { GatewayRequestHandlerOptions, GatewayRequestHandlers } from "./types.js";
import { prepareUserProfileAdministration } from "./users-profile-access.js";
import { assertValidParams, defineValidatedGatewayHandler, type Validator } from "./validation.js";

export type SetupWizardRunner = (
  opts: OnboardOptions,
  runtime: RuntimeEnv,
  prompter: WizardPrompter,
) => Promise<void>;

export type ChannelSetupWizardRunner = (
  opts: {
    channel?: string;
    onConfigured?: (accounts: Array<{ channel: string; accountId: string }>) => void;
    beforePersistentEffect?: () => Promise<void>;
    assertPersistentEffectCurrent?: () => void;
    operatorProfile?: ChannelSetupOperatorProfile;
  },
  runtime: RuntimeEnv,
  prompter: WizardPrompter,
) => Promise<void>;

export const runDefaultSetupWizard: SetupWizardRunner = async (...args) => {
  const { runSetupWizard } = await import("../../wizard/setup.js");
  return runSetupWizard(...args);
};

export const runDefaultChannelSetupWizard: ChannelSetupWizardRunner = async (...args) => {
  const { runChannelsSetupWizard } = await import("../../commands/channels/add-wizard.js");
  return runChannelsSetupWizard(...args);
};

/** A signed-in person administrator can link their own operator account during channel setup. */
async function resolveChannelSetupOperatorProfile(
  request: GatewayRequestHandlerOptions,
): Promise<ChannelSetupOperatorProfile | undefined> {
  const actor = resolveGatewayOperatorRoleActor(request.client);
  if (actor?.kind !== "operator" || !actor.profileId) {
    return undefined;
  }
  try {
    await prepareUserProfileAdministration(request);
    const profile = await prepareUserProfileRoleAuthority(actor.profileId);
    if (!profile || profile.profileId === GATEWAY_OWNER_PROFILE_ID) {
      return undefined;
    }
    return { profileId: profile.profileId, label: profile.display.displayName ?? "your profile" };
  } catch {
    return undefined;
  }
}

async function runHostedWizard(run: (runtime: RuntimeEnv) => Promise<void>): Promise<void> {
  await using cache = createPluginCache();
  try {
    await runOutsidePluginRuntimeGenerationScope(() =>
      withPluginCache(cache, () => run(createNonExitingRuntime())),
    );
  } catch (error) {
    // Hosted wizards share the Gateway process; a successful CLI-style exit
    // must complete only its session, while failures remain session errors.
    if (error instanceof ExitError && error.code === 0) {
      return;
    }
    throw error;
  }
}

function readWizardStatus(session: WizardSession) {
  return {
    status: session.getStatus(),
    error: session.getError(),
  };
}

function sanitizeWizardResultForClient<T extends { step?: WizardStep }>(result: T): T {
  return result.step ? { ...result, step: sanitizeWizardStepForClient(result.step) } : result;
}

function wizardSessionHandler<T extends { sessionId: string }>(
  method: string,
  validate: Validator<T>,
  run: (
    options: Omit<GatewayRequestHandlerOptions, "params"> & { params: T },
    session: WizardSession,
  ) => Promise<void>,
) {
  return defineValidatedGatewayHandler(method, validate, async (options) => {
    const { context, params, client } = options;
    const session = context.wizardSessions.get(params.sessionId);
    if (!session || !canAccessWizardSession(session, client)) {
      const held =
        method === "wizard.next"
          ? takeWizardTerminalResult(context.wizardSessions, params.sessionId, client)
          : undefined;
      if (held) {
        options.respond(true, held, undefined);
        return;
      }
      options.respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "wizard not found", {
          details: { code: GatewayErrorDetailCodes.WIZARD_NOT_FOUND },
        }),
      );
      return;
    }
    noteWizardReader(session, options.client);
    await run(options, session);
  });
}

export const wizardHandlers: GatewayRequestHandlers = {
  "openclaw.setup.viewer": defineValidatedGatewayHandler(
    "openclaw.setup.viewer",
    validateWizardPrivateSetupViewerParams,
    async ({ params, client, respond }) => {
      const viewer = resolveSetupViewer(params.sessionId, client);
      if (!viewer) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "Private setup viewer not found."),
        );
        return;
      }
      try {
        respond(true, await viewer.perform(params), undefined);
      } catch {
        // Do not expose stream errors, locations, or private sign-in input.
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.UNAVAILABLE, "Private setup viewer is unavailable."),
        );
      }
    },
  ),
  "wizard.start": async (request) => {
    const { params, respond, context } = request;
    if (!assertValidParams(params, validateWizardStartParams, "wizard.start", respond)) {
      return;
    }
    const sessionId = randomUUID();
    const flow = params.flow ?? "setup";
    const operatorProfile =
      flow === "channels" ? await resolveChannelSetupOperatorProfile(request) : undefined;
    const createSession = () =>
      new WizardSession((prompter, _signal, wizardSession) =>
        runHostedWizard((runtime) =>
          flow === "channels"
            ? context.channelWizardRunner(
                {
                  channel: params.channel,
                  onConfigured: (accounts) => wizardSession.setConfiguredAccounts(accounts),
                  // Durable effects (plugin installs, config commit) must finish
                  // even if the client cancels mid-write.
                  beforePersistentEffect: async () => wizardSession.lockCancellation(),
                  assertPersistentEffectCurrent: () =>
                    wizardSession.assertPersistentEffectCurrent(),
                  ...(operatorProfile ? { operatorProfile } : {}),
                },
                runtime,
                prompter,
              )
            : context.wizardRunner(
                {
                  mode: params.mode,
                  workspace: params.workspace,
                  installDaemon: params.installDaemon,
                },
                runtime,
                prompter,
              ),
        ),
      );
    await startGatewayWizard({
      request,
      sessionId,
      // A lost start reply leaves the modal without a session id to cancel.
      // Retire abandoned channel input without interrupting in-flight writes.
      closeInputOnDisconnect: flow === "channels",
      lockSetupTarget: flow === "setup",
      createSession,
      respondStarted: async (session) => {
        const result = await session.next();
        if (result.done) {
          // Let the runner release setup admission before the terminal response,
          // so an immediate replacement wizard is not rejected as still busy.
          await whenAdmittedWizardSessionSettled(session);
          context.purgeWizardSession(sessionId);
        }
        respond(true, { sessionId, ...sanitizeWizardResultForClient(result) }, undefined);
      },
    });
  },
  "wizard.next": wizardSessionHandler(
    "wizard.next",
    validateWizardNextParams,
    async ({ params, respond, context }, session) => {
      const { sessionId } = params;
      const answer = params.answer;
      if (answer) {
        if (session.getStatus() !== "running") {
          respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "wizard not running"));
          return;
        }
        try {
          const validationError = await session.answer(answer.stepId, answer.value);
          if (validationError) {
            respond(
              true,
              {
                ...sanitizeWizardResultForClient(await session.next()),
                error: validationError,
              },
              undefined,
            );
            return;
          }
        } catch (err) {
          respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, formatForLog(err)));
          return;
        }
      }
      const result = sanitizeWizardResultForClient(await session.next());
      if (result.done) {
        // Keep terminal response ordering identical to wizard.start.
        await whenAdmittedWizardSessionSettled(session);
        holdWizardTerminalResult(context.wizardSessions, sessionId, session, result);
        context.purgeWizardSession(sessionId);
      }
      respond(true, result, undefined);
    },
  ),
  "wizard.cancel": wizardSessionHandler(
    "wizard.cancel",
    validateWizardCancelParams,
    async ({ params, respond, context }, session) => {
      const { sessionId } = params;
      if (params.closeInput) {
        session.close(new Error("The setup window was closed."));
        await whenAdmittedWizardSessionSettled(session);
        const status = readWizardStatus(session);
        context.purgeWizardSession(sessionId);
        respond(true, status, undefined);
        return;
      }
      const cancelled = session.cancel();
      const status = readWizardStatus(session);
      if (cancelled || status.status !== "running") {
        const purge = () => context.purgeWizardSession(sessionId);
        void whenAdmittedWizardSessionSettled(session).then(purge, purge);
      }
      respond(true, status, undefined);
    },
  ),
  "wizard.status": wizardSessionHandler(
    "wizard.status",
    validateWizardStatusParams,
    async ({ params, respond, context }, session) => {
      const { sessionId } = params;
      const status = readWizardStatus(session);
      if (status.status !== "running") {
        await whenAdmittedWizardSessionSettled(session);
      }
      context.purgeWizardSession(sessionId);
      respond(true, status, undefined);
    },
  ),
};
