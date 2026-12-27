import {
  ErrorCodes,
  errorShape,
  GatewayErrorDetailCodes,
} from "../../../packages/gateway-protocol/src/schema/error-codes.js";
import { resolveStateDir } from "../../config/paths.js";
import {
  getGatewayRestartDrainSignal,
  retainGatewayRootWorkAdmissionContinuation,
} from "../../process/gateway-work-admission.js";
import { getAsyncWorkSignal, trackAsyncWork } from "../../shared/async-work-scope.js";
import type { WizardSession } from "../../wizard/session.js";
import {
  SetupTargetLockedError,
  withSetupMigrationTargetLock,
} from "../../wizard/setup.migration-snapshot.js";
import {
  readGatewayDeviceReconnectSourceIdentity,
  readGatewayDeviceRevocationSignal,
  retainGatewayDeviceRevocation,
} from "../device-revocation.js";
import { captureOperatorToolGatewayContinuationContext } from "../server-plugin-in-process-authority.js";
import { bindWizardLoginOwner } from "../server-wizard-sessions.js";
import type { GatewayRequestOptions, RespondFn } from "./types.js";

const SETUP_ADMISSION_BUSY_MESSAGE =
  "OpenClaw setup is already in progress; try again when it finishes.";

let wizardSessionInProgress = false;
const wizardSessionAdmissionSettlements = new WeakMap<object, Promise<unknown>>();

const externalUrlHandoffs = new WeakSet<WizardSession>();
const detachedLogins = new WeakMap<object, { target: string; session: WizardSession }>();

export function noteWizardExternalUrlHandoff(session: WizardSession) {
  externalUrlHandoffs.add(session);
}

export class SetupAdmissionBusyError extends Error {}

export function respondSetupAdmissionBusy(respond: RespondFn): void {
  respond(
    false,
    undefined,
    errorShape(ErrorCodes.UNAVAILABLE, SETUP_ADMISSION_BUSY_MESSAGE, {
      retryable: true,
      details: { code: GatewayErrorDetailCodes.SETUP_ADMISSION_BUSY },
    }),
  );
}

export async function runExclusiveSystemAgentSetupActivation<T>(
  task: () => Promise<T>,
): Promise<T> {
  let admitted = false;
  try {
    return await withSetupMigrationTargetLock(resolveStateDir(), async () => {
      admitted = true;
      return await task();
    });
  } catch (error) {
    if (!admitted && error instanceof SetupTargetLockedError) {
      throw new SetupAdmissionBusyError(SETUP_ADMISSION_BUSY_MESSAGE);
    }
    throw error;
  }
}

export function whenAdmittedWizardSessionSettled(session: {
  whenSettled(): Promise<unknown>;
}): Promise<unknown> {
  return wizardSessionAdmissionSettlements.get(session) ?? session.whenSettled();
}

export async function createAdmittedWizardSession(
  createSession: () => WizardSession,
  lockSetupTarget = true,
): Promise<WizardSession | undefined> {
  if (wizardSessionInProgress) {
    return undefined;
  }
  wizardSessionInProgress = true;
  const gatewaySignal = getAsyncWorkSignal();
  const drainSignal = getGatewayRestartDrainSignal();
  const signal = gatewaySignal ? AbortSignal.any([gatewaySignal, drainSignal]) : drainSignal;
  let removeCloseListener: (() => void) | undefined;
  let releaseGatewayWork: (() => void) | null = null;
  const releaseSession = () => {
    removeCloseListener?.();
    releaseGatewayWork?.();
    wizardSessionInProgress = false;
  };
  try {
    const create = () => {
      signal.throwIfAborted();
      const session = createSession();
      const close = () =>
        session.close(
          new Error("Gateway is shutting down; restart it before continuing setup.", {
            cause: signal.reason,
          }),
        );
      signal.addEventListener("abort", close, { once: true });
      removeCloseListener = () => signal.removeEventListener("abort", close);
      return session;
    };
    let admissionSettled: Promise<unknown> | undefined;
    const session = lockSetupTarget
      ? await new Promise<WizardSession>((resolve, reject) => {
          admissionSettled = runExclusiveSystemAgentSetupActivation(async () => {
            const createdSession = create();
            resolve(createdSession);
            await createdSession.whenSettled();
          });
          void admissionSettled.catch(reject);
        })
      : create();
    const settled = trackAsyncWork(() => admissionSettled ?? session.whenSettled());
    wizardSessionAdmissionSettlements.set(session, settled);
    releaseGatewayWork = retainGatewayRootWorkAdmissionContinuation();
    void settled.then(releaseSession, releaseSession);
    return session;
  } catch (error) {
    releaseSession();
    if (error instanceof SetupAdmissionBusyError) {
      return undefined;
    }
    throw error;
  }
}

export async function startGatewayWizard(params: {
  request: GatewayRequestOptions;
  sessionId: string;
  connectionBound?: boolean | { externalUrlTarget: string };
  closeInputOnDisconnect?: boolean;
  lockSetupTarget?: boolean;
  assertCurrent?: () => void;
  admit?: (
    create: () => WizardSession,
    assertCurrent: () => void,
  ) => Promise<WizardSession | undefined>;
  createSession: (assertCurrent: () => void, authority?: AbortSignal) => WizardSession;
  respondStarted?: (session: WizardSession) => Promise<void>;
}): Promise<void> {
  const { client, context, respond } = params.request;
  const reject = (message: string) =>
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, message));
  if (context.wizardSessions.has(params.sessionId)) {
    reject("wizard session already exists");
    return;
  }
  const connection = params.connectionBound || params.closeInputOnDisconnect ? client : undefined;
  if (params.connectionBound && !connection) {
    reject("Client required");
    return;
  }
  let releaseDevice: (() => void) | undefined;
  let continuation: Awaited<ReturnType<typeof captureOperatorToolGatewayContinuationContext>>;
  const release = () => {
    releaseDevice?.();
    continuation?.release();
  };
  const target =
    typeof params.connectionBound === "object"
      ? params.connectionBound.externalUrlTarget
      : undefined;
  const source =
    target && connection
      ? readGatewayDeviceReconnectSourceIdentity(
          params.request.hasCurrentClientAuthority,
          connection,
        )
      : undefined;
  const revocation = readGatewayDeviceRevocationSignal(params.request.hasCurrentClientAuthority);
  const device = target ? revocation : undefined;
  let session: WizardSession | undefined;
  // A mobile browser can suspend the UI socket while the provider handles sign-in.
  // Only the work outlives that socket; wizard access stays bound to the original client.
  const handedOff = () =>
    continuation &&
    device &&
    session &&
    !connection?.invalidated &&
    externalUrlHandoffs.has(session);
  const assertCurrent = () => {
    device?.throwIfAborted();
    if (!handedOff()) {
      connection?.connectionSignal?.throwIfAborted();
    }
    params.assertCurrent?.();
    continuation?.assertCurrent();
  };
  try {
    releaseDevice = retainGatewayDeviceRevocation(params.request.hasCurrentClientAuthority);
    continuation = await captureOperatorToolGatewayContinuationContext();
    const previous = source && detachedLogins.get(source);
    if (previous && previous.target === target) {
      assertCurrent();
      if (previous.session.cancel()) {
        await whenAdmittedWizardSessionSettled(previous.session);
      }
    }
    const create = () => {
      assertCurrent();
      const createSession = () => {
        const authority =
          revocation && continuation
            ? AbortSignal.any([revocation, continuation.signal])
            : (revocation ?? continuation?.signal);
        return params.createSession(assertCurrent, authority);
      };
      return continuation ? continuation.run(createSession) : createSession();
    };
    session = await (params.admit?.(create, assertCurrent) ??
      createAdmittedWizardSession(create, params.lockSetupTarget));
  } catch (error) {
    release();
    throw error;
  }
  if (!session) {
    release();
    respondSetupAdmissionBusy(respond);
    return;
  }
  const started = session;
  void whenAdmittedWizardSessionSettled(started).then(release, release);
  try {
    assertCurrent();
  } catch {
    started.close(new Error("Setup is no longer available on this connection."));
    await whenAdmittedWizardSessionSettled(started);
    reject("Setup is no longer available on this connection.");
    return;
  }
  if (connection) {
    if (params.connectionBound) {
      bindWizardLoginOwner(started, connection);
    }
    const signal = connection.connectionSignal;
    const cancel = () => {
      if (!handedOff()) {
        started.close(new Error("Setup connection closed."));
      } else if (source && target) {
        detachedLogins.set(source, { target, session: started });
      }
    };
    const authority =
      device && continuation ? AbortSignal.any([device, continuation.signal]) : undefined;
    const revoke = () => started.close(new Error("Setup authorization ended."));
    authority?.addEventListener("abort", revoke, { once: true });
    signal?.addEventListener("abort", cancel, { once: true });
    const settled = () => {
      if (source && detachedLogins.get(source)?.session === started) {
        detachedLogins.delete(source);
      }
      signal?.removeEventListener("abort", cancel);
      authority?.removeEventListener("abort", revoke);
      if (signal?.aborted || connection.invalidated) {
        context.purgeWizardSession(params.sessionId);
      }
    };
    void whenAdmittedWizardSessionSettled(started).then(settled, settled);
  }
  context.wizardSessions.set(params.sessionId, started);
  if (params.respondStarted) {
    await params.respondStarted(started);
    return;
  }
  respond(true, { sessionId: params.sessionId, done: false, status: "running" }, undefined);
}
