import type { CronConfig } from "./types.cron.js";

export type CronDefaultDestinationChannelRef = {
  path: string;
  channel: string;
  globalFailureAlert: boolean;
};

type ChannelRoute = { channel?: string; mode?: string } | undefined;

export function listCronDefaultDestinationChannels(
  cron: Pick<CronConfig, "delivery" | "failureAlert" | "agents" | "creators"> | undefined,
): CronDefaultDestinationChannelRef[] {
  const refs: CronDefaultDestinationChannelRef[] = [];
  const add = (path: string, route: ChannelRoute, globalFailureAlert = false) => {
    const channel = route?.channel?.trim();
    if (channel && channel.toLowerCase() !== "last" && route?.mode !== "webhook") {
      refs.push({ path: `${path}.channel`, channel, globalFailureAlert });
    }
  };
  add("cron.delivery", cron?.delivery);
  add("cron.failureAlert", cron?.failureAlert, true);
  const scoped = { agents: cron?.agents, creators: cron?.creators };
  for (const [scope, entries] of Object.entries(scoped)) {
    for (const [key, entry] of Object.entries(entries ?? {})) {
      add(`cron.${scope}.${key}.delivery`, entry?.delivery);
      add(`cron.${scope}.${key}.failureAlert`, entry?.failureAlert);
    }
  }
  return refs;
}
