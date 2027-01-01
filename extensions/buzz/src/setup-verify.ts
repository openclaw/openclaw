import { addTimerTimeoutGraceMs } from "openclaw/plugin-sdk/number-runtime";
import { sleep, type RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";

const GATEWAY_RELOAD_POLL_MS = 500;

function hasSuccessfulBuzzProbe(payload: unknown, accountId: string, target: string): boolean {
  const accounts = (
    payload as
      | {
          channelAccounts?: Record<
            string,
            Array<{ accountId?: string; probe?: { ok?: boolean; rooms?: Array<{ id?: string }> } }>
          >;
        }
      | undefined
  )?.channelAccounts?.buzz;
  return Boolean(
    accounts?.some(
      (account) =>
        account.accountId === accountId &&
        account.probe?.ok === true &&
        account.probe.rooms?.some((room) => room.id === target),
    ),
  );
}

function isGatewayNotRunningError(error: unknown): boolean {
  const message =
    error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return (
    message.includes("econnrefused") ||
    message.includes("connection refused") ||
    message.includes("no listener")
  );
}

export async function verifyBuzzAfterSetup(params: {
  accountId: string;
  target: string;
  runtime: RuntimeEnv;
}): Promise<void> {
  try {
    const { callGatewayFromCli } = await import("openclaw/plugin-sdk/gateway-runtime");
    const reloadMs = resolveTimeoutMs("plugin.buzz.setup.reload", 15_000);
    const reloadDeadline = performance.now() + reloadMs;
    let reloadPending = false;
    while (true) {
      try {
        const configState = (await callGatewayFromCli(
          "config.get",
          {
            timeout: String(
              Math.min(
                resolveTimeoutMs("plugin.buzz.setup.config-status", 5_000),
                Math.max(1, Math.ceil(reloadDeadline - performance.now())),
              ),
            ),
            json: true,
          },
          {},
          { expectFinal: false, progress: false },
        )) as {
          appliedConfigHash?: string | null;
          configRevisionHash?: string;
        };
        if (!configState.configRevisionHash) {
          throw new Error("Gateway config status did not include a saved revision hash");
        }
        if (configState.appliedConfigHash === configState.configRevisionHash) {
          break;
        }
        if (!reloadPending) {
          params.runtime.log("Buzz config saved. Waiting for the Gateway to apply it...");
          reloadPending = true;
        }
      } catch (error) {
        if (!reloadPending || !isGatewayNotRunningError(error)) {
          throw error;
        }
      }
      const remainingMs = reloadDeadline - performance.now();
      if (remainingMs <= 0) {
        throw new Error(
          `Gateway did not apply the saved Buzz configuration within ${reloadMs / 1000} seconds`,
        );
      }
      await sleep(Math.min(GATEWAY_RELOAD_POLL_MS, remainingMs));
    }
    const probeMs = resolveTimeoutMs("plugin.buzz.setup.probe", 10_000);
    const status = await callGatewayFromCli(
      "channels.status",
      { timeout: String(addTimerTimeoutGraceMs(probeMs, 5_000) ?? probeMs), json: true },
      { channel: "buzz", probe: true, timeoutMs: probeMs },
      { expectFinal: false, progress: false },
    );
    if (!hasSuccessfulBuzzProbe(status, params.accountId, params.target)) {
      params.runtime.log(
        `Buzz config was saved and applied, but the Gateway did not confirm authenticated membership in ${params.target}. Run \`openclaw channels status --probe\` before sending.`,
      );
      return;
    }
    params.runtime.log(
      "Buzz authenticated successfully and the configured room membership is visible.",
    );
  } catch (error) {
    if (isGatewayNotRunningError(error)) {
      params.runtime.log("Buzz config was saved. Start OpenClaw to connect: openclaw gateway");
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    params.runtime.log(
      `Buzz config was saved, but post-setup verification did not complete: ${message}. Run \`openclaw channels status --probe\` after the Gateway reloads.`,
    );
  }
}
