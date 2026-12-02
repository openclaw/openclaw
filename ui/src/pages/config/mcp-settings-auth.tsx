import type { McpAuthStatusResult } from "@openclaw/gateway-protocol";
import { resolveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import { createMemo, Errored, Loading } from "solid-js";
import type { ApplicationContext } from "../../app/context-types.ts";
import { hasOperatorReadAccess } from "../../app/operator-access.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { createTimeout } from "../../lib/reactive/timers.ts";
import { createSettingsStatus } from "./settings-status.ts";
import { ConfigReadError } from "./view-readiness.tsx";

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
          current.status.servers.map(({ serverName, state }) => [
            serverName,
            state === "authorized",
          ]),
        )
      : undefined;
  });
  function ReadError() {
    return (
      <Errored
        fallback={(error, reset) => (
          <ConfigReadError
            message={formatUiError(error())}
            onRetry={() => {
              auth.refresh();
              reset();
            }}
          />
        )}
      >
        <Loading on={auth.requestKey()}>{auth.read() && undefined}</Loading>
      </Errored>
    );
  }
  return { ...auth, signedIn: (name: string) => grants()?.get(name), ReadError };
}
