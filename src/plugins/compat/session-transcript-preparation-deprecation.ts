import { warnSessionPersistenceDeprecation } from "../../agents/sessions/session-persistence-deprecation.js";
import { pluginInstanceInvocation } from "../plugin-instance-invocation.js";

export function createPluginSessionPersistenceDeprecationWarner(options: {
  family: string;
  compatibility?: string;
}): (method: string, replacement: string) => void {
  return (method, replacement) => {
    const pluginId = pluginInstanceInvocation.getStore()?.instance.pluginId;
    warnSessionPersistenceDeprecation(method, replacement, {
      pluginId,
      family: options.family,
      ...(options.compatibility ? { compatibility: options.compatibility } : {}),
    });
  };
}

export function createPluginAsyncMethodDeprecationWarner<TMethod extends string>(options: {
  prefix: string;
  family: string;
  compatibility?: string;
}): (method: TMethod) => void {
  const warn = createPluginSessionPersistenceDeprecationWarner(options);
  return (method) => {
    warn(`${options.prefix}.${method}`, `${options.prefix}.${method}Async`);
  };
}

/** Share the per-method warning budget across legacy transcript adapters. */
export const warnSessionTranscriptPreparationDeprecation =
  createPluginSessionPersistenceDeprecationWarner({ family: "session-transcript" });
