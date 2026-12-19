import { AsyncLocalStorage } from "node:async_hooks";
import type { MemoryCoreRuntimeHost } from "./runtime-host.js";

export const runInMemoryTestBackgroundContext: NonNullable<
  MemoryCoreRuntimeHost["runInBackgroundContext"]
> = AsyncLocalStorage.snapshot();
