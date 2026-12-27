import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { OpenClawPluginToolContext } from "../plugins/tool-types.js";
import { shellEscape } from "../shared/shell-quote.js";
import type { AdmittedRunOperatorAuthority } from "./admitted-run-context.js";
import { isAgentToolExecutionAvailable } from "./agent-tool-availability.js";
import type { AnyAgentTool } from "./agent-tools.types.js";
import { getGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";
import { hasSessionControlAuthority } from "./tools/sessions-operator-authority.js";

type Request = {
  owner: object;
  signal?: AbortSignal;
  active: boolean;
  used: boolean;
  exchange?: AbortController;
};
const calls = new AsyncLocalStorage<Request>();

export async function withPluginExecCall<T>(
  owner: object,
  signal: AbortSignal | undefined,
  run: () => Promise<T>,
) {
  const call: Request = { owner, signal, active: true, used: false };
  try {
    return await calls.run(call, run);
  } finally {
    call.active = false;
    call.exchange?.abort(new Error("The invoking plugin tool has returned."));
  }
}

export function installedSkillCallSignal(owner: object): AbortSignal {
  const call = calls.getStore();
  if (!call?.active || call.owner !== owner) {
    throw new Error("An installed skill exchange requires its own active tool call.");
  }
  // The factory and turn can outlive execute(). A detached exchange must settle when its tool returns.
  const exchange = (call.exchange ??= new AbortController());
  return call.signal ? AbortSignal.any([call.signal, exchange.signal]) : exchange.signal;
}

export function bindSessionExec(params: {
  owner: object;
  authority: AdmittedRunOperatorAuthority;
  resolve: () => AnyAgentTool | undefined;
  assertCurrent: () => void;
  signals: (AbortSignal | undefined)[];
}): NonNullable<OpenClawPluginToolContext<2>["sessionExec"]> {
  return async ({ argv, timeoutSeconds, signal }) => {
    const call = calls.getStore();
    if (!call?.active || call.used || call.owner !== params.owner) {
      throw new Error("Session exec requires an active tool call.");
    }
    const active = AbortSignal.any(
      [...params.signals, params.authority.signal, call.signal, signal].filter(
        (s): s is AbortSignal => Boolean(s),
      ),
    );
    active.throwIfAborted();
    params.assertCurrent();
    const exec = params.resolve();
    if (
      !exec ||
      exec.name !== "exec" ||
      !isAgentToolExecutionAvailable(exec) ||
      !hasSessionControlAuthority(params.authority)
    ) {
      throw new Error("Session exec is unavailable for this caller.");
    }
    getGatewayToolCallerIdentity()?.assertToolAllowed?.("exec");
    if (
      process.platform === "win32" ||
      !argv.length ||
      argv.some((arg) => typeof arg !== "string" || arg.includes("\0"))
    ) {
      throw new Error("Session exec requires POSIX command arguments.");
    }
    call.used = true;
    return exec.execute(
      randomUUID(),
      { command: argv.map(shellEscape).join(" "), awaitResults: true, timeoutSeconds },
      active,
    );
  };
}
