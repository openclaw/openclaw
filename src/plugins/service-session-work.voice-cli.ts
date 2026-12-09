import { AsyncLocalStorage } from "node:async_hooks";
import { runWithLocalStateOwner } from "../cli/local-state-owner.js";
import { isImplicitLocalGatewayTarget } from "../gateway/call.js";
import { withLocalGatewayRequestScope } from "../gateway/local-request-context.js";
import { captureCurrentPluginInstanceAuthority } from "./plugin-instance-scope.js";

/** Keep the ordinary standalone command, its selected state, and all call wakes in one owner. */
export async function withVoiceCallCliStateOwner<T>(run: () => Promise<T>): Promise<T> {
  const plugin = captureCurrentPluginInstanceAuthority();
  if (plugin?.record.id !== "voice-call") {
    throw new Error("Voice CLI admission requires its registered plugin invocation");
  }
  plugin.assertCurrent();
  // Service startup drops the initiating plugin scope. Re-enter only the real
  // invocation for its lifetime check; the captured token still expires with it.
  const inInvocation = AsyncLocalStorage.snapshot();
  // A deliberately remote CLI keeps its existing authenticated remote route.
  if (!(await isImplicitLocalGatewayTarget({}))) {
    return run();
  }
  let result: { value: T } | undefined;
  await runWithLocalStateOwner({
    method: "voicecall.status",
    params: {},
    target: "voice-call runtime",
    scopes: ["operator.read"],
    timeoutMs: null,
    assertTargetCurrent: () => inInvocation(plugin.assertCurrent),
    onGatewayResponse: async () => {
      result = { value: await run() };
    },
    runLocal: async (scope) => {
      result = {
        value: await withLocalGatewayRequestScope(
          { deps: {}, getRuntimeConfig: () => scope.config },
          run,
        ),
      };
    },
  });
  if (!result) {
    throw new Error("Voice CLI state owner did not admit the command");
  }
  return result.value;
}
