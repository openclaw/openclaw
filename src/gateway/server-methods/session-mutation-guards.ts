import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { PreparedQuestionCallerRead } from "../../agents/harness/host-private-capabilities.js";
import { withSessionPendingInputAuthorityGuard } from "../../config/sessions/session-pending-input-authority.js";
import {
  captureExternalSessionCommitGuard,
  composeSessionSourceAssertion,
  type SessionSourceAssertion,
} from "../../config/sessions/session-source-authority.js";
import { isGatewayWorkerApprovalMethod } from "../../infra/approval-gateway-runtime-methods.js";
import { createOperatorAuthorityInactiveError } from "../../infra/operator-authority-error.js";
import type { SessionOperatorScope } from "../../shared/session-method-scopes-base.js";
import {
  readGatewayDeviceRevocationGuard,
  readGatewayDeviceSourceAuthority,
} from "../device-revocation.js";
import type { ExpectedProfileBinding } from "../expected-profile.js";
import { isInternalApprovalCommitGuard } from "../internal-approval-authority.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import type {
  GatewayRequestHandlerOptions,
  GatewayRequestOptions,
  SessionMutationAuthorization,
} from "./types.js";

type RequestMutationOptions = Pick<
  GatewayRequestHandlerOptions,
  "req" | "client" | "signal" | "hasCurrentClientAuthority" | "sessionMutationCommitGuard"
>;

type RequestMutationAuthorityBase = {
  assertPreparationCurrent: () => void;
  questionCallerRead?: PreparedQuestionCallerRead;
  assertCurrent: () => void;
  assertLifetimeCurrent: () => void;
  assertAdmittedInputCurrent?: () => void;
  expectedProfileBinding?: ExpectedProfileBinding;
  sessionScope?: SessionOperatorScope;
};

type GatewayRequestMutationAuthority = RequestMutationAuthorityBase &
  ({ family: "worker"; assertWorkerCurrent: () => void } | { family: "native-compatibility" });

const requestMutationAuthorities = new WeakMap<object, GatewayRequestMutationAuthority>();

export const inheritMainRefusal =
  "inherit-main requires a current direct operator with admin access. Ask an admin to create this agent, or choose Default access or Restricted.";

function bindRequestMutationAuthority(
  options: RequestMutationOptions & { params?: Record<string, unknown> },
  authority: GatewayRequestMutationAuthority,
): void {
  const { req, client, hasCurrentClientAuthority } = options;
  const params = options.params ?? req.params;
  if (
    req.method === "agents.create" &&
    isRecord(params) &&
    params.accessPreset === "inherit-main"
  ) {
    const source = readGatewayDeviceSourceAuthority(hasCurrentClientAuthority);
    const signal = client?.internal?.operatorRunAuthority?.signal;
    const assertSource = () => {
      if (!source?.() || signal?.aborted) {
        throw new SessionMutationAuthorizationChangedError({
          code: "INVALID_REQUEST",
          message: inheritMainRefusal,
        });
      }
    };
    authority.assertCurrent = composeSessionSourceAssertion([
      authority.assertCurrent,
      assertSource,
    ]);
  }
  requestMutationAuthorities.set(options, authority);
}

function captureDeviceSourceAssertion({
  req,
  signal,
  hasCurrentClientAuthority,
}: RequestMutationOptions): (() => void) | undefined {
  if (req.method !== "wake") {
    return undefined;
  }
  const sourceCurrent = readGatewayDeviceSourceAuthority(hasCurrentClientAuthority);
  if (!sourceCurrent) {
    return undefined;
  }
  const capturedAt = performance.now();
  return () => {
    signal?.throwIfAborted();
    if (!sourceCurrent()) {
      throw createOperatorAuthorityInactiveError(
        "source-invalidated",
        "source-current",
        capturedAt,
      );
    }
  };
}

export function readGatewayRequestMutationAuthority(
  options: RequestMutationOptions,
): GatewayRequestMutationAuthority {
  const retained = requestMutationAuthorities.get(options);
  if (retained) {
    return retained;
  }
  const { client, signal, hasCurrentClientAuthority, sessionMutationCommitGuard } = options;
  const assertNotAborted = () => signal?.throwIfAborted();
  const assertLifetimeCurrent = composeSessionSourceAssertion(
    [captureExternalSessionCommitGuard(sessionMutationCommitGuard)],
    (assertSource) => {
      assertNotAborted();
      assertSource();
    },
  );
  const assertAdmittedInputCurrent =
    sessionMutationCommitGuard ?? captureDeviceSourceAssertion(options);
  const lifetime = {
    assertPreparationCurrent: assertNotAborted,
    assertCurrent: assertLifetimeCurrent,
    assertLifetimeCurrent,
    ...(assertAdmittedInputCurrent ? { assertAdmittedInputCurrent } : {}),
  };
  const authority: GatewayRequestMutationAuthority =
    !sessionMutationCommitGuard &&
    !client?.internal?.agentRuntimeIdentity &&
    readGatewayDeviceRevocationGuard(hasCurrentClientAuthority)
      ? { ...lifetime, family: "worker", assertWorkerCurrent: assertNotAborted }
      : {
          ...lifetime,
          family: "native-compatibility",
        };
  bindRequestMutationAuthority(options, authority);
  return authority;
}

export function bindInProcessRequestMutationAuthority<T extends GatewayRequestOptions>(
  options: T,
  assertSourceCurrent: (() => void) | undefined,
  assertPreparationCurrent: (() => void) | undefined,
  questionCallerRead?: PreparedQuestionCallerRead,
): T {
  const { signal } = options;
  const commitGuard: SessionSourceAssertion | undefined = options.sessionMutationCommitGuard;
  if (
    isGatewayWorkerApprovalMethod(options.req.method) &&
    isInternalApprovalCommitGuard(commitGuard)
  ) {
    const assertWorkerCurrent = () => {
      signal?.throwIfAborted();
      commitGuard?.();
    };
    bindRequestMutationAuthority(options, {
      family: "worker",
      assertPreparationCurrent: assertWorkerCurrent,
      assertCurrent: assertWorkerCurrent,
      assertLifetimeCurrent: assertWorkerCurrent,
      assertWorkerCurrent,
    });
  } else if (
    (!commitGuard || commitGuard.prepareSessionSource) &&
    (!options.hasCurrentClientAuthority ||
      readGatewayDeviceRevocationGuard(options.hasCurrentClientAuthority))
  ) {
    const assertLifetimeCurrent = composeSessionSourceAssertion([commitGuard], (assertSource) => {
      signal?.throwIfAborted();
      assertSource();
    });
    bindRequestMutationAuthority(options, {
      family: "worker",
      assertPreparationCurrent: () => signal?.throwIfAborted(),
      assertCurrent: assertLifetimeCurrent,
      assertLifetimeCurrent,
      assertWorkerCurrent: assertLifetimeCurrent,
    });
  }
  if (!assertSourceCurrent && !assertPreparationCurrent && !questionCallerRead) {
    return options;
  }
  const source = readGatewayRequestMutationAuthority(options);
  requestMutationAuthorities.set(options, {
    ...source,
    questionCallerRead,
    assertPreparationCurrent: () => {
      source.assertPreparationCurrent();
      assertPreparationCurrent?.();
    },
    ...(assertSourceCurrent
      ? {
          assertAdmittedInputCurrent: composeSessionSourceAssertion([
            captureDeviceSourceAssertion(options),
            assertSourceCurrent,
          ]),
        }
      : {}),
  });
  return options;
}

export function bindGatewayRequestHandlerMutationAuthority<T extends GatewayRequestHandlerOptions>(
  request: GatewayRequestOptions,
  handler: T,
  expectedProfileBinding: ExpectedProfileBinding | undefined,
  sessionScope?: SessionOperatorScope,
  assertInvocationCurrent?: SessionSourceAssertion,
): T {
  const source = readGatewayRequestMutationAuthority(request);
  const retainedProfileBinding = expectedProfileBinding ?? source.expectedProfileBinding;
  const retainedSessionScope = sessionScope ?? source.sessionScope;
  const transportGuard = handler.sessionMutationCommitGuard;
  if (assertInvocationCurrent) {
    handler.sessionMutationCommitGuard = composeSessionSourceAssertion([
      assertInvocationCurrent,
      captureExternalSessionCommitGuard(transportGuard),
    ]);
  }
  const { signal } = handler;
  const assertCurrent = composeSessionSourceAssertion(
    [
      source.family === "worker" ? source.assertWorkerCurrent : undefined,
      captureExternalSessionCommitGuard(handler.sessionMutationCommitGuard),
    ],
    (assertSources) => {
      signal?.throwIfAborted();
      assertSources();
    },
  );
  const authority: GatewayRequestMutationAuthority = {
    assertPreparationCurrent: source.assertPreparationCurrent,
    questionCallerRead: source.questionCallerRead,
    assertCurrent,
    assertLifetimeCurrent: source.assertLifetimeCurrent,
    expectedProfileBinding: retainedProfileBinding,
    sessionScope: retainedSessionScope,
    ...(source.family === "worker"
      ? { family: "worker" as const, assertWorkerCurrent: source.assertWorkerCurrent }
      : { family: "native-compatibility" as const }),
  };
  if (source.assertAdmittedInputCurrent) {
    const assertAdmittedInputCurrent = source.assertAdmittedInputCurrent;
    const assertTransferredHandlerCurrent = () => {
      if (transportGuard !== request.sessionMutationCommitGuard) {
        transportGuard?.();
      }
    };
    authority.assertAdmittedInputCurrent = () => {
      assertTransferredHandlerCurrent();
      assertAdmittedInputCurrent();
    };
    const authorization = handler.sessionMutationAuthorization;
    if (authorization) {
      const admitted = authorization.admittedInputAuthority;
      const assertAdmittedSourceCurrent = authorization.assertAdmittedSourceCurrent;
      handler.sessionMutationAuthorization = {
        ...authorization,
        ...(assertAdmittedSourceCurrent
          ? {
              assertAdmittedSourceCurrent: () => {
                assertTransferredHandlerCurrent();
                assertAdmittedSourceCurrent();
              },
            }
          : {}),
        ...(admitted
          ? {
              admittedInputAuthority: withSessionPendingInputAuthorityGuard(
                admitted,
                assertTransferredHandlerCurrent,
              ),
            }
          : {}),
        assertAdmittedInputCurrent: () => {
          assertTransferredHandlerCurrent();
          (authorization.assertAdmittedInputCurrent ?? authorization.assertCurrent)();
        },
      };
    }
  }
  bindRequestMutationAuthority(handler, authority);
  return handler;
}

export function retainForwardedSessionMutationAuthorization(
  authorization: SessionMutationAuthorization,
  source: SessionMutationAuthorization | undefined,
): SessionMutationAuthorization {
  let releaseSource = source?.retain?.();
  if (!releaseSource) {
    return authorization;
  }
  return {
    ...authorization,
    release: () => {
      try {
        authorization.release?.();
      } finally {
        releaseSource?.();
        releaseSource = undefined;
      }
    },
    takeRelease: () => {
      const releaseAuthorization = authorization.takeRelease?.() ?? authorization.release;
      const releaseRetainedSource = releaseSource;
      releaseSource = undefined;
      return () => {
        try {
          releaseAuthorization?.();
        } finally {
          releaseRetainedSource?.();
        }
      };
    },
  };
}

export function withSessionMutationCommitGuard(
  authorization: SessionMutationAuthorization | undefined,
  assertCommitAllowed: (() => void) | undefined,
  assertExpectedProfile: (() => void) | undefined,
  assertAdmittedSourceCurrent?: () => void,
): SessionMutationAuthorization | undefined {
  if (!assertCommitAllowed && !assertExpectedProfile) {
    return authorization;
  }
  const assertAdmittedInputCurrent = composeSessionSourceAssertion([
    assertAdmittedSourceCurrent,
    authorization?.assertAdmittedInputCurrent ?? authorization?.assertCurrent,
  ]);
  const admitted = authorization?.admittedInputAuthority;
  const withCommitGuards = <T>(consume: () => T): T => {
    assertExpectedProfile?.();
    assertCommitAllowed?.();
    return consume();
  };
  return {
    ...authorization,
    assertAdmittedSourceCurrent: composeSessionSourceAssertion([
      assertAdmittedSourceCurrent,
      authorization?.assertAdmittedSourceCurrent,
    ]),
    ...(authorization?.prepareWorkerGrant
      ? {
          prepareWorkerGrant: async (target) => {
            const prepared = await withCommitGuards(() =>
              authorization.prepareWorkerGrant!(target),
            );
            const wrap =
              <Args extends unknown[]>(assertSource: (...args: Args) => void) =>
              (...args: Args) =>
                withCommitGuards(() => assertSource(...args));
            return {
              ...prepared,
              assertCurrent: wrap(prepared.assertCurrent),
              assertLifetimeCurrent: wrap(prepared.assertLifetimeCurrent),
              ...(prepared.transaction
                ? {
                    transaction: {
                      ...prepared.transaction,
                      assertCurrent: wrap(prepared.transaction.assertCurrent),
                    },
                  }
                : {}),
            };
          },
        }
      : {}),
    assertAdmittedInputCurrent,
    ...(admitted
      ? {
          admittedInputAuthority: assertAdmittedSourceCurrent
            ? withSessionPendingInputAuthorityGuard(admitted, assertAdmittedSourceCurrent)
            : admitted,
        }
      : {}),
    ...(authorization?.withCurrent
      ? {
          withCurrent: <T>(consume: () => T) =>
            authorization.withCurrent!(() => withCommitGuards(consume)),
        }
      : {}),
    ...(authorization?.withPreparedCurrent
      ? {
          withPreparedCurrent: <T>(
            facts: Parameters<NonNullable<SessionMutationAuthorization["withPreparedCurrent"]>>[0],
            consume: () => T,
            assertSourceCurrent: () => void,
          ) =>
            authorization.withPreparedCurrent!(
              facts,
              () => withCommitGuards(consume),
              assertSourceCurrent,
            ),
        }
      : {}),
    assertCurrent: composeSessionSourceAssertion([
      assertExpectedProfile,
      assertCommitAllowed,
      authorization?.assertCurrent,
    ]),
    assertTargetCurrent: (target) =>
      withCommitGuards(() => authorization?.assertTargetCurrent(target)),
  };
}
