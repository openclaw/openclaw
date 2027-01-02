import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { OpenClawPluginToolContext } from "../plugins/tool-types.js";
import { isAgentToolExecutionAvailable } from "./agent-tool-availability.js";
import type { AnyAgentTool } from "./agent-tools.types.js";
import { wholeFileTextForPath } from "./sessions/tools/read-page.js";
import { getGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";

type Call = { owner: object; signal?: AbortSignal; active: boolean };
const calls = new AsyncLocalStorage<Call>();

export async function withPluginFileReadCall<T>(
  owner: object,
  signal: AbortSignal | undefined,
  run: () => Promise<T>,
) {
  const call = { owner, signal, active: true };
  try {
    return await calls.run(call, run);
  } finally {
    call.active = false;
  }
}

export function bindSessionFileRead(params: {
  owner: object;
  resolve: () => AnyAgentTool | undefined;
  assertCurrent: () => void;
  signals: (AbortSignal | undefined)[];
}): NonNullable<OpenClawPluginToolContext["sessionFileRead"]> {
  return async ({ path, signal }) => {
    const call = calls.getStore();
    if (!call?.active || call.owner !== params.owner) {
      throw new Error("Session file read requires an active tool call.");
    }
    const active = AbortSignal.any(
      [...params.signals, call.signal, signal].filter((s): s is AbortSignal => Boolean(s)),
    );
    active.throwIfAborted();
    params.assertCurrent();
    const read = params.resolve();
    if (!read || read.name !== "read" || !isAgentToolExecutionAvailable(read)) {
      return undefined;
    }
    try {
      getGatewayToolCallerIdentity()?.assertToolAllowed?.("read");
      const result = await read.execute(randomUUID(), { path }, active);
      const content = wholeFileTextForPath(result.details, path);
      const text = result.content.find((part) => part.type === "text");
      return content !== undefined &&
        (text?.text === content || !content.trim()) &&
        !content.includes("\u0000") &&
        !content.includes("\uFFFD")
        ? content
        : undefined;
    } catch {
      active.throwIfAborted();
      params.assertCurrent();
      return undefined;
    } finally {
      params.assertCurrent();
    }
  };
}
