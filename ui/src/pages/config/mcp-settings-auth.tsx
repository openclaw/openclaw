import type { McpAuthStatusResult } from "@openclaw/gateway-protocol";
import { resolveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import { createMemo, Errored, Loading } from "solid-js";
import type { ApplicationContext } from "../../app/context-types.ts";
import { hasOperatorReadAccess } from "../../app/operator-access.ts";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { RetryAction } from "../../components/solid/settings-ui.tsx";
import { formatUiError } from "../../lib/format-error.ts";
import { createTimeout } from "../../lib/reactive/timers.ts";
import { useVisiblePoll } from "../../lib/reactive/visible-poll.ts";
import { createSettingsStatus } from "./settings-status.ts";

export function createMcpSettingsAuth(context: ApplicationContext) {
  const expiry = createTimeout(() => auth.refresh());
  const auth = createSettingsStatus<McpAuthStatusResult>(context, {
    method: "mcp.authStatus",
    access: hasOperatorReadAccess,
    configHash: "appliedConfigHash",
    onConnectionChange: () => expiry.cancel(),
    onStatus: ({ recheckAfterMs }) => {
      expiry.cancel();
      if (recheckAfterMs !== undefined) {
        expiry.schedule(resolveTimerTimeoutMs(recheckAfterMs, 1));
      }
    },
  });
  const grants = createMemo(() => {
    const current = auth.result();
    return auth.client() &&
      !auth.configProjection.read().state.configNeedsApply &&
      current?.isCurrent()
      ? new Map(
          current.status.servers.map(({ serverName, state, missingAllowedScopes }) => [
            serverName,
            { signedIn: state === "authorized", missingAllowedScopes },
          ]),
        )
      : undefined;
  });
  useVisiblePoll(
    15_000,
    () => {
      if (!auth.pending()) {
        auth.refresh();
      }
    },
    { enabled: () => Array.from(grants()?.values() ?? []).some((grant) => grant.signedIn) },
  );
  function ReadError() {
    return (
      <Errored
        fallback={(error, reset) => (
          <InlineAlert
            tone="danger"
            action={
              <RetryAction
                type="button"
                onRetry={() => {
                  auth.refresh();
                  reset();
                }}
              />
            }
          >
            {formatUiError(error())}
          </InlineAlert>
        )}
      >
        <Loading on={auth.requestKey()}>{auth.read() && undefined}</Loading>
      </Errored>
    );
  }
  return {
    ...auth,
    signedIn: (name: string) => grants()?.get(name)?.signedIn,
    missingAllowedScopes: (name: string) => grants()?.get(name)?.missingAllowedScopes === true,
    ReadError,
  };
}
