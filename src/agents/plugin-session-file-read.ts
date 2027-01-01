import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { OpenClawPluginToolContext } from "../plugins/tool-types.js";
import { isAgentToolExecutionAvailable } from "./agent-tool-availability.js";
import type { AnyAgentTool } from "./agent-tools.types.js";
import { isWholeFileTextDetails } from "./sessions/tools/read-page.js";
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
      const details: unknown = result.details;
      const text = result.content.find((part) => part.type === "text");
      return isWholeFileTextDetails(details) &&
        typeof details === "object" &&
        details !== null &&
        "content" in details &&
        typeof details.content === "string" &&
        text?.type === "text" &&
        text.text === details.content &&
        !details.content.includes("\u0000") &&
        !details.content.includes("\uFFFD")
        ? details.content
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
