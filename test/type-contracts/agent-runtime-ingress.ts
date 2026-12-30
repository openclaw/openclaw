import { expectTypeOf } from "vitest";
import type { agentCommandFromIngress } from "../../src/plugin-sdk/agent-runtime.js";
import type { PluginRuntime } from "../../src/plugin-sdk/core.js";
import type { GetReplyOptions } from "../../src/plugin-sdk/reply-runtime.js";

type PublicIngressOptions = Parameters<typeof agentCommandFromIngress>[0];
type RuntimeAgent = PluginRuntime["agent"];
expectTypeOf<PublicIngressOptions["toolsAllow"]>().toEqualTypeOf<string[] | undefined>();
expectTypeOf<Parameters<RuntimeAgent["runCommandFromIngress"]>[0]["toolsAllow"]>().toEqualTypeOf<
  string[] | undefined
>();
expectTypeOf<Parameters<RuntimeAgent["runEmbeddedAgent"]>[0]["toolsAllow"]>().toEqualTypeOf<
  string[] | undefined
>();
expectTypeOf<GetReplyOptions>().not.toHaveProperty("exactToolGrant");

type PublicExecutionStarted = NonNullable<PublicIngressOptions["onExecutionStarted"]>;
type RuntimeIngressExecutionStarted = NonNullable<
  Parameters<RuntimeAgent["runCommandFromIngress"]>[0]["onExecutionStarted"]
>;
type RuntimeEmbeddedExecutionStarted = NonNullable<
  Parameters<RuntimeAgent["runEmbeddedAgent"]>[0]["onExecutionStarted"]
>;
const optionalRunIdCaller: PublicIngressOptions = {
  message: "hello",
  sessionKey: "agent:main:plugin-session",
  allowModelOverride: false,
};
const privateRecoveryCorrelationIsHidden: "executionIdentityAdmission" extends keyof PublicIngressOptions
  ? false
  : true = true;

void optionalRunIdCaller;
void privateRecoveryCorrelationIsHidden;

const observed: string[] = [];
const synchronous = () => observed.push("started");
const asynchronous = async () => {
  observed.push("started");
};
expectTypeOf(synchronous).toExtend<PublicExecutionStarted>();
expectTypeOf(asynchronous).toExtend<PublicExecutionStarted>();
expectTypeOf(synchronous).toExtend<RuntimeIngressExecutionStarted>();
expectTypeOf(asynchronous).toExtend<RuntimeIngressExecutionStarted>();
expectTypeOf(synchronous).toExtend<RuntimeEmbeddedExecutionStarted>();
expectTypeOf(asynchronous).toExtend<RuntimeEmbeddedExecutionStarted>();
