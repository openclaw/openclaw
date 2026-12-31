import type { PluginChannelRegistration } from "./registry-types.js";
export function readChannelRegistrationLookup(registration: PluginChannelRegistration) {
  const internal: PluginChannelRegistration & {
    channelId?: string;
    channelAliases?: readonly string[];
  } = registration;
  return internal;
}
