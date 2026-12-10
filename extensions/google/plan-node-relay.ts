import type { OpenClawPluginApi, ProviderAuthContext } from "openclaw/plugin-sdk/plugin-entry";
import { startProviderOAuthLoopbackCallbackServer } from "openclaw/plugin-sdk/provider-auth-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import manifest from "./openclaw.plugin.json" with { type: "json" };

const COMMAND = "google.oauth.loopback";

export function registerGooglePlanNodeRelay(api: OpenClawPluginApi) {
  api.registerNodeHostCommand({
    command: COMMAND,
    cap: "google-sign-in",
    // The listener lives only inside one invocation, which the node host already tracks.
    hasActiveWork: () => false,
    handle: async (paramsJSON, _io, context) => {
      const params = asOptionalRecord(paramsJSON ? JSON.parse(paramsJSON) : undefined);
      if (!params) {
        throw new Error("Missing sign-in parameters");
      }
      const { state, port, timeoutMs } = params;
      if (typeof state !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(state)) {
        throw new Error("Invalid sign-in state");
      }
      if (typeof port !== "number" || !Number.isInteger(port) || port < 1024 || port > 65535) {
        throw new Error("Invalid sign-in port");
      }
      if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs)) {
        throw new Error("Invalid sign-in timeout");
      }
      const server = await startProviderOAuthLoopbackCallbackServer({
        redirectUrl: `http://127.0.0.1:${port}/oauth2callback`,
        expectedState: state,
        timeoutMs: Math.min(Math.max(timeoutMs, 10_000), 30 * 60_000),
        signal: context?.signal,
      });
      try {
        const reply = await server.waitForCallback();
        return JSON.stringify(
          reply.type === "authorization_code"
            ? { state, code: reply.code }
            : { state, error: reply.error },
        );
      } finally {
        await server.close();
      }
    },
  });
  // Only a loopback listener for a Gateway-generated state; no device data or credentials.
  api.registerNodeInvokePolicy({
    commands: manifest.nodeCommands.defaults.macos,
    defaultPlatforms: ["macos", "linux", "windows"],
    handle: (ctx) => ctx.invokeNode({ params: ctx.params, timeoutMs: ctx.timeoutMs }),
  });
}

/** Relay failures never settle sign-in: the listener and paste paths remain available. */
export async function relayGooglePlanCode(params: {
  nodes: NonNullable<ProviderAuthContext["nodes"]>;
  state: string;
  port: number;
  timeoutMs: number;
  signal: AbortSignal;
  progress: (message: string) => void;
}): Promise<string | undefined> {
  const stop = new AbortController();
  const signal = AbortSignal.any([params.signal, stop.signal]);
  try {
    const targets = (await params.nodes.list({ connected: true })).nodes.filter((node) =>
      node.invocableCommands?.includes(COMMAND),
    );
    if (!targets.length || signal.aborted) {
      return undefined;
    }
    return await Promise.any(
      targets.map(async (node) => {
        const name = node.displayName ?? node.nodeId;
        params.progress(`Waiting for Google sign-in on ${name} (127.0.0.1:${params.port}).`);
        try {
          const result = asOptionalRecord(
            await params.nodes.invoke({
              nodeId: node.nodeId,
              command: COMMAND,
              params: { state: params.state, port: params.port, timeoutMs: params.timeoutMs },
              timeoutMs: params.timeoutMs + 10_000,
              signal,
            }),
          );
          const reply: unknown =
            typeof result?.payloadJSON === "string"
              ? JSON.parse(result.payloadJSON)
              : result?.payload;
          if (
            typeof reply !== "object" ||
            reply === null ||
            !("state" in reply) ||
            reply.state !== params.state ||
            !("code" in reply) ||
            typeof reply.code !== "string" ||
            !reply.code.trim()
          ) {
            throw new Error("No code for this sign-in");
          }
          return reply.code;
        } catch (error) {
          if (!signal.aborted) {
            params.progress(
              `${name} could not finish Google sign-in. You can still paste the browser address here.`,
            );
          }
          throw error;
        }
      }),
    );
  } catch {
    if (!signal.aborted) {
      params.progress(
        "Paired computers could not finish Google sign-in. You can still paste the browser address here.",
      );
    }
    return undefined;
  } finally {
    stop.abort();
  }
}
