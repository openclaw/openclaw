import { AsyncLocalStorage } from "node:async_hooks";
import type { PluginHookReplyDispatchResult } from "../../plugins/hook-types.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

export const acpMediaTitleSources = resolveGlobalSingleton(
  Symbol.for("openclaw.acpMediaTitleSources"),
  () => new AsyncLocalStorage<WeakMap<PluginHookReplyDispatchResult, string>>(),
);
