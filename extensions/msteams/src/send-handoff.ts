import { AsyncLocalStorage } from "node:async_hooks";
import type { Interceptor, Middleware } from "@microsoft/teams.common";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { captureEffectAuthority } from "openclaw/plugin-sdk/fetch-runtime";

export type MSTeamsSendHandoff = {
  assertDirectAdapterHandoff?: () => void;
  onPlatformSendDispatch?: () => Promise<void>;
};

const connectorHandoff = new AsyncLocalStorage<MSTeamsSendHandoff>();

function notDispatched(error: unknown): PlatformMessageNotDispatchedError {
  return error instanceof PlatformMessageNotDispatchedError
    ? error
    : new PlatformMessageNotDispatchedError(
        error instanceof Error ? error.message : "Teams delivery authority closed",
        { cause: error, retryable: false },
      );
}

export function assertMSTeamsSendHandoff(handoff?: MSTeamsSendHandoff): void {
  try {
    handoff?.assertDirectAdapterHandoff?.();
  } catch (error) {
    throw notDispatched(error);
  }
}

export function withMSTeamsConnectorHandoff<T>(
  handoff: MSTeamsSendHandoff,
  send: (current: MSTeamsSendHandoff) => Promise<T>,
): Promise<T> {
  const current =
    handoff.assertDirectAdapterHandoff || handoff.onPlatformSendDispatch
      ? handoff
      : (connectorHandoff.getStore() ?? handoff);
  return connectorHandoff.run(current, () => send(current));
}

export async function prepareMSTeamsConnectorRequest(): Promise<(() => void) | undefined> {
  const handoff = connectorHandoff.getStore();
  if (!handoff) {
    return undefined;
  }
  const assertCurrent = handoff.assertDirectAdapterHandoff
    ? () => assertMSTeamsSendHandoff(handoff)
    : undefined;
  assertCurrent?.();
  try {
    await handoff.onPlatformSendDispatch?.();
  } catch (error) {
    throw notDispatched(error);
  }
  return assertCurrent;
}

export const msteamsConnectorEffectMiddleware: Middleware = {
  invoke: (_context, next) => captureEffectAuthority().initiate(next),
};

export const msteamsConnectorHandoffInterceptor: Interceptor = {
  request: async ({ config }) => {
    const assertCurrent = await prepareMSTeamsConnectorRequest();
    if (!assertCurrent) {
      return config;
    }
    const transforms = config.transformRequest;
    config.transformRequest = [
      ...(Array.isArray(transforms) ? transforms : transforms ? [transforms] : []),
      (data: unknown) => {
        assertCurrent();
        return data;
      },
    ];
    const beforeRedirect = config.beforeRedirect;
    config.beforeRedirect = (...args) => {
      beforeRedirect?.(...args);
      assertCurrent();
    };
    return config;
  },
};
