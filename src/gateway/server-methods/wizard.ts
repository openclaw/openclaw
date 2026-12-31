import { randomUUID } from "node:crypto";
import {
  ErrorCodes,
  errorShape,
  GatewayErrorDetailCodes,
  validateWizardCancelParams,
  validateWizardNextParams,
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
import { resolveGatewayOperatorRoleActor } from "../operator-role-policy.js";
import {
  canAccessWizardSession,
  hasOnlyLocalDesktopReaders,
  holdWizardTerminalResult,
  noteWizardReader,
  retireExpiredDesktopSession,
  takeWizardTerminalResult,
} from "../server-wizard-sessions.js";
import { formatForLog } from "../ws-log.js";
import { isLocalDesktopClient } from "./gateway-personal-caller.js";
import {
  noteWizardExternalUrlHandoff,
  startGatewayWizard,
  whenAdmittedWizardSessionSettled,
} from "./setup-admission.js";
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
    if (error instanceof ExitError && error.code === 0) {
      return;
    }
    throw error;
  }
}

async function readWizardStatus(session: WizardSession) {
  await session.waitForDesktopCommit();
  return {
    status: session.getStatus(),
    error: session.getError(),
    ...(session.getDesktopOutcome() ? { desktopOutcome: session.getDesktopOutcome() } : {}),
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

const initialOffPrompts = new WeakSet<WizardStep>();

export const wizardHandlers: GatewayRequestHandlers = {
  "wizard.start": async (request) => {
    const { params, respond, context } = request;
    if (!assertValidParams(params, validateWizardStartParams, "wizard.start", respond)) {
      return;
    }
    const sessionId = randomUUID();
    const flow = params.flow ?? "setup";
    const operatorProfile =
      flow === "channels" ? await resolveChannelSetupOperatorProfile(request) : undefined;
    const action = params.desktopAction;
    const service = context.gatewayComputerService;
    const local = isLocalDesktopClient(request.client);
    if (
      flow === "desktop" &&
      (!service ||
        !action ||
        (action !== "off" &&
          (!local ||
            !(await (await import("../desktop/computer-target.js")).desktopSetupSupported()))))
    ) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.UNAVAILABLE,
          "Use a local X11 session on the Gateway computer for desktop setup or testing.",
        ),
      );
      return;
    }
    const turningOff = flow === "desktop" && action === "off";
    if (turningOff) {
      const runningId = context.findRunningWizard();
      const running = runningId && context.wizardSessions.get(runningId);
      const step = running && running.getCurrentStep();
      if (
        running &&
        step &&
        initialOffPrompts.has(step) &&
        !running.signal.aborted &&
        canAccessWizardSession(running, request.client)
      ) {
        respond(
          true,
          {
            sessionId: runningId,
            done: false,
            status: "running",
            step: sanitizeWizardStepForClient(step),
          },
          undefined,
        );
        return;
      }
    }
    const createSession = (assertCurrent: () => void, authority?: AbortSignal) =>
      new WizardSession((prompter, signal, wizardSession) =>
        runHostedWizard(async (runtime) => {
          if (flow === "channels") {
            return context.channelWizardRunner(
              {
                channel: params.channel,
                onConfigured: (accounts) => wizardSession.setConfiguredAccounts(accounts),
                beforePersistentEffect: async () => wizardSession.lockCancellation(),
                assertPersistentEffectCurrent: () => wizardSession.assertPersistentEffectCurrent(),
                ...(operatorProfile ? { operatorProfile } : {}),
              },
              runtime,
              prompter,
            );
          }
          const canOffer = () => local && hasOnlyLocalDesktopReaders(wizardSession);
          const desktopSetupScope: NonNullable<OnboardOptions["desktopSetupScope"]> = {
            canOffer,
            enterDesktopPrompts: () => wizardSession.enterDesktopPrompts(),
            onTest: (target, path, result) => service?.desktopTests.record(target, path, result),
            onApprovalChanged: (path) => service?.invalidateDesktopApproval(path),
            onDesktopCommit: (...args) => wizardSession.trackDesktopCommit(...args),
            signal: authority ? AbortSignal.any([signal, authority]) : signal,
            assertCurrent() {
              authority?.throwIfAborted();
              if (flow === "setup" && !canOffer()) {
                throw new Error("Continue desktop setup on the Gateway computer.");
              }
              assertCurrent();
              wizardSession.assertPersistentEffectCurrent();
            },
          };
          if (flow === "desktop") {
            if (!service || !action) {
              throw new Error("Desktop setup unavailable");
            }
            wizardSession.beginDesktopSetup();
            const { runGatewayDesktopWizard } = await import("../desktop/computer-setup-wizard.js");
            return runGatewayDesktopWizard(action, prompter, desktopSetupScope);
          }
          return context.wizardRunner(
            {
              mode: params.mode,
              workspace: params.workspace,
              installDaemon: params.installDaemon,
              desktopSetupScope,
            },
            runtime,
            prompter,
          );
        }),
      );
    await startGatewayWizard({
      request,
      sessionId,
      closeInputOnDisconnect: flow === "channels",
      connectionBound: flow === "desktop",
      lockSetupTarget: flow !== "channels",
      createSession,
      respondStarted: async (session) => {
        const { wizardSessions, purgeWizardSession } = context;
        const retire = () => {
          if (wizardSessions.get(sessionId) === session) {
            retireExpiredDesktopSession(session, () => purgeWizardSession(sessionId));
          }
        };
        void whenAdmittedWizardSessionSettled(session).then(retire, retire);
        const result = await session.next();
        if (turningOff && result.step?.type === "note") {
          initialOffPrompts.add(result.step);
        }
        if (result.done) {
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
        await whenAdmittedWizardSessionSettled(session);
        holdWizardTerminalResult(context.wizardSessions, sessionId, session, result);
        context.purgeWizardSession(sessionId);
      }
      respond(true, result, undefined);
      if (result.step?.externalUrl) {
        noteWizardExternalUrlHandoff(session);
      }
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
        const status = await readWizardStatus(session);
        context.purgeWizardSession(sessionId);
        respond(true, status, undefined);
        return;
      }
      const cancelled = session.cancel();
      const status = await readWizardStatus(session);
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
      const status = await readWizardStatus(session);
      if (status.status !== "running") {
        await whenAdmittedWizardSessionSettled(session);
      }
      context.purgeWizardSession(sessionId);
      respond(true, status, undefined);
    },
  ),
};
