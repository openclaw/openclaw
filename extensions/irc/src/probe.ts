import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { resolveIrcAccount } from "./accounts.js";
import { connectIrcClient } from "./client.js";
import { buildIrcConnectOptions } from "./connect-options.js";
import type { CoreConfig, IrcProbe } from "./types.js";

export async function probeIrc(
  cfg: CoreConfig,
  opts?: { accountId?: string; timeoutMs?: number },
): Promise<IrcProbe> {
  const account = resolveIrcAccount({ cfg, accountId: opts?.accountId });
  const base: IrcProbe = {
    ok: false,
    host: account.host,
    port: account.port,
    tls: account.tls,
    nick: account.nick,
  };

  if (!account.configured) {
    return {
      ...base,
      error: "missing host or nick",
    };
  }

  const started = performance.now();
  try {
    const connectOptions = buildIrcConnectOptions(account, {
      cfg,
      connectTimeoutMs: opts?.timeoutMs ?? resolveTimeoutMs("plugin.irc.probe-connect", 8_000, cfg),
    });
    delete connectOptions.nickserv;
    const client = await connectIrcClient(connectOptions);
    const elapsed = performance.now() - started;
    client.quit("probe");
    return {
      ...base,
      ok: true,
      latencyMs: elapsed,
    };
  } catch (err) {
    return {
      ...base,
      error:
        err instanceof Error ? err.message : typeof err === "string" ? err : JSON.stringify(err),
    };
  }
}
