import { expectTypeOf } from "vitest";
import type { AgentMessage } from "../../src/plugin-sdk/agent-core.js";
import type { AuthStorage, SessionManager } from "../../src/plugin-sdk/agent-sessions.js";

expectTypeOf<typeof AuthStorage.resolvePathForDisplayAsync>().toEqualTypeOf<
  (agentDir?: string, env?: NodeJS.ProcessEnv) => Promise<string>
>();

expectTypeOf<
  ReturnType<typeof SessionManager.readSessionContext<number>>
>().toEqualTypeOf<number>();
expectTypeOf<ReturnType<typeof SessionManager.readSessionContextAsync<number>>>().toEqualTypeOf<
  Promise<number>
>();
expectTypeOf<Parameters<typeof SessionManager.readSessionContextAsync<number>>[1]>().toEqualTypeOf<
  (messages: Iterable<AgentMessage>, header: unknown) => number | Promise<number>
>();
