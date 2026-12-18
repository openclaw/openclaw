import { AsyncLocalStorage } from "node:async_hooks";
import type { VerifiedDiscordRequesterSource } from "../channels/inbound-event/verified-requester-source.js";

type SourceCall = { owner: object; active: boolean; signal?: AbortSignal };
const currentSourceCall = new AsyncLocalStorage<SourceCall>();

/** One factory owns the reader, and only its current execute callback can use it. */
export function createPluginToolSourceInvocation(
  readSource: () => VerifiedDiscordRequesterSource | undefined,
) {
  const owner = {};
  return {
    read() {
      const current = currentSourceCall.getStore();
      return current?.owner === owner && current.active && !current.signal?.aborted
        ? readSource()
        : undefined;
    },
    async run<T>(execute: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      const call: SourceCall = { owner, active: true, signal };
      try {
        return await currentSourceCall.run(call, execute);
      } finally {
        call.active = false;
      }
    },
  };
}
